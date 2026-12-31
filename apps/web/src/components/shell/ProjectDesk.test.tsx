// @vitest-environment happy-dom
import { act, useContext, useLayoutEffect, type ComponentProps } from "react";
import { createPortal } from "react-dom";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ScarletApiError } from "@scarlet/shared";
import { flushSaves, trackSave } from "../../lib/pendingSaves";
import { api } from "../../lib/client";
import * as linkedDevices from "../../lib/linkedDevices";
import { dispatchWsEvent } from "../../lib/realtime";
import { PageCovered } from "../../lib/pageVisibility";
import { noteOpened } from "../../lib/switchComputer";
import { trashLibraryProjects } from "../../pages/projects/deviceProjects";
import { usePlayerStore } from "../../stores/player";
import { useProjectStore } from "../../stores/project";
import { closeTrashedTab, loadTabs, PROJECT_TRASHED, saveTabs, projectTab, tabKey } from "../../stores/projectTabs";
import { useUiStore } from "../../stores/ui";
import type { GridPreview } from "../player/GridPreview";
import { ProjectDesk } from "./ProjectDesk";
import { ProjectDeskContext } from "./ProjectDeskContext";
import { useTrashUndo } from "./TrashUndo";

const computer = vi.hoisted(() => ({ active: "" }));
vi.mock("../../lib/client", async original => {
  const client = await original<typeof import("../../lib/client")>();
  const { MockClient } = await import("../../lib/mock/MockClient");
  const api = new MockClient(() => "test");
  return { ...client, api, get activeDevice() { return computer.active; }, clientForDevice: () => api };
});

vi.mock("../player/GridPreview", () => ({
  GridPreview: (props: ComponentProps<typeof GridPreview>) => {
    return <div className="grid-preview-test" data-playing={props.playing} data-aspect={props.previewAspect}>
      <button onDoubleClick={props.onExpand} onClick={() => {
        if (props.onSwitchDevice) return props.onSwitchDevice(!props.playing);
        props.onSelect();
        props.onPlaying(!props.playing);
      }}>Pick {props.name}</button>
      <button onClick={() => props.onPlaying(false)}>End {props.name}</button>
      <button onClick={() => props.onTime(18)}>Scrub {props.name}</button>
    </div>;
  },
}));

const initial = useProjectStore.getState();
const initialUi = useUiStore.getState();
const initialPlayer = usePlayerStore.getState();
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

