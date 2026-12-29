import type { AgentAvailability, AgentEffort, AgentOptionId, ModelOptions } from "./agents.js";
import { mediaModelKey, type MediaModelSetting } from "./taskModels.js";

/**
 * What each harness actually delivers to its model and allows in its workspace.
 * Scarlet shapes its tools and prompt from this table instead of asking the
 * model to judge its own abilities ("only if you can play WAV").
 *
 * Catalog inputs take precedence over media defaults. The client determines how to deliver them.
 * Power users can override per run with SCARLET_AGENT_CAPS='{"audio":true}'. `plan` is read by the engine, which
 * tells each host how to launch the CLI, so set it where the engine runs: SCARLET_AGENT_CAPS='{"plan":true}'.
 */
export interface AgentCapabilities {
  /** This harness has no sandbox for its own tools. Even a full request gets only the task-scoped MCP server. */
  mcpOnly?: boolean;
  /** Image content blocks in MCP tool results reach the model. */
  images: boolean;
  /** Audio content blocks (WAV) in MCP tool results reach the model. */
  audio: boolean;
  /**
   * The model hears a WAV file in its task folder when it opens the file with its harness's own file viewer, though
   * audio in a tool's result doesn't reach it. Only a run with file tools (`files`) can open one.
   */
  audioFiles?: boolean;
  /**
   * Video is delivered as a file in the task folder. Sound is a separate input.
   */
  videoFiles?: boolean;
  /**
   * The most bytes of sound and video files one conversation can open in all. Past it the harness ends the run with an
   * error. Pictures don't count.
   */
  mediaBytes?: number;
  /** Vision helpers can inspect timestamped samples and inline sound, without opening an MP4. */
  sampledVision?: true;
  /** The agent can read and write files in its task artifact directory (needed before `asset_add`). */
  files: boolean;
  /**
   * The agent has a shell in its task folder, sandboxed by its harness: it writes only there, and has ffmpeg and ffprobe
   * on its PATH where the host has them. What it builds with them is its own choice. Every request has one.
   */
  shell?: boolean;
  /** The agent can search the web through its harness's own tools. Every request can. */
  web?: boolean;
  /** Character target for paging long MCP text responses. Configurable per harness. */
  resultChars?: number;
  /**
   * Scarlet launches the harness with its own to-do tool on, for the model to keep its steps on a long edit. The plan it
   * keeps there reaches Scarlet as `plan` task events, which the chat doesn't show. The tool and its description are the
   * harness's (`taskPrompt` in `apps/server/src/services/taskPrompts.ts` says which runs get it).
   */
  plan: boolean;
  /** Prefix the harness uses when it exposes Scarlet's MCP tools to the model. */
  toolPrefix?: string;
  /**
   * How long one tool call may wait for evidence still being measured before it answers "still running" and costs the
   * model a turn. Scarlet's hosts launch Claude Code (MCP_TOOL_TIMEOUT) and Codex (tool_timeout_sec) with a 300 s tool
   * deadline; agy ends a tool call at 180 s whatever Scarlet asks; a client Scarlet didn't launch keeps the common 60 s
   * one, so it waits less.
   */
  toolWaitSeconds?: number;
  /**
   * The harness keeps only so much of its tools' definitions and drops the rest without telling the model, so Scarlet
   * lists whole only the tools Claude Code gets from the start, names every other tool on one line of `tool_call`, which
   * calls it, and the model reads a tool's whole description and parameters from `tool_help`.
   */
  briefTools?: boolean;
  /**
   * The most characters one tool's description may have before the harness cuts the rest off. Claude Code turns tool
   * search off for an endpoint that isn't Anthropic's and cuts an MCP tool's description at 4,096 characters, so
   * `tool_call`'s index is kept under this ceiling.
   */
  toolDescriptionChars?: number;
  /**
   * The harness keeps a run's session, so a run cut short (an answer, a quit, a pause) carries on in it where it left
   * off, and Scarlet tells it only what changed since. Started afresh, a pass resumed after a quit spent 120 more turns
   * and 13.7M tokens finding its place again (2026-11-18); two Gemini revisions restarted afresh measured their edges all
   * over again, four more minutes each (2026-11-23).
   */
  resume?: boolean;
  /**
   * With no model named, the harness runs the model its own settings give, so a signed-in host that lists no models
   * still offers it, on that default.
   */
  unlistedDefault?: boolean;
}

