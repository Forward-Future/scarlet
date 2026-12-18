// @vitest-environment happy-dom
import * as imports from "../media/UploadDropzone";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { createMemoryRouter, MemoryRouter, Route, RouterProvider, Routes, useLoaderData, useLocation } from "react-router-dom";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { ScarletApiError, type LinkedDevicesView } from "@scarlet/shared";
import { api } from "../../lib/client";
import { rememberDevice } from "../../lib/deviceScope";
import { saveRemoteSnapshot } from "../../lib/remoteSnapshot";
import { useProjectStore } from "../../stores/project";
import { resetShortcutsStore, useShortcutsStore } from "../../stores/shortcuts";
import { useUiStore } from "../../stores/ui";
import { startup } from "./BootSplash";
import { ProjectLayout } from "./ProjectLayout";
import { LibraryOpen, openFromLibrary } from "./openFromLibrary";

vi.mock("../../lib/client", async (original) => {
  const client = await original<typeof import("../../lib/client")>();
  const { MockClient } = await import("../../lib/mock/MockClient");
  return { ...client, api: new MockClient(() => "test") };
});

/** What this computer's own engine says of its linked computers. Unset, this is a build that has none. */
const link = vi.hoisted(() => ({ view: undefined as LinkedDevicesView | undefined }));
vi.mock("../../lib/linkedDevices", async original => ({
  ...await original<typeof import("../../lib/linkedDevices")>(),
  get devicesAvailable() { return !!link.view; },
  deviceCall: async () => link.view,
  reconnectDevice: async () => link.view,
}));

const initial = useProjectStore.getState();
afterEach(() => {
  useProjectStore.setState(initial, true);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function Destination() {
  const { pathname, search } = useLocation();
  return <output>{pathname}{search}</output>;
}

it("restores a trashed project from a deep link and opens the original destination", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const { project } = await api.createProject({ name: "Portrait rough cut" });
  await api.deleteProject(project.id);
  const restore = vi.spyOn(api, "restoreProject").mockRejectedValueOnce(new Error("Engine disconnected"));
  const link = `/p/${project.id}/media?clip=one`;
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () => root.render(<MemoryRouter initialEntries={[link]}><Routes>
      <Route path="/p/:id" element={<ProjectLayout />}><Route path="media" element={<Destination />} /></Route>
    </Routes></MemoryRouter>));
    await act(async () => vi.waitFor(() => expect(useProjectStore.getState().trashedProject?.id).toBe(project.id)));
    expect(container.querySelector('.window-drag-strip[data-tauri-drag-region="deep"]')).not.toBeNull();
    expect(container.textContent).toContain("This project is in Trash");
    expect(container.textContent).toContain(project.name);
    const button = container.querySelector("button")!;
    expect(button.textContent).toBe("Restore project");
    await act(async () => button.click());
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Engine disconnected");
    await act(async () => button.click());
    expect(button.disabled).toBe(true);
    await act(async () => vi.waitFor(() => expect(useProjectStore.getState().current?.id).toBe(project.id)));
    expect(container.querySelector("output")?.textContent).toBe(link);
    expect(restore).toHaveBeenLastCalledWith(project.id);
    expect((await api.trash()).projects.some(p => p.id === project.id)).toBe(false);
  } finally {
    await act(() => root.unmount());
  }
});

it("lists a project restored from its own page at once, though the library was being read just then", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const { project } = await api.createProject({ name: "Portrait rough cut" });
  await api.deleteProject(project.id);
  const before = await api.projects();
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () => root.render(<MemoryRouter initialEntries={[`/p/${project.id}`]}><Routes>
      <Route path="/p/:id" element={<ProjectLayout />} />
    </Routes></MemoryRouter>));
    await act(async () => vi.waitFor(() => expect(container.querySelector("button")?.textContent).toBe("Restore project")));
    // Asked for before the project is taken back, and answered after.
    let answer!: (library: typeof before) => void;
    vi.spyOn(api, "projects").mockReturnValueOnce(new Promise(resolve => { answer = resolve; }));
    void useProjectStore.getState().loadList();
    await act(async () => container.querySelector("button")!.click());
    await act(async () => vi.waitFor(() => expect(useProjectStore.getState().current?.id).toBe(project.id)));
    await act(async () => answer(before));
    await act(async () => vi.waitFor(() => expect(useProjectStore.getState().list.map(p => p.name)).toContain("Portrait rough cut")));
  } finally {
    await act(() => root.unmount());
  }
});

