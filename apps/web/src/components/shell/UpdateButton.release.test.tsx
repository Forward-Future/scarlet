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
    const button = container.querySelector("button")!;
    expect(button.title).toBe("Scarlet updates");
    status.mockResolvedValue({ ready: null, building: download, source: "release" });
    await poll();
    expect(button.title).toBe("Updating Scarlet · 42%");
    expect(button.getAttribute("aria-description")).toBe(button.title);
    // The figure is the download's own: it doesn't move between reports.
    await act(async () => vi.advanceTimersByTimeAsync(4000).then(() => undefined));
    expect(button.title).toBe("Updating Scarlet · 42%");
    status.mockResolvedValue({ ready: "0.2.0", building: null, source: "release" });
    await poll();
    expect(button.title).toBe("Scarlet update available");
    await act(async () => button.click());
    expect(restart).not.toHaveBeenCalled();
    expect(container.querySelector("dialog")!.textContent).toContain("0.2.0");
    await act(async () => container.querySelector<HTMLButtonElement>('dialog button[aria-label="Update this computer"]')!.click());
    expect(restart).toHaveBeenCalledWith("0.2.0");
  } finally {
    await act(async () => root.unmount());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});
