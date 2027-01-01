import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, statfsSync } from "node:fs";
import { mkdir, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { ProjectMove } from "@scarlet/shared";
import { z } from "zod/v3";
import { engineIsAlive } from "../context.js";
import { ensureColumn } from "../db.js";
import { conflict, forbidden, HttpError, notFound } from "../errors.js";
import { readMissingStills } from "../services/mediaStills.js";
import { actorFor, logActivity } from "../services/activity.js";
import { prepareSourceProxies } from "../services/sourcePreviews.js";
import { cloneOrSteadyCopy } from "../services/steadyCopy.js";
import { hasFolderMetaTable, mirrorMovedProjectVideos } from "../services/videoFolders.js";
import { checkedProjectDir } from "../services/storage.js";
import { FileMatchQuerySchema, findLocalMatches } from "./existingMedia.js";
import { computeLocalSha256, inspectLocalFile, isValidSha256, sameTransferStamp, type LocalFileInspection } from "./fileFingerprints.js";
import { digest, hashFileOnDisk, Id, inside, receiveFile, relativeFile, streamFile } from "./files.js";
import { type DeviceLinks, jsonRequest } from "./links.js";
import { checkFiles, fileChanged, importNames, installRows, Manifest, manifestForPeer, mappedTokens, projectRevision, projectRows, snapshot, type SnapshotFile, unreadable } from "./projectSnapshot.js";
import { packRecords, readRecords, UNPACK_FAILED, unpacks } from "./packedRecords.js";
import { DeviceId, PACKED_HEADER, readBoundedJson, readReply } from "./transport.js";

type Incoming = {id:string; peer:string; project:string; target:string; state:string; names:string};
type Outgoing = {id:string; peer:string; project:string; state:string};
interface SavedOutgoingSnapshot {
  manifest: Manifest;
  files: SnapshotFile[];
  revision: string;
}
interface MoveStatusReply {
  state: string;
  hash: string;
  parts: Array<{ part: number; hash: string }>;
  partials?: Record<string, number>;
}
const transferId = z.string().uuid();
const filesLimit = 500000;
/** Every saved version travels in one list. A backup holds the same one and takes as much (projectBackup.ts). */
const MAX_MANIFEST_BYTES = 128 * 1024 * 1024;
const MAX_REUSE_BYTES = 16 * 1024 * 1024;
const MAX_SEAL_BYTES = 8 * 1024 * 1024;
const MAX_CONCURRENT_INCOMING = 4;
const REUSE_MIN_NON_MEDIA_BYTES = 256 * 1024;
const STEP_CHECK_MS = 15_000;

const ReuseFilesBody = z.object({
  files: z.array(FileMatchQuerySchema.extend({
    index: z.number().int().nonnegative().max(filesLimit),
  })).max(10_000),
});

type ReuseReply = {
  results: Array<
    | { index: number; status: "reused"; hash: string }
    | { index: number; status: "need_hash" }
    | { index: number; status: "missing" }
  >;
};

const tooMuchHistory = () => conflict("move_too_large", "This project has more edit history than a move can currently carry.");
/** The computer moving the project keeps trying after a 503. Any other refusal ends the move. */
const interrupted = () => new HttpError(503, "move_interrupted", "The move was interrupted. Try again.");
/** A request's list, given up on with `signal`. One whose sender has gone can otherwise stay open for hours. */
const listIn = ({ body }: Request, signal: AbortSignal) =>
  ({ body: body?.pipeThrough(new TransformStream<Uint8Array, Uint8Array>(), { signal }) ?? null });

function isTransientMoveError(error: unknown): boolean {
  // 507 is a full disk, which waiting for the other computer doesn't help. 410 says that it removed this one, and
  // `endUnlinked` ends the move once that is confirmed.
  if (error instanceof HttpError) return error.status >= 500 && error.status !== 507 || [408, 410, 429].includes(error.status);
  if (!(error instanceof Error)) return false;
  if (error.name === "AbortError") return false;
  const code = (error as NodeJS.ErrnoException & { cause?: { code?: string } }).code
    ?? (error as { cause?: { code?: string } }).cause?.code
    ?? "";
  // A code says what went wrong by itself. The words can hold the editor's own file and folder names ("Offline Media").
  if (code) return ["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EPIPE", "ENETUNREACH", "EHOSTUNREACH", "ECONNABORTED", "UND_ERR_SOCKET"].includes(code);
  return /offline|unreachable|isn[’']t reachable|not reachable|couldn[’']t reach|timed out|socket|network|econnreset|closed|disconnected|hang up|fetch failed/i.test(error.message);
}

export class ProjectMoves {
  private jobs = new Map<string, { state: ProjectMove; controller: AbortController }>();
  private copying = new Set<string>();
  private explicitCancel = new Set<string>();
  /** Where each move couldn't read a file the last time it tried. */
  private stuckAt = new Map<string, string>();
  /** The one request at work on each incoming move. */
  private receiving = new Map<string, { peer: string; stop: AbortController; done: Promise<void> }>();
  /** The files each incoming move brings. The list they come in can be very long, and every file asks for its own. */
  private bringing = new Map<string, Manifest["files"]>();
  private finishing = new Set<string>();
  private discarding = new Set<string>();
  constructor(private links: DeviceLinks) {
    const { db, shutdown } = links.ctx;
    db.exec(`CREATE TABLE IF NOT EXISTS linked_outgoing (id TEXT PRIMARY KEY, project TEXT NOT NULL, peer TEXT NOT NULL, state TEXT NOT NULL);
      CREATE UNIQUE INDEX IF NOT EXISTS linked_one_move ON linked_outgoing(project);
      CREATE TABLE IF NOT EXISTS linked_move_discards (id TEXT PRIMARY KEY, peer TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS linked_incoming (id TEXT PRIMARY KEY, peer TEXT NOT NULL, project TEXT NOT NULL, target TEXT NOT NULL,
        state TEXT NOT NULL, names TEXT NOT NULL, updated INTEGER NOT NULL, origin_checked INTEGER NOT NULL DEFAULT 1);
      CREATE TABLE IF NOT EXISTS linked_parts (transfer TEXT NOT NULL, part INTEGER NOT NULL, hash TEXT NOT NULL, PRIMARY KEY(transfer,part))`);
    ensureColumn(db,"linked_outgoing","worker","ALTER TABLE linked_outgoing ADD COLUMN worker INTEGER");
    ensureColumn(db,"linked_incoming","bytes","ALTER TABLE linked_incoming ADD COLUMN bytes INTEGER NOT NULL DEFAULT 0");
    // Older engines kept cleanup in the active move slot, blocking another move while that peer was offline.
    db.transaction(() => {
      db.exec(`INSERT OR IGNORE INTO linked_move_discards SELECT id,peer FROM linked_outgoing WHERE state='discard';
        DELETE FROM linked_outgoing WHERE state='discard'`);
    }, "immediate")();
    if (links.ctx.inheritedEnginePid) {
      db.prepare("UPDATE linked_outgoing SET worker=NULL WHERE worker=?").run(process.pid);
    }
    const timer = setInterval(() => { void this.recover().catch(() => {}); }, 15_000);
    timer.unref(); shutdown.addEventListener("abort", () => {
      clearInterval(timer);
      for (const job of this.jobs.values()) job.controller.abort();
      // Release copying moves so the next engine resumes them immediately from where they stopped.
      try { db.prepare("UPDATE linked_outgoing SET worker=NULL WHERE worker=? AND state='copying'").run(process.pid); } catch { /* closing */ }
    });
  }
  private get ctx() { return this.links.ctx; }
  private stage(id: string) { return join(this.ctx.paths.root, "device-transfers", transferId.parse(id)); }
  private outgoingMetaPath(id: string) { return join(this.ctx.paths.root, "device-transfers", `outgoing-${transferId.parse(id)}.json`); }
  list(): ProjectMove[] {
    return [...this.jobs.values()].map(j => ({...j.state}));
  }
  start(projectId: string, destination: string) {
    Id.parse(projectId); DeviceId.parse(destination);
    if (!this.links.enabled() || !this.links.peers().some(p => p.id === destination)) throw notFound("Linked device");
    if (this.ctx.db.prepare("SELECT 1 FROM linked_outgoing WHERE project=?").get(projectId)) throw conflict("move_busy","This project is already moving.");
    if (!this.ctx.repos.projects.header(projectId)) throw notFound("Project");
    const id = randomUUID();
    const state: ProjectMove = { id, projectId, destination, state:"copying", phase:"preparing", copied:0, total:0 };
    const controller = new AbortController();
    this.ctx.db.prepare("INSERT INTO linked_outgoing(id,project,peer,state,worker) VALUES(?,?,?,'copying',?)").run(id,projectId,destination,process.pid);
    for (const [key, old] of this.jobs) if (old.state.projectId === projectId) this.jobs.delete(key);
    this.jobs.set(id,{state,controller});
    this.links.inBackground(() => this.copy(state, controller.signal));
    return state;
  }
  cancelProject(projectId: string) {
    // A move already finishing owns the only sealed copy on the destination.
    const row = this.ctx.db.prepare("SELECT id FROM linked_outgoing WHERE project=? AND state='copying'").get(projectId) as { id: string } | undefined;
    if (row) this.cancel(row.id);
  }
  /**
   * The original came back from the Trash before the other computer confirmed the move, so it stays here. That computer
   * gives up what it holds, unless the project has already arrived there. Runs in the transaction of its caller.
   */
  callOff(projectId: string) {
    const { db } = this.ctx;
    const row = db.prepare("DELETE FROM linked_outgoing WHERE project=? AND state='finishing' RETURNING id,peer").get(projectId) as { id: string; peer: string } | undefined;
    if (!row) return;
    db.prepare("INSERT OR IGNORE INTO linked_move_discards VALUES (?,?)").run(row.id, row.peer);
    db.afterCommit(() => {
      const job = this.jobs.get(row.id);
      if (job) job.state.state = "cancelled";
      void this.discardRemote(row.id, row.peer);
    });
  }
  /** The move can't be finished: the original comes back from the Trash, and the other computer is to give up what it holds. */
  private bringBack(job: ProjectMove, error: string): boolean {
    const { db, bus } = this.ctx;
    // Keep the journal if a legacy purge already removed the rows, so its leftover folder stays protected.
    const restored = db.transaction(() => {
      if (!db.prepare("SELECT 1 FROM projects WHERE id=?").get(job.projectId)) return false;
      if (!db.prepare("DELETE FROM linked_outgoing WHERE id=? AND state='finishing'").run(job.id).changes) return false;
      db.prepare("UPDATE projects SET deleted_at=NULL WHERE id=?").run(job.projectId);
      db.prepare("INSERT OR IGNORE INTO linked_move_discards VALUES (?,?)").run(job.id, job.destination);
      return true;
    }, "immediate")();
    if (!restored) return false;
    job.state = "failed";
    job.error = error;
    bus.publish({ type: "devices.updated" });
    return true;
  }
  /**
   * A computer that is no longer linked never answers, so moves to it end here with the original in the library. One it had
   * taken in without being able to say so is on both computers then. What it holds of the others waits for a new link.
   */
  endUnlinked() {
    const rows = this.ctx.db.prepare("SELECT id,project,peer,state FROM linked_outgoing WHERE state IN ('copying','finishing')").all() as Outgoing[];
    for (const row of rows) {
      if (this.links.stillLinked(row.peer)) continue;
      const error = `The other computer is no longer linked, so the project stays on ${this.links.name}.`;
      if (row.state === "finishing") { this.bringBack(this.finishingJob(row), error); continue; }
      this.cancel(row.id);
      const job = this.jobs.get(row.id)?.state;
      if (job) { job.state = "failed"; job.error = error; }
    }
  }
  /** A computer that signs out and in again gets another ID. Its moves are still its own. Runs in the transaction of its caller. */
  renamed(before: string, id: string) {
    const { db } = this.ctx;
    for (const table of ["linked_outgoing", "linked_move_discards", "linked_incoming"]) db.prepare(`UPDATE ${table} SET peer=? WHERE peer=?`).run(id, before);
    db.afterCommit(() => { for (const { state } of this.jobs.values()) if (state.destination === before) state.destination = id; });
  }
  /** This engine may have taken the move up from the one before. */
  private finishingJob({ id, project, peer }: Outgoing): ProjectMove {
    const job: ProjectMove = this.jobs.get(id)?.state ?? { id, projectId: project, destination: peer, state: "finishing", copied: 0, total: 0 };
    if (!this.jobs.has(id)) this.jobs.set(id, { state: job, controller: new AbortController() });
    return job;
  }
  cancel(id: string, onlyDestination?: string) {
    const job = this.jobs.get(id);
    const row = this.ctx.db.prepare("SELECT peer FROM linked_outgoing WHERE id=? AND state='copying'").get(id) as { peer: string } | undefined;
    const peer = row?.peer ?? job?.state.destination;
    if (onlyDestination && peer && peer !== onlyDestination) throw forbidden("That move belongs to another computer.");
    if (row && this.queueDiscard(id)) {
      if (job) {
        job.state.state = "cancelled";
        if (this.copying.has(id)) this.explicitCancel.add(id);
        job.controller.abort();
      }
      if (!this.copying.has(id)) void this.discardRemote(id, row.peer);
    }
    return {ok:true};
  }
  /** Release the project immediately. A remote cleanup is owed by transfer id, independent of the next move. */
  private queueDiscard(id: string): boolean {
    const db = this.ctx.db;
    return db.transaction(() => {
      db.prepare(`INSERT OR IGNORE INTO linked_move_discards
        SELECT id,peer FROM linked_outgoing WHERE id=? AND state IN ('copying','discard')`).run(id);
      return Boolean(db.prepare("DELETE FROM linked_outgoing WHERE id=? AND state IN ('copying','discard')").run(id).changes);
    }, "immediate")();
  }
  private async reuseExisting(
    job: ProjectMove,
    files: readonly SnapshotFile[],
    call: <T>(action: string, init?: RequestInit) => Promise<T>,
    signal: AbortSignal,
    skipIndices?: ReadonlySet<number>,
    partials?: Record<string, number>,
  ): Promise<Map<number, string>> {
    const reused = new Map<number, string>();
    const candidates: Array<{ index: number; file: SnapshotFile; fp: LocalFileInspection }> = [];
    for (const [index, file] of files.entries()) {
      if (skipIndices?.has(index)) continue;
      if (file.size <= 0 || (!file.isMedia && file.size < REUSE_MIN_NON_MEDIA_BYTES)) continue;
      signal.throwIfAborted();
      const fp = await inspectLocalFile(this.ctx, file.file, { knownSha256: file.knownHash, signal })
        .catch(error => { throw unreadable(file, error); });
      if (fp.size !== file.size || Math.abs(fp.mtimeMs - file.stamp) > 1) throw fileChanged(file);
      candidates.push({ index, file, fp });
    }
    if (!candidates.length) return reused;

    job.phase = "checking";
    const byIndex = new Map(candidates.map(c => [c.index, c]));
    // Google Drive allows longer names, and the other computer refuses the whole search for one.
    const nameOf = ({ mediaName }: SnapshotFile) => mediaName && mediaName.length <= 255 && { name: mediaName };
    const askReuse = async (entries: Array<{ index: number; size: number; quickHash: string; sha256?: string; name?: string }>) => {
      try {
        return await call<ReuseReply>("reuse", jsonRequest({ files: entries }));
      } catch (error) {
        // The search only saves copying, so a computer that refuses it gets every file. Older Scarlet peers don't implement
        // `/move/:id/reuse` and reply 409 move_state (or 404/403).
        if (error instanceof HttpError && !isTransientMoveError(error)) return undefined;
        throw error;
      }
    };

    const applyResults = (reply: ReuseReply) => {
      const needHash: number[] = [];
      for (const item of reply.results) {
        const entry = byIndex.get(item.index);
        if (!entry) continue;
        if (item.status === "reused" && !reused.has(item.index)) {
          reused.set(item.index, item.hash);
          const alreadyCounted = Math.min(entry.file.size, Math.max(0, partials?.[String(item.index)] ?? 0));
          job.copied += Math.max(0, entry.file.size - alreadyCounted);
          job.reusedFiles = (job.reusedFiles ?? 0) + 1;
          job.reusedBytes = (job.reusedBytes ?? 0) + entry.file.size;
        } else if (item.status === "need_hash") {
          needHash.push(item.index);
        }
      }
      return needHash;
    };

    const first = await askReuse(candidates.map(c => ({
      index: c.index,
      size: c.fp.size,
      quickHash: c.fp.quickHash,
      ...(c.fp.sha256 && { sha256: c.fp.sha256 }),
      ...nameOf(c.file),
    })));
    if (!first) return reused;

    const needHash = applyResults(first);
    if (needHash.length > 0) {
      const secondPayload: Array<{ index: number; size: number; quickHash: string; sha256: string; name?: string }> = [];
      for (const index of needHash) {
        signal.throwIfAborted();
        const entry = byIndex.get(index)!;
        const sha256 = await computeLocalSha256(this.ctx, entry.file.file, entry.fp, { signal })
          .catch(error => { throw unreadable(entry.file, error); });
        secondPayload.push({
          index,
          size: entry.fp.size,
          quickHash: entry.fp.quickHash,
          sha256,
          ...nameOf(entry.file),
        });
      }
      const second = await askReuse(secondPayload);
      if (second) applyResults(second);
    }

    if (reused.size > 0) {
      this.ctx.log(`[devices] move: reused ${reused.size} ${reused.size === 1 ? "file" : "files"} (${job.reusedBytes ?? 0} bytes) already on destination`);
    }
    return reused;
  }

  private loadOutgoingSnapshot(id: string): SavedOutgoingSnapshot | null {
    const file = this.outgoingMetaPath(id);
    if (!existsSync(file)) return null;
    try {
      return JSON.parse(readFileSync(file, "utf8")) as SavedOutgoingSnapshot;
    } catch {
      return null;
    }
  }
  private async saveOutgoingSnapshot(id: string, snap: SavedOutgoingSnapshot) {
    const dir = join(this.ctx.paths.root, "device-transfers");
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeFile(this.outgoingMetaPath(id), JSON.stringify(snap), { mode: 0o600 });
  }
  /**
   * One step of a move, asked of the computer it goes to. If its Scarlet crashes and is running again at once, nothing
   * closes the connection the answer was to come on, so this checks that it is still at work on the move.
   */
  private async ask(id: string, peer: string, action: string, init: RequestInit, signal: AbortSignal): Promise<Response> {
    const lost = new AbortController();
    let idle = 0;
    const check = setInterval(() => void this.atWork(id, peer).then(working => {
      idle = working ? 0 : idle + 1;
      // The first time, its answer may be on the way. The second counts as a timeout, which drops its old connections too.
      if (idle === 2) lost.abort(new DOMException("The other computer isn’t working on this step.", "TimeoutError"));
    }), STEP_CHECK_MS);
    try { return await this.links.request(peer, "/move/" + id + "/" + action, { ...init, signal: AbortSignal.any([signal, lost.signal]) }); }
    finally { clearInterval(check); }
  }
  private async atWork(id: string, peer: string): Promise<boolean> {
    try {
      const res = await this.links.request(peer, "/move/" + id + "/working", { signal: AbortSignal.timeout(4000) }, { skipOfflineMark: true });
      return (await readReply<{ working: boolean }>(res)).working;
    } catch (error) {
      // An older Scarlet doesn't know the question. It says that it is busy, or that there is no such transfer or step.
      return !(error instanceof HttpError && [404, 409].includes(error.status)) || error.code === "move_busy";
    }
  }
  private async copy(job: ProjectMove, signal: AbortSignal) {
    if (this.copying.has(job.id)) return;
    this.copying.add(job.id);
    const { id, projectId } = job;
    const call = async <T>(action:string, init:RequestInit = {method:"POST"}, until = signal) =>
      readReply<T>(await this.ask(id, job.destination, action, init, until));
    // An interrupted move skips the files that arrived and carries on from what came of the next one.
    let theyUnpack: unknown;
    const askStatus = async (): Promise<MoveStatusReply | null> => {
      const res = await this.ask(id, job.destination, "status", { method: "GET" }, signal);
      if (res.ok) return await res.json() as MoveStatusReply;
      if (res.status !== 404) {
        await res.body?.cancel();
        throw new HttpError(res.status, "move_status", `Destination returned ${res.status}`);
      }
      // An older Scarlet doesn't say what it unpacks, and gets plain text.
      const { details } = await readReply(res).catch((error: unknown) => error) as { details?: { unpacks?: unknown } };
      theyUnpack = details?.unpacks;
      return null;
    };
    try {
      job.phase = "preparing";
      // While the other computer is away this runs every 15 s. Ask before reading a long edit history again.
      const resuming = existsSync(this.outgoingMetaPath(id));
      let status = resuming ? await askStatus() : null;
      let snap = this.loadOutgoingSnapshot(id);
      if (!snap) {
        // A small computer may not have the memory to read a history that is far too long.
        const { bytes } = this.ctx.db.prepare("SELECT SUM(OCTET_LENGTH(json)) bytes FROM timeline_versions WHERE project_id=?").get(projectId) as { bytes: number | null };
        if (bytes && bytes > MAX_MANIFEST_BYTES) throw tooMuchHistory();
        snap = await snapshot(this.ctx, projectId);
        await this.saveOutgoingSnapshot(id, snap);
      }
      const { manifest, files, revision } = snap;
      job.total = files.reduce((sum, f) => sum + f.size, 0);
      const serialized = manifestForPeer(manifest);
      if (Buffer.byteLength(serialized) > MAX_MANIFEST_BYTES) throw tooMuchHistory();
      const expectedHash = digest(serialized);
      if (!resuming) status = await askStatus();

      if (status?.state === "done") {
        this.ctx.db.prepare("DELETE FROM linked_outgoing WHERE id=?").run(id);
        await rm(this.outgoingMetaPath(id), { force: true }).catch(() => {});
        job.copied = job.total;
        job.state = "done";
        return;
      }

      if (!status) {
        const begin = (init?: RequestInit) => call<{ hash: string }>("begin", init ?? { method: "POST", body: serialized });
        const packed = await packRecords(serialized, expectedHash, theyUnpack);
        const accepted = await begin(packed).catch(error => {
          if (packed && error instanceof HttpError && error.code === UNPACK_FAILED) return begin();
          throw error;
        }).catch(error => {
          // Older Scarlet peers stop at half as much.
          if (error instanceof HttpError && error.status === 413)
            throw conflict("move_too_large", "This project has more edit history than Scarlet on the other computer can take. Update Scarlet there and try again.");
          throw error;
        });
        if (accepted.hash !== expectedHash) throw new Error("The project records could not be verified.");
      } else if (status.hash && status.hash !== expectedHash) {
        // A transfer begun on an earlier build can finish against the original records already there.
        if (status.hash !== digest(JSON.stringify(manifest))) throw new Error("The project records could not be verified.");
      }

      if (status?.state !== "sealed") {
        const doneParts = new Map((status?.parts ?? []).map(p => [p.part, p.hash]));
        const partials = status?.partials ?? {};
        let copiedSoFar = 0;
        for (const [index, f] of files.entries()) {
          if (doneParts.has(index)) copiedSoFar += f.size;
          else copiedSoFar += Math.min(f.size, Math.max(0, partials[String(index)] ?? 0));
        }
        job.copied = copiedSoFar;

        const reused = await this.reuseExisting(job, files, call, signal, new Set(doneParts.keys()), partials);
        job.phase = "copying";
        const sums: string[] = [];
        for (const [index, f] of files.entries()) {
          signal.throwIfAborted();
          const already = doneParts.get(index) ?? reused.get(index);
          if (already) {
            sums.push(already);
            continue;
          }
          const rawOffset = Math.max(0, partials[String(index)] ?? 0);
          const offset = rawOffset < f.size ? rawOffset : 0;
          const remaining = f.size - offset;
          // If the file can't be read here, end the request before it takes that for a lost connection.
          const unread = new AbortController();
          const { body, hash } = streamFile(f, n => { job.copied += n; }, offset, error => unread.abort(error));
          try {
            const stored = await call<{ hash: string }>("file/" + index, {
              method: "PUT",
              body,
              headers: {
                "content-length": String(remaining),
                ...(offset > 0 ? { "x-scarlet-offset": String(offset) } : {}),
              },
            }, AbortSignal.any([signal, unread.signal]));
            const sum = hash ? hash.digest("hex") : await hashFileOnDisk(f.file, signal).catch(error => { throw unreadable(f, error); });
            if (stored.hash !== sum) throw new Error("A transferred file did not match its original.");
            sums.push(sum);
          } catch (error) {
            if (!unread.signal.aborted) throw error;
            const why: unknown = await checkFiles([f]).then(() => unreadable(f, unread.signal.reason), reason => reason);
            // A drive can drop out for a moment, and most of a long move may have arrived. Unless the file has changed, only
            // the same place failing again ends the move.
            const place = `${index}:${offset}`;
            if (!(why instanceof HttpError) || this.stuckAt.get(id) === place) throw why;
            this.stuckAt.set(id, place);
            throw interrupted();
          } finally { if (!body.locked) await body.cancel().catch(() => {}); }
        }
        await call("seal", jsonRequest(sums));
      } else {
        job.copied = job.total;
      }

      // The project goes to the Trash here next, which stops a backup of it. One that began meanwhile finishes first.
      const backingUp = () => this.ctx.projectWorkPending(projectId, ["backup"]);
      do {
        while (backingUp()) await delay(1000, undefined, { signal });
        await checkFiles(files);
      } while (backingUp());
      signal.throwIfAborted();
      this.ctx.db.transaction(() => {
        // A move an earlier version began kept the digest of every record, with each transcript the recordings have had.
        if (projectRevision(projectRows(this.ctx, projectId)) !== revision
            && digest(JSON.stringify(projectRows(this.ctx, projectId, "move", true))) !== revision) throw new Error("The project changed during the move. Try again.");
        // A different engine can cancel a resumed copy before it enters this transaction.
        if (!this.ctx.db.prepare("UPDATE linked_outgoing SET state='finishing' WHERE id=? AND state='copying'").run(id).changes)
          throw new Error("The move was cancelled.");
        this.ctx.repos.projects.softDelete(projectId);
        // The windows that have it open let it go, as they do when it goes to Trash.
        for (const about of [projectId, null]) logActivity(this.ctx, { projectId: about, actor: actorFor(null), type: "project.deleted",
          summary: "Scarlet moved the project to another computer", data: { projectId } });
      }, "immediate")();
      job.state = "finishing";
      job.phase = "finishing";
      this.ctx.stopMedia(projectId, true);
      await rm(this.outgoingMetaPath(id), { force: true }).catch(() => {});
      // Unless the editor has restored it by now.
      if (job.state === "finishing") await this.finish(job).catch(() => { /* Reconnect completes it. */ });
    } catch (error) {
      if (job.state === "finishing") return; // Durable handoff. Reconnect completes it.
      const cancelled = this.explicitCancel.has(id);
      if (this.ctx.shutdown.aborted && !cancelled) {
        // Leave state='copying' and outgoing snapshot on disk so next startup resumes seamlessly.
        this.ctx.db.prepare("UPDATE linked_outgoing SET worker=NULL WHERE id=? AND state='copying'").run(id);
        return;
      }
      if (!cancelled && !signal.aborted && isTransientMoveError(error)) {
        // Peer disconnected or temporarily unreachable: keep state='copying' so reconnect resumes from where it stopped.
        this.ctx.db.prepare("UPDATE linked_outgoing SET worker=NULL WHERE id=? AND state='copying'").run(id);
        return;
      }
      this.explicitCancel.delete(id);
      // One that ended because its computer is no longer linked has said so.
      if (job.state !== "failed") job.state = cancelled || signal.aborted ? "cancelled" : "failed";
      if (!cancelled && !signal.aborted) job.error = error instanceof Error ? error.message : "The project could not be moved.";
      if (cancelled || this.queueDiscard(id)) await this.discardRemote(id, job.destination);
    } finally {
      this.copying.delete(job.id);
      if (job.state !== "copying") this.stuckAt.delete(id);
    }
  }
  private async discardRemote(id:string, peer:string) {
    if (this.discarding.has(id)) return;
    this.discarding.add(id);
    try {
      await rm(this.outgoingMetaPath(id), { force: true });
      const res = await this.links.request(peer,"/move/" + id + "/discard",{method:"POST",signal:AbortSignal.timeout(4000)});
      if (res.ok || res.status === 404) this.ctx.db.prepare("DELETE FROM linked_move_discards WHERE id=?").run(id);
      await res.body?.cancel();
    } catch { /* Retry after reconnection. */ }
    finally { this.discarding.delete(id); }
  }
  private async finish(job: ProjectMove) {
    if (this.finishing.has(job.id)) return;
    this.finishing.add(job.id);
    try {
      const response = await this.links.request(job.destination, "/move/" + job.id + "/commit",{method:"POST",signal:AbortSignal.timeout(60000)});
      if (response.status === 404) {
        // An older receiver may have expired the sealed transfer. While it is linked, only its reply is definitive.
        await response.body?.cancel();
        if (this.bringBack(job, `The other computer lost the transfer, so the project stays on ${this.links.name}. Try moving it again.`)) {
          await this.discardRemote(job.id, job.destination);
        }
        return;
      }
      const receipt = await readReply<{ projectId: string }>(response);
      Id.parse(receipt.projectId);
      this.ctx.db.prepare("DELETE FROM linked_outgoing WHERE id=? AND state='finishing'").run(job.id);
      await rm(this.outgoingMetaPath(job.id), { force: true }).catch(() => {});
      // Unless it was called off while this was asked.
      if (job.state === "finishing") job.state = "done";
    } finally { this.finishing.delete(job.id); }
  }
  async recover() {
    if (this.ctx.shutdown.aborted) return;
    this.endUnlinked();
    if (!this.links.enabled()) return;
    for (const { id } of this.ctx.db.prepare("SELECT id FROM linked_outgoing ORDER BY rowid").all() as { id: string }[]) {
      // The one before can take a minute to answer. By now this one may be over, or its computer have another ID.
      const r = this.ctx.db.prepare("SELECT * FROM linked_outgoing WHERE id=?").get(id) as (Outgoing & {worker:number|null}) | undefined;
      if (!r) continue;
      if (r.state === "finishing") {
        // An older Scarlet restored the original and left the move going.
        if (this.ctx.repos.projects.header(r.project)) {
          this.ctx.db.transaction(() => this.callOff(r.project), "immediate")();
          continue;
        }
        await this.finish(this.finishingJob(r)).catch(() => {});
      } else if (r.state === "discard") {
        this.queueDiscard(r.id);
      } else if (r.state === "copying") {
        if (this.copying.has(r.id)) continue;
        // One this engine holds but isn't copying ended while a full disk refused to save that.
        if (r.worker && r.worker !== process.pid && engineIsAlive(this.ctx, r.worker)) continue;
        if (!this.ctx.repos.projects.header(r.project)) {
          this.queueDiscard(r.id);
          continue;
        }
        const claimed = this.ctx.db.prepare("UPDATE linked_outgoing SET worker=? WHERE id=? AND state='copying' AND worker IS ?")
          .run(process.pid, r.id, r.worker);
        if (!claimed.changes) continue;
        const existing = this.jobs.get(r.id);
        const state: ProjectMove = existing?.state ?? { id: r.id, projectId: r.project, destination: r.peer, state: "copying", phase: "preparing", copied: 0, total: 0 };
        state.state = "copying";
        state.phase = "preparing";
        state.error = undefined;
        const controller = new AbortController();
        this.jobs.set(r.id, { state, controller });
        this.links.inBackground(() => this.copy(state, controller.signal));
      }
    }
    for (const {id, peer} of this.ctx.db.prepare("SELECT * FROM linked_move_discards").all() as {id:string;peer:string}[]) {
      if (!this.copying.has(id)) void this.discardRemote(id, peer);
    }
    // Once sealed the sender can already have trashed its original. Only commit or discard can release the stage.
    const cutoff = Date.now() - 86400000;
    const stale = this.ctx.db.prepare("SELECT id,peer FROM linked_incoming WHERE state='copying' AND updated<?").all(cutoff) as {id:string;peer:string}[];
    for (const {id, peer} of stale) {
      // A later item may have resumed or sealed while we removed the previous one.
      if (this.receiving.has(id) || !this.ctx.db.prepare("SELECT 1 FROM linked_incoming WHERE id=? AND state='copying' AND updated<?").get(id, cutoff)) continue;
      await this.alone(id, peer, this.ctx.shutdown, () => this.drop(id));
    }
  }
  private async drop(id:string) {
    this.bringing.delete(id);
    await rm(this.stage(id),{recursive:true,force:true});
    this.ctx.db.prepare("DELETE FROM linked_parts WHERE transfer=?").run(id);
    this.ctx.db.prepare("DELETE FROM linked_incoming WHERE id=?").run(id);
  }
  private async estimateCloneableBytes(m: Manifest): Promise<number> {
    if (process.platform !== "darwin" && process.platform !== "linux") return 0;
    const rootInfo = await stat(this.ctx.paths.root).catch(() => null);
    if (!rootInfo) return 0;
    const sizeByName = new Map(m.files.map(f => [f.name, f.size]));
    const wantedByHash = new Map<string, number>();
    for (const row of m.rows.media ?? []) {
      let asset: { id?: string; path?: string; storage?: string; hash?: unknown };
      try { asset = JSON.parse(String(row.json)); } catch { continue; }
      if (!isValidSha256(asset.hash)) continue;
      const manifestName = asset.storage === "linked" && typeof asset.path === "string" && m.external[asset.path]
        ? "media/" + m.external[asset.path]
        : typeof asset.path === "string" ? "media/" + asset.path : undefined;
      const fileSize = manifestName ? sizeByName.get(manifestName) : undefined;
      if (!fileSize) continue;
      wantedByHash.set(asset.hash, (wantedByHash.get(asset.hash) ?? 0) + fileSize);
    }
    if (!wantedByHash.size) return 0;

    let cloneable = 0;
    const hasFingerprints = Boolean(this.ctx.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'file_fingerprints'").get());
    const hasFolderMeta = hasFolderMetaTable(this.ctx);
    for (const [hash, bytes] of wantedByHash) {
      let path: string | undefined;
      if (hasFingerprints) {
        const row = this.ctx.db.prepare("SELECT path FROM file_fingerprints WHERE sha256 = ? LIMIT 1").get(hash) as { path: string } | undefined;
        path = row?.path;
      }
      if (!path && hasFolderMeta) {
        const row = this.ctx.db.prepare("SELECT path FROM folder_video_meta WHERE hash = ? LIMIT 1").get(hash) as { path: string } | undefined;
        path = row?.path;
      }
      if (!path) {
        const row = this.ctx.db.prepare(
          "SELECT project_id, json FROM media WHERE status <> 'failed' AND json_extract(json, '$.hash') = ? LIMIT 1",
        ).get(hash) as { project_id: string; json: string } | undefined;
        if (row) {
          try {
            const parsed = JSON.parse(row.json) as { storage?: string; path?: string };
            if (parsed.path) path = parsed.storage === "linked" ? parsed.path : join(this.ctx.paths.media(row.project_id), parsed.path);
          } catch { /* ignore */ }
        }
      }
      if (!path) continue;
      const info = await stat(path).catch(() => null);
      if (info?.isFile() && info.dev === rootInfo.dev) cloneable += bytes;
    }
    return cloneable;
  }

  /**
   * One request at a time works on an incoming move. The computer it comes from asks one thing at a time, so when it asks
   * again it has given up on what it asked before, even if nothing closed that connection (its Scarlet stopped, or the
   * network went). That request stops where it waits for bytes or reads footage, and what has arrived is kept. A step being
   * recorded runs to its end, so asking again finds it done.
   */
  private async alone<T>(id: string, peer: string, asking: AbortSignal, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const { shutdown } = this.ctx;
    const waiting = AbortSignal.any([shutdown, asking]);
    for (let current = this.receiving.get(id); current; current = this.receiving.get(id)) {
      if (current.peer !== peer) throw conflict("move_busy","The transfer is still writing.");
      const { stop, done } = current;
      stop.abort();
      await new Promise<void>((resolve, reject) => {
        const gone = () => reject(interrupted());
        if (waiting.aborted) return gone();
        waiting.addEventListener("abort", gone, { once: true });
        void done.then(() => { waiting.removeEventListener("abort", gone); resolve(); });
      });
    }
    const stop = new AbortController();
    const signal = AbortSignal.any([shutdown, asking, stop.signal]);
    let release!: () => void;
    this.receiving.set(id, { peer, stop, done: new Promise<void>(resolve => { release = resolve; }) });
    try { return await work(signal); }
    catch (error) { throw signal.aborted ? interrupted() : error; }
    finally { this.receiving.delete(id); release(); }
  }

  async receive(peer:string,path:string,req:Request): Promise<Response> {
    const [, , raw, action, index] = path.split("/");
    const id = transferId.parse(raw);
    // Asked while a step runs. One that was asked for before this Scarlet started will never be answered.
    if (action === "working" && req.method === "GET") return Response.json({ working: this.receiving.get(id)?.peer === peer });
    return this.alone(id, peer, req.signal, async signal => {
      const db = this.ctx.db;
      // Called off by its ID alone, which only the two computers know: signed in again, the one it came from can be another
      // computer to this one.
      const record = db.prepare("SELECT * FROM linked_incoming WHERE id=? AND (peer=? OR ?)").get(id,peer,Number(action === "discard")) as Incoming | undefined;
      if (action === "status" && req.method === "GET") {
        // It begins next.
        if (!record) throw new HttpError(404, "not_found", "Transfer not found", { unpacks: unpacks() });
        const dir = this.stage(id);
        let hash = "";
        const partials: Record<string, number> = {};
        if (record.state !== "done" && existsSync(join(dir, "manifest.json"))) {
          const text = readFileSync(join(dir, "manifest.json"), "utf8");
          hash = digest(text);
          if (record.state === "copying") {
            const m = JSON.parse(text) as Manifest;
            const names = JSON.parse(record.names) as Record<string, string>;
            const doneSet = new Set((db.prepare("SELECT part FROM linked_parts WHERE transfer=?").all(id) as { part: number }[]).map(p => p.part));
            for (const [i, f] of m.files.entries()) {
              if (doneSet.has(i)) continue;
              try {
                const partPath = `${inside(join(dir, "files"), mappedTokens(f.name, names))}.part`;
                const st = statSync(partPath, { throwIfNoEntry: false });
                if (st?.isFile() && st.size > 0 && st.size < f.size) partials[String(i)] = st.size;
              } catch { /* ignore unreadable */ }
            }
          }
        }
        const parts = db.prepare("SELECT part, hash FROM linked_parts WHERE transfer=? ORDER BY part").all(id) as { part: number; hash: string }[];
        return Response.json({ state: record.state, hash, parts, partials } satisfies MoveStatusReply);
      }
      if (action === "begin" && req.method === "POST") {
        const text = await readRecords(listIn(req, signal), req.headers.get(PACKED_HEADER), MAX_MANIFEST_BYTES);
        if (record) {
          if (record.state === "copying") {
            const existingText = readFileSync(join(this.stage(id), "manifest.json"), "utf8");
            if (digest(existingText) === digest(text)) {
              db.prepare("UPDATE linked_incoming SET updated=? WHERE id=?").run(Date.now(), id);
              return Response.json({ hash: digest(existingText) });
            }
          }
          throw conflict("move_state", "This step of the move is already complete or unavailable.");
        }
        const m = Manifest.parse(JSON.parse(text));
        // The other computer moves a project once at a time and still has all of it. So it has given up on what an earlier
        // move left here, even if it couldn't say so yet.
        for (const { id: earlier } of db.prepare("SELECT id FROM linked_incoming WHERE project=? AND peer=? AND state<>'done'").all(m.project, peer) as { id: string }[]) {
          await this.alone(earlier, peer, signal, async () => {
            signal.throwIfAborted();
            // Unless the project arrived with it while this waited.
            if (db.prepare("SELECT 1 FROM linked_incoming WHERE id=? AND state<>'done'").get(earlier)) await this.drop(earlier);
          });
        }
        // Sealed files already count against available disk space and no longer need an active copy slot.
        const active = db.prepare("SELECT COUNT(*) n, COALESCE(SUM(bytes), 0) reserved FROM linked_incoming WHERE state='copying'").get() as { n: number; reserved: number };
        if (active.n >= MAX_CONCURRENT_INCOMING) throw conflict("move_busy", "Too many project transfers are already in progress.");
        if (m.files.length > filesLimit || new Set(m.files.map(f => relativeFile(f.name))).size !== m.files.length) throw new Error("Invalid list of project files.");
        const rawNeededBytes = m.files.reduce((sum,f)=>sum+f.size,Buffer.byteLength(text)*3);
        const space = statfsSync(this.ctx.paths.root);
        let neededBytes = rawNeededBytes;
        if (neededBytes + active.reserved + 32*1024*1024 > space.bavail*space.bsize) {
          const cloneable = await this.estimateCloneableBytes(m);
          neededBytes = Math.max(0, rawNeededBytes - cloneable);
        }
        if (neededBytes + active.reserved + 32*1024*1024 > space.bavail*space.bsize)
          throw conflict("disk_space","There is not enough space on the destination device.");
        const names = importNames(this.ctx,m);
        const target = names[m.project] ?? m.project;
        if (db.prepare("SELECT 1 FROM linked_incoming WHERE target=? AND state<>'done'").get(target) || existsSync(checkedProjectDir(this.ctx,target)))
          throw conflict("move_exists","A copy or transfer of this project already exists.");
        const dir = this.stage(id);
        await mkdir(join(dir,"files"),{recursive:true,mode:0o700});
        try {
          // Nothing is recorded under this id, so a list already here is from a start this computer stopped in.
          await writeFile(join(dir,"manifest.json"),text,{mode:0o600,flush:true});
          db.prepare("INSERT INTO linked_incoming(id,peer,project,target,state,names,updated,bytes) VALUES(?,?,?,?,'copying',?,?,?)")
            .run(id,peer,m.project,target,JSON.stringify(names),Date.now(),neededBytes);
        } catch(e) { await rm(dir,{recursive:true,force:true}); throw e; }
        this.bringing.set(id, m.files);
        return Response.json({hash:digest(text)});
      }
      if (!record) throw notFound("Transfer");
      if (action === "commit" && req.method === "POST" && record.state === "done") return Response.json({projectId:record.target});
      if (action === "discard" && req.method === "POST") {
        if (record.state !== "done") await this.drop(id);
        return Response.json({ok:true});
      }
      const dir = this.stage(id);
      if (action === "commit" && record.state === "sealed" && !existsSync(join(dir, "manifest.json"))) throw notFound("Transfer");
      const list = () => JSON.parse(readFileSync(join(dir,"manifest.json"),"utf8")) as Manifest;
      const bringing = () => {
        const files = this.bringing.get(id) ?? list().files;
        this.bringing.set(id, files);
        return files;
      };
      const names = JSON.parse(record.names) as Record<string,string>;
      if (action === "reuse" && req.method === "POST" && record.state === "copying") {
        const files = bringing();
        const body = ReuseFilesBody.parse(await readBoundedJson(listIn(req, signal), MAX_REUSE_BYTES));
        const results: ReuseReply["results"] = [];
        const pending: Array<{ item: z.infer<typeof ReuseFilesBody>["files"][number]; spec: Manifest["files"][number] }> = [];
        const seenIndices = new Set<number>();
        const existingPart = db.prepare("SELECT hash FROM linked_parts WHERE transfer=? AND part=?");
        for (const item of body.files) {
          if (seenIndices.has(item.index)) continue;
          seenIndices.add(item.index);
          const spec = files[item.index];
          if (!spec || spec.size !== item.size) {
            results.push({ index: item.index, status: "missing" });
            continue;
          }
          const already = existingPart.get(id, item.index) as { hash: string } | undefined;
          if (already) {
            results.push({ index: item.index, status: "reused", hash: already.hash });
            continue;
          }
          pending.push({ item, spec });
        }
        if (pending.length > 0) {
          const matches = await findLocalMatches(
            this.ctx,
            pending.map(p => ({ size: p.item.size, quickHash: p.item.quickHash, sha256: p.item.sha256, name: p.item.name })),
            signal,
          );
          const stageRoot = join(dir, "files");
          for (let i = 0; i < pending.length; i++) {
            signal.throwIfAborted();
            const { item, spec } = pending[i]!;
            const match = matches[i]!;
            if (match.status !== "matched") {
              results.push({ index: item.index, status: match.status });
              continue;
            }
            const target = inside(stageRoot, mappedTokens(spec.name, names));
            try {
              await mkdir(dirname(target), { recursive: true, mode: 0o700 });
              await cloneOrSteadyCopy(match.path, target, signal);
              const [stagedInfo, srcInfo] = await Promise.all([stat(target), stat(match.path)]);
              if (stagedInfo.size !== spec.size || !sameTransferStamp(srcInfo, match)) {
                await rm(target, { force: true }).catch(() => {});
                results.push({ index: item.index, status: "missing" });
                continue;
              }
              db.prepare("INSERT INTO linked_parts VALUES(?,?,?)").run(id, item.index, match.sha256);
              db.prepare("UPDATE linked_incoming SET updated=?, bytes=MAX(0, bytes - ?) WHERE id=?").run(Date.now(), spec.size, id);
              results.push({ index: item.index, status: "reused", hash: match.sha256 });
            } catch (error) {
              await rm(target, { force: true }).catch(() => {});
              if (signal.aborted) throw error;
              results.push({ index: item.index, status: "missing" });
            }
          }
        }
        return Response.json({ results } satisfies ReuseReply);
      }
      if (action === "file" && req.method === "PUT" && record.state === "copying" && /^\d+$/.test(index ?? "")) {
        const n = Number(index), f = bringing()[n];
        if (!f) throw notFound("File");
        const rawOffset = Number(req.headers.get("x-scarlet-offset") ?? "0");
        const offset = Number.isSafeInteger(rawOffset) && rawOffset >= 0 ? rawOffset : 0;
        const space = statfsSync(this.ctx.paths.root);
        if (Math.max(0, f.size - offset) + 32*1024*1024 > space.bavail*space.bsize)
          throw conflict("disk_space","There is not enough space on the destination device.");
        const hash = await receiveFile(join(dir,"files"),{...f,name:mappedTokens(f.name,names)},req.body,signal,offset);
        db.prepare("INSERT OR REPLACE INTO linked_parts VALUES(?,?,?)").run(id,n,hash);
        db.prepare("UPDATE linked_incoming SET updated=? WHERE id=?").run(Date.now(),id);
        return Response.json({hash});
      }
      const m = list();
      if (action === "seal" && req.method === "POST" && (record.state === "copying" || record.state === "sealed")) {
        const hashes = z.array(z.string().regex(/^[a-f\d]{64}$/)).max(filesLimit).parse(await readBoundedJson(listIn(req, signal), MAX_SEAL_BYTES));
        const parts = db.prepare("SELECT hash FROM linked_parts WHERE transfer=? ORDER BY part").all(id) as {hash:string}[];
        if (hashes.length !== m.files.length || parts.length !== hashes.length || parts.some((p,i)=>p.hash !== hashes[i])) throw new Error("Some project files did not arrive.");
        // Asked again, because the answer was lost.
        if (record.state === "sealed") return Response.json({ok:true});
        // Exercise the real schema and constraints before the source can go to Trash.
        const validated = new Error("validated");
        try { db.transaction(() => { installRows(this.ctx,m,names); throw validated; }, "immediate")(); } catch(e) { if (e !== validated) throw e; }
        db.prepare("UPDATE linked_incoming SET state='sealed', bytes=0, updated=? WHERE id=?").run(Date.now(), id);
        this.bringing.delete(id);
        return Response.json({ok:true});
      }
      if (action === "commit" && req.method === "POST" && record.state === "sealed") {
        const target = checkedProjectDir(this.ctx,record.target), staged = inside(dir,"files");
        // A delayed commit may follow a restart, including one just after the folder was renamed.
        // Never acknowledge an empty replacement for lost footage. Let the sender restore before it discards.
        const root = existsSync(staged) ? staged : target;
        if (!existsSync(root)) throw notFound("Transfer");
        for (const file of m.files) {
          const info = await stat(inside(root, mappedTokens(file.name, names))).catch((error: NodeJS.ErrnoException) => {
            if (error.code === "ENOENT") throw notFound("Transfer");
            throw error;
          });
          if (!info.isFile() || info.size !== file.size) throw notFound("Transfer");
        }
        mkdirSync(join(this.ctx.paths.root,"projects"),{recursive:true,mode:0o700});
        // Reuse the hashes this computer measured during transfer for video-folder deduplication.
        const parts = db.prepare("SELECT part, hash FROM linked_parts WHERE transfer=?").all(id) as {part:number; hash:string}[];
        const hashes = new Map(parts.map(p => [mappedTokens(m.files[p.part]!.name, names), p.hash]));
        db.transaction(() => {
          installRows(this.ctx,m,names);
          // If the process stopped just after rename, the journal still names this very directory.
          if (existsSync(staged)) {
            if (existsSync(target)) throw new Error("The destination folder is already in use.");
            renameSync(staged,target);
          }
          this.ctx.paths.ensureProject(record.target);
          db.prepare("UPDATE linked_incoming SET state='done' WHERE id=?").run(id);
          db.prepare("DELETE FROM linked_parts WHERE transfer=?").run(id);
        },"immediate")();
        await rm(dir,{recursive:true,force:true}).catch(()=>{});
        prepareSourceProxies(this.ctx,this.ctx.repos.projects.listMedia(record.target).filter(m=>m.kind==="video").map(m=>m.id));
        void this.ctx.track(mirrorMovedProjectVideos(this.ctx, record.target, hashes).catch(() => {}), record.target);
        void this.ctx.track(readMissingStills(this.ctx, record.target).catch(() => {}), record.target);
        return Response.json({projectId:record.target});
      }
      throw conflict("move_state","This step of the move is already complete or unavailable.");
    });
  }
}

