// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { EngineStatus } from "../../lib/desktop";

vi.mock("../../lib/realtime", async importOriginal => ({ ...(await importOriginal<object>()), startRealtime: () => () => {}, reconnectRealtime: () => {} }));
vi.mock("../../lib/dropTargets", async importOriginal => ({ ...(await importOriginal<object>()), listenForFileDrops: () => () => {} }));
// A page whose code never arrives holds the router on what it shows while that code loads.
vi.mock("../../pages/SettingsPage", () => new Promise(() => {}));

let host: HTMLElement;
let root: Root | undefined;
// Each launch starts from nothing: the window, its stores and what it remembers of having started.
beforeEach(() => {
  vi.resetModules();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  window.history.replaceState(null, "", "/");
  document.body.innerHTML = '<div id="root"></div>';
  host = document.getElementById("root")!;
});
afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  document.body.innerHTML = "";
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** The startup screen's line, when the startup screen is all the window shows. */
const startupLine = () => {
  const screens = host.querySelectorAll('main[aria-busy="true"]');
  // Nothing else in the window says anything: no page, and no wait of a page's own.
  return screens.length === 1 && host.textContent === screens[0]!.textContent ? screens[0]!.querySelector('[role="status"]')?.textContent : undefined;
};
/** The engine as the window finds it: still starting, or up. Its project list answers when the test says. */
async function engine(status: "loading" | "ready") {
  const { desktop } = await import("../../lib/desktop");
  vi.spyOn(desktop, "onEngineStatus").mockResolvedValue(() => {});
  vi.spyOn(desktop, "log").mockResolvedValue(undefined);
  const { buildDb } = await import("../../lib/mock/fixtures");
  const { api } = await import("../../lib/client");
  let answer!: () => void;
  const projects = vi.spyOn(api, "projects").mockReturnValue(new Promise(resolve => { answer = () => resolve({ projects: [] }); }));
  vi.spyOn(api, "settings").mockResolvedValue({ settings: buildDb().settings });
  const { useHostsStore } = await import("../../stores/hosts");
  useHostsStore.setState({ load: async () => {} });
  const { useAuthStore } = await import("../../stores/auth");
  useAuthStore.setState({ status, bootstrap: async () => {} });
  return { projects, answer: () => act(async () => answer()), becomes: (next: typeof status) => act(async () => useAuthStore.setState({ status: next })) };
}
async function shell(path: string) {
  const { AppShell } = await import("./AppShell");
  const { ProjectLayout } = await import("./ProjectLayout");
  const router = createMemoryRouter([{ element: <AppShell />, children: [
    { path: "/", element: <p>Project library</p> },
    { path: "/p/:id", element: <ProjectLayout />, children: [{ index: true, element: <p>Project</p> }] },
    { path: "*", element: <p>Another page</p> },
  ] }], { initialEntries: [path] });
  root = createRoot(host);
  await act(async () => root!.render(<RouterProvider router={router} />));
  return router;
}
/** The project Scarlet reopens, read when the test says: its store's state is set by hand. */
async function reopened() {
  const { useProjectStore } = await import("../../stores/project");
  const { buildDb, PRJ } = await import("../../lib/mock/fixtures");
  const db = buildDb();
  const project = db.projects.find(p => p.id === PRJ)!;
  const load = vi.fn(async () => {});
  useProjectStore.setState({ load });
  const becomes = (state: Partial<ReturnType<typeof useProjectStore.getState>>) => act(async () => useProjectStore.setState(state));
  const data = { id: PRJ, project, timeline: db.timelines[project.head!]!, media: project.media, changes: [], notes: [], renders: [], tasks: [], taskEvents: {} };
  return { id: PRJ, load, opening: () => becomes({ status: "loading", error: null, current: null }), fails: () => becomes({ status: "error", error: "Project not found" }),
    // The project itself is read first, then the edits made in it.
    opens: (history: "loading" | "read" = "read") => becomes({ status: "ready", current: { ...data, reviewStatus: history === "loading" ? "loading" : undefined } }) };
}

