import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createScarletMcpServer } from "@scarlet/mcp";
import { resolveFfmpeg, runCapture } from "@scarlet/render";
import { ScarletClient } from "@scarlet/shared";
import { createProject, emptyTimeline, makeMediaClip } from "@scarlet/timeline";
import { createApp } from "./app.js";
import { accessToken } from "./auth.js";
import { storeVersion } from "./services/timeline.js";

it("compares independent grades privately, then proposes and rejects the chosen effects without changing the cut", async () => {
  const directory = await mkdtemp(join(tmpdir(), "scarlet-grading-"));
  const { ctx, app } = createApp({ dataDir: directory, env: {}, log: () => {} });
  const fetch: typeof globalThis.fetch = async (input, init) => app.request(input, init);
  const client = new ScarletClient({ baseUrl: "https://grade.local", token: accessToken(ctx), fetch });
  const editor = new Client({ name: "test", version: "1" });
  try {
    const { id } = ctx.repos.projects.insert(createProject("Grade", { width: 320, height: 180, fps: 25 }));
    ctx.paths.ensureProject(id);
    await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=25:d=2",
      "-c:v", "libx264", "-threads", "1", join(ctx.paths.media(id), "shot.mp4")]);
    ctx.repos.projects.putMedia(id, { id: "m", kind: "video", name: "Shot", path: "shot.mp4", hasAudio: false,
      duration: 2, fps: 25, width: 320, height: 180 }, "ready");
    const tl = emptyTimeline(id);
    const old = { type: "grade", params: { saturation: .75 }, enabled: true };
    const original = { type: "eq", params: { gain: 2 }, enabled: false };
    tl.tracks[0]!.clips = [makeMediaClip("m", .2, 1.9, 0, { id: "v", effects: [original, old] })];
    const version = storeVersion(ctx, id, tl, { parent: null }).version;
    ctx.repos.projects.initializeHead(id, null, version);
    const [engine, agent] = InMemoryTransport.createLinkedPair();
    const server = createScarletMcpServer(client, { projectId: id, agent: "codex", author: { type: "agent", name: "Editor" }, fetch });
    await server.connect(engine);
    await editor.connect(agent);
    const call = async (name: string, args: object, fails = false) => {
      const out = await editor.callTool({ name, arguments: { ...args } }) as CallToolResult;
      const first = out.content.find(c => c.type === "text")?.text ?? "";
      expect(!!out.isError, first.slice(0, 500)).toBe(fails);
      return { result: fails ? first : JSON.parse(first), images: out.content.filter(c => c.type === "image") };
    };
    const variant = { name: "brighter", clipIds: ["v"], grade: { exposure: .7, shadowRolloff: .8 }, replaceGradeIndex: 1 };
    const { result, images } = await call("color_analyze", { times: [.04, .6], reference: { mediaId: "m", times: [.24] }, variants: [variant,
      { ...variant, name: "darker", grade: { exposure: -.7 } }], pictures: true, regions: [{ name: "left", area: [0, 0, 50, 100] }] });
    expect(images).toHaveLength(6);
    const { attachment } = await client.uploadAttachment(id, new Blob([Buffer.from(images[0]!.data, "base64")], { type: "image/png" }), "look.png");
    const still = await call("color_match", { source: { version, times: [.04] }, reference: { attachmentId: attachment.id } });
    expect(still.result.before.rms).toBe(0);
    expect(still.result.effect).toBeNull();
    expect(result.version).toBe(version);
    const [bright, dark] = result.unsavedVariants;
    expect(bright.toReference.rms).toBeGreaterThan(0);
    expect(bright.sequence.meanLuma).toBeGreaterThan(result.sequence.meanLuma);
    expect(dark.sequence.meanLuma).toBeLessThan(result.sequence.meanLuma);
    expect(bright.ops[0].patch.effects).toEqual([original, { ...old, params: variant.grade }]);
    expect(bright.regions[0].frames[0].pixels).toBe(160 * 180);
    const matched = await call("color_match", { source: { version, times: [.04] }, reference: { mediaId: "m", times: [.24] } });
    expect(matched.result.sampledPixels.source).toBeGreaterThan(0);
    const track = await call("color_track", { mediaId: "m", times: [.2, .3], area: [2, 4, 40, 60] });
    expect(track.result.mask.keyframes).toHaveLength(2);
    await call("color_analyze", { times: [2] }, true);
    await call("color_analyze", { times: [.2], variants: [{ ...variant, replaceGradeIndex: 0 }] }, true);
    await call("color_analyze", { times: [.2], variants: [{ ...variant, grade: { warmth: 2 } }] }, true);
    await call("color_match", { source: { mediaId: "m", times: [.2] }, reference: { styleGuideId: "other", assetId: "missing" } }, true);
    expect((await client.changes(id)).changes).toHaveLength(0);
    expect((await client.projectInfo(id)).project.head).toBe(version);
    const sources = await call("timeline_get", { format: "sources" });
    expect(sources.result.sources).toMatchObject([{ mediaId: "m", clips: 1, graded: 1 }]);
    const across = await call("color_analyze", { times: [.04, .6], scopes: true, variants: [
      { name: "across the cut", mediaId: "m", grade: variant.grade, replaceGradeIndex: 1 },
    ] });
    const previewId = across.result.unsavedVariants[0].previewId;
    expect(previewId).toMatch(/^grade_/);
    const layer = { warmth: .2, mask: { shape: "ellipse", box: [.2, .2, .8, .8], feather: .4 } };
    const second = await call("color_analyze", { times: [.04, .6], variants: [
      { name: "repeat", previewId }, { name: "warm center", previewId, grade: layer },
    ] });
    const [repeated, layered] = second.result.unsavedVariants;
    expect(repeated.previewId).toBe(previewId);
    expect(repeated.frames).toEqual(bright.frames);
    expect(layered.previewId).not.toBe(previewId);
    expect(layered.frames).not.toEqual(repeated.frames);
    expect(layered.ops[0].patch.effects).toEqual([...bright.ops[0].patch.effects, { ...old, params: layer }]);
    await call("color_analyze", { times: [.04], variants: [{ name: "retarget", previewId, mediaId: "m" }] }, true);
    await call("color_analyze", { times: [.04], variants: [{ name: "missing grade", mediaId: "m" }] }, true);
    await call("timeline_propose", { description: "Wrong cut", intent: "requested", reason: "Check.", fromVersion: "wrong", grades: [{ previewId }] }, true);
    await call("timeline_propose", { description: "Repeated", intent: "requested", reason: "Check.", grades: [{ previewId }, { previewId }] }, true);
    expect((await client.changes(id)).changes).toHaveLength(0);
    const { result: saved } = await call("timeline_propose", { description: "Lifted the shot", reason: "Show more detail.",
      intent: "requested", grades: [{ previewId: layered.previewId }] });
    const { change } = await client.change(saved.changeId);
    const verified = await call("color_analyze", { times: [.04, .6], version: change.toVersion });
    expect(verified.result.frames).toEqual(layered.frames);
    const after = (await client.timeline(id, change.toVersion)).timeline.tracks[0]!.clips[0];
    expect(after).toEqual({ ...tl.tracks[0]!.clips[0], effects: layered.ops[0].patch.effects });
    await client.rejectChange(saved.changeId);
    const restored = await call("color_analyze", { times: [.04, .6] });
    expect(restored.result.frames).toEqual(result.frames);
  } finally {
    await editor.close();
    await ctx.close();
    await rm(directory, { recursive: true, force: true });
  }
}, 30000);
