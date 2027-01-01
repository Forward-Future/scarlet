/**
 * Media inspection: ffprobe wrapper and media-kind detection, with content hashing from hashFile.ts.
 */
import type { BigIntStats } from "node:fs";
import { open, stat } from "node:fs/promises";
import path from "node:path";
import type { AudioStreamInfo, MediaAsset, MediaKind } from "@scarlet/timeline";
import { FFMPEG_BASE_ARGS, LOCAL_MEDIA_INPUT, MissingFilterError, addFfmpeg, failureReason, ffmpegMajor, logElapsed, logReason, logRender, resolveFfmpeg, resolveFfprobe, runCapture, runFfmpeg } from "./exec.js";
import { pictureColorOf, storedColors, YUV_PIX_FMTS, type PictureColor } from "./hdr.js";
import { restoreGraphicFile } from "./graphicRestore.js";
import { TILES_INPUT } from "./mediaInput.js";
import { cameraColor } from "./cameraMeta.js";
import { cudaDecodes, cudaFailedOn, formatFields } from "./cudaDecode.js";
export { cudaDecodes, forgetCudaFormats } from "./cudaDecode.js";
export { hashFile } from "./hashFile.js";

/**
 * A file's format as log fields, for the line its import leaves: the picture as a decoder sees it, then its rate,
 * bitrate, length, sound and container. `codec=h264 profile="High 4:2:2" pix_fmt=yuv422p10le width=3840 height=2160
 * fps=23.976 mbps=100.1 seconds=1063.2 audio_codec=pcm_s24le container=mov`. On 2026-11-29 a report's camera files
 * could be told apart only by their names, and what made them slow to decode was not in the log at all.
 */
export function mediaFormatFields(probe: ProbeResult): string {
  const fields = probe.hasVideo && !probe.isStillImage ? [formatFields(probe)] : probe.hasVideo ? [`codec=${probe.videoCodec ?? "unknown"} still=true`] : [];
  if (probe.fps > 0) fields.push(`fps=${Math.round(probe.fps * 1000) / 1000}`);
  if (probe.bitrate) fields.push(`mbps=${(probe.bitrate / 1e6).toFixed(1)}`);
  if (probe.duration > 0) fields.push(`seconds=${probe.duration.toFixed(1)}`);
  if (probe.audioCodec && /^[a-z0-9_]{1,24}$/.test(probe.audioCodec)) fields.push(`audio_codec=${probe.audioCodec}`);
  if (probe.formatName && /^[a-z0-9_,]{1,64}$/.test(probe.formatName)) fields.push(`container=${probe.formatName}`);
  return fields.join(" ");
}

export interface ProbeResult {
  previewClock?: { frameRate: string; startPts: number; videoStart?: number };
  path: string;
  /** Container duration in seconds (0 for still images). */
  duration: number;
  videoDuration?: number;
  videoFrameCount?: number;
  videoTimeBase?: string;
  /** Presentation time of the first picture relative to the input's seek origin. */
  videoStart?: number;
  /** The first picture's timestamp in its own stream, whatever its frame rate. */
  videoStartPts?: number;
  /** Frames per second of the first video stream (0 when there is none or it is a still). */
  fps: number;
  width: number;
  height: number;
  hasVideo: boolean;
  videoStreamCount?: number;
  hasAudio: boolean;
  /** All audio streams in the container, in stream order (`0:a:0`, `0:a:1`, ...). */
  audioStreams?: AudioStreamInfo[];
  /** Pixel format carries an alpha plane (png with transparency, ProRes 4444...). */
  hasAlpha: boolean;
  /** True for image2/png_pipe style demuxers or single-frame "video" streams. */
  isStillImage: boolean;
  /** The stream group that is the whole photo, where the file keeps it in tiles and each tile is a stream, as a phone's HEIC does. */
  tiles?: number;
  /** One tile's size, which Scarlet saved as the photo's before it read `tiles`. */
  tileSize?: { width?: number; height?: number };
  /** Whether a photo is stored on its side, with only its own tag to say so. `width` and `height` are as it is shown. Unset when that tag couldn't be read. */
  turned?: boolean;
  videoCodec?: string;
  videoCodecTag?: string;
  /** The video codec's profile as FFmpeg names it ("High", "High 4:2:2", "Main 10"): with `pixFmt`, what a GPU decoder must read. */
  videoProfile?: string;
  videoBFrames?: number;
  /**
   * An HEVC stream whose every picture parameter set turns on wavefront rows or tiles, from its MP4 decoder
   * configuration: a picture decodes across its rows at once (`hevcRowParallel`).
   */
  rowParallel?: boolean;
  /** Display rotation in degrees (0 when the picture is shown as stored). */
  rotation: number;
  /** The video stream carries a display matrix: a rotation, a flip or both, applied when its frames are shown. */
  displayMatrix?: boolean;
  audioCodec?: string;
  /** First sound relative to the container's seek origin. */
  audioStart?: number;
  audioDuration?: number;
  pixFmt?: string;
  /** A ProRes 4444 frame declared RGB and reserved transfer/primaries despite containing YUV. */
  repairYuvTags?: true;
  /** HDR or camera Log the video stream declares (`pictureColorOf`); absent for an ordinary BT.709 or untagged picture. */
  color?: PictureColor;
  /** Stitched monoscopic 360° projection confirmed from the video stream's embedded metadata. */
  projection?: MediaAsset["projection"];
  sampleRate?: number;
  channels?: number;
  /** Overall bitrate in bits/s, if the container reports one. */
  bitrate?: number;
  formatName?: string;
  /** Raw ffprobe JSON for anything not surfaced above. */
  raw: unknown;
}

interface FfprobeStream {
  sample_aspect_ratio?: string;
  field_order?: string;
  color_range?: string;
  color_space?: string;
  color_primaries?: string;
  color_transfer?: string;
  chroma_location?: string;
  closed_captions?: number;
  film_grain?: number;
  has_b_frames?: number;
  time_base?: string;
  start_pts?: number;
  start_time?: string;
  codec_type?: string;
  codec_name?: string;
  codec_tag_string?: string;
  profile?: string;
  width?: number;
  height?: number;
  pix_fmt?: string;
  r_frame_rate?: string;
  avg_frame_rate?: string;
  duration?: string;
  sample_rate?: string;
  channels?: number;
  bit_rate?: string;
  nb_frames?: string;
  disposition?: { attached_pic?: number };
  side_data_list?: Array<{
    side_data_type?: string;
    rotation?: number;
    displaymatrix?: string;
    projection?: string;
    yaw?: number;
    pitch?: number;
    roll?: number;
    type?: string;
  }>;
  bits_per_raw_sample?: string;
  /** `-show_data`'s hex dump of the codec configuration. */
  extradata?: string;
  tags?: { rotate?: string; alpha_mode?: string; ALPHA_MODE?: string } & Record<string, string | undefined>;
}
export interface FfprobeOutput {
  streams?: FfprobeStream[];
  format?: { start_time?: string; duration?: string; bit_rate?: string; format_name?: string; nb_stream_groups?: number; tags?: Record<string, string | undefined> };
}
interface FfprobeStreamGroup {
  index: number;
  type?: string;
  disposition?: { default?: number };
  /** Where FFmpeg 9.1 and later say how a photo in tiles is turned. 9.0 says it in the component. */
  side_data_list?: FfprobeStream["side_data_list"];
  components?: Array<{ nb_tiles?: number; width?: number; height?: number; side_data_list?: FfprobeStream["side_data_list"] }>;
}

