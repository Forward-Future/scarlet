import type { FilesOnTheWay } from "@scarlet/shared";
import type { Ctx } from "../context.js";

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

/** A linked selection can arrive from several computers. Match it once the last transfer finishes or is cancelled. */
export function awaitingVideoFormat(ctx: Ctx, projectId: string) {
  return !!ctx.db.prepare("SELECT 1 FROM files_on_the_way WHERE project_id = ? AND match_format = 1 LIMIT 1").get(projectId);
}
