// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { StyleGuideRecord } from "@scarlet/shared";
import { api } from "../lib/client";
import { commandStyleGuideIds, useStyleGuidesStore } from "./styleGuides";

const guide = { id: "sg_brand", name: "brand", isDefault: false } as StyleGuideRecord;

beforeEach(() => {
  useStyleGuidesStore.setState({ styleGuides: [], status: "idle", error: null });
});
afterEach(() => {
  vi.restoreAllMocks();
});

it("waits for a read of the guides already under way before resolving an @mention", async () => {
  let resolve!: (value: { styleGuides: StyleGuideRecord[] }) => void;
  const read = vi.spyOn(api, "styleGuides").mockImplementation(() => new Promise(r => { resolve = r; }));
  void useStyleGuidesStore.getState().load();
  expect(useStyleGuidesStore.getState().status).toBe("loading");
  const ids = commandStyleGuideIds("use @brand here");
  resolve({ styleGuides: [guide] });
  await expect(ids).resolves.toEqual(["sg_brand"]);
  expect(read).toHaveBeenCalledTimes(1);
});

it("says why when the guides couldn't be read, instead of leaving the @mention off unsaid", async () => {
  vi.spyOn(api, "styleGuides").mockRejectedValue(new Error("The engine isn't answering."));
  await expect(commandStyleGuideIds("use @brand here")).rejects.toThrow("The engine isn't answering.");
  // A list that read fine still leaves an unknown name as plain text.
  vi.mocked(api.styleGuides).mockResolvedValue({ styleGuides: [guide] });
  await expect(commandStyleGuideIds("use @other here")).resolves.toBeUndefined();
});

const style = (name: string, more: Partial<StyleGuideRecord> = {}) => ({ id: `sg_${name}`, name, isDefault: false, ...more }) as StyleGuideRecord;
const listed = () => useStyleGuidesStore.getState().styleGuides;
/** A change to the style alpha that the engine holds, then refuses. */
function refusedChange(body: Parameters<typeof api.updateStyleGuide>[1]) {
  let refuse!: (error: Error) => void;
  vi.spyOn(api, "updateStyleGuide").mockImplementationOnce(() => new Promise((_resolve, reject) => { refuse = reject; }));
  const change = useStyleGuidesStore.getState().update("sg_alpha", body);
  return async () => {
    refuse(new Error("The engine said no."));
    await expect(change).rejects.toThrow("The engine said no.");
  };
}

it("takes back only the change the engine refused, and keeps what else changed while it was out", async () => {
  const { apply, removeLocal } = useStyleGuidesStore.getState();
  useStyleGuidesStore.setState({ styleGuides: [style("alpha"), style("beta"), style("gamma")] });
  const refuse = refusedChange({ name: "beta" });
  expect(listed().map(g => g.name)).toEqual(["beta", "beta", "gamma"]);
  apply(style("beta", { instructions: "Bolder titles." }));
  removeLocal("sg_gamma");
  apply(style("delta"));
  await refuse();
  expect(listed()).toEqual([style("alpha"), style("beta", { instructions: "Bolder titles." }), style("delta")]);
});

it("gives the default back when taking it over is refused, and never puts an older copy over a newer one", async () => {
  const { apply, load } = useStyleGuidesStore.getState();
  const before = [style("beta", { isDefault: true }), style("alpha")];
  useStyleGuidesStore.setState({ styleGuides: before });
  const refuse = refusedChange({ isDefault: true });
  expect(listed()).toEqual([style("alpha", { isDefault: true }), style("beta")]);
  await refuse();
  expect(listed()).toEqual(before);

  // Scarlet saved the same style while its new name was out.
  const refuseName = refusedChange({ name: "beta" });
  apply(style("alpha", { instructions: "Bolder titles." }));
  await refuseName();
  expect(listed()).toEqual([before[0], style("alpha", { instructions: "Bolder titles." })]);

  // A read of the list that was already under way doesn't bring the refused name back.
  let answer!: (read: { styleGuides: StyleGuideRecord[] }) => void;
  vi.spyOn(api, "styleGuides").mockImplementation(() => new Promise(resolve => { answer = resolve; }));
  const reading = load();
  await refusedChange({ name: "beta" })();
  answer({ styleGuides: before });
  await reading;
  expect(listed().map(g => g.name)).toEqual(["beta", "alpha"]);
});
