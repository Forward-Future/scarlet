// Run after the workspace build with ffmpeg and ffprobe on PATH. Each command
// starts a new process against the same library, as it would in a shell script.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { openDb } from "../dist/db.js";
import { Paths } from "../dist/paths.js";
import { SettingsRepo } from "../dist/repo/settings.js";

const exec = promisify(execFile);
const engine = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const work = realpathSync(mkdtempSync(join(tmpdir(), "scarlet-headless-")));
const inbox = join(work, "import folder"), output = join(work, "export folder");
const paths = new Paths(join(work, "library"));
const options = {
  cwd: work, timeout: 120_000, encoding: "utf8",
  env: { HOME: work, PATH: process.env.PATH, TMPDIR: work, SCARLET_TELEMETRY_ENABLED: "false" },
};

// Only speech recognition is a fixture. The engine must extract real audio, invoke
// the configured local adapter, save its words, and serve their source timings.
function provisionLibrary() {
  const adapter = join(work, "transcribe.cjs");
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
  server = spawn(process.execPath, ["--import", offline, engine, "serve", "--headless", "--port", "0",
    "--data", paths.root, "--import-dir", inbox, "--export-dir", output],
    { cwd: work, env: options.env, stdio: ["ignore", "pipe", "inherit"] });
  const url = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("Engine did not start in 30 seconds")), 30_000);
    server.once("error", error => { clearTimeout(timeout); reject(error); });
    server.once("exit", code => { clearTimeout(timeout); reject(new Error("Engine exited with code " + code)); });
    createInterface({ input: server.stdout }).on("line", line => {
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
  copyFileSync(clip, outside);
  symlinkSync(outside, indirect);
  for (const path of [outside, indirect]) {
    await assert.rejects(cli("import", path, ...projectArgs), { stderr: /inside the engine's import folder/i });
  }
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
  symlinkSync(escaped, join(output, "link.mp4"));
  await assert.rejects(save("link.mp4"), { stderr: /already exists/i });
  assert.equal(existsSync(escaped), false);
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
  rmSync(work, { recursive: true, force: true });
}
