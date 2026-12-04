import { Hono } from "hono";
import { z } from "zod/v3";
import type { AppEnv } from "../auth.js";
import type { Ctx } from "../context.js";
import { badRequest } from "../errors.js";
import { ALL_CACHE_SCOPES, claimProjectCache, clearClaimedCache, libraryDisk, missingSource, storageProjects, validateSelection } from "../services/storage.js";
import { libraryMedia } from "../services/libraryMedia.js";
import { purgeDate, removeTrashed } from "../services/trash.js";
import { jsonBody } from "./util.js";

export function storageRoutes(ctx: Ctx) {
  const r = new Hono<AppEnv>();
  // A trashed project's row says when it goes for good, so Settings words it as the Trash does.
  r.get("/storage", async c => {
    const [projects, disk] = await Promise.all([storageProjects(ctx), libraryDisk(ctx)]);
    return c.json({
      projects: projects.map(p => p.deletedAt ? { ...p, purgeAt: purgeDate(p.deletedAt) } : p),
      ...(disk && { disk }),
    });
  });
  // Settings › Media › All media: every file the editor added, project by project. Another computer asks it over the link.
  r.get("/storage/media", async c => c.json({ projects: await libraryMedia(ctx) }));
  r.post("/storage/cleanup", async c => {
    const { kind, projects, scopes } = await jsonBody(c, z.object({
      kind: z.enum(["cache", "trash"]),
      projects: z.array(z.object({ id: z.string().regex(/^[a-zA-Z0-9_-]+$/), deletedAt: z.string().datetime().nullable() })).min(1),
      scopes: z.array(z.enum(["segments", "renders", "proxies", "unusedGraphics"])).min(1).optional(),
    }));
    if (new Set(projects.map(p => p.id)).size !== projects.length ||
        projects.some(p => (kind === "trash") !== (p.deletedAt !== null))) {
      throw badRequest("storage_selection", "Invalid storage selection.");
    }
    if (kind === "trash") await removeTrashed(ctx, projects);
    else {
      const targetScopes = scopes ?? ALL_CACHE_SCOPES;
      const needsSources = targetScopes.some(s => s !== "unusedGraphics");
      // What to delete is decided with the selection checked; the files go after, so the engine isn't held up meanwhile.
      // Whether the recordings are all there is asked first, for the same reason.
      const missing = needsSources
        ? await Promise.all(projects.map(p => missingSource(ctx, p.id)))
        : projects.map(() => false);
      const files = ctx.db.transaction(() => {
        projects.forEach((p, i) => validateSelection(ctx, p, missing[i]));
        return projects.map(p => claimProjectCache(ctx, p.id, targetScopes));
      }, "immediate")();
      await Promise.all(projects.map((p, i) => clearClaimedCache(ctx, p.id, files[i]!)));
      ctx.log(`[storage] cleared the cached renders of ${projects.length} ${projects.length === 1 ? "project" : "projects"}: ${projects.map(p => p.id).join(", ")}`);
    }
    return c.json({ projects: projects.length });
  });
  return r;
}
