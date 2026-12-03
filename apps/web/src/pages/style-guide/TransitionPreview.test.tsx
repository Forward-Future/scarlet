// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { StyleGuideRecord, StyleGuideTransition } from "@scarlet/shared";
import { soundLabelFor, TransitionPreview, transitionKind, transitionStyles, useTransitionPlayback, type TransitionPlayback } from "./TransitionPreview";

let root: Root;
let container: HTMLDivElement;
const now = "2026-11-24T12:00:00.000Z";
const push: StyleGuideTransition = { id: "tr_push", name: "Section push", type: "push", duration: 0.4, direction: "left", soundId: "sfx_swoosh", usageRule: "Between chapters", isDefault: true };
const fade: StyleGuideTransition = { id: "tr_fade", name: "Soft fade", type: "dissolve", duration: 0.5, direction: "left", usageRule: "", isDefault: false };
const whip: StyleGuideTransition = { id: "tr_whip", name: "Whip", type: "whip", duration: 0.3, direction: "up", soundId: "builtin:airy-slide", usageRule: "", isDefault: false };
const dip: StyleGuideTransition = { id: "tr_dip", name: "Dip", type: "dip", duration: 1, direction: "left", soundId: "mystery-sound", usageRule: "", isDefault: false };
const guide: StyleGuideRecord = {
  id: "sg_main", name: "channel-brand", description: "", instructions: "", isDefault: false, assets: [],
  transitions: [push, fade, whip, dip],
  graphics: [],
  sounds: [{ id: "sfx_swoosh", name: "Brand swoosh", source: "builtin", builtInId: "soft-whoosh", volumeDb: -10, usageRule: "On pushes" }],
  createdAt: now, updatedAt: now,
};

let playSound: ReturnType<typeof vi.fn<(key: string) => void>>;
let playback: TransitionPlayback;

/** The picture as the style's page draws it: the transition while one plays, and nothing of it once it has let go. */
function Stage() {
  playback = useTransitionPlayback(playSound);
  return playback.transition ? <TransitionPreview transition={playback.transition} phase={playback.phase} /> : <p>Graphics</p>;
}

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "requestAnimationFrame", "cancelAnimationFrame", "performance"] });
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} }));
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  playSound = vi.fn();
  await act(async () => root.render(<Stage />));
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const stage = () => container.querySelector<HTMLElement>(".sg-ab-stage");
const clipA = () => container.querySelector<HTMLElement>(".sg-ab-clip.is-a")!.style;
const clipB = () => container.querySelector<HTMLElement>(".sg-ab-clip.is-b")!.style;
const progress = () => container.querySelector<HTMLElement>(".sg-ab-progress-fill")!.style.width;
const advance = (ms: number) => act(async () => { vi.advanceTimersByTime(ms); });
const play = (tr: StyleGuideTransition) => act(async () => playback.play(tr));

it("rests on clip A for a beat, plays A → B with the sound, holds on B and then lets go", async () => {
  expect(stage()).toBeNull();
  await play(whip);
  expect(stage()!.getAttribute("aria-label")).toBe("Whip, from clip A to clip B");
  expect(progress()).toBe("0%");
  expect(playSound).not.toHaveBeenCalled();
  // The sound starts as the picture starts to move.
  await advance(250);
  expect(playSound).toHaveBeenCalledExactlyOnceWith("builtin:airy-slide");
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
  // It holds on clip B for a moment before the picture is the graphics' again.
  await advance(600);
  expect(stage()).not.toBeNull();
  await advance(200);
  expect(stage()).toBeNull();
  expect(container.textContent).toBe("Graphics");
});

it("plays a transition with no sound in silence, and starts over when pressed again mid-way", async () => {
  await play(fade);
  await advance(450);
  expect(parseInt(progress())).toBeGreaterThan(0);
  await play(fade);
  expect(progress()).toBe("0%");
  await advance(250 + 600);
  expect(progress()).toBe("100%");
  expect(playSound).not.toHaveBeenCalled();
});

