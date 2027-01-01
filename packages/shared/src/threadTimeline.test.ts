import { describe, expect, it, vi } from "vitest";
import * as timeline from "@scarlet/timeline";
import { adjustCut, adjustEdit, applyOps, Change, cutAdjustBounds, emptyTimeline, leftOutJoins, makeMediaClip, makeTrack, timelineDuration, timelineFromKeepRanges, type Timeline, type TimelineOp } from "@scarlet/timeline";
import { buildThreads, type Thread } from "./threads.js";
import { Task } from "./tasks.js";
import { adjustmentReview, changeRemovals, editRevisionCount, editVersion, filterSupersededEdits, matchesEdit, namedTimelineEdits, REJECT_MESSAGE, REVISED_CHECK, revisionReview, threadEditList, unlistedTodoMarkers, unlistedTodos } from "./threadEdits.js";
import { threadTimeline } from "./threadTimeline.js";

const head = { ...timelineFromKeepRanges("project", "interview", [{ start: 0, end: 3468 }]), version: "v2" };
const earlier = { ...head, version: "v1" };
const links = [{ version: "v1", parent: null }, { version: "v2", parent: "v1" }];
const change = Change.parse({ id: "batch", projectId: "project", threadId: "request",
  fromVersion: "base", toVersion: "v1", state: "approved", description: "Tighten the interview",
  author: { type: "agent", name: "Scarlet" }, createdAt: "2026-01-01T00:00:00Z" });
function thread(changes: Change[]) { return buildThreads({ changes, notes: [], tasks: [] })[0]!; }

