/**
 * Full workspace visibility and control tools for Scarlet:
 * edits (Needs review / Working / Done), mixes, version history,
 * tasks & queue, project settings, media, notes, learnings, skills, exports/YouTube,
 * and app/workspace status.
 */
import { basename, join } from "node:path";
import { historyLineage } from "@scarlet/timeline";
import { z } from "zod/v3";
import {
  BUILT_IN_STYLE_SOUNDS,
  CheckIn,
  DEFAULT_RESULT_CHARS,
  EXPORT_OFFER,
  findBuiltInStyleSound,
  followsHeader,
  keepHeaderLines,
  MediaPreferenceRequest,
  parseFrontmatter,
  reviseSkillContent,
  ScarletApiError,
  SkillAppendRequest,
  skillCommands,
  SkillPatchRequest,
  SkillSlug,
  SkillTextEditRequest,
  StyleGuideColorLook,
  StyleGuideGraphic,
  StyleGuideSlug,
  StyleGuideSound,
  StyleGuideTransition,
  TALKING_TO_YOU_MAX,
  UpdateStyleGuideRequest,
  type AgentCapabilities,
  AgentId,
  type EditActionRequest,
  type RunChoice,
  type ScarletClient,
  type ServerSettings,
  type Skill,
  type StyleGuideRecord,
  type Task,
  type TaskEvent,
  editShots,
  StyleGuideShotEdits,
  type WorkspaceEditItem,
} from "@scarlet/shared";
import type { AudioTrackSelection, ProjectSettings } from "@scarlet/timeline";
import { round3 } from "./analysis.js";
import type { MediaSession } from "./media-session.js";
import { errorText, json, text, type ToolRegistrar } from "./tool-result.js";
import { readArtifact, sanitize, writeArtifact } from "./workspace-files.js";
import { styleFiles } from "./shots.js";

export interface WorkspaceToolsDeps {
  standalone?: boolean;
  tool: ToolRegistrar;
  client: ScarletClient;
  projectId: string;
  taskId?: string;
  task?: Task;
  caps: Pick<AgentCapabilities, "resultChars">;
  session: MediaSession;
  artifactDir(): Promise<string> | string;
  exported?(path: string): void;
  /** Posts one of Scarlet's words to the editor on the task, as `task_log` does (`open_export`'s button). */
  postEvent?(ev: Omit<TaskEvent, "taskId">): Promise<{ posted: boolean; error?: string }>;
  /** The version of each skill this session read or saved, by id. A whole save written from it goes over no later one. */
  skillVersions: Map<string, number>;
}

function clipJson(payload: unknown, maxChars: number): string {
  const raw = JSON.stringify(payload);
  if (raw.length <= maxChars) return raw;
  return `${raw.slice(0, Math.max(200, maxChars - 80))}... [truncated; pass narrower filters, smaller limit, or offset]`;
}

/** Every agent a request can run on: the three harnesses and the providers run through one (`EXTRA_PROVIDERS`). */
const RUNNABLE_AGENTS = AgentId.options.filter(id => id !== "api") as [AgentId, ...AgentId[]];
const runnable = (agent: unknown): agent is AgentId => RUNNABLE_AGENTS.includes(agent as AgentId);

async function resolveDefaultAgent(client: ScarletClient, task?: Task): Promise<AgentId> {
  if (runnable(task?.agent)) return task.agent;
  try {
    const { settings } = await client.settings();
    if (runnable(settings.defaultAgent)) return settings.defaultAgent;
  } catch { /* fallback */ }
  return "claude";
}

/**
 * The skills asked for by name or id, and any the request's own words name with /name, as the chat finds them when it
 * sends one. A skill asked for that isn't turned on is refused: the request would start without it, and nothing would
 * say so. A slash word may name something else, such as Scarlet's own commands.
 */
async function resolveSkillIdsByName(client: ScarletClient, projectId: string, words: string, asked: string[] = []): Promise<string[] | undefined> {
  const names = [...asked, ...skillCommands(words).map(c => c.name).filter(Boolean)];
  if (!names.length) return undefined;
  const { skills } = await client.skills({ projectId });
  const enabled = skills.filter(s => s.enabled);
  const out: string[] = [];
  const missing: string[] = [];
  const seen = new Set<string>();
  for (const raw of names) {
    const token = raw.trim();
    if (!token) continue;
    const lower = token.toLowerCase();
    const match = enabled.find(s => s.id === token) ?? enabled.find(s => s.name.toLowerCase() === lower);
    if (match && !seen.has(match.id)) {
      seen.add(match.id);
      out.push(match.id);
    } else if (!match && asked.includes(raw)) missing.push(`"${token}"`);
  }
  if (missing.length) throw new Error(`No skill that is turned on is called ${missing.join(" or ")}. Nothing was queued or changed. skills_list gives the names.`);
  return out.length ? out : undefined;
}

async function findSkill(client: ScarletClient, projectId: string, skillIdOrName: string): Promise<Skill> {
  const { skills } = await client.skills({ projectId });
  const token = skillIdOrName.trim();
  const lower = token.toLowerCase();
  const match = skills.find(s => s.id === token) ?? skills.find(s => s.name.toLowerCase() === lower);
  if (!match) throw new Error(`Skill "${skillIdOrName}" was not found.`);
  return match;
}

/**
 * A project's settings and a mix's have no background: the engine would drop one and answer as if it had saved it.
 * timeline_propose saves on one mix only (`here`), so another mix needs a request of its own.
 */
const refuseBackground = (background: string, here?: string, mix = here) => errorText(
  `The background color is part of each mix's timeline, so nothing was saved: ${mix === here
    ? `set it there with timeline_propose ${JSON.stringify({ op: "setTimeline", patch: { background } })}`
    : `timeline_propose changes only "${here}" from here, and run_task can set it on "${mix}"`}.`);

/** What most edits of a page have in common, said once for all of them. */
const SHARED_BY_EDITS = ["section", "itemType", "branch", "threadId", "threadTitle"] as const;

/**
 * A page of edits without what it repeats: what most share is in `all`, and one that differs says so itself. A summary
 * that only repeats its label is left out, and times are to the millisecond. One request's 112 edits came to 75,000
 * characters, two in five of them this (2026-12-16).
 */
function briefEdits(items: WorkspaceEditItem[]) {
  const all: Partial<Record<(typeof SHARED_BY_EDITS)[number], string>> = {};
  if (items.length > 1) for (const key of SHARED_BY_EDITS) {
    const counts = new Map<string, number>();
    for (const item of items) counts.set(item[key], (counts.get(item[key]) ?? 0) + 1);
    const [value, count] = [...counts].sort((a, b) => b[1] - a[1])[0]!;
    if (count > 1) all[key] = value;
  }
  const range = (r: { start: number; end: number } | undefined) => r && { start: round3(r.start), end: round3(r.end) };
  const second = (at: string) => `${at.slice(0, 19)}Z`;
  return {
    all,
    items: items.map(item => {
      const { summary, createdAt, updatedAt, ...rest } = item;
      const brief = { ...rest, ...(item.range && { range: range(item.range) }), ...(item.removed && { removed: range(item.removed) }),
        ...(item.at !== undefined && { at: round3(item.at) }), ...(summary !== undefined && summary !== item.label && { summary }),
        ...(createdAt && { createdAt: second(createdAt) }),
        ...(updatedAt && Date.parse(updatedAt) - Date.parse(createdAt ?? "") >= 60_000 && { updatedAt: second(updatedAt) }) };
      return Object.fromEntries(Object.entries(brief).filter(([key, value]) => all[key as keyof typeof all] !== value));
    }),
  };
}

