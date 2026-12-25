/**
 * Detect installed AI CLIs (Claude Code, Codex, Gemini, OpenCode) and whether they look
 * logged in. Gemini can stay unconfirmed until catalog discovery opens a
 * session. The extra model providers (Ollama, LM Studio, OpenRouter, a custom
 * endpoint) are asked over the network (`providers.ts`).
 */
import type { ProvidersConfig } from "./config.js";
import { geminiAuthTurn } from "./geminiAuthGate.js";
import { discoverModels, MODEL_ID, ModelCatalogError, type CliAgent } from "./modelCatalog.js";
import { detectProviders, resolveProviders, type FetchFn } from "./providers.js";
import { stopCliTree } from "./processTree.js";
import { agyLogShowsAuthenticated, agyLogShowsNetworkError, captureLogSnapshot, isNetworkError } from "./runners/geminiOffline.js";
import { CLI_AUTO_UPDATE_OFF, CLI_TELEMETRY_OFF, errMsg, resolveCli } from "./runners/spawn.js";
import { isAuthError } from "./runners/types.js";
import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, extname, join, resolve } from "node:path";
import { isExtraProvider, type AgentAvailability, type AgentId, type ExtraProvider } from "@scarlet/shared";

/** The agent CLIs this host looks for. The extra providers run through `claude` and are detected apart. */
export const CLI_AGENTS: Array<Exclude<AgentId, "api" | ExtraProvider>> = ["claude", "codex", "gemini", "opencode"];

interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
}

export type ExecFn = (file: string, args: string[], opts?: { timeoutMs?: number; env?: NodeJS.ProcessEnv }) => Promise<ExecResult>;

const WIN_EXTS = [".exe", ".cmd", ".bat", ".com"];

/** Every copy of an executable on PATH, in order. On Windows also tries PATHEXT-style suffixes (.exe, .cmd, .bat). */
export async function* copiesOnPath(name: string, env: NodeJS.ProcessEnv = process.env): AsyncGenerator<string> {
  const isWin = process.platform === "win32";
  const dirs = (env.PATH ?? env.Path ?? "").split(delimiter).filter(Boolean);
  const home = env.HOME || env.USERPROFILE;
  if (name === "opencode" && home) dirs.push(join(home, ".opencode", "bin"));
  // Match the desktop host (`apps/desktop/src-tauri/src/util.rs`): the ChatGPT and Codex macOS apps bundle a Codex CLI.
  // `SCARLET_APPLICATIONS_DIR` overrides `/Applications` (or disables it when empty) for isolated environments.
  if (name === "codex" && process.platform === "darwin" && home) {
    const systemApps = env.SCARLET_APPLICATIONS_DIR ?? "/Applications";
    for (const apps of [join(home, "Applications"), ...(systemApps ? [systemApps] : [])]) {
      dirs.push(join(apps, "ChatGPT.app", "Contents", "Resources", "codex-cli", "bin"));
      dirs.push(join(apps, "Codex.app", "Contents", "Resources"));
    }
  }
  const exts = isWin ? (env.PATHEXT ? env.PATHEXT.split(";").map((e) => e.toLowerCase()) : WIN_EXTS) : [""];
  // npm puts an extensionless shell script beside each .cmd shim. Windows can't start it, so it comes last.
  const candidates = isWin ? (extname(name) ? [name] : [...exts.map((e) => name + e), name]) : [name];
  for (const dir of dirs) {
    for (const c of candidates) {
      // Runners launch in the task workspace, even for a relative PATH entry.
      const p = resolve(dir, c);
      try {
        if (!(await stat(p)).isFile()) continue;
        if (!isWin) await access(p, constants.X_OK);
      } catch {
        continue;
      }
      yield p;
    }
  }
}

/** Find an executable on PATH: the first copy there, whatever it is. A run starts the one `resolveCli` picks. */
export async function findOnPath(name: string, env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  for await (const file of copiesOnPath(name, env)) return file;
  return null;
}

/** True for Windows batch shims that must be run through cmd.exe. */
export function needsCmdShell(file: string): boolean {
  return process.platform === "win32" && [".cmd", ".bat"].includes(extname(file).toLowerCase());
}

