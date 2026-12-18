import { once } from "node:events";
import { resolveMediaFileAsync } from "@scarlet/render";
import type { FileSend } from "@scarlet/shared";
import { z } from "zod/v3";
import type { Ctx } from "../context.js";
import { ensureColumn } from "../db.js";
import { badRequest, HttpError, notFound } from "../errors.js";
import { isEditorMedia } from "../services/libraryMedia.js";
import { Id } from "./files.js";
import { type DeviceLinks, jsonRequest } from "./links.js";
import { peerFileName } from "./origin.js";
import { DeviceId, readReply } from "./transport.js";

const Video = z.object({ source: z.enum(["folder", "project"]), id: Id, importId: z.string().uuid() }).strict();
export type RequestedVideo = z.infer<typeof Video>;
export const VideoRequest = z.object({
  projectId: Id,
  videos: z.array(Video).min(1).max(10_000).refine(v => new Set(v.map(i => i.importId)).size === v.length, "Duplicate import"),
}).strict();
export const ReceiveVideos = VideoRequest.extend({ source: DeviceId }).strict();
export const ReceiveRequest = ReceiveVideos.extend({ destination: DeviceId.optional() }).strict();

const SAME_ACCOUNT_ERROR = "Only computers on the same account can copy videos between them.";

function asWaiting(send: FileSend): FileSend {
  if (send.state !== "sending") return send;
  const items = send.items?.map(item => item.state === "sending" || item.state === "finishing"
    ? { ...item, state: "waiting" as const } : item);
  return { ...send, items, state: "waiting", phase: undefined, rate: undefined };
}

/** Resolve an opaque selection on the computer that owns it. Paths and names never come from the requester. */
export async function requestedProjectVideo(ctx: Ctx, id: string) {
  const media = ctx.repos.projects.getMedia(id);
  if (media?.kind === "video" && media.status !== "failed" && isEditorMedia(media) && ctx.repos.projects.header(media.projectId)) {
    const path = await resolveMediaFileAsync(ctx.paths.media(media.projectId), media);
    if (path) return { path, name: peerFileName(media.name) };
  }
  throw notFound("Video on the other computer");
}

/** Track transfers this desktop asked for, locally or on another of the editor's computers. The source owns the durable job. */
export class VideoRequests {
  private latest = new Map<string, FileSend>();
  private latestRemote = new Map<string, FileSend>();
  private cancelling = new Set<string>();

  constructor(private links: DeviceLinks) {
    this.db.exec(`CREATE TABLE IF NOT EXISTS linked_video_requests (source TEXT, id TEXT, job TEXT NOT NULL, PRIMARY KEY(source, id));
      CREATE TABLE IF NOT EXISTS linked_remote_video_requests (destination TEXT, source TEXT, id TEXT, job TEXT NOT NULL, PRIMARY KEY(destination, source, id))`);
    ensureColumn(this.db, "linked_video_requests", "cancel_pending",
      "ALTER TABLE linked_video_requests ADD COLUMN cancel_pending INTEGER NOT NULL DEFAULT 0");
  }
  private get db() { return this.links.ctx.db; }

  clear() {
    this.latest.clear();
    this.latestRemote.clear();
    this.db.prepare("DELETE FROM linked_video_requests").run();
    this.db.prepare("DELETE FROM linked_remote_video_requests").run();
  }

  /** Bound discovery and the peer's reply. Once queued, the transfer has its own lifetime on the sender. */
  private async request<T>(
    peer: string,
    path: string,
    init: RequestInit,
    caller: AbortSignal,
    timeoutMs: number,
    updateMessage: (name: string) => string = name => `Update Scarlet on ${name} to copy videos from it.`,
  ) {
    const signal = AbortSignal.any([caller, this.links.ctx.shutdown, AbortSignal.timeout(timeoutMs)]);
    signal.throwIfAborted();
    const done = new AbortController();
    try {
      return await Promise.race([
        // It looks up every video on its drives before it answers. Slow isn't offline.
        this.links.request(peer, path, { ...init, signal }, { skipOfflineMark: true }).then(reply => readReply<T>(reply)),
        once(signal, "abort", { signal: done.signal }).then(() => { throw signal.reason; }),
      ]);
    } catch (error) {
      if (signal.aborted && signal.reason?.name === "TimeoutError") {
        throw new HttpError(504, "device_timeout", "The other computer didn’t answer in time. Try again.");
      }
      if (error instanceof HttpError && (error.status === 501 || (error.status === 403 && error.code !== "same_account_required"))) {
        const name = this.links.peers().find(p => p.id === peer)?.name ?? "the other computer";
        throw new HttpError(409, "update_required", updateMessage(name));
      }
      throw error;
    } finally {
      done.abort();
    }
  }

