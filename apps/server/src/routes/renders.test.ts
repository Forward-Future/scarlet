import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs, { copyFileSync, createReadStream, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { Agent, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { serve } from "@hono/node-server";
import { resolveFfprobe, resolveFontFile, spawnStats } from "@scarlet/render";
import { applyOps, createProject, makeMediaClip, planPlaybackSegments, timelineFromKeepRanges, type MediaClip, type Project } from "@scarlet/timeline";
import type { Render, RenderFileInfo } from "@scarlet/shared";
import { createApp, type ScarletApp } from "../app.js";
import { frameKey } from "./renders.js";
import { accessToken } from "../auth.js";
import { FFMPEG } from "../render/ffmpeg.js";
import { scarletRenderAdapter } from "../render/scarletRender.js";
import * as machine from "../services/machine.js";
import { waitForPlayback } from "../services/playback.js";
import { storeVersion } from "../services/timeline.js";
import { importTransitionPack, setLinkedTransition } from "../services/transitions.js";

let directory: string;
let workspace: ScarletApp;
let project: Project;
let version: string;
let fails = false;
// The loudness measurement fails when a test says so, as an ffmpeg that can't read the sound would.
const loudness = vi.hoisted(() => ({ fails: false }));
vi.mock("../render/loudness.js", async real => {
  const actual = await real<typeof import("../render/loudness.js")>();
  return {
    ...actual,
    measuredLoudness: (...args: Parameters<typeof actual.measuredLoudness>) =>
      loudness.fails ? Promise.reject(new Error("ffmpeg ebur128 exited with 1")) : actual.measuredLoudness(...args),
    measuredSoundLevels: (...args: Parameters<typeof actual.measuredSoundLevels>) =>
      loudness.fails ? Promise.reject(new Error("ffmpeg sound-levels exited with 1")) : actual.measuredSoundLevels(...args),
  };
});

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "scarlet-render-routes-test-"));
  fails = false;
  // Isolate from the host's live memory and the initial async macOS memory probe.
  vi.spyOn(machine, "effectiveRenderLimits").mockReturnValue({ concurrency: 2, burst: 0, lowMemory: false });
  loudness.fails = false;
  workspace = createApp({
    dataDir: directory, skillsSeedDir: join(directory, "empty-seed"), env: {}, log: () => {},
    render: {
      ...scarletRenderAdapter,
      // A real file, so there is something to measure: two seconds of 160x90 picture at 25 fps with mono sound.
      async renderRange(_project, _timeline, _range, file) {
        if (fails) throw new Error("ffmpeg exited with code 1");
        execFileSync(FFMPEG, ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=size=160x90:rate=25:duration=2",
          "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=2", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-ac", "1", "-y", file]);
      },
    },
  });
  const { ctx } = workspace;
  project = ctx.repos.projects.insert(createProject("Renders"));
  ctx.repos.projects.putMedia(project.id, { id: "camera", kind: "video", name: "Camera", path: "camera.mp4", duration: 30, hasAudio: true }, "ready");
  version = storeVersion(ctx, project.id, timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 30 }]), { parent: null }).version;
});
afterEach(async () => {
  if (!workspace.ctx.shutdown.aborted) await workspace.ctx.close();
  vi.restoreAllMocks();
  rmSync(directory, { recursive: true, force: true });
});

const settle = async () => { while (workspace.ctx.pending.size) await Promise.allSettled([...workspace.ctx.pending]); };
async function read(path: string) {
  const res = await workspace.app.request("/api" + path, { headers: { Authorization: `Bearer ${accessToken(workspace.ctx)}` } });
  return { status: res.status, body: await res.json() as { render: Render; fileInfo?: RenderFileInfo; error?: { code: string; message: string } } };
}
const section = () => workspace.ctx.renders.request({ projectId: project.id, version, kind: "segment", quality: "delivery", range: { start: 1, end: 3 } });

function prepare(times: unknown, signal?: AbortSignal, savedVersion = version) {
  return workspace.app.request(`/api/projects/${project.id}/versions/${savedVersion}/prepare-playback`, {
    method: "POST", headers: { Authorization: `Bearer ${accessToken(workspace.ctx)}`, "Content-Type": "application/json" },
    body: JSON.stringify({ times }), signal,
  });
}

it("prepares only the requested canonical fragments of the saved cut and reuses them on Play", async () => {
  const { ctx } = workspace;
  const timeline = ctx.repos.versions.get(project.id, version)!.timeline;
  const ranges = planPlaybackSegments(project, timeline);
  const [first, next] = ranges;
  const newHead = storeVersion(ctx, project.id, timelineFromKeepRanges(project.id, "camera", [{ start: 2, end: 12 }]), { parent: version });
  ctx.repos.projects.update(project.id, { head: newHead.version });
  const encode = vi.spyOn(ctx.render, "renderPlaybackSegment").mockImplementation(async (_p, _t, _r, _c, file) => { writeFileSync(file, "fragment"); });
  const response = await prepare([next!.start, 0, first!.end / 2]);
  expect(response.status).toBe(204);
  expect(response.headers.has("X-Scarlet-Playback-Deferred")).toBe(false);
  expect(await response.text()).toBe("");
  expect(encode.mock.calls.map(([, t, range]) => [t.version, range])).toEqual([[version, next], [version, first]]);
  const playback = await workspace.app.request(`/api/projects/${project.id}/renders?wait=1`, {
    method: "POST", headers: { Authorization: `Bearer ${accessToken(ctx)}`, "Content-Type": "application/json" },
    body: JSON.stringify({ kind: "playback", quality: "preview", version, range: first }),
  });
  expect(await playback.text()).toBe("fragment");
  expect(encode).toHaveBeenCalledTimes(2);
});

it("skips the next poll when a preview finishes before its reader subscribes", async () => {
  const { ctx } = workspace;
  vi.spyOn(ctx.render, "renderPlaybackSegment").mockImplementation(async (_p, _t, _r, _c, file) => { writeFileSync(file, "fragment"); });
  const queued = ctx.renders.request({ projectId: project.id, version, kind: "playback", quality: "preview", range: { start: 0, end: 4 } });
  await settle();
  const done = ctx.repos.renders.get(queued.id)!;
  expect(done.state).toBe("done");
  const controller = new AbortController();
  const file = waitForPlayback(ctx, queued, controller.signal);
  controller.abort();
  expect(await file).toBe(join(ctx.paths.renders(project.id), done.path!));
});

it("shares the section plan and sound checks while switching between review versions", async () => {
  const { ctx } = workspace;
  const versions = Array.from({ length: 10 }, (_, start) => {
    const timeline = timelineFromKeepRanges(project.id, "camera", [{ start, end: 30 }]);
    timeline.audioEffects = [{ type: "loudnorm", enabled: true, params: { i: -16 } }];
    return storeVersion(ctx, project.id, timeline, { parent: version }).version;
  });
  vi.spyOn(ctx.render, "renderPlaybackSegment").mockImplementation(async (_p, _t, _r, _c, file) => { writeFileSync(file, "fragment"); });
  const render = await import("@scarlet/render");
  vi.spyOn(render, "loudnessReady").mockResolvedValue(true);
  const digest = vi.spyOn(render, "segmentKey");
  const readVersion = vi.spyOn(ctx.repos.versions, "get");
  for (const v of versions) expect((await prepare([0, 5], undefined, v)).status).toBe(204);
  expect(readVersion).toHaveBeenCalledTimes(versions.length);
  expect(digest).toHaveBeenCalled();
  digest.mockClear();
  readVersion.mockClear();
  for (const v of versions) expect((await prepare([0, 5], undefined, v)).status).toBe(204);
  expect(readVersion).not.toHaveBeenCalled();
  expect(digest).not.toHaveBeenCalled();
});

it("bounds large review plans and replans the same version at a new frame rate", () => {
  const { ctx } = workspace;
  const versions = Array.from({ length: 6 }, (_, start) =>
    storeVersion(ctx, project.id, timelineFromKeepRanges(project.id, "camera", [{ start, end: 29.98 }]), { parent: version }));
  vi.spyOn(ctx.repos.versions, "cachedSize").mockReturnValue(5 * 1024 * 1024);
  const read = vi.spyOn(ctx.repos.versions, "get");
  for (const v of versions) ctx.renders.playbackRangeAt(project, v.version, 0);
  read.mockClear();
  const changed = { ...project, settings: { ...project.settings, fps: 23.976 } };
  for (const v of versions.slice(-4)) {
    expect(ctx.renders.playbackRangeAt(changed, v.version, 0)).toEqual(planPlaybackSegments(changed, v)[0]);
  }
  expect(read).not.toHaveBeenCalled();
  ctx.renders.playbackRangeAt(project, versions[0]!.version, 0);
  expect(read).toHaveBeenCalledOnce();
});

function requestPlayback(start: number, end: number, query = "wait=1&window=1", changes: Record<string, unknown> = {}) {
  const { ctx, app } = workspace;
  return app.request(`/api/projects/${project.id}/renders?${query}`, {
    method: "POST", headers: { Authorization: `Bearer ${accessToken(ctx)}`, "Content-Type": "application/json" },
    body: JSON.stringify({ kind: "playback", quality: "preview", version, range: { start, end }, ...changes }),
  });
}

it("accepts playback windows only for exact inline preview splits of the saved section", async () => {
  const { ctx } = workspace;
  const request = vi.spyOn(ctx.renders, "request");
  const draw = vi.spyOn(ctx.render, "renderPlaybackSegment").mockImplementation(async (_p, _t, range, _cache, file) => {
    writeFileSync(file, JSON.stringify(range));
  });
  for (const response of await Promise.all([
    requestPlayback(0, 1, "window=1"), requestPlayback(0, 1, "wait=1"),
    requestPlayback(0, 1, undefined, { quality: "delivery" }), requestPlayback(0, 1, undefined, { kind: "segment" }),
    requestPlayback(0, 1.001), requestPlayback(1, 3), requestPlayback(3, 5), requestPlayback(0, 4), requestPlayback(1, 10),
  ])) expect(response.status).toBe(400);
  expect(request).not.toHaveBeenCalled();

  const section = { start: 0, end: 4 };
  const windows = [{ start: 0, end: 1 }, { start: 1, end: 4 }, { start: 3, end: 4 }, { start: 0, end: 3 }];
  for (const { start, end } of windows) {
    const result = await requestPlayback(start, end, undefined, { playbackSection: { start: 0, end: 10 } });
    expect(await result.json()).toEqual({ start, end });
    expect(draw.mock.calls.at(-1)![5].playbackSection).toEqual(section);
  }
  expect(await (await requestPlayback(0, 1)).json()).toEqual(windows[0]);
  expect(draw).toHaveBeenCalledTimes(windows.length);
  const rows = ctx.repos.renders.select();
  expect(new Set(rows.map(r => r.key)).size).toBe(windows.length);
  expect(new Set(rows.map(r => r.previewContentKey)).size).toBe(windows.length);
  for (const range of windows) expect(rows).toContainEqual(expect.objectContaining({
    range, playbackSection: section, durationSeconds: range.end - range.start, state: "done",
  }));
  for (const end of [4, 10]) {
    const whole = await requestPlayback(0, end, "wait=1", { playbackSection: section });
    expect(await whole.json()).toEqual({ start: 0, end });
    expect(draw.mock.calls.at(-1)![5].playbackSection).toBeUndefined();
  }
  expect(draw).toHaveBeenCalledTimes(windows.length + 2);
});

