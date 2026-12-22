import { showAreaFindings } from "@scarlet/mcp";
import { isProjectEditTask, type Task } from "@scarlet/shared";
import { historyLineage } from "@scarlet/timeline";
import type { Ctx } from "../context.js";
import { errorMessage } from "../util.js";
import { resolveBranchHeader } from "./branches.js";
import { saveChange } from "./changes/common.js";
import { flagScreenAreas } from "./changes/flagScreenArea.js";
import { showArea } from "./showArea.js";
import { FINISHED_TASK } from "./tasks.js";

/**
 * Whether the run that made an edit, or the request it worked for, is still at work. It hears of a crop past its area
 * itself, on its next tool result, and can put it right: the editor hears only of one it leaves.
 */
function stillAtWork(ctx: Ctx, task: Task): boolean {
  if (!FINISHED_TASK.has(task.state)) return true;
  const parent = task.kind === "hand_off" && task.context.checksTaskId ? ctx.repos.tasks.get(task.context.checksTaskId) : undefined;
  return !!parent && !FINISHED_TASK.has(parent.state);
}

/** Recheck the crops a run left waiting for an area once it ends, however it ends. */
export function wireAreaReview(ctx: Ctx) {
  ctx.bus.on("ws", event => {
    if (event.type !== "task.updated" || !FINISHED_TASK.has(event.task.state) || !isProjectEditTask(event.task)) return;
    const waiting = ctx.repos.changes.select("project_id = ? AND state = 'approved' AND json_extract(json, '$.pendingAreaMedia') IS NOT NULL", [event.task.projectId]);
    if (waiting.length) reviewPendingAreas(ctx, event.task.projectId, [...new Set(waiting.flatMap(change => change.pendingAreaMedia ?? []))]);
  });
}

/**
 * A crop can go in before its area is known, or be approved after the area arrived.
 * Both writes wake this same check after commit. Only the originating edit can get a
 * warning. A late measurement never changes the editor's framing.
 */
export function reviewPendingAreas(ctx: Ctx, projectId: string, mediaIds: string[]) {
  for (const mediaId of mediaIds) {
    ctx.track(reviewRecording(ctx, projectId, mediaId).catch(error => {
      ctx.log(`[show-area] Couldn't recheck ${mediaId}: ${errorMessage(error)}`);
    }), projectId);
  }
}

async function reviewRecording(ctx: Ctx, projectId: string, mediaId: string) {
  const revision = () => ctx.db.prepare("SELECT json_group_array(json ORDER BY at) AS boxes FROM show_areas WHERE media_id = ?")
    .get(mediaId) as { boxes: string };
  const { boxes } = revision();
  if (boxes === "[]") return;
  const pending = ctx.repos.changes.select(
    "project_id = ? AND state = 'approved' AND EXISTS (SELECT 1 FROM json_each(changes.json, '$.pendingAreaMedia') WHERE value = ?)",
    [projectId, mediaId]);
  if (!pending.length) return;
  const media = ctx.repos.projects.getMedia(mediaId);
  if (media?.projectId !== projectId || media.kind !== "video") return;
  const state = await showArea(ctx, media, { waitMs: 240_000, awaitEdges: true });
  if (!state.done || ctx.projectSignal(projectId).aborted) return;
  for (const saved of pending) {
    try {
      ctx.db.transaction(() => {
        // No reads of the current timeline or review rows survive an await. A newer
        // correction to the areas schedules its own check with the new measurement.
        const change = ctx.repos.changes.get(saved.id);
        if (change?.state !== "approved" || !change.pendingAreaMedia?.includes(mediaId) ||
            change.appliedVersion !== saved.appliedVersion || boxes !== revision().boxes) return;
        const task = change.taskId && ctx.repos.tasks.get(change.taskId);
        if (!task || task.projectId !== projectId || stillAtWork(ctx, task)) return;
        const header = resolveBranchHeader(ctx, projectId, task.context.branch, task.context.branchId);
        if (!header.head) return;
        const version = change.appliedVersion ?? change.toVersion;
        const { lineage, undone } = historyLineage(ctx.repos.versions.links(projectId), header.head);
        if (!lineage.has(version) || undone.has(version)) return;
        const read = (id: string) => ctx.repos.versions.get(projectId, id)?.timeline;
        const applied = read(version), before = read(change.appliedOnto ?? change.fromVersion);
        const head = header.head === version ? applied : read(header.head);
        if (!applied || !before || !head) return;
        const project = ctx.repos.projects.withMedia(header);
        const result = showAreaFindings(before, head, project.media, project.settings, () => state, { mediaId, applied });
        const matched = flagScreenAreas(ctx, project, change, task, head, result.outside);
        if (!matched || result.noArea.length) return;
        // Reread to retain any flags saved above or other recordings still awaiting a look.
        const current = ctx.repos.changes.get(change.id)!;
        const left = current.pendingAreaMedia!.filter(id => id !== mediaId);
        saveChange(ctx, { ...current, pendingAreaMedia: left.length ? left : undefined });
      }, "immediate")();
    } catch (error) {
      ctx.log(`[show-area] Couldn't recheck edit ${saved.id}: ${errorMessage(error)}`);
    }
  }
}
