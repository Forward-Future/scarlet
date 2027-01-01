import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { COLOR_READ } from "@scarlet/render";
import type { Render } from "@scarlet/shared";
import { createProject, timelineFromKeepRanges, type Project } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "../app.js";
import { openDb, type Db } from "../db.js";
import { scarletRenderAdapter } from "../render/scarletRender.js";
import { computerCrowded } from "./computerLoad.js";
import * as machine from "./machine.js";
import { isLibraryDiskCritical, libraryDisk, libraryDiskSync, relieveDiskSpaceIfLow, trimForLowDisk } from "./storage.js";
import { storeVersion } from "./timeline.js";

vi.mock("./computerLoad.js", async importOriginal => ({
  ...await importOriginal<typeof import("./computerLoad.js")>(),
  computerCrowded: vi.fn(() => false),
}));

vi.mock("./storage.js", async importOriginal => ({
  ...await importOriginal<typeof import("./storage.js")>(),
  isLibraryDiskCritical: vi.fn(() => false),
  libraryDisk: vi.fn(async () => ({ freeBytes: 12 * 1024 ** 3, totalBytes: 32 * 1024 ** 3, low: false })),
  libraryDiskSync: vi.fn(() => ({ freeBytes: 12 * 1024 ** 3, totalBytes: 32 * 1024 ** 3, low: false })),
  relieveDiskSpaceIfLow: vi.fn(),
  trimForLowDisk: vi.fn(),
}));

const renderLimitsForHost = machine.effectiveRenderLimits;
const OWNER = "66666666-6666-4666-8666-666666666666";

let directory: string;
let workspace: ScarletApp;
let reader: Db;
let project: Project;
let version: string;

const syncLevel = (db: Db = workspace.ctx.db) => db.pragma("synchronous", { simple: true });
const readRender = (db: Db, id: string): Render | null => {
  const row = db.prepare("SELECT json FROM renders WHERE id = ?").get(id) as { json: string } | undefined;
  return row ? JSON.parse(row.json) as Render : null;
};
const settle = async () => {
  for (;;) {
    const tasks = [...workspace.ctx.pending];
    if (!tasks.length) return;
    await Promise.allSettled(tasks);
  }
};

beforeEach(() => {
  vi.spyOn(machine, "effectiveRenderLimits").mockImplementation((settings, host) =>
    renderLimitsForHost(settings, { available: 8 * 1024 ** 3, compressorRatio: 0, ...host }));
  vi.mocked(isLibraryDiskCritical).mockReset().mockReturnValue(false);
  vi.mocked(libraryDisk).mockReset().mockResolvedValue({ freeBytes: 12 * 1024 ** 3, totalBytes: 32 * 1024 ** 3, low: false });
  vi.mocked(libraryDiskSync).mockReset().mockReturnValue({ freeBytes: 12 * 1024 ** 3, totalBytes: 32 * 1024 ** 3, low: false });
  vi.mocked(relieveDiskSpaceIfLow).mockReset();
  vi.mocked(trimForLowDisk).mockReset();
  vi.mocked(computerCrowded).mockReset().mockReturnValue(false);
  directory = mkdtempSync(join(tmpdir(), "scarlet-render-progress-test-"));
  workspace = createApp({
    dataDir: directory,
    skillsSeedDir: join(directory, "empty-seed"),
    env: {},
    log: () => {},
    render: {
      ...scarletRenderAdapter,
      async renderRange(_project, _timeline, _range, file) { writeFileSync(file, "section"); },
    },
  });
  reader = openDb(workspace.ctx.paths.db);
  project = workspace.ctx.repos.projects.insert(createProject("Progress"));
  workspace.ctx.repos.projects.putMedia(
    project.id,
    { id: "camera", kind: "video", name: "Camera", path: "camera.mp4", duration: 30, hasAudio: true, color: { read: COLOR_READ } },
    "ready",
  );
  version = storeVersion(
    workspace.ctx,
    project.id,
    timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 30 }]),
    { parent: null },
  ).version;
});

afterEach(async () => {
  vi.restoreAllMocks();
  reader.close();
  await workspace.ctx.close();
  rmSync(directory, { recursive: true, force: true });
});

