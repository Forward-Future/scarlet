/**
 * Gemini via Antigravity CLI (`agy acp`), speaking Agent Client Protocol (JSON-RPC 2.0) over stdio.
 * Runs with `--sandbox` and an explicit `session/request_permission` handler: a request's agent may use agy's own
 * shell, file and web tools inside its task folder as well as Scarlet's, and a side check only Scarlet's. Supports model selection,
 * thinking level (`thought_level`), session resume (`session/resume`), and token usage reporting.
 *
 * This module drives the session; `geminiAcp.ts` parses what agy reports and decides its permissions, and
 * `geminiTranscript.ts` reads live token counts from agy's transcript.
 */
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { hasApiKey } from "../detect.js";
import { acquireGeminiAuthGate } from "../geminiAuthGate.js";
import { privateDirectory, writePrivateFile } from "../private-files.js";
import { briefInput, DEFAULT_STALL_MS, workspaceEnv, type RunAgentOptions, type RunAgentResult, type RunnerEvent } from "./types.js";
import { acpConfigHasValue, DEFAULT_GEMINI_EFFORT, findAcpEffortOption, findAcpModelOption, type AcpConfigOption } from "./acp.js";
import {
  acpMcpServer,
  buildGeminiCommand,
  geminiDir,
  extractToolName,
  flushStreams,
  isScarletMcpPermission,
  newGeminiState,
  parseGeminiAcpUpdate,
  permissionOutcome,
  syncUsage,
  systemPromptMeta,
  takesSystemPrompt,
  workspacePermission,
} from "./geminiAcp.js";
import {
  agyLogShowsNetworkError,
  captureLogSnapshot,
  defaultStartupRetryPolicy,
  GEMINI_NOT_SIGNED_IN_ERROR,
  GEMINI_OFFLINE_ERROR,
  GEMINI_SLOW_START_ERROR,
  isNetworkError,
  isSessionAuthError,
  probeConnectivity,
  START_LIMIT_MS,
  waitForConnectivity,
  type LogSnapshot,
  type StartupRetryPolicy,
} from "./geminiOffline.js";
import { clearGeminiConfig, guardGeminiConfig, holdGeminiTools, redirectGeminiHelpers, type GeminiHelpers } from "./geminiGuard.js";
import { TranscriptUsageTailer, userGeminiDir } from "./geminiTranscript.js";
import { reportSteps } from "./usageSteps.js";
import { asRecord, asString, earlyResult, errMsg, exitError, jsonLine, resolveCli, runnerLog, spawnLines, tailSummary } from "./spawn.js";

export { reportSteps };
import { clip } from "../logText.js";
import { addUsage, createUsageReporter, geminiUsage, usageWithModel } from "./usage.js";

/** How long agy has to exit on its own once Scarlet has closed its input. It can stay up, and the run would stall. */
const STOP_GRACE_MS = 2000;

/** How many times a run carries on after agy ended Gemini's turn on a tool Scarlet refused. */
const MAX_CARRY_ONS = 4;

function configOptionId(opt: AcpConfigOption): string | undefined {
  return opt.id ?? opt.configId;
}

function parseConfigOptions(result: Record<string, unknown>): AcpConfigOption[] {
  if (!Array.isArray(result.configOptions)) return [];
  return result.configOptions
    .map(asRecord)
    .filter((o): o is Record<string, unknown> => Boolean(o)) as AcpConfigOption[];
}

type PendingStep =
  | "initialize"
  | "authenticate"
  | "session_open"
  | "set_model"
  | "set_effort"
  | "prompt"
  | "done";

interface StartupFailure {
  /** `tools`: the session opened without Scarlet's tools. */
  step: "initialize" | "authenticate" | "session_open" | "set_model" | "tools";
  code: number | undefined;
  detail: string;
}

/**
 * agy gives a session's tools 5 seconds to start. Past that it opens the session without them and says nothing, and the
 * model has none for its whole turn, even when they come up a moment later (agy 1.5.31, 2026-12-15). On a busy Mac a
 * visual pass answered that Scarlet's tools weren't available and ended as if it had finished. So a session that opened
 * without them is closed before anything is asked of the model, and started again this many times in all.
 */
const TOOL_STARTS = 3;
const NO_TOOLS = "Scarlet's tools took too long to start, so Gemini had nothing to edit with. A very busy computer can cause this. Try again.";

const UNGUARDED = "Gemini didn't start: Scarlet couldn't clear its folder of settings Gemini would run.";

