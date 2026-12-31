/**
 * Authoritative workspace state & edit-management service for Scarlet.
 * Computes Needs review, Working, Done, mixes, tasks/queue, and project status
 * using the exact same rules as the Scarlet desktop workspace UI.
 */
import { createHash } from "node:crypto";
import {
  buildThreads,
  callNumbers,
  cutInPass,
  editRevisionCount,
  editVersion,
  filterBranchReview,
  finishReview,
  heldForFiles,
  IN_PROGRESS_STATES,
  isAddRequest,
  isHandOff,
  isImageGenerate,
  isListenCheck,
  isManualRevisionRequest,
  isProjectEditTask,
  isRejectRequest,
  isThreadDone,
  mapSpotAcrossTimelines,
  matchesEdit,
  openDialogueReview,
  passRunOver,
  PENDING_STATES,
  queueOrder,
  queueWaits,
  taskNeedsTranscripts,
  threadEditList,
  threadTimelineSteps,
  waitingCalls,
  type EditActionRequest,
  type EditActionResponse,
  type EditRef,
  type FilesOnTheWay,
  type Task,
  type TaskAttempt,
  type Thread,
  type ThreadEdit,
  type User,
  type WorkspaceEditCounts,
  type WorkspaceEditItem,
  type WorkspaceEditSection,
  type WorkspaceMixSummary,
  type WorkspaceStateResponse,
  type WorkspaceStateSummary,
  type WorkspaceTaskItem,
} from "@scarlet/shared";
import { mergeRanges, type Change, type MediaAsset, type Note, type Timeline } from "@scarlet/timeline";
import type { Ctx } from "../context.js";
import { badRequest, conflict, HttpError, notFound } from "../errors.js";
import { requireDecisionAttempt } from "./taskAttempt.js";
import { listBranches, resolveBranchHeader } from "./branches.js";
import { filesOnTheWay } from "./filesOnTheWay.js";
import {
  approveChange,
  keepEdits,
  prepareCutReview,
  refreshEmptyLeftOut,
  rejectChange,
  reopenChange,
  saveCutChoices,
  unapproveChange,
  unkeepEdits,
  withSpotCapability,
} from "./changes.js";
import { changeBranch } from "./changes/lifecycle.js";
import { hasPendingCallRevision } from "./changes/stagedCutLineage.js";
import { keptCuts } from "./changes/cutReview.js";
import { adjustAppliedCut, adjustAppliedEdit, rejectEdits, type RejectedEdit } from "./cutHistory.js";
import { nameCutRowsByWords } from "./cutRowWords.js";
import { openLearnings, startDecisionCheck } from "./learnings.js";
import { reviewTimelines } from "./timeline.js";
import { reviewOnLatestSteps } from "./reviewOnLatest.js";
import { listProjectYouTubeUploads } from "./youtubePublish.js";

const ACTIVE_UPLOAD_PHASES = new Set(["queued", "rendering", "uploading"]);

function editReviewKey(ref: EditRef & { recheck?: string; reviewRef?: EditRef }): string {
  const target = ref.reviewRef ?? ref;
  const base = `${target.changeId}/${target.spot}`;
  return ref.recheck ? `${base}@${ref.recheck}` : base;
}

function emptyCounts(): WorkspaceEditCounts {
  return { needsReview: 0, safeEdits: 0, working: 0, done: 0 };
}

function addCounts(into: WorkspaceEditCounts, section: WorkspaceEditSection) {
  if (section === "needs_review") into.needsReview++;
  else if (section === "working") into.working++;
  else into.done++;
}

interface BranchContext {
  name: string;
  head: string | null;
  fps: number;
  scoped: { changes: Change[]; tasks: Task[]; notes: Note[] };
  threads: Thread[];
  items: WorkspaceEditItem[];
  unkeptSafe: Set<WorkspaceEditItem>;
  counts: WorkspaceEditCounts;
  editMap: Map<string, { thread: Thread; edit: ThreadEdit; branch: string }>;
}

interface ProjectSnapshot {
  project: ReturnType<Ctx["repos"]["projects"]["header"]> & object;
  branches: ReturnType<typeof listBranches>;
  allTasks: Task[];
  allChanges: Change[];
  allNotes: Note[];
  media: MediaAsset[];
  links: ReturnType<Ctx["repos"]["versions"]["links"]>;
  readVersion: (version: string) => Timeline | undefined;
}

function loadProjectSnapshot(ctx: Ctx, projectId: string): ProjectSnapshot {
  const project = ctx.repos.projects.header(projectId);
  if (!project) throw notFound("project");
  const branches = listBranches(ctx, projectId, { duration: true, status: true });
  const allTasks = ctx.repos.tasks.select("project_id = ?", [projectId], "created_at ASC, rowid ASC");
  const allChanges = ctx.repos.changes.shared("project_id = ?", [projectId], "created_at ASC, rowid ASC")
    .map(change => refreshEmptyLeftOut(ctx, project, change));
  const allNotes = ctx.repos.notes.select("project_id = ?", [projectId], "created_at ASC, rowid ASC");
  const media = ctx.repos.projects.listMedia(projectId);
  const links = ctx.repos.versions.links(projectId);
  const readVersion = reviewTimelines(ctx, projectId);
  return { project, branches, allTasks, allChanges, allNotes, media, links, readVersion };
}

// Placing old edits against the current cut can decode hundreds of timelines. Keep only the
// resulting rows for summaries. Questions, queue state and decisions are counted live below.
const summaryRows = new WeakMap<Ctx, Map<string, Map<string, ThreadEdit[]>>>();

function* summaryProjection(ctx: Ctx, snap: ProjectSnapshot, head: Timeline, fps: number, changes: Change[], threads: Thread[]) {
  const digest = createHash("sha256");
  digest.update(JSON.stringify([snap.project.id, head.version, fps, snap.links, snap.media]));
  for (const change of changes) digest.update(JSON.stringify(change));
  // The projection reads task membership, manual revisions and rejections. A new
  // request with no edits of its own should not invalidate every earlier projection.
  for (const thread of threads) {
    if (!thread.changes.length && !thread.flagged?.length) continue;
    digest.update(JSON.stringify([thread.id, thread.changes.map(c => c.id), thread.flagged?.map(c => c.id),
      thread.tasks.map(t => [t.id, isRejectRequest(t), isManualRevisionRequest(t) && [t.context.changeId, t.context.editIndex]])]));
  }
  const key = digest.digest("hex");
  let cache = summaryRows.get(ctx);
  if (!cache) summaryRows.set(ctx, cache = new Map());
  const known = cache.get(key);
  if (known) {
    cache.delete(key);
    cache.set(key, known);
    return known;
  }
  const rows = new Map<string, ThreadEdit[]>();
  for (const thread of threads) {
    if (thread.flagged?.length || thread.changes.some(c => c.state === "approved")) {
      rows.set(thread.id, yield* threadTimelineSteps(thread, head, snap.links, snap.readVersion, fps, snap.media, changes));
    }
  }
  // Keep at most eight small projections. The temporary decoded histories die with this request.
  if (JSON.stringify([...rows]).length <= 1_000_000) ctx.db.afterCommit(() => {
    cache.set(key, rows);
    if (cache.size > 8) cache.delete(cache.keys().next().value!);
  });
  return rows;
}

