import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createScarletMcpServer } from "@scarlet/mcp";
import { ScarletClient, type NarrationConnection, type NarrationPage } from "@scarlet/shared";
import { createProject } from "@scarlet/timeline";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken, editorToken, publishDesktopSession } from "../auth.js";
import { ffmpeg } from "../render/ffmpeg.js";
import { createTask, saveTask } from "../services/tasks.js";
import { OpenAIProvider } from "../transcribe/openai.js";
import { isPcmMonoWav } from "../util.js";

const apiKey = "key-for-this-test-only";
const fixture = { voiceId: "voice-1", modelId: "reader" };
const request = { ...fixture, text: "An original line.", name: "Studio" };
const speech = "/v1/text-to-speech/voice-1";
const logs: string[] = [];
let root: string, app: ScarletApp, project: string, editor: ScarletClient, host: ScarletClient, external: ScarletClient;
let remote: ReturnType<typeof vi.fn<typeof fetch>>;
let generate: () => Response | Promise<Response>;
let latest: string;
const sent: Record<string, unknown>[] = [];
const clients: Client[] = [];

function wave() {
  const wav = new Uint8Array(44 + 96000);
  const data = Buffer.from(wav.buffer);
  data.write("RIFF");
  data.writeUInt32LE(data.length - 8, 4);
  data.write("WAVEfmt ", 8);
  data.writeUInt32LE(16, 16);
  data.writeUInt16LE(1, 20);
  data.writeUInt16LE(1, 22);
  data.writeUInt32LE(48000, 24);
  data.writeUInt32LE(96000, 28);
  data.writeUInt16LE(2, 32);
  data.writeUInt16LE(16, 34);
  data.write("data", 36);
  data.writeUInt32LE(96000, 40);
  for (let i = 0; i < 48000; i++) data.writeInt16LE(Math.round(12000 * Math.sin(i * Math.PI / 60)), 44 + 2 * i);
  return wav;
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "scarlet-narration-test-"));
  logs.length = sent.length = 0;
  latest = "version-2";
  generate = () => new Response(wave());
  app = createApp({ dataDir: root, skillsSeedDir: join(root, "empty"), env: { OPENAI_API_KEY: "test-openai" }, log: line => logs.push(line) });
  const { ctx } = app;
  ctx.repos.settings.update({ transcription: { provider: "none" } });
  project = ctx.repos.projects.insert(createProject("Narration")).id;
  const connection = { baseUrl: "https://fixture.test", fetch: (input: string | URL | Request, init?: RequestInit) => Promise.resolve(app.app.request(input, init)) };
  editor = new ScarletClient({ ...connection, token: editorToken(ctx) });
  host = new ScarletClient({ ...connection, token: accessToken(ctx) });
  publishDesktopSession(ctx, 4141);
  const { token } = JSON.parse(await readFile(join(root, "desktop-session.json"), "utf8"));
  external = new ScarletClient({ ...connection, token });
  remote = vi.fn<typeof fetch>(async (url, init) => {
    const parsed = new URL(String(url));
    expect(parsed.origin).toBe("https://api.elevenlabs.io");
    expect(new Headers(init?.headers).get("xi-api-key")).toBe(apiKey);
    expect(init?.redirect).toBe("error");
    switch (parsed.pathname) {
      case "/v2/voices":
        return Response.json(parsed.searchParams.has("next_page_token")
          ? { voices: [{ voice_id: "voice-2", name: "Second" }], has_more: false }
          : { voices: [{ voice_id: "voice-1", name: "Studio", metadata: apiKey }], has_more: true, next_page_token: "more" });
      case "/v1/models": return Response.json([
        { model_id: "reader", name: "Reader", can_do_text_to_speech: true },
        { model_id: "transcriber", name: "Transcriber", can_do_text_to_speech: false },
      ]);
      case "/v1/pronunciation-dictionaries": return Response.json({
        pronunciation_dictionaries: [{ id: "dict", name: "Studio", latest_version_id: latest }], has_more: false,
      });
      case "/v1/pronunciation-dictionaries/dict": return Response.json({ id: "dict", latest_version_id: latest });
      case speech:
        expect(parsed.searchParams.get("output_format")).toBe("wav_48000");
        expect(init?.method).toBe("POST");
        sent.push(JSON.parse(String(init?.body)));
        return generate();
      default: throw new Error("Unexpected service call.");
    }
  });
  vi.stubGlobal("fetch", remote);
});
afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
  await app.ctx.close();
  await rm(root, { recursive: true, force: true });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  expect(logs.join("\n")).not.toContain(apiKey);
});

