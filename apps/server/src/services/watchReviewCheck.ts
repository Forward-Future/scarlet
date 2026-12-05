import type { WatchReviewCheckContext } from "@scarlet/mcp/prompt";
import { editFlagGroup, FlagEditRequest, isProjectEditTask, namedTimelineEdits, requestText, threadTimeline, type Task } from "@scarlet/shared";
import { makeTimeMap, newId, timelineDuration, type Marker } from "@scarlet/timeline";
import { z } from "zod/v3";
import type { Ctx } from "../context.js";
import { HttpError } from "../errors.js";
import { resolveBranchHeader, resolveBranchProject } from "./branches.js";
import { flagEdit } from "./changes/editReviews.js";
import { persistProposal } from "./changes/propose.js";
import { heardAnswer } from "./listening.js";
import { runAttemptIds, runRoot } from "./runAttempts.js";
import { createTask } from "./tasks.js";
import { resolveTimeline } from "./timeline.js";

const seconds = (n: number) => +n.toFixed(3);

/** Completed edit watch-throughs (not raw-source watches) requested by this run, its earlier attempts, or its hand-offs. */
export function editWatchIdsFor(ctx: Ctx, task: Task): string[] {
  const attempts = runAttemptIds(task.projectId, runRoot(task));
  const handOffs = ctx.repos.tasks.select(
    `project_id = ? AND kind = 'hand_off' AND json_extract(json, '$.context.checksTaskId') IN (${attempts.sql})`,
    [task.projectId, ...attempts.params],
  );
  const askers = [...attempts.params, ...handOffs.map(h => h.id)];
  const placeholders = askers.map(() => "?").join(", ");
  const watches = ctx.repos.tasks.select(
    `project_id = ? AND kind = 'listen_check' AND state = 'done' AND json_extract(json, '$.context.checksTaskId') IN (${placeholders})`,
    [task.projectId, ...askers],
    "created_at ASC, rowid ASC",
  );
  return watches
    .filter(w => Boolean(w.context.watchCheck?.version) && "answer" in heardAnswer(w.summary))
    .map(w => w.id);
}

function start(ctx: Ctx, task: Task, watchCheckIds: string[], again = false) {
  if (task.agent === "api" || task.createdBy.type !== "human" || task.needsTranscripts?.length || !watchCheckIds.length) return;
  const project = resolveBranchHeader(ctx, task.projectId, task.context.branch, task.context.branchId);
  if (!project.head) return;
  createTask(ctx, {
    projectId: task.projectId,
    kind: "watch_review_check",
    agent: task.agent,
    model: task.model,
    fast: task.fast,
    instruction: "Check watch-through findings against the finished edit. Return unfixed, unflagged problems as JSON.",
    context: {
      checksTaskId: task.id,
      watchCheckIds,
      branch: project.branch,
      branchId: project.branchId,
      version: project.head,
      ...(again && { recheckingWatchReview: true }),
    },
    createdBy: { type: "scarlet", name: "Scarlet" },
  });
}

function request(ctx: Ctx, check: Task) {
  const task = ctx.repos.tasks.get(check.context.checksTaskId ?? "");
  if (!task || task.projectId !== check.projectId || !isProjectEditTask(task) || task.state !== "done") {
    throw new Error("Missing completed request");
  }
  return task;
}

