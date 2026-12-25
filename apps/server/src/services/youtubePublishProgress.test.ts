import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createProject, timelineFromKeepRanges, type Project } from "@scarlet/timeline";
import type { WsEvent, YouTubeUploadJob } from "@scarlet/shared";
import { createApp, type ScarletApp } from "../app.js";
import { localUser } from "../auth.js";
import { openDb, type Db, type Statement } from "../db.js";
import { scarletRenderAdapter } from "../render/scarletRender.js";
import { storeVersion } from "./timeline.js";
import { getYouTubeUpload, startYouTubePublish } from "./youtubePublish.js";

const GOOGLE = "https://google.test";
const UPLOAD = "https://upload.test";
const SESSION = `${UPLOAD}/upload/session/1`;
const CHUNK = 256 * 1024;
const RENDER_BYTES = 2 * CHUNK + 1000;

interface StoredPayload {
  job: YouTubeUploadJob;
  sessionUri?: string;
  finalSent?: boolean;
}

interface RunningWrite {
  sync: unknown;
  inUnsynced: boolean;
  inTransaction: boolean;
  changes: number | bigint;
  payload: StoredPayload;
  readerPayload: StoredPayload | null;
}

interface EventObservation {
  phase: YouTubeUploadJob["phase"];
  progress: number;
  bytesUploaded?: number;
  sync: unknown;
  inUnsynced: boolean;
  readerPayload: StoredPayload | null;
}

let directory: string;
let workspace: ScarletApp;
let reader: Db;
let project: Project;
let nowMs: number;
let renderGate: Promise<void> | null;
let openRender: (() => void) | null;
let onChunk: (chunkIndex: number, end: number, total: number) => Response;
let chunkCount: number;

let unsyncedDepth: number;
let youtubeUnsyncedCalls: number;
let syncAfterUnsynced: unknown[];
let runningWrites: RunningWrite[];
let upsertSyncLevels: Array<{ sync: unknown; inUnsynced: boolean; phase: YouTubeUploadJob["phase"] }>;
let eventObservations: EventObservation[];
let releaseObservations: Array<{ sync: unknown; inUnsynced: boolean }>;

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const syncLevel = () => workspace.ctx.db.pragma("synchronous", { simple: true });

function readRow(id: string): StoredPayload | null {
  const row = reader.prepare("SELECT json FROM youtube_uploads WHERE id = ?").get(id) as { json: string } | undefined;
  return row ? (JSON.parse(row.json) as StoredPayload) : null;
}

function holdRender() {
  renderGate = new Promise<void>(resolve => {
    openRender = () => {
      renderGate = null;
      openRender = null;
      resolve();
    };
  });
}

const settle = async () => {
  while (workspace.ctx.pending.size) await Promise.allSettled([...workspace.ctx.pending]);
};

