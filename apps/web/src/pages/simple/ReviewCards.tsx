import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { Change, MediaAsset, TimeRange, Timeline } from "@scarlet/timeline";
import type { Task, ThreadEdit } from "@scarlet/shared";
import { EditCardRow } from "../../components/review/EditCardRow";
import { ReviewTransport } from "../../components/review/ReviewTransport";
import { BeforeToggle } from "../../components/review/BeforeToggle";
import { CutMark, CutWordsLine, EditPassage } from "../../components/review/CutTranscript";
import { SourceLink, SourceRow, type UsedSource } from "../../components/review/EditSource";
import { OtherTakes } from "../../components/review/OtherTakes";
import { ReviewActions } from "../../components/review/ReviewActions";
import { AddTodo, EditVersion, RejectEdit, type RejectedEdit } from "../../components/review/ThreadEdits";
import { Linked, linkedText } from "../../components/ui/Linked";
import { Icon } from "../../components/ui/primitives";
import { useProjectStore } from "../../stores/project";
import { checkBody, editCardContent, editNote, editRowTitle, type EditCardCheck } from "../../lib/editKind";
import { lengthLabel } from "../../lib/format";
import { blurOnPointerClick, mediaPlaying, useHotkeys } from "../../lib/hotkeys";
import { ariaKeyShortcut, matchesShortcut, shortKeyLabel, useShortcutsStore } from "../../stores/shortcuts";
import { editKey } from "../../lib/keptEdits";
import type { Call, CutChoice, Revision } from "../../lib/passCalls";
import { isRecheck, type Thread } from "../../lib/threads";
import { useClippedExpand, useFloatingPosition, usePopoverDismiss } from "../../lib/uiHooks";
import { dismissUndoNotice, finishUndoNotice, liveUndoError, UNDO_ERROR_MS, undoPhrases, useUndoStore } from "../../lib/undo";
import type { AgentContext } from "../../stores/ui";
import type { ResolvedCreatedMix } from "../../lib/createdMixes";
import { CreatedMixLinks } from "./CreatedMixLinks";
import { approves, checkSpan, inFullScreen, letGo, type Listening, type Side } from "./types";

/** A long note opens above the card so reading it never pushes the controls or the picture away. */
function EditNote({ text, unchecked, compact, oneLine, review, more }: {
  text: string; unchecked?: boolean; compact?: boolean; oneLine?: boolean; review?: ReviewNotes; more?: string;
}) {
  const { ref, open, opens, toggle } = useClippedExpand<HTMLHeadingElement>(text, 0);
  const container = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const id = useId();
  useFloatingPosition(open, ref, panel, { clampTop: true });
  usePopoverDismiss(open, container, ref, toggle);
  const several = review && review.checks.length > 1;
  const expandable = opens || !!more || several;
  useEffect(() => {
    if (open && several && document.activeElement === ref.current) panel.current?.focus({ preventScroll: true });
  }, [open, several, ref]);
  const words = <>{unchecked && <span className="edit-card-unchecked">Not checked yet. </span>}<Linked text={text} compact={compact} /></>;
  return <div ref={container} className="min-w-0">
    <h2 ref={ref} className={`edit-card-title${oneLine ? " is-one-line" : ""}${review ? " edit-card-check-body" : ""}${expandable ? " is-clipped" : ""}`}
      title={open ? undefined : linkedText(more ? text + "\n" + more : text, compact)} aria-controls={open ? id : undefined}
      role={expandable ? "button" : undefined} tabIndex={expandable ? 0 : undefined} aria-expanded={expandable ? open : undefined}
      onKeyDown={expandable ? e => {
        if (e.target !== e.currentTarget || e.repeat || (e.key !== "Enter" && (e.key !== " " || mediaPlaying()))) return;
        e.preventDefault();
        toggle();
      } : undefined} onClick={expandable ? e => { blurOnPointerClick(e); toggle(); } : undefined}>{words}</h2>
    {open && createPortal(<div id={id} ref={panel} className="edit-card-full-note" data-escape-owner
      role={several ? "region" : undefined} aria-label={several ? "Review notes" : undefined} tabIndex={several ? -1 : undefined}>
      {several ? review.checks.map(cue => <p key={cue.index} className="edit-card-full-cue">
        {cue.range && <ReviewTime cue={cue} onPlay={index => {
          toggle();
          ref.current?.focus({ preventScroll: true });
          review.onChooseCheck(index);
        }} />}
        <Linked text={checkBody(cue.text)} compact />
      </p>) : words}
      {more && <p className="edit-card-reason"><Linked text={more} compact={compact} /></p>}
    </div>, document.body)}
  </div>;
}