/** Wait for a client whose tool deadline is unknown: a margin below the common 60-second one. */
export const DEFAULT_TOOL_WAIT_SECONDS = 45;

/**
 * Seconds one tool call may wait for evidence still being measured: `margin` under the harness's `toolWaitSeconds`, to
 * leave time for the answer itself. At a margin of 20: 220 s on Claude Code and Codex, 100 s on Gemini and 25 s for a
 * client Scarlet didn't launch.
 */
export function toolWait(caps: Pick<AgentCapabilities, "toolWaitSeconds">, margin: number): number {
  return Math.max(5, Math.min(240, (caps.toolWaitSeconds ?? DEFAULT_TOOL_WAIT_SECONDS) - margin));
}

// A 58-minute transcript exceeded Claude Code's result window and was saved to a file its
// file-disabled session couldn't read. Leave headroom below its 50,000-character spill point.
/**
 * Scarlet's tools a request's helper agents have: they watch, hear and read the edit and its recordings and report,
 * and change nothing. A harness that runs helpers (Claude Code's `Agent`) gets one helper type with these tools only;
 * every other helper type is refused, since it would have the request's saving tools. Helpers were off for every
 * request until 2026-12-13.
 */
export const HELPER_TOOLS: readonly string[] = ["timeline_get", "timeline_at", "timeline_transcript", "timeline_frame", "timeline_join_audit",
  "source_audio", "watch_video", "media_frame", "frame_contact_sheet", "frame_contact_sheet_batch", "screen_text", "screen_reading",
  "transcript_get", "transcript_search", "dialogue_check_join", "style_guide_get", "skills_list"];

export const DEFAULT_RESULT_CHARS = 40_000;

