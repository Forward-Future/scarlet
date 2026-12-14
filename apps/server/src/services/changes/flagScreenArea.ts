import { finishReview, type Task, type ThreadEdit } from "@scarlet/shared";
import { clipEnd, type Change, type Project, type Timeline } from "@scarlet/timeline";
import type { Ctx } from "../../context.js";
import { projectReview } from "../reviewProjection.js";
import { flagsForReview } from "./editReviews.js";

const CHECK = "This crop shows beyond the recording’s permitted area. Check the visible edges.";
const pictureKinds = new Set<ThreadEdit["kind"]>(["reframe", "zoom", "insert", "broll", "overlay", "graphic", "other", undefined]);

/** Project once for all affected clips. Never fall back to a nearby edit. */
export function flagScreenAreas(ctx: Ctx, project: Project, change: Change, task: Task, head: Timeline,
  outside: readonly { clipId: string; from: number; to: number }[]): boolean {
  if (!outside.length) return true;
  const projection = finishReview(projectReview(ctx, project, head, new Set([change.id])));
  const flag = flagsForReview(ctx, change.projectId, task, undefined, projection);
  const clips = new Map(head.tracks.flatMap(t => t.clips.map(c => [c.id, c] as const)));
  const rows = [...projection.rows.values()].flat().filter(edit =>
    edit.changeId === change.id && !edit.rejected && !edit.marker && !edit.onlyCheck && edit.at === undefined);
  const frame = (time: number) => Math.round(time * project.settings.fps);
  // Preserve a Keep on an existing warning, even if the clip moved.
  const flagged = new Set(change.flags?.filter(f => f.check === CHECK).map(f => f.spot));
  let complete = true;
  for (const shown of outside) {
    const clip = clips.get(shown.clipId);
    if (clip?.kind !== "media") { complete = false; continue; }
    const range = { start: Math.max(clip.timelineIn, shown.from), end: Math.min(clipEnd(clip), shown.to) };
    // A single projected row can span several distinct shots.
    const matches = rows.filter(edit => (edit.affected ?? [{ ...edit.range, kind: edit.kind }]).some(span =>
      pictureKinds.has(span.kind ?? edit.kind) && span.start < range.end && span.end > range.start &&
      frame(span.start) <= frame(range.start) && frame(span.end) >= frame(range.end)));
    if (matches.length !== 1 || range.end <= range.start) { complete = false; continue; }
    const { spot } = matches[0]!;
    if (flagged.has(spot)) continue;
    flag({ changeId: change.id, spot, version: head.version, range, check: CHECK });
    flagged.add(spot);
  }
  return complete;
}
