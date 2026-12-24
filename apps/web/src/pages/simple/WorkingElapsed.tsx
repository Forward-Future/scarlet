import { useEffect, useMemo, useState } from "react";
import type { Task } from "@scarlet/shared";
import type { Change } from "@scarlet/timeline";
import { requestRoots } from "../../lib/requestRuns";
import { isWorkingTask, workTime, workTimeLabel } from "../../lib/taskRun";
import { useProjectStore } from "../../stores/project";

function parseMs(iso?: string): number | undefined {
  if (!iso) return undefined;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : undefined;
}

/**
 * Elapsed work in the Working section:
 * - Active task runs sum `workTime` across all attempts (matching `RequestMetrics` inside the conversation).
 * - Working changes with no active task (e.g. rendering or proposed) continue seamlessly from any linked task work
 *   or fall back to the change's own timestamp.
 * - Queued tasks keep any previous work frozen. A request still waiting to start has no timer.
 */
export function WorkingElapsed({
  taskIds,
  runId,
  tasks: threadTasks,
  change,
  since,
  active = true,
  trailingDot = false,
}: {
  taskIds?: readonly string[];
  runId?: string;
  tasks?: readonly Task[];
  change?: Change;
  since?: string;
  active?: boolean;
  trailingDot?: boolean;
}) {
  const storeTasks = useProjectStore(s => s.current?.tasks);
  const storeHandOffs = useProjectStore(s => s.current?.handOffs);
  const taskEvents = useProjectStore(s => s.current?.taskEvents);

  const pool = useMemo(() => {
    const out: Task[] = [];
    const seen = new Set<string>();
    for (const list of [storeTasks, storeHandOffs, threadTasks]) {
      if (!list?.length) continue;
      for (const task of list) {
        if (seen.has(task.id)) continue;
        seen.add(task.id);
        out.push(task);
      }
    }
    return out;
  }, [storeTasks, storeHandOffs, threadTasks]);

  const { attempts, reviewMs } = useMemo(() => {
    const empty = { attempts: [], reviewMs: 0 };
    if (!pool.length) return empty;
    const lookupIds = taskIds?.length ? taskIds : change?.taskId ? [change.taskId] : undefined;
    if (!lookupIds?.length && !runId) return empty;
    const rootOf = requestRoots(pool);
    const idSet = lookupIds?.length ? new Set(lookupIds) : undefined;
    const roots = new Set<string>();
    if (idSet) {
      for (const task of pool) {
        if (idSet.has(task.id)) roots.add(rootOf(task));
      }
    }
    if (!roots.size && runId) roots.add(runId);
    if (!roots.size) return empty;
    const attempts = pool.filter(task => roots.has(rootOf(task)));

    // A repair has its own run for Stop and progress. Only its clock follows the reviewed request.
    // Each retry carries the same review, so count that time once.
    const reviews = new Map<string, number>();
    for (const task of attempts) {
      const repair = task.context.reviewRepair;
      if (!repair?.reviewedTaskId || reviews.has(repair.reviewId)) continue;
      reviews.set(repair.reviewId, repair.reviewWorkedMs ?? 0);
      const reviewed = pool.find(t => t.id === repair.reviewedTaskId);
      if (reviewed) roots.add(rootOf(reviewed));
    }
    if (!reviews.size) return { attempts, reviewMs: 0 };
    return {
      attempts: pool.filter(task => roots.has(rootOf(task))),
      reviewMs: [...reviews.values()].reduce((sum, ms) => sum + ms, 0),
    };
  }, [pool, taskIds, runId, change?.taskId]);

  const hasWorkingTask = attempts.some(task => isWorkingTask(task.state));
  const hasQueuedTask = attempts.some(task => task.state === "queued");
  const hasWorkingChange = !hasWorkingTask && !hasQueuedTask && !!(change || since);
  const ticking = hasWorkingTask || hasWorkingChange;

  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!ticking || !active) return;
    setNow(Date.now());
    const tick = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(tick);
  }, [ticking, active]);

  // Submission can precede a claim by minutes. Only recorded work counts, even while the start time is in flight.
  const durations = attempts.flatMap(task => workTime(task, taskEvents?.[task.id] ?? [], now) ?? []);
  const workedMs = durations.reduce((sum, ms) => sum + ms, reviewMs);
  let totalMs: number | undefined;
  let live = false;
  if (hasWorkingTask && durations.length) {
    totalMs = workedMs;
    live = true;
  } else if (hasQueuedTask && workedMs > 0) {
    totalMs = workedMs;
  } else if (hasWorkingChange) {
    const finishedAnchor = durations.length
      ? attempts.flatMap(task => {
        const finished = parseMs(task.finishedAt);
        return finished !== undefined ? [finished] : [];
      }).sort((a, b) => a - b).at(-1)
      : undefined;
    const startMs = finishedAnchor ?? parseMs(change?.updatedAt) ?? parseMs(change?.createdAt) ?? parseMs(since);
    if (startMs !== undefined) {
      totalMs = workedMs + Math.max(0, now - startMs);
      live = true;
    } else if (durations.length) {
      totalMs = workedMs;
    }
  }

  if (totalMs === undefined) return null;
  const label = workTimeLabel(totalMs, live);

  return <span className="review-work-elapsed" aria-label={`Elapsed time ${label}`}>
    <span className="review-work-elapsed-time">{label}</span>
    {trailingDot && <span className="review-work-dot" aria-hidden="true">·</span>}
  </span>;
}