// `plan` is on for Claude Code and Codex: the model keeps its own steps on a long edit with its harness's to-do tool. On
// 2026-11-08 Claude Code laid them out within twelve seconds in each of eleven real requests, at a median of about 15
// seconds a request. The chat has shown only what Scarlet is doing this moment since 2026-11-10, so the plan was turned
// off as a cost nobody saw; on 2026-12-13 it came back for the model's own use (rule 5: don't take a harness's tool away).
// SCARLET_AGENT_CAPS='{"plan":false}' turns it off.
const KNOWN: Record<string, AgentCapabilities> = {
  // What each harness delivers launched with Scarlet's tools only, as a side check is. A request is launched with its
  // harness's own shell, file and web tools as well (`workspaceCapabilities`).
  // claude -p then runs with tool search alone (--tools ToolSearch, no file tools); Claude models take images but not audio.
  // Plan: Claude Code 2.1.316 has TaskCreate and TaskUpdate (TodoWrite before it) only when --tools names them.
  claude: { images: true, audio: false, files: false, plan: true, toolPrefix: "mcp__scarlet__", toolWaitSeconds: 240, resume: true, unlistedDefault: true },
  // The catalog tells us when to send audio blocks through this client.
  // Plan: Codex 0.166 has update_plan only with tools.update_plan.enabled, and reports it as `todo_list` items.
  // Resume: a Codex run keeps its thread in a private Codex home beside its task folder, out of the user's own list.
  // Brief tools: Codex has no built-in deferred tool search like Claude Code; sending all ~80 full tool schemas
  // upfront costs ~55k tokens per session before the first turn, while `briefTools` cuts the listing to ~4.3k tokens.
  codex: { images: true, audio: false, files: true, plan: true, briefTools: true, toolWaitSeconds: 240, resume: true },
  // agy acp then runs with Scarlet's permission handler allowing only Scarlet MCP tools (no file tools); audio forwarding from MCP is unverified. Its runner reads no plan.
  // Brief tools: agy 1.x keeps about 60 KB of MCP tool definitions a session and drops the largest past it, listing
  // nothing in their place. On 2026-11-19 it dropped seven of Scarlet's 50 (117 KB), timeline_propose and
  // dialogue_apply_cuts among them, so a Gemini pass couldn't save an edit; listed briefly (43 KB) all 51 stayed.
  // Tool wait: agy 1.x ends a tool call at 180 s (two saves on 2026-11-20 failed at 181 s; a 94 s call answered). With
  // no wait set, Gemini's calls waited 45 s less their margin, so a save that needed area checks gave up at once.
  // Result size: agy 1.5 spills MCP text results over ~10,200 chars (~10 KiB) to output.txt (measured 2026-11-22:
  // 10,134 chars stayed inline, 10,304 chars spilled), forcing extra read_file turns. Leave headroom under that cliff.
  // Audio: checked through `agy acp` on 2026-11-22. Gemini hears no audio in an MCP tool result, nor in the prompt as an
  // audio, embedded or linked block, but agy's own file viewer gives it a WAV from its folder: it wrote out a restart
  // word for word, hesitations and all ("they are lobbying against, mm, they are lobbying to control GPUs").
  // Video: checked through `agy acp` on 2026-11-29 with clips whose answers can't be guessed (a made-up spoken sentence,
  // a word shown on screen, a square sliding across, a lower third over the sample interview). agy's file viewer gives
  // Gemini an MP4 as one frame a second at .467 s with its sound: Gemini 4 Neon wrote out the spoken sentence and a
  // whole minute of the interview word for word with their times, read the on-screen text and where the square was each
  // second, and missed only a one-frame flash between samples (`VIDEO_FILE_MODELS`).
  // One conversation holds 24 MiB of sound and video as sent, a third bigger than the files (agy 1.5.31, 2026-12-15:
  // 17.97 MB of WAV opened and 22.9 MB ended the run; 52.8 MB of pictures opened).
  gemini: { images: true, audio: false, audioFiles: true, videoFiles: true, mediaBytes: 18_000_000, files: false, plan: false, briefTools: true, resultChars: 9_000, toolWaitSeconds: 120, resume: true },
  // OpenCode ACP namespaces tools as scarlet_<name>. No audio or file blocks, and no unsandboxed built-ins.
  opencode: { mcpOnly: true, images: false, audio: false, files: false, plan: false, briefTools: true, toolPrefix: "scarlet_", resume: true },
  // Ollama, LM Studio, OpenRouter and a custom endpoint run through Claude Code pointed at their Anthropic-compatible endpoint, so the
  // harness is Claude Code's, but the model is not Claude. Claude Code turns its tool search off for an endpoint that
  // isn't Anthropic's, and would then send all of Scarlet's definitions (about 117 KB) every turn, more than a local
  // model's context holds; listed briefly they are about 43 KB. Images reach only a model that reads them
  // (`IMAGE_MODELS`): sent to one that doesn't, the request fails. Local models get shorter pages for their smaller
  // contexts.
  ollama: { images: false, audio: false, files: false, plan: false, briefTools: true, toolDescriptionChars: 4_000, resultChars: 16_000, toolPrefix: "mcp__scarlet__", toolWaitSeconds: 240, resume: true },
  lmstudio: { images: false, audio: false, files: false, plan: false, briefTools: true, toolDescriptionChars: 4_000, resultChars: 16_000, toolPrefix: "mcp__scarlet__", toolWaitSeconds: 240, resume: true },
  openrouter: { images: false, audio: false, files: false, plan: false, briefTools: true, toolDescriptionChars: 4_000, toolPrefix: "mcp__scarlet__", toolWaitSeconds: 240, resume: true },
  // A custom endpoint is usually a gateway in front of hosted models, so its pages are OpenRouter's length.
  custom: { images: false, audio: false, files: false, plan: false, briefTools: true, toolDescriptionChars: 4_000, toolPrefix: "mcp__scarlet__", toolWaitSeconds: 240, resume: true },
};

