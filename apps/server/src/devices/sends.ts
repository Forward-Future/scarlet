import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { createReadStream } from "node:fs";
import { open } from "node:fs/promises";
import { basename, isAbsolute } from "node:path";
import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import type { FileSend, FileSendItem, FileSendPhase } from "@scarlet/shared";
import { engineIsAlive } from "../context.js";
import { badRequest, conflict, HttpError, notFound } from "../errors.js";
import type { Announced } from "./arrivals.js";
import { DeviceId, readReply } from "./transport.js";
import { Id } from "./files.js";
import { type DeviceLinks, jsonRequest } from "./links.js";
import { tryReuseRemoteMedia } from "./mediaReuse.js";

const RETRY_MS = 5_000;
const STALL_MS = 8_000;
const CHUNK_BYTES = 4 * 1024 * 1024;
const isLink = (source: string) => /^https?:\/\//i.test(source);
const itemName = (source: string) => isLink(source) ? source : basename(source);

async function regularFile(file: string) {
  if (!isAbsolute(file)) throw badRequest("file_path", "Choose a file on this device.");
  // Opened, not only looked at: a file macOS keeps from Scarlet can be listed but not read.
  const handle = await open(file).catch(() => { throw badRequest("file_path", `“${basename(file)}” can’t be read on this computer.`); });
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw badRequest("file_path", "Choose a regular file.");
    return info;
  } finally { await handle.close(); }
}

/** Still being written, as a recording or a copy that hasn't finished is: sending it again now would fail the same way. */
const fileChanged = () => conflict("file_changed", "The file changed while it was being sent. Try again once it has finished saving.");

