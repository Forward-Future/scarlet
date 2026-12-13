import { MediaFolderPath } from "@scarlet/timeline";
import { randomUUID } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { lstat, opendir, realpath } from "node:fs/promises";
import { basename, dirname, join, parse, relative, resolve, sep } from "node:path";
import type { WatchedFileResult, WatchedFolder } from "@scarlet/shared";
import { localUser } from "../auth.js";
import type { Ctx } from "../context.js";
import { now } from "../db.js";
import { badRequest, forbidden, HttpError, notFound } from "../errors.js";
import { checkedFile, importApprovedMedia } from "./approvedMedia.js";
import { fileIdentity, isLocalMediaName, localPath } from "./requestedMedia.js";
import { isInsideDir, samePathKey } from "./videoFolderScan.js";

const POLL_MS = 5_000;
const MAX_ENTRIES = 5_000;
const OFFLINE = "Scarlet can’t read this folder. Check the drive and folder permissions.";
const REPLACED = "This folder has changed. Stop watching and choose the original folder again.";
const TOO_LARGE = "Choose a smaller folder with no more than 5,000 items.";
const FAILED = "Scarlet couldn’t import this file. Check its permissions and media format.";

type Row = { id: string; project_id: string; folder: string; identity: string; recursive: number; media_folder: string | null; error: string | null; results: string };
type Entry = { name: string; identity: string; version: string };
type Scan = { pending: Map<string, number>; nextCheck: number; directoryStamp?: string; directories?: Map<string, string>; fullScanAt?: number };

// Remember a file even after its project media is removed. A replacement at the same path is a new arrival.
// NTFS can assign adjacent file IDs above Number.MAX_SAFE_INTEGER in the same clock tick.
// Keep all 64 bits through every check. Filesystems without inode numbers fall back to the name.
function identity(info: BigIntStats, name: string) {
  return JSON.stringify([String(info.dev), info.ino ? String(info.ino) : name, String(info.birthtimeNs)]);
}
function version(info: BigIntStats, name: string) {
  return JSON.stringify([name, String(info.size), String(info.mtimeNs), String(info.ctimeNs)]);
}

async function inspect(folder: string, expected?: string) {
  const canonical = await realpath(folder);
  const info = await lstat(folder, { bigint: true });
  const key = identity(info, folder);
  if (!info.isDirectory() || relative(folder, canonical) !== "" || (expected && key !== expected)) throw forbidden(REPLACED);
  return { key, stamp: version(info, folder) };
}

async function children(folder: string, signal: AbortSignal, recursive: boolean, library: string) {
  const files: Entry[] = [];
  const directories = new Map<string, string>();
  const todo = [""];
  let count = 0;
  while (todo.length) {
    signal.throwIfAborted();
    const prefix = todo.pop()!;
    const dir = join(folder, prefix);
    if (prefix) {
      // Check each level again before descending. A renamed folder must never turn into a grant for a symlink target.
      if (isInsideDir(samePathKey(library), samePathKey(dir))) continue;
      const { stamp } = await inspect(dir);
      directories.set(dir, stamp);
    }
    for await (const entry of await opendir(dir)) {
      signal.throwIfAborted();
      if (++count > MAX_ENTRIES) throw badRequest("watch_too_large", TOO_LARGE);
      if (/^[.~]/.test(entry.name) || entry.isSymbolicLink()) continue;
      const name = join(prefix, entry.name);
      if (entry.isDirectory() && recursive) {
        if (name.split(sep).length > 32) throw badRequest("watch_too_large", TOO_LARGE);
        if (MediaFolderPath.safeParse(name.split(sep).join("/")).success) todo.push(name);
        continue;
      }
      if (!entry.isFile() || !isLocalMediaName(entry.name) ||
          /[._-](?:part|partial|tmp|temp|crdownload|download|filepart|uploading|incomplete)\.[^.]+$/i.test(entry.name)) continue;
      const info = await lstat(join(folder, name), { bigint: true }).catch(error => {
        if (error.code !== "ENOENT") throw error;
      });
      // A hard link can also refer to a file the editor never put in this folder.
      if (info?.isFile() && info.nlink === 1n) files.push({ name, identity: identity(info, name), version: version(info, name) });
    }
  }
  return { files, directories };
}

