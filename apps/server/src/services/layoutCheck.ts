import { createHash } from "node:crypto";
import { z } from "zod/v3";
import { flattenWords, isHandOff, isProjectEditTask, LayoutFinding, requestText, type LayoutCheckResult, type Task } from "@scarlet/shared";
import { timelineDuration, type Timeline } from "@scarlet/timeline";
import { timelineWords } from "@scarlet/mcp";
import { picturesShown } from "@scarlet/mcp/brief-pictures";
import { layoutEvidence, screensBeside } from "@scarlet/mcp/layout-evidence";
import type { LayoutCheckContext } from "@scarlet/mcp/prompt";
import type { Ctx } from "../context.js";
import { badRequest } from "../errors.js";
import { waitFor } from "../events.js";
import { resolveBranchProject } from "./branches.js";
import { requestAnswers, runRoot } from "./runAttempts.js";
import { screenText } from "./screenText.js";
import { taskSkillContext } from "./skills.js";
import { resolvePromptStyleGuides, savedShotStretches } from "./styleGuides.js";
import { requestOf } from "./taskModels.js";
import { createTask, FINISHED_TASK } from "./tasks.js";
import { resolveTimeline } from "./timeline.js";
import { linkedTranscript } from "./transcriptReader.js";
import { repairsFindings, runTaskIds, skillRead, styleRead } from "./watchReviewCheck.js";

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

/**
 * Have a fresh run look at one thing on a finished version, for the run that placed its pictures: whether what fills the
 * picture is what the editor's words, skills and style ask for. Waits up to `waitMs` for what it would change.
 *
 * A visual pass planned to keep a report up while the speaker went through it and took it down twice. Its own closing
 * look named both stretches, and it went on to the highlights (2026-12-17). Asked nothing but this, the same model put
 * the layouts of three such edits right and left two good ones alone. What to do about each stretch stays with the run.
 *
 * Only a full edit with a screen recorded beside the speaker is read: after a smaller request the rest of the video is as
 * the editor had it. Asked again about the same picture, the request gets the answer it has or waits on the run already reading.
 */
export async function layoutsFor(ctx: Ctx, askerId: string, version: string, waitMs: number, signal?: AbortSignal): Promise<LayoutCheckResult> {
  const asker = ctx.repos.tasks.get(askerId);
  if (!asker || (!isProjectEditTask(asker) && !isHandOff(asker))) throw badRequest("invalid_task", "Only a request that edits the video can have its layouts checked.");
  const project = resolveBranchProject(ctx, asker.projectId, asker.context.branch), head = resolveTimeline(ctx, project, version), request = requestOf(ctx, asker);
  if (asker.agent === "api" || request.context.reviewRepair || !repairsFindings(ctx, request, head.version)) return { state: "unavailable", reason: "Only a full edit is read for its layouts." };
  const { spoken, places, sources } = heardOn(ctx, project, head).screens, deadline = Date.now() + waitMs;
  if (![...places.keys()].some(id => !spoken.has(id))) return { state: "unavailable", reason: "No screen was recorded beside the speaker." };
  // The pages the screen had open are what the check goes by, so it starts once their text is read.
  if ((await screensRead(ctx, sources, waitMs, signal)).reading) return { state: "reading" };
  const picture = createHash("sha256").update(JSON.stringify(picturesShown(head, project.media, project.settings))).digest("hex").slice(0, 32);
  const check = ctx.repos.tasks.select("project_id = ? AND kind = 'layout_check' AND state != 'cancelled' AND json_extract(json, '$.context.checksTaskId') IN (SELECT value FROM json_each(?))",
    [project.id, JSON.stringify(runTaskIds(ctx, request))], "created_at DESC, rowid DESC").find(t => t.context.layoutCheck?.picture === picture)
    ?? createTask(ctx, {
      projectId: project.id, kind: "layout_check", agent: asker.agent, model: asker.model, fast: asker.fast,
      instruction: "Check what fills the picture on `version`.",
      context: { checksTaskId: asker.id, branch: asker.context.branch, branchId: asker.context.branchId, layoutCheck: { version: head.version, picture } },
      createdBy: { type: "scarlet", name: "Scarlet" },
    });
  for (;;) {
    const now = ctx.repos.tasks.get(check.id);
    if (now?.state === "done") {
      const layouts = layoutsIn(now.summary, timelineDuration(head));
      return layouts ? { state: "read", layouts } : { state: "unavailable", reason: "The check finished without an answer." };
    }
    if (!now || FINISHED_TASK.has(now.state)) return { state: "unavailable", reason: now?.error?.trim() || "The check stopped before it finished." };
    if (signal?.aborted || Date.now() >= deadline) return { state: "reading" };
    await waitFor(ctx.bus, "ws", Math.min(500, deadline - Date.now()), e => e.type === "task.updated" && e.task.id === check.id, signal);
  }
}

/** What a layout check reads. A recording whose text on screen couldn't be read is left out of the pages. */
export async function layoutCheckContext(ctx: Ctx, check: Task): Promise<LayoutCheckContext> {
  const asker = ctx.repos.tasks.get(check.context.checksTaskId ?? "");
  if (!asker || asker.projectId !== check.projectId || !check.context.layoutCheck) throw new Error("Missing the request whose layouts are checked");
  const project = resolveBranchProject(ctx, check.projectId, check.context.branch), head = resolveTimeline(ctx, project, check.context.layoutCheck.version);
  const { words, screens } = heardOn(ctx, project, head);
  const { texts } = await screensRead(ctx, screens.sources, 4000);
  const request = requestOf(ctx, asker), root = ctx.repos.tasks.get(runRoot(request)) ?? request, { skills, styleSkills } = taskSkillContext(ctx, request);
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
