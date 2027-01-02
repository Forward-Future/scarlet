/**
 * Range and full renders: build the filter graph, pick an encoder, run
 * ffmpeg with progress, and hand back a faststart mp4.
 */
import fs from "node:fs/promises";
import { availableParallelism } from "node:os";
import path from "node:path";
import { previewPixelHeight, snapToFrame } from "@scarlet/timeline";
import type { MediaAsset, Project, ProjectSettings, Timeline, TimeRange } from "@scarlet/timeline";
import { chipWatch } from "./chipWatch.js";
import { FfmpegError, even, failureReason, fnum, machineBusy, runFfmpeg, sampleCount, threadedAvcPreview, withStreamInfoFallback } from "./exec.js";
import type { FontOptions } from "./fonts.js";
import { buildFilterGraph, type GraphOptions } from "./graph.js";
import type { CaptionRendererMode } from "./chromeCaptions.js";
import { gradedCameraCut } from "./nativePlan.js";
import { nativeMovie } from "./nativeMovie.js";
import { hdrEncoder } from "./hdrExport.js";
import { setMp4AmbientViewing } from "./joinMovies.js";
import { isPlatformDecoder, nextVaapiDecoder, platformDecoder, platformDecoderFailed, type VaapiDecoder } from "./platformDecode.js";
import { directDevice, encodeDirectPicture } from "./directPicture.js";
import type { ProbeResult } from "./probe.js";

import { COMPRESSED_AUDIO_BITRATE, PROGRAM_AUDIO_BITRATE, hardwareEncoderFailure, withRenderEncoder, type VideoEncoder, type HwAccel, type RenderQuality } from "./encoder.js";
export { bestEncoder, encoderArgs, resolveVideoEncoder, type HwAccel, type RenderQuality } from "./encoder.js";

/**
 * On high-core Apple silicon, background jobs decode AVC in software. Interactive previews use hardware
 * for both AVC and HEVC under heavy load, and software for both with spare cores. VideoToolbox hands
 * every 4K frame back whole and opens a session per FFmpeg, so four seconds of a 4K HEVC camera took 0.94 s that way and
 * 0.19 s on the CPU, and a single frame 0.35 s against 0.13 s, with identical decoded frames (M5 Max, 2026-11-26).
 */
export function timelinePreviewDecoder(accel: HwAccel | undefined, decoder: GraphOptions["decoder"], cpuHasRoom?: boolean): GraphOptions["decoder"] {
  if ((accel ?? "auto") !== "auto" || decoder !== "videotoolbox" || !threadedAvcPreview) return decoder;
  if (cpuHasRoom === undefined) return "videotoolbox-hevc";
  return cpuHasRoom ? undefined : decoder;
}