function progressiveRequest(query = "", signal?: AbortSignal, rangeHeader?: string) {
  const { ctx, app } = workspace;
  const range = planPlaybackSegments(project, ctx.repos.versions.get(project.id, version)!.timeline)[0]!;
  return app.request("/api/projects/" + project.id + "/renders?wait=1&progressive=1" + query, {
    method: "POST", signal, headers: { Authorization: "Bearer " + accessToken(ctx), "Content-Type": "application/json",
      ...(rangeHeader && { Range: rangeHeader }) },
    body: JSON.stringify({ kind: "playback", quality: "preview", version, range }),
  });
}

it("progressive playback sends the prefix before publication and keeps later readers on the complete file", async () => {
  const { ctx } = workspace;
  const done = Promise.withResolvers<void>();
  const ticket = "ad02aef5-6c3d-4407-bc3a-a99365538ff4";
  ctx.repos.settings.update({ render: { engine: "scarlet", hwaccel: "auto" } });
  vi.stubEnv("SCARLET_NATIVE_FRAMES", process.execPath);
  const request = vi.spyOn(ctx.renders, "request");
  const render = vi.spyOn(ctx.render, "renderPlaybackSegment").mockImplementation(async (_p, _t, _r, _c, file, opts) => {
    const source = Buffer.from("first");
    opts.onPlaybackChunk?.(source);
    source.fill(0);
    opts.onProgress?.(.3);
    await done.promise;
    opts.onPlaybackChunk?.(Buffer.from("second"));
    writeFileSync(file, "firstsecondtail");
  });
  const stop = AbortSignal.timeout(3000);
  try {
    const response = await progressiveRequest("&ticket=" + ticket, stop);
    expect(response.headers.get("X-Scarlet-Progressive")).toBe("1");
    expect(response.headers.get("Content-Type")).toBe("video/mp4");
    expect(response.headers.get("X-Scarlet-Playback-Windows")).toBe("1");
    expect(response.headers.get("Access-Control-Expose-Headers")).toContain("X-Scarlet-Playback-Windows");
    expect(response.headers.has("Content-Length")).toBe(false);
    const reader = response.body!.getReader();
    expect(Buffer.from((await reader.read()).value!).toString()).toBe("first");
    expect(ctx.repos.renders.select()[0]?.state).toBe("running");
    expect((await progressiveRequest("&ticket=" + ticket)).status).toBe(409);
    const later = progressiveRequest();
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
    done.resolve();
    const tail = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      tail.push(value);
    }
    expect(Buffer.concat(tail).toString()).toBe("secondtail");
    const complete = await later;
    expect(complete.headers.has("X-Scarlet-Progressive")).toBe(false);
    expect(await complete.text()).toBe("firstsecondtail");
    await settle();
    const warm = await progressiveRequest("&ticket=" + ticket);
    expect(warm.headers.has("X-Scarlet-Progressive")).toBe(false);
    expect(warm.headers.get("X-Scarlet-Playback-Windows")).toBe("1");
    expect(await warm.text()).toBe("firstsecondtail");
    expect(render).toHaveBeenCalledOnce();
    ctx.repos.settings.update({ render: { hwaccel: "none" } });
    const software = await progressiveRequest("&priority=ahead");
    expect(software.headers.has("X-Scarlet-Playback-Windows")).toBe(false);
    expect(await software.text()).toBe("firstsecondtail");
  } finally { done.resolve(); vi.unstubAllEnvs(); }
});

it.each(["standby", "ahead", "range", "silent"])("progressive playback keeps the normal %s file response", async mode => {
  const { ctx } = workspace;
  const render = vi.spyOn(ctx.render, "renderPlaybackSegment").mockImplementation(async (_p, _t, _r, _c, file) => {
    writeFileSync(file, "complete");
  });
  const response = await progressiveRequest(mode === "range" || mode === "silent" ? "" : "&priority=" + mode,
    undefined, mode === "range" ? "bytes=2-4" : undefined);
  expect(!!render.mock.calls[0]![5].onPlaybackChunk).toBe(mode === "silent");
  expect(response.headers.has("X-Scarlet-Progressive")).toBe(false);
  expect(response.status).toBe(mode === "range" ? 206 : 200);
  expect(await response.text()).toBe(mode === "range" ? "mpl" : "complete");
});

it.each(["mismatch", "truncated", "failed"])("progressive playback rejects a %s result after sending bytes", async mode => {
  const done = Promise.withResolvers<void>();
  vi.spyOn(workspace.ctx.render, "renderPlaybackSegment").mockImplementation(async (_p, _t, _r, _c, file, opts) => {
    opts.onPlaybackChunk!(Buffer.from("live"));
    await done.promise;
    if (mode === "failed") throw new Error("encoding failed");
    writeFileSync(file, mode === "mismatch" ? "diff-tail" : "li");
  });
  try {
    const response = await progressiveRequest("", AbortSignal.timeout(3000));
    const reader = response.body!.getReader();
    expect(Buffer.from((await reader.read()).value!).toString()).toBe("live");
    done.resolve();
    await expect(reader.read()).rejects.toThrow();
  } finally { done.resolve(); }
});

it("progressive playback bounds slow readers and fills the exact remaining bytes from disk", async () => {
  const fileBytes = Buffer.concat([Buffer.alloc(2 * 1024 * 1024, 27), Buffer.alloc(513, 12)]);
  vi.spyOn(workspace.ctx.render, "renderPlaybackSegment").mockImplementation(async (_p, _t, _r, _c, file, opts) => {
    opts.onPlaybackChunk!(fileBytes.subarray(0, -513));
    opts.onPlaybackChunk!(fileBytes.subarray(-513));
    writeFileSync(file, fileBytes);
  });
  const response = await progressiveRequest();
  const reader = response.body!.getReader();
  const parts = [(await reader.read()).value!];
  expect(parts[0]!.length).toBeLessThan(fileBytes.length - 513);
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
  }
  expect(Buffer.concat(parts).equals(fileBytes)).toBe(true);
});

it.each(["request", "body"])("progressive playback cancellation through the %s releases the only owner", async via => {
  const { ctx } = workspace;
  const disconnect = new AbortController();
  const render = vi.spyOn(ctx.render, "renderPlaybackSegment").mockImplementation(async (_p, _t, _r, _c, _file, opts) => {
    opts.onPlaybackChunk!(Buffer.from("live"));
    await new Promise<void>(resolve => opts.signal!.addEventListener("abort", () => resolve(), { once: true }));
  });
  const response = await progressiveRequest("", AbortSignal.any([disconnect.signal, AbortSignal.timeout(3000)]));
  expect(response.headers.get("X-Scarlet-Progressive")).toBe("1");
  if (via === "body") await response.body!.cancel();
  else disconnect.abort();
  await settle();
  expect(render.mock.calls[0]![5].signal!.aborted).toBe(true);
  expect(ctx.repos.renders.select()[0]?.state).toBe("cancelled");
});

it("checks prepare positions before warming and skips paused projects and complete previews", async () => {
  const { ctx } = workspace;
  const encode = vi.spyOn(ctx.render, "renderPlaybackSegment");
  for (const times of [[], [-1], [0, 1, 2, 3], ["2"], [0, 30]]) expect((await prepare(times)).status).toBe(400);
  expect((await prepare([0], undefined, "head")).status).toBe(404);
  ctx.repos.projects.update(project.id, { mediaPaused: true });
  expect((await prepare([0])).status).toBe(204);
  ctx.repos.projects.update(project.id, { mediaPaused: false });
  vi.spyOn(ctx.render, "renderFullCached").mockImplementation(async (_p, _t, _c, file) => { writeFileSync(file, "full"); });
  ctx.renders.request({ projectId: project.id, version, kind: "full", quality: "preview", range: null });
  await settle();
  expect((await prepare([0])).status).toBe(204);
  expect(encode).not.toHaveBeenCalled();
});

function cutPlayback(start: number, end: number, savedVersion = version, urgent?: boolean, signal?: AbortSignal) {
  return workspace.app.request(`/api/projects/${project.id}/versions/${savedVersion}/cut-playback-file`, {
    method: "POST", headers: { Authorization: `Bearer ${accessToken(workspace.ctx)}`, "Content-Type": "application/json" },
    body: JSON.stringify({ start, end, urgent }), signal,
  });
}

it("skips speculative playback during low memory and releases a warming request if pressure returns", async () => {
  const { ctx } = workspace;
  const low = { concurrency: 2, burst: 0, lowMemory: true };
  const limits = vi.spyOn(machine, "effectiveRenderLimits").mockReturnValue(low);
  const lookup = vi.spyOn(ctx.renders, "playbackLevels");
  ctx.renders.onMemoryChange();
  const timeout = AbortSignal.timeout(2000);
  const [warm, cut] = await Promise.all([prepare([0], timeout), cutPlayback(1, 3, version, false, timeout)]);
  expect(warm.status).toBe(204);
  expect(cut.status).toBe(409);
  for (const response of [warm, cut]) expect(response.headers.get("X-Scarlet-Playback-Deferred")).toBe("1");
  expect(await cut.json()).toMatchObject({ error: { code: "playback_unavailable" } });
  expect(lookup).not.toHaveBeenCalled();
  expect(ctx.repos.renders.select()).toEqual([]);

  limits.mockReturnValue({ ...low, lowMemory: false });
  ctx.renders.onMemoryChange();
  const encode = vi.spyOn(ctx.render, "renderPlaybackSegment").mockImplementation(async (_p, _t, _r, _c, _file, opts) => {
    await new Promise<void>(resolve => opts.signal!.addEventListener("abort", () => resolve(), { once: true }));
  });
  const warming = prepare([0], AbortSignal.timeout(10_000));
  await vi.waitFor(() => expect(encode).toHaveBeenCalledOnce(), { timeout: 10_000 });
  limits.mockReturnValue(low);
  ctx.renders.onMemoryChange();
  const deferred = await warming;
  expect(deferred.status).toBe(204);
  expect(deferred.headers.get("X-Scarlet-Playback-Deferred")).toBe("1");
  await settle();
  expect(ctx.repos.renders.select().map(r => r.state)).toEqual(["cancelled"]);
});

