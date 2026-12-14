import { useCallback, useEffect, useRef, useState } from "react";
import { matchesEdit, type EditRef, type Thread } from "@scarlet/shared";
import { requestThreadEdits, threadEditKey } from "../../components/review/threadEditRequest";
import type { LoadedList } from "../../components/review/threadEditState";
import type { RailStore, UnifiedRailRow } from "./railStore";

function ready(list: LoadedList, key: string, ref: EditRef) {
  return list.key === key && list.edits?.some(e => !e.rejected && e.beforeCut && !e.comparisonPending && matchesEdit(e, ref));
}

/** Done's list can name a cut before the engine has rebuilt its comparison on the current video.
 * Read only the likely next choices, one at a time. A read can also resolve nearby cuts. */
export function useDoneComparisons(projectId: string, head: string | null, rail: RailStore,
  threads: ReadonlyMap<string, Thread>, nearby: ReadonlySet<UnifiedRailRow | undefined>) {
  const [lists, setLists] = useState<LoadedList[]>([]);
  const pending = useRef(Promise.resolve());
  const targets: { key: string; threadId: string; ref: EditRef; requestKey: string }[] = [];
  if (head) for (const row of nearby) {
    if (!row || row.isCall || (row.section !== "done" && row.section !== "low")) continue;
    const edit = row.editRef ?? row.members[0]?.edit;
    if (!edit?.beforeCut || !edit.comparisonPending || edit.rejected) continue;
    const thread = threads.get(row.threadId);
    const key = rail.info(row.threadId)?.projection?.key;
    if (!thread || key !== threadEditKey(projectId, head, thread)) continue;
    const ref = { changeId: edit.changeId, spot: edit.spot };
    targets.push({ key, threadId: row.threadId, ref, requestKey: JSON.stringify([key, ref.changeId, ref.spot]) });
  }
  const signature = JSON.stringify(targets.map(t => t.requestKey));
  useEffect(() => {
    if (!head || !targets.length) return;
    let live = true;
    let recent = lists;
    const prepare = async () => {
      for (const { key, threadId, ref, requestKey } of targets) {
        if (!live || document.hidden) return;
        if (recent.some(list => ready(list, key, ref))) continue;
        try {
          const { version, edits, keptCalls } = await requestThreadEdits(requestKey, projectId, threadId, ref);
          if (!live) return;
          const list = { key, threadId, head, edits, keptCalls };
          if (version !== head || !ready(list, key, ref)) continue;
          // Keep the two neighbors, the hovered choice and the cut we just left.
          recent = [list, ...recent].slice(0, 4);
          setLists(recent);
        } catch { /* Opening the row still does its own read. */ }
      }
    };
    const schedule = () => { pending.current = pending.current.then(prepare); };
    schedule();
    document.addEventListener("visibilitychange", schedule);
    return () => { live = false; document.removeEventListener("visibilitychange", schedule); };
    // Row objects change during playback. The keys include the project, version, changes, flags and exact spots.
  }, [signature]); // eslint-disable-line react-hooks/exhaustive-deps
  return useCallback((thread: Thread, ref: EditRef) => {
    if (!head) return;
    const key = threadEditKey(projectId, head, thread);
    if (rail.info(thread.id)?.projection?.key !== key) return;
    return lists.find(list => ready(list, key, ref));
  }, [head, projectId, lists, rail]);
}
