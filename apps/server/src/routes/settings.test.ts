import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { ServerSettings } from "@scarlet/shared";
import { createProject } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken, localUser } from "../auth.js";
import { createTask } from "../services/tasks.js";
import { importTranscriptionPolicy } from "../transcribe/index.js";

let dataDir: string;
let app: ScarletApp;

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "scarlet-settings-"));
  app = createApp({ dataDir, skillsSeedDir: join(dataDir, "none"), env: {}, log: () => {} });
});
afterEach(async () => {
  await app.ctx.close();
  await rm(dataDir, { recursive: true, force: true });
});

/** Save settings as the Settings page does: the patch goes over the wire as JSON. */
async function save(patch: unknown): Promise<{ status: number; settings: ServerSettings }> {
  const res = await app.app.request("/api/settings", {
    method: "PATCH", headers: { Authorization: `Bearer ${accessToken(app.ctx)}`, "content-type": "application/json" }, body: JSON.stringify(patch),
  });
  return { status: res.status, settings: (await res.json() as { settings: ServerSettings }).settings };
}

const status = async () => (await app.app.request("/api/settings/local-model", { headers: { Authorization: `Bearer ${accessToken(app.ctx)}` } })).json();

it("clears a field sent as null, and keeps one the patch leaves out", async () => {
  await save({ transcription: { provider: "openai", language: "fr" } });
  // JSON leaves an undefined field out of the patch, so nothing says to change it.
  const kept = await save({ transcription: { openaiModel: "whisper-1", language: undefined } });
  expect(kept.settings.transcription.language).toBe("fr");

  const cleared = await save({ transcription: { language: null } });
  expect(cleared.status).toBe(200);
  expect(cleared.settings.transcription).toEqual({ provider: "openai", openaiModel: "whisper-1" });
  // Cleared in what is stored too: transcription reads it from there, and so does the next launch.
  expect(app.ctx.settings().transcription.language).toBeUndefined();
  const stored = JSON.parse((app.ctx.db.prepare("SELECT json FROM settings WHERE id = 1").get() as { json: string }).json);
  expect(stored.transcription).not.toHaveProperty("language");
});

it("says whether the speech model the editor pointed to is there, and otherwise where Scarlet's own stands", async () => {
  expect(await status()).toEqual({ selected: "whispercpp", state: "missing", fallback: false, reason: expect.stringContaining("unavailable") });
  app.ctx.whisperCli = process.execPath;
  expect(await status()).toEqual({ ...await app.ctx.whisperModel.status(), selected: "whispercpp", active: "whispercpp", fallback: false });
  await save({ transcription: { localModel: "crisperwhisper" } });
  expect(await status()).toEqual({ ...await app.ctx.whisperModel.status(), selected: "crisperwhisper", active: "whispercpp",
    fallback: true, reason: expect.stringContaining("bundled Whisper") });
  await save({ transcription: { localModel: null } });

  const model = join(dataDir, "ggml-custom.bin");
  await save({ transcription: { whisperModelPath: model } });
  const missing = { state: "missing", selected: "custom", fallback: false, reason: expect.stringContaining("model file") };
  expect(await status()).toEqual(missing);
  // A file that was created and never filled is as good as missing, and so is a folder of that name.
  await writeFile(model, "");
  expect(await status()).toEqual(missing);
  await save({ transcription: { whisperModelPath: dataDir } });
  expect(await status()).toEqual(missing);
  await writeFile(model, "weights");
  await save({ transcription: { whisperModelPath: model } });
  expect(await status()).toEqual({ state: "ready", selected: "custom", active: "custom", fallback: false });
  await save({ transcription: { provider: "whispercpp", whisperCppPath: join(dataDir, "missing-cli") } });
  expect(await status()).toEqual({ state: "missing", selected: "custom", fallback: false, reason: expect.stringContaining("executable") });
  expect(await (await app.app.request("/api/settings", { headers: { Authorization: `Bearer ${accessToken(app.ctx)}` } })).json())
    .toMatchObject({ transcriptionAvailable: false, transcriptionIssue: expect.stringContaining("executable") });
  await save({ transcription: { localModel: "custom", whisperCppPath: null, whisperModelPath: null } });
  expect(await status()).toEqual({ state: "missing", selected: "custom", fallback: false, reason: expect.stringContaining("Choose") });
  await save({ transcription: { whisperCppPath: process.execPath } });
  expect(await status()).toEqual({ state: "ready", selected: "custom", active: "custom", fallback: false });
  await save({ transcription: { localModel: null } });
  await save({ render: { concurrency: 3 } });
  expect(app.ctx.settings().transcription.localModel).toBeUndefined();
  expect(await status()).toEqual({ state: "missing", selected: "custom", active: "custom", fallback: false });
});

