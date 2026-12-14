import type { ThreadEdit } from "@scarlet/shared";
import { expect, it } from "vitest";
import { timelineCues } from "./timelineCues";

const point = { start: 2, end: 5 };
const task = { key: "task", busy: true, asks: false, stretch: point, members: [] };
const thread = { id: "one" };
const edit: ThreadEdit = { changeId: "change", spot: 0, range: point, label: "Edit", previous: [] };
const view = (edits: ThreadEdit[], head = "current") => ({ head, edits, threadId: thread.id, key: "list" });

it("marks only running, located tasks without inventing locations for a queued or unlocated request", () => {
  const cues = timelineCues("current", [task, { ...task, key: "untimed", stretch: undefined },
    { ...task, key: "queued", busy: false }, { ...task, key: "question", asks: true },
    { ...task, key: "submitting", sendingRevision: true }], [], () => undefined, () => undefined);
  expect(cues).toEqual([{ id: "task", kind: "working", ...point }]);
});

it("uses each live part of a revision without spanning the gap and skips older projections", () => {
  const row = { ...task, members: [{ threadId: thread.id, edit, busy: true }] };
  const parts = [{ start: 6, end: 9 }, { start: 25, end: 30 }];
  const list = view([{ ...edit, affected: parts }]);
  expect(timelineCues("current", [row], [], () => list, () => undefined).map(({ start, end }) => ({ start, end }))).toEqual(parts);
  expect(timelineCues("another", [row], [thread], () => list, () => 20)).toEqual([]);
});

it("replays a new automatic cut only at its final join, with its actual removed duration", () => {
  const cut = { ...edit, at: 34, beforeCut: { version: "old", removed: { start: 47, end: 52 } } };
  const list = view([cut, { ...edit, spot: 1, rejected: true }, { ...edit, spot: 2, onlyCheck: true },
    { ...edit, spot: 3, marker: true }, { ...edit, changeId: "old" }]);
  expect(timelineCues("current", [], [thread, thread], () => list, id => id === "change" ? 100 : undefined))
    .toEqual([{ id: "landed/change/0/0", kind: "cut", start: 34, end: 39, landedAt: 100 }]);
});

it("lights only the newly saved part of a decision that spans several saves", () => {
  const linked = { ...edit, affected: [point, { start: 22, end: 27, changeId: "later" }] };
  const cues = timelineCues("current", [], [thread], () => view([linked]), id => id === "later" ? 200 : undefined);
  expect(cues).toEqual([{ id: "landed/change/0/1", kind: "edit", start: 22, end: 27, landedAt: 200 }]);
});

it("keeps a queued neighbor out of a working row's bracket", () => {
  const other = { ...edit, spot: 1, range: { start: 20, end: 27 } };
  for (const busy of [true, false]) {
    const row = { ...task, busy, members: [{ threadId: thread.id, edit, busy: true },
      { threadId: thread.id, edit: other, busy: false }] };
    expect(timelineCues("current", [row], [], () => view([edit, other]), () => undefined))
      .toEqual([{ id: "working/change/0/0", kind: "working", ...point }]);
  }
});
