import { useLayoutEffect, useMemo, useRef, type Dispatch, type RefObject, type SetStateAction } from "react";
import { CUT_LEAD_SECONDS, CUT_TAIL_SECONDS, intervalCandidates, makeTimeMap, sameContent, timelineDuration, type TimeRange } from "@scarlet/timeline";
import type { ThreadEdit } from "@scarlet/shared";
import { usePlaybackCache } from "../../components/player/usePlaybackCache";
import type { PreparedCut } from "../../components/review/usePrepareNextCut";
import { useReviewTimeline } from "../../components/review/useReviewTimeline";
import type { useThreadTimeline } from "../../components/review/useThreadTimeline";
import { clock as clockLabel } from "../../lib/format";
import { player, type Audition } from "../../lib/player";
import { appliedCutClock, appliedCutSource, cutChange } from "../../lib/appliedCutPlayback";
import { cutAudition } from "../../lib/cutAudition";
import { besides, removedSince } from "../../lib/removedSince";
import { rebaseCut } from "../../lib/cutViewBase";
import { cutOnWorkingCut } from "../../lib/passCalls";
import type { Thread } from "../../lib/threads";
import type { ShownCut } from "../../stores/shownCut";
import type { ProjectData } from "../../stores/project";
import { usePlayerStore } from "../../stores/player";
import { afterPlayerMount, firstKey, type Side } from "./types";

/** The side of an applied cut the editor chose, and where its listen starts (see `useAppliedCut`). */
export interface AppliedCutSide { key: string; side: Side; take: number; at?: number; picked?: boolean; visit?: { at: string; start: number; end: number }; paused?: boolean }

/** A cut of a call still waiting on the editor, where it sits on the video as it runs now (`at` keeps that join when mapped onto an earlier version). */
export interface StagedCall { removed: TimeRange; at?: number; open(): void }

/**
 * After played from the video as it runs now, round where the cut sits on it (`at`). A point the editor picked there
 * plays on from it. Back to After from another cut's footage picks up at that cut's join, a time on the version before
 * the cut, so it goes onto the video as it runs now first, and the listen reaches it so it still stops once after it.
 */
export function fallbackAudition(at: number, duration: number, shown: Pick<AppliedCutSide, "at" | "picked" | "visit"> | undefined,
  toAfter?: (time: number, side: "left" | "right") => number | null | undefined): Audition | undefined {
  if (duration <= 0) return undefined;
  const start = Math.max(0, at - CUT_LEAD_SECONDS);
  const end = Math.min(duration, Math.max(start, at + CUT_TAIL_SECONDS));
  const base: Audition = { start, end, skips: [], bufferBeforePlay: true };
  if (shown?.at === undefined || shown.visit) return base;
  if (shown.picked) return { ...base, from: Math.min(duration, Math.max(0, shown.at)), through: true };
  const mapped = toAfter?.(shown.at, "right") ?? toAfter?.(shown.at, "left");
  if (mapped === undefined || mapped === null) return base;
  const from = Math.min(duration, Math.max(0, mapped));
  return { ...base, start: Math.min(start, from), end: Math.max(end, Math.min(duration, from + CUT_TAIL_SECONDS)), from };
}

/** The version an applied cut's After plays, and the removals saved with it. */
interface AfterSource { version: string; removed?: TimeRange[] }

interface AppliedCutInputs {
  current: Pick<ProjectData, "id" | "project" | "renderSettingsRevision">;
  reviewingEdit: ThreadEdit | undefined;
  focusThread: Thread | undefined;
  threadTimeline: ReturnType<typeof useThreadTimeline>;
  threadEdits: readonly ThreadEdit[];
  head: ShownCut["head"];
  timeline: ShownCut["timeline"];
  fps: number;
  cutSide: AppliedCutSide | undefined;
  setCutSide: Dispatch<SetStateAction<AppliedCutSide | undefined>>;
  preparedCandidates: ReadonlyMap<string, PreparedCut>;
  afterOf: (made: AfterSource | undefined, before: string | undefined) => AfterSource | undefined;
  editPlaybackKey: (edit: ThreadEdit, after?: string, base?: string) => string;
  viewBaseOf: (edit: ThreadEdit, thread: Thread | undefined, edits: readonly ThreadEdit[]) => string | undefined;
  /** Set when Scarlet opens the edit by itself at launch: its listen then starts paused. */
  quietOpen: RefObject<boolean>;
  /** The waiting pass's calls the editor hasn't made, on the video as it runs now: After steps over them as staged. */
  stagedCalls: readonly StagedCall[];
  /**
   * Every request's edits on the video as it runs now, each with its request. A cut round the open one that another
   * request made is named by its edit and opens it, as one of the open request's own does.
   */
  everyEdit?: readonly ThreadEditOf[];
}

