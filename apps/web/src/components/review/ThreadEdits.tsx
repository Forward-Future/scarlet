import { useEffect, useState } from "react";
import { historyLineage } from "@scarlet/timeline";
import { threadRevision, isThreadDone, ADD_MESSAGE, REJECT_MESSAGE, ScarletApiError, type EditRef, type Task, type Thread, type ThreadEdit, type VersionSummary } from "@scarlet/shared";
import { recordEditReview, requestPosition } from "../../lib/editReviews";
import { api, errorMessage } from "../../lib/client";
import { pressAdd, useReviewed, useRevising, type ListedEdit } from "./threadEditState";
import { clock as clockLabel } from "../../lib/format";
import { keepEdits } from "../../lib/keptEdits";
import { beginPendingUndo } from "../../lib/undo";
import { useProjectStore } from "../../stores/project";
import { Dropdown, MenuItem } from "../shell/WorkspaceNavigation";
import { Icon } from "../ui/primitives";
import { blurOnPointerClick, useHotkeys } from "../../lib/hotkeys";
import { ariaKeyShortcut, matchesShortcut, shortKeyLabel, useShortcutsStore } from "../../stores/shortcuts";
import { useAgentAvailability } from "../agent/AgentChip";
import { inFullScreen } from "../../pages/simple/types";
import type { AgentContext } from "../../stores/ui";

/** What Scarlet is asked to do when the editor rejects an edit the engine can't put back itself. One × is one edit. */
export function rejectInstruction(target: Partial<Pick<AgentContext, "label" | "time">>) {
  const which = [target.time !== undefined && `the edit at ${clockLabel(target.time)}`, target.label && `“${target.label}”`].filter(Boolean).join(", ");
  return `The editor rejected ${which || "this edit"}. Put back exactly what it changed and leave every other edit as it is.`;
}

/** An edit as the engine needs it to put back what it changed: where it is in the video now and, for a cut, what it took out. */
export type RejectedEdit = Parameters<ReturnType<typeof useProjectStore.getState>["rejectEdits"]>[2][number];

function toRejectedEdit(e: ThreadEdit): RejectedEdit {
  return {
    changeId: e.changeId,
    spot: e.spot,
    label: e.label,
    range: e.range,
    ...(e.previous.length > 0 && { revised: true }),
    ...(e.marker && { marker: true }),
    ...(e.beforeCut && e.at !== undefined && { at: e.at, before: { version: e.beforeCut.version, removed: e.beforeCut.removed } }),
  };
}

/** Serialize direct engine rejections per project so rapid Reject presses wait for the previous head update instead of hitting 409 cut_changed and falling back to AI tasks. */
const projectRejectTail = new Map<string, Promise<void>>();
function serializeProjectReject<T>(projectId: string, run: () => Promise<T>): Promise<T> {
  const prev = projectRejectTail.get(projectId) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(run);
  const tail = next.then(() => undefined, () => undefined);
  projectRejectTail.set(projectId, tail);
  void tail.finally(() => { if (projectRejectTail.get(projectId) === tail) projectRejectTail.delete(projectId); });
  return next;
}

/**
 * Reject an applied edit: a Reject (X) pill after Keep on its card, named "Reject edit" on hover, as a call's Reject skips it.
 * Wherever the engine knows exactly what the edit changed it goes back there, at once and with no model: a cut's
 * footage, a look an edit gave its clips, a whole request's only edit (`edits`, located on the version `editsOn`). An
 * edit the engine can't put back itself, or one a later edit changed, is a request to Scarlet to put back just that
 * edit, with the same agent and the same target as typing it would. On a moment's card it is the edit the card is
 * named for, never the whole moment. The editor pressed Reject and wrote nothing, so that request reads "Reject edit" under its edit's
 * tag, in the chat and in the queue; what Scarlet is asked to do is the instruction, which is for the agent.
 */
