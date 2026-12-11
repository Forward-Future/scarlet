// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { desktop } from "../lib/desktop";
import { flushSaves } from "../lib/pendingSaves";
import {
  bindingTokens,
  DEFAULT_WHEEL_PAN,
  DEFAULT_WHEEL_ZOOM,
  eventToBinding,
  formatBinding,
  holdsModifier,
  interfaceZoomShortcut,
  modifierLabel,
  matchesBinding,
  matchesShortcut,
  matchesShortcutRelease,
  matchesZoomShortcut,
  resetShortcutsStore,
  restoreShortcuts,
  SHORTCUT_PRESETS,
  timelineZoomWheelHint,
  useShortcutsStore,
  validateBinding,
} from "./shortcuts";

beforeEach(() => {
  localStorage.clear();
  resetShortcutsStore();
});

afterEach(() => {
  localStorage.clear();
  resetShortcutsStore();
});

it("defaults to Scarlet default preset and switches cleanly to Video editor (J/K/L)", () => {
  const s = useShortcutsStore.getState();
  expect(s.preset).toBe("default");
  expect(s.bindings.keep).toBe("K");
  expect(s.bindings.speedUp).toBe("L");
  expect(s.bindings.speedDown).toBe("Shift+L");
  expect(s.bindings.shuttleBack).toBeNull();
  expect(s.bindings.chatBack).toBe("Mod+J");
  expect(s.bindings.chatPause).toBe("Mod+K");
  expect(s.bindings.chatForward).toBe("Mod+L");

  s.setPreset("jkl");
  const jkl = useShortcutsStore.getState();
  expect(jkl.preset).toBe("jkl");
  expect(jkl.bindings.shuttleBack).toBe("J");
  expect(jkl.bindings.shuttleStop).toBe("K");
  expect(jkl.bindings.shuttleForward).toBe("L");
  expect(jkl.bindings.keep).toBe("A");
  expect(jkl.bindings.speedUp).toBe("]");
  expect(jkl.bindings.speedDown).toBe("[");
  expect(JSON.parse(localStorage.getItem("scarlet.shortcuts.v1")!)).toEqual({ preset: "jkl", overrides: {} });
});

it("detects conflicts within the same scope, blocks reserved keys, and requires modifiers in chat", () => {
  const { bindings } = useShortcutsStore.getState();

  // Conflict in workspace scope: K is used by Keep.
  const conflict = validateBinding(bindings, "shuttleStop", "K", true);
  expect(conflict.ok).toBe(false);
  expect(conflict.conflictId).toBe("keep");

  // Reserved system keys stay locked.
  for (const reserved of ["Escape", "/", "Enter", "Tab", "?", "Mod+,", "Mod+Shift+B", "Mod++", "Mod+=", "Mod+-", "Mod+0", "Mod+Z"]) {
    const res = validateBinding(bindings, "keep", reserved, true);
    expect(res.ok).toBe(false);
    expect(res.conflictId).toBeUndefined();
  }

  // Chat shortcuts require a modifier so typing stays untouched.
  const plainChat = validateBinding(bindings, "chatBack", "J", true);
  expect(plainChat.ok).toBe(false);
  expect(plainChat.error).toMatch(/⌘ or ⌥/);

  // Binding Cmd+ArrowLeft in chat is allowed with an OS heads-up warning.
  const arrowChat = validateBinding(bindings, "chatBack", "Mod+ArrowLeft", true);
  expect(arrowChat.ok).toBe(true);
  expect(arrowChat.warning).toMatch(/start or end of a line/);
});

it("keeps app-wide shortcuts available when restoring older presets and overrides", () => {
  restoreShortcuts({
    preset: "mine",
    customPresets: [{ id: "mine", name: "Mine", bindings: { zoomIn: "Mod++", zoomOut: "Mod+-", zoomFit: "Mod+0" } }],
    overrides: { revise: "Mod+Shift+B", keep: "G", chatBack: "Mod+=" },
  });
  expect(useShortcutsStore.getState().bindings).toMatchObject({
    revise: "R", keep: "G", chatBack: "Mod+J", zoomIn: "+", zoomOut: "-", zoomFit: "0",
  });
});

