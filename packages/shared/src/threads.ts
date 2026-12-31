/**
 * Threads: one request and everything that followed it — the agent's
 * progress, its questions, every attempt at the change, your feedback, and
 * follow-ups. The Review screen is a list of threads, like a list of agent
 * threads in a coding tool.
 *
 * Newer data carries explicit thread ids. Older data is grouped by its links:
 * a task with the changes it produced, a revision task with the change it
 * revises, a feedback note with the attempts before and after it.
 */
import { taskRecoveryAction, type Task } from "./tasks.js";
import { cutSummary, isPublishedCall, newId, type Author, type Change, type Note, type Timeline, type TimeRange } from "@scarlet/timeline";
import { editsVideo, openDialogueReview, PENDING_STATES, sameRun } from "./taskQueue.js";
import { waitingCalls } from "./passCalls.js";
import { brollSectionForEdit, continuousBrollSections, stretchesContiguous } from "./brollSections.js";
import { finishReview, isRejectRequest, matchesEdit, threadEditList, type EditRef, type ProjectFiles } from "./threadEdits.js";
import { threadTimelineSteps, type ReviewVersionLink } from "./threadTimeline.js";

export type ThreadStatus = "needs_you" | "working" | "done" | "closed";

export interface Thread {
  id: string;
  title: string;
  status: ThreadStatus;
  /** Why it needs you, when it does. */
  needs?: "question" | "decision" | "failed" | "interrupted" | "task_failed";
  tasks: Task[];
  /** Attempts, oldest first. */
  changes: Change[];
  /**
   * Other requests' applied changes with an edit this request flagged for the editor (`Change.flags`). The request
   * lists that edit with its own, as one that needs the editor.
   */
  flagged?: Change[];
  latest?: Change;
  question?: Task;
  active?: Task;
  author?: Author;
  createdAt: string;
  updatedAt: string;
}

interface Source {
  changes: Change[];
  tasks: Task[];
  notes: Note[];
}

const RUNNING_OR_QUEUED = new Set<Task["state"]>(["queued", "claimed", "running"]);
const WORKING_CHANGE = new Set<Change["state"]>(["proposed", "rendering", "revising"]);
const ts = (x?: string) => Date.parse(x ?? "") || 0;

/**
 * Order waiting questions earliest-asked first (FIFO): `questionAt` when recorded by the server,
 * optional event timestamp fallback, then `startedAt` / `createdAt`, breaking ties by insertion order.
 */
export function compareWaitingQuestions(
  a: Task,
  b: Task,
  eventAt?: (task: Task) => string | undefined,
): number {
  const timeOf = (t: Task) => {
    const at = t.questionAt ?? eventAt?.(t) ?? t.startedAt ?? t.createdAt;
    const ms = at ? Date.parse(at) : Number.NaN;
    return Number.isFinite(ms) ? ms : Number.MAX_SAFE_INTEGER;
  };
  const diff = timeOf(a) - timeOf(b);
  if (diff !== 0) return diff;
  const seqDiff = (a.queueSequence ?? Number.MAX_SAFE_INTEGER) - (b.queueSequence ?? Number.MAX_SAFE_INTEGER);
  if (seqDiff !== 0) return seqDiff;
  return ts(a.createdAt) - ts(b.createdAt);
}

/** Disjoint sets over task/change ids. */
class Groups {
  private parent = new Map<string, string>();
  find(x: string): string {
    let p = this.parent.get(x) ?? x;
    if (p !== x) {
      p = this.find(p);
      this.parent.set(x, p);
    }
    return p;
  }
  add(x: string) {
    if (!this.parent.has(x)) this.parent.set(x, x);
  }
  union(a: string, b: string) {
    this.add(a);
    this.add(b);
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) this.parent.set(rb, ra);
  }
}

