/** Claude receives the opening message on stdin. A side check can call only Scarlet MCP tools; a request has its shell, file and web tools too. */
import { mkdir, open, readdir, realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import { writePrivateFile } from "../private-files.js";
import { claudeConfigDir, claudeProjectDirs } from "../taskDirs.js";
import { briefInput, COMPACTED, COMPACTING, COMPACTION_ENDED, CONTROL_DIR, DEFAULT_STALL_MS, isAuthError, isQuestionTool, nextPlanEvent, prettyToolName, questionText, refreshPromptWithoutShell, toolCallTarget, workspaceEnv, type RunAgentOptions, type RunAgentResult, type RunnerEvent } from "./types.js";
import { asRecord, earlyResult, errMsg, exitError, jsonLine, resolveCli, runnerLog, spawnLines, tailSummary } from "./spawn.js";
import { addUsage, claudeUsage, claudeUsageSinceLastResult, createUsageReporter, mostUsage, usageWithModel } from "./usage.js";
import { reportSteps, stepsReport, stepTokensFromUsage, type StepsReport } from "./usageSteps.js";
import type { AgentUsage, PlanStep } from "@scarlet/shared";

/**
 * Claude Code's own to-do tools, which Scarlet reads the agent's plan from and never calls. TaskCreate adds one step
 * and its result names the step's id; TaskUpdate changes one step by id. A Claude Code from before those has
 * TodoWrite, which takes the whole list. `--tools` takes the names a CLI knows and passes over the rest.
 */
const CLAUDE_PLAN_TOOLS = ["TaskCreate", "TaskUpdate", "TodoWrite"];
/** Claude Code's own tools a request's agent has beside Scarlet's: a shell, files and the web. */
const CLAUDE_WORKSPACE_TOOLS = ["Bash", "Read", "Write", "Edit", "Glob", "Grep", "WebSearch", "WebFetch"];
/** Allowed without asking. `WebFetch(domain:*)` also lets the shell's sandbox reach any web address. */
const CLAUDE_WORKSPACE_ALLOWED = [...CLAUDE_WORKSPACE_TOOLS, "WebFetch(domain:*)"];
/**
 * Claude Code's tool search. With it, Scarlet's tools are listed by name and each one's definition loads when the model
 * looks it up, whole up to 16,384 characters. Without it every definition is sent on every turn, about three quarters of
 * a turn's tokens, and a description longer than 4,096 characters is cut there: Claude never read the end of
 * `timeline_propose`'s, `dialogue_apply_cuts`'s or `dialogue_check_repeats`'s (claude 2.1.329, 2026-11-21). A tool
 * marked `anthropic/alwaysLoad` (`ALWAYS_LOADED_TOOLS` in the MCP server) is sent whole from the start.
 */
const CLAUDE_TOOL_SEARCH = "ToolSearch";
/** The one helper type a request's agent may start: it has Scarlet's tools that only watch, hear and read. */
export const CLAUDE_HELPER = "helper";
/** Claude Code's helper tool, by its name now and before. */
const CLAUDE_HELPER_TOOLS = ["Agent", "Task"];
/**
 * Claude Code's own helper types, refused by name: each would have every tool of the run, Scarlet's saving tools
 * included. Allowing only the helper doesn't stop them (claude 2.1.341, 2026-12-13); a type not named here that runs
 * anyway stops the run (`strayHelpers`).
 */
export const CLAUDE_BUILT_IN_HELPERS = ["claude", "general-purpose", "Explore", "Plan", "statusline-setup", "claude-code-guide", "fork", "web-fetch", "output-style-setup"];
const HELPER_ABOUT = "Watches, hears and reads parts of the edit and its recordings with Scarlet's tools and reports what it finds, so several stretches can be checked at once. It changes nothing.";
const HELPER_PROMPT = "You look at and listen to the parts of a video edit you are asked about with the tools you have, and report what you find, plainly and with times. You cannot change the edit.";
export const STRAY_HELPER = "Claude Code started a helper Scarlet doesn't give, which could change the edit, so Scarlet stopped the run.";
/** Credential stores and Scarlet's own data directories that a sandboxed shell must never read. */
export const CLAUDE_SENSITIVE_DENY_READ = [
  "~/.ssh",
  "~/.aws",
  "~/.gnupg",
  "~/.kube",
  "~/.codex",
  "~/.config/gh",
  "~/.netrc",
  "~/.npmrc",
  "~/Library/Application Support/com.forwardfuture.scarlet/data",
  "~/.local/share/com.forwardfuture.scarlet/data",
] as const;
const PLAN_READS = new Set(["TaskList", "TaskGet", "TodoRead"]);
const STEP_STATE: Record<string, PlanStep["state"]> = { pending: "pending", in_progress: "in_progress", completed: "done" };

/** Why a run whose Scarlet MCP server failed has failed: Claude Code carries on without it and calls the run a success. */
const MCP_FAILED = "Scarlet's MCP server failed to start, so Claude Code had no editing tools.";

/** The plan as Claude Code's to-do tools have left it, and their calls still waiting for a result. */
interface ClaudePlanState {
  steps: Array<PlanStep & { id: string }>;
  calls: Record<string, { create: string } | { update: { id: string; status?: string; subject?: string } }>;
  /** The plan last passed on. */
  sent?: string;
}

const str = (value: unknown) => typeof value === "string" && value.trim() ? value.trim() : undefined;

/** Note a call to one of Claude Code's to-do tools. True when the call was one, so it isn't logged as a Scarlet tool. */
function planCall(plan: ClaudePlanState, name: string, id: string, input: unknown): boolean {
  const args = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  if (name === "TaskCreate") plan.calls[id] = { create: str(args.subject) ?? str(args.description) ?? "" };
  else if (name === "TaskUpdate") plan.calls[id] = { update: { id: String(args.taskId ?? ""), status: str(args.status), subject: str(args.subject) } };
  else if (name === "TodoWrite") {
    // The whole list, each with its state. The result only confirms it.
    const todos = Array.isArray(args.todos) ? args.todos as Array<{ content?: unknown; status?: unknown }> : [];
    plan.steps = todos.flatMap((todo, i) => {
      const step = str(todo?.content);
      return step ? [{ id: String(i), text: step, state: STEP_STATE[String(todo.status)] ?? "pending" }] : [];
    });
  } else return PLAN_READS.has(name);
  return true;
}

/** Apply a to-do call's result to the plan. True when the result was one. */
function planResult(plan: ClaudePlanState, id: string, failed: boolean, content: unknown, result: unknown): boolean {
  const call = plan.calls[id];
  if (!call) return false;
  delete plan.calls[id];
  if (failed) return true;
  if ("create" in call) {
    // "Task #3 created successfully: Check the join"; the line's tool_use_result carries the same id.
    const made = /Task #(\S+) created/.exec(flattenToolResult(content))?.[1] ?? str((result as { task?: { id?: unknown } } | undefined)?.task?.id);
    if (made && call.create) plan.steps.push({ id: made, text: call.create, state: "pending" });
    return true;
  }
  const step = plan.steps.find(s => s.id === call.update.id);
  if (!step) return true;
  if (call.update.status === "deleted") plan.steps = plan.steps.filter(s => s !== step);
  else if (call.update.status && STEP_STATE[call.update.status]) step.state = STEP_STATE[call.update.status]!;
  if (call.update.subject) step.text = call.update.subject;
  return true;
}

/** The plan as an event, once it has changed and no step is still being added: several are added in one message. */
function planChange(plan: ClaudePlanState): RunnerEvent[] {
  if (Object.values(plan.calls).some(call => "create" in call)) return [];
  const steps = plan.steps.map(({ text, state }) => ({ text, state }));
  const next = nextPlanEvent(steps, plan.sent ?? "[]");
  if (!next) return [];
  plan.sent = next.serialized;
  return [next.event];
}

export interface ClaudeParseState {
  texts: string[];
  result?: string;
  resultIsError?: boolean;
  /** A good result is in and no turn has begun since: the CLI only waits for a command it left running. */
  answered?: boolean;
  pendingQuestion?: { id: string; text: string; tool: string };
  question?: string;
  questionPosted: boolean;
  /** Set when the tool_result for the question arrived, or Scarlet's MCP server failed: the runner should stop the process. */
  shouldStop: boolean;
  /** Scarlet's MCP server as the init line reported it ("connected", "failed", …), when it was listed. */
  mcpStatus?: string;
  sessionId?: string;
  /** The CLI opened a session. A resume that finds none fails before this. */
  started?: boolean;
  model?: string;
  /** What the result lines so far add up to, or an older Claude Code's last one. */
  usage?: AgentUsage;
  /** How many of the messages, in `messageOrder`, those lines cover, helpers' included. */
  counted: number;
  /** Per API message, by message id: the run's tokens as it works, and all there is of what no result line covers. */
  messageUsage: Record<string, AgentUsage>;
  /** The API message being written now, by the helper call it is for (empty for the run's own). */
  streaming: Record<string, string>;
  /** Chronological order of API message ids observed, for per-step cache-miss analysis. */
  messageOrder: string[];
  /** The messages of helpers, by id: their tokens are the run's, their steps aren't. */
  helperMessages: Set<string>;
  /** The agent's own plan, when the CLI was launched with its to-do tools. */
  plan: ClaudePlanState;
  /** Whether Claude Code is currently compacting the session's context. */
  compacting?: boolean;
  /** Helper calls of a type Scarlet doesn't give, by tool use id; one that runs stops the run (`STRAY_HELPER`). */
  strayHelpers?: Set<string>;
  strayHelperRan?: boolean;
}

export function newClaudeState(): ClaudeParseState {
  return { texts: [], questionPosted: false, shouldStop: false, counted: 0, messageUsage: {}, streaming: {}, messageOrder: [], helperMessages: new Set(), plan: { steps: [], calls: {} } };
}

type ContentBlock =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: unknown }
  | { type: "tool_result"; tool_use_id: string; content?: unknown; is_error?: boolean }
  | { type: string; [k: string]: unknown };