it.each([true, false])("keeps interface zoom and timeline zoom separate (mac=%s)", mac => {
  const mod = { metaKey: mac, ctrlKey: !mac };
  for (const [key, action, timeline] of [
    ["+", "in", "zoomIn"], ["=", "in", "zoomIn"], ["-", "out", "zoomOut"], ["0", "reset", "zoomFit"],
  ] as const) {
    const plain = new KeyboardEvent("keydown", { key, shiftKey: key === "+" });
    expect(interfaceZoomShortcut(plain, mac)).toBeUndefined();
    expect(matchesZoomShortcut(plain, timeline)).toBe(true);
    const modified = new KeyboardEvent("keydown", { key, shiftKey: key === "+", ...mod });
    expect(interfaceZoomShortcut(modified, mac)).toBe(action);
    expect(matchesZoomShortcut(modified, timeline)).toBe(false);
    expect(interfaceZoomShortcut(modified, !mac)).toBeUndefined();
  }
  const key = (options: KeyboardEventInit) => new KeyboardEvent("keydown", { key: "+", ...mod, ...options });
  expect(interfaceZoomShortcut(key({ code: "NumpadAdd" }), mac)).toBe("in");
  expect(interfaceZoomShortcut(key({ key: "0", code: "Digit0", shiftKey: true }), mac)).toBe("reset");
  expect(interfaceZoomShortcut(key({ key: ")", code: "Digit0", shiftKey: true }), mac)).toBeUndefined();
  expect(interfaceZoomShortcut(key({ altKey: true }), mac)).toBeUndefined();
  expect(interfaceZoomShortcut(key({ ctrlKey: true, metaKey: true }), mac)).toBeUndefined();
  expect(interfaceZoomShortcut(key({ isComposing: true }), mac)).toBeUndefined();
  const claimed = key({ cancelable: true });
  claimed.preventDefault();
  expect(interfaceZoomShortcut(claimed, mac)).toBeUndefined();
});

it("supports swapping, replacing, single-row reset, and resetting all overrides", () => {
  const store = useShortcutsStore.getState();
  store.swapBindings("revise", "reject", "X");
  expect(useShortcutsStore.getState().bindings.revise).toBe("X");
  expect(useShortcutsStore.getState().bindings.reject).toBe("R");
  expect(Object.keys(useShortcutsStore.getState().overrides).sort()).toEqual(["reject", "revise"]);

  store.resetOne("revise");
  expect(useShortcutsStore.getState().bindings.revise).toBe(SHORTCUT_PRESETS.default.bindings.revise);
  expect(useShortcutsStore.getState().bindings.reject).toBe("X");

  // Rebinding a single key and resetting it leaves other bindings untouched.
  store.setBinding("revise", "Q");
  expect(useShortcutsStore.getState().bindings.revise).toBe("Q");
  store.resetOne("revise");
  expect(useShortcutsStore.getState().bindings.revise).toBe("R");

  store.replaceBinding("shuttleStop", "keep", "K");
  expect(useShortcutsStore.getState().bindings.shuttleStop).toBe("K");
  expect(useShortcutsStore.getState().bindings.keep).toBeNull();

  store.resetAll();
  expect(useShortcutsStore.getState().overrides).toEqual({});
  expect(useShortcutsStore.getState().bindings).toEqual(SHORTCUT_PRESETS.default.bindings);
});

