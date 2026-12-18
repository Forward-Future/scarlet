// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { StyleGuideColorAdjustments, type StyleGuideGraphic, type StyleGuideRecord, type StyleGuideShot, type StyleGuideSound, type StyleGuideTransition } from "@scarlet/shared";
import { api } from "../../lib/client";
import { clearStyleSoundWaveformCache, SOUND_WAVEFORM_BARS } from "./soundWaveform";
import type { StyleSoundPlayer } from "./stageAudio";
import { StyleStage } from "./StyleStage";

let root: Root;
let container: HTMLDivElement;
const now = "2026-11-29T12:00:00.000Z";
const push: StyleGuideTransition = { id: "tr_push", name: "Section push", type: "push", duration: 0.4, direction: "left", soundId: "sfx_pop", usageRule: "Between chapters", isDefault: true };
const fade: StyleGuideTransition = { id: "tr_fade", name: "Soft fade", type: "dissolve", duration: 0.5, direction: "left", soundId: "builtin:airy-slide", usageRule: "", isDefault: false };
const pop: StyleGuideSound = { id: "sfx_pop", name: "Subtle pop", source: "builtin", builtInId: "subtle-pop", volumeDb: -12, duration: 0.2, usageRule: "Lower thirds" };
const hit: StyleGuideSound = { id: "sfx_hit", name: "Big hit", source: "asset", assetId: "ast_hit", volumeDb: -14, usageRule: "" };
const colorLook = {
  name: "Warm studio", notes: "Keep skin natural.", lutAssetId: "ast_lut", lutName: "Kodak 2383.cube",
  adjustments: StyleGuideColorAdjustments.parse({ exposure: 0.5, warmth: -0.3 }),
};
const base: StyleGuideRecord = {
  id: "sg_main", name: "channel-brand", description: "Dark editorial kit", instructions: "", isDefault: false,
  assets: [{ id: "ast_hit", name: "big_hit.wav", size: 1024, mime: "audio/wav", createdAt: now }],
  transitions: [push, fade], graphics: [], sounds: [pop, hit], colorLook, createdAt: now, updatedAt: now,
};
const empty: StyleGuideRecord = { ...base, description: "", transitions: [], graphics: [], sounds: [], colorLook: undefined };

let player: StyleSoundPlayer;
type Props = Parameters<typeof StyleStage>[0];
let onSave: ReturnType<typeof vi.fn<Props["onSave"]>>;
let onGuideUpdated: ReturnType<typeof vi.fn<Props["onGuideUpdated"]>>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "requestAnimationFrame", "cancelAnimationFrame", "performance"] });
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} }));
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  player = { playingId: null, progress: 0, play: vi.fn(), stop: vi.fn() };
  onSave = vi.fn(async () => {});
  onGuideUpdated = vi.fn();
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  clearStyleSoundWaveformCache();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const show = (props: Partial<Props> = {}) =>
  act(async () => root.render(
    <StyleStage guide={base} disabled={false} player={player} graphics={<div className="graphics">Graphics preview</div>} onSave={onSave} onGuideUpdated={onGuideUpdated} {...props} />,
  ));
const byLabel = (label: string) => container.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!;
const rows = () => [...container.querySelectorAll<HTMLElement>(".sg-item-list > li")];
const groups = () => [...container.querySelectorAll<HTMLElement>(".sg-item-group")].map(g => [g.querySelector("h3")!.textContent, ...[...g.querySelectorAll(".sg-item-name")].map(n => n.textContent)]);
const row = (name: string) => rows().find(li => li.querySelector(".sg-item-name")?.textContent === name)!;
const press = (name: string) => act(async () => row(name).querySelector<HTMLButtonElement>(".sg-item-main")!.click());
const chips = (name: string) => [...row(name).querySelectorAll(".sg-meta-chip, .style-guide-default-badge")].map(c => c.textContent?.trim());
const rules = (name: string) => [...row(name).querySelectorAll(".sg-item-rule")].map(r => r.textContent);
const picture = () => container.querySelector(".style-guide-preview-stage")!;
const advance = (ms: number) => act(async () => { vi.advanceTimersByTime(ms); });
const alert = () => container.querySelector('[role="alert"]')?.textContent;
const hint = () => container.querySelector(".sg-stage-hint")!.textContent;
const dialog = () => container.querySelector("dialog");
const inDialog = (text: string) => [...dialog()!.querySelectorAll<HTMLButtonElement>("button:not([data-close])")].find(b => b.textContent?.trim() === text)!;
/** A row's ×, then Remove in the dialog that asks first. */
async function remove(name: string) {
  await act(async () => byLabel(`Remove ${name}`).click());
  await act(async () => inDialog("Remove").click());
}

