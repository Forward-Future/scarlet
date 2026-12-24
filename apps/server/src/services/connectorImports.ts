import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { ConnectorAction, ConnectorFile, ConnectorImport, ConnectorStatus } from "@scarlet/shared";
import { localUser } from "../auth.js";
import { engineIsAlive, type Ctx } from "../context.js";
import { now } from "../db.js";
import { forbidden, HttpError, notFound } from "../errors.js";
import { importTranscriptionPolicy, queuedImportConsent } from "../transcribe/index.js";
import { connector } from "./connectors.js";
import { awaitingVideoFormat, matchArrivedFormat } from "./filesOnTheWay.js";
import { ingestMedia } from "./ingest.js";

type Selection = ConnectorFile & { importId: string; transcoded?: boolean };
type Job = ConnectorImport & {
  provider: string; project_id: string; file_id: string; resource_key: string | null;
  since: string; linked: number; worker_pid: number | null; cloud_consent: string | null;
};

export function checkConnectorAccess(status: ConnectorStatus, linked: boolean, provider = "google-drive") {
  if (!status.connected || (linked && !status.allowLinked)) {
    throw forbidden(linked ? "Enable imports from linked computers in Connectors on the project computer." : provider === "google-photos" ? "Connect Google Photos to import files." : "Connect Google Drive to import files.");
  }
}

function wakeWaitingEdits(ctx: Ctx, projectId: string) {
  // They work in the project's format, so the last download settles it first.
  ctx.db.transaction(() => { if (!awaitingVideoFormat(ctx, projectId)) matchArrivedFormat(ctx, projectId); }, "immediate")();
  for (const task of ctx.repos.tasks.select("project_id = ? AND state = 'queued'", [projectId])) {
    ctx.bus.taskQueued({ taskId: task.id, projectId });
  }
}

/** Each computer runs its own downloads. Claim one at a time so several large videos cannot fill its disk at once. */
export class ConnectorImports {
  private active?: { id: string; stop: AbortController; done: Promise<void> };
  constructor(private ctx: Ctx) {}

  list(projectId: string, provider: string): ConnectorImport[] {
    const jobs = this.ctx.db.prepare(`SELECT id, name, size, received, state, error, transcoded FROM connector_imports
      WHERE project_id = ? AND provider = ? ORDER BY rowid`).all(projectId, provider) as (Omit<ConnectorImport, "transcoded"> & { transcoded: number })[];
    return jobs.map(({ transcoded, ...job }) => transcoded ? { ...job, transcoded: true } : job);
  }

  add(projectId: string, provider: string, files: Selection[], linked: boolean) {
    const { db, repos } = this.ctx;
    // A file still on its way stays as it is. One that failed downloads again, as its message asks.
    const insert = db.prepare(`INSERT OR IGNORE INTO connector_imports
      (id, project_id, provider, file_id, resource_key, name, size, since, linked, cloud_consent, transcoded, state)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued')
      ON CONFLICT(project_id, provider, file_id) DO UPDATE SET state = 'queued', error = NULL, resource_key = excluded.resource_key,
        name = excluded.name, size = excluded.size, since = excluded.since, linked = excluded.linked, cloud_consent = excluded.cloud_consent, transcoded = excluded.transcoded, received = 0
      WHERE state = 'failed'`);
    const consent = queuedImportConsent(this.ctx);
    const since = now();
    db.transaction(() => {
      if (!repos.projects.header(projectId)) throw notFound("Project");
      for (const file of files) {
        // The same selection can be submitted again if an acknowledgement was lost.
        if (repos.projects.importedMedia(projectId, file.importId)) continue;
        insert.run(file.importId, projectId, provider, file.id, file.resourceKey ?? null, file.name, file.size, since, Number(linked), consent, Number(!!file.transcoded));
      }
    }, "immediate")();
    this.pump();
  }

  private discard(job: Job) {
    this.ctx.db.prepare("DELETE FROM connector_imports WHERE id = ?").run(job.id);
    wakeWaitingEdits(this.ctx, job.project_id);
    const active = this.active?.id === job.id ? this.active : undefined;
    active?.stop.abort();
    // On Windows wait for the stream to release its handle before removing the partial.
    const partial = join(this.ctx.paths.media(job.project_id), connector(job.provider).partial(job.id));
    return this.ctx.track(Promise.resolve(active?.done).then(async () => {
      await rm(partial, { force: true });
      if (job.resource_key) await connector(job.provider).finished?.(this.ctx, job.resource_key);
    }).catch(() => {
      this.ctx.log("[connectors] Couldn’t remove a cancelled download.");
    }));
  }

  async cancelFor(provider: string, linkedOnly: boolean) {
    const jobs = this.ctx.db.prepare("SELECT * FROM connector_imports WHERE provider = ? AND (? = 0 OR linked = 1)")
      .all(provider, Number(linkedOnly)) as Job[];
    await Promise.all(jobs.map(job => this.discard(job)));
  }

