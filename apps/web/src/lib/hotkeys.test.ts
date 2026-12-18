// @vitest-environment happy-dom
import { act, createElement, useRef } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { arrowSeekTime, focusRingTakesEscape, handleCutArrow, ignorePageShortcut, isComposing, isEditableTarget, matchStepShortcut, mediaPlaying, playbackArrowTime, useComparisonShortcut, useHotkeys } from "./hotkeys";
import { joinClock } from "./joinClock";
import { player } from "./player";
import { usePlayerStore } from "../stores/player";
import { matchesShortcut, resetShortcutsStore, SHORTCUT_ACTIONS, useShortcutsStore } from "../stores/shortcuts";

afterEach(() => {
  usePlayerStore.getState().setPlaying(false);
  resetShortcutsStore();
  document.body.innerHTML = "";
});

function keyOn(target: Element, key: string) {
  const e = new KeyboardEvent("keydown", { key, bubbles: true });
  Object.defineProperty(e, "target", { value: target });
  return e;
}
const spaceOn = (target: Element) => keyOn(target, " ");

/** A picker's trigger as PreferenceSelect renders it. A choice leaves focus on it. */
function picker(expanded: boolean) {
  const trigger = document.body.appendChild(document.createElement("button"));
  trigger.setAttribute("role", "combobox");
  trigger.setAttribute("aria-expanded", String(expanded));
  return trigger;
}

it("lets a focused button take Space while nothing plays", () => {
  const fit = document.body.appendChild(document.createElement("button"));
  expect(ignorePageShortcut(spaceOn(fit))).toBe(true);
});

it("keeps Space as pause while playing, even on a focused button", () => {
  const fit = document.body.appendChild(document.createElement("button"));
  usePlayerStore.getState().setPlaying(true);
  expect(ignorePageShortcut(spaceOn(fit))).toBe(false);
});

it("leaves Space and Esc to the page when a cut's edge handle has focus", () => {
  const cutHandle = document.body.appendChild(document.createElement("button"));
  cutHandle.setAttribute("data-cut-handle", "start");
  expect(ignorePageShortcut(spaceOn(cutHandle))).toBe(false);
  expect(ignorePageShortcut(keyOn(cutHandle, "Escape"))).toBe(false);

  const rangeHandle = document.body.appendChild(document.createElement("button"));
  rangeHandle.setAttribute("data-range-handle", "start");
  expect(ignorePageShortcut(spaceOn(rangeHandle))).toBe(false);
  expect(ignorePageShortcut(keyOn(rangeHandle, "Escape"))).toBe(true);
});

it("runs page shortcuts while a closed picker still has focus", () => {
  const closed = picker(false);
  expect(isEditableTarget(closed)).toBe(false);
  for (const key of ["k", "ArrowRight", "Escape"]) expect(ignorePageShortcut(keyOn(closed, key))).toBe(false);
});

it("lets a closed picker take Space while nothing plays", () => {
  expect(ignorePageShortcut(spaceOn(picker(false)))).toBe(true);
});

it("leaves the keys to a picker while its list is open", () => {
  const open = picker(true);
  expect(isEditableTarget(open)).toBe(true);
  expect(ignorePageShortcut(keyOn(open, "k"))).toBe(true);
});

it("keeps a text field editable whatever its role", () => {
  const note = document.createElement("div");
  note.setAttribute("contenteditable", "true");
  for (const field of [document.createElement("input"), document.createElement("textarea"), note]) {
    document.body.append(field);
    expect(isEditableTarget(field)).toBe(true);
    field.setAttribute("role", "combobox");
    field.setAttribute("aria-expanded", "false");
    expect(isEditableTarget(field)).toBe(true);
    expect(ignorePageShortcut(keyOn(field, "k"))).toBe(true);
  }
});

it("leaves Esc to a small popover that is open, so one press doesn't also close what's behind it", () => {
  const popover = document.createElement("div");
  popover.setAttribute("data-escape-owner", "");
  document.body.append(popover);
  try {
    expect(ignorePageShortcut(new KeyboardEvent("keydown", { key: "Escape" }))).toBe(true);
    // Other keys still reach the page: the timeline's own zoom keys work while its controls are open.
    expect(ignorePageShortcut(new KeyboardEvent("keydown", { key: "0" }))).toBe(false);
  } finally { popover.remove(); }
  expect(ignorePageShortcut(new KeyboardEvent("keydown", { key: "Escape" }))).toBe(false);
});