function analyzeBranch(...args: Parameters<typeof branchSteps>) {
  return finishReview(branchSteps(...args));
}

function* branchSteps(
  ctx: Ctx,
  snap: ProjectSnapshot,
  branchInfo: ReturnType<typeof listBranches>[number],
  opts: {
    resolveLabels: boolean;
    countsOnly?: boolean;
    /** Leave each cut on the version it was saved on, for a caller that reads no Before: laying one on the latest video saves a version. */
    skipBefore?: boolean;
    /** Read only the requests that hold one of these changes. */
    changeIds?: ReadonlySet<string>;
  },
): Generator<void, BranchContext> {
  const { project, allTasks, allChanges, allNotes, media, links, readVersion } = snap;
  const scoped = filterBranchReview({ changes: allChanges, tasks: allTasks, notes: allNotes }, branchInfo.name);
  const { changeIds } = opts;
  const threads = buildThreads(scoped)
    .filter(t => !changeIds || [...t.changes, ...(t.flagged ?? [])].some(c => changeIds.has(c.id)));
  const headTl = branchInfo.head ? readVersion(branchInfo.head) : undefined;
  const fps = branchInfo.settings?.fps ?? project.settings.fps;
  const projectedRows = opts.countsOnly && headTl && scoped.changes.length
    ? yield* summaryProjection(ctx, snap, headTl, fps, scoped.changes, threads)
    : undefined;
  // As the window names it: nothing starts next while editing is paused or that request is on hold.
  const next = opts.countsOnly || project.editingPaused ? undefined : queueOrder(scoped.tasks, scoped.changes, mapSpotAcrossTimelines(readVersion, fps))[0];
  const nextQueuedId = next?.heldAfterFailures ? undefined : next?.id;
  const changesById = new Map(scoped.changes.map(c => [c.id, c]));
  const counts = emptyCounts();
  const items: WorkspaceEditItem[] = [];
  const editMap = new Map<string, { thread: Thread; edit: ThreadEdit; branch: string }>();

  // Older clients can still filter or keep the unreviewed subset of Done.
  const unkeptSafe = new Set<WorkspaceEditItem>();
  const emit = (item: WorkspaceEditItem, eligible = false) => {
    if (eligible) {
      unkeptSafe.add(item);
      counts.safeEdits++;
    }
    addCounts(counts, item.section);
    if (!opts.countsOnly) items.push(item);
  };

  for (const thread of threads) {
    // The requests whose question is on the row of the edit or call it is about.
    const askedOnRow = new Set<string>();

    // 1. Open dialogue pass (staged calls)
    const pass = thread.changes.findLast(c => openDialogueReview(c, scoped.tasks));
    if (pass) {
      const cuts = mergeRanges((pass.cutReasons ?? []).map(({ start, end }) => ({ start, end })));
      const over = passRunOver(pass, scoped.changes, scoped.tasks);
      const numbers = callNumbers(pass, cuts.length, over);
      const choicesByIndex = new Map((pass.cutChoices ?? []).map(c => [c.index, c]));
      const assessmentsByIndex = new Map((pass.cutAssessments ?? []).filter(a => !a.provisional).map(a => [a.index, a]));
      const pendingByCut = new Map<number, Task>();
      for (const task of scoped.tasks) {
        if (!PENDING_STATES.has(task.state)) continue;
        const idx = cutInPass(pass, task.context, scoped.changes, scoped.tasks);
        if (idx === undefined) continue;
        const prev = pendingByCut.get(idx);
        if (!prev || (IN_PROGRESS_STATES.has(task.state) && !IN_PROGRESS_STATES.has(prev.state))) {
          pendingByCut.set(idx, task);
        }
      }

      for (const [index, callNumber] of numbers) {
        const pending = pendingByCut.get(index);
        const choice = choicesByIndex.get(index);
        const assessment = assessmentsByIndex.get(index);
        const cutRange = cuts[index];
        const cutReason = (pass.cutReasons ?? []).find(r => cutRange && r.start < cutRange.end && r.end > cutRange.start);
        let section: WorkspaceEditSection;
        let status: string;
        if (pending) {
          if (pending.state === "waiting_for_user") {
            section = "needs_review";
            status = "needs_answer";
            askedOnRow.add(pending.id);
          } else if (pending.state === "queued") {
            section = "working";
            status = pending.id === nextQueuedId ? "up_next" : "queued";
          } else {
            section = "working";
            status = "revising";
          }
        } else if (choice) {
          section = "done";
          status = choice.choice === "cut" ? "call_cut" : "call_kept";
        } else {
          section = "needs_review";
          status = "call_open";
        }
        emit({
          section,
          itemType: "staged_call",
          branch: branchInfo.name,
          threadId: thread.id,
          threadTitle: thread.title,
          changeId: pass.id,
          cutIndex: index,
          callNumber,
          ...(pending && { taskId: pending.id }),
          label: assessment?.summary ?? cutReason?.summary ?? cutReason?.reason ?? `Cut ${callNumber}`,
          kind: "call",
          ...(cutRange && { removed: cutRange, at: cutRange.start }),
          beforeVersion: pass.fromVersion,
          ...(assessment?.reason || cutReason?.reason ? { reason: assessment?.reason ?? cutReason?.reason } : {}),
          ...(assessment?.summary || cutReason?.summary ? { summary: assessment?.summary ?? cutReason?.summary } : {}),
          status,
          ...(pending?.question && { question: pending.question }),
          ...(pending?.questionChoices?.length && { questionChoices: pending.questionChoices }),
          ...(!assessment && section === "needs_review" && { notCheckedYet: true }),
          createdAt: pass.createdAt,
          updatedAt: pass.updatedAt,
        });
      }
    }

    // 2. Non-pass ready suggestions / alternatives waiting for approval
    const canShowPending = !pass && !thread.active && !isThreadDone(thread, project.completedThreads);
    const readyNonPass = canShowPending
      ? thread.changes.filter(c => c.state === "ready" && (c.intent === "suggestion" || c.intent === "alternative") && !c.cutReasons?.length)
      : [];
    const pendingChanges = readyNonPass.length > 0
      ? readyNonPass
      : canShowPending && thread.needs === "decision" && thread.latest?.state === "ready" ? [thread.latest] : [];
    for (const change of pendingChanges) {
      emit({
        section: "needs_review",
        itemType: "pending_change",
        branch: branchInfo.name,
        threadId: thread.id,
        threadTitle: thread.title,
        changeId: change.id,
        label: change.description,
        kind: change.intent ?? "suggestion",
        ...(change.ranges[0] && { range: change.ranges[0], at: change.ranges[0].start }),
        ...(change.reason && { reason: change.reason }),
        status: "pending_approval",
        createdAt: change.createdAt,
        updatedAt: change.updatedAt,
      });
    }

    // 3. Applied & rejected edits on the working cut
    const hasApplied = thread.changes.some(c => c.state === "approved") || Boolean(thread.flagged?.length);
    if (hasApplied) {
      let edits: ThreadEdit[];
      if (headTl) {
        const projected = projectedRows?.get(thread.id) ?? (yield* threadTimelineSteps(thread, headTl, links, readVersion, fps, media, scoped.changes));
        edits = opts.resolveLabels ? nameCutRowsByWords(ctx, project.id, projected, readVersion, media) : projected;
        if (opts.resolveLabels && !opts.skipBefore) edits = yield* reviewOnLatestSteps(ctx, project.id, headTl, fps, edits, readVersion);
      } else {
        edits = threadEditList(thread, media, scoped.changes);
      }

      const threadChanges = thread.flagged?.length ? [...thread.changes, ...thread.flagged] : thread.changes;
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
      const pendingTasks = thread.tasks.filter(
        t => PENDING_STATES.has(t.state) && t.context.changeId && t.context.editIndex !== undefined,
      );

      for (const edit of edits) {
        if (!opts.countsOnly) editMap.set(`${thread.id}:${edit.changeId}:${edit.spot}`, { thread, edit, branch: branchInfo.name });

        const key = editReviewKey(edit);
        const keptDirectly = keptKeys.has(key);
        const isKept = keptDirectly || (!edit.recheck && !edit.reviewRef && decidedChanges.has(edit.changeId));
        const canUnkeep = !edit.marker && keptDirectly && (Boolean(edit.recheck) || Boolean(edit.reviewRef) || !decidedChanges.has(edit.changeId));

        let pendingTask: Task | undefined;
        for (const t of pendingTasks) {
          if (!matchesEdit(edit, { changeId: t.context.changeId!, spot: t.context.editIndex! })) continue;
          if (IN_PROGRESS_STATES.has(t.state)) {
            pendingTask = t;
            break;
          }
          pendingTask ??= t;
        }

        let section: WorkspaceEditSection;
        let status: string;
        if (edit.rejected) {
          section = "done";
          status = "rejected";
        } else if (pendingTask) {
          if (pendingTask.state === "waiting_for_user") {
            section = "needs_review";
            status = "needs_answer";
            askedOnRow.add(pendingTask.id);
          } else if (pendingTask.state === "queued") {
            section = "working";
            status = pendingTask.id === nextQueuedId ? "up_next" : "queued";
          } else {
            section = "working";
            status = isRejectRequest(pendingTask)
              ? "rejecting"
              : isAddRequest(pendingTask)
                ? "adding"
                : "revising";
          }
        } else if (edit.check && !isKept) {
          section = "needs_review";
          status = edit.marker && !edit.onlyCheck ? "todo" : "flagged";
        } else {
          section = "done";
          status = isKept && (edit.check || edit.marker || decidedChanges.has(edit.changeId)) ? "kept" : "applied";
        }

        if (opts.countsOnly) {
          addCounts(counts, section);
          if (status === "applied" && !isKept) counts.safeEdits++;
          continue;
        }
        const rev = editVersion(edit);
        const originChange = changesById.get(edit.changeId);
        const handedOff = originChange?.handedOff
          ? {
              name: originChange.handedOff.name,
              agent: originChange.handedOff.agent,
              ...(originChange.handedOff.model && { model: originChange.handedOff.model }),
            }
          : undefined;

        emit({
          section,
          itemType: edit.marker && !edit.onlyCheck ? "todo_marker" : "applied_edit",
          branch: branchInfo.name,
          threadId: thread.id,
          threadTitle: thread.title,
          changeId: edit.changeId,
          spot: edit.spot,
          ...(pendingTask && { taskId: pendingTask.id }),
          label: edit.label,
          ...(edit.kind && { kind: edit.kind }),
          range: edit.range,
          at: edit.at ?? edit.range.start,
          ...(edit.beforeCut && { removed: edit.beforeCut.removed, beforeVersion: edit.beforeCut.version }),
          ...(edit.check && { check: edit.check }),
          ...(edit.reason && { reason: edit.reason }),
          ...(edit.summary && { summary: edit.summary }),
          ...(edit.todo && { todo: edit.todo }),
          status,
          ...(rev > 0 && { version: rev }),
          ...(edit.recheck && { recheck: edit.recheck }),
          ...(edit.reviewRef && { reviewRef: edit.reviewRef }),
          ...(pendingTask?.question && { question: pendingTask.question }),
          ...(pendingTask?.questionChoices?.length && { questionChoices: pendingTask.questionChoices }),
          ...(handedOff && { handedOff }),
          ...(canUnkeep && { canUnkeep: true }),
          createdAt: originChange?.createdAt ?? thread.createdAt,
          updatedAt: originChange?.updatedAt ?? thread.updatedAt,
        }, status === "applied" && !isKept);
      }
    }

    // 4. Whole-video waiting questions (not already attached to a specific edit or staged call)
    for (const task of thread.tasks) {
      if (task.state !== "waiting_for_user" || !task.question || askedOnRow.has(task.id)) continue;
      emit({
        section: "needs_review",
        itemType: "question",
        branch: branchInfo.name,
        threadId: thread.id,
        threadTitle: thread.title,
        taskId: task.id,
        label: thread.title,
        kind: "question",
        ...(task.context.time !== undefined && { at: task.context.time }),
        status: "needs_answer",
        question: task.question,
        ...(task.questionChoices?.length && { questionChoices: task.questionChoices }),
        createdAt: task.createdAt,
        updatedAt: thread.updatedAt,
      });
    }
  }

  // Sort items matching the Scarlet Edits column order:
  // needs_review and done: timeline order;
  // working: running/revising first, then up_next, then queued, then timeline order; done: timeline order.
  const sectionOrder: Record<WorkspaceEditSection, number> = {
    needs_review: 0,
    safe_edits: 1,
    working: 2,
    done: 3,
  };
  const workingRank = (status: string) => (status === "queued" ? 2 : status === "up_next" ? 1 : 0);
  items.sort((a, b) => {
    const sd = sectionOrder[a.section] - sectionOrder[b.section];
    if (sd !== 0) return sd;
    if (a.section === "working") {
      const wd = workingRank(a.status) - workingRank(b.status);
      if (wd !== 0) return wd;
    }
    const atA = a.at ?? a.range?.start ?? Infinity;
    const atB = b.at ?? b.range?.start ?? Infinity;
    if (atA !== atB) return atA - atB;
    return (a.callNumber ?? Infinity) - (b.callNumber ?? Infinity);
  });

  return { name: branchInfo.name, head: branchInfo.head, fps, scoped, threads, items, unkeptSafe, counts, editMap };
}