// Private picture trials use one supplied image and a fresh session, with no tool server or workspace.
type GeminiOptions = RunAgentOptions | (Omit<RunAgentOptions, "mcp" | "workspace" | "resumeSession"> & {
  mcp: null; workspace?: never; resumeSession?: never; promptJpeg: string;
});

interface AttemptOutcome {
  result: RunAgentResult;
  startupFailure?: StartupFailure;
  logsBefore: LogSnapshot;
}

async function runGeminiAttempt(
  opts: GeminiOptions,
  env: NodeJS.ProcessEnv,
  bin: string,
  ownDir: string | undefined,
  runLog: (line: string) => void,
  startLimitMs: number,
  lastStart: boolean,
): Promise<AttemptOutcome> {
  const gate = await acquireGeminiAuthGate(opts.signal);
  if (gate === "cancelled") {
    return {
      result: { ok: false, summary: "", aborted: true, error: "cancelled" },
      logsBefore: new Map(),
    };
  }
  let startupGateReleased = false;
  let releaseGateFn: (() => void) | undefined = gate;
  const releaseStartupGate = () => {
    if (startupGateReleased) return;
    startupGateReleased = true;
    releaseGateFn?.();
    releaseGateFn = undefined;
  };
  if (opts.signal?.aborted) {
    releaseStartupGate();
    return {
      result: { ok: false, summary: "", aborted: true, error: "cancelled" },
      logsBefore: new Map(),
    };
  }

  let copiedSignIn: string | undefined;
  let pendingPreserve: Promise<void> | undefined;
  const runPreserveSignIn = (): Promise<void> => {
    if (!ownDir) return Promise.resolve();
    const run = (pendingPreserve ?? Promise.resolve()).then(async () => {
      try {
        const saved = await preserveSignIn(env, ownDir, copiedSignIn);
        if (saved !== undefined) {
          copiedSignIn = saved;
          runLog("preserved fallback Google sign-in from the run's folder");
        }
      } catch (err: unknown) {
        runLog(`could not preserve fallback Google sign-in from the run's folder: ${clip(errMsg(err))}`);
      }
    });
    pendingPreserve = run;
    return run;
  };

  // Each start's own: the tools of one that was stopped can come up late, and take up the file as they go.
  const readyFile = ownDir && opts.mcp?.saysReady ? join(ownDir, `scarlet-tools-ready-${randomUUID()}`) : undefined;
  let logsBefore: LogSnapshot;
  const helpers: GeminiHelpers = !opts.workspace ? "none" : opts.mcp?.env.SCARLET_IMAGE_GENERATION ? "images" : "reader";
  try {
    // Before every start: what an earlier attempt left would run outside the sandbox as agy opens the session.
    try {
      clearGeminiConfig(opts.cwd, ownDir);
      if (ownDir) holdGeminiTools(ownDir, helpers, opts.refusedTool);
    } catch (err) {
      releaseStartupGate();
      const error = `${UNGUARDED} (${errMsg(err)})`;
      opts.onEvent({ type: "error", text: error });
      return { result: { ok: false, summary: "", error }, logsBefore: new Map() };
    }
    if (ownDir) {
      copiedSignIn = await copySignIn(env, ownDir).catch((err: unknown) => {
        runLog(`the saved Google sign-in couldn't be copied to the run's folder: ${clip(errMsg(err))}`);
        return undefined;
      });
    }
    logsBefore = await captureLogSnapshot(ownDir);
  } catch (err) {
    releaseStartupGate();
    throw err;
  }
  const cmd = buildGeminiCommand(bin, ownDir);

  const st = newGeminiState();
  let requestId = 1;
  let step: PendingStep = "initialize";
  let triedApiKeyAuth = false;
  let startupFailure: StartupFailure | undefined;
  let cancelSent = false;
  let configOptions: AcpConfigOption[] = [];
  // A cache miss goes in the host's log as its step is read, with the context Gemini then billed again uncached.
  const transcript = new TranscriptUsageTailer(miss =>
    runLog(`cache miss at step ${miss.step ?? "?"}: read ${miss.cached} of the ${miss.context} tokens the step before sent`));
  // Tools Scarlet refused during the turn under way. agy ends Gemini's turn on a refusal.
  let refused: string[] = [];
  // Turns carried on after a refusal since a tool last ran: a long run that keeps working isn't stopped by refusals spread
  // across it, only by one that keeps ending its turns on them.
  let carryOns = 0;
  // For the host's log: lines that weren't JSON, and the requests of agy's own Scarlet turned down, by method name.
  let notJson = 0;
  const refusedRequests = new Set<string>();
  // The session opened without Scarlet's tools, and the model hasn't used one since.
  let toolsMissing = false;
  const hasGeminiKey = hasApiKey("gemini", env);
  const resuming = Boolean(opts.resumeSession);
  const sendUsage = createUsageReporter(opts.onUsage, opts.model);
  const reportUsage = () => sendUsage(st.usage);

  const pollTranscriptUsage = () => {
    const live = transcript.poll(st.model ?? opts.model);
    if (live) {
      st.turnUsage = live;
      syncUsage(st);
    }
  };

  const emit = (evs: RunnerEvent[]) => {
    for (const ev of evs) opts.onEvent(ev);
  };

  let handle: ReturnType<typeof spawnLines>;

  const send = (message: Record<string, unknown>): boolean => {
    if (!handle?.child.stdin || handle.child.stdin.destroyed || !handle.child.stdin.writable) return false;
    handle.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
    return true;
  };

  const sendRequest = (method: string, params: Record<string, unknown>) => {
    send({ id: ++requestId, method, params });
  };

  const cancelTurn = (): boolean => {
    if (cancelSent || step === "done" || !st.sessionId) return false;
    cancelSent = send({ method: "session/cancel", params: { sessionId: st.sessionId } });
    return cancelSent;
  };

  let stopTimer: NodeJS.Timeout | undefined;
  const stopSession = () => {
    step = "done";
    handle.child.stdin?.end();
    // agy can stay up after its input closes, and a finished edit would then wait out the stall check.
    stopTimer ??= setTimeout(() => handle.kill(), STOP_GRACE_MS).unref();
  };

  const failSession = (message: string) => {
    st.failed = message;
    opts.onEvent({ type: "error", text: message });
    stopSession();
  };

  const mcpSpec = ownDir && opts.mcp
    ? { ...opts.mcp, env: { ...opts.mcp.env, SCARLET_GEMINI_DIR: ownDir, ...(readyFile && { SCARLET_READY_FILE: readyFile }) } }
    : opts.mcp;
  const workspaceReadDirs = opts.workspace
    ? [...opts.workspace.readDirs, ...(ownDir ? [join(ownDir, "antigravity-cli", "brain")] : [])]
    : undefined;

  const sendOpenSession = () => {
    step = "session_open";
    const mcpServers = mcpSpec ? [acpMcpServer(mcpSpec)] : [];
    const _meta = systemPromptMeta(opts.systemPrompt);
    if (opts.resumeSession) {
      sendRequest("session/resume", { sessionId: opts.resumeSession, cwd: opts.cwd, mcpServers, _meta });
    } else {
      sendRequest("session/new", { cwd: opts.cwd, mcpServers, _meta });
    }
  };

  let acceptsImage = false;
  /** agy loads configuration again at each turn and for each helper: clear it, and close the places it is read from. */
  const keepClear = (): boolean => {
    try {
      clearGeminiConfig(opts.cwd, ownDir);
    } catch (err) {
      failSession(`${UNGUARDED} (${errMsg(err)})`);
      return false;
    }
    if (ownDir && st.sessionId) {
      try { guardGeminiConfig(ownDir, st.sessionId); } catch (err) {
        runLog(`couldn't close its configuration folders to the model: ${clip(errMsg(err))}`);
      }
    }
    return true;
  };

  const sendTurn = (text: string, jpeg?: string) => {
    if (!keepClear()) return;
    step = "prompt";
    refused = [];
    st.turnError = undefined;
    sendRequest("session/prompt", {
      sessionId: st.sessionId!,
      prompt: [{ type: "text", text }, ...(jpeg && acceptsImage ? [{ type: "image", mimeType: "image/jpeg", data: jpeg }] : [])],
    });
  };
  const sendPrompt = () => sendTurn(opts.instruction, opts.promptJpeg);

  // agy ends Gemini's turn as soon as Scarlet refuses one of its tools, before the model hears why, and reports the
  // turn ended as if it were finished. Tell the model what was refused and let it carry on.
  const carryOnAfterRefusal = (): boolean => {
    if (!refused.length) return false;
    const names = [...new Set(refused)].join(", ");
    if (carryOns >= MAX_CARRY_ONS) {
      failSession(`Gemini stopped after Scarlet refused ${names}, a tool that doesn't run in Scarlet, ${carryOns + 1} times in a row.`);
      return true;
    }
    // The words are the engine's (`refusedTool`): a host writes nothing the model reads.
    const words = opts.refusedTool?.trim();
    if (!words) {
      failSession(`Gemini stopped after Scarlet refused ${names}, and this engine gave no words to carry on with. Update Scarlet's engine.`);
      return true;
    }
    carryOns += 1;
    runLog(`ended Gemini's turn on a refused tool (${clip(names, 80)}); carrying on (${carryOns} of ${MAX_CARRY_ONS})`);
    opts.onEvent({ type: "log", text: `Scarlet refused ${names}: only Scarlet's tools run here. Gemini carries on.`, data: { kind: "tool_refused", harnessTool: names } });
    sendTurn(words.replaceAll("{tool}", names));
    return true;
  };

  /** Take the session's options from a result that lists them again, keeping the last list when one doesn't. */
  const refreshConfigOptions = (result: Record<string, unknown>) => {
    const refreshed = parseConfigOptions(result);
    if (refreshed.length > 0) configOptions = refreshed;
  };

  const maybeSetEffortThenPrompt = () => {
    const thoughtOpt = findAcpEffortOption(configOptions);
    const configId = thoughtOpt ? configOptionId(thoughtOpt) : undefined;
    const targetEffort = opts.effort
      ?? (thoughtOpt && thoughtOpt.currentValue !== DEFAULT_GEMINI_EFFORT && acpConfigHasValue(thoughtOpt, DEFAULT_GEMINI_EFFORT)
        ? DEFAULT_GEMINI_EFFORT
        : undefined);
    if (configId && targetEffort) {
      step = "set_effort";
      sendRequest("session/set_config_option", { sessionId: st.sessionId!, configId, value: targetEffort });
      return;
    }
    sendPrompt();
  };

  /** agy asking the client something: permission for a tool, which a request's agent has inside its folder. Nothing else is answered. */
  const answerRequest = (msg: Record<string, unknown>) => {
    if (msg.method === "session/request_permission") {
      if (isScarletMcpPermission(msg.params)) toolsMissing = false;
      // A request's agent has agy's own tools inside its folder; a side check has Scarlet's only.
      // Every request is answered: agy waits on it, and a check that threw would hang the run until the stall limit.
      let allow = false;
      try {
        allow = !!mcpSpec && (workspaceReadDirs ? workspacePermission(msg.params, [opts.cwd], workspaceReadDirs, helpers) : isScarletMcpPermission(msg.params));
        if (allow && asRecord(asRecord(msg.params)?.toolCall)?.name === "invoke_subagent") allow = keepClear();
      } catch (err) {
        runLog(`permission check failed, so the tool was refused: ${clip(errMsg(err))}`);
        opts.onEvent({ type: "log", text: `Scarlet couldn't check a tool's permission, so it was refused: ${err instanceof Error ? err.message : String(err)}` });
      }
      if (!allow) refused.push(extractToolName(asRecord(asRecord(msg.params)?.toolCall) ?? {}));
      send({ id: msg.id, result: { outcome: permissionOutcome(msg.params, allow) } });
    } else {
      if (typeof msg.method === "string" && !refusedRequests.has(msg.method)) {
        refusedRequests.add(msg.method);
        runLog(`asked for ${clip(msg.method, 60)}, which Scarlet turns down`);
      }
      send({ id: msg.id, error: { code: -32601, message: "Unsupported by Scarlet" } });
    }
  };

  const onSessionUpdate = (params: Record<string, unknown> | undefined) => {
    const updateRec = asRecord(params?.update);
    const kind = asString(updateRec?.sessionUpdate);
    emit(parseGeminiAcpUpdate(params?.update, st));
    if (kind === "tool_call_update" && asString(updateRec?.status) === "completed") carryOns = 0;
    if (kind === "usage_update" || kind === "tool_call" || kind === "tool_call_update" || kind === "agent_message_chunk") {
      pollTranscriptUsage();
    }
    reportUsage();
    if (st.shouldStop) {
      st.shouldStop = false;
      if (!cancelTurn()) setTimeout(() => handle.kill(), 250).unref();
      else setTimeout(() => handle.kill(), 2000).unref();
    }
  };

  /** An error answering the step under way: sign in with the API key, defer startup errors, or fail. */
  const onStepError = (err: Record<string, unknown>) => {
    const detail = asString(err.message) ?? briefInput(err, 400) ?? "unknown error";
    const code = typeof err.code === "number" ? err.code : undefined;
    if (step === "session_open" && !triedApiKeyAuth && hasGeminiKey && isSessionAuthError(code, detail)) {
      triedApiKeyAuth = true;
      runLog(`needs a sign-in to open the session; trying the Gemini API key`);
      step = "authenticate";
      sendRequest("authenticate", { methodId: "gemini-api-key" });
      return;
    }
    // Nobody asked for an effort: the run goes on with agy's own rather than failing over Scarlet's default.
    if (step === "set_effort" && !opts.effort) {
      runLog(`could not apply the default effort; carrying on with agy's own (${clip(detail)})`);
      opts.onEvent({ type: "log", text: `Gemini could not apply default effort (${detail}); continuing with agy's default.` });
      sendPrompt();
      return;
    }
    // Defer startup errors until agy exits and flushes its log so we can distinguish an offline drop
    // (which agy reports as "Authentication required") from a genuine sign-in failure or missing session.
    if (step === "initialize" || step === "authenticate" || step === "session_open" || step === "set_model") {
      startupFailure = { step, code, detail };
      stopSession();
      return;
    }
    failSession(`Gemini ${step} failed: ${detail}`);
  };

  const onSessionOpened = (result: Record<string, unknown>) => {
    st.sessionId = asString(result.sessionId) ?? opts.resumeSession;
    if (!st.sessionId) {
      failSession("Gemini session returned no sessionId");
      return;
    }
    // Rescue any fallback token `agy` wrote into `--gemini-dir` before releasing the startup gate so the
    // next waiting Gemini run copies it immediately.
    void runPreserveSignIn().finally(releaseStartupGate);
    toolsMissing = readyFile !== undefined && !existsSync(readyFile);
    if (toolsMissing && !lastStart) {
      startupFailure = { step: "tools", code: undefined, detail: NO_TOOLS };
      stopSession();
      return;
    }
    transcript.open(env, ownDir, st.sessionId, resuming);
    configOptions = parseConfigOptions(result);
    const legacyModels = asRecord(result.models);
    const modelOpt = findAcpModelOption(configOptions);
    st.model = opts.model ?? asString(modelOpt?.currentValue) ?? asString(legacyModels?.currentModelId);
    opts.onEvent({
      type: "log",
      text: `Gemini session started${st.model ? ` (${st.model})` : ""}`,
      data: { kind: "init", ...(st.model ? { model: st.model } : {}), sessionId: st.sessionId },
    });
    if (opts.model) {
      const modelConfigId = modelOpt ? configOptionId(modelOpt) : undefined;
      if (modelConfigId) {
        step = "set_model";
        sendRequest("session/set_config_option", { sessionId: st.sessionId, configId: modelConfigId, value: opts.model });
        return;
      }
      if (legacyModels) {
        step = "set_model";
        sendRequest("session/set_model", { sessionId: st.sessionId, modelId: opts.model });
        return;
      }
    }
    maybeSetEffortThenPrompt();
  };

  const onTurnEnded = (result: Record<string, unknown>) => {
    const flushEvs: RunnerEvent[] = [];
    flushStreams(st, flushEvs);
    emit(flushEvs);
    pollTranscriptUsage();
    const finishedTurn = geminiUsage(result.usage, st.model ?? opts.model) ?? st.turnUsage;
    if (finishedTurn) {
      st.completedUsage = addUsage(st.completedUsage, finishedTurn);
    }
    st.turnUsage = undefined;
    transcript.resetTurn();
    syncUsage(st);
    reportUsage();
    const stopReason = asString(result.stopReason) ?? "end_turn";
    // A turn Scarlet cancelled itself (a question to stop on, a stall, a time limit, Stop this edit) ended as
    // asked: the host says why the run stopped, so it isn't reported as an error of Gemini's first.
    if (stopReason === "cancelled" && (st.question || cancelSent)) {
      stopSession();
      return;
    }
    if (stopReason === "end_turn" && carryOnAfterRefusal()) return;
    if (st.turnError) {
      failSession(st.turnError);
      return;
    }
    if (toolsMissing) {
      failSession(NO_TOOLS);
      return;
    }
    if (stopReason === "end_turn" || stopReason === "max_tokens" || stopReason === "stop_sequence") {
      st.completed = true;
      opts.onEvent({
        type: "result",
        text: st.lastMessage ?? "done",
        ...(result.usage ? { data: { usage: result.usage } } : {}),
      });
      stopSession();
      return;
    }
    failSession(`Gemini ended with stopReason ${stopReason}`);
  };

  /** The answer to the request for the step under way. */
  const onResponse = (msg: Record<string, unknown>) => {
    const err = asRecord(msg.error);
    if (err) {
      onStepError(err);
      return;
    }

    const result = asRecord(msg.result) ?? {};
    switch (step) {
      case "initialize": {
        acceptsImage = asRecord(asRecord(result.agentCapabilities)?.promptCapabilities)?.image === true;
        if (!opts.mcp && !acceptsImage) {
          failSession("This session cannot receive the sample frames.");
          return;
        }
        if (!takesSystemPrompt(result)) {
          const version = asString(asRecord(result.agentInfo)?.version);
          failSession(`This agy${version ? ` ${version}` : ""} doesn't take Scarlet's instructions (its initialize result lists no systemPrompt.append), so Gemini would edit without them. Update agy.`);
          return;
        }
        if (ownDir) {
          try { redirectGeminiHelpers(ownDir, helpers, asString(asRecord(result.agentInfo)?.version)); } catch (err) {
            runLog(`couldn't point helpers at the run's own: ${clip(errMsg(err))}`);
          }
        }
        sendOpenSession();
        break;
      }
      case "authenticate": {
        sendOpenSession();
        break;
      }
      case "session_open": {
        onSessionOpened(result);
        break;
      }
      case "set_model": {
        st.model = opts.model ?? st.model;
        refreshConfigOptions(result);
        maybeSetEffortThenPrompt();
        break;
      }
      case "set_effort": {
        refreshConfigOptions(result);
        sendPrompt();
        break;
      }
      case "prompt": {
        onTurnEnded(result);
        break;
      }
    }
  };

  let usagePoll: NodeJS.Timeout | undefined;
  let startTimer: NodeJS.Timeout | undefined;
  let tookTooLong = false;
  let outcome;
  try {
    handle = spawnLines(cmd.file, cmd.args, {
      cwd: opts.cwd,
      env,
      interactive: true,
      signal: opts.signal,
      interrupt: cancelTurn,
      timeoutMs: opts.timeoutMs,
      stallMs: opts.stallMs ?? DEFAULT_STALL_MS,
      log: opts.log,
      task: opts.task,
      onLine: (line) => {
        const msg = jsonLine(line);
        if (!msg) {
          notJson++;
          opts.onEvent({ type: "log", text: line });
          return;
        }

        // Incoming agent -> client request or notification
        if (typeof msg.method === "string") {
          if (msg.id !== undefined) answerRequest(msg);
          else if (msg.method === "session/update") onSessionUpdate(asRecord(msg.params));
          return;
        }

        // Response to our pending request
        if (msg.id !== requestId || step === "done") return;
        onResponse(msg);
      },
    });

    // Start the ACP handshake.
    send({
      id: requestId,
      method: "initialize",
      params: { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "scarlet", version: "0.1.4" } },
    });

    // Until its session opens a run holds the gate, and agy can hang before that: it is stopped then, so the gate comes
    // free with its process gone.
    startTimer = setTimeout(() => {
      if (startupGateReleased) return;
      tookTooLong = true;
      handle.kill();
    }, startLimitMs).unref();

    // Periodically poll transcript.jsonl while a prompt turn is active so token counts
    // still update if agy flushes PLANNER_RESPONSE right after tool_call before a slow tool runs.
    usagePoll = setInterval(() => {
      if (step === "prompt") {
        pollTranscriptUsage();
        reportUsage();
      }
    }, 2_000);
    usagePoll.unref();

    outcome = await handle.done;
  } finally {
    clearInterval(usagePoll);
    clearTimeout(startTimer);
    clearTimeout(stopTimer);
    // Catch any fallback token written mid-run (e.g. a 1-hour OAuth refresh) or during a failed startup
    // before releasing the startup gate or returning to clean up `ownDir`.
    await runPreserveSignIn();
    releaseStartupGate();
  }
  if (notJson) runLog(`wrote ${notJson} output line${notJson === 1 ? "" : "s"} that weren't JSON`);

  const remaining: RunnerEvent[] = [];
  flushStreams(st, remaining);
  emit(remaining);
  pollTranscriptUsage();
  reportUsage();
  reportSteps(transcript.report(), opts.onEvent, runLog);

  if (tookTooLong && !outcome.aborted) {
    opts.onEvent({ type: "error", text: GEMINI_SLOW_START_ERROR });
    return { result: { ok: false, summary: "", error: GEMINI_SLOW_START_ERROR, exitCode: outcome.code }, logsBefore };
  }
  const usage = usageWithModel(st.usage, opts.model);
  const early = earlyResult(st, outcome, { sessionId: st.sessionId, usage });
  if (early) return { result: early, logsBefore };
  if (startupFailure) {
    return {
      result: { ok: false, summary: "", exitCode: outcome.code, sessionId: st.sessionId, usage },
      startupFailure,
      logsBefore,
    };
  }
  const ok = !st.failed && st.completed;
  return {
    result: {
      ok,
      summary: st.lastMessage ?? tailSummary(st.texts),
      error: ok ? undefined : st.failed ?? exitError("agy", outcome),
      exitCode: outcome.code,
      sessionId: st.sessionId,
      usage,
    },
    logsBefore,
  };
}