interface ReviewNotes {
  checks: EditCardCheck[]; reviewRange?: TimeRange; note?: string; checkIndex?: number;
  onChooseCheck(index: number): void;
}

/** Show the note for the passage being previewed, including an explicitly replayed timestamp. */
function currentCue({ checks, checkIndex, reviewRange }: ReviewNotes) {
  return checks[checkIndex ?? -1] ?? (reviewRange && checks.findLast(c =>
    c.range?.start === reviewRange.start && c.range.end === reviewRange.end)) ?? checks[0];
}

function ReviewTime({ cue, onPlay }: { cue: EditCardCheck; onPlay(index: number): void }) {
  if (!cue.range) return null;
  const time = checkSpan(cue.range);
  return <button type="button" className="simple-link edit-card-check-time" aria-label={`Review: ${cue.text}, ${time}`}
    title={`Play the part to review, ${time}`} onClick={e => { blurOnPointerClick(e); onPlay(cue.index); }}>{time}</button>;
}

/** New graphics and one-sided edits need only their title and the selected note. */
function EditSummary({ edit, title, ...notes }: ReviewNotes & { edit: ThreadEdit; title: string }) {
  const cue = currentCue(notes);
  const range = edit.at === undefined ? edit.range : { start: edit.at, end: edit.at };
  return <>
    <div className="edit-card-heading edit-card-checks">
      <h2 className="edit-card-what" title={title}>{title}</h2>
      {cue?.range ? <ReviewTime cue={cue} onPlay={notes.onChooseCheck} /> : <span className="edit-card-time">{checkSpan(range)}</span>}
    </div>
    {cue ? <EditNote text={checkBody(cue.text)} compact oneLine review={notes} more={notes.note} />
      : notes.note && <EditNote text={notes.note} compact oneLine />}
  </>;
}