  async start({ source, projectId, videos }: z.infer<typeof ReceiveVideos>, caller: AbortSignal): Promise<FileSend[]> {
    const projects = this.links.ctx.repos.projects;
    if (!projects.header(projectId)) throw notFound("Project");
    const pending = videos.filter(v => !projects.importedMedia(projectId, v.importId));
    if (!pending.length) return [];
    const { sends } = await this.request<{ sends: FileSend[] }>(
      source, "/videos/send", jsonRequest({ projectId, videos: pending }), caller, 20_000,
    );
    const save = this.db.prepare("INSERT OR IGNORE INTO linked_video_requests(source,id,job) VALUES(?,?,?)");
    const saved: FileSend[] = [];
    for (const send of sends) {
      if (send.destination === this.links.id && send.projectId === projectId) {
        save.run(source, send.id, JSON.stringify(send));
        saved.push({ ...send, source });
      }
    }
    if (!projects.header(projectId)) {
      this.cancelProject(projectId);
      return [];
    }
    return saved;
  }

  /** Ask another of the editor's computers to pull videos directly from a third computer on the same account. */
  async startOn(destination: string, { source, projectId, videos }: z.infer<typeof ReceiveVideos>, caller: AbortSignal) {
    if (destination === this.links.id) return this.start({ source, projectId, videos }, caller);
    if (source === destination) throw badRequest("same_device", "Add videos from the project computer directly.");
    if (source === this.links.id) throw badRequest("same_device", "Choose files from this computer directly.");
    const peers = this.links.peers();
    const dest = peers.find(p => p.id === destination);
    const src = peers.find(p => p.id === source);
    if (!dest || !src) throw notFound("Linked computer");
    if (!this.links.sameAccount(destination) || !this.links.sameAccount(source)) {
      throw new HttpError(403, "same_account_required", SAME_ACCOUNT_ERROR);
    }
    let reply: { sends?: FileSend[] };
    try {
      reply = await this.request<{ sends?: FileSend[] }>(
        destination,
        "/videos/receive",
        jsonRequest({ source, projectId, videos }),
        caller,
        25_000,
        name => `Update Scarlet on ${name} to copy videos from other computers.`,
      );
    } catch (error) {
      if (error instanceof HttpError && error.code === "device_missing") {
        throw new HttpError(404, "device_missing", `${dest.name} isn’t connected to ${src.name} yet. Try again in a moment.`);
      }
      throw error;
    }
    const save = this.db.prepare("INSERT OR IGNORE INTO linked_remote_video_requests(destination,source,id,job) VALUES(?,?,?,?)");
    for (const send of reply.sends ?? []) {
      if (send.destination === destination && send.projectId === projectId && (send.source ?? source) === source) {
        save.run(destination, source, send.id, JSON.stringify(send));
      }
    }
  }

  /** Stop showing tracked transfers for a remote project once its host confirms Move to Trash. */
  forgetRemoteProject(destination: string, projectId: string) {
    const rows = this.db.prepare(`DELETE FROM linked_remote_video_requests
      WHERE destination=? AND json_extract(job,'$.projectId')=? RETURNING source, id`)
      .all(destination, projectId) as { source: string; id: string }[];
    for (const { source, id } of rows) this.latestRemote.delete(`${destination}/${source}/${id}`);
  }

  /** The source owns the send. Remember to stop it even if it is offline when Trash succeeds. */
  cancelProject(projectId: string) {
    const rows = this.db.prepare(`UPDATE linked_video_requests SET cancel_pending=1
      WHERE json_extract(job,'$.projectId')=? RETURNING source, id`).all(projectId) as { source: string; id: string }[];
    for (const { source, id } of rows) this.stop(source, id);
  }

  /** Reconnect can happen with no library window open to poll transfer progress. */
  retryCancellations(source: string) {
    const rows = this.db.prepare("SELECT id FROM linked_video_requests WHERE source=? AND cancel_pending=1")
      .all(source) as { id: string }[];
    for (const { id } of rows) this.stop(source, id);
  }

  private stop(source: string, id: string) {
    const key = source + "/" + id;
    if (this.cancelling.has(key)) return;
    this.cancelling.add(key);
    void this.change(source, id, this.links.ctx.shutdown)
      .catch(() => { /* Retry when the sender next reports this transfer. */ })
      .finally(() => this.cancelling.delete(key));
  }

  async list(includeRemote = true): Promise<FileSend[]> {
    const local = await this.listLocal();
    if (!includeRemote) return local;
    const remote = await this.listRemote();
    return [...local, ...remote];
  }