it("normalizes keyboard events including macOS Option+X and matches bindings accurately", () => {
  expect(eventToBinding({ key: " ", code: "Space", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false })).toBe("Space");
  expect(eventToBinding({ key: "j", code: "KeyJ", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false })).toBe("Mod+J");
  expect(eventToBinding({ key: "≈", code: "KeyX", metaKey: false, ctrlKey: false, altKey: true, shiftKey: false })).toBe("Alt+X");
  expect(eventToBinding({ key: "L", code: "KeyL", metaKey: false, ctrlKey: false, altKey: false, shiftKey: true })).toBe("Shift+L");
  expect(eventToBinding({ key: "Meta", code: "MetaLeft", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false })).toBeNull();

  expect(matchesBinding({ key: "≈", code: "KeyX", metaKey: false, ctrlKey: false, altKey: true, shiftKey: false }, "Alt+X")).toBe(true);
  expect(matchesBinding({ key: "ArrowLeft", code: "ArrowLeft", metaKey: false, ctrlKey: false, altKey: false, shiftKey: true }, "Shift+ArrowLeft")).toBe(true);
  expect(matchesBinding({ key: "ArrowLeft", code: "ArrowLeft", metaKey: false, ctrlKey: false, altKey: false, shiftKey: true }, "ArrowLeft")).toBe(false);
  expect(matchesShortcut({ key: "j", code: "KeyJ", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false }, "chatBack")).toBe(true);

  expect(bindingTokens("Mod+Shift+L", true)).toEqual(["⌘", "⇧", "L"]);
  expect(bindingTokens("Mod+Shift+L", false)).toEqual(["Ctrl", "Shift", "L"]);
  expect(formatBinding("Alt+X", true)).toBe("⌥ X");
  expect(formatBinding("Alt+X", false)).toBe("Alt+X");
});

it("handles shortcuts bound to + with and without modifiers", () => {
  expect(eventToBinding({ key: "+", code: "Equal", metaKey: false, ctrlKey: false, altKey: false, shiftKey: true })).toBe("+");
  expect(eventToBinding({ key: "+", code: "Equal", metaKey: true, ctrlKey: false, altKey: false, shiftKey: true })).toBe("Mod++");
  expect(eventToBinding({ key: "+", code: "Equal", metaKey: false, ctrlKey: false, altKey: true, shiftKey: true })).toBe("Alt++");

  expect(bindingTokens("+", true)).toEqual(["+"]);
  expect(bindingTokens("Mod++", true)).toEqual(["⌘", "+"]);
  expect(bindingTokens("Alt++", true)).toEqual(["⌥", "+"]);
  expect(bindingTokens("Mod++", false)).toEqual(["Ctrl", "+"]);
  expect(bindingTokens("Alt++", false)).toEqual(["Alt", "+"]);

  expect(matchesBinding({ key: "+", code: "Equal", metaKey: false, ctrlKey: false, altKey: false, shiftKey: true }, "+")).toBe(true);
  expect(matchesBinding({ key: "=", code: "Equal", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false }, "+")).toBe(false);
  expect(matchesBinding({ key: "+", code: "Equal", metaKey: true, ctrlKey: false, altKey: false, shiftKey: true }, "Mod++")).toBe(true);
  expect(matchesBinding({ key: "=", code: "Equal", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false }, "Mod++")).toBe(false);
  expect(matchesBinding({ key: "+", code: "Equal", metaKey: false, ctrlKey: false, altKey: false, shiftKey: true }, "Mod++")).toBe(false);
  expect(matchesBinding({ key: "+", code: "Equal", metaKey: false, ctrlKey: false, altKey: true, shiftKey: true }, "Alt++")).toBe(true);
  expect(matchesBinding({ key: "=", code: "Equal", metaKey: false, ctrlKey: false, altKey: true, shiftKey: false }, "Alt++")).toBe(false);

  useShortcutsStore.getState().setBinding("voiceHold", "+");
  expect(matchesShortcutRelease({ key: "+", code: "Equal", altKey: false }, "voiceHold")).toBe(true);
  expect(matchesShortcutRelease({ key: "=", code: "Equal", altKey: false }, "voiceHold")).toBe(false);

  useShortcutsStore.getState().setBinding("voiceHold", "Mod++");
  expect(matchesShortcutRelease({ key: "+", code: "Equal", altKey: false }, "voiceHold")).toBe(true);
  expect(matchesShortcutRelease({ key: "=", code: "Equal", altKey: false }, "voiceHold")).toBe(false);
});