it("shows the graphics over one list of the style's transitions, sounds and color look, with no tabs and nothing to fill in", async () => {
  await show();
  expect(picture().querySelector(".graphics")).not.toBeNull();
  expect(picture().textContent).toContain("Dark editorial kit");
  expect(rows().map(li => li.querySelector(".sg-item-name")!.textContent)).toEqual(["Section push", "Soft fade", "Subtle pop", "Big hit", "Warm studio"]);
  // Only the list scrolls: the picture sits outside it, so it stays in view however long the list is.
  const list = container.querySelector(".sg-stage-list")!;
  expect(list.querySelectorAll(".sg-item-group")).toHaveLength(3);
  expect(list.contains(container.querySelector(".sg-stage-hint"))).toBe(true);
  expect(list.contains(picture())).toBe(false);
  // Each kind sits under its own quiet heading, which says the kind so the rows don't.
  expect(groups()).toEqual([["Transitions", "Section push", "Soft fade"], ["Sounds", "Subtle pop", "Big hit"], ["Color look", "Warm studio"]]);
  // The list stands beside (or under) the picture in its own column, and each heading says how many its kind holds.
  const side = container.querySelector(".sg-stage-side")!;
  expect(side.contains(list)).toBe(true);
  expect(side.contains(picture())).toBe(false);
  expect(container.querySelector(".sg-stage-shell")!.classList.contains("has-list")).toBe(true);
  expect([...container.querySelectorAll(".sg-item-group-count")].map(c => c.textContent)).toEqual(["2", "2", "1"]);
  // A row's name sits on its own line, with Default beside it, and its facts on the quiet line under it.
  expect(row("Section push").querySelector(".sg-item-title-line .style-guide-default-badge")?.textContent).toBe("Default");
  expect([...row("Section push").querySelectorAll(".sg-item-meta .sg-meta-chip")].map(c => c.textContent?.trim())).toEqual(["Push left · 0.40s", "Subtle pop"]);
  expect(chips("Section push")).toEqual(["Default", "Push left · 0.40s", "Subtle pop"]);
  expect(rules("Section push")).toEqual(["Between chapters"]);
  expect(chips("Soft fade")).toEqual(["Dissolve · 0.50s", "Airy slide"]);
  expect(rules("Soft fade")).toEqual([]);
  expect(chips("Subtle pop")).toEqual(["0.20s · −12 dB"]);
  expect(rules("Subtle pop")).toEqual(["Lower thirds"]);
  // A sound whose length isn't known leaves it out.
  expect(chips("Big hit")).toEqual(["−14 dB"]);
  expect(chips("Warm studio")).toEqual(["Kodak 2383.cube"]);
  expect(rules("Warm studio")).toEqual(["Keep skin natural."]);
  expect(hint()).toBe("To add or change anything, ask Scarlet in the chat or drop a file.");
  expect(container.querySelectorAll('[role="tab"], input, select, textarea')).toHaveLength(0);
  expect([...container.querySelectorAll("button")].every(
    b => b.classList.contains("sg-item-main") || b.classList.contains("sg-backdrop-btn") || b.getAttribute("aria-label")?.startsWith("Remove "),
  )).toBe(true);
});

it("says where a style's transitions, sounds and color look come from when it has none", async () => {
  await show({ guide: empty });
  expect(container.querySelector(".sg-item-list")).toBeNull();
  expect(container.querySelector(".sg-stage-shell")!.classList.contains("has-list")).toBe(false);
  expect(container.querySelector(".style-guide-preview-caption")).toBeNull();
  expect(hint()).toBe("Shots you keep, transitions, graphics, sounds and a color look show here once this style has them. Ask Scarlet in the chat or drop a file.");
  await show({ guide: null });
  expect(picture().querySelector(".graphics")).not.toBeNull();
  expect(container.querySelector(".sg-item-list")).toBeNull();
});

it("lists the shots kept from videos first, shows one whole on a press, and asks before taking it out", async () => {
  const shot = (id: string, name: string, when: string, pictureAssetId?: string): StyleGuideShot => ({
    id, name, when, layers: [], duration: 8, canvas: { width: 1920, height: 1080 }, ...(pictureAssetId && { pictureAssetId }),
  });
  const beside = shot("shot_card", "Me beside a card", "when a post or a page backs up what I'm saying", "sga_still");
  const corner = shot("shot_corner", "Page with me in the corner", "");
  await show({ guide: { ...base, shots: [beside, corner] } });
  expect(groups()[0]).toEqual(["Shots", "Me beside a card", "Page with me in the corner"]);
  expect(rules("Me beside a card")).toEqual(["When a post or a page backs up what I'm saying"]);
  expect(rules("Page with me in the corner")).toEqual([]);
  const src = row("Me beside a card").querySelector("img")!.getAttribute("src")!;
  expect(src).toContain("sg_main");
  expect(src).toContain("sga_still");
  // A press shows it whole in the viewer, under its name.
  await press("Me beside a card");
  expect(picture().querySelector<HTMLImageElement>(".sg-shot-stage img")!.getAttribute("src")).toBe(src);
  expect(picture().querySelector(".sg-viewer-showing")!.textContent).toBe("Me beside a card");
  expect(row("Me beside a card").classList.contains("is-active")).toBe(true);
  // One with no still says so instead of showing an empty frame.
  await press("Page with me in the corner");
  expect(picture().querySelector(".sg-shot-stage")!.textContent).toBe("This shot has no picture. It still works in videos.");
  // Its × asks first, and takes out that one alone.
  await act(async () => byLabel("Remove Me beside a card").click());
  expect(dialog()!.textContent).toContain("Videos already edited keep it.");
  expect(onSave).not.toHaveBeenCalled();
  await act(async () => inDialog("Remove").click());
  expect(onSave).toHaveBeenCalledExactlyOnceWith({ shots: [corner] });
});