function Rail() {
  const current = useProjectStore(s => s.current!);
  const { search } = useLocation();
  const desk = useContext(ProjectDeskContext);
  const expand = desk?.expandGrid;
  useLayoutEffect(() => useUiStore.getState().openDraft(current.id), [current.id]);
  return <>
    {desk?.singleProjectMenu}
    {desk?.playerToolsHost && createPortal(<span data-tools>{current.id}</span>, desk.playerToolsHost)}
    <output>{current.project.name}{search}</output>
    <button onClick={() => desk?.reportStatus({ id: current.id, need: 12, working: true })}>Update review</button>
    {expand && <button onClick={expand}>Review</button>}
  </>;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useUiStore.getState().setAlphaFeatures({ projectTabs: true });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  useProjectStore.setState(initial, true);
  useUiStore.setState(initialUi, true);
  usePlayerStore.setState(initialPlayer, true);
  sessionStorage.clear();
  localStorage.clear();
  computer.active = "";
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function open(count = 1) {
  const { projects } = await api.projects();
  const list = projects.slice(0, 2).map((p, index) => ({ ...p, name: index ? "Second" : "First" }));
  // The catalog can include projects outside the current grid.
  for (let n = 3; n <= 5; n++) list.push({ ...list[0]!, id: "extra-" + n, name: "Extra " + n });
  const tabs = list.slice(0, count).map(p => projectTab(p));
  saveTabs({ tabs, places: new Map(), grid: false, visible: [] });
  useProjectStore.setState({ list, listStatus: "ready" });
  await renderDesk(tabs[0]!.id);
  return list;
}

function Library() {
  const { state } = useLocation();
  return <output data-new={state?.newProject} data-closed={state?.closeProject}>Library</output>;
}

async function renderDesk(id: string, covered = false) {
  await renderRoutes(id, covered);
  await waitForProject(id);
}
async function renderRoutes(id: string, covered = false) {
  await act(async () => root.render(<PageCovered.Provider value={covered}><MemoryRouter initialEntries={["/p/" + id]}><Routes>
    <Route path="/p/:id" element={<ProjectDesk />}><Route index element={<Rail />} /></Route>
    <Route index element={<Library />} />
  </Routes></MemoryRouter></PageCovered.Provider>));
}

async function waitForProject(id: string) {
  await act(async () => vi.waitFor(() => expect(useProjectStore.getState().current?.id).toBe(id)));
}
async function click(button: Element | null | undefined) {
  expect(button).toBeInstanceOf(HTMLButtonElement);
  await act(async () => (button as HTMLButtonElement).click());
}
function byText(label: string) {
  return Array.from(document.querySelectorAll("button")).find(b => b.textContent === label);
}
const tabs = () => container.querySelectorAll('[role="tab"]');
const monitors = () => container.querySelectorAll(".project-monitor");
const playback = () => Array.from(monitors(), monitor => monitor.querySelector<HTMLElement>(".grid-preview-test")?.dataset.playing);
const space = () => act(async () => {
  document.body.dispatchEvent(new KeyboardEvent("keydown", { key: " ", code: "Space", bubbles: true, cancelable: true }));
});
const addProject = () => container.querySelector('button[aria-label="Open project in a tab"], button[aria-label="Add project to grid"]');
function expectNoTabRow() {
  expect(container.querySelector('.project-tabs, [role="tablist"], [role="tab"]')).toBeNull();
  expect(addProject()).toBeTruthy();
}

it("keeps the recording editor mounted until dictation finishes", async () => {
  const [first, second] = await open(2);
  await act(async () => useUiStore.getState().setSpeaking(true));
  await click(tabs()[1]);
  await click(byText("Grid"));
  await click(container.querySelectorAll(".project-tab-close")[0]);
  expect(tabs()).toHaveLength(2);
  expect(useProjectStore.getState().current?.id).toBe(first!.id);
  expect(container.textContent).toContain("Finish or cancel dictation");
  await act(async () => useUiStore.getState().setSpeaking(false));
  expect(container.textContent).not.toContain("Finish or cancel dictation");
  await click(tabs()[1]);
  await waitForProject(second!.id);
});

it("keeps the active project tools in the tab row only while editing multiple projects", async () => {
  const [first, second] = await open(2);
  const tools = () => container.querySelector(".project-tabs [data-tools]")?.textContent;
  expect(tools()).toBe(first!.id);
  await click(tabs()[1]);
  await waitForProject(second!.id);
  expect(tools()).toBe(second!.id);
  await click(byText("Grid"));
  expect(tools()).toBeUndefined();
  await click(byText("Back to editor"));
  expect(tools()).toBe(second!.id);
  await click(container.querySelectorAll(".project-tab-close")[0]);
  expect(tools()).toBeUndefined();
  expect(addProject()).toBeTruthy();
});

it("opens a second tab, preserves drafts and clocks, closes its neighbor and returns to Projects after the last close", async () => {
  const [first, second] = await open();
  expectNoTabRow();
  expect(container.querySelector(".project-desk-editor")?.contains(addProject())).toBe(true);
  usePlayerStore.getState().setTime(9.5);
  useUiStore.setState({ agentDraft: "Shorten the intro" });
  await click(addProject());
  await click(byText("Second"));
  await waitForProject(second!.id);
  expect(tabs()).toHaveLength(2);
  expect(useUiStore.getState().agentDraft).toBe("");
  await click(tabs()[0]);
  await waitForProject(first!.id);
  expect(container.querySelector("output")?.textContent).toContain("?t=9.5");
  expect(useUiStore.getState().agentDraft).toBe("Shorten the intro");
  await click(container.querySelectorAll(".project-tab-close")[1]);
  expectNoTabRow();
  expect(useProjectStore.getState().current?.id).toBe(first!.id);
  await click(addProject());
  await click(byText("Close project"));
  expect(container.textContent).toBe("Library");
  expect(container.querySelector("output")?.dataset.closed).toBe("true");
  expect(loadTabs().tabs).toEqual([]);
});

it("requests the creation dialog without closing any tabs", async () => {
  await open();
  await click(addProject());
  await click(byText("New project"));
  expect(container.querySelector("output")?.dataset.new).toBe("true");
  expect(loadTabs().tabs).toHaveLength(1);
});

it("distinguishes a visit to Projects from closing the last project", async () => {
  await open();
  await click(addProject());
  await click(byText("Open existing project…"));
  expect(container.textContent).toBe("Library");
  expect(container.querySelector("output")?.dataset.closed).toBeUndefined();
  expect(loadTabs().tabs).toHaveLength(1);
});

it("never navigates to another tab when the covered project goes to Trash", async () => {
  const [first, second] = await open(2);
  await renderDesk(first!.id, true);
  const read = vi.spyOn(api, "workspace");
  await act(async () => closeTrashedTab(projectTab(first!).key));
  expect(read).not.toHaveBeenCalled();
  expect(useProjectStore.getState().current?.id).toBe(first!.id);
  expect(flushSaves(true)).toBe("ready");
  expect(loadTabs().tabs.map(t => t.id)).toEqual([second!.id]);
});

it("pauses a covered grid and ignores Space until returning to the same pictures", async () => {
  const [first] = await open(2);
  await click(byText("Grid"));
  await click(monitors()[0]?.querySelector(".grid-preview-test button:last-child"));
  await space();
  expect(playback()[0]).toBe("true");
  const monitor = monitors()[0];
  await renderDesk(first!.id, true);
  expect(playback()[0]).toBe("false");
  await space();
  expect(playback()[0]).toBe("false");
  expect(flushSaves(true)).toBe("ready");
  expect(loadTabs().places.get(projectTab(first!).key)?.time).toBe(18);
  await renderDesk(first!.id);
  expect(monitors()[0]).toBe(monitor);
  expect(playback()[0]).toBe("false");
  await space();
  expect(playback()[0]).toBe("true");
});

it("sizes each preview from its own project before loading the cut", async () => {
  const [first, second, third] = await open(3);
  await act(async () => useProjectStore.setState({ list: [first!, second!, { ...third!, duration: 0 }] }));
  await click(byText("Grid"));
  const aspects = Array.from(container.querySelectorAll<HTMLElement>(".grid-preview-test"), el => el.dataset.aspect);
  expect(aspects).toEqual([String(16 / 9), String(9 / 16), undefined]);
});

it("keeps at most four previews mounted as the rail changes and returns to the selected time", async () => {
  const [first, second] = await open(5);
  await click(byText("Grid"));
  expectNoTabRow();
  expect(monitors()).toHaveLength(4);
  expect(container.querySelector(".project-grid")?.previousElementSibling?.contains(addProject())).toBe(true);
  const original = monitors()[0];
  expect(byText("Play all")).toBeUndefined();
  await click(byText("Scrub Second"));
  expect(usePlayerStore.getState().time).toBe(0);
  await click(byText("Pick Second"));
  await waitForProject(second!.id);
  expect(usePlayerStore.getState().time).toBe(18);
  expect(monitors()[0]).toBe(original);
  expect(monitors()[1]?.getAttribute("data-selected")).toBe("true");
  await click(byText("Back to editor"));
  expect(tabs()).toHaveLength(5);
  expect(tabs()[1]?.getAttribute("aria-selected")).toBe("true");
  expect(monitors()).toHaveLength(0);
  expect(container.querySelector("output")?.textContent).toContain("?t=18");
  await click(byText("Back to grid"));
  expectNoTabRow();
  expect(container.querySelector('[data-playing="true"]')).toBeNull();
  await click(byText("Review"));
  expect(monitors()).toHaveLength(0);
  await click(container.querySelectorAll(".project-tab-close")[1]);
  expect(tabs()).toHaveLength(4);
  expect(loadTabs().tabs.some(t => t.id === second!.id)).toBe(false);
  expect(loadTabs().tabs[0]?.id).toBe(first!.id);
});

it.each(["picture", "tab", "expand"])("switches by %s without flashing the opening screen during the read", async via => {
  const [, second] = await open(2);
  if (via !== "tab") await click(byText("Grid"));
  const detail = await act(async () => api.workspace(second!.id));
  let finish!: (value: typeof detail) => void;
  const read = vi.spyOn(api, "workspace").mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const monitor = monitors()[1];
  const outgoing = container.querySelector("output")!;
  await click(via === "tab" ? tabs()[1] : via === "picture" ? byText("Pick Second") :
    monitor?.querySelector('[aria-label="Expand Second"]'));
  expect(read).toHaveBeenCalledWith(second!.id);
  expect(container.textContent).not.toContain("Opening project");
  expect(container.querySelector("output")).toBe(outgoing);
  expect(outgoing.closest("[inert]")).toBeTruthy();
  const shortcut = vi.fn();
  window.addEventListener("keydown", shortcut);
  try {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "k" }));
    expect(shortcut).not.toHaveBeenCalled();
  } finally { window.removeEventListener("keydown", shortcut); }
  if (via !== "tab") {
    expectNoTabRow();
    expect(monitors()[1]).toBe(monitor);
    const add = addProject()!;
    await act(async () => { add.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true })); });
    expect(add.getAttribute("aria-expanded")).toBe("true");
    await click(add);
  }
  await act(async () => finish(detail));
  await waitForProject(second!.id);
  if (via === "picture") {
    expectNoTabRow();
    expect(monitors()[1]?.getAttribute("data-selected")).toBe("true");
  } else {
    expect(tabs()[1]?.getAttribute("aria-selected")).toBe("true");
  }
  expect(monitors()).toHaveLength(via === "picture" ? 2 : 0);
  expect(container.querySelector("[inert]")).toBeNull();
});

