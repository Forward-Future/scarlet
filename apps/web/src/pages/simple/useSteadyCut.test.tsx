// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { emptyTimeline } from "@scarlet/timeline";
import type { ThreadEdit } from "@scarlet/shared";
import { api } from "../../lib/client";
import { useSteadyCut } from "./useSteadyCut";

let root: Root;
let shown: ThreadEdit | undefined;
let reads: Map<string, { arrives(): void; fails(): void }>;

const cut = (version: string, changeId = "chg_a"): ThreadEdit => ({ changeId, spot: 0, label: "Cut", range: { start: 5, end: 5 }, at: 5,
  beforeCut: { version, removed: { start: 5, end: 6 } }, previous: [] });
function View({ edit, base }: { edit?: ThreadEdit; base?: string }) {
  shown = useSteadyCut("prj", edit, edit ? [edit] : [], base, null).edit;
  return null;
}
const show = (edit?: ThreadEdit, base?: string) => act(async () => root.render(<View edit={edit} base={base} />));
const arrives = (version: string) => act(async () => reads.get(version)!.arrives());

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  reads = new Map();
  vi.spyOn(api, "timeline").mockImplementation((_, version) => new Promise((resolve, reject) => {
    reads.set(version!, { arrives: () => resolve({ timeline: { ...emptyTimeline("prj"), version } } as never), fails: () => reject(new Error("offline")) });
  }));
  root = createRoot(document.createElement("div"));
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("keeps the open cut as it was until both the version before it and the one it opens on are in", async () => {
  const was = cut("v1"), next = cut("v2");
  await show(was, "b1");
  await arrives("v1");
  await arrives("b1");
  await show(next, "b2");
  expect(shown).toBe(was);
  await arrives("v2");
  expect(shown).toBe(was);
  await arrives("b2");
  expect(shown).toBe(next);
});

it("moves on when the new version can't be read, so the card can say so", async () => {
  const was = cut("v1"), next = cut("v2");
  await show(was);
  await arrives("v1");
  await show(next);
  expect(shown).toBe(was);
  await act(async () => reads.get("v2")!.fails());
  expect(shown).toBe(next);
});

it("never keeps a cut up for another one, for one the editor rejected, or once it is closed", async () => {
  const was = cut("v1"), other = cut("v2", "chg_b");
  await show(was);
  await arrives("v1");
  await show(other);
  expect(shown).toBe(other);
  await show(was);
  const rejected: ThreadEdit = { ...cut("v3"), rejected: true };
  await show(rejected);
  expect(shown).toBe(rejected);
  await show(undefined);
  expect(shown).toBeUndefined();
});
