// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { useOutsideClearMarkedRange } from "./workspaceHooks";

afterEach(() => { document.body.innerHTML = ""; });

function Probe({ onClear }: { onClear(): void }) {
  useOutsideClearMarkedRange(true, onClear);
  return createElement("aside", { className: "review-rail" },
    createElement("ol", { className: "simple-pass-list simple-edits" },
      createElement("li", null, createElement("button", { type: "button", className: "simple-edit" }, "4:09 Removed the extra"))));
}

it("keeps a marked stretch when Esc only takes the ring off a row of the edits column", async () => {
  const onClear = vi.fn();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => root.render(createElement(Probe, { onClear })));
  const row = host.querySelector<HTMLButtonElement>("button.simple-edit")!;
  row.focus();
  row.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  expect(onClear).not.toHaveBeenCalled();
  expect(document.activeElement).not.toBe(row);
  // With the ring gone, the next Esc clears the stretch as before.
  document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  expect(onClear).toHaveBeenCalledTimes(1);
  await act(async () => root.unmount());
});
