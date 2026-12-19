import { constants, existsSync, type BigIntStats } from "node:fs";
import { copyFile, lstat, open, unlink, type FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { randomUUID } from "node:crypto";
import { fileInDirectoryAsync } from "@scarlet/render";
import type { Render } from "@scarlet/shared";
import { handoffFileNames } from "@scarlet/timeline";
import { z } from "zod/v3";
import type { Ctx } from "../context.js";
import { HttpError, notFound } from "../errors.js";
import { serveOpenVideo } from "../files.js";
import { isOutOfDiskError } from "../services/diskSpace.js";
import { shortFileName } from "../services/fileName.js";
import { foldersInReach, makeFolder, takeName } from "../services/videoFolderAccess.js";
import { userFoldersFor } from "../services/videoFolders.js";
import { Id } from "./files.js";

type Saved = { path: string; downloadId?: string };
const savingHostExports = new WeakMap<Ctx, Map<string, Promise<Saved>>>();
const readFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

/** The folders exports go in: the system's own Movies or Videos folder, then the one in the home folder used before it was known. */
async function exportFolders(ctx: Ctx): Promise<string[]> {
  const env = ctx.options.env ?? process.env;
  // A finished video is worth waiting for while a drive that was asleep wakes up.
  const movies = env.SCARLET_EXPORTS_DIR ? [env.SCARLET_EXPORTS_DIR]
    : await foldersInReach(userFoldersFor(process.platform === "darwin" ? "Movies" : "Videos", env.HOME || env.USERPROFILE || homedir(), env), 10_000);
  return movies.map(folder => join(folder, "Scarlet Exports"));
}

function hostExportMap(ctx: Ctx): Map<string, Promise<Saved>> {
  let map = savingHostExports.get(ctx);
  if (!map) {
    map = new Map();
    savingHostExports.set(ctx, map);
  }
  return map;
}

/** What a saved video is known by, in the five parts earlier versions of Scarlet compare. Linux gives the files on a FAT or
 * exFAT drive new numbers each time it is connected, so a file on one has 0 for its number (`numbered` false). */
function stamp(info: BigIntStats, numbered: boolean) {
  return [info.dev, numbered ? info.ino : 0, info.size, info.mtimeNs, info.ctimeNs].join(":");
}

/** Whether this is still the file that was saved. Its changed time moves when it is opened or tagged, and its drive can
 * have another number each time it is connected, so only the file's own number, size and modified time have to match. */
function isSaved(info: BigIntStats, saved: string) {
  const [, ino, size, mtime] = saved.split(":");
  return info.isFile() && (ino === "0" || ino === String(info.ino)) && size === String(info.size) && mtime === String(info.mtimeNs);
}

/** Where a saved video is now, unless another file has taken its place or it is gone. */
async function findSaved(ctx: Ctx, saved: { name: string; stamp: string }): Promise<string | undefined> {
  for (const folder of await exportFolders(ctx)) {
    const path = join(folder, saved.name);
    const info = await lstat(path, { bigint: true }).catch(() => undefined);
    if (info && isSaved(info, saved.stamp)) return path;
  }
  return undefined;
}

function savedExport(ctx: Ctx, peer: string, owner: string) {
  return ctx.db.prepare(`SELECT e.render_id, e.name, e.stamp FROM linked_saved_exports e
    JOIN projects p ON p.id = e.project_id WHERE e.peer = ? AND e.owner = ? AND p.deleted_at IS NULL`)
    .get(peer, owner) as { render_id: string; name: string; stamp: string } | undefined;
}

/** Only the computer that requested this export may read the original published file. */
export async function downloadHostExport(ctx: Ctx, peer: string, owner: string, req: Request): Promise<Response> {
  const saved = savedExport(ctx, peer, owner);
  if (!saved || !/^[^/\\:]+\.mp4$/i.test(saved.name)) throw notFound("Exported video");
  const path = await findSaved(ctx, saved);
  if (!path) throw notFound("Exported video");
  let file: FileHandle | undefined;
  try {
    file = await open(path, readFlags);
    const info = await file.stat({ bigint: true });
    if (!isSaved(info, saved.stamp)) throw notFound("Exported video");
    return serveOpenVideo(req, file, Number(info.size));
  } catch {
    await file?.close().catch(() => {});
    throw notFound("Exported video");
  }
}

export async function saveOnDevice(ctx: Ctx, peer: string, input: unknown): Promise<Saved> {
  const body = z.object({ renderId: Id, owner: z.string().uuid() }).parse(input);
  // Different computers (or two exports) may share one cached render. Each gets its own saved copy.
  const key = JSON.stringify([peer, body.owner, body.renderId]);
  const inflight = hostExportMap(ctx).get(key);
  if (inflight) return inflight;
  const saved = savedExport(ctx, peer, body.owner);
  if (saved) {
    if (saved.render_id !== body.renderId) throw notFound("Finished device export");
    const path = await findSaved(ctx, saved);
    if (!path) throw notFound("Exported video");
    return { path, downloadId: body.owner };
  }
  const render = ctx.repos.renders.get(body.renderId);
  if (!render || render.state !== "done" || !render.path || render.export?.owner !== body.owner
      || render.export.deviceId !== peer || !render.export.onHost) throw notFound("Finished device export");
  // Older hosts recorded the path without the file's identity. Never grant new access based on that alone.
  if (render.export.savedPath && existsSync(render.export.savedPath)) {
    return { path: render.export.savedPath };
  }
  const job = (async () => {
    const source = await fileInDirectoryAsync(ctx.paths.renders(render.projectId), render.path!);
    if (!source) throw notFound("Rendered video");
    const folder = await makeFolder(await exportFolders(ctx));
    const asked = basename(render.export!.name).replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").replace(/\.mp4$/i, "");
    const short = shortFileName(asked + ".mp4").slice(0, -4) || "Scarlet";
    // Windows opens no file named after one of its devices, such as CON or AUX, whatever its ending.
    const name = process.platform === "win32" ? handoffFileNames([short])[0]! : short;
    const partial = join(folder, "." + randomUUID() + ".partial");
    let staged = false;
    try {
      await copyFile(source, partial, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
      staged = true;
      const original = await lstat(partial, { bigint: true });
      if (!original.isFile() || original.nlink !== 1n) throw notFound("Exported video");
      for (let n = 1; ; n++) {
        const path = join(folder, name + (n === 1 ? "" : " (" + n + ")") + ".mp4");
        const published = await publish(partial, path);
        if (!published) continue;
        staged = false;
        // Removing the staging link changes ctime. Check the original file survived publication first.
        const info = await lstat(path, { bigint: true });
        const linked = published === "linked";
        if (!info.isFile() || info.nlink !== 1n || info.dev !== original.dev || (linked && info.ino !== original.ino) ||
            info.size !== original.size || info.mtimeNs !== original.mtimeNs) throw notFound("Exported video");
        ctx.db.transaction(() => {
          ctx.db.prepare(`INSERT INTO linked_saved_exports(peer, owner, project_id, render_id, name, stamp)
            VALUES (?, ?, ?, ?, ?, ?)`).run(peer, body.owner, render.projectId, render.id, basename(path), stamp(info, linked));
          const current = ctx.repos.renders.get(render.id);
          if (current?.export?.owner === body.owner && current.export.deviceId === peer) {
            ctx.repos.renders.put({ ...current, export: { ...current.export, savedPath: path } });
          }
        }, "immediate")();
        return { path, downloadId: body.owner };
      }
    } finally {
      if (staged) await unlink(partial).catch(() => {});
    }
  })().catch(error => {
    // File operations include private paths in their errors. Only send guidance across the link.
    if (error instanceof HttpError) throw error;
    if (isOutOfDiskError(error)) throw new HttpError(507, "insufficient_space",
      "There isn’t enough free disk space on the project computer. Free up space there and try again.");
    throw new HttpError(500, "export_save_failed",
      "Couldn’t save the video. Check the Scarlet Exports folder on the project computer and try again.");
  }).finally(() => {
    hostExportMap(ctx).delete(key);
  });
  hostExportMap(ctx).set(key, job);
  return job;
}

/** Give the finished copy its name, or answer false when the name is taken. */
async function publish(partial: string, path: string): Promise<"linked" | "moved" | false> {
  const named = await takeName(partial, path);
  if (named === "linked") await unlink(partial);
  return named;
}

export function autoSaveHostRender(ctx: Ctx, render: Render | null | undefined): void {
  if (!render || render.state !== "done" || !render.path || !render.export?.onHost || !render.export.deviceId || render.export.savedPath) return;
  const { id, projectId } = render;
  const { deviceId, owner } = render.export;
  void ctx.track(
    saveOnDevice(ctx, deviceId, { renderId: id, owner }).then(
      () => { ctx.log(`[export] auto-saved host export ${id}`); },
      error => { if (!ctx.shutdown.aborted) ctx.log(`[export] auto-saving host export ${id} failed: ${error instanceof HttpError ? error.code : "unknown"}`); },
    ),
    projectId,
  );
}

/**
 * Reconcile any completed `onHost` exports that were not yet saved on the host computer at startup
 * (for example if the host restarted or the requesting laptop disconnected before saving finished).
 * Live completions are dispatched directly by `RenderQueue.finish()` without adding a bus listener.
 */
export function wireHostExportCompletion(ctx: Ctx): void {
  // Private to this host. Releasing the render or clearing its cache leaves the saved video available.
  ctx.db.exec(`CREATE TABLE IF NOT EXISTS linked_saved_exports (
    peer TEXT NOT NULL, owner TEXT NOT NULL, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    render_id TEXT NOT NULL, name TEXT NOT NULL, stamp TEXT NOT NULL, PRIMARY KEY(peer, owner)
  ) WITHOUT ROWID`);
  // Every export names its owner. Saying so finds them by index, without reading each finished preview as Scarlet starts.
  for (const render of ctx.repos.renders.select(
    `state = 'done' AND json_extract(json, '$.export.owner') IS NOT NULL
      AND json_extract(json, '$.export.onHost') = 1 AND json_extract(json, '$.export.savedPath') IS NULL`,
  )) {
    autoSaveHostRender(ctx, render);
  }
}