/**
 * `agy` keeps the Google sign-in in the system keychain, or, once it has run over SSH or hit a keychain write
 * failure, in a file in the user's Gemini folder, where a run with a folder of its own doesn't look. Each run gets a
 * copy of that file. It must not be a link: `agy` blanks the file it read when it moves the sign-in back to the
 * keychain, which would sign the user out. Returns the exact contents copied, if any.
 */
async function copySignIn(env: Record<string, string | undefined>, ownDir: string): Promise<string | undefined> {
  const userDir = userGeminiDir(env);
  if (!userDir) return undefined;
  const file = join("antigravity-cli", "antigravity-oauth-token");
  const signIn = await readFile(join(userDir, file), "utf8").catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return undefined;
    throw err;
  });
  // Kept in the keychain, or signed out: an earlier attempt's copy must not outlive it.
  if (signIn === undefined) {
    await rm(join(ownDir, file), { force: true });
    return undefined;
  }
  await writePrivateFile(join(ownDir, file), signIn);
  return signIn;
}

function hasNonEmptyTokenField(obj: Record<string, unknown>): boolean {
  return ["access_token", "refresh_token"].some((key) => typeof obj[key] === "string" && obj[key].trim().length > 0);
}

/**
 * True when `raw` is a JSON object holding a non-empty OAuth access or refresh token (either at the top level or
 * nested under `token`). Blanks or purged JSON (`""`, `{}`, `{"token":null}`) return false so migrating a token back
 * to the keychain never wipes the user's file.
 */