export function buildThreads(d: Source): Thread[] {
  const g = new Groups();
  const tasks = d.tasks.filter(editsVideo);
  // ⌘Z on an edit the engine put back takes the version that put it back out again (`revertsVersion`): the edit is
  // back as it was in its own request, and the step back is no request of its own. Read as one, the chat showed
  // "Undo · Rejected · …" with a row of its own under it, beside the edit it had brought back (2026-11-26).
  const changes = d.changes.filter(c => !c.revertsVersion);
  const key = (kind: "t" | "c" | "x", id: string) => `${kind}:${id}`;
  // The requests that flagged each change's edits. A request there about one of those edits, such as Revise or Undo
  // from its card, stays in the request that raised the doubt, which lists the edit, and doesn't join the two.
  const raisedIn = new Map<string, Set<string>>();
  const byId = new Map(tasks.map(t => [t.id, t]));
  const changeById = new Set(changes.map(c => c.id));
  for (const c of changes) for (const flag of c.flags ?? []) {
    const raiser = byId.get(flag.taskId);
    if (raiser) (raisedIn.get(c.id) ?? raisedIn.set(c.id, new Set()).get(c.id)!).add(raiser.context.threadId ?? raiser.id);
  }
  for (const t of tasks) {
    g.add(key("t", t.id));
    if (t.retryTaskId) g.union(key("t", t.id), key("t", t.retryTaskId));
    if (t.context.threadId) {
      g.union(key("x", t.context.threadId), key("t", t.id));
      if (byId.has(t.context.threadId)) g.union(key("t", t.context.threadId), key("t", t.id));
      if (changeById.has(t.context.threadId)) g.union(key("c", t.context.threadId), key("t", t.id));
    }
    if (t.context.changeId && !(t.context.threadId && raisedIn.get(t.context.changeId)?.has(t.context.threadId)))
      g.union(key("c", t.context.changeId), key("t", t.id));
    for (const c of t.changeIds) g.union(key("t", t.id), key("c", c));
  }
  const feedbackChanges = new Map<string, string>();
  for (const note of d.notes) {
    if (note.changeId) feedbackChanges.set(note.id, note.changeId);
  }
  for (const c of changes) {
    g.add(key("c", c.id));
    if (c.threadId) {
      g.union(key("x", c.threadId), key("c", c.id));
      if (byId.has(c.threadId)) g.union(key("t", c.threadId), key("c", c.id));
      if (changeById.has(c.threadId)) g.union(key("c", c.threadId), key("c", c.id));
    }
    if (c.taskId) g.union(key("t", c.taskId), key("c", c.id));
    for (const noteId of c.noteIds) {
      const previousChange = feedbackChanges.get(noteId);
      if (previousChange) g.union(key("c", previousChange), key("c", c.id));
    }
  }

  const byRoot = new Map<string, { tasks: Task[]; changes: Change[]; explicit?: string }>();
  const bucket = (k: string) => {
    const r = g.find(k);
    let b = byRoot.get(r);
    if (!b) byRoot.set(r, (b = { tasks: [], changes: [] }));
    return b;
  };
  for (const t of tasks) {
    const b = bucket(key("t", t.id));
    b.tasks.push(t);
    b.explicit ??= t.context.threadId;
  }
  for (const c of changes) {
    const b = bucket(key("c", c.id));
    b.changes.push(c);
    b.explicit ??= c.threadId;
  }

  const threads: Thread[] = [];
  for (const b of byRoot.values()) {
    b.tasks.sort((x, y) => ts(x.createdAt) - ts(y.createdAt));
    b.changes.sort((x, y) => ts(x.createdAt) - ts(y.createdAt));
    const first = b.tasks[0];
    // Legacy proposals can predate their first linked task, which is the editor's revision.
    const originalChange = first?.kind === "revise" || first?.context.changeId ? b.changes[0] : undefined;
    const id = b.explicit ?? originalChange?.id ?? first?.id ?? b.changes[0]!.id;
    const lastProposal = b.changes.at(-1);
    const latest = b.changes.findLast(c => (c.intent === "alternative" || c.intent === "suggestion") && c.state === "ready")
      ?? (lastProposal?.intent === "alternative" ? b.changes.findLast(c => c.taskId === lastProposal.taskId && c.state === "approved") : undefined)
      ?? lastProposal;
    const question = b.tasks
      .filter((t) => t.state === "waiting_for_user" && !!t.question)
      .sort((x, y) => compareWaitingQuestions(x, y))[0];
    const active = b.tasks.find((t) => RUNNING_OR_QUEUED.has(t.state));
    const lastTask = b.tasks.at(-1);
    const recovery = lastTask && !lastTask.retryTaskId && taskRecoveryAction(lastTask, b.changes.some(c => c.taskId === lastTask.id));
    const finishedRevision = latest?.state === "revising" && b.tasks.some(t => t.kind === "revise" &&
      t.context.changeId === latest.id && ["done", "failed", "cancelled"].includes(t.state));
    let status: ThreadStatus;
    let needs: Thread["needs"];
    if (question) {
      status = "needs_you";
      needs = "question";
    } else if (!active && lastTask?.state === "failed" && recovery && !(recovery === "resume" && latest?.state === "ready")) {
      status = "needs_you";
      needs = lastTask.interrupted ? "interrupted" : "task_failed";
    } else if (active && latest && sameRun(active, b.tasks.find(t => t.id === latest.taskId)) && latest.state === "ready" && latest.intent === "suggestion" &&
        !active.context.reviewAllCuts && latest.cutAssessments?.some(a => isPublishedCall(a) && !latest.cutChoices?.some(c => c.index === a.index))) {
      status = "needs_you";
      needs = "decision";
    } else if (active || (latest && WORKING_CHANGE.has(latest.state) && !finishedRevision)) {
      status = "working";
    } else if (latest && (latest.state === "ready" || latest.state === "failed")) {
      status = "needs_you";
      needs = latest.state === "failed" ? "failed" : "decision";
    } else if (latest?.state === "approved") {
      status = "done";
    } else {
      status = "closed";
    }
    const createdAt = [first?.createdAt, b.changes[0]?.createdAt].filter(Boolean).sort()[0] ?? "";
    const updatedAt =
      [...b.tasks.map((t) => t.finishedAt ?? t.startedAt ?? t.createdAt), ...b.changes.map((c) => c.updatedAt ?? c.createdAt)]
        .filter((x): x is string => !!x)
        .sort()
        .pop() ?? createdAt;
    threads.push({
      id,
      title: first && !originalChange ? (first.context.message === "Make first cut" ? "First edit" : requestText(first)) : cutSummary((originalChange ?? b.changes[0]!).description),
      status,
      needs,
      tasks: b.tasks,
      changes: b.changes,
      latest,
      question,
      active,
      author: first?.createdBy ?? b.changes[0]?.author,
      createdAt,
      updatedAt,
    });
  }
  // A doubt about an edit goes to the request that raised it, where the editor is looking, not to the one that made it.
  const byTask = new Map(threads.flatMap(thread => thread.tasks.map(task => [task.id, thread] as const)));
  for (const change of changes) for (const flag of change.flags ?? []) {
    const thread = byTask.get(flag.taskId);
    if (!thread || thread.changes.includes(change) || thread.flagged?.includes(change)) continue;
    (thread.flagged ??= []).push(change);
  }
  // A later version of a flagged edit, revised or undone from the request that made it, comes too: the request that
  // raised the doubt lists the edit as it is now. Oldest first, so each version follows the one it replaces.
  // A rejection is no version to ask about: only the request it was rejected from lists it, as rejected.
  const rejections = new Set(tasks.filter(isRejectRequest).map(t => t.id));
  const byAge = changes.filter(c => !c.rejects && !(c.taskId && rejections.has(c.taskId)))
    .sort((x, y) => ts(x.createdAt) - ts(y.createdAt));
  for (const thread of threads) {
    const flagged = thread.flagged;
    if (!flagged) continue;
    for (const change of byAge) {
      if (thread.changes.includes(change) || flagged.includes(change)) continue;
      if (change.timelineEdits?.some(e => e.replaces && flagged.some(f => f.id === e.replaces!.changeId))) flagged.push(change);
    }
    flagged.sort((x, y) => ts(x.createdAt) - ts(y.createdAt));
  }
  return threads;
}

