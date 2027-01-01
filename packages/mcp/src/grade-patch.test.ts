import { describe, expect, it, vi } from "vitest";
import { z } from "zod/v3";
import { ScarletClient } from "@scarlet/shared";
import { applyOps, emptyTimeline, makeMediaClip, makeTrack } from "@scarlet/timeline";
import { DialogueEvidence } from "./dialogue-decisions.js";
import { colorCoverage, expandGradeVariants, gradeOps, gradeVariant, proposalGrades, rememberGrade, videoSources } from "./grade-patch.js";
import { createMediaSession } from "./media-session.js";
import { createSessionErrorHelpers } from "./media-state.js";
import { registerTimelineTools } from "./timeline-tools.js";
import { json, type ToolResult } from "./tool-result.js";

const camera = { mediaId: "camera", grade: { exposure: .35, shadowRolloff: .8 } };
const old = { type: "grade", params: { warmth: -.1 }, enabled: true };
const next = { type: "grade", params: camera.grade, enabled: true };
// Old saved effects predate the defaults for newly authored audio processing.
const stack = [{ type: "voiceCleanup", params: {}, enabled: true }, old,
  { type: "loudnorm", params: {}, enabled: false }, { type: "blur", params: { radius: 4 }, enabled: true }];

function episode() {
  const tl = emptyTimeline("prj");
  tl.version = "cut_1";
  const main = tl.tracks[0]!, audio = tl.tracks[1]!;
  main.muted = true;
  main.clips = Array.from({ length: 160 }, (_, i) => makeMediaClip("camera", 10 * i, 10 * i + 8, 8 * i, {
    id: "cut" + i, effects: i === 0 ? structuredClone(stack) : i === 1 ? [{ ...old, enabled: false }] : [],
  }));
  main.clips.push(makeMediaClip("camera", 0, 10, 1280, { id: "disabled", enabled: false }));
  audio.clips = Array.from({ length: 133 }, (_, i) => makeMediaClip("camera", 10 * i, 10 * i + 8, 8 * i, { id: "sound" + i }));
  const hidden = makeTrack("video", "Original", "private");
  hidden.hidden = true;
  hidden.clips = [makeMediaClip("camera", 0, 1300, 0, { id: "original" })];
  const overlays = makeTrack("video", "Overlays", "v2");
  overlays.clips = Array.from({ length: 21 }, (_, i) => makeMediaClip("graphic", 0, 2, 60 * i, { id: "graphic" + i }));
  overlays.clips.push(makeMediaClip("camera", 30, 38, 4, { id: "inset", speed: 2 }),
    { kind: "color", id: "solid", timelineIn: 20, timelineOut: 21, enabled: true, color: "#000000", opacity: 1 });
  overlays.clips.sort((a, b) => a.timelineIn - b.timelineIn);
  tl.tracks.push(hidden, overlays);
  return tl;
}

function tools(tl = episode()) {
  const client = new ScarletClient({ baseUrl: "http://127.0.0.1:4199", token: "test", fetch: async input => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.pathname.endsWith("/timeline")) return Response.json({ timeline: tl });
    if (url.pathname.endsWith("/prj")) return Response.json({ project: { head: tl.version, media: [], settings: { fps: 30 } } });
    throw new Error("Unexpected request " + url.pathname);
  } });
  const errors = createSessionErrorHelpers();
  const session = createMediaSession({ client, projectId: tl.projectId, errors, evidence: new DialogueEvidence(),
    postEvent: async () => ({ posted: true }) });
  const handlers = new Map<string, (args: unknown) => Promise<ToolResult>>();
  const propose = vi.fn(async () => ({ result: json({}) }));
  registerTimelineTools({
    client, projectId: tl.projectId, session, errors, authoring: undefined,
    caps: { plan: false, images: false, files: false, audio: false, resultChars: 450 },
    useStagedCut: vi.fn(), readApprovedExample: vi.fn(),
    tool(name, _description, shape, handler) {
      handlers.set(name, args => handler(z.object(shape).parse(args)));
    },
    proposePipeline: {
      projectForSave: () => session.getProject, propose: vi.fn(), proposeWithChange: propose, ripplesOnFrames: async ops => ops, recordingAreas: vi.fn(), insideShowAreas: vi.fn(), framedOn: vi.fn(),
      cutsRead: vi.fn(), briefOn: vi.fn(), insetLooks: vi.fn(), presetInsetOver: vi.fn(), presetInsetText: vi.fn(),
    },
  });
  return { session, propose, read: handlers.get("timeline_get")!, at: handlers.get("timeline_at")!, save: handlers.get("timeline_propose")! };
}