describe("reviewing one thread on the working interview timeline", () => {
  it("shows the model's tag on the saved row before and after loading the video", () => {
    const clip = makeMediaClip("paper", 0, 7, 12, { id: "source" });
    const track = makeTrack("video", "References", "references");
    const saved = Change.parse({ ...change, fromVersion: earlier.version, toVersion: head.version,
      ops: [{ op: "addClip", trackId: track.id, clip }],
      timelineEdits: [{ label: "Study", kind: "graphic", range: { start: 12, end: 19 } }] });
    const before = { ...earlier, tracks: [...earlier.tracks, track] };
    const after = { ...head, tracks: [...head.tracks, { ...track, clips: [clip] }] };
    const media = [{ id: "paper", kind: "image" as const, name: "01.jpg" }];
    const review = thread([saved]);
    expect(threadEditList(review, media)).toMatchObject([{ kind: "graphic" }]);
    expect(threadTimeline(review, after, links, v => v === earlier.version ? before : after, 30, media))
      .toMatchObject([{ kind: "graphic" }]);
  });

  it("places a named passage without inspecting every join for missing footage", () => {
    const inspect = vi.spyOn(timeline, "straightenJoinFades");
    try {
      const range = { start: 12, end: 19 };
      const review = thread([{ ...change, toVersion: head.version, timelineEdits: [{ label: "Opening", range }] }]);
      expect(threadTimeline(review, head, links, () => earlier, 30)).toMatchObject([{ label: "Opening", range }]);
      expect(inspect).not.toHaveBeenCalled();
    } finally {
      inspect.mockRestore();
    }
  });

  it("keeps 30 independent edits, preserves links through a revision, and excludes other threads and undone work", () => {
    const named = Array.from({ length: 30 }, (_, i) => {
      const start = i < 8 ? 101 : i * 100;
      return { label: "Passage " + i, range: { start, end: start + i + 1 } };
    });
    const batch = { ...change, timelineEdits: named };
    const revision = { ...change, id: "revision", fromVersion: "v1", toVersion: "v2", createdAt: "2026-01-02T00:00:00Z",
      timelineEdits: [{ label: "Revised answer", range: { start: 102, end: 106 }, replaces: { changeId: batch.id, spot: 3 } }] };
    const other = { ...batch, id: "another", threadId: "separate" };
    const review = thread([batch, revision, other]);
    const edits = threadTimeline(review, head, links, () => earlier, 30);
    expect(edits).toHaveLength(30);
    expect(edits.filter(e => e.range.start === 101)).toHaveLength(7);
    expect(edits.find(e => matchesEdit(e, { changeId: batch.id, spot: 3 }))).toMatchObject({ changeId: "revision", range: { start: 102, end: 106 } });
    expect(edits.some(e => e.changeId === "another")).toBe(false);
    const undo = { ...head, version: "undo" };
    const restored = threadTimeline(review, undo, [...links, { version: "undo", parent: "v2", revertsVersion: "v2" }], () => earlier, 30);
    expect(restored).toHaveLength(30);
    expect(restored.find(e => e.spot === 3)?.range).toEqual(named[3]!.range);
  });

  it("works out a history once for all its threads, and again for another head", () => {
    const history = [...links, { version: "undo", parent: "v2", revertsVersion: "v2" }];
    const batch = { ...change, timelineEdits: [{ label: "Opening", range: { start: 12, end: 19 } }] };
    const second = { ...batch, id: "second", threadId: "another", fromVersion: "v1", toVersion: "v2" };
    const review = [thread([batch]), thread([second])], undo = { ...head, version: "undo" };
    const look = vi.spyOn(timeline, "historyLineage");
    try {
      const edits = (on: Timeline, versions: typeof history) => review.map(t => threadTimeline(t, on, versions, () => earlier, 30));
      const shared = [head, undo, head].map(on => edits(on, history));
      expect(look).toHaveBeenCalledTimes(3);
      expect(shared).toEqual([head, undo, head].map(on => review.map(t => threadTimeline(t, on, [...history], () => earlier, 30))));
      expect(shared[1]).not.toEqual(shared[0]);
    } finally {
      look.mockRestore();
    }
  });

  it("reads each cut an agent named to the second as the cut it made, wherever its join falls between hundredths", () => {
    // A fit-length request named its five cuts to the hundredth of a second, and the joins its removals made fell between
    // those: three of them listed as edits that weren't cuts, and the request said it made edits, not what it took out (2026-11-15).
    const removals = [{ start: 60.1234, end: 70.4567 }, { start: 120.3333, end: 135.6789 }, { start: 300.1111, end: 318.2222 }];
    const cuts = { ...change, toVersion: head.version, ops: removals.map(({ start, end }) => ({ op: "rippleDelete", start, end })).reverse(),
      timelineEdits: [{ label: "Cut the aside", range: { start: 60.12, end: 60.12 } }, { label: "Cut the walkthrough", range: { start: 110, end: 110 } },
        { label: "Cut the side note", range: { start: 274.43, end: 274.43 } }] };
    const edits = threadTimeline(thread([cuts]), head, links, () => earlier, 30);
    expect(edits.map(e => [e.label, e.kind, e.beforeCut?.removed])).toEqual([
      ["Cut the aside", "cut", removals[0]], ["Cut the walkthrough", "cut", removals[1]], ["Cut the side note", "cut", removals[2]]]);
    // A cut named by the seconds around the join a point named a hair off it already took doesn't take it too: the
    // footage is counted once.
    const both = { ...cuts, timelineEdits: [...cuts.timelineEdits, { label: "Tighten the opening", range: { start: 59, end: 61.5 } }] };
    const once = threadTimeline(thread([both]), head, links, () => earlier, 30).filter(e => e.beforeCut?.removed.start === removals[0]!.start);
    expect(once.map(e => e.label)).toEqual(["Cut the aside"]);
  });

  it("lists an edit once when a later save of the same request names it again", () => {
    // A pass that saves the video a second time lists every edit it has made so far, not only what that save changed.
    const first = { ...change, timelineEdits: [
      { label: "Remove the delivery aside", range: { start: 99, end: 99 }, check: "Direction: what do I say?" },
      { label: "Shorten the wait", range: { start: 103, end: 103 } },
      { label: "Shorten the wait", range: { start: 240, end: 240 } }] };
    const again = { ...change, id: "refine", fromVersion: "v1", toVersion: "v2", createdAt: "2026-01-02T00:00:00Z", timelineEdits: [
      { label: "Remove the delivery aside", range: { start: 99.4, end: 99.4 }, check: "Listen to the join" },
      { label: "Shorten the wait", range: { start: 103, end: 103 } },
      { label: "Shorten the wait", range: { start: 240, end: 240 } },
      { label: "Trim the restarted description", range: { start: 55, end: 55 }, check: "Edge inside a word" }] };
    const edits = threadTimeline(thread([first, again]), head, links, () => earlier, 30);
    expect(edits.map(e => [e.changeId, e.label, e.at])).toEqual([
      ["refine", "Trim the restarted description", 55], ["batch", "Remove the delivery aside", 99],
      ["batch", "Shorten the wait", 103], ["batch", "Shorten the wait", 240]]);
    // One edit to check where the two saves named one, with the latest reason to look.
    expect(edits.filter(e => e.check).map(e => [e.check, e.reviewChangeId ?? e.changeId])).toEqual([
      ["Edge inside a word", "refine"], ["Listen to the join", "refine"]]);
    // The same words somewhere else in the video are another edit, and so are two of one save's own.
    const elsewhere = { ...again, timelineEdits: [{ label: "Shorten the wait", range: { start: 500, end: 500 } }] };
    expect(threadTimeline(thread([first, elsewhere]), head, links, () => earlier, 30)).toHaveLength(4);
    const close = { ...change, timelineEdits: [{ label: "Shorten the wait", range: { start: 103, end: 103 } }, { label: "Shorten the wait", range: { start: 103.5, end: 103.5 } }] };
    expect(threadTimeline(thread([close]), head, links, () => earlier, 30)).toHaveLength(2);
  });

  it("lists a flagged edit once when its own run names it again on the same footage in other words", () => {
    // Matt's pass named the cube solve it held three times, each save in new words, and keeping it brought up the next (2026-11-16).
    const save = (id: string, at: string, label: string, check: string, taskId = "run") => ({ ...change, id, taskId, createdAt: at,
      fromVersion: "v1", toVersion: "v1", timelineEdits: [{ label, range: { start: 830.77, end: 832.83 }, check }] });
    const first = save("round4", "2026-01-02T00:00:00Z", "Kept the cube solve animation", "The cube animates for 2.1 seconds before Matt speaks.");
    const again = save("round5", "2026-01-03T00:00:00Z", "Held the cube solve animation", "The cube animates for 2.1 seconds before Matt speaks.");
    const reworded = save("round6", "2026-01-04T00:00:00Z", "Held the cube solve", "The solve animation plays for 2.1 seconds before Matt speaks.");
    const edits = threadTimeline(thread([first, again, reworded]), head, links, () => earlier, 30);
    // One edit, under the identity the editor kept, with the latest words for why to look.
    expect(edits.map(e => [e.changeId, e.spot, e.reviewRef, e.check])).toEqual([
      ["round4", 0, undefined, "The solve animation plays for 2.1 seconds before Matt speaks."]]);
    // A later request's doubt about it is new, and so is one about different footage.
    const later = save("revise", "2026-01-05T00:00:00Z", "Kept the cube solve animation", "Matt starts talking over the solve.", "another");
    expect(threadTimeline(thread([first, later]), head, links, () => earlier, 30).map(e => e.reviewRef))
      .toEqual([{ changeId: "revise", spot: 0 }]);
    const longer = { ...reworded, timelineEdits: [{ ...reworded.timelineEdits[0]!, range: { start: 830.77, end: 834 } }] };
    expect(threadTimeline(thread([first, longer]), head, links, () => earlier, 30)).toHaveLength(2);
  });

  it("translates surviving footage after an earlier ripple and keeps close dialogue joins distinct on older projects", () => {
    const afterRipple = { ...timelineFromKeepRanges("project", "interview", [{ start: 5, end: 3468 }]), version: "v2" };
    const prior = { ...change, ranges: [{ start: 19, end: 22 }] };
    expect(threadTimeline(thread([prior]), afterRipple, links, () => earlier, 30)[0]?.range).toEqual({ start: 14, end: 17 });
    const reasons = [{ start: 1, end: 1.5, reason: "False start" }, { start: 2, end: 2.5, reason: "Long pause" }];
    const cuts = { ...change, toVersion: head.version, ranges: [{ start: 1, end: 1.5 }], cutReasons: reasons,
      ops: reasons.map(({ start, end }) => ({ op: "rippleDelete", start, end })).reverse() };
    const result = threadTimeline(thread([cuts]), head, links, () => earlier, 30);
    expect(result.map(e => [e.at, e.label])).toEqual([[1, "False start"], [1.5, "Long pause"]]);
    expect(result.map(e => e.beforeCut)).toEqual(reasons.map(({ start, end }) => ({
      version: cuts.fromVersion, removed: { start, end },
    })));
    expect(result.every(e => e.range.start < e.range.end)).toBe(true);
  });

  it("flags an applied dialogue cut that carries a reason to check, and only that one", () => {
    const reasons = [{ start: 1, end: 1.5, reason: "False start", check: "A removed word starts right after the cut: watch and listen at the join." },
      { start: 2, end: 2.5, reason: "Repeated line" }];
    const cuts = { ...change, toVersion: head.version, ranges: [{ start: 1, end: 1.5 }], cutReasons: reasons,
      ops: reasons.map(({ start, end }) => ({ op: "rippleDelete", start, end })).reverse() };
    const result = threadTimeline(thread([cuts]), head, links, () => earlier, 30);
    expect(result.map(e => [e.label, e.check])).toEqual([["False start", reasons[0]!.check], ["Repeated line", undefined]]);
  });

  it("drops a cut whose footage a later save put back, and moves its reason to look to the cut that is there now", () => {
    // A pause trim took out “five point five”; a later cut was made beside it; a save of the whole timeline then put the
    // words back without naming the trim. The flag was raised on the last version, about the join that is left.
    const keep = (version: string, ranges: Array<{ start: number; end: number }>) => ({ ...timelineFromKeepRanges("project", "interview", ranges), version });
    const base = keep("base", [{ start: 0, end: 100 }]);
    const trimmed = keep("v1", [{ start: 0, end: 10 }, { start: 11, end: 100 }]);
    const both = keep("v2", [{ start: 0, end: 10 }, { start: 11, end: 20 }, { start: 21, end: 100 }]);
    const restored = keep("v3", [{ start: 0, end: 20 }, { start: 21, end: 100 }]);
    const versions = new Map([base, trimmed, both, restored].map(tl => [tl.version, tl]));
    const lineage = [{ version: "base", parent: null }, { version: "v1", parent: "base" }, { version: "v2", parent: "v1" }, { version: "v3", parent: "v2" }];
    const cut = (id: string, from: string, to: string, start: number, end: number, summary: string, createdAt: string) => ({ ...change, id, fromVersion: from, toVersion: to,
      createdAt, ops: [{ op: "rippleDelete", start, end }], ranges: [{ start, end: start }], cutReasons: [{ start, end, reason: summary, summary, kind: "pause" }] });
    const trim = { ...cut("trim", "base", "v1", 10, 11, "Tightened the pause", "2026-01-01T00:00:00Z"),
      flags: [{ spot: 0, check: "Listen to ‘and and’.", taskId: "pass", at: "2026-01-01T00:05:00Z", location: { version: "v3", range: { start: 19, end: 20.5 } } }] };
    const beside = cut("beside", "v1", "v2", 19, 20, "Cut the wait", "2026-01-01T00:01:00Z");
    const pass = Task.parse({ id: "pass", projectId: "project", kind: "edit", agent: "codex", instruction: "pass", state: "done",
      createdBy: { type: "human", name: "Editor" }, createdAt: "2026-01-01T00:00:00Z", context: { threadId: "request" } });
    const of = (changes: object[]) => buildThreads({ changes: changes.map(item => Change.parse(item)), notes: [], tasks: [pass] })[0]!;
    const listed = threadTimeline(of([trim, beside]), restored, lineage, version => versions.get(version), 30);
    expect(listed.map(e => [e.changeId, e.at, e.check])).toEqual([["beside", 20, "Listen to ‘and and’."]]);
    // Keeping it answers the flag that was raised, under that flag's own identity.
    expect(listed[0]).toMatchObject({ reviewRef: { changeId: "trim", spot: 0 }, beforeCut: { version: "v1", removed: { start: 19, end: 20 } } });
    // With no cut left at the flagged place, the flag stays as a passage to check, not as a cut.
    const whole = keep("v3", [{ start: 0, end: 100 }]);
    const alone = threadTimeline(of([trim]), whole, [{ version: "base", parent: null }, { version: "v1", parent: "base" }, { version: "v3", parent: "v1" }],
      version => version === "v3" ? whole : versions.get(version), 30);
    expect(alone).toHaveLength(1);
    expect(alone[0]).toMatchObject({ changeId: "trim", kind: "other", check: "Listen to ‘and and’." });
    expect(alone[0]).not.toHaveProperty("beforeCut");
    expect(alone[0]).not.toHaveProperty("at");
  });

  it("reads a cut named by the footage around its join as a cut, with the footage it removed", () => {
    // Named as the tool asks: the playback either side of the join, which is footage that stayed.
    const gulp = { ...change, toVersion: head.version, ops: [{ op: "rippleDelete", start: 584.05, end: 585.6 }],
      timelineEdits: [{ label: "Cut the gulp gap", range: { start: 583.3, end: 584.8 }, check: "Jump cut on the camera" }] };
    const [edit] = threadTimeline(thread([gulp]), head, links, () => earlier, 30);
    expect(edit).toMatchObject({ kind: "cut", at: 584.05, check: "Jump cut on the camera",
      beforeCut: { version: gulp.fromVersion, removed: { start: 584.05, end: 585.6 } } });

    // The fade that smooths a join moves nothing in time, so the cut still knows what it removed.
    const smoothed = { ...gulp, ops: [{ op: "updateClip", clipId: "cam", patch: { audioFadeOut: 0.03 } }, ...gulp.ops] };
    expect(threadEditList(thread([smoothed]))[0]).toMatchObject({ kind: "cut", beforeCut: { removed: { start: 584.05, end: 585.6 } } });
    // A step that moves footage leaves the removal's times in no saved version's clock.
    const moved = { ...gulp, ops: [{ op: "updateClip", clipId: "cam", patch: { timelineIn: 2 } }, ...gulp.ops] };
    expect(threadEditList(thread([moved]))[0]!.beforeCut).toBeUndefined();

    // Two close cuts each take the join nearest their middle. Later ops come first, in the clock before any of them.
    const close = { ...change, toVersion: head.version,
      ops: [{ op: "rippleDelete", start: 11, end: 12 }, { op: "rippleDelete", start: 10, end: 10.5 }],
      timelineEdits: [{ label: "Second", range: { start: 9.8, end: 11.2 } }, { label: "First", range: { start: 9.2, end: 10.8 } }] };
    expect(threadEditList(thread([close])).map(e => [e.label, e.range.start, e.beforeCut?.removed])).toEqual([
      ["First", 10, { start: 10, end: 10.5 }], ["Second", 10.5, { start: 11, end: 12 }]]);

    // One edit that made several cuts has no single join: it stays the passage it was named as.
    const several = { ...close, timelineEdits: [{ label: "Tighten the answer", range: { start: 9, end: 12 } }] };
    expect(threadEditList(thread([several]))[0]).toMatchObject({ kind: "cut", range: { start: 9, end: 12 } });
    expect(threadEditList(thread([several]))[0]!.beforeCut).toBeUndefined();
    // The review still plays one passage. Its two joins move independently with the footage.
    const kept = [{ start: 0, end: 10 }, { start: 10.5, end: 11 }, { start: 12, end: 100 }];
    const source = { ...timelineFromKeepRanges("project", "cam", kept), version: "v2" };
    const shortened = { ...timelineFromKeepRanges("project", "cam", [{ start: 3, end: 10 }, ...kept.slice(1)]), version: "v3" };
    const [grouped] = threadTimeline(thread([several]), shortened, [...links, { version: "v3", parent: "v2" }], () => source, 30);
    expect(grouped?.affected?.sort((a, b) => a.start - b.start)).toEqual([
      { start: 7, end: 7, kind: "cut", removedSeconds: .5 }, { start: 7.5, end: 7.5, kind: "cut", removedSeconds: 1 },
    ]);
  });

  it("reads what a save of the whole video removed and put back from the versions either side of it", () => {
    // Scarlet saved the finished video, not the steps that made it: the change names its edits and has no ops.
    const cut = { ...timelineFromKeepRanges("project", "interview", [{ start: 0, end: 99 }, { start: 101, end: 3468 }]), version: "v1" };
    const refined = { ...timelineFromKeepRanges("project", "interview", [{ start: 0, end: 200 }, { start: 201, end: 3468 }]), version: "v2" };
    const versions: Record<string, typeof cut> = { base: { ...earlier, version: "base" }, v1: cut, v2: refined };
    const read = (version: string) => versions[version];
    const all = [{ version: "base", parent: null }, ...links];
    const pass = { ...change, timelineEdits: [{ label: "Remove the delivery aside", range: { start: 99, end: 99 }, check: "Direction: what do I say?" }] };
    expect(threadTimeline(thread([pass]), cut, all, read, 30)).toMatchObject([{ kind: "cut", at: 99,
      beforeCut: { version: "base", removed: { start: 99, end: 101 } } }]);

    // A later save put the aside back and cut a cough. The video came out longer, and each edit is still what it did.
    const refine = { ...change, id: "refine", fromVersion: "v1", toVersion: "v2", createdAt: "2026-01-02T00:00:00Z", timelineEdits: [
      { label: "Keep the complete aside", range: { start: 99, end: 101 } },
      { label: "Cut the cough", range: { start: 200.02, end: 200.02 } },
      { label: "Tighten the score delivery", range: { start: 869, end: 869 } }] };
    const edits = threadTimeline(thread([refine]), refined, all, read, 30);
    expect(edits.map(e => [e.label, e.kind, e.at, e.beforeCut])).toEqual([
      ["Keep the complete aside", "restore", undefined, undefined],
      // Named a frame off its join, it sits on the join. What it removed is in the clock of the version before it.
      ["Cut the cough", "cut", 200, { version: "v1", removed: { start: 198, end: 199 } }],
      ["Tighten the score delivery", "other", 869, undefined]]);

    // A later save that names the first save's cut, to say it needs a look, moved nothing there: it is that cut.
    const flag = { ...change, id: "flag", fromVersion: "v1", toVersion: "v2", createdAt: "2026-01-02T00:00:00Z", timelineEdits: [
      { label: "Check the aside's join", range: { start: 99, end: 99 }, check: "Tight speech join", summary: "Removed the aside." }] };
    const kept = { ...refined, tracks: cut.tracks };
    const flagged = threadTimeline(thread([pass, flag]), kept, all, v => v === "v2" ? kept : read(v), 30);
    expect(flagged).toMatchObject([{ changeId: "batch", label: "Remove the delivery aside", kind: "cut", at: 99,
      check: "Tight speech join", reviewChangeId: flag.id, summary: "Removed the aside.", beforeCut: { version: "base", removed: { start: 99, end: 101 } } }]);
    expect(flagged).toHaveLength(1);
  });

  it("reads a save that swapped the opening for a later take as that edit, with nothing at its edges read as a cut", () => {
    // The first cut opened on the first take (10–18) and left the second (1134–1141) out. A save of the whole video put
    // the second take first. The screen laid over the opening moved with it, so the old opening's end reads half a
    // second off its join: on Matt's video that sliver made the swap a cut of “deal.” (2026-11-29).
    const screen = (at: number) => ({ ...makeTrack("video", "Screen", "v_screen"), clips: [makeMediaClip("screen", 500, 504.5, at, { id: "shot" })] });
    const first = timelineFromKeepRanges("project", "interview", [{ start: 10, end: 18 }, { start: 30, end: 1100 }, { start: 1144, end: 3468 }]);
    const swapped = timelineFromKeepRanges("project", "interview", [{ start: 1134, end: 1141 }, { start: 30, end: 1100 }, { start: 1144, end: 3468 }]);
    const versions: Record<string, typeof first> = { v1: { ...first, version: "v1", tracks: [...first.tracks, screen(3)] },
      v2: { ...swapped, version: "v2", tracks: [...swapped.tracks, screen(2.5)] } };
    const swap = { ...change, id: "swap", fromVersion: "v1", toVersion: "v2", timelineEdits: [{ label: "Used your second opening",
      range: { start: 0, end: 7 }, check: "There are two finished openings." }] };
    const edits = threadTimeline(thread([swap]), versions.v2!, links, v => versions[v], 30);
    expect(edits.map(e => [e.label, e.kind, e.range, e.at, e.beforeCut])).toEqual([["Used your second opening", "other", { start: 0, end: 7 }, undefined, undefined]]);
  });

  it("reads a later save made of steps that rolled a cut's join as that cut, on one track or on all", () => {
    // A pass cut a false start, then listened back and saved again with steps that rolled the join 0.3 s on: its row
    // “Extend end of ‘subscription.’” showed beside the cut, which stayed flagged and played its old clipped join (2026-11-20).
    const keep = (version: string, media: string, ...ranges: Array<[number, number]>) =>
      ({ ...timelineFromKeepRanges("project", media, ranges.map(([start, end]) => ({ start, end }))), version });
    const camera = { base: keep("base", "camera", [0, 3468]), v1: keep("v1", "camera", [0, 99], [101, 3468]), v2: keep("v2", "camera", [0, 99.3], [101.3, 3468]) };
    const all = ["base", "v1", "v2"].map((version, i, list) => ({ version, parent: list[i - 1] ?? null }));
    const pass = { ...change, id: "batch", fromVersion: "base", toVersion: "v1", ops: [{ op: "rippleDelete" as const, start: 99, end: 101 }],
      timelineEdits: [{ label: "Cut the false start", range: { start: 99, end: 99 }, check: "Tight outgoing edge" }] };
    const roll = { ...change, id: "roll", fromVersion: "v1", toVersion: "v2", createdAt: "2026-01-02T00:00:00Z",
      ops: [{ op: "updateClip" as const, clipId: camera.v1.tracks[0]!.clips[0]!.id, patch: { sourceOut: 99.3 } }],
      leftOut: { version: "base", joins: [{ at: 99.3, removed: { start: 99.3, end: 101.3 } }] },
      timelineEdits: [{ label: "Extend end of the word", range: { start: 99.3, end: 99.3 }, summary: "Let the word finish." }] };
    const one = threadTimeline(thread([pass, roll]), camera.v2, all, v => camera[v as keyof typeof camera], 30);
    expect(one.map(e => [e.changeId, e.label, e.kind, e.at, e.check, e.summary])).toEqual([["batch", "Cut the false start", "cut", 99.3, "Tight outgoing edge", "Let the word finish."]]);
    expect(one[0]!.beforeCut!.removed.start).toBeCloseTo(99.3);
    expect(one[0]!.beforeCut!.removed.end).toBeCloseTo(101.3);

    // A screen recording above the camera kept its join where the cut put it, and the camera's rolled a frame earlier:
    // the join named is the camera's, where the screen plays straight through, and the screen's says what the cut removes.
    const frame = 1 / 30;
    const both = (version: string, screen: Array<[number, number]>, cam: Array<[number, number]>) =>
      ({ ...keep(version, "camera", ...cam), tracks: [{ ...keep(version, "screen", ...screen).tracks[0]!, id: "screen" }, ...keep(version, "camera", ...cam).tracks] });
    const cut: Array<[number, number]> = [[0, 99], [101, 3468]];
    const layered = { base: both("base", [[0, 3468]], [[0, 3468]]), v1: both("v1", cut, cut), v2: both("v2", cut, [[0, 99 - frame], [101 - frame, 3468]]) };
    const nudge = { ...roll, leftOut: { version: "base", joins: [{ at: 99 - frame, removed: { start: 99 - frame, end: 101 - frame } }] },
      timelineEdits: [{ label: "Clean the clipped b", range: { start: 98.97, end: 98.97 }, summary: "Rolled the join back a frame." }] };
    const two = threadTimeline(thread([pass, nudge]), layered.v2, all, v => layered[v as keyof typeof layered], 30);
    expect(two.map(e => [e.changeId, e.label, e.check])).toEqual([["batch", "Cut the false start", "Tight outgoing edge"]]);
  });

  it("reads a later save that only moved a cut's join as that cut, revised", () => {
    const keep = (version: string, ...ranges: Array<[number, number]>) =>
      ({ ...timelineFromKeepRanges("project", "interview", ranges.map(([start, end]) => ({ start, end }))), version });
    const versions: Record<string, ReturnType<typeof keep>> = {
      base: keep("base", [0, 3468]),
      v1: keep("v1", [0, 99], [101, 3468]),
      // Listening back, the pass started 0.2 s earlier after the join, then let the line before it run 0.3 s longer,
      // then took the breath after it out as well.
      v2: keep("v2", [0, 99], [100.8, 3468]),
      v3: keep("v3", [0, 99.3], [100.8, 3468]),
      v4: keep("v4", [0, 99.3], [101.5, 3468]),
    };
    const read = (version: string) => versions[version];
    const all = ["base", "v1", "v2", "v3", "v4"].map((version, i, list) => ({ version, parent: list[i - 1] ?? null }));
    const save = (id: string, fromVersion: string, toVersion: string, timelineEdits: NonNullable<Change["timelineEdits"]>) =>
      ({ ...change, id, fromVersion, toVersion, createdAt: `2026-01-0${toVersion[1]}T00:00:00Z`, timelineEdits });
    const pass = save("batch", "base", "v1", [{ label: "Remove the delivery aside", range: { start: 99, end: 99 } }]);
    const right = save("right", "v1", "v2", [{ label: "Keep the price whole", range: { start: 99, end: 99 },
      check: "Listen for the start of “fifteen”", summary: "Started in the quiet before “fifteen.”" }]);
    const left = save("left", "v2", "v3", [{ label: "Finish the model number", range: { start: 99.3, end: 99.3 }, summary: "Kept the final “three.”" }]);
    const more = save("more", "v3", "v4", [{ label: "Close the breath", range: { start: 99.3, end: 99.3 }, summary: "Took out the breath after it." }]);

    // Footage put back on the right of the join: the cut is still the pass's, at the same place, and removes less.
    const once = threadTimeline(thread([pass, right]), versions.v2!, all, read, 30);
    expect(once).toHaveLength(1);
    expect(once[0]).toMatchObject({ changeId: "batch", label: "Remove the delivery aside", kind: "cut", at: 99,
      check: "Listen for the start of “fifteen”", reviewChangeId: "right", summary: "Started in the quiet before “fifteen.”",
      // Its reason to look is the later save's, so a Keep is recorded under that save's edit.
      reviewRef: { changeId: "right", spot: 0 }, beforeCut: { version: "base" } });
    expect(once[0]!.beforeCut!.removed.start).toBeCloseTo(99);
    expect(once[0]!.beforeCut!.removed.end).toBeCloseTo(100.8);

    // Put back on the left, the join moves along with it. Taking more out there is the same cut again.
    const twice = threadTimeline(thread([pass, right, left]), versions.v3!, all, read, 30);
    expect(twice.map(e => [e.changeId, e.kind, e.at, e.summary])).toEqual([["batch", "cut", 99.3, "Kept the final “three.”"]]);
    const thrice = threadTimeline(thread([pass, right, left, more]), versions.v4!, all, read, 30);
    expect(thrice.map(e => [e.changeId, e.kind, e.at, e.reviewChangeId])).toEqual([["batch", "cut", 99.3, "more"]]);
    expect(thrice[0]!.beforeCut!.removed.start).toBeCloseTo(99.3);
    expect(thrice[0]!.beforeCut!.removed.end).toBeCloseTo(101.5);

    // Put back whole, the cut is not in the video and neither is the footage an addition to it.
    const whole = { ...versions.base!, version: "v2" };
    const undo = save("undo", "v1", "v2", [{ label: "Keep the complete aside", range: { start: 99, end: 101 } }]);
    expect(threadTimeline(thread([pass, undo]), whole, all.slice(0, 3), v => v === "v2" ? whole : read(v), 30)).toEqual([]);

    // With no cut of this request at the join, footage named at a point is still a stretch of the video.
    const alone = threadTimeline(thread([right]), versions.v2!, all, read, 30);
    expect(alone).toMatchObject([{ changeId: "right", kind: "restore" }]);
    expect(alone[0]!.at).toBeUndefined();
    expect(alone[0]!.range.start).toBeCloseTo(99);
    expect(alone[0]!.range.end).toBeCloseTo(99.2);

    // A save of the whole video that took footage out somewhere else, with a punch-in named on the cut's join, didn't
    // move that join: the punch-in is an edit of its own, and the cut keeps its own sentence. What it took out
    // elsewhere and named nothing for is a cut, by what it is.
    const elsewhere = keep("v2", [0, 99], [101, 200], [210, 3468]);
    const punch = save("punch", "v1", "v2", [{ label: "Punch in", range: { start: 99, end: 99 }, summary: "Punched in on the answer." }]);
    const named = { ...pass, timelineEdits: [{ label: "Remove the delivery aside", range: { start: 99, end: 99 }, summary: "Took out the aside." }] };
    const both = threadTimeline(thread([named, punch]), elsewhere, all.slice(0, 3), v => v === "v2" ? elsewhere : read(v), 30);
    expect(both.map(e => [e.changeId, e.label, e.summary])).toEqual([["batch", "Remove the delivery aside", "Took out the aside."],
      ["punch", "Punch in", "Punched in on the answer."], ["punch", "Cut", undefined]]);
  });

  it("lists every stretch a save of the whole video took out, the ones Scarlet named no edit for as cuts", () => {
    // A first pass rewrote the timeline to tighten the dialogue: it named one edit and took footage out in three places
    // (2026-11-16: ten edits named for some two hundred joins, and the rest could not be opened).
    const keep = (version: string, ...ranges: Array<[number, number]>) =>
      ({ ...timelineFromKeepRanges("project", "interview", ranges.map(([start, end]) => ({ start, end }))), version });
    const versions: Record<string, ReturnType<typeof keep>> = {
      base: keep("base", [0, 3468]),
      v1: keep("v1", [0, 99], [101, 200], [210, 300], [300.5, 3468]),
      // A second save, naming nothing there, took 0.3 s more out before the first of those joins and cut a breath at 500.
      v2: keep("v2", [0, 98.7], [101, 200], [210, 300], [300.5, 512.5], [513, 3468]),
    };
    const read = (version: string) => versions[version];
    const all = ["base", "v1", "v2"].map((version, i, list) => ({ version, parent: list[i - 1] ?? null }));
    const save = (id: string, fromVersion: string, toVersion: string, timelineEdits: NonNullable<Change["timelineEdits"]>) =>
      ({ ...change, id, fromVersion, toVersion, createdAt: `2026-01-0${toVersion[1]}T00:00:00Z`, timelineEdits });
    const pass = save("batch", "base", "v1", [{ label: "Tighten the watch demo", range: { start: 180, end: 205 }, summary: "Cut the wait for the page." }]);
    const edits = threadTimeline(thread([pass]), versions.v1!, all, read, 30);
    expect(edits.map(e => [e.label, e.kind, e.at, e.beforeCut?.removed])).toEqual([
      ["Cut", "cut", 99, { start: 99, end: 101 }],
      // The join inside the stretch Scarlet named is that edit's, and is counted once.
      ["Tighten the watch demo", "cut", 198, { start: 200, end: 210 }],
      ["Cut", "cut", 288, { start: 300, end: 300.5 }]]);
    expect(edits.every(e => e.beforeCut?.version === "base")).toBe(true);
    expect(new Set(edits.map(e => e.spot)).size).toBe(edits.length);
    const out = edits.reduce((sum, e) => sum + (e.beforeCut!.removed.end - e.beforeCut!.removed.start), 0);
    expect(out).toBeCloseTo(timelineDuration(versions.base!) - timelineDuration(versions.v1!));

    // The second save's unnamed trim at the first join is that cut, moved; its new cut is a row of its own.
    const tidy = save("tidy", "v1", "v2", [{ label: "Hold the result", range: { start: 700, end: 705 } }]);
    const after = threadTimeline(thread([pass, tidy]), versions.v2!, all, read, 30);
    expect(after.map(e => [e.changeId, e.label])).toEqual([["batch", "Cut"], ["batch", "Tighten the watch demo"],
      ["batch", "Cut"], ["tidy", "Cut"], ["tidy", "Hold the result"]]);
    expect(after.filter(e => e.label === "Cut").every(e => e.kind === "cut" && e.beforeCut)).toBe(true);
    expect(after[0]!.beforeCut!.removed.start).toBeCloseTo(98.7);
    expect(after[0]!.beforeCut!.removed.end).toBeCloseTo(101);
  });

  it("shows the footage a change left out as it built the video from the pieces to keep, each stretch a cut", () => {
    // Scarlet built the video by placing what to keep, so what came between was never on a timeline. The engine read
    // it when the change was applied, with a version that plays it (2026-11-12: a first pass on a screen and a camera).
    const built = { ...timelineFromKeepRanges("project", "interview", [{ start: 10, end: 100 }, { start: 130, end: 200 }, { start: 201, end: 300 }, { start: 320, end: 400 }]), version: "v1" };
    const found = leftOutJoins({ ...built, tracks: built.tracks.map(t => ({ ...t, clips: [] })) }, built)!;
    const full = { ...found.original, version: "full" };
    const versions: Record<string, typeof built> = { v1: built, full };
    const clip = { op: "addClip" as const, trackId: "v1", clip: built.tracks[0]!.clips[0]! };
    const pass = { ...change, ops: [clip], leftOut: { version: "full", joins: found.joins }, timelineEdits: [
      // Named by the moment either side of its join, twice over, and once somewhere nothing was left out.
      { label: "Cut the crew handoff", range: { start: 89.8, end: 90.2 }, check: "Direction: crew handoff", summary: "Cut the note about the sound." },
      { label: "Cut the second reveal instruction", range: { start: 89.8, end: 90.2 }, check: "Direction: hold", summary: "Cut “Don’t show this yet”." },
      { label: "Keep the title beat", range: { start: 40, end: 42 }, check: "Hold" }] };
    const edits = threadTimeline(thread([pass]), built, [{ version: "v1", parent: null }], v => versions[v], 30);
    expect(edits.map(e => [e.label, e.kind, e.at, e.beforeCut?.removed, e.check])).toEqual([
      // The start of the recording and the stretches Scarlet named nothing for, each by what it is.
      ["Cut", "cut", 0, { start: 0, end: 10 }, undefined],
      ["Keep the title beat", "other", undefined, undefined, "Hold"],
      // One join, one cut: the second thing Scarlet named on it is said on the same row.
      ["Cut the crew handoff", "cut", 90, { start: 100, end: 130 }, "Direction: crew handoff"],
      ["Cut", "cut", 160, { start: 200, end: 201 }, undefined],
      ["Cut", "cut", 259, { start: 300, end: 320 }, undefined]]);
    expect(edits[2]!.summary).toBe("Cut the note about the sound. Cut “Don’t show this yet”.");
    // So it is where the first was named by the moment itself: the piece placed up to there is the video, not an edit beside the cut.
    const [handoff, ...rest] = pass.timelineEdits;
    expect(threadTimeline(thread([{ ...pass, timelineEdits: [{ ...handoff!, range: { start: 90, end: 90 } }, ...rest] }]), built, [{ version: "v1", parent: null }], v => versions[v], 30)).toEqual(edits);
    expect(edits.every(e => !e.beforeCut || e.beforeCut.version === "full")).toBe(true);
    expect(new Set(edits.map(e => e.spot)).size).toBe(edits.length);
    // The figures add up: what the cuts say came out is the recording played in full, less the video.
    const out = edits.reduce((sum, e) => sum + (e.beforeCut ? e.beforeCut.removed.end - e.beforeCut.removed.start : 0), 0);
    expect(out).toBeCloseTo(timelineDuration(full) - timelineDuration(built));
    // Before the engine has read it, the change lists what Scarlet named, as it did.
    expect(threadTimeline(thread([{ ...pass, leftOut: undefined }]), built, [{ version: "v1", parent: null }], v => versions[v], 30)).toHaveLength(3);
  });

  describe("a save that cut footage out and did something else at that join", () => {
    const base = { ...timelineFromKeepRanges("project", "interview", [{ start: 0, end: 90 }]), version: "v0" }, take = base.tracks[0]!.clips[0]!.id;
    base.tracks.push({ ...makeTrack("video", "Street", "over"), clips: [] }, { ...makeTrack("audio", "Music", "music"), clips: [] }, { ...makeTrack("caption", "Titles", "titles"), clips: [] });
    /** The footage from 20 to 25 taken out in one step, or by removing it and moving up what follows. The four seconds after it are a clip of their own. */
    const cuts: Array<[string, TimelineOp[]]> = [
      ["in one step", [{ op: "splitClip", clipId: take, at: 25, newClipId: "next" }, { op: "splitClip", clipId: "next", at: 29, newClipId: "rest" }, { op: "rippleDelete", start: 20, end: 25 }]],
      ["step by step", [{ op: "splitClip", clipId: take, at: 20, newClipId: "aside" }, { op: "splitClip", clipId: "aside", at: 25, newClipId: "next" }, { op: "splitClip", clipId: "next", at: 29, newClipId: "rest" },
        { op: "removeClip", clipId: "aside" }, { op: "moveClip", clipId: "next", timelineIn: 20 }, { op: "moveClip", clipId: "rest", timelineIn: 24 }]],
    ];
    const aside = ["Cut the aside", 20] as const, taken = ["cut", { start: 20, end: 25 }];
    const set = (patch: object): TimelineOp => ({ op: "updateClip", clipId: "next", patch });
    const lay = (trackId: string, start: number, end: number): TimelineOp => ({ op: "addClip", trackId, clip: trackId === "titles"
      ? { id: "laid", kind: "caption", enabled: true, text: "Title", timelineIn: start, timelineOut: end } : makeMediaClip(trackId, 5, 5 + end - start, start, { id: "laid" }) });
    /** What the list says of a save made of `ops`, with those edits named: the kind of each, and the footage it took out. */
    const rows = (...save: Parameters<typeof list>) => Object.fromEntries(list(...save).map(e => [e.label, [e.kind, e.beforeCut?.removed]]));
    const list = (ops: TimelineOp[], ...named: Array<readonly [string, number, number?]>) => {
      const next = { ...applyOps(base, ops), version: "v1" }, found = leftOutJoins(base, next)!, versions: Record<string, Timeline> = { v0: base, v1: next, full: { ...found.original, version: "full" } };
      const save = { ...change, fromVersion: "v0", ops, leftOut: { version: "full", joins: found.joins }, timelineEdits: named.map(([label, start, end = start]) => ({ label, range: { start, end }, summary: `${label}.` })) };
      return threadTimeline(thread([save]), next, [{ version: "v0", parent: null }, { version: "v1", parent: "v0" }], v => versions[v], 30);
    };

    describe.each(cuts)("made %s", (_, cut) => {
      it.each<[string, TimelineOp[], readonly [string, number, number], string]>([
        ["a zoom from there on", [set({ transform: { scale: 1.3 } })], ["Punch in", 20, 24], "zoom"],
        ["a level from there on", [set({ volume: 0.5 })], ["Lower the voice", 20, 24], "audio"],
        ["a grade from there on", [set({ effects: [{ type: "colorGrade", params: {} }] })], ["Warm it up", 20, 24], "overlay"],
        ["B-roll from there on", [lay("over", 20, 24)], ["B-roll", 20, 24], "overlay"],
        ["B-roll up to there", [lay("over", 16, 20)], ["B-roll", 16, 20], "overlay"],
        ["B-roll across it", [lay("over", 18, 22)], ["B-roll", 18, 22], "overlay"],
        ["a sound from there on", [lay("music", 20, 21)], ["Whoosh", 20, 21], "audio"],
        ["a sound across it", [lay("music", 19.5, 20.5)], ["Whoosh", 19.5, 20.5], "audio"],
        ["a title from there on", [lay("titles", 20, 23)], ["Title", 20, 23], "text"],
        ["a zoom and a title in one", [set({ transform: { scale: 1.3 } }), lay("titles", 20, 24)], ["Punch-in + Title", 20, 24], "other"],
      ])("lists %s as an edit of its own, whichever was named first", (_, ops, other, kind) => {
        const listed = { "Cut the aside": taken, [other[0]]: [kind, undefined] };
        expect(rows([...cut, ...ops], aside, other)).toEqual(listed);
        expect(rows([...cut, ...ops], other, aside)).toEqual(listed);
      });

      it("lists one edit for two things cut there, and for a cut and a zoom under one name", () => {
        const zoom = set({ transform: { scale: 1.3 } });
        expect(rows(cut, aside, ["Cut the cough", 20])).toEqual({ "Cut the aside": taken });
        expect(rows([...cut, zoom], aside, ["Cut the cough", 20], ["Punch in", 20, 24])).toEqual({ "Cut the aside": taken, "Punch in": ["zoom", undefined] });
        expect(list([...cut, zoom], aside, ["Cut the cough", 20], ["Punch in", 20, 24]).map(e => e.summary)).toEqual(["Cut the aside. Cut the cough.", "Punch in."]);
        expect(rows([...cut, lay("over", 50, 54)], aside, ["Tighten the answer", 18, 22], ["B-roll", 50, 54])).toEqual({ "Cut the aside": taken, "B-roll": ["overlay", undefined] });
        expect(rows([...cut, zoom], ["Cut the aside and punch in", 19, 21])).toEqual({ "Cut the aside and punch in": taken });
      });
    });
  });

  it("lists every stretch a whole first cut left out of the recording as a cut, the talk before the first line too", () => {
    // Matt's 28-minute talking head was cut to 15 by saving the pieces to keep as the whole video. That save names no
    // edits and has no steps: it listed as nothing, and the request said it took out 20 s (2026-11-23).
    const built = { ...timelineFromKeepRanges("project", "interview", [{ start: 135, end: 152 }, { start: 153, end: 300 }, { start: 320, end: 400 }]), version: "v1" };
    const found = leftOutJoins({ ...built, tracks: built.tracks.map(t => ({ ...t, clips: [] })) }, built, 30, new Map([["interview", 500]]))!;
    const versions: Record<string, typeof built> = { v1: built, full: { ...found.original, version: "full" } };
    const first = { ...change, firstCut: true, reason: "Keeps the last full try of each line.", ranges: [{ start: 0, end: timelineDuration(built) }],
      leftOut: { version: "full", joins: found.joins } };
    const edits = threadTimeline(thread([first]), built, [{ version: "v1", parent: null }], v => versions[v], 30);
    expect(edits.map(e => [e.label, e.kind, e.at, e.beforeCut?.removed])).toEqual([
      ["Cut", "cut", 0, { start: 0, end: 135 }], ["Cut", "cut", 17, { start: 152, end: 153 }],
      ["Cut", "cut", 164, { start: 300, end: 320 }], ["Cut", "cut", 244, { start: 400, end: 500 }]]);
    expect(edits.every(e => e.reason === first.reason && e.beforeCut!.version === "full")).toBe(true);
    const out = edits.reduce((sum, e) => sum + e.beforeCut!.removed.end - e.beforeCut!.removed.start, 0);
    expect(out).toBeCloseTo(500 - timelineDuration(built));
    // Picture sync then moves the picture a few frames along, so the first frame of the first cut is no longer in the
    // video. The talk before the first line is still out, and still listed, at the start.
    const synced = { ...built, version: "v2", tracks: built.tracks.map((t, i) => i ? t : { ...t, clips: t.clips.map(c => "sourceIn" in c ? { ...c, sourceIn: c.sourceIn + 0.16, sourceOut: c.sourceOut + 0.16 } : c) }) };
    const later = threadTimeline(thread([first]), synced, [{ version: "v1", parent: null }, { version: "v2", parent: "v1" }], v => ({ ...versions, v2: synced })[v], 30);
    expect(later.map(e => e.at)).toHaveLength(4);
    expect(later[0]).toMatchObject({ at: 0, beforeCut: { removed: { start: 0, end: 135 } } });
    // Before the engine has read it, the save lists as it did: one row for the whole video.
    expect(threadTimeline(thread([{ ...first, leftOut: undefined }]), built, [{ version: "v1", parent: null }], v => versions[v], 30).map(e => e.label)).toEqual(["Tighten the interview"]);
  });

  it("counts what later saves took at a first cut's joins once, however each save was made, so the cuts add up to the footage that is out", () => {
    // On Matt's talking head later saves cut the pieces either side of a first cut's joins, put a little back and
    // took a flashed frame from between two cuts. Three cuts lost both their neighbours and weren't listed, two sat
    // inside a clip, and one read as a 7.3 s cut over footage earlier cuts had taken: the total was 6 s out (2026-11-23).
    const keep = (version: string, ...ranges: [number, number][]) => ({ ...timelineFromKeepRanges("project", "interview", ranges.map(([start, end]) => ({ start, end }))), version });
    const built = keep("v1", [10, 20], [25, 30], [40, 60]);
    const found = leftOutJoins({ ...built, tracks: built.tracks.map(t => ({ ...t, clips: [] })) }, built, 30, new Map([["interview", 100]]))!;
    // A save of the whole video that names nothing takes out the middle piece and a second off each neighbour.
    const tightened = keep("v2", [10, 19], [41, 60]);
    // The next, which names its edit, rolls the join: half a second of the first piece comes back.
    const rolled = keep("v3", [10, 19.5], [41, 60]);
    const versions: Record<string, typeof built> = { v1: built, v2: tightened, v3: rolled, full: { ...found.original, version: "full" } };
    const links = [{ version: "v1", parent: null }, { version: "v2", parent: "v1" }, { version: "v3", parent: "v2" }];
    const first = { ...change, id: "first", firstCut: true, ranges: [{ start: 0, end: 35 }], leftOut: { version: "full", joins: found.joins } };
    const second = { ...change, id: "second", fromVersion: "v1", toVersion: "v2", description: "Tightened the middle", createdAt: "2026-01-01T00:01:00Z", ranges: [{ start: 9, end: 9 }] };
    const third = { ...change, id: "third", fromVersion: "v2", toVersion: "v3", description: "Let the line finish", createdAt: "2026-01-01T00:02:00Z",
      timelineEdits: [{ label: "Let the line finish", range: { start: 9.5, end: 9.5 }, check: "Listen to the end of the line" }] };
    const out = (edits: ReturnType<typeof threadTimeline>) => edits.reduce((sum, e) => sum + (e.beforeCut ? e.beforeCut.removed.end - e.beforeCut.removed.start : 0), 0);
    const after = (head: typeof built, ...changes: Change[]) => threadTimeline(thread(changes), head, links.slice(0, changes.length), v => versions[v], 30);
    const one = after(built, first), two = after(tightened, first, second), three = after(rolled, first, second, third);
    for (const [edits, head] of [[one, built], [two, tightened], [three, rolled]] as const) {
      // Every second the recording is longer than the video is in exactly one cut.
      expect(out(edits)).toBeCloseTo(100 - timelineDuration(head), 3);
      // And every cut is at the start, the end or the one join, never inside a piece.
      const joins = [0, timelineDuration(head), ...head.tracks[0]!.clips.map(clip => clip.timelineIn)];
      for (const cut of edits.filter(e => e.beforeCut)) expect(joins.some(join => Math.abs(join - cut.at!) < 1e-6)).toBe(true);
    }
    // The first cut's two joins lost the pieces either side of them, and the second save cut there too: they are one
    // join now, and one cut of all it skips, shown from the first cut's version, which plays that as one stretch.
    expect(two.filter(e => e.beforeCut && e.at === 9).map(e => [e.changeId, e.beforeCut!.removed])).toEqual([["first", { start: 19, end: 41 }]]);
    // Its row reads as the cut that took the most out, here the first edit's, which the engine names by its words.
    const merged = two.find(e => e.beforeCut && e.at === 9)!;
    expect([merged.label, merged.summary]).toEqual(["Cut", undefined]);
    // The save that rolled the join took nothing out: it is no cut of its own, and its reason to look is on a cut there.
    expect(three.some(e => e.changeId === "third" && e.beforeCut)).toBe(false);
    expect(three.filter(e => e.check === "Listen to the end of the line")).toHaveLength(1);
  });

  it("folds a save that only eased a join or moved a voice to another track into the edits round it, and puts its doubt on the cut", () => {
    // On Matt's "reimann 2" a pass that had cut and placed the interviews moved their sound to the dialogue track and
    // eased fourteen joins with two-frame fades, and each place listed as an edit of its own to look at (2026-11-23).
    const whole = { ...timelineFromKeepRanges("project", "interview", [{ start: 0, end: 100 }]), version: "v1" };
    const cutDone = { ...timelineFromKeepRanges("project", "interview", [{ start: 0, end: 40 }, { start: 50, end: 100 }]), version: "v2" };
    const [left, right] = cutDone.tracks[0]!.clips as [typeof cutDone.tracks[0]["clips"][0], typeof cutDone.tracks[0]["clips"][0]];
    const fade = 2 / 30;
    const eased = { ...cutDone, version: "v3", tracks: cutDone.tracks.map((t, i) => i ? t : { ...t, clips: [{ ...left, audioFadeOut: fade }, { ...right, audioFadeIn: fade }] }) };
    // The picture goes silent and the same footage plays on the dialogue track.
    const voice = eased.tracks[0]!.clips.map(c => ({ ...c, id: `${c.id}_audio` }));
    const moved = { ...eased, version: "v4", tracks: eased.tracks.map((t, i) => i === 0 ? { ...t, clips: t.clips.map(c => ({ ...c, volume: 0 })) } : i === 1 ? { ...t, clips: voice } : t) };
    // Turning the voice down is heard, and is an edit.
    const quieter = { ...moved, version: "v5", tracks: moved.tracks.map((t, i) => i === 1 ? { ...t, clips: t.clips.map(c => ({ ...c, volume: 0.5 })) } : t) };
    const versions = new Map([whole, cutDone, eased, moved, quieter].map(tl => [tl.version, tl]));
    const lineage = ["v1", "v2", "v3", "v4", "v5"].map((version, i, all) => ({ version, parent: i ? all[i - 1]! : null }));
    const pass = Task.parse({ id: "pass", projectId: "project", kind: "edit", agent: "codex", instruction: "pass", state: "done",
      createdBy: { type: "human", name: "Editor" }, createdAt: "2026-01-01T00:00:00Z", context: { threadId: "request" } });
    const save = (id: string, fromVersion: string, toVersion: string, description: string, minute: number, more: object) =>
      ({ ...change, id, taskId: "pass", fromVersion, toVersion, description, createdAt: `2026-01-01T00:0${minute}:00Z`, ...more });
    const cut = save("cut", "v1", "v2", "Cut the wait", 1, { ops: [{ op: "rippleDelete", start: 40, end: 50 }], ranges: [{ start: 40, end: 40 }],
      cutReasons: [{ start: 40, end: 50, reason: "A long wait", summary: "Cut the wait", kind: "pause" }] });
    const fades = save("fades", "v2", "v3", "Put two-frame fades on the join", 2, {
      ops: [{ op: "updateClip", clipId: left.id, patch: { audioFadeOut: fade } }, { op: "updateClip", clipId: right.id, patch: { audioFadeIn: fade } }],
      ranges: [{ start: 40 - fade, end: 40 + fade }],
      flags: [{ spot: 0, check: "Listen for the end of the word before the join.", taskId: "pass", at: "2026-01-01T00:05:00Z" }] });
    const move = save("move", "v3", "v4", "Put the voice on the dialogue track", 3, { ranges: [{ start: 0, end: 90 }],
      ops: [...eased.tracks[0]!.clips.map(c => ({ op: "updateClip", clipId: c.id, patch: { volume: 0 } })), ...voice.map(clip => ({ op: "addClip", trackId: eased.tracks[1]!.id, clip }))] });
    const down = save("down", "v4", "v5", "Turned the voice down", 4, { ranges: [{ start: 0, end: 90 }],
      ops: voice.map(c => ({ op: "updateClip", clipId: c.id, patch: { volume: 0.5 } })) });
    const of = (changes: object[]) => buildThreads({ changes: changes.map(item => Change.parse(item)), notes: [], tasks: [pass] })[0]!;
    const listed = threadTimeline(of([cut, fades, move, down]), quieter, lineage, version => versions.get(version), 30);
    expect(listed.map(e => [e.changeId, e.kind])).toEqual([["down", "audio"], ["cut", "cut"]]);
    // The doubt about the fade is the cut's now, kept under the fade's own identity.
    expect(listed[1]).toMatchObject({ label: "Cut the wait", check: "Listen for the end of the word before the join.", reviewRef: { changeId: "fades", spot: 0 } });
  });

  it("lists what a save took out whether or not Scarlet named its edits, for each way a video is saved", () => {
    // One model names every cut and another saves the video with one sentence about it. What came out is the same.
    const keep = (version: string, ...ranges: [number, number][]) => ({ ...timelineFromKeepRanges("project", "interview", ranges.map(([start, end]) => ({ start, end }))), version });
    const whole = keep("v1", [0, 100]), cut = keep("v2", [0, 20], [30, 60], [65, 100]);
    const links = [{ version: "v1", parent: null }, { version: "v2", parent: "v1" }];
    const versions: Record<string, typeof whole> = { v1: whole, v2: cut };
    const save = { ...change, fromVersion: "v1", toVersion: "v2", description: "Tightened the interview" };
    const amounts = (item: Change, read: Record<string, typeof whole> = versions) => threadTimeline(thread([item]), cut, links, v => read[v], 30)
      .filter(e => e.beforeCut).map(e => [e.at, Math.round((e.beforeCut!.removed.end - e.beforeCut!.removed.start) * 100) / 100]);
    const both = [[20, 10], [50, 5]];
    // The video saved whole, with nothing named and with one of its cuts named.
    expect(amounts(save)).toEqual(both);
    expect(amounts({ ...save, timelineEdits: [{ label: "Cut the aside", range: { start: 20, end: 20 } }] })).toEqual(both);
    // Footage rippled out step by step: last cut first, or each in the clock the one before left.
    expect(amounts({ ...save, ranges: [{ start: 20, end: 20 }, { start: 50, end: 50 }], ops: [{ op: "rippleDelete", start: 60, end: 65 }, { op: "rippleDelete", start: 20, end: 30 }] })).toEqual(both);
    expect(amounts({ ...save, ops: [{ op: "rippleDelete", start: 20, end: 30 }, { op: "rippleDelete", start: 50, end: 55 }] })).toEqual(both);
    // Trimmed and moved clip by clip.
    expect(amounts({ ...save, ops: [{ op: "updateClip", clipId: "a", patch: { sourceOut: 20 } }, { op: "updateClip", clipId: "b", patch: { timelineIn: 20 } }] })).toEqual(both);
    // Built from the pieces to keep, with steps: the engine read what was left out, named or not.
    const piece = { op: "addClip" as const, trackId: "v1", clip: cut.tracks[0]!.clips[0]! };
    const read = leftOutJoins({ ...cut, tracks: cut.tracks.map(t => ({ ...t, clips: [] })) }, cut)!;
    const pieces = { ...save, ops: [piece], leftOut: { version: "full", joins: read.joins } };
    const withFull = { ...versions, full: { ...read.original, version: "full" } };
    expect(amounts(pieces, withFull)).toEqual(both);
    expect(amounts({ ...pieces, timelineEdits: [{ label: "Kept the answers", range: { start: 0, end: 20 } }] }, withFull)).toEqual(both);
    // A first cut saved over a video already there, which the engine reads nothing for.
    expect(amounts({ ...save, firstCut: true, leftOut: { joins: [] } })).toEqual(both);
  });

  type Piece = [recording: string, from: number, to: number, reverse?: boolean];
  const talk = "interview", went: Piece[] = [[talk, 0, 20], ["screen", 5, 11], [talk, 20, 60]], skipped: Piece[] = [[talk, 0, 20], ["screen", 5, 11], [talk, 26, 60]];
  const handOver: Piece[] = [[talk, 0, 20], ["screen", 0, 20]];
  const teaser: Piece[] = [[talk, 100, 120], [talk, 20, 60]], earlierTake: Piece[] = [[talk, 40, 60], [talk, 20, 26], [talk, 70, 100]];
  const backwards: Piece[] = [[talk, 0, 20], [talk, 20, 26, true], [talk, 26, 60]], elsewhere: Piece[] = [[talk, 0, 20], [talk, 120, 126, true], [talk, 26, 60]];
  const placed = (version: string, pieces: Piece[]) => {
    const video = { ...emptyTimeline("project"), version };
    let at = 0;
    video.tracks[0]!.clips = pieces.map(([recording, from, to, reverse], i) => {
      const clip = makeMediaClip(recording, from, to, at, { id: "abc"[i]!, ...(reverse && { reverse }) });
      at += to - from;
      return clip;
    });
    return video;
  };
  it.each<[string, Piece[], [number, number][]]>([
    ["a shot of another recording and some of the talk around it", went, [[18, 28], [18, 26], [20, 28]]],
    ["a shot of another recording where the talk skipped as long", skipped, [[18, 28], [18, 26], [20, 28]]],
    ["the end of a teaser and the start of the talk", teaser, [[18, 22], [18, 28]]],
    ["part of a take laid between later ones", earlierTake, [[18, 22], [24, 28], [18, 28]]],
    ["part of a passage that plays backwards", backwards, [[22, 24], [20, 23], [23, 26], [18, 22], [24, 28], [18, 28]]],
    ["part of a passage from elsewhere that plays backwards", elsewhere, [[22, 24], [20, 23], [23, 26], [18, 22], [24, 28], [18, 28]]],
  ])("lists the whole of a cut that took %s, at the join it left", (_, pieces, cuts) => {
    const before = placed("v1", pieces);
    for (const [start, end] of cuts) {
      const after = { ...applyOps(before, [{ op: "rippleDelete", start, end }]), version: "v2" };
      const save = { ...change, fromVersion: "v1", toVersion: "v2", timelineEdits: [{ label: "Cut", range: { start, end: start } }] };
      expect(threadTimeline(thread([save]), after, links, () => before, 30).map(e => [e.at, e.beforeCut?.removed]), `${start} to ${end}`).toEqual([[start, { start, end }]]);
    }
  });

  /** The list after these cuts, each a save of its own made on the video the one before left: the same whether its step or the whole video was saved. */
  const afterCuts = (pieces: Piece[], ...cuts: [start: number, end: number][]) => cutsOf(placed("v0", pieces), ...cuts);
  const cutsOf = (first: Timeline, ...cuts: [start: number, end: number][]) => {
    const versions = [first];
    const saves = cuts.map(([start, end], i) => {
      versions.push({ ...applyOps(versions[i]!, [{ op: "rippleDelete", start, end }]), version: `v${i + 1}` });
      return { ...change, id: `cut ${i + 1}`, fromVersion: `v${i}`, toVersion: `v${i + 1}`, createdAt: `2026-01-01T00:0${i}:00Z`, ops: [{ op: "rippleDelete" as const, start, end }], timelineEdits: [{ label: `Cut ${i + 1}`, range: { start, end: start } }] };
    });
    const lineage = versions.map(({ version }, i) => ({ version, parent: i ? `v${i - 1}` : null }));
    const rows = (changes: Change[]) => threadTimeline(thread(changes), versions.at(-1)!, lineage, version => versions.find(v => v.version === version), 30)
      .map(e => [e.changeId, e.at, e.beforeCut?.version, e.beforeCut?.removed]);
    const listed = rows(saves);
    expect(rows(saves.map(({ ops: _ops, ...whole }) => whole))).toEqual(listed);
    return listed;
  };
  it("lists two cuts at one join as one where the picture shows some of what they took again later and the sound doesn't", () => {
    const start = placed("v0", [[talk, 0, 60], [talk, 21, 22]]);
    start.tracks.push({ ...makeTrack("audio", "Voice", "voice"), clips: [makeMediaClip(talk, 0, 60, 0, { id: "voice" })] });
    expect(cutsOf(start, [20, 24], [20, 22])).toEqual([["cut 1", 20, "v0", { start: 20, end: 26 }]]);
  });
  it("lists the whole of a cut between two shots that play backwards, the second from where the first one opened", () => {
    const pieces: Piece[] = [[talk, 104, 113, true], [talk, 113, 122, true]];
    expect(afterCuts(pieces, [7, 10])).toEqual([["cut 1", 7, "v0", { start: 7, end: 10 }]]);
  });
  it("lists a cut where one recording gives way to another at that join, though the opening leaves the same footage out", () => {
    expect(afterCuts([[talk, 50, 70], [talk, 0, 20], ["screen", 0, 15]], [38, 41])).toEqual([["cut 1", 38, "v0", { start: 38, end: 41 }]]);
  });
  it("lists a cut of a take from between two shots that run on into each other at that place, though the opening leaves the same footage out", () => {
    expect(afterCuts([[talk, 40, 60], [talk, 10, 16], [talk, 60, 100]], [20, 26])).toEqual([["cut 1", 20, "v0", { start: 20, end: 26 }]]);
  });
  it("lists the whole of a cut of the opening or the end that took all of one recording's shot and some of another's", () => {
    expect(afterCuts(handOver, [0, 22])).toEqual([["cut 1", 0, "v0", { start: 0, end: 22 }]]);
    expect(afterCuts(handOver, [18, 40])).toEqual([["cut 1", 18, "v0", { start: 18, end: 40 }]]);
  });
  it.each<[string, Piece[], [number, number][], number, number]>([
    ["the shot after it plays", [[talk, 0, 20], [talk, 100, 120, true]], [[22, 26], [18, 22]], 18, 26],
    ["the shot before it plays", [[talk, 100, 120, true], [talk, 20, 40]], [[14, 18], [12, 18]], 12, 22],
    ["both shots beside it play", [[talk, 104, 113, true], [talk, 113, 122, true]], [[8, 12], [7, 9]], 7, 13],
    ["both shots beside it play, with some of the second one left between them at first,", [[talk, 104, 113, true], [talk, 113, 122, true]], [[9.5, 12], [7, 10]], 7, 12.5],
  ])("lists two cuts at one join as one where %s backwards", (_, pieces, cuts, start, end) => {
    expect(afterCuts(pieces, ...cuts)).toEqual([["cut 1", start, "v0", { start, end }]]);
  });
  it("lists the whole of a cut where the second shot plays the last second of the first one again", () => {
    expect(afterCuts([[talk, 60, 80], [talk, 79, 100]], [17, 23])).toEqual([["cut 1", 17, "v0", { start: 17, end: 23 }]]);
  });
  it("lists two cuts at one join as one where each took from one of the two shots, a teaser and the talk", () => {
    expect(afterCuts(teaser, [18, 20], [18, 21])).toEqual([["cut 1", 18, "v0", { start: 18, end: 23 }]]);
    expect(afterCuts(teaser, [20, 23], [18, 20])).toEqual([["cut 1", 18, "v0", { start: 18, end: 23 }]]);
  });
  it.each<[string, Piece[], [number, number][], number, { start: number; end: number }]>([
    ["opening", [[talk, 120, 128], [talk, 20, 40]], [[7, 9], [0, 6], [0, 8]], 0, { start: 0, end: 16 }],
    ["end", handOver, [[16, 24], [26, 32], [14, 26]], 14, { start: 14, end: 40 }],
  ])("lists cuts that met at the %s of the video as one with all they took, though what now plays there doesn't run on into what one of them took", (_, pieces, cuts, at, removed) => {
    expect(afterCuts(pieces, ...cuts)).toEqual([["cut 1", at, "v0", removed]]);
  });
  /** The rows of conversation "a" after these saves of two conversations: footage taken out, or shots laid in at a time. */
  const afterSaves = (pieces: Piece[], ...saves: Array<["a" | "b", { cut: [number, number] } | { at: number; lay: Piece[] } | { whole: Piece[] }]>) => {
    const versions = [placed("v0", pieces)], changes = saves.map(([threadId, save], i) => {
      const before = versions[i]!, length = "lay" in save ? save.lay.reduce((sum, [, from, to]) => sum + to - from, 0) : 0;
      const after = "whole" in save ? placed("", save.whole)
        : applyOps(before, ["cut" in save ? { op: "rippleDelete", start: save.cut[0], end: save.cut[1] } : { op: "rippleInsertGap", at: save.at, duration: length }]);
      if ("lay" in save) {
        let at = save.at;
        for (const [n, [media, from, to, reverse]] of save.lay.entries()) after.tracks[0]!.clips.push(makeMediaClip(media, from, to, (at += to - from) - (to - from), { id: `laid ${i} ${n}`, ...(reverse && { reverse }) }));
        after.tracks[0]!.clips.sort((x, y) => x.timelineIn - y.timelineIn);
      }
      versions.push({ ...after, version: `v${i + 1}` });
      return { ...change, id: `save ${i + 1}`, threadId, fromVersion: `v${i}`, toVersion: `v${i + 1}`, createdAt: `2026-01-01T00:0${i}:00Z`,
        timelineEdits: [{ label: `Edit ${i + 1}`, range: "cut" in save ? { start: save.cut[0], end: save.cut[0] } : "at" in save ? { start: save.at, end: save.at + length } : { start: 0, end: timelineDuration(after) } }] };
    });
    const lineage = versions.map(({ version }, i) => ({ version, parent: i ? `v${i - 1}` : null }));
    const round = (t: number) => Math.round(t * 1000) / 1000;
    return threadTimeline(thread(changes.filter(save => save.threadId === "a")), versions.at(-1)!, lineage, version => versions.find(v => v.version === version), 30, undefined, changes)
      .flatMap(e => e.beforeCut ? [[e.changeId, round(e.at!), e.beforeCut.version, [round(e.beforeCut.removed.start), round(e.beforeCut.removed.end)]]] : []);
  };
  it("lists what is still out of a cut at the join that skips it when another conversation puts its middle back with another recording after it", () => {
    // 12 to 15 of the talk plays again, and the screen recording runs from there to where the talk goes on at 16.
    expect(afterSaves([[talk, 0, 40]], ["a", { cut: [10, 16] }], ["b", { at: 10, lay: [[talk, 12, 15], ["screen", 0, 5]] }])).toEqual([["save 1", 10, "v0", [10, 12]]]);
  });
  it.each([1, 2])("lists the whole of a cut where one recording gives way to another when a conversation lays %i more of either one's shots in at that join", shots => {
    const more = (recording: string) => ([[recording, 100, 105], [recording, 150, 155]] satisfies Piece[]).slice(0, shots);
    expect(afterSaves(handOver, ["a", { cut: [18, 22] }], ["b", { at: 18, lay: more(talk) }])).toEqual([["save 1", 18, "v0", [18, 22]]]);
    expect(afterSaves(handOver, ["a", { cut: [18, 22] }], ["b", { at: 18, lay: more("screen") }])).toEqual([["save 1", 18 + shots * 5, "v0", [18, 22]]]);
  });
  it.each<[string, Piece[]]>([["", []], [" and lays a shot of a third one in after it", [["street", 0, 5]]], [" and lays more of the second one in after it", [["screen", 100, 105]]]])(
    "lists only what is still out of a cut where one recording gives way to another once another conversation puts its start back%s", (_, more) => {
      expect(afterSaves(handOver, ["a", { cut: [18, 22] }], ["b", { at: 18, lay: [[talk, 18, 19], ...more] }])).toEqual([["save 1", 19 + more.length * 5, "v0", [19, 22]]]);
    });
  it("keeps a cut that another conversation's later one swallowed while its own has one at that join", () => {
    expect(afterSaves(teaser, ["a", { cut: [17, 19] }], ["b", { cut: [16, 19] }], ["a", { cut: [15, 17.5] }]))
      .toEqual(expect.arrayContaining([["save 1", 15, "v0", [17, 19]], ["save 3", 15, "v2", [15, 17.5]]]));
  });
  it("leaves a cut at a shot it still sits beside when one of another recording is laid in at its join, though the opening leaves the same footage out", () => {
    const [row] = afterSaves([[talk, 50, 70], [talk, 0, 20], [talk, 100, 120]], ["a", { cut: [38, 42] }], ["a", { at: 38, lay: [["screen", 0, 5]] }]);
    expect(row).toEqual(["save 1", expect.toSatisfy((at: number) => at === 38 || at === 43), "v0", [38, 42]]);
  });
  it("leaves a cut with the others at its join when a shot put back since stands between that join and a later cut's", () => {
    expect(afterSaves([[talk, 25, 40], [talk, 42, 61]], ["a", { cut: [13.6, 17.6] }], ["a", { cut: [11.5, 18.5] }], ["a", { cut: [11.2, 12.2] }],
      ["a", { at: 11.2, lay: [[talk, 36.2, 41.2]] }], ["a", { cut: [7.7, 14.7] }]))
      .toEqual([["save 5", 7.7, "v4", [7.7, 14.7]], ["save 1", 9.2, "v0", [15, 23.2]]]);
  });
  it("lists cuts that met at the end of the video as one with all they took, though one was made while what plays there now was out", () => {
    expect(afterSaves([[talk, 126, 138], [talk, 70, 78]], ["a", { cut: [7, 10] }], ["a", { cut: [11.5, 17] }], ["a", { at: 7, lay: [[talk, 133, 136]] }], ["a", { cut: [8, 14.5] }]))
      .toEqual([["save 1", 8, "v0", [8, 20]]]);
  });
  it("leaves a cut at the shot before it when a shot laid in there loses its end to the next cut", () => {
    expect(afterSaves([[talk, 0, 40]], ["a", { cut: [10, 16] }], ["a", { at: 10, lay: [["street", 0, 5]] }], ["a", { cut: [13, 17] }]))
      .toEqual([["save 1", 10, "v0", [10, 16]], ["save 3", 13, "v2", [13, 17]]]);
  });
  it("keeps a cut that lost the footage on both sides of it to later cuts where its own conversation's is", () => {
    const rows = afterSaves([[talk, 119, 146]], ["a", { cut: [106 / 30, 256 / 30] }], ["a", { at: 106 / 30, lay: [["street", 511, 517]] }], ["b", { cut: [232 / 30, 292 / 30] }], ["a", { cut: [2.7, 3.7] }]);
    expect(rows.map(([id, at]) => [id, at])).toEqual(expect.arrayContaining([["save 1", 2.7], ["save 4", 2.7]]));
  });
  it("keeps two cuts at one join together when a shot after them moves to the front", () => {
    expect(afterSaves([[talk, 0, 60]], ["a", { cut: [24, 26] }], ["a", { cut: [22, 28] }], ["b", { whole: [[talk, 40, 60], [talk, 0, 22], [talk, 30, 40]] }]))
      .toEqual([["save 1", 42, "v0", [22, 30]]]);
  });
  it("lists a cut at the join that still skips its footage when some of it plays again in a longer shot before that join", () => {
    expect(afterSaves([[talk, 6, 17], [talk, 21, 29], [talk, 37, 51]], ["a", { cut: [16.1, 21.1] }], ["a", { cut: [8.2, 16.1] }],
      ["b", { at: 8.2, lay: [[talk, 17.9, 35.6]] }], ["b", { cut: [25, 31] }]))
      .toEqual([["save 2", 8.2, "v1", [8.2, 11]], ["save 1", 25, "v0", [19, 21.1]]]);
  });
  it("keeps both cuts of a conversation listed where the later one took in both sides of the first and another conversation lays a shot in there", () => {
    expect(afterSaves(handOver, ["a", { cut: [18, 22] }], ["a", { cut: [16, 20] }], ["b", { at: 16, lay: [["street", 0, 3]] }]))
      .toEqual(expect.arrayContaining([["save 1", 19, "v0", [18, 22]], ["save 2", 19, "v1", [16, 20]]]));
  });
  it("leaves a cut of the opening or the end where it was when its footage plays again elsewhere", () => {
    expect(afterSaves([[talk, 0, 20], ["screen", 0, 10]], ["a", { cut: [0, 6] }], ["b", { at: 14, lay: [[talk, 0, 8]] }])).toEqual([["save 1", 0, "v0", [0, 6]]]);
    expect(afterSaves([["screen", 0, 10], [talk, 0, 20]], ["a", { cut: [24, 30] }], ["b", { at: 10, lay: [[talk, 12, 20]] }])).toEqual([["save 1", 32, "v0", [24, 30]]]);
  });
  it("lists two cuts at the join after a teaser as one, of all that is out there, though the talk plays the teaser again", () => {
    expect(afterCuts([[talk, 100, 110], [talk, 20, 140]], [9, 12], [8, 10])).toEqual([["cut 1", 8, "v0", { start: 8, end: 13 }]]);
    expect(afterCuts([[talk, 100, 110], [talk, 20, 140]], [10, 12], [8, 10])).toEqual([["cut 1", 8, "v0", { start: 8, end: 12 }]]);
  });
  it("lists two cuts at one join as one though the later one also took footage put back since, which the earlier one's version never played", () => {
    expect(afterSaves([[talk, 35, 66]], ["b", { cut: [10, 18] }], ["a", { cut: [5, 11] }], ["a", { at: 5, lay: [[talk, 40, 52]] }], ["a", { cut: [14, 20] }]))
      .toEqual([["save 2", 14, "v1", [10, 14]]]);
  });
  it("lists cuts of the opening of a shot that plays backwards as one", () => {
    expect(afterCuts([[talk, 0, 40, true]], [0, 4], [0, 4])).toEqual([["cut 1", 0, "v0", { start: 0, end: 8 }]]);
  });
  it("no longer lists a cut in a shot that plays backwards once another conversation has put its footage back", () => {
    expect(afterSaves([[talk, 0, 40, true]], ["a", { cut: [10, 14] }], ["b", { at: 10, lay: [[talk, 26, 30, true]] }], ["a", { cut: [0, 5] }])).toEqual([["save 3", 0, "v2", [0, 5]]]);
  });
  it("lists only the later of two cuts that took the same footage when all the first one took had been put back in between", () => {
    expect(afterSaves([[talk, 35, 66]], ["b", { cut: [10, 18] }], ["a", { cut: [5, 11] }], ["a", { at: 5, lay: [[talk, 40, 54]] }], ["a", { cut: [14, 22] }]))
      .toEqual([["save 4", 14, "v3", [14, 22]]]);
  });
  it("keeps a cut listed where one recording gives way to another when the next one takes in both sides of its join", () => {
    const rows = afterCuts([[talk, 0, 20], ["screen", 0, 10]], [18, 22], [17, 19]);
    expect(rows).toHaveLength(2);
    expect(rows).toEqual(expect.arrayContaining([["cut 1", 17, "v0", { start: 18, end: 22 }], ["cut 2", 17, "v1", { start: 17, end: 19 }]]));
  });
  it.each<[string, Piece[], [number, number], number]>([
    ["took a shot of another recording", skipped, [18, 28], 29],
    ["ran from a teaser into the talk", teaser, [18, 22], 23],
    ["ran into a passage that plays backwards", backwards, [18, 22], 23],
  ])("lists two cuts at one join as one, of all that is out there, where the first %s", (_, pieces, first, end) => {
    expect(afterCuts(pieces, first, [17, 19])).toEqual([["cut 1", 17, "v0", { start: 17, end }]]);
  });

  it("leaves out the calls the editor skipped when a pass was applied onto an edit that had moved", () => {
    const cut = (version: string, ...keep: [number, number][]) =>
      ({ ...timelineFromKeepRanges("project", "interview", keep.map(([start, end]) => ({ start, end }))), version });
    // Staged cuts are saved last first, in the clock of the version they cut. The first two touch, so the review counts them as one call.
    const reasons = [{ start: 2, end: 3, reason: "First try" }, { start: 3, end: 4, reason: "Second try" },
      { start: 8, end: 9, reason: "Long pause" }, { start: 12, end: 13, reason: "Repeated aside" }];
    const staged = { ...change, toVersion: "staged", cutReasons: reasons,
      ops: reasons.map(({ start, end }) => ({ op: "rippleDelete", start, end })).reverse() };
    const versions: Record<string, typeof head> = { staged: cut("staged", [0, 2], [4, 8], [9, 12], [13, 20]), v1: cut("v1", [0, 18]) };
    // The editor trimmed the end before applying, then skipped the first call and the last. A pass applied onto an edit
    // that moved keeps the numbers of the calls skipped, not a list of its joins.
    const applied = cut("v2", [0, 8], [9, 18]);
    const window = { spot: { start: 8, end: 8 }, range: { start: 6.5, end: 9.5 }, beforeRange: { start: 6.5, end: 10.5 } };
    const pass = { ...staged, restoredCuts: [0, 2], appliedOnto: "v1", appliedVersion: "v2", appliedWindows: [window] };
    const listed = threadTimeline(thread([pass]), applied, links, version => versions[version], 30);
    expect(listed.map(e => [e.label, e.at, e.kind, e.beforeCut])).toEqual([
      ["Long pause", 8, "cut", { version: pass.fromVersion, removed: { start: 8, end: 9 } }]]);
    expect(changeRemovals(pass)?.removed).toEqual([{ start: 8, end: 9 }]);
    // With every call skipped nothing came out, and nothing is listed.
    const kept = { ...staged, restoredCuts: [0, 1, 2], appliedOnto: "v2", appliedVersion: "v2", appliedWindows: [] };
    expect(threadEditList(thread([kept]))).toEqual([]);

    // A change whose edits the agent named doesn't say which cut each name is for. Its list is what was applied.
    const named = { ...pass, cutReasons: undefined, restoredCuts: [1],
      ops: [{ op: "rippleDelete", start: 12, end: 13 }, { op: "rippleDelete", start: 8, end: 9 }],
      timelineEdits: [{ label: "Drop the long pause", range: { start: 8, end: 8 } }, { label: "Drop the aside", range: { start: 11, end: 11 } }] };
    expect(threadTimeline(thread([named]), applied, links, version => versions[version], 30).map(e => [e.label, e.at, e.kind])).toEqual([
      [named.description, 8, "cut"]]);
  });
});