/** Whether two lists hold the very same items in the same order. */
function sameItems(a: readonly unknown[], b: readonly unknown[]) {
  return a.length === b.length && a.every((item, i) => item === b[i]);
}

/** Whether two threads say the same: every field the same value, and their lists the very same items. */
function sameThread(a: Thread, b: Thread) {
  const x = a as unknown as Record<string, unknown>, y = b as unknown as Record<string, unknown>;
  for (const key of new Set([...Object.keys(x), ...Object.keys(y)])) {
    const p = x[key], q = y[key];
    if (p === q) continue;
    if (Array.isArray(p) && Array.isArray(q) && sameItems(p, q)) continue;
    return false;
  }
  return true;
}

/**
 * `next` (from `buildThreads`), with each thread that says the same as the one of its id in `previous` replaced by that
 * earlier object, and `previous` itself when all of them are, in the same order. A redraw then finds the threads that
 * didn't change as they were, and works on the ones that did.
 */
export function reuseThreads(previous: readonly Thread[] | undefined, next: Thread[]): Thread[] {
  if (!previous?.length) return next;
  const byId = new Map(previous.map(thread => [thread.id, thread]));
  let all = previous.length === next.length;
  const kept = next.map((thread, i) => {
    const before = byId.get(thread.id);
    const same = before && sameThread(before, thread) ? before : thread;
    if (same !== previous[i]) all = false;
    return same;
  });
  return all ? previous as Thread[] : kept;
}

