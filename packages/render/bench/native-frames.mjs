// Headless comparison. Build @scarlet/render and set SCARLET_NATIVE_FRAMES to the helper binary.
// node packages/render/bench/native-frames.mjs --quick --data <Scarlet data dir> --out <new private JSON>
// Defaults: newest non-deleted project, 960px monitor and full canvas, 12 stratified seeks, 3 cuts,
// 3 transparent graphics, 12-frame bursts, 1 immediate repeat. Override with --project, --version,
// --sizes 960,3840, --seed, --seeks, --cuts, --alpha, --burst, --repeats. --cold restarts the native helper before each target. --plan lists cases without
// rendering. --reference-only checks the fixture and metric pipeline without needing the native helper.
// stdout is anonymous summary JSON. stderr contains progress and the location of the private results.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { integer, privateOutput, qualityStats, readFixture, stats } from "./native-fixture.mjs";
import { even, FFMPEG_BASE_ARGS, ffmpegVersion, resolveFfmpeg, runCapture, withStreamInfoFallback } from "../dist/exec.js";
import * as monitor from "../dist/frame.js";
import { buildFilterGraph } from "../dist/graph.js";
import { compareJpegs, verifyJpeg } from "./native-frame-quality.mjs";

const string = { type: "string" }, flag = { type: "boolean" };
const { values: args } = parseArgs({ options: {
  data: string, project: string, version: string, out: string, sizes: string, seed: string, seeks: string,
  cuts: string, alpha: string, burst: string, cold: flag, repeats: string, quick: flag, plan: flag, "reference-only": flag,
} });
const config = {
  cold: !!args.cold, seed: integer(args.seed ?? 20261208, 0xffffffff),
  seeks: integer(args.seeks ?? (args.quick ? 2 : 12)), cuts: integer(args.cuts ?? (args.quick ? 1 : 3)),
  alpha: integer(args.alpha ?? (args.quick ? 1 : 3)), burst: integer(args.burst ?? (args.quick ? 4 : 12), 120),
  repeats: integer(args.repeats ?? 1, 20),
};
assert(config.burst !== 1, "Use --burst 0 to skip sequences or at least 2 to enable them");
const { data, project, timeline, mediaRoot, width, height, fps, longest, total, tracks, layers, graphics, cuts } = await readFixture(args);
const sizes = [...new Set((args.sizes ?? "960," + longest).split(",").map(v => Math.min(integer(v, 16384), longest)))];
assert(sizes.every(v => v >= 2));
function schedule() {
  let seed = config.seed;
  const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;
  function shuffled(items) {
    const a = items.slice();
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }
  const cases = [];
  const add = (kind, frame, count = 1) => {
    count = Math.min(total, count);
    frame = Math.min(total - count, Math.max(0, frame));
    const clips = layers.filter(c => c.from < frame + count && frame < c.to);
    const alpha = clips.some(c => c.asset?.hasAlpha);
    cases.push({ kind, frame, count, alpha, hevc: clips.some(c => /hvc1|hev1/.test(c.asset?.originalPlaybackType ?? "")) });
  };
  const sequence = (kind, frame) => {
    if (config.burst) add(kind, frame - Math.floor(config.burst / 2), config.burst);
  };
  for (let i = 0; i < config.seeks; i++) add("random", Math.floor(total * (i + random()) / config.seeks));
  if (config.seeks) sequence("continuous", cases[0].frame);
  for (const frame of shuffled(cuts).slice(0, config.cuts)) {
    add("beforeCut", frame - 1);
    add("atCut", frame);
    sequence("acrossCut", frame);
  }
  for (const graphic of shuffled(graphics).slice(0, config.alpha)) {
    const frame = Math.floor((graphic.from + graphic.to) / 2);
    add("graphic", frame);
    sequence("graphicMotion", frame);
  }
  assert(cases.length, "No matching benchmark targets");
  return shuffled(cases);
}
const cases = schedule();

const jpegEnd = Buffer.from([0xff, 0xd9]);
async function reference(o, signal) {
  const range = { start: o.start, end: (o.frame + o.count) / fps };
  if (o.count === 1) {
    const render = monitor.renderTimelineFrameFFmpeg ?? monitor.renderTimelineFrame;
    return [await render(project, timeline, range, mediaRoot, signal, o.size)];
  }
  // One sequential FFmpeg decode per burst, not one subprocess per frame.
  const graph = await buildFilterGraph(project, timeline, range, {
    mediaRoot, width: o.width, height: o.height, pictureOnly: true, indexedInputs: true, signal,
  });
  try {
    const { stdout } = await withStreamInfoFallback(graph.args, signal, input => runCapture(resolveFfmpeg(),
      [...FFMPEG_BASE_ARGS, ...input, "-frames:v", String(o.count), "-c:v", "mjpeg", "-q:v", "4",
        "-f", "image2pipe", "pipe:1"], { signal }));
    const frames = [];
    // FFmpeg produces a simple MJPEG stream with byte-stuffed entropy and no embedded thumbnails.
    for (let start = 0; start < stdout.length;) {
      const end = stdout.indexOf(jpegEnd, start);
      assert(end >= start, "Incomplete MJPEG frame");
      frames.push(stdout.subarray(start, end + 2));
      start = end + 2;
    }
    return frames;
  } finally { await graph.cleanup(); }
}

