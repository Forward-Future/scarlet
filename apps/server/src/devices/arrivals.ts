import { bestVideoFormat, hasInitialTimeline, ProjectSettings } from "@scarlet/timeline";
import { z } from "zod/v3";
import { awaitingVideoFormat } from "../services/filesOnTheWay.js";
import { now } from "../db.js";
import { notFound } from "../errors.js";
import { Id } from "./files.js";
import type { DeviceLinks } from "./links.js";
import { readReply } from "./transport.js";

const CHECK_MS = 2_000;
const Announced = z.object({ matchFormat: z.boolean().optional(), id: z.string().uuid(), projectId: Id, total: z.number().nonnegative(), imports: z.array(z.string().uuid()).max(10_000) });
export type Announced = z.infer<typeof Announced>;
const Progress = z.object({ sends: z.array(z.object({ id: z.string(), sent: z.number().nonnegative(), total: z.number().nonnegative() })) });

/**
 * Files on their way here from the editor's other computers. A request asked after they were chosen waits for them
 * (`heldForFiles`). The computer sending them says so as it starts, and this one keeps asking it how far they are, so
 * a lost message, a cancel or a restart on either side never leaves a request waiting for files that aren't coming.
 * While that computer can't be reached they are still on their way.
 */
export class FileArrivals {
  private asking = new Set<string>();
  constructor(private links: DeviceLinks) {
    const timer = setInterval(() => this.check(), CHECK_MS);
    timer.unref();
    links.ctx.shutdown.addEventListener("abort", () => clearInterval(timer), { once: true });
  }
  private get db() { return this.links.ctx.db; }

  announced(peer: string, body: unknown) {
    const { id, projectId, total, imports, matchFormat } = Announced.parse(body);
    if (!this.links.ctx.repos.projects.header(projectId)) throw notFound("project");
    this.db.prepare("INSERT OR IGNORE INTO files_on_the_way(id,project_id,peer,since,sent,total,imports,match_format) VALUES(?,?,?,?,0,?,?,?)")
      .run(id, projectId, peer, now(), total, JSON.stringify(imports), Number(!!matchFormat));
  }

  checkNow() {
    this.check();
  }

  private check() {
    if (this.links.ctx.shutdown.aborted) return;
    const known = new Set(this.links.peers().map(p => p.id));
    for (const { peer } of this.db.prepare("SELECT DISTINCT peer FROM files_on_the_way").all() as { peer: string }[]) {
      // Unlinked, or signed out here: nothing more can come from it.
      if (!known.has(peer)) this.drop(this.from(peer));
      else if (!this.asking.has(peer)) {
        this.asking.add(peer);
        void this.ask(peer).catch(() => { /* Out of reach: asked again shortly. */ }).finally(() => this.asking.delete(peer));
      }
    }
  }
  private from(peer: string) {
    return (this.db.prepare("SELECT id FROM files_on_the_way WHERE peer = ?").all(peer) as { id: string }[]).map(row => row.id);
  }
  private async ask(peer: string) {
    // One announced while the reply is on its way isn't in it.
    const before = this.from(peer);
    const signal = AbortSignal.any([this.links.ctx.shutdown, AbortSignal.timeout(10_000)]);
    const { sends } = Progress.parse(await readReply(await this.links.request(peer, "/files-on-the-way", { signal }, { skipOfflineMark: true })));
    if (this.links.ctx.shutdown.aborted) return;
    const update = this.db.prepare("UPDATE files_on_the_way SET sent = ?, total = ? WHERE id = ? AND peer = ?");
    for (const { id, sent, total } of sends) update.run(sent, total, id, peer);
    this.drop(before.filter(id => !sends.some(send => send.id === id)));
  }

  /** The editor may have chosen a format or started editing while the files were arriving. */
  private matchFormat(projectId: string) {
    const { ctx } = this.links;
    const projects = ctx.repos.projects;
    const current = projects.header(projectId);
    if (!current || projects.formatSet(projectId) || !hasInitialTimeline(current) ||
        JSON.stringify(current.settings) !== JSON.stringify(ProjectSettings.parse({}))) return;
    const settings = bestVideoFormat(projects.listMedia(projectId));
    if (!settings) return;
    const project = projects.update(projectId, { settings });
    ctx.bus.publish({ type: "project.updated", projectId, project });
  }

  /** All in, cancelled or given up on: the requests that waited for them can start. */
  private drop(ids: string[]) {
    const { ctx } = this.links;
    for (const id of ids) {
      const row = this.db.transaction(() => {
        const ended = this.db.prepare("DELETE FROM files_on_the_way WHERE id = ? RETURNING project_id, match_format").get(id) as
          { project_id: string; match_format: number } | undefined;
        if (ended?.match_format && !awaitingVideoFormat(ctx, ended.project_id)) this.matchFormat(ended.project_id);
        return ended;
      }, "immediate")();
      if (!row) continue;
      for (const task of ctx.repos.tasks.select("project_id = ? AND state = 'queued'", [row.project_id])) {
        ctx.bus.taskQueued({ taskId: task.id, projectId: task.projectId });
      }
    }
  }
}
