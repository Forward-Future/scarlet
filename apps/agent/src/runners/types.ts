import { cutText, planText, type AgentEffort, type AgentId, type AgentUsage, type PlanStep, type SubscriptionQuota, type TaskPrompt } from "@scarlet/shared";
import type { ProvidersConfig } from "../config.js";

export type RunnerEventType = "log" | "tool" | "question" | "plan" | "result" | "error";

export interface RunnerEvent {
  type: RunnerEventType;
  text: string;
  data?: Record<string, unknown>;
}

export interface McpSpec {
  command: string;
  args: string[];
  env: Record<string, string>;
  /** This server puts down the file `SCARLET_READY_FILE` names once its agent asks for its tools. */
  saysReady?: boolean;
}

export type CodexFallbackReason = "api_key" | "project_config" | "home_unavailable" | "auth_unavailable" | "isolation_unavailable" |
  "initialize_failed" | "thread_start_failed" | "thread_resume_failed" | "thread_policy_mismatch" | "app_server_unavailable";

/**
 * What a request's agent works with beyond Scarlet's tools: its harness's shell (sandboxed to the task folder,
 * writing only there and reaching the web), file tools and web search. The editor chose this for every model and every
 * request (2026-11-21).
 */
export interface Workspace {
  /** Host-owned ffmpeg and ffprobe launchers, first on the shell's PATH and read-only to the task. */
  binDir?: string;
  /** Folders outside the task folder the shell must read to run those programs. */
  readDirs: string[];
}

/** The task folder's subfolder of CLI control files, which hold Scarlet's access token: never readable by the agent. */
export const CONTROL_DIR = ".scarlet";

/** A CLI's environment for a run: without Scarlet's own variables (the token among them), its links first on PATH. */
export function workspaceEnv(env: NodeJS.ProcessEnv, workspace: Workspace | undefined): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) if (!/^SCARLET_/i.test(key)) out[key] = value;
  if (workspace?.binDir) {
    const pathKey = Object.keys(out).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
    out[pathKey] = [workspace.binDir, out[pathKey]].filter(Boolean).join(process.platform === "win32" ? ";" : ":");
  }
  return out;
}

export type RunPrompt = Pick<TaskPrompt, "systemPrompt" | "instruction" | "promptJpeg">;

export interface RunAgentOptions extends RunPrompt {
  agent: AgentId;
  model?: string;
  effort?: AgentEffort;
  /** Fast mode (Claude fast mode / Codex fast service tier). */
  fast?: boolean;
  serviceTier?: string;
  /** Continue this CLI session (it asked the question `instruction` answers). */
  resumeSession?: string;
  /** Request extended (1-hour) prompt-cache TTL on harnesses that support it (Claude `ENABLE_PROMPT_CACHING_1H=1`). */
  extendedCacheTtl?: boolean;
  /** Launch the CLI with its own to-do tool on. The engine decides (`plan` in the task's prompt). */
  plan?: boolean;
  /** Scarlet's tools (unprefixed) the run's helper agents may have; absent, no helpers (`helperTools` in the task's prompt). */
  helperTools?: string[];
  /** The engine's words for the turn after Scarlet refused a tool, `{tool}` standing for its name (`refusedTool`). */
  refusedTool?: string;
  /** Per-task workspace. The agent may write temp files here. */
  cwd: string;
  /**
   * The harness's own shell, file and web tools, beside Scarlet's, for a request. Absent for a side check or a skill's
   * edit, whose runs have Scarlet's tools only.
   */
  workspace?: Workspace;
  /**
   * The engine's prompt for this run without its harness's shell, for a runner that has to relaunch it so (Codex where
   * Windows has no MXC sandbox): the prompt it was given says the run has one.
   */
  promptWithoutShell?: () => Promise<RunPrompt>;
  mcp: McpSpec;
  onEvent: (ev: RunnerEvent) => void;
  onCodexFallback?: (reason: CodexFallbackReason) => void;
  /** Cumulative tokens observed so far in this CLI invocation. */
  onUsage?: (usage: AgentUsage) => void;
  /** Live subscription quota update emitted by the CLI during a run (e.g. Codex `account/rateLimits/updated`). */
  onQuota?: (quota: SubscriptionQuota) => void;
  signal?: AbortSignal;
  /** The host removes the copied OpenCode sign-in itself, so the runner must not (the desktop bridge runs one attempt per process). */
  hostOwnsAuthCleanup?: boolean;
  /** Optional cap on the whole run. None by default: a working agent takes as long as it needs. */
  timeoutMs?: number;
  /** Stop the CLI once it has written nothing for this long. Default `DEFAULT_STALL_MS`. */
  stallMs?: number;
  /** Override the CLI executable (tests, or a non-PATH install). */
  bin?: string;
  env?: NodeJS.ProcessEnv;
  /** The extra providers' addresses and keys from agent.json, for an Ollama, LM Studio, OpenRouter or custom endpoint run. */
  providers?: ProvidersConfig;
  /**
   * Variables Claude Code takes from its `--settings` flag, which outranks the user's own settings files: a provider
   * run's address and model, so a user's `env` block can't send it elsewhere. Never a secret: it is on the command line.
   */
  settingsEnv?: Record<string, string>;
  /**
   * The host's own log (never the task's events): how the CLI was launched and ended, and which way the run went where
   * it had a choice (a fallback, a retry). Never the prompt, the model's words or a secret.
   */
  log?: (msg: string) => void;
  /** The task the run is for, which names its lines in the host's log. */
  task?: string;
}

