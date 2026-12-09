import { useEffect, useMemo, useRef } from "react";
import { isProjectEditTask, type Task } from "@scarlet/shared";
import { recordCheckpoint } from "../../lib/usageCheckpoints";
import { usePlayerStore } from "../../stores/player";

/** One report per completed request at most while the project is open, even if a passage plays on repeat.
 * Only the working cut qualifies. Neither the request id nor the playback clock goes to the engine. */
export function useEditPreviewCheckpoint(tasks: readonly Task[], version: string | undefined, duration: number, sampleThreadId?: string | null) {
  const reported = useRef(new Set<string>());
  const latest = useMemo(() => {
    let last: Task | undefined;
    for (const task of tasks) {
      if (!isProjectEditTask(task) || task.state !== "done" || !task.changeIds.length || task.context.sample || task.id === sampleThreadId) continue;
      if (!last || (task.finishedAt ?? task.createdAt ?? "") > (last.finishedAt ?? last.createdAt ?? "")) last = task;
    }
    return last?.id;
  }, [tasks, sampleThreadId]);

  useEffect(() => {
    if (!version || !latest || reported.current.has(latest) || !(duration > 0)) return;
    const threshold = Math.min(5, duration * 0.8);
    let played = 0;
    const stop = usePlayerStore.subscribe((now, was) => {
      const step = now.time - was.time;
      if (!now.playing || !now.playbackReady || !was.playbackReady || now.scrubGesture || document.hidden ||
          now.seeks !== was.seeks || step < 0 || step > 1) {
        played = 0;
        return;
      }
      played += step;
      if (played < threshold) return;
      stop();
      reported.current.add(latest);
      recordCheckpoint({ event: "edit.previewed" });
    });
    return stop;
  }, [latest, version, duration]);
}
