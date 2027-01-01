// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ScarletApiError } from "@scarlet/shared";
import { api } from "../../lib/client";
import { buildDb, PRJ } from "../../lib/mock/fixtures";
import { useProjectStore } from "../../stores/project";
import { useUiStore } from "../../stores/ui";
import { useSourceCaches } from "../media/sourceCaches";
import { CachedVideo } from "./CachedVideo";
import { usePlaybackCache } from "./usePlaybackCache";

vi.mock("../../lib/client", async original => ({ ...await original<object>(), activeDevice: "studio" }));

const db = buildDb();
const project = db.projects.find(p => p.id === PRJ)!;
const original = useProjectStore.getState();
const initialUi = useUiStore.getState();
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  useProjectStore.setState({ current: { id: PRJ, project, timeline: null, media: project.media, changes: [], notes: [], renders: [], tasks: [], taskEvents: {} } });
  useUiStore.setState({ wsStatus: "closed" });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  useProjectStore.setState(original, true);
  useUiStore.setState(initialUi, true);
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const reconnect = () => act(async () => {
  useUiStore.setState({ wsStatus: "open" });
  window.dispatchEvent(new Event("scarlet:reconnected"));
});

it("keeps the linked HDR preview until reconnect instead of treating the outage as a decoding failure", async () => {
  const fallback = vi.fn();
  await act(async () => root.render(<CachedVideo url="/renders/test/file" label="The video" hidden={false} active autoPlay={false} onHdrFallback={fallback} />));
  const video = container.querySelector("video")!;
  const reload = vi.spyOn(video, "load").mockImplementation(() => {});
  Object.defineProperty(video, "error", { value: { code: 4 } });
  await act(async () => { video.dispatchEvent(new Event("error")); });
  expect(fallback).not.toHaveBeenCalled();
  expect(reload).not.toHaveBeenCalled();
  await reconnect();
  expect(reload).toHaveBeenCalledTimes(1);
});

it("resumes a linked project's shared cache check once when it returns", async () => {
  function Probe() { useSourceCaches(); return null; }
  const read = vi.spyOn(api, "sourceCaches").mockResolvedValue({ caches: [] });
  await act(async () => root.render(<Probe />));
  await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
  expect(read).not.toHaveBeenCalled();
  await reconnect();
  expect(read).toHaveBeenCalledTimes(1);
  useUiStore.setState({ wsStatus: "closed" });
  await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
  expect(read).toHaveBeenCalledTimes(1);
  await reconnect();
  expect(read).toHaveBeenCalledTimes(2);
});

it("keeps preview progress through an offline poll and reads the finished preview on reconnect", async () => {
  function Probe() { return <output>{usePlaybackCache(project, { version: project.head! }).cache?.state}</output>; }
  const file = { ...db.renders.find(r => r.kind === "full")!, key: "preview-key", id: "rnd_test" };
  const keys = { context: "ctx", preview: "preview-key", delivery: "delivery-key" };
  vi.spyOn(api, "renders").mockResolvedValueOnce({ renders: [{ ...file, state: "running" }], fullRenderKeys: keys })
    .mockResolvedValue({ renders: [{ ...file, state: "done" }], fullRenderKeys: keys });
  const poll = vi.spyOn(api, "render").mockRejectedValue(new ScarletApiError(503, "device_offline", "Offline"));
  await act(async () => root.render(<Probe />));
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
  expect(poll).toHaveBeenCalledTimes(1);
  expect(container.textContent).toBe("caching");
  await reconnect();
  expect(container.textContent).toBe("ready");
});
