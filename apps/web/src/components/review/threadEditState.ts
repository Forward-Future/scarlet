import { useContext, useEffect, useMemo, useRef, useState } from "react";
import { create } from "zustand";
import { brollSectionForEdit, isAddRequest, isRejectRequest, matchesEdit, stretchesContiguous, threadEditList, type BrollSection, type EditRef, type KeptCallRanges, type Task, type Thread, type ThreadEdit } from "@scarlet/shared";
import type { TimeRange } from "@scarlet/timeline";
import { requestThreadEdits, useThreadEditKey } from "./threadEditRequest";
import { ProjectDeskContext } from "../shell/ProjectDeskContext";
import { reviewKey, useKeepState } from "../../lib/keptEdits";
import { momentIndex } from "../../lib/editMoments";
import { isActiveTask, isWorkingTask } from "../../lib/taskRun";
import { useProjectStore } from "../../stores/project";
import { READ_AGAIN_AFTER_MS } from "../../stores/projectHelpers";
import { useShownCutStore } from "../../stores/shownCut";

export type ListedEdit = Omit<ThreadEdit, "at">;

export type LoadedList = { key: string; threadId: string; edits?: ThreadEdit[]; keptCalls?: KeptCallRanges; head?: string };
const MAX_TAB_LISTS = 256;

/**
 * A thread's edits as the timeline numbers them: the engine's list for the working cut, which leaves out
 * undone, superseded, and no-op work. The thread's raw saved list only stands in when there is no working cut yet
 * or the engine read failed — never while the first engine read is still in flight. With no thread, none.
 *
 * `needed`: whether the list is read again when the working cut moves. Every request in the chat lists its edits, and
 * each new working cut would read them all again. One out of view keeps the list it last read, and reads it again
 * once it is needed: in view, above the message box, or on the timeline. Its first read is always made, and so is
 * one after the request's own edits or flags change. `located` is the engine's list for the working cut as it is
 * now, so a list kept from an earlier one has none.
 */