it("keeps the grid usable when expanding a just-selected picture and changing your mind", async () => {
  const [, second] = await open(2);
  await click(byText("Grid"));
  const detail = await act(async () => api.workspace(second!.id));
  let finish!: (value: typeof detail) => void;
  vi.spyOn(api, "workspace").mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  await click(byText("Pick Second"));
  const tile = monitors()[1]!;
  expect(playback()).toEqual(["false", "true"]);
  await click(tile.querySelector('[aria-label="Expand Second"]'));
  expect(monitors()[1]).toBe(tile);
  expect(playback()).toEqual(["false", "true"]);
  await click(tile.querySelector(".project-monitor-name"));
  await act(async () => finish(detail));
  await waitForProject(second!.id);
  expect(monitors()[1]).toBe(tile);
  expect(playback()).toEqual(["false", "true"]);
  await space();
  expect(playback()).toEqual(["false", "false"]);
});

it("closes a deleted project when switching to its stale tab without showing an error", async () => {
  const [first] = await open(2);
  vi.spyOn(api, "workspace").mockRejectedValueOnce(new ScarletApiError(404, "not_found", "project not found"));
  vi.spyOn(api, "trash").mockResolvedValue({ projects: [] });
  await click(tabs()[1]);
  expect(container.textContent).not.toContain("project not found");
  expect(loadTabs().tabs.map(t => t.id)).toEqual([first!.id]);
  await waitForProject(first!.id);
  expectNoTabRow();
});

it("closes only the missing linked tab on a fresh launch, leaving the local copy open", async () => {
  const { projects: [first] } = await api.projects();
  computer.active = "11111111-2222-3333-4444-555555555555";
  const { settings } = await api.settings();
  vi.spyOn(api, "settings").mockResolvedValue({ settings: { ...settings, alphaFeatures: { ...settings.alphaFeatures, projectTabs: true } } });
  const local = projectTab(first!);
  const remote = projectTab(first!, computer.active);
  saveTabs({ tabs: [remote, local], places: new Map(), grid: false, visible: [] });
  const move = vi.spyOn(window.location, "replace").mockImplementation(() => {});
  vi.spyOn(api, "workspace").mockRejectedValue(new ScarletApiError(404, "not_found", "project not found"));
  vi.spyOn(api, "trash").mockResolvedValue({ projects: [] });
  await act(async () => root.render(<MemoryRouter initialEntries={["/p/" + first!.id]}><Routes>
    <Route path="/p/:id" element={<ProjectDesk />} />
  </Routes></MemoryRouter>));
  expect(container.textContent).not.toContain("Couldn’t open the project");
  expect(move).toHaveBeenCalledWith("/p/" + local.id);
  expect(loadTabs().tabs.map(t => t.key)).toEqual([local.key]);
});

it.each([true, false])("closes a saved tab in Trash but still offers Restore for a direct link (saved: %s)", async saved => {
  const { projects: [first] } = await api.projects();
  if (saved) saveTabs({ tabs: [projectTab(first!)], places: new Map(), grid: false, visible: [] });
  vi.spyOn(api, "workspace").mockRejectedValue(new ScarletApiError(404, "not_found", "project not found"));
  const now = new Date().toISOString();
  vi.spyOn(api, "trash").mockResolvedValue({ projects: [{ id: first!.id, name: first!.name, deletedAt: now, purgeAt: now }] });
  await act(async () => root.render(<MemoryRouter initialEntries={["/p/" + first!.id]}><Routes>
    <Route path="/p/:id" element={<ProjectDesk />} />
    <Route index element={<Library />} />
  </Routes></MemoryRouter>));
  if (saved) {
    expect(container.textContent).toBe("Library");
    expect(loadTabs().tabs).toEqual([]);
  } else expect(byText("Restore project")).toBeTruthy();
});

it("closes the tab after a successful move from Project settings", async () => {
  const [first, second] = await open(2);
  const remove = vi.spyOn(api, "deleteProject").mockRejectedValueOnce(new Error("Busy")).mockResolvedValue({});
  await act(async () => useUiStore.getState().setProjectSettingsOpen(true));
  await click(byText("Move to Trash"));
  const confirm = () => click(document.querySelector('dialog[open]:not(.studio-drawer) .btn-danger'));
  await confirm();
  expect(container.textContent).toContain("Busy");
  expect(loadTabs().tabs).toHaveLength(2);
  await confirm();
  expect(remove).toHaveBeenCalledWith(first!.id);
  expect(loadTabs().tabs.map(t => t.id)).toEqual([second!.id]);
  await waitForProject(second!.id);
  expectNoTabRow();
});

const STUDIO = "11111111-2222-3333-4444-555555555555";
/** Opens the first project with project tabs off, on this computer or on the Studio, whose projects the window has kept. */
async function openAlone(host: string) {
  const { settings } = await api.settings();
  vi.spyOn(api, "settings").mockResolvedValue({ settings: { ...settings, alphaFeatures: { ...settings.alphaFeatures, projectTabs: false } } });
  useUiStore.getState().setAlphaFeatures({ projectTabs: false });
  if (host === "linked") {
    computer.active = STUDIO;
    linkedDevices.clearDeviceCache();
    const { projects } = await api.projects();
    sessionStorage.setItem("scarlet.devices.cache.v1", JSON.stringify({ view: null, at: Date.now(),
      peers: [{ id: STUDIO, name: "Studio", online: true, projects: projects.slice(0, 2) }] }));
  }
  return open();
}
/** The Studio's projects as Projects would draw them before its engine answers. */
const kept = () => (JSON.parse(sessionStorage.getItem("scarlet.devices.cache.v1")!) as { peers: Array<{ projects: Array<{ id: string }> }> })
  .peers.flatMap(p => p.projects.map(project => project.id));

