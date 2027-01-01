import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { isAddRequest, isProjectEditTask, isRejectRequest, requestTargetKey, requestText, locatedSpot, type SpotRangeMapper, type Task, type Thread } from "@scarlet/shared";
import { useWorkingProgress } from "../../components/review/RunBundle";
import { draftStorageKey } from "../../stores/draftParts";
import { useProjectStore } from "../../stores/project";
import { useUiStore } from "../../stores/ui";
import { Icon } from "../../components/ui/primitives";
import { createdMixesForRun, createdMixKey, createdMixSummary, type CreatedMixContext, type ResolvedCreatedMix } from "../../lib/createdMixes";
import { clock, parseTimestamp } from "../../lib/format";
import { isComposing } from "../../lib/hotkeys";
import { readStoredObject } from "../../lib/localJson";
import { isDialoguePass, waitsToPlay } from "../../lib/passCalls";
import { aboutOne, aimOf, requestRoots, threadRuns, type Run } from "../../lib/requestRuns";
import { originalReviewRef } from "../../lib/editReviews";
import { failureReason, requestTarget, stoppedReason } from "../../lib/threads";
import type { RailDisplayView, UnifiedRailRow } from "./railStore";
import { PosterShimmer } from "./WorkSpin";
import "./conversations.css";
import "./conversationMotion.css";

type Receipt = { answer: string; done: boolean };
type Receipts = Record<string, Receipt>;
export type ConversationRow = {
  thread: Thread;
  section: "you" | "working" | "done";
  status?: string;
  /** Quiet factual subtitle (e.g. created mix name) shown in the Edits list both before and after reading. */
  subtitle?: string;
  answer?: string;
  /** Numeric video time in seconds when the conversation points at a specific spot on the video. */
  at?: number;
  /** The version `at` is a time on: the video as it ran when the editor asked. `rowsOnCut` says it on the video now. */
  atVersion?: string;
  answerTime?: string;
  answerRun?: string;
  /** Reply or failure note shown on the review card under the video. */
  replyText?: string;
  /** Resolved mixes created by an edit-free reply so its card can link straight to them. */
  mixes?: ResolvedCreatedMix[];
  /** Request whose context can supply a preview thumbnail (raw file, clip, or image attachment). */
  spotTask?: Task;
  /** Setback kind for interrupted or failed requests. */
  setbackKind?: "interrupted" | "failed";
  /** A request that stopped and waits on nothing Scarlet can do: Done moves it out of Needs review until it changes. */
  setback?: string;
};

const typedRequest = (t: Task) => t.createdBy.type === "human" && !isAddRequest(t) && !isRejectRequest(t);

function spotTimeOf(task: Task | undefined, targeted: boolean): Pick<ConversationRow, "at" | "atVersion"> {
  if (!task) return {};
  const { mediaId, time, version } = task.context;
  const spot = !targeted ? locatedSpot(task) : mediaId || time === undefined ? undefined : { start: time, version };
  return spot ? { at: spot.start, ...(spot.version && { atVersion: spot.version }) } : {};
}

function conversationSpot(thread: Thread, preferred?: Task): Pick<ConversationRow, "at" | "atVersion" | "spotTask"> {
  const runs = threadRuns(thread);
  const run = (preferred ? runs.findLast(r => r.task.id === preferred.id || aimOf(r).id === preferred.id) : undefined)
    ?? runs.findLast(r => r.task.state !== "cancelled" && typedRequest(aimOf(r)));
  const request = preferred ?? (run ? aimOf(run) : thread.tasks.findLast(t => t.state !== "cancelled"));
  const targeted = run ? aboutOne(run) : !!(request && (request.context.editIndex !== undefined || request.context.cutIndex !== undefined));
  return { ...spotTimeOf(request, targeted), ...(request && { spotTask: request }) };
}

/** Whether a row's time is on another version than `version`, the one on screen. */
export const onOtherVersion = (row: ConversationRow, version: string | undefined) =>
  row.at !== undefined && !!row.atVersion && row.atVersion !== "head" && row.atVersion !== version;

/**
 * The rows with their times on the video as it runs now. An edit made since can move the footage a request was about, or
 * take it out: with it gone, or its version still being read, the row has no time, frame or place to go to.
 */
