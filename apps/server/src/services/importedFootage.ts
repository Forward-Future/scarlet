import { isThreadDone, PENDING_STATES, threadEditList, type ImportedMediaSummary, type ProposeChangeRequest, type Task, type Thread } from "@scarlet/shared";
import { clipRange, type Change, type Marker, type Project, type Timeline } from "@scarlet/timeline";
import type { Ctx } from "../context.js";
import { conflict } from "../errors.js";
import { todoMarkerOf } from "./changes/todoFill.js";
import { followUpInstruction } from "./taskPrompts.js";
import { createTask, saveTask } from "./tasks.js";
import { reviewTimelines } from "./timeline.js";

/** Use the time the file became usable, not when a transfer began or the editor chose the file. */
export function editorImportsSince(ctx: Ctx, projectId: string, since: string): ImportedMediaSummary[] {
  return ctx.db.prepare(`SELECT m.id, json_extract(m.json, '$.name') AS name, json_extract(m.json, '$.kind') AS kind,
      json_extract(m.json, '$.duration') AS duration
    FROM activity a JOIN media m ON m.id = json_extract(a.json, '$.data.mediaId') AND m.project_id = a.project_id
    WHERE a.project_id = ? AND a.created_at >= ? AND a.type = 'media.added' AND json_extract(a.json, '$.data.editorImport') = 1
      AND m.removed_at IS NULL AND m.status = 'ready' ORDER BY a.created_at, a.rowid`).all(projectId, since) as ImportedMediaSummary[];
}

type Header = Omit<Project, "media">;

function waitingForFiles(ctx: Ctx, project: Header) {
  if (!project.head || project.archived) return;
  const timeline = reviewTimelines(ctx, project.id)(project.head);
  const markers = timeline?.markers.filter(m => m.kind === "todo" && m.missingMedia && !m.resolved);
  if (!markers?.length || !timeline) return;
  // A late arrival may already have been placed by the active edit, even with other To dos still open.
  const placed = new Set<string>();
  for (const track of timeline.tracks) for (const clip of track.clips) {
    if (clip.kind === "media" && clip.enabled) placed.add(clip.mediaId);
  }
  return { markers, placed };
}

/** Use the same rows as review. A marker can still be on the timeline after its row was kept or replaced. */
function targets(ctx: Ctx, thread: Thread, markers: Marker[], changes: Change[]) {
  const waiting = new Map(markers.map(m => [m.id, m]));
  // Most conversations never asked for a file. Avoid reconstructing their edits on every import.
  if (!thread.changes.some(c => c.ops?.some(op => op.op === "addMarker" && waiting.has((op.marker as Marker)?.id)))) return [];
  const result = [];
  for (const edit of threadEditList(thread, undefined, changes)) {
    if (edit.rejected || (!edit.marker && !edit.decision?.todo)) continue;
    const { changeId, spot } = edit.decision?.todo ?? edit;
    const change = thread.changes.find(c => c.id === changeId);
    if (!change || change.state !== "approved" || change.approvedSpots || change.appliedReview) continue;
    const members = edit.decision?.members ?? [edit];
    if (members.some(ref => thread.changes.find(c => c.id === ref.changeId)?.kept?.some(k => k.spot === ref.spot))) continue;
    if (thread.tasks.some(t => PENDING_STATES.has(t.state) &&
        members.some(ref => t.context.changeId === ref.changeId && t.context.editIndex === ref.spot))) continue;
    const id = todoMarkerOf(ctx, change, spot);
    const marker = id && waiting.get(id);
    if (marker) result.push({ markerId: marker.id, time: marker.time, end: marker.end, text: marker.text, changeId, spot });
  }
  return result;
}

