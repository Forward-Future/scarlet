import fs, { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createProject, type Note, type Project } from "@scarlet/timeline";
import { ELEVENLABS_CONNECTION_CHANGED, ELEVENLABS_SIGN_IN_REQUIRED, LIVE_DICTATION_SETTINGS_CHANGED, type Task } from "@scarlet/shared";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken, editorToken, localUser } from "../auth.js";
import { createNote } from "../services/notes.js";
import { sweepLeftovers } from "../services/leftovers.js";
import { ElevenLabsAuthorizationError, ElevenLabsProvider } from "../transcribe/elevenlabs.js";
import { WhisperCppProvider } from "../transcribe/whispercpp.js";
import { OpenAIProvider } from "../transcribe/openai.js";
import { readVoiceRecording } from "./notes.js";

let dataDir: string;
let app: ScarletApp;
let project: Project;

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "scarlet-notes-"));
  app = createApp({ dataDir, env: {}, log: () => {} });
  project = app.ctx.repos.projects.insert(createProject("Voice fixture"));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await app.ctx.close();
  await rm(dataDir, { recursive: true, force: true });
});

it("bounds streamed recordings before reading dictation", async () => {
  const form = new FormData();
  form.append("audio", new Blob(["fixture audio"]), "test.wav");
  const encoded = new Response(form);
  const raw = new Request("http://localhost/speech", { method: "POST", body: await encoded.arrayBuffer(),
    headers: { "content-type": encoded.headers.get("content-type")!, "content-length": "1" } });
  await expect(readVoiceRecording(raw, 8)).rejects.toMatchObject({ status: 413, code: "voice_too_large" });
});

it("reads only the recording and still bounds extra fields after the audio", async () => {
  const form = new FormData();
  const request = () => new Request("http://localhost/speech", { method: "POST", body: form });
  const audio = new Uint8Array([0, 1, 255]);
  form.append("audio", new Blob([audio]), "voice.WAV");
  form.append("text", "x".repeat(65536));
  await expect(readVoiceRecording(request())).resolves.toEqual({ audio, ext: ".wav" });
  form.set("text", "x".repeat(65537));
  await expect(readVoiceRecording(request())).rejects.toMatchObject({ status: 413, code: "voice_metadata_too_large" });
  form.set("text", "short");
  form.append("audio", "not a file");
  await expect(readVoiceRecording(request())).rejects.toMatchObject({ status: 400, code: "missing_audio" });
});

it("skips the recording folder on new projects and preserves older recordings", async () => {
  const { ctx } = app;
  ctx.paths.ensureProject(project.id);
  const { note } = await createNote(ctx, localUser(ctx), project.id, { time: 1, text: "Keep this" });
  const dir = ctx.paths.notes(project.id);
  await expect(access(dir)).rejects.toMatchObject({ code: "ENOENT" });
  await mkdir(dir);
  const audioPath = "note_previous.webm";
  await writeFile(join(dir, audioPath), "saved");
  // No note names this one. It can be from a note newer than a library backup the editor put back.
  await writeFile(join(dir, "note_unnamed.webm"), "newer");
  ctx.repos.notes.put({ ...note, audioPath });
  await sweepLeftovers(ctx, Date.now() + 2 * 86_400_000);
  expect(ctx.repos.notes.get(note.id)?.audioPath).toBe(audioPath);
  expect(await readFile(join(dir, audioPath), "utf8")).toBe("saved");
  expect(await readFile(join(dir, "note_unnamed.webm"), "utf8")).toBe("newer");
});

it("sends a spoken request to the model in the editor's own words, filler and all", async () => {
  const spoken = "um, trim the, uh, intro";
  const fetched = vi.spyOn(globalThis, "fetch");
  const dictated = await createNote(app.ctx, localUser(app.ctx), project.id, { time: 1, text: spoken, voiceTranscript: spoken, assignTo: "claude" });
  expect(dictated.note).toMatchObject({ text: spoken, voiceTranscript: spoken });
  expect(dictated.task).toMatchObject({ kind: "note", instruction: spoken });
  // Nothing rewords the note on its way: no other model is asked.
  expect(fetched).not.toHaveBeenCalled();
});