export function RejectEdit({ projectId, thread, target, edits, editsOn, onEngine, onSent }: { projectId: string; thread: Thread; target: AgentContext;
  edits?: RejectedEdit[]; editsOn?: string;
  /** The engine is asked to put the edit back (`true`), or didn't after all (`false`): the video may change under the card meanwhile. */
  onEngine?(asked: boolean): void;
  onSent(sent: { task?: Task; version?: string }): void }) {
  const { effective, unavailableReason } = useAgentAvailability("project");
  const createTask = useProjectStore(s => s.createTask);
  const rejectEdits = useProjectStore(s => s.rejectEdits);
  const head = useProjectStore(s => s.current?.project.head ?? undefined);
  const branch = useProjectStore(s => s.current?.project.branch ?? "main");
  const branchId = useProjectStore(s => s.current?.project.branchId);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function reject() {
    // One request per press: pressed again while the first is on its way, it sends nothing more.
    if (busy) return;
    setBusy(true);
    setError("");
    // ⌘Z pressed before the rejection is in waits for it and takes this one back, not the step before it.
    const settled = beginPendingUndo(projectId, { word: "Reject" });
    const currentHead = () => {
      const current = useProjectStore.getState().current;
      if (current?.id !== projectId || (current.project.branch ?? "main") !== branch || current.project.branchId !== branchId) throw new Error("The open mix has changed.");
      return current.project.head ?? head;
    };
    try {
      if (edits?.length && editsOn) {
        const engineOutcome = await serializeProjectReject(projectId, async (): Promise<{ version: string; alreadyDone?: boolean } | null> => {
          onEngine?.(true);
          let expected = editsOn;
          let payload = edits;
          try {
            for (let attempt = 0; attempt < 3; attempt++) {
              const liveHead = currentHead();
              const needRefresh = attempt > 0 || (liveHead !== undefined && expected !== liveHead);
              if (needRefresh) {
                try {
                  const fresh = await api.threadEdits(projectId, thread.id);
                  if (!fresh.version) { onEngine?.(false); return null; }
                  const matched = edits.map(item => fresh.edits.find(e => e.changeId === item.changeId && e.spot === item.spot));
                  if (matched.every(e => e?.rejected)) return { version: fresh.version, alreadyDone: true };
                  if (matched.some(e => !e || e.rejected)) { onEngine?.(false); return null; }
                  expected = fresh.version;
                  payload = matched.map(e => toRejectedEdit(e!));
                } catch {
                  onEngine?.(false);
                  return null;
                }
              }
              try {
                currentHead();
                const version = await rejectEdits(thread.id, expected, payload);
                return { version };
              } catch (e) {
                if (e instanceof ScarletApiError && e.status === 409) {
                  if (e.code === "cut_changed" && attempt < 2) continue;
                  onEngine?.(false);
                  return null;
                }
                throw e;
              }
            }
            onEngine?.(false);
            return null;
          } catch (e) {
            onEngine?.(false);
            throw e;
          }
        });
        if (engineOutcome) {
          if (!engineOutcome.alreadyDone) recordEditReview(projectId, target, "undo");
          settled.recording(() => onSent({ version: engineOutcome.version }));
          return;
        }
      }
      if (!effective) { setError(unavailableReason); return; }
      const latestHead = currentHead();
      const task = await createTask(projectId, { kind: "edit", ...effective, instruction: rejectInstruction(target),
        context: { branch, branchId, version: latestHead, ...requestPosition(target), threadId: thread.id, message: REJECT_MESSAGE } });
      recordEditReview(projectId, target, "undo");
      settled.recording(() => onSent({ task }));
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      settled();
      setBusy(false);
    }
  }
  const rejectBinding = useShortcutsStore(s => s.bindings.reject);
  const rejectLabel = shortKeyLabel(rejectBinding);
  // Reject shortcut (X by default), as on a call: the same key on every card.
  useHotkeys(event => {
    if (busy || event.repeat || !matchesShortcut(event, "reject") || inFullScreen()) return;
    event.preventDefault();
    void reject();
  });
  const baseTitle = "Reject edit";
  return <>
    {error && <span className="simple-error" role="alert">{error}</span>}
    <button type="button" className="btn-ghost edit-card-reject" data-key={rejectLabel || undefined} data-log-control="reject-edit" aria-label={baseTitle} aria-busy={busy || undefined}
      aria-keyshortcuts={ariaKeyShortcut(rejectBinding)} title={busy ? "Rejecting…" : rejectLabel ? `${baseTitle} (${rejectLabel})` : baseTitle} disabled={busy} onClick={e => { blurOnPointerClick(e); void reject(); }}>Reject</button>
  </>;
}

