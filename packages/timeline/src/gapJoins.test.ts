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
