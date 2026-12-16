import { setImmediate as yieldToEditor } from "node:timers/promises";
import { threadTimelineSteps, type ThreadEdit } from "@scarlet/shared";
import type { Project, Timeline } from "@scarlet/timeline";
import type { Ctx } from "../context.js";
import { reviewTimelines, sharedTimeline } from "./timeline.js";

/** Never hold a database transaction across a turn. Give playback the first turn and a turn every 12 ms thereafter. */
export async function readReview<T>(steps: Generator<void, T>): Promise<T> {
  let deadline = 0;
  let step = steps.next();
  while (!step.done) {
    if (performance.now() >= deadline) {
      await yieldToEditor();
      deadline = performance.now() + 12;
    }
    step = steps.next();
  }
  return step.value;
}

/** Just the rows survive preparation. Do not retain old timelines while the host saves its findings. */
export interface ReviewProjection {
  projectId: string;
  branch: string;
  version: string;
  fps: number;
  revision: number;
  rows: Map<string, ThreadEdit[]>;
}

function revision(ctx: Ctx, id: string) {
  return (ctx.db.prepare("SELECT review_revision AS revision FROM projects WHERE id = ?").get(id) as { revision: number }).revision;
}

/** Check before the host's own completion writes change the project's revision. Even flags can change the grouping. */
export function currentProjection(ctx: Ctx, projection?: ReviewProjection) {
  return projection && revision(ctx, projection.projectId) === projection.revision ? projection : undefined;
}

export function projectedRows(projection: ReviewProjection | undefined, project: Project, version: string) {
  return projection && projection.projectId === project.id && projection.branch === (project.branch ?? "main") &&
    projection.version === version && projection.fps === project.settings.fps ? projection.rows : undefined;
}

/** Project once per request, even if it contributes both the playback scope and several flags. */
export function* projectReview(ctx: Ctx, project: Project, head: Timeline, changes?: ReadonlySet<string>): Generator<void, ReviewProjection> {
  const branch = project.branch ?? "main";
  const projectId = project.id;
  const rows = new Map<string, ThreadEdit[]>();
  const snapshot = { projectId, branch, version: head.version, fps: project.settings.fps, revision: revision(ctx, projectId), rows };
  const threads = ctx.repos.projects.threads(projectId, branch);
  const all = threads.flatMap(t => t.changes);
  const links = ctx.repos.versions.links(projectId);
  const shared = sharedTimeline(ctx, head);
  const read = reviewTimelines(ctx, projectId, shared);
  for (const thread of threads) {
    if (!thread.changes.some(c => c.state === "approved" && (!changes || changes.has(c.id)))) continue;
    const projected = yield* threadTimelineSteps({ ...thread, flagged: undefined }, shared, links, read, project.settings.fps, project.media, all);
    rows.set(thread.id, projected.filter(e => !e.elsewhere));
  }
  return snapshot;
}
