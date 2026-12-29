import { taskDialogueOperation, type Task, ATTEMPT_HEADER, TASK_HEADER, type TaskAttempt } from "@scarlet/shared";
import type { Ctx } from "../context.js";
import { badRequest, conflict, forbidden } from "../errors.js";

export function requestAttempt(request: Request): TaskAttempt | undefined {
  const taskId = request.headers.get(TASK_HEADER);
  const startedAt = request.headers.get(ATTEMPT_HEADER);
  return taskId === null && startedAt === null ? undefined : { taskId: taskId ?? "", startedAt: startedAt ?? undefined };
}

/** Check inside the transaction that publishes the write. A requeued task retains its previous start until reclaimed. */
export function requireActiveAttempt(ctx: Ctx, attempt: TaskAttempt | undefined, projectId: string, taskId?: string) {
  if (!attempt && !taskId) return;
  const task = ctx.repos.tasks.get(taskId ?? attempt!.taskId);
  if (!task || task.projectId !== projectId) throw badRequest("invalid_task", "Task must belong to this project.");
  if (!attempt?.startedAt || task.id !== attempt.taskId || task.pendingHandOffs ||
      task.startedAt !== attempt.startedAt || (task.state !== "claimed" && task.state !== "running")) {
    throw conflict("inactive_task_attempt", "This run is no longer active. Continue from the editor's current request.");
  }
  return task;
}

// Some inspections accept a request body. Restrict everything else at the HTTP boundary,
// including editor routes that do not need an attempt to change the project.
const inspectionPosts = new Set([
  "contact-sheet", "timeline-pictures", "timeline-text", "timeline-edges", "picture-text", "picture-activity", "source-audio",
  "edit-audio", "sound-picture", "watch-clip", "web-captures", "web-search", "documents/read", "dialogue-verbatim",
]);
const reportPosts = new Set(["events", "usage", "tool-diagnostic", "complete"]);

export function requireEvidenceRequest(method: string, path: string, projectId: string, taskId: string) {
  if (method === "GET" || method === "HEAD") return;
  if (method === "POST") {
    const project = `/api/projects/${encodeURIComponent(projectId)}/`;
    if (path.startsWith(project)) {
      const route = path.slice(project.length);
      if (inspectionPosts.has(route) || /^media\/[^/]+\/other-input$/.test(route)) return;
    }
    // Reading a library attachment uses its guide and asset IDs instead of a project route.
    if (/^\/api\/style-guides\/[^/]+\/assets\/[^/]+\/read$/.test(path)) return;
    for (const prefix of [project, "/api/"]) {
      const own = prefix + `tasks/${encodeURIComponent(taskId)}/`;
      if (path.startsWith(own) && reportPosts.has(path.slice(own.length))) return;
    }
  }
  throw forbidden("This task collects evidence and the project is read-only.");
}

export function requireWritableTask(task: Task | undefined) {
  if (task?.context.evidenceOnly) throw forbidden("This task collects evidence and the project is read-only.");
}

/** A skill authoring or learning task may write through its own skill route only. */
export function requireProjectEditAttempt(ctx: Ctx, attempt: TaskAttempt | undefined, projectId: string, taskId?: string) {
  const task = requireActiveAttempt(ctx, attempt, projectId, taskId);
  requireWritableTask(task);
  if (task?.kind === "skill_from_change" || task?.kind === "skill_edit" || task?.kind === "learning_check") {
    throw forbidden("This task works on skills and cannot change the project.");
  }
  if (task?.kind === "style_guide_edit") {
    throw forbidden("This task works on a style guide and cannot change the project.");
  }
  if (task?.kind === "learn_from_video") {
    throw forbidden("This task works in Learn mode and cannot change the project.");
  }
  if (task?.kind === "area_check") {
    throw forbidden("This task says what of a recording viewers may see and cannot change the project.");
  }
  if (task?.kind === "layer_check" || task?.kind === "layout_check" || task?.kind === "instruction_check" || task?.kind === "watch_review_check") {
    throw forbidden("This task reads a request and cannot change the project.");
  }
  if (task?.kind === "listen_check") {
    throw forbidden("This task hears a passage for another request and cannot change the project.");
  }
  if (task?.kind === "image_generate") {
    throw forbidden("This task generates an image for another request and cannot change the project.");
  }
  return task;
}

/** For what is recorded as the editor's own decision. A final review's repair changes the video only by saving an edit, which is held to its passages. */
export function requireDecisionAttempt(ctx: Ctx, attempt: TaskAttempt | undefined, projectId: string) {
  const task = requireProjectEditAttempt(ctx, attempt, projectId);
  if (task?.context.reviewRepair) {
    throw badRequest("cut_scope", "A final review repair leaves what the editor decided and earlier versions as they are. Save its fix as an edit.");
  }
}

/** Local pause work can prepare source measurements and address the notes that requested it. */
function requireLocalPauseTarget(task: Task | undefined, noteId?: string) {
  if (task && taskDialogueOperation(task) === "local-pauses" && !(noteId && task.context.noteIds?.includes(noteId)))
    throw badRequest("local_pauses", "This request only tightens local pauses.");
}

/** Combined guard for routes that both forbid skill/area tasks and restrict local-pause tasks. */
export function requireProjectLocalPauseTarget(
  ctx: Ctx,
  attempt: TaskAttempt | undefined,
  projectId: string,
  noteId?: string,
) {
  const task = requireProjectEditAttempt(ctx, attempt, projectId);
  requireLocalPauseTarget(task, noteId);
  return task;
}
