import { aspectSize, ChatModel, MediaAsset, Project, ProjectSettings, StyleGuide, Timeline, timelineDuration, type Change, type Note } from "@scarlet/timeline";
import { buildThreads, countReviewDecisions, filterBranchReview, mayHaveFlaggedEdits, type ProjectSummary, type ReviewDecisionOptions, type Task, type Thread } from "@scarlet/shared";
import { now, type Db } from "../db.js";
import type { JsonStore } from "./store.js";
import type { VersionsRepo } from "./versions.js";

type MediaStatus = "ingesting" | "ready" | "failed";

/** MediaAsset plus server-side ingest status (returned by the media routes). */
export type MediaWithStatus = MediaAsset & { status: MediaStatus; error?: string };

interface ProjectRow {
  row_revision?: number;
  completed_threads: string;
  style_guide?: string | null;
  chat_model: string | null;
  media_paused: number;
  editing_paused: number;
  archived: number;
  branch: string;
  branch_id?: string;
  id: string;
  name: string;
  settings: string;
  head: string | null;
  created_at: string;
  updated_at: string;
}

interface MediaRow {
  id: string;
  project_id: string;
  status: MediaStatus;
  error: string | null;
  json: string;
  created_at: string;
}

export class ProjectsRepo {
  private readonly reviewCounts = new Map<string, { revision: number; branch: string; head: string | null; count: number }>();
  private readonly builtThreads = new Map<string, { revision: number; threads: readonly Thread[] }>();
  constructor(private readonly db: Db, private readonly review: { changes: JsonStore<Change>; tasks: JsonStore<Task>; notes: JsonStore<Note>; versions?: VersionsRepo }) {}

  /**
   * The project's requests as its chat groups them. One thread is found only by linking every edit, request and note
   * of the project, so the list is kept until one of them changes: review_revision counts those writes, made by any
   * engine. The threads are shared between readers, which don't change them.
   */
  threads(projectId: string): readonly Thread[] {
    const read = () => {
      const row = this.db.prepare("SELECT review_revision AS revision FROM projects WHERE id = ?").get(projectId) as { revision: number } | undefined;
      const cached = this.builtThreads.get(projectId);
      if (row && cached?.revision === row.revision) {
        this.builtThreads.delete(projectId);
        this.builtThreads.set(projectId, cached);
        return cached.threads;
      }
      const threads = buildThreads({
        changes: this.review.changes.select("project_id = ?", [projectId]),
        tasks: this.review.tasks.select("project_id = ? AND kind != 'transcribe'", [projectId]),
        notes: this.review.notes.select("project_id = ? AND json_extract(json, '$.changeId') IS NOT NULL", [projectId]),
      });
      // What a transaction read is kept only once it commits: one that rolls back takes its writes, and their count, with it.
      if (row) this.db.afterCommit(() => {
        this.builtThreads.delete(projectId);
        this.builtThreads.set(projectId, { revision: row.revision, threads });
        if (this.builtThreads.size > 8) this.builtThreads.delete(this.builtThreads.keys().next().value!);
      });
      return threads;
    };
    // The count and the rows it counts are read in one snapshot.
    return this.db.inTransaction ? read() : this.db.transaction(read)();
  }