it("waits for a CrisperWhisper runtime under repair and discovers it when setup finishes", async () => {
  const base = join(dataDir, "models", "crisperwhisper");
  const python = join(base, "venv", ...(process.platform === "win32" ? ["Scripts", "python.exe"] : ["bin", "python"]));
  const model = join(base, "model", "model.safetensors");
  for (const file of [python, join(base, "crisper_cli.py"), model]) {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, "fixture", { mode: 0o700 });
  }
  const building = join(base, ".building-venv");
  await writeFile(building, "");
  await app.ctx.close();
  app = createApp({ dataDir, skillsSeedDir: join(dataDir, "none"), env: {}, log: () => {} });
  expect(app.ctx.settings().transcription.provider).toBe("none");
  expect(await status()).toMatchObject({ state: "missing", fallback: false, reason: expect.stringContaining("setup is in progress") });
  expect((await importTranscriptionPolicy(app.ctx)).provider).toBeUndefined();
  await rm(building);
  expect(app.ctx.settings().transcription.provider).toBe("whispercpp");
  expect((await importTranscriptionPolicy(app.ctx)).provider).toBe("whispercpp");
  expect(await status()).toEqual({ state: "ready", selected: "crisperwhisper", active: "crisperwhisper", fallback: false });
  await save({ transcription: { whisperCppPath: join(base, process.platform === "win32" ? "crisper-cli.exe" : "crisper-cli"), whisperModelPath: model } });
  expect(await status()).toMatchObject({ selected: "crisperwhisper", active: "crisperwhisper" });
  app.ctx.whisperCli = process.execPath;
  await writeFile(building, "");
  expect(await status()).toMatchObject({ active: "whispercpp", fallback: true, reason: expect.stringContaining("setup is in progress") });
  await rm(building);
  expect(await status()).toMatchObject({ active: "crisperwhisper", fallback: false });
  await save({ transcription: { localModel: "custom" } });
  expect(await status()).toMatchObject({ state: "missing", selected: "custom" });
});

it("counts a CrisperWhisper repair that was cut off as not installed until setup runs again", async () => {
  const base = join(dataDir, "models", "crisperwhisper");
  const python = join(base, "venv", ...(process.platform === "win32" ? ["Scripts", "python.exe"] : ["bin", "python"]));
  for (const file of [python, join(base, "crisper_cli.py"), join(base, "model", "model.safetensors")]) {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, "fixture", { mode: 0o700 });
  }
  // Scarlet quit while the packages downloaded: the new environment has its Python and nothing the model needs.
  const building = join(base, ".building-venv");
  await writeFile(building, "");
  const stopped = new Date(Date.now() - 3 * 60 * 60 * 1000);
  await utimes(building, stopped, stopped);
  app.ctx.whisperCli = process.execPath;
  await save({ transcription: { localModel: "crisperwhisper" } });
  expect(await status()).toMatchObject({ selected: "crisperwhisper", active: "whispercpp", fallback: true, reason: expect.stringContaining("not installed") });
  await rm(building);
  expect(await status()).toEqual({ state: "ready", selected: "crisperwhisper", active: "crisperwhisper", fallback: false });
});

it("revokes queued local work after the model changes, including changes made by another engine", async () => {
  const peer = createApp({ dataDir, skillsSeedDir: join(dataDir, "none"), env: {}, log: () => {} });
  try {
    await save({ transcription: { provider: "whispercpp" } });
    const initial = app.ctx.repos.settings.transcriptionPolicy();
    peer.ctx.repos.settings.update({ transcription: { localModel: "custom", whisperModelPath: "one.bin" } });
    peer.ctx.repos.settings.update({ transcription: { whisperModelPath: "two.bin" } });
    peer.ctx.repos.settings.update({ transcription: { whisperModelPath: "one.bin" } });
    const updated = app.ctx.repos.settings.transcriptionPolicy();
    expect(updated.revision).toBe(initial.revision + 3);
    expect(initial.signal.aborted).toBe(true);
    expect(updated.signal.aborted).toBe(false);
    await save({ render: { concurrency: 3 } });
    expect(app.ctx.repos.settings.transcriptionPolicy().signal).toBe(updated.signal);
  } finally { await peer.ctx.close(); }
});

it("cancels transcription when active cloud options change and distinguishes a provider switch", async () => {
  await save({ transcription: { provider: "elevenlabs" } });
  const first = app.ctx.repos.settings.transcriptionPolicy();
  await save({ transcription: { elevenLabs: { keyterms: ["Interview"] } } });
  const second = app.ctx.repos.settings.transcriptionPolicy();
  expect(first.signal.reason?.message).toBe("Transcription stopped because its settings changed.");
  expect(second.revision).toBe(first.revision + 1);
  expect(second.signal.aborted).toBe(false);

  await save({ transcription: { provider: "none" } });
  expect(second.signal.reason?.message).toContain("provider changed");
});