it("prioritizes an owned Before segment over queued inspections and releases it on close", async () => {
  const { ctx, app } = workspace;
  vi.spyOn(machine, "effectiveRenderLimits").mockReturnValue({ concurrency: 1, burst: 0, lowMemory: true });
  const headers = { Authorization: `Bearer ${accessToken(ctx)}`, "Content-Type": "application/json" };
  const owner = crypto.randomUUID();
  const segment = { kind: "segment", quality: "preview", version, range: { start: 1, end: 3 } };
  const post = (body: object) => app.request(`/api/projects/${project.id}/renders`, { method: "POST", headers, body: JSON.stringify(body) });
  const inspection = await (await post(segment)).json();
  expect((await post({ ...segment, owner, quality: "delivery" })).status).toBe(400);
  const draw = vi.spyOn(ctx.render, "renderRange").mockImplementation(async (_p, _t, _r, _file, opts) => {
    await new Promise<void>(resolve => opts.signal!.addEventListener("abort", () => resolve(), { once: true }));
  });
  const result = await post({ ...segment, owner, range: { start: 5, end: 7 } });
  expect(result.status).toBe(201);
  const { render } = await result.json();
  await vi.waitFor(() => expect(draw).toHaveBeenCalledOnce());
  expect(ctx.repos.renders.get(inspection.render.id)?.state).toBe("queued");
  expect(ctx.repos.renders.get(render.id)?.state).toBe("running");
  await app.request(`/api/renders/${render.id}/owners/${owner}`, { method: "DELETE", headers });
  await settle();
  expect(draw.mock.calls[0]![4].signal!.aborted).toBe(true);
  expect(ctx.repos.renders.get(render.id)?.state).toBe("cancelled");
  ctx.renders.cancel(inspection.render.id);
});

function saveNextCut() {
  const { ctx } = workspace;
  const next = storeVersion(ctx, project.id, timelineFromKeepRanges(project.id, "camera", [{ start: 2, end: 12 }]), { parent: version });
  const saved = ctx.repos.projects.update(project.id, { head: next.version });
  ctx.bus.publish({ type: "project.updated", projectId: project.id, project: saved });
  return next.version;
}

it("returns the new working cut while old guesses are still looking up linked files", async () => {
  const { ctx } = workspace;
  vi.spyOn(machine, "effectiveRenderLimits").mockReturnValue({ concurrency: 2, burst: 0, lowMemory: false });
  ctx.renders.onMemoryChange();
  const current = ctx.repos.projects.update(project.id, { head: version });
  const lookup = Promise.withResolvers<undefined>();
  const levels = vi.spyOn(ctx.renders, "playbackLevels").mockReturnValue(lookup.promise);
  const timeout = AbortSignal.timeout(5000);
  const warm = prepare([0], timeout);
  const cut = cutPlayback(1, 3, version, false, timeout);
  const released = vi.fn();
  void Promise.race([warm, cut]).then(released);
  try {
    await vi.waitFor(() => expect(levels).toHaveBeenCalledTimes(2));
    ctx.bus.publish({ type: "project.updated", projectId: project.id, project: current });
    const other = ctx.repos.projects.insert(createProject("Other"));
    ctx.bus.publish({ type: "project.updated", projectId: other.id, project: other });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(released).not.toHaveBeenCalled();
    const next = saveNextCut();
    const [sections, movie] = await Promise.all([warm, cut]);
    expect([sections.status, movie.status]).toEqual([204, 409]);
    for (const reply of [sections, movie]) expect(reply.headers.get("X-Scarlet-Playback-Deferred")).toBe("1");
    expect((await read(`/projects/${project.id}?view=workspace`)).body).toMatchObject({ project: { head: next }, timeline: { version: next } });
  } finally {
    lookup.resolve(undefined);
    await settle();
  }
  expect(ctx.repos.renders.select()).toEqual([]);
});

it("frees connections for health and Stop even if all six warm-ups are still looking up linked files", async () => {
  const { ctx, app } = workspace;
  const lookup = Promise.withResolvers<undefined>();
  const levels = vi.spyOn(ctx.renders, "playbackLevels").mockReturnValue(lookup.promise);
  const limits = vi.spyOn(machine, "effectiveRenderLimits").mockReturnValue({ concurrency: 2, burst: 0, lowMemory: false });
  const server = serve({ hostname: "127.0.0.1", port: 0, fetch: app.fetch }) as Server;
  if (!server.listening) await once(server, "listening");
  const port = (server.address() as AddressInfo).port;
  const agent = new Agent({ maxSockets: 6, keepAlive: true });
  const call = (method: string, path: string, body?: object) => new Promise<number>((resolve, reject) => {
    const req = request({ hostname: "127.0.0.1", port, agent, method, path, signal: AbortSignal.timeout(20_000),
      headers: { Authorization: `Bearer ${accessToken(ctx)}`, "Content-Type": "application/json" } }, res => {
      res.on("end", () => resolve(res.statusCode!)).resume();
    });
    req.on("error", reject);
    req.end(body && JSON.stringify(body));
  });
  const root = `/api/projects/${project.id}/versions/${version}`;
  const guesses = Array.from({ length: 6 }, (_, i) => i < 2
    ? call("POST", root + "/prepare-playback", { times: [0] })
    : call("POST", root + "/cut-playback-file", { start: 1, end: 3 }));
  const responses = Promise.allSettled(guesses);
  try {
    await vi.waitFor(() => expect(levels).toHaveBeenCalledTimes(6), { timeout: 10_000 });
    limits.mockReturnValue({ concurrency: 1, burst: 0, lowMemory: true, criticalMemory: true });
    ctx.renders.onMemoryChange();
    const owner = crypto.randomUUID();
    const job = ctx.renders.request({ projectId: project.id, version, kind: "export", quality: "delivery", range: null }, owner);
    expect(await Promise.all([call("GET", "/health"), call("DELETE", `/api/renders/${job.id}/owners/${owner}`)]))
      .toEqual([200, 204]);
    expect(await Promise.all(guesses)).toEqual([204, 204, 409, 409, 409, 409]);
  } finally {
    limits.mockReturnValue({ concurrency: 2, burst: 0, lowMemory: false });
    ctx.renders.onMemoryChange();
    lookup.resolve(undefined);
    await responses;
    agent.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await settle();
  }
  expect(ctx.repos.renders.select().map(r => r.state)).toEqual(["cancelled"]);
});

it.each(["critical pressure", "a new save"])("releases only the speculative reader when the open cut shares its movie during %s", async reason => {
  const { ctx } = workspace;
  ctx.repos.projects.update(project.id, { head: version });
  const limits = vi.spyOn(machine, "effectiveRenderLimits").mockReturnValue({ concurrency: 2, burst: 0, lowMemory: false });
  const started = Promise.withResolvers<void>();
  const shared = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  const requestRender = ctx.renders.request.bind(ctx.renders);
  const request = vi.spyOn(ctx.renders, "request").mockImplementation((...args) => {
    const job = requestRender(...args);
    if (request.mock.calls.length === 2) shared.resolve();
    return job;
  });
  const encode = vi.spyOn(ctx.render, "renderFullCached").mockImplementation(async (_p, _t, _c, file) => {
    started.resolve();
    await held.promise;
    writeFileSync(file, "window");
  });
  const guess = cutPlayback(1, 3, version, false);
  try {
    await started.promise;
    expect(encode).toHaveBeenCalledOnce();
    const open = cutPlayback(1, 3, version, true);
    await shared.promise;
    expect(request).toHaveBeenCalledTimes(2);
    expect(ctx.repos.renders.select()).toHaveLength(1);
    if (reason === "a new save") saveNextCut();
    else {
      limits.mockReturnValue({ concurrency: 1, burst: 0, lowMemory: true, criticalMemory: true });
      ctx.renders.onMemoryChange();
    }
    expect((await guess).status).toBe(409);
    expect(encode.mock.calls[0]![4].signal!.aborted).toBe(false);
    held.resolve();
    expect((await open).status).toBe(200);
    expect(encode).toHaveBeenCalledOnce();
  } finally { held.resolve(); }
});

it("logs slow or failed preview requests and skips quick successes", async () => {
  const { ctx } = workspace;
  const log = vi.spyOn(ctx, "log");
  const requests = () => log.mock.calls.map(([line]) => line).filter(line => line.startsWith("[http]"));
  vi.spyOn(ctx.render, "renderFullCached").mockImplementation(async (_p, _t, _c, file) => { writeFileSync(file, "full"); });
  ctx.renders.request({ projectId: project.id, version, kind: "full", quality: "preview", range: null });
  await settle();
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    expect((await prepare([0])).status).toBe(204);
    expect((await cutPlayback(1, 3)).status).toBe(200);
    expect(requests()).toEqual([]);
    const read = ctx.repos.projects.header.bind(ctx.repos.projects);
    vi.spyOn(ctx.repos.projects, "header").mockImplementationOnce(id => { vi.setSystemTime(Date.now() + 1000); return read(id); });
    expect((await prepare([0])).status).toBe(204);
    expect((await cutPlayback(1, 0)).status).toBe(400);
    expect(requests()).toEqual([expect.stringContaining("prepare-playback → 204 in 1s"), expect.stringContaining("cut-playback-file → 400")]);
  } finally { vi.useRealTimers(); }
});

it("opens a standalone review file on whole playback sections, reuses it on replay, and bounds background work", async () => {
  const { ctx } = workspace;
  const encode = vi.spyOn(ctx.render, "renderRange");
  const assemble = vi.spyOn(ctx.render, "renderFullCached").mockImplementation(async (_p, _t, _c, file, opts) => {
    writeFileSync(file, opts.exportRange ? "window" : "full");
  });
  const request = cutPlayback;
  expect((await request(0, 20)).status).toBe(400);
  expect((await request(30, 31)).status).toBe(400);
  expect((await request(2, 2)).status).toBe(400);
  const first = await request(6.001, 7.999);
  expect(first.status).toBe(200);
  const preview = await first.json();
  // Versions saved before duration metadata was introduced can open the same prepared clip.
  ctx.db.prepare("UPDATE timeline_versions SET duration = NULL WHERE project_id = ? AND version = ?").run(project.id, version);
  // The window takes the whole 4 s section it lies in, and is assembled from the section cache.
  expect(preview).toMatchObject({ start: 4, end: 8 });
  expect(ctx.repos.renders.get(preview.renderId)).toMatchObject({ version, kind: "segment", range: { start: 4, end: 8 }, state: "done" });
  expect(assemble.mock.calls.map(([, , , , opts]) => opts.exportRange)).toEqual([{ start: 4, end: 8 }]);
  expect(await (await request(6, 8)).json()).toEqual(preview);
  expect(await (await request(4.5, 7)).json()).toEqual(preview);
  const full = ctx.renders.request({ projectId: project.id, version, kind: "full", quality: "preview", range: null });
  await settle();
  expect(await (await request(9, 10)).json()).toEqual({ renderId: full.id, start: 0, end: 30, full: true });
  ctx.repos.projects.update(project.id, { mediaPaused: true });
  expect((await request(9, 10)).status).toBe(409);
  expect(assemble).toHaveBeenCalledTimes(2);
  expect(encode).not.toHaveBeenCalled();
});

it("renders a review window whole when its sections can't be assembled", async () => {
  const { ctx } = workspace;
  const assemble = vi.spyOn(ctx.render, "renderFullCached").mockRejectedValue(new Error("ffmpeg exited with code 1"));
  const encode = vi.spyOn(ctx.render, "renderRange");
  const response = await cutPlayback(5, 9);
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ start: 4, end: 12 });
  expect(assemble).toHaveBeenCalledTimes(1);
  expect(encode.mock.calls.map(([, , range]) => range)).toEqual([{ start: 4, end: 12 }]);
});