function publish() {
  return startYouTubePublish(workspace.ctx, localUser(workspace.ctx), project.id, {
    title: "Final cut",
    description: "Chapters",
    visibility: "private",
    quality: "delivery",
  });
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "scarlet-youtube-progress-test-"));
  nowMs = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => nowMs);
  renderGate = null;
  openRender = null;
  chunkCount = 0;
  onChunk = (_index, end, total) =>
    end + 1 < total
      ? new Response(null, { status: 308, headers: { Range: `bytes=0-${end}` } })
      : json(200, { id: "vid_123" });

  unsyncedDepth = 0;
  youtubeUnsyncedCalls = 0;
  syncAfterUnsynced = [];
  runningWrites = [];
  upsertSyncLevels = [];
  eventObservations = [];
  releaseObservations = [];

  const fakeFetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    const headers = new Headers(init.headers);
    if (url === `${GOOGLE}/youtube/v3/channels?part=snippet&mine=true`) {
      return json(200, { items: [{ id: "first", snippet: { title: "First" } }] });
    }
    if (url.startsWith(`${UPLOAD}/upload/youtube/v3/videos`)) {
      return new Response(null, { status: 200, headers: { Location: SESSION } });
    }
    if (url === SESSION) {
      const range = headers.get("content-range") ?? "";
      const [, end, total] = /bytes \d+-(\d+)\/(\d+)/.exec(range)!.map(Number);
      chunkCount++;
      nowMs += 250;
      return onChunk(chunkCount, end!, total!);
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  workspace = createApp({
    dataDir: directory,
    skillsSeedDir: join(directory, "empty-seed"),
    env: { SCARLET_YOUTUBE_CLIENT_ID: "client-id-1234567890.apps.googleusercontent.com" },
    log: () => {},
    render: {
      ...scarletRenderAdapter,
      async renderFullCached(_project, _timeline, _cache, file, opts) {
        opts.onProgress?.(0.5);
        if (renderGate) await renderGate;
        writeFileSync(file, Buffer.alloc(RENDER_BYTES, 7));
      },
    },
    youtube: {
      tokenUrl: `${GOOGLE}/token`,
      apiBaseUrl: GOOGLE,
      uploadBaseUrl: `${UPLOAD}/`,
      uploadChunkBytes: CHUNK,
      fetch: fakeFetch,
    },
  });

  const { ctx } = workspace;
  reader = openDb(ctx.paths.db);
  expect(ctx.db.pragma("journal_mode", { simple: true })).toBe("wal");
  expect(syncLevel()).toBe(2);

  project = ctx.repos.projects.insert(createProject("Publish"));
  ctx.repos.projects.putMedia(
    project.id,
    { id: "camera", kind: "video", name: "Camera", path: "camera.mp4", duration: 30, hasAudio: true },
    "ready",
  );
  const version = storeVersion(
    ctx,
    project.id,
    timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 30 }]),
    { parent: null },
  ).version;
  ctx.repos.projects.update(project.id, { head: version });

  writeFileSync(ctx.paths.youtubeAuth, JSON.stringify({
    version: 1,
    accessToken: "ya29.current",
    refreshToken: "1//refresh",
    expiresAt: nowMs + 3_600_000,
  }), { mode: 0o600 });

  const originalUnsynced = ctx.db.unsynced.bind(ctx.db);
  vi.spyOn(ctx.db, "unsynced").mockImplementation(write => {
    const writesBefore = runningWrites.length + upsertSyncLevels.length;
    unsyncedDepth++;
    try {
      return originalUnsynced(write);
    } finally {
      unsyncedDepth--;
      if (runningWrites.length + upsertSyncLevels.length > writesBefore) youtubeUnsyncedCalls++;
      if (unsyncedDepth === 0) syncAfterUnsynced.push(syncLevel());
    }
  });

  const wrappedStatements = new WeakSet<Statement>();
  const originalPrepare = ctx.db.prepare.bind(ctx.db);
  vi.spyOn(ctx.db, "prepare").mockImplementation(sql => {
    const stmt = originalPrepare(sql);
    if (!wrappedStatements.has(stmt) && sql.includes("youtube_uploads")) {
      wrappedStatements.add(stmt);
      const originalRun = stmt.run.bind(stmt);
      if (sql.trimStart().startsWith("UPDATE youtube_uploads") && sql.includes("state <> 'cancelled'")) {
        stmt.run = (...params: unknown[]) => {
          const sync = syncLevel();
          const inUnsynced = unsyncedDepth > 0;
          const inTransaction = ctx.db.inTransaction;
          const payload = JSON.parse(String(params[2])) as StoredPayload;
          const result = originalRun(...params);
          runningWrites.push({
            sync,
            inUnsynced,
            inTransaction,
            changes: result.changes,
            payload,
            readerPayload: readRow(String(params[3])),
          });
          return result;
        };
      } else if (sql.trimStart().startsWith("INSERT OR REPLACE INTO youtube_uploads")) {
        stmt.run = (...params: unknown[]) => {
          const payload = JSON.parse(String(params[4])) as StoredPayload;
          upsertSyncLevels.push({ sync: syncLevel(), inUnsynced: unsyncedDepth > 0, phase: payload.job.phase });
          return originalRun(...params);
        };
      }
    }
    return stmt;
  });

  const originalRelease = ctx.renders.release.bind(ctx.renders);
  vi.spyOn(ctx.renders, "release").mockImplementation((...args) => {
    releaseObservations.push({ sync: syncLevel(), inUnsynced: unsyncedDepth > 0 });
    return originalRelease(...args);
  });

  ctx.bus.on("ws", (ev: WsEvent) => {
    if (ev.type === "youtube.upload.updated") {
      eventObservations.push({
        phase: ev.upload.phase,
        progress: ev.upload.progress,
        bytesUploaded: ev.upload.bytesUploaded,
        sync: syncLevel(),
        inUnsynced: unsyncedDepth > 0,
        readerPayload: readRow(ev.upload.id),
      });
    }
  });
});

