// @vitest-environment happy-dom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Modal } from "../components/ui/primitives";
import { keyboardFocused, startFocusRing } from "./focusRing";

let el: HTMLDivElement;
let root: Root;
let stop: () => void;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  stop = startFocusRing();
});
afterEach(async () => {
  stop();
  await act(async () => root.unmount());
  el.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function Opener() {
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" onClick={() => setOpen(true)}>Export</button>
    {open && <Modal open title="Export" onClose={() => setOpen(false)}>
      <div role="tablist"><button type="button" role="tab">Video</button><button type="button" role="tab">Captions</button></div>
    </Modal>}
  </>;
}

const opener = () => [...el.querySelectorAll("button")].find(b => b.textContent === "Export")!;
const key = (target: Element, k: string, init: KeyboardEventInit = {}) => act(async () => {
  target.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...init }));
  vi.runAllTimers();
});

it("a dialog opened with the mouse puts the keyboard on its first button without a ring, until a key moves around", async () => {
  await act(async () => root.render(<Opener />));
  await act(async () => {
    opener().dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    opener().click();
  });
  const video = document.activeElement as HTMLElement;
  expect(video.textContent).toBe("Video");
  expect(video.dataset.quietFocus).toBe("");
  expect(keyboardFocused(video)).toBe(false);

  await key(video, "ArrowRight");
  expect(video.dataset.quietFocus).toBeUndefined();
});

it("a dialog opened from the keyboard rings its first button as before", async () => {
  await act(async () => root.render(<Opener />));
  await key(document.body, "Tab");
  await act(async () => { opener().focus(); });
  await key(opener(), "Enter");
  await act(async () => { opener().click(); });
  const video = document.activeElement as HTMLElement;
  expect(video.textContent).toBe("Video");
  expect(video.dataset.quietFocus).toBeUndefined();
});

it("a shortcut with ⌘ and typing in a field don't count as moving around with the keyboard", async () => {
  await act(async () => root.render(<><input aria-label="Message" /><Opener /></>));
  const field = el.querySelector("input")!;
  await act(async () => { field.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })); field.focus(); });
  await key(field, "Enter");
  await key(document.body, "e", { metaKey: true });
  await act(async () => { opener().click(); });
  expect((document.activeElement as HTMLElement).dataset.quietFocus).toBe("");
});

it("clicking back into a keyboard-focused message quiets the ring without blurring the draft", async () => {
  await act(async () => root.render(<textarea aria-label="Message" />));
  const field = el.querySelector("textarea")!;
  await key(document.body, "Tab");
  field.focus();
  expect(field.dataset.quietFocus).toBeUndefined();

  field.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
  expect(document.activeElement).toBe(field);
  expect(field.dataset.quietFocus).toBe("");
  await key(field, "ArrowLeft");
  expect(field.dataset.quietFocus).toBe("");

  field.blur();
  await key(document.body, "Tab");
  field.focus();
  expect(field.dataset.quietFocus).toBeUndefined();
});

it("the stylesheet takes the ring off a quiet focus, whatever a control's own ring rule says", async () => {
  const { readFileSync } = await import("node:fs");
  const css = readFileSync(`${import.meta.dirname}/../index.css`, "utf8");
  expect(css).toMatch(/\[data-quiet-focus\]:focus-visible \{\s*outline-color: transparent !important;/);
});

it("keeps a quiet focus quiet when Space is taken by playback or Esc stays on the same control", async () => {
  const takeSpace = (e: KeyboardEvent) => { if (e.key === " ") e.preventDefault(); };
  window.addEventListener("keydown", takeSpace);
  try {
    await act(async () => root.render(<Opener />));
    await act(async () => {
      opener().dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      opener().click();
    });
    const video = document.activeElement as HTMLElement;
    expect(video.dataset.quietFocus).toBe("");

    await key(video, " ");
    expect(video.dataset.quietFocus).toBe("");
    expect(keyboardFocused(video)).toBe(false);

    await key(video, "Escape");
    expect(video.dataset.quietFocus).toBe("");
    expect(keyboardFocused(video)).toBe(false);
  } finally {
    window.removeEventListener("keydown", takeSpace);
  }
});
