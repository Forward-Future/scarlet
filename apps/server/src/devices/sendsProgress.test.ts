import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { createApp } from "../app.js";
import { openDb } from "../db.js";
import { RESUME_CHECK_BYTES } from "./incomingSends.js";
import { DeviceLinks } from "./links.js";

const PEER_ID = "11111111-1111-4111-8111-111111111111";
const PROJECT_ID = "proj-sends-progress";
const CHUNK_BYTES = 1024 * 1024;
const FILE_BYTES = 2 * CHUNK_BYTES;

interface SavedRow {
  id: string;
  paused: boolean;
  items: Array<{ sent?: number; done?: boolean; error?: string; errorCode?: string }>;
}

interface SaveRecord {
  sent: number | undefined;
  paused: boolean;
  done: boolean;
  error: string | undefined;
  insideUnsynced: boolean;
  synchronous: unknown;
}

interface InternalJob extends SavedRow {
  controller: AbortController;
  attempt?: AbortController;
  running: boolean;
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function tailHashOf(payload: Buffer, offset: number) {
  const len = Math.min(offset, RESUME_CHECK_BYTES);
  return createHash("sha256").update(payload.subarray(offset - len, offset)).digest("hex");
}

async function setup() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "scarlet-sends-progress-")));
  const { ctx } = createApp({ dataDir: join(root, "library"), env: {}, log() {} });
  const reader = openDb(ctx.paths.db);
  onTestFinished(async () => {
    reader.close();
    if (!ctx.shutdown.aborted) await ctx.close();
    rmSync(root, { recursive: true, force: true });
  });

  const links = new DeviceLinks(ctx, 0, { name: "MacBook Pro", net: null });
  vi.spyOn(links, "signedIn").mockReturnValue(true);
  vi.spyOn(links, "stillLinked").mockReturnValue(true);
  vi.spyOn(links, "peers").mockReturnValue([{ id: PEER_ID, name: "Mac Studio" }] as ReturnType<DeviceLinks["peers"]>);
  vi.spyOn(links, "peerRoute").mockReturnValue({ route: "direct" });
  vi.spyOn(links, "invalidateCatalog").mockImplementation(() => {});
  vi.spyOn(links, "inBackground").mockImplementation(() => {});

  const payload = Buffer.alloc(FILE_BYTES);
  for (let i = 0; i < payload.length; i += 4096) payload[i] = (i / 4096) & 0xff;
  const filePath = join(root, "clip.bin");
  writeFileSync(filePath, payload);

  let unsyncedDepth = 0;
  const origUnsynced = ctx.db.unsynced.bind(ctx.db);
  const unsyncedSpy = vi.spyOn(ctx.db, "unsynced").mockImplementation(write => {
    unsyncedDepth += 1;
    try { return origUnsynced(write); }
    finally { unsyncedDepth -= 1; }
  });

  const sendsAny = links.sends as unknown as {
    save: (job: InternalJob) => void;
    jobs: Map<string, InternalJob>;
  };
  const saves: SaveRecord[] = [];
  const origSave = sendsAny.save.bind(links.sends);
  vi.spyOn(sendsAny, "save").mockImplementation(job => {
    const item = job.items[0]!;
    saves.push({
      sent: item.sent,
      paused: job.paused,
      done: !!item.done,
      error: item.error,
      insideUnsynced: unsyncedDepth > 0,
      synchronous: ctx.db.pragma("synchronous", { simple: true }),
    });
    origSave(job);
  });

  const readRow = (id: string): SavedRow | undefined => {
    const row = reader.prepare("SELECT job FROM linked_sends WHERE id=?").get(id) as { job: string } | undefined;
    return row ? (JSON.parse(row.job) as SavedRow) : undefined;
  };

  return { ctx, reader, links, sendsAny, payload, filePath, unsyncedSpy, saves, readRow };
}

