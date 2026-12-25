import { MediaFolderPath } from "@scarlet/timeline";
import { randomUUID } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { lstat, opendir, realpath, statfs } from "node:fs/promises";
import { basename, dirname, join, parse, relative, resolve, sep } from "node:path";
import type { WatchedFileResult, WatchedFolder } from "@scarlet/shared";
import { localUser } from "../auth.js";
import type { Ctx } from "../context.js";
import { now } from "../db.js";
import { badRequest, forbidden, HttpError, notFound } from "../errors.js";
import { checkedFile, importApprovedMedia } from "./approvedMedia.js";
import { isOutOfDiskError, outOfDiskError } from "./diskSpace.js";
import { driveId } from "./driveId.js";
import { direct, fileIdentity, isLocalMediaName, localPath } from "./requestedMedia.js";
import { isInsideDir, oneSpelling, samePathKey } from "./videoFolderScan.js";

const POLL_MS = 5_000;
const MAX_ENTRIES = 5_000;
const OFFLINE = "Scarlet can’t read this folder. Check the drive and folder permissions.";
const REPLACED = "This folder has changed. Stop watching and choose the original folder again.";
const TOO_LARGE = "Choose a smaller folder with no more than 5,000 items.";
const FAILED = "Scarlet couldn’t import this file. Check its permissions and media format.";
// What `recursive` says for a watch of every subfolder. One saved as 1 left out those whose names Media can't show.
const EVERY_SUBFOLDER = 2;
const FULL = outOfDiskError("copy this recording").message;
// exFAT and FAT, as Linux names them. It gives what is on such a card a new number each time it reads it in.
const UNNUMBERED = [0x2011bab0, 0x4d44];
// Such a card counts time from the start of 1980. A date that nothing wrote reads as about then, or earlier.
const FIRST_DATE = BigInt(Date.UTC(1980, 0, 2)) * 1_000_000n;

type Row = { id: string; project_id: string; folder: string; identity: string; drive_id: string | null; recursive: number; media_folder: string | null; error: string | null; results: string };
type Entry = { name: string; identity: string; version: string; size: number };
type Scan = { pending: Map<string, number>; full: Map<string, string>; nextCheck: number; directoryStamp?: string; directories?: Map<string, string>; fullScanAt?: number; connected?: Connected; number?: bigint };
/** The number of the watched folder's drive: now, and when the folder was chosen. `unnumbered`: what is on it has no
 * number that lasts. */
type Drive = { now: bigint; chosen: string; unnumbered: boolean };
/** That drive as of the last look. `id`: its own ID, for a folder whose number and date don't tell which drive it is on.
 * `key` changes when a drive comes or goes. */
type Connected = { unnumbered: boolean; key?: string; id?: string };

/** When a file or folder was made. `dated` tells if that says anything. */
function made(info: BigIntStats, unnumbered: boolean) {
  // Number 1 is the card itself, and Linux dates an exFAT one from when it was connected.
  if (unnumbered && info.ino === 1n) return 0n;
  // Linux before 6.0 has no such time for a file on a FAT card, and gives the one saved there as its last change.
  return info.birthtimeNs || (unnumbered && info.isFile() ? info.ctimeNs : 0n);
}
const dated = (at: bigint) => at >= FIRST_DATE;

// Remember a file even after its project media is removed. A replacement at the same path is a new arrival.
// NTFS can assign adjacent file IDs above Number.MAX_SAFE_INTEGER in the same clock tick.
// Keep all 64 bits through every check. Filesystems without inode numbers that last fall back to the name.
// macOS and Linux number a drive afresh each time it is connected. What is on the watched folder's drive goes on
// under the number it was first saved with.
function identity(info: BigIntStats, name: string, { now, chosen, unnumbered }: Drive) {
  const device = info.dev === now ? chosen : String(info.dev), born = made(info, unnumbered);
  if (unnumbered && info.isFile()) return byName(device, born, version(info, name));
  return JSON.stringify([device, info.ino && !unnumbered ? String(info.ino) : name, String(born)]);
}
/** A file that goes by its name. `seen`: its version. If its drive doesn't say when it was made, its length and last
 * change tell it from one recorded later under the same name. */
