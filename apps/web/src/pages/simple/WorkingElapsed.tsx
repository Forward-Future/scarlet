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
 * Live elapsed time for every row in the Working section:
 * - Active task runs sum `workTime` across all attempts (matching `RequestMetrics` inside the conversation).
 * - Working changes with no active task (e.g. rendering or proposed) continue seamlessly from any linked task work
 *   or fall back to the change's own timestamp.
 * - Queued tasks show prior accumulated work when paused/resumed, or time waiting since submission (`createdAt`).
 * - Optimistically sending rows count from when they were submitted (`since`).
 */
export function WorkingElapsed({
  taskIds,
  runId,
  tasks: threadTasks,
  change,
  since,
  paused = false,
  active = true,
  trailingDot = false,
}: {
  taskIds?: readonly string[];
  runId?: string;
  tasks?: readonly Task[];
  change?: Change;
  since?: string;
  paused?: boolean;
  active?: boolean;
  trailingDot?: boolean;
}) {
  const storeTasks = useProjectStore(s => s.current?.tasks);
  const taskEvents = useProjectStore(s => s.current?.taskEvents);

  const pool = useMemo(() => {
    if (!threadTasks?.length) return storeTasks ?? [];
    if (!storeTasks?.length) return threadTasks;
    const seen = new Set(storeTasks.map(t => t.id));
    const extra = threadTasks.filter(t => !seen.has(t.id));
    return extra.length ? [...storeTasks, ...extra] : storeTasks;
  }, [storeTasks, threadTasks]);

  const attempts = useMemo(() => {
    if (!pool.length) return [];
    const lookupIds = taskIds?.length ? taskIds : change?.taskId ? [change.taskId] : undefined;
    if (!lookupIds?.length && !runId) return [];
    const rootOf = requestRoots(pool);
    const idSet = lookupIds?.length ? new Set(lookupIds) : undefined;
    const roots = new Set<string>();
    if (idSet) {
      for (const task of pool) {
        if (idSet.has(task.id)) roots.add(rootOf(task));
      }
    }
    if (!roots.size && runId) roots.add(runId);
    if (!roots.size) return [];
    return pool.filter(task => roots.has(rootOf(task)));
  }, [pool, taskIds, runId, change?.taskId]);

  const hasWorkingTask = attempts.some(task => isWorkingTask(task.state));
  const hasQueuedWait = !hasWorkingTask && attempts.length > 0 && attempts.every(task => task.state === "queued")
    && attempts.every(task => task.workedMs === undefined && !task.startedAt);
  const hasWorkingChange = !hasWorkingTask && !attempts.some(task => task.state === "queued") && !!(change || since);
  const ticking = hasWorkingTask || hasWorkingChange || (hasQueuedWait && !paused);

  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!ticking || !active) return;
    setNow(Date.now());
    const tick = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(tick);
  }, [ticking, active]);

  let totalMs: number | undefined;
  let live = false;

  if (hasWorkingTask) {
    const durations = attempts.flatMap(task => {
      const ms = workTime(task, taskEvents?.[task.id] ?? [], now);
      if (ms !== undefined) return [ms];
      if (isWorkingTask(task.state)) {
        const created = parseMs(task.createdAt);
        if (created !== undefined) return [Math.max(0, now - created)];
      }
      return [];
    });
    if (durations.length) {
      totalMs = durations.reduce((sum, ms) => sum + ms, 0);
      live = true;
    }
  } else if (attempts.length > 0 && attempts.some(task => task.state === "queued")) {
    const prior = attempts.flatMap(task => {
      const ms = workTime(task, taskEvents?.[task.id] ?? [], now);
      return ms !== undefined ? [ms] : [];
    });
    const priorMs = prior.reduce((sum, ms) => sum + ms, 0);
    if (prior.length && priorMs > 0) {
      totalMs = priorMs;
      live = false;
    } else {
      const queuedStarts = attempts.flatMap(task => {
        const created = parseMs(task.createdAt);
        return created !== undefined ? [created] : [];
      });
      if (queuedStarts.length) {
        totalMs = Math.max(0, now - Math.min(...queuedStarts));
        live = !paused;
      }
    }
  } else if (hasWorkingChange) {
    const prior = attempts.flatMap(task => {
      const ms = workTime(task, taskEvents?.[task.id] ?? [], now);
      return ms !== undefined ? [ms] : [];
    });
    const baseMs = prior.reduce((sum, ms) => sum + ms, 0);
    const finishedAnchor = prior.length
      ? attempts.flatMap(task => {
        const finished = parseMs(task.finishedAt);
        return finished !== undefined ? [finished] : [];
      }).sort((a, b) => a - b).at(-1)
      : undefined;
    const startMs = finishedAnchor ?? parseMs(change?.updatedAt) ?? parseMs(change?.createdAt) ?? parseMs(since);
    if (startMs !== undefined) {
      totalMs = baseMs + Math.max(0, now - startMs);
      live = true;
    } else if (prior.length) {
      totalMs = baseMs;
      live = false;
    }
  }

  if (totalMs === undefined) return null;
  const label = workTimeLabel(totalMs, live);

  return <span className="review-work-elapsed" aria-label={`Elapsed time ${label}`}>
    <span className="review-work-elapsed-time">{label}</span>
    {trailingDot && <span className="review-work-dot" aria-hidden="true">·</span>}
  </span>;
}
