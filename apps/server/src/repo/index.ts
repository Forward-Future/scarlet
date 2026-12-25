import { z } from "zod/v3";
import { ActivityEntry, Learning, LearnSession, QuickAction, Render, Skill, SkillVersion, StyleGuideRecord, Task, TaskEvent, type QueueTask } from "@scarlet/shared";
import type { PriceLookup } from "./modelPrices.js";
import { Author, Note, Transcript } from "@scarlet/timeline";
import { now, type Db } from "../db.js";
import { JsonStore, ReviewStore } from "./store.js";
import { HostsRepo } from "./hosts.js";
import { UsersRepo } from "./users.js";
import { ChangesRepo } from "./changes.js";
import { ProjectsRepo } from "./projects.js";
import { VersionsRepo } from "./versions.js";
import { SettingsRepo, type DefaultProvider } from "./settings.js";
import { UsageRepo } from "./usage.js";

/** Transcript plus the owning project (for the project_id index column). */
const StoredTranscript = Transcript.extend({ projectId: z.string() });
type StoredTranscript = z.infer<typeof StoredTranscript>;

/**
 * An empty detail reads as one that was never set. Scarlet leaves those out, but a library another program has written
 * to can hold them, and one such skill kept the editor from opening any of theirs (2026-12-25).
 */
const StoredSkill = z.preprocess(
  doc => doc && typeof doc === "object" ? Object.fromEntries(Object.entries(doc).filter(([, value]) => value !== null)) : doc, Skill);

const StoredTaskEvent = TaskEvent.extend({ id: z.string(), taskId: z.string(), at: z.string() });
type StoredTaskEvent = z.infer<typeof StoredTaskEvent>;

const eventFilters = {
  all: "",
  conversation: " AND event_kind IN ('question','answer','log:editor_progress')",
  questionsAndAnswers: " AND event_kind IN ('question','answer')",
  mediaWaits: " AND event_kind = 'log:media_wait'",
  lastPlanOrAnswer: " AND event_kind IN ('plan','answer')",
};

class TaskEventsRepo {
  constructor(private readonly db: Db) {}
  append(ev: StoredTaskEvent): StoredTaskEvent {
    const parsed = StoredTaskEvent.parse(ev);
    this.db
      .prepare("INSERT INTO task_events (id, task_id, json, at) VALUES (?, ?, ?, ?)")
      .run(parsed.id, parsed.taskId, JSON.stringify(parsed), parsed.at);
    return parsed;
  }
  list(taskId: string, view: keyof typeof eventFilters = "all"): StoredTaskEvent[] {
    const order = view === "lastPlanOrAnswer" ? " ORDER BY at DESC, rowid DESC LIMIT 1" : " ORDER BY at ASC, rowid ASC";
    // Otherwise SQLite may walk every event in time order to avoid sorting a few matching rows.
    const index = view === "all" ? "" : " INDEXED BY task_events_kind";
    const rows = this.db.prepare("SELECT json FROM task_events" + index + " WHERE task_id = ?" + eventFilters[view] + order).all(taskId) as Array<{
      json: string;
    }>;
    return rows.map((r) => StoredTaskEvent.parse(JSON.parse(r.json)));
  }
  /** Include empty conversations so opening a project needs no follow-up read for a quiet run. */
  conversations(taskIds: string[]): Record<string, StoredTaskEvent[]> {
    const byTask = Object.fromEntries(taskIds.map(id => [id, [] as StoredTaskEvent[]]));
    if (!taskIds.length) return byTask;
    const rows = this.db.prepare("SELECT task_id, json FROM task_events INDEXED BY task_events_kind WHERE task_id IN (SELECT value FROM json_each(?))"
      + eventFilters.conversation + " ORDER BY task_id, at, rowid").all(JSON.stringify(taskIds)) as { task_id: string; json: string }[];
    for (const row of rows) byTask[row.task_id]!.push(StoredTaskEvent.parse(JSON.parse(row.json)));
    return byTask;
  }
}

