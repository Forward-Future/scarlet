import { expect, it } from "vitest";
import { compactReviewHit, compactReviewLayout, editAtTime } from "./compactReviewLayout";
import type { ReviewBarMark } from "./reviewBarMarks";

const cut = (start: number): ReviewBarMark => ({ kind: "cut", start, label: "Cut" });
const edit = (start: number, end: number): ReviewBarMark => ({ kind: "edit", start, end, label: "Punch in" });
const asset = (start: number, end: number): ReviewBarMark => ({ kind: "asset", start, end, label: "B-roll" });

it("keeps cuts at their joins and both ends of each span inside the picture", () => {
  const start = cut(0), end = cut(10), middle = edit(3, 7);
  const layout = compactReviewLayout([start, middle, end], 100, 10);
  expect(layout.edits).toEqual([{ x: 1, width: 0, mark: start }, { x: 30, width: 40, mark: middle },
    { x: 99, width: 0, mark: end }]);
  expect(compactReviewHit(layout, 0).target).toBe(start);
  expect(compactReviewHit(layout, 10).target).toBe(end);
});

it("keeps a short final B-roll mark inside the picture without stretching its hover range", () => {
  const last = asset(9.95, 10);
  const layout = compactReviewLayout([last], 100, 10);
  expect(layout.blocks).toEqual([{ x: 98, width: 2 }]);
  expect(compactReviewHit(layout, 9.9).asset).toBeUndefined();
  expect(compactReviewHit(layout, 9.95).asset).toBe(last);
});

it("keeps the closest individual cut actionable among close ticks, including for touch", () => {
  const first = cut(10), second = cut(11);
  const layout = compactReviewLayout([second, first], 1000, 100);
  expect(compactReviewHit(layout, 10.4)).toMatchObject({ count: 2, isCutsOnly: true, target: first });
  expect(compactReviewHit(layout, 10.6).target).toBe(second);
  expect(compactReviewHit(layout, 11.8).target).toBeUndefined();
  expect(compactReviewHit(layout, 11.8, "edit", 9).target).toBe(second);
});

it("opens any part of a red span and gives the join priority over the span", () => {
  const long = edit(20, 90), join = cut(20), roll = asset(19, 40);
  const layout = compactReviewLayout([long, join, roll], 1000, 100);
  expect(compactReviewHit(layout, 20)).toMatchObject({ count: 2, isCutsOnly: false, target: join, asset: roll });
  for (const row of ["asset", "scrub"] as const) {
    expect(compactReviewHit(layout, 20, row)).toMatchObject({ count: 2, edit: join, asset: roll, target: undefined });
  }
  expect(compactReviewHit(layout, 30)).toMatchObject({ count: 1, asset: roll, target: long });
});

it("bridges gaps under three pixels visually while preserving real clip boundaries and nested assets", () => {
  const base = asset(1, 4), inset = asset(2, 3), next = asset(4.2, 6);
  const layout = compactReviewLayout([base, inset, next, asset(6.3, 7)], 100, 10);
  expect(layout.blocks).toEqual([{ x: 10, width: 50 }, { x: 63, width: 7 }]);
  expect(compactReviewHit(layout, 2.5).asset).toBe(inset);
  expect(compactReviewHit(layout, 3).asset).toBe(base);
  expect(compactReviewHit(layout, 4.1).asset).toBeUndefined();
  expect(compactReviewHit(layout, 4.2).asset).toBe(next);
});

it("lets Enter find the closest join within half a frame, then the smallest edit under the playhead", () => {
  const long = edit(0, 20), short = edit(4, 6), join = cut(5);
  const marks = [asset(0, 30), long, short, join, cut(5.01)];
  expect(editAtTime(marks, 5.002, .5 / 30)).toBe(join);
  expect(editAtTime(marks, 5.1, .5 / 30)).toBe(short);
  expect(editAtTime(marks, 10, .5 / 30)).toBe(long);
  expect(editAtTime(marks, 25, .5 / 30)).toBeUndefined();
});

it("waits for both a usable duration and a measured track", () => {
  for (const [width, duration] of [[0, 10], [100, 0]] as const) {
    const layout = compactReviewLayout([cut(0), asset(0, 5)], width, duration);
    expect(layout).toMatchObject({ edits: [], blocks: [] });
    expect(compactReviewHit(layout, 0).count).toBe(0);
  }
});

it("previews the nearest red edge, leaving the graphics line free to seek", () => {
  const insert = { ...edit(600, 601), open: () => {} };
  const roll = asset(600, 601);
  const layout = compactReviewLayout([insert, roll, edit(636, 639)], 600, 1800);
  expect(compactReviewHit(layout, 599)).toMatchObject({ target: insert, pin: 600, asset: roll });
  expect(compactReviewHit(layout, 618, "asset")).toMatchObject({ target: undefined, pin: undefined, asset: undefined });
});

it("groups crowded cut ticks without collapsing a whole run and merges overlapping painted spans", () => {
  const crowded = [10, 10.4, 10.9, 11.4, 12, 12.6, 20].map(cut);
  const overlapping = [edit(40, 52), edit(50, 60), edit(60.1, 65), edit(70, 75)];
  const layout = compactReviewLayout([...crowded, ...overlapping], 1000, 100);
  expect(layout.edits).toHaveLength(11);
  expect(layout.painted.filter(p => p.kind === "cut")).toEqual([
    { kind: "cut", x: 107, width: 0, count: 4 },
    { kind: "cut", x: 123, width: 0, count: 2 },
    { kind: "cut", x: 200, width: 0, count: 1 },
  ]);
  expect(layout.painted.filter(p => p.kind === "edit")).toEqual([
    { kind: "edit", x: 400, width: 250, count: 3 },
    { kind: "edit", x: 700, width: 50, count: 1 },
  ]);
  // Hit-testing still targets the closest individual cut inside a grouped mark.
  expect(compactReviewHit(layout, 10.4).target).toBe(crowded[1]);
  // An edit ending right on a cut tick omits its duplicate edge tick.
  const touching = compactReviewLayout([edit(10, 20), cut(20.2)], 1000, 100);
  expect(touching.painted.find(p => p.kind === "edit")).toMatchObject({ hideEnd: true });
});