/** A retry may see a different edit. Replace the picture with its instructions, including when the new prompt has none. */
export async function refreshPromptWithoutShell(opts: RunAgentOptions, onError?: (error: unknown) => void): Promise<RunAgentOptions> {
  const prompt = await opts.promptWithoutShell?.().catch(error => { onError?.(error); });
  if (!prompt) return opts;
  const { systemPrompt, instruction, promptJpeg } = prompt;
  return { ...opts, systemPrompt, instruction, promptJpeg };
}

export interface RunAgentResult {
  ok: boolean;
  summary: string;
  /** Set when the agent called task_question: the host must not complete the task. */
  question?: string;
  /** Provider-reported success. The engine acknowledges the durable pause. */
  questionPosted?: boolean;
  error?: string;
  exitCode?: number | null;
  /** The run was stopped: at its `timeoutMs` cap, or because it went silent (`stalled`). */
  timedOut?: boolean;
  stalled?: boolean;
  aborted?: boolean;
  /** The CLI session this run used, for resuming after a question. */
  sessionId?: string;
  /** The CLI could not open `resumeSession`. Nothing ran; start a fresh run. */
  resumeFailed?: boolean;
  /** Tokens the CLI reported for this run, when it reported any. */
  usage?: AgentUsage;
}

export type RunAgentFn = (opts: RunAgentOptions) => Promise<RunAgentResult>;

/** The agent's plan as its harness just reported it, whole. The engine records it only when it changed. */
export function planEvent(steps: PlanStep[]): RunnerEvent {
  return { type: "plan", text: planText(steps), data: { steps } };
}

/** Emit a plan event only when the serialized steps differ from `previous`. */
export function nextPlanEvent(steps: PlanStep[], previous: string | undefined): { serialized: string; event: RunnerEvent } | undefined {
  const serialized = JSON.stringify(steps);
  if (serialized === previous) return undefined;
  return { serialized, event: planEvent(steps) };
}

/** The harness started compacting the run's context: drives the live status line only, not the log or chat. */
export const COMPACTING = { type: "log", text: "Compacting context", data: { kind: "compaction", active: true } } as const satisfies RunnerEvent;
/** Compaction finished or aborted before a boundary event arrived: clears the live status line. */
export const COMPACTION_ENDED = { type: "log", text: "Compacting context", data: { kind: "compaction", active: false } } as const satisfies RunnerEvent;
/** The harness compacted the run's context. The engine logs it, with the task, and keeps it out of the chat. */
export const COMPACTED = { type: "log", text: "Context compacted", data: { kind: "compaction" } } as const satisfies RunnerEvent;

/** Five times the longest silence measured across real editing runs (1.9 minutes). */
export const DEFAULT_STALL_MS = 10 * 60 * 1000;

/** Matches the Scarlet question tool however the CLI namespaces it (mcp__scarlet__task_question, scarlet__task_question, scarlet:task_question, task_question). */
export function isQuestionTool(name: string | undefined): boolean {
  return name === "mcp_scarlet_task_question" || (!!name && /(^|__|\.|\/|:)task_question$/.test(name));
}

/**
 * The words of a task_question call, when it has any. Only such a call is a question: one with no words is refused by
 * Scarlet's MCP server, and the model hears why and tries again. Taken for a question, it put the call's raw input
 * before the editor. The desktop host reads it the same way.
 */
export function questionText(input: unknown): string | undefined {
  const text = input && typeof input === "object" ? (input as { text?: unknown }).text : undefined;
  return typeof text === "string" && text.trim() ? text : undefined;
}

