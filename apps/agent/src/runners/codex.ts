/**
 * Codex CLI runner.
 *
 * The private App Server reports cumulative usage during an ephemeral turn.
 * Keep `exec --json` for CLI versions and authentication modes that cannot use
 * the isolated server. Answers reach a fresh run through the replayed Q&A.
 *
 * This module builds both command lines and the run's Codex home; `codexAppServer.ts` drives an App Server turn, and
 * `codexParse.ts` reads the events both report.
 */
import { copyFile, link, lstat, mkdir, open, readFile, realpath, rm, stat, symlink } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { hasApiKey, stripVars } from "../detect.js";
import { privateDirectory, writePrivateFile } from "../private-files.js";
import { DEFAULT_STALL_MS, refreshPromptWithoutShell, workspaceEnv, type CodexFallbackReason, type RunAgentOptions, type RunAgentResult } from "./types.js";
import { errMsg, resolveCli, runnerLog, spawnLines } from "./spawn.js";
import { clip } from "../logText.js";
import { codexResult, newCodexState, parseCodexLine } from "./codexParse.js";
import { isMxcUnavailable, runCodexServer } from "./codexAppServer.js";
import { codexLinks, copyCodexSignIn, releaseCodexSignIn, settleCodexSignIn, settleCodexSignIns } from "./codexSignIn.js";

/** TOML basic string. */
export function tomlString(s: string): string {
  return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n").replace(/\r/g, "\\r").replace(/\t/g, "\\t")}"`;
}

export interface CodexCommand {
  file: string;
  args: string[];
  stdin?: string;
  files: Record<string, string>;
  lastMessagePath: string;
}

export function buildCodexCommand(
  opts: Pick<RunAgentOptions, "model" | "effort" | "fast" | "serviceTier" | "systemPrompt" | "instruction" | "mcp" | "cwd" | "plan" | "workspace">,
  bin: string,
  tmpDir: string,
  mxcFallback = false,
): CodexCommand {
  const executable = codexExecutable(bin);
  const lastMessagePath = join(tmpDir, "last-message.md");
  return {
    file: executable ?? bin,
    args: ["exec", "--json", "--skip-git-repo-check", "--cd", opts.cwd, "--strict-config", "--ignore-user-config", "--ignore-rules", "--ephemeral",
      // The task folder is the project: an AGENTS.md in a git repository around it (a work root inside a checkout)
      // would otherwise load beside Scarlet's, as App Server is already told.
      ...codexConfig(opts, executable, mxcFallback), "-c", "project_root_markers=[]", "--output-last-message", lastMessagePath, ...(opts.model ? ["--model", opts.model] : []), ...codexModelConfig(opts), "-"],
    stdin: mxcFallback ? [opts.systemPrompt, opts.instruction].join("\n\n") : opts.instruction,
    files: { [join(opts.cwd, "AGENTS.md")]: opts.systemPrompt },
    lastMessagePath,
  };
}

function codexExecutable(bin: string): string | undefined {
  // Seatbelt (macOS) and bubblewrap (Linux) re-execute Codex under a denied-root sandbox.
  // Launch the real file and grant it read access: granting the target alone does not cover a symlink.
  // A link from mise or Volta leads to that program itself, which runs the tool it is started under the name of.
  let executable: string | undefined;
  if (process.platform === "darwin" || process.platform === "linux") {
    try { executable = realpathSync(bin); } catch { /* Keep normal missing-CLI reporting. */ }
  }
  return executable && /^codex/i.test(basename(executable)) ? executable : undefined;
}

/** Codex features a side check runs without. A request's agent keeps its shell and its look at pictures it made. */
const CODEX_OFF = ["computer_use", "multi_agent", "plugins", "apps", "hooks"];

function codexConfig(opts: Pick<RunAgentOptions, "mcp" | "plan" | "workspace">, executable: string | undefined, mxcFallback = false, disableProjectDocs = mxcFallback): string[] {
  // Forward slashes keep the TOML readable and work for node on Windows.
  const toToml = (p: string) => p.replace(/\\/g, "/");
  const ws = opts.workspace;
  const allowShell = !!ws && !mxcFallback;
  // The programs the shell's links point at: readable, never writable. Everything else outside the task folder stays closed.
  const reads = [...(executable ? [executable] : []), ...(ws?.readDirs ?? [])].map((p) => `,${tomlString(toToml(p))}="read"`).join("");
  const sandbox = mxcFallback
    ? ["-c", 'windows.sandbox="unelevated"']
    : process.platform === "win32" ? ["-c", 'windows.sandbox="mxc"'] : [];
  const filesystem = mxcFallback
    ? 'permissions.scarlet.filesystem={":workspace_roots"={"."="write"}}'
    : `permissions.scarlet.filesystem={":root"="deny",":minimal"="read",":workspace_roots"={"."="write"}${reads}}`;
  return [
    // On Windows 11 24H2+, MXC enforces denied root reads. When MXC is unavailable, retry once with unelevated
    // and shell/image tools disabled so Codex can still run Scarlet's MCP tools safely.
    ...sandbox,
    ...(allowShell ? CODEX_OFF : ["shell_tool", "view_image", ...CODEX_OFF]).flatMap((feature) => ["--disable", feature]),
    "-c", 'approval_policy="never"',
    // Codex's own usage metrics to OpenAI stay off. Its private home drops the editor's own config.toml, so an opt-out
    // there wouldn't reach it otherwise.
    "-c", "analytics.enabled=false",
    // A request's agent searches the live web; a side check has none.
    "-c", `web_search=${ws ? '"live"' : '"disabled"'}`,
    // App Server receives the static system prompt via `developerInstructions` (so Codex never injects a unique-cwd
    // `# AGENTS.md instructions for <cwd>` header that busts cross-task caching). `codex exec` still reads AGENTS.md
    // unless MXC fallback is active, and raises Codex's 32 KiB cap so full prompts aren't truncated.
    "-c", disableProjectDocs ? "project_doc_max_bytes=0" : "project_doc_max_bytes=4194304",
    // Codex's own to-do tool, which it reports as `todo_list` items. A Codex without this key refuses it under --strict-config.
    ...(opts.plan ? ["-c", "tools.update_plan.enabled=true"] : []),
    "-c", 'default_permissions="scarlet"',
    "-c", filesystem,
    // A request's shell reaches the web, for the pages and clips it brings in. Scarlet's token stays out of the shell
    // (`shell_environment_policy` below), so the engine is no nearer than before.
    "-c", `permissions.scarlet.network.enabled=${allowShell ? "true" : "false"}`,
    "-c", 'mcp_servers.scarlet.default_tools_approval_mode="approve"',
    "-c", "mcp_servers.scarlet.required=true",
    "-c", "mcp_servers.scarlet.startup_timeout_sec=60",
    // Scarlet's tools wait up to `toolWaitSeconds` (capabilities.ts) for evidence still being measured.
    "-c", "mcp_servers.scarlet.tool_timeout_sec=300",
    "-c",
    `mcp_servers.scarlet.command=${tomlString(toToml(opts.mcp.command))}`,
    "-c",
    `mcp_servers.scarlet.args=[${opts.mcp.args.map((a) => tomlString(toToml(a))).join(",")}]`,
    "-c",
    `mcp_servers.scarlet.env_vars=[${Object.keys(opts.mcp.env).sort().map(tomlString).join(",")}]`,
    "-c",
    'shell_environment_policy.exclude=["SCARLET_*"]',
  ];
}

