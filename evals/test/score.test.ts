import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Change } from "../../packages/timeline/src/index.ts";
import type { ReviewChangeExport } from "../src/engine.ts";
import { artifactsFromCase, evaluateCaseOrigin } from "../src/evaluate.ts";
import { scoreRun } from "../src/score.ts";
import { cut, lines, media } from "./fixtures.ts";

const MIC = "med_mic";
const change = (c: Partial<Change>) => ({ noteIds: [], ranges: [], renders: [], state: "ready", author: { type: "agent", name: "test" },
  description: "", projectId: "prj_test", ...c }) as Change;

it("scores a task's final applied polish and excludes a staged version from before it", async () => {
  const assembly = change({ id: "assembly", taskId: "task", intent: "requested", state: "approved", fromVersion: "empty", toVersion: "S" });
  const applied = change({ id: "dialogue", taskId: "task", intent: "requested", state: "approved", fromVersion: "S", toVersion: "A",
    cutReasons: [{ start: 1, end: 2, reason: "Retake" }] });
  const stale = change({ id: "staged", taskId: "task", intent: "suggestion", fromVersion: "A", toVersion: "R", ops: [{}] });
  const polish = change({ id: "polish", taskId: "task", intent: "requested", state: "approved", fromVersion: "A", toVersion: "P" });
  const unrelated = change({ id: "other", taskId: "another", intent: "requested", state: "approved", fromVersion: "P", toVersion: "X" });
  const pending = change({ id: "pending", taskId: "task", intent: "requested", state: "ready", fromVersion: "P", toVersion: "Q" });
  const changes = [assembly, applied, stale, polish, unrelated, pending];
  const task = { id: "task", projectId: "project", kind: "agent", state: "done", instruction: "", context: { version: "S" }, changeIds: changes.map(c => c.id) };
  const run = await artifactsFromCase({
    dir: "", evidence: new Map(), scans: () => undefined, origin: () => ({ task, events: [], changes }),
    file: { schema: 1, id: "case", suite: "capability", createdAt: "", projectId: "project", fps: 30, media: [media(MIC)],
      sourceVersion: "S", dialogueMedia: [MIC], request: { instruction: "", skillIds: [], skillNames: [] } },
    timeline: version => cut(version, MIC, [[0, 5]]),
  });
  expect(run.versions).toEqual({ source: "S", applied: "P", proposed: "P" });
  expect(run.parts!.map(c => c.id)).toEqual(["dialogue", "polish"]);
  expect(run.review).toBeUndefined();
});

const minute = (n: number) => new Date(Date.UTC(2026, 11, 15, 10, n)).toISOString();

/** A finished run graded from what its case stored: the version it was asked on, what it saved, and what each version plays, in the order they were saved. */
const graded = async (asked: string, changes: Change[], plays: Record<string, Array<[number, number]>>,
  { calls = [], dir = "", savedAt = {} }: { calls?: Array<Record<string, unknown>>; dir?: string; savedAt?: Record<string, string> } = {}) => (await evaluateCaseOrigin({
  dir, evidence: new Map([[MIC, lines(MIC, 10)]]), scans: () => undefined,
  origin: () => ({ task: { id: "task", projectId: "prj_test", kind: "agent", state: "done", instruction: "", context: { version: asked }, changeIds: changes.map(c => c.id) },
    events: calls.map(input => ({ type: "tool", text: "", data: { tool: "edit_flag", input } })), changes }),
  file: { schema: 1, id: "case", suite: "capability", createdAt: "", projectId: "prj_test", fps: 30, media: [media(MIC)],
    sourceVersion: asked, dialogueMedia: [MIC], request: { instruction: "", skillIds: [], skillNames: [] } },
  timeline: version => {
    if (!plays[version]) return undefined;
    // The camera alone: every cut here goes through the whole video.
    const { tracks: [, camera], ...video } = cut(version, MIC, plays[version]);
    return { ...video, tracks: [camera!], createdAt: savedAt[version] ?? minute(Object.keys(plays).indexOf(version)) };
  },
})).score;