/** An edit with the request that made it. */
export interface ThreadEditOf { thread: Thread; edit: ThreadEdit }

/** A cut round the open one: where it is now, the footage it took out, and the edit that made it when one is known. */
export interface OtherCut { at: string; removed: TimeRange; label?: string; edit?: ThreadEdit; thread?: Thread }

/**
 * The applied cut open on the card, and how it plays: the version before it it opens on, the version its After
 * plays, the pass's other cuts around it, and the listen the editor started on it.
 */
export function useAppliedCut({ current, reviewingEdit, focusThread, threadTimeline, threadEdits, head, timeline, fps, cutSide, setCutSide,
  preparedCandidates, afterOf, editPlaybackKey, viewBaseOf, quietOpen, stagedCalls, everyEdit }: AppliedCutInputs) {
  // An applied cut is gone from the working cut, so it plays on the version before it, where the timeline shades
  // what came out. After steps over it, as the video plays now; Before plays through it. When an earlier batch made a
  // cut round it, that's the version before the earliest of them, so every cut round it shows (`cutViewBase`).
  const ownCut = reviewingEdit?.beforeCut;
  const cutBase = useMemo(() => reviewingEdit && viewBaseOf(reviewingEdit, focusThread, threadEdits),
    [reviewingEdit, focusThread, threadEdits, head]); // eslint-disable-line react-hooks/exhaustive-deps
  const madeBy = useMemo(() => {
    const change = reviewingEdit?.beforeCut && focusThread && cutChange(reviewingEdit, focusThread.changes);
    return change && appliedCutSource(change);
  }, [reviewingEdit, focusThread]);
  // After plays the version the cut made. Once later batches, revisions or other requests have changed the video
  // since, it plays the video as it runs now, which has this cut's join and theirs: the same version for the card,
  // for the file and window prepared ahead of it, and for the clock that maps it onto this timeline.
  const latestAfter = useMemo(() => afterOf(madeBy, ownCut?.version), [madeBy, ownCut?.version, head]); // eslint-disable-line react-hooks/exhaustive-deps
  // While the cut plays, After stays on the version it started on. A pass applying its next cuts moves the video on
  // every moment, and following it put up a new player each time, before the last had played a frame: nothing
  // played. Once the editor pauses, or the cut changes or another opens, it takes up the video as it runs now.
  // Only an applied cut's After holds while it plays, so the page isn't drawn again on every play and pause otherwise.
  const playingNow = usePlayerStore(s => !!reviewingEdit?.beforeCut && s.playing);
  const heldAfter = useRef<{ key?: string; source?: typeof latestAfter }>(undefined);
  const afterKey = reviewingEdit && editPlaybackKey(reviewingEdit, undefined, cutBase);
  // A cut the editor just rejected holds it too, for the moment it takes to leave the timeline: the video without it
  // lands meanwhile, and its card would start on a version it isn't in.
  const afterSource = (playingNow || threadTimeline.leaving) && latestAfter && heldAfter.current?.source && heldAfter.current.key === afterKey
    ? heldAfter.current.source : latestAfter;
  heldAfter.current = { key: afterKey, source: afterSource };
  const holdingAfter = afterSource !== latestAfter;
  const appliedAfterVersion = afterSource?.version;
  const preparedEdit = reviewingEdit ? preparedCandidates.get(editPlaybackKey(reviewingEdit, appliedAfterVersion, cutBase)) : undefined;
  // The cut's footage on that earlier version. Until both versions are in, nothing plays, so the card doesn't start on
  // its own version and change players; one that can't be placed there stays on its own.
  const savedBefore = useReviewTimeline(current.id, reviewingEdit?.savedCut?.version, timeline);
  const ownBefore = useReviewTimeline(current.id, cutBase && ownCut?.version, timeline);
  const baseBefore = useReviewTimeline(current.id, cutBase, preparedEdit?.before.timeline ?? timeline);
  const rebasedCut = useMemo(() => cutBase && ownCut && ownBefore.timeline && baseBefore.timeline
    ? rebaseCut(ownBefore.timeline, baseBefore.timeline, ownCut.removed, fps) : undefined,
  [cutBase, ownCut, ownBefore.timeline, baseBefore.timeline, fps]);
  const rebasing = !!cutBase && !!ownCut && !rebasedCut && !ownBefore.error && !baseBefore.error && !(ownBefore.timeline && baseBefore.timeline);
  const beforeCut = useMemo(() => ownCut && rebasedCut ? { version: cutBase!, removed: rebasedCut } : ownCut, [ownCut, rebasedCut, cutBase]);
  const cutBefore = useReviewTimeline(current.id, rebasing ? undefined : beforeCut?.version,
    rebasedCut ? baseBefore.timeline : preparedEdit?.before.timeline ?? timeline);
  const beforeTimeline = cutBefore.timeline ?? undefined;
  const beforeDuration = useMemo(() => beforeTimeline ? timelineDuration(beforeTimeline) : 0, [beforeTimeline]);
  // The side the editor chose and the listen they started belong to this opening of this edit, whichever version of
  // it is on the card: `openPick` is the same until the edit closes, another opens, or its row is pressed again.
  const openPick = reviewingEdit ? `${firstKey(reviewingEdit)}/${threadTimeline.request}` : undefined;
  const cutKey = reviewingEdit && beforeCut && beforeDuration > 0 ? firstKey(reviewingEdit) : undefined;
  const appliedCut = cutKey ? beforeCut!.removed : undefined;
  const shownSide = cutKey && cutSide?.key === cutKey ? cutSide : undefined;
  const appliedSide: Side = shownSide?.side ?? "after";
  const visiting = shownSide?.side === "before" ? shownSide.visit : undefined;
  const cutAfter = useReviewTimeline(current.id, appliedAfterVersion,
    appliedAfterVersion === timeline?.version ? timeline : preparedEdit?.after.timeline ?? timeline);
  const afterTimeline = cutAfter.timeline;
  const workingAfter = holdingAfter ? afterTimeline?.version === afterSource?.version ? afterTimeline : undefined
    : afterTimeline?.version === head ? afterTimeline : timeline?.version === head ? timeline : undefined;
  // The pass's other cuts, in this cut's clock. Each goes by its time in the video as it runs now, as its row in the
  // pass's list and its tag in the message box do: "Cut at 3:04".
  const sameVersion = useMemo(() => appliedCut ? threadEdits.flatMap((e): OtherCut[] => e !== reviewingEdit && e.beforeCut?.version === beforeCut!.version
    ? [{ at: clockLabel(e.at ?? e.range.start), label: e.label, removed: e.beforeCut.removed, edit: e, thread: focusThread }] : []) : [],
  [appliedCut, threadEdits, reviewingEdit, beforeCut, focusThread]);
  // A pass applies its cuts in batches, and this cut's version is the one before its own batch. What came out since,
  // in later batches, revisions or other requests, isn't in the video as it runs now either: it's shaded here the
  // same way, by its time now, and After steps over it.
  const since = useMemo(() => appliedCut && beforeTimeline && workingAfter && workingAfter.version !== beforeTimeline.version
    ? removedSince(beforeTimeline, workingAfter, fps) : undefined, [appliedCut, beforeTimeline, workingAfter, fps]);
  const otherEdits = useMemo((): OtherCut[] => {
    if (!since || !appliedCut) return sameVersion;
    const shown = new Set<ThreadEdit>([reviewingEdit!, ...sameVersion.flatMap(o => o.edit ? [o.edit] : [])]);
    // The open request's own cuts first; then any other request's, as the column lists them on the video now. On
    // Matt's video a cut asked for in its own request ("1:59 – 2:00 cut this") sat between the pass's cuts as a
    // nameless grey gap a press couldn't open, and no row said which edit made it (2026-12-01).
    // Look up nearby joins once per gap, retaining request order when two cuts match equally well.
    type Candidate = { thread?: Thread; edit: ThreadEdit };
    const time = ({ edit }: Candidate) => edit.at ?? edit.range.start;
    const index = (list: readonly Candidate[]) => intervalCandidates(list.filter(({ edit }) => !shown.has(edit) && edit.beforeCut), time, time);
    const own = index(threadEdits.map(edit => ({ thread: focusThread, edit })));
    const others = index((everyEdit ?? []).filter(o => o.thread.id !== focusThread?.id));
    const match = (at: number, removed: TimeRange) => {
      const len = removed.end - removed.start;
      const nearest = (find: typeof own) => find(at - 2 / fps, at + 2 / fps)
        .filter(candidate => Math.abs(time(candidate) - at) < 2 / fps)
        .sort((a, b) => {
          const da = Math.abs((a.edit.beforeCut!.removed.end - a.edit.beforeCut!.removed.start) - len);
          const db = Math.abs((b.edit.beforeCut!.removed.end - b.edit.beforeCut!.removed.start) - len);
          return da - db;
        })[0];
      return nearest(own) ?? nearest(others);
    };
    return [...sameVersion,
      ...besides(since, [
        { removed: appliedCut, at: reviewingEdit?.at },
        ...sameVersion.map(o => ({ removed: o.removed, at: o.edit?.at })),
      ], fps).map(({ removed, at }): OtherCut => {
        const made = match(at, removed);
        return { at: clockLabel(at), removed, label: made?.edit.label, edit: made?.edit, thread: made?.thread };
      })].sort((a, b) => a.removed.start - b.removed.start);
  }, [sameVersion, since, appliedCut, threadEdits, everyEdit, focusThread, reviewingEdit, fps]);
  const otherCuts = useMemo(() => otherEdits.map(o => o.removed), [otherEdits]);
  // The calls still waiting on the editor round this cut, in this cut's clock. Their footage is still in the video, so
  // they aren't in the join's clock; After steps over each the way Scarlet staged it, so what plays round this cut is
  // the video it will be, not retakes that only look missed (the editor asked for it, 2026-11-23). Before plays them.
  const stagedAround = useMemo(() => {
    if (!appliedCut || !beforeTimeline || !workingAfter || !stagedCalls.length) return [];
    const onto = workingAfter.version === beforeTimeline.version ? undefined
      : { map: makeTimeMap(workingAfter, beforeTimeline, fps), timeline: beforeTimeline };
    const taken = [appliedCut, ...otherCuts];
    return stagedCalls.flatMap(c => {
      const removed = cutOnWorkingCut(c.removed, onto, fps);
      return removed && !taken.some(r => r.start < removed.end && r.end > removed.start) ? [{ ...c, at: c.at ?? c.removed.start, removed }] : [];
    });
  }, [appliedCut, beforeTimeline, workingAfter, stagedCalls, otherCuts, fps]);
  const othersKey = useMemo(() => JSON.stringify(otherCuts), [otherCuts]);
  // Both sides use the same review window. After can travel farther on the source clock to play its kept tail. A
  // moment led by this cut plays on through the edits that run on from its join, so the moment is seen once, whole.
  const momentJoin = reviewingEdit?.at ?? reviewingEdit?.range.start;
  const momentTail = threadTimeline.selectedMoment && momentJoin !== undefined ? Math.max(0, threadTimeline.selectedMoment.end - momentJoin) : 0;
  const afterListen = useMemo(() => appliedCut && cutAudition(appliedCut, "after", beforeDuration,
    { others: otherCuts, beyond: true, ...momentTail > 0 && { tailFrom: appliedCut.end + momentTail } }),
    [cutKey, appliedCut?.start, appliedCut?.end, beforeDuration, othersKey, momentTail]); // eslint-disable-line react-hooks/exhaustive-deps
  const appliedListen = useMemo(() => {
    if (!appliedCut) return;
    if (appliedSide === "after" && shownSide?.at === undefined) return afterListen;
    const listen = cutAudition(appliedCut, appliedSide, beforeDuration, {
      others: otherCuts, whole: true, tailFrom: shownSide?.visit?.end ?? shownSide?.at, beyond: true,
    });
    // A point picked on the timeline plays on from there until the editor pauses it.
    return shownSide?.at === undefined ? listen : shownSide.picked ? { ...listen, from: shownSide.at, through: true } : { ...listen, from: shownSide.at };
  }, [afterListen, appliedSide, shownSide?.take]); // eslint-disable-line react-hooks/exhaustive-deps
  // After plays the version the cut made, where its join is inside the rendered media, through a clock that keeps
  // the timeline on the version before it. Seeking past the shaded passage while it played let the removed
  // footage's first sounds through before the jump landed.
  // When later batches or requests have changed the video since this cut's own save, After plays the video as it
  // runs now, which has this cut's join and theirs. Its clock compares the two versions, so footage put back
  // elsewhere lines up too.
  // The version the cut made and whether it has a saved file are asked for with the version before it, not after,
  // so After starts as soon as that one arrives.
  // Establish the join even while Before plays, so switching sides never changes the card's text.
  const joinedAfter = useMemo(() => {
    const listen = appliedSide === "after" ? appliedListen : afterListen;
    if (!listen || !appliedCut || !afterSource || !beforeTimeline || !afterTimeline) return;
    // The removals saved with the cut's change are in its own version's clock, not the earlier one it opens on.
    const clock = appliedCutClock(beforeTimeline, afterTimeline, rebasedCut ? undefined : afterSource.removed, fps, appliedCut, listen);
    return clock ? { version: afterSource.version, timeline: afterTimeline, clock } : undefined;
  }, [appliedListen, afterListen, appliedSide, appliedCut, afterSource, beforeTimeline, afterTimeline, fps, rebasedCut]);
  const appliedJoined = appliedSide === "after" ? joinedAfter : undefined;
  const showCutResult = useMemo(() => !afterSource || !!joinedAfter || !!(beforeTimeline && afterTimeline && sameContent(beforeTimeline, afterTimeline)),
    [afterSource, joinedAfter, beforeTimeline, afterTimeline]);
  const beforeFile = usePlaybackCache(current.project, { version: rebasing ? undefined : beforeCut?.version, settingsRevision: current.renderSettingsRevision });
  const beforeCacheUrl = beforeFile.cache?.url ?? (preparedEdit?.before.version === beforeCut?.version ? preparedEdit?.before.file : undefined);
  const appliedFile = usePlaybackCache(current.project, { version: appliedAfterVersion, settingsRevision: current.renderSettingsRevision });
  // Wait for the version the cut made, and to know whether it has a saved file, before starting After, so the listen
  // doesn't change players partway.
  const appliedCache = appliedFile.cache ?? (appliedJoined && preparedEdit?.after.version === appliedJoined.version
    ? { url: preparedEdit.after.file, state: preparedEdit.after.file ? "ready" : "uncached" } : undefined);
  // A file or window prepared ahead belongs to one version. It plays only under the clock made for that version.
  const preparedAfter = appliedJoined && preparedEdit?.after.version === appliedJoined.version ? preparedEdit.after : undefined;
  // A later edit can change the footage around this cut enough that the earlier pre-cut ruler cannot lock onto the
  // current video. Instead of showing a dead screen, play the current video directly around where this cut sits now
  // (with a quiet note and a one-click switch back to Before). Identical timelines still audition by stepping over
  // the cut's range on the shared footage.
  const afterFallback = appliedSide === "after" && !!appliedListen && !!beforeTimeline && !!afterTimeline && !showCutResult;
  const afterDuration = useMemo(() => afterTimeline ? timelineDuration(afterTimeline) : 0, [afterTimeline]);
  const fallbackAt = useMemo(() => {
    if (!afterFallback || !afterTimeline || !appliedCut) return undefined;
    if (afterSource?.version === head && reviewingEdit?.at !== undefined) {
      return Math.min(afterDuration, Math.max(0, reviewingEdit.at));
    }
    const map = beforeTimeline ? makeTimeMap(beforeTimeline, afterTimeline, fps) : undefined;
    const mapped = map?.(appliedCut.start, "left") ?? map?.(appliedCut.end, "right");
    const raw = mapped ?? reviewingEdit?.at ?? reviewingEdit?.range.start ?? 0;
    return Math.min(afterDuration, Math.max(0, raw));
  }, [afterFallback, afterTimeline, appliedCut, afterSource?.version, head, reviewingEdit?.at, reviewingEdit?.range.start, afterDuration, beforeTimeline, fps]);
  const fallbackListen = useMemo((): Audition | undefined => {
    if (!afterFallback || fallbackAt === undefined) return undefined;
    const toAfter = beforeTimeline && afterTimeline ? makeTimeMap(beforeTimeline, afterTimeline, fps) : undefined;
    return fallbackAudition(fallbackAt, afterDuration, shownSide, toAfter);
  }, [afterFallback, fallbackAt, afterDuration, shownSide?.at, shownSide?.picked, shownSide?.visit, beforeTimeline, afterTimeline, fps]); // eslint-disable-line react-hooks/exhaustive-deps
  // What plays: on After fallback, the current video directly around the join; otherwise the pre-cut listen with
  // any waiting calls stepped over on After (since their footage is still in the file After plays).
  const playedListen = useMemo(() => {
    if (afterFallback) return fallbackListen;
    if (!appliedListen || appliedSide !== "after" || !stagedAround.length) return appliedListen;
    const inside = (r: TimeRange) => r.end > appliedListen.start && r.start < appliedListen.end;
    const within = stagedAround.filter(c => inside(c.removed)).map(c => ({ ...c.removed, removed: true }));
    const outside = stagedAround.filter(c => !inside(c.removed)).map(c => c.removed);
    return { ...appliedListen, ...within.length && { skips: [...appliedListen.skips, ...within] },
      ...outside.length && { beyond: [...appliedListen.beyond ?? [], ...outside] } };
  }, [afterFallback, fallbackListen, appliedListen, appliedSide, stagedAround]);
  const joinPending = appliedSide === "after" && !!afterSource
    && (!afterTimeline || ((!!appliedJoined || afterSource.version !== head) && !appliedCache));
  const cutLoadError = cutBefore.error ? { message: "Couldn’t open Before.", reason: cutBefore.error, retry: cutBefore.retry }
    : appliedSide === "after" && cutAfter.error ? { message: "Couldn’t open After.", reason: cutAfter.error, retry: cutAfter.retry }
    : undefined;
  // As with a call, only the editor starts the listen. A new working cut landing under it leaves it where it is, and
  // so does a revision of the open cut: it is taken up as it was, paused if the editor paused it, also when its new
  // version takes a moment to arrive. `heardPick` is shared with the player's own passage, which plays an edit that
  // isn't a cut: an edit that changes from one to the other when its revision lands isn't started again either.
  const playedApplied = useRef<{ pick: string; chosen: string }>(undefined);
  const heardPick = useRef<string>(undefined);
  // The version the listen last played on. Taken up again on another one (the cut opens on an earlier or later version
  // once a pass saves its next batch, or an earlier batch's cut beside it comes or goes), the playhead goes to the same
  // footage there: its time on the version it was on is another moment on this one, and was often past the cut (#686).
  const playedOn = useRef<{ pick: string; timeline: NonNullable<typeof beforeTimeline> }>(undefined);
  useLayoutEffect(() => {
    if (playedApplied.current?.pick !== openPick) playedApplied.current = undefined;
    if (heardPick.current !== openPick) heardPick.current = undefined;
    if (!playedListen || !openPick || joinPending) return;
    return afterPlayerMount(() => {
      const chosen = `${appliedSide}/${shownSide?.take ?? 0}`;
      const again = quietOpen.current || (playedApplied.current ? playedApplied.current.chosen === chosen : !shownSide && heardPick.current === openPick);
      const paused = !again && (shownSide ? !!shownSide.paused : threadTimeline.paused);
      quietOpen.current = false;
      playedApplied.current = { pick: openPick, chosen };
      heardPick.current = openPick;
      const activeTimeline = afterFallback ? afterTimeline : beforeTimeline;
      const was = playedOn.current?.pick === openPick ? playedOn.current.timeline : undefined;
      if (again && was && activeTimeline && was.version !== activeTimeline.version) {
        const time = usePlayerStore.getState().time;
        const onto = makeTimeMap(was, activeTimeline, fps);
        const at = onto(time, "right") ?? onto(time, "left") ?? playedListen.from ?? playedListen.start;
        if (Math.abs(at - time) > 1e-6) player.seek(at, true);
      }
      playedOn.current = activeTimeline ? { pick: openPick, timeline: activeTimeline } : undefined;
      return again ? player.audition(playedListen, fps, true) : paused ? player.audition(playedListen, fps, false, true) : player.audition(playedListen, fps);
    });
  }, [playedListen, fps, joinPending, appliedJoined?.version, afterFallback, openPick, shownSide?.take]); // eslint-disable-line react-hooks/exhaustive-deps
  // Pressing the side on screen again plays it from the top. Back to After from another cut's footage picks up at
  // that cut's join, so it plays as the edit does.
  const chooseCutSide = (side: Side) => {
    if (!cutKey) return;
    player.pause();
    const at = side === "after" && visiting ? visiting.end : undefined;
    setCutSide(prev => ({ key: cutKey, side, take: (prev?.key === cutKey ? prev.take : 0) + 1, at }));
  };
  return {
    cutBase, madeBy, afterSource, appliedAfterVersion, preparedEdit, rebasedCut, beforeCut, cutBefore, beforeTimeline, originalTimeline: reviewingEdit?.savedCut ? savedBefore.timeline : ownBefore.timeline ?? beforeTimeline, beforeDuration, beforeCacheUrl,
    cutKey, appliedCut, shownSide, appliedSide, visiting, afterTimeline, workingAfter, afterFallback, showCutResult, fallbackAt, afterDuration,
    otherEdits, otherCuts, afterListen, appliedListen, appliedJoined,
    appliedCache, preparedAfter, joinPending, cutLoadError, heardPick, chooseCutSide, stagedAround, playedListen,
  };
}
