import { join } from "node:path";
import type { AgentUsage } from "@scarlet/shared";
import { privateDirectory } from "../private-files.js";
import { acpConfigHasValue, findAcpModelOption, type AcpConfigOption } from "./acp.js";
import { acpMcpServer, flushStreams, newGeminiState, parseGeminiAcpUpdate, permissionOutcome } from "./geminiAcp.js";
import { openCodeEnv, removeCopiedAuth } from "./openCodeEnv.js";
import { inDatabase } from "./openCodeSignIns.js";
import { asRecord, asString, earlyResult, errMsg, jsonLine, resolveCli, runnerLog, spawnLines, tailSummary } from "./spawn.js";
import { DEFAULT_STALL_MS, type RunAgentOptions, type RunAgentResult, type RunnerEvent } from "./types.js";
import { geminiUsage } from "./usage.js";

// Runs sharing one isolated home in this process: only the last to exit removes the copied sign-in, so a
// superseded attempt cannot delete the copy a newer attempt just recreated. Under the desktop host the
// runner stays out entirely (one attempt per process, so this count could not see a newer attempt in
// another process): the desktop host is the sole remover there, guarded by its newer-attempt check.
const activeHomes = new Map<string, number>();

/** OpenCode sends a pending name first, then the arguments. Keep those together for question and tool reporting. */
function openCodeUpdate(update: Record<string, unknown>, pending: Map<string, string>) {
  const id = asString(update.toolCallId);
  if (!id) return update;
  const title = asString(update.title);
  if (update.sessionUpdate === "tool_call" && title && update.status === "pending" && !Object.keys(asRecord(update.rawInput) ?? {}).length) {
    pending.set(id, title);
    return;
  }
  const name = pending.get(id) ?? title;
  if (!name) return update;
  const first = pending.delete(id);
  // The common ACP parser uses a dot between server and tool. OpenCode gives us scarlet_<tool>.
  return { ...update, ...(first && { sessionUpdate: "tool_call" }), name: name.replace(/^scarlet_/, "scarlet.") };
}

/**
 * What a session used from `since` on, by the messages OpenCode 1 saved, one for each step: it answers a turn with the
 * tokens of the last step alone. Undefined for version 2, which keeps its steps elsewhere and answers with their sum.
 */
async function savedUsage(database: string, sessionId: string, since: number, model?: string): Promise<AgentUsage | undefined> {
  const used = await inDatabase(database, db => db.prepare(`SELECT sum(data ->> '$.tokens.input') AS inputTokens,
      sum(data ->> '$.tokens.output') AS outputTokens, sum(data ->> '$.tokens.reasoning') AS thoughtTokens,
      sum(data ->> '$.tokens.cache.read') AS cachedReadTokens, sum(data ->> '$.tokens.cache.write') AS cachedWriteTokens
    FROM message WHERE session_id = ? AND data ->> '$.role' = 'assistant' AND data ->> '$.time.created' >= ?`).get(sessionId, since), true)
    .catch(() => undefined);
  const totalTokens = Object.values(used ?? {}).reduce((sum: number, count) => sum + Number(count), 0);
  return totalTokens ? geminiUsage({ ...used, totalTokens }, model) : undefined;
}

/** Both hosts use this same ACP client. The desktop starts it through the bundled engine, with the request on stdin. */
export async function runOpenCode(opts: RunAgentOptions): Promise<RunAgentResult> {
  // Retry a silent startup once, before the client could have sent any work. Leave
  // custom limits alone. The second launch gets the normal stall budget.
  const canRestart = (opts.stallMs ?? DEFAULT_STALL_MS) === DEFAULT_STALL_MS && opts.timeoutMs === undefined;
  return openCodeAttempt(opts, canRestart);
}