export function rowsOnCut(rows: ConversationRow[], version: string | undefined, mapSpot: SpotRangeMapper): ConversationRow[] {
  if (!rows.some(row => onOtherVersion(row, version))) return rows;
  return rows.map(row => {
    if (!onOtherVersion(row, version)) return row;
    const spot = version && mapSpot({ start: row.at!, end: row.at! }, row.atVersion!, version);
    if (!spot) return { ...row, at: undefined, answerTime: undefined, spotTask: undefined };
    return { ...row, at: spot.start, ...(row.answerTime && { answerTime: clock(spot.start) }) };
  });
}

// A question about an edit shares the original request's thread. Keep the topic
// through follow-ups without changing the original request or its ID.
export function editConversation(thread: Thread, request?: Task): Thread {
  const topic = thread.question ?? request ?? thread.tasks.findLast(t => t.state !== "cancelled" && typedRequest(t) &&
    (t.context.editIndex !== undefined || t.context.cutIndex !== undefined));
  const title = topic && typedRequest(topic) ? requestText(topic).trim() : undefined;
  return title && title !== thread.title ? { ...thread, title } : thread;
}

// A completed request with no edits is a text reply. Requests that saved edits
// already have their own rows in the edit list, so only questions, failures,
// unreviewed proposals and edit-free replies stay in Needs review.
export function conversationRow(
  thread: Thread,
  receipt?: Receipt,
  hasReviewCall = false,
  mixCtx?: CreatedMixContext,
): ConversationRow | undefined {
  if (thread.question) return { thread: editConversation(thread), section: "you", status: "Needs your answer", ...conversationSpot(thread, thread.question) };
  if (thread.active && !requestTargetKey(thread.active, thread.changes)) return;
  // A request that stopped early, or an edit whose version couldn't be prepared (which has nothing to review), says so
  // until the editor retries it or moves it to Done. A retry or anything else new in the request brings it back.
  if (thread.needs === "interrupted" || thread.needs === "task_failed" || thread.needs === "failed") {
    const setback = JSON.stringify([thread.needs, thread.updatedAt]);
    const setbackKind: "interrupted" | "failed" = thread.needs === "interrupted" ? "interrupted" : "failed";
    const latestTask = thread.tasks.findLast(t => t.state !== "cancelled");
    // In the chat's words: what a host reported can be a command or a stack trace.
    const replyText = (latestTask && stoppedReason(latestTask, thread.changes))
      || (thread.needs === "failed" ? failureReason(thread.latest?.error) : undefined)
      || (thread.needs === "interrupted" ? "This request stopped before finishing."
        : thread.needs === "failed" ? "Couldn’t prepare this edit." : "This request couldn’t finish.");
    const spot = conversationSpot(thread);
    const meta = { setback, setbackKind, replyText, ...spot, ...(spot.at !== undefined && { answerTime: clock(spot.at) }) };
    if (receipt?.answer === setback && receipt.done) return { thread, section: "done", ...meta };
    return { thread, section: "you", ...meta, status: thread.needs === "interrupted" ? "Interrupted" : "Couldn’t finish" };
  }
  // A staged cut already has a review row. The same request can also leave a
  // separate proposal that still needs its own review.
  const covered = hasReviewCall && thread.needs === "decision" && thread.latest && isDialoguePass(thread.latest)
    && !thread.changes.some(c => !isDialoguePass(c) && waitsToPlay(c, thread));
  if (thread.needs === "decision" && !covered) return { thread, section: "you", status: "Suggested edit", ...conversationSpot(thread) };
  // A newer request supersedes earlier ones about the same cut. Different cuts
  // can finish out of order, so use the last edit-free reply to arrive for the receipt.
  const targets = new Set<string>();
  const runs = threadRuns(thread);
  let latest: { run: Run; at: number; mixes: ResolvedCreatedMix[] } | undefined;
  for (let i = runs.length - 1; i >= 0; i--) {
    const run = runs[i]!;
    const task = run.task;
    if (task.state === "cancelled") continue;
    const request = aimOf(run);
    const target = requestTargetKey(request, thread.changes);
    if (target && targets.has(target)) continue;
    if (target) targets.add(target);
    if (typedRequest(request) && isProjectEditTask(task) && !task.retryTaskId && task.state === "done") {
      const saved = run.attempts.some(t => t.changeIds.length || thread.changes.some(c => c.taskId === t.id));
      const replied = !!(task.reply?.trim() || task.summary?.trim());
      const mixes = !saved && mixCtx ? createdMixesForRun(run, mixCtx) : [];
      if (!saved && (replied || mixes.length > 0)) {
        const at = parseTimestamp(task.finishedAt);
        if (!latest || at > latest.at) latest = { run, at, mixes };
      }
    }
    if (!target) break;
  }
  if (!latest) return;
  const { run, mixes } = latest;
  const { task } = run;
  const request = aimOf(run);
  const answer = JSON.stringify([task.id, task.finishedAt]);
  const seen = receipt?.answer === answer;
  const spot = spotTimeOf(request, aboutOne(run));
  const subtitle = createdMixSummary(mixes);
  const replyText = task.reply?.trim() || task.summary?.trim() || undefined;
  return { thread: editConversation(thread, aboutOne(run) ? request : undefined), answer, answerRun: run.root,
    ...spot,
    answerTime: spot.at === undefined ? undefined : clock(spot.at),
    ...(replyText && { replyText }),
    ...(mixes.length > 0 && { mixes }),
    spotTask: request,
    section: seen && receipt.done ? "done" : "you",
    status: seen ? undefined : "New reply", ...(subtitle && { subtitle }) };
}