export function useThreadEdits(projectId: string, thread: Thread | undefined, needed = true) {
  // Located on the working cut on screen, which holds while the video plays: the engine's list for a newer one waits.
  const head = useShownCutStore(s => s.head);
  const media = useProjectStore(s => s.current?.media);
  const projectChanges = useProjectStore(s => s.current?.changes);
  // An edit another request made counts here once this request flagged it.
  const applied = !!thread?.changes.some(c => c.state === "approved") || !!thread?.flagged?.length;
  const cache = useContext(ProjectDeskContext)?.cache;
  const key = useThreadEditKey(projectId, head, thread);
  const [loaded, setLoaded] = useState<LoadedList | undefined>(() => {
    // A tab restores the engine's exact list for this cut and its flags, then checks it again below.
    if (!applied || !thread || !head) return;
    const saved = cache?.forProject(projectId).threadEdits.get(thread.id);
    if (saved?.key === key) return { key, threadId: thread.id, edits: saved.result.edits, keptCalls: saved.result.keptCalls, head };
  });
  // Only an uncached first read can leave the column counting conversations in place of edits.
  const [opening, setOpening] = useState(() => applied && !!head && !loaded);
  // The read last asked for. While the list isn't needed it stays the one asked for, so nothing is read again,
  // unless the request itself changed: only a new working cut is waited out.
  const own = useThreadEditKey(projectId, null, thread);
  const asked = useRef<{ key: string; own: string }>(undefined);
  const wanted = needed || asked.current?.own !== own ? key : asked.current.key;
  // Nothing else asks for a list whose read failed, so it is read again here: a few times by itself, and anew each time
  // the connection returns. `misses` counts the failed reads since the list was first asked for or the connection returned.
  const [attempt, setAttempt] = useState(0);
  const misses = useRef(0);
  // A failed read may leave the previous list in place. Stop waiting for positions
  // on this cut even then, without treating that old list as current.
  const [unavailable, setUnavailable] = useState<string>();
  useEffect(() => {
    if (!head || !applied || !thread) return;
    if (asked.current?.key !== key) misses.current = 0;
    asked.current = { key, own };
    let live = true, missed = false, waiting: ReturnType<typeof setTimeout> | undefined;
    const again = () => setAttempt(n => n + 1);
    // Heard while the read is out too: one asked for before the connection returned can fail after it.
    const onReconnected = () => { misses.current = 0; if (missed) again(); };
    window.addEventListener("scarlet:reconnected", onReconnected);
    requestThreadEdits(key, projectId, thread.id).then(result => {
      if (!live) return;
      setOpening(false);
      if (result.version !== head) { setUnavailable(key); return; }
      setUnavailable(undefined);
      const lists = cache?.forProject(projectId).threadEdits;
      if (lists) {
        // A tab can only restore one cut. Replace a request’s earlier list, even when just its review flags changed.
        lists.delete(thread.id);
        lists.set(thread.id, { key, result });
        if (lists.size > MAX_TAB_LISTS) lists.delete(lists.keys().next().value!);
      }
      setLoaded({ key, threadId: thread.id, edits: result.edits, head, keptCalls: result.keptCalls });
    }, () => {
      if (live) { setOpening(false); setUnavailable(key); }
      // The saved list stands in, but only when there is no list of this request's from the engine already: that one
      // is numbered as the timeline is, and a read that failed once, as while the engine restarts, must not swap it
      // for the saved list, which counts differently.
      if (live) setLoaded(had => had?.threadId === thread.id && had.edits ? had : { key, threadId: thread.id });
      if (!live) return;
      missed = true;
      const wait = READ_AGAIN_AFTER_MS[misses.current++];
      if (wait !== undefined) waiting = setTimeout(again, wait);
    });
    return () => {
      live = false;
      clearTimeout(waiting);
      window.removeEventListener("scarlet:reconnected", onReconnected);
    };
  }, [wanted, attempt]); // eslint-disable-line react-hooks/exhaustive-deps
  // While a new list loads, keep the engine's numbering and the flags the editor saw. A flagged edit shows while its
  // request still works: "N need you" counts it from the moment it lands. The working cut can move twice before a list
  // lands (a Reject taken straight back with ⌘Z), and the list that lands is then for the cut in between: it still
  // stands in, so the list never goes blank meanwhile.
  const shown = useRef<{ threadId: string; edits: ListedEdit[] }>(undefined);
  const threadId = thread?.id;
  const current = loaded?.key === key;
  const previous = !threadId ? undefined
    : loaded?.threadId === threadId && loaded.edits ? loaded.edits
    : shown.current?.threadId === threadId ? shown.current.edits : undefined;
  // Out of view, the engine's last list stands even when it arrived after the working cut had moved on.
  const kept = !needed && loaded?.threadId === thread?.id ? loaded?.edits : undefined;
  const resolved = current ? loaded.edits : previous ?? kept;
  // Only fall back to the raw saved list when there is no working cut yet or the engine read failed. While the
  // initial engine read is still in flight, stay empty so stale/undone/no-op edits never flash and disappear.
  const failed = !!thread && loaded?.threadId === thread.id && loaded.edits === undefined;
  const fallback = !head || failed;
  const saved = useMemo(() => thread && !resolved && fallback ? threadEditList(thread, media, projectChanges) : noEdits, [thread, media, projectChanges, resolved, fallback]);
  const edits = resolved ?? (fallback ? saved : noEdits);
  useEffect(() => { if (current && loaded.edits && threadId) shown.current = { threadId, edits }; }, [current, loaded, threadId, edits]);
  // An edit the editor rejected is out of the video: it is no edit to open, count or mark, only a row that says so.
  const live = useMemo(() => edits.filter(e => !e.rejected), [edits]);
  const rejected = useMemo(() => edits.filter(e => e.rejected), [edits]);
  // Read again for the same working cut (the request's own proposals moved, as when a call's edge is dragged, and
  // nothing in the video did), the list read before still places its edits there until the new one lands. Without it
  // an open call's view dropped for that moment and the timeline was built twice, every still on it loaded again.
  const sameCut = !current && !!head && loaded?.threadId === thread?.id && loaded?.head === head;
  const located = useMemo(() => applied && (current || sameCut) ? loaded?.edits?.filter(e => !e.rejected) : undefined, [applied, current, sameCut, loaded]);
  const locating = applied && !!head && !current && !sameCut && unavailable !== key;
  return { locating, projection: current && loaded.edits ? loaded : undefined, keptCalls: loaded?.threadId === threadId ? loaded?.keptCalls : undefined, listed: applied ? live : noEdits, rejected: applied ? rejected : noEdits, located, settled: !applied || !head || current, opening: opening && applied && !!head, head };
}

export const noEdits: ListedEdit[] = [];

type PressedAdd = { id: string; threadId: string; changeId: string; spot: number; state: "queued" };

