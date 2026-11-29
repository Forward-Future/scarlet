// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { StyleGuideRecord, StyleGuideTransition } from "@scarlet/shared";
import type { StyleSoundPlayer } from "./stageAudio";
import { TransitionsStage } from "./TransitionsStage";

let root: Root;
let container: HTMLDivElement;
const now = "2026-11-24T12:00:00.000Z";
const push: StyleGuideTransition = { id: "tr_push", name: "Section push", type: "push", duration: 0.4, direction: "left", soundId: "sfx_swoosh", usageRule: "Between chapters", isDefault: true };
const fade: StyleGuideTransition = { id: "tr_fade", name: "Soft fade", type: "dissolve", duration: 0.5, direction: "left", usageRule: "", isDefault: false };
const whip: StyleGuideTransition = { id: "tr_whip", name: "Whip", type: "whip", duration: 0.3, direction: "up", soundId: "builtin:airy-slide", usageRule: "", isDefault: false };
const odd: StyleGuideTransition = { id: "tr_odd", name: "Dip", type: "dip", duration: 1, direction: "left", soundId: "mystery-sound", usageRule: "", isDefault: false };
const base: StyleGuideRecord = {
  id: "sg_main", name: "channel-brand", description: "", instructions: "", isDefault: false, assets: [],
  transitions: [push, fade, whip, odd],
  sounds: [{ id: "sfx_swoosh", name: "Brand swoosh", source: "builtin", builtInId: "soft-whoosh", volumeDb: -10, usageRule: "On pushes" },
    { id: "sfx_ding", name: "Ding", source: "asset", assetId: "ast_ding", volumeDb: -12, usageRule: "" }],
  createdAt: now, updatedAt: now,
};

let player: StyleSoundPlayer;
let onSave: ReturnType<typeof vi.fn<(next: StyleGuideTransition[]) => Promise<void>>>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "requestAnimationFrame", "cancelAnimationFrame", "performance"] });
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} }));
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  player = { playingId: null, progress: 0, play: vi.fn(), stop: vi.fn() };
  onSave = vi.fn(async () => {});
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

type Props = Parameters<typeof TransitionsStage>[0];
const show = (props: Partial<Props> = {}) =>
  act(async () => root.render(<TransitionsStage guide={base} disabled={false} player={player} onSave={onSave} {...props} />));
const byLabel = <T extends HTMLElement = HTMLButtonElement>(label: string) => container.querySelector<T>(`[aria-label="${label}"]`)!;
const button = (text: string) => [...container.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent?.trim() === text);
const meta = () => container.querySelector(".sg-stage-meta")!.textContent;
const stage = () => container.querySelector<HTMLButtonElement>(".sg-ab-stage")!;
const clipA = () => container.querySelector<HTMLElement>(".sg-ab-clip.is-a")!.style;
const clipB = () => container.querySelector<HTMLElement>(".sg-ab-clip.is-b")!.style;
const progress = () => container.querySelector<HTMLElement>(".sg-ab-progress-fill")!.style.width;
const rows = () => [...container.querySelectorAll<HTMLElement>('[aria-label="Style guide transitions"] > li')];
const row = (name: string) => rows().find(li => li.querySelector(".sg-item-name")?.textContent === name)!;
const advance = (ms: number) => act(async () => { vi.advanceTimersByTime(ms); });
const alert = () => container.querySelector('[role="alert"]')?.textContent;
const dialog = () => container.querySelector("dialog");
const inDialog = (text: string) => [...dialog()!.querySelectorAll<HTMLButtonElement>("button:not([data-close])")].find(b => b.textContent?.trim() === text)!;
/** The trash on a transition's row, then Remove in the dialog that asks. */
async function remove(name: string) {
  await act(async () => byLabel(`Remove ${name}`).click());
  await act(async () => inDialog("Remove").click());
}
const STARTERS = ["+ Push left · Soft whoosh", "+ Cross dissolve · 0.5s", "+ Whip pan · Airy slide"];

it("previews a sample push with its sound before any transition is saved, and offers starters", async () => {
  await show({ guide: { ...base, transitions: [] } });
  expect(meta()).toBe("Soft push·Push left·0.40 s· Soft whooshSample preview");
  expect(byLabel("Replay Soft push transition")).toBe(stage());
  expect(container.textContent).toContain("No transitions saved yet.");
  expect(container.querySelector('[aria-label="Style guide transitions"]')).toBeNull();
  expect(STARTERS.map(t => button(t)?.disabled)).toEqual([false, false, false]);
});

