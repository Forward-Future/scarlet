// @vitest-environment happy-dom
import { ScarletClient } from "@scarlet/shared";
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { api } from "../../lib/client";
import { desktop, type EngineStatus } from "../../lib/desktop";
import { buildDb } from "../../lib/mock/fixtures";
import * as realtime from "../../lib/realtime";
import { clearLibraryOutcome, invalidateStorageScan } from "../../lib/storage";
import { rememberProject } from "../../lib/updatePlace";
import { useAuthStore } from "../../stores/auth";
import { useHostsStore } from "../../stores/hosts";
import { useProjectStore } from "../../stores/project";
import { useUiStore } from "../../stores/ui";
import { AppShell } from "./AppShell";
import { StorageSettings } from "./StorageSettings";
import { useTrash } from "./TrashView";

afterEach(() => {
  invalidateStorageScan();
  clearLibraryOutcome();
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
    version: "0.1.4", platform: "macos", arch: "aarch64",
    dataDir: "/Users/ed/Library/Application Support/Scarlet/data",
    defaultDataDir: "/Users/ed/Library/Application Support/Scarlet/data",
    customDataDir: false,
    logDir: "/logs",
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
      version: "0.1.4", platform: "macos", arch: "aarch64",
      dataDir: "/Volumes/FastSSD/Scarlet Library",
      defaultDataDir: "/Users/ed/Library/Application Support/Scarlet/data",
      customDataDir: true,
      logDir: "/logs",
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

// The page as the editor has it: in the whole window, which draws it again when the engine comes back on a new address.
// Drawn in strict mode as main.tsx does, which undoes a page's first effects and does them again.
describe("in the window", () => {
  const GB = 1024 ** 3;
  const user = { id: "local", name: "You", createdAt: "2026-11-10" } as never;
  const row = { busy: false, missingSource: false, segments: ["a.mp4"], deletedAt: null };
  const trashed = { id: "prj_draft", name: "Old draft", deletedAt: "2026-12-01T10:00:00.000Z", purgeAt: "2026-12-31T10:00:00.000Z" };
  const full = "Couldn’t finish copying your library: No space left on device (os error 28)";
  let host: HTMLElement;
  let root: Root;
  let router: ReturnType<typeof createMemoryRouter>;
  let port = 41000;
  let engine: EngineStatus;
  let tell: (status: EngineStatus) => void;

  const settle = () => act(async () => { await new Promise(r => setTimeout(r, 0)); });
  const go = async (path: string) => { await act(async () => { await router.navigate(path); }); await settle(); };
  const buttons = (label: string) => [...host.querySelectorAll("button")].filter(b => b.textContent?.trim() === label);
  const press = async (label: string) => { await act(async () => buttons(label).at(-1)!.click()); await settle(); };
  const question = () => host.querySelector("dialog[open]");
  /** What the page itself says was done or went wrong, apart from a question over it. */
  const said = () => [...host.querySelectorAll('[role="alert"], [role="status"]')].filter(e => !e.closest("dialog")).map(e => e.textContent);
  const cleanups = () => ["Clear all", "Clear cache", "Empty Trash"].flatMap(buttons).map(b => b.disabled);
  /** The desktop starts the engine on a new address each time. The window shows only the startup screen until it answers. */
  const start = () => { engine = { state: "ready", url: `http://127.0.0.1:${++port}`, token: `sct_${port}`, error: null } as EngineStatus; };
  const engineBack = async () => {
    let answer!: () => void;
    vi.mocked(ScarletClient.prototype.me).mockReturnValueOnce(new Promise(resolve => { answer = () => resolve({ user }); }));
    start();
    await act(async () => tell(engine));
    expect(host.querySelector('section[aria-label="Storage"]')).toBeNull();
    await act(async () => answer());
    await settle();
    expect(host.querySelector('section[aria-label="Storage"]')).not.toBeNull();
  };
  /** Projects stays open under Settings, with its own list of the Trash. */
  function Projects() {
    return <output>{useTrash({ active: true }).items.map(p => p.name).join(", ")}</output>;
  }
  const opened = vi.fn();
  function Project() {
    opened();
    return null;
  }

  beforeEach(async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    vi.spyOn(realtime, "startRealtime").mockReturnValue(() => {});
    vi.spyOn(realtime, "reconnectRealtime").mockReturnValue(undefined);
    vi.spyOn(desktop, "log").mockResolvedValue(undefined);
    vi.spyOn(desktop, "onEngineStatus").mockImplementation(async listener => { tell = listener; return () => {}; });
    vi.spyOn(desktop, "engineStatus").mockImplementation(async () => engine);
    vi.spyOn(desktop, "info").mockResolvedValue({ version: "0.1.4", platform: "macos", arch: "aarch64", dataDir: "/lib", defaultDataDir: "/lib", customDataDir: false, logDir: "/logs" });
    vi.spyOn(desktop, "measureProjectStorage").mockImplementation(async projects => Object.fromEntries(projects.map(p => [p.id, { bytes: GB, files: 1, estimated: false }])));
    vi.spyOn(desktop, "pickFolder").mockResolvedValue("/Volumes/Drive");
    vi.spyOn(desktop, "inspectLibraryTarget").mockResolvedValue({ kind: "empty", targetPath: "/Volumes/Drive/Scarlet Library", libraryBytes: 40 * GB, targetFreeBytes: 500 * GB, enoughSpace: true });
    vi.spyOn(ScarletClient.prototype, "me").mockResolvedValue({ user });
    vi.spyOn(ScarletClient.prototype, "projects").mockResolvedValue({ projects: [] });
    vi.spyOn(ScarletClient.prototype, "settings").mockResolvedValue({ settings: buildDb().settings });
    vi.spyOn(ScarletClient.prototype, "storage").mockResolvedValue({ projects: [
      { ...row, id: "prj_interview", name: "Interview" }, { ...row, id: "prj_podcast", name: "Podcast" }, { ...row, ...trashed, segments: [] },
    ] });
    vi.spyOn(ScarletClient.prototype, "trash").mockResolvedValue({ projects: [{ ...trashed, updatedAt: trashed.deletedAt }] });
    useHostsStore.setState({ load: async () => {} });
    useAuthStore.setState({ status: "idle" });
    start();
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    router = createMemoryRouter([{ element: <AppShell />, children: [
      { path: "/", element: <Projects /> },
      { path: "/settings", element: <StorageSettings /> },
      { path: "/p/:id", element: <Project /> },
    ] }], { initialEntries: ["/settings"] });
    await act(async () => root.render(<StrictMode><RouterProvider router={router} /></StrictMode>));
    await settle();
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });

  it("leaves the cleanups it asks for usable when a drive is too small, and locks them while a scan has failed", async () => {
    vi.mocked(desktop.inspectLibraryTarget).mockResolvedValue({ kind: "empty", targetPath: "/Volumes/Drive/Scarlet Library", libraryBytes: 40 * GB, targetFreeBytes: 8 * GB, enoughSpace: false });
    await press("Change folder…");
    expect(said()).toEqual([expect.stringContaining("Pick a drive with more space or clear cached files first.")]);
    expect(cleanups()).toEqual([false, false, false, false]);
    // The sizes on screen can't be trusted when they couldn't be read again, whatever is said about a folder since.
    vi.mocked(ScarletClient.prototype.storage).mockRejectedValueOnce(new Error("Couldn’t read the library."));
    await press("Rescan");
    expect(said()).toEqual(["Couldn’t read the library."]);
    await press("Change folder…");
    expect(said()).toEqual(["Couldn’t read the library.", expect.stringContaining("Pick a drive with more space")]);
    expect(cleanups()).toEqual([true, true, true, true]);
    await press("Rescan");
    expect(said()).toEqual([]);
    expect(cleanups()).toEqual([false, false, false, false]);
  });

  it("still says why the library couldn't move once the engine is back, until the editor leaves the page", async () => {
    const change = vi.spyOn(desktop, "changeLibraryLocation");
    // The copy fails: the desktop starts the engine again in the background and answers at once.
    change.mockRejectedValueOnce(full);
    await press("Change folder…");
    await press("Move library");
    expect(question()?.textContent).toContain(full);
    await engineBack();
    expect(question()).toBeNull();
    expect(said()).toEqual([full]);
    expect(cleanups()).toEqual([false, false, false, false]);
    await press("Rescan");
    expect(said()).toEqual([]);

    // The copy opens and then can't be kept: the answer comes between the engine's two returns.
    const kept = "Couldn’t finish the move. Your original library was kept: scarlet.db changed while it was being copied.";
    let fail!: (reason: string) => void;
    change.mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }));
    await press("Change folder…");
    await press("Move library");
    await engineBack();
    await act(async () => fail(kept));
    await engineBack();
    expect(said()).toEqual([kept]);

    await go("/");
    await go("/settings");
    expect(said()).toEqual([]);
  });

  it("says it only once, though the editor leaves while the sizes are still being read", async () => {
    vi.spyOn(desktop, "changeLibraryLocation").mockRejectedValueOnce(full);
    await press("Change folder…");
    await press("Move library");
    vi.mocked(ScarletClient.prototype.storage).mockReturnValue(new Promise(() => {}));
    await engineBack();
    expect(buttons("Scanning…")).toHaveLength(1);
    expect(said()).toEqual([full]);
    await go("/");
    await go("/settings");
    expect(said()).toEqual([]);
  });

  it("says the library moved, though the page was drawn again before the desktop answered", async () => {
    let answer!: (path: string) => void;
    vi.spyOn(desktop, "changeLibraryLocation")
      .mockRejectedValueOnce(full)
      .mockReturnValueOnce(new Promise(resolve => { answer = resolve; }));
    await press("Change folder…");
    await press("Move library");
    // Tried again from the same question, before the engine was back.
    await press("Move library");
    await engineBack();
    expect(said()).toEqual([]);
    await act(async () => answer("/Volumes/Drive/Scarlet Library"));
    await settle();
    expect(said()).toEqual(["Library moved to /Volumes/Drive/Scarlet Library."]);
    await press("Change folder…");
    expect(said()).toEqual([]);
  });

  /** The editor was in a project, which Back and the next start open again. */
  const inProject = async () => {
    onTestFinished(() => {
      rememberProject(null);
      useUiStore.setState({ settingsReturnTo: null });
      useProjectStore.setState({ current: null, status: "idle" });
    });
    rememberProject("prj_interview");
    useUiStore.setState({ settingsReturnTo: "/p/prj_interview?t=12" });
    await act(async () => useProjectStore.setState({ current: { id: "prj_interview", project: { id: "prj_interview" } } as never, status: "ready" }));
  };
  const remembered = () => [localStorage.getItem("scarlet.lastProject"), useUiStore.getState().settingsReturnTo, useProjectStore.getState().current?.id];

  it.each(["switch", "reset", "move"])("goes back to the project the editor came from only if this library has it (%s)", async how => {
    vi.spyOn(desktop, "changeLibraryLocation").mockResolvedValue("/Volumes/Drive/Scarlet Library");
    if (how === "switch") vi.mocked(desktop.inspectLibraryTarget).mockResolvedValue({ kind: "existing_library", targetPath: "/Volumes/Drive/Scarlet Library", libraryBytes: 40 * GB, targetFreeBytes: 500 * GB, enoughSpace: true });
    if (how === "reset") {
      vi.mocked(desktop.info).mockResolvedValue({ version: "0.1.4", platform: "macos", arch: "aarch64", dataDir: "/Volumes/Drive/Scarlet Library", defaultDataDir: "/lib", customDataDir: true, logDir: "/logs" });
      await go("/");
      await go("/settings");
    }
    await inProject();
    await press(how === "reset" ? "Use default" : "Change folder…");
    await press(how === "reset" ? "Use default" : how === "switch" ? "Switch library" : "Move library");
    expect(desktop.changeLibraryLocation).toHaveBeenCalledExactlyOnceWith(how === "reset" ? "/lib" : "/Volumes/Drive/Scarlet Library", how);
    expect(remembered()).toEqual(how === "move" ? ["prj_interview", "/p/prj_interview?t=12", "prj_interview"] : [null, null, undefined]);
  });

  /** The library's drive goes away under the window, and the start screen is asked for the default library. */
  const askForDefault = async (address: string) => {
    await inProject();
    await go(address);
    // The router here keeps an address of its own. The place the editor was at is read from the window's.
    window.history.replaceState(null, "", address);
    onTestFinished(() => window.history.replaceState(null, "", "/"));
    engine = { state: "error", url: null, error: "Custom library folder unavailable: /Volumes/Drive/Scarlet Library." } as EngineStatus;
    await act(async () => tell(engine));
    let desktopSays!: { done(path: string): void; failed(reason: string): void };
    const change = vi.spyOn(desktop, "changeLibraryLocation").mockReturnValue(new Promise((done, failed) => { desktopSays = { done, failed }; }));
    await press("Use default library");
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(change).toHaveBeenCalledExactlyOnceWith("", "reset");
    opened.mockClear();
    return desktopSays;
  };
  const engineReady = async () => {
    start();
    await act(async () => tell(engine));
    await settle();
  };

  it.each([["a project", "/p/prj_interview?t=12", "/"], ["Settings", "/settings", "/settings"]])(
    "leaves the old library's project behind when the start screen, shown over %s, goes back to the default one", async (_page, address, after) => {
      const { done } = await askForDefault(address);
      // The engine is back in the default library before the desktop says so.
      await engineReady();
      await act(async () => done("/lib"));
      await settle();
      expect([router.state.location.pathname, opened.mock.calls.length]).toEqual([after, 0]);
      expect(remembered()).toEqual([null, null, undefined]);
    });

  it("comes back to the project when the default library couldn't be opened and the old one can be again", async () => {
    const { failed } = await askForDefault("/p/prj_interview?t=12");
    await act(async () => failed("Couldn’t open the default library folder: Permission denied (os error 13)"));
    await engineReady();
    expect(router.state.location.pathname + router.state.location.search).toBe("/p/prj_interview?t=12");
    expect(opened).toHaveBeenCalled();
    expect(remembered()).toEqual(["prj_interview", "/p/prj_interview?t=12", "prj_interview"]);
  });

  it("keeps a refusal in the question it answers", async () => {
    vi.spyOn(desktop, "changeLibraryLocation").mockRejectedValue("Scarlet is working on an edit right now. Wait for it to finish before changing the library folder.");
    await press("Change folder…");
    await press("Move library");
    expect(question()?.textContent).toContain("Scarlet is working on an edit right now.");
    expect(said()).toEqual([]);
    await press("Cancel");
    expect(said()).toEqual([]);
  });

  it("empties the Trash in the Projects page under Settings too", async () => {
    await go("/");
    await go("/settings");
    const listed = () => host.querySelector("output")?.textContent;
    expect(listed()).toBe("Old draft");
    vi.spyOn(ScarletClient.prototype, "cleanStorage").mockImplementation(async () => {
      vi.mocked(ScarletClient.prototype.storage).mockResolvedValue({ projects: [] });
      vi.mocked(ScarletClient.prototype.trash).mockResolvedValue({ projects: [] });
      return { projects: 1 };
    });
    await press("Empty Trash");
    await press("Delete permanently");
    expect(said()).toEqual(["Trash emptied."]);
    expect(listed()).toBe("");
  });
});
