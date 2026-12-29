import { describe, expect, it, vi } from "vitest";
import { buildThreads, threadTimeline, type ThreadEdit } from "@scarlet/shared";
import { Change, Transform, makeMediaClip, makeTrack, timelineFromKeepRanges, type MediaAsset } from "@scarlet/timeline";
import type { LocatedReview } from "../../pages/simple/types";
import { reviewBarMarks } from "./reviewBarMarks";

const change = Change.parse({ id: "change", projectId: "project", threadId: "request",
  fromVersion: "old", toVersion: "current", state: "approved", description: "Tighten the interview",
  author: { type: "agent", name: "Scarlet" }, createdAt: "2026-01-01T00:00:00Z" });
const human = { type: "human" as const, name: "Ed" };
const thread = buildThreads({ changes: [change], tasks: [], notes: [] })[0]!;
const timeline = { ...timelineFromKeepRanges("project", "cam", [{ start: 0, end: 30 }]), version: "current" };
const edit: ThreadEdit = { changeId: change.id, spot: 0, label: "Punch in", kind: "zoom", previous: [], range: { start: 3, end: 5 } };
function project(markers: LocatedReview["markers"], saved = change, head = timeline.version) {
  return { timeline, media: [], threads: [{ ...thread, changes: [saved] }], reviews: new Map<string, LocatedReview>([[thread.id, { head, markers }]]) };
}

