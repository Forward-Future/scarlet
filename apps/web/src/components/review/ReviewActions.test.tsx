// @vitest-environment happy-dom
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { usePlayerStore } from "../../stores/player";
import { ReviewActions } from "./ReviewActions";

let root: Root;
let container: HTMLDivElement;
const revise = vi.fn(), approve = vi.fn();

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  usePlayerStore.setState({ playing: false });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  revise.mockClear();
  approve.mockClear();
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const show = (props: Partial<ComponentProps<typeof ReviewActions>> = {}) => act(async () => root.render(<ReviewActions revise={revise} approve={approve} {...props} />));
const press = (key: string, init: KeyboardEventInit = {}) => act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init })); });
const buttons = () => [...container.querySelectorAll("button")];
const named = (text: string) => buttons().find(b => b.textContent === text)!;

it("names each decision and its key on hover, and takes the key from anywhere on the page", async () => {
  await show();
  expect(buttons().map(b => [b.textContent, b.getAttribute("aria-keyshortcuts"), b.title])).toEqual([["Revise", "R", "Revise (R)"], ["Apply", "A", "Apply (A)"]]);
  await press("r");
  await press("A");
  expect([revise.mock.calls.length, approve.mock.calls.length]).toEqual([1, 1]);
  // An applied edit is kept, with K. A is no longer a decision there.
  await show({ approveLabel: "Keep", approveKey: "K" });
  expect(named("Keep").title).toBe("Keep (K)");
  await press("a");
  expect(approve).toHaveBeenCalledTimes(1);
  await press("k");
  expect(approve).toHaveBeenCalledTimes(2);
});

it("decides once for a held key, and not at all while typing or while the decisions are off", async () => {
  await show();
  await press("a", { repeat: true });
  await press("r", { repeat: true });
  expect([revise.mock.calls.length, approve.mock.calls.length]).toEqual([0, 0]);
  // A letter typed into a field is the editor's words.
  const field = document.createElement("textarea");
  container.append(field);
  await act(async () => { field.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true })); });
  await press("a", { metaKey: true });
  expect(approve).not.toHaveBeenCalled();
  // With Shift held it is not the plain key the card names.
  await press("A", { shiftKey: true });
  await press("R", { shiftKey: true });
  expect([revise.mock.calls.length, approve.mock.calls.length]).toEqual([0, 0]);
  field.remove();
  // While it applies, neither decision can be made, by key or by button.
  await show({ disabled: true });
  expect(buttons().map(b => b.disabled)).toEqual([true, true]);
  await press("a");
  await press("r");
  expect([revise.mock.calls.length, approve.mock.calls.length]).toEqual([0, 0]);
  // With only the approval held back, Revise still works.
  await show({ approvalDisabled: true });
  expect(buttons().map(b => b.disabled)).toEqual([false, true]);
  await press("a");
  await press("r");
  expect([revise.mock.calls.length, approve.mock.calls.length]).toEqual([1, 0]);
});

it("shows Revise alone for a revision with nothing to approve", async () => {
  await act(async () => root.render(<ReviewActions revise={revise} />));
  expect(buttons().map(b => b.textContent)).toEqual(["Revise"]);
});

it("takes a custom label and key for each decision, and shows the approval alone when revise is omitted", async () => {
  await act(async () => root.render(<ReviewActions revise={revise} reviseLabel="Later" reviseKey="L" approve={approve} approveLabel="Done" approveKey="D" />));
  expect(buttons().map(b => [b.textContent, b.getAttribute("aria-keyshortcuts"), b.title])).toEqual([
    ["Later", "L", "Later (L)"],
    ["Done", "D", "Done (D)"],
  ]);
  await press("r");
  expect(revise).not.toHaveBeenCalled();
  await press("l");
  expect(revise).toHaveBeenCalledTimes(1);
  await press("d");
  expect(approve).toHaveBeenCalledTimes(1);

  await act(async () => root.render(<ReviewActions approve={approve} approveLabel="Done" approveKey="D" />));
  expect(buttons().map(b => [b.textContent, b.title])).toEqual([["Done", "Done (D)"]]);
  await press("r");
  await press("l");
  expect(revise).toHaveBeenCalledTimes(1);
  await press("d");
  expect(approve).toHaveBeenCalledTimes(2);
});

