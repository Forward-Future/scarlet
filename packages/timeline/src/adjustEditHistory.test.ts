import { describe, expect, it } from "vitest";
import { adjustEdit, editAdjustBounds, editAdjustmentOptions } from "./adjustEdit.js";
import { editAdjustmentVersions } from "./adjustEditHistory.js";
import { makeMediaClip, makeTrack, timelineFromKeepRanges } from "./builders.js";
import type { Change } from "./changeSchema.js";
import { crossfadeJoins } from "./joinCrossfade.js";
import type { MediaAsset } from "./mediaSchema.js";
import { buildMulticamTimeline } from "./multicam.js";
import { applyOps, type TimelineOp } from "./ops.js";
import type { TimeRange } from "./schemaBase.js";
import { clipEnd } from "./time.js";
import { Transform, type Clip, type Effect, type MediaClip, type Timeline, type Track } from "./timelineSchema.js";

const FPS = 30;
const asset = (id: string, kind: MediaAsset["kind"] = "video") =>
  ({ id, name: `${id}.mp4`, kind, path: id, duration: 120, width: 1920, height: 1080, fps: FPS, hasAudio: true }) as MediaAsset;
const media = [asset("screen"), asset("cam"), asset("cam2"), asset("plant"), asset("mic", "audio"), asset("song", "audio")];
const keep = [{ start: 0, end: 10 }, { start: 12, end: 20 }, { start: 25, end: 60 }];
const middle = { start: 10, end: 18 };
const blur: Effect[] = [{ type: "blur", params: {}, enabled: true }];
const cleanup: Effect[] = [{ type: "voiceCleanup", params: {}, enabled: true }];
const set = (clipId: string, patch: Record<string, unknown>): TimelineOp => ({ op: "updateClip", clipId, patch });
const track = (id: string, kind: Track["kind"], clips: Clip[] = []): Track => ({ ...makeTrack(kind, id, id), clips });
const withTracks = (tl: Timeline, ...tracks: Track[]): Timeline => ({ ...tl, tracks: [...tl.tracks, ...tracks] });
const withMic = () => timelineFromKeepRanges("p", "cam", keep, { audioMediaId: "mic" });
const withInset = () => timelineFromKeepRanges("p", "screen", keep, { layer: { mediaId: "cam", offset: 0, duration: 120, sound: true, transform: Transform.parse({ scale: 0.25 }) } });
const plain = () => timelineFromKeepRanges("p", "cam", [{ start: 0, end: 60 }]);

/** A project that saves one edit after another, each taking the place of the one before. */
function project(start: Timeline) {
  const versions = new Map<string, Timeline>([["v0", { ...start, version: "v0" }]]);
  const changes: Change[] = [];
  let head = versions.get("v0")!;
  const save = (work: TimelineOp[] | ((tl: Timeline) => Timeline), range: TimeRange, author: "agent" | "human" = "agent") => {
    const ops = Array.isArray(work) ? work : undefined;
    const version = `v${versions.size}`, prior = changes.at(-1);
    const next = { ...(Array.isArray(work) ? applyOps(head, work) : work(head)), version };
    versions.set(version, next);
    changes.push({ id: `c${changes.length}`, fromVersion: head.version, toVersion: version, author: { type: author, name: "Someone" },
      ...(ops && { ops }), timelineEdits: [{ label: "Edit", range, ...(prior && { replaces: { changeId: prior.id, spot: 0 } }) }] } as unknown as Change);
    head = next;
  };
  const find = (id: string) => changes.find(c => c.id === id);
  const at = () => ({ changeId: changes.at(-1)!.id, spot: 0 });
  const opts = (kind: string, read = true) => editAdjustmentOptions({ ...at(), kind }, find, read ? v => versions.get(v) : undefined);
  return {
    save, opts, head: () => head,
    versions: () => editAdjustmentVersions(at(), find),
    mode: (kind: string, range: TimeRange) => editAdjustBounds(head, range, FPS, media, opts(kind))?.mode,
    drag: (kind: string, range: TimeRange, to: TimeRange = { start: range.start, end: range.end - 1 }) => adjustEdit(head, range, to, FPS, media, opts(kind)),
  };
}
const touched = (result: ReturnType<typeof adjustEdit>) => result?.ops.map(op => "clipId" in op ? op.clipId : op.op);
const whole = (ops: TimelineOp[]) => (tl: Timeline) => applyOps(tl, ops);