const testing = !args.plan && !args["reference-only"];
const native = testing ? await import("../dist/nativeFrames.js") : null;
if (testing) assert(native.nativeFrameBinary(), "Set SCARLET_NATIVE_FRAMES to the absolute helper path");
const scratch = await mkdtemp(join(tmpdir(), "scarlet-frame-bench-"));
const trials = [];
const round = n => Math.round(n * 1000) / 1000;
async function run(o, pass, nativeFirst) {
  const trial = { ...o, pass, nativeFirst };
  const params = { mediaRoot, start: o.start, count: o.count, width: o.width, height: o.height, format: "jpeg" };
  const frames = {};
  for (const method of !testing ? ["ffmpeg"] : nativeFirst ? ["native", "ffmpeg"] : ["ffmpeg", "native"]) {
    const signal = AbortSignal.timeout(60_000);
    const start = performance.now();
    try {
      if (method === "ffmpeg") frames.ffmpeg = await reference(o, signal);
      else {
        frames.native = [];
        for await (const jpeg of native.renderNativeFrames(project, timeline, { ...params, signal })) frames.native.push(jpeg);
      }
      trial[method + "Ms"] = round(performance.now() - start);
      assert.equal(frames[method].length, o.count, "Wrong frame count");
      for (const frame of frames[method]) verifyJpeg(frame, o.width, o.height);
    } catch (error) {
      trial[method + "Ms"] ??= round(performance.now() - start);
      trial[method + "Error"] = String(error);
      if (method === "native" && error instanceof native.UnsupportedPicture) trial.unsupported = true;
    }
  }
  if (!trial.ffmpegError && !trial.nativeError) {
    try {
      trial.metrics = await compareJpegs(scratch, frames.ffmpeg, frames.native ?? frames.ffmpeg, AbortSignal.timeout(60_000));
    } catch (error) { trial.metricError = String(error); }
  }
  return trial;
}

const sum = (rows, key) => rows.reduce((total, row) => total + row[key], 0);
function summarize(rows) {
  const paired = rows.filter(t => t.metrics && testing);
  const quality = paired.flatMap(t => t.metrics);
  const compared = sum(paired, "count");
  const timing = key => ({ ms: stats(paired.map(t => t[key])),
    fps: compared ? round(1000 * compared / sum(paired, key)) : null });
  return {
    requests: rows.length, requestedFrames: sum(rows, "count"), pairedRequests: paired.length, pairedFrames: compared,
    unsupported: rows.filter(t => t.unsupported).length,
    nativeErrors: rows.filter(t => t.nativeError && !t.unsupported).length,
    ffmpegErrors: rows.filter(t => t.ffmpegError).length, metricErrors: rows.filter(t => t.metricError).length,
    ffmpeg: timing("ffmpegMs"), native: timing("nativeMs"),
    speedup: compared ? round(sum(paired, "ffmpegMs") / sum(paired, "nativeMs")) : null,
    psnr: qualityStats(quality, "psnr"), ssim: qualityStats(quality, "ssim"),
    temporalChecks: quality.filter(f => f.temporal).length,
    possibleFrameOffsets: quality.filter(f => f.temporal?.offset).length,
  };
}
function report() {
  const groups = {};
  for (const t of trials) {
    const group = [t.width + "x" + t.height, t.count === 1 ? "seek" : "sequence", t.pass ? "repeat" : "first"].join("/");
    (groups[group] ??= []).push(t);
  }
  return {
    mode: args.plan ? "plan" : testing ? "comparison" : "reference-only",
    platform: process.platform, arch: process.arch, config, sizes, settings: { width, height, fps },
    footage: { videoTracks: tracks.length, clips: layers.length, transparentClips: graphics.length },
    targetsPerSize: cases.length, alphaTargets: cases.filter(c => c.alpha).length, hevcTargets: cases.filter(c => c.hevc).length,
    method: "Originals only, no Scarlet preview files or proxy cache. First is a fresh target, repeat is immediate; OS file caches are uncontrolled. The first supported request per size includes helper startup. Order alternates in each pair. Speedup and metrics cover completed pairs only. Sequences use one decode per renderer and report end-to-end throughput. JPEG metrics are full-range YUV444. Temporal alerts compare adjacent frames in a burst.",
    totals: summarize(trials), groups: Object.fromEntries(Object.entries(groups).map(([k, rows]) => [k, summarize(rows)])),
  };
}
try {
  // A separate private result file is the only lasting output. Never overwrite a previous run.
  const out = await privateOutput(data, args.out);
  const version = await ffmpegVersion();
  if (!args.plan) {
    for (const [s, size] of sizes.entries()) {
      await native?.closeNativeFrames();
      const scale = size / longest;
      for (const [i, target] of cases.entries()) {
        if (config.cold) native?.closeNativeFrames();
        const o = { ...target, size, width: even(width * scale), height: even(height * scale), start: target.frame / fps };
        for (let pass = 0; pass <= config.repeats; pass++) {
          const t = await run(o, pass, (s + i + pass) % 2 === 0);
          trials.push(t);
          const status = t.ffmpegError ? "reference error" : t.unsupported ? "fallback" : t.nativeError ? "native error"
            : t.metricError ? "metric error" : testing ? t.nativeMs + " ms native" : "reference only";
          console.error(size, i + 1 + "/" + cases.length, target.kind, pass ? "repeat" : "first", t.ffmpegMs + " ms FFmpeg,", status);
        }
      }
    }
  }
  const summary = { ffmpegVersion: version, ...report() };
  await writeFile(out, JSON.stringify({ summary, project: project.id, version: timeline.version, cases, trials }, null, 2) + "\n",
    { flag: "wx", mode: 0o600 });
  console.log(JSON.stringify(summary, null, 2));
  console.error("Private trial data", out);
  const totals = summary.totals;
  if (totals.ffmpegErrors || totals.metricErrors || totals.nativeErrors || testing && !totals.pairedRequests) process.exitCode = 1;
} finally {
  await native?.closeNativeFrames();
  await rm(scratch, { recursive: true, force: true });
}
