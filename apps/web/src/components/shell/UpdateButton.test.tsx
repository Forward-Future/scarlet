// @vitest-environment happy-dom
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
    expect(button().textContent).toBe("Updating 20%");
    expect(button().title).toBe("Preparing Scarlet update · 20%");
    expect(button().querySelector(".update-button-ring")).not.toBeNull();
    await act(async () => vi.advanceTimersByTimeAsync(120_000).then(() => undefined));
    expect(button().textContent).toBe("Updating 50%");
    expect(button().title).toBe("Preparing Scarlet update · 50%");
    await act(async () => vi.advanceTimersByTimeAsync(600_000).then(() => undefined));
    expect(button().textContent).toBe("Updating 80%");
    expect(button().title).toBe("Preparing Scarlet update · 80%");
    expect(buildPercent({ ...building, done: 0.9, step: 0.2 }, Date.now())).toBe(99);

    status.mockResolvedValue({ ready: commit, building: null });
    await poll();
    expect(button().textContent).toBe("Update Scarlet");
    expect(button().classList.contains("is-ready")).toBe(true);
    expect(button().title).toBe("Scarlet update is ready to install");
    const newer = { ...building, revision: "c".repeat(40), done: 0, stepStarted: Date.now() / 1000 + 5 };
    status.mockResolvedValue({ ready: commit, building: newer });
    await poll();
    expect(button().textContent).toBe("Updating 0%");
    expect(button().title).toBe("Preparing Scarlet update · 0%");
    await act(async () => vi.advanceTimersByTimeAsync(60_000).then(() => undefined));
    expect(button().textContent).toBe("Updating 15%");
    expect(button().title).toBe("Preparing Scarlet update · 15%");
    expect(restart).not.toHaveBeenCalled();
    // If the newer build fails, the verified one is still available.
    status.mockResolvedValue({ ready: commit, building: null });
    await poll();
    expect(button().textContent).toBe("Update Scarlet");
    expect(button().title).toBe("Scarlet update is ready to install");
    // Once the retry verifies, restart targets it even if its last progress report is still on disk.
    status.mockResolvedValue({ ready: commit, building: newer });
    await poll();
    status.mockResolvedValue({ ready: newer.revision, building: newer });
    await poll();
    await act(async () => button().click());
    expect(restart).not.toHaveBeenCalled();
    const install = container.querySelector<HTMLButtonElement>('dialog[open] button[aria-label="Update this computer"]')!;
    window.addEventListener("beforeunload", dirty);
    await act(async () => install.click());
    expect(restart).not.toHaveBeenCalled();
    expect(button().classList.contains("is-warn")).toBe(true);
    expect(button().textContent).toBe("Update issue");
    expect(button().title).toBe("Save your changes before restarting.");
    expect(container.querySelector("dialog")!.textContent).toContain(button().title);
    window.removeEventListener("beforeunload", dirty);
    await act(async () => install.click());
    expect(button().classList.contains("is-warn")).toBe(true);
    expect(button().title).toBe("An edit is running.");
    await act(async () => container.querySelector<HTMLButtonElement>('dialog [data-close]')!.click());
    expect(button().classList.contains("is-ready")).toBe(true);
    expect(button().textContent).toBe("Update Scarlet");
    expect(button().title).toBe("Scarlet update is ready to install");
    await act(async () => button().click());
    await act(async () => container.querySelector<HTMLButtonElement>('dialog button[aria-label="Update this computer"]')!.click());
    expect(restart).toHaveBeenLastCalledWith(newer.revision);
    expect(button().classList.contains("is-busy")).toBe(true);
    expect(button().textContent).toBe("Restarting…");
    expect(button().querySelector(".update-trigger-spinner")).not.toBeNull();
    expect(button().title).toBe("Restarting Scarlet to install update…");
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

it("lists what a waiting build adds to this one's changelog when the Updates dialog opens", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useRealTimers();
  const commit = "d".repeat(40);
  vi.spyOn(desktop, "updateStatus").mockResolvedValue({ ready: commit, building: null });
  const news = Array.from({ length: 8 }, (_, i) => `- New change ${i + 1}.`).join("\n");
  const read = vi.spyOn(desktop, "updateChangelog").mockResolvedValue(`# Changelog\n\n## Tomorrow\n\n${news}\n- Uses \`code\`.\n\n${CHANGELOG_SOURCE}`);
  const container = document.createElement("div");
  const root = createRoot(container);
  enableUpdateStatus();
  try {
    await act(async () => root.render(<UpdateButton />));
    await act(async () => container.querySelector("button")!.click());
    await vi.waitFor(() => expect(container.querySelector(".update-hint-news")).not.toBeNull());
    expect(read).toHaveBeenCalledWith(commit);
    const items = [...container.querySelectorAll(".update-hint-news li")].map(li => li.textContent);
    expect(items).toEqual(["New change 1.", "New change 2.", "New change 3.", "New change 4.", "New change 5.", "New change 6."]);
    expect(container.querySelector(".update-hint-news")!.lastElementChild!.textContent).toBe("And 3 more in Settings › About once it’s installed.");
  } finally {
    await act(async () => root.unmount());
    vi.restoreAllMocks();
  }
});