it("plays a transition in the picture with its sound, then goes back to the graphics", async () => {
  await show();
  const showing = () => picture().querySelector(".sg-viewer-showing")!.textContent;
  expect(showing()).toBe("Overview");
  await press("Section push");
  // The viewer says what the picture shows.
  expect(showing()).toBe("Section push");
  expect(picture().querySelector(".sg-ab-stage")).not.toBeNull();
  expect(picture().querySelector(".graphics")).toBeNull();
  expect(row("Section push").classList.contains("is-active")).toBe(true);
  await advance(250);
  expect(player.play).toHaveBeenCalledExactlyOnceWith("sfx_pop");
  // The sound is the transition's: the sound's own row isn't lit by it.
  await show({ player: { ...player, playingId: "sfx_pop" } });
  expect(row("Subtle pop").classList.contains("is-active")).toBe(false);
  await advance(400 + 700 + 100);
  expect(picture().querySelector(".sg-ab-stage")).toBeNull();
  expect(picture().querySelector(".graphics")).not.toBeNull();
  expect(row("Section push").classList.contains("is-active")).toBe(false);
  expect(showing()).toBe("Overview");
});

it("sets the picture in a viewer, lit by the style's own preview, that says a click shows the overview full size", async () => {
  await show();
  // With no preview picture there is no light behind it, and no word about full size.
  expect(picture().classList.contains("sg-viewer")).toBe(true);
  expect(picture().querySelector(".sg-viewer-glow")).toBeNull();
  expect(picture().querySelector(".sg-viewer-tip")).toBeNull();
  // The description and the preview footage sit at the viewer's foot, under the picture.
  const foot = picture().querySelector(".sg-viewer-foot")!;
  expect(foot.querySelector(".style-guide-preview-caption")!.textContent).toBe("Dark editorial kit");
  expect(foot.querySelector(".sg-backdrop-bar")).not.toBeNull();
  expect(picture().querySelector(".sg-viewer-frame .graphics")).not.toBeNull();
  await show({ glowUrl: "http://engine/preview.png", zoomable: true });
  const glow = picture().querySelector<HTMLImageElement>(".sg-viewer-glow")!;
  expect(glow.getAttribute("src")).toBe("http://engine/preview.png");
  expect(glow.getAttribute("aria-hidden")).toBe("true");
  expect(picture().querySelector(".sg-viewer-tip")!.textContent).toBe("Click the picture to see it full size");
  // Only the overview opens full size, so the word goes while something else is in the picture.
  await press("Warm studio");
  expect(picture().querySelector(".sg-viewer-showing")!.textContent).toBe("Warm studio");
  expect(picture().querySelector(".sg-viewer-tip")).toBeNull();
});

it("plays a sound on a press, replays on a second press without deselecting, and stops when clicking outside", async () => {
  await show();
  await press("Subtle pop");
  expect(player.play).toHaveBeenCalledExactlyOnceWith("sfx_pop");
  expect(picture().querySelector(".graphics")).not.toBeNull();
  await show({ player: { ...player, playingId: "sfx_pop" } });
  expect(row("Subtle pop").classList.contains("is-active")).toBe(true);
  expect(row("Subtle pop").querySelector(".sg-item-main")!.getAttribute("title")).toBe("Play this sound");
  await press("Subtle pop");
  expect(player.stop).not.toHaveBeenCalled();
  expect(player.play).toHaveBeenCalledTimes(2);
  expect(row("Subtle pop").classList.contains("is-active")).toBe(true);
  // Clicking outside of an item stops and deselects it.
  await act(async () => container.querySelector<HTMLElement>(".sg-stage-list")!.click());
  expect(player.stop).toHaveBeenCalledTimes(1);
  await show();
  expect(row("Subtle pop").classList.contains("is-active")).toBe(false);
  await press("Subtle pop");
  expect(player.play).toHaveBeenCalledTimes(3);
});

