import { setImmediate as yieldToEditor } from "node:timers/promises";
import { z } from "zod/v3";
import { cutText, flattenWords, LayoutFinding, requestText, type Task } from "@scarlet/shared";
import { historyLineage, timelineDuration, type Timeline } from "@scarlet/timeline";
import { timelineWords } from "@scarlet/mcp";
import { layoutEvidence, screensBeside } from "@scarlet/mcp/layout-evidence";
import type { LayoutCheckContext } from "@scarlet/mcp/prompt";
import type { Ctx } from "../context.js";
import { taskFailureReason } from "../telemetry/failureReason.js";
import { resolveBranchHeader, resolveBranchProject } from "./branches.js";
import { queueRepairs, type Repairs } from "./reviewRepair.js";
import { requestAnswers, runRoot } from "./runAttempts.js";
import { screenText } from "./screenText.js";
import { taskSkillContext } from "./skills.js";
import { resolvePromptStyleGuides, savedShotStretches } from "./styleGuides.js";
import { createTask } from "./tasks.js";
import { resolveTimeline } from "./timeline.js";
import { linkedTranscript } from "./transcriptReader.js";
import { finalReviews, readEdits, repairsFindings, request as requestOf, skillRead, styleRead } from "./watchReviewCheck.js";

type Project = ReturnType<typeof resolveBranchProject>;

/** The words a version plays, and the recordings of a screen beside them. */
function heardOn(ctx: Ctx, project: Project, version: Timeline) {
  const words = timelineWords(version, new Map(project.media.flatMap(m => {
    const transcript = m.hasAudio === false ? undefined : linkedTranscript(ctx, project.id, m.id, m.transcriptId);
    return transcript ? [[m.id, flattenWords(transcript)] as const] : [];
  })));
  return { words, screens: screensBeside(version, project.media, words) };
}

/** The text the recordings of a screen show under an edit, each read to its end, and whether one is still being read. */
async function screensRead(ctx: Ctx, sources: Array<{ id: string; from: number; to: number }>, waitMs: number, signal?: AbortSignal) {
  const reads = (await Promise.all(sources.map(async ({ id, from, to }) => {
    const media = ctx.repos.projects.getMedia(id);
    return media ? [await screenText(ctx, media, { from, to }, { waitMs, signal })] : [];
  }))).flat();
  return { reading: reads.some(r => !r.done && !r.error), texts: reads.filter(r => r.done).map(r => ({ mediaId: r.mediaId, lines: r.spans, from: r.from, to: r.to })) };
}

/** Where the check said something else should be on picture. Undefined when its answer can't be read. */
function layoutsIn(summary: string | null | undefined, duration: number): LayoutFinding[] | undefined {
  try {
    const found = z.array(z.unknown()).parse(JSON.parse((summary ?? "").trim().replace(/^`{3}(?:json)?\s*|\s*`{3}$/gi, "")));
    const layouts = found.flatMap(item => LayoutFinding.safeParse(item).data ?? []).filter(l => l.end > l.start && l.start < duration);
    return found.length && !layouts.length ? undefined : layouts.sort((a, b) => a.start - b.start);
  } catch { return undefined; }
}

/** The longest a final review waits for the text on a recording of a screen to be read. Twenty minutes of one took 104 s (2026-12-17). */
const SCREENS_WAIT = 4 * 60_000;

/** The final reviews whose edit is being looked at for a layout check to come first, and those that turned out to need none (true). */
const lookedAt = new WeakMap<Ctx, Map<string, boolean>>();

const checksOf = (ctx: Ctx, requestId: string, projectId: string) =>
  ctx.repos.tasks.count("project_id = ? AND kind = 'layout_check' AND json_extract(json, '$.context.checksTaskId') = ?", [projectId, requestId]);

/**
 * Whether a final review can start, or the check of the spoken directions beside it. On a full edit with a screen
 * recorded beside the speaker, a fresh run first reads one thing: whether what fills the picture is what the editor's
 * words, skills and style ask for, all the way through. A repair settles what it would lay out another way, and both
 * then read the edit with that in: a direction found carried out before a repair could be undone by it (2026-12-17).
 *
 * A visual pass planned to keep a report up while the speaker went through it and took it down twice. Its own closing
 * look named both stretches, it went on to its highlights, and the final review passed them (2026-12-17). Asked nothing
 * but this, the same model put the layouts of three such edits right and left two good ones alone.
 */
export function layoutsSettled(ctx: Ctx, check: Task): boolean {
  const { projectId, context: { checksTaskId } } = check;
  const request = checksTaskId ? ctx.repos.tasks.get(checksTaskId) : undefined;
  const review = check.kind !== "instruction_check" ? check : request && finalReviews(ctx, request).find(r => r.state === "queued");
  if (!request || !review?.context.finalReview || request.context.reviewRepair || ctx.repos.projects.listMedia(projectId).filter(m => m.kind === "video").length < 2) return true;
  if (ctx.repos.tasks.count(`project_id = ? AND state NOT IN ('done', 'failed', 'cancelled') AND (json_extract(json, '$.context.reviewRepair.reviewedTaskId') = ?
    OR (kind = 'layout_check' AND json_extract(json, '$.context.checksTaskId') = ?))`, [projectId, request.id, request.id])) return false;
  if (checksOf(ctx, request.id, projectId)) return true;
  const looked = lookedAt.get(ctx) ?? new Map<string, boolean>();
  lookedAt.set(ctx, looked);
  if (!looked.has(review.id)) {
    looked.set(review.id, false);
    // Reading the edit takes longer than a claim may.
    void ctx.track(yieldToEditor().then(() => startFor(ctx, request, review)).catch(error => ctx.log(`[layouts] couldn't start a check for ${request.id}: ${error}`)).finally(() => {
      looked.set(review.id, true);
      ctx.bus.taskQueued({ taskId: review.id, projectId });
    }), projectId);
  }
  return looked.get(review.id)!;
}