it("keeps a reply beside the note, under the name of the agent that gave it", async () => {
  const headers = { Authorization: `Bearer ${accessToken(app.ctx)}`, "content-type": "application/json" };
  const created = await app.app.request(`/api/projects/${project.id}/notes`, { method: "POST", headers,
    body: JSON.stringify({ time: 1, text: "Cut a bit more, the breath is still there." }) });
  const { note } = await created.json() as { note: Note };
  // The agent works through the editor's own sign-in, and says who it is.
  const reply = (body: object) => app.app.request(`/api/notes/${note.id}/reply`, { method: "POST", headers, body: JSON.stringify(body) });
  const agent = { type: "agent", id: "claude", name: "claude", model: "opus" };
  const replied = await (await reply({ text: "Extended this cut by 0.6 s.", author: agent })).json() as { note: Note };
  // The note's text is still the editor's words alone: it is what the request it was sent as is matched by.
  expect(replied.note.text).toBe("Cut a bit more, the breath is still there.");
  expect(replied.note.replies).toMatchObject([{ text: "Extended this cut by 0.6 s.", author: agent }]);
  // A reply with no author named is the signed-in person's own.
  const own = await (await reply({ text: "Leave it there." })).json() as { note: Note };
  expect(own.note.replies?.map(r => [r.author.type, r.text])).toEqual([["agent", "Extended this cut by 0.6 s."], ["human", "Leave it there."]]);
});

it("refuses to dismiss or answer a note from a window left open on a project that is in Trash", async () => {
  const { note } = await createNote(app.ctx, localUser(app.ctx), project.id, { time: 1, text: "Tighten this" });
  // The project was moved to another computer, which keeps its notes from then on.
  app.ctx.repos.projects.softDelete(project.id);
  for (const [method, path, body] of [["PATCH", "", { state: "dismissed" }], ["POST", "/reply", { text: "Done" }]] as const) {
    const response = await app.app.request(`/api/notes/${note.id}${path}`, { method, body: JSON.stringify(body),
      headers: { Authorization: `Bearer ${accessToken(app.ctx)}`, "Content-Type": "application/json" } });
    expect([response.status, (await response.json()).error]).toEqual([404, { code: "not_found", message: `project ${project.id} not found` }]);
  }
  expect(app.ctx.repos.notes.get(note.id)).toEqual(note);
});

it("keeps a note on a raw file open until it is taken off, and resolves a note on the timeline", async () => {
  const { ctx } = app;
  ctx.repos.projects.putMedia(project.id, { id: "camera", name: "Camera", path: "cam.mp4", kind: "video", duration: 30 }, "ready");
  const { note: onFile } = await createNote(ctx, localUser(ctx), project.id, { mediaId: "camera", time: 4, text: "Never use the first take" });
  const { note: onTimeline } = await createNote(ctx, localUser(ctx), project.id, { time: 0, text: "Mark the intro" });
  const save = async (note: Note, body: object) => {
    const res = await app.app.request(`/api/notes/${note.id}`, { method: "PATCH", body: JSON.stringify(body),
      headers: { Authorization: `Bearer ${accessToken(ctx)}`, "Content-Type": "application/json" } });
    return { status: res.status, ...await res.json() as { note?: Note; error?: { code: string; message: string } } };
  };
  // Either state would leave it out of every later request, which only read the open ones.
  for (const state of ["resolved", "in_progress"])
    expect(await save(onFile, { state })).toMatchObject({ status: 400, error: { code: "note_on_file_resolved", message: expect.stringContaining("dismissed") } });
  expect(ctx.repos.notes.get(onFile.id)).toEqual(onFile);
  expect(await save(onFile, { text: "Never use the second take" })).toMatchObject({ status: 200, note: { state: "open", text: "Never use the second take" } });
  expect(await save(onFile, { state: "dismissed" })).toMatchObject({ status: 200, note: { state: "dismissed" } });
  expect(await save(onTimeline, { state: "resolved" })).toMatchObject({ status: 200, note: { state: "resolved" } });
});

