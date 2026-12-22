// All offsets into the file are local seconds. origin maps local zero to the
// source or version time displayed to the editor (e.g. a rendered segment).
import { randomUUID } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import type { TimeRange } from "@scarlet/timeline";
import { FFMPEG_QUIET_ARGS, LOCAL_MEDIA_INPUT, SOURCE_AUDIO_CLOCK, agreesColor, even, failureReason, ffSeconds, FfmpegError, hardwarePictureTimeout, hasDrawtext, resolveFfmpeg, runCapture } from "./exec.js";
import { drawtextFontArg } from "./fonts.js";
import { removeTemporary } from "./heldFile.js";
import { CUDA_FRAMES_INPUT, VIDEOTOOLBOX_INPUT, rangeInput } from "./mediaInput.js";
import { heldFrames, pictureInput, sampledInput } from "./pictureSeek.js";
import { probeMedia, withDecoderFallback, type FfprobeOutput } from "./probe.js";
import { stillLookFilters, toneMapFilters, type HdrTransfer, type SdrLook } from "./hdr.js";
import { logConversionFilters } from "./effects.js";
import { colorInputFilters, logInputFilters, type LogConversion } from "./logConversion.js";
import { JPEG_COLOR } from "./frame.js";
import { waveformFromPcm } from "./waveform.js";
import { audioMapArgs, audioMixStreamsFilter, resolveAudioTrack, type HeardAudio } from "./audioTrack.js";

function decodeInput(source: string[], decoder?: SheetOptions["decoder"]) {
  // CUDA frames stay on the GPU until `shrinkFirst` scales them. VideoToolbox frames come back to memory.
  const hardware = decoder === "cuda" ? CUDA_FRAMES_INPUT : decoder ? VIDEOTOOLBOX_INPUT : [];
  return [...FFMPEG_QUIET_ARGS, ...hardware, ...source];
}
const input = (file: string, range: TimeRange) => decodeInput(rangeInput(file, range));

/**
 * On CUDA, scale on the GPU to the size `filter` reads, then bring only those small frames back to memory. Copying
 * whole 4K frames back and scaling them on the CPU was slower than not using the GPU at all: on a 10 s window of a
 * 4K recording, CPU decoding took 2.5 s and 17 s of CPU, and GPU decoding and scaling 1.4 s and 1.5 s of CPU.
 */
function inputScaler(tags: string[]) {
  return (decoder: SheetOptions["decoder"], size: string, filter: string) => [
    ...decoder === "cuda" ? [`scale_cuda=${size}:interp_algo=bicubic:format=yuv420p,hwdownload,format=yuv420p`] : [], ...tags, filter].join(",");
}

/**
 * How far past a picture's start a time can be and still mean that picture. The tools write times to the millisecond,
 * and Matroska stores its pictures' own times so.
 */
export const ROUNDED_TIME_SLACK = 0.0015;

/**
 * The time of each picture `showinfo` ("n:   0 pts:  0 pts_time:0") or `metadata` ("frame:0    pts:0  pts_time:0")
 * wrote about. FFmpeg writes a line in pieces, so another thread's words can stand right before these.
 */
export function loggedPictureTimes(log: string, filter: "showinfo" | "metadata"): number[] {
  return Array.from(log.matchAll(filter === "showinfo" ? /n:\s*\d+\s+pts:\s*-?\d+\s+pts_time:\s*([-+.\deE]+)/g
    : /frame:\s*\d+\s+pts:\s*-?\d+\s+pts_time:\s*([-+.\deE]+)/g), m => Number(m[1]));
}

export function sampleTimes(duration: number, fps: number, count: number, scenes: number[], focus?: number) {
  const last = Math.max(0, duration - 1 / fps);
  if (focus === undefined && scenes.length === 0) {
    const n = Math.max(1, Math.min(count, 1 + Math.round(last * fps)));
    return Array.from({ length: n }, (_, i) => i * last / Math.max(1, n - 1));
  }
  const times = new Set([0, last]);
  if (focus !== undefined) {
    for (const time of [focus - 1 / fps, focus]) times.add(Math.max(0, Math.min(last, time)));
  }
  const capacity = count - times.size;
  for (let i = 0; i < Math.min(capacity, scenes.length); i++) {
    const at = scenes[Math.floor(i * scenes.length / Math.min(capacity, scenes.length))]!;
    if (at > 0 && at < last) times.add(at);
  }
  // Fill the largest uncovered interval first, including in a single long shot.
  while (times.size < count) {
    const sorted = [...times].sort((a, b) => a - b);
    let start = 0, gap = 0;
    for (let i = 1; i < sorted.length; i++) {
      const width = sorted[i]! - sorted[i - 1]!;
      if (width > gap) { gap = width; start = sorted[i - 1]!; }
    }
    if (gap < 1.5 / fps) break;
    times.add(start + gap / 2);
  }
  return [...times].sort((a, b) => a - b);
}

const sheetSize = "w='max(2,trunc(min(320,180*dar)/2)*2)':h='max(2,trunc(min(180,320/dar)/2)*2)'";
export const sheetScale = `scale=${sheetSize}`;
/** A frame counts as changed when any 192x108 grey pixel moves by more than this many levels. */
const ACTIVITY_THRESHOLD = 24;
/** A 720p preview copy reads thin features one or two grey levels fainter than its 4K original,
 * and its own noise stays under five. Two levels lower keeps copy sheets at least as sensitive. */
export const PREVIEW_COPY_ACTIVITY_THRESHOLD = 22;
const activityFilterAt = (threshold: number) => `scale=192:108,format=gray,tblend=all_mode=difference,bbox=min_val=${threshold}`;
export const activityFilter = activityFilterAt(ACTIVITY_THRESHOLD);

/** Said with a sheet drawn without its time labels, because the FFmpeg in use can't draw text. */
export const UNLABELLED_SHEET = "The pictures have no time labels because this copy of FFmpeg can’t draw text: `timestamps` gives each picture’s time, "
  + "left to right and top to bottom. Installing FFmpeg with Scarlet’s setup instructions and restarting Scarlet brings the labels back.";

