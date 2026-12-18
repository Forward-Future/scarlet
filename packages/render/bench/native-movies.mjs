// Compare actual Scarlet playback fragments and delivery exports, one fresh cache per arm.
// SCARLET_NATIVE_FRAMES=/absolute/helper node packages/render/bench/native-movies.mjs --quick --out /tmp/private.json
// --data <Scarlet data dir> --project <id> --version <version> --pairs 2 --frames 30
// --targets plain,cut,graphic or --at <timeline seconds> --modes playback,delivery --preview-height 540
// --sections 2,7 replays complete zero-based delivery sections with their original time origins.
// --native-first reverses the initial arm order. Subsequent pairs continue to alternate.
// --source-quality compares each short 4K export with the same source edit before delivery compression.
// --whole uses the complete project export path. Add --modes playback for a complete background preview.
// --concurrency N sets the worker count. Add --automatic to allow the desktop's native UHD limit.
// --plan emits the schedule without rendering. --reference-only runs the reference twice as a self-check.
// Output JSON is anonymized. Private diagnostics retain frame-level metrics and saved-version identity.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { planPlaybackSegments, timelineDuration } from "@scarlet/timeline";
import { resolveEncoding } from "../dist/encoder.js";
import { FFMPEG_BASE_ARGS, LOCAL_MEDIA_INPUT, ffmpegVersion, resolveFfmpeg, resolveFfprobe, runCapture } from "../dist/exec.js";
import { closeNativeFrames } from "../dist/nativeFrames.js";
import { resolveLoudness } from "../dist/programAudio.js";
import { outputSize } from "../dist/render.js";
import { pictureTimeline } from "../dist/segmentKey.js";
import { exportPictureRanges, renderFullCached, renderPlaybackSegment } from "../dist/segments.js";
import { compareDecoded } from "./native-frame-quality.mjs";
import { integer, privateOutput, qualityStats, readFixture } from "./native-fixture.mjs";