const ALPHA_PIX_FMTS = /^(yuva|rgba|bgra|argb|abgr|gbrap|ya\d|ayuv|vuya|pal8)/;
const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".bmp", ".tif", ".tiff", ".gif", ".heic", ".avif"]);
const IMAGE_FORMATS = /(^|,)(image2|png_pipe|jpeg_pipe|jpeg_mpf|webp_pipe|bmp_pipe|tiff_pipe|gif|heif|avif)($|,)/;

/** Require a complete 2:1 sphere with a single view and the stored axes; a wide picture alone is just a wide picture. */
function sphericalProjection(file: string, formatName: string | undefined, video: FfprobeStream): MediaAsset["projection"] {
  if (path.extname(file).toLowerCase() !== ".mp4" || !formatName?.split(",").includes("mp4")) return;
  if (!video.width || !video.height || video.width !== video.height * 2) return;
  const sar = parseRate(video.sample_aspect_ratio?.replace(":", "/"));
  if ((sar > 0 && sar !== 1) || Number(video.tags?.rotate ?? 0) % 360 !== 0) return;
  const sideData = video.side_data_list ?? [];
  const mapping = sideData.find(data => data.side_data_type === "Spherical Mapping");
  if (mapping?.projection !== "equirectangular" || (mapping.yaw ?? 0) || (mapping.pitch ?? 0) || (mapping.roll ?? 0)) return;
  if (sideData.some(data => data.side_data_type === "Display Matrix" ||
    (data.side_data_type === "Stereo 3D" && data.type !== "2D"))) return;
  return "equirectangular";
}

/** MP4 carries the sample index and AVC decoder configuration in its headers. */
export function hasIndexedAvc(asset: Pick<MediaAsset, "kind" | "hasAlpha" | "originalPlaybackType">) {
  return asset.kind === "video" && asset.hasAlpha === false &&
    /^video\/mp4; codecs="avc1[.,"]/i.test(asset.originalPlaybackType ?? "");
}

export function hasIndexedClock(source: ProbeResult | undefined, fps: number | undefined): source is ProbeResult {
  return source?.videoCodec === "h264" && !!source.formatName?.split(",").includes("mov") && source.videoStreamCount === 1 &&
    !source.hasAlpha && source.fps === fps && source.previewClock?.startPts === 0 && source.videoStart === 0;
}

type CameraInput = Pick<MediaAsset, "kind" | "hasAlpha" | "originalPlaybackType" | "previewClock" | "fps" | "width" | "height">;

/** QuickTime AVC can use the same sample index as MP4. Its MIME type alone
 * cannot identify a single, ordinary camera stream. Check the actual file too. */
export function isQuickTimeAvc(asset: CameraInput) {
  return asset.kind === "video" && asset.hasAlpha === false && asset.previewClock?.videoStart === 0 &&
    asset.previewClock.startPts === 0 && /^video\/quicktime; codecs="avc1[.,"]/i.test(asset.originalPlaybackType ?? "");
}

export function verifiedQuickTimeIndex(asset: CameraInput, source: ProbeResult | undefined) {
  return isQuickTimeAvc(asset) && hasIndexedClock(source, asset.fps) && source.videoCodecTag === "avc1" && storedAsShown(source) &&
    source.width === asset.width && source.height === asset.height &&
    (source.pixFmt === "yuv420p" || source.pixFmt === "yuv422p10le");
}

/** Probe headers are shared by file stamp, including with an import that just read them. */
export async function indexedFrameInput(file: string, asset: CameraInput & Pick<MediaAsset, "duration" | "fingerprintStamp">, signal: AbortSignal) {
  if (!isQuickTimeAvc(asset)) return !!asset.previewClock && hasIndexedAvc(asset);
  const source = await probeMedia(file, { signal, imported: asset }).catch(() => { signal.throwIfAborted(); return undefined; });
  return verifiedQuickTimeIndex(asset, source);
}

/** Parse "30000/1001" or "30" into a number; 0 for "0/0" or garbage. */
export function parseRate(rate: string | undefined): number {
  if (!rate) return 0;
  const parts = rate.split("/").map(Number);
  const n = parts[0];
  const d = parts[1];
  if (n === undefined || !Number.isFinite(n)) return 0;
  if (d === undefined) return n;
  if (!d || !Number.isFinite(d)) return 0;
  return n / d;
}

/** Whether a rate is one that pictures come at. A browser's recording gives none or, once it is copied into another
 * file, the thousand milliseconds that its times are counted in. */
export const isPictureRate = (fps: number): boolean => fps > 0 && fps < 1000;

/**
 * Whether decoded frames are already the picture as shown. A phone's portrait video is stored on its side with a
 * display matrix (a rotation, a flip or both), and a photo carries its turn in its own orientation tag, which the
 * stream probe does not list. FFmpeg applies both only to frames that come back to memory. Frames kept on the GPU
 * (CUDA decode into `scale_cuda`) skip that step and come out unturned, with no error to retry on, so such a file
 * decodes on the CPU instead.
 */
export const storedAsShown = (probe: Pick<ProbeResult, "rotation" | "displayMatrix" | "isStillImage">) =>
  !probe.isStillImage && !probe.displayMatrix && Math.abs(probe.rotation) % 360 === 0;

/** The video stream's sample aspect ratio as shown (what FFmpeg's `sar` is after autorotate): 1 when absent or unknown. A still asset renders with square pixels whatever this says (`setsar=1`). */
export function sampleAspectRatio(probe: ProbeResult | undefined): number {
  if (!probe) return 1;
  const stream = (probe.raw as FfprobeOutput | undefined)?.streams?.find(s => s.codec_type === "video" && !s.disposition?.attached_pic);
  const parsed = parseRate(stream?.sample_aspect_ratio?.replace(":", "/"));
  const sar = Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
  return Math.abs(probe.rotation) % 180 === 90 ? 1 / sar : sar;
}

/**
 * The colour matrix of a file's picture when the file names none: BT.709 for HD and BT.601 below it, on every platform.
 * FFmpeg takes every such file for BT.601, and a Mac's own decoder takes one over 704 wide or 576 lines for BT.709.
 * A preview copy says no more than its recording does, so the recording's size decides.
 */
export function unnamedMatrix(probe: Pick<ProbeResult, "raw" | "repairYuvTags"> | undefined, recording?: { width?: number; height?: number }): "bt709" | "bt601" | undefined {
  const stream = (probe?.raw as FfprobeOutput | undefined)?.streams?.find(s => s.codec_type === "video" && !s.disposition?.attached_pic);
  // A file whose tags are repaired is given its matrix there.
  if (!stream || probe?.repairYuvTags || (stream.color_space && stream.color_space !== "unknown") || !YUV_PIX_FMTS.test(stream.pix_fmt ?? "")) return undefined;
  const turned = Math.abs(stream.side_data_list?.find(data => data.rotation !== undefined)?.rotation ?? Number(stream.tags?.rotate)) % 180 === 90;
  const { width = 0, height = 0 } = recording?.height ? recording : turned ? { width: stream.height, height: stream.width } : stream;
  return height >= 720 || width > 1024 ? "bt709" : "bt601";
}

