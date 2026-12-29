/**
 * The Scarlet MCP server: the tools an AI editor uses to read a project and
 * propose changes. Everything goes through a `ScarletClient`; the server can
 * be run over stdio (see cli.ts) or embedded in-process.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod/v3";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  agentCapabilities,
  taskCapabilities,
  apiPathId,
  canImportRequestedMedia,
  isProjectEditTask,
  ScarletApiError,
  SOURCE_AUDIO_MOST,
  taskDialogueOperation,
  toolWait,
  usesTaskWorkspace,
  workspaceCapabilities,
  type AgentCapabilities,
  type Listener,
  type AgentId,
  type ProjectSummary,
  type ScarletClient,
  type Task,
  type TaskEvent,
  type UnreadGuide,
} from "@scarlet/shared";
import type { Author } from "@scarlet/timeline";
import { registerChangeAndAssetTools, registerExportAndTaskTools, type TaskModelOffer } from "./admin-tools.js";
import { toolAnnotations } from "./annotations.js";
import { ALWAYS_LOAD, listToolsBriefly } from "./brief-tools.js";
import { DialogueEvidence } from "./dialogue-decisions.js";
import { registerDialogueReviewTools } from "./dialogue-review-tools.js";
import { registerDialogueTools } from "./dialogue-tools.js";
import { keptEditsNote } from "./editor-kept.js";
import { registerGraphics } from "./graphics-tools.js";
import { registerColorTools } from "./color-tools.js";
import { listening, registerInspectionTools, watching } from "./inspection-tools.js";
import { unsharedShape, watchRefusedArguments } from "./mcp-schema.js";
import { readArgumentNames, toolsTaking } from "./argument-names.js";
import { registerMediaReplace } from "./media-replace-tools.js";
import { registerMediaImportTools } from "./media-import-tools.js";
import { registerMediaReadTools } from "./media-read-tools.js";
import { createMediaSession } from "./media-session.js";
import { createRevisionTracker, createSessionErrorHelpers } from "./media-state.js";
import { registerPerception } from "./perception-tools.js";
import { pickLatestProject, resolveProjectSelection, sortProjectsNewestFirst } from "./project-selection.js";
import { createExplained } from "./explained.js";
import { createProposePipeline } from "./propose-pipeline.js";
import type { StagedReviewState } from "./staged-review.js";
import { createShots } from "./shots.js";
import { createStoppedCalls, currentCall, type ToolCall } from "./stopped-calls.js";
import { registerTimelineTools } from "./timeline-tools.js";
import {
  describeError,
  errorResult,
  errorText,
  json,
  MediaPreparing,
  text,
  toolDiagnostics,
  toolRefusal,
  unmeasured,
  unmeasuredLine,
  type McpToolName,
  type ToolRegistrar,
  type ToolResult,
} from "./tool-result.js";
import { mediaRoom } from "./media-room.js";
import { readArtifact, removeSessionFiles, writeArtifact } from "./workspace-files.js";
import { registerLearnTools } from "./learn-tools.js";
import { registerWorkspaceTools } from "./workspace-tools.js";
import { unreadGuideNote } from "./unread-guides.js";

export { SCARLET_TOOL_NAMES, type ScarletToolName } from "@scarlet/shared";
export { doubledSoundText, validateOps } from "./timeline-validation.js";
export { transcriptionNote } from "./media-state.js";

const SKILL_FROM_CHANGE_TOOLS: ReadonlySet<string> = new Set(["task_log", "task_question", "change_get", "timeline_get", "skill_save_from_change"]);
const IMAGE_TOOLS: ReadonlySet<string> = new Set(["frame_contact_sheet", "frame_contact_sheet_batch", "media_frame", "timeline_frame", "sound_picture"]);
const SKILL_EDIT_TOOLS: ReadonlySet<string> = new Set(["task_log", "task_question", "skills_list", "skill_save_edit"]);
const STYLE_GUIDE_EDIT_TOOLS: ReadonlySet<string> = new Set([
  "task_log",
  "task_question",
  "attachment_read",
  "style_guide_get",
  "style_guide_update",
  "style_guide_preview_render",
  "style_guide_preview_get",
  "style_guide_preview_backdrop",
]);
const LEARN_TOOLS: ReadonlySet<string> = new Set([
  "task_log",
  "task_question",
  "skills_list",
  "learn_session_get",
  "learn_video_frame",
  "learn_video_clip",
  "learn_video_audio",
  "learn_watch",
  "learn_listen",
  "learn_save_draft",
  "learn_preview_render",
]);
/** An explicitly read-only request may inspect project evidence and save frames or captures in its own task folder.
 * Allow-list at registration so neither direct calls nor the brief tool dispatcher can reach a writer or another run. */
const EVIDENCE_TOOLS: ReadonlySet<string> = new Set([
  "project_get", "timeline_get", "timeline_at", "timeline_transcript", "timeline_frame", "timeline_join_audit",
  "transcript_get", "transcript_search", "media_profile", "waveform_get", "sound_picture", "source_audio", "watch_video",
  "screen_text", "screen_reading", "screen_motion", "media_frame", "frame_contact_sheet", "frame_contact_sheet_batch",
  "color_analyze", "color_match", "color_track", "faces", "notes_list", "skills_list", "style_guide_get", "attachment_read", "web_capture", "web_search",
]);
/** A learning check reads one request for a standing rule. It can read the editor's skills and offer a rule, and nothing else. */
const LEARNING_CHECK_TOOLS: ReadonlySet<string> = new Set(["skills_list", "learning_suggest"]);
/** Only read the recording and playback. Legacy checks cannot write to the edit. */
const INSTRUCTION_CHECK_TOOLS = new Set(["timeline_get", "timeline_at", "timeline_transcript", "timeline_frame",
  "source_audio", "watch_video", "playback_confirm", "transcript_get"]);
/** The independent reviewer can inspect a saved version and answer in words. */
const WATCH_REVIEW_CHECK_TOOLS = new Set(["color_analyze", "timeline_get", "timeline_at", "timeline_transcript", "timeline_frame", "timeline_join_audit", "source_audio", "watch_video",
  "media_frame", "frame_contact_sheet", "frame_contact_sheet_batch", "playback_confirm", "screen_text", "screen_reading", "transcript_search", "style_guide_get", "skills_list"]);
