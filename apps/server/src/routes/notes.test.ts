import { existsSync } from "node:fs";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createProject, timelineFromKeepRanges, type Note, type Project } from "@scarlet/timeline";
import type { Task } from "@scarlet/shared";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken, localUser } from "../auth.js";
import { sweepLeftovers } from "../services/leftovers.js";
import { createNote } from "../services/notes.js";
import { storeVersion } from "../services/timeline.js";
import { OpenAIProvider } from "../transcribe/openai.js";
import { voiceForm } from "./notes.js";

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

type Sent = { note?: Note; task?: Task; error?: { code: string; message: string } };

/** Send a recording as a voice note: to an agent as a request when `assignTo` is given, otherwise kept as a note. */
async function voice(assignTo?: string, clipIds?: string, signal?: AbortSignal): Promise<{ status: number; body: Sent }> {
  const form = new FormData();
  form.append("audio", new Blob(["testing"], { type: "audio/wav" }), "voice.wav");
  form.append("time", "1");
  if (assignTo) form.append("assignTo", assignTo);
  if (clipIds !== undefined) form.append("clipIds", clipIds);
  const res = await app.app.request(`/api/projects/${project.id}/notes/voice`, {
    method: "POST", headers: { Authorization: `Bearer ${accessToken(app.ctx)}` }, body: form, signal,
  });
  return { status: res.status, body: await res.json() as Sent };
}

const recordings = () => readdir(app.ctx.paths.notes(project.id));
const saved = () => ({ notes: app.ctx.repos.notes.select().length, tasks: app.ctx.repos.tasks.select("kind != 'learning_check'").length });

it("bounds streamed recordings and metadata before storing a note and keeps both supported clip ID formats", async () => {
  const form = new FormData();
  form.append("audio", new Blob(["fixture audio"]), "test.wav");
  const encoded = new Response(form);
  const raw = new Request("http://localhost/speech", { method: "POST", body: await encoded.arrayBuffer(),
    headers: { "content-type": encoded.headers.get("content-type")!, "content-length": "1" } });
  await expect(voiceForm(raw, 8)).rejects.toMatchObject({ status: 413 });
  expect((await voice(undefined, "x".repeat(65537))).status).toBe(413);
  expect((await voice(undefined, "[1]")).status).toBe(400);
  expect(saved()).toEqual({ notes: 0, tasks: 0 });
  for (const clipIds of ['["one","two"]', "one,two"]) {
    expect((await voice(undefined, clipIds)).body.note?.clipIds).toEqual(["one", "two"]);
  }
});

it("refuses a voice request it has no words for, and still keeps a voice note that isn't sent to an agent", async () => {
  // Transcription is off: there is nothing to send Scarlet, and the recording isn't left behind.
  const off = await voice("claude");
  expect(off.status).toBe(400);
  expect(off.body.error).toMatchObject({ code: "transcription_not_configured", message: expect.stringMatching(/Settings/) });
  expect(saved()).toEqual({ notes: 0, tasks: 0 });
  expect(await recordings()).toEqual([]);

  // A note the editor keeps for themselves has its recording, so the placeholder stands in for the words.
  const kept = await voice();
  expect(kept.status).toBe(201);
  expect(kept.body.note).toMatchObject({ text: "[voice note — transcription not configured]", state: "open" });
  expect(kept.body.task).toBeUndefined();
  expect(await recordings()).toEqual([kept.body.note!.audioPath]);

  // Transcription is on but fails: the same, with the reason.
  app.ctx.env.openaiKey = "unused-fixture";
  app.ctx.repos.settings.update({ transcription: { provider: "openai" } });
  const transcribe = vi.spyOn(OpenAIProvider.prototype, "transcribe").mockRejectedValue(new Error("upstream said no"));
  const failed = await voice("claude");
  expect(failed.status).toBe(400);
  // The provider's own sentence, not wrapped in another.
  expect(failed.body.error).toMatchObject({ code: "transcription_failed", message: "upstream said no" });
  expect(saved()).toEqual({ notes: 1, tasks: 0 });
  expect(await recordings()).toHaveLength(1);
  const keptFailed = await voice();
  expect(keptFailed.status).toBe(201);
  expect(keptFailed.body.note?.text).toBe("[voice note — transcription failed: upstream said no]");
  expect(keptFailed.body.task).toBeUndefined();

  // With words, the request goes to the agent as what was said.
  transcribe.mockResolvedValue({ segments: [{ start: 0, end: 1, text: "Trim the intro" }] });
  const heard = await voice("claude");
  expect(heard.status).toBe(201);
  expect(heard.body.task).toMatchObject({ kind: "note", agent: "claude", instruction: "Trim the intro" });
  expect(saved()).toEqual({ notes: 3, tasks: 1 });
  // What the editor said is read as a dictation, which a CPU-only computer reads with the smaller model.
  expect(transcribe).toHaveBeenLastCalledWith(expect.objectContaining({ dictation: true }));
});

