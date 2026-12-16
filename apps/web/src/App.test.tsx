// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { createMemoryRouter, Navigate, RouterProvider, useLocation } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { ProjectHome } from "./App";

afterEach(() => vi.unstubAllGlobals());

function Destination() {
  const { pathname, search, hash } = useLocation();
  return <output>{pathname}{search}{hash}</output>;
}

it("opens the project from an older link to a page inside it, and the library from any other old link", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const land = async (link: string) => {
    const router = createMemoryRouter([
      { index: true, element: <Destination /> },
      { path: "/p/:id", children: [{ index: true, element: <Destination /> }, { path: "*", element: <ProjectHome /> }] },
      { path: "*", element: <Navigate to="/" replace /> },
    ], { initialEntries: [link] });
    const container = document.createElement("div");
    const root = createRoot(container);
    await act(async () => root.render(<RouterProvider router={router} />));
    const text = container.querySelector("output")?.textContent;
    await act(async () => root.unmount());
    return text;
  };
  expect(await land("/p/prj%201/review?note=note_1#later")).toBe("/p/prj%201?note=note_1#later");
  expect(await land("/p/prj_1/media/old")).toBe("/p/prj_1");
  expect(await land("/projects/prj_1/tasks/task_1")).toBe("/");
  expect(await land("/skills/wrap")).toBe("/");
});