it("takes a linked project moved to Trash from its own settings out of the projects the window has kept", async () => {
  const [first, second] = await openAlone("linked");
  vi.spyOn(api, "deleteProject").mockResolvedValue({});
  expect(kept()).toEqual([first!.id, second!.id]);
  await act(async () => useUiStore.getState().setProjectSettingsOpen(true));
  await click(byText("Move to Trash"));
  await click(document.querySelector('dialog[open]:not(.studio-drawer) .btn-danger'));
  expect(container.textContent).toBe("Library");
  expect(kept()).toEqual([second!.id]);
});

it("tells which computer a project went to Trash on, though another computer's tab has taken over since", async () => {
  useTrashUndo.setState({ last: null });
  const [first, second] = await openAlone("linked");
  let reply!: () => void;
  vi.spyOn(api, "deleteProject").mockReturnValueOnce(new Promise(resolve => { reply = () => resolve({}); }));
  const gone = vi.fn();
  const heard = (event: Event) => gone((event as CustomEvent<string>).detail);
  window.addEventListener(PROJECT_TRASHED, heard);
  try {
    await act(async () => useUiStore.getState().setProjectSettingsOpen(true));
    await click(byText("Move to Trash"));
    await click(document.querySelector('dialog[open]:not(.studio-drawer) .btn-danger'));
    computer.active = "";
    await act(async () => reply());
    expect(gone.mock.calls).toEqual([[tabKey(first!.id, STUDIO)]]);
    expect(kept()).toEqual([second!.id]);
    // The window isn't loaded again on its way to this computer's Projects, so the note there needs it now.
    expect(useTrashUndo.getState().last?.projects).toMatchObject([{ id: first!.id, device: { id: STUDIO } }]);
  } finally { window.removeEventListener(PROJECT_TRASHED, heard); }
});

const deleted = (id: string, background: boolean) => act(async () => {
  const projectId = background ? null : id;
  dispatchWsEvent({ type: "activity.added", projectId, entry: {
    id: "act_1", type: "project.deleted", actor: { type: "scarlet", name: "Scarlet" }, projectId,
    data: background ? { projectId: id } : {}, summary: "Moved to Trash", createdAt: new Date().toISOString(),
  } });
});

it("takes a deletion from another window off the grid and returns to Projects after the last tab", async () => {
  const [first, second] = await open(2);
  await click(byText("Grid"));
  await deleted(second!.id, true);
  expect(monitors()).toHaveLength(1);
  expect(useProjectStore.getState().current?.id).toBe(first!.id);
  await deleted(first!.id, false);
  expect(container.textContent).toBe("Library");
  expect(loadTabs()).toMatchObject({ tabs: [], grid: false, visible: [] });
});

it.each(["local", "linked"])("returns to Projects when the %s project on screen is deleted elsewhere with project tabs off", async host => {
  const [first, second] = await openAlone(host);
  const editor = container.querySelector("output")!;
  await deleted(second!.id, true);
  // Behind Settings or Projects the shell lets the editor go, and the page in front stays.
  await renderDesk(first!.id, true);
  await deleted(first!.id, true);
  await renderDesk(first!.id);
  expect(container.querySelector("output")).toBe(editor);
  await deleted(first!.id, false);
  expect(container.textContent).toBe("Library");
  expect(container.querySelector("output")?.dataset.closed).toBe("true");
});

it.each(["local", "linked"])("still offers Undo when the news of a %s project's move to Trash comes before its reply", async host => {
  useTrashUndo.setState({ last: null });
  const [first, second] = await openAlone(host);
  let reply!: () => void;
  vi.spyOn(api, "deleteProject").mockReturnValueOnce(new Promise(resolve => { reply = () => resolve({}); }));
  await act(async () => useUiStore.getState().setProjectSettingsOpen(true));
  await click(byText("Move to Trash"));
  await click(document.querySelector('dialog[open]:not(.studio-drawer) .btn-danger'));
  try {
    await deleted(first!.id, false);
    expect(container.textContent).toBe("Library");
    // Leaving a linked project reloads the window, and the reply may never reach this one.
    if (host === "linked") {
      expect(JSON.parse(sessionStorage.getItem("scarlet.trashUndo")!)).toMatchObject({ id: first!.id, device: STUDIO });
      expect(kept()).toEqual([second!.id]);
    } else expect(useTrashUndo.getState().last?.projects.map(p => p.id)).toEqual([first!.id]);
  } finally {
    await act(async () => reply());
  }
  expect(container.textContent).toBe("Library");
});

it("keeps linked tabs when offline or absent from a stale catalog until the host confirms deletion", async () => {
  const { projects: [first] } = await api.projects();
  const device = "11111111-2222-3333-4444-555555555555";
  const local = projectTab(first!);
  const linked = projectTab(first!, device);
  saveTabs({ tabs: [local, linked], places: new Map(), grid: false, visible: [] });
  const catalog = vi.spyOn(linkedDevices, "useDeviceList");
  const online = (online: boolean) => catalog.mockReturnValue({
    peers: [{ id: device, name: "Studio", online, projects: [] }], view: null, refresh: vi.fn(), error: "",
  });
  const check = vi.spyOn(api, "projectHeader");
  online(false);
  await renderDesk(first!.id);
  expect(check).not.toHaveBeenCalled();
  expect(tabs()).toHaveLength(2);
  online(true);
  await renderDesk(first!.id);
  expect(check).toHaveBeenCalledWith(first!.id);
  expect(tabs()).toHaveLength(2);
  check.mockRejectedValue(new ScarletApiError(404, "not_found", "project not found"));
  online(true);
  await renderDesk(first!.id);
  expectNoTabRow();
  expect(loadTabs().tabs.map(tab => tab.key)).toEqual([local.key]);
});

it("leaves an unrelated missing version visible for retry", async () => {
  await open(2);
  vi.spyOn(api, "workspace").mockRejectedValueOnce(new ScarletApiError(404, "not_found", "version v1 not found"));
  vi.spyOn(api, "trash").mockResolvedValue({ projects: [] });
  await click(tabs()[1]);
  expect(container.textContent).toContain("version v1 not found");
  expect(loadTabs().tabs).toHaveLength(2);
});

it("ignores a slow tab after switching back and still surfaces a failed switch", async () => {
  const [first, second] = await open(2);
  const detail = await act(async () => api.workspace(second!.id));
  let finish!: (value: typeof detail) => void;
  const read = vi.spyOn(api, "workspace").mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  await click(tabs()[1]);
  await click(tabs()[0]);
  await act(async () => finish(detail));
  await act(async () => vi.waitFor(() => expect(useProjectStore.getState().status).toBe("ready")));
  expect(useProjectStore.getState().current?.id).toBe(first!.id);
  expect(container.querySelector("[inert]")).toBeNull();
  read.mockRejectedValueOnce(new Error("Project unavailable"));
  await click(tabs()[1]);
  expect(container.textContent).toContain("Project unavailable");
  expect(container.querySelector("output")).toBeNull();
  await click(byText("Retry"));
  await waitForProject(second!.id);
});