function buildTaskItems(
  snap: ProjectSnapshot,
  tasks: readonly Task[],
  changes: readonly Change[],
  editingPaused: boolean,
  files: readonly FilesOnTheWay[],
): WorkspaceTaskItem[] {
  const mapSpot = mapSpotAcrossTimelines(snap.readVersion, snap.project.settings.fps);
  const waits = queueWaits(tasks, changes, mapSpot);
  return tasks.map(t => {
    const wait = waits(t);
    let waitReason: WorkspaceTaskItem["waitReason"];
    let waitDetail: string | undefined;
    if (t.state === "queued") {
      if (editingPaused) {
        waitReason = "paused";
        waitDetail = "Project editing is paused.";
      } else if (t.heldAfterFailures) {
        waitReason = "paused";
        waitDetail = "On hold after repeated failures. Resume with the selected model or choose another model first.";
      } else if (t.rewordingUntil && Date.parse(t.rewordingUntil) > Date.now()) {
        waitReason = "held_for_rewording";
        waitDetail = "Held while the editor is rewording the request.";
      } else if (wait?.kind === "question") {
        waitReason = "question";
        waitDetail = `Waiting for the editor to answer a question on task ${wait.task.id}.`;
      } else if (wait?.kind === "run") {
        waitReason = "active_run";
        waitDetail = `Waiting for active task ${wait.task.id} to finish.`;
      } else if (wait?.kind === "ahead") {
        waitReason = "ahead";
        waitDetail = `Waiting behind ${wait.count} earlier queued ${wait.count === 1 ? "request" : "requests"}.`;
      } else if (wait?.kind === "review") {
        waitReason = "review";
        waitDetail = `Waiting for dialogue-pass calls on change ${wait.change.id}.`;
      } else if (t.retryAfter && Date.parse(t.retryAfter) > Date.now()) {
        waitReason = "reconnecting";
        waitDetail = `The connection to its model dropped. Scarlet tries again at ${t.retryAfter}.`;
      } else if (heldForFiles(t, files).length) {
        waitReason = "files";
        waitDetail = "Waiting for the files the editor chose to arrive.";
      }
    } else if (taskNeedsTranscripts(t)) {
      waitReason = "needs_transcripts";
      waitDetail = `Waiting for transcripts of ${t.needsTranscripts!.length} file(s).`;
    }
    const canStartNow = waitReason === "files" || (t.state === "queued" && !t.heldAfterFailures && wait?.kind === "review" && !t.startsBeforeCalls);
    const target = (t.context.changeId || t.context.editIndex !== undefined || t.context.cutIndex !== undefined || t.context.time !== undefined || t.context.mediaId)
      ? {
          ...(t.context.changeId && { changeId: t.context.changeId }),
          ...(t.context.editIndex !== undefined && { editIndex: t.context.editIndex }),
          ...(t.context.cutIndex !== undefined && { cutIndex: t.context.cutIndex }),
          ...(t.context.time !== undefined && { time: t.context.time }),
          ...(t.context.end !== undefined && { end: t.context.end }),
          ...(t.context.mediaId && { mediaId: t.context.mediaId }),
        }
      : undefined;
    return {
      id: t.id,
      kind: t.kind,
      state: t.state,
      branch: t.context.branch ?? "main",
      threadId: t.context.threadId ?? t.resumeRootId ?? t.id,
      instruction: t.instruction,
      ...(t.context.message && { message: t.context.message }),
      agent: t.agent,
      ...(t.model && { model: t.model }),
      ...(t.createdAt && { createdAt: t.createdAt }),
      ...(t.startedAt && { startedAt: t.startedAt }),
      ...(t.finishedAt && { finishedAt: t.finishedAt }),
      ...(t.summary && { summary: t.summary }),
      ...(t.error && { error: t.error }),
      ...(t.question && { question: t.question }),
      ...(t.questionChoices?.length && { questionChoices: t.questionChoices }),
      changeIds: t.changeIds,
      ...(target && { target }),
      ...(waitReason && { waitReason }),
      ...(waitDetail && { waitDetail }),
      ...(canStartNow && { canStartNow: true }),
      ...(t.needsTranscripts?.length && { needsTranscripts: t.needsTranscripts }),
      ...(t.continueWhenReady && { continueWhenReady: true }),
      ...(t.interrupted && { interrupted: true }),
      ...(t.context.checksTaskId && { parentTaskId: t.context.checksTaskId }),
      ...(t.context.handOff?.name && { handOffName: t.context.handOff.name }),
    };
  });
}

