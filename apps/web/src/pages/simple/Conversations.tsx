import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { isAddRequest, isProjectEditTask, isRejectRequest, requestTargetKey, requestText, type Task, type Thread } from "@scarlet/shared";
import { useWorkingProgress } from "../../components/review/RunBundle";
import { useProjectStore } from "../../stores/project";
import { useUiStore } from "../../stores/ui";
import { Icon } from "../../components/ui/primitives";
import { clock } from "../../lib/format";
import { aboutOne, aimOf, threadRuns } from "../../lib/requestRuns";
import type { RailDisplayView, UnifiedRailRow } from "./railStore";
import "./conversations.css";

type Receipt = { answer: string; done: boolean };
type Receipts = Record<string, Receipt>;
export type ConversationRow = {
  thread: Thread;
  section: "you" | "working" | "done";
  status?: string;
  answer?: string;
  answerTime?: string;
  answerRun?: string;
};

const typedRequest = (t: Task) => t.createdBy.type === "human" && !isAddRequest(t) && !isRejectRequest(t);

// A question about an edit shares the original request's thread. Keep the topic
// through follow-ups without changing the original request or its ID.
export function editConversation(thread: Thread, request?: Task): Thread {
  const topic = thread.question ?? request ?? thread.tasks.findLast(t => t.state !== "cancelled" && typedRequest(t) &&
    (t.context.editIndex !== undefined || t.context.cutIndex !== undefined));
  const title = topic && typedRequest(topic) ? requestText(topic).trim() : undefined;
  return title && title !== thread.title ? { ...thread, title } : thread;
}

// A completed request with no edits is an answer. Use the actual result, so a question
// that prompted edits and an edit request that prompted an explanation both land correctly.
// Working already has one row per live request, including queued work.
export function conversationRow(thread: Thread, receipt?: Receipt): ConversationRow | undefined {
  if (thread.question) return { thread: editConversation(thread), section: "you", status: "Needs your answer" };
  if (thread.active && !requestTargetKey(thread.active, thread.changes)) return;
  if (thread.needs === "interrupted" || thread.needs === "task_failed") {
    return { thread, section: "you", status: thread.needs === "interrupted" ? "Interrupted" : "Couldn’t finish" };
  }
  if (thread.needs === "decision" || thread.needs === "failed") {
    return { thread, section: "you", status: "Review request" };
  }
  // Work on another cut can run in parallel and finish first or last. It
  // supersedes requests for that cut only. A plain follow-up continues the chat.
  const targets = new Set<string>();
  const runs = threadRuns(thread);
  for (let i = runs.length - 1; i >= 0; i--) {
    const run = runs[i]!;
    const task = run.task;
    if (task.state === "cancelled") continue;
    const request = aimOf(run);
    const target = requestTargetKey(request, thread.changes);
    if (target && targets.has(target)) continue;
    if (target) targets.add(target);
    if (!typedRequest(request) || !isProjectEditTask(task) || task.retryTaskId || task.state !== "done" ||
        !(task.reply?.trim() || task.summary?.trim()) ||
        run.attempts.some(t => t.changeIds.length || thread.changes.some(c => c.taskId === t.id))) {
      if (!target) break;
      continue;
    }
    const answer = JSON.stringify([task.id, task.finishedAt]);
    const seen = receipt?.answer === answer;
    const answerTime = aboutOne(run) && request.context.time !== undefined ? clock(request.context.time) : undefined;
    return { thread: editConversation(thread, target ? request : undefined), answer, answerRun: run.root,
      answerTime, section: seen && receipt.done ? "done" : "you", status: seen ? undefined : "New answer" };
  }
}

function loadReceipts(key: string): Receipts {
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? "{}");
    return saved && typeof saved === "object" && !Array.isArray(saved) ? saved : {};
  } catch { return {}; }
}

