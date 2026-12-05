// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { desktop } from "../../lib/desktop";
import { enableUpdateStatus } from "../../lib/updateStatus";
import { UpdateButton } from "./UpdateButton";

it("shows a release downloading by how much of it is here, then restarts into it by its version", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  const download = { revision: "0.2.0", done: 0.42, step: 0, stepStarted: 0, stepSeconds: 0 };
  const status = vi.spyOn(desktop, "updateStatus").mockResolvedValue({ ready: null, building: null, source: "release" });
  vi.spyOn(desktop, "updateChangelog").mockResolvedValue("");
  const restart = vi.spyOn(desktop, "restartForUpdate").mockResolvedValue();
  const container = document.createElement("div");
  const root = createRoot(container);
  const poll = () => act(async () => vi.advanceTimersByTimeAsync(5000).then(() => undefined));
  enableUpdateStatus("release");
  try {
    await act(async () => { root.render(<UpdateButton />); });
    expect(container.querySelector("button")).toBeNull();
    status.mockResolvedValue({ ready: null, building: download, source: "release" });
    await poll();
    const button = () => container.querySelector<HTMLButtonElement>("button.update-trigger")!;
    const popover = () => document.querySelector<HTMLElement>('.update-popover[role="dialog"]')!;
    expect(button().textContent).toBe("Updating 42%");
    expect(button().getAttribute("aria-description")).toBe("Downloading Scarlet v0.2.0 · 42%");
    // Hovering shows version transition and live progress bar.
    await act(async () => { button().dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" })); });
    const hover = document.querySelector<HTMLElement>(".update-hover-card")!;
    expect(hover.textContent).toContain("Downloading Scarlet");
    expect(hover.textContent).toContain(`v${__SCARLET_VERSION__}→v0.2.0`);
    expect(hover.textContent).toContain("42%");
    // Clicking opens the anchored popover with the live row progress bar and target version.
    await act(async () => button().click());
    expect(popover().textContent).toContain("→ v0.2.0");
    expect(popover().querySelector<HTMLElement>('[role="progressbar"]')?.getAttribute("aria-valuenow")).toBe("42");
    await act(async () => button().click());
    // The figure is the download's own: it doesn't move between reports.
    await act(async () => vi.advanceTimersByTimeAsync(4000).then(() => undefined));
    expect(button().getAttribute("aria-description")).toBe("Downloading Scarlet v0.2.0 · 42%");
    status.mockResolvedValue({ ready: "0.2.0", building: null, source: "release" });
    await poll();
    expect(button().textContent).toBe("Update Scarlet");
    expect(button().classList.contains("is-ready")).toBe(true);
    expect(button().getAttribute("aria-description")).toBe("Scarlet v0.2.0 is ready to install");
    await act(async () => button().click());
    expect(restart).not.toHaveBeenCalled();
    expect(popover().textContent).toContain("0.2.0");
    await act(async () => popover().querySelector<HTMLButtonElement>('button[aria-label="Update this computer"]')!.click());
    expect(restart).toHaveBeenCalledWith("0.2.0");
  } finally {
    await act(async () => root.unmount());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});
