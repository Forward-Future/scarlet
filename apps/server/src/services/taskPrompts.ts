import { join } from "node:path";
import { openingPictures } from "./openingPictures.js";
import { readReview } from "./reviewProjection.js";
import { buildPromptParts, type EarlierRequest, type LayoutCheckContext } from "@scarlet/mcp/prompt";
import { HELPER_TOOLS, taskCapabilities, cutText, finishReview, harnessResumes, wellFormed, isAsideTask, isHandOff, isImageGenerate, isLearnFromVideo, isLayerCheck, isLearningCheck, isLibraryTask, isListenCheck, isProjectEditTask, isRejectRequest, isSkillEdit, isStyleGuideEdit, LIBRARY_PROJECT_ID, PROJECT_EDIT_TASK_KINDS, requestText, usesTaskWorkspace, workspaceCapabilities, type Skill, type Task, type TaskPrompt } from "@scarlet/shared";
import type { Change, MediaAsset, Project } from "@scarlet/timeline";
import type { Ctx } from "../context.js";
import { now as nowIso } from "../db.js";
import { notFound } from "../errors.js";
import { errorMessage } from "../util.js";
import { changeDiff, cutRevisionReference, passToRevise } from "./changes.js";
import { threadOf } from "./changes/common.js";
import { editReplies, isEditReply, requestInstruction } from "./editConversation.js";
import { mimeFor, styleGuidePath } from "./graphics.js";
import { instructionCheckContext, spokenToEditor } from "./instructionCheck.js";
import { watchReviewCheckSteps } from "./watchReviewCheck.js";
import { layerCheckContext } from "./layerCheck.js";
import { learningCheckContext } from "./learnings.js";
import { learnEdits } from "./learn.js";
import { listenerFor, watcherFor } from "./listening.js";
import { imageGeneratorFor } from "./imageGeneration.js";
import { wantsPromptSuggestion } from "./promptSuggestion.js";
import { taskSkillContext } from "./skills.js";
import { listTransitionPacks } from "./transitions.js";
import { listLuts } from "./luts.js";
import { resolvePromptStyleGuides, styleGuideAssetPaths, styleGuideEdits, styleGuidePreviewBackdropPath } from "./styleGuides.js";
import { pairQuestionsAndAnswers, requestAnswers, runAttempts, runRoot } from "./runAttempts.js";
import { handOffTypes, requestOf, unavailableHandOffTypes } from "./taskModels.js";
import { answerHandoffInstruction, answerInstruction, endedHandOffsInstruction, moreFoundInstruction, recoveryInstruction, savedChanges, sinceStoppedInstruction } from "./taskRecap.js";
import { activeBranchTaskStates, resolveBranchHeader } from "./branches.js";
import { rejectionContext } from "./rejection.js";
import { resolveTimeline } from "./timeline.js";
import { workspaceSummarySteps } from "./workspaceState.js";

/** What a run hears when it carries on in its own CLI session after Scarlet closed on it. */
const INTERRUPTED = "Scarlet closed while you were working on this request, and it is open again. Carry on from where you stopped. " +
  "What you saved is kept. Read the current project and change states first: the editor may have decided some of it since.";

/** What a run hears when it carries on in its own CLI session after its connection to the model dropped. */
const RECONNECTED = "Your connection dropped while you were working on this request, and it is back. Carry on from where you stopped. " +
  "What you saved is kept. Read the current project and change states first: the editor may have decided some of it since.";

/** What a run hears when it carries on in its own CLI session after the editor paused editing on it and resumed. */
const PAUSED = "The editor paused editing while you were working on this request, and has resumed it. Carry on from where you stopped. " +
  "What you saved is kept. Read the current project and change states first: the editor may have decided some of it since.";

/**
 * What a host tells the model after refusing it a tool that isn't Scarlet's, with `{tool}` for the tool's name. Gemini's
 * harness offers its own shell and file tools whatever it is launched with, so its hosts refuse them in the turn: all of
 * them on a side check, and on a request one that reaches outside the task folder or asks to leave its sandbox.
 */
const REFUSED_TOOL = "Scarlet refused {tool}: only Scarlet's own tools (the scarlet MCP server) run here, with no shell or file tools. " +
  "Carry on with the request using Scarlet's tools.";
const REFUSED_OUTSIDE = "Scarlet refused {tool}: it reaches outside your task folder or asks to leave the terminal's sandbox. " +
  "Keep your files in the task folder, get files from the web with Scarlet's web tools, " +
  "and read the project's footage and the video through Scarlet's tools. Carry on.";

type PromptOptions = { workDir?: string; fresh?: boolean; timeLimitMinutes?: number; shell?: false; layoutCheck?: LayoutCheckContext };
export function taskPrompt(...args: [Ctx, Task, PromptOptions?]) {
  return finishReview(promptSteps(...args));
}

/** The host may ask for hundreds of past edits while the editor is playing a review.
 * Use the library's 12 ms budget between turns. No transaction spans a pause. */
export async function hostTaskPrompt(ctx: Ctx, task: Task, opts: PromptOptions = {}) {
  let opening: ReturnType<typeof openingPictures> | undefined;
  const prompt = await readReview(promptSteps(ctx, task, opts, load => { opening = load(); }));
  if (!opening) return prompt;
  // A missing cache or slow external drive must never hold up editing.
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const pictures = await Promise.race([opening, new Promise<undefined>(resolve => {
      timer = setTimeout(() => resolve(undefined), 650);
    })]);
    if (pictures) return { ...prompt, instruction: wellFormed(pictures.context + "\n\n" + prompt.instruction),
      ...(pictures.promptJpeg && { promptJpeg: pictures.promptJpeg }) };
  } catch { /* The ordinary inspection tools remain available. */ }
  finally { clearTimeout(timer); }
  return prompt;
}

// Whether the host launches the CLI with its own to-do tool on, with its shell, file and web tools (every request:
// the editor's decision of 2026-11-21 that no rule in Scarlet's code picks which run gets them, so what to use them
// for is the model's call), and what it says when it refuses a tool.
function launchOptions(task: Task, aside: boolean, plans: boolean, workspaceTools: boolean, extendedCacheTtl: boolean) {
  return {
    ...(plans && { plan: true }),
    // A request may have helpers that watch, hear and read for it and change nothing (none until 2026-12-13).
    ...(isProjectEditTask(task) && !aside && !task.context.evidenceOnly && { helperTools: [...HELPER_TOOLS] }),
    ...(workspaceTools && { workspace: true }),
    ...(extendedCacheTtl && { extendedCacheTtl: true }),
    refusedTool: workspaceTools ? REFUSED_OUTSIDE : REFUSED_TOOL,
  };
}

/**
 * What the agent is told. Every host fetches this, so there is one prompt.
 * After an answer, a host that still has the CLI session that asked continues
 * it with just the answer; otherwise the answers go in the system prompt.
 */
/**
 * `shell: false`: the host relaunched the run without its harness's shell (Codex where Windows has no MXC sandbox), so
 * the prompt says what the run has, not that it has a shell.
 */