describe("listing a thread's edits in the chat", () => {
  it("keeps sibling reasons and replaces the revised edit's reason", () => {
    const sibling = "Viewers need time to read both scores.";
    const original = "The false start interrupts the score.";
    const revised = "The fade preserves the last syllable of the score.";
    const batch = Change.parse({ ...change, timelineEdits: [
      { label: "Hold the scorecard", range: { start: 9, end: 13 }, summary: "Held the scorecard.", reason: sibling },
      { label: "Mute the false start", range: { start: 10, end: 10.1 }, summary: "Muted the false start.", reason: original },
    ] });
    const revision = Change.parse({ ...change, id: "revision", fromVersion: "v1", toVersion: "v2", createdAt: "2026-01-02T00:00:00Z",
      timelineEdits: [{ label: "Fade the false start", range: { start: 10, end: 10.1 }, summary: "Faded the false start.", reason: revised,
        replaces: { changeId: batch.id, spot: 1 } }] });
    expect(threadEditList(thread([batch])).map(edit => edit.reason)).toEqual([sibling, original]);
    const edits = threadTimeline(thread([batch, revision]), head, links, () => earlier, 30);
    expect(edits.map(edit => [edit.summary, edit.reason, edit.check])).toEqual([
      ["Held the scorecard.", sibling, undefined], ["Faded the false start.", revised, undefined],
    ]);
    expect(matchesEdit(edits[1]!, { changeId: batch.id, spot: 1 })).toBe(true);
  });

  it("lists an edit the editor rejected under its own words, marked rejected, with nothing left to check", () => {
    const batch = Change.parse({ ...change, timelineEdits: [
      { label: "Hold the scorecard", range: { start: 9, end: 13 }, summary: "Held the scorecard." },
      { label: "Mute the false start", range: { start: 10, end: 10.1 }, summary: "Muted the false start.", check: "Listen to the last syllable" },
    ] });
    const back = { ...change, id: "back", fromVersion: "v1", toVersion: "v2", createdAt: "2026-01-02T00:00:00Z",
      timelineEdits: [{ label: "Restored the false start", range: { start: 10, end: 10.1 }, reason: "Put back what the rejected edit changed.",
        replaces: { changeId: batch.id, spot: 1 } }] };
    // The engine's own put-back says it is a rejection; one Scarlet made is known by the request the × sent.
    const rows = (changes: Change[], tasks: Thread["tasks"] = []) => threadTimeline({ ...thread(changes), tasks }, head, links, () => earlier, 30)
      .map(edit => [edit.label, edit.summary, edit.check, edit.rejected, edit.wasCheck]);
    const rejected = [["Hold the scorecard", "Held the scorecard.", undefined, undefined, undefined], ["Mute the false start", "Muted the false start.", undefined, true, true]];
    // The engine names its put-back as the row read when the editor rejected it, and the row keeps those words.
    const engine = { ...back, rejects: true, timelineEdits: [{ ...back.timelineEdits[0]!, label: "Mute the false start after “score”" }] };
    expect(rows([batch, Change.parse(engine)])).toEqual([rejected[0], ["Mute the false start after “score”", "Muted the false start.", undefined, true, true]]);
    const asked = { id: "task_reject", instruction: "The editor rejected edit 2.", context: { message: "Reject edit" } } as Thread["tasks"][number];
    expect(rows([batch, Change.parse({ ...back, taskId: asked.id })], [asked])).toEqual(rejected);
    // Rejecting an unflagged edit leaves wasCheck unset so it stays in See all only.
    const unflagged = { ...back, rejects: true, timelineEdits: [{ ...back.timelineEdits[0]!, label: "Hold the scorecard", replaces: { changeId: batch.id, spot: 0 } }] };
    expect(rows([batch, Change.parse(unflagged)])[0]).toEqual(["Hold the scorecard", "Held the scorecard.", undefined, true, undefined]);
    // The same change from a revision the editor typed is a revision: theirs to check again.
    expect(rows([batch, Change.parse(back)])[1]).toEqual(["Restored the false start", undefined, "Revised", undefined, undefined]);
  });

  it("numbers edits in timeline order, folds a revision into the edit it replaces, and keeps the reason to check", () => {
    const batch = { ...change, timelineEdits: [
      { label: "Raise narration volume", range: { start: 14, end: 18 }, check: "Room tone comes up with it",
        summary: "Raised the narration 4 dB, which brings the room tone up with it" },
      { label: "Trim the false start", range: { start: 1.8, end: 1.8 } },
    ] };
    const revision = { ...change, id: "revision", fromVersion: "v1", toVersion: "v2", createdAt: "2026-01-02T00:00:00Z",
      timelineEdits: [{ label: "Raise narration volume", range: { start: 14, end: 18 }, replaces: { changeId: batch.id, spot: 0 } }] };
    const listed = threadEditList(thread([batch, revision]));
    expect(listed.map(e => e.label)).toEqual(["Trim the false start", "Raise narration volume"]);
    expect(listed[1]).toMatchObject({ changeId: "revision", previous: [{ changeId: batch.id, spot: 0 }] });
    // The edit was the editor's to check and they sent it back, so its new version is theirs to check too.
    expect(listed[1]!.check).toBe(REVISED_CHECK);
    // An automatic replacement alone does not send a safe edit to review.
    const plain = { ...revision, id: "plain", timelineEdits: [{ label: "Trim the false start", range: { start: 1.8, end: 1.8 }, replaces: { changeId: batch.id, spot: 1 } }] };
    expect(threadEditList(thread([batch, plain]))[0]).toMatchObject({ changeId: "plain" });
    expect(threadEditList(thread([batch, plain]))[0]!.check).toBeUndefined();
    // A reason Scarlet gives the new version is the one it carries, also when that version is revised again.
    const flaggedAgain = { ...revision, timelineEdits: [{ ...revision.timelineEdits[0]!, check: "Peaks at the laugh" }] };
    expect(threadEditList(thread([batch, flaggedAgain]))[1]!.check).toBe("Peaks at the laugh");
    const third = { ...revision, id: "third", fromVersion: "v2", toVersion: "v3", createdAt: "2026-01-03T00:00:00Z",
      timelineEdits: [{ label: "Raise narration volume", range: { start: 14, end: 18 }, replaces: { changeId: "revision", spot: 0 } }] };
    expect(threadEditList(thread([batch, revision, third]))[1]).toMatchObject({ changeId: "third", check: REVISED_CHECK });
    expect(threadEditList(thread([batch]))[1]).toMatchObject({ check: "Room tone comes up with it",
      summary: "Raised the narration 4 dB, which brings the room tone up with it" });
    // A revision's card says what the revision did, not what the edit it replaced did.
    expect(listed[1]!.summary).toBeUndefined();
  });

  it("asks for a fresh decision on each editor-requested revision, even from Done", () => {
    const caption = { label: "Opening caption", range: { start: 1, end: 3 } };
    const original = { ...change, timelineEdits: [caption], kept: [{ threadId: "request", spot: 0, at: change.createdAt! }] };
    const request = Task.parse({ id: "rev", projectId: "project", kind: "edit", agent: "claude", state: "done",
      createdBy: { type: "human", name: "Editor" }, instruction: "Hold it longer", createdAt: "2026-01-02T00:00:00Z",
      context: { threadId: "request", changeId: original.id, editIndex: 0 } });
    const revised = { ...caption, range: { start: 1, end: 4 }, replaces: { changeId: original.id, spot: 0 } };
    const save: Change = { ...change, id: "longer", taskId: request.id, manualRevision: true, fromVersion: "v1", toVersion: "v2", createdAt: request.createdAt,
      timelineEdits: [revised, { label: "Other edit", range: { start: 10, end: 12 } }] };
    const review = { ...thread([original, save]), tasks: [request] };
    const listed = (changes: Change[], tasks = review.tasks) => threadEditList({ ...review, changes, tasks }, [], [original, save]);
    expect(threadTimeline(review, head, links, () => earlier, 30).map(e => [e.changeId, e.check]))
      .toEqual([["longer", REVISED_CHECK], ["longer", undefined]]);
    expect(listed([save])[0]!.check).toBe(REVISED_CHECK);
    expect(listed([original, { ...save, timelineEdits: [{ ...revised, check: "Check the last word." }] }])[0]!.check)
      .toBe("Check the last word.");
    expect(revisionReview(request, {})).toEqual({ manualRevision: true });
    expect(revisionReview({ ...request, createdBy: { type: "scarlet", name: "Scarlet" } }, { skipManualReview: "both" }))
      .toEqual({ skipManualReview: "adjustments" });
    // A revision saved before this rule stays settled.
    expect(listed([original, { ...save, manualRevision: undefined }])[0]!.check).toBeUndefined();
    const skip = { ...save, skipManualReview: "revision" as const };
    const flagged = { ...original, timelineEdits: [{ ...caption, check: "Check the timing." }] };
    expect(listed([flagged, skip])[0]!.check).toBeUndefined();
    expect(threadEditList({ ...review, changes: [skip] }, [], [flagged, skip])[0]!.check).toBeUndefined();
    expect(listed([flagged, { ...skip, timelineEdits: [{ ...revised, check: "Verify spelling." }] }])[0]!.check).toBe("Verify spelling.");
    expect(listed([original, { ...save, skipManualReview: "adjustments" }])[0]!.check).toBe(REVISED_CHECK);
    // A revision can save its result without naming the earlier edit.
    const unlinked = { ...save, timelineEdits: [caption] };
    expect(listed([original, unlinked]).find(e => e.changeId === save.id)?.check).toBe(REVISED_CHECK);
    expect(listed([original, { ...unlinked, skipManualReview: "both" }]).find(e => e.changeId === save.id)?.check).toBeUndefined();
    // Identical wording on a later request must not reuse the earlier Keep when the two rows fold together.
    const repeated = { ...review, changes: [{ ...original, timelineEdits: [{ ...caption, check: REVISED_CHECK }] }, unlinked] };
    expect(threadTimeline(repeated, head, links, () => earlier, 30))
      .toMatchObject([{ check: REVISED_CHECK, reviewRef: { changeId: save.id, spot: 0 } }]);
  });

  it("retires only the targeted automatic check when the next revision skips review without a replacement link", () => {
    const run = (id: string, changeId: string) => Task.parse({ id, projectId: "project", kind: "edit", agent: "claude", state: "done",
      createdBy: { type: "human", name: "Editor" }, instruction: "Revise the caption", createdAt: change.createdAt,
      context: { threadId: "request", changeId, editIndex: 0 } });
    const caption = { label: "Opening caption", range: { start: 1, end: 3 } };
    const first: Change = { ...change, taskId: "first", manualRevision: true, timelineEdits: [caption, { label: "Title", range: { start: 6, end: 8 } }] };
    const second: Change = { ...change, id: "again", taskId: "second", manualRevision: true, fromVersion: "v1", toVersion: "v2", createdAt: "2026-01-02T00:00:00Z",
      skipManualReview: "both" as const, timelineEdits: [caption] };
    const review = { ...thread([first, second]), tasks: [run("first", "initial"), run("second", first.id)] };
    expect(threadTimeline(review, head, links, () => earlier, 30).map(e => [e.label, e.check]))
      .toEqual([["Opening caption", undefined], ["Title", REVISED_CHECK]]);
    expect(threadEditList(review).filter(e => e.check).map(e => e.label)).toEqual(["Title"]);
    const flagged = { ...first, timelineEdits: [{ ...caption, check: "Check spelling." }] };
    expect(threadTimeline({ ...review, changes: [flagged, second] }, head, links, () => earlier, 30)[0]!.check).toBe("Check spelling.");
    expect(threadEditList({ ...review, changes: [first] })[0]!.check).toBe(REVISED_CHECK);
  });

  it("keeps an edit that a revision only trimmed inside listed as that edit, not as a cut at its end", () => {
    // Scarlet inserted a sponsor segment, then took a black frame off its end and named the segment again: the
    // request's one edit left the list, and the chat had no edit to open (2026-11-23).
    const v0 = { ...timelineFromKeepRanges("project", "interview", [{ start: 0, end: 200 }]), version: "v0" };
    const v1 = { ...v0, version: "v1" };
    const v2 = { ...timelineFromKeepRanges("project", "interview", [{ start: 0, end: 100.5 }, { start: 100.6, end: 200 }]), version: "v2" };
    const versions = { v0, v1, v2 };
    const history = [{ version: "v0", parent: null }, { version: "v1", parent: "v0" }, { version: "v2", parent: "v1" }];
    const inserted = { ...change, id: "insert", fromVersion: "v0", toVersion: "v1",
      timelineEdits: [{ label: "SpaceX integration", range: { start: 40, end: 100.6 }, summary: "Inserted the SpaceX integration" }] };
    const trim = { ...change, id: "trim", fromVersion: "v1", toVersion: "v2", createdAt: "2026-01-02T00:00:00Z",
      description: "Removed a black frame at the end of the SpaceX integration", ops: [{ op: "rippleDelete", start: 100.5, end: 100.6 }],
      timelineEdits: [{ label: "SpaceX integration", range: { start: 40, end: 100.5 }, summary: "Inserted the SpaceX integration",
        replaces: { changeId: "insert", spot: 0 } }] };
    const edits = threadTimeline(thread([Change.parse(inserted), Change.parse(trim)]), v2, history, version => versions[version as keyof typeof versions], 30);
    expect(edits.map(e => [e.changeId, e.label, e.range, e.beforeCut])).toEqual([["trim", "SpaceX integration", { start: 40, end: 100.5 }, undefined]]);
    expect(edits[0]!.kind).not.toBe("cut");
  });
});

