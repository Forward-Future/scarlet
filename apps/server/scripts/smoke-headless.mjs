// Run after the workspace build with ffmpeg and ffprobe on PATH. Each command
// starts a new process against the same library, as it would in a shell script.
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { openDb } from "../dist/db.js";
import { Paths } from "../dist/paths.js";
import { SettingsRepo } from "../dist/repo/settings.js";

const exec = promisify(execFile);
const windows = process.platform === "win32";
const engine = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const work = realpathSync.native(mkdtempSync(join(tmpdir(), "scarlet-headless-")));
const inbox = join(work, "import folder"), output = join(work, "export folder");
const paths = new Paths(join(work, "library"));

function smokeEnv() {
  const env = { HOME: work, PATH: process.env.PATH ?? "", TMPDIR: work, SCARLET_TELEMETRY_ENABLED: "false" };
  if (windows) {
    // Windows PowerShell ACL setup and system tools need the OS environment variables.
    const keep = new Set(["systemroot", "windir", "systemdrive", "comspec", "programdata", "programfiles",
      "programfiles(x86)", "programw6432", "commonprogramfiles", "commonprogramfiles(x86)", "commonprogramw6432",
      "allusersprofile", "pathext", "userprofile", "localappdata", "appdata", "homedrive", "homepath",
      "username", "userdomain", "computername", "processor_architecture"]);
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined && keep.has(key.toLowerCase())) env[key] = value;
    }
    env.TEMP = env.TMP = work;
  }
  return env;
}

function tryFileSymlink(target, linkPath) {
  try {
    symlinkSync(target, linkPath);
    return true;
  } catch (error) {
    if (windows && error?.code === "EPERM" && !process.env.CI) return false;
    throw error;
  }
}

const options = { cwd: work, timeout: 120_000, encoding: "utf8", env: smokeEnv() };

