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

it("opens Settings over a project on another computer, and goes back to it, without loading the window again", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.resetModules();
  vi.stubGlobal("WebSocket", class { close() {} });
  vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
  vi.doMock("./pages/SimpleWorkspace", () => ({ SimpleWorkspace: () => <p>The project</p> }));
  vi.doMock("./pages/SettingsPage", async () => {
    const { Link } = await import("react-router-dom");
    const { useUiStore } = await import("./stores/ui");
    return { SettingsPage: () => <Link to={useUiStore(s => s.settingsReturnTo) ?? "/"}>Back to project</Link> };
  });
  const { buildDb, PRJ } = await import("./lib/mock/fixtures");
  const address = `/p/${PRJ}?device=11111111-1111-4111-8111-111111111111`;
  window.history.replaceState(null, "", address);
  const loadedAgain = vi.spyOn(window.location, "replace").mockImplementation(() => {});
  const { desktop } = await import("./lib/desktop");
  vi.spyOn(desktop, "onEngineStatus").mockResolvedValue(() => {});
  vi.spyOn(desktop, "log").mockResolvedValue(undefined);
  const client = await import("./lib/client");
  client.connectDesktopEngine("http://127.0.0.1:5999", "token");
  const { useAuthStore } = await import("./stores/auth");
  useAuthStore.setState({ status: "ready", bootstrap: async () => {} });
  const { useProjectStore } = await import("./stores/project");
  const db = buildDb(), project = db.projects.find(p => p.id === PRJ)!;
  const localSettings = vi.spyOn(client.localApi(), "settings").mockResolvedValue({ settings: db.settings });
  useProjectStore.setState({ load: async () => {}, status: "ready", current: { id: PRJ, project, timeline: db.timelines[project.head!]!,
    media: project.media, changes: [], notes: [], renders: [], tasks: [], taskEvents: {} } });

  const { App } = await import("./App");
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(<App platform="macos" />));
  try {
    await vi.waitFor(async () => { await act(async () => {}); expect(container.textContent).toBe("The project"); }, 20_000);
    expect(container.querySelector('[role="tablist"]')).toBeNull();
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: ",", metaKey: true, cancelable: true })); });
    await vi.waitFor(async () => { await act(async () => {}); expect(container.textContent).toBe("Back to project"); }, 20_000);
    localSettings.mockResolvedValue({ settings: { ...db.settings, alphaFeatures: { ...db.settings.alphaFeatures, projectTabs: true } } });
    await act(async () => container.querySelector("a")!.click());
    await vi.waitFor(async () => { await act(async () => {}); expect(container.querySelector(".project-desk-editor")?.textContent).toBe("The project"); });
    expect(container.querySelector('[role="tablist"]')).toBeNull();
    const { loadTabs } = await import("./stores/projectTabs");
    expect(loadTabs().tabs).toMatchObject([{ name: project.name, device: "11111111-1111-4111-8111-111111111111" }]);
    expect(window.location.pathname + window.location.search).toBe(address);
    expect(loadedAgain).not.toHaveBeenCalled();
    // The projects list is another matter: it is this computer's, and the window loads again for it.
    await act(async () => { window.history.pushState(null, "", "/"); window.dispatchEvent(new PopStateEvent("popstate")); });
    await vi.waitFor(() => expect(loadedAgain).toHaveBeenCalledWith("/"));
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.doUnmock("./pages/SimpleWorkspace");
    vi.doUnmock("./pages/SettingsPage");
    window.history.replaceState(null, "", "/");
  }
}, 40_000);