async function connect() {
  const result = await editor.post<{ status: NarrationConnection; voices: NarrationPage; models: NarrationPage }>("/narration/connect", { apiKey });
  expect(result.voices.items).toEqual([{ id: "voice-1", name: "Studio" }]);
  expect(result.models.items).toEqual([{ id: "reader", name: "Reader" }]);
  expect(result.status.allowExternal).toBe(false);
  expect(JSON.stringify(result)).not.toContain(apiKey);
  return result.status.revision;
}
async function enableExternal() {
  const revision = await connect();
  return editor.post<NarrationConnection>("/narration/preferences", { revision, allowExternal: true, ...fixture });
}
const scope = () => "/projects/" + project + "/narration/";
async function mcp() {
  const server = createScarletMcpServer(external, { projectId: project, allowProjectSwitch: true, author: { type: "agent", name: "Fixture" } });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "fixture", version: "1" });
  await server.connect(a);
  await client.connect(b);
  clients.push(client);
  return async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args }) as CallToolResult;
    const text = result.content.find(block => block.type === "text")?.text ?? "";
    expect(result.isError, text).toBeFalsy();
    expect(text).not.toContain(apiKey);
    return JSON.parse(text);
  };
}

it("limits credentials and paid external access to the editor’s choices on this computer", async () => {
  for (const client of [external, host]) {
    await expect(client.post("/narration/connect", { apiKey })).rejects.toMatchObject({ status: 403 });
    await expect(client.get("/narration/status")).rejects.toMatchObject({ status: 403 });
  }
  await expect(editor.request("POST", "/narration/connect", { apiKey }, { headers: { "x-scarlet-peer": "1" } })).rejects.toMatchObject({ status: 403 });
  expect(remote).not.toHaveBeenCalled();
  const revision = await connect();
  const path = join(root, "narration-auth.json");
  expect(await readFile(path, "utf8")).not.toContain(apiKey);
  if (process.platform !== "win32") expect((await stat(path)).mode & 0o077).toBe(0);
  expect(JSON.stringify(await editor.get("/narration/status"))).not.toContain(apiKey);
  await expect(external.post("/narration/preferences", { revision, allowExternal: true })).rejects.toMatchObject({ status: 403 });
  await expect(external.post(scope() + "generate", request)).rejects.toMatchObject({ status: 403 });
  await expect(external.post(scope() + "options", { list: "voices" })).rejects.toMatchObject({ status: 403 });
  expect(sent).toHaveLength(0);
  await editor.post("/narration/disconnect", { revision });
  expect(await editor.get("/narration/status")).toEqual({ connected: false });
  expect((await readdir(root)).filter(f => f.includes("narration-auth"))).toEqual([]);
});