it("jumps straight to clip B with motion reduced, still with its sound", async () => {
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("reduce"), media: query, addEventListener() {}, removeEventListener() {} }));
  await play(push);
  await advance(250);
  expect(playSound).toHaveBeenCalledWith("sfx_swoosh");
  expect(progress()).toBe("100%");
  // A push has fully moved off.
  expect(clipA().transform).toBe("translateX(-100.00%)");
  await advance(750);
  expect(stage()).toBeNull();
});

it("stops on request, and when it goes away", async () => {
  await play(push);
  await advance(300);
  await act(async () => playback.stop());
  expect(stage()).toBeNull();
  await advance(2000);
  expect(playSound).toHaveBeenCalledTimes(1);
  await play(push);
  await act(async () => root.render(<p>Gone</p>));
  await advance(2000);
  expect(playSound).toHaveBeenCalledTimes(1);
});

it("draws each kind of transition part of the way through", () => {
  const at = (tr: StyleGuideTransition) => transitionStyles(tr, 0.42);
  // A push left moves A off to the left as B comes in from the right.
  expect(at(push).a.transform).toBe("translateX(-38.10%)");
  expect(at(push).b.transform).toBe("translateX(61.90%)");
  expect(at(push).a.filter).toBeUndefined();
  // A dissolve fades B in over A.
  expect(at(fade).a.opacity).toBe(1);
  expect(at(fade).b.opacity).toBeCloseTo(0.381, 3);
  expect(at(fade).a.transform).toBeUndefined();
  // A slide down leaves A where it is and brings B down over it.
  const slide = at({ ...fade, type: "slide", direction: "down" });
  expect(slide.a.transform).toBeUndefined();
  expect(slide.b.transform).toBe("translateY(-61.90%)");
  // A push right goes the other way.
  expect(at({ ...push, direction: "right" }).a.transform).toBe("translateX(38.10%)");
  // A whip blurs as it moves.
  const whipped = at({ ...whip, direction: "left" });
  expect(whipped.a.transform).toBe("translateX(-35.25%)");
  expect(whipped.a.filter).toBe("blur(9.5px)");
  expect(whipped.b.filter).toBe("blur(9.5px)");
  // With nothing to play, clip A shows.
  expect(transitionStyles(null, 0.5)).toEqual({ a: { opacity: 1 }, b: { opacity: 0 } });
});

it("dips through its colour, fading out A and then bringing in B", async () => {
  // First half: the colour rises over A.
  const first = transitionStyles({ ...dip, color: "#ffffff" }, 0.42);
  expect(first.dipOverlay!.background).toBe("#ffffff");
  expect(first.dipOverlay!.opacity).toBeCloseTo(0.931, 3);
  expect(first.a.opacity).toBe(1);
  expect(first.b.opacity).toBe(0);
  // Second half: B shows through the colour as it falls. With no colour of its own it dips through black.
  const last = transitionStyles(dip, 1);
  expect(last.dipOverlay).toEqual({ background: "#000000", opacity: 0 });
  expect(last.a.opacity).toBe(0);
  expect(last.b.opacity).toBe(1);
  // The colour is drawn over the clips, and a dissolve has none.
  await act(async () => root.render(<TransitionPreview transition={dip} phase={0.25} />));
  expect(container.querySelector(".sg-ab-dip")).not.toBeNull();
  await act(async () => root.render(<TransitionPreview transition={fade} phase={0.25} />));
  expect(container.querySelector(".sg-ab-dip")).toBeNull();
});

it("says a transition's kind with its direction only where it moves", () => {
  expect(transitionKind(push)).toBe("Push left");
  expect(transitionKind(whip)).toBe("Whip up");
  expect(transitionKind({ type: "slide", direction: "down" })).toBe("Slide down");
  expect(transitionKind(fade)).toBe("Dissolve");
  expect(transitionKind(dip)).toBe("Dip");
});

