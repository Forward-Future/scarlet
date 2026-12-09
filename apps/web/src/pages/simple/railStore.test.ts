import { afterEach, describe, expect, it, vi } from "vitest";
import { REVISED_CHECK, type ThreadEdit } from "@scarlet/shared";
import { LINGER_FADE_MS, LINGER_MS } from "../../lib/reviewTabs";
import { ARRIVE_MS, mergeReviewChecks, RailStore, type RailRow } from "./railStore";

function makeEdit(changeId: string, spot: number, label: string, start: number, end: number, extra: Partial<Omit<ThreadEdit, "at">> = {}): Omit<ThreadEdit, "at"> {
  return { changeId, spot, label, range: { start, end }, previous: [], ...extra };
}

function makeRow(over: Partial<RailRow> & Pick<RailRow, "key" | "threadId" | "threadOrder" | "at" | "label" | "place">): RailRow {
  const edit = over.editRef ?? makeEdit(over.key.split("/")[0] ?? "chg", Number(over.key.split("/")[1] ?? 0), over.rawLabel ?? over.label, over.at, over.at + 3, { kind: over.editKind });
  return {
    displayAt: over.at,
    rawLabel: over.label,
    stretch: edit.range,
    combinable: over.editKind !== "cut",
    needs: over.place === "you",
    asks: false,
    isAskingCurrent: false,
    pending: over.place === "working",
    busy: over.place === "working",
    revised: false,
    decided: over.place === "done",
    rejected: false,
    skipped: false,
    countsAsNeed: over.place === "you",
    hasNeedNest: false,
    on: false,
    version: 0,
    logControl: "open-edit",
    logLabel: "Edit",
    members: [{ threadId: over.threadId, edit }],
    nests: [],
    open: vi.fn(),
    ...over,
  };
}

