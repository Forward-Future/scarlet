import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { Project, Timeline, TimeRange } from "@scarlet/timeline";
import { writeAvcMovie } from "./avcMovie.js";
import type { VideoEncoder } from "./encoder.js";
import { fnum, logReason, logRender, runFfmpeg, settsClock } from "./exec.js";
import { setMp4AmbientViewing } from "./joinMovies.js";
import { CaptionPictures } from "./nativeCaptions.js";
import { nativeFrameBinary, readyWorker, renderFramePlan, UnsupportedPicture, type OutputPlan } from "./nativeFrames.js";
import { nativePlan, type NativeRequest } from "./nativePlan.js";
import type { RenderOptions, RenderResult } from "./render.js";
import type { SegmentInfo } from "./segmentKey.js";
import { VIDEO_COLORS } from "./videoColors.js";

type Selection = Pick<RenderOptions, "engine" | "softwareDecode" | "hwaccel" | "hdrPreview" | "best" | "videoEncoder" | "smartCopy">;

// The queue and the individual picture cache must both honor the opt-out.
export function nativePictureKey(encoderKey: string, opts: Selection, recovery?: "other-renderer") {
  // Only source verification may reconstruct the key from the other renderer.
  const active = !!enabled(opts);
  const native = recovery === "other-renderer" ? !active : active;
  if (!native) return encoderKey;
  if (opts.videoEncoder?.nativeHdr) return encoderKey + "-native-hdr-grade-v1";
  return encoderKey + (opts.smartCopy === false ? "-native-sdr-v1-encode" : "-native-sdr-v1");
}

function enabled(opts: Selection) {
  if (opts.engine !== "scarlet" || opts.softwareDecode || opts.hwaccel === "none") return;
  if (opts.videoEncoder?.nativeHdr) return nativeFrameBinary();
  return !opts.hdrPreview && !opts.best && !opts.videoEncoder?.hdr && nativeFrameBinary();
}

export function nativeUhdDelivery(size: { width: number; height: number }, opts: Selection & Pick<RenderOptions, "quality">) {
  return process.platform === "darwin" && process.arch === "arm64" && opts.quality === "delivery" &&
    opts.videoEncoder?.name === "h264_videotoolbox" && size.width * size.height >= 3840 * 2160 && !!enabled(opts);
}

// On Apple Silicon, seven simultaneous UHD exports competed for the same
// video engines. Four kept them fed with fewer seeks and less memory. This
// limit only applies to automatic scheduling, never an editor's job count.
export function pictureConcurrency(requested: number, automatic: boolean, size: { width: number; height: number },
  opts: Selection & Pick<RenderOptions, "quality">) {
  return automatic && nativeUhdDelivery(size, opts) ? Math.min(4, requested) : requested;
}

type Pending = readonly [SegmentInfo, number];

// Keep independent seek and cache boundaries. Group only adjacent, missing
// sections, aiming for even waves of workers and about 30–60 s per session.
// A partial cache or a repeated source must never be filled twice in a batch.
export function deliveryRuns(todo: readonly Pending[], fps: number, workers: number) {
  const length = ([{ range }]: Pending) => Math.round((range.end - range.start) * fps);
  let remaining = 0;
  const seen = new Set<string>(), repeated = new Set<string>();
  for (const item of todo) {
    // The public API also accepts off-grid trims. Individual renders snap
    // both endpoints independently, which can differ from rounding a span.
    const { start, end } = item[0].range;
    if (Math.round(start * fps) / fps !== start || Math.round(end * fps) / fps !== end || end <= start)
      return todo.map(entry => [entry]);
    remaining += length(item);
    const path = item[0].file;
    if (seen.has(path)) repeated.add(path);
    seen.add(path);
  }
  const wave = workers * Math.min(1800, Math.max(1, Math.round(60 * fps)));
  let groups = Math.min(todo.length, workers * Math.ceil(remaining / wave));
  const runs: Pending[][] = [];
  for (let i = 0; i < todo.length;) {
    const run: Pending[] = [todo[i++]!];
    const target = remaining / Math.max(1, groups);
    let frames = length(run[0]!);
    // Repeated keys must use the existing shared single-section job, even
    // when their other occurrence would belong to a different worker.
    const canGroup = !repeated.has(run[0]![0].file);
    while (canGroup && i < todo.length && run.length < 8 && todo.length - i >= groups) {
      const next = todo[i]!;
      const extended = frames + length(next);
      if (next[1] !== run.at(-1)![1] + 1 || extended > 4096 ||
          Math.abs(extended - target) > Math.abs(frames - target) ||
          repeated.has(next[0].file)) break;
      run.push(next);
      frames = extended;
      ++i;
    }
    remaining -= frames;
    groups--;
    runs.push(run);
  }
  return runs;
}