const string = { type: "string" }, flag = { type: "boolean" };
const { values: args } = parseArgs({ options: {
  data: string, project: string, version: string, out: string, targets: string, at: string, frames: string, sections: string, "native-first": flag,
  modes: string, pairs: string, whole: flag, automatic: flag, "source-quality": flag, concurrency: string, "preview-height": string, quick: flag, plan: flag, "reference-only": flag,
} });
const binary = process.env.SCARLET_NATIVE_FRAMES;
const testing = !args.plan && !args["reference-only"];
if (testing) assert(binary && isAbsolute(binary) && (await stat(binary)).isFile(), "Set SCARLET_NATIVE_FRAMES to an absolute helper path");
const { data, project, timeline, mediaRoot, fps, total, layers, graphics, cuts } = await readFixture(args);
const out = await privateOutput(data, args.out);
const concurrency = integer(args.concurrency ?? 1, 16);
assert(concurrency >= 1);
const pairs = integer(args.pairs ?? 1, 20);
const frames = Math.min(total, integer(args.frames ?? (args.quick ? 6 : 30), 300));
const previewHeight = args["preview-height"] ? integer(args["preview-height"], 8192) : undefined;
const modes = (args.modes ?? "playback,delivery").split(",");
assert(pairs > 0 && frames > 0 && (!args["preview-height"] || previewHeight >= 2));
assert(modes.every(m => m === "playback" || m === "delivery"));
const sections = planPlaybackSegments(project, timeline);
const round = n => Math.round(n * 1000) / 1000;
const count = range => Math.round((range.end - range.start) * fps);
const middle = values => values[Math.floor(values.length / 2)];
function schedule() {
  if (args.sections !== undefined) {
    assert(!args.whole && !args.at && !args.targets && !args.frames && !args.quick &&
      (!args.modes || args.modes === "delivery"), "Use --sections alone to select complete delivery sections");
    const ranges = exportPictureRanges(project, pictureTimeline(project, timeline), timelineDuration(timeline));
    return args.sections.split(",").map(token => {
      assert(/^\d+$/.test(token), "Expected zero-based section numbers");
      const index = integer(token, ranges.length - 1);
      const range = ranges[index];
      const alpha = graphics.some(g => g.from < range.end * fps && g.to > range.start * fps);
      return { mode: "delivery", kind: "section-" + index, quality: "delivery", range,
        ...outputSize(project.settings, "delivery"), alpha, expectedFrames: count(range) };
    });
  }
  if (args.whole) {
    assert(!args.at && !args.targets && !args.frames && !args.quick && (!args.modes || modes.length === 1),
      "Use --whole without a sample selection and choose one mode");
    const mode = args.modes ?? "delivery";
    const quality = mode === "delivery" ? "delivery" : "preview";
    const ranges = mode === "delivery" ? exportPictureRanges(project, pictureTimeline(project, timeline), timelineDuration(timeline)) : sections;
    const range = { start: ranges[0].start, end: ranges.at(-1).end };
    return [{ mode, kind: "whole", quality, range, ...outputSize(project.settings, quality, previewHeight),
      alpha: !!graphics.length, expectedFrames: count(range) }];
  }
  const centers = layers.filter(l => l.to - l.from > frames).map(l => Math.floor((l.from + l.to) / 2));
  const plain = centers.find(f => layers.filter(l => l.from < f + frames / 2 && l.to > f - frames / 2).length === 1);
  const alpha = middle(graphics);
  const defaults = {
    plain: plain ?? middle(centers) ?? Math.floor(total / 2), cut: middle(cuts),
    graphic: alpha && Math.floor((alpha.from + alpha.to) / 2),
    custom: args.at === undefined ? undefined : Math.round(Number(args.at) * fps),
  };
  const names = args.at !== undefined ? ["custom"] : args.targets?.split(",") ??
    (args.quick ? [alpha ? "graphic" : cuts.length ? "cut" : "plain"] : ["plain", "cut", "graphic"]);
  const jobs = [];
  for (const kind of names) {
    const frame = defaults[kind];
    if (frame === undefined && !args.targets && !args.at) continue;
    assert(Number.isInteger(frame) && frame >= 0 && frame < total, "Unavailable target " + kind);
    const start = Math.max(0, Math.min(total - frames, frame - Math.floor(frames / 2)));
    for (const mode of modes) {
      const range = mode === "playback" ? sections.find(s => s.start <= frame / fps && s.end > frame / fps)
        : { start: start / fps, end: (start + frames) / fps };
      assert(range && count(range), "Missing playback section");
      const quality = mode === "delivery" ? "delivery" : "preview";
      const size = outputSize(project.settings, quality, previewHeight);
      const alpha = graphics.some(g => g.from < range.end * fps && g.to > range.start * fps);
      jobs.push({ mode, kind, quality, range, ...size, alpha, expectedFrames: count(range) });
    }
  }
  return jobs;
}
const jobs = schedule();
assert(!args["source-quality"] || (!args.whole && jobs.some(j => j.mode === "delivery")),
  "Use --source-quality on a short delivery selection");

