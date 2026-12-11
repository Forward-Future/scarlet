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
    expect(measured.soundLevels).toBeDefined();
    expect(measured.soundLevels).toEqual(fileInfo!.soundLevels);
  }
});

it("reports digital silence and rejects invalid versions and ranges", async () => {
  expect(await read("mix_loudness", { from: 5.2, to: 6 })).toMatchObject({
    state: "ready", silent: true, loudest: null, truePeakDbtp: null, integratedLufs: null,
    soundLevels: { roomToneDbfs: null, hissDbfs: null, speechDbfs: null, snrDb: null },
  });
  for (const args of [{ from: -1 }, { from: 1, to: 1.001 }, { from: 3, to: 2 }, { to: 7 }, { version: "missing" }]) {
    expect((await editor.callTool({ name: "mix_loudness", arguments: args })).isError).toBe(true);
  }
});

it("fits noise reduction to a quiet microphone and checks the leveled result without a video render", async () => {
  const { ctx } = workspace;
  await ffmpeg(["-f", "lavfi", "-i", "anoisesrc=color=white:amplitude=0.0017:r=48000:d=9:seed=21",
    "-f", "lavfi", "-i", "aevalsrc='0.055*between(mod(t,3),0.6,2.4)*sin(2*PI*155*t)*(1+0.6*sin(2*PI*5*t))*(0.8+0.3*sin(2*PI*700*t))':s=48000:d=9",
    "-filter_complex", "amix=inputs=2:normalize=0", "-c:a", "pcm_s24le", "-ac", "1", "-y", join(ctx.paths.media(projectId), "mic.wav")]);
  const mic = ctx.repos.projects.putMedia(projectId, { id: "mic", name: "Mic", path: "mic.wav",
    kind: "audio", hasAudio: true, duration: 9 }, "ready");
  await getWaveform(ctx, { ...mic, projectId });
  const invalid = await editor.callTool({ name: "media_profile", arguments: {
    mediaId: "mic", noiseReduction: { targetLufs: -14, gainDb: 5 },
  } });
  expect(invalid.isError).toBe(true);
  const profile = await read("media_profile", { mediaId: "mic", noiseReduction: {} });
  expect(profile.noiseReduction).toMatchObject({ effect: { type: "denoise", enabled: true } });
  const { effect, source, gainDb } = profile.noiseReduction;
  expect(gainDb).toBeCloseTo(-14 - profile.loudness.integratedLufs, 1);
  expect(effect.params.noiseFloor).toBeCloseTo(source.roomToneDbfs + 8, 1);
  expect(effect.params.amount).toBeGreaterThan(12);
  expect((await read("media_profile", { mediaId: "mic", noiseReduction: {} })).noiseReduction).toEqual(profile.noiseReduction);
  expect(await read("media_profile", { mediaId: "mic" })).not.toHaveProperty("noiseReduction");
  expect((await read("media_profile", { mediaId: "mic", noiseReduction: { gainDb: 0, targetHissDbfs: -60 } }))
    .noiseReduction.effect).toBeNull();
  const level = async (clean: boolean) => {
    const timeline = emptyTimeline(projectId);
    timeline.tracks[1]!.clips = [makeMediaClip("mic", 0, 9, 0)];
    timeline.tracks[1]!.effects = clean ? [effect] : [];
    timeline.audioEffects = [{ type: "loudnorm", params: { i: -14 }, enabled: true }];
    const version = storeVersion(ctx, projectId, timeline, { parent: edit.version }).version;
    return read("mix_loudness", { version });
  };
  const before = await level(false), after = await level(true);
  expect(before.integratedLufs).toBeCloseTo(-14, 0);
  expect(after.integratedLufs).toBeCloseTo(-14, 0);
  expect(before.soundLevels.hissDbfs).toBeGreaterThan(-52);
  expect(after.soundLevels.hissDbfs).toBeLessThan(-64);
  expect(after.soundLevels.roomToneDbfs).toBeLessThan(-62);
  expect(after.soundLevels.snrDb).toBeGreaterThan(before.soundLevels.snrDb + 15);
  expect(Math.abs(after.soundLevels.speechDbfs - before.soundLevels.speechDbfs)).toBeLessThan(2);
  expect((await read("mix_loudness", {})).version).toBe(edit.version);
});