it("loads prompt suggestions at startup and refreshes the choice on reconnect", async () => {
  await engine("ready");
  const { api } = await import("../../lib/client");
  const { useUiStore } = await import("../../stores/ui");
  const { buildDb } = await import("../../lib/mock/fixtures");
  const { settings } = buildDb();
  vi.mocked(api.settings).mockResolvedValue({ settings });
  await shell("/");
  expect(useUiStore.getState().promptSuggestions).toBe(true);
  vi.mocked(api.settings).mockResolvedValue({ settings: { ...settings, promptSuggestions: false } });
  await act(async () => { window.dispatchEvent(new Event("scarlet:reconnected")); });
  expect(useUiStore.getState().promptSuggestions).toBe(false);
});

it("ignores a stale reconnect response after prompt suggestions have been switched off", async () => {
  await engine("ready");
  const { api } = await import("../../lib/client");
  const { useUiStore, setPromptSuggestions } = await import("../../stores/ui");
  const { buildDb } = await import("../../lib/mock/fixtures");
  const settings = { ...buildDb().settings, promptSuggestions: true };
  vi.mocked(api.settings).mockResolvedValue({ settings });
  await shell("/");
  expect(useUiStore.getState().promptSuggestions).toBe(true);
  let finish!: () => void;
  vi.mocked(api.settings).mockReturnValueOnce(new Promise(resolve => { finish = () => resolve({ settings }); }));
  await act(async () => { window.dispatchEvent(new Event("scarlet:reconnected")); });
  await act(async () => { setPromptSuggestions(false); finish(); });
  expect(useUiStore.getState().promptSuggestions).toBe(false);
});

/** The startup screen's own line: the one thing Scarlet is doing. */
const starting = /^Opening Scarlet…$/;

it("plays the editing animation under one honest line read out, and carries it on when a later wait draws it again", async () => {
  vi.useFakeTimers();
  const { BootSplash } = await import("./BootSplash");
  root = createRoot(host);
  await act(async () => root!.render(<BootSplash />));
  expect(startupLine()).toBe("Opening Scarlet…");
  // The screen can move the window, which has no title bar of its own on the Mac.
  expect(host.querySelector('.boot-splash > [data-tauri-drag-region="deep"]')).not.toBeNull();
  // The line is the only thing read out: the wordmark and the timeline are decoration.
  const stage = host.querySelector(".boot-stage")!;
  expect([...stage.children].map(child => child.getAttribute("aria-hidden") ?? child.getAttribute("role"))).toEqual(["true", "true", "status"]);
  expect(host.querySelectorAll(".boot-clip.is-cut")).toHaveLength(2);
  // It says nothing Scarlet isn't doing: the line stays as it is however long the window takes.
  expect(vi.getTimerCount()).toBe(0);
  await act(async () => { vi.advanceTimersByTime(1800); });
  expect(startupLine()).toBe("Opening Scarlet…");
  // The next part of the window that waits draws the screen again: it picks up where it was, with no fade-in.
  await act(async () => root!.render(<p />));
  await act(async () => { vi.advanceTimersByTime(2000); });
  await act(async () => root!.render(<BootSplash />));
  const screen = host.querySelector<HTMLElement>(".boot-splash")!;
  expect(screen.classList.contains("is-continued")).toBe(true);
  expect(screen.style.getPropertyValue("--since")).toBe("-3.800s");
  expect(startupLine()).toBe("Opening Scarlet…");
  expect(host.querySelector(".boot-line-text.is-held")).not.toBeNull();
});

it("says a line it is given instead, and keeps it", async () => {
  vi.useFakeTimers();
  const { BootSplash } = await import("./BootSplash");
  root = createRoot(host);
  await act(async () => root!.render(<BootSplash line="Reconnecting to Scarlet…" />));
  expect(vi.getTimerCount()).toBe(0);
  await act(async () => { vi.advanceTimersByTime(60_000); });
  expect(startupLine()).toBe("Reconnecting to Scarlet…");
});

// The whole app's code is read fresh here (modules reset per test), which takes seconds on a busy machine.
it("is what the window shows while its first page's code loads", { timeout: 30_000 }, async () => {
  await engine("loading");
  window.history.replaceState(null, "", "/settings");
  const { App } = await import("../../App");
  root = createRoot(host);
  await act(async () => root!.render(<App platform="macos" />));
  expect(startupLine()).toMatch(starting);
});

