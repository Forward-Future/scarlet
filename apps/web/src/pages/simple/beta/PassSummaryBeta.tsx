import { useEffect, useMemo, useRef, type ReactNode, type RefObject } from "react";
import { clipRange, type Change, type Clip, type TimeRange, type Timeline, type Track } from "@scarlet/timeline";
import { brollSectionForEdit, continuousBrollSections, editVersion, isAddRequest, isRejectRequest, matchesEdit, REVISED_CHECK, type ThreadEdit, type KeptCallRanges } from "@scarlet/shared";
import { useShallow } from "zustand/react/shallow";
import { ThreadAction } from "../../../components/review/ThreadEdits";
import { asksEditor, revisionWord } from "../../../components/review/threadEditState";
import { editTransitionWord } from "../../../lib/editDetail";
import { editRowWord } from "../../../lib/editKind";
import { changeForEdit, editRowTooltip } from "../../../lib/editRowTooltip";
import { lengthLabel } from "../../../lib/format";
import { editKey } from "../../../lib/keptEdits";
import { madeSentence } from "../../../lib/madeSentence";
import { inListOrder, tabShown, type ListOrder, type ReviewLinger, type RowPlace } from "./reviewTabsBeta";
import { runNow } from "../../../lib/runNow";
import { type Thread } from "../../../lib/threads";
import { useKeepSelectedInView } from "../../../lib/uiHooks";
import { useProjectStore } from "../../../stores/project";
import { useHandedOffModel, useWorkingModel } from "../../../lib/workingModel";
import { useShownCut } from "../../../stores/shownCut";
import { EditResultLink, entryKeys, namedEdit, nestsUnder, passEntries, passMade, selectedRowKey, useListOpen, usePassFacts, useReveal, useThreadFacts, threadRowPlaces, type Entry } from "../passRows";
import { useReviewRailReporter, type RailEditMember, type RailRow, type RailSubRow } from "../railStore";
import { isWorking, noNests, noRejected, noSpent, type ChatActions, type Nest, type PassList, type Spent } from "../types";

interface SpotClips {
  clipIds: string[];
  overlayClipIds: string[];
}

function safeClipRange(clip: Clip | undefined): TimeRange | undefined {
  if (!clip) return undefined;
  try { return clipRange(clip); } catch { return undefined; }
}

/**
 * Map each applied edit in a thread to the clip IDs (and overlay/caption clip IDs) touched by its ops.
 * For multi-edit changes, assigns each op to the single edit with highest IoU so adjacent clips (e.g. a shifted graphic
 * overlapping a neighbour's earlier span) stay cleanly separated.
 */
