// From a built @scarlet/render checkout on an x64 Windows PC:
// node packages/render/bench/native-windows.mjs [--data DIR] [--project ID] [--version ID] [--quick]
// --whole [--concurrency N] [--pairs 1|2] [--native-first] compares complete exports in alternating order.
// --worker EXE overrides the local Windows build. --sidecars DIR pins FFmpeg and FFprobe.
// --out DIR selects an existing local parent for a new private report directory.
// --smoke-only exercises the synthetic H.264/HEVC gate without opening a project.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir, totalmem } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const windows = path.join(import.meta.dirname, "../native/windows");

function local(file, paths = path) {
  const location = paths.resolve(file);
  assert(paths.sep !== "\\" || /^[A-Za-z]:\\/.test(location), "Use a local Windows drive");
  return location;
}

export function benchmarkEnv(args, defaults, env = process.env, paths = path) {
  const tools = args.sidecars && local(args.sidecars, paths);
  // Windows environment names are case-insensitive, including inherited overrides.
  const inherited = Object.entries(env).filter(([key]) => !/^SCARLET_(NATIVE_FRAMES|FFMPEG|FFPROBE)$/i.test(key));
  return {
    ...Object.fromEntries(inherited),
    SCARLET_NATIVE_FRAMES: local(args.worker ?? env.SCARLET_NATIVE_FRAMES ?? paths.join(windows, "dist", "scarlet-frames.exe"), paths),
    SCARLET_FFMPEG: tools ? paths.join(tools, "ffmpeg.exe") : defaults.resolveFfmpeg(),
    SCARLET_FFPROBE: tools ? paths.join(tools, "ffprobe.exe") : defaults.resolveFfprobe(),
  };
}

export function windowsSchedule(args) {
  if (args.whole) {
    assert(!args.quick && !args["smoke-only"], "Use --whole without --quick or --smoke-only");
    // Match the desktop's normal job count and the native movie pool on this PC.
    const n = args.concurrency === undefined
      ? Math.max(2, Math.min(8, Math.floor(availableParallelism() / 4), Math.floor(totalmem() / (4 * 1024 ** 3))))
      : Number(args.concurrency);
    assert(Number.isInteger(n) && n >= 1 && n <= 16, "Use --concurrency from 1 to 16");
    const pairs = String(args.pairs ?? 2);
    assert(pairs === "1" || pairs === "2", "Use --pairs 1 or 2");
    const options = ["--whole", "--concurrency", String(n), "--automatic", "--pairs", pairs];
    if (args["native-first"]) options.push("--native-first");
    return [{ stage: "movies", options }];
  }
  assert(args.concurrency === undefined && !args.automatic && args.pairs === undefined && !args["native-first"],
    "Use --concurrency, --automatic, --pairs or --native-first with --whole");
  if (args["smoke-only"]) return [];
  return [
    { stage: "frames", options: args.quick ? ["--quick"] : [] },
    // A graphics-only quick trial can intentionally route every frame to FFmpeg on Windows.
    // Short delivery samples also compare both results to the edit before
    // final compression. The lossless reference is outside the timed runs.
    { stage: "movies", options: args.quick ? ["--quick", "--targets", "plain"] : ["--pairs", "2", "--frames", "36", "--source-quality"] },
  ];
}

// Read actual stream metadata once per visible recording. MIME hints can be
// missing or stale for linked media. Only MOV/MP4 sources use the Windows decoder.
async function readCodec(asset, saved, env) {
  const { resolveMediaFileAsync } = await import("../dist/assetPath.js");
  const { LOCAL_MEDIA_INPUT } = await import("../dist/exec.js");
  const file = await resolveMediaFileAsync(saved.mediaRoot, asset);
  assert(file, "A visible recording is unavailable");
  const codec = execFileSync(env.SCARLET_FFPROBE, ["-v", "error", "-select_streams", "v:0",
    "-show_entries", "stream=codec_name", "-of", "default=nw=1:nk=1", ...LOCAL_MEDIA_INPUT, "-i", local(file)],
    { env, encoding: "utf8", windowsHide: true, timeout: 30_000 }).trim();
  assert(codec && codec !== "unknown", "Could not identify a visible recording’s video codec");
  return codec;
}

async function needsHevc(saved, env, probe) {
  const checked = new Set();
  for (const { asset, from, to } of saved.layers) {
    if (!asset || to <= from || to <= 0 || from >= saved.total || checked.has(asset) ||
        !/\.(mp4|mov|m4v)$/i.test(asset.path)) continue;
    checked.add(asset);
    if (await probe(asset, saved, env) === "hevc") return true;
  }
  return false;
}