function buildSummary(
  ctx: Ctx,
  snap: ProjectSnapshot,
  analyses: Map<string, BranchContext>,
  currentBranch: string,
  missingMediaIds?: ReadonlySet<string>,
): WorkspaceStateSummary {
  const { project, branches, allTasks, allNotes, media } = snap;
  const activeBranchInUi = project.branch ?? "main";
  const editTasks = allTasks.filter(isProjectEditTask);
  const handOffTasks = allTasks.filter(t => (isHandOff(t) || isListenCheck(t) || isImageGenerate(t)) && PENDING_STATES.has(t.state));
  const transcribingTasks = allTasks.filter(t => t.kind === "transcribe" && PENDING_STATES.has(t.state));

  const mixes: WorkspaceMixSummary[] = branches.map(b => {
    const analysis = analyses.get(b.name)!;
    const branchEditTasks = editTasks.filter(t => (t.context.branch ?? "main") === b.name);
    const queuedTasks = branchEditTasks.filter(t => t.state === "queued").length;
    const runningTasks = branchEditTasks.filter(t => t.state === "claimed" || t.state === "running").length;
    const waitingQuestions = branchEditTasks.filter(t => t.state === "waiting_for_user").length;
    return {
      name: b.name,
      head: b.head,
      isCurrent: b.name === currentBranch,
      isActiveInUi: b.name === activeBranchInUi,
      duration: b.duration ?? 0,
      settings: b.settings ?? project.settings,
      ...(b.taskState && { taskState: b.taskState }),
      counts: {
        ...analysis.counts,
        queuedTasks,
        runningTasks,
        waitingQuestions,
      },
    };
  });

  const currentAnalysis = analyses.get(currentBranch);
  const counts = currentAnalysis ? { ...currentAnalysis.counts } : emptyCounts();
  const openNotes = allNotes.filter(n => (n.state === "open" || n.state === "in_progress") && !n.mediaId).length;
  const fileNotes = allNotes.filter(n => n.state === "open" && Boolean(n.mediaId)).length;
  const pendingLearnings = openLearnings(ctx, project.id).filter(l => l.state === "suggested" || l.state === "saving").length;
  // Both full-length and custom-range exports keep their owner until the desktop saves the file. A long project has
  // thousands of rendered previews and few exports, so read those from their own index.
  const activeExports = ctx.db.indexed(`SELECT count(*) AS n FROM renders INDEXED BY renders_export
    WHERE project_id = ? AND state IN ('queued','running','done') AND json_extract(json, '$.export.owner') IS NOT NULL`,
    s => s.get(project.id) as { n: number }).n;
  const activeYoutubeUploads = listProjectYouTubeUploads(ctx, project.id).filter(u => ACTIVE_UPLOAD_PHASES.has(u.phase)).length;

  let ready = 0, ingesting = 0, failed = 0, missing = 0;
  for (const m of media) {
    if (missingMediaIds?.has(m.id) || m.missing) missing++;
    if (m.status === "ready") ready++;
    else if (m.status === "failed") failed++;
    else ingesting++;
  }

  return {
    currentBranch,
    activeBranchInUi,
    editingPaused: Boolean(project.editingPaused),
    mediaPaused: Boolean(project.mediaPaused),
    archived: Boolean(project.archived),
    counts,
    tasks: {
      running: editTasks.filter(t => t.state === "claimed" || t.state === "running").length,
      queued: editTasks.filter(t => t.state === "queued").length,
      waitingForAnswer: editTasks.filter(t => t.state === "waiting_for_user").length,
      handOffs: handOffTasks.length,
      transcribing: transcribingTasks.length,
      failed: editTasks.filter(t => t.state === "failed" && !t.retryTaskId).length,
    },
    mixes,
    openNotes,
    fileNotes,
    pendingLearnings,
    activeExports,
    activeYoutubeUploads,
    mediaProcessing: {
      total: media.length,
      ready,
      ingesting,
      failed,
      missing,
      transcribing: transcribingTasks.length,
    },
  };
}