export function containsOAuthToken(raw: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return false;
  }
  const obj = asRecord(parsed);
  if (!obj) return false;
  if (hasNonEmptyTokenField(obj)) return true;
  const nested = asRecord(obj.token);
  return nested ? hasNonEmptyTokenField(nested) : false;
}

async function writeTokenFileAtomic(path: string, content: string): Promise<void> {
  const dir = dirname(path);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const temp = join(dir, `.oauth-token-${randomUUID()}`);
  try {
    await writeFile(temp, content, { flag: "wx", mode: 0o600 });
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}

/**
 * If `agy` fell back to writing a refreshed/migrated OAuth token into the run's ephemeral `--gemini-dir` (which also
 * deletes the keychain entry), copy that token atomically to `~/.gemini/antigravity-cli/antigravity-oauth-token`
 * before the task folder is deleted. Returns the saved content when rescued, or `undefined` otherwise.
 */
export async function preserveSignIn(
  env: Record<string, string | undefined>,
  ownDir: string,
  before: string | undefined,
): Promise<string | undefined> {
  const userDir = userGeminiDir(env);
  if (!userDir) return undefined;
  const rel = join("antigravity-cli", "antigravity-oauth-token");
  const own = join(ownDir, rel);
  const ownStat = await lstat(own).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return undefined;
    throw err;
  });
  if (!ownStat || !ownStat.isFile()) return undefined;
  const ownContent = await readFile(own, "utf8").catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return undefined;
    throw err;
  });
  if (ownContent === undefined || ownContent === before || !containsOAuthToken(ownContent)) return undefined;
  const users = join(userDir, rel);
  if (own === users) return undefined;
  const usersStat = await stat(users).catch(() => undefined);
  if (usersStat?.isFile()) {
    const usersContent = await readFile(users, "utf8").catch(() => undefined);
    if (usersContent === ownContent) return undefined;
    if (usersContent !== undefined && containsOAuthToken(usersContent) && usersStat.mtimeMs > ownStat.mtimeMs) {
      return undefined;
    }
  }
  await writeTokenFileAtomic(users, ownContent);
  return ownContent;
}

