import { useEffect, useState, type ReactNode } from "react";
import type { Change, MediaAsset, TimeRange, Timeline } from "@scarlet/timeline";
import type { Task, ThreadEdit } from "@scarlet/shared";
import { BeforeToggle } from "../../components/review/BeforeToggle";
import { CutMark, CutWordsLine, EditPassage } from "../../components/review/CutTranscript";
import { SourceLink, SourceRow } from "../../components/review/EditSource";
import { OtherTakes } from "../../components/review/OtherTakes";
import { ReviewActions } from "../../components/review/ReviewActions";
import { AddTodo, EditVersion, RejectEdit, type RejectedEdit } from "../../components/review/ThreadEdits";
import { Linked, linkedText } from "../../components/ui/Linked";
import { Icon } from "../../components/ui/primitives";
import { taskModelName } from "../../components/shell/TaskModelsSettings";
import { useHostsStore } from "../../stores/hosts";
import { editNote } from "../../lib/editKind";
import { clock as clockLabel, lengthLabel } from "../../lib/format";
import { blurOnPointerClick, useHotkeys } from "../../lib/hotkeys";
import { ariaKeyShortcut, matchesBinding, matchesShortcut, shortKeyLabel, useShortcutsStore } from "../../stores/shortcuts";
import { editKey } from "../../lib/keptEdits";
import type { Call, CutChoice, Revision } from "../../lib/passCalls";
import { isRecheck, type Thread } from "../../lib/threads";
import { useClippedExpand } from "../../lib/uiHooks";
import { dismissUndoNotice, finishUndoNotice, undoPhrases, useUndoStore } from "../../lib/undo";
import type { AgentContext } from "../../stores/ui";
import { approves, checkSpan, inFullScreen, letGo, type Listening, type Side } from "./types";

/**
 * Scarlet's note in the card's row: up to two lines, and a longer note opens in full on a click and folds again on the
 * next. A call Scarlet hasn't checked yet says so first.
 */
function EditNote({ text, unchecked }: { text: string; unchecked?: boolean }) {
  const { ref, clipped, open, opens, toggle } = useClippedExpand<HTMLHeadingElement>(text, 0);
  // No button: the pointer changes over a clipped note, and the hover title carries it for anyone not clicking.
  return <h2 ref={ref} className={`edit-card-title${open ? " is-open" : clipped ? " is-clipped" : ""}`}
    title={open ? undefined : linkedText(text)}
    aria-expanded={opens ? open : undefined} onClick={opens ? toggle : undefined}>
    {unchecked && <span className="edit-card-unchecked">Not checked yet. </span>}<Linked text={text} /></h2>;
}

/**
 * The icon on a cut's card that opens its words under the card's row, and folds them again. The words are the cut's
 * own, so they sit with its note and decisions, not in the chat. Hovering names it.
 */
function TranscriptLink({ open, toggle, disabled }: { open: boolean; toggle(): void; disabled?: boolean }) {
  const name = open ? "Hide transcript" : "Show transcript";
  return <button type="button" className="edit-card-icon edit-card-words" data-log-control="toggle-transcript" aria-label={name} title={name} aria-expanded={open} disabled={disabled} onClick={letGo(toggle)}>
    <Icon name="diff" size={14} /></button>;
}

/** Where the decisions were, on a call that's with Scarlet: at work on it, asking about it, or not started yet. */
function CallStanding({ run, answer }: { run?: Task; answer?(): void }) {
  const state = run?.state;
  return state === "queued" ? <span className="edit-card-status" role="status">Queued</span>
    : state === "waiting_for_user" && answer ? <button type="button" className="simple-link edit-card-status is-ask" aria-label="Answer" onClick={answer}>Needs your answer</button>
    : state === "waiting_for_user" ? <span className="edit-card-status is-ask" role="status">Needs your answer</span>
    : <span className="edit-card-status working-text" role="status">{run && isRecheck(run) ? "Rechecking…" : "Revising…"}</span>;
}