it("allows rebinding 1-frame step keys without Shift independently of 1-second step keys", () => {
  const { bindings } = useShortcutsStore.getState();
  expect(bindings).toMatchObject({
    stepBack: "ArrowLeft",
    stepForward: "ArrowRight",
    stepFrameBack: "Shift+ArrowLeft",
    stepFrameForward: "Shift+ArrowRight",
  });

  // Shift + ← / → belong to the 1-frame step actions by default, so another workspace action conflicts with them.
  const forward = validateBinding(bindings, "keep", "Shift+ArrowRight", true);
  expect(forward.ok).toBe(false);
  expect(forward.conflictId).toBe("stepFrameForward");
  expect(forward.error).toBe("⇧ → is currently used by “Forward 1 frame”.");
  const back = validateBinding(bindings, "revise", "Shift+ArrowLeft", true);
  expect(back.ok).toBe(false);
  expect(back.conflictId).toBe("stepFrameBack");

  // Rebinding 1-frame step to keys without Shift (such as , / .) works without conflicting and frees Shift + ← / →.
  const store = useShortcutsStore.getState();
  expect(validateBinding(bindings, "stepFrameBack", ",", true).ok).toBe(true);
  expect(validateBinding(bindings, "stepFrameForward", ".", true).ok).toBe(true);
  store.setBinding("stepFrameBack", ",");
  store.setBinding("stepFrameForward", ".");
  const custom = useShortcutsStore.getState().bindings;
  expect(custom).toMatchObject({
    stepBack: "ArrowLeft",
    stepForward: "ArrowRight",
    stepFrameBack: ",",
    stepFrameForward: ".",
  });
  expect(validateBinding(custom, "keep", "Shift+ArrowRight", true).ok).toBe(true);
  expect(matchesShortcut({ key: ",", code: "Comma", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false }, "stepFrameBack")).toBe(true);
  expect(matchesShortcut({ key: ".", code: "Period", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false }, "stepFrameForward")).toBe(true);

  // Swapping 1-frame and 1-second arrows lets ← / → step 1 frame without Shift, and resetOne restores the pair cleanly.
  store.resetAll();
  store.swapBindings("stepFrameBack", "stepBack", "ArrowLeft");
  store.swapBindings("stepFrameForward", "stepForward", "ArrowRight");
  expect(useShortcutsStore.getState().bindings).toMatchObject({
    stepFrameBack: "ArrowLeft",
    stepFrameForward: "ArrowRight",
    stepBack: "Shift+ArrowLeft",
    stepForward: "Shift+ArrowRight",
  });
  store.resetOne("stepFrameBack");
  expect(useShortcutsStore.getState().bindings).toMatchObject({ stepBack: "ArrowLeft", stepFrameBack: "Shift+ArrowLeft" });

  // Replacing Forward 1 frame leaves Forward 1 second intact, and resetting Forward 1 frame restores Keep cleanly.
  store.resetAll();
  store.replaceBinding("keep", "stepFrameForward", "Shift+ArrowRight");
  expect(useShortcutsStore.getState().bindings).toMatchObject({ keep: "Shift+ArrowRight", stepFrameForward: null, stepForward: "ArrowRight" });
  store.resetOne("stepFrameForward");
  expect(useShortcutsStore.getState().bindings).toMatchObject({ keep: "K", stepFrameForward: "Shift+ArrowRight", stepForward: "ArrowRight" });

  // Upgrading a saved config that already put Keep on Shift+→ keeps the user's binding and leaves Forward 1 frame unassigned.
  expect(restart({ preset: "default", overrides: { keep: "Shift+ArrowRight" }, customPresets: [] }).bindings)
    .toMatchObject({ keep: "Shift+ArrowRight", stepFrameForward: null, stepForward: "ArrowRight" });
});