export async function runGemini(opts: GeminiOptions): Promise<RunAgentResult> {
  return runGeminiWithRetry(opts, defaultStartupRetryPolicy());
}

export async function runGeminiWithRetry(opts: GeminiOptions, policy: StartupRetryPolicy): Promise<RunAgentResult> {
  // Scarlet's own variables stay out of agy, so its terminal never holds the token.
  const env = workspaceEnv(opts.env ?? process.env, opts.workspace);
  // agy lets its sandboxed shell write to the temporary folder and nowhere else, whichever folder the session is on or
  // adds: a model that cropped a picture for a card was refused in every edit (agy 1.5.31, macOS, 2026-12-15). So the
  // temporary folder is the one the task's files go in.
  if (opts.workspace && process.platform !== "win32") env.TMPDIR = join(opts.cwd, "artifacts");
  const bin = await resolveCli("agy", opts.bin, opts.env ?? process.env);
  const ownDir = geminiDir(opts.cwd);
  const runLog = runnerLog(opts, "agy");
  const madeOwnDir = await privateDirectory(ownDir).then(() => true, (err: unknown) => {
    runLog(`runs with the user's own settings: its own folder couldn't be made (${clip(errMsg(err))})`);
    opts.onEvent({ type: "log", text: `Gemini runs with the user's own settings: its own folder couldn't be made (${err instanceof Error ? err.message : String(err)}).` });
    return false;
  });
  if (!madeOwnDir && !opts.mcp) return { ok: false, summary: "", error: "Could not isolate the picture trial." };
  const activeGeminiDir = madeOwnDir ? ownDir : undefined;

  const budgetMs = opts.timeoutMs !== undefined ? Math.min(policy.budgetMs, opts.timeoutMs) : policy.budgetMs;
  const startLimitMs = policy.startLimitMs ?? START_LIMIT_MS;
  let deadlineMs: number | undefined;
  let notifiedWaiting = false;

  for (let attempt = 0; attempt <= policy.maxRetries; attempt++) {
    let attemptOut = await runGeminiAttempt(opts, env, bin, activeGeminiDir, runLog, startLimitMs, false);
    // The last start asks the model anyway: an agy that starts the tools later than this one still gets to work.
    for (let start = 2; attemptOut.startupFailure?.step === "tools"; start++) {
      runLog(`opened its session without Scarlet's tools; starting it again (${start} of ${TOOL_STARTS})`);
      opts.onEvent({ type: "log", text: "Scarlet's tools weren't up when Gemini started, so it starts again." });
      attemptOut = await runGeminiAttempt(opts, env, bin, activeGeminiDir, runLog, startLimitMs, start >= TOOL_STARTS);
    }
    const failure = attemptOut.startupFailure;
    if (!failure) return attemptOut.result;

    const isAuthErr = (failure.step === "session_open" || failure.step === "authenticate")
      && isSessionAuthError(failure.code, failure.detail);

    let isOffline = false;
    let alreadyProbedOffline = false;
    if (isNetworkError(failure.detail)) {
      isOffline = true;
    } else if (isAuthErr) {
      if (await agyLogShowsNetworkError(activeGeminiDir, attemptOut.logsBefore)) {
        isOffline = true;
      } else {
        const probed = await probeConnectivity(policy, opts.signal);
        if (probed === "cancelled") {
          return { ...attemptOut.result, ok: false, aborted: true, error: "cancelled" };
        }
        if (probed === "offline") {
          isOffline = true;
          alreadyProbedOffline = true;
        }
      }
    }

    if (isOffline) {
      deadlineMs ??= Date.now() + budgetMs;
      if (attempt < policy.maxRetries && Date.now() < deadlineMs && !opts.signal?.aborted) {
        if (!notifiedWaiting) {
          notifiedWaiting = true;
          opts.onEvent({
            type: "log",
            text: "Waiting for internet connection to reach Gemini…",
            data: { kind: "connection" },
          });
        }
        runLog(`startup failed while offline (attempt ${attempt + 1}); waiting for internet connection`);
        const waited = await waitForConnectivity(policy, deadlineMs, opts.signal, alreadyProbedOffline);
        if (waited === "online") {
          runLog(`internet connection restored; retrying Gemini (attempt ${attempt + 2})`);
          continue;
        }
        if (waited === "cancelled") {
          return { ...attemptOut.result, ok: false, aborted: true, error: "cancelled" };
        }
      }
      opts.onEvent({ type: "error", text: GEMINI_OFFLINE_ERROR });
      return { ...attemptOut.result, ok: false, error: GEMINI_OFFLINE_ERROR };
    }

    if (failure.step === "session_open" && opts.resumeSession && !isAuthErr) {
      return {
        ...attemptOut.result,
        ok: false,
        summary: "",
        error: `Gemini could not resume session: ${failure.detail}`,
        resumeFailed: true,
      };
    }

    const msg = isAuthErr
      ? GEMINI_NOT_SIGNED_IN_ERROR
      : failure.step === "session_open"
        ? `Gemini couldn’t start a session: ${failure.detail}`
        : `Gemini ${failure.step} failed: ${failure.detail}`;
    opts.onEvent({ type: "error", text: msg });
    return { ...attemptOut.result, ok: false, error: msg };
  }

  return { ok: false, summary: "", error: GEMINI_OFFLINE_ERROR };
}