it("shows the color look before and after in the picture, keeps it selected on a second press, and deselects only when clicking outside", async () => {
  await show();
  await press("Warm studio");
  expect(picture().querySelector(".sg-color-stage")).not.toBeNull();
  expect(picture().querySelector(".graphics")).toBeNull();
  expect(row("Warm studio").classList.contains("is-active")).toBe(true);
  expect(row("Warm studio").querySelector(".sg-item-main")!.getAttribute("aria-pressed")).toBe("true");
  expect(rules("Warm studio")).toEqual(["Keep skin natural.", "Exposure +0.50 EV · Warmth -30"]);
  // A second click on the same item does not deselect it.
  await press("Warm studio");
  expect(picture().querySelector(".sg-color-stage")).not.toBeNull();
  expect(row("Warm studio").classList.contains("is-active")).toBe(true);
  expect(row("Warm studio").querySelector(".sg-item-main")!.getAttribute("aria-pressed")).toBe("true");
  // Clicking or dragging out from the before/after slider keeps the look selected.
  const colorStage = picture().querySelector<HTMLElement>(".sg-color-stage")!;
  await act(async () => {
    colorStage.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    container.querySelector<HTMLElement>(".sg-stage-shell")!.click();
  });
  expect(picture().querySelector(".sg-color-stage")).not.toBeNull();
  // A transition takes the picture while it plays, and the look has it back after.
  await press("Soft fade");
  expect(picture().querySelector(".sg-ab-stage")).not.toBeNull();
  expect(picture().querySelector(".sg-color-stage")).toBeNull();
  await advance(250 + 500 + 700 + 100);
  expect(picture().querySelector(".sg-color-stage")).not.toBeNull();
  // Clicking outside of an item deselects it and returns to the default preview.
  await act(async () => container.querySelector<HTMLElement>(".sg-item-group-name")!.click());
  expect(picture().querySelector(".graphics")).not.toBeNull();
  expect(rules("Warm studio")).toEqual(["Keep skin natural."]);
  expect(row("Warm studio").querySelector(".sg-item-main")!.getAttribute("aria-pressed")).toBe("false");
});

it("goes back to the graphics when the look it was showing is taken out of the style elsewhere", async () => {
  await show();
  await press("Warm studio");
  await show({ guide: { ...base, colorLook: undefined } });
  expect(picture().querySelector(".graphics")).not.toBeNull();
  // A kind the style has none of has no heading.
  expect(groups().map(g => g[0])).toEqual(["Transitions", "Sounds"]);
  // A look saved later isn't shown until it is pressed.
  await show();
  expect(picture().querySelector(".graphics")).not.toBeNull();
  // A look with no name of its own still has a row.
  await show({ guide: { ...base, colorLook: { ...colorLook, name: "", lutName: undefined } } });
  expect(chips("Camera look")).toEqual([]);
});

it("removes a transition, handing the default to the first one left", async () => {
  await show();
  await remove("Soft fade");
  expect(onSave).toHaveBeenLastCalledWith({ transitions: [push] });
  await remove("Section push");
  expect(onSave).toHaveBeenLastCalledWith({ transitions: [{ ...fade, isDefault: true }] });
  await show({ guide: { ...base, transitions: [push] } });
  await remove("Section push");
  expect(onSave).toHaveBeenLastCalledWith({ transitions: [] });
});

it("removes a starter sound with its pairing on any transition, in one save, stopping it if it's playing", async () => {
  player = { ...player, playingId: "sfx_pop" };
  await show();
  await act(async () => byLabel("Remove Subtle pop").click());
  expect(player.stop).toHaveBeenCalledTimes(1);
  expect(onSave).toHaveBeenCalledExactlyOnceWith({ sounds: [hit], transitions: [{ ...push, soundId: undefined }, fade] });
  // A sound no transition uses is saved on its own.
  onSave.mockClear();
  await show({ guide: { ...base, transitions: [fade] } });
  await act(async () => byLabel("Remove Subtle pop").click());
  expect(onSave).toHaveBeenCalledExactlyOnceWith({ sounds: [hit] });
});

it("removes an uploaded sound by deleting its file, and says why when it can't", async () => {
  const del = vi.spyOn(api, "deleteStyleGuideAsset").mockResolvedValueOnce({ styleGuide: { ...base, assets: [], sounds: [pop] } });
  await show();
  await remove("Big hit");
  expect(del).toHaveBeenCalledWith("sg_main", "ast_hit");
  expect(onGuideUpdated).toHaveBeenCalledWith({ ...base, assets: [], sounds: [pop] });
  expect(onSave).not.toHaveBeenCalled();
  del.mockRejectedValueOnce(new Error("File is in use"));
  await remove("Big hit");
  expect(alert()).toBe("File is in use");
});