/** cmd.exe arguments that run a batch shim. `/s` drops the outer pair of quotes and keeps the pair around the path. */
export function cmdShellArgs(file: string, args: string[]): string[] {
  return ["/d", "/s", "/c", `""${file}" ${args.join(" ")}"`];
}

export const defaultExec: ExecFn = (file, args, opts = {}) =>
  new Promise((resolve) => {
    const useShell = needsCmdShell(file);
    const child = spawn(useShell ? "cmd.exe" : file, useShell ? cmdShellArgs(file, args) : args, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      detached: process.platform !== "win32",
      env: { ...(opts.env ?? process.env), ...CLI_TELEMETRY_OFF, ...CLI_AUTO_UPDATE_OFF },
      windowsVerbatimArguments: useShell,
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
    const timer = setTimeout(() => {
      timedOut = true;
      stopCliTree(child);
      // A launcher that already exited can leave a descendant holding these pipes open.
      child.stdout.destroy();
      child.stderr.destroy();
    }, opts.timeoutMs ?? 15000);
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr: stderr + String(err), ...(timedOut ? { timedOut: true } : {}) });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({
        code: timedOut ? null : code,
        stdout,
        stderr: timedOut && !stderr.trim() ? "timed out" : stderr,
        ...(timedOut ? { timedOut: true } : {}),
      });
    });
  });

async function exists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

function parseVersion(s: string): string | undefined {
  const m = /(\d+\.\d+\.\d+(?:[-+.][\w.]+)?)/.exec(s);
  return m?.[1];
}

export interface DetectOptions {
  env?: NodeJS.ProcessEnv;
  home?: string;
  exec?: ExecFn;
  catalog?: typeof discoverModels;
  /** Resolve a CLI path; defaults to the copy on PATH a run would start. */
  find?: (name: string) => Promise<string | null>;
  /** Model override per agent (from config). */
  models?: Partial<Record<string, string>>;
  /** Where a failed probe is reported; defaults to stderr. */
  log?: (msg: string) => void;
  /** The extra providers' setup from agent.json; their environment variables fill in what it leaves out. */
  providers?: ProvidersConfig;
  /** How the extra providers are asked; defaults to the global fetch. */
  fetch?: FetchFn;
}

const SUBSCRIPTION = "subscription" as const;
const API_KEY = "api_key" as const;

/** CLI executable name on PATH for each agent id. */
export function cliBinary(agent: string): string {
  return agent === "gemini" ? "agy" : agent;
}

/** Env vars that make a CLI bill an API key instead of the signed-in subscription. */
export function apiKeyVars(agent: string): string[] {
  if (agent === "claude") return ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"];
  if (agent === "codex") return ["OPENAI_API_KEY", "CODEX_API_KEY"];
  if (agent === "gemini") return ["GEMINI_API_KEY", "GOOGLE_API_KEY"];
  return [];
}

/** True when any API-key variable for `agent` is set to a non-empty value in `env`. */
export function hasApiKey(agent: string, env: NodeJS.ProcessEnv): boolean {
  const keys = apiKeyVars(agent);
  if (!keys.length) return false;
  return Object.entries(env).some(([name, value]) => Boolean(value) && keys.includes(name.toUpperCase()));
}

export function stripVars(env: NodeJS.ProcessEnv, vars: string[]): NodeJS.ProcessEnv {
  const drop = new Set(vars.map((v) => v.toUpperCase()));
  return Object.fromEntries(Object.entries(env).filter(([k]) => !drop.has(k.toUpperCase())));
}

/**
 * The env a runner should use: when the CLI is signed in with a subscription,
 * drop API-key variables so a stray key in the environment can't silently
 * switch the run to pay-per-token billing.
 */
export function runnerEnv(agent: string, agents: AgentAvailability[], env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const onSubscription = agents.some((a) => a.id === agent && a.auth === SUBSCRIPTION);
  return onSubscription ? stripVars(env, apiKeyVars(agent)) : env;
}

type DetectCtx = Required<Pick<DetectOptions, "env" | "home" | "exec" | "find">>;