export function threadRevision(thread: Thread) {
  return JSON.stringify([thread.tasks.at(-1)?.id, thread.changes.at(-1)?.id, thread.updatedAt]);
}

export function isThreadDone(thread: Thread, completed?: Record<string, string>) {
  return thread.status !== "working" && !thread.active && !thread.question && completed?.[thread.id] === threadRevision(thread);
}

/**
 * A note's own words, and what was said back about it. Replies used to be appended to the note's text as
 * "\n\n— name: reply", under the name of whoever was signed in, which made the agent's reply read as the editor's and
 * the note no longer match the request it was sent as. Those are read back out of an older note here.
 */
export function noteThread(note: Pick<Note, "text" | "replies">): { text: string; replies: { text: string; author?: Author; createdAt?: string }[] } {
  const [own = "", ...appended] = note.text.split(/\n\n— (?=[^\n:]{1,80}: )/);
  return { text: own, replies: [...appended.map(part => ({ text: part.slice(part.indexOf(": ") + 2) })), ...(note.replies ?? [])] };
}

/** What the person asked, without the history Scarlet adds for the agent. */
export function requestText(t: Task): string {
  return t.context.message ?? t.instruction;
}

const ARCHIVED_MIX_SUFFIX = / \(deleted [0-9a-z]{72}\)$/;

/** Retain a deleted mix's history under a unique key longer than any user-facing mix name (80 characters). */
export function archivedMixName(name: string): string {
  return `${name} (deleted ${newId(undefined, 72)})`;
}

/** True when a mix key was retired by `archivedMixName` after the mix was deleted. */
export function isArchivedMixName(name: string): boolean {
  return ARCHIVED_MIX_SUFFIX.test(name);
}

/** Recover the original user-facing mix name from an archived mix key. */
export function unarchivedMixName(name: string): string {
  return name.replace(ARCHIVED_MIX_SUFFIX, "");
}

/** Mirror a mix rename or retirement in a loaded snapshot, including older unscoped requests on main. */
export function relocateBranchHistory(
  source: Source,
  projectId: string,
  from: string,
  to: string,
  branchId?: string,
  opts?: { onlyUnscoped?: boolean },
) {
  const matchesId = (id?: string) => opts?.onlyUnscoped ? !id : (!branchId || !id || id === branchId);
  const linkedNotes = from === "main" ? new Set(source.tasks.flatMap(t => t.context.noteIds ?? [])) : undefined;
  return {
    notes: source.notes.map(n => {
      const legacyMain = linkedNotes && !n.branch && !n.mediaId && !n.changeId && !linkedNotes.has(n.id);
      return n.projectId === projectId && matchesId(n.branchId) && (n.branch === from || legacyMain) ? { ...n, branch: to } : n;
    }),
    tasks: source.tasks.map(t => t.projectId === projectId && t.kind !== "transcribe" && matchesId(t.context.branchId) && (t.context.branch ?? "main") === from
      ? { ...t, context: { ...t.context, branch: to } } : t),
    changes: source.changes.map(c => {
      if (c.projectId !== projectId || c.taskId || !matchesId(c.branchId)) return c;
      const branch = c.branch ?? (!c.threadId || c.threadId === c.id ? "main" : undefined);
      return branch === from ? { ...c, branch: to } : c;
    }),
  };
}