it("ends a hold when a modifier of its shortcut is let go before the key", () => {
  // macOS never sends the letter's keyup while ⌘ is down: the ⌘ keyup is the only release there is.
  useShortcutsStore.getState().setBinding("voiceHold", "Mod+J");
  expect(matchesShortcutRelease({ key: "Meta", code: "MetaLeft", altKey: false }, "voiceHold")).toBe(true);
  expect(matchesShortcutRelease({ key: "Control", code: "ControlLeft", altKey: false }, "voiceHold")).toBe(true);
  expect(matchesShortcutRelease({ key: "j", code: "KeyJ", altKey: false }, "voiceHold")).toBe(true);
  expect(matchesShortcutRelease({ key: "Shift", code: "ShiftLeft", altKey: false }, "voiceHold")).toBe(false);

  useShortcutsStore.getState().setBinding("voiceHold", "Alt+V");
  expect(matchesShortcutRelease({ key: "Alt", code: "AltLeft", altKey: false }, "voiceHold")).toBe(true);
  expect(matchesShortcutRelease({ key: "Meta", code: "MetaLeft", altKey: false }, "voiceHold")).toBe(false);

  useShortcutsStore.getState().setBinding("voiceHold", "Shift+V");
  expect(matchesShortcutRelease({ key: "Shift", code: "ShiftLeft", altKey: false }, "voiceHold")).toBe(true);

  // A shifted symbol let go Shift-first: the key's own keyup then reports another character ("=" for "+").
  useShortcutsStore.getState().setBinding("voiceHold", "+");
  expect(matchesShortcutRelease({ key: "Shift", code: "ShiftLeft", altKey: false }, "voiceHold")).toBe(true);

  // A plain key isn't released by a modifier that happens to be pressed and let go meanwhile.
  useShortcutsStore.getState().setBinding("voiceHold", "V");
  for (const key of ["Meta", "Control", "Alt", "Shift"]) {
    expect(matchesShortcutRelease({ key, code: `${key}Left`, altKey: false }, "voiceHold")).toBe(false);
  }
});

it("reads macOS Option dead keys (⌥E, ⌥U, ⌥I, ⌥N, ⌥`) from the key pressed", () => {
  const dead = (code: string) => ({ key: "Dead", code, metaKey: false, ctrlKey: false, altKey: true, shiftKey: false });
  expect(eventToBinding(dead("KeyE"))).toBe("Alt+E");
  expect(eventToBinding(dead("KeyU"))).toBe("Alt+U");
  expect(eventToBinding(dead("KeyI"))).toBe("Alt+I");
  expect(eventToBinding(dead("KeyN"))).toBe("Alt+N");
  expect(eventToBinding(dead("Backquote"))).toBe("Alt+`");
  expect(matchesBinding(dead("KeyE"), "Alt+E")).toBe(true);
  expect(matchesBinding(dead("Backquote"), "Alt+`")).toBe(true);
  expect(matchesBinding(dead("KeyE"), "Alt+U")).toBe(false);

  // Modifiers alone, and a dead key with no Option to say which key it was, still aren't shortcuts.
  expect(eventToBinding({ key: "Alt", code: "AltLeft", metaKey: false, ctrlKey: false, altKey: true, shiftKey: false })).toBeNull();
  expect(eventToBinding({ key: "Dead", code: "KeyE", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false })).toBeNull();
});

it("sends an action displaced by a single-row reset back to its own default when that key is free", () => {
  const store = useShortcutsStore.getState();
  store.setPreset("jkl");
  // Revise takes Keep's A ("Use A here"), which leaves Keep unassigned.
  store.replaceBinding("revise", "keep", "A");
  expect(useShortcutsStore.getState().bindings).toMatchObject({ revise: "A", keep: null });

  store.resetOne("keep");
  expect(useShortcutsStore.getState().bindings).toMatchObject({ keep: "A", revise: "R" });
  expect(useShortcutsStore.getState().overrides).toEqual({});

  // Its own default taken meanwhile, the displaced action is unassigned as before, so no key does two things.
  store.replaceBinding("revise", "keep", "A");
  store.setBinding("reject", "R");
  store.resetOne("keep");
  expect(useShortcutsStore.getState().bindings).toMatchObject({ keep: "A", revise: null, reject: "R" });
});