export interface WorkspaceStateQuery {
  branch?: string;
  callerBranch?: string;
  section?: WorkspaceEditSection;
  summaryOnly?: boolean;
  include?: Set<"edits" | "tasks" | "handOffs">;
  query?: string;
  from?: number;
  to?: number;
  limit?: number;
  offset?: number;
  taskState?: string;
  missingMediaIds?: ReadonlySet<string>;
}

export function computeWorkspaceStateSummary(...args: Parameters<typeof workspaceSummarySteps>) {
  return finishReview(workspaceSummarySteps(...args));
}

/** Capture mutable workspace records before pausing between immutable history reads. */
export function* workspaceSummarySteps(ctx: Ctx, projectId: string, callerBranch?: string): Generator<void, WorkspaceStateSummary> {
  const snap = loadProjectSnapshot(ctx, projectId);
  const currentBranch = callerBranch ?? snap.project.branch ?? "main";
  const analyses = new Map<string, BranchContext>();
  for (const b of snap.branches) {
    analyses.set(b.name, yield* branchSteps(ctx, snap, b, { resolveLabels: false, countsOnly: true }));
  }
  return buildSummary(ctx, snap, analyses, currentBranch);
}

/** Full workspace state for `GET /projects/:id/workspace-state` and MCP tools. */
export function* workspaceStateSteps(
  ctx: Ctx,
  projectId: string,
  opts: WorkspaceStateQuery = {},
): Generator<void, WorkspaceStateResponse> {
  const snap = loadProjectSnapshot(ctx, projectId);
  const currentBranch = opts.callerBranch ?? snap.project.branch ?? "main";
  const requestedBranch = opts.branch ?? currentBranch;
  const allMixes = requestedBranch === "all";
  if (!allMixes && !snap.branches.some(b => b.name === requestedBranch)) {
    throw notFound(`mix "${requestedBranch}"`);
  }

  const include = opts.include ?? (opts.summaryOnly ? new Set() : new Set<"edits" | "tasks" | "handOffs">(["edits", "tasks", "handOffs"]));
  const needEditLabels = !opts.summaryOnly && include.has("edits");

  const analyses = new Map<string, BranchContext>();
  for (const b of snap.branches) {
    const resolveLabels = needEditLabels && (allMixes || b.name === requestedBranch);
    analyses.set(b.name, yield* branchSteps(ctx, snap, b, { resolveLabels, countsOnly: !resolveLabels }));
  }

  const summary = buildSummary(ctx, snap, analyses, currentBranch, opts.missingMediaIds);
  const selectedBranches = allMixes ? snap.branches : snap.branches.filter(b => b.name === requestedBranch);

  let editsOut: WorkspaceStateResponse["edits"];
  if (!opts.summaryOnly && include.has("edits")) {
    const combinedCounts = emptyCounts();
    let allItems: WorkspaceEditItem[] = [];
    for (const b of selectedBranches) {
      const a = analyses.get(b.name)!;
      combinedCounts.needsReview += a.counts.needsReview;
      combinedCounts.safeEdits += a.counts.safeEdits;
      combinedCounts.working += a.counts.working;
      combinedCounts.done += a.counts.done;
      allItems.push(...(opts.section === "safe_edits" ? a.items.filter(item => a.unkeptSafe.has(item)) : a.items));
    }

    if (opts.section && opts.section !== "safe_edits") {
      allItems = allItems.filter(item => item.section === opts.section);
    }
    if (opts.query?.trim()) {
      const needle = opts.query.trim().toLowerCase();
      allItems = allItems.filter(item => {
        const hay = [
          item.label,
          item.summary,
          item.reason,
          item.check,
          item.todo,
          item.threadTitle,
          item.changeId,
          item.taskId,
          item.kind,
          item.status,
          item.question,
        ].filter(Boolean).join(" ").toLowerCase();
        return hay.includes(needle);
      });
    }
    if (opts.from !== undefined || opts.to !== undefined) {
      const from = opts.from ?? 0;
      const to = opts.to ?? Infinity;
      allItems = allItems.filter(item => {
        const start = item.range?.start ?? item.at;
        const end = item.range?.end ?? item.at;
        if (start === undefined || end === undefined) return false;
        return end >= from && start <= to;
      });
    }

    const total = allItems.length;
    const offset = Math.max(0, opts.offset ?? 0);
    const limit = Math.min(500, Math.max(1, opts.limit ?? 100));
    editsOut = {
      total,
      offset,
      limit,
      counts: combinedCounts,
      items: allItems.slice(offset, offset + limit),
    };
  }

  let tasksOut: WorkspaceTaskItem[] | undefined;
  let handOffsOut: WorkspaceTaskItem[] | undefined;
  if (!opts.summaryOnly && (include.has("tasks") || include.has("handOffs"))) {
    const files = filesOnTheWay(ctx, projectId);
    const visibleMainTasks = snap.allTasks.filter(
      t => !["skill_edit", "style_guide_edit", "learn_from_video", "learning_check", "area_check", "listen_check", "image_generate", "instruction_check", "watch_review_check", "layer_check", "layout_check", "batch_summary", "hand_off", "broll_make"].includes(t.kind),
    );
    const branchFilteredTasks = allMixes
      ? visibleMainTasks
      : visibleMainTasks.filter(t => t.kind === "transcribe" || (t.context.branch ?? "main") === requestedBranch);
    if (include.has("tasks")) {
      let built = buildTaskItems(snap, branchFilteredTasks, snap.allChanges, Boolean(snap.project.editingPaused), files);
      if (opts.taskState) {
        built = built.filter(t => t.state === opts.taskState);
      }
      // Newest first for listing
      tasksOut = built.reverse();
    }
    if (include.has("handOffs")) {
      const sideHelpers = snap.allTasks.filter(t => isHandOff(t) || isListenCheck(t) || isImageGenerate(t));
      const filteredHelpers = allMixes
        ? sideHelpers
        : sideHelpers.filter(t => (t.context.branch ?? "main") === requestedBranch);
      let builtHelpers = buildTaskItems(snap, filteredHelpers, snap.allChanges, Boolean(snap.project.editingPaused), files);
      if (opts.taskState) {
        builtHelpers = builtHelpers.filter(t => t.state === opts.taskState);
      }
      handOffsOut = builtHelpers.reverse();
    }
  }

  const head = allMixes ? snap.project.head : (selectedBranches[0]?.head ?? null);
  return {
    projectId: snap.project.id,
    projectName: snap.project.name,
    branch: requestedBranch,
    head,
    summary,
    ...(editsOut && { edits: editsOut }),
    ...(tasksOut && { tasks: tasksOut }),
    ...(handOffsOut && { handOffs: handOffsOut }),
  };
}

