// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { expect, it, vi } from "vitest";
import { desktop } from "../../lib/desktop";
import { enableUpdateStatus } from "../../lib/updateStatus";
import { UpdateButton } from "./UpdateButton";
import { UpdateSettings } from "./UpdateSettings";

it("shows a release downloading by how much of it is here, then restarts into it by its version", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  const download = { revision: "0.2.0", done: 0.42, step: 0, stepStarted: 0, stepSeconds: 0 };
  const status = vi.spyOn(desktop, "updateStatus").mockResolvedValue({ ready: null, building: null, source: "release" });
  vi.spyOn(desktop, "updateChangelog").mockResolvedValue("");
  const restart = vi.spyOn(desktop, "restartForUpdate").mockResolvedValue();
  const container = document.createElement("div");
  const root = createRoot(container);
  const router = createMemoryRouter([
    { path: "/", element: <UpdateButton /> },
    { path: "/settings", element: <UpdateSettings /> },
  ]);
  const poll = () => act(async () => vi.advanceTimersByTimeAsync(5000).then(() => undefined));
  enableUpdateStatus("release");
  try {
    await act(async () => { root.render(<RouterProvider router={router} />); });
    expect(container.querySelector("button")).toBeNull();
    status.mockResolvedValue({ ready: null, building: download, source: "release" });
    await poll();
    const button = () => container.querySelector<HTMLButtonElement>("button.update-trigger")!;
    const page = () => container.querySelector<HTMLElement>(".computer-updates")!;
    expect(button().textContent).toBe("Update Scarlet 42%");
    expect(button().getAttribute("aria-description")).toBe("Downloading Scarlet v0.2.0 · 42%");
    await act(async () => button().click());
    await act(async () => document.querySelector<HTMLAnchorElement>('[role="menu"] a[href="/settings#updates"]')!.click());
    expect(router.state.location).toMatchObject({ pathname: "/settings", hash: "#updates" });
    expect(page().textContent).toContain("→ v0.2.0");
    expect(page().querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow")).toBe("42");
    expect(container.querySelector(".update-panel-note")?.textContent).toContain("Downloading");
    await act(async () => router.navigate(-1));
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
    expect(router.state.location.pathname).toBe("/");
    const action = document.querySelector<HTMLButtonElement>('[role="menu"] button')!;
    expect(action.getAttribute("aria-label")).toBe("Update this computer");
    expect(action.textContent).toBe("Update");
    expect(action.parentElement?.textContent).toContain("0.2.0");
    await act(async () => action.click());
    expect(restart).toHaveBeenCalledWith("0.2.0");
  } finally {
    await act(async () => root.unmount());
    router.dispose();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});
