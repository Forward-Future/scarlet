import { lstat, rm, utimes } from "node:fs/promises";
import { basename, join } from "node:path";
import type { Ctx } from "../context.js";
import { clip, logId } from "../logText.js";
import { errorMessage } from "../util.js";
import { cloneOrSteadyCopy } from "./steadyCopy.js";

/** What a finished preview copy held when it was made, so a copy of it can be checked byte for byte. */
export interface FinishedCopy { size: number; hash: string }
type Row = FinishedCopy & { project_id: string };

const gone = (error: unknown) => ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "");

/**
 * Fill `to` with the same recording's preview copy from another project. `name` holds the recording's full fingerprint
 * and how its colours, clock and sound are read, and `recipe` how it was encoded: both have to match. Only projects in
 * the library now are looked at, not ones in the trash, and nothing is kept for them: once a project is gone, so are its
 * copies. Undefined when there is none to trust, and the copy is made from the recording as ever.
 */
export async function takeFinishedCopy(ctx: Ctx, media: { id: string; duration?: number; projectId: string },
  name: string, recipe: string, to: string, signal: AbortSignal): Promise<FinishedCopy | undefined> {
  const started = performance.now();
  // A copy that turns out missing or damaged is forgotten, so a few are enough.
  const rows = ctx.db.prepare(`SELECT c.project_id, c.size, c.hash FROM finished_copies c JOIN projects p ON p.id = c.project_id
    WHERE c.name = ? AND c.recipe = ? AND c.project_id <> ? AND p.deleted_at IS NULL LIMIT 4`).all(name, recipe, media.projectId) as unknown as Row[];
  for (const { project_id, size, hash } of rows) {
    const forget = () => ctx.db.prepare("DELETE FROM finished_copies WHERE name = ? AND project_id = ? AND hash = ?").run(name, project_id, hash);
    const refuse = (reason: string) => ctx.log(`[media] proxy_reuse_refused media=${logId(media.id)} from=${logId(project_id)} reason=${reason}`);
    let taken = false;
    try {
      const from = join(ctx.paths.proxies(project_id), name);
      const info = await lstat(from);
      if (!info.isFile() || info.size !== size) { refuse("size"); forget(); continue; }
      // A clone where the drive can make one, whatever the size: it takes no room of its own, yet is its own file.
      await cloneOrSteadyCopy(from, to, signal, { smallBytes: 0 });
      // The very bytes the encoder finished with, and a movie as long as this recording.
      if (await ctx.render.hashFile(to, undefined, signal) !== hash) { refuse("changed"); forget(); continue; }
      const probe = await ctx.render.probeMedia(to, signal);
      if (probe.kind !== "video" || !media.duration || Math.abs((probe.duration ?? 0) - media.duration) > 1) { refuse("length"); continue; }
      // A cloned file keeps its original's times, and cleanup would take an old one for a copy nobody has played in days.
      const now = new Date();
      await utimes(to, now, now);
      signal.throwIfAborted();
      // Deleted meanwhile: nothing of it is carried on.
      if (!ctx.db.prepare("SELECT 1 FROM projects WHERE id = ? AND deleted_at IS NULL").get(project_id)) continue;
      taken = true;
      ctx.log(`[media] proxy_reused media=${logId(media.id)} project=${logId(media.projectId)} from=${logId(project_id)} bytes=${size} elapsed_ms=${Math.round(performance.now() - started)}`);
      return { size, hash };
    } catch (error) {
      signal.throwIfAborted();
      if (gone(error)) forget();
      else ctx.log(`[media] ${logId(media.id)} couldn’t take the preview copy in ${logId(project_id)}: ${clip(errorMessage(error))}`);
    } finally {
      if (!taken) await rm(to, { force: true }).catch(() => {});
    }
  }
}

/** Note a finished copy for the projects that come after. Never fails the copy: without a note, it just isn't shared. */
export async function rememberFinishedCopy(ctx: Ctx, projectId: string, file: string, recipe: string, signal: AbortSignal, known?: FinishedCopy): Promise<void> {
  try {
    const { size, hash } = known ?? { size: (await lstat(file)).size, hash: await ctx.render.hashFile(file, undefined, signal) };
    ctx.db.prepare("INSERT OR REPLACE INTO finished_copies (name, project_id, recipe, size, hash) VALUES (?, ?, ?, ?, ?)")
      .run(basename(file), projectId, recipe, size, hash);
  } catch (error) {
    if (!signal.aborted) ctx.log(`[media] couldn’t note a finished preview copy: ${clip(errorMessage(error))}`);
  }
}