/**
 * Models that read images where their provider's others may not. OpenRouter's Claude, Gemini and GPT models all take
 * pictures; a model that takes none fails the whole request when a frame reaches it, so the rest stay text-only. A
 * custom endpoint's gateway names its models as their makers do (`claude-sonnet-4-5`, `anthropic/claude-sonnet-4-5`,
 * `gemini-2.5-pro`, `gpt-5`, `gpt-6.2-sol`), so the same families read pictures there.
 */
const IMAGE_MODELS: Record<string, RegExp> = {
  openrouter: /^(anthropic\/|google\/gemini|openai\/(gpt-(4o|4\.1|5|6)|o\d))/i,
  custom: /(?:^|\/)(?:claude-|gemini-|gpt-(?:4o|4\.1|5|6)|o\d(?:$|-))/i,
};

/** Whether this model reads images, though its provider's other models may not. */
export function modelSeesImages(agent: string | undefined, model: string | undefined): boolean {
  return !!(agent && model && Object.hasOwn(IMAGE_MODELS, agent) && IMAGE_MODELS[agent]!.test(model));
}

// An agent Scarlet didn't launch is someone's own MCP client, such as Claude Code or Claude Desktop pointed at Scarlet,
// and each of those shows the model the images a tool returns. Turning images off here would take the frame tools away
// from the one way to run Scarlet without a host. A client that drops images gets them as unreadable content, not a
// wrong measurement: every tool also answers in text.
const UNKNOWN: AgentCapabilities = { images: true, audio: false, files: false, plan: false };

/**
 * What a run launched with its harness's own tools has (`workspace` on the task's prompt): files, a shell sandboxed to
 * its task folder, and the web. Checked headless on each harness, 2026-11-21: Claude Code and Codex have all three;
 * agy's terminal has no network and agy no page fetch, so a Gemini run reads the web by search and `web_capture`.
 */
export function workspaceCapabilities(caps: AgentCapabilities): AgentCapabilities {
  return caps.mcpOnly ? caps : { ...caps, files: true, shell: true, web: true };
}

function validResultChars(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 2_000;
}

/**
 * Models that hear a WAV file opened through their harness's file viewer, where the harness also exposes third-party
 * models that don't. `agy` (`agent: "gemini"`) offers Claude and GPT models alongside Gemini; only Gemini models hear
 * WAV files opened there (2026-11-23: `agy` + `claude-opus-5-5` received `source_audio` WAVs it couldn't hear).
 */
const AUDIO_FILE_MODELS: Record<string, RegExp> = { gemini: /(?:^|\/)(?:gemini|agy-cobalt)\b/i };

/**
 * Models that watch a video file opened through their harness's file viewer, picture and sound together. Checked
 * through `agy acp` on 2026-11-29: Gemini 4 Neon, Carbon and Argon and Gemini Pro Orchestrator (and its Neon) said the
 * spoken sentence and the on-screen word of a test clip; Claude Opus 5.5 there was refused the file ("video/mp4 is not
 * supported by the current model"); Gemini 3.8 Flash and Gemini 4 Hydrogen got the frames without the sound and read
 * the spoken sentence as text on screen, which it never was, so they aren't counted. Checked on 2026-12-24: Gemini
 * Cobalt (`agy-cobalt-medium`) passed both the spoken-sentence audio check and the spoken + on-screen MP4 check.
 */
const VIDEO_FILE_MODELS: Record<string, RegExp> = {
  // The same models at another thinking effort (`gemini-4-neon-medium`, as `pnpm hear` runs it) watch the same way.
  gemini: /^(?:models\/)?(?:gemini-(?:4-(?:neon|carbon|argon)|pro-orchestrator(?:-neon)?)|agy-cobalt)(?:-(?:minimal|low|medium|high|xhigh|max))?$/i,
};