function editClipIdsBySpot(changes: readonly Change[], edits: readonly Omit<ThreadEdit, "at">[], timeline: Timeline | null | undefined): Map<string, SpotClips> {
  const result = new Map<string, { clipIds: Set<string>; overlayClipIds: Set<string> }>();
  if (!edits.length) return new Map();
  const baseVideo = timeline?.tracks.find(t => t.kind === "video")?.id;
  const clipMap = new Map<string, { clip: Clip; trackId: string; trackKind: Track["kind"]; range?: TimeRange }>();
  if (timeline) {
    for (const track of timeline.tracks) {
      for (const clip of track.clips) {
        if (clipMap.has(clip.id)) continue;
        clipMap.set(clip.id, { clip, trackId: track.id, trackKind: track.kind, range: safeClipRange(clip) });
      }
    }
  }
  const byChangeId = new Map(changes.map(c => [c.id, c]));
  const addClipToEdit = (key: string, clipId: string, overlay: boolean) => {
    let bucket = result.get(key);
    if (!bucket) { bucket = { clipIds: new Set(), overlayClipIds: new Set() }; result.set(key, bucket); }
    bucket.clipIds.add(clipId);
    if (overlay) bucket.overlayClipIds.add(clipId);
  };
  const assignForChange = (change: Change, changeEdits: readonly Omit<ThreadEdit, "at">[]) => {
    const ops = (change.ops ?? []) as Record<string, unknown>[];
    if (!ops.length) return;
    const addedTracks = new Map<string, Track["kind"]>();
    for (const op of ops) {
      const track = op.op === "addTrack" ? op.track as Partial<Track> | undefined : undefined;
      if (track?.id && track.kind) addedTracks.set(track.id, track.kind);
    }
    const trackKindOf = (trackId?: string) => !trackId ? undefined
      : addedTracks.get(trackId) ?? timeline?.tracks.find(t => t.id === trackId)?.kind;
    for (const op of ops) {
      let clipId: string | undefined;
      let trackId: string | undefined;
      let opRange: TimeRange | undefined;
      let clipLabel: string | undefined;
      if (op.op === "addClip") {
        const clip = op.clip as Clip | undefined;
        if (!clip?.id) continue;
        clipId = clip.id;
        const info = clipMap.get(clipId);
        trackId = typeof op.trackId === "string" ? op.trackId : info?.trackId;
        opRange = info?.range ?? safeClipRange(clip);
        clipLabel = clip.label ?? info?.clip.label;
      } else if (op.op === "updateClip" || op.op === "moveClip" || op.op === "removeClip") {
        if (typeof op.clipId !== "string") continue;
        clipId = op.clipId;
        const info = clipMap.get(clipId);
        trackId = info?.trackId;
        opRange = info?.range;
        clipLabel = info?.clip.label;
      } else {
        continue;
      }
      const kind = trackKindOf(trackId);
      const isOverlay = !!trackId && trackId !== baseVideo && (kind === "video" || kind === "caption");
      if (changeEdits.length === 1) {
        addClipToEdit(editKey(changeEdits[0]!), clipId, isOverlay);
        continue;
      }
      let target: Omit<ThreadEdit, "at"> | undefined;
      if (opRange) {
        let bestIoU = 0;
        for (const edit of changeEdits) {
          const inter = Math.min(opRange.end, edit.range.end) - Math.max(opRange.start, edit.range.start);
          if (inter <= 0.05) continue;
          const union = Math.max(opRange.end, edit.range.end) - Math.min(opRange.start, edit.range.start);
          const iou = union > 0 ? inter / union : 0;
          if (iou > bestIoU) { bestIoU = iou; target = edit; }
        }
      }
      if (!target && clipLabel) {
        const norm = clipLabel.trim().toLowerCase();
        const matches = changeEdits.filter(e => e.label.trim().toLowerCase() === norm);
        if (matches.length === 1) target = matches[0];
      }
      if (target) addClipToEdit(editKey(target), clipId, isOverlay);
    }
  };
  const editsByChange = new Map<string, Omit<ThreadEdit, "at">[]>();
  for (const edit of edits) {
    const list = editsByChange.get(edit.changeId);
    if (list) list.push(edit); else editsByChange.set(edit.changeId, [edit]);
  }
  for (const [changeId, changeEdits] of editsByChange) {
    const change = byChangeId.get(changeId);
    if (change) assignForChange(change, changeEdits);
  }
  for (const edit of edits) {
    const key = editKey(edit);
    if (result.has(key) || !edit.previous.length) continue;
    for (let i = edit.previous.length - 1; i >= 0 && !result.has(key); i--) {
      const prevChange = byChangeId.get(edit.previous[i]!.changeId);
      if (prevChange) assignForChange(prevChange, [edit]);
    }
  }
  return new Map([...result.entries()].map(([k, v]) => [k, { clipIds: [...v.clipIds], overlayClipIds: [...v.overlayClipIds] }]));
}

/**
 * What a dialogue pass made, as its block in the chat. Its rows are drawn in the column of edits beside the chat
 * (`useReviewRail`, which SimpleWorkspaceBeta always provides), every list at once: Needs review with open calls and
 * flagged edits, the edits Scarlet didn't flag under Safe edits, Working with the rows Scarlet has, and Done every
 * decided row, each by its time, edits that play as one change on one row. A row opens its edit or call in the card on
 * the timeline. In the chat the block is one sentence on what the pass applied, See edit when it made one, and a
 * request about a cut or edit with no row (`nests`). `aside` is what the run used, when that shows.
 */
