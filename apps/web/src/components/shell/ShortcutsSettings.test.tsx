// @vitest-environment happy-dom
import { selectOption } from "../../../test/selectOption";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { flushSaves } from "../../lib/pendingSaves";
import { SettingsPage } from "../../pages/SettingsPage";
import { PlaybackSpeed } from "../../pages/watch/PlaybackSpeed";
import { ReviewActions } from "../review/ReviewActions";
import { resetShortcutsStore, restoreShortcuts, useShortcutsStore } from "../../stores/shortcuts";
import { useUiStore } from "../../stores/ui";
import { ShortcutsModal } from "./ShortcutsModal";

let el: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  resetShortcutsStore();
  el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
});

afterEach(async () => {
  await act(async () => root.unmount());
  el.remove();
  localStorage.clear();
  resetShortcutsStore();
  useUiStore.setState(useUiStore.getInitialState());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const mount = (path = "/settings#shortcuts") => act(async () => root.render(
  <RouterProvider router={createMemoryRouter([
    { path: "/settings", element: <><SettingsPage /><ShortcutsModal /></> },
    { path: "/", element: <p>Project library</p> },
  ], { initialEntries: [path] })} />,
));

const pressKey = (key: string, init: KeyboardEventInit = {}) => act(async () => {
  window.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }));
});

const click = (node: HTMLElement) => act(async () => node.click());

it("switches between Scarlet default and Video editor (J/K/L) presets in Settings → Shortcuts", async () => {
  await mount();
  expect(el.querySelector('nav[aria-label="Settings sections"] a[aria-current="page"]')?.textContent).toBe("Shortcuts");
  const presetTrigger = el.querySelector<HTMLButtonElement>("#shortcut-preset")!;
  expect(presetTrigger.textContent).toBe("Scarlet default");

  await selectOption(presetTrigger, /Video editor \(J\/K\/L\)/);
  expect(presetTrigger.textContent).toBe("Video editor (J/K/L)");
  expect(useShortcutsStore.getState().bindings.shuttleBack).toBe("J");
  expect(useShortcutsStore.getState().bindings.shuttleStop).toBe("K");
  expect(useShortcutsStore.getState().bindings.shuttleForward).toBe("L");
  expect(useShortcutsStore.getState().bindings.keep).toBe("A");
  expect(useShortcutsStore.getState().bindings.speedUp).toBe("]");
  expect(useShortcutsStore.getState().bindings.speedDown).toBe("[");
});

it("records a new shortcut, resolves conflicts with Swap or Replace, and resets one or all", async () => {
  await mount();
  const row = (id: string) => el.querySelector<HTMLElement>(`[data-shortcut-id="${id}"]`)!;
  const keyBtn = (id: string) => row(id).querySelector<HTMLButtonElement>(".shortcuts-key-btn")!;

  // Start recording on Revise, then press Esc — cancels recording without leaving Settings.
  await click(keyBtn("revise"));
  expect(keyBtn("revise").textContent).toContain("Press keys");
  await pressKey("Escape");
  expect(el.querySelector("h1")?.textContent).toBe("Settings");
  expect(keyBtn("revise").textContent).toBe("R");

  // Rebind Revise to X -> conflicts with Reject edit (X).
  await click(keyBtn("revise"));
  await pressKey("x");
  expect(row("revise").querySelector('[role="alert"]')?.textContent).toContain("Reject the edit or call on screen");

  // Swap keys gives Revise X and Reject R.
  const swap = [...row("revise").querySelectorAll("button")].find(b => b.textContent === "Swap keys")!;
  await click(swap);
  expect(useShortcutsStore.getState().bindings.revise).toBe("X");
  expect(useShortcutsStore.getState().bindings.reject).toBe("R");
  expect(el.querySelector("#shortcut-preset")?.textContent).toContain("(Custom)");
  const modName = row("revise").querySelector(".shortcuts-row-name")!;
  expect(modName.firstElementChild?.classList.contains("shortcuts-mod-dot")).toBe(false);
  expect(modName.lastElementChild?.classList.contains("shortcuts-mod-dot")).toBe(true);

  // Reset just Revise restores R and cleanly puts swapped Reject back on X.
  await click(row("revise").querySelector<HTMLButtonElement>(".shortcuts-row-reset")!);
  expect(useShortcutsStore.getState().bindings.revise).toBe("R");
  expect(useShortcutsStore.getState().bindings.reject).toBe("X");

  // Rebind Reject to Q, then Reset all restores the preset cleanly.
  await click(keyBtn("reject"));
  await pressKey("q");
  expect(useShortcutsStore.getState().bindings.reject).toBe("Q");
  const resetAll = [...el.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent === "Reset all")!;
  expect(resetAll.disabled).toBe(false);
  await click(resetAll);
  expect(useShortcutsStore.getState().bindings.reject).toBe("X");
  expect(resetAll.disabled).toBe(true);
});