it("manages timeline scroll & wheel zoom mappings with conflict-free switching and persistence", () => {
  const store = useShortcutsStore.getState();
  expect(store.wheelZoom).toBe(DEFAULT_WHEEL_ZOOM);
  expect(store.wheelPan).toBe(DEFAULT_WHEEL_PAN);

  // Switching zoom to Alt/Option + scroll from default hands plain scroll straight to timeline scrolling (#942).
  store.setWheelZoom("alt");
  expect(useShortcutsStore.getState()).toMatchObject({ wheelZoom: "alt", wheelPan: "scroll" });
  expect(timelineZoomWheelHint("alt", false)).toBe("Alt + scroll or pinch over the timeline to zoom");

  // Reloading from localStorage preserves custom timeline scroll settings.
  const persisted = JSON.parse(localStorage.getItem("scarlet.shortcuts.v1")!);
  expect(persisted).toMatchObject({ wheelZoom: "alt", wheelPan: "scroll" });

  // Switching keyboard presets keeps custom scroll settings intact.
  store.setPreset("jkl");
  expect(useShortcutsStore.getState()).toMatchObject({ preset: "jkl", wheelZoom: "alt", wheelPan: "scroll" });

  // Reset scroll restores just wheel defaults while keeping preset.
  store.resetTimelineScroll();
  expect(useShortcutsStore.getState()).toMatchObject({ preset: "jkl", wheelZoom: "scroll", wheelPan: "shift" });

  // Switching Scroll along timeline straight to Normal scroll moves Zoom off Scroll to Alt/Option + scroll.
  store.setWheelPan("scroll");
  expect(useShortcutsStore.getState()).toMatchObject({ wheelZoom: "alt", wheelPan: "scroll" });

  // Setting Zoom to Shift + scroll when Pan is Shift + scroll swaps them cleanly.
  store.setWheelPan("shift");
  expect(useShortcutsStore.getState()).toMatchObject({ wheelZoom: "alt", wheelPan: "shift" });
  store.setWheelZoom("shift");
  expect(useShortcutsStore.getState()).toMatchObject({ wheelZoom: "shift", wheelPan: "alt" });

  // Reset all clears both keyboard overrides and custom timeline scroll.
  store.setBinding("zoomFit", "F");
  store.resetAll();
  expect(useShortcutsStore.getState()).toMatchObject({
    wheelZoom: "scroll",
    wheelPan: "shift",
    overrides: {},
  });
  expect(useShortcutsStore.getState().bindings.zoomFit).toBe("0");
});

it("unlocks timeline zoom, suggestion/to-do, and frame-marking keys with accurate scope conflict rules", () => {
  const { bindings } = useShortcutsStore.getState();

  // Default zoom keys accept both +/= and -/_ unless another workspace shortcut claimed the twin.
  const key = (k: string, shift = false) => ({ key: k, code: "", metaKey: false, ctrlKey: false, altKey: false, shiftKey: shift });
  expect(matchesZoomShortcut(key("+", true), "zoomIn")).toBe(true);
  expect(matchesZoomShortcut(key("="), "zoomIn")).toBe(true);
  expect(matchesZoomShortcut(key("-"), "zoomOut")).toBe(true);
  expect(matchesZoomShortcut(key("_", true), "zoomOut")).toBe(true);
  expect(matchesZoomShortcut(key("0"), "zoomFit")).toBe(true);
  expect(bindingTokens("-", true)).toEqual(["−"]);

  // If another workspace action claims "=", "=" stops acting as zoomIn's twin while "+" still zooms in.
  useShortcutsStore.getState().setBinding("keep", "=");
  expect(matchesZoomShortcut(key("="), "zoomIn")).toBe(false);
  expect(matchesZoomShortcut(key("+", true), "zoomIn")).toBe(true);

  // Rebinding zoomIn to Z disables + and = for zoomIn.
  useShortcutsStore.getState().setBinding("zoomIn", "Z");
  expect(matchesZoomShortcut(key("+", true), "zoomIn")).toBe(false);
  expect(matchesZoomShortcut(key("z"), "zoomIn")).toBe(true);

  // Keep never appears on the same card as Apply/Add or Mark done, so J/K/L's Keep=A doesn't conflict with Apply=A.
  expect(validateBinding(bindings, "keep", "A", true).ok).toBe(true);
  expect(validateBinding(bindings, "applySuggestion", "K", true).ok).toBe(true);
  // Apply/Add and Reject DO appear together on to-do cards, so they still conflict.
  expect(validateBinding(bindings, "applySuggestion", "X", true).conflictId).toBe("reject");
  expect(validateBinding(bindings, "markDone", "A", true).conflictId).toBe("applySuggestion");

  // Frame marking tools live in their own scope: D on Draw doesn't conflict with D on Mark done, but does conflict with Box.
  expect(validateBinding(bindings, "markDraw", "B", true).conflictId).toBe("markBox");
  expect(validateBinding(bindings, "markDraw", "K", true).ok).toBe(true);
});

