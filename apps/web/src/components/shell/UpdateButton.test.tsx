// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { expect, it, vi } from "vitest";
import { desktop } from "../../lib/desktop";
import { buildPercent, enableUpdateStatus } from "../../lib/updateStatus";
import { UpdateButton, UpdateShortcut, useUpdateMenu } from "./UpdateButton";
import { UpdateSettings } from "./UpdateSettings";
import CHANGELOG_SOURCE from "../../../../../CHANGELOG.md?raw";

function updateRouter(shortcut = <UpdateButton />) {
  return createMemoryRouter([
    { path: "/", element: shortcut },
    { path: "/settings", element: <UpdateSettings /> },
  ]);
}

it("keeps one workspace icon from preparation through installation", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  const commit = "e".repeat(40);
  const building = { revision: commit, done: 0.23, step: 0, stepStarted: 0, stepSeconds: 0 };
  const status = vi.spyOn(desktop, "updateStatus").mockResolvedValue({ ready: null, building });
  vi.spyOn(desktop, "updateChangelog").mockResolvedValue("");
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const poll = () => act(async () => vi.advanceTimersByTimeAsync(5000).then(() => undefined));
  const WorkspaceShortcut = () => <UpdateShortcut updates={useUpdateMenu()} workspace />;
  const router = updateRouter(<WorkspaceShortcut />);
  enableUpdateStatus();
  try {
    await act(async () => root.render(<RouterProvider router={router} />));
    await poll();
    const trigger = () => container.querySelector<HTMLButtonElement>("button.update-trigger")!;
    expect(trigger().textContent).toBe("");
    expect(trigger().getAttribute("aria-label")).toBe("Update Scarlet");
    expect(trigger().getAttribute("aria-description")).toBe("Preparing Scarlet update · 23%");
    expect(trigger().childElementCount).toBe(1);
    expect(trigger().querySelector(".update-button-ring")).not.toBeNull();

    status.mockResolvedValue({ ready: commit, building: null });
    await poll();
    expect(trigger().textContent).toBe("");
    expect(trigger().getAttribute("aria-description")).toBe("Scarlet update is ready to install");
    expect(trigger().classList.contains("is-ready")).toBe(true);
    expect(trigger().querySelector(".update-button-ring")).toBeNull();
    expect(trigger().querySelectorAll("svg")).toHaveLength(1);

    // A new build can begin while Updates is open. Keep its status visible there.
    await act(async () => trigger().click());
    await act(async () => document.querySelector<HTMLAnchorElement>('[role="menu"] a[href="/settings#updates"]')!.click());
    expect(router.state.location).toMatchObject({ pathname: "/settings", hash: "#updates" });
    const newer = { revision: "f".repeat(40), done: 0.1, step: 0, stepStarted: 0, stepSeconds: 0 };
    status.mockResolvedValue({ ready: commit, building: newer });
    await poll();
    expect(container.querySelector(".computer-update-info")?.textContent).toContain("Preparing 10%");
    await act(async () => router.navigate(-1));
    expect(trigger().getAttribute("aria-description")).toBe("Preparing Scarlet update · 10%");
  } finally {
    await act(async () => root.unmount());
    router.dispose();
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it("tracks build progress on the shortcut and waits for an explicit update before restarting", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  vi.setSystemTime(new Date(1_000_000_000));
  const commit = "b".repeat(40);
  const building = { revision: commit, done: 0.2, step: 0.6, stepStarted: 1_000_005, stepSeconds: 240 };
  const status = vi.spyOn(desktop, "updateStatus").mockResolvedValue({ ready: null, building: null });
  let cancelRestart!: () => void;
  const pending = new Promise<void>((_, reject) => { cancelRestart = () => reject("Test restart cancelled."); });
  const restart = vi.spyOn(desktop, "restartForUpdate").mockRejectedValueOnce("An edit is running.").mockReturnValue(pending);
  const container = document.createElement("div");
  const root = createRoot(container);
  const router = updateRouter();
  const dirty = (event: Event) => event.preventDefault();
  const poll = () => act(async () => vi.advanceTimersByTimeAsync(5000).then(() => undefined));
  enableUpdateStatus();
  try {
    await act(async () => root.render(<RouterProvider router={router} />));
    expect(container.querySelector("button")).toBeNull();
    status.mockResolvedValue({ ready: null, building });
    await poll();
    const button = () => container.querySelector<HTMLButtonElement>("button.update-trigger")!;
    const page = () => container.querySelector<HTMLElement>(".computer-updates")!;
    expect(button().textContent).toBe("Update Scarlet 20%");
    expect(button().querySelector(".update-trigger-label")?.textContent).toBe("Update Scarlet");
    expect(button().querySelector(".update-trigger-pct")?.textContent).toBe("20%");
    expect(button().title).toBe("");
    expect(button().getAttribute("aria-description")).toBe("Preparing Scarlet update · 20%");
    expect(button().querySelector(".update-button-ring")).not.toBeNull();
    await act(async () => button().click());
    await act(async () => document.querySelector<HTMLAnchorElement>('[role="menu"] a[href="/settings#updates"]')!.click());
    expect(router.state.location).toMatchObject({ pathname: "/settings", hash: "#updates" });
    expect(page().textContent).toContain("Preparing 20%");
    expect(page().querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow")).toBe("20");
    await act(async () => router.navigate(-1));
    await act(async () => vi.advanceTimersByTimeAsync(120_000).then(() => undefined));
    expect(button().textContent).toBe("Update Scarlet 50%");
    expect(button().getAttribute("aria-description")).toBe("Preparing Scarlet update · 50%");
    await act(async () => vi.advanceTimersByTimeAsync(600_000).then(() => undefined));
    expect(button().textContent).toBe("Update Scarlet 80%");
    expect(button().getAttribute("aria-description")).toBe("Preparing Scarlet update · 80%");
    expect(buildPercent({ ...building, done: 0.9, step: 0.2 }, Date.now())).toBe(99);

    status.mockResolvedValue({ ready: commit, building: null });
    await poll();
    expect(button().textContent).toBe("Update Scarlet");
    expect(button().classList.contains("is-ready")).toBe(true);
    expect(button().getAttribute("aria-description")).toBe("Scarlet update is ready to install");
    const newer = { ...building, revision: "c".repeat(40), done: 0, stepStarted: Date.now() / 1000 + 5 };
    status.mockResolvedValue({ ready: commit, building: newer });
    await poll();
    expect(button().textContent).toBe("Update Scarlet 0%");
    expect(button().getAttribute("aria-description")).toBe("Preparing Scarlet update · 0%");
    expect(button().querySelector<SVGCircleElement>(".update-button-ring-arc")?.style.opacity).toBe("0");
    await act(async () => vi.advanceTimersByTimeAsync(60_000).then(() => undefined));
    expect(button().textContent).toBe("Update Scarlet 15%");
    expect(button().getAttribute("aria-description")).toBe("Preparing Scarlet update · 15%");
    expect(restart).not.toHaveBeenCalled();
    // If the newer build fails, the verified one is still available.
    status.mockResolvedValue({ ready: commit, building: null });
    await poll();
    expect(button().textContent).toBe("Update Scarlet");
    expect(button().getAttribute("aria-description")).toBe("Scarlet update is ready to install");
    // Once the retry verifies, restart targets it even if its last progress report is still on disk.
    status.mockResolvedValue({ ready: commit, building: newer });
    await poll();
    status.mockResolvedValue({ ready: newer.revision, building: newer });
    await poll();
    await act(async () => button().click());
    await act(async () => document.querySelector<HTMLAnchorElement>('[role="menu"] a[href="/settings#updates"]')!.click());
    expect(restart).not.toHaveBeenCalled();
    expect(router.state.location).toMatchObject({ pathname: "/settings", hash: "#updates" });
    expect(container.querySelector('dialog, [role="dialog"]')).toBeNull();
    const install = page().querySelector<HTMLButtonElement>('button[aria-label="Update this computer"]')!;
    window.addEventListener("beforeunload", dirty);
    await act(async () => install.click());
    expect(restart).not.toHaveBeenCalled();
    expect(page().textContent).toContain("Save your changes before restarting.");
    window.removeEventListener("beforeunload", dirty);
    await act(async () => install.click());
    expect(page().textContent).toContain("An edit is running.");
    // Leaving the page clears the refusal so the shortcut can offer a retry.
    await act(async () => router.navigate(-1));
    expect(button().classList.contains("is-ready")).toBe(true);
    expect(button().textContent).toBe("Update Scarlet");
    expect(button().getAttribute("aria-description")).toBe("Scarlet update is ready to install");
    await act(async () => button().click());
    await act(async () => document.querySelector<HTMLAnchorElement>('[role="menu"] a[href="/settings#updates"]')!.click());
    await act(async () => page().querySelector<HTMLButtonElement>('button[aria-label="Update this computer"]')!.click());
    expect(restart).toHaveBeenLastCalledWith(newer.revision);
    expect(page().textContent).toContain("Restarting Scarlet…");
    await act(async () => router.navigate(-1));
    expect(button().classList.contains("is-busy")).toBe(true);
    expect(button().textContent).toBe("Restarting…");
    expect(button().querySelector(".update-trigger-spinner")).not.toBeNull();
    expect(button().getAttribute("aria-description")).toBe("Restarting Scarlet to install update…");
    expect(restart).toHaveBeenCalledTimes(2);
  } finally {
    window.removeEventListener("beforeunload", dirty);
    await act(async () => cancelRestart());
    await act(async () => root.unmount());
    router.dispose();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it("restores the update bookmark once and discards it if the restart fails", async () => {
  const { clearUpdatePlace, restoreUpdatePlace, saveUpdatePlace } = await import("../../lib/updatePlace");
  const clock = (e: Event) => (e as CustomEvent<URL>).detail.searchParams.set("t", "87.5");
  window.addEventListener("scarlet:bookmark-project", clock);
  try {
    history.replaceState(null, "", "/p/project?thread=edit");
    saveUpdatePlace();
    history.replaceState(null, "", "/");
    restoreUpdatePlace();
    expect(location.pathname + location.search).toBe("/p/project?thread=edit&t=87.5");
    history.replaceState(null, "", "/");
    restoreUpdatePlace();
    expect(location.pathname).toBe("/");
    history.replaceState(null, "", "/p/project");
    saveUpdatePlace();
    clearUpdatePlace();
    history.replaceState(null, "", "/");
    restoreUpdatePlace();
    expect(location.pathname).toBe("/");
  } finally {
    window.removeEventListener("scarlet:bookmark-project", clock);
    history.replaceState(null, "", "/");
    clearUpdatePlace();
  }
});

it("reopens the project that was on screen, forgets it at the library, and never retries one that didn't open", async () => {
  const { rememberProject, restoreLastProject } = await import("../../lib/updatePlace");
  try {
    history.replaceState(null, "", "/");
    restoreLastProject();
    expect(location.pathname).toBe("/");
    // The project finished opening, then Scarlet quit.
    rememberProject("prj_open");
    restoreLastProject();
    expect(location.pathname).toBe("/p/prj_open");
    rememberProject("prj_open");
    // Back at the library, a quit reopens the library.
    rememberProject(null);
    history.replaceState(null, "", "/");
    restoreLastProject();
    expect(location.pathname).toBe("/");
    // A project that never finished opening after a restore is not tried a second time.
    rememberProject("prj_broken");
    restoreLastProject();
    expect(location.pathname).toBe("/p/prj_broken");
    history.replaceState(null, "", "/");
    restoreLastProject();
    expect(location.pathname).toBe("/");
    restoreLastProject();
    expect(location.pathname).toBe("/");
  } finally {
    history.replaceState(null, "", "/");
    rememberProject(null);
  }
});

it("fetches pending changes only when the update menu opens and shares them with Updates", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useRealTimers();
  const commit = "d".repeat(40);
  vi.spyOn(desktop, "updateStatus").mockResolvedValue({ ready: commit, building: null });
  const news = Array.from({ length: 8 }, (_, i) => `- New change ${i + 1}.`).join("\n");
  const read = vi.spyOn(desktop, "updateChangelog").mockResolvedValue(`# Changelog\n\n## Tomorrow\n\n${news}\n- Uses \`code\`.\n\n${CHANGELOG_SOURCE}`);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const router = updateRouter();
  enableUpdateStatus();
  try {
    await act(async () => root.render(<RouterProvider router={router} />));
    const trigger = container.querySelector<HTMLButtonElement>("button.update-trigger")!;
    // Idle trigger never reads the pending changelog until the editor opens or hovers it.
    expect(read).not.toHaveBeenCalled();
    await act(async () => { trigger.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" })); });
    await vi.waitFor(() => expect(read).toHaveBeenCalledWith(commit));
    await vi.waitFor(() => expect(document.querySelector('[role="menu"] .update-whats-new-row')).not.toBeNull());
    await act(async () => document.querySelector<HTMLAnchorElement>('[role="menu"] a[href="/settings#updates"]')!.click());
    await vi.waitFor(() => expect(container.querySelector(".update-hint-news")).not.toBeNull());
    expect(read).toHaveBeenCalledTimes(1);
    const pending = container.querySelector(".update-hint-news")!;
    expect(pending.textContent).toContain("In this update");
    const items = () => [...pending.querySelectorAll("li")].map(li => li.textContent);
    expect(items()).toEqual(["New change 1.", "New change 2.", "New change 3.", "New change 4.", "New change 5.", "New change 6."]);
    const expand = pending.querySelector("button")!;
    expect(expand.getAttribute("aria-expanded")).toBe("false");
    await act(async () => expand.click());
    expect(expand.getAttribute("aria-expanded")).toBe("true");
    expect(items()).toHaveLength(9);
    expect(items().slice(-3)).toEqual(["New change 7.", "New change 8.", "Uses code."]);
  } finally {
    await act(async () => root.unmount());
    router.dispose();
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("shows a side panel for What’s new on hover, pins on click, flips sides and closes cleanly with Escape", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  const commit = "a".repeat(40);
  vi.spyOn(desktop, "updateStatus").mockResolvedValue({ ready: commit, building: null });
  vi.spyOn(desktop, "updateChangelog").mockResolvedValue(
    `# Changelog\n\n## December 20, 2026\n\n- First **bold** change.\n- Second change.\n\n${CHANGELOG_SOURCE}`,
  );
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const router = updateRouter();
  const rect = { left: 60, top: 44, right: 322, bottom: 200, width: 262, height: 156, x: 60, y: 44, toJSON: () => ({}) };
  const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this.getAttribute("role") === "menu") return rect as DOMRect;
    return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
  });
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1200 });
  Object.defineProperty(window, "innerHeight", { configurable: true, value: 800 });
  const point = (el: Element, type: string) => act(async () => {
    el.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType: "mouse" }));
    await vi.advanceTimersByTimeAsync(40);
  });
  const menu = () => document.querySelector<HTMLElement>('[role="menu"]');
  const row = () => document.querySelector<HTMLButtonElement>(".update-whats-new-row");
  const flyout = () => document.querySelector<HTMLElement>('[role="region"][aria-label="In this update"]');
  enableUpdateStatus();
  try {
    await act(async () => root.render(<RouterProvider router={router} />));
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    const trigger = container.querySelector<HTMLButtonElement>("button.update-trigger")!;
    await point(trigger, "pointerover");
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(row()?.textContent).toContain("What’s new");
    expect(row()?.querySelector(".update-whats-new-count")?.textContent).toBe("2");
    expect(row()?.getAttribute("data-side")).toBe("right");

    // Hover opens on the right and moving across into the flyout keeps both menu and panel open.
    await point(row()!, "pointerover");
    expect(flyout()).not.toBeNull();
    expect(flyout()?.getAttribute("data-side")).toBe("right");
    expect(flyout()?.textContent).toContain("December 20, 2026");
    expect(flyout()?.textContent).toContain("First bold change.");
    expect(flyout()?.textContent).toContain("2 changes since this build");
    await point(row()!, "pointerout");
    await point(flyout()!, "pointerover");
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(flyout()).not.toBeNull();
    expect(menu()).not.toBeNull();

    // Flip to left when the menu sits near the right edge of the window.
    rect.left = 910;
    rect.right = 1172;
    await act(async () => { window.dispatchEvent(new Event("resize")); });
    expect(flyout()?.getAttribute("data-side")).toBe("left");
    expect(row()?.getAttribute("data-side")).toBe("left");

    // Stack below when neither side has room.
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 420 });
    rect.left = 80;
    rect.right = 342;
    await act(async () => { window.dispatchEvent(new Event("resize")); });
    expect(flyout()?.getAttribute("data-side")).toBe("below");

    // Leaving after hover closes only the flyout.
    await point(flyout()!, "pointerout");
    await point(menu()!, "pointerover");
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(flyout()).toBeNull();
    expect(menu()).not.toBeNull();

    // Clicking pins both the menu and flyout open; inside mousedown keeps it open; Escape closes panel then menu.
    await act(async () => { row()!.click(); });
    await point(menu()!, "pointerout");
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(flyout()).not.toBeNull();
    expect(menu()).not.toBeNull();
    await act(async () => { flyout()!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); });
    expect(flyout()).not.toBeNull();
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
    expect(flyout()).toBeNull();
    expect(menu()).not.toBeNull();
    expect(document.activeElement).toBe(row());
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
    expect(menu()).toBeNull();
  } finally {
    rectSpy.mockRestore();
    await act(async () => root.unmount());
    router.dispose();
    container.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("keeps explicit horizontal spacing between the Updating label and its percentage", () => {
  const indexCss = readFileSync(`${import.meta.dirname}/../../index.css`, "utf8");
  const rule = indexCss.match(/\.update-trigger-text\s*\{([^}]*)\}/)?.[1] ?? "";
  expect(rule).toMatch(/\b(?:gap|column-gap)(?:-\S+|\s*:)/);
});
