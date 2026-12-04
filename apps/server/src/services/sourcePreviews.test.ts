import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import os, { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi, onTestFinished } from "vitest";
import { createProject } from "@scarlet/timeline";
import type { SourceCacheStatus } from "@scarlet/shared";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken } from "../auth.js";
import type { RenderAdapter } from "../render/adapter.js";
import { scarletRenderAdapter } from "../render/scarletRender.js";
import * as storage from "./storage.js";
import { fullProxyVariants, previewIdentity, sourceCheckpointDir } from "./previewPictures.js";
import { cacheTimeLeft, prepareSourceProxies, recoverSourcePreviews, sourceCacheStatuses, sourcePreviews, wantSourceProxy } from "./sourcePreviews.js";

function estimator() {
  let at = 0;
  const timeLeft = cacheTimeLeft(() => at);
  return (seconds: number, fraction: number) => { at = seconds * 1000; return timeLeft(fraction); };
}

it("estimates a cache's time left from its pace, once there's enough of it to go on", () => {
  const report = estimator();
  expect(report(0, 0)).toBeUndefined();
  expect(report(3, 0.006)).toBeUndefined();
  // 4% in a minute leaves 24 minutes at the same pace.
  expect(report(60, 0.04)).toBe(1440);
  expect(report(750, 0.5)).toBe(750);
  expect(report(1500, 1)).toBeUndefined();
});

it("measures a resumed cache's pace from where its own encoding began, not from the parts it kept", () => {
  const report = estimator();
  // The kept parts are counted as the run starts.
  expect(report(0, 0.125)).toBeUndefined();
  expect(report(0.1, 0.25)).toBeUndefined();
  expect(report(4, 0.26)).toBeUndefined();
  // A quarter in 100 s since then, with half still to go.
  expect(report(100.1, 0.5)).toBe(200);
});

/**
 * An engine with one project of two ready videos and a voice recording. An encode hangs until it is stopped, as a
 * long one does, until `finish` lets them complete. `reopen` quits the engine and launches it again on the same library.
 */
