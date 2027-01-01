import { useEffect, useRef, useState } from "react";
import { fullRenderContext, ScarletApiError, type PlaybackCacheStatus, type Render } from "@scarlet/shared";
import type { Project } from "@scarlet/timeline";
import { activeDevice, api } from "../../lib/client";
import { forgetPreviews, hasPreviews, PREVIEW_FRESH_MS, previewGeneration, takePreviews, type Previews } from "../../stores/openingPreview";
import { selectHeadRender, selectRender, useProjectStore } from "../../stores/project";
import { useUiStore } from "../../stores/ui";
import { renderCompletion } from "../../lib/renderCompletion";
import { errorName } from "../../lib/appLog";
import { playbackLog } from "../../lib/playbackLog";

/** How often a caching render is read back while the socket reports it anyway. */
const SOCKET_POLL_MS = 15_000;

interface Cache extends PlaybackCacheStatus {
  url?: string;
  renderId?: string;
  /** A confirmed running preview, distinct from a queued job or a pending request. */
  rendering?: boolean;
}

function renderStatus(render?: Render, hdrPreview = false): Cache {
  if (render && !!render.hdrPreview !== hdrPreview) return { state: "failed" };
  if (!render || render.state === "cancelled") return { state: "uncached" };
  if (render.state === "done") return { state: "ready", url: api.renderFileUrl(render.id), renderId: render.id };
  if (render.state === "failed") return { state: "failed" };
  return { state: "caching", progress: render.progress, rendering: render.state === "running" };
}