/** Only a full edit is read: after a smaller request the rest of the video is as the editor had it. */
async function startFor(ctx: Ctx, request: Task, review: Task) {
  const { branch, version } = review.context, project = resolveBranchProject(ctx, request.projectId, branch), head = resolveTimeline(ctx, project, version);
  const { spoken, places, sources } = heardOn(ctx, project, head).screens;
  if (![...places.keys()].some(id => !spoken.has(id)) || !repairsFindings(ctx, request, head.version, branch, await readEdits(ctx, request, project, head))) return;
  // The pages the screen had open are what the check goes by.
  await screensRead(ctx, sources, SCREENS_WAIT, ctx.shutdown);
  if (!ctx.shutdown.aborted) start(ctx, request, review);
}

/** The model that reviews the edit reads its layouts: wherever the review can run, so can this. */
function start(ctx: Ctx, request: Task, { agent, model, effort, serviceTier, fast, context: { branch, branchId, version } }: Task) {
  createTask(ctx, { projectId: request.projectId, kind: "layout_check", agent, model, effort, serviceTier, fast, instruction: "Check what fills the picture on `version`.",
    context: { checksTaskId: request.id, branch, branchId, version }, createdBy: { type: "scarlet", name: "Scarlet" } });
}

/** Runs once a layout check has ended. One cut short or unreadable is tried once more, and then the final review goes ahead without it. */
export function checkLayouts(ctx: Ctx, check: Task) {
  if (check.kind !== "layout_check" || (check.state !== "done" && check.state !== "failed")) return;
  try {
    const request = requestOf(ctx, check), { branch, branchId, version } = check.context;
    const project = resolveBranchHeader(ctx, request.projectId, branch, branchId);
    if (!version || !project.head || request.retryTaskId) return;
    // The editor may have taken the edit back since.
    const { lineage, undone } = historyLineage(ctx.repos.versions.links(request.projectId), project.head);
    if (!lineage.has(version) || undone.has(version)) return;
    const duration = timelineDuration(resolveTimeline(ctx, project, version)), found = check.state === "done" ? layoutsIn(check.summary, duration) : undefined;
    if (found) {
      if (found.length) ctx.log(`[layouts] ${request.id}: ${found.length} stretch${found.length === 1 ? "" : "es"} to lay out another way`);
      return queueRepairs(ctx, request, check, found.map(f => repairOf(f, duration)));
    }
    const reason = check.state === "failed" ? taskFailureReason(check) : undefined;
    if ((!reason || check.interrupted || reason === "network" || reason === "provider_error") && checksOf(ctx, request.id, request.projectId) < 2) start(ctx, request, check);
    else ctx.log(`[layouts] ${request.id}: not read (${reason ?? "unreadable answer"})`);
  } catch (error) {
    ctx.log(`[layouts] couldn't settle ${check.id}: ${error}`);
  }
}

/** What a repair is told of a stretch: what should fill the picture there, and the editor's words it follows. */
function repairOf({ start, end, layout, shows, check, rule }: LayoutFinding, duration: number): Repairs[number] {
  return { start, end: Math.min(end, duration), check: cutText(`${check} What should fill the picture: ${layout}${shows ? ` (${shows})` : ""}.${rule ? ` The editor's words: “${rule}”` : ""}`, 600) };
}

/** What a layout check reads. A recording whose text on screen couldn't be read is left out of the pages. */
export async function layoutCheckContext(ctx: Ctx, check: Task): Promise<LayoutCheckContext> {
  const request = requestOf(ctx, check), project = resolveBranchProject(ctx, check.projectId, check.context.branch), head = resolveTimeline(ctx, project, check.context.version);
  const { words, screens } = heardOn(ctx, project, head);
  const { texts } = await screensRead(ctx, screens.sources, 4000);
  const root = ctx.repos.tasks.get(runRoot(request)) ?? request, { skills, styleSkills } = taskSkillContext(ctx, request);
  const savedShots = savedShotStretches(ctx, head), round = (n: number) => Math.round(n * 100) / 100;
  const notes = ctx.repos.notes.select("project_id = ? AND state = 'open' AND json_extract(json, '$.mediaId') IS NOT NULL", [project.id]);
  return {
    asked: root.context.asked ?? requestText(root),
    answers: requestAnswers(ctx, request),
    version: head.version,
    duration: round(timelineDuration(head)),
    skills: skills.map(skillRead),
    styles: resolvePromptStyleGuides(ctx, request, styleSkills).map(styleRead),
    ...(notes.length && { editorNotes: notes.map(n => ({ recording: project.media.find(m => m.id === n.mediaId)?.name ?? n.mediaId!, time: round(n.time), text: n.text })) }),
    ...(savedShots.length && { savedShots: savedShots.map(s => ({ ...s, start: round(s.start), end: round(s.end) })) }),
    ...layoutEvidence(head, project, words, screens, texts),
  };
}
