// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fullRenderContext, type Render } from "@scarlet/shared";
import * as client from "../lib/client";
import { buildDb, PRJ } from "../lib/mock/fixtures";
import { usePlaybackCache } from "../components/player/usePlaybackCache";
import { useProjectStore } from "./project";

const { api } = client;
const db = buildDb();
const project = db.projects.find(p => p.id === PRJ)!, version = project.head!;
const movie: Render = { ...db.renders.find(r => r.kind === "full")!, id: "rnd_movie", key: "preview-key", state: "done" };
const answer = (id: string, head = version) => ({ renders: [{ ...movie, id }],
  fullRenderKeys: { context: fullRenderContext({ ...project, head }), preview: "preview-key", delivery: "delivery-key" } });
const initial = useProjectStore.getState();
let root: Root, container: HTMLDivElement;

/** The player of a project, as it finds which file to open. */
function Player({ shown = project }: { shown?: typeof project }) {
  const { cache } = usePlaybackCache(shown, { version: shown.head! });
  return <output>{cache?.url ?? cache?.state ?? "unknown"}</output>;
}
const show = (shown?: typeof project) => act(async () => root.render(<Player shown={shown} />));
const file = () => container.textContent;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useProjectStore.setState({ current: null, status: "idle" });
  vi.spyOn(api, "workspace").mockImplementation(async id => ({ project: { ...project, id }, timeline: null }));
  vi.spyOn(api, "changes").mockResolvedValue({ changes: [] });
  vi.spyOn(api, "notes").mockResolvedValue({ notes: [] });
  vi.spyOn(api, "tasks").mockResolvedValue({ tasks: [] });
  vi.spyOn(api, "renders").mockResolvedValueOnce(answer("rnd_early")).mockResolvedValue(answer("rnd_later"));
  container = document.createElement("div");
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  useProjectStore.setState(initial, true);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("opens the file the engine named with the project, and asks again the next time", async () => {
  await initial.load(PRJ);
  expect(api.renders).toHaveBeenCalledExactlyOnceWith(PRJ, { kind: "full", version: "head" });
  await show();
  expect(file()).toBe(api.renderFileUrl("rnd_early"));
  expect(api.renders).toHaveBeenCalledTimes(1);
  await act(async () => root.render(null));
  await show();
  expect(file()).toBe(api.renderFileUrl("rnd_later"));
  expect(api.renders).toHaveBeenLastCalledWith(PRJ, { kind: "full", version });
});

it("waits for that answer rather than ask twice", async () => {
  let name!: (found: ReturnType<typeof answer>) => void;
  vi.mocked(api.renders).mockReset().mockImplementationOnce(() => new Promise(resolve => { name = resolve; })).mockResolvedValue(answer("rnd_later"));
  await initial.load(PRJ);
  await show();
  expect(file()).toBe("unknown");
  await act(async () => name(answer("rnd_early")));
  expect(file()).toBe(api.renderFileUrl("rnd_early"));
  expect(api.renders).toHaveBeenCalledTimes(1);
});

const media = project.media[0]!;
it.each([
  ["a preview was made", { type: "render.updated", render: { ...movie, id: "rnd_new", state: "running" } }],
  ["a recording changed", { type: "media.updated", media: { ...media, audioTrack: 2 } }],
  ["a recording was removed", { type: "media.removed", mediaId: media.id }],
  ["the preview settings changed", { type: "render.settings.updated" }],
] as const)("asks again when %s meanwhile", async (_what, event) => {
  const said = { projectId: PRJ, ...event } as Parameters<typeof initial.applyEvent>[0];
  // While the project is read.
  let read!: () => void;
  vi.mocked(api.workspace).mockImplementationOnce(() => new Promise(resolve => { read = () => resolve({ project, timeline: null }); }));
  const loading = initial.load(PRJ);
  await vi.waitFor(() => expect(api.renders).toHaveBeenCalledTimes(1));
  initial.applyEvent(said);
  read();
  await loading;
  vi.mocked(api.renders).mockClear();
  await show();
  expect(file()).toBe(api.renderFileUrl("rnd_later"));
  // Before the player is there, and while it waits for the answer.
  for (const moment of ["read", "waiting"]) {
    await act(async () => root.render(null));
    useProjectStore.setState({ current: null, status: "idle" });
    let name!: () => void;
    vi.mocked(api.renders).mockReset().mockImplementationOnce(() => new Promise(resolve => { name = () => resolve(answer("rnd_early")); })).mockResolvedValue(answer("rnd_later"));
    await initial.load(PRJ);
    if (moment === "waiting") await show();
    await act(async () => initial.applyEvent(said));
    name();
    await show();
    expect(file(), moment).toBe(api.renderFileUrl("rnd_later"));
  }
});

