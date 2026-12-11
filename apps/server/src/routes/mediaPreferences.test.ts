import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createScarletMcpServer } from "@scarlet/mcp";
import { ScarletClient, TASK_HEADER } from "@scarlet/shared";
import { createProject } from "@scarlet/timeline";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createApp, type ScarletApp } from "../app.js";
import * as transcribe from "../transcribe/index.js";
import { editorToken, publishDesktopSession } from "../auth.js";

let app: ScarletApp, root: string, project: string, editor: ScarletClient, external: ScarletClient, tools: Client;
const access = "/media-import-access";
const pending = async () => (await editor.get<{ pending: { id: string }[] }>(access)).pending;
const prompt = () => vi.waitFor(async () => {
  const [request] = await pending();
  expect(request).toBeDefined();
  return request!;
}, { timeout: 2000, interval: 10 });
const answer = (id: string, decision = "once", by = editor) => by.post(access + "/requests/" + id, { decision });
const update = (body: unknown, init?: RequestInit) => external.request("POST", `/projects/${project}/media-preferences`, body, init);
const host = (loggedIn: boolean) => editor.post("/hosts/register", { name: "Studio", platform: "macOS",
  agents: [{ id: "codex", loggedIn, installed: true, model: "example",
    modelOptions: { example: { efforts: [], speeds: [], inputModalities: ["image", "audio"] } } }] });

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "scarlet-preferences-"));
  app = createApp({ dataDir: root, env: {}, log() {} });
  project = app.ctx.repos.projects.insert(createProject("Interview")).id;
  publishDesktopSession(app.ctx, 41001);
  const connection = { baseUrl: "https://fixture.test",
    fetch: (input: string | URL | Request, init?: RequestInit) => Promise.resolve(app.app.request(input, init)) };
  editor = new ScarletClient({ ...connection, token: editorToken(app.ctx) });
  external = new ScarletClient({ ...connection, token: JSON.parse(readFileSync(join(root, "desktop-session.json"), "utf8")).token });
  const server = createScarletMcpServer(external, { projectId: project, allowProjectSwitch: true, agent: "codex",
    author: { type: "agent", name: "Fixture" }, capabilities: { files: true, images: true, audio: false } });
  const [a, b] = InMemoryTransport.createLinkedPair();
  tools = new Client({ name: "fixture", version: "1" });
  await server.connect(a);
  await tools.connect(b);
});
afterEach(async () => {
  vi.useRealTimers();
  await tools.close();
  await app.ctx.close();
  rmSync(root, { recursive: true, force: true });
});

it("applies only the reviewed media settings through standalone MCP, with no credentials or paths in the result", async () => {
  await host(true);
  const status = await tools.callTool({ name: "scarlet_status", arguments: { sections: ["settings"] } }) as CallToolResult;
  const text = (status.content[0] as { text: string }).text;
  expect(JSON.parse(text).settings.mediaChoices).toMatchObject({
    listening: ["auto", "codex:example"], watching: ["auto", "codex:example"], imageGeneration: expect.arrayContaining(["off"]),
    transcriptionProvider: expect.not.arrayContaining(["openai"]),
  });
  const settings = { imageGeneration: "off", listening: "codex:example", watching: "codex:example" };
  const result = tools.callTool({ name: "settings_update", arguments: settings });
  const request = await prompt();
  expect(request).toMatchObject({ projectName: "Interview", preferences: { changes: [
    { label: "Hearing", before: "Automatic", after: "Codex · example" },
    { label: "Vision", before: "Automatic", after: "Codex · example" },
    { label: "Image generation", before: "Automatic", after: "Off" },
  ] } });
  expect(app.ctx.settings().imageGeneration).toBe("auto");
  await expect(answer(request.id, "once", external)).rejects.toMatchObject({ status: 403 });
  await expect(answer(request.id, "folder")).rejects.toMatchObject({ status: 403 });
  await answer(request.id);
  const reply = await result as CallToolResult;
  expect(JSON.parse((reply.content[0] as { text: string }).text)).toEqual({ saved: ["listening", "watching", "imageGeneration"], settings });
  expect(app.ctx.settings()).toMatchObject(settings);
  await expect(answer(request.id)).rejects.toMatchObject({ status: 404 });
  expect(await update(settings)).toEqual({ saved: [], settings });
  expect(await pending()).toEqual([]);
});