it("stays as it is while the engine starts and the library's projects load, and names a later reconnect", async () => {
  const { projects, answer, becomes } = await engine("loading");
  await shell("/");
  expect(startupLine()).toMatch(starting);
  // The engine is up. The library isn't whole until its projects are here, so the screen stays.
  await becomes("ready");
  expect(projects).toHaveBeenCalledTimes(1);
  expect(startupLine()).toMatch(starting);
  await answer();
  expect(host.textContent).toBe("Project library");
  // An engine replaced later takes the window for a moment. Scarlet isn't starting then.
  await becomes("loading");
  expect(startupLine()).toBe("Reconnecting to Scarlet…");
  await becomes("ready");
  expect(host.textContent).toBe("Project library");
  // Away with nothing wrong to say, the window waits in the editor's words, with no "engine".
  const { useAuthStore } = await import("../../stores/auth");
  await act(async () => useAuthStore.setState({ status: "offline", error: "Error: Waiting for the local engine…", failed: false }));
  expect(host.querySelector("h1")?.textContent).toBe("Reconnecting to Scarlet…");
  expect(host.querySelector('main [role="status"]')?.textContent).toBe("Waiting for Scarlet to come back.");
  await becomes("ready");
  expect(host.textContent).toBe("Project library");
});

it("gives way at once to what went wrong when the engine can't start, and goes on when it comes up", async () => {
  const { answer, becomes } = await engine("loading");
  const { useAuthStore } = await import("../../stores/auth");
  await shell("/");
  // Away while it starts is a wait: the startup screen stays.
  await act(async () => useAuthStore.setState({ status: "offline", error: "Error: Waiting for the local engine…", failed: false }));
  expect(startupLine()).toMatch(starting);
  // The engine has given up. The window says why straight away, not after the slow-start wait.
  await act(async () => useAuthStore.setState({ status: "offline", error: "Error: scarlet-engine sidecar not found", failed: true }));
  expect(host.querySelector('main[aria-busy="true"]')).toBeNull();
  expect(host.querySelector("h1")?.textContent).toBe("Scarlet couldn’t start");
  expect(host.textContent).toContain("Error: scarlet-engine sidecar not found");
  expect([...host.querySelectorAll("button")].map(b => b.textContent)).toEqual(["Open logs", "Copy error details"]); // Report a problem shows only in the desktop shell (ReportProblem.test.tsx).
  // An engine started again later, by a rebuild or a fix, still brings the window up.
  await becomes("ready");
  await answer();
  expect(host.textContent).toBe("Project library");
});

it("says Scarlet lost its engine when it crashes, that it couldn't start when it keeps failing, and comes back when it is up", async () => {
  const { desktop } = await import("../../lib/desktop");
  const { ScarletClient } = await import("@scarlet/shared");
  const { buildDb } = await import("../../lib/mock/fixtures");
  const up = { state: "ready", url: "http://127.0.0.1:4100", token: "sct_engine", userId: "local", error: null, restarts: 0 } as unknown as EngineStatus;
  let now = up;
  let tell!: (status: EngineStatus) => void;
  vi.spyOn(desktop, "onEngineStatus").mockImplementation(async listener => { tell = listener; return () => {}; });
  vi.spyOn(desktop, "engineStatus").mockImplementation(async () => now);
  vi.spyOn(desktop, "log").mockResolvedValue(undefined);
  vi.spyOn(ScarletClient.prototype, "me").mockResolvedValue({ user: { id: "local", name: "You", createdAt: "2026-11-10" } } as never);
  vi.spyOn(ScarletClient.prototype, "projects").mockResolvedValue({ projects: [] });
  vi.spyOn(ScarletClient.prototype, "settings").mockResolvedValue({ settings: buildDb().settings });
  // Each time the window connects it picks up the exports left from before.
  const exports = vi.spyOn(ScarletClient.prototype, "exports").mockResolvedValue({ renders: [] });
  const { useHostsStore } = await import("../../stores/hosts");
  useHostsStore.setState({ load: async () => {} });
  const engine = (status: Partial<EngineStatus>) => act(async () => { now = { ...up, ...status }; tell(now); });
  await shell("/");
  await vi.waitFor(() => expect(host.textContent).toBe("Project library"));

  // The engine crashes. The window says Scarlet is reconnecting, and why, rather than failing each action without a word.
  await engine({ state: "starting", url: null, token: undefined, restarts: 1, error: "Scarlet stopped unexpectedly (exit code 1). Starting it again…" });
  await vi.waitFor(() => expect(host.querySelector("h1")?.textContent).toBe("Reconnecting to Scarlet…"));
  expect(host.textContent).toContain("Scarlet stopped unexpectedly (exit code 1). Starting it again…");
  expect(host.querySelector('main > [data-tauri-drag-region="deep"]')).not.toBeNull();
  expect([...host.querySelectorAll("button")].map(b => b.textContent)).toEqual(["Open logs", "Copy error details"]); // Report a problem shows only in the desktop shell (ReportProblem.test.tsx).
  // It fails to start again and again: Scarlet couldn't start, and why.
  await engine({ state: "error", url: null, token: undefined, restarts: 4, error: "engine exited before reporting ready (see log for its output)" });
  await vi.waitFor(() => expect(host.querySelector("h1")?.textContent).toBe("Scarlet couldn’t start"));
  expect(host.textContent).toContain("engine exited before reporting ready (see log for its output)");
  // A start gets through, and the window is back where it was.
  await engine({ restarts: 4 });
  await vi.waitFor(() => expect(host.textContent).toBe("Project library"));

  // A restart Scarlet asked for, to load a dev rebuild, is over in a moment: the window carries on through it.
  await engine({ state: "starting", url: null, token: undefined });
  expect(host.textContent).toBe("Project library");
  await vi.waitFor(() => expect(exports).toHaveBeenCalledTimes(2));
});