it("persists render progress unsynced while keeping bus listeners and lifecycle writes FULL", async () => {
  const { ctx } = workspace;
  expect(ctx.db.pragma("journal_mode", { simple: true })).toBe("wal");
  expect(syncLevel()).toBe(2);

  let nowMs = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => nowMs);

  let unsyncedDepth = 0;
  const origUnsynced = ctx.db.unsynced.bind(ctx.db);
  const unsyncedSpy = vi.spyOn(ctx.db, "unsynced").mockImplementation(write => {
    unsyncedDepth++;
    try { return origUnsynced(write); }
    finally { unsyncedDepth--; }
  });

  const writes: Array<{
    state: Render["state"];
    progress: number;
    remainingSeconds?: number;
    sync: unknown;
    unsynced: boolean;
  }> = [];
  const origPut = ctx.repos.renders.put.bind(ctx.repos.renders);
  vi.spyOn(ctx.repos.renders, "put").mockImplementation(doc => {
    writes.push({
      state: doc.state,
      progress: doc.progress,
      remainingSeconds: doc.remainingSeconds,
      sync: syncLevel(),
      unsynced: unsyncedDepth > 0,
    });
    return origPut(doc);
  });

  const events: Array<{
    state: Render["state"];
    progress: number;
    remainingSeconds?: number;
    sync: unknown;
    unsynced: boolean;
    inTransaction: boolean;
    visibleProgress?: number;
  }> = [];
  ctx.bus.on("ws", ev => {
    if (ev.type !== "render.updated") return;
    events.push({
      state: ev.render.state,
      progress: ev.render.progress,
      remainingSeconds: ev.render.remainingSeconds,
      sync: syncLevel(),
      unsynced: unsyncedDepth > 0,
      inTransaction: ctx.db.inTransaction,
      visibleProgress: readRender(reader, ev.render.id)?.progress,
    });
  });

  let releaseStart!: () => void;
  const canStart = new Promise<void>(resolve => { releaseStart = resolve; });
  let renderId = "";

  vi.spyOn(ctx.render, "renderFullCached").mockImplementation(async (_p, _t, _c, out, opts) => {
    await canStart;
    opts.onRemainingSeconds?.(42);
    opts.onProgress?.(0.25);
    expect(syncLevel()).toBe(2);
    expect(unsyncedSpy).toHaveBeenCalledTimes(1);
    expect(ctx.repos.renders.get(renderId)).toMatchObject({ state: "running", progress: 0.25, remainingSeconds: 42 });
    expect(readRender(reader, renderId)).toMatchObject({ state: "running", progress: 0.25, remainingSeconds: 42 });

    nowMs += 600;
    opts.onProgress?.(0.75);
    expect(syncLevel()).toBe(2);
    expect(unsyncedSpy).toHaveBeenCalledTimes(2);
    expect(readRender(reader, renderId)).toMatchObject({ state: "running", progress: 0.75, remainingSeconds: 42 });

    opts.onRemainingSeconds?.(undefined);
    expect(syncLevel()).toBe(2);
    expect(unsyncedSpy).toHaveBeenCalledTimes(3);
    expect(readRender(reader, renderId)?.remainingSeconds).toBeUndefined();

    mkdirSync(join(out, ".."), { recursive: true });
    writeFileSync(out, "mp4bytes");
  });

  const job = ctx.renders.request(
    { projectId: project.id, version, kind: "full", quality: "delivery", range: null },
    OWNER,
  );
  renderId = job.id;
  expect(syncLevel()).toBe(2);
  expect(unsyncedSpy).not.toHaveBeenCalled();

  releaseStart();
  await settle();

  expect(syncLevel()).toBe(2);
  expect(unsyncedSpy).toHaveBeenCalledTimes(3);

  const queuedWrite = writes.find(w => w.state === "queued");
  const startWrite = writes.find(w => w.state === "running" && w.progress === 0);
  const doneWrite = writes.find(w => w.state === "done");
  expect(queuedWrite).toMatchObject({ state: "queued", sync: 2, unsynced: false });
  expect(startWrite).toMatchObject({ state: "running", progress: 0, sync: 2, unsynced: false });
  expect(doneWrite).toMatchObject({ state: "done", progress: 1, sync: 2, unsynced: false });

  expect(writes.filter(w => w.state === "running" && w.progress > 0)).toEqual([
    { state: "running", progress: 0.25, remainingSeconds: 42, sync: 1, unsynced: true },
    { state: "running", progress: 0.75, remainingSeconds: 42, sync: 1, unsynced: true },
    { state: "running", progress: 0.75, remainingSeconds: undefined, sync: 1, unsynced: true },
  ]);

  const progressEvents = events.filter(e => e.state === "running" && e.progress > 0);
  expect(progressEvents).toEqual([
    { state: "running", progress: 0.25, remainingSeconds: 42, sync: 2, unsynced: false, inTransaction: false, visibleProgress: 0.25 },
    { state: "running", progress: 0.75, remainingSeconds: 42, sync: 2, unsynced: false, inTransaction: false, visibleProgress: 0.75 },
    { state: "running", progress: 0.75, remainingSeconds: undefined, sync: 2, unsynced: false, inTransaction: false, visibleProgress: 0.75 },
  ]);
  for (const ev of events) {
    expect(ev.sync).toBe(2);
    expect(ev.unsynced).toBe(false);
    expect(ev.inTransaction).toBe(false);
  }
});

it("restores FULL synchronous mode if saving progress throws", async () => {
  const { ctx } = workspace;
  const origPut = ctx.repos.renders.put.bind(ctx.repos.renders);
  let failedOnce = false;
  vi.spyOn(ctx.repos.renders, "put").mockImplementation(doc => {
    if (!failedOnce && doc.state === "running" && doc.progress === 0.4) {
      failedOnce = true;
      expect(syncLevel()).toBe(1);
      throw new Error("disk busy");
    }
    return origPut(doc);
  });

  vi.spyOn(ctx.render, "renderRange").mockImplementation(async (_p, _t, _r, out, opts) => {
    opts.onProgress?.(0.4);
    expect(syncLevel()).toBe(2);
    mkdirSync(join(out, ".."), { recursive: true });
    writeFileSync(out, "section");
  });

  const job = ctx.renders.request(
    { projectId: project.id, version, kind: "segment", quality: "delivery", range: { start: 1, end: 3 } },
    OWNER,
  );
  await settle();

  expect(failedOnce).toBe(true);
  expect(syncLevel()).toBe(2);
  expect(ctx.repos.renders.get(job.id)).toMatchObject({ state: "done", progress: 1 });
});
