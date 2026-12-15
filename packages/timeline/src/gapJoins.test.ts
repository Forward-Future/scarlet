import { describe, expect, it } from "vitest";
import { applyOps, clipEnd, emptyTimeline, gapsOnCuts, type Timeline, type TimelineOp } from "./index.js";

const FPS = 30_000 / 1001, cut = 9418 / FPS;
const media = (id: string, timelineIn: number, sourceIn: number, length: number, extra = {}) =>
  ({ id, kind: "media", mediaId: "camera", volume: 0, timelineIn, sourceIn, sourceOut: sourceIn + length, ...extra });

/** 5:14 of an edit (2026-12-15): the end of one take and the start of the next, picture and sound. */
function edit(next = 924.989): Timeline {
  return applyOps(emptyTimeline("p"), [
    { op: "addClip", trackId: "v1", clip: media("before", 290, 884.139, cut - 290) },
    { op: "addClip", trackId: "v1", clip: media("after", cut, next, 40) },
    { op: "addClip", trackId: "a1", clip: media("before_a", 290, 884.139, cut - 290, { volume: 1 }) },
    { op: "addClip", trackId: "a1", clip: media("after_a", cut, next, 40, { volume: 1 }) },
  ] as never);
}
/** The sponsor's segue laid in a gap asked for at `at`. */
const segue = (at: number): TimelineOp[] => [
  { op: "rippleInsertGap", at, duration: 8.2416 },
  { op: "addClip", trackId: "v1", clip: media("segue_1", at, 2446.41, 4.4711) },
  { op: "addClip", trackId: "v1", clip: media("segue_2", at + 4.4711, 2454.22, 3.7705) },
  { op: "addClip", trackId: "a1", clip: media("segue_a", at - 0.0333, 2446.17, 8.2749, { volume: 1, audioFadeIn: 0.067 }) },
  { op: "updateClip", clipId: "after", patch: { label: "Next take" } },
] as never;
const lengths = (tl: Timeline) => tl.tracks.flatMap(t => t.clips.map(c => clipEnd(c) - c.timelineIn));