// Writing a grandchild doesn't change the root's modification time. Check directory stamps between full sweeps.
async function foldersUnchanged(directories: Map<string, string> | undefined, signal: AbortSignal) {
  if (directories) for (const [directory, previous] of directories) {
    signal.throwIfAborted();
    try { if ((await inspect(directory)).stamp !== previous) return false; }
    catch { return false; }
  }
  return true;
}

function folderError(error: unknown) {
  return error instanceof HttpError && (error.message === REPLACED || error.message === TOO_LARGE) ? error.message : OFFLINE;
}

function view(row: Row, editor: boolean): WatchedFolder {
  return { id: row.id, name: basename(row.folder), ...(editor && { folder: row.folder }),
    ...(row.recursive ? { recursive: true } : {}), ...(row.media_folder && { mediaFolder: row.media_folder }),
    ...(row.error && { error: row.error }), results: JSON.parse(row.results) };
}

/** One serial poller per engine. Only watches and completed identities survive a restart, never a half-finished copy. */
class WatchedFolders {
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;
  private active?: { id: string; stop: AbortController };
  private scans = new Map<string, Scan>();

  constructor(private ctx: Ctx) {
    ctx.shutdown.addEventListener("abort", () => clearTimeout(this.timer), { once: true });
    if (ctx.db.prepare("SELECT 1 FROM watched_folders LIMIT 1").get()) this.schedule();
    // A recording can pass the initial probe but fail later while Scarlet prepares playback.
    // Track its original revision independently of the bounded, user-visible list of arrivals.
    const failed = ctx.db.transaction((projectId: string, mediaId: string) => {
      const rows = ctx.db.prepare("SELECT id, results FROM watched_folders WHERE project_id = ?").all(projectId) as Pick<Row, "id" | "results">[];
      for (const row of rows) {
        if (ctx.db.prepare(`UPDATE watched_files SET failed_version = imported_version, media_id = NULL, imported_version = NULL
            WHERE watch_id = ? AND media_id = ?`).run(row.id, mediaId).changes) this.scans.delete(row.id);
        const results: WatchedFileResult[] = JSON.parse(row.results);
        const match = results.find(r => r.mediaId === mediaId);
        if (!match) continue;
        delete match.mediaId;
        match.error = FAILED;
        ctx.db.prepare("UPDATE watched_folders SET results = ? WHERE id = ?").run(JSON.stringify(results), row.id);
        ctx.db.afterCommit(() => this.changed(projectId));
      }
    }, "immediate");
    ctx.bus.on("ws", event => {
      if (event.type === "media.updated" && event.media.status === "failed") failed(event.projectId, event.media.id);
    });
  }

  private changed(projectId: string) {
    this.ctx.bus.publish({ type: "watched_folders.updated", projectId });
  }

  list(projectId: string, editor: boolean) {
    const rows = this.ctx.db.prepare("SELECT * FROM watched_folders WHERE project_id = ? ORDER BY folder").all(projectId) as Row[];
    return rows.map(row => view(row, editor));
  }

  async add(projectId: string, selected: string, request: AbortSignal, recursive = false, mediaFolder?: string) {
    const { ctx } = this;
    const folder = resolve(localPath(selected));
    if (folder === parse(folder).root || isInsideDir(samePathKey(ctx.paths.root), samePathKey(folder))) {
      throw forbidden("Choose a specific folder outside Scarlet’s library.");
    }
    const find = () => ctx.db.prepare("SELECT * FROM watched_folders WHERE project_id = ? AND folder = ?").get(projectId, folder) as Row | undefined;
    const existing = find();
    if (existing) {
      if (!!existing.recursive !== recursive || (existing.media_folder ?? undefined) !== mediaFolder) {
        throw badRequest("already_watching", "Scarlet is already watching this folder. Stop watching it before changing its settings.");
      }
      return view(existing, true);
    }
    const signal = AbortSignal.any([request, ctx.projectSignal(projectId)]);
    let key: string, baseline: Entry[];
    try {
      key = (await inspect(folder)).key;
      baseline = (await children(folder, signal, recursive, ctx.paths.root)).files;
      await inspect(folder, key);
    } catch (error) {
      throw badRequest("invalid_watch_folder", folderError(error));
    }
    signal.throwIfAborted();
    const row = ctx.db.transaction(() => {
      if (!ctx.repos.projects.header(projectId)) throw notFound("project");
      const id = randomUUID();
      const inserted = ctx.db.prepare("INSERT OR IGNORE INTO watched_folders(id, project_id, folder, identity, recursive, media_folder) VALUES (?, ?, ?, ?, ?, ?)")
        .run(id, projectId, folder, key, recursive ? 1 : 0, mediaFolder ?? null).changes;
      if (inserted) {
        ctx.db.prepare("INSERT OR IGNORE INTO watched_files(watch_id, identity) SELECT ?, value FROM json_each(?)")
          .run(id, JSON.stringify(baseline.map(entry => entry.identity)));
        ctx.db.afterCommit(() => this.changed(projectId));
      }
      return find()!;
    }, "immediate")();
    this.schedule();
    return view(row, true);
  }