it.each(["local", "linked"])("keeps the same %s editor and player through Settings and back", async host => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.resetModules();
  vi.stubGlobal("WebSocket", class { close() {} });
  vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
  const { buildDb, PRJ } = await import("./lib/mock/fixtures");
  const device = "11111111-1111-4111-8111-111111111111";
  const address = `/p/${PRJ}` + (host === "linked" ? `?device=${device}` : "");
  window.history.replaceState(null, "", address);
  const loadedAgain = vi.spyOn(window.location, "replace").mockImplementation(() => {});
  const { desktop } = await import("./lib/desktop");
  vi.spyOn(desktop, "onEngineStatus").mockResolvedValue(() => {});
  vi.spyOn(desktop, "log").mockResolvedValue(undefined);
  const client = await import("./lib/client");
  client.connectDesktopEngine("http://127.0.0.1:5999", "token");
  const { computerApi } = await import("./lib/computerApi");
  const { useAuthStore } = await import("./stores/auth");
  useAuthStore.setState({ status: "ready", bootstrap: async () => {} });
  const { useProjectStore } = await import("./stores/project");
  const { useUiStore } = await import("./stores/ui");
  const { usePlayerStore } = await import("./stores/player");
  const db = buildDb(), project = db.projects.find(p => p.id === PRJ)!;
  const localSettings = vi.spyOn(client.localApi(), "settings").mockResolvedValue({ settings: db.settings });
  if (host === "linked") vi.spyOn(client.api, "settings").mockResolvedValue({ settings: db.settings });
  const load = vi.fn(async () => {});
  useProjectStore.setState({ load, status: "ready", current: { id: PRJ, project, timeline: db.timelines[project.head!]!,
    media: project.media, changes: [], notes: [], renders: db.renders, tasks: [], taskEvents: {} } });

  const { App } = await import("./App");
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const key = (key: string, metaKey = false) => act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key, metaKey, cancelable: true }));
  });
  const waitFor = (check: () => void) => vi.waitFor(async () => { await act(async () => {}); check(); }, 10_000);
  const back = () => container.querySelector<HTMLAnchorElement>(".settings-back");
  const video = () => container.querySelector(".watch-monitor video");
  try {
    await act(async () => root.render(<App platform="macos" />));
    await waitFor(() => expect(video()).toBeTruthy());
    const picture = video()!;
    const timeline = container.querySelector(".timeline-slider")!;
    const sidebar = container.querySelector(".simple-rail")!;
    expect(timeline).toBeTruthy();
    expect(sidebar).toBeTruthy();
    if (host === "linked") {
      await act(async () => container.querySelector<HTMLButtonElement>('.cut-preview [aria-label="Full screen"]')!.click());
      expect(picture.closest(".cut-preview")?.hasAttribute("data-expanded")).toBe(true);
    }
    await act(async () => usePlayerStore.getState().setTime(5));
    const { useRangePicker } = await import("./stores/rangePicker");
    await act(async () => useRangePicker.getState().begin());
    await key(",", true);
    await waitFor(() => expect(back()).toBeTruthy());
    expect(back()!.getAttribute("href")).toBe(address);
    expect(useUiStore.getState().settingsReturnTo).toContain("t=5");
    expect(useRangePicker.getState().active).toBe(false);
    expect(picture.closest("[inert]")).toBeTruthy();
    expect(picture.closest(".cut-preview")?.hasAttribute("data-expanded")).toBe(false);
    expect(computerApi()).toBe(client.localApi());
    await key("ArrowRight");
    await key("v");
    expect(useUiStore.getState().voiceHold).toBe(false);
    expect(usePlayerStore.getState().time).toBe(5);
    if (host === "local") {
      const reviewBar = container.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Show review bar"]')!;
      await act(async () => reviewBar.click());
      await key("Escape");
      expect(container.querySelector('.review-bar-slider[aria-label="Review bar"]')).toBeTruthy();
    } else await act(async () => back()!.click());
    await waitFor(() => expect(back()).toBeNull());
    expect(picture.closest("[inert]")).toBeNull();
    expect(computerApi()).toBe(client.api);
    expect(load).toHaveBeenCalledTimes(1);
    expect(video()).toBe(picture);
    expect(container.querySelector(".timeline-slider")).toBe(timeline);
    expect(container.querySelector(".simple-rail")).toBe(sidebar);
    expect(usePlayerStore.getState().time).toBe(5);
    expect(window.location.pathname + window.location.search).toBe(address);
    expect(loadedAgain).not.toHaveBeenCalled();

    // A menu must not eat Escape in Settings, and a drawer should keep its unsaved fields.
    const more = container.querySelector<HTMLButtonElement>('[aria-label="More"]')!;
    await act(async () => more.click());
    expect(document.querySelector('[role="menu"]')).toBeTruthy();
    await key(",", true);
    await waitFor(() => expect(back()).toBeTruthy());
    expect(document.querySelector('[role="menu"]')).toBeNull();
    await act(async () => container.querySelector<HTMLAnchorElement>('.settings-nav a[href="/settings#models"]')!.click());
    await waitFor(() => expect(container.querySelector("#current-project-model")).toBeTruthy());
    await key("Escape");
    await waitFor(() => expect(back()).toBeNull());
    expect(video()).toBe(picture);
    await act(async () => useUiStore.getState().setProjectSettingsOpen(true));
    const drawer = container.querySelector<HTMLDialogElement>('dialog[aria-label="Project settings"]')!;
    expect(drawer.open).toBe(true);
    const field = drawer.querySelector("input")!;
    await key(",", true);
    await waitFor(() => expect(back()).toBeTruthy());
    expect(drawer.open).toBe(false);
    expect(drawer.isConnected).toBe(true);
    await key("Escape");
    await waitFor(() => expect(back()).toBeNull());
    expect(drawer.open).toBe(true);
    expect(drawer.querySelector("input")).toBe(field);
    expect(video()).toBe(picture);
    await act(async () => useUiStore.getState().setProjectSettingsOpen(false));

    for (const name of ["Learnings", "Transitions"]) {
      await act(async () => more.click());
      const item = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(el => el.textContent?.startsWith(name))!;
      await act(async () => item.click());
      const panel = container.querySelector(`[role="dialog"][aria-label="${name}"]`)!;
      expect(panel).toBeTruthy();
      await key(",", true);
      await waitFor(() => expect(back()).toBeTruthy());
      expect(panel.closest("[inert]")).toBeTruthy();
      await key("Escape");
      await waitFor(() => expect(back()).toBeNull());
      expect(container.querySelector(`[role="dialog"][aria-label="${name}"]`)).toBe(panel);
      await key("Escape");
      expect(panel.isConnected).toBe(false);
      expect(video()).toBe(picture);
    }

    if (host === "local") {
      const go = async (path: string) => {
        await act(async () => { window.history.pushState(null, "", path); window.dispatchEvent(new PopStateEvent("popstate")); });
        await waitFor(() => expect(window.location.pathname).toBe(path));
      };
      await go("/");
      await waitFor(() => expect(localStorage.getItem("scarlet.lastProject")).toBeNull());
      expect(picture.closest("[inert]")).toBeTruthy();
      const library = container.querySelector(".library-page")!;
      expect(library).toBeTruthy();
      await key(",", true);
      await waitFor(() => expect(back()?.getAttribute("href")).toBe("/"));
      expect(library.closest("[inert]")).toBeTruthy();
      await act(async () => container.querySelector<HTMLAnchorElement>('.settings-nav a[href="/settings#models"]')!.click());
      await waitFor(() => expect(container.querySelector("#model-selector")).toBeTruthy());
      expect(container.querySelector("#current-project-model")).toBeNull();
      await key("Escape");
      await waitFor(() => expect(back()).toBeNull());
      expect(container.querySelector(".library-page")).toBe(library);
      expect(library.closest("[inert]")).toBeNull();
      await go(address);
      await waitFor(() => expect(localStorage.getItem("scarlet.lastProject")).toBe(PRJ));
      expect(video()).toBe(picture);
      expect(picture.closest("[inert]")).toBeNull();
      expect(container.querySelector(".timeline-slider")).toBe(timeline);
      expect(usePlayerStore.getState().time).toBe(5);
      expect(load).toHaveBeenCalledTimes(1);

      // A deliberate close or a move to Trash must release the hidden project.
      await go("/");
      const { closeTrashedTab, tabKey } = await import("./stores/projectTabs");
      await act(async () => closeTrashedTab(tabKey(PRJ)));
      expect(picture.isConnected).toBe(false);
      expect(window.location.pathname).toBe("/");
    } else {
      // Tabs are this computer's choice, even in a project on another computer.
      await key(",", true);
      await waitFor(() => expect(back()).toBeTruthy());
      const alphaFeatures = { ...db.settings.alphaFeatures, projectTabs: true };
      localSettings.mockResolvedValue({ settings: { ...db.settings, alphaFeatures } });
      await act(async () => useUiStore.getState().setAlphaFeatures(alphaFeatures));
      expect(back()!.getAttribute("href")).toBe(address);
      await act(async () => back()!.click());
      await waitFor(() => expect(container.querySelector(".project-desk-editor")).toBeTruthy());
      expect(video()).toBe(picture);
      expect(container.querySelector(".timeline-slider")).toBe(timeline);
      expect(load).toHaveBeenCalledTimes(1);
      expect(container.querySelector('[role="tablist"]')).toBeNull();
      const { loadTabs } = await import("./stores/projectTabs");
      expect(loadTabs().tabs).toMatchObject([{ name: project.name, device }]);
      expect(usePlayerStore.getState().time).toBe(5);
      expect(loadedAgain).not.toHaveBeenCalled();
      // A deletion on the other computer while Settings covers the editor also retires its Back destination.
      await key(",", true);
      await waitFor(() => expect(back()?.getAttribute("href")).toBe(address));
      const { closeTrashedTab, tabKey } = await import("./stores/projectTabs");
      await act(async () => closeTrashedTab(tabKey(PRJ, device)));
      expect(back()?.getAttribute("href")).toBe("/");
      expect(localStorage.getItem("scarlet.lastProject")).toBeNull();
      expect(picture.isConnected).toBe(false);
      // The library belongs to this computer and still needs the window to change computers.
      await key("Escape");
      await vi.waitFor(() => expect(loadedAgain).toHaveBeenCalledWith("/"));
    }
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    localStorage.clear();
    window.history.replaceState(null, "", "/");
  }
}, 40_000);