async function withVideos(render: Partial<RenderAdapter>, options: { prepareSourceProxies?: boolean; env?: Record<string, string | undefined> },
  run: (engine: { app(): ScarletApp; reopen(): Promise<void>; projectId: string; encode: ReturnType<typeof vi.fn<RenderAdapter["makeProxy"]>>;
    finish(): void; settle(): Promise<void>; states(): Promise<Record<string, string>>; api(method: string, path: string, body?: unknown): Promise<Response> }) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "scarlet-source-caches-"));
  let finished = false;
  const encode = vi.fn<RenderAdapter["makeProxy"]>(async (_, file, opts) => {
    if (finished) return writeFileSync(file, "complete");
    await new Promise<void>((_, reject) => opts.signal!.addEventListener("abort", () => reject(Error("stopped")), { once: true }));
  });
  const open = () => createApp({ dataDir: dir, skillsSeedDir: join(dir, "empty-seed"), env: options.env ?? {}, log: () => {}, ...options,
    render: { ...scarletRenderAdapter, makeProxy: encode, ...render } });
  let app = open();
  try {
    const project = app.ctx.repos.projects.insert(createProject("Test"));
    app.ctx.paths.ensureProject(project.id);
    for (const id of ["first", "second"]) {
      app.ctx.repos.projects.putMedia(project.id, { id, name: id, path: id + ".mov", kind: "video", duration: 90, previewMode: "on-demand" }, "ready");
      writeFileSync(join(app.ctx.paths.media(project.id), id + ".mov"), "recording " + id);
    }
    app.ctx.repos.projects.putMedia(project.id, { id: "voice", name: "voice", path: "voice.wav", kind: "audio", duration: 90 }, "ready");
    const api = (method: string, path: string, body?: unknown) => app.app.request("/api" + path, { method, body: JSON.stringify(body),
      headers: { Authorization: `Bearer ${accessToken(app.ctx)}`, ...(body !== undefined && { "Content-Type": "application/json" }) } });
    await run({
      app: () => app, projectId: project.id, encode, api, finish: () => { finished = true; },
      async reopen() { await app.ctx.close(); app = open(); },
      async settle() { while (app.ctx.pending.size) await Promise.allSettled([...app.ctx.pending]); },
      // Each video's cache as Media reads it: its state, and whether it is waiting or held.
      async states() {
        const { caches } = await (await api("GET", `/projects/${project.id}/playback-caches`)).json() as { caches: SourceCacheStatus[] };
        return Object.fromEntries(caches.map(c => [c.mediaId, c.state + (c.queued ? ", queued" : "")]));
      },
    });
  } finally {
    await app.ctx.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

it.each(["pause", "quit"])("keeps a video that was waiting to cache through a %s, and caches it afterwards", how => withVideos({}, {}, async engine => {
  prepareSourceProxies(engine.app().ctx, ["first", "second"], true);
  await vi.waitFor(() => expect(engine.encode).toHaveBeenCalledTimes(1));
  expect(await engine.states()).toEqual({ first: "caching", second: "uncached, queued" });
  if (how === "pause") {
    await engine.api("PATCH", `/projects/${engine.projectId}`, { mediaPaused: true });
    await engine.settle();
    // Both are held, the one that never started too: Media says Caching paused, not Not cached.
    expect(await engine.states()).toEqual({ first: "uncached, queued", second: "uncached, queued" });
    engine.finish();
    await engine.api("PATCH", `/projects/${engine.projectId}`, { mediaPaused: false });
  } else {
    engine.finish();
    await engine.reopen();
  }
  await engine.settle();
  expect(await engine.states()).toEqual({ first: "ready", second: "ready" });
  // Nothing is left written down once they are cached.
  expect(engine.app().ctx.db.prepare("SELECT media_id FROM source_cache_requests").all()).toEqual([]);
}));

it.each(["requested", "queued"])("continues a %s cache when media processing resumes before its encoder stops", how => withVideos({}, {}, async engine => {
  const finishAbort = Promise.withResolvers<void>();
  engine.encode.mockImplementationOnce((_, _file, { signal }) => new Promise((_, reject) => {
    signal!.addEventListener("abort", () => void finishAbort.promise.then(() => reject(signal!.reason)), { once: true });
  }));
  if (how === "requested") await engine.api("POST", "/media/first/playback-cache");
  else prepareSourceProxies(engine.app().ctx, ["first", "second"], true);
  try {
    await vi.waitFor(() => expect(engine.encode).toHaveBeenCalledTimes(1));
    await engine.api("PATCH", `/projects/${engine.projectId}`, { mediaPaused: true });
    await engine.api("PATCH", `/projects/${engine.projectId}`, { mediaPaused: false });
    expect(engine.encode).toHaveBeenCalledTimes(1);
  } finally {
    engine.finish();
    finishAbort.resolve();
  }
  await engine.settle();
  expect(await engine.states()).toEqual({ first: "ready", second: how === "queued" ? "ready" : "uncached" });
}));

// Only macOS is asked when a process began: elsewhere a cache stays with whatever process has its engine's id.
it.runIf(process.platform === "darwin")("caches a video a killed engine was caching once another program has its process id", () => withVideos({}, {}, async engine => {
  // The computer has been up for days: the engine's note is from since it started, so only `ps` can say it is gone.
  const up = vi.spyOn(os, "uptime").mockReturnValue(30 * 86_400);
  onTestFinished(() => up.mockRestore());
  const { ctx } = engine.app();
  const program = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"], { stdio: "ignore" });
  try {
    // The engine noted that it began an hour before the program that has its id now did.
    ctx.db.prepare("INSERT INTO engines (pid, started_at) VALUES (?, ?)").run(program.pid, Date.now() - 3_600_000);
    ctx.db.prepare("INSERT INTO source_cache_requests VALUES ('first', ?)").run(program.pid);
    engine.finish();
    // Media's first look only asks when that process began. Until that is known the cache is still its engine's.
    expect(await engine.states()).toEqual({ first: "caching", second: "uncached" });
    await engine.settle();
    recoverSourcePreviews(ctx);
    await engine.settle();
    expect(await engine.states()).toEqual({ first: "ready", second: "uncached" });
    expect(ctx.db.prepare("SELECT media_id FROM source_cache_requests").all()).toEqual([]);
  } finally { program.kill(); }
}));

it("makes the copy of a video Scarlet is reading from its original next, ahead of those that came in before it", () => withVideos({}, {}, async engine => {
  const { ctx } = engine.app();
  ctx.repos.projects.putMedia(engine.projectId, { id: "third", name: "third", path: "third.mov", kind: "video", duration: 90, previewMode: "on-demand" }, "ready");
  writeFileSync(join(ctx.paths.media(engine.projectId), "third.mov"), "recording third");
  const lines: string[] = [];
  ctx.log = line => { if (line.includes("proxy_moved_up")) lines.push(line); };
  prepareSourceProxies(ctx, ["first", "second", "third"], true);
  await vi.waitFor(() => expect(engine.encode).toHaveBeenCalledTimes(1));
  // The one being made, or the one already next, stays where it is.
  wantSourceProxy(ctx, "first", "frame");
  wantSourceProxy(ctx, "second", "frame");
  // A pass reads the third's pictures from its original: it goes ahead of the second.
  wantSourceProxy(ctx, "third", "picture-cuts");
  expect(lines).toEqual(["[media] proxy_moved_up media=unknown kind=picture-cuts ahead=1"]);
  engine.finish();
  // The first, still hanging, is stopped and made again by a pause, as a long encode would be.
  await engine.api("PATCH", `/projects/${engine.projectId}`, { mediaPaused: true });
  await engine.api("PATCH", `/projects/${engine.projectId}`, { mediaPaused: false });
  await engine.settle();
  const made = engine.encode.mock.calls.map(([file]) => String(file).replace(/^.*[\\/]/, "")).filter((name, i, all) => all.indexOf(name) === i);
  expect(made).toEqual(["first.mov", "third.mov", "second.mov"]);
  expect(await engine.states()).toEqual({ first: "ready", second: "ready", third: "ready" });
  // A video that isn't waiting has nothing to move.
  wantSourceProxy(ctx, "second", "frame");
  expect(lines).toHaveLength(1);
}));

it("empties Trash during an active playback cache in another project", () => withVideos({}, {}, async engine => {
  const { ctx } = engine.app();
  const trashed = ctx.repos.projects.insert(createProject("Unused project"));
  ctx.paths.ensureProject(trashed.id);
  ctx.repos.projects.putMedia(trashed.id, {
    id: "unused", name: "Unused", path: "unused.mov", kind: "video", duration: 90, previewMode: "on-demand",
  }, "ready");
  writeFileSync(join(ctx.paths.media(trashed.id), "unused.mov"), "unused recording");
  prepareSourceProxies(ctx, ["first", "unused"], true);
  await vi.waitFor(() => expect(engine.encode).toHaveBeenCalledTimes(1));
  expect(ctx.db.prepare("SELECT worker_pid FROM source_cache_requests WHERE media_id = ?").get("unused")).toMatchObject({ worker_pid: null });

  await engine.api("DELETE", `/projects/${trashed.id}`);
  const projects = ctx.repos.projects.listDeleted().map(({ id, deletedAt }) => ({ id, deletedAt }));
  expect((await engine.api("POST", "/storage/cleanup", { kind: "trash", projects })).status).toBe(200);
  expect(existsSync(ctx.paths.project(trashed.id))).toBe(false);
  expect((await engine.states()).first).toBe("caching");
}));

it("writes down a cache nobody asked for only where the GPU can make it, and never a file it can't cache", async () => {
  const waiting = (app: ScarletApp) => (app.ctx.db.prepare("SELECT media_id FROM source_cache_requests ORDER BY media_id").all() as { media_id: string }[]).map(row => row.media_id);
  for (const gpu of [false, true]) {
    await withVideos({ hardwareProxies: async () => gpu }, { prepareSourceProxies: true }, async engine => {
      prepareSourceProxies(engine.app().ctx, ["first", "second"]);
      if (!gpu) {
        // Resume and relaunch cache whatever is written down, so a video the GPU can't encode must not be.
        await engine.settle();
        expect(engine.encode).not.toHaveBeenCalled();
        return expect(waiting(engine.app())).toEqual([]);
      }
      await vi.waitFor(() => expect(engine.encode).toHaveBeenCalledTimes(1));
      expect(waiting(engine.app())).toEqual(["first", "second"]);
      // A recording with no picture takes its turn and is let go.
      prepareSourceProxies(engine.app().ctx, ["voice"], true);
      await engine.api("PATCH", `/projects/${engine.projectId}`, { mediaPaused: true });
      await engine.settle();
      expect(waiting(engine.app())).toEqual(["first", "second"]);
    });
  }
});

it("says which video couldn't be cached and why, and shows it as failed", () => withVideos({
  makeProxy: async () => { throw new Error("encoder exited with code 1"); },
}, {}, async engine => {
  const lines: string[] = [];
  engine.app().ctx.log = line => lines.push(line);
  prepareSourceProxies(engine.app().ctx, ["first"], true);
  await engine.settle();
  expect(lines.filter(line => line.startsWith("[media]"))).toEqual([
    "[media] proxy_queued media=unknown",
    expect.stringContaining("[media] proxy_started media=unknown"),
    expect.stringContaining("outcome=failed elapsed_ms="),
    "[media] first couldn’t cache its source preview: Error: encoder exited with code 1",
  ]);
  expect(await engine.states()).toEqual({ first: "failed", second: "uncached" });
  // Nothing is left written down for a cache that failed: it is not retried by itself.
  expect(engine.app().ctx.db.prepare("SELECT media_id FROM source_cache_requests").all()).toEqual([]);
}));

it("logs a GPU that can't be asked about, and a video whose turn to cache couldn't start", async () => {
  await withVideos({ hardwareProxies: async () => { throw new Error("no driver"); } }, { prepareSourceProxies: true }, async engine => {
    const lines: string[] = [];
    engine.app().ctx.log = line => lines.push(line);
    prepareSourceProxies(engine.app().ctx, ["first", "second"]);
    await engine.settle();
    expect(lines.filter(line => line.startsWith("[media]"))).toEqual(["[media] couldn’t check for a GPU to prepare 2 source proxies: Error: no driver"]);
    expect(engine.encode).not.toHaveBeenCalled();
  });
  await withVideos({}, {}, async engine => {
    const { ctx } = engine.app();
    const lines: string[] = [];
    ctx.log = line => lines.push(line);
    const proxies = vi.spyOn(ctx.paths, "proxies").mockImplementation(() => { throw new Error("EACCES: permission denied"); });
    prepareSourceProxies(ctx, ["first"], true);
    await engine.settle();
    expect(lines.filter(line => line.startsWith("[media]"))).toEqual(["[media] proxy_queued media=unknown", "[media] first couldn’t prepare its source proxy: Error: EACCES: permission denied"]);
    proxies.mockRestore();
  });
});

it("logs a cache whose status can't be read once, however often the window asks", () => withVideos({}, {}, async engine => {
  const { ctx } = engine.app();
  const lines: string[] = [];
  ctx.log = line => lines.push(line);
  const proxies = vi.spyOn(ctx.paths, "proxies").mockImplementation(() => { throw new Error("EACCES: permission denied"); });
  // Media polls this while it is open.
  for (let poll = 0; poll < 5; poll++) expect(await engine.states()).toEqual({ first: "failed", second: "failed" });
  expect(lines.filter(line => line.startsWith("[media]")).sort()).toEqual([
    "[media] first couldn’t read its playback cache: EACCES: permission denied",
    "[media] second couldn’t read its playback cache: EACCES: permission denied",
  ]);
  proxies.mockRestore();
  expect(await engine.states()).toEqual({ first: "uncached", second: "uncached" });
}));

it("cleans up checkpoints and redundant source chunk folders after publishing a full proxy while keeping sibling resolution variants for pinned playback", () => withVideos({}, {}, async engine => {
  const { ctx } = engine.app();
  const sourcePath = join(ctx.paths.media(engine.projectId), "first.mov");
  const info = statSync(sourcePath);
  ctx.repos.projects.putMedia(engine.projectId, {
    id: "first",
    name: "first",
    path: "first.mov",
    kind: "video",
    duration: 90,
    height: 1080,
    previewMode: "on-demand",
    hash: "deadbeef".repeat(8),
    fingerprintStamp: { size: info.size, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs },
  }, "ready");
  ctx.repos.settings.update({ render: { previewHeight: 720 } });

  const media = ctx.repos.projects.getMedia("first")!;
  const identity = await previewIdentity(ctx.paths.media(engine.projectId), media);
  const proxiesDir = ctx.paths.proxies(engine.projectId);
  mkdirSync(proxiesDir, { recursive: true });

  // Seed checkpoints, 8s source chunks, and a lower-res 360p sibling variant that active playback may still hold pinned.
  const ckpt = sourceCheckpointDir(proxiesDir, identity.local, "");
  const ckpt360 = sourceCheckpointDir(proxiesDir, identity.local, "-360");
  const localChunks = join(proxiesDir, "source-" + identity.local);
  const sharedChunks = join(proxiesDir, "source-" + identity.shared!);
  const shared360 = fullProxyVariants(proxiesDir, [identity.shared!], 1080).find(v => v.height === 360)!.file;
  const published720 = fullProxyVariants(proxiesDir, [identity.shared!], 1080).find(v => v.height === 720)!.file;

  mkdirSync(ckpt, { recursive: true });
  writeFileSync(join(ckpt, "part-0.mp4"), "partial");
  mkdirSync(ckpt360, { recursive: true });
  writeFileSync(join(ckpt360, "part-0.mp4"), "partial-360");
  mkdirSync(localChunks, { recursive: true });
  writeFileSync(join(localChunks, "v1-480-0.mp4"), "chunk");
  mkdirSync(sharedChunks, { recursive: true });
  writeFileSync(join(sharedChunks, "v1-480-0.mp4"), "chunk");
  writeFileSync(shared360, "small");

  engine.finish();
  prepareSourceProxies(ctx, ["first"], true);
  await engine.settle();

  expect(existsSync(published720)).toBe(true);
  expect(existsSync(ckpt)).toBe(false);
  expect(existsSync(ckpt360)).toBe(false);
  expect(existsSync(localChunks)).toBe(false);
  expect(existsSync(sharedChunks)).toBe(false);
  expect(existsSync(shared360)).toBe(true);
}));

it("removes abandoned proxy checkpoints after permanent failure while preserving them across pause", () => withVideos({
  makeProxy: async (_, _file, opts) => {
    mkdirSync(opts.checkpointDir!, { recursive: true });
    writeFileSync(join(opts.checkpointDir!, "part-0.mp4"), "partial");
    if (opts.signal?.aborted) throw new Error("stopped");
    throw new Error("corrupt stream");
  },
}, {}, async engine => {
  const { ctx } = engine.app();
  const media = ctx.repos.projects.getMedia("first")!;
  const identity = await previewIdentity(ctx.paths.media(engine.projectId), media);
  const ckpt = sourceCheckpointDir(ctx.paths.proxies(engine.projectId), identity.local, "");

  prepareSourceProxies(ctx, ["first"], true);
  await engine.settle();
  expect(await engine.states()).toEqual({ first: "failed", second: "uncached" });
  expect(existsSync(ckpt)).toBe(false);
}));

it("skips background proxying and blocks on-demand proxies when disk space remains critically low", () => withVideos({}, {
  env: { SCARLET_MIN_FREE_BYTES: String(Number.MAX_SAFE_INTEGER) },
}, async engine => {
  const { ctx } = engine.app();
  const lines: string[] = [];
  ctx.log = line => lines.push(line);
  engine.finish();

  prepareSourceProxies(ctx, ["first"], true);
  await engine.settle();
  expect(engine.encode).not.toHaveBeenCalled();
  expect(lines.some(line => line.includes("proxy_skipped") && line.includes("reason=low_disk"))).toBe(true);
  expect(ctx.db.prepare("SELECT media_id FROM source_cache_requests").all()).toEqual([]);

  const media = ctx.repos.projects.getMedia("first")!;
  await expect(sourcePreviews.get(ctx, media, 0, new AbortController().signal)).rejects.toThrow(/enough free disk space/);
  const voice = ctx.repos.projects.getMedia("voice")!;
  await expect(sourcePreviews.audioPreview(ctx, voice, new AbortController().signal)).rejects.toThrow(/enough free disk space/);
}));

it("touches stale full proxy mtime on actual playback reads without touching on passive status polls", () => withVideos({}, {}, async engine => {
  const { ctx } = engine.app();
  engine.finish();
  prepareSourceProxies(ctx, ["first"], true);
  await engine.settle();

  const media = ctx.repos.projects.getMedia("first")!;
  const file = (await sourcePreviews.fullFile(ctx, media))!;
  const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
  utimesSync(file, twoHoursAgo, twoHoursAgo);
  const staleMtime = statSync(file).mtimeMs;

  // Passive status poll must NOT bump mtime.
  await sourceCacheStatuses(ctx, engine.projectId);
  await new Promise(r => setTimeout(r, 25));
  expect(statSync(file).mtimeMs).toBe(staleMtime);

  // Actual playback read bumps stale mtime for accurate LRU ordering.
  await sourcePreviews.fullFile(ctx, media);
  await vi.waitFor(() => expect(statSync(file).mtimeMs).toBeGreaterThan(staleMtime + 60_000));
}));

it("stops a growing proxy when space falls, releases partial files and can cache again", () => withVideos({}, {}, async engine => {
  const { ctx } = engine.app();
  const root = ctx.paths.proxies(engine.projectId);
  const disk = { totalBytes: 200 * 1024 ** 3, freeBytes: 20 * 1024 ** 3, low: false };
  const start = vi.spyOn(storage, "libraryDiskSync").mockImplementation(() => disk);
  const check = vi.spyOn(storage, "libraryDisk").mockImplementation(async () => disk);
  const relief = vi.spyOn(storage, "relieveDiskSpaceIfLow").mockResolvedValue(undefined);
  try {
    engine.encode.mockImplementationOnce(async (_, file, { checkpointDir, signal }) => {
      mkdirSync(checkpointDir!, { recursive: true });
      writeFileSync(join(checkpointDir!, "0.mp4"), "finished part");
      writeFileSync(file, "unfinished");
      disk.freeBytes = 8 * 1024 ** 3;
      await new Promise<void>((_, reject) => signal!.addEventListener("abort", () => reject(Error("encoder stopped")), { once: true }));
    });
    prepareSourceProxies(ctx, ["first"], true);
    await engine.settle();
    expect(check).toHaveBeenCalled();
    expect(relief).toHaveBeenCalled();
    expect(await engine.states()).toMatchObject({ first: "failed" });
    expect(readdirSync(root)).toEqual([]);
    expect(ctx.db.prepare("SELECT media_id FROM source_cache_requests").all()).toEqual([]);
    disk.freeBytes = 20 * 1024 ** 3;
    engine.finish();
    prepareSourceProxies(ctx, ["first"], true);
    await engine.settle();
    expect(await engine.states()).toMatchObject({ first: "ready" });
  } finally {
    start.mockRestore();
    check.mockRestore();
    relief.mockRestore();
  }
}));
