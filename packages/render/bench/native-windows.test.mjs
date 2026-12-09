import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, win32 } from "node:path";
import { test } from "vitest";
import { benchmark, benchmarkEnv, wholeSummary, windowsSchedule } from "./native-windows.mjs";

const paths = { worker: "C:\\Scarlet 试 & test\\scarlet-frames.exe", sidecars: "D:\\Media tools (local)" };
const env = benchmarkEnv(paths, undefined, { Path: "original", scarlet_ffmpeg: "old", SCARLET_NATIVE_FRAMES: "old" }, win32);
const ok = { status: 0 };
const arg = (args, flag) => args[args.indexOf(flag) + 1];

test("Windows overrides preserve spaces and non-ASCII, without duplicate environment variables", () => {
  assert.deepEqual(env, { Path: "original", SCARLET_NATIVE_FRAMES: paths.worker,
    SCARLET_FFMPEG: paths.sidecars + "\\ffmpeg.exe", SCARLET_FFPROBE: paths.sidecars + "\\ffprobe.exe" });
  assert.throws(() => benchmarkEnv({ ...paths, sidecars: "\\\\server\\share" }, undefined, env, win32), /local Windows/);
  assert.equal(benchmarkEnv({}, { resolveFfmpeg: () => "ffmpeg", resolveFfprobe: () => "ffprobe" }, env, win32)
    .SCARLET_NATIVE_FRAMES, paths.worker);
});

test("the synthetic gate can run alone and a failed gate never opens a project", async () => {
  const fixture = () => assert.fail("library accessed");
  const run = (exe, args, opts) => {
    assert.equal(exe, process.execPath);
    assert.equal(basename(args[0]), "smoke.mjs");
    assert.deepEqual(args.slice(1), ["--worker", paths.worker, "--ffmpeg", env.SCARLET_FFMPEG]);
    assert.deepEqual(opts, { env, stdio: "inherit", windowsHide: true, shell: false });
    return ok;
  };
  await benchmark({ "smoke-only": true }, env, { fixture, run });
  await assert.rejects(benchmark({}, env, { fixture, run: () => ({ status: 9 }) }), { exitCode: 9 });
  await assert.rejects(benchmark({}, env, { fixture, run: () => ({ status: null, signal: "SIGTERM" }) }), /SIGTERM/);
  await assert.rejects(benchmark({}, env, { fixture, run: () => ({ error: new Error("spawn failed") }) }), /spawn failed/);
});

function setup(t) {
  const out = mkdtempSync(join(tmpdir(), "scarlet windows test-"));
  t.onTestFinished(() => rmSync(out, { recursive: true, force: true }));
  const data = join(out, "Library & content");
  mkdirSync(data);
  const settings = { width: 3840, height: 2160 };
  const saved = { data, total: 450, ...settings, project: { id: "p1" }, timeline: { version: "v1" },
    layers: [{ asset: { ...settings, kind: "video", path: "recording.mp4" }, from: 0, to: 15 }] };
  const whole = { ...settings, kind: "whole", mode: "delivery", expectedFrames: 450, metrics: Array(450).fill({}),
    checks: { dimensions: true, frameCounts: true, ordered: true, videoTimes: true, colorMetadata: true,
      audioTimes: true, audioSamples: true, isolated: true },
    ffmpeg: { ms: 10000, nativeFrames: 0, encoder: "h264_nvenc", warnings: [] },
    native: { ms: 7000, nativeFrames: 450, encoder: "h264_nvenc", warnings: [] } };
  const scores = { psnr: { all: { p5: 39.3 } }, ssim: { all: { p5: .986 } }, possibleFrameOffsets: 0 };
  const movie = (pairs = 2, nativeFirst = false) => {
    const trials = Array.from({ length: pairs }, (_, i) => ({
      ...structuredClone(whole), nativeFirst: i % 2 === 0 ? nativeFirst : !nativeFirst,
    }));
    return { summary: { platform: "win32", mode: "comparison", trials: trials.map(() => structuredClone(scores)) },
      project: "p1", version: "v1", trials };
  };
  const commands = [];
  const hooks = {
    log: () => {},
    probe: () => "h264",
    fixture: async args => { assert.equal(args.data, data); return saved; },
    run: (_exe, args, opts) => {
      commands.push(args);
      assert.equal(opts.env, env);
      if (args.includes("--status")) {
        assert.deepEqual(opts.stdio, ["ignore", "pipe", "inherit"]);
        return { status: 0, stdout: Buffer.from(JSON.stringify(args.includes("--hevc-only") ? { HEVC: false } : { H264: true })) };
      }
      if (args.includes("--out")) writeFileSync(arg(args, "--out"), JSON.stringify(
        args.includes("--whole") ? movie(Number(arg(args, "--pairs")), args.includes("--native-first")) : movie(1)), { flag: "wx" });
      return ok;
    },
  };
  return { options: { data, out }, commands, saved, hooks, whole, movie };
}

