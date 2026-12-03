import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createStore } from "zustand";
import { useShallow } from "zustand/react/shallow";
import { useSearchParams } from "react-router-dom";
import { ChatRail } from "../../components/shell/ChatRail";
import { appliedReviewChange, makeTimeMap, timelineDuration, type Change, type CutAssessment, type Note, type TimeRange } from "@scarlet/timeline";
import { filterBranchReview, editRevisionCount, isAddRequest, isAsideTask, fullRenderContext, isProjectEditTask, isRejectRequest, mapSpotAcrossTimelines, matchesEdit, queueOrder, queueWaits, locatedSpot, requestText, steerTargets, taskSpotRange, threadEditList, type EditRef, type LearningDecision, type Task, type ThreadEdit } from "@scarlet/shared";
import { useReviewed, useRevising } from "../../components/review/threadEditState";
import { QueueTray, useRewordingHold } from "../../components/chat/QueueTray";
import { QueueInChat, type QueuedRequest } from "../../components/chat/QueueInChat";
import { recordEditReview, recordEditReviews } from "../../lib/editReviews";
import { forgetCalls, recordUndo, undoLast, type CallStep } from "../../lib/undo";
import { editKey, keepEdits, notYetKept } from "../../lib/keptEdits";
import { resumeRunChoice, useAgentAvailability } from "../../components/agent/AgentChip";
import type { AskedSubject, PausedAt } from "../../components/agent/Composer";
import { sameQuestionRange, type QuestionTimeline } from "../../components/agent/QuestionText";
import { useImportTranscription } from "../../components/media/TranscriptionAction";
import { Dropzone, useImportCount, useUploader } from "../../components/media/UploadDropzone";
import { MediaDrawer } from "../../components/media/MediaDrawer";
import { useVideoCachingActive } from "../../components/media/MediaMenuItems";
import { LearningsPanel, learningsToReview } from "../../components/review/LearningsPanel";
import { TransitionsPanel } from "../../components/review/TransitionsPanel";
import { usePlaybackCache } from "../../components/player/usePlaybackCache";
import { notifyMonitor } from "../../components/player/CaughtUp";
import { focusAround } from "../../components/player/SimpleProgress";
import { useCutReview, type SingleCutDrafts } from "../../components/review/useCutReview";
import { callToPrepare, editToPrepare, usePrepareReviewCuts, type PreparedCut, type CutToPrepare } from "../../components/review/usePrepareNextCut";
import { CutWordsLine } from "../../components/review/CutTranscript";
import { editDetail, editTransitionWord } from "../../lib/editDetail";
import { editSource } from "../../components/review/EditSource";
import { useReviewTimeline } from "../../components/review/useReviewTimeline";
import { ExportSheet } from "../../components/review/ExportVideo";
import { useThreadTimeline } from "../../components/review/useThreadTimeline";
import { Loading } from "../../components/ui/primitives";
import { api, errorMessage } from "../../lib/client";
import { appLog } from "../../lib/appLog";
import { clock as clockLabel, compactClockRange, lengthLabel, parseTimestamp, plural, preciseRange, distinctClock } from "../../lib/format";
import { buildDisplayClock, formatDisplayRange } from "../../lib/timelineDisplayClock";
import { listMoments, momentRange } from "../../lib/editMoments";
import { inListOrder, reviewStops, rowAfter, rowBeside, rowNext, rowPlace, rowsOfTab, stopsShown, tabShown, type ListOrder, type ReviewStop } from "../../lib/reviewTabs";
import { sectionStops } from "./beta/reviewTabsBeta";
import { editFocus, editKindWord } from "../../lib/editKind";
import { player } from "../../lib/player";
import { cutChange } from "../../lib/appliedCutPlayback";
import { cutViewBase } from "../../lib/cutViewBase";
import { usePlayerStore } from "../../stores/player";
import type { JoinClock } from "../../lib/joinClock";
import { buildThreads, firstCutDeliveries, isRecheck, isRedo, reuseThreads, revisionTarget, stagedCuts, type Thread } from "../../lib/threads";
import { runIsActive } from "../../lib/taskRun";
import { aboutOne, aimOf, lastAttempt, laterAttempts, notesStillAsked, redoWords, requestRoots, stagingTask, takenFromQueue, threadRuns, waitingToStart } from "../../lib/requestRuns";
import { callRevisions, decidedPassCalls, isOpenPass, keepGoesTo, noRevisions, openPass, passForYouOrder, passRevision, reviewCalls, revisedFrom, revisionCut, savedChoices,
  type Call, type CutChoice, type PassForYouItem } from "../../lib/passCalls";
import { callNow, carriedCall, carryingVersions, revisedCall } from "../../lib/carriedCuts";
import { canPreviewMedia } from "../../lib/upload";
import { useFileDragActive, useFileDropTarget, useSameItems } from "../../lib/uiHooks";
import { showingWorkingCut, takeUpLatest, useShownCut } from "../../stores/shownCut";
import { consumeBranchRename, consumePendingBranchSeek, registerCutTimeReader } from "../../stores/versionPlaces";
import { useAttachmentsStore } from "../../stores/attachments";
import { useProjectStore } from "../../stores/project";
import { messageTimestamps, type MessageClock } from "../../lib/messageTimestamps";
import { editTargetAt, insertInDraft, markedRangeOf, playheadPoints, pointOf, useUiStore, withMarkedRange, type AgentContext, type MarkedRange } from "../../stores/ui";
import { AimHostContext } from "../../components/review/AimRow";
import { CutPreview } from "../WatchPage";
import type { MarkedFrame } from "../../stores/pictureMarks";
import { reopenMarkedFrame } from "../../components/player/PictureMarks";
import { EditHoverContext, type TimelineDot, type TimelineGap } from "../../components/review/TimelineScrubber";
import { afterPlayerMount, aimedAtChange, approves, belongsTo, changeForEdit, firstKey, isWorking, noEdits, noop, shortTitle, stepsOver, tagOf,
  type ChatActions, type HoveredReviewRow, type Listening, type LocatedReview, type OpenList, type OpenPass, type Panel, type PassList, type ReportReviewMarkers } from "./types";
import { WorkspaceComposer } from "./WorkspaceComposer";
import { WorkspaceComposer as WorkspaceComposerBeta } from "./beta/WorkspaceComposerBeta";
import { SimpleHeader } from "./SimpleHeader";
import { AspectGlyph, versionDisplayName } from "../../components/shell/VersionSwitcher";
import { TRANSCRIPT_RAIL_MIN, TranscriptRail } from "./TranscriptRail";
import { NoteSavedNotice, NotesList, NotesModeHeader, notesByFile, type NoteNoticeState } from "./NotesMode";
import { savedRewording, saveRewording } from "./rewordingStorage";
import { savedCollapsed, savedDockList, savedOpenLists, saveCollapsed, saveDockList, saveOpenLists } from "./openListsStorage";
import { AppliedEditCard, CallCard, RejectedEditCard, SuggestionCard, UndoError } from "./ReviewCards";
import { ReviewDock } from "./ReviewDock";
import { REVIEW_RAIL_MIN, ReviewRail, sideRailWidth } from "./ReviewRail";
import { RailStore, ReviewRailContext, type RailRow, type RailSection, type UnifiedRailRow } from "./railStore";
import { runNow } from "../../lib/runNow";
import { useHandedOffModel } from "../../lib/workingModel";
import { ReviewDockContext, ReviewDockStore, stepInDock, type DockEntry } from "./reviewDockStore";
import { TimelineWorking } from "../../components/review/TimelineWorking";
import { Turn } from "./Turn";
import { Turn as TurnBeta } from "./beta/TurnBeta";
import { ChatSlotContext, ChatSlotStore } from "./beta/chatSlots";
import { fallbackRevisionTitle, revisionActionLabel, type RevisionTargetInfo } from "./beta/RevisionTargetHeader";
import { useCallListen } from "./useCallListen";
import { nextQuestionQueue, sameWaitingQuestion, type QuestionQueueState } from "./questionQueue";
import { useStableChatActions } from "./stableChatActions";
import { useAppliedCut, type AppliedCutSide, type StagedCall, type ThreadEditOf } from "./useAppliedCut";
import { useCutAdjust } from "./useCutAdjust";
import { useCallCardShortcuts, useCarryingFootage, useChatAutoFollow, useSuggestionPreview, useEditCardShortcuts, useLandingTracker, useOutsideClearMarkedRange, usePassCallNumbers, usePassChoices, useProjectBookmark, useRemoteWorkspaceSnapshot, useEscapeCloses, useUndoShortcut, useWatchedMomentAutoKeep } from "./workspaceHooks";
import "../../simple.css";
import "./beta/beta.css";

const narrow = window.matchMedia("(max-width: 767px)");
function subscribeWidth(update: () => void) {
  narrow.addEventListener("change", update);
  return () => narrow.removeEventListener("change", update);
}
/** A revision of a whole applied edit, aimed at the version it made, from its first place. */
function wholeEdit(change: Change): AgentContext {
  const range = change.ranges[0];
  return { changeId: change.id, version: change.appliedVersion ?? change.toVersion, time: range?.start ?? 0, end: range?.end,
    clipIds: [], label: "Revision" };
}
/** Plain label for a newly submitted spot/range request in Working, without repeating its leading timecode. */
function pendingSpotLabel(task: Task): string {
  const raw = requestText(task).trim();
  const stripped = raw.replace(/^\d+:\d{2}(?::\d{2})?(?:\.\d+)?(?:\s*[–-]\s*\d+:\d{2}(?::\d{2})?(?:\.\d+)?)?\s+/, "").trim();
  if (!stripped) return raw || "New edit";
  return `${stripped.charAt(0).toUpperCase()}${stripped.slice(1)}`;
}
/** The chat, until the user drags the divider: room for a conversation without crowding the video. */
const simpleRailWidth = (available: number) => Math.max(380, Math.min(480, available * 0.32));
/** The narrowest the chat stays usable at. */
const SIMPLE_RAIL_MIN = 320;
/** How long an edit just sent to Working stays highlighted there before clearing its selection in the beta layout. */
export const WORKING_HIGHLIGHT_MS = 3000;

/**
 * The workspace: speak or type an edit, then watch each change with Before and After.
 * Every request is in one conversation, oldest first. The player on the right shows whatever the chat points at.
 *
 * `beta` is the default three-column layout: the chat, a column of edits, then the player, scoped under
 * `[data-new-layout]`. The classic layout (Settings → General → "Classic workspace layout") keeps its lists in a dock
 * under the chat instead. The two share everything else; where they differ, `beta` says which way. It is fixed for a
 * mount: the caller keys on it.
 */