describe("an edit that only changed how footage looks or sounds", () => {
  const refused = (p: ReturnType<typeof project>, kind: string, range = middle) => {
    expect(p.mode(kind, range)).toBeUndefined();
    expect(p.drag(kind, range)).toBeUndefined();
    expect(p.drag(kind, range, { start: range.end, end: range.end })).toBeUndefined();
  };

  it("leaves a line of dialogue on its own microphone whole", () => {
    const tl = withMic(), line = tl.tracks[1]!.clips[1]!.id;
    for (const [kind, patch] of [["audio", { volume: 1.5 }], ["audio", { volume: 0 }], ["voice", { effects: cleanup }], ["other", { volume: 1.5, effects: blur }]] as const) {
      const p = project(tl);
      p.save([set(line, patch)], middle);
      refused(p, kind);
    }
  });

  it("leaves dialogue whole where its joins were crossfaded off the picture", () => {
    const tl = crossfadeJoins(timelineFromKeepRanges("p", "cam", keep), media, [10, 18], 0.08).timeline;
    const line = tl.tracks.find(t => t.kind === "audio" && t.clips.length)!.clips[1]!;
    const range = { start: line.timelineIn, end: clipEnd(line) };
    const p = project(tl);
    p.save([set(line.id, { volume: 1.5 })], range);
    refused(p, "audio", range);
  });

  it("leaves a synced inset alone, for a blur on the screen under it and for one on the inset itself", () => {
    const tl = withInset();
    for (const [clip, kind] of [[tl.tracks[0]!.clips[1]!, "overlay"], [tl.tracks[1]!.clips[1]!, "overlay"], [tl.tracks[1]!.clips[1]!, "broll"], [tl.tracks[1]!.clips[1]!, "reframe"]] as const) {
      const p = project(tl);
      p.save([set(clip.id, { effects: blur })], middle);
      refused(p, kind);
    }
  });

  it("leaves hidden camera angles alone", () => {
    const built = buildMulticamTimeline("p", [{ mediaId: "cam", duration: 120 }, { mediaId: "cam2", duration: 120 }], [{ mediaId: "mic", duration: 120 }]).timeline;
    const tl = applyOps(built, [{ op: "rippleDelete", start: 23, end: 25 }, { op: "rippleDelete", start: 10, end: 15 }]);
    const p = project(tl);
    p.save([set(tl.tracks[0]!.clips[1]!.id, { effects: blur })], middle);
    refused(p, "overlay");
    // Nothing says which clips the edit changed: the angles still stay.
    const unknown = project(tl);
    unknown.save(whole([set(tl.tracks[0]!.clips[1]!.id, { effects: blur })]), middle);
    expect(editAdjustBounds(unknown.head(), middle, FPS, media, unknown.opts("overlay", false))).toBeUndefined();
  });

  it("doesn't take another clip that only shares the range of a look on the main picture", () => {
    const tl = withTracks(timelineFromKeepRanges("p", "cam", keep), track("over", "video", [makeMediaClip("plant", 0, 8, 10, { id: "bystander" })]));
    const p = project(tl);
    p.save([set(tl.tracks[0]!.clips[1]!.id, { effects: blur })], middle);
    refused(p, "overlay");
  });

  it("leaves an uncut microphone, narration cut on its own and a podcast's sound whole", () => {
    const uncut = timelineFromKeepRanges("p", "cam", [{ start: 0, end: 60 }], { audioMediaId: "mic" });
    const all = { start: 0, end: 60 };
    const a = project(uncut);
    a.save([set(uncut.tracks[1]!.clips[0]!.id, { volume: 1.5 })], all);
    refused(a, "audio", all);

    const told = withTracks(plain(), track("vo", "audio", [makeMediaClip("mic", 0, 10, 0, { id: "n1" }), makeMediaClip("mic", 13, 21, 10, { id: "n2" })]));
    const b = project(told);
    b.save([set("n2", { volume: 1.5 })], middle);
    refused(b, "audio");

    const podcast = timelineFromKeepRanges("p", "cam", keep, { audioMediaId: "mic" });
    podcast.tracks[0]!.clips = [];
    const c = project(podcast);
    c.save([set(podcast.tracks[1]!.clips[1]!.id, { volume: 1.5 })], middle);
    refused(c, "audio");
  });

  it("still rolls a piece split out for it, on the microphone and on the inset", () => {
    const split = (id: string, patch: Record<string, unknown>): TimelineOp[] =>
      [{ op: "splitClip", clipId: id, at: 12, newClipId: "mid" }, { op: "splitClip", clipId: "mid", at: 15, newClipId: "rest" }, set("mid", patch)];
    const range = { start: 12, end: 15 };
    for (const [tl, kind, patch] of [[withMic(), "audio", { volume: 1.5 }], [withMic(), "voice", { effects: cleanup }], [withInset(), "overlay", { effects: blur }], [withInset(), "broll", { opacity: 0.5 }]] as const) {
      const p = project(tl);
      p.save(split(tl.tracks[1]!.clips[1]!.id, patch), range);
      expect(p.mode(kind, range)).toBe("roll");
      const moved = p.drag(kind, range)!.timeline.tracks[1]!.clips as MediaClip[];
      expect(moved.reduce((sum, c) => sum + c.sourceOut - c.sourceIn, 0)).toBeCloseTo(53, 6);
    }
  });

  it("leaves dialogue with level keys whole when it is listed as a dip", () => {
    const tl = withMic();
    const p = project(tl);
    p.save([set(tl.tracks[1]!.clips[1]!.id, { volumeKeyframes: [{ time: 0, db: -12, ease: "linear" }, { time: 8, db: -12, ease: "linear" }] })], middle);
    refused(p, "dip");
  });
});