export interface RenderOptions extends FontOptions {
  /** Benchmark control for reusing compatible original AVC pictures in UHD delivery. */
  smartCopy?: boolean;
  /** Subset of native pictures passed through from the source without encoding. */
  onCopiedFrames?: (frames: number) => void;
  /** Counts successful native pictures, including copies, excluding compatibility fallbacks. */
  onNativeFrames?: (frames: number) => void;
  /** The full planned section for a short interactive window. Never rebase clips or their mix on the seek. */
  playbackSection?: TimeRange;
  /** The ordered bytes of one fragmented preview, as its keyframes become playable. */
  onPlaybackChunk?: (chunk: Buffer) => void;
  /** Shared only by the renderer and the muxer of this particular playback request. */
  playbackMux?: import("./playbackMux.js").PlaybackMux;
  /** Interactive playback only. Estimate master gain while the full mix is measured. */
  temporaryLevels?: boolean;
  /** A separate 10-bit playback copy, always made from the originals. */
  hdrPreview?: boolean;
  /** A seekable sound copy for temporary playback. Exact mixes always read originals. */
  previewSound?: (asset: MediaAsset, signal?: AbortSignal) => Promise<MediaAsset | undefined>;
  pictureSource?: GraphOptions["pictureSource"];
  transitions?: GraphOptions["transitions"];
  transitionPacks?: GraphOptions["transitionPacks"];
  pictureOnly?: boolean;
  /** Absolute directory that relative media paths resolve against. */
  mediaRoot: string;
  /** Optional extra trusted directories (such as library-wide style guides) for `.cube`/`.3dl` LUTs. */
  lutRoots?: readonly string[];
  /** preview: fast, scaled to `height`; delivery: slow, full resolution. Default preview. */
  quality?: RenderQuality;
  /** Preview height in pixels (default 540 on the short edge, never upscaled). Ignored for delivery. */
  height?: number;
  /** Explicit output size for a user-requested export, independent of encoder quality. */
  exportHeight?: number;
  /** Original quality preserves HDR in 10 bits and uses 320 kb/s sound. */
  best?: boolean;
  hwaccel?: HwAccel;
  /** What draws the picture. FFmpeg unless "scarlet", which draws what it can and leaves the rest to FFmpeg. */
  engine?: "ffmpeg" | "scarlet";
  /** The encoder already probed for this pass. Keep every part in its matching cache. */
  videoEncoder?: VideoEncoder;
  /** Read originals with the software decoder and scaler. Encoding may still use hardware. */
  softwareDecode?: boolean;
  /** Remaining Linux devices on a retry of this section. */
  retryDecoder?: VaapiDecoder;
  /** The editor is waiting on this range to play: a high-core Mac decodes it on the CPU while it has room (`timelinePreviewDecoder`). */
  editorWaiting?: boolean;
  /** Retry without skipping lower layers when a recording did not supply every expected picture. */
  verifyCoverEdges?: boolean;
  /** Retry a full-size export with ordinary alpha overlays if the opaque layers could not be copied. */
  copyOpaque?: boolean;
  /** Set false to force a packet scan on every movie input. */
  indexedInputs?: boolean;
  onProgress?: (fraction: number) => void;
  signal?: AbortSignal;
  ffmpegPath?: string;
  ffprobePath?: string;
  chromePath?: string;
  captionRenderer?: CaptionRendererMode;
  /** Scratch directory for filter scripts (default os.tmpdir()). */
  tempDir?: string;
  /** Probe cache keyed by media id (filled in as needed). */
  probes?: Map<string, ProbeResult>;
  /** Extra ffmpeg output options inserted before the output path. */
  extraArgs?: string[];
  /** Only a file read by the next local remux can skip relocating its MP4 index. */
  cacheIntermediate?: boolean;
  /**
   * Write consecutive frame-aligned parts of the range to separate files from one
   * decode, each encoded as if it had been rendered alone. `output` is unused.
   * Progress is reported only on completion.
   */
  splits?: Array<{ range: TimeRange; output: string }>;
}

/** Filter lines cutting [vout]/[aout] into separately encoded, zero-based parts. */
function splitLines(splits: NonNullable<RenderOptions["splits"]>, range: TimeRange, fps: number, sampleRate: number, audio: boolean, vaapi = false): string {
  const n = splits.length;
  const frame = (t: number) => Math.round((t - range.start) * fps);
  const sample = (t: number) => sampleCount(range.start, t, sampleRate);
  const upload = vaapi ? ",format=nv12,hwupload" : "";
  const lines = [`[vout]split=${n}${splits.map((_, k) => `[sv_in${k}]`).join("")}`];
  splits.forEach((s, k) => lines.push(`[sv_in${k}]trim=start_frame=${frame(s.range.start)}:end_frame=${frame(s.range.end)},setpts=PTS-STARTPTS${upload}[sv${k}]`));
  if (audio) {
    lines.push(`[aout]asplit=${n}${splits.map((_, k) => `[sa_in${k}]`).join("")}`);
    splits.forEach((s, k) => lines.push(`[sa_in${k}]atrim=start_sample=${sample(s.range.start)}:end_sample=${sample(s.range.end)},asetpts=NB_CONSUMED_SAMPLES/SR/TB[sa${k}]`));
  }
  return ";\n" + lines.join(";\n") + "\n";
}

