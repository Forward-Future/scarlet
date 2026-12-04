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

it("lets the editor view and update the automatic cache limit", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  invalidateStorageScan();
  const storageSpy = vi.spyOn(api, "storage").mockResolvedValue({
    projects: [],
    disk: { freeBytes: 200 * 1024 ** 3, totalBytes: 500 * 1024 ** 3, low: false },
    cacheLimitGb: "auto",
    cacheLimitBytes: 30 * 1024 ** 3,
  });
  vi.spyOn(desktop, "measureProjectStorage").mockResolvedValue({});
  const updateSpy = vi.spyOn(api, "updateSettings").mockResolvedValue({ settings: {} as never });

  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<StorageSettings />));
    await act(async () => { await new Promise(r => setTimeout(r, 0)); });

    const trigger = container.querySelector<HTMLButtonElement>("#storage-cache-limit")!;
    expect(trigger).toBeTruthy();
    expect(trigger.textContent).toContain("Automatic (30 GB)");

    // Open the PreferenceSelect listbox and pick "25 GB".
    storageSpy.mockResolvedValue({
      projects: [],
      disk: { freeBytes: 200 * 1024 ** 3, totalBytes: 500 * 1024 ** 3, low: false },
      cacheLimitGb: 25,
      cacheLimitBytes: 25 * 1024 ** 3,
    });
    await act(async () => trigger.click());
    const opt25 = [...document.querySelectorAll('[role="option"]')].find(el => el.textContent?.trim() === "25 GB") as HTMLElement;
    expect(opt25).toBeTruthy();
    await act(async () => opt25.click());
    await act(async () => { await new Promise(r => setTimeout(r, 0)); });

    expect(updateSpy).toHaveBeenCalledWith({ cacheLimitGb: 25 });
    expect(container.querySelector<HTMLButtonElement>("#storage-cache-limit")?.textContent).toContain("25 GB");
    expect(container.querySelector('[role="status"]')?.textContent).toContain("Cache limit updated");
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