function rowEdits(thread: Thread, row: UnifiedRailRow) {
  const edits = row.members.filter(m => m.threadId === thread.id).map(m => m.edit);
  if (!edits.length && row.editRef) edits.push(row.editRef);
  return edits;
}

function rowDraft(thread: Thread, row: UnifiedRailRow, edits: ReturnType<typeof rowEdits>) {
  return JSON.stringify(["conversation", thread.id, edits.length ? originalReviewRef(edits) : row.key]);
}

function targetsRow(thread: Thread, row: UnifiedRailRow, edits: ReturnType<typeof rowEdits>,
  context: Pick<Task["context"], "changeId" | "editIndex" | "cutIndex">) {
  const cut = row.conversationCut;
  if (context.cutIndex !== undefined) {
    if (cut && context.changeId === cut.changeId) return context.cutIndex === cut.index;
    if (!cut && !edits.some(e => e.beforeCut)) return false;
  }
  const target = requestTarget({ context }, undefined, thread.changes, edits, thread.tasks);
  return !!target?.edit || (!!cut && target?.changeId === cut.changeId && target.call === cut.index);
}

/**
 * A request about one cut or edit is that row while the row says Scarlet is on it. The edit can leave the video
 * meanwhile, and a rejected edit or a call decided earlier only has a row in Done.
 */
const hasRow = (thread: Thread, task: Task, rows: readonly UnifiedRailRow[]) => rows.some(row => row.threadIds.includes(thread.id)
  && (row.workingTaskIds?.includes(task.id) || (row.pending && targetsRow(thread, row, rowEdits(thread, row), task.context))));

function rowChanges(row: UnifiedRailRow, edits: ReturnType<typeof rowEdits>) {
  const ids = edits.flatMap(e => [e, ...e.previous, ...e.joined ?? []].map(ref => ref.changeId));
  if (row.conversationCut) ids.push(row.conversationCut.changeId);
  return ids;
}

