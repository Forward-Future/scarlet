// Build @scarlet/render first. Run with --out <private folder> [--worker <built x64 exe>].
// Only these entry points, their bundled dependencies and the named files below leave the checkout.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire, isBuiltin } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { createProject, emptyTimeline, makeMediaClip } from "@scarlet/timeline";
import { windowsSchedule } from "./native-windows.mjs";

const { values } = parseArgs({ options: { out: { type: "string" }, worker: { type: "string" } } });
assert(values.out, "Choose a private destination with --out");
const dest = resolve(values.out);
const root = resolve(import.meta.dirname, "../../..");
const { build } = createRequire(join(root, "apps/server/package.json"))("esbuild");
const worker = "native/windows/dist/scarlet-frames.exe";
const binary = readFileSync(values.worker ?? join(root, "packages/render", worker));
assert(binary.toString("ascii", 0, 2) === "MZ" && binary.readUInt16LE(binary.readUInt32LE(60) + 4) === 0x8664,
  "Expected a Windows x64 worker");

const launcher = String.raw`@echo off
setlocal
set "SCARLET_NATIVE_FRAMES=%~dp0native\windows\dist\scarlet-frames.exe"
for %%D in ("%LOCALAPPDATA%\Scarlet" "%LOCALAPPDATA%\Programs\Scarlet" "%ProgramFiles%\Scarlet") do (
  if not defined SCARLET_BIN_DIR if exist "%%~D\ffmpeg.exe" if exist "%%~D\ffprobe.exe" set "SCARLET_BIN_DIR=%%~D"
)
node.exe "%~dp0bench\native-windows.mjs" %*
exit /b %errorlevel%
`;
const instructions = String.raw`Scarlet 4K benchmark for Windows

Keep this folder together on a local drive. Open PowerShell here.
Use an x64 Windows PC with Node.js 24 or newer, a Direct3D 11 GPU, H.264
decoding and Scarlet's existing FFmpeg and FFprobe tools. Runs on a saved
edit check HEVC only when its visible recordings use it.
No checkout, package manager, installers or network access are needed.

To check the GPU and both codecs with generated pictures only, run
  .\Run-ScarletBenchmark.cmd --smoke-only

For a short trial on the most recently edited project, run
  .\Run-ScarletBenchmark.cmd --quick

To sample seeks, short sequences, playback and exports on one 4K edit, run
  .\Run-ScarletBenchmark.cmd

For each short 4K sample the runner also scores both exports against a
lossless, 36-frame version of the same edit. Look for losslessComparison
in movies.json. FFmpeg makes the reference, which favors its interpolation.

To compare complete 4K exports in both orders and score every frame, run
  .\Run-ScarletBenchmark.cmd --whole

The whole-project run makes four exports, starting with FFmpeg for the first
pair and native for the second. Add --native-first to reverse these orders.
For a shorter preliminary comparison, add --pairs 1 for just two exports.
The result includes picture similarity to FFmpeg, timing and decoded audio.
It selects the worker count from the PC’s CPU and memory. To set it yourself,
add --concurrency 4 (choose 1 to 16). Allow time and free space for both
exports and temporary comparison files. This mode skips the sample suites.

Add --project ID to select a different project and --version ID for a saved edit.
Use --data "D:\Scarlet\data" for a custom library or --sidecars "C:\Tools"
for a folder containing ffmpeg.exe and ffprobe.exe.

Each run starts with the synthetic checks. The project is read only.
The console prints a fresh local folder. For a whole edit, read comparison.txt
first. It shows time saved per export, both timings, encoder and fallback
details, timing alerts, warnings and the fifth percentile of frame scores.
Higher PSNR and SSIM mean closer agreement with FFmpeg. Check movies.json
for individual frames and warning details. Sampled runs also save frames.json.
An inconclusive result needs review. A partial result includes FFmpeg fallback.
The synthetic NV12 result describes the test clips only.
Add --out "D:\Results" to put it under an existing folder outside your library.
Keep these reports private. They can contain project IDs and local paths.
Compare speed alongside image quality, audio checks and fallback counts.
`;

const files = new Map([[worker, binary], ["Run-ScarletBenchmark.cmd", launcher.replaceAll("\n", "\r\n")],
  ["README.txt", instructions.replaceAll("\n", "\r\n")]]);
const notices = ["LICENSE", "apps/server/node_modules/esbuild/LICENSE.md", "packages/timeline/node_modules/zod/LICENSE",
  "packages/timeline/node_modules/color-name/LICENSE", "apps/desktop/scripts/runtime-notice-sources/rnnoise-models.txt"];
files.set("NOTICES.txt", notices.map(name => name + "\n" + readFileSync(join(root, name), "utf8")).join("\n"));

const built = await build({
  absWorkingDir: root, platform: "node", target: "node24", format: "esm", bundle: true, minify: true,
  entryPoints: ["bench/native-windows", "bench/native-frames", "bench/native-movies", "native/windows/smoke"]
    .map(p => "packages/render/" + p + ".mjs"),
  outbase: "packages/render", outdir: dest, outExtension: { ".js": ".mjs" }, write: false, metafile: true,
});
for (const output of Object.values(built.metafile.outputs))
  assert(output.imports.every(dep => isBuiltin(dep.path)), "The kit has an unbundled runtime dependency");