describe("the pictures a grade applies to", () => {
  it("reaches every active cut and inset of one recording without altering other pictures, audio or the original timeline", () => {
    const tl = episode(), before = structuredClone(tl);
    const ops = gradeOps(tl, camera);
    expect(ops.map(o => o.clipId)).toEqual([...Array.from({ length: 160 }, (_, i) => "cut" + i), "inset"]);
    const expected = structuredClone(tl);
    for (const track of expected.tracks) for (const clip of track.clips) {
      if (clip.kind === "media" && (clip.id.startsWith("cut") || clip.id === "inset")) clip.effects.push(next);
    }
    expect(applyOps(tl, ops).tracks).toEqual(expected.tracks);
    expect(tl).toEqual(before);
  });

  it("counts enabled grades and identifies visible layers at cuts, including retimed insets", () => {
    const tl = episode();
    const main = { trackId: "v1", mediaId: "camera", clips: 160, from: 0, to: 1280, graded: 1 };
    const graphic = { trackId: "v2", mediaId: "graphic", clips: 21, from: 0, to: 1202, graded: 0 };
    const inset = { trackId: "v2", mediaId: "camera", clipId: "inset", clips: 1, from: 4, to: 8, graded: 0 };
    expect(videoSources(tl)).toEqual([main, graphic, inset]);
    expect(colorCoverage(tl, [4, 8, 1280])).toEqual({
      at: [
        { time: 4, layers: [{ trackId: "v1", mediaId: "camera", clipId: "cut0" }, { trackId: "v2", mediaId: "camera", clipId: "inset" }] },
        { time: 8, layers: [{ trackId: "v1", mediaId: "camera", clipId: "cut1" }] },
        { time: 1280, layers: [] },
      ],
      sources: [main, inset],
    });
  });

  it("names the shot a frame shows, though its saved start is a rounding error after that frame", async () => {
    const tl = emptyTimeline("prj"), frame = 533 / (30_000 / 1001), start = 17.784433333333336;
    tl.version = "cut_1";
    tl.tracks[0]!.clips = [makeMediaClip("cool", 0, start, 0, { id: "before" }), makeMediaClip("warm", 20, 24, start, { id: "after" })];
    const { at, sources } = colorCoverage(tl, [532 / (30_000 / 1001), frame]);
    expect(at.map(row => row.layers.map(layer => layer.clipId))).toEqual([["before"], ["after"]]);
    expect(at[1]!.time).toBe(frame);
    expect(sources.map(s => s.mediaId)).toEqual(["cool", "warm"]);
    const found = JSON.parse((await tools(tl).at({ time: frame })).content[0]!.text!);
    expect(found.clips).toEqual([expect.objectContaining({ clipId: "after", sourceTime: 20 })]);
  });

  it("limits a source to one track and honors explicitly chosen video clips in order", () => {
    const tl = episode();
    expect(gradeOps(tl, { ...camera, trackId: "v2" }).map(o => o.clipId)).toEqual(["inset"]);
    const clipIds = ["cut159", "cut0", "original", "disabled"];
    expect(gradeOps(tl, { clipIds, grade: camera.grade }).map(o => o.clipId)).toEqual(clipIds);
    for (const trackId of ["a1", "private", "missing"]) expect(() => gradeOps(tl, { ...camera, trackId })).toThrow(/No enabled uses/);
    for (const id of ["missing", "sound0", "solid"]) expect(() => gradeOps(tl, { clipIds: [id], grade: camera.grade })).toThrow(/video track/);
    expect(() => gradeOps(tl, { clipIds: ["cut1", "cut1"], grade: camera.grade })).toThrow(/only once/);
    expect(() => gradeOps(tl, { ...camera, clipIds: ["cut0"] })).toThrow(/either/);
    expect(() => gradeOps(tl, { grade: camera.grade, trackId: "v1", clipIds: ["cut0"] })).toThrow(/either/);
    expect(() => gradeOps(tl, { grade: camera.grade })).toThrow(/either/);
  });

  it("replaces only the requested grade and refuses the whole group if an index is missing or points to another effect", () => {
    const tl = episode();
    const target = { clipIds: ["cut0"], grade: camera.grade, replaceGradeIndex: 1 };
    expect(gradeOps(tl, target)[0]!.patch.effects).toEqual([stack[0], next, ...stack.slice(2)]);
    expect(() => gradeOps(tl, { ...target, replaceGradeIndex: 0 })).toThrow(/replaceGradeIndex/);
    expect(() => gradeOps(tl, { ...target, clipIds: ["cut0", "cut2"] })).toThrow(/replaceGradeIndex/);
    expect(tl.tracks[0]!.clips[0]).toMatchObject({ effects: stack });
  });
});