it("leaves for a page other than the library as soon as the engine is up, and asks for the projects for the way back", async () => {
  const { projects, becomes } = await engine("loading");
  await shell("/settings");
  expect(startupLine()).toMatch(starting);
  await becomes("ready");
  expect(host.textContent).toBe("Another page");
  expect(projects).toHaveBeenCalledTimes(1);
});

it("stays as it is while the project Scarlet reopens is opening, and leaves a project opened later to its own line", async () => {
  const { becomes } = await engine("loading");
  const project = await reopened();
  // Restart to update brings Scarlet back where it was. A note link needs the project's edits too.
  const router = await shell(`/p/${project.id}?note=note_1`);
  expect(startupLine()).toMatch(starting);
  // The engine is up and the project is being read. That wait is the startup screen's too, with no spinner after it.
  await becomes("ready");
  expect(project.load).toHaveBeenCalledWith(project.id);
  await project.opening();
  expect(startupLine()).toMatch(starting);
  await project.opens("loading");
  expect(startupLine()).toMatch(starting);
  await project.opens();
  expect(host.textContent).toBe("Project");
  // The window has started. The library shows though its list hasn't answered, and a project opened from it says
  // what it waits for.
  await act(async () => { await router.navigate("/"); });
  expect(host.querySelector("[inert]")?.textContent).toBe("Project");
  expect([...host.querySelectorAll("p")].filter(p => !p.closest("[inert]")).map(p => p.textContent)).toEqual(["Project library"]);
  await project.opening();
  expect(host.querySelector("[inert]")).toBeNull();
  await act(async () => { await router.navigate(`/p/${project.id}`); });
  expect(host.querySelector('main[aria-busy="true"]')).toBeNull();
  expect(host.textContent).toContain("Opening project…");
});

it("gives way to the project's own word when the project Scarlet reopens can't open", async () => {
  await engine("ready");
  const project = await reopened();
  await shell(`/p/${project.id}`);
  expect(startupLine()).toMatch(starting);
  await project.fails();
  expect(host.querySelector('main[aria-busy="true"]')).toBeNull();
  expect(host.textContent).toContain("Couldn’t open the project");
  // Asked again, it waits under its own line: Scarlet isn't starting any more.
  await project.opening();
  expect(host.querySelector('main[aria-busy="true"]')).toBeNull();
  expect(host.textContent).toContain("Opening project…");
});