// Only speech recognition is a fixture. The engine must extract real audio, invoke
// the configured local adapter, save its words, and serve their source timings.
function provisionLibrary() {
  let adapter;
  if (windows) {
    // Node does not execute shebang scripts directly on Windows, so compile a tiny native fixture executable.
    const payload = JSON.stringify({
      result: { language: "fr" },
      transcription: [{
        text: "Bonjour Scarlet",
        offsets: { from: 250, to: 1250 },
        tokens: [
          { text: " Bonjour", offsets: { from: 250, to: 650 } },
          { text: " Scarlet", offsets: { from: 750, to: 1250 } },
        ],
      }],
    }).replaceAll('"', '""');
    const source = join(work, "transcribe.cs");
    adapter = join(work, "transcribe.exe");
    writeFileSync(source, `using System;
using System.IO;
using System.Text;
class Program {
  static int Main(string[] args) {
    string wav = null, outBase = null;
    for (int i = 0; i + 1 < args.Length; i++) {
      if (args[i] == "-f") wav = args[i + 1];
      else if (args[i] == "-of") outBase = args[i + 1];
    }
    if (wav == null || outBase == null) return 1;
    byte[] audio = File.ReadAllBytes(wav);
    if (audio.Length < 32000 || audio[8] != 'W' || audio[9] != 'A' || audio[10] != 'V' || audio[11] != 'E') return 1;
    File.WriteAllText(outBase + ".json", @"${payload}", new UTF8Encoding(false));
    return 0;
  }
}
`);
    const systemRoot = process.env.SystemRoot ?? process.env.SYSTEMROOT ?? "C:\\Windows";
    const csc = join(systemRoot, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
    execFileSync(csc, ["/nologo", "/target:exe", "/optimize+", `/out:${adapter}`, source], options);
  } else {
    adapter = join(work, "transcribe.cjs");
    writeFileSync(adapter, `#!/usr/bin/env node
const fs = require("node:fs");
const arg = flag => process.argv[process.argv.indexOf(flag) + 1];
const audio = fs.readFileSync(arg("-f"));
if (audio.toString("ascii", 8, 12) !== "WAVE" || audio.length < 32000) process.exit(1);
const tokens = [
  { text: " Bonjour", offsets: { from: 250, to: 650 } },
  { text: " Scarlet", offsets: { from: 750, to: 1250 } },
];
fs.writeFileSync(arg("-of") + ".json", JSON.stringify({
  result: { language: "fr" },
  transcription: [{ text: "Bonjour Scarlet", offsets: { from: 250, to: 1250 }, tokens }],
}));
`, { mode: 0o700 });
  }
  const db = openDb(paths.db);
  try {
    new SettingsRepo(db).update({ transcription: { provider: "whispercpp", localModel: "custom", whisperCppPath: adapter } });
  } finally { db.close(); }
}

let server;
try {
  mkdirSync(inbox);
  mkdirSync(output);
  provisionLibrary();
  const clip = join(inbox, "source video.mp4");
  await exec("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=30:d=3",
    "-f", "lavfi", "-i", "sine=frequency=440:duration=1.5", "-af", "apad=whole_dur=3",
    "-c:v", "libx264", "-c:a", "aac", clip], options);

  // Keep optional speaker model and price refreshes offline in this disposable engine.
  const offline = join(work, "offline.mjs");
  writeFileSync(offline, "globalThis.fetch = async () => new Response(null, { status: 404 });\n");
  server = spawn(process.execPath, ["--import", pathToFileURL(offline).href, engine, "serve", "--headless", "--port", "0",
    "--data", paths.root, "--import-dir", inbox, "--export-dir", output],
    { cwd: work, env: options.env, stdio: ["ignore", "pipe", "inherit"] });
  const startupMs = windows ? 60_000 : 30_000;
  const url = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`Engine did not start in ${startupMs / 1000} seconds`)), startupMs);
    server.once("error", error => { clearTimeout(timeout); reject(error); });
    server.once("exit", code => { clearTimeout(timeout); reject(new Error("Engine exited with code " + code)); });
    createInterface({ input: server.stdout, crlfDelay: Infinity }).on("line", line => {
      const port = /^Scarlet engine listening on 127\.0\.0\.1:(\d+)$/.exec(line)?.[1];
      if (port) { clearTimeout(timeout); resolve("http://127.0.0.1:" + port); }
    });
  });
  async function cli(...args) {
    const { stdout } = await exec(process.execPath, [engine, "cli", "--server", url, "--token-file", paths.accessToken, ...args], options);
    return JSON.parse(stdout);
  }
  const { project } = await cli("create", "Headless smoke");
  assert.equal(project.name, "Headless smoke");
  const projectArgs = ["--project", project.id];
  const call = (name, input) => cli("tool", name, ...projectArgs, "--json", JSON.stringify(input));
  assert.ok((await cli("projects")).projects.some(p => p.id === project.id && p.name === project.name));
  assert.ok((await cli("status", ...projectArgs)).workspace);
  assert.ok((await cli("tools")).tools.includes("timeline_propose"));
  assert.ok((await cli("tool", "timeline_propose", "--help")).inputSchema.properties.timeline);

  const outside = join(work, "outside.mp4"), indirect = join(inbox, "link.mp4");
  const outsideDir = join(work, "outside folder");
  mkdirSync(outsideDir);
  copyFileSync(clip, outside);
  copyFileSync(clip, join(outsideDir, "clip.mp4"));
  const refusedImports = [outside];
  if (tryFileSymlink(outside, indirect)) refusedImports.push(indirect);
  symlinkSync(outsideDir, join(inbox, "junction"), "junction");
  refusedImports.push(join(inbox, "junction", "clip.mp4"));
  for (const path of refusedImports) {
    await assert.rejects(cli("import", path, ...projectArgs), { stderr: /inside the engine's import folder/i });
  }
  linkSync(outside, join(inbox, "hard.mp4"));
  await assert.rejects(cli("import", join(inbox, "hard.mp4"), ...projectArgs), { stderr: /hard link/i });
  const { media } = await cli("import", clip, ...projectArgs);
  assert.equal(media[0].status, "ready");
  const { mediaId } = media[0];
  const waited = await call("media_wait", { mediaIds: [mediaId], until: "transcribed" });
  assert.equal(waited.media[0].transcribed, true, JSON.stringify(waited));
  const transcript = await call("transcript_get", { mediaId, format: "json" });
  assert.deepEqual(transcript.words.map(word => word.slice(1, 4)), [[0.25, 0.65, "Bonjour"], [0.75, 1.25, "Scarlet"]]);

  // Drop the final silent second. Checking the finished duration distinguishes
  // an approved edit from a proposal which never reached the exported timeline.
  const edit = await call("timeline_propose", {
    description: "Trimmed the silent tail.", reason: "The recording ends with an extra second of silence.",
    timeline: { tracks: [{ id: "v1", kind: "video", name: "Video", clips: [
      { id: "take", kind: "media", mediaId, timelineIn: 0, sourceIn: 0, sourceOut: 2 },
    ] }] },
  });
  // When the tool also returns pictures the first block contains the proposal.
  const proposal = edit.content ? JSON.parse(edit.content[0].text) : edit;
  assert.ok(proposal.changeId, JSON.stringify(proposal).slice(0, 600));
  await call("edit_manage", { action: "approve_change", changeId: proposal.changeId });
  await assert.rejects(call("render_request", { kind: "full" }), { stderr: /whole video/i });

  const save = name => cli("export", ...projectArgs, "--out", name);
  const escaped = join(work, "escaped.mp4");
  await assert.rejects(save("../escaped.mp4"), { stderr: /filename|output folder/i });
  if (windows) await assert.rejects(save("CON.mp4"), { stderr: /filename|output folder/i });
  if (tryFileSymlink(escaped, join(output, "link.mp4"))) {
    await assert.rejects(save("link.mp4"), { stderr: /already exists/i });
    assert.equal(existsSync(escaped), false);
  }
  symlinkSync(outsideDir, join(output, "junction.mp4"), "junction");
  await assert.rejects(save("junction.mp4"), { stderr: /already exists/i });
  const saved = await save("movie.mp4");
  assert.equal(saved.projectId, project.id);
  assert.equal(saved.version, proposal.toVersion);
  assert.equal(saved.out, "movie.mp4");
  const movie = join(output, "movie.mp4");
  const { stdout } = await exec("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type:format=duration", "-of", "json", movie], options);
  const probe = JSON.parse(stdout);
  assert.deepEqual(probe.streams.map(stream => stream.codec_type).sort(), ["audio", "video"]);
  assert.ok(Math.abs(Number(probe.format.duration) - 2) < 0.1, stdout);
  const original = readFileSync(movie);
  await assert.rejects(save("movie.mp4"), { stderr: /already exists/i });
  assert.ok(readFileSync(movie).equals(original), "the refused export changed the movie");
  console.log("Headless CLI passed import, fixture transcription, editing, export and folder checks.");
} finally {
  if (server?.pid && server.exitCode === null && !server.signalCode) {
    const stopped = once(server, "exit");
    server.kill("SIGTERM");
    const timer = setTimeout(() => server.kill("SIGKILL"), 10_000);
    try { await stopped; } finally { clearTimeout(timer); }
  }
  rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
}
