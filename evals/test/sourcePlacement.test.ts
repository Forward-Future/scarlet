import { expect, it } from "vitest";
import { createProject, emptyTimeline, makeMediaClip, makeTrack, MediaAsset, Transform } from "../../packages/timeline/src/index.ts";
import { alignSources, joinReadingFlashes, type Piece } from "../src/sourceAlignment.ts";
import { planSourceLayout, type SourcePlacement } from "../src/sourceLayout.ts";
import { composeSources, edgeMatte, sourcePanel } from "../src/sourcePlacement.ts";

function fixture(offsets: number[]) {
  const project = createProject("test"), timeline = emptyTimeline(project.id);
  const video = timeline.tracks[0]!, sound = makeTrack("audio", "speech", video.id + "_dialogue_");
  timeline.tracks.push(sound);
  project.media.push(MediaAsset.parse({ id: "cam", kind: "video", name: "cam", path: "cam.mov",
    width: 1920, height: 1080, duration: 100, hasAudio: true, status: "ready" }));
  for (const [i, delta] of offsets.entries()) {
    const src = 1 + i * 2, at = i * 1.5;
    const pre = i ? 0.024 : 0, post = i === offsets.length - 1 ? 0 : 0.024;
    video.clips.push(makeMediaClip("cam", src + delta, src + delta + 1.5, at, { volume: 0 }));
    sound.clips.push(makeMediaClip("cam", src - pre, src + 1.5 + post, at - pre, {
      audioFadeIn: pre * 2, audioFadeOut: post * 2,
    }));
  }
  const slot: SourcePlacement = { file: "root", mediaId: "cam", start: 0, end: 30, top: [20, 20, 320, 170] };
  return { project, timeline, video, sound, slot, align: () => alignSources(project, timeline, [slot]) };
}

it.each([0.13, -0.37, 0.84])("retains speech and picture clocks across crossfade handles at offset %s", d => {
  const { align, sound, slot } = fixture(Array(5).fill(d));
  slot.start = 1.25;
  slot.end = 10;
  sound.clips.reverse();
  const { pieces, alignment } = align();
  expect(alignment).toMatchObject([{ accepted: true, distinctAudioClips: 5, matched: 5 }]);
  expect(pieces).toHaveLength(5);
  expect(pieces[0]!.start).toBeCloseTo(0.25);
  expect(pieces.at(-1)!.end).toBeCloseTo(7);
  for (const p of pieces) {
    expect(p.sync.soundLeads).toBeCloseTo(d);
    expect(p.sourceStart - p.speechSourceStart).toBeCloseTo(d);
    expect(p.sourceEnd - p.speechSourceEnd).toBeCloseTo(d);
  }
});

it("rejects disconnected takes, sparse corrections, conflicting clocks and unrelated audio", () => {
  expect(fixture([0.14, 0.14, 0.14, 0.14, 1.2]).align().pieces).toHaveLength(4);
  expect(fixture([0.1, 0.2, 0.3, 0.4, 0.5]).align().pieces).toHaveLength(0);
  expect(fixture([0.44, 0.44]).align().dropped).toHaveLength(1);
  for (const reason of ["wrong track", "muted", "wrong source", "hidden", "reverse"]) {
    const { video, sound, align } = fixture(Array(4).fill(0.44));
    if (reason === "wrong track") sound.id = "unrelated";
    if (reason === "muted") sound.muted = true;
    if (reason === "hidden") video.hidden = true;
    if (reason === "wrong source") for (const c of sound.clips) if (c.kind === "media") c.mediaId = "other";
    if (reason === "reverse") for (const c of video.clips) if (c.kind === "media") c.reverse = true;
    expect(align().pieces, reason).toHaveLength(0);
  }
});

it("does not count several picture crops as independent evidence of a correction", () => {
  const { align, video } = fixture([0.33]);
  video.clips = [0, 0.5, 1].map(t => makeMediaClip("cam", 1.33 + t, 1.83 + t, t, { volume: 0 }));
  expect(align()).toMatchObject({ pieces: [], alignment: [{ matched: 1, accepted: false }] });
});

it("excludes restricted speech and corrected picture time and never revives a deleted passage", () => {
  const { project, timeline, slot, align } = fixture([0.3, 0.3, 0.3]);
  const { pieces } = alignSources(project, timeline, [slot], [{ mediaId: "cam", start: 1.6, end: 1.8 }]);
  for (const p of pieces) {
    expect(p.speechSourceEnd <= 1.600001 || p.speechSourceStart >= 1.799999).toBe(true);
    expect(p.sourceEnd <= 1.600001 || p.sourceStart >= 1.799999).toBe(true);
  }
  expect(pieces.length).toBeGreaterThan(3);
  slot.start = 2.6;
  slot.end = 2.9;
  expect(align().pieces).toHaveLength(0);
});