it("takes a key held down once: not as the choice when it opened the recording, nor to open it again when chosen", async () => {
  await mount();
  const row = () => el.querySelector<HTMLElement>('[data-shortcut-id="revise"]')!;
  const keyBtn = () => row().querySelector<HTMLButtonElement>(".shortcuts-key-btn")!;
  const hold = async (key: string) => {
    const event = new KeyboardEvent("keydown", { key, repeat: true, bubbles: true, cancelable: true });
    await act(async () => { keyBtn().dispatchEvent(event); });
    return event;
  };
  await click(keyBtn());
  await hold("Enter");
  expect(row().querySelector(".shortcuts-notice")).toBeNull();
  expect(keyBtn().textContent).toContain("Press keys");
  await pressKey("y");
  expect(keyBtn().textContent).toBe("Y");
  // A button is pressed again when a held Space or Enter reaches it. Tab and the arrows still move down the page.
  expect((await hold(" ")).defaultPrevented).toBe(true);
  for (const key of ["Tab", "ArrowDown", "PageDown"]) expect((await hold(key)).defaultPrevented).toBe(false);
});

it("names and changes both actions that share a key, and offers a swap only when it has a key to give back", async () => {
  useShortcutsStore.getState().setPreset("jkl");
  await mount();
  const row = (id: string) => el.querySelector<HTMLElement>(`[data-shortcut-id="${id}"]`)!;
  const keyBtn = (id: string) => row(id).querySelector<HTMLButtonElement>(".shortcuts-key-btn")!;
  const buttons = (id: string) => [...row(id).querySelectorAll<HTMLButtonElement>(".shortcuts-notice button")];
  const keys = (...ids: string[]) => ids.map(id => keyBtn(id).textContent);

  // Keep and Apply are both on A.
  await click(keyBtn("markFrame"));
  await pressKey("a");
  expect(row("markFrame").querySelector('[role="alert"] span')?.textContent)
    .toBe("A is currently used by “Keep the edit or call on screen” and “Apply the suggestion on screen”.");
  expect(buttons("markFrame").map(b => b.textContent)).toEqual(["Swap keys", "Use A here", "Cancel"]);
  await click(buttons("markFrame")[0]!);
  expect(keys("markFrame", "keep", "applySuggestion")).toEqual(["A", "M", "M"]);
  await click(row("keep").querySelector<HTMLButtonElement>(".shortcuts-row-reset")!);
  expect(keys("markFrame", "keep", "applySuggestion")).toEqual(["M", "A", "A"]);

  // Apply stays on the A that Keep leaves, so Revise has nothing to swap its R for.
  await click(keyBtn("keep"));
  await pressKey("r");
  expect(buttons("keep").map(b => b.textContent)).toEqual(["Use R here", "Cancel"]);
  await click(buttons("keep")[0]!);
  expect(keys("keep", "revise", "applySuggestion")).toEqual(["R", "Unassigned", "A"]);
});

it("blocks reserved system keys and plain letters for chat-box shortcuts", async () => {
  await mount();
  const row = (id: string) => el.querySelector<HTMLElement>(`[data-shortcut-id="${id}"]`)!;
  const keyBtn = (id: string) => row(id).querySelector<HTMLButtonElement>(".shortcuts-key-btn")!;

  const fixed = [...el.querySelectorAll(".shortcuts-row.is-fixed")];
  for (const name of ["Report a problem", "Zoom interface in", "Zoom interface out", "Reset interface zoom"]) {
    expect(fixed.some(row => row.textContent?.includes(name))).toBe(true);
  }
  await click(keyBtn("keep"));
  await pressKey("/");
  expect(row("keep").querySelector('[role="alert"]')?.textContent).toContain("fixed system key");
  expect(useShortcutsStore.getState().bindings.keep).toBe("K");
  await pressKey("Escape");

  await click(keyBtn("chatBack"));
  await pressKey("j");
  expect(row("chatBack").querySelector('[role="alert"]')?.textContent).toMatch(/plain letters still type/);
  expect(useShortcutsStore.getState().bindings.chatBack).toBe("Mod+J");
});