/** Each picture with its time under it; without `labels`, the same layout with the strip left blank. */
function tileSheet(count: number, labels: boolean, toneMap: string[] = [], mode?: "overview" | "mixed-jpeg") {
  const overview = mode === "overview";
  const dynamic = mode === "mixed-jpeg" ? ":eval=frame" : "";
  const columns = overview ? count : Math.min(3, count);
  const rows = Math.ceil(count / columns);
  const labelFont = drawtextFontArg();
  return [...overview ? ["pad=384:240:0:0"] : [sheetScale + dynamic, ...toneMap, "pad=320:204:(ow-iw)/2:(180-ih)/2" + dynamic], "setsar=1",
    ...labels ? [`drawtext=${labelFont}:text='%{pts\\:flt} s':fontsize=16:fontcolor=white:x=6:y=${overview ? 219 : 183}`] : [],
    `tile=${columns}x${rows}:nb_frames=${count}:padding=2:color=black`].join(",");
}

export async function packSheet(frames: Buffer[], timestamps: number[], raw: boolean | "overview" | "mixed-jpeg", signal?: AbortSignal) {
  const overview = raw === "overview";
  // Changing JPEG dimensions normally resets the tile filter and drops earlier pictures. Keep its state
  // while recomputing the scale and padding for each picture in a mixed-camera sheet.
  const input = raw === true || overview ? ["-f", "rawvideo", "-pixel_format", overview ? "rgb24" : "yuv420p", "-video_size", overview ? "384x216" : "320x180"]
    : [...raw === "mixed-jpeg" ? ["-reinit_filter", "0"] : [], "-f", "image2pipe", "-c:v", "mjpeg"];
  const pts = timestamps.map((t, i) => `eq(N,${i})*${Math.round(t * 1e6)}`).join("+");
  const labels = await hasDrawtext();
  const { stdout } = await runCapture(resolveFfmpeg(), ["-nostdin", "-v", "error", ...input, "-i", "pipe:0",
    "-vf", `settb=AVTB,setpts='${pts}',${tileSheet(frames.length, labels, [], typeof raw === "string" ? raw : undefined)}`, "-frames:v", "1", "-c:v", "mjpeg", "-q:v", "4", "-f", "image2pipe", "pipe:1"],
    { stdin: Buffer.concat(frames), signal, maxStdout: 2 * 1024 * 1024 });
  if (!stdout.length) throw new Error("No contact sheet produced.");
  return { timestamps, columns: overview ? frames.length : Math.min(3, frames.length), jpeg: stdout.toString("base64"), ...!labels && { note: UNLABELLED_SHEET } };
}

interface SheetOptions {
  origin: number; fps: number; count: number; mode: "uniform" | "scene" | "activity"; focus?: number; signal?: AbortSignal;
  sourceWidth?: number;
  /** For reading a preview copy instead of the original. */
  activityThreshold?: number;
  /**
   * Decode on the GPU. VideoToolbox frames come back to memory for the same filters; CUDA frames are scaled on the
   * GPU first. Falls back to the CPU when the driver can't decode the stream, and CUDA is skipped for a file whose
   * frames need turning (`storedAsShown`).
   */
  decoder?: "cuda" | "videotoolbox";
  /** The file's HDR transfer (`MediaAsset.color.hdr`): the pictures are tone-mapped to SDR, on the CPU. */
  hdr?: HdrTransfer;
  /** How the file's HLG picture becomes SDR (`MediaAsset.color.sdrLook`): as the phone that recorded it shows it. */
  sdrLook?: SdrLook;
  /** The file's camera Log conversion: the pictures are shown in ordinary colour, on the CPU, from the original or its preview copy alike. */
  log?: LogConversion;
  /** The recording's size when the file is a preview copy of it (`FrameOptions.recording`). */
  recording?: { width?: number; height?: number };
  /** Hears why the window was read the slower way: the GPU could not decode it, or its pictures could not be kept from one read. */
  onFallback?: (reason: string) => void;
}

export async function contactSheet(file: string, range: TimeRange, opts: SheetOptions) {
  // CUDA frames stay on the GPU, where a clip stored sideways is not turned, so that clip decodes on the CPU.
  // VideoToolbox frames come back to memory and are turned as usual.
  // An HDR picture is tone-mapped on the CPU, which the bundled builds have no GPU filter for.
  return withDecoderFallback(file, onCpuForHdr(opts), "window", async decoder => {
    let failed: unknown;
    const sheet = await sheetFrom(file, range, { ...opts, decoder }).catch((error: unknown) => { failed = error; return undefined; });
    opts.signal?.throwIfAborted();
    // Where no picture starts in the window, the read goes on to the first one after it, or fails at the end.
    if ((sheet && sheet.timestamps[0]! < opts.origin + range.end) || (failed instanceof FfmpegError && failed.killedBy)) return sheet ?? Promise.reject(failed);
    return await stillSheet(file, range, { ...opts, decoder }).catch(() => undefined) ?? sheet ?? Promise.reject(failed);
  });
}

/** What is on screen all through a window that no picture starts in: a screen recorder writes none while nothing moves. */
async function stillSheet(file: string, range: TimeRange, opts: SheetOptions) {
  const { input, opening } = await pictureInput(file, range, { signal: opts.signal, compared: true });
  if (!opening) return;
  const shrinkFirst = inputScaler(await colorInputFilters(file, opts));
  const picture = [opening + "showinfo=checksum=0", sheetScale, ...await toneMapFilters(opts.hdr, undefined, opts.sdrLook), ...logConversionFilters(opts.log), ...stillLookFilters(opts.sdrLook), JPEG_COLOR, ...heldFrames(0, 0.001, 1, 1)].join(",");
  const { stdout, stderr } = await runCapture(resolveFfmpeg(), [...decodeInput(input, opts.decoder), "-map", "0:v:0", "-an", "-vf", shrinkFirst(opts.decoder, sheetSize, picture),
    "-frames:v", "1", "-c:v", "mjpeg", "-q:v", "2", "-f", "image2pipe", "-"], { signal: opts.signal, hardwareTimeoutMs: hardwarePictureTimeout(), maxStdout: 2 * 1024 * 1024 });
  if (!stdout.length || loggedPictureTimes(stderr, "showinfo").some(at => at >= 0)) return;
  return { ...await packSheet([stdout], [opts.origin + range.start], false, opts.signal), changedFrames: opts.mode === "activity" ? 0 : undefined };
}