it("opens a project's page again where the editor was when the engine went away under the window", async () => {
  const { becomes } = await engine("ready");
  const project = await reopened();
  const router = await shell(`/p/${project.id}`);
  await project.opens();
  expect(host.textContent).toContain("Project");
  // The page is asked where the editor is before it is taken off screen, as it is before Settings opens.
  const page = (event: Event) => {
    const place = (event as CustomEvent<URL>).detail.searchParams;
    place.set("t", "754.2");
    place.set("open", "call:chg_pass:3");
  };
  window.addEventListener("scarlet:bookmark-project", page);
  window.history.replaceState(null, "", `/p/${project.id}`);
  try {
    await becomes("loading");
    expect(host.textContent).not.toContain("Project");
    expect(router.state.location.search).toBe("");
    // The engine is back: the page is shown at that place, and reads it as it does on the way back from Settings.
    await becomes("ready");
    expect(host.textContent).toContain("Project");
    expect(router.state.location.pathname + router.state.location.search).toBe(`/p/${project.id}?t=754.2&open=call%3Achg_pass%3A3`);
    // The place is used once. An outage on a page with no place in a project brings back that page as it is.
    await act(async () => { await router.navigate("/somewhere"); });
    window.history.replaceState(null, "", "/somewhere");
    await becomes("loading");
    await becomes("ready");
    expect(router.state.location.pathname + router.state.location.search).toBe("/somewhere");
  } finally {
    window.removeEventListener("scarlet:bookmark-project", page);
  }
});

it("shows the remote reconnecting screen with remembered state instead of generic Opening Scarlet on a linked project", async () => {
  localStorage.clear();
  const deviceId = "11111111-1111-4111-8111-111111111111";
  const { rememberDevice } = await import("../../lib/deviceScope");
  const { saveRemoteSnapshot } = await import("../../lib/remoteSnapshot");
  rememberDevice({ id: deviceId, name: "Mac Studio" });
  saveRemoteSnapshot({
    version: 1,
    savedAt: Date.now(),
    deviceId,
    deviceName: "Mac Studio",
    projectId: "prj_remote",
    projectName: "Studio Cut",
    aspect: "16:9",
    width: 1920,
    height: 1080,
    duration: 15,
    playhead: 3,
    hasMedia: true,
    full: true,
    needsCount: 0,
    needsRows: [],
    workingCount: 0,
    doneCount: 2,
    clips: [{ start: 0, end: 15 }],
    marks: [],
  });
  vi.useFakeTimers();
  const { becomes } = await engine("loading");
  await shell(`/p/prj_remote?device=${deviceId}`);
  expect(host.querySelector(".boot-splash")).toBeNull();
  // A project that opens in its own time lost nothing: its remembered state is all that shows.
  expect(host.querySelector(".remote-reconnect-card")).toBeNull();
  await act(async () => { vi.advanceTimersByTime(2500); });
  expect(host.querySelector(".remote-reconnect-title")?.textContent).toBe("Reconnecting to Mac Studio…");
  expect(host.querySelector(".remote-reconnect-backdrop")?.textContent).toContain("Studio Cut");
  expect(host.querySelector(".remote-reconnect-backdrop")?.textContent).toContain("That’s everything for now");
  expect(host.querySelector('a[href="/"]')?.textContent).toBe("Go to Projects");
  // The engine is up and the project is read next: it is the same wait, so the card doesn't go and come back.
  const { useProjectStore } = await import("../../stores/project");
  useProjectStore.setState({ load: async () => {}, status: "loading" });
  await becomes("ready");
  expect(host.querySelector(".remote-reconnect-title")?.textContent).toBe("Reconnecting to Mac Studio…");
  localStorage.clear();
});