export async function detectClaude(o: DetectCtx): Promise<AgentAvailability> {
  const path = await o.find("claude");
  if (!path) return { id: "claude", installed: false };
  const [v, st] = await Promise.all([
    o.exec(path, ["--version"]),
    o.exec(path, ["auth", "status"]).catch(() => null),
  ]);
  const version = parseVersion(v.stdout + v.stderr);
  let loggedIn: boolean | undefined;
  let auth: AgentAvailability["auth"];
  let plan: string | undefined;
  // Preferred: `claude auth status` prints JSON (exit 1 when signed out).
  if (st) {
    try {
      const j = JSON.parse(st.stdout.trim()) as { loggedIn?: boolean; authMethod?: string; subscriptionType?: string };
      if (typeof j.loggedIn === "boolean") loggedIn = j.loggedIn;
      if (j.authMethod === "claude.ai" || j.authMethod === "oauth_token") auth = SUBSCRIPTION;
      else if (j.authMethod && j.authMethod !== "none") auth = API_KEY;
      if (j.subscriptionType) plan = j.subscriptionType;
    } catch {
      const out = `${st.stdout}\n${st.stderr}`.toLowerCase();
      if (/not logged in|not signed in|not authenticated|unauthenticated|run \/login/.test(out)) {
        loggedIn = false;
      } else if (st.code === 0 && out.includes("logged in")) {
        loggedIn = true;
      }
    }
  }
  // A failed status command can return a JSON error without loggedIn. Ignore stale account files then.
  if (loggedIn === undefined && st?.code && isAuthError(`${st.stdout}\n${st.stderr}`)) loggedIn = false;
  if (loggedIn === undefined) {
    if (await exists(join(o.home, ".claude", ".credentials.json"))) {
      loggedIn = true;
      auth = SUBSCRIPTION;
    } else {
      try {
        const j = JSON.parse(await readFile(join(o.home, ".claude.json"), "utf8")) as { oauthAccount?: unknown };
        if (j.oauthAccount) {
          loggedIn = true;
          auth = SUBSCRIPTION;
        }
      } catch {
        /* no file */
      }
    }
  }
  if (loggedIn !== true) {
    if (o.env.CLAUDE_CODE_OAUTH_TOKEN) {
      loggedIn = true;
      auth = SUBSCRIPTION;
    } else if (hasApiKey("claude", o.env)) {
      loggedIn = true;
      auth = API_KEY;
    }
  }
  return { id: "claude", installed: true, version, loggedIn: loggedIn ?? false, ...(auth ? { auth } : {}), ...(plan ? { plan } : {}) };
}

export async function detectCodex(o: DetectCtx): Promise<AgentAvailability> {
  const path = await o.find("codex");
  if (!path) return { id: "codex", installed: false };
  const [v, st] = await Promise.all([
    o.exec(path, ["--version"]),
    o.exec(path, ["login", "status"]).catch(() => null),
  ]);
  const version = parseVersion(v.stdout + v.stderr);
  let loggedIn: boolean | undefined;
  let auth: AgentAvailability["auth"];
  // `codex login status`: "Logged in using ChatGPT" / "Logged in using an API key ..." / "Not logged in" (exit 1).
  const out = st ? `${st.stdout}\n${st.stderr}`.toLowerCase() : "";
  if (out.includes("not logged in")) loggedIn = false;
  else if (out.includes("logged in")) {
    loggedIn = true;
    if (out.includes("chatgpt")) auth = SUBSCRIPTION;
    else if (out.includes("api key")) auth = API_KEY;
  }
  if (loggedIn === undefined) {
    // Older CLIs: read auth.json (ChatGPT login stores `tokens`, key login stores `OPENAI_API_KEY`).
    const codexHome = o.env.CODEX_HOME ?? join(o.home, ".codex");
    try {
      const j = JSON.parse(await readFile(join(codexHome, "auth.json"), "utf8")) as { tokens?: unknown; OPENAI_API_KEY?: unknown };
      if (j.tokens) {
        loggedIn = true;
        auth = SUBSCRIPTION;
      } else if (typeof j.OPENAI_API_KEY === "string" && j.OPENAI_API_KEY) {
        loggedIn = true;
        auth = API_KEY;
      }
    } catch {
      /* no file */
    }
  }
  if (loggedIn !== true && hasApiKey("codex", o.env)) {
    loggedIn = true;
    auth = API_KEY;
  }
  return { id: "codex", installed: true, version, loggedIn: loggedIn ?? false, ...(auth ? { auth } : {}) };
}

