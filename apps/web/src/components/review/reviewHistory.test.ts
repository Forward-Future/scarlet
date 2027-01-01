// @vitest-environment happy-dom
import { afterEach, expect, it } from "vitest";
import { timelineFromKeepRanges } from "@scarlet/timeline";
import { ReviewHistory, reviewCoverage } from "./reviewHistory";
import type { ReviewBarMark } from "./reviewBarMarks";

afterEach(() => localStorage.clear());

const timeline = timelineFromKeepRanges("project", "cam", [{ start: 0, end: 20 }]);
const span = (start: number, end: number, changeId = "first"): ReviewBarMark => ({
  kind: "edit", start, end, label: "Title",
  edit: { changeId, spot: 0, label: "Title", range: { start, end }, previous: [] },
});
const join = (start: number): ReviewBarMark => ({ ...span(start, start, `cut-${start}`), kind: "cut", end: undefined });

it("keeps marks until a prompt succeeds and carries later playback over to the next prompt", () => {
  const history = new ReviewHistory("project");
  const marks = [span(1, 10), join(3), join(7)];
  const coverage = reviewCoverage(marks, timeline);
  coverage.play(history, 0, 4);
  const confirm = history.atSend()!;
  coverage.play(history, 4, 6);
  expect(coverage.remaining(history.snapshot())).toEqual(marks);
  confirm();
  expect(coverage.remaining(history.snapshot())).toMatchObject([{ start: 4, end: 10 }, join(7)]);
  const reopened = new ReviewHistory("project");
  reopened.atSend()!();
  expect(coverage.remaining(reopened.snapshot())).toMatchObject([{ start: 6, end: 10 }, join(7)]);
  expect(coverage.remaining(new ReviewHistory("other").snapshot())).toEqual(marks);
});

it("leaves gaps red, keeps graphics visible and shows a new revision on previously watched footage", () => {
  const history = new ReviewHistory("project");
  const asset: ReviewBarMark = { kind: "asset", start: 2, end: 12, label: "Title" };
  const marks = [span(2, 12), asset, join(6)];
  const coverage = reviewCoverage(marks, timeline);
  coverage.play(history, 1, 5);
  coverage.play(history, 7, 9);
  history.atSend()!();
  expect(coverage.remaining(history.snapshot())).toMatchObject([{ start: 5, end: 7 }, { start: 9, end: 12 }, asset, join(6)]);
  coverage.play(history, 4, 13);
  history.atSend()!();
  const revision = span(3, 4, "second");
  expect(reviewCoverage([...marks, revision], timeline).remaining(history.snapshot())).toEqual([asset, revision]);
});

it("follows watched frames through an earlier trim and a new join inside the edit", () => {
  const history = new ReviewHistory("project");
  reviewCoverage([span(5, 15)], timeline).play(history, 5, 12);
  history.atSend()!();
  const shorter = timelineFromKeepRanges("project", "cam", [{ start: 2, end: 8 }, { start: 10, end: 20 }]);
  const moved = reviewCoverage([span(3, 11), join(6)], shorter);
  expect(moved.remaining(history.snapshot())).toMatchObject([{ start: 8, end: 11 }, join(6)]);
});

it("keeps a second use of the same footage and distant parts of a decision independent", () => {
  const history = new ReviewHistory("project");
  const repeated = timelineFromKeepRanges("project", "cam", [{ start: 0, end: 5 }, { start: 0, end: 5 }]);
  const coverage = reviewCoverage([span(0, 10), { ...join(3), partKey: "a" }, { ...join(8), partKey: "b" }], repeated);
  coverage.play(history, 0, 5);
  history.atSend()!();
  expect(coverage.remaining(history.snapshot())).toMatchObject([{ start: 5, end: 10 }, { start: 8, kind: "cut" }]);
});