/**
 * Scope a project's tasks, changes, and notes to one video version (branch), matching the workspace view.
 * Requests saved before branches existed (no stored branch) belong to `"main"`.
 */
export function filterBranchReview(source: Source, branch = "main"): Source {
  const activeBranch = branch || "main";
  const tasks = source.tasks.filter(t => t.kind === "transcribe" || (t.context.branch ?? "main") === activeBranch);
  const branchTaskIds = new Set(tasks.map(t => t.id));
  const branchThreadIds = new Set(tasks.map(t => t.context.threadId ?? t.id));
  const otherBranchTaskIds = new Set(
    source.tasks.filter(t => t.kind !== "transcribe" && (t.context.branch ?? "main") !== activeBranch).map(t => t.id),
  );
  const otherBranchThreadIds = new Set(
    source.tasks.filter(t => t.kind !== "transcribe" && (t.context.branch ?? "main") !== activeBranch).map(t => t.context.threadId ?? t.id),
  );
  const changes = source.changes.filter(c => {
    if (c.taskId) return !otherBranchTaskIds.has(c.taskId);
    if (c.branch) return c.branch === activeBranch;
    if (c.threadId) return branchThreadIds.has(c.threadId) || (!otherBranchThreadIds.has(c.threadId) && activeBranch === "main");
    return activeBranch === "main";
  });
  const changeIds = new Set(changes.map(c => c.id));
  const notes = source.notes.filter(n => {
    if (n.branch) return n.branch === activeBranch;
    if (n.changeId) return changeIds.has(n.changeId);
    const linked = source.tasks.find(t => t.context.noteIds?.includes(n.id));
    if (linked) return branchTaskIds.has(linked.id);
    return activeBranch === "main";
  });
  return { changes, tasks, notes };
}

export interface ReviewDecisionOptions {
  /** Active video version (branch). When set, counts only what waits on that branch. */
  branch?: string;
  /** Working cut timeline at the active branch's head. When paired with `links` and `readVersion`, places applied edits via `threadTimeline`. */
  head?: Timeline;
  /** Version lineage links for the project, used with `head`. */
  links?: ReviewVersionLink[];
  /** Lookup for saved timeline versions, used with `head`. */
  readVersion?: (version: string) => Timeline | undefined;
  /** Frame rate of the working cut (defaults to 30). */
  fps?: number;
  /** Project media files, used to classify edits and collapse continuous B-roll sections. */
  media?: ProjectFiles;
}

function hasFlaggedSource(change: Change): boolean {
  if (change.flags?.length) return true;
  // A manual revision can have no written check. Inspect replacements and follow-ups in an existing
  // thread, where the request identifies a revision even if the save omitted the replacement link.
  if (!change.rejects && change.taskId && change.threadId !== change.taskId) return true;
  if (change.timelineEdits?.some(e => !!e.check || (!change.rejects && !!e.replaces))) return true;
  if (change.cutReasons?.some(r => !!r.check)) return true;
  // Only a to-do asks for review when added. An update can move a to-do without repeating its kind.
  return !!change.ops?.some(op => op.op === "updateMarker" ||
    (op.op === "addMarker" && (op.marker as { kind?: unknown } | undefined)?.kind === "todo"));
}

/** Whether any approved edit in `changes` could carry a review flag or to-do marker that waits on the editor. */
export function mayHaveFlaggedEdits(changes: readonly Change[]): boolean {
  return changes.some(c => c.state === "approved") && changes.some(hasFlaggedSource);
}

function editReviewKey(ref: EditRef & { recheck?: string; reviewRef?: EditRef }): string {
  const target = ref.reviewRef ?? ref;
  const base = `${target.changeId}/${target.spot}`;
  return ref.recheck ? `${base}@${ref.recheck}` : base;
}

/**
 * What waits on the editor in a project, counted as its workspace counts it ("N need you"): each call of a dialogue
 * pass that is still open, each question Scarlet asked, each unkept flagged applied edit or to-do marker still on the
 * working cut, and any pending non-pass suggestion (or pass with all calls decided) waiting to be applied unless its
 * thread was filed since it last changed. Edits or calls currently sent back for revision wait on Scarlet instead,
 * until Scarlet stops to ask a question about them.
 */