function* promptSteps(ctx: Ctx, task: Task, opts: PromptOptions = {},
  onOpening?: (load: () => ReturnType<typeof openingPictures>) => void): Generator<void, TaskPrompt> {
  const c = task.context;
  const header = task.projectId === LIBRARY_PROJECT_ID && isLibraryTask(task)
    ? undefined
    : resolveBranchHeader(ctx, task.projectId, c.branch);
  // A run that edits no video is told nothing of the video's timeline, the edit it's about or the editor's skills: a
  // look at one frame, a read for a rule, a skill's revision. An edit's area checks each asked for a prompt, up to 20.
  // A hand-off edits the video for the request that handed it the work, so it is told what a request is.
  const handOff = isHandOff(task);
  const aside = (isAsideTask(task) && !handOff) || task.kind === "skill_from_change";
  const events = ctx.repos.taskEvents.list(task.id, "questionsAndAnswers");
  const last = events.at(-1);
  // It stopped to wait for work it handed off, and hears once that it has ended.
  const ended = task.endedHandOffs;
  // It is a repair, and goes on with what the other checks found while it worked.
  const more = c.reviewRepair?.untold ? moreFoundInstruction(c.reviewRepair) : undefined;
  const goesOn = [ended && endedHandOffsInstruction(ctx, ended), more].filter(Boolean).join("\n\n");
  const answered = !goesOn && last?.type === "answer";
  // A run interrupted before it finished carries on in the CLI session it was working in, when its host still has it.
  const interrupted = !goesOn && !last && !!task.resumeRootId;
  const rootId = runRoot(task);
  // A reply already waiting on an older build may have inherited another request's session or its full text.
  const inheritedChat = isEditReply(c) && ((task.sessionWorkspaceId && task.sessionWorkspaceId !== rootId)
    || requestInstruction(task) !== task.instruction);
  const resumeSession = !opts.fresh && !inheritedChat && (goesOn || answered || interrupted)
    && task.session?.agent === task.agent && harnessResumes(task.agent) ? task.session.id : undefined;
  let cachedResumeRoot: Task | null | undefined;
  const readResumeRoot = () => {
    if (!task.resumeRootId) return null;
    if (cachedResumeRoot === undefined) cachedResumeRoot = ctx.repos.tasks.get(task.resumeRootId);
    return cachedResumeRoot;
  };
  const inheritedWorkspaceId = task.sessionWorkspaceId ?? (task.resumeRootId && resumeSession
    ? (() => {
        const root = readResumeRoot();
        return root?.session?.id === resumeSession ? root.sessionWorkspaceId : undefined;
      })()
    : undefined);
  // The run is launched with its harness's to-do tool, and asked to lay out its steps, when the harness has one and the
  // chat will show the plan. A dialogue pass shows the stages Scarlet measures and a request about one staged cut its
  // own two, and a skill edit changes no video: none is given the tool or asked, so each runs exactly as it did.
  const capabilities = taskCapabilities(task, (ctx.options.env ?? process.env).SCARLET_AGENT_CAPS);
  // A pass too: its run is the longest, and its steps are the model's to keep (passes had none until 2026-12-13).
  const plans = task.kind !== "skill_from_change" && !isAsideTask(task) && capabilities.plan;
  const workspaceTools = usesTaskWorkspace(task) && !capabilities.mcpOnly && (!isImageGenerate(task) || task.agent === "gemini");
  // A resumed attempt is told where its run stands as it starts, not as it stood when it was put back in line: the
  // editor may have decided some of what it saved while it waited behind other requests or a pause. One that carries on
  // in its own session is told only what changed since (`sinceStoppedInstruction`): the session holds the rest, and
  // never had the edits refused after its last save, the cuts a later part replaced or what the editor decided.
  const recap = !!task.resumeRootId && !(resumeSession && (goesOn || answered));
  const readBefore = () => recap
    ? ctx.repos.tasks.select("project_id = ? AND json_extract(json, '$.retryTaskId') = ?", [task.projectId, task.id])[0]
    : undefined;
  const snapshotKey = inheritedWorkspaceId ?? rootId;
  // Side checks with custom owner/version guards fall through to the full path so their errors stay intact.
  const canFastResume = Boolean(resumeSession)
    && !isLearningCheck(task) && task.kind !== "instruction_check" && task.kind !== "watch_review_check";
  const frozenSnapshot = canFastResume ? loadPromptSnapshot(ctx, snapshotKey) : undefined;
  if (resumeSession && canFastResume && frozenSnapshot !== undefined) {
    if (isSkillEdit(task) && !ctx.db.prepare("SELECT 1 FROM skills WHERE id = ?").get(c.skillId ?? "")) {
      throw notFound("the skill this request revises");
    }
    if (isStyleGuideEdit(task) && !ctx.db.prepare("SELECT 1 FROM style_guides WHERE id = ?").get(c.styleGuideId ?? "")) {
      throw notFound("the style guide this request updates");
    }
    if (isLearnFromVideo(task) && !ctx.db.prepare("SELECT 1 FROM learn_sessions WHERE id = ?").get(c.learnSessionId ?? "")) {
      throw notFound("the Learn study this request is about");
    }
    if (!aside && c.changeId && c.cutIndex !== undefined) {
      const named = ctx.repos.changes.get(c.changeId);
      if (named?.projectId === task.projectId) passToRevise(ctx, named, task.id, c.cutIndex);
    }
    if (!aside && header?.head && !ctx.repos.versions.exists(header.id, header.head)) {
      throw notFound(`version ${header.head}`);
    }
    if (c.reviewRepair?.reviewedTaskId) spokenToEditor(ctx, task);
    if (inheritedWorkspaceId && task.sessionWorkspaceId !== inheritedWorkspaceId) {
      setTaskSessionWorkspace(ctx, task.id, inheritedWorkspaceId);
    }
    const before = readBefore();
    const since = before ? sinceStoppedInstruction(ctx, before, task.resumeRootId!, task.id) : "";
    let answerProject: Pick<Project, "media"> = { media: [] };
    if (answered) {
      const ids = Array.isArray(last!.data?.mediaIds) ? last!.data.mediaIds.filter((id): id is string => typeof id === "string") : [];
      if (ids.length && header) answerProject = { media: ctx.repos.projects.assets(header.id, new Set(ids)) };
    }
    return {
      systemPrompt: wellFormed(frozenSnapshot),
      instruction: wellFormed(goesOn ? goesOn : answered ? `${answerInstruction(answerProject, last!)}\nContinue the task with that answer.`
        : `${task.resumesAfterProjectStop ? PAUSED : before?.connectionLost ? RECONNECTED : INTERRUPTED}${since ? `\n\n${since}` : ""}`),
      resumeSession,
      ...(inheritedWorkspaceId && { sessionWorkspaceId: inheritedWorkspaceId }),
      ...launchOptions(task, aside, plans, workspaceTools, isProjectEditTask(task)),
    };
  }
  const project = header ? ctx.repos.projects.withMedia(header) : undefined;
  const editSkill = isSkillEdit(task) ? ctx.repos.skills.get(c.skillId ?? "") : undefined;
  if (isSkillEdit(task) && !editSkill) throw notFound("the skill this request revises");
  const editGuideRecord = isStyleGuideEdit(task) ? ctx.repos.styleGuides.get(c.styleGuideId ?? "") : undefined;
  if (isStyleGuideEdit(task) && !editGuideRecord) throw notFound("the style guide this request updates");
  const learnRecord = isLearnFromVideo(task) ? ctx.repos.learnSessions.get(c.learnSessionId ?? "") : undefined;
  if (isLearnFromVideo(task) && !learnRecord) throw notFound("the Learn study this request is about");
  const learnSession = learnRecord
    ? {
        session: learnRecord,
        watcher: watcherFor(ctx, task),
        listener: listenerFor(ctx, task),
        earlier: learnEdits(ctx, learnRecord.id)
          .filter(t => t.id !== task.id && (!task.createdAt || !t.createdAt || t.createdAt < task.createdAt))
          .slice(-6)
          .map(t => ({
            asked: clipped(t.instruction.trim() || "Study reference videos", CHAT.asked),
            ...(t.summary?.trim() && { replied: clipped(t.summary, CHAT.message) }),
          })),
      }
    : undefined;
  const editStyleGuide = editGuideRecord
    ? {
        guide: editGuideRecord,
        assets: styleGuideAssetPaths(ctx, editGuideRecord),
        attachedIds: c.attachments?.map(a => a.id),
        hasPreview: Boolean(editGuideRecord.preview),
        ...(editGuideRecord.previewBackdrop && {
          previewBackdropPosterPath: styleGuidePreviewBackdropPath(ctx, editGuideRecord.id, "poster"),
        }),
        earlier: styleGuideEdits(ctx, editGuideRecord.id)
          .filter(t => t.id !== task.id && (!task.createdAt || !t.createdAt || t.createdAt < task.createdAt))
          .slice(-6)
          .map(t => {
            const asked = t.instruction.trim() || (t.context.attachments?.length ? `Attached ${t.context.attachments.map(a => a.name).join(", ")}` : "");
            return { asked: clipped(asked, CHAT.asked), ...(t.summary?.trim() && { replied: clipped(t.summary, CHAT.message) }) };
          }),
      }
    : undefined;
  const owner = handOff ? requestOf(ctx, task) : task;
  const notes = c.noteIds?.length ? ctx.repos.notes.select("project_id = ? AND id IN (SELECT value FROM json_each(?))", [task.projectId, JSON.stringify(c.noteIds)]) : undefined;
  // A request about one staged cut names the pass as it stood when the editor sent it. A revision ahead of it in the
  // queue, or a later part of the pass, has replaced that pass since, so the agent is told about the pass that waits now
  // and the cut's index there.
  const named = !aside && c.changeId ? ctx.repos.changes.get(c.changeId) : undefined;
  const now = named?.projectId === task.projectId && c.cutIndex !== undefined ? passToRevise(ctx, named, task.id, c.cutIndex) : undefined;
  const record = now?.change ?? named;
  let change: { change: NonNullable<typeof record>; diff?: ReturnType<typeof changeDiff> } | undefined;
  // A request about one staged cut isn't shown the whole pass's diff, so it isn't worked out.
  if (record?.projectId === task.projectId && c.cutIndex !== undefined) change = { change: record };
  else if (record?.projectId === task.projectId) {
    try {
      change = { change: record, diff: changeDiff(ctx, record) };
    } catch (err) {
      ctx.log(`[task] ${task.id} is told about ${record.id} without its diff: ${errorMessage(err)}`);
      change = { change: record };
    }
  }
  const before = readBefore();
  // Its system prompt carries the request as first asked, as the session's first prompt did, not a recap of it.
  const carriesOn = resumeSession && !answered
    ? (task.resumeRootId ? readResumeRoot() : ctx.repos.tasks.get(task.id))
    : undefined;
  const ownInstruction = requestInstruction(carriesOn?.projectId === task.projectId ? carriesOn : task);
  const rawInstruction = ownInstruction.trim()
    || (isStyleGuideEdit(task) && c.attachments?.length
      ? `Use the attached ${c.attachments.length === 1 ? "file" : "files"} (${c.attachments.map(a => a.name).join(", ")}) to update this style and render its preview.`
      : ownInstruction);
  const request = goesOn && !resumeSession
    ? `${recoveryInstruction(ctx, task, rootId)}\n${goesOn}`
    : answered && !resumeSession
    ? answerHandoffInstruction(ctx, task, before)
    : before && !resumeSession ? recoveryInstruction(ctx, before, task.resumeRootId, task.id) : rawInstruction;
  const timeline = !aside && project?.head ? resolveTimeline(ctx, project, "head") : null;
  const rejection = isRejectRequest(task) && project && record?.projectId === project.id && c.editIndex !== undefined && timeline
    ? "\n\n" + rejectionContext(ctx, project, timeline, record, c.editIndex) : "";
  // A new collection starts with an empty task folder. Interrupted attempts still resume their own artifacts.
  const warmCandidate = !c.evidenceOnly && !opts.fresh && !resumeSession && !task.resumeRootId && !last && !goesOn
    ? findWarmCandidate(ctx, task)
    : undefined;
  // A request about one staged cut is told that cut as the pass that waits now has it, after the editor's words as
  // they said them. One saved before Scarlet did this has the reference in its words already, and keeps it.
  const formatInstruction = (text: string) =>
    text + rejection + (FROZEN_CUT_REFERENCE.test(text) || !record || record.projectId !== task.projectId ? ""
      : aboutStagedCut(record, now?.index ?? c.cutIndex, c));
  // A fresh session is told the conversation it is in as it stands now: a reply about one edit just that row's, any other
  // request its thread's. A resume already has its own request and answers.
  const fullAsked = () => resumeSession || !isProjectEditTask(task) || !c.threadId ? request
    : isEditReply(c) ? followUpInstruction(ctx, task.projectId, c.threadId, request, rootId, task, undefined, project?.media)
    : threadAsItStands(ctx, task, request, undefined, project?.media);
  // Defer full thread/chat history only when a warm candidate with a snapshot actually exists, so warm misses never run
  // buildPromptParts twice and warm hits compute only the delta context.
  const deltaAsked = warmCandidate
    ? (threadOf(task) === threadOf(warmCandidate.prevTask)
        ? withoutThread(task, rawInstruction) ?? wordsOf(task)
        : threadAsItStands(ctx, task, rawInstruction, warmCandidate.sessionId, project?.media))
    : undefined;
  let instruction = formatInstruction(warmCandidate ? deltaAsked! : fullAsked());
  const baseTask = now ? { ...task, context: { ...c, changeId: now.change.id, cutIndex: now.index } } : task;
  const { skills, styleSkills, lookGuides } = aside ? { skills: [], styleSkills: [], lookGuides: [] } : taskSkillContext(ctx, task);
  const graphics = !c.evidenceOnly && project ? graphicsContext(ctx, project, task, styleSkills) : undefined;
  let workspace;
  if (!aside && !c.evidenceOnly && project && (isProjectEditTask(task) || handOff)) {
    try {
      workspace = yield* workspaceSummarySteps(ctx, project.id, task.context.branch ?? project.branch);
    } catch { /* A missing summary must not prevent the request from starting. */ }
  }
  const offeredTaskModels = handOff || c.evidenceOnly ? undefined : handOffTypes(ctx, task);
  const unavailableTaskModels = handOff || c.evidenceOnly ? undefined : unavailableHandOffTypes(ctx, task);
  const promptInput = {
    project: project ? { project, timeline } : "",
    task: { ...baseTask, instruction },
    notes,
    // A request that names no notes is told how many are open, so it needn't list them to find out.
    openNotes: aside || notes ? undefined : ctx.repos.notes.count("project_id = ? AND state IN ('open', 'in_progress') AND json_extract(json, '$.mediaId') IS NULL", [task.projectId]),
    // The editor's notes on raw files hold for every request until they take them off: each one is given them all.
    fileNotes: aside ? undefined : ctx.repos.notes.select("project_id = ? AND state = 'open' AND json_extract(json, '$.mediaId') IS NOT NULL", [task.projectId]),
    change,
    replacedPass: now && named?.id,
    // A resumed session already holds the earlier questions and answers.
    qa: resumeSession ? undefined : handOff
      ? [...(owner.context.reviewRepair?.answers ?? []), ...requestAnswers(ctx, owner)]
      : pairQuestionsAndAnswers(events),
    earlier: warmCandidate ? earlierRequests(ctx, task, warmCandidate.prevTask) : earlierRequests(ctx, task, undefined, readResumeRoot),
    otherVersions: aside || !isProjectEditTask(task) || !project ? undefined : otherVersionsSummary(ctx, project),
    workspace,
    skills,
    editSkill: editSkill ?? undefined,
    editStyleGuide,
    learnSession,
    learningCheck: isLearningCheck(task) ? learningCheckContext(ctx, task) : undefined,
    instructionCheck: task.kind === "instruction_check" ? instructionCheckContext(ctx, task) : undefined,
    watchReviewCheck: task.kind === "watch_review_check" ? yield* watchReviewCheckSteps(ctx, task) : undefined,
    spokenToEditor: spokenToEditor(ctx, task),
    layerCheck: isLayerCheck(task) ? layerCheckContext(ctx, task) : undefined,
    layoutCheck: opts.layoutCheck,
    areaCheck: task.kind === "area_check" ? task.context.areaCheck : undefined,
    listenCheck: isListenCheck(task) ? task.context.listenCheck : undefined,
    watchCheck: isListenCheck(task) ? task.context.watchCheck : undefined,
    imageGenerate: isImageGenerate(task) ? task.context.imageGenerate : undefined,
    checkIn: c.evidenceOnly ? undefined : ctx.settings().checkIn,
    // A run that edits no video writes nothing the editor reads as Scarlet talking to them.
    talkingToYou: aside || c.evidenceOnly ? undefined : ctx.settings().talkingToYou,
    promptSuggestions: !c.evidenceOnly && wantsPromptSuggestion(ctx, task),
    progressStages: isProjectEditTask(task),
    workDir: opts.workDir,
    timeLimitMinutes: opts.timeLimitMinutes,
    capabilities: { ...(workspaceTools ? workspaceCapabilities(capabilities) : capabilities), plan: plans,
      ...(opts.shell === false && { shell: false }) },
    ...graphics?.context,
    ...(!aside && !c.evidenceOnly && (() => {
      const packs = listTransitionPacks(ctx);
      return packs.length ? { transitionPacks: packs.map(p => ({ id: p.id, name: p.name, mode: p.mode, duration: p.duration })) } : {};
    })()),
    ...(!aside && !c.evidenceOnly && (() => {
      const luts = listLuts(ctx);
      return luts.length ? { savedLuts: luts.map(l => ({ name: l.name, file: l.path })) } : {};
    })()),
    // The kinds of work the editor gave other models, for a request to hand off; what a hand-off is doing, for one.
    ...(handOff && c.handOff ? { handOff: { name: c.handOff.name, description: c.handOff.description,
      request: owner.context.reviewRepair?.asked ?? owner.context.asked ?? requestText(owner), ...unknownGraphics(ctx, task, styleSkills, graphics?.libraryStyleGuides) } }
      : { taskModels: offeredTaskModels, ...(unavailableTaskModels?.length && { unavailableTaskModels }) }),
    hasListener: !aside && Boolean(listenerFor(ctx, task)),
    hasWatcher: !aside && Boolean(watcherFor(ctx, task)),
    hasImageGenerator: !aside && Boolean(imageGeneratorFor(ctx, task)),
  };
  let parts = buildPromptParts(promptInput);
  const cleanSystemPrompt = wellFormed(parts.systemPrompt);
  const warm = warmCandidate && warmCandidate.systemPrompt === cleanSystemPrompt ? warmCandidate : undefined;
  if (warmCandidate && !warm) {
    instruction = formatInstruction(fullAsked());
    parts = buildPromptParts({
      ...promptInput,
      task: { ...baseTask, instruction },
      earlier: earlierRequests(ctx, task, undefined, readResumeRoot),
    });
  }
  const { contextMessage, includesInstruction } = parts;
  const extendedCacheTtl = isProjectEditTask(task) && (
    Boolean(resumeSession || warm)
    || Boolean(offeredTaskModels?.length)
    || c.dialogueOperation === "first-cut"
    || Boolean(workspace && (workspace.mediaProcessing.ingesting > 0 || workspace.mediaProcessing.transcribing > 0))
  );
  const launch = launchOptions(task, aside, plans, workspaceTools, extendedCacheTtl);
  if (resumeSession) {
    // Freeze the static system prompt across resumes so edited skills/styles/settings mid-session never bust the cache.
    if (inheritedWorkspaceId && task.sessionWorkspaceId !== inheritedWorkspaceId) {
      setTaskSessionWorkspace(ctx, task.id, inheritedWorkspaceId);
    }
    const frozenSystemPrompt = (canFastResume ? frozenSnapshot : loadPromptSnapshot(ctx, snapshotKey)) ?? cleanSystemPrompt;
    const since = before ? sinceStoppedInstruction(ctx, before, task.resumeRootId!, task.id) : "";
    return {
      systemPrompt: wellFormed(frozenSystemPrompt),
      instruction: wellFormed(goesOn ? goesOn : answered ? `${answerInstruction(project ?? { media: [] }, last!)}\nContinue the task with that answer.`
        : `${task.resumesAfterProjectStop ? PAUSED : before?.connectionLost ? RECONNECTED : INTERRUPTED}${since ? `\n\n${since}` : ""}`),
      resumeSession,
      ...(inheritedWorkspaceId && { sessionWorkspaceId: inheritedWorkspaceId }),
      ...launch,
    };
  }
  if (warm) {
    // Carry the warm workspace owner onto this task so any Q&A pause, interrupt, or next follow-up stays in that folder.
    setTaskSessionWorkspace(ctx, task.id, warm.workspaceId);
    // The warm session already knows its task artifact directory from turn 1.
    const deltaBody = contextMessage.replace(/^Your task artifact directory is:[^\n]*(?:\n\n)?/, "").trim();
    const followUp = [
      "The editor sent a new request on this project. Current project, workspace, and task details are below; check timeline and change states if needed before editing.",
      deltaBody,
    ].filter(Boolean).join("\n\n");
    return {
      systemPrompt: warm.systemPrompt,
      instruction: wellFormed(firstMessage(followUp)),
      resumeSession: warm.sessionId,
      sessionWorkspaceId: warm.workspaceId,
      ...launch,
    };
  }
  if ((opts.fresh || inheritedChat) && task.sessionWorkspaceId) {
    setTaskSessionWorkspace(ctx, task.id, undefined);
  }
  // MCP-only hosts can deliver image tool results but carry only text in the opening message.
  if (timeline && project) onOpening?.(() => openingPictures(ctx, project, timeline, task, lookGuides,
    Boolean(promptInput.styleGuide || promptInput.libraryStyleGuides?.length),
    capabilities.mcpOnly ? { ...capabilities, images: false } : capabilities));
  savePromptSnapshot(ctx, rootId, cleanSystemPrompt);
  const rawFirst = includesInstruction
    ? (contextMessage.trim() || instruction.trim())
    : [contextMessage.trim(), instruction.trim()].filter(Boolean).join("\n\n");
  // Every reader takes the prompt: the desktop host's JSON reader refuses a message with half a character in it.
  return { systemPrompt: cleanSystemPrompt, instruction: wellFormed(firstMessage(rawFirst)),
    ...(inheritedChat && task.sessionWorkspaceId && { sessionWorkspaceId: rootId }), ...launch };
}