/** Keep a request that made several rows apart from the discussion of any one of them. */
export function rowConversation(thread: Thread, row: UnifiedRailRow, questions: readonly Task[], rows: readonly UnifiedRailRow[], draft?: string) {
  const edits = rowEdits(thread, row);
  const edit = row.threadId === thread.id ? row.editRef ?? edits[0] : edits[0];
  const rootOf = requestRoots(thread.tasks);
  // Count rows, not saves. One save can make many edits, and a request can save several times.
  const changes = new Set(rowChanges(row, edits));
  const otherChanges = new Set(rows.flatMap(other => other.key !== row.key && other.threadIds.includes(thread.id)
    ? rowChanges(other, rowEdits(thread, other)) : []));
  const made = new Set<string>(), related = new Set<string>(), elsewhere = new Set<string>();
  const byId = new Map(thread.tasks.map(t => [t.id, t]));
  const saved = (task: Task, id: string) => {
    const root = rootOf(task);
    made.add(root);
    if (changes.has(id)) related.add(root);
    if (otherChanges.has(id)) elsewhere.add(root);
  };
  for (const task of thread.tasks) for (const id of task.changeIds) saved(task, id);
  for (const change of thread.changes) {
    const task = change.taskId && byId.get(change.taskId);
    if (task) saved(task, change.id);
  }
  // A revision is about the edit it targeted, even when it resaved a whole pass.
  // Keep retries and resumed attempts with the request that started them.
  const targeted = new Set<string>(), excluded = new Set<string>();
  for (const task of thread.tasks) {
    const { editIndex, cutIndex } = task.context;
    if (editIndex === undefined && cutIndex === undefined) continue;
    (targetsRow(thread, row, edits, task.context) ? targeted : excluded).add(rootOf(task));
  }
  const originalIds = new Set<string>();
  const tasks = thread.tasks.filter(task => {
    const root = rootOf(task);
    if (excluded.has(root)) return false;
    if (targeted.has(root)) return true;
    if (related.size && made.has(root) && !related.has(root)) return false;
    // A review can flag another request's edits without saving them itself.
    if (otherChanges.size && (!related.has(root) || elsewhere.has(root))) {
      originalIds.add(task.id);
      return false;
    }
    return true;
  });
  const taskIds = new Set(tasks.map(t => t.id));
  const question = questions.find(q => taskIds.has(q.id));
  const title = `${clock(row.displayAt)} · ${row.label}`;
  return { row, edit, edits, taskIds, originalIds, draft: draft ?? rowDraft(thread, row, edits), thread: { ...thread, tasks, question, title } };
}

const aboutEdit = (row: UnifiedRailRow) => !!(row.members.length || row.editRef || row.conversationCut);

// Select the draft once on opening. An unsent revision in the edit card belongs
// to this conversation only when it points at this particular edit or cut.
// `ownRow`: a row with no edit yet still opens the whole conversation.
function draftForRow(projectId: string, thread: Thread, row: UnifiedRailRow, ownRow: boolean) {
  const edits = rowEdits(thread, row);
  const draft = rowDraft(thread, row, edits);
  const ui = useUiStore.getState();
  const read = (id: string) => {
    const key = JSON.stringify([projectId, id]);
    return ui.draftOwner === key ? ui : ui.savedDrafts[key];
  };
  const box = read(draft);
  if (box?.agentDraft.trim()) return draft;
  const card = read(thread.id);
  const aim = card?.agentContext;
  if (card?.agentDraft.trim() && aim && aim !== "whole" && targetsRow(thread, row, edits, aim)) return thread.id;
  if (box?.replyQuote) return draft;
  // A request writes in the whole conversation's box until it has made an edit. A message left unsent there is found
  // from each edit once those are the only way in.
  const whole = "conversation/" + thread.id;
  const left = read(whole);
  return !aboutEdit(row) || (!ownRow && (left?.agentDraft.trim() || left?.replyQuote)) ? whole : draft;
}