  private reviewCount(project: Omit<Project, "media">, revision: number, hasPendingTask: boolean): number {
    const { id: projectId, branch = "main", head } = project;
    const cached = this.reviewCounts.get(projectId);
    if (cached && cached.revision === revision && cached.branch === branch && cached.head === head) return cached.count;
    const remember = (count: number) => {
      this.db.afterCommit(() => this.reviewCounts.set(projectId, { revision, branch, head, count }));
      return count;
    };
    const changes = this.review.changes.select("project_id = ?", [projectId], "created_at DESC");
    // A finished project with no proposal or flagged edit needs none of its old requests or notes.
    if (!hasPendingTask && !changes.some(c => c.state === "ready") && !mayHaveFlaggedEdits(changes)) return remember(0);
    const tasks = this.review.tasks.select("project_id = ? AND kind != 'transcribe'", [projectId], "created_at DESC");
    const notes = this.review.notes.select("project_id = ? AND json_extract(json, '$.changeId') IS NOT NULL", [projectId]);
    // A flag on another branch should not make the library load this branch's timeline.
    const scoped = filterBranchReview({ changes, tasks, notes }, branch);
    let options: ReviewDecisionOptions | undefined;
    if (head && this.review.versions && mayHaveFlaggedEdits(scoped.changes)) {
      const headTimeline = this.review.versions.get(projectId, head)?.timeline;
      if (headTimeline) {
        const versions = this.review.versions;
        // Consecutive requests often share a version. Keep the previous before/after pair while
        // reading the next version, without holding the entire decoded history in memory.
        const recent = new Map<string, Timeline>();
        options = {
          head: headTimeline,
          links: versions.links(projectId),
          readVersion: version => {
            const known = recent.get(version);
            if (known) return known;
            const timeline = versions.get(projectId, version)?.timeline;
            if (timeline) {
              recent.set(version, timeline);
              if (recent.size > 3) recent.delete(recent.keys().next().value!);
            }
            return timeline;
          },
          fps: project.settings.fps,
          media: this.listMedia(projectId),
        };
      }
    }
    return remember(countReviewDecisions(scoped, project.completedThreads, options));
  }

  /** A head saved before versions kept their length has none stored: it is worked out from its timeline, once, and kept. */
  private headDuration(projectId: string, head: string): number | undefined {
    const version = this.db.prepare("SELECT json FROM timeline_versions WHERE project_id = ? AND version = ?").get(projectId, head) as { json: string } | undefined;
    if (!version) return undefined;
    const duration = timelineDuration(Timeline.parse(JSON.parse(version.json)));
    this.db.prepare("UPDATE timeline_versions SET duration = ? WHERE project_id = ? AND version = ?").run(duration, projectId, head);
    return duration;
  }

  withMedia(header: Omit<Project, "media">): Project {
    return {
      ...header,
      media: this.listMedia(header.id).map(({ status: _s, error: _e, ...asset }) => asset),
    };
  }

  header(id: string) {
    const row = this.db.prepare(`SELECT p.*, b.branch_id FROM projects p
      LEFT JOIN cut_branches b ON b.project_id = p.id AND b.name = p.branch WHERE p.id = ? AND p.deleted_at IS NULL`).get(id) as ProjectRow | undefined;
    return row ? projectHeader(row) : null;
  }

  get(id: string): Project | null {
    const header = this.header(id);
    return header ? this.withMedia(header) : null;
  }

  /** Move to the trash (kept TRASH_DAYS, then purged). */
  softDelete(id: string) {
    this.reviewCounts.delete(id);
    this.builtThreads.delete(id);
    this.db.prepare("UPDATE projects SET deleted_at = ? WHERE id = ?").run(now(), id);
  }

  /** Back from the trash as it went in: restoring is not an edit, so "Last edited" stays where it was. */
  restore(id: string) {
    this.db.prepare("UPDATE projects SET deleted_at = NULL, archived = 0 WHERE id = ?").run(id);
  }

  listDeleted(): Array<{ id: string; name: string; updatedAt: string; deletedAt: string }> {
    return (this.db.prepare("SELECT id, name, updated_at, deleted_at FROM projects WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC").all() as Array<{ id: string; name: string; updated_at: string; deleted_at: string }>).map((r) => ({
      id: r.id,
      name: r.name,
      updatedAt: r.updated_at,
      deletedAt: r.deleted_at,
    }));
  }

