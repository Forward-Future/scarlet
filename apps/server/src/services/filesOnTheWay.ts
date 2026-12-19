import type { FilesOnTheWay } from "@scarlet/shared";
import { bestVideoFormat, hasInitialTimeline, ProjectSettings } from "@scarlet/timeline";
import type { Ctx } from "../context.js";
import { PROJECT_EDIT_KINDS } from "./tasks.js";

/** Files chosen on another of the editor's computers for this project that haven't all arrived, one entry a send. */
export function filesOnTheWay(ctx: Ctx, projectId: string): FilesOnTheWay[] {
  return ctx.db.prepare("SELECT since, sent, total FROM files_on_the_way WHERE project_id = ? " +
    "UNION ALL SELECT since, received, size FROM connector_imports WHERE project_id = ? AND state != 'failed' ORDER BY since").all(projectId, projectId) as FilesOnTheWay[];
}

/** When the editor chose a file that came from another computer, by this one's clock, however long it took to arrive. */
export function chosenAt(ctx: Ctx, projectId: string, importId: string | undefined): string | undefined {
  if (!importId) return undefined;
  return (ctx.db.prepare(`SELECT since FROM files_on_the_way WHERE project_id = ?
    AND EXISTS (SELECT 1 FROM json_each(imports) WHERE value = ?)
    UNION ALL SELECT since FROM connector_imports WHERE project_id = ? AND id = ?`).get(projectId, importId, projectId, importId) as { since: string } | undefined)?.since;
}

/**
 * A selection can arrive from several computers and Google Drive. Match it once the last transfer finishes or is
 * cancelled. A request already at work isn't kept waiting for that, since its first edit fixes the format.
 */
export function awaitingVideoFormat(ctx: Ctx, projectId: string) {
  return !!ctx.db.prepare("SELECT 1 FROM files_on_the_way WHERE project_id = ? AND match_format = 1 " +
    "UNION ALL SELECT 1 FROM connector_imports WHERE project_id = ? AND state != 'failed' LIMIT 1").get(projectId, projectId) &&
    !ctx.repos.tasks.count(`project_id = ? AND kind IN ${PROJECT_EDIT_KINDS} AND state IN ('claimed','running')`, [projectId]);
}

/**
 * Give a new project the best format among the videos that are in. The editor may have chosen a format or started
 * editing while the files were arriving.
 */
export function matchArrivedFormat(ctx: Ctx, projectId: string) {
  const projects = ctx.repos.projects;
  const current = projects.header(projectId);
  if (!current || projects.formatSet(projectId) || !hasInitialTimeline(current) ||
      JSON.stringify(current.settings) !== JSON.stringify(ProjectSettings.parse({}))) return;
  const settings = bestVideoFormat(projects.listMedia(projectId));
  if (!settings) return;
  const project = projects.update(projectId, { settings }, true);
  ctx.bus.publish({ type: "project.updated", projectId, project });
}
