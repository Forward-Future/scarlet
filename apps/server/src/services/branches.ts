import { archivedMixName, CREATED_MIX_OFFER, skillCommands, type BranchSummary, type Task, type TaskAttempt, type User } from "@scarlet/shared";
import { aspectSize, emptyTimeline, ProjectSettings, type Project } from "@scarlet/timeline";
import type { Ctx } from "../context.js";
import { now } from "../db.js";
import { badRequest, conflict, notFound } from "../errors.js";
import { actorFor, logActivity } from "./activity.js";
import { renamedTo } from "./skillSeed.js";
import { appendTaskEvent, createTask, FINISHED_TASK, PROJECT_EDIT_KINDS } from "./tasks.js";
import { ensureProjectHead, storeVersion } from "./timeline.js";

/** Maximum number of versions one request may spin off via `version_create`. */
export const MAX_SPAWNED_VERSIONS = 12;

export type ActiveBranchTaskState = "queued" | "claimed" | "running" | "waiting_for_user";
export type ListedBranch = BranchSummary & { duration?: number; taskState?: ActiveBranchTaskState };

const ACTIVE_TASK_STATE_RANK: Record<ActiveBranchTaskState, number> = {
  queued: 1,
  waiting_for_user: 2,
  claimed: 3,
  running: 4,
};

/** Active project edit task state per branch (`running` > `claimed` > `waiting_for_user` > `queued`). */
export function activeBranchTaskStates(ctx: Ctx, projectId: string): Map<string, ActiveBranchTaskState> {
  const rows = ctx.db.prepare(
    `SELECT coalesce(json_extract(json, '$.context.branch'), 'main') AS branch, state
     FROM tasks
     WHERE project_id = ? AND kind IN ${PROJECT_EDIT_KINDS} AND state IN ('queued','claimed','running','waiting_for_user')`,
  ).all(projectId) as Array<{ branch: string; state: ActiveBranchTaskState }>;
  const byBranch = new Map<string, ActiveBranchTaskState>();
  for (const row of rows) {
    const prev = byBranch.get(row.branch);
    if (!prev || ACTIVE_TASK_STATE_RANK[row.state] > ACTIVE_TASK_STATE_RANK[prev]) {
      byBranch.set(row.branch, row.state);
    }
  }
  return byBranch;
}

/** Historical requests and their changes follow a rename. A retired mix gets its own key so reusing its name starts fresh. */
export function moveBranchHistory(ctx: Ctx, projectId: string, from: string, to = archivedMixName(from)) {
  const tasks = ctx.db.prepare(`UPDATE tasks SET json = json_set(json, '$.context.branch', ?)
    WHERE project_id = ? AND kind != 'transcribe' AND coalesce(json_extract(json, '$.context.branch'), 'main') = ?`)
    .run(to, projectId, from);
  const changes = ctx.db.prepare(`UPDATE changes SET json = json_set(json, '$.branch', ?)
    WHERE project_id = ? AND json_extract(json, '$.taskId') IS NULL AND
      (json_extract(json, '$.branch') = ? OR (? = 'main' AND json_extract(json, '$.branch') IS NULL AND
        (json_extract(json, '$.threadId') IS NULL OR json_extract(json, '$.threadId') = id)))`)
    .run(to, projectId, from, from);
  const notes = ctx.db.prepare(`UPDATE notes SET json = json_set(json, '$.branch', ?)
    WHERE project_id = ? AND (json_extract(json, '$.branch') = ? OR (? = 'main'
      AND json_extract(json, '$.branch') IS NULL AND json_extract(json, '$.mediaId') IS NULL AND json_extract(json, '$.changeId') IS NULL
      AND NOT EXISTS (SELECT 1 FROM tasks t, json_each(t.json, '$.context.noteIds') linked
        WHERE t.project_id = notes.project_id AND linked.value = notes.id)))`).run(to, projectId, from, from);
  if (tasks.changes || changes.changes || notes.changes) {
    const row = ctx.db.prepare("SELECT branch_id FROM cut_branches WHERE project_id = ? AND name = ?").get(projectId, from) as { branch_id: string } | undefined;
    ctx.bus.publish({ type: "branch.historyMoved", projectId, branchId: row?.branch_id, from, to });
  }
}

export function resolveBranchSettings(base: ProjectSettings, patch?: Partial<ProjectSettings>): ProjectSettings {
  if (!patch) return base;
  const inferred = patch.aspect && patch.width === undefined && patch.height === undefined
    ? aspectSize(patch.aspect, base)
    : undefined;
  return ProjectSettings.parse({ ...base, ...patch, ...inferred });
}