/** Deliver reported audio inline unless the client uses files for sound. */
export function modelHearsAudio(agent: string | undefined, model: string | undefined, inputs?: readonly string[]): boolean {
  // OpenCode ACP ignores audio, even if the underlying provider accepts it.
  return agent !== "opencode" && !!inputs?.includes("audio") && !modelHearsAudioFiles(agent, model, inputs);
}

/** Whether this model hears a WAV file opened with its harness's file viewer. Unset model means the harness's default. */
export function modelHearsAudioFiles(agent: string | undefined, model: string | undefined, inputs?: readonly string[]): boolean {
  const known = agent && Object.hasOwn(KNOWN, agent) ? KNOWN[agent] : undefined;
  if (!known?.audioFiles) return false;
  if (inputs?.length) return inputs.includes("audio");
  if (!model) return true;
  return !Object.hasOwn(AUDIO_FILE_MODELS, agent!) || AUDIO_FILE_MODELS[agent!]!.test(model);
}

/** Whether a run with these capabilities can hear a recording: in a tool's result, or as a file it opens itself. */
export function canHear(caps: Pick<AgentCapabilities, "audio" | "audioFiles">): boolean {
  return caps.audio || !!caps.audioFiles;
}

/** Whether this model watches a video file opened with its harness's file viewer. Unset model means the harness's default. */
export function modelWatchesVideoFiles(agent: string | undefined, model: string | undefined, inputs?: readonly string[]): boolean {
  const known = agent && Object.hasOwn(KNOWN, agent) ? KNOWN[agent] : undefined;
  if (known?.mcpOnly) return false;
  if (inputs?.length) return inputs.includes("video");
  if (!known?.videoFiles) return false;
  if (!model) return true;
  return !Object.hasOwn(VIDEO_FILE_MODELS, agent!) || VIDEO_FILE_MODELS[agent!]!.test(model);
}

/** What a model takes in of the footage itself, when it runs a request: pictures, sound, and moving video. */
export interface ModelAbilities {
  images: boolean;
  audio: boolean;
  video: boolean;
  sampledVision?: true;
}

/** What this model can see and hear of the footage when it runs a request, with its harness's own tools. */
export function modelAbilities(agent: string | undefined, model: string | undefined, inputs?: readonly string[]): ModelAbilities {
  const caps = workspaceCapabilities(agentCapabilities(agent, undefined, model, inputs));
  return { images: caps.images, audio: canHear(caps), video: !!caps.videoFiles && caps.files, ...(caps.sampledVision && { sampledVision: true }) };
}

/** A model that hears or watches for a request whose own model can't, on a host that has it. */
export interface Listener {
  effort?: AgentEffort;
  serviceTier?: AgentOptionId;
  sampledVision?: true;
  agent: string;
  /** The model passed to its CLI; none for the CLI's own default. */
  model?: string;
  /** Human-readable name from the host's catalog ("Gemini 4 Neon"), when known. */
  label?: string;
}

/** What a request heard through the model that listens for it (`POST /projects/:id/listen`). */
export type ListenResult =
  | { state: "heard"; answer: string; by: Listener }
  | { state: "listening"; by: Listener }
  | { state: "failed"; error: string; by: Listener }
  | { state: "unavailable"; reason: string };

type SignedInAgent = {
  id: string;
  installed: boolean;
  loggedIn?: boolean;
  model?: string;
  models?: string[];
  modelLabels?: Record<string, string>;
  modelOptions?: Record<string, Pick<ModelOptions, "inputModalities" | "outputModalities" | "imageGeneration">>;
};

function inputsFor(a: SignedInAgent, model: string | undefined) {
  return a.modelOptions?.[model ?? a.model ?? ""]?.inputModalities;
}

/** Use a single signed-in host's entry. A named choice never borrows the default's inputs. */
export function modelInputModalities(agents: readonly SignedInAgent[], agent: string | undefined, model: string | undefined): string[] | undefined {
  for (const a of agents) {
    if (a.id !== agent || !a.installed || a.loggedIn === false) continue;
    const inputs = inputsFor(a, model);
    if (inputs?.length) return inputs;
  }
  return undefined;
}