export function usePlaybackCache(project: Project, { version, mediaId, automatic = false, settingsRevision = 0, hdrPreview = false }: {
  hdrPreview?: boolean; version?: string; mediaId?: string; automatic?: boolean; settingsRevision?: number;
}) {
  const id = project.id;
  const sourceRevision = useProjectStore(s => mediaId && s.current?.id === id ? s.current.sourcePreviewRevisions?.[mediaId] : undefined);
  const key = mediaId ? JSON.stringify([id, mediaId, settingsRevision]) : version ? (hdrPreview ? "hdr:" : "") + settingsRevision + fullRenderContext({ ...project, head: version }) : "";
  // A returning tab already knows its finished movie. Open that file directly instead of
  // starting a stream and swapping players as soon as the fresh lookup below confirms it.
  const [result, setResult] = useState<{ key: string; cache: Cache } | undefined>(() => {
    if (!automatic || !version || mediaId || hdrPreview || version !== project.head) return;
    const current = useProjectStore.getState().current;
    if (current?.id !== id || (current.renderSettingsRevision ?? 0) !== settingsRevision) return;
    const render = selectHeadRender({ ...current, project }, "preview");
    if (render?.state === "done" && !render.hdrPreview) return { key, cache: renderStatus(render) };
  });
  const start = useRef<() => void>(() => {});
  type OpenKey = {
    client: typeof api;
    id: string;
    version: string;
    context: string;
    settingsRevision: number;
    storeSettingsRevision: number | undefined;
    generation: number;
  };
  const lastOpenRef = useRef<(OpenKey & { at: number; answer: Previews }) | undefined>(undefined);
  const pendingOpenRef = useRef<(OpenKey & { promise: Promise<Previews> }) | undefined>(undefined);
  useEffect(() => {
    if (!key) return;
    let live = true, generation = 0;
    let reconnectDelay = 1200;
    let waiting: AbortController | undefined;
    let timer: ReturnType<typeof setTimeout>;
    const owner = automatic ? crypto.randomUUID() : undefined;
    let ownedId: string | undefined;
    const release = (renderId: string) => { if (owner) void api.releaseRender(renderId, owner).catch(() => {}); };
    // One line each time the cache changes state (found ready, started, ready, failed), never for each poll or percent.
    let shownState: Cache["state"] | undefined, preparing = 0;
    const note = (cache: Cache, how: string, renderId?: string) => {
      if (cache.state === shownState) return;
      shownState = cache.state;
      playbackLog(cache.state === "failed" ? "cache failed" : "cache", { state: cache.state, how, project: id, media: mediaId, render: renderId,
        ms: preparing && cache.state !== "caching" ? Math.round(performance.now() - preparing) : undefined }, "cache");
    };
    // Keep listening to a known job while the engine answers a claim or poll. A linked computer
    // can send newer progress (or finish entirely) before its earlier reply reaches the player.
    async function readPreview(pendingId: string | undefined, request: () => Promise<{ render: Render }>) {
      if (!pendingId) return (await request()).render;
      const controller = new AbortController();
      waiting = controller;
      let latest: Render | undefined;
      const off = useProjectStore.subscribe(({ current }, previous) => {
        if (current?.id !== id || current.renders === previous.current?.renders) return;
        const next = selectRender(current, pendingId);
        if (!next || next === selectRender(previous.current, pendingId)) return;
        latest = next;
        setResult({ key, cache: renderStatus(next, hdrPreview) });
      });
      controller.signal.addEventListener("abort", off, { once: true });
      try {
        const { render } = await request();
        return latest?.id === render.id && (render.state === "running" || render.state === "queued") ? latest : render;
      } catch (error) {
        if (latest && latest.state !== "running" && latest.state !== "queued") return latest;
        throw error;
      } finally {
        controller.abort();
      }
    }
    async function read(action: "open" | "automatic" | "manual" | "poll", pendingId?: string, allowCache = action === "open") {
      const sequence = ++generation;
      waiting?.abort();
      clearTimeout(timer);
      const prepare = action === "automatic" || action === "manual";
      if (!allowCache || (!mediaId && prepare)) {
        lastOpenRef.current = undefined;
        pendingOpenRef.current = undefined;
        if (!mediaId && prepare) forgetPreviews();
      }
      if (prepare) {
        // Taking ownership of a preview already running on open mustn't blink its progress off.
        setResult(previous => previous?.key === key && previous.cache.rendering ? previous : { key, cache: { state: "caching" } });
        preparing ||= performance.now();
      }
      try {
        let cache: Cache;
        if (mediaId) {
          const status = await api.sourceCache(mediaId, prepare);
          cache = status.state === "ready" ? { ...status, url: api.sourceCacheUrl(mediaId, status.fileKey) } : status;
        } else if (pendingId && !prepare) {
          const renderId = pendingId;
          cache = renderStatus(await readPreview(renderId, () => api.render(renderId)), hdrPreview);
        } else if (prepare) {
          const render = await readPreview(pendingId, () => api.requestRender(id, { version, kind: "full", quality: "preview",
            ...(hdrPreview && { hdrPreview: true }), ...(action === "automatic" ? { owner } : {}) }));
          pendingId = render.id;
          if (action === "automatic" && (render.state === "running" || render.state === "queued")) {
            if (!live) { release(render.id); return; }
            ownedId = render.id;
          }
          cache = renderStatus(render, hdrPreview);
        } else {
          const client = api;
          const context = version ? fullRenderContext({ ...project, head: version }) : "";
          const storeRevision = () => {
            const current = useProjectStore.getState().current;
            return current?.id === id ? current.renderSettingsRevision ?? 0 : undefined;
          };
          const matchesOpen = (entry: OpenKey | undefined, entryClient: typeof api, entryGen: number, entryStoreRev: number | undefined) =>
            Boolean(entry && entry.client === entryClient && entry.id === id && entry.version === version &&
              entry.context === context && entry.settingsRevision === settingsRevision &&
              entry.storeSettingsRevision === entryStoreRev && entry.generation === entryGen);
          const gen = previewGeneration();
          const storeSettingsRevision = storeRevision();
          const cached = allowCache && version && matchesOpen(lastOpenRef.current, client, gen, storeSettingsRevision) &&
            performance.now() - lastOpenRef.current!.at <= PREVIEW_FRESH_MS ? lastOpenRef.current : undefined;
          let response: Previews | undefined = cached?.answer;
          if (!response && allowCache && version && hasPreviews(client, id, "cache")) {
            response = await takePreviews(client, id, context, "cache", () => live && sequence === generation);
            if (!live || sequence !== generation) return;
            if (response && previewGeneration() === gen && storeRevision() === storeSettingsRevision && client === api) {
              lastOpenRef.current = { client, id, version, context, settingsRevision, storeSettingsRevision, generation: gen, at: performance.now(), answer: response };
            }
          }
          if (!response) {
            const lookupClient = api;
            const lookupGen = previewGeneration();
            const lookupStoreRev = storeRevision();
            const inFlight = allowCache && version && matchesOpen(pendingOpenRef.current, lookupClient, lookupGen, lookupStoreRev)
              ? pendingOpenRef.current : undefined;
            let pending: Promise<Previews>;
            if (inFlight) {
              pending = inFlight.promise;
            } else {
              pending = lookupClient.renders(id, { kind: "full", version });
              if (action === "open" && version) {
                const tracked = { client: lookupClient, id, version, context, settingsRevision, storeSettingsRevision: lookupStoreRev, generation: lookupGen, promise: pending };
                pendingOpenRef.current = tracked;
                void pending.then(answer => {
                  if (pendingOpenRef.current !== tracked) return;
                  pendingOpenRef.current = undefined;
                  if (answer.fullRenderKeys?.context === context && previewGeneration() === lookupGen && storeRevision() === lookupStoreRev && lookupClient === api) {
                    lastOpenRef.current = { client: lookupClient, id, version, context, settingsRevision, storeSettingsRevision: lookupStoreRev, generation: lookupGen, at: performance.now(), answer };
                  }
                }, () => {
                  if (pendingOpenRef.current === tracked) pendingOpenRef.current = undefined;
                });
              }
            }
            response = await pending;
            if (!live || sequence !== generation) return;
          }
          const { renders, fullRenderKeys } = response;
          const expected = hdrPreview ? fullRenderKeys?.hdrPreview : fullRenderKeys?.preview;
          const matches = renders.filter(r => r.key === expected && r.state !== "cancelled");
          const render = matches.find(r => r.state === "done") ?? matches.find(r => r.state !== "failed") ?? matches[0];
          cache = renderStatus(render, hdrPreview);
          pendingId = render?.id;
        }
        if (!live || sequence !== generation) return;
        reconnectDelay = 1200;
        note(cache, action, pendingId);
        if (ownedId === pendingId && cache.state !== "caching") ownedId = undefined;
        const needsPreparation = action === "open" ? cache.state !== "ready"
          : action === "poll" && mediaId && cache.state === "uncached";
        const prepareSoon = !project.mediaPaused && automatic && needsPreparation;
        setResult({ key, cache: prepareSoon && cache.state === "failed" ? { state: "uncached" } : cache });
        if (!prepareSoon && cache.state !== "caching") return;

        // Debounce speculative work on cut switches. If a known job finishes
        // during that grace period, use it immediately without requesting it again.
        const delay = prepareSoon ? 750 : 1200;
        const resume = () => read(prepareSoon ? "automatic" : "poll", pendingId);
        if (!pendingId || mediaId || cache.state !== "caching") {
          timer = setTimeout(() => void resume(), delay);
          return;
        }
        waiting = new AbortController();
        // The socket brings the render's progress and its end, so with it open, ask the engine only now and then
        // in case an event was missed. Re-render only when the whole percent moves.
        const socketOpen = useUiStore.getState().wsStatus === "open";
        let shown = cache.rendering ? Math.floor((cache.progress ?? 0) * 100) : undefined;
        const completed = await renderCompletion(id, pendingId, prepareSoon || !socketOpen ? delay : SOCKET_POLL_MS, waiting.signal, render => {
          if (!live || sequence !== generation) return;
          const percent = render.state === "running" ? Math.floor(render.progress * 100) : undefined;
          if (percent === shown) return;
          shown = percent;
          setResult({ key, cache: renderStatus(render, hdrPreview) });
        });
        if (!live || sequence !== generation) return;
        if (!completed || (prepareSoon && completed.state !== "done")) {
          // A retry may still need a preview, but the previous job has stopped.
          if (completed) setResult(undefined);
          void resume();
          return;
        }
        ownedId = undefined;
        const done = renderStatus(completed, hdrPreview);
        note(done, action, completed.id);
        setResult({ key, cache: done });
      } catch (error) {
        if (!live || sequence !== generation) return;
        const transient = error instanceof TypeError
          || (error instanceof ScarletApiError && (error.status === 502 || error.status === 503 || error.status === 504));
        if (action === "poll" && activeDevice && error instanceof ScarletApiError &&
            error.code === "device_offline" && useUiStore.getState().wsStatus !== "open") {
          // Reopening the connection refreshes this pending job. Keep its last progress until then.
          return;
        }
        if (action === "poll" && transient) {
          // A dropped connection need not discard a render the engine is still writing.
          playbackLog("cache retry", { project: id, render: pendingId, delay: reconnectDelay }, "cache-retry");
          timer = setTimeout(() => void read("poll", pendingId), reconnectDelay);
          reconnectDelay = Math.min(8000, reconnectDelay * 2);
        } else {
          playbackLog("cache read-failed", { how: action, project: id, media: mediaId, render: pendingId, name: errorName(error) });
          shownState = "failed";
          setResult({ key, cache: { state: "failed" } });
        }
      }
    }
    const onReconnected = () => {
      if (!live) return;
      lastOpenRef.current = undefined;
      pendingOpenRef.current = undefined;
      forgetPreviews();
      if (shownState === "failed" || shownState === "caching") {
        reconnectDelay = 1200;
        void read("open", undefined, false);
      }
    };
    window.addEventListener("scarlet:reconnected", onReconnected);
    start.current = () => { void read("manual"); };
    void read("open");
    return () => {
      live = false;
      window.removeEventListener("scarlet:reconnected", onReconnected);
      waiting?.abort();
      clearTimeout(timer);
      if (ownedId) release(ownedId);
      start.current = () => {};
    };
  }, [key, id, version, mediaId, sourceRevision, settingsRevision, automatic, project.mediaPaused, hdrPreview]);
  const cache = result?.key === key ? result.cache : undefined;
  return { cache, startCache: () => start.current() };
}