function brief(files: ImportedMediaSummary[], todos: ReturnType<typeof targets>) {
  return [
    "Scarlet is continuing this request because the editor imported files. Consider only the listed open To dos against the new files and the current video.",
    "If a file supplies what was requested, place it where it belongs and resolve its marker in the same save. For each match, include a timelineEdits entry with replaces set to that To do’s changeId and spot, and a check identifying the source for Needs review. Respect later decisions and avoid duplicating footage already in place. Leave unmatched or uncertain To dos open. No other work.",
    "New files: " + JSON.stringify(files.map(({ id, name, kind, duration }) => ({ mediaId: id, name, kind, duration }))),
    "Open To dos: " + JSON.stringify(todos),
  ].join("\n");
}

/** A busy request gets the files on tool results first. Re-read its open markers on completion, including any it
 * only left after the import. Multiple files reaching a waiting request share one turn. */
export function reconsiderImports(ctx: Ctx, projectId: string, arrival: ImportedMediaSummary | Task) {
  const finished = "context" in arrival ? arrival : undefined;
  if (finished && (!finished.startedAt || finished.needsTranscripts?.length || finished.context.evidenceOnly)) return;
  try {
    ctx.db.savepoint(() => {
      const files = "context" in arrival ? editorImportsSince(ctx, projectId, arrival.startedAt!) : [arrival];
      if (!files.length) return;
      const project = ctx.repos.projects.header(projectId);
      if (!project || project.editingPaused || (finished && finished.context.branch !== project.branch)) return;
      const waiting = waitingForFiles(ctx, project);
      if (!waiting) return;
      const { markers, placed } = waiting;
      const threads = ctx.repos.projects.threads(projectId, project.branch);
      const changes = threads.flatMap(t => t.changes);
      for (const thread of threads) {
        if (finished && thread.id !== (finished.context.threadId ?? finished.id)) continue;
        if (thread.question || isThreadDone(thread, project.completedThreads)) continue;
        if (thread.tasks.some(t => t.state === "claimed" || t.state === "running" || t.state === "waiting_for_user")) continue;
        const owner = thread.tasks.findLast(t => t.createdBy.type === "human" && !t.context.evidenceOnly && !t.context.sample);
        if (!owner || owner.state !== "done" || owner.needsTranscripts?.length || owner.agent === "api") continue;
        const pending = thread.tasks.find(t => t.context.mediaFollowUp && t.state === "queued" && !t.startedAt);
        const seen = new Set(thread.tasks.flatMap(t => t.context.mediaFollowUp?.mediaIds ?? []));
        const fresh = files.filter(f => !seen.has(f.id) && !placed.has(f.id));
        if (!fresh.length) continue;
        const todos = targets(ctx, thread, markers, changes);
        if (!todos.length) continue;
        const mediaIds = [...(pending?.context.mediaFollowUp?.mediaIds ?? []), ...fresh.map(f => f.id)];
        const mediaFollowUp = { mediaIds, markerIds: todos.map(t => t.markerId) };
        if (pending) {
          saveTask(ctx, { ...pending, context: { ...pending.context, mediaFollowUp } });
          continue;
        }
        const choice = owner.context.projectChoiceAtDispatch;
        const run = project.chatModel ?? (choice?.agent ? choice : owner);
        if (!run.agent || run.agent === "api") continue;
        createTask(ctx, {
          projectId, kind: "edit", agent: run.agent, model: run.model, effort: run.effort, serviceTier: run.serviceTier,
          instruction: "Check new footage for open To dos", createdBy: { type: "scarlet", name: "Scarlet" }, wordsRead: true,
          context: {
            threadId: thread.id, branch: project.branch, branchId: project.branchId, mediaFollowUp,
            skillIds: owner.context.skillIds, styleGuideIds: owner.context.styleGuideIds, fromLinkedComputer: owner.context.fromLinkedComputer,
            reviewAllCuts: owner.context.reviewAllCuts, dialogueOperation: "none",
          },
        });
      }
    });
  } catch (err) {
    // An unavailable request history must never turn a successful import or save into a failure.
    ctx.log(`[import] Could not revisit missing footage in ${projectId}: ${err}`);
  }
}