function ReviewLine(notes: ReviewNotes) {
  const cue = currentCue(notes);
  if (!cue) return null;
  return <EditCardRow label="Review">
    <div className="edit-card-checks">
      <EditNote text={checkBody(cue.text)} compact oneLine review={notes} more={notes.note} />
      <ReviewTime cue={cue} onPlay={notes.onChooseCheck} />
    </div>
  </EditCardRow>;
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
 * Scarlet's question about this cut or edit, on its card, so it shows where the editor is looking. It is answered in
 * the chat's message box, never here: Needs your answer, where the decisions were, puts the box on it.
 */
function ScarletAsks({ question }: { question: string }) {
  return <p className="edit-card-ask" role="note" title={linkedText(question)}><span className="edit-card-ask-label">Scarlet asks</span> <Linked text={question} /></p>;
}

/**
 * A call's decisions and their keys, the same as an applied edit's card: Keep (K) makes the change Scarlet proposed,
 * Reject (X) leaves it out, and the chosen one stays pressed. A revision that left the cut's footage in
 * proposes keeping it, so there Keep keeps it and Reject edit cuts as first staged. Revise (R) aims the message box at this call, so feedback on it goes ahead of
 * requests waiting for the pass.
 */
function CallActions({ choice, proposes = "cut", adjusted, disabled, decide, revise }: { adjusted: boolean; choice?: CutChoice; proposes?: CutChoice; disabled: boolean; decide(choice: CutChoice): void; revise(): void }) {
  const skips: CutChoice = proposes === "cut" ? "keep" : "cut";
  const accept = adjusted ? "markDone" : "keep";
  const label = adjusted ? "Done" : "Keep";
  const keepBinding = useShortcutsStore(s => s.bindings[accept]);
  const reviseBinding = useShortcutsStore(s => s.bindings.revise);
  const rejectBinding = useShortcutsStore(s => s.bindings.reject);
  const keepLabel = shortKeyLabel(keepBinding);
  const reviseLabel = shortKeyLabel(reviseBinding);
  const rejectLabel = shortKeyLabel(rejectBinding);
  useHotkeys(event => {
    if (disabled || event.repeat) return;
    if (matchesShortcut(event, "revise")) { event.preventDefault(); revise(); return; }
    const chosen = matchesShortcut(event, accept) ? proposes : matchesShortcut(event, "reject") ? skips : undefined;
    // Full screen hides the call's card, so Keep and Reject edit do not decide unseen.
    if (chosen && !inFullScreen()) { event.preventDefault(); decide(chosen); }
  });
  // The decisions stay on the card for the next call. Clicked, one lets go of the focus (WebView2 leaves it there), or
  // Space would press it again on the next call while the video is paused. Pressed by keyboard, it keeps it.
  return <div className="review-actions">
    <button type="button" className="btn-ghost" data-key={reviseLabel || undefined} data-log-control="revise-call" aria-keyshortcuts={ariaKeyShortcut(reviseBinding)} title={reviseLabel ? `Revise (${reviseLabel})` : "Revise"} disabled={disabled} onClick={revise}>Revise</button>
    <button type="button" className="btn-primary" data-key={keepLabel || undefined} data-log-control="approve-call" aria-keyshortcuts={ariaKeyShortcut(keepBinding)} title={keepLabel ? `${label} (${keepLabel})` : label} aria-pressed={choice === proposes} disabled={disabled}
      onClick={letGo(() => decide(proposes))}>{label}</button>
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
  const branch = useProjectStore(s => s.current?.project.branch ?? "main");
  const stored = useUndoStore(s => s.error?.projectId === projectId && (s.error.branch ?? "main") === branch ? s.error : undefined);
  // The reason goes after a while, as soon as anything else is done or taken back. Its time runs from when it failed, so
  // one that failed while this row wasn't on screen (in full screen) has had its time already.
  const error = liveUndoError(stored);
  useEffect(() => {
    if (!stored) return;
    const timer = setTimeout(() => useUndoStore.setState(s => s.error === stored ? { error: undefined } : s),
      Math.max(0, stored.at + UNDO_ERROR_MS - Date.now()));
    return () => clearTimeout(timer);
  }, [stored]);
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
 * with the cut or edit it was about. The notice fades a moment later.
 */
export function UndoNotice({ projectId }: { projectId: string }) {
  const branch = useProjectStore(s => s.current?.project.branch ?? "main");
  const notice = useUndoStore(s => s.notice?.projectId === projectId && (s.notice.branch ?? "main") === branch ? s.notice : undefined);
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
  const branch = useProjectStore(s => s.current?.project.branch ?? "main");
  const notice = useUndoStore(s => s.notice?.projectId === projectId && (s.notice.branch ?? "main") === branch && s.notice.restored === key ? s.notice : undefined);
  const waiting = notice?.phase === "undoing" ? notice.stepId : undefined;
  useEffect(() => { if (waiting !== undefined) finishUndoNotice(waiting); }, [waiting]);
  return notice?.phase === "done";
}

/** A rejected edit shows where it was and says so, just rejected or opened again from its row. */
export function RejectedEditCard({ edit }: { edit: ThreadEdit }) {
  return <section className="edit-card is-rejected" role="region" aria-label="Rejected edit">
    <div className="edit-card-bar">
      <EditCardRow label="Edit"><EditNote key={editKey(edit)} text={editNote(edit)} /></EditCardRow>
      <span className="edit-card-length is-kind">Rejected</span>
    </div>
  </section>;
}

export function AppliedEditCard({ projectId, focusThread, reviewingEdit, editDid, selectedMoment, skippedInCard, showCutResult,
  shownMarker, reviewRange, checkIndex, onChooseCheck, visiting, beforeCut, cutBeforeTimeline, cutBeforeError, onRetryCutBefore,
  media, removedLength, otherCuts, scriptKey, scriptOpen, onToggleScript, shownSources, sourceKey, sourceOpen, onToggleSource, cutSwitched, cutTake, appliedSide, workspaceActive,
  cutKey, onChooseCutSide, setCompareHost, onRevise, onClose, onKeep, kept, onSentAdd, onPressAdd, onFailedAdd, appliedTarget, rejectTarget, openEditKey, rejectedEdits, rejectedFrom, onEngineReject, onSentReject, asking }: {
  projectId: string;
  focusThread: Thread;
  reviewingEdit: ThreadEdit;
  editDid?: { before?: string; after: string; addedOnly?: true };
  skippedInCard: TimeRange[];
  showCutResult: boolean;
  selectedMoment?: { edits: ThreadEdit[]; members: ThreadEdit[] };
  shownMarker: boolean;
  reviewRange?: TimeRange;
  checkIndex?: number;
  onChooseCheck(index: number): void;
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
  shownSources: readonly UsedSource[];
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
  /** Absent when the edit is already applied in Done and has nothing to keep. */
  onClose: () => void;
  onKeep?: () => void;
  /** Already kept (or, for a to-do, marked done): Keep has nothing left to do. */
  kept?: boolean;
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
  /** The requests that list `rejectedEdits`, for a B-roll section, which can hold shots of several. */
  rejectedFrom?: string[];
  onEngineReject(asked: boolean): void;
  onSentReject(sent: { task?: Task; version?: string }): void;
  /**
   * The request about this edit has stopped to ask the editor something. The card stays up with the question, and
   * Needs your answer stands where the decisions were until they answer in the chat.
   */
  asking?: { run: Task; answer?(): void };
}) {
  const restored = useRestored(projectId, editKey(reviewingEdit));
  if (shownMarker && reviewingEdit.onlyCheck && !asking) {
    return <ReplyCard title={reviewingEdit.label} time={reviewingEdit.at ?? reviewingEdit.range.start}
      note={reviewingEdit.recheck ? reviewingEdit.check : reviewingEdit.reason}
      done={!!kept} onReply={onRevise} onDone={onKeep} />;
  }
  // A to-do can be part of a placement. Keep and Reject act on the whole decision,
  // while Add must address the marker itself, at its own time.
  const todo = reviewingEdit.decision?.todo;
  const addTarget = todo ? { changeId: todo.changeId, editIndex: todo.spot, label: todo.label, version: rejectTarget?.version,
    time: todo.range.start, end: todo.range.end, clipIds: [] } : shownMarker ? rejectTarget : undefined;
  const content = editCardContent(reviewingEdit, !!reviewRange);
  const question = asking?.run.question;
  const cut = beforeCut && !selectedMoment && !shownMarker ? beforeCut : undefined;
  const paired = !!(cut && cutBeforeTimeline) || !!(editDid?.before && !editDid.addedOnly);
  // Reserve the comparison and a pending question first. Review gets the next line, then the reason if it fits.
  // While visiting a neighboring cut, its notice and the single Cut line replace Before and After.
  const comparisonLines = shownMarker ? 0 : paired || visiting ? 2 : 1;
  const available = 3 - comparisonLines - (question ? 1 : 0);
  const hasChecks = available > 0 && content.checks.length > 0;
  const noteLines = available - (hasChecks ? 1 : 0);
  const detail = !cut && !shownMarker ? editDid?.after ?? editRowTitle(reviewingEdit).trim() : undefined;
  const note = content.note && content.note.toLowerCase() !== detail?.toLowerCase() ? content.note : undefined;
  const summary = !paired && !visiting ? detail : undefined;
  const noteRow = note && <EditCardRow label={shownMarker ? "To do" : reviewingEdit.reason ? "Why" : "Note"}>
    <EditNote key={editKey(reviewingEdit)} text={note} compact oneLine={noteLines <= 1} />
  </EditCardRow>;
  return <section className={restored ? "edit-card is-restored" : "edit-card"} role="region" aria-label="Applied edit">
    {/* Whose footage is playing, and nothing else: the lit icon in the row under it is the way back, and names its key. */}
    {visiting && <PlayingTakenOut at={visiting.at} />}
    <div className="edit-card-bar">
      <div className="edit-card-text">
        {summary ? <EditSummary key={editKey(reviewingEdit)} edit={reviewingEdit} title={summary}
          checks={content.checks} note={note} reviewRange={reviewRange} checkIndex={checkIndex} onChooseCheck={onChooseCheck} /> : <>
          {cut && (cutBeforeTimeline
            ? <CutWordsLine key={editKey(reviewingEdit)} timeline={cutBeforeTimeline} media={media} range={cut.removed}
                length={lengthLabel(removedLength)} others={skippedInCard} showAfter={showCutResult && !visiting}
                fallbackNote={!visiting && noteLines === 0 && noteRow} />
            : <EditCardRow label="Cut"><p className="edit-card-what">{lengthLabel(removedLength)}</p></EditCardRow>)}
          {editDid?.before && <EditCardRow label="Before"><p className="edit-card-what" title={editDid.before}>{editDid.before}</p></EditCardRow>}
          {detail && <EditCardRow label={reviewingEdit.onlyCheck ? "Spot" : editDid ? "After" : "Edit"}>
            <p className="edit-card-what" title={detail}>{detail}</p>
          </EditCardRow>}
          {noteLines > 0 && noteRow}
          {hasChecks && <ReviewLine key={`check:${editKey(reviewingEdit)}`} checks={content.checks} reviewRange={reviewRange}
            note={noteLines > 0 ? undefined : note} checkIndex={checkIndex} onChooseCheck={onChooseCheck} />}
        </>}
      </div>
      {/* A moment of a pass's list is its edits together: the tag says how many, and names them on hover. */}
      {selectedMoment && <span className="edit-card-length is-kind" title={selectedMoment.members.map(e => e.label).join("\n")}>
        {selectedMoment.edits.length} edits</span>}
    </div>
    {/* A cut reads from the version before it. Until that arrives the mark stands alone and says the words are on their
        way, as a call's does. When it couldn't be read the passage offers to ask again, with why on hover. */}
    {scriptOpen && beforeCut && <div className="thread-passage">{cutBeforeTimeline
      ? <EditPassage key={editKey(reviewingEdit)} timeline={cutBeforeTimeline} media={media} range={beforeCut.removed} length={lengthLabel(removedLength)} others={otherCuts} />
      : <PassageWaiting length={lengthLabel(removedLength)} error={cutBeforeError} retry={onRetryCutBefore} />}</div>}
    {sourceOpen && <SourceRow key={sourceKey} sources={shownSources} />}
    {question && <ScarletAsks question={question} />}
    {/* The comparison and transcript follow the player. The decisions stay with the note. */}
    <div className="edit-card-controls">
      <ReviewTransport>
        {beforeCut ? <BeforeToggle key={cutSwitched ? `click-${cutTake}` : "sides"} on={appliedSide === "before"} flash={cutSwitched}
          shortcutActive={workspaceActive} disabled={!cutKey} toggle={() => onChooseCutSide(appliedSide === "after" ? "before" : "after")} />
          : !shownMarker && <span ref={setCompareHost} className="review-compare" />}
        {/* A cut's words open above this row, behind a small icon. An edit that isn't a cut has none. */}
        {scriptKey && <TranscriptLink open={scriptOpen} toggle={onToggleScript} />}
        {/* B-roll from the web says where it came from behind an icon in the same place. */}
        {sourceKey && <SourceLink open={sourceOpen} toggle={onToggleSource} />}
      </ReviewTransport>
      {/* While Scarlet waits on the editor's answer, nothing about this version is theirs to decide. */}
      {asking ? <CallStanding run={asking.run} answer={asking.answer} /> : <span className="edit-card-acts">
        {/* Only a pending to-do tucks Revise and Done into its menu. Close it when the open to-do changes. */}
        <ReviewActions key={shownMarker ? openEditKey : undefined}
          lead={onSentAdd && addTarget && <AddTodo key={`add ${openEditKey}`} projectId={projectId} thread={focusThread}
            target={addTarget} ask={todo?.text ?? reviewingEdit.todo} onPress={onPressAdd} onSent={onSentAdd} onFailed={onFailedAdd} />}
          revise={onRevise}
          beside={kept && <span className="edit-card-kept"><Icon name="check" size={11} />{shownMarker ? "Done" : "Kept"}</span>}
          approve={kept ? undefined : onKeep}
          approveLabel={shownMarker ? "Done" : "Keep"} approveKey={shownMarker ? "D" : "K"}
          reject={appliedTarget && rejectTarget && <RejectEdit key={`reject ${openEditKey}`} projectId={projectId} thread={focusThread}
            target={rejectTarget} edits={rejectedEdits} editsOn={appliedTarget.version} editsFrom={rejectedFrom} onEngine={onEngineReject} onSent={onSentReject} />} />
        {!shownMarker && <button type="button" className="btn btn-ghost edit-card-close" title="Close without changing the edit (Esc)" onClick={onClose}>Close</button>}
      </span>}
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
  const question = openCallBack && callRun?.state === "waiting_for_user" && callRun.question;
  const visiting = visit?.side === "before";
  const comparison = callWords && !conflict && approves(openCall) === "cut";
  const review = <EditCardRow label="Review">
    <EditNote key={callKey} text={openCall.unchecked ? openCall.reason : checkBody(openCall.reason)} unchecked={openCall.unchecked} oneLine />
  </EditCardRow>;
  return <section className={restored ? "edit-card is-call is-restored" : "edit-card is-call"} role="region" aria-label="Call">
    {/* A grey gap clicked: whose footage is playing, as on an applied cut's card. The lit icon is the way back. */}
    {visiting && <PlayingTakenOut at={visit.label} />}
    {(decideError || pass.error) && <p className="text-bad" role="alert">{decideError || pass.error}</p>}
    <div className="edit-card-bar">
      {/* Where the cut is in the video, the same as on its row in the chat and its tag in the box. */}
      <span className="edit-card-count">{callAt !== undefined ? `Cut ${callAt}` : "Cut"}</span>
      {callHistory.length > 0 && <EditVersion n={callHistory.length + 1}
        title={`v${callHistory.length}: ${callHistory.at(-1)!.reason ?? "Scarlet’s earlier version."}${callHistory.at(-1)!.note ? `\nYou: “${callHistory.at(-1)!.note}”` : ""}`} />}
      <div className="edit-card-text">
        {comparison && <CutWordsLine key={`what ${callKey}`} timeline={callWords.timeline} media={media} range={callWords.range}
          length={callLength} showAfter={!visiting} fallbackNote={!visiting && question && review} />}
        {(!comparison || !question) && review}
      </div>
    </div>
    {/* A call hasn't come out yet, so its words are marked in amber. When the pass's version couldn't be loaded there
        is nothing to read them on: the passage stops waiting and offers to ask again, as it does for the words. */}
    {callScriptOpen && <div className="thread-passage is-call">{callWords ? <>
      <EditPassage key={callKey} current={conflict} timeline={callWords.timeline} media={media} range={callWords.range} length={callLength} />
      {!conflict && <OtherTakes projectId={projectId} timeline={callWords.timeline} media={media} range={callWords.range} />}
    </> : <PassageWaiting length={callLength} error={placing ? stagedOnError : undefined} retry={onRetryStagedOn} />}</div>}
    {question && <ScarletAsks question={question} />}
    <div className="edit-card-controls">
      <ReviewTransport>
        {/* Until the cut is placed on the working cut there is nothing to play it on, as with an applied cut. */}
        <BeforeToggle key={listening.at === undefined && visit?.side !== "before" ? "sides" : `click-${listening.take}`} on={!conflict && listening.side === "before"} shortcutActive={workspaceActive} disabled={!heard || conflict}
          flash={!conflict && listening.side === "before" && (listening.at !== undefined || visit?.side === "before")} toggle={onToggleSide} />
        <TranscriptLink open={callScriptOpen} disabled={conflict && !heard} toggle={onToggleScript} />
      </ReviewTransport>
      {openCallBack ? <CallStanding run={callRun} answer={onAnswerCut} />
        : <CallActions adjusted={pass.adjustedCut?.index === openCall.index} choice={choice} proposes={approves(openCall)} disabled={deciding} decide={onDecide} revise={onRevise} />}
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
      <EditCardRow label="Proposal"><EditNote key={suggestionId} text={note} /></EditCardRow>
    </div>
    <div className="edit-card-controls">
      <ReviewTransport>
        <BeforeToggle on={side === "before"} shortcutActive={workspaceActive} toggle={onToggleSide} />
      </ReviewTransport>
      <span className="edit-card-acts">
        {/* While another change is applied this one waits its turn: it can still be revised or closed. */}
        <ReviewActions revise={onRevise} disabled={applyingShown} approvalDisabled={deciding} approveLabel={applyingShown ? "Applying…" : "Apply"} approve={onApply} />
      </span>
    </div>
  </section>;
}

/** An edit-free reply or stopped/failed request opens in the same review card above the timeline as other edits. */
export function ReplyCard({ title, time, note, status, mixes, onOpenMix, done, onReply, onDone }: {
  title: string;
  time?: number;
  note?: string;
  status?: "interrupted" | "failed";
  mixes?: readonly ResolvedCreatedMix[];
  onOpenMix?(branch: string): Promise<void> | void;
  done: boolean;
  onReply(): void;
  onDone?: () => void;
}) {
  return <section className="edit-card is-reply" role="region" aria-label={status ? "Request issue" : "Reply"}>
    <div className="edit-card-bar">
      <div className="edit-card-text">
        <div className="edit-card-heading edit-card-checks">
          <h2 className="edit-card-what" title={title}>{title}</h2>
          {status && <span className="edit-card-reply-status">{status === "interrupted" ? "Interrupted" : "Couldn’t finish"}</span>}
          {time !== undefined && <span className="edit-card-time">{checkSpan({ start: time, end: time })}</span>}
        </div>
        {note && <EditNote text={note} compact />}
      </div>
    </div>
    {!!mixes?.length && <CreatedMixLinks mixes={mixes} onOpen={onOpenMix} />}
    <div className="edit-card-controls">
      <span className="edit-card-acts">
        <ReviewActions
          revise={onReply}
          reviseLabel="Reply"
          beside={done && <span className="edit-card-kept"><Icon name="check" size={11} />Done</span>}
          approve={done ? undefined : onDone}
          approveLabel="Done"
          approveKey="D"
        />
      </span>
    </div>
  </section>;
}