describe("a pass on a video somebody else edits too", () => {
  const saved = (c: Partial<Change>) => change({ taskId: "task", intent: "requested", state: "approved", ...c });
  const why = (start: number, end: number) => [{ start, end, reason: "Earlier take." }];
  // The editor asked on A. Another request took out the first line (B) before this one's turn.
  const plays: Record<string, Array<[number, number]>> = { A: [[0, 20]], B: [[2, 20]], B1: [[2, 16], [18, 20]],
    onB: [[2, 4], [6, 20]], onB1: [[2, 4], [6, 16], [18, 20]] };

  it("is graded from the version it began on, not the one on screen when the editor asked", async () => {
    const one = await graded("A", [saved({ id: "one", fromVersion: "B", toVersion: "onB", cutReasons: why(2, 4) })], plays);
    expect(one).toMatchObject({ versions: { source: "B", applied: "onB" }, applied: { removal: { cuts: 1, seconds: 2 } } });
    // Its own ordinary cut came before its first dialogue cut, and is its own as well.
    const two = await graded("A", [saved({ id: "own", createdAt: "1", fromVersion: "B", toVersion: "B1" }),
      saved({ id: "one", createdAt: "2", fromVersion: "B1", toVersion: "onB1", cutReasons: why(2, 4) })], plays);
    expect(two).toMatchObject({ versions: { source: "B", applied: "onB1" }, applied: { removal: { seconds: 4 } } });
  });

  it("is graded from the version asked about when only its own cuts came before its first dialogue cut", async () => {
    const one = saved({ id: "one", createdAt: "2", fromVersion: "B1", toVersion: "onB1", cutReasons: why(2, 4) });
    const ordinary = await graded("B", [saved({ id: "own", createdAt: "1", fromVersion: "B", toVersion: "B1" }), one], plays);
    expect(ordinary.versions).toMatchObject({ source: "B", applied: "onB1" });
    // A cut it staged and then applied itself.
    const staged = await graded("B", [saved({ id: "staged", createdAt: "1", intent: "suggestion", fromVersion: "B", toVersion: "B1", appliedOnto: "B", appliedVersion: "B1", cutReasons: why(14, 16) }), one], plays);
    expect(staged.versions).toMatchObject({ source: "B", final: "onB1" });
  });

  it("keeps the part it saved after somebody else's cut, and answers only for its own", async () => {
    // It took out line 2, the editor took out line 8, and it went on to take out line 5.
    const score = await graded("A", [saved({ id: "one", createdAt: "1", fromVersion: "A", toVersion: "A1", cutReasons: why(4, 6) }),
      saved({ id: "two", createdAt: "2", fromVersion: "E", toVersion: "F", cutReasons: why(8, 10) })],
    { A: [[0, 20]], A1: [[0, 4], [6, 20]], E: [[0, 4], [6, 16], [18, 20]], F: [[0, 4], [6, 10], [12, 16], [18, 20]] });
    expect(score).toMatchObject({ versions: { source: "A", applied: "F" }, applied: { removal: { cuts: 2, seconds: 4 } } });
    expect(score.left.removed).toEqual({ [MIC]: [{ start: 4, end: 6 }, { start: 10, end: 12 }] });
  });

  // Each step takes a stretch of the recording out: a part the pass saves, a cut from its first part going in, staged
  // or waiting there for the editor to approve every edit, or somebody else's edit.
  type Step = [who: "part" | "staged" | "waited" | "theirs", start: number, end: number];
  const run = (steps: Step[]) => {
    const plays: Record<string, Array<[number, number]>> = { v0: [[0, 20]] }, changes: Change[] = [], savedAt: Record<string, string> = {};
    const less = (version: string, start: number, end: number) => plays[version]!
      .flatMap(([s, e]): Array<[number, number]> => [[s, Math.min(e, start)], [Math.max(s, end), e]]).filter(([s, e]) => e > s);
    const cutOn = (version: string, start: number, end: number) => {
      const at = plays[version]!.reduce((sum, [s, e]) => sum + Math.max(0, Math.min(e, start) - s), 0);
      return { fromVersion: version, cutReasons: why(at, at + end - start), ops: [{ op: "rippleDelete", start: at, end: at + end - start }] };
    };
    steps.forEach(([who, start, end], i) => {
      const from = `v${i}`, to = `v${i + 1}`;
      plays[to] = less(from, start, end);
      if (who === "part") changes.push(saved({ id: to, createdAt: minute(i + 1), ...cutOn(from, start, end), toVersion: to }));
      if (who === "part" || who === "theirs") return;
      // One that goes in before anything else keeps the version it was staged as, saved with that part.
      const toVersion = from === "v1" ? to : `${to}-staged`;
      changes.push(saved({ id: to, createdAt: minute(1), intent: who === "staged" ? "suggestion" : "requested", ...cutOn("v1", start, end), toVersion, appliedOnto: from, appliedVersion: to }));
      plays[toVersion] = less("v1", start, end);
      savedAt[toVersion] = minute(1);
    });
    return graded("v0", changes, plays, { savedAt });
  };

  it.each<[after: string, steps: Step[], own: Array<[number, number]>]>([
    ["a staged cut that went in afterwards", [["part", 4, 6], ["theirs", 16, 18], ["staged", 10, 12]], [[4, 6], [10, 12]]],
    ["a part, with a staged cut of its own gone in before", [["part", 4, 6], ["staged", 10, 12], ["theirs", 16, 18], ["part", 12, 14]], [[4, 6], [10, 14]]],
    ["a staged cut and then a part", [["part", 4, 6], ["theirs", 16, 18], ["staged", 10, 12], ["part", 12, 14]], [[4, 6], [10, 14]]],
    ["a part, and a cut staged before it that went in last", [["part", 4, 6], ["theirs", 16, 18], ["part", 12, 14], ["theirs", 0, 2], ["staged", 10, 12]], [[4, 6], [10, 14]]],
    ["a part, and a cut saved before it that the editor approved last", [["part", 4, 6], ["theirs", 16, 18], ["part", 12, 14], ["theirs", 0, 2], ["waited", 10, 12]], [[4, 6], [10, 14]]],
  ])("is graded as if nobody else had edited, going on with %s", async (_, steps, own) => {
    const score = await run(steps), alone = await run(steps.filter(([who]) => who !== "theirs"));
    expect(score.left.removed).toEqual({ [MIC]: own.map(([start, end]) => ({ start, end })) });
    expect([score.left.removed, score.applied.removal]).toEqual([alone.left.removed, alone.applied.removal]);
  });
});