  private async listLocal(): Promise<FileSend[]> {
    const rows = this.db.prepare("SELECT source, id, job, cancel_pending FROM linked_video_requests").all() as
      { source: string; id: string; job: string; cancel_pending: number }[];
    if (!rows.length) return [];
    const peers = new Map(this.links.peers().map(p => [p.id, p]));
    const forget = this.db.prepare("DELETE FROM linked_video_requests WHERE source=? AND id=?");
    const lists = await Promise.all([...new Set(rows.map(r => r.source))].map(async source => {
      const pending = rows.filter(row => row.source === source);
      let current: FileSend[] | undefined;
      if (!this.links.stillLinked(source)) current = [];
      else if (peers.get(source)?.online) {
        try {
          const reply = await this.links.request(source, "/videos/sends", { signal: AbortSignal.timeout(3_000) }, { skipOfflineMark: true });
          current = (await readReply<{ sends: FileSend[] }>(reply)).sends;
        } catch { /* Offline or restarting. Keep the transfer visible until the source answers again. */ }
      }
      return pending.flatMap(row => {
        const last = this.latest.get(row.id) ?? JSON.parse(row.job) as FileSend;
        const send = current?.find(s => s.id === row.id && s.projectId === last.projectId && s.destination === this.links.id);
        if (row.cancel_pending && (send || !current)) {
          if (send) this.stop(source, row.id);
          return [];
        }
        if (send) {
          this.latest.set(row.id, send);
          return [{ ...send, source }];
        }
        if (!current) return [{ ...asWaiting(last), source }];
        this.latest.delete(row.id);
        forget.run(source, row.id);
        return [];
      });
    }));
    // A computer can be revoked while its transfer status or another computer's reply is pending.
    const visible = new Set(this.links.peers().map(peer => peer.id));
    return lists.flat().filter(send => visible.has(send.source));
  }

  private async listRemote(): Promise<FileSend[]> {
    const rows = this.db.prepare("SELECT destination, source, id, job FROM linked_remote_video_requests").all() as
      { destination: string; source: string; id: string; job: string }[];
    if (!rows.length) return [];
    const peers = new Map(this.links.peers().map(p => [p.id, p]));
    const forget = this.db.prepare("DELETE FROM linked_remote_video_requests WHERE destination=? AND source=? AND id=?");
    const lists = await Promise.all([...new Set(rows.map(r => r.destination))].map(async destination => {
      const pending = rows.filter(row => row.destination === destination);
      let current: FileSend[] | undefined;
      if (!peers.has(destination) || !this.links.sameAccount(destination)) current = [];
      else if (peers.get(destination)?.online) {
        try {
          const reply = await this.links.request(destination, "/videos/receives", { signal: AbortSignal.timeout(5_000) }, { skipOfflineMark: true });
          current = (await readReply<{ sends: FileSend[] }>(reply)).sends;
        } catch { /* Offline or restarting. Keep the transfer visible until the host answers again. */ }
      }
      return pending.flatMap(row => {
        const key = `${destination}/${row.source}/${row.id}`;
        const last = this.latestRemote.get(key) ?? JSON.parse(row.job) as FileSend;
        if (!peers.has(row.source) || !this.links.sameAccount(row.source)) {
          this.latestRemote.delete(key);
          forget.run(destination, row.source, row.id);
          return [];
        }
        const send = current?.find(s => s.id === row.id && s.projectId === last.projectId && s.destination === destination && (s.source ?? row.source) === row.source);
        if (send) {
          this.latestRemote.set(key, send);
          return [{ ...send, source: row.source, destination, remote: true }];
        }
        if (!current) return [{ ...asWaiting(last), source: row.source, destination, remote: true }];
        this.latestRemote.delete(key);
        forget.run(destination, row.source, row.id);
        return [];
      });
    }));
    const visible = new Set(this.links.peers().map(peer => peer.id));
    return lists.flat().filter(send =>
      visible.has(send.destination) && visible.has(send.source) && send.source !== this.links.id
      && this.links.sameAccount(send.destination) && this.links.sameAccount(send.source));
  }

  async change(source: string, id: string, caller: AbortSignal, paused?: boolean) {
    if (!this.db.prepare("SELECT 1 FROM linked_video_requests WHERE source=? AND id=?").get(source, id)) throw notFound("Transfer");
    const init = paused === undefined ? { method: "DELETE" } : { ...jsonRequest({ paused }), method: "PUT" };
    await this.request(source, "/videos/sends/" + id, init, caller, 10_000);
    if (paused === undefined) {
      this.latest.delete(id);
      this.db.prepare("DELETE FROM linked_video_requests WHERE source=? AND id=?").run(source, id);
    }
  }

  async changeOn(destination: string, source: string, id: string, caller: AbortSignal, paused?: boolean) {
    if (destination === this.links.id) return this.change(source, id, caller, paused);
    if (!this.db.prepare("SELECT 1 FROM linked_remote_video_requests WHERE destination=? AND source=? AND id=?").get(destination, source, id)) {
      throw notFound("Transfer");
    }
    if (!this.links.sameAccount(destination) || !this.links.sameAccount(source)) {
      throw new HttpError(403, "same_account_required", SAME_ACCOUNT_ERROR);
    }
    const init = paused === undefined ? { method: "DELETE" } : { ...jsonRequest({ paused }), method: "PUT" };
    try {
      await this.request(
        destination,
        `/videos/receives/${source}/${id}`,
        init,
        caller,
        15_000,
        name => `Update Scarlet on ${name} to control transfers from other computers.`,
      );
    } catch (error) {
      if (!(paused === undefined && error instanceof HttpError && error.status === 404)) throw error;
    }
    if (paused === undefined) {
      this.latestRemote.delete(`${destination}/${source}/${id}`);
      this.db.prepare("DELETE FROM linked_remote_video_requests WHERE destination=? AND source=? AND id=?").run(destination, source, id);
    }
  }
}
