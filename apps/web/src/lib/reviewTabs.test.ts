import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { inListOrder, LINGER_FADE_MS, LINGER_MS, ReviewLinger, reviewStops, rowAfter, rowBeside, rowNext, rowPlace, rowsOfTab, tabShown, type RowPlace } from "./reviewTabs";

const is = { waits: (e: string) => e === "waits", sent: (e: string) => e === "sent", kept: (e: string) => e === "kept" };
const row = (key: string, place: RowPlace, at: number) => ({ key, place, at });
const keys = (rows: readonly { key: string }[]) => rows.map(r => r.key);

it("puts every row under exactly one tab: waiting, then with Scarlet, then decided, else optional", () => {
  expect(rowPlace(["waits"], is)).toBe("you");
  expect(rowPlace(["sent"], is)).toBe("working");
  expect(rowPlace(["kept"], is)).toBe("done");
  expect(rowPlace(["plain"], is)).toBe("optional");
  // A row of several edits waits while any of them does, is with Scarlet while any is, and is decided once all are.
  expect(rowPlace(["kept", "sent", "waits"], is)).toBe("you");
  expect(rowPlace(["kept", "sent"], is)).toBe("working");
  expect(rowPlace(["kept", "plain"], is)).toBe("optional");
  expect(rowPlace(["kept", "kept"], is)).toBe("done");
});

it("shows Needs review until Working or Done is pressed", () => {
  expect([undefined, "need", "working", "done"].map(tabShown)).toEqual(["you", "you", "working", "done"]);
});

it("lists a tab's rows top to bottom: Needs review's are the ones that wait", () => {
  const rows = [row("a", "optional", 1), row("b", "you", 2), row("c", "working", 3), row("d", "done", 4), row("e", "you", 5), row("f", "optional", 6)];
  expect(keys(rowsOfTab(rows, "you", "listed"))).toEqual(["b", "e"]);
  expect(keys(rowsOfTab(rows, "working", "listed"))).toEqual(["c"]);
  expect(keys(rowsOfTab(rows, "done", "listed"))).toEqual(["d"]);
});

it("interleaves pass rows by time and keeps other lists as given", () => {
  const rows = [row("Opening", "you", 6), row("Close", "you", 15), row("Middle", "you", 12)];
  expect(keys(inListOrder(rows, "time"))).toEqual(["Opening", "Middle", "Close"]);
  expect(keys(inListOrder(rows, "listed"))).toEqual(["Opening", "Close", "Middle"]);
});

it("steps ↑ and ↓ a row at a time, and from a row that has left the list to the one after or before where it was", () => {
  const list = [row("a", "you", 1), row("b", "you", 5), row("c", "you", 9)];
  expect([rowBeside(list, list[1], list[1]!, 1)?.key, rowBeside(list, list[1], list[1]!, -1)?.key]).toEqual(["c", "a"]);
  expect([rowBeside(list, list[2], list[2]!, 1), rowBeside(list, list[0], list[0]!, -1)]).toEqual([undefined, undefined]);
  // One that isn't a row of the list, at 0:06: ↓ reaches the row after it and ↑ the one before.
  const gone = row("gone", "done", 6);
  expect([rowBeside(list, gone, gone, 1)?.key, rowBeside(list, gone, gone, -1)?.key]).toEqual(["c", "b"]);
});