/** A file on this computer as the upload another computer's engine takes, read only as fast as it is sent. */
export async function fileUpload(file: string, { name = basename(file), signal, onChunk, onDone }: {
  name?: string; signal?: AbortSignal; onChunk?(bytes: number, size: number): void | Promise<void>; onDone?(): void;
} = {}): Promise<RequestInit> {
  const { size } = await regularFile(file);
  const boundary = "Scarlet-" + randomUUID();
  const start = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name.replace(/["\r\n]/g, "_")}"\r\nContent-Type: application/octet-stream\r\n\r\n`);
  const end = Buffer.from(`\r\n--${boundary}--\r\n`);
  const body = Readable.toWeb(Readable.from((async function* () {
    yield start;
    let read = 0;
    for await (const chunk of createReadStream(file, { signal })) {
      read += chunk.length;
      // More than promised would spill past the upload into what the other computer reads next.
      if (read > size) throw fileChanged();
      await onChunk?.(chunk.length, size);
      yield chunk;
    }
    // Fewer bytes than promised would leave the other computer waiting for the rest.
    if (read !== size) throw fileChanged();
    yield end;
    onDone?.();
  })())) as ReadableStream<Uint8Array>;
  return { method: "POST", body, signal, headers: { "content-type": "multipart/form-data; boundary=" + boundary,
    "content-length": String(start.length + size + end.length) } };
}

interface Item { source: string; importId: string; size: number; done?: boolean; reused?: boolean; error?: string }
interface Saved { id: string; projectId: string; destination: string; paused: boolean; items: Item[] }
interface Job extends Saved {
  /** The other computer knows these are coming, so a request there waits for them. */
  announced: boolean;
  /** True once the destination peer replied that it does not support `/media/reuse`. */
  reuseUnsupported?: boolean;
  controller: AbortController;
  bell: EventEmitter;
  running: boolean;
  waiting: boolean;
  at: number;
  phase: Exclude<FileSendPhase, "stalled">;
  /** Bytes of the file on its way that have left this computer. */
  current: number;
  rate?: number;
  lastChunkAt: number;
  retries: number;
  sample: { at: number; bytes: number };
}

/**
 * Files chosen here for a project on another of the editor's computers. The engine sends them, so they carry on while
 * the window goes elsewhere, and pick up after Scarlet restarts or the other computer was out of reach. A file cut off
 * part-way starts again; one that arrived isn't sent twice (`importId`).
 */
export class FileSends {
  private jobs = new Map<string, Job>();
  constructor(private links: DeviceLinks) {
    const { db, shutdown } = links.ctx;
    db.exec("CREATE TABLE IF NOT EXISTS linked_sends (id TEXT PRIMARY KEY, job TEXT NOT NULL, worker INTEGER)");
    if (links.ctx.inheritedEnginePid) {
      db.prepare("UPDATE linked_sends SET worker=NULL WHERE worker=?").run(process.pid);
    }
    const timer = setInterval(() => this.recover(), 15_000);
    timer.unref();
    shutdown.addEventListener("abort", () => {
      clearInterval(timer);
      for (const job of this.jobs.values()) job.controller.abort();
      // The next engine takes them up at once.
      db.prepare("UPDATE linked_sends SET worker=NULL WHERE worker=?").run(process.pid);
    }, { once: true });
    if (links.enabled()) this.recover();
  }
  private get db() { return this.links.ctx.db; }

  list(): FileSend[] {
    const now = Date.now();
    return [...this.jobs.values()].map(job => {
      const { id, projectId, destination, items } = job;
      const item = items[job.at] ?? items.at(-1)!;
      const failed = items.filter(i => i.error);
      const state = job.paused ? "paused" : !job.running ? "failed" : job.waiting ? "waiting" : "sending";
      const stalled = state === "sending" && job.phase === "sending" && job.current < item.size &&
        job.lastChunkAt > 0 && now - job.lastChunkAt >= STALL_MS;
      const phase: FileSendPhase | undefined = state === "sending" ? (stalled ? "stalled" : job.phase) : undefined;
      const routeInfo = this.links.peerRoute(destination);
      const fileItems: FileSendItem[] = items.map((entry, idx) => {
        const name = itemName(entry.source);
        const sent = entry.done ? entry.size : idx === job.at ? job.current : 0;
        const itemState: FileSendItem["state"] =
          entry.done ? "done"
          : entry.error ? "failed"
          : idx > job.at ? "queued"
          : state === "paused" ? "paused"
          : state === "waiting" ? "waiting"
          : state === "failed" ? "failed"
          : phase === "finishing" ? "finishing"
          : phase === "downloading" ? "downloading"
          : "sending";
        return {
          name,
          size: entry.size,
          sent,
          state: itemState,
          ...(entry.reused && { reused: true }),
          ...(entry.error && { error: entry.error }),
        };
      });
      const reused = items.filter(i => i.done && i.reused);
      const reusedFiles = reused.length;
      const reusedBytes = reused.reduce((sum, i) => sum + i.size, 0);
      return {
        id, projectId, destination, state,
        ...(phase && { phase }),
        name: itemName(item.source),
        file: Math.min(job.at + 1, items.length),
        files: items.length,
        sent: items.reduce((sum, i) => sum + (i.done ? i.size : 0), job.current),
        total: items.reduce((sum, i) => sum + i.size, 0),
        ...(state === "sending" && phase === "sending" && job.rate && { rate: job.rate }),
        ...(routeInfo && { route: routeInfo.route, ...(routeInfo.relay && { relay: routeInfo.relay }) }),
        items: fileItems,
        ...(reusedFiles > 0 && { reusedFiles, reusedBytes }),
        ...(job.retries > 0 && { retries: job.retries }),
        ...(failed.length && { error: failed.map(i => `${itemName(i.source)}: ${i.error}`).join(" · ") }),
      };
    });
  }

  /** The local file on this computer for one item in an active send, or undefined for links or unknown sends. */
  itemSource(id: string, index: number): string | undefined {
    const job = this.jobs.get(id);
    if (!job || !Number.isInteger(index) || index < 0 || index >= job.items.length) return undefined;
    const source = job.items[index]!.source;
    return isLink(source) ? undefined : source;
  }

  async start(destination: string, projectId: string, sources: string[]) {
    Id.parse(projectId); DeviceId.parse(destination);
    if (!this.links.peers().some(p => p.id === destination)) throw notFound("Linked computer");
    const items = await Promise.all(sources.map(async (source): Promise<Item> =>
      ({ source, importId: randomUUID(), size: isLink(source) ? 0 : (await regularFile(source)).size })));
    const saved: Saved = { id: randomUUID(), projectId, destination, paused: false, items };
    this.db.prepare("INSERT INTO linked_sends(id,job,worker) VALUES(?,?,?)").run(saved.id, JSON.stringify(saved), process.pid);
    // Told before the project opens there, so a request sent at once waits for them.
    this.adopt(saved, await this.announce(saved));
    return { sends: this.list() };
  }

  /** What is still on its way to a project on `peer`, which asks: any engine's here, one that starts again included. */
  goingTo(peer: string) {
    return (this.db.prepare("SELECT job FROM linked_sends").all() as { job: string }[]).flatMap(row => {
      const saved = JSON.parse(row.job) as Saved;
      const job = this.jobs.get(saved.id);
      const items = job?.items ?? saved.items;
      if (saved.destination !== peer || (job && !job.running) || !items.some(i => !i.done && !i.error)) return [];
      return [{ id: saved.id, sent: items.reduce((sum, i) => sum + (i.done ? i.size : 0), job?.current ?? 0), total: items.reduce((sum, i) => sum + i.size, 0) }];
    });
  }

  private async announce({ id, projectId, destination, items }: Saved): Promise<boolean> {
    const body: Announced = { id, projectId, total: items.reduce((sum, i) => sum + i.size, 0), imports: items.map(i => i.importId) };
    try {
      const reply = await this.links.request(destination, "/files-on-the-way", { ...jsonRequest(body), signal: AbortSignal.timeout(5_000) }, { skipOfflineMark: true });
      await reply.body?.cancel();
      // An older Scarlet there answers that it doesn't know this, and takes the files as before.
      return true;
    } catch { return false; }
  }

  pause(id: string, paused: boolean) {
    const job = this.jobs.get(id);
    if (!job) throw notFound("Transfer");
    job.paused = paused;
    job.rate = undefined;
    const now = Date.now();
    job.sample = { at: now, bytes: 0 };
    job.lastChunkAt = now;
    this.save(job);
    if (!paused) {
      job.retries = 0;
      job.bell.emit("resume");
      if (!job.running) void this.run(job);
    }
    return { sends: this.list() };
  }

  /** Stop sending. Files that arrived stay in the project, and the one on its way is dropped there. */
  cancel(id: string) {
    const job = this.jobs.get(id);
    job?.controller.abort();
    if (job) {
      for (const item of job.items) {
        if (!item.done && !isLink(item.source)) {
          void this.discardRemoteChunk(job.destination, job.projectId, item.importId);
        }
      }
    }
    this.forget(id);
    return { sends: this.list() };
  }

  /** Immediately wake any transfers waiting on `peerId` when that computer comes back online. */
  wakePeer(peerId: string) {
    for (const job of this.jobs.values()) {
      if (job.destination === peerId && job.waiting && !job.paused) {
        job.bell.emit("wake");
      }
    }
    this.recover();
  }

  private async discardRemoteChunk(destination: string, projectId: string, importId: string) {
    try {
      const res = await this.links.request(
        destination,
        `/api/projects/${projectId}/media/chunks/${importId}`,
        { method: "DELETE", signal: AbortSignal.timeout(4_000) },
        { skipOfflineMark: true },
      );
      await res.body?.cancel();
    } catch { /* best-effort cleanup */ }
  }

  private async waitRetry(job: Job, signal: AbortSignal) {
    const wake = new AbortController();
    const onWake = () => wake.abort();
    job.bell.once("wake", onWake);
    try {
      await delay(RETRY_MS, undefined, { signal: AbortSignal.any([signal, wake.signal]), ref: false });
    } catch {
      if (signal.aborted) throw signal.reason;
    } finally {
      job.bell.off("wake", onWake);
    }
  }

  private forget(id: string) {
    this.jobs.delete(id);
    this.db.prepare("DELETE FROM linked_sends WHERE id=?").run(id);
  }
  private save({ id, projectId, destination, paused, items }: Job) {
    this.db.prepare("UPDATE linked_sends SET job=? WHERE id=?").run(JSON.stringify({ id, projectId, destination, paused, items } satisfies Saved), id);
  }
  private adopt(saved: Saved, announced = false) {
    const pending = saved.items.findIndex(i => !i.done);
    const at = pending >= 0 ? pending : Math.max(0, saved.items.length - 1);
    const job: Job = { ...saved, announced, controller: new AbortController(), bell: new EventEmitter(), running: false, waiting: false,
      at, phase: isLink(saved.items[at]?.source ?? "") ? "downloading" : "connecting",
      current: 0, lastChunkAt: 0, retries: 0, sample: { at: Date.now(), bytes: 0 } };
    this.jobs.set(job.id, job);
    void this.run(job);
  }

  /** Take up what an engine that has gone was sending. */
  recover() {
    if (this.links.ctx.shutdown.aborted || !this.links.signedIn()) return;
    for (const row of this.db.prepare("SELECT * FROM linked_sends").all() as { id: string; job: string; worker: number | null }[]) {
      if (this.jobs.has(row.id) || (row.worker && engineIsAlive(this.links.ctx, row.worker))) continue;
      const claimed = this.db.prepare("UPDATE linked_sends SET worker=? WHERE id=? AND worker IS ?").run(process.pid, row.id, row.worker);
      if (claimed.changes) this.adopt(JSON.parse(row.job) as Saved);
    }
  }

  private async resumed(job: Job, signal: AbortSignal) {
    while (job.paused) await once(job.bell, "resume", { signal });
  }

  private async run(job: Job) {
    const { signal } = job.controller;
    job.running = true;
    for (const item of job.items) delete item.error;
    try {
      for (job.at = 0; job.at < job.items.length; job.at++) {
        const item = job.items[job.at]!;
        while (!item.done && !item.error) {
          await this.resumed(job, signal);
          signal.throwIfAborted();
          try {
            await this.send(job, item);
            item.done = true;
            job.retries = 0;
            this.links.invalidateCatalog(job.destination);
          } catch (error) {
            signal.throwIfAborted();
            // The project or that computer is gone, so there is nowhere to send the rest.
            if (error instanceof HttpError && error.status === 404) { this.forget(job.id); return; }
            // Out of reach, asleep, restarting, or truncated upload stream: resume once it answers.
            const retryable = !(error instanceof HttpError)
              || [408, 499, 502, 503, 504].includes(error.status)
              || (error.status === 400 && error.code === "bad_upload")
              || (error.status === 500 && job.retries < 5);
            if (retryable) {
              job.rate = undefined;
              job.waiting = true;
              job.retries += 1;
              job.phase = isLink(item.source) ? "downloading" : "connecting";
              job.lastChunkAt = 0;
              await this.waitRetry(job, signal);
            } else {
              job.current = 0;
              item.error = error.message;
            }
          } finally {
            if (item.done || item.error) job.current = 0;
            job.rate = undefined;
            job.lastChunkAt = 0;
          }
          if (!signal.aborted) this.save(job);
        }
      }
      if (job.items.every(i => i.done)) this.forget(job.id);
    } catch (error) {
      if (!signal.aborted) this.links.ctx.log("[devices] send: " + (error as Error).message);
    } finally { job.running = false; job.announced = false; }
  }

  private async send(job: Job, item: Item) {
    // Ends with this try, so a read held by a pause doesn't outlive the connection it was for.
    const attempt = new AbortController();
    const signal = AbortSignal.any([job.controller.signal, attempt.signal]);
    const link = isLink(item.source);
    const initial = link ? undefined : await regularFile(item.source);
    job.phase = link ? "downloading" : "connecting";
    job.lastChunkAt = 0;
    job.announced ||= await this.announce(job);
    job.sample = { at: Date.now(), bytes: 0 };
    let refreshedRoute = false;
    try {
      if (link) {
        const init = { ...jsonRequest({ url: item.source, importId: item.importId }), signal };
        await readReply(await this.links.request(job.destination,
          `/api/projects/${job.projectId}/media/import`, init, { skipOfflineMark: true }));
        job.waiting = false;
        return;
      }

      const size = initial!.size;
      const mtimeMs = initial!.mtimeMs;
      item.size = size;

      if (!job.reuseUnsupported) {
        const result = await tryReuseRemoteMedia(this.links, job.destination, job.projectId, item.source, {
          importId: item.importId,
          signal,
          onChecking: () => { job.phase = "checking"; },
          onSize: s => { item.size = s; },
          beforeChunk: () => this.resumed(job, signal),
        });
        if (result.reused) {
          item.reused = true;
          job.waiting = false;
          this.links.ctx.log(`[devices] send: reused "${itemName(item.source)}" (${item.size} bytes) already on destination`);
          return;
        }
        if (result.unsupported) job.reuseUnsupported = true;
        await this.resumed(job, signal);
        const current = await regularFile(item.source);
        if (current.size !== size || Math.abs(current.mtimeMs - mtimeMs) > 1) throw fileChanged();
        job.phase = "connecting";
      }

      // Probe whether the peer supports byte-offset resumable chunks; fall back transparently to multipart for older peers.
      const chunkPath = `/api/projects/${job.projectId}/media/chunks/${item.importId}`;
      const probeRes = await this.links.request(job.destination, chunkPath, { method: "GET", signal }, { skipOfflineMark: true });
      let supportsChunks = false;
      let offset = 0;
      if (probeRes.ok) {
        const probed = await probeRes.json() as { complete?: boolean; offset?: number };
        if (probed.complete) {
          job.current = size;
          job.waiting = false;
          return;
        }
        supportsChunks = true;
        offset = Math.min(size, Math.max(0, Number(probed.offset ?? 0) || 0));
        job.current = offset;
      } else {
        const body = await probeRes.json().catch(() => null) as { error?: { code?: string; message?: string } } | null;
        if ((probeRes.status === 404 && body?.error?.message?.startsWith("no route")) || probeRes.status === 405) {
          supportsChunks = false;
        } else {
          throw new HttpError(probeRes.status, body?.error?.code ?? "device_error", body?.error?.message ?? `Peer returned ${probeRes.status}`);
        }
      }

      if (supportsChunks) {
        const encodedName = encodeURIComponent(basename(item.source));
        let sentEmpty = false;
        while (offset < size || (size === 0 && !sentEmpty)) {
          await this.resumed(job, signal);
          signal.throwIfAborted();
          const currentStat = await regularFile(item.source);
          if (currentStat.size !== size || Math.abs(currentStat.mtimeMs - mtimeMs) > 1) {
            await this.discardRemoteChunk(job.destination, job.projectId, item.importId);
            throw fileChanged();
          }
          const chunkLen = Math.min(CHUNK_BYTES, size - offset);
          const isLast = offset + chunkLen === size;
          const chunkStart = offset;
          const self = this;
          const body = chunkLen > 0
            ? Readable.toWeb(Readable.from((async function* () {
                let read = 0;
                for await (const piece of createReadStream(item.source, { start: chunkStart, end: chunkStart + chunkLen - 1, signal })) {
                  const buf = piece as Buffer;
                  read += buf.length;
                  if (read > chunkLen) throw fileChanged();
                  await self.resumed(job, signal);
                  const now = Date.now();
                  job.phase = "sending";
                  job.waiting = false;
                  job.lastChunkAt = now;
                  job.current = Math.min(size, job.current + buf.length);
                  job.sample.bytes += buf.length;
                  if (!refreshedRoute && !self.links.peerRoute(job.destination)) {
                    refreshedRoute = true;
                    void self.links.refresh().catch(() => {});
                  }
                  const seconds = (now - job.sample.at) / 1000;
                  if (seconds >= 1) {
                    const rate = job.sample.bytes / seconds;
                    job.rate = job.rate ? job.rate * 0.8 + rate * 0.2 : rate;
                    job.sample = { at: now, bytes: 0 };
                  }
                  yield buf;
                }
                if (read !== chunkLen) throw fileChanged();
                if (isLast) {
                  job.phase = "finishing";
                  job.rate = undefined;
                }
              })())) as ReadableStream<Uint8Array>
            : undefined;
          sentEmpty = true;
          const res = await this.links.request(
            job.destination,
            chunkPath,
            {
              method: "PUT",
              body,
              signal,
              headers: {
                "content-type": "application/octet-stream",
                "content-length": String(chunkLen),
                "x-scarlet-offset": String(chunkStart),
                "x-scarlet-total": String(size),
                "x-scarlet-filename": encodedName,
              },
            },
            { skipOfflineMark: true },
          );
          if (res.status === 409) {
            const payload = await res.json().catch(() => null) as { offset?: number; error?: { code?: string; message?: string } } | null;
            if (typeof payload?.offset === "number") {
              offset = Math.min(size, Math.max(0, payload.offset));
              job.current = offset;
              continue;
            }
            throw new HttpError(409, payload?.error?.code ?? "conflict", payload?.error?.message ?? "Conflict while sending file.");
          }
          const reply = await readReply<{ offset?: number }>(res);
          if (res.status === 201) {
            offset = size;
            job.current = size;
            break;
          }
          offset = typeof reply?.offset === "number" ? Math.min(size, reply.offset) : chunkStart + chunkLen;
          job.current = offset;
        }
        job.waiting = false;
        return;
      }

      const init = await fileUpload(item.source, {
        signal,
        onChunk: async (bytes, totalSize) => {
          // Measured again for each try, so the progress is of the file as it is now.
          item.size = totalSize;
          // Nothing more is read while paused: the other computer holds what it has and waits for the rest.
          await this.resumed(job, signal);
          const now = Date.now();
          job.phase = "sending";
          job.waiting = false;
          job.lastChunkAt = now;
          job.current = Math.min(totalSize, job.current + bytes);
          job.sample.bytes += bytes;
          if (!refreshedRoute && !this.links.peerRoute(job.destination)) {
            refreshedRoute = true;
            void this.links.refresh().catch(() => {});
          }
          const seconds = (now - job.sample.at) / 1000;
          if (seconds < 1) return;
          const rate = job.sample.bytes / seconds;
          job.rate = job.rate ? job.rate * 0.8 + rate * 0.2 : rate;
          job.sample = { at: now, bytes: 0 };
        },
        onDone: () => {
          job.phase = "finishing";
          job.rate = undefined;
        },
      });
      await readReply(await this.links.request(job.destination,
        `/api/projects/${job.projectId}/media?importId=${item.importId}`, init, { skipOfflineMark: true }));
      job.waiting = false;
    } finally { attempt.abort(); }
  }
}