/**
 * The editor's listening setting: "auto" for the best model signed in that can hear (`listenerAmong`), "off" for none,
 * or one model as "agent:model" ("gemini:gemini-4-neon").
 */
export type ListeningSetting = "auto" | "off" | `${string}:${string}`;

/**
 * How a model that did something is named to the editor and to another model: the name its host gives it, else the
 * model, else its agent. agy's own default model is Gemini's. The one place outside the hosts that names a provider for
 * this, so the engine's tools and prompt never do.
 */
export function modelDisplayName(by: { agent: string; model?: string; label?: string }): string {
  return by.label ?? (by.agent === "gemini" && !by.model ? "Gemini" : by.model ?? by.agent);
}

/** The setting's value for one model: "agent:model", or "agent:default" for its CLI's own default model. */
export const listenerKey = (listener: Listener): ListeningSetting => `${listener.agent}:${listener.model ?? "default"}`;

/** Only offer options from hosts that can run this helper on the selected medium. */
export function mediaModelProfiles(agents: readonly AgentAvailability[], by: Listener, select: typeof chooseListener): ModelOptions[] {
  const key = listenerKey(by);
  return agents.flatMap(a => {
    if (a.id !== by.agent) return [];
    const options = a.modelOptions?.[by.model ?? a.model ?? ""];
    return options && select([a], key) ? [options] : [];
  });
}

function selectedHelper(models: Listener[], setting: MediaModelSetting): Listener | undefined {
  const key = mediaModelKey(setting);
  const chosen = models.find(l => listenerKey(l) === key);
  return chosen && withTuning(chosen, setting);
}

function withTuning(chosen: Listener, setting: MediaModelSetting): Listener {
  if (typeof setting === "string") return chosen;
  const { effort, serviceTier } = setting;
  return { ...chosen, ...(effort && { effort }), ...(serviceTier && { serviceTier }) };
}

/** The two menus and automatic selection use the same eligibility test, per host. */
function mediaModels(agents: readonly SignedInAgent[], medium: "audio" | "video", automatic = false): Listener[] {
  const usable = agents.filter(a => a.installed && a.loggedIn !== false);
  const seen = new Set<string>();
  const out: Listener[] = [];
  for (const a of [...usable.filter(a => a.id === "gemini"), ...usable.filter(a => a.id !== "gemini")]) {
    const listed = [a.model, ...(a.models ?? [])].filter((m): m is string => !!m);
    for (const model of listed.length ? listed : [undefined]) {
      const key = `${a.id}:${model ?? ""}`;
      if (seen.has(key)) continue;
      const inputs = inputsFor(a, model);
      const abilities = modelAbilities(a.id, model, inputs);
      const sampled = medium === "video" && abilities.sampledVision;
      if (!abilities[medium] && !sampled) continue;
      // Keep the file viewer's own default for older catalogs that list no default or media inputs.
      const useDefault = automatic && !a.model && !inputs && modelHearsAudioFiles(a.id, model);
      out.push({ agent: a.id, ...(model && !useDefault && { model }), ...(sampled && { sampledVision: true }) });
      if (automatic) return out;
      seen.add(key);
    }
  }
  return out;
}

export function hearingModels(agents: readonly SignedInAgent[]): Listener[] {
  return mediaModels(agents, "audio");
}

/**
 * The model that listens under the editor's setting. A model they picked that isn't signed in now listens for nobody:
 * Scarlet doesn't swap in another behind their back, and Settings says so.
 */
export function chooseListener(agents: ReadonlyArray<SignedInAgent>, setting: MediaModelSetting = "auto"): Listener | undefined {
  if (setting === "off") return undefined;
  if (setting === "auto") return listenerAmong(agents);
  return selectedHelper(hearingModels(agents), setting);
}

export function listenerAmong(agents: readonly SignedInAgent[]): Listener | undefined {
  return mediaModels(agents, "audio", true)[0];
}

