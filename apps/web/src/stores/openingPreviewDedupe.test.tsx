// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fullRenderContext, type Render, type WsEvent } from "@scarlet/shared";
import { timelineDuration, type MediaAsset, type Project, type Timeline } from "@scarlet/timeline";
import * as client from "../lib/client";
import { buildDb, PRJ } from "../lib/mock/fixtures";
import { useMonitorCache } from "../components/player/hdrPreview";
import { Player } from "../components/player/Player";
import { usePlaybackCache } from "../components/player/usePlaybackCache";
import {
  askForPreviews,
  forgetPreviews,
  hasPreviews,
  noticePreviews,
  PREVIEW_FRESH_MS,
  previewGeneration,
  seedPreviews,
  takePreviews,
} from "./openingPreview";
import { usePlayerStore } from "./player";
import { forgetOpenProject, useProjectStore } from "./project";
import { useShownCut } from "./shownCut";

const { api } = client;
const db = buildDb();
const baseProject = db.projects.find(p => p.id === PRJ)!;
const baseTimeline = db.timelines[baseProject.head!]!;
const baseFull = db.renders.find(r => r.kind === "full")!;
const initialProject = useProjectStore.getState();
const initialPlayer = usePlayerStore.getState();

let root: Root;
let container: HTMLDivElement;

function keysFor(project: Project, head = project.head!) {
  return {
    context: fullRenderContext({ ...project, head }),
    preview: `preview-${head}-${project.settings.width}`,
    hdrPreview: `hdr-${head}-${project.settings.width}`,
    delivery: `delivery-${head}-${project.settings.width}`,
  };
}