it("lists only narration models, pages voices and resolves the latest dictionary on each MCP call", async () => {
  await enableExternal();
  const call = await mcp();
  expect(await call("narration_options", { list: "voices" })).toMatchObject({ nextCursor: "more", defaults: fixture });
  expect((await call("narration_options", { list: "voices", cursor: "more" })).items).toEqual([{ id: "voice-2", name: "Second" }]);
  expect((await call("narration_options", { list: "models" })).items).toEqual([{ id: "reader", name: "Reader" }]);
  expect((await call("narration_options", { list: "dictionaries" })).items[0]).toMatchObject({ id: "dict", latestVersion: latest });
  const args = {
    text: request.text, name: request.name,
    voiceSettings: { stability: 0.55, similarityBoost: 0.8, style: 0, speakerBoost: false, speed: 0.95 },
    pronunciationDictionaries: [{ id: "fixed", version: "version-1" }, { id: "dict", version: "latest" }],
  };
  const first = await call("narration_generate", args);
  expect(first).toMatchObject({ name: "Studio v1.wav", transcription: "unavailable", sampleRate: 48000 });
  const original = app.ctx.repos.projects.getMedia(first.mediaId)!;
  const originalPath = join(app.ctx.paths.media(project), original.path);
  expect(await isPcmMonoWav(originalPath, 48000)).toBe(true);
  expect(sent[0]).toEqual({
    text: request.text, model_id: fixture.modelId,
    voice_settings: { stability: 0.55, similarity_boost: 0.8, style: 0, use_speaker_boost: false, speed: 0.95 },
    pronunciation_dictionary_locators: [
      { pronunciation_dictionary_id: "fixed", version_id: "version-1" },
      { pronunciation_dictionary_id: "dict", version_id: "version-2" },
    ],
  });
  latest = "version-3";
  const another = await Promise.all([call("narration_generate", args), call("narration_generate", args)]);
  expect(another.map(t => t.name).sort()).toEqual(["Studio v2.wav", "Studio v3.wav"]);
  expect(another[0].pronunciationDictionaries[1].version).toBe("version-3");
  expect(new Set(app.ctx.repos.projects.listMedia(project).map(m => m.path)).size).toBe(3);
  expect(await readFile(originalPath)).toEqual(Buffer.from(wave()));
});

async function stereoTake(codec: string) {
  const file = join(root, "stereo.wav");
  await ffmpeg(["-f", "lavfi", "-i", "sine=frequency=480:sample_rate=48000:duration=1", "-ac", "2", "-c:a", codec, file]);
  const source = await readFile(file);
  generate = () => new Response(new Uint8Array(source));
  return source;
}

it.each(["pcm_s16le", "pcm_s24le", "pcm_f32le"])("keeps a stereo %s take intact after a single paid request", async codec => {
  await enableExternal();
  const source = await stereoTake(codec);
  const take = await external.post<{ mediaId: string; sampleRate: number; duration: number }>(scope() + "generate", request);
  expect(take.sampleRate).toBe(48000);
  expect(take.duration).toBeCloseTo(1);
  const media = app.ctx.repos.projects.getMedia(take.mediaId)!;
  const saved = join(app.ctx.paths.media(project), media.path);
  expect((await readFile(saved)).equals(source)).toBe(true);
  expect(await isPcmMonoWav(saved, 48000)).toBe(false);
  expect(sent).toHaveLength(1);
});

it("imports a local editing request’s take and starts its configured transcription", async () => {
  const { ctx } = app;
  await connect();
  await stereoTake("pcm_s24le");
  ctx.repos.settings.update({ transcription: { provider: "openai" } });
  vi.spyOn(ctx.speakers, "begin").mockImplementation(() => {});
  vi.spyOn(ctx.speakers, "ensure").mockResolvedValue();
  const transcribe = vi.spyOn(OpenAIProvider.prototype, "transcribe").mockResolvedValue({
    language: "es", segments: [{ id: "line", start: 0, end: 1, text: "Hola", words: [{ text: "Hola", start: 0, end: 1 }] }],
  });
  const task = saveTask(ctx, { ...createTask(ctx, { projectId: project, kind: "edit", agent: "codex",
    instruction: "Narrate this line", context: {}, createdBy: { type: "human", name: "Editor" } }), state: "running", startedAt: new Date().toISOString() });
  const run = host.forProject(project, { taskId: task.id, startedAt: task.startedAt });
  const response = await run.post<{ mediaId: string; transcription: string }>(scope() + "generate", request);
  expect(response.transcription).toBe("queued");
  await expect.poll(() => ctx.repos.projects.getMedia(response.mediaId)?.transcriptId, { timeout: 4000 }).toBeTruthy();
  expect(transcribe).toHaveBeenCalledOnce();
  expect(ctx.repos.projects.getMedia(response.mediaId)?.provenance?.taskId).toBe(task.id);
  saveTask(ctx, { ...task, state: "done" });
  await expect(run.post(scope() + "generate", request)).rejects.toMatchObject({ status: 409 });
  expect(sent).toHaveLength(1);
});

