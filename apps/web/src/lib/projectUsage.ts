import { isHandOff, isProjectEditTask, requestText, type UsageTotals } from "@scarlet/shared";
import type { ProjectData } from "../stores/project";
import { parseTimestamp } from "./format";
import { requestRoots } from "./requestRuns";
import { workTime } from "./taskRun";

type Usage = { totalTokens: number; estimatedApiCostUsd: number | null };
type RequestUsage = Usage & { id: string; label: string };

const empty = (): Usage => ({ totalTokens: 0, estimatedApiCostUsd: 0 });

function add(sum: Usage, report: UsageTotals) {
  sum.totalTokens += report.totalTokens;
  sum.estimatedApiCostUsd = sum.estimatedApiCostUsd == null || report.estimatedApiCostUsd == null
    ? null : sum.estimatedApiCostUsd + report.estimatedApiCostUsd;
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
  const requests = new Map<string, RequestUsage>();
  const other = empty();
  let activeMs: number | undefined;
  for (const task of edits) {
    const elapsed = workTime(task, taskEvents[task.id] ?? [], now);
    if (elapsed !== undefined) activeMs = (activeMs ?? 0) + elapsed;
  }
  const total = projectUsageTotals(taskUsage, handOffs, (id, report) => {
    const task = byId.get(id);
    if (!task) return add(other, report);
    const root = rootOf(task);
    let row = requests.get(root);
    if (!row) {
      row = { id: root, label: requestText(byId.get(root) ?? task), ...empty() };
      requests.set(root, row);
    }
    add(row, report);
  });
  const created = (row: RequestUsage) => parseTimestamp(byId.get(row.id)?.createdAt);
  return {
    ...total, activeMs,
    requests: [...requests.values()].sort((a, b) => created(b) - created(a)),
    ...(other.totalTokens ? { other } : {}),
  };
}