export function watchReviewCheckContext(ctx: Ctx, check: Task): WatchReviewCheckContext {
  const task = request(ctx, check);
  const project = resolveBranchProject(ctx, task.projectId, check.context.branch ?? task.context.branch);
  const head = resolveTimeline(ctx, project, check.context.version);
  const read = (version: string) => ctx.repos.versions.get(task.projectId, version)?.timeline;
  const branch = project.branch ?? "main";
  const allThreads = ctx.repos.projects.threads(task.projectId);
  const branchOf = (thread: (typeof allThreads)[number]) =>
    thread.tasks.find(t => t.kind !== "transcribe")?.context.branch ?? "main";
  const threads = allThreads.filter(t => branchOf(t) === branch);
  const projectChanges = threads.flatMap(t => t.changes);
  const approvedChanges = projectChanges.filter(c => c.state === "approved");
  const scope = threads.filter(t => t.changes.some(c => c.state === "approved"));
  const links = scope.length ? ctx.repos.versions.links(task.projectId) : [];

  const watches: WatchReviewCheckContext["watches"] = [];
  for (const id of check.context.watchCheckIds ?? []) {
    const w = ctx.repos.tasks.get(id);
    const wc = w?.context.watchCheck;
    if (!w || w.projectId !== task.projectId || !wc?.version) continue;
    const heard = heardAnswer(w.summary);
    if (!("answer" in heard)) continue;
    const watchedTl = read(wc.version);
    const map = watchedTl ? makeTimeMap(watchedTl, head, project.settings.fps) : undefined;
    const mappedFrom = map ? map(wc.from, "right") ?? map(wc.from, "left") : null;
    const mappedTo = map ? map(wc.to, "left") ?? map(wc.to, "right") : null;
    const after = approvedChanges
      .filter(c => (c.createdAt ?? "") >= (w.createdAt ?? "") && c.toVersion !== wc.version)
      .slice(-30)
      .map(c => ({
        changeId: c.id,
        description: c.description,
        ranges: c.ranges.map(r => ({ start: seconds(r.start), end: seconds(r.end) })),
      }));
    watches.push({
      id: w.id,
      watchedVersion: wc.version,
      from: seconds(wc.from),
      to: seconds(wc.to),
      mappedFrom: mappedFrom === null ? null : seconds(mappedFrom),
      mappedTo: mappedTo === null ? null : seconds(mappedTo),
      question: wc.question,
      seen: heard.answer,
      editsAfterWatch: after,
    });
  }

  const changeById = new Map(approvedChanges.map(c => [c.id, c]));
  const appliedEdits: WatchReviewCheckContext["appliedEdits"] = scope
    .flatMap(thread =>
      threadTimeline({ ...thread, flagged: undefined }, head, links, read, project.settings.fps, project.media, projectChanges)
        .filter(e => !e.elsewhere),
    )
    .map(edit => {
      const change = changeById.get(edit.changeId);
      const named = change ? namedTimelineEdits(change)?.[edit.spot] ?? change.timelineEdits?.[edit.spot] : undefined;
      const group = change ? editFlagGroup(change, edit.spot, () => true) : { flags: [], kept: false };
      const kept = Boolean(change?.kept?.some(k => k.spot === edit.spot));
      const checks: string[] = [];
      if (named?.check && !kept) checks.push(named.check);
      if (!group.kept) for (const f of group.flags) checks.push(f.check);
      return {
        changeId: edit.changeId,
        spot: edit.spot,
        label: edit.label,
        range: { start: seconds(edit.range.start), end: seconds(edit.range.end) },
        ...(edit.at !== undefined && { at: seconds(edit.at) }),
        needsReview: checks.length > 0,
        ...(checks.length > 0 && { checks }),
      };
    })
    .sort((a, b) => a.range.start - b.range.start || a.range.end - b.range.end);

  const root = ctx.repos.tasks.get(runRoot(task)) ?? task;
  return {
    asked: requestText(root),
    version: head.version,
    duration: seconds(timelineDuration(head)),
    watches,
    appliedEdits,
    todos: head.markers.filter(m => m.kind === "todo").map(({ id, time, text, resolved }) => ({ id, time: seconds(time), text, resolved })),
  };
}

const Finding = z.object({
  start: z.number().finite().min(0),
  end: z.number().finite().min(0).optional(),
  changeId: z.string().trim().min(1).optional(),
  spot: z.number().int().nonnegative().optional(),
  check: z.string().trim().min(1).max(600),
});

function parseFindings(summary: string | null): z.infer<typeof Finding>[] | null {
  try {
    const cleaned = (summary ?? "").trim().replace(/^`{3}(?:json)?\s*|\s*`{3}$/gi, "");
    const value: unknown = JSON.parse(cleaned);
    if (!Array.isArray(value)) return null;
    const out: z.infer<typeof Finding>[] = [];
    for (const item of value) {
      const parsed = Finding.safeParse(item);
      if (parsed.success) out.push(parsed.data);
    }
    return out;
  } catch {
    return null;
  }
}