  remove(projectId: string, id: string) {
    if (!this.ctx.db.prepare("DELETE FROM watched_folders WHERE id = ? AND project_id = ?").run(id, projectId).changes) throw notFound("watch");
    if (this.active?.id === id) this.active.stop.abort();
    this.scans.delete(id);
    this.changed(projectId);
  }

  private schedule() {
    if (this.ctx.shutdown.aborted || this.timer) return;
    this.timer = setTimeout(async () => {
      this.timer = undefined;
      try { await this.scan(); }
      catch { this.ctx.log("[watch] folder scan interrupted"); }
      if (!this.ctx.shutdown.aborted && this.ctx.db.prepare("SELECT 1 FROM watched_folders LIMIT 1").get()) this.schedule();
    }, POLL_MS).unref();
  }

  scan(at = Date.now()) {
    return this.running ??= this.ctx.track(this.scanAll(at)).finally(() => { this.running = undefined; });
  }

  private async scanAll(at: number) {
    const { ctx } = this;
    const watches = ctx.db.prepare(`SELECT w.* FROM watched_folders w JOIN projects p ON p.id = w.project_id
      WHERE p.deleted_at IS NULL AND p.media_paused = 0 ORDER BY w.id`).all() as Row[];
    const live = new Set(watches.map(row => row.id));
    for (const id of this.scans.keys()) if (!live.has(id)) this.scans.delete(id);
    for (const watch of watches) {
      if (ctx.shutdown.aborted) return;
      const scan = this.scans.get(watch.id) ?? { pending: new Map<string, number>(), nextCheck: 0 };
      if (scan.nextCheck > at) continue;
      this.scans.set(watch.id, scan);
      const stop = new AbortController();
      this.active = { id: watch.id, stop };
      const signal = AbortSignal.any([ctx.mediaSignal(watch.project_id), stop.signal]);
      const check = () => {
        if (signal.aborted || !ctx.db.prepare(`SELECT 1 FROM watched_folders w JOIN projects p ON p.id = w.project_id
          WHERE w.id = ? AND p.deleted_at IS NULL AND p.media_paused = 0`).get(watch.id)) {
          stop.abort();
          throw new HttpError(408, "import_cancelled", "The import was cancelled.");
        }
      };
      let error: string | null = null;
      try {
        check();
        await ctx.track(this.poll(watch, scan, at, signal, check), watch.project_id);
      } catch (e) {
        scan.pending.clear();
        scan.directoryStamp = undefined;
        scan.nextCheck = at + 30_000;
        if (signal.aborted) continue;
        error = folderError(e);
      } finally {
        this.active = undefined;
      }
      if (!signal.aborted && ctx.db.prepare("UPDATE watched_folders SET error = ? WHERE id = ? AND error IS NOT ?")
        .run(error, watch.id, error).changes) this.changed(watch.project_id);
    }
  }