/**
 * A call's decisions and their keys, the same as an applied edit's card: Keep (K) makes the change Scarlet proposed,
 * Reject (X) leaves it out, and the chosen one stays pressed. A revision that left the cut's footage in
 * proposes keeping it, so there Keep keeps it and Reject edit cuts as first staged. Revise (R) aims the message box at this call, so feedback on it goes ahead of
 * requests waiting for the pass.
 */
function CallActions({ choice, proposes = "cut", disabled, decide, revise }: { choice?: CutChoice; proposes?: CutChoice; disabled: boolean; decide(choice: CutChoice): void; revise(): void }) {
  const skips: CutChoice = proposes === "cut" ? "keep" : "cut";
  const keepBinding = useShortcutsStore(s => s.bindings.keep);
  const reviseBinding = useShortcutsStore(s => s.bindings.revise);
  const rejectBinding = useShortcutsStore(s => s.bindings.reject);
  const keepLabel = shortKeyLabel(keepBinding);
  const reviseLabel = shortKeyLabel(reviseBinding);
  const rejectLabel = shortKeyLabel(rejectBinding);
  useHotkeys(event => {
    if (disabled || event.repeat) return;
    if (matchesShortcut(event, "revise")) { event.preventDefault(); revise(); return; }
    const chosen = matchesShortcut(event, "keep") ? proposes : matchesShortcut(event, "reject") ? skips : undefined;
    // Full screen hides the call's card, so Keep and Reject edit do not decide unseen.
    if (chosen && !inFullScreen()) { event.preventDefault(); decide(chosen); }
  });
  // The decisions stay on the card for the next call. Clicked, one lets go of the focus (WebView2 leaves it there), or
  // Space would press it again on the next call while the video is paused. Pressed by keyboard, it keeps it.
  return <div className="review-actions">
    <button type="button" className="btn-ghost" data-key={reviseLabel || undefined} data-log-control="revise-call" aria-keyshortcuts={ariaKeyShortcut(reviseBinding)} title={reviseLabel ? `Revise (${reviseLabel})` : "Revise"} disabled={disabled} onClick={revise}>Revise</button>
    <button type="button" className="btn-primary" data-key={keepLabel || undefined} data-log-control="approve-call" aria-keyshortcuts={ariaKeyShortcut(keepBinding)} title={keepLabel ? `Keep (${keepLabel})` : "Keep"} aria-pressed={choice === proposes} disabled={disabled}
      onClick={letGo(() => decide(proposes))}>Keep</button>
    {/* Reject (X) is a pill after Keep, named in words so it isn't taken for a close button (Brian, 2026-11-29), as on an applied edit's card. */}
    <button type="button" className="btn-ghost edit-card-skip" data-key={rejectLabel || undefined} data-log-control="skip-call" aria-label="Reject edit" aria-keyshortcuts={ariaKeyShortcut(rejectBinding)} title={rejectLabel ? `Reject edit (${rejectLabel})` : "Reject edit"} aria-pressed={choice === skips}
      disabled={disabled} onClick={letGo(() => decide(skips))}>Reject</button>
  </div>;
}

/** Over a card's row while Before plays footage another cut removed: whose it is. */
function PlayingTakenOut({ at }: { at: string }) {
  return <div className="edit-card-switched" role="status">
    <span className="edit-card-switched-side">Before</span>
    <span className="edit-card-switched-text">This part was cut at {at}.</span>
  </div>;
}

/** A cut's passage before its words are in: the mark alone, saying they're on their way, or Retry when they couldn't be read. */
function PassageWaiting({ length, error, retry }: { length: string; error?: string; retry(): void }) {
  return <div className="edit-passage"><p className="review-spoken"><CutMark length={length} />{" "}
    {error ? <button type="button" className="btn-quiet" title={error} onClick={retry}>Retry transcript</button>
      : <span className="edit-passage-wait working-text" role="status">Loading the words…</span>}</p></div>;
}

/**
 * Why the last ⌘Z couldn't take its step back, in the timeline's bottom row.
 */
