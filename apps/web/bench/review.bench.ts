// @vitest-environment happy-dom
// pnpm --filter @scarlet/web exec vitest bench --run bench/review.bench.ts
// Measure review data preparation only, without the native window, layout, or decoding.
import { bench, describe } from "vitest";
import { editGroups } from "../src/components/review/threadEditState";
import { listMoments } from "../src/lib/editMoments";
import { RailStore, type RailRow } from "../src/pages/simple/railStore";

const options = { time: 500, iterations: 30 };
const count = 1500;
const edits = Array.from({ length: count }, (_, spot) => {
  const start = spot * 2.4;
  return { changeId: "captions", spot, label: "Caption", range: { start, end: start + 2 }, previous: [] };
});
const cuts = edits.map(edit => ({ ...edit, label: "Cut", at: edit.range.start + 1,
  beforeCut: { version: "original", removed: edit.range } }));
const store = new RailStore();
for (let threadOrder = 0; threadOrder < 30; threadOrder++) {
  const threadId = "request" + threadOrder;
  const rows = edits.slice(threadOrder * 50, (threadOrder + 1) * 50).map((edit): RailRow => {
    const at = edit.range.start, clipIds = ["caption" + edit.spot];
    return {
      key: edit.changeId + "/" + edit.spot, threadId, threadOrder, at, displayAt: at, place: "optional",
      label: edit.label, rawLabel: edit.label, editKind: "text", stretch: edit.range, clipIds, overlayClipIds: clipIds,
      combinable: true, needs: false, asks: false, isAskingCurrent: false, pending: false, busy: false,
      revised: false, decided: false, rejected: false, skipped: false, countsAsNeed: false, hasNeedNest: false,
      on: false, version: 0, logControl: "open-edit", logLabel: "Caption", members: [{ threadId, edit }], nests: [],
    };
  });
  store.report(threadId, { threadOrder, rows });
}

// Change one request after the initial load. Repeating the same report would serve a cached view.
const initial = store.info("request0")!;
let revision = 0;
describe("one hour of edits", () => {
  bench("group 1,500 dialogue cuts for review", () => {
    if (listMoments(cuts).length !== count) throw Error("Missing cut");
  }, options);
  bench("group 1,500 caption edits in one request", () => {
    if (editGroups(edits).length !== count) throw Error("Missing caption");
  }, options);
  bench("rebuild the edits column for 1,500 captions across 30 requests", () => {
    const label = "Caption revision " + ++revision;
    const rows = [{ ...initial.rows[0]!, label, rawLabel: label }, ...initial.rows.slice(1)];
    store.report("request0", { ...initial, rows });
    const view = store.view();
    if (view.sections.low[0]?.label !== label) throw Error("Stale review row");
    if (view.optional !== count || view.sections.low.at(-1)?.at !== edits.at(-1)?.range.start) throw Error("Missing review row");
  }, options);
});