async function inspect(file) {
  const signal = AbortSignal.timeout(args.whole ? 3_600_000 : 120_000);
  const { stdout } = await runCapture(resolveFfprobe(), ["-v", "error", "-threads", "8", "-show_frames", "-show_streams",
    "-show_entries", "stream=codec_type,codec_name,width,height,pix_fmt,channels,sample_rate,time_base,duration_ts,color_space,color_range,color_transfer,color_primaries:frame=media_type,pts,best_effort_timestamp,duration,nb_samples",
    "-of", "json", ...LOCAL_MEDIA_INPUT, "-i", file], { signal });
  const probe = JSON.parse(stdout);
  function clock(type) {
    const stream = probe.streams.find(s => s.codec_type === type);
    const frames = probe.frames.filter(f => f.media_type === type);
    assert(stream && frames.length, "Missing decoded " + type);
    const [num, den] = stream.time_base.split("/").map(Number);
    const pts = frames.map(f => f.pts ?? f.best_effort_timestamp);
    assert(pts.every(Number.isSafeInteger), "Missing presentation timestamps");
    return { codec: stream.codec_name, timeBase: stream.time_base, startSeconds: pts[0] * num / den,
      durationTicks: stream.duration_ts, pts, durations: frames.map(f => f.duration),
      ...(type === "video" ? { width: stream.width, height: stream.height, format: stream.pix_fmt,
        color: [stream.color_space, stream.color_range, stream.color_transfer, stream.color_primaries] }
        : { channels: stream.channels, sampleRate: Number(stream.sample_rate), samples: frames.map(f => f.nb_samples) }) };
  }
  const video = clock("video"), audio = clock("audio");
  const packets = await runCapture(resolveFfprobe(), ["-v", "error", "-select_streams", "v:0", "-show_packets",
    "-show_entries", "packet=dts", "-of", "json", ...LOCAL_MEDIA_INPUT, "-i", file], { signal });
  const dts = JSON.parse(packets.stdout).packets.map(p => p.dts);
  const increasing = ticks => ticks.every((t, i) => Number.isSafeInteger(t) && (!i || t > ticks[i - 1]));
  const ordered = increasing(video.pts) && increasing(dts) && dts.length === video.pts.length;
  const hash = createHash("sha256");
  let bytes = 0;
  await runCapture(resolveFfmpeg(), [...FFMPEG_BASE_ARGS, ...LOCAL_MEDIA_INPUT, "-i", file,
    "-map", "0:a:0", "-c:a", "pcm_f32le", "-f", "f32le", "pipe:1"], {
    signal, onStdoutChunk(chunk) { hash.update(chunk); bytes += chunk.length; },
  });
  const samples = bytes / (4 * audio.channels);
  assert(samples > 0 && samples === audio.samples.reduce((a, b) => a + b, 0), "Unexpected decoded audio length");
  return { video, audio, ordered, samples, audioHash: hash.digest("hex") };
}

async function render(job, target, dir, resolved, arm) {
  const cache = join(dir, arm + "-cache");
  const file = join(dir, arm + ".mp4");
  process.env.SCARLET_NATIVE_FRAMES = testing && arm === "native" ? binary : "off";
  let nativeFrames = 0, copiedFrames = 0;
  let lastProgress = -1;
  const opts = { mediaRoot, tempDir: dir, concurrency, automaticConcurrency: !!args.automatic, quality: job.quality, engine: "scarlet", hwaccel: "auto", height: previewHeight,
    signal: AbortSignal.timeout(args.whole ? 3_600_000 : 300_000),
    onProgress: args.whole ? fraction => {
      const bucket = Math.floor(fraction * 10);
      if (bucket > lastProgress) {
        lastProgress = bucket;
        console.error(arm, bucket * 10 + "%", nativeFrames, "native frames", Math.round((performance.now() - start) / 1000), "s");
      }
    } : undefined,
    onCopiedFrames: n => { copiedFrames += n; },
    onNativeFrames: n => { nativeFrames += n; } };
  const start = performance.now();
  const result = args.whole || job.mode === "delivery"
    ? await renderFullCached(project, resolved, cache, file, { ...opts, exportRange: args.whole ? undefined : job.range })
    : await renderPlaybackSegment(project, resolved, job.range, cache, file, opts);
  const ms = round(performance.now() - start);
  target[arm] = { ms, nativeFrames, copiedFrames, bytes: (await stat(file)).size, encoder: result?.encoder,
    reused: result?.reused ?? 0, warnings: result?.warnings ?? [] };
  if (args.whole) console.error(arm, "complete", ms, "ms", nativeFrames, "native frames,", copiedFrames, "source copies");
  return file;
}