/**
 * `unnamedMatrix` for a reader that has only a path. It asks for the file's headers alone, which are kept: `probeMedia`
 * reads a recording that leaves its length out to its end, and a thumbnail doesn't need that.
 */
export async function unnamedFileMatrix(file: string, recording?: { width?: number; height?: number }, signal?: AbortSignal) {
  const bin = resolveFfprobe(), key = probeCacheKey(bin, file), known = probeCache.get(key)?.stamp;
  const stamp = probeFileStamp(await stat(file, { bigint: true }).catch(() => undefined));
  signal?.throwIfAborted();
  const raw = await readHeaders(file, bin, key, stamp, known, signal)
    .catch(() => { signal?.throwIfAborted(); return undefined; });
  return unnamedMatrix({ raw }, recording);
}

/** The unaltered source must carry the same picture and display properties as the compositor's square-pixel canvas. */
export function matchesCanvasFormat(probe: ProbeResult): boolean {
  const stream = (probe.raw as FfprobeOutput | undefined)?.streams?.find(s => s.codec_type === "video");
  return !!stream && storedAsShown(probe) && !probe.hasAlpha && probe.pixFmt === "yuv420p" &&
    stream.sample_aspect_ratio === "1:1" && stream.field_order === "progressive" &&
    (!stream.color_range || stream.color_range === "tv") && (!stream.color_space || stream.color_space === "bt709") &&
    !stream.color_primaries && !stream.color_transfer && (!stream.chroma_location || stream.chroma_location === "left") &&
    !stream.closed_captions && !stream.film_grain && !stream.side_data_list?.length;
}

/** `storedAsShown` for a file. A file that can't be probed counts as turned, so it takes the CPU path. */
export async function isStoredAsShown(file: string, opts: { ffprobePath?: string; signal?: AbortSignal } = {}) {
  try { return storedAsShown(await probeMedia(file, opts)); }
  catch { opts.signal?.throwIfAborted(); return false; }
}

/**
 * Try decoding with an optional GPU decoder, skipping CUDA when frames need rotation (`storedAsShown`) or the file's
 * format is one CUDA can't read (`cudaDecodes`), and fall back to CPU decoding on driver/stream failure. A CUDA failure
 * the CPU then reads past sends that format to the CPU from then on (`cudaFailedOn`).
 */
export async function withDecoderFallback<D extends "cuda" | "videotoolbox", T>(
  file: string,
  opts: { decoder?: D; signal?: AbortSignal; onFallback?: (reason: string) => void },
  noun: "frame" | "window",
  run: (decoder: D | undefined) => Promise<T>,
  canFallback: () => boolean = () => true,
): Promise<T> {
  let cuda: ProbeResult | undefined;
  if (opts.decoder === "cuda") {
    try { cuda = await probeMedia(file, { signal: opts.signal }); }
    catch { opts.signal?.throwIfAborted(); } // A file that can't be probed counts as turned, so it takes the CPU path.
  }
  let gpuError: unknown;
  if (opts.decoder && (opts.decoder !== "cuda" || (cuda && storedAsShown(cuda) && cudaDecodes(cuda)))) {
    try { return await run(opts.decoder); }
    catch (error) { // A driver can list a decoder it cannot run for this stream.
      opts.signal?.throwIfAborted();
      if (!canFallback()) throw error;
      gpuError = error;
      opts.onFallback?.(`${opts.decoder} could not decode this ${noun} (${failureReason(error)}); decoded it on the CPU.`);
    }
  }
  const result = await run(undefined);
  if (gpuError !== undefined && cuda) cudaFailedOn(cuda, gpuError);
  return result;
}

interface ProbeCacheEntry {
  readonly stamp: string;
  readonly json: string;
  measured?: number;
  decoded?: DecodedStill;
  grid?: TileGrid | null;
  repairYuvTags?: boolean;
}
interface InFlight<T> {
  readonly stamp: string;
  readonly result: Promise<T>;
  readonly stop: AbortController;
  readers: number;
}

const PROBE_CACHE_MAX_ENTRIES = 512;
const PROBE_CACHE_MAX_BYTES = 16 * 1024 * 1024;
const PROBE_CACHE_MAX_ENTRY_BYTES = 512 * 1024;
const DECODED_STILL_CACHE_MAX_ENTRIES = 256;

// Import, proxy chunks and render inspection often probe the same MP4. Keep
// bounded JSON strings so every caller still gets independent mutable metadata.
const probeCache = new Map<string, ProbeCacheEntry>();
let probeCacheBytes = 0;
const pendingProbes = new Map<string, InFlight<ProbeResult>>();
const pendingHeaders = new Map<string, InFlight<string>>();
const decodedStillCache = new Map<string, { readonly stamp: string; readonly decoded: DecodedStill }>();
const pendingDecodedStills = new Map<string, InFlight<DecodedStill>>();

function probeEntryBytes(json: string): number {
  return json.length * 2;
}

function deleteProbeEntry(key: string): ProbeCacheEntry | undefined {
  const existing = probeCache.get(key);
  if (!existing) return undefined;
  probeCache.delete(key);
  probeCacheBytes -= probeEntryBytes(existing.json);
  return existing;
}

function storeProbeHeaders(key: string, stamp: string, json: string): void {
  const bytes = probeEntryBytes(json);
  if (bytes > PROBE_CACHE_MAX_ENTRY_BYTES) return;
  const previous = deleteProbeEntry(key);
  // Keep side-fields attached to this stamp, and move the entry to the newest LRU position.
  const entry: ProbeCacheEntry = previous?.stamp === stamp
    ? (previous.json === json ? previous : { ...previous, json })
    : { stamp, json };
  while (probeCache.size >= PROBE_CACHE_MAX_ENTRIES || probeCacheBytes + bytes > PROBE_CACHE_MAX_BYTES) {
    const oldest = probeCache.keys().next().value;
    if (oldest === undefined) break;
    deleteProbeEntry(oldest);
  }
  probeCache.set(key, entry);
  probeCacheBytes += bytes;
}

/** Share one in-flight read per `(key, stamp)`, aborting only when the last reader leaves and waiting for it to exit. */
async function shareInFlight<T>(
  pending: Map<string, InFlight<T>>,
  key: string,
  stamp: string,
  run: (stop: AbortController) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  signal?.throwIfAborted();
  let job = pending.get(key);
  if (job?.stamp !== stamp || job.stop.signal.aborted) {
    const stop = new AbortController();
    const result = run(stop).finally(() => {
      if (pending.get(key)?.stop === stop) pending.delete(key);
    });
    job = { stamp, result, stop, readers: 0 };
    pending.set(key, job);
  }
  const active = job;
  active.readers++;
  const value = signal ? await new Promise<T>((resolve, reject) => {
    const cancel = () => {
      // The last reader waits for the process to exit before rejecting.
      if (--active.readers === 0) active.stop.abort(signal.reason);
      else reject(signal.reason);
    };
    if (signal.aborted) cancel();
    else signal.addEventListener("abort", cancel, { once: true });
    active.result.then(resolve, reject).finally(() => signal.removeEventListener("abort", cancel));
  }) : await active.result;
  signal?.throwIfAborted();
  return value;
}