  insert(project: Project, formatSet = false): Project {
    const p = Project.parse(project);
    const ts = now();
    this.db
      .prepare(
        `INSERT INTO projects (id, name, settings, head, archived, created_at, updated_at, format_set, chat_model)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(p.id, p.name, JSON.stringify(p.settings), p.head, Number(p.archived ?? false), p.createdAt ?? ts, p.updatedAt ?? ts, Number(formatSet),
        p.chatModel ? JSON.stringify(p.chatModel) : null);
    return this.get(p.id)!;
  }

  /** Older engines leave this unset. Their saved settings and footage establish whether a fresh import can match. */
  formatSet(id: string, resumingMatch = false): boolean {
    const row = this.db.prepare("SELECT format_set FROM projects WHERE id = ?").get(id) as { format_set: number | null };
    if (row.format_set !== null) return !!row.format_set;
    const chosen = this.db.prepare(`SELECT 1 FROM activity WHERE project_id = ? AND type = 'project.updated'
      AND json_type(json, '$.data.settings') = 'object' LIMIT 1`).get(id);
    if (chosen || resumingMatch) return !!chosen;
    return !!this.db.prepare(`SELECT 1 FROM media WHERE project_id = ? AND json_extract(json, '$.kind') = 'video'
      AND json_extract(json, '$.width') > 0 AND json_extract(json, '$.height') > 0 LIMIT 1`).get(id);
  }

  /**
   * Update project metadata. Only a new head or a change to the video format moves "Last edited".
   */
  update(id: string, patch: { chatModel?: ChatModel | null; mediaPaused?: boolean; name?: string; archived?: boolean; settings?: Partial<ProjectSettings>; head?: string | null }): Project {
    const row = this.db.prepare("SELECT * FROM projects WHERE id = ?").get(id) as ProjectRow | undefined;
    if (!row) throw new Error(`project ${id} not found`);
    const before = ProjectSettings.parse(JSON.parse(row.settings));
    const patchSettings = patch.settings ?? {};
    const inferred = patchSettings.aspect && patchSettings.width === undefined && patchSettings.height === undefined
      ? aspectSize(patchSettings.aspect, before)
      : undefined;
    const settings = ProjectSettings.parse({ ...before, ...patchSettings, ...inferred });
    const edited = (patch.head !== undefined && patch.head !== row.head) || JSON.stringify(settings) !== JSON.stringify(before);
    this.db
      .prepare(
        `UPDATE projects SET name = coalesce(?, name), settings = coalesce(?, settings),
           head = CASE WHEN ? THEN ? ELSE head END, archived = coalesce(?, archived), media_paused = coalesce(?, media_paused),
           chat_model = CASE WHEN ? THEN ? ELSE chat_model END,
           format_set = CASE WHEN ? THEN 1 ELSE format_set END, updated_at = CASE WHEN ? THEN ? ELSE updated_at END WHERE id = ?`,
      )
      .run(
        patch.name ?? null,
        patch.settings ? JSON.stringify(settings) : null,
        Number(patch.head !== undefined), patch.head ?? null,
        patch.archived === undefined ? null : Number(patch.archived),
        patch.mediaPaused === undefined ? null : Number(patch.mediaPaused),
        Number(patch.chatModel !== undefined), patch.chatModel ? JSON.stringify(ChatModel.parse(patch.chatModel)) : null,
        Number(patch.settings !== undefined || !!patch.head), Number(edited), now(),
        id,
      );
    return this.get(id)!;
  }

  /** The project's one style guide, replacing any before it; undefined removes it. */
  saveStyleGuide(id: string, guide: StyleGuide | undefined) {
    this.db.prepare("UPDATE projects SET style_guide = ? WHERE id = ?").run(guide ? JSON.stringify(StyleGuide.parse(guide)) : null, id);
  }

  saveCompletedThreads(id: string, threads: Record<string, string>) {
    this.db.prepare("UPDATE projects SET completed_threads = ?, review_revision = review_revision + 1 WHERE id = ?").run(JSON.stringify(threads), id);
  }

  setEditingPaused(id: string, paused: boolean) {
    this.db.prepare("UPDATE projects SET editing_paused = ?, row_revision = row_revision + 1 WHERE id = ? AND editing_paused != ?").run(paused, id, paused);
  }

  /** Repair a missing head only if another engine hasn't set a new one since the read. */
  initializeHead(id: string, expected: string | null, version: string): void {
    this.db.prepare("UPDATE projects SET head = ?, updated_at = ? WHERE id = ? AND head IS ? AND deleted_at IS NULL")
      .run(version, now(), id, expected);
  }

  touch(id: string) {
    this.db.prepare("UPDATE projects SET updated_at = ? WHERE id = ?").run(now(), id);
  }

  remove(id: string) {
    this.reviewCounts.delete(id);
    this.builtThreads.delete(id);
    this.db.prepare("DELETE FROM projects WHERE id = ?").run(id);
  }

  summaries(id?: string): ProjectSummary[] {
    const rows = this.db.indexed(`SELECT p.*, poster.id AS poster_id, json_extract(poster.json, '$.duration') AS poster_duration,
        (SELECT count(*) FROM media WHERE project_id = p.id) AS media_count,
        (SELECT duration FROM timeline_versions INDEXED BY timeline_versions_meta WHERE project_id = p.id AND version = p.head) AS head_duration,
        EXISTS(SELECT 1 FROM changes WHERE project_id = p.id AND state IN ('ready','approved')) AS has_changes,
        EXISTS(SELECT 1 FROM tasks
          WHERE project_id = p.id AND kind != 'transcribe' AND state IN ('claimed','running','waiting_for_user','queued')) AS pending_task,
        (SELECT count(*) FROM notes WHERE project_id = p.id AND state IN ('open','in_progress')) AS open_notes
      FROM projects p
      LEFT JOIN media poster ON poster.rowid = (
        SELECT rowid FROM media WHERE project_id = p.id AND json_extract(json, '$.kind') = 'video' ORDER BY created_at, rowid LIMIT 1
      ) WHERE p.deleted_at IS NULL ${id === undefined ? "" : "AND p.id = ?"} ORDER BY p.updated_at DESC`,
      s => s.all(...(id === undefined ? [] : [id]))) as Array<ProjectRow & {
        poster_id: string | null; poster_duration: number | null; media_count: number; head_duration: number | null;
        has_changes: number; pending_task: number; open_notes: number; review_revision: number;
      }>;
    // Nothing waits on the editor without a ready or approved change (for open calls, suggestions, flagged edits, or
    // to-do markers), a question, or a request still to run (a pass with one cut sent back keeps its other calls open
    // while that revision is). Only then is the project read.
    // The task states are listed as the tasks_thread_pending index lists them, so that lookup uses it.
    return rows.map(row => {
      const header = projectHeader(row, false);
      return {
        ...header, mediaCount: row.media_count,
        pendingChanges: row.has_changes || row.pending_task ? this.reviewCount(header, row.review_revision, !!row.pending_task) : 0,
        openNotes: row.open_notes,
        poster: row.poster_id ? { mediaId: row.poster_id, time: Math.min(2, (row.poster_duration ?? 4) / 2) } : null,
        duration: row.head_duration ?? (row.head ? this.headDuration(row.id, row.head) : undefined),
      };
    });
  }

  // -- media -----------------------------------------------------------------

  private rowToMedia(r: MediaRow): MediaWithStatus {
    // Files on disk are named by this id, so it is the row's own, never one written inside its JSON.
    const asset = MediaAsset.parse(JSON.parse(r.json));
    return { ...asset, id: r.id, addedAt: asset.chosenAt ?? r.created_at, status: r.status, error: r.error ?? undefined };
  }

  listMedia(projectId: string): MediaWithStatus[] {
    const rows = this.db.prepare("SELECT * FROM media WHERE project_id = ? ORDER BY created_at ASC").all(projectId) as MediaRow[];
    return rows.map((r) => this.rowToMedia(r));
  }

  importedMedia(projectId: string, importId: string): MediaWithStatus | null {
    const row = this.db.prepare("SELECT * FROM media WHERE project_id = ? AND json_extract(json, '$.importId') = ? LIMIT 1")
      .get(projectId, importId) as MediaRow | undefined;
    return row ? this.rowToMedia(row) : null;
  }

  /** Whether any of these media ids is one of the project's recordings. */
  hasAnyMedia(projectId: string, ids: Iterable<string>): boolean {
    const wanted = [...ids];
    return wanted.length > 0 && !!this.db.prepare(`SELECT 1 FROM json_each(?) wanted JOIN media m
      ON m.id = wanted.value WHERE m.project_id = ? LIMIT 1`).get(JSON.stringify(wanted), projectId);
  }

  /** A render reads original metadata for the sources that can contribute to its window. */
  assets(projectId: string, ids: ReadonlySet<string>): MediaAsset[] {
    if (!ids.size) return [];
    const rows = this.db.prepare(`SELECT m.id, m.json FROM json_each(?) wanted CROSS JOIN media m
      WHERE m.id = wanted.value AND m.project_id = ? ORDER BY m.created_at ASC`).all(JSON.stringify([...ids]), projectId) as { id: string; json: string }[];
    return rows.map(row => {
      const { status: _s, error: _e, ...asset } = MediaAsset.parse(JSON.parse(row.json));
      return { ...asset, id: row.id };
    });
  }

  getMedia(mediaId: string): (MediaWithStatus & { projectId: string }) | null {
    const row = this.db.prepare("SELECT * FROM media WHERE id = ?").get(mediaId) as MediaRow | undefined;
    return row ? { ...this.rowToMedia(row), projectId: row.project_id } : null;
  }

  /** Adding a file to the project is an edit and moves "Last edited". Its import, transcript and labels being saved are not. */
  putMedia(projectId: string, asset: MediaAsset, status: MediaStatus, error?: string): MediaWithStatus {
    // When it was added is its row's, and `missing` is derived from disk at read time, so neither is stored in JSON.
    const { addedAt: _addedAt, missing: _missing, ...parsed } = MediaAsset.parse(asset);
    const added = !this.db.prepare("SELECT 1 FROM media WHERE id = ?").get(parsed.id);
    this.db
      .prepare(
        `INSERT INTO media (id, project_id, status, error, json, created_at, ingest_pid) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET status = excluded.status, error = excluded.error, json = excluded.json,
           ingest_pid = CASE WHEN excluded.status = 'ingesting' THEN media.ingest_pid END`,
      )
      .run(parsed.id, projectId, status, error ?? null, JSON.stringify(parsed), now(), status === "ingesting" ? process.pid : null);
    if (added) this.touch(projectId);
    const row = this.db.prepare("SELECT created_at FROM media WHERE id = ?").get(parsed.id) as { created_at: string };
    return { ...parsed, addedAt: parsed.chosenAt ?? row.created_at, status, error };
  }

  /** Take a file out of its project. Its scan pages and its cache request go with the row; its files are the caller's. */
  removeMedia(mediaId: string) {
    this.db.prepare("DELETE FROM media WHERE id = ?").run(mediaId);
  }
}

const Header = Project.omit({ media: true });
function projectHeader(row: ProjectRow, details = true): Omit<Project, "media"> {
  // Only the open project needs the chat model and the style guide, which can contain a long piece of pasted text.
  return Header.parse({
    ...(details && row.chat_model && { chatModel: JSON.parse(row.chat_model) }),
    ...(details && row.style_guide && { styleGuide: JSON.parse(row.style_guide) }),
    id: row.id, completedThreads: JSON.parse(row.completed_threads), name: row.name, mediaPaused: !!row.media_paused, editingPaused: !!row.editing_paused, archived: Boolean(row.archived), branch: row.branch, branchId: row.branch_id ?? undefined, settings: JSON.parse(row.settings), head: row.head,
    createdAt: row.created_at, updatedAt: row.updated_at, rowRevision: row.row_revision });
}