/** A sheet's colours, before its pictures are laid out. Around them FFmpeg before 7 draws a dark grey for black, except in these layouts. */
const sheetColor = async (bin?: string) => [JPEG_COLOR, ...await agreesColor(bin) ? [] : ["format=yuvj420p|yuvj422p|yuvj444p"]];

/** CUDA keeps frames on the GPU, where an HDR picture can't be tone-mapped. VideoToolbox frames come back to memory. */
const onCpuForHdr = <O extends { hdr?: HdrTransfer; sdrLook?: SdrLook; log?: LogConversion; decoder?: SheetOptions["decoder"] }>(opts: O): O =>
  (opts.hdr || opts.sdrLook === "iphone" || opts.log) && opts.decoder === "cuda" ? { ...opts, decoder: undefined } : opts;

/**
 * A sheet of evenly spaced frames over a window longer than this goes straight to each of its frames instead of
 * decoding every frame between them. Read through, a 4K original's 218 s took 51 s on the CPU, and 120 s took 31 s.
 */
const READ_THROUGH_SHEET_SECONDS = 120;

async function sheetFrom(file: string, range: TimeRange, opts: SheetOptions) {
  const duration = range.end - range.start;
  if (opts.mode === "uniform" && duration > READ_THROUGH_SHEET_SECONDS + 1e-6) return seekSheet(file, range, opts);
  if ((opts.sourceWidth ?? 0) >= 1280 && opts.mode !== "uniform" && duration <= 12 && duration * opts.fps <= 540) {
    try { return await readSheet(file, range, opts, true); }
    catch (error) { // A dense VFR window or unsupported pixel format can use two source reads.
      opts.signal?.throwIfAborted();
      if (error instanceof FfmpegError && error.killedBy) throw error;
      opts.onFallback?.(`This window's pictures could not be kept from one read (${failureReason(error)}); read it twice.`);
    }
  }
  return readSheet(file, range, opts, false);
}

async function readSheet(file: string, range: TimeRange, opts: SheetOptions, retainPictures: boolean) {
  const shrinkFirst = inputScaler(await colorInputFilters(file, opts));
  const source = await pictureInput(file, range, { signal: opts.signal }), { opening } = source;
  const args = decodeInput(source.input, opts.decoder);
  // An HDR picture is tone-mapped once it is sheet-sized, so the model sees what a normal screen shows.
  const toneMap = await toneMapFilters(opts.hdr, undefined, opts.sdrLook);
  // A Log picture is converted once it is sheet-sized too, whether read from the original or its preview copy.
  const fromLog = logConversionFilters(opts.log);
  const stillLook = stillLookFilters(opts.sdrLook);
  const duration = range.end - range.start;
  const origin = opts.origin + range.start;
  const bin = resolveFfmpeg();
  const optsIO = { signal: opts.signal, hardwareTimeoutMs: hardwarePictureTimeout(duration), maxStdout: 2 * 1024 * 1024 };
  // Measure motion at the original decode cadence. For a short high-resolution
  // window, keep lossless sheet-size frames and their original variable PTS in
  // a bounded NUT stream, avoiding a second decode of the original GOPs.
  let changes: number[] | undefined;
  let scenes: number[] = [];
  let pictures: Buffer | undefined;
  if (opts.mode !== "uniform") {
    const activity = opts.mode === "activity";
    const filter = activity
      ? shrinkFirst(opts.decoder, "192:108", opening + activityFilterAt(opts.activityThreshold ?? ACTIVITY_THRESHOLD) + ",metadata=print:key=lavfi.bbox.w:file='pipe\\:2'")
      : shrinkFirst(opts.decoder, "160:-2", opening + "scale=160:-2,select='gt(scene,0.22)',showinfo=checksum=0");
    const tiles = retainPictures ? ["-map", "0:v:0", "-an", "-vf",
      shrinkFirst(opts.decoder, sheetSize, opening + [sheetScale, ...toneMap, ...fromLog, ...stillLook, JPEG_COLOR,
        toneMap.length || fromLog.length || stillLook.length ? "format=yuv420p" : "format=yuv420p|yuv422p|yuv444p"].join(",")), "-fps_mode", "passthrough",
      "-enc_time_base", "demux", "-threads", "1", "-c:v", "rawvideo", "-f", "nut", "pipe:1"] : [];
    const scan = await runCapture(bin, [...args, ...(activity ? ["-map", "0:v:0"] : []), "-an", "-vf", filter,
      "-f", "null", "-", ...tiles], { ...optsIO, maxStdout: 48 * 1024 * 1024 });
    if (activity) changes = loggedPictureTimes(scan.stderr, "metadata");
    else scenes = loggedPictureTimes(scan.stderr, "showinfo");
    if (retainPictures) pictures = scan.stdout;
  }
  const times = sampleTimes(duration, opts.fps, opts.count, changes ?? scenes,
    opts.focus === undefined ? undefined : opts.focus - origin);
  const labels = await hasDrawtext(bin);
  // Kept pictures have their colour already.
  const graph = selectedSheet(duration, times, origin, labels, pictures ? [] : [...toneMap, ...fromLog, ...stillLook, ...await sheetColor(bin)]);
  const selectedInput = pictures
    ? [...FFMPEG_QUIET_ARGS, "-copyts", "-color_range", "pc", "-f", "nut", "-i", "pipe:0"] : args;
  const { stdout, stderr } = await runCapture(bin, [...selectedInput, "-map", "0:v:0", "-an", "-vf", pictures ? graph : shrinkFirst(opts.decoder, sheetSize, opening + graph),
    "-frames:v", "1", "-c:v", "mjpeg", "-q:v", "4", "-f", "image2pipe", "-"], { ...optsIO, stdin: pictures });
  return { ...sheetResult(stdout, stderr, times.length), changedFrames: changes?.length, ...!labels && { note: UNLABELLED_SHEET } };
}

/**
 * Evenly spaced frames, each read on its own from the keyframe before it: the first displayed frame at or after each
 * target, with its actual PTS, as `selectedSheet` picks them from a read-through.
 */