afterEach(async () => {
  openRender?.();
  vi.restoreAllMocks();
  reader?.close();
  await workspace?.ctx.close();
  rmSync(directory, { recursive: true, force: true });
});

it("uses unsynced writes only for render and upload progress callbacks and keeps durable writes and listeners at FULL", async () => {
  holdRender();
  const job = publish();

  await vi.waitFor(() => {
    expect(runningWrites.some(w => w.payload.job.phase === "rendering" && w.payload.job.progress === 0.5)).toBe(true);
  });

  // Visible immediately from a second WAL connection before the next durable write runs.
  expect(readRow(job.id)?.job).toMatchObject({ phase: "rendering", progress: 0.5 });
  expect(syncLevel()).toBe(2);

  openRender!();
  await settle();

  expect(getYouTubeUpload(workspace.ctx, job.id)).toMatchObject({ phase: "done", videoId: "vid_123" });

  const summary = runningWrites.map(w => ({
    phase: w.payload.job.phase,
    progress: w.payload.job.progress,
    bytesUploaded: w.payload.job.bytesUploaded,
    sessionUri: Boolean(w.payload.sessionUri),
    finalSent: Boolean(w.payload.finalSent),
    sync: w.sync,
    inUnsynced: w.inUnsynced,
    inTransaction: w.inTransaction,
  }));

  expect(summary).toEqual([
    // waitForRenderReady onProgress (unsynced)
    { phase: "rendering", progress: 0.5, bytesUploaded: undefined, sessionUri: false, finalSent: false, sync: 1, inUnsynced: true, inTransaction: false },
    // transition into uploading (durable FULL)
    { phase: "uploading", progress: 0, bytesUploaded: 0, sessionUri: false, finalSent: false, sync: 2, inUnsynced: false, inTransaction: false },
    // onSessionUri (durable FULL)
    { phase: "uploading", progress: 0, bytesUploaded: 0, sessionUri: true, finalSent: false, sync: 2, inUnsynced: false, inTransaction: false },
    // chunk 1 uploadVideoResumable onProgress (unsynced)
    { phase: "uploading", progress: CHUNK / RENDER_BYTES, bytesUploaded: CHUNK, sessionUri: true, finalSent: false, sync: 1, inUnsynced: true, inTransaction: false },
    // chunk 2 uploadVideoResumable onProgress (unsynced)
    { phase: "uploading", progress: (2 * CHUNK) / RENDER_BYTES, bytesUploaded: 2 * CHUNK, sessionUri: true, finalSent: false, sync: 1, inUnsynced: true, inTransaction: false },
    // onFinalSent (durable FULL)
    { phase: "uploading", progress: (2 * CHUNK) / RENDER_BYTES, bytesUploaded: 2 * CHUNK, sessionUri: true, finalSent: true, sync: 2, inUnsynced: false, inTransaction: false },
    // final uploadVideoResumable onProgress (unsynced, right before synced finish())
    { phase: "uploading", progress: 1, bytesUploaded: RENDER_BYTES, sessionUri: true, finalSent: true, sync: 1, inUnsynced: true, inTransaction: false },
  ]);

  // Every unsynced write was immediately readable from the second WAL connection and restored FULL afterward.
  // Count only calls that wrote `youtube_uploads` so unrelated subsystems (such as render progress or trash
  // housekeeping) sharing the same DB do not inflate the count, while still checking every outer call restored FULL.
  const unsyncedWrites = runningWrites.filter(w => w.inUnsynced);
  expect(unsyncedWrites).toHaveLength(4);
  expect(youtubeUnsyncedCalls).toBe(4);
  expect(syncAfterUnsynced.length).toBeGreaterThanOrEqual(4);
  expect(syncAfterUnsynced.every(level => level === 2)).toBe(true);
  for (const write of unsyncedWrites) {
    expect(write.readerPayload?.job.progress).toBe(write.payload.job.progress);
    expect(write.readerPayload?.job.bytesUploaded).toBe(write.payload.job.bytesUploaded);
  }

  // Every upsert (start, finish) and every ws listener ran strictly at FULL outside unsynced.
  expect(upsertSyncLevels).toEqual([
    { sync: 2, inUnsynced: false, phase: "rendering" },
    { sync: 2, inUnsynced: false, phase: "done" },
  ]);
  expect(eventObservations.length).toBeGreaterThanOrEqual(6);
  for (const ev of eventObservations) {
    expect(ev.sync).toBe(2);
    expect(ev.inUnsynced).toBe(false);
    expect(ev.readerPayload?.job.progress).toBe(ev.progress);
  }
  expect(syncLevel()).toBe(2);
});