it("skips one second with an arrow and one frame with Shift, without drifting", () => {
  expect(arrowSeekTime(10, "ArrowRight", false)).toBe(11);
  expect(arrowSeekTime(10, "ArrowLeft", false)).toBe(9);
  expect(arrowSeekTime(10, "ArrowLeft", true)).toBe(299 / 30);
  expect(arrowSeekTime(10, "ArrowRight", true)).toBe(301 / 30);
  expect(arrowSeekTime(10, "ArrowLeft", true, 24)).toBe(239 / 24);
  expect(arrowSeekTime(10, "ArrowRight", true, 24)).toBe(241 / 24);
  // Repeated second skips from an awkward time stay exact.
  let time = 0.1;
  for (let i = 0; i < 3; i++) time = arrowSeekTime(time, "ArrowRight", false);
  expect(time).toBe(3.1);
  // Repeated frame skips stay on exact frame boundaries, including NTSC rates and quantized video clocks.
  let frameTime = 0;
  for (let i = 0; i < 30; i++) frameTime = arrowSeekTime(frameTime, "ArrowRight", true, 30);
  expect(frameTime).toBe(1);
  let ntscTime = 0;
  for (let i = 0; i < 30; i++) ntscTime = arrowSeekTime(ntscTime, "ArrowRight", true, 30000 / 1001);
  expect(ntscTime).toBeCloseTo(1.001, 10);
  expect(arrowSeekTime(10.033, "ArrowRight", true, 30)).toBe(302 / 30);
  // Paused mid-frame (frame 300 at 30fps): ← goes to 299, → goes to 301 (never staying on 300 or skipping 301).
  expect(arrowSeekTime(10.02, "ArrowLeft", true, 30)).toBe(299 / 30);
  expect(arrowSeekTime(10.02, "ArrowRight", true, 30)).toBe(301 / 30);
  // The caller clamps: a skip back from the start is before it.
  expect(arrowSeekTime(0.5, "ArrowLeft", false)).toBe(-0.5);
  expect(arrowSeekTime(0, "ArrowLeft", true, 30)).toBe(-1 / 30);
});

it("matches configured 1-second and 1-frame step shortcuts including keys without Shift", () => {
  const key = (init: Partial<KeyboardEventInit> & { key: string }) => ({
    key: init.key,
    code: init.code ?? "",
    metaKey: !!init.metaKey,
    ctrlKey: !!init.ctrlKey,
    altKey: !!init.altKey,
    shiftKey: !!init.shiftKey,
  });

  // Defaults: ← / → move 1 second and Shift+← / Shift+→ move 1 frame.
  expect(matchStepShortcut(key({ key: "ArrowLeft" }))).toEqual({ dir: "ArrowLeft", frame: false });
  expect(matchStepShortcut(key({ key: "ArrowRight" }))).toEqual({ dir: "ArrowRight", frame: false });
  expect(matchStepShortcut(key({ key: "ArrowLeft", shiftKey: true }))).toEqual({ dir: "ArrowLeft", frame: true });
  expect(matchStepShortcut(key({ key: "ArrowRight", shiftKey: true }))).toEqual({ dir: "ArrowRight", frame: true });
  expect(matchStepShortcut(key({ key: "," }))).toBeNull();

  // Rebound to non-Shift keys (, and .): moves 1 frame without holding Shift.
  useShortcutsStore.getState().setBinding("stepFrameBack", ",");
  useShortcutsStore.getState().setBinding("stepFrameForward", ".");
  expect(matchStepShortcut(key({ key: ",", code: "Comma" }))).toEqual({ dir: "ArrowLeft", frame: true });
  expect(matchStepShortcut(key({ key: ".", code: "Period" }))).toEqual({ dir: "ArrowRight", frame: true });
  expect(matchStepShortcut(key({ key: "ArrowLeft", shiftKey: true }))).toBeNull();

  // Swapped arrows: plain ← / → move 1 frame without Shift, Shift+← / Shift+→ move 1 second.
  useShortcutsStore.getState().resetAll();
  useShortcutsStore.getState().swapBindings("stepFrameBack", "stepBack", "ArrowLeft");
  useShortcutsStore.getState().swapBindings("stepFrameForward", "stepForward", "ArrowRight");
  expect(matchStepShortcut(key({ key: "ArrowLeft" }))).toEqual({ dir: "ArrowLeft", frame: true });
  expect(matchStepShortcut(key({ key: "ArrowRight" }))).toEqual({ dir: "ArrowRight", frame: true });
  expect(matchStepShortcut(key({ key: "ArrowLeft", shiftKey: true }))).toEqual({ dir: "ArrowLeft", frame: false });
  expect(matchStepShortcut(key({ key: "ArrowRight", shiftKey: true }))).toEqual({ dir: "ArrowRight", frame: false });
});