/** Note an API message's tokens. It is reported several times, and only the report that ends it has its real output. */
function noteMessage(st: ClaudeParseState, id: string, raw: unknown, model: unknown): void {
  const usage = claudeUsage(raw, typeof model === "string" ? model : st.model);
  if (!usage) return;
  if (!(id in st.messageUsage)) st.messageOrder.push(id);
  st.messageUsage[id] = mostUsage(usage, st.messageUsage[id])!;
}

/** A message's tokens from the events of its stream: what it read as it starts, what it wrote as it ends. */
function noteStreamEvent(msg: Record<string, unknown>, st: ClaudeParseState): void {
  const event = msg.event as { type?: unknown; message?: { id?: unknown; model?: unknown; usage?: unknown }; usage?: unknown } | undefined;
  const writer = typeof msg.parent_tool_use_id === "string" ? msg.parent_tool_use_id : "";
  if (event?.type === "message_start" && typeof event.message?.id === "string") {
    st.streaming[writer] = event.message.id;
    if (writer) st.helperMessages.add(event.message.id);
    noteMessage(st, event.message.id, event.message.usage, event.message.model);
  } else if (event?.type === "message_delta" && st.streaming[writer]) {
    noteMessage(st, st.streaming[writer], event.usage, undefined);
  }
}