/**
 * Look for a warm finished CLI session from the immediately preceding project-edit request on the same project,
 * branch, host, model, and options that has a frozen static system prompt snapshot ready to compare.
 */
function findWarmCandidate(
  ctx: Ctx,
  task: Task,
): { sessionId: string; workspaceId: string; systemPrompt: string; prevTask: Task } | undefined {
  // Project sessions may already contain the original workflow or activity from other rows.
  if (!isProjectEditTask(task) || task.context.reviewRepair || isEditReply(task.context) || !harnessResumes(task.agent) || !task.hostId) return undefined;
  const branch = task.context.branch ?? "main";
  // Look at the latest non-queued project-edit task on this branch by execution activity (not only created_at <= task),
  // so an earlier-created queued task never skips past a newer running, finished, or failed task on the same branch.
  const recent = ctx.repos.tasks.select(
    `project_id = ? AND id != ? AND state != 'queued'
       AND kind IN (SELECT value FROM json_each(?))
       AND coalesce(json_extract(json, '$.context.branch'), 'main') = ?`,
    [task.projectId, task.id, JSON.stringify(PROJECT_EDIT_TASK_KINDS), branch],
    "coalesce(json_extract(json, '$.finishedAt'), json_extract(json, '$.startedAt'), created_at) DESC, rowid DESC LIMIT 1",
  );
  const prev = recent[0];
  if (!prev || prev.state !== "done" || prev.context.reviewRepair || isEditReply(prev.context)) return undefined;
  if (prev.context.branchId && task.context.branchId && prev.context.branchId !== task.context.branchId) return undefined;
  if (!prev.session?.id || prev.session.agent !== task.agent) return undefined;
  if (!prev.sessionWarmUntil || !(Date.parse(prev.sessionWarmUntil) > Date.now())) return undefined;
  if (prev.hostId !== task.hostId) return undefined;
  if ((prev.model ?? "") !== (task.model ?? "")) return undefined;
  if ((prev.effort ?? "") !== (task.effort ?? "")) return undefined;
  if (Boolean(prev.fast) !== Boolean(task.fast)) return undefined;
  if ((prev.serviceTier ?? "") !== (task.serviceTier ?? "")) return undefined;
  const workspaceId = prev.sessionWorkspaceId ?? runRoot(prev);
  // Never share a warm CLI session or workspace folder with another active task or a sibling that already claimed it.
  const prevActivity = prev.finishedAt ?? prev.startedAt ?? prev.createdAt ?? "";
  const busy = ctx.db.prepare(
    `SELECT 1 FROM tasks WHERE project_id = ? AND id != ? AND id != ?
       AND (
         (state IN ('claimed', 'running', 'waiting_for_user')
           AND (id = ? OR json_extract(json, '$.resumeRootId') = ? OR json_extract(json, '$.sessionWorkspaceId') = ?
                OR json_extract(json, '$.session.id') = ?))
         OR (json_extract(json, '$.sessionWorkspaceId') = ?
           AND (state = 'queued'
                OR (coalesce(json_extract(json, '$.finishedAt'), json_extract(json, '$.startedAt'), created_at), rowid)
                   > (?, (SELECT rowid FROM tasks WHERE id = ?))))
       ) LIMIT 1`,
  ).get(task.projectId, task.id, prev.id, workspaceId, workspaceId, workspaceId, prev.session.id, workspaceId, prevActivity, prev.id);
  if (busy) return undefined;
  const snapshot = loadPromptSnapshot(ctx, workspaceId);
  if (!snapshot) return undefined;
  return { sessionId: prev.session.id, workspaceId, systemPrompt: snapshot, prevTask: prev };
}

