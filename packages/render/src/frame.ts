/**
 * Single-frame extraction for thumbnails, scrubbing and agent frame inspection.
 */
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { FILMSTRIP_SEEK_BATCH, sparseFilmstrip, type Project, type SphericalCameraPose, type Timeline, type TimeRange } from "@scarlet/timeline";
import { CaptionPictures } from "./nativeCaptions.js";
import { nativeFrameBinary, renderNativeFrames, UnsupportedPicture } from "./nativeFrames.js";
import { buildFilterGraph, type FilterGraph, type GraphOptions } from "./graph.js";
import { FFMPEG_BASE_ARGS, FfmpegError, INDEXED_MP4_INPUT, LOCAL_MEDIA_INPUT, even, failureReason, ffSeconds, hardwarePictureTimeout, requireDrawtext, resolveFfmpeg, runCapture, withStreamInfoFallback } from "./exec.js";
import { seekInput } from "./matroskaSeek.js";
import { CUDA_FRAMES_INPUT, TILES_INPUT, VIDEOTOOLBOX_INPUT } from "./mediaInput.js";
import { NO_INDEX, OWN_CLOCK, heldFrames, onScreenSeek, type PictureRead } from "./pictureSeek.js";
import { isImagePath, photoTiles, withDecoderFallback } from "./probe.js";
import { stillLookFilters, toneMapFilters, type HdrTransfer, type SdrLook } from "./hdr.js";
import { escapeFilterPath, logConversionFilters } from "./effects.js";
import { colorInputFilters, LOG_C3_TRANSPORT, type LogConversion } from "./logConversion.js";
import { drawableLut } from "./lutFile.js";
import { drawtextFontArg } from "./fonts.js";
import { clearSphericalMapping, sphericalViewFilter } from "./spherical.js";
import { UNNAMED } from "./videoColors.js";

/**
 * The last filters of a picture written as a JPEG. Every viewer reads a JPEG as full-range BT.601, and the encoder writes
 * down whatever it is given: HD footage, which is BT.709, came out in shifted colours. The flags keep greys as they are.
 * FFmpeg 7.0 keeps the old matrix on the way to a format of JPEG's own, so an ordinary one comes first.
 */
export const JPEG_COLOR = "scale=out_color_matrix=bt601:out_range=pc:flags=bicubic+accurate_rnd+full_chroma_int,format=yuv420p|yuv422p|yuv444p";

export interface FrameOptions {
  /** Output width in pixels; height follows the source aspect (default 320). Ignored when `native` is true (unless `grid` is set). */
  width?: number;
  /** Keep the picture (or cropped `area`) at full native source resolution without scaling. */
  native?: boolean;
  /** Image encoding: `"jpeg"` (default) or lossless `"png"`. */
  format?: "jpeg" | "png";
  /** mjpeg quality 2 (best) .. 31 (worst); default 4. */
  quality?: number;
  /** The input is a previously probed MP4 camera stream or a prepared H.264 preview. */
  indexedMp4?: boolean;
  /** The source's frame rate. The frame on screen is then looked for in the frame and a half before the time, else in the half second before it. */
  fps?: number;
  /**
   * Decode and scale on an NVIDIA GPU, then bring back only the small frame. On a 4K recording a frame took 1.1-1.6 s
   * and 0.9 s of CPU this way, against 1.5-2.4 s and 7 s on the CPU. Falls back to the CPU when the driver can't,
   * and uses the CPU from the start for a file whose frames need turning (`storedAsShown`).
   * "videotoolbox" decodes on a Mac's media engine and filters on the CPU: the same JPEG, byte for byte, with almost
   * none of the CPU, so a frame nobody is watching for leaves the cores to the editor's. Falls back to the CPU too.
   */
  decoder?: "cuda" | "videotoolbox";
  /** The file's HDR transfer (`MediaAsset.color.hdr`): the frame is tone-mapped to SDR, as every picture made from it is. */
  hdr?: HdrTransfer;
  /** How the file's HLG picture becomes SDR (`MediaAsset.color.sdrLook`): as the phone that recorded it shows it. */
  sdrLook?: SdrLook;
  /** The file's camera Log conversion (`logConversionOf`): the frame is shown in ordinary colour, as its clips are. */
  log?: LogConversion;
  /** A LUT file (absolute path) drawn on the frame after that, to see a look on it. */
  lut?: string;
  /** The recording's size when `file` is a preview copy of it: how the copy's colour is read, if neither names it. */
  recording?: { width?: number; height?: number };
  /** Hears why the frame came the slower way: the GPU could not decode it, or the movie's index could not be used. */
  onFallback?: (reason: string) => void;
  /** Only this area of the picture, as fractions of it: left, top, right, bottom. */
  area?: [number, number, number, number];
  /** Lines over the picture at round percents of the whole source, each labelled, so an area of it can be named. Needs the source's size. */
  grid?: { width: number; height: number };
  /** Rectilinear view of an equirectangular source, with the requested output width and height. */
  sphericalView?: { pose: SphericalCameraPose; height: number };
  /** True when the asset is known to be a still image regardless of filename extension. */
  still?: boolean;
  ffmpegPath?: string;
  signal?: AbortSignal;
}