it("treats silent /speech dictation that Whisper hallucinates as \"Thank you.\" as no speech", async () => {
  app.ctx.env.openaiKey = "unused-fixture";
  app.ctx.repos.settings.update({ transcription: { provider: "openai" } });
  vi.spyOn(OpenAIProvider.prototype, "transcribe").mockResolvedValue({
    segments: [{ id: "s1", start: 0, end: 1, text: "Thank you.", words: [{ text: "Thank", start: 0, end: 0.4 }, { text: "you.", start: 0.5, end: 0.9 }] }],
  });
  // Build a real 1-second silent 16 kHz mono WAV.
  const samples = 16000;
  const wav = Buffer.alloc(44 + samples * 2);
  wav.write("RIFF", 0, "ascii");
  wav.writeUInt32LE(36 + samples * 2, 4);
  wav.write("WAVEfmt ", 8, "ascii");
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(16000, 24);
  wav.writeUInt32LE(32000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36, "ascii");
  wav.writeUInt32LE(samples * 2, 40);

  const form = new FormData();
  form.append("audio", new Blob([wav], { type: "audio/wav" }), "silent.wav");
  const res = await app.app.request("/api/speech", {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken(app.ctx)}` },
    body: form,
  });
  expect(res.status).toBe(400);
  expect(await res.json()).toMatchObject({ error: { code: "no_speech" } });
});

it("gives what the editor said though another program on Windows holds the recording of it for a moment", async () => {
  app.ctx.env.openaiKey = "unused-fixture";
  app.ctx.repos.settings.update({ transcription: { provider: "openai" } });
  vi.spyOn(OpenAIProvider.prototype, "transcribe").mockResolvedValue({
    segments: [{ id: "s1", start: 0, end: 1, text: "Cut the pause.", words: [] }],
  });
  const form = new FormData();
  form.append("audio", new Blob(["fixture audio"]), "voice.webm");
  const { rm } = fs, held = new Set<unknown>();
  const remove = vi.spyOn(fs, "rm").mockImplementation(async (path, options) => {
    if (held.has(path)) return rm(path, options);
    held.add(path);
    throw Object.assign(new Error("EBUSY: resource busy or locked, unlink"), { code: "EBUSY" });
  });
  syncBuiltinESMExports();
  try {
    const res = await app.app.request("/api/speech", { method: "POST", headers: { Authorization: `Bearer ${accessToken(app.ctx)}` }, body: form });
    expect(await res.json()).toEqual({ text: "Cut the pause." });
    expect((await fs.readdir(app.ctx.paths.tmp)).filter(name => name.startsWith("speech_"))).toEqual([]);
  } finally {
    remove.mockRestore();
    syncBuiltinESMExports();
  }
});

it("returns actionable dictation sign-in to the local editor only", async () => {
  const { ctx } = app;
  ctx.elevenLabsModels = { models: [{ id: "recording", label: "Recording" }], defaultModel: "recording", familyLabel: undefined };
  ctx.repos.settings.update({ transcription: { provider: "elevenlabs", elevenLabs: { liveDictation: true } } });
  const { revision } = ctx.repos.settings.liveDictationPolicy();
  await writeFile(join(dataDir, "elevenlabs.env"), "ELEVENLABS_API_KEY=fixture-credential\n");
  const transcribe = vi.spyOn(ElevenLabsProvider.prototype, "transcribe").mockRejectedValue(new ElevenLabsAuthorizationError(true));
  const send = (token: string, path = "/api/speech") => {
    const form = new FormData();
    form.append("audio", new Blob(["fixture audio"]), "voice.webm");
    return app.app.request(path, { method: "POST", headers: { Authorization: "Bearer " + token }, body: form });
  };
  const stale = await send(editorToken(ctx), `/api/speech?elevenLabsConnection=${revision}/environment`);
  expect(stale.status).toBe(409);
  expect(await stale.json()).toMatchObject({ error: { code: ELEVENLABS_CONNECTION_CHANGED } });
  expect(transcribe).not.toHaveBeenCalled();
  const local = await send(editorToken(ctx));
  expect(local.status).toBe(400);
  expect(await local.json()).toMatchObject({ error: { code: ELEVENLABS_SIGN_IN_REQUIRED } });
  const remote = await send(accessToken(ctx));
  expect(remote.status).toBe(400);
  expect(await remote.json()).toMatchObject({ error: { code: "elevenlabs_authorization_failed" } });
  expect(transcribe).toHaveBeenCalledTimes(2);
});

it("rejects recorded fallback after live dictation was disabled and enabled again", async () => {
  const { ctx } = app;
  ctx.env.elevenLabsKey = "fixture-credential";
  ctx.env.elevenLabsLiveModel = "fixture";
  const token = editorToken(ctx);
  ctx.repos.settings.update({ transcription: { provider: "elevenlabs", elevenLabs: { liveDictation: true } } });
  const settings = await app.app.request("/api/settings", { headers: { Authorization: "Bearer " + token } });
  const { elevenLabsTranscription } = await settings.json();
  expect(elevenLabsTranscription.liveDictationRevision).toMatch(/^\d+\/.+$/);
  expect(elevenLabsTranscription.liveDictationRevision).not.toContain(ctx.env.elevenLabsKey);
  ctx.repos.settings.update({ transcription: { elevenLabs: { liveDictation: false } } });
  ctx.repos.settings.update({ transcription: { elevenLabs: { liveDictation: true } } });

  const guard = encodeURIComponent(elevenLabsTranscription.liveDictationRevision);
  const response = await app.app.request(`/api/speech?elevenLabsConnection=${guard}`, {
    method: "POST", headers: { Authorization: "Bearer " + token },
    // Consent is checked before the server even tries to read the recording.
  });
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ error: { code: LIVE_DICTATION_SETTINGS_CHANGED } });
});

it("converts a file note once and keeps it open if the edit cannot be queued", async () => {
  const { ctx } = app;
  ctx.repos.projects.putMedia(project.id, { id: "camera", name: "Camera", path: "cam.mp4", kind: "video", duration: 30 }, "ready");
  const { note } = await createNote(ctx, localUser(ctx), project.id, { mediaId: "camera", time: 4, end: 7, text: "Use this take" });
  const send = (agent: string) => app.app.request(`/api/projects/${project.id}/tasks`, {
    method: "POST", headers: { Authorization: `Bearer ${accessToken(ctx)}`, "Content-Type": "application/json" },
    body: JSON.stringify({ kind: "edit", agent, instruction: note.text, fromNoteId: note.id,
      context: { mediaId: "camera", time: note.time, end: note.end, version: note.version, branch: "main" } }),
  });
  expect((await send("api")).status).toBe(400);
  expect(ctx.repos.notes.get(note.id)?.state).toBe("open");
  const [first, retry] = await Promise.all([send("claude"), send("claude")]);
  expect(first.status).toBe(201);
  expect(retry.status).toBe(201);
  const { task } = await first.json() as { task: Task };
  expect(await retry.json()).toMatchObject({ task: { id: task.id }, note: { state: "dismissed", convertedToTaskId: task.id } });
  expect(ctx.repos.tasks.select("kind = 'edit'")).toHaveLength(1);
});

it("keeps delayed edit and timed-note requests on their originating mix", async () => {
  const { ctx } = app;
  const first = await createNote(ctx, localUser(ctx), project.id, { time: 0, text: "Check this" });
  const post = (path: string, body: object) => app.app.request(`/api/projects/${project.id}/${path}`, {
    method: "POST", headers: { Authorization: `Bearer ${accessToken(ctx)}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const version = first.note.version;
  expect((await post("branches", { name: "Short", from: version, expectedHead: version, expectedBranch: "main" })).status).toBe(200);
  const sent = await post("tasks", { agent: "claude", instruction: "Remove the pause", context: { branch: "main", version } });
  expect(await sent.json()).toMatchObject({ task: { context: { branch: "main", version } } });
  const timed = await post("notes", { time: 4, text: "Remove the pause", assignTo: "claude", branch: "main", version });
  expect(await timed.json()).toMatchObject({ task: { context: { branch: "main", time: 4, version } } });
  expect(ctx.repos.projects.header(project.id)?.branch).toBe("Short");
});

it("accepts /speech/warm immediately with 204 whether transcription is configured or off", async () => {
  const res = await app.app.request("/api/speech/warm", {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken(app.ctx)}` },
  });
  expect(res.status).toBe(204);
});

it.each(["preview", "final"])("keeps local %s audio on the editor's computer when settings change", async phase => {
  const { ctx } = app;
  ctx.env.openaiKey = "unused-fixture";
  ctx.repos.settings.update({ transcription: { provider: "openai" } });
  const upload = vi.spyOn(OpenAIProvider.prototype, "transcribe");
  const form = new FormData();
  form.append("audio", new Blob(["fixture audio"]), "voice.webm");
  const response = await app.app.request("/api/speech/local/" + phase, {
    method: "POST", headers: { Authorization: "Bearer " + editorToken(ctx) }, body: form,
  });
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ error: { code: "local_dictation_changed" } });
  expect(upload).not.toHaveBeenCalled();
});

it("restricts both local readings to the editor and keeps previews separate from final dictation", async () => {
  const { ctx } = app;
  Object.assign(ctx, { whisperCli: "whisper-cli", whisperCliBundled: true });
  ctx.repos.settings.update({ transcription: { provider: "whispercpp", localModel: "whispercpp" } });
  const local = vi.spyOn(WhisperCppProvider.prototype, "transcribe").mockResolvedValue({
    segments: [{ id: "s1", start: 0, end: 1, text: "Lower the music.", words: [] }],
  });
  const send = (token: string, phase: string) => {
    const form = new FormData();
    form.append("audio", new Blob(["fixture audio"]), "voice.webm");
    return app.app.request("/api/speech/local/" + phase, { method: "POST", headers: { Authorization: "Bearer " + token }, body: form });
  };
  for (const phase of ["preview", "final"]) {
    expect((await send(accessToken(ctx), phase)).status).toBe(409);
    expect(await (await send(editorToken(ctx), phase)).json()).toEqual({ text: "Lower the music." });
  }
  expect(local.mock.calls.map(([input]) => !!input.preview)).toEqual([true, false]);
});