describe("an edit the pass asks the editor to check", () => {
  // The pass took out line 2, which the video needed.
  const check = "Is line 2 needed?", at = (start: number, end: number, version = "A") => ({ version, range: { start, end } });
  const flag = (location?: ReturnType<typeof at>, spot = 0) => ({ spot, check, taskId: "task", at: "2026-12-15T10:00:00.000Z", ...(location && { location }) });
  const line2 = { start: 4, end: 6, plays: "Line 2." };
  const outcome = async (saved: Partial<Change>, calls: Array<Record<string, unknown>> = [], moment = line2, later: Change[] = []) => {
    const dir = mkdtempSync(join(tmpdir(), "flagged-"));
    try {
      writeFileSync(join(dir, "moments.json"), JSON.stringify({ schema: 1, moments: [{ id: "line", mediaId: MIC, ...moment }] }));
      const score = await graded("S", [change({ id: "cuts", taskId: "task", intent: "requested", state: "approved", createdAt: minute(1), fromVersion: "S", toVersion: "A",
        cutReasons: [{ start: 4, end: 6, reason: "Earlier take." }], ops: [{ op: "rippleDelete", start: 4, end: 6 }], ...saved }), ...later],
      { S: [[0, 20]], A: [[0, 4], [6, 20]], B: [[0, 4], [6, 10], [12, 20]] }, { calls, dir });
      return [score.moments![0]!.outcome, score.headline.flaggedForYou];
    } finally { rmSync(dir, { recursive: true, force: true }); }
  };
  /** The same cut saved with the names the pass gave its edits. */
  const named = (edit: Partial<NonNullable<Change["timelineEdits"]>[number]>, over: Partial<Change> = {}): Partial<Change> =>
    ({ cutReasons: undefined, timelineEdits: [{ label: "Line 2", kind: "cut", range: { start: 4, end: 4 }, ...edit }], ...over });

  it("is a question for the editor however the pass asked it", async () => {
    expect(await outcome({})).toEqual(["wrong", 0]);
    const built: Partial<Change> = { cutReasons: undefined, ops: undefined, firstCut: true, leftOut: { version: "S", joins: [{ at: 4, removed: { start: 4, end: 6 } }] } };
    const asked: Record<string, unknown> = {
      "a range and its version": await outcome({ flags: [flag(at(3.5, 4.5))] }, [{ check, ...at(3.5, 4.5) }]),
      "a range on the version it last read": await outcome({ flags: [flag(at(3.5, 4.5))] }, [{ check, range: { start: 3.5, end: 4.5 } }]),
      "one moment": await outcome({ flags: [flag(at(4, 4))] }, [{ check, ...at(4, 4) }]),
      "the cut's change and place in it": await outcome({ flags: [flag()] }, [{ check, changeId: "cuts", spot: 0 }]),
      "the cut as it was made": await outcome({ cutReasons: [{ start: 4, end: 6, reason: "Earlier take.", check }] }),
      "Scarlet's own check of the finished video": await outcome({ flags: [flag(at(4, 4))] }),
      "an ordinary cut as it was made": await outcome(named({ check })),
      "an ordinary cut's place in its change": await outcome(named({}, { flags: [flag()] }), [{ check, changeId: "cuts", spot: 0 }]),
      "an ordinary cut named with what is round it": await outcome(named({ check, range: { start: 3, end: 5 } })),
      "an ordinary cut saved as a whole video": await outcome(named({ check }, { ops: undefined })),
      "a cut the pass named no edit for as it built the video": await outcome({ ...built, flags: [flag()] }, [{ check, changeId: "cuts", spot: 0 }]),
      "the same, after an edit it did name": await outcome({ ...named({ label: "Punch in", kind: "zoom", range: { start: 10, end: 12 } }), ...built, flags: [flag(undefined, 1)] }, [{ check, changeId: "cuts", spot: 1 }]),
      // Two doubts about the one cut are one cut to look at.
      "both": await outcome({ cutReasons: [{ start: 4, end: 6, reason: "Earlier take.", check }], flags: [flag(at(4, 4))] }, [{ check, ...at(4, 4) }]),
    };
    expect(asked).toEqual(Object.fromEntries(Object.keys(asked).map(way => [way, ["asked", 1]])));
  });

  it("asks about what each cut took out when one edit made several, and not about a line that stayed between them", async () => {
    const both = named({ label: "Tightened the lines", range: { start: 2, end: 9 }, check }, { toVersion: "B", ops: [{ op: "rippleDelete", start: 10, end: 12 }, { op: "rippleDelete", start: 4, end: 6 }] });
    expect(await outcome(both)).toEqual(["asked", 1]);
    expect(await outcome(both, [], { start: 10, end: 12, plays: "Line 5." })).toEqual(["asked", 1]);
    expect(await outcome(both, [], { start: 6, end: 10, plays: "Line 4." })).toEqual(["wrong", 1]);
  });

  it("doesn't ask about a line left in under it when the doubt is about its picture or music", async () => {
    // Line 4 should have gone too: line 5 says it again.
    const over = (kind: "reframe" | "audio" | "insert", edit: Partial<Change>, calls?: Array<Record<string, unknown>>, doubt?: string) =>
      outcome(named({ label: "Over it all", kind, range: { start: 0, end: 18 }, check: doubt }, edit), calls, { start: 8, end: 12, plays: "Line 5." });
    // It is one more thing to look at.
    expect(await over("audio", {}, [], "Too loud?")).toEqual(["wrong", 1]);
    expect(await over("reframe", {}, [], "Is the text big enough?")).toEqual(["wrong", 1]);
    // Scarlet warns about a crop by itself, over the whole shot. The pass asked nothing.
    const crop = { ...flag(at(0, 18)), check: "This crop shows too much. Check the edges." };
    expect(await over("reframe", { flags: [crop] })).toEqual(["wrong", 0]);
    expect(await over("insert", { flags: [crop] })).toEqual(["wrong", 0]);
    // Unless the pass named that passage of it.
    expect(await over("audio", { flags: [flag(at(6, 8))] }, [{ check, ...at(6, 8) }])).toEqual(["asked", 1]);
  });

  it("is one edit when the pass saves it again, with the doubt it has then", async () => {
    const music = { label: "Music", kind: "audio" as const, range: { start: 0, end: 18 } };
    const again = (doubt?: string) => [change({ id: "again", taskId: "task", intent: "requested", state: "approved", createdAt: minute(2), fromVersion: "A", toVersion: "B",
      timelineEdits: [{ ...music, check: doubt, replaces: { changeId: "cuts", spot: 0 } }] })];
    const first = named({ ...music, check: "Too loud?" });
    expect(await outcome(first, [], line2, again("Still loud?"))).toEqual(["wrong", 1]);
    expect(await outcome(first, [], line2, again())).toEqual(["wrong", 0]);
  });

  it("is no question once the pass took it back", async () => {
    expect(await outcome({}, [{ check, ...at(3.5, 4.5) }, { withdraw: true, changeId: "cuts", spot: 0 }])).toEqual(["wrong", 0]);
  });

  it("reads a doubt about an earlier request's edit from the call, since that edit isn't the pass's own", async () => {
    const call = { check, changeId: "earlier", spot: 3, ...at(3.5, 4.5, "S") };
    expect(await outcome({}, [call])).toEqual(["asked", 1]);
    expect(await outcome({}, [call, { withdraw: true, changeId: "earlier", spot: 3 }])).toEqual(["wrong", 0]);
  });
});