export interface RenderResult {
  output: string;
  /** Frame-snapped range that was rendered. */
  range: TimeRange;
  duration: number;
  width: number;
  height: number;
  fps: number;
  encoder: string;
  warnings: string[];
  /** Full ffmpeg argv (after the binary) for logging. */
  args: string[];
  elapsedMs: number;
  /** Chrome was to draw the captions and couldn't, so FFmpeg's text drew them. */
  captionFallback?: true;
}

/** Canvas size for a quality level: previews keep aspect and cap the height. */
export function outputSize(settings: ProjectSettings, quality: RenderQuality, height?: number, exportHeight?: number) {
  const h = Math.min(exportHeight ?? (quality === "delivery" ? settings.height : height ?? previewPixelHeight(settings)), settings.height);
  const w = Math.round((settings.width * h) / settings.height);
  return { width: even(w), height: even(h) };
}

/** Snap a range to frame boundaries, keeping at least one frame. */
export function snapRange(range: TimeRange, fps: number): TimeRange {
  const start = Math.max(0, snapToFrame(range.start, fps));
  let end = snapToFrame(range.end, fps);
  if (end <= start) end = start + 1 / fps;
  return { start, end };
}

function audioEncoding(settings: ProjectSettings, compressed = false) {
  return ["-c:a", "aac", "-b:a", compressed ? COMPRESSED_AUDIO_BITRATE : PROGRAM_AUDIO_BITRATE,
    "-ar", String(settings.sampleRate), "-ac", String(settings.audioChannels)];
}

// FFmpeg chooses different MP4 movie clocks depending on the video rate and whether a
// picture is present. Use the sample clock for both standalone previews so the edit list
// cannot round away the last fraction of a millisecond of the requested sound.
function previewClock(settings: ProjectSettings) {
  return ["-movie_timescale", String(settings.sampleRate)];
}

/** The sound of a standalone preview, including its frame rounding, surrounding mix and AAC encoder delay. */
export async function renderRangeAudio(project: Project, timeline: Timeline, range: TimeRange, output: string, opts: RenderOptions) {
  const settings = project.settings;
  const snapped = snapRange(range, settings.fps);
  const graph = await buildFilterGraph(project, timeline, snapped, {
    mediaRoot: opts.mediaRoot, tempDir: opts.tempDir, probes: opts.probes, signal: opts.signal,
    ffmpegPath: opts.ffmpegPath, ffprobePath: opts.ffprobePath,
    transitions: opts.transitions, transitionPacks: opts.transitionPacks,
    audioOnly: "range", audioSamples: Math.max(1, sampleCount(snapped.start, snapped.end, settings.sampleRate)),
  });
  try {
    await fs.mkdir(path.dirname(path.resolve(output)), { recursive: true });
    await runFfmpeg(["-y", ...graph.args, "-map_chapters", "-1", ...audioEncoding(settings), ...previewClock(settings), output], {
      ffmpegPath: opts.ffmpegPath, signal: opts.signal,
      onProgress: t => opts.onProgress?.(Math.min(1, t / graph.duration)),
    });
    opts.onProgress?.(1);
    return { warnings: graph.warnings };
  } finally {
    await graph.cleanup();
  }
}