function setTaskSessionWorkspace(ctx: Ctx, taskId: string, workspaceId: string | undefined): void {
  const existing = ctx.repos.tasks.get(taskId);
  if (!existing || existing.sessionWorkspaceId === workspaceId) return;
  ctx.repos.tasks.put({ ...existing, sessionWorkspaceId: workspaceId });
}

/** Load the frozen static system prompt saved when a run first started (for exact prefix reuse on resume / follow-up). */
export function loadPromptSnapshot(ctx: Ctx, taskId: string): string | undefined {
  const row = ctx.db.prepare("SELECT system_prompt FROM task_prompt_snapshots WHERE task_id = ?").get(taskId) as { system_prompt: string } | undefined;
  return row?.system_prompt;
}

/** Save the static system prompt for a run root if the task exists in SQLite (unit tests may pass synthetic tasks). */
export function savePromptSnapshot(ctx: Ctx, taskId: string, systemPrompt: string): void {
  const exists = ctx.db.prepare("SELECT 1 FROM tasks WHERE id = ?").get(taskId);
  if (!exists) return;
  ctx.db.prepare("INSERT OR REPLACE INTO task_prompt_snapshots (task_id, system_prompt, created_at) VALUES (?, ?, ?)").run(taskId, systemPrompt, nowIso());
}