export function Workspace({ beta = false }: { beta?: boolean }) {
  const current = useProjectStore(useShallow(s => {
    if (!s.current) return null;
    const { id, project, changes, tasks, notes, timeline, media, renderSettingsRevision, reviewStatus, reviewError, headError } = s.current;
    return { id, project, changes, tasks, notes, timeline, media, renderSettingsRevision, reviewStatus, reviewError, headError };
  }))!;
  const { media } = current;
  const activeBranch = current.project.branch ?? "main";
  const scoped = useMemo(() => filterBranchReview({ changes: current.changes, tasks: current.tasks, notes: current.notes }, activeBranch),
    [current.changes, current.tasks, current.notes, activeBranch]);
  const tasks = useSameItems(scoped.tasks);
  const changes = useSameItems(scoped.changes);
  const notes = useSameItems(scoped.notes);
  // Transcription progress leaves the conversation's request list unchanged.
  const requestTasks = useSameItems(useMemo(() => tasks.filter(t => t.kind !== "transcribe"), [tasks]));
  // While the videos cache, an empty chat says the editor needn't wait for it to finish.
  const caching = useVideoCachingActive();
  // The working cut on screen. While the video plays, the saves a pass makes under it wait until it stops.
  const { head, timeline } = useShownCut();
  const fps = current.project.settings.fps;
  const approve = useProjectStore(s => s.approve);
  const setupOpen = useUiStore(s => s.agentSetupOpen);
  const openDraft = useUiStore(s => s.openDraft);
  const uploads = useUploader(current.id);
  const attachFiles = useAttachmentsStore(s => s.add);
  const dragActive = useFileDragActive();
  const { over: chatDropping, dropProps: chatDropProps } = useFileDropTarget(
    paths => attachFiles(current.id, paths.map(path => ({ path }))),
    files => attachFiles(current.id, Array.from(files)),
    { ignoreChildLeave: true },
  );
  const addPathsToMedia = (paths: string[]) => { void uploads.startPaths(paths); setPanel("media"); };
  const addFilesToMedia = (files: FileList) => { uploads.start(files); setPanel("media"); };
  // Files let go anywhere else in the workspace (the edits column, the Transcript, the chat's heading) are footage for
  // Media, as on the player: only the chat itself attaches them to the next message.
  const { over: workspaceDropping, dropProps: workspaceDropProps } = useFileDropTarget(
    paths => addPathsToMedia(paths), files => addFilesToMedia(files), { ignoreChildLeave: true });
  const importing = useImportCount(current.id);
  const importFailed = uploads.items.some(item => item.state === "error");
  // What the menu is marked for from Learnings; Media and Export bubble their own marks onto ⋯ inside SimpleHeader.
  const toLearn = useProjectStore(s => learningsToReview(s.current?.learnings));
  const { notice, local } = useImportTranscription();
  // A new project opens on Media, arriving as ?panel=media. It is read once and taken off the address, so a reload
  // or the way back doesn't open the drawer again.
  const [search, setSearch] = useSearchParams();
  // The rule a line in the chat opened Learnings at.
  const [learnFocus, setLearnFocus] = useState<string>();
  const [panel, setPanel] = useState<Panel>(() => (search.get("panel") === "media" ? "media" : null));
  const alphaTransitions = useUiStore(s => s.alphaFeatures.transitions);
  // The cut, edit or call that was open when Scarlet last closed arrives the same way, as ?open=, and is read once too.
  const [reopen, setReopen] = useState(() => search.get("open") ?? undefined);
  useEffect(() => {
    if (!search.has("panel") && !search.has("open")) return;
    const rest = new URLSearchParams(search);
    rest.delete("panel");
    rest.delete("open");
    setSearch(rest, { replace: true });
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  // What Scarlet opens again by itself at launch doesn't start playing: its card comes back with the video paused on
  // it, as if the editor had paused there. Anything the editor then does opens and plays as ever.
  const quietOpen = useRef(false);
  // Set synchronously while advancing after a revision submitted while paused: whichever edit or call opens
  // inside that move starts paused at its own start instead of auto-playing.
  const openingPaused = useRef(false);
  useEffect(() => {
    const byEditor = () => { quietOpen.current = false; };
    window.addEventListener("pointerdown", byEditor, true);
    window.addEventListener("keydown", byEditor, true);
    return () => { window.removeEventListener("pointerdown", byEditor, true); window.removeEventListener("keydown", byEditor, true); };
  }, []);

  const threadsBefore = useRef<Thread[]>(undefined);
  const threads = useMemo(() => {
    // A retry taken out of line before it began still belongs to its request, which then says it stopped. A
    // transcription is no request's: its progress ticks leave the requests (and their threads) as they were.
    const again = laterAttempts(requestTasks);
    // Threads that say what they said before stay the same objects, so their turns and memos keep what they have.
    return threadsBefore.current = reuseThreads(threadsBefore.current,
      buildThreads({ changes, tasks: requestTasks.filter(t => !takenFromQueue(t) || again.has(t.id)), notes: notesStillAsked(notes, requestTasks) }));
  }, [changes, requestTasks, notes]);
  const ordered = useMemo(() => [...threads].sort((a, b) => parseTimestamp(a.createdAt) - parseTimestamp(b.createdAt)), [threads]);
  const threadIds = useMemo(() => ordered.map(t => t.id), [ordered]);
  const { justLanded, landedAt } = useLandingTracker(changes, current.reviewStatus);

  // The fixed bottom review lists dock: merges Needs review / Working / Done (and untabbed See all) across requests so
  // edit lists stay fixed at the bottom above the message box while new messages flow above them.
  const [dock] = useState(() => new ReviewDockStore());
  const dockHasTabs = useSyncExternalStore(dock.subscribeHasTabs, dock.hasTabsSnapshot, dock.hasTabsSnapshot);
  const [dockList, setDockList] = useState<OpenList>(() => savedDockList(current.id));
  const dockListOf = useRef(current.id);
  useEffect(() => {
    if (beta) return;
    if (dockListOf.current === current.id) return saveDockList(current.id, dockList);
    dockListOf.current = current.id;
    setDockList(savedDockList(current.id));
  }, [current.id, dockList]);

  // Waiting questions stay in strict arrival (FIFO) order: newly arriving questions join the end
  // of the queue instead of displacing the question the editor is currently answering.
  const questionQueueRef = useRef<QuestionQueueState | undefined>(undefined);
  const { state: nextQuestionsState, questions } = nextQuestionQueue(
    questionQueueRef.current,
    `${current.id}\0${activeBranch}`,
    tasks,
    useProjectStore.getState().current?.taskEvents,
  );
  questionQueueRef.current = nextQuestionsState;
  // The request Scarlet is asking about: the question at the front of the line. With no cut or edit open, the next
  // message answers it.
  const asking = questions[0];
  const askThread = asking && threads.find(t => t.tasks.some(x => x.id === asking.id));
  // Opening an edit clears what the message box was aimed at, also when it is the edit already open. This asks for the
  // box to be aimed at what's open again.
  const [aimAgain, setAimAgain] = useState(0);
  // The request the editor went to, and an edit of it waiting to play once its markers load.
  const [focus, setFocus] = useState<{ threadId: string; changeId?: string; spot?: number; single?: boolean; paused?: boolean }>();
  // The list each request has open in the chat: every edit, or just the ones that need the editor. ↑ and ↓ read it.
  // They are kept across a restart, so the chat comes back as the editor left it.
  const [lists, setLists] = useState<Record<string, OpenList>>(() => savedOpenLists(current.id));
  const listsOf = useRef(current.id);
  useEffect(() => {
    if (listsOf.current === current.id) return saveOpenLists(current.id, lists);
    listsOf.current = current.id;
    setLists(savedOpenLists(current.id));
  }, [current.id, lists]);
  // The requests folded to their headings with the arrow at a heading's left, kept across a restart as the lists are.
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => savedCollapsed(current.id));
  const collapsedOf = useRef(current.id);
  useEffect(() => {
    if (beta) return;
    if (collapsedOf.current === current.id) return saveCollapsed(current.id, collapsed);
    collapsedOf.current = current.id;
    setCollapsed(savedCollapsed(current.id));
  }, [current.id, collapsed]);
  const collapse = useCallback((run: string) => setCollapsed(all => {
    const next = new Set(all);
    if (!next.delete(run)) next.add(run);
    return next;
  }), []);
  // A request whose cut or edit is opened is unfolded, so the row that says which one is open is in view.
  const unfold = useCallback((thread: Thread) => setCollapsed(all => {
    const runs = new Set(threadRuns(thread).map(run => run.root));
    return [...runs].some(run => all.has(run)) ? new Set([...all].filter(run => !runs.has(run))) : all;
  }), []);
  // The new layout's column of edits beside the chat is one unified list per section for the whole video (`rail`).
  // Working, at the column's foot, is open until the editor folds it, so what Scarlet has is in view; Done opens on a press.
  const [rail] = useState(() => new RailStore());
  const [chatSlots] = useState(() => new ChatSlotStore());
  useEffect(() => () => rail.dispose(), [rail]);
  const railVersion = useSyncExternalStore(rail.subscribe, rail.snapshot, rail.snapshot);
  const [railOpen, setRailOpen] = useState({ working: false, done: false, low: false });
  const [spotlight, setSpotlight] = useState<{ replyId: string; rows: ReadonlySet<string> }>();
  const spotlightRef = useRef(spotlight);
  spotlightRef.current = spotlight;
  const clearSpotlight = () => {
    if (!spotlightRef.current) return;
    spotlightRef.current = undefined;
    setSpotlight(undefined);
  };
  const clearSpotlightIfOutside = (row?: UnifiedRailRow) => {
    if (!row || !spotlightRef.current?.rows.has(row.key)) clearSpotlight();
  };
  // Timeline section the editor jumped to from Scarlet's question (zoomed & highlighted in amber while inspecting).
  const [questionSpot, setQuestionSpot] = useState<{ taskId: string; threadId: string; range: TimeRange; take: number }>();
  const pinnedQuestionTask = questionSpot
    ? questions.find(t => t.id === questionSpot.taskId)
    : undefined;
  const pinnedQuestionThread = pinnedQuestionTask
    ? threads.find(t => t.id === questionSpot!.threadId) ?? threads.find(t => t.tasks.some(x => x.id === pinnedQuestionTask.id))
    : undefined;
  useEffect(() => {
    if (questionSpot && !pinnedQuestionTask) setQuestionSpot(undefined);
  }, [questionSpot, pinnedQuestionTask]);
  // Stable key of an open edit or call just sent to Working so its highlight clears itself after a few seconds in beta.
  const [autoClearWorking, setAutoClearWorking] = useState<{ key: string; seq: number }>();
  // Newly submitted localized spot/range request highlighted in Working and on the timeline without shifting the view.
  const [selectedPendingSpot, setSelectedPendingSpot] = useState<{ taskId: string; keepView: boolean; openCount: number }>();
  const closedForPendingSpot = useRef(false);
  const pendingRequests = useMemo(() => {
    const out: { task: Task; range: TimeRange & { version?: string } }[] = [];
    for (const t of requestTasks) {
      if (!isProjectEditTask(t) || t.createdBy.type !== "human") continue;
      if (t.state !== "queued" && t.state !== "claimed" && t.state !== "running") continue;
      if (t.changeIds.length > 0) continue;
      const range = locatedSpot(t);
      if (range) out.push({ task: t, range });
    }
    return out;
  }, [requestTasks]);
  useEffect(() => {
    if (!selectedPendingSpot) return;
    const inList = pendingRequests.some(item => item.task.id === selectedPendingSpot.taskId
      || (item.task.resumeRootId && item.task.resumeRootId === selectedPendingSpot.taskId));
    if (!inList) setSelectedPendingSpot(undefined);
  }, [selectedPendingSpot, pendingRequests]);
  if (beta) {
    rail.setLowOpen(railOpen.low);
    rail.setDoneOpen(railOpen.done);
  }
  const railView = rail.view();
  const railWorkingCount = railView.display.working;
  const railDoneCount = railView.display.done;
  const railLowCount = railView.optional + railView.display.sections.low.length;
  const railHasCardActionWorking = railView.display.hasCardActionWorking;
  const compact = useSyncExternalStore(subscribeWidth, () => narrow.matches);
  const cardActionsInRail = beta && !compact;
  // Remember if the editor manually folded Working during the current batch, so auto-opening for card clicks doesn't fight them.
  const workingFoldedByUser = useRef(false);
  useEffect(() => {
    if (railWorkingCount === 0 && pendingRequests.length === 0) workingFoldedByUser.current = false;
  }, [railWorkingCount, pendingRequests.length, current.id]);
  useEffect(() => {
    if (cardActionsInRail && railHasCardActionWorking && !workingFoldedByUser.current && !railOpen.working) {
      setRailOpen(was => was.working ? was : { ...was, working: true });
    }
  }, [cardActionsInRail, railHasCardActionWorking, railOpen.working]);
  useEffect(() => {
    const workingEmpty = railWorkingCount === 0 && pendingRequests.length === 0;
    setRailOpen(was => (was.working && workingEmpty) || (was.done && railDoneCount === 0) || (was.low && railLowCount === 0)
      ? { ...was, ...(workingEmpty && { working: false }), ...(railDoneCount === 0 && { done: false }), ...(railLowCount === 0 && { low: false }) }
      : was);
  }, [railWorkingCount, pendingRequests.length, railDoneCount, railLowCount]);
  // One list of every edit is open at a time, so two "Hide" links never stand for one timeline: opening another
  // request's closes it. The list of what needs the editor is a review list, and leaves the others as they are.
  // Each request's pair stays the same object until its open list changes, and its setter is always the same one, so
  // a redraw of the workspace doesn't draw every request again.
  const listsNow = useRef(lists);
  listsNow.current = lists;
  const [listPairs] = useState(() => new Map<string, PassList>());
  const listOf = (threadId: string): PassList => {
    const open = lists[threadId];
    const held = listPairs.get(threadId);
    if (held && held[0] === open) return held;
    const setOpen: PassList[1] = held?.[1] ?? (next => {
      // In the new layout a row that is with Scarlet or decided is under Working or Done: going to it opens that part
      // of the column.
      if (beta) {
        const to = typeof next === "function" ? next(listsNow.current[threadId]) : next;
        if (to === "working" || to === "done") setRailOpen(was => was[to] ? was : { ...was, [to]: true });
      }
      setLists(all => {
        const open = typeof next === "function" ? next(all[threadId]) : next;
        if (open === all[threadId]) return all;
        const others = open !== "all" ? all : Object.fromEntries(Object.entries(all).filter(([, list]) => list !== "all"));
        return { ...others, [threadId]: open };
      });
    });
    const pair: PassList = [open, setOpen];
    listPairs.set(threadId, pair);
    return pair;
  };
  // The pass whose full list is open in the chat, and the row the pointer is over there.
  const [openList, setOpenList] = useState<string>();
  // The request whose own row opened an edit, and which edit. Moving to another edit leaves it behind.
  const [openedFrom, setOpenedFrom] = useState<{ run: string; ref: EditRef }>();
  const [hoveredEdit] = useState(() => createStore<number | undefined>(() => undefined));
  const [hoveredRow] = useState(() => createStore<HoveredReviewRow | undefined>(() => undefined));
  // The request whose band the editor pressed in the chat, to see its edits on the timeline. The latest request takes the
  // timeline back when it is new or applies an edit. A second press on the picked band, or Esc, lets go (null), and
  // then the timeline marks every request's edits until the editor presses a band or the latest request moves on.
  const [picked, setPicked] = useState<string | null>();
  // Counts the presses on a band, each of which shows the whole timeline.
  const [fitTimeline, setFitTimeline] = useState(0);
  // The request whose edits the timeline numbers when nothing is open: the one picked, else the latest, unless the
  // editor took them off. The new layout picks none: the timeline shows every Needs review dot plus what is open.
  const marked = beta || picked === null ? undefined : threads.find(t => t.id === picked) ?? ordered.at(-1);
  // The timeline is on the request the editor went to: an edit they opened, or a pass's full list. Otherwise it is on the
  // request picked in the chat, else the latest, so that request's edits are marked from the start.
  const focusThread = threads.find(t => t.id === focus?.threadId) ?? marked;
  const firstCuts = useMemo(() => focusThread && firstCutDeliveries(focusThread), [focusThread]);
  // The request's own edits and the ones it flagged that another request made.
  const focusChanges = useMemo(() => [...focusThread?.changes ?? [], ...focusThread?.flagged ?? []], [focusThread]);
  // A proposal Scarlet is waiting on. A dialogue pass waits where it is until its calls are made; a suggestion opens in
  // the card on the timeline when its line is pressed. Neither stands in for the other: a suggestion that plays
  // leaves the pass its calls, its block and its place above the message box (2026-11-08: they went until Esc).
  const [reviewId, setReviewId] = useState<string>();
  const pendingPass = useMemo(() => ordered.map(t => openPass(t, tasks)).findLast(c => !!c), [ordered, tasks]);
  const played = changes.find(c => c.id === reviewId && c.state === "ready");
  const livePass = played && isOpenPass(played, tasks) ? played : pendingPass;
  // The call open on the card, by the pass it was opened on. `listening` follows it onto each new part of the pass.
  const [listenedTo, setListening] = useState<Listening>();
  // While a call plays, the part of the pass it plays on holds, as the working cut on screen does (`useShownCut`). A pass
  // that's still running saves a part every few hundred milliseconds, each a new proposal on the newest working cut, and
  // following each put up a new player before the last had played a frame. Once the video stops, the call goes onto the
  // newest part, as it does whenever a part arrives while it's paused.
  const passPlaying = usePlayerStore(s => !!listenedTo && s.playing);
  const heldPass = useRef<Change>(undefined);
  const held = heldPass.current;
  const holdPass = passPlaying && !!livePass && !!held && held.id !== livePass.id && held.fromVersion === head &&
    !!threads.find(t => t.changes.some(c => c.id === livePass.id))?.changes.some(c => c.id === held.id);
  if (!holdPass) heldPass.current = livePass;
  const pass = holdPass ? held : livePass;
  const passThread = pass && threads.find(t => t.changes.some(c => c.id === pass.id));
  const passFocused = !!firstCuts?.size || (!!passThread && passThread.id === focusThread?.id);
  const threadTimeline = useThreadTimeline(current.id, head, focusThread, firstCuts, passFocused);
  const chooseEdit = useRef(threadTimeline.choose);
  chooseEdit.current = threadTimeline.choose;
  useEffect(() => {
    if (!focus?.changeId || threadTimeline.threadId !== focus.threadId || threadTimeline.loading) return;
    // A rejected edit's row opens it too: it is looked for after the edits that are in the video.
    const edit = focus.spot !== undefined
      ? [...threadTimeline.edits, ...threadTimeline.rejected].find(e => matchesEdit(e, { changeId: focus.changeId!, spot: focus.spot! }))
      : threadTimeline.edits.find(e => belongsTo(e, { id: focus.changeId } as Change));
    if (edit) { chooseEdit.current(edit, "chat", focus.single, focus.paused); setAimAgain(n => n + 1); }
    setFocus({ threadId: focus.threadId });
  }, [focus, threadTimeline.edits, threadTimeline.rejected, threadTimeline.loading, threadTimeline.threadId]);

  // One cut of the pass is being revised. Its other calls stay open; the revision carries them.
  const revision = pass && passRevision(pass, tasks);
  const cutReview = useCutReview(pass?.id);
  const suggestion = played !== pass ? played : undefined;
  const suggestionThread = suggestion && threads.find(t => t.changes.some(c => c.id === suggestion.id));
  const viewed = useMemo(() => suggestion && appliedReviewChange(suggestion), [suggestion]);
  const [side, setSide] = useState<"before" | "after">("after");
  // A suggestion can change several places. The player is on one of them at a time, starting with the first.
  const [place, setPlace] = useState(0);
  useEffect(() => { setSide("after"); setPlace(0); }, [reviewId]);
  const { places, shownPlace, savedBefore: suggestionAsReviewed, draftVersion, draft, draftFailed, retryDraft } =
    useSuggestionPreview(current.id, viewed, side, place, head, timeline, fps);
  // The editor's presses on a suggestion's line in the chat, counted: each plays it. A card that comes back by itself,
  // after an apply the engine refused, comes back paused.
  const [reviewPlays, setReviewPlays] = useState(0);
  const closeReview = () => { clearSpotlight(); setQuestionSpot(undefined); player.pause(); setReviewId(undefined); setListening(undefined); };
  // What the editor is on now: the change whose call or suggestion is open, or something that is no change waiting on
  // them (`other`): an applied edit's card, a clip from Media.
  const onScreen = useRef<{ other: boolean; change?: string }>({ other: false });
  // The passes already applied, or set to go in, without the editor pressing anything: each is tried once.
  const autoApplied = useRef(new Set<string>());

  // Why a call or the pass didn't go through reads with the pass; why the suggestion didn't, on its card.
  const [decideError, setDecideError] = useState("");
  const [stripError, setStripError] = useState("");
  // Keep or Cut for each staged cut. Undecided ones follow Scarlet: once it has assessed the pass,
  // footage stays unless it said cut. Without assessments every proposed cut applies.
  const { unsaved, choicesOf, applyWhenDone, saveChoices: persistChoices } = usePassChoices(setDecideError);
  // A pass interrupted when Scarlet quit carries on under a new task. One with a cut revised belongs to that revision's
  // task, which leads back to the run that staged it: that run says whether the pass is still being worked on or
  // stopped early, and it is the request that holds the place above the message box.
  const passTask = pass && lastAttempt(stagingTask(pass, changes, tasks), tasks);
  // The request that made this version of the pass. For a pass with a cut revised that is the revision, which checks
  // its new cut after staging it and says what it found. Until it ends the pass is still Scarlet's: the last call
  // schedules it, and the engine applies it when that request finishes or asks the editor about the cut instead
  // (2026-11-09: the last call applied the pass over a revision still at work, and its verdict was refused as stale).
  const passMaker = pass && lastAttempt(tasks.find(t => t.id === pass.taskId), tasks);
  const passRunning = (!!passTask && runIsActive(passTask)) || (!!passMaker && runIsActive(passMaker));
  // A pass whose run is over, finished or stopped early, left the staged cuts it never checked to the editor. One still
  // running, or carrying on, will check them.
  const passOver = passTask?.state === "done" || passTask?.state === "failed" || passTask?.state === "cancelled";
  const saveChoices = (change: Change, calls: Record<number, CutChoice>, apply?: boolean) => persistChoices(change, calls, passRunning, apply);
  // Revising one cut replaces the pass. Calls already made on its other cuts carry over.
  useEffect(() => {
    const task = pass && !pass.cutChoices?.length && !unsaved[pass.id] ? tasks.find(t => t.id === pass.taskId) : undefined;
    const { changeId: from, cutIndex } = task?.kind === "revise" ? task.context : {};
    const previous = from && changes.find(c => c.id === from);
    if (!pass || !previous || cutIndex === undefined) return;
    const { [cutIndex]: _revised, ...kept } = choicesOf(previous);
    if (Object.keys(kept).length) void saveChoices(pass, kept);
  }, [pass?.id, tasks]); // eslint-disable-line react-hooks/exhaustive-deps
  const carrying = useMemo(() => {
    const versions = new Set(carryingVersions(pass, passThread?.changes ?? [], changes));
    for (const { range } of pendingRequests) {
      if (range.version && range.version !== "head" && range.version !== timeline?.version) versions.add(range.version);
    }
    if (pendingRequests.length) {
      const activeRuns = new Set(tasks.filter(t => t.state === "claimed" || t.state === "running" || t.state === "waiting_for_user").map(t => t.resumeRootId ?? t.id));
      for (const task of tasks) {
        if (!activeRuns.has(task.resumeRootId ?? task.id)) continue;
        for (const id of task.changeIds ?? []) {
          const v = changes.find(c => c.id === id)?.toVersion;
          if (v && v !== "head" && v !== timeline?.version) versions.add(v);
        }
      }
      for (const change of changes) {
        if (!change.taskId || !change.toVersion || change.toVersion === timeline?.version) continue;
        const maker = tasks.find(t => t.id === change.taskId);
        if (maker && activeRuns.has(maker.resumeRootId ?? maker.id)) versions.add(change.toVersion);
      }
    }
    return [...versions];
  }, [pass, passThread, changes, pendingRequests, tasks, timeline?.version]);
  const footage = useCarryingFootage(current.id, timeline, carrying, fps);
  const queueMapSpot = useMemo(
    () => mapSpotAcrossTimelines(v => v === timeline?.version ? timeline : footage.at(v), fps),
    [timeline, footage, fps],
  );
  // Tasks retain the clock they were submitted on. A concurrent edit can move or remove that footage.
  const pendingSpotTasks = useMemo(() => {
    const maps = new Map<string, ReturnType<typeof makeTimeMap>>();
    return pendingRequests.map(({ task, range: original }) => {
      const { version } = original;
      if (!version || version === "head" || version === timeline?.version) return { task, original, range: original };
      const from = footage.at(version);
      if (!from || !timeline) return { task, original, range: undefined };
      const map = maps.get(version) ?? makeTimeMap(from, timeline, fps);
      maps.set(version, map);
      const start = map(original.start, "right") ?? map(original.start, "left");
      const end = original.start === original.end ? start : map(original.end, "left") ?? map(original.end, "right");
      const range = start !== null && end !== null && start <= end ? { start, end } : undefined;
      return { task, original, range };
    });
  }, [pendingRequests, timeline, footage, fps]);
  const activePendingSpot = useMemo(() => {
    if (!selectedPendingSpot) return undefined;
    const match = pendingSpotTasks.find(item => item.task.id === selectedPendingSpot.taskId
      || (item.task.resumeRootId && item.task.resumeRootId === selectedPendingSpot.taskId));
    return match?.range ? { task: match.task, range: match.range, keepView: selectedPendingSpot.keepView, openCount: selectedPendingSpot.openCount } : undefined;
  }, [selectedPendingSpot, pendingSpotTasks]);
  const passIndex = (task: Task) => pass && callNow(pass, revisionCut(task), passThread?.changes ?? [], changes, tasks, footage);
  const revisingIndex = revision && passIndex(revision);
  // A scoped revision can save the same cut several times before it finishes. Show the version the editor sent
  // back through those saves, including after reloading the project. Calls on its siblings use the live proposal.
  const revisionInput = useMemo(() => {
    if (!pass || !passThread || !passMaker || !runIsActive(passMaker) || passMaker.context.cutIndex === undefined) return;
    const named = changes.find(c => c.id === passMaker.context.changeId);
    if (!named || named.id === pass.id) return;
    const previous = revisedFrom(pass, passMaker, passThread.changes).previous ?? named;
    const namedOrder = named.cutAssessments?.find(a => a.index === passMaker.context.cutIndex)?.askOrder;
    const current = namedOrder && pass.cutAssessments?.find(a => a.askOrder === namedOrder);
    const index = callNow(previous, passMaker.context, passThread.changes, changes, tasks, footage);
    const activeIndex = current ? current.index : passIndex(passMaker) ?? index;
    if (index === undefined || activeIndex === undefined) return;
    const cuts = stagedCuts(previous).map(removed => ({ removed }));
    const call = reviewCalls(previous, cuts, passOver).find(c => c.index === index);
    if (call) return { call, index: activeIndex, previous };
  }, [passMaker, pass, passThread, changes, tasks, passOver, footage]); // eslint-disable-line react-hooks/exhaustive-deps
  // A revision sent while the pass still runs can't replace it yet, so it waits in the queue as a request about one cut.
  // That call waits on Scarlet now, not on the editor, just like the cut being revised.
  // For each such cut, the request on it: the one Scarlet has started, else the first one waiting.
  const cutRuns = new Map<number, Task>();
  if (pass) for (const t of tasks) {
    if (!runIsActive(t) || (!t.cutConflict && (t.id === pass.taskId || t.id === passTask?.id))) continue;
    const index = passIndex(t);
    if (index === undefined) continue;
    const had = cutRuns.get(index);
    if (!had || (had.state === "queued" && t.state !== "queued")) cutRuns.set(index, t);
  }
  if (revision && revisingIndex !== undefined && cutRuns.get(revisingIndex)?.state !== "running") cutRuns.set(revisingIndex, revision);
  if (revisionInput && passMaker) cutRuns.set(revisionInput.index, passMaker);
  // A pass that saves its next part, or gets one cut revised, comes back as a new proposal. The listen is on its cut
  // there from the first render, so its card stays on the page with its script, note and picker as they were. A listen
  // whose cut is gone from the pass is over.
  const listening = useMemo(() => {
    if (!listenedTo || !pass) return listenedTo;
    if (revisionInput && ((listenedTo.changeId === revisionInput.previous.id && listenedTo.index === revisionInput.call.index) ||
        (listenedTo.changeId === pass.id && listenedTo.index === revisionInput.index))) {
      return { ...listenedTo, changeId: pass.id, index: revisionInput.index, cut: revisionInput.call };
    }
    if (listenedTo.changeId === pass.id) return listenedTo;
    if (!passThread?.changes.some(c => c.id === listenedTo.changeId)) return undefined;
    // A call that was sent back and is open when its new version arrives stays open, on that version.
    const carried = carriedCall(pass, listenedTo, changes, tasks, footage) ?? revisedCall(pass, listenedTo, passThread.changes, changes, tasks, footage);
    return carried && { ...listenedTo, changeId: pass.id, ...carried };
  }, [listenedTo, pass, passThread, changes, tasks, footage, revisionInput]);
  const cutDuration = useMemo(() => timeline && timelineDuration(timeline), [timeline]);
  // The timeline zooms to the place the player is on, as it does to any edit that opens, with the suggestion's band on it.
  const placeOnScreen = places[shownPlace];
  const suggestionLine = placeOnScreen && focusAround(placeOnScreen, draft ? timelineDuration(draft) : cutDuration ?? 0, undefined, { undecided: true });
  // The version an applied cut's After plays: the one its change made, or the video as it runs now once anything
  // has changed it since. An undone cut, whose version before it is the video now, keeps its own.
  const afterOf = (made: { version: string; removed?: TimeRange[] } | undefined, before: string | undefined) =>
    made && head && made.version !== head && before !== head ? { version: head, removed: undefined } : made;
  const editPlaybackKey = (edit: ThreadEdit, after?: string, base?: string) => JSON.stringify([current.id, firstKey(edit), edit.beforeCut?.version, after,
    edit.beforeCut?.removed.start, edit.beforeCut?.removed.end, base]);
  // The earlier version an applied cut opens on, so the cuts earlier batches made round it show too (`cutViewBase`).
  const viewBaseOf = (edit: ThreadEdit, thread: Thread | undefined, edits: readonly ThreadEdit[]) => thread && cutViewBase(edit, edits, e => {
    const made = Date.parse(cutChange(e, thread.changes)?.createdAt ?? "");
    return Number.isFinite(made) ? made : NaN;
  }, head ?? undefined);
  // Cuts are prepared and drafted on the working cut on screen: one saved under a playing listen waits with it, so the
  // listen's own version isn't thrown away and asked for again with each save.
  const shownProject = useMemo(() => head && head !== current.project.head ? { ...current.project, head } : current.project, [current.project, head]);
  const reviewContext = useMemo(() => fullRenderContext(shownProject), [shownProject]);
  const draftCache = useMemo<SingleCutDrafts>(() => new Map(),
    [reviewContext, pass?.id, pass?.toVersion, current.renderSettingsRevision]);
  const preparedCandidates = useMemo(() => new Map<string, PreparedCut>(), [draftCache]);
  const {
    returningCall, review, liveReview, passRemovals, listenRemovals, callSiblings, stagedOn, toWorkingCut, placing, placeCut, placed,
    overrideForCall, cutOverride, rechecking, conflict, answeringCut, versionBefore, callPlaybackKey, beforeVersion, preparedCall, savedBefore,
    callTimeline, callDuration, pinnedCallVersion, versionAfter, savedAfter, needsSingleCut, single, heard, audition, listenJoined,
    listedPassEdits, rejectedPassEdits, locatedPassEdits, callView, visit, viewAudition, viewJoined, playedAudition, callViewNow,
    listenCache, openingJoin, listenSide, hearGapInCall, listenFrom,
  } = useCallListen({ current, pass, passThread, revisionInput, listening, setListening, cutReview, cutRuns, head, timeline, fps,
    focusThread, threadTimeline, draftCache, preparedCandidates, quietOpen });
  const beforeAt = side === "before" && (!draftVersion || draft) ? places[shownPlace]?.start : undefined;
  useLayoutEffect(() => { if (beforeAt !== undefined) player.seek(Math.max(0, beforeAt - 1), true); }, [beforeAt, draftVersion, head, suggestion?.id]);

  const hasCut = !!head && !!cutDuration;
  const workingCache = usePlaybackCache(current.project, {
    version: hasCut && timeline?.version === head ? timeline.version : undefined,
    automatic: true, settingsRevision: current.renderSettingsRevision,
  });
  // A clip chosen in Media plays here. Before there is a cut, show the footage that came in.
  const [sourceChoice, setSourceChoice] = useState({ id: "", play: false });
  // Playing a clip from Media starts it once. It isn't a standing order: once the clip plays, a pause holds when its
  // saved file takes over from the stream, and when Media, History or Export opens and closes over it.
  useEffect(() => {
    if (!sourceChoice.play) return;
    return usePlayerStore.subscribe((now, was) => { if (now.playing && !was.playing) setSourceChoice(c => c.play ? { ...c, play: false } : c); });
  }, [sourceChoice.play]);
  const previewable = media.filter(canPreviewMedia);
  const chosenSource = previewable.find(m => m.id === sourceChoice.id);
  const source = draftVersion ? undefined : chosenSource
    ?? (hasCut ? undefined : previewable.find(m => m.kind === "video" && m.status !== "failed") ?? previewable[0]);
  // A project's first version is the video that loaded in it, so Versions is there from then on, before any edit, and
  // over the footage shown before there is a cut. A clip chosen in Media isn't a version.
  const videoLoaded = media.some(m => m.kind === "video" && (m.status ?? "ready") === "ready");
  const versionsShown = (!source || source !== chosenSource) && (!!current.project.head || videoLoaded);
  const [transcript, setTranscript] = useState(false);
  const [menuError, setMenuError] = useState("");
  const menuSays = toLearn > 0 ? `${plural(toLearn, "rule")} to review in Learnings` : "";
  // A clip from Media and the cut each keep their own place: the clip opens at its start, not at the cut's time on
  // it, and going back returns the cut to where it was left.
  const cutPlace = useRef<number>(undefined);
  function previewSource(id: string, play: boolean) {
    clearSpotlight();
    setQuestionSpot(undefined);
    player.pause();
    // With an applied cut open the player is on the version before it, and its time isn't one on the working cut.
    // The place to come back to is that cut's join, where closing it goes.
    if (!chosenSource) cutPlace.current = cutKey ? shownAt : usePlayerStore.getState().time;
    usePlayerStore.getState().setTime(0);
    setReviewId(undefined);
    setListening(undefined);
    setSelectedPendingSpot(undefined);
    threadTimeline.clear();
    setSourceChoice({ id, play });
    setPanel(null);
    if (source?.id === id) {
      player.seek(0);
      if (play) player.play();
    }
  }
  const backToVideo = () => {
    player.pause();
    if (chosenSource) usePlayerStore.getState().setTime(cutPlace.current ?? 0);
    cutPlace.current = undefined;
    setSourceChoice({ id: "", play: false });
  };
  // Notes mode (the new layout): a raw file the editor picked is on the player, and what they write or say is saved as a
  // note on it for Scarlet to read when they ask for an edit. A file is opened from Media, and its heading names it.
  const notesMode = beta && !!chosenSource && source === chosenSource;
  const fileNotes = useMemo(() => notesByFile(current.notes), [current.notes]);
  // The tag's × sends the message being written as an edit instead, until it is sent or another file is picked.
  const [noteAsEdit, setNoteAsEdit] = useState<boolean | Note>(false);
  useEffect(() => { setNoteAsEdit(false); setNoteSaved(undefined); }, [current.id, activeBranch, chosenSource?.id]);
  const [noteSaved, setNoteSaved] = useState<NoteNoticeState>();

  // Reply and Answer aim the box at one request. Sending clears it. Scarlet's own work in that request doesn't:
  // a run that resumes or asks a question while the editor types leaves their message aimed where it was.
  const [replyTo, setReplyTo] = useState<string>();
  const [replyQuestion, setReplyQuestion] = useState<Task>();
  const replyThread = threads.find(t => t.id === replyTo);
  const replyGone = !!replyTo && !replyThread;
  // Words chosen in the transcript that just took the box off a call to start a new edit: they are the message's, even
  // before anything is typed, so the move they made doesn't take them off again.
  const askedWords = useRef<AgentContext | undefined>(undefined);
  // Words chosen in the passage of the call that's open, which the box is aimed at as that call's revision.
  const wordsInCall = useRef<AgentContext | undefined>(undefined);
  // The box may already have moved on to another request by the time this runs: only an aim still on the missing one goes.
  useEffect(() => {
    if (!replyGone) return;
    setReplyTo(aimed => aimed === replyTo ? undefined : aimed);
    setReplyQuestion(undefined);
  }, [replyGone]); // eslint-disable-line react-hooks/exhaustive-deps
  useLayoutEffect(() => {
    openDraft(current.id, replyTo);
    // A point picked on the timeline, or words chosen in the transcript, are for the message written then. An empty
    // box doesn't come back still aimed at them.
    const box = useUiStore.getState();
    const aimed = box.agentContext;
    const asked = askedWords.current;
    askedWords.current = undefined;
    if (!replyTo && !box.agentDraft.trim() && aimed && aimed !== "whole" && !aimed.changeId && !aimed.markedRange && aimed !== asked) box.setAgentContext(null);
  }, [current.id, replyTo, openDraft]);
  // What the next message revises: one cut, one edit, or the whole request. Shown above the box.
  const [targetLabel, setTargetLabel] = useState<string>();
  const agentContext = useUiStore(s => replyTo ? s.agentContext : undefined);
  useEffect(() => { if (!replyTo) setTargetLabel(undefined); }, [replyTo]);
  // Each time the editor aims the box. A message that lands clears the aim it was sent under, never one made since.
  // Every aim renders the page, also one that changes nothing else, so the box always holds the count it is sent under.
  const aims = useRef(0);
  const [, renderForAim] = useState(0);
  const countAim = () => renderForAim(++aims.current);
  // Whether the box's aim was made for a cut, an edit or a suggestion that was open. Such an aim goes when that closes.
  // One the editor made on a whole request (the whole pass, an answer) stays until the chat moves on.
  const aimForItem = useRef(false);
  const itemIsOpen = useRef(false);
  /** The aim Backspace or the tag's × just took off the box, which ⌘Z puts back. */
  const tagTakenOff = useRef<{ aim: number; restore(): void }>(undefined);
  /**
   * The open cut, edit, or waiting question whose bar the editor explicitly dismissed (× or Backspace).
   * Sending a new edit or background updates on that same open item won't put the bar back until the
   * editor picks another revision, clicks this one again, or presses Revise / Answer / ⌘Z.
   */
  const dismissedAim = useRef<string | undefined>(undefined);
  /** Aim the message box at one cut, one edit or a whole proposal of a request, as the editor asked. */
  function aimAt(thread: Thread, target: AgentContext, label: string) {
    dismissedAim.current = undefined;
    aimForItem.current = itemIsOpen.current;
    countAim();
    openDraft(current.id, thread.id);
    setReplyTo(thread.id);
    setReplyQuestion(undefined);
    setTargetLabel(label);
    useUiStore.getState().setAgentContext(target);
  }
  function startRevision(thread: Thread, target: AgentContext, label: string) {
    // A message being spoken is in the box until it is out. Aiming the box builds it again, which would drop the
    // recording without a word: Revise waits, as the tag's × does.
    if (useUiStore.getState().speaking) return;
    player.pause(true);
    aimAt(thread, target, label);
    useUiStore.getState().focusComposer();
  }
  /**
   * What a revision of one staged cut is aimed at, and how the line above the box names it. The aim is on the pass's
   * version, where the cut is staged. The line names the cut by its time on the working cut, as the label on the video
   * and its dot do.
   */
  const cutTarget = (change: Change, index: number, cut: TimeRange) => {
    const override = change.cutEdits?.find(c => c.index === index);
    if (override) cut = override.range;
    const target: AgentContext = { changeId: change.id, version: override?.version ?? change.fromVersion, time: cut.start, end: cut.end, clipIds: [], cutIndex: index,
      label: `Cut at ${clockLabel(cut.start)}` };
    return { target, label: `the cut at ${clockLabel((override ? cut : placeCut(cut) ?? cut).start)}` };
  };
  /** Revise is about what's in the player: the suggestion on its card, else the call that's open. */
  function reviseReview() {
    if (suggestion) {
      const range = viewed?.ranges[shownPlace];
      if (suggestionThread) startRevision(suggestionThread, { changeId: suggestion.id, version: viewed?.toVersion ?? suggestion.toVersion, time: range?.start ?? 0, end: range?.end,
        clipIds: [], label: "Suggestion" }, "this suggestion");
      return;
    }
    if (!pass || !passThread) return;
    if (listening?.changeId === pass.id) {
      const { target, label } = cutTarget(pass, listening.index, listening.cut);
      return startRevision(passThread, target, label);
    }
    startRevision(passThread, { changeId: pass.id, version: pass.fromVersion, time: 0, clipIds: [], label: "Whole pass" }, "the whole dialogue pass");
  }
  // When the pass comes back as a new proposal, a revision the message box is aimed at stays on its cut too, so Revise
  // still means that cut. The listen's own state catches up with where the card already is, or ends.
  useLayoutEffect(() => {
    const ui = useUiStore.getState();
    const aimed = ui.agentContext && ui.agentContext !== "whole" ? ui.agentContext : undefined;
    const index = pass && aimed && aimed.changeId !== pass.id ? callNow(pass, aimed, passThread?.changes ?? [], changes, tasks, footage) : undefined;
    const cut = pass && index !== undefined ? stagedCuts(pass)[index] : undefined;
    if (pass && aimed && index !== undefined && index !== revisionInput?.index && cut) {
      const { target: cutAim, label } = cutTarget(pass, index, cut);
      // Words chosen in the cut's passage still say where the editor was looking: only the cut they're about moves.
      const words = aimed === wordsInCall.current;
      const moved = words ? { ...cutAim, version: aimed.version, time: aimed.time, end: aimed.end, clipIds: aimed.clipIds, label: aimed.label } : cutAim;
      const target = aimed.markedRange ? { ...moved, markedRange: aimed.markedRange } : moved;
      if (words) wordsInCall.current = target;
      ui.setAgentContext(target, aimed);
      setTargetLabel(shown => shown && label);
    }
    if (!listenedTo || listenedTo.changeId === pass?.id || returningCall) return;
    if (pass && listening) return setListening(listening);
    player.pause();
    setListening(undefined);
  }, [pass?.id, revisionInput?.index]); // eslint-disable-line react-hooks/exhaustive-deps

  // The proposal being applied, by id: the pass or the suggestion on its card. One applies at a time, and only its
  // own card says Applying… and waits for it to land.
  const [deciding, setDeciding] = useState<string>();
  useEffect(() => { setDecideError(""); }, [pass?.id]);
  useEffect(() => { setStripError(""); }, [suggestion?.id]);
  /**
   * Approve or skip the call that's playing, then move on to the next row still waiting in Needs review, a call or a
   * flagged edit. The last call applies the pass, with Scarlet's picks for the rest, or schedules it for when Scarlet
   * finishes checking.
   */
  async function decideCut(choice: CutChoice) {
    if (!pass || !listening || listening.changeId !== pass.id || deciding) return;
    const was = choicesOf(pass)[listening.index];
    const decidedNow = { ...choicesOf(pass), [listening.index]: choice };
    // ⌘Z takes this call back: it waits on the editor again, or is decided as it was before this press changed it.
    const isKeep = choice === approves(allCalls.find(a => a.index === listening.index));
    if (was !== choice) recordUndo({ kind: "call", word: isKeep ? "Keep" : "Reject",
      projectId: current.id, branch: activeBranch, branchId: current.project.branchId, changeId: pass.id, index: listening.index, ...(was && { was }) });
    // A and S reach the log as a bare key: this says which call it decided and how many still wait.
    appLog("action", isKeep ? "approve-call" : "skip-call", { change: pass.id, cut: listening.index, at: listening.cut.start, left: remainingCalls.length });
    if (beta) {
      player.pause();
      if (!isKeep) {
        // Rejecting a staged cut closes the card and leaves the editor at that spot (matching applied-edit Reject).
        setListening(undefined);
        if (remainingCalls.length > 0) return void saveChoices(pass, decidedNow);
        if (revision || queuedCuts.size) return void saveChoices(pass, decidedNow);
        if (passRunning) return void saveChoices(pass, decidedNow, true);
        await approveReview(pass, decidedNow, false);
        return;
      }
      // Keeping goes on down Needs review's waiting rows, closing once none remain without opening Safe edits.
      const view = rail.view();
      const currentCallRow = passThread ? view.findForCall(passThread.id, listening.index) : undefined;
      const waits = view.sections.you.filter(r => isSteppableRailRow(r) && (r.needs || r.asks));
      const nextRow = nextRowAfter(waits, currentCallRow, listedAt.get(listening.index) ?? listening.cut.start);
      const nextSamePassCall = nextRow?.isCall && nextRow.threadId === passThread?.id && nextRow.callIndex !== undefined
        ? allCalls.find(a => a.index === nextRow.callIndex) : undefined;
      if (nextSamePassCall) {
        setListening({ changeId: pass.id, index: nextSamePassCall.index, cut: { start: nextSamePassCall.start, end: nextSamePassCall.end }, side: "after", take: 0, key: `${pass.id}/${nextSamePassCall.index}` });
        return void saveChoices(pass, decidedNow);
      }
      if (nextRow) nextRow.open?.();
      else setListening(undefined);
      if (remainingCalls.length > 0) return void saveChoices(pass, decidedNow);
      if (revision || queuedCuts.size) return void saveChoices(pass, decidedNow);
      if (passRunning) return void saveChoices(pass, decidedNow, true);
      await approveReview(pass, decidedNow, !!nextRow);
      return;
    }
    const nextDock = dockHasTabs ? nextDockAfterKeep(listedAt.get(listening.index) ?? listening.cut.start) : undefined;
    const next = nextAfterCallDecision;
    player.pause();
    if (dockHasTabs) {
      if (nextDock?.row.callIndex !== undefined) {
        const nextCall = allCalls.find(a => a.index === nextDock.row.callIndex);
        if (nextCall) {
          setListening({ changeId: pass.id, index: nextCall.index, cut: { start: nextCall.start, end: nextCall.end }, side: "after", take: 0, key: `${pass.id}/${nextCall.index}` });
          return void saveChoices(pass, decidedNow);
        }
      }
      if (nextDock?.row.open) nextDock.row.open();
      else setListening(undefined);
      if (remainingCalls.length > 0) return void saveChoices(pass, decidedNow);
      if (revision || queuedCuts.size) return void saveChoices(pass, decidedNow);
      if (passRunning) return void saveChoices(pass, decidedNow, true);
      await approveReview(pass, decidedNow, !!nextDock?.row.open);
      return;
    }
    if (next && "call" in next) {
      setListening({ changeId: pass.id, index: next.call.index, cut: { start: next.call.start, end: next.call.end }, side: "after", take: 0, key: `${pass.id}/${next.call.index}` });
      return void saveChoices(pass, decidedNow);
    }
    const nextEdit = next && "edit" in next && passThread ? next.edit : undefined;
    if (nextEdit) actions.openEdit(passThread!, nextEdit);
    else setListening(undefined);
    if (remainingCalls.length > 0) return void saveChoices(pass, decidedNow);
    // The last call is made. The revised cut comes back as a new call, so a pass under revision waits for it before
    // applying. A queued revision of a cut isn't applied over either; the line's Apply stays available.
    // A call changed after every call was made applies the pass as the last call does: nothing holds it back.
    if (revision || queuedCuts.size) return void saveChoices(pass, decidedNow);
    if (passRunning) return void saveChoices(pass, decidedNow, true);
    await approveReview(pass, decidedNow, !!nextEdit);
  }
  /**
   * Apply one proposal: the pass, with the editor's calls and Scarlet's picks for the rest, or the suggestion on its card.
   * `movedOn`: the editor is on an edit by the time the pass applies, which then stays open and goes on playing.
   */
  async function approveReview(change: Change | undefined, choices?: Record<number, CutChoice>, movedOn = false) {
    if (!change || deciding) return;
    const calls = change.id === pass?.id ? pass : undefined;
    const say = calls ? setDecideError : setStripError;
    // Without the pass's cut list nothing would be restored, so every cut would apply, skipped ones included.
    if (calls && cutReview.review === undefined) {
      // The editor's last call is saved all the same. Once the list is in, the pass goes in by itself (`autoApply`).
      if (choices) {
        void saveChoices(calls, choices);
        if (!cutReview.error) return;
      }
      setDecideError(cutReview.error ? `Couldn’t load this pass’s cuts: ${cutReview.error}` : "Still loading this pass’s cuts. Try again in a moment.");
      // One failed load would otherwise answer every Apply until the project was reopened.
      if (cutReview.error) cutReview.retry();
      return;
    }
    // Once applied by hand or by the last call, the pass isn't applied again by itself, nor is the part it became.
    autoApplied.current.add(`${change.id}:apply`);
    setDeciding(change.id);
    say("");
    try {
      const saved = calls && choices ? await saveChoices(calls, choices) : undefined;
      if (choices && saved?.state !== "ready") return;
      const target = saved ?? change;
      const applied = target.id;
      let restored: number[] | undefined;
      if (calls) {
        const review = target.id === calls.id ? cutReview.review : (await api.cutReview(target.id)).review;
        if (!review) return;
        const project = useProjectStore.getState().current;
        const live = project?.changes.find(c => c.id === target.id);
        if (!project || !live || (saved && live.state !== "ready")) return;
        const decided = saved ? savedChoices(live) : choicesOf(live);
        if (saved) {
          const original = lastAttempt(stagingTask(live, project.changes, project.tasks), project.tasks);
          const maker = lastAttempt(project.tasks.find(t => t.id === live.taskId), project.tasks);
          const over = live.id !== calls.id || original?.state === "done" || original?.state === "cancelled" || original?.state === "failed";
          if ((original && runIsActive(original)) || (maker && runIsActive(maker)) || reviewCalls(live, review.cuts, over).some(c => !decided[c.index])) return;
          const thread = buildThreads(project).find(t => t.changes.some(c => c.id === live.id));
          if (!thread || openPass(thread, project.tasks)?.id !== live.id || project.tasks.some(t => runIsActive(t) &&
              callNow(live, revisionCut(t), thread.changes, project.changes, project.tasks, footage) !== undefined)) return;
        }
        const verdicts = new Map<number, CutAssessment["verdict"]>();
        for (const assessment of live.cutAssessments ?? []) {
          if (!verdicts.has(assessment.index)) verdicts.set(assessment.index, assessment.verdict);
        }
        restored = [];
        for (let i = 0; i < review.cuts.length; i++) {
          const keep = decided[i] ? decided[i] === "keep" : verdicts.size > 0 && verdicts.get(i) !== "cut";
          if (keep) restored.push(i);
        }
      }
      autoApplied.current.add(`${applied}:apply`);
      const result = await approve(applied, undefined, restored);
      if (calls && result?.outcome === "sent_back") return;
      // A suggestion the video had moved on from is sent back: it is with Scarlet again, and its request says so in
      // the chat, so nothing is said here.
      if (result?.outcome === "conflict") throw new Error("The video changed while this was waiting. Scarlet is redoing it on the video as it is now.");
      // By the time it lands the editor may be on something else. A call, an edit, another suggestion or a clip from
      // Media they opened meanwhile isn't the change that was applied: the landing neither closes nor pauses it. A pass
      // applied with none of its calls open has nothing on screen that names it, and closes as the change applied.
      const { other, change: shown } = onScreen.current;
      if (!movedOn && !other && (shown ?? applied) === applied) closeReview();
      // Left as it is, what's on screen still isn't the applied suggestion's card: that one doesn't come back by itself.
      else setReviewId(id => id === applied ? undefined : id);
    } catch (e) {
      say(errorMessage(e));
    } finally {
      setDeciding(undefined);
    }
  }

  // The latest request's markers are asked for as the project opens. If that failed, opening one of its edits asks again.
  const reloadFailedMarkers = (thread: Thread) => { if (thread.id === threadTimeline.threadId && threadTimeline.error) threadTimeline.retry(); };
  const showing = !suggestion && !listening && threadTimeline.threadId === focus?.threadId ? threadTimeline.selected : undefined;
  onScreen.current = { other: !!showing || !!chosenSource, change: listening?.changeId ?? reviewId };
  // An applied cut's side, and whose words are open under the card. `at` starts the listen somewhere other than its
  // top. `visit` is footage another cut in this pass took out, which a click on the timeline went to Before to hear.
  const [cutSide, setCutSide] = useState<AppliedCutSide>();
  const [scriptFor, setScriptFor] = useState<string>();
  // Before, and a cut's open words, belong to one visit: the next cut opens unlit and folded, and so does this one
  // when the editor opens it again. A card that only reloads under them, as when a new working cut lands, keeps both.
  const startVisit = () => { setCutSide(undefined); setScriptFor(undefined); };
  // The picked request lets go: its band is plain again and the timeline marks every request's edits.
  function letGo(threadId: string) {
    // Its full list goes with it, since an open list keeps its request on the timeline.
    setLists(all => all[threadId] === "all" ? Object.fromEntries(Object.entries(all).filter(([id]) => id !== threadId)) : all);
    if (openList === threadId) setOpenList(undefined);
    setPicked(null);
    setFocus(undefined);
  }
  // A press anywhere else in the chat, with nothing open, lets the picked band go too, as Esc does. Presses on the
  // message box, on a band, and on anything with its own press (links, buttons, menus) keep theirs.
  function letGoOnChatPress(e: React.MouseEvent<HTMLElement>) {
    if (e.defaultPrevented || e.button !== 0 || !focusThread || showing || listening || suggestion) return;
    const target = e.target as Element;
    if (target.closest('.unit-msg, .composer-dock, .simple-review-dock, button, a, input, textarea, select, label, [role="button"], [role="menu"], [role="menuitem"], [role="dialog"], .said.is-clipped, .said.is-open')) return;
    if (window.getSelection()?.toString()) return;
    if (!e.currentTarget.querySelector(".unit-msg.is-marked")) return;
    letGo(focusThread.id);
  }
  function markThread(threadId: string) {
    // Pressed again with nothing open, the picked band lets go.
    if (threadId === focusThread?.id && !showing && !listening && !suggestion) return letGo(threadId);
    // Whatever was open goes with the timeline it was on, and so does another request's list of every edit.
    stopShowing();
    setLists(all => Object.entries(all).some(([id, list]) => id !== threadId && list === "all")
      ? Object.fromEntries(Object.entries(all).filter(([id, list]) => id === threadId || list !== "all")) : all);
    if (openList !== threadId) setOpenList(undefined);
    setPicked(threadId === ordered.at(-1)?.id ? undefined : threadId);
    setFocus(undefined);
  }
  function listenCall(change: Change, a: CutAssessment) {
    const paused = openingPaused.current;
    clearSpotlightIfOutside(beta && passThread ? rail.view().findForCall(passThread.id, a.index) : undefined);
    setQuestionSpot(undefined);
    setAutoClearWorking(undefined);
    if (!beta && passThread) unfold(passThread);
    // The same call opened again while it's open keeps its words where they are.
    if (listening?.changeId !== change.id || listening.index !== a.index) startVisit();
    setSourceChoice({ id: "", play: false });
    setReviewId(undefined);
    setSelectedPendingSpot(undefined);
    threadTimeline.clear();
    player.pause();
    const prior = revisionInput?.index === a.index && pass?.id === change.id ? revisionInput : undefined;
    setListening(prev => {
      // Opened again while it's open, it plays from the top as the video runs: Before is unlit until chosen again.
      const same = prev?.changeId === change.id && prev.index === a.index;
      return { changeId: prior?.previous.id ?? change.id, index: prior?.call.index ?? a.index, cut: { start: a.start, end: a.end }, side: "after", take: (prev?.take ?? 0) + 1,
        key: same ? prev.key : `${change.id}/${a.index}`, ...paused && { paused: true } };
    });
    setAimAgain(n => n + 1);
  }
  /** Opening an edit takes whatever else had the player: a call, a suggestion, a clip from Media, the last visit's side and words. */
  function leaveForEdit() {
    setQuestionSpot(undefined);
    startVisit();
    player.pause();
    setSourceChoice({ id: "", play: false });
    setReviewId(undefined);
    setListening(undefined);
    setSelectedPendingSpot(undefined);
  }
  function playChange(thread: Thread, change: Change) {
    clearSpotlight();
    setAutoClearWorking(undefined);
    // The request's line pressed again while its edit is open plays that edit again as its row does: on the side it
    // was on, with its words left open. The message box is aimed at it again, as on any press of the line.
    const first = thread.id === focus?.threadId ? threadTimeline.edits.find(e => belongsTo(e, change)) : undefined;
    if (first && showing && matchesEdit(showing, first)) { openEdit(thread, first); setAimAgain(n => n + 1); return; }
    leaveForEdit();
    if (thread.id === focus?.threadId && !threadTimeline.loading) {
      const edit = threadTimeline.edits.find(e => belongsTo(e, change));
      if (edit) { threadTimeline.choose(edit, "chat"); setAimAgain(n => n + 1); return; }
    }
    reloadFailedMarkers(thread);
    if (thread.id !== focus?.threadId) wentSince.current = newest;
    setFocus({ threadId: thread.id, changeId: change.id });
  }
  function playEdit(edit: ThreadEdit, single?: boolean) {
    const paused = openingPaused.current;
    clearSpotlightIfOutside(beta && focusThread ? rail.view().findForEdit(focusThread.id, edit) : undefined);
    setAutoClearWorking(undefined);
    leaveForEdit();
    threadTimeline.choose(edit, "chat", single, paused);
    setAimAgain(n => n + 1);
  }
  function openEdit(thread: Thread, ref: EditRef, from?: string, single?: boolean) {
    const paused = openingPaused.current;
    const railRow = beta ? rail.view().findForEdit(thread.id, ref) : undefined;
    clearSpotlightIfOutside(railRow);
    setAutoClearWorking(undefined);
    if (!beta) unfold(thread);
    // The edit that's open, pressed again, plays again from the top: its card and the timeline's zoom stay. A cut
    // starts over as the video runs, unlit; any other edit keeps its side. Esc is what closes it. A cut plays under
    // this view's own listen; any other edit under the player's. A moment's main edit picked on its own from under
    // the moment's row, or the moment picked again from its row, is opened anew.
    const sameWay = threadTimeline.single === !!single;
    if (showing && !threadTimeline.leaving && matchesEdit(showing, ref) && thread.id === focus?.threadId && sameWay) {
      if (beta && railRow) {
        const sec = rail.view().display.sectionOf(railRow.key) ?? railRow.section;
        if (sec === "low" || sec === "working" || sec === "done") {
          setRailOpen(was => was[sec] ? was : { ...was, [sec]: true });
        }
      }
      setOpenedFrom(from ? { run: from, ref: { changeId: ref.changeId, spot: ref.spot } } : undefined);
      player.pause();
      // Choosing it again takes the aim off an empty message box, so the box is aimed at the cut or edit again.
      if (cutKey) setCutSide(prev => ({ key: cutKey, side: "after", take: (prev?.key === cutKey ? prev.take : 0) + 1, ...paused && { paused: true } }));
      else threadTimeline.choose(showing, "chat", undefined, paused);
      setAimAgain(n => n + 1);
      return;
    }
    setOpenedFrom(from ? { run: from, ref: { changeId: ref.changeId, spot: ref.spot } } : undefined);
    if (threadTimeline.leaving) threadTimeline.stay();
    leaveForEdit();
    if (thread.id === focus?.threadId && !threadTimeline.loading) {
      // Only match rejected rows against the current head; right after ⌘Z restores a rejected edit, the project head
      // has already moved ahead of the last rendered rejected list, so fall through to open the restored live edit.
      const edit = threadTimeline.edits.find(e => matchesEdit(e, ref))
        ?? (useProjectStore.getState().current?.project.head === head ? threadTimeline.rejected.find(e => matchesEdit(e, ref)) : undefined);
      if (edit) { threadTimeline.choose(edit, "chat", single, paused); setAimAgain(n => n + 1); return; }
    }
    reloadFailedMarkers(thread);
    if (thread.id !== focus?.threadId) wentSince.current = newest;
    setFocus({ threadId: thread.id, changeId: ref.changeId, spot: ref.spot, ...single && { single }, ...paused && { paused: true } });
  }
  /** A decision a rule in Learnings came from, pressed there: its cut or edit opens on the timeline, or the player goes to where it was. */
  function openDecision(decision: LearningDecision) {
    const thread = decision.threadId ? threads.find(t => t.id === decision.threadId) : undefined;
    if (thread && decision.ref) return openEdit(thread, decision.ref);
    if (decision.time === undefined) return;
    stopShowing();
    player.seek(decision.time, true);
  }
  const chosenRef = useRef(false);
  chosenRef.current = threadTimeline.chosen;
  function listOpen(threadId: string, open: boolean, moved?: boolean) {
    setOpenList(current => open ? threadId : current === threadId ? undefined : current);
    if (open && !moved) setFocus(f => f?.threadId === threadId ? f : { threadId });
    else if (!beta && !open && !chosenRef.current) setFocus(f => f?.threadId === threadId && !f.changeId ? undefined : f);
  }
  const lightMark = (time?: number, row?: HoveredReviewRow) => {
    // A row's dot is where its footage is on the version the timeline shows.
    const view = callViewNow.current;
    hoveredEdit.setState(time !== undefined && view ? view.toBase(time) ?? time : time, true);
    hoveredRow.setState(row, true);
  };
  function stopShowing() {
    clearSpotlight();
    setQuestionSpot(undefined);
    setOpenedFrom(undefined);
    player.pause();
    threadTimeline.clear();
    setListening(undefined);
    setReviewId(undefined);
    setSelectedPendingSpot(undefined);
    // The new layout's timeline goes back to every request's Needs review dots.
    if (beta) setFocus(undefined);
  }
  function reviewSuggestion(change: Change) {
    clearSpotlight();
    setQuestionSpot(undefined);
    player.pause();
    setSourceChoice({ id: "", play: false });
    threadTimeline.clear();
    setListening(undefined);
    setSelectedPendingSpot(undefined);
    setReviewId(change.id);
    setReviewPlays(n => n + 1);
  }
  /** Zoom, highlight in amber, and play a section mentioned in Scarlet's question on the working cut. */
  function showQuestionRange(thread: Thread, taskId: string, range: TimeRange) {
    if (!cutDuration) return;
    const start = Math.max(0, Math.min(cutDuration, range.start));
    const end = Math.max(start, Math.min(cutDuration, range.end));
    clearSpotlight();
    setOpenedFrom(undefined);
    setSourceChoice({ id: "", play: false });
    setReviewId(undefined);
    setListening(undefined);
    setSelectedPendingSpot(undefined);
    threadTimeline.clear();
    if (beta) setFocus(undefined);
    setQuestionSpot(prev => ({ taskId, threadId: thread.id, range: { start, end }, take: (prev?.take ?? 0) + 1 }));
  }
  const openContinuousBrollRef = useRef<{
    key: string;
    range: TimeRange;
    label: string;
    members: readonly { threadId: string; edit: Omit<ThreadEdit, "at"> }[];
    beforeChange?: Change;
  }>(undefined);
  function reviseChange(thread: Thread, change: Change) {
    const edit = showing && belongsTo(showing, change) ? showing : undefined;
    const target = edit && threadTimeline.selectedTarget;
    if (edit && target) {
      const broll = openContinuousBrollRef.current;
      if (broll) {
        const others = broll.members
          .filter(m => !matchesEdit(m.edit, edit))
          .map(m => ({ changeId: m.edit.changeId, spot: m.edit.spot, label: m.edit.label }));
        const fullTarget: AgentContext = {
          ...target,
          time: broll.range.start,
          end: broll.range.end,
          label: broll.label,
          ...(others.length > 0 && { momentEdits: others }),
        };
        return startRevision(thread, fullTarget, `“${broll.label}” at ${clockLabel(broll.range.start)}`);
      }
      return startRevision(thread, target, `“${edit.label}” at ${clockLabel(edit.at ?? edit.range.start)}`);
    }
    startRevision(thread, wholeEdit(change), "this whole edit");
  }
  function replyToThread(thread: Thread, questionTask?: Task) {
    // As Revise does, Answer waits for a message being spoken to go out: aiming the box now would drop it.
    if (useUiStore.getState().speaking) return;
    if (dismissedAim.current?.startsWith("ask:")) dismissedAim.current = undefined;
    const question = (questionTask && questions.find(q => q.id === questionTask.id))
      ?? questions.find(q => thread.tasks.some(x => x.id === q.id))
      ?? thread.question;
    if (pass && question?.cutConflict?.range) {
      const index = passIndex(question);
      const call = allCalls.find(a => a.index === index);
      if (call) listenCall(pass, call);
    }
    aimForItem.current = false;
    countAim();
    openDraft(current.id, thread.id);
    setTargetLabel(undefined);
    setReplyTo(thread.id);
    setReplyQuestion(question);
    const ui = useUiStore.getState();
    // The answer goes to the question. A cut or an edit the box was on would make it a revision of that instead.
    ui.setAgentContext(null);
    ui.focusComposer();
  }

  const settingsOpen = useUiStore(s => s.projectSettingsOpen);
  const workspaceActive = !setupOpen && !panel && !settingsOpen;
  // A pass can stage hundreds of cuts: work out its calls and their revisions only when the pass or its tasks change.
  // Until the pass's cut list arrives, its staged cuts stand in for it. They are the same cuts, so a call on screen
  // stays there through the moment a new part or a revised cut replaces the proposal.
  const passCuts = useMemo(() => pass && cutReview.review === undefined ? stagedCuts(pass).map(removed => ({ removed })) : cutReview.review?.cuts,
    [pass, cutReview.review]);
  const allCalls = useMemo(() => pass ? reviewCalls(pass, passCuts, passOver,
    revisionInput && { ...revisionInput.call, index: revisionInput.index }) : [], [pass, passCuts, passOver, revisionInput]);
  const passEdits = passThread ? listedPassEdits : noEdits;
  // While a pass waits on the editor, its calls and the edits of its request that ask for a look go by their times:
  // each is named the same in the list, on its card and in the box's tag, as what it is and where it is, "Cut at 8:52",
  // or "Edit at 8:52" for one that took no footage out. The order they reached the editor in is kept, but never shown.
  const passRoot = pass ? (stagingTask(pass, changes, tasks) ?? tasks.find(t => t.id === pass.taskId)) : undefined;
  const { callNo, passEditNo } = usePassCallNumbers(current.id, pass, passThread, passRoot, allCalls, passEdits, passThread ? rejectedPassEdits : noEdits);
  const passEditNum = (e: Omit<ThreadEdit, "at">) => passEditNo.get(editKey(e))?.n
    ?? e.previous.map(p => passEditNo.get(editKey(p))?.n).find(n => n !== undefined);
  const revisions = useMemo(() => pass ? callRevisions(pass, tasks, changes) : undefined, [pass, tasks, changes]);
  const queuedCuts = new Set(cutRuns.keys());
  const sentBack = (index: number) => index === revisingIndex || queuedCuts.has(index);
  const asks = allCalls.filter(a => !sentBack(a.index));
  const cutCount = passCuts?.length ?? pass?.cutReasons?.length ?? 0;
  const passChoices = pass ? choicesOf(pass) : {};
  // The calls still waiting on the editor: the ones Needs review counts.
  const waiting = (a: Call) => !sentBack(a.index) && passChoices[a.index] === undefined;
  const waitingCalls = allCalls.filter(waiting);
  const remainingCalls = listening ? waitingCalls.filter(a => a.index !== listening.index) : [];
  // A call goes by its time on the working cut, where its row is in the list. A request about that cut, its card, its
  // row and its tag in the box all say "Cut at 2:47".
  const callAtTime = (about: { changeId?: string; cutIndex?: number }) => {
    if (!pass) return undefined;
    const index = callNow(pass, about, passThread?.changes ?? [], changes, tasks, footage);
    const call = index === undefined ? undefined : allCalls.find(a => a.index === index);
    return call && (listedAt.get(call.index) ?? call.start);
  };
  const cutName = (about: { changeId?: string; cutIndex?: number; editIndex?: number }) => {
    if (about.editIndex !== undefined && about.changeId) return passEditNo.get(`${about.changeId}/${about.editIndex}`)?.name;
    const at = callAtTime(about);
    // Two calls in one second are told apart to the millisecond.
    return at !== undefined ? `Cut at ${distinctClock(at, [...listedAt.values()])}` : undefined;
  };
  // Where each call goes in the list: at its time on the working cut, among the edits made there. One that isn't there
  // as it was staged goes where what is left of its footage sits, or else with the call before it, so the calls keep
  // their order. Until the pass's version is in, the calls keep the pass's own times.
  const listedAt = new Map<number, number>();
  for (const a of allCalls) {
    const override = overrideForCall(a.index);
    listedAt.set(a.index, override ? override.range.start : placing ? a.start
      : placeCut(a)?.start ?? toWorkingCut?.map(a.start, "right") ?? toWorkingCut?.map(a.end, "left") ?? [...listedAt.values()].at(-1) ?? 0);
  }
  const openPassState: OpenPass | undefined = pass && passThread ? {
    change: pass, threadId: passThread.id, cuts: cutCount,
    running: passRunning, unchecked: passRunning && !allCalls.length &&
      (!pass.cutAssessments?.length || pass.cutAssessments.some(a => a.provisional)), scheduled: passRunning && applyWhenDone(pass), deciding: deciding === pass.id,
    revising: !!revision, error: decideError || pass.error || "",
    editNumbers: passEditNo,
    calls: allCalls.map(a => {
      const history = revisions?.get(a.index) ?? noRevisions;
      const past = revisionInput?.index === a.index ? history.slice(0, -1) : history;
      const edit = overrideForCall(a.index);
      const placed = edit?.range ?? (placing ? undefined : placeCut(a)) ?? { start: a.start, end: a.end };
      const at = edit ? (edit.version === head ? edit.range.start : undefined) : placeCut(a)?.start;
      return { index: a.index, askOrder: a.askOrder, n: callNo.get(a.index)!, start: listedAt.get(a.index)!, at, summary: a.summary || a.reason,
        ...beta && { reason: a.reason, range: placed, length: Math.max(0, placed.end - placed.start) },
        version: past.length + 1, earlier: past.at(-1),
        tag: approves(a) === "cut" ? "Cut" : "Check",
        run: cutRuns.get(a.index),
        state: sentBack(a.index) ? "revising" : passChoices[a.index] === undefined ? "open" : passChoices[a.index] === approves(a) ? "approved" : "skipped" };
    }),
    openCall: index => { const call = allCalls.find(a => a.index === index); if (call) listenCall(pass, call); },
    unkeepCall: index => {
      if (deciding === pass.id) return;
      const choices = choicesOf(pass);
      const was = choices[index];
      if (was === undefined) return;
      const { [index]: _decided, ...rest } = choices;
      recordUndo({ kind: "call", word: "Unkeep", projectId: current.id, branch: activeBranch, branchId: current.project.branchId, changeId: pass.id, index, was,
        name: cutName({ changeId: pass.id, cutIndex: index }) });
      appLog("action", "unkeep-call", { change: pass.id, index });
      void saveChoices(pass, rest, false);
    },
    apply: () => void (passRunning ? saveChoices(pass, choicesOf(pass), true) : approveReview(pass)),
  } : undefined;
  const actions: ChatActions = {
    reviewLearning(id) { setLearnFocus(id); setPanel("learnings"); },
    atOnce: tasks.filter(t => isWorking(t.state) && t.kind !== "transcribe" && !isAsideTask(t)
      && !!t.context.changeId && (t.context.cutIndex !== undefined || t.context.editIndex !== undefined)).length,
    pass: openPassState,
    showing,
    showingSingle: threadTimeline.single,
    showingFrom: openedFrom && showing && matchesEdit(showing, openedFrom.ref) ? openedFrom.run : undefined,
    // The default layout's picked band and folded requests; the new layout has neither.
    ...!beta && { marked: focusThread?.id, mark: markThread, collapsed, collapse },
    fitTimeline() { setFitTimeline(n => n + 1); },
    reviewingId: suggestion?.id,
    listening,
    listen: listenCall,
    play: playChange,
    playEdit,
    openEdit,
    listOpen,
    lightMark,
    stopShowing,
    review: reviewSuggestion,
    revise: reviseChange,
    reply: replyToThread,
    cutName,
    callTime: (changeId, cutIndex) => callAtTime({ changeId, cutIndex }),
  };
  // The pass goes in once nothing is left to decide: no call waits on the editor and no cut is with Scarlet. The editor's
  // last call does this itself; this covers a pass that gets there another way, such as a run that ends with every
  // call made, or one that asked nothing. While Scarlet still checks, it is set to go in when it finishes. Each state is
  // tried once: an apply that fails says why, with Retry, instead of trying again by itself.
  const autoApply = !current.project.editingPaused && pass && passThread && pass.state === "ready" && !revision && !queuedCuts.size && !waitingCalls.length
    // It waits for the pass's cut list, and once that fails to load, tries so the reason shows, with Retry.
    && (cutReview.review !== undefined || !!cutReview.error) && !deciding && !decideError && !pass.error
    && (passRunning ? !!pass.cutAssessments?.length && asks.length > 0 && !applyWhenDone(pass) : true)
    ? `${pass.id}:${passRunning ? "schedule" : "apply"}` : undefined;
  useEffect(() => {
    if (!autoApply || !pass || autoApplied.current.has(autoApply)) return;
    autoApplied.current.add(autoApply);
    if (passRunning) void saveChoices(pass, choicesOf(pass), true);
    else void approveReview(pass);
  }, [autoApply]); // eslint-disable-line react-hooks/exhaustive-deps
  const span = (r: { start: number; end: number }) => `${clockLabel(r.start)}–${clockLabel(r.end)} · ${lengthLabel(r.end - r.start)}`;
  // Only the calls still waiting on the editor are marked, each with an amber dot. A decided call's dot goes.
  // A call's dot never shares a pill with an edit's.
  // A dot sits where the cut's footage is on the working cut. A cut that can't be placed there has no dot.
  // While a suggestion plays the timeline is the suggestion's, as it is a call's or an edit's while that is open: After
  // is on the version it proposes, where the pass's cuts sit elsewhere. The calls' dots are back when it closes.
  // The calls are on the timeline while the timeline is the pass's, while one of them is open, and while the editor
  // hasn't picked a request in the chat or gone to another's edit: they hold the next request. Another request picked,
  // or the marked band let go, the timeline marks only that request's edits, or nothing, and Needs review leads to them.
  // The new layout shows the pass's calls whatever request the timeline is on.
  const callsShown = beta ? !!pass && !suggestion && !source
    : !!pass && (passThread?.id === focusThread?.id || listening?.changeId === pass.id || (typeof picked !== "string" && !focus));
  const marks: TimelineDot[] = pass && !suggestion
    ? !callsShown ? [] : allCalls.flatMap(a => {
      const override = pass.cutEdits?.find(c => c.index === a.index);
      const at = sentBack(a.index) || passChoices[a.index] !== undefined ? undefined
        : override ? override.version === (pinnedCallVersion ?? head) ? override.range : undefined
        : pinnedCallVersion ? undefined : placeCut(a);
      return at ? [{ time: at.start, group: "call", title: `Cut at ${clockLabel(at.start)}`, summary: a.reason,
        detail: `Cut · ${lengthLabel(a.end - a.start)}`, context: pass.description, state: "check" as const,
        need: (a.summary || a.reason)?.trim() || `Cut at ${clockLabel(at.start)}`,
        current: listening?.changeId === pass.id && listening.index === a.index, open: () => actions.listen(pass, a) }] : [];
    })
    // A suggestion's band is on the place the player is on. Each of its other places is a dot beside it, and a press
    // on one moves the player and the band there. The place on screen has a dot only when it has no band, as when it
    // runs over most of the video: a press on that one scrubs, as on any point of the timeline.
    : places.flatMap((r, i): TimelineDot[] => !r || (i === shownPlace && suggestionLine) ? [] : [{ time: r.start, title: `Suggestion · ${clockLabel(r.start)}`, summary: suggestion?.description,
      detail: span(r), ...i !== shownPlace && { open: () => { player.pause(); setPlace(i); } } }]);
  // The call that's open, also one sent back for revision: it keeps its note, Before and After while Scarlet works on it.
  const openCall = listening && listening.changeId === pass?.id ? allCalls.find(a => a.index === listening.index) : undefined;
  const openCallBack = !!openCall && sentBack(openCall.index);
  // What the video shows of the open call. Nothing, while its cut isn't on the working cut to be shown.
  const cutPosition = openCall && heard ? `cut at ${clockLabel(heard.start)}` : "";
  const shownEdit = actions.showing;
  const reviewed = useReviewed(current.id, focusThread);
  const revisingEdit = useRevising(focusThread);
  const reviewRange = shownEdit?.check && !reviewed(shownEdit) && !revisingEdit(shownEdit)
    ? shownEdit.checks?.[threadTimeline.checkIndex ?? -1]?.reviewRange ?? shownEdit.reviewRange ?? shownEdit.checks?.findLast(c => c.reviewRange)?.reviewRange
    : undefined;
  const shownAt = shownEdit && (shownEdit.at ?? shownEdit.range.start);
  // The applied edit on screen, so Revise is about it and not a proposal still waiting.
  // An edit another request made is open here when this request flagged it (`Thread.flagged`).
  const shownChange = changeForEdit(focusChanges, shownEdit);
  // The card names voice cleanup only where its edit put it on or changed it, read against the version the edit was made on.
  const shownCleanup = !!shownChange?.ops?.some(o => o.op === "updateClip" && JSON.stringify(o.patch).includes("voiceCleanup"));
  const shownChangeBefore = useReviewTimeline(current.id, shownCleanup ? shownChange!.fromVersion : undefined, timeline).timeline;
  // Keep (K) records that the edit was reviewed and moves on to the next flagged edit that hasn't been; Revise (R) changes this one.
  const reviewingEdit = shownEdit && shownChange && focusThread ? shownEdit : undefined;
  const threadEdits = threadTimeline.edits;
  // The new layout's row for what is open.
  const openRailRow = (reviewingEdit && focusThread ? railView.findForEdit(focusThread.id, reviewingEdit) : undefined)
    ?? (openCall && passThread ? railView.findForCall(passThread.id, openCall.index) : undefined)
    ?? (reviewingEdit || openCall ? railView.findOpen() : undefined);
  const openItemRootKey = !beta ? undefined
    : reviewingEdit ? `edit:${editKey(reviewingEdit.previous[0] ?? reviewingEdit)}`
    : openCall && listening ? `call:${listening.key}`
    : undefined;
  // Remember which rail section the open edit/call belonged to before a revision moved it to Working,
  // since `createTask` can update the project store before `onSent` calls `moveOnFromRevised`.
  const openSectionBeforeWork = useRef<{ key?: string; section?: RailSection }>({});
  if (!beta || !openItemRootKey) {
    openSectionBeforeWork.current = {};
  } else if (openItemRootKey !== openSectionBeforeWork.current.key) {
    openSectionBeforeWork.current = { key: openItemRootKey, section: openRailRow?.section };
  } else if (openRailRow?.section && (openRailRow.section !== "working" || !openSectionBeforeWork.current.section)) {
    openSectionBeforeWork.current = { key: openItemRootKey, section: openRailRow.section };
  }
  // The safe edit after the open one, kept through its revision: by the time `onSent` calls `moveOnFromRevised` the edit is
  // Working's (as `openSectionBeforeWork`). Once the edit is Working's it has no
  // place in Safe edits, and going on from nowhere went up to what needs review (2026-11-29, the editor found it jarring).
  const nextSafeBeforeWork = useRef<{ key?: string; railKey?: string; open?: () => void }>({});
  if (openItemRootKey && openRailRow?.section === "low" && reviewingEdit && !revisingEdit(reviewingEdit)) {
    const safe = railView.sections.low.filter(r => !!r.open && !r.rejected && !r.skipped);
    const at = safe.findIndex(r => r.key === openRailRow.key);
    const next = at >= 0 ? safe[at + 1] : undefined;
    nextSafeBeforeWork.current = { key: openItemRootKey, railKey: next?.key, open: next?.open };
  } else if (!openItemRootKey || openItemRootKey !== nextSafeBeforeWork.current.key || !reviewingEdit || !revisingEdit(reviewingEdit)) {
    nextSafeBeforeWork.current = {};
  }
  // When the open edit belongs to a continuous B-roll section (multiple contiguous B-roll clips treated as one line item),
  // expose its full section range, members, and earliest originating change for timeline highlight, playback, Before, Revise, and Reject.
  const openDockEntry = !beta && reviewingEdit && focusThread
    ? dock.findForEdit(threadIds, focusThread.id, reviewingEdit)
    : undefined;
  const openContinuousBroll = useMemo(() => {
    if (!reviewingEdit || !focusThread || reviewingEdit.rejected || reviewingEdit.beforeCut || reviewingEdit.marker) return undefined;
    const earliestBeforeChange = (members: readonly { edit: Omit<ThreadEdit, "at"> }[]) => {
      const originIds = new Set(members.map(m => (m.edit.previous[0] ?? m.edit).changeId));
      return changes.find(c => originIds.has(c.id));
    };
    if (beta) {
      const activeItem = openRailRow;
      if (!activeItem?.continuousBroll || !activeItem.stretch) return undefined;
      return {
        key: activeItem.key,
        range: activeItem.stretch,
        label: activeItem.label,
        members: activeItem.members,
        beforeChange: earliestBeforeChange(activeItem.members),
      };
    }
    if (openDockEntry?.row.continuousBroll && openDockEntry.row.stretch) {
      const members: { threadId: string; edit: Omit<ThreadEdit, "at"> }[] = [
        ...(openDockEntry.row.edits?.length ? openDockEntry.row.edits : openDockEntry.row.edit ? [openDockEntry.row.edit] : [])
          .map(edit => ({ threadId: openDockEntry.threadId, edit })),
        ...(openDockEntry.row.extraThreadEdits ?? []).flatMap(p => p.edits.map(edit => ({ threadId: p.threadId, edit }))),
      ];
      return {
        key: openDockEntry.key,
        range: openDockEntry.row.stretch,
        label: openDockEntry.row.label,
        members,
        beforeChange: earliestBeforeChange(members),
      };
    }
    const row = threadTimeline.rows.find(r => r.includes(reviewingEdit));
    if (row && row.length > 1 && row.every(e => e.kind === "broll")) {
      const members = row.map(edit => ({ threadId: focusThread.id, edit }));
      return {
        key: `${focusThread.id}:${editKey(row[0]!)}`,
        range: { start: Math.min(...row.map(e => e.range.start)), end: Math.max(...row.map(e => e.range.end)) },
        label: reviewingEdit.label,
        members,
        beforeChange: earliestBeforeChange(members),
      };
    }
    return undefined;
  }, [beta, openRailRow, openDockEntry, reviewingEdit, focusThread, threadTimeline.rows, changes]);
  openContinuousBrollRef.current = openContinuousBroll;
  // While another edit is open, the calls still waiting on the editor play as Scarlet staged them, their footage
  // stepped over on After, and the timeline shows each as a gap at its time: the video round the edit is the one
  // it will be, and a retake a call takes out doesn't look missed (the editor asked for it, 2026-11-23). A call Scarlet
  // would leave in, one revised into an edit of its own, or one that can't be placed on the video now plays as it is.
  const stagedKey = reviewingEdit && pass && !suggestion && !listening && !pinnedCallVersion && !placing
    ? waitingCalls.flatMap(a => {
      if (approves(a) !== "cut" || pass.cutEdits?.some(c => c.index === a.index)) return [];
      const at = placeCut(a);
      return at && at.end > at.start ? [`${a.index}:${at.start}:${at.end}`] : [];
    }).join(",") : "";
  const stagedCalls = useMemo<StagedCall[]>(() => !stagedKey || !pass ? [] : stagedKey.split(",").map(part => {
    const [index, start, end] = part.split(":");
    const call = allCalls.find(a => a.index === Number(index));
    return { removed: { start: Number(start), end: Number(end) },
      open: () => { if (call) actions.listen(pass, call); } };
  }), [stagedKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const [backgroundReview, setBackgroundReview] = useState<ReadonlyMap<string, LocatedReview>>(() => new Map());
  const reportReviewMarkers = useCallback<ReportReviewMarkers>((id, review) => setBackgroundReview(previous => {
    if (!review && !previous.has(id)) return previous;
    const next = new Map(previous);
    if (review) next.set(id, review);
    else next.delete(id);
    return next;
  }), []);
  // Classic turns publish edits mapped to the working cut as each request's lookup arrives. Use those same
  // positions for the gaps around an open edit or call, so each gap opens the request that made it.
  const gapsShown = !!reviewingEdit || !!listening;
  const everyEdit = useMemo((): ThreadEditOf[] => {
    if (!gapsShown) return [];
    return ordered.flatMap(thread => {
      if (beta) return (rail.info(thread.id)?.edits ?? []).map(edit => ({ thread, edit }));
      const review = backgroundReview.get(thread.id);
      return review?.head === head ? review.markers.map(({ edit }) => ({ thread, edit })) : [];
    });
  }, [gapsShown, beta, ordered, rail, railVersion, backgroundReview, head]); // eslint-disable-line react-hooks/exhaustive-deps
  const {
    cutBase, madeBy, afterSource, appliedAfterVersion, preparedEdit, rebasedCut, beforeCut, cutBefore, beforeTimeline, beforeDuration, beforeCacheUrl,
    cutKey, appliedCut, shownSide, appliedSide, visiting, afterTimeline, workingAfter, afterFallback, fallbackAt, afterDuration,
    otherEdits, otherCuts, afterListen, appliedListen, appliedJoined,
    appliedCache, preparedAfter, joinPending, cutLoadError, heardPick, chooseCutSide, stagedAround, playedListen,
  } = useAppliedCut({ current, reviewingEdit, focusThread, threadTimeline, threadEdits, head, timeline, fps, cutSide, setCutSide,
    preparedCandidates, afterOf, editPlaybackKey, viewBaseOf, quietOpen, stagedCalls, everyEdit });
  // The player for After: the version with the join in its media, once it's known how it plays.
  const joinedListen = appliedCut ? appliedJoined : callView ? viewJoined : listenJoined;
  const joinedFile = appliedCut ? appliedCache : listenCache;
  const joinedPlayer = useMemo(() => joinedListen && joinedFile ? { ...joinedListen, file: joinedFile.url, cache: joinedFile.state } : undefined,
    [joinedListen, joinedFile?.url, joinedFile?.state]); // eslint-disable-line react-hooks/exhaustive-deps
  // An applied cut plays on the version before it. Until that version arrives nothing plays: the working edit
  // starting on the passage and stopping a moment later is a flash of the wrong picture and a clipped sound. If it
  // fails, the editor can retry from the monitor or the transcript.
  const cutWaits = !!beforeCut && !beforeTimeline;
  // On After the pass's other cuts are out of the media: they grey out. The grey and its name already say After skips it,
  // so the hover note only says how much it took and Scarlet's words for it. On Before they play, so they're only
  // outlined. Either way a click opens that cut's edit instead of scrubbing (the editor asked for it on 2026-11-30); one
  // with no edit known plays in Before from that point.
  const gaps: TimelineGap[] = afterFallback ? [] : otherEdits.map(({ at, label, removed, edit, thread }) => ({ start: removed.start, end: removed.end,
    title: `Cut at ${at} · ${lengthLabel(removed.end - removed.start)}`, summary: label, label: `Cut at ${at}`, shortLabel: at,
    skipped: appliedSide === "after",
    open: edit && thread ? () => actions.openEdit(thread, edit, undefined, true) : undefined }));
  // A waiting call's cut round the open edit, played as staged: grey as a cut, edged in amber, named by its time.
  // A press opens the call, on either side.
  const stagedGap = (c: StagedCall, skipped: boolean): TimelineGap => {
    const labelAt = clockLabel(c.at ?? c.removed.start);
    return { start: c.removed.start, end: c.removed.end,
      title: `Cut at ${labelAt} · ${lengthLabel(c.removed.end - c.removed.start)}`, summary: "Waits for your call",
      label: `Cut at ${labelAt}`, shortLabel: labelAt, skipped, call: true, open: c.open };
  };
  const stagedGaps = cutKey && !afterFallback ? stagedAround.map(c => stagedGap(c, appliedSide === "after"))
    : !callView ? stagedCalls.map(c => stagedGap(c, true)) : [];
  // A call shown where the cuts around it still have their footage marks them the same way, by their time on the
  // working cut and with Scarlet's words for the one that made each.
  const callGaps: TimelineGap[] | undefined = callView?.shown.map(({ at, removed }) => {
    const made = [...(locatedPassEdits ?? []).map(edit => ({ edit, thread: passThread })),
      ...threadEdits.map(edit => ({ edit, thread: focusThread })), ...everyEdit]
      .find(({ edit }) => edit.beforeCut && edit.at !== undefined && Math.abs(edit.at - at) < 1.5 / fps);
    return { start: removed.start, end: removed.end, title: `Cut at ${clockLabel(at)} · ${lengthLabel(removed.end - removed.start)}`, summary: made?.edit.label,
      label: `Cut at ${clockLabel(at)}`, shortLabel: clockLabel(at), skipped: listening?.side === "after",
      open: made?.thread ? () => actions.openEdit(made.thread!, made.edit, undefined, true) : undefined };
  });
  const hearInBefore = (gap: TimelineGap, time: number) => {
    if (gap.call) return gap.open?.();
    if (callGaps) {
      if (listening?.side === "after") notifyMonitor("Switched to Before", "playing removed footage");
      return hearGapInCall(gap, time);
    }
    const other = otherEdits.find(o => o.removed.start === gap.start && o.removed.end === gap.end);
    if (!cutKey || !other) return;
    player.pause();
    if (appliedSide === "after") notifyMonitor("Switched to Before", "playing removed footage");
    setCutSide(prev => ({ key: cutKey, side: "before", take: (prev?.key === cutKey ? prev.take : 0) + 1, at: time, picked: true,
      visit: { at: other.at, start: gap.start, end: gap.end } }));
  };
  // A click inside this cut's own passage on the timeline: After steps over it, so it plays in Before from there.
  const hearCutFrom = (time: number) => {
    if (!cutKey) return;
    player.pause();
    if (appliedSide === "after") notifyMonitor("Switched to Before", "playing removed footage");
    setCutSide(prev => ({ key: cutKey, side: "before", take: (prev?.key === cutKey ? prev.take : 0) + 1, at: time, picked: true }));
  };
  // The shaded passage takes a click only while the playing side steps over it. On Before it plays, and scrubs as any footage.
  const onBand = cutKey && !afterFallback ? (appliedSide === "after" ? hearCutFrom : undefined)
    : openCall && !conflict && listening?.side === "after" ? (time: number) => {
      notifyMonitor("Switched to Before", "playing removed footage");
      listenFrom(callView ? callView.toWorking.toMedia(time) : time);
    } : undefined;
  // Closing a call shown on an earlier version goes back to the working cut at the same footage, or at the join of the
  // cut whose footage was playing. Switching to another video version never carries the old version's seek across.
  const leftCallView = useRef<{ branch: string; clock: JoinClock }>(undefined);
  useEffect(() => {
    if (callView) { leftCallView.current = { branch: activeBranch, clock: callView.toWorking }; return; }
    const saved = leftCallView.current;
    leftCallView.current = undefined;
    if (saved && saved.branch === activeBranch && !listening && !reviewingEdit && !suggestion && !source) {
      player.seek(saved.clock.toMedia(usePlayerStore.getState().time), true);
    }
  }, [callView?.toWorking, !!listening, activeBranch]); // eslint-disable-line react-hooks/exhaustive-deps
  // Closing the cut goes back to the working cut at its join, not at the same time on the earlier version.
  const leftCut = useRef<{ branch: string; at: number }>(undefined);
  useEffect(() => {
    if (cutKey && shownAt !== undefined) { leftCut.current = { branch: activeBranch, at: shownAt }; return; }
    const saved = leftCut.current;
    leftCut.current = undefined;
    // A call, a suggestion or a clip opened straight from the cut has the player now: it starts where it means to.
    if (saved && saved.branch === activeBranch && !reviewingEdit && !listening && !suggestion && !source) {
      player.seek(saved.at, true);
    }
  }, [cutKey, !!reviewingEdit, activeBranch]); // eslint-disable-line react-hooks/exhaustive-deps
  // Settings and a restart to update come back to this page, and first ask it where the editor is. The answer is a
  // time on the working cut, which the player's own time isn't while something else plays: an open cut is on the
  // version before it, so its place is its join, as when it closes; behind a clip from Media it is where the cut was
  // left. A suggestion's After is a version that isn't the working cut yet, so it has no time to give. The speed
  // they were watching at goes with the place.
  const placeOnCut = () => draftVersion ? undefined : chosenSource ? cutPlace.current : cutKey ? shownAt : usePlayerStore.getState().time;
  const currentBookmark = openCall && pass ? `call:${pass.id}:${openCall.index}`
    : reviewingEdit && focusThread ? `edit:${focusThread.id}:${reviewingEdit.changeId}:${reviewingEdit.spot}` : undefined;
  // Until it has been opened again, what is to be opened is still what was open.
  const openBookmark = () => currentBookmark ?? reopen;
  // Open again what was open at the last quit, once its request and its calls are here. One that is gone since, a call
  // decided or a pass applied meanwhile, opens nothing.
  const reviewRead = cutReview.review !== undefined || !!cutReview.error;
  useEffect(() => {
    // At launch the project's requests and edits are read a moment after the page is up: until they are, nothing is gone.
    if (!reopen || current.reviewStatus === "loading") return;
    const [kind, first, second, third] = reopen.split(":");
    if (kind === "edit") {
      const thread = threads.find(t => t.id === first);
      const spot = Number(third);
      if (thread && second && Number.isInteger(spot)) { quietOpen.current = true; actions.openEdit(thread, { changeId: second, spot }); }
    } else if (kind === "call" && pass && pass.id === first) {
      const call = allCalls.find(a => a.index === Number(second));
      // Its calls are still being read: wait for them.
      if (!call && !reviewRead) return;
      if (call) { quietOpen.current = true; actions.listen(pass, call); }
    }
    setReopen(undefined);
  }, [reopen, current.reviewStatus, pass?.id, allCalls.length, reviewRead]); // eslint-disable-line react-hooks/exhaustive-deps
  useProjectBookmark(placeOnCut, openBookmark, panel);
  // Leaving a version saves its place on the working cut so returning restores it, while an unvisited version starts at 0:00.
  const versionCutPlaceRef = useRef<() => number | undefined>(placeOnCut);
  versionCutPlaceRef.current = () => callView ? callView.toWorking.toMedia(usePlayerStore.getState().time) : placeOnCut();
  useLayoutEffect(() => registerCutTimeReader(() => versionCutPlaceRef.current()), []);
  // Active timeline highlight from Scarlet's question: holds while the player is on the working cut and this question is still open.
  const activeQuestionSpot = questionSpot && pinnedQuestionTask && !source && !notesMode && !listening && !reviewingEdit && !suggestion
    && (!beta || replyThread?.id === questionSpot.threadId)
    ? questionSpot : undefined;
  const onVideo = openCall && conflict ? (heard && callTimeline ? `Current passage at ${clockLabel(heard.start)}` : undefined)
    : openCall && visit?.side === "before" ? `Showing cut at ${visit.label} · Before`
    : openCall ? (cutPosition ? `Showing ${cutPosition} · ${listening!.side === "after" ? "After" : "Before"}${pinnedCallVersion ? " · As reviewed" : ""}` : undefined)
    : suggestion ? `Showing the suggestion · ${side === "after" ? "After" : "Before"}${suggestionAsReviewed ? " · As reviewed" : ""}`
    : shownEdit && visiting ? `Showing cut at ${visiting.at} · Before`
    : shownEdit && appliedCut ? `Showing “${shownEdit.label}” · ${appliedSide === "after" ? "After" : "Before"}`
    : shownEdit ? `Showing “${openContinuousBroll?.label ?? shownEdit.label}” at ${clockLabel(reviewRange?.start ?? openContinuousBroll?.range.start ?? shownEdit.at ?? shownEdit.range.start)}`
    : activeQuestionSpot ? `Showing question section at ${compactClockRange(activeQuestionSpot.range.start, activeQuestionSpot.range.end)}`
    : chosenSource && source === chosenSource ? `Showing ${chosenSource.name}` : undefined;
  // A call's passage is shaded where its footage is on the working cut. One that can't be placed there shades nothing.
  // Anything still waiting on the editor's decision (an undecided call, suggestion, or flagged edit) gets a dashed edge;
  // once decided, or for any settled edit, its edge is solid.
  const callUndecided = !openCall || openCallBack || passChoices[openCall.index] === undefined;
  const editUndecided = !!shownEdit?.check && !reviewed(shownEdit);
  const callFocus = listening ? callView ? callView.focus : heard && callTimeline && focusAround(heard, callDuration ?? 0, conflict ? "Current passage" : `Cut · ${lengthLabel(heard.end - heard.start)}`) : undefined;
  const shownTransitionWord = shownEdit?.kind === "transition"
    ? editTransitionWord(shownEdit, shownChange ?? threadTimeline.originalChange, timeline)
    : undefined;
  const editLine = shownEdit && !appliedCut && !shownEdit.beforeCut && !shownEdit.rejected && !reviewRange
    ? threadTimeline.selectedMoment
      ? editFocus({ ...shownEdit, range: momentRange(threadTimeline.selectedMoment) }, cutDuration ?? 0, `${threadTimeline.selectedMoment.edits.length} edits`, firstKey(shownEdit))
      : openContinuousBroll
        ? editFocus({ ...shownEdit, kind: "broll", range: openContinuousBroll.range }, cutDuration ?? 0, "B-roll", openContinuousBroll.key)
        : editFocus(shownEdit, cutDuration ?? 0, shownTransitionWord, firstKey(shownEdit))
    : undefined;
  const pendingSpotFocus = activePendingSpot
    ? (() => {
        const busy = isWorking(activePendingSpot.task.state);
        const { start, end } = activePendingSpot.range;
        const bandLabel = end > start
          ? `${busy ? "Working" : "Queued"} · ${lengthLabel(end - start)}`
          : busy ? "Working…" : "Up next";
        const key = `spot:${activePendingSpot.task.id}:${activePendingSpot.openCount}`;
        const base = focusAround(activePendingSpot.range, cutDuration ?? 0, bandLabel, { tone: "kept", undecided: true, key })
          ?? { key, view: { start: 0, end: cutDuration ?? 0 }, band: activePendingSpot.range, bandLabel, tone: "kept" as const, undecided: true };
        return { ...base, keepView: activePendingSpot.keepView };
      })()
    : undefined;
  const questionFocus = activeQuestionSpot && cutDuration
    ? focusAround(activeQuestionSpot.range, cutDuration, "Question", {
        tone: "check",
        undecided: true,
        key: `question:${activeQuestionSpot.taskId}:${activeQuestionSpot.range.start}-${activeQuestionSpot.range.end}:${activeQuestionSpot.take}`,
      })
    : undefined;
  const lineFocus = listening ? callFocus ? { ...callFocus, ...callUndecided && { undecided: true }, ...(openCall && { key: `call:${openCall.askOrder ?? openCall.index}` }) } : undefined
    : places.length ? suggestionLine
    : appliedCut && afterFallback && fallbackAt !== undefined ? focusAround({ start: fallbackAt, end: fallbackAt }, afterDuration,
      `Cut · ${lengthLabel(appliedCut.end - appliedCut.start)}`, { undecided: editUndecided, key: `${cutKey}:after-current` })
    : appliedCut ? focusAround(appliedCut, beforeDuration, `Cut · ${lengthLabel(appliedCut.end - appliedCut.start)}`, { undecided: editUndecided, playbackEnd: afterListen?.end, key: cutKey })
    // Until the earlier version arrives, a line marks the join in the working cut and says how much came out there.
    : shownEdit?.beforeCut ? focusAround({ start: shownAt!, end: shownAt! }, cutDuration ?? 0,
      `Cut · ${lengthLabel(shownEdit.beforeCut.removed.end - shownEdit.beforeCut.removed.start)}`, { undecided: editUndecided })
    // A rejected edit is out of the video: its band is where it was, outlined, over the video as it runs without it.
    : shownEdit?.rejected ? focusAround(shownEdit.at !== undefined ? { start: shownEdit.at, end: shownEdit.at } : shownEdit.range, cutDuration ?? 0, "Rejected", { tone: "kept" })
    // Any other edit is drawn for what it did: a sound fix or a zoom keeps its footage, so After plays it.
    // A doubt Scarlet left is the passage it asks the editor to look at or hear: amber, as what waits on them is.
    : reviewRange ? focusAround(reviewRange, cutDuration ?? 0, "Check", { tone: "check" })
    // A moment is drawn across all of its edits, as it plays.
    : editLine ? editUndecided ? { ...editLine, undecided: true } : editLine
    : questionFocus ?? pendingSpotFocus;
  const playerView = suggestion || appliedCut ? undefined : !listening && focusThread && !source ? threadTimeline : undefined;
  // Each applied edit's dot names it, says where it sits and how long it runs, and quotes the change it came from.
  const editDot = (thread: Thread, e: ThreadEdit, title: string, at: number): TimelineDot => {
    const landed = justLanded(e.changeId) ? e.beforeCut || e.at !== undefined ? "cut" as const : "edit" as const : undefined;
    const change = changeForEdit([...thread.changes, ...thread.flagged ?? []], e);
    const kindWord = (e.kind === "transition" ? editTransitionWord(e, change, timeline) : undefined) ?? editKindWord(e);
    return { time: at, landed, landedAt: landed ? landedAt(e.changeId) : undefined, title, summary: e.label, edit: `${e.changeId}/${e.spot}`,
      detail: e.beforeCut ? `Cut · ${lengthLabel(e.beforeCut.removed.end - e.beforeCut.removed.start)}`
        : e.at !== undefined ? kindWord ?? "Cut" : [kindWord, span(e.range)].filter(Boolean).join(" · "),
      context: change?.description,
      // A press on the edit's marker opens it, as its row in the chat does.
      open: () => actions.openEdit(thread, e) };
  };
  /** A pass's edit by its time, as its row in the pass's list and the message box's tag say it: "Cut at 2:05". */
  const passEditName = (e: ThreadEdit, at: number) => `${e.beforeCut ? "Cut" : "Edit"} at ${clockLabel(at)}`;
  /** An edit's row title, matching Needs review, falling back to its time when blank. */
  const editHoverTitle = (e: Pick<ThreadEdit, "label" | "summary" | "reason">, fallback: string) =>
    ((e.reason && e.summary) || e.label)?.trim() || fallback;
  const passEditDot = (thread: Thread, e: ThreadEdit, at: number) => editDot(thread, e, passEditName(e, at), at);

  const [compareHost, setCompareHost] = useState<HTMLElement | null>(null);

  const passReviewed = useReviewed(current.id, passThread);
  const passRevising = useRevising(passThread);
  // The timeline marks the edits of the request picked in the chat, or of the one that's open, as the chat does:
  // filled once kept and amber while it asks for a look. With nothing picked it marks nothing, and another request's
  // edits draw nothing. An edit sent back for revision doesn't ask for a look until its new version arrives.
  const onLatest = !beta && !firstCuts?.size && marked?.id === focusThread?.id;
  const listShown = !!focusThread && openList === focusThread.id;
  // A pass's edits are all marked, except while the pass waits on the editor: then only the ones that ask for a look
  // are, and its other edits go in with the last call. They share a pill only with others like them.
  const passWaits = !!passThread && passThread.id === focusThread?.id && (waitingCalls.length > 0 ||
    passEdits.some(e => e.check && !passReviewed(e) && !passRevising(e)));
  // Continuous B-roll sections collapse multiple contiguous B-roll edits into one timeline dot at the section's start.
  const continuousBrollDots = useMemo(() => {
    const byMember = new Map<string, {
      key: string;
      range: TimeRange;
      label: string;
      on: boolean;
      state?: "check" | "kept";
      open?: () => void;
    }>();
    if (beta) {
      for (const sec of ["you", "low", "working", "done"] as const) {
        for (const row of railView.sections[sec]) {
          if (!row.continuousBroll || !row.stretch) continue;
          const info = {
            key: row.key,
            range: row.stretch,
            label: row.label,
            on: row.on,
            state: row.needs || row.asks ? "check" as const : row.decided ? "kept" as const : undefined,
            open: row.open,
          };
          for (const m of row.members) byMember.set(`${m.threadId}:${editKey(m.edit)}`, info);
        }
      }
    } else {
      for (const entry of dock.allEntries(threadIds)) {
        if (!entry.row.continuousBroll || !entry.row.stretch) continue;
        const info = {
          key: entry.key,
          range: entry.row.stretch,
          label: entry.row.label,
          on: entry.row.on,
          state: entry.row.needs || entry.row.asks ? "check" as const : entry.row.decided ? "kept" as const : undefined,
          open: entry.row.open,
        };
        const leadEdits = entry.row.edits?.length ? entry.row.edits : entry.row.edit ? [entry.row.edit] : [];
        for (const e of leadEdits) byMember.set(`${entry.threadId}:${editKey(e)}`, info);
        for (const extra of entry.row.extraThreadEdits ?? []) {
          for (const e of extra.edits) byMember.set(`${extra.threadId}:${editKey(e)}`, info);
        }
      }
    }
    return byMember;
  }, [beta, railView, dock, threadIds]);
  const drawnBrollDots = new Set<string>();
  const continuousBrollDot = (thread: Thread, e: ThreadEdit, baseDot: TimelineDot): TimelineDot | null | undefined => {
    const info = continuousBrollDots.get(`${thread.id}:${editKey(e)}`);
    if (!info) return undefined;
    if (drawnBrollDots.has(info.key)) return null;
    drawnBrollDots.add(info.key);
    const at = info.range.start;
    return {
      ...baseDot,
      time: at,
      title: `${shortTitle(thread.title)} · ${clockLabel(at)}`,
      summary: info.label,
      detail: `B-roll · ${span(info.range)}`,
      state: info.state ?? baseDot.state,
      current: info.on || baseDot.current,
      need: info.state === "check" ? (info.label.trim() || `Edit at ${clockLabel(at)}`) : undefined,
      open: info.open ?? baseDot.open,
    };
  };
  const numberedDots: TimelineDot[] = playerView && focusThread ? playerView.edits.flatMap((e): TimelineDot[] => {
    const state = reviewed(e) ? "kept" as const : e.check && !revisingEdit(e) ? "check" as const : undefined;
    const current = e === shownEdit;
    const brollInfo = continuousBrollDots.get(`${focusThread.id}:${editKey(e)}`);
    const effectiveState = brollInfo?.state ?? state;
    const effectiveCurrent = brollInfo?.on || current;
    // The new layout marks only what asks for a look and what is open.
    if (beta && effectiveState !== "check" && !effectiveCurrent) return [];
    const at = (state === "check" ? e.reviewRange?.start : undefined) ?? e.at ?? e.range.start;
    const need = state === "check" ? editHoverTitle(e, passEditNo.get(editKey(e))?.name ?? passEditName(e, at)) : undefined;
    const rawDot = beta && passFocused
      ? { ...passEditDot(focusThread, e, at), group: pass && passEditNum(e) !== undefined ? "pass" : undefined, state, current, need }
      : !beta && passWaits
        ? (state === "check" || current ? { ...passEditDot(focusThread, e, at), group: "pass", state, current, need } : undefined)
        : { ...editDot(focusThread, e, `${shortTitle(focusThread.title)} · ${clockLabel(at)}`, at), state, current, need };
    if (!rawDot) return [];
    const collapsed = continuousBrollDot(focusThread, e, rawDot);
    if (collapsed === null) return [];
    return [collapsed ?? rawDot];
  }) : [];
  // The waiting pass's edits that ask for a look are with its calls when the timeline is on another request. While the
  // timeline is the pass's own, its dots above draw them.
  const passDots: TimelineDot[] = !callsShown || !passThread || suggestion || (playerView && focusThread?.id === passThread.id) ? []
    : passEdits.flatMap(e => {
      if (!e.check || passReviewed(e) || passRevising(e)) return [];
      const at = e.reviewRange?.start ?? (e as ThreadEdit).at ?? e.range.start;
      const rawDot: TimelineDot = { ...passEditDot(passThread, e, at), group: "pass", state: "check" as const,
        need: editHoverTitle(e, passEditNo.get(editKey(e))?.name ?? passEditName(e, at)) };
      const collapsed = continuousBrollDot(passThread, e, rawDot);
      if (collapsed === null) return [];
      return [collapsed ?? rawDot];
    });
  // In the default full timeline, unresolved flags from older requests also need a way in. Their chat lists already
  // load positions on the current working cut. Use those positions only, so old versions cannot put a dot at the wrong time.
  // The new layout keeps every request's unresolved Needs review flags on the timeline.
  const showOtherFlags = beta ? !suggestion && !listening && !source : picked === undefined && !focus && !suggestion && !listening && !source;
  // With no request picked, the timeline marks every request's edits:
  // the editor let go of the picked band to see them all (2026-11-23). The waiting pass keeps its calls' dots.
  const showEvery = picked === null && !focus && !suggestion && !listening && !source;
  const drawnChecks = new Set([...numberedDots, ...passDots].filter(dot => dot.state === "check").map(dot => dot.edit));
  const otherFlags = showOtherFlags || showEvery ? [...ordered].reverse().flatMap(thread => {
    const review = backgroundReview.get(thread.id);
    if (!review || review.head !== head || thread.id === focusThread?.id || thread.id === passThread?.id) return [];
    return review.markers.flatMap(({ edit, state }) => {
      if (!showEvery && state !== "check") return [];
      const key = editKey(edit);
      if (drawnChecks.has(key)) return [];
      drawnChecks.add(key);
      const at = (state === "check" ? edit.reviewRange?.start : undefined) ?? edit.at ?? edit.range.start;
      const rawDot: TimelineDot = { ...editDot(thread, edit, `${shortTitle(thread.title)} · ${clockLabel(at)}`, at),
        ...!beta && { group: thread.id }, state, need: state === "check" ? editHoverTitle(edit, passEditName(edit, at)) : undefined };
      const collapsed = continuousBrollDot(thread, edit, rawDot);
      if (collapsed === null) return [];
      return [collapsed ?? rawDot];
    });
  }) : [];
  const olderFlaggedEdits = new Set(otherFlags.map(dot => dot.edit));
  const workingMarks = [...marks, ...numberedDots.filter(dot => !olderFlaggedEdits.has(dot.edit)), ...passDots, ...otherFlags];
  // A call shown on the version that still has the footage around it: each dot sits where its footage is there.
  const shownMarks = callView ? workingMarks.flatMap(dot => {
    const time = callView.toBase(dot.time);
    return time === null ? [] : [{ ...dot, time }];
  }) : workingMarks;
  const snapshotMarks = useMemo(() => shownMarks.map(dot => ({ time: dot.time, need: !!dot.need })), [shownMarks]);
  useRemoteWorkspaceSnapshot({
    project: current.project,
    timeline,
    media,
    threads: ordered,
    rail,
    marks: snapshotMarks,
    reviewStatus: current.reviewStatus,
  });
  // Once the edit or the list closes, the timeline stays with that request only while it still has an edit to check.
  // Otherwise it goes back: to a pass whose full list is still open in the chat, else to the latest request. The latest
  // request also takes it when it is new or has just applied an edit: the editor asked for something else.
  const latest = ordered.at(-1);
  const newest = latest && `${latest.id}/${latest.changes.filter(c => c.state === "approved").length}`;
  const followed = useRef(newest);
  // A request that is new or has just applied an edit takes the timeline from the one picked in the chat.
  const pickedAt = useRef(newest);
  if (pickedAt.current !== newest) { pickedAt.current = newest; if (picked !== undefined) setPicked(undefined); }
  // The latest arrival the editor has since gone elsewhere from: opening an edit of another request is where they want to be.
  const wentSince = useRef<string>(undefined);
  const flaggedEdits = useMemo(() => threadEdits.filter(e => !!e.check && !reviewed(e) && !revisingEdit(e)), [threadEdits, reviewed, revisingEdit]);
  const toCheck = flaggedEdits.length > 0;
  // What a request's markers last said. If they then fail to load, only a request known to have an edit to check stays.
  const known = useRef<{ threadId?: string; toCheck: boolean }>({ toCheck: false });
  if (focusThread && !threadTimeline.loading && !threadTimeline.error) known.current = { threadId: focusThread.id, toCheck };
  const settled = !threadTimeline.loading && (threadTimeline.error ? !(known.current.threadId === focusThread?.id && known.current.toCheck) : !toCheck);
  useEffect(() => {
    // The timeline has caught up with the latest request when it is on it. A request that arrives while it is
    // elsewhere stays to be followed until then.
    if (!focus || focus.threadId === latest?.id) followed.current = newest;
    if (!focus) {
      // A list that opened in the moment its request's last edit closed: the list has the timeline while it is open.
      if (openList) setFocus({ threadId: openList });
      return;
    }
    const arrived = followed.current !== newest && wentSince.current !== newest;
    // An open edit keeps the timeline, also while its markers load again. If they failed, an arrival takes it.
    if (focus.changeId || openList === focus.threadId || (threadTimeline.chosen && !(arrived && threadTimeline.error))) return;
    // An edit that is no longer in its request's list is let go, so it can't come back half open later.
    threadTimeline.clear();
    if (openList) {
      // The open list has the timeline while it is open. The latest request gets its turn back when the list closes.
      wentSince.current = undefined;
      if (focus.threadId === latest?.id) followed.current = undefined;
      return setFocus({ threadId: openList });
    }
    if (arrived || settled) setFocus(undefined);
  }, [focus, threadTimeline.chosen, threadTimeline.error, openList, newest, settled]); // eslint-disable-line react-hooks/exhaustive-deps
  const shownIndex = reviewingEdit ? threadEdits.indexOf(reviewingEdit) : -1;
  // An edit made in several places is one edit, as the request's list shows it: one row, counted once in "1 of 3" and
  // in Needs review, and ↑ ↓ and Keep go from edit to edit. A pass lists each of its edits on a line of its own.
  // A pass's list goes by moments: edits that play as one change are one row, kept together, and ↑ ↓ step from moment
  // to moment. An edit of a moment opened on its own from under the moment's row is a row of its own, beside the
  // moment's other edits, and Keep keeps just that one.
  const openMoment = threadTimeline.single && reviewingEdit ? threadTimeline.moments?.find(m => m.edits.includes(reviewingEdit)) : undefined;
  const editsByRow = useMemo(() => threadTimeline.moments
    ? threadTimeline.moments.flatMap(m => m === openMoment ? m.members.map(e => [e]) : [m.edits]) : threadTimeline.rows,
  [threadTimeline.moments, threadTimeline.rows, openMoment]);
  const openOnItsOwn = (edit: ThreadEdit) => !!openMoment?.edits.includes(edit);
  const shownRow = reviewingEdit ? editsByRow.findIndex(row => row.includes(reviewingEdit)) : -1;
  const waitingEdit = (e: ThreadEdit) => !!e.check && !reviewed(e) && !revisingEdit(e);
  // Which of each request's lists the chat shows: ↑ ↓ and Keep go by the rows of that tab.
  const explicitAllDock = dock.explicitAllReport(threadIds);
  const focusList = focusThread ? lists[focusThread.id] : undefined;
  const passList = !beta && dockHasTabs && !explicitAllDock ? dockList : passThread ? lists[passThread.id] : undefined;
  const passIsFocus = !!pass && !!passThread && passThread.id === focusThread?.id;
  const passEditList = passThread?.id === focusThread?.id && threadTimeline.edits.length > 0 ? threadTimeline.edits : passEdits;
  // The waiting pass's calls and flagged edits together, in the order Needs review lists them: by time, as its rows lead
  // with their times (the editor's call, 2026-11-24).
  const passForYouItems = pass && passThread ? passForYouOrder(
    allCalls.map(call => ({ call, at: listedAt.get(call.index) ?? call.start, num: callNo.get(call.index), waiting: waiting(call) })),
    passEditList.filter(e => !!e.check).map(edit => ({
      edit, at: (edit as ThreadEdit).at ?? edit.range.start, num: passEditNum(edit), waiting: !passReviewed(edit) && !passRevising(edit),
    })),
    false,
  ) : [];
  const { decidedCallEditKeys, decidedCallRows } = useMemo(
    () => decidedPassCalls(pass && passThread?.id === focusThread?.id ? undefined : focusThread, threadEdits, threadTimeline.rejected, threadTimeline.keptCalls),
    [pass, passThread?.id, focusThread, threadEdits, threadTimeline.rejected, threadTimeline.keptCalls],
  );
  // Whether the request has something for the editor to review, now or decided: its rows are then under Needs review,
  // Working and Done in the chat, as its block there works it out. With nothing to review it has one list of every edit.
  const asksEditor = (run?: { state: Task["state"] }) => run?.state === "waiting_for_user";
  const focusTabbed = (passIsFocus && allCalls.length > 0) || decidedCallRows.length > 0
    || threadEdits.some(e => !!e.check || decidedCallEditKeys.has(editKey(e)))
    || threadTimeline.rejected.some(e => !!e.wasCheck || decidedCallEditKeys.has(editKey(e)));
  const activeFocusList = !beta && dockHasTabs && !explicitAllDock && focusTabbed ? dockList : focusList;
  // A flagged edit not yet kept says its place among the ones still to check, as a call does.
  const flaggedRows = useMemo(() => editsByRow.filter(row => row.some(waitingEdit)), [editsByRow, reviewed, revisingEdit]); // eslint-disable-line react-hooks/exhaustive-deps
  const waitingPassForYouEdits = passIsFocus ? passForYouItems.filter((item): item is Extract<PassForYouItem<Call, ThreadEdit>, { kind: "edit" }> => item.kind === "edit" && item.waiting) : [];
  // The three-column layout's Needs review holds every request's rows, and ↑ ↓ step through them all: there the place
  // and the total are the column's own, so the card and the column's count agree. The two-column layout's are the request's.
  const railWaits = beta ? railView.sections.you.filter(row => row.countsAsNeed) : undefined;
  const editPlace = reviewingEdit && waitingEdit(reviewingEdit)
    ? (railWaits ? railWaits.findIndex(row => row.key === openRailRow?.key)
      : passIsFocus ? waitingPassForYouEdits.findIndex(item => matchesEdit(item.edit, reviewingEdit)) : flaggedRows.indexOf(editsByRow[shownRow]!))
    : -1;
  const flaggedCount = railWaits ? railWaits.length : passIsFocus ? waitingPassForYouEdits.length : flaggedRows.length;
  const closeEdit = () => { clearSpotlight(); player.pause(); threadTimeline.clear(); if (beta) setFocus(undefined); };
  // Every row of a request's lists is under exactly one tab (`rowPlace`), and the stops below are those rows as ↑ ↓
  // and Keep go through them: the chat draws its tabs by the same rule, so both agree on a tab's rows. A request that
  // asks the editor a question about a cut or an edit waits on them, so its row is Needs review's.
  const passWaitingEdit = (e: ThreadEdit) => !!e.check && !passReviewed(e) && !passRevising(e);
  // A flagged edit whose revision has stopped to ask the editor something waits on them again, as a call that asks does.
  const waitsOrAsks = (e: ThreadEdit) => waitingEdit(e) || (!!e.check && asksEditor(revisingEdit(e)));
  const passWaitsOrAsks = (e: ThreadEdit) => passWaitingEdit(e) || (!!e.check && asksEditor(passRevising(e)));
  const callWaitsOrAsks = (call: Call) => waiting(call) || (sentBack(call.index) && asksEditor(cutRuns.get(call.index)));
  const passEditRows = useMemo(() => passThread?.id === focusThread?.id && threadTimeline.edits.length > 0 && threadTimeline.moments
    ? threadTimeline.moments.map(m => m.edits) : listMoments(passEdits).map(m => m.edits) as ThreadEdit[][],
  [passThread?.id, focusThread?.id, threadTimeline.edits.length, threadTimeline.moments, passEdits]);
  const callStops = () => allCalls.map(call => ({ call, at: listedAt.get(call.index) ?? call.start, num: callNo.get(call.index),
    place: waiting(call) ? "you" as const : !sentBack(call.index) ? "done" as const : asksEditor(cutRuns.get(call.index)) ? "you" as const : "working" as const }));
  type Stop = ReviewStop<ThreadEdit, Call>;
  /** The focused request's stops: its rows of edits, the pass's calls when it is the pass's, and what was rejected. */
  const focusStopsNow = (): Stop[] => reviewStops({
    rows: editsByRow,
    place: row => rowPlace(row, { waits: waitsOrAsks, sent: e => !!revisingEdit(e),
      kept: e => reviewed(e) || decidedCallEditKeys.has(editKey(e)) }),
    num: passIsFocus ? passEditNum : undefined,
    calls: passIsFocus ? callStops() : [],
    gone: threadTimeline.rejected.map(e => ({ at: e.range.start, num: passIsFocus ? passEditNum(e) : undefined })),
  });
  /** The waiting pass's stops, also while the timeline is on another request. */
  const passStopsNow = (): Stop[] => passIsFocus ? focusStopsNow() : reviewStops({
    rows: passEditRows,
    place: row => rowPlace(row, { waits: passWaitsOrAsks, sent: e => !!passRevising(e), kept: e => passReviewed(e) }),
    num: passEditNum, calls: callStops(),
    gone: (passThread ? rejectedPassEdits : noEdits).map(e => ({ at: e.range.start, num: passEditNum(e) })),
  });
  // A pass's lists go by time, the order their rows are drawn in, so ↑ ↓ and Keep step down the list; any other
  // request's keep the order its edits are listed in.
  const focusOrder: ListOrder = threadTimeline.moments ? { numbers: false } : undefined;
  const passOrder: ListOrder = { numbers: false };
  // In the new layout every request's rows are in the column of edits, each under one of its parts.
  const focusStops = reviewingEdit && (beta || focusTabbed) ? focusStopsNow() : [];
  const hereStop = reviewingEdit ? focusStops.find(stop => stop.row?.includes(reviewingEdit)) : undefined;
  const here = reviewingEdit ? { at: reviewingEdit.at ?? reviewingEdit.range.start, num: passIsFocus ? passEditNum(reviewingEdit) : undefined } : undefined;
  // The edit open is a low-risk row of the column: one Scarlet didn't flag that the editor hasn't decided. One just
  // rejected is no row any more: it is low risk if Scarlet hadn't flagged it, unless Working or Done is the list shown.
  const onLowRisk = openRailRow ? openRailRow.section === "low"
    : hereStop ? hereStop.place === "optional"
    : tabShown(focusList) === "you" && !!reviewingEdit && !reviewingEdit.check && !reviewingEdit.wasCheck;
  /** What ↑, ↓ or Keep opens for a stop: its call, or the edit its row is opened by. */
  const stopTarget = (stop: Stop | undefined, lead: (row: readonly ThreadEdit[]) => ThreadEdit): { call: Call } | { edit: ThreadEdit } | undefined =>
    !stop ? undefined : stop.call ? { call: stop.call } : stop.row ? { edit: lead(stop.row) } : undefined;
  const isSteppableRailRow = (row: UnifiedRailRow) => !!row.open && !row.rejected && !row.skipped;
  function nextRowAfter(list: readonly UnifiedRailRow[], current: UnifiedRailRow | undefined, whereAt: number): UnifiedRailRow | undefined {
    const idx = current ? list.findIndex(r => r.key === current.key) : -1;
    if (idx >= 0) return list[idx + 1] ?? (idx > 0 ? list[0] : undefined);
    const filtered = current ? list.filter(r => r.key !== current.key) : list;
    return filtered.find(r => r.at > whereAt) ?? filtered[0];
  }
  function editBeside(delta: number): { edit: ThreadEdit } | { call: Call } | undefined {
    if (!reviewingEdit) return undefined;
    // In the new layout ↑ and ↓ step through the part of the column the open row is in.
    if (beta) return stopTarget(rowBeside(sectionStops(focusStops, focusList, onLowRisk, focusOrder), hereStop, here!, delta, focusOrder),
      row => row.find(waitsOrAsks) ?? row[0]!);
    // Under the tabs, ↑ and ↓ step through the rows of the tab shown, in its order: Needs review's waiting rows, then the
    // optional ones while that line is open; Working's; Done's. From an edit that isn't a row there (one just rejected,
    // or one of another tab) they step to the row after or before where it is.
    if (focusTabbed) return stopTarget(rowBeside(stopsShown(focusStops, activeFocusList, focusOrder), hereStop, here!, delta, focusOrder),
      row => row.find(waitsOrAsks) ?? row[0]!);
    // With one list of every edit they step through them all. A rejected edit is no row of the list, just rejected or
    // open again from its row: from it they step to the edit after or before where it was.
    if (shownRow < 0) {
      const was = reviewingEdit.at ?? reviewingEdit.range.start, timeOf = (other: ThreadEdit[]) => other[0]!.at ?? other[0]!.range.start;
      // An edit at the very place it was, as the rest of its moment can be, is the one after it.
      const row = delta > 0 ? editsByRow.find(other => timeOf(other) >= was) : editsByRow.findLast(other => timeOf(other) < was);
      return row && { edit: row[0]! };
    }
    const row = editsByRow[shownRow + delta];
    return row && { edit: row.find(waitsOrAsks) ?? row[0]! };
  }
  // ↑ and ↓ reach the log as a bare key: this says which call they went to.
  function stepToCall(change: Change, call: Call) {
    appLog("action", "step", { to: "call", call: callNo.get(call.index), of: allCalls.length, change: change.id, cut: call.index });
    actions.listen(change, call);
  }
  function openSteppedDockEntry(next: DockEntry | undefined) {
    if (!next) return;
    if (next.row.callIndex !== undefined && pass) {
      const call = allCalls.find(a => a.index === next.row.callIndex);
      if (call) { stepToCall(pass, call); return; }
    }
    if (next.row.edit) {
      const order = next.row.editOrder;
      appLog("action", "step", { to: "edit", edit: order?.index ?? 1, of: order?.of ?? 1, change: next.row.edit.changeId });
    }
    (next.row.stepOpen ?? next.row.open)?.();
  }
  function stepInRail(delta: 1 | -1) {
    if (openMoment && reviewingEdit) {
      const subIdx = openMoment.members.indexOf(reviewingEdit);
      const subNext = subIdx >= 0 ? openMoment.members[subIdx + delta] : undefined;
      if (subNext) {
        actions.playEdit(subNext, true);
        return;
      }
    }
    const view = rail.view();
    const current = (reviewingEdit && focusThread ? view.findForEdit(focusThread.id, reviewingEdit) : undefined)
      ?? (openCall && passThread ? view.findForCall(passThread.id, openCall.index) : undefined)
      ?? (reviewingEdit || openCall ? view.findOpen() : undefined);
    const section: RailSection = current?.section
      ?? (reviewingEdit ? (onLowRisk ? "low" : tabShown(focusList)) : openCall ? tabShown(passList) : "you");
    const whereAt = reviewingEdit ? (reviewingEdit.at ?? reviewingEdit.range.start)
      : openCall ? (listedAt.get(openCall.index) ?? openCall.start)
      : 0;
    const list = view.sections[section].filter(isSteppableRailRow);
    let next: UnifiedRailRow | undefined;
    if (!reviewingEdit && !openCall) {
      next = delta > 0 ? list[0] : list.at(-1);
    } else {
      const idx = current ? list.findIndex(r => r.key === current.key) : -1;
      if (idx >= 0) next = list[idx + delta];
      else next = delta > 0 ? list.find(r => r.at >= whereAt) : list.findLast(r => r.at < whereAt);
    }
    if (next) {
      if (next.isCall && next.callIndex !== undefined && pass && next.threadId === passThread?.id) {
        appLog("action", "step", { to: "call", call: callNo.get(next.callIndex), of: allCalls.length, change: pass.id, cut: next.callIndex });
      } else if (next.editRef) {
        appLog("action", "step", { to: "edit", change: next.editRef.changeId });
      }
      next.open?.();
      return;
    }
    // Past the end of flagged rows, ↓ continues into Safe edits only when Safe edits is already open;
    // above Safe edits, ↑ goes back into flagged rows. Working and Done stay within their own unified lists.
    if (section === "you" && delta > 0 && railOpen.low) view.sections.low.find(isSteppableRailRow)?.open?.();
    else if (section === "low" && delta < 0) view.sections.you.findLast(isSteppableRailRow)?.open?.();
  }
  function stepEdit(delta: number) {
    if (beta) return stepInRail(delta > 0 ? 1 : -1);
    const explicitAll = dock.explicitAllReport(threadIds);
    if (dockHasTabs && !explicitAll && reviewingEdit) {
      // Stepping inside an unfolded moment's individual edits stays within that moment first.
      if (openMoment) {
        const at = openMoment.members.indexOf(reviewingEdit);
        const member = at >= 0 ? openMoment.members[at + delta] : undefined;
        if (member) {
          appLog("action", "step", { to: "edit", edit: threadEdits.indexOf(member) + 1, of: threadEdits.length, change: member.changeId });
          actions.playEdit(member, true);
          return;
        }
      }
      const nav = dock.tabNavigable(threadIds, dockList);
      const current = nav.find(e => e.row.on || e.members?.some(m => m.on));
      const hereAt = reviewingEdit.at ?? reviewingEdit.range.start;
      const tier = reviewingEdit.check || reviewingEdit.wasCheck ? "you" : "optional";
      const next = stepInDock(nav, current, { at: hereAt, threadId: focusThread?.id, tier }, delta);
      openSteppedDockEntry(next);
      return;
    }
    const next = editBeside(delta);
    if (!next) return;
    if ("call" in next && pass) return stepToCall(pass, next.call);
    if ("edit" in next) {
      // ↑ and ↓ reach the log as a bare key: this says which edit they went to.
      appLog("action", "step", { to: "edit", edit: threadEdits.indexOf(next.edit) + 1, of: threadEdits.length, change: next.edit.changeId });
      actions.playEdit(next.edit, openOnItsOwn(next.edit));
    }
  }
  function callBeside(delta: number): { call: Call } | { edit: ThreadEdit } | undefined {
    if (!pass || !passThread) return undefined;
    // The rows of the tab the pass's block shows, a call or an edit. From nothing, ↓ starts on its first row and ↑ on its last.
    const stops = passStopsNow();
    // The new layout lists Needs review's waiting rows before its low-risk ones.
    const list = stopsShown(stops, passList, passOrder, beta);
    const next = openCall
      ? rowBeside(list, stops.find(stop => stop.call?.index === openCall.index), { at: listedAt.get(openCall.index) ?? openCall.start, num: callNo.get(openCall.index) }, delta, passOrder)
      : delta > 0 ? list[0] : list.at(-1);
    return stopTarget(next, row => row.find(passWaitsOrAsks) ?? row[0]!);
  }
  // Keep goes to the next row in Needs review's list: with low risk edits included, the very next row down that one list
  // (flagged edit, call or low risk edit alike), wrapping to what still waits at the end, and closing once none is
  // left; with low risk edits off, the next row that waits, wrapping to earlier ones. A request with one list of
  // every edit goes down that list to the next row that hasn't been kept.
  const unkeptEdit = (e: ThreadEdit) => !e.check && !reviewed(e) && !revisingEdit(e);
  const stillWaits = (waits: (e: ThreadEdit) => boolean) => (stop: Stop) => stop.call ? callWaitsOrAsks(stop.call) : !!stop.row?.some(waits);
  const reviewable = (waits: (e: ThreadEdit) => boolean) => (stop: Stop) => stop.place === "optional" ? !!stop.row : stillWaits(waits)(stop);
  const waitingStops = rowsOfTab(focusStops, "you", false, focusOrder).filter(stillWaits(waitsOrAsks));
  const keepStops = activeFocusList === "all" ? rowsOfTab(focusStops, "you", true, focusOrder).filter(reviewable(waitsOrAsks)) : waitingStops;
  // In the new layout Keep on a low-risk row goes to the next low-risk row, wrapping to the earlier ones; on any other
  // row to the next one that waits, wrapping to the earlier ones.
  const lowStops = inListOrder(focusStops.filter(stop => stop.place === "optional" && !!stop.row), focusOrder);
  const afterKeep = !reviewingEdit ? undefined
    : beta ? rowAfter(onLowRisk ? lowStops : waitingStops, hereStop, here!, focusOrder)
    : !focusTabbed ? undefined
    : activeFocusList === "all"
      ? rowNext(keepStops, hereStop, here!, focusOrder) ?? waitingStops.find(stop => stop !== hereStop)
      : rowAfter(waitingStops, hereStop, here!, focusOrder);
  const afterListKeep = !beta && reviewingEdit && !focusTabbed ? keepGoesTo<Call>(editsByRow, shownRow, e => unkeptEdit(e) || waitsOrAsks(e), []) : undefined;
  // Keep reaches a moment as ↑ ↓ do: whole, at the edit it is named for, however much of it is kept already. The
  // first of its edits still to keep would open alone and unfold the moment.
  const momentLead = (edit: ThreadEdit) => threadTimeline.moments ? editsByRow.find(row => row.includes(edit))?.[0] ?? edit : edit;
  const nextAfterKeep = stopTarget(afterKeep, row => row.find(waitsOrAsks) ?? momentLead(row.find(unkeptEdit) ?? row[0]!)) ?? afterListKeep;
  const nextEditAfterKeep = nextAfterKeep && "edit" in nextAfterKeep ? afterKeep ? nextAfterKeep.edit : momentLead(nextAfterKeep.edit) : undefined;
  const nextCallAfterKeep = nextAfterKeep && "call" in nextAfterKeep ? nextAfterKeep.call : undefined;
  // Keep or Reject edit on a call goes on the same way: to the next row in Needs review's list (including low risk edits when shown).
  const openStops = listening && pass ? passStopsNow() : [];
  const callHereStop = listening ? openStops.find(stop => stop.call?.index === listening.index) : undefined;
  const callHere = listening ? { at: listedAt.get(listening.index) ?? listening.cut.start, num: callNo.get(listening.index) } : undefined;
  const passWaitingStops = rowsOfTab(openStops, "you", false, passOrder).filter(stillWaits(passWaitsOrAsks));
  const passKeepStops = passList === "all" ? rowsOfTab(openStops, "you", true, passOrder).filter(reviewable(passWaitsOrAsks)) : passWaitingStops;
  const afterCallDecision = !listening || !pass ? undefined
    : !beta && passList === "all"
      ? rowNext(passKeepStops, callHereStop, callHere!, passOrder) ?? passWaitingStops.find(stop => stop !== callHereStop)
      : rowAfter(passWaitingStops, callHereStop, callHere!, passOrder);
  const nextAfterCallDecision = stopTarget(afterCallDecision, row => row.find(passWaitsOrAsks) ?? row[0]!);
  const onCall = !!openCall && !openCallBack && !reviewingEdit;
  const upcomingCall = onCall ? (nextAfterCallDecision && "call" in nextAfterCallDecision ? nextAfterCallDecision.call : undefined) : nextCallAfterKeep;
  const upcomingEdit = onCall ? (nextAfterCallDecision && "edit" in nextAfterCallDecision ? nextAfterCallDecision.edit : undefined) : nextEditAfterKeep;
  const editRevision = reviewingEdit ? revisingEdit(reviewingEdit) : undefined;
  const editRevisionTask = editRevision ? tasks.find(t => t.id === editRevision.id) : undefined;
  const editSentBack = !!editRevision;
  // A revision that stopped to ask the editor something keeps its edit's card up, with the question on it. The edit is
  // still in the video as it was, so it plays and compares as before; only its decisions wait for the answer.
  const editAsks = editRevisionTask?.state === "waiting_for_user" && editRevisionTask.question ? editRevisionTask : undefined;
  // In the new layout that question is answered in the message box while its edit is open.
  const answeringEdit = beta && !!reviewingEdit && !!editAsks;
  const activeReview = workspaceActive && !source && (!editSentBack || !!editAsks);
  const [priorityRow, setPriorityRow] = useState<HoveredReviewRow>();
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const unsubscribe = hoveredRow.subscribe(row => {
      clearTimeout(timer);
      // A pointer passing over the list on its way elsewhere doesn't displace a parked cut.
      timer = setTimeout(() => setPriorityRow(row), 120);
    });
    return () => { clearTimeout(timer); unsubscribe(); };
  }, [hoveredRow]);
  const forYouOrder = passForYouItems.map(item => `${item.kind}:${item.kind === "call" ? item.call.index : editKey(item.edit)}:${item.waiting ? 1 : 0}`).join(",");
  // Where ↑ goes from the open edit or call, so going back isn't cold either.
  const prevFromEdit = reviewingEdit ? editBeside(-1) : undefined;
  const prevFromCall = onCall ? callBeside(-1) : undefined;
  const previousEdit = reviewingEdit ? (prevFromEdit && "edit" in prevFromEdit ? prevFromEdit.edit : undefined)
    : prevFromCall && "edit" in prevFromCall ? prevFromCall.edit : undefined;
  const previousCall = onCall ? (prevFromCall && "call" in prevFromCall ? prevFromCall.call : undefined)
    : prevFromEdit && "call" in prevFromEdit ? prevFromEdit.call : undefined;
  const reviewQueue = useMemo(() => {
    if (!activeReview || !timeline || head !== timeline.version) return [];
    const queue = new Map<string, CutToPrepare>();
    const add = (key: string, target?: CutToPrepare) => {
      if (target && !queue.has(key)) queue.set(key, { ...target, key });
    };
    const addCall = (call?: CutAssessment) => {
      if (!pass || !call) return;
      const prior = returningCall?.index === call.index ? returningCall : undefined;
      const availableReview = prior ? review : liveReview;
      if (!availableReview) return;
      const target = callToPrepare(prior?.previous ?? pass, prior?.call ?? call, prior ? placed : placeCut(call), timeline,
        availableReview, cutDuration ?? undefined, prior ? listenRemovals : passRemovals);
      if (!target) return;
      if (openCall?.index === call.index && !preparedCall) {
        // The card already owns its cold draft and historical-version reads. Reuse them when they arrive.
        if (!callTimeline || (needsSingleCut && !single.preview) || (listening?.side === "after" && versionAfter && !savedAfter.timeline)) return;
        target.before = callTimeline;
        if (target.after && savedAfter.timeline) target.after = { ...target.after, version: savedAfter.timeline };
      }
      add(callPlaybackKey(call.index, typeof target.before === "string" ? target.before : target.before.version), target);
    };
    const addEdit = (edit: ThreadEdit, thread: Thread | undefined, edits: ThreadEdit[]) => {
      if (!edit.beforeCut || !thread) return;
      const base = edit === reviewingEdit ? cutBase : viewBaseOf(edit, thread, edits);
      const target = editToPrepare(edit, cutChange(edit, thread.changes), edits, afterOf, base);
      if (!target) return;
      if (edit === reviewingEdit) {
        if (!beforeTimeline || !appliedCut || (appliedSide === "after" && afterSource && !afterTimeline)) return;
        // The card has already placed it, on its earlier version or its own.
        target.before = beforeTimeline;
        target.cut = appliedCut;
        delete target.base;
        if (rebasedCut) target.nearby = [];
        if (target.after && afterTimeline) target.after = { ...target.after, version: afterTimeline, ...rebasedCut && { removed: undefined } };
      }
      add(editPlaybackKey(edit, target.after && (typeof target.after.version === "string" ? target.after.version : target.after.version.version), base), target);
    };
    // An editor can open a cold card before its row is reached. Finish that audition file while its stream plays.
    if (openCall && (!openCallBack || returningCall) && !conflict) addCall(openCall);
    if (reviewingEdit) addEdit(reviewingEdit, focusThread, threadEdits);
    if (priorityRow) {
      if (priorityRow.call !== undefined && priorityRow.threadId === passThread?.id)
        addCall(allCalls.find(call => call.index === priorityRow.call && !sentBack(call.index)));
      if (priorityRow.editKey) {
        const thread = focusThread?.id === priorityRow.threadId ? focusThread : passThread?.id === priorityRow.threadId ? passThread : undefined;
        const edits = thread === focusThread ? threadEdits : passEdits;
        const hovered = thread && edits.find(e => !!e.beforeCut && editKey(e) === priorityRow.editKey);
        if (hovered && !(thread === focusThread ? revisingEdit : passRevising)(hovered)) addEdit(hovered, thread, edits);
      }
    }
    addCall(upcomingCall);
    if (upcomingEdit) addEdit(upcomingEdit, onCall ? passThread : focusThread, onCall ? passEditList : threadEdits);
    // After the next one, the one before: the editor steps back less often than on.
    if (previousCall && !sentBack(previousCall.index)) addCall(previousCall);
    if (previousEdit && !(onCall ? passRevising : revisingEdit)(previousEdit)) addEdit(previousEdit, onCall ? passThread : focusThread, onCall ? passEditList : threadEdits);
    for (const item of passForYouItems) {
      if (!item.waiting) continue;
      if (item.kind === "call") addCall(item.call);
      else addEdit(item.edit, passThread, passEditList);
    }
    if (passThread?.id !== focusThread?.id) flaggedEdits.forEach(edit => addEdit(edit, focusThread, threadEdits));
    // Among settled cuts warm the first visible row, then the one reached by Keep or the arrow keys.
    const visible = !openCall && (listShown || onLatest) && (reviewingEdit ? nextEditAfterKeep : threadEdits.find(e => !!e.beforeCut && !revisingEdit(e)));
    if (visible) addEdit(visible, focusThread, threadEdits);
    return [...queue.values()];
  }, [activeReview, timeline, head, pass, review, liveReview, returningCall, placed, forYouOrder, openCall?.index, openCallBack, conflict, onCall, reviewingEdit, upcomingCall, upcomingEdit,
    flaggedEdits, threadEdits, passEditList, passEdits, passThread, focusThread, toWorkingCut, placing, priorityRow, listShown, onLatest, nextEditAfterKeep, previousEdit, previousCall,
    beforeTimeline, afterTimeline, appliedSide, madeBy, callTimeline, needsSingleCut, single.preview, listening?.side, versionAfter, savedAfter.timeline, !!preparedCall]); // eslint-disable-line react-hooks/exhaustive-deps
  const openVersion = versionBefore ?? head;
  const openCut = !activeReview ? undefined : beforeCut ?? (openCall && openVersion && heard ? { version: openVersion, removed: heard } : undefined);
  const openPlaybackKey = reviewingEdit ? editPlaybackKey(reviewingEdit, appliedAfterVersion, cutBase)
    : listening && beforeVersion ? callPlaybackKey(listening.index, beforeVersion) : undefined;
  const nextCutPlayback = usePrepareReviewCuts(shownProject, current.renderSettingsRevision, reviewQueue, draftCache, preparedCandidates,
    openCut && { ...openCut, key: openPlaybackKey });

  // ⌘Z takes a Keep back, and opens this edit again. It goes by the name its tag in the box has.
  const undoneEdit = (edit: ThreadEdit) => {
    const target = threadTimeline.selectedTarget;
    const named = target && (cutName(target) ?? targetName(target));
    return { edit: { changeId: edit.changeId, spot: edit.spot, ...(threadTimeline.single && { single: true }) },
      ...(named && { name: threadTimeline.selectedMoment ? `${threadTimeline.selectedMoment.edits.length} edits` : tagOf(named) }) };
  };
  function keepShown() {
    if (beta) return keepShownInColumn();
    if (!reviewingEdit || !focusThread) return;
    // K reaches the log as a bare key, and the button as "Keep": this says which edit was kept.
    appLog("action", "keep-edit", { edit: shownIndex + 1, of: threadEdits.length, change: reviewingEdit.changeId, flagged: !!reviewingEdit.check || undefined });
    // An edit made in several places — or a continuous B-roll section spanning requests — is kept together as one row.
    const byThread = new Map<string, Omit<ThreadEdit, "at">[]>();
    if (openContinuousBroll && openContinuousBroll.members.length > 0) {
      for (const member of openContinuousBroll.members) {
        const list = byThread.get(member.threadId);
        if (list) {
          if (!list.some(e => editKey(e) === editKey(member.edit))) list.push(member.edit);
        } else byThread.set(member.threadId, [member.edit]);
      }
    } else {
      byThread.set(focusThread.id, editsByRow[shownRow] ?? [reviewingEdit]);
    }
    const primaryEdits = byThread.get(focusThread.id) ?? [];
    // ⌘Z takes back what this Keep kept, and no more: an edit of the row kept on its own earlier stays kept.
    const primaryFresh = notYetKept(current.id, focusThread.id, primaryEdits);
    const extraParts: { threadId: string; refs: Omit<ThreadEdit, "at">[] }[] = [];
    for (const [tid, edits] of byThread) {
      if (tid === focusThread.id) continue;
      const fresh = notYetKept(current.id, tid, edits);
      if (fresh.length) extraParts.push({ threadId: tid, refs: fresh });
    }
    let keptAny = false;
    if (primaryEdits.length && keepEdits(current.id, focusThread.id, primaryEdits, head ?? undefined)) {
      keptAny = true;
      if (primaryFresh.length > 1) recordEditReviews(current.id, primaryFresh, "keep");
      else recordEditReview(current.id, threadTimeline.selectedTarget, "keep");
    }
    for (const part of extraParts) {
      if (keepEdits(current.id, part.threadId, part.refs, head ?? undefined)) {
        keptAny = true;
        recordEditReviews(current.id, part.refs, "keep");
      }
    }
    if (keptAny) {
      recordUndo({
        kind: "keep",
        word: reviewingEdit.marker ? "Done" : "Keep",
        projectId: current.id, branch: activeBranch, branchId: current.project.branchId,
        threadId: focusThread.id,
        refs: primaryFresh,
        ...(extraParts.length > 0 && { extraParts }),
        ...undoneEdit(reviewingEdit),
      });
    }
    moveOnFromShown();
  }
  /** Keep in the new layout: a combined row of the column keeps every edit under it. */
  function keepShownInColumn() {
    if (!reviewingEdit || !focusThread) return;
    // Already-kept edits opened from Done have nothing left to keep; close the card cleanly.
    const unified = !openMoment ? rail.view().findForEdit(focusThread.id, reviewingEdit) : undefined;
    if (unified?.section === "done") { closeEdit(); return; }
    const kept = unified;
    // K reaches the log as a bare key, and the button as "Keep": this says which edit was kept.
    appLog("action", "keep-edit", { edit: shownIndex + 1, of: threadEdits.length, change: reviewingEdit.changeId, flagged: !!reviewingEdit.check || undefined });
    // A combined row across requests keeps all of its underlying edits together.
    const byThread = new Map<string, Omit<ThreadEdit, "at">[]>();
    if (kept && kept.members.length > 0) {
      for (const member of kept.members) {
        const list = byThread.get(member.threadId);
        if (list) {
          if (!list.some(e => editKey(e) === editKey(member.edit))) list.push(member.edit);
        } else byThread.set(member.threadId, [member.edit]);
      }
    } else {
      byThread.set(focusThread.id, editsByRow[shownRow] ?? [reviewingEdit]);
    }
    const primaryEdits = byThread.get(focusThread.id) ?? [];
    const primaryFresh = notYetKept(current.id, focusThread.id, primaryEdits);
    const extraParts: { threadId: string; refs: Omit<ThreadEdit, "at">[] }[] = [];
    for (const [tid, edits] of byThread) {
      if (tid === focusThread.id) continue;
      const fresh = notYetKept(current.id, tid, edits);
      if (fresh.length) extraParts.push({ threadId: tid, refs: fresh });
    }
    let keptAny = false;
    if (primaryEdits.length && keepEdits(current.id, focusThread.id, primaryEdits, head ?? undefined)) {
      keptAny = true;
      if (primaryFresh.length > 1) recordEditReviews(current.id, primaryFresh, "keep");
      else recordEditReview(current.id, threadTimeline.selectedTarget, "keep");
    }
    for (const part of extraParts) {
      if (keepEdits(current.id, part.threadId, part.refs, head ?? undefined)) {
        keptAny = true;
        recordEditReviews(current.id, part.refs, "keep");
      }
    }
    if (keptAny) {
      const undone = undoneEdit(reviewingEdit);
      recordUndo({
        kind: "keep",
        word: reviewingEdit.marker ? "Done" : "Keep",
        projectId: current.id, branch: activeBranch, branchId: current.project.branchId,
        threadId: focusThread.id,
        refs: primaryFresh,
        ...(extraParts.length > 0 && { extraParts }),
        ...undone,
      });
    }
    moveOnFromShown();
  }
  /** Next row in the unified fixed bottom dock's Needs review Priority list. */
  function nextDockAfterKeep(hereAt: number): DockEntry | undefined {
    const waitingList = dock.waitingEntries(threadIds);
    const keepList = dock.keepEntries(threadIds, true);
    const current = keepList.find(e => e.row.on || e.members?.some(m => m.on));
    const confident = keepList.filter(e => e.place === "optional");
    // While on a waiting item, finish remaining waiting items first (wrapping to earlier ones),
    // then move into safe edits below.
    if (!current || current.place === "you") {
      return rowAfter(waitingList, current, { at: hereAt }, { numbers: false })
        ?? confident[0];
    }
    // While on a safe edit, advance strictly down Safe edits, wrapping back to anything still waiting at the end.
    return rowNext(confident, current, { at: hereAt }, { numbers: false })
      ?? waitingList.find(e => e !== current);
  }
  /** Keep all confident edits across requests at once, with one-press ⌘Z undo. */
  function keepConfident() {
    const parts = dock.confidentEdits(threadIds).flatMap(({ threadId, refs }) => {
      const fresh = notYetKept(current.id, threadId, refs);
      return fresh.length ? [{ threadId, refs: fresh }] : [];
    });
    if (!parts.length) return;
    const wasOnConfident = !!reviewingEdit && !reviewingEdit.check && !reviewingEdit.wasCheck;
    for (const part of parts) if (keepEdits(current.id, part.threadId, part.refs, head ?? undefined)) recordEditReviews(current.id, part.refs, "keep");
    recordUndo({ kind: "keepAll", word: "Keep all", projectId: current.id, branch: activeBranch, branchId: current.project.branchId, parts });
    appLog("action", "keep-low-risk", { count: parts.reduce((n, part) => n + part.refs.length, 0), requests: parts.length });
    if (wasOnConfident) {
      const firstWaiting = dock.waitingEntries(threadIds)[0];
      if (firstWaiting?.row.open) firstWaiting.row.open();
      else closeEdit();
    }
  }
  // Keep all keeps every low-risk edit of the column at once, every request's, as Keep keeps one: the engine is
  // told, each is Done's, and one ⌘Z takes them all back (the editor's choice, 2026-11-24). A low-risk edit open on the
  // card goes on as Keep would from it, to what still waits, else the card closes.
  function keepLowRisk() {
    const view = rail.view();
    const parts = view.lowRiskParts().flatMap(({ threadId, edits }) => {
      const fresh = notYetKept(current.id, threadId, edits);
      return fresh.length ? [{ threadId, refs: fresh }] : [];
    });
    if (!parts.length) return;
    const wasOpen = !!reviewingEdit && onLowRisk;
    for (const part of parts) if (keepEdits(current.id, part.threadId, part.refs, head ?? undefined)) recordEditReviews(current.id, part.refs, "keep");
    // ⌘Z names it as the button counted it: a moment or a stretch of B-roll is one row of several edits.
    recordUndo({ kind: "keepAll", word: "Keep all", projectId: current.id, branch: activeBranch, branchId: current.project.branchId, parts, count: view.optional });
    appLog("action", "keep-low-risk", { count: parts.reduce((n, part) => n + part.refs.length, 0), requests: parts.length });
    if (wasOpen && !openWaiting()) closeEdit();
  }
  // Keep and Add go on to the same place: the next edit or call that still waits, else the card closes.
  function moveOnFromShown() {
    if (beta) return moveOnInColumn();
    if (dockHasTabs && !dock.explicitAllReport(threadIds) && reviewingEdit) {
      const next = nextDockAfterKeep(reviewingEdit.at ?? reviewingEdit.range.start);
      if (next?.row.open) { next.row.open(); return; }
      closeEdit();
      return;
    }
    if (nextEditAfterKeep) latestActions.current.playEdit(nextEditAfterKeep, openOnItsOwn(nextEditAfterKeep));
    else if (nextCallAfterKeep) latestActions.current.listen(pass!, nextCallAfterKeep);
    else closeEdit();
  }
  /** Next row in the new layout's edits column after keeping the open edit. */
  function nextRailAfterKeep(): UnifiedRailRow | undefined {
    const view = rail.view();
    const current = (reviewingEdit && focusThread ? view.findForEdit(focusThread.id, reviewingEdit) : undefined)
      ?? (reviewingEdit ? view.findOpen() : undefined);
    const whereAt = reviewingEdit ? (reviewingEdit.at ?? reviewingEdit.range.start) : 0;
    const section = current?.section ?? (onLowRisk ? "low" : "you");
    if (section === "done") return undefined;
    if (section === "low") {
      const lows = view.sections.low.filter(isSteppableRailRow);
      const idx = current ? lows.findIndex(r => r.key === current.key) : -1;
      return (idx >= 0 ? lows[idx + 1] : lows.find(r => r.key !== current?.key))
        ?? view.sections.you.find(r => isSteppableRailRow(r) && (r.needs || r.asks) && r.key !== current?.key);
    }
    const waits = view.sections.you.filter(r => isSteppableRailRow(r) && (r.needs || r.asks));
    return nextRowAfter(waits, current, whereAt);
  }
  /** Keep and Add in the new layout go on to the next row that waits in Needs review (without auto-opening Safe
   * edits), or from a safe edit to the next safe edit (then what waits), else the card closes. */
  function moveOnInColumn() {
    if (openMoment && reviewingEdit && nextEditAfterKeep && openMoment.edits.includes(nextEditAfterKeep)) {
      latestActions.current.playEdit(nextEditAfterKeep, true);
      return;
    }
    const next = nextRailAfterKeep();
    if (next) { next.open?.(); return; }
    closeEdit();
  }
  /** Opens the first row that still waits on the editor in unified Needs review. Says whether there was any. */
  function openWaiting(exclude?: UnifiedRailRow) {
    const first = rail.view().sections.you.find(r => isSteppableRailRow(r) && (r.needs || r.asks) && r.key !== exclude?.key);
    if (!first) return false;
    first.open?.();
    return true;
  }
  // In the three-column layout, sending a revision from Needs review or Safe edits closes the card and keeps you at
  // that spot on the timeline instead of jumping across the video to a different edit. From Done or Working it stays
  // linked until you scrub away, so v2 pops back if you wait there and lands quietly if you moved on.
  function moveOnFromRevised() {
    openingPaused.current = !player.isPlaying();
    try {
      if (beta) {
        if (reviewingEdit) {
          const section = openSectionBeforeWork.current.section ?? openRailRow?.section ?? tabShown(focusList);
          if (section === "you" || section === "low") {
            closeEdit();
            return;
          }
          const key = `edit:${editKey(reviewingEdit.previous[0] ?? reviewingEdit)}`;
          setAutoClearWorking(was => ({ key, seq: (was?.seq ?? 0) + 1 }));
          return;
        }
        if (!openCall || !pass || !passThread) return;
        const view = rail.view();
        const currentCallRow = view.findForCall(passThread.id, openCall.index);
        if ((openSectionBeforeWork.current.section ?? currentCallRow?.section ?? tabShown(passList)) !== "you") {
          if (listening) {
            const key = `call:${listening.key}`;
            setAutoClearWorking(was => ({ key, seq: (was?.seq ?? 0) + 1 }));
          }
          return;
        }
        player.pause();
        setListening(undefined);
        return;
      }
      if (dockHasTabs && !dock.explicitAllReport(threadIds)) {
        if (tabShown(dockList) !== "you") return;
        if (reviewingEdit) { moveOnFromShown(); return; }
        if (!openCall || !pass) return;
        const next = nextDockAfterKeep(listedAt.get(openCall.index) ?? openCall.start);
        player.pause();
        if (next?.row.open) next.row.open();
        else setListening(undefined);
        return;
      }
      if (reviewingEdit) { if (focusTabbed && tabShown(activeFocusList) === "you") moveOnFromShown(); return; }
      if (!openCall || !pass || !passThread || tabShown(passList) !== "you") return;
      const next = nextAfterCallDecision;
      player.pause();
      if (next && "call" in next) listenCall(pass, next.call);
      else if (next && "edit" in next) actions.openEdit(passThread, next.edit);
      else setListening(undefined);
    } finally {
      openingPaused.current = false;
    }
  }
  // ⌘Z takes back the editor's last Keep or revision, and the one before it on the next press. A Keep
  // taken back opens its edit again, where it waits on the editor.
  const threadsNow = useRef(threads);
  threadsNow.current = threads;
  const latestActions = useRef(actions);
  latestActions.current = actions;
  // A call's Keep or Reject edit is taken back on the pass as it waits now: the call waits on the editor again, or is
  // decided as it was before, and opens on its card. A pass that has gone in holds every cut of it, so ⌘Z says why instead.
  const takeBackCall = (step: CallStep) => {
    // With no pass waiting, none of its calls can be taken back: it says so once, and the next ⌘Z goes on past them.
    if (!pass) forgetCalls(current.id);
    if (!pass || deciding === pass.id) throw new Error("its pass has been applied since.");
    const index = callNow(pass, { changeId: step.changeId, cutIndex: step.index }, passThread?.changes ?? [], changes, tasks, footage);
    const call = allCalls.find(a => a.index === index);
    if (!call) throw new Error("that cut isn’t in the pass any more.");
    const { [call.index]: _decided, ...rest } = choicesOf(pass);
    // With a call waiting again, the pass is no longer set to go in when Scarlet finishes: its last call sets that.
    void saveChoices(pass, step.was ? { ...rest, [call.index]: step.was } : rest, step.was ? undefined : false);
    listenCall(pass, call);
  };
  const undoKeys = useRef({ undo: async () => {} });
  undoKeys.current.undo = async () => {
    const project = useProjectStore.getState().current;
    if (!project || project.id !== current.id) return;
    // Paused at the press: the player says Undoing… over a still picture, and nothing playing holds back the version
    // the undo puts back (which said "New edits ready · pause to see them" instead).
    player.pause();
    const headBefore = project.project.head;
    const sameMix = () => {
      const now = useProjectStore.getState().current;
      return now?.id === current.id && (now.project.branch ?? "main") === activeBranch && now.project.branchId === current.project.branchId;
    };
    const step = await undoLast(current.id, project, version => {
      if (!sameMix()) throw new Error("The open mix has changed.");
      return useProjectStore.getState().historyEdit(version, "revert");
    }, takeBackCall, {
      branch: activeBranch,
      getProject: () => sameMix() ? useProjectStore.getState().current ?? undefined : undefined,
      onTaskUpdated: task => useProjectStore.getState().applyEvent({ type: "task.updated", projectId: current.id, task }),
      // A Keep, Add or Reject edit taken back opens its edit again: the notice says it's done once that card is up.
      holdNotice: s => (s.kind === "keep" || (s.kind === "revision" && !!s.edit && !!s.threadId)) && threadsNow.current.some(t => t.id === s.threadId),
    });
    // A call taken back is open on its card already.
    if (!sameMix() || step?.kind === "call") return;
    if (step?.kind === "callAdjust") {
      const prior = useProjectStore.getState().current?.changes.find(c => c.id === step.replacedId);
      const cut = prior && stagedCuts(prior)[step.index];
      if (prior && cut) {
        player.pause();
        setListening(prev => ({ changeId: prior.id, index: step.index, cut, side: "after", take: (prev?.take ?? 0) + 1, key: `${prior.id}/${step.index}` }));
      }
      return;
    }
    // An undone version (such as taking back Reject edit or an edge adjust) takes effect right away even if the next
    // edit was already playing, so `useShownCut` doesn't hold the old head and reopen a stale rejected row.
    if (step && useProjectStore.getState().current?.project.head !== headBefore) {
      player.pause();
      takeUpLatest();
    }
    // A Keep, Add or Reject edit moved or closed the card: taken back, the card goes back to the edit it was about.
    const opened = step?.kind === "keep" ? step : step?.kind === "revision" && step.edit && step.threadId ? { threadId: step.threadId, edit: step.edit } : undefined;
    const thread = opened && threadsNow.current.find(t => t.id === opened.threadId);
    if (opened && thread) latestActions.current.openEdit(thread, opened.edit, undefined, opened.edit.single);
  };
  useUndoShortcut(workspaceActive, current.id, undoKeys);
  const undoFoot = <UndoError projectId={current.id} />;
  // With a pass's list of every edit open, watching the video is the review: a moment the video plays through, from
  // before it starts to past its end without a jump, is kept, all its edits at once. Only the moments that need no
  // decision of the editor's are: one that asks for a look, or a spot marked for them, waits for their own Keep. While
  // a cut, an edit or a call is open the player is on its own passage, and nothing is kept this way.
  const watchedMoments = useMemo(() => {
    const lowIncluded = dockHasTabs && !explicitAllDock ? true : !!focusThread && lists[focusThread.id] === "all";
    if (!focusThread || !lowIncluded || !threadTimeline.moments || !passFocused) return [];
    return threadTimeline.moments
      .filter(m => m.edits.every(e => !e.check && !e.marker) && m.edits.some(e => !reviewed(e) && !revisingEdit(e)));
  }, [focusThread, lists, dockHasTabs, explicitAllDock, threadTimeline.moments, passFocused, reviewed, revisingEdit]);
  const watching = watchedMoments.length > 0 && !reviewingEdit && !listening && !suggestion && !source;
  useWatchedMomentAutoKeep(watching, watchedMoments, current.id, focusThread?.id, head);
  useEditCardShortcuts(workspaceActive && !!reviewingEdit, stepEdit, closeEdit);

  // ↑ and ↓ step through the pass's Needs review items (calls and flagged edits), one at a time.
  const stopListening = () => { clearSpotlight(); player.pause(); setListening(undefined); };
  function stepCut(delta: number) {
    // In the new layout ↑ and ↓ step through the column of edits, one row at a time.
    if (beta) return stepInRail(delta > 0 ? 1 : -1);
    if (dockHasTabs && !dock.explicitAllReport(threadIds)) {
      const nav = dock.tabNavigable(threadIds, dockList);
      if (!nav.length) return;
      const current = nav.find(e => e.row.on || e.members?.some(m => m.on));
      const next = openCall
        ? stepInDock(nav, current, { at: listedAt.get(openCall.index) ?? openCall.start, threadId: passThread?.id, tier: "you" }, delta)
        : delta > 0 ? nav[0] : nav.at(-1);
      openSteppedDockEntry(next);
      return;
    }
    const next = callBeside(delta);
    if (!next || !pass || !passThread) return;
    if ("call" in next) return stepToCall(pass, next.call);
    appLog("action", "step", { to: "edit", edit: passEditList.indexOf(next.edit) + 1, of: passEditList.length, change: next.edit.changeId });
    actions.openEdit(passThread, next.edit);
  }
  // The suggestion on the card is the one being applied: it stays up until that lands.
  const applyingShown = !!suggestion && deciding === suggestion.id;
  // Capture phase, so ↑ and ↓ step between cuts while a pass waits for a call. ← and → pass through to the player.
  const reviewKeysOn = workspaceActive && !!(passThread || suggestionThread) && !reviewingEdit;
  useCallCardShortcuts(reviewKeysOn, !!pass, { stepCut, stopListening, closeReview, listening: !!listening, suggestion: !!suggestion, applying: applyingShown,
    calls: dockHasTabs && !explicitAllDock ? dock.tabNavigable(threadIds, dockList).length > 0 : passForYouItems.length > 0 });

  // Esc clears a highlighted pending spot edit before closing the Transcript.
  const escClosesPendingSpot = workspaceActive && !!activePendingSpot && !reviewingEdit && !(reviewKeysOn && (!!listening || !!suggestion));
  useEscapeCloses(escClosesPendingSpot, () => setSelectedPendingSpot(undefined));
  // Esc closes the Transcript beside the player. A cut, an edit, a highlighted pending edit or a suggestion that's open takes Esc first.
  const escClosesTranscript = workspaceActive && transcript && !reviewingEdit && !activePendingSpot && !(reviewKeysOn && (!!listening || !!suggestion));
  useEscapeCloses(escClosesTranscript, () => setTranscript(false));
  // Esc with no card or transcript open clears a question timeline highlight and zooms back out to the full video.
  const escClearsQuestionSpot = workspaceActive && !!activeQuestionSpot && !activePendingSpot && !transcript && !reviewingEdit && !listening && !suggestion;
  useEscapeCloses(escClearsQuestionSpot, () => { player.pause(); setQuestionSpot(undefined); });
  // With nothing else for Esc to close, it lets go of the picked request, as a second press on its band does.
  const escLetsGo = !beta && workspaceActive && !!focusThread && !activeQuestionSpot && !transcript && !reviewingEdit && !listening && !suggestion && !showing;
  useEscapeCloses(escLetsGo, () => { if (focusThread) letGo(focusThread.id); });
  // In the three-column layout, Esc with no card open clears a multi-edit chat reply spotlight.
  const escClearsSpotlight = beta && workspaceActive && !!spotlight && !activeQuestionSpot && !transcript && !reviewingEdit && !listening && !suggestion;
  useEscapeCloses(escClearsSpotlight, clearSpotlight);
  // In Notes mode, Esc goes back to the video, as the heading's button does. The Transcript beside it takes Esc first.
  useEscapeCloses(workspaceActive && notesMode && !transcript, backToVideo);

  // Keep the newest message in view as replies arrive, unless the editor scrolled up to read.
  const chat = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const lastActivity = ordered.length
    ? ordered.reduce((latest, t) => parseTimestamp(t.updatedAt) > parseTimestamp(latest) ? t.updatedAt : latest, ordered[0]!.updatedAt)
    : undefined;
  useChatAutoFollow(chat, follow, ordered.length, lastActivity, current.tasks.length);

  // In the beta layout, single-edit revisions stay visible in the chat in chronological order rather than being hidden
  // under older threads or rail rows. Interleave threads and revision slots by creation time so each revision lands
  // right where the editor sent it.
  const chatFeed = useMemo(() => {
    if (!beta) return [] as const;
    type FeedItem = { kind: "thread"; thread: Thread; index: number; at: number }
      | { kind: "revision"; runId: string; at: number };
    const items: FeedItem[] = [];
    ordered.forEach((thread, index) => {
      items.push({ kind: "thread", thread, index, at: parseTimestamp(thread.createdAt) });
      const runs = threadRuns(thread);
      if (!runs.length) return;
      const firstCuts = firstCutDeliveries(thread);
      const waitingPass = openPass(thread, tasks);
      const owner = runs.find(r => r.attempts.some(t => firstCuts.has(t.id)))
        ?? (waitingPass ? runs.find(r => !aboutOne(r) && r.attempts.some(t => t.id === waitingPass.taskId)) ?? runs.find(r => !aboutOne(r)) : undefined)
        ?? runs.find(r => !aboutOne(r));
      for (const run of runs) {
        const aim = aimOf(run);
        if (cardActionsInRail && (isAddRequest(aim) || isRejectRequest(aim))) continue;
        if (run !== owner && aboutOne(run) && !isRecheck(run.task)) {
          items.push({ kind: "revision", runId: run.root, at: parseTimestamp(run.attempts[0]?.createdAt ?? run.task.createdAt) });
        }
      }
    });
    return items.sort((a, b) => a.at - b.at);
  }, [beta, cardActionsInRail, ordered, tasks]);

  // The open edit's card sits right on top of the timeline, above the passage it cut, so watching the join and deciding
  // happen in one place. It is one row: how many still wait, Scarlet's note as a small caption, then the controls. Its
  // words open under that row, behind Show transcript. Keys show on hover, not in boxes.
  const removedLength = beforeCut ? beforeCut.removed.end - beforeCut.removed.start : 0;
  // Before was reached by a click on the timeline, in this cut's passage or another's.
  const cutSwitched = shownSide?.side === "before" && shownSide.at !== undefined;
  // A marker left for the editor changed nothing in the video: its card says what it is, and has nothing to compare or keep.
  const shownMarker = !!reviewingEdit?.marker;
  const shownKind = reviewingEdit && (shownMarker ? "To do" : reviewingEdit.onlyCheck ? (reviewRange ? undefined : "Check") : openContinuousBroll ? "B-roll"
    : (reviewingEdit.kind === "transition" ? editTransitionWord(reviewingEdit, shownChange ?? threadTimeline.originalChange, timeline) : undefined) ?? editKindWord(reviewingEdit));
  // The card's first line says exactly what the edit did: a cut's words in red (with no strikethrough), or for any other edit what its steps
  // set (a caption's words, the file laid over the picture, how far a zoom goes). A moment holds several edits, and a
  // spot marked for the editor changed nothing, so neither has one.
  const editDid = !reviewingEdit || threadTimeline.selectedMoment || shownMarker ? undefined
    : beforeCut ? cutBefore.timeline && <CutWordsLine key={`what ${editKey(reviewingEdit)}`} timeline={cutBefore.timeline} media={media}
      range={beforeCut.removed} length={lengthLabel(removedLength)} verb="Cut" />
    : (detail => detail && <p className="edit-card-what">{detail}</p>)(editDetail(shownChange, reviewingEdit, { timeline, before: shownChangeBefore, media, fps })
      ?? (shownChange?.author.type === "human" && threadTimeline.originalChange !== shownChange ? editDetail(threadTimeline.originalChange, reviewingEdit, { timeline, before: shownChangeBefore, media, fps }) : undefined));
  // The transcript stays folded away. Its icon on the card opens it for this edit only.
  const scriptKey = reviewingEdit && beforeCut ? editKey(reviewingEdit) : undefined;
  const scriptOpen = !!scriptKey && scriptFor === scriptKey;
  // B-roll from the web says where it came from, behind its own icon, and folds again on the next edit as a cut's words do.
  const shownSource = reviewingEdit && !beforeCut
    ? editSource(openContinuousBroll ? { ...reviewingEdit, kind: "broll", range: openContinuousBroll.range } : reviewingEdit, timeline ?? undefined, media)
    : undefined;
  const sourceKey = shownSource && `source ${editKey(reviewingEdit!)}`;
  const sourceOpen = !!sourceKey && scriptFor === sourceKey;
  // Reject edit is about the open edit, whatever the message box is aimed at just then: a message
  // still being written may be about another one.
  const openTarget = reviewingEdit && shownChange && focusThread ? threadTimeline.selectedTarget : undefined;
  // An edit another request made, open here because this request flagged it, is saved or rejected from here too.
  const appliedTarget = openTarget && focusChanges
    .some(c => c.id === openTarget.changeId && c.state === "approved") ? openTarget : undefined;
  // An edit sent back for revision has no card until its new version lands: its note and its decisions are about the
  // version on its way out, and its row in the chat says Scarlet is on it. It stays open meanwhile: the message box is
  // still aimed at it, ↑ ↓ step on and Esc closes it.
  // One × rejects one edit (2026-11-19: the editor rejected a moment of two pause cuts, meaning one). On a moment's
  // card that is the edit the card is named for, and the card then stays on what is left of the moment. On a combined
  // continuous B-roll section row, one × rejects the whole continuous B-roll section.
  const rejectTarget = useMemo(() => {
    const base = appliedTarget && threadTimeline.selectedAlone;
    if (!base || !reviewingEdit || !openContinuousBroll || openContinuousBroll.members.length <= 1) return base;
    const others = openContinuousBroll.members
      .filter(m => !matchesEdit(m.edit, reviewingEdit))
      .map(m => ({ changeId: m.edit.changeId, spot: m.edit.spot, label: m.edit.label }));
    return {
      ...base,
      time: openContinuousBroll.range.start,
      end: openContinuousBroll.range.end,
      label: openContinuousBroll.label,
      ...(others.length > 0 && { momentEdits: others }),
    };
  }, [appliedTarget, threadTimeline.selectedAlone, reviewingEdit, openContinuousBroll]);
  // The engine puts back what it can with no request to Scarlet: the open edit (or every edit of a continuous B-roll section),
  // placed on the video as it runs now. A cut says where its join is and what it took out.
  const rejectedEdits = useMemo(() => {
    if (!appliedTarget?.version || !reviewingEdit) return;
    const targets = openContinuousBroll && openContinuousBroll.members.length > 1
      ? openContinuousBroll.members.map(m => m.edit as ThreadEdit)
      : [reviewingEdit];
    return targets.map(e => ({ changeId: e.changeId, spot: e.spot, label: e.label, range: e.range,
      ...(e.previous.length > 0 && { revised: true }),
      ...(e.marker && { marker: true }),
      ...(e.beforeCut && e.at !== undefined && { at: e.at, before: { version: e.beforeCut.version, removed: e.beforeCut.removed } }) }));
  }, [appliedTarget?.version, reviewingEdit, openContinuousBroll]);
  const editOpen = !!reviewingEdit;
  const openEditKey = reviewingEdit && editKey(reviewingEdit);
  // Opening a Safe/Working/Done edit unfolds its section.
  // Manually refolding that section while the same edit stays open keeps it folded,
  // and an already-open edit moving into Working does not expand a collapsed Working section.
  const lastUnfoldedSection = useRef<{ openKey?: string; key?: string }>({});
  const openDisplaySection = openRailRow ? (railView.display.sectionOf(openRailRow.key) ?? openRailRow.section) : undefined;
  useEffect(() => {
    const sec = openDisplaySection;
    const openKey = reviewingEdit && focusThread ? `${focusThread.id}:${openEditKey}` : openCall && pass ? `call:${pass.id}:${openCall.index}` : undefined;
    const prev = lastUnfoldedSection.current;
    if (!openKey) { lastUnfoldedSection.current = {}; return; }
    const key = sec === "working" || sec === "done" || sec === "low" ? `${sec}:${openKey}` : undefined;
    if (!key || (sec !== "working" && sec !== "done" && sec !== "low")) {
      lastUnfoldedSection.current = { openKey };
      return;
    }
    if (prev.key === key) return;
    lastUnfoldedSection.current = { openKey, key };
    if (sec === "working" && prev.openKey === openKey) return;
    setRailOpen(was => was[sec] ? was : { ...was, [sec]: true });
  }, [openDisplaySection, reviewingEdit, focusThread, openEditKey, openCall, pass]);
  // The edit that's open, for a rejection that lands after the editor stepped on: only the edit it was sent from closes.
  const openEditNow = useRef(openEditKey);
  openEditNow.current = openEditKey;
  const findRailRowByKey = (view: ReturnType<RailStore["view"]>, key: string): UnifiedRailRow | undefined => {
    for (const sec of ["you", "low", "working", "done"] as const) {
      for (const row of view.sections[sec]) {
        if (row.key === key) return row;
      }
    }
    return undefined;
  };
  const beginEngineReject = () => {
    threadTimeline.leave();
  };
  // The engine didn't put it back after all: Scarlet is asked next, and the hold comes off.
  const cancelEngineReject = () => {
    threadTimeline.stay();
  };
  // Rejecting an edit — whether the engine puts it back at once or asks Scarlet to — closes the card and shows the
  // timeline without that edit instead of moving to the next one (the editor asked on 2026-11-30).
  const finishAfterReject = (version?: string) => {
    // An edit the editor stepped to meanwhile stays open: the rejection wasn't about it.
    if (openEditNow.current !== openEditKey) return;
    if (version) {
      player.pause();
      takeUpLatest();
      if (!cutKey && reviewingEdit) {
        const at = usePlayerStore.getState().time;
        const range = openContinuousBroll?.range ?? reviewingEdit.range;
        const start = reviewingEdit.at ?? range.start;
        if (reviewingEdit.kind === "insert" || at < range.start || at > range.end) {
          player.seek(start, true);
        }
      }
    }
    closeEdit();
  };
  // A rejected edit opened again from its row shows where it was and says so: nothing of it is left to keep, revise or reject.
  const rejectedCard = reviewingEdit && reviewingEdit.rejected && focusThread
    ? <RejectedEditCard edit={reviewingEdit} /> : undefined;
  // Needs your answer on the card puts the message box on the question, bringing along anything written. Answering is
  // in the chat. The card identifies its own revision even when other questions are waiting in the same thread.
  const answerEdit = !editAsks || !focusThread ? undefined
    : beta ? () => settleAim.current("take")
    : () => actions.reply(focusThread, editAsks);
  const editCard = reviewingEdit && !reviewingEdit.rejected && shownChange && focusThread && (!editSentBack || !!editAsks)
    ? <AppliedEditCard projectId={current.id} focusThread={focusThread} reviewingEdit={reviewingEdit}
        editPlace={editPlace} flaggedCount={flaggedCount} editDid={editDid} selectedMoment={threadTimeline.selectedMoment}
        shownKind={shownKind} shownMarker={shownMarker} reviewRange={reviewRange} onPlayCheck={threadTimeline.playCheck} visiting={visiting}
        beforeCut={beforeCut} cutBeforeTimeline={cutBefore.timeline} cutBeforeError={cutBefore.error} onRetryCutBefore={cutBefore.retry}
        media={media} removedLength={removedLength} otherCuts={otherCuts} scriptKey={scriptKey} scriptOpen={scriptOpen}
        onToggleScript={() => setScriptFor(scriptOpen ? undefined : scriptKey)} shownSource={shownSource} sourceKey={sourceKey}
        sourceOpen={sourceOpen} onToggleSource={() => setScriptFor(sourceOpen ? undefined : sourceKey)} cutSwitched={cutSwitched} cutTake={shownSide?.take}
        appliedSide={appliedSide} workspaceActive={workspaceActive} cutKey={cutKey} onChooseCutSide={chooseCutSide}
        setCompareHost={setCompareHost} onRevise={() => actions.revise(focusThread, shownChange)}
        onKeep={keepShown} madeBy={shownChange.handedOff} asking={editAsks && { run: editAsks, answer: answerEdit }}
        // Add asks Scarlet to make or find what the to-do says to add. Its row says Adding… meanwhile, ⌘Z takes the request
        // back as it does a revision, and the card goes on as Keep does, so a run of to-dos is one press each. It goes on
        // at the press, not once the request is in, so a quick run of A presses adds every to-do and skips none.
        onPressAdd={shownMarker && !reviewed(reviewingEdit) ? () => {
          follow.current = true;
          appLog("action", "add-todo", { edit: shownIndex + 1, of: threadEdits.length, change: reviewingEdit.changeId });
          if (openEditNow.current === openEditKey) moveOnFromShown();
        } : undefined}
        onSentAdd={shownMarker && !reviewed(reviewingEdit) ? task => {
          const named = rejectTarget && (cutName(rejectTarget) ?? targetName(rejectTarget));
          recordUndo({ kind: "revision", word: "Add", projectId: current.id, branch: activeBranch, branchId: current.project.branchId, taskId: task.id, threadId: focusThread.id,
            edit: { changeId: reviewingEdit.changeId, spot: reviewingEdit.spot, ...(threadTimeline.single && { single: true }) },
            ...(named && { name: tagOf(named) }) });
        } : undefined}
        // An Add that couldn't be sent brings its to-do's card back, with the reason, so it isn't lost behind the next one.
        onFailedAdd={() => latestActions.current.openEdit(focusThread, reviewingEdit)}
        appliedTarget={appliedTarget} rejectTarget={rejectTarget} openEditKey={openEditKey} rejectedEdits={rejectedEdits}
        // From the press, hold the card steady while the engine puts the edit back.
        onEngineReject={asked => asked ? beginEngineReject() : cancelEngineReject()}
        onSentReject={sent => {
          follow.current = true;
          appLog("action", "reject-edit", { edit: shownIndex + 1, of: threadEdits.length, change: reviewingEdit.changeId });
          // ⌘Z takes the rejection back as it does a revision, and the card goes back to this edit.
          const named = cutName(rejectTarget!) ?? targetName(rejectTarget!);
          recordUndo({ kind: "revision", word: "Reject", projectId: current.id, branch: activeBranch, branchId: current.project.branchId, taskId: sent.task?.id, version: sent.version, threadId: focusThread.id,
            edit: { changeId: reviewingEdit.changeId, spot: reviewingEdit.spot, ...(threadTimeline.single && { single: true }) },
            ...(named && { name: tagOf(named) }) });
          finishAfterReject(sent.version);
        }} /> : undefined;

  // A call the pass wasn't sure about opens the same card, as the same single row: Scarlet's reason, then Revise (R),
  // Keep (K) and Reject edit (X), the × after them. The last call applies the pass. A call sent back for revision keeps its
  // note and Before/After, and says Scarlet is on it where the decisions were.
  const savedHistory = (openCall && revisions?.get(openCall.index)) ?? noRevisions;
  const callHistory = returningCall ? savedHistory.slice(0, -1) : savedHistory;
  const callLength = heard ? lengthLabel(heard.end - heard.start) : openCall && lengthLabel(openCall.end - openCall.start);
  const callKey = pass && openCall && listening ? listening.key : undefined;
  // A call's range is on the pass's version. Its words are read on the working cut while that is the pass's version,
  // or once the cut is placed on a working cut that has moved on. A cut that isn't there as it was staged is read
  // on the pass's own version, which still has its footage.
  const callWords = !pass || !openCall || !listening || !timeline ? undefined
    : conflict || cutOverride ? heard && callTimeline && { timeline: callTimeline, range: heard }
    : heard && (timeline.version === pass.fromVersion || toWorkingCut) ? { timeline, range: heard }
    : stagedOn.timeline && !heard ? { timeline: stagedOn.timeline, range: listening.cut } : undefined;
  const callScriptOpen = !!callKey && scriptFor === callKey && (!conflict || !!heard);
  // Where the call's cut is in the video: the time its row in the list leads with, so its card names it the same way.
  const callAt = openCall ? listedAt.get(openCall.index) ?? (heard ?? placeCut(openCall))?.start : undefined;
  const callCard = !editOpen && pass && openCall && listening
    ? <CallCard projectId={current.id} pass={pass} openCall={openCall} listening={listening}
        callAt={callAt !== undefined ? distinctClock(callAt, [...listedAt.values()]) : undefined} callHistory={callHistory} callWords={callWords} callLength={callLength!} callKey={callKey}
        callScriptOpen={callScriptOpen} media={media} conflict={!!conflict} heard={heard} visit={visit} decideError={decideError}
        placing={placing} stagedOnError={stagedOn.error} onRetryStagedOn={stagedOn.retry} workspaceActive={workspaceActive}
        onToggleSide={() => listenSide(listening.side === "after" ? "before" : "after")}
        onToggleScript={() => setScriptFor(callScriptOpen ? undefined : callKey)} openCallBack={openCallBack}
        callRun={cutRuns.get(openCall.index)} onAnswerCut={answeringCut && passThread ? () => actions.reply(passThread, rechecking) : undefined}
        choice={passChoices[openCall.index]} deciding={!!deciding} onDecide={choice => void decideCut(choice)} onRevise={reviseReview} /> : undefined;

  // A suggestion that isn't a dialogue pass opens the same card on top of the timeline, as the same single row:
  // Scarlet's words for it, the Before icon, then Revise (R) and Apply (A). Esc closes it.
  const suggestionNote = suggestion && (suggestion.reason
    || [...new Set(suggestion.timelineEdits?.flatMap(edit => edit.reason ? [edit.reason] : []))].join(" ")
    || suggestion.description);
  const suggestCard = !editOpen && !callCard && suggestion && suggestionThread
    ? <SuggestionCard suggestionId={suggestion.id} note={suggestionNote!} stripError={stripError} side={side}
        workspaceActive={workspaceActive} onToggleSide={() => setSide(side === "after" ? "before" : "after")}
        onRevise={reviseReview} applyingShown={applyingShown} deciding={!!deciding} onApply={() => void approveReview(suggestion)} /> : undefined;

  // The chat is one conversation and stays where it is. A cut or an edit that's open has its words and its controls on
  // its card; the message box is aimed at it.
  const pinnedOtherQuestion = pinnedQuestionTask && pinnedQuestionTask.id !== asking?.id ? pinnedQuestionTask : undefined;
  const itemThread = callCard ? passThread : editOpen ? focusThread : undefined;
  const openCardKey = callCard ? `call:${listening!.key}`
    : editOpen ? `edit:${editKey(reviewingEdit!.previous[0] ?? reviewingEdit!)}`
    : undefined;
  const selected = answeringCut && callCard ? `ask:${rechecking!.id}` : answeringEdit ? `ask:${editRevisionTask!.id}` : callCard ? `call:${listening!.key}/${versionBefore ?? ""}` : editOpen ? `edit:${editKey(reviewingEdit!)}` : pinnedOtherQuestion ? `ask:${pinnedOtherQuestion.id}` : asking ? `ask:${asking.id}` : "new";
  // Stable identity of what the box would aim at on its own, without `versionBefore` or a revision's newer changeId,
  // so background edits completing don't look like picking another revision.
  const openAimKey = answeringCut && callCard ? `ask:${rechecking!.id}`
    : answeringEdit ? `ask:${editRevisionTask!.id}`
    : callCard ? `call:${listening!.key}`
    : editOpen ? `edit:${editKey(reviewingEdit!.previous[0] ?? reviewingEdit!)}`
    : notesMode ? undefined
    : pinnedOtherQuestion ? `ask:${pinnedOtherQuestion.id}`
    : asking ? `ask:${asking.id}`
    : undefined;
  const aimedNow = agentContext && agentContext !== "whole" ? agentContext : undefined;
  const liveAnsweredQuestion = !aimedNow?.changeId && replyThread && replyQuestion
    ? questions.find(q => sameWaitingQuestion(replyQuestion, q) && replyThread.tasks.some(x => x.id === q.id))
    : undefined;
  const liveAnsweredQuestionRef = useRef<Task | undefined>(undefined);
  liveAnsweredQuestionRef.current = liveAnsweredQuestion;
  const replyQuestionGone = !aimedNow?.changeId && !!replyQuestion && !liveAnsweredQuestion;

  // The message box talks to the cut or edit that's open; with none open it answers Scarlet's question, else starts a
  // new edit. A message being written stays aimed where it was, so moving to another cut never sends a half-written
  // note there; once it lands, the box follows again.
  // A suggestion's card isn't what the box talks to until Revise (R) on it aims the box there. That aim is for the card,
  // and goes when it closes.
  const openSuggestion = suggestCard ? suggestion!.id : undefined;
  itemIsOpen.current = !!itemThread || !!openSuggestion;
  const editAim = (edit: ThreadEdit, change: Change): { target: AgentContext; label: string } => {
    const target = threadTimeline.selectedTarget;
    const moment = threadTimeline.selectedMoment;
    if (target && openContinuousBroll) {
      const others = openContinuousBroll.members
        .filter(m => !matchesEdit(m.edit, edit))
        .map(m => ({ changeId: m.edit.changeId, spot: m.edit.spot, label: m.edit.label }));
      return {
        target: {
          ...target,
          time: openContinuousBroll.range.start,
          end: openContinuousBroll.range.end,
          label: openContinuousBroll.label,
          ...(others.length > 0 && { momentEdits: others }),
        },
        label: `“${openContinuousBroll.label}” at ${clockLabel(openContinuousBroll.range.start)}`,
      };
    }
    if (target) return { target, label: `${moment ? `${moment.edits.length} edits` : `“${edit.label}”`} at ${clockLabel(edit.at ?? edit.range.start)}` };
    return { label: "this whole edit", target: wholeEdit(change) };
  };
  /**
   * Aim the box at what's open. "moved": something else opened or closed. "sent": a message landed and the box is free.
   * "take": the editor asked for the message being written to come along. "new": the editor took the tag off the box,
   * so the message starts a new edit, whatever is open.
   */
  const settleAim = useRef<(why: "moved" | "sent" | "take" | "new") => void>(noop);
  // What opened, closed or was sent while a spoken message held the box. Once it is out, the box follows that.
  const heldForVoice = useRef<{ why: "moved" | "sent"; aim: number }>(undefined);
  // Whether a queued request's words are in the box to change. They hold it too.
  const heldForWords = useRef(false);
  settleAim.current = why => {
    const ui = useUiStore.getState();
    const carry = why === "take" || why === "new";
    // A message being spoken can't be brought along: its recording is in this box, and aiming the box elsewhere builds
    // it again, which would drop it. The tag's × waits until it is out.
    if (carry && ui.speaking) return;
    // Only spaces or line breaks are no message to keep aimed: opening an edit takes the aim off such a box, as off an
    // empty one, so it follows what's open the same way.
    if (!carry && ui.agentDraft.trim()) return;
    // A queued request's words being changed keep the box as well: aiming it elsewhere builds it again, which pulls the
    // caret back into it, and the next Esc would throw the new words away. The box follows what opened once they are done.
    if (!carry && heldForWords.current) return;
    // A message being spoken is held the same way, from the moment the microphone is asked for until it is sent:
    // aiming the box elsewhere builds it again, which would drop the recording, or send the rest of what is said as an
    // answer to a question that arrived meanwhile. Words typed and sent while it is recorded don't free the box either.
    // Once it has gone out, or was dropped, the box follows what opened.
    if (ui.speaking) {
      heldForVoice.current = { why: why === "sent" ? "sent" : heldForVoice.current?.why ?? "moved", aim: aims.current };
      return;
    }
    heldForVoice.current = undefined;
    // The box is built again when its request changes, which drops the caret. When the editor moved the message by
    // hand, or was typing in the box, what they type next still goes into it, not to A, S, R or K on the open card.
    const typing = carry || !!document.activeElement?.closest(".composer-input");
    if (why === "take") dismissedAim.current = undefined;
    const closedForSpot = why === "sent" && closedForPendingSpot.current;
    if (closedForSpot) closedForPendingSpot.current = false;
    const dismissed = !!openAimKey && dismissedAim.current === openAimKey;
    const aim: { thread?: Thread; question?: Task; target?: AgentContext; label?: string } = why === "new" || dismissed ? {}
      : closedForSpot ? (notesMode ? {} : { thread: askThread, question: asking })
      : answeringCut && callCard ? { thread: passThread, question: rechecking }
      : answeringEdit && focusThread ? { thread: focusThread, question: editRevisionTask }
      : callCard && passThread
      ? { thread: passThread, ...cutTarget(pass!, listening!.index, listening!.cut) }
      : editOpen && focusThread && shownChange ? { thread: focusThread, ...editAim(reviewingEdit!, shownChange) }
      // In Notes mode the box takes notes: a waiting question is answered from its Answer in the chat.
      : notesMode ? {} : pinnedOtherQuestion ? { thread: pinnedQuestionThread, question: pinnedOtherQuestion } : { thread: askThread, question: asking };
    // The box is already on this request/question (or on New edit). An aim the editor made there by hand stays as it is; one
    // left from a cut or an edit that has since closed doesn't.
    if (why === "moved" && !aim.target && replyTo === aim.thread?.id && sameWaitingQuestion(replyQuestion, aim.question) && !aimForItem.current) return;
    const text = carry ? ui.agentDraft : "";
    // A stretch marked on the ruler stays with the box as it is aimed elsewhere, until it is sent or taken off.
    const marked = why === "sent" ? undefined : markedRangeOf(ui.agentContext);
    // The message moves with the aim: nothing of it is left behind for the request it was on.
    if (carry) { ui.setAgentContext(null); ui.setAgentDraft(""); }
    countAim();
    openDraft(current.id, aim.thread?.id);
    const box = useUiStore.getState();
    aimForItem.current = !!aim.target;
    setReplyTo(aim.thread?.id);
    setReplyQuestion(aim.question);
    if (typing) ui.focusComposer();
    // A message saved for this request comes back as it was aimed.
    if (!carry && box.agentDraft.trim()) return setTargetLabel(undefined);
    setTargetLabel(aim.target ? aim.label : undefined);
    // A message the editor made a new edit, by the tag's × or the line above the box, is about the whole video: typing
    // on doesn't pin it to the playhead.
    box.setAgentContext(marked ? withMarkedRange(aim.target, marked) : aim.target ?? (carry && !aim.thread ? "whole" : null));
    if (text) box.setAgentDraft(box.agentDraft ? `${box.agentDraft} ${text}` : text);
  };
  const prevAimAgain = useRef(aimAgain);
  const prevAimNav = useRef({ card: openCardKey, notesMode, aimAgain });
  // Before the page is drawn, so the box never shows a moment of what it was aimed at before.
  useLayoutEffect(() => {
    const prev = prevAimNav.current;
    const navigated = prev.card !== openCardKey || prev.notesMode !== notesMode || prev.aimAgain !== aimAgain;
    prevAimNav.current = { card: openCardKey, notesMode, aimAgain };
    if (aimAgain !== prevAimAgain.current) {
      prevAimAgain.current = aimAgain;
      dismissedAim.current = undefined;
    } else if (dismissedAim.current && dismissedAim.current !== openAimKey) {
      dismissedAim.current = undefined;
    }
    // While the editor is already answering a live waiting question and didn't navigate to another
    // cut/edit or mode, newly arriving questions join the back of the queue instead of switching away.
    if (!navigated && liveAnsweredQuestionRef.current) return;
    settleAim.current("moved");
  }, [selected, openAimKey, openCardKey, aimAgain, notesMode, replyQuestionGone]);
  // Revise (R) on a suggestion's card aimed the box there. That aim goes when the card closes, as one made for a cut
  // or an edit does.
  useLayoutEffect(() => { if (aimForItem.current) settleAim.current("moved"); }, [openSuggestion]);
  // An answer being written when its question goes away, as when the request is stopped, has no question to go to. With
  // nothing open it starts a new edit, as the box does then, and keeps its words: no tag names a reply to that request.
  const asked = liveAnsweredQuestion ? { threadId: replyThread!.id, taskId: liveAnsweredQuestion.id } : undefined;
  const [sendingAnswer, setSendingAnswer] = useState<string>();
  const wasAsked = useRef(asked);
  useLayoutEffect(() => {
    if (asked) { wasAsked.current = asked; return; }
    const was = wasAsked.current;
    if (!was || sendingAnswer === was.taskId) return;
    wasAsked.current = undefined;
    // Another window can answer the question while this one still holds its draft. A local Send first clears
    // the words it actually submitted; any words still here have lost their recipient.
    if (replyTo === was.threadId && !aimForItem.current && useUiStore.getState().agentDraft.trim()) settleAim.current("new");
  }, [asked?.taskId, sendingAnswer]); // eslint-disable-line react-hooks/exhaustive-deps
  const speaking = useUiStore(s => s.speaking);
  useLayoutEffect(() => {
    const held = heldForVoice.current;
    if (speaking || !held) return;
    heldForVoice.current = undefined;
    // The editor aimed the box themselves since (Revise, a row's message): that aim stands.
    if (aims.current !== held.aim) return;
    settleAim.current(held.why);
  }, [speaking]);
  /**
   * Words chosen in the transcript ("Ask about this"), with a call or an edit open. Words in the open cut or edit's
   * passage (including the words flanking a cut in its audition, outside other cuts) are about it: the message revises
   * that one cut or edit, and says where the editor was looking. Words anywhere else start a new edit about them, as
   * they do with nothing open. Either way the message being written comes along. Left on the open request, the words
   * would name no cut or edit, and the message would go to the whole request.
   */
  const askAbout = (words: AgentContext) => {
    const overlaps = (r: TimeRange) => words.end !== undefined && words.time < r.end && words.end > r.start;
    if (callCard && pass && listening) {
      const cut = callView?.cut ?? heard;
      const listen = playedAudition ?? audition;
      const otherCallCuts = [
        ...(callView ? callView.shown.map(r => r.removed) : []),
        ...allCalls.flatMap(c => {
          if (c.index === listening.index) return [];
          const placed = placeCut(c);
          if (!placed) return [];
          if (!callView) return [placed];
          const start = callView.toBase(placed.start), end = callView.toBase(placed.end);
          return start !== null && end !== null && end > start ? [{ start, end }] : [];
        }),
      ];
      const inCall = !!cut && !words.mediaId && words.version === (callView?.version ?? pinnedCallVersion ?? head)
        && (overlaps(cut) || (!!listen && overlaps(listen) && !otherCallCuts.some(overlaps)));
      settleAim.current(inCall ? "take" : "new");
      // Only a box that leaves a request gets taken off words by that move; one already on a new edit keeps no note.
      if (!inCall && replyTo) askedWords.current = words;
      const aim = inCall ? { ...cutTarget(pass, listening.index, listening.cut).target,
        version: words.version, time: words.time, end: words.end, clipIds: words.clipIds, label: words.label } : words;
      if (inCall) wordsInCall.current = aim;
      useUiStore.getState().setAgentContext(aim);
      return;
    }
    if (editOpen && reviewingEdit && shownChange && focusThread) {
      const version = appliedCut && !afterFallback ? beforeCut!.version : afterFallback ? (afterSource?.version ?? head) : draftVersion ?? head;
      const inEdit = !words.mediaId && words.version === version && (appliedCut && !afterFallback
        ? overlaps(appliedCut) || (!!appliedListen && overlaps(appliedListen) && !otherCuts.some(overlaps))
        : overlaps(openContinuousBroll?.range ?? reviewingEdit.range));
      settleAim.current(inEdit ? "take" : "new");
      if (!inEdit && replyTo) askedWords.current = words;
      const aim = inEdit ? { ...editAim(reviewingEdit, shownChange).target,
        version: words.version, time: words.time, end: words.end, clipIds: words.clipIds, label: words.label } : words;
      useUiStore.getState().setAgentContext(aim);
    }
  };
  // A request about an edit is named as that edit's row is: "the cut at 2:05". The row is in hand while its request
  // has the timeline, so the name is kept from then. With the timeline on another request, or on none, the name must
  // not turn into "the edit at" where the request's passage starts: the box, the queue and the chat say the same words.
  const targetNames = useRef(new Map<string, string>());
  const targetTimes = useRef(new Map<string, number>());
  const targetName = (about: AgentContext & object | Task["context"]) => {
    const { changeId, editIndex } = about;
    const key = changeId !== undefined && editIndex !== undefined ? `${changeId}/${editIndex}` : undefined;
    // A rejected edit open from its row is placed on the video as it runs now too: its tag has its row's time.
    const placedEdits = threadTimeline.rejected.length ? [...threadEdits, ...threadTimeline.rejected] : threadEdits;
    if (key && !placedEdits.some(e => matchesEdit(e, { changeId: changeId!, spot: editIndex! }))) {
      const kept = targetNames.current.get(key);
      if (kept) return kept;
      // Not listed since Scarlet opened: the request's own saved list still says whether it took footage out.
      const own = threads.find(t => t.changes.some(c => c.id === changeId));
      return revisionTarget({ context: about } as Task, changes, own && threadEditList(own, media, changes));
    }
    const name = revisionTarget({ context: about } as Task, changes, placedEdits);
    if (key && name) targetNames.current.set(key, name);
    if (key) {
      const edit = placedEdits.find(e => matchesEdit(e, { changeId: changeId!, spot: editIndex! }));
      if (edit) targetTimes.current.set(key, edit.at ?? edit.range.start);
    }
    return name;
  };
  // Exact time for a time-bearing tag ("Cut at 2:05", "Edit at 0:11"), so the pill above the box shows milliseconds.
  const targetTimeOf = (about: AgentContext & object) => {
    const { changeId, editIndex, cutIndex } = about;
    if (editIndex !== undefined && changeId !== undefined) {
      const key = `${changeId}/${editIndex}`;
      const placedEdits = threadTimeline.rejected.length ? [...threadEdits, ...threadTimeline.rejected] : threadEdits;
      const edit = placedEdits.find(e => matchesEdit(e, { changeId, spot: editIndex }));
      if (edit) return edit.at ?? edit.range.start;
      const kept = targetTimes.current.get(key);
      if (kept !== undefined) return kept;
      const own = threads.find(t => t.changes.some(c => c.id === changeId));
      const ownEdit = own && threadEditList(own, media, changes).find(e => matchesEdit(e, { changeId, spot: editIndex }));
      return ownEdit ? ownEdit.range.start : about.time;
    }
    if (cutIndex !== undefined) return about.time;
    return undefined;
  };
  // The tag in the box says which cut or edit it is aimed at, so the line that names the aim is for screen readers only.
  const aimed = agentContext && agentContext !== "whole" ? agentContext : undefined;
  const aimedAtItem = !!aimed && (aimed.cutIndex !== undefined || aimed.editIndex !== undefined);
  // The tag reads as the same request does in the queue and on its message once sent: "Cut at 2:05".
  const aimedAt = aimed && replyThread ? targetName(aimed) : undefined;
  const written = useUiStore(s => !!s.agentDraft.trim());
  // A message being written keeps the box aimed where it was while the editor moves on to another cut or edit. Once
  // they delete it, nothing is being written: the box talks to what is open again, as an empty box does. Left on the
  // cut they came from, the next note typed would revise that one with another cut's card on screen.
  const wasWritten = useRef(written);
  const emptied = useRef<() => void>(noop);
  const sentMovesOn = useRef<() => void>(noop);
  useLayoutEffect(() => {
    const cleared = wasWritten.current && !written;
    wasWritten.current = written;
    if (written) tagTakenOff.current = undefined;
    if (cleared) emptied.current();
  }, [written]);
  // Scarlet can have several questions waiting, one from each cut or edit it works on. The box answers them one at a
  // time, in the order asked, and its tag says which this one is: "Answer 1 of 2". In the new layout, the question for
  // the open cut or edit is the one answered, and the header over the box names which edit it is about.
  const activeAskedTask = !aimed?.changeId && replyThread
    ? (replyQuestion
      ? liveAnsweredQuestion
      : answeringCut && passThread?.id === replyThread.id && rechecking?.state === "waiting_for_user" && rechecking.question ? rechecking
      : answeringEdit && focusThread?.id === replyThread.id && editRevisionTask ? editRevisionTask
      : pinnedQuestionTask && replyThread.id === questionSpot?.threadId ? pinnedQuestionTask
      : questions.find(q => replyThread.tasks.some(x => x.id === q.id)) ?? replyThread.question)
    : undefined;
  // An answer says so too, so a message meant as a new edit isn't sent to Scarlet's question by mistake.
  const boxTag = aimedAt ? (aimed && cutName(aimed)) ?? tagOf(aimedAt) : replyThread ? activeAskedTask ? "Answer" : "Reply" : undefined;
  const answerIndex = activeAskedTask ? questions.findIndex(t => t.id === activeAskedTask.id) : -1;
  const answerNote = answerIndex >= 0 && questions.length > 1 ? `${answerIndex + 1} of ${questions.length}` : undefined;
  const askedInfo = useMemo(() => {
    if (!beta || !activeAskedTask || !replyThread) return undefined;
    const { changeId, cutIndex, editIndex } = activeAskedTask.context;
    if (pass && (cutIndex !== undefined || activeAskedTask.cutConflict?.range)) {
      const idx = passIndex(activeAskedTask);
      const call = idx !== undefined ? allCalls.find(a => a.index === idx) : undefined;
      // Its row goes by the order the call reached the editor in (`callRowKey`), not by its place in the pass.
      if (call) {
        const at = listedAt.get(call.index) ?? call.start;
        return {
          rowKey: `call/${callNo.get(call.index)}`,
          subject: { time: clockLabel(at), label: call.summary || call.reason },
          hoverTime: at,
          kind: "call" as const,
          call,
        };
      }
    }
    if (changeId && editIndex !== undefined) {
      const ownPool = focusThread?.id === replyThread.id && threadEdits.length ? threadEdits
        : rail.info(replyThread.id)?.edits?.length ? rail.info(replyThread.id)!.edits!
        : threadEditList(replyThread, media, changes);
      let edit = ownPool.find(e => matchesEdit(e, { changeId, spot: editIndex }));
      let owner: Thread = replyThread;
      if (!edit) {
        for (const t of threads) {
          const found = rail.info(t.id)?.edits?.find(e => matchesEdit(e, { changeId, spot: editIndex }));
          if (found) { edit = found; owner = t; break; }
        }
      }
      if (edit) {
        const key = editKey(edit);
        const at = (edit as ThreadEdit).at ?? edit.range.start;
        return {
          rowKey: key,
          subject: { time: clockLabel(at), label: (edit.reason && edit.summary) || edit.label },
          hoverTime: at,
          kind: "edit" as const,
          edit,
          owner,
        };
      }
    }
    return undefined;
  }, [beta, activeAskedTask, replyThread, pass, passThread, changes, tasks, footage, allCalls, callNo, focusThread?.id, threadEdits, media, passEditNo, rail, railVersion, threads]);
  const aimOnOpen = callCard ? answeringCut ? !aimed && activeAskedTask?.id === rechecking?.id : aimed?.changeId === pass!.id && aimed.cutIndex === listening!.index
    : editOpen ? answeringEdit ? !aimed && activeAskedTask?.id === editRevisionTask?.id : !!aimed && aimed.cutIndex === undefined && (aimed.changeId === reviewingEdit!.changeId || aimed.changeId === shownChange!.id)
      && (aimed.editIndex === undefined || aimed.editIndex === reviewingEdit!.spot)
    : false;
  const waitingAskTask = pinnedOtherQuestion ?? asking;
  const waitingAskThread = (pinnedOtherQuestion ? pinnedQuestionThread : undefined) ?? askThread;
  const aimMatches = itemThread ? replyThread?.id === itemThread.id && aimOnOpen
    // A suggestion that's open is what the box is on once Revise (R) aims it there.
    : openSuggestion && aimed?.changeId === openSuggestion ? replyThread?.id === suggestionThread!.id
    : waitingAskThread ? replyThread?.id === waitingAskThread.id && !aimedAtItem && activeAskedTask?.id === waitingAskTask?.id : !replyThread;
  // Only an aim made for a cut or an edit follows what's open. One the editor made on a whole request stays theirs.
  emptied.current = () => { if (aimForItem.current && !aimMatches) settleAim.current("moved"); };
  // A message sent while the box is aimed at the cut or edit that's open is a revision of it.
  sentMovesOn.current = aimForItem.current && aimMatches && itemThread ? moveOnFromRevised : noop;
  // A call of the waiting pass is named by where it is on the working cut now, as the label on the video and its dot
  // say it: the working cut can move after the box was aimed. The call's own range is used: an aim made from words
  // chosen in its passage has the words' times, not the cut's.
  const aimedCall = pass && aimed && aimed.changeId === pass.id && aimed.cutIndex !== undefined
    ? allCalls.find(a => a.index === aimed.cutIndex) ?? (aimed.end !== undefined ? { start: aimed.time, end: aimed.end } : undefined) : undefined;
  // A call's tag is its time ("Cut at 2:47"), to the millisecond on a click, where its row is in the list.
  const targetTime = aimed && replyThread && boxTag
    ? (aimedCall && cutName(aimed) === boxTag ? callAtTime(aimed) : undefined) ?? targetTimeOf(aimed) : undefined;
  const aimLabel = !replyThread ? "Starting a new edit"
    : aimedCall && (targetLabel || aimedAtItem) ? `Revising the cut at ${clockLabel((placeCut(aimedCall) ?? aimedCall).start)}`
    : targetLabel ? `Revising ${targetLabel}`
    // A message that came back with its aim names it from the aim itself: a cut by where it is, an edit by its name.
    : aimedAtItem ? `Revising ${aimed!.cutIndex !== undefined ? `the cut at ${clockLabel(aimed!.time)}` : aimed!.label ? `“${aimed!.label}”` : "this edit"}`
    : `${activeAskedTask ? "Answering" : "Replying to"} “${replyThread.title}”`;
  /**
   * What a queued request is waiting for. Held by the pass whose calls are all made, it waits on Scarlet and not the
   * editor: the pass goes in once Scarlet's revisions or rechecks of its cuts are done.
   */
  const waitOf = useMemo(() => queueWaits(tasks, changes, queueMapSpot), [tasks, changes, queueMapSpot]);
  const waitFor = (task: Task) => {
    const wait = waitOf(task);
    const called = wait?.kind === "review" && actions.pass?.change.id === wait.change.id && !actions.pass.calls.some(c => c.state === "open");
    return called ? { kind: "run" as const } : wait;
  };
  const waitHint = (task: Task) => {
    const wait = waitFor(task);
    return !wait ? undefined : wait.kind === "review" ? "Starts once you’ve made your calls on the dialogue pass"
      : wait.kind === "question" ? "Starts once you’ve answered Scarlet" : "Starts when Scarlet finishes what it’s on";
  };

  /**
   * What the next request waits for when that is the editor. It is said on the tray's line, where Next would be: it
   * doesn't start until they act, whatever Scarlet is on meanwhile.
   */
  const waitsOnEditor = (task: Task) => {
    const wait = waitFor(task);
    return wait?.kind === "review" ? "Waits for your calls" : wait?.kind === "question" ? "Answer Scarlet first" : undefined;
  };

  // In the beta layout, when an open edit or call is sent to Working and stays selected, keep its highlight visible
  // briefly once it lands in Working and then clear the selection automatically unless the editor clicks it or starts
  // typing/speaking.
  const openItemInWorking = beta && ((!!reviewingEdit && editSentBack && !answeringEdit)
    || (!!openCall && openCallBack && !answeringCut));
  const prevOpenWorking = useRef<{ key?: string; working: boolean }>({ working: false });
  useEffect(() => {
    const prev = prevOpenWorking.current;
    prevOpenWorking.current = { key: openItemRootKey, working: openItemInWorking };
    if (!beta || !openItemRootKey || !openItemInWorking) {
      setAutoClearWorking(undefined);
      return;
    }
    if (prev.key === openItemRootKey && !prev.working) {
      setAutoClearWorking(was => ({ key: openItemRootKey, seq: (was?.seq ?? 0) + 1 }));
    }
  }, [beta, openItemRootKey, openItemInWorking]);
  const openWorkingRendered = beta && !!openItemRootKey && openItemInWorking && (compact || openDisplaySection === "working");
  // Only the row's light goes after a moment: the edit stays open, with the message box on it, and its card comes back
  // on the new version (AGENTS.md; the edit had stayed closed when its revision landed, so a safe edit's came back unseen).
  const [quietWorkingKey, setQuietWorkingKey] = useState<string>();
  const quietWorking = beta && !!openItemRootKey && openItemInWorking && quietWorkingKey === openItemRootKey;
  useEffect(() => {
    if (!beta || !autoClearWorking || autoClearWorking.key !== openItemRootKey || !openWorkingRendered || written || speaking) return;
    const key = openItemRootKey;
    const timer = window.setTimeout(() => setQuietWorkingKey(key), WORKING_HIGHLIGHT_MS);
    return () => window.clearTimeout(timer);
  }, [beta, autoClearWorking, openItemRootKey, openWorkingRendered, written, speaking]);
  // If an edit or call sent from Done is hidden in Working and the editor explicitly scrubs away to watch another part
  // of the video, let go of that hidden selection so v2 landing later doesn't interrupt playback or hijack the timeline.
  const openWorkingRange = openItemInWorking
    ? (reviewingEdit ? (openContinuousBroll?.range ?? (reviewingEdit.at !== undefined ? { start: reviewingEdit.at, end: reviewingEdit.at } : reviewingEdit.range))
      : openCall ? { start: listedAt.get(openCall.index) ?? openCall.start, end: (listedAt.get(openCall.index) ?? openCall.start) + Math.max(0, openCall.end - openCall.start) } : undefined)
    : undefined;
  useEffect(() => {
    if (!openItemInWorking || !openWorkingRange) return;
    const margin = 5;
    return usePlayerStore.subscribe((now, was) => {
      if (now.seeks === was.seeks) return;
      if (now.time < openWorkingRange.start - margin || now.time > openWorkingRange.end + margin) {
        leftCut.current = undefined;
        leftCallView.current = undefined;
        threadTimeline.clear();
        setFocus(undefined);
        setListening(undefined);
      }
    });
  }, [openItemInWorking, openWorkingRange?.start, openWorkingRange?.end]); // eslint-disable-line react-hooks/exhaustive-deps
  // In the new layout on a narrow window, what stays put above the message box: the request Scarlet is on now, else the
  // pass waiting on the editor's calls. Everything queued waits behind it, so it holds the same place until it's done.
  const [pinHost, setPinHost] = useState<HTMLElement | null>(null);
  const editingPaused = current.project.editingPaused;
  // A request in line again after its question was answered is still the one Scarlet is on: it holds its place for the
  // moment before Scarlet picks it back up, instead of dropping into the conversation and coming back.
  const front = tasks.find(t => t.kind !== "transcribe" && (t.state === "claimed" || t.state === "running" || t.state === "waiting_for_user"))
    ?? tasks.find(t => t.kind !== "transcribe" && t.state === "queued" && !!t.startedAt && !(editingPaused && isProjectEditTask(t)));
  const rootOf = useMemo(() => requestRoots(tasks), [tasks]);
  // A request in the chat that Scarlet has, whose band holds Pause or Resume and Stop. A new one waiting its turn is
  // in the tray instead.
  const editing = tasks.some(task => isProjectEditTask(task) && runIsActive(task) && !(waitingToStart(task) && rootOf(task) === task.id));
  // Active edit work on the video shown here (not paused, not waiting on an answer, and not previewing a Media clip),
  // said under the timeline in the order Scarlet started it.
  const timelineWork = useMemo(() => editingPaused || chosenSource ? [] : tasks
    .filter(task => isProjectEditTask(task) && isWorking(task.state))
    .sort((a, b) => (a.startedAt ?? a.createdAt ?? "").localeCompare(b.startedAt ?? b.createdAt ?? "")), [editingPaused, chosenSource, tasks]);
  const pinned = front ? rootOf(front) : pass && passTask ? rootOf(passTask) : undefined;
  // The requests waiting their turn, in the order Scarlet will run them: a note on a call of the pass that waits goes
  // ahead of a new edit asked before it, which the calls hold back. An interrupted request keeps its place here.
  const cancelTask = useProjectStore(s => s.cancelTask);
  const resumeEditing = useProjectStore(s => s.resumeEditing);
  const holdForRewording = useProjectStore(s => s.holdForRewording);
  const rewordTask = useProjectStore(s => s.rewordTask);
  const startBeforeCalls = useProjectStore(s => s.startBeforeCalls);
  const steerTask = useProjectStore(s => s.steerTask);
  // What the tray couldn't do is said in the banner, as Stop's is: most often, Scarlet began the request first.
  const queueAction = (action: Promise<void>) => { setMenuError(""); return action.catch(e => { setMenuError(errorMessage(e)); throw e; }); };
  // The line is about a request as it stood. Once any request moves on it has nothing left to say, and the tray may
  // have no row left whose press would take it away.
  const taskStates = tasks.map(t => `${t.id}:${t.state}`).join();
  useEffect(() => setMenuError(""), [taskStates]);
  const queued = useMemo(() => queueOrder(tasks, changes, queueMapSpot).filter(t => waitingToStart(t) && rootOf(t) === t.id), [tasks, changes, queueMapSpot, rootOf]);
  const queuedItems = useMemo((): QueuedRequest[] => queued.map(t => {
    const target = targetName(t.context);
    const shortTag = cutName(t.context) ?? (target && tagOf(target));
    const isSingle = beta && t.createdBy.type === "human" && (t.context.cutIndex !== undefined || t.context.editIndex !== undefined || !!t.context.changeId);
    const revTarget: RevisionTargetInfo | undefined = isSingle ? (() => {
      const { changeId, cutIndex, editIndex } = t.context;
      const tThread = threads.find(th => th.id === t.context.threadId || th.tasks.some(x => x.id === t.id));
      if (pass && cutIndex !== undefined) {
        const idx = callNow(pass, { changeId, cutIndex }, passThread?.changes ?? [], changes, tasks, footage);
        const call = idx !== undefined ? allCalls.find(a => a.index === idx) : undefined;
        const passCall = idx !== undefined ? actions.pass?.calls.find(c => c.index === idx) : undefined;
        if (call) {
          const at = listedAt.get(call.index) ?? call.start;
          return {
            action: revisionActionLabel(t, undefined, true),
            time: clockLabel(at),
            title: call.summary || call.reason || "Cut",
            version: !isAddRequest(t) && !isRejectRequest(t) ? (passCall?.version ?? 1) + 1 : undefined,
            needsReview: passCall ? passCall.state === "open" : true,
            active: !!listening && listening.changeId === pass.id && listening.index === call.index,
            onOpen: () => actions.pass?.openCall(call.index),
            onHover: on => lightMark(on ? at : undefined, on && passThread ? { threadId: passThread.id, call: call.index } : undefined),
          };
        }
      }
      if (changeId && editIndex !== undefined) {
        const ownPool = tThread && focusThread?.id === tThread.id && threadEdits.length ? threadEdits
          : tThread && rail.info(tThread.id)?.edits?.length ? rail.info(tThread.id)!.edits!
          : tThread ? threadEditList(tThread, media, changes) : [];
        let edit = ownPool.find(e => matchesEdit(e, { changeId, spot: editIndex }));
        let ownerThread = tThread;
        if (!edit) {
          for (const th of threads) {
            const found = rail.info(th.id)?.edits?.find(e => matchesEdit(e, { changeId, spot: editIndex }));
            if (found) { edit = found; ownerThread = th; break; }
          }
        }
        if (edit && ownerThread) {
          const at = (edit as ThreadEdit).at ?? edit.range.start;
          const active = !!reviewingEdit && matchesEdit(reviewingEdit, edit);
          return {
            action: revisionActionLabel(t, edit, false),
            time: clockLabel(at),
            title: (edit.reason && edit.summary) || edit.label,
            version: !isAddRequest(t) && !isRejectRequest(t) ? editRevisionCount(edit) + 2 : undefined,
            needsReview: !!edit.check,
            active,
            onOpen: () => openEdit(ownerThread!, edit!),
            onHover: on => lightMark(on ? at : undefined, on ? { threadId: ownerThread!.id, editKey: editKey(edit!) } : undefined),
          };
        }
      }
      const fallback = fallbackRevisionTitle(t, shortTag);
      return {
        action: revisionActionLabel(t, undefined, cutIndex !== undefined),
        time: fallback.time,
        title: fallback.title,
      };
    })() : undefined;
    return { id: t.id, text: isRedo(t) ? redoWords(t, tasks, changes) : requestText(t), target: shortTag,
      ...(revTarget && { revisionTarget: revTarget }),
      ...(t.context.attachments?.length && { attachments: t.context.attachments, excludeAttachmentId: t.context.pictureMarks?.attachmentId }),
      ...(t.context.mediaIds?.length && { mediaIds: t.context.mediaIds }),
      // An Add or a Reject edit came from a press on the card: "Add it" and "Reject edit" are no words of the editor's
      // to change or to hand back to the message box.
      fixed: t.createdBy.type !== "human" || isAddRequest(t) || isRejectRequest(t) };
  }), [beta, queued, tasks, changes, threadEdits, threadTimeline.rejected, threads, pass, passThread, allCalls, passEditNo, callNo, footage, focusThread?.id, rail, railVersion, media, listening, reviewingEdit]); // eslint-disable-line react-hooks/exhaustive-deps
  const queueHint = !editingPaused && queued[0] ? waitHint(queued[0]) : undefined;
  const queueWaitsOn = !editingPaused && queued[0] ? waitsOnEditor(queued[0]) : undefined;
  const nextQueuedId = !editingPaused && queued[0] && !queueWaitsOn ? queued[0].id : undefined;
  // Newly submitted localized spot/range requests appear in Working in the Edits column while queued or running,
  // so the editor sees and can highlight or stop them without leaving an older edit selected.
  const taskEvents = useProjectStore(s => s.current?.taskEvents);
  const handedOffAt = useHandedOffModel();
  const openPendingSpotRef = useRef<(taskId: string, range: TimeRange) => void>(noop);
  openPendingSpotRef.current = (taskId, range) => {
    leaveForEdit();
    threadTimeline.clear();
    setFocus(undefined);
    setSelectedPendingSpot(cur => ({ taskId, keepView: false, openCount: (cur?.openCount ?? 0) + 1 }));
    player.seek(range.start, true);
  };
  useLayoutEffect(() => {
    if (!beta || !pendingSpotTasks.length) {
      rail.report("__pending_spots__");
      return;
    }
    const rows: RailRow[] = pendingSpotTasks.map(({ task, original, range }) => {
      const display = range ?? original;
      const busy = isWorking(task.state);
      const status = busy
        ? (handedOffAt(task) ?? "Working…")
        : editingPaused ? undefined : nextQueuedId === task.id ? "Up next" : "Queued";
      const fullText = requestText(task).trim();
      const label = pendingSpotLabel(task);
      const events = busy ? taskEvents?.[task.id] : undefined;
      const liveStep = events?.length ? runNow(events) : undefined;
      return {
        key: `spot/${task.id}`,
        threadId: "__pending_spots__",
        threadOrder: ordered.length + 1,
        at: display.start,
        displayAt: display.start,
        mark: range?.start,
        place: "working",
        label,
        rawLabel: label,
        stretch: range,
        combinable: false,
        word: status,
        workingStatus: status,
        workingTaskIds: [task.id],
        workingRunId: rootOf(task),
        needs: false,
        asks: false,
        isAskingCurrent: false,
        pending: true,
        busy,
        revised: false,
        decided: false,
        rejected: false,
        skipped: false,
        countsAsNeed: false,
        hasNeedNest: false,
        isMarker: false,
        on: activePendingSpot?.task.id === task.id,
        version: 0,
        tipText: fullText || label,
        tipMeta: display.end > display.start ? `${preciseRange(display.start, display.end)} · ${lengthLabel(display.end - display.start)}` : clockLabel(display.start),
        tipDetail: liveStep,
        logControl: "open-edit",
        logLabel: "Working edit",
        open: range ? () => openPendingSpotRef.current(task.id, range) : undefined,
        members: [],
        hadCheck: false,
        nests: [],
      };
    });
    rail.report("__pending_spots__", {
      you: 0, optional: 0, working: rows.length, done: 0,
      threadOrder: ordered.length + 1,
      rows,
      listLoaded: true,
    });
  }, [beta, rail, pendingSpotTasks, editingPaused, nextQueuedId, handedOffAt, taskEvents, ordered.length, rootOf, activePendingSpot?.task.id]);
  useEffect(() => () => rail.report("__pending_spots__"), [rail]);
  // The request whose question holds the queue. In the new layout that question is on the message box only while the
  // box answers it, so "Answer Scarlet first" under the next request leads to it, as Answer on its request does.
  const queueAsked = useMemo(() => {
    const wait = !editingPaused && queued[0] ? waitOf(queued[0]) : undefined;
    if (wait?.kind !== "question") return undefined;
    return threads.find(t => t.question?.id === wait.task.id) ?? threads.find(t => !!t.question && t.tasks.some(x => x.id === wait.task.id));
  }, [editingPaused, queued, waitOf, threads]);
  // Exporting is the next step once the video has edits and nothing waits: no question, no pass, no flagged edit the
  // editor hasn't decided, and no request Scarlet is on or has waiting its turn. The header's Export is white until
  // this version of the video is exported (the editor approved it on 2026-11-23).
  const flagsWait = threadTimeline.edits.some(waitingEdit)
    || passEdits.some(e => !!e.check && !passReviewed(e) && !passRevising(e))
    || [...backgroundReview.values()].some(review => review.head === head && review.markers.some(marker => marker.state === "check"));
  const exportReady = hasCut && changes.some(c => c.state === "approved") && !asking && !pass && !front && !editing
    && !queued.length && !flagsWait;
  // A request picked up again waits in its own block, not in the tray: the block says what it waits for as the tray
  // would, and starts it before the calls the same way.
  const waitsOn = (task: Task) => {
    const words = editingPaused ? undefined : waitsOnEditor(task);
    return words ? { words, startNow: waitFor(task)?.kind === "review" ? () => void queueAction(startBeforeCalls(task.id)).catch(() => {}) : undefined } : undefined;
  };
  function openReplyEdits(thread: Thread, replyId: string, edits: readonly EditRef[], calls: readonly number[]) {
    const editKeys = new Set(edits.map(editKey));
    const callIndices = new Set(calls);
    const view = rail.view();
    const sections: RailSection[] = ["you", "low", "working", "done"];
    const matches: { section: RailSection; row: UnifiedRailRow }[] = [];
    for (const sec of sections) {
      for (const row of view.display.sections[sec]) {
        if (!row.open || !row.threadIds.includes(thread.id)) continue;
        const hasEdit = row.members.some(m => m.threadId === thread.id && editKeys.has(editKey(m.edit)));
        const hasCall = row.rows.some(r => r.threadId === thread.id && r.callIndex !== undefined && callIndices.has(r.callIndex));
        if (hasEdit || hasCall) matches.push({ section: sec, row });
      }
    }
    if (!matches.length) {
      clearSpotlight();
      if (edits[0]) openEdit(thread, edits[0]);
      else if (calls[0] !== undefined) actions.pass?.openCall(calls[0]);
      return;
    }
    const unfoldLow = matches.some(m => m.section === "low");
    const unfoldWorking = matches.some(m => m.section === "working");
    const unfoldDone = matches.some(m => m.section === "done");
    if (unfoldLow || unfoldWorking || unfoldDone) {
      setRailOpen(was => {
        const next = {
          working: was.working || unfoldWorking,
          done: was.done || unfoldDone,
          low: was.low || unfoldLow,
        };
        return next.working === was.working && next.done === was.done && next.low === was.low ? was : next;
      });
    }
    const already = spotlightRef.current?.replyId === replyId;
    const currentRow = (reviewingEdit && focusThread ? view.findForEdit(focusThread.id, reviewingEdit) : undefined)
      ?? (openCall && passThread ? view.findForCall(passThread.id, openCall.index) : undefined)
      ?? (reviewingEdit || openCall ? view.findOpen() : undefined);
    const curIdx = currentRow ? matches.findIndex(m => m.row.key === currentRow.key) : -1;
    const target = already && curIdx >= 0 && matches.length > 1
      ? matches[(curIdx + 1) % matches.length]!.row
      : matches[0]!.row;
    const nextSpotlight = matches.length > 1 ? { replyId, rows: new Set(matches.map(m => m.row.key)) } : undefined;
    spotlightRef.current = nextSpotlight;
    setSpotlight(nextSpotlight);
    target.open?.();
  }
  // The one question that waits, while the box is on it and says Answer. Answer on a question about a cut also opens
  // that cut, and with several waiting it says which the box is on: those keep their link. In the new layout the
  // question the box answers sits on top of it, so its band needs no Answer; aimed elsewhere, it has one.
  const answering = beta
    ? activeAskedTask && (!agentContext || agentContext === "whole") ? activeAskedTask.id : undefined
    : activeAskedTask && !activeAskedTask.cutConflict?.range && (!agentContext || agentContext === "whole")
      && questions.length === 1 ? activeAskedTask.id : undefined;
  const firstQuestionId = (thread: Thread) => questions.find(q => thread.tasks.some(x => x.id === q.id))?.id ?? thread.question?.id;
  const chatActionsNow: ChatActions = { ...actions, answering, firstQuestionId, waitsOn, ...(nextQueuedId && { nextQueuedId }),
    questionDuration: cutDuration ?? 0,
    activeQuestionSpot: activeQuestionSpot ? { taskId: activeQuestionSpot.taskId, range: activeQuestionSpot.range } : undefined,
    showQuestionRange,
    ...(beta && { spotlightReplyId: spotlight?.replyId, openReplyEdits }) };
  // The turns are drawn again only when what they draw from the actions changes: a value, the pass, or what `waitsOn`
  // (for a request in line) and `cutName` (for a request about one cut or edit) answer for the requests there are.
  const chatActions = useStableChatActions(chatActionsNow, [
    questions.map(q => q.id).join("|"),
    requestTasks.filter(t => t.state === "queued").map(t => {
      const held = waitsOn(t);
      return held ? `${t.id}:${held.words}:${held.startNow ? 1 : 0}` : "";
    }).join("|"),
    requestTasks.filter(t => !!t.context.changeId && (t.context.cutIndex !== undefined || t.context.editIndex !== undefined))
      .map(t => cutName(t.context) ?? "").join("|"),
  ]);
  // The queued request whose words are in the message box to change, and the words as they stand there. Scarlet
  // doesn't start it meanwhile. A message being written waits, and is in the box again once these words are done.
  // They are kept as they are typed, as an unsent message is: after a quit the request is in the box again with the
  // words as they stood, and held again, instead of starting a minute later with the words it was first given.
  const [rewording, setRewording] = useState<{ id: string; text: string } | undefined>(() => savedRewording(current.id));
  useEffect(() => saveRewording(current.id, rewording), [current.id, rewording]);
  // Whether the tray is open. Held here: the box it sits on is built again whenever it is aimed somewhere else.
  const trayOpen = useState(false);
  const rewordingItem = rewording && queuedItems.find(item => item.id === rewording.id);
  // While those words are in the box it stays aimed as it was. Once they are done with, it follows what opened meanwhile.
  const rewordingOn = !!rewordingItem;
  heldForWords.current = rewordingOn;
  const wasRewording = useRef(rewordingOn);
  useLayoutEffect(() => {
    const was = wasRewording.current;
    wasRewording.current = rewordingOn;
    if (was && !rewordingOn) settleAim.current("moved");
  }, [rewordingOn]);
  const previewVersion = appliedCut
    ? (afterFallback ? (afterSource?.version === head ? undefined : afterSource?.version) : beforeCut!.version)
    : callView ? callView.version : pinnedCallVersion ?? draftVersion;
  // The player is on the working cut's own clock: nothing open that plays another version or a clip.
  const onWorkingClock = !source && !draftVersion && (!appliedCut || (afterFallback && afterSource?.version === head)) && !listening;
  useLayoutEffect(() => {
    showingWorkingCut(onWorkingClock);
    return () => showingWorkingCut(false);
  }, [onWorkingClock]);
  // An applied cut or callView draws an earlier timeline so removed cut footage stays visible as bands and gaps.
  // Map displayed times back to the current working video's clock so the ruler, clock, and list rows always agree.
  const displayViewTimeline = !source ? (appliedCut && !afterFallback ? beforeTimeline : callView?.timeline) : undefined;
  const displayWorkingTimeline = !source ? (appliedCut && !afterFallback ? (workingAfter ?? timeline) : callView ? timeline : undefined) : undefined;
  const displayClock = useMemo(
    () => buildDisplayClock(displayViewTimeline, displayWorkingTimeline, fps),
    [displayViewTimeline, displayWorkingTimeline, fps],
  );
  const playerVersion = previewVersion ?? timeline?.version ?? head ?? undefined;
  const markSide = appliedCut ? appliedSide : openCall ? listening?.side : undefined;
  const markReview = currentBookmark && markSide ? { bookmark: currentBookmark, side: markSide } : undefined;
  const monitorVersion = source ? undefined : joinedPlayer?.version ?? playerVersion;
  const [returnMark, setReturnMark] = useState<MarkedFrame>();
  const returnToMarked = (frame: MarkedFrame) => {
    const review = frame.review;
    if (!review || frame.version === monitorVersion && frame.mediaId === source?.id) return false;
    player.pause();
    setReturnMark(frame);
    if (review.bookmark !== currentBookmark) setReopen(review.bookmark);
    return true;
  };
  useEffect(() => {
    if (!returnMark?.review || reopen || currentBookmark !== returnMark.review.bookmark) return;
    if (markSide !== returnMark.review.side) {
      if (appliedCut) chooseCutSide(returnMark.review.side);
      else if (openCall) listenSide(returnMark.review.side);
      return;
    }
    if (appliedCut ? joinPending && !cutLoadError : openingJoin) return;
    // The side's audition starts after its decoder mounts. Reopen the mark after that first seek.
    return afterPlayerMount(() => {
      if (monitorVersion === returnMark.version) reopenMarkedFrame(current.id, returnMark);
      setReturnMark(undefined);
      return noop;
    });
  }, [returnMark, reopen, currentBookmark, markSide, monitorVersion, joinPending, openingJoin, cutLoadError]); // eslint-disable-line react-hooks/exhaustive-deps
  const seekFromMessage = useRef<((time: number) => void) | null>(null);
  // Clicking a timestamp in a new message while an applied cut or earlier-version call is open closes that pre-cut
  // clock first so the jump lands at the exact timestamp on the real working cut.
  const pendingMessageSeek = useRef<number | undefined>(undefined);
  useLayoutEffect(() => {
    const target = pendingMessageSeek.current;
    if (target === undefined || source || cutKey || callView || pinnedCallVersion) return;
    pendingMessageSeek.current = undefined;
    seekFromMessage.current?.(target);
  }, [previewVersion, source, cutKey, callView, pinnedCallVersion]);
  const seekMessageTime = useCallback((time: number) => {
    if (!replyTo && !source && (cutKey || callView || pinnedCallVersion)) {
      pendingMessageSeek.current = time;
      leftCut.current = undefined;
      leftCallView.current = undefined;
      threadTimeline.clear();
      setFocus(undefined);
      setListening(undefined);
      return;
    }
    // Replying to the open cut keeps it open: the time is on the working video, drawn on the earlier version.
    seekFromMessage.current?.(displayClock ? (displayClock.toView(time, usePlayerStore.getState().time) ?? time) : time);
  }, [replyTo, source, cutKey, callView, pinnedCallVersion, threadTimeline, displayClock]);
  const previewTimeline = appliedCut
    ? (afterFallback ? (afterSource?.version === head ? undefined : afterTimeline) : beforeTimeline)
    : callView ? callView.timeline : pinnedCallVersion ? callTimeline : draft;
  const workingTimeline = timeline?.version === head ? timeline : undefined;
  const useWorkingMessageClock = !replyTo && !source && (!!cutKey || !!callView || !!pinnedCallVersion);
  const messageTimeline = displayClock ? displayWorkingTimeline : useWorkingMessageClock ? workingTimeline : previewVersion ? previewTimeline : workingTimeline;
  const messageVersion = displayClock ? (displayWorkingTimeline?.version ?? head ?? playerVersion)
    : useWorkingMessageClock ? (workingTimeline?.version ?? head ?? undefined) : playerVersion;
  const messageDuration = useMemo(() => source ? source.duration ?? 0 : messageTimeline ? timelineDuration(messageTimeline) : 0, [source, messageTimeline]);
  const messageClock: MessageClock | undefined = messageDuration > 0 && !replyTo && !rewordingItem
    ? { duration: messageDuration, timeline: messageTimeline, version: messageVersion, mediaId: source?.id, seek: seekMessageTime }
    : undefined;
  const typedTimes = useUiStore(useShallow(s => {
    const point = messageClock && pointOf(s.agentContext);
    // In the new layout the times in a message to the cut or edit that's open are marked too, on the video as it shows.
    if (!((beta && replyTo && !rewordingItem && messageDuration > 0) || (point?.fromMessage && point.version === messageVersion && point.mediaId === source?.id))) return [];
    const parsed = [...new Set(messageTimestamps(s.agentDraft, messageDuration).map(stamp => stamp.time))];
    return displayClock ? parsed.flatMap(t => { const v = displayClock.toView(t); return v !== undefined ? [v] : []; }) : parsed;
  }));
  const chipClock = useMemo(() => messageDuration > 0 ? { duration: messageDuration, seek: seekMessageTime } : undefined, [messageDuration, seekMessageTime]);
  const [aimHost, setAimHost] = useState<HTMLElement | null>(null);


  /**
   * A stretch marked on the timeline's ruler, or taken off there. It goes on the message as it is aimed: a cut or an
   * edit the box talks to stays its target, and Scarlet is told both. With nothing aimed it is a new edit about that
   * stretch. A queued request's words and a message being spoken are left as they are.
   */
  const markRange = (marked: MarkedRange | undefined, byKey?: boolean) => {
    const box = useUiStore.getState();
    if (rewordingItem || box.speaking) return;
    if (marked) setSelectedPendingSpot(undefined);
    const was = box.agentContext && box.agentContext !== "whole" ? box.agentContext : undefined;
    if (!marked && !was?.markedRange) return;
    if (marked && displayClock && !marked.mediaId && marked.version === displayViewTimeline?.version) {
      marked = { ...marked, display: {
        words: formatDisplayRange(marked.start, marked.end, displayClock),
        precise: formatDisplayRange(marked.start, marked.end, displayClock, true),
      } };
    }
    const next = withMarkedRange(box.agentContext, marked);
    if (was && was === wordsInCall.current && next) wordsInCall.current = next;
    box.setAgentContext(next, next && was?.changeId ? was : undefined);
    // In the new layout the stretch is in the words themselves, where the cursor is; an end that moves changes them in
    // place, and a stretch taken off leaves them as the editor wrote them.
    if (beta && marked) {
      const words = marked.display?.words ?? preciseRange(marked.start, marked.end);
      const old = was?.markedRange;
      const wasWords = old && (old.display?.words ?? preciseRange(old.start, old.end));
      if (words !== wasWords) insertInDraft(words, wasWords, byKey);
    }
    // A handle stepped a frame by ← or → keeps the keys, so the next press steps it again.
    if (marked && !byKey) box.focusComposer();
  };
  // A click anywhere but the message box and the timeline takes a marked range off: the timeline says for itself
  // which of its presses do. A drag, a scroll or a press held and moved isn't a click.
  const hasMarkedRange = useUiStore(s => !!markedRangeOf(s.agentContext));
  useOutsideClearMarkedRange(hasMarkedRange, () => markRange(undefined));
  // With a cut or an edit open, a pause puts its time in the box's tag instead, and the message stays the cut's or the
  // edit's. It goes when the video plays on with nothing written, and when another cut or edit opens.
  const [pausedAt, setPausedAt] = useState<PausedAt>();
  const pausedAtRef = useRef(pausedAt);
  pausedAtRef.current = pausedAt;
  useEffect(() => usePlayerStore.subscribe((now, was) => {
    if (!now.playing || was.playing) return;
    const box = useUiStore.getState();
    if (pausedAtRef.current && !box.agentDraft.trim()) setPausedAt(undefined);
  }), []);
  // Words erased while the video plays leave nothing written either, and the video has moved on: the time goes then too.
  useLayoutEffect(() => { if (!written && usePlayerStore.getState().playing) setPausedAt(undefined); }, [written]);
  useLayoutEffect(() => () => setPausedAt(undefined), [replyTo]);
  // Switching between video versions (e.g. Main ↔ Short) starts clean on the new version's timeline: drop open cuts,
  // calls, suggestions, composer targets, and lingering rail rows from the old version. Playhead transitions run
  // synchronously before render (`versionPlaces`): 0:00 on a version's first visit, or its saved place when returning.
  // Renaming the active version keeps its playhead and open workspace state.
  const branchScope = useRef({ projectId: current.id, branch: activeBranch, branchId: current.project.branchId, head: current.project.head });
  const clampRestored = useRef<{ branch: string; time: number } | undefined>(undefined);
  useLayoutEffect(() => {
    const prev = branchScope.current;
    if (prev.projectId === current.id && prev.branch === activeBranch && prev.branchId === current.project.branchId) {
      branchScope.current.head = current.project.head;
      return;
    }
    const sameProject = prev.projectId === current.id;
    branchScope.current = { projectId: current.id, branch: activeBranch, branchId: current.project.branchId, head: current.project.head };
    if (sameProject && consumeBranchRename(current.id, prev.branch, activeBranch)) {
      if (clampRestored.current?.branch === prev.branch) clampRestored.current.branch = activeBranch;
      return;
    }
    clampRestored.current = undefined;
    rail.resetLinger();
    setRailOpen({ working: false, done: false, low: false });
    clearSpotlight();
    setQuestionSpot(undefined);
    leftCut.current = undefined;
    leftCallView.current = undefined;
    cutPlace.current = undefined;
    setFocus(undefined);
    setOpenList(undefined);
    threadTimeline.clear();
    setListening(undefined);
    setReviewId(undefined);
    setCutSide(undefined);
    setScriptFor(undefined);
    setPicked(undefined);
    setOpenedFrom(undefined);
    setAutoClearWorking(undefined);
    dismissedAim.current = undefined;
    setSelectedPendingSpot(undefined);
    setReplyTo(undefined);
    setReplyQuestion(undefined);
    setTargetLabel(undefined);
    setPausedAt(undefined);
    setBackgroundReview(new Map());
    const ui = useUiStore.getState();
    if (ui.agentContext && ui.agentContext !== "whole" && !ui.agentContext.mediaId) ui.setAgentContext(null);
  }, [rail, current.id, activeBranch, current.project.branchId, current.project.head]); // eslint-disable-line react-hooks/exhaustive-deps
  // After old cuts, calls and suggestions close, finish syncing the playhead for a version switch:
  // when the player reuses the same `<video>` element (same head and format, or unedited footage), seek it
  // directly so `video.currentTime` moves to 0:00 (or the version's saved place).
  useLayoutEffect(() => {
    if (listening || reviewingEdit || suggestion) return;
    const pending = consumePendingBranchSeek(current.id, activeBranch);
    if (!pending) return;
    const el = player.element();
    if (el && el === pending.prevVideo) {
      player.seek(pending.time, true);
    } else if (Math.abs(usePlayerStore.getState().time - pending.time) > 1e-6) {
      usePlayerStore.getState().setTime(pending.time, true);
    }
    clampRestored.current = pending.time > 0 ? { branch: activeBranch, time: pending.time } : undefined;
  }, [current.id, activeBranch, listening, reviewingEdit, suggestion]);
  // If a previously visited version grew shorter while the editor was on another version, clamp its restored playhead
  // once its timeline finishes loading.
  useLayoutEffect(() => {
    const restored = clampRestored.current;
    if (!restored || restored.branch !== activeBranch) return;
    if (source || !head || timeline?.version !== head || !cutDuration) return;
    clampRestored.current = undefined;
    const currentAt = usePlayerStore.getState().time;
    if (Math.abs(currentAt - restored.time) < 1e-6 && currentAt > cutDuration) {
      const lastFrame = Math.max(0, (Math.ceil(cutDuration * fps - 1e-6) - 1) / fps);
      usePlayerStore.getState().setTime(lastFrame, true);
    }
  }, [activeBranch, source, head, timeline?.version, cutDuration, fps]);
  // A press, a scrub, a skip on the timeline, a pause, or N aims a new edit at that moment at once in the box's tag,
  // without writing anything into the input box. A message aimed at a cut or an edit, or one being written, stays where
  // it was. Words chosen in the transcript or a stretch marked on the ruler stay through a seek or pause; only N takes
  // their place. With a cut or an edit open, a pause or N into an empty box shows its time in the tag, and the next seek
  // moves it there: the message stays the cut's or the edit's, and Scarlet is told the frame the editor stopped on.
  //
  // The new layout (the editor's decision, 2026-11-24) puts a time in the message's own words instead. A press, a scrub,
  // a skip or a pause only moves the video. Shift + click on the timeline, or N, puts that moment's time into the words
  // where the cursor is, and Shift + drag a stretch (`markRange`). The first time of a new edit is also where it is
  // aimed, to the frame; a message to a cut or an edit stays theirs, and Scarlet is told the first frame picked besides.
  const pickPoint = (picked: AgentContext, how: "seek" | "n" | "pause" | "add") => {
    const displaySample = displayClock && !picked.mediaId ? displayClock.sample(picked.time) : undefined;
    const shownTime = displaySample ? displaySample.time : picked.time;
    const workingPoint = () => displaySample && displaySample.cutOffset === undefined && displayWorkingTimeline
      ? editTargetAt(displaySample.time, displayWorkingTimeline.version, displayWorkingTimeline) : picked;
    if (beta) {
      if (how !== "n" && how !== "add") return;
      const box = useUiStore.getState();
      if (rewordingItem || box.speaking) return;
      const target = box.agentContext;
      if (replyTo) {
        if (aimedAtChange(target) && !pausedAtRef.current) setPausedAt({
          time: picked.time, ...(displaySample && { displayTime: displaySample.time }),
          version: picked.version, ...picked.mediaId && { mediaId: picked.mediaId },
        });
      } else if (!target && !messageTimestamps(box.agentDraft, messageDuration).length) box.setAgentContext({ ...workingPoint(), fromMessage: true });
      insertInDraft(clockLabel(shownTime));
      return;
    }
    const box = useUiStore.getState();
    if (rewordingItem || box.speaking) return;
    const written = box.agentDraft.trim();
    const target = box.agentContext;
    if (replyTo) {
      // N takes the frame as a pause does.
      if (!aimedAtChange(target) || written || (how === "seek" && !pausedAtRef.current)) return;
      setPausedAt({
        time: picked.time, ...(displaySample && { displayTime: displaySample.time }),
        version: picked.version, ...picked.mediaId && { mediaId: picked.mediaId },
      });
      return;
    }
    if (target && target !== "whole" && (target.changeId || written)) return;
    // A message being written about the whole video, aimed or not yet, stays so through a seek: the line above the
    // box offers to bring it along.
    if (how !== "n" && (!target || target === "whole" ? written : !pointOf(target))) return;
    const point = workingPoint();
    playheadPoints.add(point);
    box.setAgentContext(point);
  };
  // It left the queue meanwhile, taken out or begun: the box goes back to the message being written. Not while the
  // project's requests are still loading: the queue then reads empty, and the words restored from before would be lost.
  useEffect(() => {
    if (!current.reviewStatus && rewording && !queued.some(t => t.id === rewording.id)) setRewording(undefined);
  }, [queued, rewording, current.reviewStatus]);
  useRewordingHold(rewording?.id, (id, on) => on ? queueAction(holdForRewording(id, true))
    // Letting go of a hold says nothing when it fails: the hold lapses by itself.
    : holdForRewording(id, false), () => setRewording(undefined));
  // What a message does when it lands, sent while the box was aimed as it is in this render. The Transcript stays open
  // beside the player: the chat, where the message went, is in view with it.
  const sentUnder = (aim: number) => () => {
    if (aims.current === aim) {
      const moveOn = sentMovesOn.current;
      settleAim.current("sent");
      moveOn();
    }
  };
  // Taking the tag off (Backspace in an empty box, or its ×) makes the message a new edit about the whole video. ⌘Z in
  // the empty box puts the aim back as it was, until the box is aimed again or written in. Taken off a box with words in
  // it, the tag isn't ⌘Z's to put back: the words keep their own ⌘Z, also once the editor has deleted them.
  const clearTarget = () => {
    const ui = useUiStore.getState();
    const was = { replyTo, replyQuestion, label: targetLabel, forItem: aimForItem.current, context: ui.agentContext, dismissed: dismissedAim.current, questionSpot };
    const before = aims.current;
    settleAim.current("new");
    if (aims.current === before) { tagTakenOff.current = undefined; return; }
    setQuestionSpot(undefined);
    dismissedAim.current = pinnedOtherQuestion ? (asking ? `ask:${asking.id}` : undefined) : openAimKey;
    tagTakenOff.current = ui.agentDraft.trim() ? undefined : { aim: aims.current, restore: () => {
      const box = useUiStore.getState();
      // The new edit's own box keeps no "whole video" aim left from the tag taken off.
      if (!box.agentDraft) box.setAgentContext(null);
      dismissedAim.current = was.dismissed;
      aimForItem.current = was.forItem;
      countAim();
      openDraft(current.id, was.replyTo);
      setReplyTo(was.replyTo);
      setReplyQuestion(was.replyQuestion);
      setTargetLabel(was.label);
      setQuestionSpot(was.questionSpot);
      useUiStore.getState().setAgentContext(was.context);
      useUiStore.getState().focusComposer();
    } };
  };
  const restoreTarget = () => {
    const taken = tagTakenOff.current;
    tagTakenOff.current = undefined;
    const ui = useUiStore.getState();
    if (!taken || taken.aim !== aims.current || ui.agentDraft.trim() || ui.speaking) return false;
    taken.restore();
    return true;
  };
  // The × on a queued request takes it out of the queue. Its words aren't lost: they land in the message box when that
  // is empty, to send again, change or clear, aimed as the box is. A request Scarlet made itself has no words of the
  // editor's to keep, and a message being written or spoken keeps the box.
  const removeQueued = async (id: string) => {
    const item = queuedItems.find(i => i.id === id);
    // The words as they stand in the box, when it is this request's being reworded.
    const words = item?.fixed ? undefined : rewording?.id === id ? rewording.text : rewordingItem ? undefined : item?.text;
    const boxIsEmpty = () => { const box = useUiStore.getState(); return !box.agentDraft.trim() && !box.speaking; };
    const keep = !!words?.trim() && boxIsEmpty();
    try { await queueAction(cancelTask(id, true)); } catch { return; }
    if (!keep || !boxIsEmpty()) return;
    const box = useUiStore.getState();
    box.setAgentDraft(words!);
    box.focusComposer();
  };
  const { effective } = useAgentAvailability();
  const resumeRunWith = resumeRunChoice(tasks, effective);
  // "Edit now instead" on a note just saved: the note comes off, and its words go to Scarlet as an edit about that moment
  // of the file. With no model to send to, they wait in the box as an edit instead.
  const editInsteadOfNote = async ({ note, text }: { note: Note; text: string }) => {
    if (!effective) {
      setNoteSaved(undefined);
      setNoteAsEdit(note);
      useUiStore.getState().setAgentContext({ clipIds: note.clipIds, time: note.time, end: note.end, mediaId: note.mediaId, version: head ?? undefined });
      useUiStore.getState().setAgentDraft(text);
      useUiStore.getState().focusComposer();
      return;
    }
    setNoteSaved({ note, text, sending: true });
    try {
      await useProjectStore.getState().createTask(current.id, { kind: "edit", ...effective, fromNoteId: note.id, instruction: text,
        context: { branch: activeBranch, branchId: current.project.branchId, ...(head && { version: head }), mediaId: note.mediaId, time: note.time, end: note.end } });
      setNoteSaved(was => was?.kind !== "sent" && was?.note.id === note.id ? { kind: "sent", time: note.time } : was);
    } catch (error) {
      setNoteSaved(was => was?.kind !== "sent" && was?.note.id === note.id ? { note, text, error: errorMessage(error) } : was);
    }
  };
  // Steer: a request that waits behind the one Scarlet is on can send its words into that run now. Until the run hears
  // them, its line says so.
  const steerInto = editingPaused || !queued.length ? undefined : steerTargets(tasks, changes, id => changes.find(change => change.id === id), queueMapSpot);
  const steerItems = !steerInto ? queuedItems : queuedItems.map(item => {
    const task = queued.find(t => t.id === item.id);
    const run = task && steerInto(task);
    return run ? { ...item, steer: task.steeringInto === run.id ? "steering" as const : "ready" as const } : item;
  });
  const steer = (id: string) => void queueAction(steerTask(id)).catch(() => {});
  const stopWorking = (taskIds: readonly string[], queuedOnly = false) => {
    for (const id of taskIds) void queueAction(cancelTask(id, queuedOnly)).catch(() => {});
  };
  // In the 3-column desktop view, card-triggered Add / Reject actions live in the Edits column's Working section
  // instead of appearing as queued "Add it" / "Reject edit" bubbles in chat.
  const chatQueued = useMemo(() => cardActionsInRail
    ? queued.filter(t => !isAddRequest(t) && !isRejectRequest(t))
    : queued, [cardActionsInRail, queued]);
  const chatQueuedIds = useMemo(() => new Set(chatQueued.map(t => t.id)), [chatQueued]);
  const chatSteerItems = useMemo(() => cardActionsInRail
    ? steerItems.filter(item => chatQueuedIds.has(item.id))
    : steerItems, [cardActionsInRail, steerItems, chatQueuedIds]);
  const chatQueueHint = !editingPaused && chatQueued[0] ? waitHint(chatQueued[0]) : undefined;
  const chatQueueWaitsOn = !editingPaused && chatQueued[0] ? waitsOnEditor(chatQueued[0]) : undefined;
  const chatQueueAskedTask = useMemo(() => {
    const wait = !editingPaused && chatQueued[0] ? waitOf(chatQueued[0]) : undefined;
    return wait?.kind === "question" ? wait.task : undefined;
  }, [editingPaused, chatQueued, waitOf]);
  const chatQueueAsked = useMemo(() => {
    if (!chatQueueAskedTask) return undefined;
    return threads.find(t => t.tasks.some(x => x.id === chatQueueAskedTask.id));
  }, [chatQueueAskedTask, threads]);
  // Requests waiting their turn are the editor's messages too: bubbles in the chat, right at the end of the conversation.
  const queueRows = beta && (chatSteerItems.length > 0 || editingPaused) ? <QueueInChat projectId={current.id} items={chatSteerItems} onSteer={steer} hint={chatQueueHint} waits={chatQueueWaitsOn} rewording={rewordingItem?.id}
      onWaits={chatQueueAsked ? () => replyToThread(chatQueueAsked, chatQueueAskedTask) : undefined}
      onRemove={id => void removeQueued(id)}
      paused={editingPaused}
      onContinue={editingPaused ? () => queueAction(resumeRunWith ? resumeEditing(current.id, resumeRunWith) : resumeEditing(current.id)).catch(() => {}) : undefined}
      // The editor's calls are theirs to put off: the request they hold back can start without them.
      onStart={!editingPaused && chatQueued[0] && waitFor(chatQueued[0])?.kind === "review" ? id => void queueAction(startBeforeCalls(id)).catch(() => {}) : undefined}
      // The pencil of the request whose words are in the box puts them back as they were.
      onReword={id => {
        // A message being spoken is the box's until it is out: it would be saved over this request's words.
        if (useUiStore.getState().speaking) return;
        const item = queuedItems.find(i => i.id === id);
        setRewording(item && rewording?.id !== id ? { id, text: item.text } : undefined);
      }} /> : undefined;
  const sentOnAim = sentUnder(aims.current);
  const takingNotes = notesMode && !noteAsEdit && !!chosenSource;
  const composerProps = {
    onOpenMarked: returnToMarked,
    onSendingAnswer: setSendingAnswer,
    welcome: !ordered.length && media.length > 0,
    // In Notes mode the box takes notes, even with a request's reply open in the chat: that waits for the way back.
    newEdit: !replyTo || notesMode, playerVersion, mediaId: source?.id, thread: notesMode ? undefined : replyThread, dropTarget: false,
    // A new request is the latest thing said, so the chat goes to it. Submitting any new edit (whether a highlighted
    // spot/range or a whole-video request) closes any previously open edit without shifting the timeline, leaves the
    // message box clean, and highlights localized spot edits in Working and on the timeline.
    onCreated: (task?: Task) => {
      const now = useProjectStore.getState().current;
      if (now?.id !== current.id || (now.project.branch ?? "main") !== activeBranch || now.project.branchId !== current.project.branchId) return;
      setQuestionSpot(undefined);
      follow.current = true;
      closedForPendingSpot.current = true;
      leftCut.current = undefined;
      leftCallView.current = undefined;
      threadTimeline.clear();
      setFocus(undefined);
      setListening(undefined);
      setReviewId(undefined);
      const spot = task?.context ? taskSpotRange(task) : undefined;
      if (!spot || !task) {
        setSelectedPendingSpot(undefined);
        return;
      }
      workingFoldedByUser.current = false;
      setSelectedPendingSpot(cur => ({ taskId: task.id, keepView: true, openCount: (cur?.openCount ?? 0) + 1 }));
      if (beta) setRailOpen(was => was.working ? was : { ...was, working: true });
    }, onSent: () => { setQuestionSpot(undefined); setNoteAsEdit(false); sentOnAim(); },
    fromNote: notesMode && typeof noteAsEdit === "object" ? noteAsEdit : undefined,
    notes: takingNotes && chosenSource ? { mediaId: chosenSource.id, name: chosenSource.name,
      onEditInstead: () => setNoteAsEdit(true), onSaved: (note: Note, text: string) => setNoteSaved({ note, text }) } : undefined,
    // The box carries a tag naming the cut or edit it revises, or the point a new edit is about. Taking the tag off
    // makes the message a new edit about the whole video.
    messageClock, pausedAt: replyTo && !notesMode ? pausedAt : undefined, targetTime,
    targetTag: notesMode ? undefined : boxTag, targetTagNote: notesMode ? undefined : answerNote, askedTask: notesMode ? null : activeAskedTask ?? null, onClearTarget: clearTarget, onRestoreTarget: restoreTarget,
    // A queued request's words have the box to themselves: its row in the queue, lit, says which request they are.
    rewording: rewordingItem && { id: rewordingItem.id, text: rewording!.text,
      onChange: (text: string) => setRewording(r => r && { ...r, text }),
      onSave: async (text: string, skillIds?: string[]) => {
        if (text !== rewordingItem.text.trim()) await rewordTask(rewordingItem.id, text, skillIds);
        setRewording(active => active === rewording ? undefined : active);
      },
      onCancel: () => setRewording(undefined) },
  };
  // A raw file's notes are dots on its timeline, at their times in the file: a press goes there.
  const noteDots: TimelineDot[] = notesMode ? (fileNotes.get(chosenSource!.id) ?? []).map(n => ({ time: n.time, group: "note",
    title: `Note at ${clockLabel(n.time)}`, summary: n.text, open: () => player.seek(n.time, true) })) : [];
  const openAskedSubject = askedInfo
    ? () => {
        if (askedInfo.kind === "call") {
          if (pass) listenCall(pass, askedInfo.call);
        } else if (replyThread && askedInfo.owner.id === replyThread.id) {
          openEdit(askedInfo.owner, askedInfo.edit);
        } else if (replyThread && activeAskedTask) {
          showQuestionRange(replyThread, activeAskedTask.id, askedInfo.edit.range);
        }
      }
    : undefined;
  const askedSubjectActive = askedInfo
    ? askedInfo.kind === "call"
      ? !!listening && listening.index === askedInfo.call.index && !activeQuestionSpot
      : replyThread && askedInfo.owner.id === replyThread.id
        ? !!reviewingEdit && matchesEdit(reviewingEdit, askedInfo.edit) && !activeQuestionSpot
        : !!activeQuestionSpot && sameQuestionRange(activeQuestionSpot.range, askedInfo.edit.range)
    : false;
  const askedSubject: AskedSubject | undefined = !notesMode && askedInfo ? {
    ...askedInfo.subject,
    active: askedSubjectActive,
    onOpen: openAskedSubject,
    onHover: askedInfo.hoverTime !== undefined ? on => lightMark(on ? askedInfo.hoverTime : undefined) : undefined,
  } : undefined;
  const askedFallback = ((): QuestionTimeline["fallback"] => {
    if (notesMode || !activeAskedTask || !replyThread) return undefined;
    const duration = cutDuration ?? 0;
    const rangeFallback = (range: TimeRange) => {
      if (!(duration > 0) || range.start > duration) return undefined;
      const start = Math.max(0, Math.min(duration, range.start));
      const end = Math.max(start, Math.min(duration, range.end));
      const clamped = { start, end };
      return {
        label: compactClockRange(start, end),
        active: sameQuestionRange(activeQuestionSpot?.range, clamped),
        onOpen: () => showQuestionRange(replyThread, activeAskedTask.id, clamped),
      };
    };
    const conflictRange = activeAskedTask.cutConflict?.range;
    if (conflictRange) {
      if (pass && openAskedSubject) {
        return {
          label: compactClockRange(conflictRange.start, conflictRange.end),
          active: askedSubjectActive,
          onOpen: openAskedSubject,
          onHover: askedSubject?.onHover,
        };
      }
      const fb = rangeFallback(conflictRange);
      if (fb) return fb;
    }
    const marked = activeAskedTask.context.markedRange;
    if (marked && !marked.mediaId) {
      const fb = rangeFallback({ start: marked.start, end: marked.end });
      if (fb) return fb;
    }
    const dialogueRange = activeAskedTask.context.dialogueRange;
    if (dialogueRange) {
      const fb = rangeFallback({ start: dialogueRange.start, end: dialogueRange.end });
      if (fb) return fb;
    }
    const { time, end, mediaId, messageTime } = activeAskedTask.context;
    if (time !== undefined && !mediaId) {
      const fb = rangeFallback({ start: time, end: end ?? time });
      if (fb) return fb;
    }
    if (messageTime && !messageTime.mediaId) {
      const fb = rangeFallback({ start: messageTime.time, end: messageTime.time });
      if (fb) return fb;
    }
    return undefined;
  })();
  const askedTimeline: QuestionTimeline | undefined = !notesMode && activeAskedTask && replyThread && (cutDuration || askedFallback) ? {
    duration: cutDuration ?? 0,
    activeRange: activeQuestionSpot?.taskId === activeAskedTask.id ? activeQuestionSpot.range : undefined,
    fallback: askedFallback,
    onJump: range => showQuestionRange(replyThread, activeAskedTask.id, range),
  } : undefined;
  const composer = beta ? <WorkspaceComposerBeta key={JSON.stringify([current.id, replyTo])} {...composerProps}
    chipClock={chipClock}
    // The box names the cut or edit it talks to as its row does: the row that's open draws itself on the box's line.
    aimSlot={aimMatches && itemThread && aimedAt ? setAimHost : undefined}
    askedSubject={askedSubject} askedTimeline={askedTimeline}
    // A question about a cut opens that cut from the question over the box, as long as it isn't open already.
    onOpenAsked={activeAskedTask?.cutConflict?.range && pass && !(answeringCut && callCard) ? () => replyToThread(replyThread!, activeAskedTask) : undefined} />
    : <WorkspaceComposer key={JSON.stringify([current.id, replyTo])} {...composerProps}
    // Pause, Resume and Stop are at the right of the band of the request Scarlet has. Only with no such band, editing
    // paused while requests wait their turn, does the tray hold Resume.
    tray={queuedItems.length > 0 || (editingPaused && !editing) ? <QueueTray items={steerItems} onSteer={steer} hint={queueHint} waits={queueWaitsOn} rewording={rewordingItem?.id} opened={trayOpen}
      onRemove={id => void removeQueued(id)}
      paused={editingPaused}
      onContinue={editingPaused && !editing ? () => queueAction(resumeRunWith ? resumeEditing(current.id, resumeRunWith) : resumeEditing(current.id)).catch(() => {}) : undefined}
      // The editor's calls are theirs to put off: the request they hold back can start without them.
      onStart={!editingPaused && queued[0] && waitFor(queued[0])?.kind === "review" ? id => void queueAction(startBeforeCalls(id)).catch(() => {}) : undefined}
      // The pencil of the request whose words are in the box puts them back as they were.
      onReword={id => {
        // A message being spoken is the box's until it is out: it would be saved over this request's words.
        if (useUiStore.getState().speaking) return;
        const item = queuedItems.find(i => i.id === id);
        setRewording(item && rewording?.id !== id ? { id, text: item.text } : undefined);
      }} /> : undefined} />;

  const adjustName = rejectTarget ? cutName(rejectTarget) ?? targetName(rejectTarget) : openCall && pass ? cutName({ changeId: pass.id, cutIndex: openCall.index }) : undefined;
  const cutAdjust = useCutAdjust({
    projectId: current.id, branch: activeBranch, branchId: current.project.branchId, head, timeline, media, fps,
    focusThread, shownChange: threadTimeline.originalChange ?? shownChange, reviewingEdit: editSentBack ? undefined : reviewingEdit,
    selectedMoment: !!threadTimeline.selectedMoment || (!!openContinuousBroll && openContinuousBroll.members.length > 1), hasReviewRange: !!reviewRange, singleEdit: threadTimeline.single, leaving: threadTimeline.leaving,
    cutKey, appliedCut: afterFallback ? undefined : appliedCut, beforeTimeline, otherCuts, stagedAround, setCutSide,
    onEngineLeave: asked => asked ? beginEngineReject() : cancelEngineReject(),
    onAppliedRejected: version => finishAfterReject(version),
    ...(adjustName && { cutName: tagOf(adjustName) }),
    pass, openCall, listening, setListening, conflict: !!conflict, openCallBack, deciding: !!deciding,
    heard, callTimeline, callView, passRemovals: callSiblings,
    onDecideCall: choice => { if (openCall) void decideCut(choice); },
  });

  const chatDropHint = dragActive && !chatDropping && !panel && !document.querySelector("dialog[open]");
  const page = <>
    <main className="min-h-0 flex flex-1 flex-col" data-new-layout={beta ? "" : undefined}>
      <div {...workspaceDropProps} className="edit-workspace simple-workspace">
        <ChatRail compact={compact} id="simple-chat" className="simple-rail" label="Chat" storageKey="scarlet.simpleChatWidth" initialWidth={beta ? sideRailWidth : simpleRailWidth} minWidth={SIMPLE_RAIL_MIN}
          // With the Transcript open the chat leaves it its narrowest, so the two never take the player's room between them.
          // The new layout also leaves room for its column of edits at its narrowest.
          reserve={(beta && !notesMode ? REVIEW_RAIL_MIN : 0) + (transcript ? TRANSCRIPT_RAIL_MIN : 0)}>
          <SimpleHeader projectName={current.project.name} importing={importing} importFailed={importFailed}
            threadInput={replyThread ? activeAskedTask ? "answer" : "reply" : undefined} menuSays={menuSays} toLearn={toLearn}
            transcript={transcript} setTranscript={setTranscript} setPanel={setPanel} openLearnings={() => { setLearnFocus(undefined); setPanel("learnings"); }}
            exportReady={exportReady} />
          {panel === "learnings" && <LearningsPanel focus={learnFocus} onOpenDecision={openDecision} onClose={() => { setPanel(null); setLearnFocus(undefined); }} />}
          {panel === "transitions" && alphaTransitions && <TransitionsPanel onClose={() => setPanel(null)} />}
          {/* A pause of caching isn't said here: the editor chose it, and the menu's Resume caching row says it. */}
          {(importFailed || menuError) && <div className="simple-banner" role="status">
            <span>{menuError || "Some files need attention."}</span>
            {importFailed && !menuError && <button type="button" className="simple-link" onClick={() => setPanel("media")}>View media</button>}
          </div>}
          <div {...chatDropProps} data-media-drop={rewordingItem ? "disabled" : "chat"} className="simple-thread" data-notes-mode={notesMode ? "" : undefined} onClick={beta ? undefined : letGoOnChatPress}>
            {/* Notes mode is a mode of its own: the column holds the open file's notes, not the conversation, which is
                kept as it was for the way back. */}
            {notesMode && <NotesList name={chosenSource!.name} notes={fileNotes.get(chosenSource!.id) ?? []}
              onSeek={time => player.seek(time, true)}
              onRemove={note => void useProjectStore.getState().dismissNote(current.id, note.id).catch(() => {})} />}
            <div ref={chat} className="simple-chat" hidden={notesMode} onScroll={beta ? e => {
              const pane = e.currentTarget;
              follow.current = pane.scrollHeight - pane.clientHeight - pane.scrollTop < 48;
            } : undefined}>
              {current.reviewStatus === "loading" ? <Loading label="Loading edits…" />
                : current.reviewStatus === "error" ? <p className="simple-error" role="alert">{current.reviewError}{" "}
                  <button type="button" className="simple-link" onClick={() => void useProjectStore.getState().load(current.id)}>Retry</button></p>
                : ordered.length ? (beta ? chatFeed.map(item => item.kind === "thread"
                  ? <TurnBeta key={item.thread.id} projectId={current.id} thread={item.thread} threadOrder={item.index} actions={chatActions}
                    pinned={compact ? pinned : undefined} pinHost={compact ? pinHost : null} list={listOf(item.thread.id)}
                    askingRowKey={askedInfo?.rowKey} cardActionsInRail={cardActionsInRail}
                    reportReviewMarkers={showOtherFlags && item.thread.id !== focusThread?.id && item.thread.id !== passThread?.id
                      ? reportReviewMarkers : undefined} />
                  : <div key={`rev:${item.runId}`} className="simple-revision-slot" ref={chatSlots.ref(item.runId)} />)
                : ordered.map((thread, i) => <Turn key={thread.id} projectId={current.id} thread={thread} actions={chatActions}
                    list={listOf(thread.id)} laterRequests={ordered.length - 1 - i}
                    reportReviewMarkers={gapsShown || ((showOtherFlags || showEvery) && thread.id !== focusThread?.id && thread.id !== passThread?.id)
                      ? reportReviewMarkers : undefined} reportEvery={showEvery || gapsShown} />))
                : !media.length ? <p className="simple-empty">Say what you want to make, or drop files here to attach them.</p>
                : caching ? <p className="simple-empty" role="status">You can start editing while the video caches.</p>
                : activeBranch !== "main" ? (
                  <div className="simple-version-empty">
                    <div className="simple-version-empty-head">
                      <AspectGlyph aspect={current.project.settings.aspect} size={14} />
                      <span>{versionDisplayName(activeBranch)}</span>
                      <span className="simple-version-empty-meta tnum">
                        {current.project.settings.aspect} · {current.project.settings.width}×{current.project.settings.height}
                      </span>
                    </div>
                    <p>
                      Ready to edit on its own timeline. Tell Scarlet how to adapt this mix — like reframing for vertical or cutting down to highlights.
                    </p>
                  </div>
                )
                // Footage and no request yet: the chat stays clear, and the message box glows softly to say where to begin.
                : null}
              {/* A new timeline that keeps failing to read is said after the conversation, which stays where it is. */}
              {!current.reviewStatus && current.headError && <p className="simple-error" role="alert">{current.headError}{" "}
                <button type="button" className="simple-link" onClick={() => void useProjectStore.getState().load(current.id)}>Retry</button></p>}
              {/* In the new layout's three columns, queued bubbles stay inside the one chat scroll flow so no pinned block
                  can overlap or slice chat text. */}
              {beta && !compact && !notesMode && queueRows}
            </div>
            {!beta && <ReviewDock key={current.id} store={dock} threadIds={threadIds} list={[dockList, setDockList]} laterRequests={ordered.length}
              onListOpen={listOpen} onKeepConfident={keepConfident} />}
            {beta && compact && <div ref={setPinHost} className="simple-pin" aria-label="Working on now" hidden={notesMode} />}
            {beta && compact && !notesMode && queueRows}
            {/* The tag in the box shows where a message goes. This line says it for screen readers only. */}
            {!rewordingItem && (replyThread || !aimMatches) && <div className="simple-target" role="status">
              <span>{aimLabel}</span>
            </div>}
            {composer}
            {chatDropping && <div className="chat-drop-overlay" aria-hidden="true">
              <span>Attach to your message</span>
              <small>Images, sounds, video, or documents</small>
            </div>}
            {chatDropHint && <div className="drop-zone-hint" aria-hidden="true">
              <span className="drop-zone-hint-pill">Drop in chat to attach</span>
            </div>}
          </div>
        </ChatRail>
        {/* Notes mode edits nothing, so the edits column steps aside while it's on and the player takes its room. */}
        {beta && <ReviewRail projectId={current.id} store={rail} compact={compact} reserve={transcript ? TRANSCRIPT_RAIL_MIN : 0} hidden={notesMode}
          open={railOpen} onOpen={(section, open) => {
            if (section === "working") workingFoldedByUser.current = !open;
            setRailOpen(was => ({ ...was, [section]: open }));
          }}
          selected={reviewingEdit ? editKey(reviewingEdit) : listening ? `call/${listening.index}` : activePendingSpot ? `spot/${activePendingSpot.task.id}` : undefined}
          spotlightRows={spotlight?.rows} quietWorking={quietWorking}
          onDoneLow={keepLowRisk} onStopWorking={stopWorking} onHover={lightMark} />}
        <Dropzone className="workspace-stage simple-stage" label="Add to project media" notice={notice} hint="Drop here to add to media"
          lit={workspaceDropping} onPaths={addPathsToMedia} onFiles={addFilesToMedia}>
          {notesMode && <NotesModeHeader name={chosenSource!.name} notes={fileNotes.get(chosenSource!.id)?.length ?? 0} onBack={backToVideo} />}
          {/* An applied cut plays on the version before it, where the working cut's times don't hold, and a suggestion's
              dots are all its own: neither has dots beside its band. */}
          <CutPreview simple={{ markReview, seekFromMessage, typedTimes, displayClock, hasTopHeader: notesMode,
            notice: notesMode ? <NoteSavedNotice saved={noteSaved} onEditInstead={saved => void editInsteadOfNote(saved)} onBackToEdit={backToVideo} onDone={() => setNoteSaved(undefined)} />
              : afterFallback && !source ? <div className="cut-fallback-notice" role="status">
                <span>{afterSource?.version === head
                  ? "Footage around this cut changed later — playing your current video"
                  : "Footage around this cut changed later — playing this cut’s saved video"}</span>
                <span aria-hidden="true">·</span>
                <button type="button" title="Play Before (\)" onClick={() => chooseCutSide("before")}>Show Before</button>
              </div> : undefined,
            marks: source ? noteDots : beforeCut ? [] : suggestion && lineFocus ? marks : shownMarks, fit: fitTimeline, focus: lineFocus, label: onVideo, compareHost: reviewingEdit ? compareHost : undefined, above: rejectedCard ?? editCard ?? callCard ?? suggestCard, foot: <><TimelineWorking tasks={timelineWork} rootOf={rootOf} />{undoFoot}</>,
            gaps: cutKey && !afterFallback ? [...gaps, ...stagedGaps] : callGaps ?? (stagedGaps.length ? stagedGaps : undefined),
            skippedRanges: afterFallback ? (stagedCalls.length ? stagedCalls.map(c => c.removed) : undefined)
              : cutKey || callView || !stagedCalls.length
              ? joinedPlayer?.clock.removed && playedListen !== appliedListen ? [...joinedPlayer.clock.removed, ...stagedAround.map(c => c.removed)]
                : joinedPlayer?.clock.removed ?? stepsOver(playedListen ?? playedAudition)
              : stagedCalls.map(c => c.removed),
            passageSkips: (!cutKey || afterFallback) && !callView && stagedCalls.length ? stagedCalls.map(c => c.removed) : undefined,
            nextCutPlayback, cutPlayback: appliedListen && beforeTimeline && cutKey && appliedCut && !afterFallback
              ? { key: editPlaybackKey(reviewingEdit!, appliedAfterVersion, cutBase), start: appliedListen.start, side: appliedSide,
                beforeWindow: preparedEdit?.before.window, afterWindow: preparedAfter?.window,
                beforeFile: preparedEdit?.before.file, afterFile: preparedAfter?.file }
              // On the version that still has the footage around the call, Before plays that version, and After the
              // same file as on the working cut, prepared ahead or not, through its own clock.
              : callView && viewAudition && listening
                ? { key: `${callPlaybackKey(listening.index, head ?? "")}@${callView.version}`, start: viewAudition.start, side: listening.side,
                  ...preparedCall && preparedCall.after.version === viewJoined?.version && { afterWindow: preparedCall.after.window, afterFile: preparedCall.after.file } }
              : audition && listening && callTimeline && heard && !conflict
                ? { key: callPlaybackKey(listening.index, callTimeline.version), start: audition.start, side: listening.side,
                  beforeWindow: preparedCall?.before.window, afterWindow: preparedCall?.after.window,
                  beforeFile: preparedCall?.before.file, afterFile: preparedCall?.after.file } : undefined,
            onGap: hearInBefore, onBand, cutAdjust, onPick: pickPoint, ...beta && { shiftTimes: true }, onRange: markRange, holdPassage: cutWaits, reviewRange,
            questionPassage: activeQuestionSpot ? { key: `${activeQuestionSpot.taskId}:${activeQuestionSpot.range.start}-${activeQuestionSpot.range.end}:${activeQuestionSpot.take}`, range: activeQuestionSpot.range } : undefined,
            ...(openContinuousBroll && { editSection: { range: openContinuousBroll.range, beforeChange: openContinuousBroll.beforeChange } }), heard: heardPick, quiet: quietOpen, versions: versionsShown, onVersionSwitched: () => { setFocus(undefined); setOpenList(undefined); } }} threadView={playerView}
            workingCache={workingCache} draftVersion={previewVersion} draft={previewTimeline}
            draftFile={appliedCut ? (afterFallback ? (afterSource?.version === head ? undefined : appliedCache?.url) : beforeCacheUrl) : undefined}
            openingJoin={!source && (appliedCut ? joinPending : openingJoin)} cutLoadError={cutLoadError}
            draftFailed={openingJoin ? !!single.error || (!!single.preview && !listenJoined) : pinnedCallVersion ? !!savedBefore.error : !appliedCut && draftFailed}
            onRetryDraft={openingJoin ? single.retry : pinnedCallVersion ? savedBefore.retry : retryDraft} source={source} autoPlaySource={sourceChoice.play && source === chosenSource} hasCut={hasCut}
            change={side === "after" && draftVersion && !appliedCut ? viewed : undefined} spot={shownPlace} approval={side === "after" && !!draftVersion && !appliedCut} playChange={reviewPlays}
            active={workspaceActive} onMedia={() => setPanel("media")} joined={joinedPlayer} />
          {!beta && chosenSource && hasCut && source === chosenSource && <div className="simple-decide" role="region" aria-label="Source preview">
            <span className="simple-decide-text"><small>Source clip</small>{chosenSource.name}</span>
            <button type="button" className="btn-ghost" onClick={backToVideo}>Back to the video</button>
          </div>}
        </Dropzone>
        {transcript && <TranscriptRail compact={compact} paneKey={source?.id ?? previewVersion ?? head}
          draft={previewTimeline} displayClock={displayClock} source={source} beside={beta ? ["simple-chat", "simple-review-rail"] : undefined} onAsk={askAbout} onClose={() => setTranscript(false)} />}
      </div>
    </main>
    {panel === "media" && <MediaDrawer uploads={uploads} notice={local ? undefined : notice} notesMode={beta} openId={notesMode ? chosenSource!.id : undefined}
      hasCut={hasCut} cutDuration={cutDuration ?? 0} onBackToEdit={() => { backToVideo(); setPanel(null); }}
      onPlay={id => previewSource(id, true)} onClose={() => setPanel(null)} />}
    {panel === "export" && <ExportSheet hasCut={hasCut} onClose={() => setPanel(null)} />}
  </>;
  return beta
    ? <ReviewRailContext.Provider value={rail}><ChatSlotContext.Provider value={chatSlots}><AimHostContext.Provider value={aimHost}><EditHoverContext.Provider value={hoveredEdit}>
      {page}
    </EditHoverContext.Provider></AimHostContext.Provider></ChatSlotContext.Provider></ReviewRailContext.Provider>
    : <ReviewDockContext.Provider value={dock}><EditHoverContext.Provider value={hoveredEdit}>
      {page}
    </EditHoverContext.Provider></ReviewDockContext.Provider>;
}