/** Render `range` of the timeline to `output` (mp4). Time 0 of the file is `range.start`. */
export async function renderRange(
  project: Project,
  timeline: Timeline,
  range: TimeRange,
  output: string,
  opts: RenderOptions,
): Promise<RenderResult> {
  const settings = project.settings;
  const quality = opts.quality ?? "preview";
  const snapped = snapRange(range, settings.fps);
  const size = outputSize(settings, quality, opts.height, opts.exportHeight);
  if (!opts.videoEncoder) {
    const hdr = await hdrEncoder(project, timeline, opts, snapped);
    if (hdr) return renderRange(project, timeline, range, output, { ...opts, videoEncoder: hdr });
    return withRenderEncoder({ ...size, fps: settings.fps }, opts,
      attempt => renderRange(project, timeline, range, output, attempt));
  }
  // The chip got stuck a moment ago. Begin on the CPU, where this part would end up after a minute of waiting.
  if (!opts.softwareDecode && performance.now() < chipWatch.restUntil) {
    return renderRange(project, timeline, range, output, { ...opts, softwareDecode: true });
  }
  const notes: string[] = [];
  const { name: encoder, args: encodingArgs, pixelFormat, vaapiDevice } = opts.videoEncoder;

  let proxyUsed = false;
  const resolver = quality === "preview" ? opts.pictureSource : undefined;
  const exporting = quality === "delivery" || opts.exportHeight !== undefined;
  // On a high-core Apple Silicon Mac, threaded AVC decoding also wins on verified
  // full-size delivery. Both routes feed the same hardware encoder.
  const appleDecoder = encoder === "h264_videotoolbox" || (exporting && encoder === "hevc_videotoolbox" && opts.hwaccel !== "none")
    ? timelinePreviewDecoder(opts.hwaccel, "videotoolbox", opts.editorWaiting && !exporting ? !machineBusy() : undefined) : undefined;
  const threadedAvc = appleDecoder === "videotoolbox-hevc";
  const device = exporting && opts.pictureOnly && !opts.softwareDecode && !threadedAvc && !opts.splits?.length && !opts.extraArgs?.length
    ? directDevice(encoder) : undefined;
  let decoder: GraphOptions["decoder"];
  // Keep delivery effects and resizing on the reference compositor. An unchanged
  // full-size shot can pass the GPU surfaces straight through, including on NVIDIA.
  if (encoder === "h264_nvenc" && !exporting) decoder = "cuda";
  if (appleDecoder) decoder = appleDecoder;
  // Elsewhere a preview reads HEVC originals with the graphics chip's own decoder, unless hardware is turned off.
  if (!decoder && !exporting && !opts.softwareDecode && opts.hwaccel !== "none") decoder = opts.retryDecoder ?? await platformDecoder(opts.ffmpegPath);
  // Trim [aout] by exact sample count rather than duration: when an adelay clip is input 0 of amix,
  // its leading silence carries AV_NOPTS_VALUE PTS, which makes atrim=duration stop at the delay boundary.
  const splitEnd = opts.splits?.length ? Math.max(...opts.splits.map(s => sampleCount(snapped.start, s.range.end, settings.sampleRate))) : 0;
  const audioSamples = opts.pictureOnly ? undefined : Math.max(1, sampleCount(snapped.start, snapped.end, settings.sampleRate), splitEnd);
  // Multi-output software runs open one libx264 encoder per split in the same process; bound per-output
  // threads so 4-8 parallel encoders do not each spin up a full host-sized thread pool and frame lookahead buffer.
  const splitSoftwareThreads = encoder === "libx264" && (opts.splits?.length ?? 0) > 1
    ? ["-threads", String(Math.max(1, Math.min(opts.splits!.length > 4 ? 2 : 4, Math.floor(availableParallelism() / opts.splits!.length))))]
    : [];
  const outputOptions = (pixelFormat: string) => [
    "-map_chapters", "-1",
    "-c:v", encoder,
    ...encodingArgs,
    ...splitSoftwareThreads,
    // Bound the amount of video a random seek must decode in an editor preview.
    ...(quality === "preview" ? ["-g", String(Math.max(1, Math.round(settings.fps / 2)))] : []),
    ...(pixelFormat === "vaapi" ? [] : ["-pix_fmt", pixelFormat]),
    "-r", fnum(settings.fps),
    ...(opts.pictureOnly ? [] : audioEncoding(settings, quality === "preview" && opts.exportHeight !== undefined)),
    ...(quality === "preview" && !opts.pictureOnly && !opts.splits?.length ? previewClock(settings) : []),
    ...(opts.cacheIntermediate ? [] : ["-movflags", "+faststart"]),
    ...(opts.extraArgs ?? []),
  ];
  const outputArgs = outputOptions(pixelFormat);
  const native = await nativeMovie(project, timeline, snapped, output, size, opts, outputArgs);
  if (native) return native;
  // On a native miss, render the same parent graph as normal, then trim its output by
  // frame number. Replanning at the window start changes fractional source placement.
  const section = opts.playbackSection ? snapRange(opts.playbackSection, settings.fps) : snapped;
  const splits = opts.playbackSection ? [{ range: snapped, output }] : opts.splits;
  const finishGrade = opts.videoEncoder.nativeHdr && !opts.softwareDecode &&
    opts.pictureOnly && !splits?.length && !opts.extraArgs?.length && gradedCameraCut(project, timeline, section, opts.transitions);
  const graph = await buildFilterGraph(project, timeline, section, {
    outputHdr: finishGrade ? undefined : opts.videoEncoder.hdr,
    directPicture: !!device,
    verifyCoverEdges: opts.verifyCoverEdges ?? true,
    copyOpaque: exporting && (opts.copyOpaque ?? true),
    transitions: opts.transitions,
    transitionPacks: opts.transitionPacks,
    indexedInputs: opts.indexedInputs ?? true,
    rowThreads: opts.editorWaiting,
    signal: opts.signal,
    pictureOnly: opts.pictureOnly,
    audioSamples,
    pictureSource: resolver && (async (...args) => {
      const source = await resolver(...args);
      if (source) proxyUsed = true;
      return source;
    }),
    decoder: opts.softwareDecode ? undefined : decoder,
    mediaRoot: opts.mediaRoot,
    lutRoots: opts.lutRoots,
    width: size.width,
    height: size.height,
    tempDir: opts.tempDir,
    probes: opts.probes,
    fontFile: opts.fontFile,
    fontDirs: opts.fontDirs,
    ffmpegPath: opts.ffmpegPath,
    ffprobePath: opts.ffprobePath,
    chromePath: opts.chromePath,
    captionRenderer: opts.captionRenderer,
  });

  let args: string[];
  const vaapiPrefix = vaapiDevice ? ["-vaapi_device", vaapiDevice] : [];
  if (splits?.length) {
    const lines = splitLines(splits, section, settings.fps, settings.sampleRate, !opts.pictureOnly, !!vaapiDevice);
    await fs.appendFile(graph.scriptPath, lines, "utf8");
    graph.graph += lines;
    const inputs = graph.args.slice(0, graph.args.indexOf(graph.scriptPath) + 1);
    args = ["-y", ...vaapiPrefix, ...inputs, ...splits.flatMap((s, k) => [
      "-map", `[sv${k}]`, ...(opts.pictureOnly ? [] : ["-map", `[sa${k}]`]), ...outputArgs, s.output,
    ])];
  } else {
    let graphArgs = graph.args;
    if (vaapiDevice) {
      const upload = ";\n[vout]format=nv12,hwupload[vout_vaapi]\n";
      await fs.appendFile(graph.scriptPath, upload, "utf8");
      graph.graph += upload;
      graphArgs = graph.args.map((arg, i) => arg === "[vout]" && graph.args[i - 1] === "-map" ? "[vout_vaapi]" : arg);
    }
    args = ["-y", ...vaapiPrefix, ...graphArgs, ...outputArgs, output];
  }

  /** Render the range again with `changes`, keeping this attempt's notes, and say why. */
  const retryWith = async (changes: Partial<RenderOptions>, why?: string) => {
    const fallback = await renderRange(project, timeline, range, output, { ...opts, ...changes });
    // The second try reads the index again and may have said the same of it.
    fallback.warnings.push(...notes.filter(note => !fallback.warnings.includes(note)));
    if (why) fallback.warnings.push(why);
    return fallback;
  };

  const started = Date.now();
  try {
    for (const file of opts.splits?.map(s => s.output) ?? [output]) await fs.mkdir(path.dirname(path.resolve(file)), { recursive: true });
    const execution = {
      ffmpegPath: opts.ffmpegPath,
      signal: opts.signal,
      // Each part restarts its clock, so ffmpeg's output time no longer measures the whole range.
      onProgress: opts.onProgress && !opts.splits?.length ? (t: number) => opts.onProgress!(Math.min(1, t / graph.duration)) : undefined,
    };
    if (finishGrade) {
      const result = await nativeMovie(project, timeline, snapped, output, size, opts, outputArgs, graph.args);
      if (result && (!graph.coversComplete || await graph.coversComplete())) return result;
      opts.signal?.throwIfAborted();
      // Rebuild the original HDR graph. The SDR intermediate must never be published.
      return await retryWith({ videoEncoder: { ...opts.videoEncoder, nativeHdr: undefined } });
    }
    let retriedInput = false;
    try {
      const directArgs = device && graph.directPicture && await encodeDirectPicture(graph, device,
        opts.indexedInputs ?? true, outputOptions(device.format), output, execution);
      if (directArgs) args = directArgs;
      else await withStreamInfoFallback(args, opts.signal, actual => {
        args = actual;
        return runFfmpeg(actual, execution);
      }, error => {
        if (hardwareEncoderFailure(error, encoder)) throw error;
        retriedInput = true;
        notes.push(`A movie's index could not be used for this range (${failureReason(error)}); scanned the file instead.`);
      });
    } catch (error) {
      if (!(error instanceof FfmpegError) || opts.signal?.aborted) throw error;
      // A source can change shape after the header was read. Blend then rejects the mismatched
      // frames. Retry before publishing any section, just as when the filter is unavailable.
      if (graph.copiedOpaque && /blend|reinitializing filters/i.test(error.stderr)) {
        return await retryWith({ copyOpaque: false }, `Could not copy a full-size layer (${failureReason(error)}). Used normal overlays.`);
      }
      // A rejected filter can also leave a hardware encoder with no first frame. Retry the
      // compositor above before treating that secondary diagnostic as a device failure.
      if (hardwareEncoderFailure(error, encoder) || !args.includes("-hwaccel")) throw error;
      const next = typeof decoder === "object" && nextVaapiDecoder(decoder.remaining);
      const fallback = next ? await retryWith({ retryDecoder: next }) : await retryWith({ softwareDecode: true },
        `Hardware decoding was unavailable for this range (${failureReason(error)}); used software decoding.`);
      if (isPlatformDecoder(decoder)) platformDecoderFailed(decoder, error);
      return fallback;
    }
    // Retry here, before the caller can publish any output (including separately encoded splits) to the cache.
    // An input retry may have left a record from its failed first pass. Never use that as proof.
    if (graph.coversComplete && (retriedInput || !await graph.coversComplete())) {
      opts.signal?.throwIfAborted();
      return await retryWith({ verifyCoverEdges: false, indexedInputs: retriedInput ? false : opts.indexedInputs });
    }
    if (opts.videoEncoder.ambientViewing && opts.videoEncoder.name !== "libx264") {
      for (const file of splits?.map(s => s.output) ?? [output]) {
        await setMp4AmbientViewing(file, opts.videoEncoder.ambientViewing, opts.signal);
      }
    }
    opts.onProgress?.(1);
  } catch (e) {
    if (proxyUsed && !opts.signal?.aborted && e instanceof FfmpegError && /no such file|invalid data|error opening input/i.test(e.stderr)) {
      return await retryWith({ pictureSource: undefined },
        `A preview copy could not be read for this range (${failureReason(e)}); rendered from the original files.`);
    }
    if (graph.coversComplete && !opts.signal?.aborted && e instanceof FfmpegError &&
        /no such filter: ['"]?metadata|Parsed_metadata_\d+|cover-\d+\.txt/i.test(e.stderr)) {
      return await retryWith({ verifyCoverEdges: false }, `Could not verify the upper picture (${failureReason(e)}). Rendered all layers.`);
    }
    // The graph is the thing you need to debug a failed render; keep it with the error.
    if (e instanceof FfmpegError) e.message += `\n--- filter graph ---\n${graph.graph}`;
    throw e;
  } finally {
    await graph.cleanup();
  }

  return {
    output,
    range: snapped,
    duration: opts.playbackSection ? snapped.end - snapped.start : graph.duration,
    width: graph.width,
    height: graph.height,
    fps: graph.fps,
    encoder,
    warnings: [...graph.warnings, ...notes],
    args,
    elapsedMs: Date.now() - started,
    ...(graph.captionFallback && { captionFallback: true as const }),
  };
}
