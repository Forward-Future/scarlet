// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BeforeToggle } from "./BeforeToggle";
import { ReviewTransport, ReviewTransportContext } from "./ReviewTransport";

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const pill = () => container.querySelector<HTMLButtonElement>(".edit-card-before")!;
const key = () => act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "\\", bubbles: true, cancelable: true })); });

it("switches sides on a press or its key, and names the side it goes to", async () => {
  const toggle = vi.fn();
  await act(async () => root.render(<BeforeToggle on={false} shortcutActive toggle={toggle} />));
  expect([pill().title, pill().getAttribute("aria-pressed"), pill().getAttribute("aria-disabled")]).toEqual(["Play Before (\\)", "false", null]);
  await act(async () => pill().click());
  await key();
  expect(toggle).toHaveBeenCalledTimes(2);
});

it("stays on the card, dimmed, when the edit has no Before, and says why on hover instead of switching", async () => {
  const toggle = vi.fn();
  await act(async () => root.render(<BeforeToggle on shortcutActive toggle={toggle} unavailable="No matching passage in the earlier version." />));
  // The same pill, so the card doesn't change shape: it can still be pointed at and reached by keyboard for its reason.
  expect(pill().textContent).toBe("BeforeAfter\\");
  expect([pill().title, pill().getAttribute("aria-disabled"), pill().disabled]).toEqual(["No matching passage in the earlier version.", "true", false]);
  // After is the side that plays, so it is the one lit.
  expect(pill().getAttribute("aria-pressed")).toBe("false");
  expect([...pill().querySelectorAll(".edit-card-side-word")].map(w => [w.textContent, w.classList.contains("is-on")])).toEqual([["Before", false], ["After", true]]);
  await act(async () => pill().click());
  await key();
  expect(toggle).not.toHaveBeenCalled();
});

it("moves the one live comparison and its shortcut between the player and a narrow review", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const toggle = vi.fn();
  const render = (target: HTMLElement | null) => act(async () => root.render(
    <ReviewTransportContext.Provider value={target}>
      <ReviewTransport>
        <BeforeToggle on={false} shortcutActive toggle={toggle} />
        <button type="button">Show transcript</button>
      </ReviewTransport>
    </ReviewTransportContext.Provider>
  ));
  try {
    await render(host);
    expect(pill()).toBeNull();
    expect(host.querySelectorAll(".edit-card-side button")).toHaveLength(2);
    await key();
    expect(toggle).toHaveBeenCalledTimes(1);
    await render(null);
    expect(host.childElementCount).toBe(0);
    expect(pill().getAttribute("aria-pressed")).toBe("false");
    await key();
    expect(toggle).toHaveBeenCalledTimes(2);
  } finally {
    host.remove();
  }
});
