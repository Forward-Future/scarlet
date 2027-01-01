import { useCallback, useLayoutEffect, useMemo, useRef, type Dispatch, type SetStateAction } from "react";
import { clipEnd, cutAdjustBounds, cutAdjustLock, editAdjustBounds, editAdjustmentOptions, editAdjustmentVersions, timelineDuration, withHandles, type Change, type CutLock, type MediaAsset, type TimeRange, type Timeline } from "@scarlet/timeline";
import { ScarletApiError, type ThreadEdit } from "@scarlet/shared";
import type { CutAdjustOptions, CutEdgeReadout, CutStop } from "../../components/review/TimelineCutTrim";
import { useReviewTimeline } from "../../components/review/useReviewTimeline";
import { useTranscriptWindow } from "../../components/transcript/useTranscriptWindow";
import { cutWords } from "../../lib/transcriptMap";
import { api } from "../../lib/client";
import { editRowWord } from "../../lib/editKind";
import type { Call, CutChoice } from "../../lib/passCalls";
import type { Thread } from "../../lib/threads";
import { beginEdgeUndo, useUndoStore } from "../../lib/undo";
import { appLog, errorName } from "../../lib/appLog";
import { player } from "../../lib/player";
import { useProjectStore } from "../../stores/project";
import type { AppliedCutSide } from "./useAppliedCut";
import type { Listening } from "./types";

const WORD_WINDOW_HANDLES = 8;
/** ⌘Z is waiting for a step on its way or taking one back. */
const undoBusy = () => useUndoStore.getState().undoing !== undefined;
const MAX_READOUT_WORDS = 4;

interface UseCutAdjustInputs {
  projectId: string;
  branch?: string;
  branchId?: string;
  head: string | null;
  timeline: Timeline | null;
  media: MediaAsset[];
  fps: number;
  // Applied edit / cut context
  focusThread?: Thread;
  shownChange?: Change;
  reviewingEdit?: ThreadEdit;
  selectedMoment?: boolean;
  hasReviewRange?: boolean;
  singleEdit?: boolean;
  /** Set on a card opened from a red mark, for ⌘Z to put it back so. */
  reviewBar?: { part?: TimeRange };
  leaving?: boolean;
  cutKey?: string;
  appliedCut?: TimeRange;
  beforeTimeline?: Timeline;
  expandedTimeline?: Timeline;
  /** The cut’s own recording, even when Before has been rebased onto a later review version. */
  originalTimeline?: Timeline;
  otherCuts: readonly TimeRange[];
  stagedAround: readonly { removed: TimeRange }[];
  setCutSide: Dispatch<SetStateAction<AppliedCutSide | undefined>>;
  onAppliedRejected(version: string): void;
  onEngineLeave?(asked: boolean): void;
  cutName?: string;
  // Waiting dialogue pass call context
  pass?: Change;
  openCall?: Call;
  listening?: Listening;
  setListening: Dispatch<SetStateAction<Listening | undefined>>;
  conflict?: boolean;
  openCallBack?: boolean;
  deciding?: boolean;
  heard?: TimeRange;
  callTimeline?: Timeline;
  callView?: {
    timeline: Timeline;
    cut: TimeRange;
    duration: number;
    toWorking: { toMedia(t: number): number };
    shown: readonly { removed: TimeRange }[];
  };
  /**
   * The pass's cuts by index, placed on the version `heard` is on. One that can't be placed there is undefined, and
   * then the call's edges don't move: there is nothing to stop them short of it.
   */
  passRemovals?: readonly (TimeRange | undefined)[];
  /** Decides the open call. Pulling its cut to nothing puts the whole cut back: the footage stays, whatever the call proposes. */
  onDecideCall(choice: CutChoice): void;
}

/**
 * What the cuts that meet this one at its join took out, before it and after it, on the clock of the version it was cut
 * from: each cut beside it whose footage ends where the next one's begins.
 */
export function meetingCuts(own: TimeRange, others: readonly TimeRange[], fps: number) {
  const near = 1.5 / fps;
  let lead = 0, trail = 0;
  // Each step goes a cut further out, so the walk ends.
  for (let edge = own.start, next; (next = others.find(r => Math.abs(r.end - edge) <= near && r.end - r.start > near)); edge = next.start) lead += next.end - next.start;
  for (let edge = own.end, next; (next = others.find(r => Math.abs(r.start - edge) <= near && r.end - r.start > near)); edge = next.end) trail += next.end - next.start;
  return { lead, trail };
}

const LOCK_LABEL_MAX = 40;

