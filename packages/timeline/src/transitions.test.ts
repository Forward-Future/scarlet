import { describe, expect, it } from "vitest";
import { emptyTimeline, makeMediaClip } from "./builders.js";
import { clipEnd, sourceAt } from "./time.js";
import { LEAD_IN, planTransitions, RUN_ON } from "./transitions.js";
import type { MediaClip, Timeline, Transition } from "./timelineSchema.js";

const FPS = 30;
const media = new Map([["red", { kind: "video", duration: 30 }], ["blue", { kind: "video", duration: 30 }]]);
const dissolve: Transition = { type: "dissolve", duration: 0.5, direction: "left" };

/** `outgoing` from 0 s, then `incoming` dissolving in where it ends. */
function join(outgoing: Partial<MediaClip>, incoming: Partial<MediaClip>): Timeline {
  const tl = emptyTimeline("prj_test");
  const out = makeMediaClip("red", 10, 14, 0, { id: "out", ...outgoing });
  tl.tracks[0]!.clips = [out, makeMediaClip("blue", 10, 20, clipEnd(out), { id: "in", transitionIn: dissolve, ...incoming })];
  return tl;
}
const plan = (tl: Timeline) => {
  const planned = planTransitions(tl, media, FPS);
  const clips = planned.timeline.tracks[0]!.clips as MediaClip[];
  return { ...planned, leadIn: clips.find(c => c.id === "in" + LEAD_IN), runOn: clips.find(c => c.id === "out" + RUN_ON) };
};
/** The footage a clip shows at each of a few moments from `from` to `to`. */
const shows = (clip: MediaClip, from: number, to: number) => [0, 0.25, 0.5, 0.75, 1].map(p => sourceAt(clip, from + (to - from) * p));
const closeTo = (got: number[], want: number[]) => got.forEach((value, i) => expect(value).toBeCloseTo(want[i]!, 6));