/**
 * Seconds a file runs, from reading every packet of its picture and sound once: for a file whose container leaves its
 * length out (a browser's WebM recording). The packets are copied, not decoded, so this is quick. 0 when none is found.
 */
async function measuredDuration(file: string, signal?: AbortSignal): Promise<number> {
  let end = 0;
  const started = Date.now();
  try {
    await runFfmpeg([...LOCAL_MEDIA_INPUT, "-i", file, "-map", "0:v?", "-map", "0:a?", "-c", "copy", "-f", "null", "-"],
      { signal, onProgress: seconds => { end = Math.max(end, seconds); } });
  } catch (error) {
    signal?.throwIfAborted();
    logRender(() => `[media] a file without a stated length couldn't be read to its end (${logReason(error)}): ${end > 0 ? `counted ${end.toFixed(1)} s` : "its length stays unknown"}`, "measured-duration");
    // A file that ends early still says how far it got.
    if (!(end > 0)) return 0;
    return end;
  }
  logRender(`[media] a file without a stated length was measured from its packets: ${end.toFixed(1)} s in ${logElapsed(Date.now() - started)}`, `measured:${file}`);
  return end;
}

const cameraColorCache = new Map<string, Awaited<ReturnType<typeof cameraColor>>>();

/** `cameraColor`, kept per file as it was when read, as ffprobe's own answer is. */
async function cachedCameraColor(file: string, stamp: string | undefined, signal?: AbortSignal) {
  const key = JSON.stringify([path.resolve(file), stamp]);
  if (stamp && cameraColorCache.has(key)) return cameraColorCache.get(key);
  const found = await cameraColor(file, signal);
  if (stamp) {
    cameraColorCache.set(key, found);
    if (cameraColorCache.size > 64) cameraColorCache.delete(cameraColorCache.keys().next().value!);
  }
  return found;
}

function probeCacheKey(bin: string, file: string): string {
  return JSON.stringify([bin, path.resolve(file)]);
}

function probeFileStamp(info: BigIntStats | undefined): string | undefined {
  return info?.isFile() ? [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":") : undefined;
}

function cachedHeaders(key: string, stamp: string | undefined): FfprobeOutput | undefined {
  if (!stamp) return;
  const cached = probeCache.get(key);
  if (!cached || cached.stamp !== stamp) return;
  // Keep a file in use ahead of the oldest entry when the bounded cache fills.
  probeCache.delete(key);
  probeCache.set(key, cached);
  return JSON.parse(cached.json);
}

/** An export already checked this file on disk. Use the same headers import read if its bytes and ffprobe still match. */
export function cachedMediaHeaders(file: string, info: BigIntStats): FfprobeOutput | undefined {
  return cachedHeaders(probeCacheKey(resolveFfprobe(), file), probeFileStamp(info));
}

/** How many quarter turns clockwise a display matrix asks for, from ffprobe's print of one. Undefined for anything
 * else it can ask for, such as a mirrored picture. */
export function quarterTurns(matrix: string | undefined): number | undefined {
  const rows = matrix?.trim().split("\n").map(row => row.split(":")[1]?.trim().split(/\s+/).map(Number));
  const [a, b] = rows?.[0] ?? [], [c, d] = rows?.[1] ?? [], one = 65536;
  const turns = [[one, 0], [0, one], [-one, 0], [0, -one]].findIndex(([x, y]) => a === x && b === y && c === -y! && d === x);
  return turns < 0 ? undefined : turns;
}

function turnOf(sideData: FfprobeStream["side_data_list"]): number | undefined {
  const turned = sideData?.find(d => d.rotation !== undefined || /display.?matrix/i.test(d.side_data_type ?? ""));
  return turned ? quarterTurns(turned.displaymatrix) : 0;
}

interface DecodedStill { readonly empty: boolean; readonly rotation?: number; readonly turns: number | undefined }

function cachedDecodedStill(key: string, stamp: string | undefined): DecodedStill | undefined {
  if (!stamp) return undefined;
  const cached = decodedStillCache.get(key);
  if (cached?.stamp === stamp) {
    decodedStillCache.delete(key);
    decodedStillCache.set(key, cached);
    return cached.decoded;
  }
  const entry = probeCache.get(key);
  return entry?.stamp === stamp ? entry.decoded : undefined;
}

function storeDecodedStill(key: string, stamp: string, decoded: DecodedStill): void {
  decodedStillCache.delete(key);
  decodedStillCache.set(key, { stamp, decoded });
  if (decodedStillCache.size > DECODED_STILL_CACHE_MAX_ENTRIES) {
    decodedStillCache.delete(decodedStillCache.keys().next().value!);
  }
  const entry = probeCache.get(key);
  if (entry?.stamp === stamp) entry.decoded = decoded;
}

async function readDecodedStill(file: string, bin: string, signal?: AbortSignal): Promise<DecodedStill> {
  const { stdout } = await runCapture(bin, ["-v", "error", "-of", "json", "-select_streams", "v:0",
    "-read_intervals", "%+#1", "-show_frames", "-show_entries", "frame=width:frame_side_data=side_data_type,rotation,displaymatrix",
    ...LOCAL_MEDIA_INPUT, file], { signal });
  const frame = JSON.parse(stdout.toString()).frames?.[0] as { width?: number; side_data_list?: FfprobeStream["side_data_list"] } | undefined;
  return {
    empty: !frame?.width,
    rotation: frame?.side_data_list?.find(d => d.rotation !== undefined)?.rotation,
    turns: turnOf(frame?.side_data_list),
  };
}

/** EXIF orientation is attached to a decoded photo, absent from stream headers. Keep it in its own bounded LRU too,
 * so `stillNeeds` stays cached when headers were never read or have been evicted from `probeCache`. */
async function decodedStill(file: string, bin: string, stamp: string | undefined, signal?: AbortSignal, known?: string): Promise<DecodedStill> {
  if (!stamp) return readDecodedStill(file, bin, signal);
  const key = probeCacheKey(bin, file);
  const kept = cachedDecodedStill(key, stamp);
  if (kept) return kept;
  return shareInFlight(pendingDecodedStills, key, stamp, async (stop) => {
    const decoded = await readDecodedStill(file, bin, stop.signal);
    const existing = decodedStillCache.get(key);
    const fresh = !existing || existing.stamp === stamp || existing.stamp === known;
    if (!stop.signal.aborted && pendingDecodedStills.get(key)?.stop === stop && fresh) {
      storeDecodedStill(key, stamp, decoded);
    }
    return decoded;
  }, signal);
}

/** How many quarter turns clockwise a photo asks for besides its pixels (undefined for a mirrored one), for the native
 * still readers, which draw the stored pixels. Undefined for one that doesn't decode. */