/**
 * Graphics a hand-off's brief names by id that none of its styles has. A brief once named `gfx_mb_split`, a layout its
 * style didn't have and ruled out, and half the graphics were made in it (2026-12-05).
 */
function unknownGraphics(
  ctx: Ctx,
  task: Task,
  activeSkills: readonly Skill[],
  libraryStyleGuides?: ReturnType<typeof resolvePromptStyleGuides>,
): { unknownGraphics?: string[] } {
  const named = [...new Set(task.instruction.match(/\bgfx_[A-Za-z0-9_-]+/g) ?? [])];
  if (!named.length) return {};
  const guides = libraryStyleGuides ?? resolvePromptStyleGuides(ctx, task, activeSkills);
  const known = new Set(guides.flatMap(g => [...g.graphics, ...(g.shots ?? []).flatMap(shot => shot.designs ?? [])].map(gr => gr.id)));
  const unknown = named.filter(id => !known.has(id));
  return unknown.length ? { unknownGraphics: unknown } : {};
}

/**
 * What the editor gave a request for its graphics: the files attached to it and the project's style guide. A request that edits no video is given none.
 */
function graphicsContext(ctx: Ctx, project: Project, task: Task, activeSkills: readonly Skill[]) {
  if (task.kind === "skill_from_change" || (isAsideTask(task) && !isHandOff(task))) {
    return { context: {}, libraryStyleGuides: undefined };
  }
  const attachments = (task.context.attachments ?? []).map(a => ({ ...a, mime: a.mime ?? mimeFor(a.name), path: join(ctx.paths.attachments(project.id), a.id, a.name) }));
  const guide = project.styleGuide;
  const guidePath = styleGuidePath(ctx, project.id, guide);
  const libraryStyleGuides = resolvePromptStyleGuides(ctx, task, activeSkills);
  const fallback = libraryStyleGuides.length && !libraryStyleGuides.some(g => g.reason === "default")
    ? ctx.db.prepare("SELECT id, name FROM style_guides WHERE is_default = 1 ORDER BY name COLLATE NOCASE ASC LIMIT 1").get() as { id: string; name: string } | undefined
    : undefined;
  return {
    libraryStyleGuides,
    context: {
      ...(attachments.length && { attachments }),
      ...(guide && { styleGuide: { name: guide.name, text: guide.text, ...(guidePath && { path: guidePath, mime: mimeFor(guidePath) }) } }),
      ...(libraryStyleGuides.length && { libraryStyleGuides, ...(fallback && !libraryStyleGuides.some(g => g.id === fallback.id) && { defaultStyleGuide: { name: fallback.name } }) }),
    },
  };
}