it("reflects active bindings in the ? popup and links to Settings → Shortcuts", async () => {
  useShortcutsStore.getState().setPreset("jkl");
  useUiStore.setState({ shortcutsOpen: true });
  await mount("/settings");
  const dialog = el.querySelector("dialog")!;
  expect(dialog.open).toBe(true);
  expect(dialog.textContent).toContain("Rewind (shuttle)");
  expect(dialog.textContent).toContain("Rewind while typing");

  const editLink = [...dialog.querySelectorAll("button")].find(b => b.textContent?.includes("Customize in Settings"))!;
  await click(editLink);
  expect(el.querySelector("dialog")).toBeNull();
  expect(el.querySelector('nav[aria-label="Settings sections"] a[aria-current="page"]')?.textContent).toBe("Shortcuts");
});

it("updates Keep and PlaybackSpeed buttons and handlers live when switching to J/K/L preset", async () => {
  const onKeep = vi.fn();
  const onRevise = vi.fn();
  await act(async () => root.render(
    <div>
      <ReviewActions approve={onKeep} approveLabel="Keep" approveKey="K" revise={onRevise} />
      <PlaybackSpeed playable />
    </div>,
  ));

  // Scarlet default: Keep is K.
  expect(el.querySelector('[data-log-control="keep-edit"]')?.getAttribute("data-key")).toBe("K");
  await pressKey("k");
  expect(onKeep).toHaveBeenCalledTimes(1);

  // Switch to J/K/L preset: Keep moves to A, K no longer triggers Keep, and speed stepper updates to [ / ].
  await act(async () => useShortcutsStore.getState().setPreset("jkl"));
  expect(el.querySelector('[data-log-control="keep-edit"]')?.getAttribute("data-key")).toBe("A");
  expect(el.querySelector('[data-log-control="keep-edit"]')?.getAttribute("title")).toBe("Keep (A)");
  await pressKey("k");
  expect(onKeep).toHaveBeenCalledTimes(1);
  await pressKey("a");
  expect(onKeep).toHaveBeenCalledTimes(2);

  await click(el.querySelector<HTMLButtonElement>(".playback-speed-trigger")!);
  expect(el.querySelector('[aria-label="Decrease playback speed"]')?.getAttribute("title")).toBe("Decrease playback speed ([)");
  expect(el.querySelector(".playback-speed-shortcut-label")?.textContent).toBe("] plays at");
});

it("edits the jump-back interval without changing the key, shows it in help and resets the row", async () => {
  await mount();
  const row = el.querySelector<HTMLElement>('[data-shortcut-id="stepBack"]')!;
  const field = row.querySelector<HTMLInputElement>('[aria-label="Jump back in seconds"]')!;
  const edit = async (value: string, key?: string) => {
    await act(async () => {
      field.focus();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      if (key) field.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
      else field.blur();
    });
  };
  expect(field.value).toBe("1");
  await edit("5", "Enter");
  expect(useShortcutsStore.getState()).toMatchObject({ stepBackMs: 5000, bindings: { stepBack: "ArrowLeft" } });
  expect(row.querySelector(".shortcuts-key-btn")?.getAttribute("aria-label")).toBe("Change shortcut for Back 5 seconds");
  for (const invalid of ["", "0", "-1"]) {
    await edit(invalid);
    expect(field.value).toBe("5");
  }
  await edit("2.5", "Escape");
  expect(field.value).toBe("5");
  await act(() => useUiStore.setState({ shortcutsOpen: true }));
  const help = el.querySelector("dialog")!;
  expect(help.textContent).toContain("Back 5 seconds");
  expect(help.textContent).toContain("Forward 1 second");
  expect(help.textContent).not.toContain("Back / forward 1 second");
  await act(() => useUiStore.setState({ shortcutsOpen: false }));
  await click(el.querySelector<HTMLButtonElement>('[data-shortcut-id="keep"] .shortcuts-key-btn')!);
  await pressKey("ArrowLeft");
  expect(el.querySelector('[role="alert"]')?.textContent).toContain("Back 5 seconds");
  await click(row.querySelector<HTMLButtonElement>(".shortcuts-row-reset")!);
  expect(field.value).toBe("1");
  expect(row.querySelector(".shortcuts-key-btn")?.getAttribute("aria-label")).toBe("Change shortcut for Back 1 second");
});