/**
 * Filters that draw lines at round percents of a source picture over the part of it in `area`, drawn `width` by
 * `height` pixels, with each line's percent beside it at the top and left edges. The step is the roundest that puts
 * at least four lines across the picture's width.
 */
export function percentGrid(area: [number, number, number, number], width: number, height: number): string[] {
  const [left, top, right, bottom] = area.map(n => n * 100) as [number, number, number, number];
  const step = [10, 5, 2, 1, 0.5].find(s => (right - left) / s >= 4) ?? 0.5;
  const face = drawtextFontArg();
  const size = Math.max(11, Math.round(width / 90));
  const label = (n: number) => String(Math.round(n * 10) / 10);
  const filters: string[] = [];
  const lines = (from: number, to: number) => {
    const out: number[] = [];
    for (let n = Math.ceil(from / step - 1e-9) * step; n <= to + 1e-9; n += step) if (n > from + step / 4 && n < to - step / 4) out.push(n);
    return out;
  };
  for (const n of lines(left, right)) {
    const x = Math.round((n - left) / (right - left) * width);
    filters.push(`drawbox=x=${x}:y=0:w=1:h=${height}:color=white@0.45:t=fill`, `drawbox=x=${x + 1}:y=0:w=1:h=${height}:color=black@0.35:t=fill`,
      `drawtext=${face}:text='${label(n)}':x=${x + 3}:y=3:fontsize=${size}:fontcolor=white:box=1:boxcolor=black@0.65:boxborderw=2`);
  }
  for (const n of lines(top, bottom)) {
    const y = Math.round((n - top) / (bottom - top) * height);
    filters.push(`drawbox=x=0:y=${y}:w=${width}:h=1:color=white@0.45:t=fill`, `drawbox=x=0:y=${y + 1}:w=${width}:h=1:color=black@0.35:t=fill`,
      `drawtext=${face}:text='${label(n)}':x=3:y=${y + 3}:fontsize=${size}:fontcolor=white:box=1:boxcolor=black@0.65:boxborderw=2`);
  }
  return filters;
}

/**
 * A time written to the millisecond still finds the frame that starts up to half a millisecond after it. Below a
 * quarter of a frame at 120 fps.
 */
const FRAME_START_SLACK = 0.0005;
/** How far before the time a frame lasting longer than the first look is looked for, as a variable frame rate can hold one. */
const LONG_FRAME_LOOKBACK = 2;

/**
 * Decode the frame on screen at `tSeconds`, the last one starting at or before it, and return it as a JPEG. A time
 * inside the last frame gives the last frame, and a time before the first frame gives the first.
 */
