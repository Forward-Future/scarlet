import { isHandOff, isProjectEditTask, requestText, type Task, type UsageCategory, type UsageTotals } from "@scarlet/shared";
import type { ProjectData } from "../stores/project";
import { parseTimestamp } from "./format";
import { requestRoots } from "./requestRuns";
import { workTime } from "./taskRun";

type OtherCategoryKey = UsageCategory | "other";

export type UsageSummary = {
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  estimatedApiCostUsd: number | null;
};

export type RequestUsage = UsageSummary & { id: string; label: string; branch: string };
export type OtherUsageItem = UsageSummary & { key: OtherCategoryKey; label: string; description: string; runs: number };
export type OtherUsage = UsageSummary & { items: OtherUsageItem[] };

const OTHER_LABELS: Record<OtherCategoryKey, { label: string; description: string }> = {
  hearing: { label: "Hearing", description: "Audio helper listening to clips" },
  vision: { label: "Vision", description: "Video helper watching clips" },
  final_review: { label: "Final review", description: "Independent review requested by you or the editing model" },
  instruction_check: { label: "Direction checks", description: "Checking spoken directions against the edit" },
  learning_check: { label: "Learnings", description: "Checking requests for standing rules" },
  area_check: { label: "Framing checks", description: "Checking which part of a frame is visible" },
  layer_check: { label: "Overlap checks", description: "Checking which parts of the video a request touches" },
  image_generate: { label: "Image generation", description: "Generating or editing images" },
  skill_edit: { label: "Skill edits", description: "Writing or updating skills" },
  style_guide_edit: { label: "Style edits", description: "Designing or updating styles" },
  learn_from_video: { label: "Learn from video", description: "Studying reference videos for a style or skill" },
  other: { label: "Unclassified", description: "Earlier or removed background tasks" },
};

const empty = (): UsageSummary => ({
  totalTokens: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, estimatedApiCostUsd: 0,
});

function add(sum: UsageSummary, report: UsageTotals) {
  sum.totalTokens += report.totalTokens;
  sum.inputTokens += report.inputTokens;
  sum.outputTokens += report.outputTokens;
  sum.cacheReadTokens += report.cacheReadTokens;
  sum.cacheWriteTokens += report.cacheWriteTokens;
  sum.estimatedApiCostUsd = sum.estimatedApiCostUsd == null || report.estimatedApiCostUsd == null
    ? null : sum.estimatedApiCostUsd + report.estimatedApiCostUsd;
}

function categoryOf(id: string, report: UsageTotals, known: ReadonlyMap<string, Task>): OtherCategoryKey {
  if (report.category && report.category in OTHER_LABELS) return report.category;
  const task = known.get(id);
  if (!task) return "other";
  if (task.kind === "listen_check") return task.context.watchCheck ? "vision" : "hearing";
  if (task.kind === "watch_review_check") return "final_review";
  if (task.kind === "skill_from_change") return "skill_edit";
  return task.kind in OTHER_LABELS ? (task.kind as OtherCategoryKey) : "other";
}

/** A live hand-off reports separately and then updates the parent's inclusive total. Saved reports only contain the latter. */
export function projectUsageTotals(taskUsage: ProjectData["taskUsage"], handOffs: ProjectData["handOffs"],
  onReport?: (id: string, report: UsageTotals) => void) {
  const total = empty();
  if (!taskUsage) return total;
  const parents = new Map(handOffs?.filter(isHandOff).map(task => [task.id, task.context.checksTaskId]));
  for (const [id, report] of Object.entries(taskUsage)) {
    if (!report.totalTokens) continue;
    const parent = parents.get(id);
    if (parent && taskUsage[parent]?.totalTokens) continue;
    add(total, report);
    onReport?.(parent ?? id, report);
  }
  return total;
}

/** All mixes in this project. Keep checks outside the conversation in the total, without inventing requests for them. */
export function projectUsage({ tasks, handOffs, taskUsage, taskEvents }: Pick<ProjectData, "tasks" | "handOffs" | "taskUsage" | "taskEvents">, now: number) {
  const edits = tasks.filter(isProjectEditTask);
  const rootOf = requestRoots(edits);
  const byId = new Map(edits.map(task => [task.id, task]));
  const known = new Map<string, Task>([...tasks, ...(handOffs ?? [])].map(task => [task.id, task]));
  const requests = new Map<string, RequestUsage>();
  const other = empty();
  const otherItems = new Map<OtherCategoryKey, OtherUsageItem>();
  let activeMs: number | undefined;
  for (const task of edits) {
    const elapsed = workTime(task, taskEvents[task.id] ?? [], now);
    if (elapsed !== undefined) activeMs = (activeMs ?? 0) + elapsed;
  }
  const total = projectUsageTotals(taskUsage, handOffs, (id, report) => {
    const task = byId.get(id);
    if (!task) {
      add(other, report);
      const key = categoryOf(id, report, known);
      let item = otherItems.get(key);
      if (!item) {
        item = { key, ...OTHER_LABELS[key], runs: 0, ...empty() };
        otherItems.set(key, item);
      }
      add(item, report);
      item.runs += report.runs;
      return;
    }
    const root = rootOf(task);
    let row = requests.get(root);
    if (!row) {
      const rootTask = byId.get(root) ?? task;
      row = { id: root, label: requestText(rootTask), branch: rootTask.context.branch ?? "main", ...empty() };
      requests.set(root, row);
    }
    add(row, report);
  });
  const created = (row: RequestUsage) => parseTimestamp(byId.get(row.id)?.createdAt);
  const items = [...otherItems.values()].sort((a, b) => b.totalTokens - a.totalTokens || a.label.localeCompare(b.label));
  const hasCategories = items.some(item => item.key !== "other");
  return {
    ...total, activeMs,
    requests: [...requests.values()].sort((a, b) => created(b) - created(a)),
    ...(other.totalTokens ? { other: { ...other, items: hasCategories ? items : [] } satisfies OtherUsage } : {}),
  };
}