it("keeps a picture's file while another graphic's page links it, however the path is written", async () => {
  const del = vi.spyOn(api, "deleteStyleGuideAsset").mockResolvedValue({ styleGuide: base });
  const bug: StyleGuideGraphic = { id: "gfx_bug", name: "Corner bug", kind: "overlay", assetId: "ast_logo", editableText: false, usageRule: "" };
  const lowerThird = (link: string): StyleGuideGraphic => ({ id: "gfx_lt", name: "Lower third", kind: "graphic", html: `<img src="${link}">`, editableText: true, usageRule: "" });
  for (const link of [
    "/Users/editor/style-guides/sg_main/assets/ast_logo/brand%20logo.png",
    "file:///C:/Users/editor/style-guides/sg_main/assets/ast_logo/logo.png",
    "C:\\Users\\editor\\style-guides\\sg_main\\assets\\ast_logo\\logo.png",
  ]) {
    onSave.mockClear();
    await show({ guide: { ...base, graphics: [bug, lowerThird(link)] } });
    await act(async () => byLabel("Remove Corner bug").click());
    const asked = dialog()!.querySelector(".text-muted")?.textContent;
    await act(async () => inDialog("Remove").click());
    expect(del).not.toHaveBeenCalled();
    expect(onSave).toHaveBeenCalledExactlyOnceWith({ graphics: [lowerThird(link)] });
    expect(asked).toBe("Scarlet takes this graphic out of this style. Videos already edited keep it. This cannot be undone.");
  }
  // A page that links another of the style's files doesn't hold on to this one.
  await show({ guide: { ...base, graphics: [bug, lowerThird("/Users/editor/style-guides/sg_main/assets/ast_photo/photo.png")] } });
  await remove("Corner bug");
  expect(del).toHaveBeenCalledExactlyOnceWith("sg_main", "ast_logo");
});

it("removes only the sound it was asked to when something else in the style uses the same file", async () => {
  const del = vi.spyOn(api, "deleteStyleGuideAsset").mockResolvedValue({ styleGuide: base });
  const soft: StyleGuideSound = { ...hit, id: "sfx_soft", name: "Soft hit", volumeDb: -20 };
  const chapter: StyleGuideTransition = { ...push, soundId: hit.id };
  await show({ guide: { ...base, sounds: [soft, hit], transitions: [chapter, fade] } });
  await act(async () => byLabel("Remove Soft hit").click());
  const asked = dialog()!.querySelector(".text-muted")?.textContent;
  await act(async () => inDialog("Remove").click());
  expect(del).not.toHaveBeenCalled();
  expect(onSave).toHaveBeenLastCalledWith({ sounds: [hit] });
  expect(asked).toBe("Scarlet takes this sound out of this style. This cannot be undone.");
  // The one a transition plays goes with that pairing, and the other keeps the file.
  await remove("Big hit");
  expect(onSave).toHaveBeenLastCalledWith({ sounds: [soft], transitions: [{ ...chapter, soundId: undefined }, fade] });
  // A graphic can play the file too, even one that happens to go by the sound's id.
  const sting: StyleGuideGraphic = { id: hit.id, name: "Logo sting", kind: "sting", assetId: "ast_hit", editableText: false, usageRule: "" };
  await show({ guide: { ...base, graphics: [sting] } });
  await remove("Big hit");
  expect(onSave).toHaveBeenLastCalledWith({ sounds: [pop] });
  await remove("Logo sting");
  expect(onSave).toHaveBeenLastCalledWith({ graphics: [] });
  // So can the color look.
  await show({ guide: { ...base, colorLook: { ...colorLook, lutAssetId: "ast_hit" } } });
  await remove("Big hit");
  expect(onSave).toHaveBeenLastCalledWith({ sounds: [pop] });
  expect(del).not.toHaveBeenCalled();
});

it("removes the color look, and goes back to the graphics if it was showing", async () => {
  await show();
  await press("Warm studio");
  await act(async () => byLabel("Remove Warm studio").click());
  expect(onSave).toHaveBeenCalledExactlyOnceWith({ colorLook: null });
  expect(picture().querySelector(".graphics")).not.toBeNull();
});

it("says why a removal wasn't saved, and takes it on the next press", async () => {
  onSave.mockRejectedValueOnce(new Error("Engine is offline"));
  await show();
  await remove("Soft fade");
  expect(alert()).toBe("Engine is offline");
  await remove("Soft fade");
  expect(alert()).toBeUndefined();
  expect(onSave).toHaveBeenCalledTimes(2);
});

it("keeps the × still while a save is out or Scarlet is updating the style, and still plays", async () => {
  let done!: () => void;
  onSave.mockImplementationOnce(() => new Promise<void>(resolve => { done = resolve; }));
  await show();
  await remove("Soft fade");
  expect(byLabel("Remove Section push").disabled).toBe(true);
  await act(async () => done());
  expect(byLabel("Remove Section push").disabled).toBe(false);
  await show({ disabled: true });
  expect(byLabel("Remove Subtle pop").disabled).toBe(true);
  await press("Subtle pop");
  expect(player.play).toHaveBeenCalledWith("sfx_pop");
});