export async function stillNeeds(file: string, signal?: AbortSignal): Promise<Pick<DecodedStill, "turns"> | undefined> {
  const bin = resolveFfprobe(), known = decodedStillCache.get(probeCacheKey(bin, file))?.stamp;
  const stamp = probeFileStamp(await stat(file, { bigint: true }));
  signal?.throwIfAborted();
  const { empty, turns } = await decodedStill(file, bin, stamp, signal, known);
  return empty ? undefined : { turns };
}

/**
 * Whether a file is a TIFF kept in tiles or as JPEG data. FFmpeg can't read one, but instead of failing it gives a
 * picture of one flat colour. It does read a camera's raw photo (DNG), which is a TIFF too.
 */
export async function isUnreadableTiff(file: string): Promise<boolean> {
  const handle = await open(file, "r");
  try {
    const read = async (at: number, bytes: number) => {
      const { buffer, bytesRead } = await handle.read(Buffer.alloc(bytes), 0, bytes, at);
      return buffer.subarray(0, bytesRead);
    };
    const header = await read(0, 8), order = header.toString("latin1", 0, 4), little = order === "II*\0";
    if (header.length < 8 || (!little && order !== "MM\0*")) return false;
    const number = (from: Buffer, at: number, bytes: number) => little ? from.readUIntLE(at, bytes) : from.readUIntBE(at, bytes);
    const at = number(header, 4, 4), count = await read(at, 2);
    // One cut short is left for FFmpeg to report.
    if (count.length < 2) return false;
    const tags = await read(at + 2, number(count, 0, 2) * 12);
    let flat = false;
    for (let entry = 0; entry + 12 <= tags.length; entry += 12) {
      const tag = number(tags, entry, 2);
      if (tag === 50706) return false; // DNGVersion
      // How wide its tiles are, or how it is compressed: 6 and 7 are JPEG.
      flat ||= tag === 322 || (tag === 259 && [6, 7].includes(number(tags, entry + 8, 2)));
    }
    return flat;
  } finally {
    await handle.close();
  }
}

interface TileGrid { group: number; width: number; height: number; rotation: number }

/**
 * The whole photo in a file that lists each of its tiles as a stream: a phone's HEIC, a large AVIF. The same file can
 * keep a brightness map in tiles too, and the photo is the group shown by default. Its size is the one FFmpeg draws,
 * without the last row or column of an odd one. A grid of one tile is drawn as that tile, like any other picture.
 */
async function tileGrid(file: string, bin: string, stamp: string | undefined, signal?: AbortSignal): Promise<TileGrid | undefined> {
  const entry = probeCache.get(probeCacheKey(bin, file));
  if (stamp && entry?.stamp === stamp && entry.grid !== undefined) return entry.grid ?? undefined;
  const { stdout } = await runCapture(bin, ["-v", "error", "-of", "json", "-show_stream_groups", ...LOCAL_MEDIA_INPUT, file], { signal });
  const group = (JSON.parse(stdout.toString("utf8")).stream_groups as FfprobeStreamGroup[] | undefined)
    ?.find(g => g.type === "Tile Grid" && g.disposition?.default);
  const photo = group?.components?.[0];
  let grid: TileGrid | undefined;
  if (group && photo?.width && photo.height && photo.nb_tiles !== 1) {
    grid = { group: group.index, width: photo.width - photo.width % 2, height: photo.height - photo.height % 2,
      rotation: [...group.side_data_list ?? [], ...photo.side_data_list ?? []].find(d => d.rotation !== undefined)?.rotation ?? 0 };
    // Only FFmpeg 9 and later report the turn.
    const major = await ffmpegMajor().catch(() => undefined);
    if (!major || major < 9) grid = await joinedTiles(file, grid, signal);
  }
  if (stamp && entry?.stamp === stamp) entry.grid = grid ?? null;
  return grid;
}

/**
 * The same from what FFmpeg draws, which is always upright. One before 8.1 draws the first tile as the whole photo
 * without an error, so a photo that comes out at another size than it says is refused.
 */
async function joinedTiles(file: string, grid: TileGrid, signal?: AbortSignal): Promise<TileGrid> {
  const { stdout } = await runCapture(resolveFfmpeg(), [...FFMPEG_BASE_ARGS, ...TILES_INPUT, ...LOCAL_MEDIA_INPUT, "-i", file, "-filter_complex", `[0:g:${grid.group}]null[photo]`,
    "-map", "[photo]", "-frames:v", "1", "-f", "framecrc", "pipe:1"], { signal });
  const [width = 0, height = 0] = /^#dimensions 0: (\d+)x(\d+)/m.exec(stdout.toString("utf8"))?.slice(1).map(Number) ?? [];
  // Upright, its sides can have changed places, and an odd one can still have its last row or column.
  const sides = (...size: number[]) => size.sort((a, b) => a - b);
  const said = sides(grid.width, grid.height);
  if (sides(width, height).some((side, i) => Math.abs(side - said[i]!) > 1)) throw new MissingFilterError("tile grid",
    "This copy of FFmpeg can read only one corner of this photo, which is saved in tiles as iPhone photos are. " +
    `${["win32", "darwin"].includes(process.platform) ? addFfmpeg() : "Update FFmpeg to version 8.1 or later."} Then restart Scarlet, or save the photo as a JPEG and use that.`);
  return { group: grid.group, width, height, rotation: 0 };
}

/** `ProbeResult.tiles` for a reader that has only a path. A HEIC or an AVIF says so in its opening bytes, whatever its name. */
export async function photoTiles(file: string, signal?: AbortSignal): Promise<ProbeResult["tiles"]> {
  const handle = await open(file).catch(() => undefined);
  if (!handle) return undefined;
  try {
    const { buffer } = await handle.read(Buffer.alloc(64), 0, 64, 0);
    if (!/^.{4}ftyp.*(mif1|hei[cxms]|avif)/s.test(buffer.toString("latin1"))) return undefined;
  } finally { await handle.close(); }
  return (await probeMedia(file, { signal })).tiles;
}

/** Whether a photo keeps its colours in a palette, as many small screenshots and logos do. A PNG's opening bytes say so, and a BMP or a TIFF is probed. */
export async function hasPalette(file: string, opts: { ffprobePath?: string; signal?: AbortSignal } = {}): Promise<boolean> {
  const handle = await open(file).catch(() => undefined);
  if (!handle) return false;
  try {
    const { buffer } = await handle.read(Buffer.alloc(26), 0, 26, 0);
    if (buffer.toString("latin1", 1, 4) === "PNG") return buffer[25] === 3;
    if (!/^(BM|II\*|MM\0\*)/.test(buffer.toString("latin1", 0, 4))) return false;
  } finally { await handle.close(); }
  return (await probeMedia(file, opts).catch(() => { opts.signal?.throwIfAborted(); return undefined; }))?.pixFmt === "pal8";
}

/**
 * Some older ALEXA files have ordinary stream metadata but contradictory tags on the decoded frame.
 * Inspect just one intraframe, only for candidate ProRes 4444 inputs. Cache with the same file stamp.
 */