it("clamps a step back before media start onto the opening join instead of inside a cut opening", () => {
  const clock = joinClock([{ start: 0, end: 5 }], 30);
  vi.spyOn(player, "mediaTime").mockImplementation(t => clock.toMedia(t));
  vi.spyOn(player, "viewTime").mockImplementation(t => clock.toView(t));
  try {
    expect(playbackArrowTime(5.5, "ArrowLeft", false, 30)).toBe(5);
    expect(playbackArrowTime(5.5, "ArrowRight", false, 30)).toBe(6.5);
  } finally {
    vi.restoreAllMocks();
  }
});

it("steps between cuts once for each plain ↑ or ↓ press, and leaves every other key alone", () => {
  const step = vi.fn();
  const press = (init: KeyboardEventInit) => {
    const e = new KeyboardEvent("keydown", { cancelable: true, ...init });
    return { handled: handleCutArrow(e, step), prevented: e.defaultPrevented };
  };
  expect(press({ key: "ArrowDown" })).toEqual({ handled: true, prevented: true });
  expect(press({ key: "ArrowUp" })).toEqual({ handled: true, prevented: true });
  expect(step.mock.calls).toEqual([[1], [-1]]);
  // A held key scrolls nothing and steps no further.
  expect(press({ key: "ArrowDown", repeat: true })).toEqual({ handled: true, prevented: true });
  // An input method choosing a candidate with the arrows is not a step.
  expect(press({ key: "ArrowDown", isComposing: true })).toEqual({ handled: true, prevented: true });
  expect(step).toHaveBeenCalledTimes(2);
  // ← and → are the player's, and Shift with an arrow is a selection.
  for (const init of [{ key: "ArrowLeft" }, { key: "ArrowRight" }, { key: "ArrowDown", shiftKey: true }, { key: "j" }]) {
    expect(press(init)).toEqual({ handled: false, prevented: false });
  }
  expect(step).toHaveBeenCalledTimes(2);
});

it("knows an input method is composing, including Safari's Enter that commits it", () => {
  expect(isComposing({ isComposing: true })).toBe(true);
  expect(isComposing({ nativeEvent: new KeyboardEvent("keydown", { isComposing: true }) })).toBe(true);
  expect(isComposing({ isComposing: false, keyCode: 229 })).toBe(true);
  expect(isComposing({ isComposing: false, keyCode: 13 })).toBe(false);
  expect(isComposing({})).toBe(false);
});

it("counts a playing video anywhere on the page as playing", () => {
  expect(mediaPlaying()).toBe(false);
  const video = document.body.appendChild(document.createElement("video"));
  expect(mediaPlaying()).toBe(false);
  Object.defineProperty(video, "paused", { value: false });
  expect(mediaPlaying()).toBe(true);
});