/**
 * The request as a CLI's first message. Claude Code takes a message that begins with "/" for one of its own slash
 * commands. Finding none of that name, it tells the model the command did not run and to say it isn't installed, and
 * a pass then opened its reply with "The /<command> command isn't installed in this session" (2026-11-07).
 * A lead-in keeps the editor's words as typed and out of the CLI's command parser. The system prompt carries the
 * instruction as well, unchanged.
 */
function firstMessage(instruction: string) {
  return instruction.startsWith("/") ? `The editor's request: ${instruction}` : instruction;
}

/**
 * How much of the chat a request is told: its latest requests, and of each what fits on a screen. A pass can post
 * hundreds of updates and save dozens of parts, and the newest say where it ended.
 */
// The chat the prompt carries: the editor's words whole up to a long brief's length (rule 2: never cut down before the
// model reads them; until 2026-12-13 they were cut at 600 characters), Scarlet's own words shorter, older requests left
// out once the whole passes its budget.
const CHAT = { requests: 6, chars: 12000, asked: 6000, told: 3, message: 800, edits: 3 };

const clipped = (text: string, max: number) => (text.trim().length > max ? `${cutText(text.trim(), max).trimEnd()}…` : text.trim());

type ConversationEvents = Record<string, ReturnType<Ctx["repos"]["taskEvents"]["list"]>>;

/** The latest things Scarlet showed the editor while it worked on a request, over all its attempts, each said once. */
function toldEditor(ctx: Ctx, attempts: Task[], byTask?: ConversationEvents): string[] {
  const said = attempts.flatMap(t => (byTask && Object.hasOwn(byTask, t.id) ? byTask[t.id]! : ctx.repos.taskEvents.list(t.id, "conversation")))
    .filter(e => e.type === "log").map(e => clipped(e.text, CHAT.message));
  return said.filter((text, i) => text && text !== said[i - 1]).slice(-CHAT.told);
}

/** How a follow-up's words begin when they carry its thread (`followUpInstruction`). */
const FOLLOW_UP = "This continues an earlier request in the same thread.";

/** What the editor asked, without the thread it was saved with. */
const wordsOf = (task: Task) => task.context.asked ?? task.context.message ?? task.instruction;

/**
 * Whether a request is told its thread: a follow-up is, and the request the thread began with, which others may have
 * followed by the time it is tried again. A revision sent from an edit's card is told its own words alone.
 */
function toldThread(ctx: Ctx, task: Task): boolean {
  if (task.instruction.startsWith(FOLLOW_UP)) return true;
  let first = ctx.repos.tasks.get(threadOf(task));
  while (first && first.id !== task.id) first = first.retryTaskId ? ctx.repos.tasks.get(first.retryTaskId) : null;
  return !!first;
}

/**
 * A request's tries in parts, each up to one that closed with words the editor read: the last, and any before it that
 * ended without its transcripts. The parts that closed in the session `kept` are left out. A session that carried the
 * request on lacks the others' closing words alone: it was told the rest of what came before.
 */
function upToClosings(tries: Task[], kept?: string): Task[][] {
  const parts: Task[][] = [[]];
  for (const t of tries) {
    parts.at(-1)!.push(t);
    if (t.state === "done") parts.push([]);
  }
  return parts.filter(part => part.length && (!kept || part.at(-1)!.session?.id !== kept));
}

/**
 * Whether the session `kept` worked in holds a request that another ran: `kept` was told of each sent before it that had
 * ended when it began, its own thread's only if it is told its thread. The claim after an answer moves `startedAt` on,
 * so when that session's first prompt was built counts too. A run that went on in an earlier request's session has no
 * such prompt, and its first event stands in for it.
 */
function heldBy(ctx: Ctx, kept: Task): (first: Task, last: Task) => boolean {
  const root = runRoot(kept), run = runAttempts(kept.projectId, root);
  const attempts = ctx.repos.tasks.select(run.where, run.params, "created_at, rowid");
  const sent = attempts[0]!;
  const told = attempts.find(t => t.session?.id === kept.session?.id) ?? kept;
  const { at } = ctx.db.prepare(`SELECT coalesce((SELECT created_at FROM task_prompt_snapshots WHERE task_id = ?),
    (SELECT min(at) FROM task_events WHERE task_id = ?)) AS at`).get(root, told.id) as { at: string | null };
  const began = [told.startedAt, at].filter(time => !!time).sort()[0] ?? "";
  return (first, last) => first.createdAt! < sent.createdAt! && !!last.finishedAt && last.finishedAt <= began
    && (threadOf(first) !== threadOf(kept) || toldThread(ctx, sent));
}