it("runs cancelYouTubeUpload and emitUpload at FULL when an unsynced render progress sees a cancelled row", async () => {
  holdRender();
  const job = publish();
  const render = workspace.ctx.repos.renders.get(job.renderId!)!;

  await vi.waitFor(() => {
    expect(runningWrites.some(w => w.payload.job.phase === "rendering" && w.payload.job.progress === 0.5)).toBe(true);
  });

  // Another copy of Scarlet cancels the row in the shared WAL database.
  reader.prepare("UPDATE youtube_uploads SET state = 'cancelled' WHERE id = ?").run(job.id);
  nowMs += 250;
  releaseObservations = [];
  upsertSyncLevels = [];
  eventObservations = [];

  workspace.ctx.bus.publish({
    type: "render.updated",
    projectId: project.id,
    render: { ...render, state: "running", progress: 0.75 },
  });

  const missedWrite = runningWrites.at(-1)!;
  expect(missedWrite.payload.job.progress).toBe(0.75);
  expect(missedWrite.sync).toBe(1);
  expect(missedWrite.inUnsynced).toBe(true);
  expect(missedWrite.changes).toBe(0);

  expect(releaseObservations).toEqual([{ sync: 2, inUnsynced: false }]);
  expect(upsertSyncLevels).toEqual([{ sync: 2, inUnsynced: false, phase: "cancelled" }]);
  expect(eventObservations.some(ev => ev.phase === "cancelled")).toBe(true);
  for (const ev of eventObservations) {
    expect(ev.sync).toBe(2);
    expect(ev.inUnsynced).toBe(false);
  }
  expect(syncLevel()).toBe(2);

  openRender!();
  await settle();
  expect(getYouTubeUpload(workspace.ctx, job.id)?.phase).toBe("cancelled");
});

it("runs cancelYouTubeUpload and emitUpload at FULL when an unsynced upload progress sees a missing row", async () => {
  let uploadId = "";
  let cancelledDuringUpload = false;
  onChunk = (_index, end) => {
    if (!cancelledDuringUpload) {
      cancelledDuringUpload = true;
      reader.prepare("DELETE FROM youtube_uploads WHERE id = ?").run(uploadId);
      releaseObservations = [];
      upsertSyncLevels = [];
      eventObservations = [];
    }
    return new Response(null, { status: 308, headers: { Range: `bytes=0-${end}` } });
  };

  const job = publish();
  uploadId = job.id;
  await settle();

  const missedWrite = runningWrites.find(w => w.payload.job.bytesUploaded === CHUNK)!;
  expect(missedWrite.sync).toBe(1);
  expect(missedWrite.inUnsynced).toBe(true);
  expect(missedWrite.changes).toBe(0);

  expect(releaseObservations.length).toBeGreaterThanOrEqual(1);
  for (const obs of releaseObservations) {
    expect(obs).toEqual({ sync: 2, inUnsynced: false });
  }
  expect(upsertSyncLevels).toEqual([{ sync: 2, inUnsynced: false, phase: "cancelled" }]);
  expect(eventObservations.some(ev => ev.phase === "cancelled")).toBe(true);
  for (const ev of eventObservations) {
    expect(ev.sync).toBe(2);
    expect(ev.inUnsynced).toBe(false);
  }
  expect(getYouTubeUpload(workspace.ctx, job.id)?.phase).toBe("cancelled");
  expect(syncLevel()).toBe(2);
});
