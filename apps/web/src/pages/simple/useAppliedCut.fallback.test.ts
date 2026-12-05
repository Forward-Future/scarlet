// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { CUT_LEAD_SECONDS, CUT_TAIL_SECONDS } from "@scarlet/timeline";
import { fallbackAudition } from "./useAppliedCut";

// The cut sits at 100 s on the video as it runs now. Footage cut 30 s earlier in the video means a time on the
// version before this cut is 30 s later than the same footage now.
const toAfter = (time: number) => time - 30;

describe("After played from the video as it runs now", () => {
  it("plays round where the cut sits now", () => {
    expect(fallbackAudition(100, 600, undefined, toAfter)).toMatchObject({ start: 100 - CUT_LEAD_SECONDS, end: 100 + CUT_TAIL_SECONDS });
  });

  it("goes Back to After at the other cut's join on the video as it runs now, not at its time on the version before", () => {
    // Before played another cut's footage, ending at 132 on the version before: its join is at 102 now.
    const listen = fallbackAudition(100, 600, { at: 132 }, toAfter)!;
    expect(listen.from).toBe(102);
    expect(listen.through).toBeUndefined();
    expect(listen.end).toBeGreaterThan(102);
  });

  it("still stops once after a join that lies past where the listen would end", () => {
    const listen = fallbackAudition(100, 600, { at: 190 }, toAfter)!;
    expect(listen.from).toBe(160);
    expect(listen.end).toBe(160 + CUT_TAIL_SECONDS);
  });

  it("plays on from a point picked on the timeline, which is already on the video as it runs now", () => {
    expect(fallbackAudition(100, 600, { at: 98, picked: true }, toAfter)).toMatchObject({ from: 98, through: true });
  });

  it("starts at the top of the listen when the join can't be found on the video as it runs now", () => {
    expect(fallbackAudition(100, 600, { at: 132 }, () => undefined)?.from).toBeUndefined();
  });
});