it("opens straight onto another computer's project without loading the window again while Scarlet starts", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.resetModules();
  vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
  window.history.replaceState(null, "", "/p/prj_1?device=11111111-1111-4111-8111-111111111111");
  const loadedAgain = vi.spyOn(window.location, "replace").mockImplementation(() => {});
  const { desktop } = await import("./lib/desktop");
  vi.spyOn(desktop, "onEngineStatus").mockResolvedValue(() => {});
  vi.spyOn(desktop, "log").mockResolvedValue(undefined);
  const { useAuthStore } = await import("./stores/auth");
  useAuthStore.setState({ status: "loading", bootstrap: async () => {} });
  const { App } = await import("./App");
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(<App platform="macos" />));
  // The router reports the first page once its code is in.
  await act(async () => { await Promise.all([import("./components/shell/ProjectDesk"), import("./pages/SimpleWorkspace")]); });
  await act(() => new Promise(resolve => setTimeout(resolve, 50)));
  expect(loadedAgain).not.toHaveBeenCalled();
  await act(async () => root.unmount());
  loadedAgain.mockRestore();
}, 30_000);

it("changes a tab's computer and its project in one step", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.resetModules();
  vi.stubGlobal("WebSocket", class { close() {} });
  vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
  const { buildDb } = await import("./lib/mock/fixtures");
  const studio = "11111111-1111-4111-8111-111111111111";
  const db = buildDb(), [there, here] = db.projects;
  window.history.replaceState(null, "", `/p/${there!.id}?device=${studio}`);
  const loadedAgain = vi.spyOn(window.location, "replace").mockImplementation(() => {});
  const { desktop } = await import("./lib/desktop");
  vi.spyOn(desktop, "onEngineStatus").mockResolvedValue(() => {});
  vi.spyOn(desktop, "log").mockResolvedValue(undefined);
  const client = await import("./lib/client");
  client.connectDesktopEngine("http://127.0.0.1:5999", "token");
  const settings = { settings: { ...db.settings, alphaFeatures: { ...db.settings.alphaFeatures!, projectTabs: true } } };
  vi.spyOn(client.localApi(), "settings").mockResolvedValue(settings);
  vi.spyOn(client.api, "settings").mockResolvedValue(settings);
  const { useAuthStore } = await import("./stores/auth");
  useAuthStore.setState({ status: "ready", bootstrap: async () => {} });
  const { projectTab, saveTabs } = await import("./stores/projectTabs");
  saveTabs({ tabs: [projectTab(db.summaries[there!.id]!, studio), projectTab(db.summaries[here!.id]!)], places: new Map(), grid: false, visible: [] });
  const { useProjectStore } = await import("./stores/project");
  // What each project was read from.
  const reads: Array<[string, string]> = [];
  const load = vi.fn(async (id: string) => {
    reads.push([id, client.activeDevice]);
    const project = db.projects.find(p => p.id === id)!;
    useProjectStore.setState({ status: "ready", current: { id, project, timeline: null, media: [], changes: [], notes: [], renders: [], tasks: [], taskEvents: {} } });
  });
  useProjectStore.setState({ load });

  const { App } = await import("./App");
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const tabs = () => container.querySelectorAll<HTMLButtonElement>('.project-tabs [role="tab"]');
  const waitFor = (check: () => void) => vi.waitFor(async () => { await act(async () => {}); check(); }, 15_000);
  try {
    await act(async () => root.render(<App platform="macos" />));
    await waitFor(() => { expect(tabs()).toHaveLength(2); expect(reads).toEqual([[there!.id, studio]]); });
    for (const [tab, id, device] of [[1, here!.id, ""], [0, there!.id, studio], [1, here!.id, ""]] as const) {
      reads.length = 0;
      await act(async () => tabs()[tab]!.click());
      await waitFor(() => expect(window.location.pathname).toBe("/p/" + id));
      await waitFor(() => expect(reads.length).toBeGreaterThan(0));
      // Never the project they are leaving, asked of the computer they are going to.
      expect(reads.every(([read, from]) => read === id && from === device)).toBe(true);
      expect(client.activeDevice).toBe(device);
      expect(tabs()).toHaveLength(2);
    }
    expect(loadedAgain).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    container.remove();
    localStorage.clear();
    sessionStorage.clear();
    loadedAgain.mockRestore();
  }
}, 60_000);
