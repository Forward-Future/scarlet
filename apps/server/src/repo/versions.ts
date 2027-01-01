import { Author, readBeside, settle, shareUnchanged, Timeline, timelineDuration, type Clip } from "@scarlet/timeline";
import type { VersionSummary } from "@scarlet/shared";
import type { Db } from "../db.js";

export interface VersionRow {
  version: string;
  projectId: string;
  parent: string | null;
  timeline: Timeline;
  author?: Author;
  changeId: string | null;
  description?: string;
  createdAt: string;
}

interface Raw {
  version: string;
  project_id: string;
  parent: string | null;
  json: string;
  author: string | null;
  change_id: string | null;
  description: string | null;
  created_at: string;
}

const toRow = (r: Raw, timeline: Timeline): VersionRow => ({
  version: r.version,
  projectId: r.project_id,
  parent: r.parent,
  timeline,
  author: r.author ? Author.parse(JSON.parse(r.author)) : undefined,
  changeId: r.change_id,
  description: r.description ?? undefined,
  createdAt: r.created_at,
});

/** Immutable, content-addressed timeline versions. */
export class VersionsRepo {
  // A committed version never changes, apart from the edit that made it being named once (setChangeId), so a version
  // read before is kept validated and found again with a look at its key alone. Only committed reads are kept, and
  // each one returns a copy of its own, as the caller may change it. A purge or another engine's restore that takes
  // the row away is seen by that look.
  private static readonly budget = 64 * 1024 * 1024;
  // A version larger than a quarter of the budget would push out most of the others.
  private static readonly entryLimit = VersionsRepo.budget / 4;
  private static readonly entries = 256;
  private readonly validated = new Map<string, { json: string; row: Omit<VersionRow, "timeline">; bytes: number }>();
  private cachedBytes = 0;

  constructor(private readonly db: Db) {}

  private forget(key: string) {
    const entry = this.validated.get(key);
    if (!entry) return;
    this.validated.delete(key);
    this.cachedBytes -= entry.bytes;
  }

  private remember(key: string, row: VersionRow, json: string) {
    const { timeline: _timeline, ...rest } = row;
    // JavaScript strings take up to two bytes a character.
    const bytes = (key.length + json.length) * 2;
    if (bytes > VersionsRepo.entryLimit) return;
    // The caller can still edit its copy of the author after this version has been stored.
    if (rest.author) rest.author = { ...rest.author };
    this.db.afterCommit(() => {
      this.forget(key);
      this.validated.set(key, { json, row: rest, bytes });
      this.cachedBytes += bytes;
      for (const [oldKey] of this.validated) {
        if (this.cachedBytes <= VersionsRepo.budget && this.validated.size <= VersionsRepo.entries) break;
        this.forget(oldKey);
      }
    });
  }

  /** Size already known from validation. An uncached or oversized version gets no extra space in dependent caches. */
  cachedSize(projectId: string, version: string): number | undefined {
    return this.validated.get(JSON.stringify([projectId, version]))?.bytes;
  }

  /** With `priorOf`, for a reader that never changes the timeline: its clips can be those of the version that gives. */
  get(projectId: string, version: string, priorOf?: (parent: string | null) => Timeline | undefined): VersionRow | null {
    const found = this.read(projectId, version, priorOf);
    if (!found) return null;
    return found.cached ? { ...found.row, timeline: JSON.parse(found.json) as Timeline } : found.row;
  }

  /** The same validated timeline as get(), ready to send without decoding and encoding every clip again. */
  timelineJson(projectId: string, version: string): string | null {
    const found = this.read(projectId, version);
    if (!found) return null;
    if (found.cached) return found.json;
    return found.json ?? JSON.stringify(found.row.timeline);
  }