/** Parse one stream-json line from `claude -p --output-format stream-json --verbose`. */
export function parseClaudeLine(line: string, st: ClaudeParseState): RunnerEvent[] {
  // Anything that isn't one JSON object (a warning, null, a number, a list) is noise: surface it as a log line.
  const msg = jsonLine(line);
  if (!msg) return [{ type: "log", text: line }];
  const events: RunnerEvent[] = [];
  const type = msg.type as string | undefined;
  if ((type === "system" && msg.subtype === "init") || type === "assistant" || type === "user" || type === "stream_event") {
    st.started = true;
    st.answered = false;
  }

  if (type === "system") {
    if (msg.subtype === "init") {
      if (typeof msg.session_id === "string" && msg.session_id) st.sessionId = msg.session_id;
      const servers = (msg.mcp_servers as Array<{ name: string; status: string }> | undefined) ?? [];
      const scarlet = servers.find((s) => s.name === "scarlet");
      st.mcpStatus = scarlet?.status;
      // This runner offers only Scarlet's tools, so nothing useful can follow.
      if (scarlet?.status === "failed") st.shouldStop = true;
      if (typeof msg.model === "string" && msg.model) st.model = msg.model;
      events.push({
        type: "log",
        text: `Claude Code session started${msg.model ? ` (${String(msg.model)})` : ""}${scarlet ? `; Scarlet MCP ${scarlet.status}` : "; Scarlet MCP server not listed"}`,
        // The engine keeps the session id, so a run cut short by a quit can carry on in this session.
        data: { kind: "init", model: msg.model, mcp: servers, ...(st.sessionId && { sessionId: st.sessionId }) },
      });
      if (scarlet && scarlet.status !== "connected") {
        events.push({ type: "error", text: `Scarlet MCP server status: ${scarlet.status}` });
      }
    } else if (msg.subtype === "status") {
      if (msg.status === "compacting") {
        if (!st.compacting) {
          st.compacting = true;
          events.push(COMPACTING);
        }
      } else if (st.compacting && msg.status !== "requesting") {
        // "requesting" only says a call to the model went out, which a compaction makes too.
        st.compacting = false;
        events.push(COMPACTION_ENDED);
      }
    } else if (msg.subtype === "compact_boundary") {
      // Claude Code compacted the session's context. The engine logs it and keeps it out of the chat.
      st.compacting = false;
      const meta = (msg.compact_metadata ?? {}) as { trigger?: unknown; pre_tokens?: unknown; post_tokens?: unknown };
      events.push({ ...COMPACTED, data: { ...COMPACTED.data, ...(typeof meta.trigger === "string" && { trigger: meta.trigger }),
        ...(typeof meta.pre_tokens === "number" && { preTokens: meta.pre_tokens }), ...(typeof meta.post_tokens === "number" && { postTokens: meta.post_tokens }) } });
    }
    return events;
  }

  if ((type === "assistant" || type === "user") && typeof msg.parent_tool_use_id === "string" && st.strayHelpers?.has(msg.parent_tool_use_id)) {
    // A helper Scarlet refused is at work: stop before it can change anything.
    st.strayHelperRan = true;
    st.shouldStop = true;
    return events;
  }
  if (type === "assistant" || type === "user") {
    const message = msg.message as { id?: unknown; model?: unknown; usage?: unknown; content?: ContentBlock[] | string } | undefined;
    const content = message?.content;
    if (type === "assistant" && typeof message?.id === "string") {
      // One API message can arrive as several lines, each with the count it began with. `noteStreamEvent` has the final
      // one of the run's own, and a result line or the session Claude Code saves (`takeFinalCounts`) that of a helper's.
      noteMessage(st, message.id, message.usage, message.model);
      if (typeof msg.parent_tool_use_id === "string") st.helperMessages.add(message.id);
    }
    if (typeof content === "string") {
      if (type === "assistant" && content.trim()) {
        st.texts.push(content);
        events.push({ type: "log", text: content });
      }
      return events;
    }
    for (const block of Array.isArray(content) ? content : []) {
      if (!block || typeof block !== "object") continue;
      if (block.type === "text" && type === "assistant") {
        const t = (block as { text?: unknown }).text;
        if (typeof t === "string" && t.trim()) {
          st.texts.push(t);
          events.push({ type: "log", text: t });
        }
      } else if (block.type === "tool_use") {
        const made = block as { id: string; name: string; input: unknown };
        // A run with brief tools (Ollama, LM Studio, OpenRouter) reaches most tools through `tool_call`: the call it
        // makes is what the run did, named as Claude Code names that tool.
        const through = toolCallTarget(made.name, made.input);
        const b = through ? { id: made.id, name: `mcp__scarlet__${through.name}`, input: through.input } : made;
        const pretty = prettyToolName(b.name);
        if (CLAUDE_HELPER_TOOLS.includes(b.name) && (b.input as { subagent_type?: unknown } | null)?.subagent_type !== CLAUDE_HELPER) {
          (st.strayHelpers ??= new Set()).add(b.id);
        }
        if (planCall(st.plan, b.name, b.id, b.input)) {
          events.push(...planChange(st.plan));
        } else if (isQuestionTool(b.name) && questionText(b.input)) {
          // A call with no words to ask is no question: Scarlet refuses it, and the model hears why and tries again.
          // Said once posted, as the desktop host says it, so nothing takes a question Scarlet refused for one asked.
          const text = questionText(b.input)!;
          st.pendingQuestion = { id: b.id, text, tool: b.name };
          st.question = text;
        } else {
          events.push({ type: "tool", text: `${pretty} ${briefInput(b.input)}`.trim(), data: { tool: b.name, input: b.input, toolUseId: b.id } });
        }
      } else if (block.type === "tool_result") {
        const b = block as { tool_use_id: string; content?: unknown; is_error?: boolean };
        if (!b.is_error && st.strayHelpers?.has(b.tool_use_id)) {
          st.strayHelperRan = true;
          st.shouldStop = true;
        }
        if (planResult(st.plan, b.tool_use_id, !!b.is_error, b.content, msg.tool_use_result)) {
          events.push(...planChange(st.plan));
        } else if (st.pendingQuestion && b.tool_use_id === st.pendingQuestion.id && !b.is_error) {
          const { text, tool } = st.pendingQuestion;
          st.questionPosted = true;
          st.shouldStop = true;
          events.push({ type: "question", text, data: { tool, toolUseId: b.tool_use_id } });
        } else if (b.is_error) {
          // A question Scarlet refused was never asked: the model hears why and carries on, so the run does too.
          if (st.pendingQuestion && b.tool_use_id === st.pendingQuestion.id) st.pendingQuestion = st.question = undefined;
          events.push({ type: "error", text: `Tool error: ${briefInput(flattenToolResult(b.content), 400)}`, data: { toolUseId: b.tool_use_id } });
        }
      }
    }
    return events;
  }

  if (type === "result") {
    const isError = Boolean(msg.is_error) || (typeof msg.subtype === "string" && msg.subtype.startsWith("error"));
    const result = typeof msg.result === "string" ? msg.result : "";
    const detail = Array.isArray(msg.errors) ? msg.errors.find((error) => typeof error === "string" && error.length > 0) : undefined;
    st.result = result || (isError ? String(detail ?? msg.subtype ?? "error") : "");
    st.resultIsError = isError;
    st.answered = !isError;
    // One line ends each turn, and a command or a helper that ends in the background starts another.
    const since = claudeUsageSinceLastResult(msg.model_usage_since_last_result, st.model);
    const usage = claudeUsage(msg.usage, st.model);
    if (since) {
      st.usage = addUsage(st.usage, since);
      st.counted = st.messageOrder.length;
    } else if (usage) {
      // An older Claude Code gives the turn's own count, without its helpers (see `claudeRunUsage`).
      st.usage = usage;
    }
    events.push({
      type: isError ? "error" : "result",
      text: st.result || (isError ? "Claude Code ended with an error" : "done"),
      data: {
        subtype: msg.subtype,
        durationMs: msg.duration_ms,
        turns: msg.num_turns,
        costUsd: msg.total_cost_usd,
        usage: msg.usage,
      },
    });
    return events;
  }

  if (type === "stream_event") noteStreamEvent(msg, st);
  // Hooks and anything else: ignore quietly.
  return events;
}

