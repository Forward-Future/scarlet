// @vitest-environment happy-dom
import { StyleGuideRecord, type KitChoices, type KitPlan, type ProjectSummary } from "@scarlet/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { selectOption } from "../../test/selectOption";
import { api } from "../lib/client";
import { desktop } from "../lib/desktop";
import { dropTargets } from "../lib/dropTargets";
import { KitsPage } from "./KitsPage";

const choices: KitChoices = {
  items: [
    { id: "sk_1", kind: "skill", name: "talking-head", description: "My edit.", selected: true, uses: ["sk_2", "sg_1"], localFiles: true },
    { id: "sk_2", kind: "skill", name: "cuts", selected: true, uses: [] },
    { id: "sk_3", kind: "skill", name: "dialogue-pass", selected: false, uses: [] },
    { id: "sg_1", kind: "style", name: "neon", selected: true, uses: [], fonts: ["Gotham"] },
    { id: "tp_1", kind: "transition", name: "Stepped wipe", selected: true, uses: [] },
    { id: "lut_1", kind: "lut", name: "Teal", selected: true, uses: [] },
  ],
  preferences: [{ key: "talkingToYou", selected: true }, { key: "checkIn", selected: false }],
};
const plan: KitPlan = {
  name: "Matt", digest: "d1", missingFonts: ["Gotham"],
  items: [
    { id: "a", kind: "skill", name: "cuts", status: "conflict", mine: "One.\nTwo.\nThree.\nFour.\nBarely cut.", theirs: "One.\nTwo.\nThree.\nFour.\nCut tight." },
    { id: "b", kind: "style", name: "neon", status: "conflict", mine: "Dim.", theirs: "Bright." },
    { id: "c", kind: "skill", name: "dialogue-pass", status: "conflict", stock: true, mine: "Stock.", theirs: "Custom." },
    { id: "d", kind: "skill", name: "intro", status: "update", mine: "One.", theirs: "Two." },
    { id: "e", kind: "lut", name: "Teal", status: "new" },
    { id: "f", kind: "skill", name: "outro", status: "same" },
  ],
  preferences: [
    { key: "talkingToYou", mine: "Short.", theirs: "Shorter.", selected: false },
    { key: "checkIn", mine: "Balanced", theirs: "More", selected: true },
  ],
};