/** The editor may have supplied the footage by hand, dismissed the row, or removed a file while this was queued. */
function currentScope(ctx: Ctx, task: Task) {
  const scope = task.context.mediaFollowUp!;
  const project = ctx.repos.projects.header(task.projectId);
  if (!project || project.branch !== task.context.branch || project.branchId !== task.context.branchId) return;
  const waiting = waitingForFiles(ctx, project);
  if (!waiting) return;
  const markers = waiting.markers.filter(m => scope.markerIds.includes(m.id));
  if (!markers.length) return;
  const threads = ctx.repos.projects.threads(project.id, project.branch);
  const thread = threads.find(t => t.id === task.context.threadId);
  if (!thread) return;
  const todos = targets(ctx, thread, markers, threads.flatMap(t => t.changes));
  const files: ImportedMediaSummary[] = scope.mediaIds.flatMap(id => {
    if (waiting.placed.has(id)) return [];
    const asset = ctx.repos.projects.getMedia(id);
    return asset?.projectId === project.id && asset.status === "ready" ? [asset] : [];
  });
  // Another file can arrive on a tool result while this very follow-up is working.
  if (task.startedAt) files.push(...editorImportsSince(ctx, task.projectId, task.startedAt).filter(f => !scope.mediaIds.includes(f.id) && !waiting.placed.has(f.id)));
  if (todos.length && files.length) return { project, thread, todos, files };
}

export function prepareMediaFollowUp(ctx: Ctx, task: Task): Task | undefined {
  const scope = currentScope(ctx, task);
  if (!scope) return;
  const { project, thread, todos, files } = scope;
  const asked = brief(files, todos);
  return { ...task, instruction: followUpInstruction(ctx, project.id, thread.id, asked, task.id),
    context: { ...task.context, message: task.instruction, asked, version: project.head ?? undefined,
      mediaFollowUp: { markerIds: todos.map(t => t.markerId), mediaIds: files.map(f => f.id) } } };
}

/** A Keep can settle the row without changing the version. Check it again under the save lock. */
export function guardMediaFollowUp(ctx: Ctx, task: Task, before: Timeline, after: Timeline, edits: ProposeChangeRequest["timelineEdits"]) {
  const scope = currentScope(ctx, task);
  if (!scope || task.createdBy.type !== "scarlet" || scope.project.head !== before.version)
    throw conflict("todo_changed", "The video or the missing footage request changed. Check which To dos still need footage before saving.");
  const open = new Set(after.markers.filter(m => m.kind === "todo" && !m.resolved).map(m => m.id));
  const settled = before.markers.filter(m => m.kind === "todo" && !m.resolved && !open.has(m.id));
  if (!settled.length || settled.some(m => !scope.todos.some(t => t.markerId === m.id)))
    throw conflict("todo_changed", "Resolve only the listed, still open missing footage markers in the same save that places the footage.");
  const filled = scope.todos.filter(t => settled.some(m => m.id === t.markerId));
  const matches = (todo: typeof filled[number], ref?: { changeId: string; spot: number }) =>
    todo.changeId === ref?.changeId && todo.spot === ref.spot;
  if (edits?.some(({ replaces }) => replaces && !filled.some(t => matches(t, replaces))))
    throw conflict("todo_changed", "Only replace the open To dos filled by this save.");
  const imports = new Set(scope.files.map(f => f.id));
  const placements = after.tracks.flatMap(track => track.clips.flatMap(c =>
    c.kind === "media" && c.enabled && imports.has(c.mediaId) ? [clipRange(c)] : []));
  for (const todo of filled) {
    const edit = edits?.find(e => matches(todo, e.replaces));
    if (!edit?.check?.trim())
      throw conflict("todo_changed", "Give each match a timelineEdits entry with replaces and a check identifying the source for Needs review.");
    if (!placements.some(p => p.start < edit.range.end && edit.range.start < p.end))
      throw conflict("todo_changed", "Leave the To do open until the new footage is in the video at the named edit.");
  }
}
