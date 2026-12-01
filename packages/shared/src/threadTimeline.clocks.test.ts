import { expect, it } from "vitest";
import { applyOps, Change, emptyTimeline, makeMediaClip, makeTrack, timelineDuration, type Timeline } from "@scarlet/timeline";
import { buildThreads } from "./threads.js";
import { Task } from "./tasks.js";
import { threadTimeline, type KeptCallRanges } from "./threadTimeline.js";

function footage(speed = 1) {
  const base = { ...emptyTimeline("project"), version: "base" };
  base.tracks[0]!.clips = [makeMediaClip("interview", 0, 60, 0, { id: "take", speed })];
  return base;
}
const task = Task.parse({ id: "turn", projectId: "project", kind: "edit", agent: "codex", instruction: "edit",
  state: "done", createdBy: { type: "human", name: "Editor" }, createdAt: "2026-01-01T00:00:00Z", context: { threadId: "request" } });
const change = (patch: Partial<Change>) => Change.parse({ id: "cut", projectId: "project", threadId: "request", taskId: "turn",
  fromVersion: "base", toVersion: "v1", state: "approved", author: { type: "agent", name: "Scarlet" },
  description: "Edit the interview", createdAt: "2026-01-01T00:00:00Z", ...patch });

function project(versions: Timeline[], changes: Change[]) {
  const thread = buildThreads({ notes: [], tasks: [task], changes }).find(t => t.id === "request")!;
  const links = versions.map((v, i) => ({ version: v.version, parent: versions[i - 1]?.version ?? null }));
  const keptCalls: KeptCallRanges = {};
  const edits = threadTimeline(thread, versions.at(-1)!, links, id => versions.find(v => v.version === id),
    30, [{ id: "graphic", kind: "graphic" }], changes, keptCalls);
  return { edits, keptCalls };
}

it.each([0.5, 1, 2])("shows the full removed passage in the before timeline's clock at %s×", speed => {
  const before = footage(speed);
  const op = { op: "rippleDelete", start: 10, end: 16 } as const;
  const after = { ...applyOps(before, [op]), version: "v1" };
  const cut = change({ ops: [op], timelineEdits: [{ label: "Tighten", range: { start: 10, end: 10 } }] });
  expect(timelineDuration(before) - timelineDuration(after)).toBe(6);
  expect(project([before, after], [cut]).edits).toMatchObject([{ at: 10, beforeCut: { removed: { start: 10, end: 16 } } }]);
});

it("keeps a graphic's Check on its own frames after a move and speed change over an unmoved shot", () => {
  const before = footage();
  before.tracks.push(makeTrack("video", "Graphics", "overlay"));
  const add = { op: "addClip", trackId: "overlay", clip: makeMediaClip("graphic", 0, 6, 10, { id: "graphicClip" }) } as const;
  const added = { ...applyOps(before, [add]), version: "v1" };
  const move = { op: "moveClip", clipId: "graphicClip", timelineIn: 30 } as const;
  const rate = { op: "updateClip", clipId: "graphicClip", patch: { speed: 2 } } as const;
  const moved = { ...applyOps(added, [move, rate]), version: "v2" };
  const first = change({ ops: [add], timelineEdits: [{ label: "Illustrate this point", range: { start: 10, end: 16 } }],
    flags: [{ spot: 0, taskId: "turn", at: "2026-01-01T00:01:00Z", check: "Check the graphic text.", location: { version: "v1", range: { start: 11, end: 13 } } }] });
  const second = change({ id: "move", threadId: "later", taskId: undefined, fromVersion: "v1", toVersion: "v2",
    createdAt: "2026-01-02T00:00:00Z", ops: [move, rate] });
  expect(project([before, added, moved], [first, second]).edits).toMatchObject([
    { range: { start: 30, end: 33 }, reviewRange: { start: 30.5, end: 31.5 } },
  ]);
  // The checked frames straddle the split. The part that stays on the right follows its surviving clip id.
  const split = { op: "splitClip", clipId: "graphicClip", at: 12, newClipId: "tail" } as const;
  const trim = { op: "removeClip", clipId: "graphicClip" } as const;
  const moveTail = { op: "moveClip", clipId: "tail", timelineIn: 40 } as const;
  const trimmed = { ...applyOps(added, [split, trim, moveTail]), version: "v2" };
  expect(project([before, added, trimmed], [first, { ...second, ops: [split, trim, moveTail] }]).edits).toMatchObject([
    { range: { start: 40, end: 44 }, reviewRange: { start: 40, end: 41 } },
  ]);
});

it("places a rejected dialogue proposal on the surviving words after another request trims the opening", () => {
  const before = footage();
  const firstOp = { op: "rippleDelete", start: 5, end: 6 } as const;
  const first = { ...applyOps(before, [firstOp]), version: "v1" };
  const second = { ...applyOps(first, [{ op: "rippleDelete", start: 0, end: 4 }]), version: "v2" };
  const pass = change({ ops: [firstOp], cutChoices: [{ index: 0, choice: "cut", start: 5, end: 6 }, { index: 1, choice: "keep", start: 10, end: 11 }],
    cutAssessments: [{ index: 1, start: 10, end: 11, verdict: "ask", reason: "Aside" }],
    appliedReview: { originalVersion: "base", originalDuration: 60, duration: 59, joins: [{ at: 5, removed: { start: 5, end: 6 }, reviewIndex: 0 }] } });
  expect(project([before, first], [pass]).keptCalls).toEqual({ "cut/1": { start: 9, end: 10 } });
  expect(project([before, first, second], [pass]).keptCalls).toEqual({ "cut/1": { start: 5, end: 6 } });
  const partial = { ...applyOps(second, [{ op: "rippleDelete", start: 4.5, end: 5.5 }]), version: "partial" };
  expect(project([before, first, second, partial], [pass]).keptCalls).toEqual({ "cut/1": { start: 4.5, end: 5 } });
});