function codexModelConfig(opts: Pick<RunAgentOptions, "effort" | "serviceTier" | "fast">): string[] {
  return [
    ...(opts.effort ? ["-c", `model_reasoning_effort=${tomlString(opts.effort)}`] : []),
    ...(opts.serviceTier || opts.fast ? ["-c", `service_tier=${tomlString(opts.serviceTier ?? "fast")}`] : []),
  ];
}

/** The `app-server` command line `runCodexServer` launches. */
function codexServerArgs(opts: RunAgentOptions, executable: string | undefined, mxcFallback = false): string[] {
  return ["app-server", "--strict-config", ...codexConfig({ mcp: opts.mcp, workspace: opts.workspace }, executable, mxcFallback, true),
    "-c", "project_root_markers=[]", "-c", 'cli_auth_credentials_store="file"',
    "-c", `tools.update_plan.enabled=${!!opts.plan}`, "-c", "tools.experimental_request_user_input.enabled=false", "--disable", "goals",
    ...codexModelConfig({ effort: opts.effort })];
}

/** Ends the sharing of a copied sign-in, where the run has one. */
interface Held { end?: () => Promise<void> }

/**
 * Share the user's Codex sign-in and its lock with the isolated CODEX_HOME through symbolic links. Standard Windows
 * accounts (without symlink privilege / Developer Mode) can't make those, and Codex won't save a renewed sign-in to a
 * hard-linked file, so there the run gets a copy kept in step with the user's.
 */
