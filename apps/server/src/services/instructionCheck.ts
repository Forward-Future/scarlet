import { timelineWords } from "@scarlet/mcp";
import type { InstructionCheckContext } from "@scarlet/mcp/prompt";
import { flattenWords, isProjectEditTask, requestText, type AgentId, type Task } from "@scarlet/shared";
import { clipEnd, makeTimeMap, newId, timelineDuration, type Marker, type Timeline } from "@scarlet/timeline";
import { z } from "zod/v3";
import type { Ctx } from "../context.js";
import { resolveBranchHeader } from "./branches.js";
import { reviewerFor } from "./listening.js";
import { persistProposal } from "./changes/propose.js";
import { runRoot } from "./runAttempts.js";
import { createTask } from "./tasks.js";
import { resolveTimeline, reviewTodosSince } from "./timeline.js";
import { queueRepairs, readAgainOn, type Repairs } from "./reviewRepair.js";
import { repairRuns, repairsFindings, reviewLeftTodo, unchangedReviewPassage } from "./watchReviewCheck.js";
import { taskFailureReason } from "../telemetry/failureReason.js";

function start(ctx: Ctx, task: Task, instructionChanges: string[], again = false, on?: string) {
  if (task.agent === "api" || task.createdBy.type !== "human" || task.needsTranscripts?.length || !instructionChanges.length) return;
  const project = resolveBranchHeader(ctx, task.projectId, task.context.branch, task.context.branchId);
  if (!project.head) return;
  // A direction about sound or picture is checked by hearing or watching it played: the model the final review uses,
  // the request's own when it watches and hears the edit, else the editor's Vision model.
  const by = reviewerFor(ctx, task);
  createTask(ctx, { projectId: task.projectId, kind: "instruction_check", agent: by.agent as AgentId, model: by.model, effort: by.effort,
    serviceTier: by.serviceTier, fast: !by.serviceTier && by.agent === task.agent && by.model === task.model ? task.fast : undefined,
    instruction: "Check the spoken directions against the finished edit. Return the decisions as JSON.",
    context: { checksTaskId: task.id, instructionChanges, branch: project.branch, branchId: project.branchId, version: on ?? project.head,
      ...(again && { recheckingInstructions: true }) }, createdBy: { type: "scarlet", name: "Scarlet" } });
}

/** A request's checks of its spoken directions, the first one first. */
export function instructionChecks(ctx: Ctx, { id, projectId }: Pick<Task, "id" | "projectId">) {
  return ctx.repos.tasks.select("project_id = ? AND kind = 'instruction_check' AND json_extract(json, '$.context.checksTaskId') = ?", [projectId, id], "created_at, rowid");
}