describe("a doubt a later request raises about an edit already in the video", () => {
  const run = (id: string, threadId: string) => Task.parse({ id, projectId: "project", kind: "edit", agent: "codex", instruction: id,
    state: "done", createdBy: { type: "human", name: "Editor" }, createdAt: "2026-01-01T00:00:00Z", context: { threadId } });
  const pass = { ...change, id: "pass", threadId: "dialogue", taskId: "cutting", timelineEdits: [
    { label: "Keep the list cue", range: { start: 724, end: 724 } },
    { label: "Carry the quotation into the reaction", range: { start: 724, end: 728 } }] };
  const zooms = { ...change, id: "zooms", threadId: "framing", taskId: "framing-run", fromVersion: "v1", toVersion: "v2",
    createdAt: "2026-01-02T00:00:00Z", timelineEdits: [{ label: "Frame the spreadsheet", range: { start: 623, end: 724 } }] };
  const flags = [{ spot: 1, check: "Black gap and overlapping lines", taskId: "framing-run", at: "2026-01-02T00:05:00.000Z" }];

  it("lists the edit with the request that raised it, as one that needs the editor, and leaves the one that made it as it was", () => {
    const threads = buildThreads({ changes: [{ ...pass, flags }, zooms], notes: [], tasks: [run("cutting", "dialogue"), run("framing-run", "framing")] });
    const framing = threads.find(t => t.id === "framing")!, dialogue = threads.find(t => t.id === "dialogue")!;
    expect(framing.flagged?.map(c => c.id)).toEqual(["pass"]);
    expect(dialogue.flagged).toBeUndefined();
    const listed = threadTimeline(framing, head, links, () => earlier, 30);
    expect(listed.map(e => [e.changeId, e.label, e.check, e.elsewhere, e.recheck])).toEqual([
      ["zooms", "Frame the spreadsheet", undefined, undefined, undefined],
      ["pass", "Carry the quotation into the reaction", "Black gap and overlapping lines", true, flags[0]!.at]]);
    expect(threadTimeline(dialogue, head, links, () => earlier, 30).map(e => e.check)).toEqual([undefined, undefined]);
  });

  it("raises it on the request's own edit, as a new doubt a Keep before it doesn't settle", () => {
    const own = { ...pass, flags: [{ ...flags[0]!, taskId: "cutting" }] };
    const [dialogue] = buildThreads({ changes: [own], notes: [], tasks: [run("cutting", "dialogue")] });
    expect(dialogue!.flagged).toBeUndefined();
    expect(threadEditList(dialogue!).map(e => [e.spot, e.check, e.recheck, e.elsewhere])).toEqual([
      [0, undefined, undefined, undefined], [1, "Black gap and overlapping lines", flags[0]!.at, undefined]]);
  });

  it("asks the doubt raised last about an edit saved in parts, whichever part it is about", () => {
    const part = (id: string, label: string, at: number, saved: string) => ({ ...change, id, threadId: "dialogue", taskId: "cutting", reviewGroup: "demo",
      createdAt: saved, timelineEdits: [{ label, range: { start: at, end: at + 5 } }] });
    const table = part("table", "Frame the table", 20, "2026-01-01T00:00:00Z"), chart = part("chart", "Frame the chart", 40, "2026-01-01T00:01:00Z");
    const doubt = (check: string, at: string) => [{ spot: 0, check, taskId: "cutting", at }];
    const first = "2026-01-01T00:05:00.000Z", second = "2026-01-01T00:09:00.000Z";
    const row = (changes: Change[]) => {
      const [dialogue] = buildThreads({ changes, notes: [], tasks: [run("cutting", "dialogue")] });
      const edits = threadTimeline(dialogue!, head, links, () => earlier, 30);
      expect(edits).toHaveLength(1);
      const { check, checks, recheck, reviewRef } = edits[0]!;
      return { check, checks: checks?.map(c => c.check), recheck, reviewRef };
    };
    const wrong = { ...chart, flags: doubt("Is this the right number?", first) }, cropped = { ...table, flags: doubt("Is the total cropped?", second) };
    expect(row([table, wrong])).toEqual({ check: "Is this the right number?", checks: ["Is this the right number?"], recheck: first, reviewRef: { changeId: "chart", spot: 0 } });
    expect(row([cropped, wrong])).toEqual({ check: "Is the total cropped?", checks: ["Is this the right number?", "Is the total cropped?"], recheck: second, reviewRef: undefined });
    // Kept on the chart, then raised about the table: the edit needs the editor again, for that alone.
    const kept = { ...wrong, kept: [{ spot: 0, threadId: "dialogue", at: "2026-01-01T00:07:00.000Z", recheck: first }] };
    expect(row([cropped, kept])).toEqual({ check: "Is the total cropped?", checks: ["Is the total cropped?"], recheck: second, reviewRef: undefined });
    expect(row([table, kept])).toMatchObject({ check: "Is this the right number?", recheck: first, reviewRef: { changeId: "chart", spot: 0 } });
  });

  it("doesn't ask again what one Keep settled about every part of an edit, once a new doubt is raised about any of them", () => {
    const third = "2026-01-01T00:12:00.000Z";
    const part = (id: string, at: number, saved: string, check?: string) => ({ ...change, id, threadId: "dialogue", taskId: "cutting", reviewGroup: "demo",
      createdAt: saved, timelineEdits: [{ label: id, range: { start: at, end: at + 5 }, ...(check && { check }) }] });
    const doubted = (part: Change, ...doubts: Array<[string, string]>): Change => ({ ...part, flags: doubts.map(([check, at]) => ({ spot: 0, check, taskId: "cutting", at })) });
    const keptAs = (part: Change, recheck?: string): Change => ({ ...part, kept: [...part.kept ?? [], { spot: 0, threadId: "dialogue", at: third, ...(recheck && { recheck }) }] });
    const asks = (...changes: Change[]) => {
      const [dialogue] = buildThreads({ changes, notes: [], tasks: [run("cutting", "dialogue")] });
      return [threadTimeline(dialogue!, head, links, () => earlier, 30), threadEditList(dialogue!)].map(edits => {
        expect(edits).toHaveLength(1);
        return edits[0]!.checks?.map(c => c.check);
      });
    };
    const twice = (...checks: string[]) => [checks, checks];
    // Each part was saved with a question. The Keep is on the chart, whose question the row showed.
    const table = part("table", 20, "2026-01-01T00:00:00Z", "Is the table right?"), chart = part("chart", 40, "2026-01-01T00:01:00Z", "Is the chart right?");
    expect(asks(table, chart)).toEqual(twice("Is the table right?", "Is the chart right?"));
    expect(asks(table, keptAs(chart))).toEqual(twice("Is the table right?", "Is the chart right?"));
    expect(asks(doubted(table, ["Is it cropped?", third]), keptAs(chart))).toEqual(twice("Is it cropped?"));
    expect(asks(table, doubted(keptAs(chart), ["Is it cropped?", third]))).toEqual(twice("Is it cropped?"));
    // A doubt was raised about each, and one more about the table once the editor had kept the edit.
    const first = "2026-01-01T00:05:00.000Z", second = "2026-01-01T00:09:00.000Z";
    const plain = part("table", 20, "2026-01-01T00:00:00Z"), other = doubted(part("chart", 40, "2026-01-01T00:01:00Z"), ["Is the chart small?", second]);
    expect(asks(doubted(plain, ["Is the table small?", first], ["Is it cropped?", third]), other)).toEqual(twice("Is the table small?", "Is the chart small?", "Is it cropped?"));
    expect(asks(doubted(plain, ["Is the table small?", first], ["Is it cropped?", third]), keptAs(other, second))).toEqual(twice("Is it cropped?"));
    // Kept again, the row still says what that Keep settled, and not what the one before it did.
    expect(asks(keptAs(doubted(plain, ["Is the table small?", first], ["Is it cropped?", third]), third), keptAs(other, second))).toEqual(twice("Is it cropped?"));
  });

  it("opens a broad edit at the flagged footage after later cuts move it", () => {
    const working = { ...timelineFromKeepRanges("project", "interview", [{ start: 0, end: 80 }, { start: 100, end: 3468 }]), version: "v3" };
    const history = [
      { ...links[0]!, createdAt: "2026-01-01T00:00:00Z" },
      { ...links[1]!, createdAt: "2026-01-02T00:00:00Z" },
      { version: "v3", parent: "v2", createdAt: "2026-01-03T00:00:00Z" },
    ];
    const blank = { ...emptyTimeline("project"), version: "base" };
    const versions = { base: blank, v1: earlier, v2: head };
    const at = "2026-01-02T00:05:00Z";
    const edit = { ...pass, timelineEdits: [{ label: "Assemble the video", range: { start: 0, end: 3468 } }] };
    const project = (check: string, location?: NonNullable<Change["flags"]>[number]["location"]) => {
      const [review] = buildThreads({
        changes: [{ ...edit, flags: [{ spot: 0, taskId: "cutting", at, check, location }] }],
        notes: [], tasks: [run("cutting", "dialogue")],
      });
      return threadTimeline(review!, working, history, version => versions[version as keyof typeof versions], 30)[0]!;
    };
    expect(project("Check the phone comparison.", { version: "v2", range: { start: 518.4, end: 524.5 } })).toMatchObject({
      changeId: "pass", spot: 0, range: { start: 0, end: 3448 }, reviewRange: { start: 498.4, end: 504.5 },
    });
    expect(project("The comparison at 8:38.4 needs different footage.").reviewRange).toEqual({ start: 498.4, end: 498.4 });
    expect(project("Compare the moments at 8:38.4 and 8:42.").reviewRange).toBeUndefined();
    expect(project("The source recording at 8:38.4 needs a look.").reviewRange).toBeUndefined();
    expect(project("Look at 8:38.4 in the source recording.").reviewRange).toBeUndefined();
    expect(project("Check the removed footage.", { version: "v2", range: { start: 85, end: 90 } }).reviewRange).toBeUndefined();
  });

  it("opens a flag at the span its words name inside its passage, where that span is now", () => {
    const working = { ...timelineFromKeepRanges("project", "interview", [{ start: 0, end: 80 }, { start: 100, end: 3468 }]), version: "v3" };
    const history = [{ ...links[0]!, createdAt: "2026-01-01T00:00:00Z" }, { ...links[1]!, createdAt: "2026-01-02T00:00:00Z" },
      { version: "v3", parent: "v2", createdAt: "2026-01-03T00:00:00Z" }];
    const versions = { base: { ...emptyTimeline("project"), version: "base" }, v1: earlier, v2: head };
    const edit = { ...pass, timelineEdits: [{ label: "Pricing and model names", range: { start: 0, end: 3468 } }] };
    const project = (check: string) => {
      const [review] = buildThreads({
        changes: [{ ...edit, flags: [{ spot: 0, taskId: "cutting", at: "2026-01-02T00:05:00Z", check, location: { version: "v2", range: { start: 460, end: 523 } } }] }],
        notes: [], tasks: [run("cutting", "dialogue")],
      });
      return threadTimeline(review!, working, history, version => versions[version as keyof typeof versions], 30)[0]!;
    };
    // Matt's flag gave 56 seconds and named the three it meant, in the clock of the version it flagged.
    expect(project("Check the ends of ‘GLM 5.3’ and the Lithos pickup and prices at 8:38.5–8:41.6.")).toMatchObject({
      reviewRange: { start: 498.5, end: 501.6 }, reviewSays: "Check the ends of ‘GLM 5.3’ and the Lithos pickup and prices.",
      check: "Check the ends of ‘GLM 5.3’ and the Lithos pickup and prices at 8:38.5–8:41.6." });
    expect(project("Listen around 8:39 for a doubled pickup.")).toMatchObject({ reviewRange: { start: 499, end: 499 }, reviewSays: "Listen for a doubled pickup." });
    // Words with no time, or a time outside the passage, leave the passage as flagged.
    expect(project("Check the price pickup.")).toMatchObject({ reviewRange: { start: 440, end: 503 } });
    expect(project("Check the price pickup.").reviewSays).toBeUndefined();
    expect(project("Same pickup as at 2:10.").reviewRange).toEqual({ start: 440, end: 503 });
    expect(project("The source take at 8:39 is cleaner.").reviewRange).toEqual({ start: 440, end: 503 });
  });

  it("highlights the entire edit for normal clips and graphics, and narrows only for long sections, multiple spots, or explicit times", () => {
    const working = { ...timelineFromKeepRanges("project", "interview", [{ start: 0, end: 600 }]), version: "v2" };
    const history = [
      { version: "v1", parent: null, createdAt: "2026-01-01T00:00:00Z" },
      { version: "v2", parent: "v1", createdAt: "2026-01-02T00:00:00Z" },
    ];
    const at = "2026-01-02T00:05:00Z";
    const project = (
      timelineEdits: NonNullable<Change["timelineEdits"]>,
      flags: NonNullable<Change["flags"]>,
      tl = working,
    ) => {
      const [review] = buildThreads({
        changes: [{ ...pass, fromVersion: "v1", toVersion: tl.version, timelineEdits, flags }],
        notes: [], tasks: [run("cutting", "dialogue")],
      });
      return threadTimeline(review!, tl, history, v => (v === tl.version ? tl : undefined), 30)[0]!;
    };

    // Normal 10-second graphic flagged with a 1-second slice widens to the full graphic.
    expect(project(
      [{ label: "Joint statement", range: { start: 8.44, end: 18.45 } }],
      [{ spot: 0, taskId: "cutting", at, check: "Names are small on a phone.", location: { version: "v2", range: { start: 14, end: 15 } } }],
    ).reviewRange).toEqual({ start: 8.44, end: 18.45 });

    // Normal graphic with an inline check plus one localized flag also widens to the full graphic.
    expect(project(
      [{ label: "Joint statement reading", range: { start: 260.13, end: 289.46 }, check: "Original note." }],
      [{ spot: 0, taskId: "cutting", at, check: "Full paragraph is small on a phone.", location: { version: "v2", range: { start: 285, end: 286 } } }],
    )).toMatchObject({
      reviewRange: { start: 260.13, end: 289.46 },
      checks: [
        { check: "Original note." },
        { check: "Full paragraph is small on a phone.", reviewRange: { start: 260.13, end: 289.46 } },
      ],
    });

    // Long section (>= 60 s) keeps its narrow localized check window.
    expect(project(
      [{ label: "Screen recording walkthrough", range: { start: 100, end: 190 } }],
      [{ spot: 0, taskId: "cutting", at, check: "Desktop notification pops up.", location: { version: "v2", range: { start: 140, end: 142 } } }],
    ).reviewRange).toEqual({ start: 140, end: 142 });

    // Whole-video edit (>= 80% of video duration, even if < 60 s) keeps its narrow localized check window.
    const shortVideo = { ...timelineFromKeepRanges("project", "interview", [{ start: 0, end: 20 }]), version: "v2" };
    expect(project(
      [{ label: "Full clip grade", range: { start: 0, end: 20 } }],
      [{ spot: 0, taskId: "cutting", at, check: "Flash frame here.", location: { version: "v2", range: { start: 12, end: 13 } } }],
      shortVideo,
    ).reviewRange).toEqual({ start: 12, end: 13 });

    // Multiple distinct check spots on one graphic stay localized so each Check pill plays its own moment.
    expect(project(
      [{ label: "Joint statement", range: { start: 8, end: 18 } }],
      [
        { spot: 0, taskId: "cutting", at, check: "Title enters late.", location: { version: "v2", range: { start: 9, end: 10 } } },
        { spot: 0, taskId: "cutting", at, check: "Tail clips early.", location: { version: "v2", range: { start: 16, end: 17 } } },
      ],
    )).toMatchObject({
      reviewRange: { start: 16, end: 17 },
      checks: [
        { check: "Title enters late.", reviewRange: { start: 9, end: 10 } },
        { check: "Tail clips early.", reviewRange: { start: 16, end: 17 } },
      ],
    });

    // Explicit timestamp named in the note text stays at that point because the time is stripped into reviewSays.
    expect(project(
      [{ label: "Joint statement", range: { start: 8, end: 18 } }],
      [{ spot: 0, taskId: "cutting", at, check: "Flicker at 0:14.", location: { version: "v2", range: { start: 13, end: 15 } } }],
    )).toMatchObject({
      reviewRange: { start: 14, end: 14 },
      reviewSays: "Flicker.",
    });

    // Disjoint reviewRange outside the edit stays untouched.
    expect(project(
      [{ label: "Joint statement", range: { start: 8, end: 18 } }],
      [{ spot: 0, taskId: "cutting", at, check: "Check later callback.", location: { version: "v2", range: { start: 70, end: 71 } } }],
    ).reviewRange).toEqual({ start: 70, end: 71 });
  });

  it("puts a revision the raising request made of it in its place", () => {
    const revision = { ...zooms, id: "fix", timelineEdits: [{ label: "Close the gap", range: { start: 724, end: 726 }, replaces: { changeId: "pass", spot: 1 } }] };
    const [framing] = buildThreads({ changes: [{ ...pass, flags }, revision], notes: [], tasks: [run("framing-run", "framing")] })
      .filter(t => t.id === "framing");
    expect(threadEditList(framing!).map(e => [e.changeId, e.check, e.previous])).toEqual([["fix", REVISED_CHECK, [{ changeId: "pass", spot: 1 }]]]);
    // The editor's request about it from that request's card stays there, and doesn't join the two requests.
    const revise = Task.parse({ ...run("revise-run", "framing"), kind: "revise", context: { threadId: "framing", changeId: "pass", editIndex: 1 } });
    const threads = buildThreads({ changes: [{ ...pass, flags }, revision], notes: [], tasks: [run("cutting", "dialogue"), run("framing-run", "framing"), revise] });
    expect(threads.map(t => [t.id, t.tasks.map(x => x.id)])).toEqual(expect.arrayContaining([["dialogue", ["cutting"]], ["framing", ["framing-run", "revise-run"]]]));
  });

  it("lists the edit as it is now once the request that made it revised it, and not the version it replaced", () => {
    // The dialogue request revised its own edit after the framing request raised the doubt.
    const own = { ...change, id: "own-fix", threadId: "dialogue", taskId: "cutting-fix", fromVersion: "v1", toVersion: "v2", createdAt: "2026-01-03T00:00:00Z",
      timelineEdits: [{ label: "Close the gap", range: { start: 724, end: 726 }, replaces: { changeId: "pass", spot: 1 } }] };
    const threads = buildThreads({ changes: [{ ...pass, flags }, zooms, own], notes: [], tasks: [run("cutting", "dialogue"), run("framing-run", "framing"), run("cutting-fix", "dialogue")] });
    const framing = threads.find(t => t.id === "framing")!, dialogue = threads.find(t => t.id === "dialogue")!;
    expect(framing.flagged?.map(c => c.id)).toEqual(["pass", "own-fix"]);
    expect(dialogue.changes.map(c => c.id)).toEqual(["pass", "own-fix"]);
    expect(threadEditList(framing).map(e => [e.changeId, e.label, e.check, e.elsewhere, e.previous])).toEqual([
      ["zooms", "Frame the spreadsheet", undefined, undefined, []],
      ["own-fix", "Close the gap", REVISED_CHECK, true, [{ changeId: "pass", spot: 1 }]]]);
    // The request that raised the doubt sees the waiver even though it doesn't own the revision task.
    const skipped = { ...framing, flagged: [{ ...pass, flags }, { ...own, skipManualReview: "revision" as const }] };
    expect(threadEditList(skipped).find(e => e.changeId === own.id)?.check).toBeUndefined();
    // Undoing the revision puts the version with the doubt back in the video, and back in the list.
    const undone = threadTimeline(framing, { ...head, version: "undo" }, [...links, { version: "undo", parent: "v2", revertsVersion: "v2" }], () => earlier, 30);
    expect(undone.filter(e => e.elsewhere).map(e => [e.changeId, e.check])).toEqual([["pass", flags[0]!.check]]);
  });

  it("stops asking about the edit in every request that doubted it once it is rejected in any of them, until that is undone", () => {
    const doubted = { ...pass, flags: [...flags, { ...flags[0]!, taskId: "sound-run", check: "The overlap clicks" }] };
    const back = { ...change, id: "back", fromVersion: "v1", toVersion: "v2", createdAt: "2026-01-03T00:00:00Z",
      timelineEdits: [{ label: "Carry the quotation into the reaction", range: { start: 724, end: 728 }, replaces: { changeId: "pass", spot: 1 } }] };
    // What each request says of the edit: what it asks about it, or that it was rejected.
    const says = (rejection: Change, working = head, history: typeof links = links) => {
      const changes = [doubted, rejection];
      const asked = Task.parse({ ...run("reject-run", "sound"), context: { threadId: "sound", message: REJECT_MESSAGE, changeId: "pass", editIndex: 1 } });
      const threads = buildThreads({ changes, notes: [], tasks: [run("cutting", "dialogue"), run("framing-run", "framing"), run("sound-run", "sound"), asked] });
      return Object.fromEntries(["dialogue", "framing", "sound"].map(id => [id,
        threadTimeline(threads.find(t => t.id === id)!, working, history, () => earlier, 30, undefined, changes)
          .filter(e => e.label === "Carry the quotation into the reaction").map(e => e.rejected ? "Rejected" : e.check)]));
    };
    // The engine's own put-back, from the request that made the edit and from one that doubted it.
    expect(says({ ...back, threadId: "dialogue", rejects: true })).toEqual({ dialogue: ["Rejected"], framing: [], sound: [] });
    expect(says({ ...back, threadId: "sound", rejects: true })).toEqual({ dialogue: [], framing: [], sound: ["Rejected"] });
    // One Scarlet made because the editor pressed Reject.
    expect(says({ ...back, threadId: "sound", taskId: "reject-run" })).toEqual({ dialogue: [], framing: [], sound: ["Rejected"] });
    // Undone, the edit is in the video again and each doubt is asked again as it was.
    expect(says({ ...back, threadId: "dialogue", rejects: true }, { ...head, version: "undo" }, [...links, { version: "undo", parent: "v2", revertsVersion: "v2" }]))
      .toEqual({ dialogue: [undefined], framing: ["Black gap and overlapping lines"], sound: ["The overlap clicks"] });
  });

  it("tells an edit that only left a marker for the editor from one that changed the video", () => {
    // Asked on camera to put comparison footage on screen, Scarlet had none and marked the spots instead (Nov 16 2026).
    const marks = { ...change, id: "marks", fromVersion: "v1", toVersion: "v2", ops: [
      { op: "addMarker", marker: { id: "fall", time: 118.28, kind: "todo", text: "Comparison footage needed", resolved: false } },
      { op: "addMarker", marker: { id: "boat", time: 144.21, kind: "todo", text: "Comparison footage needed", resolved: false } }],
      timelineEdits: [
        { label: "Fall Guys comparison footage", range: { start: 118.28, end: 120.07 }, check: "Add the Opus and Sol gameplay captures" },
        { label: "Boat comparison footage", range: { start: 144.21, end: 144.21 }, check: "Add the other boat renders" }] };
    const edits = threadTimeline(thread([marks]), head, links, () => earlier, 30);
    expect(edits.map(e => [e.label, e.marker])).toEqual([["Fall Guys comparison footage", true], ["Boat comparison footage", true]]);

    // A zoom named where a marker also sits changed the picture there: it is a zoom, not a marker.
    const zoomed = { ...marks, id: "zoomed", ops: [marks.ops[0]!, { op: "updateClip", clipId: "missing", patch: { transform: { scale: 1.2 } } }],
      timelineEdits: [marks.timelineEdits[0]!] };
    expect(threadTimeline(thread([zoomed]), head, links, () => earlier, 30)[0]?.marker).toBeUndefined();
  });

  it("keeps what a marker asks of the editor through a revision, and keeps it waiting on them", () => {
    const boat = { op: "addMarker", marker: { id: "boat", time: 144.21, kind: "todo", text: "Comparison footage needed", resolved: false } };
    const marks = { ...change, id: "marks", fromVersion: "v1", toVersion: "v2", ops: [boat],
      timelineEdits: [{ label: "Boat comparison footage", range: { start: 144.21, end: 144.21 }, check: "Add the other boat renders" }] };
    expect(threadEditList(thread([marks]))[0]).toMatchObject({ marker: true, todo: "Add the other boat renders", check: "Add the other boat renders" });
    // Moved by updateMarker, the revision is still a marker, still asks what it asked, and waits on the editor as revised.
    const moved = { ...change, id: "moved", fromVersion: "v2", toVersion: "v3", createdAt: "2026-01-02T00:00:00Z",
      ops: [{ op: "updateMarker", markerId: "boat", patch: { time: 146 } }],
      timelineEdits: [{ label: "Boat comparison footage", range: { start: 146, end: 146 }, replaces: { changeId: "marks", spot: 0 } }] };
    expect(threadEditList(thread([marks, moved]))).toMatchObject([{ changeId: "moved", marker: true,
      todo: "Add the other boat renders", check: REVISED_CHECK, previous: [{ changeId: "marks", spot: 0 }] }]);
    // Replaced by a new marker, it asks what the new one says.
    const replaced = { ...moved, id: "replaced", ops: [{ op: "removeMarker", markerId: "boat" },
      { op: "addMarker", marker: { id: "boat2", time: 146, kind: "todo", text: "Add the Sol boat render", resolved: false } }] };
    expect(threadEditList(thread([marks, replaced]))).toMatchObject([{ marker: true, todo: "Add the Sol boat render", check: REVISED_CHECK }]);
  });

  it("keeps Scarlet's to-do through a move when the saved timeline only says what the marker still says", () => {
    const boat = { id: "boat", time: 144.21, kind: "todo" as const, text: "Comparison footage needed", resolved: false };
    const v2 = { ...head, version: "v2", markers: [boat] }, v3 = { ...head, version: "v3", markers: [{ ...boat, time: 146 }] };
    const versions: Record<string, typeof head> = { v1: earlier, v2, v3 };
    const read = (version: string) => versions[version];
    const marks = { ...change, id: "marks", fromVersion: "v1", toVersion: "v2", ops: [{ op: "addMarker", marker: boat }],
      timelineEdits: [{ label: "Boat comparison footage", range: { start: 144.21, end: 144.21 }, check: "Add the other boat renders" }] };
    const moved = { ...change, id: "moved", fromVersion: "v2", toVersion: "v3", createdAt: "2026-01-02T00:00:00Z",
      ops: [{ op: "updateMarker", markerId: "boat", patch: { time: 146 } }],
      timelineEdits: [{ label: "Boat comparison footage", range: { start: 146, end: 146 }, replaces: { changeId: "marks", spot: 0 } }] };
    const tree = [...links, { version: "v3", parent: "v2" }];
    expect(threadTimeline(thread([marks, moved]), v3, tree, read, 30)).toMatchObject([{ changeId: "moved", marker: true,
      todo: "Add the other boat renders", check: REVISED_CHECK }]);
    // Rewritten by the revision, it asks what the marker now says.
    const reworded = { ...moved, ops: [{ op: "updateMarker", markerId: "boat", patch: { time: 146, text: "Add the Sol boat render" } }] };
    const v3b = { ...v3, markers: [{ ...boat, time: 146, text: "Add the Sol boat render" }] };
    expect(threadTimeline(thread([marks, reworded]), v3b, tree, (v: string) => v === "v3" ? v3b : read(v), 30))
      .toMatchObject([{ marker: true, todo: "Add the Sol boat render" }]);
  });

  it("holds a to-do marker Scarlet gave no reason to look among what needs the editor, asking what the marker says", () => {
    const marks = { ...change, id: "marks", fromVersion: "v1", toVersion: "v2",
      ops: [{ op: "addMarker", marker: { id: "boat", time: 144.21, kind: "todo", text: "Add the other boat renders", resolved: false } }],
      timelineEdits: [{ label: "Boat comparison footage", range: { start: 144.21, end: 144.21 } }] };
    expect(threadTimeline(thread([marks]), head, links, () => earlier, 30)[0]).toMatchObject({ marker: true,
      todo: "Add the other boat renders", check: "Add the other boat renders" });
    // A note that isn't a to-do asks nothing of them.
    const note = { ...marks, ops: [{ op: "addMarker", marker: { id: "n", time: 144.21, kind: "chapter", text: "Boats", resolved: false } }] };
    expect(threadTimeline(thread([note]), head, links, () => earlier, 30)[0]?.check).toBeUndefined();
  });

  it("drops earlier to-do marker rows when a later request updates or resolves the same markers, even without replaces, and restores them on undo", () => {
    const wright = { id: "br_wright_flyer", time: 153.32, kind: "todo" as const, text: "B-roll: Show the Wright Flyer.", resolved: false };
    const jet = { id: "br_boeing_747", time: 186.61, kind: "todo" as const, text: "B-roll: Show a Boeing 747 lifting off.", resolved: false };
    const wrightLong = { ...wright, time: 148.28, text: "B-roll: Show the Wright Flyer, then later aircraft." };
    const v2 = { ...head, version: "v2", markers: [wright, jet] };
    const v3 = { ...head, version: "v3", markers: [wrightLong, { ...jet, resolved: true }] };
    const versions: Record<string, typeof head> = { v1: earlier, v2, v3 };
    const read = (version: string) => versions[version];
    const first = { ...change, id: "chg_first", threadId: "thr_broll", taskId: "tsk_broll", fromVersion: "v1", toVersion: "v2",
      createdAt: "2026-01-01T00:00:00Z",
      ops: [{ op: "addMarker", marker: wright }, { op: "addMarker", marker: jet }],
      timelineEdits: [
        { label: "The Wright Flyer’s first flights", range: { start: 153.32, end: 157.9 } },
        { label: "A Boeing 747 lifting off", range: { start: 186.61, end: 190.43 } },
      ] };
    const followup = { ...change, id: "chg_followup", threadId: "thr_followup", taskId: "tsk_followup", fromVersion: "v2", toVersion: "v3",
      createdAt: "2026-01-02T00:00:00Z",
      ops: [
        { op: "updateMarker", markerId: "br_wright_flyer", patch: { time: 148.28, text: wrightLong.text } },
        { op: "updateMarker", markerId: "br_boeing_747", patch: { resolved: true } },
      ],
      timelineEdits: [{ label: "From the Wright Flyer to later designs", range: { start: 148.28, end: 167.87 } }] };
    const allChanges = [first, followup];
    const brollThread = { ...thread([first]), id: "thr_broll" };
    const followupThread = { ...thread([followup]), id: "thr_followup" };
    const tree = [...links, { version: "v3", parent: "v2" }];

    // Neither superseded marker nor resolved marker stays listed under the earlier request.
    expect(threadTimeline(brollThread, v3, tree, read, 30, undefined, allChanges)).toEqual([]);
    expect(threadTimeline(followupThread, v3, tree, read, 30, undefined, allChanges)).toMatchObject([
      { changeId: "chg_followup", label: "From the Wright Flyer to later designs", marker: true, todo: wrightLong.text, check: wrightLong.text },
    ]);
    // Client-side fallback matches too.
    expect(threadEditList(brollThread, undefined, allChanges)).toEqual([]);

    // Undoing the follow-up restores both original to-dos on the earlier request.
    const undoneTree = [...tree, { version: "v4", parent: "v3", revertsVersion: "v3" }];
    const v4 = { ...v2, version: "v4" };
    expect(threadTimeline(brollThread, v4, undoneTree, v => v === "v4" ? v4 : read(v), 30, undefined, allChanges).map(e => e.label)).toEqual([
      "The Wright Flyer’s first flights", "A Boeing 747 lifting off",
    ]);
  });

  it("drops an edit replaced across requests via replaces and carries its lineage onto the replacement", () => {
    const first = { ...change, id: "chg_1", threadId: "thr_1", taskId: "tsk_1", fromVersion: "v1", toVersion: "v2",
      createdAt: "2026-01-01T00:00:00Z",
      timelineEdits: [
        { label: "Punch in on intro", range: { start: 10, end: 15 }, check: "Check framing" },
        { label: "Punch in on demo", range: { start: 30, end: 35 } },
      ] };
    const second = { ...change, id: "chg_2", threadId: "thr_2", taskId: "tsk_2", fromVersion: "v2", toVersion: "v3",
      createdAt: "2026-01-02T00:00:00Z",
      timelineEdits: [
        { label: "Tighter intro punch-in", range: { start: 10, end: 15 }, replaces: { changeId: "chg_1", spot: 0 } },
      ] };
    const allChanges = [first, second];
    const t1 = { ...thread([first]), id: "thr_1" };
    const t2 = { ...thread([second]), id: "thr_2" };
    const tree = [...links, { version: "v3", parent: "v2" }];
    const v3 = { ...head, version: "v3" };
    const read = (v: string) => v === "v1" ? earlier : head;

    // Spot 0 was replaced by thr_2 so thr_1 lists only spot 1; thr_2 carries the lineage and revised check.
    expect(threadTimeline(t1, v3, tree, read, 30, undefined, allChanges).map(e => e.label)).toEqual(["Punch in on demo"]);
    expect(threadTimeline(t2, v3, tree, read, 30, undefined, allChanges)).toMatchObject([
      { changeId: "chg_2", spot: 0, label: "Tighter intro punch-in", check: REVISED_CHECK, previous: [{ changeId: "chg_1", spot: 0 }] },
    ]);
  });

  it("replaces an earlier marker in place when updated in the same thread without replaces", () => {
    const first = { ...change, id: "chg_1", fromVersion: "v1", toVersion: "v2", createdAt: "2026-01-01T00:00:00Z",
      ops: [{ op: "addMarker", marker: { id: "br_1", time: 20, kind: "todo", text: "B-roll: Short clip.", resolved: false } }],
      timelineEdits: [{ label: "Short clip", range: { start: 20, end: 24 } }] };
    const updated = { ...change, id: "chg_2", fromVersion: "v2", toVersion: "v3", createdAt: "2026-01-02T00:00:00Z",
      ops: [{ op: "updateMarker", markerId: "br_1", patch: { time: 18, text: "B-roll: Longer clip covering the full thought." } }],
      timelineEdits: [{ label: "Longer clip", range: { start: 18, end: 32 } }] };
    expect(threadEditList(thread([first, updated]))).toMatchObject([
      { changeId: "chg_2", label: "Longer clip", marker: true, todo: "B-roll: Longer clip covering the full thought.", previous: [{ changeId: "chg_1", spot: 0 }] },
    ]);
  });

  it("keeps open to-do markers when a later cut only shifts them with updateMarker ops without replacing them", () => {
    const sponsor = { id: "mk_sponsor", time: 20, end: 24, kind: "todo" as const, text: "Pick sponsor take", resolved: false };
    const shot = { id: "mk_shot", time: 25, kind: "todo" as const, text: "Add warning screenshot", resolved: false };
    const v1 = { ...earlier, tracks: [{ ...makeTrack("video", "V1", "v1"), clips: [makeMediaClip("cam", 0, 10, 0), makeMediaClip("cam", 12, 30, 10)] }], markers: [] };
    const v2 = { ...v1, version: "v2", markers: [sponsor, shot] };
    const v3 = {
      ...v2,
      version: "v3",
      tracks: [{ ...makeTrack("video", "V1", "v1"), clips: [makeMediaClip("cam", 0, 10, 0), makeMediaClip("cam", 13, 30, 10)] }],
      markers: [{ ...sponsor, time: 19, end: 23 }, { ...shot, time: 24 }],
    };
    const versions: Record<string, typeof head> = { v1, v2, v3 };
    const read = (v: string) => versions[v];
    const marks = {
      ...change, id: "chg_marks", threadId: "thr_main", taskId: "tsk_main", fromVersion: "v1", toVersion: "v2",
      createdAt: "2026-01-01T00:00:00Z",
      ops: [{ op: "addMarker", marker: sponsor }, { op: "addMarker", marker: shot }],
      timelineEdits: [
        { label: "Pick sponsor", range: { start: 20, end: 24 } },
        { label: "Add screenshot", range: { start: 25, end: 25 } },
      ],
    };
    // Both a legacy full-field patch (with resolved: false and unchanged text) and a time-only patch.
    const trim = {
      ...change, id: "chg_trim", threadId: "thr_repair", taskId: "tsk_repair", fromVersion: "v2", toVersion: "v3",
      createdAt: "2026-01-02T00:00:00Z",
      ops: [
        { op: "updateClip", clipId: v1.tracks[0]!.clips[1]!.id, patch: { sourceIn: 13 } },
        { op: "updateMarker", markerId: "mk_sponsor", patch: { time: 19, end: 23, kind: "todo", text: sponsor.text, resolved: false } },
        { op: "updateMarker", markerId: "mk_shot", patch: { time: 24 } },
      ],
      timelineEdits: [{ label: "Tighten cut", range: { start: 10, end: 10 }, kind: "cut" as const }],
    };
    const tree = [{ version: "v1", parent: null }, { version: "v2", parent: "v1" }, { version: "v3", parent: "v2" }];
    const mainThread = { ...thread([marks]), id: "thr_main" };
    const allChanges = [marks, trim];

    // Cross-thread: both open to-dos stay listed at their shifted times.
    expect(threadTimeline(mainThread, v3, tree, read, 30, undefined, allChanges)).toMatchObject([
      { changeId: "chg_marks", label: "Pick sponsor", marker: true, range: { start: 19, end: 23 } },
      { changeId: "chg_marks", label: "Add screenshot", marker: true, at: 24 },
    ]);
    // Same-thread and client-side fallback without timeline read also keep both.
    const sameThreadTrim = { ...trim, threadId: "thr_main", taskId: "tsk_main" };
    expect(threadTimeline({ ...thread([marks, sameThreadTrim]), id: "thr_main" }, v3, tree, read, 30).filter(e => e.marker).map(e => e.label))
      .toEqual(["Pick sponsor", "Add screenshot"]);
    expect(threadEditList(mainThread, undefined, allChanges).map(e => e.label))
      .toEqual(["Pick sponsor", "Add screenshot"]);

    // Explicitly resolving one still clears only that one.
    const resolve = {
      ...change, id: "chg_resolve", threadId: "thr_repair", taskId: "tsk_repair", fromVersion: "v3", toVersion: "v4",
      createdAt: "2026-01-03T00:00:00Z",
      ops: [{ op: "updateMarker", markerId: "mk_shot", patch: { resolved: true } }],
      timelineEdits: [{ label: "Resolved screenshot", range: { start: 24, end: 24 } }],
    };
    const v4 = { ...v3, version: "v4", markers: [{ ...sponsor, time: 19, end: 23 }, { ...shot, time: 24, resolved: true }] };
    expect(threadTimeline(mainThread, v4, [...tree, { version: "v4", parent: "v3" }], v => v === "v4" ? v4 : read(v), 30, undefined, [...allChanges, resolve]).map(e => e.label))
      .toEqual(["Pick sponsor"]);
  });

  it("drops a graphic edit whose clip media is replaced by a later request without replaces, and restores it on undo", () => {
    const media = [
      { id: "med_long", kind: "graphic" as const },
      { id: "med_short", kind: "graphic" as const },
    ];
    const longClip = makeMediaClip("med_long", 0, 16.08, 836.3, { id: "clip_reverse_engineering_graphic" });
    const shortClip = makeMediaClip("med_short", 0, 5.04, 846.51, { id: "clip_reverse_engineering_graphic" });
    const overlayTrack = (clip: typeof longClip) => ({ ...makeTrack("video", "Graphics", "v4_motion_graphics"), clips: [clip] });
    const v2 = { ...head, version: "v2", tracks: [...head.tracks, overlayTrack(longClip)] };
    const v3 = { ...head, version: "v3", tracks: [...head.tracks, overlayTrack(shortClip)] };
    const v4 = { ...head, version: "v4", tracks: [...head.tracks, overlayTrack({ ...shortClip, transform: { x: 0, y: 0.08, scale: 0.94 } })] };
    const versions: Record<string, typeof head> = { v1: earlier, v2, v3, v4 };
    const read = (version: string) => versions[version];
    const first = { ...change, id: "chg_long", threadId: "thr_long", taskId: "tsk_long", fromVersion: "v1", toVersion: "v2",
      createdAt: "2026-01-01T00:00:00Z",
      ops: [
        { op: "addClip", trackId: "v4_motion_graphics", clip: longClip },
        { op: "updateMarker", markerId: "br_reverse_engineering", patch: { resolved: true } },
      ],
      timelineEdits: [{ label: "From the answer back to the explanation", range: { start: 836.3, end: 852.38 } }] };
    const second = { ...change, id: "chg_short", threadId: "thr_short", taskId: "tsk_short", fromVersion: "v2", toVersion: "v3",
      createdAt: "2026-01-02T00:00:00Z",
      ops: [
        { op: "moveClip", clipId: "clip_reverse_engineering_graphic", timelineIn: 846.51 },
        { op: "updateClip", clipId: "clip_reverse_engineering_graphic", patch: { mediaId: "med_short", sourceIn: 0, sourceOut: 5.04 } },
        { op: "updateMarker", markerId: "br_reverse_engineering", patch: { time: 846.51, resolved: true } },
      ],
      timelineEdits: [{ label: "Working backward from 55", range: { start: 846.51, end: 851.55 } }] };
    // A later reframe touching only transform must NOT retire the surviving 5-second graphic.
    const reframe = { ...change, id: "chg_reframe", threadId: "thr_long", taskId: "tsk_reframe", fromVersion: "v3", toVersion: "v4",
      createdAt: "2026-01-03T00:00:00Z",
      ops: [{ op: "updateClip", clipId: "clip_reverse_engineering_graphic", patch: { transform: { x: 0, y: 0.08, scale: 0.94 } } }],
      timelineEdits: [{ label: "Reframe above the working backward graphic", range: { start: 846.51, end: 851.55 } }] };
    const allChanges = [first, second, reframe];
    const tLong = { ...thread([first, reframe]), id: "thr_long" };
    const tShort = { ...thread([second]), id: "thr_short" };
    const tree = [...links, { version: "v3", parent: "v2" }, { version: "v4", parent: "v3" }];

    // The overwritten 16-second graphic is retired; the 5-second replacement survives the later reframe.
    expect(threadTimeline(tLong, v4, tree, read, 30, media, allChanges).map(e => e.label)).toEqual([
      "Reframe above the working backward graphic",
    ]);
    expect(threadTimeline(tShort, v4, tree, read, 30, media, allChanges)).toMatchObject([
      { changeId: "chg_short", label: "Working backward from 55", kind: "graphic", range: { start: 846.51, end: 851.55 } },
    ]);
    // Client-side fallback without timelines also drops the superseded graphic edit.
    expect(threadEditList({ ...thread([first]), id: "thr_long" }, media, allChanges)).toEqual([]);

    // Undoing the 5-second replacement restores the 16-second graphic on its original thread.
    const undoneTree = [...links, { version: "v3", parent: "v2" }, { version: "v5", parent: "v3", revertsVersion: "v3" }];
    const v5 = { ...v2, version: "v5" };
    expect(threadTimeline({ ...thread([first]), id: "thr_long" }, v5, undoneTree, v => v === "v5" ? v5 : read(v), 30, media, [first, second])).toMatchObject([
      { changeId: "chg_long", label: "From the answer back to the explanation", range: { start: 836.3, end: 852.38 } },
    ]);
  });

  it("retires removed, disabled, or full-timeline-replaced clips, keeps partially surviving or split clips, and tracks trimmed clip spans", () => {
    const media = [
      { id: "med_a", kind: "graphic" as const },
      { id: "med_b", kind: "graphic" as const },
      { id: "med_c", kind: "graphic" as const },
    ];
    const clipA = makeMediaClip("med_a", 0, 14, 566.6, { id: "gfx_a" });
    const clipB = makeMediaClip("med_b", 0, 10, 200, { id: "gfx_b" });
    const clipC = makeMediaClip("med_c", 0, 6, 300, { id: "gfx_c" });
    const clipA_trimmed = makeMediaClip("med_a", 4.6, 13.6, 571.2, { id: "gfx_a" });
    const clipB_right = makeMediaClip("med_b", 5, 10, 205, { id: "gfx_b_right" });
    const track = (...clips: (typeof clipA)[]) => ({ ...makeTrack("video", "Graphics", "v4"), clips });
    const v2 = { ...head, version: "v2", tracks: [...head.tracks, track(clipA, clipB, clipC)] };
    const v3 = { ...head, version: "v3", tracks: [...head.tracks, track(clipA_trimmed, clipB_right)] };
    const versions: Record<string, typeof head> = { v1: earlier, v2, v3 };
    const read = (version: string) => versions[version];

    const added = { ...change, id: "chg_add", threadId: "thr_1", taskId: "tsk_1", fromVersion: "v1", toVersion: "v2",
      createdAt: "2026-01-01T00:00:00Z",
      ops: [
        { op: "addClip", trackId: "v4", clip: clipA },
        { op: "addClip", trackId: "v4", clip: clipB },
        { op: "addClip", trackId: "v4", clip: clipC },
      ],
      timelineEdits: [
        { label: "Navier–Stokes and P versus NP", range: { start: 566.6, end: 580.6 } },
        { label: "Split graphic", range: { start: 200, end: 210 } },
        { label: "Removed graphic", range: { start: 300, end: 306 } },
      ] };
    // Later request trims gfx_a (moving its start to 571.2), splits gfx_b and drops only its first half, and removes gfx_c completely.
    const later = { ...change, id: "chg_later", threadId: "thr_2", taskId: "tsk_2", fromVersion: "v2", toVersion: "v3",
      createdAt: "2026-01-02T00:00:00Z",
      ops: [
        { op: "moveClip", clipId: "gfx_a", timelineIn: 571.2 },
        { op: "updateClip", clipId: "gfx_a", patch: { sourceIn: 4.6, sourceOut: 13.6 } },
        { op: "splitClip", clipId: "gfx_b", at: 205, newClipId: "gfx_b_right" },
        { op: "removeClip", clipId: "gfx_b" },
        { op: "removeClip", clipId: "gfx_c" },
      ],
      timelineEdits: [{ label: "Trimmed and cleaned graphics", range: { start: 200, end: 580.6 } }] };
    const t1 = { ...thread([added]), id: "thr_1" };
    const tree = [...links, { version: "v3", parent: "v2" }];
    const projected = threadTimeline(t1, v3, tree, read, 30, media, [added, later]);
    const combined = { ...added, timelineEdits: [{ label: "Illustrate the answer", range: { start: 200, end: 580.6 } }] };
    const [one] = threadTimeline(thread([combined]), v3, tree, read, 30, media, [combined, later]);
    expect(one?.affected).toMatchObject([{ start: 205, end: 210 }, { start: 571.2, end: 580.2 }]);
    // gfx_c was completely removed (retired); gfx_b still has its right split half (205..210); gfx_a reflects its trimmed live span (571.2..580.2).
    expect(projected.map(e => [e.label, Number(e.range.start.toFixed(1)), Number(e.range.end.toFixed(1))])).toEqual([
      ["Split graphic", 205, 210],
      ["Navier–Stokes and P versus NP", 571.2, 580.2],
    ]);

    // A full-timeline save (no ops) that removes gfx_a also retires it.
    const v4 = { ...head, version: "v4", tracks: [...head.tracks, track(clipB_right)] };
    const wholeSave = { ...change, id: "chg_whole", threadId: "thr_3", taskId: "tsk_3", fromVersion: "v3", toVersion: "v4",
      createdAt: "2026-01-03T00:00:00Z", ops: undefined,
      timelineEdits: [{ label: "Rebuilt overlays", range: { start: 571.2, end: 580.2 } }] };
    const afterWhole = threadTimeline(t1, v4, [...tree, { version: "v4", parent: "v3" }],
      v => v === "v4" ? v4 : read(v), 30, media, [added, later, wholeSave]);
    expect(afterWhole.map(e => e.label)).toEqual(["Split graphic"]);
  });

  it("replaces an earlier graphic in place when its clip media is swapped in the same thread without replaces", () => {
    const media = [
      { id: "med_v1", kind: "graphic" as const },
      { id: "med_v2", kind: "graphic" as const },
    ];
    const first = { ...change, id: "chg_1", fromVersion: "v1", toVersion: "v2", createdAt: "2026-01-01T00:00:00Z",
      ops: [{ op: "addClip", trackId: "v4", clip: makeMediaClip("med_v1", 0, 12, 100, { id: "gfx_1" }) }],
      timelineEdits: [{ label: "Long graphic", range: { start: 100, end: 112 } }] };
    const swapped = { ...change, id: "chg_2", fromVersion: "v2", toVersion: "v3", createdAt: "2026-01-02T00:00:00Z",
      ops: [{ op: "updateClip", clipId: "gfx_1", patch: { mediaId: "med_v2", sourceOut: 5 } }],
      timelineEdits: [{ label: "Short graphic", range: { start: 100, end: 105 } }] };
    expect(threadEditList(thread([first, swapped]), media)).toMatchObject([
      { changeId: "chg_2", label: "Short graphic", previous: [{ changeId: "chg_1", spot: 0 }] },
    ]);
  });

  it("keeps what an edit is called when the editor drags its start, which moves its level or motion keys as well", () => {
    const media = [{ id: "song", kind: "audio" as const, duration: 60 }, { id: "plant", kind: "video" as const, duration: 60 }];
    const keys = (levels: [number, number][]) => levels.map(([time, db]) => ({ time, db, ease: "linear" as const }));
    // Music that goes quiet once under a line, and B-roll that pushes in slowly.
    const song = makeMediaClip("song", 10, 30, 20, { id: "song", volumeKeyframes: keys([[0, 0], [4, 0], [4.3, -18], [8, -18], [8.5, 0]]) });
    const plant = makeMediaClip("plant", 10, 16, 60, { id: "plant", keyframes: [{ time: 0, transform: { scale: 1 }, ease: "linear" }, { time: 6, transform: { scale: 1.1 }, ease: "linear" }] });
    const v1 = { ...earlier, version: "v1", tracks: [...earlier.tracks, makeTrack("audio", "Music", "music"), makeTrack("video", "B-roll", "broll")] };
    const steps: TimelineOp[] = [{ op: "addClip", trackId: "music", clip: song }, { op: "addClip", trackId: "broll", clip: plant }];
    const laid = { ...change, fromVersion: "v1", toVersion: "v2", ops: steps, timelineEdits: [
      { label: "Music", kind: "audio" as const, range: { start: 20, end: 40 } }, { label: "The plant", kind: "broll" as const, range: { start: 60, end: 66 } }] };
    let now = { ...applyOps(v1, steps), version: "v2" };
    const versions = [v1, now], changes: Change[] = [laid];
    const list = () => threadTimeline(thread(changes), now, versions.map((v, i) => ({ version: v.version, parent: versions[i - 1]?.version ?? null })),
      id => versions.find(v => v.version === id), 30, media, changes);
    /** The editor drags the start of the edit at `spot` a second in, and the drag is saved as the engine saves it. */
    const drag = (spot: number) => {
      const edit = list()[spot]!, { start, end } = edit.range;
      const moved = adjustEdit(now, edit.range, { start: start + 1, end }, 30, media, { kind: edit.kind, clipIds: [spot ? "plant" : "song"] })!;
      const version = `v${versions.length + 1}`;
      changes.push({ ...change, ...adjustmentReview(), id: `drag-${version}`, taskId: undefined, author: { type: "human", name: "Editor" }, fromVersion: now.version, toVersion: version, appliedVersion: version,
        createdAt: `2026-01-0${versions.length + 1}T00:00:00Z`, ops: moved.ops, timelineEdits: [{ label: edit.label, range: moved.range, replaces: { changeId: edit.changeId, spot: edit.spot } }] });
      versions.push(now = { ...moved.timeline, version });
    };
    expect(list()).toMatchObject([{ kind: "audio", range: { start: 20, end: 40 } }, { kind: "broll", range: { start: 60, end: 66 } }]);
    for (const spot of [0, 1]) drag(spot);
    expect(list().map(e => e.check)).toEqual([REVISED_CHECK, REVISED_CHECK]);
    expect(list()).toMatchObject([{ kind: "audio", range: { start: 21, end: 40 } }, { kind: "broll", range: { start: 61, end: 66 } }]);
    for (const spot of [0, 1]) drag(spot);
    expect(list().map(e => e.check)).toEqual([REVISED_CHECK, REVISED_CHECK]);
    expect(list()).toMatchObject([{ kind: "audio", range: { start: 22, end: 40 } }, { kind: "broll", range: { start: 62, end: 66 } }]);
  });

  it("keeps sub-range edits on longer clips scoped and does not resurrect edits whose original range was cut away", () => {
    const media = [{ id: "med_bed", kind: "audio" as const }, { id: "med_gfx", kind: "graphic" as const }];
    const audioClip = makeMediaClip("med_bed", 0, 15, 0, { id: "bed_1" });
    const gfxClip = makeMediaClip("med_gfx", 0, 5, 20, { id: "gfx_cut" });
    const aTrack = { ...makeTrack("audio", "Music", "a2"), clips: [audioClip] };
    const vTrack = { ...makeTrack("video", "Graphics", "v4"), clips: [gfxClip] };
    // Cut 19..21 out of the main video/audio so gfx_cut's original start (20) no longer maps onto head,
    // even though gfx_cut itself still sits on the graphics track.
    const baseCut = timelineFromKeepRanges("project", "interview", [{ start: 0, end: 19 }, { start: 21, end: 3468 }]);
    const cutHead = {
      ...baseCut,
      version: "v3",
      tracks: [
        ...baseCut.tracks,
        aTrack,
        { ...vTrack, clips: [makeMediaClip("med_gfx", 1, 5, 19, { id: "gfx_cut" })] },
      ],
    };
    const v2 = { ...head, version: "v2", tracks: [...head.tracks, aTrack, vTrack] };
    const versions: Record<string, typeof head> = { v1: earlier, v2, v3: cutHead };
    const read = (version: string) => versions[version];
    const placed = { ...change, id: "chg_sub", fromVersion: "v1", toVersion: "v2", createdAt: "2026-01-01T00:00:00Z",
      ops: [
        { op: "addClip", trackId: "a2", clip: audioClip },
        { op: "addClip", trackId: "v4", clip: gfxClip },
      ],
      timelineEdits: [
        { label: "Music intro beat", range: { start: 0, end: 6 } },
        { label: "Graphic at cut boundary", range: { start: 20, end: 25 } },
      ] };
    const tree = [...links, { version: "v3", parent: "v2" }];
    const projected = threadTimeline(thread([placed]), cutHead, tree, read, 30, media, [placed]);
    // Sub-range edit stays 0..6 (not expanded to 0..15); cut-boundary graphic is not resurrected when map(20) is null.
    expect(projected.map(e => [e.label, e.range.start, e.range.end])).toEqual([
      ["Music intro beat", 0, 6],
    ]);
  });

  it("keeps full cut length and exact join time across audio crossfades and asymmetric join fades after a picture-sync shift so cuts stay draggable", () => {
    const rate = 29.97003720654572;
    const oneFrame = 1 / rate;
    const twoFrames = 2 / rate;
    const syncShift = 0.2002;
    // Original timeline before dialogue cuts: single 40 s clip on v1.
    const v0 = emptyTimeline("project");
    v0.version = "v0";
    v0.tracks[0]!.clips = [makeMediaClip("cam", 0, 40, 0, { id: "base" })];
    // Dialogue pass cuts 10..20 (centered 2-frame audio crossfade) and 25..29 (asymmetric 1-frame right audio lead-in).
    const v1 = emptyTimeline("project");
    v1.version = "v1";
    v1.tracks[0]!.clips = [
      makeMediaClip("cam", 0, 10, 0, { id: "v_a", volume: 0 }),
      makeMediaClip("cam", 20, 25, 10, { id: "v_b", volume: 0 }),
      makeMediaClip("cam", 29, 40, 15, { id: "v_c", volume: 0 }),
    ];
    v1.tracks[1]!.clips = [
      makeMediaClip("cam", 0, 10 + oneFrame, 0, { id: "a_a", audioFadeOut: twoFrames }),
      makeMediaClip("cam", 20 - oneFrame, 25, 10 - oneFrame, { id: "a_b", audioFadeIn: twoFrames, audioFadeOut: oneFrame }),
      makeMediaClip("cam", 29 - oneFrame, 40, 15 - oneFrame, { id: "a_c", audioFadeIn: twoFrames }),
    ];
    // Later lip-sync pass shifts only v1's source times forward by ~0.2 s while dialogue audio stays anchored.
    const v2 = {
      ...v1,
      version: "v2",
      tracks: v1.tracks.map((t, idx) => idx !== 0 ? t : {
        ...t,
        clips: t.clips.map(c => c.kind === "media" ? { ...c, sourceIn: c.sourceIn + syncShift, sourceOut: c.sourceOut + syncShift } : c),
      }),
    };
    const versions: Record<string, typeof v0> = { v0, v1, v2 };
    const pass = Change.parse({
      ...change,
      id: "chg_cuts",
      fromVersion: "v0",
      toVersion: "v1",
      appliedOnto: "v0",
      appliedVersion: "v1",
      description: "Cut 14 s across 2 cuts.",
      ranges: [{ start: 10, end: 10 }, { start: 15, end: 15 }],
      cutReasons: [
        { start: 10, end: 20, reason: "Retake.", summary: "First try at Tao's prediction", crossfade: twoFrames, kind: "retake" },
        { start: 25, end: 29, reason: "False start.", summary: "Second cut", crossfade: twoFrames, kind: "retake" },
      ],
    });
    const sync = Change.parse({
      ...change,
      id: "chg_sync",
      fromVersion: "v1",
      toVersion: "v2",
      appliedOnto: "v1",
      appliedVersion: "v2",
      description: "Matched your camera to your voice through the edit",
      createdAt: "2026-01-01T00:01:00Z",
      timelineEdits: [{ label: "Lip sync", range: { start: 0, end: 26 }, reason: "Voice was ahead of mouth." }],
      ranges: [{ start: 0, end: 26 }],
    });
    const tree = [{ version: "v0", parent: null }, { version: "v1", parent: "v0" }, { version: "v2", parent: "v1" }];
    const edits = threadTimeline(thread([pass, sync]), v2, tree, v => versions[v], rate, undefined, [pass, sync]);
    const cuts = edits.filter(e => e.changeId === "chg_cuts" && e.beforeCut);
    expect(cuts).toHaveLength(2);
    // Both cuts preserve their exact full removed length (10 s and 4 s, not shortened by the 2-frame crossfade or 1-frame asymmetric lead-in)
    // and stay centered on the true video cut joins (10 s and 15 s, not shifted 1 frame early to the audio overhang).
    expect(cuts[0]!.at).toBeCloseTo(10, 5);
    expect(cuts[0]!.beforeCut!.removed.end - cuts[0]!.beforeCut!.removed.start).toBeCloseTo(10, 5);
    expect(cuts[1]!.at).toBeCloseTo(15, 5);
    expect(cuts[1]!.beforeCut!.removed.end - cuts[1]!.beforeCut!.removed.start).toBeCloseTo(4, 5);
    for (const cut of cuts) {
      const ownLen = cut.beforeCut!.removed.end - cut.beforeCut!.removed.start;
      const bounds = cutAdjustBounds(v2, cut.at!, ownLen, rate);
      expect(bounds).toBeDefined();
      const extended = adjustCut(v2, cut.at!, ownLen, 0, 0.5, rate);
      expect(extended).toBeDefined();
      expect(timelineDuration(extended!)).toBeCloseTo(timelineDuration(v2) - 0.5, 3);
    }
  });

  it("places an adrift cut moved onto a crossfaded join at the true join time rather than the audio crossfade start", () => {
    const rate = 30;
    const oneFrame = 1 / rate;
    const twoFrames = 2 / rate;
    const v0 = emptyTimeline("project");
    v0.version = "v0";
    v0.tracks[0]!.clips = [makeMediaClip("cam", 0, 40, 0, { id: "base" })];
    // Cut 1 removes 10..15; Cut 2 later removes 15..20 right next to it and applies a 2-frame crossfade across the join at 10.
    const v1 = emptyTimeline("project");
    v1.version = "v1";
    v1.tracks[0]!.clips = [
      makeMediaClip("cam", 0, 10, 0, { id: "v_a", volume: 0 }),
      makeMediaClip("cam", 15, 40, 10, { id: "v_b", volume: 0 }),
    ];
    v1.tracks[1]!.clips = [
      makeMediaClip("cam", 0, 10, 0, { id: "a_a" }),
      makeMediaClip("cam", 15, 40, 10, { id: "a_b" }),
    ];
    const v2 = emptyTimeline("project");
    v2.version = "v2";
    v2.tracks[0]!.clips = [
      makeMediaClip("cam", 0, 8, 0, { id: "v_a", volume: 0 }),
      makeMediaClip("cam", 22, 40, 8, { id: "v_b", volume: 0 }),
    ];
    v2.tracks[1]!.clips = [
      makeMediaClip("cam", 0, 8 + oneFrame, 0, { id: "a_a", audioFadeOut: twoFrames }),
      makeMediaClip("cam", 22 - oneFrame, 40, 8 - oneFrame, { id: "a_b", audioFadeIn: twoFrames }),
    ];
    const versions: Record<string, typeof v0> = { v0, v1, v2 };
    const c1 = Change.parse({
      ...change,
      id: "c1",
      fromVersion: "v0",
      toVersion: "v1",
      appliedOnto: "v0",
      appliedVersion: "v1",
      ranges: [{ start: 10, end: 10 }],
      cutReasons: [{ start: 10, end: 15, reason: "First cut.", summary: "First cut", kind: "retake" }],
    });
    const c2 = Change.parse({
      ...change,
      id: "c2",
      fromVersion: "v1",
      toVersion: "v2",
      appliedOnto: "v1",
      appliedVersion: "v2",
      createdAt: "2026-01-01T00:01:00Z",
      ranges: [{ start: 8, end: 8 }],
      cutReasons: [{ start: 8, end: 17, reason: "Trimmed either side.", summary: "Second cut", kind: "retake" }],
    });
    const tree = [{ version: "v0", parent: null }, { version: "v1", parent: "v0" }, { version: "v2", parent: "v1" }];
    const edits = threadTimeline(thread([c1, c2]), v2, tree, v => versions[v], rate, undefined, [c1, c2]);
    const cuts = edits.filter(e => e.beforeCut);
    expect(cuts).toHaveLength(1);
    // `at` must be 8 (the true video/straightened join), NOT 8 - 1/30 (the audio crossfade start).
    expect(cuts[0]!.at).toBeCloseTo(8, 5);
    const ownLen = cuts[0]!.beforeCut!.removed.end - cuts[0]!.beforeCut!.removed.start;
    expect(ownLen).toBeCloseTo(14, 5);
    expect(cutAdjustBounds(v2, cuts[0]!.at!, ownLen, rate)).toBeDefined();
  });

  it("does not inflate merged multi-cut length across video and audio tracks offset by picture sync", () => {
    const rate = 30;
    const syncShift = 0.2;
    const v0 = emptyTimeline("project");
    v0.version = "v0";
    v0.tracks[0]!.clips = [makeMediaClip("cam", 0, 40, 0, { id: "base" })];
    // Cut 1 removes 10..14; Cut 2 removes 14..20 beside it; Cut 3 restores 0.4 s (19.6..20) and shifts video +0.2 s for lip sync.
    const v1 = emptyTimeline("project");
    v1.version = "v1";
    v1.tracks[0]!.clips = [
      makeMediaClip("cam", 0, 10, 0, { id: "v_a", volume: 0 }),
      makeMediaClip("cam", 14, 40, 10, { id: "v_b", volume: 0 }),
    ];
    v1.tracks[1]!.clips = [
      makeMediaClip("cam", 0, 10, 0, { id: "a_a" }),
      makeMediaClip("cam", 14, 40, 10, { id: "a_b" }),
    ];
    const v2 = emptyTimeline("project");
    v2.version = "v2";
    v2.tracks[0]!.clips = [
      makeMediaClip("cam", 0, 10, 0, { id: "v_a", volume: 0 }),
      makeMediaClip("cam", 20, 40, 10, { id: "v_b", volume: 0 }),
    ];
    v2.tracks[1]!.clips = [
      makeMediaClip("cam", 0, 10, 0, { id: "a_a" }),
      makeMediaClip("cam", 20, 40, 10, { id: "a_b" }),
    ];
    const v3 = emptyTimeline("project");
    v3.version = "v3";
    v3.tracks[0]!.clips = [
      makeMediaClip("cam", 0, 10 + syncShift, 0, { id: "v_a", volume: 0 }),
      makeMediaClip("cam", 19.6 + syncShift, 40, 10, { id: "v_b", volume: 0 }),
    ];
    // Adjust v_a sourceIn so its duration is still 10 s and its sourceOut is 10 + syncShift.
    v3.tracks[0]!.clips[0] = makeMediaClip("cam", syncShift, 10 + syncShift, 0, { id: "v_a", volume: 0 });
    v3.tracks[1]!.clips = [
      makeMediaClip("cam", 0, 10, 0, { id: "a_a" }),
      makeMediaClip("cam", 19.6, 40, 10, { id: "a_b" }),
    ];
    const versions: Record<string, typeof v0> = { v0, v1, v2, v3 };
    const c1 = Change.parse({
      ...change,
      id: "c1",
      fromVersion: "v0",
      toVersion: "v1",
      appliedOnto: "v0",
      appliedVersion: "v1",
      ranges: [{ start: 10, end: 10 }],
      cutReasons: [{ start: 10, end: 14, reason: "First part.", summary: "First part", kind: "retake" }],
    });
    const c2 = Change.parse({
      ...change,
      id: "c2",
      fromVersion: "v1",
      toVersion: "v2",
      appliedOnto: "v1",
      appliedVersion: "v2",
      createdAt: "2026-01-01T00:01:00Z",
      ranges: [{ start: 10, end: 10 }],
      cutReasons: [{ start: 10, end: 16, reason: "Second part.", summary: "Second part", kind: "retake" }],
    });
    const tree = [
      { version: "v0", parent: null },
      { version: "v1", parent: "v0" },
      { version: "v2", parent: "v1" },
      { version: "v3", parent: "v2" },
    ];
    const edits = threadTimeline(thread([c1, c2]), v3, tree, v => versions[v], rate, undefined, [c1, c2]);
    const cuts = edits.filter(e => e.beforeCut);
    expect(cuts).toHaveLength(1);
    const ownLen = cuts[0]!.beforeCut!.removed.end - cuts[0]!.beforeCut!.removed.start;
    expect(ownLen).toBeCloseTo(9.6, 4);
    expect(cutAdjustBounds(v3, cuts[0]!.at!, ownLen, rate)).toBeDefined();
  });

  describe("a cut a later save of its request moves", () => {
    const laid = (version: string, keeps: Array<[number, number]>, shift = 0) => {
      const tl = emptyTimeline("project");
      let at = 0;
      for (const [from, to] of keeps) {
        tl.tracks[0]!.clips.push(makeMediaClip("cam", from + shift, to + shift, at, { id: `v_${from}`, volume: 0 }));
        tl.tracks[1]!.clips.push(makeMediaClip("cam", from, to, at, { id: `a_${from}` }));
        at += to - from;
      }
      return { ...tl, version };
    };
    const question = "The corrected line comes later. Is it fine to lose this one?";
    const cuts = (...took: Array<[number, number, string, string?]>) => ({ ops: took.map(([start, end]) => ({ op: "rippleDelete", start, end })).reverse(),
      cutReasons: took.map(([start, end, summary, check]) => ({ start, end, summary, reason: "Nothing is lost.", ...(check && { check }) })) });
    /** The rows of saves made one after another, each with the video it left: all of one request, or `mine` of them. */
    const rowsOf = (first: ReturnType<typeof laid>, saves: Array<[id: string, after: ReturnType<typeof laid>, rest: object]>, mine = saves.map(([id]) => id)) => {
      const versions = new Map([first, ...saves.map(([, after]) => after)].map(tl => [tl.version, tl]));
      const tree = [...versions.keys()].map((version, i, all) => ({ version, parent: all[i - 1] ?? null }));
      const made = saves.map(([id, after, rest], i) => Change.parse({ ...change, id, fromVersion: tree[i]!.version, toVersion: after.version,
        appliedOnto: tree[i]!.version, appliedVersion: after.version, createdAt: `2026-01-0${i + 2}T00:00:00Z`, ...rest }));
      return threadTimeline(thread(made.filter(({ id }) => mine.includes(id))), saves.at(-1)![1], tree, v => versions.get(v), 30, undefined, made);
    };
    const ending = cuts([40, 46, "Cut the wait"], [46, 50, "Cut the line about the plan", question], [50, 60, "Cut the end"]);
    const revises = (at: number, spot: number, changeId = "cut") => ({ ranges: [{ start: at, end: at }],
      timelineEdits: [{ label: "Moved the cut", kind: "cut", range: { start: at, end: at }, replaces: { changeId, spot } }] });

    it.each([0, 0.2])("keeps the question about cuts at the end of the video, with the picture %s s off its sound", shift => {
      const start = laid("v0", [[0, 60]], shift), cut = laid("v1", [[0, 40]], shift), paused = laid("v2", [[0, 10], [12, 40]], shift);
      const saves: Parameters<typeof rowsOf>[1] = [["cut", cut, ending], ["pause", paused, cuts([10, 12, "Cut a pause"])]];
      expect(rowsOf(start, saves.slice(0, 1))).toMatchObject([{ changeId: "cut", at: 40, check: question, beforeCut: { version: "v0", removed: { start: 40, end: 60 } } }]);
      expect(rowsOf(start, saves)).toMatchObject([{ changeId: "pause" }, { changeId: "cut", at: 38, check: question, beforeCut: { version: "v0", removed: { start: 40, end: 60 } } }]);
      for (const frames of [-2, -1, 1, 2]) {
        const moved = laid("v3", [[0, 10], [12, 40 + frames / 30]], shift);
        const row = rowsOf(start, [...saves, ["moved", moved, { ops: [{ op: "adjustCut", at: 38, deltaStart: frames / 30 }] }]]).find(e => e.beforeCut && e.at! > 30);
        expect(row, `${frames} frames`).toMatchObject({ changeId: "cut", check: question });
        expect(row!.beforeCut!.removed.start).toBeCloseTo(40 + frames / 30, 5);
        expect(row!.beforeCut!.removed.end).toBeCloseTo(60, 5);
      }
    });

    it.each([["inside the video", [[60, 80]]], ["at its end", []]] as Array<[string, Array<[number, number]>]>)("is still the whole cut when its revision moves an edge %s", (_where, after) => {
      const start = laid("v0", [[0, after.length ? 80 : 60]]), first = laid("v1", [[0, 40], ...after]);
      for (const frames of [-6, -1, 1, 6]) {
        const at = 40 + frames / 30, moved = laid("v2", [[0, at], ...after]), again = laid("v3", [[0, at - 1 / 30], ...after]);
        const saves: Parameters<typeof rowsOf>[1] = [["cut", first, cuts([40, 60, "Cut the retake"])], ["moved", moved, { ops: [{ op: "adjustCut", at: 40, deltaStart: frames / 30 }], ...revises(at, 0) }]];
        const rows = rowsOf(start, saves), twice = rowsOf(start, [...saves, ["again", again, { ops: [{ op: "adjustCut", at, deltaStart: -1 / 30 }], ...revises(at - 1 / 30, 0, "moved") }]]);
        expect(rows, `${frames} frames`).toMatchObject([{ changeId: "moved", kind: "cut", previous: [{ changeId: "cut", spot: 0 }], beforeCut: { version: "v0" } }]);
        expect(rows[0]!.beforeCut!.removed.start).toBeCloseTo(at, 5);
        expect(rows[0]!.beforeCut!.removed.end).toBeCloseTo(60, 5);
        expect(twice, `${frames} frames, then one`).toMatchObject([{ changeId: "again", kind: "cut", beforeCut: { version: "v0" } }]);
        expect(twice[0]!.beforeCut!.removed.start).toBeCloseTo(at - 1 / 30, 5);
      }
      // Each of three cuts at one place can be the one revised. They stay one cut, and its question stays with it.
      for (const spot of [0, 1, 2]) for (const frames of [-1, 1, 2]) {
        const at = 40 + frames / 30;
        const rows = rowsOf(start, [["cut", first, ending], ["moved", laid("v2", [[0, at], ...after]), { ops: [{ op: "adjustCut", at: 40, deltaStart: frames / 30 }], ...revises(at, spot) }]]);
        expect(rows, `cut ${spot}, ${frames} frames`).toHaveLength(1);
        expect(rows[0]!.check).toBe(spot === 1 ? "Revised" : question);
        expect(rows[0]!.beforeCut!.removed.start).toBeCloseTo(at, 5);
        expect(rows[0]!.beforeCut!.removed.end).toBeCloseTo(60, 5);
      }
    });

    it.each(["its operations", "the footage it left out"])("takes only its own footage where it now meets the cut beside it, saved with %s", (how) => {
      const start = laid("v0", [[0, 60]]), first = laid("v1", [[0, 10], [12, 13], [20, 60]]), met = laid("v2", [[0, 10], [20, 60]]);
      const saved = (check?: string) => how === "its operations" ? cuts([10, 12, "Cut the pause", check], [13, 20, "Cut the tangent"])
        : { timelineEdits: [{ label: "Cut the pause", range: { start: 10, end: 10 }, ...(check && { check }) }, { label: "Cut the tangent", range: { start: 11, end: 11 } }],
          leftOut: { version: "v0", joins: [{ at: 10, removed: { start: 10, end: 12 } }, { at: 11, removed: { start: 13, end: 20 } }] } };
      // Its save says nothing of the first version, or, as a drag of its edge does, all that the cut takes out of it.
      for (const says of [{}, { leftOut: { version: "v0", joins: [{ at: 10, removed: { start: 12, end: 20 } }] } }]) for (const check of [undefined, question]) {
        const rows = rowsOf(start, [["cut", first, saved(check)], ["moved", met, { ops: [{ op: "adjustCut", at: 11, deltaStart: -1 }], ...revises(10, 1), ...says }]]);
        expect(rows, JSON.stringify([says, check])).toMatchObject([{ changeId: "cut", spot: 0, at: 10, beforeCut: { version: "v0" } }]);
        expect(rows[0]!.beforeCut!.removed).toEqual({ start: 10, end: 20 });
        expect(rows[0]!.check).toBe(check);
        for (const ref of [{ changeId: "moved", spot: 0 }, { changeId: "cut", spot: 1 }]) expect(matchesEdit(rows[0]!, ref)).toBe(true);
      }
    });

    it.each([["took more out", 20.5], ["gave some back", 19]])("leaves out what another request cut right beside it once a revision %s", (_what, end) => {
      const start = laid("v0", [[0, 60]]), first = laid("v1", [[0, 10], [20, 60]]), retake = cuts([10, 20, "Cut the retake"]);
      // Its save says how far the edge moved or, as a drag of it does, all that the cut takes out of the first version.
      for (const says of [{}, { leftOut: { version: "v0", joins: [{ at: 10, removed: { start: 10, end } }] } }]) {
        const moved = { ops: [{ op: "adjustCut", at: 10, deltaEnd: end - 20 }], ...revises(10, 0), ...says };
        const saves: Parameters<typeof rowsOf>[1] = [["cut", first, retake], ["moved", laid("v2", [[0, 10], [end, 60]]), moved],
          ["other", laid("v3", [[0, 10], [end + 4, 60]]), cuts([10, 14, "Cut the aside"])]];
        const [row, ...more] = rowsOf(start, saves, ["cut", "moved"]);
        expect(more).toEqual([]);
        expect(row).toMatchObject({ changeId: "moved", kind: "cut", at: 10, beforeCut: { version: "v0" } });
        expect(row!.beforeCut!.removed.start).toBeCloseTo(10, 5);
        expect(row!.beforeCut!.removed.end).toBeCloseTo(end, 5);
        expect(rowsOf(start, saves, ["other"])).toMatchObject([{ changeId: "other", at: 10, beforeCut: { version: "v2", removed: { start: 10, end: 14 } } }]);
      }
      // The other request's cut was there first.
      const beside = rowsOf(start, [["cut", first, retake], ["other", laid("v2", [[0, 10], [24, 60]]), cuts([10, 14, "Cut the aside"])],
        ["moved", laid("v3", [[0, end - 10.5], [24, 60]]), { ops: [{ op: "adjustCut", at: 10, deltaStart: end - 20.5 }], ...revises(end - 10.5, 0) }]], ["cut", "moved"]);
      expect(beside).toMatchObject([{ changeId: "moved", kind: "cut", beforeCut: { version: "v0" } }]);
      expect(beside[0]!.beforeCut!.removed.start).toBeCloseTo(end - 10.5, 5);
      expect(beside[0]!.beforeCut!.removed.end).toBeCloseTo(20, 5);
    });

    it("stays listed with every question when a later cut takes the footage around it", () => {
      const start = laid("v0", [[0, 80]]), first = laid("v1", [[0, 30], [40, 80]]), other = "Is the aside worth keeping?";
      for (const given of [0.5, 0, -0.5]) {
        // The revision gives half a second back, or takes half a second more, and then 20 to 54.5 of the recording goes.
        const moved = laid("v2", [[0, 30], [40 - given, 80]]), wider = laid("v3", [[0, 20], [54.5, 80]]);
        const saves: Parameters<typeof rowsOf>[1] = [["cut", first, cuts([30, 40, "Cut the retake"])],
          ...(given ? [["moved", moved, { ops: [{ op: "adjustCut", at: 30, deltaEnd: -given }], ...revises(30, 0) }]] as Parameters<typeof rowsOf>[1] : []),
          ["wider", { ...wider, version: given ? "v3" : "v2" }, cuts([20, 24, "Cut the aside", other], [24, 44.5 + given, "Cut the rest of it", question])]];
        const rows = rowsOf(start, saves);
        expect(rows, `${given} s back`).toMatchObject([{ kind: "cut", at: 20, beforeCut: { version: "v0" } }]);
        expect(rows[0]!.beforeCut!.removed.start).toBeCloseTo(20, 5);
        expect(rows[0]!.beforeCut!.removed.end).toBeCloseTo(54.5, 5);
        for (const asked of [other, question]) expect(rows[0]!.check, `${given} s back`).toContain(asked);
        for (const ref of [{ changeId: "cut", spot: 0 }, { changeId: "wider", spot: 0 }, { changeId: "wider", spot: 1 }]) expect(matchesEdit(rows[0]!, ref)).toBe(true);
      }
    });

    it("stays listed at the first and the last frame of the video", () => {
      const start = laid("v0", [[0, 60]]), frame = 1 / 30;
      const opening = rowsOf(start, [["cut", laid("v1", [[17, 60]]), cuts([0, 6, "Cut the wait"], [6, 13, "Cut the first try", question], [13, 17, "Cut the breath"])],
        ["moved", laid("v2", [[17 - frame, 60]]), { ops: [{ op: "adjustCut", at: 0, deltaEnd: -frame }], ...revises(0, 2) }]]);
      expect(opening).toMatchObject([{ kind: "cut", check: question, beforeCut: { version: "v0", removed: { start: 0 } } }]);
      expect(opening[0]!.beforeCut!.removed.end).toBeCloseTo(17 - frame, 5);
      // A time added up from its pieces can come out a rounding past the end.
      const closing = rowsOf(start, [["cut", laid("v1", [[0, 40]]), cuts([40, 60, "Cut the end"])],
        ["moved", laid("v2", [[0, 41]]), { ops: [{ op: "adjustCut", at: 40, deltaStart: 1 }], ...revises(41 + 1e-9, 0) }]]);
      expect(closing).toMatchObject([{ changeId: "moved", kind: "cut", at: 41, beforeCut: { version: "v0", removed: { start: 41, end: 60 } } }]);
    });

    it("keeps the question about the end of the video when a save loses a frame there to a rounding", () => {
      const start = laid("v0", [[0, 60]]), frame = 1 / 30;
      const rows = {
        "the recording's last frame": rowsOf(start, [["cut", laid("v1", [[0, 40], [46, 60 - frame]]), cuts([40, 46, "Cut the wait"])],
          ["end", laid("v2", [[0, 40]]), cuts([40, 54 - frame, "Cut the end", question])]]),
        "the frame before the cut": rowsOf(start, [["cut", laid("v1", [[0, 40]]), cuts([40, 60, "Cut the end", question])],
          ["pause", laid("v2", [[0, 10], [12, 40 - frame]]), cuts([10, 12, "Cut a pause"])]]),
        "the frame before the cut, as it was made": rowsOf(start, [["cut", laid("v1", [[0, 40 - frame]]), cuts([40, 60, "Cut the end", question])]]),
      };
      for (const [lost, list] of Object.entries(rows)) {
        const row = list.at(-1)!, { start: from, end: to } = row.beforeCut!.removed;
        expect(row, lost).toMatchObject({ changeId: "cut", kind: "cut", check: question, beforeCut: { version: "v0" } });
        expect(Math.abs(from - 40) + Math.abs(to - 60), lost).toBeLessThanOrEqual(frame + 1e-6);
      }
    });

    it("says what a revision cut when it cut something else instead", () => {
      const rows = rowsOf(laid("v0", [[0, 80]]), [["cut", laid("v1", [[0, 40], [60, 80]]), cuts([40, 60, "Cut the retake"])],
        ["another", laid("v2", [[0, 10], [20, 80]]), { ops: [], ...revises(10, 0) }]]);
      expect(rows).toMatchObject([{ changeId: "another", kind: "cut", at: 10, beforeCut: { version: "v1", removed: { start: 10, end: 20 } } }]);
    });
  });

  it("keeps a vertical short built from a long main edit on the short's own timeline with its portrait framings, never as multi-minute cuts on the parent", () => {
    // Reproduces building a 60 s vertical short from an 18:22 main cut via save_timeline with 5 portrait framings:
    // previously, removedJoins(main, short) turned the 12:26 before and 4:43 after into Cut bands on the 18:22 main cut.
    const main = {
      ...timelineFromKeepRanges("project", "cam", [
        { start: 0, end: 746 },
        { start: 2196.84, end: 2208.85 },
        { start: 2213.89, end: 2238.05 },
        { start: 2257.70, end: 2277.59 },
        { start: 2280.82, end: 2293.07 },
        { start: 2294.97, end: 2299.24 },
        { start: 2306.45, end: 2589.85 },
      ]),
      version: "main_head",
      name: "Main",
    };
    const shortTl = emptyTimeline("project");
    shortTl.version = "short_v1";
    shortTl.name = "AlphaGo Move 37";
    const segments: Array<[number, number, number, number, string]> = [
      [0, 2196.84, 2208.85, 3.21, "Opening portrait"],
      [12.01, 2213.89, 2227.79, 3.43, "The setup for Move 37"],
      [25.91, 2228.12, 2238.05, 3.66, "The move looks like a blunder"],
      [35.84, 2257.70, 2277.59, 3.23, "The game proves them wrong"],
      [55.72, 2294.97, 2299.24, 3.54, "The move nobody understood"],
    ];
    shortTl.tracks[0]!.clips = segments.map(([tlIn, srcIn, srcOut, scale, label], i) =>
      makeMediaClip("cam", srcIn, srcOut, tlIn, {
        id: `short_v${i}`,
        label,
        volume: 0,
        transform: { x: -0.05, y: 0, scale, rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0 },
      }));
    shortTl.tracks[1]!.clips = segments.map(([tlIn, srcIn, srcOut], i) =>
      makeMediaClip("cam", srcIn, srcOut, tlIn, { id: `short_a${i}` }));

    const buildShort = Change.parse({
      ...change,
      id: "chg_short",
      fromVersion: "main_head",
      toVersion: "short_v1",
      appliedOnto: "main_head",
      appliedVersion: "short_v1",
      description: "Built a vertical short around AlphaGo’s Move 37",
      batchTitle: "AlphaGo short with five portrait framings",
      ranges: [{ start: 0, end: 59.99 }],
      timelineEdits: [
        { label: "Opening portrait", range: { start: 0, end: 12.01 }, reason: "Front and center." },
        { label: "The setup for Move 37", range: { start: 12.01, end: 25.91 }, reason: "Closer view." },
        { label: "The move looks like a blunder", range: { start: 25.91, end: 35.84 }, reason: "Moved closer." },
        { label: "The game proves them wrong", range: { start: 35.84, end: 55.72 }, reason: "Wider view." },
        { label: "The move nobody understood", range: { start: 55.72, end: 59.99 }, reason: "Back in close." },
      ],
    });
    const versions: Record<string, typeof main> = { main_head: main, short_v1: shortTl };
    const tree = [{ version: "main_head", parent: null }, { version: "short_v1", parent: "main_head" }];
    const edits = threadTimeline(thread([buildShort]), shortTl, tree, v => versions[v], 30, undefined, [buildShort]);
    expect(edits).toHaveLength(5);
    expect(edits.map(e => [e.label, e.kind, e.at, e.beforeCut])).toEqual([
      ["Opening portrait", "zoom", undefined, undefined],
      ["The setup for Move 37", "zoom", undefined, undefined],
      ["The move looks like a blunder", "zoom", undefined, undefined],
      ["The game proves them wrong", "zoom", undefined, undefined],
      ["The move nobody understood", "zoom", undefined, undefined],
    ]);
    expect(edits[0]!.range.start).toBeCloseTo(0, 2);
    expect(edits[0]!.range.end).toBeCloseTo(12.01, 2);
    expect(edits[4]!.range.start).toBeCloseTo(55.72, 2);
    expect(edits[4]!.range.end).toBeCloseTo(59.99, 2);

    // Same extraction without portrait zooms (e.g. a 16:9 trailer/highlight cut) stays an Edit, never a Cut.
    const trailer = {
      ...shortTl,
      version: "trailer_v1",
      tracks: shortTl.tracks.map((t, ti) => ti === 0
        ? { ...t, clips: t.clips.map(c => c.kind === "media" ? { ...c, transform: undefined } : c) }
        : t),
    };
    const buildTrailer = Change.parse({ ...buildShort, id: "chg_trailer", toVersion: "trailer_v1", appliedVersion: "trailer_v1" });
    const trailerEdits = threadTimeline(
      thread([buildTrailer]),
      trailer,
      [{ version: "main_head", parent: null }, { version: "trailer_v1", parent: "main_head" }],
      v => v === "trailer_v1" ? trailer : versions[v],
      30,
      undefined,
      [buildTrailer],
    );
    expect(trailerEdits).toHaveLength(5);
    expect(trailerEdits.every(e => e.kind === "other" && !e.beforeCut && e.at === undefined)).toBe(true);

    // An unnamed short rebuild also stays on the short's own timeline instead of emitting 12+ min unnamed Cut rows.
    const unnamedShort = Change.parse({ ...buildTrailer, id: "chg_unnamed", timelineEdits: undefined });
    const unnamedEdits = threadTimeline(
      thread([unnamedShort]),
      trailer,
      [{ version: "main_head", parent: null }, { version: "trailer_v1", parent: "main_head" }],
      v => v === "trailer_v1" ? trailer : versions[v],
      30,
      undefined,
      [unnamedShort],
    );
    expect(unnamedEdits).toHaveLength(1);
    expect([unnamedEdits[0]!.kind, unnamedEdits[0]!.beforeCut, unnamedEdits[0]!.at]).toEqual(["other", undefined, undefined]);

    // By contrast, an explicit point cut removing a huge opening still reads as a real cut.
    const explicitCut = Change.parse({
      ...buildTrailer,
      id: "chg_explicit_cut",
      timelineEdits: [{ label: "Cut the long setup", range: { start: 0, end: 0 } }],
    });
    const cutEdits = threadTimeline(
      thread([explicitCut]),
      trailer,
      [{ version: "main_head", parent: null }, { version: "trailer_v1", parent: "main_head" }],
      v => v === "trailer_v1" ? trailer : versions[v],
      30,
      undefined,
      [explicitCut],
    );
    expect(cutEdits[0]).toMatchObject({ label: "Cut the long setup", kind: "cut", at: 0 });
    expect(cutEdits[0]!.beforeCut?.version).toBe("main_head");
  });

  it("keeps ranged framing edits as zooms even when a non-excerpt save also trims a pause at their clip boundary", () => {
    const base = { ...timelineFromKeepRanges("project", "cam", [{ start: 0, end: 60 }]), version: "v0" };
    const framed = emptyTimeline("project");
    framed.version = "v1";
    framed.tracks[0]!.clips = [
      makeMediaClip("cam", 0, 25, 0, { id: "c1", volume: 0, transform: { x: 0, y: 0, scale: 1.25, rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0 } }),
      makeMediaClip("cam", 25.5, 60, 25, { id: "c2", volume: 0, transform: { x: 0, y: 0, scale: 1.4, rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0 } }),
    ];
    framed.tracks[1]!.clips = [
      makeMediaClip("cam", 0, 25, 0, { id: "a1" }),
      makeMediaClip("cam", 25.5, 60, 25, { id: "a2" }),
    ];
    const save = Change.parse({
      ...change,
      id: "chg_frame_trim",
      fromVersion: "v0",
      toVersion: "v1",
      appliedOnto: "v0",
      appliedVersion: "v1",
      timelineEdits: [
        { label: "Medium framing", range: { start: 0, end: 25 } },
        { label: "Close framing", range: { start: 25, end: 59.5 } },
      ],
    });
    const versions: Record<string, typeof base> = { v0: base, v1: framed };
    const edits = threadTimeline(
      thread([save]),
      framed,
      [{ version: "v0", parent: null }, { version: "v1", parent: "v0" }],
      v => versions[v],
      30,
      undefined,
      [save],
    );
    const medium = edits.find(e => e.label === "Medium framing")!;
    const close = edits.find(e => e.label === "Close framing")!;
    expect([medium.kind, medium.beforeCut, medium.range]).toEqual(["zoom", undefined, { start: 0, end: 25 }]);
    expect([close.kind, close.beforeCut, close.range]).toEqual(["zoom", undefined, { start: 25, end: 59.5 }]);
    // The 0.5 s pause cut at the boundary is still tracked separately as a real cut on v0.
    const boundaryCut = edits.find(e => e.beforeCut);
    expect(boundaryCut).toMatchObject({ kind: "cut", at: 25, beforeCut: { version: "v0", removed: { start: 25, end: 25.5 } } });
  });

  it("ignores multi-minute leftOut skips when an ops-based short rebuild pulls highlights from a long parent cut", () => {
    const main = { ...timelineFromKeepRanges("project", "cam", [{ start: 0, end: 1100 }]), version: "main_head" };
    const shortTl = emptyTimeline("project");
    shortTl.version = "short_v1";
    shortTl.tracks[0]!.clips = [
      makeMediaClip("cam", 60, 85, 0, { id: "s1", volume: 0, transform: { x: 0, y: 0, scale: 3.1, rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0 } }),
      makeMediaClip("cam", 785, 815, 25, { id: "s2", volume: 0, transform: { x: 0, y: 0, scale: 3.2, rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0 } }),
    ];
    shortTl.tracks[1]!.clips = [
      makeMediaClip("cam", 60, 85, 0, { id: "a1" }),
      makeMediaClip("cam", 785, 815, 25, { id: "a2" }),
    ];
    const save = Change.parse({
      ...change,
      id: "chg_ops_short",
      fromVersion: "main_head",
      toVersion: "short_v1",
      appliedOnto: "main_head",
      appliedVersion: "short_v1",
      ops: [
        { op: "addClip", trackId: "v1", clip: shortTl.tracks[0]!.clips[0]! },
        { op: "addClip", trackId: "v1", clip: shortTl.tracks[0]!.clips[1]! },
      ],
      leftOut: { version: "left_out_ver", joins: [{ at: 25, removed: { start: 25, end: 725 } }] },
      timelineEdits: [
        { label: "Opening hook", range: { start: 0, end: 25 } },
        { label: "Payoff reveal", range: { start: 25, end: 55 } },
      ],
    });
    const versions: Record<string, typeof main> = { main_head: main, short_v1: shortTl };
    const edits = threadTimeline(
      thread([save]),
      shortTl,
      [{ version: "main_head", parent: null }, { version: "short_v1", parent: "main_head" }],
      v => versions[v],
      30,
      undefined,
      [save],
    );
    expect(edits.map(e => [e.label, e.beforeCut, e.range])).toEqual([
      ["Opening hook", undefined, { start: 0, end: 25 }],
      ["Payoff reveal", undefined, { start: 25, end: 55 }],
    ]);
  });

  it("starts version numbering at v1 when a to-do marker is fulfilled into an actual edit, and counts revisions from there", () => {
    const media = [
      { id: "broll_clip", kind: "video" as const },
      { id: "broll_clip_2", kind: "video" as const },
      { id: "broll_clip_3", kind: "video" as const },
      { id: "gfx_1", kind: "graphic" as const },
      { id: "gfx_2", kind: "graphic" as const },
    ];
    const brollMarker = { id: "m_broll", time: 80, kind: "todo" as const, text: "Show researcher testing a sample", resolved: false };
    const gfxMarker = { id: "m_gfx", time: 246, kind: "todo" as const, text: "Show completed Sudoku beside unfinished", resolved: false };
    const resolveMarker = { id: "m_resolve", time: 659, kind: "todo" as const, text: "AI math example", resolved: false };
    const brollClip1 = makeMediaClip("broll_clip", 0, 5, 80, { id: "clip_broll_1", volume: 0 });
    const brollClip2 = makeMediaClip("broll_clip_2", 0, 5, 80, { id: "clip_broll_1", volume: 0 });
    const brollClip3 = makeMediaClip("broll_clip_3", 0, 5, 80, { id: "clip_broll_1", volume: 0 });
    const gfxClip1 = makeMediaClip("gfx_1", 0, 4, 246, { id: "clip_gfx_1" });
    const gfxClip2 = makeMediaClip("gfx_2", 0, 4, 246, { id: "clip_gfx_1" });
    const v1 = { ...earlier, version: "v1" };
    const v2 = { ...head, version: "v2", markers: [brollMarker, gfxMarker, resolveMarker] };
    const v3 = { ...v2, version: "v3", tracks: [...v2.tracks, { ...makeTrack("video", "B-roll", "v2_broll"), clips: [brollClip1] }],
      markers: [{ ...brollMarker, resolved: true }, gfxMarker, resolveMarker] };
    const v4 = { ...v3, version: "v4", tracks: [...v2.tracks, { ...makeTrack("video", "B-roll", "v2_broll"), clips: [brollClip2] }] };
    const v5 = { ...v4, version: "v5", tracks: [...v2.tracks, { ...makeTrack("video", "B-roll", "v2_broll"), clips: [brollClip3] }] };
    const v6 = { ...v5, version: "v6", markers: [{ ...brollMarker, resolved: true }, { ...gfxMarker, text: "Show Sudoku side by side" }, resolveMarker] };
    const v7 = { ...v6, version: "v7", tracks: [...v5.tracks, { ...makeTrack("video", "Graphics", "v3_gfx"), clips: [gfxClip1] }],
      markers: [{ ...brollMarker, resolved: true }, { ...gfxMarker, text: "Show Sudoku side by side", resolved: true }, resolveMarker] };
    const v8 = { ...v7, version: "v8", tracks: [...v5.tracks, { ...makeTrack("video", "Graphics", "v3_gfx"), clips: [gfxClip2] }] };
    const v9 = { ...v8, version: "v9", markers: [{ ...brollMarker, resolved: true }, { ...gfxMarker, text: "Show Sudoku side by side", resolved: true }, { ...resolveMarker, resolved: true }] };
    const versions: Record<string, typeof head> = { v1, v2, v3, v4, v5, v6, v7, v8, v9 };
    const read = (version: string) => versions[version];
    const tree = [
      { version: "v1", parent: null },
      { version: "v2", parent: "v1" },
      { version: "v3", parent: "v2" },
      { version: "v4", parent: "v3" },
      { version: "v5", parent: "v4" },
      { version: "v6", parent: "v5" },
      { version: "v7", parent: "v6" },
      { version: "v8", parent: "v7" },
      { version: "v9", parent: "v8" },
    ];

    const todos = { ...change, id: "chg_todos", fromVersion: "v1", toVersion: "v2", createdAt: "2026-01-01T00:00:00Z",
      ops: [{ op: "addMarker", marker: brollMarker }, { op: "addMarker", marker: gfxMarker }, { op: "addMarker", marker: resolveMarker }],
      timelineEdits: [
        { label: "Researcher testing a sample", range: { start: 80, end: 80 } },
        { label: "Completed Sudoku beside unfinished", range: { start: 246, end: 246 } },
        { label: "AI math example", range: { start: 659, end: 659 } },
      ] };
    const addBroll = { ...change, id: "chg_broll_1", fromVersion: "v2", toVersion: "v3", createdAt: "2026-01-02T00:00:00Z",
      ops: [
        { op: "addTrack", track: { id: "v2_broll", kind: "video", name: "B-roll", clips: [] } },
        { op: "addClip", trackId: "v2_broll", clip: brollClip1 },
        { op: "updateMarker", markerId: "m_broll", patch: { resolved: true } },
      ],
      timelineEdits: [{ label: "Added a researcher testing a sample", range: { start: 80, end: 85 }, replaces: { changeId: "chg_todos", spot: 0 } }] };
    const reviseBroll1 = { ...change, id: "chg_broll_2", fromVersion: "v3", toVersion: "v4", createdAt: "2026-01-03T00:00:00Z",
      ops: [{ op: "updateClip", clipId: "clip_broll_1", patch: { mediaId: "broll_clip_2" } }],
      timelineEdits: [{ label: "Tighter researcher clip", range: { start: 80, end: 85 }, replaces: { changeId: "chg_broll_1", spot: 0 } }] };
    const reviseBroll2 = { ...change, id: "chg_broll_3", fromVersion: "v4", toVersion: "v5", createdAt: "2026-01-04T00:00:00Z",
      ops: [{ op: "updateClip", clipId: "clip_broll_1", patch: { mediaId: "broll_clip_3" } }],
      timelineEdits: [{ label: "Third researcher clip", range: { start: 80, end: 85 }, replaces: { changeId: "chg_broll_2", spot: 0 } }] };
    const reviseTodo = { ...change, id: "chg_todo_v2", fromVersion: "v5", toVersion: "v6", createdAt: "2026-01-05T00:00:00Z",
      ops: [{ op: "updateMarker", markerId: "m_gfx", patch: { text: "Show Sudoku side by side" } }],
      timelineEdits: [{ label: "Sudoku side by side", range: { start: 246, end: 246 }, replaces: { changeId: "chg_todos", spot: 1 } }] };
    const addGfx = { ...change, id: "chg_gfx_1", fromVersion: "v6", toVersion: "v7", createdAt: "2026-01-06T00:00:00Z",
      ops: [
        { op: "addTrack", track: { id: "v3_gfx", kind: "video", name: "Graphics", clips: [] } },
        { op: "addClip", trackId: "v3_gfx", clip: gfxClip1 },
        { op: "updateMarker", markerId: "m_gfx", patch: { resolved: true } },
      ],
      timelineEdits: [{ label: "A completed Sudoku beside an unfinished one", range: { start: 246, end: 250 }, replaces: { changeId: "chg_todo_v2", spot: 0 } }] };
    const reviseGfx = { ...change, id: "chg_gfx_2", fromVersion: "v7", toVersion: "v8", createdAt: "2026-01-07T00:00:00Z",
      ops: [{ op: "updateClip", clipId: "clip_gfx_1", patch: { mediaId: "gfx_2" } }],
      timelineEdits: [{ label: "Cleaner Sudoku graphic", range: { start: 246, end: 250 }, replaces: { changeId: "chg_gfx_1", spot: 0 } }] };
    const resolveOnly = { ...change, id: "chg_resolve", fromVersion: "v8", toVersion: "v9", createdAt: "2026-01-08T00:00:00Z",
      ops: [{ op: "updateMarker", markerId: "m_resolve", patch: { resolved: true } }],
      timelineEdits: [{ label: "AI math example to-do resolved", range: { start: 659, end: 659 }, replaces: { changeId: "chg_todos", spot: 2 } }] };

    // Approving/adding a to-do produces the first version of the actual B-roll (no v2), while preserving the to-do in `previous`.
    const afterAdd = threadTimeline(thread([todos, addBroll]), v3, tree.slice(0, 3), read, 30, media);
    const addedBroll = afterAdd.find(e => e.changeId === "chg_broll_1")!;
    expect(addedBroll).toMatchObject({ kind: "broll", check: REVISED_CHECK, previous: [{ changeId: "chg_todos", spot: 0 }], priorMarkers: 1 });
    expect(matchesEdit(addedBroll, { changeId: "chg_todos", spot: 0 })).toBe(true);
    expect([editRevisionCount(addedBroll), editVersion(addedBroll)]).toEqual([0, 0]);
    expect(editVersion(threadEditList(thread([todos, addBroll]), media).find(e => e.changeId === "chg_broll_1")!)).toBe(0);

    // Revising the added B-roll makes it v2 (not v3), and revising it again makes it v3 (not v4).
    const afterRev1 = threadTimeline(thread([todos, addBroll, reviseBroll1]), v4, tree.slice(0, 4), read, 30, media);
    const rev1 = afterRev1.find(e => e.changeId === "chg_broll_2")!;
    expect(rev1).toMatchObject({ previous: [{ changeId: "chg_todos", spot: 0 }, { changeId: "chg_broll_1", spot: 0 }], priorMarkers: 1 });
    expect([editRevisionCount(rev1), editVersion(rev1)]).toEqual([1, 2]);
    const afterRev2 = threadTimeline(thread([todos, addBroll, reviseBroll1, reviseBroll2]), v5, tree.slice(0, 5), read, 30, media);
    expect(editVersion(afterRev2.find(e => e.changeId === "chg_broll_3")!)).toBe(3);

    // Revising a to-do while it is still a to-do is v2 of the to-do; fulfilling it resets the actual graphic to v1, and revising that graphic is v2.
    const afterTodoRev = threadTimeline(thread([todos, addBroll, reviseBroll1, reviseBroll2, reviseTodo]), v6, tree.slice(0, 6), read, 30, media);
    const todoV2 = afterTodoRev.find(e => e.changeId === "chg_todo_v2")!;
    expect(todoV2.marker).toBe(true);
    expect(todoV2.priorMarkers).toBeUndefined();
    expect(editVersion(todoV2)).toBe(2);

    const afterAddGfx = threadTimeline(thread([todos, addBroll, reviseBroll1, reviseBroll2, reviseTodo, addGfx]), v7, tree.slice(0, 7), read, 30, media);
    const gfx1 = afterAddGfx.find(e => e.changeId === "chg_gfx_1")!;
    expect(gfx1).toMatchObject({ kind: "graphic", previous: [{ changeId: "chg_todos", spot: 1 }, { changeId: "chg_todo_v2", spot: 0 }], priorMarkers: 2 });
    expect(editVersion(gfx1)).toBe(0);

    const afterAll = threadTimeline(thread([todos, addBroll, reviseBroll1, reviseBroll2, reviseTodo, addGfx, reviseGfx, resolveOnly]), v9, tree, read, 30, media);
    expect(editVersion(afterAll.find(e => e.changeId === "chg_gfx_2")!)).toBe(2);
    expect(editVersion(afterAll.find(e => e.changeId === "chg_resolve")!)).toBe(0);
  });

  it("starts version numbering at v1 when a follow-up request in another thread fulfills an earlier to-do via replaces", () => {
    const media = [{ id: "broll_clip", kind: "video" as const }, { id: "broll_clip_2", kind: "video" as const }];
    const marker = { id: "m_broll", time: 80, kind: "todo" as const, text: "Show online payment checkout", resolved: false };
    const clip1 = makeMediaClip("broll_clip", 0, 5, 80, { id: "clip_broll_1", volume: 0 });
    const clip2 = makeMediaClip("broll_clip_2", 0, 5, 80, { id: "clip_broll_1", volume: 0 });
    const v1 = { ...earlier, version: "v1" };
    const v2 = { ...head, version: "v2", markers: [marker] };
    const v3 = { ...v2, version: "v3", tracks: [...v2.tracks, { ...makeTrack("video", "B-roll", "v2_broll"), clips: [clip1] }],
      markers: [{ ...marker, resolved: true }] };
    const v4 = { ...v3, version: "v4", tracks: [...v2.tracks, { ...makeTrack("video", "B-roll", "v2_broll"), clips: [clip2] }] };
    const versions: Record<string, typeof head> = { v1, v2, v3, v4 };
    const read = (version: string) => versions[version];
    const tree = [{ version: "v1", parent: null }, { version: "v2", parent: "v1" }, { version: "v3", parent: "v2" }, { version: "v4", parent: "v3" }];

    const todos = { ...change, id: "chg_todos", threadId: "thr_todos", taskId: "tsk_todos", fromVersion: "v1", toVersion: "v2", createdAt: "2026-01-01T00:00:00Z",
      ops: [{ op: "addMarker", marker }],
      timelineEdits: [{ label: "Online payment checkout", range: { start: 80, end: 80 } }] };
    const add = { ...change, id: "chg_add", threadId: "thr_add", taskId: "tsk_add", fromVersion: "v2", toVersion: "v3", createdAt: "2026-01-02T00:00:00Z",
      ops: [
        { op: "addTrack", track: { id: "v2_broll", kind: "video", name: "B-roll", clips: [] } },
        { op: "addClip", trackId: "v2_broll", clip: clip1 },
        { op: "updateMarker", markerId: "m_broll", patch: { resolved: true } },
      ],
      timelineEdits: [{ label: "Online payment checkout", range: { start: 80, end: 85 }, replaces: { changeId: "chg_todos", spot: 0 } }] };
    const revise = { ...change, id: "chg_rev", threadId: "thr_rev", taskId: "tsk_rev", fromVersion: "v3", toVersion: "v4", createdAt: "2026-01-03T00:00:00Z",
      ops: [{ op: "updateClip", clipId: "clip_broll_1", patch: { mediaId: "broll_clip_2" } }],
      timelineEdits: [{ label: "Updated payment checkout", range: { start: 80, end: 85 }, replaces: { changeId: "chg_add", spot: 0 } }] };

    const allChanges = [todos, add, revise];
    const addThread = { ...thread([add]), id: "thr_add" };
    const revThread = { ...thread([revise]), id: "thr_rev" };

    const [addedEdit] = threadTimeline(addThread, v3, tree.slice(0, 3), read, 30, media, [todos, add]);
    expect(addedEdit).toMatchObject({ changeId: "chg_add", previous: [{ changeId: "chg_todos", spot: 0 }], priorMarkers: 1 });
    expect(editVersion(addedEdit!)).toBe(0);
    expect(editVersion(threadEditList(addThread, media, [todos, add])[0]!)).toBe(0);

    const [revisedEdit] = threadTimeline(revThread, v4, tree, read, 30, media, allChanges);
    expect(revisedEdit).toMatchObject({ changeId: "chg_rev", previous: [{ changeId: "chg_todos", spot: 0 }, { changeId: "chg_add", spot: 0 }], priorMarkers: 1 });
    expect(editVersion(revisedEdit!)).toBe(2);
    expect(editVersion(threadEditList(revThread, media, allChanges)[0]!)).toBe(2);
  });

  it("surfaces an unlisted unresolved to-do marker saved alongside clips, and retires it once resolved without dropping the clip edit", () => {
    const sponsorTodo = { id: "mk_sponsor_slot", time: 20, kind: "todo" as const, text: "Drop the sponsor integration clip here right after the segue.", resolved: false };
    const v1 = { ...earlier, version: "v1" };
    const v2 = { ...earlier, version: "v2", markers: [sponsorTodo] };
    const v3 = { ...earlier, version: "v3", markers: [{ ...sponsorTodo, resolved: true }] };
    const versions: Record<string, typeof v1> = { v1, v2, v3 };
    const read = (v: string) => versions[v];
    const tree = [{ version: "v1", parent: null }, { version: "v2", parent: "v1" }, { version: "v3", parent: "v2" }];
    // Simulates an already-saved mixed change (e.g. placing a sponsor segue clip + todo marker with only 1 timelineEdits entry).
    const mixed = {
      ...change,
      id: "chg_sponsor",
      threadId: "thr_main",
      taskId: "tsk_main",
      fromVersion: "v1",
      toVersion: "v2",
      createdAt: "2026-01-01T00:00:00Z",
      ops: [
        { op: "updateClip", clipId: v1.tracks[0]!.clips[0]!.id, patch: { transform: { x: 0, y: 0, scale: 1.1, rotation: 0 } } },
        { op: "addMarker", marker: sponsorTodo },
      ],
      timelineEdits: [{ label: "Placed sponsor segue", range: { start: 12, end: 20 } }],
    };

    const beforeResolve = threadTimeline(thread([mixed]), v2, tree.slice(0, 2), read, 30, undefined, [mixed]);
    expect(beforeResolve).toHaveLength(2);
    expect(beforeResolve[0]).toMatchObject({ changeId: "chg_sponsor", spot: 0, label: "Placed sponsor segue" });
    expect(beforeResolve[0]!.marker).toBeUndefined();
    expect(beforeResolve[0]!.check).toBeUndefined();
    expect(beforeResolve[1]).toMatchObject({
      changeId: "chg_sponsor",
      spot: 1,
      label: "Drop the sponsor integration clip here right after the segue.",
      marker: true,
      todo: sponsorTodo.text,
      check: sponsorTodo.text,
      at: 20,
    });
    expect(threadEditList(thread([mixed]), undefined, [mixed])).toHaveLength(2);

    // Resolving the marker in a later change retires only the to-do row; the sponsor segue clip edit remains.
    const resolveChange = {
      ...change,
      id: "chg_resolve",
      threadId: "thr_followup",
      taskId: "tsk_followup",
      fromVersion: "v2",
      toVersion: "v3",
      createdAt: "2026-01-02T00:00:00Z",
      ops: [{ op: "updateMarker", markerId: "mk_sponsor_slot", patch: { resolved: true } }],
      timelineEdits: [{ label: "Placed sponsor clip", range: { start: 20, end: 25 } }],
    };
    // The new timeline may arrive before the other conversation's changes.
    expect(threadTimeline(thread([mixed]), v3, tree, read, 30, undefined, [mixed]).map(e => e.label)).toEqual(["Placed sponsor segue"]);
    const afterResolve = threadTimeline(thread([mixed]), v3, tree, read, 30, undefined, [mixed, resolveChange]);
    expect(afterResolve).toHaveLength(1);
    expect(afterResolve[0]).toMatchObject({ changeId: "chg_sponsor", spot: 0, label: "Placed sponsor segue" });
  });

  it("reads a to-do an earlier Scarlet saved with B-roll under one name the way its row does, and asks about what is added for it", () => {
    const before = { ...emptyTimeline("project"), version: "v1" };
    before.tracks[0]!.clips = [makeMediaClip("cam", 0, 60, 0, { id: "take" })];
    before.tracks.push(makeTrack("video", "B-roll", "broll"));
    const roll = (id: string, at: number): TimelineOp => ({ op: "addClip", trackId: "broll", clip: makeMediaClip(id, 0, 5, at, { id }) });
    const both: TimelineOp[] = [roll("street", 10), { op: "addMarker", marker: { id: "plant", time: 30, kind: "todo", text: "Show the plant", resolved: false } }];
    const after = { ...applyOps(before, both), version: "v2" };
    const saved = Change.parse({ ...change, id: "both", fromVersion: "v1", toVersion: "v2", ops: both, timelineEdits: [{ label: "The street", range: { start: 10, end: 15 } }] });
    const fill: TimelineOp[] = [roll("plant", 30), { op: "updateMarker", markerId: "plant", patch: { resolved: true } }], filled = { ...applyOps(after, fill), version: "v3" };
    const added = Change.parse({ ...change, id: "added", fromVersion: "v2", toVersion: "v3", createdAt: "2026-01-02T00:00:00Z", ops: fill,
      timelineEdits: [{ label: "The plant", range: { start: 30, end: 35 }, replaces: { changeId: "both", spot: 1 } }] });
    const all: Record<string, Timeline | undefined> = { v1: before, v2: after, v3: filled }, read = (version: string) => all[version];
    const tree = [...links, { version: "v3", parent: "v2" }];
    const rows = (head: Timeline, ...changes: Change[]) => threadTimeline(thread(changes), head, tree, read, 30, undefined, changes).map(e => [e.label, e.spot, e.marker, e.check]);
    expect(rows(after, saved)).toEqual([["The street", 0, undefined, undefined], ["Show the plant", 1, true, "Show the plant"]]);
    expect(unlistedTodos(saved, read, 30).map(t => [t.id, t.spot])).toEqual([["plant", 1]]);
    expect(rows(filled, saved, added)).toEqual([["The street", 0, undefined, undefined], ["The plant", 0, undefined, REVISED_CHECK]]);
  });

  it("numbers a to-do saved with a cut the save named nothing for as its row is numbered", () => {
    const before = emptyTimeline("project");
    before.version = "v1";
    before.tracks[0]!.clips = [makeMediaClip("cam", 0, 60, 0, { id: "take" })];
    before.tracks.push(makeTrack("video", "B-roll", "broll"));
    const steps: TimelineOp[] = [{ op: "splitClip", clipId: "take", at: 10, newClipId: "middle" }, { op: "splitClip", clipId: "middle", at: 20, newClipId: "end" }];
    const trims: TimelineOp[][] = [[{ op: "updateClip", clipId: "middle", patch: { sourceIn: 13, timelineIn: 10 } }, { op: "moveClip", clipId: "end", timelineIn: 17 }],
      [{ op: "updateClip", clipId: "end", patch: { sourceIn: 22, timelineIn: 17 } }]];
    const marks: TimelineOp[] = [["plant", 30], ["shop", 40]].map(([id, time]) => ({ op: "addMarker", marker: { id: String(id), time: Number(time), kind: "todo", text: `Show the ${id}`, resolved: false } }));
    const roll: TimelineOp = { op: "addClip", trackId: "broll", clip: makeMediaClip("roll", 0, 4, 8, { id: "roll" }) };
    const named = (...at: number[]) => at.map(start => ({ label: "Pause", range: { start, end: start } }));
    const rows = (ops: TimelineOp[], timelineEdits?: Change["timelineEdits"]) => {
      const after = { ...applyOps(before, ops), version: "v2" }, left = leftOutJoins(before, after);
      const saved = Change.parse({ ...change, fromVersion: "v1", toVersion: "v2", ops, timelineEdits, ranges: timeline.diffTimelines(before, after, 30).ranges,
        ...(left && { leftOut: { version: "whole", joins: left.joins } }) });
      const all: Record<string, typeof before | undefined> = { v1: before, v2: after, whole: left?.original };
      const list = threadTimeline(thread([saved]), after, links, v => all[v], 30, undefined, [saved]);
      return { list: list.flatMap(e => e.marker ? [e.spot] : []), engine: unlistedTodoMarkers(saved).map(t => t.spot) };
    };
    expect(rows([...steps, ...trims[0]!, marks[0]!])).toEqual({ list: [1], engine: [1] });
    expect(rows([...steps, ...trims.flat(), ...marks])).toEqual({ list: [2, 3], engine: [2, 3] });
    expect(rows([{ op: "rippleDelete", start: 10, end: 13 }, marks[0]!])).toEqual({ list: [1], engine: [1] });
    // A cut that no row of the save's own shows has a row to itself, before the to-do's.
    expect(rows([...steps, ...trims.flat(), marks[0]!], named(10))).toEqual({ list: [2], engine: [2] });
    expect(rows([...steps, ...trims.flat(), marks[0]!], [{ label: "Pause", range: { start: 9, end: 11 } }])).toEqual({ list: [2], engine: [2] });
    // B-roll over a cut that was named by its moment has a row too.
    expect(rows([...steps, ...trims.flat(), roll, marks[0]!], [...named(10), { label: "B-roll", range: { start: 8, end: 12 } }])).toEqual({ list: [3], engine: [3] });
    expect(rows([...steps, ...trims[0]!, roll, marks[0]!])).toEqual({ list: [2], engine: [2] });
  });

  it("keeps the source of a later linked save on its own span", () => {
    const first = { ...change, taskId: "paired", reviewGroup: "placement",
      timelineEdits: [{ label: "First", range: { start: 12, end: 15 } }] };
    const later = { ...first, id: "later", fromVersion: "v1", toVersion: "v2", createdAt: "2026-01-02T00:00:00Z",
      timelineEdits: [{ label: "Second", range: { start: 42, end: 47 } }] };
    const edits = threadTimeline(thread([first, later]), head, links, () => earlier, 30);
    expect(edits).toMatchObject([{ changeId: first.id, affected: [
      { start: 12, end: 15 }, { start: 42, end: 47, changeId: later.id },
    ] }]);
  });

  it("retains the separate working-cut stretches behind one review decision after a ripple", () => {
    const saved = { ...change, reviewGroup: "paired changes", timelineEdits: [
      { label: "First", range: { start: 10, end: 12 } },
      { label: "Second", range: { start: 40, end: 44 } },
    ] };
    const trimmed = { ...timelineFromKeepRanges("project", "interview", [{ start: 5, end: 3468 }]), version: "v2" };
    const edits = threadTimeline(thread([saved]), trimmed, links, v => v === "v1" ? earlier : trimmed, 30);
    expect(edits).toMatchObject([{ range: { start: 5, end: 39 }, affected: [
      { start: 5, end: 7 }, { start: 35, end: 39 },
    ] }]);
  });

  it("reviews a moved excerpt at its destination even when the rest of the take was trimmed", () => {
    const before = { ...timelineFromKeepRanges("project", "cam", [{ start: 0, end: 20 }, { start: 50, end: 82 }]), version: "v1" };
    const range = { start: 5, end: 15 };
    const marker = { id: "ad", kind: "todo" as const, time: 15, text: "Insert the ad", resolved: false };
    const ops: timeline.TimelineOp[] = [
      { op: "rippleDelete", start: 20, end: 52 },
      { op: "rippleInsertGap", at: 5, duration: 10 },
      { op: "addClip", trackId: "v1", clip: makeMediaClip("cam", 50.022, 60.022, 5, { id: "segue" }) },
      { op: "addMarker", marker },
    ];
    const after = { ...timeline.applyOps(before, ops), version: "v2", parent: "v1" };
    const saved = { ...change, fromVersion: "v1", toVersion: "v2", ops, reviewGroup: "placement",
      timelineEdits: [
        { label: "Sponsor segue", kind: "move" as const, range, check: "Check the placement." },
        { label: marker.text, range: { start: 15, end: 15 } },
      ] };
    const read = (v: string) => v === "v1" ? before : after;
    // The save also took a sliver off the front and trimmed the unused tail. Neither names the placement.
    const grouped = threadTimeline(thread([saved]), after, links, read, 30);
    expect(grouped).toMatchObject([{ spot: 0, kind: "move", label: "Sponsor segue + Insert the ad", range,
      decision: { todo: { spot: 1, text: marker.text } }, checks: [{ check: "Check the placement." }, { check: marker.text }] }]);
    expect(grouped[0]!.beforeCut).toBeUndefined();
    expect(grouped[0]!.marker).toBeUndefined();
    expect(grouped[0]!.decision!.members.map(m => m.spot)).toEqual([0, 1, 2, 3]);
    expect(grouped[0]!.affected).toEqual([{ ...range, kind: "move" }]);
    expect(threadEditList(thread([saved]))).toMatchObject([{ kind: "move", range }]);

    const separate = threadTimeline(thread([{ ...saved, reviewGroup: undefined }]), after, links, read, 30);
    expect(separate.filter(e => e.beforeCut).map(e => e.at)).toEqual([5, 30]);
    expect(separate.find(e => e.spot === 0)).toMatchObject({ kind: "move", range });
    expect(separate.find(e => e.spot === 1)).toMatchObject({ marker: true, at: 15 });
  });

  it("does not turn moving a later clip earlier into a giant phantom cut or swallow its edit and to-do marker", () => {
    // Mirrors the real sponsor-segue move: earlier dialogue passes cut a pause at 100 s, 130 s of sponsor
    // brainstorming before the segue, and 10 s of wrap-up chatter after the segue; then a later save moves
    // the 8 s sponsor segue from the end to 100 s (also clearing a hidden backup track tail) and leaves a to-do marker.
    const fps = 30;
    const raw = { ...timelineFromKeepRanges("p", "cam", [{ start: 0, end: 700 }]), version: "v0" };
    // Cut 1: 18 s pause at 100..118 (source 100..118).
    const v1 = { ...timelineFromKeepRanges("p", "cam", [{ start: 0, end: 100 }, { start: 118, end: 700 }]), version: "v1", parent: "v0" };
    const pauseCut = {
      ...change, id: "chg_pause", fromVersion: "v0", toVersion: "v1", createdAt: "2026-01-01T00:00:01Z",
      ops: [{ op: "rippleDelete", start: 100, end: 118 }],
      ranges: [{ start: 100, end: 100 }],
      cutReasons: [{ start: 100, end: 118, kind: "pause" as const, summary: "Shortened pause after section 1", reason: "Tightened pause." }],
    };
    // Cut 2: 130 s sponsor brainstorming (timeline 500..630, source 518..648) and 10 s wrap-up (timeline 638..648, source 656..666)
    // plus trailing 34 s (666..700) left out, leaving 8 s sponsor segue (source 648..656) at 500..508.
    const v2 = {
      ...timelineFromKeepRanges("p", "cam", [
        { start: 0, end: 100 },
        { start: 118, end: 518 },
        { start: 648, end: 656 },
      ]),
      version: "v2", parent: "v1",
    };
    // Add a hidden muted multicam backup track with a 4 s stray tail clip sticking past v2's end.
    v2.tracks.push({
      id: "mc_2", kind: "video", name: "Screen backup", muted: true, hidden: true,
      clips: [
        makeMediaClip("scr", 0, 100, 0, { id: "mc_1", volume: 0 }),
        makeMediaClip("scr", 118, 518, 100, { id: "mc_2c", volume: 0 }),
        makeMediaClip("scr", 648, 656, 500, { id: "mc_3", volume: 0 }),
        makeMediaClip("scr", 666, 670, 508, { id: "mc_tail", volume: 0 }),
      ],
    });
    const sponsorCuts = {
      ...change, id: "chg_brainstorm", fromVersion: "v1", toVersion: "v2", createdAt: "2026-01-01T00:00:02Z",
      ops: [
        { op: "rippleDelete", start: 638, end: 682 },
        { op: "rippleDelete", start: 500, end: 630 },
      ],
      ranges: [{ start: 500, end: 500 }, { start: 508, end: 508 }],
      cutReasons: [
        { start: 500, end: 630, kind: "coaching" as const, summary: "Cut sponsor brainstorming before segue", reason: "Cut brainstorming." },
        { start: 638, end: 682, kind: "coaching" as const, summary: "Cut wrap-up chatter after segue", reason: "Cut chatter." },
      ],
    };
    // Move the 8 s sponsor segue (source 648..656) from 500..508 to 100..108, delete the hidden tail, and add a to-do marker at 108.
    const sponsorTodo = { id: "mk_sponsor_ad", time: 108, kind: "todo" as const, text: "Insert the sponsor integration clip here.", resolved: false };
    const v3 = {
      ...timelineFromKeepRanges("p", "cam", [
        { start: 0, end: 100 },
        { start: 648, end: 656 },
        { start: 118, end: 518 },
      ]),
      version: "v3", parent: "v2",
      markers: [sponsorTodo],
    };
    const moveSponsor = {
      ...change, id: "chg_move", fromVersion: "v2", toVersion: "v3", createdAt: "2026-01-01T00:00:03Z",
      description: "Move the sponsor segue from after the outro to 1:40",
      ops: [
        { op: "rippleDelete", start: 500, end: 512 },
        { op: "rippleInsertGap", at: 100, duration: 8 },
        { op: "addClip", trackId: "v1", clip: makeMediaClip("cam", 648, 656, 100, { id: "sp_v1" }) },
        { op: "addMarker", marker: sponsorTodo },
      ],
      timelineEdits: [
        { label: "Placed sponsor segue at 1:40", range: { start: 100, end: 108 }, check: "Check sponsor segue placement around 1:40", reason: "Moved segue to the natural break." },
        { label: "Mark sponsor integration spot", range: { start: 108, end: 108 }, reason: "No sponsor ad clip in Media yet." },
      ],
    };

    const versions: Record<string, typeof raw> = { v0: raw, v1, v2, v3 };
    const tree = [
      { version: "v0", parent: null },
      { version: "v1", parent: "v0" },
      { version: "v2", parent: "v1" },
      { version: "v3", parent: "v2" },
    ];
    const edits = threadTimeline(thread([pauseCut, sponsorCuts, moveSponsor]), v3, tree, v => versions[v], fps);

    // Flagged items stay their own distinct rows: the moved sponsor segue edit and the to-do marker.
    const flagged = edits.filter(e => e.check);
    expect(flagged).toHaveLength(2);
    expect(flagged[0]).toMatchObject({
      changeId: "chg_move", spot: 0, label: "Placed sponsor segue at 1:40", kind: "move",
      range: { start: 100, end: 108 }, check: "Check sponsor segue placement around 1:40",
    });
    expect(flagged[0]!.beforeCut).toBeUndefined();
    expect(flagged[1]).toMatchObject({
      changeId: "chg_move", spot: 1, label: "Mark sponsor integration spot",
      marker: true, at: 108, todo: sponsorTodo.text, check: sponsorTodo.text,
    });

    // Earlier cuts keep their true lengths (18 s, 130 s, 44 s) — never inflated across the 400 s kept middle section.
    const brainstorm = edits.find(e => e.changeId === "chg_brainstorm" && e.spot === 0)!;
    expect(brainstorm.check).toBeUndefined();
    expect(brainstorm.beforeCut!.removed.end - brainstorm.beforeCut!.removed.start).toBeCloseTo(130, 1);

    const pause = edits.find(e => e.changeId === "chg_pause" && e.spot === 0)!;
    expect(pause.check).toBeUndefined();
    expect(pause.beforeCut!.removed.end - pause.beforeCut!.removed.start).toBeCloseTo(18, 1);

    const chatter = edits.find(e => e.changeId === "chg_brainstorm" && e.spot === 1)!;
    expect(chatter.at).toBeCloseTo(108, 1);
    expect(chatter.beforeCut!.removed.end - chatter.beforeCut!.removed.start).toBeCloseTo(44, 1);

    // No phantom cuts were created by the move.
    expect(edits.filter(e => e.changeId === "chg_move")).toHaveLength(2);
  });

  it("keeps a to-do marker separate from an existing cut at the same timestamp even when the same save also cuts footage elsewhere", () => {
    const fps = 30;
    const v0 = { ...timelineFromKeepRanges("p", "cam", [{ start: 0, end: 100 }]), version: "v0" };
    const v1 = { ...timelineFromKeepRanges("p", "cam", [{ start: 0, end: 20 }, { start: 25, end: 100 }]), version: "v1", parent: "v0" };
    const cut1 = {
      ...change, id: "chg_cut1", fromVersion: "v0", toVersion: "v1", createdAt: "2026-01-01T00:00:01Z",
      ops: [{ op: "rippleDelete", start: 20, end: 25 }],
      ranges: [{ start: 20, end: 20 }],
      cutReasons: [{ start: 20, end: 25, kind: "pause" as const, summary: "Shortened pause" }],
    };
    const todo = { id: "mk_ad", time: 20, kind: "todo" as const, text: "Drop sponsor clip here.", resolved: false };
    // Cuts 3 s later in the video (50..53 -> 55..58 source) AND adds a to-do marker right at the 20 s join.
    const v2 = {
      ...timelineFromKeepRanges("p", "cam", [{ start: 0, end: 20 }, { start: 25, end: 55 }, { start: 58, end: 100 }]),
      version: "v2", parent: "v1",
      markers: [todo],
    };
    const mixed = {
      ...change, id: "chg_mixed", fromVersion: "v1", toVersion: "v2", createdAt: "2026-01-01T00:00:02Z",
      ops: [
        { op: "rippleDelete", start: 50, end: 53 },
        { op: "addMarker", marker: todo },
      ],
      timelineEdits: [
        { label: "Cut late stumble", range: { start: 50, end: 50 } },
        { label: "Mark sponsor spot", range: { start: 20, end: 20 } },
      ],
    };
    const versions: Record<string, typeof v0> = { v0, v1, v2 };
    const tree = [{ version: "v0", parent: null }, { version: "v1", parent: "v0" }, { version: "v2", parent: "v1" }];
    const edits = threadTimeline(thread([cut1, mixed]), v2, tree, v => versions[v], fps);

    const markerRow = edits.find(e => e.changeId === "chg_mixed" && e.spot === 1);
    expect(markerRow).toMatchObject({ label: "Mark sponsor spot", marker: true, at: 20, check: todo.text });
    const earlierCut = edits.find(e => e.changeId === "chg_cut1" && e.spot === 0);
    expect(earlierCut?.check).toBeUndefined();
  });
});

