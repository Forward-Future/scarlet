import { flattenWords, requestText, type Task } from "@scarlet/shared";
import { timelineDuration, type Timeline } from "@scarlet/timeline";
import { timelineWords } from "@scarlet/mcp";
import { layoutEvidence, screensBeside } from "@scarlet/mcp/layout-evidence";
import type { LayoutCheckContext } from "@scarlet/mcp/prompt";
import type { Ctx } from "../context.js";
import { resolveBranchProject } from "./branches.js";
import { requestAnswers, runRoot } from "./runAttempts.js";
import { screenText } from "./screenText.js";
import { taskSkillContext } from "./skills.js";
import { resolvePromptStyleGuides, savedShotStretches } from "./styleGuides.js";
import { resolveTimeline } from "./timeline.js";
import { linkedTranscript } from "./transcriptReader.js";
import { request as requestOf, skillRead, styleRead } from "./watchReviewCheck.js";

type Project = ReturnType<typeof resolveBranchProject>;

/** The words a version plays, and the recordings of a screen beside them. */
function heardOn(ctx: Ctx, project: Project, version: Timeline) {
  const words = timelineWords(version, new Map(project.media.flatMap(m => {
    const transcript = m.hasAudio === false ? undefined : linkedTranscript(ctx, project.id, m.id, m.transcriptId);
    return transcript ? [[m.id, flattenWords(transcript)] as const] : [];
  })));
  return { words, screens: screensBeside(version, project.media, words) };
}

/** The text the recordings of a screen show under an edit, leaving out incomplete readings. */
async function screensRead(ctx: Ctx, sources: Array<{ id: string; from: number; to: number }>, waitMs: number) {
  const reads = (await Promise.all(sources.map(async ({ id, from, to }) => {
    const media = ctx.repos.projects.getMedia(id);
    return media ? [await screenText(ctx, media, { from, to }, { waitMs })] : [];
  }))).flat();
  return reads.filter(r => r.done && !r.error).map(r => ({ mediaId: r.mediaId, lines: r.spans, from: r.from, to: r.to }));
}

/** What a layout check reads. A recording whose text on screen couldn't be read is left out of the pages. */
export async function layoutCheckContext(ctx: Ctx, check: Task): Promise<LayoutCheckContext> {
  const request = requestOf(ctx, check), project = resolveBranchProject(ctx, check.projectId, check.context.branch), head = resolveTimeline(ctx, project, check.context.version);
  const { words, screens } = heardOn(ctx, project, head);
  const texts = await screensRead(ctx, screens.sources, 4000);
  const root = ctx.repos.tasks.get(runRoot(request)) ?? request, { skills, styleSkills } = taskSkillContext(ctx, request);
  const savedShots = savedShotStretches(ctx, head, project.settings), round = (n: number) => Math.round(n * 100) / 100;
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
