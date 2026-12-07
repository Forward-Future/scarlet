// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { api } from "../../lib/client";
import { desktop } from "../../lib/desktop";
import { invalidateStorageScan } from "../../lib/storage";
import { useProjectStore } from "../../stores/project";
import { StorageSettings } from "./StorageSettings";

afterEach(() => {
  invalidateStorageScan();
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("sorts cached projects largest first, tucks clean projects away, shows cache breakdowns, and supports Clear all", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  invalidateStorageScan();
  const projects = [
    { id: "prj_small", name: "Small clip", busy: false, missingSource: false, segments: ["a.mp4"], renders: [], proxies: [], unusedGraphics: [], deletedAt: null },
    { id: "prj_clean", name: "Clean project", busy: false, missingSource: false, segments: [], renders: [], proxies: [], unusedGraphics: [], deletedAt: null },
    { id: "prj_big", name: "Big documentary", busy: false, missingSource: false, segments: ["b.mp4"], renders: ["rnd_1.mp4"], proxies: ["med_1.mp4"], unusedGraphics: [{ mediaId: "med_g", mediaFile: "med_g.mov" }], deletedAt: null },
  ];
  const storageSpy = vi.spyOn(api, "storage").mockResolvedValue({
    projects,
    disk: { freeBytes: 5 * 1024 ** 3, totalBytes: 500 * 1024 ** 3, low: true },
  });
  vi.spyOn(desktop, "measureProjectStorage").mockResolvedValue({
    prj_small: { bytes: 2048, files: 1, estimated: false, segmentBytes: 2048 },
    prj_clean: { bytes: 0, files: 0, estimated: false },
    prj_big: {
      bytes: 100 * 1024 * 1024,
      files: 12,
      estimated: false,
      segmentBytes: 15 * 1024 * 1024,
      renderBytes: 35 * 1024 * 1024,
      proxyBytes: 30 * 1024 * 1024,
      graphicBytes: 20 * 1024 * 1024,
    },
  });
  const cleanSpy = vi.spyOn(api, "cleanStorage").mockResolvedValue({ projects: 2 });

  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<StorageSettings />));
    await act(async () => { await new Promise(r => setTimeout(r, 0)); });

    // Low-disk alert shows available space clearly.
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Low disk space");

    const cacheSection = container.querySelector('section[aria-label="Cached files"]')!;
    const items = [...cacheSection.querySelectorAll(".usage-storage-item")].map(el => el.textContent ?? "");
    expect(items).toHaveLength(2);
    expect(items[0]).toContain("Big documentary");
    expect(items[0]).toContain("previews & exports");
    expect(items[0]).toContain("proxies");
    expect(items[0]).toContain("unused graphics");
    expect(items[1]).toContain("Small clip");
    // Clean project isn't rendered as a noisy 0 B row with a disabled button.
    expect(cacheSection.textContent).not.toContain("Clean project");
    expect(cacheSection.textContent).toContain("1 other project with no cached files.");

    // Clear all confirms and clears both cached projects in one call.
    const clearAll = [...cacheSection.querySelectorAll("button")].find(b => b.textContent?.trim() === "Clear all")!;
    await act(async () => clearAll.click());
    const dialog = container.querySelector("dialog[open]")!;
    expect(dialog.textContent).toContain("2 projects");

    storageSpy.mockResolvedValue({ projects: projects.map(p => ({ ...p, segments: [], renders: [], proxies: [], unusedGraphics: [] })) });
    vi.mocked(desktop.measureProjectStorage).mockResolvedValue({
      prj_small: { bytes: 0, files: 0, estimated: false },
      prj_clean: { bytes: 0, files: 0, estimated: false },
      prj_big: { bytes: 0, files: 0, estimated: false },
    });
    const confirmBtn = [...dialog.querySelectorAll("button")].find(b => b.textContent?.trim() === "Clear cache")!;
    await act(async () => confirmBtn.click());
    await act(async () => { await new Promise(r => setTimeout(r, 0)); });

    expect(cleanSpy).toHaveBeenCalledWith({
      kind: "cache",
      projects: [
        { id: "prj_big", deletedAt: null },
        { id: "prj_small", deletedAt: null },
      ],
    });
    expect(container.querySelector('[role="status"]')?.textContent).toContain("Cached files cleared.");
    expect(cacheSection.textContent).toContain("No cached files across 3 projects.");
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it("lets the editor move Scarlet's library folder to another drive after checking free space", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  invalidateStorageScan();
  vi.spyOn(api, "storage").mockResolvedValue({ projects: [] });
  vi.spyOn(desktop, "measureProjectStorage").mockResolvedValue({});
  vi.spyOn(useProjectStore.getState(), "loadList").mockResolvedValue();
  const infoSpy = vi.spyOn(desktop, "info").mockResolvedValue({
    version: "0.1.4", platform: "macos", arch: "aarch64", configFile: "/cfg/desktop.json",
    dataDir: "/Users/ed/Library/Application Support/Scarlet/data",
    defaultDataDir: "/Users/ed/Library/Application Support/Scarlet/data",
    customDataDir: false,
    workDir: "/work", logDir: "/logs",
  });
  vi.spyOn(desktop, "pickFolder").mockResolvedValue("/Volumes/FastSSD");
  vi.spyOn(desktop, "inspectLibraryTarget").mockResolvedValue({
    kind: "empty",
    targetPath: "/Volumes/FastSSD/Scarlet Library",
    libraryBytes: 2 * 1024 ** 3,
    targetFreeBytes: 500 * 1024 ** 3,
    enoughSpace: true,
  });
  const changeSpy = vi.spyOn(desktop, "changeLibraryLocation").mockResolvedValue("/Volumes/FastSSD/Scarlet Library");

  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<StorageSettings />));
    await act(async () => { await new Promise(r => setTimeout(r, 0)); });

    const libSection = container.querySelector('section[aria-label="Library folder"]')!;
    expect(libSection.textContent).toContain("/Users/ed/Library/Application Support/Scarlet/data");

    const changeBtn = [...libSection.querySelectorAll("button")].find(b => b.textContent?.trim() === "Change folder…")!;
    await act(async () => changeBtn.click());
    await act(async () => { await new Promise(r => setTimeout(r, 0)); });

    const dialog = container.querySelector("dialog[open]")!;
    expect(dialog.textContent).toContain("/Volumes/FastSSD/Scarlet Library");

    infoSpy.mockResolvedValue({
      version: "0.1.4", platform: "macos", arch: "aarch64", configFile: "/cfg/desktop.json",
      dataDir: "/Volumes/FastSSD/Scarlet Library",
      defaultDataDir: "/Users/ed/Library/Application Support/Scarlet/data",
      customDataDir: true,
      workDir: "/work", logDir: "/logs",
    });
    const confirmBtn = [...dialog.querySelectorAll("button")].find(b => b.textContent?.trim() === "Move library")!;
    await act(async () => confirmBtn.click());
    await act(async () => { await new Promise(r => setTimeout(r, 0)); });

    expect(changeSpy).toHaveBeenCalledWith("/Volumes/FastSSD/Scarlet Library", "move");
    expect(container.textContent).toContain("Library moved to /Volumes/FastSSD/Scarlet Library.");
    expect(libSection.textContent).toContain("Custom");
    expect(libSection.textContent).toContain("Use default");
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it("lets the editor empty Trash with active jobs after showing a warning", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  invalidateStorageScan();
  const deletedAt = new Date().toISOString();
  const purgeAt = new Date(Date.now() + 30 * 86_400_000).toISOString();
  const projects = [
    { id: "prj_busy_trash", name: "Reimann2222", busy: true, missingSource: false, segments: [], deletedAt, purgeAt },
  ];
  const storageSpy = vi.spyOn(api, "storage").mockResolvedValue({ projects });
  vi.spyOn(desktop, "measureProjectStorage").mockResolvedValue({
    prj_busy_trash: { bytes: 24 * 1024 * 1024, files: 1, estimated: false },
  });
  const cleanSpy = vi.spyOn(api, "cleanStorage").mockResolvedValue({ projects: 1 });

  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<StorageSettings />));
    await act(async () => { await new Promise(r => setTimeout(r, 0)); });

    // Busy trashed project counts toward space you can free and keeps Empty Trash enabled.
    expect(container.querySelector('[aria-label="Storage overview"]')?.textContent).toContain("24.0 MB");
    const trashSection = container.querySelector('section[aria-label="Trash"]')!;
    expect(trashSection.textContent).toContain("Reimann2222");
    expect(trashSection.textContent).toContain("Active jobs");
    expect(trashSection.textContent).not.toContain("Cleanup paused during active work");

    const emptyBtn = [...trashSection.querySelectorAll("button")].find(b => b.textContent?.trim() === "Empty Trash") as HTMLButtonElement;
    expect(emptyBtn.disabled).toBe(false);
    await act(async () => emptyBtn.click());

    const dialog = container.querySelector("dialog[open]")!;
    expect(dialog.textContent).toContain("Active jobs are still running on this project. Deleting now will stop them.");

    storageSpy.mockResolvedValue({ projects: [] });
    vi.mocked(desktop.measureProjectStorage).mockResolvedValue({});
    const deleteAnyway = [...dialog.querySelectorAll("button")].find(b => b.textContent?.trim() === "Delete anyway")!;
    await act(async () => deleteAnyway.click());
    await act(async () => { await new Promise(r => setTimeout(r, 0)); });

    expect(cleanSpy).toHaveBeenCalledWith({
      kind: "trash",
      projects: [{ id: "prj_busy_trash", deletedAt }],
      force: true,
    });
    expect(container.querySelector('[role="status"]')?.textContent).toContain("Trash emptied.");
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