it("rebinds 1-frame step shortcuts without Shift, checks conflicts, and records a macOS Option dead key", async () => {
  await mount();
  const row = (id: string) => el.querySelector<HTMLElement>(`[data-shortcut-id="${id}"]`)!;
  const keyBtn = (id: string) => row(id).querySelector<HTMLButtonElement>(".shortcuts-key-btn")!;

  // Shift + → belongs to Forward 1 frame by default; replacing it leaves Forward 1 second intact.
  await click(keyBtn("keep"));
  await pressKey("ArrowRight", { code: "ArrowRight", shiftKey: true });
  expect(row("keep").querySelector('[role="alert"]')?.textContent).toContain("Forward 1 frame");
  expect(useShortcutsStore.getState().bindings.keep).toBe("K");
  const useHere = [...row("keep").querySelectorAll("button")].find(b => b.textContent?.startsWith("Use "))!;
  await click(useHere);
  expect(useShortcutsStore.getState().bindings).toMatchObject({
    keep: "Shift+ArrowRight",
    stepFrameForward: null,
    stepForward: "ArrowRight",
  });

  // Back 1 frame and Forward 1 frame can be bound to plain keys without Shift, and appear in the ? shortcuts modal.
  await click(keyBtn("stepFrameBack"));
  await pressKey(",", { code: "Comma" });
  await click(keyBtn("stepFrameForward"));
  await pressKey(".", { code: "Period" });
  expect(useShortcutsStore.getState().bindings).toMatchObject({
    stepFrameBack: ",",
    stepFrameForward: ".",
    stepBack: "ArrowLeft",
    stepForward: "ArrowRight",
  });

  await act(async () => useUiStore.setState({ shortcutsOpen: true }));
  const dialog = el.querySelector("dialog")!;
  const modalRow = (what: string) => [...dialog.querySelectorAll("tr")].find(r => r.children[1]?.textContent === what);
  expect([...modalRow("Back / forward 1 second")!.querySelectorAll("kbd")].map(k => k.textContent)).toEqual(["←", "→"]);
  expect([...modalRow("Back / forward 1 frame")!.querySelectorAll("kbd")].map(k => k.textContent)).toEqual([",", "."]);
  await act(async () => useUiStore.setState({ shortcutsOpen: false }));

  // ⌥E arrives as a dead key on macOS. The row takes it instead of staying on "Press keys…".
  await click(keyBtn("markFrame"));
  await pressKey("Dead", { code: "KeyE", altKey: true });
  expect(useShortcutsStore.getState().bindings.markFrame).toBe("Alt+E");
  expect(keyBtn("markFrame").textContent).not.toContain("Press keys");
});