export async function detectGemini(o: DetectCtx): Promise<AgentAvailability> {
  const path = await o.find(cliBinary("gemini"));
  if (!path) return { id: "gemini", installed: false };
  // Serialize against other `agy` auth calls so concurrent runs don't race on macOS Keychain writes, and inspect
  // fresh `~/.gemini/antigravity-cli/log/` output so an offline network error isn't mistaken for a sign-out.
  const geminiHome = join(o.env.HOME || o.env.USERPROFILE || o.home, ".gemini");
  const modelsProbe = async () => {
    const release = await geminiAuthTurn();
    if (!release) return undefined;
    try {
      const logsBefore = await captureLogSnapshot(geminiHome);
      const st = await o.exec(path, ["models"]).catch(() => null);
      const logOffline = st ? await agyLogShowsNetworkError(geminiHome, logsBefore) : false;
      const logAuthed = st ? await agyLogShowsAuthenticated(geminiHome, logsBefore) : false;
      return { st, logOffline, logAuthed };
    } finally {
      release();
    }
  };
  const [v, models] = await Promise.all([
    o.exec(path, ["--version"]),
    modelsProbe(),
  ]);
  const version = parseVersion(v.stdout + v.stderr);
  const agent = { id: "gemini", installed: true, version } as const;
  // Nobody could ask. A key in the environment says nothing then: it may sit beside a Google account.
  if (!models) return agent;
  const { st, logOffline, logAuthed } = models;
  const timedOut = Boolean(st?.timedOut) || (st !== null && st.code === null && st.stderr.trim().toLowerCase() === "timed out");
  const out = st ? `${st.stdout}\n${st.stderr}`.toLowerCase() : "";
  const authPrompt = /not logged in|authentication required|unauthenticated|not authenticated|sign in|please login|run agy/.test(out);
  // A clean exit can also print a login link or a code prompt. Only a list of model IDs
  // from this key-free probe, or a fresh authentication confirmation, proves a subscription.
  const offline = logOffline || isNetworkError(out);
  const output = st?.stdout.trim() ?? "";
  const listed = st?.code === 0 && output.length > 0 && output.split(/\r?\n/).every(line => !line.includes("://") && MODEL_ID.test(line.trim()));
  if (!authPrompt && ((listed && !offline) || (logAuthed && (st?.code === 0 || timedOut || offline)))) {
    return { ...agent, loggedIn: true, auth: SUBSCRIPTION };
  }
  if (hasApiKey("gemini", o.env)) return { ...agent, loggedIn: true, auth: API_KEY };
  if (!offline && (authPrompt || (!timedOut && (st?.code !== 0 || !output)))) return { ...agent, loggedIn: false };
  // Let session discovery resolve network failures, timeouts and unexpected output.
  return agent;
}

/** A working ACP catalog proves availability. OpenCode can offer models without a subscription or a key. */
async function detectOpenCode(o: DetectCtx): Promise<AgentAvailability> {
  const path = await o.find("opencode");
  if (!path) return { id: "opencode", installed: false };
  const v = await o.exec(path, ["--version"]);
  return { id: "opencode", installed: true, version: parseVersion(v.stdout + v.stderr) };
}

