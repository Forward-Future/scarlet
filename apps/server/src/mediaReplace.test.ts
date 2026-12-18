import { copyFile, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createScarletMcpServer } from "@scarlet/mcp";
import { agentCapabilities, ScarletClient } from "@scarlet/shared";
import { createProject, emptyTimeline, makeMediaClip, type Timeline } from "@scarlet/timeline";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createApp, type ScarletApp } from "./app.js";
import { editorToken, publishDesktopSession } from "./auth.js";
import { ffmpeg } from "./render/ffmpeg.js";
import { storeVersion } from "./services/timeline.js";

let root: string, app: ScarletApp, projectId: string, base: Timeline, path: string;
let api: ScarletClient, editor: ScarletClient, client: Client;
const fetch: typeof globalThis.fetch = async (input, init) => app.app.request(input, init);

async function connect(allowProjectSwitch: boolean, resultChars?: number) {
  const server = createScarletMcpServer(api, { projectId, allowProjectSwitch,
    capabilities: { ...agentCapabilities("external"), resultChars }, author: { type: "agent", name: "Fixture" }, fetch });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const c = new Client({ name: "take-replacement-test", version: "1" });
  await c.connect(b);
  return c;
}

async function take(id: string, text: string, start: number, step: number) {
  const words = text.split(" ").map((text, i) => ({ text, start: start + i * step, end: start + (i + 1) * step }));
  const name = id + ".wav";
  const { ctx } = app;
  await copyFile(path, join(ctx.paths.media(projectId), name));
  ctx.repos.projects.putMedia(projectId, { id, name, path: name, kind: "audio", hasAudio: true, duration: 8, transcriptId: "t_" + id }, "ready");
  ctx.repos.transcripts.put({ id: "t_" + id, projectId, mediaId: id,
    segments: [{ id: "line", text, start, end: words.at(-1)!.end, words }] });
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "scarlet-replace-")));
  path = join(root, "New narration.wav");
  await ffmpeg(["-f", "lavfi", "-i", "sine=d=8", path]);
  const dataDir = join(root, "library");
  app = createApp({ dataDir, env: {}, log: () => {} });
  const { ctx } = app;
  ctx.repos.settings.update({ transcription: { provider: "none" } });
  projectId = ctx.repos.projects.insert(createProject("Narration")).id;
  ctx.paths.ensureProject(projectId);
  await take("original", "mix colors then paint outlines", 1, 1);
  const timeline = emptyTimeline(projectId);
  timeline.tracks[1]!.clips = [
    makeMediaClip("original", 1, 3, 0, { id: "mix", volume: 0.7 }),
    makeMediaClip("original", 4, 6, 2, { id: "paint" }),
  ];
  base = storeVersion(ctx, projectId, timeline, { parent: null });
  ctx.repos.projects.initializeHead(projectId, null, base.version);
  publishDesktopSession(ctx, 41001);
  const { token } = JSON.parse(await readFile(join(dataDir, "desktop-session.json"), "utf8"));
  api = new ScarletClient({ baseUrl: "https://fixture.test", token, fetch });
  editor = new ScarletClient({ baseUrl: "https://fixture.test", token: editorToken(ctx), fetch });
  client = await connect(true);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await client?.close();
  await app?.ctx.close();
  if (root) await rm(root, { recursive: true, force: true });
});

const replace = (args: Record<string, unknown>) => client.callTool({
  name: "media_replace", arguments: { mediaId: "original", align: "none", ...args },
}) as Promise<CallToolResult>;

function result(reply: CallToolResult) {
  const text = reply.content.find(c => c.type === "text")?.text ?? "";
  expect(reply.isError, text).toBeFalsy();
  return JSON.parse(text);
}

it("only offers replacement as a write in standalone sessions", async () => {
  const fixed = await connect(false);
  try {
    expect((await fixed.listTools()).tools.some(tool => tool.name === "media_replace")).toBe(false);
    expect((await client.listTools()).tools.find(tool => tool.name === "media_replace")?.annotations?.readOnlyHint).toBe(false);
  } finally {
    await fixed.close();
  }
});

it("proposes just the matched words and keeps the old edit intact until the editor accepts", async () => {
  await take("new", "Mix colors", 2, 1.5);
  const saved = result(await replace({ newMediaId: "new", align: "transcript" }));
  expect(saved).toMatchObject({
    newMediaId: "new", state: "ready", fromVersion: base.version,
    matched: [{ clipId: "mix" }], unmatched: [{ clipId: "paint", reason: expect.any(String) }],
  });
  expect((await editor.timeline(projectId)).timeline.version).toBe(base.version);
  await editor.approveChange(saved.changeId);
  const { timeline } = await editor.timeline(projectId);
  const [mix, paint] = base.tracks[1]!.clips;
  expect(timeline.tracks[1]!.clips).toEqual([{ ...mix, mediaId: "new", sourceIn: 2, sourceOut: 5, speed: 1.5 }, paint]);
});