export function useConversations(scope: readonly [string, ...unknown[]], threads: readonly Thread[],
  sections: RailDisplayView["sections"], threadsByRun: ReadonlyMap<string, Thread>, questions: readonly Task[],
  /** The proposal being applied, by id. */
  applying?: string) {
  const key = draftStorageKey("scarlet.conversations." + JSON.stringify(scope));
  const [saved, save] = useState<{ key: string; receipts: Receipts }>(() => ({ key, receipts: readStoredObject<Receipts>(key) }));
  const [selection, setSelection] = useState<{ id: string; row?: UnifiedRailRow; draft?: string; original?: boolean }>();
  useLayoutEffect(() => {
    setSelection(undefined);
    save({ key, receipts: readStoredObject<Receipts>(key) });
  }, [key]);
  const byId = useMemo(() => new Map(threads.map(t => [t.id, t])), [threads]);
  const threadForRow = useCallback((row: UnifiedRailRow) =>
    (row.section === "working" && row.workingRunId ? threadsByRun.get(row.workingRunId) : undefined)
      ?? byId.get(row.nests.find(n => n.interruption)?.interruption?.threadId ?? row.threadId), [byId, threadsByRun]);
  const [projectId] = scope;
  const hasOwnRow = useRef<(thread: Thread) => boolean>(() => false);
  const select = useCallback((id?: string, row?: UnifiedRailRow, resumeFollowUp = false) => {
    const thread = id && byId.get(id);
    const draft = thread && row ? draftForRow(projectId, thread, row, hasOwnRow.current(thread)) : undefined;
    // A question may have arrived while Scarlet was closed. Bring back an unfinished follow-up
    // in its own box before the question can take it, just as when it arrives while typing.
    if (thread && resumeFollowUp) useUiStore.getState().openDraft(projectId, draft ?? "conversation/" + thread.id);
    setSelection(id ? { id, row, draft } : undefined);
  }, [byId, projectId]);
  // Only count the conversation that each row actually opens. When several requests
  // share one edit, the others still need a way back in, as do requests with no edits.
  const { linked, reviewCalls } = useMemo(() => {
    const linked = new Set<string>();
    const reviewCalls = new Set<string>();
    for (const group of Object.values(sections)) for (const edit of group) {
      const thread = threadForRow(edit);
      if (!thread) continue;
      linked.add(thread.id);
      if (edit.section === "you" && edit.isCall && edit.needs) reviewCalls.add(thread.id);
    }
    // Once its last call is made a pass is on its way into the video, and its request has nothing new to decide. If it
    // can't go in, the request is back, and leads to why.
    const going = applying && threads.find(t => t.changes.some(c => c.id === applying));
    if (going) reviewCalls.add(going.id);
    return { linked, reviewCalls };
  }, [sections, threadForRow, threads, applying]);
  const allTasks = useProjectStore(s => s.current?.tasks);
  // Every streamed event replaces the project's map, and this hook redraws the whole workspace, with each row of its
  // column. Only an event that made a mix says anything here.
  const mixesMade = useProjectStore(s => createdMixKey(s.current?.taskEvents));
  const branches = useProjectStore(s => s.current?.branches);
  const activeBranch = useProjectStore(s => s.current?.project.branch ?? "main");
  const editingPaused = useProjectStore(s => Boolean(s.current?.project.editingPaused));
  const mixCtx = useMemo<CreatedMixContext>(() => ({
    events: useProjectStore.getState().current?.taskEvents ?? {},
    allTasks: allTasks ?? [],
    branches,
    activeBranch,
    editingPaused,
  }), [mixesMade, allTasks, branches, activeBranch, editingPaused]); // eslint-disable-line react-hooks/exhaustive-deps
  const rows = useMemo(() => saved.key === key ? threads.flatMap<ConversationRow>(thread => {
    const row = conversationRow(thread, saved.receipts[thread.id], reviewCalls.has(thread.id), mixCtx);
    // Left without a row, Scarlet's work on it was in no list and Working read 0. An answer still to read keeps its own.
    if (thread.active && requestTargetKey(thread.active, thread.changes) && !hasRow(thread, thread.active, Object.values(sections).flat()))
      return [...row ? [row] : [], { thread, section: "working", ...conversationSpot(thread, thread.active) }];
    if (row) return [row];
    if (linked.has(thread.id)) return [];
    return [{ thread, section: thread.status === "working" ? "working" : "done", ...conversationSpot(thread, thread.active) }];
  }).sort((a, b) => b.thread.updatedAt.localeCompare(a.thread.updatedAt)) : [], [key, threads, saved, sections, linked, reviewCalls, mixCtx]);
  hasOwnRow.current = thread => !!conversationRow(thread, saved.receipts[thread.id], reviewCalls.has(thread.id), mixCtx)
    || (linked.has(thread.id) && rows.some(row => row.thread.id === thread.id))
    || sections.working.some(row => !aboutEdit(row) && threadForRow(row)?.id === thread.id);
  const selectedThread = selection && saved.key === key ? byId.get(selection.id) : undefined;
  const focus = useMemo(() => {
    const picked = selection?.row;
    if (!selectedThread || !picked) return;
    // The edit can move to Working or acquire a new change ID while the conversation is open.
    const allRows = Object.values(sections).flat();
    const row = allRows.find(r => r.key === picked.key || r.was?.includes(picked.key));
    return {
      ...rowConversation(selectedThread, row ?? picked, questions, allRows, selection.draft),
      showOriginal: !!selection.original,
      toggleOriginal: () => setSelection(s => s && { ...s, original: !s.original }),
    };
  }, [selection, selectedThread, sections, questions]);
  const current = rows.find(row => row.thread.id === selectedThread?.id &&
    (!focus || (row.answerRun && focus.taskIds.has(row.answerRun))));
  const active = useMemo(() => {
    if (!selectedThread) return;
    return focus?.thread ?? current?.thread ?? editConversation(selectedThread);
  }, [selectedThread, current, focus]);
  const workingCount = rows.filter(row => row.section === "working").length;
  const doneCount = rows.filter(row => row.section === "done").length;
  function record(id: string, answer: string, finished: boolean) {
    save(prev => prev.key !== key ? prev : { key, receipts: { ...prev.receipts, [id]: { answer, done: finished } } });
  }
  useEffect(() => {
    if (saved.key === key) {
      try { localStorage.setItem(key, JSON.stringify(saved.receipts)); } catch { /* Keep the session usable. */ }
    }
  }, [key, saved]);
  const answer = current?.answer;
  const unread = current?.status && answer ? current.answerRun : undefined;
  const read = useCallback((id: string, receiptKey: string) => {
    save(prev => prev.key !== key || prev.receipts[id]?.answer === receiptKey
      ? prev : { key, receipts: { ...prev.receipts, [id]: { answer: receiptKey, done: false } } });
  }, [key]);
  const finish = useCallback((id: string, receiptKey: string) => {
    record(id, receiptKey, true);
  }, [key]);
  /** ⌘Z after Done: the reply waits in Needs review again, unless something newer in its conversation was filed since. */
  const reopen = useCallback((id: string, receiptKey: string) => {
    save(prev => prev.key !== key || prev.receipts[id]?.answer !== receiptKey
      ? prev : { key, receipts: { ...prev.receipts, [id]: { answer: receiptKey, done: false } } });
  }, [key]);
  const markRead = useCallback(() => {
    if (current && answer && unread) read(current.thread.id, answer);
  }, [current, answer, unread, read]);
  return {
    active, focus, threadForRow, select, rows, workingCount, doneCount, unread, markRead, read, finish, reopen,
  };
}