export function UndoError({ projectId }: { projectId: string }) {
  const error = useUndoStore(s => s.error?.projectId === projectId ? s.error : undefined);
  // The reason goes after a while, as soon as anything else is done or taken back.
  useEffect(() => {
    if (!error) return;
    const timer = setTimeout(() => useUndoStore.setState(s => s.error === error ? { error: undefined } : s), 10_000);
    return () => clearTimeout(timer);
  }, [error]);
  if (!error) return null;
  return <span className="timeline-undo">
    {/* Why the last one couldn't be taken back. It went from the list, so the next press goes on to the one before. */}
    <span className="timeline-undo-error" role="alert" title={error.text}>{error.text}</span>
  </span>;
}

/** How long "Undid …" stays on the picture, and how long it takes to fade. */
export const UNDO_NOTICE_MS = 2400;
const UNDO_NOTICE_FADE_MS = 220;

/**
 * Over the picture, from the moment ⌘Z is pressed: "Undoing reject…" while the step is taken back, then "Undid reject"
 * with the cut or edit it was about, which fades a moment later. Each kind of step has its own words (`undoPhrases`):
 * an Unkeep taken back says "Kept again". Nothing of it is in the timeline's bottom row.
 */
export function UndoNotice({ projectId }: { projectId: string }) {
  const notice = useUndoStore(s => s.notice?.projectId === projectId ? s.notice : undefined);
  const [leaving, setLeaving] = useState<number>();
  const id = notice?.id, done = notice?.phase === "done";
  useEffect(() => {
    if (id === undefined || !done) return;
    const fade = setTimeout(() => setLeaving(id), UNDO_NOTICE_MS);
    const gone = setTimeout(() => dismissUndoNotice(id), UNDO_NOTICE_MS + UNDO_NOTICE_FADE_MS);
    return () => { clearTimeout(fade); clearTimeout(gone); };
  }, [id, done]);
  if (!notice) return null;
  return <div className="undo-notice" data-phase={notice.phase} data-leaving={leaving === notice.id || undefined} role="status">
    {done ? <Icon name="undo" size={12} /> : <span className="undo-notice-ring" aria-hidden="true" />}
    <span>{done ? undoPhrases(notice.word).done : undoPhrases(notice.word).doing}</span>
    {notice.name && <span className="undo-notice-name">· {notice.name}</span>}
  </div>;
}

/** Whether this card is what the last ⌘Z put back, lit for the moment "Undid …" shows. Its being up finishes the undo. */
function useRestored(projectId: string, key: string) {
  const notice = useUndoStore(s => s.notice?.projectId === projectId && s.notice.restored === key ? s.notice : undefined);
  const waiting = notice?.phase === "undoing" ? notice.stepId : undefined;
  useEffect(() => { if (waiting !== undefined) finishUndoNotice(waiting); }, [waiting]);
  return notice?.phase === "done";
}

/**
 * Who made an edit the chat's model handed to the model the editor chose for its kind of work: a quiet label in the
 * card's row, "Motion graphics · Gemini 3 Pro". An edit the chat's model made itself has none.
 */
function MadeBy({ by }: { by: NonNullable<Change["handedOff"]> }) {
  const hosts = useHostsStore(s => s.hosts);
  const model = taskModelName(hosts, by);
  return <span className="edit-card-by" title={`Done by ${model}, the model you chose for ${by.name} in Settings`}>{by.name} · {model}</span>;
}

/** A rejected edit shows where it was and says so, just rejected or opened again from its row. */
export function RejectedEditCard({ edit }: { edit: ThreadEdit }) {
  return <section className="edit-card is-rejected" role="region" aria-label="Rejected edit">
    <div className="edit-card-bar">
      <EditNote key={editKey(edit)} text={editNote(edit)} />
      <span className="edit-card-length is-kind">Rejected</span>
    </div>
  </section>;
}