// FFmpeg parses a decimal video rate into a fraction with both terms
// bounded by 1,001,000, then doubles the MP4 clock until it is >= 10,000.
// Match that clock even when Scarlet uses a camera's measured average rate.
export function movieClock(fps: number) {
  const rate = Number(fnum(fps));
  if (rate < 1 || rate > 240) throw new UnsupportedPicture();
  let scale = 0, ticks = 1, error = Infinity;
  for (let d = 1; d * rate <= 1_001_000.5; ++d) {
    const n = Math.round(d * rate);
    const distance = Math.abs(rate - n / d);
    if (distance < error) {
      scale = n; ticks = d; error = distance;
      if (!error) break;
    }
  }
  while (scale < 10_000) { scale *= 2; ticks *= 2; }
  return { scale, ticks };
}

// Only one hardware session owns the stream. Finish each separate MP4 on
// its own clock and keep the shared iterator open until the final part drains.
async function* takeFrames(stream: AsyncIterator<Buffer>, count: number) {
  for (let i = 0; i < count; i++) {
    const packet = await stream.next();
    if (packet.done) throw new UnsupportedPicture();
    yield packet.value;
  }
}

/**
 * NVIDIA's encoder with the settings FFmpeg would give it, so a section joins with those FFmpeg makes. Tuned for quality
 * it sends pictures out of order. Another maker's encoder in the helper would get its settings here too.
 */
function nvidiaEncoder({ name, args }: VideoEncoder) {
  const value = (option: string) => args[args.indexOf(option) + 1];
  const preset = Number(/^p([1-7])$/.exec(value("-preset") ?? "")?.[1]), quality = Number(value("-cq")), tune = value("-tune");
  if (name !== "h264_nvenc" || !preset || !(quality > 0) || (tune !== "ll" && tune !== "hq")) return;
  return { encoder: "nvidia" as const, preset, quality, lowLatency: tune === "ll", reorder: tune === "hq" };
}

/** Pictures FFmpeg starts decoding NVIDIA's reordered ones ahead of the first it shows, from its presets' three B pictures. */
const REORDER_LEAD = 3;

// The direct encoder emits frames in display order. Calibrate the standard
// 4K quality target against a lossless edit at a comparable delivery size.
export function avcQuality(value: number, uhdDelivery: boolean) {
  return (uhdDelivery && value === 72 ? 76 : value) / 100;
}