/** Opening a long conversation doesn't mean the latest answer is on screen. */
export function useAnswerVisibility(chat: RefObject<HTMLElement | null>, run: string | undefined, markRead: () => void) {
  useEffect(() => {
    const pane = chat.current;
    if (!pane || !run) return;
    const unit = [...pane.querySelectorAll<HTMLElement>(".unit[data-run]")].find(el => el.dataset.run === run);
    if (!unit || unit.closest("[hidden]")) return;
    const reply = unit.querySelector(".req-said .req-say:last-child") ?? unit;
    const check = () => {
      const box = pane.getBoundingClientRect(), bounds = reply.getBoundingClientRect();
      if (bounds.height ? bounds.bottom > box.top && bounds.top < box.bottom
        : pane.scrollHeight - pane.clientHeight - pane.scrollTop < 1) markRead();
    };
    check();
    pane.addEventListener("scroll", check, { passive: true });
    const observer = typeof IntersectionObserver === "undefined" ? undefined :
      new IntersectionObserver(entries => {
        if (entries.some(entry => entry.isIntersecting)) markRead();
      }, { root: pane });
    observer?.observe(reply);
    return () => {
      pane.removeEventListener("scroll", check);
      observer?.disconnect();
    };
  }, [chat, run, markRead]);
}

/** Working and the timeline both open the first thread that contains an attempt of this run. */
export function indexThreadsByRun(threads: readonly Thread[], rootOf: (task: Task) => string) {
  const byRun = new Map<string, Thread>();
  for (const thread of threads) {
    for (const task of thread.tasks) {
      const id = rootOf(task);
      if (!byRun.has(id)) byRun.set(id, thread);
    }
  }
  return byRun;
}

export interface ConversationList {
  rows: ConversationRow[];
  selected?: string;
  selectedRow?: string;
  selectedReply?: string;
  open(id: string, row?: UnifiedRailRow): void;
  openReply?(row: ConversationRow): void;
  close(): void;
  thumbnail(time: number): string | undefined;
  /** Preview thumbnail for a conversation tied to a raw file, clip, or image attachment (never a generic cut frame). */
  conversationThumbnail?(task?: Task): string | undefined;
  /** Guessed thumbnail for a Working row with no single timeline time (whole video or raw file). */
  workingThumbnail?(task?: Task, inspectedMediaId?: string): string | undefined;
  threadForRow(row: UnifiedRailRow): Thread | undefined;
  callTime?(changeId: string, cutIndex: number): number | undefined;
}