/** What a save wrote, read back the way a fresh window reads it. */
const restart = (saved: unknown) => {
  localStorage.clear();
  resetShortcutsStore();
  restoreShortcuts(saved as Parameters<typeof restoreShortcuts>[0]);
  return useShortcutsStore.getState();
};

it("saves the current keys and scrolling as a preset, switches away and back, and updates it", () => {
  const s = useShortcutsStore.getState();
  s.setBinding("keep", "G");
  s.setWheelZoom("alt");
  expect(s.savePreset("  My keys ")).toBeNull();
  const { preset, customPresets, overrides } = useShortcutsStore.getState();
  expect(customPresets).toMatchObject([{ id: preset, name: "My keys", wheelZoom: "alt", wheelPan: "scroll" }]);
  expect(overrides).toEqual({});

  s.setPreset("default");
  expect(useShortcutsStore.getState()).toMatchObject({ wheelZoom: "scroll", wheelPan: "shift", bindings: { keep: "K" } });
  s.setPreset(preset);
  expect(useShortcutsStore.getState()).toMatchObject({ wheelZoom: "alt", wheelPan: "scroll", bindings: { keep: "G" } });

  // A change waits on the preset until it is saved into it. Reset all goes back to the preset as saved.
  s.setBinding("revise", "Q");
  s.resetAll();
  expect(useShortcutsStore.getState()).toMatchObject({ wheelZoom: "alt", bindings: { keep: "G", revise: "R" } });
  s.setBinding("revise", "Q");
  s.updatePreset();
  s.setPreset("jkl");
  s.setPreset(preset);
  expect(useShortcutsStore.getState()).toMatchObject({ overrides: {}, bindings: { keep: "G", revise: "Q" } });
});

it("keeps jump-back with the preset across restarts and resets, defaulting old or invalid intervals to one second", () => {
  const store = useShortcutsStore.getState();
  store.setStepBackMs(5000);
  store.setBinding("stepBack", "G");
  store.savePreset("Review");
  const { preset } = useShortcutsStore.getState();
  store.setStepBackMs(2500);
  const saved = JSON.parse(localStorage.getItem("scarlet.shortcuts.v1")!);
  expect(restart(saved)).toMatchObject({ stepBackMs: 2500, bindings: { stepBack: "G" } });
  store.resetOne("keep");
  expect(useShortcutsStore.getState().stepBackMs).toBe(2500);
  store.resetOne("stepBack");
  expect(useShortcutsStore.getState().stepBackMs).toBe(5000);
  store.setStepBackMs(750);
  store.updatePreset();
  store.setPreset("default");
  expect(useShortcutsStore.getState().stepBackMs).toBe(1000);
  store.setPreset(preset);
  expect(useShortcutsStore.getState().stepBackMs).toBe(750);
  store.setStepBackMs(3000);
  store.resetAll();
  expect(useShortcutsStore.getState().stepBackMs).toBe(750);
  for (const stepBackMs of [undefined, -1, 0, Infinity, "5000"]) {
    expect(restart({ preset: "default", overrides: {}, stepBackMs }).stepBackMs).toBe(1000);
  }
});

it("refuses a preset with no name or a name already in use", () => {
  const { savePreset } = useShortcutsStore.getState();
  expect(savePreset("  ")).toMatch(/name/i);
  expect(savePreset("scarlet DEFAULT")).toMatch(/already/);
  expect(savePreset("Mine")).toBeNull();
  expect(savePreset("mine")).toMatch(/already/);
  expect(useShortcutsStore.getState().customPresets).toHaveLength(1);
});

it("goes back to Scarlet default when the preset in use is deleted, and leaves the keys alone otherwise", () => {
  const s = useShortcutsStore.getState();
  s.setBinding("keep", "G");
  s.savePreset("One");
  s.savePreset("Two");
  const [one, two] = useShortcutsStore.getState().customPresets;
  s.deletePreset(one!.id);
  expect(useShortcutsStore.getState()).toMatchObject({ preset: two!.id, bindings: { keep: "G" } });
  s.deletePreset(two!.id);
  expect(useShortcutsStore.getState()).toMatchObject({ preset: "default", customPresets: [], bindings: { keep: "K" } });
});