it("leaves the original tracks intact and keeps the parent in place through a paired reply", () => {
  const { project, timeline, video, sound } = fixture([0]);
  sound.muted = true;
  const clip = video.clips[0]!;
  if (clip.kind !== "media") throw Error();
  clip.volume = 1;
  const before = structuredClone({ project, timeline });
  const images = new Map(["root", "reply"].map(id => [id, MediaAsset.parse({
    id, kind: "image", name: id, path: id + ".png", width: 600, height: 300, hasAudio: false, status: "ready",
  })]));
  const sizes = new Map([...images.keys()].map(id => [id, { width: 600, height: 300 }]));
  const slots = planSourceLayout([
    { mediaId: "cam", start: 1, end: 1.6, sources: [{ file: "root" }] },
    { mediaId: "cam", start: 1.6, end: 2.5, sources: [{ file: "reply", parentFile: "root" }] },
  ], sizes, sourcePanel(1920, 1080));
  const { pieces } = alignSources(project, timeline, slots);
  const crops = new Map<Piece, Transform>(pieces.map(p => [p, Transform.parse({})]));
  const out = composeSources(project, timeline, pieces, images, crops);
  expect({ project, timeline }).toEqual(before);
  expect(out.beforeSeconds).toEqual(out.afterSeconds);
  expect(out.timeline.tracks.slice(0, timeline.tracks.length)).toEqual(timeline.tracks);
  const overlays = out.timeline.tracks.slice(timeline.tracks.length);
  expect(overlays.every(t => t.muted && t.clips.every(c => c.kind !== "media" || c.volume === 0))).toBe(true);
  expect(overlays[1]!.clips).toMatchObject([{ mediaId: "root" }, { mediaId: "root" }]);
  expect(overlays[2]!.clips).toMatchObject([{ mediaId: "reply" }]);
  expect(out.placements[1]!.top).toEqual(out.placements[0]!.top);
  expect(out.placements[1]!.parentMediaId).toEqual("root");
  images.delete("root");
  expect(() => composeSources(project, timeline, pieces, images, crops)).toThrow(/Missing still/);
});

it.each([[255, 255, 255, "#ffffff"], [12, 8, 25, "#0c0819"]])(
  "matches the actual crop border despite opposite-colored content and edge outliers", (r, g, b, expected) => {
    const pixels = new Uint8Array(10 * 10 * 3).fill(255 - Number(r));
    for (let i = 0; i < 100; i++) {
      if (i < 10 || i % 10 === 0 || i % 10 === 9) pixels.set([Number(r), Number(g), Number(b)], i * 3);
    }
    expect(edgeMatte(pixels, 10, 10)).toBe(expected);
  },
);

function readings(acrossCut: boolean, gap = 0.08) {
  const { project, timeline, slot, sound, video } = fixture([0.25, 0.25, 0.25, 0.25]);
  const end = acrossCut ? 2.5 - gap / 2 : 1.5;
  const start = acrossCut ? 3 + gap / 2 : end + gap;
  const slots = [{ ...slot, start: 1, end }, { ...slot, file: "second", start, end: start + 0.5 }];
  const { pieces } = alignSources(project, timeline, slots);
  const names = new Set(slots.map(s => s.file));
  const join = (blocked: { start: number; end: number }[] = []) =>
    joinReadingFlashes(timeline, pieces, names, blocked.map(r => ({ ...r, mediaId: "cam" })), project.settings.fps);
  return { pieces, join, sound, video, names };
}

it("holds only between adjacent reading slots on verified speech and preserves the source clocks", () => {
  const { join, pieces } = readings(false);
  const original = structuredClone(pieces);
  const result = join();
  expect(result.bridges).toHaveLength(1);
  expect(result.pieces[0]!.end).toBeCloseTo(pieces[1]!.start);
  expect(result.pieces[0]!.speechSourceEnd).toBeCloseTo(1.58);
  expect(result.pieces[0]!.sourceEnd).toBeCloseTo(1.83);
  expect(result.pieces[1]).toEqual(pieces[1]);
  expect(pieces).toEqual(original);
});