async function seekSheet(file: string, range: TimeRange, opts: SheetOptions) {
  const shrinkFirst = inputScaler(await colorInputFilters(file, opts));
  const duration = range.end - range.start, start = opts.origin + range.start;
  const picture = [sheetScale, ...await toneMapFilters(opts.hdr, undefined, opts.sdrLook), ...logConversionFilters(opts.log), ...stillLookFilters(opts.sdrLook), JPEG_COLOR, "showinfo=checksum=0"].join(",");
  const times = sampleTimes(duration, opts.fps, opts.count, [], opts.focus === undefined ? undefined : opts.focus - start);
  const frames: Buffer[] = [], timestamps: number[] = [];
  for (const time of times) {
    // The file's own timestamps, from its start (`-copyts -start_at_zero`): a time measured from each seek would carry
    // that seek's rounding into the stream's time base, and label 145.6 s as 145.599974.
    const from = range.start + Math.max(0, time - ROUNDED_TIME_SLACK);
    const source = await pictureInput(file, { start: from, end: range.end }, { signal: opts.signal, clock: from });
    const { stdout, stderr } = await runCapture(resolveFfmpeg(), [...decodeInput(source.input, opts.decoder),
      "-copyts", "-start_at_zero", "-map", "0:v:0", "-an", "-vf", shrinkFirst(opts.decoder, sheetSize, source.opening + picture),
      "-frames:v", "1", "-c:v", "mjpeg", "-q:v", "2", "-f", "image2pipe", "-"], { signal: opts.signal, hardwareTimeoutMs: hardwarePictureTimeout(), maxStdout: 2 * 1024 * 1024 });
    const [at] = loggedPictureTimes(stderr, "showinfo");
    if (!stdout.length || at === undefined) continue;
    // Two targets can land on one displayed frame across a still stretch of a screen recording: it is kept once, as
    // `selectedSheet` keeps it.
    const shown = opts.origin + at;
    if (timestamps.some(t => Math.abs(t - shown) < 1e-6)) continue;
    frames.push(stdout);
    timestamps.push(shown);
  }
  if (!frames.length) throw new Error("No video frame decoded in this window.");
  return packSheet(frames, timestamps, false, opts.signal);
}

/** Select the first displayed frame crossing each target and report its actual PTS. */
function selectedSheet(duration: number, times: number[], origin: number, labels: boolean, toneMap: string[]) {
  const select = ["isnan(prev_t)", ...times.slice(1).map(t => {
    const threshold = Math.max(0, t - ROUNDED_TIME_SLACK).toFixed(6);
    return `lt(prev_t,${threshold})*gte(t,${threshold})`;
  })].join("+");
  return [`trim=duration=${duration}`, `select='${select}'`, "settb=AVTB",
    `setpts=PTS+${origin}/TB`, "showinfo=checksum=0", tileSheet(times.length, labels, toneMap)].join(",");
}

function sheetResult(picture: Buffer, log: string, count: number) {
  const timestamps = loggedPictureTimes(log, "showinfo");
  if (!picture.length || !timestamps.length) throw new Error("No video frame decoded in this window.");
  return { timestamps, columns: Math.min(3, count), jpeg: picture.toString("base64") };
}

/** Where and when a picture changes over a window: what an activity sheet looks for, as numbers. */
export interface PictureActivity {
  /** Frames that differ from the one before, of about `frames` in the window. */
  changedFrames: number;
  frames: number;
  /** Share of the frame (0 to 1) inside the changed region, for the largest change and for the median one. */
  largestArea?: number;
  typicalArea?: number;
  /** Seconds, on the clock `origin` sets, of the largest change and of the last one. */
  largestAt?: number;
  lastChangeAt?: number;
}

interface ActivityOptions {
  log?: LogConversion;
  origin: number; fps: number; signal?: AbortSignal;
  maxFrames?: number;
  /** For reading a preview copy instead of the original. */
  threshold?: number;
  decoder?: SheetOptions["decoder"];
  /** Hears why the window was decoded on the CPU when the GPU was asked for. */
  onFallback?: (reason: string) => void;
}

/** Measure a window's frame-to-frame changes without drawing a sheet. It reads the same 192x108 grey frames an activity sheet does. */
export async function pictureActivity(file: string, range: TimeRange, opts: ActivityOptions): Promise<PictureActivity> {
  return withDecoderFallback(file, onCpuForHdr(opts), "window", decoder => activityFrom(file, range, { ...opts, decoder }));
}

async function activityFrom(file: string, range: TimeRange, opts: ActivityOptions): Promise<PictureActivity> {
  const shrinkFirst = inputScaler(await logInputFilters(file, opts));
  const source = await pictureInput(file, range, { signal: opts.signal, compared: true });
  // Ignore metadata carried in by the recording. The marker emits one record per measured frame, even when
  // no box was found, so a static high-frame-rate window consumes the same frame budget as moving footage.
  const filter = shrinkFirst(opts.decoder, "192:108", source.opening + "metadata=mode=delete," + activityFilterAt(opts.threshold ?? ACTIVITY_THRESHOLD) +
    ",metadata=mode=add:key=scarlet.activity:value=1,metadata=print:file='pipe\\:2'");
  const origin = opts.origin + range.start;
  const bins = new Uint32Array(192 * 108 + 1);
  const maxFrames = Math.min(8192, opts.maxFrames ?? 8192);
  let measured = 0, changed = 0, largest = 0, largestAt = 0, last = 0;
  let at = NaN, width = 0, height = 0;
  const record = () => {
    const area = width * height;
    if (!(at >= 0) || !area || area >= bins.length) return;
    bins[area] = bins[area]! + 1;
    changed++;
    last = origin + at;
    if (area > largest) { largest = area; largestAt = last; }
  };
  await runCapture(resolveFfmpeg(), [...decodeInput(source.input, opts.decoder), "-loglevel", "error", "-map", "0:v:0", "-an", "-vf", filter, "-f", "null", "-"], {
    signal: opts.signal, hardwareTimeoutMs: hardwarePictureTimeout(range.end - range.start), maxStdout: 1024 * 1024, maxStderr: 4 * 1024 * 1024,
    onStderrLine(line) {
      if (line.startsWith("frame:")) {
        record();
        if (++measured > maxFrames) throw new Error("Too many pictures to analyze in one window. Choose a shorter range.");
        at = Number(line.match(/\bpts_time:\s*([-+.\deE]+)/)?.[1]);
        width = height = 0;
      } else if (line.startsWith("lavfi.bbox.w=")) width = Number(line.slice("lavfi.bbox.w=".length));
      else if (line.startsWith("lavfi.bbox.h=")) height = Number(line.slice("lavfi.bbox.h=".length));
    },
  });
  record();
  const frames = Math.max(1, Math.round((range.end - range.start) * opts.fps));
  if (!changed) return { changedFrames: 0, frames };
  let median = 1, count = 0;
  for (; median <= largest; median++) {
    count += bins[median]!;
    if (count > Math.floor(changed / 2)) break;
  }
  const share = (pixels: number) => Math.round(pixels / (192 * 108) * 10000) / 10000;
  return { changedFrames: changed, frames: Math.max(frames, changed), largestArea: share(largest), typicalArea: share(median),
    largestAt: Math.round(largestAt * 1000) / 1000, lastChangeAt: Math.round(last * 1000) / 1000 };
}