export function WorkingStep({ task, thread, callTime }: {
  task: Task; thread: Thread; callTime: ConversationList["callTime"];
}) {
  const events = useProjectStore(s => s.current?.taskEvents[task.id]);
  // Concurrent edits share a conversation, but only retries of this request share its hand-offs.
  const attempts = useMemo(() => {
    const rootOf = requestRoots(thread.tasks);
    const root = rootOf(task);
    return thread.tasks.filter(t => rootOf(t) === root);
  }, [task, thread.tasks]);
  const { words } = useWorkingProgress({ task, events: events ?? [], attempts, changes: thread.changes, callTime });
  return <>{words}</>;
}

/** Only rows that genuinely require the editor to respond or recover wear the amber attention color. */
const NEEDS_ATTENTION = new Set(["Needs your answer", "Interrupted", "Couldn’t finish"]);

export function ConversationButton({ thread, status, subtitle, answer, answerTime, work, working = false, poster, selected, open }: {
  thread: Thread; status?: string; subtitle?: string; answer?: string; answerTime?: string;
  /** In Working: what Scarlet is on, under the title, as the edit rows there say it. */
  work?: ReactNode;
  /** In Working while actively running: show the subtle swirl and shimmer over the poster. */
  working?: boolean;
  /** Optional poster element (e.g. a video frame when tied to a specific time or clip). */
  poster?: ReactNode;
  selected?: string; open(id: string, button: HTMLButtonElement): void;
}) {
  const expanded = selected === thread.id;
  return <button type="button" className="conversation-row"
    aria-expanded={expanded} aria-controls={expanded ? "conversation-panel" : undefined} onClick={event => open(thread.id, event.currentTarget)}>
    {poster ?? <span className={working ? "review-poster is-working" : "review-poster"} aria-hidden="true">
      <Icon name="chat" size={19} />
      {working && <PosterShimmer />}
    </span>}
    <span className="conversation-label">
      <span>{thread.title}</span>
      {work && <small className="review-work-line">{work}</small>}
      {/* A reply already read says so, with or without a time, so a row left in Needs review says why it's there. */}
      {!work && (subtitle || status || answer || answerTime) && <small className={!subtitle && status && NEEDS_ATTENTION.has(status) ? "is-need" : undefined}>
        {answerTime && <span className="review-poster-time">{answerTime}</span>}{answerTime && " · "}{subtitle ?? status ?? "Replied"}
      </small>}
    </span>
    <Icon name="chevron" size={12} />
  </button>;
}

const motionAllowed = () => typeof Element.prototype.animate === "function" && !window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

// Unhiding or remounting the list restarts CSS animations, even for edits that were there all along.
export function finishListEntrances(list: HTMLElement) {
  for (const animation of list.getAnimations?.({ subtree: true }) ?? []) {
    if ("animationName" in animation && (animation.animationName === "polish-rise-in" || animation.animationName === "polish-fade-in")) {
      animation.finish();
    }
  }
}

function returnToList(list: HTMLElement, origin: HTMLButtonElement | null) {
  finishListEntrances(list);
  list.animate([{ opacity: .12, transform: "translateX(-5px)" }, { opacity: 1, transform: "none" }],
    { duration: 140, easing: "cubic-bezier(.25,.7,.25,1)" });
  if (!origin || !list.contains(origin)) return;
  const orig = origin.closest(".edit-conversation, .conversation-chat")?.parentElement?.querySelector(".with-poster, .conversation-row") ?? origin;
  orig.animate([{ backgroundColor: "#363636" }, { backgroundColor: getComputedStyle(orig).backgroundColor }],
    { duration: 300, delay: 80, fill: "backwards", easing: "ease-out" });
}