/** Probe the CLI harnesses and the four extra providers in parallel. */
export async function detect(opts: DetectOptions = {}): Promise<AgentAvailability[]> {
  const env = opts.env ?? process.env;
  // Probe the CLIs without API-key vars so their status reflects the subscription sign-in.
  const probeEnv = stripVars(env, [...apiKeyVars("claude"), ...apiKeyVars("codex"), ...apiKeyVars("gemini")]);
  const log = opts.log ?? ((msg: string) => console.error(`[scarlet-agent] ${msg}`));
  // The copy a run would start, so a CLI shown as ready is one Scarlet can launch.
  const find = (name: string) => resolveCli(name, undefined, env).catch(async (err) => {
    if (await findOnPath(name, env)) log(errMsg(err));
    return null;
  });
  const o = {
    env,
    home: opts.home ?? homedir(),
    exec: opts.exec ?? ((file: string, args: string[], x?: { timeoutMs?: number }) => defaultExec(file, args, { ...x, env: probeEnv })),
    find: opts.find ?? find,
  };
  const claude = detectClaude(o);
  // The providers are asked over the network beside the CLI checks; they run through Claude Code, so need it installed.
  const extras = detectProviders(resolveProviders(opts.providers, env), opts.fetch ?? globalThis.fetch, claude.then((c) => c.installed, () => false));
  const results = await Promise.all([claude, detectCodex(o), detectGemini(o), detectOpenCode(o)]);
  const clis = await Promise.all(results.map(async (r) => {
    // Gemini lists its models for a key too: with one there, they can't say which sign-in a check that got no turn would
    // have found.
    const unconfirmed = r.id === "gemini" && r.loggedIn === undefined && hasApiKey("gemini", env);
    const path = r.installed && r.loggedIn !== false && !unconfirmed ? await o.find(cliBinary(r.id)) : null;
    let resolved: Partial<AgentAvailability> = {};
    const catalog = path ? await (opts.catalog ?? discoverModels)(r.id as CliAgent, path, runnerEnv(r.id, results, env)).catch((err) => {
      if (err instanceof ModelCatalogError) {
        log(`[host] model-catalog provider=${r.id} reason=${err.reason}${err.detail ? ` detail=${JSON.stringify(err.detail)}` : ""}`);
        if (err.reason === "auth_required" && (r.id === "gemini" || r.loggedIn === undefined)) {
          resolved = { loggedIn: false, auth: undefined };
        }
      } else {
        log(`could not read the ${r.id} model list: ${errMsg(err)}`);
      }
      return undefined;
    }) : undefined;
    if (catalog && r.loggedIn === undefined) {
      resolved = { loggedIn: true, ...(r.auth || r.id === "opencode" ? {} : { auth: SUBSCRIPTION }) };
    }
    return { ...r, ...resolved, ...catalog, ...(opts.models?.[r.id] ? { model: opts.models[r.id] } : {}) };
  }));
  const providers = (await extras).map((p) => (p.installed && opts.models?.[p.id] ? { ...p, model: opts.models[p.id] } : p));
  return [...clis, ...providers];
}

function loginLabel(a: AgentAvailability): string {
  if (a.loggedIn === false) return "not logged in";
  if (a.id === "opencode") return a.models?.length ? "ready" : "no models available";
  if (!a.loggedIn) return "login unknown";
  if (a.auth === SUBSCRIPTION) return a.plan ? `logged in (subscription: ${a.plan})` : "logged in (subscription)";
  if (a.auth === API_KEY) return "logged in (API key)";
  return "logged in";
}

/** An extra provider's line: whether it can be used, and its models (or how many, for a long list). */
function providerLine(a: AgentAvailability): string {
  const name = a.id.padEnd(7);
  if (!a.installed) return `${name} not available`;
  const state = a.loggedIn === false ? "key refused" : a.id === "openrouter" ? "key saved" : a.id === "custom" ? "reachable" : "running";
  const models = a.models ?? [];
  const listed = !models.length ? "  (no models)" : models.length > 10 ? `  (${models.length} models)` : `  (models: ${models.join(", ")})`;
  return `${name} ${a.version ? `${a.version}  ` : ""}${state}${a.model ? `  model ${a.model}` : ""}${listed}`;
}

export function formatAvailability(agents: AgentAvailability[]): string {
  return agents
    .map((a) => {
      if (isExtraProvider(a.id)) return providerLine(a);
      if (!a.installed) return `${a.id.padEnd(7)} not installed`;
      const login = loginLabel(a);
      return `${a.id.padEnd(7)} ${a.version ?? "?"}  ${login}${a.model ? `  model ${a.model}` : ""}${a.models?.length ? `  (models: ${a.models.join(", ")})` : ""}`;
    })
    .join("\n");
}