/**
 * The run's usage: what its result lines add up to, and the messages seen since the last one. An older Claude Code's
 * lines cover one turn and leave helpers out, so there the messages count wherever they say more.
 */
export function claudeRunUsage(st: ClaudeParseState, model?: string): AgentUsage | undefined {
  const seen = st.messageOrder.slice(st.counted).map((id) => st.messageUsage[id]).reduce(addUsage, undefined);
  return usageWithModel(st.counted ? addUsage(st.usage, seen) : mostUsage(st.usage, seen), model);
}

/**
 * Give the messages no result line covers the counts they ended with. A run stopped for its question or by the editor
 * prints no result line, but Claude Code saves each message as it ended: the run's own in its session, and each
 * helper's in a file beside it. A message that isn't there keeps the count it was printed with.
 */
async function takeFinalCounts(st: ClaudeParseState, opts: RunAgentOptions): Promise<void> {
  const uncounted = new Set(st.messageOrder.slice(st.counted));
  const session = st.sessionId ?? opts.resumeSession;
  const cwd = uncounted.size && session ? await realpath(opts.cwd).catch(() => undefined) : undefined;
  if (!cwd) return;
  for (const dir of await claudeProjectDirs(cwd, claudeConfigDir(opts.env))) {
    const helpers = join(dir, session!, "subagents");
    const names = (await readdir(helpers).catch(() => [] as string[])).filter((name) => name.endsWith(".jsonl"));
    for (const path of [join(dir, `${session}.jsonl`), ...names.map((name) => join(helpers, name))]) {
      const file = await open(path).catch(() => undefined);
      if (!file) continue;
      for await (const line of file.readLines()) {
        // The other lines can hold whole pictures.
        const saved = line.includes('"assistant"') ? jsonLine(line) : undefined;
        const message = saved?.type === "assistant" ? asRecord(saved.message) : undefined;
        if (typeof message?.id !== "string" || !uncounted.has(message.id)) continue;
        const seen = st.messageUsage[message.id]!;
        const ended = claudeUsage(message.usage, seen.model);
        if (ended && ended.outputTokens > seen.outputTokens) st.messageUsage[message.id] = ended;
      }
    }
  }
}