describe("a plan given as words", () => {
  it("takes each cut's kind and decision from the words it names", () => {
    // Line 2 is words 4 and 5 of the transcript. The agent asked to cut it, and Scarlet staged it instead.
    const S = cut("S", MIC, [[0, 20]]), R = cut("R", MIC, [[0, 4], [6, 20]]);
    const review = change({ id: "chg_r", intent: "suggestion", fromVersion: "S", toVersion: "R", cutReasons: [{ start: 4, end: 6, reason: "No quiet point at this edge." }] });
    const score = scoreRun({
      media: [media(MIC), media("med_screen")], timelines: { source: S, applied: S, proposed: R }, reviewChange: review,
      plan: { version: "S", cuts: [{ start: 0, end: 0, mediaId: MIC, fromWord: 4, toWord: 5, kind: "retake", decision: "cut" }] },
      evidence: new Map([[MIC, lines(MIC, 10)]]),
    });
    expect(score.review!.removal.byCategory).toMatchObject({ retake: { cuts: 1 } });
    expect(score.review!.heldByScarlet).toBe(1);
    expect(score.headline.heldByScarlet).toBe(1);
  });
});

describe("scoring a synthetic run", () => {
  // Ten spoken lines. The agent cuts line 2 outright and stages line 5 (a detector hit Scarlet added) for review.
  const S = cut("S", MIC, [[0, 20]]);
  const A = cut("A", MIC, [[0, 4], [6, 20]]);
  const R = cut("R", MIC, [[0, 4], [6, 10], [12, 20]]);
  const applied = change({ id: "chg_a", intent: "requested", state: "approved", fromVersion: "S", toVersion: "A", appliedVersion: "A",
    cutReasons: [{ start: 4, end: 6, reason: "Earlier take of line 2." }] });
  // Review reasons are on A's timeline: source 10–12 plays at 8–10.
  const review = change({ id: "chg_r", intent: "suggestion", fromVersion: "A", toVersion: "R",
    cutReasons: [{ start: 8, end: 10, reason: "Whisper only: possible filler left in the edit." }] });
  const exported: ReviewChangeExport = { id: "chg_r", state: "approved", fromVersion: "A", toVersion: "R", firstCut: false, cuts: [
    { index: 0, removed: { start: 8, end: 10 }, sources: [{ mediaId: MIC, start: 10, end: 12 }], reasons: [], decision: "approved",
      assessment: { verdict: "cut", reason: "Repeated line.", inspected: true } }] };
  const score = scoreRun({
    media: [media(MIC), media("med_screen")],
    timelines: { source: S, applied: A, proposed: R },
    appliedChange: applied, reviewChange: review, review: exported,
    plan: { version: "S", cuts: [{ start: 4, end: 6, kind: "retake", decision: "cut" }, { start: 14, end: 14.5, kind: "pause", decision: "keep" }] },
    evidence: new Map([[MIC, lines(MIC, 10)]]),
    reference: { label: "editor", timeline: R },
  });

  it("splits applied and review removals by category", () => {
    expect(score.applied.removal).toMatchObject({ cuts: 1, joins: 1, seconds: 2, byCategory: { retake: { cuts: 1, seconds: 2 } } });
    expect(score.review!.removal).toMatchObject({ cuts: 1, seconds: 2, byCategory: { filler: { cuts: 1, seconds: 2 } } });
    expect(score.review!.cuts[0]).toMatchObject({ auto: true, start: 10, end: 12 });
  });

  it("measures each tier's new joins in silence", () => {
    expect(score.applied.edgeList.map(e => [e.at, e.side])).toEqual([[4, "out"], [6, "in"]]);
    expect(score.review!.edgeList.map(e => [e.at, e.side])).toEqual([[10, "out"], [12, "in"]]);
    expect(score.applied.edges).toMatchObject({ total: 2, silence: 2, speech: 0 });
  });

  it("counts AI recommendations against editor decisions", () => {
    expect(score.review).toMatchObject({ items: 1, ai: { cut: 1, inspected: 1 }, editor: { approved: 1 }, aiVsEditor: { "cut→approved": 1 } });
  });

  it("counts the gaps and doubled words each version still plays", () => {
    // A second passes between every two lines. The applied cut joins line 1 to line 3 across one of them.
    expect(score.pacing.source.gaps).toMatchObject({ inside: 9, atJoins: 0 });
    expect(score.pacing.applied).toMatchObject({ joins: 1, medianJoinGapSeconds: 1, gaps: { inside: 7, atJoins: 1 }, repeats: { total: 0 } });
    expect(score.pacing.reference).toMatchObject({ joins: 2, gaps: { inside: 5, atJoins: 2 } });
    expect(score.pacing.appliedGaps).toHaveLength(8);
    expect(score.headline).toMatchObject({ gapsLeft: 8, looseJoins: 1, repeatsLeft: 0, heldByScarlet: 0 });
  });

  it("does not apply a decided proposal a second time", () => {
    const { applied: a, recommended, proposed } = score.reference!.operatingPoints;
    expect(proposed.cut!.words.f1).toBe(1);
    expect(recommended).toEqual(a);
    expect(a.cut!.words).toMatchObject({ tp: 2, fn: 2, recall: 0.5 });
    expect(score.headline).toMatchObject({ appliedCuts: 1, reviewCuts: 1, wordF1: 1, edgeF1At20ms: 1, requiredLinesMissing: 0 });
  });
});