it("queues every fragment of a preparation at once, and stops them all when its caller disconnects", async () => {
  const { ctx } = workspace;
  // Both fragments must stay live until the simulated disconnect.
  ctx.repos.settings.update({ render: { concurrency: 2, concurrencyChosen: true } });
  vi.spyOn(machine, "effectiveRenderLimits").mockReturnValue({ concurrency: 2, burst: 0, lowMemory: false });
  const bothStarted = Promise.withResolvers<void>();
  let started = 0;
  const encode = vi.spyOn(ctx.render, "renderPlaybackSegment").mockImplementation(async (_p, _t, _r, _c, _file, opts) => {
    if (++started === 2) bothStarted.resolve();
    await new Promise<void>(resolve => opts.signal!.addEventListener("abort", () => resolve(), { once: true }));
  });
  const controller = new AbortController();
  const request = prepare([0, 15], controller.signal);
  await bothStarted.promise;
  expect(encode).toHaveBeenCalledTimes(2);
  expect(ctx.repos.renders.select()).toHaveLength(2);
  controller.abort();
  expect((await request).status).toBe(499);
  await settle();
  expect(ctx.repos.renders.select().map(r => r.state)).toEqual(["cancelled", "cancelled"]);
});

it("names the renders of a linked recording without holding up the engine while its drive answers", async () => {
  const { ctx } = workspace;
  const external = mkdtempSync(join(tmpdir(), "scarlet-linked-drive-"));
  const drive = [external, realpathSync(external)];
  // A drive that is asleep or a share that has gone takes seconds to answer: a sync call there holds every request.
  const touched: string[] = [];
  for (const name of ["statSync", "lstatSync", "existsSync"] as const) {
    const real = fs[name] as (...args: unknown[]) => unknown;
    vi.spyOn(fs, name).mockImplementation(((path: fs.PathLike, ...rest: unknown[]) => {
      if (drive.some(dir => String(path).startsWith(dir))) touched.push(`${name} ${String(path)}`);
      return real(path, ...rest);
    }) as never);
  }
  syncBuiltinESMExports();
  try {
    const file = join(realpathSync(external), "talk.mp4");
    makeSolidClip(file, "red");
    ctx.repos.projects.putMedia(project.id, { id: "talk", name: "Talk", path: file, storage: "linked", kind: "video", duration: 30, hasAudio: true }, "ready");
    const linked = storeVersion(ctx, project.id, timelineFromKeepRanges(project.id, "talk", [{ start: 0, end: 30 }]), { parent: version }).version;
    const assemble = vi.spyOn(ctx.render, "renderFullCached").mockImplementation(async (_p, _t, _c, out) => { writeFileSync(out, "assembled"); });
    vi.spyOn(ctx.render, "renderPlaybackSegment").mockImplementation(async (_p, _t, _r, _c, out) => { writeFileSync(out, "fragment"); });
    const post = (body: unknown) => workspace.app.request(`/api/projects/${project.id}/renders`, {
      method: "POST", headers: { Authorization: `Bearer ${accessToken(ctx)}`, "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    const whole = async () => (await (await post({ version: linked, kind: "full", quality: "preview" })).json() as { render: Render }).render;

    const format = `${project.settings.width}x${project.settings.height}@${project.settings.fps}`;
    const frame = (etag?: string) => workspace.app.request(`/api/projects/${project.id}/versions/${linked}/frame?frame=0&format=${format}`, {
      headers: { Authorization: `Bearer ${accessToken(ctx)}`, ...(etag && { "If-None-Match": etag }) },
    });
    const still = await frame();
    expect(still.status).toBe(200);
    // A cached frame still checks whether the linked file changed.
    touched.length = 0;
    expect((await frame(still.headers.get("ETag")!)).status).toBe(304);
    expect(touched).toEqual([]);

    expect((await prepare([0], undefined, linked)).status).toBe(204);
    expect((await cutPlayback(5, 9, linked)).status).toBe(200);
    const watch = async () => workspace.app.request(`/api/projects/${project.id}/watch-clip`, {
      method: "POST", headers: { Authorization: `Bearer ${accessToken(ctx)}`, "Content-Type": "application/json" },
      body: JSON.stringify({ version: linked, from: 0, to: 1 }),
    });
    vi.spyOn(await import("@scarlet/render"), "watchClip").mockResolvedValue({ mp4: Buffer.from("clip"), labelled: false });
    // The inspection must validate linked media asynchronously, both when requesting a new
    // section and when checking that the completed full preview is still current.
    expect(await (await watch()).json()).toMatchObject({ state: "preparing", renderIds: [expect.any(String)] });
    await settle();
    expect(touched).toEqual([]);
    const first = await whole();
    await settle();
    expect(ctx.repos.renders.get(first.id)?.state).toBe("done");
    expect(await (await watch()).json()).toMatchObject({ state: "ready" });
    const listed = await workspace.app.request(`/api/projects/${project.id}/renders?version=${linked}&kind=full`, { headers: { Authorization: `Bearer ${accessToken(ctx)}` } });
    expect((await listed.json() as { renders: Render[] }).renders.map(r => r.id)).toContain(first.id);
    expect(touched).toEqual([]);

    // The file changed on its drive: it names a new render.
    writeFileSync(file, "picture, recorded again");
    expect((await whole()).previewContentKey).not.toBe(first.previewContentKey);
    expect(touched).toEqual([]);

    // The drive has gone: why the render failed is worked out without holding the engine too.
    await settle();
    fs.unlinkSync(file);
    assemble.mockRejectedValueOnce(new Error(`ffmpeg exited with code 1:\nError opening input file ${file}.`));
    const failed = await whole();
    await settle();
    expect(ctx.repos.renders.get(failed.id)).toMatchObject({ state: "failed",
      error: "Scarlet can’t find “Talk” — it may have been moved, renamed, or its drive unplugged. Open Media to locate it." });
    expect(touched).toEqual([]);
  } finally {
    vi.restoreAllMocks();
    syncBuiltinESMExports();
    rmSync(external, { recursive: true, force: true });
  }
});

it("returns a playback limit for an oversized historical version before requesting an encode", async () => {
  const { ctx } = workspace;
  const timeline = ctx.repos.versions.get(project.id, version)!.timeline;
  timeline.tracks[0]!.clips[0]!.timelineIn = 86400;
  // Saved before the limit, as its own version: a saved version never changes.
  version = timeline.version = "ver_oversized";
  ctx.db.prepare("INSERT INTO timeline_versions (version, project_id, parent, json, created_at) VALUES (?, ?, NULL, ?, ?)")
    .run(version, project.id, JSON.stringify(timeline), new Date().toISOString());
  const plan = vi.spyOn(await import("@scarlet/timeline"), "planPlaybackSegments");
  const render = vi.spyOn(ctx.renders, "request");
  const result = await workspace.app.request(`/api/projects/${project.id}/renders`, {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken(ctx)}`, "Content-Type": "application/json" },
    body: JSON.stringify({ version, kind: "playback", range: { start: 0, end: 3 }, quality: "preview" }),
  });
  for (const denied of [result, await prepare([0])]) {
    expect(denied.status).toBe(422);
    expect(await denied.json()).toMatchObject({ error: { code: "timeline_limit" } });
  }
  expect(plan).toHaveBeenCalledOnce();
  expect(render).not.toHaveBeenCalled();
});

it("measures a finished render's file when asked to, and only then", async () => {
  const { id } = section();
  await settle();
  const plain = await read(`/renders/${id}`);
  expect(plain.body.render).toMatchObject({ id, state: "done", durationSeconds: 2 });
  expect(plain.body).not.toHaveProperty("fileInfo");
  const { body: { render, fileInfo } } = await read(`/projects/${project.id}/renders/${id}?inspectFile=true`);
  expect(render.id).toBe(id);
  // What is in the file, not what was asked for.
  expect(fileInfo).toMatchObject({ width: 160, height: 90, fps: 25, videoCodec: "h264", audioCodec: "aac", hasAudio: true, sampleRate: 48000, channels: 1 });
  expect(fileInfo!.duration).toBeCloseTo(2, 1);
  expect(fileInfo!.bitrate).toBeGreaterThan(0);
  expect(Object.keys(fileInfo!).sort()).toEqual(["audioCodec", "bitrate", "channels", "duration", "fps", "hasAudio", "height", "loudness", "sampleRate", "soundLevels", "videoCodec", "width"]);
  // The sound as rendered, with its gain and effects, measured the way media_profile measures a source.
  expect(Object.keys(fileInfo!.loudness!).sort()).toEqual(["integratedLufs", "loudnessRangeLu", "truePeakDbtp"]);
  expect(Object.keys(fileInfo!.soundLevels!).sort()).toEqual(["hissDbfs", "roomToneDbfs", "snrDb", "speechDbfs"]);
  // FFmpeg's sine source plays a steady -18 dBFS peak (-21 dBFS RMS) tone with negligible energy above 2 kHz.
  expect(fileInfo!.soundLevels!.speechDbfs).toBeCloseTo(-21, 0);
  expect(fileInfo!.soundLevels!.snrDb).toBeCloseTo(0, 0);
});

it("keeps a finished render's figures when its loudness can't be measured, and says why it's missing", async () => {
  const { id } = section();
  await settle();
  loudness.fails = true;
  const { status, body: { fileInfo } } = await read(`/renders/${id}?inspectFile=true`);
  expect(status).toBe(200);
  expect(fileInfo).toMatchObject({ width: 160, height: 90, fps: 25, hasAudio: true, loudnessUnavailable: "ffmpeg ebur128 exited with 1" });
  expect(fileInfo).not.toHaveProperty("loudness");
  expect(fileInfo).not.toHaveProperty("soundLevels");
});

it("has no file to measure for a render that failed, and says so when a finished one's file is gone", async () => {
  fails = true;
  const failed = section();
  await settle();
  const unfinished = await read(`/renders/${failed.id}?inspectFile=true`);
  expect(unfinished.body.render).toMatchObject({ state: "failed",
    error: "Scarlet couldn’t render this part of the video. Try once more.", errorDetail: "ffmpeg exited with code 1" });
  expect(unfinished.body).not.toHaveProperty("fileInfo");

  fails = false;
  const done = workspace.ctx.renders.request({ projectId: project.id, version, kind: "segment", quality: "delivery", range: { start: 4, end: 6 } });
  await settle();
  const saved = workspace.ctx.repos.renders.get(done.id)!;
  rmSync(join(workspace.ctx.paths.renders(project.id), saved.path!));
  const gone = await read(`/renders/${done.id}?inspectFile=true`);
  expect([gone.status, gone.body.error]).toEqual([404, { code: "not_found", message: "render file not found" }]);
});

it("answers a wait the moment the render is over, or with how far it is when the wait runs out", async () => {
  const { ctx } = workspace;
  let finish = () => {};
  vi.spyOn(ctx.render, "renderRange").mockImplementation(async (_p, _t, _r, file) => {
    await new Promise<void>(resolve => { finish = resolve; });
    writeFileSync(file, "section");
  });
  const { id } = section();
  await vi.waitFor(() => expect(ctx.repos.renders.get(id)?.state).toBe("running"), { timeout: 10_000 });
  expect((await read(`/renders/${id}?wait=0`)).body).toMatchObject({ render: { id, state: "running" }, waited: true });
  const listening = ctx.bus.listenerCount("render.finished");
  // What is left of a tool's own time isn't always a whole number of milliseconds once it is in seconds.
  const waiting = read(`/projects/${project.id}/renders/${id}?wait=64.999`);
  await vi.waitFor(() => expect(ctx.bus.listenerCount("render.finished")).toBe(listening + 1), { timeout: 10_000 });
  finish();
  expect((await waiting).body).toMatchObject({ render: { id, state: "done" }, waited: true });
  expect(ctx.bus.listenerCount("render.finished")).toBe(listening);
  // One that is over already answers at once.
  expect((await read(`/renders/${id}?wait=60`)).body).toMatchObject({ render: { id, state: "done" }, waited: true });
});

it("stops waiting for a render when its caller goes away", async () => {
  const { ctx } = workspace;
  let finish = () => {};
  vi.spyOn(ctx.render, "renderRange").mockImplementation(async (_p, _t, _r, file) => {
    await new Promise<void>(resolve => { finish = resolve; });
    writeFileSync(file, "section");
  });
  const { id } = section();
  try {
    await vi.waitFor(() => expect(ctx.repos.renders.get(id)?.state).toBe("running"), { timeout: 10_000 });
    const listening = ctx.bus.listenerCount("render.finished"), caller = new AbortController();
    const waiting = workspace.app.request(`/api/renders/${id}?wait=60`, { headers: { Authorization: `Bearer ${accessToken(ctx)}` }, signal: caller.signal });
    await vi.waitFor(() => expect(ctx.bus.listenerCount("render.finished")).toBe(listening + 1), { timeout: 10_000 });
    caller.abort();
    await vi.waitFor(() => expect(ctx.bus.listenerCount("render.finished")).toBe(listening), { timeout: 10_000 });
    await Promise.resolve(waiting).catch(() => undefined);
  } finally { finish(); }
  await settle();
});

it("doesn't call it a wait when Scarlet quits, so a tool pauses before it asks again", async () => {
  const { ctx } = workspace;
  vi.spyOn(ctx.render, "renderRange").mockImplementation((_p, _t, _r, _file, opts) =>
    new Promise<void>((_resolve, reject) => { opts?.signal?.addEventListener("abort", () => reject(opts.signal!.reason as Error)); }));
  const { id } = section();
  await vi.waitFor(() => expect(ctx.repos.renders.get(id)?.state).toBe("running"), { timeout: 10_000 });
  const listening = ctx.bus.listenerCount("render.finished"), waiting = read(`/renders/${id}?wait=60`);
  await vi.waitFor(() => expect(ctx.bus.listenerCount("render.finished")).toBe(listening + 1), { timeout: 10_000 });
  const closed = ctx.close();
  expect((await waiting).body).toMatchObject({ render: { id }, waited: false });
  await closed;
});

it("answers 404 for a render that isn't there, or isn't in the project named", async () => {
  const { id } = section();
  await settle();
  expect((await read("/renders/rnd_missing")).status).toBe(404);
  const other = workspace.ctx.repos.projects.insert(createProject("Other"));
  const elsewhere = await read(`/projects/${other.id}/renders/${id}`);
  expect([elsewhere.status, elsewhere.body.error?.message]).toEqual([404, `render ${id} not found`]);
});

it("keeps a cut's cached stills across the transition renderer's revision unless the cut has transitions", () => {
  const parts = ["prj_1", "v1", 12, 160, "inputs", [["/media/cam.mov", 1, 2, 3, 4, 5]]];
  expect(frameKey(parts, false)).toBe(createHash("sha256").update(JSON.stringify([...parts, 2])).digest("hex"));
  expect(frameKey(parts, true)).not.toBe(frameKey(parts, false));
  // Not the key a still had when a JPEG of HD footage came out in shifted colours: the window can hold one for weeks.
  expect(frameKey(parts, false)).not.toBe(createHash("sha256").update(JSON.stringify(parts)).digest("hex"));
});

function makeSolidClip(file: string, color: string, duration = 2) {
  execFileSync(FFMPEG, [
    "-hide_banner", "-loglevel", "error", "-y",
    "-f", "lavfi", "-i", `color=c=${color}:size=160x90:rate=25:duration=${duration}`,
    "-c:v", "libx264", "-pix_fmt", "yuv420p", file,
  ]);
}

it("reuses a frame after sound and distant edits but redraws changes to its visible layers", async () => {
  const { ctx } = workspace;
  ctx.repos.projects.update(project.id, { settings: { width: 160, height: 90, fps: 25 } });
  mkdirSync(ctx.paths.media(project.id), { recursive: true });
  makeSolidClip(join(ctx.paths.media(project.id), "camera.mp4"), "red");
  const cut = timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 1 }, { start: 1.2, end: 2 }]);
  const [first, later] = cut.tracks[0]!.clips;
  if (first?.kind !== "media" || later?.kind !== "media") throw Error("Expected two shots");
  const fetch = (etag?: string, frame = 10) => {
    const saved = storeVersion(ctx, project.id, cut, { parent: null });
    return workspace.app.request(`/api/projects/${project.id}/versions/${saved.version}/frame?frame=${frame}&format=160x90@25`, {
      headers: { Authorization: `Bearer ${accessToken(ctx)}`, ...(etag && { "If-None-Match": etag }) },
    });
  };
  const plain = await fetch();
  first.effects.push({ type: "compressor", enabled: true, params: {} });
  const before = await fetch(plain.headers.get("ETag")!), tag = before.headers.get("ETag")!;
  expect(before.status).toBe(200);
  const decodes = spawnStats.ffmpeg;
  later.opacity = 0.3;
  later.transitionIn = { type: "dip", duration: 0.2, direction: "left" };
  first.volume = 0.7;
  first.effects[0]!.params = { threshold: -10 };
  expect((await fetch(tag)).status).toBe(304);
  expect(Buffer.from(await (await fetch()).arrayBuffer())).toEqual(Buffer.from(await before.arrayBuffer()));
  expect(spawnStats.ffmpeg).toBe(decodes);
  const joinFrame = await fetch(undefined, 24);
  expect(joinFrame.status).toBe(200);
  later.transitionIn.duration = 0.4;
  expect((await fetch(joinFrame.headers.get("ETag")!, 24)).status).toBe(200);
  expect((await fetch(tag)).status).toBe(304);
  first.opacity = 0.5;
  const faded = await fetch(tag);
  expect(faded.status).toBe(200);
  cut.background = "#0000ff";
  const blue = await fetch(faded.headers.get("ETag")!);
  expect(blue.status).toBe(200);
  expect(Buffer.from(await blue.arrayBuffer())).not.toEqual(Buffer.from(await faded.arrayBuffer()));
  first.sourceIn = 0.08;
  expect((await fetch(blue.headers.get("ETag")!)).status).toBe(200);
});

it("redraws a still inside a see-through WebM transition that was drawn solid, and no still outside it", async () => {
  const { ctx } = workspace;
  ctx.repos.projects.update(project.id, { settings: { width: 160, height: 90, fps: 25 } });
  mkdirSync(ctx.paths.media(project.id), { recursive: true });
  mkdirSync(ctx.paths.transitions, { recursive: true });
  makeSolidClip(join(ctx.paths.media(project.id), "camera.mp4"), "blue", 4);
  const cut = timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 1 }, { start: 1.5, end: 3.5 }]);
  const [, arriving] = cut.tracks[0]!.clips;
  if (arriving?.kind !== "media") throw Error("Expected two shots");
  arriving.transitionIn = { type: "pack", duration: 1, direction: "left", packId: "txp_swipe", packName: "Swipe", packMode: "alpha" };
  const saved = storeVersion(ctx, project.id, cut, { parent: null });
  const still = async (frame: number, tag?: string) => {
    const res = await workspace.app.request(`/api/projects/${project.id}/versions/${saved.version}/frame?frame=${frame}&format=160x90@25`, {
      headers: { Authorization: `Bearer ${accessToken(ctx)}`, ...(tag && { "If-None-Match": tag }) },
    });
    return { status: res.status, tag: res.headers.get("ETag")!, jpeg: Buffer.from(await res.arrayBuffer()) };
  };
  /** A second of green under the pack's name, its left half see-through in a WebM. */
  const pack = (path: string, ...encode: string[]) => {
    execFileSync(FFMPEG, ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=#00ff00:s=160x90:r=25:d=1,format=yuva420p,geq=lum='p(X,Y)':cb='p(X,Y)':cr='p(X,Y)':a='if(lt(X,W/2),0,255)'",
      ...encode, join(ctx.paths.transitions, path)]);
    writeFileSync(join(ctx.paths.transitions, "index.json"), JSON.stringify([{ id: "txp_swipe", path }]));
  };
  pack("txp_swipe.mp4", "-c:v", "libx264", "-pix_fmt", "yuv420p");
  const solid = await still(25), later = await still(60);
  pack("txp_swipe.webm", "-c:v", "libvpx-vp9", "-pix_fmt", "yuva420p", "-auto-alt-ref", "0", "-b:v", "1M");
  const drawn = await still(25, solid.tag);
  expect(drawn.status).toBe(200);
  const rgb = execFileSync(FFMPEG, ["-loglevel", "error", "-f", "mjpeg", "-i", "pipe:0", "-vf", "format=gbrp,scale=2:1:flags=area", "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1"], { input: drawn.jpeg });
  // Blue footage on the left, the swipe's green on the right.
  expect([rgb[2]! > 200 && rgb[1]! < 60, rgb[4]! > 200 && rgb[5]! < 60], [...rgb].join()).toEqual([true, true]);
  expect((await still(60, later.tag)).status).toBe(304);
});

it("redraws a still inside a transition once its pack is deleted, and when it comes back, and no still outside it", async () => {
  const { ctx } = workspace;
  ctx.repos.projects.update(project.id, { settings: { width: 160, height: 90, fps: 25 } });
  mkdirSync(ctx.paths.media(project.id), { recursive: true });
  makeSolidClip(join(ctx.paths.media(project.id), "camera.mp4"), "blue", 4);
  const swipe = join(directory, "swipe.mp4");
  makeSolidClip(swipe, "#00ff00", 1);
  const pack = await importTransitionPack(ctx, { filename: "swipe.mp4", stream: createReadStream(swipe) });
  const cut = timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 1 }, { start: 1.5, end: 3.5 }]);
  const [, arriving] = cut.tracks[0]!.clips;
  if (arriving?.kind !== "media") throw Error("Expected two shots");
  arriving.transitionIn = { type: "pack", duration: 1, direction: "left", packId: pack.id, packName: pack.name, packMode: "alpha" };
  const saved = storeVersion(ctx, project.id, cut, { parent: null });
  const still = async (frame: number, tag = "") => {
    const res = await workspace.app.request(`/api/projects/${project.id}/versions/${saved.version}/frame?frame=${frame}&format=160x90@25`, {
      headers: { Authorization: `Bearer ${accessToken(ctx)}`, "If-None-Match": tag },
    });
    const jpeg = Buffer.from(await res.arrayBuffer());
    const [r, g, b] = jpeg.length ? execFileSync(FFMPEG, ["-loglevel", "error", "-f", "mjpeg", "-i", "pipe:0", "-vf", "format=gbrp,scale=1:1:flags=area", "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1"], { input: jpeg }) : [];
    return { tag: res.headers.get("ETag")!, shows: res.status === 304 ? "what it held" : g! > 200 && b! < 60 ? "the pack" : b! > 200 && g! < 60 ? "the camera" : `${r},${g},${b}` };
  };
  const drawn = await still(25), later = await still(60);
  expect([drawn.shows, later.shows]).toEqual(["the pack", "the camera"]);
  const removed = await workspace.app.request(`/api/transitions/${pack.id}`, { method: "DELETE", headers: { Authorization: `Bearer ${accessToken(ctx)}` } });
  expect(removed.ok).toBe(true);
  // A linked computer still has it, and sends it here while a still that was named without it is drawn.
  vi.spyOn(ctx.renders, "coveringPreview").mockImplementationOnce(async () => {
    copyFileSync(swipe, join(ctx.paths.transitions, pack.path));
    await setLinkedTransition(ctx, pack);
    return undefined;
  });
  const without = await still(25, drawn.tag);
  expect([without.shows, (await still(60, later.tag)).shows]).toEqual(["the camera", "what it held"]);
  expect([(await still(25, without.tag)).shows, (await still(60, later.tag)).shows]).toEqual(["the pack", "what it held"]);
});

it.each([["graphic", "sticker.webm", 200], ["video", "sticker.webm", 200], ["video", "sticker.mov", 304]] as const)(
  "redraws a still the window holds only where a see-through WebM was drawn solid (%s %s)", async (kind, path, status) => {
    const { ctx } = workspace;
    ctx.repos.projects.update(project.id, { settings: { width: 160, height: 90, fps: 25 } });
    const file = join(ctx.paths.media(project.id), path);
    mkdirSync(ctx.paths.media(project.id), { recursive: true });
    execFileSync(FFMPEG, ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=#00ff00@0.5:s=160x90:r=25:d=1,format=yuva420p",
      "-c:v", "libvpx-vp9", "-auto-alt-ref", "0", "-f", "webm", file]);
    ctx.repos.projects.putMedia(project.id, { id: "sticker", kind, name: "Sticker", path, duration: 1, width: 160, height: 90, fps: 25, hasAudio: false, hasAlpha: true }, "ready");
    const cut = timelineFromKeepRanges(project.id, "sticker", [{ start: 0, end: 1 }]);
    const { version } = storeVersion(ctx, project.id, cut, { parent: null });
    // The tag an earlier build gave this still, from the clip's picture and the file.
    const { effects, volume, audioFadeIn, audioFadeOut, ...picture } = cut.tracks[0]!.clips[0] as MediaClip;
    const layers = [{ kind: "video", clips: [{ ...picture, original: false, effects }] }];
    const { settings, media } = ctx.repos.projects.get(project.id)!;
    const s = statSync(file);
    const held = frameKey([project.id, [cut.background, null, layers], 10, 160, frameKey([settings, media], false),
      [[file, s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs]]], false);
    const still = await workspace.app.request(`/api/projects/${project.id}/versions/${version}/frame?frame=10&format=160x90@25`, {
      headers: { Authorization: `Bearer ${accessToken(ctx)}`, "If-None-Match": `"${held}"` },
    });
    expect(still.status).toBe(status);
  });

it.each([["graphic", 200], ["video", 304]] as const)("redraws a still the window holds only where a range could leave lines in it (%s)", async (kind, status) => {
  const { ctx } = workspace;
  ctx.repos.projects.update(project.id, { settings: { width: 160, height: 90, fps: 25 } });
  const file = join(ctx.paths.media(project.id), "camera.mp4");
  mkdirSync(ctx.paths.media(project.id), { recursive: true });
  makeSolidClip(file, "blue");
  ctx.repos.projects.putMedia(project.id, { id: "shot", kind, name: "Shot", path: "camera.mp4", duration: 1, width: 160, height: 90, fps: 25, hasAudio: false, hasAlpha: false }, "ready");
  const cut = timelineFromKeepRanges(project.id, "shot", [{ start: 0, end: 1 }]);
  (cut.tracks[0]!.clips[0] as MediaClip).effects = [{ type: "grade", enabled: true, params: { exposure: 0.2, qualifier: { luma: [0.2, 0.8] } } }];
  const { version } = storeVersion(ctx, project.id, cut, { parent: null });
  // The tag an earlier build gave this still.
  const { effects, volume, audioFadeIn, audioFadeOut, ...picture } = ctx.repos.versions.get(project.id, version)!.timeline.tracks[0]!.clips[0] as MediaClip;
  const { settings, media } = ctx.repos.projects.get(project.id)!, s = statSync(file);
  const held = frameKey([project.id, [cut.background, null, [{ kind: "video", clips: [{ ...picture, original: true, effects }] }]], 10, 160, frameKey([settings, media], false),
    [[file, s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs]]], false);
  const still = await workspace.app.request(`/api/projects/${project.id}/versions/${version}/frame?frame=10&format=160x90@25`, {
    headers: { Authorization: `Bearer ${accessToken(ctx)}`, "If-None-Match": `"${held}"` },
  });
  expect(still.status).toBe(status);
});

it("redraws a frame the window holds only where a photo that ends in its first half was left out", async () => {
  const { ctx } = workspace;
  ctx.repos.projects.update(project.id, { settings: { width: 160, height: 90, fps: 25 } });
  const root = ctx.paths.media(project.id);
  mkdirSync(root, { recursive: true });
  makeSolidClip(join(root, "camera.mp4"), "blue");
  execFileSync(FFMPEG, ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=red:s=160x90", "-frames:v", "1", "-update", "1", join(root, "photo.png")]);
  ctx.repos.projects.putMedia(project.id, { id: "photo", kind: "image", name: "Photo", path: "photo.png", width: 160, height: 90, hasAlpha: false }, "ready");
  // The photo ends a third of the way into frame 10. It keeps the frame when the camera starts there, and leaves it when
  // the camera starts two frames later. One that ends past the frame's middle was always there.
  for (const [end, next, status, shows] of [[10.35, 10.35, 200, true], [10.35, 12, 200, false], [10.75, 12, 304, true]] as const) {
    const cut = timelineFromKeepRanges(project.id, "photo", [{ start: 0, end: end / 25 }]);
    cut.tracks[0]!.clips.push(makeMediaClip("camera", 0, 1, next / 25));
    const { version } = storeVersion(ctx, project.id, cut, { parent: null });
    // The tag an earlier build gave this frame, from its clips' pictures and their files.
    const shown = ctx.repos.versions.get(project.id, version)!.timeline.tracks[0]!.clips.filter(clip => clip.timelineIn < 11 / 25) as MediaClip[];
    const layers = [{ kind: "video", clips: shown.map(({ effects, volume, audioFadeIn, audioFadeOut, ...picture }) => ({ ...picture, original: false, effects })) }];
    const { settings, media } = ctx.repos.projects.get(project.id)!;
    const files = shown.map(clip => join(root, clip.mediaId === "photo" ? "photo.png" : "camera.mp4")).map(file => {
      const s = statSync(file);
      return [file, s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs];
    });
    const held = frameKey([project.id, [cut.background, null, layers], 10, 160, frameKey([settings, media], false), files], false);
    const still = await workspace.app.request(`/api/projects/${project.id}/versions/${version}/frame?frame=10&format=160x90@25`, {
      headers: { Authorization: `Bearer ${accessToken(ctx)}`, "If-None-Match": `"${held}"` },
    });
    expect([end, next, still.status]).toEqual([end, next, status]);
    if (status !== 200) continue;
    const rgb = execFileSync(FFMPEG, ["-loglevel", "error", "-f", "mjpeg", "-i", "pipe:0", "-vf", "format=gbrp,scale=1:1:flags=area", "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1"], { input: Buffer.from(await still.arrayBuffer()) });
    expect([rgb[0]! > 200, rgb[2]! < 60], [...rgb].join()).toEqual([shows, true]);
  }
});

it("reuses a plain source frame after a ripple trim but keeps different frames and timed layers separate", async () => {
  const { ctx } = workspace;
  const fps = 24000 / 1001;
  ctx.repos.projects.update(project.id, { settings: { width: 160, height: 90, fps } });
  mkdirSync(ctx.paths.media(project.id), { recursive: true });
  execFileSync(FFMPEG, ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i",
    "testsrc2=size=160x90:rate=24000/1001:duration=2", "-c:v", "libx264", join(ctx.paths.media(project.id), "camera.mp4")]);
  const camera = { ...ctx.repos.projects.get(project.id)!.media[0]!, fps, hasAlpha: false,
    previewClock: { frameRate: "24000/1001", startPts: 0, videoStart: 0 } };
  ctx.repos.projects.putMedia(project.id, camera, "ready");
  const original = timelineFromKeepRanges(project.id, camera.id, [{ start: 0, end: 48 / fps }]);
  const trimmed = applyOps(original, [{ op: "rippleDelete", start: 6 / fps, end: 12 / fps }]);
  const frame = (timeline: typeof original, n: number, etag?: string) => {
    const saved = storeVersion(ctx, project.id, timeline, { parent: null });
    return workspace.app.request(`/api/projects/${project.id}/versions/${saved.version}/frame?frame=${n}&format=160x90@${fps}`, {
      headers: { Authorization: `Bearer ${accessToken(ctx)}`, ...(etag && { "If-None-Match": etag }) },
    });
  };
  const before = await frame(original, 20), tag = before.headers.get("ETag")!;
  expect(before.status).toBe(200);
  const decodes = spawnStats.ffmpeg;
  expect((await frame(trimmed, 14, tag)).status).toBe(304);
  expect(await (await frame(trimmed, 14)).arrayBuffer()).toEqual(await before.arrayBuffer());
  expect(spawnStats.ffmpeg).toBe(decodes);
  expect((await frame(trimmed, 15, tag)).status).toBe(200);

  const later = trimmed.tracks[0]!.clips[1]!;
  if (later.kind !== "media") throw Error("Expected the trimmed shot");
  later.videoFadeIn = 1;
  expect((await frame(trimmed, 14, tag)).status).toBe(200);
  later.videoFadeIn = 0;
  later.timelineIn += 0.2 / fps;
  expect((await frame(trimmed, 14, tag)).status).toBe(200);
  later.timelineIn -= 0.2 / fps;
  ctx.repos.projects.putMedia(project.id, { ...camera, previewClock: undefined }, "ready");
  const unverified = await frame(original, 20);
  expect((await frame(trimmed, 14, unverified.headers.get("ETag")!)).status).toBe(200);
});

it("keeps plain thumbnails and monitor frames across unrelated imports but refreshes the visible recording", async () => {
  const { ctx } = workspace;
  const mediaDir = ctx.paths.media(project.id);
  mkdirSync(mediaDir, { recursive: true });
  makeSolidClip(join(mediaDir, "camera.mp4"), "red");
  makeSolidClip(join(mediaDir, "other.mp4"), "blue");
  ctx.repos.projects.update(project.id, { settings: { width: 160, height: 90, fps: 25 } });
  const camera = { ...ctx.repos.projects.get(project.id)!.media[0]!, fps: 25, duration: 2, hasAlpha: false,
    previewClock: { frameRate: "25/1", startPts: 0, videoStart: 0 } };
  ctx.repos.projects.putMedia(project.id, camera, "ready");
  const shot = timelineFromKeepRanges(project.id, camera.id, [{ start: 0, end: 2 }]);
  const plain = storeVersion(ctx, project.id, shot, { parent: null }).version;
  const clip = shot.tracks[0]!.clips[0]!;
  if (clip.kind !== "media") throw Error("Expected a camera shot");
  clip.opacity = 0.5;
  const layered = storeVersion(ctx, project.id, shot, { parent: null }).version;
  const still = async (view: string, tag?: string, version = plain) => {
    const res = await workspace.app.request(`/api/projects/${project.id}/versions/${version}/frame?frame=10&format=160x90@25&view=${view}`, {
      headers: { Authorization: `Bearer ${accessToken(ctx)}`, ...(tag && { "If-None-Match": tag }) },
    });
    return { status: res.status, tag: res.headers.get("ETag")!, bytes: Buffer.from(await res.arrayBuffer()) };
  };
  const views = ["thumbnail", "monitor"];
  const before = await Promise.all(views.map(view => still(view)));
  const blended = await still("thumbnail", undefined, layered);
  expect(blended.status).toBe(200);
  expect(blended.tag).toBeTruthy();
  const decodes = spawnStats.ffmpeg;
  ctx.repos.projects.putMedia(project.id, { ...camera, id: "other", name: "Other", path: "other.mp4" }, "ready");
  for (const [i, view] of views.entries()) {
    const previous = before[i]!;
    expect(previous.status).toBe(200);
    expect(previous.tag).toBeTruthy();
    expect((await still(view, previous.tag)).status).toBe(304);
    expect(await still(view)).toEqual(previous);
  }
  expect(spawnStats.ffmpeg).toBe(decodes);
  // A composite still uses the full set of project inputs.
  expect((await still("thumbnail", blended.tag, layered)).status).toBe(200);
  ctx.repos.projects.putMedia(project.id, { ...camera, hash: "a".repeat(64) }, "ready");
  const updated = await still("thumbnail", before[0]!.tag);
  expect(updated.status).toBe(200);
  expect(updated.tag).not.toBe(before[0]!.tag);
  const monitor = await still("monitor");
  makeSolidClip(join(mediaDir, "camera.mp4"), "green", 3);
  const replaced = await Promise.all(views.map((view, i) => still(view, i ? monitor.tag : updated.tag)));
  // Relinking the same media id to a different recording must also change both pictures.
  ctx.repos.projects.putMedia(project.id, { ...camera, hash: "a".repeat(64), path: "other.mp4" }, "ready");
  for (const [i, view] of views.entries()) {
    const next = replaced[i]!;
    expect(next.status).toBe(200);
    expect(next.bytes).not.toEqual(before[i]!.bytes);
    const relinked = await still(view, next.tag);
    expect(relinked.status).toBe(200);
    expect(relinked.bytes).not.toEqual(next.bytes);
    expect(relinked.bytes).not.toEqual(before[i]!.bytes);
  }
});

it("ignores preparation progress but checks all media, settings and files for a still with unverified timing", async () => {
  const { ctx } = workspace;
  const mediaDir = ctx.paths.media(project.id);
  mkdirSync(mediaDir, { recursive: true });
  makeSolidClip(join(mediaDir, "camera.mp4"), "red");
  makeSolidClip(join(mediaDir, "alt.mp4"), "blue");
  ctx.repos.projects.update(project.id, { settings: { width: 160, height: 90, fps: 25 } });
  const camera = {
    id: "camera", kind: "video" as const, name: "Camera", path: "camera.mp4",
    duration: 2, fps: 25, width: 160, height: 90, hasAudio: false, hasAlpha: false,
    preparation: { stage: "fingerprint" as const, fraction: 0 },
  };
  const second = {
    id: "second", kind: "video" as const, name: "Second", path: "alt.mp4",
    duration: 2, fps: 25, width: 160, height: 90, hasAudio: false, hasAlpha: false,
    preparation: { stage: "fingerprint" as const, fraction: 0 },
  };
  ctx.repos.projects.putMedia(project.id, camera, "ingesting");
  ctx.repos.projects.putMedia(project.id, second, "ingesting");
  const shortVersion = storeVersion(ctx, project.id, timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 2 }]), { parent: null }).version;
  const auth = { Authorization: `Bearer ${accessToken(ctx)}` };
  const fetchStill = (format: string, ifNoneMatch?: string) =>
    workspace.app.request(`/api/projects/${project.id}/versions/${shortVersion}/frame?frame=10&format=${format}`, {
      headers: { ...auth, ...(ifNoneMatch ? { "If-None-Match": ifNoneMatch } : {}) },
    });

  const warm = await fetchStill("160x90@25");
  expect(warm.status).toBe(200);
  let etag = warm.headers.get("ETag")!;
  expect(etag).toBeTruthy();
  const spawnsAfterWarm = spawnStats.ffmpeg;

  // Preparation progress ticks on either recording must keep the same key and ETag with zero decodes.
  const progressTicks: Array<() => void> = [
    () => ctx.repos.projects.putMedia(project.id, { ...camera, preparation: { stage: "fingerprint", fraction: 0.5, remainingSeconds: 3 } }, "ingesting"),
    () => ctx.repos.projects.putMedia(project.id, { ...camera, preparation: { stage: "preview", fraction: 0.8, remainingSeconds: 1 } }, "ingesting"),
    () => ctx.repos.projects.putMedia(project.id, { ...second, preparation: { stage: "fingerprint", fraction: 0.4, remainingSeconds: 4 } }, "ingesting"),
    () => ctx.repos.projects.putMedia(project.id, { ...second, preparation: { stage: "waveform", fraction: 1 } }, "ingesting"),
    () => ctx.repos.projects.putMedia(project.id, { ...second, preparation: undefined }, "ingesting"),
  ];
  for (const tick of progressTicks) {
    tick();
    const conditional = await fetchStill("160x90@25", etag);
    expect(conditional.status).toBe(304);
    expect(conditional.headers.get("ETag")).toBe(etag);
    const unconditional = await fetchStill("160x90@25");
    expect(unconditional.status).toBe(200);
    expect(unconditional.headers.get("ETag")).toBe(etag);
  }
  expect(spawnStats.ffmpeg).toBe(spawnsAfterWarm);

  // Any non-preparation media change, project setting change, or source file edit must still invalidate the key.
  const invalidatingChanges: Array<{ format: string; apply: () => void }> = [
    { format: "160x90@25", apply: () => ctx.repos.projects.putMedia(project.id, { ...second, preparation: undefined, hash: "b".repeat(64), fingerprintStamp: { size: 123, mtimeMs: 456, ctimeMs: 789 } }, "ready") },
    { format: "160x90@25", apply: () => ctx.repos.projects.putMedia(project.id, { ...camera, preparation: undefined, hash: "a".repeat(64) }, "ready") },
    { format: "160x90@25", apply: () => ctx.repos.projects.putMedia(project.id, { ...camera, preparation: undefined, hash: "a".repeat(64), transcriptId: "trs_1" }, "ready") },
    { format: "160x90@25", apply: () => ctx.repos.projects.putMedia(project.id, { ...camera, preparation: undefined, hash: "a".repeat(64), transcriptId: "trs_1", voiceRoles: { me: 1, other: 2 } }, "ready") },
    { format: "160x90@25", apply: () => ctx.repos.projects.putMedia(project.id, { ...camera, preparation: undefined, hash: "a".repeat(64), transcriptId: "trs_1", voiceRoles: { me: 1, other: 2 }, path: "alt.mp4" }, "ready") },
    { format: "320x180@25", apply: () => ctx.repos.projects.update(project.id, { settings: { width: 320, height: 180, fps: 25 } }) },
    { format: "320x180@25", apply: () => makeSolidClip(join(mediaDir, "alt.mp4"), "green", 3) },
  ];
  for (const { format, apply } of invalidatingChanges) {
    apply();
    const res = await fetchStill(format, etag);
    expect(res.status).toBe(200);
    const nextEtag = res.headers.get("ETag")!;
    expect(nextEtag).toBeTruthy();
    expect(nextEtag).not.toBe(etag);
    etag = nextEtag;
  }
});

it("redraws a paused frame when its library color look changes", async () => {
  const { ctx } = workspace;
  ctx.repos.projects.update(project.id, { settings: { width: 160, height: 90, fps: 25 } });
  const mediaDir = ctx.paths.media(project.id);
  mkdirSync(mediaDir, { recursive: true });
  makeSolidClip(join(mediaDir, "camera.mp4"), "red");
  mkdirSync(ctx.paths.luts, { recursive: true });
  const look = join(ctx.paths.luts, "look.cube");
  const cube = (red: number) => `LUT_3D_SIZE 2\n0 0 0\n${red} 0 0\n0 1 0\n${red} 1 0\n0 0 1\n${red} 0 1\n0 1 1\n${red} 1 1\n`;
  writeFileSync(look, cube(1));
  const timeline = timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 2 }]);
  timeline.tracks[0]!.effects = [{ type: "lut", params: { file: "look.cube" }, enabled: true }];
  const { version } = storeVersion(ctx, project.id, timeline, { parent: null });
  const frame = (etag?: string) => workspace.app.request(`/api/projects/${project.id}/versions/${version}/frame?frame=10&format=160x90@25`, {
    headers: { Authorization: `Bearer ${accessToken(ctx)}`, ...(etag && { "If-None-Match": etag }) },
  });
  const before = await frame();
  expect(before.status).toBe(200);
  const etag = before.headers.get("ETag")!;
  expect((await frame(etag)).status).toBe(304);
  writeFileSync(look, cube(0) + "\n");
  const after = await frame(etag);
  expect(after.status).toBe(200);
  expect(after.headers.get("ETag")).not.toBe(etag);
  expect(Buffer.from(await after.arrayBuffer())).not.toEqual(Buffer.from(await before.arrayBuffer()));
});

it("keeps stills outside a restyled caption and redraws its first frame", async () => {
  const { ctx } = workspace;
  ctx.repos.projects.update(project.id, { settings: { width: 160, height: 90, fps: 25 } });
  const mediaDir = ctx.paths.media(project.id);
  mkdirSync(mediaDir, { recursive: true });
  makeSolidClip(join(mediaDir, "camera.mp4"), "blue");
  const timeline = timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 2 }]);
  timeline.tracks.push({ id: "titles", kind: "caption", name: "Titles", muted: false, hidden: false,
    clips: [{ kind: "caption", id: "one", enabled: true, text: "Hello", timelineIn: 0.4, timelineOut: 1 }] });
  const frame = (version: string, n: number, etag?: string) =>
    workspace.app.request(`/api/projects/${project.id}/versions/${version}/frame?frame=${n}&format=160x90@25`, {
      headers: { Authorization: `Bearer ${accessToken(ctx)}`, ...(etag && { "If-None-Match": etag }) },
    });
  timeline.captionStyle = { color: "#ffffff" };
  const a = storeVersion(ctx, project.id, timeline, { parent: null }).version;
  const before = await frame(a, 9), title = await frame(a, 10), after = await frame(a, 25);
  expect([before.status, title.status, after.status]).toEqual([200, 200, 200]);
  timeline.captionStyle = { color: "#ff0000" };
  const b = storeVersion(ctx, project.id, timeline, { parent: a }).version;
  const decodes = spawnStats.ffmpeg;
  expect((await frame(b, 9, before.headers.get("ETag")!)).status).toBe(304);
  expect((await frame(b, 25, after.headers.get("ETag")!)).status).toBe(304);
  expect(await (await frame(b, 9)).arrayBuffer()).toEqual(await before.arrayBuffer());
  expect(spawnStats.ffmpeg).toBe(decodes);
  const changed = await frame(b, 10, title.headers.get("ETag")!);
  expect(changed.status).toBe(200);
  expect(Buffer.from(await changed.arrayBuffer())).not.toEqual(Buffer.from(await title.arrayBuffer()));
});

const captionFont = resolveFontFile("Arial");
it.skipIf(!captionFont)("refreshes only paused frames that use a newly installed style guide font", async () => {
  const { ctx } = workspace;
  ctx.repos.projects.update(project.id, { settings: { width: 160, height: 90, fps: 25 } });
  const mediaDir = ctx.paths.media(project.id);
  mkdirSync(mediaDir, { recursive: true });
  makeSolidClip(join(mediaDir, "camera.mp4"), "blue");
  const timeline = timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 2 }]);
  timeline.tracks.push({ id: "titles", kind: "caption", name: "Titles", muted: false, hidden: false, captionStyle: { fontFamily: "BrandSans" },
    clips: [{ kind: "caption", id: "one", enabled: true, text: "Hello", timelineIn: 0, timelineOut: 1 }] });
  const { version } = storeVersion(ctx, project.id, timeline, { parent: null });
  const frame = (n: number, etag?: string) => workspace.app.request(`/api/projects/${project.id}/versions/${version}/frame?frame=${n}&format=160x90@25`, {
    headers: { Authorization: `Bearer ${accessToken(ctx)}`, ...(etag && { "If-None-Match": etag }) },
  });
  // Freeze Date before the first frame so slow rendering cannot expire FRAME_FONT_RECHECK_MS before the 304 check.
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
  try {
    const title = await frame(10), plain = await frame(30);
    expect([title.status, plain.status]).toEqual([200, 200]);
    mkdirSync(ctx.paths.styleGuidesLibrary, { recursive: true });
    copyFileSync(captionFont!.file, join(ctx.paths.styleGuidesLibrary, "BrandSans-Regular" + extname(captionFont!.file)));
    // Scrubbing reuses one search of the font folders for a moment, then looks again.
    expect((await frame(10, title.headers.get("ETag")!)).status).toBe(304);
    vi.setSystemTime(Date.now() + 2500);
    expect((await frame(10, title.headers.get("ETag")!)).status).toBe(200);
    expect((await frame(30, plain.headers.get("ETag")!)).status).toBe(304);
  } finally { vi.useRealTimers(); }
});

it("streams a finished render file as fragmented MP4 when fmp4=1 is requested", async () => {
  const { ctx } = workspace;
  vi.spyOn(ctx.render, "renderFullCached").mockImplementation(async (_p, _t, _c, out) => {
    makeSolidClip(out, "green");
  });
  const full = ctx.renders.request({ projectId: project.id, version, kind: "full", quality: "preview", range: null });
  await settle();

  const res = await workspace.app.request(`/api/renders/${full.id}/file?fmp4=1&start=0.5`, {
    headers: { Authorization: `Bearer ${accessToken(ctx)}` },
  });
  expect(res.status).toBe(200);
  expect(res.headers.get("Content-Type")).toBe("video/mp4");
  const bytes = Buffer.from(await res.arrayBuffer());
  expect(bytes.includes(Buffer.from("moof"))).toBe(true);
  expect(bytes.includes(Buffer.from("mdat"))).toBe(true);
});

async function finishedPreview(bFrames = 0) {
  const { ctx } = workspace;
  vi.spyOn(ctx.render, "renderFullCached").mockImplementation(async (_p, _t, _c, out) => {
    execFileSync(FFMPEG, ["-hide_banner", "-loglevel", "error", "-y",
      "-f", "lavfi", "-i", "testsrc2=size=160x90:rate=30000/1001:duration=4.137",
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=4.137",
      "-c:v", "libx264", "-bf", String(bFrames), "-g", "15", "-video_track_timescale", "612289",
      "-c:a", "aac", "-movie_timescale", "48000", "-movflags", "+faststart", out]);
  });
  const full = ctx.renders.request({ projectId: project.id, version, kind: "full", quality: "preview", range: null });
  await settle();
  const path = join(ctx.paths.renders(project.id), ctx.repos.renders.get(full.id)!.path!);
  const request = (query = "", signal?: AbortSignal) => workspace.app.request(`/api/renders/${full.id}/file?fmp4=preview${query}`, {
    headers: { Authorization: `Bearer ${accessToken(ctx)}`, Origin: "http://localhost:5173" }, signal,
  });
  return { path, request };
}

it("declines indexed playback for a delivery section without remuxing it", async () => {
  const { id } = section();
  await settle();
  const before = spawnStats.ffmpeg;
  const res = await workspace.app.request(`/api/renders/${id}/file?fmp4=preview&wait=1`, {
    headers: { Authorization: `Bearer ${accessToken(workspace.ctx)}` },
  });
  expect(res.status).toBe(415);
  expect(spawnStats.ffmpeg).toBe(before);
});

interface Packet { stream_index: number; pts: number; dts: number; duration: number; flags: string; data_hash: string }
function packets(input: Buffer) {
  const raw = execFileSync(resolveFfprobe(), ["-v", "error", "-show_packets", "-show_data_hash", "sha256",
    "-show_entries", "stream=time_base:packet=stream_index,pts,dts,duration,flags,data_hash", "-of", "json", "pipe:0"], { input });
  const { streams, packets } = JSON.parse(raw.toString()) as { streams: { time_base: string }[]; packets: Packet[] };
  // A standalone slice has its own skip side data. Compare the packet clocks and payloads themselves.
  const track = (index: number) => packets.filter(p => p.stream_index === index)
    .map(({ pts, dts, duration, flags, data_hash }) => ({ pts, dts, duration, key: flags.includes("K"), hash: data_hash }));
  return { clocks: streams.map(s => s.time_base), video: track(0), audio: track(1) };
}

it.each([0, 2])("serves concurrent seeks from one remux, preserving clocks, AAC priming and the tail with %i B frames", async bFrames => {
  const { path, request } = await finishedPreview(bFrames);
  const original = fs.readFileSync(path);
  const expected = packets(original);
  expect(expected.clocks).toEqual(["1/612289", "1/48000"]);
  expect(expected.audio[0]!.pts).toBe(-1024);
  const before = spawnStats.ffmpeg;
  const [whole, mid, start] = await Promise.all([request(), request("&start=2.01&seconds=0.4"), request("&seconds=1")]);
  expect([whole.status, mid.status, start.status]).toEqual([200, 200, 200]);
  expect(whole.headers.get("Access-Control-Expose-Headers")).toContain("X-Scarlet-Next-Start");
  expect(whole.headers.get("X-Scarlet-Next-Start")).toBe("end");
  const full = Buffer.from(await whole.arrayBuffer());
  expect(Number(whole.headers.get("Content-Length"))).toBe(full.length);
  const indexed = packets(full);
  expect(indexed.clocks).toEqual(["1/1000000", "1/48000"]);
  expect(indexed.audio).toEqual(expected.audio);
  expect(indexed.video).toHaveLength(expected.video.length);
  const micros = (ticks: number) => Math.round(ticks * 1_000_000 / 612289);
  for (const [i, packet] of indexed.video.entries()) {
    const source = expected.video[i]!;
    expect(packet).toMatchObject({ hash: source.hash, key: source.key, pts: micros(source.pts), dts: micros(source.dts) });
    // Rounding the two ends of a sample can change its length by one tick.
    expect(Math.abs(packet.duration - micros(source.duration))).toBeLessThanOrEqual(1);
  }
  const pcm = (input: Buffer) => execFileSync(FFMPEG, ["-v", "error", "-i", "pipe:0", "-map", "0:a",
    "-f", "f32le", "pipe:1"], { input });
  const reference = pcm(original);
  expect(pcm(full).subarray(0, reference.length).equals(reference)).toBe(true);
  const middle = packets(Buffer.from(await mid.arrayBuffer()));
  expect(middle.video[0]!.pts / 1_000_000).toBeCloseTo(1.5015);
  expect(middle.video[0]!.key).toBe(true);
  expect(middle.audio[0]!.pts / 48000).toBeLessThan(2.01);

  // Follow the exact next-start cursor across fractional boundaries to EOF.
  const pages: ReturnType<typeof packets>[] = [];
  let page = start;
  for (let i = 0; i < 8; i++) {
    pages.push(packets(Buffer.from(await page.arrayBuffer())));
    const next = page.headers.get("X-Scarlet-Next-Start");
    if (next === "end") break;
    page = await request(`&start=${next}&seconds=1&continue=1`);
  }
  expect(pages.flatMap(p => p.video)).toEqual(indexed.video);
  expect(pages.flatMap(p => p.audio)).toEqual(indexed.audio);
  expect(spawnStats.ffmpeg - before).toBe(1);
});

it("isolates canceled preview readers and rejects changed or unsupported sources without serving stale bytes", async () => {
  const { path, request } = await finishedPreview();
  const original = fs.readFileSync(path);
  const before = spawnStats.ffmpeg;
  const cancel = new AbortController();
  const abandoned = request("", cancel.signal);
  const survivor = request("&start=3.8");
  await vi.waitFor(() => expect(spawnStats.ffmpeg).toBeGreaterThan(before));
  cancel.abort();
  const stopped = await abandoned;
  if (stopped.ok) await stopped.body!.cancel();
  else expect(stopped.status).toBe(499);
  expect((await (await survivor).arrayBuffer()).byteLength).toBeGreaterThan(1000);
  const unused = await request();
  await unused.body!.cancel();
  expect(spawnStats.ffmpeg - before).toBe(1);
  fs.writeFileSync(path, "changed");
  expect((await request()).status).toBe(415);
  fs.writeFileSync(path, original);
  const replaced = await request();
  expect(replaced.status).toBe(200);
  await replaced.body!.cancel();
  makeSolidClip(path, "green"); // No AAC track.
  expect((await request()).status).toBe(415);
});

it("pins active preview reads and reuses an idle slot when more versions arrive", async () => {
  const { path, request } = await finishedPreview();
  const open: Response[] = [];
  for (let i = 0; i < 4; i++) {
    fs.utimesSync(path, 1, 100 + i);
    open.push(await request());
  }
  expect(open.map(r => r.status)).toEqual([200, 200, 200, 200]);
  fs.utimesSync(path, 1, 105);
  const count = spawnStats.ffmpeg;
  expect((await request()).status).toBe(415);
  expect(spawnStats.ffmpeg).toBe(count);
  await open.shift()!.body!.cancel();
  const next = await request();
  expect(next.status).toBe(200);
  expect(spawnStats.ffmpeg).toBe(count + 1);
  const expected = packets(Buffer.from(await next.arrayBuffer()));
  for (const active of open) expect(packets(Buffer.from(await active.arrayBuffer()))).toEqual(expected);
});