describe("the picture-only layers a transition adds", () => {
  it("leads a clip in with the footage before its first frame and runs the last one on with the footage after its last", () => {
    const { leadIn, runOn } = plan(join({}, {}));
    expect([leadIn!.timelineIn, leadIn!.sourceIn, leadIn!.sourceOut]).toEqual([3.75, 9.75, 10]);
    expect([runOn!.timelineIn, runOn!.sourceIn, runOn!.sourceOut]).toEqual([4, 14, 14.25]);
    // A clip at one speed gets no speed keys on its layers: they are the layers they always were.
    expect(["speedKeyframes" in leadIn!, "speedKeyframes" in runOn!]).toEqual([false, false]);
  });

  it("leads a clip played backward in with the footage that plays before its first frame: what follows it in the recording", () => {
    // Plays 20 s down to 10 s of the recording, so the quarter second before it is 20.25 s down to 20 s.
    const tl = join({}, { reverse: true });
    const { leadIn } = plan(tl);
    expect([leadIn!.timelineIn, leadIn!.sourceIn, leadIn!.sourceOut, leadIn!.reverse]).toEqual([3.75, 20, 20.25, true]);
    // The layer and the clip are one continuous backward move across the join.
    expect(sourceAt(leadIn!, 4)).toBeCloseTo(sourceAt(tl.tracks[0]!.clips[1] as MediaClip, 4), 9);
  });

  it("runs a clip played backward on with the footage that plays after its last frame: what precedes it in the recording", () => {
    // Plays 14 s down to 10 s, so it runs on from 10 s down to 9.75 s.
    const { runOn } = plan(join({ reverse: true }, {}));
    expect([runOn!.timelineIn, runOn!.sourceIn, runOn!.sourceOut, runOn!.reverse]).toEqual([4, 9.75, 10, true]);
  });

  it("uses the footage a backward clip has on the side it plays towards, and stays a cut with none", () => {
    // Backward from the recording's very end: nothing plays before its first frame, however much precedes `sourceIn`.
    const atEnd = plan(join({}, { sourceIn: 20, sourceOut: 30, reverse: true }));
    expect(atEnd.leadIn).toBeUndefined();
    expect(atEnd.joins[0]).toMatchObject({ start: 4, end: 4.25 });
    // Backward down to the recording's very start: nothing to run on with, however much follows `sourceOut`.
    const atStart = plan(join({ sourceIn: 0, sourceOut: 4, reverse: true }, {}));
    expect(atStart.runOn).toBeUndefined();
    expect(atStart.joins[0]).toMatchObject({ start: 3.75, end: 4 });
  });

  it("keeps a freeze frame on its frame in the layer it adds", () => {
    // Holds the frame at 10 s for 4 s: the run-on holds that same frame, not the one at 14 s.
    const frozenOut = plan(join({ freezeFrame: true }, {}));
    expect([frozenOut.runOn!.timelineIn, frozenOut.runOn!.sourceIn, clipEnd(frozenOut.runOn!), frozenOut.runOn!.freezeFrame]).toEqual([4, 10, 4.25, true]);
    const frozenIn = plan(join({}, { freezeFrame: true }));
    expect([frozenIn.leadIn!.timelineIn, frozenIn.leadIn!.sourceIn, clipEnd(frozenIn.leadIn!), frozenIn.leadIn!.freezeFrame]).toEqual([3.75, 10, 4, true]);
  });

  it("gives a freeze frame its full transition whatever footage is left around its frame", () => {
    // The recording's first frame held coming in, its last going out: a held frame needs no footage beside it.
    const { joins, leadIn, runOn } = plan(join({ sourceIn: 29.9, sourceOut: 33.9, freezeFrame: true }, { sourceIn: 0, sourceOut: 10, freezeFrame: true }));
    expect(joins[0]).toMatchObject({ start: 3.75, end: 4.25 });
    expect(joins[0]!.note).toBeUndefined();
    expect([leadIn!.sourceIn, runOn!.sourceIn]).toEqual([0, 29.9]);
  });

  it("carries a ramped clip's own speeds into its layers", () => {
    // 2× easing down to 1× over its first second: the lead-in plays at 2×, as the clip does at its start.
    const rampIn = { speedKeyframes: [{ time: 0, speed: 2, ease: "linear" as const }, { time: 1, speed: 1, ease: "linear" as const }] };
    const incoming = join({}, rampIn);
    const lead = plan(incoming).leadIn!;
    expect([lead.timelineIn, clipEnd(lead)].map(t => Math.round(t * 1e6) / 1e6)).toEqual([3.75, 4]);
    expect(lead.sourceIn).toBeCloseTo(9.5, 6);
    expect(lead.sourceOut).toBeCloseTo(10, 6);
    closeTo(shows(lead, 3.75, 4), shows(incoming.tracks[0]!.clips[1] as MediaClip, 3.75, 4));

    // 1× rising to 3× over its 2 s (4 s of footage): the run-on carries on at 3×.
    const rampOut = { speedKeyframes: [{ time: 0, speed: 1, ease: "linear" as const }, { time: 2, speed: 3, ease: "linear" as const }] };
    const outgoing = join(rampOut, {});
    const out = outgoing.tracks[0]!.clips[0] as MediaClip;
    expect(clipEnd(out)).toBeCloseTo(2, 9);
    const run = plan(outgoing).runOn!;
    expect([run.timelineIn, clipEnd(run)].map(t => Math.round(t * 1e6) / 1e6)).toEqual([2, 2.25]);
    expect(run.sourceIn).toBeCloseTo(14, 6);
    expect(run.sourceOut).toBeCloseTo(14.75, 6);
    closeTo(shows(run, 2, 2.25), shows(out, 2, 2.25));
  });

  it("counts a ramped clip's spare footage along its own speeds", () => {
    // 0.3 s of footage before it, played at 2×: 0.15 s of lead-in, not the 0.3 s a flat speed of 1 would count.
    const rampIn = { sourceIn: 0.3, sourceOut: 10.3, speedKeyframes: [{ time: 0, speed: 2, ease: "linear" as const }, { time: 1, speed: 1, ease: "linear" as const }] };
    const { joins, leadIn } = plan(join({}, rampIn));
    expect(joins[0]!.start).toBeCloseTo(3.85, 6);
    expect(leadIn!.sourceIn).toBeCloseTo(0, 6);
  });
});