/** Change one mix's format without making a background mix the editor's active one. Caller holds the write lock. */
export function saveBranchSettings(ctx: Ctx, projectId: string, name: string, base: ProjectSettings, patch: Partial<ProjectSettings>, active: boolean) {
  const settings = resolveBranchSettings(base, patch);
  const json = JSON.stringify(settings);
  ctx.db.prepare("UPDATE cut_branches SET settings = ? WHERE project_id = ? AND name = ?").run(json, projectId, name);
  if (active) {
    ctx.db.prepare("UPDATE projects SET settings = ?, format_set = 1, updated_at = ? WHERE id = ?").run(json, now(), projectId);
  } else {
    ctx.db.prepare("UPDATE projects SET updated_at = ? WHERE id = ?").run(now(), projectId);
  }
  return settings;
}

export function listBranches(ctx: Ctx, projectId: string, opts: { duration?: boolean; status?: boolean } = {}): ListedBranch[] {
  const project = ctx.repos.projects.header(projectId);
  if (!project) throw notFound("project");
  const rows = ctx.db.prepare("SELECT name, head, settings, branch_id FROM cut_branches WHERE project_id = ? ORDER BY name")
    .all(project.id) as Array<{ name: string; head: string | null; settings: string | null; branch_id: string }>;
  const active = opts.status ? activeBranchTaskStates(ctx, project.id) : undefined;
  return rows.map(row => {
    const duration = opts.duration && row.head ? ctx.repos.versions.duration(project.id, row.head) : undefined;
    const taskState = active?.get(row.name);
    return {
      name: row.name,
      branchId: row.branch_id,
      head: row.head,
      settings: row.settings ? ProjectSettings.parse(JSON.parse(row.settings)) : project.settings,
      ...(duration !== undefined && { duration }),
      ...(taskState && { taskState }),
    };
  });
}

export function publishBranches(ctx: Ctx, projectId: string): void {
  if (!ctx.repos.projects.header(projectId)) return;
  ctx.bus.publish({ type: "branches.updated", projectId, branches: listBranches(ctx, projectId) });
}

/** The version a task is scoped to, if it belongs to `projectId`. */
export function branchForTask(ctx: Ctx, projectId: string, taskId?: string): string | undefined {
  if (!taskId) return undefined;
  const task = ctx.repos.tasks.get(taskId);
  if (!task || task.projectId !== projectId) return undefined;
  return task.context.branch;
}

/** The version an incoming agent tool call targets, from its task header. */
export function branchForAttempt(ctx: Ctx, projectId: string, attempt?: TaskAttempt): string | undefined {
  return attempt?.taskId ? branchForTask(ctx, projectId, attempt.taskId) : undefined;
}

/** Project header resolved for `branchName` (defaulting to the currently open version). */
export function resolveBranchHeader(ctx: Ctx, projectId: string, branchName?: string, expectedId?: string): Omit<Project, "media"> {
  const header = ctx.repos.projects.header(projectId);
  if (!header) throw notFound("project");
  const checkId = (branchId?: string) => {
    if (expectedId && expectedId !== branchId) throw conflict("branch_changed", "This mix has been replaced. Open the mix and send the request again.");
  };
  if (!branchName || branchName === header.branch) {
    checkId(header.branchId);
    return header;
  }
  const row = ctx.db.prepare("SELECT name, head, settings, branch_id FROM cut_branches WHERE project_id = ? AND name = ?")
    .get(projectId, branchName) as { name: string; head: string | null; settings: string | null; branch_id: string } | undefined;
  if (row) {
    checkId(row.branch_id);
    return {
      ...header,
      branch: row.name,
      branchId: row.branch_id,
      head: row.head,
      settings: row.settings ? ProjectSettings.parse(JSON.parse(row.settings)) : header.settings,
    };
  }
  // If the mix was renamed while this request was in flight, follow its persistent identity to the new name.
  if (expectedId) {
    if (header.branchId === expectedId) return header;
    const byId = ctx.db.prepare("SELECT name, head, settings, branch_id FROM cut_branches WHERE project_id = ? AND branch_id = ?")
      .get(projectId, expectedId) as { name: string; head: string | null; settings: string | null; branch_id: string } | undefined;
    if (byId) {
      return {
        ...header,
        branch: byId.name,
        branchId: byId.branch_id,
        head: byId.head,
        settings: byId.settings ? ProjectSettings.parse(JSON.parse(byId.settings)) : header.settings,
      };
    }
  }
  throw conflict("branch_deleted", `Mix “${branchName}” no longer exists.`);
}