const uhd = ({ width, height }) => Math.max(width, height) >= 3840 && Math.min(width, height) >= 2160;
const seconds = ms => Number.isFinite(ms) ? (ms / 1000).toFixed(2) + "s" : "unavailable";

// Keep the conclusion separate from the raw measurements, including failed
// comparisons. The two orders expose warm-file bias without claiming significance.
export function wholeSummary(report, args, failed = false, direct = {}) {
  const { summary, trials } = report;
  const lines = [], invalid = [], cautions = [], encoders = new Set();
  const count = Number(args.pairs ?? 2);
  if (failed) invalid.push("benchmark process failed");
  if (trials.length !== count) invalid.push("missing or unexpected pair");
  let reference = 0, candidate = 0, measured = 0, wins = 0, slower = 0, partial = false;
  const required = ["dimensions", "frameCounts", "ordered", "videoTimes", "colorMetadata", "audioTimes", "audioSamples", "isolated"];
  for (const [i, trial] of trials.entries()) {
    const label = "Pair " + (i + 1), a = trial.ffmpeg, b = trial.native, n = trial.expectedFrames;
    const scores = summary.trials?.[i];
    const checks = required.filter(key => trial.checks?.[key] !== true);
    if (checks.length) invalid.push(label + " failed " + checks.join(", "));
    if (trial.error) invalid.push(label + " could not finish (see movies.json)");
    if (trial.nativeFirst !== ((i + (args["native-first"] ? 1 : 0)) % 2 === 1)) invalid.push(label + " wrong order");
    if (trial.kind !== "whole" || trial.mode !== "delivery" || !uhd(trial) || !(n > 0) ||
        trial.metrics?.length !== n || n !== trials[0].expectedFrames) invalid.push(label + " incomplete 4K export or scores");
    const active = b?.nativeFrames;
    const hasCounts = Number.isInteger(active) && active >= 0 && active <= n && n > 0;
    if (!hasCounts || active === 0) invalid.push(label + " has no confirmed native coverage");
    if (active < n) partial = true;
    const fallback = hasCounts ? ((n - active) * 100 / n).toFixed(2) + "% (" + (n - active) + "/" + n + ")" : "unknown";
    const timed = [a?.ms, b?.ms].every(ms => Number.isFinite(ms) && ms > 0);
    if (timed) {
      reference += a.ms;
      candidate += b.ms;
      measured++;
      if (b.ms < a.ms) wins++;
      if (b.ms > a.ms) slower++;
    } else invalid.push(label + " missing timings");
    for (const arm of [a, b]) encoders.add(arm?.encoder);
    const warnings = (a?.warnings?.length ?? 0) + (b?.warnings?.length ?? 0);
    if (warnings) cautions.push(label + " has " + warnings + " render warning(s) in movies.json");
    const alerts = scores?.possibleFrameOffsets;
    const psnr = scores?.psnr?.all?.p5, ssim = scores?.ssim?.all?.p5;
    if (!Number.isInteger(alerts) || psnr == null || ssim == null) invalid.push(label + " missing quality diagnostics");
    else if (alerts) cautions.push(label + " has possible frame offsets");
    lines.push(label + " (" + (trial.nativeFirst ? "native" : "FFmpeg") + " first)  FFmpeg " + seconds(a?.ms) +
      " / native " + seconds(b?.ms) + "   Fallback " + fallback,
      "  Encoders " + (a?.encoder ?? "?") + " / " + (b?.encoder ?? "?") +
      "   Timing alerts " + (alerts ?? "?") + "   Warnings " + (a?.warnings?.length ?? 0) + " / " + (b?.warnings?.length ?? 0),
      "  Lowest 5% boundary   PSNR " + (psnr ?? "?") + " dB   SSIM " + (ssim ?? "?"));
  }
  const sameEncoder = encoders.size === 1 && !!trials[0]?.ffmpeg?.encoder;
  if (!sameEncoder) cautions.push("encoder mismatch or unknown encoder");
  if (count === 1) cautions.push("only one order tested");
  else if (measured === count && wins !== count && slower !== count) cautions.push("timings disagree or tie");
  const mean = measured === count && trials.length === count
    ? "Mean export time   FFmpeg " + seconds(reference / count) + " / native " + seconds(candidate / count) +
      "   Time " + (reference >= candidate ? "saved " : "added ") + seconds(Math.abs(reference - candidate) / count) +
      " (" + (100 * Math.abs(reference - candidate) / reference).toFixed(2) + "%)"
    : "Mean export time unavailable";
  const verdict = invalid.length || cautions.length ? "Speed comparison inconclusive."
    : wins === count ? "Native finished faster in both orders." : "FFmpeg finished faster in both orders.";
  return { valid: !invalid.length, text: [
    verdict + (partial ? " Partial native coverage. Timings include FFmpeg fallback." : ""),
    mean, "Encoder parity " + (sameEncoder ? "yes" : "unconfirmed"),
    ...Object.entries(direct).map(([codec, copy]) => codec + " synthetic NV12 check   " +
      (copy ? "unchanged samples preserved" : "verified compositing path used")), ...lines,
    ...invalid.map(reason => "Invalid — " + reason), ...cautions.map(reason => "Review — " + reason),
    "Image scores measure similarity to FFmpeg. Higher is closer. Review the low scores before judging quality.",
  ].join("\r\n") + "\r\n" };
}