it("says why nothing can transcribe, so Media can offer the fix", async () => {
  const settings = async () => (await app.app.request("/api/settings", { headers: { Authorization: `Bearer ${accessToken(app.ctx)}` } })).json();
  // A library first opened where no local runtime was found starts off, and says what is missing.
  const missing = "The bundled Whisper runtime is unavailable.";
  expect(await settings()).toMatchObject({ transcriptionAvailable: false, transcriptionIssue: missing });
  await save({ transcription: { provider: "whispercpp" } });
  expect(await settings()).toMatchObject({ transcriptionAvailable: false, transcriptionIssue: missing });
  await save({ transcription: { provider: "whispercpp", localModel: "crisperwhisper" } });
  expect(await settings()).toMatchObject({ transcriptionAvailable: false, transcriptionIssue: "CrisperWhisper is not installed. The bundled Whisper runtime is unavailable." });
  await save({ transcription: { provider: "openai" } });
  expect(await settings()).toMatchObject({ transcriptionAvailable: false, transcriptionIssue: "OpenAI transcription needs an API key." });
  await save({ transcription: { provider: "whispercpp" } });
  app.ctx.whisperCli = process.execPath;
  const ready = await settings();
  expect(ready).toMatchObject({ transcriptionAvailable: true });
  expect(ready).not.toHaveProperty("transcriptionIssue");
});

it("falls back to a working whisper-cli on PATH when a dev checkout only has a zero-byte placeholder", async () => {
  const name = process.platform === "win32" ? "whisper-cli.exe" : "whisper-cli";
  const binDir = join(dataDir, "placeholder-bin"), pathDir = join(dataDir, "path-bin");
  await mkdir(binDir, { recursive: true });
  await mkdir(pathDir, { recursive: true });
  await writeFile(join(binDir, name), "");
  const fallback = join(pathDir, name);
  await writeFile(fallback, "program", { mode: 0o755 });
  const devApp = createApp({ dataDir: join(dataDir, "dev"), skillsSeedDir: join(dataDir, "none"), env: { SCARLET_BIN_DIR: binDir, PATH: pathDir }, log: () => {} });
  try {
    expect(devApp.ctx.whisperCli).toBe(fallback);
    expect(devApp.ctx.whisperCliBundled).toBe(false);
    expect(devApp.ctx.settings().transcription.provider).toBe("whispercpp");
    expect((await importTranscriptionPolicy(devApp.ctx)).provider).toBe("whispercpp");
    const res = await devApp.app.request("/api/settings", { headers: { Authorization: `Bearer ${accessToken(devApp.ctx)}` } });
    expect(await res.json()).toMatchObject({ transcriptionAvailable: true });
  } finally {
    await devApp.ctx.close();
  }
});

it("loads cleanly and strips retired alpha feature switches saved by earlier builds", async () => {
  app.ctx.db.prepare("INSERT OR REPLACE INTO settings (id, json) VALUES (1, ?)").run(
    JSON.stringify({ alphaFeatures: { transitions: true, versions: true, unifiedReview: false } }),
  );
  const res = await app.app.request("/api/settings", { headers: { Authorization: `Bearer ${accessToken(app.ctx)}` } });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { settings: ServerSettings };
  expect(body.settings.alphaFeatures).toEqual({ learnFromVideos: false, projectTabs: false });
});

it("enables prompt suggestions for new and existing libraries and remembers an explicit opt-out", async () => {
  expect(app.ctx.settings().promptSuggestions).toBe(true);
  app.ctx.db.prepare("INSERT OR REPLACE INTO settings (id, json) VALUES (1, ?)").run(JSON.stringify({ checkIn: "balanced" }));
  expect(app.ctx.settings().promptSuggestions).toBe(true);
  expect((await save({ promptSuggestions: false })).settings.promptSuggestions).toBe(false);
  await save({ transcription: { language: "fr" } });
  expect(app.ctx.settings().promptSuggestions).toBe(false);
  expect((await save({ promptSuggestions: true })).settings.promptSuggestions).toBe(true);
});

it("defaults project tabs and learning to off and preserves independent alpha choices", async () => {
  expect(app.ctx.settings().alphaFeatures).toEqual({ learnFromVideos: false, projectTabs: false });
  expect((await save({ alphaFeatures: { learnFromVideos: true } })).status).toBe(200);
  await save({ transcription: { language: "fr" } });
  expect(app.ctx.settings().alphaFeatures).toEqual({ learnFromVideos: true, projectTabs: false });
  await save({ alphaFeatures: { projectTabs: true } });
  expect(app.ctx.settings().alphaFeatures).toEqual({ learnFromVideos: true, projectTabs: true });
  await save({ alphaFeatures: { learnFromVideos: false } });
  expect(app.ctx.settings().alphaFeatures).toEqual({ learnFromVideos: false, projectTabs: true });
  await save({ alphaFeatures: { projectTabs: false } });
  expect(app.ctx.settings().alphaFeatures).toEqual({ learnFromVideos: false, projectTabs: false });
});

