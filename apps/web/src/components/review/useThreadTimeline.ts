import { useEffect, useMemo, useRef, useState } from "react";
import { continuousBrollSections, matchesEdit, type KeptCallRanges, type EditRef, type Thread, type ThreadEdit } from "@scarlet/shared";
import { errorMessage } from "../../lib/client";
import { requestThreadEdits, threadEditKey, useThreadEditKey } from "./threadEditRequest";
import { markedRangeOf, useUiStore, withMarkedRange, type AgentContext } from "../../stores/ui";
import { useProjectStore } from "../../stores/project";
import { takeUpLatest, useShownCut } from "../../stores/shownCut";
import { editGroups, type LoadedList } from "./threadEditState";
import { editReplyTarget, originalReviewRef } from "../../lib/editReviews";
import { editMoments } from "./EditReferences";
import { appliedPassCuts, type FirstCutDelivery } from "../../lib/threads";
import { listMoments, type Moment } from "../../lib/editMoments";
import { rejectedCallEdits } from "../../lib/passCalls";

const empty: ThreadEdit[] = [];

function timelineList(key: string, edits: ThreadEdit[], keptCalls?: KeptCallRanges) {
  return { key, keptCalls, edits: edits.filter(e => !e.rejected), rejected: edits.filter(e => e.rejected) };
}