let el: HTMLDivElement, root: Root;
beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(api, "skills").mockResolvedValue({ skills: [] });
  vi.spyOn(api, "styleGuides").mockResolvedValue({ styleGuides: [StyleGuideRecord.parse({ id: "sg_1", name: "neon", preview: { updatedAt: "2026-12-01T00:00:00.000Z", width: 640, height: 360 } })] });
  vi.spyOn(api, "styleGuidePreviewUrl").mockImplementation(id => `http://engine/styles/${id}`);
  vi.spyOn(api, "transitionPackMediaUrl").mockImplementation(id => `http://engine/transitions/${id}`);
  vi.spyOn(api, "luts").mockResolvedValue({ luts: [{ id: "lut_1", name: "Teal", fileName: "teal.cube", path: "teal.cube", createdAt: "" }] });
  vi.spyOn(api, "projects").mockResolvedValue({ projects: [{ poster: { mediaId: "med_1", time: 2 } } as ProjectSummary] });
  vi.spyOn(api, "frameUrl").mockImplementation((id, _t, _w, lut) => `http://engine/media/${id}?lut=${lut}`);
  vi.spyOn(api, "kitChoices").mockResolvedValue(choices);
  el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root.render(<KitsPage />));
});
afterEach(async () => {
  await act(async () => root.unmount());
  el.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const button = (name: string, within: ParentNode = document) =>
  [...within.querySelectorAll("button")].find(b => (b.getAttribute("aria-label") ?? b.textContent)!.trim() === name)!;
const press = (target: HTMLElement) => act(async () => target.click());
const box = (name: string) => (document.querySelector("dialog") ?? document).querySelector<HTMLInputElement>(`input[type="checkbox"][aria-label="${name}"]`)!;
const select = (name: string) => document.querySelector<HTMLButtonElement>(`[role="combobox"][aria-label="${name}"]`)!;
const openKit = async () => {
  vi.spyOn(desktop, "pickFile").mockResolvedValue("/kits/Matt.scarlet-kit");
  vi.spyOn(api, "inspectKit").mockResolvedValue(plan);
  await press(button("Open it…"));
};

it("says what goes in the kit, and saves it as named in the Save window", async () => {
  const url = vi.spyOn(api, "kitUrl").mockReturnValue("http://engine/api/kits/export");
  vi.spyOn(desktop, "chooseVideoExport").mockResolvedValue({ ticket: 4, path: "/out/Mine.scarlet-kit" });
  const finish = vi.spyOn(desktop, "finishVideoExport").mockResolvedValue("/out/Mine.scarlet-kit");
  expect(el.textContent).toContain("3 looks, 2 skills and 1 preference");
  expect(el.querySelector("input")).toBeNull();
  await press(button("Save kit…"));
  expect(url).toHaveBeenCalledWith({ name: "Mine", items: ["sk_1", "sk_2", "sg_1", "tp_1", "lut_1"], preferences: ["talkingToYou"] });
  expect(finish).toHaveBeenCalledWith(4, "http://engine/api/kits/export");
  expect(el.textContent).toContain("Saved Mine.scarlet-kit");
  // What couldn't go with it, before it is sent on.
  expect(el.textContent).toContain("Gotham");
  expect(el.textContent).toContain("files on this computer that /talking-head mentions");
});

it("shows each look as it looks: the style's preview, the transition's video and the LUT on the editor's footage", async () => {
  const pictures = () => [...el.querySelectorAll("img, video")].map(p => p.getAttribute("src"));
  expect(pictures()).toEqual([expect.stringContaining("sg_1"), expect.stringContaining("tp_1"), expect.stringMatching(/med_1.*teal\.cube/)]);
  await press(button("Change"));
  await press(box("Teal"));
  expect(pictures()).toHaveLength(2);
});

it("lets the editor change what goes in, and keeps what a chosen item uses", async () => {
  await press(button("Change"));
  await press(box("/cuts"));
  expect(box("/cuts").checked).toBe(true);
  expect(box("/cuts").closest("li")!.textContent).toContain("Used by /talking-head");
  await press(box("/talking-head"));
  expect(box("/cuts").checked).toBe(false);
  await press(box("Talking to you"));
  expect(el.textContent).toContain("3 looks");
  expect(el.textContent).not.toContain("1 preference");
  await press(button("Done"));
  expect(el.querySelector("input")).toBeNull();
});

it("shows what a kit changes before anything does, and keeps both unless told otherwise", async () => {
  const bring = vi.spyOn(api, "importKit").mockResolvedValue({ added: 3, updated: 2 });
  await openKit();
  expect(bring).not.toHaveBeenCalled();
  const dialog = document.querySelector("dialog")!;
  expect(dialog.textContent).toContain("1 already here");
  expect(dialog.textContent).toContain("Gotham");
  await press(button("Bring in"));
  expect(bring).toHaveBeenCalledWith({
    path: "/kits/Matt.scarlet-kit", digest: "d1",
    // The one Scarlet came with has nothing of the editor's in it to keep.
    choices: { a: "add", b: "add", c: "replace", d: "replace", e: "add" },
    preferences: { checkIn: "replace" },
  });
  expect(document.querySelector("dialog")).toBeNull();
  expect(el.textContent).toContain("3 added, 2 updated");
});

it("settles every conflict at once or one at a time", async () => {
  const bring = vi.spyOn(api, "importKit").mockResolvedValue({ added: 0, updated: 0 });
  await openKit();
  await press(button("Replace mine"));
  await act(async () => selectOption(select("/cuts"), "Skip"));
  await press(box("Teal"));
  await press(box("/intro"));
  await act(async () => selectOption(select("Talking to you"), "Add to mine"));
  await press(button("Bring in"));
  expect(bring).toHaveBeenCalledWith(expect.objectContaining({
    choices: { a: "skip", b: "replace", c: "replace", d: "skip", e: "skip" }, preferences: { talkingToYou: "append", checkIn: "replace" },
  }));
});

it("shows both versions of a conflict side by side", async () => {
  await openKit();
  await press(button("Compare /cuts"));
  const dialog = document.querySelector("dialog")!;
  expect(dialog.querySelector("del")!.textContent).toContain("Barely");
  expect(dialog.querySelector("ins")!.textContent).toContain("Cut");
  // Only what differs, with the lines around it.
  expect(dialog.querySelector(".kit-diff")!.textContent).toContain("Three.");
  expect(dialog.querySelector(".kit-diff")!.textContent).not.toContain("Two.");
});

it("says why a kit couldn't be opened or brought in", async () => {
  vi.spyOn(desktop, "pickFile").mockResolvedValue("/x.zip");
  vi.spyOn(api, "inspectKit").mockRejectedValueOnce(new Error("That file isn’t a kit Scarlet can read."));
  await press(button("Open it…"));
  expect(el.querySelector('[role="alert"]')!.textContent).toContain("isn’t a kit");
  await openKit();
  vi.spyOn(api, "importKit").mockRejectedValue(new Error("That kit changed since you opened it."));
  await press(button("Bring in"));
  expect(document.querySelector('dialog [role="alert"]')!.textContent).toContain("changed since");
});

it("opens a kit dropped on the page", async () => {
  const inspect = vi.spyOn(api, "inspectKit").mockResolvedValue(plan);
  await act(async () => dropTargets.get(el.querySelector("[data-file-drop]")!)!.drop(["/kits/Matt.scarlet-kit"]));
  expect(inspect).toHaveBeenCalledWith("/kits/Matt.scarlet-kit");
  expect(document.querySelector("dialog")!.textContent).toContain("Bring in “Matt”");
});