it("puts a little search box over a long list, which narrows it by name, use or kind and clears on Esc", async () => {
  const many = Array.from({ length: 8 }, (_, i): StyleGuideSound => ({ id: `sfx_${i}`, name: `Whoosh ${i + 1}`, source: "builtin", builtInId: "soft-whoosh", volumeDb: -14, usageRule: "" }));
  await show({ guide: { ...base, sounds: [pop, hit, ...many] } });
  const box = container.querySelector<HTMLInputElement>('input[aria-label="Search this style"]')!;
  // The box sits outside the list, so it stays in reach however far the list is scrolled.
  expect(container.querySelector(".sg-stage-list")!.contains(box)).toBe(false);
  const search = (text: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(box, text);
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await search("lower");
  expect(groups()).toEqual([["Sounds", "Subtle pop"]]);
  await search("WHOOSH 1");
  expect(groups()).toEqual([["Sounds", "Whoosh 1"]]);
  await search("dissolve");
  expect(groups()).toEqual([["Transitions", "Soft fade"]]);
  await search("color");
  expect(groups()).toEqual([["Color look", "Warm studio"]]);
  await search("zebra");
  expect(groups()).toEqual([]);
  expect(container.querySelector(".sg-stage-empty")!.textContent).toBe("Nothing in this style matches “zebra”.");
  expect(hint()).toBe("To add or change anything, ask Scarlet in the chat or drop a file.");
  // Esc that only puts away an input method's suggestions leaves the search as typed.
  await act(async () => box.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", keyCode: 229, bubbles: true })));
  expect(box.value).toBe("zebra");
  await act(async () => box.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  expect(box.value).toBe("");
  expect(rows()).toHaveLength(13);
  // A short list has no box.
  await show();
  expect(container.querySelector("input")).toBeNull();
});

it("asks before it removes a transition or deletes an uploaded sound's file, and leaves them be on Cancel", async () => {
  const del = vi.spyOn(api, "deleteStyleGuideAsset");
  await show();
  const asked = () => [dialog()!.open, dialog()!.querySelector("h2")?.textContent, dialog()!.querySelector(".text-muted")?.textContent,
    [...dialog()!.querySelectorAll("button:not([data-close])")].map(b => [b.textContent, b.className])];
  await act(async () => byLabel("Remove Soft fade").click());
  expect(asked()).toEqual([true, "Remove “Soft fade”?", "Scarlet takes this transition out of this style. This cannot be undone.", [["Cancel", "btn-ghost"], ["Remove", "btn-danger"]]]);
  await act(async () => inDialog("Cancel").click());
  await act(async () => byLabel("Remove Big hit").click());
  expect(asked()).toEqual([true, "Remove “Big hit”?", "Scarlet deletes this style's copy of this file. This cannot be undone.", [["Cancel", "btn-ghost"], ["Remove", "btn-danger"]]]);
  await act(async () => inDialog("Cancel").click());
  expect([dialog(), onSave.mock.calls.length, del.mock.calls.length, rows().length]).toEqual([null, 0, 0, 5]);
  // A starter sound comes back from the chat in a moment, so it goes at once.
  await act(async () => byLabel("Remove Subtle pop").click());
  expect([dialog(), onSave.mock.calls.length]).toEqual([null, 1]);
});

it("keeps a still when the graphic using the color reference is removed", async () => {
  const del = vi.spyOn(api, "deleteStyleGuideAsset");
  await show({ guide: {
    ...base,
    assets: [{ id: "ast_photo", name: "photo.jpg", size: 40 }],
    graphics: [{ id: "gfx_photo", name: "Photo", kind: "graphic", assetId: "ast_photo", editableText: false, usageRule: "" }],
    colorLook: { ...colorLook, references: [{ assetId: "ast_photo" }] },
  } });
  await remove("Photo");
  expect(del).not.toHaveBeenCalled();
  expect(onSave).toHaveBeenCalledExactlyOnceWith({ graphics: [] });
});

it("shows the Graphics group with thumbnails, sting transition chips, stage previews, search, and remove confirmation naming affected transitions", async () => {
  const sting: StyleGuideGraphic = {
    id: "gfx_sting", name: "Logo sting", kind: "sting", assetId: "ast_sting", editableText: false,
    duration: 0.8, hasAlpha: true, hasAudio: true, volumeDb: -12, usageRule: "Covers the join on Topic change",
  };
  const lowerThird: StyleGuideGraphic = {
    id: "gfx_lt", name: "Lower third", kind: "graphic", html: "<div>Name</div>", editableText: true,
    duration: 4, usageRule: "A speaker's first appearance",
  };
  const bug: StyleGuideGraphic = {
    id: "gfx_bug", name: "Corner bug", kind: "overlay", assetId: "ast_bug", editableText: false,
    placement: "top right", hasAlpha: true, usageRule: "The logo, top right",
  };
  const intro: StyleGuideGraphic = {
    id: "gfx_intro", name: "Intro", kind: "intro", assetId: "ast_intro", editableText: false,
    duration: 3.2, hasAlpha: false, hasAudio: true, volumeDb: -14, usageRule: "After the cold open",
  };
  const topicChange: StyleGuideTransition = {
    id: "tr_topic", name: "Topic change", type: "sting", duration: 0.8, direction: "left",
    graphicId: "gfx_sting", usageRule: "Between sections", isDefault: true,
  };
  const withGraphics: StyleGuideRecord = {
    ...base,
    assets: [
      ...base.assets,
      { id: "ast_sting", name: "ff-sting.mov", size: 2048, mime: "video/quicktime", createdAt: now },
      { id: "ast_bug", name: "ff-bug.png", size: 512, mime: "image/png", createdAt: now },
      { id: "ast_intro", name: "intro.mp4", size: 4096, mime: "video/mp4", createdAt: now },
    ],
    transitions: [topicChange, { ...fade, isDefault: false }],
    graphics: [sting, lowerThird, bug, intro],
  };

  await show({ guide: withGraphics });
  expect(groups()).toEqual([
    ["Transitions", "Topic change", "Soft fade"],
    ["Graphics", "Logo sting", "Lower third", "Corner bug", "Intro"],
    ["Sounds", "Subtle pop", "Big hit"],
    ["Color look", "Warm studio"],
  ]);
  expect(chips("Topic change")).toEqual(["Default", "Sting · Logo sting · 0.80s", "own sound"]);
  expect(chips("Logo sting")).toEqual(["Sting · 0.80s · alpha", "−12 dB"]);
  expect(chips("Lower third")).toEqual(["Graphic · 4.00s", "Words change each time"]);
  expect(chips("Corner bug")).toEqual(["Overlay · top right · alpha"]);
  expect(chips("Intro")).toEqual(["Intro · 3.20s", "−14 dB"]);
  expect(row("Logo sting").querySelector(".sg-item-thumb.is-alpha")).not.toBeNull();
  expect(row("Intro").querySelector(".sg-item-thumb.is-alpha")).toBeNull();

  // Clicking a graphic previews it in the stage picture, keeps it selected on a second press, and deselects only on an outside click.
  await press("Lower third");
  expect(picture().querySelector(".sg-graphic-stage")).not.toBeNull();
  expect(picture().querySelector(".graphics")).toBeNull();
  expect(row("Lower third").classList.contains("is-active")).toBe(true);
  await press("Lower third");
  expect(picture().querySelector(".sg-graphic-stage")).not.toBeNull();
  expect(picture().querySelector(".graphics")).toBeNull();
  expect(row("Lower third").classList.contains("is-active")).toBe(true);
  // Clicking the graphic preview itself or the search box keeps it selected.
  await act(async () => picture().querySelector<HTMLElement>(".sg-graphic-stage")!.click());
  expect(row("Lower third").classList.contains("is-active")).toBe(true);
  await act(async () => container.querySelector<HTMLInputElement>('input[aria-label="Search this style"]')!.click());
  expect(row("Lower third").classList.contains("is-active")).toBe(true);
  // Clicking outside of an item deselects it.
  await act(async () => container.querySelector<HTMLElement>(".sg-stage-list")!.click());
  expect(picture().querySelector(".sg-graphic-stage")).toBeNull();
  expect(picture().querySelector(".graphics")).not.toBeNull();
  expect(row("Lower third").classList.contains("is-active")).toBe(false);

  // Clicking a video graphic a second time replays it from the start instead of deselecting it.
  const playSpy = vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() => Promise.resolve());
  await press("Intro");
  const video = picture().querySelector<HTMLVideoElement>("video")!;
  expect(video).not.toBeNull();
  video.currentTime = 1.5;
  const callsAfterFirst = playSpy.mock.calls.length;
  await press("Intro");
  expect(row("Intro").classList.contains("is-active")).toBe(true);
  expect(video.currentTime).toBe(0);
  expect(playSpy.mock.calls.length).toBeGreaterThan(callsAfterFirst);
  await act(async () => container.querySelector<HTMLElement>(".sg-stage-list")!.click());
  expect(picture().querySelector(".graphics")).not.toBeNull();
  playSpy.mockRestore();

  // Clicking a sting transition plays it over clip A -> B with the sting overlay; clicking outside stops it immediately.
  await press("Topic change");
  expect(picture().querySelector(".sg-ab-stage")).not.toBeNull();
  expect(picture().querySelector(".sg-sting-overlay")).not.toBeNull();
  await act(async () => container.querySelector<HTMLElement>(".sg-stage-list")!.click());
  expect(picture().querySelector(".sg-ab-stage")).toBeNull();
  expect(picture().querySelector(".graphics")).not.toBeNull();
  await press("Topic change");
  await advance(250 + 800 + 700 + 100);
  expect(picture().querySelector(".graphics")).not.toBeNull();

  // Search matches Graphics rows AND sting transitions referencing the matching graphic.
  const box = container.querySelector<HTMLInputElement>('input[aria-label="Search this style"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(box, "logo");
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(groups()).toEqual([
    ["Transitions", "Topic change"],
    ["Graphics", "Logo sting", "Corner bug"],
  ]);
  await act(async () => box.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));

  // Removing a file-backed sting warns about Topic change and deletes its asset file.
  const del = vi.spyOn(api, "deleteStyleGuideAsset").mockResolvedValueOnce({
    styleGuide: { ...withGraphics, graphics: [lowerThird, bug], transitions: [{ ...fade, isDefault: true }] },
  });
  await act(async () => byLabel("Remove Logo sting").click());
  expect(dialog()!.querySelector(".text-muted")?.textContent).toBe(
    "Scarlet deletes this style's copy of this file. Topic change goes back to a plain cut. Videos already edited keep it. This cannot be undone.",
  );
  await act(async () => inDialog("Remove").click());
  expect(del).toHaveBeenCalledWith("sg_main", "ast_sting");
  expect(onGuideUpdated).toHaveBeenCalled();

  // Removing an HTML-only graphic saves via onSave without deleting an asset.
  onSave.mockClear();
  await act(async () => byLabel("Remove Lower third").click());
  expect(dialog()!.querySelector(".text-muted")?.textContent).toBe(
    "Scarlet takes this graphic out of this style. Videos already edited keep it. This cannot be undone.",
  );
  await act(async () => inDialog("Remove").click());
  expect(onSave).toHaveBeenCalledExactlyOnceWith({ graphics: [sting, bug, intro] });
});

it("aligns the preview speaker opposite right-rail, right-split, and left-split transparent graphics", async () => {
  const rail: StyleGuideGraphic = {
    id: "gfx_rail", name: "Side-rail tweet", kind: "graphic", html: "<div>Tweet</div>", editableText: true,
    duration: 6, width: 1920, height: 1080, hasAlpha: true, placement: "right rail", usageRule: "Right rail",
  };
  const splitRight: StyleGuideGraphic = {
    id: "gfx_split_right", name: "2/3–1/3 split card", kind: "graphic", html: "<div>Split right</div>", editableText: true,
    duration: 7, width: 1920, height: 1080, hasAlpha: true, placement: "1/3 right split", usageRule: "1/3 graphic right, 2/3 camera left",
  };
  const splitLeft: StyleGuideGraphic = {
    id: "gfx_split_left", name: "Left split card", kind: "graphic", html: "<div>Split left</div>", editableText: true,
    duration: 7, width: 1920, height: 1080, hasAlpha: true, placement: "1/3 left split", usageRule: "1/3 graphic left",
  };
  const full: StyleGuideGraphic = {
    id: "gfx_full", name: "Full-screen tweet", kind: "graphic", html: "<div>Full</div>", editableText: true,
    duration: 7, width: 1920, height: 1080, hasAlpha: false, placement: "full screen", usageRule: "Full",
  };
  await show({ guide: { ...base, graphics: [rail, splitRight, splitLeft, full] } });
  await press("Side-rail tweet");
  expect(picture().querySelector(".sg-graphic-stage")!.classList.contains("is-speaker-left")).toBe(true);
  await press("2/3–1/3 split card");
  expect(picture().querySelector(".sg-graphic-stage")!.classList.contains("is-speaker-left")).toBe(true);
  await press("Left split card");
  expect(picture().querySelector(".sg-graphic-stage")!.classList.contains("is-speaker-right")).toBe(true);
  await press("Full-screen tweet");
  const fullStage = picture().querySelector(".sg-graphic-stage")!;
  expect(fullStage.classList.contains("is-opaque")).toBe(true);
  expect(fullStage.classList.contains("is-speaker-left")).toBe(false);
  expect(fullStage.classList.contains("is-speaker-right")).toBe(false);
});

it("shows a waveform on every sound row and sweeps a playhead across it while playing", async () => {
  const { synthesizeBuiltInSfxWav } = await import("@scarlet/shared");
  const wav = synthesizeBuiltInSfxWav("soft-whoosh")!;
  const wavCopy = new Uint8Array(wav.byteLength);
  wavCopy.set(wav);
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
    ok: true,
    arrayBuffer: async () => wavCopy.buffer,
  }));

  await show();
  // Non-sound rows do not show waveforms.
  expect(row("Section push").querySelector(".sg-sound-wave")).toBeNull();
  expect(row("Warm studio").querySelector(".sg-sound-wave")).toBeNull();

  // Both built-in and uploaded sound rows show real waveforms with full bar resolution.
  const builtInWave = row("Subtle pop").querySelector(".sg-sound-wave")!;
  const assetWave = row("Big hit").querySelector(".sg-sound-wave")!;
  expect(builtInWave.getAttribute("data-loaded")).toBe("true");
  expect(assetWave.getAttribute("data-loaded")).toBe("true");
  expect(builtInWave.querySelectorAll("rect.sg-sound-wave-bar")).toHaveLength(SOUND_WAVEFORM_BARS);
  expect(assetWave.querySelectorAll("rect.sg-sound-wave-bar")).toHaveLength(SOUND_WAVEFORM_BARS);
  expect(builtInWave.querySelector(".sg-sound-wave-playhead")).toBeNull();

  // Playing a sound row shows the swept played bars and playhead tracking player.progress.
  await press("Subtle pop");
  await show({ player: { ...player, playingId: "sfx_pop", progress: 0.5 } });
  expect(builtInWave.getAttribute("data-playing")).toBe("true");
  expect(builtInWave.querySelectorAll("rect.sg-sound-wave-bar.is-played")).toHaveLength(SOUND_WAVEFORM_BARS);
  const playhead = builtInWave.querySelector(".sg-sound-wave-playhead");
  expect(playhead).not.toBeNull();
  expect(Number(playhead!.getAttribute("x"))).toBeGreaterThan(70);
});