/** What Scarlet is asked to do when the editor presses Add on a to-do: `ask` is what the to-do says to add. */
export function addInstruction(ask?: string) {
  return `The editor asked you to add what this to-do asks for${ask?.trim() ? `: “${ask.trim()}”` : ""}. Make or find it, put it in the video at this spot, and mark the to-do resolved.`;
}

/** Why an Add didn't go, by its to-do: the card went on at the press, so the reason waits on the to-do's card. */
const addFailures = new Map<string, string>();

/**
 * Add on a to-do's card: Scarlet is asked to make or find what the to-do says to add and put it in the video there,
 * with the same agent and the same target as typing it would. The editor pressed Add and wrote nothing, so the
 * request reads "Add it" under its to-do's tag, in the chat and in the queue; what Scarlet is told is the instruction.
 * `onPress` comes with the press, so the card can go on at once and a quick run of A presses adds every to-do: the
 * to-do counts as queued from then. `onSent` follows once the request is in; `onFailed` if it couldn't be sent.
 */
export function AddTodo({ projectId, thread, target, ask, onPress, onSent, onFailed }: { projectId: string; thread: Thread; target: AgentContext;
  ask?: string; onPress?(): void; onSent(task: Task): void; onFailed?(): void }) {
  const { effective, unavailableReason } = useAgentAvailability("project");
  const createTask = useProjectStore(s => s.createTask);
  const head = useProjectStore(s => s.current?.project.head ?? undefined);
  const branch = useProjectStore(s => s.current?.project.branch ?? "main");
  const branchId = useProjectStore(s => s.current?.project.branchId);
  const failureKey = `${thread.id} ${target.changeId} ${target.editIndex}`;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(() => addFailures.get(failureKey) ?? "");
  async function add() {
    // One request per press: pressed again while the first is on its way, it sends nothing more.
    if (busy) return;
    if (!effective) { setError(unavailableReason); return; }
    setBusy(true);
    setError("");
    addFailures.delete(failureKey);
    // ⌘Z pressed before the request is in waits for it and takes this Add back, not the step before it.
    const settled = beginPendingUndo(projectId, { word: "Add" });
    const sending = createTask(projectId, { kind: "edit", ...effective, instruction: addInstruction(ask),
      context: { branch, branchId, version: head, ...requestPosition(target), threadId: thread.id, message: ADD_MESSAGE } });
    const done = target.changeId && target.editIndex !== undefined ? pressAdd(thread.id, target.changeId, target.editIndex) : undefined;
    onPress?.();
    try {
      const task = await sending;
      recordEditReview(projectId, target, "revise");
      settled.recording(() => onSent(task));
    } catch (e) {
      const message = errorMessage(e);
      addFailures.set(failureKey, message);
      setError(message);
      onFailed?.();
    } finally {
      done?.();
      settled();
      setBusy(false);
    }
  }
  const applyBinding = useShortcutsStore(s => s.bindings.applySuggestion);
  const applyLabel = shortKeyLabel(applyBinding);
  useHotkeys(event => {
    if (busy || event.repeat || !matchesShortcut(event, "applySuggestion") || inFullScreen()) return;
    event.preventDefault();
    void add();
  });
  return <>
    {error && <span className="simple-error" role="alert">{error}</span>}
    <button type="button" className="btn-primary" data-key={applyLabel || undefined} data-log-control="add-todo"
      aria-keyshortcuts={ariaKeyShortcut(applyBinding)} aria-busy={busy || undefined}
      title={applyLabel ? `Have Scarlet add it (${applyLabel})` : "Have Scarlet add it"} disabled={busy} onClick={e => { blurOnPointerClick(e); void add(); }}>Add</button>
  </>;
}

/**
 * Which version an edit or a call is on once it has been revised: "v2". One mark, the same after a row's words in
 * either kind of list and before the note on a call's card. `title` is what hovering it says.
 */
export function EditVersion({ n, title, hover }: { n: number; title?: string;
  /** A hover for a mark inside a row's button, which takes no focus of its own. */
  hover?: string }) {
  return <small className="edit-version" title={title ?? hover} tabIndex={title ? 0 : undefined}>v{n}</small>;
}

/** The × a rejected edit's row leads with, where a kept one has its tick. */
export function RejectedMark() {
  return <span className="simple-pass-tick is-rejected" role="img" aria-label="Rejected"><Icon name="x" size={10} /></span>;
}