describe("RailStore", () => {
  it("gives each request one place in each list, and tells its readers when a place arrives or goes", () => {
    const store = new RailStore();
    const heard = vi.fn();
    store.subscribe(heard);
    // The ref of a place is the same function each time, so React sets it once and a redraw of the column moves nothing.
    expect(store.ref("you", "a")).toBe(store.ref("you", "a"));
    expect(store.ref("you", "a")).not.toBe(store.ref("working", "a"));
    const place = {} as HTMLElement;
    store.ref("you", "a")(place);
    expect([store.host("you", "a"), store.host("working", "a"), heard.mock.calls.length]).toEqual([place, null, 1]);
    // Set again with the same element, nothing has changed.
    store.ref("you", "a")(place);
    expect(heard).toHaveBeenCalledTimes(1);
    store.ref("you", "a")(null);
    expect([store.host("you", "a"), heard.mock.calls.length]).toEqual([null, 2]);
  });

  it("adds up what every request has in a list, and says so only when a count changes", () => {
    const store = new RailStore();
    const heard = vi.fn();
    store.subscribe(heard);
    store.report("a", { you: 2, optional: 5, working: 1, done: 0 });
    store.report("b", { you: 1, optional: 0, working: 0, done: 4 });
    expect([store.total("you"), store.total("optional"), store.total("working"), store.total("done"), heard.mock.calls.length]).toEqual([3, 5, 1, 4, 2]);
    // Reporting the same counts again notifies nobody.
    store.report("a", { you: 2, optional: 5, working: 1, done: 0 });
    expect(heard).toHaveBeenCalledTimes(2);
    // A request that has left takes its rows out of every count.
    store.report("a");
    expect([store.total("you"), store.total("optional"), heard.mock.calls.length]).toEqual([1, 0, 3]);
    store.report("a");
    expect(heard).toHaveBeenCalledTimes(3);

    // Refreshing a row's callback without changing its visible state keeps the callback fresh without notifying.
    const firstOpen = vi.fn();
    store.report("c", {
      you: 1, optional: 0, working: 0, done: 0,
      rows: [makeRow({ key: "c1/0", threadId: "c", threadOrder: 0, at: 10, label: "Trim pause", place: "you", open: firstOpen })],
    });
    expect(heard).toHaveBeenCalledTimes(4);
    const nextOpen = vi.fn();
    store.report("c", {
      you: 1, optional: 0, working: 0, done: 0,
      rows: [makeRow({ key: "c1/0", threadId: "c", threadOrder: 0, at: 10, label: "Trim pause", place: "you", open: nextOpen })],
    });
    expect(heard).toHaveBeenCalledTimes(4);
    store.view().sections.you[0]!.open!();
    expect(firstOpen).not.toHaveBeenCalled();
    expect(nextOpen).toHaveBeenCalledTimes(1);
  });

  it("unifies all four sections into single lists sorted by video time rather than stacked by request", () => {
    const store = new RailStore();
    store.report("t1", {
      you: 1, optional: 1, working: 1, done: 1, threadOrder: 0,
      rows: [
        makeRow({ key: "c1/0", threadId: "t1", threadOrder: 0, at: 30, label: "Old need at 0:30", place: "you" }),
        makeRow({ key: "c1/1", threadId: "t1", threadOrder: 0, at: 60, label: "Old low at 1:00", place: "optional" }),
        makeRow({ key: "c1/2", threadId: "t1", threadOrder: 0, at: 90, label: "Old working at 1:30", place: "working" }),
        makeRow({ key: "c1/3", threadId: "t1", threadOrder: 0, at: 120, label: "Old done at 2:00", place: "done" }),
      ],
    });
    store.report("t2", {
      you: 1, optional: 1, working: 1, done: 1, threadOrder: 1,
      rows: [
        makeRow({ key: "c2/0", threadId: "t2", threadOrder: 1, at: 10, label: "New need at 0:10", place: "you" }),
        makeRow({ key: "c2/1", threadId: "t2", threadOrder: 1, at: 20, label: "New low at 0:20", place: "optional" }),
        makeRow({ key: "c2/2", threadId: "t2", threadOrder: 1, at: 40, label: "New working at 0:40", place: "working" }),
        makeRow({ key: "c2/3", threadId: "t2", threadOrder: 1, at: 50, label: "New done at 0:50", place: "done" }),
      ],
    });
    const view = store.view();
    expect(view.sections.you.map(r => r.label)).toEqual(["New need at 0:10", "Old need at 0:30"]);
    expect(view.sections.low.map(r => r.label)).toEqual(["New low at 0:20", "Old low at 1:00"]);
    expect(view.sections.working.map(r => r.label)).toEqual(["New working at 0:40", "Old working at 1:30"]);
    expect(view.sections.done.map(r => r.label)).toEqual(["New done at 0:50", "Old done at 2:00"]);
  });

  it("orders applied safe edits by video time across requests, each edit a row of its own", () => {
    const store = new RailStore();
    store.report("t_old", {
      you: 0, optional: 2, working: 0, done: 0, threadOrder: 0,
      rows: [
        makeRow({ key: "c1/0", threadId: "t_old", threadOrder: 0, at: 5, label: "Old cut at 0:05", place: "optional", editKind: "cut" }),
        makeRow({ key: "c1/1", threadId: "t_old", threadOrder: 0, at: 20, label: "Old cut at 0:20", place: "optional", editKind: "cut" }),
      ],
    });
    store.report("t_new", {
      you: 0, optional: 2, working: 0, done: 0, threadOrder: 1,
      rows: [
        makeRow({ key: "c2/0", threadId: "t_new", threadOrder: 1, at: 180, label: "New title at 3:00", place: "optional", editKind: "graphic" }),
        makeRow({ key: "c2/1", threadId: "t_new", threadOrder: 1, at: 90, label: "New title at 1:30", place: "optional", editKind: "graphic" }),
      ],
    });
    const byTime = store.view();
    expect(byTime.optional).toBe(4);
    expect(byTime.sections.low.map(r => r.label)).toEqual(["Old cut at 0:05", "Old cut at 0:20", "New title at 1:30", "New title at 3:00"]);
  });

  it("combines a multi-request graphic chain (add -> move -> extend/shift) into one Graphic row while keeping distinct clips separate", () => {
    const store = new RailStore();
    store.report("t_add", {
      you: 0, optional: 2, working: 0, done: 0, threadOrder: 0,
      rows: [
        makeRow({ key: "c_add/0", threadId: "t_add", threadOrder: 0, at: 18.92, label: "Opus 5.5 title", place: "optional", editKind: "graphic", value: "Graphic", stretch: { start: 18.92, end: 22.26 }, clipIds: ["model_intro_opus"], overlayClipIds: ["model_intro_opus"] }),
        makeRow({ key: "c_add/1", threadId: "t_add", threadOrder: 0, at: 646.14, label: "Muse Ember title", place: "optional", editKind: "graphic", value: "Graphic", stretch: { start: 646.14, end: 649.48 }, clipIds: ["model_intro_ember"], overlayClipIds: ["model_intro_ember"] }),
      ],
    });
    store.report("t_move", {
      you: 0, optional: 2, working: 0, done: 0, threadOrder: 1,
      rows: [
        makeRow({ key: "c_move/0", threadId: "t_move", threadOrder: 1, at: 18.92, label: "Moved the Opus 5.5 title to the bottom left.", rawLabel: "Opus 5.5 title", place: "optional", editKind: "graphic", value: "Graphic", stretch: { start: 18.92, end: 22.26 }, clipIds: ["model_intro_opus"], overlayClipIds: ["model_intro_opus"] }),
        makeRow({ key: "c_move/1", threadId: "t_move", threadOrder: 1, at: 646.14, label: "Moved the Muse Ember title to the bottom left.", rawLabel: "Muse Ember title", place: "optional", editKind: "graphic", value: "Graphic", stretch: { start: 646.14, end: 649.48 }, clipIds: ["model_intro_ember"], overlayClipIds: ["model_intro_ember"] }),
      ],
    });
    store.report("t_hold", {
      you: 0, optional: 2, working: 0, done: 0, threadOrder: 2,
      rows: [
        makeRow({ key: "c_hold/0", threadId: "t_hold", threadOrder: 2, at: 18.92, label: "Held the Opus 5.5 title two seconds longer.", rawLabel: "Opus 5.5 title", place: "optional", editKind: "graphic", value: "Graphic", stretch: { start: 18.92, end: 24.26 }, clipIds: ["model_intro_opus"], overlayClipIds: ["model_intro_opus"] }),
        makeRow({ key: "c_hold/1", threadId: "t_hold", threadOrder: 2, at: 648.11, label: "Held the Muse Ember title two seconds longer.", rawLabel: "Muse Ember title", place: "optional", editKind: "graphic", value: "Graphic", stretch: { start: 648.11, end: 653.45 }, clipIds: ["model_intro_ember"], overlayClipIds: ["model_intro_ember"] }),
      ],
    });

    const view = store.view();
    expect(view.optional).toBe(2);
    // Each clip's chain is one row, and the two clips are two rows.
    expect(view.sections.low.map(r => [r.label, r.value, r.at, r.members.length])).toEqual([
      ["Held the Opus 5.5 title two seconds longer.", "Graphic", 18.92, 3],
      ["Held the Muse Ember title two seconds longer.", "Graphic", 648.11, 3],
    ]);
  });

  it("lists every safe and kept edit as a row of its own, and each list counts its rows", () => {
    const store = new RailStore();
    store.report("t1", {
      you: 2, optional: 4, working: 2, done: 5, threadOrder: 0,
      rows: [
        makeRow({ key: "n/0", threadId: "t1", threadOrder: 0, at: 10, label: "Flagged cut 1", place: "you", editKind: "cut", value: "Cut" }),
        makeRow({ key: "n/1", threadId: "t1", threadOrder: 0, at: 20, label: "Flagged cut 2", place: "you", editKind: "cut", value: "Cut" }),
        makeRow({ key: "w/0", threadId: "t1", threadOrder: 0, at: 30, label: "Revising gfx 1", place: "working", editKind: "graphic", value: "Graphic" }),
        makeRow({ key: "w/1", threadId: "t1", threadOrder: 0, at: 40, label: "Revising gfx 2", place: "working", editKind: "graphic", value: "Graphic" }),
        makeRow({ key: "s/0", threadId: "t1", threadOrder: 0, at: 50, label: "Opus title", place: "optional", editKind: "graphic", value: "Graphic" }),
        makeRow({ key: "s/1", threadId: "t1", threadOrder: 0, at: 70, label: "Fable title", place: "optional", editKind: "graphic", value: "Graphic" }),
        makeRow({ key: "s/2", threadId: "t1", threadOrder: 0, at: 90, label: "Haiku title", place: "optional", editKind: "graphic", value: "Graphic" }),
        makeRow({ key: "s/3", threadId: "t1", threadOrder: 0, at: 60, label: "Revised title", place: "optional", editKind: "graphic", value: "Graphic", version: 2 }),
        makeRow({ key: "d/0", threadId: "t1", threadOrder: 0, at: 100, label: "Cut silence 1", place: "done", editKind: "cut", value: "Kept", decision: "Kept" }),
        makeRow({ key: "d/1", threadId: "t1", threadOrder: 0, at: 120, label: "Cut silence 2", place: "done", editKind: "cut", value: "Kept", decision: "Kept" }),
        makeRow({ key: "d/2", threadId: "t1", threadOrder: 0, at: 110, label: "Rejected cut", place: "done", editKind: "cut", value: "Rejected", decision: "Rejected", decided: false, rejected: true }),
        makeRow({ key: "d/3", threadId: "t1", threadOrder: 0, at: 130, label: "Add B-roll marker", place: "done", value: "Done", decision: "Done", isMarker: true }),
        makeRow({ key: "d/4", threadId: "t1", threadOrder: 0, at: 140, label: "Kept v2 cut", place: "done", editKind: "cut", value: "Kept", decision: "Kept", version: 2 }),
      ],
    });

    const view = store.view();
    expect(view.sections.you.map(r => r.label)).toEqual(["Flagged cut 1", "Flagged cut 2"]);
    expect(view.sections.working.map(r => r.label)).toEqual(["Revising gfx 1", "Revising gfx 2"]);
    expect(view.optional).toBe(4);
    expect(view.sections.low.map(r => [r.label, r.version])).toEqual([
      ["Opus title", 0], ["Revised title", 2], ["Fable title", 0], ["Haiku title", 0],
    ]);
    expect(view.done).toBe(5);
    expect(view.sections.done.map(r => [r.label, r.rejected, !!r.isMarker])).toEqual([
      ["Cut silence 1", false, false], ["Rejected cut", true, false], ["Cut silence 2", false, false],
      ["Add B-roll marker", false, true], ["Kept v2 cut", false, false],
    ]);
  });

  it("keeps a combined row in Low risk when an older request was kept but a follow-up request has not been kept yet", () => {
    const store = new RailStore();
    store.report("t1", {
      you: 0, optional: 0, working: 0, done: 1, threadOrder: 0,
      rows: [makeRow({ key: "c1/0", threadId: "t1", threadOrder: 0, at: 18, label: "Opus 5.5 title", place: "done", editKind: "graphic", value: "Kept", decision: "Kept", clipIds: ["g1"], overlayClipIds: ["g1"] })],
    });
    store.report("t2", {
      you: 0, optional: 1, working: 0, done: 0, threadOrder: 1,
      rows: [makeRow({ key: "c2/0", threadId: "t2", threadOrder: 1, at: 18, label: "Moved the Opus 5.5 title", rawLabel: "Opus 5.5 title", place: "optional", editKind: "graphic", value: "Graphic", clipIds: ["g1"], overlayClipIds: ["g1"] })],
    });
    const view = store.view();
    expect([view.optional, view.done]).toEqual([1, 0]);
    expect(view.sections.low[0]!.label).toBe("Moved the Opus 5.5 title");
    expect(view.sections.low[0]!.members).toHaveLength(2);
  });

  it("prefers a specific kind tag over a generic Edit follow-up when combining rows across requests", () => {
    const store = new RailStore();
    store.report("t1", {
      you: 0, optional: 1, working: 0, done: 0, threadOrder: 0,
      rows: [makeRow({ key: "c1/0", threadId: "t1", threadOrder: 0, at: 18, label: "Opus 5.5 title", place: "optional", editKind: "graphic", value: "Graphic", clipIds: ["g1"], overlayClipIds: ["g1"] })],
    });
    store.report("t2", {
      you: 0, optional: 1, working: 0, done: 0, threadOrder: 1,
      rows: [makeRow({ key: "c2/0", threadId: "t2", threadOrder: 1, at: 18, label: "Adjusted title timing", rawLabel: "Opus 5.5 title", place: "optional", value: "Edit", clipIds: ["g1"], overlayClipIds: ["g1"] })],
    });
    const view = store.view();
    expect(view.sections.low[0]!.value).toBe("Graphic");
  });

  it("refreshes row callbacks without notifying listeners when the reported row data is unchanged", () => {
    const store = new RailStore();
    const heard = vi.fn();
    store.subscribe(heard);
    const firstOpen = vi.fn();
    const secondOpen = vi.fn();
    store.report("t1", {
      you: 0, optional: 1, working: 0, done: 0, threadOrder: 0,
      rows: [makeRow({ key: "c1/0", threadId: "t1", threadOrder: 0, at: 10, label: "Title", place: "optional", open: firstOpen })],
    });
    expect(heard).toHaveBeenCalledTimes(1);
    store.report("t1", {
      you: 0, optional: 1, working: 0, done: 0, threadOrder: 0,
      rows: [makeRow({ key: "c1/0", threadId: "t1", threadOrder: 0, at: 10, label: "Title", place: "optional", open: secondOpen })],
    });
    expect(heard).toHaveBeenCalledTimes(1);
    store.view().sections.low[0]!.open!();
    expect(firstOpen).not.toHaveBeenCalled();
    expect(secondOpen).toHaveBeenCalledTimes(1);
  });

  describe("lingering transitions", () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it("holds kept rows in place without duplicating them in Done, while revisions move straight to Working", () => {
      vi.useFakeTimers();
      const store = new RailStore();
      store.report("t1", {
        you: 2, optional: 0, working: 0, done: 0, threadOrder: 0, listLoaded: true,
        rows: [
          makeRow({ key: "c/0", threadId: "t1", threadOrder: 0, at: 5, label: "Flagged cut", place: "you" }),
          makeRow({ key: "c/1", threadId: "t1", threadOrder: 0, at: 15, label: "Flagged graphic", place: "you" }),
        ],
      });

      // Keep c/0 -> lingers in Needs review before moving to Done; revise c/1 -> moves immediately to Working.
      store.report("t1", {
        you: 0, optional: 0, working: 1, done: 1, threadOrder: 0, listLoaded: true,
        rows: [
          makeRow({ key: "c/0", threadId: "t1", threadOrder: 0, at: 5, label: "Flagged cut", place: "done", value: "Kept", decision: "Kept" }),
          makeRow({ key: "c/1", threadId: "t1", threadOrder: 0, at: 15, label: "Flagged graphic", place: "working", word: "Revising…", busy: true }),
        ],
      });

      let v = store.view();
      expect([v.need, v.working, v.done]).toEqual([0, 1, 1]);
      expect(v.display.sections.you.map(r => [r.label, r.decision ?? r.word, !!r.leaving])).toEqual([
        ["Flagged cut", "Kept", false],
      ]);
      expect(v.display.sections.working.map(r => r.label)).toEqual(["Flagged graphic"]);
      expect(v.display.sections.done).toHaveLength(0);
      expect([v.display.working, v.display.done]).toEqual([1, 0]);

      // After LINGER_MS the kept row enters its fade-out phase.
      vi.advanceTimersByTime(LINGER_MS);
      v = store.view();
      expect(v.display.sections.you.map(r => r.leaving)).toEqual([true]);
      expect([v.display.working, v.display.done]).toEqual([1, 0]);

      // After LINGER_FADE_MS it leaves Needs review and arrives cleanly in Done with arriving flag.
      vi.advanceTimersByTime(LINGER_FADE_MS);
      v = store.view();
      expect(v.display.sections.you).toHaveLength(0);
      expect(v.display.sections.done.map(r => [r.label, !!r.arriving])).toEqual([["Flagged cut", true]]);
      expect([v.display.working, v.display.done]).toEqual([1, 1]);

      // After ARRIVE_MS the arriving flag clears.
      vi.advanceTimersByTime(ARRIVE_MS);
      v = store.view();
      expect(v.display.sections.done[0]!.arriving).toBeFalsy();
      store.dispose();
    });

    it("moves a Done -> Working revision straight to Working even while queued or when Done is expanded", () => {
      vi.useFakeTimers();
      const store = new RailStore();
      store.setDoneOpen(true);
      store.report("t1", {
        you: 0, optional: 0, working: 0, done: 2, threadOrder: 0, listLoaded: true,
        rows: [
          makeRow({ key: "d/0", threadId: "t1", threadOrder: 0, at: 5, label: "Kept A", place: "done", value: "Kept", decision: "Kept" }),
          makeRow({ key: "d/1", threadId: "t1", threadOrder: 0, at: 15, label: "Kept B", place: "done", value: "Kept", decision: "Kept" }),
        ],
      });

      // Revise d/0 while queued (busy: false) -> moves straight to Working, not duplicated in Done.
      store.report("t1", {
        you: 0, optional: 0, working: 1, done: 1, threadOrder: 0, listLoaded: true,
        rows: [
          makeRow({ key: "d/0", threadId: "t1", threadOrder: 0, at: 5, label: "Kept A", place: "working", word: "Up next", busy: false }),
          makeRow({ key: "d/1", threadId: "t1", threadOrder: 0, at: 15, label: "Kept B", place: "done", value: "Kept", decision: "Kept" }),
        ],
      });
      expect(store.view().display.sections.done.map(r => r.label)).toEqual(["Kept B"]);
      expect(store.view().display.sections.working.map(r => r.label)).toEqual(["Kept A"]);

      // Revising d/1 also moves straight to Working.
      store.setDoneOpen(false);
      store.report("t1", {
        you: 0, optional: 0, working: 2, done: 0, threadOrder: 0, listLoaded: true,
        rows: [
          makeRow({ key: "d/0", threadId: "t1", threadOrder: 0, at: 5, label: "Kept A", place: "working", word: "Revising…", busy: true }),
          makeRow({ key: "d/1", threadId: "t1", threadOrder: 0, at: 15, label: "Kept B", place: "working", word: "Revising…", busy: true }),
        ],
      });
      expect(store.view().display.sections.done).toHaveLength(0);
      expect(store.view().display.sections.working.map(r => r.label)).toEqual(["Kept A", "Kept B"]);
      store.dispose();
    });

    it("preserves lingers across a transient listLoaded=false refetch when rejecting flagged edits", () => {
      vi.useFakeTimers();
      const store = new RailStore();
      store.report("t1", {
        you: 2, optional: 1, working: 0, done: 0, threadOrder: 0, listLoaded: true,
        rows: [
          makeRow({ key: "f/keep", threadId: "t1", threadOrder: 0, at: 5, label: "Flagged keep", place: "you", needs: true }),
          makeRow({ key: "f/rej", threadId: "t1", threadOrder: 0, at: 10, label: "Flagged reject", place: "you", needs: true }),
          makeRow({ key: "s/rej", threadId: "t1", threadOrder: 0, at: 15, label: "Safe reject", place: "optional" }),
        ],
      });
      // Keep the first flagged edit so it begins lingering.
      store.report("t1", {
        you: 1, optional: 1, working: 0, done: 1, threadOrder: 0, listLoaded: true,
        rows: [
          makeRow({ key: "f/keep", threadId: "t1", threadOrder: 0, at: 5, label: "Flagged keep", place: "done", decided: true, decision: "Kept" }),
          makeRow({ key: "f/rej", threadId: "t1", threadOrder: 0, at: 10, label: "Flagged reject", place: "you", needs: true }),
          makeRow({ key: "s/rej", threadId: "t1", threadOrder: 0, at: 15, label: "Safe reject", place: "optional" }),
        ],
      });
      expect(store.view().display.sections.you.map(r => r.label)).toEqual(["Flagged keep", "Flagged reject"]);

      // Transient head bump while /thread-edits refetches after rejecting flagged + safe edits.
      store.report("t1", {
        you: 1, optional: 1, working: 0, done: 1, threadOrder: 0, listLoaded: false,
        rows: [
          makeRow({ key: "f/keep", threadId: "t1", threadOrder: 0, at: 5, label: "Flagged keep", place: "done", decided: true, decision: "Kept" }),
          makeRow({ key: "f/rej", threadId: "t1", threadOrder: 0, at: 10, label: "Flagged reject", place: "you", needs: true }),
          makeRow({ key: "s/rej", threadId: "t1", threadOrder: 0, at: 15, label: "Safe reject", place: "optional" }),
        ],
      });

      // Refetch settles with both rejected rows carrying `was` back to their original keys.
      store.report("t1", {
        you: 0, optional: 0, working: 0, done: 3, threadOrder: 0, listLoaded: true,
        rows: [
          makeRow({ key: "f/keep", threadId: "t1", threadOrder: 0, at: 5, label: "Flagged keep", place: "done", decided: true, decision: "Kept" }),
          makeRow({ key: "r/f", was: ["f/rej"], threadId: "t1", threadOrder: 0, at: 10, label: "Flagged reject", place: "done", decided: true, rejected: true, decision: "Rejected" }),
          makeRow({ key: "r/s", was: ["s/rej"], threadId: "t1", threadOrder: 0, at: 15, label: "Safe reject", place: "done", decided: true, rejected: true, decision: "Rejected" }),
        ],
      });
      expect(store.view().display.sections.you.map(r => [r.label, r.lingerFrom])).toEqual([
        ["Flagged keep", "you"],
        ["Flagged reject", "you"],
      ]);
      expect(store.view().display.sections.low).toHaveLength(0);
      expect(store.view().display.done).toBe(1);

      vi.advanceTimersByTime(LINGER_MS + LINGER_FADE_MS);
      expect(store.view().display.sections.you).toHaveLength(0);
      expect(store.view().display.sections.low).toHaveLength(0);
      expect(store.view().display.done).toBe(3);
      store.dispose();
    });
  });

  describe("continuous B-roll sections", () => {
    it("combines contiguous same-request and cross-request B-roll rows (including multiple flagged shots) into one line item", () => {
      const store = new RailStore();
      // Thread 0: flagged opening 747 clip (3:06..3:10)
      store.report("t1", {
        you: 1, optional: 0, working: 0, done: 0, threadOrder: 0,
        rows: [makeRow({
          key: "c1/0", threadId: "t1", threadOrder: 0, at: 186.62, label: "Added a Boeing 747 taking off.",
          place: "you", editKind: "broll", value: "B-roll", version: 2,
          stretch: { start: 186.62, end: 190.42 }, overlayClipIds: ["clip_747_1"], brollSectionId: "broll:186620:204053",
        })],
      });
      // Thread 1: flagged middle 747 clip (3:10..3:18) + safe end clip
      store.report("t2", {
        you: 1, optional: 1, working: 0, done: 0, threadOrder: 1,
        rows: [
          makeRow({
            key: "c2/0", threadId: "t2", threadOrder: 1, at: 190.42, label: "747 climbs into the sky",
            place: "you", editKind: "broll", value: "B-roll", version: 2,
            stretch: { start: 190.42, end: 197.96 }, overlayClipIds: ["clip_747_2"], brollSectionId: "broll:186620:204053",
          }),
          makeRow({
            key: "c2/1", threadId: "t2", threadOrder: 1, at: 197.96, label: "Inside the 747 cockpit",
            place: "optional", editKind: "broll", value: "B-roll",
            stretch: { start: 197.96, end: 204.05 }, overlayClipIds: ["clip_747_3"], brollSectionId: "broll:186620:204053",
          }),
        ],
      });
      // Thread 2: three more contiguous safe shots at the tail + one separate B-roll removal right after the section ends (`brollSectionId: null`).
      store.report("t3", {
        you: 0, optional: 4, working: 0, done: 0, threadOrder: 2,
        rows: [
          makeRow({
            key: "c3/0", threadId: "t3", threadOrder: 2, at: 197.96, label: "747 analog flight deck",
            place: "optional", editKind: "broll", value: "B-roll",
            stretch: { start: 197.96, end: 200.0 }, overlayClipIds: ["clip_747_4"], brollSectionId: "broll:186620:204053",
          }),
          makeRow({
            key: "c3/1", threadId: "t3", threadOrder: 2, at: 200.0, label: "747 cockpit panel",
            place: "optional", editKind: "broll", value: "B-roll",
            stretch: { start: 200.0, end: 202.04 }, overlayClipIds: ["clip_747_3"], brollSectionId: "broll:186620:204053",
          }),
          makeRow({
            key: "c3/2", threadId: "t3", threadOrder: 2, at: 202.04, label: "747 flight crew",
            place: "optional", editKind: "broll", value: "B-roll",
            stretch: { start: 202.04, end: 204.05 }, overlayClipIds: ["clip_747_5"], brollSectionId: "broll:186620:204053",
          }),
          makeRow({
            key: "c3/3", threadId: "t3", threadOrder: 2, at: 204.05, label: "Original return to you",
            place: "optional", editKind: "broll", value: "B-roll",
            stretch: { start: 204.05, end: 206.0 }, brollSectionId: null,
          }),
        ],
      });

      const view = store.view();
      // All 6 contiguous 747 shots collapse into ONE Needs review line item at 3:06 spanning 186.62..204.05.
      expect(view.need).toBe(1);
      expect(view.sections.you).toHaveLength(1);
      const brollRow = view.sections.you[0]!;
      expect(brollRow.label).toBe("Added a Boeing 747 taking off.");
      expect(brollRow.at).toBeCloseTo(186.62, 2);
      expect(brollRow.displayAt).toBeCloseTo(186.62, 2);
      expect(brollRow.stretch).toEqual({ start: 186.62, end: 204.05 });
      expect(brollRow.continuousBroll).toBe(true);
      expect(brollRow.value).toBe("B-roll");
      expect(brollRow.version).toBe(2);
      expect(brollRow.members).toHaveLength(6);
      expect(brollRow.threadIds).toEqual(["t1", "t2", "t3"]);
      // The B-roll removal right after the section (where camera returned) stays separate in Safe edits.
      expect(view.optional).toBe(1);
      expect(view.sections.low[0]!.label).toBe("Original return to you");
    });

    it("merges contiguous B-roll transitively when a middle shot bridges two earlier shots, and keeps gapped sections apart", () => {
      const store = new RailStore();
      store.report("t1", {
        you: 0, optional: 3, working: 0, done: 0, threadOrder: 0,
        rows: [
          makeRow({ key: "a/0", threadId: "t1", threadOrder: 0, at: 10, label: "Shot A", place: "optional", editKind: "broll", value: "B-roll", stretch: { start: 10, end: 13 } }),
          makeRow({ key: "a/1", threadId: "t1", threadOrder: 0, at: 16, label: "Shot C", place: "optional", editKind: "broll", value: "B-roll", stretch: { start: 16, end: 19 } }),
          makeRow({ key: "a/2", threadId: "t1", threadOrder: 0, at: 13, label: "Shot B", place: "optional", editKind: "broll", value: "B-roll", stretch: { start: 13, end: 16 } }),
        ],
      });
      const view = store.view();
      // One continuous section (10..19) renders as one plain line item.
      expect(view.optional).toBe(1);
      expect(view.sections.low).toHaveLength(1);
      expect(view.sections.low[0]!.continuousBroll).toBe(true);
      expect(view.sections.low[0]!.stretch).toEqual({ start: 10, end: 19 });
      expect(view.sections.low[0]!.members).toHaveLength(3);
    });

    it("does not fold a non-B-roll edit (such as a camera-inset reframe or generic edit) into a continuous B-roll section or label it B-roll", () => {
      const store = new RailStore();
      // Earlier request placed two contiguous B-roll / screen+inset edits sharing camera-inset overlay clip IDs.
      store.report("t_pass", {
        you: 0, optional: 2, working: 0, done: 0, threadOrder: 0,
        rows: [
          makeRow({
            key: "c1/0", threadId: "t_pass", threadOrder: 0, at: 565.7, label: "Hoskinson’s name and portrait",
            place: "optional", editKind: "broll", value: "B-roll",
            stretch: { start: 565.7, end: 576.49 },
            clipIds: ["screen_profile_0", "inset_profile_0"], overlayClipIds: ["screen_profile_0", "inset_profile_0"],
            brollSectionId: "broll:565698:587596",
          }),
          makeRow({
            key: "c2/1", threadId: "t_pass", threadOrder: 0, at: 574.25, label: "Direct switch from Hoskinson to his post",
            place: "optional", editKind: "broll", value: "B-roll",
            stretch: { start: 574.25, end: 576.49 },
            clipIds: ["screen_profile_3"], overlayClipIds: ["screen_profile_3"],
            brollSectionId: "broll:565698:587596",
          }),
        ],
      });
      // Newer request resized the camera inset on the shared inset clip, plus a generic non-B-roll follow-up.
      store.report("t_inset", {
        you: 0, optional: 1, working: 0, done: 0, threadOrder: 1,
        rows: [
          makeRow({
            key: "c3/6", threadId: "t_inset", threadOrder: 1, at: 565.7, label: "Made your camera inset 25% bigger",
            rawLabel: "Profile and posts camera inset", place: "optional", editKind: "reframe", value: "Reframe",
            stretch: { start: 565.7, end: 587.6 },
            clipIds: ["inset_profile_0", "inset_matt_20"], overlayClipIds: ["inset_profile_0", "inset_matt_20"],
          }),
        ],
      });
      store.report("t_other", {
        you: 0, optional: 1, working: 0, done: 0, threadOrder: 2,
        rows: [
          makeRow({
            key: "c4/0", threadId: "t_other", threadOrder: 2, at: 565.7, label: "Adjusted clip timing",
            place: "optional", editKind: "other", value: "Edit",
            stretch: { start: 565.7, end: 576.49 },
            clipIds: ["screen_profile_0"], overlayClipIds: ["screen_profile_0"],
          }),
        ],
      });

      const view = store.view();
      expect(view.optional).toBe(3);
      expect(view.sections.low.map(r => [r.label, r.editKind, r.value, !!r.continuousBroll])).toEqual([
        ["Adjusted clip timing", "other", "Edit", false],
        ["Made your camera inset 25% bigger", "reframe", "Reframe", false],
        ["Hoskinson’s name and portrait", "broll", "B-roll", true],
      ]);
    });

    it("combines follow-up framing edits on the same camera inset while keeping them separate from earlier overlay/B-roll rows", () => {
      const store = new RailStore();
      store.report("t0", {
        you: 0, optional: 1, working: 0, done: 0, threadOrder: 0,
        rows: [
          makeRow({
            key: "c0/0", threadId: "t0", threadOrder: 0, at: 10, label: "Screen layout",
            place: "optional", editKind: "overlay", value: "Overlay",
            stretch: { start: 10, end: 20 }, clipIds: ["screen_0", "inset_0"], overlayClipIds: ["screen_0", "inset_0"],
          }),
        ],
      });
      store.report("t1", {
        you: 0, optional: 1, working: 0, done: 0, threadOrder: 1,
        rows: [
          makeRow({
            key: "c1/0", threadId: "t1", threadOrder: 1, at: 10, label: "Made your camera inset 25% bigger",
            place: "optional", editKind: "reframe", value: "Reframe",
            stretch: { start: 10, end: 20 }, clipIds: ["inset_0"], overlayClipIds: ["inset_0"],
          }),
        ],
      });
      store.report("t2", {
        you: 0, optional: 1, working: 0, done: 0, threadOrder: 2,
        rows: [
          makeRow({
            key: "c2/0", threadId: "t2", threadOrder: 2, at: 10, label: "Zoomed camera inset closer",
            place: "optional", editKind: "zoom", value: "Zoom",
            stretch: { start: 10, end: 20 }, clipIds: ["inset_0"], overlayClipIds: ["inset_0"],
          }),
        ],
      });

      const view = store.view();
      expect(view.optional).toBe(2);
      expect(view.sections.low.map(r => [r.label, r.editKind, r.value, r.members.length])).toEqual([
        ["Zoomed camera inset closer", "zoom", "Zoom", 2],
        ["Screen layout", "overlay", "Overlay", 1],
      ]);
    });

    it("collapses cross-thread active rows for the exact same edit and prefers the substantive flag as lead", () => {
      const store = new RailStore();
      const flagAt = "2026-12-08T23:07:57.907Z";
      const flagEdit = makeEdit("chg_gfx", 0, "Show what engineers do now", 509, 526.5, {
        kind: "graphic",
        previous: [{ changeId: "chg_v1", spot: 0 }],
        elsewhere: true,
        check: "Speaker stays shifted left behind the dark fade and text.",
        recheck: flagAt,
      });
      const ownEdit = makeEdit("chg_gfx", 0, "Show what engineers do now", 509, 526.5, {
        kind: "graphic",
        previous: [{ changeId: "chg_v1", spot: 0 }],
        check: REVISED_CHECK,
      });
      const openFlag = vi.fn();
      const openOwn = vi.fn();
      // Even when the owning revised row is older than the flagging row, the substantive flag leads.
      store.report("t_owner", {
        you: 1, optional: 0, working: 0, done: 0, threadOrder: 0,
        rows: [makeRow({
          key: "chg_gfx/0", threadId: "t_owner", threadOrder: 0, at: 509, label: "Show what engineers do now",
          place: "you", editKind: "graphic", value: "Graphic", version: 2, revised: true, editRef: ownEdit,
          members: [{ threadId: "t_owner", edit: ownEdit }], open: openOwn,
        })],
      });
      store.report("t_flag", {
        you: 1, optional: 0, working: 0, done: 0, threadOrder: 1,
        rows: [makeRow({
          key: "chg_gfx/0", threadId: "t_flag", threadOrder: 1, at: 509, label: "Show what engineers do now",
          place: "you", editKind: "graphic", value: "Graphic", version: 2, revised: false, editRef: flagEdit,
          members: [{ threadId: "t_flag", edit: flagEdit }], open: openFlag,
        })],
      });

      const view = store.view();
      expect(view.need).toBe(1);
      expect(view.sections.you).toHaveLength(1);
      const row = view.sections.you[0]!;
      expect(row.threadId).toBe("t_flag");
      expect(row.version).toBe(2);
      expect(row.revised).toBe(false);
      expect(row.members).toHaveLength(2);
      expect(view.findForEdit("t_owner", ownEdit)).toBe(row);
      expect(view.findForEdit("t_flag", flagEdit)).toBe(row);
      row.open!();
      expect(openFlag).toHaveBeenCalledTimes(1);
      expect(openOwn).not.toHaveBeenCalled();

      // Revising the edit from its owning thread moves the merged row cleanly to Working (out of Needs review).
      store.report("t_owner", {
        you: 0, optional: 0, working: 1, done: 0, threadOrder: 0,
        rows: [makeRow({
          key: "chg_gfx/0", threadId: "t_owner", threadOrder: 0, at: 509, label: "Show what engineers do now",
          place: "working", editKind: "graphic", value: "Graphic", version: 2, word: "Revising…",
          workingTaskIds: ["tsk_rev"], editRef: ownEdit, members: [{ threadId: "t_owner", edit: ownEdit }],
        })],
      });
      const workingView = store.view();
      expect(workingView.need).toBe(0);
      expect(workingView.sections.you).toHaveLength(0);
      expect(workingView.sections.working).toHaveLength(1);
      expect(workingView.sections.working[0]!.workingTaskIds).toEqual(["tsk_rev"]);
    });

    it("collapses cross-thread flagged copies of a non-combinable cut and keeps a single flagged B-roll edit from becoming a multi-shot section", () => {
      const store = new RailStore();
      const cutEdit = makeEdit("chg_cut", 0, "Trimmed pause", 20, 20, { kind: "cut", check: "Check the splice." });
      const cutFlag = makeEdit("chg_cut", 0, "Trimmed pause", 20, 20, { kind: "cut", elsewhere: true, check: "Clipped consonant.", recheck: "2026-12-08T23:00:00Z" });
      const brollEdit = makeEdit("chg_br", 0, "Server rack shot", 40, 44, { kind: "broll", check: REVISED_CHECK });
      const brollFlag = makeEdit("chg_br", 0, "Server rack shot", 40, 44, { kind: "broll", elsewhere: true, check: "Cut ends on a flash frame.", recheck: "2026-12-08T23:01:00Z" });
      store.report("t1", {
        you: 2, optional: 0, working: 0, done: 0, threadOrder: 0,
        rows: [
          makeRow({ key: "chg_cut/0", threadId: "t1", threadOrder: 0, at: 20, label: "Trimmed pause", place: "you", editKind: "cut", combinable: false, editRef: cutEdit, members: [{ threadId: "t1", edit: cutEdit }] }),
          makeRow({ key: "chg_br/0", threadId: "t1", threadOrder: 0, at: 40, label: "Server rack shot", place: "you", editKind: "broll", value: "B-roll", revised: true, stretch: { start: 40, end: 44 }, brollSectionId: "broll:40000:44000", editRef: brollEdit, members: [{ threadId: "t1", edit: brollEdit }] }),
        ],
      });
      store.report("t2", {
        you: 2, optional: 0, working: 0, done: 0, threadOrder: 1,
        rows: [
          makeRow({ key: "chg_cut/0", threadId: "t2", threadOrder: 1, at: 20, label: "Trimmed pause", place: "you", editKind: "cut", combinable: false, editRef: cutFlag, members: [{ threadId: "t2", edit: cutFlag }] }),
          makeRow({ key: "chg_br/0", threadId: "t2", threadOrder: 1, at: 40, label: "Server rack shot", place: "you", editKind: "broll", value: "B-roll", stretch: { start: 40, end: 44 }, brollSectionId: "broll:40000:44000", editRef: brollFlag, members: [{ threadId: "t2", edit: brollFlag }] }),
        ],
      });
      const view = store.view();
      expect(view.need).toBe(2);
      expect(view.sections.you.map(r => [r.label, r.members.length, !!r.continuousBroll])).toEqual([
        ["Trimmed pause", 2, false],
        ["Server rack shot", 2, false],
      ]);
    });

    it("merges unkept substantive checks from all threads surfacing the same edit", () => {
      const store = new RailStore();
      const ownEdit: ThreadEdit = {
        ...makeEdit("chg_gfx", 0, "Show steps", 50, 60, { kind: "graphic", check: "Verify the three bullet labels." }),
      };
      const flagEdit: ThreadEdit = {
        ...makeEdit("chg_gfx", 0, "Show steps", 50, 60, {
          kind: "graphic",
          elsewhere: true,
          check: "Speaker stays shifted left behind the fade.",
          reviewRange: { start: 51, end: 59 },
        }),
      };
      store.report("t1", {
        you: 1, optional: 0, working: 0, done: 0, threadOrder: 0,
        rows: [makeRow({ key: "chg_gfx/0", threadId: "t1", threadOrder: 0, at: 50, label: "Show steps", place: "you", editKind: "graphic", editRef: ownEdit, members: [{ threadId: "t1", edit: ownEdit }] })],
      });
      store.report("t2", {
        you: 1, optional: 0, working: 0, done: 0, threadOrder: 1,
        rows: [makeRow({ key: "chg_gfx/0", threadId: "t2", threadOrder: 1, at: 50, label: "Show steps", place: "you", editKind: "graphic", editRef: flagEdit, members: [{ threadId: "t2", edit: flagEdit }] })],
      });
      const unified = store.view().sections.you[0]!;
      const merged = mergeReviewChecks(ownEdit, unified);
      expect(merged.checks?.map(c => c.check)).toEqual([
        "Verify the three bullet labels.",
        "Speaker stays shifted left behind the fade.",
      ]);
      expect(merged.reviewRange).toEqual({ start: 51, end: 59 });
    });
  });
});