export function countReviewDecisions(...args: Parameters<typeof reviewDecisionSteps>): number {
  return finishReview(reviewDecisionSteps(...args));
}

/** Library reads can give control back between edits without changing which decisions count. */
export function* reviewDecisionSteps(
  source: Source,
  completed?: Record<string, string>,
  options?: ReviewDecisionOptions,
): Generator<void, number> {
  const scoped = options?.branch !== undefined ? filterBranchReview(source, options.branch) : source;
  const checkApplied = mayHaveFlaggedEdits(scoped.changes);
  const flaggedOriginIds = checkApplied ? new Set(scoped.changes.filter(hasFlaggedSource).map(c => c.id)) : undefined;
  const brollSections = checkApplied && options?.head && options.media?.length
    ? continuousBrollSections(options.head, options.media)
    : undefined;
  const countedBrollSections = new Set<string>();
  const countedEdits = new Set<string>();
  const allPendingEditRefs = scoped.tasks.flatMap(t =>
    editsVideo(t) && PENDING_STATES.has(t.state) && t.context.changeId && t.context.editIndex !== undefined
      ? [{ changeId: t.context.changeId, spot: t.context.editIndex }]
      : [],
  );
  let count = 0;

  for (const thread of buildThreads(scoped)) {
    // Requests about different edits of one conversation work at once, so several can wait on an answer. `question` is the first.
    count += thread.tasks.filter(t => t.state === "waiting_for_user" && !!t.question).length;
    const pass = thread.changes.findLast(c => openDialogueReview(c, scoped.tasks));
    const calls = pass ? waitingCalls(pass, scoped) : 0;
    if (calls) count += calls;
    else if (!thread.active && thread.needs === "decision" && !isThreadDone(thread, completed)) count++;

    if (!checkApplied || !flaggedOriginIds) continue;
    const hasApplied = thread.changes.some(c => c.state === "approved") || !!thread.flagged?.length;
    if (!hasApplied) continue;
    const threadChanges = thread.flagged?.length ? [...thread.changes, ...thread.flagged] : thread.changes;
    if (!threadChanges.some(c => flaggedOriginIds.has(c.id) || c.timelineEdits?.some(e => !!e.replaces))) continue;

    const edits = options?.head && options.links && options.readVersion
      ? yield* threadTimelineSteps(thread, options.head, options.links, options.readVersion, options.fps ?? 30, options.media, scoped.changes)
      : threadEditList(thread, options?.media, scoped.changes);

    const keptKeys = new Set<string>();
    for (const change of threadChanges) {
      for (const kept of change.kept ?? []) {
        if (kept.threadId !== thread.id) continue;
        keptKeys.add(editReviewKey({ changeId: change.id, spot: kept.spot, recheck: kept.recheck }));
      }
    }
    const decidedChanges = new Set(
      thread.changes.filter(c => c.state === "approved" && (c.appliedReview || c.approvedSpots)).map(c => c.id),
    );
    const countedBrollSpans: TimeRange[] = [];

    for (const edit of edits) {
      if (edit.rejected || !edit.check) continue;
      if (keptKeys.has(editReviewKey(edit)) || (!edit.recheck && !edit.reviewRef && decidedChanges.has(edit.changeId))) continue;
      if (allPendingEditRefs.some(ref => matchesEdit(edit, ref))) continue;
      const editId = `${edit.changeId}/${edit.spot}`;
      if (countedEdits.has(editId)) continue;
      countedEdits.add(editId);
      if (!edit.decision && !edit.beforeCut && !edit.marker && edit.kind === "broll") {
        const section = brollSections ? brollSectionForEdit(brollSections, edit.range) : undefined;
        if (section) {
          if (countedBrollSections.has(section.id)) continue;
          countedBrollSections.add(section.id);
        } else if (!brollSections && edit.range.end > edit.range.start) {
          if (countedBrollSpans.some(span => stretchesContiguous(span, edit.range))) continue;
          countedBrollSpans.push(edit.range);
        }
      }
      count++;
    }
  }
  return count;
}
