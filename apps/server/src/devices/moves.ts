import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statfsSync } from "node:fs";
import { mkdir, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ProjectMove } from "@scarlet/shared";
import { z } from "zod/v3";
import { engineIsAlive } from "../context.js";
import { ensureColumn } from "../db.js";
import { conflict, forbidden, HttpError, notFound } from "../errors.js";
import { prepareSourceProxies } from "../services/sourcePreviews.js";
import { cloneOrSteadyCopy } from "../services/steadyCopy.js";
import { mirrorMovedProjectVideos } from "../services/videoFolders.js";
import { checkedProjectDir } from "../services/storage.js";
import {
  computeLocalSha256,
  FileMatchQuerySchema,
  findLocalMatches,
  inspectLocalFile,
  type LocalFileInspection,
} from "./existingMedia.js";
import { digest, Id, inside, receiveFile, relativeFile, streamFile } from "./files.js";
import { type DeviceLinks, jsonRequest } from "./links.js";
import { checkFiles, importNames, installRows, Manifest, mappedTokens, projectRows, snapshot, type SnapshotFile } from "./projectSnapshot.js";
import { DeviceId, readBoundedJson, readBoundedText, readReply } from "./transport.js";

type Incoming = {id:string; peer:string; project:string; target:string; state:string; names:string};
const transferId = z.string().uuid();
const filesLimit = 500000;
const MAX_MANIFEST_BYTES = 64 * 1024 * 1024;
const MAX_REUSE_BYTES = 16 * 1024 * 1024;
const MAX_SEAL_BYTES = 8 * 1024 * 1024;
const MAX_CONCURRENT_INCOMING = 4;
const REUSE_MIN_NON_MEDIA_BYTES = 256 * 1024;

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

