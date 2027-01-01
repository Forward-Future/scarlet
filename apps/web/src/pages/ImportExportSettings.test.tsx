// @vitest-environment happy-dom
import { StyleGuideRecord, type KitChoices, type KitImport, type KitPlan, type ProjectSummary } from "@scarlet/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { selectOption } from "../../test/selectOption";
import { api } from "../lib/client";
import { desktop } from "../lib/desktop";
import { dropTargets } from "../lib/dropTargets";
import { ImportExportSettings } from "./ImportExportSettings";

const choices: KitChoices = {
  items: [
    { id: "sk_1", kind: "skill", name: "talking-head", description: "My edit.", selected: true, uses: ["sk_2", "sg_1"], localFiles: true },
    { id: "sk_2", kind: "skill", name: "cuts", selected: true, uses: ["sk_3"] },
    { id: "sk_3", kind: "skill", name: "dialogue-pass", selected: false, uses: [] },
    { id: "sk_4", kind: "skill", name: "podcast", selected: false, uses: ["sk_3"] },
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
  await act(async () => root.render(<ImportExportSettings onChanged={vi.fn()} />));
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
  await press(button("Import…"));
};

const saveWindow = () => {
  const url = vi.spyOn(api, "kitUrl").mockReturnValue("http://engine/api/kits/export");
  vi.spyOn(desktop, "chooseVideoExport").mockResolvedValue({ ticket: 4, path: "/out/Mine.scarlet-kit" });
  const finish = vi.spyOn(desktop, "finishVideoExport").mockResolvedValue("/out/Mine.scarlet-kit");
  return { url, finish };
};

it("counts and saves automatic skills even when their group was never opened", async () => {
  const { url, finish } = saveWindow();
  expect(api.kitChoices).not.toHaveBeenCalled();
  await press(button("Export…"));
  const dialog = document.querySelector("dialog")!;
  expect(dialog.textContent).toContain("3 looks, 3 skills and 1 preference");
  expect(button("1 included automatically").getAttribute("aria-expanded")).toBe("false");
  expect(dialog.textContent).not.toContain("/dialogue-pass");
  await press(button("Save file…"));
  expect(url).toHaveBeenCalledWith({ name: "Mine", items: ["sk_1", "sk_2", "sk_3", "sg_1", "tp_1", "lut_1"], preferences: ["talkingToYou"] });
  expect(finish).toHaveBeenCalledWith(4, "http://engine/api/kits/export");
  expect(el.textContent).toContain("Saved Mine.scarlet-kit");
  // What couldn't go with it, before it is sent on.
  expect(el.textContent).toContain("Gotham");
  expect(el.textContent).toContain("files on this computer that /talking-head mentions");
});

it("shows each look as it looks: the style's preview, the transition's video and the LUT on the editor's footage", async () => {
  await press(button("Export…"));
  const pictures = () => [...document.querySelectorAll("dialog img, dialog video")].map(p => p.getAttribute("src"));
  expect(pictures()).toEqual([expect.stringContaining("sg_1"), expect.stringContaining("tp_1"), expect.stringMatching(/med_1.*teal\.cube/)]);
  expect(button("Choose looks").getAttribute("aria-expanded")).toBe("false");
  await press(button("Choose looks"));
  await press(box("Teal"));
  await press(button("Choose looks"));
  expect(pictures()).toHaveLength(2);
  await press(button("Choose looks"));
  await press(box("Teal"));
  expect(document.querySelector("dialog")!.textContent).toContain("3 looks, 3 skills and 1 preference");
});

it("moves a skill still needed by another choice into the read-only group and folds it again on reopen", async () => {
  await press(button("Export…"));
  box("/cuts").focus();
  await press(box("/cuts"));
  const dialog = document.querySelector("dialog")!;
  expect(document.activeElement).toBe(button("2 included automatically"));
  expect(dialog.textContent).toContain("Used by /talking-head");
  await press(button("2 included automatically"));
  expect(button("2 included automatically").getAttribute("aria-expanded")).toBe("true");
  for (const name of ["/cuts", "/dialogue-pass"]) {
    expect(dialog.textContent).toContain(name);
    expect(box(name)).toBeNull();
  }
  await press(button("Cancel"));
  expect(el.querySelector("input")).toBeNull();
  await press(button("Export…"));
  expect(button("1 included automatically").getAttribute("aria-expanded")).toBe("false");
  expect(box("/cuts").checked).toBe(true);
});

it("counts shared skills once and removes them only after the last workflow is unchecked", async () => {
  await press(button("Export…"));
  const dialog = document.querySelector("dialog")!;
  expect(button("1 unselected skill").getAttribute("aria-expanded")).toBe("false");
  await press(button("1 unselected skill"));
  box("/podcast").focus();
  await press(box("/podcast"));
  expect(document.activeElement).toBe(box("/podcast"));
  expect(dialog.textContent).toContain("3 looks, 4 skills and 1 preference");
  expect(dialog.textContent).toContain("Used by /cuts and /podcast");
  await press(box("/talking-head"));
  await press(box("/cuts"));
  expect(dialog.textContent).toContain("3 looks, 2 skills and 1 preference");
  expect(dialog.textContent).toContain("Used by /podcast");
  await press(box("/podcast"));
  expect(dialog.textContent).toContain("3 looks and 1 preference");
  expect(dialog.textContent).not.toContain("included automatically");
  expect(button("4 unselected skills")).toBeDefined();
});

it("keeps a selected preference accessible and lets the editor include more", async () => {
  vi.mocked(api.kitChoices).mockResolvedValue({ ...choices, preferences: [...choices.preferences].reverse() });
  await press(button("Export…"));
  expect(box("Talking to you").checked).toBe(true);
  expect(button("More preferences").getAttribute("aria-expanded")).toBe("false");
  await press(button("More preferences"));
  await press(box("Checking with you"));
  expect(document.querySelector("dialog")!.textContent).toContain("2 preferences");
});

it("only counts and exports the default style preference when its style goes too", async () => {
  vi.mocked(api.kitChoices).mockResolvedValue({
    items: [
      { id: "sg_2", kind: "style", name: "paper", selected: true, uses: [] },
      ...choices.items.filter(i => i.kind === "style"),
    ],
    defaultStyle: "sg_1",
    preferences: [{ key: "defaultStyle", selected: true }, ...choices.preferences],
  });
  const { url } = saveWindow();
  await press(button("Export…"));
  const dialog = document.querySelector("dialog")!;
  expect(box("Default style").checked).toBe(true);
  expect(dialog.textContent).toContain("2 looks and 2 preferences");
  await press(button("Choose looks"));
  await press(box("@neon"));
  expect(box("Default style").disabled).toBe(true);
  expect(box("Default style").checked).toBe(false);
  expect(dialog.textContent).toContain("1 look and 1 preference");
  await press(button("Save file…"));
  expect(url).toHaveBeenCalledWith({ name: "Mine", items: ["sg_2"], preferences: ["talkingToYou"] });
});

it("leaves Save disabled when the library has nothing to export", async () => {
  vi.mocked(api.kitChoices).mockResolvedValue({ items: [], preferences: [] });
  await press(button("Export…"));
  expect(document.querySelector("dialog")!.textContent).toContain("Nothing chosen");
  expect(button("Save file…").disabled).toBe(true);
});

it("shows what a kit changes before anything does, and keeps both unless told otherwise", async () => {
  const bring = vi.spyOn(api, "importKit").mockResolvedValue({ added: 3, updated: 2 });
  await openKit();
  expect(bring).not.toHaveBeenCalled();
  const dialog = document.querySelector("dialog")!;
  expect(dialog.textContent).toContain("1 already here");
  expect(dialog.textContent).toContain("Gotham");
  await press(button("Import"));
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
  await press(button("Import"));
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
  await press(button("Import…"));
  expect(el.querySelector('[role="alert"]')!.textContent).toContain("isn’t a kit");
  await openKit();
  vi.spyOn(api, "importKit").mockRejectedValue(new Error("That kit changed since you opened it."));
  await press(button("Import"));
  expect(document.querySelector('dialog [role="alert"]')!.textContent).toContain("changed since");
});

it("opens a kit dropped on the page", async () => {
  const inspect = vi.spyOn(api, "inspectKit").mockResolvedValue(plan);
  await act(async () => dropTargets.get(el.querySelector("[data-file-drop]")!)!.drop(["/kits/Matt.scarlet-kit"]));
  expect(inspect).toHaveBeenCalledWith("/kits/Matt.scarlet-kit");
  expect(document.querySelector("dialog")!.textContent).toContain("Import “Matt”");
});

const entry: KitImport = {
  id: "import1", name: "Podcast", createdAt: "2026-12-04T18:00:00Z",
  items: [
    { id: "a", kind: "skill", name: "intro", action: "added", state: "available" },
    { id: "b", kind: "preference", name: "checkIn", action: "updated", state: "available" },
    { id: "c", kind: "style", name: "neon", action: "added", state: "protected", reason: "Edited since import." },
    { id: "d", kind: "skill", name: "outro", action: "added", state: "undone" },
  ],
};

it("loads history only when opened and explains the limit on older imports", async () => {
  const history = vi.spyOn(api, "kitHistory").mockRejectedValueOnce(new Error("Offline")).mockResolvedValue({ imports: [] });
  expect(history).not.toHaveBeenCalled();
  await press(button("Import history"));
  expect(el.textContent).toContain("Offline");
  await press(button("Try again"));
  expect(el.textContent).toContain("Earlier imports");
});

it("confirms only selected changes, protects later work and shows what is left after undo", async () => {
  vi.spyOn(api, "kitHistory").mockResolvedValue({ imports: [entry] });
  const undo = vi.spyOn(api, "undoKitImport").mockResolvedValue({ imports: [{
    ...entry, items: entry.items.map(i => i.id === "b" ? { ...i, state: "undone" } : i),
  }] });
  await press(button("Import history"));
  expect(el.textContent).toContain("Edited since import.");
  expect(box("Remove @neon").disabled).toBe(true);
  expect(box("Remove /outro").disabled).toBe(true);
  expect(button("Undo selected…").disabled).toBe(true);
  const setting = "Restore the previous setting for Checking with you";
  await press(box(setting));
  await press(button("Undo selected…"));
  expect(document.querySelector("dialog")!.textContent).toContain(setting);
  expect(document.querySelector("dialog")!.textContent).not.toContain("Remove /intro");
  await press(button("Cancel"));
  expect(undo).not.toHaveBeenCalled();
  await press(button("Undo selected…"));
  await press(button("Undo changes"));
  expect(undo).toHaveBeenCalledExactlyOnceWith("import1", { items: ["b"] });
  expect(box(setting).disabled).toBe(true);
  expect(box("Remove /intro").disabled).toBe(false);
  expect(el.textContent).toContain("Undid 1 change");
});

it("names anything that must be undone together and checks again if the library has changed", async () => {
  const linked: KitImport = { ...entry, items: entry.items.map(i => i.id === "b" ? { ...i, requires: ["a"] } : i) };
  vi.spyOn(api, "kitHistory").mockResolvedValueOnce({ imports: [linked] }).mockResolvedValue({ imports: [{
    ...linked, items: linked.items.map(i => i.id === "a" ? { ...i, state: "protected", reason: "Changed elsewhere." } : i),
  }] });
  const undo = vi.spyOn(api, "undoKitImport").mockRejectedValue(new Error("Review the updated list."));
  await press(button("Import history"));
  await press(box("Restore the previous setting for Checking with you"));
  expect(el.textContent).toContain("Also select /intro");
  expect(button("Undo selected…").disabled).toBe(true);
  await press(button("Select all"));
  await press(button("Undo selected…"));
  await press(button("Undo changes"));
  expect(undo).toHaveBeenCalledWith("import1", { items: ["a", "b"] });
  expect(el.textContent).toContain("Review the updated list.");
  expect(box("Remove /intro").disabled).toBe(true);
});

it("refreshes an open history after importing", async () => {
  vi.spyOn(api, "kitHistory").mockResolvedValueOnce({ imports: [] }).mockResolvedValue({ imports: [entry] });
  vi.spyOn(api, "importKit").mockResolvedValue({ added: 2, updated: 1 });
  await press(button("Import history"));
  await openKit();
  await press(button("Import"));
  expect(el.textContent).toContain("Podcast");
});

it("names the kind of an item whose description is empty", async () => {
  vi.spyOn(desktop, "pickFile").mockResolvedValue("/kits/Matt.scarlet-kit");
  vi.spyOn(api, "inspectKit").mockResolvedValue({ ...plan, items: [{ id: "g", kind: "style", name: "paper", status: "new", description: "" }] });
  await press(button("Import…"));
  expect(box("@paper").closest("li")!.querySelector(".kit-row-about")!.textContent).toBe("Style");
});