function request(ctx: Ctx, check: Task) {
  const task = ctx.repos.tasks.get(check.context.checksTaskId ?? "");
  if (!task || task.projectId !== check.projectId || !isProjectEditTask(task) || task.state !== "done") throw new Error("Missing completed request");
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

const Decision = z.object({
  id: z.number().int().positive(),
  status: z.enum(["aside", "verified", "repair", "input", "todo", "existing", "duplicate"]),
  kind: z.enum(["dialogue", "sound", "picture"]).optional(),
  evidence: z.string().trim().optional(),
  todo: z.string().trim().optional(),
  at: z.number().optional(), start: z.number().optional(), end: z.number().optional(),
  markerId: z.string().optional(), of: z.number().int().optional(),
});

function decisions(summary: string | null) {
  const results = new Map<number, z.infer<typeof Decision>>();
  try {
    const value: unknown = JSON.parse((summary ?? "").trim().replace(/^`{3}(?:json)?\s*|\s*`{3}$/gi, ""));
    if (Array.isArray(value)) for (const item of value) {
      const result = Decision.safeParse(item);
      if (result.success) results.set(result.data.id, result.data);
    }
  } catch { /* An incomplete answer gets one fresh check. */ }
  return results;
}

/**
 * Where a place on the version the second check read plays now, or undefined once something changed there. The two are
 * compared as they are, since the version it read may itself have been undone by now. A To do left since then changes
 * nothing there, captions follow the words, and a change to the whole video, such as its music or its colour, says
 * nothing about one place.
 */
function placeOn(reviewed: Timeline, head: Timeline, fps: number) {
  const known = new Set(reviewed.markers.map(m => m.id));
  const bare = (tl: Timeline): Timeline => ({ ...tl, captionStyle: undefined, tracks: tl.tracks.filter(t => t.kind !== "caption"),
    markers: tl.markers.filter(m => known.has(m.id) || m.kind !== "todo" || m.resolved) });
  const from = bare(reviewed), to = bare(head);
  const frame = 1 / fps, length = seconds(timelineDuration(from)), ends = timelineDuration(to);
  const locate = unchangedReviewPassage(from, to, fps, spot => spot.after.end - spot.after.start <= ends / 2);
  return (time: number) => {
    // Read a frame either side too: a demo put in right at the join leaves the point itself as it was.
    const start = Math.max(0, time - frame), end = Math.min(length, time + frame);
    const at = locate({ start, end });
    // The start and the end of the video have a frame on one side only. What was put in there moves the place off them.
    if (!at || (!start && at.start > frame / 2) || (end === length && ends - at.end > frame / 2)) return;
    return Math.min(ends, seconds(at.start + time - start));
  };
}

function finish(ctx: Ctx, check: Task) {
  const task = request(ctx, check);
  const project = resolveBranchHeader(ctx, task.projectId, check.context.branch, check.context.branchId);
  if (!project.head || task.retryTaskId) return;
  const results = decisions(check.summary);
  const retry = (on?: string) => { if (!check.context.recheckingInstructions) start(ctx, task, check.context.instructionChanges ?? [], true, on); };
  // A queued request or an editor decision can move the footage underneath the reviewer.
  const since = reviewTodosSince(ctx, task, check.context.version, project.head);
  // A repair of the request, at work beside this check, moves it too. It hears of what was found where it changed something.
  const beside = since ? undefined : reviewTodosSince(ctx, task, check.context.version, project.head, repairRuns(ctx, task));
  // No other check follows the second one. Keep what it says of each place nobody has changed, at the time it plays now.
  if (!since && !beside && !(check.context.recheckingInstructions && check.context.version)) return retry();
  const head = resolveTimeline(ctx, project);
  const here: (time: number) => number | undefined = since ? time => time
    : placeOn(resolveTimeline(ctx, project, check.context.version), head, project.settings.fps);
  const added = since ?? beside ?? head.markers.filter(m => m.kind === "todo");
  const { cues, duration, todos, version } = instructionCheckContext(ctx, check);
  const evidence = ctx.repos.taskEvents.list(check.id).flatMap(e => e.data?.kind === "instruction_evidence" &&
    e.data.version === version ? [e.data] : []);
  const markers: Marker[] = [];
  const repairs: Repairs = [];
  // Rounding can put the end of the video a hair past its last frame.
  const valid = (time: unknown): time is number => typeof time === "number" && time >= 0 && time <= duration + 1e-3;
  let incomplete = false, changed = 0;
  for (const cue of cues) {
    const result = results.get(cue.id);
    if (result?.status === "aside") continue;
    if (result?.status === "existing" && todos.some(t => t.id === result.markerId)) continue;
    if (result?.status === "duplicate" && result.of && result.of !== cue.id && cues.some(c => c.id === result.of) &&
        ["verified", "repair", "input", "todo", "existing"].includes(results.get(result.of)?.status ?? "")) continue;
    if (result?.status === "verified" && result.evidence &&
        valid(result.start) && valid(result.end) && result.end > result.start) {
      const { start, end } = result;
      const frames = evidence.flatMap(e => Array.isArray(e.times) ? e.times.filter(t => t >= start && t < end) : []);
      if ((result.kind === "dialogue" && evidence.some(e => {
            const read = e.transcript as { start: number; end: number } | undefined;
            return read && read.start < end && read.end > start;
          })) ||
          (result.kind === "picture" && (new Set(frames).size >= 2 || evidence.some(e => e.watched === true && typeof e.from === "number" &&
            typeof e.to === "number" && e.from < end && e.to > start))) ||
          (result.kind === "sound" && evidence.some(e => e.watched !== true && typeof e.from === "number" && typeof e.to === "number" &&
            e.from < end && e.to > start))) continue;
    }
    // A positive claim without playback evidence still identifies a direction. Keep the speaker’s words
    // if the reviewer omitted its suggested To do. Never turn unclassified production chatter into instructions.
    const text = result?.todo || (result && ["verified", "repair", "todo"].includes(result.status) && cue.removed
      ? `Check the spoken direction “${cue.removed}”` : undefined);
    const said = valid(result?.at) ? result.at : cue.at;
    if (!text || !valid(said)) {
      incomplete = true;
      continue;
    }
    const time = Math.min(said, duration), at = here(time);
    if (at === undefined && !beside) {
      changed++;
      continue;
    }
    // Parallel reviewers can describe the same moment a few frames apart, in either completion order.
    if ((at !== undefined && reviewLeftTodo(ctx, task, version, added, text, time, at)) || todos.some(m => m.text === text && m.time === time) ||
        markers.some(m => m.text === text && m.time === at)) continue;
    if (result?.status === "input" && at !== undefined) {
      markers.push({ id: newId("mk"), kind: "todo", text, time: at, resolved: false });
    } else {
      // Older checks called all unfinished work a "todo". Confirm it on playback before acting.
      // A repair keeps the version and times the check read, and finds them on the video as it is by then.
      repairs.push({ start: time, check: text.slice(0, 600), unverified: true });
    }
  }
  if (incomplete) ctx.log(`[instructions] incomplete check for ${task.id}`);
  if (changed) ctx.log(`[instructions] ${task.id}: ${changed} unfinished direction${changed === 1 ? "" : "s"} left out, as the video changed there`);
  if (repairs.length && repairsFindings(ctx, task, version, check.context.branch)) queueRepairs(ctx, task, check, repairs);
  // After a small request the check only tells the editor.
  else for (const { start, check: text } of repairs) {
    const time = here(start);
    if (time !== undefined) markers.push({ id: newId("mk"), kind: "todo", text, time, resolved: false });
  }
  const again = () => retry(readAgainOn(ctx, task, version));
  if (!markers.length) return incomplete ? again() : undefined;
  const user = (task.createdBy.id && ctx.repos.users.get(task.createdBy.id)) || ctx.repos.users.primary() || { id: "editor", name: task.createdBy.name };
  ctx.db.savepoint(() => {
    const current = resolveBranchHeader(ctx, task.projectId, check.context.branch, check.context.branchId);
    if (current.head !== project.head) return retry();
    // Fold only the reviewer's To dos into the original request. The check has no project write tools.
    persistProposal(ctx, user, task.projectId, { taskId: task.id, fromVersion: project.head!, intent: "requested",
      description: "Marked unfinished spoken instructions", author: { type: "agent", name: check.agent, id: check.agent, model: check.model },
      ops: markers.map(marker => ({ op: "addMarker", marker })), skipRender: true }, undefined, undefined, { fold: true });
    if (incomplete) again();
  });
}

/** The review is separate from the cutting run. A failure must never roll back the editor's work. */
export function checkSpokenInstructions(ctx: Ctx, task: Task, changes: string[] = []) {
  try {
    if (task.kind === "instruction_check" && task.state === "failed" && !task.context.recheckingInstructions) {
      const reason = taskFailureReason(task);
      if (task.interrupted || reason === "network" || reason === "provider_error") {
        const asked = request(ctx, task);
        return start(ctx, asked, task.context.instructionChanges ?? [], true, readAgainOn(ctx, asked, task.context.version));
      }
    }
    if (task.state !== "done") return;
    if (isProjectEditTask(task)) start(ctx, task, changes);
    else if (task.kind === "instruction_check") finish(ctx, task);
  } catch (error) {
    ctx.log(`[instructions] couldn't check ${task.id}: ${error}`);
  }
}