it("holds each chart only on its own side of a normal jump cut", () => {
  const { join } = readings(true);
  const { bridges, pieces } = join();
  expect(bridges).toMatchObject([{ split: 1.5, outgoing: "root", incoming: "second" }]);
  expect(pieces[0]!.end).toBeCloseTo(1.5);
  expect(pieces[1]!.start).toBeCloseTo(1.5);
  expect(pieces[0]!.speechSourceEnd).toBeCloseTo(2.5);
  expect(pieces[1]!.speechSourceStart).toBeCloseTo(3);
  expect(pieces[1]!.sourceStart).toBeCloseTo(3.25);
});

it("never joins deliberate gaps, excluded speech or picture, missing slots, social posts or disconnected cuts", () => {
  expect(readings(false, 0.2).join().bridges).toHaveLength(0);
  expect(readings(true).join([{ start: 2.6, end: 2.8 }]).bridges).toHaveLength(0);
  for (const start of [1.52, 1.78]) {
    expect(readings(false).join([{ start, end: start + 0.01 }]).bridges).toHaveLength(0);
  }
  for (const reason of ["social", "missing slot", "wrong speaker", "picture gap", "speech gap", "wrong track"]) {
    const { join, names, pieces, video, sound } = readings(true);
    if (reason === "social") names.delete("second");
    if (reason === "missing slot") pieces[1]!.index++;
    if (reason === "wrong speaker") pieces[1]!.mediaId = "someone else";
    if (reason === "wrong track") sound.id = "music";
    if (reason === "picture gap" || reason === "speech gap") {
      const clip = (reason === "picture gap" ? video : sound).clips[0]!;
      if (clip.kind === "media") clip.sourceOut -= 0.03;
    }
    expect(join().bridges, reason).toHaveLength(0);
  }
});

it("keeps both images visible when adjacent groups only change the second original", () => {
  const { project, timeline } = fixture([0]);
  const images = new Map(["a", "b", "c"].map(id => [id, MediaAsset.parse({
    id, kind: "image", name: id, path: id + ".png", width: 600, height: 300, hasAudio: false, status: "ready",
  })]));
  const sizes = new Map([...images.keys()].map(id => [id, { width: 600, height: 300 }]));
  const slots = planSourceLayout(["b", "c"].map((file, i) => ({
    mediaId: "cam", start: 1 + i * 0.7, end: 1.7 + i * 0.7,
    sources: [{ file: "a" }, { file }], group: true,
  })), sizes, sourcePanel(1920, 1080));
  const { pieces } = alignSources(project, timeline, slots);
  const out = composeSources(project, timeline, pieces, images, new Map(pieces.map(p => [p, Transform.parse({})])));
  expect(out.placements.map(p => [p.mediaId, p.companionMediaId, p.parentMediaId])).toEqual([
    ["a", "b", undefined], ["a", "c", undefined],
  ]);
  expect(out.used).toEqual(new Set(["a", "b", "c"]));
  expect(out.beforeSeconds).toEqual(out.afterSeconds);
  expect(out.timeline.tracks.slice(0, timeline.tracks.length)).toEqual(timeline.tracks);
});

it("can enlarge a single reading and return to the presenter using the identical capture", () => {
  const { project, timeline } = fixture([0]);
  const sources = [{ file: "one" }];
  const one = { start: 1, end: 1.7, mediaId: "cam", sources, fullFrame: true };
  const sizes = new Map([["one", { width: 1600, height: 250 }]]);
  const screen = { width: 1920, height: 1080 };
  const panel = sourcePanel(screen.width, screen.height);
  const slots = planSourceLayout([one, { ...one, start: 1.7, end: 2.4, fullFrame: false }], sizes, panel, screen);
  expect(slots[0]?.top[2]).toBeGreaterThan(1800);
  expect(slots[1]?.top[2]).toBeLessThan(1280);
  expect(() => planSourceLayout([one], sizes, panel)).toThrow();
  expect(() => planSourceLayout([{ ...one, group: true }], sizes, panel, screen)).toThrow();
  const { pieces } = alignSources(project, timeline, slots);
  const images = new Map([["one", MediaAsset.parse({ id: "one", kind: "image", name: "one",
    path: "one.png", width: 1600, height: 250, hasAudio: false, status: "ready" })]]);
  const out = composeSources(project, timeline, pieces, images, new Map(pieces.map(p => [p, Transform.parse({})])));
  expect(out.placements).toHaveLength(2);
  expect(out.placements[0]?.fullFrame).toBe(true);
  const camera = out.timeline.tracks.find(t => t.name === "Source | Presenter");
  expect(camera?.clips).toHaveLength(1);
  expect(camera?.clips[0]?.timelineIn).toBeCloseTo(0.7);
  expect(out.timeline.tracks.slice(0, timeline.tracks.length)).toEqual(timeline.tracks);
  expect(out.afterSeconds).toBe(out.beforeSeconds);
});