describe("RailStore's cached column", () => {
  const report = (store: RailStore, rows: RailRow[], extra: Partial<Parameters<RailStore["report"]>[1] & object> = {}) =>
    store.report("t1", { you: 0, optional: 0, working: 0, done: 0, threadOrder: 0, rows, ...extra });

  it("keeps the column it built when a request reports the same rows again, and its presses reach the latest closures", () => {
    const store = new RailStore();
    const heard = vi.fn();
    store.subscribe(heard);
    const edit = { changeId: "chg", spot: 0, label: "Zoom in", range: { start: 4, end: 6 }, previous: [] };
    const firstOpen = vi.fn(), firstToggle = vi.fn(), firstSub = vi.fn();
    const rows = (open: () => void, toggle: () => void, sub: () => void, node: string): RailRow[] => [
      makeRow({ key: "chg/0", threadId: "t1", threadOrder: 0, at: 4, label: "Zoom in", place: "you", editRef: edit, open,
        members: [{ threadId: "t1", edit }], nests: [{ key: "chg/0", node }] }),
      makeRow({ key: "call/1", threadId: "t1", threadOrder: 0, at: 9, label: "Pause", place: "done", isCall: true, open, members: [],
        moment: { key: "m", more: "+1", unfolded: true, toggle, subRows: [{ key: "s1", label: "Pause", decided: false, needs: false, asks: false, busy: false,
          revised: false, version: 0, on: false, open: sub, nests: [{ key: "s1", node: `${node} under` }] }] } }),
    ];
    report(store, rows(firstOpen, firstToggle, firstSub, "first"));
    const view = store.view();
    expect(heard).toHaveBeenCalledTimes(1);
    // The same rows, drawn again with new closures and nested nodes: the column is the same object, and nobody is told.
    const open = vi.fn(), toggle = vi.fn(), sub = vi.fn();
    report(store, rows(open, toggle, sub, "second"));
    expect(store.view()).toBe(view);
    expect(heard).toHaveBeenCalledTimes(1);
    // A press on any of its rows reaches what the request reported last.
    const you = view.findByKey("t1:chg/0")!, call = view.findByKey("t1:call/1")!;
    you.open!();
    call.moment!.toggle();
    call.moment!.subRows[0]!.open!();
    expect([open, toggle, sub].map(f => f.mock.calls.length)).toEqual([1, 1, 1]);
    expect([firstOpen, firstToggle, firstSub].map(f => f.mock.calls.length)).toEqual([0, 0, 0]);
    // A nested request under a row is drawn as it was reported last.
    expect(you.nests.map(n => n.node)).toEqual(["second"]);
    expect(call.moment!.subRows[0]!.nests!.map(n => n.node)).toEqual(["second under"]);
  });

  it("builds the column anew when a row changes, or when an edit behind it is a new object with the same words", () => {
    const store = new RailStore();
    const heard = vi.fn();
    store.subscribe(heard);
    const edit = { changeId: "chg", spot: 0, label: "Zoom in", range: { start: 4, end: 6 }, previous: [] };
    const row = (e: typeof edit, label = "Zoom in") => makeRow({ key: "chg/0", threadId: "t1", threadOrder: 0, at: 4, label, place: "done", editRef: e,
      members: [{ threadId: "t1", edit: e }] });
    report(store, [row(edit)]);
    const first = store.view();
    // The same edit, as a new object: the column holds the new one, without telling anyone (nothing it shows changed).
    const again = { ...edit };
    report(store, [row(again)]);
    const second = store.view();
    expect(second).not.toBe(first);
    expect(heard).toHaveBeenCalledTimes(1);
    expect(second.findByKey("t1:chg/0")!.members[0]!.edit).toBe(again);
    expect(second.findByKey("t1:chg/0")!.editRef).toBe(again);
    // New words on the row: built anew, and its readers are told.
    report(store, [row(again, "Zoom in closer")]);
    expect(store.view()).not.toBe(second);
    expect(store.view().findByKey("t1:chg/0")!.label).toBe("Zoom in closer");
    expect(heard).toHaveBeenCalledTimes(2);
  });

  it("gives the same column as one built from scratch", () => {
    const store = new RailStore();
    const rows = Array.from({ length: 30 }, (_, i) => makeRow({ key: `chg/${i}`, threadId: "t1", threadOrder: 0, at: i * 5, label: `Title ${i}`,
      place: i % 3 === 0 ? "you" : i % 3 === 1 ? "optional" : "done", editKind: "graphic" }));
    report(store, rows);
    const cached = store.view();
    report(store, rows.map(r => ({ ...r, open: vi.fn() })));
    expect(store.view()).toBe(cached);
    const fresh = new RailStore();
    report(fresh, rows);
    const strip = (view: ReturnType<RailStore["view"]>) => JSON.parse(JSON.stringify({ sections: view.sections, display: view.display.sections,
      counts: [view.need, view.optional, view.working, view.done, view.forYouRows, view.pastHour] }));
    expect(strip(cached)).toEqual(strip(fresh.view()));
  });
});
