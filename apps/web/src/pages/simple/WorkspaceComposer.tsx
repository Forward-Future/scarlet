import { useEffect, useMemo, type ComponentProps } from "react";
import { isProjectEditTask, type Task } from "@scarlet/shared";
import { Composer } from "../../components/agent/Composer";
import { clock as clockLabel, parseTimestamp } from "../../lib/format";
import { runIsActive } from "../../lib/taskRun";
import { usePlayerStore } from "../../stores/player";
import { pointOf, useUiStore } from "../../stores/ui";

/** Where the message box is: aimed at a new edit or not, and the cut and footage the player shows. */
export type NewEditPlace = { newEdit: boolean; playerVersion?: string; mediaId?: string };

/** Never reach past a newer request for an older suggestion, even if the older work finished last. */
export function usePromptSuggestion(tasks: readonly Task[], enabled: boolean) {
  const on = useUiStore(s => s.promptSuggestions);
  const dismissed = useUiStore(s => s.dismissedPromptSuggestions);
  return useMemo(() => {
    if (!on || !enabled) return;
    let latest: Task | undefined;
    for (const task of tasks) {
      if (!isProjectEditTask(task)) continue;
      if (runIsActive(task)) return;
      if (!latest || parseTimestamp(task.createdAt) >= parseTimestamp(latest.createdAt)) latest = task;
    }
    if (!latest?.promptSuggestion || latest.state !== "done" || latest.interrupted || latest.needsTranscripts?.length ||
      latest.retryTaskId || latest.context.sample || dismissed.has(latest.id)) return;
    const { id, promptSuggestion: text } = latest;
    return { text, dismiss: () => useUiStore.setState(s => ({
      dismissedPromptSuggestions: new Set(s.dismissedPromptSuggestions).add(id),
    })) };
  }, [on, enabled, tasks, dismissed]);
}

/**
 * The message box's tag for the moment a new edit is aimed at, and whether it is that moment's (`targetTag`, when given,
 * is the box's own and wins). It lets go of the moment once the editor plays or moves on. A time in the words
 * themselves, typed or picked on the timeline, is read there instead of re-tagged above the box.
 */
export function usePointTarget({ newEdit, playerVersion, mediaId }: NewEditPlace, targetTag: string | undefined) {
  const point = useUiStore(s => newEdit ? pointOf(s.agentContext) : undefined);
  const written = useUiStore(s => !!point && !!s.agentDraft.trim());
  const speaking = useUiStore(s => !!point && s.speaking);
  // Leave a picked moment behind when playback or a seek takes the editor away. Once a message is being
  // written or recorded, its explicit target stays with it. N can attach while the player's pause is settling.
  // Before publishes the clock for a keyboard seek as its clip commits. Check after those layout effects.
  useEffect(() => {
    if (!point || written || speaking) return;
    const release = () => {
      const box = useUiStore.getState();
      if (box.agentContext === point && !box.agentDraft.trim() && !box.speaking) box.setAgentContext(null);
    };
    const moved = (time: number) => Math.abs(time - point.time) >= .1;
    if (point.version !== playerVersion || point.mediaId !== mediaId || moved(usePlayerStore.getState().time)) {
      release();
      return;
    }
    return usePlayerStore.subscribe((now, was) => {
      if ((now.playing && !was.playing) || moved(now.time)) release();
    });
  }, [point, written, speaking, playerVersion, mediaId]);
  // A time in the words themselves, typed or picked on the timeline, is read there: the line over the box says nothing
  // more. A moment the message was aimed at any other way keeps its tag.
  const pointTag = point && !point.fromMessage ? `At ${clockLabel(point.time)}` : undefined;
  return { targetTag: targetTag ?? pointTag, targetIsPoint: !targetTag && !!pointTag };
}

/** Track a new edit's point in the message box without rebuilding the rest of the conversation on each pick. */
export function WorkspaceComposer({ newEdit, playerVersion, mediaId, ...props }: ComponentProps<typeof Composer> & NewEditPlace) {
  const target = usePointTarget({ newEdit, playerVersion, mediaId }, props.targetTag);
  return <Composer {...props} {...target} />;
}
