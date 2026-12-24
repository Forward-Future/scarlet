import { timelineWords } from "@scarlet/mcp";
import type { InstructionCheckContext } from "@scarlet/mcp/prompt";
import { flattenWords, isProjectEditTask, requestText, type Task } from "@scarlet/shared";
import { clipEnd, makeTimeMap, timelineDuration, type Timeline } from "@scarlet/timeline";
import type { Ctx } from "../context.js";
import { resolveBranchHeader } from "./branches.js";
import { runRoot } from "./runAttempts.js";
import { resolveTimeline } from "./timeline.js";

/** A request's checks of its spoken directions, the first one first. */
export function instructionChecks(ctx: Ctx, { id, projectId }: Pick<Task, "id" | "projectId">) {
  return ctx.repos.tasks.select("project_id = ? AND kind = 'instruction_check' AND json_extract(json, '$.context.checksTaskId') = ?", [projectId, id], "created_at, rowid");
}

function request(ctx: Ctx, check: Task) {
  const task = ctx.repos.tasks.get(check.context.checksTaskId ?? "");
  if (!task || task.projectId !== check.projectId || !isProjectEditTask(task)) throw new Error("Missing review request");
  return task;
}

const seconds = (n: number) => +n.toFixed(3);
function nearby(timeline: Timeline, at: number | null) {
  if (at === null) return [];
  return timeline.tracks.flatMap(track => track.clips.flatMap(clip => {
    const end = clipEnd(clip);
    if (track.hidden || !clip.enabled || end < at - 10 || clip.timelineIn > at + 10) return [];
    return [{ track: track.name, start: seconds(clip.timelineIn), end: seconds(end),
      ...(clip.kind === "media" && clip.freezeFrame && { frozen: true }),
      ...(clip.kind === "media" && (track.muted || clip.volume === 0) && { muted: true }) }];
  }));
}

/** Recover the actual words on the pre-cut clock. A summary may only describe the take that survived. */
export function instructionCheckContext(ctx: Ctx, check: Task): InstructionCheckContext {
  const task = request(ctx, check);
  const project = resolveBranchHeader(ctx, task.projectId, check.context.branch, check.context.branchId);
  const timeline = resolveTimeline(ctx, project, check.context.version);
  const transcripts = new Map(ctx.repos.projects.listMedia(task.projectId).flatMap(media => {
    const transcript = media.transcriptId && ctx.repos.transcripts.get(media.transcriptId);
    return transcript ? [[media.id, flattenWords(transcript)] as const] : [];
  }));
  const cues: InstructionCheckContext["cues"] = [];
  for (const id of check.context.instructionChanges ?? []) {
    const change = ctx.repos.changes.get(id);
    if (!change || change.projectId !== task.projectId || change.state !== "approved") continue;
    const before = resolveTimeline(ctx, project, change.fromVersion);
    const map = makeTimeMap(before, timeline, project.settings.fps);
    for (const cut of change.cutReasons ?? []) {
      if (cut.kind !== "coaching") continue;
      const { start, end } = cut;
      const at = map(start, "left") ?? map(end, "right");
      const words = timelineWords(before, transcripts, { start: start - 8, end: end + 8 });
      const quote = (lo: number, hi: number) => words.filter(w => (w.start + w.end) / 2 >= lo && (w.start + w.end) / 2 < hi)
        .map(w => w.text).join(" ");
      cues.push({ id: cues.length + 1, at: at === null ? null : seconds(at), before: quote(-Infinity, start),
        removed: quote(start, end), after: quote(end, Infinity), cutReason: cut.summary ?? cut.reason, clips: nearby(timeline, at) });
    }
  }
  const root = ctx.repos.tasks.get(runRoot(task)) ?? task;
  return { asked: root.context.asked ?? requestText(root), version: timeline.version, duration: timelineDuration(timeline), cues,
    todos: timeline.markers.filter(m => m.kind === "todo").map(({ id, time, text, resolved }) => ({ id, time, text, resolved })) };
}

/**
 * What was said to whoever edits and cut from the video, timed on the version a repair's findings are. Without it a
 * repair of the layout took off the "Opus 4.5" the speaker had asked for on screen, as clutter (2026-12-17).
 */
export function spokenToEditor(ctx: Ctx, { projectId, context: { reviewRepair } }: Task) {
  const check = reviewRepair?.reviewedTaskId ? instructionChecks(ctx, { id: reviewRepair.reviewedTaskId, projectId })[0] : undefined;
  if (!reviewRepair || !check) return undefined;
  return instructionCheckContext(ctx, { ...check, context: { ...check.context, version: reviewRepair.version } }).cues
    .map(({ at, before, removed, after }) => ({ at, before, said: removed, after }));
}
