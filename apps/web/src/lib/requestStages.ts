import { createdMixOf, offersExport, ProgressStage, type Task, type TaskEvent } from "@scarlet/shared";
import type { Change } from "@scarlet/timeline";
import { activityKey as keyOf, runNow, STARTING, waitingOnHandOff, workActivity, type CallTime } from "./runNow";
import { readsPlain, toolName } from "./taskActivity";
import { isWorkingTask } from "./taskRun";

const plain = (text: string) => readsPlain(text) && !/\*\*|^(?:#{1,6}|[-*•]|\d+[.)])\s/u.test(text);

export interface ProgressMilestone {
  id: string;
  text: string;
  count: number;
}

export interface ProgressStageEntry extends ProgressStage {
  key: string;
  model?: string;
  milestones: ProgressMilestone[];
  state: "working" | "done" | "failed" | "stopped";
  /** Current live step for a handed-off stage while it is working. */
  live?: string;
  handOffId?: string;
}

export interface HandOffProgressInput {
  task: Task;
  model?: string;
  events: readonly TaskEvent[];
}

export interface RequestProgress {
  stages: ProgressStageEntry[];
  /** Concise milestones recorded before any stage was named (or on a run with no named stages). */
  looseMilestones: ProgressMilestone[];
  /** True when the parent task itself still needs a trailing active row after finished hand-offs. */
  parentFinishing: boolean;
  /** Total milestone count across stages and loose milestones (for concise history labels). */
  totalUpdates: number;
}

interface InternalStage {
  key: string;
  stage: string;
  model?: string;
  stageResult?: string;
  activities: Map<string, ProgressMilestone>;
  hasSave?: boolean;
  handOff?: HandOffProgressInput;
}

// Only the posted log belongs to a stage. Its matching task_log call can arrive before the heading.
function recordActivity(activities: Map<string, ProgressMilestone>, event: TaskEvent) {
  if (event.type === "tool" && ["task_log", "hand_off"].includes(toolName(event))) return;
  const text = workActivity(event);
  if (!text) return;
  const id = keyOf(text);
  const previous = activities.get(id);
  activities.delete(id);
  activities.set(id, { id, text, count: (previous?.count ?? 0) + 1 });
}

// Group inspections by action in history. Only the live line needs to look up a cut on the current timeline.
function earlierActivities(activities: Map<string, ProgressMilestone>, liveEvents?: readonly TaskEvent[]) {
  if (liveEvents) activities.delete(keyOf(runNow(liveEvents) ?? ""));
  return [...activities.values()];
}

function eventTime(at?: string): number | undefined {
  if (!at) return undefined;
  const ms = Date.parse(at);
  return Number.isFinite(ms) ? ms : undefined;
}

/**
 * Full concise progress timeline for an open conversation: named stages, chronological hand-offs,
 * and the actual activities behind both active and finished runs.
 */
export function requestProgress({
  events,
  earlier = [],
  changes = [],
  handOffs = [],
  working,
  callTime,
}: {
  events: readonly TaskEvent[];
  earlier?: readonly (readonly TaskEvent[] | undefined)[];
  changes?: readonly Change[];
  handOffs?: readonly HandOffProgressInput[];
  working: boolean;
  callTime?: CallTime;
}): RequestProgress {
  const allParentEvents: TaskEvent[] = [];
  for (const history of [...earlier, events]) {
    if (history) allParentEvents.push(...history);
  }

  // Sort hand-offs chronologically and interleave them at their start times alongside parent events.
  const sortedHandOffs = [...handOffs].sort((a, b) =>
    (eventTime(a.task.startedAt ?? a.task.createdAt) ?? Infinity) - (eventTime(b.task.startedAt ?? b.task.createdAt) ?? Infinity));

  const stages = new Map<string, InternalStage>();
  let currentKey: string | undefined;
  const looseActivities = new Map<string, ProgressMilestone>();
  const handOffChangeIds = new Set(changes.filter(c => c.handedOff).map(c => c.id));

  const attachHandOff = (handOff: HandOffProgressInput) => {
    const name = handOff.task.context.handOff?.name?.trim() || "Handed-off edit";
    const key = keyOf(name) || handOff.task.id;
    const existing = stages.get(key);
    const activities = existing?.activities ?? new Map<string, ProgressMilestone>();
    let result = existing?.stageResult;
    for (const event of handOff.events) {
      recordActivity(activities, event);
      if (!working && event.type === "log" && event.data?.kind === "editor_progress" && event.data.stageResult) {
        const parsed = ProgressStage.safeParse(event.data);
        const reported = parsed.success && parsed.data.stageResult;
        if (reported && plain(reported) && keyOf(reported) !== key) result = reported;
      }
    }
    const state = handOff.task.state;
    stages.delete(key);
    stages.set(key, {
      key, stage: existing?.stage ?? name, model: handOff.model ?? existing?.model, handOff, activities,
      stageResult: state === "failed" ? "Couldn’t finish." : state === "cancelled" ? "Stopped." : result,
    });
    currentKey = key;
  };

  let nextHandOff = 0;
  for (const event of allParentEvents) {
    const at = eventTime(event.at);
    while (nextHandOff < sortedHandOffs.length && at !== undefined) {
      const hoTime = eventTime(sortedHandOffs[nextHandOff]!.task.startedAt ?? sortedHandOffs[nextHandOff]!.task.createdAt);
      if (hoTime !== undefined && hoTime <= at) {
        attachHandOff(sortedHandOffs[nextHandOff]!);
        nextHandOff++;
      } else {
        break;
      }
    }

    if (event.type === "log" && event.data?.kind === "editor_progress") {
      if (event.data.scanPage || typeof event.data.reviewCounter === "string" || offersExport(event) || createdMixOf(event)) continue;
      if (event.data.stage) {
        const parsed = ProgressStage.safeParse(event.data);
        if (parsed.success && plain(parsed.data.stage)) {
          const { stage, stageResult } = parsed.data;
          const key = keyOf(stage);
          if (key) {
            const previous = stages.get(key);
            const result = stageResult && plain(stageResult) && keyOf(stageResult) !== key ? stageResult : previous?.stageResult;
            stages.delete(key);
            stages.set(key, previous
              ? { ...previous, stageResult: result }
              : { key, stage, stageResult: result, activities: new Map() });
            currentKey = key;
          }
        }
      }
    }

    const target = currentKey ? stages.get(currentKey) : undefined;
    if (target?.handOff) continue;
    // A save is evidence that work happened, never the wording of an update.
    if (event.type === "change") {
      const changeId = event.data?.changeId;
      if (target && !(typeof changeId === "string" && handOffChangeIds.has(changeId))) target.hasSave = true;
      continue;
    }
    recordActivity(target?.activities ?? looseActivities, event);
  }

  while (nextHandOff < sortedHandOffs.length) {
    attachHandOff(sortedHandOffs[nextHandOff]!);
    nextHandOff++;
  }

  const rawList = [...stages.values()];
  // Preserve honesty: non-final bare headings with no result, no edits, and no hand-off don't earn a check.
  const kept = rawList.filter((item, i) =>
    item.stageResult || item.handOff || item.hasSave || (working && i === rawList.length - 1));

  const parentWaiting = working && waitingOnHandOff(events);
  const anyActiveHandOff = kept.some(item => item.handOff && isWorkingTask(item.handOff.task.state));

  const built: ProgressStageEntry[] = kept.map((item, i) => {
    const isLast = i === kept.length - 1;
    const ho = item.handOff;
    let state: ProgressStageEntry["state"];
    let live: string | undefined;

    if (ho) {
      if (isWorkingTask(ho.task.state) || ho.task.state === "queued") {
        state = "working";
        const kindLower = item.stage.toLowerCase();
        live = runNow(ho.events, callTime) ?? (ho.task.state === "claimed" || ho.task.state === "queued" ? STARTING : `Working on ${kindLower}`);
      } else if (ho.task.state === "failed") {
        state = "failed";
      } else if (ho.task.state === "cancelled") {
        state = "stopped";
      } else {
        state = "done";
      }
    } else if (working && isLast && !(anyActiveHandOff && parentWaiting)) {
      state = "working";
    } else if (item.stageResult || item.hasSave) {
      state = "done";
    } else {
      state = "stopped";
    }

    // An explicit result belongs to finished history. Keep the open work view about activity.
    const stageResult = !working || state === "failed" || state === "stopped" ? item.stageResult : undefined;
    item.activities.delete(item.key);
    if (stageResult) item.activities.delete(keyOf(stageResult));
    const milestones = earlierActivities(item.activities, state === "working" ? ho?.events ?? events : undefined);

    return {
      key: item.key,
      stage: item.stage,
      ...(item.model && { model: item.model }),
      ...(stageResult && { stageResult }),
      milestones,
      state,
      ...(live && { live }),
      ...(ho && { handOffId: ho.task.id }),
    };
  });

  // If the request is still working, has stages, and NONE of them is currently active (e.g. a hand-off finished
  // and the parent is wrapping up without opening a new stage), signal that the parent needs a trailing live row.
  const parentFinishing = working && built.length > 0 && !built.some(s => s.state === "working");
  const looseMilestones = earlierActivities(looseActivities, working && !built.length ? events : undefined);
  const totalUpdates = built.reduce((sum, s) => sum + s.milestones.length, 0) + looseMilestones.length;

  return { stages: built, looseMilestones, parentFinishing, totalUpdates };
}

/** A stage update can repeat its heading or result. The ring still shows work is ongoing. */
export function stageActivity(current: ProgressStage, words: string) {
  const key = keyOf(words);
  if (!key || key === keyOf(current.stage) || key === keyOf(current.stageResult ?? "") || !plain(words)) return;
  return words;
}