export interface InspectionEvent extends TimeRange {
  kind: "black" | "freeze" | "level-rise" | "level-drop";
  deltaDb?: number;
}

/** Any black picture, and a picture that holds still for 0.4 s or more. */
const PICTURE_FAULTS = "blackdetect=d=0,freezedetect=n=-55dB:d=0.4,metadata=print:key=lavfi.black_start,metadata=print:key=lavfi.black_end";
const FAULT_EDGE = {
  black: /lavfi\.black_(start|end)=([\d.e+-]+)/gi,
  freeze: /lavfi\.freezedetect\.freeze_(start|end):\s*([\d.e+-]+)/gi,
} as const;

/** `audition`: also write the window's audio, padded to its length, to this file. */
function readReview(file: string, range: TimeRange, signal?: AbortSignal, sheet: string[] = [], audio?: HeardAudio, audition?: string) {
  const duration = range.end - range.start;
  return runCapture(resolveFfmpeg(), [...input(file, range), "-map", "0:v:0", "-an",
    "-vf", `trim=duration=${duration},scale=320:-2,${PICTURE_FAULTS}`,
    "-f", "null", "-", ...sheet, ...pcmOutputs(audio, [...audition ? [{ filter: auditionFilter(range), output: audition }] : [],
      { filter: SOURCE_AUDIO_CLOCK, output: "-" }])], { signal, maxStdout: sheet.length ? 1024 * 1024 : undefined });
}

export async function qualityEvents(file: string, range: TimeRange, origin: number, signal?: AbortSignal, audio?: HeardAudio): Promise<InspectionEvent[]> {
  const { stdout, stderr } = await readReview(file, range, signal, [], audio);
  return reviewEvents(stderr, stdout, range, origin);
}

/** Inspect one rendered cut window. Both picture filters see the same decoded frames,
 * and the same audio decode supplies both the level measurements and the optional padded audition. */
export async function reviewWindow(file: string, range: TimeRange,
  opts: Pick<SheetOptions, "origin" | "fps" | "count" | "focus" | "signal"> & { includeAudio?: boolean; tempDir: string; audio?: HeardAudio }) {
  const duration = range.end - range.start, start = opts.origin + range.start;
  const times = sampleTimes(duration, opts.fps, opts.count, [], opts.focus === undefined ? undefined : opts.focus - start);
  const scratch = join(opts.tempDir, `review-${randomUUID()}`);
  const picture = scratch + ".jpg";
  // An audition fills the requested time with silence after a microphone ends. Level readings use the actual samples.
  const audio = opts.includeAudio ? scratch + ".pcm" : undefined;
  const labels = await hasDrawtext();
  try {
    const sheet = ["-map", "0:v:0", "-an", "-vf", [...await colorInputFilters(file, opts), selectedSheet(duration, times, start, labels, await sheetColor())].join(","),
      "-frames:v", "1", "-c:v", "mjpeg", "-q:v", "4", "-f", "image2", "-update", "1", picture];
    const { stdout, stderr } = await readReview(file, range, opts.signal, sheet, opts.audio, audio);
    // ffmpeg writes no picture when the window decodes no frame: sheetResult then says so instead of naming a temp file.
    const sheetPicture = readFile(picture).catch((error: NodeJS.ErrnoException) => error.code === "ENOENT" ? Buffer.alloc(0) : Promise.reject(error));
    const [jpeg, audition] = await Promise.all([sheetPicture, audio && readFile(audio)]);
    return { ...sheetResult(jpeg, stderr, times.length), events: reviewEvents(stderr, stdout, range, opts.origin),
      wav: audition ? wavFromPcm(audition) : undefined, ...!labels && { note: UNLABELLED_SHEET } };
  } finally { await Promise.all([removeTemporary(picture), audio && removeTemporary(audio)]); }
}

export interface MovieFaults {
  /** Pictures the file plays, counted as they decode. */
  frames: number;
  /** In the file's own seconds. One that reaches the end stops at `end`. */
  black: TimeRange[];
  frozen: TimeRange[];
}

/** Read a whole movie once: how many pictures it plays, and where they are black or hold still. `end` is when its picture ends. */
export async function movieFaults(file: string, end: number, opts: Pick<SheetOptions, "decoder" | "onFallback" | "signal"> = {}): Promise<MovieFaults> {
  const shrinkFirst = inputScaler(await logInputFilters(file, opts));
  return withDecoderFallback(file, opts, "window", async decoder => {
    const found = { black: [] as TimeRange[], freeze: [] as TimeRange[] };
    const onset: { black?: number; freeze?: number } = {};
    const hardware = decoder === "cuda" ? CUDA_FRAMES_INPUT : decoder ? VIDEOTOOLBOX_INPUT : [];
    const { stdout } = await runCapture(resolveFfmpeg(), [...FFMPEG_QUIET_ARGS, ...hardware, ...LOCAL_MEDIA_INPUT, "-i", file, "-map", "0:v:0", "-an",
      "-vf", shrinkFirst(decoder, "320:-2", `scale=320:-2,${PICTURE_FAULTS}`), "-fps_mode", "passthrough",
      "-stats_period", "5", "-progress", "pipe:1", "-f", "null", "-"], {
      signal: opts.signal, hardwareTimeoutMs: hardwarePictureTimeout(end), maxStdout: 16 * 1024 * 1024, maxStderr: 256 * 1024 * 1024,
      onStderrLine(line) {
        for (const kind of ["black", "freeze"] as const) {
          for (const [, edge, at] of line.matchAll(FAULT_EDGE[kind])) {
            const start = onset[kind];
            if (edge === "start") onset[kind] = Number(at);
            else if (start !== undefined) {
              found[kind].push({ start, end: Number(at) });
              onset[kind] = undefined;
            }
          }
        }
      },
    });
    for (const kind of ["black", "freeze"] as const) {
      const start = onset[kind];
      if (start !== undefined && start < end) found[kind].push({ start, end });
    }
    const frames = Number(stdout.toString("utf8").match(/^frame=\s*(\d+)\s*$/gm)?.at(-1)?.replace(/\D/g, ""));
    if (!(frames > 0)) throw new Error("No picture could be read from this file.");
    return { frames, black: found.black, frozen: found.freeze };
  });
}