// Return to the exact control that opened the conversation, even when several
// edits share the same request. Leave the scroll position alone.
export function useConversationListRef(selected?: string, rows?: readonly ConversationRow[]) {
  const list = useRef<HTMLElement>(null);
  const last = useRef<HTMLButtonElement | null>(null);
  const wasOpen = useRef(false);
  useLayoutEffect(() => {
    if (selected) {
      // Undo and timeline shortcuts can open a conversation without clicking its row.
      last.current ??= list.current?.querySelector<HTMLButtonElement>(
        '.conversation-row[aria-expanded="true"], [data-run] > button[aria-current="true"], :is(.edit-conversation, .conversation-chat) button[aria-expanded="true"]',
      ) ?? null;
    } else {
      if (wasOpen.current && list.current && !list.current.hidden) {
        // Done moves the row out of Needs review. Keep the keyboard in the list: on what waits next, else on Done.
        const origin = last.current && !last.current.isConnected
          ? list.current.querySelector<HTMLButtonElement>(".review-rail-list :is(.conversation-row, button.with-poster)")
            ?? [...list.current.querySelectorAll<HTMLButtonElement>("button.review-sec:not(:disabled)")].at(-1) ?? null
          : last.current;
        origin?.focus({ preventScroll: true });
        if (motionAllowed()) returnToList(list.current, last.current);
      }
      last.current = null;
    }
    wasOpen.current = !!selected;
  }, [selected]);

  // Only measure the request rows when their membership or order changes. The real
  // layout and scroll anchoring take effect immediately, including with motion off.
  const order = useMemo(() => rows?.filter(r => r.section === "you").map(r => r.thread.id).join("\0"), [rows]);
  const positions = useRef<Map<HTMLElement, number>>(null);
  useLayoutEffect(() => {
    if (order === undefined || !list.current || list.current.hidden || !motionAllowed()) {
      positions.current = null;
      return;
    }
    const previous = positions.current;
    const buttons = list.current.querySelectorAll<HTMLElement>(".review-rail-list > :is(.conversation-row, .conversation-item)");
    const start = buttons[0]?.offsetTop ?? 0;
    const next = new Map(Array.from(buttons, button => [button, button.offsetTop - start] as const));
    positions.current = next;
    if (!previous || next.size <= previous.size) return;
    const timing = { duration: 240, easing: "cubic-bezier(.23,.75,.28,1)" };
    for (const [button, top] of next) {
      const from = previous.get(button);
      if (from === undefined) {
        button.animate([{ opacity: 0, transform: "translateY(-2px)" }, { opacity: 1, transform: "none" }],
          { ...timing, delay: 48, fill: "backwards" });
      } else if (from !== top) {
        button.animate([{ transform: `translateY(${from - top}px)` }, { transform: "none" }], timing);
      }
    }
  }, [order, selected]);
  return { host: list, remember: (button: HTMLButtonElement) => { last.current = button; } };
}

// Keep the real turns mounted even when the panel is closed. They supply the edit
// list, pending decisions, timeline markers and the same message history as classic chat.
export function ConversationPanel({ thread, close, cancelReword, yieldEscape, children }: {
  thread?: Thread; close(): void; cancelReword?: () => void;
  /** A card on the timeline or a marked stretch is open: Esc closes that first, and the conversation on the next press. */
  yieldEscape?: boolean; children: ReactNode;
}) {
  const ownsEscape = !!thread && !yieldEscape;
  useEffect(() => {
    if (!ownsEscape) return;
    const escape = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || isComposing(e) || e.defaultPrevented || useUiStore.getState().speaking ||
        document.querySelector('dialog[open], [role="dialog"], [role="menu"], [data-escape-owner]:not(#conversation-panel), [data-shortcut-overlay], .composer-skill-pick, .composer-input [aria-expanded="true"]')) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (cancelReword) cancelReword(); else close();
    };
    window.addEventListener("keydown", escape, true);
    return () => window.removeEventListener("keydown", escape, true);
  }, [ownsEscape, close, cancelReword]);
  // Skip the heading when it only repeats the thread's opening bubble; keep it for edit-specific
  // titles (such as "0:04 · Cut"), follow-up topics, "First edit", or legacy change threads.
  const firstMessage = thread?.tasks.find(t => !t.resumeRootId && typedRequest(t) && requestText(t).trim());
  const title = thread?.title.trim() ?? "";
  const showTitle = !!title && (!firstMessage || requestText(firstMessage).trim() !== title);
  const showHeading = !!thread && showTitle;
  return <section id="conversation-panel" aria-label="Conversation" hidden={!thread}
    data-escape-owner={ownsEscape ? "" : undefined}>
    {showHeading && <header className="conversation-heading" data-tauri-drag-region="deep">
      <h2 title={thread.title}>{thread.title}</h2>
    </header>}
    {children}
  </section>;
}