it("imports only after permission, proposes every use and leaves both recordings available after rejection", async () => {
  const prepare = vi.spyOn(ScarletClient.prototype, "prepareMedia");
  const replacing = replace({ path });
  const headers = { Authorization: "Bearer " + editorToken(app.ctx), "Content-Type": "application/json" };
  const request = await vi.waitFor(async () => {
    const response = await app.app.request("/api/media-import-access", { headers });
    const { pending } = await response.json() as { pending: { id: string; projectId: string }[] };
    expect(pending[0]).toMatchObject({ projectId, files: ["New narration.wav"] });
    return pending[0]!;
  }, { timeout: 5000, interval: 10 });
  expect(app.ctx.repos.projects.listMedia(projectId)).toHaveLength(1);
  const grant = await app.app.request("/api/media-import-access/requests/" + request.id, {
    method: "POST", headers, body: JSON.stringify({ decision: "once" }),
  });
  expect(grant.ok).toBe(true);
  const saved = result(await replacing);
  expect(saved).toMatchObject({ state: "ready", matched: [{ clipId: "mix" }, { clipId: "paint" }], unmatched: [] });
  const preview = await editor.timeline(projectId, saved.toVersion);
  expect(preview.timeline.tracks[1]!.clips).toEqual(base.tracks[1]!.clips.map(c => ({ ...c, mediaId: saved.newMediaId })));
  await editor.rejectChange(saved.changeId);
  expect((await editor.timeline(projectId)).timeline.version).toBe(base.version);
  const media = app.ctx.repos.projects.listMedia(projectId);
  expect(media.map(m => m.id).sort()).toEqual(["original", saved.newMediaId].sort());
  expect(media.find(m => m.id === "original")?.path).toBe("original.wav");
  expect(prepare).not.toHaveBeenCalledWith(projectId, expect.any(String), "transcript");
});

it("suggests a replacement once when its call was stopped after that and is made again", async () => {
  await take("new", "Mix colors", 2, 1.5);
  const stop = new AbortController(), save = ScarletClient.prototype.proposeChangeSummary;
  vi.spyOn(ScarletClient.prototype, "proposeChangeSummary").mockImplementationOnce(async function (this: ScarletClient, ...args) {
    const saved = await save.apply(this, args);
    stop.abort("Stopped");
    return saved;
  });
  await expect(client.callTool({ name: "media_replace", arguments: { mediaId: "original", align: "none", newMediaId: "new" } }, undefined, { signal: stop.signal })).rejects.toThrow("Stopped");
  const again = result(await replace({ newMediaId: "new" }));
  expect((await editor.changes(projectId)).changes.map(c => c.id)).toEqual([again.changeId]);
});

it("reports a take with no matching words without creating a change", async () => {
  await take("other", "different script", 0, 1);
  expect(result(await replace({ newMediaId: "other", align: "transcript" }))).toMatchObject({
    newMediaId: "other", matched: [], unmatched: [{ clipId: "mix" }, { clipId: "paint" }],
  });
  expect((await editor.changes(projectId)).changes).toEqual([]);
});

it("refuses ambiguous inputs and a stale timeline before asking for file access", async () => {
  const imported = vi.spyOn(ScarletClient.prototype, "importLocalMedia").mockRejectedValue(new Error("Unexpected import"));
  expect((await replace({})).isError).toBe(true);
  expect((await replace({ path, newMediaId: "other" })).isError).toBe(true);
  expect((await client.callTool({ name: "timeline_get", arguments: {} })).isError).toBeFalsy();
  const { ctx } = app;
  const newer = storeVersion(ctx, projectId, { ...base, name: "Edited" }, { parent: base.version });
  ctx.repos.projects.initializeHead(projectId, base.version, newer.version);
  const stale = await replace({ path });
  expect(stale.isError).toBe(true);
  expect(stale.content).toContainEqual(expect.objectContaining({ text: expect.stringContaining("timeline_get") }));
  expect(imported).not.toHaveBeenCalled();
  expect((await editor.changes(projectId)).changes).toEqual([]);
  expect((await editor.timeline(projectId)).timeline.version).toBe(newer.version);
});