function reviewEvents(stderr: string, pcm: Buffer, range: TimeRange, origin: number) {
  const duration = range.end - range.start, start = origin + range.start;
  const events: InspectionEvent[] = [];
  // An interval reaching EOF has no closing metadata frame.
  for (const kind of ["black", "freeze"] as const) {
    let onset: number | undefined;
    for (const m of stderr.matchAll(FAULT_EDGE[kind])) {
      if (m[1] === "start") onset = Number(m[2]);
      else if (onset !== undefined) {
        events.push({ kind, start: start + onset, end: start + Number(m[2]) });
        onset = undefined;
      }
    }
    if (onset !== undefined) events.push({ kind, start: start + onset, end: start + duration });
  }
  // Compare adjacent ~80 ms RMS windows on the rendered mix. Silence is floored
  // at -60 dBFS so tiny changes in dither do not produce warnings.
  const points = Math.max(1, Math.round(duration / 0.08));
  const { rms } = waveformFromPcm(pcm, duration, points);
  const db = rms.map(v => 20 * Math.log10(Math.max(0.001, v)));
  for (let i = 1; i < points; i++) {
    const delta = db[i]! - db[i - 1]!;
    if (Math.abs(delta) < 12 || Math.max(db[i]!, db[i - 1]!) < -40) continue;
    const at = start + i * duration / points;
    events.push({ kind: delta > 0 ? "level-rise" : "level-drop", start: at, end: at, deltaDb: Math.round(delta) });
  }
  return events;
}

function auditionFilter(range: TimeRange) {
  return `${SOURCE_AUDIO_CLOCK},apad=whole_dur=${range.end - range.start}`;
}

/**
 * 16 kHz mono PCM outputs of the heard audio, each through its own filter. Every track mixed is one mix, split
 * between the outputs.
 */
function pcmOutputs(audio: HeardAudio | undefined, outputs: Array<{ filter: string; output: string }>) {
  const pcm = ["-ac", "1", "-ar", "16000", "-f", "s16le"];
  const resolved = resolveAudioTrack(audio?.audioTrack, audio?.audioStreamCount);
  if (resolved.mode === "single") return outputs.flatMap(({ filter, output }) => ["-vn", "-map", `0:a:${resolved.stream}`, "-af", filter, ...pcm, output]);
  const several = outputs.length > 1;
  const graph = [audioMixStreamsFilter(0, resolved.count, { outLabel: "heard", prefix: "heard_" }),
    ...several ? [`[heard]asplit=${outputs.length}${outputs.map((_, i) => `[heard${i}]`).join("")}`] : [],
    ...outputs.map(({ filter }, i) => `[heard${several ? i : ""}]${filter}[pcm${i}]`)];
  return ["-filter_complex", graph.join(";"), ...outputs.flatMap(({ output }, i) => ["-map", `[pcm${i}]`, ...pcm, output])];
}

export async function audition(file: string, range: TimeRange, signal?: AbortSignal, audio?: HeardAudio) {
  // 16 kHz mono 16-bit PCM is 32,000 bytes/s; allow headroom for up to SOURCE_AUDIO_MOST (60 s = ~1.92 MB).
  const maxStdout = Math.max(2 * 1024 * 1024, Math.ceil((range.end - range.start + 2) * 32_000));
  const { stdout } = await runCapture(resolveFfmpeg(), [...input(file, range), ...pcmOutputs(audio, [{ filter: auditionFilter(range), output: "-" }])], { signal, maxStdout });
  return wavFromPcm(stdout);
}

/** Enclose the requested sound. Nearest-frame rounding can cut off either end of the words. */
export function auditionRange(range: TimeRange, fps: number): TimeRange {
  const start = Math.floor(range.start * fps + 1e-7);
  return { start: start / fps, end: Math.max(start + 1, Math.ceil(range.end * fps - 1e-7)) / fps };
}

/** These short preview files start within one frame of the requested sound. Decode from the beginning:
 * seeking even to zero can drop the first AAC packet, depending on the video encoder and its keyframes.
 * Trim after decoding so a cached picture and an audio-only render give the listener the same samples. */
export async function auditionEdit(file: string, range: TimeRange, signal?: AbortSignal) {
  const samples = Math.max(1, Math.round((range.end - range.start) * 16000));
  const filter = `atrim=start=${ffSeconds(Math.max(0, range.start))},asetpts=PTS-STARTPTS,aresample=16000,apad=whole_len=${samples},atrim=end_sample=${samples}`;
  const { stdout } = await runCapture(resolveFfmpeg(), [...FFMPEG_QUIET_ARGS, ...LOCAL_MEDIA_INPUT, "-i", file,
    ...pcmOutputs(undefined, [{ filter, output: "-" }])], { signal, maxStdout: samples * 2 + 4096 });
  return wavFromPcm(stdout);
}

export class WatchClipTooLargeError extends Error {}

