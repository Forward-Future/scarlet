// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { expect, it, vi } from "vitest";
import { desktop } from "../../lib/desktop";
import { RouteErrorScreen } from "./RouteErrorScreen";

it("says a page broke, offers Reload, and can still move the window from its top strip", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(desktop, "log").mockResolvedValue(undefined);
  vi.spyOn(console, "error").mockImplementation(() => {});
  const Broken = () => { throw new Error("Cannot read the timeline"); };
  const router = createMemoryRouter([{ path: "/", element: <Broken />, errorElement: <RouteErrorScreen /> }]);
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () => root.render(<RouterProvider router={router} />));
    expect(container.querySelector("h1")?.textContent).toBe("Something went wrong");
    expect(container.textContent).toContain("Error: Cannot read the timeline");
    expect([...container.querySelectorAll("button")].map(b => b.textContent)).toEqual(["Reload"]); // Report this problem shows only in the desktop shell.
    // The window has no title bar of its own on the Mac: the screen's top strip moves it.
    expect(container.querySelector('main > [data-tauri-drag-region="deep"]')).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