it.each(["button", "double-click"])("returns to the same grid after expanding a video by %s", async via => {
  const [, second] = await open(2);
  await click(byText("Grid"));
  await click(byText("Scrub Second"));
  if (via === "button") await click(monitors()[1]?.querySelector('[aria-label="Expand Second"]'));
  else await act(async () => { byText("Pick Second")!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })); });
  await waitForProject(second!.id);
  expect(monitors()).toHaveLength(0);
  expect(container.querySelector("output")?.textContent).toContain("?t=18");
  await click(byText("Back to grid"));
  expect(monitors()).toHaveLength(2);
  expect(monitors()[1]?.getAttribute("data-selected")).toBe("true");
});

it("keeps only one preview playing across clicks, Space and late stops from the previous video", async () => {
  const [first, second] = await open(2);
  await click(byText("Grid"));
  await space();
  expect(playback()).toEqual(["true", "false"]);
  expect(byText("Pause all")).toBeUndefined();
  await click(monitors()[1]?.querySelector(".project-monitor-name"));
  await waitForProject(second!.id);
  expect(playback()).toEqual(["true", "false"]);
  await space();
  expect(playback()).toEqual(["false", "true"]);
  await click(byText("End First"));
  expect(playback()).toEqual(["false", "true"]);
  await click(byText("Pick First"));
  expect(playback()).toEqual(["true", "false"]);
  await space();
  expect(playback()).toEqual(["false", "false"]);
  await click(byText("Back to editor"));
  await waitForProject(first!.id);
  await click(byText("Back to grid"));
  expect(playback()).toEqual(["false", "false"]);
});

it("closes the active project in grid without exiting or dropping the surviving monitor", async () => {
  const [, second] = await open(2);
  await click(byText("Grid"));
  const other = monitors()[1];
  await click(monitors()[0]?.querySelector('[aria-label^="Close "]'));
  await waitForProject(second!.id);
  expect(monitors()).toHaveLength(1);
  expect(monitors()[0]).toBe(other);
  expectNoTabRow();
  expect(loadTabs().tabs.map(t => t.id)).toEqual([second!.id]);
  await click(byText("Back to editor"));
  expectNoTabRow();
  expect(monitors()).toHaveLength(0);
  await click(addProject());
  await click(byText("Back to grid"));
  expectNoTabRow();
  expect(monitors()).toHaveLength(1);
});

it("can add another preview from a single project in Grid and expand back to both tabs", async () => {
  const [, second] = await open();
  await click(addProject());
  await click(byText("Grid"));
  expectNoTabRow();
  expect(monitors()).toHaveLength(1);
  await click(addProject());
  await click(byText("Second"));
  await waitForProject(second!.id);
  expectNoTabRow();
  expect(monitors()).toHaveLength(2);
  await click(monitors()[1]?.querySelector('[aria-label^="Expand "]'));
  expect(tabs()).toHaveLength(2);
  expect(tabs()[1]?.getAttribute("aria-selected")).toBe("true");
});

it("shows the live rail count in the active tab and monitor while another edit is running", async () => {
  await open(2);
  await click(byText("Grid"));
  await click(byText("Update review"));
  expectNoTabRow();
  expect(monitors()[0]?.querySelector("small")?.textContent).toBe("12 to review");
  expect(monitors()[1]?.querySelector("small")?.textContent).not.toBe("12 to review");
  await click(byText("Back to editor"));
  expect(tabs()[0]?.querySelector(".project-tab-review")?.textContent).toBe("12");
  expect(tabs()[0]?.querySelector('[data-state="working"]')).toBeTruthy();
});

it("closes a linked tab if a late Trash confirmation arrives after returning to the editor", async () => {
  const { projects } = await api.projects();
  const local = projects[0]!;
  const device = { id: "11111111-2222-3333-4444-555555555555", name: "Studio" };
  const openTabs = [projectTab(local), projectTab(local, device.id)];
  saveTabs({ tabs: openTabs, places: new Map(), grid: false, visible: [] });
  let finish!: () => void;
  const remove = vi.spyOn(api, "deleteProject").mockReturnValueOnce(new Promise(resolve => { finish = () => resolve({}); }));
  const target = { ...local, device };
  const move = trashLibraryProjects([target]);
  const repeat = await trashLibraryProjects([target]);
  expect(remove).toHaveBeenCalledOnce();
  expect(repeat.trashed).toEqual([]);
  useProjectStore.setState({ list: projects, listStatus: "ready" });
  await renderDesk(local.id);
  expect(tabs()).toHaveLength(2);
  await act(async () => { finish(); await move; });
  expectNoTabRow();
  expect(useProjectStore.getState().current?.id).toBe(local.id);
  expect(flushSaves(true)).toBe("ready");
  await act(async () => root.render(null));
  sessionStorage.clear();
  expect(loadTabs().tabs.map(t => t.key)).toEqual([openTabs[0]!.key]);
});

it("leaves the linked computer when opening a local copy of the same project", async () => {
  computer.active = "11111111-2222-3333-4444-555555555555";
  useUiStore.getState().setAlphaFeatures({ projectTabs: false });
  const { settings } = await api.settings();
  vi.spyOn(api, "settings").mockResolvedValue({ settings: { ...settings, alphaFeatures: { ...settings.alphaFeatures, projectTabs: true } } });
  const move = vi.spyOn(window.location, "replace").mockImplementation(() => {});
  const [first] = await open();
  expect(tabs()).toHaveLength(2);
  expect(tabs()[1]?.getAttribute("aria-selected")).toBe("true");
  await click(tabs()[0]);
  expect(move).toHaveBeenCalledWith("/p/" + first!.id);
  expect(loadTabs().tabs.map(t => t.device)).toEqual([undefined, computer.active]);
});

it("starts a clicked video just once when switching back from another computer", async () => {
  computer.active = "11111111-2222-3333-4444-555555555555";
  const { settings } = await api.settings();
  vi.spyOn(api, "settings").mockResolvedValue({ settings: { ...settings, alphaFeatures: { ...settings.alphaFeatures, projectTabs: true } } });
  const move = vi.spyOn(window.location, "replace").mockImplementation(() => {});
  const [first] = await open(2);
  await click(byText("Grid"));
  await click(monitors()[0]?.querySelector(".grid-preview-test button"));
  expect(move).toHaveBeenCalledWith("/p/" + first!.id);
  computer.active = "";
  const reopen = async () => {
    await act(async () => root.render(null));
    useUiStore.getState().setAlphaFeatures({ projectTabs: true });
    await renderDesk(first!.id);
  };
  await reopen();
  expect(monitors()[0]?.querySelector('[data-playing="true"]')).toBeTruthy();
  expect(playback()[1]).toBe("false");
  await reopen();
  expect(container.querySelector('[data-playing="true"]')).toBeNull();
});

