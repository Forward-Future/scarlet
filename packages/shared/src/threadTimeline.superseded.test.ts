import { describe, expect, it } from "vitest";
import { applyOps, Change, makeMediaClip, makeTrack, timelineFromKeepRanges, type TimelineOp, type Timeline } from "@scarlet/timeline";
import { buildThreads, countReviewDecisions } from "./threads.js";
import { Task } from "./tasks.js";
import { threadTimeline } from "./threadTimeline.js";

const base = { ...timelineFromKeepRanges("project", "camera", [{ start: 0, end: 30 }]), version: "base" };
const at = (start: number, end = start) => ({ start, end });
function fixture(initial = base, tasks: Task[] = []) {
  const changes: Change[] = [];
  const versions = [initial];
  function save(label: string, range: ReturnType<typeof at>, change: TimelineOp[] | Timeline, threadId = "request", check?: string) {
    const from = versions.at(-1)!;
    const next = { ...(Array.isArray(change) ? applyOps(from, change) : change), version: "v" + versions.length };
    changes.push(Change.parse({ id: "c" + versions.length, threadId, taskId: threadId + "-task", projectId: "project", fromVersion: from.version, toVersion: next.version,
      author: { type: "agent", name: "Scarlet" }, state: "approved", description: label, createdAt: new Date(versions.length * 1000).toISOString(),
      timelineEdits: [{ label, range, check }], ...(Array.isArray(change) && { ops: change }) }));
    versions.push(next);
    return next;
  }
  const source = { changes, notes: [], tasks };
  const links = () => versions.map((v, i) => ({ version: v.version, parent: versions[i - 1]?.version ?? null }));
  const readVersion = (id: string) => versions.find(t => t.version === id);
  function rows() {
    const thread = buildThreads(source).find(t => t.id === "request")!;
    return threadTimeline(thread, versions.at(-1)!, links(), readVersion, 30, [], changes);
  }
  const count = () => countReviewDecisions(source, undefined, { head: versions.at(-1)!, links: links(), readVersion, fps: 30 });
  return { save, rows, count, changes };
}