function answerFor(project: Project, head = project.head!, suffix = "") {
  const fullRenderKeys = keysFor(project, head);
  const sdr: Render = {
    ...baseFull,
    id: `rnd_sdr_${head}${suffix}`,
    projectId: project.id,
    version: head,
    key: fullRenderKeys.preview,
    state: "done",
    hdrPreview: undefined,
  };
  const hdr: Render = {
    ...baseFull,
    id: `rnd_hdr_${head}${suffix}`,
    projectId: project.id,
    version: head,
    key: fullRenderKeys.hdrPreview,
    state: "done",
    hdrPreview: true,
  };
  return { fullRenderKeys, renders: [sdr, hdr] };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function openStore(project: Project = baseProject, timeline: Timeline | null = baseTimeline, over: Partial<NonNullable<ReturnType<typeof useProjectStore.getState>["current"]>> = {}) {
  useProjectStore.setState({
    status: "ready",
    current: {
      id: project.id,
      project,
      timeline,
      media: project.media,
      changes: [],
      notes: [],
      renders: [],
      tasks: [],
      taskEvents: {},
      ...over,
    },
  });
}

function stubWorkspaceSideEffects(project: Project, timeline: Timeline | null) {
  vi.spyOn(api, "workspace").mockResolvedValue({ project, timeline });
  vi.spyOn(api, "changes").mockResolvedValue({ changes: [] });
  vi.spyOn(api, "notes").mockResolvedValue({ notes: [] });
  vi.spyOn(api, "tasks").mockResolvedValue({ tasks: [] });
  vi.spyOn(api, "projectUsage").mockResolvedValue({ groups: [] } as never);
  vi.spyOn(api, "learnings").mockResolvedValue({ learnings: [] } as never);
  vi.spyOn(api, "branches").mockResolvedValue({ branches: [] } as never);
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  forgetPreviews();
  useProjectStore.setState(initialProject, true);
  usePlayerStore.setState(initialPlayer, true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  forgetPreviews();
  useProjectStore.setState(initialProject, true);
  usePlayerStore.setState(initialPlayer, true);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("lets both store and cache consume an opening preview once each, then refetches on remount", async () => {
  const sdrProject: Project = { ...baseProject, media: baseProject.media.map(m => ({ ...m, color: {} })) };
  const head = sdrProject.head!;
  stubWorkspaceSideEffects(sdrProject, baseTimeline);
  const spy = vi.spyOn(api, "renders")
    .mockResolvedValueOnce(answerFor(sdrProject, head, "_early"))
    .mockResolvedValue(answerFor(sdrProject, head, "_later"));

  await initialProject.load(PRJ);
  const genAfterLoad = previewGeneration();
  expect(spy).toHaveBeenCalledTimes(1);

  await initialProject.refreshFullRenders();
  expect(spy).toHaveBeenCalledTimes(1);
  expect(useProjectStore.getState().current?.fullRenderKeys).toEqual(keysFor(sdrProject, head));
  expect(previewGeneration()).toBe(genAfterLoad);
  // A second store read must not reuse the already-consumed "store" slot.
  expect(await takePreviews(api, PRJ, fullRenderContext(sdrProject), "store")).toBeUndefined();

  function Probe() {
    const { cache } = usePlaybackCache(sdrProject, { version: head });
    return <output>{cache?.renderId ?? cache?.state ?? "unknown"}</output>;
  }
  await act(async () => root.render(<Probe />));
  expect(container.textContent).toBe(`rnd_sdr_${head}_early`);
  expect(spy).toHaveBeenCalledTimes(1);
  expect(previewGeneration()).toBe(genAfterLoad);

  // Unmount + remount requests fresh data because "cache" was already consumed and the entry cleared.
  await act(async () => root.render(null));
  await act(async () => root.render(<Probe />));
  expect(container.textContent).toBe(`rnd_sdr_${head}_later`);
  expect(spy).toHaveBeenCalledTimes(2);
});

it("coalesces concurrent refreshFullRenders with matching context/settings/generation and keeps fullRenderKeys cleared", async () => {
  const head = baseProject.head!;
  const existing = { ...keysFor(baseProject, head), preview: "old-preview" };
  openStore(baseProject, baseTimeline, { fullRenderKeys: existing });
  const req = deferred<ReturnType<typeof answerFor>>();
  const spy = vi.spyOn(api, "renders").mockImplementationOnce(() => req.promise);

  const first = initialProject.refreshFullRenders();
  expect(useProjectStore.getState().current?.fullRenderKeys).toBeUndefined();
  const second = initialProject.refreshFullRenders();
  expect(second).toBe(first);
  expect(spy).toHaveBeenCalledExactlyOnceWith(PRJ, { kind: "full", version: "head" });

  // A generation bump while in flight prevents a third caller from coalescing onto the older lookup.
  noticePreviews({ type: "render.updated", projectId: PRJ, render: { ...baseFull, kind: "full" } });
  const req2 = deferred<ReturnType<typeof answerFor>>();
  spy.mockImplementationOnce(() => req2.promise);
  const third = initialProject.refreshFullRenders();
  expect(third).not.toBe(first);
  expect(spy).toHaveBeenCalledTimes(2);

  req.resolve(answerFor(baseProject, head, "_first"));
  await first;
  expect(useProjectStore.getState().current?.fullRenderKeys).toBeUndefined();

  req2.resolve(answerFor(baseProject, head, "_second"));
  await third;
  expect(useProjectStore.getState().current?.fullRenderKeys).toEqual(keysFor(baseProject, head));
  expect(useProjectStore.getState().current?.renders.map(r => r.id)).toContain(`rnd_sdr_${head}_second`);
});

it("seeds openingPreview with store marked used so cache reuses it after refreshFullRenders resolves", async () => {
  const head = baseProject.head!;
  const context = fullRenderContext(baseProject);
  openStore(baseProject, null);
  const spy = vi.spyOn(api, "renders").mockResolvedValueOnce(answerFor(baseProject, head, "_seeded"));

  await initialProject.refreshFullRenders();
  expect(spy).toHaveBeenCalledTimes(1);
  expect(hasPreviews(api, PRJ, "store")).toBe(false);
  expect(hasPreviews(api, PRJ, "cache")).toBe(true);
  expect(await takePreviews(api, PRJ, context, "store")).toBeUndefined();

  const cached = await takePreviews(api, PRJ, context, "cache");
  expect(cached?.renders.map(r => r.id)).toContain(`rnd_sdr_${head}_seeded`);
  expect(spy).toHaveBeenCalledTimes(1);
  expect(hasPreviews(api, PRJ, "cache")).toBe(false);
  expect(await takePreviews(api, PRJ, context, "cache")).toBeUndefined();
});

it("invalidates openingPreview and bumps generation on REST media playback updates before WS arrives", async () => {
  const head = baseProject.head!;
  const context = fullRenderContext(baseProject);
  const media = baseProject.media[0]!;
  openStore(baseProject, baseTimeline);

  // Seed a preview for the same fullRenderContext before calling setMediaAudioTrack.
  seedPreviews(api, PRJ, Promise.resolve(answerFor(baseProject, head, "_stale")), "store");
  const genBeforeTrack = previewGeneration();
  const trackReq = deferred<ReturnType<typeof answerFor>>();
  vi.spyOn(api, "setMediaAudioTrack").mockResolvedValue({ media: { ...media, audioTrack: 2 } } as never);
  const spy = vi.spyOn(api, "renders").mockImplementationOnce(() => trackReq.promise);

  await initialProject.setMediaAudioTrack(media.id, 2);
  expect(previewGeneration()).toBeGreaterThan(genBeforeTrack);
  expect(spy).toHaveBeenCalledTimes(1);
  trackReq.resolve(answerFor(baseProject, head, "_fresh_track"));
  const freshTrack = await takePreviews(api, PRJ, context, "cache");
  expect(freshTrack?.renders.map(r => r.id)).toContain(`rnd_sdr_${head}_fresh_track`);

  // Same for relinkMedia (path change) before WS arrives.
  const genBeforeRelink = previewGeneration();
  vi.spyOn(api, "relinkMedia").mockResolvedValue({ media: { ...media, audioTrack: 2, path: "/new/path.mov" } } as never);
  spy.mockResolvedValueOnce(answerFor(baseProject, head, "_fresh_relink"));
  await initialProject.relinkMedia(media.id, "/new/path.mov");
  expect(previewGeneration()).toBeGreaterThan(genBeforeRelink);
  const freshRelink = await takePreviews(api, PRJ, context, "cache");
  expect(freshRelink?.renders.map(r => r.id)).toContain(`rnd_sdr_${head}_fresh_relink`);

  // forgetOpenProject and deleteProject also clear previews and bump generation.
  seedPreviews(api, PRJ, Promise.resolve(answerFor(baseProject, head)), "store");
  const genBeforeForget = previewGeneration();
  forgetOpenProject();
  expect(previewGeneration()).toBeGreaterThan(genBeforeForget);
  expect(hasPreviews(api, PRJ, "cache")).toBe(false);

  // updateProject rename preserves previews, while settings change, switchBranch settings change, and full requestRender invalidate.
  openStore(baseProject, baseTimeline);
  seedPreviews(api, PRJ, Promise.resolve(answerFor(baseProject, head)), "store");
  const genBeforeRename = previewGeneration();
  vi.spyOn(api, "updateProject").mockResolvedValueOnce({ project: { ...baseProject, name: "Renamed" } });
  await initialProject.updateProject({ name: "Renamed" });
  expect(previewGeneration()).toBe(genBeforeRename);
  expect(hasPreviews(api, PRJ, "cache")).toBe(true);

  const resized: Project = { ...baseProject, name: "Renamed", settings: { ...baseProject.settings, width: 1280, height: 720 } };
  vi.spyOn(api, "updateProject").mockResolvedValueOnce({ project: resized });
  vi.spyOn(api, "branches").mockResolvedValue({ branches: [] } as never);
  await initialProject.updateProject({ settings: { width: 1280, height: 720 } });
  expect(previewGeneration()).toBeGreaterThan(genBeforeRename);
  expect(hasPreviews(api, PRJ, "cache")).toBe(false);

  seedPreviews(api, PRJ, Promise.resolve(answerFor(resized, head)), "store");
  const genBeforeRender = previewGeneration();
  vi.spyOn(api, "requestRender").mockResolvedValueOnce({ render: { ...baseFull, kind: "full", state: "queued" } });
  await initialProject.requestRender({ kind: "full" });
  expect(previewGeneration()).toBeGreaterThan(genBeforeRender);
  expect(hasPreviews(api, PRJ, "cache")).toBe(false);

  openStore(baseProject, baseTimeline);
  seedPreviews(api, PRJ, Promise.resolve(answerFor(baseProject, head)), "store");
  vi.spyOn(api, "deleteProject").mockResolvedValue(undefined as never);
  const genBeforeDelete = previewGeneration();
  await initialProject.deleteProject(PRJ);
  expect(previewGeneration()).toBeGreaterThan(genBeforeDelete);
  expect(hasPreviews(api, PRJ, "cache")).toBe(false);
});

it("updates previewGeneration and asked entry appropriately across noticePreviews events", async () => {
  const head = baseProject.head!;
  const media = baseProject.media[0]!;
  const context = fullRenderContext(baseProject);

  // seedPreviews ignores stale expectedGeneration.
  const staleGen = previewGeneration() - 1;
  seedPreviews(api, PRJ, Promise.resolve(answerFor(baseProject, head, "_ignored")), "store", staleGen);
  expect(hasPreviews(api, PRJ, "cache")).toBe(false);

  // Even without an active asked entry, invalidating events bump generation.
  const invalidating: WsEvent[] = [
    { type: "render.settings.updated" },
    { type: "render.updated", projectId: PRJ, render: { ...baseFull, kind: "full" } },
    { type: "media.updated", projectId: PRJ, media: { ...media, audioTrack: 2 } },
    { type: "media.removed", projectId: PRJ, mediaId: media.id },
  ];
  for (const ev of invalidating) {
    forgetPreviews();
    const before = previewGeneration();
    noticePreviews(ev);
    expect(previewGeneration(), ev.type).toBe(before + 1);
  }

  // Non-invalidating events leave both asked and generation intact.
  vi.spyOn(api, "renders").mockResolvedValue(answerFor(baseProject, head, "_kept"));
  askForPreviews(api, PRJ);
  const gen = previewGeneration();
  noticePreviews({ type: "project.updated", projectId: PRJ, project: { ...baseProject, name: "Renamed" } });
  noticePreviews({ type: "render.updated", projectId: PRJ, render: { ...baseFull, kind: "segment" } });
  noticePreviews({ type: "render.updated", projectId: PRJ, render: { ...baseFull, kind: "playback" } });
  expect(previewGeneration()).toBe(gen);
  expect(hasPreviews(api, PRJ, "cache")).toBe(true);

  // An invalidating event for another project bumps generation without dropping PRJ's asked entry.
  noticePreviews({ type: "render.updated", projectId: "prj_other", render: { ...baseFull, projectId: "prj_other", kind: "full" } });
  expect(previewGeneration()).toBe(gen + 1);
  expect(hasPreviews(api, PRJ, "cache")).toBe(true);
  expect((await takePreviews(api, PRJ, context, "cache"))?.renders.map(r => r.id)).toContain(`rnd_sdr_${head}_kept`);

  // render.settings.updated drops asked regardless of projectId.
  askForPreviews(api, PRJ);
  noticePreviews({ type: "render.settings.updated" });
  expect(hasPreviews(api, PRJ, "cache")).toBe(false);
});

it("drops stale refreshFullRenders reply when the linked-computer API client switches mid-flight", async () => {
  const head = baseProject.head!;
  openStore(baseProject, baseTimeline);
  const firstClient = api;
  const secondClient = Object.assign(Object.create(api), {
    renders: vi.fn().mockResolvedValue(answerFor(baseProject, head, "_peer")),
  });
  const pending = deferred<ReturnType<typeof answerFor>>();
  vi.spyOn(firstClient, "renders").mockImplementationOnce(() => pending.promise);

  const lookup = initialProject.refreshFullRenders();
  const apiGetter = vi.spyOn(client, "api", "get").mockReturnValue(secondClient);

  // Resolving the old client's reply must not populate the store.
  pending.resolve(answerFor(baseProject, head, "_local_stale"));
  await lookup;
  expect(useProjectStore.getState().current?.fullRenderKeys).toBeUndefined();
  expect(useProjectStore.getState().current?.renders).toEqual([]);

  // The new client fetches its own answer and does not reuse the old client's preview entry.
  await initialProject.refreshFullRenders();
  expect(secondClient.renders).toHaveBeenCalledTimes(1);
  expect(useProjectStore.getState().current?.renders.map(r => r.id)).toContain(`rnd_sdr_${head}_peer`);

  // Switching away while refreshFullRenders is awaiting takePreviews skips the fallback client.renders call.
  apiGetter.mockReturnValue(firstClient);
  openStore(baseProject, baseTimeline);
  const early = deferred<ReturnType<typeof answerFor>>();
  const firstSpy = vi.mocked(firstClient.renders);
  firstSpy.mockReset().mockImplementationOnce(() => early.promise);
  askForPreviews(firstClient, PRJ);
  const awaitingEarly = initialProject.refreshFullRenders();
  apiGetter.mockReturnValue(secondClient);
  early.resolve(answerFor(baseProject, "ver_other"));
  await awaitingEarly;
  expect(firstSpy).toHaveBeenCalledTimes(1);
  expect(secondClient.renders).toHaveBeenCalledTimes(1);
  apiGetter.mockRestore();
});

it("reuses lastOpenRef across hdrPreview/automatic flips, bypasses cache on reconnect, and never coalesces differing versions", async () => {
  const v1 = baseProject.head!;
  const v2 = "ver_v2_playing";
  openStore(baseProject, baseTimeline);

  let start!: () => void;
  function Probe({ project = baseProject, version = v1, hdrPreview = false, automatic = false }: {
    project?: Project; version?: string; hdrPreview?: boolean; automatic?: boolean;
  }) {
    const { cache, startCache } = usePlaybackCache(project, { version, hdrPreview, automatic });
    start = startCache;
    return <output>{cache ? `${cache.state}:${cache.renderId ?? cache.progress ?? ""}` : "unknown"}</output>;
  }

  // In-flight flip (hdrPreview false -> true while api.renders is still pending).
  const firstReq = deferred<ReturnType<typeof answerFor>>();
  const spy = vi.spyOn(api, "renders").mockImplementationOnce(() => firstReq.promise);
  await act(async () => root.render(<Probe hdrPreview={false} automatic={false} />));
  expect(spy).toHaveBeenCalledTimes(1);
  await act(async () => root.render(<Probe hdrPreview={true} automatic={true} />));
  expect(spy).toHaveBeenCalledTimes(1);
  await act(async () => { firstReq.resolve(answerFor(baseProject, v1)); });
  expect(container.textContent).toBe(`ready:rnd_hdr_${v1}`);

  // Resolved flip back to SDR and automatic toggle within PREVIEW_FRESH_MS.
  await act(async () => root.render(<Probe hdrPreview={false} automatic={true} />));
  expect(container.textContent).toBe(`ready:rnd_sdr_${v1}`);
  await act(async () => root.render(<Probe hdrPreview={false} automatic={false} />));
  expect(container.textContent).toBe(`ready:rnd_sdr_${v1}`);
  expect(spy).toHaveBeenCalledTimes(1);

  // Expiry past PREVIEW_FRESH_MS triggers a fresh fetch.
  vi.advanceTimersByTime(PREVIEW_FRESH_MS + 1);
  spy.mockResolvedValueOnce(answerFor(baseProject, v1, "_expired"));
  await act(async () => root.render(<Probe hdrPreview={true} automatic={false} />));
  expect(container.textContent).toBe(`ready:rnd_hdr_${v1}_expired`);
  expect(spy).toHaveBeenCalledTimes(2);

  // Reconnect bypasses BOTH takePreviews and lastOpenRef.
  const caching: Render = { ...baseFull, id: "rnd_caching", projectId: PRJ, version: v1, key: keysFor(baseProject, v1).preview, state: "running", progress: 0.4 };
  noticePreviews({ type: "render.updated", projectId: PRJ, render: { ...baseFull, kind: "full" } });
  spy.mockResolvedValueOnce({ fullRenderKeys: keysFor(baseProject, v1), renders: [caching] });
  await act(async () => root.render(<Probe hdrPreview={false} automatic={false} />));
  expect(container.textContent).toBe("caching:0.4");
  expect(spy).toHaveBeenCalledTimes(3);

  // Even if an opening preview is seeded right before reconnect, reconnect ignores it.
  seedPreviews(api, PRJ, Promise.resolve(answerFor(baseProject, v1, "_stale_before_reconnect")), "store");
  spy.mockResolvedValueOnce(answerFor(baseProject, v1, "_after_reconnect"));
  await act(async () => { window.dispatchEvent(new Event("scarlet:reconnected")); });
  expect(container.textContent).toBe(`ready:rnd_sdr_${v1}_after_reconnect`);
  expect(spy).toHaveBeenCalledTimes(4);

  // Reconnect also clears the pre-reconnect opening preview so a later flip uses the fresh post-reconnect answer.
  await act(async () => root.render(<Probe hdrPreview={true} automatic={false} />));
  expect(container.textContent).toBe(`ready:rnd_hdr_${v1}_after_reconnect`);
  expect(spy).toHaveBeenCalledTimes(4);

  // Starting a manual render clears both lastOpenRef and openingPreview so a subsequent flip fetches fresh data.
  seedPreviews(api, PRJ, Promise.resolve(answerFor(baseProject, v1, "_stale_before_manual")), "store");
  vi.spyOn(api, "requestRender").mockResolvedValueOnce({ render: { ...caching, id: "rnd_manual", state: "done" } });
  await act(async () => start());
  spy.mockResolvedValueOnce(answerFor(baseProject, v1, "_post_manual"));
  await act(async () => root.render(<Probe hdrPreview={false} automatic={false} />));
  expect(container.textContent).toBe(`ready:rnd_sdr_${v1}_post_manual`);
  expect(spy).toHaveBeenCalledTimes(5);

  // While playing and head advances to v2, a hook still on v1 does not coalesce with v2's preview.
  const v2Project: Project = { ...baseProject, head: v2 };
  noticePreviews({ type: "render.updated", projectId: PRJ, render: { ...baseFull, kind: "full" } });
  seedPreviews(api, PRJ, Promise.resolve(answerFor(v2Project, v2, "_v2")), "store");
  spy.mockResolvedValueOnce(answerFor(baseProject, v1, "_v1_fresh"));
  await act(async () => root.render(<Probe project={v2Project} version={v1} hdrPreview={true} automatic={false} />));
  expect(container.textContent).toBe(`ready:rnd_hdr_${v1}_v1_fresh`);
  expect(spy).toHaveBeenCalledTimes(6);
  // v2's entry remains untouched for when playback catches up to v2.
  expect(hasPreviews(api, PRJ, "cache")).toBe(true);
  expect((await takePreviews(api, PRJ, fullRenderContext(v2Project), "cache"))?.renders.map(r => r.id)).toContain(`rnd_sdr_${v2}_v2`);
});

it("issues a single api.renders call per transition across fresh open, HDR resolution, paused head change, and settings/media changes", async () => {
  const sdrProject: Project = { ...baseProject, media: baseProject.media.map(m => ({ ...m, color: {} })) };
  const hdrProject: Project = {
    ...baseProject,
    media: baseProject.media.map((m, i) => i === 0 ? { ...m, color: { hdr: "hlg" as const } } : m),
  };
  const v1 = baseProject.head!;
  const v2 = "ver_v2_paused";
  let lastCache: ReturnType<typeof useMonitorCache> | undefined;

  function WorkspaceHarness() {
    const current = useProjectStore(s => s.current);
    const shown = useShownCut();
    if (!current) return null;
    return <InnerHarness current={current} head={shown.head} timeline={shown.timeline} />;
  }
  function InnerHarness({ current, head, timeline }: {
    current: NonNullable<ReturnType<typeof useProjectStore.getState>["current"]>;
    head: string | null;
    timeline: Timeline | null;
  }) {
    const hasCut = !!head && !!timeline && timelineDuration(timeline) > 0;
    lastCache = useMonitorCache(current.project, current.media, hasCut && timeline?.version === head ? timeline : undefined, {
      version: hasCut && timeline?.version === head ? timeline.version : undefined,
      automatic: true,
      settingsRevision: current.renderSettingsRevision,
    });
    return <Player autoPlaySource={false} cut hidden={false} active onRejectOriginal={() => {}} onMedia={() => {}} />;
  }

  // 1. Fresh open (SDR): 1 call.
  stubWorkspaceSideEffects(sdrProject, baseTimeline);
  const spy = vi.spyOn(api, "renders").mockResolvedValue(answerFor(sdrProject, v1));
  await act(async () => { await initialProject.load(PRJ); });
  await act(async () => root.render(<WorkspaceHarness />));
  await flush();
  expect(spy).toHaveBeenCalledTimes(1);
  expect(lastCache?.cache?.renderId).toBe(`rnd_sdr_${v1}`);
  expect(useProjectStore.getState().current?.fullRenderKeys).toEqual(keysFor(sdrProject, v1));

  // 2a. Fresh open (HDR display, decodingInfo resolves after early renders): 1 call.
  await act(async () => root.render(null));
  useProjectStore.setState(initialProject, true);
  const hdrScreen = Object.assign(new EventTarget(), { matches: true }) as unknown as MediaQueryList;
  vi.stubGlobal("matchMedia", (q: string) => q.startsWith("(video-") ? { matches: false } : hdrScreen);
  vi.spyOn(HTMLMediaElement.prototype, "canPlayType").mockReturnValue("probably");
  const decode = deferred<{ supported: boolean; smooth: boolean }>();
  vi.stubGlobal("navigator", { mediaCapabilities: { decodingInfo: () => decode.promise } });
  vi.mocked(api.workspace).mockResolvedValue({ project: hdrProject, timeline: baseTimeline });
  spy.mockReset().mockResolvedValue(answerFor(hdrProject, v1));
  await act(async () => { await initialProject.load(PRJ); });
  await act(async () => root.render(<WorkspaceHarness />));
  await flush();
  await act(async () => { decode.resolve({ supported: true, smooth: true }); });
  await flush();
  expect(spy).toHaveBeenCalledTimes(1);
  expect(lastCache?.hdr?.enabled).toBe(true);
  expect(lastCache?.cache?.renderId).toBe(`rnd_hdr_${v1}`);

  // 2b. Fresh open (HDR display, decodingInfo resolves while early renders is in flight): 1 call.
  await act(async () => root.render(null));
  useProjectStore.setState(initialProject, true);
  const early = deferred<ReturnType<typeof answerFor>>();
  vi.stubGlobal("navigator", { mediaCapabilities: { decodingInfo: async () => ({ supported: true, smooth: true }) } });
  spy.mockReset().mockImplementationOnce(() => early.promise).mockResolvedValue(answerFor(hdrProject, v1));
  await act(async () => { await initialProject.load(PRJ); });
  await act(async () => root.render(<WorkspaceHarness />));
  await flush();
  await act(async () => { early.resolve(answerFor(hdrProject, v1)); });
  await flush();
  expect(spy).toHaveBeenCalledTimes(1);
  expect(lastCache?.hdr?.enabled).toBe(true);
  expect(lastCache?.cache?.renderId).toBe(`rnd_hdr_${v1}`);

  // 2c. Fresh open (HDR timeline on SDR display, automatic false -> true): 1 call.
  await act(async () => root.render(null));
  useProjectStore.setState(initialProject, true);
  const sdrScreen = Object.assign(new EventTarget(), { matches: false }) as unknown as MediaQueryList;
  vi.stubGlobal("matchMedia", (q: string) => q.startsWith("(video-") ? { matches: false } : sdrScreen);
  spy.mockReset().mockResolvedValue(answerFor(hdrProject, v1));
  await act(async () => { await initialProject.load(PRJ); });
  await act(async () => root.render(<WorkspaceHarness />));
  await flush();
  expect(spy).toHaveBeenCalledTimes(1);
  expect(lastCache?.hdr?.enabled).toBe(false);
  expect(lastCache?.cache?.renderId).toBe(`rnd_sdr_${v1}`);

  // 3. Paused head change (refreshFullRenders resolves before workspace timeline returns): 1 call.
  await act(async () => root.render(null));
  useProjectStore.setState(initialProject, true);
  vi.mocked(api.workspace).mockResolvedValueOnce({ project: sdrProject, timeline: baseTimeline });
  spy.mockReset().mockResolvedValue(answerFor(sdrProject, v1));
  await act(async () => { await initialProject.load(PRJ); });
  await act(async () => root.render(<WorkspaceHarness />));
  await flush();
  spy.mockClear();

  const sdrV2: Project = { ...sdrProject, head: v2 };
  const tlV2: Timeline = { ...baseTimeline, version: v2 };
  const ws = deferred<{ project: Project; timeline: Timeline }>();
  vi.mocked(api.workspace).mockImplementationOnce(() => ws.promise);
  spy.mockResolvedValue(answerFor(sdrV2, v2));
  await act(async () => { initialProject.applyEvent({ type: "project.updated", projectId: PRJ, project: sdrV2 }); });
  await flush();
  expect(spy).toHaveBeenCalledTimes(1);
  await act(async () => { ws.resolve({ project: sdrV2, timeline: tlV2 }); });
  await flush();
  expect(spy).toHaveBeenCalledTimes(1);
  expect(lastCache?.cache?.renderId).toBe(`rnd_sdr_${v2}`);

  // 4a. render.settings.updated with Player historyRevision change while in flight: 1 call.
  const settingsReq = deferred<ReturnType<typeof answerFor>>();
  spy.mockReset().mockImplementationOnce(() => settingsReq.promise).mockResolvedValue(answerFor(sdrV2, v2, "_s"));
  await act(async () => { initialProject.applyEvent({ type: "render.settings.updated" }); });
  await flush();
  await act(async () => {
    useProjectStore.setState(s => ({ current: s.current ? { ...s.current, historyRevision: (s.current.historyRevision ?? 0) + 1 } : null }));
  });
  await flush();
  await act(async () => { settingsReq.resolve(answerFor(sdrV2, v2, "_s")); });
  await flush();
  expect(spy).toHaveBeenCalledTimes(1);
  expect(lastCache?.cache?.renderId).toBe(`rnd_sdr_${v2}_s`);

  // 4b. project.updated settings resize (HDR display, re-triggering useHdrSupport): 1 call.
  vi.stubGlobal("matchMedia", (q: string) => q.startsWith("(video-") ? { matches: false } : hdrScreen);
  const hdrResized: Project = {
    ...hdrProject,
    head: v2,
    settings: { ...hdrProject.settings, width: 1280, height: 720 },
  };
  await act(async () => {
    useProjectStore.setState(s => ({ current: s.current ? { ...s.current, media: hdrProject.media } : null }));
  });
  await flush();
  const resizeReq = deferred<ReturnType<typeof answerFor>>();
  spy.mockReset().mockImplementationOnce(() => resizeReq.promise).mockResolvedValue(answerFor(hdrResized, v2, "_r"));
  await act(async () => { initialProject.applyEvent({ type: "project.updated", projectId: PRJ, project: hdrResized }); });
  await flush();
  await act(async () => { resizeReq.resolve(answerFor(hdrResized, v2, "_r")); });
  await flush();
  expect(spy).toHaveBeenCalledTimes(1);
  expect(lastCache?.hdr?.enabled).toBe(true);
  expect(lastCache?.cache?.renderId).toBe(`rnd_hdr_${v2}_r`);

  // 4c. REST setMediaAudioTrack change: 1 call.
  spy.mockReset().mockResolvedValue(answerFor(hdrResized, v2, "_m"));
  const updatedMedia: MediaAsset = { ...hdrResized.media[0]!, audioTrack: 2 };
  vi.spyOn(api, "setMediaAudioTrack").mockResolvedValue({ media: updatedMedia } as never);
  await act(async () => { await initialProject.setMediaAudioTrack(updatedMedia.id, 2); });
  await flush();
  expect(spy).toHaveBeenCalledTimes(1);
  expect(lastCache?.cache?.renderId).toBe(`rnd_hdr_${v2}_m`);
});
