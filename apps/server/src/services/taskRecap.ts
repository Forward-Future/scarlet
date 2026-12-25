import { toolAnnotations } from "@scarlet/mcp/annotations";
import { repairFindingNotes } from "@scarlet/mcp/prompt";
import { cutText, DialogueScanPage, planText, taskPlan, type Task, type TaskEvent } from "@scarlet/shared";
import { mergeRanges, type Change, type Project, type TimeRange } from "@scarlet/timeline";
import type { Ctx } from "../context.js";
import { prepareCutReview } from "./changes.js";
import { requestInstruction } from "./editConversation.js";
import { runAttemptIds, runAttempts, runRoot } from "./runAttempts.js";
import { FINISHED_TASK, hasTranscript } from "./tasks.js";
import { CONVERSATION_FULL, taskFailureReason } from "../telemetry/failureReason.js";

/** The change row can be durable even if its id hasn't yet been copied onto the task. */
export function savedChanges(ctx: Ctx, tasks: Task[]) {
  return ctx.repos.changes.select(`project_id = ? AND
    (json_extract(json, '$.taskId') IN (SELECT value FROM json_each(?)) OR json_extract(json, '$.handedOff.taskId') IN (SELECT value FROM json_each(?))
      OR id IN (SELECT value FROM json_each(?)))`,
    [tasks[0]!.projectId, ...Array<string>(2).fill(JSON.stringify(tasks.map(t => t.id))), JSON.stringify(tasks.flatMap(t => t.changeIds))], "created_at, rowid");
}

/**
 * How many of a waiting pass's staged cuts have no recommendation yet. The run that staged them knew, and the one that
 * carries on is a new process that doesn't: without this it can finish with them unchecked, and they reach the
 * editor as calls Scarlet never looked at.
 */
function unchecked(ctx: Ctx, change: Change): string {
  if (change.state !== "ready") return "";
  try {
    const total = prepareCutReview(ctx, change).review?.cuts.length ?? 0;
    const left = total - (change.cutAssessments?.filter(a => !a.provisional).length ?? 0);
    return left > 0 ? ` ${left} of its ${total} staged cuts ${left === 1 ? "has" : "have"} no recommendation yet.` : "";
  } catch {
    return "";
  }
}

type SessionOpen = { taskId: string; place: number };

/**
 * Where a run's session last opened, in the order things were logged. The host logs `init` as the harness takes an
 * attempt's prompt, so one cut short before that heard nothing of it.
 */
function lastOpened(ctx: Ctx, attempts: Task[]): SessionOpen | undefined {
  return ctx.db.prepare(`SELECT task_id AS taskId, rowid AS place FROM task_events INDEXED BY task_events_task
    WHERE task_id IN (SELECT value FROM json_each(?)) AND json_extract(json, '$.data.kind') = 'init' ORDER BY rowid DESC LIMIT 1`)
    .get(JSON.stringify(attempts.map(t => t.id))) as SessionOpen | undefined;
}

const answerMediaIds = (answer: Pick<TaskEvent, "data">): string[] =>
  Array.isArray(answer.data?.mediaIds) ? answer.data.mediaIds.filter((id): id is string => typeof id === "string") : [];

/** The editor's answer as the session that asked is told it, with the project media they named. */
export function answerInstruction(project: Pick<Project, "media">, answer: Pick<TaskEvent, "text" | "data">): string {
  const ids = answerMediaIds(answer);
  const media = ids.length
    ? `\nProject media referenced with this answer: ${ids.map(id => {
      const m = project.media.find(asset => asset.id === id);
      return m ? `"${m.name}" (${m.kind}, mediaId ${m.id})` : `mediaId ${id}`;
    }).join(", ")}.`
    : "";
  return `The editor answered: "${answer.text.trim()}"${media}`;
}

/** The editor's last answer, when the run was cut short before its session opened with it. */
function unheardAnswer(ctx: Ctx, attempts: Task[], opened: SessionOpen | undefined): string[] {
  let last: ReturnType<Ctx["repos"]["taskEvents"]["list"]>[number] | undefined;
  for (let i = attempts.length - 1; i >= 0; i--) {
    const qa = ctx.repos.taskEvents.list(attempts[i]!.id, "questionsAndAnswers");
    if (qa.length) {
      last = qa.at(-1);
      break;
    }
  }
  if (last?.type !== "answer") return [];
  const { place } = ctx.db.prepare("SELECT rowid AS place FROM task_events WHERE id = ?").get(last.id) as { place: number };
  if (place < (opened?.place ?? 0)) return [];
  const ids = answerMediaIds(last);
  const media = ids.length ? ctx.repos.projects.assets(attempts[0]!.projectId, new Set(ids)) : [];
  return [answerInstruction({ media }, last)];
}