function byName(device: string, born: bigint, seen: string) {
  const [name, size, modified] = JSON.parse(seen) as string[];
  return JSON.stringify([device, name, String(born), ...(dated(born) ? [] : [size, modified])]);
}
/** What such a file keeps when it is moved or renamed: its dates and its length. A length alone proves nothing. */
function lasting(key: string, seen: string) {
  const born: string = JSON.parse(key)[2], [, size, modified] = JSON.parse(seen) as string[];
  return dated(BigInt(born)) || dated(BigInt(modified!)) ? [born, size, modified].join() : undefined;
}
function version(info: BigIntStats, name: string) {
  return JSON.stringify([name, String(info.size), String(info.mtimeNs), String(info.ctimeNs)]);
}

/** The folders a file is in, without the names Media can't show: a slash typed in Finder is a colon on disk. */
function shownFolders(name: string) {
  return dirname(name).split(sep).filter(part => MediaFolderPath.safeParse(part).success);
}

async function inspect(folder: string) {
  const canonical = await realpath(folder);
  const info = await lstat(folder, { bigint: true });
  if (!info.isDirectory() || !await direct(folder, canonical)) throw forbidden(REPLACED);
  return { info, stamp: version(info, folder) };
}

/** What is known of the drive a folder is on. Its ID isn't read at every look: a Mac starts a program for it. */
async function connection(folder: string, info: BigIntStats, before?: Connected): Promise<Connected> {
  const unnumbered = UNNUMBERED.includes((await statfs(folder).catch(() => undefined))?.type ?? 0);
  if (!unnumbered && dated(info.birthtimeNs)) return { unnumbered };
  // A card put in for another often gets its number too, but not without a change to the folder that drives show up in.
  let at = folder, place = info;
  while (place.dev === info.dev && at !== dirname(at)) place = await lstat(at = dirname(at), { bigint: true });
  const key = [info.dev, place.mtimeNs, place.ctimeNs].join();
  return before?.key === key ? before : { unnumbered, key, id: await driveId(folder, info.dev).catch(() => undefined) };
}

/** Look at a watched folder, which has to be the one that was chosen. */
async function recognize(watch: Pick<Row, "folder" | "identity" | "drive_id">, scan: Pick<Scan, "connected" | "number">) {
  const { info, stamp } = await inspect(watch.folder);
  const { unnumbered, id } = scan.connected = await connection(watch.folder, info, scan.connected);
  const [chosen, number, born] = JSON.parse(watch.identity) as [string, string, string];
  const drive: Drive = { now: info.dev, chosen, unnumbered };
  const key = identity(info, watch.folder, drive);
  // An earlier Scarlet saved the number such a drive gave the folder. When it was made still tells.
  const byNumber = unnumbered && number !== watch.folder;
  // Linux dates a folder on an exFAT card anew when something is renamed into it. Until the card goes, its number holds.
  const same = (unnumbered && scan.number === info.ino) || (byNumber ? born === String(info.birthtimeNs) : key === watch.identity);
  // The drive's ID tells this folder from one at the same place on another drive. When that isn't known, the folder's date
  // has to do, or the drive's number.
  const sameDrive = watch.drive_id && id ? watch.drive_id === id : dated(made(info, unnumbered)) || chosen === String(info.dev);
  if (!same || !sameDrive) throw forbidden(REPLACED);
  scan.number = info.ino;
  return { key, stamp, drive, id, byNumber };
}