async function shareCodexAuth(userHome: string, home: string, allowCopy: boolean, held: Held, log: (msg: string) => void): Promise<void> {
  const [auth, own] = [join(userHome, "auth.json"), join(home, "auth.json")];
  await held.end?.();
  held.end = undefined;
  if (codexLinks.copyInstead) {
    releaseCodexSignIn(home);
    await rm(own, { force: true });
    try {
      await codexLinks.link(auth, own);
    } catch {
      held.end = copyCodexSignIn(userHome, home, log);
      return;
    }
  } else {
    settleCodexSignIn(home, log);
    await linkCodexAuthFile(auth, own, false, allowCopy);
  }
  await linkCodexAuthFile(join(userHome, "auth.lock"), join(home, "auth.lock"), true, allowCopy);
}

/**
 * Link a Codex auth/lock file into the isolated CODEX_HOME. Where Windows linked the sign-in but refuses to link its
 * lock, the lock falls back to an NTFS hard link, and optionally a copy for `codex exec`.
 */
async function linkCodexAuthFile(from: string, to: string, createIfMissing: boolean, allowCopy: boolean): Promise<void> {
  await rm(to, { force: true });
  try {
    await symlink(from, to, "file");
    return;
  } catch (err) {
    if (process.platform !== "win32") throw err;
  }
  if (createIfMissing) {
    try {
      const fh = await open(from, "wx");
      await fh.close();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
  }
  try {
    await link(from, to);
  } catch (err) {
    if (allowCopy) {
      await copyFile(from, to);
      return;
    }
    throw err;
  }
}

async function isolatedCodexHome(cwd: string, env: NodeJS.ProcessEnv, held: Held, log: (msg: string) => void = () => undefined): Promise<{ home: string } | { reason: CodexFallbackReason }> {
  // App Server cannot skip the user's config, rules or MCP servers. Share only
  // file-backed login, linked so Codex can still refresh that login.
  if (hasApiKey("codex", env)) return { reason: "api_key" };
  const projectConfig = await lstat(join(cwd, ".codex")).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== "ENOENT") throw err;
  });
  if (projectConfig) return { reason: "project_config" };
  const configuredHome = Object.entries(env).find(([name]) => name.toUpperCase() === "CODEX_HOME")?.[1];
  const originalHome = await realpath(resolve(cwd, configuredHome || join(homedir(), ".codex"))).catch(() => undefined);
  if (!originalHome) return { reason: "home_unavailable" };
  const authFile = join(originalHome, "auth.json");
  const auth = await stat(authFile).catch(() => undefined);
  if (!auth?.isFile() || !auth.size) return { reason: "auth_unavailable" };
  const home = codexHomeDir(cwd);
  try {
    await privateDirectory(home);
    // Only Scarlet writes configuration here. Codex's own state (its threads and their database) stays.
    for (const config of ["config.toml", "managed_config.toml"]) {
      if (await lstat(join(home, config)).catch(() => undefined)) return { reason: "isolation_unavailable" };
    }
    // Linked again on each run: the login may have moved since the last one. The store locks around refresh commits,
    // so the lock is the ordinary CLI's too.
    await shareCodexAuth(originalHome, home, false, held, log);
    return { home };
  } catch (err) {
    log(`could not share its sign-in with the run's own home: ${clip(errMsg(err))}`);
    return { reason: "isolation_unavailable" };
  }
}

/**
 * `codex exec` reads the user's own `AGENTS.md` from their Codex home, even with `--ignore-user-config` and
 * `--ignore-rules`, so their personal instructions for their own chats with Codex would reach the run. It gets the
 * run's own home too, with the file-backed login linked, wherever its login is an API key or that file: a login kept
 * anywhere else stays in the user's home, so the run still signs in.
 */
async function execCodexHome(cwd: string, env: NodeJS.ProcessEnv, held: Held, log: (msg: string) => void = () => undefined): Promise<string | undefined> {
  const configuredHome = Object.entries(env).find(([name]) => name.toUpperCase() === "CODEX_HOME")?.[1];
  const userHome = await realpath(resolve(cwd, configuredHome || join(homedir(), ".codex"))).catch(() => undefined);
  const authFile = userHome ? join(userHome, "auth.json") : undefined;
  const auth = authFile ? await stat(authFile).catch(() => undefined) : undefined;
  const hasAuth = !!auth?.isFile() && auth.size > 0;
  if (!hasAuth && !hasApiKey("codex", env)) return undefined;
  const home = codexHomeDir(cwd);
  try {
    await privateDirectory(home);
    if (hasAuth && userHome && authFile) {
      await shareCodexAuth(userHome, home, true, held, log);
    }
    return home;
  } catch (err) {
    // The run still signs in from the user's own home, and reads their AGENTS.md there too.
    log(`exec could not use the run's own home, so it runs with the user's: ${clip(errMsg(err))}`);
    return undefined;
  }
}