it("never starts transcription or proposes a replacement with missing or unfinished word timings", async () => {
  const { projects, transcripts } = app.ctx.repos;
  const prepare = vi.spyOn(ScarletClient.prototype, "prepareMedia");
  await take("new", "Mix colors", 2, 1.5);
  transcripts.put({ ...transcripts.get("t_new")!, aligning: { through: 1 } });
  const unfinished = await replace({ newMediaId: "new", align: "transcript" });
  expect(unfinished.isError).toBe(true);
  expect(unfinished.content).toContainEqual(expect.objectContaining({ text: expect.stringContaining("newMediaId new") }));
  const settled = transcripts.get("t_new")!;
  transcripts.put({ ...settled, aligning: undefined, segments: settled.segments.map(segment => ({ ...segment, words: [] })) });
  const untimed = await replace({ newMediaId: "new", align: "transcript" });
  expect(untimed.isError).toBe(true);
  expect(untimed.content).toContainEqual(expect.objectContaining({ text: expect.stringContaining("transcribe again") }));
  projects.putMedia(projectId, { ...projects.getMedia("new")!, transcriptId: undefined }, "ready");
  transcripts.remove("t_new");
  expect((await replace({ newMediaId: "new", align: "transcript" })).isError).toBe(true);
  expect(prepare).not.toHaveBeenCalledWith(projectId, expect.any(String), "transcript");
  expect((await editor.tasks(projectId)).tasks).toEqual([]);
  expect((await editor.changes(projectId)).changes).toEqual([]);
});

it("refuses the original take and an incompatible replacement without modifying the edit", async () => {
  await ffmpeg(["-f", "lavfi", "-i", "color=s=16x16", "-frames:v", "1", "-threads", "1", join(app.ctx.paths.media(projectId), "art.png")]);
  app.ctx.repos.projects.putMedia(projectId, { id: "still", name: "art.png", kind: "image", path: "art.png" }, "ready");
  expect((await replace({ newMediaId: "original" })).isError).toBe(true);
  const wrongKind = await replace({ newMediaId: "still" });
  expect(wrongKind.isError).toBe(true);
  expect(wrongKind.content).toContainEqual(expect.objectContaining({ text: expect.stringContaining("audio") }));
  expect((await editor.changes(projectId)).changes).toEqual([]);
  expect((await editor.timeline(projectId)).timeline.version).toBe(base.version);
});

it("sets aside a doubled voice and still proposes the other clip", async () => {
  await take("new", "mix colors then paint outlines", 1, 1);
  const timeline = structuredClone(base);
  timeline.tracks.push({ ...timeline.tracks[1]!, id: "extra", clips: [makeMediaClip("new", 1, 3, 0, { id: "layer" })] });
  const layered = storeVersion(app.ctx, projectId, timeline, { parent: base.version });
  app.ctx.repos.projects.initializeHead(projectId, base.version, layered.version);
  const proposal = result(await replace({ newMediaId: "new" }));
  expect(proposal).toMatchObject({ matched: [{ clipId: "paint" }],
    unmatched: [{ clipId: "mix", reason: expect.stringMatching(/twice/) }] });
  const { timeline: preview } = await editor.timeline(projectId, proposal.toVersion);
  expect(preview.tracks[1]!.clips).toMatchObject([{ mediaId: "original" }, { mediaId: "new" }]);
});

it("pages a long report without saving twice", async () => {
  await take("new", "mix colors", 1, 1);
  const timeline = structuredClone(base);
  timeline.tracks[1]!.clips = Array.from({ length: 16 }, (_, i) => makeMediaClip("original", 1, 3, 2 * i, { id: "mix" + i }));
  const long = storeVersion(app.ctx, projectId, timeline, { parent: base.version });
  app.ctx.repos.projects.initializeHead(projectId, base.version, long.version);
  await client.close();
  client = await connect(true, 720);
  const first = result(await replace({ newMediaId: "new" }));
  expect(first).toMatchObject({ matchedCount: 16, nextCursor: expect.any(String) });
  const all = [...first.matched];
  let page = first;
  while (page.nextCursor && all.length < 16) {
    page = result(await replace({ reportCursor: page.nextCursor }));
    expect(page.changeId).toBe(first.changeId);
    expect(page.matched.length).toBeGreaterThan(0);
    all.push(...page.matched);
  }
  expect(all.map(c => c.clipId)).toEqual(timeline.tracks[1]!.clips.map(c => c.id));
  expect(page.nextCursor).toBeUndefined();
  expect((await editor.changes(projectId)).changes).toHaveLength(1);
});
