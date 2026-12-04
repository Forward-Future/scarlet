import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { isAddRequest, isProjectEditTask, isRejectRequest, type Thread } from "@scarlet/shared";
import { useUiStore } from "../../stores/ui";
import { Icon } from "../../components/ui/primitives";
import { aimOf, threadRuns } from "../../lib/requestRuns";
import "./conversations.css";

type Receipt = { answer: string; done: boolean };
type Receipts = Record<string, Receipt>;
export type ConversationRow = {
  thread: Thread;
  section: "you" | "done";
  status?: string;
  answer?: string;
};

// A completed request with no edits is an answer. Use the actual result, so a question
// that prompted edits and an edit request that prompted an explanation both land correctly.
// Working already has one row per live request, including queued work.
export function conversationRow(thread: Thread, receipt?: Receipt): ConversationRow | undefined {
  if (thread.question) return { thread, section: "you", status: "Needs your answer" };
  if (thread.active) return;
  if (thread.needs === "interrupted" || thread.needs === "task_failed") {
    return { thread, section: "you", status: thread.needs === "interrupted" ? "Interrupted" : "Couldn’t finish" };
  }
  if (thread.needs === "decision" || thread.needs === "failed") {
    return { thread, section: "you", status: "Review request" };
  }
  const run = threadRuns(thread).findLast(r => r.task.state !== "cancelled");
  if (!run) return;
  const request = aimOf(run);
  if (request.createdBy.type !== "human" || isAddRequest(request) || isRejectRequest(request)) return;
  const task = run.task;
  if (!isProjectEditTask(task) || task.retryTaskId || task.state !== "done" || !(task.reply?.trim() || task.summary?.trim())) return;
  if (run.attempts.some(t => t.changeIds.length || thread.changes.some(c => c.taskId === t.id))) return;
  const answer = JSON.stringify([task.id, task.finishedAt]);
  const seen = receipt?.answer === answer;
  return { thread, answer, section: seen && receipt.done ? "done" : "you", status: seen ? undefined : "New answer" };
}

function loadReceipts(key: string): Receipts {
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? "{}");
    return saved && typeof saved === "object" && !Array.isArray(saved) ? saved : {};
  } catch { return {}; }
}

export function useConversations(enabled: boolean, scope: string, threads: readonly Thread[]) {
  const key = "scarlet.conversations." + scope;
  const [saved, save] = useState<{ key: string; receipts: Receipts }>(() => ({ key, receipts: enabled ? loadReceipts(key) : {} }));
  const [selected, select] = useState<string>();
  const [history, showHistory] = useState(false);
  useLayoutEffect(() => {
    select(undefined);
    showHistory(false);
    if (enabled) save({ key, receipts: loadReceipts(key) });
  }, [enabled, key]);
  const active = enabled && saved.key === key ? threads.find(t => t.id === selected) : undefined;
  const rows = useMemo(() => enabled ? threads.flatMap(thread => {
    const row = conversationRow(thread, saved.receipts[thread.id]);
    return row ? [row] : [];
  }).sort((a, b) => b.thread.updatedAt.localeCompare(a.thread.updatedAt)) : [], [enabled, threads, saved]);
  const current = rows.find(row => row.thread.id === active?.id);
  const doneCount = rows.filter(row => row.section === "done").length;
  function record(id: string, answer: string, finished: boolean) {
    save(prev => prev.key !== key ? prev : { key, receipts: { ...prev.receipts, [id]: { answer, done: finished } } });
  }
  useEffect(() => {
    if (enabled && saved.key === key) {
      try { localStorage.setItem(key, JSON.stringify(saved.receipts)); } catch { /* Keep the session usable. */ }
    }
  }, [enabled, key, saved]);
  useEffect(() => {
    if (current?.answer && current.status && saved.key === key) record(current.thread.id, current.answer, false);
  }, [current, key, saved.key]);
  const answer = current?.answer;
  return {
    active, history, showHistory, select, rows, doneCount,
    finish: answer && current?.section === "you" ? () => record(current.thread.id, answer, true) : undefined,
  };
}

export interface ConversationList {
  rows: ConversationRow[];
  selected?: string;
  open(id: string): void;
  close(): void;
  history(): void;
  thumbnail(time: number): string | undefined;
  threadForRun(run: string): Thread | undefined;
}