it("keeps the starters off with no style to save into", async () => {
  await show({ guide: null });
  expect(STARTERS.map(t => button(t)?.disabled)).toEqual([true, true, true]);
  expect(meta()).toContain("Sample preview");
});

it("has no form: nothing to type or pick, only what to press and where to ask", async () => {
  await show();
  // A transition is added or changed in the style's chat or by a style file (the editor's decision, 2026-11-28).
  expect(container.querySelector('input, select, textarea, [role="combobox"], [aria-haspopup="listbox"]')).toBeNull();
  expect(button("Add transition")).toBeUndefined();
  expect(container.querySelector('[aria-label^="Edit "]')).toBeNull();
  expect(container.textContent).toContain("To add or change a transition, ask Scarlet in the chat or drop a style file.");
  // A starter the style already has isn't offered again.
  expect(STARTERS.map(t => !!button(t))).toEqual([false, true, true]);
});

it("lists saved transitions with their default, type, length, sound and rule, the default chosen", async () => {
  await show();
  expect(rows().map(li => li.querySelector(".sg-item-name")?.textContent)).toEqual(["Section push", "Soft fade", "Whip", "Dip"]);
  expect(row("Section push").classList.contains("is-active")).toBe(true);
  expect(row("Section push").querySelector(".style-guide-default-badge")?.textContent).toBe("Default");
  expect([...row("Section push").querySelectorAll(".sg-meta-chip")].map(c => c.textContent?.trim())).toEqual(["Push left · 0.40s", "Brand swoosh"]);
  expect(row("Section push").querySelector(".sg-item-rule")?.textContent).toBe("Between chapters");
  // A dissolve has no direction, and no sound means no sound chip.
  expect([...row("Soft fade").querySelectorAll(".sg-meta-chip")].map(c => c.textContent?.trim())).toEqual(["Dissolve · 0.50s"]);
  expect(row("Soft fade").querySelector(".sg-item-rule")).toBeNull();
  // A starter is named by its name; a sound nobody knows by its id.
  expect([...row("Whip").querySelectorAll(".sg-meta-chip")].map(c => c.textContent?.trim())).toEqual(["Whip up · 0.30s", "Airy slide"]);
  expect([...row("Dip").querySelectorAll(".sg-meta-chip")].map(c => c.textContent?.trim())).toEqual(["Dip · 1.00s", "mystery-sound"]);
  // Only the others offer Make default.
  expect(row("Section push").textContent).not.toContain("Make default");
  expect(row("Soft fade").textContent).toContain("Make default");
  expect(meta()).toBe("Section push·Push left·0.40 s· Brand swoosh");
});

it("opens on the first transition when none is the default", async () => {
  await show({ guide: { ...base, transitions: [fade, whip] } });
  expect(row("Soft fade").classList.contains("is-active")).toBe(true);
  expect(meta()).toBe("Soft fade·Dissolve·0.50 s");
});

it("plays a transition's A → B with its sound when it's pressed, then settles back", async () => {
  await show();
  expect(progress()).toBe("42%");
  expect(stage().textContent).toContain("Replay");
  await act(async () => row("Whip").querySelector<HTMLButtonElement>(".sg-item-main")!.click());
  expect(player.play).toHaveBeenCalledWith("builtin:airy-slide");
  expect(row("Whip").classList.contains("is-active")).toBe(true);
  expect(meta()).toBe("Whip·Whip up·0.30 s· Airy slide");
  expect(stage().textContent).toContain("Playing…");
  expect(progress()).toBe("0%");
  await advance(150);
  expect(parseInt(progress())).toBeGreaterThan(30);
  expect(parseInt(progress())).toBeLessThan(70);
  // Moving up with motion blur halfway through.
  expect(clipA().transform).toMatch(/^translateY\(-\d+\.\d\d%\)$/);
  expect(clipB().filter).toMatch(/^blur\(\d+\.\dpx\)$/);
  await advance(200);
  expect(progress()).toBe("100%");
  expect(clipA().transform).toBe("translateY(-100.00%)");
  expect(clipB().transform).toBe("translateY(0.00%)");
  expect(clipB().filter).toBe("");
  expect(stage().textContent).toContain("Playing…");
  await advance(700);
  expect(stage().textContent).toContain("Replay");
  expect(progress()).toBe("42%");
});