/** A layer check reads one request and the skills it names. */
const SKILL_READING_TOOLS: ReadonlySet<string> = new Set(["skills_list"]);
/** A layout check reads what fills a finished edit's picture, along with the editor's skills and style guides. */
const LAYOUT_CHECK_TOOLS: ReadonlySet<string> = new Set(["skills_list", "style_guide_get"]);
/** An area check looks at one frame and says what of it viewers may see, and nothing else. */
const AREA_CHECK_TOOLS: ReadonlySet<string> = new Set(["media_frame", "screen_area"]);
/**
 * A listen hears one passage for a request whose model can't, and answers in words: it plays the passage, and nothing
 * else. A watch (a listen with `watchCheck`) watches one stretch the same way.
 */
const LISTEN_CHECK_TOOLS: ReadonlySet<string> = new Set(["source_audio"]);
const WATCH_CHECK_TOOLS: ReadonlySet<string> = new Set(["watch_video"]);
/** An image-generation helper downloads prepared references (when any) and submits the generated image file. */
const IMAGE_GENERATE_TOOLS: ReadonlySet<string> = new Set(["image_prepare_references", "image_submit"]);
/**
 * A harness with tool search (Claude Code's `ToolSearch`) lists tools by name and loads a definition when the model
 * looks it up; these are sent whole from the start of a request, as small tools nearly every request reads. The one
 * that opens a guide is among them, so reading one is a single step: runs seldom opened any (rule 17). A side check or
 * a skill revision has only a few tools, so all of them are, and no turn goes on a search. Claude Code cuts an upfront
 * description at 4,096 characters, so each of these stays under that (`tools.test.ts`). A harness that lists tools
 * briefly (Gemini's) gets the same tools whole, and the rest through `tool_call` (`brief-tools.ts`).
 */
export const ALWAYS_LOADED_TOOLS: ReadonlySet<string> = new Set(["project_get", "timeline_get", "task_log", "task_question", "skills_list"]);
const FEW_TOOL_TASKS: ReadonlySet<string> = new Set(["area_check", "listen_check", "image_generate", "instruction_check", "watch_review_check", "layer_check", "layout_check", "learning_check", "skill_edit", "style_guide_edit", "learn_from_video", "skill_from_change"]);
/** Tools a request that only tightens local pauses refuses: it saves classified pauses with dialogue_apply_cuts. */
const NOT_FOR_LOCAL_PAUSES: ReadonlySet<string> = new Set(["narration_options", "narration_generate", "media_find", "media_import", "media_wait", "timeline_propose", "timeline_first_cut", "timeline_sync_multicam", "timeline_switch_cameras", "timeline_crossfade_audio", "timeline_framing", "timeline_picture_sync", "version_create", "captions_generate", "captions_import_srt", "asset_add", "image_generate", "lut_create", "style_guide_sound_import", "style_guide_media_import", "dialogue_check_repeats", "edit_manage", "mix_manage", "version_restore", "task_manage", "project_update", "media_manage", "note_manage", "learning_manage", "skill_manage", "style_guide_manage", "settings_update", "export_manage"]);
const PASS_WIDE_TOOLS: ReadonlySet<string> = new Set(["timeline_propose", "timeline_first_cut", "timeline_sync_multicam", "timeline_switch_cameras", "timeline_crossfade_audio", "timeline_transition", "timeline_framing", "timeline_picture_sync", "version_create", "captions_generate", "captions_import_srt", "dialogue_apply_cuts", "dialogue_review_save", "edit_manage", "mix_manage", "version_restore", "task_manage", "project_update", "media_manage", "export_manage"]);

/** Workspace controls a hand-off doesn't get: it does one piece of a request's work and reads the workspace only. */
const NOT_FOR_HAND_OFFS: ReadonlySet<string> = new Set(["edit_manage", "mix_manage", "version_restore", "task_manage", "project_update", "media_manage", "learning_manage", "skill_manage", "style_guide_manage", "settings_update", "export_manage"]);
/** What records the editor's own decisions about earlier edits. A final review's repair saves its fix as an edit instead. */
const NOT_FOR_REPAIRS: ReadonlySet<string> = new Set(["edit_manage", "version_restore"]);

/** When the tool call under way has to have answered by, in ms since the epoch: its harness's tool wait from when it began. */
const callDeadline = new AsyncLocalStorage<number>();

export interface ScarletMcpContext {
  /** Initial project id, or `"latest"` / omitted when `allowProjectSwitch` is true. */
  projectId?: string;
  /**
   * Allow listing and switching projects in standalone MCP sessions (when no Scarlet task is assigned).
   * Exposes `project_list` and `project_select`. Refused when `taskId` or `task` is set.
   */
  allowProjectSwitch?: boolean;
  /**
   * Automatically target the most recently updated non-archived project (refreshed on `project_get`
   * and lazily before the first tool call). Only valid when `allowProjectSwitch` is true.
   */
  followLatest?: boolean;
  /** How long a cut or an edge check waits for word alignment to reach it. Tests shorten it. */
  alignmentWaitMs?: number;
  /** Time budget for each collection of slow join measurements. */
  joinWaitMs?: number;
  /** Agent task this session is running for; enables task_log/task_question and tags changes. */
  taskId?: string;
  /** Claim that launched this MCP session, including when a provider reconnects. */
  taskStartedAt?: string;
  /** Authoritative task fetched at startup, for task-specific tools. */
  task?: Task;
  author: Author;
  /** Which CLI is driving this session; sets the default capabilities. */
  agent?: AgentId | string;
  /** What the harness delivers to the model. Defaults to agentCapabilities(agent). Without audio, no tool offers WAV. */
  capabilities?: AgentCapabilities;
  /**
   * The model that listens for this request when its own can't hear, from the engine's answer about the task. With
   * one, the request has `listen`; without one, no tool offers to hear.
   */
  listener?: Listener;
  /** The model that watches video for this request when its own can't, from the engine's answer about the task. With one, the request has `watch`. */
  watcher?: Listener;
  /** The helper configured for image generation, from the engine's answer about the task. With one, the request has `image_generate`. */
  imageGenerator?: Listener;
  /** Ephemeral harness directory (`SCARLET_GEMINI_DIR`) for reading generated images saved in the run's own brain folder. */
  geminiDir?: string;
  /**
   * The kinds of work the editor gave other models in Task models, signed in now, from the engine's answer about the
   * task. With any, the request has `hand_off`.
   */
  taskModels?: TaskModelOffer[];
  /** Directory where the server may write files (OTIO exports). Defaults to the OS temp dir. */
  workDir?: string;
  /** fetch used for binary endpoints (frames). Defaults to global fetch. */
  fetch?: typeof fetch;
}

