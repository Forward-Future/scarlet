import { constants, existsSync } from "node:fs";
import { copyFile, link, mkdir, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { randomUUID } from "node:crypto";
import { fileInDirectoryAsync } from "@scarlet/render";
import type { Render } from "@scarlet/shared";
import { z } from "zod/v3";
import type { Ctx } from "../context.js";
import { notFound } from "../errors.js";
import { errorMessage } from "../util.js";
import { Id } from "./files.js";

const savingHostExports = new WeakMap<Ctx, Map<string, Promise<{ path: string }>>>();

function defaultMoviesDir(ctx: Ctx): string {
  const env = ctx.options.env ?? process.env;
  if (env.SCARLET_EXPORTS_DIR) return env.SCARLET_EXPORTS_DIR;
  const home = env.HOME || env.USERPROFILE || homedir();
  return join(home, process.platform === "darwin" ? "Movies" : "Videos");
}

function hostExportMap(ctx: Ctx): Map<string, Promise<{ path: string }>> {
  let map = savingHostExports.get(ctx);
  if (!map) {
    map = new Map();
    savingHostExports.set(ctx, map);
  }
  return map;
}

export async function saveOnDevice(ctx: Ctx, peer: string, input: unknown, movies = defaultMoviesDir(ctx)): Promise<{ path: string }> {
  const body = z.object({ renderId: Id, owner: z.string().uuid() }).parse(input);
  const render = ctx.repos.renders.get(body.renderId);
  if (!render || render.state !== "done" || !render.path || render.export?.owner !== body.owner
      || render.export.deviceId !== peer || !render.export.onHost) throw notFound("Finished device export");
  // Idempotent: if a previous attempt (or automatic host-side save) already saved this export, return its path.
  if (render.export.savedPath && existsSync(render.export.savedPath)) {
    return { path: render.export.savedPath };
  }
  const inflight = hostExportMap(ctx).get(render.id);
  if (inflight) return inflight;

  const job = (async () => {
    const source = await fileInDirectoryAsync(ctx.paths.renders(render.projectId), render.path!);
    if (!source) throw notFound("Rendered video");
    const folder = join(movies, "Scarlet Exports");
    await mkdir(folder, { recursive: true });
    const name = basename(render.export!.name).replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").slice(0, 160).replace(/\.mp4$/i, "") || "Scarlet";
    const partial = join(folder, "." + randomUUID() + ".partial");
    try {
      await copyFile(source, partial, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
      for (let n = 1; ; n++) {
        const path = join(folder, name + (n === 1 ? "" : " (" + n + ")") + ".mp4");
        try {
          await link(partial, path);
          const current = ctx.repos.renders.get(render.id);
          if (current?.export && current.export.owner === body.owner) {
            ctx.repos.renders.put({ ...current, export: { ...current.export, savedPath: path } });
          }
          return { path };
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        }
      }
    } finally {
      await unlink(partial).catch(() => {});
    }
  })().finally(() => {
    hostExportMap(ctx).delete(render.id);
  });
  hostExportMap(ctx).set(render.id, job);
  return job;
}

export function autoSaveHostRender(ctx: Ctx, render: Render | null | undefined): void {
  if (!render || render.state !== "done" || !render.path || !render.export?.onHost || !render.export.deviceId || render.export.savedPath) return;
  const { id, projectId } = render;
  const { deviceId, owner } = render.export;
  void ctx.track(
    saveOnDevice(ctx, deviceId, { renderId: id, owner }).then(
      ({ path }) => { ctx.log(`[export] auto-saved host export ${id} to ${path}`); },
      error => { if (!ctx.shutdown.aborted) ctx.log(`[export] auto-saving host export ${id} failed: ${errorMessage(error)}`); },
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
  for (const render of ctx.repos.renders.select(
    "state = 'done' AND json_extract(json, '$.export.onHost') = 1 AND json_extract(json, '$.export.savedPath') IS NULL",
  )) {
    autoSaveHostRender(ctx, render);
  }
}

