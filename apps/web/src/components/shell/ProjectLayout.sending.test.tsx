// @vitest-environment happy-dom
import type { FileSend, Task } from "@scarlet/shared";
import { createProject, type Change, type MediaAsset } from "@scarlet/timeline";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { desktop } from "../../lib/desktop";
import { rememberDevice } from "../../lib/deviceScope";
import { buildDb } from "../../lib/mock/fixtures";
import { useProjectStore } from "../../stores/project";
import { useUploader } from "../media/UploadDropzone";
import { startup } from "./BootSplash";

const STUDIO = "22222222-2222-4222-8222-222222222222";
const GB = 1024 ** 3;

const env = vi.hoisted(() => ({
  activeDevice: "",
  sends: [] as FileSend[],
  postBodies: [] as unknown[],
}));

vi.mock("../../lib/client", async (original) => {
  const mod = await original<typeof import("../../lib/client")>();
  const { MockClient } = await import("../../lib/mock/MockClient");
  const mockApi = new MockClient(() => "test");
  return {
    ...mod,
    IS_DESKTOP: true,
    IS_MOCK: false,
    get activeDevice() { return env.activeDevice; },
    api: mockApi,
    localApi: () => ({
      ...mockApi,
      url: (p: string) => "http://127.0.0.1:4000/api" + p,
      token: "tok",
    }),
    loggedFetch: vi.fn(async (url: string, init?: RequestInit) => {
      const parsed = new URL(url);
      if (parsed.pathname === "/api/devices/sends" && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as { destination: string; projectId: string; sources: string[] };
        env.postBodies.push(body);
        const items = body.sources.map((src, i) => ({
          name: src.split("/").pop()!,
          size: GB,
          sent: 0,
          state: i === 0 ? "sending" as const : "queued" as const,
        }));
        env.sends = [{
          id: "send_1",
          projectId: body.projectId,
          destination: body.destination,
          state: "sending",
          phase: "connecting",
          name: items[0]!.name,
          file: 1,
          files: items.length,
          sent: 0,
          total: items.length * GB,
          items,
        }];
        return new Response(JSON.stringify({ sends: env.sends }), { status: 202, headers: { "content-type": "application/json" } });
      }
      if (parsed.pathname === "/api/devices/sends" && (!init?.method || init.method === "GET")) {
        return new Response(JSON.stringify({ sends: env.sends }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (parsed.pathname.startsWith("/api/devices/sends/") && init?.method === "DELETE") {
        env.sends = [];
        return new Response(JSON.stringify({ sends: [] }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response("{}", { status: 404 });
    }),
  };
});

const { api } = await import("../../lib/client");
const { MediaPage } = await import("../../pages/MediaPage");
const { ProjectLayout } = await import("./ProjectLayout");

const initialStore = useProjectStore.getState();
let el: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  sessionStorage.clear();
  env.activeDevice = STUDIO;
  env.sends = [];
  env.postBodies = [];
  startup.done = true;
  rememberDevice({ id: STUDIO, name: "Mac Studio" });
  el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
});

afterEach(async () => {
  await act(async () => root.unmount());
  el.remove();
  useProjectStore.setState(initialStore, true);
  localStorage.clear();
  sessionStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function RemoteMediaWorkspace({ projectId }: { projectId: string }) {
  return (
    <div data-workspace="">
      <MediaPage uploads={useUploader(projectId)} onPlay={vi.fn()} />
    </div>
  );
}

it("switches a fresh remote project to the full-screen SendingProjectView when media is added from Media, stays through transcription, and opens the editor when done", async () => {
  const db = buildDb();
  const project = createProject("Remote vlog");
  const load = vi.fn(async () => {});
  useProjectStore.setState({
    load, status: "ready", error: null, errorStatus: null, errorCode: null, trashedProject: null,
    current: {
      id: project.id, project, timeline: null, media: [], changes: [], notes: [],
      renders: [], tasks: [], taskEvents: {}, versions: [],
    },
  });
  vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings, transcriptionAvailable: true });
  vi.spyOn(api, "sourceCaches").mockResolvedValue({ caches: [] });
  vi.spyOn(desktop, "pickFiles").mockResolvedValue(["/Users/matt/a.mov", "/Users/matt/b.mov"]);

  await act(async () => root.render(
    <MemoryRouter initialEntries={[`/p/${project.id}?device=${STUDIO}`]}>
      <Routes>
        <Route path="/" element={<p>Projects</p>} />
        <Route path="/p/:id" element={<ProjectLayout />}>
          <Route index element={<RemoteMediaWorkspace projectId={project.id} />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  ));

  // Initially empty project renders the normal workspace with Media panel.
  expect(el.querySelector("[data-workspace]")).not.toBeNull();
  expect(el.querySelector(".sending-project")).toBeNull();

  // Adding files from Media hands them to FileSends and switches immediately to SendingProjectView.
  const choose = [...el.querySelectorAll("button")].find(b => b.textContent?.trim() === "Choose files")!;
  await act(async () => { choose.click(); });

  expect(env.postBodies).toEqual([{
    destination: STUDIO,
    projectId: project.id,
    sources: ["/Users/matt/a.mov", "/Users/matt/b.mov"],
    importIds: [expect.any(String), expect.any(String)],
  }]);
  expect(el.querySelector("[data-workspace]")).toBeNull();
  expect(el.querySelector(".sending-project")).not.toBeNull();
  expect(el.querySelector("h1")?.textContent).toBe("Sending to Mac Studio");
  expect([...el.querySelectorAll(".sending-card-name")].map(n => n.textContent)).toEqual(["a.mov", "b.mov"]);

  // When file 1 finishes arriving and starts auto-transcribing while file 2 is still sending,
  // SendingProjectView must stay up (transcription is not an editor request) and show file 1 as Ready.
  const arrivedA = { id: "med_a", name: "a.mov", kind: "video", path: "a.mov", duration: 90, status: "ready" } as MediaAsset;
  const transcribeTask: Task = {
    ...db.tasks[0]!, id: "tsk_transcribe_a", projectId: project.id, kind: "transcribe",
    agent: "api", instruction: "Transcribe a.mov", context: { mediaId: "med_a" }, state: "running",
  };
  env.sends = [{
    ...env.sends[0]!,
    name: "b.mov", file: 2, sent: 1.5 * GB, phase: "sending",
    items: [
      { name: "a.mov", size: GB, sent: GB, state: "done" },
      { name: "b.mov", size: GB, sent: 0.5 * GB, state: "sending" },
    ],
  }];
  await act(async () => {
    useProjectStore.setState(s => ({
      ...s,
      current: s.current ? { ...s.current, media: [arrivedA], tasks: [transcribeTask] } : null,
    }));
    window.dispatchEvent(new CustomEvent("scarlet:file-sends", { detail: env.sends }));
  });
  expect(el.querySelector(".sending-project")).not.toBeNull();
  expect(el.querySelector("[data-workspace]")).toBeNull();
  expect(el.querySelector(".sending-poster-chip.is-ready")?.textContent).toContain("Ready");

  // Once the last file finishes sending, the full-screen view closes and the editor opens.
  env.sends = [];
  await act(async () => {
    window.dispatchEvent(new CustomEvent("scarlet:file-sends", { detail: [] }));
  });
  expect(el.querySelector(".sending-project")).toBeNull();
  expect(el.querySelector("[data-workspace]")).not.toBeNull();
});

it("keeps the workspace open when sending additional media to a remote project that already has requests or edits", async () => {
  const db = buildDb();
  const baseProject = createProject("Existing remote edit");
  const send: FileSend = {
    id: "send_2", projectId: baseProject.id, destination: STUDIO, state: "sending", phase: "sending",
    name: "extra.mov", file: 1, files: 1, sent: GB / 2, total: GB,
    items: [{ name: "extra.mov", size: GB, sent: GB / 2, state: "sending" }],
  };
  env.sends = [send];
  const editTask: Task = { ...db.tasks[0]!, id: "tsk_edit_1", projectId: baseProject.id, kind: "edit", state: "done" };
  const editChange = { id: "chg_1", projectId: baseProject.id } as Change;

  for (const state of [
    { project: baseProject, tasks: [editTask], changes: [] },
    { project: baseProject, tasks: [], changes: [editChange] },
    { project: { ...baseProject, head: "ver_edited" }, tasks: [], changes: [] },
  ]) {
    useProjectStore.setState({
      load: vi.fn(async () => {}), status: "ready", error: null, errorStatus: null, errorCode: null, trashedProject: null,
      current: {
        id: baseProject.id, project: state.project, timeline: null, media: [],
        changes: state.changes, notes: [], renders: [], tasks: state.tasks, taskEvents: {}, versions: [],
      },
    });
    await act(async () => root.render(
      <MemoryRouter initialEntries={[`/p/${baseProject.id}?device=${STUDIO}`]}>
        <Routes>
          <Route path="/p/:id" element={<ProjectLayout />}>
            <Route index element={<div data-workspace="">Workspace</div>} />
          </Route>
        </Routes>
      </MemoryRouter>,
    ));
    await act(async () => { window.dispatchEvent(new CustomEvent("scarlet:file-sends", { detail: [send] })); });
    expect(el.querySelector(".sending-project")).toBeNull();
    expect(el.querySelector("[data-workspace]")).not.toBeNull();
  }
});