/** A group's Keep all N, beside its Keep: Shift with the Keep key keeps every edit of the group at once. */
function KeepAll({ count, keep, active }: { count: number; keep(): void; active: boolean }) {
  const keepBinding = useShortcutsStore(s => s.bindings.keep);
  const binding = keepBinding && !keepBinding.includes("Shift") ? `Shift+${keepBinding}` : undefined;
  const shown = shortKeyLabel(binding);
  const label = `Keep all ${count}`;
  useHotkeys(event => {
    if (!active || !binding || event.repeat || inFullScreen() || !matchesBinding(event, binding)) return;
    event.preventDefault();
    keep();
  });
  return <button type="button" className="btn-ghost" data-key={shown || undefined} data-log-control="keep-all-edits"
    aria-keyshortcuts={ariaKeyShortcut(binding)} title={shown ? `${label} (${shown})` : label}
    onClick={e => { blurOnPointerClick(e); keep(); }}>{label}</button>;
}

export function AppliedEditCard({ projectId, focusThread, reviewingEdit, editPlace, flaggedCount, editDid, selectedMoment,
  shownKind, shownMarker, reviewRange, onPlayCheck, visiting, beforeCut, cutBeforeTimeline, cutBeforeError, onRetryCutBefore,
  media, removedLength, otherCuts, scriptKey, scriptOpen, onToggleScript, shownSource, sourceKey, sourceOpen, onToggleSource, cutSwitched, cutTake, appliedSide, workspaceActive,
  cutKey, onChooseCutSide, setCompareHost, onRevise, onKeep, onSentAdd, onPressAdd, onFailedAdd, appliedTarget, rejectTarget, openEditKey, rejectedEdits, onPressReject, onEngineReject, onSentReject, madeBy, batch }: {
  projectId: string;
  focusThread: Thread;
  reviewingEdit: ThreadEdit;
  editPlace: number;
  flaggedCount: number;
  editDid?: ReactNode;
  selectedMoment?: { edits: ThreadEdit[]; members: ThreadEdit[] };
  shownKind?: string;
  shownMarker: boolean;
  reviewRange?: TimeRange;
  onPlayCheck(): void;
  visiting?: { at: string };
  beforeCut?: NonNullable<ThreadEdit["beforeCut"]>;
  cutBeforeTimeline?: Timeline | null;
  cutBeforeError?: string;
  onRetryCutBefore(): void;
  media: MediaAsset[];
  removedLength: number;
  otherCuts: TimeRange[];
  scriptKey?: string;
  scriptOpen: boolean;
  onToggleScript(): void;
  shownSource?: MediaAsset;
  sourceKey?: string;
  sourceOpen: boolean;
  onToggleSource(): void;
  cutSwitched: boolean;
  cutTake?: number;
  appliedSide: Side;
  workspaceActive: boolean;
  cutKey?: string;
  onChooseCutSide(side: Side): void;
  setCompareHost: (el: HTMLElement | null) => void;
  onRevise(): void;
  onKeep(): void;
  /** A to-do that still waits or was parked has Add: the request it sent. */
  onSentAdd?: (task: Task) => void;
  /** Add was pressed: the card goes on at once, without waiting for the request to arrive. */
  onPressAdd?: () => void;
  /** Add's request couldn't be sent: the to-do's card comes back with the reason. */
  onFailedAdd?: () => void;
  appliedTarget?: AgentContext;
  rejectTarget?: AgentContext;
  openEditKey?: string;
  rejectedEdits?: RejectedEdit[];
  onPressReject?(): void;
  onEngineReject(asked: boolean): void;
  onSentReject(sent: { task?: Task; version?: string }): void;
  /** The task model that made it, when the chat's model handed it off. */
  madeBy?: Change["handedOff"];
  /** When this edit was opened from a collapsed +N batch in the beta edits column, step through its edits. Keep (K)
   * keeps just the one shown (`onKeepOne`) and Keep all N (Shift+K) keeps the whole group (`onKeep`). */
  batch?: { index: number; count: number; kept?: boolean; onPrev(): void; onNext(): void; onKeepOne?(): void };
}) {
  const inBatch = !!batch && batch.count > 1;
  // A group still to keep offers both: Keep (K) for just the edit shown, Keep all N (Shift+K) for every one.
  const keepsOne = inBatch && !batch.kept && !shownMarker && !!batch.onKeepOne;
  const restored = useRestored(projectId, editKey(reviewingEdit));
  useHotkeys(event => {
    if (!workspaceActive || !inBatch || inFullScreen() || event.repeat || event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key === "[" && batch.index > 0) { event.preventDefault(); batch.onPrev(); }
    else if (event.key === "]" && batch.index < batch.count - 1) { event.preventDefault(); batch.onNext(); }
  });
  return <section className={restored ? "edit-card is-restored" : "edit-card"} role="region" aria-label="Applied edit">
    {/* Whose footage is playing, and nothing else: the lit icon in the row under it is the way back, and names its key. */}
    {visiting && <PlayingTakenOut at={visiting.at} />}
    <div className="edit-card-bar">
      {/* A grouped batch leads with a compact stepper so the editor can inspect each edit on the timeline. */}
      {inBatch && <span className="edit-card-stepper" role="group" aria-label="Edits in this group" data-step-keys={workspaceActive ? "" : undefined}>
        <button type="button" className="edit-card-step" aria-label="Previous edit in group" title="Previous edit ([)"
          disabled={batch.index <= 0} onClick={letGo(batch.onPrev)}>‹</button>
        <span className="edit-card-step-count">{batch.index + 1} of {batch.count}</span>
        <button type="button" className="edit-card-step" aria-label="Next edit in group" title="Next edit (])"
          disabled={batch.index >= batch.count - 1} onClick={letGo(batch.onNext)}>›</button>
      </span>}
      {/* A flagged edit still to check leads with its place among the ones that are: nothing else says how many are left. */}
      {!inBatch && editPlace >= 0 && <span className="edit-card-count" title="Edits still to check">{editPlace + 1} of {flaggedCount}</span>}
      {/* The note explains the choice and includes any cue for the editor to check. */}
      {/* It's on up to two lines, so an edit with a short note is a single line. A clipped note opens on a click. */}
      {editDid ? <div className="edit-card-text">{editDid}<EditNote key={editKey(reviewingEdit)} text={editNote(reviewingEdit, !!reviewRange)} /></div>
        : <EditNote key={editKey(reviewingEdit)} text={editNote(reviewingEdit, !!reviewRange)} />}
      {/* A moment of a pass's list is its edits together: the pill says how many, and names them on hover. */}
      {selectedMoment ? <span className="edit-card-length is-kind" title={selectedMoment.members.map(e => e.label).join("\n")}>
        {selectedMoment.edits.length} edits</span>
        : !beforeCut && shownKind && <span className={reviewingEdit.kind === "restore" ? "edit-card-length is-added" : "edit-card-length is-kind"}>{shownKind}</span>}
      {/* Scarlet asks the editor to look or listen at a part of the video, which the timeline marks. It is a pill like the
          edit's kind, in amber: a press plays just that part, and its times are on hover. */}
      {reviewRange && <button type="button" className="edit-card-length is-check" onClick={e => { blurOnPointerClick(e); onPlayCheck(); }}
        title={`Play the part to check, ${checkSpan(reviewRange)}`}>Check</button>}
      {madeBy && <MadeBy by={madeBy} />}
    </div>
    {/* A cut reads from the version before it. Until that arrives the mark stands alone and says the words are on their
        way, as a call's does. When it couldn't be read the passage offers to ask again, with why on hover. */}
    {scriptOpen && beforeCut && <div className="thread-passage">{cutBeforeTimeline
      ? <EditPassage key={editKey(reviewingEdit)} timeline={cutBeforeTimeline} media={media} range={beforeCut.removed} length={lengthLabel(removedLength)} others={otherCuts} />
      : <PassageWaiting length={lengthLabel(removedLength)} error={cutBeforeError} retry={onRetryCutBefore} />}</div>}
    {sourceOpen && shownSource && <SourceRow key={sourceKey} file={shownSource} />}
    {/* The controls are a row of their own under the note: Before/After and the transcript at the left, the decisions at
        the right, the same on every card. */}
    <div className="edit-card-controls">
      <span className="edit-card-side">
        {beforeCut ? <BeforeToggle key={cutSwitched ? `click-${cutTake}` : "sides"} on={appliedSide === "before"} flash={cutSwitched}
          shortcutActive={workspaceActive} disabled={!cutKey} toggle={() => onChooseCutSide(appliedSide === "after" ? "before" : "after")} />
          : !shownMarker && <span ref={setCompareHost} className="review-compare" />}
        {/* A cut's words open above this row, behind a small icon. An edit that isn't a cut has none. */}
        {scriptKey && <TranscriptLink open={scriptOpen} toggle={onToggleScript} />}
        {/* B-roll from the web says where it came from behind an icon in the same place. */}
        {sourceKey && <SourceLink open={sourceOpen} toggle={onToggleSource} />}
      </span>
      <span className="edit-card-acts">
        {/* A to-do marker changed nothing in the video, so there is nothing to keep: Add (A) asks Scarlet to make or
            find what it says to add, Revise (R) aims the message box at it to change what it proposes, Done (D) says the
            editor has it in hand (later, or outside Scarlet) and files it under Done as a good call, not a rejection,
            and the × rejects it. */}
        <ReviewActions lead={shownMarker && onSentAdd && rejectTarget && <AddTodo key={`add ${openEditKey}`} projectId={projectId} thread={focusThread}
            target={rejectTarget} ask={reviewingEdit.todo} onPress={onPressAdd} onSent={onSentAdd} onFailed={onFailedAdd} />}
          revise={onRevise}
          beside={!shownMarker && keepsOne && <KeepAll count={batch.count} keep={onKeep} active={workspaceActive} />}
          approve={shownMarker ? onKeep : keepsOne ? batch.onKeepOne : onKeep}
          approveLabel={shownMarker ? "Done" : inBatch && !batch.kept && !keepsOne ? `Keep all ${batch.count}` : "Keep"} approveKey={shownMarker ? "D" : "K"} />
        {/* Reject (X) is a pill after Keep, as on a call's card: it puts back just this edit, also on
            a moment's card, and moves straight to the next edit in line. A to-do marked for the editor has it too:
            its marker comes off. Each edit has its own: one on its way for the edit before doesn't hold this one's back. */}
        {appliedTarget && rejectTarget && <RejectEdit key={`reject ${openEditKey}`} projectId={projectId} thread={focusThread} target={rejectTarget}
          edits={rejectedEdits} editsOn={appliedTarget.version}
          titleOverride={inBatch ? "Reject just this edit" : undefined}
          onPress={onPressReject} onEngine={onEngineReject} onSent={onSentReject} />}
      </span>
    </div>
  </section>;
}