export async function extractFrame(file: string, tSeconds: number, opts: FrameOptions = {}): Promise<Buffer> {
  // A grid without its percents can't be read, so that says why instead.
  if (opts.grid) await requireDrawtext("label the grid’s lines; the frame without grid needs no text", opts.ffmpegPath);
  // The GPU path keeps frames on the GPU, where a clip stored sideways or a photo with a turn is not turned,
  // so that file decodes on the CPU.
  return withDecoderFallback(file, opts, "frame", decoder => frameFrom(file, tSeconds, { ...opts, decoder }));
}

async function frameFrom(file: string, tSeconds: number, opts: FrameOptions): Promise<Buffer> {
  // A still has one picture, shown for as long as its clip is (a GIF's first, as the render holds it). Its file ends
  // after one frame, so a later time would find nothing, and FFmpeg 9's image demuxer yields no frames with `-ss 0`.
  const tiles = await photoTiles(file, opts.signal);
  const still = tiles !== undefined || (opts.still ?? isImagePath(file));
  const t = still ? 0 : Math.max(0, tSeconds);
  const width = Math.max(2, Math.round(opts.width ?? 320));
  const format = opts.format ?? "jpeg";
  const native = Boolean(opts.native) && !opts.grid;
  // An area, native-size frame, lossless PNG or grid is processed on the CPU, where the picture is in memory.
  // So is an HDR picture's tone-mapping, which has no GPU filter in the bundled builds, and a Log picture's conversion.
  const gpu = opts.decoder === "cuda" && !native && format === "jpeg" && !opts.area && !opts.grid && !opts.hdr && opts.sdrLook !== "iphone" && !opts.log && !opts.lut && !opts.sphericalView;
  const toneFilters = [...await toneMapFilters(opts.hdr, opts.ffmpegPath, opts.sdrLook), ...logConversionFilters(opts.log),
    ...opts.lut ? [`lut3d=file=${escapeFilterPath(drawableLut(opts.lut) ?? opts.lut)}`] : [],
    ...(still ? [] : stillLookFilters(opts.sdrLook))];
  const area = opts.area ?? [0, 0, 1, 1];
  const height = opts.grid ? Math.max(2, Math.round(width * (area[3] - area[1]) * opts.grid.height / ((area[2] - area[0]) * opts.grid.width) / 2) * 2) : -2;
  const pictureFilters = still ? [] : await colorInputFilters(file, opts, native);
  if (gpu) {
    pictureFilters.unshift(`scale_cuda=${width}:-2:interp_algo=bicubic:format=yuv420p,hwdownload,format=yuv420p`);
  } else {
    if (opts.area) pictureFilters.push(`crop=iw*${area[2] - area[0]}:ih*${area[3] - area[1]}:iw*${area[0]}:ih*${area[1]}`);
    if (opts.sphericalView) {
      pictureFilters.push(sphericalViewFilter(opts.sphericalView.pose, even(width), even(opts.sphericalView.height)), ...clearSphericalMapping);
    } else if (!native) pictureFilters.push(`scale=${width}:${height}`);
    pictureFilters.push(...toneFilters);
    if (opts.grid) pictureFilters.push(...percentGrid(area, width, height));
  }
  if (format === "jpeg") pictureFilters.push(JPEG_COLOR);
  // Drop BT.709 transfer tags on video-derived PNGs so viewers decode them as sRGB, matching timeline stills.
  else if (!still) pictureFilters.push(UNNAMED);
  const picture = pictureFilters.join(",");
  const apple = opts.decoder === "videotoolbox" && !still;
  const input = [
    ...FFMPEG_BASE_ARGS,
    ...(gpu ? CUDA_FRAMES_INPUT : apple ? VIDEOTOOLBOX_INPUT : []),
    // FFmpeg crashed converting 135-line bands of a 4K frame from NV12 to RGB. For PNG output,
    // keep that conversion on one thread while still decoding in hardware.
    ...(apple && format === "png" ? ["-filter_threads", "1"] : []),
    ...(opts.indexedMp4 && !still ? INDEXED_MP4_INPUT : []),
    ...(tiles !== undefined ? TILES_INPUT : []),
  ];
  /**
   * A seek gives the first frame starting at or after where it lands, which for a time inside a frame is the next
   * one. So decoding starts `lookback` seconds before the time, keeps the frames up to it and gives the last of them.
   * `select` keeps them exactly; `trim`, which rounds to the stream's clock, only stops the decoding a little after.
   * Without `lookback`, the first frame at or after the time: for a time before the video's first frame. With `key`,
   * the last frame up to the time of all that are read from there, however many.
   */
  const decode = async (inputArgs: string[], lookback?: number, key?: PictureRead) => {
    const from = key?.from ?? (lookback === undefined ? t : Math.max(0, t - lookback));
    const end = t - from + FRAME_START_SLACK;
    const filter = key ? [...heldFrames(key.lead, FRAME_START_SLACK, 1, 1), ...(picture ? [picture] : [])].join(",")
      : lookback === undefined
        ? picture
        : [`trim=end=${end + lookback * 0.4}`, `select='lte(t,${end})'`, ...(picture ? [picture] : []), "reverse"].join(",");
    const seek = [...(key ? OWN_CLOCK : []), ...(still || (lookback === undefined && from === 0) ? [] : [...(key ? ["-noaccurate_seek"] : []), "-ss", ffSeconds(from)])];
    const source = await seekInput(file, from, opts);
    const codecArgs = format === "png"
      ? ["-f", "image2", "-update", "1", "-c:v", "png", "-compression_level", "3", "pipe:1"]
      : ["-f", "image2", "-update", "1", "-c:v", "mjpeg", "-q:v", String(opts.quality ?? 4), "pipe:1"];
    const read = (vf: string) => withStreamInfoFallback(source, opts.signal, args => runCapture(resolveFfmpeg(opts.ffmpegPath), [
      ...inputArgs, ...seek, ...args,
      // The first stream of a photo kept in tiles is one tile.
      ...(tiles !== undefined ? ["-filter_complex", `[0:g:${tiles}]${vf || "null"}[photo]`, "-map", "[photo]", "-frames:v", "1"]
        : ["-map", "0:v:0", "-frames:v", "1", ...(vf ? ["-vf", vf] : [])]),
      ...codecArgs,
    ], { signal: opts.signal, hardwareTimeoutMs: hardwarePictureTimeout() }), error => opts.onFallback?.(indexFallback(error)));
    const { stdout } = await read(filter).catch(error => {
      // An unconverted source still has no Log options. Retry only the invalid YUV/RGB combination,
      // keeping the original Log values intact, including when conversion is explicitly bypassed.
      if (!(error instanceof FfmpegError) || opts.signal?.aborted || pictureFilters.includes(LOG_C3_TRANSPORT)
        || !/fmt:yuva?444p12\w* csp:(gbr|bt709) prim:reserved trc:reserved/.test(error.stderr)) throw error;
      return read([LOG_C3_TRANSPORT, ...(native ? ["scale=iw:ih"] : []), filter].filter(Boolean).join(","));
    });
    const valid = format === "png"
      ? stdout.length >= 8 && stdout[0] === 0x89 && stdout[1] === 0x50 && stdout[2] === 0x4e && stdout[3] === 0x47
      : stdout.length >= 4 && stdout[0] === 0xff && stdout[1] === 0xd8;
    if (!valid) {
      throw new Error(`no frame decoded at ${tSeconds}s from ${file}`);
    }
    return stdout;
  };
  const near = opts.fps && opts.fps > 0 ? 1.5 / opts.fps : 0.5;
  // Only a variable frame rate holds a frame longer than that. Before the second look, a time that near the start has nothing earlier to find.
  const lookbacks = t > near && near < LONG_FRAME_LOOKBACK ? [near, LONG_FRAME_LOOKBACK] : [near];
  return withStreamInfoFallback(input, opts.signal, async inputArgs => {
    if (still) return decode(inputArgs);
    const searches = lookbacks.map(lookback => () => decode(inputArgs, lookback));
    // One that has been on screen for longer still, as while a recorded screen stands still. A file without an index is
    // read from the next key frame on, so there it comes first.
    if (t > 0) searches.splice(NO_INDEX.test(file) ? 0 : searches.length, 0, async () => decode(inputArgs, undefined, await onScreenSeek(file, t, opts)));
    for (const search of searches) {
      try { return await search(); }
      catch (error) {
        opts.signal?.throwIfAborted();
        // Another seek can find a missing frame. A crashed decoder must fall back immediately.
        if (error instanceof FfmpegError && error.killedBy) throw error;
      }
    }
    return decode(inputArgs);
  }, error => opts.onFallback?.(indexFallback(error)));
}