it("replays the shown transition from the stage, without a sound when it has none", async () => {
  await show({ guide: { ...base, transitions: [fade] } });
  await act(async () => stage().click());
  expect(player.play).not.toHaveBeenCalled();
  expect(stage().textContent).toContain("Playing…");
  // A replay mid-way starts over.
  await advance(100);
  await act(async () => stage().click());
  expect(progress()).toBe("0%");
  await advance(600);
  expect(progress()).toBe("100%");
});

it("jumps straight to the end of a replay with motion reduced", async () => {
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("reduce"), media: query, addEventListener() {}, removeEventListener() {} }));
  await show();
  await act(async () => stage().click());
  expect(player.play).toHaveBeenCalledWith("sfx_swoosh");
  expect(progress()).toBe("100%");
  expect(stage().textContent).toContain("Replay");
  // A push has fully moved off.
  expect(clipA().transform).toBe("translateX(-100.00%)");
});

it("draws each kind of transition at the resting frame", async () => {
  // A push left moves A off to the left as B comes in from the right.
  await show();
  expect(clipA().transform).toBe("translateX(-38.10%)");
  expect(clipB().transform).toBe("translateX(61.90%)");
  expect(clipA().filter).toBe("");
  // A dissolve fades B in over A.
  await show({ guide: { ...base, transitions: [fade] } });
  expect(clipA().opacity).toBe("1");
  expect(Number(clipB().opacity)).toBeCloseTo(0.381, 3);
  expect(clipA().transform).toBe("");
  // A slide down leaves A where it is and brings B down over it.
  await show({ guide: { ...base, transitions: [{ ...fade, id: "tr_slide", type: "slide", direction: "down" }] } });
  expect(clipA().transform).toBe("");
  expect(clipB().transform).toBe("translateY(-61.90%)");
  // A push right goes the other way.
  await show({ guide: { ...base, transitions: [{ ...push, direction: "right" }] } });
  expect(clipA().transform).toBe("translateX(38.10%)");
  // A whip blurs as it moves.
  await show({ guide: { ...base, transitions: [{ ...whip, direction: "left" }] } });
  expect(clipA().transform).toBe("translateX(-35.25%)");
  expect(clipA().filter).toBe("blur(9.5px)");
  expect(clipB().filter).toBe("blur(9.5px)");
});

it("dips through its colour, fading out A and then bringing in B", async () => {
  await show({ guide: { ...base, transitions: [{ ...odd, color: "#ffffff" }] } });
  // First half: the colour rises over A.
  const dip = () => container.querySelector<HTMLElement>(".sg-ab-dip");
  expect(Number(dip()!.style.opacity)).toBeCloseTo(0.931, 3);
  expect(clipA().opacity).toBe("1");
  expect(clipB().opacity).toBe("0");
  // Second half: B shows through the colour as it falls.
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: true, media: query, addEventListener() {}, removeEventListener() {} }));
  await act(async () => stage().click());
  expect(Number(dip()!.style.opacity)).toBe(0);
  expect(clipA().opacity).toBe("0");
  expect(clipB().opacity).toBe("1");
  // A dissolve has no colour over it.
  await show({ guide: { ...base, transitions: [fade] } });
  expect(dip()).toBeNull();
});

it("makes another transition the default", async () => {
  await show();
  await act(async () => row("Soft fade").querySelector<HTMLButtonElement>(".sg-item-actions button")!.click());
  expect(onSave).toHaveBeenCalledWith([{ ...push, isDefault: false }, { ...fade, isDefault: true }, whip, odd]);
});

it("removes a transition once the editor says so", async () => {
  await show();
  await act(async () => byLabel("Remove Whip").click());
  expect(onSave).not.toHaveBeenCalled();
  await act(async () => inDialog("Remove").click());
  expect(dialog()).toBeNull();
  expect(onSave).toHaveBeenCalledWith([push, fade, odd]);
  await remove("Dip");
  expect(onSave).toHaveBeenLastCalledWith([push, fade, whip]);
});

it("leaves a transition where it is on Cancel", async () => {
  await show();
  await act(async () => byLabel("Remove Whip").click());
  await act(async () => inDialog("Cancel").click());
  expect([dialog(), onSave.mock.calls.length, rows().length]).toEqual([null, 0, 4]);
});

it("asks before it removes a transition", async () => {
  await show();
  await act(async () => byLabel("Remove Whip").click());
  expect(onSave).not.toHaveBeenCalled();
  expect([dialog()!.open, dialog()!.querySelector("h2")?.textContent, dialog()!.querySelector(".text-muted")?.textContent,
    [...dialog()!.querySelectorAll("button:not([data-close])")].map(b => [b.textContent, b.className])])
    .toEqual([true, "Remove “Whip”?", "Scarlet takes this transition out of the style guide. This cannot be undone.", [["Cancel", "btn-ghost"], ["Remove", "btn-danger"]]]);
});