describe("gapsOnCuts", () => {
  it("opens a gap asked for 3 ms past a cut on the cut, with what the save lays in it", () => {
    const heard: number[][] = [], ops = gapsOnCuts(segue(314.25), edit(), FPS, (asked, at) => heard.push([asked, at]));
    expect(heard).toEqual([[314.25, cut]]);
    // As asked, 3 ms of the next take came before the segue on each track.
    expect(lengths(applyOps(edit(), segue(314.25))).filter(l => l < 0.02)).toHaveLength(2);
    const saved = applyOps(edit(), ops);
    expect(lengths(saved).filter(l => l < 0.02)).toEqual([]);
    const picture = saved.tracks.find(t => t.id === "v1")!.clips;
    expect(picture.map(c => c.id)).toEqual(["before", "segue_1", "segue_2", "after"]);
    for (let i = 1; i < picture.length; i++) expect(picture[i]!.timelineIn).toBeCloseTo(clipEnd(picture[i - 1]!), 3);
    // The sound keeps its frame ahead of the picture.
    expect(saved.tracks.find(t => t.id === "a1")!.clips.find(c => c.id === "segue_a")!.timelineIn).toBeCloseTo(cut - 0.0333, 6);
  });

  it("does the same for one asked for before the cut, and for a clip brought forward into the gap", () => {
    const asked = [{ op: "rippleInsertGap", at: cut - 0.02, duration: 1.2 },
      { op: "updateClip", clipId: "after", patch: { timelineIn: cut - 0.02, sourceIn: 923.789 } }] as TimelineOp[];
    const saved = applyOps(edit(), gapsOnCuts(asked, edit(), FPS)), picture = saved.tracks.find(t => t.id === "v1")!.clips;
    expect(picture.map(c => c.id)).toEqual(["before", "after"]);
    expect(picture[1]!.timelineIn).toBeCloseTo(cut, 6);
    expect(clipEnd(picture[1]!)).toBeCloseTo(cut + 41.2, 3);
  });

  it("reads each gap on the edit the ops before it leave", () => {
    const ops = gapsOnCuts([{ op: "rippleDelete", start: 295, end: 300 }, ...segue(314.25 - 5)], edit(), FPS);
    expect((ops[1] as { at: number }).at).toBeCloseTo(cut - 5, 6);
  });

  it("moves what goes in each gap when a save opens them all, or takes the old place out, before it lays anything", () => {
    const next = cut + 40, base = applyOps(edit(), [{ op: "addClip", trackId: "v1", clip: media("last", next, 1200, 30) }, { op: "addClip", trackId: "a1", clip: media("last_a", next, 1200, 30, { volume: 1 }) }] as never);
    const line = (id: string, at: number, from: number, length: number) => [
      { op: "addClip", trackId: "v1", clip: media(id, at, from, length) }, { op: "addClip", trackId: "a1", clip: media(`${id}_a`, at, from, length, { volume: 1 }) }];
    const open = (at: number, duration: number) => ({ op: "rippleInsertGap", at, duration });
    const first = cut + .05, second = next + 8 + .05;
    const saves: Record<string, [unknown[], string[]]> = {
      "two gaps, then their lines": [[open(first, 8), open(second, 5), ...line("one", first, 10, 8), ...line("two", second, 50, 5)], ["before", "one", "after", "two", "last"]],
      "the later gap first": [[open(second - 8, 5), open(first, 8), ...line("one", first, 10, 8), ...line("two", second, 50, 5)], ["before", "one", "after", "two", "last"]],
      "one gap at the end of another": [[open(first, 8), open(first + 8, 5), ...line("one", first, 10, 8), ...line("two", first + 8, 50, 5)], ["before", "one", "two", "after", "last"]],
      "a gap, the old place out, then the line": [[open(first, 8), { op: "rippleDelete", start: next + 8 + 10, end: next + 8 + 18 }, ...line("one", first, 1210, 8)], ["before", "one", "after", "last", "last"]],
      "a gap, an earlier place out, then the line": [[open(first, 8), { op: "rippleDelete", start: 295, end: 303 }, ...line("one", first - 8, 889.139, 8)], ["before", "before", "one", "after", "last"]],
    };
    for (const [what, [ops, order]] of Object.entries(saves)) {
      const heard: number[][] = [], saved = applyOps(base, gapsOnCuts(ops as TimelineOp[], base, FPS, (asked, at) => heard.push([asked, at])));
      for (const track of saved.tracks) {
        const clips = track.clips;
        expect(clips.map(c => c.id.replace(/_a$/, "").replace(/^(before|last)_.*$/, "$1")), what).toHaveLength(order.length);
        for (let i = 1; i < clips.length; i++) expect(clips[i]!.timelineIn, `${what}: ${clips[i]!.id} on ${track.id}`).toBeCloseTo(clipEnd(clips[i - 1]!), 6);
        expect(clips.every(c => clipEnd(c) - c.timelineIn > .5), what).toBe(true);
      }
      expect(heard.length, what).toBeGreaterThan(0);
    }
    // A ripple of the sound alone leaves the gap at two places: the save goes as it was asked.
    const partly = [open(first, 8), { op: "rippleDelete", start: 295, end: 296, trackIds: ["a1"] }, ...line("one", first, 10, 8)] as TimelineOp[];
    expect(gapsOnCuts(partly, base, FPS)).toBe(partly);
  });

  it("leaves a gap on a cut, one further off, one on some tracks only, and one a few frames from a split the take plays on across", () => {
    for (const ops of [segue(cut), segue(cut + 0.0004), segue(cut + 0.2), [{ ...segue(314.25)[0], trackIds: ["a1"] }] as TimelineOp[]]) {
      expect(gapsOnCuts(ops, edit(), FPS)).toBe(ops);
    }
    const split = edit(884.139 + cut - 290), ops = segue(cut + 0.08);
    expect(gapsOnCuts(ops, split, FPS)).toBe(ops);
    expect(gapsOnCuts(segue(314.25), split, FPS)).not.toEqual(segue(314.25));
  });

  it("leaves ops that can't be laid for the save to report", () => {
    const ops = [{ op: "removeClip", clipId: "none" }, ...segue(314.25)] as TimelineOp[];
    expect(gapsOnCuts(ops, edit(), FPS)).toBe(ops);
  });
});