it("saves every change with the desktop app, in order, and restores it when the window's own storage is empty", async () => {
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  const save = vi.spyOn(desktop, "saveShortcuts").mockRejectedValueOnce(new Error("disk full")).mockResolvedValue();
  try {
    const s = useShortcutsStore.getState();
    s.setBinding("keep", "G");
    s.savePreset("Mine");
    s.setBinding("reject", null);
    // The first write failing doesn't stop the ones after it.
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(3));
    const saved = JSON.parse(JSON.stringify(save.mock.lastCall![0]));
    vi.unstubAllGlobals();
    expect(restart(saved)).toMatchObject({ customPresets: [{ name: "Mine" }], overrides: { reject: null }, bindings: { keep: "G", reject: null } });
  } finally {
    vi.unstubAllGlobals();
    save.mockRestore();
  }
});

it("retries a failed shortcut reset before restart even though there is no default copy in local storage", async () => {
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  const save = vi.spyOn(desktop, "saveShortcuts").mockRejectedValueOnce(new Error("disk full")).mockResolvedValue();
  try {
    restoreShortcuts({ preset: "default", overrides: { keep: "G" } });
    useShortcutsStore.getState().resetAll();
    await vi.waitFor(() => expect(flushSaves(false)).toBe("failed"));
    expect(localStorage.getItem("scarlet.shortcuts.v1")).toBeNull();
    expect(flushSaves(true)).toBe("saving");
    await vi.waitFor(() => expect(flushSaves(false)).toBe("ready"));
    expect(save).toHaveBeenCalledTimes(2);
    expect(save).toHaveBeenLastCalledWith({ preset: "default", overrides: {} });
    expect(flushSaves(true)).toBe("ready");
  } finally {
    vi.unstubAllGlobals();
    save.mockRestore();
  }
});

it("keeps the editor's keys when an update adds a shortcut whose default they already use", () => {
  // Saved before Mark done (D) existed: the editor's own D stays, and the new shortcut has no key until they give it one.
  expect(restart({ preset: "default", overrides: { revise: "D" }, customPresets: [] }).bindings).toMatchObject({ revise: "D", markDone: null });
  const bindings = { ...SHORTCUT_PRESETS.default.bindings, revise: "D" } as Record<string, string | null>;
  delete bindings.markDone;
  delete bindings.voiceHold;
  const s = restart({ preset: "p1", overrides: {}, customPresets: [{ id: "p1", name: "Mine", bindings }] });
  expect(s.bindings).toMatchObject({ revise: "D", markDone: null, voiceHold: "V" });
});

it("drops what it can't read in saved settings and keeps the rest", () => {
  const s = restart({
    preset: "gone", overrides: { keep: "G", revise: 4, retired: "Z" }, wheelZoom: "nope",
    customPresets: [null, { id: "default", name: "Clash", bindings: {} }, { id: "ok", name: "Fine", bindings: { keep: "Y" } }],
  });
  expect(s).toMatchObject({ preset: "default", overrides: { keep: "G" }, wheelZoom: DEFAULT_WHEEL_ZOOM });
  expect(s.customPresets.map(p => p.name)).toEqual(["Fine"]);
});

it("uses Command on Mac and Ctrl elsewhere for the same saved timeline modifier", () => {
  const { bindings } = restart({ preset: "default", overrides: { nudgeEdge: "Mod", freeTrim: "wrong", markTimeRange: null } });
  expect(bindings).toMatchObject({ nudgeEdge: "Mod", freeTrim: "Shift", markTimeRange: "Shift" });
  const command = new KeyboardEvent("keydown", { metaKey: true });
  const control = new KeyboardEvent("keydown", { ctrlKey: true });
  expect(modifierLabel(bindings.nudgeEdge, true)).toBe("Command");
  expect(holdsModifier(command, bindings.nudgeEdge, true)).toBe(true);
  expect(holdsModifier(control, bindings.nudgeEdge, true)).toBe(false);
  expect(modifierLabel(bindings.nudgeEdge, false)).toBe("Ctrl");
  expect(holdsModifier(control, bindings.nudgeEdge, false)).toBe(true);
  expect(holdsModifier(command, bindings.nudgeEdge, false)).toBe(false);
});