async function malformedProResTags(file: string, bin: string, key: string, stamp?: string, signal?: AbortSignal) {
  const entry = probeCache.get(key);
  if (stamp && entry?.stamp === stamp && entry.repairYuvTags !== undefined) return entry.repairYuvTags;
  try {
    const { stdout } = await runCapture(bin, ["-v", "error", "-of", "json", "-select_streams", "V:0",
      "-read_intervals", "%+#1", "-show_frames", "-show_entries", "frame=pix_fmt,color_space,color_transfer,color_primaries",
      ...LOCAL_MEDIA_INPUT, file], { signal });
    const frame = JSON.parse(stdout.toString()).frames?.[0] as FfprobeStream | undefined;
    const repair = !!frame && /^yuva?444p12(le|be)$/.test(frame.pix_fmt ?? "") && frame.color_space === "gbr" &&
      frame.color_primaries === "reserved" && frame.color_transfer === "reserved";
    if (stamp && entry?.stamp === stamp) entry.repairYuvTags = repair;
    return repair;
  } catch {
    signal?.throwIfAborted();
    // A missing decoder should not block reading the rest of a file's headers or justify changing valid tags.
    return false;
  }
}

/** A recording without a duration header was already timed on import. Only reuse that
 * number for the same bytes. Match the millisecond precision of Node's ordinary stat. */
function importedDuration(info: BigIntStats, asset?: Pick<MediaAsset, "duration" | "fingerprintStamp">) {
  const saved = asset?.fingerprintStamp;
  if (!saved || !asset?.duration || !Number.isFinite(asset.duration) || asset.duration <= 0) return;
  const ms = (ns: bigint) => Number(ns / 1_000_000_000n) * 1000 + Number(ns % 1_000_000_000n) / 1e6;
  if (saved.size === Number(info.size) && saved.mtimeMs === ms(info.mtimeNs) && saved.ctimeMs === ms(info.ctimeNs)) return asset.duration;
}

export async function probeMedia(
  file: string,
  opts: { ffprobePath?: string; signal?: AbortSignal; imported?: Partial<MediaAsset> } = {},
): Promise<ProbeResult> {
  const bin = resolveFfprobe(opts.ffprobePath);
  const key = probeCacheKey(bin, file);
  const known = probeCache.get(key)?.stamp;
  const knownStill = decodedStillCache.get(key)?.stamp;
  const info = await stat(file, { bigint: true }).catch(async (error: NodeJS.ErrnoException) => {
    // HDR inspection and preview validation can open the original before a render graph exists.
    const asset = opts.imported;
    if (error.code === "ENOENT" && asset?.kind === "graphic" && asset.path === path.basename(file) &&
        await restoreGraphicFile(path.dirname(file), { ...asset, path: asset.path }, opts.signal)) {
      return stat(file, { bigint: true });
    }
    return undefined;
  });
  opts.signal?.throwIfAborted();
  const stamp = probeFileStamp(info);
  if (!stamp) return readProbe(file, bin, key, stamp, opts.signal);

  // Several thumbnails can ask about the same recording before the first probe
  // finishes. Share that read (including any full-file duration scan), never a
  // mutable result or a read of a file that has since been replaced.
  let job = pendingProbes.get(key);
  if (job?.stamp !== stamp || job.stop.signal.aborted) {
    const stop = new AbortController();
    const result = readProbe(file, bin, key, stamp, stop.signal, importedDuration(info!, opts.imported), known, knownStill).finally(() => {
      if (pendingProbes.get(key)?.stop === stop) pendingProbes.delete(key);
    });
    job = { stamp, result, stop, readers: 0 };
    pendingProbes.set(key, job);
  }
  job.readers++;
  const { signal } = opts;
  const result = signal ? await new Promise<ProbeResult>((resolve, reject) => {
    const cancel = () => {
      // The last reader waits for the process to exit before cleaning up its input.
      if (--job.readers === 0) job.stop.abort(signal.reason);
      else reject(signal.reason);
    };
    if (signal.aborted) cancel();
    else signal.addEventListener("abort", cancel, { once: true });
    job.result.then(resolve, reject).finally(() => signal.removeEventListener("abort", cancel));
  }) : await job.result;
  signal?.throwIfAborted();
  if (job.readers === 1 && result.path === file) return result;
  return { ...structuredClone(result), path: file };
}

async function fetchHeaderSource(file: string, bin: string, signal?: AbortSignal): Promise<string> {
  const { stdout } = await runCapture(
    bin,
    ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", "-show_data", ...LOCAL_MEDIA_INPUT, file],
    { signal },
  );
  return stdout.toString("utf8");
}

/** What ffprobe says of a file, kept while the file stays as it was. */
async function readHeaders(file: string, bin: string, key: string, stamp: string | undefined, known: string | undefined, signal?: AbortSignal): Promise<FfprobeOutput> {
  const kept = cachedHeaders(key, stamp);
  if (kept) return kept;
  if (!stamp) return JSON.parse(await fetchHeaderSource(file, bin, signal)) as FfprobeOutput;
  const source = await shareInFlight(pendingHeaders, key, stamp, async (stop) => {
    const raw = await fetchHeaderSource(file, bin, stop.signal);
    JSON.parse(raw);
    const existing = probeCache.get(key);
    // A slow read of a replaced file must not evict the replacement's headers.
    const fresh = !existing || existing.stamp === stamp || existing.stamp === known;
    if (!stop.signal.aborted && pendingHeaders.get(key)?.stop === stop && fresh) {
      storeProbeHeaders(key, stamp, raw);
    }
    return raw;
  }, signal);
  return JSON.parse(source) as FfprobeOutput;
}