/** Only project/thread/version-matched markers can start playback. Ignore replies from a previous view. */
export function useThreadTimeline(projectId: string, head: string | null, thread: Thread | undefined, passes: Map<string, FirstCutDelivery> | undefined, passFocused: boolean) {
  const listKey = useThreadEditKey(projectId, head, thread);
  const [result, setResult] = useState<{ key: string; edits?: ThreadEdit[]; rejected?: ThreadEdit[]; keptCalls?: KeptCallRanges; error?: string }>();
  const [attempt, setAttempt] = useState(0);
  const early = useRef(false);
  // `single`: one edit of a moment, picked from under its row, and not the moment it is in.
  // `leaving`: the editor rejected it a moment ago. It stays on its card as it was while it leaves the timeline.
  // `paused`: opened while advancing after a revision submitted while paused — seek to it without auto-playing.
  const [picked, setPicked] = useState<{ owner: string; ref: EditRef; compare?: boolean; request: number; checkIndex?: number; single?: boolean; leaving?: boolean; paused?: boolean }>();
  const owner = JSON.stringify([projectId, thread?.id]);
  const comparison = picked?.owner === owner && picked.compare ? picked.ref : undefined;
  const key = comparison ? JSON.stringify([listKey, comparison.changeId, comparison.spot]) : listKey;
  useEffect(() => { setPicked(prev => prev?.owner === owner ? prev : undefined); }, [owner]);
  useEffect(() => {
    if (!head || !thread) return;
    let live = true;
    requestThreadEdits(key, projectId, thread.id, comparison).then(({ edits, version, keptCalls }) => {
      if (!live) return;
      // An answer can outrun the news of the version it is for. The list on screen stays, and is read again with the news.
      early.current = version !== head && version !== useProjectStore.getState().current?.project.head;
      if (early.current) return;
      // While the video plays, the working cut on screen holds (`useShownCut`) and the engine answers for the newer one
      // waiting behind it, as when another request of this thread saves an edit. The list on screen stays, with the
      // open edit's card and its listen, until playback stops and the newer working cut comes up and is read. The open
      // edit's own revision is the exception: its card comes back on the new version as it lands.
      if (version !== head) {
        const open = shownLast.current?.owner === owner ? shownLast.current.edit : undefined;
        const now = open && edits.find(e => !e.rejected && matchesEdit(e, open));
        if (open && now && (now.changeId !== open.changeId || now.spot !== open.spot)) takeUpLatest();
        return;
      }
      // An edit the editor rejected is no longer in the video: it has no dot, no number and no place among the edits to
      // step through. Its row in the chat's list still opens it, to show where it was.
      setResult(timelineList(key, edits, keptCalls));
    }, error => { if (live) setResult({ key, error: errorMessage(error) }); });
    return () => { live = false; };
  }, [key, attempt]);
  const latest = useProjectStore(s => s.current?.project.head);
  useEffect(() => {
    if (!early.current) return;
    early.current = false;
    setAttempt(n => n + 1);
  }, [latest]);
  const current = key === result?.key ? result : undefined;
  // While the markers load again for a new working cut, the list that was showing stays: an open edit's card doesn't
  // blink out and come back, and its listen isn't played again. A list that failed to load shows nothing.
  const last = useRef<{ owner: string; edits: ThreadEdit[]; rejected: ThreadEdit[]; keptCalls?: KeptCallRanges }>(undefined);
  const edits = current?.edits ?? (!current && !!head && last.current?.owner === owner ? last.current.edits : empty);
  const listedRejected = current?.rejected ?? (!current && !!head && last.current?.owner === owner ? last.current.rejected : empty);
  const keptCalls = current ? current.keptCalls : head && last.current?.owner === owner ? last.current.keptCalls : undefined;
  if (current?.edits) last.current = { owner, edits, rejected: listedRejected, keptCalls };
  else if (current?.error) last.current = undefined;
  // A call the editor rejected before its pass went in made no edit, so the engine lists none for it. Its row in the
  // chat opens it as a rejected edit's row does, so it stands with them here.
  const rejected = useMemo(() => {
    const calls = rejectedCallEdits(thread, edits, listedRejected, keptCalls);
    return calls.length ? [...listedRejected, ...calls] : listedRejected;
  }, [thread, edits, listedRejected, keptCalls]);
  const found = picked?.owner === owner ? edits.find(e => matchesEdit(e, picked.ref)) ?? rejected.find(e => matchesEdit(e, picked.ref)) : undefined;
  // A cut that originally needed no reconstruction may acquire one when the working version moves.
  useEffect(() => {
    if (found?.comparisonPending && !comparison) setPicked(value => value && { ...value, compare: true });
  }, [found, comparison]);
  // One that is leaving stays the edit it was when the editor rejected it, on the version it was on: the list that
  // comes in without it, a moment later, doesn't close its card or move the timeline under it.
  const shownLast = useRef<{ owner: string; edit: ThreadEdit }>(undefined);
  const leaving = picked?.owner === owner && picked.leaving && shownLast.current?.owner === owner && matchesEdit(shownLast.current.edit, picked.ref)
    ? shownLast.current.edit : undefined;
  // Keep the saved clock off the player until the selected comparison arrives. A comparison
  // already on screen can stay put while a newer working cut is being projected.
  const selected = leaving ?? (found?.comparisonPending ? undefined : found);
  shownLast.current = selected ? { owner, edit: selected } : undefined;
  // An edit stays chosen while its markers load again, or failed to. Once they're in and it isn't among them, nothing is.
  const chosen = picked?.owner === owner && (!!selected || !current?.edits);
  const cutChange = selected?.beforeCut && thread?.changes.find(c => c.id === selected.changeId);
  const pass = selected && Array.from(passes?.values() ?? []).find(p => [selected, ...selected.previous].some(ref => p.appliedChangeIds.includes(ref.changeId)));
  const cutReview = cutChange ? { cuts: pass ? appliedPassCuts(pass, edits)
    : edits.filter(e => e.beforeCut && e.changeId === cutChange.id) } : undefined;
  function originalChangeFor(edit: ThreadEdit) {
    return thread?.changes.find(c => c.id === (edit.previous[0] ?? edit).changeId);
  }
  function framingFor(edit: ThreadEdit) {
    const change = thread?.changes.find(c => c.id === edit.changeId);
    if (!change?.ops?.length || !change.ops.every(op => op.op === "updateClip" && op.patch &&
        typeof op.patch === "object" && "transform" in op.patch && Object.keys(op.patch).length === 1)) return;
    const original = originalChangeFor(edit);
    if (!original) return;
    const ranges = change.timelineEdits?.map(item => item.range) ?? change.ranges;
    const cue = head === change.toVersion ? editMoments(change.description, ranges).find(m => m.spot === edit.spot && m.cue)?.time : undefined;
    return { beforeVersion: original.appliedOnto ?? original.fromVersion, cue };
  }
  const { timeline } = useShownCut();
  const media = useProjectStore(s => s.current?.media);
  const brollSections = useMemo(() => timeline ? continuousBrollSections(timeline, media) : undefined, [timeline, media]);
  const rows = useMemo(() => passFocused ? edits.map(edit => [edit]) : editGroups(edits, brollSections).map(g => g.members.map(m => m.edit)), [edits, passFocused, brollSections]);
  // A pass's list shows its edits as moments: edits that overlap on the timeline exactly are one row, named for its
  // main edit, which is the one chosen when the moment is. One of its edits picked on its own is just that edit.
  const moments = useMemo(() => passFocused ? listMoments(edits) : undefined, [edits, passFocused]);
  const momentOf = (edit: ThreadEdit) => moments?.find(m => m.edits.includes(edit));
  const single = !!picked?.single;
  const shownMoment = selected && !single ? momentOf(selected) : undefined;
  const selectedMoment: Moment<ThreadEdit> | undefined = shownMoment && shownMoment.edits.length > 1 && shownMoment.main === selected ? shownMoment : undefined;
  const reviewRefs = useMemo(() => {
    const refs = new Map<ThreadEdit, EditRef>();
    for (const row of rows) {
      const ref = originalReviewRef(row);
      for (const edit of row) refs.set(edit, ref);
    }
    return refs;
  }, [rows]);
  const replyTarget = (edit: ThreadEdit, moment?: Moment<ThreadEdit>): AgentContext =>
    editReplyTarget(edit, head, moment?.edits, reviewRefs.get(edit));
  return { edits, rejected, keptCalls, rows, selected, chosen, leaving: !!leaving, originalChange: cutChange || (selected && originalChangeFor(selected)), cutReview, framingFor, framing: selected && framingFor(selected), selectedTarget: selected && replyTarget(selected, selectedMoment),
    /** The open edit by itself, also when it is open as the edit its moment is named for. */
    selectedAlone: selected && replyTarget(selected),
    moments, selectedMoment, single, threadId: thread?.id, request: picked?.request ?? 0, paused: !!picked?.paused,
    /** The edits are placed on the working cut that's showing, not the list of the one before it. */
    located: !!current?.edits,
    /** What the editor opened is still what they picked, also while it has no card: its list can't be read, or lost it. */
    picked: picked?.owner === owner,
    error: current?.error, loading: !!head && !!thread && !current,
    checkIndex: picked?.checkIndex,
    chooseCheck: (checkIndex: number) => setPicked(prev => prev && { ...prev, checkIndex, request: prev.request + 1, paused: false }),
    retry: () => { setResult(undefined); setAttempt(n => n + 1); },
    // Install the list behind the clicked row (or its prepared comparison) and its selection
    // together. The normal read above still revalidates it. A saved or stale clock cannot play.
    chooseListed: (other: Thread, list: LoadedList | undefined, ref: EditRef, single = false, paused = false) => {
      if (!head || !list?.edits || list.key !== threadEditKey(projectId, head, other)) return false;
      const edit = list.edits.find(e => !e.rejected && matchesEdit(e, ref));
      if (!edit || edit.comparisonPending) return false;
      const ui = useUiStore.getState();
      if (!ui.agentDraft.trim()) ui.setAgentContext(withMarkedRange(null, markedRangeOf(ui.agentContext)));
      const compare = !!edit.beforeCut && edit.beforeCut.version !== head;
      const readKey = compare ? JSON.stringify([list.key, edit.changeId, edit.spot]) : list.key;
      setResult(timelineList(readKey, list.edits, list.keptCalls));
      setPicked(prev => ({ owner: JSON.stringify([projectId, other.id]), ref: { changeId: edit.changeId, spot: edit.spot },
        request: (prev?.request ?? 0) + 1, compare, single, paused }));
      return true;
    },
    /**
     * Open an edit. A moment's main edit opens the whole moment, as its row does; any other edit of a moment, or one
     * picked with `single` from under the moment's row, is that edit alone.
     */
    choose: (edit: ThreadEdit, origin: "timeline" | "chat" = "timeline", single = false, paused = false) => {
      const ui = useUiStore.getState();
      const found = momentOf(edit);
      const moment = !single && found && found.edits.length > 1 && found.main === edit ? found : undefined;
      const alone = !moment && !!found && found.edits.length > 1;
      // Timeline selections explicitly target the reply. Chat previews preserve a draft already in progress.
      // A stretch marked on the ruler stays with the box either way: the workspace aims it at the edit that opens.
      if (origin === "timeline" || !ui.agentDraft.trim()) ui.setAgentContext(withMarkedRange(ui.agentDraft.trim() ? replyTarget(edit, moment) : null, markedRangeOf(ui.agentContext)));
      setPicked(prev => ({ owner, ref: { changeId: edit.changeId, spot: edit.spot }, compare: edit.comparisonPending || (!!comparison && !!edit.beforeCut), request: (prev?.request ?? 0)+1, ...alone && { single: true }, ...paused && { paused: true } }));
    },
    /**
     * Hold the open edit steady while an engine put-back is in flight so an arriving timeline doesn't blink or close
     * the card before the workspace finishes the rejection and shows the timeline without it. `stay` releases the hold
     * if the engine didn't reject it.
     */
    leave: () => setPicked(prev => prev && { ...prev, leaving: true }),
    stay: () => setPicked(prev => prev?.leaving ? { ...prev, leaving: false } : prev),
    clear: () => setPicked(undefined),
  };
}