  private read(projectId: string, version: string, priorOf?: (parent: string | null) => Timeline | undefined) {
    const key = JSON.stringify([projectId, version]);
    const cached = this.validated.get(key);
    if (cached) {
      // The edit that made a version can be named after it was read. Until it is, that column is read again.
      const found = (cached.row.changeId === null
        ? this.db.indexed("SELECT change_id FROM timeline_versions INDEXED BY timeline_versions_meta WHERE project_id = ? AND version = ?", s => s.get(projectId, version))
        : this.db.prepare("SELECT 1 FROM timeline_versions WHERE project_id = ? AND version = ?").get(projectId, version)) as
        { change_id?: string | null } | undefined;
      if (found) {
        this.validated.delete(key);
        this.validated.set(key, cached);
        const { author, ...row } = cached.row;
        return { cached: true as const, json: cached.json,
          row: { ...row, author: author && { ...author }, changeId: cached.row.changeId ?? found.change_id ?? null } };
      }
      this.forget(key);
      return null;
    }
    const raw = this.db
      .prepare("SELECT * FROM timeline_versions WHERE project_id = ? AND version = ?")
      .get(projectId, version) as Raw | undefined;
    if (!raw) return null;
    const saved: unknown = JSON.parse(raw.json);
    const { timeline, unchanged } = priorOf ? readBeside(saved, priorOf(raw.parent)) : { timeline: Timeline.parse(saved), unchanged: false };
    const row = toRow(raw, timeline);
    // Legacy versions can acquire defaults during validation. Never send their unparsed database text.
    const json = raw.json.length * 2 > VersionsRepo.entryLimit ? undefined : unchanged ? raw.json : JSON.stringify(timeline);
    if (json !== undefined) this.remember(key, row, json);
    return { cached: false as const, row, json };
  }

  /** Older versions have no stored duration; only those need the full timeline to calculate it. */
  duration(projectId: string, version: string): number | undefined {
    const row = this.db.indexed("SELECT duration FROM timeline_versions INDEXED BY timeline_versions_meta WHERE project_id = ? AND version = ?",
      s => s.get(projectId, version)) as { duration: number | null } | undefined;
    if (!row) return;
    if (row.duration !== null) return row.duration;
    const saved = this.get(projectId, version);
    return saved ? timelineDuration(saved.timeline) : undefined;
  }

  exists(projectId: string, version: string): boolean {
    return !!this.db
      .prepare("SELECT 1 FROM timeline_versions WHERE project_id = ? AND version = ?")
      .get(projectId, version);
  }

  /** Every version of the project still in the library. */
  ids(projectId: string): ReadonlySet<string> {
    const rows = this.db.indexed("SELECT version FROM timeline_versions INDEXED BY timeline_versions_meta WHERE project_id = ?",
      s => s.all(projectId)) as { version: string }[];
    return new Set(rows.map(r => r.version));
  }

  /** Whether any version of the project names this file: the working video, one in its history, or one still proposed. */
  versionUsingMedia(projectId: string, mediaId: string) {
    const row = this.db
      .prepare("SELECT version FROM timeline_versions WHERE project_id = ? AND instr(json, ?) LIMIT 1")
      .get(projectId, JSON.stringify(mediaId)) as { version: string } | undefined;
    return row?.version;
  }

  insert(row: VersionRow, validated = false): VersionRow {
    const json = JSON.stringify(row.timeline);
    const result = this.db
      .prepare(
        `INSERT INTO timeline_versions (version, project_id, parent, json, author, change_id, description, created_at, timeline_name, duration)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(project_id, version) DO NOTHING`,
      )
      .run(
        row.version,
        row.projectId,
        row.parent,
        json,
        row.author ? JSON.stringify(row.author) : null,
        row.changeId,
        row.description ?? null,
        row.createdAt,
        row.timeline.name,
        timelineDuration(row.timeline),
      );
    if (!result.changes) return this.get(row.projectId, row.version)!;
    if (validated) this.remember(JSON.stringify([row.projectId, row.version]), row, json);
    return row;
  }

  setChangeId(projectId: string, version: string, changeId: string) {
    this.db
      .prepare("UPDATE timeline_versions SET change_id = ? WHERE project_id = ? AND version = ? AND change_id IS NULL")
      .run(changeId, projectId, version);
  }

