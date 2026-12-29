import { lstat, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod/v3";
import { AgentOptionId, type AgentAvailability, type ModelOptions } from "@scarlet/shared";
import { hasApiKey } from "./detect.js";
import { geminiAuthTurn } from "./geminiAuthGate.js";
import { inputModalities } from "./inputModalities.js";
import { DEFAULT_GEMINI_EFFORT, findAcpEffortOption, findAcpModelOption, isAcpAuthError } from "./runners/acp.js";
import { agyLogShowsNetworkError, captureLogSnapshot, isNetworkError } from "./runners/geminiOffline.js";
import { stderrTail } from "./logText.js";
import { openCodeEnv } from "./runners/openCodeEnv.js";
import { claudeConfigDir } from "./taskDirs.js";
import { errMsg, spawnLines } from "./runners/spawn.js";

export type CliAgent = "claude" | "codex" | "gemini" | "opencode";
/** A model id that is safe to pass to a CLI as a launcher argument. */
export const MODEL_ID = /^[a-z0-9][a-z0-9._:/@+\[\]-]*$/i;
type Catalog = Pick<AgentAvailability, "models" | "model" | "modelLabels" | "modelOptions" | "plan">;

const inputs = z.unknown().transform(inputModalities);
const accessFields = { earlyAccess: z.unknown(), early_access: z.unknown() };
function earlyAccess(entry: { earlyAccess?: unknown; early_access?: unknown }) {
  return entry.earlyAccess === true || entry.early_access === true;
}

// Claude Code records confidential IDs separately from its picker response. This index can outlive
// a login, so use it only to mark entries in the current response. Never add models from it.
async function maskedClaudeIds(env: NodeJS.ProcessEnv): Promise<Set<string>> {
  const dir = claudeConfigDir(env, env.HOME || env.USERPROFILE || homedir());
  if (!dir) return new Set();
  try {
    const raw = await readFile(join(dir, "cache", "model-catalog", "masked-ids.json"), "utf8");
    return new Set(z.object({ ids: z.array(z.string()) }).parse(JSON.parse(raw)).ids);
  } catch {
    return new Set(); // Optional on older versions and before the first catalog fetch.
  }
}

const claudeEnvelope = z.object({
  type: z.literal("control_response"),
  response: z.object({
    request_id: z.literal("catalog"),
    subtype: z.string().optional(),
    response: z.unknown(),
  }),
});
const claudeCatalog = z.object({ models: z.array(z.object({
  ...accessFields, resolvedModel: z.unknown(), value: z.string(), displayName: z.string(), inputModalities: inputs,
  supportsEffort: z.boolean().optional(), supportedEffortLevels: z.array(z.string()).optional(),
  supportsFastMode: z.boolean().optional(),
})) });
const claudeReply = z.object({
  type: z.literal("control_response"),
  response: z.object({ request_id: z.string(), subtype: z.string().optional(), response: z.unknown() }),
});
const claudeSettings = z.object({ applied: z.object({ effort: z.string().nullish() }) });
const codexPage = z.object({
  data: z.array(z.object({
    ...accessFields, model: z.string(), displayName: z.string(), isDefault: z.boolean().optional(), inputModalities: inputs, supportsImageGeneration: z.unknown(),
    supportedReasoningEfforts: z.array(z.object({ reasoningEffort: z.string(), description: z.string().optional() })).optional(),
    defaultReasoningEffort: z.string().nullish(),
    serviceTiers: z.array(z.object({ id: z.string(), name: z.string(), description: z.string().optional() })).optional(),
    additionalSpeedTiers: z.array(z.string()).optional(), defaultServiceTier: z.string().nullish(),
  })),
  nextCursor: z.string().nullish(),
});
const acpOptionValue = z.object({
  ...accessFields,
  value: z.string(),
  inputModalities: inputs,
  name: z.string().optional(),
  description: z.string().optional(),
});
const acpOptionGroup = z.object({
  options: z.array(acpOptionValue),
});
const acpConfigOption = z.object({
  id: z.string().optional(),
  configId: z.string().optional(),
  category: z.string().optional(),
  currentValue: z.string().optional(),
  options: z.array(z.union([acpOptionValue, acpOptionGroup])).optional(),
});
const acpSession = z.object({
  configOptions: z.array(acpConfigOption).optional(),
  models: z.object({
    currentModelId: z.string().optional(),
    availableModels: z.array(z.object({ ...accessFields, modelId: z.string(), name: z.string(), inputModalities: inputs })),
  }).optional(),
  _meta: z.object({
    antigravity: z.object({
      tier: z.union([z.string(), z.object({ name: z.string().optional() })]).optional(),
    }).optional(),
  }).optional(),
});
const rpcResponse = z.object({
  id: z.number(),
  result: z.unknown().optional(),
  error: z.object({ code: z.number().optional(), message: z.string().optional() }).or(z.unknown()).optional(),
});

function flattenAcpOptions(options: Array<z.infer<typeof acpOptionValue> | z.infer<typeof acpOptionGroup>> | undefined) {
  const flat: Array<z.infer<typeof acpOptionValue>> = [];
  for (const entry of options ?? []) {
    if ("options" in entry) flat.push(...entry.options);
    else flat.push(entry);
  }
  return flat;
}

type ProbeFailure = "initialize_failed" | "request_failed" | "auth_required" | "invalid_response" | "repeated_cursor" | "timed_out" | "process_failed" | "incomplete_response";

export class ModelCatalogError extends Error {
  /** How the CLI exited and what it last said on stderr, when it failed: for the host's log. */
  constructor(readonly reason: ProbeFailure, readonly detail?: string) {
    super(reason);
  }
}

const FOLDER = "scarlet-models-";

/** Scarlet can be stopped while a list loads. The folder that leaves behind has the user's OpenCode sign-ins in it. */
async function removeLeftFolders(): Promise<void> {
  const names = await readdir(tmpdir()).catch(() => []);
  for (const name of names.filter(name => name.startsWith(FOLDER))) {
    const folder = join(tmpdir(), name);
    // A list takes seconds, so one this old isn't in use.
    const left = await lstat(folder).then(({ mtimeMs }) => Date.now() - mtimeMs > 10 * 60_000, () => false);
    if (left) await rm(folder, { recursive: true, force: true }).catch(() => {});
  }
}

/** Claude Code answering questions about itself over stdin, with none of the editor's hooks, plugins or MCP servers. */
const CLAUDE_PROBE_ARGS = ["--print", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--safe-mode", "--strict-mcp-config", "--no-session-persistence"];

/**
 * The effort Claude Code runs each model at when Scarlet passes none, by the ID given here ("" is its own default model).
 * Its picker catalog leaves this out. It answers from memory: no request goes to a model, and nothing is saved.
 * `--restricted` is how a run starts, so the editor's own Claude Code settings count here only when they count there.
 * An older CLI that can't answer leaves the efforts out.
 */
async function claudeDefaultEfforts(file: string, env: NodeJS.ProcessEnv, cwd: string, models: string[]): Promise<Map<string, string>> {
  const efforts = new Map<string, string>();
  const left = models.filter(Boolean);
  let model = ""; // Read before any model is set, so it is the one a run without `--model` gets.
  let reading = true;
  let id = 0;
  const ask = (request: object) => proc.child.stdin?.write(JSON.stringify({ type: "control_request", request_id: String(++id), request }) + "\n");
  const proc = spawnLines(file, [...CLAUDE_PROBE_ARGS, "--restricted"], { cwd, env, timeoutMs: 3000, killAfterMs: 500, drainAfterMs: 500, interactive: true, onLine(line) {
    let msg: unknown;
    try { msg = JSON.parse(line); } catch { return; }
    const reply = claudeReply.safeParse(msg);
    if (!reply.success || reply.data.response.request_id !== String(id)) return;
    if (reply.data.response.subtype === "error") { proc.child.stdin?.end(); return; }
    if (!reading) {
      reading = true;
      ask({ subtype: "get_settings" });
      return;
    }
    const effort = claudeSettings.safeParse(reply.data.response.response).data?.applied.effort;
    if (effort) efforts.set(model, effort);
    const next = left.shift();
    if (next === undefined) { proc.child.stdin?.end(); return; }
    model = next;
    reading = false;
    // `set_model` would check the model with the provider first, which takes a second or more each.
    ask({ subtype: "apply_flag_settings", settings: { model } });
  } });
  ask({ subtype: "get_settings" });
  await proc.done;
  return efforts;
}

/**
 * Ask the installed CLI for its picker catalog without sending a user turn. `custom` names Claude models the editor
 * added that the catalog may not list: their options come back too, each with its own default effort.
 */
export async function discoverModels(agent: CliAgent, file: string, env: NodeJS.ProcessEnv, custom: string[] = []): Promise<Catalog | undefined> {
  const releaseGate = agent === "gemini" ? await geminiAuthTurn() : undefined;
  if (agent === "gemini" && !releaseGate) throw new ModelCatalogError("timed_out", "another Gemini run is still starting");
  let cwd: string | undefined;
  try {
    await removeLeftFolders();
    cwd = await mkdtemp(join(tmpdir(), FOLDER));
    let shareRenewed: (() => Promise<void>) | undefined;
    if (agent === "opencode") {
      try { ({ env, shareRenewed } = await openCodeEnv(env, cwd, file)); }
      catch (err) {
        const stderr = (err as { stderr?: string })?.stderr;
        const first = stderr?.split(/\r?\n/).map(s => s.trim()).find(Boolean);
        const detail = (first ?? errMsg(err)).replace(/\s+/g, " ").slice(0, 200);
        throw new ModelCatalogError("process_failed", detail);
      }
    }
    // Let Claude Code use its account catalog even with DISABLE_TELEMETRY set by spawnLines.
    if (agent === "claude") env = { ...env, CLAUDE_CODE_GB_DISK_CACHE_WHEN_TELEMETRY_OFF: "1" };
    const resolvedIds = new Map<string, string>();
    const names = new Map<string, string>();
    const modelOptions = new Map<string, ModelOptions>();
    let defaultModel: string | undefined;
    let plan: string | undefined;
    const add = (id: string, name: string, options: ModelOptions = { efforts: [], speeds: [] }) => {
      if (id && !MODEL_ID.test(id)) return;
      names.set(id, name || id);
      const efforts = options.efforts.filter(o => AgentOptionId.safeParse(o.id).success);
      const speeds = options.speeds.filter(o => AgentOptionId.safeParse(o.id).success);
      modelOptions.set(id, {
        efforts, speeds,
        ...(options.imageGeneration !== undefined && { imageGeneration: options.imageGeneration }),
        ...(options.earlyAccess ? { earlyAccess: true } : {}),
        ...(options.resolvedModel ? { resolvedModel: options.resolvedModel } : {}),
        ...(options.inputModalities ? { inputModalities: options.inputModalities } : {}),
        defaultEffort: efforts.find(o => o.id === options.defaultEffort)?.id,
        defaultSpeed: speeds.find(o => o.id === options.defaultSpeed)?.id,
      });
    };
    const args = {
      claude: CLAUDE_PROBE_ARGS,
      codex: ["app-server", "-c", "analytics.enabled=false"],
      opencode: ["acp"],
      gemini: ["acp", "--disable-telemetry"],
    };
    let requestId = 1;
    let pendingStep: "initialize" | "authenticate" | "session_new" | "model_list" = "initialize";
    let triedApiKeyAuth = false;
    let sawAuthError = false;
    let complete = false;
    let failure: ProbeFailure | undefined;
    const cursors = new Set<string>();
    const hasGeminiApiKey = hasApiKey("gemini", env);
    const geminiHome = agent === "gemini" ? join(env.HOME || env.USERPROFILE || homedir(), ".gemini") : undefined;
    const logsBefore = agent === "gemini" ? await captureLogSnapshot(geminiHome) : undefined;
    const fail = (reason: ProbeFailure) => {
      failure = reason;
      if (agent !== "claude") proc.kill();
    };
    const proc = spawnLines(file, args[agent], { cwd, env, timeoutMs: 8000, killAfterMs: 1000, drainAfterMs: 1000, interactive: true, onLine(line) {
      if (complete || failure) return;
      let msg: unknown;
      try { msg = JSON.parse(line); } catch { return; }
      if (agent === "claude") {
        const envelope = claudeEnvelope.safeParse(msg);
        if (!envelope.success) return;
        if (envelope.data.response.subtype === "error") return fail("initialize_failed");
        const catalog = claudeCatalog.safeParse(envelope.data.response.response);
        if (!catalog.success) return fail("invalid_response");
        for (const m of catalog.data.models) {
          if (!m.value) continue;
          const id = m.value === "default" ? "" : m.value;
          const base = id.replace(/\[[^\]]+\]$/, "");
          if (typeof m.resolvedModel === "string") resolvedIds.set(m.value, m.resolvedModel);
          const resolvedModel = typeof m.resolvedModel === "string" && MODEL_ID.test(m.resolvedModel) && m.resolvedModel !== base
            ? m.resolvedModel : undefined;
          // Claude's default alias means omitting --model, and has its own capabilities.
          add(id, m.displayName, {
            earlyAccess: earlyAccess(m), resolvedModel, inputModalities: m.inputModalities,
            efforts: (m.supportsEffort === false ? [] : m.supportedEffortLevels ?? []).map(id => ({ id })),
            speeds: m.supportsFastMode ? [{ id: "standard", label: "Standard" }, { id: "fast", label: "Fast" }] : [],
          });
        }
      } else {
        const rpc = rpcResponse.safeParse(msg);
        if (!rpc.success || rpc.data.id !== requestId) return;
        if (rpc.data.error || !rpc.data.result) {
          if (agent === "opencode" && (rpc.data.error as { code?: number } | undefined)?.code === -32000) return fail("auth_required");
          if (agent === "gemini" && pendingStep === "session_new") {
            const errObj = rpc.data.error && typeof rpc.data.error === "object" ? rpc.data.error as { code?: number; message?: string } : undefined;
            const errText = String(errObj?.message ?? "");
            if (isAcpAuthError(errObj?.code, errText)) {
              if (!triedApiKeyAuth && hasGeminiApiKey) {
                triedApiKeyAuth = true;
                pendingStep = "authenticate";
                request("authenticate", { methodId: "gemini-api-key" });
                return;
              }
              if (!isNetworkError(errText)) sawAuthError = true;
            }
          }
          return fail(pendingStep === "initialize" ? "initialize_failed" : "request_failed");
        }
        if (pendingStep === "initialize") {
          if (agent === "codex") {
            send({ method: "initialized" });
            pendingStep = "model_list";
            // Codex leaves some models out of its own picker. Scarlet lists every model the CLI offers.
            request("model/list", { includeHidden: true });
          } else {
            pendingStep = "session_new";
            request("session/new", { cwd, mcpServers: [] });
          }
          return;
        }
        if (agent === "gemini" && pendingStep === "authenticate") {
          pendingStep = "session_new";
          request("session/new", { cwd, mcpServers: [] });
          return;
        }
        if (agent === "gemini" || agent === "opencode") {
          const session = acpSession.safeParse(rpc.data.result);
          if (!session.success) return fail("invalid_response");
          const configs = session.data.configOptions ?? [];
          const modelConfig = findAcpModelOption(configs);
          // OpenCode reports effort options only for its current model, never apply them to the entire catalog.
          const thoughtConfig = agent === "gemini" ? findAcpEffortOption(configs) : undefined;
          const thoughtOptions = flattenAcpOptions(thoughtConfig?.options);
          const sharedOptions: ModelOptions = {
            efforts: thoughtOptions.map(o => ({
              id: o.value,
              ...(o.name ? { label: o.name } : {}),
              ...(o.description ? { description: o.description } : {}),
            })),
            speeds: [],
            defaultEffort: thoughtOptions.some(o => o.value === DEFAULT_GEMINI_EFFORT)
              ? DEFAULT_GEMINI_EFFORT
              : thoughtConfig?.currentValue,
          };
          const tier = session.data._meta?.antigravity?.tier;
          const tierName = typeof tier === "string" ? tier : tier?.name;
          if (tierName?.trim()) plan = tierName.trim();
          const configModels = flattenAcpOptions(modelConfig?.options);
          if (configModels.length > 0) {
            const available = new Map(session.data.models?.availableModels.map(m => [m.modelId, m]));
            for (const m of configModels) if (m.value) add(m.value, m.name ?? m.value, {
              ...sharedOptions, earlyAccess: earlyAccess(m) || earlyAccess(available.get(m.value) ?? {}),
              inputModalities: m.inputModalities ?? available.get(m.value)?.inputModalities,
            });
            defaultModel = modelConfig?.currentValue;
          } else if (agent === "gemini" && session.data.models) {
            for (const m of session.data.models.availableModels) if (m.modelId) add(m.modelId, m.name, {
              ...sharedOptions, earlyAccess: earlyAccess(m), inputModalities: m.inputModalities,
            });
            defaultModel = session.data.models.currentModelId;
          } else {
            return fail("invalid_response");
          }
        } else {
          const page = codexPage.safeParse(rpc.data.result);
          if (!page.success) return fail("invalid_response");
          for (const m of page.data.data) {
            if (!m.model) continue;
            add(m.model, m.displayName, {
              earlyAccess: earlyAccess(m), inputModalities: m.inputModalities,
              ...(typeof m.supportsImageGeneration === "boolean" && { imageGeneration: m.supportsImageGeneration }),
              efforts: (m.supportedReasoningEfforts ?? []).map(e => ({ id: e.reasoningEffort, description: e.description })),
              speeds: m.serviceTiers?.map(t => ({ id: t.id, label: t.name, description: t.description }))
                ?? (m.additionalSpeedTiers ?? []).map(id => ({ id })),
              defaultEffort: m.defaultReasoningEffort ?? undefined, defaultSpeed: m.defaultServiceTier ?? undefined,
            });
            if (m.isDefault) defaultModel = m.model;
          }
          const cursor = page.data.nextCursor;
          if (cursor) {
            if (cursors.has(cursor)) return fail("repeated_cursor");
            cursors.add(cursor);
            request("model/list", { cursor, includeHidden: true });
            return;
          }
        }
      }
      if (agent === "opencode" && !names.size) return fail("auth_required");
      complete = true;
      // Claude already has EOF. Let it finish saving a refreshed login before it exits, within the same timeout.
      if (agent === "claude") return;
      proc.child.stdin?.end();
      // The list is read. agy can stay up after its input closes, and would hold detection for the whole time limit.
      proc.kill();
    } });
    function send(message: object) {
      proc.child.stdin?.write(JSON.stringify(agent === "gemini" || agent === "opencode" ? { jsonrpc: "2.0", ...message } : message) + "\n");
    }
    function request(method: string, params: object) { send({ id: ++requestId, method, params }); }
    if (agent === "claude") {
      send({ type: "control_request", request_id: "catalog", request: { subtype: "initialize" } });
      proc.child.stdin?.end();
    } else {
      const base = { clientInfo: { name: "scarlet", version: "0.1.4" } };
      const params = agent === "codex"
        ? { ...base, capabilities: { experimentalApi: true } }
        : { protocolVersion: 1, clientCapabilities: {}, ...base };
      send({ id: requestId, method: "initialize", params });
    }
    const outcome = await proc.done;
    await shareRenewed?.().catch(() => {});
    if (!complete) {
      let reason = failure ?? (outcome?.timedOut ? "timed_out" : outcome?.code !== 0 ? "process_failed" : "incomplete_response");
      if (sawAuthError && reason === "request_failed") {
        const offline = isNetworkError(outcome?.stderr ?? "")
          || (logsBefore ? await agyLogShowsNetworkError(geminiHome, logsBefore) : false);
        if (!offline) reason = "auth_required";
      }
      const tail = agent === "opencode" ? "" : stderrTail(outcome?.stderr ?? "", 200);
      throw new ModelCatalogError(reason, reason === "process_failed" ? `exit code ${outcome?.code}${outcome?.signal ? ` (signal ${outcome.signal})` : ""}${tail ? `; stderr: ${tail}` : ""}` : undefined);
    }
    if (agent === "codex" && [...modelOptions.values()].some(o => o.imageGeneration === undefined)) {
      // The model list usually describes inputs only. Probe the installed tool without starting a paid turn.
      let enabled = false;
      const probe = spawnLines(file, ["features", "list"], {
        cwd, env, timeoutMs: 2000, killAfterMs: 250, onLine(line) {
          if (/^image_generation\s+.+\s+true\s*$/.test(line)) enabled = true;
        },
      });
      probe.child.stdin?.end();
      const result = await probe.done;
      if (enabled && result?.code === 0) {
        for (const options of modelOptions.values()) options.imageGeneration ??= true;
      }
    }
    if (agent === "claude") {
      const masked = await maskedClaudeIds(env);
      for (const [id, options] of modelOptions) {
        if (id && (masked.has(id) || masked.has(resolvedIds.get(id) ?? id))) options.earlyAccess = true;
      }
      const shared = modelOptions.get("");
      for (const id of custom) {
        if (shared && MODEL_ID.test(id) && !modelOptions.has(id)) {
          const { inputModalities: _, defaultEffort: __, resolvedModel: ___, ...base } = shared;
          modelOptions.set(id, { ...base });
        }
      }
      const tunable = [...modelOptions].filter(([, options]) => options.efforts.length > 0);
      const defaults = tunable.length ? await claudeDefaultEfforts(file, env, cwd, tunable.map(([id]) => id)) : undefined;
      for (const [id, options] of tunable) options.defaultEffort = options.efforts.find(o => o.id === defaults?.get(id))?.id;
    }
    return {
      models: [...names.keys()].filter(Boolean), modelLabels: Object.fromEntries(names), modelOptions: Object.fromEntries(modelOptions),
      ...(defaultModel && names.has(defaultModel) ? { model: defaultModel } : {}),
      ...(plan ? { plan } : {}),
    };
  } finally {
    if (typeof releaseGate === "function") releaseGate();
    if (cwd) await rm(cwd, { recursive: true, force: true });
  }
}