it("refuses unknown, unavailable, bundled and indirect changes before showing a prompt", async () => {
  for (const patch of [{}, { listening: "off" }, { watching: "no:missing" }, { imageGeneration: "gemini:fake" },
    { transcriptionProvider: "openai" }, { transcriptionProvider: "none" }, { transcription: { whisperCppPath: "/tmp" } },
    { imageGeneration: "off", remoteVideoFolders: [] }, { apiKey: "never" }]) {
    await expect(update(patch)).rejects.toMatchObject({ status: 400 });
  }
  for (const headers of [{ "x-scarlet-peer": "1" }, { [TASK_HEADER]: "tsk_local" }]) {
    await expect(update({ imageGeneration: "off" }, { headers })).rejects.toMatchObject({ status: 403 });
  }
  await expect(external.updateSettings({ imageGeneration: "off" })).rejects.toMatchObject({ status: 403 });
  await expect(external.patch("/settings", { transcription: { provider: "openai" } })).rejects.toMatchObject({ status: 403 });
  const mixed = await tools.callTool({ name: "settings_update", arguments: { imageGeneration: "off", learningChecks: false } });
  expect(mixed.isError).toBe(true);
  expect(app.ctx.settings()).toMatchObject({ imageGeneration: "auto", learningChecks: true });
  expect(await pending()).toEqual([]);
});

it("respects cancellation, refusal and changes to the editor’s choices or connected accounts", async () => {
  const controller = new AbortController();
  const first = update({ imageGeneration: "off" }, { signal: controller.signal });
  await prompt();
  controller.abort();
  await expect(first).rejects.toMatchObject({ status: 403 });
  const second = update({ imageGeneration: "off" });
  await answer((await prompt()).id, "deny");
  await expect(second).rejects.toMatchObject({ status: 403 });
  const third = update({ imageGeneration: "off" });
  const request = await prompt();
  app.ctx.repos.settings.update({ imageGeneration: "gemini:default" });
  await answer(request.id);
  await expect(third).rejects.toMatchObject({ status: 409 });
  await host(true);
  const last = update({ listening: "codex:example", imageGeneration: "off" });
  const id = (await prompt()).id;
  await host(false);
  await answer(id);
  await expect(last).rejects.toMatchObject({ status: 400 });
  expect(app.ctx.settings()).toMatchObject({ listening: "auto", imageGeneration: "gemini:default" });
  expect(await pending()).toEqual([]);
});

it("names ElevenLabs as the current cloud provider without exposing transcription hints", async () => {
  app.ctx.env.openaiKey = "test-only";
  app.ctx.repos.settings.update({ transcription: { provider: "elevenlabs", elevenLabs: { keyterms: ["Private name"] } } });
  const result = update({ transcriptionProvider: "openai" });
  const request = await prompt();
  expect(request).toMatchObject({ preferences: { cloudTranscription: true, changes: [
    { label: "Speech transcription", before: "ElevenLabs (cloud)", after: "OpenAI Whisper (cloud)" },
  ] } });
  expect(JSON.stringify(request)).not.toContain("Private name");
  await answer(request.id, "deny");
  await expect(result).rejects.toMatchObject({ status: 403 });
  expect(app.ctx.settings().transcription.provider).toBe("elevenlabs");
});

it("discloses cloud transcription and preserves local configuration without exposing it", async () => {
  app.ctx.env.openaiKey = "test-only";
  app.ctx.repos.settings.update({ transcription: { provider: "whispercpp", language: "en", whisperModelPath: root } });
  const settings = { transcriptionProvider: "openai" };
  const result = update(settings);
  const request = await prompt();
  expect(request).toMatchObject({ preferences: { cloudTranscription: true } });
  expect(JSON.stringify(request)).not.toContain(root);
  // The editor can quit immediately after clicking Apply. Keep its response pending through revalidation.
  const gate = Promise.withResolvers<void>();
  const available = transcribe.availableTranscriptionProvider;
  const check = vi.spyOn(transcribe, "availableTranscriptionProvider").mockImplementationOnce(async (...args) => {
    await gate.promise;
    return available(...args);
  });
  let answered = false;
  const approval = answer(request.id).then(() => { answered = true; });
  try {
    await vi.waitFor(() => expect(check).toHaveBeenCalled());
    expect(answered).toBe(false);
  } finally {
    gate.resolve();
    check.mockRestore();
  }
  await approval;
  expect(app.ctx.settings().transcription.provider).toBe("openai");
  expect(await result).toEqual({ saved: ["transcriptionProvider"], settings });
  expect(app.ctx.settings().transcription).toMatchObject({ provider: "openai", language: "en", whisperModelPath: root });
});

it("expires approval without saving or allowing a later click", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const result = expect(update({ imageGeneration: "off" })).rejects.toMatchObject({ status: 403 });
  const id = (await prompt()).id;
  await vi.advanceTimersByTimeAsync(45_001);
  await result;
  await expect(answer(id)).rejects.toMatchObject({ status: 404 });
  expect(app.ctx.settings().imageGeneration).toBe("auto");
});