// Keep both test arms at the chosen production settings. Only this untimed
// third reference encodes the original, composed 8-bit samples losslessly.
async function fidelity(job, files, dir, resolved) {
  process.env.SCARLET_NATIVE_FRAMES = "off";
  const master = join(dir, "lossless.mp4");
  const signal = AbortSignal.timeout(300_000);
  await renderFullCached(project, resolved, join(dir, "master-cache"), master, {
    signal, mediaRoot, tempDir: dir, quality: "delivery", hwaccel: "none", softwareDecode: true, exportRange: job.range,
    videoEncoder: { name: "libx264", cacheKey: "lossless", pixelFormat: "yuv420p", args: ["-preset", "ultrafast", "-qp", "0"] },
  });
  const result = {};
  for (const arm of ["ffmpeg", "native"]) {
    const metrics = await compareDecoded(dir, master, files[arm], job.expectedFrames, signal);
    result[arm] = { psnr: qualityStats(metrics, "psnr"), ssim: qualityStats(metrics, "ssim"),
      possibleFrameOffsets: metrics.filter(f => f.temporal?.offset).length };
  }
  return result;
}

async function pair(job, pass, nativeFirst, resolved, root) {
  const trial = { ...job, pass, nativeFirst };
  const dir = await mkdtemp(join(root, "pair-"));
  const files = {};
  try {
    // No quality work or other benchmark runs between the two timed renders.
    for (const arm of nativeFirst ? ["native", "ffmpeg"] : ["ffmpeg", "native"]) {
      files[arm] = await render(job, trial, dir, resolved, arm);
    }
    for (const arm of ["ffmpeg", "native"]) Object.assign(trial[arm], await inspect(files[arm]));
    const a = trial.ffmpeg, b = trial.native;
    const dimensions = [a, b].every(t => t.video.width === job.width && t.video.height === job.height);
    const frameCounts = [a, b].every(t => t.video.pts.length === job.expectedFrames);
    const timestamps = (x, y) => x.timeBase === y.timeBase && x.durationTicks === y.durationTicks &&
      isDeepStrictEqual(x.pts, y.pts) && isDeepStrictEqual(x.durations, y.durations);
    trial.checks = { dimensions, frameCounts, ordered: a.ordered && b.ordered, videoTimes: timestamps(a.video, b.video),
      colorMetadata: isDeepStrictEqual(a.video.color, b.video.color) && a.video.format === b.video.format,
      audioTimes: timestamps(a.audio, b.audio) && isDeepStrictEqual(a.audio.samples, b.audio.samples),
      audioSamples: a.audio.channels === b.audio.channels && a.audio.sampleRate === b.audio.sampleRate &&
        a.samples === b.samples && a.audioHash === b.audioHash,
      isolated: !a.reused && !b.reused && a.nativeFrames === 0 && b.nativeFrames <= job.expectedFrames };
    if (dimensions && frameCounts) trial.metrics = await compareDecoded(dir, files.ffmpeg, files.native, job.expectedFrames,
      AbortSignal.timeout(args.whole ? 3_600_000 : 180_000));
    if (trial.metrics && args["source-quality"] && job.mode === "delivery") {
      trial.losslessComparison = await fidelity(job, files, dir, resolved);
    }
  } catch (error) {
    trial.error = String(error);
  } finally { await rm(dir, { recursive: true, force: true }); }
  return trial;
}

