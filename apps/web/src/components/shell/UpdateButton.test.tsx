// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { desktop } from "../../lib/desktop";
import { buildPercent, enableUpdateStatus } from "../../lib/updateStatus";
import { UpdateButton } from "./UpdateButton";
import CHANGELOG_SOURCE from "../../../../../CHANGELOG.md?raw";

it("tracks build progress on the shortcut and waits for an explicit update before restarting", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  vi.setSystemTime(new Date(1_000_000_000));
  const commit = "b".repeat(40);
  const building = { revision: commit, done: 0.2, step: 0.6, stepStarted: 1_000_005, stepSeconds: 240 };
  const status = vi.spyOn(desktop, "updateStatus").mockResolvedValue({ ready: null, building: null });
  const restart = vi.spyOn(desktop, "restartForUpdate").mockRejectedValueOnce("An edit is running.").mockResolvedValue();
  const container = document.createElement("div");
  const root = createRoot(container);
  const dirty = (event: Event) => event.preventDefault();
  const poll = () => act(async () => vi.advanceTimersByTimeAsync(5000).then(() => undefined));
  enableUpdateStatus();
  try {
    await act(async () => root.render(<UpdateButton />));
    expect(container.querySelector("button")).toBeNull();
    status.mockResolvedValue({ ready: null, building });
    await poll();
    const button = () => container.querySelector<HTMLButtonElement>("button.update-trigger")!;
    const popover = () => document.querySelector<HTMLElement>('.update-popover[role="dialog"]');
    const hoverCard = () => document.querySelector<HTMLElement>('.update-hover-card[role="tooltip"]');
    expect(button().textContent).toBe("Updating 20%");
    expect(button().querySelector(".update-trigger-label")?.textContent).toBe("Updating");
    expect(button().querySelector(".update-trigger-pct")?.textContent).toBe("20%");
    expect(button().title).toBe("");
    expect(button().getAttribute("aria-description")).toBe("Preparing Scarlet update · 20%");
    expect(button().querySelector(".update-button-ring")).not.toBeNull();
    // Hovering opens the rich preview card with progress bar and reassurance instead of a bare title tip.
    await act(async () => { button().dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" })); });
    expect(hoverCard()?.textContent).toContain("Preparing Scarlet update");
    expect(hoverCard()?.textContent).toContain("20%");
    expect(hoverCard()?.querySelector(".update-hover-bar > span")?.getAttribute("style")).toContain("width: 20%");
    expect(hoverCard()?.textContent).toContain("Click for update status");
    await act(async () => { button().dispatchEvent(new PointerEvent("pointerout", { bubbles: true, pointerType: "mouse" })); });
    expect(hoverCard()).toBeNull();
    await act(async () => vi.advanceTimersByTimeAsync(120_000).then(() => undefined));
    expect(button().textContent).toBe("Updating 50%");
    expect(button().getAttribute("aria-description")).toBe("Preparing Scarlet update · 50%");
    await act(async () => vi.advanceTimersByTimeAsync(600_000).then(() => undefined));
    expect(button().textContent).toBe("Updating 80%");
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
    expect(button().textContent).toBe("Updating 0%");
    expect(button().getAttribute("aria-description")).toBe("Preparing Scarlet update · 0%");
    expect(button().querySelector<SVGCircleElement>(".update-button-ring-arc")?.style.opacity).toBe("0");
    await act(async () => vi.advanceTimersByTimeAsync(60_000).then(() => undefined));
    expect(button().textContent).toBe("Updating 15%");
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
    expect(restart).not.toHaveBeenCalled();
    expect(popover()).not.toBeNull();
    expect(document.querySelector("dialog[open]")).toBeNull();
    expect(button().getAttribute("aria-expanded")).toBe("true");
    // Clicking the trigger a second time toggles the popover closed; clicking again reopens it.
    await act(async () => button().click());
    expect(popover()).toBeNull();
    await act(async () => button().click());
    const install = popover()!.querySelector<HTMLButtonElement>('button[aria-label="Update this computer"]')!;
    window.addEventListener("beforeunload", dirty);
    await act(async () => install.click());
    expect(restart).not.toHaveBeenCalled();
    expect(button().classList.contains("is-warn")).toBe(true);
    expect(button().textContent).toBe("Update issue");
    expect(button().getAttribute("aria-description")).toBe("Save your changes before restarting.");
    expect(popover()!.textContent).toContain("Save your changes before restarting.");
    window.removeEventListener("beforeunload", dirty);
    await act(async () => install.click());
    expect(button().classList.contains("is-warn")).toBe(true);
    expect(button().getAttribute("aria-description")).toBe("An edit is running.");
    await act(async () => popover()!.querySelector<HTMLButtonElement>('[data-close]')!.click());
    expect(popover()).toBeNull();
    expect(button().classList.contains("is-ready")).toBe(true);
    expect(button().textContent).toBe("Update Scarlet");
    expect(button().getAttribute("aria-description")).toBe("Scarlet update is ready to install");
    await act(async () => button().click());
    await act(async () => popover()!.querySelector<HTMLButtonElement>('button[aria-label="Update this computer"]')!.click());
    expect(restart).toHaveBeenLastCalledWith(newer.revision);
    expect(button().classList.contains("is-busy")).toBe(true);
    expect(button().textContent).toBe("Restarting…");
    expect(button().querySelector(".update-trigger-spinner")).not.toBeNull();
    expect(button().getAttribute("aria-description")).toBe("Restarting Scarlet to install update…");
    expect(restart).toHaveBeenCalledTimes(2);
  } finally {
    window.removeEventListener("beforeunload", dirty);
    await act(async () => root.unmount());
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

it("lists what a waiting build adds to this one's changelog on hover and when the Updates popover opens", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useRealTimers();
  const commit = "d".repeat(40);
  vi.spyOn(desktop, "updateStatus").mockResolvedValue({ ready: commit, building: null });
  const news = Array.from({ length: 8 }, (_, i) => `- New change ${i + 1}.`).join("\n");
  const read = vi.spyOn(desktop, "updateChangelog").mockResolvedValue(`# Changelog\n\n## Tomorrow\n\n${news}\n- Uses \`code\`.\n\n${CHANGELOG_SOURCE}`);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  enableUpdateStatus();
  try {
    await act(async () => root.render(<UpdateButton />));
    const trigger = container.querySelector<HTMLButtonElement>("button.update-trigger")!;
    // Hovering previews the first 3 changelog lines without opening the popover.
    await act(async () => { trigger.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" })); });
    await vi.waitFor(() => expect(document.querySelector(".update-hover-card .update-hint-news")).not.toBeNull());
    expect(read).toHaveBeenCalledWith(commit);
    const hoverItems = [...document.querySelectorAll(".update-hover-card .update-hint-news li")].map(li => li.textContent);
    expect(hoverItems).toEqual(["New change 1.", "New change 2.", "New change 3."]);
    expect(document.querySelector(".update-hover-card .update-hint-news-more")?.textContent).toBe("And 6 more — click to view.");
    // Clicking hides the hover card and shows the full 6-item list inside the anchored popover.
    await act(async () => trigger.click());
    expect(document.querySelector(".update-hover-card")).toBeNull();
    await vi.waitFor(() => expect(document.querySelector(".update-popover .update-hint-news")).not.toBeNull());
    const items = [...document.querySelectorAll(".update-popover .update-hint-news li")].map(li => li.textContent);
    expect(items).toEqual(["New change 1.", "New change 2.", "New change 3.", "New change 4.", "New change 5.", "New change 6."]);
    expect(document.querySelector(".update-popover .update-hint-news-more")?.textContent).toBe("And 3 more in Settings › About once it’s installed.");
    // Pressing Escape dismisses the popover cleanly without flashing the hover card.
    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    expect(document.querySelector(".update-popover")).toBeNull();
    expect(document.querySelector(".update-hover-card")).toBeNull();
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  }
});

it("keeps explicit horizontal spacing between the Updating label and its percentage", () => {
  const indexCss = readFileSync(`${import.meta.dirname}/../../index.css`, "utf8");
  const rule = indexCss.match(/\.update-trigger-text\s*\{([^}]*)\}/)?.[1] ?? "";
  expect(rule).toMatch(/\b(?:gap|column-gap)(?:-\S+|\s*:)/);
});