it("leaves page shortcuts to an open dialog or menu, to a key already handled, and to a modifier combination", () => {
  const key = (init: KeyboardEventInit = {}) => new KeyboardEvent("keydown", { key: "k", cancelable: true, ...init });
  expect(ignorePageShortcut(key())).toBe(false);
  for (const init of [{ metaKey: true }, { ctrlKey: true }, { altKey: true }]) expect(ignorePageShortcut(key(init))).toBe(true);
  const handled = key();
  handled.preventDefault();
  expect(ignorePageShortcut(handled)).toBe(true);
  const menu = document.body.appendChild(document.createElement("div"));
  menu.setAttribute("role", "menu");
  expect(ignorePageShortcut(key())).toBe(true);
  menu.remove();

  // Inside its own open drawer, a clip keeps its keys unless a menu is open in that drawer.
  const drawer = document.body.appendChild(document.createElement("dialog"));
  drawer.setAttribute("open", "");
  const clip = drawer.appendChild(document.createElement("div"));
  const inside = keyOn(clip, "k");
  expect(ignorePageShortcut(inside)).toBe(true);
  expect(ignorePageShortcut(inside, clip)).toBe(false);
  drawer.appendChild(document.createElement("div")).setAttribute("data-shortcut-overlay", "");
  expect(ignorePageShortcut(inside, clip)).toBe(true);
  // A key from outside the drawer is the drawer's, not the page's.
  expect(ignorePageShortcut(key(), clip)).toBe(true);
});

it("runs a page's shortcut with its latest handler, skips typing, and stops when the page goes", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const seen: string[] = [];
  function Page({ name, compare }: { name: string; compare: boolean }) {
    const owner = useRef<HTMLDivElement>(null);
    useHotkeys(e => seen.push(`${name} down ${e.key}`), e => seen.push(`${name} up ${e.key}`));
    useComparisonShortcut(compare, () => seen.push(`${name} compare`), owner);
    return createElement("div", { ref: owner }, createElement("input"));
  }
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const press = (key: string, init: KeyboardEventInit = {}, on: EventTarget = window) => on.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }));
  try {
    await act(async () => root.render(createElement(Page, { name: "first", compare: true })));
    press("k");
    window.dispatchEvent(new KeyboardEvent("keyup", { key: "k" }));
    await act(async () => root.render(createElement(Page, { name: "second", compare: true })));
    press("k");
    // Typing in a field is not a shortcut.
    press("k", {}, host.querySelector("input")!);
    // Before/After switches once per press, not while held or with Shift.
    press("\\");
    press("\\", { repeat: true });
    press("\\", { shiftKey: true });
    await act(async () => root.render(createElement(Page, { name: "third", compare: false })));
    press("\\");
    expect(seen).toEqual(["first down k", "first up k", "second down k", "second down \\", "second compare", "second down \\", "second down \\", "third down \\"]);
    await act(async () => root.unmount());
    press("k");
    expect(seen).toHaveLength(8);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("runs shortcuts on keyboards of other countries, and never from words being typed", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const computer = vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Macintosh");
  const did: string[] = [];
  function Page() {
    useHotkeys(e => { for (const { id } of SHORTCUT_ACTIONS) if (id !== "compare" && matchesShortcut(e, id)) did.push(id); });
    useComparisonShortcut(true, () => did.push("compare"));
    return createElement("div", null, createElement("input"), createElement("textarea"), createElement("div", { contentEditable: true, suppressContentEditableWarning: true }));
  }
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const press = (init: KeyboardEventInit, on: EventTarget = document.body) => {
    did.length = 0;
    on.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));
    return [...did];
  };
  const keys: [KeyboardEventInit, string[]][] = [
    [{ key: "k", code: "KeyK" }, ["keep"]],
    [{ key: "л", code: "KeyK" }, ["keep"]], // Russian
    [{ key: "ㅏ", code: "KeyK" }, ["keep"]], // Korean
    [{ key: "0", code: "Digit0", shiftKey: true }, ["zoomFit"]], // French
    [{ key: "\\", code: "Digit7", altKey: true, shiftKey: true }, ["compare"]], // German, on a Mac
  ];
  try {
    await act(async () => root.render(createElement(Page)));
    for (const [init, runs] of keys) {
      expect([init.key, press(init)]).toEqual([init.key, runs]);
      for (const field of host.querySelectorAll("input, textarea, [contenteditable]")) {
        for (const isComposing of [false, true]) expect([init.key, press({ ...init, isComposing }, field)]).toEqual([init.key, []]);
      }
    }
    // Elsewhere Alt with a key is a shortcut of its own.
    computer.mockReturnValue("Windows NT 10.0");
    expect(press(keys.at(-1)![0])).toEqual([]);
  } finally {
    await act(async () => root.unmount());
    computer.mockRestore();
    vi.unstubAllGlobals();
  }
});