/**
 * Locate live ThreadEdit records on `branch` matching the given `(changeId, spot, threadId?)` targets. With `skipBefore`,
 * a cut's `beforeCut` is the version it was saved on, not the latest video with its footage put back.
 */
function resolveLiveEdits(
  ctx: Ctx,
  projectId: string,
  branchName: string,
  refs: readonly { changeId: string; spot: number; threadId?: string }[],
  opts: { skipBefore?: boolean } = {},
): {
  branch: string;
  head: string | null;
  matched: Array<{ thread: Thread; edit: ThreadEdit }>;
} {
  const snap = loadProjectSnapshot(ctx, projectId);
  const branchInfo = snap.branches.find(b => b.name === branchName);
  if (!branchInfo) throw notFound(`mix "${branchName}"`);
  const find = (changeIds?: ReadonlySet<string>) => {
    const entries = [...analyzeBranch(ctx, snap, branchInfo, { resolveLabels: true, ...opts, changeIds }).editMap.values()];
    return refs.map(ref => {
      const candidates = entries.filter(e => (!ref.threadId || e.thread.id === ref.threadId) && matchesEdit(e.edit, ref));
      const own = candidates.filter(e => e.edit.changeId === ref.changeId && e.edit.spot === ref.spot);
      return { own: own.find(e => Boolean(e.edit.check)) ?? own[0], other: candidates[0] };
    });
  };
  // An edit listed under its own change is in a request that holds that change, so only those are read. One listed under
  // another change now (a later request revised it, or its cut joined another) can be in any request, so all are.
  let found = find(new Set(refs.map(ref => ref.changeId)));
  if (found.some(f => !f.own)) found = find();
  const matched = found.map(({ own, other }, i) => {
    const entry = own ?? other;
    if (!entry) throw notFound(`edit ${refs[i]!.spot} of change ${refs[i]!.changeId} on mix "${branchName}"`);
    return { thread: entry.thread, edit: entry.edit };
  });
  return { branch: branchInfo.name, head: branchInfo.head, matched };
}

/** Perform an edit-review or change-lifecycle action on any mix in the project. */
export async function performEditAction(
  ctx: Ctx,
  user: User,
  projectId: string,
  body: EditActionRequest,
  opts: { callerBranch?: string; attempt?: TaskAttempt } = {},
): Promise<EditActionResponse> {
  if (body.action === "approve_change" && body.spots?.length) {
    const change = ctx.repos.changes.get(body.changeId);
    if (!change || change.projectId !== projectId) throw notFound(`change ${body.changeId}`);
    await withSpotCapability(ctx, change);
  }
  return ctx.db.transaction(() => {
    requireDecisionAttempt(ctx, opts.attempt, projectId);
    return applyEditAction(ctx, user, projectId, body, opts.callerBranch);
  }, "immediate")();
}