it("keeps the answer through what says nothing about the project's previews", async () => {
  await initial.load(PRJ);
  initial.applyEvent({ type: "render.updated", projectId: PRJ, render: { ...movie, id: "rnd_section", kind: "playback" } });
  initial.applyEvent({ type: "render.updated", projectId: "prj_other", render: { ...movie, projectId: "prj_other" } });
  initial.applyEvent({ type: "project.updated", projectId: PRJ, project: { ...project, name: "Renamed" } });
  await show();
  expect(file()).toBe(api.renderFileUrl("rnd_early"));
});

it("asks again for another cut, project or computer, after a failure, and once the answer is old", async () => {
  // The cut moved on while the project was read.
  vi.mocked(api.renders).mockReset().mockResolvedValueOnce(answer("rnd_early", "ver_before")).mockResolvedValue(answer("rnd_later"));
  await initial.load(PRJ);
  await show();
  expect(file()).toBe(api.renderFileUrl("rnd_later"));

  const again = async (between: () => unknown, shown?: typeof project) => {
    await act(async () => root.render(null));
    useProjectStore.setState({ current: null, status: "idle" });
    vi.mocked(api.renders).mockReset().mockResolvedValueOnce(answer("rnd_early")).mockResolvedValue(answer("rnd_later"));
    await initial.load(PRJ);
    await between();
    await show(shown);
    return file();
  };
  expect(await again(() => {}, { ...project, id: "prj_other" })).toBe(api.renderFileUrl("rnd_later"));
  // The open project read again, as after a dropped connection: events may have been missed.
  expect(await again(() => initial.load(PRJ))).toBe(api.renderFileUrl("rnd_later"));
  const other = Object.assign(Object.create(api), { renders: vi.fn().mockResolvedValue(answer("rnd_there")) });
  expect(await again(() => { vi.spyOn(client, "api", "get").mockReturnValue(other); })).toBe(api.renderFileUrl("rnd_there"));
  vi.mocked(vi.spyOn(client, "api", "get")).mockRestore();
  vi.useFakeTimers({ toFake: ["performance"] });
  expect(await again(() => vi.advanceTimersByTime(10_001))).toBe(api.renderFileUrl("rnd_later"));
  vi.useRealTimers();

  await act(async () => root.render(null));
  useProjectStore.setState({ current: null, status: "idle" });
  vi.mocked(api.renders).mockReset().mockRejectedValueOnce(new Error("busy")).mockResolvedValue(answer("rnd_later"));
  await initial.load(PRJ);
  await show();
  expect(file()).toBe(api.renderFileUrl("rnd_later"));
});

it("keeps the answer for the player when something that shows another version asks first", async () => {
  await initial.load(PRJ);
  await act(async () => root.render(<><i><Player shown={{ ...project, head: "ver_open_edit" }} /></i><b><Player /></b></>));
  expect(container.querySelector("i")!.textContent).toBe(api.renderFileUrl("rnd_later"));
  expect(container.querySelector("b")!.textContent).toBe(api.renderFileUrl("rnd_early"));
  // One with the project, and one for that other version.
  expect(api.renders).toHaveBeenCalledTimes(2);
});

it("asks nothing ahead for a tab that comes back with the file it had", async () => {
  await initial.load(PRJ);
  const workspace = useProjectStore.getState().current!;
  useProjectStore.setState({ current: null, status: "idle" });
  vi.mocked(api.renders).mockClear();
  await initial.load(PRJ, 0, { workspace });
  expect(api.renders).not.toHaveBeenCalled();
});