it("leaves the normal editor and saved session alone when the alpha is off", async () => {
  useUiStore.getState().setAlphaFeatures({});
  const [first] = await open(2);
  expect(useProjectStore.getState().current?.id).toBe(first!.id);
  expect(container.querySelector("output")).toBeTruthy();
  expect(tabs()).toHaveLength(0);
  expect(container.querySelector(".project-desk-body")).toBeNull();
  expect(addProject()).toBeNull();
  expect(loadTabs().tabs.map(t => t.name)).toEqual(["First", "Second"]);
});

it.each(["local", "linked"])("keeps the %s editor mounted when Settings turns project tabs on and off", async host => {
  if (host === "linked") computer.active = "11111111-2222-3333-4444-555555555555";
  const { settings } = await api.settings();
  const local = vi.spyOn(api, "settings");
  const chooseTabs = (projectTabs: boolean) => {
    local.mockResolvedValue({ settings: { ...settings, alphaFeatures: { ...settings.alphaFeatures, projectTabs } } });
    useUiStore.getState().setAlphaFeatures({ projectTabs });
  };
  chooseTabs(false);
  const [first] = await open(2);
  const editor = container.querySelector("output")!;
  expect(editor).toBeTruthy();
  expect(addProject()).toBeNull();
  const read = vi.spyOn(api, "workspace");
  usePlayerStore.getState().setTime(8.75);
  for (const enabled of [true, false]) {
    await renderDesk(first!.id, true);
    await act(async () => chooseTabs(enabled));
    await renderDesk(first!.id);
    expect(tabs().length > 0).toBe(enabled);
    expect(container.querySelector("output")).toBe(editor);
    expect(usePlayerStore.getState().time).toBe(8.75);
    expect(read).not.toHaveBeenCalled();
  }
});

it("comes back to the frame in view when project tabs are turned on again after they were turned off from Grid", async () => {
  const [first] = await open(2);
  usePlayerStore.getState().setTime(1.5);
  await click(byText("Grid"));
  expect(monitors()).toHaveLength(2);
  const chooseInSettings = async (projectTabs: boolean) => {
    await renderDesk(first!.id, true);
    await act(async () => useUiStore.getState().setAlphaFeatures({ projectTabs }));
    await renderDesk(first!.id);
  };
  await chooseInSettings(false);
  usePlayerStore.getState().setTime(8.75);
  await chooseInSettings(true);
  expect(monitors()).toHaveLength(0);
  expect(tabs()).toHaveLength(2);
  expect(usePlayerStore.getState().time).toBe(8.75);
});

it("comes back to the Grid Scarlet closed in once the settings are read, when it started without them", async () => {
  const [first] = await open(2);
  await click(byText("Grid"));
  await act(async () => root.render(null));
  // The first read failed, so the project opens as it does with project tabs off.
  useUiStore.getState().setAlphaFeatures({});
  await renderDesk(first!.id);
  expect(monitors()).toHaveLength(0);
  await act(async () => useUiStore.getState().setAlphaFeatures({ projectTabs: true }));
  expect(monitors()).toHaveLength(2);
});

it("falls back to the normal editor if the linked project's local preference cannot be read", async () => {
  computer.active = "11111111-2222-3333-4444-555555555555";
  vi.spyOn(api, "settings").mockRejectedValue(new Error("Unavailable"));
  await open();
  expect(container.querySelector("output")).toBeTruthy();
  expect(tabs()).toHaveLength(0);
});

it("restores all grid clocks on a native quit without replaying any monitor", async () => {
  const [first, second] = await open(5);
  await click(byText("Grid"));
  await space();
  expect(playback()).toEqual(["true", "false", "false", "false"]);
  await click(byText("Scrub Second"));
  expect(flushSaves(true)).toBe("ready");
  await act(async () => root.render(null));
  sessionStorage.clear();
  expect(loadTabs().places.get(projectTab(second!).key)?.time).toBe(18);
  await renderDesk(first!.id);
  expect(loadTabs().tabs).toHaveLength(5);
  expectNoTabRow();
  expect(monitors()).toHaveLength(4);
  expect(playback()).toEqual(["false", "false", "false", "false"]);
});

it("shows a previously opened tab immediately while checking for changes", async () => {
  const [first, second] = await open(2);
  await click(tabs()[1]);
  await waitForProject(second!.id);
  const detail = await act(async () => api.workspace(first!.id));
  let finish!: (value: typeof detail) => void;
  vi.spyOn(api, "workspace").mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  await click(tabs()[0]);
  try {
    expect(container.querySelector("output")?.textContent).toContain(detail.project.name);
    expect(useProjectStore.getState().current?.id).toBe(first!.id);
    expect(container.querySelector("[inert]")).toBeNull();
  } finally {
    await act(async () => finish(detail));
  }
});

/** happy-dom lays nothing out, and an editor without a size has no still. */
function laidOut() {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const on = this.matches(".project-desk-editor");
    return { x: 0, y: 0, left: 0, top: 0, right: on ? 800 : 0, bottom: on ? 600 : 0, width: on ? 800 : 0, height: on ? 600 : 0, toJSON() {} };
  });
}
const still = () => container.querySelector(".project-tab-still")!;
// The next tab opens a frame after the click, so React has to get its turn between looks.
const eventually = (check: () => void) => vi.waitFor(async () => { await act(async () => {}); check(); }, 5000);
const opened = (id: string) => eventually(() => expect(useProjectStore.getState().current?.id).toBe(id));
const lifted = () => eventually(() => expect(still().childElementCount).toBe(0));

it("shows a tab as it was left in the frame it is picked, before its project is even asked for", async () => {
  const [first, second] = await open(2);
  laidOut();
  await click(tabs()[1]);
  await opened(second!.id);
  await lifted();

  // Not in `act`: what shows before anything has loaded.
  const seen: Array<[string | undefined, string | null | undefined, boolean]> = [];
  await act(async () => {
    (tabs()[0] as HTMLButtonElement).click();
    await Promise.resolve();
    seen.push([useProjectStore.getState().current?.id, still().querySelector("output")?.textContent, still().hasAttribute("data-loading")]);
  });
  const name = (await api.workspace(first!.id)).project.name;
  expect(seen).toEqual([[second!.id, name, false]]);
  expect(tabs()[0]?.getAttribute("aria-selected")).toBe("true");
  await opened(first!.id);
  await lifted();
  expect(container.querySelector("output")?.textContent).toContain(name);
});