class SkillVersionsRepo {
  constructor(private readonly db: Db) {}
  append(skillId: string, v: SkillVersion) {
    this.db
      .prepare("INSERT INTO skill_versions (skill_id, version, content, author, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(skillId, v.version, v.content, v.author ? JSON.stringify(v.author) : null, v.createdAt ?? now());
  }
  list(skillId: string): SkillVersion[] {
    const rows = this.db
      .prepare("SELECT * FROM skill_versions WHERE skill_id = ? ORDER BY version ASC")
      .all(skillId) as Array<{ version: number; content: string; author: string | null; created_at: string }>;
    return rows.map((r) =>
      SkillVersion.parse({
        version: r.version,
        content: r.content,
        author: r.author ? Author.parse(JSON.parse(r.author)) : undefined,
        createdAt: r.created_at,
      }),
    );
  }
  removeAll(skillId: string) {
    this.db.prepare("DELETE FROM skill_versions WHERE skill_id = ?").run(skillId);
  }
}

class TasksRepo extends ReviewStore<Task> {
  constructor(private readonly database: Db) {
    super(database, "tasks", Task, t => ({
      project_id: t.projectId,
      kind: t.kind,
      agent: t.agent,
      state: t.state,
      host_id: t.hostId,
      created_at: t.createdAt ?? now(),
    }));
  }

  /** Told after each write that adds a task (`from` null) or changes its state. The engine logs it, once per step. */
  onStateChange?: (task: Task, from: Task["state"] | null) => void;

  override put(task: Task): Task {
    const before = this.onStateChange
      ? this.database.prepare("SELECT state FROM tasks WHERE id = ?").get(task.id) as { state: Task["state"] } | undefined
      : undefined;
    const { doc, rowid } = this.write({ ...task, createdAt: task.createdAt ?? now(), queueSequence: undefined });
    const saved = { ...doc, queueSequence: rowid };
    if (this.onStateChange && before?.state !== saved.state) this.onStateChange(saved, before?.state ?? null);
    return saved;
  }

  override get(id: string): Task | null {
    const row = this.database.prepare("SELECT json, rowid, created_at FROM tasks WHERE id = ?").get(id) as TaskRow | undefined;
    return row ? this.read(row, this.parse(row.json)) : null;
  }

  override select(where = "1=1", params: unknown[] = [], orderBy = "created_at ASC"): Task[] {
    const rows = this.database.prepare(`SELECT json, rowid, created_at FROM tasks WHERE ${where} ORDER BY ${orderBy}`).all(...params) as TaskRow[];
    return this.parseRows(rows).map((task, i) => this.read(rows[i]!, task));
  }

  private read(row: TaskRow, task: Task): Task {
    return { ...task, createdAt: task.createdAt ?? row.created_at, queueSequence: row.rowid };
  }

  /** Running transcription tasks for a project, optionally narrowed to one recording. */
  runningTranscriptions(projectId: string, mediaId?: string): Task[] {
    if (mediaId === undefined) return this.select("project_id = ? AND kind = 'transcribe' AND state = 'running'", [projectId]);
    return this.select("project_id = ? AND kind = 'transcribe' AND state = 'running' AND json_extract(json, '$.context.mediaId') = ?", [projectId, mediaId]);
  }

  /** Whether a transcription for `mediaId` is currently queued, claimed, or running. */
  hasActiveTranscription(projectId: string, mediaId: string): boolean {
    return this.count(
      "project_id = ? AND kind = 'transcribe' AND state IN ('queued','claimed','running') AND json_extract(json, '$.context.mediaId') = ?",
      [projectId, mediaId],
    ) > 0;
  }

