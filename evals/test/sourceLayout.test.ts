import { expect, it } from "vitest";
import { planSourceLayout } from "../src/sourceLayout.ts";

const panel = { x: 20, y: 10, width: 200, height: 310, gap: 10 };
const sizes = new Map([
  ["root", { width: 400, height: 200 }], ["short", { width: 200, height: 50 }],
  ["tall", { width: 150, height: 300 }], ["other", { width: 200, height: 200 }],
]);
const root = { file: "root" };
const short = { file: "short", parentFile: "root" };
const tall = { file: "tall", parentFile: "root" };
const other = { file: "other" };
const cue = (start: number, end: number, sources: { file: string; parentFile?: string }[], mediaId = "voice") =>
  ({ start, end, sources, mediaId });
const plan = (...cues: ReturnType<typeof cue>[]) => planSourceLayout(cues, sizes, panel);

it("keeps a parent and reply together for an entire cue without stretching either", () => {
  expect(plan(cue(2, 7, [root, short]))).toEqual([{
    mediaId: "voice", ...short, start: 2, end: 7, top: [20, 85, 220, 185], bottom: [20, 195, 220, 245],
  }]);
});

it("anchors a repeated parent across separate introductions and two differently shaped replies", () => {
  const rows = plan(cue(1, 2, [root]), cue(2, 3, [short]), cue(3, 7, [root, tall]), cue(9, 10, [root]));
  expect(rows.map(r => [r.file, r.start, r.end])).toEqual([
    ["root", 1, 2], ["short", 2, 3], ["tall", 3, 7], ["root", 9, 10],
  ]);
  for (const row of rows) expect(row.top).toEqual([60, 10, 180, 70]);
  expect(rows.map(r => r.bottom)).toEqual([undefined, [60, 80, 180, 110], [60, 80, 180, 320], undefined]);
});

it("gives each independent post or reply one slot and never fills a gap", () => {
  const rows = plan(cue(0, 9, [root, short, tall, other]), cue(9, 12, []));
  expect(rows.map(r => [r.file, r.start, r.end])).toEqual([["short", 0, 3], ["tall", 3, 6], ["other", 6, 9]]);
  expect(rows[2]!.top).toEqual([20, 65, 220, 265]);
  expect(rows[2]!.bottom).toBeUndefined();
  expect(plan(cue(1, 2, []))).toEqual([]);
});

it("retains both sides of a parent cue when the reply overlaps only the middle", () => {
  const rows = plan(cue(0, 10, [root]), cue(2, 5, [root, short]), cue(4, 7, [short]));
  expect(rows.map(r => [r.file, r.start, r.end])).toEqual([["root", 0, 2], ["short", 2, 7], ["root", 7, 10]]);
});

it("keeps separate recording clocks independent and rejects ambiguous evidence", () => {
  expect(plan(cue(0, 3, [root]), cue(0, 3, [other], "second"))).toHaveLength(2);
  expect(() => plan(cue(0, 1, [root]), cue(1, 2, [short], "second"))).toThrow(/parent/);
  expect(() => plan(cue(1, 2, [short]), cue(2, 3, [root]))).toThrow(/parent/);
  expect(() => plan(cue(0, 2, [root]), cue(1, 3, [other]))).toThrow(/overlap/);
  expect(() => plan(cue(0, 1, [root, short]), cue(1, 2, [other, { ...short, parentFile: "other" }]))).toThrow(/Conflicting/);
  expect(() => plan(cue(0, 1, [{ file: "missing" }]))).toThrow(/capture size/);
  expect(() => planSourceLayout([], sizes, { ...panel, gap: panel.height })).toThrow(/panel/);
});

it("fits two independent posts in one interval and retains the true thread that follows", () => {
  const paired = { ...cue(1, 4, [root, other]), group: true };
  const rows = planSourceLayout([paired, cue(4, 6, [short])], sizes, panel);
  expect(rows).toEqual([
    { start: 1, end: 4, mediaId: "voice", file: "root", companionFile: "other", top: [20, 10, 220, 110], bottom: [20, 120, 220, 320] },
    { start: 4, end: 6, mediaId: "voice", file: "short", parentFile: "root", top: [20, 85, 220, 185], bottom: [20, 195, 220, 245] },
  ]);
  for (const sources of [[root], [root, root], [root, short], [root, other, tall]]) {
    expect(() => planSourceLayout([{ ...paired, sources }], sizes, panel)).toThrow();
  }
});