it("runs per-chunk progress saves inside db.unsynced, keeps open and completion durable, and is immediately readable from a second WAL connection", async () => {
  const { ctx, reader, links, filePath, unsyncedSpy, saves, readRow } = await setup();
  expect(ctx.db.pragma("journal_mode", { simple: true })).toBe("wal");
  expect(ctx.db.pragma("synchronous", { simple: true })).toBe(2);

  let sendId = "";
  const seenOffsets: number[] = [];
  const readerSentBeforeChunk1 = deferred<number | undefined>();
  const readerSentBeforeComplete = deferred<number | undefined>();
  const unsyncedBeforeChunk1 = deferred<number>();
  const syncBeforeChunk1 = deferred<unknown>();
  const unsyncedBeforeComplete = deferred<number>();

  vi.spyOn(links, "request").mockImplementation(async (_peer, path, init) => {
    const bytes = init?.body ? (await new Response(init.body as BodyInit).arrayBuffer()).byteLength : 0;
    if (path === "/files-on-the-way") return Response.json({ ok: true });
    if (path === "/media/reuse") return Response.json({ status: "missing" });
    if (path.endsWith("/open")) return Response.json({ done: false, offset: 0 });
    if (path.includes("/chunk?")) {
      const offset = Number(new URL("http://peer" + path).searchParams.get("offset"));
      seenOffsets.push(offset);
      if (offset === CHUNK_BYTES) {
        readerSentBeforeChunk1.resolve(readRow(sendId)?.items[0]?.sent);
        unsyncedBeforeChunk1.resolve(unsyncedSpy.mock.calls.length);
        syncBeforeChunk1.resolve(ctx.db.pragma("synchronous", { simple: true }));
      }
      return Response.json({ offset: offset + bytes });
    }
    if (path.endsWith("/complete")) {
      readerSentBeforeComplete.resolve(readRow(sendId)?.items[0]?.sent);
      unsyncedBeforeComplete.resolve(unsyncedSpy.mock.calls.length);
      return Response.json({ ok: true });
    }
    throw new Error(`Unexpected request: ${path}`);
  });

  const started = await links.sends.start(PEER_ID, PROJECT_ID, [filePath], "editor", [randomUUID()]);
  sendId = started.sends[0]!.id;

  expect(await readerSentBeforeChunk1.promise).toBe(CHUNK_BYTES);
  expect(await unsyncedBeforeChunk1.promise).toBe(1);
  expect(await syncBeforeChunk1.promise).toBe(2);
  expect(await readerSentBeforeComplete.promise).toBe(FILE_BYTES);
  expect(await unsyncedBeforeComplete.promise).toBe(2);

  await vi.waitFor(() => expect(links.sends.list()).toEqual([]));
  expect(reader.prepare("SELECT 1 FROM linked_sends").all()).toEqual([]);
  expect(seenOffsets).toEqual([0, CHUNK_BYTES]);
  expect(unsyncedSpy).toHaveBeenCalledTimes(2);
  expect(ctx.db.pragma("synchronous", { simple: true })).toBe(2);
  expect(saves).toEqual([
    { sent: 0, paused: false, done: false, error: undefined, insideUnsynced: false, synchronous: 2 },
    { sent: CHUNK_BYTES, paused: false, done: false, error: undefined, insideUnsynced: true, synchronous: 1 },
    { sent: FILE_BYTES, paused: false, done: false, error: undefined, insideUnsynced: true, synchronous: 1 },
    { sent: FILE_BYTES, paused: false, done: true, error: undefined, insideUnsynced: false, synchronous: 2 },
  ]);
});