it("names a cut saved without a summary by what came out, not by why it was made", () => {
  const pass = Change.parse({ ...change, ops: [{ op: "rippleDelete", start: 30, end: 31 }, { op: "rippleDelete", start: 10, end: 10.6 }],
    ranges: [{ start: 10, end: 10 }, { start: 29.4, end: 29.4 }], cutReasons: [
      { start: 10, end: 10.6, reason: "Kept a short beat between parts of the same thought.", kind: "pause" },
      { start: 30, end: 31, reason: "Kept the completed line.", summary: "Cut the false start ‘so the’", kind: "retake" }] });
  expect(namedTimelineEdits(pass)?.map(e => [e.label, e.reason])).toEqual([
    ["Shortened a pause", "Kept a short beat between parts of the same thought."],
    ["Cut the false start ‘so the’", "Kept the completed line."]]);
});

it("collapses an existing multi-spot whole-video SFX removal sweep into one Audio edit row", () => {
  const sfxTrack = {
    ...makeTrack("audio", "SFX", "a_sfx"),
    clips: [
      makeMediaClip("sfx_pf", 0, 0.24, 1, { id: "sfx_1" }),
      makeMediaClip("sfx_ms", 0, 0.28, 4.2, { id: "sfx_2" }),
      makeMediaClip("sfx_pf", 0, 0.24, 18.5, { id: "sfx_3" }),
      makeMediaClip("sfx_wipe", 0, 0.4, 25, { id: "sfx_wipe" }),
    ],
  };
  const v1 = { ...earlier, version: "v1", tracks: [...earlier.tracks, sfxTrack] };
  const v2 = { ...v1, version: "v2", tracks: v1.tracks.map(t => t.id === "a_sfx" ? { ...t, clips: t.clips.filter(c => c.id === "sfx_wipe") } : t) };
  const read = (version: string) => version === "v1" ? v1 : version === "v2" ? v2 : undefined;
  const media = [{ id: "sfx_pf", kind: "audio" as const }, { id: "sfx_ms", kind: "audio" as const }, { id: "sfx_wipe", kind: "audio" as const }];
  const sweep = {
    ...change,
    id: "chg_sfx_sweep",
    fromVersion: "v1",
    toVersion: "v2",
    description: "Removed all 3 paper-flip and marker-swipe sound effects, keeping only the wipe swoosh",
    ops: [{ op: "removeClip", clipId: "sfx_1" }, { op: "removeClip", clipId: "sfx_2" }, { op: "removeClip", clipId: "sfx_3" }],
    timelineEdits: [
      { label: "Removed paper-flip SFX on NSA card", range: { start: 1, end: 1.24 }, reason: "You asked to remove all sound effects except wipes." },
      { label: "Removed marker-swipe SFX on NSA card", range: { start: 4.2, end: 4.48 }, reason: "You asked to remove all sound effects except wipes." },
      { label: "Removed paper-flip SFX on Elon card", range: { start: 18.5, end: 18.74 }, reason: "You asked to remove all sound effects except wipes." },
    ],
  };
  const tree = [{ version: "v1", parent: null }, { version: "v2", parent: "v1" }];
  const projected = threadTimeline(thread([sweep]), v2, tree, read, 30, media, [sweep]);
  expect(projected).toHaveLength(1);
  expect(projected[0]).toMatchObject({
    changeId: "chg_sfx_sweep",
    spot: 0,
    label: "Removed all 3 paper-flip and marker-swipe sound effects, keeping only the wipe swoosh",
    kind: "audio",
    range: { start: 1, end: 18.74 },
    affected: sweep.timelineEdits.map(part => ({ ...part.range, kind: "audio" })),
  });
  // Client-side fallback without timeline read also collapses consistently.
  expect(threadEditList(thread([sweep]), media, [sweep])).toHaveLength(1);
});

