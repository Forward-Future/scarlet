import { useEffect, useLayoutEffect, useMemo, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from "react";
import { isPublishedCall, makeStagedCutMapper, type Change, type MediaAsset, type Project, type Timeline } from "@scarlet/timeline";
import { ScarletApiError, type FilesOnTheWay, type Task, type ThreadEdit } from "@scarlet/shared";
import { trackSave } from "../../lib/pendingSaves";
import { appLog } from "../../lib/appLog";
import { activeDevice, api, errorMessage, UNEXPLAINED } from "../../lib/client";
import { deviceName } from "../../lib/deviceScope";
import { buildWorkspaceSnapshot, captureFrameDataUrl, frameSourceAtPlayhead, loadRemoteSnapshot, MAX_THUMB_BYTES, saveRemoteSnapshot, type RememberedConversationRow } from "../../lib/remoteSnapshot";
import type { ConversationRow } from "./Conversations";
import type { RailStore } from "./railStore";
import { editKindWord } from "../../lib/editKind";
import { distinctClock, parseTimestamp } from "../../lib/format";
import { focusRingTakesEscape, ignorePageShortcut, isComposing, isEditableTarget, matchesClearRangeKey } from "../../lib/hotkeys";
import { pressesLetter } from "../../lib/keyLayout";
import { edgeNudgeFrames, matchesShortcut, useShortcutsStore } from "../../stores/shortcuts";
import { editKey } from "../../lib/keptEdits";
import { needNumbers } from "../../lib/needNumbers";
import { savedChoices, type Call, type CutChoice } from "../../lib/passCalls";
import type { Footage } from "../../lib/carriedCuts";
import { useReviewTimeline } from "../../components/review/useReviewTimeline";
import { readTimeline } from "../../lib/timelineCache";
import { isClippedInScrollAncestors } from "../../lib/uiHooks";
import { hasPendingUndo, lastStep, useUndoStore } from "../../lib/undo";
import { usePlayerStore } from "../../stores/player";
import { useProjectStore } from "../../stores/project";
import type { Thread } from "../../lib/threads";
import { marksTakeEscape } from "../../components/player/PictureMarks";
import { inFullScreen, KEPT_TIMELINES, LANDING_SETTLES, LANDING_SHOWS, type Panel } from "./types";

/**
 * The timelines a pass's cuts are carried across. Each working cut the window shows is kept as it goes by, so the
 * version before Scarlet's own edit between two parts is at hand the moment the next part arrives, and a card open on
 * a call stays open. Any other version wanted is asked for.
 */
export function useCarryingFootage(projectId: string, working: Timeline | null | undefined, wanted: readonly string[], fps: number): Footage {
  const kept = useRef<{ projectId: string; timelines: Map<string, Timeline>; asked: Set<string>; failed: Map<string, number> }>(undefined);
  if (kept.current?.projectId !== projectId) kept.current = { projectId, timelines: new Map(), asked: new Set(), failed: new Map() };
  const store = kept.current;
  const requested = useRef(wanted);
  requested.current = wanted;
  const [fetched, setFetched] = useState(0);
  const [retry, setRetry] = useState(0);
  const remember = (timeline: Timeline) => {
    const { timelines } = store;
    timelines.delete(timeline.version);
    timelines.set(timeline.version, timeline);
    for (const version of [...timelines.keys()]) {
      if (timelines.size <= KEPT_TIMELINES + requested.current.length) break;
      if (!requested.current.includes(version)) timelines.delete(version);
    }
  };
  if (working?.version && store.timelines.get(working.version) !== working) remember(working);
  const key = wanted.join("\n");
  useEffect(() => {
    const missing = wanted.filter(v => !store.timelines.has(v) && !store.asked.has(v));
    for (const version of missing) {
      store.asked.add(version);
      readTimeline(projectId, version).then(timeline => {
        if (kept.current !== store) return;
        store.asked.delete(version);
        store.failed.delete(version);
        remember(timeline);
        setFetched(n => n + 1);
      }, () => {
        store.asked.delete(version);
        // Asked again shortly, a few times: the engine may be restarting, and nothing else asks until the pass saves
        // another part, while a call open on that version waits for its footage.
        const tries = (store.failed.get(version) ?? 0) + 1;
        store.failed.set(version, tries);
        if (tries < 4) setTimeout(() => { if (kept.current === store) setRetry(n => n + 1); }, 1500 * tries);
      });
    }
  }, [projectId, key, retry]); // eslint-disable-line react-hooks/exhaustive-deps
  return useMemo(() => ({ at: version => store.timelines.get(version), fps }), [store, working, fetched, fps]); // eslint-disable-line react-hooks/exhaustive-deps
}

/**
 * An edit applied while the editor watches arrives on the timeline with a moment. One applied before the project opened
 * arrives quietly: a change counts as just applied when it was seen waiting first, or turned up applied once the
 * project's own changes were in. Each version of the video starts its own record, or opening another one would mark
 * every edit it already had.
 */
export function useLandingTracker(changes: readonly Change[], reviewStatus: "loading" | "error" | undefined, version: string) {
  const landing = useRef<{ version: string; opened: number; states: Map<string, string>; at: Map<string, number> }>(undefined);
  if (landing.current?.version !== version) landing.current = undefined;
  if (!reviewStatus) landing.current ??= { version, opened: Date.now(), states: new Map(changes.map(c => [c.id, c.state])), at: new Map() };
  if (landing.current) for (const change of changes) {
    const was = landing.current.states.get(change.id);
    if (change.state === "approved" && was !== "approved" && (was !== undefined || Date.now() - landing.current.opened > LANDING_SETTLES)
      && !landing.current.at.has(change.id)) landing.current.at.set(change.id, Date.now());
    landing.current.states.set(change.id, change.state);
  }
  const justLanded = (changeId: string) => Date.now() - (landing.current?.at.get(changeId) ?? -Infinity) < LANDING_SHOWS;
  const landedAt = (changeId: string) => landing.current?.at.get(changeId);
  // Once its moment is over the marker is drawn as any other, so a zoom that draws it again doesn't play the moment twice.
  const landingEnds = Math.max(0, ...landing.current?.at.values() ?? []) + LANDING_SHOWS;
  const [, endLanding] = useState(0);
  useEffect(() => {
    const left = landingEnds - Date.now();
    if (left <= 0) return;
    const timer = window.setTimeout(() => endLanding(n => n + 1), left + 50);
    return () => window.clearTimeout(timer);
  }, [landingEnds]);
  return { justLanded, landedAt, hasLanding: landingEnds > Date.now() };
}

/** Keep the suggestion's highlighted places, seek and video on the same revision on both sides. */
export function useSuggestionPreview(projectId: string, change: Change | undefined, side: "before" | "after",
  place: number, head: string | null, working: Timeline | null, fps: number) {
  const proposedVersion = change && change.toVersion !== head && change.state !== "failed" ? change.toVersion : undefined;
  const baseVersion = change && change.fromVersion !== head ? change.fromVersion : undefined;
  const proposed = useReviewTimeline(projectId, side === "after" ? proposedVersion : undefined, working);
  const base = useReviewTimeline(projectId, baseVersion, working);
  const before = useMemo(() => change?.ranges.map((range, i) => change.renders[i]?.beforeRange ?? range) ?? [], [change]);
  const mapped = useMemo(() => {
    if (side !== "before" || !base.timeline || !working || working.version !== head) return;
    const locate = makeStagedCutMapper(base.timeline, working, fps);
    return before.map(range => {
      const found = locate(range);
      return found.kind === "exact" || found.kind === "shortened" ? found.range : undefined;
    });
  }, [side, base.timeline, working, head, fps, before]);
  const shownPlace = place < before.length ? place : 0;
  // Wait until the base version resolves before falling back to the saved Before, so the player
  // and label do not flash "As reviewed" while a moved passage is still being located on the cut.
  const resolvingBefore = side === "before" && !!baseVersion && !base.error
    && (!base.timeline || (!!head && (!working || working.version !== head)));
  // If that passage is gone or ambiguous, only the saved Before can play it faithfully.
  const savedBefore = side === "before" && !!baseVersion && !resolvingBefore && !mapped?.[shownPlace];
  const version = side === "after" ? proposedVersion : savedBefore ? baseVersion : undefined;
  const saved = savedBefore ? base : proposed;
  const places = side === "after" ? change?.ranges ?? [] : resolvingBefore ? [] : savedBefore ? before : mapped ?? before;
  return { places, shownPlace, savedBefore, draftVersion: version, draft: version ? saved.timeline : undefined,
    draftFailed: !!version && !!saved.error, retryDraft: saved.retry };
}

/**
 * A call's Keep or Reject edit that wasn't saved: why, when the engine said, and what to do about it. The call is back
 * with the editor, undecided, so making the decision again is what saves it. A pass that has moved on since (the
 * engine's conflict) says only that: pressing again wouldn't save it.
 */
export function callNotSaved(error: unknown) {
  const reason = errorMessage(error).trim();
  const why = !reason || reason === UNEXPLAINED ? "." : `: ${/[.!?]$/.test(reason) ? reason : `${reason}.`}`;
  const movedOn = error instanceof ScarletApiError && error.status === 409;
  return `Couldn’t save this call${why}${movedOn ? "" : " Press Keep or Reject edit again."}`;
}

/**
 * Optimistic cut-choice persistence for dialogue passes, keeping each save ordered and surfacing failures only while
 * their calls remain unsaved.
 */
export function usePassChoices(setDecideError: Dispatch<SetStateAction<string>>) {
  const [unsaved, setUnsaved] = useState<Record<string, { calls: Record<number, CutChoice>; applyWhenDone?: boolean }>>({});
  const choicesOf = (change: Change) => unsaved[change.id]?.calls ?? savedChoices(change);
  const applyWhenDone = (change: Change) => unsaved[change.id]?.applyWhenDone ?? !!change.applyWhenDone;
  const saves = useRef<{ last: Record<string, object>; failed?: string; unsent: Record<string, Set<number>>; sent: number; landed: Record<string, number> }>(
    { last: {}, unsent: {}, sent: 0, landed: {} });

  async function saveChoices(change: Change, calls: Record<number, CutChoice>, passRunning: boolean, apply = passRunning && applyWhenDone(change), source: "decision" | "undo" = "decision") {
    const sent = { calls, applyWhenDone: apply };
    const order = ++saves.current.sent;
    saves.current.last[change.id] = sent;
    setUnsaved(all => ({ ...all, [change.id]: sent }));
    try {
      const { change: saved } = await trackSave(api.saveCutChoices(change.id, { fromVersion: change.fromVersion, toVersion: change.toVersion, applyWhenDone: apply,
        choices: Object.entries(calls).map(([index, choice]) => ({ index: Number(index), choice })) }));
      const unsent = saves.current.unsent[change.id];
      for (const index of Object.keys(calls)) unsent?.delete(Number(index));
      saves.current.landed[change.id] = Math.max(saves.current.landed[change.id] ?? 0, order);
      if (saves.current.last[change.id] !== sent) return;
      // A part may have landed before the click reached the engine. Its response carries the choices at their live
      // indices. A project event can beat that response, including one that supersedes this proposal again.
      const held = useProjectStore.getState().current?.changes.find(c => c.id === saved.id);
      const alreadyMoved = held && saved.state === "ready" && ["approved", "rejected", "revising", "failed"].includes(held.state);
      // An assessment can publish another call at the same updatedAt as the save. Published calls persist: a call
      // in the live proposal that the response hasn't seen distinguishes the later event even on that clock.
      const inResponse = new Set(saved.cutAssessments?.filter(isPublishedCall).map(a => a.index));
      const newerCall = held?.cutAssessments?.some(a => isPublishedCall(a) && !inResponse.has(a.index));
      const live = held && (parseTimestamp(held.updatedAt) > parseTimestamp(saved.updatedAt) ||
        ((alreadyMoved || newerCall) && parseTimestamp(held.updatedAt) === parseTimestamp(saved.updatedAt))) ? held : saved;
      if (live !== held)
        useProjectStore.getState().applyEvent({ type: "change.updated", projectId: saved.projectId, change: saved });
      // The latest save carries every call made so far. Landed, an earlier save's failure lost nothing, unless a call it
      // carried is still undecided: then its line stays, so the decision doesn't vanish without a word.
      if (!unsent?.size) setDecideError(shown => shown === saves.current.failed ? "" : shown);
      return live;
    } catch (e) {
      // A later save that has landed carried every call this one did: nothing was lost, and nothing is said.
      if ((saves.current.landed[change.id] ?? 0) > order) return;
      // Undo holds the step until this write lands, and handles retry and error feedback itself.
      if (source === "undo") throw e;
      saves.current.unsent[change.id] = new Set(Object.keys(calls).map(Number));
      saves.current.failed = callNotSaved(e);
      setDecideError(saves.current.failed);
    } finally {
      // Drop only this optimistic copy. A save sent since carries its own calls and may still land.
      setUnsaved(all => {
        if (all[change.id] !== sent) return all;
        const { [change.id]: _sent, ...rest } = all;
        return rest;
      });
    }
  }

  return { unsaved, choicesOf, applyWhenDone, saveChoices };
}

/**
 * Stable numbering for a waiting dialogue pass's calls and its flagged edits, so nothing shown to the editor is
 * renumbered while the pass is still at work.
 */
export function usePassCallNumbers(
  projectId: string,
  pass: Change | undefined,
  passThread: Thread | undefined,
  passRoot: Task | undefined,
  allCalls: readonly Call[],
  passEdits: readonly Omit<ThreadEdit, "at">[],
  rejectedPassEdits: readonly Omit<ThreadEdit, "at">[] = [],
) {
  return useMemo(() => {
    const callNo = new Map<number, number>(), passEditNo = new Map<string, { n: number; name: string }>();
    if (!pass || !passThread) return { callNo, passEditNo };
    // A legacy pass receives publication numbers on the first new ask. Match the row it already showed by
    // the slot in that same proposal; the same index in a later proposal can belong to different footage.
    const callKeys = allCalls.map(a => {
      const slot = `slot/${pass.id}/${a.index}`;
      return a.askOrder === undefined ? { key: `cut/${a.index}`, rememberAs: slot } : { key: `ask/${a.askOrder}`, previous: slot };
    });
    const at = (e: { range: { start: number } }) => (e as { at?: number }).at ?? e.range.start;
    const edits = [
      ...passEdits.filter(e => !!e.check),
      ...rejectedPassEdits.filter(e => !!e.wasCheck),
    ].sort((a, b) => at(a) - at(b));
    const editKeyOf = (e: (typeof edits)[number]) => `edit/${editKey(e.previous[0] ?? e)}`;
    const numbers = needNumbers(projectId, passThread.id, passRoot?.resumeRootId ?? passRoot?.id ?? pass.id, [...callKeys, ...edits.map(editKeyOf)]);
    allCalls.forEach((call, i) => callNo.set(call.index, numbers.get(callKeys[i]!.key)!));
    const times = [...allCalls.map(a => a.start), ...edits.map(at)];
    for (const e of edits) {
      const n = numbers.get(editKeyOf(e))!;
      // It goes by its time, as its row does: "Cut at 0:11", or "Edit at 0:11" for one that took no footage out.
      const name = `${e.beforeCut || editKindWord(e) === "Cut" ? "Cut" : "Edit"} at ${distinctClock(at(e), times)}`;
      for (const ref of [e, ...e.previous]) passEditNo.set(editKey(ref), { n, name });
    }
    return { callNo, passEditNo };
  }, [pass, passThread?.id, passRoot?.id, allCalls, passEdits, rejectedPassEdits, projectId]); // eslint-disable-line react-hooks/exhaustive-deps
}

/** Responds to `scarlet:bookmark-project` when leaving for Settings or restarting for an update. */
export function useProjectBookmark(placeOnCut: () => number | undefined, openNow: () => string | undefined, panel: Panel, transcript: boolean, sourceId?: string) {
  const placeRef = useRef(placeOnCut);
  placeRef.current = placeOnCut;
  const openRef = useRef(openNow);
  openRef.current = openNow;
  const view = useRef({ panel, transcript, sourceId });
  view.current = { panel, transcript, sourceId };
  useEffect(() => {
    const bookmark = (event: Event) => {
      const at = placeRef.current();
      if (at === undefined) return;
      const place = (event as CustomEvent<URL>).detail.searchParams;
      place.set("t", String(at));
      const { rate } = usePlayerStore.getState();
      if (rate !== 1) place.set("speed", String(rate));
      // What is open goes with the place: the drawer, and the call, cut or edit on its card.
      const open = openRef.current();
      if (open) place.set("open", open);
      if (view.current.panel === "media") place.set("panel", "media");
      if (view.current.transcript) place.set("transcript", "1");
      if (view.current.sourceId) {
        place.set("resumeSource", view.current.sourceId);
        place.set("sourceTime", String(usePlayerStore.getState().time));
      }
    };
    window.addEventListener("scarlet:bookmark-project", bookmark);
    return () => window.removeEventListener("scarlet:bookmark-project", bookmark);
  }, []);
}

/** Handles workspace-level ⌘Z / Ctrl+Z for undoing Keeps and revisions when no text box or dialog owns it. */
export function useUndoShortcut(workspaceActive: boolean, projectId: string, undoRef: RefObject<{ undo(): Promise<void> }>) {
  useEffect(() => {
    if (!workspaceActive) return;
    // A message box the editor has just emptied still has those words to bring back, so its own ⌘Z goes first. A box a
    // send emptied, one built again for another aim, or one its own ⌘Z ran back to empty has none.
    const emptiedByHand = new WeakSet<EventTarget>();
    const onInput = (e: Event) => {
      const field = e.target;
      if (!(field instanceof HTMLTextAreaElement) || !field.closest(".composer-box")) return;
      if (!field.value && (e as InputEvent).inputType !== "historyUndo") emptiedByHand.add(field);
      else emptiedByHand.delete(field);
    };
    const onKey = (e: KeyboardEvent) => {
      if (!pressesLetter(e, "Z") || !(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey || e.defaultPrevented) return;
      // Full screen hides the edits column and timeline, so ⌘Z does not take a step back unseen.
      if (inFullScreen()) return;
      // Words being written keep their own ⌘Z. The message box, once empty, leaves it here when it had no tag to put back.
      const box = e.target instanceof HTMLTextAreaElement && e.target.closest(".composer-box") && !e.target.value && !emptiedByHand.has(e.target);
      if (isEditableTarget(e.target) && !box) return;
      if (document.querySelector('dialog[open], [role="dialog"], [role="menu"]')) return;
      // A Reject pressed a moment ago whose step isn't recorded yet is taken back once it is in.
      if (!lastStep(useUndoStore.getState().steps, projectId) && !hasPendingUndo(projectId)) {
        // The key is left to the page, and nothing is taken back: said so the log shows the press did nothing.
        appLog("action", "undo-skipped", { project: projectId, reason: "empty" });
        return;
      }
      e.preventDefault();
      if (!e.repeat) void undoRef.current.undo();
    };
    window.addEventListener("input", onInput, true);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("input", onInput, true);
      window.removeEventListener("keydown", onKey);
    };
  }, [workspaceActive, projectId, undoRef]);
}

/** Window capture runs before a focused timeline handle can consume its arrows. */
function handleOwnsArrow(e: KeyboardEvent) {
  return (e.key === "ArrowLeft" || e.key === "ArrowRight") && e.target instanceof Element
    && e.target.closest("[data-cut-handle], [data-range-handle]")
    && edgeNudgeFrames(e, useShortcutsStore.getState().bindings.nudgeEdge) !== 0;
}

/** Previous/next edit step when the key is allowed on an open card, including modified bindings like ⌥↓ or ⌘↓. */
function cardEditStep(e: KeyboardEvent): -1 | 0 | 1 {
  const step = matchesShortcut(e, "nextEdit") ? 1 : matchesShortcut(e, "prevEdit") ? -1 : 0;
  // Full screen hides the card and timeline, so stepping between edits does not move them unseen.
  if (!step || inFullScreen() || handleOwnsArrow(e)) return 0;
  if (!ignorePageShortcut(e)) return step;
  if (e.defaultPrevented || isEditableTarget(e.target) || !(e.metaKey || e.ctrlKey || e.altKey)) return 0;
  if (document.querySelector('dialog[open], [role="dialog"], [role="menu"], [data-shortcut-overlay]')) return 0;
  return step;
}

/** Capture-phase ↑/↓/Esc shortcuts while an applied edit card is open. */
export function useEditCardShortcuts(active: boolean, stepEdit: (delta: number) => void, closeEdit: () => void) {
  const editKeys = useRef({ stepEdit, closeEdit });
  editKeys.current = { stepEdit, closeEdit };
  useEffect(() => {
    if (!active) return;
    // Capture phase, so previous/next edit keys (↑ and ↓ by default) step between edits before anything else takes them. ← and → pass through to the player.
    const onKey = (e: KeyboardEvent) => {
      if (isComposing(e)) return;
      const step = cardEditStep(e);
      if (step) {
        e.preventDefault();
        if (!e.repeat) editKeys.current.stepEdit(step);
      } else if (e.key === "Escape" && !ignorePageShortcut(e)) {
        // Full screen takes the first Esc: it leaves full screen, and the edit stays open. So does the marking of a
        // frame, which ends on it.
        if (inFullScreen() || marksTakeEscape(e)) return;
        e.preventDefault();
        editKeys.current.closeEdit();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [active]);
}

/** Capture-phase ↑/↓/Esc shortcuts while a dialogue pass or suggestion card is open. */
export function useCallCardShortcuts(reviewKeysOn: boolean, hasPass: boolean, state: {
  stepCut(delta: number): void; stopListening(): void; closeReview(): void;
  listening: boolean; suggestion: boolean; applying: boolean; calls: boolean;
}) {
  const reviewKeys = useRef(state);
  reviewKeys.current = state;
  useEffect(() => {
    if (!reviewKeysOn) return;
    const onKey = (e: KeyboardEvent) => {
      if (isComposing(e)) return;
      const keys = reviewKeys.current;
      const step = cardEditStep(e);
      // With no call to step to, the arrows stay the player's: a pass still running, or one with nothing to ask. They
      // stay the player's while a suggestion is on its card too: no key acts on a call that isn't on screen.
      if (hasPass && !keys.suggestion && step && keys.calls) {
        e.preventDefault();
        if (!e.repeat) keys.stepCut(step);
      } else if (e.key === "Escape" && !ignorePageShortcut(e) && (keys.listening || keys.suggestion) && !inFullScreen() && !marksTakeEscape(e)) {
        e.preventDefault();
        // Esc is the card's Close: neither closes a suggestion while it is being applied.
        if (keys.listening) keys.stopListening(); else if (!keys.applying) keys.closeReview();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [reviewKeysOn, hasPass]);
}

/** Esc closes what is behind every card: the Transcript column, then the picked request. An edit, call or suggestion card takes Esc first. */
export function useEscapeCloses(enabled: boolean, onClose: () => void) {
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    if (!enabled) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || ignorePageShortcut(e) || inFullScreen()) return;
      e.preventDefault();
      closeRef.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [enabled]);
}

/** Clears a timeline marked range on Esc, Delete/Backspace, or Option/Alt+X (ahead of anything else Esc would close),
 *  or on a short click outside the composer and the stage (the player, its card and the timeline), so the editor can
 *  play the range, pause and adjust it without losing it. */
export function useOutsideClearMarkedRange(hasMarkedRange: boolean, onClear: () => void) {
  const clearRef = useRef(onClear);
  clearRef.current = onClear;
  useEffect(() => {
    if (!hasMarkedRange) return;
    let down: { x: number; y: number; id: number; away: boolean } | undefined;
    const away = (target: EventTarget | null) => target instanceof Element && !target.closest(".composer-dock, .composer-target-options, .simple-stage, .project-tab-tools, .timeline-range-loupe, .timeline-range-menu");
    const press = (e: PointerEvent) => { down = e.isPrimary && e.button === 0 ? { x: e.clientX, y: e.clientY, id: e.pointerId, away: away(e.target) } : undefined; };
    const release = (e: PointerEvent) => {
      const was = down;
      down = undefined;
      if (was?.away && was.id === e.pointerId && Math.hypot(e.clientX - was.x, e.clientY - was.y) <= 4) {
        appLog("timeline", "range-cleared", { via: "click-away" });
        clearRef.current();
      }
    };
    const key = (e: KeyboardEvent) => {
      if (e.defaultPrevented || isEditableTarget(e.target) || isComposing(e)) return;
      // An open dialog, menu, popover, full screen, or frame marking takes its own keys first.
      if (document.querySelector('dialog[open], [role="dialog"], [role="menu"], [data-escape-owner], [data-shortcut-overlay]')) return;
      // A ringed row of the edits column takes Esc first: it only loses its ring, and the stretch stays marked.
      if (focusRingTakesEscape(e)) return;
      const plain = !e.metaKey && !e.ctrlKey && !e.altKey;
      const escape = plain && e.key === "Escape";
      const erase = plain && !e.shiftKey && (e.key === "Delete" || e.key === "Backspace");
      const clearInOut = matchesClearRangeKey(e) && !handleOwnsArrow(e);
      if (!escape && !erase && !clearInOut) return;
      if (inFullScreen() || marksTakeEscape(e)) return;
      e.preventDefault();
      appLog("timeline", "range-cleared", { via: "key", key: clearInOut ? "alt+x" : e.key });
      clearRef.current();
    };
    document.addEventListener("pointerdown", press, true);
    document.addEventListener("pointerup", release, true);
    window.addEventListener("keydown", key, true);
    return () => {
      document.removeEventListener("pointerdown", press, true);
      document.removeEventListener("pointerup", release, true);
      window.removeEventListener("keydown", key, true);
    };
  }, [hasMarkedRange]);
}

const SELECTED_REVISION_ROW = '.simple-pass-list [aria-current="true"], .simple-edits [aria-current="true"], button.req-summary[aria-current="true"]';

/** Keeps the chat scrolled to the newest message while `follow` is true, unless a revision row in the chat is selected. */
export function useChatAutoFollow(
  chat: RefObject<HTMLDivElement | null>,
  follow: RefObject<boolean>,
  threadCount: number,
  lastActivity: string | undefined,
  taskCount: number,
) {
  const prevCounts = useRef({ threadCount, taskCount });
  useLayoutEffect(() => {
    const grew = threadCount > prevCounts.current.threadCount || taskCount > prevCounts.current.taskCount;
    prevCounts.current = { threadCount, taskCount };
    const pane = chat.current;
    if (!pane || !follow.current) return;
    // Keeping or deciding an edit bumps `updatedAt` via the engine; never yank the chat away from the selected row
    // unless a brand-new message or task arrived.
    if (!grew && pane.querySelector(SELECTED_REVISION_ROW)) return;
    pane.scrollTop = pane.scrollHeight;
  }, [chat, follow, threadCount, lastActivity, taskCount]);
  // The message box grows and shrinks with what it holds, resizing the chat above them,
  // and turns inside the chat grow as replies and edit summaries land. While a revision row in the chat is selected,
  // keep that row in view; otherwise keep the latest message pinned to the bottom.
  useEffect(() => {
    const pane = chat.current;
    if (!pane) return;
    let lastClient = pane.clientHeight;
    let lastScroll = pane.scrollHeight;
    const sync = () => {
      const selected = pane.querySelector(SELECTED_REVISION_ROW);
      if (selected) {
        if (isClippedInScrollAncestors(selected)) selected.scrollIntoView?.({ block: "nearest" });
      } else if (follow.current) {
        pane.scrollTop = pane.scrollHeight;
      }
      lastClient = pane.clientHeight;
      lastScroll = pane.scrollHeight;
    };
    // A layout shrink or content growing can fire a scroll event before ResizeObserver
    // runs; restore follow if the viewport or content size changed rather than the user scrolling up.
    const onScroll = () => {
      const resized = pane.clientHeight !== lastClient || pane.scrollHeight !== lastScroll;
      lastClient = pane.clientHeight;
      lastScroll = pane.scrollHeight;
      if (resized && follow.current) {
        pane.scrollTop = pane.scrollHeight;
        return;
      }
      follow.current = pane.scrollHeight - pane.clientHeight - pane.scrollTop < 48;
    };
    pane.addEventListener("scroll", onScroll, { passive: true });
    const resizeObserver = typeof ResizeObserver !== "undefined" ? new ResizeObserver(sync) : undefined;
    resizeObserver?.observe(pane);
    const mutationObserver = typeof MutationObserver !== "undefined" ? new MutationObserver(sync) : undefined;
    mutationObserver?.observe(pane, { childList: true, subtree: true, characterData: true });
    sync();
    return () => {
      pane.removeEventListener("scroll", onScroll);
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
    };
  }, [chat, follow]);
}

const SNAPSHOT_ATTENTION = new Set(["Needs your answer", "Interrupted", "Couldn’t finish"]);
const SNAPSHOT_MAX_ROW_THUMBS = 8;

/**
 * Keep a compact, offline-ready snapshot of the workspace whenever a project hosted on another computer is open.
 * Next time Scarlet opens on this remote project while reconnecting, it renders this remembered state greyed out
 * behind the Reconnecting panel instead of looking frozen on a generic splash screen.
 */
export function useRemoteWorkspaceSnapshot(args: {
  project: Project;
  timeline: Timeline | null;
  media: readonly MediaAsset[];
  rail: RailStore;
  conversationRows?: readonly ConversationRow[];
  rowThumbnail?: (time: number) => string | undefined;
  marks: ReadonlyArray<{ time: number; need?: boolean }>;
  reviewStatus?: "loading" | "error";
}) {
  const { project, timeline, media, rail, conversationRows, rowThumbnail, marks, reviewStatus } = args;
  const deviceId = activeDevice;
  const latest = useRef(args);
  latest.current = args;
  const posterRef = useRef<{ projectKey: string; frameKey?: string; dataUrl?: string }>({ projectKey: "" });
  const thumbsRef = useRef<{ projectKey: string; byKey: Map<string, string>; byUrl: Map<string, string> }>({
    projectKey: "",
    byKey: new Map(),
    byUrl: new Map(),
  });
  const projectKey = `${deviceId}:${project.id}`;
  if (deviceId && posterRef.current.projectKey !== projectKey) {
    const existing = loadRemoteSnapshot(deviceId, project.id);
    posterRef.current = {
      projectKey,
      dataUrl: existing?.posterDataUrl,
    };
    const seeded = new Map<string, string>();
    for (const row of existing?.needsRows ?? []) {
      if (row.thumbDataUrl) seeded.set(row.key, row.thumbDataUrl);
    }
    thumbsRef.current = { projectKey, byKey: seeded, byUrl: new Map() };
  }

  const flush = useRef<() => void>(() => {});
  flush.current = () => {
    if (!deviceId) return;
    const cur = latest.current;
    // Wait until edit history has finished loading so we never overwrite remembered edits with empty arrays.
    if (cur.reviewStatus) return;
    const view = cur.rail.view();
    const sections = view.display.sections;
    const allConversations = cur.conversationRows ?? [];
    const reviewConversations = allConversations.filter(
      r => r.section === "you" && (r.answer || !sections.you.some(edit => edit.threadId === r.thread.id && edit.asks)),
    );
    const workingConversations = allConversations.filter(r => r.section === "working").length;
    const doneConversations = allConversations.filter(r => r.section === "done").length;
    const rememberedConversations: RememberedConversationRow[] = reviewConversations.map(r => ({
      id: r.thread.id,
      title: r.thread.title,
      ...(r.status ? { status: r.status } : {}),
      ...(r.answerTime ? { answerTime: r.answerTime } : {}),
      ...(r.thread.question ? { question: true } : {}),
      ...(r.status && SNAPSHOT_ATTENTION.has(r.status) ? { needs: true } : {}),
    }));
    saveRemoteSnapshot(buildWorkspaceSnapshot({
      deviceId,
      deviceName: deviceName(deviceId),
      project: cur.project,
      timeline: cur.timeline,
      media: cur.media,
      rail: {
        need: view.need + reviewConversations.length,
        working: view.display.working + workingConversations,
        done: view.display.done + doneConversations + sections.low.length,
        youRows: sections.you,
        conversationRows: rememberedConversations,
        rowThumbs: thumbsRef.current.byKey,
        marks: cur.marks,
      },
      playhead: usePlayerStore.getState().time,
      posterDataUrl: posterRef.current.dataUrl,
    }));
  };

  // Save whenever project, timeline, conversations, or rail rows settle, and immediately when hiding/unmounting.
  useEffect(() => {
    if (!deviceId || reviewStatus) return;
    let timer: number | undefined;
    const schedule = () => {
      if (timer !== undefined) window.clearTimeout(timer);
      timer = window.setTimeout(() => { timer = undefined; flush.current(); }, 350);
    };
    schedule();
    const unsubRail = rail.subscribe(schedule);
    const onHide = () => { if (document.visibilityState === "hidden") flush.current(); };
    const onPageHide = () => flush.current();
    document.addEventListener("visibilitychange", onHide);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      if (timer !== undefined) window.clearTimeout(timer);
      unsubRail();
      document.removeEventListener("visibilitychange", onHide);
      window.removeEventListener("pagehide", onPageHide);
      flush.current();
    };
  }, [deviceId, project, timeline, media, conversationRows, marks, rail, reviewStatus]);

  // Capture a compact JPEG of the current video frame once per clip/timestamp so the greyed-out player shows real footage.
  const source = deviceId && !reviewStatus ? frameSourceAtPlayhead(timeline, media, usePlayerStore.getState().time) : null;
  const frameKey = source ? `${source.mediaId}:${source.time}` : "";
  useEffect(() => {
    if (!deviceId || !source || !frameKey || posterRef.current.frameKey === frameKey) return;
    const controller = new AbortController();
    const url = api.frameUrl(source.mediaId, source.time, 480);
    void captureFrameDataUrl(url, controller.signal).then(dataUrl => {
      if (controller.signal.aborted || !dataUrl) return;
      posterRef.current = { projectKey, frameKey, dataUrl };
      flush.current();
    });
    return () => controller.abort();
  }, [deviceId, projectKey, frameKey]); // eslint-disable-line react-hooks/exhaustive-deps

  // Capture small inline thumbnails for the visible Needs review rows so the reconnecting list mirrors the real rail.
  const rowThumbTargets = deviceId && !reviewStatus && rowThumbnail
    ? rail.view().display.sections.you
        .slice(0, SNAPSHOT_MAX_ROW_THUMBS)
        .flatMap(row => {
          if (row.placeLabel) return [];
          const url = rowThumbnail(row.displayAt);
          return url ? [{ key: row.key, url }] : [];
        })
    : [];
  const rowThumbSig = rowThumbTargets.map(t => `${t.key}=${t.url}`).join("\n");
  useEffect(() => {
    if (!deviceId || !rowThumbTargets.length) return;
    const cache = thumbsRef.current;
    const missing = rowThumbTargets.filter(t => {
      const hit = cache.byUrl.get(t.url);
      if (hit) { cache.byKey.set(t.key, hit); return false; }
      return !cache.byKey.has(t.key);
    });
    if (!missing.length) return;
    const controller = new AbortController();
    void Promise.all(missing.map(async target => {
      const dataUrl = await captureFrameDataUrl(target.url, controller.signal, MAX_THUMB_BYTES);
      if (!controller.signal.aborted && dataUrl) {
        cache.byUrl.set(target.url, dataUrl);
        cache.byKey.set(target.key, dataUrl);
        return true;
      }
      return false;
    })).then(results => {
      if (!controller.signal.aborted && results.some(Boolean)) flush.current();
    });
    return () => controller.abort();
  }, [deviceId, projectKey, rowThumbSig]); // eslint-disable-line react-hooks/exhaustive-deps
}

const NO_FILES: FilesOnTheWay[] = [];
/** Files still on their way into the project from another computer, looked at while a request could be waiting for them (`on`). */
export function useFilesOnTheWay(projectId: string, on: boolean): FilesOnTheWay[] {
  const [files, setFiles] = useState(NO_FILES);
  useEffect(() => {
    if (!on) return;
    let live = true, timer = 0;
    const read = async () => {
      // A computer with an older Scarlet doesn't know of any, and one out of reach keeps what it last said.
      const next = await api.filesOnTheWay(projectId).then(r => r.files, e => e instanceof ScarletApiError && e.status === 404 ? NO_FILES : undefined);
      if (!live) return;
      if (next) setFiles(was => next.length || was.length ? next : was);
      timer = window.setTimeout(read, 2000);
    };
    void read();
    return () => { live = false; clearTimeout(timer); setFiles(NO_FILES); };
  }, [projectId, on]);
  return files;
}