export async function benchmark(args, env, { run = spawnSync, fixture, probe = readCodec, log = console.error } = {}) {
  function child(name, argv) {
    const stdio = argv.includes("--status") ? ["ignore", "pipe", "inherit"] : "inherit";
    const result = run(process.execPath, [name, ...argv], { env, stdio, windowsHide: true, shell: false });
    if (result.error) throw result.error;
    if (result.status !== 0) {
      throw Object.assign(new Error(path.basename(name) + " failed (" + (result.signal ?? result.status) + ")"),
        { exitCode: result.status ?? 1 });
    }
    return result.stdout;
  }

  const schedule = windowsSchedule(args);
  const smoke = flags => child(path.join(windows, "smoke.mjs"),
    ["--worker", env.SCARLET_NATIVE_FRAMES, "--ffmpeg", env.SCARLET_FFMPEG, ...flags]);
  if (!schedule.length) { smoke([]); return; }
  const direct = JSON.parse(smoke(["--h264-only", "--status"]));
  assert(typeof direct.H264 === "boolean", "Missing H.264 smoke result");

  const data = args.data ?? [env.APPDATA, env.LOCALAPPDATA].filter(Boolean)
    .map(dir => path.join(dir, "com.forwardfuture.scarlet", "data"))
    .find(dir => existsSync(path.join(dir, "scarlet.db")));
  assert(data, "Supply --data with the local Scarlet data directory");
  const load = fixture ?? (await import("./native-fixture.mjs")).readFixture;
  const saved = await load({ data: local(data), project: args.project, version: args.version });
  assert(uhd(saved) && saved.layers.some(({ asset, from, to }) => asset?.kind === "video" && to > from && uhd(asset)),
    "Select a 4K edit with a 4K recording using --project");
  if (await needsHevc(saved, env, probe)) {
    direct.HEVC = JSON.parse(smoke(["--hevc-only", "--status"])).HEVC;
    assert(typeof direct.HEVC === "boolean", "Missing HEVC smoke result");
  }
  const project = saved.project.id, version = saved.timeline.version;
  assert(project && version, "Missing saved project or version");

  const parent = local(realpathSync(local(args.out ?? tmpdir())));
  const rel = path.relative(realpathSync(saved.data), parent);
  assert(rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel), "Save reports outside the library");
  const dir = mkdtempSync(path.join(parent, "scarlet-windows-"));
  log("Private benchmark reports", dir);
  const shared = ["--data", saved.data, "--project", project, "--version", version];
  for (const { stage, options } of schedule) {
    const out = path.join(dir, stage + ".json");
    let failure;
    try { child(path.join(import.meta.dirname, "native-" + stage + ".mjs"), [...shared, "--out", out, ...options]); }
    catch (error) {
      if (!args.whole || !existsSync(out)) throw error;
      failure = error; // The movie runner writes diagnostics even on failed checks.
    }
    const report = JSON.parse(readFileSync(out, "utf8"));
    assert(report.project === project && report.version === version && report.summary?.mode === "comparison" &&
      report.summary.platform === "win32" && report.trials?.length > 0, "Invalid or mismatched " + stage + " report");
    if (args.whole) {
      const summary = wholeSummary(report, args, !!failure, direct);
      writeFileSync(path.join(dir, "comparison.txt"), summary.text, { flag: "wx", mode: 0o600 });
      log(summary.text.trimEnd());
      if (failure) throw failure;
      assert(summary.valid, "Incomplete whole-project comparison. See comparison.txt");
    }
  }
  return dir;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    assert(process.platform === "win32" && process.arch === "x64", "Run this benchmark on a Windows PC with x64 Node");
    const str = { type: "string" }, flag = { type: "boolean" };
    const { values } = parseArgs({ options: { worker: str, sidecars: str, data: str, project: str,
      version: str, out: str, quick: flag, whole: flag, concurrency: str, automatic: flag,
      pairs: str, "native-first": flag, "smoke-only": flag } });
    const defaults = values.sidecars ? undefined : await import("../dist/exec.js");
    await benchmark(values, benchmarkEnv(values, defaults));
  } catch (error) {
    console.error(error.message);
    process.exitCode = error.exitCode ?? 1;
  }
}