export function CallCard({ projectId, pass, openCall, listening, callAt, callHistory, callWords, callLength, callKey,
  callScriptOpen, media, conflict, heard, visit, decideError, placing, stagedOnError, onRetryStagedOn, workspaceActive,
  onToggleSide, onToggleScript, openCallBack, callRun, onAnswerCut, choice, deciding, onDecide, onRevise }: {
  projectId: string;
  pass: Change;
  openCall: Call;
  listening: Listening;
  /** Where the cut is, as the clock says it: "2:47", or "2:47.120" beside another call in the same second. */
  callAt?: string;
  callHistory: readonly Revision[];
  callWords?: { timeline: Timeline; range: TimeRange };
  callLength: string;
  callKey?: string;
  callScriptOpen: boolean;
  media: MediaAsset[];
  conflict: boolean;
  heard?: TimeRange;
  visit?: { side: Side; label: string };
  decideError: string;
  placing: boolean;
  stagedOnError?: string;
  onRetryStagedOn(): void;
  workspaceActive: boolean;
  onToggleSide(): void;
  onToggleScript(): void;
  openCallBack: boolean;
  callRun?: Task;
  onAnswerCut?: () => void;
  choice?: CutChoice;
  deciding: boolean;
  onDecide(choice: CutChoice): void;
  onRevise(): void;
}) {
  const restored = useRestored(projectId, `call:${openCall.index}`);
  return <section className={restored ? "edit-card is-call is-restored" : "edit-card is-call"} role="region" aria-label="Call">
    {/* A grey gap clicked: whose footage is playing, as on an applied cut's card. The lit icon is the way back. */}
    {visit?.side === "before" && <PlayingTakenOut at={visit.label} />}
    {(decideError || pass.error) && <p className="text-bad" role="alert">{decideError || pass.error}</p>}
    <div className="edit-card-bar">
      {/* Where the cut is in the video, the same as on its row in the chat and its tag in the box. */}
      <span className="edit-card-count">{callAt !== undefined ? `Cut ${callAt}` : "Cut"}</span>
      {callHistory.length > 0 && <EditVersion n={callHistory.length + 1}
        title={`v${callHistory.length}: ${callHistory.at(-1)!.reason ?? "Scarlet’s earlier version."}${callHistory.at(-1)!.note ? `\nYou: “${callHistory.at(-1)!.note}”` : ""}`} />}
      {/* What Keep would take out, struck, over Scarlet's reason. A revision that leaves the footage in has no such line. */}
      {callWords && !conflict && approves(openCall) === "cut" ? <div className="edit-card-text">
        <CutWordsLine key={`what ${callKey}`} timeline={callWords.timeline} media={media} range={callWords.range} length={callLength} verb="Cut" />
        <EditNote key={callKey} text={openCall.reason} unchecked={openCall.unchecked} /></div>
        : <EditNote key={callKey} text={openCall.reason} unchecked={openCall.unchecked} />}
      {pass.handedOff && <MadeBy by={pass.handedOff} />}
    </div>
    {/* A call hasn't come out yet, so its words are marked in amber. When the pass's version couldn't be loaded there
        is nothing to read them on: the passage stops waiting and offers to ask again, as it does for the words. */}
    {callScriptOpen && <div className="thread-passage is-call">{callWords ? <>
      <EditPassage key={callKey} current={conflict} timeline={callWords.timeline} media={media} range={callWords.range} length={callLength} />
      {!conflict && <OtherTakes projectId={projectId} timeline={callWords.timeline} media={media} range={callWords.range} />}
    </> : <PassageWaiting length={callLength} error={placing ? stagedOnError : undefined} retry={onRetryStagedOn} />}</div>}
    <div className="edit-card-controls">
      <span className="edit-card-side">
        {/* Until the cut is placed on the working cut there is nothing to play it on, as with an applied cut. */}
        <BeforeToggle key={listening.at === undefined && visit?.side !== "before" ? "sides" : `click-${listening.take}`} on={!conflict && listening.side === "before"} shortcutActive={workspaceActive} disabled={!heard || conflict}
          flash={!conflict && listening.side === "before" && (listening.at !== undefined || visit?.side === "before")} toggle={onToggleSide} />
        <TranscriptLink open={callScriptOpen} disabled={conflict && !heard} toggle={onToggleScript} />
      </span>
      {openCallBack ? <CallStanding run={callRun} answer={onAnswerCut} />
        : <CallActions choice={choice} proposes={approves(openCall)} disabled={deciding} decide={onDecide} revise={onRevise} />}
    </div>
  </section>;
}

export function SuggestionCard({ suggestionId, note, stripError, side, workspaceActive, onToggleSide, onRevise, applyingShown, deciding, onApply }: {
  suggestionId: string;
  note: string;
  stripError: string;
  side: Side;
  workspaceActive: boolean;
  onToggleSide(): void;
  onRevise(): void;
  applyingShown: boolean;
  deciding: boolean;
  onApply(): void;
}) {
  return <section className="edit-card is-suggestion" role="region" aria-label="Suggestion">
    {stripError && <p className="text-bad" role="alert">{stripError}</p>}
    <div className="edit-card-bar">
      <EditNote key={suggestionId} text={note} />
    </div>
    <div className="edit-card-controls">
      <span className="edit-card-side">
        <BeforeToggle on={side === "before"} shortcutActive={workspaceActive} toggle={onToggleSide} />
      </span>
      <span className="edit-card-acts">
        {/* While another change is applied this one waits its turn: it can still be revised or closed. */}
        <ReviewActions revise={onRevise} disabled={applyingShown} approvalDisabled={deciding} approveLabel={applyingShown ? "Applying…" : "Apply"} approve={onApply} />
      </span>
    </div>
  </section>;
}