describe("review bar on the working edit", () => {
  it("uses the current join, not the preview handles or the original footage removed", () => {
    const cut = { ...change, ops: [{ op: "rippleDelete", start: 10, end: 12 }],
      timelineEdits: [{ label: "Remove the pause", range: { start: 9, end: 11 } }] };
    const old = { ...timelineFromKeepRanges("project", "cam", [{ start: 0, end: 32 }]), version: "old" };
    const saved = { ...timelineFromKeepRanges("project", "cam", [{ start: 0, end: 10 }, { start: 12, end: 32 }]), version: "current" };
    const next = { ...timelineFromKeepRanges("project", "cam", [{ start: 2, end: 10 }, { start: 12, end: 32 }]), version: "next" };
    const [placed] = threadTimeline({ ...thread, changes: [cut] }, next, [
      { version: "old", parent: null }, { version: "current", parent: "old" }, { version: "next", parent: "current" },
    ], v => v === "old" ? old : saved, 30);
    expect(placed).toMatchObject({ at: 8 });
    const open = vi.fn();
    const marks = reviewBarMarks({ ...project([{ edit: placed! }], cut, next.version), timeline: next, open });
    expect(marks).toMatchObject([{ kind: "cut", start: 8, label: "Cut · 2.0 s" }]);
    expect(marks[0]).not.toHaveProperty("end");
    marks[0]!.open!();
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ id: thread.id }), placed);
  });

  it("keeps automatically applied edits red until Keep, and restores just that version after undo", () => {
    const auto = { ...change, autoApplied: true, decidedBy: { type: "scarlet" as const, name: "Scarlet" } };
    const second = { ...edit, spot: 1, range: { start: 4, end: 6 } };
    const data = project([{ edit }, { edit: second, state: "check" }], auto);
    expect(reviewBarMarks(data)).toMatchObject([{ kind: "edit", start: 3, end: 5 }, { kind: "edit", start: 4, end: 6 }]);
    const first = data.reviews.get(thread.id)!.markers[0]!;
    first.state = "kept";
    expect(reviewBarMarks(data).map(m => m.edit)).toEqual([second]);
    first.state = undefined;
    expect(reviewBarMarks(data).map(m => m.edit)).toEqual([edit, second]);
    expect(reviewBarMarks(project([{ edit }], { ...change, decidedBy: human }))).toEqual([]);
    expect(reviewBarMarks(project([{ edit }], { ...change, decidedBy: human, approvedByTool: true }))).toHaveLength(1);
    expect(reviewBarMarks(project([{ edit: { ...edit, recheck: "later" }, state: "check" }], { ...change, decidedBy: human }))).toHaveLength(1);
  });

  it("shows only unanswered joins in a pass with explicit decisions, including at the video boundaries", () => {
    const markers = [0, 5, 30].map((at, spot) => ({ edit: { ...edit, kind: "cut" as const, spot, at },
      state: spot === 1 ? "kept" as const : undefined }));
    const pass = { ...change, decidedBy: human,
      appliedReview: { originalVersion: "old", originalDuration: 33, duration: 30, joins: [] } };
    expect(reviewBarMarks(project(markers, pass)).map(m => m.start)).toEqual([0, 30]);
  });

  it("excludes drafts, other heads, manual edits, removed edits, markers and checks that changed nothing", () => {
    expect(reviewBarMarks(project([{ edit }], { ...change, state: "ready" }))).toEqual([]);
    expect(reviewBarMarks(project([{ edit }], change, "old"))).toEqual([]);
    expect(reviewBarMarks(project([{ edit }], { ...change, author: human }))).toEqual([]);
    expect(reviewBarMarks(project([{ edit: { ...edit, marker: true } }, { edit: { ...edit, rejected: true } },
      { edit: { ...edit, onlyCheck: true } }, { edit: { ...edit, changeId: "removed" } }]))).toEqual([]);
  });

  it("keeps one actionable mark when another request raises and then resolves a new check", () => {
    const data = project([{ edit }]);
    const other = { ...thread, id: "other", changes: [], flagged: [change] };
    const flagged = { ...edit, elsewhere: true as const, recheck: "later" };
    const review: LocatedReview = { head: timeline.version, markers: [{ edit: flagged, state: "check" }] };
    data.reviews.set(other.id, review);
    const open = vi.fn();
    const input = { ...data, threads: [other, ...data.threads], open };
    const marks = reviewBarMarks(input);
    expect(marks).toHaveLength(1);
    marks[0]!.open!();
    expect(open).toHaveBeenCalledWith(other, flagged);
    review.markers[0]!.state = "kept";
    expect(reviewBarMarks(input)).toEqual([]);
  });

  it("draws separate areas and joins of one decision without filling the gaps", () => {
    const grouped: ThreadEdit = { ...edit, range: { start: 2, end: 26 }, decision: { members: [edit] },
      affected: [{ start: 2, end: 4 }, { start: 12, end: 12, kind: "cut", removedSeconds: 1 }, { start: 24, end: 26 }] };
    const open = vi.fn();
    const marks = reviewBarMarks({ ...project([{ edit: grouped }]), open });
    marks[2]!.open!();
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ id: thread.id }), grouped, { start: 24, end: 26 });
    expect(marks.map(m => [m.kind, m.start, m.end])).toEqual([["edit", 2, 4], ["cut", 12, undefined], ["edit", 24, 26]]);
    expect(marks[1]!.label).toBe("Cut · 1.0 s");
    expect(marks.every(m => m.edit === grouped)).toBe(true);
    expect(reviewBarMarks(project([{ edit: grouped, state: "kept" }]))).toEqual([]);
  });

  it("tracks visible artwork and B-roll independently of approval, speed, or the presence of a review row", () => {
    const media: MediaAsset[] = [
      { id: "cam", kind: "video", name: "Camera", path: "cam.mov" },
      { id: "gfx", kind: "graphic", name: "Title", path: "title.mov" },
      { id: "logo", kind: "image", name: "Logo", path: "logo.png" },
      { id: "roll", kind: "video", name: "B-roll", path: "cutaway.mov" },
    ];
    const over = { ...makeTrack("video", "Overlay"), clips: [
      makeMediaClip("gfx", 0, 4, 3, { speed: 2 }), makeMediaClip("roll", 1, 5, 10),
      makeMediaClip("cam", 0, 4, 15, { transform: Transform.parse({ scale: .3 }) }),
      makeMediaClip("logo", 0, 1, 18, { enabled: false }), makeMediaClip("gfx", 0, 3, 20, { opacity: 0 }),
    ] };
    const base = timeline.tracks[0]!;
    const video = { ...timeline, tracks: [{ ...base, clips: [...base.clips, makeMediaClip("logo", 0, 2, 30)] }, over,
      { ...makeTrack("video", "Hidden"), hidden: true, clips: [makeMediaClip("gfx", 0, 4, 0)] },
      { ...makeTrack("audio", "Sound"), clips: [makeMediaClip("cam", 0, 16, 0)] },
    ] };
    const data = { ...project([{ edit }]), timeline: video, media };
    expect(reviewBarMarks(data).map(m => m.kind)).toEqual(["asset", "edit", "asset", "asset"]);
    data.reviews.get(thread.id)!.markers[0]!.state = "kept";
    expect(reviewBarMarks(data)).toEqual([
      { kind: "asset", label: "Title", start: 3, end: 5 },
      { kind: "asset", label: "B-roll", start: 10, end: 14 },
      { kind: "asset", label: "Logo", start: 30, end: 32 },
    ]);
  });

  it("ignores synced primary camera and screen recordings on upper tracks while keeping short B-roll and web clips", () => {
    const media: MediaAsset[] = [
      { id: "screen", kind: "video", name: "Screen.mp4", path: "screen.mp4", duration: 2000 },
      { id: "cam", kind: "video", name: "Camera.mp4", path: "cam.mp4", duration: 2005 },
      { id: "bcam", kind: "video", name: "Side.mp4", path: "side.mp4", duration: 1990 },
      { id: "loop", kind: "video", name: "Loop.mp4", path: "loop.mp4", duration: 10 },
      { id: "web", kind: "video", name: "Clip.mp4", path: "clip.mp4", duration: 2000, source: { url: "https://example.com/v" } },
      { id: "gfx", kind: "graphic", name: "Card.mov", path: "card.mov" },
    ];
    const base = { ...makeTrack("video", "V1"), clips: [makeMediaClip("screen", 0, 20, 0), makeMediaClip("screen", 20, 30, 25)] };
    const camTrack = { ...makeTrack("video", "Camera"), clips: [
      makeMediaClip("cam", 0, 20, 0, { transform: Transform.parse({ scale: 1.15 }) }),
      makeMediaClip("cam", 20, 30, 25),
    ] };
    // Mostly disabled synced recording still spans the whole base, like a toggled screen track.
    const sideTrack = { ...makeTrack("video", "B-cam"), clips: [
      makeMediaClip("bcam", 0, 20, 0, { enabled: false }), makeMediaClip("bcam", 20, 30, 25),
    ] };
    const insetTrack = { ...makeTrack("video", "Inset"), clips: [
      makeMediaClip("cam", 5, 10, 5, { transform: Transform.parse({ scale: 0.3 }) }),
    ] };
    const overlay = { ...makeTrack("video", "Overlay"), clips: [
      makeMediaClip("gfx", 0, 4, 2), makeMediaClip("web", 0, 5, 20),
      makeMediaClip("loop", 0, 10, 0), makeMediaClip("loop", 0, 10, 10), makeMediaClip("loop", 0, 10, 20),
    ] };
    const video = { ...timeline, tracks: [base, camTrack, sideTrack, insetTrack, overlay] };
    const marks = reviewBarMarks({ timeline: video, media, threads: [], reviews: new Map() });
    expect(marks.map(m => [m.label, m.start, m.end])).toEqual([
      ["Loop.mp4", 0, 10], ["Card.mov", 2, 6], ["Loop.mp4", 10, 20], ["Clip.mp4", 20, 25], ["Loop.mp4", 20, 30],
    ]);
  });

  it("ignores a camera track carrying the main dialogue audio even when a graphic sits underneath it", () => {
    const media: MediaAsset[] = [
      { id: "bg", kind: "graphic", name: "Backdrop.mov", path: "bg.mov" },
      { id: "cam", kind: "video", name: "Camera.mp4", path: "cam.mp4", duration: 60 },
    ];
    const video = { ...timeline, tracks: [
      { ...makeTrack("video", "Backdrop"), clips: [makeMediaClip("bg", 0, 30, 0)] },
      { ...makeTrack("video", "Camera"), clips: [makeMediaClip("cam", 0, 30, 0)] },
      { ...makeTrack("audio", "Dialogue"), clips: [makeMediaClip("cam", 0, 30, 0)] },
    ] };
    expect(reviewBarMarks({ timeline: video, media, threads: [], reviews: new Map() })).toEqual([
      { kind: "asset", label: "Backdrop.mov", start: 0, end: 30 },
    ]);
  });

  it("leaves whole-video and track-wide edits off the red line while keeping local edits and boundary cuts", () => {
    const whole: ThreadEdit = { ...edit, spot: 0, label: "Sync camera", range: { start: 0, end: 29.8 } };
    const local: ThreadEdit = { ...edit, spot: 1, label: "Punch in", range: { start: 5, end: 8 } };
    const edgeCut: ThreadEdit = { ...edit, spot: 2, kind: "cut", label: "Trim start", at: 0, range: { start: 0, end: 0 } };
    expect(reviewBarMarks(project([{ edit: whole }, { edit: local }, { edit: edgeCut }])).map(m => [m.kind, m.start, m.end]))
      .toEqual([["cut", 0, undefined], ["edit", 5, 8]]);

    const audio = { ...change, ops: [{ op: "updateTrack", trackId: "a1", patch: { muted: false } }, { op: "setTimeline", patch: { background: "#000000" } }] };
    expect(reviewBarMarks(project([{ edit: { ...edit, range: { start: 0, end: 20 }, label: "Level audio" } }], audio))).toEqual([]);

    // A whole-video sync change split across a tiny unchanged gap still stays off the red line.
    const splitSync = project([
      { edit: { ...edit, spot: 0, label: "Sync", range: { start: 0, end: 14.8 } } },
      { edit: { ...edit, spot: 1, label: "Sync", range: { start: 15.2, end: 30 } } },
    ]);
    expect(reviewBarMarks(splitSync)).toEqual([]);
  });
});