it("keeps the actions still while a save is out", async () => {
  let finish!: () => void;
  onSave.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await show();
  await remove("Dip");
  expect(byLabel("Remove Whip").disabled).toBe(true);
  expect(button("+ Cross dissolve · 0.5s")!.disabled).toBe(true);
  await act(async () => finish());
  expect(byLabel("Remove Whip").disabled).toBe(false);
  expect(button("+ Cross dissolve · 0.5s")!.disabled).toBe(false);
});

it("says why a starter wasn't saved, and takes it on the next press", async () => {
  onSave.mockRejectedValueOnce(new Error("Scarlet can’t reach its engine right now."));
  await show();
  await act(async () => button("+ Cross dissolve · 0.5s")!.click());
  expect(alert()).toBe("Scarlet can’t reach its engine right now.");
  expect(button("+ Cross dissolve · 0.5s")!.disabled).toBe(false);
  await act(async () => button("+ Cross dissolve · 0.5s")!.click());
  expect(onSave).toHaveBeenCalledTimes(2);
  expect(alert()).toBeUndefined();
});

it("says why a default or a removal wasn't saved", async () => {
  onSave.mockRejectedValueOnce(new Error("Disk full")).mockRejectedValueOnce(new Error("Style guide is read-only"));
  await show();
  await act(async () => row("Soft fade").querySelector<HTMLButtonElement>(".sg-item-actions button")!.click());
  expect(alert()).toBe("Disk full");
  expect(byLabel("Remove Whip").disabled).toBe(false);
  await remove("Dip");
  expect(alert()).toBe("Style guide is read-only");
  expect(byLabel("Remove Whip").disabled).toBe(false);
  // The next save that works clears it.
  await remove("Dip");
  expect(alert()).toBeUndefined();
});

it("adds a starter after the saved ones in one press, not as the default, and plays it", async () => {
  await show();
  await act(async () => button("+ Cross dissolve · 0.5s")!.click());
  expect(stage().textContent).toContain("Playing…");
  const next = onSave.mock.calls[0]![0];
  expect(next.slice(0, 4)).toEqual([push, fade, whip, odd]);
  expect(next[4]).toEqual({ id: expect.stringMatching(/^tr/), name: "Cross dissolve", type: "dissolve", duration: 0.5, direction: "left", usageRule: "Soft cut between B-roll shots", isDefault: false });
});

it("saves a first transition from a starter as the default between sections", async () => {
  await show({ guide: { ...base, transitions: [] } });
  await act(async () => button("+ Push left · Soft whoosh")!.click());
  expect(player.play).toHaveBeenCalledWith("builtin:soft-whoosh");
  expect(onSave.mock.calls[0]![0]).toEqual([{
    id: expect.stringMatching(/^tr/), name: "Section push", type: "push", duration: 0.4, direction: "left", soundId: "builtin:soft-whoosh",
    usageRule: "Default between sections", isDefault: true,
  }]);
});

it("saves the whip starter with its own settings", async () => {
  await show({ guide: { ...base, transitions: [] } });
  await act(async () => button("+ Whip pan · Airy slide")!.click());
  // A first transition is the default.
  expect(onSave.mock.calls[0]![0]).toEqual([{
    id: expect.stringMatching(/^tr/), name: "Whip pan", type: "whip", duration: 0.3, direction: "left", soundId: "builtin:airy-slide",
    usageRule: "Fast jump to screen demo", isDefault: true,
  }]);
});

it("moves to the default transition when the one shown is removed elsewhere, and to the sample when none are left", async () => {
  await show();
  await act(async () => row("Whip").querySelector<HTMLButtonElement>(".sg-item-main")!.click());
  await show({ guide: { ...base, transitions: [push, fade] } });
  expect(row("Section push").classList.contains("is-active")).toBe(true);
  await show({ guide: { ...base, transitions: [fade] } });
  expect(row("Soft fade").classList.contains("is-active")).toBe(true);
  await show({ guide: { ...base, transitions: [] } });
  expect(meta()).toContain("Sample preview");
});

it("stops a running preview when it goes away", async () => {
  await show();
  await act(async () => stage().click());
  await act(async () => root.unmount());
  // Nothing left to run.
  expect(vi.getTimerCount()).toBe(0);
  root = createRoot(container);
});