  async change(projectId: string, provider: string, id: string, action: ConnectorAction) {
    const job = this.ctx.db.prepare("SELECT * FROM connector_imports WHERE project_id = ? AND provider = ? AND id = ?")
      .get(projectId, provider, id) as Job | undefined;
    if (!job) throw notFound("Download");
    if (action === "cancel") {
      await this.discard(job);
    } else if (action === "pause" && (job.state === "queued" || job.state === "downloading")) {
      this.ctx.db.prepare("UPDATE connector_imports SET state = 'paused' WHERE id = ?").run(id);
      if (this.active?.id === id) this.active.stop.abort();
    } else if (action === "resume" && (job.state === "paused" || job.state === "failed")) {
      this.ctx.db.prepare("UPDATE connector_imports SET state = 'queued', error = NULL WHERE id = ?").run(id);
      this.pump();
    }
  }

  recover(inheritedPid = false) {
    const { db } = this.ctx;
    for (const { worker_pid: pid } of db.prepare("SELECT DISTINCT worker_pid FROM connector_imports WHERE worker_pid IS NOT NULL").all() as { worker_pid: number }[]) {
      if (!(inheritedPid && pid === process.pid) && engineIsAlive(this.ctx, pid)) continue;
      db.prepare(`UPDATE connector_imports SET worker_pid = NULL, state = CASE WHEN state = 'downloading' THEN 'queued' ELSE state END
        WHERE worker_pid = ?`).run(pid);
    }
    this.pump();
  }

  private pump() {
    const { ctx } = this;
    if (this.active || ctx.shutdown.aborted) return;
    // Idle recovery must not wait for a database write lock. The update still claims a job atomically.
    if (!ctx.db.prepare("SELECT 1 FROM connector_imports WHERE state = 'queued' AND worker_pid IS NULL LIMIT 1").get()) return;
    const job = ctx.db.prepare(`UPDATE connector_imports SET state = 'downloading', worker_pid = ?
      WHERE id = (SELECT id FROM connector_imports WHERE state = 'queued' AND worker_pid IS NULL ORDER BY rowid LIMIT 1)
      RETURNING *`).get(process.pid) as Job | undefined;
    if (!job) return;
    const stop = new AbortController();
    const done = this.run(job, stop).finally(() => {
      this.active = undefined;
      ctx.db.prepare(`UPDATE connector_imports SET worker_pid = NULL, state = CASE WHEN state = 'downloading' THEN 'queued' ELSE state END
        WHERE id = ? AND worker_pid = ?`).run(job.id, process.pid);
      this.pump();
    });
    this.active = { id: job.id, stop, done };
    void ctx.track(done.catch(() => ctx.log("[connectors] Couldn’t finish a download.")), job.project_id);
  }

  private async run(job: Job, stop: AbortController) {
    const { ctx } = this;
    const { id, project_id: projectId } = job;
    const signal = AbortSignal.any([ctx.shutdown, stop.signal, ctx.projectSignal(projectId)]);
    try {
      if (!ctx.repos.projects.importedMedia(projectId, id)) {
        const service = connector(job.provider);
        checkConnectorAccess(service.status(ctx), !!job.linked, job.provider);
        const progress = ctx.db.prepare("UPDATE connector_imports SET received = ?, size = ? WHERE id = ? AND state = 'downloading' AND worker_pid = ?");
        let last = -Infinity;
        const onProgress = (received: number) => {
          if (received && received !== file.size && performance.now() - last < 400) return;
          last = performance.now();
          if (!progress.run(received, file.size, id, process.pid).changes) stop.abort();
        };
        const source = await service.source(ctx, { id: job.file_id, resourceKey: job.resource_key ?? undefined }, id, signal, onProgress);
        signal.throwIfAborted();
        const { file } = source;
        ctx.db.prepare("UPDATE connector_imports SET name = ?, size = ? WHERE id = ?").run(file.name, file.size, id);
        const user = localUser(ctx);
        const transcription = await importTranscriptionPolicy(ctx, job.cloud_consent);
        await ingestMedia(ctx, { id: projectId }, source, {
          transcription, by: { by: "human", name: user.name, createdAt: job.since }, uploadedBy: user.id,
          checkAttempt: () => {
            signal.throwIfAborted();
            if (!ctx.db.prepare("SELECT 1 FROM connector_imports WHERE id = ? AND state = 'downloading' AND worker_pid = ?").get(id, process.pid)) throw forbidden();
          },
        });
      }
      ctx.db.prepare("DELETE FROM connector_imports WHERE id = ?").run(id);
    } catch (error) {
      if (ctx.shutdown.aborted || stop.signal.aborted) return;
      if (!ctx.repos.projects.header(projectId)) {
        ctx.db.prepare("DELETE FROM connector_imports WHERE id = ?").run(id);
        await rm(join(ctx.paths.media(projectId), connector(job.provider).partial(id)), { force: true }).catch(() => {});
        return;
      }
      // Never expose network errors, provider responses or local file paths to a linked computer.
      const message = error instanceof HttpError && error.code !== "probe_failed" ? error.message
        : job.provider === "google-photos" ? "Couldn’t import this file. Choose it again in Google Photos."
        : "Couldn’t import this file. Check the connection and try again.";
      ctx.db.prepare("UPDATE connector_imports SET state = 'failed', error = ? WHERE id = ? AND state = 'downloading'").run(message, id);
    }
    wakeWaitingEdits(ctx, projectId);
    if (job.resource_key) await connector(job.provider).finished?.(ctx, job.resource_key);
  }
}