const indexFallback = (error: unknown) => `The movie's index could not be used (${failureReason(error)}); scanned the file instead.`;

/** Sample a completed CFR preview on its media clock (including MP4 edit lists).
 * Source-aspect cells abut so the timeline can draw each sample in its own time slot.
 * `iphone`: which of the frames show iPhone HDR footage, converted as a single still of them is (`stillLookFilters`). */
export async function extractFilmstrip(file: string, frames: number[], fps: number, signal?: AbortSignal, layout: "16:9" | "source-aspect" = "16:9",
  iphone: ReadonlySet<number> = new Set()) {
  // Decode from one frame before the first sample; fps normalizes any PTS gaps
  // at segment joins to the frame displayed by the finished video.
  const args: string[] = [...FFMPEG_BASE_ARGS];
  const seek = frames.length <= FILMSTRIP_SEEK_BATCH && sparseFilmstrip(frames, fps);
  const groups = seek ? frames.map(frame => [frame]) : [frames];
  const padding = layout === "16:9" ? ",pad=160:90:(ow-iw)/2:(oh-ih)/2" : "";
  const filters = groups.map((group, i) => {
    const origin = Math.max(0, group[0]! - 1);
    if (seek) args.push("-threads", "2");
    args.push("-ss", String(origin / fps), "-t", String((group.at(-1)! - origin + 2) / fps), ...LOCAL_MEDIA_INPUT, "-i", file);
    const select = group.map(frame => `eq(n,${frame - origin})`).join("+");
    // Every cell of a sheet goes through the same filters, so they still join. Only the phone's are changed by them.
    const lifted = group.flatMap((frame, n) => iphone.has(frame) ? [`eq(n,${n})`] : []).join("+");
    const look = frames.some(frame => iphone.has(frame)) ? "," + stillLookFilters("iphone", lifted || "0").join(",") : "";
    return `[${i}:v:0]fps=${fps}:round=near,select='${select}',setpts=PTS-STARTPTS,`
      + `scale=160:90:force_original_aspect_ratio=decrease${look}${padding},setsar=1[cell${i}]`;
  });
  const cells = groups.map((_, i) => `[cell${i}]`).join("");
  const tile = `tile=${frames.length}x1:padding=${layout === "16:9" ? 1 : 0}:color=black`;
  filters.push(cells + (seek ? `concat=n=${groups.length}:v=1:a=0,` : "") + `${tile},${JPEG_COLOR}[sheet]`);
  const { stdout } = await runCapture(resolveFfmpeg(), [...args,
    "-filter_complex_threads", "2", "-filter_complex", filters.join(";"), "-map", "[sheet]",
    "-frames:v", "1", "-c:v", "mjpeg", "-q:v", "4", "-f", "image2pipe", "pipe:1"], { signal });
  if (!stdout.length) throw new Error("No frames in the completed preview");
  return stdout;
}