describe("an edit that laid clips", () => {
  const base = () => withTracks(withMic(), track("music", "audio"), track("over", "video"), track("words", "caption"));
  const laid: [string, TimelineOp, string][] = [
    ["audio", { op: "addClip", trackId: "music", clip: makeMediaClip("song", 5, 13, 10, { id: "new" }) }, "new"],
    // A copy of the camera over the same stretch, in step with it, is still what this edit laid.
    ["broll", { op: "addClip", trackId: "over", clip: makeMediaClip("cam", 12, 20, 10, { id: "new", volume: 0 }) }, "new"],
    ["text", { op: "addClip", trackId: "words", clip: { id: "new", kind: "caption", text: "Hi", timelineIn: 10, timelineOut: 18, enabled: true } }, "new"],
    ["graphic", { op: "addTrack", track: track("cards", "video", [{ id: "new", kind: "color", color: "#ffffff", timelineIn: 10, timelineOut: 18, enabled: true, opacity: 1 }]) }, "new"],
  ];

  it.each(laid)("moves what a %s edit laid, again after a revision and after a drag", (kind, op, id) => {
    const p = project(base());
    p.save([op], middle);
    expect(touched(p.drag(kind, middle))).toEqual([id]);
    p.save([set(id, { label: "Revised" })], middle);
    expect(touched(p.drag(kind, middle))).toEqual([id]);
    const first = p.drag(kind, middle)!;
    p.save(first.ops, first.range, "human");
    expect(touched(p.drag(kind, first.range))).toEqual([id]);
  });

  it("moves only what it laid when the same save also changed the dialogue under it", () => {
    const tl = base();
    const p = project(tl);
    p.save([laid[0]![1], set(tl.tracks[1]!.clips[1]!.id, { volume: 0.5 })], middle);
    expect(touched(p.drag("audio", middle))).toEqual(["new"]);
  });

  it("judges each edit of a save by its own clips", () => {
    const tl = base();
    const p = project(tl);
    const later = { start: 30, end: 35 };
    p.save([{ op: "addClip", trackId: "music", clip: makeMediaClip("song", 0, 5, 30, { id: "new" }) }, set(tl.tracks[1]!.clips[1]!.id, { volume: 0.5 })], middle);
    expect(p.mode("audio", middle)).toBeUndefined();
    expect(touched(p.drag("audio", later))).toEqual(["new"]);
  });

  it("doesn't count sound handed off its picture as laid", () => {
    const tl = withTracks(timelineFromKeepRanges("p", "cam", keep), track("dialogue", "audio"));
    const picture = tl.tracks[0]!.clips[1]!;
    const p = project(tl);
    p.save([{ op: "addClip", trackId: "dialogue", clip: makeMediaClip("cam", 12, 20, 10, { id: "handed" }) }, set(picture.id, { volume: 0 })], middle);
    expect(p.mode("audio", middle)).toBeUndefined();
  });

  it("still moves a laid-over clip or a sound standing alone that another edit changed", () => {
    const tl = withTracks(plain(), track("over", "video", [makeMediaClip("plant", 2, 10, 10, { id: "shot" })]), track("music", "audio", [makeMediaClip("song", 0, 6, 30, { id: "tune" })]));
    const p = project(tl);
    p.save([set("shot", { effects: blur }), set("tune", { volume: 0.5 })], middle);
    expect(touched(p.drag("overlay", middle))).toEqual(["shot"]);
    expect(touched(p.drag("audio", { start: 30, end: 36 }))).toEqual(["tune"]);
  });

  it("stops at a loop of replacements and knows nothing of a save it can't find", () => {
    const loop = { id: "a", ops: [{ op: "updateClip", clipId: "x", patch: {} }], timelineEdits: [{ label: "A", range: middle, replaces: { changeId: "a", spot: 0 } }] };
    expect(editAdjustmentOptions({ changeId: "a", spot: 0, kind: "audio" }, () => loop)).toMatchObject({ clipIds: ["x"], history: { added: [], changed: ["x"] } });
    expect(editAdjustmentOptions({ changeId: "a", spot: 0, kind: "audio" }, () => undefined).history).toBeUndefined();
  });
});