it("moves Keep on to the next row that waits, wrapping to the earlier ones, and closes once nothing is left", () => {
  const list = [row("a", "you", 1), row("b", "you", 5), row("c", "you", 9)];
  expect(rowAfter(list, list[0], list[0]!)?.key).toBe("b");
  expect(rowAfter(list, list[2], list[2]!)?.key).toBe("a");
  expect(rowAfter([list[0]!], list[0], list[0]!)).toBeUndefined();
  // Without wrapping, rowNext steps down the list and stops at its end.
  expect(rowNext(list, list[0], list[0]!)?.key).toBe("b");
  expect(rowNext(list, list[2], list[2]!)).toBeUndefined();
  // The row just kept is no longer among the ones that wait: Keep goes to the one after where it was, or wraps.
  const kept = row("kept", "done", 6);
  expect(rowAfter(list, kept, kept)?.key).toBe("c");
  expect(rowNext(list, kept, kept)?.key).toBe("c");
  const last = row("last", "done", 20);
  expect(rowAfter(list, last, last)?.key).toBe("a");
  expect(rowNext(list, last, last)).toBeUndefined();
  expect(rowAfter([], kept, kept)).toBeUndefined();
});

it("puts a moment at its first edit and steps through waiting calls and edits in timeline order", () => {
  const edit = (at: number) => ({ at, range: { start: at } });
  const first = [edit(1)], moment = [edit(4), edit(2)];
  const stops = reviewStops({ rows: [first, moment], place: r => r === first ? "you" : "optional",
    calls: [{ call: "cut 1", at: 3, place: "you" }] });
  expect(stops.map(s => [s.place, s.at])).toEqual([["you", 1], ["optional", 2], ["you", 3]]);
  expect(rowsOfTab(stops, "you", "time").map(s => s.call ?? s.row)).toEqual([first, "cut 1"]);
  expect(rowsOfTab(stops, "done", "time")).toEqual([]);
});

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

it("holds a row that has just left Needs review for a moment, fades it, then lets it go", () => {
  const linger = new ReviewLinger();
  const changed = vi.fn();
  linger.subscribe(changed);
  linger.track([{ key: "a", place: "you" }, { key: "b", place: "optional" }, { key: "c", place: "working" }]);
  expect([linger.of("a"), linger.of("c")]).toEqual([undefined, undefined]);
  // Kept: it is Done's at once, and stays where it was. An Applied edit already in Done has no transition.
  linger.track([{ key: "a", place: "done" }, { key: "b", place: "done" }, { key: "c", place: "working" }]);
  expect([linger.of("a"), linger.of("b")]).toEqual([expect.objectContaining({ leaving: false }), undefined]);
  vi.advanceTimersByTime(LINGER_MS);
  expect([linger.of("a")?.leaving, changed.mock.calls.length]).toEqual([true, 1]);
  vi.advanceTimersByTime(LINGER_FADE_MS);
  expect([linger.of("a"), changed.mock.calls.length]).toEqual([undefined, 2]);
  linger.dispose();
});

it("fades and lets go of the rows kept together as one: a batch of them changes the list once, not once a row", () => {
  const linger = new ReviewLinger();
  const changed = vi.fn();
  linger.subscribe(changed);
  const batch = Array.from({ length: 100 }, (_, i) => `cut ${i}`);
  linger.track(batch.map(key => ({ key, place: "you" as const })));
  // The whole batch reaches Done in one draw.
  linger.track(batch.map(key => ({ key, place: "done" as const })));
  expect(batch.every(key => linger.of(key)?.leaving === false)).toBe(true);
  // No reader ever sees some of them fading and the rest not.
  const mixed = vi.fn();
  linger.subscribe(() => { if (new Set(batch.map(key => linger.of(key)?.leaving)).size > 1) mixed(); });
  vi.advanceTimersByTime(LINGER_MS);
  expect([batch.every(key => linger.of(key)?.leaving === true), changed.mock.calls.length]).toEqual([true, 1]);
  vi.advanceTimersByTime(LINGER_FADE_MS);
  expect([batch.some(key => linger.of(key)), changed.mock.calls.length]).toEqual([false, 2]);
  expect(mixed).not.toHaveBeenCalled();
  // One of them taken back meanwhile (⌘Z) waits again at once, and the rest still leave together on their own time.
  linger.track(batch.map(key => ({ key, place: "you" as const })));
  linger.track(batch.map(key => ({ key, place: "done" as const })));
  linger.track(batch.map((key, i) => ({ key, place: i === 0 ? "you" as const : "done" as const })));
  expect([linger.of(batch[0]!), linger.of(batch[1]!)?.leaving]).toEqual([undefined, false]);
  changed.mockClear();
  vi.advanceTimersByTime(LINGER_MS + LINGER_FADE_MS);
  expect([batch.some(key => linger.of(key)), changed.mock.calls.length]).toEqual([false, 2]);
  linger.dispose();
});