/** Sample the edited picture, using the same composition as playback. */
export async function renderTimelineFrame(project: Project, timeline: Timeline, range: TimeRange, mediaRoot: string, signal?: AbortSignal, maxDimension = 160,
  inputs?: Pick<GraphOptions, "pictureSource" | "decoder" | "fontDirs" | "lutRoots" | "transitionPacks" | "chromePath" | "captionRenderer"> & Pick<FrameOptions, "onFallback"> & {
    /** Draw on the GPU helper where it can: for the editor's seek, or for a `check`, which leaves the seek's workers alone. */
    nativeFrames?: boolean | "check";
  }) {
  if (inputs?.nativeFrames && nativeFrameBinary()) {
    const { width, height } = project.settings;
    const scale = Math.min(1, maxDimension / Math.max(width, height));
    const captions = new CaptionPictures(inputs);
    try {
      for await (const frame of renderNativeFrames(project, timeline, {
        mediaRoot, start: range.start, count: 1, width: even(width * scale), height: even(height * scale),
        format: "jpeg", pictureSource: inputs.pictureSource, lutRoots: inputs.lutRoots, captions, signal, check: inputs.nativeFrames === "check",
      })) return frame;
    } catch (error) {
      signal?.throwIfAborted();
      if (!(error instanceof UnsupportedPicture)) inputs.onFallback?.(failureReason(error));
    } finally {
      await captions.close();
    }
  }
  return renderTimelineFrameFFmpeg(project, timeline, range, mediaRoot, signal, maxDimension, inputs);
}