/**
 * The project's chat before `task`, oldest first: what the editor asked in its latest earlier requests and what
 * Scarlet told them. The requests of the task's own thread are left out: its words carry them (`followUpInstruction`).
 * A run that edits no video is told none of it. `kept`: the request whose session goes on with this one, which is told
 * only what that session doesn't hold. A follow-up to it is sent its new words alone, so its thread's are told here.
 */
export function earlierRequests(ctx: Ctx, task: Task, kept?: Task, readResumeRoot?: () => Task | null): EarlierRequest[] {
  if (!isProjectEditTask(task) || isEditReply(task.context)) return [];
  const root = runRoot(task);
  const thread = kept && threadOf(kept) === threadOf(task) && toldThread(ctx, task) ? undefined : threadOf(task);
  const held = kept && heldBy(ctx, kept);
  // A resumed attempt is told the chat as it stood when its request was first sent.
  const since = (task.resumeRootId && (readResumeRoot ? readResumeRoot() : ctx.repos.tasks.get(task.resumeRootId))?.createdAt) || task.createdAt;
  const branch = task.context.branch ?? "main";
  const before = ctx.repos.tasks.select("project_id = ? AND created_at < ? AND kind IN (SELECT value FROM json_each(?))",
    [task.projectId, since, JSON.stringify(PROJECT_EDIT_TASK_KINDS)], "created_at DESC, rowid DESC LIMIT 60");
  const roots = [...new Set(before.filter(t => runRoot(t) !== root && threadOf(t) !== thread && (t.context.branch ?? "main") === branch).map(runRoot))];
  const out: EarlierRequest[] = [];
  let chars = 0;
  for (const id of roots) {
    if (out.length === CHAT.requests) break;
    const run = runAttempts(task.projectId, id);
    const attempts = ctx.repos.tasks.select(run.where, run.params, "created_at, rowid");
    const first = attempts[0], last = attempts.at(-1);
    // A request the editor had Scarlet try again is said once, by the try that took its place.
    if (!first || first.context.reviewRepair || first.context.mediaFollowUp || !last || last.retryTaskId || held?.(first, last)) continue;
    // All the session that ran its last try lacks is how an earlier one had closed.
    const ran = !!kept && last.session?.id === kept.session?.id;
    const replied = ran ? "" : clipped(last.summary?.trim() || last.reply?.trim() || "", CHAT.message);
    const eventsByTask = ran ? undefined : ctx.repos.taskEvents.conversations(attempts.map(t => t.id));
    const told = upToClosings(attempts, kept?.session?.id).flatMap(part => {
      // A pass's own words are its reply.
      const end = part.at(-1)!, closed = end === last ? "" : clipped(end.reply?.trim() || end.summary?.trim() || "", CHAT.message);
      return [...(ran ? [] : toldEditor(ctx, part, eventsByTask)), ...(closed && closed !== replied ? [closed] : [])];
    });
    if (ran && !told.length) continue;
    const answers = (ran ? [] : attempts).flatMap(t => pairQuestionsAndAnswers(eventsByTask![t.id] ?? [])).slice(-2)
      .map(p => ({ question: clipped(p.question, CHAT.message), answer: clipped(p.answer, CHAT.message) }));
    // A proposal a later part or a revision took over is closed by Scarlet: what replaced it is listed instead.
    const saved = ran ? [] : savedChanges(ctx, attempts).filter(c => !(c.state === "rejected" && c.replacedBy));
    const edits = saved.slice(-CHAT.edits).map(c => `"${clipped(c.description, 200)}" (change ${c.id}, ${c.state})`);
    if (saved.length > edits.length) edits.unshift(`${saved.length - edits.length} earlier`);
    const request: EarlierRequest = {
      asked: clipped(first.context.asked ?? first.context.message ?? first.instruction, CHAT.asked),
      ...(told.length && { told }),
      ...(answers.length && { answers }),
      ...(replied && { replied }),
      ...(edits.length && { edits }),
      ...(last.state === "failed" || last.state === "cancelled" ? { standing: "It stopped before it finished." }
        : last.state !== "done" && { standing: "It hasn’t finished yet." }),
    };
    chars += JSON.stringify(request).length;
    if (out.length && chars > CHAT.chars) break;
    out.unshift(request);
  }
  return out;
}

/** How many other versions exist in this project besides the one being edited, and how many are currently being edited. */
export function otherVersionsSummary(ctx: Ctx, project: Project): { current: string; count: number; editing?: number } | undefined {
  const current = project.branch ?? "main";
  const others = ctx.db.prepare("SELECT name FROM cut_branches WHERE project_id = ? AND name != ? AND head IS NOT NULL")
    .all(project.id, current) as Array<{ name: string }>;
  if (!others.length) return undefined;
  const active = project.editingPaused ? undefined : activeBranchTaskStates(ctx, project.id);
  const editing = active
    ? others.filter(b => {
      const state = active.get(b.name);
      return state === "claimed" || state === "running";
    }).length
    : 0;
  return { current, count: others.length, ...(editing > 0 && { editing }) };
}

/**
 * All that `request` asks, without the thread it was saved with. That can be more than the words the chat shows: a
 * request tried again says what it was answered, and one Scarlet sent says why. Undefined if its words aren't found.
 */
function withoutThread(task: Task, request: string): string | undefined {
  if (!request.startsWith(`${FOLLOW_UP}\n`)) return request;
  const now = "\n\nNow: ", at = request.lastIndexOf(now + wordsOf(task).trimEnd());
  return at < 0 ? undefined : request.slice(at + now.length);
}

/**
 * `request` with its thread as it stands now. A follow-up is saved with the thread it was sent to: sent while an earlier
 * request still works, that lacks what Scarlet went on to ask, hear, save and say before the follow-up's turn came. The
 * request a thread began with is saved alone, and tried again later it comes after those sent since.
 */
function threadAsItStands(ctx: Ctx, task: Task, request: string, keptSession?: string, media?: readonly MediaAsset[]): string {
  const asks = withoutThread(task, request);
  return asks === undefined || !toldThread(ctx, task) ? request
    : followUpInstruction(ctx, task.projectId, threadOf(task), asks, runRoot(task), undefined, keptSession, media);
}

/** Requests with their tries, oldest first. A quit, a pause or a Retry starts a new try, and new words a new request. */
function byRequest(tasks: Task[]): Task[][] {
  const requests: Task[][] = [];
  for (const t of tasks) {
    const tries = requests.find(r => r.at(-1)!.retryTaskId === t.id && wordsOf(r.at(-1)!) === wordsOf(t));
    if (tries) tries.push(t);
    else requests.push([t]);
  }
  return requests;
}

/**
 * A follow-up in a thread that already has history: give the agent the gist of
 * what happened so far, keep what the person said in context.message. An earlier request the app worded for the
 * person reads as what it asked: its name in the chat, "Undo", doesn't say which edit was put back.
 * `keptSession`: the session being told. A request it ran is only named, but for how an earlier try of it had closed.
 */