it("customizes timeline scrolling (Alt/Option + scroll to zoom, normal scroll to pan) and newly unlocked keys", async () => {
  await mount();
  const scrollCard = el.querySelector<HTMLElement>(".shortcuts-scroll-card")!;
  const editorCard = el.querySelector<HTMLElement>(".shortcuts-editor-card")!;
  expect(editorCard.querySelector("#shortcut-preset")).not.toBeNull();
  expect(Boolean(editorCard.compareDocumentPosition(scrollCard) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
  const zoomTrigger = scrollCard.querySelector<HTMLButtonElement>("#timeline-wheel-zoom")!;
  const panTrigger = scrollCard.querySelector<HTMLButtonElement>("#timeline-wheel-pan")!;
  expect(zoomTrigger.textContent).toBe("Scroll");
  expect(panTrigger.textContent).toBe("Sideways or Shift + scroll");

  // Picking Alt/Option + scroll for Zoom automatically switches Scroll along timeline to Normal scroll.
  await selectOption(zoomTrigger, /(Option|Alt) \+ scroll/);
  expect(useShortcutsStore.getState()).toMatchObject({ wheelZoom: "alt", wheelPan: "scroll" });
  expect(panTrigger.textContent).toBe("Normal scroll");

  // Reset scroll button appears and restores wheel defaults cleanly.
  const resetScroll = [...el.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent === "Reset scroll")!;
  await click(resetScroll);
  expect(useShortcutsStore.getState()).toMatchObject({ wheelZoom: "scroll", wheelPan: "shift" });
  expect(panTrigger.textContent).toBe("Sideways or Shift + scroll");

  // Rebind timeline zoom and frame-marking shortcuts, and check they are reflected in the ? modal.
  const keyBtn = (id: string) => el.querySelector<HTMLElement>(`[data-shortcut-id="${id}"]`)!.querySelector<HTMLButtonElement>(".shortcuts-key-btn")!;
  await click(keyBtn("zoomFit"));
  await pressKey("f");
  expect(useShortcutsStore.getState().bindings.zoomFit).toBe("F");

  await click(keyBtn("markDraw"));
  await pressKey("w");
  expect(useShortcutsStore.getState().bindings.markDraw).toBe("W");

  await selectOption(zoomTrigger, /(Option|Alt) \+ scroll/);
  await act(async () => useUiStore.setState({ shortcutsOpen: true }));
  const dialog = el.querySelector("dialog")!;
  expect(dialog.textContent).toContain("F to fit");
  expect(dialog.textContent).toContain("Scroll along the timeline");
  expect(dialog.textContent).toContain("Draw freehand");
});

it("saves keys as a named preset, updates it, asks before switching drops changes, and deletes it", async () => {
  await mount();
  const card = () => el.querySelector<HTMLElement>(".shortcuts-preset-card")!;
  const button = (text: string, within: ParentNode = card()) => [...within.querySelectorAll("button")].find(b => b.textContent === text);
  const trigger = el.querySelector<HTMLButtonElement>("#shortcut-preset")!;
  const rebind = async (id: string, key: string) => {
    await click(el.querySelector<HTMLButtonElement>(`[data-shortcut-id="${id}"] .shortcuts-key-btn`)!);
    await pressKey(key);
  };
  const name = async (value: string) => {
    await click(button("Save as preset")!);
    const input = card().querySelector("input")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => card().querySelector("form")!.requestSubmit());
  };

  await rebind("keep", "g");
  await name("Scarlet default");
  expect(card().querySelector('[role="alert"]')?.textContent).toMatch(/already/);
  await click(button("Cancel")!);
  await name("My keys");
  expect(trigger.textContent).toBe("My keys");
  expect(button("Save changes")).toBeUndefined();

  await rebind("revise", "q");
  expect(trigger.textContent).toBe("My keys (Custom)");
  await click(button("Save changes")!);
  expect(trigger.textContent).toBe("My keys");

  // Unsaved changes would go with the switch, so it asks. Cancel keeps them.
  await rebind("revise", "w");
  await selectOption(trigger, /Scarlet default/);
  await click(button("Cancel", el.querySelector("dialog")!)!);
  expect(useShortcutsStore.getState().bindings.revise).toBe("W");
  await selectOption(trigger, /Scarlet default/);
  await click(button("Switch", el.querySelector("dialog")!)!);
  expect(useShortcutsStore.getState().bindings).toMatchObject({ keep: "K", revise: "R" });

  // With nothing to lose it switches at once.
  await selectOption(trigger, /My keys/);
  expect(useShortcutsStore.getState().bindings).toMatchObject({ keep: "G", revise: "Q" });

  await click(button("Delete")!);
  await click(button("Delete", el.querySelector("dialog")!)!);
  expect(trigger.textContent).toBe("Scarlet default");
  expect(useShortcutsStore.getState().customPresets).toEqual([]);
});

it.each([
  { platform: "Windows", label: "Ctrl+Enter" },
  { platform: "Macintosh", label: "⌘ Enter" },
])("saves the send shortcut, shows it in help and resets it to Enter on $platform", async ({ platform, label }) => {
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue(platform);
  await mount();
  await click([...el.querySelectorAll("button")].find(b => b.textContent === "While typing")!);
  const picker = el.querySelector<HTMLButtonElement>('[aria-label="Send message with"]')!;
  expect(picker.textContent).toBe("Enter");
  await selectOption(picker, /Ctrl\+Enter|⌘ Enter/);
  expect(el.querySelector('[data-shortcut-id="chatSend"]')?.textContent).toContain("Enter starts a new line");
  const saved = JSON.parse(localStorage.getItem("scarlet.shortcuts.v1")!);
  expect(saved.overrides.chatSend).toBe("Mod+Enter");
  await act(() => useShortcutsStore.getState().resetAll());
  expect(picker.textContent).toBe("Enter");
  await act(() => restoreShortcuts(saved));
  expect(picker.textContent).toBe(label);
  await act(() => useUiStore.setState({ shortcutsOpen: true }));
  const row = [...el.querySelectorAll("dialog tr")].find(r => r.textContent?.includes("Send message"));
  expect(row?.firstElementChild?.textContent).toMatch(/(Ctrl|⌘)Enter/);
});

it("keeps the send and playback shortcuts from taking each other’s keys", async () => {
  useShortcutsStore.getState().setBinding("chatBack", "Mod+Enter");
  await mount();
  const picker = el.querySelector<HTMLButtonElement>('[aria-label="Send message with"]')!;
  await selectOption(picker, /Ctrl\+Enter|⌘ Enter/);
  expect(el.querySelector('[role="alert"]')?.textContent).toContain("Rewind while typing");
  expect(picker.textContent).toBe("Enter");
  await click(el.querySelector<HTMLButtonElement>('[data-shortcut-id="chatBack"] .shortcuts-row-reset')!);
  await selectOption(picker, /Ctrl\+Enter|⌘ Enter/);
  await click(el.querySelector<HTMLButtonElement>('[data-shortcut-id="chatBack"] .shortcuts-key-btn')!);
  await pressKey("Enter", { ctrlKey: true });
  expect(el.querySelector('[role="alert"]')?.textContent).toContain("Send message");
  expect(el.querySelector('[role="alert"]')?.textContent).not.toContain("Swap keys");
  expect(useShortcutsStore.getState().bindings).toMatchObject({ chatBack: "Mod+J", chatSend: "Mod+Enter" });
});

it("stops recording a shortcut when the editor starts a settings search", async () => {
  await mount();
  const change = el.querySelector<HTMLButtonElement>('[data-shortcut-id="revise"] .shortcuts-key-btn')!;
  await click(change);
  const field = el.querySelector<HTMLInputElement>('[aria-label="Search settings"]')!;
  await act(async () => field.focus());
  expect(change.getAttribute("aria-pressed")).toBe("false");
  await act(async () => field.dispatchEvent(new KeyboardEvent("keydown", { key: "q", bubbles: true, cancelable: true })));
  expect(useShortcutsStore.getState().bindings.revise).toBe("R");
});

it("lets timeline gestures share a modifier or change independently, including in saved presets", async () => {
  await mount();
  const trigger = (id: string) => el.querySelector<HTMLButtonElement>(`[data-shortcut-id="${id}"] [role="combobox"]`)!;
  expect(trigger("nudgeEdge")?.textContent).toBe("Shift");
  await selectOption(trigger("nudgeEdge"), /Alt|Option/);
  await selectOption(trigger("freeTrim"), /Alt|Option/);
  expect(trigger("markTimeRange").textContent).toBe("Shift");
  await act(async () => { useShortcutsStore.getState().savePreset("Trim"); });
  const saved = JSON.parse(localStorage.getItem("scarlet.shortcuts.v1")!);
  await act(async () => { resetShortcutsStore(); restoreShortcuts(saved); });
  expect(trigger("nudgeEdge").textContent).toMatch(/Alt|Option/);
  await selectOption(trigger("freeTrim"), "Shift");
  await click(el.querySelector<HTMLButtonElement>('[data-shortcut-id="freeTrim"] .shortcuts-row-reset')!);
  expect(trigger("freeTrim").textContent).toMatch(/Alt|Option/);
  expect(useShortcutsStore.getState().bindings).toMatchObject({ nudgeEdge: "Alt", freeTrim: "Alt", markTimeRange: "Shift" });
  await act(async () => { useUiStore.setState({ shortcutsOpen: true }); });
  expect(el.querySelector("dialog")?.textContent).toMatch(/(Alt|⌥).*Move an edge 10 frames/);
});

it("saves a focused jump interval before quitting without Enter", async () => {
  await mount();
  const field = el.querySelector<HTMLInputElement>('[aria-label="Jump back in seconds"]')!;
  await act(async () => {
    field.focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "4.25");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => { expect(flushSaves(true)).toBe("ready"); });
  expect(JSON.parse(localStorage.getItem("scarlet.shortcuts.v1")!).stepBackMs).toBe(4250);
});