/**
 * One part of a drawn picture, closer: `area` is [left, top, right, bottom] as fractions of it, drawn up to `width`
 * pixels across and never past its own pixels. A frame of the edit drawn at the video's size and cut down this way shows
 * small text and thin edges a whole frame at a model's picture size blurs away.
 */
export async function cropPicture(jpeg: Buffer, area: readonly [number, number, number, number], width: number, signal?: AbortSignal): Promise<Buffer> {
  const [left, top, right, bottom] = area;
  const { stdout } = await runCapture(resolveFfmpeg(), [
    ...FFMPEG_BASE_ARGS, "-f", "image2pipe", "-c:v", "mjpeg", "-i", "pipe:0",
    "-vf", `crop=iw*${right - left}:ih*${bottom - top}:iw*${left}:ih*${top},scale='trunc(min(${width},iw)/2)*2':-2:flags=lanczos`,
    "-frames:v", "1", "-c:v", "mjpeg", "-q:v", "3", "-f", "image2pipe", "pipe:1",
  ], { signal, stdin: jpeg });
  if (!stdout.length) throw new Error("No picture came out of the crop");
  return stdout;
}

export type TimelineFrameInputs = Pick<GraphOptions, "pictureSource" | "decoder" | "fontDirs" | "lutRoots" | "transitionPacks" | "chromePath" | "captionRenderer">
  & Pick<FrameOptions, "onFallback" | "format">;
const pngOptions = ["-c:v", "png", "-pix_fmt", "rgb24", "-compression_level", "2"];

export function frameOptions(project: Project, mediaRoot: string, signal: AbortSignal | undefined, maxDimension: number, inputs?: TimelineFrameInputs): GraphOptions {
  const { width, height } = project.settings;
  const scale = Math.min(1, maxDimension / Math.max(width, height));
  return {
    pictureSource: inputs?.pictureSource, decoder: inputs?.decoder, fontDirs: inputs?.fontDirs, lutRoots: inputs?.lutRoots,
    transitionPacks: inputs?.transitionPacks, chromePath: inputs?.chromePath, captionRenderer: inputs?.captionRenderer,
    mediaRoot, signal, width: width * scale, height: height * scale, singleFrame: true, indexedInputs: true, rowThreads: true,
  };
}