it("keeps pause, permanent error, and 404 retry saves outside db.unsynced", async () => {
  // Pause after chunk 0.
  {
    const { ctx, links, sendsAny, filePath, unsyncedSpy, saves, readRow } = await setup();
    const chunk1Started = deferred();
    vi.spyOn(links, "request").mockImplementation(async (_peer, path, init) => {
      if (path === "/files-on-the-way") return Response.json({ ok: true });
      if (path === "/media/reuse") return Response.json({ status: "missing" });
      if (path.endsWith("/open")) return Response.json({ done: false, offset: 0 });
      if (path.includes("/chunk?")) {
        const offset = Number(new URL("http://peer" + path).searchParams.get("offset"));
        if (offset === CHUNK_BYTES) {
          chunk1Started.resolve();
          await new Promise<never>((_resolve, reject) => {
            if (init?.signal?.aborted) { reject(init.signal.reason); return; }
            init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
          });
        }
        const bytes = init?.body ? (await new Response(init.body as BodyInit).arrayBuffer()).byteLength : 0;
        return Response.json({ offset: offset + bytes });
      }
      throw new Error(`Unexpected request: ${path}`);
    });

    const { sends } = await links.sends.start(PEER_ID, PROJECT_ID, [filePath], "editor", [randomUUID()]);
    const sendId = sends[0]!.id;
    await chunk1Started.promise;

    links.sends.pause(sendId, true);
    await vi.waitFor(() => expect(sendsAny.jobs.get(sendId)?.attempt).toBeUndefined());
    expect(unsyncedSpy).toHaveBeenCalledTimes(1);
    expect(readRow(sendId)).toMatchObject({ paused: true, items: [{ sent: CHUNK_BYTES }] });
    expect(saves).toEqual([
      { sent: 0, paused: false, done: false, error: undefined, insideUnsynced: false, synchronous: 2 },
      { sent: CHUNK_BYTES, paused: false, done: false, error: undefined, insideUnsynced: true, synchronous: 1 },
      { sent: CHUNK_BYTES, paused: true, done: false, error: undefined, insideUnsynced: false, synchronous: 2 },
    ]);
    expect(ctx.db.pragma("synchronous", { simple: true })).toBe(2);
  }

  // Permanent error (507) on chunk 1, followed by retry hitting 404 on /open.
  {
    const { ctx, links, sendsAny, filePath, unsyncedSpy, saves, readRow } = await setup();
    let openCalls = 0;
    vi.spyOn(links, "request").mockImplementation(async (_peer, path, init) => {
      const bytes = init?.body ? (await new Response(init.body as BodyInit).arrayBuffer()).byteLength : 0;
      if (path === "/files-on-the-way") return Response.json({ ok: true });
      if (path === "/media/reuse") return Response.json({ status: "missing" });
      if (path.endsWith("/open")) {
        openCalls += 1;
        if (openCalls === 1) return Response.json({ done: false, offset: 0 });
        return Response.json({ error: { code: "not_found", message: "Missing project" } }, { status: 404 });
      }
      if (path.includes("/chunk?")) {
        const offset = Number(new URL("http://peer" + path).searchParams.get("offset"));
        if (offset === CHUNK_BYTES) {
          return Response.json({ error: { code: "insufficient_space", message: "Disk full" } }, { status: 507 });
        }
        return Response.json({ offset: offset + bytes });
      }
      throw new Error(`Unexpected request: ${path}`);
    });

    const { sends } = await links.sends.start(PEER_ID, PROJECT_ID, [filePath], "editor", [randomUUID()]);
    const sendId = sends[0]!.id;
    await vi.waitFor(() => {
      expect(links.sends.list()[0]?.state).toBe("failed");
      expect(sendsAny.jobs.get(sendId)?.running).toBe(false);
    });
    expect(readRow(sendId)?.items[0]).toMatchObject({ sent: CHUNK_BYTES, error: "Disk full", errorCode: "insufficient_space" });

    // Retry from failed state hits 404 on /open and persists the error durably.
    links.sends.pause(sendId, false);
    await vi.waitFor(() => {
      expect(links.sends.list()[0]?.error).toContain("no longer on Mac Studio");
      expect(sendsAny.jobs.get(sendId)?.running).toBe(false);
    });
    expect(unsyncedSpy).toHaveBeenCalledTimes(1);
    expect(ctx.db.pragma("synchronous", { simple: true })).toBe(2);
    expect(saves).toEqual([
      { sent: 0, paused: false, done: false, error: undefined, insideUnsynced: false, synchronous: 2 },
      { sent: CHUNK_BYTES, paused: false, done: false, error: undefined, insideUnsynced: true, synchronous: 1 },
      { sent: CHUNK_BYTES, paused: false, done: false, error: "Disk full", insideUnsynced: false, synchronous: 2 },
      { sent: CHUNK_BYTES, paused: false, done: false, error: "Disk full", insideUnsynced: false, synchronous: 2 },
      { sent: CHUNK_BYTES, paused: false, done: false, error: undefined, insideUnsynced: false, synchronous: 2 },
      { sent: CHUNK_BYTES, paused: false, done: false, error: "The project is no longer on Mac Studio.", insideUnsynced: false, synchronous: 2 },
    ]);
  }
});