it("refuses invalid settings and malformed audio, cleans partial files and never echoes provider errors", async () => {
  await enableExternal();
  const url = scope() + "generate";
  await expect(external.post(url, { ...request, voiceId: "../wrong" })).rejects.toMatchObject({ status: 400 });
  await expect(external.post(url, { ...request, voiceSettings: { speed: 4 } })).rejects.toMatchObject({ status: 400 });
  expect(sent).toHaveLength(0);
  generate = () => new Response(apiKey, { status: 403 });
  await expect(external.post(url, request)).rejects.toMatchObject({ code: "narration_refused" });
  generate = () => new Response(wave().slice(0, 2048));
  await expect(external.post(url, request)).rejects.toMatchObject({ code: "narration_invalid" });
  const wrongRate = wave();
  Buffer.from(wrongRate.buffer).writeUInt32LE(44100, 24);
  generate = () => new Response(wrongRate);
  await expect(external.post(url, request)).rejects.toMatchObject({ code: "narration_invalid" });
  const partialFrame = wave().slice(0, -1);
  Buffer.from(partialFrame.buffer).writeUInt32LE(0xffffffff, 40);
  generate = () => new Response(partialFrame);
  await expect(external.post(url, request)).rejects.toMatchObject({ code: "narration_invalid" });
  generate = () => new Response("invalid");
  await expect(external.post(url, request)).rejects.toMatchObject({ code: "narration_invalid" });
  expect((await readdir(app.ctx.paths.tmp)).filter(path => path.startsWith("narration-"))).toEqual([]);
  expect(app.ctx.repos.projects.listMedia(project)).toEqual([]);
});

it("rechecks consent before a paid call if access changes during dictionary lookup", async () => {
  const { revision } = await enableExternal();
  remote.mockImplementationOnce(async () => {
    await editor.post("/narration/preferences", { revision, allowExternal: false });
    return Response.json({ id: "dict", latest_version_id: latest });
  });
  await expect(external.post(scope() + "generate", { ...request, pronunciationDictionaries: [{ id: "dict", version: "latest" }] }))
    .rejects.toMatchObject({ status: 403 });
  expect(sent).toHaveLength(0);
});

it("can clear saved defaults and refuses stale permission changes", async () => {
  const { revision } = await enableExternal();
  const updated = await editor.post<NarrationConnection>("/narration/preferences", { revision, allowExternal: true });
  expect(updated.voiceId).toBeUndefined();
  expect(updated.modelId).toBeUndefined();
  await expect(editor.post("/narration/preferences", { revision, ...fixture, allowExternal: true })).rejects.toMatchObject({ status: 409 });
  await expect(external.post(scope() + "generate", { text: "Missing selection" })).rejects.toMatchObject({ code: "narration_selection" });
  expect(sent).toHaveLength(0);
});

it("does not leak a key from provider metadata, persist a rejected credential or charge for a missing dictionary", async () => {
  remote.mockResolvedValueOnce(Response.json({ voices: [{ voice_id: "voice-1", name: apiKey }], has_more: false }));
  await expect(editor.post("/narration/connect", { apiKey })).rejects.toMatchObject({ code: "narration_invalid" });
  expect(await editor.get("/narration/status")).toEqual({ connected: false });
  await enableExternal();
  remote.mockResolvedValueOnce(Response.json({ id: "dict", latest_version_id: "" }));
  await expect(external.post(scope() + "generate", { ...request, pronunciationDictionaries: [{ id: "dict", version: "latest" }] }))
    .rejects.toMatchObject({ code: "narration_invalid" });
  expect(sent).toHaveLength(0);
});