/**
 * Adds the editor pressed whose request hasn't reached the project yet. Each counts as queued from the press, so the
 * card can go on at once and a quick run of A presses adds every to-do: none waits on the one before, and the next
 * edit in line is never one already pressed.
 */
const usePressedAdds = create<{ adds: PressedAdd[] }>(() => ({ adds: [] }));
let pressedCount = 0;

/** Counts an Add as on its way from the press. The returned function takes it off once its request is in, or failed. */
export function pressAdd(threadId: string, changeId: string, spot: number) {
  const id = `pressed-add-${++pressedCount}`;
  usePressedAdds.setState(s => ({ adds: [...s.adds, { id, threadId, changeId, spot, state: "queued" }] }));
  return () => usePressedAdds.setState(s => ({ adds: s.adds.filter(add => add.id !== id) }));
}

function usePressedAddsOf(thread: Thread | undefined) {
  const adds = usePressedAdds(s => s.adds);
  return useMemo(() => adds.filter(add => add.threadId === thread?.id), [adds, thread?.id]);
}

/** The requests about one edit each that are queued or running, `only` the ones it picks. */
function editRequestsOnTheirWay(thread: Thread | undefined, only?: (task: Thread["tasks"][number]) => boolean) {
  return (thread?.tasks ?? []).flatMap(t => isActiveTask(t.state) && !t.context.finalReview && (!only || only(t)) && t.context.changeId && t.context.editIndex !== undefined
    ? [{ id: t.id, changeId: t.context.changeId, spot: t.context.editIndex, state: t.state }] : []);
}

/** Whether the request on its way for an edit is the editor's rejection of it, so its row says Rejecting… and not Revising…. */
export function useRejecting(thread: Thread | undefined) {
  return useMemo(() => {
    const pending = editRequestsOnTheirWay(thread, isRejectRequest);
    return (edit: ListedEdit) => pending.some(ref => matchesEdit(edit, ref));
  }, [thread]);
}

/** Whether the request on its way for a to-do is the editor's Add, so its row says Adding… and not Revising…. */
export function useAdding(thread: Thread | undefined) {
  const pressed = usePressedAddsOf(thread);
  return useMemo(() => {
    const pending = [...editRequestsOnTheirWay(thread, isAddRequest), ...pressed];
    return (edit: ListedEdit) => pending.some(ref => matchesEdit(edit, ref));
  }, [thread, pressed]);
}

/** Whether the editor has reviewed an edit: kept here, or decided cut by cut when the pass was applied. */
export function useReviewed(projectId: string, thread: Thread | undefined) {
  return useReviewState(projectId, thread).reviewed;
}

/** A completed pass settles the list. Only the editor's individual choices settle its red marks. */
export function useReviewState(projectId: string, thread: Thread | undefined) {
  const { kept, human } = useKeepState(projectId, thread);
  const reviewed = useMemo(() => {
    const decided = new Set(thread?.changes.filter(c => c.state === "approved" && (c.appliedReview || c.approvedSpots)).map(c => c.id));
    // A pass decided cut by cut was reviewed as it was applied, not a doubt raised about one of its edits since,
    // nor what a later save asks of a cut it moved.
    return (edit: EditRef & { recheck?: string; reviewRef?: EditRef }) =>
      kept.has(reviewKey(edit)) || (!edit.recheck && !edit.reviewRef && decided.has(edit.changeId));
  }, [kept, thread]);
  return { reviewed, human };
}

/**
 * Whether a request about an edit is queued or running: the editor asked Scarlet to revise or undo it, so the edit
 * no longer waits for them. Once the request finishes, its new version carries its own flag; if it fails, the edit
 * needs a look again. It answers with that request's id and state, so a row can tell Scarlet at work from a request
 * still waiting its turn: the one Scarlet is on, when there are several.
 */
export function useRevising(thread: Thread | undefined) {
  const pressed = usePressedAddsOf(thread);
  return useMemo(() => {
    const pending = [...editRequestsOnTheirWay(thread), ...pressed];
    return (edit: ListedEdit) => {
      let first: (typeof pending)[number] | undefined;
      for (const ref of pending) if (matchesEdit(edit, ref)) {
        if (isWorkingTask(ref.state)) return { id: ref.id, state: ref.state };
        first ??= ref;
      }
      return first ? { id: first.id, state: first.state } : undefined;
    };
  }, [thread, pressed]);
}