describe("which edits still play on the working cut", () => {
  it("keeps identically named ripple cuts from separate saves at distinct neighboring joins", () => {
    const f = fixture();
    f.save("Trim pause", at(10), [{ op: "rippleDelete", start: 10, end: 10.25 }]);
    f.save("Trim pause", at(10.6), [{ op: "rippleDelete", start: 10.6, end: 10.85 }]);
    expect(f.rows().map(e => e.at)).toEqual([10, 10.6]);
  });

  it.each([false, true])("keeps the frame of footage between two independent cuts (flagged = %s)", flagged => {
    const f = fixture();
    const next = 10 + 1 / 30;
    const first = f.save("Retake", at(10), [{ op: "rippleDelete", start: 10, end: 11 }], "request", flagged ? "Listen to the retake" : undefined);
    const second = f.save("Breath", at(next), [{ op: "rippleDelete", start: next, end: next + 1 }], "request", flagged ? "Listen to the breath" : undefined);
    expect(second.tracks[0]!.clips[1]).toMatchObject({ sourceIn: 11, sourceOut: 11 + 1 / 30 });
    expect(f.rows().map(e => [e.changeId, e.at, e.beforeCut?.version])).toEqual([["c1", 10, "base"], ["c2", next, first.version]]);
  });

  it.each([true, false])("keeps the cut when its footage is reused elsewhere (copy enabled = %s)", enabled => {
    const f = fixture();
    f.save("Cut the retake", at(10), [{ op: "rippleDelete", start: 10, end: 12 }]);
    const copy = makeMediaClip("camera", 10, 12, 20, { enabled });
    f.save("Store alternate", at(20, 22), [{ op: "addTrack", track: { ...makeTrack("video", "Alternate", "alt"), clips: [copy] } }], "later");
    expect(f.rows()).toMatchObject([{ kind: "cut", at: 10 }]);
  });

  it.each(["removed", "resolved"])("retires a To do %s by a full timeline save", how => {
    const f = fixture();
    const marker = { id: "logo", text: "Add logo", time: 10, kind: "todo" as const, resolved: false };
    const marked = f.save("Logo", at(10), [{ op: "addMarker", marker }]);
    f.save("Unrelated snapshot", at(3), { ...marked, markers: [{ ...marker, time: 11 }] }, "later");
    expect(f.rows()).toMatchObject([{ marker: true, check: "Add logo" }]);
    f.save("Finish to-do", at(10), { ...marked, markers: how === "removed" ? [] : [{ ...marker, resolved: true }] }, "later");
    expect(f.rows()).toEqual([]);
  });

  it.each([false, true])("follows only the surviving named overlay footage through a split and move (scoped = %s)", scoped => {
    const initial = { ...timelineFromKeepRanges("project", "camera", [at(0, 90)]), version: "base" };
    const track = makeTrack("video", "Screen", "screen");
    track.clips.push(makeMediaClip("capture", 0, 30, 0, { id: "screen" }));
    initial.tracks.push(track);
    const f = fixture(initial);
    const zoom = (clipId: string, scale: number): TimelineOp => ({ op: "updateClip", clipId, patch: { transform: { scale } } });
    const range = scoped ? at(4, 18) : at(0, 30);
    f.save("Screen zoom", range, [zoom("screen", 1.5)], "request", "Check the zoom");
    f.save("Split", at(10), [{ op: "splitClip", clipId: "screen", at: 10, newClipId: "screen-right" }], "later");
    f.save("Reset left", at(0, 10), [zoom("screen", 1)], "later");
    expect(f.rows().map(e => e.range)).toEqual([at(10, scoped ? 18 : 30)]);
    f.save("Move remaining zoom", at(40, 60), [{ op: "moveClip", clipId: "screen-right", timelineIn: 40 }], "later");
    expect(f.rows().map(e => e.range)).toEqual([at(40, scoped ? 48 : 60)]);
    // Reusing the original footage with identical framing is an independent edit.
    const copy = makeMediaClip("capture", 0, 30, 0, { id: "replay", transform: { scale: 1.5 } });
    f.save("Replay", at(0, 30), [{ op: "addClip", trackId: "screen", clip: copy }], "later");
    f.save("Reset right", at(40, 60), [zoom("screen-right", 1)], "later");
    expect(f.rows()).toEqual([]);
  });

  it.each(["split", "ripple"])("follows a child with an engine-generated id after a %s", mode => {
    const f = fixture();
    const id = base.tracks[0]!.clips[0]!.id;
    const zoom = (clipId: string, scale: number): TimelineOp => ({ op: "updateClip", clipId, patch: { transform: { scale } } });
    f.save("Punch in", at(0, 30), [zoom(id, 1.5)]);
    const cut = f.save("Split the shot", at(10), mode === "split" ? [{ op: "splitClip", clipId: id, at: 10 }]
      : [{ op: "rippleDelete", start: 10, end: 12 }], "later");
    f.save("Reset left", at(0, 10), [zoom(id, 1)], "later");
    expect(f.rows().map(e => e.range)).toEqual([at(10, mode === "split" ? 30 : 28)]);
    const right = cut.tracks[0]!.clips[1]!;
    f.save("Move right", at(50), [{ op: "moveClip", clipId: right.id, timelineIn: 50 }], "later");
    expect(f.rows().map(e => e.range)).toEqual([at(50, mode === "split" ? 70 : 68)]);
  });

  it.each(["mixed", "snapshot"])("follows a generated child through a %s save that also cuts", mode => {
    const f = fixture();
    const id = base.tracks[0]!.clips[0]!.id;
    const zoom = (clipId: string, scale: number): TimelineOp => ({ op: "updateClip", clipId, patch: { transform: { scale } } });
    const zoomed = f.save("Punch in", at(0, 30), [zoom(id, 1.5)]);
    const ripple: TimelineOp = { op: "rippleDelete", start: 10, end: 12 };
    const marker: TimelineOp = { op: "addMarker", marker: { id: "note", text: "Check", time: 3, kind: "note" } } as TimelineOp;
    const cut = f.save("Cut and note", at(10), mode === "mixed" ? [ripple, marker] : applyOps(zoomed, [ripple, marker]), "later");
    f.save("Reset left", at(0, 10), [zoom(id, 1)], "later");
    expect(f.rows().map(e => e.range)).toEqual([at(10, 28)]);
    f.save("Move right", at(50), [{ op: "moveClip", clipId: cut.tracks[0]!.clips[1]!.id, timelineIn: 50 }], "later");
    expect(f.rows().map(e => e.range)).toEqual([at(50, 68)]);
    f.save("Reset right", at(50, 68), [zoom(cut.tracks[0]!.clips[1]!.id, 1)], "later");
    expect(f.rows()).toEqual([]);
  });

  it("does not adopt a later copy of the framed footage as a split piece", () => {
    const f = fixture();
    const id = base.tracks[0]!.clips[0]!.id;
    const zoom = (clipId: string, scale: number): TimelineOp => ({ op: "updateClip", clipId, patch: { transform: { scale } } });
    const zoomed = f.save("Punch in", at(0, 30), [zoom(id, 1.5)]);
    // A snapshot that lays a zoomed replay of 12–20 on a new track, while the original shot still holds that footage.
    const track = { ...makeTrack("video", "Replay", "replay"), clips: [makeMediaClip("camera", 12, 20, 40, { id: "replay", transform: { scale: 1.5 } })] };
    f.save("Replay", at(40, 48), { ...zoomed, tracks: [...zoomed.tracks, track] }, "later");
    f.save("Reset", at(0, 30), [zoom(id, 1)], "later");
    expect(f.rows()).toEqual([]);
  });

  it("keeps a zoom piece when an unrelated replay already sits on the same track", () => {
    const initial = { ...timelineFromKeepRanges("project", "camera", [at(0, 30)]), version: "base" };
    const id = initial.tracks[0]!.clips[0]!.id;
    initial.tracks[0]!.clips.push(makeMediaClip("camera", 15, 20, 40, { id: "replay" }));
    const f = fixture(initial);
    const zoom = (clipId: string, scale: number): TimelineOp => ({ op: "updateClip", clipId, patch: { transform: { scale } } });
    const zoomed = f.save("Punch in", at(0, 30), [zoom(id, 1.5)]);
    const split = applyOps(zoomed, [{ op: "rippleDelete", start: 10, end: 12 }]);
    f.save("Snapshot cut", at(10), split, "later");
    f.save("Reset left", at(0, 10), [zoom(id, 1)], "later");
    expect(f.rows().map(e => e.range)).toEqual([at(10, 28)]);
  });

  it("uses positional backtracking when markers share a save with a cut across duplicate takes", () => {
    const initial = { ...timelineFromKeepRanges("project", "camera", [at(0, 30)]), version: "base" };
    const id = initial.tracks[0]!.clips[0]!.id;
    initial.tracks[0]!.clips.push(makeMediaClip("camera", 0, 30, 40, { id: "copy" }));
    const f = fixture(initial);
    const zoom = (clipId: string, scale: number): TimelineOp => ({ op: "updateClip", clipId, patch: { transform: { scale } } });
    f.save("Punch in", at(0, 30), [zoom(id, 1.5)]);
    f.save("Cut and note", at(10), [
      { op: "rippleDelete", start: 10, end: 12 },
      { op: "addMarker", marker: { id: "note", text: "Check", time: 3, kind: "note" } } as TimelineOp,
    ], "later");
    f.save("Reset left", at(0, 10), [zoom(id, 1)], "later");
    expect(f.rows().map(e => e.range)).toEqual([at(10, 28)]);
  });

  it("retires a split child that a snapshot disabled in the same save", () => {
    const initial = { ...timelineFromKeepRanges("project", "camera", [at(0, 30)]), version: "base" };
    const track = makeTrack("video", "B-roll", "broll");
    initial.tracks.push(track);
    const f = fixture(initial);
    const placed = f.save("Add B-roll", at(0, 30), [{ op: "addClip", trackId: "broll", clip: makeMediaClip("insert", 0, 30, 0, { id: "insert" }) }]);
    const split = applyOps(placed, [{ op: "rippleDelete", start: 10, end: 12 }]);
    const disabled = { ...split, tracks: split.tracks.map(t => t.id !== "broll" ? t : {
      ...t, clips: t.clips.map(c => ({ ...c, enabled: false })),
    }) };
    f.save("Cut and disable B-roll", at(10), disabled, "later");
    expect(f.rows()).toEqual([]);
  });

  it("does not read versions of earlier cuts that predate a tracked zoom", () => {
    const changes: Change[] = [];
    const versions: Timeline[] = [base];
    const save = (label: string, range: ReturnType<typeof at>, ops: TimelineOp[], threadId: string) => {
      const from = versions.at(-1)!;
      const next = { ...applyOps(from, ops), version: "v" + versions.length };
      changes.push(Change.parse({ id: "c" + versions.length, threadId, taskId: threadId + "-task", projectId: "project", fromVersion: from.version, toVersion: next.version,
        author: { type: "agent", name: "Scarlet" }, state: "approved", description: label, createdAt: new Date(versions.length * 1000).toISOString(),
        timelineEdits: [{ label, range }], ops }));
      versions.push(next);
      return next;
    };
    save("Early cut 1", at(2), [{ op: "rippleDelete", start: 2, end: 3 }], "earlier");
    const v2 = save("Early cut 2", at(5), [{ op: "rippleDelete", start: 5, end: 6 }], "earlier");
    const clipId = v2.tracks[0]!.clips[0]!.id;
    save("Punch in", at(0, 2), [{ op: "updateClip", clipId, patch: { transform: { scale: 1.5 } } }], "request");
    const links = versions.map((v, i) => ({ version: v.version, parent: versions[i - 1]?.version ?? null }));
    const thread = buildThreads({ changes, notes: [], tasks: [] }).find(t => t.id === "request")!;
    const reads: string[] = [];
    const rows = threadTimeline(thread, versions.at(-1)!, links, v => { reads.push(v); return versions.find(t => t.version === v); }, 30, [], changes);
    expect(rows).toMatchObject([{ kind: "zoom" }]);
    expect(reads).not.toContain("base");
    expect(reads).not.toContain("v1");
  });

  it("retires a fully overwritten punch-in and keeps surviving framing on a split", () => {
    const f = fixture();
    const id = base.tracks[0]!.clips[0]!.id;
    const zoom = (clipId: string, scale: number, x = 0): TimelineOp => ({ op: "updateClip", clipId, patch: { transform: { scale, x } } });
    f.save("Punch in to 150%", at(0, 30), [zoom(id, 1.5)], "request", "Check framing");
    f.save("Pan", at(0, 30), [zoom(id, 1.5, 0.1)], "later");
    f.save("Split", at(10), [{ op: "splitClip", clipId: id, at: 10, newClipId: "right" }], "later");
    f.save("Reset left", at(0, 10), [zoom(id, 1)], "later");
    expect(f.rows()).toMatchObject([{ kind: "zoom", check: "Check framing" }]);
    f.save("Reset right", at(10, 30), [zoom("right", 1)], "later");
    expect(f.rows()).toEqual([]);
  });

  it.each(["request", "later"])("retires only the old review when a save in %s replaces footage at the join", request => {
    for (const kept of [
      [at(0, 10), at(50, 70), at(12, 30)], // Both sides survive but no longer meet.
      [at(0, 10), at(50, 50 + 1 / 30), at(12, 30)], // Even one inserted frame breaks the join.
      [at(0, 10), at(50, 70), at(18, 30)], // Only the old left edge survives.
      [at(0, 4), at(50, 70), at(12, 30)], // Only the old right edge survives.
      [at(0, 4), at(50, 70), at(18, 30)], // Neither edge survives.
      [at(0, 10), at(20, 24), at(12, 30)], // An excerpt from the same recording separates the two sides.
    ]) {
      const f = fixture();
      f.save("Trim", at(10), [{ op: "rippleDelete", start: 10, end: 12 }], "request", "Listen to the cut");
      expect(f.count()).toBe(1);
      const insert = kept[1]!;
      f.save("New answer", at(kept[0]!.end, kept[0]!.end + insert.end - insert.start),
        timelineFromKeepRanges("project", "camera", kept), request, "Check the new answer");
      expect(f.rows().map(e => e.changeId), JSON.stringify(kept)).not.toContain("c1");
      expect(f.count()).toBe(1);
    }
  });

  it("retires a trim's own check when the footage is fully restored", () => {
    const f = fixture();
    f.save("Trim", at(10), [{ op: "rippleDelete", start: 10, end: 12 }], "request", "Listen to the cut");
    f.save("Restore", at(10, 12), timelineFromKeepRanges("project", "camera", [at(0, 30)]), "later");
    expect(f.rows()).toEqual([]);
    expect(f.count()).toBe(0);
  });

  it.each(["opening", "closing"])("keeps an actual %s trim only while its remaining edge survives", edge => {
    const f = fixture();
    const span = edge === "opening" ? at(0, 2) : at(28, 30);
    f.save("Trim", at(span.start), [{ op: "rippleDelete", ...span }], "request", "Check the trim");
    f.save("Add a note", at(5), [{ op: "addMarker", marker: { id: "note", time: 5, kind: "note", text: "Here", resolved: false } }], "later");
    expect(f.count()).toBe(1);
    const kept = edge === "opening" ? [at(60, 90)] : [at(0, 28), at(50, 52)];
    f.save("Swap take", at(0, 30), timelineFromKeepRanges("project", "camera", kept), "later");
    expect(f.rows()).toEqual([]);
    expect(f.count()).toBe(0);
  });

  it.each(["stale", "current", "point"])("checks a %s flag independently of a cut that no longer exists", kind => {
    const task = Task.parse({ id: "request-task", projectId: "project", kind: "edit", agent: "codex", instruction: "Review",
      state: "done", createdBy: { type: "human", name: "Editor" }, context: { threadId: "request" } });
    const f = fixture(base, [task]);
    const first = f.save("Trim", at(10), [{ op: "rippleDelete", start: 10, end: 12 }]);
    const stale = kind === "stale";
    const after = f.save("Insert", at(10, 12), timelineFromKeepRanges("project", "camera",
      stale ? [at(0, 30)] : [at(0, 10), at(50, 52), at(12, 30)]), "later");
    const range = stale ? at(9, 11) : kind === "point" ? at(5) : at(4, 7);
    f.changes[0]!.flags = [{ spot: 0, taskId: task.id, at: new Date(stale ? 1500 : 3000).toISOString(), check: "Check the audio",
      location: { version: stale ? first.version : after.version, range } }];
    if (stale) {
      expect(f.count()).toBe(0);
      return;
    }
    expect(f.rows()).toMatchObject([{ kind: "other", reviewRange: range, check: "Check the audio" }]);
    expect(f.rows()[0]?.beforeCut).toBeUndefined();
    expect(f.count()).toBe(1);
  });

  it("leaves kept cuts in Done when the join is later separated", () => {
    const f = fixture();
    f.save("Trim", at(10), [{ op: "rippleDelete", start: 10, end: 12 }], "request", "Listen to the cut");
    f.changes[0]!.kept = [{ spot: 0, threadId: "request", at: new Date(1500).toISOString() }];
    f.save("Insert", at(10, 12), timelineFromKeepRanges("project", "camera", [at(0, 10), at(50, 52), at(12, 30)]), "later");
    expect(f.rows()).toMatchObject([{ changeId: "c1" }]);
    expect(f.count()).toBe(0);
  });

  it.each(["opening", "closing"])("retires a former interior cut now at the %s edge of the video", edge => {
    const f = fixture();
    f.save("Trim", at(10), [{ op: "rippleDelete", start: 10, end: 12 }], "request", "Listen to the cut");
    const span = edge === "opening" ? at(0, 10) : at(10, 28);
    f.save("Shorten", at(span.start), [{ op: "rippleDelete", ...span }], "later");
    expect(f.rows()).toEqual([]);
    expect(f.count()).toBe(0);
  });

  it("keeps a review when the cut moves, is covered by an overlay, or meets a neighboring cut", () => {
    const f = fixture();
    f.save("Trim", at(10), [{ op: "rippleDelete", start: 10, end: 12 }], "request", "Listen to the cut");
    f.save("New intro", at(0, 2), timelineFromKeepRanges("project", "camera", [at(50, 52), at(0, 10), at(12, 30)]), "later");
    expect(f.rows()).toMatchObject([{ changeId: "c1", at: 12, check: "Listen to the cut" }]);
    const track = makeTrack("video", "Overlay", "v2");
    track.clips.push(makeMediaClip("insert", 0, 5, 10));
    f.save("Overlay", at(10, 15), [{ op: "addTrack", track }], "later");
    expect(f.count()).toBe(1);
    f.save("Trim the next pause", at(12), [{ op: "rippleDelete", start: 12, end: 14 }], "later");
    expect(f.rows()).toMatchObject([{ changeId: "c1", at: 12, check: "Listen to the cut" }]);
    expect(f.count()).toBe(1);
  });

  it.each(["replaced", "trimmed-opening", "swallowed"])("retires an earlier cut whose surrounding section was later %s by another request", mode => {
    const f = fixture();
    f.save("Cut the pause", at(10), [{ op: "rippleDelete", start: 10, end: 12 }], "request");
    expect(f.rows()).toMatchObject([{ kind: "cut", at: 10 }]);
    if (mode === "replaced") {
      const replacement = { ...timelineFromKeepRanges("project", "camera", [at(60, 90)]), version: "replaced" };
      f.save("Use second take", at(0, 30), replacement, "later");
    } else if (mode === "trimmed-opening") {
      f.save("Trim opening", at(0), [{ op: "rippleDelete", start: 0, end: 18 }], "later");
    } else {
      f.save("Remove whole section", at(5), [{ op: "rippleDelete", start: 5, end: 23 }], "later");
    }
    expect(f.rows()).toEqual([]);
  });
});