/** Strip the MCP namespace prefix for display: mcp__scarlet__timeline_get -> scarlet.timeline_get */
export function prettyToolName(name: string): string {
  const m = /^mcp__([^_]+(?:_[^_]+)*?)__(.+)$/.exec(name);
  if (m) return `${m[1]}.${m[2]}`;
  if (name.startsWith("mcp_scarlet_")) return `scarlet.${name.slice("mcp_scarlet_".length)}`;
  return name.replace(/^scarlet(?:__|\/|:)/, "scarlet.");
}

/**
 * The Scarlet tool a call through `tool_call` makes, by its bare name ("transcript_get"), with that tool's arguments.
 * `tool_call` is how the MCP server gives a run with brief tools (Gemini, and Ollama, LM Studio and OpenRouter through
 * Claude Code) the tools it doesn't list on their own, so read this way the run's history says what Scarlet did.
 * Undefined for any other call, and for a question: the server refuses one asked through `tool_call`, so it was never
 * asked. The desktop host reads it the same way (`tool_call_target`).
 */
/** What a call through `tool_call` may name its target and arguments, matching `packages/mcp/src/brief-tools.ts`. */
const TOOL_CALL_NAMED = ["name", "Name", "tool", "Tool", "toolName", "ToolName", "tool_name"];
const TOOL_CALL_GIVEN = ["arguments", "Arguments", "args", "Args", "params", "Params", "parameters", "Parameters", "input"];
const TOOL_CALL_WRAPPER = new Set([...TOOL_CALL_NAMED, ...TOOL_CALL_GIVEN, "ServerName"]);

function toolCallObject(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  if (typeof value !== "string" || !value.trim().startsWith("{")) return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

export function toolCallTarget(rawName: string, input: unknown): { name: string; input: unknown } | undefined {
  if (prettyToolName(rawName) !== "scarlet.tool_call" || !input || typeof input !== "object" || Array.isArray(input)) return undefined;
  const call = input as Record<string, unknown>;
  const raw = TOOL_CALL_NAMED.map(key => call[key]).find((value): value is string => typeof value === "string" && !!value.trim());
  if (!raw) return undefined;
  const name = raw.trim().toLowerCase().replace(/^(?:mcp__scarlet__|mcp_scarlet_|scarlet__|scarlet[./:])/, "");
  if (!name || !/^[a-z0-9_]+$/.test(name) || isQuestionTool(name)) return undefined;
  const named = TOOL_CALL_GIVEN.map(key => toolCallObject(call[key])).find(value => value !== undefined);
  const args = named ?? Object.fromEntries(Object.entries(call).filter(([key]) => !TOOL_CALL_WRAPPER.has(key)));
  return { name, input: args };
}

export function briefInput(input: unknown, max = 160): string {
  if (input === undefined || input === null) return "";
  if (typeof input === "object" && !Array.isArray(input) && Object.keys(input as object).length === 0) return "";
  let s: string;
  try {
    s = typeof input === "string" ? input : JSON.stringify(input);
  } catch {
    s = String(input);
  }
  return s.length > max ? `${cutText(s, max - 1)}…` : s;
}

/** Format a failed tool call without a dangling colon when no detail was reported. */
export function toolFailedText(name: string, detail: unknown, max = 400): string {
  const text = briefInput(detail, max);
  return text ? `${name} failed: ${text}` : `${name} failed`;
}

const AUTH_ERROR = new RegExp([
  /not logged in|not signed in|please (?:run \/login|log ?in|sign in)|run (?:\w+ )?login\b|\/login\b|log ?in again|sign in again/,
  /invalid (?:api[ _-]?key|x-api-key|bearer|authentication)|authentication(?:_error| required| failed| error)|failed to authenticate/,
  /unauthenticated|not authenticated|unauthori[sz]ed|missing bearer or basic authentication|\b401\b/,
  /token (?:has )?(?:expired|been revoked|is invalid)|oauth access token is invalid|credentials? (?:are |is )?(?:missing|invalid|expired)/,
].map((re) => re.source).join("|"), "i");

/** True when a runner error indicates the CLI is signed out or its credentials were rejected. */
export function isAuthError(error: string | undefined): boolean {
  return !!error && AUTH_ERROR.test(error);
}

const CLI_AUTH_LABELS: Record<string, string> = {
  claude: "Claude Code",
  codex: "Codex",
  gemini: "Gemini",
};

/** Replace raw CLI/HTTP auth dumps with a clear sentence naming the model to sign back in to. */
export function plainAuthError(agent: string, error: string | undefined): string | undefined {
  if (!isAuthError(error)) return undefined;
  if (agent === "opencode") return "Run opencode auth login in a terminal, then refresh models in Scarlet.";
  const label = CLI_AUTH_LABELS[agent];
  return label ? `Not signed in to ${label}. Sign in to ${label} in Settings, then try again.` : undefined;
}