/** The edits a run tried to save after its last saved change and Scarlet refused, newest last, each said once. */
function refusedSinceLastSave(ctx: Ctx, attempts: Task[]): string[] {
  if (!attempts.length) return [];
  const stmt = ctx.db.prepare(`SELECT json_extract(json, '$.type') AS type,
      CASE WHEN json_type(json, '$.text') = 'text' THEN json_extract(json, '$.text') END AS text,
      CASE WHEN json_type(json, '$.data.tool') = 'text' THEN json_extract(json, '$.data.tool') END AS tool
    FROM task_events
    WHERE task_id = ?
      AND (json_extract(json, '$.type') = 'change'
        OR (json_extract(json, '$.type') = 'log' AND json_extract(json, '$.data.kind') = 'tool_refused'))
    ORDER BY at DESC, rowid DESC`);
  const seen = new Set<string>();
  const newestFirst: string[] = [];
  // Walk attempts newest-to-oldest instead of one query ordered by task_id or timestamp, keeping attempt order intact.
  outer: for (let i = attempts.length - 1; i >= 0; i--) {
    for (const row of stmt.iterate(attempts[i]!.id) as Iterable<{ type: unknown; text: unknown; tool: unknown }>) {
      if (row.type === "change") break outer;
      const tool = typeof row.tool === "string" ? row.tool.replace(/^scarlet\./, "") : "";
      if (!tool || (tool !== "hand_off" && toolAnnotations(tool).readOnlyHint)) continue;
      const text = typeof row.text === "string" ? row.text : "";
      const refusal = `${tool}: ${cutText(text.replace(/^Error:\s*/, "").replace(/\s+/g, " ").trim(), 400)}`;
      if (!seen.has(refusal)) {
        seen.add(refusal);
        newestFirst.push(refusal);
        if (newestFirst.length === 3) break outer;
      }
    }
  }
  return newestFirst.reverse();
}

/**
 * What a run's own session doesn't hold of its work: the saves Scarlet refused after its last saved change, which a run
 * cut short may never have heard, and each saved change as it stands now, which the editor may have decided since.
 */
function sessionLacks(ctx: Ctx, attempts: Task[], lastOpen: SessionOpen | undefined): string[] {
  const lines: string[] = [];
  // Those of the last attempt whose session opened: one cut short after it, before it opened, never heard of them.
  const opened = lastOpen?.taskId;
  const unsaved = refusedSinceLastSave(ctx, attempts.slice(opened ? attempts.findIndex(t => t.id === opened) : -1));
  if (unsaved.length) {
    // A restart that lands just after a refused save leaves that work undone, and nothing in the saved changes says so
    // (2026-11-18: the framing of a demo's last four minutes was refused, then the app restarted to update).
    lines.push("Not saved when it stopped (Scarlet refused these after its last saved change, so that work is still to do):");
    for (const text of unsaved) lines.push(`- ${text}`);
  }
  for (const c of savedChanges(ctx, attempts)) {
    // Scarlet closes a proposal when a later part or a revision takes its cuts over. The editor didn't turn it down:
    // a resumed pass that read fifteen such proposals as [rejected] kept 24 of the 27 cuts held for review, "as you
    // chose earlier" (2026-11-13).
    const state = c.state === "rejected" && c.replacedBy ? `replaced by ${c.replacedBy}, which holds its cuts now; the editor made no decision on it` : c.state;
    lines.push(`Saved change ${c.id} [${state}], version ${c.appliedVersion ?? c.toVersion}: ${c.description}${unchecked(ctx, c)}`);
  }
  lines.push(...handOffsUnderWay(ctx, attempts));
  return lines;
}

const named = (run: Task) => `${run.context.handOff?.name ?? "the work"} (handoffId ${run.id})`;