/**
 * The run's own Codex home, beside its task folder: outside the folder the agent may write to, and the same for every
 * attempt at the task (the folder is keyed by the run's first task id), so a run cut short or paused on a question
 * resumes its thread. The host removes it once the task lands; the task folders' prune takes one left behind.
 */
export function codexHomeDir(cwd: string): string {
  return `${cwd.replace(/[\\/]+$/, "")}.codex`;
}

export async function runCodex(opts: RunAgentOptions): Promise<RunAgentResult> {
  const held: Held = {};
  try {
    return await runCodexHolding(opts, held);
  } finally {
    // However the run ended: done, failed, cancelled or paused on a question.
    await held.end?.();
  }
}

async function runCodexHolding(opts: RunAgentOptions, held: Held): Promise<RunAgentResult> {
  // Scarlet's server reads its variables from Codex's; the shell never gets them (`shell_environment_policy`).
  const env = { ...workspaceEnv(opts.env ?? process.env, opts.workspace), ...opts.mcp.env };
  const bin = await resolveCli("codex", opts.bin, opts.env ?? process.env);
  const runLog = runnerLog(opts, "codex");
  let withoutMxc = false;
  const switchToNoShell = async () => {
    withoutMxc = true;
    runLog("native MXC sandbox unavailable; retrying without shell tools");
    opts = await refreshPromptWithoutShell(opts, err => {
      runLog(`kept its prompt, which says it has a shell: ${clip(errMsg(err))}`);
    });
  };
  // A hard link or an unsettled copy in another task's home would hold up this run's sign-in too.
  const tasks = dirname(codexHomeDir(opts.cwd));
  if (basename(tasks) === "tasks-v2") settleCodexSignIns(tasks, runLog);
  const isolation = await isolatedCodexHome(opts.cwd, env, held, runLog).catch((err) => {
    runLog(`could not check for its own home: ${clip(errMsg(err))}`);
    return { reason: "isolation_unavailable" as const };
  });
  if ("home" in isolation) {
    const executable = codexExecutable(bin);
    const start = () => runCodexServer(opts, env, executable ?? bin, codexServerArgs(opts, executable, withoutMxc), isolation.home, withoutMxc);
    let result = await start();
    if (result === "mxc_unavailable") {
      await switchToNoShell();
      result = await start();
    }
    if (result && result !== "mxc_unavailable") return result;
  } else {
    opts.onCodexFallback?.(isolation.reason);
    if (opts.resumeSession) return { ok: false, summary: "", resumeFailed: true, error: `Codex could not resume here (${isolation.reason})` };
  }

  const tmpDir = join(opts.cwd, ".scarlet");
  await mkdir(tmpDir, { recursive: true });
  const execHome = await execCodexHome(opts.cwd, env, held, runLog);
  const execEnv = execHome ? { ...stripVars(env, ["CODEX_HOME", "CODEX_SQLITE_HOME"]), CODEX_HOME: execHome } : env;

  let execStarted = false;
  const runExec = async (): Promise<RunAgentResult> => {
    const cmd = buildCodexCommand(opts, bin, tmpDir, withoutMxc);
    for (const [filePath, content] of Object.entries(cmd.files)) await writePrivateFile(filePath, content);
    const st = newCodexState();
    // Lines that weren't one JSON object: passed on as they are, and counted here for the host's log.
    let notJson = 0;
    const handle = spawnLines(cmd.file, cmd.args, {
      cwd: opts.cwd,
      env: execEnv,
      stdin: cmd.stdin,
      signal: opts.signal,
      timeoutMs: opts.timeoutMs,
      stallMs: opts.stallMs ?? DEFAULT_STALL_MS,
      log: opts.log,
      task: opts.task,
      onLine: (line) => {
        const events = parseCodexLine(line, st);
        if (events.length === 1 && events[0]!.type === "log" && events[0]!.text === line) notJson++;
        for (const ev of events) opts.onEvent(ev);
        if (st.shouldStop) {
          st.shouldStop = false;
          setTimeout(() => handle.kill(), 250).unref();
        }
      },
    });
    const outcome = await handle.done;
    if (notJson) runLog(`wrote ${notJson} output line${notJson === 1 ? "" : "s"} that weren't JSON`);

    let last = st.lastMessage;
    try {
      const fromFile = (await readFile(cmd.lastMessagePath, "utf8")).trim();
      if (fromFile) last = fromFile;
    } catch {
      /* not written */
    }
    execStarted = !!st.turnStarted;
    return codexResult(st, outcome, last, opts.model, outcome.code === 0 || st.turnCompleted);
  };

  const result = await runExec();
  if (!withoutMxc && !execStarted && !result.ok && !opts.signal?.aborted && isMxcUnavailable(result.error)) {
    await switchToNoShell();
    return runExec();
  }
  return result;
}