it("names a transition's sound by the style's own name for it, a starter's name, or the id it was given", () => {
  expect(soundLabelFor(guide, "sfx_swoosh")).toBe("Brand swoosh");
  expect(soundLabelFor(guide, "builtin:airy-slide")).toBe("Airy slide");
  expect(soundLabelFor(null, "soft-whoosh")).toBe("Soft whoosh");
  expect(soundLabelFor(guide, "mystery-sound")).toBe("mystery-sound");
  expect(soundLabelFor(guide)).toBeUndefined();
});

it("labels sting transitions with their graphic name and cuts cleanly at the midpoint under the sting overlay", async () => {
  const stingGuide: StyleGuideRecord = {
    ...guide,
    assets: [{ id: "ast_sting", name: "ff-sting.png", size: 512, mime: "image/png", createdAt: now }],
    graphics: [{ id: "gfx_sting", name: "Logo sting", kind: "sting", assetId: "ast_sting", editableText: false, duration: 0.8, hasAlpha: true, usageRule: "" }],
  };
  const stingTr: StyleGuideTransition = {
    id: "tr_sting", name: "Topic change", type: "sting", duration: 0.8, direction: "left",
    graphicId: "gfx_sting", usageRule: "Between sections", isDefault: false,
  };
  expect(transitionKind(stingTr, stingGuide)).toBe("Sting · Logo sting");
  expect(transitionKind(stingTr, null)).toBe("Sting");
  expect(transitionStyles(stingTr, 0.2)).toEqual({ a: { opacity: 1 }, b: { opacity: 0 } });
  expect(transitionStyles(stingTr, 0.6)).toEqual({ a: { opacity: 0 }, b: { opacity: 1 } });
  await act(async () => root.render(<TransitionPreview transition={stingTr} phase={0.5} guide={stingGuide} />));
  expect(container.querySelector(".sg-sting-overlay img")).not.toBeNull();
});

it("drives HTML-backed sting transitions live in sync with transition phase", async () => {
  const htmlStingGuide: StyleGuideRecord = {
    ...guide,
    graphics: [{
      id: "gfx_html_sting",
      name: "Stepped wipe",
      kind: "sting",
      html: "<!doctype html><html><body><div id='wipe'></div><script>window.scarletSeek = () => {};</script></body></html>",
      editableText: false,
      duration: 0.5,
      hasAlpha: true,
      usageRule: "",
    }],
  };
  const stingTr: StyleGuideTransition = {
    id: "tr_html_sting",
    name: "HTML Wipe",
    type: "sting",
    duration: 0.5,
    direction: "right",
    graphicId: "gfx_html_sting",
    usageRule: "",
    isDefault: false,
  };
  await act(async () => root.render(<TransitionPreview transition={stingTr} phase={0.2} guide={htmlStingGuide} />));
  const iframe = container.querySelector<HTMLIFrameElement>(".sg-sting-overlay iframe.sg-graphic-frame");
  expect(iframe).not.toBeNull();
  const srcDoc = iframe!.getAttribute("srcdoc") ?? "";
  expect(srcDoc).toContain('"mode":"external"');
  const token = /"token":"(sp_[^"]+)"/.exec(srcDoc)![1]!;
  const postMessage = vi.fn();
  const fakeWin = { postMessage } as unknown as MessageEventSource;
  Object.defineProperty(iframe!, "contentWindow", { value: fakeWin, configurable: true });

  await act(async () => {
    window.dispatchEvent(new MessageEvent("message", {
      source: fakeWin,
      data: { type: "scarlet-preview", token, kind: "ready", hasMotion: true, hasDuration: true },
    }));
  });
  expect(postMessage).toHaveBeenCalledWith({ type: "scarlet-preview-seek", token, time: 0.1 }, "*");

  await act(async () => root.render(<TransitionPreview transition={stingTr} phase={0.6} guide={htmlStingGuide} />));
  expect(postMessage).toHaveBeenLastCalledWith({ type: "scarlet-preview-seek", token, time: 0.3 }, "*");
});