  /** Pending requests and the older rows needed to find their place or the branch that made a proposal. */
  queue(projectId: string, reviewMakers: readonly string[]): QueueTask[] {
    const rows = this.database.prepare(`WITH pending AS (
      SELECT rowid, id, project_id, kind, state, json, created_at FROM tasks
      WHERE project_id = ? AND state IN ('queued', 'claimed', 'running', 'waiting_for_user')
    ), queue AS (
      SELECT * FROM pending
      UNION ALL
      SELECT rowid, id, project_id, kind, state, json, created_at FROM tasks
      WHERE id IN (SELECT json_extract(json, '$.resumeRootId') FROM pending
        UNION SELECT value FROM json_each(?)
        UNION SELECT id FROM tasks WHERE json_extract(json, '$.resumeRootId') IN (SELECT json_extract(json, '$.resumeRootId') FROM pending))
        AND id NOT IN (SELECT id FROM pending)
    )
    SELECT rowid AS queueSequence, id, project_id AS projectId, kind, state, created_at AS createdAt,
      json_extract(json, '$.instruction') AS instruction, json_extract(json, '$.changeIds') AS changeIds,
      json_extract(json, '$.resumeRootId') AS resumeRootId, json_extract(json, '$.resumesAfterProjectStop') AS resumesAfterProjectStop,
      json_extract(json, '$.heldAfterFailures') AS heldAfterFailures,
      json_extract(json, '$.startsBeforeCalls') AS startsBeforeCalls, json_extract(json, '$.context') AS context
    FROM queue`).all(projectId, JSON.stringify(reviewMakers)) as
      (Omit<QueueTask, "context" | "instruction" | "changeIds" | "resumeRootId" | "resumesAfterProjectStop" | "startsBeforeCalls" | "heldAfterFailures"> &
        { context: string | null; instruction: string | null; changeIds: string | null; resumeRootId: string | null; resumesAfterProjectStop: number | null; startsBeforeCalls: number | null; heldAfterFailures: number | null })[];
    return rows.map(row => ({ ...row, instruction: row.instruction ?? undefined,
      changeIds: row.changeIds ? JSON.parse(row.changeIds) : undefined, resumeRootId: row.resumeRootId ?? undefined,
      heldAfterFailures: row.heldAfterFailures === 1, resumesAfterProjectStop: row.resumesAfterProjectStop === 1, startsBeforeCalls: row.startsBeforeCalls === 1, context: row.context ? JSON.parse(row.context) : {} }));
  }
}

type TaskRow = { json: string; rowid: number; created_at: string };

export function createRepos(db: Db, defaultProvider: DefaultProvider = "none", prices?: PriceLookup) {
  const changes = new ChangesRepo(db);
  const notes = new ReviewStore<Note>(db, "notes", Note, (n) => ({
    project_id: n.projectId,
    state: n.state,
    created_at: n.createdAt ?? now(),
  }));
  const tasks = new TasksRepo(db);
  const versions = new VersionsRepo(db);
  return {
    users: new UsersRepo(db),
    projects: new ProjectsRepo(db, { changes, tasks, notes, versions }),
    versions,
    settings: new SettingsRepo(db, defaultProvider),
    transcripts: new JsonStore<StoredTranscript>(db, "transcripts", StoredTranscript, (t) => ({
      project_id: t.projectId,
      media_id: t.mediaId,
      created_at: t.createdAt ?? now(),
    })),
    changes,
    notes,
    learnings: new JsonStore<Learning>(db, "learnings", Learning, (l) => ({
      project_id: l.projectId,
      state: l.state,
      created_at: l.createdAt ?? now(),
    })),
    renders: new JsonStore<Render>(db, "renders", Render, (r) => ({
      project_id: r.projectId,
      key: r.key,
      version: r.version,
      kind: r.kind,
      state: r.state,
      created_at: r.createdAt ?? now(),
    })),
    tasks,
    taskEvents: new TaskEventsRepo(db),
    usage: new UsageRepo(db, prices),
    hosts: new HostsRepo(db),
    skills: new JsonStore<Skill>(db, "skills", StoredSkill, (s) => ({
      name: s.name,
      scope: s.scope,
      owner_id: s.ownerId,
      project_id: s.projectId,
      created_at: s.createdAt ?? now(),
      updated_at: s.updatedAt ?? now(),
    })),
    skillVersions: new SkillVersionsRepo(db),
    styleGuides: new JsonStore<StyleGuideRecord>(db, "style_guides", StyleGuideRecord, (s) => ({
      name: s.name,
      is_default: s.isDefault ? 1 : 0,
      created_at: s.createdAt ?? now(),
      updated_at: s.updatedAt ?? now(),
    })),
    learnSessions: new JsonStore<LearnSession>(db, "learn_sessions", LearnSession, (s) => ({
      name: s.name,
      created_at: s.createdAt ?? now(),
      updated_at: s.updatedAt ?? now(),
    })),
    activity: new JsonStore<ActivityEntry>(db, "activity", ActivityEntry, (a) => ({
      project_id: a.projectId,
      type: a.type,
      created_at: a.createdAt,
    })),
    actions: new JsonStore<QuickAction>(db, "quick_actions", QuickAction, (a) => ({
      scope: a.scope,
      owner_id: a.ownerId,
      created_at: a.createdAt ?? now(),
    })),
  };
}

export type Repos = ReturnType<typeof createRepos>;