it("carries a held row over to its replacement and cancels the hold on undo", () => {
  const linger = new ReviewLinger();
  linger.track([{ key: "v1", place: "you" }]);
  linger.track([{ key: "v1", place: "done" }]);
  vi.advanceTimersByTime(LINGER_MS);
  linger.track([{ key: "gone", place: "done", was: ["v1"] }]);
  expect([linger.of("v1"), linger.of("gone")?.leaving]).toEqual([undefined, true]);
  linger.track([{ key: "v1", place: "you", was: ["gone"] }]);
  expect([linger.of("v1"), linger.of("gone")]).toEqual([undefined, undefined]);
  expect(vi.getTimerCount()).toBe(0);
  linger.dispose();
});

it("moves revisions straight to Working from Needs review or Done, including a just-kept row", () => {
  const linger = new ReviewLinger();
  linger.track([{ key: "a", place: "you" }, { key: "b", place: "you" }, { key: "c", place: "done" }]);
  linger.track([{ key: "a", place: "done" }, { key: "b", place: "you" }, { key: "c", place: "done" }]);
  expect(linger.of("a")?.leaving).toBe(false);
  linger.track([{ key: "a", place: "working" }, { key: "b", place: "working" }, { key: "c", place: "working" }]);
  expect([linger.of("a"), linger.of("b"), linger.of("c")]).toEqual([undefined, undefined, undefined]);
  expect(vi.getTimerCount()).toBe(0);
  linger.dispose();
});

it("preserves prior places and active lingers across a transient refetch (e.g. after an engine reject)", () => {
  const linger = new ReviewLinger();
  linger.track([], key => key.startsWith("t1/"));
  linger.track([
    { key: "t1/flagged", place: "you" },
    { key: "t1/kept", place: "you" },
    { key: "t1/safe", place: "optional" },
  ]);
  expect([linger.of("t1/flagged"), linger.of("t1/safe")]).toEqual([undefined, undefined]);

  linger.track([
    { key: "t1/flagged", place: "you" },
    { key: "t1/kept", place: "done" },
    { key: "t1/safe", place: "optional" },
  ]);
  expect(linger.of("t1/kept")).toEqual(expect.objectContaining({ leaving: false }));

  // Engine reject bumps head -> thread t1 reloads (entries omitted, preserve returns true for t1/*).
  linger.track([], key => key.startsWith("t1/"));
  expect(linger.of("t1/kept")).toEqual(expect.objectContaining({ leaving: false }));

  // Refetch settles with both the flagged row and safe row replaced by rejected rows.
  linger.track([
    { key: "t1/rej_flagged", place: "done", was: ["t1/flagged"] },
    { key: "t1/kept", place: "done" },
    { key: "t1/rej_safe", place: "done", was: ["t1/safe"] },
  ]);
  expect(linger.of("t1/rej_flagged")).toEqual(expect.objectContaining({ leaving: false }));
  expect(linger.of("t1/rej_safe")).toBeUndefined();
  expect(linger.of("t1/kept")).toEqual(expect.objectContaining({ leaving: false }));

  vi.advanceTimersByTime(LINGER_MS);
  expect(linger.of("t1/rej_flagged")?.leaving).toBe(true);
  vi.advanceTimersByTime(LINGER_FADE_MS);
  expect([linger.of("t1/rej_flagged"), linger.of("t1/rej_safe")]).toEqual([undefined, undefined]);
  linger.dispose();
});