async function children(folder: string, signal: AbortSignal, recursive: boolean, library: string, drive: Drive) {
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
      if (isInsideDir(samePathKey(oneSpelling(library)), samePathKey(oneSpelling(dir)))) continue;
      const { stamp } = await inspect(dir);
      directories.set(dir, stamp);
    }
    for await (const entry of await opendir(dir)) {
      signal.throwIfAborted();
      if (++count > MAX_ENTRIES) throw badRequest("watch_too_large", TOO_LARGE);
      // A listed name is one step down. A drive that answers with a path must not lead out of the folder.
      if (/^[.~]/.test(entry.name) || entry.isSymbolicLink() || basename(entry.name) !== entry.name) continue;
      const name = join(prefix, entry.name);
      if (entry.isDirectory() && recursive) {
        if (name.split(sep).length > 32) throw badRequest("watch_too_large", TOO_LARGE);
        todo.push(name);
        continue;
      }
      if (!entry.isFile() || !isLocalMediaName(entry.name) ||
          /[._-](?:part|partial|tmp|temp|crdownload|download|filepart|uploading|incomplete)\.[^.]+$/i.test(entry.name)) continue;
      const info = await lstat(join(folder, name), { bigint: true }).catch(error => {
        if (error.code !== "ENOENT") throw error;
      });
      // A hard link can also refer to a file the editor never put in this folder.
      if (info?.isFile() && info.nlink === 1n) files.push({ name, identity: identity(info, name, drive), version: version(info, name), size: Number(info.size) });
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

function view(row: Row, editor: boolean, full?: Scan["full"]): WatchedFolder {
  const results: WatchedFileResult[] = JSON.parse(row.results);
  return { id: row.id, name: basename(row.folder), ...(editor && { folder: row.folder }),
    ...(row.recursive ? { recursive: true } : {}), ...(row.media_folder && { mediaFolder: row.media_folder }),
    ...(row.error && { error: row.error }), ...(row.error === FULL && { waitingForSpace: [...full?.values() ?? []] }),
    results: results.map(({ mediaId, ...result }) => result.error ? result : { ...result, mediaId }) };
}

function fileSeen(seen: Map<string, string | null>, file: Entry) {
  if (!seen.has(file.identity)) return false;
  const failed = seen.get(file.identity);
  return !failed || failed === file.version;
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
    // A recording can pass the initial probe but fail later while Scarlet prepares playback, and still be read after
    // all once its drive is back. Track its original revision independently of the bounded, user-visible list of arrivals.
    const prepared = ctx.db.transaction((projectId: string, mediaId: string, failed: boolean) => {
      const rows = ctx.db.prepare("SELECT id, results FROM watched_folders WHERE project_id = ?").all(projectId) as Pick<Row, "id" | "results">[];
      for (const row of rows) {
        if (ctx.db.prepare(`UPDATE watched_files SET failed_version = ${failed ? "imported_version" : "NULL"}
            WHERE watch_id = ? AND media_id = ?`).run(row.id, mediaId).changes) this.scans.delete(row.id);
        const results: WatchedFileResult[] = JSON.parse(row.results);
        const match = results.find(r => r.mediaId === mediaId);
        if (!match || !!match.error === failed) continue;
        if (failed) match.error = FAILED;
        else delete match.error;
        ctx.db.prepare("UPDATE watched_folders SET results = ? WHERE id = ?").run(JSON.stringify(results), row.id);
        ctx.db.afterCommit(() => this.changed(projectId));
      }
    }, "immediate");
    ctx.bus.on("ws", event => {
      if (event.type !== "media.updated") return;
      const { projectId, media: { id, status } } = event;
      if (status === "failed") {
        if (ctx.db.prepare("SELECT 1 FROM watched_folders WHERE project_id = ? LIMIT 1").get(projectId)) prepared(projectId, id, true);
      }
      // From when it is read again, or a look at the folder meanwhile could take it for a new arrival.
      else if (ctx.db.prepare(`SELECT 1 FROM watched_folders w JOIN watched_files f ON f.watch_id = w.id
        WHERE w.project_id = ? AND f.media_id = ? AND f.failed_version IS NOT NULL`).get(projectId, id)) prepared(projectId, id, false);
    });
  }

  private changed(projectId: string) {
    this.ctx.bus.publish({ type: "watched_folders.updated", projectId });
  }

  list(projectId: string, editor: boolean) {
    const rows = this.ctx.db.prepare("SELECT * FROM watched_folders WHERE project_id = ? ORDER BY folder").all(projectId) as Row[];
    return rows.map(row => view(row, editor, this.scans.get(row.id)?.full));
  }

  async add(projectId: string, selected: string, request: AbortSignal, recursive = false, mediaFolder?: string) {
    const { ctx } = this;
    const chosen = resolve(localPath(selected));
    // The picker can write an accent another way than the disk does. Keep the disk's own spelling.
    const stored = await realpath(chosen).catch(() => chosen);
    const folder = relative(chosen, stored) !== "" && await direct(chosen, stored) ? stored : chosen;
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
    let key: string, connected: Connected, baseline: Entry[];
    try {
      const { info } = await inspect(folder);
      connected = await connection(folder, info);
      const drive: Drive = { now: info.dev, chosen: String(info.dev), unnumbered: connected.unnumbered };
      key = identity(info, folder, drive);
      baseline = (await children(folder, signal, recursive, ctx.paths.root, drive)).files;
      await recognize({ folder, identity: key, drive_id: connected.id ?? null }, { connected });
    } catch (error) {
      throw badRequest("invalid_watch_folder", folderError(error));
    }
    signal.throwIfAborted();
    const row = ctx.db.transaction(() => {
      if (!ctx.repos.projects.header(projectId)) throw notFound("project");
      const id = randomUUID();
      const inserted = ctx.db.prepare("INSERT OR IGNORE INTO watched_folders(id, project_id, folder, identity, drive_id, recursive, media_folder) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(id, projectId, folder, key, connected.id ?? null, recursive ? EVERY_SUBFOLDER : 0, mediaFolder ?? null).changes;
      if (inserted) {
        this.remember(id, baseline);
        ctx.db.afterCommit(() => this.changed(projectId));
      }
      return find()!;
    }, "immediate")();
    this.schedule();
    return view(row, true);
  }

  /** Files that were there already aren't arrivals. Their versions tell them from new ones once they are moved. */
  private remember(id: string, files: Entry[]) {
    this.ctx.db.prepare(`INSERT OR IGNORE INTO watched_files(watch_id, identity, imported_version)
      SELECT ?, json_extract(value, '$.identity'), json_extract(value, '$.version') FROM json_each(?)`).run(id, JSON.stringify(files));
  }

  /** A file that goes by its name looks new once it was moved or renamed. It is then the one that is gone from its place. */
  private follow(id: string, files: Entry[]) {
    const { db } = this.ctx;
    const rows = db.prepare("SELECT identity, COALESCE(imported_version, failed_version) AS seen FROM watched_files WHERE watch_id = ?")
      .all(id) as { identity: string; seen: string | null }[];
    const known = new Map(rows.map(row => [row.identity, row.seen]));
    const fresh = files.filter(file => !known.has(file.identity));
    if (!fresh.length) return;
    for (const file of files) known.delete(file.identity);
    const gone = new Map<string, string[]>();
    for (const [key, seen] of known) {
      const kept = seen && lasting(key, seen);
      if (kept) gone.set(kept, [...gone.get(kept) ?? [], key]);
    }
    const move = db.prepare("UPDATE watched_files SET identity = ? WHERE watch_id = ? AND identity = ?");
    db.transaction(() => {
      for (const file of fresh) {
        const kept = lasting(file.identity, file.version), before = kept && gone.get(kept)?.shift();
        if (before) move.run(file.identity, id, before);
      }
    }, "immediate")();
  }

  /**
   * An earlier Scarlet saved numbers for what is on a drive where they don't last. Go by names from here on, and count
   * what can't be told apart as known, so nothing is added a second time.
   */
  private saveByName(id: string, files: Entry[]) {
    const { db } = this.ctx;
    // A file can be there under several numbers. One it was added under comes before one it failed under.
    const known = db.prepare("SELECT * FROM watched_files WHERE watch_id = ? ORDER BY failed_version IS NOT NULL").all(id) as
      { identity: string; failed_version: string | null; media_id: string | null; imported_version: string | null }[];
    db.prepare("DELETE FROM watched_files WHERE watch_id = ?").run(id);
    const keep = db.prepare("INSERT OR IGNORE INTO watched_files(watch_id, identity, failed_version, media_id, imported_version) VALUES (?, ?, ?, ?, ?)");
    // What was there when the folder was chosen was saved without its name, so it goes by when it was made.
    const before = new Set<string>();
    for (const file of known) {
      const [device, , born] = JSON.parse(file.identity) as string[];
      const saved = file.imported_version ?? file.failed_version;
      if (!saved) { before.add(born!); continue; }
      const changed = JSON.parse(saved)[3];
      keep.run(id, byName(device!, BigInt(born === "0" ? changed : born), saved), file.failed_version, file.media_id, file.imported_version);
    }
    this.remember(id, files.filter(file => before.has("0") || before.has(JSON.parse(file.identity)[2])));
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
      const scan = this.scans.get(watch.id) ?? { pending: new Map<string, number>(), full: new Map<string, string>(), nextCheck: 0 };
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
        if (scan.full.size) error = FULL;
      } catch (e) {
        scan.pending.clear();
        scan.full.clear();
        scan.directoryStamp = undefined;
        // Another card's ID is kept while that card is in. One that couldn't be read, or of a card that is out, is read
        // again.
        if (!(e instanceof HttpError && scan.connected?.id)) scan.connected = undefined;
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
    const { key, stamp, drive, id, byNumber } = await recognize(watch, scan);
    if (id && !watch.drive_id) {
      this.ctx.db.prepare("UPDATE watched_folders SET drive_id = ? WHERE id = ?").run(id, watch.id);
      watch.drive_id = id;
    }
    // Takes that wait for space aren't due until they are tried again.
    const due = [...scan.pending.values()].some(since => at - since >= POLL_MS);
    if (scan.directoryStamp === stamp && !due && (scan.fullScanAt ?? 0) > at && await foldersUnchanged(scan.directories, signal)) return;
    check();
    const { files, directories } = await children(watch.folder, signal, !!watch.recursive, this.ctx.paths.root, drive);
    scan.directories = directories;
    await recognize(watch, scan);
    check();
    if (key !== watch.identity) {
      this.ctx.db.transaction(() => {
        if (byNumber) this.saveByName(watch.id, files);
        this.ctx.db.prepare("UPDATE watched_folders SET identity = ? WHERE id = ?").run(key, watch.id);
      }, "immediate")();
      watch.identity = key;
    }
    // Nothing recorded what the subfolders it left out already held, and the editor was told existing files are ignored.
    if (watch.recursive && watch.recursive !== EVERY_SUBFOLDER) this.ctx.db.transaction(() => {
      this.remember(watch.id, files.filter(file => shownFolders(file.name).length < file.name.split(sep).length - 1));
      this.ctx.db.prepare("UPDATE watched_folders SET recursive = ? WHERE id = ?").run(EVERY_SUBFOLDER, watch.id);
    }, "immediate")();
    if (drive.unnumbered) this.follow(watch.id, files);
    scan.directoryStamp = stamp;
    scan.fullScanAt = at + 60_000;
    const waiting = new Map<string, number>(), full = new Map<string, string>();
    let attempts = 0, tooLarge = Infinity;
    let seen: Map<string, string | null> | undefined;
    for (const file of files) {
      seen ??= this.seenByIdentity(watch.id);
      if (fileSeen(seen, file)) continue;
      const key = file.identity + file.version;
      const since = scan.pending.get(key) ?? at;
      // Two observations separated by a full quiet interval, including after a restart or a failed drive check.
      if (at - since < POLL_MS || attempts >= 4) {
        waiting.set(key, since);
        if (scan.full.has(key)) full.set(key, basename(file.name));
        continue;
      }
      if (file.size < tooLarge) {
        check();
        try {
          try {
            await this.import(watch, file, scan, drive, signal, check);
          } finally {
            seen = undefined;
          }
          attempts++;
          if (!this.seen(watch.id, file)) scan.directoryStamp = undefined;
          continue;
        } catch (error) {
          if (!isOutOfDiskError(error)) throw error;
          tooLarge = file.size;
        }
      }
      // A larger one won't fit either, but a smaller one may. This one is tried again in half a minute.
      waiting.set(key, at + 30_000 - POLL_MS);
      full.set(key, basename(file.name));
    }
    scan.pending = waiting;
    scan.full = full;
  }

  private seenByIdentity(id: string) {
    const rows = this.ctx.db.prepare("SELECT identity, failed_version FROM watched_files WHERE watch_id = ?")
      .all(id) as { identity: string; failed_version: string | null }[];
    const map = new Map<string, string | null>();
    for (const row of rows) map.set(row.identity, row.failed_version);
    return map;
  }

  private seen(id: string, file: Entry) {
    const row = this.ctx.db.prepare("SELECT failed_version FROM watched_files WHERE watch_id = ? AND identity = ?")
      .get(id, file.identity) as { failed_version: string | null } | undefined;
    return row && (!row.failed_version || row.failed_version === file.version);
  }

  private async import(watch: Row, entry: Entry, scan: Scan, drive: Drive, signal: AbortSignal, check: () => void) {
    const { ctx } = this;
    const path = join(watch.folder, entry.name);
    const unchanged = async () => {
      const info = await lstat(path, { bigint: true }).catch(() => undefined);
      return info?.isFile() && info.nlink === 1n &&
        identity(info, entry.name, drive) === entry.identity && version(info, entry.name) === entry.version;
    };
    let result: WatchedFileResult;
    try {
      const original = await fileIdentity(path);
      if (!await unchanged()) return;
      const file = checkedFile(original, () => {
        check();
        // After an earlier failure, Scarlet can start to read this take again while it is on its way in as a new one.
        if (this.seen(watch.id, entry)) throw forbidden("This file is in the project already.");
      });
      const verify = async (linkedPath?: string) => {
        check();
        await recognize(watch, scan);
        await file.verify(linkedPath);
        if (!await unchanged()) throw forbidden("The file changed during import.");
        check();
      };
      const user = localUser(ctx);
      const destination = [watch.media_folder, ...shownFolders(entry.name)].filter(Boolean).join("/");
      const { media } = await importApprovedMedia(ctx, { id: watch.project_id }, { ...file, verify }, user.id,
        { by: "human", name: user.name, createdAt: now() }, signal, destination ? MediaFolderPath.parse(destination) : undefined);
      result = { name: basename(entry.name), at: Date.now(), mediaId: media.id, ...(media.status === "failed" && { error: FAILED }) };
    } catch (error) {
      check();
      await recognize(watch, scan);
      // The exporter resumed writing or replaced the file during ingest. Let the next poll start the quiet interval again.
      if (!await unchanged()) return;
      // Nothing about the file can cure a full disk, so it isn't marked as failed. The folder says so and tries again.
      if (isOutOfDiskError(error)) throw error;
      result = { name: basename(entry.name), at: Date.now(), error: FAILED };
    }
    ctx.db.transaction(() => {
      check();
      if (this.seen(watch.id, entry)) return;
      // Background ingest may already have published its failure while the import was returning.
      if (result.mediaId && ctx.repos.projects.getMedia(result.mediaId)?.status === "failed") result.error = FAILED;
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