it("reads full timeline saves once for the entire group of placed clips", () => {
  const clips = Array.from({ length: 40 }, (_, i) => makeMediaClip("cam", i, i + 1, i, { id: "clip" + i }));
  const versions = Array.from({ length: 11 }, (_, i) => ({
    ...head, version: "s" + i,
    tracks: [{ ...makeTrack("video", "Camera", "v1"), clips: clips.slice(i) }],
  }));
  const snapshots = versions.slice(1).map((after, i) => ({
    ...change, id: "change" + i, fromVersion: versions[i]!.version, toVersion: after.version,
  }));
  const read = vi.fn((version: string) => versions.find(v => v.version === version));
  const kept = filterSupersededEdits([{
    changeId: change.id, spot: 0, version: change.toVersion, previous: [], label: "Interview",
    range: { start: 0, end: 40 }, placedClips: clips.map(c => ({ id: c.id, mediaId: "cam" })),
  }], { changes: [change] }, () => true, [change, ...snapshots],
  (other, origin) => other.id !== origin.id && (origin === change || snapshots.indexOf(other) > snapshots.indexOf(origin)), read);
  expect(kept[0]?.placedClips?.map(c => c.id)).toEqual(clips.slice(10).map(c => c.id));
  expect(read).toHaveBeenCalledTimes(2 * snapshots.length);
});

it("splits a single named edit across disjoint changed ranges without covering the untouched gap", () => {
  const wide = Change.parse({
    ...change, id: "chg_wide", fromVersion: earlier.version, toVersion: head.version,
    ranges: [{ start: 2, end: 5 }, { start: 20, end: 24 }],
    timelineEdits: [{ label: "Smooth framing at two moments", kind: "reframe", range: { start: 1, end: 23 } }],
  });
  const [placed] = threadTimeline(thread([wide]), head, links, () => earlier, 30);
  expect(placed?.affected).toEqual([
    { start: 2, end: 5, kind: placed?.kind, split: true },
    { start: 20, end: 23, kind: placed?.kind, split: true },
  ]);
});