it("keeps a missing project distinct from other projects in Trash", async () => {
  const { project } = await api.createProject({ name: "Different project" });
  await api.deleteProject(project.id);
  await initial.load("prj_missing");
  expect(useProjectStore.getState()).toMatchObject({ status: "error", trashedProject: null, current: null });
});

it("carries on with imports kept for the project when it opens, and again each time it is read after the engine came back", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const { project } = await api.createProject({ name: "Interview" });
  const resume = vi.spyOn(imports, "resumeImports").mockResolvedValue(undefined);
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () => root.render(<MemoryRouter initialEntries={[`/p/${project.id}`]}><Routes>
      <Route path="/p/:id" element={<ProjectLayout />} />
    </Routes></MemoryRouter>));
    await act(async () => vi.waitFor(() => expect(useProjectStore.getState().current?.id).toBe(project.id)));
    expect(resume).toHaveBeenCalledWith(project.id, expect.any(Array));
    // The engine restarts under the open project. The window stays up, and reads the project again once it is back:
    // files that were importing when the engine went are waiting, saved, for exactly this.
    resume.mockClear();
    await act(async () => { await useProjectStore.getState().load(project.id); });
    expect(resume).toHaveBeenCalledWith(project.id, useProjectStore.getState().current!.media);
  } finally {
    await act(() => root.unmount());
  }
});

it("waits for the edit history only for a note's link", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const { project } = await api.createProject({ name: "History wait" });
  const started = startup.done;
  startup.done = true;
  onTestFinished(() => { startup.done = started; });
  const show = async (link: string) => {
    useProjectStore.setState({
      load: vi.fn(async () => {}), status: "ready", trashedProject: null,
      current: { id: project.id, project, timeline: null, media: [], changes: [], notes: [], renders: [], tasks: [], taskEvents: {}, reviewStatus: "loading" },
    });
    const container = document.createElement("div");
    const root = createRoot(container);
    await act(async () => root.render(<MemoryRouter initialEntries={[link]}><Routes>
      <Route path="/p/:id" element={<ProjectLayout />}><Route index element={<Destination />} /></Route>
    </Routes></MemoryRouter>));
    const text = container.textContent;
    await act(async () => root.unmount());
    return text;
  };
  expect(await show(`/p/${project.id}?note=note_1`)).toContain("Loading edit history…");
  // Older links named a thread, item or history panel that nothing reads any more.
  expect(await show(`/p/${project.id}?panel=history`)).toBe(`/p/${project.id}?panel=history`);
  expect(await show(`/p/${project.id}?thread=chg_1`)).toBe(`/p/${project.id}?thread=chg_1`);
  expect(await show(`/p/${project.id}`)).toBe(`/p/${project.id}`);
});

it("ends hold-to-talk on a custom ⌘ shortcut when ⌘ is let go, and when the window loses focus", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const { project } = await api.createProject({ name: "Hold to talk" });
  useShortcutsStore.getState().setBinding("voiceHold", "Mod+J");
  onTestFinished(() => resetShortcutsStore());
  const container = document.createElement("div");
  const root = createRoot(container);
  const hold = () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "j", code: "KeyJ", metaKey: true, bubbles: true, cancelable: true }));
  try {
    await act(async () => root.render(<MemoryRouter initialEntries={[`/p/${project.id}`]}><Routes>
      <Route path="/p/:id" element={<ProjectLayout />} />
    </Routes></MemoryRouter>));
    await act(async () => vi.waitFor(() => expect(useProjectStore.getState().current?.id).toBe(project.id)));

    hold();
    expect(useUiStore.getState().voiceHold).toBe(true);
    // macOS sends no keyup for J while ⌘ is down. Letting go of ⌘ is the only release Scarlet hears.
    window.dispatchEvent(new KeyboardEvent("keyup", { key: "Meta", code: "MetaLeft", bubbles: true }));
    expect(useUiStore.getState().voiceHold).toBe(false);

    hold();
    expect(useUiStore.getState().voiceHold).toBe(true);
    window.dispatchEvent(new Event("blur"));
    expect(useUiStore.getState().voiceHold).toBe(false);
  } finally {
    await act(() => root.unmount());
  }
});