it("shows a tab never opened here loading, in the frame it is picked, until it is ready", async () => {
  const [first, second] = await open(2);
  laidOut();
  const detail = await act(async () => api.workspace(second!.id));
  let finish!: (value: typeof detail) => void;
  vi.spyOn(api, "workspace").mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const loading = () => still().querySelector<HTMLElement>(".tab-loading");
  await act(async () => {
    (tabs()[1] as HTMLButtonElement).click();
    await Promise.resolve();
    // Nothing of the tab it was picked from is left on screen, in the video's own shape.
    expect(loading()?.style.getPropertyValue("--aspect")).toBe(String(second!.settings.width / second!.settings.height));
    expect(still().textContent!.trim()).toBe("");
  });
  await eventually(() => expect(api.workspace).toHaveBeenCalled());
  expect(tabs()[1]?.getAttribute("aria-selected")).toBe("true");
  expect(loading()).toBeTruthy();
  await act(async () => finish(detail));
  await opened(second!.id);
  await lifted();

  // Straight back again before the next tab has opened.
  await act(async () => { (tabs()[0] as HTMLButtonElement).click(); (tabs()[1] as HTMLButtonElement).click(); });
  await lifted();
  expect(tabs()[1]?.getAttribute("aria-selected")).toBe("true");
  expect(useProjectStore.getState().current?.id).toBe(second!.id);
  expect(first!.id).not.toBe(second!.id);
});

it("shows a second tab loading as its row arrives, but not the one left when the row goes, which is still there", async () => {
  const [first, second] = await open();
  laidOut();
  await click(addProject());
  const seen = await act(async () => {
    byText("Second")!.click();
    await Promise.resolve();
    return [!!still().querySelector(".tab-loading"), useProjectStore.getState().current?.id];
  });
  expect(seen).toEqual([true, first!.id]);
  await opened(second!.id);
  await lifted();
  expect(tabs()).toHaveLength(2);

  const covers: number[] = [];
  const watch = new MutationObserver(() => covers.push(still().childElementCount));
  watch.observe(still(), { childList: true });
  await closeTab(1);
  await opened(first!.id);
  watch.disconnect();
  expectNoTabRow();
  expect(covers).toEqual([]);
});

it("stops loading once a computer is slow to answer, so the way back to Projects is in reach", async () => {
  const { land } = await onTheWayToStudio({ pick: async () => { laidOut(); await click(tabs()[1]); } });
  vi.spyOn(api, "workspace").mockReturnValue(new Promise(() => {}));
  computer.active = "22222222-2222-3333-4444-555555555555";
  await land();
  expect(still().querySelector(".tab-loading")).toBeTruthy();
  // On a busy machine the project left is still held here, which waits as long again before the card.
  await vi.waitFor(async () => { await act(async () => {}); expect(still().childElementCount).toBe(0); }, 9000);
  expect(container.querySelector(".remote-reconnect-card a")?.textContent).toBe("Go to Projects");
}, 15_000);

it("says so when a computer is slow to answer for a second project of its own", async () => {
  const studio = "22222222-2222-3333-4444-555555555555";
  computer.active = studio;
  const { settings } = await api.settings();
  vi.spyOn(api, "settings").mockResolvedValue({ settings: { ...settings, alphaFeatures: { ...settings.alphaFeatures, projectTabs: true } } });
  const list = (await api.projects()).projects.slice(0, 2);
  saveTabs({ tabs: list.map(p => projectTab(p, studio)), places: new Map(), grid: false, visible: [] });
  useProjectStore.setState({ list, listStatus: "ready" });
  await renderRoutes(list[0]!.id);
  await opened(list[0]!.id);
  laidOut();
  vi.spyOn(api, "workspace").mockReturnValue(new Promise(() => {}));
  await click(tabs()[1]);
  await eventually(() => expect(still().querySelector(".tab-loading")).toBeTruthy());
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(container.querySelector(".remote-reconnect-card a")?.textContent).toBe("Go to Projects");
    expect(still().childElementCount).toBe(0);
  }, 9000);
}, 15_000);

it("is still loading, without the tab it was picked from, when the next one is picked and called off", async () => {
  const [, second] = await open(3);
  laidOut();
  const detail = await act(async () => api.workspace(second!.id));
  let finish!: (value: typeof detail) => void;
  const read = vi.spyOn(api, "workspace").mockReturnValue(new Promise(resolve => { finish = resolve; }));
  const loading = () => !!still().querySelector(".tab-loading");
  await click(tabs()[1]);
  await eventually(() => expect(read).toHaveBeenCalled());
  expect(loading()).toBe(true);
  await act(async () => { (tabs()[2] as HTMLButtonElement).click(); (tabs()[1] as HTMLButtonElement).click(); });
  expect(selected()).toBe(1);
  expect(loading()).toBe(true);
  await act(async () => finish(detail));
  await opened(second!.id);
  await lifted();
});

it("loads while the editor closes when the last tab beside it is on another computer", async () => {
  const { first, land } = await onTheWayToStudio();
  computer.active = "22222222-2222-3333-4444-555555555555";
  await land();
  await eventually(() => expect(editor()).toContain("device="));
  laidOut();
  let saved!: () => void;
  void trackSave(new Promise<void>(resolve => { saved = resolve; }));
  await closeTab(1);
  await eventually(() => expect(editor()).toBeUndefined());
  expect(still().querySelector(".tab-loading")).toBeTruthy();
  computer.active = "";
  await act(async () => saved());
  await opened(first.id);
  await lifted();
  expectNoTabRow();
});

it("closes the editor and lets its saves in before it opens a tab on another computer, without loading the window again", async () => {
  const studio = "22222222-2222-3333-4444-555555555555";
  const loadedAgain = vi.spyOn(window.location, "replace").mockImplementation(() => {});
  const { projects } = await api.projects();
  saveTabs({ tabs: [projectTab(projects[0]!), projectTab(projects[1]!, studio)], places: new Map(), grid: false, visible: [] });
  useProjectStore.setState({ list: projects.slice(0, 1), listStatus: "ready" });
  // The tests above opened this computer's copy.
  computer.active = studio;
  noteOpened(projects[1]!.id);
  computer.active = "";
  await renderDesk(projects[0]!.id);
  let saved!: () => void;
  void trackSave(new Promise<void>(resolve => { saved = resolve; }));
  await click(tabs()[1]);
  await eventually(() => expect(container.querySelector("output")).toBeNull());
  expect(useProjectStore.getState().current?.id).toBe(projects[0]!.id);
  computer.active = studio;
  await act(async () => saved());
  await opened(projects[1]!.id);
  await eventually(() => expect(container.querySelector("output")?.textContent).toContain("device=" + studio));
  expect(tabs()).toHaveLength(2);
  expect(tabs()[1]?.getAttribute("aria-selected")).toBe("true");
  expect(loadedAgain).not.toHaveBeenCalled();
});

