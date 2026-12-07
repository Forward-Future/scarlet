import { applyOps, Change, emptyTimeline, makeMediaClip, makeTrack, type TimelineOp } from "@scarlet/timeline";
import { expect, it } from "vitest";
import { editKinds } from "./editKind.js";
import { buildThreads } from "./threads.js";
import { threadTimeline } from "./threadTimeline.js";

const media = [
  { id: "camera", kind: "video" as const }, { id: "screen", kind: "video" as const },
  { id: "paper", kind: "image" as const, source: { url: "https://example.com/paper" } },
];
const before = emptyTimeline("project");
before.tracks[0]!.clips = [makeMediaClip("camera", 0, 20, 0, { volume: 0 })];
before.tracks[1]!.clips = [makeMediaClip("camera", 0, 5, 0, { id: "left" }), makeMediaClip("camera", 9, 14, 5, { id: "right" })];
const paper = makeMediaClip("paper", 0, 4, 5, { id: "page" });
before.tracks.push({ ...makeTrack("video", "Sources", "sources"), clips: [paper] });
const join = { start: 5, end: 5 };
const change = (ops: TimelineOp[]) => Change.parse({
  id: "edit", projectId: before.projectId, threadId: "request", fromVersion: before.version, toVersion: "next",
  state: "approved", description: "Adjust the join", author: { type: "agent", name: "Scarlet" }, createdAt: "2026-01-01T00:00:00Z",
  timelineEdits: [{ label: "Adjust the join", range: join }], ops,
});
const kind = (ops: TimelineOp[]) => editKinds(change(ops), [join], { before, after: applyOps(before, ops), media })[0];

it("shows a dialogue trim under a source image as Audio even when the dialogue comes from a video file", () => {
  const ops: TimelineOp[] = [
    { op: "updateClip", clipId: "left", patch: { sourceOut: 4.94 } },
    { op: "updateClip", clipId: "right", patch: { sourceIn: 8.94, timelineIn: 4.94 } },
  ];
  const after = { ...applyOps(before, ops), version: "next", parent: before.version };
  const thread = buildThreads({ changes: [change(ops)], tasks: [], notes: [] })[0]!;
  expect(threadTimeline(thread, after, [before, after], () => before, 30, media)).toMatchObject([{ at: 5, kind: "audio" }]);
});

it("recognizes a move or source swap on the dialogue track as Audio", () => {
  expect(kind([{ op: "moveClip", clipId: "right", timelineIn: 6 }])).toBe("audio");
  expect(kind([{ op: "updateClip", clipId: "right", patch: { mediaId: "screen" } }])).toBe("audio");
});

it("ignores a hidden screen when identifying the visible edit", () => {
  const screen = makeMediaClip("screen", 0, 4, 5, { id: "desktop" });
  const hidden = { ...makeTrack("video", "Screen", "screen"), hidden: true, muted: true };
  const add: TimelineOp[] = [{ op: "addTrack", track: { ...hidden, clips: [screen] } }];
  expect(kind(add)).not.toBe("broll");
  expect(editKinds(change([]), [join], { before, after: applyOps(before, add), media })).not.toContain("broll");
  expect(kind([{ op: "addTrack", track: hidden }, { op: "addClip", trackId: hidden.id, clip: screen },
    { op: "updateClip", clipId: screen.id, patch: { opacity: 0.5 } },
    { op: "updateClip", clipId: "right", patch: { volume: 0.8 } }])).toBe("audio");
});

it("keeps a trim of the visible web image itself tagged as B-roll", () => {
  expect(kind([{ op: "updateClip", clipId: paper.id, patch: { sourceOut: 3.5 } }])).toBe("broll");
});

it("keeps an independent sound change when a later shot moves in the same save", () => {
  const timeline = structuredClone(before);
  timeline.tracks[0]!.clips.push(makeMediaClip("camera", 25, 28, 25, { id: "later" }));
  const ops: TimelineOp[] = [
    { op: "updateClip", clipId: "left", patch: { sourceOut: 4.94 } },
    { op: "moveClip", clipId: "later", timelineIn: 26 },
  ];
  expect(editKinds(change(ops), [join, { start: 26, end: 29 }], { before: timeline, after: applyOps(timeline, ops), media }))
    .toEqual(["audio", "move"]);
});