/** The hand-offs still at work for a run as its next attempt starts, and those that ended without its model hearing how. */
function handOffsUnderWay(ctx: Ctx, attempts: Task[]): string[] {
  const ids = runAttemptIds(attempts[0]!.projectId, runRoot(attempts[0]!));
  const runs = ctx.repos.tasks.select(`project_id = ? AND kind = 'hand_off' AND json_extract(json, '$.context.checksTaskId') IN (${ids.sql})`,
    [attempts[0]!.projectId, ...ids.params], "created_at, rowid").filter(run => !run.retryTaskId);
  const working = runs.filter(run => !FINISHED_TASK.has(run.state));
  const ended = runs.filter(run => FINISHED_TASK.has(run.state) && !run.resultHeard);
  return [
    ...(working.length ? [`Still at work on what you handed off: ${working.map(named).join(", ")}. Don't start it again.`] : []),
    ...(ended.length ? [`Ended since: ${ended.map(named).join(", ")}. Call \`hand_off\` with the handoffId for what it saved and said.`] : []),
  ];
}

/** What a request's model hears once the work it handed off, and stopped to wait for, has ended. */
export function endedHandOffsInstruction(ctx: Ctx, ids: string[]): string {
  const runs = ids.flatMap(id => ctx.repos.tasks.get(id) ?? []);
  return `The work you handed off has ended: ${runs.map(named).join(", ")}. Call \`hand_off\` with ${runs.length > 1 ? "each" : "that"} handoffId for what it saved and said, ` +
    "read the timeline again, and do what is left of this request.";
}

/** What a repair hears as it goes on with what the other checks found while it worked. */
export function moreFoundInstruction({ version, findings, untold = 0 }: NonNullable<Task["context"]["reviewRepair"]>): string {
  const more = findings.slice(-untold);
  return [`While you worked, the other checks of ${version} found more: ${JSON.stringify(more)}`,
    `These are evidence too, in timeline seconds on ${version}, before anything you changed. Read the timeline again and look at what plays there now: what you already put right needs nothing more. Repair the rest within the same limits, then finish.`,
    ...repairFindingNotes(more)].join("\n");
}

/** Structured recap of work already done across `attempts` (progress notes, plan, scanned ranges, refused saves, saved changes). */
function workRecapLines(ctx: Ctx, attempts: Task[], planTask: Task, events: ReturnType<Ctx["repos"]["taskEvents"]["list"]>): string[] {
  const lines: string[] = [];
  const progress: string[] = [];
  const scans = new Map<string, TimeRange[]>();
  for (const ev of events.filter(e => e.type === "log" && e.data?.kind !== "tool_refused")) {
    if (ev.data?.scanPage) {
      const page = DialogueScanPage.safeParse(ev.data.scanPage);
      if (page.success && page.data.to !== undefined) {
        const { mediaId, from, to } = page.data;
        const ranges = scans.get(mediaId) ?? [];
        ranges.push({ start: from, end: to });
        scans.set(mediaId, ranges);
      }
    } else {
      progress.push(ev.text);
    }
  }
  // A line said again and again in a row would fill the window and push out what came before it.
  for (const text of progress.filter((t, i) => t !== progress[i - 1]).slice(-8)) lines.push(`Previous progress: ${text}`);
  const plan = taskPlan(ctx.repos.taskEvents.list(planTask.id, "lastPlanOrAnswer"));
  if (plan) lines.push("Your plan when it stopped:", planText(plan));
  for (const [mediaId, ranges] of scans) {
    lines.push(`Scanned source seconds on ${mediaId}: ${mergeRanges(ranges).map(r => `${r.start}–${r.end}`).join(", ")}`);
  }
  lines.push(...sessionLacks(ctx, attempts, lastOpened(ctx, attempts)));
  return lines;
}

/**
 * What an attempt that carries on in its run's own harness session is told of the run so far: only what changed since
 * it stopped, which the session can't know. The session already holds the request, the questions and the answers it
 * heard, its progress, its plan and what it read; told them again, each resume paid for the whole recap once more. A
 * fresh session gets the full recap (`recoveryInstruction`). `current`: the attempt being told.
 */
export function sinceStoppedInstruction(ctx: Ctx, task: Task, rootId: string, current?: string): string {
  const run = runAttempts(task.projectId, rootId);
  const attempts = ctx.repos.tasks.select(run.where, run.params, "created_at, rowid").filter(t => t.id !== current);
  const opened = attempts.length ? lastOpened(ctx, attempts) : undefined;
  const lines = [...unheardAnswer(ctx, attempts, opened), ...transcriptsLacked(ctx, task), ...(attempts.length ? sessionLacks(ctx, attempts, opened) : [])];
  return lines.length ? ["Since you stopped:", ...lines].join("\n") : "";
}

/**
 * What an attempt that resumes or retries `task` is told of the run so far. `current`: the attempt being told, when it
 * already exists, which isn't part of what came before it.
 */