export async function nativeMovie(project: Project, timeline: Timeline, range: TimeRange, output: string,
  size: { width: number; height: number }, opts: RenderOptions, outputArgs: string[],
  gradedPicture?: string[]): Promise<RenderResult | undefined> {
  const binary = enabled(opts);
  if (!binary || !opts.pictureOnly || !opts.videoEncoder || opts.extraArgs?.length) return;
  const fps = project.settings.fps;
  const count = Math.round((range.end - range.start) * fps);
  const started = performance.now();
  const captions = new CaptionPictures(opts);
  try {
    const pieces = opts.splits?.length ? opts.splits : [{ output, range }];
    const uhd = nativeUhdDelivery(size, opts);
    const batch = pieces.length > 1 && uhd;
    if (count <= 0 || count > 4096) return;
    const frame = (time: number) => Math.round((time - range.start) * fps);
    const ends = pieces.map(part => frame(part.range.end));
    if (ends.at(-1) !== count || pieces.some((part, i) =>
      frame(part.range.start) !== (ends[i - 1] ?? 0) || ends[i]! <= (ends[i - 1] ?? 0))) return;
    // A delivery section may start inside a shot. Preserve the individual
    // source seeks, layer windows and local clocks that its cache key describes.
    const frames: NativeRequest["frames"] = [];
    readyWorker(binary, opts.editorWaiting ? "playback" : "movie", !!nvidiaEncoder(opts.videoEncoder));
    let hasAvcSource = false;
    if (gradedPicture) {
      if (!opts.videoEncoder.nativeHdr || pieces.length !== 1) return;
      for (let i = 0; i < count; ++i) frames.push([]);
    } else for (const window of batch ? pieces.map(p => p.range) : [opts.playbackSection ?? range]) {
      const plan = await nativePlan(project, timeline, {
        ...size, format: "bgra", outputHdr: opts.videoEncoder.nativeHdr?.transfer, mediaRoot: opts.mediaRoot, lutRoots: opts.lutRoots,
        ffmpegPath: opts.ffmpegPath, start: window.start,
        count: frame(window.end) - frame(window.start), singleFrame: false,
        transitions: opts.transitions, captions, signal: opts.signal,
        pictureSource: opts.quality === "delivery" || opts.exportHeight !== undefined ? undefined : opts.pictureSource,
      });
      if (!plan) return;
      if (opts.playbackSection) {
        const first = -frame(window.start);
        if (first < 0 || first + count > plan.frames.length) return;
        frames.push(...plan.frames.slice(first, first + count));
      } else frames.push(...plan.frames);
      hasAvcSource ||= !!plan.hasAvcSource;
    }
    if (frames.length !== count) return;
    const encoder = opts.videoEncoder;
    const q = encoder.args.indexOf("-q:v");
    const preview = opts.quality !== "delivery";
    const standardUhd = uhd && q >= 0 && Number(encoder.args[q + 1]) === 72;
    const direct = process.platform === "darwin" && encoder.name === "h264_videotoolbox" && q >= 0
      ? { quality: avcQuality(Number(encoder.args[q + 1]), uhd),
          planar: standardUhd || undefined,
          copy: standardUhd && hasAvcSource && opts.smartCopy !== false || undefined }
      : nvidiaEncoder(encoder);
    const avc: OutputPlan["avc"] = direct && { ...movieClock(fps), ...direct,
      interval: preview ? Math.max(1, Math.round(fps / 2)) : 250, boundaries: batch ? ends.slice(0, -1) : undefined };
    if (!avc && encoder.name === "h264_videotoolbox") return;
    const hdr = encoder.nativeHdr;
    const hevc = hdr ? { ...movieClock(fps), transfer: hdr.transfer, bitrate: hdr.bitrate,
      interval: Math.max(1, Math.round(fps * (preview ? .5 : 2))) } : undefined;
    const prescale = hevc ? await settsClock(opts.ffmpegPath, opts.signal) : "";
    if (prescale === undefined) return;
    // Hardware returns one complete access unit per picture. The elementary
    // stream carries no container clock, so stamp HEVC on remux.
    const encode = avc ? [] : hevc && hdr ? [
      "-y", "-f", "hevc", "-framerate", fnum(fps), "-i", "pipe:0", "-an", "-c:v", "copy", "-tag:v", "hvc1",
      "-bsf:v", hdr.metadata + ",setts=ts=N*" + hevc.ticks + ":duration=" + hevc.ticks + ":time_base=1/" + hevc.scale + prescale,
      "-video_track_timescale", String(hevc.scale),
      ...(opts.cacheIntermediate ? [] : ["-movflags", "+faststart"]),
    ] : [
      "-y", "-f", "rawvideo", "-pix_fmt", "nv12", "-video_size", size.width + "x" + size.height,
      "-framerate", fnum(fps), "-i", "pipe:0", "-an",
      "-vf", VIDEO_COLORS, ...outputArgs,
    ];
    const inputPicture = gradedPicture && { ffmpegPath: opts.ffmpegPath, args: [
      ...gradedPicture, "-an", "-r", fnum(fps), "-c:v", "rawvideo", "-threads", "1", "-pix_fmt", "yuv420p", "-f", "rawvideo", "pipe:1",
    ] };
    const pictures = { ...size, fps, format: "bgra" as const, frames,
      planarInput: gradedPicture ? true as const : undefined,
      packing: hevc ? "p010" as const : "nv12" as const, avc, hevc, indexedSeek: opts.playbackSection ? true : undefined,
      editorWaiting: opts.editorWaiting };
    // VideoToolbox inserts a verified IDR with headers at every delivery
    // boundary. Preview splits retain their original, independent encoders.
    let copied = 0;
    const onCopied = (n: number) => { copied += n; };
    const shared = batch ? renderFramePlan(binary, pictures, opts.signal, onCopied) : undefined;
    let sent = 0;
    const counted = async function* (packets: AsyncIterable<Buffer>) {
      for await (const packet of packets) {
        yield packet;
        if (++sent % 15 === 0) opts.onProgress?.(sent / count);
      }
    };
    try {
      for (const [i, part] of pieces.entries()) {
        const first = ends[i - 1] ?? 0, last = ends[i]!;
        await mkdir(dirname(resolve(part.output)), { recursive: true });
        const live = preview && avc && !opts.splits?.length ? opts.playbackMux : undefined;
        const input = shared
          ? takeFrames(shared, last - first)
          : renderFramePlan(binary, { ...pictures, frames: frames.slice(first, last) }, opts.signal, onCopied, inputPicture);
        if (avc) {
          await writeAvcMovie(part.output, counted(input), { ...size, scale: avc.scale, ticks: avc.ticks, count: last - first,
            first: shared ? first : 0, lead: avc.reorder ? REORDER_LEAD : undefined, live: live?.receive });
          continue;
        }
        await runFfmpeg([...encode, part.output], {
          ffmpegPath: opts.ffmpegPath, signal: opts.signal, frames: input,
          onProgress: opts.onProgress && !opts.splits?.length ? t => opts.onProgress!(Math.min(1, t * fps / count)) : undefined,
        });
        if (hevc && encoder.ambientViewing) {
          await setMp4AmbientViewing(part.output, encoder.ambientViewing, opts.signal);
        }
      }
      if (shared && !(await shared.next()).done) throw new UnsupportedPicture();
    } finally {
      await shared?.return(undefined);
    }
    opts.onNativeFrames?.(count);
    if (copied) opts.onCopiedFrames?.(copied);
    opts.onProgress?.(1);
    return { output, range, duration: count / fps, ...size, fps, encoder: opts.videoEncoder.name,
      warnings: captions.warnings, args: avc ? [] : [...encode, pieces[0]!.output], elapsedMs: performance.now() - started };
  } catch (error) {
    opts.playbackMux?.cancel();
    opts.signal?.throwIfAborted();
    if (!(error instanceof UnsupportedPicture)) {
      logRender(() => "[render] Retrying the picture with FFmpeg: " + logReason(error), "native-composition");
    }
    // The failed writer has closed its file. The reference path overwrites its
    // private staging file before anything can be published to the cache.
    return;
  } finally {
    await captions.close();
  }
}