function finish(ctx: Ctx, check: Task) {
  const task = request(ctx, check);
  const project = resolveBranchHeader(ctx, task.projectId, check.context.branch, check.context.branchId);
  if (!project.head || task.retryTaskId) return;
  const retry = () => {
    if (!check.context.recheckingWatchReview) start(ctx, task, check.context.watchCheckIds ?? [], true);
  };
  if (project.head !== check.context.version) return retry();
  const findings = parseFindings(check.summary);
  if (findings === null) {
    ctx.log(`[watch-review] unreadable check output for ${task.id}`);
    return retry();
  }
  if (!findings.length) return;

  const head = resolveTimeline(ctx, project, project.head);
  const duration = timelineDuration(head);
  const existingTodos = head.markers.filter(m => m.kind === "todo");
  const user = (task.createdBy.id && ctx.repos.users.get(task.createdBy.id)) || ctx.repos.users.primary() || { id: "editor", name: task.createdBy.name };

  let flaggedCount = 0;
  const fallbackMarkers: Marker[] = [];
  ctx.db.transaction(() => {
    const current = resolveBranchHeader(ctx, task.projectId, check.context.branch, check.context.branchId);
    if (current.head !== project.head) return retry();

    for (const item of findings) {
      const startTime = Math.max(0, Math.min(duration, item.start));
      const endTime = Math.max(startTime, Math.min(duration, item.end ?? startTime));
      const range = { start: seconds(startTime), end: seconds(endTime) };
      let flagged = false;
      if (item.changeId !== undefined && item.spot !== undefined) {
        try {
          flagEdit(ctx, task.projectId, task, FlagEditRequest.parse({
            changeId: item.changeId,
            spot: item.spot,
            range,
            version: project.head,
            check: item.check,
          }));
          flagged = true;
          flaggedCount++;
        } catch (error) {
          if (!(error instanceof HttpError)) throw error;
        }
      }
      if (!flagged) {
        try {
          flagEdit(ctx, task.projectId, task, FlagEditRequest.parse({
            range,
            version: project.head,
            check: item.check,
          }));
          flagged = true;
          flaggedCount++;
        } catch (error) {
          if (!(error instanceof HttpError)) throw error;
        }
      }
      if (!flagged) {
        const dup = [...existingTodos, ...fallbackMarkers].some(
          m => m.text === item.check && Math.abs(m.time - range.start) < 0.5,
        );
        if (!dup) {
          fallbackMarkers.push({ id: newId("mk"), kind: "todo", text: item.check, time: range.start, resolved: false });
        }
      }
    }

    if (fallbackMarkers.length) {
      persistProposal(ctx, user, task.projectId, {
        taskId: task.id,
        fromVersion: project.head!,
        intent: "requested",
        description: "Flagged unfixed watch-through findings",
        author: { type: "agent", name: check.agent, id: check.agent, model: check.model },
        ops: fallbackMarkers.map(marker => ({ op: "addMarker", marker })),
        skipRender: true,
      }, undefined, undefined, { fold: true });
    }
  }, "immediate")();

  if (flaggedCount || fallbackMarkers.length) {
    ctx.log(`[watch-review] ${task.id}: flagged ${flaggedCount} edit${flaggedCount === 1 ? "" : "s"}, added ${fallbackMarkers.length} To do${fallbackMarkers.length === 1 ? "" : "s"}`);
  }
}

/** Runs after a finished edit with completed edit watch-throughs. A failure never rolls back the editor's work. */
export function checkWatchReviews(ctx: Ctx, task: Task) {
  try {
    if (task.kind === "watch_review_check" && task.state === "failed" && task.interrupted && !task.context.recheckingWatchReview) {
      return start(ctx, request(ctx, task), task.context.watchCheckIds ?? [], true);
    }
    if (task.state !== "done") return;
    if (isProjectEditTask(task)) {
      const watchIds = editWatchIdsFor(ctx, task);
      if (watchIds.length) start(ctx, task, watchIds);
    } else if (task.kind === "watch_review_check") {
      finish(ctx, task);
    }
  } catch (error) {
    ctx.log(`[watch-review] couldn't check ${task.id}: ${error}`);
  }
}
