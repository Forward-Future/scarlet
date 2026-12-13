import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, realpath, rm } from "node:fs/promises";
import { extname, join } from "node:path";
import type { Ctx } from "../context.js";
import { cloneSharedVideo } from "./steadyCopy.js";

/** The helper can read the file's metadata without asking macOS to open Movies for data.
 * The caller must recheck the original selection before using the snapshot. */
export async function videoSnapshot(ctx: Ctx, source: string, size: number, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const tmp = await realpath(ctx.paths.tmp).catch(() => undefined);
  if (!tmp || tmp !== join(await realpath(ctx.paths.root), "tmp")) return;
  const dir = join(tmp, "folder-video-" + randomUUID());
  const path = join(dir, "video" + extname(source));
  const release = () => rm(dir, { recursive: true, force: true }).catch(() => {
    ctx.log("[media] couldn’t remove a temporary video snapshot");
  });
  try { await mkdir(dir, { mode: 0o700 }); } catch { return; }
  let ready = false;
  try {
    if (!await cloneSharedVideo(source, path, signal)) return;
    const info = await lstat(path);
    if (!info.isFile() || info.size !== size) return;
    const file = await open(path, "r");
    await file.close();
    signal?.throwIfAborted();
    ready = true;
    return { path, release };
  } catch {
    signal?.throwIfAborted();
    // A volume that cannot clone may still allow ordinary reads.
    return;
  } finally {
    if (!ready) await release();
  }
}