describe("an edit saved as the whole video", () => {
  const lay = (clips: Clip[], kind: Track["kind"] = "video") => (tl: Timeline) => withTracks(tl, track("over", kind, clips));
  const renamed = (tl: Timeline): Timeline => ({ ...tl, tracks: tl.tracks.map(t => ({ ...t, clips: t.clips.map(c => ({ ...c, id: `${c.id}_again` })) })) });

  it("moves the clips it laid, also after a drag", () => {
    // Laid in step with the camera across a cut, as a screen recording is.
    const p = project(withMic());
    const range = { start: 5, end: 15 };
    p.save(lay([makeMediaClip("screen", 5, 10, 5, { id: "one" }), makeMediaClip("screen", 12, 17, 10, { id: "two" })]), range);
    expect(p.versions()).toEqual({ before: "v0", after: "v1" });
    expect(touched(p.drag("broll", range))).toEqual(["two"]);
    const first = p.drag("broll", range)!;
    p.save(first.ops, first.range, "human");
    expect(p.versions()).toEqual({ before: "v0", after: "v2" });
    expect(touched(p.drag("broll", first.range, { start: 6, end: first.range.end }))).toEqual(["one"]);
  });

  it("moves music it laid over dialogue and leaves the dialogue", () => {
    const p = project(withMic());
    p.save(lay([makeMediaClip("song", 0, 8, 10, { id: "tune" })], "audio"), middle);
    expect(touched(p.drag("audio", middle))).toEqual(["tune"]);
  });

  it("leaves footage it only changed, under the same ids or new ones", () => {
    for (const [tl, index, kind, patch] of [[withMic(), 1, "audio", { volume: 1.5 }], [withInset(), 0, "overlay", { effects: blur }], [withInset(), 1, "broll", { effects: blur }]] as const) {
      const ops = [set(tl.tracks[index]!.clips[1]!.id, patch)];
      for (const work of [whole(ops), (t: Timeline) => renamed(applyOps(t, ops))]) {
        const p = project(tl);
        p.save(work, middle);
        expect(p.mode(kind, middle)).toBeUndefined();
      }
    }
  });

  it("rolls a piece it split out", () => {
    const tl = withMic(), id = tl.tracks[1]!.clips[1]!.id, range = { start: 12, end: 15 };
    const p = project(tl);
    p.save(whole([{ op: "splitClip", clipId: id, at: 12, newClipId: "mid" }, { op: "splitClip", clipId: "mid", at: 15, newClipId: "rest" }, set("mid", { volume: 1.5 })]), range);
    expect(p.mode("audio", range)).toBe("roll");
  });

  it("keeps the dialogue of a video it built whole", () => {
    for (const raw of [timelineFromKeepRanges("p", "cam", []), plain()]) {
      const p = project(raw);
      p.save(() => withMic(), middle);
      expect(p.mode("audio", middle)).toBeUndefined();
    }
  });
});