it("preserves unsynced chunk progress after clearing in-memory jobs and calling recover()", async () => {
  const { ctx, links, sendsAny, payload, filePath, unsyncedSpy, readRow } = await setup();
  let received = 0;
  let crashedOnce = false;
  const chunk1Reached = deferred();
  const resumeOpenReached = deferred();
  const allowResumeOpen = deferred();
  const committedOffsets: number[] = [];

  vi.spyOn(links, "request").mockImplementation(async (_peer, path, init) => {
    const bytes = init?.body ? (await new Response(init.body as BodyInit).arrayBuffer()).byteLength : 0;
    if (path === "/files-on-the-way") return Response.json({ ok: true });
    if (path === "/media/reuse") return Response.json({ status: "missing" });
    if (path.endsWith("/open")) {
      if (received > 0) {
        resumeOpenReached.resolve();
        await allowResumeOpen.promise;
        return Response.json({ done: false, offset: received, tailHash: tailHashOf(payload, received) });
      }
      return Response.json({ done: false, offset: 0 });
    }
    if (path.includes("/chunk?")) {
      const offset = Number(new URL("http://peer" + path).searchParams.get("offset"));
      if (offset === CHUNK_BYTES && !crashedOnce) {
        crashedOnce = true;
        chunk1Reached.resolve();
        throw new Error("sender disconnected");
      }
      committedOffsets.push(offset);
      received = offset + bytes;
      return Response.json({ offset: received });
    }
    if (path.endsWith("/complete")) return Response.json({ ok: true });
    throw new Error(`Unexpected request: ${path}`);
  });

  const { sends } = await links.sends.start(PEER_ID, PROJECT_ID, [filePath], "editor", [randomUUID()]);
  const sendId = sends[0]!.id;
  await chunk1Reached.promise;

  // Before abort or any durable write, the second WAL connection already sees chunk 0's progress.
  expect(readRow(sendId)?.items[0]?.sent).toBe(CHUNK_BYTES);
  expect(unsyncedSpy).toHaveBeenCalledTimes(1);

  // Simulate sender restart (matching linkedDevices.test.ts).
  sendsAny.jobs.get(sendId)!.controller.abort();
  sendsAny.jobs.clear();
  ctx.db.prepare("UPDATE linked_sends SET worker=NULL").run();

  links.sends.recover();
  await resumeOpenReached.promise;
  expect(links.sends.list()[0]?.sent).toBe(CHUNK_BYTES);

  allowResumeOpen.resolve();
  await vi.waitFor(() => expect(links.sends.list()).toEqual([]));
  expect(committedOffsets).toEqual([0, CHUNK_BYTES]);
  expect(unsyncedSpy).toHaveBeenCalledTimes(2);
  expect(ctx.db.pragma("synchronous", { simple: true })).toBe(2);
});