test("both comparisons pin the same saved version, alternate movie order and leave prior runs intact", async t => {
  const { options, hooks, commands } = setup(t);
  const first = await benchmark(options, env, hooks);
  assert.deepEqual(commands.map(c => basename(c[0])), ["smoke.mjs", "native-frames.mjs", "native-movies.mjs"]);
  for (const args of commands.slice(1)) {
    assert.equal(arg(args, "--data"), options.data);
    assert.equal(arg(args, "--project"), "p1");
    assert.equal(arg(args, "--version"), "v1");
  }
  assert.equal(arg(commands[2], "--pairs"), "2");
  assert.equal(arg(commands[2], "--frames"), "36");
  assert(commands[2].includes("--source-quality"));
  const second = await benchmark({ ...options, quick: true }, env, hooks);
  assert.notEqual(first, second);
  assert.deepEqual(readdirSync(first).sort(), ["frames.json", "movies.json"]);
  assert(commands[4].includes("--quick") && commands[5].includes("--quick"));
  assert.equal(arg(commands[5], "--targets"), "plain");
});

test("whole compares both orders after the AVC gate and saves the local comparison", async t => {
  const { options, hooks, commands, whole } = setup(t);
  const args = { ...options, whole: true, concurrency: "4", automatic: true };
  const dir = await benchmark(args, env, hooks);
  assert.deepEqual(commands.map(c => basename(c[0])), ["smoke.mjs", "native-movies.mjs"]);
  assert(commands[0].includes("--h264-only"));
  assert.deepEqual(commands[1].slice(1), ["--data", options.data, "--project", "p1", "--version", "v1",
    "--out", join(dir, "movies.json"), "--whole", "--concurrency", "4", "--automatic", "--pairs", "2"]);
  assert.deepEqual(readdirSync(dir).sort(), ["comparison.txt", "movies.json"]);
  const text = readFileSync(join(dir, "comparison.txt"), "utf8");
  for (const expected of ["Native finished faster in both orders", "Time saved 3.00s (30.00%)", "Encoder parity yes",
    "Pair 1 (FFmpeg first)", "Pair 2 (native first)", "PSNR 39.3 dB", "SSIM 0.986", "unchanged samples preserved"]) {
    assert(text.includes(expected), text);
  }
  whole.metrics.pop();
  await assert.rejects(benchmark(args, env, hooks), /Incomplete whole-project/);
  assert.equal(JSON.parse(readFileSync(join(dir, "movies.json"))).trials[0].metrics.length, 450);
});

test("a single native-first pair is provisional and HEVC is checked once for visible recordings", async t => {
  const { options, hooks, commands, saved } = setup(t);
  const hevc = { kind: "video", path: "other.MOV" };
  saved.layers.push(saved.layers[0], { from: 1, to: 1, asset: hevc }, { from: 3, to: 4, asset: hevc });
  const checked = [];
  const probe = asset => { checked.push(asset.path); return asset === hevc ? "hevc" : "h264"; };
  const args = { ...options, whole: true, pairs: "1", "native-first": true };
  const dir = await benchmark(args, env, { ...hooks, probe });
  assert.deepEqual(checked, ["recording.mp4", "other.MOV"]);
  assert.deepEqual(commands.map(c => basename(c[0])), ["smoke.mjs", "smoke.mjs", "native-movies.mjs"]);
  assert(commands[1].includes("--hevc-only") && commands[2].includes("--native-first"));
  assert.equal(arg(commands[2], "--pairs"), "1");
  const text = readFileSync(join(dir, "comparison.txt"), "utf8");
  assert.match(text, /inconclusive/);
  assert.match(text, /only one order/);
  assert.match(text, /HEVC synthetic NV12 check +verified compositing/);
  assert.match(text, /Pair 1 \(native first\)/);
  const stop = (_exe, argv, opts) => argv.includes("--hevc-only") ? { status: 5 } : hooks.run(_exe, argv, opts);
  await assert.rejects(benchmark(args, env, { ...hooks, probe, run: stop }), { exitCode: 5 });
  assert.equal(commands.filter(c => c.includes("--whole")).length, 1);
});