async function openCodeAttempt(opts: RunAgentOptions, canRestart: boolean): Promise<RunAgentResult> {
  let home = "";
  try {
    if (opts.signal?.aborted) return { ok: false, summary: "", error: "cancelled", aborted: true };
    const base = opts.env ?? process.env;
    const file = await resolveCli("opencode", opts.bin, base);
    home = `${opts.cwd}.opencode`;
    if (!opts.hostOwnsAuthCleanup) activeHomes.set(home, (activeHomes.get(home) ?? 0) + 1);
    const { env, shareRenewed } = await openCodeEnv(base, home, file, !!opts.resumeSession);
    // An earlier attempt may have written its own project instructions in the media workspace. Keep ACP out of it.
    const cwd = join(home, "session");
    await privateDirectory(cwd);
    const st = newGeminiState();
    const pending = new Map<string, string>();
    let step: "initialize" | "open" | "model" | "prompt" | "done" = "initialize";
    let asked = 0;
    let seq = 0;
    let error: string | undefined;
    let resumeFailed = false;
    let closeTimer: NodeJS.Timeout | undefined;
    let shareTimer: NodeJS.Timeout | undefined;
    const send = (message: object) => proc.child.stdin?.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
    const request = (method: string, params: object) => send({ id: ++seq, method, params });
    const cancel = () => {
      if (step !== "prompt") return false;
      send({ method: "session/cancel", params: { sessionId: st.sessionId } });
      return true;
    };
    function finish(reason?: string) {
      if (step === "done") return;
      step = "done";
      error = reason;
      clearTimeout(closeTimer);
      proc.child.stdin?.end();
      closeTimer = setTimeout(() => proc.kill(), 1500).unref();
    }
    let sent = false;
    function prompt() {
      sent = true;
      step = "prompt";
      asked = Date.now();
      // Not only at the end: until then the user and other requests have only a used-up sign-in, and a stop in the desktop
      // app ends this process as well on Windows, at once.
      shareTimer = setInterval(() => void shareRenewed().catch(() => {}), 1000).unref();
      opts.onEvent({ type: "log", text: "OpenCode started", data: { kind: "init", sessionId: st.sessionId, model: st.model } });
      request("session/prompt", { sessionId: st.sessionId, prompt: [
        { type: "text", text: opts.systemPrompt, annotations: { audience: ["assistant"] } },
        { type: "text", text: opts.instruction },
      ] });
    }
    const proc = spawnLines(file, ["acp"], {
      cwd, env, interactive: true, signal: opts.signal, timeoutMs: opts.timeoutMs,
      get stallMs() { return canRestart && !sent ? 60_000 : opts.stallMs ?? DEFAULT_STALL_MS; },
      // After 2s for ACP cancellation leave time to reap the group before the native host kills its bridge at 5s.
      interrupt: cancel, killAfterMs: 1000, drainAfterMs: 500, task: opts.task, log: opts.log,
      onLine(line) {
        const msg = jsonLine(line);
        if (!msg || step === "done") return;
        const params = asRecord(msg.params);
        if (msg.method) {
          // The configured allowlist handles Scarlet tools. Never grant additional privileges requested at runtime.
          if (msg.method === "session/request_permission") {
            send({ id: msg.id, result: { outcome: permissionOutcome(params, false) } });
          } else if (msg.id !== undefined) {
            send({ id: msg.id, error: { code: -32601, message: "Unsupported ACP client method" } });
          } else if (msg.method === "session/update" && step === "prompt" && !st.shouldStop && params?.sessionId === st.sessionId) {
            const raw = asRecord(params?.update);
            if (!raw || asRecord(raw._meta)?.["opencode/child-session"]) return;
            const update = openCodeUpdate(raw, pending);
            if (update) for (const ev of parseGeminiAcpUpdate(update, st)) opts.onEvent(ev);
            // The answer to the cancelled turn has the tokens it used.
            if (st.shouldStop) { cancel(); closeTimer = setTimeout(finish, 1500).unref(); }
          }
          return;
        }
        if (msg.id !== seq) return;
        const result = asRecord(msg.result);
        const failure = asRecord(msg.error);
        if (!result || failure) {
          if (failure?.code === -32000) return finish("Not signed in to OpenCode. Run opencode auth login, then refresh models.");
          if (step === "open" && opts.resumeSession) resumeFailed = true;
          // Provider errors can include headers or request bodies. Never pass raw responses to the task log.
          return finish(step === "model" ? "OpenCode couldn’t select that model. Refresh models and choose another." :
            step === "prompt" ? "OpenCode couldn’t finish the request. Check the provider in OpenCode and try again." :
            "OpenCode couldn’t open the session. Update OpenCode and try again.");
        }
        if (step === "initialize") {
          if (result.protocolVersion !== 1) return finish("Update OpenCode to use ACP version 1.");
          step = "open";
          request(opts.resumeSession ? "session/resume" : "session/new", {
            cwd, mcpServers: [acpMcpServer(opts.mcp)], ...(opts.resumeSession && { sessionId: opts.resumeSession }),
          });
        } else if (step === "open") {
          st.sessionId = asString(result.sessionId) ?? opts.resumeSession;
          if (!st.sessionId) return finish("OpenCode returned no session.");
          const config = findAcpModelOption(Array.isArray(result.configOptions) ? result.configOptions as AcpConfigOption[] : []);
          st.model = opts.model || config?.currentValue;
          if (opts.model && opts.model !== config?.currentValue) {
            if (!acpConfigHasValue(config, opts.model)) return finish("That model is unavailable in OpenCode. Refresh models and choose another.");
            step = "model";
            request("session/set_config_option", { sessionId: st.sessionId, configId: config?.id ?? config?.configId ?? "model", value: opts.model });
          } else prompt();
        } else if (step === "model") {
          const config = findAcpModelOption(Array.isArray(result.configOptions) ? result.configOptions as AcpConfigOption[] : []);
          if (config?.currentValue !== opts.model) return finish("OpenCode didn’t select the requested model.");
          prompt();
        } else if (step === "prompt") {
          st.usage = geminiUsage(result.usage, st.model);
          st.completed = result.stopReason === "end_turn";
          finish(st.completed ? undefined : "OpenCode stopped before finishing the request.");
        }
      },
    });
    request("initialize", { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "scarlet", version: "0.1.4" } });
    const outcome = await proc.done;
    clearTimeout(closeTimer);
    clearInterval(shareTimer);
    await shareRenewed().catch(err => runnerLog(opts, "opencode")(`couldn't pass on a renewed sign-in: ${errMsg(err)}`));
    if (canRestart && !sent && !error && outcome.stalled && !outcome.aborted && !opts.signal?.aborted) {
      opts.log?.("OpenCode stopped responding before the request was sent. Starting it once more.");
      return await openCodeAttempt(opts, false);
    }
    if (st.usage) {
      st.usage = await savedUsage(join(home, "data", "opencode", "opencode.db"), st.sessionId!, asked, st.model) ?? st.usage;
      opts.onUsage?.(st.usage);
    }
    const events: RunnerEvent[] = [];
    flushStreams(st, events);
    for (const event of events) opts.onEvent(event);
    const rest = { sessionId: st.sessionId, usage: st.usage };
    return earlyResult(st, outcome, rest) ?? {
      ok: st.completed, summary: st.lastMessage ?? tailSummary(st.texts), ...rest, exitCode: outcome.code,
      resumeFailed, ...(!st.completed && { error: error ?? "OpenCode closed before finishing the request." }),
    };
  } catch (e) {
    return { ok: false, summary: "", error: errMsg(e) };
  } finally {
    if (home && !opts.hostOwnsAuthCleanup) {
      const remaining = (activeHomes.get(home) ?? 1) - 1;
      if (remaining > 0) activeHomes.set(home, remaining);
      else { removeCopiedAuth(home, opts.log); activeHomes.delete(home); }
    }
  }
}