/** Per-step context and cache-miss summary from Claude's chronological API messages, helpers' left out. */
export function claudeStepsReport(st: ClaudeParseState): StepsReport | undefined {
  const steps = st.messageOrder.filter((id) => !st.helperMessages.has(id)).flatMap((id, idx) => {
    const u = st.messageUsage[id];
    return u ? [stepTokensFromUsage(u, idx + 1)] : [];
  });
  return stepsReport(steps);
}

function flattenToolResult(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((c) => (c && typeof c === "object" && "text" in c ? String((c as { text: unknown }).text) : "")).join("\n");
  }
  return content === undefined ? "" : JSON.stringify(content);
}

export interface ClaudeCommand {
  file: string;
  args: string[];
  stdin?: string;
  files: Record<string, string>;
}

/**
 * `--bare` keeps the user's hooks, plugins and CLAUDE.md out of Scarlet runs, but
 * it reads only ANTHROPIC_API_KEY or a cloud provider, never a subscription login.
 */
export function claudeCanRunBare(env: NodeJS.ProcessEnv): boolean {
  return ["ANTHROPIC_API_KEY", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"].some((k) => !!env[k]);
}

/** Build the exact command line (pure, for tests and for reporting). */
export function buildClaudeCommand(
  opts: Pick<RunAgentOptions, "model" | "effort" | "fast" | "serviceTier" | "systemPrompt" | "instruction" | "promptJpeg" | "mcp" | "resumeSession" | "plan" | "helperTools" | "workspace" | "settingsEnv">,
  bin: string,
  tmpDir: string,
  bare = false,
): ClaudeCommand {
  const mcpConfigPath = join(tmpDir, "mcp.json");
  const systemPath = join(tmpDir, "system.md");
  const mcpConfig = { mcpServers: { scarlet: { command: opts.mcp.command, args: opts.mcp.args, env: opts.mcp.env } } };
  const ws = opts.workspace;
  // A request's agent has Claude Code's own shell, file and web tools beside Scarlet's. Its shell runs in Claude Code's
  // sandbox, writing only in the task folder; it reaches any web address (`WebFetch(domain:*)` opens the sandbox's
  // proxy to every host), and reads nothing outside the task folder but the programs its links point at. The control
  // files (which hold Scarlet's token) and local credential stores are closed to every tool. When the shell is enabled,
  // `failIfUnavailable` refuses silent fallback to an unsandboxed shell (the runner retries without shell tools).
  // A shell's `curl` was refused every host until the sandbox's own list named them all (2026-11-21).
  const sandbox = ws
    ? { enabled: true, allowUnsandboxedCommands: false, autoAllowBashIfSandboxed: true, failIfUnavailable: true,
        network: { allowedDomains: ["*"] },
        filesystem: { denyRead: [tmpDir, ...CLAUDE_SENSITIVE_DENY_READ], ...(ws.readDirs.length && { allowRead: ws.readDirs }) } }
    : { enabled: true, allowUnsandboxedCommands: false };
  const control = `//${tmpDir.replace(/\\/g, "/").replace(/^\/+/, "")}/**`;
  const permissions = ws ? { blockReadsOutsideWorkingDirectories: true, allow: ["WebFetch(domain:*)"], deny: [`Read(${control})`, `Edit(${control})`] } : undefined;
  // A request's helpers: one type, with Scarlet's tools that change nothing; Claude Code's own types are refused.
  const helpers = ws && opts.helperTools?.length ? opts.helperTools : undefined;
  const tools = [CLAUDE_TOOL_SEARCH, ...(ws ? CLAUDE_WORKSPACE_TOOLS : []), ...(opts.plan ? CLAUDE_PLAN_TOOLS : []), ...(helpers ? CLAUDE_HELPER_TOOLS : [])];
  const args = [
    "-p",
    ...(bare ? ["--bare"] : []),
    "--output-format",
    "stream-json",
    ...(opts.promptJpeg ? ["--input-format", "stream-json"] : []),
    "--verbose",
    // A message's own lines carry the count it opened with; its real output comes only in these events.
    "--include-partial-messages",
    "--mcp-config",
    mcpConfigPath,
    "--strict-mcp-config",
    "--restricted",
    "--disable-slash-commands",
    "--exclude-dynamic-system-prompt-sections",
    "--system-prompt-snapshot",
    "on",
    "--tools",
    // Tool search, a request's own shell, file and web tools, and Claude Code's to-do list when the engine asks for the
    // agent's plan. A side check has only tool search.
    tools.join(","),
    "--allowedTools",
    ["mcp__scarlet__*", CLAUDE_TOOL_SEARCH, ...(ws ? CLAUDE_WORKSPACE_ALLOWED : [])].join(","),
    "--append-system-prompt-file",
    systemPath,
    "--permission-mode",
    "dontAsk",
    ...(helpers ? [
      "--agents", JSON.stringify({ [CLAUDE_HELPER]: { description: HELPER_ABOUT, prompt: HELPER_PROMPT, tools: helpers.map(t => `mcp__scarlet__${t}`) } }),
      "--disallowedTools", CLAUDE_HELPER_TOOLS.flatMap(tool => CLAUDE_BUILT_IN_HELPERS.map(type => `${tool}(${type})`)).join(","),
    ] : []),
    // Sessions persist so a run paused on a question can continue with the answer.
    ...(opts.resumeSession ? ["--resume", opts.resumeSession] : []),
    ...(opts.model ? ["--model", opts.model] : []),
    ...(opts.effort ? ["--effort", opts.effort] : []),
    "--settings",
    // A provider run's address and model go here too (`settingsEnv`): the flag's settings outrank the user's files.
    JSON.stringify({ sandbox, ...(permissions && { permissions }), ...(opts.settingsEnv && { env: opts.settingsEnv }), ...(opts.serviceTier ? { fastMode: opts.serviceTier === "fast" } : opts.fast ? { fastMode: true } : {}) }),
  ];
  return {
    file: bin,
    args,
    stdin: opts.promptJpeg ? JSON.stringify({ type: "user", message: { role: "user", content: [
      { type: "text", text: opts.instruction },
      { type: "image", source: { type: "base64", media_type: "image/jpeg", data: opts.promptJpeg } },
    ] } }) + "\n" : opts.instruction,
    files: { [mcpConfigPath]: JSON.stringify(mcpConfig, null, 2), [systemPath]: opts.systemPrompt },
  };
}

/** Scarlet's tools wait up to `toolWaitSeconds` (capabilities.ts) for evidence still being measured, under this deadline. */
const TOOL_DEADLINE_MS = 300_000;

/** Claude Code's MCP tool deadline: the user's own when it is longer, never shorter than the one Scarlet's waits assume. */
function mcpToolTimeout(user: string | undefined): string {
  const theirs = Number(user);
  return Number.isFinite(theirs) && theirs > TOOL_DEADLINE_MS ? String(Math.floor(theirs)) : String(TOOL_DEADLINE_MS);
}

/** Optional flags Scarlet passes to newer Claude Code CLIs that older versions reject on startup. */
const CLAUDE_COMPAT_FLAGS: ReadonlyArray<readonly [flag: string, takesValue: boolean]> = [
  ["--include-partial-messages", false],
  ["--restricted", false],
  ["--bare", false],
  ["--disable-slash-commands", false],
  ["--exclude-dynamic-system-prompt-sections", false],
  ["--system-prompt-snapshot", true],
  ["--effort", true],
];

const UNKNOWN_OPTION_RE = /\b(?:unknown|unrecognized)\s+(?:option|flag)\b|\bunexpected argument\b/i;

/** Remember unsupported optional flags per binary path + size + mtime so updates automatically re-enable them. */
const unsupportedClaudeFlags = new Map<string, Set<string>>();

async function binaryStamp(file: string): Promise<string> {
  const info = await stat(file).catch(() => undefined);
  return `${file}\0${info?.size ?? 0}\0${info?.mtimeMs ?? 0}`;
}

export function unsupportedClaudeCompatFlag(stderr: string): string | undefined {
  if (!UNKNOWN_OPTION_RE.test(stderr)) return undefined;
  const lower = stderr.toLowerCase();
  for (const [flag] of CLAUDE_COMPAT_FLAGS) {
    const needle = flag.toLowerCase();
    let from = 0;
    while (from < lower.length) {
      const idx = lower.indexOf(needle, from);
      if (idx === -1) break;
      const before = idx > 0 ? lower[idx - 1]! : "";
      const after = idx + needle.length < lower.length ? lower[idx + needle.length]! : "";
      if ((!/[a-z0-9-]/.test(before)) && (!/[a-z0-9-]/.test(after))) return flag;
      from = idx + needle.length;
    }
  }
  return undefined;
}

export function stripClaudeCompatFlag(args: string[], flag: string): boolean {
  const takesValue = CLAUDE_COMPAT_FLAGS.find(([name]) => name === flag)?.[1] ?? false;
  const before = args.length;
  const kept: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === flag) {
      if (takesValue) i++;
      continue;
    }
    if (takesValue && arg.startsWith(`${flag}=`)) continue;
    kept.push(arg);
  }
  args.splice(0, args.length, ...kept);
  return args.length < before;
}