/** The reference path is also used for matched comparisons on the same edit. */
export async function renderTimelineFrameFFmpeg(project: Project, timeline: Timeline, range: TimeRange, mediaRoot: string, signal?: AbortSignal, maxDimension = 160,
  inputs?: TimelineFrameInputs) {
  const graph = await buildFilterGraph(project, timeline, range, { ...frameOptions(project, mediaRoot, signal, maxDimension, inputs),
    pictureFilter: inputs?.format === "png" ? UNNAMED : JPEG_COLOR });
  try {
    return await withStreamInfoFallback(graph.args, signal, async inputArgs => {
      const { stdout } = await runCapture(resolveFfmpeg(), [
        ...FFMPEG_BASE_ARGS, ...inputArgs, "-frames:v", "1",
        ...(inputs?.format === "png" ? pngOptions : ["-c:v", "mjpeg", "-q:v", "4"]),
        "-f", "image2pipe", "pipe:1",
      ], { signal, hardwareTimeoutMs: hardwarePictureTimeout() });
      if (!stdout.length) throw new Error(`No timeline frame at ${range.start}s`);
      return stdout;
    }, error => inputs?.onFallback?.(indexFallback(error)));
  } finally {
    await graph.cleanup();
  }
}

/**
 * Decode a moment once and feed each look its own full graph. A grade operates before scaling, so applying it to a
 * rendered thumbnail would lose source detail. Each graph keeps its own conversion, effects, composite and PNG.
 * If the requested reads differ or the batch fails, the caller can render each picture independently.
 */
export async function renderTimelineFramesFFmpeg(project: Project, timelines: Timeline[], range: TimeRange, mediaRoot: string,
  signal?: AbortSignal, maxDimension = 160, inputs?: TimelineFrameInputs): Promise<Buffer[] | undefined> {
  signal?.throwIfAborted();
  if (timelines.length < 2 || timelines.length > 4 || maxDimension > 640 || inputs?.format === "jpeg") return;
  const options = frameOptions(project, mediaRoot, signal, maxDimension, inputs);
  const graphs: FilterGraph[] = [];
  try {
    for (const timeline of timelines) {
      const graph = await buildFilterGraph(project, timeline, range, { ...options, pictureFilter: UNNAMED, singleFrameIndex: graphs.length });
      graphs.push(graph);
      signal?.throwIfAborted();
      // FFmpeg joins a photo's tiles for one graph of an input and gives the next a single tile, so each is drawn by itself.
      if (/:g:\d+\]/.test(graph.graph)) return;
      const common = graphs[0]!.inputArgs;
      if (!common.length || graph.inputArgs.length !== common.length || graph.inputArgs.some((arg, i) => arg !== common[i])) return;
    }
    const args = [...graphs[0]!.inputArgs, ...graphs.flatMap(g => g.filterArgs)];
    let attempt = 0;
    return await withStreamInfoFallback(args, signal, async inputArgs => {
      // Use a fresh output on a retry so a partial first attempt can never become a successful reading.
      const name = `picture-${attempt++}.png`;
      const paths = graphs.map(g => join(dirname(g.scriptPath), name));
      const outputs = graphs.flatMap((g, i) => ["-map", g.videoLabel, "-frames:v", "1", ...pngOptions, "-f", "image2", "-update", "1", paths[i]!]);
      await runCapture(resolveFfmpeg(), [...FFMPEG_BASE_ARGS, ...inputArgs, ...outputs], { signal, hardwareTimeoutMs: hardwarePictureTimeout() });
      const pictures = await Promise.all(paths.map(path => readFile(path, { signal })));
      if (pictures.some(p => !p.length)) throw new Error("Incomplete comparison pictures");
      return pictures;
    }, error => inputs?.onFallback?.(indexFallback(error)));
  } catch {
    signal?.throwIfAborted();
    return;
  } finally {
    await Promise.all(graphs.map(g => g.cleanup()));
  }
}