export interface WatchClipOptions {
  /** The seconds the clip's first frame is at on the clock it is about (the source, or the edit), drawn in its corner. */
  origin: number;
  /** What that clock is called in the corner: "source" or "edit". */
  clock: "source" | "edit";
  /** The sound to hear: a chosen track of a recording. None plays the file's first; `false` makes the clip silent. */
  audio?: HeardAudio | false;
  /** How many times slower the clip plays, for a closer look at motion. Past 1 it is silent. Default 1. */
  slow?: number;
  /**
   * A smaller copy of the file's picture to draw the frames from, whose clock runs `start` seconds behind the file's:
   * a 4K recording decodes about six times faster from its preview copy. The sound still comes from the file.
   */
  picture?: { file: string; start: number };
  /** The recording's size, for the colour of that copy (`FrameOptions.recording`). */
  recording?: { width?: number; height?: number };
  /** The file's HDR transfer: the picture is tone-mapped to SDR, so the model sees what a normal screen shows. */
  hdr?: HdrTransfer;
  /** How the file's HLG picture becomes SDR (`MediaAsset.color.sdrLook`): as the phone that recorded it shows it. */
  sdrLook?: SdrLook;
  /** A camera Log file's conversion to ordinary colour, as its frames and sheets get: flat Log footage misreads as washed out. */
  log?: LogConversion;
  /** Reject oversized output on disk before allocating a buffer for it. */
  maxBytes?: number;
  /** About the most the clip may weigh, where its ordinary size is too much: half the pictures, plainer sound and a ceiling on the picture's rate. */
  mostBytes?: number;
  /** A folder for the clip while it is encoded. */
  tempDir: string;
  signal?: AbortSignal;
}

/**
 * A small MP4 of a window of a file for a model to watch: 360 pictures high, with its sound in mono, and the clock it
 * is about in its top-left corner, so each frame says its own time ("source 00:00:20.400"). A model reads a video a
 * picture a second (Gemini through agy: the frame showing at .467 s of each) and hears 16 kHz sound, so the clip holds
 * two frames for each picture and no more: a 12-minute edit is 8 MB, half what it was at five frames a second and full
 * sound, with the same pictures and words read from it (2026-12-15). `mostBytes` makes it smaller still.
 * Played `slow` times slower it shows that many pictures of each second of the footage, the corner still on the
 * footage's own clock, and has no sound. An FFmpeg without drawtext leaves the corner out, and `labelled` says so.
 */
export async function watchClip(file: string, range: TimeRange, opts: WatchClipOptions): Promise<{ mp4: Buffer; labelled: boolean }> {
  const slow = Math.max(1, Math.round(opts.slow ?? 1));
  const seconds = range.end - range.start;
  const toneMap = await toneMapFilters(opts.hdr, undefined, opts.sdrLook);
  const silent = opts.audio === false || slow > 1, soundRate = opts.mostBytes ? 24_000 : 32_000;
  const pictureRate = opts.mostBytes && Math.max(16_000, Math.round(opts.mostBytes * 8 / (seconds * slow) * 0.97 - (silent ? 0 : soundRate)));
  // Two of the clip's frames for each picture the model takes, one where the clip has to be small (capped at 60 fps).
  const rate = Math.min(60, (pictureRate ? 1 : 2) * slow);
  // Drawn before the clip is slowed, so the corner counts the footage's seconds however slowly they play. `fps` shows
  // each frame the footage reached half a frame later, so that is the time drawn. Drawn on the footage's own frames, a
  // screen recording that saved nothing while its picture held still would show an old time for as long as it held.
  const corner = await hasDrawtext()
    ? [`drawtext=${drawtextFontArg()}:text='${opts.clock} %{pts\\:hms\\:${(opts.origin + 0.5 / rate).toFixed(3)}}':fontsize=h/24:fontcolor=white:box=1:boxcolor=black@0.6:boxborderw=4:x=8:y=8`]
    : [];
  const copy = opts.picture ?? { file, start: 0 };
  const source = await sampledInput(copy.file, { start: range.start - copy.start, end: range.end - copy.start }, rate, { signal: opts.signal });
  // Slowed, the pictures go through `fps` once more: the last one otherwise stays for only as long as it does at full speed.
  const picture = [...await colorInputFilters(copy.file, opts), "scale=-2:'min(360,ih)'", ...toneMap, ...logConversionFilters(opts.log), source.sample, "format=yuv420p", ...corner, ...(slow > 1 ? [`setpts=${slow}*PTS`, `fps=${rate / slow}`] : [])].join(",");
  // The picture is the first input. With a copy for it, or a read that starts early, the file is the second, read for
  // its sound alone.
  const apart = !!opts.picture || source.early;
  const inputs = [...decodeInput(source.input), ...(silent || !apart ? [] : rangeInput(file, range))];
  const sound = silent ? ["-an"] : audioMapArgs(opts.audio || undefined, { input: apart ? 1 : 0, filters: `${SOURCE_AUDIO_CLOCK},apad=whole_dur=${seconds}` });
  const out = join(opts.tempDir, `watch-${randomUUID()}.mp4`);
  try {
    await runCapture(resolveFfmpeg(), [...inputs, "-map", "0:v:0", "-vf", picture, ...sound,
      "-t", String(seconds * slow), "-fps_mode", "vfr", "-c:v", "libx264", "-preset", "medium", "-crf", pictureRate ? "34" : "30", "-g", "250",
      // A new page takes far more than a held one, so the ceiling is over twenty seconds.
      ...(pictureRate ? ["-maxrate", String(pictureRate), "-bufsize", String(pictureRate * 20)] : []),
      ...(silent ? [] : ["-c:a", "aac", "-b:a", String(soundRate), "-ar", "16000", "-ac", "1"]), "-movflags", "+faststart", "-y", out], { signal: opts.signal });
    if (opts.maxBytes !== undefined && (await stat(out)).size > opts.maxBytes) throw new WatchClipTooLargeError("This clip is too large to open.");
    return { mp4: await readFile(out, { signal: opts.signal }), labelled: corner.length > 0 };
  } finally {
    await removeTemporary(out);
  }
}