type ToolOutcome = "ok" | "failed" | "refused" | "preparing" | "degraded";
type ToolHandler = (args: Record<string, unknown>, signal?: AbortSignal) => Promise<ToolResult>;
interface CapturedTool {
  name: McpToolName;
  description: string;
  shape: z.ZodRawShape;
}
interface ProjectSession {
  projectId: string;
  handlers: Map<McpToolName, ToolHandler>;
  reportResult(name: string, outcome: ToolOutcome, began: number, misses: number, result: ToolResult): Promise<void>;
  close(): void;
}

function withJsonFields(result: ToolResult, extra: Record<string, unknown>): ToolResult {
  if (result.isError) return result;
  const first = result.content[0];
  if (first?.type !== "text") return result;
  try {
    const body = JSON.parse(first.text) as Record<string, unknown>;
    return {
      ...result,
      content: [{ type: "text", text: JSON.stringify({ ...body, ...extra }) }, ...result.content.slice(1)],
    };
  } catch {
    return result;
  }
}

export function createScarletMcpServer(workspace: ScarletClient, ctx: ScarletMcpContext): McpServer {
  const allowProjectSwitch = Boolean(ctx.allowProjectSwitch);
  if ((ctx.taskId || ctx.task) && (allowProjectSwitch || ctx.followLatest)) {
    throw new Error("Task-scoped MCP sessions cannot switch projects.");
  }
  const requestedProject = ctx.projectId?.trim();
  const wantsLatest = !requestedProject || requestedProject.toLowerCase() === "latest";
  if (!allowProjectSwitch && wantsLatest) {
    throw new Error("projectId is required unless project switching is enabled.");
  }
  let followLatest = allowProjectSwitch && (Boolean(ctx.followLatest) || wantsLatest);
  let activeProjectId: string | undefined = wantsLatest ? undefined : requestedProject;
  let selectionEpoch = 0;
  if (activeProjectId) apiPathId(activeProjectId);

  const startedAt = ctx.taskStartedAt ?? ctx.task?.startedAt;
  if (ctx.taskId) apiPathId(ctx.taskId);
  if (ctx.task && ctx.task.projectId !== activeProjectId) throw new Error("Task belongs to a different project");
  // A client Scarlet didn't launch keeps the capabilities it reports.
  const harness = ctx.capabilities ?? (ctx.task && (!ctx.agent || ctx.task.agent === ctx.agent)
    ? taskCapabilities(ctx.task)
    : agentCapabilities(ctx.agent, undefined, ctx.author?.model));
  const caps = ctx.task && usesTaskWorkspace(ctx.task) ? workspaceCapabilities(harness) : harness;

  const authoring = ctx.task?.kind === "skill_from_change" ? ctx.task.context : undefined;
  const server = new McpServer(
    { name: "scarlet", version: "0.1.4" },
    {
      // What the server exposes, and no more: what a task is to do is in its prompt, the one source (docs/AI-AGENTS.md rule 1).
      instructions: authoring
        ? "Scarlet exposes the approved change, its timeline and saving the requested skill as tools; an empty MCP resource list is normal."
        : ctx.task?.context.evidenceOnly
        ? "Scarlet exposes read-only project tools for collecting evidence and saving task artifacts."
        : ctx.task?.kind === "skill_edit"
        ? "Scarlet exposes the tools for revising one of the editor’s skills; an empty MCP resource list is normal."
        : ctx.task?.kind === "style_guide_edit"
        ? "Scarlet exposes the tools for designing a style guide and its preview; an empty MCP resource list is normal."
        : ctx.task?.kind === "learn_from_video"
        ? "Scarlet exposes the tools for studying reference videos and drafting a linked style and skill; an empty MCP resource list is normal."
        : ctx.task?.kind === "learning_check"
        ? "Scarlet exposes the tools for reading the editor’s skills and offering a rule for one; an empty MCP resource list is normal."
        : ctx.task?.kind === "instruction_check"
        ? "Scarlet exposes read-only tools for checking the finished edit against the recording."
        : ctx.task?.kind === "watch_review_check"
        ? "Scarlet exposes read-only tools for watching, hearing and checking the finished edit."
        : ctx.task?.kind === "layer_check"
        ? "Scarlet exposes the tool for reading the editor’s skills; an empty MCP resource list is normal."
        : ctx.task?.kind === "layout_check"
        ? "Scarlet exposes the tools for reading the editor’s skills and style guides; an empty MCP resource list is normal."
        : ctx.task?.kind === "area_check"
        ? "Scarlet exposes the tools for looking at one frame of a recording and saving its area; an empty MCP resource list is normal."
        : ctx.task?.kind === "listen_check"
        ? `Scarlet exposes the tool for ${ctx.task.context.watchCheck ? "watching one stretch of video" : "playing one passage of a recording"}; an empty MCP resource list is normal.`
        : ctx.task?.kind === "image_generate"
        ? "Scarlet exposes the tools for fetching prepared reference images and submitting the generated image; an empty MCP resource list is normal."
        : allowProjectSwitch
        ? "Scarlet exposes its projects, their context and editing operations as tools; an empty MCP resource list is normal."
        : "Scarlet exposes a project's context and editing operations as tools; an empty MCP resource list is normal.",
    },
  );
  let diagnosticSessionClosed = false;
  const fetchImpl = ctx.fetch ?? globalThis.fetch.bind(globalThis);
  let tempDir: Promise<string> | undefined;
  const artifactDir = () => ctx.workDir ?? (tempDir ??= mkdtemp(join(tmpdir(), "scarlet-mcp-")));
  /** Files `export_otio` wrote in the session's own temporary folder. The editor was given their paths, so they outlast the session. */
  const keptExports = new Set<string>();
  /** The version of each skill this session read or saved, by id. Skills are the library's, so it holds from one project to the next. */
  const skillVersions = new Map<string, number>();
  // Every file written through here is sound or video for the model to open.
  const room = caps.mediaBytes ? mediaRoom(caps.mediaBytes, artifactDir) : undefined;
  const writeFile = async (path: string, data: Uint8Array) => {
    await room?.add(data.byteLength);
    return writeArtifact(await artifactDir(), path, data);
  };

  /**
   * Seconds a wait inside the tool call under way may take: what is left of the call's time, less `margin` for the work
   * after it, and no more than `most`. A save's waits run one after another: budgeted each as if it had the whole call,
   * together they could run to twice its harness's deadline. Outside a call, as if one began now.
   */
  function waitLeft(margin: number, most = Infinity) {
    const deadline = callDeadline.getStore() ?? Date.now() + toolWait(caps, 0) * 1000;
    return Math.max(0, Math.floor(Math.min(most, (deadline - Date.now()) / 1000 - margin)));
  }

  /** Each tool's parameters, as the SDK checks a call's arguments against them. */
  const toolParameters = new Map<string, z.AnyZodObject>();
  /** Whether this session offers a tool: what its harness can use, and the few tools a side check or a skill's revision has. */
  function offers(name: McpToolName): boolean {
    if (ctx.task?.context.evidenceOnly && !EVIDENCE_TOOLS.has(name)) return false;
    if (name === "source_audio" && !listening(caps, true)) return false;
    if (name === "playback_confirm" && (!ctx.taskId || !(listening(caps, true) || watching(caps, true)))) return false;
    // The engine keeps a doubt about an edit, and a check of its repeats, under the request that made it.
    if ((name === "edit_flag" || name === "dialogue_check_repeats") && !ctx.taskId) return false;
    if (name === "watch_video" && !watching(caps, true) && !(caps.sampledVision && ctx.task?.context.watchCheck)) return false;
    if (ctx.task?.kind === "image_generate") return IMAGE_GENERATE_TOOLS.has(name);
    if (IMAGE_GENERATE_TOOLS.has(name)) return false;
    if (name === "image_generate" && (!caps.files || !ctx.taskId || !ctx.imageGenerator)) return false;
    // Only a harness with file tools can put anything in the artifact directory for asset_add to import.
    if (name === "asset_add" && !caps.files) return false;
    if (authoring && !SKILL_FROM_CHANGE_TOOLS.has(name)) return false;
    if (!caps.images && IMAGE_TOOLS.has(name)) return false;
    // A request to revise a skill edits no video. It gets the tools for talking to the editor and for the skill.
    if (ctx.task?.kind === "skill_edit" && !SKILL_EDIT_TOOLS.has(name)) return false;
    // A request to design or update a style guide edits no video. It gets chat, file reading, and preview rendering tools.
    if (ctx.task?.kind === "style_guide_edit" && !STYLE_GUIDE_EDIT_TOOLS.has(name)) return false;
    if (ctx.task?.kind === "learn_from_video" && !LEARN_TOOLS.has(name)) return false;
    // Every request is read for a standing rule by a learning check, which has that tool and the skills. The run that
    // edits doesn't offer rules as well, so the editor never gets the same rule twice in two wordings.
    if (ctx.task?.kind === "learning_check" ? !LEARNING_CHECK_TOOLS.has(name) : name === "learning_suggest") return false;
    if (ctx.task?.kind === "instruction_check" && !INSTRUCTION_CHECK_TOOLS.has(name)) return false;
    if (ctx.task?.kind === "watch_review_check" && !WATCH_REVIEW_CHECK_TOOLS.has(name)) return false;
    if (ctx.task?.kind === "layer_check" && !SKILL_READING_TOOLS.has(name)) return false;
    if (ctx.task?.kind === "layout_check" && !LAYOUT_CHECK_TOOLS.has(name)) return false;
    if (ctx.task?.kind === "area_check" && !AREA_CHECK_TOOLS.has(name)) return false;
    if (ctx.task?.kind === "listen_check") {
      if (ctx.task.context.watchCheck?.learnSessionId) return name === "learn_video_clip";
      if (ctx.task.context.listenCheck?.learnSessionId) return name === "learn_video_audio";
      if (!(ctx.task.context.watchCheck ? WATCH_CHECK_TOOLS : LISTEN_CHECK_TOOLS).has(name)) return false;
    }
    // A hand-off does one piece of a request's work for the model running it. Nobody waits on its questions: what it
    // can't settle goes back in its closing words. Neither a hand-off nor a version spawned by another request creates more versions.
    if (ctx.task?.kind === "hand_off" && (name === "task_question" || name === "hand_off" || name === "version_create")) return false;
    // Nor does it manage the editor's workspace: reviews, mixes, history, the queue, settings, skills or exports are the
    // request's and the editor's to change, and pausing editing from a hand-off would stop the request it works for.
    if (ctx.task?.kind === "hand_off" && NOT_FOR_HAND_OFFS.has(name)) return false;
    // Nobody asks a final review's repair to undo an edit: what the editor kept, turned down or went back from stays so.
    if (ctx.task?.context.reviewRepair && NOT_FOR_REPAIRS.has(name)) return false;
    if (name === "version_create" && ctx.task?.context.spawnedFromTaskId) return false;
    return true;
  }

  /**
   * Build a self-contained set of project-scoped tool handlers and caches for one project.
   * Switching projects closes the old session and builds a fresh one so no timeline, transcript,
   * waveform or picture-batch state can ever leak across projects.
   */
  function buildProjectSession(projectId: string, captureSchema?: (def: CapturedTool) => void): ProjectSession {
    const client = workspace.forProject(projectId, ctx.taskId ? { taskId: ctx.taskId, startedAt } : undefined);
    const evidence = new DialogueEvidence();

    type DialogueOperation = ReturnType<typeof taskDialogueOperation>;
    let legacyOperation: Promise<DialogueOperation> | undefined;
    const dialogueOperation = () => {
      if (!ctx.task || ctx.task.context.dialogueOperation !== undefined) return ctx.task?.context.dialogueOperation ?? "none";
      // Older engines did not persist the chosen operation. Fold their editor answers using the same command grammar.
      return legacyOperation ??= (async () => {
        const events = ctx.taskId ? (await client.task(ctx.taskId, "conversation")).events : [];
        const answers = events.filter(event => event.type === "answer").map(event => event.text);
        if (taskDialogueOperation(ctx.task!, answers) === "none") return "none";
        const { skills } = await client.skills();
        return taskDialogueOperation(ctx.task!, answers, skills);
      })().catch(error => { legacyOperation = undefined; throw error; });
    };
    const localPausesMode = async () => await dialogueOperation() === "local-pauses";

    const revision = createRevisionTracker(client, ctx.task);
    const scanScopes = new Map<string, number>();
    const stagedState: StagedReviewState = { stagedReview: undefined };
    const errors = createSessionErrorHelpers();

    /** Posts an event to this session's task. `error` is why one didn't arrive; a session without a task has nowhere to post. */
    async function postEvent(ev: Omit<TaskEvent, "taskId">): Promise<{ posted: boolean; error?: string }> {
      if (!ctx.taskId) return { posted: false };
      try {
        await client.postTaskEvent(ctx.taskId, { ...ev, taskId: ctx.taskId });
        return { posted: true };
      } catch (err) {
        const error = describeError(err);
        console.error(`[scarlet-mcp] failed to post task event: ${error}`);
        return { posted: false, error };
      }
    }

    const session = createMediaSession({
      client,
      projectId,
      taskId: ctx.taskId,
      taskStartedAt: ctx.taskStartedAt,
      task: ctx.task,
      alignmentWaitMs: ctx.alignmentWaitMs,
      evidence,
      errors,
      postEvent,
    });

    function logToolResult(toolName: string, outcome: ToolOutcome, elapsedMs: number, evidenceMisses: number, result?: ToolResult) {
      if (!ctx.taskId || !startedAt || diagnosticSessionClosed) return;
      const path = `/projects/${apiPathId(projectId)}/tasks/${apiPathId(ctx.taskId)}/tool-diagnostic`;
      const signal = AbortSignal.timeout(2000);
      // How much went back to the model, as sizes: what fills a run's context is the results it reads.
      const resultChars = result?.content.reduce((sum, item) => sum + (item.type === "text" ? item.text.length : 0), 0);
      const resultMedia = result?.content.filter(item => item.type !== "text").length;
      void client.request("POST", path, { tool: toolName, outcome, elapsedMs, evidenceMisses, ...(result && { resultChars }), ...(resultMedia && { resultMedia }) }, { signal })
        .catch((err: unknown) => {
          // Let outstanding reports finish when the tool session closes, but quiet failures during teardown.
          if (!diagnosticSessionClosed && !(err instanceof ScarletApiError && err.status === 404))
            console.error(`[scarlet-mcp] task ${ctx.taskId}: could not report ${toolName} outcome=${outcome} elapsedMs=${elapsedMs} evidenceMisses=${evidenceMisses}`);
        });
    }

    // The editor's Keeps of edits this request flagged, which the run hears of on its next tool call, a few seconds apart at most.
    const heardKept = new Set<string>();
    const heardImports = new Set<string>();
    const keptThread = ctx.task && ["edit", "note", "revise"].includes(ctx.task.kind) ? ctx.task.context.threadId ?? ctx.task.id : undefined;
    let keptAskedAt = 0;
    let keptFailure: string | undefined;
    // The guides this request's prompt only describes, or leaves out, which the run is pointed to as it starts their work.
    const guided = ctx.taskId && ctx.task && (keptThread || ctx.task.kind === "hand_off") && !ctx.task.context.evidenceOnly ? ctx.taskId : undefined;
    const settledGuides = new Set<string>();
    let guides: Promise<UnreadGuide[]> | undefined, guidesMissed = 0;
    const askGuides = () => guided ? guides ??= client.unreadGuides(guided).then(answer => answer.guides, (err: unknown) => {
      // One question an engine at work didn't answer in time would leave the whole run without its guides: the next calls ask again.
      if (++guidesMissed < 3) guides = undefined;
      if (!diagnosticSessionClosed) console.error(`[scarlet-mcp] task ${guided}: failed to read which guides it hasn't read: ${describeError(err)}`);
      return [];
    }) : undefined;
    async function keptLine() {
      if ((!keptThread && !guided) || Date.now() - keptAskedAt < 5000) return undefined;
      keptAskedAt = Date.now();
      try {
        const thread = keptThread ?? ctx.task?.context.threadId ?? guided!;
        const { kept, imports } = await client.keptEdits(projectId, thread, guided ? startedAt : undefined);
        const decisions = keptThread ? keptEditsNote(kept, heardKept) : undefined;
        const fresh = imports?.filter(file => !heardImports.has(file.id));
        if (!fresh?.length) return decisions;
        for (const file of fresh) heardImports.add(file.id);
        const listed = fresh.slice(0, 12).map(({ id, name, kind, duration }) => ({ mediaId: id, name, kind, duration }));
        const more = fresh.length > listed.length ? ` and ${fresh.length - listed.length} more in project media` : "";
        return [decisions, `The editor imported new files while you worked: ${JSON.stringify(listed)}${more}. Consider them within this request, including any missing footage.`].filter(Boolean).join("\n");
      } catch (err) {
        // Asked again on the next call: say why once, not every few seconds.
        const why = describeError(err);
        if (why !== keptFailure && !diagnosticSessionClosed) console.error(`[scarlet-mcp] task ${ctx.taskId}: failed to read the edits the editor kept: ${why}`);
        keptFailure = why;
        return undefined;
      }
    }

    /** A call's outcome in the run's diagnostics, and what it refused in the task's history. */
    async function reportResult(name: string, outcome: ToolOutcome, began: number, misses: number, result: ToolResult) {
      // Preserve the project's existing refusal receipt separately from the operational log.
      const refusal = toolRefusal(result);
      if (refusal && !result.isError) outcome = "refused";
      logToolResult(name, outcome, Math.round(performance.now() - began), misses, result);
      if (refusal) await postEvent({ type: "log", text: refusal.text, data: { kind: "tool_refused", tool: `scarlet.${name}`, ...refusal.data } });
    }

    const stoppedCalls = createStoppedCalls({ client, projectId, session });
    /** What the looks an earlier save didn't wait for found, once. Set with the save pipeline below. */
    let lateAreaLine = (): string | undefined => undefined;

    const handlers = new Map<McpToolName, ToolHandler>();

    const tool: ToolRegistrar = <Shape extends z.ZodRawShape>(
      name: McpToolName,
      description: string,
      shape: Shape,
      handler: (args: z.infer<z.ZodObject<Shape>>, signal?: AbortSignal) => Promise<ToolResult>,
    ) => {
      if (!offers(name)) return;
      const namedMix = !ctx.task && !ctx.taskId && ["timeline_get", "timeline_frame", "timeline_transcript", "timeline_propose"].includes(name);
      captureSchema?.({ name, description, shape: namedMix ? { ...shape,
        branch: z.string().trim().min(1).max(80).optional().describe("Use the named mix’s head without switching the open mix. Omit version or use head."),
      } : shape });
      handlers.set(name, async (args, signal) => {
        let result: ToolResult | undefined;
        let finish!: () => void;
        const call: ToolCall = { stop: signal, answer: new Promise(resolve => { finish = () => resolve(result); }) };
        stoppedCalls.watch(name, args, call);
        const began = performance.now();
        const deadline = Date.now() + toolWait(caps, 0) * 1000;
        // The editor's Keeps are asked for as the call begins, beside its work, and added once it is done. keptLine
        // never rejects.
        const keeps = keptLine();
        const unread = askGuides();
        try {
          const missed = new Map<string, string>();
          const diagnostic = { misses: new Set<string>(), preparing: false };
          let outcome: ToolOutcome;
          try {
            if (NOT_FOR_LOCAL_PAUSES.has(name) && await localPausesMode())
              throw new Error("This request only tightens local pauses. Save classified pauses with dialogue_apply_cuts.");
            if (PASS_WIDE_TOOLS.has(name)) {
              const selected = await revision.useStagedCut();
              if (selected) throw selected;
            }
            const branch = namedMix && typeof args.branch === "string" ? args.branch : undefined;
            if (branch && args.version && args.version !== "head") throw new Error("Give branch or version, not both.");
            const answer = async () => await stoppedCalls.answerFor(name, args)
              ?? await callDeadline.run(deadline, () => toolDiagnostics.run(diagnostic, () => unmeasured.run(missed,
                () => session.withWordChecks(() => handler(args as z.infer<z.ZodObject<Shape>>, signal)))));
            result = await currentCall.run(call, () => branch ? session.onMix(branch, answer) : answer());
            outcome = result.isError ? "failed" : diagnostic.preparing ? "preparing" : "ok";
          } catch (err) {
            outcome = err instanceof MediaPreparing ? "preparing" : "failed";
            result = err instanceof MediaPreparing ? text(err.message) : errorResult(err);
          }
          // Count omissions without logging the measurement or the words returned to the model.
          const misses = new Set([...missed.keys(), ...diagnostic.misses]).size;
          if (outcome === "ok" && misses) outcome = "degraded";
          const line = unmeasuredLine(missed);
          if (line) result = { ...result, content: [...result.content, { type: "text", text: line }] };
          const full = await room?.note();
          if (full) result = { ...result, content: [...result.content, { type: "text", text: full }] };
          const kept = await keeps;
          if (kept) result = { ...result, content: [...result.content, { type: "text", text: kept }] };
          const cropped = lateAreaLine();
          if (cropped) result = { ...result, content: [...result.content, { type: "text", text: cropped }] };
          if (unread) {
            const all = await unread;
            // Read on purpose, a guide needs no pointing to. A refused call has its own problem to say.
            if (name === "skills_list" && !result.isError) for (const guide of all) if ([guide.id, guide.name].includes(String(args.skillId))) settledGuides.add(guide.id);
            const guide = result.isError ? undefined : unreadGuideNote(name, args, all, settledGuides, !!toolAnnotations(name).readOnlyHint);
            if (guide) result = { ...result, content: [...result.content, { type: "text", text: guide }] };
          }
          await reportResult(name, outcome, began, misses, result);
          return result;
        } finally {
          finish();
        }
      });
    };

    async function readApprovedExample(changeId: string) {
      if (!authoring?.version || changeId !== authoring.changeId) throw new Error("This skill reads only the change the editor selected.");
      const { change } = await client.changeRecord(changeId);
      if (change.projectId !== projectId || change.state !== "approved" || (change.appliedVersion ?? change.toVersion) !== authoring.version) {
        throw new Error("The original change is no longer approved at the requested version.");
      }
      return change;
    }

    // Register tools in exact canonical order.
    const inspection = registerInspectionTools({
      tool, client, projectId, taskId: ctx.taskId, task: ctx.task, caps, listener: ctx.listener, watcher: ctx.watcher,
      fetchImpl, session, errors, scanScopes, waitLeft, readPassage: revision.readPassage, postEvent,
      writeArtifact: writeFile, clipRoom: room?.clip,
    });

    registerColorTools({ tool, client, projectId, caps, task: ctx.task, session, sourceFrameBytes: inspection.sourceFrameBytes });

    const proposePipeline = createProposePipeline({
      client, projectId, taskId: ctx.taskId, task: ctx.task, author: ctx.author,
      caps, session, errors, waitLeft, postEvent, sourceFrame: inspection.sourceFrame,
      getPerception: () => perception, explained: createExplained(),
    });
    lateAreaLine = proposePipeline.lateAreaLine;

    // One reading of the presenter's place and of the saved shots, for every use in this run.
    const shots = createShots({ client, projectId, taskId: ctx.taskId, author: ctx.author, waitLeft, recordingAreas: proposePipeline.recordingAreas, unavailableOnce: errors.unavailableOnce });

    registerMediaReadTools({
      tool, client, projectId, caps, task: ctx.task, session, errors, waitLeft,
    });

    // Only sound inputs or a listening helper let this run check joins by ear.
    const hears = listening(caps, true);
    const listenSeconds = hears && offers("source_audio") ? hears.most
      : ctx.listener && ctx.taskId && ctx.task && isProjectEditTask(ctx.task) ? SOURCE_AUDIO_MOST : undefined;
    registerDialogueTools({
      listenSeconds,
      tool, client, projectId, taskId: ctx.taskId, taskStartedAt: ctx.taskStartedAt,
      task: ctx.task, author: ctx.author, caps, joinWaitMs: ctx.joinWaitMs, evidence, session,
      errors, proposePipeline, scanScopes, stagedState, dialogueOperation, waitLeft,
      readPassage: revision.readPassage, postEvent, prepareReview: id => reviewTools.prepareReview(id),
      writeArtifact: writeFile, getPerception: () => perception,
    });

    const reviewTools = registerDialogueReviewTools({
      tool, client, projectId, taskId: ctx.taskId, task: ctx.task, author: ctx.author,
      caps, session, errors, revision, stagedState, localPausesMode,
      rendersDone: inspection.rendersDone, inspect: inspection.inspect, postEvent,
      writeArtifact: writeFile, getPerception: () => perception,
    });

    const perception = registerPerception({
      tool, client, projectId, artifactDir,
      otherInputWords: async (mediaId, words) => (await session.otherInput(mediaId, words)).other,
      seesFrames: caps.images,
      resultChars: caps.resultChars,
      peekTimeline: session.peekTimeline,
      getProject: session.getProject,
      readPassage: async (version, range) => {
        revision.readPassage(version, range);
        if (ctx.task?.kind === "instruction_check") await postEvent({ type: "log", text: "",
          data: { kind: "instruction_evidence", version, transcript: range } });
      },
      transcriptWords: session.transcriptWords,
      showWords: session.showWords,
      settledThrough: session.settledThrough,
      readLevels: session.readLevels,
      unavailable: errors.unavailableOnce,
      readWaveform: (mediaId, from, to, points) => session.readPrepared(mediaId, "waveform", () => client.waveform(mediaId, from, to, points, true)),
    });

    registerTimelineTools({
      tool, client, projectId, taskId: ctx.taskId, task: ctx.task, authoring,
      caps, session, errors, proposePipeline, shots, useStagedCut: revision.useStagedCut, readApprovedExample, waitLeft,
      // Words, not sound or pictures: it takes none of the room a run has for those.
      writeArtifact: async (path, data) => writeArtifact(await artifactDir(), path, data),
    });

    registerChangeAndAssetTools({
      tool, client, projectId, task: ctx.task, author: ctx.author, caps, authoring,
      artifactDir, localPausesMode, readApprovedExample, sourceFrame: inspection.sourceFrame,
    });

    registerGraphics({
      tool, client, projectId, session, taskId: ctx.taskId, agent: ctx.agent, task: ctx.task, author: ctx.author, caps, waitLeft,
      imageGenerator: ctx.imageGenerator,
      geminiDir: ctx.geminiDir,
      postEvent,
      artifactDir,
      readArtifact: async path => readArtifact(await artifactDir(), path),
      writeArtifact: async (path, data) => writeArtifact(await artifactDir(), path, data),
      sourceFrameBytes: inspection.sourceFrameBytes,
      recordingAreas: proposePipeline.recordingAreas,
      explained: proposePipeline.explained,
      errors, shots,
    });

    registerLearnTools({
      tool, client, projectId, taskId: ctx.taskId, agent: ctx.agent, task: ctx.task, caps,
      listener: ctx.listener, watcher: ctx.watcher, fetchImpl, writeArtifact: writeFile, helperDelivery: inspection.helperDelivery,
    });

    registerExportAndTaskTools({
      standalone: allowProjectSwitch,
      tool, client, projectId, taskId: ctx.taskId, startedAt, task: ctx.task,
      agent: ctx.agent, getHeader: session.getHeader, artifactDir, postEvent, taskModels: ctx.taskModels, waitLeft, skillVersions,
      exported: path => { if (!ctx.workDir) keptExports.add(path); },
    });

    registerWorkspaceTools({
      standalone: allowProjectSwitch,
      tool, client, projectId, taskId: ctx.taskId, task: ctx.task, caps, session, artifactDir, postEvent, skillVersions,
      exported: path => { if (!ctx.workDir) keptExports.add(path); },
    });

    const chatImport = ctx.task && ctx.task.id === ctx.taskId && ctx.task.startedAt === startedAt && canImportRequestedMedia(ctx.task);
    const imports = allowProjectSwitch || chatImport
      ? registerMediaImportTools(tool, client, projectId, waitLeft, allowProjectSwitch ? "standalone" : "chat")
      : undefined;
    if (allowProjectSwitch && imports) registerMediaReplace(tool, session, imports, client, ctx.author, caps.resultChars);
    return {
      projectId,
      handlers,
      reportResult,
      close: () => {
        imports?.close();
        inspection.close();
        reviewTools.close();
      },
    };
  }

  const captured: CapturedTool[] = [];
  let activeSession: ProjectSession | undefined;
  if (activeProjectId) {
    activeSession = buildProjectSession(activeProjectId, def => captured.push(def));
  } else {
    const schemaOnly = buildProjectSession("prj_pending", def => captured.push(def));
    schemaOnly.close();
  }

  function mountProject(projectId: string): ProjectSession {
    apiPathId(projectId);
    if (activeSession?.projectId === projectId) return activeSession;
    activeSession?.close();
    activeProjectId = projectId;
    activeSession = buildProjectSession(projectId);
    return activeSession;
  }

  async function resolveLatestProject(): Promise<ProjectSummary> {
    const { projects } = await workspace.projects();
    const latest = pickLatestProject(projects);
    if (!latest) throw new Error("No projects found in Scarlet. Create a project in Scarlet first.");
    return latest;
  }

  let resolvingSession: Promise<ProjectSession> | undefined;
  async function ensureActiveSession(): Promise<ProjectSession> {
    if (activeSession) return activeSession;
    if (activeProjectId) return mountProject(activeProjectId);
    return resolvingSession ??= resolveLatestProject()
      .then(latest => activeSession ?? mountProject(activeProjectId ?? latest.id))
      .finally(() => { resolvingSession = undefined; });
  }

  /**
   * Following latest, a tool that changes something first makes sure the project it would change is still the latest:
   * the editor may have made another since this session last looked, and a change there would land in the wrong video.
   * It lists the projects at most this often, and holds the call, with what to do, while a newer one is there.
   * `project_get` (follow the newer one) and `project_select` (stay on this one) both settle it. Reads are never held.
   */
  const LATEST_CHECK_MS = 3000;
  let latestCheck: { at: number; projectId: string; held?: (toolName: string) => string } | undefined;
  async function heldForNewerProject(sess: ProjectSession, toolName: string): Promise<string | undefined> {
    if (!latestCheck || latestCheck.projectId !== sess.projectId || Math.abs(Date.now() - latestCheck.at) >= LATEST_CHECK_MS) {
      const epoch = selectionEpoch;
      const { projects } = await workspace.projects();
      // The model chose a project while this one was being listed: its choice stands.
      if (!followLatest || epoch !== selectionEpoch || activeSession !== sess) return undefined;
      const latest = pickLatestProject(projects);
      const mounted = `"${projects.find(project => project.id === sess.projectId)?.name ?? sess.projectId}"`;
      latestCheck = {
        at: Date.now(),
        projectId: sess.projectId,
        ...(latest && latest.id !== sess.projectId && {
          held: name => `Nothing was changed: ${name} was about to change ${mounted} (${sess.projectId}), but "${latest.name}" (${latest.id}) is now the latest project. `
            + `Call project_get to follow "${latest.name}", or project_select with projectId "${sess.projectId}" to stay on ${mounted}, then call ${name} again.`,
        }),
      };
    }
    return latestCheck.held?.(toolName);
  }

  if (allowProjectSwitch) {
    const listShape = unsharedShape({
      includeArchived: z.boolean().optional().describe("Include archived projects (default false)"),
    });
    toolParameters.set("project_list", z.object(listShape));
    server.registerTool(
      "project_list",
      {
        description: "List all projects in Scarlet, most recently updated first, with id, name, updatedAt, mediaCount, duration, head, archived, and which project this MCP session currently targets. Call project_select to switch projects or follow the latest project.",
        inputSchema: listShape,
        annotations: toolAnnotations("project_list"),
        _meta: { [ALWAYS_LOAD]: true },
      },
      (async ({ includeArchived }: { includeArchived?: boolean }) => {
        try {
          const { projects } = await workspace.projects();
          const ordered = sortProjectsNewestFirst(projects);
          const latest = pickLatestProject(ordered);
          const visible = includeArchived ? ordered : ordered.filter(p => !p.archived);
          return json({
            currentProjectId: activeProjectId ?? null,
            followLatest,
            latestProjectId: latest?.id ?? null,
            projects: visible.map(p => ({
              id: p.id,
              name: p.name,
              updatedAt: p.updatedAt,
              createdAt: p.createdAt,
              head: p.head,
              mediaCount: p.mediaCount,
              duration: p.duration,
              archived: Boolean(p.archived),
              current: p.id === activeProjectId,
            })),
          });
        } catch (err) {
          return errorResult(err);
        }
      }) as never,
    );

    const selectShape = unsharedShape({
      projectId: z.string().trim().min(1).optional().describe("Project ID or exact name to switch to, or \"latest\" (default) to switch to and follow the most recently updated non-archived project."),
    });
    toolParameters.set("project_select", z.object(selectShape));
    server.registerTool(
      "project_select",
      {
        description: "Switch this MCP session to another Scarlet project by id or exact name, or pass \"latest\" (default) to switch to and automatically follow the most recently updated non-archived project. Subsequent project_get and editing tool calls target the selected project.",
        inputSchema: selectShape,
        annotations: toolAnnotations("project_select"),
        _meta: { [ALWAYS_LOAD]: true },
      },
      (async ({ projectId }: { projectId?: string }) => {
        try {
          const { projects } = await workspace.projects();
          const { project, followLatest: nextFollow } = resolveProjectSelection(projects, projectId);
          const previousProjectId = activeProjectId;
          selectionEpoch += 1;
          followLatest = nextFollow;
          const sess = mountProject(project.id);
          const res = await sess.handlers.get("project_get")!({});
          return withJsonFields(res, {
            switched: previousProjectId !== project.id,
            ...(previousProjectId && previousProjectId !== project.id && { previousProjectId }),
            followLatest,
          });
        } catch (err) {
          return errorResult(err);
        }
      }) as never,
    );
  }

  for (const def of captured) {
    const shape = unsharedShape(def.shape);
    // The SDK normally drops unrecognized keys. Never turn a draft from a stale
    // tool listing into a save when this session does not offer layout previews.
    const inputSchema = def.name === "graphic_render" && !("previewOnly" in shape) ? z.object(shape).strict() : shape;
    toolParameters.set(def.name, inputSchema instanceof z.ZodObject ? inputSchema : z.object(shape));
    const alwaysLoad = ALWAYS_LOADED_TOOLS.has(def.name) || FEW_TOOL_TASKS.has(ctx.task?.kind ?? "");
    const description = allowProjectSwitch && def.name === "project_get"
      ? `${def.description} In standalone MCP sessions, refreshes to the latest project when following latest; use project_list and project_select to view or switch projects.`
      : def.description;
    server.registerTool(
      def.name,
      { description, inputSchema, annotations: toolAnnotations(def.name), ...(alwaysLoad && { _meta: { [ALWAYS_LOAD]: true } }) },
      (async (args: Record<string, unknown>, extra: { signal: AbortSignal }) => {
        try {
          if (allowProjectSwitch && def.name === "project_get") {
            if (followLatest) {
              const epoch = selectionEpoch;
              const { projects } = await workspace.projects();
              if (!followLatest || epoch !== selectionEpoch) {
                const sess = await ensureActiveSession();
                return await sess.handlers.get("project_get")!(args);
              }
              const latest = pickLatestProject(projects);
              if (!latest) {
                activeSession?.close();
                activeSession = undefined;
                activeProjectId = undefined;
                throw new Error("No projects found in Scarlet. Create a project in Scarlet first.");
              }
              const previousProjectId = activeSession?.projectId;
              const sess = mountProject(latest.id);
              const res = await sess.handlers.get("project_get")!(args);
              if (previousProjectId && previousProjectId !== latest.id) {
                return withJsonFields(res, {
                  switchedFrom: { id: previousProjectId, reason: "Automatically switched to the most recently updated project." },
                });
              }
              return res;
            }
            const sess = await ensureActiveSession();
            const [res, listed] = await Promise.all([
              sess.handlers.get("project_get")!(args),
              workspace.projects().catch(() => undefined),
            ]);
            const latest = listed ? pickLatestProject(listed.projects) : undefined;
            if (res.isError && latest && latest.id !== sess.projectId) {
              const firstText = res.content[0]?.type === "text" ? res.content[0].text : "";
              if (/404|not found/i.test(firstText)) {
                return errorResult(new Error(
                  `Project ${sess.projectId} was not found (it may have been deleted). Latest available project: "${latest.name}" (${latest.id}). Call project_select to switch to it or project_list to see all projects.`,
                ));
              }
            }
            if (!res.isError && latest && latest.id !== sess.projectId) {
              return withJsonFields(res, {
                newerProject: {
                  id: latest.id,
                  name: latest.name,
                  updatedAt: latest.updatedAt,
                  note: `A more recently updated project ("${latest.name}", ${latest.id}) exists in Scarlet. Call project_select to switch to it or project_list to see all projects.`,
                },
              });
            }
            return res;
          }
          // A selection can overtake the initial lookup or the check below. Never redirect a pending call.
          const pendingSelection = activeSession ? undefined : selectionEpoch;
          const sess = activeSession ?? await ensureActiveSession();
          if (followLatest && !toolAnnotations(def.name).readOnlyHint) {
            const held = await heldForNewerProject(sess, def.name);
            if (held) return errorText(held);
          }
          if (activeSession !== sess || (pendingSelection !== undefined && pendingSelection !== selectionEpoch))
            return errorText(`The selected project changed before ${def.name} started. Check project_get and retry.`);
          return await sess.handlers.get(def.name)!(args, extra.signal);
        } catch (err) {
          return errorResult(err);
        }
      }) as never,
    );
  }

  // The only close handler: a second assignment would replace this one.
  server.server.onclose = () => {
    diagnosticSessionClosed = true;
    activeSession?.close();
    // The folder made for this session's files when the harness gave none (listening copies, downloaded videos) is
    // this session's alone: it goes with it, all but a timeline exported for the editor, who was told where it is to
    // import it in Resolve. A folder the harness gave is left as it is.
    if (tempDir) void tempDir.then(dir => removeSessionFiles(dir, keptExports)).catch(err => console.error("[scarlet-mcp] removing the session's temporary files:", err));
  };

  watchRefusedArguments(server, async (name, args, began, result) => {
    const parameters = toolParameters.get(name);
    if (parameters && !(await parameters.safeParseAsync(args ?? {})).success) {
      await activeSession?.reportResult(name, "failed", began, 0, result);
    }
  });
  // A page is opened as asked or not at all: it takes too long to open one some other way.
  readArgumentNames(server, toolParameters, name => { const { readOnlyHint, openWorldHint } = toolAnnotations(name); return !!readOnlyHint && !openWorldHint; });
  if (caps.briefTools) listToolsBriefly(server, caps.resultChars, caps.toolDescriptionChars, args => toolsTaking(toolParameters, args));
  return server;
}