export function PassSummary({ projectId, thread, threadOrder = 0, edits, rejected = noRejected, keptCalls, actions, aside, list: listState, listedNeed, working, nests = noNests, spent = noSpent, lastOpen: heldOpen, listLoaded, askingRowKey, replyHasPill, fallbackPill }: { projectId: string; thread: Thread; threadOrder?: number; edits: Omit<ThreadEdit, "at">[];
  /** Edits the editor rejected: out of the video, each keeps a row in the list of every edit, with a × and "Rejected". */
  rejected?: Omit<ThreadEdit, "at">[];
  keptCalls?: KeptCallRanges;
  actions: ChatActions; aside?: ReactNode; list: PassList; listedNeed: RefObject<Set<string>>; working?: boolean; nests?: readonly Nest[]; spent?: Spent;
  /** The edit last opened, held by the turn: see `ThreadResult`. `linger` is the chat's held rows, which the column doesn't use. */
  linger?: ReviewLinger; lastOpen?: RefObject<string | undefined>;
  /** The engine's list of the request's edits has come: before then a row may move only because the list arrived. */
  listLoaded?: boolean;
  /** The row key whose question is currently displayed over the message box, so it lights up. */
  askingRowKey?: string;
  /** True when Scarlet's reply text already carries the inline jump pill at its end, so no separate link is repeated here. */
  replyHasPill?: boolean;
  /** Standalone jump pill shown here when the request finished with edits but no reply text from Scarlet. */
  fallbackPill?: ReactNode }) {
  const facts = usePassFacts({ projectId, thread, edits, rejected, keptCalls, actions, listedNeed, working });
  const { canUnkeep, pass, decidedCallEditKeys, need, moments, totalRows, fold, single, empty, waiting } = facts;
  const [open, setOpen] = listState;
  const [host, reveal] = useReveal(open);
  // The column of edits beside the chat, where the rows are drawn.
  const rail = useReviewRailReporter()!;
  const { timeline } = useShownCut();
  const media = useProjectStore(s => s.current?.media);
  const fps = useProjectStore(s => s.current?.project.settings.fps);
  const threadChanges = useMemo(() => [...thread.changes, ...thread.flagged ?? []], [thread.changes, thread.flagged]);
  const clipsBySpot = useMemo(() => editClipIdsBySpot(threadChanges, edits, timeline), [threadChanges, edits, timeline]);
  const brollSections = useMemo(() => timeline ? continuousBrollSections(timeline, media) : undefined, [timeline, media]);
  const editByKey = useMemo(() => new Map(edits.map(e => [editKey(e), e])), [edits]);
  const tab = tabShown(open);
  // A single preview follows the open card. An explicitly opened list keeps the timeline on the whole pass.
  const fullList = open === "all" && edits.length > 0;
  // Beside the column of edits there is no list of every edit to open: one left open from the line that used to open
  // the edits Scarlet didn't flag lets go.
  useEffect(() => { if (open === "all") setOpen(undefined); }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
  useListOpen(actions, thread.id, fullList);
  // Every row is drawn, in the column, where a call sent back opens from its row in Working as an edit sent back does:
  // its card says where its revision stands, and ↑ ↓ then step through Working's rows.
  const { calls, entries } = passEntries(facts, { projectId, thread, edits, rejected, actions, nests },
    { drawRows: true, backToReview: true, openRevising: true, rail: { timeline, media, fps } });
  // Needs review, Working and Done are all in the column at once, so a kept or sent-back edit moves straight there
  // without lingering where it was.
  const inPlace = (place: RowPlace) => entries.filter(e => e.place === place);
  // Every list goes by time, as its rows lead with their times.
  const order: ListOrder = { numbers: false };
  const optional = inPlace("optional");
  // The column's lists, top to bottom.
  const drawn = (["you", "optional", "working", "done"] as const).map(id => ({ id, rows: inListOrder(inPlace(id), order) }));
  for (const list of drawn) if (list.id === "you") for (const { row } of list.rows) if (row.forYou) listedNeed.current.add(row.key);
  // An edit or a call opened from somewhere else (the timeline, ⌘Z) shows the list that holds it: Working or Done, as
  // Needs review and Safe edits are always on screen. The same one still open when the block is mounted anew, between
  // the conversation and the place above the message box, leaves the lists as they were.
  const onEntry = entries.find(e => e.row.on || e.members?.some(m => m.on));
  const ownOpen = useRef<string>(undefined);
  const lastOpen = heldOpen ?? ownOpen;
  const openId = onEntry?.row.id;
  const openPlace = onEntry?.place;
  useEffect(() => {
    if (listLoaded === false && !onEntry && (actions.showing || actions.listening)) return;
    const was = lastOpen.current;
    lastOpen.current = openId;
    if (!onEntry) return;
    if (openId === was) {
      // If an open edit returned from Working or Done to Needs review (e.g. a revision landed or Unkeep),
      // keep the request's active section in sync so Revise and ↑ ↓ treat it as Needs review again.
      if (tab !== "you" && (openPlace === "you" || openPlace === "optional")) setOpen(undefined);
      return;
    }
    const at = openPlace;
    const shown = tab === "you" ? at === "you" || at === "optional" : at === tab;
    if (!shown && at) setOpen(at === "you" || at === "optional" ? undefined : at);
  }, [openId, openPlace]); // eslint-disable-line react-hooks/exhaustive-deps
  // What it came to, with See edit after it for a request's one edit. The edits the sentence would name are said by
  // their rows, every one of which is in the column.
  const onScreen = new Set(drawn.flatMap(list => list.rows.flatMap(entryKeys)));
  const rowsName = edits.filter(namedEdit).every(e => onScreen.has(editKey(e)));
  const made = passMade(facts, edits, rejected, calls, working, rowsName);
  const under = (entry: Entry) => nestsUnder(nests, entry);
  useKeepSelectedInView(host, !empty ? selectedRowKey(drawn, nests) : undefined, ".simple-pass-list [aria-current=\"true\"]");
  // Report structured rows to the unified beta edits column so every section sorts by video time and combines
  // cross-request edits touching the same clip or stretch.
  const railRows: RailRow[] | undefined = empty ? undefined : entries.map((entry): RailRow => {
    const { row, members: entryMembers, more, moment: momentKey, unfolded: momentOpen, place } = entry;
    const isCall = row.n > 0;
    const singleEdit = !isCall && !row.rejected && !row.onlyForYou && !momentKey ? editByKey.get(row.key) : undefined;
    const momentEdits = momentKey ? moments.find(m => m.key === momentKey)?.edits : undefined;
    const rowEdits = momentEdits ?? (singleEdit ? [singleEdit] : []);
    const railMembers: RailEditMember[] = rowEdits.map(e => ({
      threadId: thread.id,
      edit: e,
      canUnkeep: !e.marker && canUnkeep(e) && !(!e.check && decidedCallEditKeys.has(editKey(e))),
    }));
    const spotClips = singleEdit ? clipsBySpot.get(editKey(singleEdit)) : undefined;
    const brollSection = singleEdit?.kind === "broll" && brollSections
      ? brollSectionForEdit(brollSections, singleEdit.range, [...(spotClips?.overlayClipIds ?? []), ...(spotClips?.clipIds ?? [])])
      : undefined;
    const combinable = !!singleEdit && !singleEdit.beforeCut && (singleEdit as ThreadEdit).at === undefined
      && singleEdit.kind !== "cut" && !singleEdit.marker && railMembers.length > 0;
    const rowNests = under(entry);
    // A row whose request has stopped to ask the editor counts, flagged or not, as `waitingPassRows` and `ThreadResult` count it.
    const countsAsNeed = row.needs || row.asks;
    const hasNeedNest = rowNests.some(n => !!n.needs);
    const tipText = row.tip?.tip ?? (momentKey && row.title ? row.title : row.label);
    const tipMeta = row.tip?.meta;
    const tipDetail = row.tip ? row.tip.detail : (!momentKey && row.title && row.title !== row.label ? row.title : undefined);
    const subRows: RailSubRow[] | undefined = more && momentKey && entryMembers ? entryMembers.map(m => ({
      key: m.key, label: m.label, title: m.title, tipMeta: m.tip?.meta, tipDetail: m.tip?.detail, value: m.value, word: m.word, decided: m.decided, needs: m.needs,
      asks: m.asks, busy: m.busy, revised: m.revised, version: m.version, spent: spent.get(m.key), on: m.on,
      mark: m.mark, hover: m.hover, open: m.open, unkeep: m.unkeep, unkeepTip: m.unkeepTip,
      nests: nests.filter(nest => nest.key === m.key && m.key !== row.key),
    })) : undefined;
    return {
      key: row.key,
      was: row.was,
      threadId: thread.id,
      threadOrder,
      at: entry.at,
      displayAt: row.displayAt,
      mark: row.mark,
      hover: row.hover,
      place,
      label: row.label,
      rawLabel: singleEdit?.label,
      editKind: singleEdit?.kind,
      stretch: singleEdit?.range,
      clipIds: spotClips?.clipIds,
      overlayClipIds: spotClips?.overlayClipIds,
      brollSectionId: singleEdit?.kind === "broll" && brollSections ? (brollSection?.id ?? null) : undefined,
      brollSectionRange: brollSection?.range,
      combinable,
      value: row.value,
      word: row.word,
      ...(row.workingStatus && { workingStatus: row.workingStatus }),
      ...(row.workingTaskId && { workingTaskIds: [row.workingTaskId] }),
      ...(row.workingRunId && { workingRunId: row.workingRunId }),
      ...(row.isCardAction && { isCardAction: true }),
      decision: row.decision,
      needs: row.needs,
      asks: row.asks,
      isAskingCurrent: !!askingRowKey && askingRowKey === row.key,
      pending: row.pending,
      busy: row.busy,
      revised: row.revised,
      decided: row.decided,
      rejected: row.rejected,
      skipped: row.skipped,
      countsAsNeed,
      hasNeedNest,
      isCall,
      isMarker: !!singleEdit?.marker,
      on: row.on,
      version: row.version,
      fresh: row.fresh,
      spent: spent.get(row.key),
      tipText,
      tipMeta,
      tipDetail,
      logControl: "open-pass-item",
      logLabel: momentKey ? "Moment" : "Pass item",
      open: row.open,
      members: railMembers,
      unkeepCall: isCall ? row.unkeep : undefined,
      unkeepTip: row.unkeepTip,
      hadCheck: rowEdits.some(e => !!e.check),
      nests: rowNests,
      ...(subRows && momentKey && more && { moment: { key: momentKey, more, unfolded: !!momentOpen, toggle: () => fold(momentKey), subRows } }),
      callIndex: row.callIndex,
      editRef: singleEdit,
    };
  });
  useEffect(() => {
    rail.report(thread.id, empty ? undefined : {
      you: need, optional: optional.length, working: inPlace("working").length, done: inPlace("done").length,
      threadOrder, rows: railRows, edits, listLoaded,
    });
  });
  useEffect(() => () => { rail.report(thread.id); }, [rail, thread.id]);
  if (empty) return null;
  // A request whose row is under a list is drawn there, under that row, and nowhere else. One about a cut or edit with
  // no row at all still shows, under what the pass made.
  const placed = new Set(entries.flatMap(entryKeys));
  const soFar = (!!working || !!pass?.running) && !made;
  const canSeeAll = edits.length > 0;
  const seeProps = { thread, actions, single, rows: totalRows + rejected.length, count: totalRows, soFar, list: listState, reveal, column: true };
  // When Scarlet's reply carries the inline jump pill, skip repeating See edit here; otherwise show the pill or See edit.
  const seeEvery = replyHasPill ? null : (fallbackPill ?? (single && canSeeAll ? <EditResultLink {...seeProps} place="inline" /> : null));
  // The column lists and counts what the pass made, so the chat adds no line of counts under Scarlet's reply (the
  // editor took it out on 2026-11-28); a request's one edit keeps its See edit link.
  return <div ref={host} className="simple-pass" role="group" aria-label="Dialogue pass" data-thread={thread.id}>
    {/* A request about a cut or edit that has no row still shows, under what the pass made. */}
    {nests.filter(nest => !placed.has(nest.key)).map(nest => nest.node)}
    <div className="simple-pass-line req-row">
      {seeEvery}
      {/* The pass goes in once its calls are decided and Scarlet finishes checking. */}
      {waiting && pass?.deciding && <span className="simple-pass-ok">Applying…</span>}
      <span className="req-right">{aside}</span>
    </div>
    {/* Only a failed apply offers Retry, after the reason. */}
    {pass?.error && <p className="simple-error" role="alert">{pass.error}
      {waiting && !pass.deciding && <button type="button" className="simple-link req-recover" onClick={pass.apply}>Retry</button>}</p>}
  </div>;
}

/**
 * What any other request made, as its block in the chat: one sentence, See edit when it made one, and a request about
 * an edit with no row (`nests`). Its rows are in the column of edits, as a pass's are: Needs review lists the flagged
 * edits not yet decided, Safe edits the ones Scarlet didn't flag, Working the ones sent back and Done the ones kept or
 * rejected. Edits of one name that overlap exactly are one row.
 */
export function ThreadResult({ projectId, thread, threadOrder = 0, edits, rejected, actions, aside, working, nests = noNests, spent = noSpent, list, listedNeed, lastOpen: heldOpen, listLoaded, askingRowKey, replyHasPill, fallbackPill }: { projectId: string; thread: Thread; threadOrder?: number; edits: Omit<ThreadEdit, "at">[]; rejected?: Omit<ThreadEdit, "at">[]; actions: ChatActions;
  aside?: ReactNode; working?: boolean; nests?: readonly Nest[]; spent?: Spent;
  /** Which list is open and what Needs review has listed, held by the turn: the block is mounted anew when it moves
   *  between the conversation and the place above the message box, and a list the editor opened must not close then,
   *  nor turn into another. `lastOpen` is the edit last opened. `wasShowing` and `linger` are the chat's, which the
   *  column doesn't use. */
  list: PassList; listedNeed: RefObject<Set<string>>; wasShowing?: RefObject<boolean>; linger?: ReviewLinger; lastOpen?: RefObject<string | undefined>;
  /** The engine's list of the request's edits has come: see `PassSummary`. */
  listLoaded?: boolean;
  /** The row key whose question is currently displayed over the message box, so it lights up. */
  askingRowKey?: string;
  /** True when Scarlet's reply text already carries the inline jump pill at its end. */
  replyHasPill?: boolean;
  /** Standalone jump pill shown here when the request finished with edits but no reply text from Scarlet. */
  fallbackPill?: ReactNode }) {
  const facts = useThreadFacts({ projectId, thread, edits, rejected, actions });
  const modelAt = useWorkingModel();
  const handedOffAt = useHandedOffModel();
  const activeTaskEvents = useProjectStore(useShallow(s => Object.fromEntries(thread.tasks.flatMap(t => {
    if (!isWorking(t.state)) return [];
    const own = s.current?.taskEvents[t.id];
    return own ? [[t.id, own] as const] : [];
  }))));
  const taskById = useMemo(() => new Map(thread.tasks.map(t => [t.id, t])), [thread.tasks]);
  const { reviewed, canUnkeep, revising, rejecting, adding, gone, showing, shownEdit, groups, need, openEdit, openId, brollSections } = facts;
  const [open, setOpen] = list;
  const [host, reveal] = useReveal(open);
  const rail = useReviewRailReporter()!;
  const { timeline } = useShownCut();
  const media = useProjectStore(s => s.current?.media);
  const fps = useProjectStore(s => s.current?.project.settings.fps);
  const threadChanges = useMemo(() => [...thread.changes, ...thread.flagged ?? []], [thread.changes, thread.flagged]);
  const clipsBySpot = useMemo(() => editClipIdsBySpot(threadChanges, edits, timeline), [threadChanges, edits, timeline]);
  const tab = tabShown(open);
  // Each row's list. Working and Done are right below, so a decided or sent-back edit moves there at once.
  const { rowOf, placeOf, tracked } = threadRowPlaces(facts, nests);
  const place = (e: Omit<ThreadEdit, "at">) => placeOf.get(rowOf.get(editKey(e)) ?? "");
  const onScreen = (e: Omit<ThreadEdit, "at">) => { const at = place(e); return tab === "you" ? at === "you" || at === "optional" : at === tab; };
  const countOf = (at: RowPlace) => tracked.filter(row => row.place === at).length;
  const single = !working && groups.length === 1 ? shownEdit ?? edits[0] : undefined;
  // An edit opened from somewhere else (the timeline, ⌘Z) shows the list that holds it: Needs review for one that
  // waits, Working for one sent back, Done for one decided. One opened from the list, stepped to or moved on to is in
  // the list shown already.
  const ownOpen = useRef<string>(undefined);
  const lastOpen = heldOpen ?? ownOpen;
  const openPlace = openEdit ? place(openEdit) : undefined;
  useEffect(() => {
    if (listLoaded === false && !openEdit && showing) return;
    const was = lastOpen.current;
    lastOpen.current = openId;
    if (!openEdit) return;
    if (openId === was) {
      if (tab !== "you" && (openPlace === "you" || openPlace === "optional")) {
        setOpen(openPlace === "you" ? "need" : undefined);
      }
      return;
    }
    const at = openPlace;
    const shown = tab === "you" ? at === "you" || at === "optional" : at === tab;
    if (shown) { if (at === "you") setOpen(o => o ?? "need"); }
    else if (at) setOpen(at === "you" ? "need" : at === "optional" ? undefined : at);
  }, [openId, openPlace]); // eslint-disable-line react-hooks/exhaustive-deps
  // There is no list of every edit to open: one left open from the line that used to open the edits Scarlet didn't
  // flag lets go, as they are listed under Safe edits.
  useEffect(() => { if (open === "all") setOpen(undefined); }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
  if (tab === "you") {
    for (const edit of edits) if (place(edit) === "you") listedNeed.current.add(editKey(edit));
    for (const edit of gone) if (place(edit) === "you") listedNeed.current.add(editKey(edit));
  }
  // The edits the sentence would name are said by their rows while the lists on screen have one for each of them.
  const rowsName = edits.every(e => e.beforeCut || e.marker || e.elsewhere || onScreen(e));
  const made = useMemo(() => {
    if (working) return undefined;
    const said = madeSentence(edits, lengthLabel, false, rowsName);
    // A request that only flagged an edit another one made has made nothing to say.
    return said.length ? said : undefined;
  }, [working, edits, rowsName]);
  // A request about an edit with a row is drawn under that row in the column and nowhere else.
  const listed = new Set(rowOf.keys());
  const canSeeAll = open === "all" || edits.length > 0;
  const seeProps = { thread, actions, single, rows: groups.length + gone.length, count: groups.length, soFar: working && !made, list, reveal, column: true };
  const seeEvery = replyHasPill ? null : (fallbackPill ?? (single && canSeeAll ? <EditResultLink {...seeProps} place="inline" /> : null));
  const optional = countOf("optional");
  const railRows: RailRow[] | undefined = !edits.length && !gone.length ? undefined : [
    ...groups.map(({ members, continuousBroll }): RailRow => {
      const rowEdits = members.map(m => m.edit);
      const waiting = (e: Omit<ThreadEdit, "at">) => !!e.check && !reviewed(e) && !revising(e);
      const asking = (e: Omit<ThreadEdit, "at">) => asksEditor(revising(e));
      const openHere = showing?.rejected ? undefined : rowEdits.find(e => !!showing && matchesEdit(showing, e));
      const shown = openHere ?? rowEdits.find(asking) ?? rowEdits.find(waiting) ?? rowEdits[0]!;
      const key = editKey(rowEdits[0]!);
      const rowNests = rowEdits.flatMap(e => nests.filter(n => n.key === editKey(e)));
      const hasNeedNest = rowNests.some(n => !!n.needs);
      const rowTabPlace = placeOf.get(editKey(rowEdits[0]!)) ?? "optional";
      const on = !!openHere;
      const isKept = rowEdits.every(e => reviewed(e));
      const revisingNow = revising(shown) ?? rowEdits.map(revising).find(r => !!r && isWorking(r.state)) ?? rowEdits.map(revising).find(Boolean);
      const isRevising = !!revisingNow;
      const busy = !!revisingNow && isWorking(revisingNow.state);
      const word = revisionWord(revisingNow, { rejecting: rowEdits.some(rejecting), adding: rowEdits.some(adding), nextQueuedId: actions.nextQueuedId });
      const workingStatus = busy ? (handedOffAt(revisingNow) ?? word) : word;
      const revisingTaskIds = [...new Set(rowEdits.flatMap(e => {
        const r = revising(e);
        return r && taskById.has(r.id) ? [r.id] : [];
      }))];
      const revisingTask = revisingNow ? taskById.get(revisingNow.id) : undefined;
      const workingRunId = revisingTask ? (revisingTask.resumeRootId ?? revisingTask.id) : undefined;
      const isCardAction = (!!revisingTask && (isAddRequest(revisingTask) || isRejectRequest(revisingTask))) || rowEdits.some(adding) || rowEdits.some(rejecting);
      const liveEvents = busy && revisingTask ? activeTaskEvents[revisingTask.id] : undefined;
      const liveStep = liveEvents?.length ? runNow(liveEvents) : undefined;
      const asks = asksEditor(revisingNow);
      const revised = shown.check === REVISED_CHECK && !reviewed(shown) && !isRevising;
      const decided = isKept && !isRevising;
      const decision = decided ? (shown.marker ? "Done" : "Kept") : undefined;
      const needs = !asks && !isRevising && rowEdits.some(waiting);
      const countsAsNeed = rowEdits.some(e => asksEditor(revising(e)) || (!!e.check && !reviewed(e) && !revising(e)));
      const at = Math.min(...rowEdits.map(e => (e as ThreadEdit).at ?? e.range.start));
      const displayAt = continuousBroll
        ? at
        : ((!reviewed(shown) && !isRevising ? shown.reviewRange?.start : undefined) ?? ((shown as ThreadEdit).at ?? shown.range.start));
      const value = rowTabPlace === "done"
        ? decision
        : (continuousBroll ? "B-roll" : (shown.kind === "transition" ? editTransitionWord(shown, changeForEdit(thread, shown.changeId), timeline) : undefined) ?? editRowWord(shown));
      const label = (shown.reason && shown.summary) || shown.label;
      const checkTitle = revised || shown.reason ? undefined : shown.check;
      const version = continuousBroll
        ? Math.max(0, ...rowEdits.map(editVersion))
        : (rowEdits.length === 1 ? editVersion(shown) : 0);
      const spentText = rowEdits.map(e => spent.get(editKey(e))).find(Boolean);
      const isAskingCurrent = !!askingRowKey && rowEdits.some(e => editKey(e) === askingRowKey);
      const combinable = !shown.beforeCut && (shown as ThreadEdit).at === undefined && shown.kind !== "cut" && !shown.marker;
      const stretch: TimeRange = {
        start: Math.min(...rowEdits.map(e => e.range.start)),
        end: Math.max(...rowEdits.map(e => e.range.end)),
      };
      const allClipIds = new Set<string>();
      const allOverlayIds = new Set<string>();
      for (const e of rowEdits) {
        const sc = clipsBySpot.get(editKey(e));
        if (!sc) continue;
        for (const id of sc.clipIds) allClipIds.add(id);
        for (const id of sc.overlayClipIds) allOverlayIds.add(id);
      }
      const brollSection = (continuousBroll || shown.kind === "broll") && brollSections
        ? brollSectionForEdit(brollSections, stretch, [...allOverlayIds, ...allClipIds])
        : undefined;
      const railMembers: RailEditMember[] = rowEdits.map(e => ({
        threadId: thread.id,
        edit: e,
        canUnkeep: !e.marker && canUnkeep(e),
      }));
      const shownChange = changeForEdit(thread, shown.changeId);
      const rowTip = editRowTooltip(shown, {
        change: shownChange,
        timeline,
        media,
        fps,
        places: rowEdits.length,
        version,
        status: word ?? decision,
        by: modelAt(revisingNow),
      });
      const brollShotLabels = continuousBroll
        ? [...new Set(rowEdits.map(e => ((e.reason && e.summary) || e.label).trim()).filter(Boolean))]
        : [];
      const brollTipMeta = continuousBroll
        ? ["B-roll", stretch.end > stretch.start ? lengthLabel(stretch.end - stretch.start) : undefined, decided ? decision : undefined].filter(Boolean).join(" · ")
        : undefined;
      const brollTipDetail = continuousBroll && brollShotLabels.length > 1
        ? (brollShotLabels.length <= 3 ? brollShotLabels.join("\n") : `${brollShotLabels[0]}\n${brollShotLabels[1]}\nand ${brollShotLabels.length - 2} more`)
        : undefined;
      const rowWas = [...new Set(rowEdits.flatMap(e => [editKey(e), ...e.previous.map(editKey)]).filter(k => k !== key))];
      return {
        key,
        was: rowWas,
        threadId: thread.id,
        threadOrder,
        at,
        displayAt,
        mark: displayAt,
        hover: { threadId: thread.id, editKey: editKey(shown) },
        place: rowTabPlace,
        label,
        rawLabel: shown.label,
        editKind: continuousBroll ? "broll" : shown.kind,
        stretch,
        clipIds: allClipIds.size ? [...allClipIds] : undefined,
        overlayClipIds: allOverlayIds.size ? [...allOverlayIds] : undefined,
        brollSectionId: (continuousBroll || shown.kind === "broll") && brollSections ? (brollSection?.id ?? null) : undefined,
        brollSectionRange: brollSection?.range,
        ...(continuousBroll && { continuousBroll: true }),
        combinable,
        value,
        word,
        ...(workingStatus && { workingStatus }),
        ...(revisingTaskIds.length > 0 && { workingTaskIds: revisingTaskIds }),
        ...(workingRunId && { workingRunId }),
        ...(isCardAction && { isCardAction: true }),
        decision,
        needs,
        asks,
        isAskingCurrent,
        pending: isRevising,
        busy,
        revised,
        decided,
        rejected: false,
        skipped: false,
        countsAsNeed,
        hasNeedNest,
        isMarker: !!shown.marker,
        on,
        version,
        spent: spentText,
        tipText: rowTip.tip,
        tipMeta: brollTipMeta ?? rowTip.meta,
        tipDetail: liveStep ?? brollTipDetail ?? rowTip.detail ?? checkTitle,
        logControl: "open-edit",
        logLabel: "Edit",
        open: () => actions.openEdit(thread, shown),
        members: railMembers,
        hadCheck: rowEdits.some(e => !!e.check),
        nests: rowNests,
        editRef: shown,
      };
    }),
    ...gone.map((e): RailRow => {
      const key = editKey(e);
      const rowNests = nests.filter(n => n.key === key);
      const on = !!showing && (matchesEdit(showing, e) || matchesEdit(e as ThreadEdit, showing));
      const goneTip = editRowTooltip(e, { change: changeForEdit(thread, e.changeId), timeline, media, fps });
      return {
        key,
        was: e.previous.map(editKey),
        threadId: thread.id,
        threadOrder,
        at: e.range.start,
        displayAt: e.range.start,
        mark: undefined,
        hover: { threadId: thread.id, editKey: key },
        place: "done",
        label: e.label,
        rawLabel: e.label,
        combinable: false,
        value: "Rejected",
        word: undefined,
        decision: "Rejected",
        needs: false,
        asks: false,
        isAskingCurrent: false,
        pending: false,
        busy: false,
        revised: false,
        decided: false,
        rejected: true,
        skipped: false,
        countsAsNeed: false,
        hasNeedNest: rowNests.some(n => !!n.needs),
        on,
        version: 0,
        tipText: goneTip.tip,
        tipMeta: goneTip.meta,
        tipDetail: goneTip.detail,
        logControl: "open-edit",
        logLabel: "Rejected edit",
        open: () => actions.openEdit(thread, e),
        members: [],
        nests: rowNests,
        editRef: e,
      };
    }),
  ];
  useEffect(() => {
    rail.report(thread.id, !edits.length && !gone.length ? undefined : {
      you: need, optional, working: countOf("working"), done: countOf("done"),
      threadOrder, rows: railRows, edits, listLoaded,
    });
  });
  useEffect(() => () => { rail.report(thread.id); }, [rail, thread.id]);
  // No line of counts under Scarlet's reply: the column lists and counts the edits (2026-11-28).
  return <div ref={host} className="simple-pass" role="group" aria-label="Edits" data-thread={thread.id}>
    <div className="simple-pass-line req-row">
      {seeEvery}
      <span className="req-right">{aside}
        {/* Undo these edits and File this thread have no place in the chat for now. What they reported still shows. */}
        <ThreadAction projectId={projectId} thread={thread} edits={edits} onPlay={ref => actions.openEdit(thread, ref)} menuOnly menu={false} /></span>
    </div>
    {nests.filter(nest => !listed.has(nest.key)).map(nest => nest.node)}
  </div>;
}