  // Both read only the small fields of a version, from timeline_versions_meta, never its timeline. Only an edit that
  // undid a version is joined, from changes_reverts, so the other edits' documents aren't parsed for a field they lack.
  links(projectId: string) {
    return this.db.indexed(`SELECT v.version, v.parent, v.change_id AS changeId, v.description, v.created_at AS createdAt,
      json_extract(c.json, '$.revertsVersion') AS revertsVersion
      FROM timeline_versions v INDEXED BY timeline_versions_meta
      LEFT JOIN changes c INDEXED BY changes_reverts ON c.id = v.change_id AND json_extract(c.json, '$.revertsVersion') IS NOT NULL
      WHERE v.project_id = ?`, s => s.all(projectId)) as Array<{ version: string; parent: string | null; changeId: string | null; description?: string; createdAt: string; revertsVersion?: string }>;
  }

  summaries(projectId: string, head: string | null): VersionSummary[] {
    const rows = this.db.indexed(`SELECT v.version, v.parent, v.author, v.change_id, v.description, v.created_at, v.timeline_name, v.duration,
      json_extract(c.json, '$.revertsVersion') AS reverts_version
      FROM timeline_versions v INDEXED BY timeline_versions_meta
      LEFT JOIN changes c INDEXED BY changes_reverts ON c.id = v.change_id AND json_extract(c.json, '$.revertsVersion') IS NOT NULL
      WHERE v.project_id = ? ORDER BY v.created_at DESC, v.rowid DESC`, s => s.all(projectId)) as Array<
      Omit<Raw, "json" | "project_id"> & { timeline_name: string | null; duration: number | null; reverts_version: string | null }
    >;
    const legacy = rows.filter(r => r.duration === null || r.timeline_name === null);
    if (legacy.length) this.db.transaction(() => {
      const save = this.db.prepare("UPDATE timeline_versions SET timeline_name = ?, duration = ? WHERE project_id = ? AND version = ?");
      for (const row of legacy) {
        const timeline = this.get(projectId, row.version)!.timeline;
        row.timeline_name = timeline.name;
        row.duration = timelineDuration(timeline);
        save.run(row.timeline_name, row.duration, projectId, row.version);
      }
    }, "immediate")();
    return rows.map(r => ({
      revertsVersion: r.reverts_version ?? undefined, version: r.version, parent: r.parent, name: r.timeline_name!, duration: r.duration!,
      author: r.author ? Author.parse(JSON.parse(r.author)) : undefined, changeId: r.change_id,
      description: r.description ?? undefined, createdAt: r.created_at, isHead: r.version === head,
    }));
  }
}

// After every save the edits list, the library's count, a prompt and each check read a project's history again. Its
// versions stay decoded between them on one budget, so what one reader worked out about a version (`reading`) serves
// the others. Only a committed version is kept, so a rollback never leaves one behind, and each reader looks up which
// are still in the library, so a purge or another engine's restore takes one away. A 23-minute edit's 162 versions took
// 15 MiB, and grew by a third with 60 more cuts.
const SHARED_BYTES = 64 * 1024 * 1024;
/** A version whose text is longer than this is decoded for each reader. */
const LARGEST_SHARED = 8 * 1024 * 1024;
const SHARED_VERSIONS = 1024;
/** What a version holds for each of its clips besides the clip: its place in the lists, and in what was read of it. */
const SLOT = 64;
/** The versions read last stay whatever goes: a reader comes back to the few around the one it is on. */
const AT_HAND = 8;
/** How many versions no longer kept have their last read remembered. */
const GONE_KEPT = 8192;
type Entry = { projectId: string; timeline: Timeline; bytes: number; used: number };
/**
 * `entries` is in the order they were last read. `held` counts the kept versions each clip is in: whichever of them goes,
 * the clip takes up its room until the last one has. `gone` has when a version no longer kept was last read.
 */
type Shared = { bytes: number; reads: number; entries: Map<string, Entry>; held: Map<Clip, { versions: number; bytes: number }>; gone: Map<string, number>; latest: Map<string, string> };
const pools = new WeakMap<object, Shared>();