/** Full project record resolved for `branchName` (defaulting to the currently open version). */
export function resolveBranchProject(ctx: Ctx, projectId: string, branchName?: string): Project {
  const header = resolveBranchHeader(ctx, projectId, branchName);
  return ctx.repos.projects.withMedia(header);
}

/** Ensure `branchName` has a stored head timeline version, creating an empty one if needed. */
export function ensureBranchHead(ctx: Ctx, projectId: string, branchName?: string, expectedId?: string): Omit<Project, "media"> & { head: string } {
  const header = resolveBranchHeader(ctx, projectId, branchName, expectedId);
  if (header.head && ctx.repos.versions.exists(projectId, header.head)) return { ...header, head: header.head };
  const active = ctx.repos.projects.header(projectId);
  if (!active) throw notFound("project");
  if (!branchName || header.branch === active.branch) return ensureProjectHead(ctx, projectId);
  const empty = storeVersion(ctx, projectId, emptyTimeline(projectId), {
    parent: null,
    author: { type: "scarlet", name: "Scarlet" },
    description: "Empty timeline",
  });
  ctx.db.prepare("UPDATE cut_branches SET head = ? WHERE project_id = ? AND name = ?").run(empty.version, projectId, header.branch);
  return { ...header, head: empty.version };
}

/** Current head version id of `branchName` (or the active version when omitted). */
export function branchHead(ctx: Ctx, projectId: string, branchName?: string): string | null {
  return resolveBranchHeader(ctx, projectId, branchName).head;
}

/**
 * Advance `branchName`'s head to `targetHead`. When `branchName` is the currently open version, updates `projects.head`
 * (which SQLite triggers mirror to `cut_branches`); otherwise updates only `cut_branches.head` without switching the
 * editor away from the version they are viewing.
 */
export function updateBranchHead(
  ctx: Ctx,
  projectId: string,
  branchName: string | undefined,
  targetHead: string,
): { project: Project; isActive: boolean } {
  const active = ctx.repos.projects.header(projectId);
  if (!active) throw notFound("project");
  if (!branchName || branchName === active.branch) {
    return { project: ctx.repos.projects.update(projectId, { head: targetHead }), isActive: true };
  }
  const updated = ctx.db.prepare("UPDATE cut_branches SET head = ? WHERE project_id = ? AND name = ?")
    .run(targetHead, projectId, branchName);
  if (!updated.changes) throw conflict("branch_deleted", `Mix “${branchName}” no longer exists.`);
  ctx.db.prepare("UPDATE projects SET updated_at = ? WHERE id = ?").run(now(), projectId);
  return { project: resolveBranchProject(ctx, projectId, branchName), isActive: false };
}

/**
 * Resolve requested skill names/ids (plus any `/skill` commands in `instruction`) to enabled skill IDs. A requested name
 * without one is refused: the run would start without that skill, and nothing would say so. A `/word` may be no skill.
 */
export function resolveSkillIds(ctx: Ctx, names?: string[], instruction?: string): string[] | undefined {
  const named = (names ?? []).map(n => n.trim()).filter(Boolean);
  const tokens = [...named, ...skillCommands(instruction ?? "").map(c => c.name).filter(Boolean)];
  if (!tokens.length) return undefined;
  const enabled = ctx.repos.skills.select("1=1").filter(s => s.enabled);
  const ids: string[] = [];
  const missing: string[] = [];
  const seen = new Set<string>();
  for (const [i, token] of tokens.entries()) {
    const lower = token.toLowerCase();
    const direct = enabled.find(s => s.id === token) ?? enabled.find(s => s.name.toLowerCase() === lower);
    const redirected = !direct ? (() => {
      const target = renamedTo(lower);
      return target ? enabled.find(s => s.name.toLowerCase() === target.toLowerCase()) : undefined;
    })() : undefined;
    const match = direct ?? redirected;
    if (!match && i < named.length) missing.push(`"${token}"`);
    if (match && !seen.has(match.id)) {
      seen.add(match.id);
      ids.push(match.id);
    }
  }
  if (missing.length) throw badRequest("unknown_skill", `No skill that is turned on is called ${missing.join(" or ")}. No mix was made. skills_list gives the names.`);
  return ids.length ? ids : undefined;
}

export interface CreateVersionInput {
  name: string;
  from?: string;
  settings?: Partial<ProjectSettings>;
  task?: {
    instruction: string;
    message?: string;
    skills?: string[];
  };
}

/**
 * Create a new project version without switching the editor away from their active version, and optionally enqueue an
 * edit task scoped to the new version. Caller holds the write lock.
 */