for (const output of built.outputFiles) {
  assert(!output.text.includes(root), "The build contains a private checkout path");
  files.set(relative(dest, output.path).split(sep).join("/"), output.contents);
}

// Prove the staged scripts can load, query and schedule jobs outside the checkout.
// This fixture deliberately contains no footage. --plan must never render it.
function checkPlans(stage) {
  const scratch = mkdtempSync(join(tmpdir(), "scarlet-kit-check-"));
  try {
    const data = join(scratch, "library");
    mkdirSync(data);
    const p = createProject("Fixture", { width: 3840, height: 2160, fps: 30 });
    const t = emptyTimeline(p.id);
    t.tracks[0].clips = [makeMediaClip("camera", 0, 4, 0), makeMediaClip("camera", 6, 10, 4)];
    const db = new DatabaseSync(join(data, "scarlet.db"));
    try {
      db.exec("CREATE TABLE projects(id,settings,head,updated_at,deleted_at);" +
        "CREATE TABLE timeline_versions(project_id,version,json); CREATE TABLE media(project_id,id,json)");
      db.prepare("INSERT INTO projects VALUES(?,?,?,0,NULL)").run(p.id, JSON.stringify(p.settings), t.version);
      db.prepare("INSERT INTO timeline_versions VALUES(?,?,?)").run(p.id, t.version, JSON.stringify(t));
      db.prepare("INSERT INTO media VALUES(?,?,?)").run(p.id, "camera", JSON.stringify({
        id: "camera", kind: "video", name: "Camera", path: "camera.mp4", hasAudio: true, hasAlpha: false,
        width: 3840, height: 2160, fps: 30, duration: 10,
      }));
    } finally { db.close(); }
    const plans = [...windowsSchedule({}), ...windowsSchedule({ whole: true, concurrency: "4" }),
      ...windowsSchedule({ whole: true, concurrency: "4", pairs: "1", "native-first": true })];
    for (const { stage: name, options } of plans) {
      const whole = options.includes("--whole");
      const reverse = options.includes("--native-first");
      const out = join(scratch, (whole ? reverse ? "one-pair" : "whole" : name) + ".json");
      const script = join(stage, "bench/native-" + name + ".mjs");
      execFileSync(process.execPath, [script, "--plan", "--data", data, "--out", out, ...options],
        { cwd: scratch, env: { ...process.env, NODE_PATH: "", SCARLET_NATIVE_FRAMES: "off" }, stdio: "pipe", timeout: 30_000 });
      const report = JSON.parse(readFileSync(out, "utf8"));
      assert(report.summary.mode === "plan" && report.project === p.id && report.version === t.version &&
        report.trials.length === 0 && (report.cases ?? report.jobs).length > 0, "Invalid bundled plan");
      if (whole) {
        const [job] = report.jobs;
        assert(report.jobs.length === 1 && job.kind === "whole" && job.mode === "delivery" &&
          job.width === 3840 && job.height === 2160 && job.expectedFrames === 240 &&
          report.summary.concurrency === 4 && report.summary.automaticConcurrency &&
          report.summary.pairs === (reverse ? 1 : 2), "Invalid bundled whole-project plan");
      }
    }
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}

const digest = data => createHash("sha256").update(data).digest("hex");
const manifest = "SHA256SUMS";
const sums = get => [...files.keys()].sort().map(name => digest(get(name)) + "  " + name + "\n").join("");
const stage = mkdtempSync(join(dirname(dest), ".scarlet-kit-"));
try {
  for (const [name, content] of files) {
    mkdirSync(dirname(join(stage, name)), { recursive: true });
    writeFileSync(join(stage, name), content, { flag: "wx", mode: 0o600 });
  }
  writeFileSync(join(stage, manifest), sums(name => files.get(name)), { flag: "wx", mode: 0o600 });
  checkPlans(stage);
  if (existsSync(dest)) {
    // Rebuild a prior unmodified kit only. Never replace a results folder or unrelated files.
    assert(lstatSync(dest).isDirectory(), "Expected a local directory");
    for (const name of readdirSync(dest, { recursive: true })) {
      const path = name.split(sep).join("/");
      const stat = lstatSync(join(dest, name));
      assert(stat.isDirectory() ? [...files.keys()].some(f => f.startsWith(path + "/"))
        : stat.isFile() && (path === manifest || files.has(path)), "Unexpected file in previous kit");
    }
    assert(readFileSync(join(dest, manifest), "utf8") === sums(name => readFileSync(join(dest, name))),
      "The previous kit was modified. Choose a new destination.");
    const backup = stage + ".previous";
    renameSync(dest, backup);
    try { renameSync(stage, dest); }
    catch (error) { renameSync(backup, dest); throw error; }
    rmSync(backup, { recursive: true, force: true });
  } else renameSync(stage, dest);
  console.log("Verified sampled and whole-project plans and staged the offline kit at", dest);
} finally { rmSync(stage, { recursive: true, force: true }); }