function drop(pool: Shared, key: string) {
  const entry = pool.entries.get(key);
  if (!entry) return;
  pool.entries.delete(key);
  pool.bytes -= entry.bytes;
  for (const track of entry.timeline.tracks) for (const clip of track.clips) {
    const held = pool.held.get(clip)!;
    if (--held.versions) continue;
    pool.held.delete(clip);
    pool.bytes -= held.bytes;
  }
}

function keep(pool: Shared, key: string, projectId: string, timeline: Timeline, size: number) {
  const clips = timeline.tracks.reduce((n, track) => n + track.clips.length, 0);
  const bytes = SLOT * (clips + 64) + (clips ? 0 : size);
  pool.entries.set(key, { projectId, timeline, bytes, used: ++pool.reads });
  pool.bytes += bytes;
  for (const track of timeline.tracks) for (const clip of track.clips) {
    const held = pool.held.get(clip);
    if (held) held.versions++;
    else {
      pool.held.set(clip, { versions: 1, bytes: size / clips });
      pool.bytes += size / clips;
    }
  }
}

/**
 * Make room for `key`, just read. Another project's versions go first, the one read longest ago before the others.
 * Readers walk a history in the same order each time, so in one that doesn't fit whole, the version read longest ago is
 * the next to be read: letting that one go would have every reader decode the whole history. One that comes back after
 * longer than any kept has waited is part of such a walk, and takes the place of one the walk has just passed. One
 * that is new, or was read more recently than that, is what readers are on now, and takes the oldest's.
 */
function makeRoom(pool: Shared, key: string, projectId: string) {
  const { entries, gone } = pool, before = gone.get(key);
  gone.delete(key);
  while (pool.bytes > SHARED_BYTES || entries.size > SHARED_VERSIONS) {
    let out: string | undefined;
    for (const [other, entry] of entries) if (entry.projectId !== projectId) {
      out = other;
      break;
    }
    if (out === undefined) {
      const [oldest, entry] = entries.entries().next().value!;
      const walking = before !== undefined && before < entry.used;
      out = walking ? [...entries.keys()].at(-1 - AT_HAND) ?? oldest : oldest;
    }
    gone.set(out, entries.get(out)!.used);
    drop(pool, out);
  }
  for (const oldest of gone.keys()) {
    if (gone.size <= GONE_KEPT) break;
    gone.delete(oldest);
  }
}

/** Reads a project's versions, each the one every such reader shares: never change one. `get` gives a copy to change. */
export function sharedVersions(versions: Pick<VersionsRepo, "get" | "cachedSize" | "ids" | "exists">, projectId: string): (version: string) => Timeline | undefined {
  let pool = pools.get(versions);
  if (!pool) pools.set(versions, pool = { bytes: 0, reads: 0, entries: new Map(), held: new Map(), gone: new Map(), latest: new Map() });
  const { entries, latest } = pool;
  let present: ReadonlySet<string> | undefined;
  const keyOf = (version: string) => JSON.stringify([projectId, version]);
  // Most clips are written as in the version before, or in the last one read, which is counted with them.
  const priorOf = (parent: string | null) => ((parent ? entries.get(keyOf(parent)) : undefined) ?? entries.get(latest.get(projectId) ?? ""))?.timeline;
  return version => {
    const key = keyOf(version);
    const hit = entries.get(key);
    if (hit) {
      present ??= versions.ids(projectId);
      // One saved since this reader began isn't in that list yet.
      if (present.has(version) || versions.exists(projectId, version)) {
        entries.delete(key);
        hit.used = ++pool.reads;
        entries.set(key, hit);
        return hit.timeline;
      }
      drop(pool, key);
    }
    const row = versions.get(projectId, version, priorOf);
    if (!row) return undefined;
    // VersionsRepo accounts for UTF-16 JSON and its key. Skip oversized and uncommitted
    // versions. Bound tiny entries too, since each has object overhead outside the JSON.
    const size = versions.cachedSize(projectId, version);
    if (!size || size > LARGEST_SHARED) return row.timeline;
    const { timeline } = shareUnchanged(priorOf(row.parent), row.timeline);
    keep(pool, key, projectId, settle(timeline), size);
    latest.set(projectId, key);
    makeRoom(pool, key, projectId);
    return timeline;
  };
}