async function readProbe(file: string, bin: string, key: string, stamp?: string, signal?: AbortSignal, savedDuration?: number, known?: string, knownStill?: string): Promise<ProbeResult> {
  const json = await readHeaders(file, bin, key, stamp, known, signal);
  const streams = json.streams ?? [];
  // Ignore cover-art "video" streams in audio files.
  const videoStreams = streams.filter(s => s.codec_type === "video");
  const video = videoStreams.find(s => !s.disposition?.attached_pic);
  const audioList = streams.filter((s) => s.codec_type === "audio");
  const audio = audioList[0];
  const audioStreams: AudioStreamInfo[] = audioList.map((s, index) => {
    const rate = s.sample_rate ? Number(s.sample_rate) : undefined;
    const lang = s.tags?.language?.trim();
    const title = s.tags?.title?.trim();
    return {
      index,
      ...(s.codec_name ? { codec: s.codec_name } : {}),
      ...(s.channels && s.channels > 0 ? { channels: s.channels } : {}),
      ...(rate && Number.isFinite(rate) && rate > 0 ? { sampleRate: rate } : {}),
      ...(lang && lang !== "und" ? { language: lang } : {}),
      ...(title ? { title: title.slice(0, 80) } : {}),
    };
  });

  let duration = Number(json.format?.duration);
  if (!Number.isFinite(duration)) {
    duration = Math.max(0, ...streams.map((s) => Number(s.duration)).filter((d) => Number.isFinite(d)));
  }
  const formatName = json.format?.format_name;
  const isStillImage =
    !!video && (IMAGE_FORMATS.test(formatName ?? "") || (video.nb_frames === "1" && !audio));
  // Without a length, every tool that works on a range of the recording would find none. Read it once from the
  // packets, and keep it with the file's probe.
  if (!(duration > 0) && !isStillImage && (video || audio)) {
    const kept = probeCache.get(key);
    if (kept?.stamp === stamp && kept?.measured !== undefined) duration = kept.measured;
    else {
      duration = savedDuration ?? await measuredDuration(file, signal);
      const entry = probeCache.get(key);
      if (entry && entry.stamp === stamp) entry.measured = duration;
    }
  }

  // avg_frame_rate is what the stream actually plays at; r_frame_rate is the
  // timebase-derived guess and can be doubled for interlaced/variable sources.
  let fps = parseRate(video?.avg_frame_rate);
  if (!fps) fps = parseRate(video?.r_frame_rate);
  if (isStillImage) fps = 0;

  // Phone cameras can store portrait video as a landscape stream with a display rotation.
  let rotation = video?.side_data_list?.find(data => data.rotation !== undefined)?.rotation ?? Number(video?.tags?.rotate);
  // A still takes one more read. Where the streams are tiles, the size and the turn are the whole photo's. Any other
  // photo can keep its turn on the decoded picture alone.
  const grouped = isStillImage && !!json.format?.nb_stream_groups;
  const grid = grouped ? await tileGrid(file, bin, stamp, signal) : undefined;
  const decoded = isStillImage && !grouped
    ? await decodedStill(file, bin, stamp, signal, knownStill).catch(() => { signal?.throwIfAborted(); return undefined; }) : undefined;
  // FFprobe takes a file named .jpg for a picture whatever it holds, and gives one it can't read no size. One that was
  // cut short can have its size and still not decode. In the video, either stops every export.
  if (isStillImage && (!(video.width && video.height) || decoded?.empty || (video.codec_name === "tiff" && await isUnreadableTiff(file)))) {
    throw new MissingFilterError("picture", "Scarlet couldn’t read this picture. Save it as a PNG or JPEG and try again.");
  }
  const ownTurn = decoded?.rotation !== undefined && !Number.isFinite(rotation);
  if (grid) rotation = grid.rotation;
  else if (ownTurn) rotation = decoded.rotation!;
  const swapDimensions = Math.abs(rotation) % 180 === 90;
  const stored = grid ?? video;
  const width = (swapDimensions ? stored?.height : stored?.width) ?? 0;
  const height = (swapDimensions ? stored?.width : stored?.height) ?? 0;
  const bitrate = Number(json.format?.bit_rate);
  let color = isStillImage ? undefined : pictureColorOf(video, json.format?.tags);
  // A camera that names its Log curve only in its own metadata (a Sony's XML) is read there.
  if (video && !isStillImage && !color?.hdr && !color?.log && /\b(mov|mp4)\b/.test(formatName ?? "")) {
    const camera = await cachedCameraColor(file, stamp, signal);
    if (camera) color = { ...color, ...camera };
  }
  if (video && !isStillImage && !color?.hdr && !color?.log) {
    const stored = storedColors(video);
    if (stored.range || stored.matrix) color = { ...color, ...stored };
  }
  const videoStart = Number(video?.start_time) - Number(json.format?.start_time);
  const audioStart = Number(audio?.start_time) - Number(json.format?.start_time);
  const projection = video && videoStreams.length === 1 && !isStillImage ? sphericalProjection(file, formatName, video) : undefined;
  return {
    path: file,
    // A chunk's zero-based clock can be mapped back to source frames only for
    // recordings with consistent declared and measured frame rates.
    previewClock: video?.start_pts !== undefined && video === videoStreams[0] && video.avg_frame_rate && isPictureRate(parseRate(video.avg_frame_rate)) &&
      Math.abs(fps - parseRate(video.r_frame_rate)) < 1e-6
      ? { frameRate: video.avg_frame_rate, startPts: video.start_pts, videoStart: Number.isFinite(videoStart) ? videoStart : undefined } : undefined,
    videoDuration: Number(video?.duration) || undefined,
    videoFrameCount: Number(video?.nb_frames) || undefined,
    videoTimeBase: parseRate(video?.time_base) > 0 ? video?.time_base : undefined,
    videoStart: Number.isFinite(videoStart) ? videoStart : undefined,
    videoStartPts: video?.start_pts,
    duration: isStillImage ? 0 : duration,
    fps,
    width,
    height,
    hasVideo: !!video,
    videoStreamCount: videoStreams.length,
    hasAudio: !!audio,
    ...(audioStreams.length ? { audioStreams } : {}),
    hasAlpha: (!!video?.pix_fmt && ALPHA_PIX_FMTS.test(video.pix_fmt)) ||
      (video?.tags?.alpha_mode ?? video?.tags?.ALPHA_MODE) === "1",
    isStillImage,
    ...(grid && { tiles: grid.group, tileSize: { width: video?.width, height: video?.height } }),
    ...((grouped || decoded) && { turned: ownTurn && swapDimensions }),
    videoCodec: video?.codec_name,
    videoCodecTag: video?.codec_tag_string,
    ...(video?.profile ? { videoProfile: video.profile } : {}),
    videoBFrames: video?.has_b_frames,
    ...(video?.codec_name === "hevc" && hevcRowParallel(hexDump(video.extradata)) && { rowParallel: true }),
    rotation: Number.isFinite(rotation) ? rotation : 0,
    displayMatrix: video?.side_data_list?.some(data => data.side_data_type === "Display Matrix") ?? false,
    audioCodec: audio?.codec_name,
    audioStart: Number.isFinite(audioStart) ? audioStart : undefined,
    audioDuration: Number(audio?.duration) || undefined,
    pixFmt: video?.pix_fmt,
    ...(video?.codec_name === "prores" && /^yuva?444p12(le|be)$/.test(video.pix_fmt ?? "") &&
      await malformedProResTags(file, bin, key, stamp, signal) && { repairYuvTags: true as const }),
    color,
    ...(projection && { projection }),
    sampleRate: audio?.sample_rate ? Number(audio.sample_rate) : undefined,
    channels: audio?.channels,
    bitrate: Number.isFinite(bitrate) ? bitrate : undefined,
    formatName,
    raw: json,
  };
}

/** The bytes of ffprobe's `-show_data` dump: lines of an offset, 16 bytes in hex across 40 columns, then the text. */
export function hexDump(dump: string | undefined): Uint8Array | undefined {
  if (!dump) return undefined;
  const hex = dump.split("\n").map(line => /^[0-9a-f]{8}: /.test(line) ? line.slice(10, 50).replace(/ /g, "") : "").join("");
  if (!hex || hex.length % 2 || !/^[0-9a-f]+$/.test(hex)) return undefined;
  return Uint8Array.from(hex.match(/../g)!, byte => parseInt(byte, 16));
}

/**
 * Whether every picture parameter set in an HEVC decoder configuration record (MP4 `hvcC`) turns on wavefront rows
 * (`entropy_coding_sync_enabled_flag`) or tiles, so FFmpeg's slice threads decode each picture's rows at once. A camera's
 * 4K HEVC with wavefront rows gave its frame 2.3 times sooner that way than with frame threads, which set up a decoder per
 * thread and decode pictures side by side behind each other's references (0.15 s against 0.34 s, identical pictures).
 * False when the record carries no PPS, or one can't be read: the decoder then keeps its frame threads.
 */