describe("what a task left, with staged cuts still waiting", () => {
  // The pass applied line 2's cut (A), then its closing check took out line 7 (F). Cuts it staged on the source version,
  // before either, still wait for the editor: line 5 recommended cut, line 8 a question.
  const S = cut("S", MIC, [[0, 20]]);
  const A = cut("A", MIC, [[0, 4], [6, 20]]);
  const F = cut("F", MIC, [[0, 4], [6, 14], [16, 20]]);
  const editor = cut("E", MIC, [[0, 4], [6, 10], [12, 14], [16, 20]]);
  const applied = change({ id: "chg_a", intent: "requested", state: "approved", fromVersion: "S", toVersion: "A", appliedVersion: "A",
    cutReasons: [{ start: 4, end: 6, reason: "Earlier take of line 2." }] });
  const staged: ReviewChangeExport = { id: "chg_w", state: "ready", fromVersion: "S", toVersion: "W", firstCut: false, cuts: [
    { index: 0, removed: { start: 10, end: 12 }, sources: [{ mediaId: MIC, start: 10, end: 12 }], reasons: [], decision: "pending",
      assessment: { verdict: "cut", reason: "Earlier take of line 5.", inspected: true } },
    { index: 1, removed: { start: 16, end: 18 }, sources: [{ mediaId: MIC, start: 16, end: 18 }], reasons: [], decision: "pending",
      assessment: { verdict: "ask", reason: "Keep line 8?", inspected: true } }] };
  const score = scoreRun({
    media: [media(MIC)], timelines: { source: S, applied: A, proposed: A, final: F }, appliedChange: applied, waiting: [staged],
    evidence: new Map([[MIC, lines(MIC, 10)]]), reference: { label: "editor", timeline: editor },
  });

  it("measures the edit the task ended on, not the applied version", () => {
    expect(score.versions.final).toBe("F");
    expect(score.pacing.final!.gaps).not.toEqual(score.pacing.applied.gaps);
    expect(score.headline.gapsLeft).toBe(score.pacing.final!.gaps.inside + score.pacing.final!.gaps.atJoins);
    expect(score.headline.deadAirSeconds).toBe(score.pacing.final!.gaps.excessSeconds);
  });

  it("counts staged cuts from an earlier version in what the editor gets", () => {
    expect(score.playable.automatic).toMatchObject({ seconds: 16, edges: { total: 4 } });
    expect(score.playable.recommended).toMatchObject({ seconds: 14, edges: { total: 6 } });
    expect(score.headline).toMatchObject({ stagedWaiting: 2, needsYourCall: 1 });
    // Accepting the picks takes line 5 out of the edit the task left: exactly the editor's cut.
    expect(score.reference!.operatingPoints.recommended.cut!.words.f1).toBe(1);
    expect(score.reference!.operatingPoints.proposed.cut!.words.precision).toBeLessThan(1);
    expect(score.pacing.recommended!.joins).toBe(score.pacing.final!.joins + 1);
  });
  it("excludes keep, ask and skipped cuts even when their proposed edges clip speech", () => {
    const suggestion = { ...staged, cuts: staged.cuts.map(c => ({ ...c, assessment: { ...c.assessment!, verdict: "keep" as const }, sources: [{ mediaId: MIC, start: 2.8, end: 4.8 }] })) };
    const scored = scoreRun({ media: [media(MIC)], timelines: { source: S, applied: A, proposed: editor },
      waiting: [suggestion, { ...staged, cuts: staged.cuts.map(c => ({ ...c, decision: "skipped" as const })) }], evidence: new Map([[MIC, lines(MIC, 10)]]) });
    expect(scored.playable.recommended).toEqual(scored.playable.automatic);
    expect(scored.headline.clippedWordsOnSound).toBe(0);
  });
  it("counts program time once for simultaneous dialogue tracks", () => {
    const multi = { ...S, tracks: [...S.tracks, { ...S.tracks[1]!, id: "second", clips: cut("x", "other", [[0, 20]]).tracks[1]!.clips }] };
    const scored = scoreRun({ media: [media(MIC), media("other")], timelines: { source: multi, applied: multi, proposed: multi }, evidence: new Map() });
    expect(Object.keys(scored.playable.automatic.kept)).toHaveLength(2);
    expect(scored.playable.automatic.seconds).toBe(20);
  });
});