/** What a row ends on while Scarlet has stopped work on its cut or edit to ask the editor something: the words its card uses. */
export const NEEDS_ANSWER = "Needs your answer";

/** Whether the request on its way for a cut or an edit has stopped to ask the editor a question: its row waits on them again. */
export const asksEditor = (run: { state: Task["state"] } | undefined) => run?.state === "waiting_for_user";

/**
 * The word on a row whose edit or cut has a request with Scarlet: "Revising…", "Rejecting…" or, for a to-do Scarlet
 * was asked to add, "Adding…" once Scarlet has started on it ("Rechecking…" when Scarlet sent an approved cut back to itself), and
 * while it is in line what the queue says of it (`queuedWord`: "After 2:44", "Starting…"), else "Up next" while it is next
 * in line in the queue, and "Queued" while it waits behind other work
 * or while editing is paused. While that request waits on the editor's answer it is "Needs your answer": the row isn't
 * busy, it is their turn (2026-11-23), and it reads Revising… again once they answer.
 */
export function revisionWord(run: { id: string; state: Task["state"] } | undefined, { rejecting = false, adding = false, recheck = false, nextQueuedId, queuedWord }: { rejecting?: boolean; adding?: boolean; recheck?: boolean; nextQueuedId?: string; queuedWord?: (taskId: string) => string | undefined } = {}) {
  if (!run) return undefined;
  if (run.state === "queued") return queuedWord?.(run.id) ?? (nextQueuedId && run.id === nextQueuedId ? "Up next" : "Queued");
  if (asksEditor(run)) return NEEDS_ANSWER;
  return rejecting ? "Rejecting…" : adding ? "Adding…" : recheck ? "Rechecking…" : "Revising…";
}

/**
 * The distinct edits in a list. Edits combine into one row when they share a label and overlap on the timeline
 * exactly, or when contiguous B-roll edits belong to one continuous B-roll section. Cuts, non-B-roll flagged edits,
 * and spots marked for the editor always stay one row each.
 */
export function editGroups<T extends ListedEdit>(
  edits: readonly T[],
  brollSections?: readonly BrollSection[] | null,
): { label: string; members: { edit: T; i: number }[]; continuousBroll?: boolean; stretch?: TimeRange }[] {
  type Group = { label: string; members: { edit: T; i: number }[]; brollSectionId?: string; isBroll?: boolean; stretch?: TimeRange };
  const groups: Group[] = [];
  const index = momentIndex<Group>();
  const isContinuousBroll = (edit: T) => !edit.decision && !edit.beforeCut && !edit.marker && !edit.rejected && edit.kind === "broll";
  edits.forEach((edit, i) => {
    if (isContinuousBroll(edit)) {
      const section = brollSections ? brollSectionForEdit(brollSections, edit.range) : undefined;
      const canMerge = brollSections ? !!section : edit.range.end > edit.range.start;
      if (canMerge) {
        const matching: Group[] = [];
        for (const g of groups) {
          if (!g.isBroll) continue;
          const matches = brollSections
            ? g.brollSectionId === section!.id
            : g.members.some(m => stretchesContiguous(m.edit.range, edit.range));
          if (matches) matching.push(g);
        }
        if (matching.length) {
          const target = matching[0]!;
          for (let k = 1; k < matching.length; k++) {
            const extra = matching[k]!;
            target.members.push(...extra.members);
            const idx = groups.indexOf(extra);
            if (idx >= 0) groups.splice(idx, 1);
          }
          target.members.push({ edit, i });
          target.members.sort((a, b) => a.i - b.i);
          target.stretch = {
            start: Math.min(...target.members.map(m => m.edit.range.start)),
            end: Math.max(...target.members.map(m => m.edit.range.end)),
          };
          return;
        }
        groups.push({
          label: edit.label,
          members: [{ edit, i }],
          brollSectionId: section?.id,
          isBroll: true,
          stretch: edit.range,
        });
        return;
      }
    }
    const alone = !!edit.decision || !!edit.beforeCut || !!edit.check || !!edit.marker;
    const group = alone ? undefined : index.find(edit, true);
    if (group) { group.members.push({ edit, i }); return; }
    const created = { label: edit.label, members: [{ edit, i }] };
    groups.push(created);
    if (!alone) index.add(edit, created);
  });
  return groups.map(({ label, members, isBroll, stretch }) => ({
    label,
    members,
    ...(isBroll && members.length > 1 ? { continuousBroll: true, stretch } : {}),
  }));
}