function wavFromPcm(stdout: Buffer) {
  // Write the true length. FFmpeg cannot finalize a WAV header on a pipe.
  const h = Buffer.alloc(44);
  h.write("RIFF"); h.writeUInt32LE(36 + stdout.length, 4); h.write("WAVEfmt ", 8);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(16000, 24); h.writeUInt32LE(32000, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write("data", 36); h.writeUInt32LE(stdout.length, 40);
  return Buffer.concat([h, stdout]).toString("base64");
}

/** The size a screen frame is read at: the recording's own, shrunk so its longer side is at most `maxSide`, in even pixels. */
export function screenFrameSize(width: number, height: number, maxSide = 1920) {
  const scale = Math.min(1, maxSide / Math.max(width, height));
  return { width: even(width * scale), height: even(height * scale) };
}

export interface ScreenFrameOptions {
  /** Restore transport tags before resizing a camera original. Screen analysis retains the original levels. */
  log?: LogConversion;
  /** Frames a second to read. */
  fps: number;
  /** The size `screenFrameSize` gave for this recording. */
  width: number; height: number;
  decoder?: SheetOptions["decoder"];
  /** The file's HDR transfer: the frames are tone-mapped to SDR, on the CPU. */
  hdr?: HdrTransfer;
  /** How the file's HLG picture becomes SDR (`MediaAsset.color.sdrLook`): as the phone that recorded it shows it. */
  sdrLook?: SdrLook;
  signal?: AbortSignal;
  onFallback?: (reason: string) => void;
  /**
   * Read every frame instead of `fps` a second, and hear the source second each one starts at: `range.start + i / fps`
   * can be up to a whole turn before it. A frame's second and its picture come in either order. A recording that
   * stands still gives the ones from before the window too, up to the one on screen as it starts.
   */
  onSecond?: (index: number, at: number) => void;
}

/**
 * Hand each frame of a window to `onFrame` as packed RGB, `fps` a second, frame `i` at `range.start + i / fps` source
 * seconds. Screen text is read from these: a 4K screen read at 1920 wide found the same lines as at full size, and
 * decodes in a quarter of the memory.
 */
export async function screenFrames(file: string, range: TimeRange, opts: ScreenFrameOptions, onFrame: (index: number, rgb: Buffer) => void | Promise<void>): Promise<number> {
  let delivered = 0;
  return withDecoderFallback(
    file,
    onCpuForHdr(opts),
    "window",
    decoder => framesFrom(file, range, { ...opts, decoder }, decoder ? (i, rgb) => { delivered = i + 1; return onFrame(i, rgb); } : onFrame),
    // Frames already handed over stay handed over: only fall back before the first frame is emitted.
    () => delivered === 0,
  );
}

/** Maximum continuous main-thread work while draining decoded RGB frames before yielding to pending I/O. */
const FRAME_SLICE_MS = 8;

/**
 * The frame a line of `metadata` is about, and its time. A damaged frame's error can stand right before them, as FFmpeg's
 * decoder writes to the log from its own threads: "error while decoding MB 14 5frame:170  pts:2866667" on Windows.
 */
export function loggedFrame(line: string): { index: number; microseconds: number } | undefined {
  const frame = /frame:\s*(\d+)\s+pts:\s*(-?\d+)/.exec(line);
  return frame ? { index: Number(frame[1]), microseconds: Number(frame[2]) } : undefined;
}

async function framesFrom(file: string, range: TimeRange, opts: ScreenFrameOptions, onFrame: (index: number, rgb: Buffer) => void | Promise<void>) {
  const { width, height, onSecond } = opts;
  const toneMap = [...await toneMapFilters(opts.hdr, undefined, opts.sdrLook), ...stillLookFilters(opts.sdrLook)].map(f => f + ",").join("");
  const shrinkFirst = inputScaler(await logInputFilters(file, opts));
  const args = (source: string[], pick: string) => [...decodeInput(source, opts.decoder), "-loglevel", "error", "-map", "0:v:0", "-an", "-vf",
    shrinkFirst(opts.decoder, `${width}:${height}`, `${pick},scale=${width}:${height}:flags=area,${toneMap}format=rgb24`)];
  if (!onSecond) {
    const { input, sample } = await sampledInput(file, range, opts.fps, { round: "down", signal: opts.signal });
    return captureRgbFrames(args(input, sample), opts, onFrame);
  }
  // `-copyts` keeps the file's own timestamps. Counted from the seek, they would round to the file's time base again.
  const { raw } = await probeMedia(file, { signal: opts.signal });
  const origin = Number((raw as FfprobeOutput).format?.start_time) || 0;
  const { input, opening } = await pictureInput(file, range, { signal: opts.signal, clock: origin + range.start, compared: true });
  let timed = 0;
  // Every frame leaves a line in the log with its time in whole microseconds: older FFmpegs round the seconds beside it.
  const frames = await captureRgbFrames([...args(input, opening + "settb=AVTB,metadata=mode=delete,metadata=mode=add:key=scarlet.frame:value=1,metadata=print:file='pipe\\:2':direct=1"),
    "-copyts", "-fps_mode", "passthrough"], { ...opts, onStderrLine(line) {
    const frame = loggedFrame(line);
    if (!frame) return;
    timed++;
    onSecond(frame.index, frame.microseconds / 1e6 - origin);
  } }, onFrame);
  if (timed < frames) throw new Error("This window's frames came without their times.");
  return frames;
}

/** Stream complete RGB24 frames from a file or composed timeline, yielding between batches. */
export async function captureRgbFrames(args: string[], opts: Pick<ScreenFrameOptions, "width" | "height" | "signal"> & { onStderrLine?: (line: string) => void },
  onFrame: (index: number, rgb: Buffer) => void | Promise<void>) {
  const size = opts.width * opts.height * 3;
  let pending: Buffer[] = [], held = 0, index = 0;
  let sliceStart = performance.now();
  await runCapture(resolveFfmpeg(), [...args, "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], {
    signal: opts.signal, maxStderr: opts.onStderrLine ? Infinity : 256 * 1024, onStderrLine: opts.onStderrLine,
    onStdoutChunk(chunk) {
      pending.push(chunk);
      held += chunk.length;
      if (held < size) return;
      const all = pending.length === 1 ? pending[0]! : Buffer.concat(pending, held);
      const complete = Math.floor(all.length / size) * size;
      const tail = all.length - complete;
      pending = tail ? [Buffer.from(all.subarray(complete))] : [];
      held = tail;
      return (async () => {
        for (let offset = 0; offset < complete; offset += size) {
          opts.signal?.throwIfAborted();
          await onFrame(index++, all.subarray(offset, offset + size));
          if (performance.now() - sliceStart >= FRAME_SLICE_MS) {
            await new Promise<void>(resolve => setImmediate(resolve));
            sliceStart = performance.now();
          }
        }
      })();
    },
  });
  return index;
}
