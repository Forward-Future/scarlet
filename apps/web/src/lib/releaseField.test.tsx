// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useReleaseFieldOnOutsidePress } from "./uiHooks";

let root: Root;

function Hook() {
  useReleaseFieldOnOutsidePress();
  return null;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  document.body.innerHTML = `
    <div class="composer-dock"><textarea class="composer-input"></textarea><button id="mic">Mic</button></div>
    <div id="player">Player</div>
    <button id="keeper">Keeps the caret</button>
    <div id="dragger">Drag</div>`;
  root = createRoot(document.body.appendChild(document.createElement("div")));
  act(() => root.render(createElement(Hook)));
});

afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

const box = () => document.querySelector<HTMLTextAreaElement>(".composer-input")!;

/** A primary press as the browser sends it: pointerdown, then mousedown unless the pointerdown was prevented. */
function press(target: Element, opts: { preventMouse?: boolean; preventPointer?: boolean } = {}) {
  const down = new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0, isPrimary: true });
  if (opts.preventPointer) target.addEventListener("pointerdown", e => e.preventDefault(), { once: true });
  target.dispatchEvent(down);
  if (!down.defaultPrevented) {
    if (opts.preventMouse) target.addEventListener("mousedown", e => e.preventDefault(), { once: true });
    target.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }));
  }
  target.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, button: 0, isPrimary: true }));
}

it("takes the caret out of the message box on a press outside it, so Space plays", () => {
  box().focus();
  press(document.getElementById("player")!);
  expect(document.activeElement).not.toBe(box());
});

it("keeps the caret for a press in the box or on its own controls", () => {
  box().focus();
  press(box());
  expect(document.activeElement).toBe(box());
  press(document.getElementById("mic")!);
  expect(document.activeElement).toBe(box());
});

it("keeps the caret for a control that prevents its mousedown to keep it", () => {
  box().focus();
  press(document.getElementById("keeper")!, { preventMouse: true });
  expect(document.activeElement).toBe(box());
});

it("lets go for a drag that prevents its pointerdown, which sends no mousedown", () => {
  box().focus();
  press(document.getElementById("dragger")!, { preventPointer: true });
  expect(document.activeElement).not.toBe(box());
});