export function registerWorkspaceTools(deps: WorkspaceToolsDeps) {
  const { tool, client, projectId, taskId, task, caps, session, artifactDir, exported, postEvent, skillVersions } = deps;
  const maxChars = caps.resultChars ?? DEFAULT_RESULT_CHARS;
  const currentTaskId = taskId ?? task?.id;
  const currentBranch = task?.context.branch;
  /** An outside client has no mix of its own: its edits go on the one the project has open. */
  const ownMix = async () => currentBranch ?? (await client.projectInfo(projectId)).project.branch ?? "main";

  // -- Edits (Needs review / Working / Done) -------------------

  tool(
    "edits_list",
    "List edits in Needs review, Working, and Done. Covers flagged edits, to-do markers, open dialogue-pass calls, pending suggestions/alternatives, questions waiting on the editor, active/queued edit work, and applied, kept or rejected edits in Done. Returns each item's section, itemType, branch, threadId, changeId, spot or cutIndex, callNumber, label, kind, timeline range/at, check/reason/summary, status, and counts; `all` holds what the items share, and one that differs says so itself. Pass branch to inspect another mix or \"all\" for every mix.",
    {
      section: z.enum(["needs_review", "working", "done", "safe_edits"]).optional().describe("Filter to one section. Done includes applied and kept edits. The legacy safe_edits filter returns unkept, unflagged edits in Done."),
      branch: z.string().trim().min(1).max(80).optional().describe("Mix name to inspect, or \"all\" for every mix; defaults to the current mix"),
      query: z.string().trim().min(1).max(200).optional().describe("Filter items matching text in label, reason, check, summary, thread title, or id"),
      from: z.number().min(0).optional().describe("Filter items at or after this timeline second"),
      to: z.number().min(0).optional().describe("Filter items at or before this timeline second"),
      limit: z.number().int().min(1).max(200).optional().describe("Maximum items to return (default 50, max 200)"),
      offset: z.number().int().nonnegative().optional().describe("Skip this many matching items for pagination"),
    },
    async ({ section, branch, query, from, to, limit = 50, offset = 0 }) => {
      const state = await client.workspaceState(projectId, {
        branch,
        section,
        include: ["edits"],
        query,
        from,
        to,
        limit,
        offset,
      });
      const edits = state.edits ?? { total: 0, offset, limit, counts: state.summary.counts, items: [] };
      const { all, items } = briefEdits(edits.items);
      const base = {
        branch: state.branch,
        head: state.head,
        editingPaused: state.summary.editingPaused,
        counts: edits.counts,
        total: edits.total,
        offset: edits.offset,
        ...(Object.keys(all).length && { all }),
      };
      // Fit items within resultChars budget cleanly so JSON is always valid and complete.
      const fitted: typeof items = [];
      let used = JSON.stringify(base).length + 120;
      for (const item of items) {
        const len = JSON.stringify(item).length + 2;
        if (fitted.length > 0 && used + len > maxChars) break;
        fitted.push(item);
        used += len;
      }
      const nextOffset = edits.offset + fitted.length;
      const remaining = Math.max(0, edits.total - nextOffset);
      return json({
        ...base,
        shown: fitted.length,
        ...(remaining > 0 && { remaining, nextOffset }),
        items: fitted,
      });
    },
  );

  tool(
    "edit_manage",
    "Keep, unkeep, reject, adjust, approve, reopen, or decide edits when asked. Actions: keep (specific edits or allSafe: true), unkeep (move back to waiting), reject_edit (put back via engine or return needsManualEdit), adjust_cut (trim removedStart/removedEnd in beforeVersion clock), adjust_edit (trim nextStart/nextEnd), approve_change / reject_change / unapprove_change / reopen_change, or decide_calls (record cut/keep decisions on a dialogue pass and optionally apply). Only change review decisions when the editor asks.",
    {
      action: z.enum([
        "keep",
        "unkeep",
        "reject_edit",
        "adjust_cut",
        "adjust_edit",
        "approve_change",
        "reject_change",
        "unapprove_change",
        "reopen_change",
        "decide_calls",
      ]),
      branch: z.string().trim().min(1).max(80).optional().describe("Target mix name; defaults to the current mix"),
      edits: z.array(z.object({
        changeId: z.string().min(1),
        spot: z.number().int().nonnegative(),
        threadId: z.string().min(1).optional(),
      })).min(1).max(500).optional().describe("Target edits for keep, unkeep, or reject_edit (from edits_list)"),
      allSafe: z.boolean().optional().describe("For action keep: keep unflagged applied edits in Done (optionally scoped by threadId)"),
      threadId: z.string().min(1).optional().describe("Optional threadId scope for keep allSafe, adjust_cut, or adjust_edit"),
      changeId: z.string().min(1).optional().describe("Change id for adjust_cut, adjust_edit, approve_change, reject_change, unapprove_change, reopen_change, or decide_calls"),
      spot: z.number().int().nonnegative().optional().describe("Zero-based edit spot for adjust_cut or adjust_edit"),
      removedStart: z.number().min(0).optional().describe("For adjust_cut: new removed range start in the cut's beforeVersion seconds"),
      removedEnd: z.number().min(0).optional().describe("For adjust_cut: new removed range end in the cut's beforeVersion seconds"),
      nextStart: z.number().min(0).optional().describe("For adjust_edit: new edit range start in current timeline seconds"),
      nextEnd: z.number().min(0).optional().describe("For adjust_edit: new edit range end in current timeline seconds"),
      spots: z.array(z.number().int().nonnegative()).optional().describe("For approve_change: optional subset of diff spot indices to approve"),
      restoredCuts: z.array(z.number().int().nonnegative()).optional().describe("For approve_change on a dialogue pass: cut indices to keep/restore"),
      reason: z.string().max(500).optional().describe("For reject_change: optional reason"),
      choices: z.array(z.object({
        index: z.number().int().nonnegative(),
        choice: z.enum(["cut", "keep"]),
      })).min(1).max(2000).optional().describe("For decide_calls: cut or keep decisions by cutIndex"),
      apply: z.boolean().optional().describe("For decide_calls: apply the pass immediately once no open calls remain"),
      applyWhenDone: z.boolean().optional().describe("For decide_calls: automatically apply once the pass finishes checking"),
    },
    async (args) => {
      let req: EditActionRequest;
      switch (args.action) {
        case "keep":
          if (!args.allSafe && !args.edits?.length) {
            return errorText("Provide `edits` or set `allSafe: true` for keep.");
          }
          req = {
            action: "keep",
            ...(args.branch && { branch: args.branch }),
            ...(args.edits && { edits: args.edits }),
            ...(args.allSafe && { allSafe: true }),
            ...(args.threadId && { threadId: args.threadId }),
          };
          break;
        case "unkeep":
          if (!args.edits?.length) return errorText("Provide `edits` for unkeep.");
          req = { action: "unkeep", ...(args.branch && { branch: args.branch }), edits: args.edits };
          break;
        case "reject_edit":
          if (!args.edits?.length) return errorText("Provide `edits` for reject_edit.");
          req = { action: "reject_edit", ...(args.branch && { branch: args.branch }), edits: args.edits };
          break;
        case "adjust_cut":
          if (!args.changeId || args.spot === undefined || args.removedStart === undefined || args.removedEnd === undefined) {
            return errorText("Provide `changeId`, `spot`, `removedStart`, and `removedEnd` for adjust_cut.");
          }
          req = {
            action: "adjust_cut",
            ...(args.branch && { branch: args.branch }),
            changeId: args.changeId,
            spot: args.spot,
            ...(args.threadId && { threadId: args.threadId }),
            removed: { start: args.removedStart, end: args.removedEnd },
          };
          break;
        case "adjust_edit":
          if (!args.changeId || args.spot === undefined || args.nextStart === undefined || args.nextEnd === undefined) {
            return errorText("Provide `changeId`, `spot`, `nextStart`, and `nextEnd` for adjust_edit.");
          }
          req = {
            action: "adjust_edit",
            ...(args.branch && { branch: args.branch }),
            changeId: args.changeId,
            spot: args.spot,
            ...(args.threadId && { threadId: args.threadId }),
            nextRange: { start: args.nextStart, end: args.nextEnd },
          };
          break;
        case "approve_change":
          if (!args.changeId) return errorText("Provide `changeId` for approve_change.");
          req = {
            action: "approve_change",
            ...(args.branch && { branch: args.branch }),
            changeId: args.changeId,
            ...(args.spots && { spots: args.spots }),
            ...(args.restoredCuts && { restoredCuts: args.restoredCuts }),
          };
          break;
        case "reject_change":
          if (!args.changeId) return errorText("Provide `changeId` for reject_change.");
          req = { action: "reject_change", changeId: args.changeId, ...(args.reason && { reason: args.reason }) };
          break;
        case "unapprove_change":
          if (!args.changeId) return errorText("Provide `changeId` for unapprove_change.");
          req = { action: "unapprove_change", changeId: args.changeId };
          break;
        case "reopen_change":
          if (!args.changeId) return errorText("Provide `changeId` for reopen_change.");
          req = { action: "reopen_change", changeId: args.changeId };
          break;
        case "decide_calls":
          if (!args.changeId || !args.choices?.length) return errorText("Provide `changeId` and `choices` for decide_calls.");
          req = {
            action: "decide_calls",
            ...(args.branch && { branch: args.branch }),
            changeId: args.changeId,
            choices: args.choices,
            ...(args.apply !== undefined && { apply: args.apply }),
            ...(args.applyWhenDone !== undefined && { applyWhenDone: args.applyWhenDone }),
          };
          break;
      }

      const res = await client.editAction(projectId, req);
      const mutatesTimeline = args.action === "reject_edit"
        || args.action === "adjust_cut"
        || args.action === "adjust_edit"
        || args.action === "approve_change"
        || args.action === "unapprove_change"
        || (args.action === "decide_calls" && res.applied);
      if (mutatesTimeline && !res.needsManualEdit) {
        const own = await ownMix(), other = res.branch === own ? undefined : res.branch;
        session.moveBase(undefined, undefined, other);
        // The pictures a run has looked at are of its own mix.
        if (!other) session.forgetMoved();
      }
      return json(res);
    },
  );

  // -- Mixes & Version History ----------------------------------------------

  tool(
    "mix_list",
    "List all mixes in the project with duration, format, and edit counts. Includes empty mixes, each mix's head version id (pass to timeline_get/timeline_transcript to read any mix), whether it is the current mix or active in the window, active taskState, and per-mix Needs review / Working / Done / queued counts.",
    {},
    async () => {
      try {
        const state = await client.workspaceState(projectId, { summary: true });
        return json({
          currentBranch: state.summary.currentBranch,
          activeBranchInUi: state.summary.activeBranchInUi,
          editingPaused: state.summary.editingPaused,
          mixes: state.summary.mixes,
        });
      } catch {
        const [{ project }, { branches }] = await Promise.all([
          client.projectInfo(projectId),
          client.branches(projectId, { duration: true, status: true }),
        ]);
        const active = project.branch ?? "main";
        return json({
          currentBranch: currentBranch ?? active,
          activeBranchInUi: active,
          editingPaused: Boolean(project.editingPaused),
          mixes: branches.map(b => ({
            name: b.name,
            head: b.head,
            isCurrent: b.name === (currentBranch ?? active),
            isActiveInUi: b.name === active,
            duration: b.duration ?? 0,
            settings: b.settings ?? project.settings,
            ...(b.taskState && { taskState: b.taskState }),
          })),
        });
      }
    },
  );

  tool(
    "mix_manage",
    "Switch, rename, delete, update settings, or queue a task on a mix. Use version_create to make a new mix. Refuses deleting the mix this task is running on, and refuses spawning tasks from a hand-off or spawned mix task.",
    {
      action: z.enum(["switch", "rename", "delete", "update_settings", "run_task"]),
      name: z.string().trim().min(1).max(80).describe("Name of the existing mix to manage"),
      newName: z.string().trim().min(1).max(80).optional().describe("For action rename: new mix name"),
      aspect: z.enum(["16:9", "9:16", "1:1", "4:5"]).optional().describe("For action update_settings: target aspect ratio"),
      width: z.number().int().min(128).max(7680).optional().describe("For action update_settings: output width in pixels"),
      height: z.number().int().min(128).max(7680).optional().describe("For action update_settings: output height in pixels"),
      fps: z.number().positive().max(120).optional().describe("For action update_settings: frame rate"),
      background: z.string().min(1).max(32).optional().describe("For action update_settings: background color hex (e.g. #000000)"),
      instruction: z.string().trim().min(1).max(16000).optional().describe("For action run_task: instruction for the edit task to enqueue on this mix"),
      message: z.string().trim().min(1).max(400).optional().describe("For action run_task: short editor-facing summary of the request"),
      skills: z.array(z.string().trim().min(1).max(80)).max(8).optional().describe("For action run_task: skill names or ids to attach"),
    },
    async (args) => {
      switch (args.action) {
        case "switch": {
          const [{ project }, { branches }, ws] = await Promise.all([
            client.projectInfo(projectId),
            client.branches(projectId),
            client.workspaceState(projectId, { summary: true }).catch(() => null),
          ]);
          if (!branches.some(b => b.name === args.name)) {
            return errorText(`Mix "${args.name}" was not found. Call mix_list to see available mixes.`);
          }
          const uiBranch = ws?.summary.activeBranchInUi ?? project.branch ?? "main";
          const uiMix = ws?.summary.mixes.find(m => m.name === uiBranch) ?? branches.find(b => b.name === uiBranch);
          const expectedHead = uiMix ? uiMix.head : (project.head ?? null);
          const { project: switched } = await client.switchBranch(projectId, args.name, expectedHead, uiBranch);
          session.moveBase(undefined);
          session.forgetMoved();
          return json({ action: "switch", branch: switched.branch, head: switched.head, settings: switched.settings });
        }
        case "rename": {
          if (!args.newName) return errorText("Provide `newName` for rename.");
          const { project } = await client.updateBranch(projectId, args.name, { name: args.newName });
          return json({ action: "rename", oldName: args.name, name: args.newName, activeBranch: project.branch });
        }
        case "delete": {
          if (task && (task.context.branch ?? "main") === args.name) {
            return errorText(`Cannot delete mix "${args.name}" while this task is running on it.`);
          }
          const { project } = await client.deleteBranch(projectId, args.name);
          return json({ action: "delete", deleted: args.name, activeBranch: project.branch, head: project.head });
        }
        case "update_settings": {
          if (args.background !== undefined) {
            return refuseBackground(args.background, currentBranch ?? (await client.projectInfo(projectId)).project.branch ?? "main", args.name);
          }
          const settings: Partial<ProjectSettings> = {
            ...(args.aspect !== undefined && { aspect: args.aspect }),
            ...(args.width !== undefined && { width: args.width }),
            ...(args.height !== undefined && { height: args.height }),
            ...(args.fps !== undefined && { fps: args.fps }),
          };
          if (!Object.keys(settings).length) {
            return errorText("Provide at least one setting (aspect, width, height, or fps) for update_settings.");
          }
          const { project } = await client.updateBranch(projectId, args.name, { settings });
          const { branches } = await client.branches(projectId);
          const updated = branches.find(b => b.name === args.name);
          return json({ action: "update_settings", name: args.name, settings: updated?.settings ?? project.settings });
        }
        case "run_task": {
          if (task?.kind === "hand_off" || task?.context.spawnedFromTaskId) {
            return errorText("A hand-off or spawned mix task cannot start new tasks on mixes.");
          }
          if (!args.instruction) return errorText("Provide `instruction` for run_task.");
          const { branches } = await client.branches(projectId);
          const target = branches.find(b => b.name === args.name);
          if (!target) return errorText(`Mix "${args.name}" was not found. Call mix_list to see available mixes.`);
          const agent = await resolveDefaultAgent(client, task);
          const skillIds = await resolveSkillIdsByName(client, projectId, args.instruction, args.skills);
          const rootId = task ? (task.resumeRootId ?? task.id) : undefined;
          const { task: created } = await client.createTask(projectId, {
            kind: "edit",
            agent,
            ...(task?.model && { model: task.model }),
            ...(task?.effort && { effort: task.effort }),
            ...(task?.fast !== undefined && { fast: task.fast }),
            ...(task?.serviceTier && { serviceTier: task.serviceTier }),
            instruction: args.instruction,
            context: {
              branch: args.name,
              ...(target.head && { version: target.head }),
              message: args.message ?? args.instruction,
              ...(skillIds && { skillIds }),
              ...(rootId && { spawnedFromTaskId: rootId }),
            },
          });
          return json({ action: "run_task", branch: args.name, task: { id: created.id, state: created.state, agent: created.agent, model: created.model } });
        }
      }
    },
  );

  tool(
    "version_history",
    "List saved timeline versions for the current or a named mix. Returns newest first with version id, parent, description, author, changeId, duration, isHead, revertsVersion, and createdAt. Pass a version id to timeline_get, timeline_diff, or version_restore.",
    {
      branch: z.string().trim().min(1).max(80).optional().describe("Mix name; defaults to the current mix"),
      limit: z.number().int().min(1).max(200).optional().describe("Maximum versions to return (default 50, max 200)"),
      offset: z.number().int().nonnegative().optional().describe("Skip this many versions from the newest"),
    },
    async ({ branch, limit = 50, offset = 0 }) => {
      const { versions: allVersions } = await client.versions(projectId, branch ?? currentBranch);
      const head = allVersions.find(version => version.isHead)?.version ?? null;
      const { lineage } = historyLineage(allVersions, head);
      const versions = allVersions.filter(version => lineage.has(version.version));
      const total = versions.length;
      const page = versions.slice(offset, offset + limit);
      const remaining = Math.max(0, total - (offset + page.length));
      return json({
        branch: branch ?? currentBranch ?? "active",
        total,
        offset,
        shown: page.length,
        ...(remaining > 0 && { remaining, nextOffset: offset + page.length }),
        versions: page,
      });
    },
  );

  tool(
    "version_restore",
    "Restore an earlier version or revert one version while keeping later edits. Always records a new reversible history version. Only call when the editor asks to restore or revert.",
    {
      action: z.enum(["restore", "revert"]).describe("restore replaces head with that snapshot; revert undoes only that version while keeping later edits"),
      version: z.string().min(1).describe("Target version id from version_history"),
      branch: z.string().trim().min(1).max(80).optional().describe("Target mix name; defaults to the current mix"),
    },
    async ({ action, version, branch }) => {
      const { branches } = await client.branches(projectId);
      const own = await ownMix();
      const targetBranch = branch ?? own;
      const found = branches.find(b => b.name === targetBranch);
      if (!found) return errorText(`Mix "${targetBranch}" was not found.`);
      if (!found.head) return errorText(`Mix "${targetBranch}" has no head version yet.`);
      const res = await client.historyEdit(projectId, version, action, found.head, targetBranch, { allowBackgroundBranch: true });
      const other = targetBranch === own ? undefined : targetBranch;
      session.moveBase(res.timeline ?? undefined, undefined, other);
      if (!other) session.forgetMoved();
      return json({
        action,
        branch: targetBranch,
        targetVersion: version,
        head: res.project.head,
        changeId: res.change.id,
        description: res.change.description,
      });
    },
  );

  // -- Tasks & Queue --------------------------------------------------------

  tool(
    "tasks_list",
    "List editing tasks, queue wait reasons, hand-offs, and transcriptions. Also shows waiting questions, canStartNow, and failed/interrupted runs. Pass taskId to read one task's details and recent conversation events.",
    {
      branch: z.string().trim().min(1).max(80).optional().describe("Mix name, or \"all\" (default) for every mix"),
      state: z.enum(["queued", "claimed", "running", "waiting_for_user", "done", "failed", "cancelled"]).optional().describe("Filter by task state"),
      includeHandOffs: z.boolean().optional().describe("Include hand-offs and hearing/vision checks (default true)"),
      taskId: z.string().min(1).optional().describe("Inspect one specific task and its recent conversation events"),
      limit: z.number().int().min(1).max(100).optional().describe("Maximum tasks to return (default 40)"),
    },
    async ({ branch, state, includeHandOffs = true, taskId: targetTaskId, limit = 40 }) => {
      if (targetTaskId) {
        const detail = await client.task(targetTaskId, "conversation");
        const events = detail.events.slice(-30);
        return text(clipJson({ task: detail.task, events }, maxChars));
      }
      const ws = await client.workspaceState(projectId, {
        branch: branch ?? "all",
        include: includeHandOffs ? ["tasks", "handOffs"] : ["tasks"],
        taskState: state,
      });
      const tasks = (ws.tasks ?? []).slice(0, limit);
      const handOffs = includeHandOffs ? (ws.handOffs ?? []).slice(0, 30) : undefined;
      return text(clipJson({
        editingPaused: ws.summary.editingPaused,
        counts: ws.summary.tasks,
        totalTasks: ws.tasks?.length ?? 0,
        ...(handOffs && { totalHandOffs: ws.handOffs?.length ?? 0 }),
        tasks,
        ...(handOffs && { handOffs }),
      }, maxChars));
    },
  );

  tool(
    "task_manage",
    "Control Scarlet's tasks, queue, and editing pause state when asked. Actions: cancel (refuses cancelling this running task itself), retry, reword, start_now, continue_when_ready, pause_editing (pauses project and stops other active runs), resume_editing, or create (refused in hand-off or spawned tasks).",
    {
      action: z.enum([
        "cancel",
        "retry",
        "reword",
        "start_now",
        "continue_when_ready",
        "pause_editing",
        "resume_editing",
        "create",
      ]),
      taskId: z.string().min(1).optional().describe("Target task id (required for cancel, retry, reword, start_now, continue_when_ready)"),
      queuedOnly: z.boolean().optional().describe("For cancel: refuse if the task has already started"),
      text: z.string().trim().min(1).max(16000).optional().describe("For reword: new request text; for create: instruction text"),
      on: z.boolean().optional().describe("For continue_when_ready: true to resume when transcripts finish, false to cancel waiting (default true)"),
      branch: z.string().trim().min(1).max(80).optional().describe("For create: target mix name (defaults to current mix)"),
      skills: z.array(z.string().trim().min(1).max(80)).max(8).optional().describe("For reword or create: skill names or ids"),
      agent: z.enum(RUNNABLE_AGENTS).optional().describe("Optional agent override for retry, resume_editing, or create"),
      model: z.string().trim().min(1).max(120).optional().describe("Optional model override for retry, resume_editing, or create"),
    },
    async (args) => {
      switch (args.action) {
        case "cancel": {
          if (!args.taskId) return errorText("Provide `taskId` for cancel.");
          if (currentTaskId && args.taskId === currentTaskId) {
            return errorText("Cannot cancel the task currently executing this call. Stop work and reply to the editor instead.");
          }
          const { task: cancelled } = await client.cancelTask(args.taskId, Boolean(args.queuedOnly));
          return json({ action: "cancel", taskId: cancelled.id, state: cancelled.state });
        }
        case "retry": {
          if (!args.taskId) return errorText("Provide `taskId` for retry.");
          let choice: RunChoice = args.agent ? { agent: args.agent, ...(args.model && { model: args.model }) } : {};
          if (args.model && !args.agent) {
            // The engine takes a model only with its agent: the request's own. On the model it already has, it keeps its effort and speed.
            const { task: asked } = await client.task(args.taskId, "none");
            if (args.model !== asked.model) choice = { agent: asked.agent, model: args.model };
          }
          const { task: retried } = await client.retryTask(args.taskId, choice);
          return json({ action: "retry", originalTaskId: args.taskId, taskId: retried.id, state: retried.state, agent: retried.agent, model: retried.model });
        }
        case "reword": {
          if (!args.taskId || !args.text) return errorText("Provide `taskId` and `text` for reword.");
          const skillIds = await resolveSkillIdsByName(client, projectId, args.text, args.skills);
          const { task: updated } = await client.rewordTask(args.taskId, args.text, skillIds);
          return json({ action: "reword", taskId: updated.id, state: updated.state, instruction: updated.instruction });
        }
        case "start_now": {
          if (!args.taskId) return errorText("Provide `taskId` for start_now.");
          const { task: updated } = await client.startBeforeCalls(args.taskId);
          return json({ action: "start_now", taskId: updated.id, state: updated.state, startsBeforeCalls: updated.startsBeforeCalls });
        }
        case "continue_when_ready": {
          if (!args.taskId) return errorText("Provide `taskId` for continue_when_ready.");
          const res = await client.continueWhenReady(args.taskId, args.on ?? true);
          return json({ action: "continue_when_ready", taskId: res.task.id, continueWhenReady: Boolean(res.task.continueWhenReady), ...(res.resumed && { resumedTaskId: res.resumed.id }) });
        }
        case "pause_editing": {
          const res = await client.stopEditing(projectId, currentTaskId ? { exceptTaskId: currentTaskId } : undefined);
          return json({ action: "pause_editing", editingPaused: Boolean(res.project.editingPaused), affectedTasks: res.tasks.length });
        }
        case "resume_editing": {
          if (args.model && !args.agent) return errorText("Provide `agent` with `model` for resume_editing: a model belongs to one agent, and the waiting requests may be on several. Nothing was resumed.");
          const choice = args.agent ? { agent: args.agent, ...(args.model && { model: args.model }) } : undefined;
          const res = await client.resumeEditing(projectId, choice);
          return json({ action: "resume_editing", editingPaused: Boolean(res.project.editingPaused), resumedTasks: res.tasks.length });
        }
        case "create": {
          if (task?.kind === "hand_off" || task?.context.spawnedFromTaskId) {
            return errorText("A hand-off or spawned task cannot create new editing tasks.");
          }
          if (!args.text) return errorText("Provide `text` (instruction) for create.");
          const agent = args.agent ?? await resolveDefaultAgent(client, task);
          // This request's effort and speed go with its model, as in run_task. Another model may not have them.
          const own = agent === task?.agent && (!args.model || args.model === task.model) ? task : undefined;
          const skillIds = await resolveSkillIdsByName(client, projectId, args.text, args.skills);
          const targetBranch = args.branch ?? currentBranch;
          const rootId = task ? (task.resumeRootId ?? task.id) : undefined;
          const { task: created } = await client.createTask(projectId, {
            kind: "edit",
            agent,
            ...(args.model ? { model: args.model } : own?.model ? { model: own.model } : {}),
            ...(own?.effort && { effort: own.effort }),
            ...(own?.fast !== undefined && { fast: own.fast }),
            ...(own?.serviceTier && { serviceTier: own.serviceTier }),
            instruction: args.text,
            context: {
              ...(targetBranch && { branch: targetBranch }),
              message: args.text,
              ...(skillIds && { skillIds }),
              ...(rootId && { spawnedFromTaskId: rootId }),
            },
          });
          return json({ action: "create", taskId: created.id, state: created.state, branch: created.context.branch ?? "main", agent: created.agent, model: created.model });
        }
      }
    },
  );

  // -- Full Scarlet Status --------------------------------------------------

  tool(
    "scarlet_status",
    "Read Scarlet status: renders, active YouTube upload count, learnings, activity, usage, settings, hosts, LUTs, transitions, storage, or projects. Select sections to fetch on demand (default [\"workspace\"]). Also supports media_caches for per-video playback cache status.",
    {
      sections: z.array(z.enum([
        "workspace",
        "renders",
        "youtube",
        "learnings",
        "activity",
        "usage",
        "settings",
        "hosts",
        "luts",
        "transitions",
        "storage",
        "projects",
        "media_caches",
      ])).min(1).max(13).optional().describe("Which sections to fetch (default [\"workspace\"])"),
      activityLimit: z.number().int().min(1).max(100).optional().describe("Number of activity entries when activity is requested (default 30)"),
      usageBy: z.enum(["thread", "task", "agent", "model", "day"]).optional().describe("Grouping when usage is requested (default thread)"),
    },
    async ({ sections, activityLimit = 30, usageBy = "thread" }) => {
      const wanted = new Set(sections?.length ? sections : ["workspace"]);
      const out: Record<string, unknown> = {};
      const jobs: Promise<void>[] = [];

      const safe = async <T>(key: string, fn: () => Promise<T>) => {
        try {
          out[key] = await fn();
        } catch (err) {
          out[key] = { unavailable: err instanceof Error ? err.message : String(err) };
        }
      };

      // The model can see how much work is active without fetching the channel, sign-in URL or upload history.
      if (wanted.has("workspace") || wanted.has("youtube")) {
        const state = client.workspaceState(projectId, { summary: true });
        if (wanted.has("workspace")) jobs.push(safe("workspace", async () => (await state).summary));
        if (wanted.has("youtube")) jobs.push(safe("youtube", async () => ({ activeUploads: (await state).summary.activeYoutubeUploads })));
      }
      if (wanted.has("renders")) jobs.push(safe("renders", async () => {
        const [{ renders, currentDeliveryKey }, activeExports] = await Promise.all([
          client.renders(projectId),
          client.exports().catch(() => ({ renders: [] })),
        ]);
        return {
          currentDeliveryKey,
          activeExports: activeExports.renders.filter(r => r.projectId === projectId),
          recentRenders: renders.slice(0, 30),
        };
      }));
      if (wanted.has("learnings")) jobs.push(safe("learnings", async () => (await client.learnings(projectId)).learnings));
      if (wanted.has("activity")) jobs.push(safe("activity", async () => (await client.activity(projectId, { limit: activityLimit })).activity));
      if (wanted.has("usage")) jobs.push(safe("usage", async () => client.projectUsage(projectId, usageBy)));
      if (wanted.has("settings")) jobs.push(safe("settings", async () => {
        const [s, localModel] = await Promise.all([
          client.settings(),
          client.localModelStatus().catch(() => undefined),
        ]);
        const mediaChoices = deps.standalone ? await client.get<Record<string, string[]>>("/settings/media-choices").catch(() => undefined) : undefined;
        return { ...s, ...(localModel && { localModel }), ...(mediaChoices && { mediaChoices }) };
      }));
      if (wanted.has("hosts")) jobs.push(safe("hosts", async () => (await client.hosts()).hosts));
      if (wanted.has("luts")) jobs.push(safe("luts", async () => (await client.luts()).luts));
      if (wanted.has("transitions")) jobs.push(safe("transitions", async () => (await client.transitions()).packs));
      if (wanted.has("storage")) jobs.push(safe("storage", async () => client.storage()));
      if (wanted.has("projects")) jobs.push(safe("projects", async () => {
        const [{ projects }, trashed] = await Promise.all([
          client.projects(),
          client.trash().catch(() => ({ projects: [] })),
        ]);
        return {
          currentProjectId: projectId,
          projects: projects.map(p => ({
            id: p.id, name: p.name, archived: Boolean(p.archived), mediaPaused: Boolean(p.mediaPaused),
            mediaCount: p.mediaCount, duration: p.duration, pendingChanges: p.pendingChanges, openNotes: p.openNotes,
            activity: p.activity, updatedAt: p.updatedAt,
          })),
          trashCount: trashed.projects.length,
        };
      }));
      if (wanted.has("media_caches")) jobs.push(safe("media_caches", async () => (await client.sourceCaches(projectId)).caches));

      await Promise.all(jobs);
      return text(clipJson(out, maxChars));
    },
  );

  // -- Project Settings, Media, Notes, Learnings, Skills, Exports -----------

  tool(
    "project_update",
    "Update project name, video format settings, mediaPaused, or archived. Pass aspect, width, height, fps, background, name, mediaPaused, or archived when asked.",
    {
      name: z.string().trim().min(1).max(120).optional().describe("New project name"),
      aspect: z.enum(["16:9", "9:16", "1:1", "4:5"]).optional().describe("Aspect ratio"),
      width: z.number().int().min(128).max(7680).optional().describe("Canvas width in pixels"),
      height: z.number().int().min(128).max(7680).optional().describe("Canvas height in pixels"),
      fps: z.number().positive().max(120).optional().describe("Project frame rate"),
      background: z.string().min(1).max(32).optional().describe("Canvas background color hex (e.g. #000000)"),
      mediaPaused: z.boolean().optional().describe("Pause or resume background media caching and transcription"),
      archived: z.boolean().optional().describe("Archive or unarchive this project"),
    },
    async (args) => {
      if (args.background !== undefined) return refuseBackground(args.background);
      const settings: Partial<ProjectSettings> = {
        ...(args.aspect !== undefined && { aspect: args.aspect }),
        ...(args.width !== undefined && { width: args.width }),
        ...(args.height !== undefined && { height: args.height }),
        ...(args.fps !== undefined && { fps: args.fps }),
      };
      const body: Record<string, unknown> = {
        ...(args.name !== undefined && { name: args.name }),
        ...(Object.keys(settings).length > 0 && { settings }),
        ...(args.mediaPaused !== undefined && { mediaPaused: args.mediaPaused }),
        ...(args.archived !== undefined && { archived: args.archived }),
      };
      if (!Object.keys(body).length) {
        return errorText("Provide at least one field to update (name, aspect, width, height, fps, mediaPaused, or archived).");
      }
      const { project } = await client.updateProject(projectId, body);
      return json({
        id: project.id,
        name: project.name,
        branch: project.branch,
        settings: project.settings,
        mediaPaused: Boolean(project.mediaPaused),
        archived: Boolean(project.archived),
      });
    },
  );

  // A chat task must never be able to replace a source by passing an arbitrary local path.
  const canRelink = !taskId && !task;
  const mediaActions = ["transcribe", "set_audio_track", "set_voice_roles", "remove", "pause_processing", "resume_processing"] as const;
  tool(
    "media_manage",
    'Transcribe, set audio track or voice roles, remove, or pause media. Actions: transcribe, set_audio_track ("all" or 0-based index), set_voice_roles (inputs 1..3 over source from–to), remove (unused unreadable file), pause_processing, or resume_processing.' +
      (canRelink ? " Use relink to locate an original by local path. For unused media, set_aside is reversible in Media. Removing a readable file requires one-time editor approval and deletes the library copy. Linked originals stay on disk." : ""),
    {
      action: canRelink ? z.enum([...mediaActions, "relink", "set_aside"]) : z.enum(mediaActions),
      mediaId: z.string().min(1).optional().describe("Media asset id (required except for pause_processing / resume_processing)"),
      provider: z.string().trim().min(1).max(80).optional().describe("For transcribe: optional transcription provider override"),
      audioTrack: z.string().trim().min(1).max(16).optional().describe("For set_audio_track: \"all\" or 0-based audio track index such as \"0\" or \"1\""),
      meInput: z.number().int().min(1).max(3).optional().describe("For set_voice_roles: 1-based input index for the speaker's own voice (1..3)"),
      otherInput: z.number().int().min(1).max(3).optional().describe("For set_voice_roles: 1-based input index for the other speaker's voice (1..3)"),
      from: z.number().min(0).optional().describe("For set_voice_roles: reference range start in source seconds"),
      to: z.number().positive().optional().describe("For set_voice_roles: reference range end in source seconds (up to 60 s window)"),
      ...(canRelink && { path: z.string().min(1).max(4096).optional().describe("For relink: absolute local file path") }),
    },
    async (args, signal) => {
      switch (args.action) {
        case "pause_processing":
        case "resume_processing": {
          const paused = args.action === "pause_processing";
          const { project } = await client.updateProject(projectId, { mediaPaused: paused });
          return json({ action: args.action, mediaPaused: Boolean(project.mediaPaused) });
        }
        case "transcribe": {
          if (!args.mediaId) return errorText("Provide `mediaId` for transcribe.");
          const { task: started } = await client.transcribe(args.mediaId, args.provider);
          return json({ action: "transcribe", mediaId: args.mediaId, taskId: started.id, state: started.state });
        }
        case "set_audio_track": {
          if (!args.mediaId || !args.audioTrack) return errorText("Provide `mediaId` and `audioTrack` (\"all\" or a non-negative track index) for set_audio_track.");
          let track: AudioTrackSelection;
          if (args.audioTrack.toLowerCase() === "all") {
            track = "all";
          } else {
            const parsed = Number(args.audioTrack);
            if (!Number.isInteger(parsed) || parsed < 0) return errorText("`audioTrack` must be \"all\" or a non-negative integer string like \"0\" or \"1\".");
            track = parsed;
          }
          const { media } = await client.setMediaAudioTrack(args.mediaId, track);
          return json({ action: "set_audio_track", mediaId: media.id, name: media.name, audioTrack: media.audioTrack ?? 0 });
        }
        case "set_voice_roles": {
          if (!args.mediaId || args.meInput === undefined || args.otherInput === undefined || args.from === undefined || args.to === undefined) {
            return errorText("Provide `mediaId`, `meInput`, `otherInput`, `from`, and `to` for set_voice_roles.");
          }
          if (args.meInput === args.otherInput) return errorText("`meInput` and `otherInput` must be different inputs.");
          const { media } = await client.setMediaVoiceRoles(args.mediaId, {
            roles: { me: args.meInput, other: args.otherInput },
            from: args.from,
            to: args.to,
          });
          return json({ action: "set_voice_roles", mediaId: media.id, voiceRoles: media.voiceRoles });
        }
        case "relink": {
          if (!canRelink) return errorText("Only the editor or an approved external client can relink a local file.");
          if (!args.mediaId || typeof args.path !== "string" || !args.path) return errorText("Provide `mediaId` and `path` for relink.");
          const { media } = await client.relinkMedia(projectId, args.mediaId, args.path);
          return json({ action: "relink", mediaId: media.id, name: media.name, status: media.status, missing: Boolean(media.missing) });
        }
        case "set_aside":
        case "remove": {
          if (!args.mediaId) return errorText("Provide `mediaId` for cleanup.");
          if (canRelink) return json({ action: args.action, mediaId: args.mediaId,
            ...await client.cleanupMedia(projectId, args.mediaId, args.action, signal) });
          await client.removeMedia(projectId, args.mediaId);
          return json({ action: "remove", mediaId: args.mediaId, removed: true });
        }
      }
    },
  );

  tool(
    "note_manage",
    "Create or update timeline or raw-file Notes mode notes. Action create adds a note at time (and optional end; pass mediaId for raw-file Notes mode); action update edits text or state (open, in_progress, resolved, dismissed). Use note_reply to reply and notes_list to read.",
    {
      action: z.enum(["create", "update"]),
      noteId: z.string().min(1).optional().describe("Note id (required for action update)"),
      text: z.string().trim().min(1).max(4000).optional().describe("Note text (required for create, optional for update)"),
      time: z.number().min(0).optional().describe("For create: position in timeline seconds, or source seconds when mediaId is given"),
      end: z.number().min(0).optional().describe("For create: optional end time in seconds"),
      mediaId: z.string().min(1).optional().describe("For create: attach note to a raw file in Notes mode instead of the timeline"),
      version: z.string().min(1).optional().describe("For create on the timeline: version id (defaults to head)"),
      clipIds: z.array(z.string().min(1)).optional().describe("For create: optional clip ids this note refers to"),
      changeId: z.string().min(1).optional().describe("For create: optional change id this note refers to"),
      state: z.enum(["open", "in_progress", "resolved", "dismissed"]).optional().describe("For update: new note state"),
    },
    async (args) => {
      if (args.action === "create") {
        if (!args.text || args.time === undefined) {
          return errorText("Provide `text` and `time` for note_manage create.");
        }
        const { note } = await client.createNote(projectId, {
          text: args.text,
          time: args.time,
          ...(args.end !== undefined && { end: args.end }),
          ...(args.mediaId && { mediaId: args.mediaId }),
          ...(args.version && { version: args.version }),
          ...(args.clipIds?.length && { clipIds: args.clipIds }),
          ...(args.changeId && { changeId: args.changeId }),
        });
        return json({ action: "create", note });
      }
      if (!args.noteId) return errorText("Provide `noteId` for note_manage update.");
      if (args.text === undefined && args.state === undefined) {
        return errorText("Provide `text` or `state` for note_manage update.");
      }
      const { note } = await client.updateNote(args.noteId, {
        ...(args.text !== undefined && { text: args.text }),
        ...(args.state !== undefined && { state: args.state }),
      });
      return json({ action: "update", note });
    },
  );

  tool(
    "learning_manage",
    "Approve, revise, or decline a pending learning rule when asked. Read pending rules with scarlet_status sections: [\"learnings\"]. Only act when the editor asks.",
    {
      action: z.enum(["approve", "revise", "decline"]),
      learningId: z.string().min(1).describe("Learning id from scarlet_status"),
      // As the engine takes it (ReviseLearningRequest). With that one's pattern, Gemini would read the field as raw JSON schema.
      rule: z.string().trim().min(1).max(280).refine(rule => !/[\r\n]/.test(rule), "Write the rule on one line.").optional()
        .describe("For action revise: updated rule wording, one line of up to 280 characters"),
      skillId: z.string().min(1).optional().describe("For action approve: optional target skill id override"),
    },
    async (args) => {
      switch (args.action) {
        case "approve": {
          const { learning } = await client.approveLearning(projectId, args.learningId, args.skillId ? { skillId: args.skillId } : {});
          return json({ action: "approve", learning });
        }
        case "revise": {
          if (!args.rule) return errorText("Provide `rule` for learning_manage revise.");
          const { learning } = await client.reviseLearning(projectId, args.learningId, { rule: args.rule });
          return json({ action: "revise", learning });
        }
        case "decline": {
          const { learning } = await client.declineLearning(projectId, args.learningId);
          return json({ action: "decline", learning });
        }
      }
    },
  );

  const skillActions = ["create", "update", "toggle", "delete", "edit_with_agent", "from_change"] as const;
  tool(
    "skill_manage",
    deps.standalone
      ? "Manage skills when asked. Read an existing skill with skills_list (skillId, includeVersion: true). Use patch for exact, non-overlapping replacements in the original content or append to add instructions. Both take skillId and optional baseVersion and save one version or none. Use update for whole content or metadata."
      : "Create, update, toggle, delete, revise, or draft a skill when asked. Actions: create, update, toggle, delete, edit_with_agent, or from_change. Use skills_list (with includeDisabled: true if needed) to inspect existing skills first. To save something from this request into a skill, read the skill, then update it with its whole content and your addition where it belongs, the exact settings you used included; Scarlet keeps the earlier version in the skill's history. A look, a transition, a sound or a caption style the editor wants across videos belongs in a style guide (style_guide_manage) when they name one.",
    {
      action: deps.standalone ? z.enum([...skillActions, "patch", "append"]) : z.enum(skillActions),
      ...(deps.standalone && {
        baseVersion: SkillPatchRequest.shape.baseVersion.describe("For patch or append, refuse to save if the skill has changed since this version."),
        text: SkillAppendRequest.shape.text.optional().describe("For append, text to add at the end of the skill or section."),
        afterHeading: SkillAppendRequest.shape.afterHeading.describe("For append, the exact title of one Markdown heading, optionally with its # marks."),
        edits: SkillPatchRequest.shape.edits.optional().describe("For patch, each oldText must appear exactly once. Empty newText deletes it."),
      }),
      skillId: z.string().min(1).optional().describe(deps.standalone
        ? "Skill id or exact name for changes to an existing skill"
        : "Skill id or exact name (for update, toggle, delete, edit_with_agent)"),
      name: z.string().trim().min(1).max(80).optional().describe("Lowercase hyphenated slug (e.g. \"podcast-clean\") for create, from_change, or renaming in update"),
      description: z.string().trim().min(1).max(300).optional().describe("One-line skill summary for create or update"),
      content: z.string().min(1).max(60000).optional().describe("Markdown instructions (with or without YAML frontmatter) for create or update"),
      enabled: z.boolean().optional().describe("Whether the skill is enabled (for toggle, create, or update)"),
      favorite: z.boolean().optional().describe("Pin to top of / skills menu (for create or update)"),
      prompt: z.string().trim().min(1).max(4000).optional().describe("For edit_with_agent: requested revision in plain words"),
      changeId: z.string().min(1).optional().describe("For from_change: approved change id to learn the skill from"),
    },
    async (args) => {
      if (args.action !== "patch" && args.action !== "append" &&
        [args.baseVersion, args.edits, args.text, args.afterHeading].some(value => value !== undefined)) {
        return errorText("Use baseVersion, edits, text or afterHeading only with patch or append.");
      }
      const hasHeader = (content: string) => /^---\r?\n[\s\S]*?\r?\n---/.test(content);
      const wrapContent = (name: string, description: string | undefined, content: string) =>
        hasHeader(content)
          ? content
          : `---\nname: ${name}\ndescription: ${JSON.stringify(description ?? "")}\n---\n\n${content.trim()}\n`;
      /** Text written from another version of a skill isn't saved over this one. The model gets this one to make its change on. */
      const madeOnAnother = (skill: Skill, why: string) => {
        skillVersions.set(skill.id, skill.version);
        return errorText(`Nothing was saved: ${why}. Make your change to the skill as it is now and update it again:\n\n${skill.content}`);
      };

      switch (args.action) {
        case "patch":
        case "append": {
          const { skillId, ...request } = args;
          if (!skillId) return errorText("Provide the skillId or exact name of the skill to change.");
          const body = SkillTextEditRequest.parse(request);
          const existing = await findSkill(client, projectId, skillId);
          const { skill } = await client.editSkillText(existing.id, body);
          if (skillVersions.get(skill.id) === skill.version - 1) skillVersions.set(skill.id, skill.version);
          return json({ action: args.action, skill: { id: skill.id, name: skill.name, version: skill.version } });
        }
        case "create": {
          if (!args.name || !args.content) return errorText("Provide `name` (lowercase slug) and `content` for skill_manage create.");
          const slug = SkillSlug.safeParse(args.name);
          if (!slug.success) return errorText("Skill `name` must be lowercase letters, digits, and hyphens (e.g. \"my-skill\").");
          const { skill } = await client.createSkill({
            name: slug.data,
            ...(args.description !== undefined && { description: args.description }),
            content: wrapContent(slug.data, args.description, args.content),
            ...(args.enabled !== undefined && { enabled: args.enabled }),
            ...(args.favorite !== undefined && { favorite: args.favorite }),
          });
          skillVersions.set(skill.id, skill.version);
          return json({ action: "create", skill: { id: skill.id, name: skill.name, description: skill.description, enabled: skill.enabled, version: skill.version } });
        }
        case "update": {
          if (!args.skillId) return errorText("Provide `skillId` (id or exact name) for skill_manage update.");
          const existing = await findSkill(client, projectId, args.skillId);
          let nextName = existing.name;
          if (args.name !== undefined) {
            const slug = SkillSlug.safeParse(args.name);
            if (!slug.success) return errorText("Skill `name` must be lowercase letters, digits, and hyphens (e.g. \"my-skill\").");
            nextName = slug.data;
          }
          // The model can know a skill from its prompt or from before it stopped to ask, and the editor can have saved it
          // since. A script's every call is a session of its own, so an outside tool's text goes in unread.
          if (args.content !== undefined && !deps.standalone && !skillVersions.has(existing.id)) {
            return madeOnAnother(existing, `this run hasn't read ${existing.name}, which may have changed since you last saw it`);
          }
          let content = args.content, kept: string[] = [];
          if (content !== undefined && hasHeader(existing.content)) {
            // The model writes the instructions. What the skill runs, builds on and is filed under stays in its header.
            const saved = reviseSkillContent({ name: nextName, content: existing.content },
              { description: args.description ?? parseFrontmatter(existing.content).description ?? existing.description, instructions: content });
            if (hasHeader(content)) ({ content, kept } = keepHeaderLines(content, saved));
            else content = saved;
          } else if (content !== undefined) content = wrapContent(nextName, args.description ?? existing.description, content);
          const description = args.description ?? (content !== undefined && followsHeader(existing) ? parseFrontmatter(content).description : undefined);
          let skill: Skill;
          try {
            ({ skill } = await client.updateSkill(existing.id, {
              ...(args.name !== undefined && { name: nextName }),
              ...(description !== undefined && { description }),
              ...(content !== undefined && { content, baseVersion: skillVersions.get(existing.id) }),
              ...(args.enabled !== undefined && { enabled: args.enabled }),
              ...(args.favorite !== undefined && { favorite: args.favorite }),
            }));
          } catch (err) {
            if (!(err instanceof ScarletApiError) || err.code !== "skill_changed") throw err;
            const latest = await findSkill(client, projectId, existing.id);
            return madeOnAnother(latest, `${latest.name} was saved again after you read it`);
          }
          if (content !== undefined) skillVersions.set(skill.id, skill.version);
          return json({ action: "update", skill: { id: skill.id, name: skill.name, description: skill.description, enabled: skill.enabled, version: skill.version },
            ...(kept.length && { kept, note: "Your header left these lines of the skill's out, so they stay. To take one away, write its key with nothing after it." }) });
        }
        case "toggle": {
          if (!args.skillId) return errorText("Provide `skillId` (id or exact name) for skill_manage toggle.");
          const existing = await findSkill(client, projectId, args.skillId);
          const nextEnabled = args.enabled ?? !existing.enabled;
          const { skill } = await client.updateSkill(existing.id, { enabled: nextEnabled });
          return json({ action: "toggle", skill: { id: skill.id, name: skill.name, enabled: skill.enabled } });
        }
        case "delete": {
          if (!args.skillId) return errorText("Provide `skillId` (id or exact name) for skill_manage delete.");
          const existing = await findSkill(client, projectId, args.skillId);
          await client.deleteSkill(existing.id);
          return json({ action: "delete", deleted: { id: existing.id, name: existing.name } });
        }
        case "edit_with_agent": {
          if (!args.skillId || !args.prompt) return errorText("Provide `skillId` and `prompt` for skill_manage edit_with_agent.");
          const existing = await findSkill(client, projectId, args.skillId);
          const { task: started } = await client.editSkill(existing.id, { prompt: args.prompt });
          return json({ action: "edit_with_agent", skill: existing.name, taskId: started.id, state: started.state });
        }
        case "from_change": {
          if (!args.changeId || !args.name) return errorText("Provide `changeId` and `name` for skill_manage from_change.");
          const slug = SkillSlug.safeParse(args.name);
          if (!slug.success) return errorText("Skill `name` must be lowercase letters, digits, and hyphens.");
          const { task: started } = await client.skillFromChange(args.changeId, slug.data);
          return json({ action: "from_change", changeId: args.changeId, name: slug.data, taskId: started.id, state: started.state });
        }
      }
    },
  );

  // -- Library style guides (the editor's @name styles) ----------------------

  // A style's lists and rules, and Talking to you, are saved whole from what was just read. A harness can send several
  // such saves at once, and one that reads before another is saved would write over what that one changed.
  let saving: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(whole: boolean, save: () => Promise<T>): Promise<T> => {
    if (!whole) return save();
    const run = async () => {
      for (let attempt = 1; ; attempt++) {
        try {
          return await save();
        } catch (err) {
          // Another request saved the style in between: add to what it says now.
          if (attempt === 10 || !(err instanceof ScarletApiError) || err.code !== "style_guide_changed") throw err;
        }
      }
    };
    const turn = saving.then(run, run);
    saving = turn;
    return turn;
  };

  const styleSummary = (g: StyleGuideRecord) => ({
    id: g.id, name: g.name, description: g.description, isDefault: g.isDefault,
    transitions: g.transitions.map(t => ({ id: t.id, name: t.name, type: t.type, duration: t.duration, direction: t.direction,
      ...(t.graphicId && { graphicId: t.graphicId }), ...(t.packId && { packId: t.packId }), ...(t.soundId && { soundId: t.soundId }), ...(t.isDefault && { isDefault: true }) })),
    graphics: (g.graphics ?? []).map(gr => ({ id: gr.id, name: gr.name, kind: gr.kind, ...(gr.assetId && { assetId: gr.assetId }) })),
    sounds: g.sounds.map(s => ({ id: s.id, name: s.name, source: s.source, volumeDb: s.volumeDb })),
    ...(g.shots?.length && { shots: g.shots.map(s => ({ id: s.id, name: s.name, when: s.when })) }),
    hasCaptionStyle: Boolean(g.captionStyle), hasColorLook: Boolean(g.colorLook), assets: styleFiles(g, g.assets).length,
  });
  /** Items of a list kept, replaced or added by id, in place, with the ones named to go taken out. */
  function merged<T extends { id: string }>(current: readonly T[], upserts: readonly T[] | undefined, removeIds: readonly string[] | undefined): { list: T[]; missing: string[] } {
    const gone = new Set(removeIds ?? []);
    const missing = [...gone].filter(id => !current.some(item => item.id === id));
    const list = current.filter(item => !gone.has(item.id));
    for (const item of upserts ?? []) {
      const at = list.findIndex(existing => existing.id === item.id);
      if (at >= 0) list[at] = item;
      else list.push(item);
    }
    return { list, missing };
  }

  const builtInIds = BUILT_IN_STYLE_SOUNDS.map(s => s.id).join(", ");
  function validateStyleRefs(
    guideName: string,
    assetIds: ReadonlySet<string>,
    graphicsToCheck: readonly StyleGuideGraphic[] | undefined,
    knownGraphicIds: ReadonlySet<string>,
    soundsToCheck: readonly StyleGuideSound[] | undefined,
    knownSoundIds: ReadonlySet<string>,
    transitionsToCheck: readonly StyleGuideTransition[] | undefined,
    colorLook: StyleGuideColorLook | null | undefined,
  ): string | undefined {
    for (const gr of graphicsToCheck ?? []) {
      if (gr.assetId && !assetIds.has(gr.assetId)) {
        return `Graphic "${gr.name}" needs an assetId attached to @${guideName}. Attach the file with attach_file first.`;
      }
    }
    for (const s of soundsToCheck ?? []) {
      if (s.source === "builtin" && (!s.builtInId || !findBuiltInStyleSound(s.builtInId))) {
        return `Sound "${s.name}" needs a valid builtInId (${builtInIds}).`;
      }
      if (s.source === "asset" && (!s.assetId || !assetIds.has(s.assetId))) {
        return `Sound "${s.name}" needs an assetId attached to @${guideName}. Attach the audio file with attach_file first.`;
      }
    }
    for (const t of transitionsToCheck ?? []) {
      if (t.type === "sting" && (!t.graphicId || !knownGraphicIds.has(t.graphicId))) {
        return `Sting transition "${t.name}" needs a graphicId in @${guideName}. Add the sting graphic in graphics first.`;
      }
      if (t.graphicId && t.type !== "sting" && !knownGraphicIds.has(t.graphicId)) {
        return `"${t.name}" references a graphic @${guideName} doesn't have. Add it in graphics first.`;
      }
      if (!t.soundId) continue;
      if (t.soundId.startsWith("builtin:")) {
        if (!findBuiltInStyleSound(t.soundId.slice("builtin:".length))) {
          return `"${t.name}" pairs unknown built-in sound "${t.soundId}". Valid starter sounds: ${builtInIds}.`;
        }
      } else if (!knownSoundIds.has(t.soundId)) {
        return `"${t.name}" pairs a sound @${guideName} doesn't have. Add the sound in sounds (a built-in starter, or a file attached with attach_file), or pair "builtin:<slug>".`;
      }
    }
    for (const ref of colorLook?.references ?? []) {
      if (!assetIds.has(ref.assetId)) return `Attach the reference still to @${guideName} first with attach_file.`;
    }
    if (colorLook?.lutAssetId && !assetIds.has(colorLook.lutAssetId)) {
      return `LUT asset "${colorLook.lutAssetId}" isn't attached to @${guideName}. Attach the .cube/.3dl file with attach_file first.`;
    }
    return undefined;
  }

  tool(
    "style_guide_manage",
    "Save to the editor's library style guides (the @name styles every project can use) when they ask: add or change a preferred transition, a reusable graphic/sting/overlay/intro/outro, a sound effect, the caption style, the colour look or the guide's written rules, rename or take out a saved shot, attach a file to a guide, create a guide, or have Scarlet redesign one in its own chat. Read the guide with style_guide_get first. " +
      "To save something made in this request (\"save this swipe in @brand\"), read it from the timeline with timeline_get and save its exact settings: a transition's type, duration, direction, colour, graphicId (for sting) and pack (packId, packName, packMode) with any sound it is paired with, a graphic's HTML or attached asset, a caption track's style, or a colour effect's values (and attach its .cube/.3dl LUT with attach_file lutFile first when it uses one). A whole layout (\"keep this shot\") is saved with timeline_propose offerShot. " +
      "update merges: transitions, graphics and sounds are added, or replaced when their id is already in the guide, and every other item stays; removeTransitionIds, removeGraphicIds and removeSoundIds take items out; isDefault on a transition makes it the one the guide uses unless told otherwise, and Scarlet clears it from the others. instructions replaces the written rules whole and addInstructions adds a paragraph after them. Pass captionStyle: null or colorLook: null to clear those sections. A sound the guide doesn't have yet is a built-in starter (source \"builtin\", builtInId) or a file attached first with attach_file (source \"asset\", assetId); a transition pairs one by soundId (\"builtin:<slug>\" or the sound's id). " +
      "For an approved color reference, attach_file copies one graded timelineFrame or an attached PNG/JPEG. Save its returned assetId and optional label in colorLook.references with update, keeping other wanted colorLook fields. Never save a project frame across projects unless the editor asked. Save only transferable grade settings, without masks or camera conversions. " +
      "attach_file adds a project video or sound (mediaId), a project/library LUT (lutFile), a file the editor attached to chat (attachmentId) or a file in the task artifact directory (path) to the guide and returns its assetId. edit_with_agent starts Scarlet on the guide in its own chat with a prompt, for work on its graphics and preview sheet. Changes are saved at once: say in your closing words what you saved and to which guide.",
    {
      action: z.enum(["create", "update", "attach_file", "edit_with_agent"]),
      styleGuideId: z.string().min(1).optional().describe("Style guide id or name, with or without @ (all actions but create)"),
      name: z.string().trim().min(1).max(80).optional().describe("For create: lowercase hyphenated name, used as @name"),
      description: z.string().trim().max(1024).optional().describe("One-line summary of the guide"),
      instructions: z.string().max(128 * 1024).optional().describe("The guide's written rules, replacing them whole"),
      addInstructions: z.string().trim().min(1).max(8000).optional().describe("A paragraph to add after the guide's written rules"),
      captionStyle: UpdateStyleGuideRequest.shape.captionStyle.describe("Structured caption style matching this guide (fontFamily or attached .woff2/.ttf/.otf font path, fontWeight, fontSize, color, backgroundColor, borderRadius, backdropBlur, outlineColor, outlineWidth, shadow, y, align, maxWidth, uppercase, highlightColor, highlightStyle, animation); null clears it"),
      colorLook: StyleGuideColorLook.nullable().optional().describe("The guide's camera colour look; null clears it"),
      transitions: z.array(StyleGuideTransition).max(32).optional().describe("Transitions to add, or to replace by id, each with a short stable id such as tr_swipe"),
      removeTransitionIds: z.array(z.string().min(1)).max(32).optional(),
      graphics: z.array(StyleGuideGraphic).max(64).optional().describe("Reusable graphics, overlays, stings, intros or outros to add, or to replace by id, each with a short stable id such as gfx_lower_third"),
      removeGraphicIds: z.array(z.string().min(1)).max(64).optional(),
      sounds: z.array(StyleGuideSound).max(64).optional().describe("Sound effects to add, or to replace by id, each with a short stable id such as sfx_whoosh"),
      removeSoundIds: z.array(z.string().min(1)).max(64).optional(),
      ...StyleGuideShotEdits.shape,
      isDefault: z.boolean().optional().describe("Whether this guide applies to every project unless another is named"),
      mediaId: z.string().min(1).optional().describe("For attach_file: a video, sound or image in this project's media"),
      timelineFrame: z.object({ version: z.string().min(1), t: z.number().finite().nonnegative() }).strict().optional()
        .describe("For attach_file: copy a still of the saved edit at timeline second t in this project, when the editor wants it saved in a style"),
      lutFile: z.string().min(1).max(4096).optional().describe("For attach_file: a .cube or .3dl LUT file from this project or the LUT library (e.g. from a clip's lut effect)"),
      attachmentId: z.string().min(1).optional().describe("For attach_file: a file the editor attached to chat"),
      path: z.string().min(1).max(4096).optional().describe("For attach_file: a file in the task artifact directory"),
      prompt: z.string().trim().min(1).max(8000).optional().describe("For edit_with_agent: what to change, in plain words"),
    },
    args => inTurn(args.action === "update", async () => {
      const findGuide = async (idOrName: string) => {
        const { styleGuides } = await client.styleGuides();
        const token = idOrName.trim().replace(/^@+/, "");
        const found = styleGuides.find(g => g.id === token) ?? styleGuides.find(g => g.name.toLowerCase() === token.toLowerCase());
        if (!found) throw new Error(`No style guide "@${token}". style_guide_get lists the editor's style guides; create makes a new one.`);
        return found;
      };
      if (args.action === "create") {
        const slug = StyleGuideSlug.safeParse(args.name);
        if (!slug.success) return errorText("Give the new guide a `name` of lowercase letters, digits and hyphens (e.g. \"brand-style\").");
        const graphicList = args.graphics ? merged([], args.graphics, undefined).list : undefined;
        const soundList = args.sounds ? merged([], args.sounds, undefined).list : undefined;
        const rawTransitions = args.transitions ? merged([], args.transitions, undefined).list : undefined;
        const firstDefault = rawTransitions?.find(t => t.isDefault)?.id;
        const transitionList = rawTransitions && firstDefault
          ? rawTransitions.map(t => (t.id === firstDefault || !t.isDefault ? t : { ...t, isDefault: false }))
          : rawTransitions;
        const refErr = validateStyleRefs(
          slug.data,
          new Set(),
          graphicList,
          new Set((graphicList ?? []).map(gr => gr.id)),
          soundList,
          new Set((soundList ?? []).map(s => s.id)),
          transitionList,
          args.colorLook,
        );
        if (refErr) return errorText(refErr);
        const instructions = args.instructions !== undefined || args.addInstructions !== undefined
          ? [args.instructions, args.addInstructions].filter(part => part?.trim()).join("\n\n")
          : undefined;
        const { styleGuide } = await client.createStyleGuide({
          name: slug.data,
          ...(args.description !== undefined && { description: args.description }),
          ...(instructions !== undefined && { instructions }),
          ...(args.captionStyle && { captionStyle: args.captionStyle }),
          ...(args.colorLook && { colorLook: args.colorLook }),
          ...(transitionList?.length && { transitions: transitionList }),
          ...(graphicList?.length && { graphics: graphicList }),
          ...(soundList?.length && { sounds: soundList }),
          ...(args.isDefault !== undefined && { isDefault: args.isDefault }),
        });
        return json({ action: "create", styleGuide: styleSummary(styleGuide) });
      }
      if (!args.styleGuideId) return errorText(`Name the style guide (styleGuideId, its id or @name) for ${args.action}.`);
      const guide = await findGuide(args.styleGuideId);
      switch (args.action) {
        case "update": {
          const transitions = args.transitions || args.removeTransitionIds ? merged(guide.transitions, args.transitions, args.removeTransitionIds) : undefined;
          const graphics = args.graphics || args.removeGraphicIds ? merged(guide.graphics ?? [], args.graphics, args.removeGraphicIds) : undefined;
          const sounds = args.sounds || args.removeSoundIds ? merged(guide.sounds, args.sounds, args.removeSoundIds) : undefined;
          const kept = editShots(guide, args), shots = kept?.shots;
          if (kept?.error) return errorText(kept.error);
          const missing = [...transitions?.missing ?? [], ...graphics?.missing ?? [], ...sounds?.missing ?? []];
          if (missing.length) return errorText(`@${guide.name} has no item ${missing.map(id => `"${id}"`).join(", ")} to take out. style_guide_get shows its transitions, graphics and sounds by id.`);
          // One default transition: the one just made default takes it from the others.
          const newDefault = args.transitions?.find(t => t.isDefault)?.id;
          let transitionList = transitions && newDefault ? transitions.list.map(t => t.id === newDefault || !t.isDefault ? t : { ...t, isDefault: false }) : transitions?.list;
          const knownGraphicIds = new Set((graphics?.list ?? guide.graphics ?? []).map(gr => gr.id));
          const knownSoundIds = new Set((sounds?.list ?? guide.sounds).map(s => s.id));
          // Removing a sound unpairs untouched transitions; removing a graphic removes untouched sting transitions backed by it.
          const removedSounds = new Set((args.removeSoundIds ?? []).filter(id => !knownSoundIds.has(id)));
          const removedGraphics = new Set((args.removeGraphicIds ?? []).filter(id => !knownGraphicIds.has(id)));
          if (removedSounds.size || removedGraphics.size) {
            const touched = new Set((args.transitions ?? []).map(t => t.id));
            const base = transitionList ?? guide.transitions;
            const affected = base.some(t => !touched.has(t.id) && (
              (t.soundId && removedSounds.has(t.soundId))
              || (t.graphicId && removedGraphics.has(t.graphicId))
            ));
            if (affected) {
              let lostDefault = false;
              let cleaned = base
                .filter(t => {
                  if (!touched.has(t.id) && t.type === "sting" && t.graphicId && removedGraphics.has(t.graphicId)) {
                    if (t.isDefault) lostDefault = true;
                    return false;
                  }
                  return true;
                })
                .map(t => {
                  if (touched.has(t.id)) return t;
                  const clearSound = Boolean(t.soundId && removedSounds.has(t.soundId));
                  const clearGraphic = Boolean(t.graphicId && removedGraphics.has(t.graphicId));
                  return clearSound || clearGraphic ? { ...t, ...(clearSound && { soundId: undefined }), ...(clearGraphic && { graphicId: undefined }) } : t;
                });
              if (lostDefault && cleaned.length > 0 && !cleaned.some(t => t.isDefault)) {
                cleaned = cleaned.map((t, i) => (i === 0 ? { ...t, isDefault: true } : t));
              }
              transitionList = cleaned;
            }
          }
          const refErr = validateStyleRefs(
            guide.name,
            new Set(guide.assets.map(a => a.id)),
            args.graphics,
            knownGraphicIds,
            args.sounds,
            knownSoundIds,
            args.transitions,
            args.colorLook,
          );
          if (refErr) return errorText(refErr);
          const instructions = args.instructions !== undefined || args.addInstructions !== undefined
            ? [args.instructions ?? guide.instructions, args.addInstructions].filter(part => part?.trim()).join("\n\n")
            : undefined;
          const body = {
            ...(args.description !== undefined && { description: args.description }),
            ...(instructions !== undefined && { instructions }),
            ...(args.captionStyle !== undefined && { captionStyle: args.captionStyle }),
            ...(args.colorLook !== undefined && { colorLook: args.colorLook }),
            ...(transitionList && { transitions: transitionList }),
            ...(graphics && { graphics: graphics.list }),
            ...(sounds && { sounds: sounds.list }),
            ...(shots && { shots }),
            ...(args.isDefault !== undefined && { isDefault: args.isDefault }),
          };
          if (!Object.keys(body).length) return errorText("Give at least one thing to save: description, instructions or addInstructions, captionStyle, colorLook, transitions, graphics, sounds, shots, their removals, or isDefault.");
          const { styleGuide } = await client.updateStyleGuide(guide.id, { ...body, baseUpdatedAt: guide.updatedAt });
          return json({ action: "update", saved: Object.keys(body), styleGuide: styleSummary(styleGuide) });
        }
        case "attach_file": {
          if ([args.mediaId, args.lutFile, args.attachmentId, args.path, args.timelineFrame].filter(Boolean).length !== 1) return errorText("Give one file for attach_file: mediaId, lutFile, attachmentId, path or timelineFrame.");
          let saved: Awaited<ReturnType<ScarletClient["uploadStyleGuideAsset"]>>;
          if (args.timelineFrame) {
            const { version, t } = args.timelineFrame;
            const { pictures } = await client.timelineColorPictures(projectId, { version, times: [t], width: 768 });
            const picture = pictures[0];
            if (!picture?.png) return errorText("That frame of this edit was unavailable. Choose another moment.");
            const image = new Blob([Buffer.from(picture.png, "base64")], { type: "image/png" });
            saved = await client.uploadStyleGuideAsset(guide.id, image, `color-${Math.round(picture.time * 1000)}ms.png`);
          } else if (args.mediaId) {
            const { project } = await session.getProject();
            if (!project.media.some(m => m.id === args.mediaId)) return errorText(`No media ${args.mediaId} in this project.`);
            saved = await client.uploadStyleGuideAsset(guide.id, { mediaId: args.mediaId });
          } else if (args.lutFile) {
            saved = await client.uploadStyleGuideAsset(guide.id, { projectId, lutFile: args.lutFile });
          } else if (args.attachmentId) {
            saved = await client.uploadStyleGuideAsset(guide.id, { projectId, attachmentId: args.attachmentId });
          } else {
            saved = await client.uploadStyleGuideAsset(guide.id, new Blob([await readArtifact(await artifactDir(), args.path!)]), basename(args.path!));
          }
          return json({ action: "attach_file", styleGuide: guide.name, assetId: saved.asset.id, name: saved.asset.name, ...(saved.duration !== undefined && { duration: saved.duration }) });
        }
        case "edit_with_agent": {
          if (!args.prompt) return errorText("Give a `prompt` for edit_with_agent.");
          const { task: started } = await client.editStyleGuide(guide.id, { prompt: args.prompt });
          return json({ action: "edit_with_agent", styleGuide: guide.name, taskId: started.id, state: started.state });
        }
      }
    }),
  );

  // -- App preferences the editor can safely change in a sentence -----------

  tool(
    "settings_update",
    "Change one of the editor's standing preferences for Scarlet when they ask, in every project: Talking to you (talkingToYou: how Scarlet writes to them in the chat and on its cards, in their words; addToTalkingToYou adds a line to what is there, talkingToYou replaces it whole), checkIn (which edits and unresolved findings they want to check: less, balanced or more) and learningChecks (whether Scarlet reads each request for a rule to offer for their skills). Read the current values with scarlet_status sections [\"settings\"] first. Say in your closing words what you changed." +
      (deps.standalone ? " Request media preferences separately using mediaChoices and transcriptionProvider. Scarlet shows the exact changes to the local editor for one-time approval. Do not retry a refusal without a new request." : ""),
    {
      talkingToYou: z.string().max(TALKING_TO_YOU_MAX).optional().describe("Replaces Talking to you whole; empty clears it"),
      addToTalkingToYou: z.string().trim().min(1).max(500).optional().describe("A line to add after what Talking to you already says"),
      checkIn: CheckIn.optional(),
      learningChecks: z.boolean().optional(),
      ...(deps.standalone && MediaPreferenceRequest.shape),
    },
    (args, signal) => inTurn(args.addToTalkingToYou !== undefined || args.talkingToYou !== undefined, async () => {
      if (deps.standalone && Object.keys(args).some(key => Object.hasOwn(MediaPreferenceRequest.shape, key))) {
        const media = MediaPreferenceRequest.safeParse(args);
        if (!media.success) return errorText("Send media preferences separately from writing, check-in and learning preferences.");
        return json(await client.requestMediaPreferences(projectId, media.data, signal));
      }
      if (args.talkingToYou !== undefined && args.addToTalkingToYou !== undefined) return errorText("Give talkingToYou or addToTalkingToYou, not both.");
      const patch: Partial<ServerSettings> = {
        ...(args.checkIn !== undefined && { checkIn: args.checkIn }),
        ...(args.learningChecks !== undefined && { learningChecks: args.learningChecks }),
        ...(args.talkingToYou !== undefined && { talkingToYou: args.talkingToYou.trim() }),
      };
      if (args.addToTalkingToYou !== undefined) {
        const { settings } = await client.settings();
        const next = [settings.talkingToYou?.trim(), args.addToTalkingToYou].filter(Boolean).join("\n");
        if (next.length > TALKING_TO_YOU_MAX) return errorText(`Talking to you would run past ${TALKING_TO_YOU_MAX} characters. Replace it whole with talkingToYou, shorter.`);
        patch.talkingToYou = next;
      }
      if (!Object.keys(patch).length) return errorText("Give at least one preference to change: talkingToYou or addToTalkingToYou, checkIn or learningChecks.");
      const { settings } = await client.updateSettings(patch);
      return json({ saved: Object.keys(patch), settings: { talkingToYou: settings.talkingToYou, checkIn: settings.checkIn, learningChecks: settings.learningChecks } });
    }),
  );

  tool(
    "export_manage",
    "Point the editor to Export, export captions or compute YouTube chapters. Use open_export when asked to render, export, save or publish the video. It adds an Open Export button to the reply. For a file, pass start and end if the editor asked for a range. For YouTube, pass destination youtube so the editor can review and start the upload in Export. Only the editor can start or cancel uploads. Use export_captions for .srt/.vtt files in the artifact folder and youtube_chapters for chapter timestamps.",
    {
      action: z.enum(["open_export", "export_captions", "youtube_chapters"]),
      version: z.string().min(1).optional().describe("Timeline version id (defaults to current mix head)"),
      destination: z.enum(["file", "youtube"]).optional().describe("For open_export, defaults to file"),
      start: z.number().min(0).optional().describe("For open_export or export_captions: optional range start in timeline seconds"),
      end: z.number().min(0).optional().describe("For open_export or export_captions: optional range end in timeline seconds"),
      format: z.enum(["srt", "vtt"]).optional().describe("For export_captions: caption format (default srt)"),
      trackId: z.string().min(1).optional().describe("For export_captions: specific caption track id"),
      path: z.string().min(1).max(4096).optional().describe("For export_captions: output path inside the artifact folder"),
    },
    async (args) => {
      const resolveVersion = async () => {
        if (args.version && args.version !== "head") return args.version;
        const { project } = await session.getHeader();
        if (!project.head) throw new Error("This mix has no timeline version yet.");
        return project.head;
      };

      switch (args.action) {
        case "open_export": {
          // Export opens on the mix as it is now: its button for any other version would save the wrong video.
          if (args.version && args.version !== "head" && args.version !== (await session.getHeader()).project.head) {
            return errorText(`No Open Export button was added: Export opens on this mix as it is now, not on version ${args.version}. Leave version out to export it as it is now. For another mix, switch to it with mix_manage and tell the editor to open Export from the ⋯ menu. For an earlier version, make a mix from it with version_create for them to export, or restore it with version_restore if they want it back.`);
          }
          const youtube = args.destination === "youtube";
          let range: { start: number; end: number } | undefined;
          if (args.start !== undefined || args.end !== undefined) {
            if (youtube) return errorText("YouTube uploads the whole edit. For a range, choose a file export.");
            if (args.start === undefined || args.end === undefined || !Number.isFinite(args.start) || !Number.isFinite(args.end) || args.end <= args.start) {
              return errorText("For a range export, pass both start and end in timeline seconds with end > start.");
            }
            range = { start: args.start, end: args.end };
          }
          // The editor chooses the file or confirms the channel and visibility in Export.
          const posted = postEvent
            ? await postEvent({
              type: "log",
              text: youtube ? "Choose YouTube in Export to review and start the upload." : "Export renders the video and saves it where you choose.",
              data: { kind: "editor_progress", offer: EXPORT_OFFER, ...(range && { range }) },
            })
            : { posted: false };
          if (youtube) return text(posted.posted
            ? "No upload has started. Tell the editor to press Open Export, then choose YouTube to review and start the upload."
            : "No upload has started. Tell the editor to open Export from the ⋯ menu, then choose YouTube to review and start the upload.");
          return text(posted.posted
            ? range
              ? "Your reply to the editor now ends with an Open Export button pre-filled with that range. Don't render the video yourself. In one short sentence, tell them to press Open Export to pick the folder and filename — Export renders that range and shows the file in its folder when it's done."
              : "Your reply to the editor now ends with an Open Export button. Don't render the video yourself. In one short sentence, tell them to press Open Export: Export renders the video and saves it where they choose, and shows it in its folder when it's done."
            : range
              ? "Don't render the video yourself. Tell the editor, in one short sentence, to open Export from the ⋯ menu and enter that custom range: it renders the video and saves it where they choose."
              : "Don't render the video yourself. Tell the editor, in one short sentence, to open Export from the ⋯ menu: it renders the video and saves it where they choose.");
        }
        case "export_captions": {
          const version = await resolveVersion();
          const format = args.format ?? "srt";
          const content = await client.exportCaptions(projectId, version, format, {
            ...(args.trackId && { trackId: args.trackId }),
            ...(args.start !== undefined && { start: args.start }),
            ...(args.end !== undefined && { end: args.end }),
          });
          const dest = await writeArtifact(
            await artifactDir(),
            args.path ?? join("exports", `${sanitize(version)}.${format}`),
            Buffer.from(content, "utf8"),
          );
          exported?.(dest);
          const preview = content.length > 4000 ? `${content.slice(0, 4000)}\n... [full captions saved to file]` : content;
          return json({ action: "export_captions", version, format, path: dest, bytes: Buffer.byteLength(content, "utf8"), preview });
        }
        case "youtube_chapters": {
          const version = await resolveVersion();
          const chapters = await client.youtubeChapters(projectId, version);
          return json({ action: "youtube_chapters", ...chapters });
        }
      }
    },
  );
}
