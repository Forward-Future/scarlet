// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fullRenderContext, ScarletApiError, type Render } from "@scarlet/shared";
import { api } from "../../lib/client";
import { buildDb, PRJ } from "../../lib/mock/fixtures";
import { usePlayerStore } from "../../stores/player";
import { useProjectStore } from "../../stores/project";
import { usePlaybackCache } from "./usePlaybackCache";

const db = buildDb();
const project = db.projects.find(p => p.id === PRJ)!;
const version = project.head!;
const full = db.renders.find(r => r.kind === "full")!;
const initialStore = useProjectStore.getState();
let root: Root;
let container: HTMLDivElement;
let start: () => void;

type Options = Parameters<typeof usePlaybackCache>[1];
function Cache({ options, paused = false }: { options: Options; paused?: boolean }) {
  const { cache, startCache } = usePlaybackCache(paused ? { ...project, mediaPaused: true } : project, options);
  start = startCache;
  return <output>{cache ? [cache.state, cache.url, cache.progress].filter(v => v !== undefined).join(" ") : "unknown"}</output>;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  useProjectStore.setState({ current: { id: PRJ, project, timeline: null, media: project.media, changes: [], notes: [], renders: [], tasks: [], taskEvents: {} } });
  container = document.createElement("div");
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  useProjectStore.setState(initialStore, true);
  usePlayerStore.setState({ playing: false });
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const render = (state: Render["state"], over: Partial<Render> = {}): Render => ({ ...full, id: "rnd_cache", key: "preview-key", progress: 0, state, ...over });
const listed = (...renders: Render[]) => vi.spyOn(api, "renders").mockResolvedValue({ renders, fullRenderKeys: { context: "ctx", preview: "preview-key", delivery: "delivery-key" } });
const show = (options: Options, paused?: boolean) => act(async () => root.render(<Cache options={options} paused={paused} />));
const after = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const state = () => container.textContent;

it.each(["on-demand", "off"] as const)("does no full HDR work on open with %s background previews", async backgroundRender => {
  vi.spyOn(api, "renders").mockResolvedValue({ renders: [], fullRenderKeys: {
    context: "ctx", preview: "key", delivery: "output", hdrPreview: "hdr", backgroundRender,
  } });
  const request = vi.spyOn(api, "requestRender").mockResolvedValue({ render: render("done", { hdrPreview: true }) });
  await show({ version, automatic: true, hdrPreview: true });
  await after(10_000);
  expect(request).not.toHaveBeenCalled();
  await act(async () => usePlayerStore.setState({ playing: true }));
  await after(1000);
  expect(request).toHaveBeenCalledTimes(backgroundRender === "on-demand" ? 1 : 0);
  if (backgroundRender === "off") await act(async () => start());
  expect(request).toHaveBeenCalledTimes(1);
  expect(state()).toContain("ready");
});

it("uses the saved file a version already has, and asks for nothing more", async () => {
  // A cancelled render and one for other settings are not this version's file.
  const renders = listed(render("cancelled", { id: "rnd_gone" }), render("done", { id: "rnd_other", key: "another-key" }), render("failed", { id: "rnd_failed" }), render("done"));
  const request = vi.spyOn(api, "requestRender");
  await show({ version });
  expect(renders).toHaveBeenCalledWith(PRJ, { kind: "full", version });
  expect(state()).toBe(`ready ${api.renderFileUrl("rnd_cache")}`);
  await after(10_000);
  expect(renders).toHaveBeenCalledTimes(1);
  expect(request).not.toHaveBeenCalled();
});

it("stops using the old edited movie after selecting another audio track on the same version", async () => {
  function WorkingCut() {
    const settingsRevision = useProjectStore(s => s.current?.renderSettingsRevision);
    return <Cache options={{ version, settingsRevision }} />;
  }
  const list = listed(render("done", { id: "track-one" }));
  await act(async () => root.render(<WorkingCut />));
  expect(state()).toContain("track-one");
  list.mockResolvedValue({ renders: [render("done", { id: "track-two" })],
    fullRenderKeys: { context: "ctx", preview: "preview-key", delivery: "delivery-key" } });
  await act(async () => initialStore.applyEvent({ type: "media.updated", projectId: PRJ,
    media: { ...project.media[0]!, audioTrack: 2 } }));
  expect(state()).toContain("track-two");
  expect(state()).not.toContain("track-one");
});

it("knows nothing without a version or a clip, and leaves a version with no file alone until asked", async () => {
  const renders = listed();
  const request = vi.spyOn(api, "requestRender").mockResolvedValue({ render: render("queued") });
  await show({});
  expect(state()).toBe("unknown");
  expect(renders).not.toHaveBeenCalled();
  await show({ version });
  expect(state()).toBe("uncached");
  await after(5000);
  expect(request).not.toHaveBeenCalled();
  // Asked by the editor, it prepares the file without owning the render: nothing gives it up when the player goes.
  const release = vi.spyOn(api, "releaseRender").mockResolvedValue(undefined as never);
  await act(async () => start());
  expect(request).toHaveBeenCalledWith(PRJ, { version, kind: "full", quality: "preview" });
  expect(state()).toBe("caching 0");
  await act(async () => root.render(null));
  expect(release).not.toHaveBeenCalled();
});

it("prepares a missing file by itself after a moment, and gives the render up if the player goes first", async () => {
  listed();
  const request = vi.spyOn(api, "requestRender").mockResolvedValue({ render: render("running", { progress: 0.25 }) });
  const release = vi.spyOn(api, "releaseRender").mockResolvedValue(undefined as never);
  await show({ version, automatic: true });
  expect(state()).toBe("uncached");
  // Switching cuts quickly shouldn't start a render for each: it waits three quarters of a second.
  await after(749);
  expect(request).not.toHaveBeenCalled();
  await after(1);
  expect(request).toHaveBeenCalledTimes(1);
  const owner = (request.mock.calls[0]![1] as { owner?: string }).owner;
  expect(owner).toEqual(expect.any(String));
  expect(state()).toBe("caching 0.25");
  // The render was started for this player alone, so leaving stops it for whoever else doesn't need it.
  await act(async () => root.render(null));
  expect(release).toHaveBeenCalledWith("rnd_cache", owner);
});

it("keeps progress while claiming a running preview and clears it immediately if that preview stops", async () => {
  listed(render("running", { progress: 0.35 }));
  const request = vi.spyOn(api, "requestRender").mockImplementation(() => new Promise(() => {}));
  await show({ version, automatic: true });
  await after(750);
  expect(request).toHaveBeenCalledTimes(1);
  expect(state()).toBe("caching 0.35");

  await show({ version, automatic: true, settingsRevision: 1 });
  await act(async () => useProjectStore.setState(s => ({ current: { ...s.current!, renders: [render("cancelled")] } })));
  expect(request).toHaveBeenCalledTimes(2);
  expect(state()).toBe("caching");
});

it("follows a preview during a slow claim without rolling progress back when the reply arrives", async () => {
  const preview = render("running", { progress: 0.35 });
  listed(preview);
  let answer!: () => void;
  vi.spyOn(api, "requestRender").mockImplementation(() => new Promise(resolve => { answer = () => resolve({ render: preview }); }));
  vi.spyOn(api, "releaseRender").mockResolvedValue();
  const update = (next: Render) => act(async () => useProjectStore.setState(s => ({ current: { ...s.current!, renders: [next] } })));
  await show({ version, automatic: true });
  await after(750);
  await update(render("running", { progress: 0.7 }));
  expect(state()).toBe("caching 0.7");
  await act(async () => answer());
  expect(state()).toBe("caching 0.7");
  await update(render("done"));
  expect(state()).toBe(`ready ${api.renderFileUrl(preview.id)}`);
});

it("keeps a preview that finished during a slow claim even if the claim fails", async () => {
  listed(render("running", { progress: 0.35 }));
  let fail!: () => void;
  vi.spyOn(api, "requestRender").mockImplementation(() => new Promise((_, reject) => { fail = () => reject(new TypeError("Disconnected")); }));
  await show({ version, automatic: true });
  await after(750);
  await act(async () => useProjectStore.setState(s => ({ current: { ...s.current!, renders: [render("done")] } })));
  expect(state()).toBe(`ready ${api.renderFileUrl("rnd_cache")}`);
  await act(async () => fail());
  expect(state()).toBe(`ready ${api.renderFileUrl("rnd_cache")}`);
});

it("keeps a render it started once the file is done, and doesn't start one while media processing is paused", async () => {
  listed();
  const request = vi.spyOn(api, "requestRender").mockResolvedValue({ render: render("running") });
  const release = vi.spyOn(api, "releaseRender").mockResolvedValue(undefined as never);
  await show({ version, automatic: true });
  await after(750);
  expect(state()).toBe("caching 0");
  // The engine says the render is done. The file is used at once, and it is no longer this player's to give up.
  await act(async () => useProjectStore.setState(s => ({ current: { ...s.current!, renders: [render("done")] } })));
  expect(state()).toBe(`ready ${api.renderFileUrl("rnd_cache")}`);
  await act(async () => root.render(null));
  expect(release).not.toHaveBeenCalled();
  request.mockClear();
  await show({ version, automatic: true }, true);
  await after(5000);
  expect(request).not.toHaveBeenCalled();
  expect(state()).toBe("uncached");
});

it("waits longer between tries while the engine can't be reached, up to 8 seconds, and starts over once it answers", async () => {
  listed(render("running"));
  const down = () => Promise.reject(new TypeError("Failed to fetch"));
  const read = vi.spyOn(api, "render").mockImplementation(down);
  await show({ version });
  expect(state()).toBe("caching 0");
  // No word from the engine in 1.2 seconds: ask how the render is doing.
  const tries = async (...waits: number[]) => {
    for (const wait of waits) {
      const before = read.mock.calls.length;
      await after(wait - 1);
      expect(read).toHaveBeenCalledTimes(before);
      await after(1);
      expect(read).toHaveBeenCalledTimes(before + 1);
    }
  };
  await tries(1200);
  // The connection is down. The render may still be writing, so it stays "caching" and each try waits twice as long.
  await tries(1200, 2400, 4800, 8000, 8000);
  expect(state()).toBe("caching 0");
  // The engine answers: still rendering. The next drop starts again from the short wait.
  read.mockResolvedValueOnce({ render: render("running", { progress: 0.5 }) });
  await tries(8000);
  expect(state()).toBe("caching 0.5");
  read.mockImplementation(down);
  await tries(1200, 1200, 2400);
  // Then it finishes.
  read.mockResolvedValue({ render: render("done") });
  await tries(4800);
  expect(state()).toBe(`ready ${api.renderFileUrl("rnd_cache")}`);
  await after(20_000);
  expect(read).toHaveBeenCalledTimes(11);
});

it("says the file failed when the engine refuses, instead of trying forever", async () => {
  listed(render("running"));
  const read = vi.spyOn(api, "render").mockRejectedValue(new Error("No such render"));
  await show({ version });
  await after(1200);
  expect(state()).toBe("failed");
  await after(20_000);
  expect(read).toHaveBeenCalledTimes(1);
  // A list that can't be read at all is a failure too.
  vi.spyOn(api, "renders").mockRejectedValue(new TypeError("Failed to fetch"));
  await show({ version, settingsRevision: 1 });
  expect(state()).toBe("failed");
});

it("follows a source clip's own cache, preparing it when asked", async () => {
  const cache = vi.spyOn(api, "sourceCache").mockResolvedValueOnce({ state: "uncached" })
    .mockResolvedValueOnce({ state: "caching", progress: 0.4 })
    .mockResolvedValue({ state: "ready", fileKey: "key-1" });
  await show({ mediaId: "med_a" });
  expect(cache).toHaveBeenLastCalledWith("med_a", false);
  expect(state()).toBe("uncached");
  await act(async () => start());
  expect(cache).toHaveBeenLastCalledWith("med_a", true);
  expect(state()).toBe("caching 0.4");
  await after(1200);
  expect(cache).toHaveBeenLastCalledWith("med_a", false);
  expect(state()).toBe(`ready ${api.sourceCacheUrl("med_a", "key-1")}`);
  await after(10_000);
  expect(cache).toHaveBeenCalledTimes(3);
});

it("requests an HDR file separately and never labels an SDR response as HDR", async () => {
  listed(render("done"));
  const request = vi.spyOn(api, "requestRender").mockResolvedValue({ render: render("done") });
  await show({ version, hdrPreview: true, automatic: true });
  expect(state()).toBe("uncached");
  await after(800);
  expect(request).toHaveBeenCalledWith(PRJ, expect.objectContaining({ hdrPreview: true, quality: "preview", kind: "full" }));
  expect(state()).toBe("failed");
  await show({ version, automatic: true });
  expect(state()).toBe(`ready ${api.renderFileUrl("rnd_cache")}`);
});

it("retries transient 503 polls and recovers automatically from failed state on reconnect", async () => {
  const renders = vi.spyOn(api, "renders")
    .mockRejectedValueOnce(new TypeError("Failed to fetch"))
    .mockResolvedValueOnce({ renders: [render("running", { progress: 0.2 })], fullRenderKeys: { context: "ctx", preview: "preview-key", delivery: "delivery-key" } });
  const read = vi.spyOn(api, "render")
    .mockRejectedValueOnce(new ScarletApiError(503, "unavailable", "Engine restarting"))
    .mockResolvedValueOnce({ render: render("done", { progress: 1 }) });
  await show({ version });
  expect(state()).toBe("failed");
  // Reconnect clears the failed state and picks up the running render.
  await act(async () => { window.dispatchEvent(new Event("scarlet:reconnected")); });
  expect(renders).toHaveBeenCalledTimes(2);
  expect(state()).toBe("caching 0.2");
  // A 503 poll backs off and retries instead of failing permanently.
  await after(1200);
  expect(read).toHaveBeenCalledTimes(1);
  expect(state()).toBe("caching 0.2");
  await after(1200);
  expect(read).toHaveBeenCalledTimes(2);
  expect(state()).toBe(`ready ${api.renderFileUrl("rnd_cache")}`);
});

it.each([true, false])("starts with a tab's matching finished preview while checking the file (matching settings: %s)", async matches => {
  const preview = render("done", { projectId: PRJ, kind: "full", version, quality: "preview", range: undefined });
  useProjectStore.setState(s => ({ current: { ...s.current!, renders: [preview],
    fullRenderKeys: { context: matches ? fullRenderContext(project) : "old settings", preview: preview.key, delivery: "delivery" } } }));
  let finish!: () => void;
  const lookup = vi.spyOn(api, "renders").mockImplementation(() => new Promise(resolve => { finish = () => resolve({ renders: [] }); }));
  await show({ version, automatic: true });
  expect(lookup).toHaveBeenCalledTimes(1);
  expect(state()).toBe(matches ? `ready ${api.renderFileUrl(preview.id)}` : "unknown");
  await act(async () => finish());
  expect(state()).toBe("uncached");
});