/** A tab on another computer is picked, or `pick` does it, and the editor on screen is closed until its last save is in. */
async function onTheWayToStudio({ count = 2, grid = false, pick = () => click(tabs()[1]) } = {}) {
  const studio = "22222222-2222-3333-4444-555555555555";
  const list = (await api.projects()).projects.slice(0, 2);
  if (count === 3) {
    const { project } = await api.createProject({ name: "Third" });
    list.push((await api.projects()).projects.find(p => p.id === project.id)!);
  }
  saveTabs({ tabs: list.map((p, index) => projectTab(p, index === 1 ? studio : undefined)), places: new Map(), grid, visible: [] });
  useProjectStore.setState({ list: list.filter((_, index) => index !== 1), listStatus: "ready" });
  computer.active = studio;
  noteOpened(list[1]!.id);
  computer.active = "";
  // The transcript is open in the editor it leaves.
  const place = (event: Event) => (event as CustomEvent<URL>).detail.searchParams.set("transcript", "1");
  window.addEventListener("scarlet:bookmark-project", place);
  await renderDesk(list[0]!.id);
  let saved!: () => void;
  void trackSave(new Promise<void>(resolve => { saved = resolve; }));
  await pick();
  await eventually(() => expect(editor()).toBeUndefined());
  window.removeEventListener("scarlet:bookmark-project", place);
  return {
    first: list[0]!, second: list[1]!, third: list[2],
    land: () => act(async () => {
      saved();
      await new Promise(resolve => setTimeout(resolve, 50));
    }),
  };
}
const editor = () => container.querySelector("output")?.textContent;
const closeTab = (index: number) => click(container.querySelectorAll(".project-tab-close")[index]);
const selected = () => Array.from(tabs()).findIndex(tab => tab.getAttribute("aria-selected") === "true");

it("comes back to the tab it was on as it was left when the one picked is closed, or it is picked again, before that opens", async () => {
  const { first, third, land } = await onTheWayToStudio({ count: 3 });
  await click(tabs()[0]);
  await eventually(() => expect(editor()).toContain(first.name));
  expect(editor()).toContain("transcript=1");
  await click(tabs()[1]);
  await eventually(() => expect(editor()).toBeUndefined());
  await closeTab(1);
  await land();
  await eventually(() => expect(editor()).toContain(first.name));
  expect(tabs()).toHaveLength(2);
  expect(selected()).toBe(0);
  expect(loadTabs().tabs.map(t => t.id)).toEqual([first.id, third!.id]);
});

it("doesn't open the tab picked once the editor has gone to Projects", async () => {
  const { land } = await onTheWayToStudio();
  await click(addProject());
  await click(byText("Open existing project…"));
  await land();
  expect(editor()).toBe("Library");
});

it("doesn't open the tab picked over a page that covers the editor, and is as it was left after that", async () => {
  const { first, land } = await onTheWayToStudio();
  await renderDesk(first.id, true);
  await land();
  expect(useProjectStore.getState().current?.id).toBe(first.id);
  await renderDesk(first.id);
  await eventually(() => expect(editor()).toContain(first.name));
  expect(editor()).toContain("transcript=1");
  expect(selected()).toBe(0);
});

it("shows the grid, with its chat, when that is picked before the tab opens", async () => {
  const { first, land } = await onTheWayToStudio();
  await click(byText("Grid"));
  await land();
  expect(monitors()).toHaveLength(2);
  await eventually(() => expect(editor()).toContain(first.name));
  expect(container.querySelector(".project-tab-still")?.childElementCount).toBe(0);
});

it("stays in the grid when the tile it was expanding is closed before that opens", async () => {
  const { first, land } = await onTheWayToStudio({ count: 3, grid: true, pick: () => click(monitors()[1]!.querySelector('button[aria-label^="Expand"]')) });
  await click(monitors()[1]!.querySelector('button[aria-label^="Close"]'));
  await land();
  await eventually(() => expect(editor()).toContain(first.name));
  expect(monitors()).toHaveLength(2);
});

it("goes on to the next tab when the one on screen and the one to replace it are both closed", async () => {
  const { third, land } = await onTheWayToStudio({ count: 3, pick: () => closeTab(0) });
  await closeTab(0);
  await opened(third!.id);
  await land();
  await eventually(() => expect(editor()).toContain(third!.name));
  expect(loadTabs().tabs.map(t => t.id)).toEqual([third!.id]);
});

it("goes to Projects when the last tab goes to Trash before it opens", async () => {
  const { land } = await onTheWayToStudio({ pick: () => closeTab(0) });
  await act(async () => closeTrashedTab(loadTabs().tabs[0]!.key));
  await land();
  expect(editor()).toBe("Library");
  expect(loadTabs().tabs).toEqual([]);
});

it("puts back the tab just closed when the editor goes to Settings before the next one opens", async () => {
  const { first, second, land } = await onTheWayToStudio({ pick: () => closeTab(0) });
  await renderDesk(first.id, true);
  await land();
  await renderDesk(first.id);
  await eventually(() => expect(editor()).toContain(first.name));
  expect(loadTabs().tabs.map(t => t.id)).toEqual([first.id, second.id]);
  expect(selected()).toBe(0);
});

it("refreshes local tabs while the linked catalog waits for reconnection", async () => {
  computer.active = "11111111-2222-3333-4444-555555555555";
  const { settings } = await api.settings();
  vi.spyOn(api, "settings").mockResolvedValue({ settings: { ...settings, alphaFeatures: { ...settings.alphaFeatures, projectTabs: true } } });
  const { projects: [first] } = await api.projects();
  useUiStore.setState({ wsStatus: "closed" });
  const remote = vi.fn().mockResolvedValue(undefined);
  useProjectStore.setState({ loadList: remote });
  const local = vi.spyOn(api, "projects");
  await renderDesk(first!.id);
  local.mockClear();
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  expect(local).toHaveBeenCalled();
  expect(remote).not.toHaveBeenCalled();
  await act(async () => useUiStore.setState({ wsStatus: "open" }));
  expect(remote).toHaveBeenCalledOnce();
});