export function ConversationButton({ thread, status, selected, open }: {
  thread: Thread; status?: string; selected?: string; open(id: string): void;
}) {
  const expanded = selected === thread.id;
  return <button type="button" className="conversation-row" title={thread.title}
    aria-expanded={expanded} aria-controls={expanded ? "conversation-panel" : undefined} onClick={() => open(thread.id)}>
    <span className="review-poster"><Icon name="chat" size={19} /></span>
    <span className="conversation-label"><span>{thread.title}</span>{status && <small>{status}</small>}</span>
    <Icon name="chevron" size={12} />
  </button>;
}

function Back({ to, onClick }: { to: "Edits" | "History"; onClick(): void }) {
  return <button type="button" className="conversation-back" title={`Back to ${to} (Esc)`} aria-label={`Back to ${to}`} onClick={onClick}>
    <Icon name="chevron" size={13} />{to}
  </button>;
}

export function ConversationHistory({ threads, selected, open, back }: {
  threads: readonly Thread[]; selected?: string; open(id: string): void; back(): void;
}) {
  // Keep the list mounted so Back returns to the same place in a long history.
  const list = useRef<HTMLElement>(null);
  const last = useRef<HTMLButtonElement | null>(null);
  useLayoutEffect(() => {
    if (selected) last.current = list.current?.querySelector('button[aria-expanded="true"]') ?? null;
    else last.current?.focus({ preventScroll: true });
  }, [selected]);
  return <section ref={list} className="conversation-history" aria-label="History" hidden={!!selected}>
    <header className="conversation-heading"><Back to="Edits" onClick={back} /><h2>History</h2>
    </header>
    <div>{[...threads].reverse().map(thread =>
      <ConversationButton key={thread.id} thread={thread} selected={selected} open={open} />)}
      {!threads.length && <p>No conversations yet.</p>}
    </div>
  </section>;
}

// Keep the real turns mounted even when the panel is closed. They supply the edit
// list, pending decisions, timeline markers and the same message history as classic chat.
export function ConversationPanel({ thread, history, transcriptOpen, close, finish, children }: {
  thread?: Thread; history: boolean; transcriptOpen: boolean; close(): void; finish?: () => void; children: ReactNode;
}) {
  const panel = useRef<HTMLElement>(null);
  // History stays in the left column. A conversation opened directly from the
  // edits list can sit beside it when there is still room for the player.
  useLayoutEffect(() => {
    const el = panel.current;
    const list = document.getElementById("simple-chat");
    if (!thread || !el || !list) return;
    const workspace = el.parentElement!;
    const transcript = workspace.querySelector<HTMLElement>(".simple-transcript-rail");
    const measure = () => {
      const width = Math.max(298, Math.min(416, workspace.clientWidth * .24));
      const room = workspace.clientWidth - list.offsetWidth - (transcript?.offsetWidth ?? 0);
      el.toggleAttribute("data-over-list", history || room < width + 380);
      el.style.setProperty("--conversation-width", list.offsetWidth + "px");
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(workspace);
    observer.observe(list);
    if (transcript) observer.observe(transcript);
    return () => observer.disconnect();
  }, [thread?.id, history, transcriptOpen]);
  useEffect(() => {
    if (!thread && !history) return;
    const escape = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.isComposing || e.defaultPrevented || useUiStore.getState().speaking ||
        document.querySelector('dialog[open], [role="dialog"], [role="menu"], [data-escape-owner]:not(#conversation-panel), [data-shortcut-overlay], .composer-skill-pick, .composer-input [aria-expanded="true"]')) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      close();
    };
    window.addEventListener("keydown", escape, true);
    return () => window.removeEventListener("keydown", escape, true);
  }, [thread, history, close]);
  return <aside ref={panel} id="conversation-panel" aria-label="Conversation" hidden={!thread}
    data-history={history ? "" : undefined} data-escape-owner={thread || history ? "" : undefined}>
    {thread && <header className="conversation-heading" data-tauri-drag-region="deep">
      {history && <Back to="History" onClick={close} />}
      <h2 title={thread.title}>{thread.title}</h2>
      {finish && <button type="button" title="Move this conversation to Done" onClick={() => { finish(); close(); }}>
        <Icon name="check" size={14} />Done
      </button>}
      {!history && <button type="button" title="Close conversation (Esc)" aria-label="Close conversation" onClick={close}><Icon name="x" size={15} /></button>}
    </header>}
    {children}
  </aside>;
}