export function useConversations(enabled: boolean, scope: string, threads: readonly Thread[],
  sections: RailDisplayView["sections"], threadsByRun?: ReadonlyMap<string, Thread>) {
  const key = "scarlet.conversations." + scope;
  const [saved, save] = useState<{ key: string; receipts: Receipts }>(() => ({ key, receipts: enabled ? loadReceipts(key) : {} }));
  const [selected, select] = useState<string>();
  useLayoutEffect(() => {
    select(undefined);
    if (enabled) save({ key, receipts: loadReceipts(key) });
  }, [enabled, key]);
  const byId = useMemo(() => new Map(enabled ? threads.map(t => [t.id, t]) : []), [enabled, threads]);
  const threadForRow = useCallback((row: UnifiedRailRow) =>
    (row.section === "working" && row.workingRunId ? threadsByRun?.get(row.workingRunId) : undefined)
      ?? byId.get(row.threadId), [byId, threadsByRun]);
  // Only count the conversation that each row actually opens. When several requests
  // share one edit, the others still need a way back in, as do requests with no edits.
  const linked = useMemo(() => {
    const ids = new Set<string>();
    if (enabled) for (const group of Object.values(sections)) for (const edit of group) {
      const thread = threadForRow(edit);
      if (thread) ids.add(thread.id);
    }
    return ids;
  }, [enabled, sections, threadForRow]);
  const rows = useMemo(() => enabled && saved.key === key ? threads.flatMap<ConversationRow>(thread => {
    const row = conversationRow(thread, saved.receipts[thread.id]);
    if (row) return [row];
    if (linked.has(thread.id)) return [];
    return [{ thread, section: thread.status === "working" ? "working" : "done" }];
  }).sort((a, b) => b.thread.updatedAt.localeCompare(a.thread.updatedAt)) : [], [enabled, key, threads, saved, linked]);
  const selectedThread = selected && saved.key === key ? byId.get(selected) : undefined;
  const current = rows.find(row => row.thread.id === selectedThread?.id);
  const active = useMemo(() => {
    if (!selectedThread) return;
    return current?.thread ?? editConversation(selectedThread);
  }, [selectedThread, current]);
  const workingCount = rows.filter(row => row.section === "working").length;
  const doneCount = rows.filter(row => row.section === "done").length;
  function record(id: string, answer: string, finished: boolean) {
    save(prev => prev.key !== key ? prev : { key, receipts: { ...prev.receipts, [id]: { answer, done: finished } } });
  }
  useEffect(() => {
    if (enabled && saved.key === key) {
      try { localStorage.setItem(key, JSON.stringify(saved.receipts)); } catch { /* Keep the session usable. */ }
    }
  }, [enabled, key, saved]);
  const answer = current?.answer;
  const unread = current?.status && answer ? current.answerRun : undefined;
  const markRead = useCallback(() => {
    if (current && answer && unread) record(current.thread.id, answer, false);
  }, [current, answer, unread, key]);
  return {
    active, threadForRow, select, rows, workingCount, doneCount, unread, markRead,
    finish: answer && current?.section === "you" ? () => record(current.thread.id, answer, true) : undefined,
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
  open(id: string): void;
  close(): void;
  thumbnail(time: number): string | undefined;
  threadForRow(row: UnifiedRailRow): Thread | undefined;
  callTime?(changeId: string, cutIndex: number): number | undefined;
}

export function WorkingStep({ task, thread, callTime }: {
  task: Task; thread: Thread; callTime: ConversationList["callTime"];
}) {
  const events = useProjectStore(s => s.current?.taskEvents[task.id]);
  const { words } = useWorkingProgress({ task, events: events ?? [], attempts: thread.tasks, changes: thread.changes, callTime });
  return <>{words}</>;
}

export function ConversationButton({ thread, status, answerTime, selected, open }: {
  thread: Thread; status?: string; answerTime?: string; selected?: string; open(id: string, button: HTMLButtonElement): void;
}) {
  const expanded = selected === thread.id;
  return <button type="button" className="conversation-row" title={thread.title}
    aria-expanded={expanded} aria-controls={expanded ? "conversation-panel" : undefined} onClick={event => open(thread.id, event.currentTarget)}>
    <span className="review-poster"><Icon name="chat" size={19} /></span>
    <span className="conversation-label">
      <span>{thread.title}</span>
      {(status || answerTime) && <small className={status ? "is-need" : undefined}>
        {answerTime && `${answerTime} · `}{status ?? "Answered"}
      </small>}
    </span>
    <Icon name="chevron" size={12} />
  </button>;
}

// Return to the exact control that opened the conversation, even when several
// edits share the same request. Leave the scroll position alone.
export function useConversationListRef(selected?: string) {
  const list = useRef<HTMLElement>(null);
  const last = useRef<HTMLButtonElement | null>(null);
  useLayoutEffect(() => {
    if (selected) {
      // Undo and timeline shortcuts can open a conversation without clicking its row.
      last.current ??= list.current?.querySelector<HTMLButtonElement>(
        '.conversation-row[aria-expanded="true"], [data-run] > button[aria-current="true"], .edit-conversation button[aria-expanded="true"]',
      ) ?? null;
    } else {
      if (!list.current?.hidden) last.current?.focus({ preventScroll: true });
      last.current = null;
    }
  }, [selected]);
  return { host: list, remember: (button: HTMLButtonElement) => { last.current = button; } };
}

// Keep the real turns mounted even when the panel is closed. They supply the edit
// list, pending decisions, timeline markers and the same message history as classic chat.
export function ConversationPanel({ thread, close, finish, cancelReword, children }: {
  thread?: Thread; close(): void; finish?: () => void; cancelReword?: () => void; children: ReactNode;
}) {
  useEffect(() => {
    if (!thread) return;
    const escape = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.isComposing || e.defaultPrevented || useUiStore.getState().speaking ||
        document.querySelector('dialog[open], [role="dialog"], [role="menu"], [data-escape-owner]:not(#conversation-panel), [data-shortcut-overlay], .composer-skill-pick, .composer-input [aria-expanded="true"]')) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (cancelReword) cancelReword(); else close();
    };
    window.addEventListener("keydown", escape, true);
    return () => window.removeEventListener("keydown", escape, true);
  }, [thread, close, cancelReword]);
  return <section id="conversation-panel" aria-label="Conversation" hidden={!thread}
    data-escape-owner={thread ? "" : undefined}>
    {thread && <header className="conversation-heading" data-tauri-drag-region="deep">
      <button type="button" className="conversation-back" title="Back to Edits (Esc)" aria-label="Back to Edits" onClick={close}>
        <Icon name="chevron" size={13} />Edits
      </button>
      <h2 title={thread.title}>{thread.title}</h2>
      {finish && <button type="button" title="Move this conversation to Done" onClick={() => { finish(); close(); }}>
        <Icon name="check" size={14} />Done
      </button>}
    </header>}
    {children}
  </section>;
}