export class ProjectMoves {
  private jobs = new Map<string, { state: ProjectMove; controller: AbortController }>();
  private writing = new Set<string>();
  private finishing = new Set<string>();
  constructor(private links: DeviceLinks) {
    const { db, shutdown } = links.ctx;
    db.exec(`CREATE TABLE IF NOT EXISTS linked_outgoing (id TEXT PRIMARY KEY, project TEXT NOT NULL, peer TEXT NOT NULL, state TEXT NOT NULL);
      CREATE UNIQUE INDEX IF NOT EXISTS linked_one_move ON linked_outgoing(project);
      CREATE TABLE IF NOT EXISTS linked_incoming (id TEXT PRIMARY KEY, peer TEXT NOT NULL, project TEXT NOT NULL, target TEXT NOT NULL,
        state TEXT NOT NULL, names TEXT NOT NULL, updated INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS linked_parts (transfer TEXT NOT NULL, part INTEGER NOT NULL, hash TEXT NOT NULL, PRIMARY KEY(transfer,part))`);
    ensureColumn(db,"linked_outgoing","worker","ALTER TABLE linked_outgoing ADD COLUMN worker INTEGER");
    ensureColumn(db,"linked_incoming","bytes","ALTER TABLE linked_incoming ADD COLUMN bytes INTEGER NOT NULL DEFAULT 0");
    const timer = setInterval(() => { void this.recover().catch(() => {}); }, 15_000);
    timer.unref(); shutdown.addEventListener("abort", () => {
      clearInterval(timer);
      for (const job of this.jobs.values()) job.controller.abort();
    });
  }
  private get ctx() { return this.links.ctx; }
  private stage(id: string) { return join(this.ctx.paths.root, "device-transfers", transferId.parse(id)); }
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
    void this.copy(state,controller.signal);
    return state;
  }
  cancel(id: string, onlyDestination?: string) {
    const job = this.jobs.get(id);
    if (onlyDestination && job && job.state.destination !== onlyDestination) throw forbidden("That move belongs to another computer.");
    if (job?.state.state === "copying") job.controller.abort();
    return {ok:true};
  }
  private async reuseExisting(
    job: ProjectMove,
    files: readonly SnapshotFile[],
    call: <T>(action: string, init?: RequestInit) => Promise<T>,
    signal: AbortSignal,
  ): Promise<Map<number, string>> {
    const reused = new Map<number, string>();
    const candidates: Array<{ index: number; file: SnapshotFile; fp: LocalFileInspection }> = [];
    for (const [index, file] of files.entries()) {
      if (file.size <= 0 || (!file.isMedia && file.size < REUSE_MIN_NON_MEDIA_BYTES)) continue;
      signal.throwIfAborted();
      const fp = await inspectLocalFile(this.ctx, file.file, { knownSha256: file.knownHash, signal });
      if (fp.size !== file.size || Math.abs(fp.mtimeMs - file.stamp) > 1) {
        throw new Error("The footage changed during the move. Try again.");
      }
      candidates.push({ index, file, fp });
    }
    if (!candidates.length) return reused;

    job.phase = "checking";
    const byIndex = new Map(candidates.map(c => [c.index, c]));
    const askReuse = async (entries: Array<{ index: number; size: number; quickHash: string; sha256?: string; name?: string }>) => {
      try {
        return await call<ReuseReply>("reuse", jsonRequest({ files: entries }));
      } catch (error) {
        // Older Scarlet peers don't implement `/move/:id/reuse` and reply 409 move_state (or 404/403).
        if (error instanceof HttpError && (error.status === 404 || error.status === 403 || error.status === 409)) {
          return undefined;
        }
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
          job.copied += entry.file.size;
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
      ...(c.file.mediaName && { name: c.file.mediaName }),
    })));
    if (!first) return reused;

    const needHash = applyResults(first);
    if (needHash.length > 0) {
      const secondPayload: Array<{ index: number; size: number; quickHash: string; sha256: string; name?: string }> = [];
      for (const index of needHash) {
        signal.throwIfAborted();
        const entry = byIndex.get(index)!;
        const sha256 = await computeLocalSha256(this.ctx, entry.file.file, entry.fp, { signal });
        secondPayload.push({
          index,
          size: entry.fp.size,
          quickHash: entry.fp.quickHash,
          sha256,
          ...(entry.file.mediaName && { name: entry.file.mediaName }),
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

  private async copy(job: ProjectMove, signal: AbortSignal) {
    const { id, destination, projectId } = job;
    const call = async <T>(action:string, init:RequestInit = {method:"POST"}) =>
      readReply<T>(await this.links.request(destination, "/move/" + id + "/" + action, {...init,signal}));
    try {
      job.phase = "preparing";
      const {manifest, files, revision} = await snapshot(this.ctx, projectId);
      job.total = files.reduce((sum,f) => sum + f.size, 0);
      const serialized = JSON.stringify(manifest);
      const accepted = await call<{hash:string}>("begin", {method:"POST",body:serialized});
      if (accepted.hash !== digest(serialized)) throw new Error("The project records could not be verified.");
      const reused = await this.reuseExisting(job, files, call, signal);
      job.phase = "copying";
      const sums: string[] = [];
      for (const [index, f] of files.entries()) {
        signal.throwIfAborted();
        const reusedHash = reused.get(index);
        if (reusedHash) {
          sums.push(reusedHash);
          continue;
        }
        const {body,hash} = streamFile(f, n => { job.copied += n; });
        try {
          const stored = await call<{hash:string}>("file/" + index, {method:"PUT",body,headers:{"content-length":String(f.size)}});
          const sum = hash.digest("hex");
          if (stored.hash !== sum) throw new Error("A transferred file did not match its original.");
          sums.push(sum);
        } finally { if (!body.locked) await body.cancel().catch(() => {}); }
      }
      await call("seal",jsonRequest(sums));
      await checkFiles(files);
      signal.throwIfAborted();
      this.ctx.db.transaction(() => {
        if (digest(JSON.stringify(projectRows(this.ctx,projectId))) !== revision) throw new Error("The project changed during the move. Try again.");
        this.ctx.repos.projects.softDelete(projectId);
        this.ctx.db.prepare("UPDATE linked_outgoing SET state='finishing' WHERE id=?").run(id);
      }, "immediate")();
      job.state = "finishing";
      job.phase = "finishing";
      this.ctx.stopMedia(projectId,true);
      await this.finish(job);
    } catch (error) {
      if (job.state === "finishing") return; // Durable handoff. Reconnect completes it.
      job.state = signal.aborted ? "cancelled" : "failed";
      if (!signal.aborted) job.error = error instanceof Error ? error.message : "The project could not be moved.";
      this.ctx.db.prepare("UPDATE linked_outgoing SET state='discard' WHERE id=?").run(id);
      await this.discardRemote(id,destination);
    }
  }
  private async discardRemote(id:string, peer:string) {
    try {
      const res = await this.links.request(peer,"/move/" + id + "/discard",{method:"POST",signal:AbortSignal.timeout(4000)});
      if (res.ok || res.status === 404) this.ctx.db.prepare("DELETE FROM linked_outgoing WHERE id=? AND state='discard'").run(id);
      await res.body?.cancel();
    } catch { /* Retry after reconnection. */ }
  }
  private async finish(job: ProjectMove) {
    if (this.finishing.has(job.id)) return;
    this.finishing.add(job.id);
    try {
      await readReply(await this.links.request(job.destination, "/move/" + job.id + "/commit",{method:"POST",signal:AbortSignal.timeout(60000)}));
      this.ctx.db.prepare("DELETE FROM linked_outgoing WHERE id=?").run(job.id);
      job.state = "done";
    } finally { this.finishing.delete(job.id); }
  }
  private async recover() {
    if (!this.links.enabled()) return;
    const rows = this.ctx.db.prepare("SELECT * FROM linked_outgoing").all() as {id:string;peer:string;state:string;project:string;worker:number|null}[];
    for (const r of rows) {
      if (r.state === "finishing") {
        const job = this.jobs.get(r.id)?.state ?? { id:r.id, projectId:r.project, destination:r.peer, state:"finishing",copied:0,total:0 };
        if (!this.jobs.has(r.id)) this.jobs.set(r.id,{state:job,controller:new AbortController()});
        await this.finish(job).catch(() => {});
      } else if (r.state === "discard" || (!this.jobs.has(r.id) && (!r.worker || !engineIsAlive(this.ctx,r.worker)))) {
        this.ctx.db.prepare("UPDATE linked_outgoing SET state='discard' WHERE id=?").run(r.id);
        await this.discardRemote(r.id,r.peer);
      }
    }
    for (const {id} of this.ctx.db.prepare("SELECT id FROM linked_incoming WHERE state='copying' AND updated<?").all(Date.now()-86400000) as {id:string}[])
      if (!this.writing.has(id)) await this.drop(id);
  }
  private async drop(id:string) {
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
      if (typeof asset.hash !== "string" || !/^[a-f0-9]{64}$/.test(asset.hash)) continue;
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
    const hasFolderMeta = Boolean(this.ctx.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'folder_video_meta'").get());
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

  async receive(peer:string,path:string,req:Request): Promise<Response> {
    const [, , raw, action, index] = path.split("/");
    const id = transferId.parse(raw);
    const db = this.ctx.db;
    const record = db.prepare("SELECT * FROM linked_incoming WHERE id=? AND peer=?").get(id,peer) as Incoming | undefined;
    if (this.writing.has(id)) throw conflict("move_busy","The transfer is still writing.");
    this.writing.add(id);
    try {
      if (action === "begin" && req.method === "POST" && !record) {
        const active = db.prepare("SELECT COUNT(*) n, COALESCE(SUM(bytes), 0) reserved FROM linked_incoming WHERE state<>'done'").get() as { n: number; reserved: number };
        if (active.n >= MAX_CONCURRENT_INCOMING) throw conflict("move_busy", "Too many project transfers are already in progress.");
        const text = await readBoundedText(req, MAX_MANIFEST_BYTES);
        const m = Manifest.parse(JSON.parse(text));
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
          await writeFile(join(dir,"manifest.json"),text,{flag:"wx",mode:0o600,flush:true});
          db.prepare("INSERT INTO linked_incoming(id,peer,project,target,state,names,updated,bytes) VALUES(?,?,?,?,'copying',?,?,?)")
            .run(id,peer,m.project,target,JSON.stringify(names),Date.now(),neededBytes);
        } catch(e) { await rm(dir,{recursive:true,force:true}); throw e; }
        return Response.json({hash:digest(text)});
      }
      if (!record) throw notFound("Transfer");
      if (action === "commit" && req.method === "POST" && record.state === "done") return Response.json({projectId:record.target});
      if (action === "discard" && req.method === "POST" && record.state !== "done") { await this.drop(id); return Response.json({ok:true}); }
      const dir = this.stage(id);
      const m = JSON.parse(readFileSync(join(dir,"manifest.json"),"utf8")) as Manifest;
      const names = JSON.parse(record.names) as Record<string,string>;
      if (action === "reuse" && req.method === "POST" && record.state === "copying") {
        const body = ReuseFilesBody.parse(await readBoundedJson(req, MAX_REUSE_BYTES));
        const results: ReuseReply["results"] = [];
        const pending: Array<{ item: z.infer<typeof ReuseFilesBody>["files"][number]; spec: Manifest["files"][number] }> = [];
        const seenIndices = new Set<number>();
        const existingPart = db.prepare("SELECT hash FROM linked_parts WHERE transfer=? AND part=?");
        for (const item of body.files) {
          if (seenIndices.has(item.index)) continue;
          seenIndices.add(item.index);
          const spec = m.files[item.index];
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
            req.signal,
          );
          const stageRoot = join(dir, "files");
          for (let i = 0; i < pending.length; i++) {
            req.signal.throwIfAborted();
            const { item, spec } = pending[i]!;
            const match = matches[i]!;
            if (match.status !== "matched") {
              results.push({ index: item.index, status: match.status });
              continue;
            }
            const target = inside(stageRoot, mappedTokens(spec.name, names));
            try {
              await mkdir(dirname(target), { recursive: true, mode: 0o700 });
              await cloneOrSteadyCopy(match.path, target, req.signal);
              const [stagedInfo, srcInfo] = await Promise.all([stat(target), stat(match.path)]);
              if (
                stagedInfo.size !== spec.size
                || srcInfo.size !== match.size
                || Math.abs(srcInfo.mtimeMs - match.mtimeMs) > 1
                || Math.abs(srcInfo.ctimeMs - match.ctimeMs) > 1
              ) {
                await rm(target, { force: true }).catch(() => {});
                results.push({ index: item.index, status: "missing" });
                continue;
              }
              db.prepare("INSERT INTO linked_parts VALUES(?,?,?)").run(id, item.index, match.sha256);
              db.prepare("UPDATE linked_incoming SET updated=?, bytes=MAX(0, bytes - ?) WHERE id=?").run(Date.now(), spec.size, id);
              results.push({ index: item.index, status: "reused", hash: match.sha256 });
            } catch (error) {
              await rm(target, { force: true }).catch(() => {});
              if (req.signal.aborted) throw error;
              results.push({ index: item.index, status: "missing" });
            }
          }
        }
        return Response.json({ results } satisfies ReuseReply);
      }
      if (action === "file" && req.method === "PUT" && record.state === "copying" && /^\d+$/.test(index ?? "")) {
        const n = Number(index), f = m.files[n];
        if (!f) throw notFound("File");
        const space = statfsSync(this.ctx.paths.root);
        if (f.size + 32*1024*1024 > space.bavail*space.bsize)
          throw conflict("disk_space","There is not enough space on the destination device.");
        const hash = await receiveFile(join(dir,"files"),{...f,name:mappedTokens(f.name,names)},req.body,req.signal);
        db.prepare("INSERT INTO linked_parts VALUES(?,?,?)").run(id,n,hash);
        db.prepare("UPDATE linked_incoming SET updated=? WHERE id=?").run(Date.now(),id);
        return Response.json({hash});
      }
      if (action === "seal" && req.method === "POST" && record.state === "copying") {
        const hashes = z.array(z.string().regex(/^[a-f\d]{64}$/)).max(filesLimit).parse(await readBoundedJson(req, MAX_SEAL_BYTES));
        const parts = db.prepare("SELECT hash FROM linked_parts WHERE transfer=? ORDER BY part").all(id) as {hash:string}[];
        if (hashes.length !== m.files.length || parts.length !== hashes.length || parts.some((p,i)=>p.hash !== hashes[i])) throw new Error("Some project files did not arrive.");
        // Exercise the real schema and constraints before the source can go to Trash.
        const validated = new Error("validated");
        try { db.transaction(() => { installRows(this.ctx,m,names); throw validated; }, "immediate")(); } catch(e) { if (e !== validated) throw e; }
        db.prepare("UPDATE linked_incoming SET state='sealed' WHERE id=?").run(id);
        return Response.json({ok:true});
      }
      if (action === "commit" && req.method === "POST" && record.state === "sealed") {
        const target = checkedProjectDir(this.ctx,record.target), staged = inside(dir,"files");
        mkdirSync(join(this.ctx.paths.root,"projects"),{recursive:true,mode:0o700});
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
        void this.ctx.track(mirrorMovedProjectVideos(this.ctx, record.target).catch(() => {}), record.target);
        return Response.json({projectId:record.target});
      }
      throw conflict("move_state","This step of the move is already complete or unavailable.");
    } finally { this.writing.delete(id); }
  }
}