it("refuses a dictated request when its mix name was reused on the same timeline while transcribing", async () => {
  const path = `/projects/${project.id}/branches`;
  expect((await send(app, "POST", path, { name: "Backup", switch: false })).status).toBe(201);
  const original = app.ctx.repos.projects.header(project.id)!;
  expect(original.branchId).toBeTruthy();
  app.ctx.env.openaiKey = "fixture";
  app.ctx.repos.settings.update({ transcription: { provider: "openai" } });
  let finish = () => {};
  const heard = new Promise<void>(resolve => { finish = resolve; });
  const transcribe = vi.spyOn(OpenAIProvider.prototype, "transcribe").mockImplementation(async () => {
    await heard;
    return { segments: [{ start: 0, end: 1, text: "Remove the opening line." }] };
  });
  // A legacy voice client supplies neither a mix id nor a name.
  const pending = voice("claude");
  try {
    await vi.waitFor(() => expect(transcribe).toHaveBeenCalled());
    expect((await send(app, "DELETE", path + "/main")).status).toBe(200);
    expect((await send(app, "POST", path, { name: "main", from: null, expectedHead: original.head, expectedBranch: "Backup" })).status).toBe(200);
    const current = app.ctx.repos.projects.header(project.id)!;
    expect(current).toMatchObject({ branch: original.branch, head: original.head });
    expect(current.branchId).not.toBe(original.branchId);
  } finally {
    finish();
  }
  expect(await pending).toMatchObject({ status: 409, body: { error: { code: "branch_changed" } } });
  expect(saved()).toEqual({ notes: 0, tasks: 0 });
  expect(await recordings()).toEqual([]);
});

it("keeps recorded source notes on their file in the editor’s own words", async () => {
  const { ctx } = app;
  ctx.repos.projects.putMedia(project.id, { id: "camera", name: "Camera", path: "cam.mp4", kind: "video", duration: 30 }, "ready");
  ctx.env.openaiKey = "unused-fixture";
  ctx.repos.settings.update({ transcription: { provider: "openai" } });
  vi.spyOn(OpenAIProvider.prototype, "transcribe").mockResolvedValue({ segments: [{ start: 0, end: 1, text: "Great laugh here." }] });
  const form = new FormData();
  form.append("audio", new Blob(["testing"]), "voice.wav");
  form.append("time", "12");
  form.append("mediaId", "camera");
  const record = () => app.app.request(`/api/projects/${project.id}/notes/voice`, {
    method: "POST", headers: { Authorization: `Bearer ${accessToken(ctx)}` }, body: form,
  });
  const response = await record();
  expect(response.status).toBe(201);
  expect(await response.json()).toMatchObject({ note: { mediaId: "camera", time: 12, text: "Great laugh here." } });
  form.append("assignTo", "claude");
  expect((await record()).status).toBe(400);
  expect(saved()).toEqual({ notes: 1, tasks: 0 });
  expect(await recordings()).toHaveLength(1);

  // A recording sent as a request carries the selected skills just like a typed request.
  form.delete("mediaId");
  form.append("skillIds", '["trim"]');
  expect(await (await record()).json()).toMatchObject({ task: { context: { skillIds: ["trim"] } } });
});

it("keeps every saved note's recording through the next start's sweep, in the Trash too, and removes one no note in its project names", async () => {
  const kept = (await voice()).body.note!;
  app.ctx.env.openaiKey = "unused-fixture";
  app.ctx.repos.settings.update({ transcription: { provider: "openai" } });
  const transcribe = vi.spyOn(OpenAIProvider.prototype, "transcribe").mockRejectedValue(new Error("upstream said no"));
  const failed = (await voice()).body.note!;
  transcribe.mockResolvedValue({ segments: [{ start: 0, end: 1, text: "Trim the intro" }] });
  const heard = (await voice("claude")).body.note!;
  const named = [kept, failed, heard].map(note => note.audioPath!).sort();
  // A recording no note names, and another project's file under the name of this one's recording.
  const orphan = join(app.ctx.paths.notes(project.id), "note_orphan0000000.wav");
  await writeFile(orphan, "fixture");
  const other = app.ctx.repos.projects.insert(createProject("Other fixture"));
  app.ctx.paths.ensureProject(other.id);
  const borrowed = join(app.ctx.paths.notes(other.id), kept.audioPath!);
  await writeFile(borrowed, "fixture");
  const later = Date.now() + 2 * 86_400_000;
  expect(sweepLeftovers(app.ctx, later)).toBe(2);
  expect((await recordings()).sort()).toEqual(named);
  expect(existsSync(orphan)).toBe(false);
  expect(existsSync(borrowed)).toBe(false);
  // A project in the Trash keeps its notes until it is removed for good, so their recordings stay too.
  await trash();
  expect(sweepLeftovers(app.ctx, later)).toBe(0);
  expect((await recordings()).sort()).toEqual(named);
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

const send = (engine: ScarletApp, method: string, path: string, body?: object) => engine.app.request(`/api${path}`, {
  method, body: body && JSON.stringify(body), headers: { Authorization: `Bearer ${accessToken(engine.ctx)}`, "content-type": "application/json" },
});
const trash = async (engine = app) => expect((await send(engine, "DELETE", `/projects/${project.id}`)).status).toBe(200);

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