function sandboxUnavailableFailure(stderr: string, result?: string): boolean {
  const combined = `${stderr}\n${result ?? ""}`.toLowerCase();
  return combined.includes("sandbox") && ["unavailable", "bubblewrap", "bwrap", "socat", "not supported", "cannot start", "failed to start"]
    .some(needle => combined.includes(needle));
}

export async function runClaude(opts: RunAgentOptions): Promise<RunAgentResult> {
  // Scarlet's own variables stay out of the run, so its shell never holds the token.
  let runOpts = opts;
  // Claude Code has no native OS sandbox on Windows; never expose an unsandboxed shell under `dontAsk`.
  if (process.platform === "win32" && runOpts.workspace) {
    runOpts = { ...await refreshPromptWithoutShell(runOpts), workspace: undefined };
  }
  const env = workspaceEnv(runOpts.env ?? process.env, runOpts.workspace);
  const bin = await resolveCli("claude", runOpts.bin, runOpts.env ?? process.env);
  const tmpDir = join(runOpts.cwd, CONTROL_DIR);
  await mkdir(tmpDir, { recursive: true });
  let cmd = buildClaudeCommand(runOpts, bin, tmpDir, claudeCanRunBare(env));
  for (const [p, content] of Object.entries(cmd.files)) await writePrivateFile(p, content);

  // Avoid nested-session refusal when the host itself runs under Claude Code.
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_ENTRYPOINT;
  env.MCP_TOOL_TIMEOUT = mcpToolTimeout(env.MCP_TOOL_TIMEOUT);
  // Long editing runs (with helpers, media ingest, first-cut passes, or resumes) often pause >5 minutes between turns;
  // use 1-hour cache TTL on first-party Claude unless the user explicitly configured caching env vars.
  if (runOpts.extendedCacheTtl && runOpts.agent === "claude" && !runOpts.settingsEnv
      && env.ENABLE_PROMPT_CACHING_1H === undefined && env.DISABLE_PROMPT_CACHING === undefined) {
    env.ENABLE_PROMPT_CACHING_1H = "1";
  }

  const stamp = await binaryStamp(cmd.file);
  const known = unsupportedClaudeFlags.get(stamp);
  const runLog = runnerLog(runOpts, "claude");
  if (known) {
    for (const flag of known) stripClaudeCompatFlag(cmd.args, flag);
    if (known.size) runLog(`runs without ${[...known].join(", ")}: this version refused them before`);
  }

  for (let attempt = 0; attempt <= CLAUDE_COMPAT_FLAGS.length + 1; attempt++) {
    const st = newClaudeState();
    const reportUsage = createUsageReporter(runOpts.onUsage, runOpts.model);
    // Lines that weren't one JSON object: passed on as they are, and counted here for the host's log.
    let notJson = 0;
    const handle = spawnLines(cmd.file, cmd.args, {
      cwd: runOpts.cwd,
      env,
      stdin: cmd.stdin,
      signal: runOpts.signal,
      timeoutMs: runOpts.timeoutMs,
      stallMs: runOpts.stallMs ?? DEFAULT_STALL_MS,
      answered: () => st.answered === true,
      log: runOpts.log,
      task: runOpts.task,
      onLine: (line) => {
        const events = parseClaudeLine(line, st);
        if (events.length === 1 && events[0]!.type === "log" && events[0]!.text === line) notJson++;
        for (const ev of events) {
          // A resume that finds no session falls back to a fresh run. Keep its error out of the task log.
          if (runOpts.resumeSession && !st.started && ev.type === "error") continue;
          runOpts.onEvent(ev);
        }
        // The run's tokens so far, each time they grow, as the other runners and the desktop host report them.
        reportUsage(claudeRunUsage(st, runOpts.model));
        if (st.shouldStop) {
          st.shouldStop = false;
          // The question is posted, or there are no tools; stop the agent instead of letting it ramble.
          setTimeout(() => handle.kill(), 250).unref();
        }
      },
    });
    const outcome = await handle.done;
    if (notJson) runLog(`wrote ${notJson} output line${notJson === 1 ? "" : "s"} that weren't JSON`);
    await takeFinalCounts(st, runOpts).catch((err) => runLog(`could not read the session it saved: ${errMsg(err)}`));
    // Whichever limit ended that wait, the request was done.
    if (st.answered) outcome.timedOut = outcome.stalled = false;
    const session = { sessionId: st.sessionId ?? (st.started ? runOpts.resumeSession : undefined), usage: claudeRunUsage(st, runOpts.model) };
    const early = earlyResult(st, outcome, session);
    if (early) {
      reportSteps(claudeStepsReport(st), runOpts.onEvent, runLog);
      return early;
    }
    const mcpFailed = st.mcpStatus === "failed";
    const ok = !mcpFailed && !st.strayHelperRan && !st.resultIsError && (outcome.code === 0 || st.result !== undefined);
    if (!ok && !st.started && !mcpFailed && runOpts.workspace && sandboxUnavailableFailure(outcome.stderr, st.result)) {
      runLog("sandbox unavailable; trying again without shell tools");
      runOpts = { ...await refreshPromptWithoutShell(runOpts), workspace: undefined };
      cmd = buildClaudeCommand(runOpts, bin, tmpDir, claudeCanRunBare(env));
      const cachedFlags = unsupportedClaudeFlags.get(stamp);
      if (cachedFlags) for (const flag of cachedFlags) stripClaudeCompatFlag(cmd.args, flag);
      for (const [p, content] of Object.entries(cmd.files)) await writePrivateFile(p, content);
      continue;
    }
    if (!ok && !st.started && !mcpFailed && !st.resultIsError) {
      const flag = unsupportedClaudeCompatFlag(outcome.stderr);
      if (flag && stripClaudeCompatFlag(cmd.args, flag)) {
        runLog(`refused ${flag}; trying again without it`);
        let cached = unsupportedClaudeFlags.get(stamp);
        if (!cached) {
          cached = new Set();
          unsupportedClaudeFlags.set(stamp, cached);
        }
        cached.add(flag);
        continue;
      }
    }
    reportSteps(claudeStepsReport(st), runOpts.onEvent, runLog);
    const error = ok ? undefined : st.strayHelperRan ? STRAY_HELPER : mcpFailed ? MCP_FAILED : st.resultIsError ? st.result : exitError("claude", outcome);
    return {
      ok,
      summary: st.result || tailSummary(st.texts),
      error,
      exitCode: outcome.code,
      resumeFailed: !ok && !!runOpts.resumeSession && !st.started && !isAuthError(error) || undefined,
      ...session,
    };
  }
  return { ok: false, summary: "", error: "claude exited before starting", exitCode: null };
}