export function hevcRowParallel(record: Uint8Array | undefined): boolean {
  let found = false;
  const valid = visitHevcUnits(record, (type, nal) => {
    if (type !== 34) return true;
    found = true;
    return ppsRowParallel(nal);
  });
  return valid && found;
}

/** An HEVC alpha channel can be an auxiliary layer. Its opaque base alone still probes
 * as yuv420p. Require a single-layer VPS and no nonzero layer ID before using NV12. */
export function singleLayerHevc(record: Uint8Array | undefined): boolean {
  let vps = false;
  const valid = visitHevcUnits(record, (type, nal) => {
    // H.265 7.3.1.2: nuh_layer_id spans the low bit of byte 0 and five high bits of byte 1.
    if (nal.length < 2 || (nal[0]! >> 1) !== type || (nal[0]! & 1) || (nal[1]! >> 3)) return false;
    if (type === 32) {
      // vps_max_layers_minus1 is six bits after the four-bit VPS id and two base-layer flags.
      if (nal.length < 4 || (nal[2]! & 3) || (nal[3]! >> 4)) return false;
      vps = true;
    }
    return true;
  });
  return valid && vps;
}

function visitHevcUnits(record: Uint8Array | undefined, accept: (type: number, nal: Uint8Array) => boolean): boolean {
  // configurationVersion 1: an Annex B configuration (start codes, as in MPEG-TS) is not this record.
  if (!record || record.length < 23 || record[0] !== 1) return false;
  let at = 22;
  const arrays = record[at++]!;
  for (let a = 0; a < arrays; a++) {
    if (at + 3 > record.length) return false;
    const type = record[at]! & 0x3f, count = (record[at + 1]! << 8) | record[at + 2]!;
    at += 3;
    for (let n = 0; n < count; n++) {
      if (at + 2 > record.length) return false;
      const length = (record[at]! << 8) | record[at + 1]!;
      at += 2;
      if (at + length > record.length) return false;
      if (!accept(type, record.subarray(at, at + length))) return false;
      at += length;
    }
  }
  return true;
}

/** Reads a PPS NAL unit (H.265 7.3.2.3.1) as far as `tiles_enabled_flag` and `entropy_coding_sync_enabled_flag`. */
function ppsRowParallel(nal: Uint8Array): boolean {
  // The payload without its two-byte header and emulation prevention bytes (00 00 03).
  const rbsp: number[] = [];
  for (let i = 2, zeros = 0; i < nal.length; i++) {
    const byte = nal[i]!;
    if (zeros >= 2 && byte === 3) { zeros = 0; continue; }
    zeros = byte === 0 ? zeros + 1 : 0;
    rbsp.push(byte);
  }
  let bit = 0;
  const u = (n: number) => {
    let value = 0;
    for (let k = 0; k < n; k++, bit++) {
      if (bit >> 3 >= rbsp.length) throw new RangeError("PPS ends early");
      value = (value << 1) | ((rbsp[bit >> 3]! >> (7 - (bit & 7))) & 1);
    }
    return value;
  };
  const ue = () => {
    let zeros = 0;
    while (u(1) === 0) if (++zeros > 31) throw new RangeError("Bad exp-Golomb code");
    return (2 ** zeros - 1) + (zeros ? u(zeros) : 0);
  };
  try {
    ue(); ue(); // pps_pic_parameter_set_id, pps_seq_parameter_set_id
    u(1); u(1); u(3); u(1); u(1); // dependent slices, output flag, extra slice header bits, sign hiding, cabac init
    ue(); ue(); ue(); // num_ref_idx_l0/l1_default_active_minus1, init_qp_minus26 (se: same length)
    u(1); u(1); // constrained_intra_pred_flag, transform_skip_enabled_flag
    if (u(1)) ue(); // cu_qp_delta_enabled_flag, diff_cu_qp_delta_depth
    ue(); ue(); // pps_cb_qp_offset, pps_cr_qp_offset (se)
    u(1); u(1); u(1); u(1); // chroma qp offsets present, weighted pred, weighted bipred, transquant bypass
    const tiles = u(1), wavefront = u(1);
    return !!(tiles || wavefront);
  } catch { return false; }
}

/**
 * Classify media for the cut list. Stills and video with transparency are
 * "graphic" (lower thirds, logos), plain stills are "image", streams with no
 * picture are "audio", everything else is "video".
 */
export function detectMediaKind(probe: ProbeResult, filename = probe.path): MediaKind {
  const ext = path.extname(filename).toLowerCase();
  if (!probe.hasVideo) return "audio";
  if (probe.isStillImage || IMAGE_EXTS.has(ext)) return probe.hasAlpha ? "graphic" : "image";
  if (probe.hasAlpha) return "graphic";
  return "video";
}

/** True when a path's extension says "still image" (used when no probe is at hand). */
export function isImagePath(file: string): boolean {
  return IMAGE_EXTS.has(path.extname(file).toLowerCase());
}

/** True when an asset represents a single still picture (an image or a still-image graphic). */
export function isStillAsset(asset: Pick<MediaAsset, "kind" | "path">, file = asset.path): boolean {
  return asset.kind === "image" || (asset.kind === "graphic" && isImagePath(file));
}

/** True when an asset represents a moving picture (a video or a motion graphic). */
export function isMovingAsset(asset: Pick<MediaAsset, "kind" | "path">, file = asset.path): boolean {
  return asset.kind === "video" || (asset.kind === "graphic" && !isImagePath(file));
}

/**
 * How Scarlet reads a file's colour (`MediaAsset.color.read`): 2 reads the camera's own metadata as well as ffprobe's
 * tags, 3 an HLG file's phone maker (`sdrLook`), 4 an ordinary file's range and matrix (`STORED_COLORS_READ`), 5 no
 * longer takes a Log curve from a title or a comment, and 6 recognises iPhone HLG.
 */
export const COLOR_READ = 6;
export const STORED_COLORS_READ = 4;

/** The media-asset fields the schema stores, taken from a probe. A moving picture always records its colour, `{}` for
 * ordinary SDR, so an asset without it is one imported before Scarlet read colour. A still records how its file keeps
 * it for the same reason, unless that couldn't be read. */
export function probeToAssetFields(probe: ProbeResult) {
  return {
    // `read` says the camera's own metadata was read too (`cameraColor`), so an older read is done again once.
    ...(probe.hasVideo && !probe.isStillImage && { color: { ...probe.color, read: COLOR_READ } }),
    ...(probe.turned !== undefined && { still: { ...(probe.tiles !== undefined && { tiled: true, turnRead: true }), ...(probe.turned && { turned: true }) } }),
    ...(probe.projection && { projection: probe.projection }),
    duration: probe.duration || undefined,
    fps: probe.fps || undefined,
    width: probe.width || undefined,
    height: probe.height || undefined,
    hasAudio: probe.hasAudio,
    ...(probe.audioStreams && probe.audioStreams.length > 1 ? { audioStreams: probe.audioStreams } : {}),
    hasAlpha: probe.hasAlpha,
  };
}
