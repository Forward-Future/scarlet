import { stat } from "node:fs/promises";
import { mediaFilePath, resolveMediaFileAsync } from "@scarlet/render";
import type { LibraryMediaFile, LibraryMediaProject } from "@scarlet/shared";
import type { Ctx } from "../context.js";
import { fromLinkedComputer } from "../devices/origin.js";

/**
 * Every file the editor added to their projects on this computer, project by project, newest project first (as the
 * Projects list orders them). Graphics and anything else Scarlet made itself are left out. Each file is looked for
 * on disk, so its size is real and one that went missing says so. Where a file is stays on this computer: another of
 * the editor's computers is told its name, size and length, not its path.
 */
export async function libraryMedia(ctx: Ctx): Promise<LibraryMediaProject[]> {
  const local = !fromLinkedComputer();
  const rows = ctx.db.prepare("SELECT id, name, updated_at AS updatedAt FROM projects WHERE deleted_at IS NULL ORDER BY updated_at DESC, id")
    .all() as { id: string; name: string; updatedAt: string }[];
  return Promise.all(rows.map(async row => {
    const root = ctx.paths.media(row.id);
    const assets = ctx.repos.projects.listMedia(row.id)
      .filter(m => m.kind !== "graphic" && (!m.provenance || m.provenance.by === "human"));
    const files = await Promise.all(assets.map(async (m): Promise<LibraryMediaFile> => {
      const found = await resolveMediaFileAsync(root, m);
      const size = found ? await stat(found).then(s => s.size, () => undefined) : undefined;
      return {
        id: m.id,
        name: m.name,
        kind: m.kind as LibraryMediaFile["kind"],
        ...(m.duration !== undefined && m.kind !== "image" && { duration: m.duration }),
        ...(size !== undefined && { size }),
        ...(m.addedAt && { addedAt: m.addedAt }),
        storage: m.storage === "linked" ? "linked" : "library",
        ...(!found && { missing: true }),
        ...(local && { file: found ?? mediaFilePath(root, m) }),
      };
    }));
    return { id: row.id, name: row.name, updatedAt: row.updatedAt, files };
  }));
}