function summarize(t) {
  const { mode, kind, width, height, expectedFrames, alpha, pass, nativeFirst } = t;
  const brief = arm => arm && ({ ms: arm.ms, bytes: arm.bytes, warnings: arm.warnings.length,
    encoder: arm.encoder, frames: arm.video?.pts.length, firstPictureSeconds: arm.video?.startSeconds,
    firstAudioSeconds: arm.audio?.startSeconds, samplesPerChannel: arm.samples, audioCodec: arm.audio?.codec });
  const accelerated = t.native?.nativeFrames ?? 0;
  return { mode, kind, width, height, expectedFrames, alpha, pass, nativeFirst, error: !!t.error, losslessComparison: t.losslessComparison,
    ffmpeg: brief(t.ffmpeg), native: brief(t.native), checks: t.checks,
    acceleratedFrames: accelerated, copiedFrames: t.native?.copiedFrames ?? 0,
    fallbackFrames: testing && t.native ? Math.max(0, expectedFrames - accelerated) : null,
    speedupIncludingFallback: t.ffmpeg && t.native ? round(t.ffmpeg.ms / t.native.ms) : null,
    ...(t.metrics && { psnr: qualityStats(t.metrics, "psnr"), ssim: qualityStats(t.metrics, "ssim"),
      possibleFrameOffsets: t.metrics.filter(f => f.temporal?.offset).length }) };
}

const scratch = await mkdtemp(join(tmpdir(), "scarlet-movie-bench-"));
try {
  const trials = [];
  let preparationMs;
  if (!args.plan) {
    console.error("Preparing identical loudness settings and checking encoders");
    const start = performance.now();
    const levels = join(scratch, "levels");
    await mkdir(levels);
    // Loudness is a property of the whole program. Resolve it once, independent of the compositor.
    const resolved = await resolveLoudness(project, timeline, levels, { mediaRoot, tempDir: scratch, signal: AbortSignal.timeout(600_000) });
    for (const j of jobs) await resolveEncoding("auto", undefined, { width: j.width, height: j.height, fps }, j.quality);
    preparationMs = round(performance.now() - start);
    for (const [i, job] of jobs.entries()) {
      for (let pass = 0; pass < pairs; pass++) {
        const trial = await pair(job, pass, (i + pass + (args["native-first"] ? 1 : 0)) % 2 === 1, resolved, scratch);
        trials.push(trial);
        console.error(job.mode, job.kind, "pair", pass + 1, trial.error ? "error" :
          trial.ffmpeg.ms + " ms reference, " + trial.native.ms + " ms candidate, " + trial.native.nativeFrames + "/" +
          job.expectedFrames + " native frames");
      }
    }
  }
  const summary = {
    mode: args.plan ? "plan" : testing ? "comparison" : "reference-only", platform: process.platform, arch: process.arch,
    ffmpegVersion: await ffmpegVersion(), fps, pairs, concurrency, automaticConcurrency: !!args.automatic, preparationMs,
    method: "Exact whole-program loudness and encoder probes are prepared once. Timings include Scarlet composition, audio mixing, encoding and assembly with fresh isolated caches, original sources and alternating order. Each playback range is a complete planned section. Delivery uses the full canvas. A whole-project job runs through final assembly without a range selection. Automatic mode applies the renderer’s hardware-specific job limit. Both files are decoded after timing. PSNR and SSIM compare 8-bit YUV420 pictures by index. Audio uses SHA-256 of all decoded float32 PCM. Stream clocks and decoded frame timestamps are checked separately. Fallback includes all frames outside the new renderer.",
    ...(args.plan ? { jobs: jobs.map(({ range, ...rest }) => rest) } : { trials: trials.map(summarize) }),
  };
  await writeFile(out, JSON.stringify({ summary, project: project.id, version: timeline.version, jobs, trials }, null, 2) + "\n",
    { flag: "wx", mode: 0o600 });
  console.log(JSON.stringify(summary, null, 2));
  console.error("Private movie results", out);
  if (trials.some(t => t.error || !t.metrics || !Object.values(t.checks).every(Boolean)) ||
    testing && !trials.some(t => t.native?.nativeFrames > 0)) process.exitCode = 1;
} finally {
  if (binary === undefined) delete process.env.SCARLET_NATIVE_FRAMES;
  else process.env.SCARLET_NATIVE_FRAMES = binary;
  closeNativeFrames();
  await rm(scratch, { recursive: true, force: true });
}