/** What a cut's dimmed handles say when its edges can't move on the spot, and what to do instead. */
export function cutLockText(lock: CutLock): string {
  const why = (() => {
    switch (lock.why) {
      case "across": {
        const { clip, track } = lock;
        const label = clip.label?.trim();
        const named = label && `“${label.length > LOCK_LABEL_MAX ? `${label.slice(0, LOCK_LABEL_MAX - 1).trimEnd()}…` : label}”`;
        const thing = clip.kind === "caption" ? named ? `the caption ${named}` : "a caption"
          : clip.kind === "color" ? "a background"
          : named ?? (track.kind === "audio" ? "a sound" : "another clip");
        return `${thing} runs across it`;
      }
      case "recordings": return "a different recording plays on one side of it";
      case "speed": return "the footage plays at a different speed on each side of it";
      case "transition": return "a transition sits on it";
      case "room": return "neither edge has anywhere to go";
      default: return "a later edit changed the footage around it";
    }
  })();
  return `Can’t drag this cut: ${why}. Revise (R) to change it.`;
}

/**
 * What ends the footage either side of a join, where an edge that takes more of it stops when no cut is in the way: the
 * start or end of the video, or another edit (a zoom, another shot, a cut it can't join).
 */
export function footageEnds(timeline: Timeline, at: number, fps: number) {
  const near = 0.5 / fps;
  const clips = timeline.tracks.filter(t => t.kind === "video").flatMap(t => t.clips);
  const before = clips.find(c => Math.abs(clipEnd(c) - at) <= near);
  const after = clips.find(c => Math.abs(c.timelineIn - at) <= near);
  return {
    start: before && before.timelineIn <= near ? "Up to the start of the video" : "Up to the edit before",
    end: after && clipEnd(after) >= timelineDuration(timeline) - near ? "Up to the end of the video" : "Up to the edit after",
  };
}

/** Only retry the very same timed edit. Re-projecting it can recover fractions of a microsecond lost to rounding. */
function sameTimedEdit(shown: ThreadEdit, fresh: ThreadEdit) {
  return fresh.changeId === shown.changeId && fresh.spot === shown.spot && fresh.kind === shown.kind
    && !fresh.rejected && !fresh.marker && fresh.at === undefined && !fresh.beforeCut
    && Math.abs(fresh.range.start - shown.range.start) <= 1e-6 && Math.abs(fresh.range.end - shown.range.end) <= 1e-6;
}

/** Only retry the very same cut, by the footage it took out. Its join can have moved, and its Before can play a copy made on the latest video. */
function sameCut(shown: ThreadEdit, fresh: ThreadEdit) {
  const was = (shown.savedCut ?? shown.beforeCut)?.removed, now = (fresh.savedCut ?? fresh.beforeCut)?.removed;
  return fresh.changeId === shown.changeId && fresh.spot === shown.spot
    && !fresh.rejected && !fresh.marker && fresh.at !== undefined && !!was && !!now
    && Math.abs(now.start - was.start) <= 1e-6 && Math.abs(now.end - was.end) <= 1e-6;
}

/** Sent again on the newer video, a move can just reach too far, where a shorter one would save. The engine says to use Revise then too, so the first reason stands. */
const refusedAgain = (first: unknown, again: unknown) => again instanceof ScarletApiError && again.code === "needs_scarlet" ? first : again;

/**
 * Provides timeline edge-drag adjustment for any open edit that can be updated directly by the engine
 * without asking the AI model again:
 * - An applied cut (`adjustCut`, zero model round-trip, ⌘Z undo)
 * - A waiting dialogue pass call (`reviseStagedCut`, ⌘Z undo)
 * - Any timed non-cut edit (`adjustEdit`: captions, B-roll, graphics, overlays, added audio clips, split-clip zooms/reframes/voice edits, music dips, J/L split edits)
 * Applied cuts that cannot move keep their grips and explain why.
 */
/** How long an edge waits for its last move to show on the band before it can be moved again regardless. */
const MOVE_HOLD_MS = 3000;