it("keeps a project on another computer open and connected through Settings", async () => {
  const studio = "11111111-1111-4111-8111-111111111111";
  let following = 0;
  vi.stubGlobal("WebSocket", class { constructor() { following++; } close() { following--; } });
  vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
  const { buildDb, PRJ } = await import("../../lib/mock/fixtures");
  const address = `/p/${PRJ}?device=${studio}`;
  window.history.replaceState(null, "", address);
  const client = await import("../../lib/client");
  client.connectDesktopEngine("http://127.0.0.1:5999", "token");
  const remote = client.api;
  await engine("ready");
  const { useHostsStore } = await import("../../stores/hosts");
  const { hosts } = buildDb();
  useHostsStore.setState({ hosts, status: "ready" });
  const project = await reopened();
  const router = await shell(address);
  await project.opens();
  expect(host.textContent).toBe("Project");

  const { computerApi } = await import("../../lib/computerApi");
  const editor = host.querySelector("p")!;
  await act(async () => { await router.navigate("/settings"); });
  expect(editor.closest("[inert]")).toBeTruthy();
  expect([...host.querySelectorAll("p")].filter(p => !p.closest("[inert]")).map(p => p.textContent)).toEqual(["Another page"]);
  // Settings asks this computer, and hears from it. The project keeps the computer it is on.
  expect(computerApi()).toBe(client.localApi());
  expect(useHostsStore.getState().hosts).toEqual([]);
  expect(following).toBe(1);
  expect(client.api).toBe(remote);

  await act(async () => { await router.navigate(address); });
  expect(host.querySelector("p")).toBe(editor);
  expect(editor.closest("[inert]")).toBeNull();
  expect(project.load).toHaveBeenCalledTimes(1);
  expect(host.textContent).toBe("Project");
  expect(host.querySelector(".remote-reconnect")).toBeNull();
  expect(computerApi()).toBe(remote);
  // A local import can ask for permission while the project is on the other computer.
  expect(following).toBe(1);
  expect(useHostsStore.getState().hosts).toEqual(hosts);
  await act(async () => root!.unmount());
  root = undefined;
  expect(following).toBe(0);
});

it("keeps the interrupted export actionable outside the project until it resumes", async () => {
  await engine("ready");
  const { useExports } = await import("../../lib/exportJobs");
  const { rememberDevice } = await import("../../lib/deviceScope");
  const device = "11111111-1111-4111-8111-111111111111";
  rememberDevice({ id: device, name: "Mac Studio" });
  const cancel = vi.fn(), resume = vi.fn();
  const job = {
    file: { name: "Interview.mp4", format: "mp4" as const, video: { kind: "full" as const, quality: "delivery" as const } },
    context: "context", version: "v1", device, phase: "interrupted" as const, progress: 0.42, cancel, resume,
  };
  await shell("/settings");
  await act(async () => {
    useExports.setState({ jobs: { prj_remote: job } });
    await vi.dynamicImportSettled();
  });
  const strip = () => host.querySelector('aside[aria-label="Interrupted export"]');
  const action = (label: string) => [...strip()!.querySelectorAll("button")].find(b => b.textContent === label);
  expect(strip()?.querySelector('[role="alert"]')?.textContent).toContain("Mac Studio");
  expect(strip()?.textContent).toContain("Interview.mp4");
  await act(async () => action("Resume automatically")!.click());
  expect(resume).toHaveBeenCalledOnce();
  await act(async () => useExports.setState({ jobs: { prj_remote: { ...job, resume: undefined } } }));
  expect(strip()?.querySelector('[role="status"]')?.textContent).toContain("resume automatically when Mac Studio reconnects");
  expect(action("Resume automatically")).toBeUndefined();
  await act(async () => action("Cancel export")!.click());
  expect(cancel).toHaveBeenCalledOnce();
  await act(async () => useExports.setState({ jobs: {} }));
  expect(strip()).toBeNull();
  localStorage.clear();
});

it("keeps a failed recovery visible until dismissed, without repeating ordinary export errors", async () => {
  await engine("ready");
  const { useExports } = await import("../../lib/exportJobs");
  const failed = {
    phase: "failed" as const, context: "context", error: "The video format changed. Open Export to choose the new settings.",
    file: { name: "Interview.mp4", format: "mp4" as const, video: { kind: "full" as const, quality: "delivery" as const } },
  };
  await shell("/settings");
  await act(async () => {
    useExports.setState({ jobs: { prj_remote: { ...failed, recoveryFailed: true }, prj_other: failed } });
    await vi.dynamicImportSettled();
  });
  const notices = () => host.querySelectorAll(".export-interruption-strip");
  expect(notices()).toHaveLength(1);
  const alert = notices()[0]!.querySelector('[role="alert"]')!;
  expect(alert.textContent).toContain("Interview.mp4");
  expect(alert.querySelector("p[data-log-private]")?.textContent).toBe(failed.error);
  const dismiss = notices()[0]!.querySelector("button")!;
  expect(dismiss.textContent).toBe("Dismiss");
  await act(async () => dismiss.click());
  expect(notices()).toHaveLength(0);
  expect(useExports.getState().jobs.prj_remote).toMatchObject({ seen: true, error: failed.error });
  expect(useExports.getState().jobs.prj_other).toBe(failed);
});