describe("saving a private grade comparison", () => {
  it("counts bracketed mixes together with other looks and refuses ambiguous strengths", () => {
    const expand = (...variants: unknown[]) => expandGradeVariants(gradeVariant.array().parse(variants));
    const look = { name: "new", ...camera };
    const bracket = { ...look, mixes: [0, .8] };
    expect(expand(bracket, look)).toEqual([
      { ...look, grade: { ...look.grade, mix: 0 } }, { ...look, grade: { ...look.grade, mix: .8 } }, look,
    ]);
    expect(() => expand(bracket, bracket)).toThrow(/at most three/);
    expect(() => expand({ ...bracket, grade: { ...camera.grade, mix: .5 } })).toThrow(/without its own mix/);
    expect(() => expand({ ...bracket, grade: { matte: true } })).toThrow(/Matte/);
    expect(() => expand({ name: "old", previewId: "saved", mixes: [.1, .2] })).toThrow(/alongside a grade/);
    for (const mixes of [[0], [1, 1], [0, .5, 1, .6], [-.2, 0], [0, 1.2]]) {
      expect(() => expand({ ...look, mixes })).toThrow();
    }
  });

  it("pins the exact target and correction, refuses unknown, cross-session, stale and mixed-version previews", () => {
    const tl = episode(), { session } = tools(tl);
    const chosen = { ...camera, trackId: "v2" };
    const previewId = rememberGrade(session, tl.version, chosen);
    const batch = proposalGrades(session, [{ previewId }]);
    expect(batch.version).toBe(tl.version);
    expect(batch.expand(tl)).toEqual(gradeOps(tl, chosen));
    expect(() => batch.expand({ ...tl, version: "cut_2" })).toThrow(/different version/);
    expect(() => proposalGrades(session, [{ previewId }], "cut_2")).toThrow(/different timeline version/);
    expect(() => proposalGrades(tools(tl).session, [{ previewId }])).toThrow(/unavailable/);
    expect(() => proposalGrades(session, [{ previewId: "unknown" }])).toThrow(/unavailable/);
    const other = rememberGrade(session, "cut_2", chosen);
    expect(() => proposalGrades(session, [{ previewId }, { previewId: other }])).toThrow(/different timeline version/);
    expect(() => proposalGrades(session, [{ previewId, grade: { exposure: 1 } }])).toThrow();
  });

  it("evicts older comparisons without letting a saved shortcut change its correction", () => {
    const tl = episode(), { session } = tools(tl);
    const previewId = rememberGrade(session, tl.version, camera);
    const ids = Array.from({ length: 32 }, (_, i) =>
      rememberGrade(session, tl.version, { ...camera, grade: { exposure: i / 100 } }));
    expect(() => proposalGrades(session, [{ previewId }])).toThrow(/unavailable/);
    expect(proposalGrades(session, [{ previewId: ids[0] }]).expand(tl)[0]?.patch.effects.at(-1)?.params).toEqual({ exposure: 0 });
    expect(() => proposalGrades(session, [{ ...camera, grade: { exposure: 18 } }])).toThrow();
    expect(() => proposalGrades(session, [{ clipIds: [], grade: camera.grade }])).toThrow();
  });

  it("allows disjoint batches but rejects even one overlapping clip across explicit IDs, whole sources and previews", () => {
    const tl = episode(), { session } = tools(tl);
    const previewId = rememberGrade(session, tl.version, { ...camera, trackId: "v1" });
    const inset = { clipIds: ["inset"], grade: { tint: .1 } };
    expect(proposalGrades(session, [{ previewId }, inset]).expand(tl)).toEqual([
      ...gradeOps(tl, { ...camera, trackId: "v1" }), ...gradeOps(tl, inset),
    ]);
    for (const targets of [[{ previewId }, { previewId }], [camera, inset], [{ previewId }, { ...inset, clipIds: ["cut159"] }]]) {
      expect(() => proposalGrades(session, targets).expand(tl)).toThrow(/overlap/);
    }
  });

  it("limits the source list by use and sends only the previewed changes to the ordinary save pipeline", async () => {
    const tl = episode(), { session, read, save, propose } = tools(tl);
    const result = await read({ format: "sources" });
    const summary = JSON.parse(result.content.find(c => c.type === "text")!.text);
    expect(summary.sources[0]).toMatchObject({ mediaId: "camera", clips: 160 });
    expect(summary.omitted).toBe(3 - summary.sources.length);
    await expect(read({ format: "sources", from: 1 })).rejects.toThrow(/whole timeline/);
    const target = { ...camera, trackId: "v1" };
    const previewId = rememberGrade(session, tl.version, target);
    const args = { description: "Graded the camera", reason: "Show shadow detail.", grades: [{ previewId }] };
    await expect(save({ ...args, ops: [] })).rejects.toThrow(/without ops/);
    const oldPreview = rememberGrade(session, "earlier_cut", target);
    await expect(save({ ...args, fromVersion: "head", grades: [{ previewId: oldPreview }] })).rejects.toThrow(/different timeline version/);
    expect(propose).not.toHaveBeenCalled();
    await save({ ...args, fromVersion: "head" });
    expect(propose).toHaveBeenCalledOnce();
    expect(propose).toHaveBeenCalledWith(expect.objectContaining({ ops: gradeOps(tl, target) }),
      expect.objectContaining({ version: tl.version }), expect.any(Array), expect.any(Object));
  });
});
