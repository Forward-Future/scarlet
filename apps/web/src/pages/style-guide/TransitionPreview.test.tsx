// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { StyleGuideRecord, StyleGuideTransition, TransitionPack } from "@scarlet/shared";
import { api } from "../../lib/client";
import { useStyleGuidesStore } from "../../stores/styleGuides";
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
function Stage({ guide }: { guide?: StyleGuideRecord }) {
  playback = useTransitionPlayback(playSound);
  return playback.transition ? <TransitionPreview transition={playback.transition} phase={playback.phase} guide={guide} /> : <p>Graphics</p>;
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
  useStyleGuidesStore.setState(useStyleGuidesStore.getInitialState());
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const stage = () => container.querySelector<HTMLElement>(".sg-ab-stage");
const clipA = () => container.querySelector<HTMLElement>(".sg-ab-clip.is-a")!.style;
const clipB = () => container.querySelector<HTMLElement>(".sg-ab-clip.is-b")!.style;
const progress = () => container.querySelector<HTMLElement>(".sg-ab-progress-fill")!.style.width;
const advance = (ms: number) => act(async () => { vi.advanceTimersByTime(ms); });
/** Lets time pass a frame at a time, so footage starts when the page says it does. */
const watch = async (ms: number) => { for (let left = ms; left > 0; left -= 10) await advance(Math.min(10, left)); };
const play = (tr: StyleGuideTransition) => act(async () => playback.play(tr));
const video = () => container.querySelector<HTMLVideoElement>(".sg-ab-stage video")!;

/** Gives every video on the page `seconds` of footage that plays along with the test's clock. */
function giveVideosFootage(seconds: number) {
  const clocks = new WeakMap<HTMLMediaElement, { at: number; since: number | null; end?: number }>();
  const clock = (el: HTMLMediaElement) => clocks.get(el) ?? clocks.set(el, { at: 0, since: null }).get(el)!;
  const time = (el: HTMLMediaElement) => {
    const { at, since } = clock(el);
    return since === null ? at : Math.min(seconds, at + (performance.now() - since) / 1000 * el.playbackRate);
  };
  const move = (el: HTMLMediaElement, at: number, playing: boolean) => {
    const c = clock(el);
    window.clearTimeout(c.end);
    Object.assign(c, { at, since: playing ? performance.now() : null });
    if (playing) c.end = window.setTimeout(() => el.pause(), (seconds - at) / el.playbackRate * 1000);
  };
  const media = HTMLMediaElement.prototype;
  vi.spyOn(media, "duration", "get").mockReturnValue(seconds);
  vi.spyOn(media, "paused", "get").mockImplementation(function (this: HTMLMediaElement) { return clock(this).since === null; });
  vi.spyOn(media, "currentTime", "get").mockImplementation(function (this: HTMLMediaElement) { return time(this); });
  vi.spyOn(media, "currentTime", "set").mockImplementation(function (this: HTMLMediaElement, at: number) { move(this, at, clock(this).since !== null); });
  vi.spyOn(media, "play").mockImplementation(async function (this: HTMLMediaElement) {
    if (clock(this).since !== null) return;
    move(this, time(this) >= seconds ? 0 : time(this), true);
  });
  vi.spyOn(media, "pause").mockImplementation(function (this: HTMLMediaElement) { move(this, time(this), false); });
}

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

it("draws the newer kinds with the move the video has, not as a push", () => {
  const at = (type: StyleGuideTransition["type"], t = 0.5, direction: StyleGuideTransition["direction"] = "left") =>
    transitionStyles({ ...fade, type, direction }, t);
  for (const type of ["zoom", "blur", "light", "burn", "spin", "pack"] as const) {
    const [start, middle, end] = [at(type, 0), at(type), at(type, 1)];
    expect([middle.a.transform, middle.b.transform].join(" "), type).not.toContain("translate");
    // B comes in where it is: unseen at the start, half there in the middle, all there at the end with nothing over it.
    expect([start, middle, end].map(d => Number(d.b.opacity).toFixed(3)), type).toEqual(["0.000", "0.500", "1.000"]);
    expect([end.b.filter, end.dipOverlay], type).toEqual([undefined, undefined]);
  }
  // A zoom goes into A and lands on B, both equally soft once they are grown. Zooming out, A shrinks.
  const zoom = at("zoom", 0.5, "in");
  expect([zoom.a.transform, zoom.b.transform]).toEqual(["scale(1.104)", "scale(1.091)"]);
  expect([zoom.a.filter, zoom.b.filter]).toEqual(["blur(1.41cqw)", "blur(1.43cqw)"]);
  expect(at("zoom", 0.5, "out").a.transform).toBe("scale(0.925)");
  // A blur dissolve softens both where they are.
  const blur = at("blur");
  expect([blur.a, blur.b]).toEqual([{ opacity: 1, filter: "blur(2.01cqw)" }, { opacity: 0.5, filter: "blur(2.01cqw)" }]);
  // A spin turns both the way it goes, larger than the picture so no corner is empty.
  expect([at("spin").a.transform, at("spin").b.transform]).toEqual(["scale(1.380) rotate(-0.190rad)", "scale(1.380) rotate(0.190rad)"]);
  expect([at("spin").a.filter, at("spin").b.filter]).toEqual(["blur(1.20cqw)", "blur(1.20cqw)"]);
  expect(at("spin", 0.5, "right").a.transform).toBe("scale(1.380) rotate(0.190rad)");
  // Light crosses the picture from left to right: warm in its middle, brightest at the cut.
  expect(at("light").dipOverlay!.mixBlendMode).toBe("screen");
  expect(at("light").dipOverlay!.background).toMatch(/^radial-gradient\(100% 100% at 50\.0% 44%, rgb\(255 204 118\) 0\.0%/);
  expect(at("light", 0.25).dipOverlay!.background).toMatch(/at 28\.0% 44%, rgb\(180 144 83\) 0\.0%/);
  // A burn is a slanted band of it.
  expect(at("burn").dipOverlay!.mixBlendMode).toBe("screen");
  expect(at("burn").dipOverlay!.background).toMatch(/^linear-gradient\(111\.4deg, .*rgb\(255 255 133\) 50\.0%/);
});

it("wipes B in behind a soft slanted edge, whichever way it goes", () => {
  const edge = (t: number, direction: StyleGuideTransition["direction"] = "left") => transitionStyles({ ...fade, type: "wipe", direction }, t).b.maskImage;
  expect(edge(0.5)).toBe("linear-gradient(256deg, #000 46.9%, transparent 53.1%)");
  expect((["right", "up", "down"] as const).map(d => edge(0.5, d))).toEqual([104, 4.5, 175.5].map(angle => `linear-gradient(${angle}deg, #000 46.9%, transparent 53.1%)`));
  // The edge starts outside the picture and ends outside it.
  expect([edge(0), edge(1)]).toEqual(["linear-gradient(256deg, #000 -9.2%, transparent -3.1%)", "linear-gradient(256deg, #000 103.1%, transparent 109.2%)"]);
  // Both clips stay where they are, whole.
  const { a, b } = transitionStyles({ ...fade, type: "wipe" }, 0.5);
  expect([a, b.opacity, b.transform]).toEqual([{ opacity: 1 }, 1, undefined]);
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

/** Puts a style with one video sting of `seconds` on the page, for a transition saved as `duration` long. */
async function openVideoSting(seconds: number, duration: number): Promise<StyleGuideTransition> {
  giveVideosFootage(seconds);
  const tr: StyleGuideTransition = { id: "tr_wipe", name: "Logo wipe", type: "sting", duration, direction: "left", graphicId: "gfx_wipe", soundId: "sfx_swoosh", usageRule: "", isDefault: false };
  const style = (id: string, length: number): StyleGuideRecord => ({
    ...guide, id,
    assets: [{ id: "ast_wipe", name: "wipe.webm", size: 512, mime: "video/webm", createdAt: now }],
    transitions: [{ ...tr }],
    graphics: [{ id: "gfx_wipe", name: "Logo wipe", kind: "sting", assetId: "ast_wipe", editableText: false, duration: length, hasAlpha: true, usageRule: "" }],
  });
  const own = style(guide.id, seconds);
  // A style made from this one's file keeps the same ids, and may have been given another wipe since.
  useStyleGuidesStore.setState({ styleGuides: [style("sg_copy", seconds + 1), own] });
  await act(async () => root.render(<Stage guide={own} />));
  return own.transitions[0]!;
}

/** Goes on until the picture changes to clip B, and says how far into its footage the video is then. */
async function toTheCut() {
  for (let i = 0; i < 300 && clipB().opacity !== "1"; i++) await watch(10);
  return video().currentTime;
}

it.each([[0.48, 0.48], [0.8, 0.4], [2, 0.4], [0.3, 0.5]])("plays a video sting of %s s whole with its middle on the cut, for a transition of %s s", async (seconds, duration) => {
  const tr = await openVideoSting(seconds, duration);
  let atSound: number | undefined;
  playSound.mockImplementation(() => { atSound = video().currentTime; });
  await play(tr);
  expect(await toTheCut()).toBeCloseTo(seconds / 2, 1);
  expect(video().style.opacity).toBe("1");
  // Its sound started with it, and it is out of the picture once it has ended.
  expect(atSound).toBe(0);
  await watch(seconds * 500 + 50);
  expect([progress(), video().style.opacity]).toEqual(["100%", "0"]);
  await advance(700);
  expect(stage()).toBeNull();
});

it("plays a video sting again on every press", async () => {
  const tr = await openVideoSting(0.48, 0.48);
  await play(tr);
  await watch(250 + 480 + 100);
  // Pressed once it is over and clip B is held, and then once it is partway through.
  for (const press of ["over", "partway"]) {
    await play(tr);
    await watch(250 + 120);
    expect(video().paused, press).toBe(false);
    expect(video().currentTime, press).toBeCloseTo(0.12, 1);
  }
});

it("keeps a video sting on the cut with reduced motion", async () => {
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: true, media: query, addEventListener() {}, removeEventListener() {} }));
  await play(await openVideoSting(0.8, 0.4));
  expect(await toTheCut()).toBeCloseTo(0.4, 1);
});

it("plays an imported transition's own file over the cut, fitted to its length", async () => {
  giveVideosFootage(1.5);
  const pack = (packId: string, packMode?: StyleGuideTransition["packMode"]): StyleGuideTransition => ({ ...fade, id: `tr_${packId}`, type: "pack", packId, packMode });
  const shown = () => video() && [video().getAttribute("src"), video().muted, video().style.opacity, video().parentElement!.style.mixBlendMode];

  await play(pack("txp_ink", "alpha"));
  expect(shown()).toEqual([api.transitionPackMediaUrl("txp_ink"), true, "0", ""]);
  // Halfway through, the middle of the file covers the cut while the next shot comes in under it.
  await watch(250 + 250);
  expect(shown()).toEqual([api.transitionPackMediaUrl("txp_ink"), true, "1", ""]);
  expect(video().currentTime).toBeCloseTo(0.75, 1);
  expect(Number(clipB().opacity)).toBeCloseTo(0.5, 0);
  await watch(300);
  expect([progress(), video().style.opacity, clipB().opacity]).toEqual(["100%", "0", "1"]);

  // Light on black is added to the picture.
  await play(pack("txp_leak", "screen"));
  expect(shown()).toEqual([api.transitionPackMediaUrl("txp_leak"), true, "0", "screen"]);
  // Without a file the page can show, the next shot only blends in: a missing one, a matte, one saved without how it is laid over.
  await act(async () => video().dispatchEvent(new Event("error")));
  expect(video()).toBeNull();
  await watch(250 + 250);
  expect(Number(clipB().opacity)).toBeCloseTo(0.5, 1);
  await play(pack("txp_matte", "luma"));
  expect(video()).toBeNull();
  await play(pack("txp_old"));
  expect(video()).toBeNull();
});

it("leaves out an imported transition's see-through WebM on a Mac, which would draw it solid over both shots", async () => {
  giveVideosFootage(1.5);
  const file = (path: string, hasAlpha: boolean): TransitionPack => ({ id: path.split(".")[0]!, name: path, fileName: path, path, mode: "alpha", duration: 1.5, hasAlpha, createdAt: now });
  const list = vi.spyOn(api, "transitions").mockResolvedValue({ packs: [file("txp_swipe.webm", true), file("txp_ink.mov", true), file("txp_bars.webm", false)] });
  const system = vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)");
  /** Which file covers the cut halfway through. */
  const halfway = async (packId: string, packMode: StyleGuideTransition["packMode"] = "alpha") => {
    await play({ ...fade, id: `tr_${packId}`, type: "pack", packId, packMode });
    await watch(250 + 250);
    expect(Number(clipB().opacity), packId).toBeCloseTo(0.5, 0);
    return video() && [video().getAttribute("src"), video().style.opacity];
  };
  expect(await halfway("txp_swipe")).toBeNull();
  // Any other file it draws as the video does: one that isn't a WebM, or a WebM with nothing to see through.
  expect(await halfway("txp_ink")).toEqual([api.transitionPackMediaUrl("txp_ink"), "1"]);
  expect(await halfway("txp_bars")).toEqual([api.transitionPackMediaUrl("txp_bars"), "1"]);
  // Light on black counts as it is, see-through or not.
  expect(await halfway("txp_swipe", "screen")).toEqual([api.transitionPackMediaUrl("txp_swipe"), "1"]);

  // Windows shows it as it is, without asking what it is.
  list.mockClear();
  system.mockReturnValue("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36 Edg/142.0.0.0");
  expect(await halfway("txp_swipe")).toEqual([api.transitionPackMediaUrl("txp_swipe"), "1"]);
  expect(list).not.toHaveBeenCalled();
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