/** A row of the edits column as ReviewRail renders it. */
function editsRow() {
  const rail = document.body.appendChild(document.createElement("aside"));
  rail.className = "review-rail";
  const row = rail.appendChild(document.createElement("ol")).appendChild(document.createElement("li")).appendChild(document.createElement("button"));
  row.closest("ol")!.className = "simple-pass-list simple-edits";
  row.className = "simple-edit";
  return row;
}

it("lets a ringed row of the edits column lose its ring on the first Esc, before anything else Esc does", () => {
  const row = editsRow();
  row.focus();
  const first = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  Object.defineProperty(first, "target", { value: row });
  expect(ignorePageShortcut(first)).toBe(true);
  expect(first.defaultPrevented).toBe(true);
  expect(document.activeElement).not.toBe(row);
  // The next Esc goes to the page as before.
  expect(ignorePageShortcut(keyOn(document.body, "Escape"))).toBe(false);
});

it("leaves Esc alone for an edits row that isn't focused, and for other keys", () => {
  const row = editsRow();
  expect(focusRingTakesEscape(keyOn(row, "Escape"))).toBe(false);
  row.focus();
  expect(focusRingTakesEscape(keyOn(row, "k"))).toBe(false);
  expect(document.activeElement).toBe(row);
  const other = document.body.appendChild(document.createElement("button"));
  other.focus();
  expect(focusRingTakesEscape(keyOn(other, "Escape"))).toBe(false);
});

it("lets Esc remove the focus ring on conversation rows, chat icons and section buttons in the edits rail", () => {
  const rail = document.body.appendChild(document.createElement("aside"));
  rail.className = "review-rail";
  const conversation = rail.appendChild(document.createElement("button"));
  conversation.className = "conversation-row";
  const chatWrap = rail.appendChild(document.createElement("span"));
  chatWrap.className = "edit-conversation";
  const chatButton = chatWrap.appendChild(document.createElement("button"));
  const section = rail.appendChild(document.createElement("button"));
  section.className = "review-sec";

  for (const control of [conversation, chatButton, section]) {
    control.focus();
    const esc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    Object.defineProperty(esc, "target", { value: control });
    expect(ignorePageShortcut(esc)).toBe(true);
    expect(esc.defaultPrevented).toBe(true);
    expect(document.activeElement).not.toBe(control);
  }
});

it("leaves Space to playback for edits rail rows, workspace menu/dialog triggers and quiet-focused buttons", () => {
  const workspace = document.body.appendChild(document.createElement("main"));
  workspace.setAttribute("data-workspace", "");
  const rail = workspace.appendChild(document.createElement("aside"));
  rail.className = "review-rail";
  const conversation = rail.appendChild(document.createElement("button"));
  conversation.className = "conversation-row";
  const edit = rail.appendChild(document.createElement("button"));
  edit.className = "simple-edit";
  const chatWrap = rail.appendChild(document.createElement("span"));
  chatWrap.className = "edit-conversation";
  const chatButton = chatWrap.appendChild(document.createElement("button"));
  const section = rail.appendChild(document.createElement("button"));
  section.className = "review-sec";

  const more = workspace.appendChild(document.createElement("button"));
  more.setAttribute("aria-haspopup", "menu");
  const media = workspace.appendChild(document.createElement("button"));
  media.setAttribute("aria-haspopup", "dialog");
  const speed = workspace.appendChild(document.createElement("button"));
  speed.className = "playback-speed-trigger";

  const quiet = document.body.appendChild(document.createElement("button"));
  quiet.dataset.quietFocus = "";

  for (const control of [conversation, edit, chatButton, section, more, media, speed, quiet]) {
    expect(ignorePageShortcut(spaceOn(control))).toBe(false);
  }
});