export function recoveryInstruction(ctx: Ctx, task: Task, rootId?: string, current?: string): string {
  const run = rootId && runAttempts(task.projectId, rootId);
  const attempts = run ? ctx.repos.tasks.select(run.where, run.params, "created_at, rowid").filter(t => t.id !== current) : [task];
  const byTask = rootId ? ctx.repos.taskEvents.conversations(attempts.map(t => t.id)) : undefined;
  const events = byTask ? attempts.flatMap(t => byTask[t.id] ?? []) : ctx.repos.taskEvents.list(task.id, "questionsAndAnswers");
  const first = attempts[0]!;
  const initial = requestInstruction(first).trim()
    || (first.context.attachments?.length ? `Attached ${first.context.attachments.map(a => a.name).join(", ")}.` : "");
  const lines = [initial];
  for (const ev of events) {
    if (ev.type === "question") lines.push(`Agent asked: ${ev.text}`);
    if (ev.type === "answer") lines.push(`Editor answered: ${ev.text}`);
  }
  if (!rootId) return lines.join("\n");
  lines.push("", "Resume this interrupted request. Continue only the unfinished work: the saved changes below and their states say what is done. Keep saved proposals and honor the editor’s decisions, including rejected or partially approved edits.");
  const full = CONVERSATION_FULL.test(task.error ?? "");
  if (full || taskFailureReason({ kind: task.kind, error: task.error }) === "request_rejected") {
    lines.push(`${full ? "The conversation before this one ended because it held all the sound and video it can." : "The model's provider refused to go on with the conversation before this one."} ` +
      "This one starts empty, so open again only what isn't settled yet. " +
      // They aren't there when it carried on in an earlier request's folder, or ran on another linked computer.
      "Files it made may still be in your work folder: look there before making one again. The graphics it drew are in the project's media.");
  }
  lines.push(...transcriptsLacked(ctx, task), ...workRecapLines(ctx, attempts, task, events));
  return lines.join("\n");
}

/** The transcripts the attempt before ended without, and which of them are saved now. */
function transcriptsLacked(ctx: Ctx, before?: Task): string[] {
  if (!before?.needsTranscripts?.length) return [];
  const ready = before.needsTranscripts.filter(id => hasTranscript(ctx, id));
  return [`The previous attempt ended without the transcript of ${before.needsTranscripts.join(", ")}.${ready.length ? ` Ready now: ${ready.join(", ")}.` : ""}`];
}

/**
 * What a fresh session (e.g. after switching models on an answer, or on a non-resumable CLI) is told of work already
 * done on `task` (and any earlier attempts under `task.resumeRootId`) before the editor's answer. `task`'s own Q&A is
 * omitted here because `buildSystemPrompt` renders it in the system prompt's `qa` section. `before`: the attempt this
 * one resumed, when there is one.
 */
export function answerHandoffInstruction(ctx: Ctx, task: Task, before?: Task): string {
  const run = task.resumeRootId && runAttempts(task.projectId, task.resumeRootId);
  const attempts = run ? ctx.repos.tasks.select(run.where, run.params, "created_at, rowid") : [task];
  const byTask = ctx.repos.taskEvents.conversations(attempts.map(t => t.id));
  const events = attempts.flatMap(t => byTask[t.id] ?? []);
  const priorQa = attempts
    .filter(t => t.id !== task.id)
    .flatMap(t => (byTask[t.id] ?? []).filter(e => e.type === "question" || e.type === "answer"));
  const work = workRecapLines(ctx, attempts, task, events);
  const first = attempts[0]!;
  const initial = requestInstruction(first).trim()
    || (first.context.attachments?.length ? `Attached ${first.context.attachments.map(a => a.name).join(", ")}.` : "");
  if (!work.length && !priorQa.length && !task.resumeRootId) return initial;
  const lines = [initial];
  for (const ev of priorQa) {
    if (ev.type === "question") lines.push(`Agent asked: ${ev.text}`);
    if (ev.type === "answer") lines.push(`Editor answered: ${ev.text}`);
  }
  // A resumed attempt that asked is still owed what its resume said: the transcripts the attempt before it lacked.
  const lacked = transcriptsLacked(ctx, before);
  if (work.length || lacked.length) lines.push("");
  if (work.length) lines.push("Continue this request after the editor’s answer. Continue only the unfinished work: the saved changes below and their states say what is done. Keep saved proposals and honor the editor’s decisions, including rejected or partially approved edits.");
  lines.push(...lacked, ...work);
  return lines.join("\n");
}