export function createVersionBranch(
  ctx: Ctx,
  user: User,
  projectId: string,
  input: CreateVersionInput,
  parentTask?: Task,
): { branch: BranchSummary; task?: Task } {
  if (parentTask && (parentTask.kind === "hand_off" || parentTask.context.spawnedFromTaskId)) {
    throw badRequest("nested_version_create", "A mix created by another request cannot create more mixes.");
  }
  const rootId = parentTask ? (parentTask.resumeRootId ?? parentTask.id) : undefined;
  if (rootId) {
    const spawned = ctx.db.prepare(
      "SELECT count(*) AS count FROM activity WHERE project_id = ? AND type = 'version.branch' AND json_extract(json, '$.data.createdByTaskId') = ?",
    ).get(projectId, rootId) as { count: number };
    if (spawned.count >= MAX_SPAWNED_VERSIONS) {
      throw badRequest("too_many_versions", `A single request can create up to ${MAX_SPAWNED_VERSIONS} mixes.`);
    }
  }
  const sourceProject = ensureBranchHead(ctx, projectId, parentTask?.context.branch);
  const fromVersion = input.from && input.from !== "head" ? input.from : sourceProject.head;
  if (!ctx.repos.versions.exists(projectId, fromVersion)) throw notFound("version");
  const skillIds = input.task && resolveSkillIds(ctx, input.task.skills, input.task.instruction);
  ctx.db.prepare("UPDATE cut_branches SET settings = coalesce(settings, ?) WHERE project_id = ? AND name = ?")
    .run(JSON.stringify(sourceProject.settings), projectId, sourceProject.branch);
  const exists = ctx.db.prepare("SELECT 1 FROM cut_branches WHERE project_id = ? AND lower(name) = lower(?)")
    .get(projectId, input.name);
  if (exists) throw conflict("branch_exists", "A mix with this name already exists.");
  moveBranchHistory(ctx, projectId, input.name);
  const createdSettings = resolveBranchSettings(sourceProject.settings, input.settings);
  if (!ctx.db.prepare("INSERT INTO cut_branches (project_id, name, head, settings) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING")
    .run(projectId, input.name, fromVersion, JSON.stringify(createdSettings)).changes) {
    throw conflict("branch_exists", "A mix with this name already exists.");
  }
  ctx.db.prepare("UPDATE projects SET updated_at = ? WHERE id = ?").run(now(), projectId);
  let task: Task | undefined;
  if (input.task) {
    task = createTask(ctx, {
      projectId,
      kind: "edit",
      agent: parentTask?.agent ?? ctx.settings().defaultAgent,
      model: parentTask?.model,
      effort: parentTask?.effort,
      fast: parentTask?.fast,
      serviceTier: parentTask?.serviceTier,
      instruction: input.task.instruction,
      createdBy: parentTask?.createdBy ?? actorFor(user),
      wordsRead: true,
      context: {
        branch: input.name,
        version: fromVersion,
        message: input.task.message?.trim() || input.task.instruction,
        ...(skillIds && { skillIds }),
        ...(parentTask?.context.styleGuideIds && { styleGuideIds: parentTask.context.styleGuideIds }),
        ...(parentTask?.context.attachments?.length && { attachments: parentTask.context.attachments }),
        ...(rootId && { spawnedFromTaskId: rootId }),
      },
    });
  }
  const branch: BranchSummary = { name: input.name, branchId: resolveBranchHeader(ctx, projectId, input.name).branchId, head: fromVersion, settings: createdSettings };
  publishBranches(ctx, projectId);
  const liveParent = parentTask ? ctx.repos.tasks.get(parentTask.id) : undefined;
  if (liveParent && !FINISHED_TASK.has(liveParent.state)) {
    appendTaskEvent(ctx, liveParent, {
      type: "log",
      text: `Created mix “${branch.name}”`,
      data: {
        kind: "editor_progress",
        offer: CREATED_MIX_OFFER,
        branch: branch.name,
        ...(branch.branchId && { branchId: branch.branchId }),
        aspect: createdSettings.aspect,
        ...(task && { spawnedTaskId: task.id }),
      },
    });
  }
  logActivity(ctx, {
    projectId,
    actor: actorFor(user),
    type: "version.branch",
    summary: `Created mix “${input.name}”`,
    data: {
      branch: input.name,
      version: fromVersion,
      fromBranch: sourceProject.branch,
      fromVersion: sourceProject.head,
      createdFrom: fromVersion,
      settings: createdSettings,
      ...(rootId && { createdByTaskId: rootId }),
      ...(task && { taskId: task.id }),
    },
  });
  return { branch, ...(task && { task }) };
}
