import { mkdir, readFile, rename } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { Project, Timeline, TimeRange } from "@scarlet/timeline";
import { agreesColor, fnum, logReason, logRender, runFfmpeg, settsClock } from "./exec.js";
import { nativeFrameBinary, renderFramePlan, UnsupportedPicture } from "./nativeFrames.js";
import { nativePlan, type NativeRequest } from "./nativePlan.js";
import type { RenderOptions, RenderResult } from "./render.js";
import type { SegmentInfo } from "./segmentKey.js";
import { withTempDir } from "./segmentUtils.js";

type Selection = Pick<RenderOptions, "softwareDecode" | "hwaccel" | "hdrPreview" | "best" | "videoEncoder" | "smartCopy">;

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
  if (opts.softwareDecode || opts.hwaccel === "none") return;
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
async function* takeFrames(stream: AsyncIterator<Buffer>, count: number, progress?: () => void) {
  for (let i = 0; i < count; i++) {
    const packet = await stream.next();
    if (packet.done) throw new UnsupportedPicture();
    yield packet.value;
    progress?.();
  }
}

// Keep the hardware stream flowing through one copy muxer. Segment numbers
// come from the same frame boundaries as the forced IDRs. The cache owner
// publishes the staged files only after the whole session succeeds.
async function muxCacheParts(pieces: NonNullable<RenderOptions["splits"]>, ends: number[],
  clock: ReturnType<typeof movieClock>, encode: string[], frames: AsyncIterable<Buffer>, opts: RenderOptions) {
  const folder = dirname(resolve(pieces[0]!.output));
  await mkdir(folder, { recursive: true });
  await withTempDir(folder, ".native-run-", async dir => {
    const list = join(dir, "cuts.csv");
    const pattern = join(dir.replaceAll("%", "%%"), "%d.mp4");
    await runFfmpeg([...encode, "-segment_list", list, "-segment_list_type", "csv", pattern],
      { ffmpegPath: opts.ffmpegPath, signal: opts.signal, frames });
    // A muxer can postpone a split until a later keyframe. Verify both
    // edges of every file against the plan before handing any of them off.
    const rows = (await readFile(list, "utf8")).trim().split(/\r?\n/);
    const matches = (t: string | undefined, n: number) =>
      !!t && Math.abs(Number(t) - n * clock.ticks / clock.scale) < .00001;
    if (rows.length !== pieces.length || rows.some((row, i) => {
      const [name, start, end] = row.split(",");
      return name !== i + ".mp4" || !matches(start, ends[i - 1] ?? 0) || !matches(end, ends[i]!);
    })) throw new UnsupportedPicture();
    for (const [i, part] of pieces.entries()) {
      opts.signal?.throwIfAborted();
      await rename(join(dir, i + ".mp4"), part.output);
    }
  });
}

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
    let hasAvcSource = false;
    if (gradedPicture) {
      if (!opts.videoEncoder.nativeHdr || pieces.length !== 1) return;
      for (let i = 0; i < count; ++i) frames.push([]);
    } else for (const window of batch ? pieces.map(p => p.range) : [opts.playbackSection ?? range]) {
      const plan = await nativePlan(project, timeline, {
        ...size, format: "bgra", outputHdr: opts.videoEncoder.nativeHdr?.transfer, mediaRoot: opts.mediaRoot, start: window.start,
        count: frame(window.end) - frame(window.start), singleFrame: false,
        transitions: opts.transitions, signal: opts.signal,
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
    const avc = process.platform === "darwin" && encoder.name === "h264_videotoolbox" && q >= 0
      ? { ...movieClock(fps), quality: avcQuality(Number(encoder.args[q + 1]), uhd),
          planar: standardUhd || undefined,
          copy: standardUhd && hasAvcSource && opts.smartCopy !== false || undefined,
          interval: preview ? Math.max(1, Math.round(fps / 2)) : 250, boundaries: batch ? ends.slice(0, -1) : undefined }
      : undefined;
    if (!avc && encoder.name === "h264_videotoolbox") return;
    const hdr = encoder.nativeHdr;
    const hevc = hdr ? { ...movieClock(fps), transfer: hdr.transfer, bitrate: hdr.bitrate,
      interval: Math.max(1, Math.round(fps * (preview ? .5 : 2))) } : undefined;
    const clock = avc ?? hevc;
    const prescale = clock ? await settsClock(opts.ffmpegPath, opts.signal) : "";
    if (prescale === undefined) return;
    // Hardware returns one complete, in-order access unit per picture. The
    // elementary stream carries no container clock, so stamp it on remux.
    // The segment muxer resets each clock through microseconds. Keep the
    // individual MP4 writers when that conversion could lose a clock tick.
    const continuous = batch && opts.cacheIntermediate && avc && avc.scale <= 1_000_000 &&
      pieces.every(part => dirname(resolve(part.output)) === dirname(resolve(output)));
    // The hardware names the matrix alone. Write the rest in the pictures and in the file, where FFmpeg's sections have it too.
    const named = !hdr && await agreesColor(opts.ffmpegPath);
    const encode = clock ? [
      "-y", "-f", hevc ? "hevc" : "h264", "-framerate", fnum(fps), "-i", "pipe:0", "-an", "-c:v", "copy",
      ...(hdr ? ["-tag:v", "hvc1"] : []),
      "-bsf:v", (hdr ? hdr.metadata + "," : "") + "setts=ts=N*" + clock.ticks + ":duration=" + clock.ticks + ":time_base=1/" + clock.scale + prescale +
        (named ? ",h264_metadata=colour_primaries=1:transfer_characteristics=1" : ""),
      ...(named ? ["-color_primaries", "bt709", "-color_trc", "bt709"] : []),
      ...(continuous ? ["-f", "segment", "-segment_format", "mp4",
        "-segment_format_options", "video_track_timescale=" + clock.scale,
        "-segment_frames", ends.slice(0, -1).join(","), "-reset_timestamps", "1"]
        : ["-video_track_timescale", String(clock.scale)]),
      ...(opts.cacheIntermediate ? [] : ["-movflags", "+faststart"]),
    ] : [
      "-y", "-f", "rawvideo", "-pix_fmt", "nv12", "-video_size", size.width + "x" + size.height,
      "-framerate", fnum(fps), "-i", "pipe:0", "-an",
      "-vf", "setparams=range=tv:colorspace=bt709" + (named ? ":color_primaries=bt709:color_trc=bt709" : ""), ...outputArgs,
    ];
    const inputPicture = gradedPicture && { ffmpegPath: opts.ffmpegPath, args: [
      ...gradedPicture, "-an", "-r", fnum(fps), "-c:v", "rawvideo", "-threads", "1", "-pix_fmt", "yuv420p", "-f", "rawvideo", "pipe:1",
    ] };
    const pictures = { ...size, fps, format: "bgra" as const, frames,
      planarInput: gradedPicture ? true as const : undefined,
      packing: hevc ? "p010" as const : "nv12" as const, avc, hevc, indexedSeek: opts.playbackSection ? true : undefined };
    // VideoToolbox inserts a verified IDR with headers at every delivery
    // boundary. Preview splits retain their original, independent encoders.
    let copied = 0;
    const onCopied = (n: number) => { copied += n; };
    const shared = batch ? renderFramePlan(binary, pictures, opts.signal, onCopied) : undefined;
    let sent = 0;
    const progress = () => { if (++sent % 15 === 0) opts.onProgress?.(sent / count); };
    try {
      if (continuous && shared && avc) {
        await muxCacheParts(pieces, ends, avc, encode, takeFrames(shared, count, progress), opts);
      } else for (const [i, part] of pieces.entries()) {
        const first = ends[i - 1] ?? 0, last = ends[i]!;
        await mkdir(dirname(resolve(part.output)), { recursive: true });
        const live = preview && avc && !opts.splits?.length ? opts.playbackMux : undefined;
        const input = shared
          ? takeFrames(shared, last - first, progress)
          : renderFramePlan(binary, { ...pictures, frames: frames.slice(first, last), parallelFirstFrame: live ? true : undefined }, opts.signal, onCopied, inputPicture);
        if (live) {
          const inputEnd = encode.indexOf("pipe:0") + 1;
          await runFfmpeg(["-probesize", "32", "-analyzeduration", "1", ...encode, part.output,
            ...encode.slice(inputEnd), "-movflags", "+empty_moov+default_base_moof+frag_keyframe+skip_trailer",
            "-frag_duration", "100000", "-flush_packets", "1", "-f", "mp4", "pipe:1"], {
            ffmpegPath: opts.ffmpegPath, signal: opts.signal, frames: input, onMedia: live.receive,
          });
          continue;
        }
        await runFfmpeg([...encode, part.output], {
          ffmpegPath: opts.ffmpegPath, signal: opts.signal, frames: input,
          onProgress: opts.onProgress && !opts.splits?.length ? t => opts.onProgress!(Math.min(1, t * fps / count)) : undefined,
        });
      }
      if (shared && !(await shared.next()).done) throw new UnsupportedPicture();
    } finally {
      await shared?.return(undefined);
    }
    opts.onNativeFrames?.(count);
    if (copied) opts.onCopiedFrames?.(copied);
    opts.onProgress?.(1);
    return { output, range, duration: count / fps, ...size, fps, encoder: opts.videoEncoder.name,
      warnings: [], args: [...encode, pieces[0]!.output], elapsedMs: performance.now() - started };
  } catch (error) {
    opts.playbackMux?.cancel();
    opts.signal?.throwIfAborted();
    if (!(error instanceof UnsupportedPicture)) {
      logRender(() => "[render] Retrying the picture with FFmpeg: " + logReason(error), "native-composition");
    }
    // runFfmpeg has drained the failed writer. The reference path overwrites its
    // private staging file before anything can be published to the cache.
    return;
  }
}
