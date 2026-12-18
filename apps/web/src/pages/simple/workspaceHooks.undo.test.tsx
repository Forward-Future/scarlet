// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { recordUndo, useUndoStore } from "../../lib/undo";
import { resetShortcutsStore, useShortcutsStore } from "../../stores/shortcuts";
import { useUndoShortcut } from "./workspaceHooks";

it("takes a step back with Ctrl and the key that is Z on the keyboard in use", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  recordUndo({ kind: "revision", projectId: "prj", taskId: "task_a" });
  const undo = vi.fn(async () => {});
  const keys = { current: { undo } };
  function Harness() {
    useUndoShortcut(true, "prj", keys);
    return <textarea />;
  }
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const press = (key: string, code: string, on: EventTarget = document.body) => {
    undo.mockClear();
    const e = new KeyboardEvent("keydown", { key, code, ctrlKey: true, bubbles: true, cancelable: true });
    on.dispatchEvent(e);
    return { undone: undo.mock.calls.length, prevented: e.defaultPrevented };
  };
  try {
    await act(async () => root.render(<Harness />));
    for (const [keyboard, key, code] of [
      ["US", "z", "KeyZ"], ["Russian", "я", "KeyZ"], ["Greek", "ζ", "KeyZ"], ["Hebrew", "ז", "KeyZ"], ["Arabic", "ظ", "KeyZ"],
      ["French", "z", "KeyW"], ["German", "z", "KeyY"],
    ] as const) expect([keyboard, press(key, code)]).toEqual([keyboard, { undone: 1, prevented: true }]);
    // French and German have another letter where a US keyboard has its Z.
    for (const key of ["w", "y"]) expect([key, press(key, "KeyZ")]).toEqual([key, { undone: 0, prevented: false }]);
    // Words being written keep their own.
    host.querySelector("textarea")!.value = "Сделай короче";
    expect(press("я", "KeyZ", host.querySelector("textarea")!)).toEqual({ undone: 0, prevented: false });
    // Ctrl+Я recorded for something else, before it was read as Ctrl+Z, still does only that.
    useShortcutsStore.getState().setBinding("keep", "Mod+Я");
    expect(press("я", "KeyZ")).toEqual({ undone: 0, prevented: false });
  } finally {
    await act(async () => root.unmount());
    host.remove();
    resetShortcutsStore();
    useUndoStore.setState({ steps: [] });
    vi.unstubAllGlobals();
  }
});
