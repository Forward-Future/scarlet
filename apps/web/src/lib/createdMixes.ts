import {
  createdMixOf,
  isArchivedMixName,
  isProjectEditTask,
  unarchivedMixName,
  type BranchSummary,
  type CreatedMixRef,
  type Task,
  type TaskEvent,
} from "@scarlet/shared";
import type { ProjectSettings } from "@scarlet/timeline";
import { isWorkingTask } from "./taskRun";

const ASPECTS = new Set<ProjectSettings["aspect"]>(["16:9", "9:16", "1:1", "4:5", "custom"]);

function mixDisplayName(name?: string | null): string {
  if (!name || name === "main") return "Main";
  return name;
}

function validAspect(raw?: string): ProjectSettings["aspect"] | undefined {
  return raw && ASPECTS.has(raw as ProjectSettings["aspect"]) ? (raw as ProjectSettings["aspect"]) : undefined;
}

export type CreatedMixActivity = "editing" | "waiting" | "queued";

export interface ResolvedCreatedMix {
  /** Stable key for deduplicating and rendering. */
  key: string;
  /** Branch name to switch to, when the mix still exists (or while branches are still loading). */
  branch?: string;
  /** Plain-English mix name (follows renames; keeps original name if removed). */
  name: string;
  /** Aspect ratio for the proportional frame outline. */
  aspect?: ProjectSettings["aspect"];
  /** True once the project's mixes have loaded and this mix is no longer present. */
  removed: boolean;
  /** True when this mix is the one currently open. */
  current: boolean;
  /** Live work status on the created mix, if Scarlet is still editing or waiting there. */
  activity?: CreatedMixActivity;
}

export interface CreatedMixContext {
  events: Readonly<Record<string, readonly TaskEvent[] | undefined>>;
  allTasks: readonly Task[];
  branches: readonly BranchSummary[] | undefined;
  activeBranch: string;
  editingPaused: boolean;
}

interface RawCreatedMix extends CreatedMixRef {
  archived?: boolean;
}

function mixActivity(branch: string, allTasks: readonly Task[], editingPaused: boolean): CreatedMixActivity | undefined {
  let hasWaiting = false;
  let hasQueued = false;
  for (const task of allTasks) {
    if (!isProjectEditTask(task)) continue;
    if ((task.context.branch ?? "main") !== branch) continue;
    if (!editingPaused && isWorkingTask(task.state)) return "editing";
    if (task.state === "waiting_for_user") hasWaiting = true;
    else if (!editingPaused && task.state === "queued") hasQueued = true;
  }
  if (hasWaiting) return "waiting";
  if (hasQueued) return "queued";
  return undefined;
}

/** Names the events that made a mix, among everything the runs reported. It stays the same while they only report progress. */
export function createdMixKey(events: CreatedMixContext["events"] = {}): string {
  let key = "";
  for (const task in events) events[task]?.forEach((ev, i) => { if (createdMixOf(ev)) key += `${task}/${i} `; });
  return key;
}

/**
 * Resolve every mix created by one request run, combining explicit `created_mix` conversation events
 * with a fallback to sibling tasks whose `spawnedFromTaskId` points to the run (for older threads).
 */
export function createdMixesForRun(
  run: { root: string; attempts: readonly Pick<Task, "id">[] },
  ctx: CreatedMixContext,
): ResolvedCreatedMix[] {
  const raw: RawCreatedMix[] = [];
  const seenKeys = new Set<string>();
  const seenSpawnedIds = new Set<string>();
  const seenBranchIds = new Set<string>();
  const seenNames = new Set<string>();

  const branches = ctx.branches;
  const allowNameFallbackWithId = !branches || branches.some(b => !b.branchId);

  const matchBranch = (ref: { branch: string; branchId?: string }): BranchSummary | undefined => {
    if (!branches) return undefined;
    if (ref.branchId) {
      const byId = branches.find(b => b.branchId === ref.branchId);
      if (byId) return byId;
      if (!allowNameFallbackWithId) return undefined;
    }
    const lower = ref.branch.toLowerCase();
    return branches.find(b => b.name.toLowerCase() === lower);
  };

  for (const attempt of run.attempts) {
    for (const ev of ctx.events[attempt.id] ?? []) {
      const mix = createdMixOf(ev);
      if (!mix) continue;
      const key = mix.branchId ? `id:${mix.branchId}` : `name:${mix.branch.toLowerCase()}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      if (mix.branchId) seenBranchIds.add(mix.branchId);
      if (mix.spawnedTaskId) seenSpawnedIds.add(mix.spawnedTaskId);
      const live = matchBranch(mix);
      seenNames.add((live?.name ?? mix.branch).toLowerCase());
      raw.push(mix);
    }
  }

  // Fallback for threads that created mixes before explicit `created_mix` conversation events existed.
  const spawned = ctx.allTasks
    .filter(t => t.context.spawnedFromTaskId === run.root && !!t.context.branch?.trim())
    .sort((a, b) => (a.createdAt ?? "").localeCompare(b.createdAt ?? ""));

  for (const child of spawned) {
    if (seenSpawnedIds.has(child.id)) continue;
    const rawBranch = child.context.branch!.trim();
    const archived = isArchivedMixName(rawBranch);
    const branch = archived ? unarchivedMixName(rawBranch) : rawBranch;
    const branchId = child.context.branchId;
    if (branchId && seenBranchIds.has(branchId)) continue;
    if (!archived && seenNames.has(branch.toLowerCase())) continue;
    const key = branchId ? `id:${branchId}` : archived ? `archived:${rawBranch}` : `name:${branch.toLowerCase()}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    seenSpawnedIds.add(child.id);
    if (branchId) seenBranchIds.add(branchId);
    if (!archived) seenNames.add(branch.toLowerCase());
    raw.push({
      branch,
      ...(branchId && { branchId }),
      spawnedTaskId: child.id,
      ...(archived && { archived: true }),
    });
  }

  return raw.map((item, idx): ResolvedCreatedMix => {
    const key = item.branchId ?? `${item.branch.toLowerCase()}:${idx}`;
    if (item.archived) {
      return {
        key,
        name: mixDisplayName(item.branch),
        aspect: validAspect(item.aspect),
        removed: true,
        current: false,
      };
    }
    if (!branches) {
      return {
        key,
        branch: item.branch,
        name: mixDisplayName(item.branch),
        aspect: validAspect(item.aspect),
        removed: false,
        current: item.branch === ctx.activeBranch,
        activity: mixActivity(item.branch, ctx.allTasks, ctx.editingPaused),
      };
    }
    const matched = matchBranch(item);
    if (!matched) {
      return {
        key,
        name: mixDisplayName(item.branch),
        aspect: validAspect(item.aspect),
        removed: true,
        current: false,
      };
    }
    return {
      key,
      branch: matched.name,
      name: mixDisplayName(matched.name),
      aspect: matched.settings?.aspect ?? validAspect(item.aspect),
      removed: false,
      current: matched.name === ctx.activeBranch,
      activity: mixActivity(matched.name, ctx.allTasks, ctx.editingPaused),
    };
  });
}

/** Short subtitle for a thread row in the Edits list when the thread created one or more mixes. */
export function createdMixSummary(mixes: readonly ResolvedCreatedMix[]): string | undefined {
  if (!mixes.length) return undefined;
  if (mixes.length === 1) return `Created mix · ${mixes[0]!.name}`;
  return `Created ${mixes.length} mixes`;
}