export function followUpInstruction(ctx: Ctx, projectId: string, threadId: string, text: string, before?: string, target?: Task, keptSession?: string, media?: readonly MediaAsset[]): string {
  // The editor's requests only: a hand-off shares its request's thread, and what it did is in that request's reply.
  const thread = ctx.repos.tasks.select("project_id = ? AND coalesce(json_extract(json, '$.context.threadId'), id) = ? AND kind IN (SELECT value FROM json_each(?))",
    [projectId, threadId, JSON.stringify(PROJECT_EDIT_TASK_KINDS)], "created_at ASC, rowid ASC");
  // A request that waited in the queue, or was reworded there, is told what was asked before it. Its own earlier tries
  // are told with its words.
  const at = before ? thread.findIndex(t => t.id === before) : -1;
  if (target && at < 0) return text;
  const all = byRequest(thread);
  const own = all.find(tries => tries.some(t => t.id === before));
  const earlier = all.filter(tries => tries !== own && (at < 0 || thread.indexOf(tries[0]!) < at));
  const requests = target ? byRequest(editReplies(ctx, target, earlier.flat())) : earlier;
  if (!requests.length) return text;
  const recentChanges = target ? [] : ctx.repos.changes
    .select("project_id = ? AND json_extract(json, '$.threadId') = ? AND coalesce(json_extract(json, '$.taskId'), '') NOT IN (SELECT value FROM json_each(?))",
      [projectId, threadId, JSON.stringify(own?.map(t => t.id) ?? [])], "created_at DESC, rowid DESC LIMIT 5")
    .reverse();
  const lines = [FOLLOW_UP];
  // Their tries as they were made: a request carried on after later ones is the latest Scarlet worked on.
  const tasks = thread.filter(t => requests.some(tries => tries.includes(t)));
  // What Scarlet showed the editor while it worked on the latest of them: its closing words can point back at it
  // ("I shared the links above"), and the editor's next words can too.
  const recent = new Set(tasks.filter(t => requests.some(tries => tries.at(-1) === t)).slice(-CHAT.told));
  const partsByRequest = requests.map(tries => upToClosings(tries, keptSession));
  const recentIds = [...new Set(requests.flatMap((tries, i) => {
    const t = tries.at(-1)!, ran = !!keptSession && t.session?.id === keptSession;
    return !ran && recent.has(t) ? partsByRequest[i]!.flat().map(p => p.id) : [];
  }))];
  const conversations = recentIds.length ? ctx.repos.taskEvents.conversations(recentIds) : undefined;
  // Carry recent Q&A decisions from earlier turns in the thread so a follow-up (including on another model) honors them.
  const qaByTask = new Map<string, Array<{ question: string; answer: string }>>();
  let qaTotal = 0;
  for (let i = tasks.length - 1; i >= 0 && qaTotal < 6; i--) {
    const t = tasks[i]!;
    const events = conversations && Object.hasOwn(conversations, t.id)
      ? conversations[t.id]!
      : ctx.repos.taskEvents.list(t.id, "questionsAndAnswers");
    const pairs = pairQuestionsAndAnswers(events);
    if (!pairs.length) continue;
    const kept = pairs.slice(-(6 - qaTotal));
    qaByTask.set(t.id, kept);
    qaTotal += kept.length;
  }
  let projectMedia = media;
  if (projectMedia === undefined) {
    const mediaIds = new Set<string>();
    for (const tries of requests) {
      const t = tries.at(-1)!;
      if (!(keptSession && t.session?.id === keptSession) && t.context.mediaIds?.length) {
        for (const id of t.context.mediaIds) mediaIds.add(id);
      }
    }
    projectMedia = mediaIds.size && ctx.repos.projects.header(projectId)
      ? ctx.repos.projects.assets(projectId, mediaIds)
      : [];
  }
  for (let i = 0; i < requests.length; i++) {
    const tries = requests[i]!;
    const t = tries.at(-1)!, ran = !!keptSession && t.session?.id === keptSession;
    lines.push(t.context.reviewRepair ? "- Scarlet followed up during final review."
      : t.context.mediaFollowUp ? "- Scarlet checked new footage for open To dos." : `- Asked: ${wordsOf(t)}`);
    if (!ran && t.context.mediaIds?.length) {
      const refs = t.context.mediaIds.map(id => {
        const m = projectMedia.find(asset => asset.id === id);
        return m ? `"${m.name}" (${m.kind}, mediaId ${m.id})` : `mediaId ${id}`;
      }).join(", ");
      lines.push(`  Referenced project media: ${refs}`);
    }
    // A pass's own words are handed on to the try that carries it on. They are said once.
    const said = new Set<string | undefined>();
    for (const part of partsByRequest[i]!) {
      if (!ran && recent.has(t)) for (const told of toldEditor(ctx, part, conversations)) lines.push(`  You told the editor: ${told.replace(/\n+/g, "\n  ")}`);
      for (const { question, answer } of ran ? [] : part.flatMap(p => qaByTask.get(p.id) ?? [])) {
        lines.push(`  Asked editor: ${question}`);
        lines.push(`  Editor answered: ${answer}`);
      }
      const end = part.at(-1)!, summary = end.summary?.trim(), reply = end.reply?.trim();
      if (summary && !said.has(summary)) lines.push(`  You replied: ${summary}`);
      if (reply && reply !== summary && !said.has(reply)) lines.push(`  ${summary ? "Your reply to the editor" : "You replied"}: ${reply}`);
      said.add(summary).add(reply);
    }
  }
  if (recentChanges.length) {
    // A proposal a revision replaced is stored as rejected, though the editor decided nothing about it.
    const changeState = (c: (typeof recentChanges)[number]) =>
      c.state === "rejected" && c.replacedBy ? `replaced by ${c.replacedBy}, which holds its cuts now; the editor made no decision on it` : c.state;
    for (const change of recentChanges.slice(0, -1)) {
      lines.push(`Earlier change: "${change.description}" (${changeState(change)}).`);
    }
    const last = recentChanges.at(-1)!;
    lines.push(`Latest change: "${last.description}" (${changeState(last)}).`);
  }
  lines.push("", `Now: ${text}`);
  return lines.join("\n");
}

/** How a request saved before 2026-11-30 carries the reference to its cut: written into its words when it was sent. */
const FROZEN_CUT_REFERENCE = /\n\nThis feedback is about one staged cut only/;

/**
 * What Scarlet told the editor about the one staged cut a request is about, as a revision sent from that cut's card
 * says it: why it was proposed and how it was assessed, read from `pass`, the pass that waits now, where the cut is
 * `index`. A call can be sent back this way while its pass still runs. Empty when the request isn't about one.
 */
function aboutStagedCut(pass: Change, index: number | undefined, context: Task["context"]): string {
  const { time } = context;
  return index !== undefined && time !== undefined ? cutRevisionReference(pass, { cutIndex: index, time, end: context.end, clipIds: context.clipIds ?? [],
    version: context.version, mediaId: context.mediaId, markedRange: context.markedRange }) : "";
}