test("summary compares means, flags partial coverage, mismatched encoders, warning details and suspect timing", t => {
  const { movie } = setup(t);
  const report = movie();
  report.trials[1].native.nativeFrames = 225;
  report.trials[1].native.ms = 11000;
  const mixed = wholeSummary(report, {});
  assert(mixed.valid);
  for (const expected of ["inconclusive", "timings disagree", "Time saved 1.00s (10.00%)",
    "Partial native coverage", "Fallback 50.00% (225/450)"]) assert(mixed.text.includes(expected), mixed.text);
  report.trials[1].native.ms = 6000;
  report.trials[1].native.encoder = "libx264";
  report.trials[1].ffmpeg.warnings = ["private project path"];
  report.summary.trials[1].possibleFrameOffsets = 2;
  const { text } = wholeSummary(report, {});
  for (const expected of ["inconclusive", "encoder mismatch", "Timing alerts 2", "1 render warning"]) assert(text.includes(expected), text);
  assert(!text.includes("private project path"));
  report.trials[0].nativeFirst = true;
  report.trials[0].native.nativeFrames = 0;
  const broken = wholeSummary(report, {});
  assert(!broken.valid && broken.text.includes("wrong order") && broken.text.includes("no confirmed native coverage"));
});

test("failed whole-project checks preserve the diagnostics and original child status", async t => {
  const { options, hooks, commands, whole } = setup(t);
  whole.checks.audioTimes = false;
  const run = (...input) => {
    const result = hooks.run(...input);
    return input[1].includes("--whole") ? { status: 7 } : result;
  };
  await assert.rejects(benchmark({ ...options, whole: true }, env, { ...hooks, run }), { exitCode: 7 });
  const file = arg(commands[1], "--out");
  assert.match(readFileSync(join(file, "..", "comparison.txt"), "utf8"), /Invalid .*failed audioTimes/);
  assert.equal(JSON.parse(readFileSync(file)).trials.length, 2);
});

test("whole uses the desktop job range by default and validates options before running the gate", async () => {
  const [{ options }] = windowsSchedule({ whole: true });
  const n = Number(arg(options, "--concurrency"));
  assert(Number.isInteger(n) && n >= 2 && n <= 8 && options.includes("--automatic"));
  for (const n of ["1", "16"]) {
    assert.equal(arg(windowsSchedule({ whole: true, concurrency: n })[0].options, "--concurrency"), n);
  }
  const run = () => assert.fail("ran synthetic gate");
  for (const args of [{ whole: true, quick: true }, { whole: true, "smoke-only": true },
    { concurrency: "3" }, { automatic: true }, { pairs: "1" }, { "native-first": true },
    { whole: true, pairs: "0" }, { whole: true, pairs: "3" }, ...["0", "17", "1.5", "x"].map(concurrency => ({ whole: true, concurrency }))]) {
    await assert.rejects(benchmark(args, env, { run }), /Use --(whole|concurrency|pairs)/);
  }
});

test("a failed movie leaves both private reports and propagates its exit code", async t => {
  const { options, hooks, commands } = setup(t);
  const run = (...input) => { const result = hooks.run(...input); return commands.length === 3 ? { status: 7 } : result; };
  await assert.rejects(benchmark(options, env, { ...hooks, run }), { exitCode: 7 });
  for (const args of commands.slice(1)) assert(JSON.parse(readFileSync(arg(args, "--out"))).trials.length);
});

test("reject missing and mismatched reports, HD fixtures and library output", async t => {
  const { options, hooks, saved } = setup(t);
  await assert.rejects(benchmark(options, env, { ...hooks, run: (...a) => a[1].includes("--out") ? ok : hooks.run(...a) }), { code: "ENOENT" });
  saved.timeline.version = "v2";
  await assert.rejects(benchmark(options, env, hooks), /mismatched/);
  await assert.rejects(benchmark({ ...options, out: options.data }, env, hooks), /outside the library/);
  assert.deepEqual(readdirSync(options.data), []);
  saved.layers[0].asset.width = 1920;
  await assert.rejects(benchmark(options, env, hooks), /4K edit/);
});