const histories = new WeakMap<VersionSummary[], { head: string | null; result: ReturnType<typeof historyLineage> }>();

/** Every thread in the conversation shares the same immutable version history. */
function sharedLineage(versions: VersionSummary[], head: string | null) {
  const cached = histories.get(versions);
  if (cached?.head === head) return cached.result;
  const result = historyLineage(versions, head);
  histories.set(versions, { head, result });
  return result;
}

/**
 * The thread's one action: review the edits Scarlet flagged that haven't been kept. Unflagged edits are done, so
 * there's nothing to press once the flagged ones are reviewed. Undo and filing the thread live in its menu.
 */
export function ThreadAction({ projectId, thread, edits, onPlay, menuOnly, menu = true }: { projectId: string; thread: Thread; edits: ListedEdit[]; onPlay(ref: EditRef): void;
  /** Just the menu and what it reports, for a card whose row already counts what needs the editor. */
  menuOnly?: boolean;
  /** Without the menu, only what it reports is left: Filed, Undone. */
  menu?: boolean }) {
  const reviewed = useReviewed(projectId, thread);
  const revising = useRevising(thread);
  const completed = useProjectStore(s => s.current?.project.completedThreads);
  const setThreadDone = useProjectStore(s => s.setThreadDone);
  const historyEdit = useProjectStore(s => s.historyEdit);
  const head = useProjectStore(s => s.current?.project.head ?? null);
  const versions = useProjectStore(s => s.current?.versions);
  const historyRevision = useProjectStore(s => s.current?.historyRevision);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [undoing, setUndoing] = useState(false);
  const applied = thread.changes.filter(c => c.state === "approved").map(c => c.appliedVersion ?? c.toVersion);
  // The store drops a list that was on its way when the head moved, as it does after an undo, and leaves the list
  // unset as it was. The history's revision is what changes then, so the list is asked for again.
  useEffect(() => {
    if (applied.length && !versions) void useProjectStore.getState().loadVersions().catch(() => {});
  }, [applied.length, versions, historyRevision]);
  const lineage = versions && sharedLineage(versions, head);
  // Every applied change in the thread that the working cut still contains, newest first.
  const undoable = lineage ? applied.filter(v => lineage.lineage.has(v) && !lineage.undone.has(v)).reverse() : [];
  const undone = !!lineage && applied.length > 0 && applied.every(v => lineage.undone.has(v));
  if ((!edits.length && !undoable.length && !undone) || thread.status === "working" || thread.active || thread.question) return null;
  if (isThreadDone(thread, completed)) return <div className="simple-action is-done">{menuOnly ? "Filed" : "Filed."}</div>;
  if (!menu && !undoing && !undone && !error) return null;
  const left = edits.filter(e => e.check && !reviewed(e) && !revising(e));
  async function run(task: () => Promise<void>) {
    setBusy(true);
    setError("");
    try { await task(); } catch (e) { setError(errorMessage(e)); } finally { setBusy(false); }
  }
  const done = () => run(() => setThreadDone(thread.id, true, threadRevision(thread)));
  const undoAll = () => run(async () => {
    setUndoing(true);
    try { for (const version of undoable) await historyEdit(version, "revert"); } finally { setUndoing(false); }
  });
  return <div className={menuOnly ? "simple-action is-menu" : "simple-action"}>
    {!menuOnly && left.length > 0 && <button type="button" className="simple-action-main" disabled={busy} onClick={() => onPlay(left[0]!)}>
      <Icon name="play" size={11} />{`Review ${left.length} flagged`}</button>}
    {menu && <Dropdown label="More for this thread" above width={210}
      button={<span className="simple-action-more" title="More"><Icon name="more" size={14} /></span>}>
      {close => <>
        {undoable.length > 0 && <MenuItem disabled={busy} onClick={() => { close(); void undoAll(); }}>Undo these edits</MenuItem>}
        <MenuItem onClick={() => { close(); if (left.length) keepEdits(projectId, thread.id, left); void done(); }}>File this thread</MenuItem>
      </>}
    </Dropdown>}
    {undoing && <span className="simple-link-quiet" role="status">Working…</span>}
    {undone && <span className="simple-link-quiet">Undone</span>}
    {error && <span className="simple-error" role="alert">{error}</span>}
  </div>;
}