it("shows the remembered state greyed out with Reconnecting and Go to Projects while opening a remote project, and handles genuine remote 404s", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  const deviceId = "11111111-1111-4111-8111-111111111111";
  const projectId = "prj_remote_1";
  rememberDevice({ id: deviceId, name: "Mac Studio" });
  saveRemoteSnapshot({
    version: 1,
    savedAt: Date.now(),
    deviceId,
    deviceName: "Mac Studio",
    projectId,
    projectName: "Remote Documentary",
    aspect: "16:9",
    width: 1920,
    height: 1080,
    duration: 30,
    playhead: 8,
    hasMedia: true,
    full: true,
    needsCount: 1,
    needsRows: [{ key: "r1", time: "0:08", label: "Intro trim", needs: true }],
    workingCount: 0,
    doneCount: 1,
    clips: [{ start: 0, end: 30 }],
    marks: [{ time: 8, need: true }],
  });

  // 1. Slow/offline remote computer keeps the remembered state greyed out with Reconnecting and Go to Projects.
  const offlineErr = new ScarletApiError(503, "device_offline", "Mac Studio is offline.");
  const loadMock = vi.fn(async () => {
    useProjectStore.setState({ status: "error", error: offlineErr.message, errorStatus: 503, errorCode: "device_offline", current: null, trashedProject: null });
  });
  useProjectStore.setState({ load: loadMock, status: "loading", error: null, errorStatus: null, errorCode: null, current: null, trashedProject: null });
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () => root.render(
      <MemoryRouter initialEntries={[`/p/${projectId}?device=${deviceId}`]}>
        <Routes>
          <Route path="/" element={<p>Projects home</p>} />
          <Route path="/p/:id" element={<ProjectLayout />}>
            <Route index element={<Destination />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    ));
    expect(container.querySelector(".remote-reconnect-backdrop")?.textContent).toContain("Remote Documentary");
    expect(container.querySelector(".remote-reconnect-backdrop")?.textContent).toContain("Intro trim");
    expect(container.querySelector(".remote-reconnect-title")?.textContent).toBe("Reconnecting to Mac Studio…");
    expect(container.querySelector(".remote-reconnect-card")?.textContent).toContain("Remote Documentary");
    expect(container.querySelector(".remote-reconnect-card")?.textContent).toContain("Mac Studio appears offline");
    expect(container.querySelector('a[href="/"]')?.textContent).toBe("Go to Projects");

    // 2. A genuine 404 from a reachable remote computer shows the not-found error instead of reconnecting forever.
    await act(async () => {
      useProjectStore.setState({ status: "error", error: "Project not found.", errorStatus: 404, errorCode: "not_found", current: null, trashedProject: null });
    });
    expect(container.querySelector(".remote-reconnect-card")).toBeNull();
    expect(container.textContent).toContain("Couldn’t open the project");
    expect(container.textContent).toContain("Project not found.");
  } finally {
    await act(() => root.unmount());
    localStorage.clear();
  }
});