export function useCutAdjust({
  projectId, branch = "main", branchId, head, timeline, media, fps,
  focusThread, shownChange, reviewingEdit, selectedMoment, hasReviewRange, singleEdit, reviewBar, leaving, cutKey, appliedCut, beforeTimeline, expandedTimeline, originalTimeline = beforeTimeline, otherCuts, stagedAround, setCutSide, onAppliedRejected, onEngineLeave, cutName,
  pass, openCall, listening, setListening, conflict, openCallBack, deciding, heard, callTimeline, callView, passRemovals, onDecideCall,
}: UseCutAdjustInputs): CutAdjustOptions | undefined {
  const busy = useRef(false);
  // Saves still enter Undo when the user leaves their card. Only the card that initiated one owns playback.
  const selection = useRef(0);
  useLayoutEffect(() => () => { selection.current++; },
    [projectId, branch, branchId, focusThread?.id, reviewingEdit?.changeId, reviewingEdit?.spot, listening?.key]);
  // The edit whose move was last saved, or the pass of the call. The save answers before the edit is read again on the
  // working cut it made (the call, on the pass that took its place), and until then the band is where the move began:
  // an edge moved from it would be worked out against a place the edit has left. Closing the edit lets go of it too.
  const moved = useRef<({ edit: ThreadEdit } | { pass: Change }) & { at: number }>(undefined);
  useLayoutEffect(() => {
    const was = moved.current;
    // An edit read again while its move is still being saved, as when another edit landed first, hasn't moved yet.
    if (was && "edit" in was && busy.current && reviewingEdit?.changeId === was.edit.changeId && reviewingEdit.spot === was.edit.spot) was.edit = reviewingEdit;
    if (was && ("pass" in was ? was.pass !== pass : was.edit !== reviewingEdit)) moved.current = undefined;
  }, [reviewingEdit, pass]);
  // A save that changed nothing reads the edit again as the same one: the hold ends by itself, so an edge is never stuck.
  // While ⌘Z waits for a Reject or Add on its way, or takes a step back, no edge moves either: a drag saved meanwhile
  // would land on top of what ⌘Z takes back.
  const saving = useCallback(() => busy.current || undoBusy() || (!!moved.current && Date.now() - moved.current.at < MOVE_HOLD_MS), []);

  const activeMode = appliedCut && beforeTimeline && timeline && reviewingEdit && focusThread && !leaving && !reviewingEdit.rejected && !reviewingEdit.marker && reviewingEdit.beforeCut
    ? "applied" as const
    : !appliedCut && timeline && reviewingEdit && focusThread && !leaving && !reviewingEdit.rejected && !reviewingEdit.marker && !reviewingEdit.beforeCut && reviewingEdit.at === undefined && !selectedMoment && !hasReviewRange && reviewingEdit.range.end > reviewingEdit.range.start
      ? "edit" as const
      : openCall && pass && listening && !conflict && !openCallBack && !deciding && heard && callTimeline
        ? "call" as const
        : undefined;

  const displayedTimeline = activeMode === "applied"
    ? expandedTimeline ?? beforeTimeline
    : activeMode === "edit"
      ? timeline ?? undefined
      : activeMode === "call"
        ? (callView?.timeline ?? callTimeline)
        : undefined;
  const displayedBand = activeMode === "applied"
    ? appliedCut
    : activeMode === "edit"
      ? reviewingEdit?.range
      : activeMode === "call"
        ? (callView?.cut ?? heard)
        : undefined;
  const transcriptRange = useMemo(() => {
    if (!displayedTimeline || !displayedBand) return undefined;
    return withHandles(displayedBand, WORD_WINDOW_HANDLES, timelineDuration(displayedTimeline));
  }, [displayedTimeline, displayedBand?.start, displayedBand?.end]); // eslint-disable-line react-hooks/exhaustive-deps

  const { transcripts } = useTranscriptWindow(undefined, displayedTimeline ?? null, media, transcriptRange ?? { start: 0, end: 0 });
  const words = useMemo(() => {
    if (!displayedTimeline || !transcripts.length) return [];
    return cutWords(displayedTimeline, transcripts).map(w => ({
      text: w.word.text,
      start: w.placements[0]!.start,
      end: w.placements[0]!.end,
      mid: (w.placements[0]!.start + w.placements[0]!.end) / 2,
    }));
  }, [displayedTimeline, transcripts]);

  const describeEditEdge = useCallback((edge: "start" | "end", oldTime: number, newTime: number, nextRange: TimeRange): CutEdgeReadout => {
    const isSplit = reviewingEdit?.kind === "split";
    if (nextRange.end - nextRange.start <= 0.5 / fps) {
      return { text: isSplit ? "Straight cut" : `Remove ${editRowWord(reviewingEdit ?? {}).toLowerCase()}`, tone: "take-out" };
    }
    const delta = newTime - oldTime;
    if (Math.abs(delta) < 0.5 / fps) return { text: edge === "start" ? "Starts here" : "Ends here", tone: "neutral" };
    const longer = (edge === "start" && delta < 0) || (edge === "end" && delta > 0);
    const action = edge === "start"
      ? (delta < 0 ? "Starts earlier" : "Starts later")
      : (delta > 0 ? "Ends later" : "Ends earlier");
    const signed = `${longer ? "+" : "−"}${Math.abs(delta).toFixed(2)} s`;
    const nearWord = words.find(w => newTime >= w.start - 0.08 && newTime <= w.end + 0.08);
    return {
      text: nearWord ? `${action} · on “${nearWord.text}”` : action,
      tone: longer ? "put-back" : "neutral",
      delta: signed,
    };
  }, [words, fps, reviewingEdit]);

  // 1. Applied cut bounds (strictly checks live working cut via cutAdjustBounds — refuses spanned joins silently).
  const appliedBounds = useMemo(() => {
    if (activeMode !== "applied" || !timeline || !reviewingEdit?.beforeCut || reviewingEdit.at === undefined || !appliedCut || !beforeTimeline) return;
    const ownRemoved = reviewingEdit.beforeCut.removed;
    const ownLen = ownRemoved.end - ownRemoved.start;
    if (ownLen <= 0.5 / fps) return;
    // A rearranged interior cut that mapped onto 0:00 isn't an opening cut: its `before` footage doesn't start at 0:00.
    if (reviewingEdit.at <= 0.5 / fps && ownRemoved.start > 1 / fps) return;
    // A join that doesn't match this cut alone holds the cuts that meet it there too (as the engine reads it). The edge
    // they share is theirs as well, and stays.
    const original = originalTimeline && { timeline: originalTimeline, start: ownRemoved.start };
    const raw = cutAdjustBounds(timeline, reviewingEdit.at, ownLen, fps, media, { original })
      ?? cutAdjustBounds(timeline, reviewingEdit.at, ownLen, fps, media, { original, ...meetingCuts(appliedCut, otherCuts, fps) });
    if (!raw) return;
    const beforeDur = timelineDuration(expandedTimeline ?? beforeTimeline);
    const neighbors = [...otherCuts, ...stagedAround.map(s => s.removed)];
    const prevEnd = neighbors.reduce((max, r) => r.end <= appliedCut.start + 0.5 / fps ? Math.max(max, r.end) : max, 0);
    const nextStart = neighbors.reduce((min, r) => r.start >= appliedCut.end - 0.5 / fps ? Math.min(min, r.start) : min, beforeDur);
    const pad = 1 / fps;
    // Dragged onto the cut beside it, an edge meets it: the footage between them goes. A call still waiting between them
    // keeps the edge off.
    const meetStart = raw.connectStart && appliedCut.start + raw.connectStart.delta;
    const meetEnd = raw.connectEnd && appliedCut.end + raw.connectEnd.delta;
    // Less than two frames left between them flashes by, so the edge lands on the cut instead, unless Shift is held.
    const startShort = meetStart !== undefined ? appliedCut.start + raw.connectStart!.short : 0;
    const endShort = meetEnd !== undefined ? appliedCut.end + raw.connectEnd!.short : 0;
    const meets = {
      ...(meetStart !== undefined && prevEnd <= meetStart + 1.5 / fps && { start: { at: meetStart, short: startShort, sliver: Math.max(startShort, meetStart + 2 / fps) } }),
      ...(meetEnd !== undefined && nextStart >= meetEnd - 1.5 / fps && { end: { at: meetEnd, short: endShort, sliver: Math.min(endShort, meetEnd - 2 / fps) } }),
    };
    const reachStart = raw.connectStart?.short ?? raw.minStartDelta, reachEnd = raw.connectEnd?.short ?? raw.maxEndDelta;
    // A cut beside it stops an edge first, the cut it meets or one with a call between them; else what ends its footage.
    const byCutBefore = prevEnd > 0 && prevEnd + pad >= appliedCut.start + reachStart - 0.5 / fps;
    const byCutAfter = nextStart < beforeDur && nextStart - pad <= appliedCut.end + reachEnd + 0.5 / fps;
    const minStart = Math.min(appliedCut.start, meets.start?.at ?? Math.max(prevEnd > 0 ? prevEnd + pad : 0, appliedCut.start + reachStart));
    const maxStart = Math.min(appliedCut.end, appliedCut.start + raw.maxStartDelta);
    const minEnd = Math.max(appliedCut.start, appliedCut.end + raw.minEndDelta);
    const maxEnd = Math.max(appliedCut.end, meets.end?.at ?? Math.min(nextStart < beforeDur ? nextStart - pad : beforeDur, appliedCut.end + reachEnd));
    if (minStart >= appliedCut.start - 0.5 / fps && maxStart <= appliedCut.start + 0.5 / fps &&
        minEnd >= appliedCut.end - 0.5 / fps && maxEnd <= appliedCut.end + 0.5 / fps) return;
    const ends = footageEnds(timeline, reviewingEdit.at, fps);
    const stops: { start: CutStop; end: CutStop } = {
      start: { at: minStart, why: meets.start || byCutBefore ? "Up to the cut before" : ends.start },
      end: { at: maxEnd, why: meets.end || byCutAfter ? "Up to the cut after" : ends.end },
    };
    return { bounds: { minStart, maxStart, minEnd, maxEnd }, meets, stops };
  }, [activeMode, timeline, reviewingEdit, appliedCut, beforeTimeline, expandedTimeline, originalTimeline, otherCuts, stagedAround, fps, media]);

  // An open cut whose edges can't move on the spot still shows them, dimmed, saying why, so the editor knows to ask
  // Scarlet instead of hunting for a grip that isn't there.
  const appliedLock = useMemo(() => {
    if (activeMode !== "applied" || appliedBounds || !timeline || !reviewingEdit?.beforeCut || !appliedCut) return;
    if (reviewingEdit.at === undefined) return cutLockText({ why: "footage" });
    const removed = reviewingEdit.beforeCut.removed;
    const ownLen = removed.end - removed.start;
    if (ownLen <= 0.5 / fps || (reviewingEdit.at <= 0.5 / fps && removed.start > 1 / fps)) return cutLockText({ why: "footage" });
    const original = originalTimeline && { timeline: originalTimeline, start: removed.start };
    const plain = cutAdjustLock(timeline, reviewingEdit.at, ownLen, fps, media, { original });
    const met = meetingCuts(appliedCut, otherCuts, fps);
    const meeting = plain && (met.lead > 0 || met.trail > 0) ? cutAdjustLock(timeline, reviewingEdit.at, ownLen, fps, media, { original, ...met }) : plain;
    // The engine could move an edge, but none has anywhere to go past the cuts beside it.
    return cutLockText(plain && meeting ? meeting : { why: "room" });
  }, [activeMode, appliedBounds, timeline, reviewingEdit, appliedCut, originalTimeline, otherCuts, fps, media]);

  const describeCutEdge = useCallback((edge: "start" | "end", oldTime: number, newTime: number, nextRange: TimeRange): CutEdgeReadout => {
    if (nextRange.end - nextRange.start <= 0.5 / fps) {
      return { text: "Put back whole cut", tone: "put-back" };
    }
    const delta = newTime - oldTime;
    if (Math.abs(delta) < 0.5 / fps) return { text: edge === "start" ? "Cut start" : "Cut end", tone: "neutral" };
    const restoring = (edge === "start" && delta > 0) || (edge === "end" && delta < 0);
    const lo = Math.min(oldTime, newTime), hi = Math.max(oldTime, newTime);
    const crossed = words.filter(w => w.mid >= lo && w.mid <= hi);
    const signed = `${restoring ? "+" : "−"}${Math.abs(delta).toFixed(2)} s`;
    const meet = edge === "start" ? appliedBounds?.meets.start : appliedBounds?.meets.end;
    // On the cut beside it, the move joins the two: what's left between them goes with it.
    if (meet && Math.abs(newTime - meet.at) <= 1e-6) return { text: `Joins the cut ${edge === "start" ? "before" : "after"}`, tone: "take-out", delta: signed };
    if (crossed.length) {
      const shown = crossed.slice(0, MAX_READOUT_WORDS).map(w => w.text).join(" ");
      const more = crossed.length > MAX_READOUT_WORDS ? " …" : "";
      return {
        text: `${restoring ? "Put back" : "Cut"} “${shown}${more}”`,
        tone: restoring ? "put-back" : "take-out",
        delta: signed,
      };
    }
    return {
      text: restoring ? "Put back" : "Cut",
      tone: restoring ? "put-back" : "take-out",
      delta: signed,
    };
  }, [words, fps, appliedBounds]);

  // 2. Non-cut applied edit bounds (captions, B-roll, graphics, overlays, added audio, split zooms/reframes/voice, music dips, J/L split edits).
  // The engine reads the same saves, from this one back to the one that first made the edit, in any request.
  const adjusting = activeMode === "edit" ? reviewingEdit : undefined;
  const projectChanges = useProjectStore(s => adjusting && s.current?.id === projectId ? s.current.changes : undefined);
  const savedChange = useMemo(() => {
    if (!adjusting) return () => undefined;
    const known = new Map<string, Change>();
    for (const list of [projectChanges, focusThread?.flagged, focusThread?.changes]) for (const change of list ?? []) known.set(change.id, change);
    if (shownChange && !known.has(shownChange.id)) known.set(shownChange.id, shownChange);
    return (id: string) => known.get(id) ?? (id === adjusting.changeId ? shownChange : undefined);
  }, [adjusting, projectChanges, focusThread, shownChange]);
  // A save of the whole video kept no steps: what it laid is read from the versions either side.
  const compared = useMemo(() => adjusting && adjusting.kind !== "split" ? editAdjustmentVersions(adjusting, savedChange) : undefined, [adjusting, savedChange]);
  const savedBefore = useReviewTimeline(projectId, compared?.before, timeline);
  const savedAfter = useReviewTimeline(projectId, compared?.after, timeline);
  const reading = !!compared && ((!savedBefore.timeline && !savedBefore.error) || (!savedAfter.timeline && !savedAfter.error));
  const editBounds = useMemo(() => {
    if (!adjusting || !timeline || reading) return;
    const read = (version: string) => version === compared?.before ? savedBefore.timeline : version === compared?.after ? savedAfter.timeline : undefined;
    return editAdjustBounds(timeline, adjusting.range, fps, media, editAdjustmentOptions(adjusting, savedChange, read));
  }, [adjusting, timeline, reading, compared, savedBefore.timeline, savedAfter.timeline, savedChange, fps, media]);

  // 3. Waiting dialogue pass call bounds (clamped between neighboring staged cuts and any already-applied cuts).
  const callBounds = useMemo(() => {
    if (activeMode !== "call" || !pass || !openCall || !heard || !displayedTimeline || !displayedBand || !passRemovals) return;
    const dur = timelineDuration(displayedTimeline);
    const pad = 1 / fps;
    let minStart = 0, maxEnd = dur;
    let boundedLeft = false, boundedRight = false;
    for (let i = openCall.index - 1; i >= 0; i--) {
      const other = passRemovals[i];
      if (!other) {
        if (!boundedLeft) return;
        continue;
      }
      if (other.end <= heard.start + 0.5 / fps) {
        const delta = heard.start - other.end - pad;
        minStart = Math.max(minStart, displayedBand.start - Math.max(0, delta));
        boundedLeft = true;
      }
    }
    for (let i = openCall.index + 1; i < passRemovals.length; i++) {
      const other = passRemovals[i];
      if (!other) {
        if (!boundedRight) return;
        continue;
      }
      if (other.start >= heard.end - 0.5 / fps) {
        const delta = other.start - heard.end - pad;
        maxEnd = Math.min(maxEnd, displayedBand.end + Math.max(0, delta));
        boundedRight = true;
      }
    }
    if (callView) {
      for (const gap of callView.shown) {
        if (gap.removed.end <= displayedBand.start + 0.5 / fps) minStart = Math.max(minStart, gap.removed.end + pad);
        if (gap.removed.start >= displayedBand.end - 0.5 / fps) maxEnd = Math.min(maxEnd, gap.removed.start - pad);
      }
    }
    const bounds = {
      minStart: Math.min(minStart, displayedBand.start),
      maxStart: displayedBand.end,
      minEnd: displayedBand.start,
      maxEnd: Math.max(maxEnd, displayedBand.end),
    };
    // Only the pass's cuts and those already in the video stop a call's edges, short of the start or end of the video.
    const stops: { start: CutStop; end: CutStop } = {
      start: { at: bounds.minStart, why: minStart > 0.5 / fps ? "Up to the cut before" : "Up to the start of the video" },
      end: { at: bounds.maxEnd, why: maxEnd < dur - 0.5 / fps ? "Up to the cut after" : "Up to the end of the video" },
    };
    return { bounds, stops };
  }, [activeMode, pass, openCall, heard, displayedTimeline, displayedBand, passRemovals, callView, fps]);

  const finishRevision = useCallback((undo: ReturnType<typeof beginEdgeUndo>, res: { rejected?: boolean; version: string },
    threadId: string, edit: Pick<ThreadEdit, "changeId" | "spot">, origin: number, onAdjusted: () => void): boolean => {
    undo.record({
      kind: "revision",
      word: res.rejected ? "Reject" : "Adjust",
      projectId, branch, branchId,
      version: res.version,
      threadId,
      edit: { changeId: edit.changeId, spot: edit.spot, ...(singleEdit && { single: true }) },
      ...(reviewBar && { reviewBar }),
      ...(cutName && { name: cutName }),
    });
    if (res.rejected) {
      if (selection.current === origin) onAppliedRejected(res.version);
    } else {
      if (selection.current !== origin || undo.claimed) return false;
      onAdjusted();
    }
    return true;
  }, [projectId, branch, branchId, singleEdit, reviewBar, cutName, onAppliedRejected]);

  const commitApplied = useCallback(async (next: TimeRange) => {
    if (busy.current || undoBusy() || !head || !focusThread || !reviewingEdit?.beforeCut || reviewingEdit.at === undefined || !appliedCut || !cutKey) return;
    busy.current = true;
    const origin = selection.current;
    moved.current = { edit: reviewingEdit, at: Date.now() };
    const deltaStart = next.start - appliedCut.start;
    const deltaEnd = next.end - appliedCut.end;
    const moveFrom = (own: TimeRange): TimeRange => ({
      start: Math.max(0, own.start + deltaStart),
      end: Math.max(0, own.end + deltaEnd),
    });
    const nextRemoved = moveFrom(reviewingEdit.beforeCut.removed);
    const pullsToZero = nextRemoved.end - nextRemoved.start <= 0.5 / fps;
    if (pullsToZero) onEngineLeave?.(true);
    const undo = beginEdgeUndo(projectId, branch, branchId, cutName);
    try {
      const save = (version: string, range: TimeRange, at: number, before: NonNullable<ThreadEdit["beforeCut"]>) => useProjectStore.getState().adjustCut(
        focusThread.id,
        version,
        { changeId: reviewingEdit.changeId, spot: reviewingEdit.spot, label: reviewingEdit.label, range, at, before },
        moveFrom(before.removed),
      );
      const res = await save(head, reviewingEdit.range, reviewingEdit.at, reviewingEdit.beforeCut).catch(async error => {
        // Playback can hold an older timeline during a drag. Check the cut again before retrying once. The plain list has
        // the saved cut, so the engine needn't build what each Before plays.
        if (!(error instanceof ScarletApiError) || error.status !== 409 || error.code !== "cut_changed" || undo.claimed) throw error;
        const fresh = await api.threadEdits(projectId, focusThread.id, "list");
        const current = useProjectStore.getState().current;
        if (undo.claimed || selection.current !== origin || current?.id !== projectId
          || (current.project.branch ?? "main") !== branch || current.project.branchId !== branchId) throw error;
        const target = fresh.edits.find(e => sameCut(reviewingEdit, e));
        if (!fresh.version || fresh.version === head || !target) throw error;
        return save(fresh.version, target.range, target.at!, (target.savedCut ?? target.beforeCut)!)
          .catch(again => { throw refusedAgain(error, again); });
      });
      if (!finishRevision(undo, res, focusThread.id, reviewingEdit, origin, () => {
        player.pause();
        setCutSide(prev => ({ key: cutKey, side: prev?.key === cutKey ? prev.side : "after", take: (prev?.key === cutKey ? prev.take : 0) + 1 }));
      })) return;
      appLog("action", "adjust-cut", { change: reviewingEdit.changeId, spot: reviewingEdit.spot, rejected: res.rejected });
    } catch (e) {
      appLog("action", "adjust-cut-failed", { change: reviewingEdit.changeId, spot: reviewingEdit.spot, name: errorName(e) }, { level: "warn" });
      moved.current = undefined;
      if (selection.current !== origin) return;
      if (pullsToZero) onEngineLeave?.(false);
      undo.failed(e);
    } finally {
      undo.settled();
      busy.current = false;
    }
  }, [head, focusThread, reviewingEdit, appliedCut, cutKey, fps, projectId, branch, branchId, cutName, onEngineLeave, setCutSide, finishRevision]);

  const commitEdit = useCallback(async (next: TimeRange) => {
    if (busy.current || undoBusy() || !head || !focusThread || !reviewingEdit) return;
    busy.current = true;
    const origin = selection.current;
    const wasPlaying = player.isPlaying();
    moved.current = { edit: reviewingEdit, at: Date.now() };
    const pullsToZero = next.end - next.start <= 0.5 / fps;
    const startMoved = Math.abs(next.start - reviewingEdit.range.start) >= 0.5 / fps;
    const movedEdge = startMoved ? next.start : next.end;
    if (pullsToZero) onEngineLeave?.(true);
    const undo = beginEdgeUndo(projectId, branch, branchId, cutName);
    try {
      const save = (version: string, range: TimeRange) => useProjectStore.getState().adjustEdit(
        focusThread.id, version,
        { changeId: reviewingEdit.changeId, spot: reviewingEdit.spot, label: reviewingEdit.label, range, ...(reviewingEdit.kind && { kind: reviewingEdit.kind }) },
        next,
      );
      const res = await save(head, reviewingEdit.range).catch(async error => {
        // Playback can hold an older timeline during a drag. Check the edit again before retrying once.
        if (!(error instanceof ScarletApiError) || error.status !== 409 || error.code !== "cut_changed" || undo.claimed) throw error;
        const fresh = await api.threadEdits(projectId, focusThread.id);
        const current = useProjectStore.getState().current;
        if (undo.claimed || selection.current !== origin || current?.id !== projectId
          || (current.project.branch ?? "main") !== branch || current.project.branchId !== branchId) throw error;
        const target = fresh.edits.find(e => sameTimedEdit(reviewingEdit, e));
        if (!fresh.version || fresh.version === head || !target) throw error;
        return save(fresh.version, target.range).catch(again => { throw refusedAgain(error, again); });
      });
      if (!finishRevision(undo, res, focusThread.id, reviewingEdit, origin, () => {
        player.seek(Math.max(0, movedEdge - 1), true);
        if (wasPlaying) player.play();
      })) return;
      appLog("action", "adjust-edit", { change: reviewingEdit.changeId, spot: reviewingEdit.spot, kind: reviewingEdit.kind, rejected: res.rejected });
    } catch (e) {
      appLog("action", "adjust-edit-failed", { change: reviewingEdit.changeId, spot: reviewingEdit.spot, kind: reviewingEdit.kind, name: errorName(e) }, { level: "warn" });
      moved.current = undefined;
      if (selection.current !== origin) return;
      if (pullsToZero) onEngineLeave?.(false);
      undo.failed(e);
    } finally {
      undo.settled();
      busy.current = false;
    }
  }, [head, focusThread, reviewingEdit, fps, projectId, branch, branchId, cutName, onEngineLeave, finishRevision]);

  const commitCall = useCallback(async (next: TimeRange) => {
    if (busy.current || undoBusy() || !pass || !openCall || !listening || !heard) return;
    if (next.end - next.start <= 0.5 / fps) {
      onDecideCall("keep");
      return;
    }
    busy.current = true;
    const origin = selection.current;
    moved.current = { pass, at: Date.now() };
    const undo = beginEdgeUndo(projectId, branch, branchId, cutName);
    try {
      const nextWorking: TimeRange = callView
        ? { start: callView.toWorking.toMedia(next.start), end: callView.toWorking.toMedia(next.end) }
        : next;
      const version = callTimeline?.version ?? pass.fromVersion;
      const { change: revised, index: newIndex } = await useProjectStore.getState().reviseStagedCut(pass.id, openCall.index, {
        start: Math.min(nextWorking.start, nextWorking.end),
        end: Math.max(nextWorking.start, nextWorking.end),
        version,
        reason: openCall.reason,
        ...(openCall.summary && { summary: openCall.summary }),
      });
      undo.record({
        kind: "callAdjust",
        word: "Adjust",
        projectId, branch, branchId,
        changeId: revised.id,
        replacedId: pass.id,
        index: newIndex,
        ...(cutName && { name: cutName }),
      });
      if (selection.current !== origin || undo.claimed) return;
      player.pause();
      setListening(prev => ({
        changeId: revised.id,
        index: newIndex,
        cut: { start: Math.min(nextWorking.start, nextWorking.end), end: Math.max(nextWorking.start, nextWorking.end) },
        side: prev?.side ?? "after",
        take: (prev?.take ?? 0) + 1,
        key: `${revised.id}/${newIndex}`,
      }));
      appLog("action", "adjust-call", { change: revised.id, cut: newIndex, start: nextWorking.start, end: nextWorking.end });
    } catch (e) {
      appLog("action", "adjust-call-failed", { change: pass.id, cut: openCall.index, name: errorName(e) }, { level: "warn" });
      moved.current = undefined;
      // The editor has moved on to another edit: why this one couldn't be saved isn't about what's open now.
      if (selection.current !== origin) return;
      undo.failed(e);
    } finally {
      undo.settled();
      busy.current = false;
    }
  }, [pass, openCall, listening, heard, callView, callTimeline?.version, fps, projectId, branch, branchId, cutName, onDecideCall, setListening]);

  return useMemo<CutAdjustOptions | undefined>(() => {
    if (activeMode === "applied" && appliedBounds) {
      return {
        bounds: appliedBounds.bounds,
        meets: appliedBounds.meets,
        stops: appliedBounds.stops,
        tone: "cut",
        bandPrefix: "Cut",
        removeLabel: "Put back",
        describeEdge: describeCutEdge,
        busy: saving,
        onCommit: next => { void commitApplied(next); },
      };
    }
    if (activeMode === "applied" && appliedLock && appliedCut) {
      const { start, end } = appliedCut;
      return {
        bounds: { minStart: start, maxStart: start, minEnd: end, maxEnd: end },
        tone: "cut",
        locked: appliedLock,
        onCommit: () => {},
      };
    }
    if (activeMode === "edit" && editBounds && reviewingEdit) {
      return {
        bounds: editBounds,
        tone: "edit",
        bandPrefix: editRowWord(reviewingEdit),
        removeLabel: reviewingEdit.kind === "split" ? "Straight cut" : "Remove",
        describeEdge: describeEditEdge,
        busy: saving,
        onCommit: next => { void commitEdit(next); },
      };
    }
    if (activeMode === "call" && callBounds) {
      return {
        bounds: callBounds.bounds,
        stops: callBounds.stops,
        tone: "call",
        bandPrefix: "Cut",
        removeLabel: "Put back",
        describeEdge: describeCutEdge,
        busy: saving,
        onCommit: next => { void commitCall(next); },
      };
    }
    return undefined;
  }, [activeMode, appliedBounds, appliedLock, appliedCut, editBounds, callBounds, reviewingEdit, describeCutEdge, describeEditEdge, saving, commitApplied, commitEdit, commitCall]);
}

export type { CutChoice };