/** What a request saw through the model that watches for it (`POST /projects/:id/watch`). */
export type WatchResult =
  | { state: "seen"; answer: string; heard?: true; by: Listener }
  | { state: "watching"; by: Listener }
  | { state: "failed"; error: string; by: Listener }
  | { state: "unavailable"; reason: string };

export function watchingModels(agents: readonly SignedInAgent[]): Listener[] {
  return mediaModels(agents, "video");
}

/** Whether this agent's harness carries a run on in its own session (`resume`). */
export function harnessResumes(agent: string | undefined): boolean {
  return !!(agent && Object.hasOwn(KNOWN, agent) && KNOWN[agent]!.resume);
}

/**
 * The model that watches video under the editor's Vision setting (`watching`). A model they picked that isn't signed
 * in now watches for nobody: Scarlet doesn't swap in another behind their back, and Settings says so.
 */
export function chooseWatcher(agents: ReadonlyArray<SignedInAgent>, setting: MediaModelSetting = "auto"): Listener | undefined {
  if (setting === "off") return undefined;
  const models = watchingModels(agents);
  if (setting === "auto") return models.find(m => !m.sampledVision) ?? models[0];
  return selectedHelper(models, setting);
}

/** These generators run inside the provider. Their names aren't session model IDs. */
export const IMAGE_GENERATORS = [
  { agent: "gemini", label: "Nano Banana" },
  { agent: "codex", label: "GPT Image" },
] as const;

export function imageGeneratorForAgent(agent: string | undefined) {
  return IMAGE_GENERATORS.find(g => g.agent === agent);
}

export function harnessGeneratesImages(agent: string | undefined): boolean {
  return !!imageGeneratorForAgent(agent);
}

/** One reference picture handed to `generateImage` from the project or the caller's folder. */
export type GenerateImageReferenceInput =
  | { data: string; filename?: string; mimeType?: string; note?: string }
  | { mediaId: string; t?: number; area?: readonly [number, number, number, number]; note?: string }
  | { attachmentId: string; note?: string };

/** Request body for `POST /projects/:id/generate-image`. */
export interface GenerateImageRequest {
  taskId: string;
  jobId?: string;
  prompt?: string;
  aspectRatio?: "16:9" | "9:16" | "1:1" | "4:3" | "3:4" | "3:2" | "2:3";
  transparent?: boolean;
  references?: GenerateImageReferenceInput[];
  again?: boolean;
}

/** Metadata returned when a helper submits a generated image (`POST /projects/:id/generated-images/:jobId/result`). */
export interface SubmittedImageMeta {
  jobId: string;
  mimeType: string;
  width: number;
  height: number;
  hasAlpha: boolean;
  bytes: number;
  note?: string;
}

/** What a request received from the image-generation helper (`POST /projects/:id/generate-image`). */
export type ImageGenerateResult =
  | {
      state: "generated";
      jobId: string;
      mimeType: string;
      width: number;
      height: number;
      hasAlpha: boolean;
      bytes: number;
      note?: string;
      by: Listener;
    }
  | { state: "generating"; jobId: string; by: Listener }
  | { state: "failed"; error: string; by: Listener }
  | { state: "unavailable"; reason: string };

/** A built-in generator can have several session models. Never infer generation from image input. */
function generatorSessions(a: SignedInAgent) {
  const models = [...new Set([a.model, ...(a.models ?? [])].filter((m): m is string => !!m))];
  return (models.length ? models : [undefined]).filter(m =>
    a.modelOptions?.[m ?? ""]?.imageGeneration ?? (a.id === "gemini"));
}

export function imageGenerationModels(agents: readonly SignedInAgent[]): Listener[] {
  const usable = agents.filter(a => a.installed && a.loggedIn !== false);
  const choices: Listener[] = IMAGE_GENERATORS.filter(g => usable.some(a => a.id === g.agent && generatorSessions(a).length));
  const seen = new Set<string>();
  for (const a of usable) {
    if (!["openrouter", "custom", "lmstudio"].includes(a.id)) continue;
    for (const [model, options] of Object.entries(a.modelOptions ?? {})) {
      if (!options.outputModalities?.includes("image") || seen.has(a.id + ":" + model)) continue;
      seen.add(a.id + ":" + model);
      choices.push({ agent: a.id, model, label: a.modelLabels?.[model] ?? model });
    }
  }
  return choices;
}