it("says a linked computer that turns this one away is no longer linked, and why one that answers can't open the project", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  const { project } = await api.createProject({ name: "Interview" });
  const deviceId = "11111111-1111-4111-8111-111111111111";
  link.view = {
    state: "on", device: { id: "22222222-2222-4222-8222-222222222222", name: "MacBook Pro" },
    peers: [{ id: deviceId, name: "Mac Studio", online: true, status: "online" }],
  };
  rememberDevice({ id: deviceId, name: "Mac Studio" });
  vi.useFakeTimers();
  onTestFinished(() => { vi.useRealTimers(); link.view = undefined; localStorage.clear(); });
  const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const address = `/p/${project.id}?device=${deviceId}`;
  const container = document.createElement("div");
  const show = async () => {
    useProjectStore.setState(initial, true);
    const root = createRoot(container);
    await act(async () => root.render(<MemoryRouter initialEntries={[address]}><Routes>
      <Route path="/p/:id" element={<ProjectLayout />}><Route index element={<Destination />} /></Route>
    </Routes></MemoryRouter>));
    return root;
  };

  // The Mac Studio removed this computer while it was asleep: it is there, and turns this one away.
  let read = vi.spyOn(api, "workspace").mockRejectedValue(new ScarletApiError(403, "forbidden", "forbidden"));
  let root = await show();
  // It also does for a moment while its own link starts, so the first refusal isn't its last word.
  await wait(1000);
  expect(container.textContent).not.toContain("no longer linked");
  await wait(5000);
  expect(container.querySelector(".remote-reconnect-title")?.textContent).toBe("Mac Studio is no longer linked");
  expect(container.querySelector(".remote-reconnect-card")?.textContent).toContain("Link Mac Studio again in Settings to open its projects.");
  // Linked again, the project opens by itself.
  read.mockRestore();
  await wait(10_000);
  expect(container.querySelector("output")?.textContent).toBe(address);
  await act(async () => root.unmount());

  // One that says outright that it removed this computer isn't listed any more by then.
  read = vi.spyOn(api, "workspace").mockRejectedValue(new ScarletApiError(410, "unlinked", "MacBook Pro was removed on Mac Studio."));
  const { view } = link;
  link.view = { ...view!, peers: [] };
  root = await show();
  await wait(1000);
  expect(container.querySelector(".remote-reconnect-title")?.textContent).toBe("Mac Studio is no longer linked");
  link.view = view;
  read.mockRestore();
  await act(async () => root.unmount());

  // A fault on a computer that is there reads as it does for a project on this one.
  read = vi.spyOn(api, "workspace").mockRejectedValue(new ScarletApiError(500, "internal_error", "database disk image is malformed"));
  root = await show();
  await wait(30_000);
  expect(container.querySelector(".remote-reconnect-card")).toBeNull();
  expect(container.textContent).toContain("Couldn’t open the project");
  expect(container.textContent).toContain("database disk image is malformed");
  expect(read).toHaveBeenCalledTimes(1);
  await act(async () => root.unmount());
});

it("keeps Projects visible until the snapshot is ready and opens once without waiting for history", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const started = startup.done;
  startup.done = true;
  const { project } = await api.createProject({ name: "Second project" });
  let ready!: () => void;
  const snapshot = vi.spyOn(api, "workspace").mockImplementation(() => new Promise(resolve => {
    ready = () => resolve({ project, timeline: null });
  }));
  let history!: () => void;
  vi.spyOn(api, "changes").mockImplementation(() => new Promise(resolve => { history = () => resolve({ changes: [] }); }));
  function RouteWithLayout() {
    return <LibraryOpen.Provider value={useLoaderData<typeof openFromLibrary>()}><ProjectLayout /></LibraryOpen.Provider>;
  }
  const router = createMemoryRouter([
    { path: "/", element: <span>Projects</span> },
    { path: "/p/:id", loader: openFromLibrary, element: <RouteWithLayout />, children: [{ index: true, element: <Destination /> }] },
  ]);
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () => root.render(<RouterProvider router={router} />));
    const address = "/p/" + project.id;
    await act(async () => { void router.navigate(address); });
    expect(container.textContent).toBe("Projects");
    expect(snapshot).toHaveBeenCalledTimes(1);
    await act(async () => ready());
    expect(container.querySelector("output")?.textContent).toBe(address);
    expect(snapshot).toHaveBeenCalledTimes(1);
    await act(async () => history());
  } finally {
    startup.done = started;
    await act(async () => root.unmount());
    router.dispose();
  }
});

it("ignores a late library read after a second project is picked", async () => {
  const started = startup.done;
  startup.done = true;
  onTestFinished(() => { startup.done = started; });
  const { project: first } = await api.createProject({ name: "First" });
  const { project: second } = await api.createProject({ name: "Second" });
  let respond!: () => void;
  vi.spyOn(api, "workspace").mockImplementationOnce(() => new Promise(resolve => {
    respond = () => resolve({ project: first, timeline: null });
  })).mockResolvedValueOnce({ project: second, timeline: null });
  const router = createMemoryRouter([
    { path: "/", element: null },
    { path: "/p/:id", loader: openFromLibrary, element: null },
  ]);
  try {
    const abandoned = router.navigate("/p/" + first.id);
    await vi.waitFor(() => expect(respond).toBeDefined());
    await router.navigate("/p/" + second.id);
    respond();
    await abandoned;
    expect(useProjectStore.getState().current?.id).toBe(second.id);
    expect(router.state.location.pathname).toBe("/p/" + second.id);
  } finally {
    router.dispose();
  }
});
