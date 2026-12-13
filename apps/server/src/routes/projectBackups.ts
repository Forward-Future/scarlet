import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { z } from "zod/v3";
import type { AppEnv } from "../auth.js";
import type { Ctx } from "../context.js";
import { conflict, notFound } from "../errors.js";
import { backupDetails, backupError, backUpProject, restoreProjectBackup, type BackupProgress } from "../services/projectBackup.js";
import { requireLibraryPathAccess } from "./libraryAccess.js";
import { jsonBody, requireProjectHeader } from "./util.js";

const location = z.object({ folder: z.string().min(1).max(4096), jobId: z.string().uuid().optional() });
type Result = Awaited<ReturnType<typeof backUpProject | typeof restoreProjectBackup>>;
interface Job extends BackupProgress {
  controller: AbortController;
  result?: Result;
  error?: string;
}

/** Local desktop only. A drive copy can outlive the request timeout by hours. */
export function projectBackupRoutes(ctx: Ctx) {
  const r = new Hono<AppEnv>();
  const jobs = new Map<string, Job>();
  function start(id: string | undefined, run: (job: Job, signal: AbortSignal) => Promise<Result>) {
    const jobId = id ?? randomUUID();
    if (jobs.has(jobId)) throw conflict("backup_exists", "This copy has already started.");
    if (jobs.size >= 128 || [...jobs.values()].filter(job => !job.result && !job.error).length >= 3)
      throw conflict("backup_busy", "Wait for another project copy to finish, then try again.");
    const job: Job = { copied: 0, total: 0, controller: new AbortController() };
    jobs.set(jobId, job);
    const signal = AbortSignal.any([ctx.shutdown, job.controller.signal]);
    void ctx.track(run(job, signal).then(result => {
      job.result = result;
    }, error => {
      job.error = signal.aborted ? "Copy cancelled." : backupError(error).message;
    }).finally(() => {
      setTimeout(() => jobs.delete(jobId), 15 * 60_000).unref();
    }));
    return { jobId };
  }

  r.get("/projects/:id/backup", async c => {
    requireLibraryPathAccess(c);
    const project = requireProjectHeader(ctx, c.req.param("id"));
    try {
      return c.json(await ctx.track(backupDetails(ctx, project.id)));
    } catch (error) { throw backupError(error); }
  });

  r.post("/projects/:id/backup", async c => {
    requireLibraryPathAccess(c);
    const { folder, includeExport, jobId } = await jsonBody(c, location.extend({ includeExport: z.boolean() }).strict(), 32_768);
    const project = requireProjectHeader(ctx, c.req.param("id"));
    const lifetime = ctx.projectSignal(project.id);
    return c.json(start(jobId, (job, signal) =>
      backUpProject(ctx, project.id, folder, includeExport, job, AbortSignal.any([lifetime, signal]))), 202);
  });

  r.post("/projects/restore", async c => {
    requireLibraryPathAccess(c);
    const { folder, jobId } = await jsonBody(c, location.strict(), 32_768);
    return c.json(start(jobId, (job, signal) => restoreProjectBackup(ctx, folder, job, signal)), 202);
  });

  r.get("/project-backups/:jobId", c => {
    requireLibraryPathAccess(c);
    const job = jobs.get(c.req.param("jobId"));
    if (!job) throw notFound("Project copy");
    const { copied, total, result, error } = job;
    c.header("Cache-Control", "no-store");
    return c.json({ copied, total, result, error });
  });

  r.delete("/project-backups/:jobId", c => {
    requireLibraryPathAccess(c);
    const job = jobs.get(c.req.param("jobId"));
    if (!job) throw notFound("Project copy");
    job.controller.abort();
    return c.body(null, 204);
  });
  return r;
}
