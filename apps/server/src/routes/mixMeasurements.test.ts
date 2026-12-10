import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createScarletMcpServer } from "@scarlet/mcp";
import { ScarletClient } from "@scarlet/shared";
import { createProject, emptyTimeline, makeMediaClip, type Timeline } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken } from "../auth.js";
import { ffmpeg } from "../render/ffmpeg.js";
import { getWaveform } from "../services/waveforms.js";
import { storeVersion } from "../services/timeline.js";

let directory: string, workspace: ScarletApp, client: ScarletClient, projectId: string, edit: Timeline, raw: Timeline;
const editor = new Client({ name: "audio test", version: "1" });
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "scarlet-mix-test-"));
  workspace = createApp({ dataDir: directory, skillsSeedDir: join(directory, "empty"), env: {}, log: () => {} });
  const { ctx } = workspace;
  projectId = ctx.repos.projects.insert(createProject("Mix", { width: 160, height: 90, fps: 25 })).id;
  ctx.paths.ensureProject(projectId);
  // Two short pauses, a much louder stretch and a second of digital silence.
  await ffmpeg(["-f", "lavfi", "-i",
    "aevalsrc='sin(2*PI*440*t)*(0.05+0.4*between(t,3,4))*not(between(t,1,1.16))*not(between(t,2,2.08))*lt(t,5)':d=6:s=48000",
    "-c:a", "pcm_s16le", "-y", join(ctx.paths.media(projectId), "voice.wav")]);
  const media = ctx.repos.projects.putMedia(projectId, { id: "voice", name: "Voice", path: "voice.wav",
    kind: "audio", hasAudio: true, duration: 6 }, "ready");
  await getWaveform(ctx, { ...media, projectId });
  ctx.repos.transcripts.put({ id: "words", projectId, mediaId: media.id, segments: [
    { id: "s", text: "Stop. Then go", start: 0, end: 3, words: [
      { text: "Stop.", start: 0, end: 1 }, { text: "Then", start: 1.16, end: 2 }, { text: "go", start: 2.08, end: 3 },
    ] },
  ] });
  const timeline = emptyTimeline(projectId);
  timeline.tracks[1]!.clips = [makeMediaClip("voice", 0, 6, 0)];
  raw = storeVersion(ctx, projectId, timeline, { parent: null });
  edit = storeVersion(ctx, projectId, { ...timeline, audioEffects: [
    { type: "loudnorm", params: { i: -23 }, enabled: true }, { type: "limiter", params: { limitDb: -3 }, enabled: true },
  ] }, { parent: raw.version });
  ctx.repos.projects.initializeHead(projectId, null, edit.version);
  client = new ScarletClient({ baseUrl: "https://measurements.local", token: accessToken(ctx),
    fetch: async (input, init) => workspace.app.request(input, init) });
  const [engineSide, editorSide] = InMemoryTransport.createLinkedPair();
  const server = createScarletMcpServer(client, { projectId, author: { type: "agent", name: "Test" } });
  await server.connect(engineSide);
  await editor.connect(editorSide);
});
afterAll(async () => {
  await editor.close();
  await workspace?.ctx.close();
  if (directory) await rm(directory, { recursive: true, force: true });
});
async function read(name: string, args: Record<string, unknown>) {
  const result = await editor.callTool({ name, arguments: args }) as CallToolResult;
  const text = result.content.find(block => block.type === "text")?.text ?? "";
  expect(result.isError, text).toBeFalsy();
  return JSON.parse(text);
}

it("reads the same short pauses at all display resolutions with optional sentence evidence", async () => {
  const pauses = async (points: number, minSilence = 0.12, thresholdDb = -30) =>
    (await read("waveform_get", { mediaId: "voice", from: 0, to: 3, points, thresholdDb, minSilence })).silences;
  const expected = [{ start: 1, end: 1.16, duration: 0.16, suggestedCut: 1.08, sentenceBoundary: true }];
  for (const points of [10, 30, 400, 4000]) expect(await pauses(points)).toEqual(expected);
  expect(await pauses(10, 0.08)).toEqual([...expected, { start: 2, end: 2.08, duration: 0.08, suggestedCut: 2.04, sentenceBoundary: false }]);
  expect(await pauses(10, 0.17)).toEqual([]);
  expect(await pauses(10, 0.12, -20)).toEqual([{ start: 0, end: 3, duration: 3, suggestedCut: 1.5 }]);
});

it("checks the delivery mix before export and matches the completed video, including master effects", async () => {
  const tools = await editor.listTools();
  expect(tools.tools.find(tool => tool.name === "mix_loudness")?.annotations?.readOnlyHint).toBe(true);
  const whole = await read("mix_loudness", {});
  expect(whole).toMatchObject({ state: "ready", version: edit.version, from: 0, to: 6, silent: false });
  expect(whole.loudest.start).toBeGreaterThanOrEqual(3);
  expect(whole.loudest.end).toBeLessThanOrEqual(4);
  expect(whole.loudest.end - whole.loudest.start).toBeCloseTo(0.4);
  expect(whole.integratedLufs).toBeCloseTo(-23, 0);
  expect((await read("mix_loudness", { version: raw.version })).integratedLufs).toBeGreaterThan(whole.integratedLufs + 3);
  const part = await read("mix_loudness", { from: 2.001, to: 4.001 });
  expect(part).toMatchObject({ from: 2, to: 4, version: edit.version, silent: false });
  expect(part.loudest.start).toBeGreaterThanOrEqual(3);
  expect(await readdir(workspace.ctx.paths.renders(projectId))).toEqual([]);
  for (const [measured, range] of [[whole, undefined], [part, { start: 2, end: 4 }]] as const) {
    const { render } = await client.requestRender(projectId, { kind: "export", quality: "delivery", version: edit.version, range });
    await expect.poll(async () => (await client.render(render.id)).render.state, { timeout: 20000 }).toBe("done");
    const { fileInfo } = await client.render(render.id, true);
    expect(fileInfo?.loudness).toBeDefined();
    expect(measured).toMatchObject(fileInfo!.loudness!);
  }
});

it("reports digital silence and rejects invalid versions and ranges", async () => {
  expect(await read("mix_loudness", { from: 5.2, to: 6 })).toMatchObject({
    state: "ready", silent: true, loudest: null, truePeakDbtp: null, integratedLufs: null,
  });
  for (const args of [{ from: -1 }, { from: 1, to: 1.001 }, { from: 3, to: 2 }, { to: 7 }, { version: "missing" }]) {
    expect((await editor.callTool({ name: "mix_loudness", arguments: args })).isError).toBe(true);
  }
});