it("lets go of the focus when the decision is clicked, and keeps it when pressed by keyboard", async () => {
  await show({ approveLabel: "Keep", approveKey: "K" });
  const keep = named("Keep");
  // Enter or Space on the focused button reaches it as a click with no count. Tab goes on from there.
  keep.focus();
  await act(async () => { keep.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 0 })); });
  expect(approve).toHaveBeenCalledTimes(1);
  expect(document.activeElement).toBe(keep);
  // A click with the mouse leaves the button focused in WebView2, and the button stays for the next edit. While the
  // video is paused Space isn't the page's on a focused button, so it would keep the next edit too.
  await act(async () => { keep.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 })); });
  expect(approve).toHaveBeenCalledTimes(2);
  expect(document.activeElement).not.toBe(keep);
  expect(named("Keep")).toBe(keep);
});

it("shows the R, K and A shortcuts inside review action buttons via workspace.css", async () => {
  const css = (await import("../../workspace.css?inline")).default;
  const match = css.match(/(\.review-actions[^{]*)::after\s*\{[^}]*content:\s*attr\(data-key\)/);
  expect(match).not.toBeNull();
  const selector = match![1]!.trim();

  await show({ approveLabel: "Apply", approveKey: "A" });
  expect(named("Revise").matches(selector)).toBe(true);
  expect(named("Apply").matches(selector)).toBe(true);

  await show({ approveLabel: "Keep", approveKey: "K" });
  expect(named("Keep").matches(selector)).toBe(true);

  const approveBtn = document.createElement("button");
  approveBtn.setAttribute("data-key", "A");
  container.querySelector(".review-actions")!.append(approveBtn);
  expect(approveBtn.matches(selector)).toBe(true);
});

it("keeps Add primary on a pending to-do and shows the assigned shortcuts in the menu", async () => {
  await show({ approveLabel: "Done", approveKey: "D" });
  expect(named("Done").classList.contains("btn-primary")).toBe(true);
  expect(named("Revise").classList.contains("btn-ghost")).toBe(true);

  await show({
    lead: <button type="button" className="btn-primary" data-key="A">Add</button>,
    approveLabel: "Done",
    approveKey: "D",
  });
  expect(buttons().filter(b => b.classList.contains("btn-primary")).map(b => b.textContent)).toEqual(["Add"]);
  expect(buttons().map(b => b.getAttribute("aria-label") ?? b.textContent)).toEqual(["Add", "More to-do actions"]);
  await act(async () => buttons()[1]!.click());
  const items = () => [...document.querySelectorAll('[role="menuitem"]')].map(b => [b.textContent, b.getAttribute("aria-keyshortcuts")]);
  expect(items()).toEqual([["ReviseR", "R"], ["DoneD", "D"]]);
  const { resetShortcutsStore, useShortcutsStore } = await import("../../stores/shortcuts");
  try {
    await act(async () => {
      useShortcutsStore.getState().setBinding("revise", "G");
      useShortcutsStore.getState().setBinding("markDone", "H");
    });
    expect(items()).toEqual([["ReviseG", "G"], ["DoneH", "H"]]);
    // The menu owns the keyboard while open. Its shortcuts also work from the other row.
    const done = document.querySelector<HTMLElement>('[role="menuitem"][data-log-control="mark-done"]')!;
    await act(async () => { done.dispatchEvent(new KeyboardEvent("keydown", { key: "g", bubbles: true, cancelable: true })); });
    expect(items()).toEqual([]);
    await press("h");
    expect([revise.mock.calls.length, approve.mock.calls.length]).toEqual([1, 1]);
  } finally {
    await act(async () => resetShortcutsStore());
  }
});

it("follows customized Apply and Done shortcuts live", async () => {
  const { resetShortcutsStore, useShortcutsStore } = await import("../../stores/shortcuts");
  try {
    useShortcutsStore.getState().setBinding("applySuggestion", "G");
    useShortcutsStore.getState().setBinding("markDone", "H");

    await show({ approveLabel: "Apply", approveKey: "A" });
    expect(named("Apply").getAttribute("data-key")).toBe("G");
    await press("a");
    expect(approve).toHaveBeenCalledTimes(0);
    await press("g");
    expect(approve).toHaveBeenCalledTimes(1);

    await show({ approveLabel: "Done", approveKey: "D" });
    expect(named("Done").getAttribute("data-key")).toBe("H");
    await press("d");
    expect(approve).toHaveBeenCalledTimes(1);
    await press("h");
    expect(approve).toHaveBeenCalledTimes(2);
  } finally {
    resetShortcutsStore();
  }
});