  private async poll(watch: Row, scan: Scan, at: number, signal: AbortSignal, check: () => void) {
    const { stamp } = await inspect(watch.folder, watch.identity);
    if (scan.directoryStamp === stamp && !scan.pending.size && (scan.fullScanAt ?? 0) > at && await foldersUnchanged(scan.directories, signal)) return;
    check();
    const { files, directories } = await children(watch.folder, signal, !!watch.recursive, this.ctx.paths.root);
    scan.directories = directories;
    await inspect(watch.folder, watch.identity);
    check();
    scan.directoryStamp = stamp;
    scan.fullScanAt = at + 60_000;
    const waiting = new Map<string, number>();
    let attempts = 0;
    for (const file of files) {
      if (this.seen(watch.id, file)) continue;
      const key = file.identity + file.version;
      const since = scan.pending.get(key) ?? at;
      // Two observations separated by a full quiet interval, including after a restart or a failed drive check.
      if (at - since < POLL_MS || attempts >= 4) {
        waiting.set(key, since);
        continue;
      }
      attempts++;
      check();
      await this.import(watch, file, signal, check);
      if (!this.seen(watch.id, file)) scan.directoryStamp = undefined;
    }
    scan.pending = waiting;
  }

  private seen(id: string, file: Entry) {
    const row = this.ctx.db.prepare("SELECT failed_version FROM watched_files WHERE watch_id = ? AND identity = ?")
      .get(id, file.identity) as { failed_version: string | null } | undefined;
    return row && (!row.failed_version || row.failed_version === file.version);
  }

  private async import(watch: Row, entry: Entry, signal: AbortSignal, check: () => void) {
    const { ctx } = this;
    const path = join(watch.folder, entry.name);
    const unchanged = async () => {
      const info = await lstat(path, { bigint: true }).catch(() => undefined);
      return info?.isFile() && info.nlink === 1n &&
        identity(info, entry.name) === entry.identity && version(info, entry.name) === entry.version;
    };
    let result: WatchedFileResult;
    try {
      const original = await fileIdentity(path);
      if (!await unchanged()) return;
      const file = checkedFile(path, original, check);
      const verify = async (linkedPath?: string) => {
        check();
        await inspect(watch.folder, watch.identity);
        await file.verify(linkedPath);
        if (!await unchanged()) throw forbidden("The file changed during import.");
        check();
      };
      const user = localUser(ctx);
      const child = dirname(entry.name);
      const destination = [watch.media_folder, child === "." ? "" : child.split(sep).join("/")].filter(Boolean).join("/");
      const { media } = await importApprovedMedia(ctx, { id: watch.project_id }, { ...file, verify }, user.id,
        { by: "human", name: user.name, createdAt: now() }, signal, destination ? MediaFolderPath.parse(destination) : undefined);
      result = { name: basename(entry.name), at: Date.now(), ...(media.status === "failed" ? { error: FAILED } : { mediaId: media.id }) };
    } catch {
      check();
      await inspect(watch.folder, watch.identity);
      // The exporter resumed writing or replaced the file during ingest. Let the next poll start the quiet interval again.
      if (!await unchanged()) return;
      result = { name: basename(entry.name), at: Date.now(), error: FAILED };
    }
    ctx.db.transaction(() => {
      check();
      if (this.seen(watch.id, entry)) return;
      // Background ingest may already have published its failure while the import was returning.
      if (result.mediaId && ctx.repos.projects.getMedia(result.mediaId)?.status === "failed")
        result = { name: basename(entry.name), at: result.at, error: FAILED };
      ctx.db.prepare("INSERT OR REPLACE INTO watched_files(watch_id, identity, failed_version, media_id, imported_version) VALUES (?, ?, ?, ?, ?)")
        .run(watch.id, entry.identity, result.error ? entry.version : null, result.mediaId ?? null, result.mediaId ? entry.version : null);
      const row = ctx.db.prepare("SELECT results FROM watched_folders WHERE id = ?").get(watch.id) as { results: string };
      const latest = [result, ...JSON.parse(row.results)].slice(0, 50);
      ctx.db.prepare("UPDATE watched_folders SET results = ? WHERE id = ?").run(JSON.stringify(latest), watch.id);
      ctx.db.afterCommit(() => this.changed(watch.project_id));
    }, "immediate")();
  }
}

const watchers = new WeakMap<Ctx, WatchedFolders>();
export function watchedFolders(ctx: Ctx) {
  let service = watchers.get(ctx);
  if (!service) watchers.set(ctx, service = new WatchedFolders(ctx));
  return service;
}
