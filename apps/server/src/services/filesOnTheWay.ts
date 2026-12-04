import type { FilesOnTheWay } from "@scarlet/shared";
import type { Ctx } from "../context.js";

/** Files chosen on another of the editor's computers for this project that haven't all arrived, one entry a send. */
export function filesOnTheWay(ctx: Ctx, projectId: string): FilesOnTheWay[] {
  return ctx.db.prepare("SELECT since, sent, total FROM files_on_the_way WHERE project_id = ? ORDER BY since").all(projectId) as FilesOnTheWay[];
}

/** When the editor chose a file that came from another computer, by this one's clock, however long it took to arrive. */
export function chosenAt(ctx: Ctx, projectId: string, importId: string | undefined): string | undefined {
  if (!importId) return undefined;
  return (ctx.db.prepare(`SELECT since FROM files_on_the_way WHERE project_id = ?
    AND EXISTS (SELECT 1 FROM json_each(imports) WHERE value = ?)`).get(projectId, importId) as { since: string } | undefined)?.since;
}