/** Direct API models require an explicit pick. Older settings may pin the session behind a built-in. */
export function chooseImageGenerator(agents: readonly SignedInAgent[], setting: MediaModelSetting = "auto"): Listener | undefined {
  const key = mediaModelKey(setting);
  if (key === "off") return undefined;
  const choices = imageGenerationModels(agents);
  const generator = choices.find(g => !g.model && (key === "auto" || key.startsWith(g.agent + ":")));
  if (!generator) return selectedHelper(choices, setting);
  const pinned = key === "auto" || key === listenerKey(generator) ? undefined : key.slice(generator.agent.length + 1);
  for (const a of agents) {
    if (a.id !== generator.agent || !a.installed || a.loggedIn === false) continue;
    const sessions = generatorSessions(a);
    if (!sessions.length || (pinned !== undefined && !sessions.includes(pinned))) continue;
    const model = pinned ?? sessions[0];
    return withTuning(model ? { ...generator, model } : generator, setting);
  }
  return undefined;
}

export function agentCapabilities(agent: string | undefined, override?: Partial<AgentCapabilities> | string, model?: string, inputs?: readonly string[]): AgentCapabilities {
  const known = (agent && Object.hasOwn(KNOWN, agent) && KNOWN[agent]) || UNKNOWN;
  const base = {
    ...known,
    images: inputs?.length ? inputs.includes("image") : known.images || modelSeesImages(agent, model),
    audio: inputs?.length ? modelHearsAudio(agent, model, inputs) : known.audio,
    ...(known.audioFiles && { audioFiles: modelHearsAudioFiles(agent, model, inputs) }),
    ...((inputs?.length || known.videoFiles) && { videoFiles: modelWatchesVideoFiles(agent, model, inputs) }),
  };
  let extra: Partial<AgentCapabilities> = {};
  if (typeof override === "string" && override.trim()) {
    try {
      const parsed = JSON.parse(override) as Record<string, unknown>;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
      for (const key of ["images", "audio", "audioFiles", "videoFiles", "files", "shell", "web", "plan", "briefTools"] as const) if (typeof parsed[key] === "boolean") extra[key] = parsed[key] as boolean;
      if (typeof parsed.resultChars === "number") extra.resultChars = parsed.resultChars;
      if (typeof parsed.toolDescriptionChars === "number" && Number.isSafeInteger(parsed.toolDescriptionChars) && parsed.toolDescriptionChars >= 1_000) extra.toolDescriptionChars = parsed.toolDescriptionChars;
      if (typeof parsed.mediaBytes === "number" && Number.isSafeInteger(parsed.mediaBytes) && parsed.mediaBytes > 0) extra.mediaBytes = parsed.mediaBytes;
      if (typeof parsed.toolWaitSeconds === "number" && Number.isFinite(parsed.toolWaitSeconds) && parsed.toolWaitSeconds > 0) extra.toolWaitSeconds = parsed.toolWaitSeconds;
    } catch {
      extra = {};
      // The value is the user's own text, so it stays out of the log.
      console.warn('[scarlet] SCARLET_AGENT_CAPS ignored: it must be a JSON object such as {"audio":true}');
    }
  } else if (override && typeof override === "object") extra = override;
  const fallbackResultChars = validResultChars(base.resultChars) ? base.resultChars : DEFAULT_RESULT_CHARS;
  const resultChars = validResultChars(extra.resultChars) ? extra.resultChars : fallbackResultChars;
  const caps = { ...base, ...extra, resultChars };
  // Require both inputs from a single host and keep sample delivery separate from playback.
  if (agent === "codex" && inputs?.includes("image") && inputs.includes("audio") && caps.images && caps.audio && !caps.videoFiles) {
    return { ...caps, sampledVision: true };
  }
  return caps;
}