it("counts real human editing requests across projects, excluding pre-seeded sample and background tasks", async () => {
  const getSettings = async () =>
    (await (await app.app.request("/api/settings", { headers: { Authorization: `Bearer ${accessToken(app.ctx)}` } })).json()) as {
      editorRequests?: number;
      sampleThreadId?: string;
    };
  expect(await getSettings()).toMatchObject({ editorRequests: 0 });

  const project = app.ctx.repos.projects.insert(createProject("Demo"), true);
  const user = localUser(app.ctx);
  const human = { type: "human" as const, id: user.id, name: user.name };
  const scarlet = { type: "scarlet" as const, name: "Scarlet" };

  // Pre-seeded sample task (both context.sample and legacy sample-project.json threadId) and non-edit tasks don't count.
  createTask(app.ctx, { projectId: project.id, kind: "edit", agent: "claude", instruction: "Sample cut", context: { message: "Sample cut", sample: true }, createdBy: human, skipTelemetry: true });
  const legacySample = createTask(app.ctx, { projectId: project.id, kind: "edit", agent: "claude", instruction: "Legacy sample", context: { message: "Legacy sample" }, createdBy: human, skipTelemetry: true });
  await writeFile(app.ctx.paths.sampleProject, JSON.stringify({ projectId: project.id, threadId: legacySample.id }));
  createTask(app.ctx, { projectId: project.id, kind: "transcribe", agent: "claude", instruction: "Transcribe", context: {}, createdBy: scarlet, skipTelemetry: true });
  createTask(app.ctx, { projectId: project.id, kind: "edit", agent: "claude", instruction: "System check", context: {}, createdBy: scarlet, skipTelemetry: true });
  expect(await getSettings()).toMatchObject({ editorRequests: 0, sampleThreadId: legacySample.id });

  // Real human editing requests increment up to the cap of 3.
  for (let i = 1; i <= 4; i++) {
    createTask(app.ctx, { projectId: project.id, kind: "edit", agent: "claude", instruction: `Edit ${i}`, context: { message: `Edit ${i}` }, createdBy: human, skipTelemetry: true });
    expect((await getSettings()).editorRequests).toBe(Math.min(i, 3));
  }
});

it("preserves every engine preference when the library is closed and reopened", async () => {
  // Require a non-default fixture for every settings group, including newly added ones.
  const choices = {
    telemetryEnabled: false,
    transcription: { provider: "openai", localModel: "custom", openaiModel: "example", language: "fr",
      whisperModelPath: "/my/model.bin", whisperCppPath: "/my/adapter" },
    render: { handleSeconds: 3, previewHeight: 432, concurrency: 3, concurrencyChosen: true, engine: "scarlet", hwaccel: "none" },
    defaultAgent: "codex", checkIn: "less", learningChecks: false, promptSuggestions: false, talkingToYou: "Be brief.",
    listening: { model: "test:ears", effort: "low" }, watching: "test:eyes", imageGeneration: "off",
    taskModels: [{ id: "titles", name: "Titles", description: "Opening credits", model: "test:titles", effort: "high", serviceTier: "fast" }],
    taskModelConfigurations: [{ id: "abcdefghijkl", name: "Draft", settings: {
      listening: "off", watching: "auto", imageGeneration: "test:images", taskModels: [],
    } }],
    mediaStorage: "copy", remoteVideoFolders: [dataDir], alphaFeatures: { learnFromVideos: true, projectTabs: true },
  } satisfies Required<ServerSettings>;
  const saved = await save(choices);
  expect(saved.status).toBe(200);
  expect(saved.settings).toEqual(choices);
  await app.ctx.close();
  app = createApp({ dataDir, skillsSeedDir: join(dataDir, "none"), env: {}, log: () => {} });
  expect(app.ctx.settings()).toEqual(choices);
  // Deleting the last custom task is a choice too. An empty list must not reseed the default.
  await save({ taskModels: [] });
  await app.ctx.close();
  app = createApp({ dataDir, skillsSeedDir: join(dataDir, "none"), env: {}, log: () => {} });
  expect(app.ctx.settings()).toEqual({ ...choices, taskModels: [] });
  await save({ taskModelConfigurations: null });
  expect(app.ctx.settings().taskModelConfigurations).toBeUndefined();
});