/** Caller holds the write lock, from resolving the edit on the current mix to saving the decision. */
function applyEditAction(ctx: Ctx, user: User, projectId: string, body: EditActionRequest, callerBranch?: string): EditActionResponse {
  const header = ctx.repos.projects.header(projectId);
  if (!header) throw notFound("project");
  const defaultBranch = callerBranch ?? header.branch ?? "main";

  switch (body.action) {
    case "keep": {
      const targetBranch = body.branch ?? defaultBranch;
      if (!body.allSafe && !body.edits?.length) {
        throw badRequest("missing_edits", "Provide `edits` or set `allSafe: true`.");
      }
      const snap = loadProjectSnapshot(ctx, projectId);
      const branchInfo = snap.branches.find(b => b.name === targetBranch);
      if (!branchInfo) throw notFound(`mix "${targetBranch}"`);

      const byThread = new Map<string, Array<{ changeId: string; spot: number; recheck?: string; label?: string; check?: string; range?: { start: number; end: number } }>>();
      if (body.allSafe) {
        const analysis = analyzeBranch(ctx, snap, branchInfo, { resolveLabels: false });
        for (const item of analysis.unkeptSafe) {
          if (!item.changeId || item.spot === undefined) continue;
          if (body.threadId && item.threadId !== body.threadId) continue;
          const target = item.reviewRef ?? { changeId: item.changeId, spot: item.spot };
          const list = byThread.get(item.threadId) ?? [];
          list.push({
            changeId: target.changeId,
            spot: target.spot,
            ...(item.recheck && { recheck: item.recheck }),
            label: item.label,
            ...(item.check && { check: item.check }),
            ...(item.range && { range: item.range }),
          });
          byThread.set(item.threadId, list);
        }
      } else {
        const { matched } = resolveLiveEdits(ctx, projectId, targetBranch, body.edits!, { skipBefore: true });
        for (const { thread, edit } of matched) {
          if (edit.rejected) continue;
          const target = edit.reviewRef ?? { changeId: edit.changeId, spot: edit.spot };
          const list = byThread.get(thread.id) ?? [];
          list.push({
            changeId: target.changeId,
            spot: target.spot,
            ...(edit.recheck && { recheck: edit.recheck }),
            label: edit.label,
            ...(edit.check && { check: edit.check }),
            range: edit.range,
          });
          byThread.set(thread.id, list);
        }
      }

      let keptCount = 0;
      for (const [threadId, edits] of byThread) {
        if (!edits.length) continue;
        const res = keepEdits(ctx, projectId, {
          threadId,
          ...(branchInfo.head && { version: branchInfo.head }),
          edits,
        }, "automatic");
        keptCount += res.added;
        if (res.flagged) startDecisionCheck(ctx, projectId, threadId);
      }

      return { action: "keep", branch: targetBranch, head: branchInfo.head, keptCount };
    }

    case "unkeep": {
      const targetBranch = body.branch ?? defaultBranch;
      const { head, matched } = resolveLiveEdits(ctx, projectId, targetBranch, body.edits, { skipBefore: true });
      const byThread = new Map<string, Array<{ changeId: string; spot: number; recheck?: string }>>();
      for (const { thread, edit } of matched) {
        const target = edit.reviewRef ?? { changeId: edit.changeId, spot: edit.spot };
        const list = byThread.get(thread.id) ?? [];
        list.push({
          changeId: target.changeId,
          spot: target.spot,
          ...(edit.recheck && { recheck: edit.recheck }),
        });
        byThread.set(thread.id, list);
      }

      let unkeptCount = 0;
      for (const [threadId, edits] of byThread) {
        unkeptCount += unkeepEdits(ctx, projectId, { threadId, edits }).removed;
      }

      return { action: "unkeep", branch: targetBranch, head, unkeptCount };
    }

    case "reject_edit": {
      const targetBranch = body.branch ?? defaultBranch;
      const { head, matched } = resolveLiveEdits(ctx, projectId, targetBranch, body.edits);
      if (!head) throw conflict("no_timeline", "This mix has no timeline edits to reject.");
      const byThread = new Map<string, ThreadEdit[]>();
      for (const { thread, edit } of matched) {
        if (edit.rejected) throw conflict("already_rejected", `Edit "${edit.label}" is already rejected.`);
        const edits = byThread.get(thread.id) ?? [];
        if (!edits.some(e => e.changeId === edit.changeId && e.spot === edit.spot)) edits.push(edit);
        byThread.set(thread.id, edits);
      }
      try {
        return ctx.db.savepoint(() => {
          let currentHead = head;
          let lastChangeId: string | undefined;
          for (const [threadId, selected] of byThread) {
            // Putting back footage for one request can move every later request's cut.
            const live = currentHead === head ? selected : resolveLiveEdits(ctx, projectId, targetBranch,
              selected.map(({ changeId, spot }) => ({ changeId, spot, threadId }))).matched.map(m => m.edit);
            const edits: RejectedEdit[] = live.map(edit => ({
              changeId: edit.changeId, spot: edit.spot, label: edit.label, range: edit.range,
              ...(editRevisionCount(edit) > 0 && { revised: true }), ...(edit.marker && { marker: true }),
              ...(edit.at !== undefined && { at: edit.at }), ...(edit.beforeCut && { before: edit.beforeCut }),
            }));
            const res = rejectEdits(ctx, user, projectId, threadId, edits, currentHead, targetBranch, { allowBackgroundBranch: true });
            currentHead = res.project.head ?? currentHead;
            lastChangeId = res.change.id;
          }
          for (const threadId of byThread.keys()) startDecisionCheck(ctx, projectId, threadId);
          return { action: "reject_edit", branch: targetBranch, head: currentHead, changeId: lastChangeId, outcome: "rejected" };
        });
      } catch (err) {
        if (!(err instanceof HttpError && err.code === "needs_scarlet")) throw err;
        return { action: "reject_edit", branch: targetBranch, head, needsManualEdit: true, reason: err.message,
          details: "The engine could not put all requested edits back. They remain as they were. Inspect the timeline and undo them with timeline_propose." };
      }
    }

    case "adjust_cut": {
      const targetBranch = body.branch ?? defaultBranch;
      const { head, matched } = resolveLiveEdits(ctx, projectId, targetBranch, [{ changeId: body.changeId, spot: body.spot, threadId: body.threadId }]);
      const { thread, edit } = matched[0]!;
      if (!head) throw conflict("no_timeline", "This mix has no timeline yet.");
      if (edit.at === undefined || !edit.beforeCut) {
        throw badRequest("not_a_cut", `Edit "${edit.label}" is not a cut; use adjust_edit for non-cut edits.`);
      }
      try {
        const res = adjustAppliedCut(
          ctx,
          user,
          projectId,
          thread.id,
          { changeId: edit.changeId, spot: edit.spot, label: edit.label, range: edit.range, at: edit.at, before: edit.beforeCut },
          body.removed,
          head,
          targetBranch,
          { allowBackgroundBranch: true },
        );
        return { action: "adjust_cut", branch: targetBranch, head: res.project.head, changeId: res.change.id, outcome: "adjusted" };
      } catch (err) {
        if (err instanceof HttpError && err.code === "needs_scarlet") {
          return {
            action: "adjust_cut",
            branch: targetBranch,
            head,
            needsManualEdit: true,
            reason: err.message,
            details: "This cut could not be adjusted directly by the engine. Read the timeline and revise it with timeline_propose instead.",
          };
        }
        throw err;
      }
    }

    case "adjust_edit": {
      const targetBranch = body.branch ?? defaultBranch;
      const { head, matched } = resolveLiveEdits(ctx, projectId, targetBranch, [{ changeId: body.changeId, spot: body.spot, threadId: body.threadId }], { skipBefore: true });
      const { thread, edit } = matched[0]!;
      if (!head) throw conflict("no_timeline", "This mix has no timeline yet.");
      if (edit.beforeCut || edit.range.end <= edit.range.start) {
        throw badRequest("not_a_ranged_edit", `Edit "${edit.label}" is a cut or point edit; use adjust_cut for cuts.`);
      }
      try {
        const res = adjustAppliedEdit(
          ctx,
          user,
          projectId,
          thread.id,
          { changeId: edit.changeId, spot: edit.spot, label: edit.label, range: edit.range, kind: edit.kind },
          body.nextRange,
          head,
          targetBranch,
          { allowBackgroundBranch: true },
        );
        return { action: "adjust_edit", branch: targetBranch, head: res.project.head, changeId: res.change.id, outcome: "adjusted" };
      } catch (err) {
        if (err instanceof HttpError && err.code === "needs_scarlet") {
          return {
            action: "adjust_edit",
            branch: targetBranch,
            head,
            needsManualEdit: true,
            reason: err.message,
            details: "This edit could not be adjusted directly by the engine. Read the timeline and revise it with timeline_propose instead.",
          };
        }
        throw err;
      }
    }

    case "approve_change": {
      const change = ctx.repos.changes.get(body.changeId);
      if (!change || change.projectId !== projectId) throw notFound(`change ${body.changeId}`);
      const targetBranch = changeBranch(ctx, change, body.branch ?? callerBranch ?? (change.taskId ? ctx.repos.tasks.get(change.taskId)?.context.branch : change.branch));
      const res = approveChange(ctx, user, change, {
        spots: body.spots,
        restoredCuts: body.restoredCuts,
        byTool: true,
        branch: targetBranch,
      });
      return {
        action: "approve_change",
        branch: res.project.branch,
        head: res.project.head,
        changeId: res.change.id,
        outcome: res.outcome,
        ...(res.reason && { reason: res.reason }),
      };
    }

    case "reject_change": {
      const change = ctx.repos.changes.get(body.changeId);
      if (!change || change.projectId !== projectId) throw notFound(`change ${body.changeId}`);
      const saved = rejectChange(ctx, user, change, body.reason);
      return { action: "reject_change", changeId: saved.id, outcome: saved.state };
    }

    case "unapprove_change": {
      const change = ctx.repos.changes.get(body.changeId);
      if (!change || change.projectId !== projectId) throw notFound(`change ${body.changeId}`);
      const res = unapproveChange(ctx, user, change, { branch: callerBranch ?? (change.taskId ? ctx.repos.tasks.get(change.taskId)?.context.branch : change.branch) });
      return {
        action: "unapprove_change",
        branch: res.project.branch ?? defaultBranch,
        head: res.project.head,
        changeId: res.change.id,
        outcome: res.change.state,
      };
    }

    case "reopen_change": {
      const change = ctx.repos.changes.get(body.changeId);
      if (!change || change.projectId !== projectId) throw notFound(`change ${body.changeId}`);
      const saved = reopenChange(ctx, user, change);
      return { action: "reopen_change", changeId: saved.id, outcome: saved.state };
    }

    case "decide_calls": {
      const change = ctx.repos.changes.get(body.changeId);
      if (!change || change.projectId !== projectId) throw notFound(`change ${body.changeId}`);
      const targetBranch = changeBranch(ctx, change, body.branch ?? callerBranch ?? (change.taskId ? ctx.repos.tasks.get(change.taskId)?.context.branch : change.branch));
      // Merge new decisions with any existing saved cutChoices so deciding one call doesn't erase others.
      const merged = new Map<number, "cut" | "keep">();
      for (const existing of change.cutChoices ?? []) merged.set(existing.index, existing.choice);
      for (const item of body.choices) merged.set(item.index, item.choice);
      const mergedList = [...merged.entries()].map(([index, choice]) => ({ index, choice }));

      let updated = saveCutChoices(ctx, user, change, {
        fromVersion: change.fromVersion,
        toVersion: change.toVersion,
        choices: mergedList,
        byTool: true,
        ...(body.applyWhenDone !== undefined && { applyWhenDone: body.applyWhenDone }),
      });

      let applied = updated.state === "approved";
      let head = resolveBranchHeader(ctx, projectId, targetBranch).head;
      const allTasks = ctx.repos.tasks.select("project_id = ?", [projectId], "created_at ASC, rowid ASC");
      const allChanges = ctx.repos.changes.select("project_id = ?", [projectId], "created_at ASC, rowid ASC");
      let remainingCalls = applied ? 0 : waitingCalls(updated, { changes: allChanges, tasks: allTasks });

      const waitingOnRevision = !applied && !!body.apply && remainingCalls === 0 && updated.state === "ready" && hasPendingCallRevision(ctx, updated);
      if (!applied && body.apply && remainingCalls === 0 && updated.state === "ready" && !waitingOnRevision) {
        const review = prepareCutReview(ctx, updated).review;
        if (!review) throw badRequest("cuts_unsupported", "This pass has no individual cuts to apply.");
        const approved = approveChange(ctx, user, updated, {
          restoredCuts: keptCuts(updated, review),
          byTool: true,
          branch: targetBranch,
        });
        updated = approved.change;
        applied = approved.change.state === "approved";
        head = approved.project.head;
        remainingCalls = applied ? 0 : waitingCalls(updated, { changes: allChanges, tasks: allTasks });
      }

      return {
        action: "decide_calls",
        branch: targetBranch,
        head,
        changeId: updated.id,
        applied,
        remainingCalls,
        outcome: applied ? "applied" : "saved",
        ...(waitingOnRevision && { reason: "Waiting on a cut revision before this pass can be applied." }),
      };
    }
  }
}
