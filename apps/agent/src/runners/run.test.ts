import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, readlink, realpath, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { AgentUsage } from "@scarlet/shared";
import { windowsAclShell } from "../private-files.js";
import { claudeProjectDir } from "../taskDirs.js";
import { runClaude } from "./claude.js";
import { codexHomeDir, runCodex } from "./codex.js";
import { containsOAuthToken, preserveSignIn, reportSteps, runGemini, runGeminiWithRetry } from "./gemini.js";
import { agyLogShowsNetworkError, captureLogSnapshot, GEMINI_NOT_SIGNED_IN_ERROR, GEMINI_OFFLINE_ERROR, GEMINI_SLOW_START_ERROR } from "./geminiOffline.js";
import { cacheMiss, stepsReport } from "./geminiTranscript.js";
import { runAgent, runnerFor } from "./index.js";
import type { RunAgentFn, RunAgentOptions, RunnerEvent } from "./types.js";

// A stand-in for an agent CLI: it records what it was started with, writes the lines a test gives it, and exits.
const FAKE_CLI = `#!/bin/sh
if [ "$1" = "app-server" ]; then
  printf '%s' "$CODEX_HOME" > "$FAKE_DIR/app-home"
  if [ -n "$FAKE_APP_UNSUPPORTED" ]; then exit 2; fi
  exec "$FAKE_NODE_BIN" "$FAKE_SERVER_SCRIPT" "$@"
fi
if [ "$1" = "acp" ] && [ -n "$FAKE_ACP" ]; then
  exec "$FAKE_NODE_BIN" "$FAKE_ACP_SCRIPT" "$@"
fi
printf '%s\\n' "$@" > "$FAKE_DIR/args"
printf '%s' "$CODEX_HOME" > "$FAKE_DIR/exec-home"
cat > "$FAKE_DIR/stdin"
printf '%s' "$SCARLET_SERVER" > "$FAKE_DIR/server"
printf '%s' "$MCP_TOOL_TIMEOUT" > "$FAKE_DIR/tool-timeout"
printf '%s' "$ENABLE_PROMPT_CACHING_1H" > "$FAKE_DIR/cache-1h"
prev=""
for a in "$@"; do
  if [ -n "$FAKE_NO_SANDBOX" ]; then
    case "$a" in *Bash*) echo "sandbox unavailable" >&2; exit 1 ;; esac
  fi
  if [ "$prev" = "--output-last-message" ] && [ -n "$FAKE_LAST" ]; then printf '%s' "$FAKE_LAST" > "$a"; fi
  prev="$a"
done
cat "$FAKE_DIR/out"
if [ -n "$FAKE_ERR" ]; then echo "$FAKE_ERR" >&2; fi
if [ -n "$FAKE_SLEEP" ]; then sleep "$FAKE_SLEEP"; fi
exit "\${FAKE_CODE:-0}"
`;

const FAKE_SERVER = `
const { appendFileSync, readdirSync, readFileSync, readlinkSync, writeFileSync } = require("node:fs");
const { createInterface } = require("node:readline");
const dir = process.env.FAKE_DIR;
writeFileSync(dir + "/args", process.argv.slice(2).join("\\n") + "\\n");
writeFileSync(dir + "/server", process.env.SCARLET_SERVER);
writeFileSync(dir + "/app-home-entries", JSON.stringify(readdirSync(process.env.CODEX_HOME)));
writeFileSync(dir + "/app-auth-target", readlinkSync(process.env.CODEX_HOME + "/auth.json"));
writeFileSync(dir + "/app-lock-target", readlinkSync(process.env.CODEX_HOME + "/auth.lock"));
const send = message => console.log(JSON.stringify(message));
const emit = name => process.stdout.write(readFileSync(dir + "/" + name));
createInterface({ input: process.stdin }).on("line", line => {
  appendFileSync(dir + "/stdin", line + "\\n");
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") send({ id, result: { userAgent: "fake codex" } });
  if (method === "thread/start" && process.env.FAKE_MXC) {
    if (!params.environments) return send({ id, error: { code: -32603, message: "native MXC is unavailable" } });
    if (process.env.FAKE_MXC === "reject-fallback") return send({ id, error: { code: -32603, message: "Thread rejected" } });
  }
  if (method === "thread/start") send({ id, result: { thread: { id: "t1", ephemeral: params.ephemeral }, model: params.model ?? "default-model", approvalPolicy: "never", activePermissionProfile: { id: "scarlet" } } });
  if (method === "thread/resume") send(params.threadId === "t1"
    ? { id, result: { thread: { id: "t1", ephemeral: false }, model: params.model ?? "default-model", approvalPolicy: "never", activePermissionProfile: { id: "scarlet" } } }
    : { id, error: { code: -32600, message: "no rollout found for thread id " + params.threadId } });
  if (method === "turn/start") {
    if (process.env.FAKE_APP_FAIL_START) return send({ id, error: { code: -32603, message: "Turn rejected" } });
    emit("before-start-out");
    send({ id, result: { turn: { id: "turn1", status: "inProgress" } } });
    emit("out");
  }
  if (method === "turn/interrupt") {
    send({ id, result: {} });
    emit("interrupt-out");
  }
});
`;

const FAKE_ACP = `
const { appendFileSync, mkdirSync, readFileSync, writeFileSync } = require("node:fs");
const { dirname, join } = require("node:path");
const { createInterface } = require("node:readline");
const dir = process.env.FAKE_DIR;
writeFileSync(dir + "/args", process.argv.slice(2).join("\\n") + "\\n");
writeFileSync(dir + "/tmpdir", process.env.TMPDIR ?? "");
if (process.env.FAKE_ERR) process.stderr.write(process.env.FAKE_ERR + "\\n");
if (process.env.FAKE_CODE) process.exit(Number(process.env.FAKE_CODE));
const send = message => console.log(JSON.stringify({ jsonrpc: "2.0", ...message }));
const emit = name => process.stdout.write(readFileSync(dir + "/" + name));
let promptId = null;
let prompts = 0;
let pendingReply = null;
const configOptions = [
  { id: "model", category: "model", currentValue: "gemini-2.5-pro", options: [{ value: "gemini-2.5-pro", name: "Gemini 2.5 Pro" }, { value: "gemini-2.5-flash", name: "Gemini 2.5 Flash" }] },
  { id: "thought_level", category: "thought_level", currentValue: process.env.FAKE_ACP_DEFAULT_EFFORT || "medium", options: [{ value: "low" }, { value: "medium" }, { value: "high" }] },
];
const rl = createInterface({ input: process.stdin });
rl.on("line", line => {
  appendFileSync(dir + "/stdin", line + "\\n");
  const msg = JSON.parse(line);
  const { id, method, params } = msg;
  if (!method && pendingReply && id === pendingReply.id) {
    const resume = pendingReply.resume;
    pendingReply = null;
    return resume();
  }
  // agy 1.5 says it takes the session's own system prompt (systemPrompt.append).
  if (method === "initialize") return send({ id, result: { protocolVersion: 1, agentCapabilities: process.env.FAKE_ACP_NO_PROMPT_META ? {} : { promptCapabilities: { image: true }, _meta: { antigravity: { systemPrompt: { append: true } } } } } });
  if (method === "authenticate") return send({ id, result: {} });
  if (method === "session/new" || method === "session/resume") {
    const failTimes = Number(process.env.FAKE_ACP_FAIL_AUTH_TIMES || "0");
    if (failTimes > 0) {
      const countFile = join(dir, "auth-attempts");
      let n = 0;
      try { n = Number(readFileSync(countFile, "utf8")) || 0; } catch {}
      n += 1;
      writeFileSync(countFile, String(n));
      if (n <= failTimes) {
        if (process.env.FAKE_ACP_LOG_OFFLINE_AUTH) {
          const geminiDirAt = process.argv.indexOf("--gemini-dir");
          const gDir = geminiDirAt > 0 ? process.argv[geminiDirAt + 1] : null;
          if (gDir) {
            const logDir = join(gDir, "antigravity-cli", "log");
            mkdirSync(logDir, { recursive: true });
            writeFileSync(
              join(logDir, "acp-server-" + n + ".log"),
              'W1201 browser.go:256] token refresh failed due to network error: Post "https://oauth2.googleapis.com/token": dial tcp: lookup oauth2.googleapis.com: no such host\\n',
            );
          }
        }
        return send({ id, error: { code: -32000, message: "Authentication required" } });
      }
    }
    if (method === "session/new") return send({ id, result: { sessionId: "g1", configOptions } });
    if (params.sessionId === "g1") return send({ id, result: { sessionId: "g1", configOptions } });
    return send({ id, error: { code: -32602, message: "session not found: " + params.sessionId } });
  }
  if (method === "session/set_config_option") {
    if (process.env.FAKE_ACP_FAIL_EFFORT && params?.configId === "thought_level") {
      return send({ id, error: { code: -32602, message: process.env.FAKE_ACP_FAIL_EFFORT } });
    }
    return send({ id, result: { configOptions } });
  }
  if (method === "session/prompt") {
    promptId = id;
    if (process.env.FAKE_ACP_FAIL_PROMPT) return send({ id, error: { code: -32603, message: process.env.FAKE_ACP_FAIL_PROMPT } });
    if (process.env.FAKE_ACP_SCRIPT_TURNS) {
      const turns = JSON.parse(process.env.FAKE_ACP_SCRIPT_TURNS);
      const turn = turns[prompts++] ?? {};
      const geminiDirAt = process.argv.indexOf("--gemini-dir");
      const geminiDir = geminiDirAt > 0 ? process.argv[geminiDirAt + 1] : join(process.env.HOME || process.env.USERPROFILE, ".gemini");
      const transcriptPath = join(geminiDir, "antigravity-cli", "brain", "g1", ".system_generated", "logs", "transcript.jsonl");
      mkdirSync(dirname(transcriptPath), { recursive: true });
      const steps = [...(turn.steps ?? [])];
      const runNext = () => {
        while (steps.length > 0) {
          const step = steps.shift();
          if (step.append) appendFileSync(transcriptPath, step.append);
          if (step.line) process.stdout.write(step.line + "\\n");
          if (step.waitForReplyId !== undefined) {
            pendingReply = { id: step.waitForReplyId, resume: runNext };
            return;
          }
        }
        send({ id, result: { stopReason: "end_turn", ...(turn.usage ? { usage: turn.usage } : {}) } });
      };
      return runNext();
    }
    // A turn after the first is the run carrying on: it says nothing more, unless every turn repeats the first.
    if (prompts++ === 0 || process.env.FAKE_ACP_EVERY_TURN) emit("out");
    if (process.env.FAKE_ACP_STOP_REASON) return send({ id, result: { stopReason: process.env.FAKE_ACP_STOP_REASON } });
    if (!process.env.FAKE_SLEEP) return send({ id, result: { stopReason: "end_turn" } });
  }
  if (method === "session/cancel") {
    if (promptId !== null) send({ id: promptId, result: { stopReason: "cancelled" } });
  }
});
// An agy that stays up once its input is closed, as agy can.
rl.on("close", () => process.env.FAKE_ACP_LINGER ? setInterval(() => {}, 1000) : process.exit(Number(process.env.FAKE_CODE ?? 0)));
`;

const mcp = { command: "node", args: ["/scarlet/mcp/cli.js"], env: { SCARLET_SERVER: "http://localhost:4000", SCARLET_TOKEN: "agent-token" } };

// The same stand-in in Node, installed on Windows as npm installs each CLI: a .cmd shim beside its package. The shim
// only fails. Scarlet starts the package's own entry with Node, so the request never passes through cmd.exe. As the
// shell stand-in does, it hands `acp` to the ACP stand-in, which answers each request as it comes.
const FAKE_NODE = `import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
const dir = process.env.FAKE_DIR, args = process.argv.slice(2), NL = String.fromCharCode(10);
if (args[0] === "acp" && process.env.FAKE_ACP) {
  createRequire(import.meta.url)(process.env.FAKE_ACP_SCRIPT);
} else {
writeFileSync(dir + "/args", args.map(a => a + NL).join(""));
writeFileSync(dir + "/exec-home", process.env.CODEX_HOME ?? "");
const input = [];
for await (const chunk of process.stdin) input.push(chunk);
writeFileSync(dir + "/stdin", Buffer.concat(input));
writeFileSync(dir + "/server", process.env.SCARLET_SERVER ?? "");
writeFileSync(dir + "/tool-timeout", process.env.MCP_TOOL_TIMEOUT ?? "");
writeFileSync(dir + "/cache-1h", process.env.ENABLE_PROMPT_CACHING_1H ?? "");
args.forEach((a, i) => { if (args[i - 1] === "--output-last-message" && process.env.FAKE_LAST) writeFileSync(a, process.env.FAKE_LAST); });
process.stdout.write(readFileSync(dir + "/out"));
if (process.env.FAKE_ERR) process.stderr.write(process.env.FAKE_ERR + NL);
if (process.env.FAKE_SLEEP) await new Promise(r => setTimeout(r, Number(process.env.FAKE_SLEEP) * 1000));
process.exitCode = Number(process.env.FAKE_CODE ?? 0);
}
`;
const NPM_PACKAGES = { claude: "@anthropic-ai/claude-code", codex: "@openai/codex", gemini: "@google/gemini-cli" } as const;

/**
 * Who can open a file: its permission bits on POSIX, and on Windows each access rule on it, by account, rights and
 * kind. A private file is the current user's alone.
 */
const OWNER_ONLY = process.platform === "win32" ? ["current-user:FullControl:Allow"] : ["0600"];
async function whoCanOpen(path: string): Promise<string[]> {
  if (process.platform !== "win32") return [((await stat(path)).mode & 0o777).toString(8).padStart(4, "0")];
  const script = [
    "$ErrorActionPreference='Stop'",
    "$me=[System.Security.Principal.WindowsIdentity]::GetCurrent().User",
    "$acl=[System.IO.File]::GetAccessControl($env:SCARLET_CHECKED_FILE)",
    "$acl.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier]) | ForEach-Object {" +
      " $who = if ($_.IdentityReference -eq $me) { 'current-user' } else { $_.IdentityReference.Value };" +
      " $who + ':' + $_.FileSystemRights + ':' + $_.AccessControlType }",
  ].join(";");
  const shell = windowsAclShell();
  const { stdout } = await promisify(execFile)(shell.executable, ["-NoProfile", "-NonInteractive", "-Command", script], {
    windowsHide: true, env: { ...shell.env, SCARLET_CHECKED_FILE: path },
  });
  return stdout.split(/\r?\n/).filter(Boolean);
}

let root: string;
let bin: string;
let fakeServer: string;
let fakeAcp: string;
const bins = new Map<unknown, string>();
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "scarlet-run-"));
  bin = join(root, "fake-cli");
  await writeFile(bin, FAKE_CLI);
  await chmod(bin, 0o755);
  fakeServer = join(root, "fake-server.cjs");
  await writeFile(fakeServer, FAKE_SERVER);
  fakeAcp = join(root, "fake-acp.cjs");
  await writeFile(fakeAcp, FAKE_ACP);
  if (process.platform === "win32") {
    for (const [name, pkg] of Object.entries(NPM_PACKAGES)) {
      const dir = join(root, "npm", "node_modules", ...pkg.split("/"));
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "package.json"), JSON.stringify({ name: pkg, bin: { [name]: "cli.mjs" } }));
      await writeFile(join(dir, "cli.mjs"), FAKE_NODE);
      await writeFile(join(root, "npm", `${name}.cmd`), "@echo off\r\nexit /b 1\r\n");
    }
    bins.set(runClaude, join(root, "npm", "claude.cmd")).set(runCodex, join(root, "npm", "codex.cmd")).set(runGemini, join(root, "npm", "gemini.cmd"));
  }
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

interface Fake {
  lines?: string[];
  code?: number;
  stderr?: string;
  /** Seconds the CLI stays alive after writing its lines. */
  sleep?: number;
  /** What Codex writes to its --output-last-message file. */
  last?: string;
  appServer?: true | "unsupported" | "reject-turn";
  acp?: true | { failPrompt?: string; stopReason?: string; everyTurn?: true };
  beforeStartResponse?: string[];
  afterInterrupt?: string[];
}

let seq = 0;
async function run(runner: RunAgentFn, fake: Fake, opts: Partial<RunAgentOptions> = {}) {
  const dir = join(root, `run-${++seq}`);
  const cwd = join(dir, "cwd");
  const codexHome = join(dir, "codex-home");
  await mkdir(cwd, { recursive: true });
  await mkdir(codexHome);
  await writeFile(join(dir, "out"), (fake.lines ?? []).map((line) => `${line}\n`).join(""));
  await writeFile(join(dir, "before-start-out"), (fake.beforeStartResponse ?? []).map((line) => `${line}\n`).join(""));
  await writeFile(join(dir, "interrupt-out"), (fake.afterInterrupt ?? []).map((line) => `${line}\n`).join(""));
  if (fake.appServer) {
    await writeFile(join(codexHome, "auth.json"), "fake credentials", { mode: 0o600 });
    await writeFile(join(codexHome, "config.toml"), "[mcp_servers.unrelated]\ncommand = 'unrelated'\n");
  }
  const events: RunnerEvent[] = [];
  const result = await runner({
    agent: "claude",
    systemPrompt: "SYS",
    instruction: "Make the first cut",
    cwd,
    mcp,
    bin: bins.get(runner) ?? bin,
    onEvent: (ev) => events.push(ev),
    ...opts,
    env: {
      PATH: process.env.PATH,
      // Away from the real home, whose saved Google sign-in a Gemini run would copy.
      HOME: dir,
      CODEX_HOME: codexHome,
      FAKE_DIR: dir,
      FAKE_SERVER_SCRIPT: fakeServer,
      FAKE_ACP_SCRIPT: fakeAcp,
      ...(fake.acp ? { FAKE_ACP: "1" } : {}),
      ...(typeof fake.acp === "object" && fake.acp.failPrompt ? { FAKE_ACP_FAIL_PROMPT: fake.acp.failPrompt } : {}),
      ...(typeof fake.acp === "object" && fake.acp.stopReason ? { FAKE_ACP_STOP_REASON: fake.acp.stopReason } : {}),
      ...(typeof fake.acp === "object" && fake.acp.everyTurn ? { FAKE_ACP_EVERY_TURN: "1" } : {}),
      ...(fake.appServer === "unsupported" ? { FAKE_APP_UNSUPPORTED: "1" } : {}),
      ...(fake.appServer === "reject-turn" ? { FAKE_APP_FAIL_START: "1" } : {}),
      FAKE_NODE_BIN: process.execPath,
      ...(fake.code === undefined ? {} : { FAKE_CODE: String(fake.code) }),
      ...(fake.stderr ? { FAKE_ERR: fake.stderr } : {}),
      ...(fake.sleep ? { FAKE_SLEEP: String(fake.sleep) } : {}),
    ...(fake.last ? { FAKE_LAST: fake.last } : {}),
    ...opts.env,
    },
  });
  const read = (name: string) => readFile(join(dir, name), "utf8");
  return { result, events, cwd, read, args: async () => (await read("args")).split("\n").slice(0, -1), stdin: () => read("stdin"), server: () => read("server") };
}

const claudeInit = '{"type":"system","subtype":"init","session_id":"s1","model":"claude-opus-4-1","mcp_servers":[{"name":"scarlet","status":"connected"}]}';
const claudeText = (id: string, text: string) => JSON.stringify({ type: "assistant", message: { id, content: [{ type: "text", text }], usage: { input_tokens: 3, output_tokens: 7 } } });
const claudeQuestion = [
  '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"q1","name":"mcp__scarlet__task_question","input":{"text":"Keep the cold open?"}}]}}',
  '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"q1","content":"Question posted"}]}}',
];

describe("runClaude", { timeout: 20_000 }, () => {
  it.each([undefined, "bmV3"])("uses the no-shell prompt's picture on retry (%s)", async promptJpeg => {
    const promptWithoutShell = vi.fn(async () => ({ systemPrompt: "Changed", instruction: "Current cut", ...(promptJpeg && { promptJpeg }) }));
    const { result, args, stdin } = await run(runClaude, { lines: [claudeInit, claudeText("m1", "Done")] }, {
      workspace: { readDirs: [] }, promptJpeg: "b2xk", promptWithoutShell, env: { FAKE_NO_SANDBOX: "1" },
    });
    expect(result.ok).toBe(true);
    expect(promptWithoutShell).toHaveBeenCalledOnce();
    if (promptJpeg) {
      expect(JSON.parse(await stdin()).message.content).toEqual([
        { type: "text", text: "Current cut" },
        { type: "image", source: { type: "base64", media_type: "image/jpeg", data: promptJpeg } },
      ]);
    } else {
      expect(await args()).not.toContain("--input-format");
      expect(await stdin()).toBe("Current cut");
    }
  });

  it("writes its private control files, sends the request on stdin and reports the result with its session and tokens", async () => {
    const { result, events, cwd, args, stdin } = await run(runClaude, {
      lines: [
        claudeInit,
        claudeText("m1", "Reading the transcript."),
        '{"type":"result","subtype":"success","is_error":false,"result":"Proposed chg_1.","usage":{"input_tokens":4,"cache_read_input_tokens":300,"output_tokens":12}}',
      ],
    }, { model: "opus" });
    expect(result).toEqual({
      ok: true, summary: "Proposed chg_1.", error: undefined, exitCode: 0, resumeFailed: undefined, sessionId: "s1",
      usage: { model: "claude-opus-4-1", inputTokens: 4, outputTokens: 12, cacheReadTokens: 300, cacheWriteTokens: 0, reasoningTokens: 0 },
    });
    expect(events.map((e) => e.type)).toEqual(["log", "log", "result", "log"]);
    expect(events.at(-1)?.data).toMatchObject({ kind: "usage_steps", steps: 1, misses: [] });
    expect(await stdin()).toBe("Make the first cut");
    expect(await args()).toEqual(expect.arrayContaining(["-p", "--model", "opus", "--mcp-config", join(cwd, ".scarlet", "mcp.json")]));
    expect(await args()).not.toContain("Make the first cut");
    expect(await readFile(join(cwd, ".scarlet", "system.md"), "utf8")).toBe("SYS");
    // The MCP config holds the engine token.
    expect(JSON.parse(await readFile(join(cwd, ".scarlet", "mcp.json"), "utf8")).mcpServers.scarlet.env.SCARLET_TOKEN).toBe("agent-token");
    expect(await whoCanOpen(join(cwd, ".scarlet", "mcp.json"))).toEqual(OWNER_ONLY);
  });

  it("takes the last messages as the summary and their tokens as the usage when the CLI exits cleanly without a result line", async () => {
    const { result } = await run(runClaude, { lines: [claudeInit, claudeText("m1", "Cut the pause."), claudeText("m1", "Cut the pause."), claudeText("m2", "Tightened the intro.")] });
    expect(result).toMatchObject({ ok: true, summary: "Cut the pause.\nCut the pause.\nTightened the intro.", sessionId: "s1" });
    // The same API message can arrive twice; it counts once.
    expect(result.usage).toMatchObject({ inputTokens: 6, outputTokens: 14 });
  });

  it("fails with the CLI's own error when the result says so, even on exit code 0", async () => {
    const { result, events } = await run(runClaude, { lines: [claudeInit, '{"type":"result","subtype":"error_max_turns","is_error":true,"result":""}'] });
    expect(result).toMatchObject({ ok: false, summary: "error_max_turns", error: "error_max_turns", exitCode: 0 });
    expect(result.resumeFailed).toBeUndefined();
    expect(events.at(-1)).toMatchObject({ type: "error", text: "error_max_turns" });
  });

  it("fails with the exit code and the end of stderr when the CLI dies without a result", async () => {
    const { result } = await run(runClaude, { lines: ["warming up"], code: 3, stderr: "Sandbox unavailable" });
    expect(result).toMatchObject({ ok: false, summary: "", error: "claude exited with code 3: Sandbox unavailable", exitCode: 3 });
    expect(result.sessionId).toBeUndefined();
  });

  it("reports a resume that found no session as resumeFailed, and keeps its error out of the task log", async () => {
    const gone = '{"type":"result","subtype":"error_during_execution","is_error":true,"num_turns":0,"errors":["No conversation found with session ID: gone"]}';
    const { result, events, args } = await run(runClaude, { lines: [gone], code: 1 }, { resumeSession: "gone" });
    expect(result).toMatchObject({ ok: false, resumeFailed: true, error: "No conversation found with session ID: gone" });
    expect(result.sessionId).toBeUndefined();
    expect(events).toEqual([]);
    expect(await args()).toEqual(expect.arrayContaining(["--resume", "gone"]));
  });

  it("does not start over when Claude rejects the sign-in before a resumed session opens", async () => {
    const error = "Not logged in · Please run /login";
    const denied = JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, num_turns: 0, errors: [error] });
    const { result } = await run(runClaude, { lines: [denied], code: 1 }, { resumeSession: "s9" });
    expect(result).toMatchObject({ ok: false, error });
    expect(result.resumeFailed).toBeUndefined();
  });

  it("keeps the resumed session id when the CLI carries on without announcing one, and shows its errors", async () => {
    const { result, events } = await run(runClaude, {
      lines: [claudeText("m1", "Carrying on."), '{"type":"result","subtype":"error_during_execution","is_error":true,"result":"Rate limited"}'],
      code: 1,
    }, { resumeSession: "s9" });
    expect(result).toMatchObject({ ok: false, error: "Rate limited", sessionId: "s9" });
    expect(result.resumeFailed).toBeUndefined();
    expect(events.map((e) => e.type)).toEqual(["log", "error", "log"]);
    expect(events.at(-1)?.data).toMatchObject({ kind: "usage_steps", steps: 1 });
  });

  it("sets ENABLE_PROMPT_CACHING_1H only on first-party extended-TTL runs and reports cache misses in usage_steps", async () => {
    const msg = (id: string, input: number, cacheRead: number, cacheWrite: number) => JSON.stringify({
      type: "assistant",
      message: {
        id, model: "claude-opus-4-6",
        usage: { input_tokens: input, cache_read_input_tokens: cacheRead, cache_creation_input_tokens: cacheWrite, output_tokens: 10 },
        content: [{ type: "text", text: `step ${id}` }],
      },
    });
    const okResult = '{"type":"result","subtype":"success","is_error":false,"result":"Done."}';
    const logs: string[] = [];
    const withTtl = await run(runClaude, {
      lines: [
        claudeInit,
        msg("m1", 100, 0, 20000),
        msg("m2", 50, 20100, 2000),
        // Sharp cache-read drop (>20k previous context, <50% hit) flags a cache miss.
        msg("m3", 500, 1000, 21000),
        okResult,
      ],
    }, { extendedCacheTtl: true, log: line => logs.push(line) });
    expect(withTtl.result.ok).toBe(true);
    const stepsEvent = withTtl.events.find(e => e.data?.kind === "usage_steps");
    expect(stepsEvent?.data).toMatchObject({ kind: "usage_steps", steps: 3, peakContext: 22500, misses: [expect.objectContaining({ step: 3, cached: 1000 })] });
    expect(logs.some(l => l.includes("1 cache miss"))).toBe(true);

    expect(await withTtl.read("cache-1h")).toBe("1");

    // Check env propagation for 1h cache TTL across eligible and ineligible runs.
    const probe = async (extra: Partial<RunAgentOptions>) => {
      const r = await run(runClaude, { lines: [claudeInit, okResult] }, extra);
      expect(r.result.ok).toBe(true);
      return r.read("cache-1h");
    };
    expect(await probe({ extendedCacheTtl: false })).toBe("");
    expect(await probe({ extendedCacheTtl: true, settingsEnv: { ANTHROPIC_BASE_URL: "https://proxy.example" } })).toBe("");
    expect(await probe({ extendedCacheTtl: true, env: { DISABLE_PROMPT_CACHING: "1" } })).toBe("");
  });

  // The counts are those of runs of claude 2.1.345, which prints a message as it begins and saves it as it ended.
  it("counts a stopped run from the session Claude Code saved", async () => {
    /** A message with its input, output, cache read and cache write tokens. */
    const message = (id: string, [input, output, read, write]: number[], helper: string | null = null) => JSON.stringify({
      type: "assistant", parent_tool_use_id: helper, message: { id, model: "sample-model", content: [{ type: "text", text: id }],
        usage: { input_tokens: input, output_tokens: output, cache_read_input_tokens: read, cache_creation_input_tokens: write } },
    });
    /**
     * A run of a Claude Code that prints `lines` and stays, until its question or the editor's Stop at "stop here".
     * `saved` is the session it leaves: files by their path in the run's project folder.
     */
    const stoppedRun = async (lines: string[], saved: Record<string, string>) => {
      const dir = await mkdtemp(join(root, "session-"));
      const [cwd, config] = [join(dir, "task"), join(dir, "claude")];
      await mkdir(cwd);
      const project = claudeProjectDir(await realpath(cwd), config)!;
      for (const [name, text] of Object.entries(saved)) {
        await mkdir(dirname(join(project, name)), { recursive: true });
        await writeFile(join(project, name), text);
      }
      const stop = new AbortController();
      const { result } = await run(runClaude, { lines: [claudeInit, ...lines], sleep: 30 }, {
        cwd, env: { CLAUDE_CONFIG_DIR: config }, signal: stop.signal,
        // Just after the line, once the stand-in has started its sleep.
        onEvent: (ev) => { if (ev.text === "stop here") setTimeout(() => stop.abort(), 100); },
      });
      const { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens } = result.usage!;
      return { question: result.question, aborted: result.aborted, counts: [inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens] };
    };

    const ask = [
      message("m1", [2000, 3, 0, 10000]), message("m2", [300, 3, 10000, 2000]), message("m3", [300, 3, 12000, 6500]),
      JSON.stringify({ type: "assistant", message: { id: "m3", content: [{ type: "tool_use", id: "q1", name: "mcp__scarlet__task_question", input: { text: "Which take?" } }],
        usage: { input_tokens: 300, output_tokens: 3, cache_read_input_tokens: 12000, cache_creation_input_tokens: 6500 } } }),
      JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "q1", content: "Question posted" }] } }),
    ];
    // The session also holds the run before this one, and its last line was cut short.
    const saved = [message("before", [9000, 9000, 9000, 9000]), message("m1", [2000, 1200, 0, 10000]), message("m2", [300, 6000, 10000, 2000]),
      message("m3", [300, 9000, 12000, 6500]), message("m3", [300, 9000, 12000, 6500]), '{"type":"assistant","message":{"id":"m3","us'].join("\n");
    expect(await stoppedRun(ask, { "s1.jsonl": saved })).toEqual({ question: "Which take?", counts: [2600, 16200, 22000, 18500] });
    // Nothing saved: what was printed counts.
    expect(await stoppedRun(ask, {})).toEqual({ question: "Which take?", counts: [2600, 9, 22000, 18500] });

    // Stopped by the editor in its second turn. The first one's result line has its messages, saved as they are too,
    // and a helper's are saved in a file of its own.
    const turn = { inputTokens: 2300, outputTokens: 7000, cacheReadInputTokens: 10000, cacheCreationInputTokens: 13000 };
    expect(await stoppedRun([
      message("m1", [2000, 3, 0, 10000]), message("m2", [300, 3, 10000, 3000]),
      JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "Done.", model_usage_since_last_result: { "sample-model": turn },
        usage: { input_tokens: 2300, output_tokens: 7000, cache_read_input_tokens: 10000, cache_creation_input_tokens: 13000 } }),
      message("h1", [1000, 3, 0, 4000], "t1"), message("stop here", [300, 3, 13000, 500]),
    ], {
      "s1.jsonl": [message("m1", [2000, 3000, 0, 10000]), message("m2", [300, 4000, 10000, 3000]), message("stop here", [300, 700, 13000, 500])].join("\n"),
      "s1/subagents/agent-1.jsonl": message("h1", [1000, 2500, 0, 4000]),
      "s1/subagents/agent-1.meta.json": "{}",
    })).toEqual({ aborted: true, counts: [3600, 10200, 23000, 17500] });
  });

  it("stops the CLI once its question is posted and reports the question, not a failure", async () => {
    const started = Date.now();
    const { result, events } = await run(runClaude, { lines: [claudeInit, ...claudeQuestion], sleep: 30 });
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(result).toMatchObject({ ok: true, question: "Keep the cold open?", questionPosted: true, sessionId: "s1" });
    expect(events.map((e) => e.type)).toEqual(["log", "question"]);
  });

  it("carries on after a question Scarlet refused, and asks the editor nothing", async () => {
    const ask = (id: string, input: object) => JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id, name: "mcp__scarlet__task_question", input }] } });
    const refuse = (id: string, why: string) => JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, is_error: true, content: why }] } });
    // Refused for its shape: the editor never sees the call's arguments, and the model finishes the edit.
    const shape = await run(runClaude, { lines: [claudeInit, ask("q1", { text: "Keep the cold open?", options: "yes" }), refuse("q1", "options: Expected array"),
      '{"type":"result","subtype":"success","is_error":false,"result":"Kept the cold open."}'] });
    expect(shape.result).toMatchObject({ ok: true, summary: "Kept the cold open.", exitCode: 0 });
    expect(shape.result.question).toBeUndefined();
    // A call with no words isn't a question at all: the CLI isn't stopped for it, and carries on to its own end.
    const empty = await run(runClaude, { lines: [claudeInit, ask("q2", { text: "" }), refuse("q2", "text: Required")], sleep: 1 });
    expect(empty.result).toMatchObject({ ok: true, exitCode: 0 });
    expect(empty.result.question).toBeUndefined();
  });

  it("reports the run's tokens as they grow, and the result's totals at the end", async () => {
    const snapshots: AgentUsage[] = [];
    const { result } = await run(runClaude, {
      lines: [claudeInit, claudeText("m1", "Reading."), claudeText("m1", "Reading."), claudeText("m2", "Cutting."),
        '{"type":"result","subtype":"success","is_error":false,"result":"Done.","usage":{"input_tokens":9,"output_tokens":20,"cache_read_input_tokens":300}}'],
    }, { onUsage: (usage) => snapshots.push(usage) });
    // One API message seen twice counts once; nothing is sent again until the count changes.
    expect(snapshots.map((u) => [u.inputTokens, u.outputTokens, u.cacheReadTokens])).toEqual([[3, 7, 0], [6, 14, 0], [9, 20, 300]]);
    expect(snapshots.at(-1)).toEqual(result.usage);
  });

  it("gives Claude Code the tool deadline Scarlet's waits assume, or the user's own when it is longer", async () => {
    const result = '{"type":"result","subtype":"success","is_error":false,"result":"Done."}';
    for (const [theirs, given] of [[undefined, "300000"], ["60000", "300000"], ["soon", "300000"], ["900000", "900000"]] as const) {
      const { read } = await run(runClaude, { lines: [claudeInit, result] }, { env: theirs ? { MCP_TOOL_TIMEOUT: theirs } : {} });
      expect(await read("tool-timeout")).toBe(given);
    }
  });

  const mcpFailed = "Scarlet's MCP server failed to start, so Claude Code had no editing tools.";
  // Recorded from claude 2.1.325: the server failed, and Claude answered without tools and called it a success.
  const failed = '{"type":"system","subtype":"init","session_id":"s1","model":"claude-opus-4-1","mcp_servers":[{"name":"scarlet","status":"failed","source":"dynamic"}]}';
  const success = '{"type":"result","subtype":"success","is_error":false,"result":"I can\'t reach the project\'s tools."}';

  it("fails a run whose Scarlet MCP server failed to start, even when the CLI reports success", async () => {
    const { result, events } = await run(runClaude, { lines: [failed, success] });
    expect(result).toMatchObject({ ok: false, error: mcpFailed, summary: "I can't reach the project's tools.", exitCode: 0, sessionId: "s1" });
    expect(result).not.toHaveProperty("aborted");
    expect(result.resumeFailed).toBeUndefined();
    expect(events[1]).toMatchObject({ type: "error", text: "Scarlet MCP server status: failed" });
  });

  it("stops the CLI when its Scarlet MCP server failed to start instead of letting it write without tools", async () => {
    // Nothing useful can follow, so the CLI is stopped instead of left to write for minutes.
    const started = Date.now();
    const stopped = await run(runClaude, { lines: [failed, claudeText("m1", "Writing it all out.")], sleep: 30 });
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(stopped.result).toMatchObject({ ok: false, error: mcpFailed });
    expect(stopped.result).not.toHaveProperty("aborted");
    expect(stopped.result).not.toHaveProperty("timedOut");
  });

  it("reports the Scarlet MCP server failure as the cause, whatever the CLI made of it afterwards", async () => {
    expect((await run(runClaude, { lines: [failed, '{"type":"result","subtype":"error_max_turns","is_error":true,"result":"Ran out of turns."}'] })).result.error).toBe(mcpFailed);
    expect((await run(runClaude, { lines: [failed], code: 3 })).result.error).toBe(mcpFailed);
  });

  it("fails a resumed session whose Scarlet MCP server failed to start without reporting resumeFailed", async () => {
    const resumed = await run(runClaude, { lines: [failed, success] }, { resumeSession: "s1" });
    expect(resumed.result).toMatchObject({ ok: false, error: mcpFailed, sessionId: "s1" });
    expect(resumed.result.resumeFailed).toBeUndefined();
  });

  it("keeps a posted question or a host cancellation even when the Scarlet MCP server failed to start", async () => {
    expect((await run(runClaude, { lines: [failed, ...claudeQuestion], sleep: 30 })).result).toMatchObject({ ok: true, question: "Keep the cold open?", questionPosted: true });
    // The cancel lands just after the first line, before the stop, once the stand-in has started its sleep: a group
    // kill sent while the shell is still forking can miss the new process, which then holds the output open.
    const controller = new AbortController();
    const cancelled = await run(runClaude, { lines: [failed], sleep: 30 }, { signal: controller.signal, onEvent: () => setTimeout(() => controller.abort(), 100) });
    expect(cancelled.result).toMatchObject({ ok: false, error: "cancelled", aborted: true });
  });

  it("only fails the run for a failed Scarlet MCP server, not one that is connected, pending, or omitted", async () => {
    const noChange = '{"type":"result","subtype":"success","is_error":false,"result":"Nothing to change."}';
    for (const status of ["connected", "pending", undefined]) {
      const init = JSON.stringify({ type: "system", subtype: "init", session_id: "s1", mcp_servers: status ? [{ name: "scarlet", status }] : [] });
      expect((await run(runClaude, { lines: [init, noChange] })).result, String(status)).toMatchObject({ ok: true, error: undefined, summary: "Nothing to change." });
    }
  });

  it("tells a run that went silent from one at its time cap and one the host cancelled", async () => {
    const stalled = await run(runClaude, { lines: [claudeInit, claudeText("m1", "Reading.")], sleep: 30 }, { stallMs: 1500 });
    expect(stalled.result).toMatchObject({ ok: false, error: "stalled", timedOut: true, stalled: true, summary: "Reading.", sessionId: "s1" });
    // What it used before it was stopped is still reported.
    expect(stalled.result.usage).toMatchObject({ inputTokens: 3, outputTokens: 7 });

    const capped = await run(runClaude, { lines: [claudeInit], sleep: 30 }, { timeoutMs: 300 });
    expect(capped.result).toMatchObject({ ok: false, error: "timed out", timedOut: true, stalled: false });

    const controller = new AbortController();
    setTimeout(() => controller.abort(), 300);
    const cancelled = await run(runClaude, { lines: [claudeInit], sleep: 30 }, { signal: controller.signal });
    expect(cancelled.result).toMatchObject({ ok: false, error: "cancelled", aborted: true });
    expect(cancelled.result.timedOut).toBeUndefined();
  });

  // Claude Code waits for a command it left running about as long as a run may stay silent. That wait gets to end first,
  // and when it doesn't, the answer it gave still stands.
  it("keeps the answer of a run that fell silent after giving it", async () => {
    const done = '{"type":"result","subtype":"success","is_error":false,"result":"Tightened the intro."}';
    const silent = async (lines: string[]) => {
      const log: string[] = [];
      let spoke = performance.now();
      const { result } = await run(runClaude, { lines, sleep: 30 }, { stallMs: 5000, log: (line) => log.push(line), onEvent: (ev) => { if (ev.type === "result") spoke = performance.now(); } });
      return { result, log: log.join("\n"), waited: performance.now() - spoke };
    };
    const [answered, working] = await Promise.all([
      silent([claudeInit, claudeText("m1", "Reading."), done]), silent([claudeInit, done, claudeInit, claudeText("m2", "Checking the render.")]),
    ]);
    expect(answered.result).toMatchObject({ ok: true, error: undefined, summary: "Tightened the intro." });
    expect(answered.result).not.toHaveProperty("timedOut");
    expect(answered.waited).toBeGreaterThanOrEqual(6000);
    // A turn begun since then is work under way again.
    expect(working.result).toMatchObject({ ok: false, error: "stalled", stalled: true });
    // The log gives the silence each was allowed.
    expect(answered.log).toContain("wrote nothing for 6s and was stopped after");
    expect(working.log).toContain("wrote nothing for 5s and was stopped after");
  });

  it("never discovers a harness in the media launcher directory", async () => {
    const cwd = await mkdtemp(join(root, "empty-path-"));
    const binDir = await mkdtemp(join(root, "media-"));
    for (const [agent, name] of [["claude", "claude"], ["codex", "codex"], ["gemini", "agy"]] as const) {
      await writeFile(join(binDir, process.platform === "win32" ? name + ".exe" : name), "inert", { mode: 0o755 });
      await expect(runAgent({ agent, systemPrompt: "SYS", instruction: "x", cwd, mcp, onEvent: () => {},
        env: { PATH: cwd }, workspace: { binDir, readDirs: [binDir] } })).rejects.toThrow(`${name} CLI not found on PATH`);
    }
  });

  it("refuses to start when the CLI is not installed", async () => {
    const empty = await mkdtemp(join(root, "empty-path-"));
    await expect(runClaude({ agent: "claude", systemPrompt: "SYS", instruction: "x", cwd: empty, mcp, onEvent: () => {}, env: { PATH: empty } }))
      .rejects.toThrow("claude CLI not found on PATH");
  });
});

describe.skipIf(process.platform === "win32")("runCodex App Server", { timeout: 20_000 }, () => {
  const message = (text: string) => JSON.stringify({ type: "item.completed", item: { id: "i1", type: "agent_message", text } });
  const completed = '{"type":"turn.completed","usage":{"input_tokens":10,"cached_input_tokens":4,"output_tokens":5}}';
  const notification = (method: string, params: object = {}) => JSON.stringify({ method, params: { threadId: "t1", turnId: "turn1", ...params } });
  const count = (inputTokens: number, route?: object) => notification("thread/tokenUsage/updated", {
    tokenUsage: { total: { inputTokens, cachedInputTokens: 4, cacheWriteInputTokens: 2, outputTokens: 5, reasoningOutputTokens: 1 },
      last: { inputTokens: 1, outputTokens: 1 } }, ...route,
  });

  it("shows cumulative App Server counts during an edit and keeps the final total", async () => {
    const snapshots: AgentUsage[] = [];
    const observed: (number | string)[] = [];
    const { result, args, stdin, server, cwd, read } = await run(runCodex, {
      appServer: true,
      beforeStartResponse: [count(888, { turnId: "other" }), count(10)],
      lines: [
        count(10), count(999, { threadId: "other" }), count(999, { turnId: "other" }),
        notification("item/started", { item: { type: "mcpToolCall", id: "mcp1", server: "scarlet", tool: "transcript_get" } }),
        notification("turn/plan/updated", { plan: [{ step: "Read the transcript", status: "inProgress" }] }),
        count(20), notification("item/completed", { item: { type: "agentMessage", id: "msg1", phase: "final_answer", text: "Cut the pause." } }),
        notification("item/completed", { item: { type: "agentMessage", id: "msg2", phase: "commentary", text: "Saving." } }),
        notification("turn/completed", { turn: { id: "turn1", status: "completed" } }),
      ],
    }, { model: "gpt-5", serviceTier: "fast", plan: true, promptJpeg: "b3BlbmluZw==", onUsage(usage) { snapshots.push(usage); observed.push(usage.inputTokens); },
      onEvent(event) { observed.push(event.type); } });
    expect(observed).toEqual(["log", 4, "tool", "plan", 14, "log", "log", "result", "log"]);
    expect(snapshots).toEqual([4, 14].map(inputTokens => ({ model: "gpt-5", inputTokens, cacheReadTokens: 4, cacheWriteTokens: 2,
      outputTokens: 5, reasoningTokens: 1 })));
    expect(result).toMatchObject({ ok: true, summary: "Cut the pause.", exitCode: 0, usage: snapshots[1] });
    // App Server sends systemPrompt via developerInstructions with project_doc_max_bytes=0 instead of AGENTS.md.
    await expect(stat(join(cwd, "AGENTS.md"))).rejects.toThrow();
    const requests = (await stdin()).trim().split("\n").map(line => JSON.parse(line));
    expect(requests.map(r => r.method)).toEqual(["initialize", "initialized", "thread/start", "turn/start"]);
    expect(requests[0].params.capabilities).toEqual({ experimentalApi: true, requestAttestation: false });
    expect(requests[2].params).toEqual({ ephemeral: false, model: "gpt-5", serviceTier: "fast", developerInstructions: "SYS" });
    expect(result.sessionId).toBe("t1");
    expect(requests[3].params).toEqual({ threadId: "t1", input: [
      { type: "text", text: "Make the first cut", text_elements: [] }, { type: "image", url: "data:image/jpeg;base64,b3BlbmluZw==" },
    ] });
    expect(await server()).toBe("http://localhost:4000");
    expect(await args()).toEqual(expect.arrayContaining(["app-server", "project_root_markers=[]", "project_doc_max_bytes=0", "tools.update_plan.enabled=true", 'default_permissions="scarlet"']));
    expect((await args()).join("\n")).not.toContain("agent-token");
    expect(JSON.parse(await read("app-home-entries"))).toEqual(["auth.json", "auth.lock"]);
    expect(await read("app-auth-target")).toMatch(/\/codex-home\/auth\.json$/);
    expect(await read("app-lock-target")).toMatch(/\/codex-home\/auth\.lock$/);
    expect(await read("app-home")).not.toBe(join(cwd, "..", "codex-home"));
    // The run's Codex home is beside its folder, outside what the agent may write, and stays for a resume.
    expect(await read("app-home")).toBe(codexHomeDir(cwd));
    expect((await stat(codexHomeDir(cwd))).isDirectory()).toBe(true);
  });

  it("resumes the thread a run left, and asks for a fresh run when Codex no longer has it", async () => {
    const { result, stdin } = await run(runCodex, { appServer: true, lines: [
      notification("item/completed", { item: { type: "agentMessage", id: "msg1", phase: "final_answer", text: "Kept the take." } }),
      notification("turn/completed", { turn: { id: "turn1", status: "completed" } }),
    ] }, { resumeSession: "t1", instruction: 'The editor answered: "keep it"' });
    expect(result).toMatchObject({ ok: true, summary: "Kept the take.", sessionId: "t1" });
    const requests = (await stdin()).trim().split("\n").map(line => JSON.parse(line));
    expect(requests.map(r => r.method)).toEqual(["initialize", "initialized", "thread/resume", "turn/start"]);
    expect(requests[2].params).toMatchObject({ threadId: "t1" });
    expect(requests[2].params.developerInstructions).toBeUndefined();
    const fallback = vi.fn();
    const gone = await run(runCodex, { appServer: true }, { resumeSession: "t0", onCodexFallback: fallback });
    // Nothing ran, and no `codex exec` fallback, which keeps no thread: the host starts afresh.
    expect(gone.result).toMatchObject({ ok: false, resumeFailed: true });
    expect(fallback).toHaveBeenCalledWith("thread_resume_failed");
  });

  it("counts only this run's tokens on a resumed thread, whether or not Codex carries the thread's total over", async () => {
    const usage = (total: [number, number], last: [number, number]) => notification("thread/tokenUsage/updated", {
      tokenUsage: { total: { inputTokens: total[0], outputTokens: total[1] }, last: { inputTokens: last[0], outputTokens: last[1] } } });
    const finish = notification("turn/completed", { turn: { id: "turn1", status: "completed" } });
    const counts = async (lines: string[]) => {
      const seen: number[][] = [];
      const { result } = await run(runCodex, { appServer: true, lines: [...lines, finish] }, { resumeSession: "t1", onUsage: (u) => seen.push([u.inputTokens, u.outputTokens]) });
      return { seen, total: [result.usage?.inputTokens, result.usage?.outputTokens] };
    };
    // The thread had counted 1,000 and 100 before: the engine already has those from the attempt that made them.
    expect(await counts([usage([1010, 105], [10, 5]), usage([1030, 112], [20, 7])])).toEqual({ seen: [[10, 5], [30, 12]], total: [30, 12] });
    // A Codex that starts a resumed thread's count afresh needs nothing taken off.
    expect(await counts([usage([10, 5], [10, 5]), usage([30, 12], [20, 7])])).toEqual({ seen: [[10, 5], [30, 12]], total: [30, 12] });
  });

  // An account can have a limit of its own for one model, and Codex sends notices of that one in any run.
  it("takes live limits only from the account's main limit", async () => {
    const limit = (usedPercent: number, limitId?: string) =>
      notification("account/rateLimits/updated", { rateLimits: { limitId, primary: { usedPercent, windowDurationMins: 300 } } });
    const left: number[] = [];
    await run(runCodex, { appServer: true, lines: [
      limit(80, "codex"), limit(0, "codex_sample"),
      // An older Codex names none.
      limit(85), notification("turn/completed", { turn: { id: "turn1", status: "completed" } }),
    ] }, { onQuota: (quota) => left.push(quota.buckets[0]!.remainingPercent) });
    expect(left).toEqual([20, 15]);
  });

  it("drains the usage reported when an edit stops for a question", async () => {
    const question = { type: "mcpToolCall", id: "q1", server: "scarlet", tool: "task_question", arguments: { text: "Keep it?" } };
    const { result, stdin } = await run(runCodex, {
      appServer: true,
      lines: [notification("item/started", { item: question }), notification("item/completed", { item: { ...question, status: "completed" } })],
      afterInterrupt: [count(10), notification("turn/completed", { turn: { id: "turn1", status: "interrupted" } })],
    });
    expect(result).toMatchObject({ ok: true, question: "Keep it?", questionPosted: true, usage: { inputTokens: 4, model: "default-model" } });
    expect(await stdin()).toContain('"method":"turn/interrupt"');
  });

  it("carries on after a question Scarlet refused, without interrupting the turn", async () => {
    const question = { type: "mcpToolCall", id: "q1", server: "scarlet", tool: "task_question", arguments: { text: "Keep it?", options: "yes" } };
    const { result, stdin } = await run(runCodex, {
      appServer: true,
      lines: [notification("item/started", { item: question }), notification("item/completed", { item: { ...question, status: "failed", error: { message: "options: Expected array" } } }),
        notification("item/completed", { item: { type: "agentMessage", id: "msg1", phase: "final_answer", text: "Kept it." } }),
        notification("turn/completed", { turn: { id: "turn1", status: "completed" } })],
    });
    expect(result).toMatchObject({ ok: true, summary: "Kept it." });
    expect(result.question).toBeUndefined();
    expect(await stdin()).not.toContain('"method":"turn/interrupt"');
  });

  it("ends on the first rejected sign-in instead of waiting out Codex's retries, and rides out a dropped stream", async () => {
    // App Server names the retry in `message` and the reason for it in `additionalDetails`.
    const retry = (reason: string) => notification("error", { willRetry: true, error: { message: "Reconnecting... 1/5", additionalDetails: reason } });
    const signIn = "unexpected status 401 Unauthorized: Incorrect API key provided";
    // The stand-in goes on retrying in silence: only the stall limit would end the run if nothing else did.
    const rejected = await run(runCodex, {
      appServer: true, lines: [retry(signIn)],
      afterInterrupt: [notification("turn/completed", { turn: { id: "turn1", status: "interrupted" } })],
    }, { stallMs: 3000 });
    const reason = `Reconnecting... 1/5 (${signIn})`;
    expect(rejected.result).toMatchObject({ ok: false, error: reason });
    expect(rejected.result.stalled).toBeUndefined();
    expect(rejected.events.filter((e) => e.type === "error").map((e) => e.text)).toEqual([reason]);

    const dropped = await run(runCodex, { appServer: true, lines: [
      retry("stream disconnected before completion"),
      notification("item/completed", { item: { type: "agentMessage", id: "msg1", phase: "final_answer", text: "Kept it." } }),
      notification("turn/completed", { turn: { id: "turn1", status: "completed" } }),
    ] });
    expect(dropped.result).toMatchObject({ ok: true, summary: "Kept it." });
    expect(dropped.events).toContainEqual({ type: "log", text: "Reconnecting... 1/5 (stream disconnected before completion)", data: { kind: "connection" } });
  });

  it("drains the last App Server usage after the host cancels the edit", async () => {
    const controller = new AbortController();
    const { result, stdin } = await run(runCodex, {
      appServer: true, lines: [count(10)],
      afterInterrupt: [count(20), notification("turn/completed", { turn: { id: "turn1", status: "interrupted" } })],
    }, { signal: controller.signal, onUsage: () => controller.abort() });
    expect(result).toMatchObject({ ok: false, aborted: true, error: "cancelled", usage: { inputTokens: 14 } });
    expect((await stdin()).match(/turn\/interrupt/g)).toHaveLength(1);
  });

  it("keeps shell tools disabled through the fallback thread and a further exec fallback", async () => {
    const prompt = { systemPrompt: "SYS without a shell", instruction: "Cut without a shell" };
    const opts = { promptJpeg: "b2xk", promptWithoutShell: vi.fn(async () => prompt), env: { FAKE_MXC: "unavailable" } };
    const server = await run(runCodex, { appServer: true, lines: [
      notification("turn/completed", { turn: { id: "turn1", status: "completed" } }),
    ] }, opts);
    expect(server.result.ok).toBe(true);
    const requests = (await server.stdin()).trim().split("\n").map(line => JSON.parse(line));
    expect(requests.filter(r => r.method === "thread/start").map(r => r.params)).toEqual([
      { ephemeral: false, developerInstructions: "SYS" }, { ephemeral: false, environments: [], developerInstructions: prompt.systemPrompt },
    ]);
    expect(requests.at(-1)).toMatchObject({ method: "turn/start", params: { environments: [], input: [{ text: prompt.instruction }] } });
    expect(requests.at(-1).params.input).toHaveLength(1);

    const exec = await run(runCodex, { appServer: true, lines: [message("Recovered"), completed] },
      { ...opts, env: { FAKE_MXC: "reject-fallback" } });
    expect(exec.result.ok).toBe(true);
    expect((await exec.args())[0]).toBe("exec");
    expect(await exec.args()).toEqual(expect.arrayContaining(["shell_tool", 'windows.sandbox="unelevated"', "project_doc_max_bytes=0"]));
    expect(await exec.stdin()).toBe([prompt.systemPrompt, prompt.instruction].join("\n\n"));
    expect(opts.promptWithoutShell).toHaveBeenCalledTimes(2);
  });

  it("unwraps brief tool_call targets and reports per-step cache misses in App Server usage_steps", async () => {
    const step = (totalIn: number, lastIn: number, lastCached: number) => notification("thread/tokenUsage/updated", {
      tokenUsage: {
        total: { inputTokens: totalIn, cachedInputTokens: lastCached, outputTokens: 10 },
        last: { inputTokens: lastIn, cachedInputTokens: lastCached, outputTokens: 5 },
      },
    });
    const logs: string[] = [];
    const { result, events } = await run(runCodex, {
      appServer: true,
      lines: [
        step(25_000, 25_000, 0),
        notification("item/started", { item: { type: "mcpToolCall", id: "mcp1", server: "scarlet", tool: "tool_call", arguments: { name: "dialogue_apply_cuts", arguments: {} } } }),
        step(52_000, 27_000, 24_000),
        // Sharp drop in cached input (<50% of previous 27k context) flags a cache miss.
        step(80_000, 28_000, 1_000),
        notification("item/completed", { item: { type: "agentMessage", id: "msg1", phase: "final_answer", text: "Done." } }),
        notification("turn/completed", { turn: { id: "turn1", status: "completed" } }),
      ],
    }, { model: "gpt-5", log: line => logs.push(line) });
    expect(result.ok).toBe(true);
    const toolEv = events.find(e => e.type === "tool");
    expect(toolEv?.text).toContain("dialogue_apply_cuts");
    const stepsEv = events.find(e => e.data?.kind === "usage_steps");
    expect(stepsEv?.data).toMatchObject({ kind: "usage_steps", steps: 3, peakContext: 28_000, misses: [expect.objectContaining({ step: 3, cached: 1_000 })] });
    expect(logs.some(l => l.includes("1 cache miss"))).toBe(true);
  });

  it("falls back only before an App Server turn is sent", async () => {
    const fallback = vi.fn();
    const old = await run(runCodex, { appServer: "unsupported", lines: [message("Old CLI finished."), completed] }, { onCodexFallback: fallback });
    expect(old.result).toMatchObject({ ok: true, summary: "Old CLI finished." });
    expect((await old.args())[0]).toBe("exec");
    // `codex exec` reads the user's own AGENTS.md from their home, so it gets the run's own, with their login linked.
    expect(await old.read("exec-home")).toBe(codexHomeDir(old.cwd));
    expect(await readlink(join(codexHomeDir(old.cwd), "auth.json"))).toMatch(/codex-home\/auth\.json$/);
    expect(fallback).toHaveBeenCalledExactlyOnceWith("app_server_unavailable");
    fallback.mockClear();
    const rejected = await run(runCodex, { appServer: "reject-turn" }, { onCodexFallback: fallback });
    expect(rejected.result).toMatchObject({ ok: false, error: "Turn rejected" });
    expect((await rejected.args())[0]).toBe("app-server");
    expect(fallback).not.toHaveBeenCalled();
  });

});

describe("runCodex", { timeout: 20_000 }, () => {
  const message = (text: string) => JSON.stringify({ type: "item.completed", item: { id: "i1", type: "agent_message", text } });
  const completed = '{"type":"turn.completed","usage":{"input_tokens":10,"cached_input_tokens":4,"output_tokens":5}}';

  it("relaunched without its shell where MXC is missing, runs on the engine's prompt for a run without one", async () => {
    const promptWithoutShell = vi.fn(async () => ({ systemPrompt: "SYS without a shell", instruction: "Make the first cut, no shell" }));
    const { cwd, args, stdin } = await run(runCodex, { code: 1, stderr: "Error: native MXC is unavailable on this machine" },
      { workspace: { binDir: join(root, "bin"), readDirs: [] }, promptWithoutShell });
    expect(promptWithoutShell).toHaveBeenCalledTimes(1);
    // The relaunch has no shell, and is told so: its AGENTS.md and first message are the prompt for a run without one.
    expect(await args()).toEqual(expect.arrayContaining(["--disable", "shell_tool"]));
    expect(await readFile(join(cwd, "AGENTS.md"), "utf8")).toBe("SYS without a shell");
    expect(await args()).toContain("project_doc_max_bytes=0");
    expect(await stdin()).toBe("SYS without a shell\n\nMake the first cut, no shell");
  });

  it("does not replay an edit that already started before an MXC error", async () => {
    const promptWithoutShell = vi.fn();
    const { result } = await run(runCodex, { code: 1, lines: [message("Already applied an edit.")], stderr: "native MXC is unavailable" }, { promptWithoutShell });
    expect(result.ok).toBe(false);
    expect(promptWithoutShell).not.toHaveBeenCalled();
  });

  it("puts the system prompt in AGENTS.md, passes the MCP variables by environment and prefers the last-message file", async () => {
    const { result, cwd, args, stdin, server, read } = await run(runCodex, { lines: ['{"type":"thread.started","thread_id":"t1"}', message("Proposed chg_2."), completed], last: "Proposed chg_2, with notes.\n" }, { model: "gpt-5" });
    expect(result).toEqual({
      ok: true, summary: "Proposed chg_2, with notes.", error: undefined, exitCode: 0,
      usage: { model: "gpt-5", inputTokens: 6, outputTokens: 5, cacheReadTokens: 4, cacheWriteTokens: 0, reasoningTokens: 0 },
    });
    expect(await readFile(join(cwd, "AGENTS.md"), "utf8")).toBe("SYS");
    // With no API key and no login file to link, the run keeps the user's Codex home, so it still signs in.
    expect(await read("exec-home")).toMatch(/codex-home$/);
    expect(await stdin()).toBe("Make the first cut");
    expect(await server()).toBe("http://localhost:4000");
    // Only the names of the MCP variables are on the command line.
    expect((await args()).join("\n")).not.toContain("agent-token");
    expect(await args()).toEqual(expect.arrayContaining(['mcp_servers.scarlet.env_vars=["SCARLET_SERVER","SCARLET_TOKEN"]', "--model", "gpt-5"]));
    // No AGENTS.md from a repository around the task folder loads beside Scarlet's, as App Server is told too.
    const given = await args();
    expect(given[given.indexOf("project_root_markers=[]") - 1]).toBe("-c");
  });

  it("turns on Codex's image generation only for an image run, and tells Scarlet's tools where its images are saved", async () => {
    const image = await run(runCodex, { lines: [message("Made it."), completed] }, { imageGeneration: true });
    const given = await image.args();
    expect(given[given.indexOf("image_generation") - 1]).toBe("--enable");
    expect(given).toContain('mcp_servers.scarlet.env_vars=["SCARLET_CODEX_HOME","SCARLET_SERVER","SCARLET_TOKEN"]');

    const plain = await run(runCodex, { lines: [message("Proposed chg_2."), completed] });
    expect(await plain.args()).not.toContain("image_generation");
    expect(await plain.args()).toContain('mcp_servers.scarlet.env_vars=["SCARLET_SERVER","SCARLET_TOKEN"]');
  });

  it("falls back to the last agent message, and counts a completed turn as success whatever the exit code", async () => {
    const { result } = await run(runCodex, { lines: [message("First."), message("Proposed chg_3."), completed], code: 1 });
    expect(result).toMatchObject({ ok: true, summary: "Proposed chg_3.", exitCode: 1 });
    expect(result.usage?.model).toBeUndefined();
  });

  it("fails with the turn's error, then a reconnect notice, then the exit code, in that order of preference", async () => {
    const failed = await run(runCodex, { lines: ['{"type":"error","message":"Reconnecting... 1/5"}', '{"type":"turn.failed","error":{"message":"model overloaded"}}'], code: 1 });
    expect(failed.result).toMatchObject({ ok: false, error: "model overloaded" });
    const dropped = await run(runCodex, { lines: ['{"type":"error","message":"Reconnecting... 5/5"}'], code: 1, stderr: "stream closed" });
    expect(dropped.result).toMatchObject({ ok: false, error: "Reconnecting... 5/5" });
    expect(dropped.events).toEqual([{ type: "log", text: "Reconnecting... 5/5", data: { kind: "connection" } }]);
    const died = await run(runCodex, { code: 2, stderr: "not signed in" });
    expect(died.result).toMatchObject({ ok: false, summary: "", error: "codex exited with code 2: not signed in", exitCode: 2 });
    // A turn that completed after an error line is still a failure.
    const late = await run(runCodex, { lines: ['{"type":"error","message":"quota exceeded"}', completed] });
    expect(late.result).toMatchObject({ ok: false, error: "quota exceeded", exitCode: 0 });
  });

  it("fails a turn Codex says failed without a reason, even on exit code 0", async () => {
    const silent = await run(runCodex, { lines: ['{"type":"turn.failed"}'] });
    expect(silent.result).toMatchObject({ ok: false, error: "turn failed", exitCode: 0 });
    const empty = await run(runCodex, { lines: ['{"type":"turn.failed","error":{"message":""}}'] });
    expect(empty.result).toMatchObject({ ok: false, error: '{"message":""}', exitCode: 0 });
    // The same for a stream error with an empty message, whatever the turn did after it.
    const stream = await run(runCodex, { lines: ['{"type":"error","message":""}', completed] });
    expect(stream.result).toMatchObject({ ok: false, error: '{"type":"error","message":""}', exitCode: 0 });
  });

  it("stops once the engine has the question, and carries on after one Scarlet refused or one with no words", async () => {
    const call = (type: string, extra: object = {}, args: object = { text: "Vertical or wide?" }) =>
      JSON.stringify({ type, item: { id: "q", type: "mcp_tool_call", server: "scarlet", tool: "task_question", arguments: args, ...extra } });
    const posted = await run(runCodex, { lines: [call("item.started"), call("item.completed", { status: "completed" })], sleep: 30 });
    expect(posted.result).toMatchObject({ ok: true, question: "Vertical or wide?", questionPosted: true });
    expect(posted.events.map((e) => e.type)).toEqual(["question"]);
    // Refused (the engine was unreachable, or the call's shape was wrong): the editor isn't asked, and the run goes on to its end.
    const refused = await run(runCodex, { lines: [call("item.started"), call("item.completed", { status: "failed", error: { message: "no engine" } }), message("Kept both takes."), completed], sleep: 1 });
    expect(refused.result).toMatchObject({ ok: true, summary: "Kept both takes." });
    expect(refused.result.question).toBeUndefined();
    expect(refused.events.map((e) => [e.type, e.text])).toEqual([["error", 'scarlet.task_question failed: {"message":"no engine"}'], ["log", "Kept both takes."], ["result", "Kept both takes."]]);
    // No words is no question: an ordinary call, which Scarlet refuses.
    const empty = await run(runCodex, { lines: [call("item.started", {}, { text: " " }), call("item.completed", { status: "failed", error: { message: "text: Required" } }, { text: " " }), completed], sleep: 1 });
    expect(empty.result).toMatchObject({ ok: true });
    expect(empty.result.question).toBeUndefined();
    expect(empty.events.map((e) => e.type)).toEqual(["tool", "error", "result"]);
  });

  it("reports a silent run as stalled and a cancelled one as cancelled", async () => {
    const stalled = await run(runCodex, { lines: [message("Reading.")], sleep: 30 }, { stallMs: 1500 });
    expect(stalled.result).toMatchObject({ ok: false, error: "stalled", timedOut: true, stalled: true, summary: "Reading." });
    const controller = new AbortController();
    controller.abort();
    const cancelled = await run(runCodex, { sleep: 30 }, { signal: controller.signal });
    expect(cancelled.result).toMatchObject({ ok: false, error: "cancelled", aborted: true });
  });
});

describe("runGemini", { timeout: 20_000 }, () => {
  const upd = (update: Record<string, unknown>) => JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "g1", update } });

  it("runs an ACP session with Scarlet's prompt, model/effort config, MCP-only permissions, and usage", async () => {
    const { result, events, cwd, stdin, args } = await run(runGemini, {
      acp: true,
      lines: [
        JSON.stringify({
          jsonrpc: "2.0",
          id: 99,
          method: "session/request_permission",
          params: {
            toolCall: { name: "mcp__scarlet__timeline_get" },
            options: [{ optionId: "allow1", kind: "allow_once" }, { optionId: "deny1", kind: "reject_once" }],
          },
        }),
        JSON.stringify({
          jsonrpc: "2.0",
          id: 100,
          method: "session/request_permission",
          params: {
            toolCall: { name: "bash" },
            options: [{ optionId: "allow2", kind: "allow_once" }, { optionId: "deny2", kind: "reject_once" }],
          },
        }),
        upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Adding " } }),
        upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "captions." } }),
        upd({ sessionUpdate: "usage_update", usage: { inputTokens: 100, cachedReadTokens: 40, outputTokens: 9 } }),
      ],
    }, { agent: "gemini", model: "gemini-2.5-flash", effort: "high", promptJpeg: "b3BlbmluZw==", refusedTool: "{tool} was refused. Carry on." });

    expect(result).toEqual({
      ok: true,
      summary: "Adding captions.",
      error: undefined,
      exitCode: 0,
      sessionId: "g1",
      usage: { model: "gemini-2.5-flash", inputTokens: 100, outputTokens: 9, cacheReadTokens: 40, cacheWriteTokens: 0, reasoningTokens: 0 },
    });
    // agy ended the first turn on the refused bash tool: the run carried on, and was told why.
    expect(events.map((e) => [e.type, e.text])).toEqual([
      ["log", "Gemini session started (gemini-2.5-flash)"],
      ["log", "Adding captions."],
      ["log", "Scarlet refused bash: only Scarlet's tools run here. Gemini carries on."],
      ["result", "Adding captions."],
    ]);
    expect(events[2]!.data).toEqual({ kind: "tool_refused", harnessTool: "bash" });
    // agy keeps its settings in the run's own folder beside the task folder, so the user's personal GEMINI.md stays out.
    expect(await args()).toEqual(["acp", "--sandbox", "--disable-telemetry", "--gemini-dir", `${cwd}.gemini`]);
    // No GEMINI.md: agy cuts a rule file off at 24,000 bytes. The prompt is the session's own.
    await expect(readFile(join(cwd, "GEMINI.md"), "utf8")).rejects.toThrow();

    const sent = (await stdin()).trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(sent.filter((m) => m.method).map((m) => m.method)).toEqual([
      "initialize",
      "session/new",
      "session/set_config_option",
      "session/set_config_option",
      "session/prompt",
      "session/prompt",
    ]);
    expect(sent.find((m) => m.method === "session/new")?.params).toMatchObject({ _meta: { antigravity: { systemPrompt: { append: "SYS" } } } });
    const opening = sent.filter((m) => m.method === "session/prompt");
    expect(opening[0]?.params.prompt[1]).toEqual({ type: "image", data: "b3BlbmluZw==", mimeType: "image/jpeg" });
    expect(opening[1]?.params.prompt).toHaveLength(1);
    expect(JSON.stringify(sent.filter((m) => m.method === "session/prompt").at(-1))).toContain("bash was refused. Carry on.");
    // Allowed Scarlet MCP tool, denied built-in bash tool.
    expect(sent.find((m) => m.id === 99)).toMatchObject({ result: { outcome: { outcome: "selected", optionId: "allow1" } } });
    expect(sent.find((m) => m.id === 100)).toMatchObject({ result: { outcome: { outcome: "selected", optionId: "deny2" } } });
  });

  it("tells Gemini what was refused in the engine's words when it gives them", async () => {
    const bash = JSON.stringify({ jsonrpc: "2.0", id: 100, method: "session/request_permission",
      params: { toolCall: { name: "run_command" }, options: [{ optionId: "deny", kind: "reject_once" }] } });
    const { result, stdin } = await run(runGemini, { acp: true, lines: [bash] },
      { agent: "gemini", refusedTool: "{tool} isn't one of Scarlet's tools ({tool} refused). Carry on." });
    expect(result).toMatchObject({ ok: true });
    const prompts = (await stdin()).trim().split("\n").map((l) => JSON.parse(l)).filter((m) => m.method === "session/prompt");
    expect(prompts.at(-1).params.prompt).toEqual([{ type: "text", text: "run_command isn't one of Scarlet's tools (run_command refused). Carry on." }]);
  });

  it.skipIf(process.platform === "win32")("gives agy's shell the folder the task's files go in, which it opens only as its temporary folder", async () => {
    const shell = await run(runGemini, { acp: true }, { agent: "gemini", workspace: { readDirs: [] } });
    expect(await shell.read("tmpdir")).toBe(join(shell.cwd, "artifacts"));
    const none = await run(runGemini, { acp: true }, { agent: "gemini", env: { TMPDIR: "/tmp" } });
    expect(await none.read("tmpdir")).toBe("/tmp");
  });

  it("ends a finished run promptly when agy stays up after its input closes", async () => {
    const started = Date.now();
    const { result } = await run(runGemini, { acp: true, lines: [upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done." } })] },
      { agent: "gemini", stallMs: 8000, env: { FAKE_ACP_LINGER: "1" } });
    expect(result).toMatchObject({ ok: true, summary: "Done." });
    expect(result.stalled).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(6000);
  });

  it("defaults unset effort to medium when agy starts at high", async () => {
    const { result, stdin } = await run(runGemini, { acp: true }, { agent: "gemini", env: { FAKE_ACP_DEFAULT_EFFORT: "high" } });
    expect(result).toMatchObject({ ok: true });
    const sent = (await stdin()).trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(sent.find((m) => m.method === "session/set_config_option")?.params).toMatchObject({
      configId: "thought_level",
      value: "medium",
    });
  });

  it("continues when default effort is rejected, but fails if an explicit effort is rejected", async () => {
    const fallback = await run(runGemini, { acp: true }, {
      agent: "gemini",
      env: { FAKE_ACP_DEFAULT_EFFORT: "high", FAKE_ACP_FAIL_EFFORT: "thought level unsupported for model" },
    });
    expect(fallback.result).toMatchObject({ ok: true });
    expect(fallback.events.some((e) => e.type === "log" && e.text.includes("could not apply default effort"))).toBe(true);

    const explicit = await run(runGemini, { acp: true }, {
      agent: "gemini",
      effort: "low",
      env: { FAKE_ACP_DEFAULT_EFFORT: "high", FAKE_ACP_FAIL_EFFORT: "thought level unsupported for model" },
    });
    expect(explicit.result).toMatchObject({ ok: false, error: "Gemini set_effort failed: thought level unsupported for model" });
  });

  it("refuses to run Gemini without Scarlet's instructions when agy doesn't say it takes them", async () => {
    const { result, stdin } = await run(runGemini, { acp: true }, { agent: "gemini", env: { FAKE_ACP_NO_PROMPT_META: "1" } });
    expect(result).toMatchObject({ ok: false, error: "This agy doesn't take Scarlet's instructions (its initialize result lists no systemPrompt.append), so Gemini would edit without them. Update agy." });
    expect(await stdin()).not.toContain("session/new");
  });

  it("resumes an existing ACP session and reports sessionNotFound when gone", async () => {
    const resumed = await run(runGemini, {
      acp: true,
      lines: [upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Trimmed." } })],
    }, { agent: "gemini", resumeSession: "g1" });
    expect(resumed.result).toMatchObject({ ok: true, summary: "Trimmed.", sessionId: "g1" });
    expect((await resumed.stdin()).includes('"method":"session/resume"')).toBe(true);

    const missing = await run(runGemini, { acp: true }, { agent: "gemini", resumeSession: "gone" });
    expect(missing.result).toMatchObject({ ok: false, resumeFailed: true });
  });

  it("stops a run whose turns keep ending on refused tools", async () => {
    const bash = JSON.stringify({ jsonrpc: "2.0", id: 100, method: "session/request_permission",
      params: { toolCall: { name: "bash" }, options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }] } });
    const { result, stdin } = await run(runGemini, { acp: { everyTurn: true }, lines: [bash] }, { agent: "gemini", refusedTool: "{tool} was refused. Carry on." });
    expect(result).toMatchObject({ ok: false, error: "Gemini stopped after Scarlet refused bash, a tool that doesn't run in Scarlet, 5 times in a row." });
    expect((await stdin()).match(/"method":"session\/prompt"/g)).toHaveLength(5);
  });

  it("counts refused tools in a row: a tool that runs between them lets a long run carry on", async () => {
    const bash = JSON.stringify({ jsonrpc: "2.0", id: 100, method: "session/request_permission",
      params: { toolCall: { name: "bash" }, options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }] } });
    const refusedTurn = { steps: [{ line: bash }] };
    const ranATool = { steps: [
      { line: upd({ sessionUpdate: "tool_call", toolCallId: "c5", name: "mcp_scarlet_timeline_get", rawInput: {} }) },
      { line: upd({ sessionUpdate: "tool_call_update", toolCallId: "c5", status: "completed" }) },
      { line: bash },
    ] };
    // Eight refusals, four either side of a tool that ran, then a turn that finishes.
    const turns = [refusedTurn, refusedTurn, refusedTurn, refusedTurn, ranATool, refusedTurn, refusedTurn, refusedTurn, {}];
    const { result, stdin } = await run(runGemini, { acp: true }, {
      agent: "gemini", refusedTool: "{tool} was refused. Carry on.", env: { ...process.env, FAKE_ACP_SCRIPT_TURNS: JSON.stringify(turns) },
    });
    expect(result).toMatchObject({ ok: true });
    expect((await stdin()).match(/"method":"session\/prompt"/g)).toHaveLength(9);
  });

  it("writes no words of its own for the model: without the engine's, a turn that ended on a refused tool fails", async () => {
    const bash = JSON.stringify({ jsonrpc: "2.0", id: 100, method: "session/request_permission",
      params: { toolCall: { name: "bash" }, options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }] } });
    const { result, stdin } = await run(runGemini, { acp: { everyTurn: true }, lines: [bash] }, { agent: "gemini" });
    expect(result).toMatchObject({ ok: false, error: "Gemini stopped after Scarlet refused bash, and this engine gave no words to carry on with. Update Scarlet's engine." });
    expect((await stdin()).match(/"method":"session\/prompt"/g)).toHaveLength(1);
  });

  it("fails on a prompt error, refusal stopReason, or non-zero exit", async () => {
    const errored = await run(runGemini, { acp: { failPrompt: "quota exceeded" } }, { agent: "gemini" });
    expect(errored.result).toMatchObject({ ok: false, error: "Gemini prompt failed: quota exceeded" });

    const refused = await run(runGemini, { acp: { stopReason: "refusal" } }, { agent: "gemini" });
    expect(refused.result).toMatchObject({ ok: false, error: "Gemini ended with stopReason refusal" });

    const died = await run(runGemini, { acp: true, code: 41, stderr: "Authentication required" }, { agent: "gemini" });
    expect(died.result).toMatchObject({ ok: false, summary: "", error: "agy exited with code 41: Authentication required", exitCode: 41 });

    const quiet = await run(runGemini, { acp: true, code: 1 }, { agent: "gemini" });
    expect(quiet.result.error).toBe("agy exited with code 1");
  });

  it("fails a turn agy ended on an error of its own, which it reports as finished", async () => {
    const say = (text: string) => upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
    const lost = "\n⚠ There was a network issue connecting to the server, please try again.\n";
    const { result, events } = await run(runGemini, { acp: true, lines: [say("Designing the graphic."), say(lost)] }, { agent: "gemini" });
    expect(result).toMatchObject({ ok: false, summary: "Designing the graphic.", error: "There was a network issue connecting to the server, please try again." });
    expect(events.filter((e) => e.type === "result")).toEqual([]);

    // One Gemini got past, and a warning in its own words, aren't how the turn ended.
    const recovered = await run(runGemini, { acp: true, lines: [say(lost), say("Added the chart.")] }, { agent: "gemini" });
    expect(recovered.result).toMatchObject({ ok: true, summary: "Added the chart." });
    const own = await run(runGemini, { acp: true, lines: [say("Added it.\n⚠ Check the date.\n")] }, { agent: "gemini" });
    expect(own.result.ok).toBe(true);
  });

  it("fails on a terminal request rejection even when agy splits the warning or omits its wrapping newlines", async () => {
    const say = (text: string) => upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
    const error = "INVALID_ARGUMENT (code 400): Request contains an invalid argument.";
    const warning = "⚠ " + error;
    for (const chunks of [
      [warning],
      [...warning],
      ["  \r\n⚠️ INVA", "LID_ARGUMENT (code 400): ", "Request contains an invalid argument.\r\n"],
      ["\n" + warning + "\n", " \n"],
    ]) {
      const { result, events } = await run(runGemini, { acp: true, lines: chunks.map(say) }, { agent: "gemini" });
      expect(result).toMatchObject({ ok: false, summary: "", error });
      expect(events.some(e => e.type === "result")).toBe(false);
    }

    const saved = await run(runGemini, { acp: true, lines: [
      say("Added a graphic."), upd({ sessionUpdate: "tool_call", name: "read_file", toolCallId: "check" }),
      say(warning), upd({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "\n" } }),
    ] }, { agent: "gemini" });
    expect(saved.result).toMatchObject({ ok: false, summary: "Added a graphic.", error });

    const recovered = await run(runGemini, { acp: true, lines: [say("⚠ "), say(error), say("Added the chart.")] }, { agent: "gemini" });
    expect(recovered.result).toMatchObject({ ok: true, summary: "Added the chart." });
    for (const message of ["⚠ Check the date.", "The provider said: " + warning, warning + "\nI fixed the input."]) {
      const own = await run(runGemini, { acp: true, lines: [say(message)] }, { agent: "gemini" });
      expect(own.result).toMatchObject({ ok: true, summary: message });
    }
  });

  it("stops once the engine has the question, and carries on after one Scarlet refused or one with no words", async () => {
    const ask = (id: string, input: object, status: string, rawOutput: unknown) => [
      upd({ sessionUpdate: "tool_call", toolCallId: id, name: "mcp_scarlet_task_question", rawInput: input }),
      upd({ sessionUpdate: "tool_call_update", toolCallId: id, status, rawOutput }),
    ];
    const asked = await run(runGemini, {
      acp: true,
      lines: [
        upd({ sessionUpdate: "tool_call", toolCallId: "c1", name: "mcp__scarlet__transcript_get", rawInput: { mediaId: "m1" } }),
        upd({ sessionUpdate: "tool_call_update", toolCallId: "c1", status: "failed", rawOutput: { error: "no such media" } }),
        ...ask("c2", { text: "9:16 or 16:9?" }, "completed", "Question posted"),
      ],
      sleep: 30,
    }, { agent: "gemini" });
    expect(asked.result).toMatchObject({ ok: true, question: "9:16 or 16:9?", questionPosted: true });
    expect(asked.events.map((e) => [e.type, e.text])).toEqual([
      ["log", "Gemini session started (gemini-2.5-pro)"],
      ["tool", 'scarlet.transcript_get {"mediaId":"m1"}'],
      ["error", 'scarlet.transcript_get failed: {"error":"no such media"}'],
      ["question", "9:16 or 16:9?"],
    ]);
    // Refused, or with no words: the editor isn't asked, and the turn runs to its end.
    const refused = await run(runGemini, {
      acp: true,
      lines: [...ask("c3", { text: "9:16 or 16:9?" }, "failed", { error: "engine unreachable" }), ...ask("c4", { text: "" }, "failed", { error: "text: Required" }),
        upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Went with 16:9." } })],
    }, { agent: "gemini" });
    expect(refused.result).toMatchObject({ ok: true, summary: "Went with 16:9." });
    expect(refused.result.question).toBeUndefined();
    expect(refused.events.map((e) => [e.type, e.text])).toEqual([
      ["log", "Gemini session started (gemini-2.5-pro)"],
      ["error", 'scarlet.task_question failed: {"error":"engine unreachable"}'],
      ["tool", 'scarlet.task_question {"text":""}'],
      ["error", 'scarlet.task_question failed: {"error":"text: Required"}'],
      ["log", "Went with 16:9."],
      ["result", "Went with 16:9."],
    ]);
  });

  it("stops on a question asked through agy's own dispatcher, and names the session to carry on in", async () => {
    const { result, events, stdin } = await run(runGemini, {
      acp: true,
      lines: [
        upd({ sessionUpdate: "tool_call", toolCallId: "c1", name: "call_mcp_tool", kind: "execute", rawInput: { ServerName: "scarlet", ToolName: "task_question", Arguments: { text: "9:16 or 16:9?" } } }),
        upd({ sessionUpdate: "tool_call_update", toolCallId: "c1", status: "completed", rawOutput: "Question posted" }),
      ],
      sleep: 30,
    }, { agent: "gemini" });
    expect(result).toMatchObject({ ok: true, question: "9:16 or 16:9?", questionPosted: true, sessionId: "g1" });
    expect(events.map((e) => [e.type, e.text])).toEqual([["log", "Gemini session started (gemini-2.5-pro)"], ["question", "9:16 or 16:9?"]]);
    expect(await stdin()).toContain('"method":"session/cancel"');
  });

  it("reads a call through tool_call as the tool it calls, and a question asked through it as no question", async () => {
    const { result, events } = await run(runGemini, {
      acp: true,
      lines: [
        upd({ sessionUpdate: "tool_call", toolCallId: "c1", name: "mcp_scarlet_tool_call", rawInput: { name: "mcp_scarlet_transcript_get", arguments: { mediaId: "m1" } } }),
        upd({ sessionUpdate: "tool_call_update", toolCallId: "c1", status: "failed", rawOutput: { error: "no such media" } }),
        upd({ sessionUpdate: "tool_call", toolCallId: "c2", name: "mcp_scarlet_tool_call", rawInput: { name: "task_question", arguments: { text: "Which take?" } } }),
        upd({ sessionUpdate: "tool_call_update", toolCallId: "c2", status: "completed", rawOutput: { isError: true } }),
        upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done." } }),
      ],
    }, { agent: "gemini" });
    expect(result.question).toBeUndefined();
    expect(events.map((e) => [e.type, e.text])).toEqual([
      ["log", "Gemini session started (gemini-2.5-pro)"],
      ["tool", 'scarlet.transcript_get {"mediaId":"m1"}'],
      ["error", 'scarlet.transcript_get failed: {"error":"no such media"}'],
      ["tool", 'scarlet.tool_call {"name":"task_question","arguments":{"text":"Which take?"}}'],
      ["log", "Done."],
      ["result", "Done."],
    ]);
    expect(events[1]!.data).toEqual({ tool: "scarlet.transcript_get", input: { mediaId: "m1" }, toolId: "c1" });
  });

  it("uses only the trimmed final assistant message as the summary, without prior progress chatter or truncation", async () => {
    const earlier = `\n\n${"Checking transition areas. ".repeat(90)}and checking the last transition areas.`;
    const progress = "\n\nFraming the benchmark graph demo cleanly inside the Kimi window.";
    const finalReply = `Synced and tightened the video.\n\n${"Detailed follow-up note. ".repeat(100)}All cuts are ready.`;
    expect(finalReply.length).toBeGreaterThan(2000);
    const { result, events } = await run(runGemini, {
      acp: true,
      lines: [
        upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: earlier } }),
        upd({ sessionUpdate: "tool_call", toolCallId: "t1", name: "mcp__scarlet__timeline_get", rawInput: {} }),
        upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: progress } }),
        upd({ sessionUpdate: "tool_call", toolCallId: "t2", name: "mcp__scarlet__timeline_propose", rawInput: {} }),
        upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `\n\n${finalReply}\n` } }),
      ],
    }, { agent: "gemini" });
    expect(result).toMatchObject({ ok: true, summary: finalReply });
    expect(events.find((e) => e.type === "result")?.text).toBe(finalReply);
    expect(events.filter((e) => e.type === "log").map((e) => e.text)).toEqual([
      "Gemini session started (gemini-2.5-pro)",
      earlier.trim(),
      progress.trim(),
      finalReply,
    ]);
  });

  it("gives a run its own copy of a Google sign-in kept in a file", async () => {
    const home = await mkdtemp(join(tmpdir(), "scarlet-agy-home-"));
    try {
      const file = join("antigravity-cli", "antigravity-oauth-token");
      await mkdir(join(home, ".gemini", "antigravity-cli"), { recursive: true });
      await writeFile(join(home, ".gemini", file), "saved sign-in");
      const { result, cwd } = await run(runGemini, { acp: true }, { agent: "gemini", env: { ...process.env, HOME: home, USERPROFILE: home } });
      expect(result.ok).toBe(true);
      expect(await readFile(join(`${cwd}.gemini`, file), "utf8")).toBe("saved sign-in");
      // agy blanks the file it read once the keychain has the sign-in: a link would blank the user's own.
      await writeFile(join(`${cwd}.gemini`, file), "");
      expect(await readFile(join(home, ".gemini", file), "utf8")).toBe("saved sign-in");
      if (process.platform !== "win32") expect((await stat(join(`${cwd}.gemini`, file))).mode & 0o777).toBe(0o600);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("reports a run at its time cap as timed out, not stalled", async () => {
    const capped = await run(runGemini, { acp: true, sleep: 30 }, { agent: "gemini", timeoutMs: 300 });
    expect(capped.result).toMatchObject({ ok: false, error: "timed out", timedOut: true, stalled: false });
  });

  it("streams live token counts from agy's transcript.jsonl, sums carry-on turns, and skips prior steps on resume", async () => {
    const fakeHome = await mkdtemp(join(tmpdir(), "scarlet-agy-home-"));
    try {
      const bash = JSON.stringify({
        jsonrpc: "2.0",
        id: 100,
        method: "session/request_permission",
        params: { toolCall: { name: "bash" }, options: [{ optionId: "deny", kind: "reject_once" }] },
      });
      const turns = [
        {
          steps: [
            {
              append:
                JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", input_tokens: 1000, cache_read_tokens: 0, output_tokens: 50 }) +
                "\n" +
                '{"step_index":2,"type":"PLANNER_RESPONSE","status":"DONE","input_tokens":200,',
              line: upd({ sessionUpdate: "usage_update", used: 1050, size: 1048576 }),
            },
            {
              line: JSON.stringify({
                jsonrpc: "2.0",
                id: 77,
                method: "session/request_permission",
                params: { toolCall: { name: "mcp__scarlet__timeline_get" }, options: [{ optionId: "yes", kind: "allow_once" }] },
              }),
              waitForReplyId: 77,
            },
            {
              append: '"cache_read_tokens":1000,"output_tokens":30}\n',
              line: upd({ sessionUpdate: "usage_update", used: 1230, size: 1048576 }),
            },
            { line: bash },
          ],
          usage: { inputTokens: 1200, outputTokens: 80, cachedReadTokens: 1000, thoughtTokens: 60, totalTokens: 2280 },
        },
        {
          steps: [
            {
              append: JSON.stringify({ step_index: 3, type: "PLANNER_RESPONSE", status: "DONE", input_tokens: 400, cache_read_tokens: 2000, output_tokens: 20 }) + "\n",
              line: upd({ sessionUpdate: "usage_update", used: 2420, size: 1048576 }),
            },
          ],
          usage: { inputTokens: 400, outputTokens: 20, cachedReadTokens: 2000, thoughtTokens: 10, totalTokens: 2420 },
        },
      ];
      const live: AgentUsage[] = [];
      const first = await run(
        runGemini,
        { acp: true },
        {
          agent: "gemini",
          model: "gemini-4-neon",
          refusedTool: "{tool} was refused. Carry on.",
          env: { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome, FAKE_ACP_SCRIPT_TURNS: JSON.stringify(turns) },
          onUsage: (u) => live.push(u),
        },
      );
      expect(first.result.ok).toBe(true);
      expect(live).toEqual([
        { model: "gemini-4-neon", inputTokens: 1000, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 },
        { model: "gemini-4-neon", inputTokens: 1200, outputTokens: 80, cacheReadTokens: 1000, cacheWriteTokens: 0, reasoningTokens: 0 },
        { model: "gemini-4-neon", inputTokens: 1200, outputTokens: 80, cacheReadTokens: 1000, cacheWriteTokens: 0, reasoningTokens: 60 },
        { model: "gemini-4-neon", inputTokens: 1600, outputTokens: 100, cacheReadTokens: 3000, cacheWriteTokens: 0, reasoningTokens: 60 },
        { model: "gemini-4-neon", inputTokens: 1600, outputTokens: 100, cacheReadTokens: 3000, cacheWriteTokens: 0, reasoningTokens: 70 },
      ]);
      expect(first.result.usage).toEqual(live.at(-1));
      // Each step is kept: the run says how many there were and its peak context, and here the cache held every step.
      expect(first.events.filter(e => e.data?.kind === "usage_steps")).toEqual([
        { type: "log", text: "", data: { kind: "usage_steps", steps: 3, peakContext: 2400, misses: [], missedTokens: 0 } }]);

      // Resuming the same session skips earlier claims' lines in transcript.jsonl.
      const resumedLive: AgentUsage[] = [];
      const resumedTurns = [
        {
          steps: [
            {
              append: JSON.stringify({ step_index: 10, type: "PLANNER_RESPONSE", status: "DONE", input_tokens: 300, cache_read_tokens: 5000, output_tokens: 40 }) + "\n",
              line: upd({ sessionUpdate: "usage_update", used: 5340, size: 1048576 }),
            },
          ],
          usage: { inputTokens: 300, outputTokens: 40, cachedReadTokens: 5000, thoughtTokens: 25, totalTokens: 5340 },
        },
      ];
      const resumed = await run(
        runGemini,
        { acp: true },
        {
          agent: "gemini",
          model: "gemini-4-neon",
          resumeSession: "g1",
          env: { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome, FAKE_ACP_SCRIPT_TURNS: JSON.stringify(resumedTurns) },
          onUsage: (u) => resumedLive.push(u),
        },
      );
      expect(resumed.result.ok).toBe(true);
      expect(resumedLive).toEqual([
        { model: "gemini-4-neon", inputTokens: 300, outputTokens: 40, cacheReadTokens: 5000, cacheWriteTokens: 0, reasoningTokens: 0 },
        { model: "gemini-4-neon", inputTokens: 300, outputTokens: 40, cacheReadTokens: 5000, cacheWriteTokens: 0, reasoningTokens: 25 },
      ]);
    } finally {
      await rm(fakeHome, { recursive: true, force: true });
    }
  });

  it("detects agy auth network errors in fresh logs only", async () => {
    const dir = await mkdtemp(join(tmpdir(), "scarlet-agy-log-"));
    try {
      const logDir = join(dir, "antigravity-cli", "log");
      await mkdir(logDir, { recursive: true });
      await writeFile(
        join(logDir, "acp-server-1.log"),
        'I1201 keyring.go:64] keyringAuth: loaded token\nE1201 server.go:5103] Failed to shutdown telemetry client: Post "https://play.googleapis.com/log": dial tcp: lookup play.googleapis.com: no such host\n',
      );
      expect(await agyLogShowsNetworkError(dir, new Map())).toBe(false);

      const before = await captureLogSnapshot(dir);
      await writeFile(
        join(logDir, "acp-server-2.log"),
        'W1201 browser.go:256] token refresh failed due to network error: Post "https://oauth2.googleapis.com/token": dial tcp: lookup oauth2.googleapis.com: no such host\n',
      );
      expect(await agyLogShowsNetworkError(dir, before)).toBe(true);

      const after = await captureLogSnapshot(dir);
      expect(await agyLogShowsNetworkError(dir, after)).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("waits and retries when agy reports Authentication required while offline, and reports plain errors when offline or signed out", async () => {
    const geminiBin = bins.get(runGemini) ?? bin;
    // 1. Offline auth error recorded in agy's log -> emits connection notice, waits, retries, succeeds.
    let probes = 0;
    const recovered = await run(
      (opts) => runGeminiWithRetry(opts, {
        budgetMs: 2_000,
        pollIntervalMs: 10,
        settleDelayMs: 0,
        maxRetries: 2,
        probe: async () => ++probes >= 2,
      }),
      { acp: true, lines: [upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Recovered." } })] },
      { agent: "gemini", bin: geminiBin, env: { FAKE_ACP_FAIL_AUTH_TIMES: "1", FAKE_ACP_LOG_OFFLINE_AUTH: "1" } },
    );
    expect(recovered.result).toMatchObject({ ok: true, summary: "Recovered." });
    expect(recovered.events).toContainEqual({
      type: "log",
      text: "Waiting for internet connection to reach Gemini…",
      data: { kind: "connection" },
    });
    expect(recovered.events.some((e) => e.type === "error")).toBe(false);

    // 2. Stays offline past retry budget -> plain offline error.
    const stayedOffline = await run(
      (opts) => runGeminiWithRetry(opts, {
        budgetMs: 40,
        pollIntervalMs: 10,
        settleDelayMs: 0,
        maxRetries: 2,
        probe: async () => false,
      }),
      { acp: true },
      { agent: "gemini", bin: geminiBin, env: { FAKE_ACP_FAIL_AUTH_TIMES: "5" } },
    );
    expect(stayedOffline.result).toMatchObject({ ok: false, error: GEMINI_OFFLINE_ERROR });
    expect(stayedOffline.events).toContainEqual({ type: "error", text: GEMINI_OFFLINE_ERROR });

    // 3. Online genuine sign-in failure -> fails immediately with plain sign-in message (no wait).
    let onlineProbes = 0;
    const signedOut = await run(
      (opts) => runGeminiWithRetry(opts, {
        budgetMs: 5_000,
        pollIntervalMs: 50,
        settleDelayMs: 0,
        maxRetries: 2,
        probe: async () => { onlineProbes++; return true; },
      }),
      { acp: true },
      { agent: "gemini", bin: geminiBin, env: { FAKE_ACP_FAIL_AUTH_TIMES: "5" } },
    );
    expect(signedOut.result).toMatchObject({ ok: false, error: GEMINI_NOT_SIGNED_IN_ERROR });
    expect(onlineProbes).toBe(1);
    expect(signedOut.events.some((e) => e.data?.kind === "connection")).toBe(false);

    // 4. Resumed session recovers across a transient offline drop without setting resumeFailed.
    let resumeProbes = 0;
    const resumedOffline = await run(
      (opts) => runGeminiWithRetry(opts, {
        budgetMs: 2_000,
        pollIntervalMs: 10,
        settleDelayMs: 0,
        maxRetries: 2,
        probe: async () => ++resumeProbes >= 2,
      }),
      { acp: true, lines: [upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Resumed ok." } })] },
      { agent: "gemini", bin: geminiBin, resumeSession: "g1", env: { FAKE_ACP_FAIL_AUTH_TIMES: "1" } },
    );
    expect(resumedOffline.result).toMatchObject({ ok: true, summary: "Resumed ok.", sessionId: "g1" });
    expect(resumedOffline.result.resumeFailed).toBeUndefined();

    // 5. Aborting while waiting for internet cancels promptly.
    const ac = new AbortController();
    const started = Date.now();
    const cancelled = await run(
      (opts) => runGeminiWithRetry({
        ...opts,
        onEvent: (ev) => {
          opts.onEvent(ev);
          if (ev.data?.kind === "connection") setTimeout(() => ac.abort("user-cancelled"), 15);
        },
      }, {
        budgetMs: 10_000,
        pollIntervalMs: 1_000,
        settleDelayMs: 0,
        maxRetries: 2,
        probe: async () => false,
      }),
      { acp: true },
      { agent: "gemini", bin: geminiBin, signal: ac.signal, env: { FAKE_ACP_FAIL_AUTH_TIMES: "5" } },
    );
    expect(cancelled.result.aborted).toBe(true);
    expect(cancelled.result.error).toBe("cancelled");
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("rescues a fallback OAuth token from the run folder without blanking or clobbering a newer sign-in", async () => {
    expect(containsOAuthToken('{"access_token":"ya29.a","refresh_token":"1//r"}')).toBe(true);
    expect(containsOAuthToken('{"token":{"access_token":"ya29.a","refresh_token":"1//r"},"user_tier":"ultra"}')).toBe(true);
    expect(containsOAuthToken('{"refresh_token":"1//only-refresh"}')).toBe(true);
    for (const empty of ["", "{}", '{"token":null}', '{"access_token":"","refresh_token":"  "}', '{"token":{"access_token":""}}', '{"user_tier":"ultra"}', "saved sign-in"]) {
      expect(containsOAuthToken(empty)).toBe(false);
    }

    const dir = await mkdtemp(join(tmpdir(), "scarlet-agy-rescue-"));
    try {
      const home = join(dir, "home");
      const ownDir = join(dir, "task.gemini");
      const userCliDir = join(home, ".gemini", "antigravity-cli");
      const ownCliDir = join(ownDir, "antigravity-cli");
      await mkdir(userCliDir, { recursive: true });
      await mkdir(ownCliDir, { recursive: true });
      if (process.platform !== "win32") await chmod(userCliDir, 0o755);
      const env = { HOME: home, USERPROFILE: home };
      const ownToken = join(ownCliDir, "antigravity-oauth-token");
      const userToken = join(userCliDir, "antigravity-oauth-token");

      // 1. Fresh fallback token is rescued to ~/.gemini with 0600, leaving existing dir mode intact.
      const v1 = '{"access_token":"ya29.v1","refresh_token":"1//r1"}';
      await writeFile(ownToken, v1);
      expect(await preserveSignIn(env, ownDir, undefined)).toBe(v1);
      expect(await readFile(userToken, "utf8")).toBe(v1);
      if (process.platform !== "win32") {
        expect((await stat(userToken)).mode & 0o777).toBe(0o600);
        expect((await stat(userCliDir)).mode & 0o777).toBe(0o755);
      }

      // 2. Unchanged or blanked/purged token never wipes the user's token.
      expect(await preserveSignIn(env, ownDir, v1)).toBeUndefined();
      for (const blank of ["", "{}", '{"token":null}']) {
        await writeFile(ownToken, blank);
        expect(await preserveSignIn(env, ownDir, v1)).toBeUndefined();
        expect(await readFile(userToken, "utf8")).toBe(v1);
      }

      // 3. A newer valid token already in ~/.gemini is never clobbered by an older run copy.
      const v2 = '{"access_token":"ya29.v2","refresh_token":"1//r2"}';
      const stale = '{"access_token":"ya29.stale","refresh_token":"1//stale"}';
      await writeFile(ownToken, stale);
      const older = new Date(Date.now() - 60_000);
      await utimes(ownToken, older, older);
      await writeFile(userToken, v2);
      expect(await preserveSignIn(env, ownDir, v1)).toBeUndefined();
      expect(await readFile(userToken, "utf8")).toBe(v2);

      // 4. A fresher refreshed token written later in --gemini-dir updates ~/.gemini.
      const v3 = '{"token":{"access_token":"ya29.v3","refresh_token":"1//r3"}}';
      await writeFile(ownToken, v3);
      const newer = new Date(Date.now() + 10_000);
      await utimes(ownToken, newer, newer);
      expect(await preserveSignIn(env, ownDir, v1)).toBe(v3);
      expect(await readFile(userToken, "utf8")).toBe(v3);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.runIf(process.platform !== "win32")("serializes Gemini startup across concurrent runs while allowing parallel prompts and rescuing fallback tokens", async () => {
    const dir = await mkdtemp(join(tmpdir(), "scarlet-agy-concurrent-"));
    try {
      const home = join(dir, "home");
      const task1 = join(dir, "task1");
      const task2 = join(dir, "task2");
      await mkdir(home, { recursive: true });
      await mkdir(task1, { recursive: true });
      await mkdir(task2, { recursive: true });

      const startupLog = join(dir, "startup.log");
      const seenToken = join(dir, "run2-seen-token");
      const ready1 = join(dir, "prompt1.ready");
      const ready2 = join(dir, "prompt2.ready");
      const rescuedJson = '{"access_token":"ya29.rescued","refresh_token":"1//rescued"}';
      const script = join(dir, "fake-agy-concurrent");
      await writeFile(script, `#!/bin/sh
gemini_dir=""
while [ $# -gt 0 ]; do
  if [ "$1" = "--gemini-dir" ]; then
    gemini_dir="$2"
    shift 2
  else
    shift
  fi
done
while IFS= read -r line; do
  id=$(printf '%s' "$line" | grep -o '"id":[0-9]*' | head -1 | cut -d: -f2)
  case "$line" in
    *'"method":"initialize"'*)
      echo '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentCapabilities":{"_meta":{"antigravity":{"systemPrompt":{"append":true}}}}}}'
      ;;
    *'"method":"session/new"'*)
      printf 'start:%s\\n' "$TEST_RUN_ID" >> '${startupLog}'
      if [ "$TEST_RUN_ID" = "1" ]; then
        sleep 0.15
        mkdir -p "$gemini_dir/antigravity-cli"
        printf '%s' '${rescuedJson}' > "$gemini_dir/antigravity-cli/antigravity-oauth-token"
      else
        if [ -f "$gemini_dir/antigravity-cli/antigravity-oauth-token" ]; then
          cp "$gemini_dir/antigravity-cli/antigravity-oauth-token" '${seenToken}'
        fi
        sleep 0.15
      fi
      printf 'end:%s\\n' "$TEST_RUN_ID" >> '${startupLog}'
      echo "{\\"jsonrpc\\":\\"2.0\\",\\"id\\":2,\\"result\\":{\\"sessionId\\":\\"s-$TEST_RUN_ID\\",\\"configOptions\\":[]}}"
      ;;
    *'"method":"session/prompt"'*)
      if [ "$TEST_RUN_ID" = "1" ]; then
        : > '${ready1}'
        peer='${ready2}'
      else
        : > '${ready2}'
        peer='${ready1}'
      fi
      waited=0
      while [ ! -f "$peer" ] && [ "$waited" -lt 60 ]; do
        sleep 0.05
        waited=$((waited + 1))
      done
      if [ ! -f "$peer" ]; then
        echo "{\\"jsonrpc\\":\\"2.0\\",\\"id\\":$id,\\"error\\":{\\"code\\":-32000,\\"message\\":\\"prompts did not overlap\\"}}"
      else
        echo "{\\"jsonrpc\\":\\"2.0\\",\\"id\\":$id,\\"result\\":{\\"stopReason\\":\\"end_turn\\"}}"
      fi
      ;;
  esac
done
`);
      await chmod(script, 0o755);

      const mkOpts = (cwd: string, runId: string): RunAgentOptions => ({
        agent: "gemini",
        systemPrompt: "SYS",
        instruction: "edit",
        cwd,
        mcp,
        bin: script,
        env: { ...process.env, HOME: home, USERPROFILE: home, TEST_RUN_ID: runId },
        onEvent: () => {},
      });
      const p1 = runGemini(mkOpts(task1, "1"));
      await new Promise((r) => setTimeout(r, 30));
      const p2 = runGemini(mkOpts(task2, "2"));
      const [res1, res2] = await Promise.all([p1, p2]);
      expect(res1.ok, res1.error).toBe(true);
      expect(res2.ok, res2.error).toBe(true);

      const lines = (await readFile(startupLog, "utf8")).trim().split("\n");
      expect(lines).toEqual(["start:1", "end:1", "start:2", "end:2"]);
      expect(await readFile(join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token"), "utf8")).toBe(rescuedJson);
      expect(await readFile(seenToken, "utf8")).toBe(rescuedJson);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.runIf(process.platform !== "win32")("cancels promptly while waiting for the Gemini startup gate and rescues mid-run fallback tokens", async () => {
    const dir = await mkdtemp(join(tmpdir(), "scarlet-agy-gate-cancel-"));
    try {
      const home = join(dir, "home");
      const task1 = join(dir, "task1");
      const task2 = join(dir, "task2");
      await mkdir(home, { recursive: true });
      await mkdir(task1, { recursive: true });
      await mkdir(task2, { recursive: true });

      const inStartup = join(dir, "run1.in_startup");
      const release = join(dir, "run1.release");
      const run2Spawned = join(dir, "run2.spawned");
      const midRunJson = '{"access_token":"ya29.midrun","refresh_token":"1//midrun"}';
      const script = join(dir, "fake-agy-gate-cancel");
      await writeFile(script, `#!/bin/sh
gemini_dir=""
while [ $# -gt 0 ]; do
  if [ "$1" = "--gemini-dir" ]; then
    gemini_dir="$2"
    shift 2
  else
    shift
  fi
done
if [ "$TEST_RUN_ID" = "2" ]; then
  : > '${run2Spawned}'
fi
while IFS= read -r line; do
  id=$(printf '%s' "$line" | grep -o '"id":[0-9]*' | head -1 | cut -d: -f2)
  case "$line" in
    *'"method":"initialize"'*)
      echo '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentCapabilities":{"_meta":{"antigravity":{"systemPrompt":{"append":true}}}}}}'
      ;;
    *'"method":"session/new"'*)
      if [ "$TEST_RUN_ID" = "1" ]; then
        : > '${inStartup}'
        waited=0
        while [ ! -f '${release}' ] && [ "$waited" -lt 100 ]; do
          sleep 0.05
          waited=$((waited + 1))
        done
      fi
      echo "{\\"jsonrpc\\":\\"2.0\\",\\"id\\":2,\\"result\\":{\\"sessionId\\":\\"s-$TEST_RUN_ID\\",\\"configOptions\\":[]}}"
      ;;
    *'"method":"session/prompt"'*)
      mkdir -p "$gemini_dir/antigravity-cli"
      printf '%s' '${midRunJson}' > "$gemini_dir/antigravity-cli/antigravity-oauth-token"
      echo "{\\"jsonrpc\\":\\"2.0\\",\\"id\\":$id,\\"result\\":{\\"stopReason\\":\\"end_turn\\"}}"
      ;;
  esac
done
`);
      await chmod(script, 0o755);

      const p1 = runGemini({
        agent: "gemini",
        systemPrompt: "SYS",
        instruction: "edit",
        cwd: task1,
        mcp,
        bin: script,
        env: { ...process.env, HOME: home, USERPROFILE: home, TEST_RUN_ID: "1" },
        onEvent: () => {},
      });

      const waitUntil = Date.now() + 3_000;
      while (Date.now() < waitUntil) {
        const exists = await stat(inStartup).then(() => true, () => false);
        if (exists) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(await stat(inStartup).then(() => true, () => false)).toBe(true);

      const ac = new AbortController();
      const p2 = runGemini({
        agent: "gemini",
        systemPrompt: "SYS",
        instruction: "edit",
        cwd: task2,
        mcp,
        bin: script,
        signal: ac.signal,
        env: { ...process.env, HOME: home, USERPROFILE: home, TEST_RUN_ID: "2" },
        onEvent: () => {},
      });
      await new Promise((r) => setTimeout(r, 50));
      expect(await stat(run2Spawned).then(() => true, () => false)).toBe(false);

      const cancelStarted = Date.now();
      ac.abort("user-cancelled");
      const res2 = await p2;
      expect(res2.aborted).toBe(true);
      expect(res2.error).toBe("cancelled");
      expect(Date.now() - cancelStarted).toBeLessThan(1_000);
      expect(await stat(run2Spawned).then(() => true, () => false)).toBe(false);

      await writeFile(release, "");
      const res1 = await p1;
      expect(res1.ok, res1.error).toBe(true);
      expect(await readFile(join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token"), "utf8")).toBe(midRunJson);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  // agy can hang while it opens a session, waiting on the keychain or the network. It held the gate until the stall
  // limit, and every other Gemini run waited behind it.
  it.runIf(process.platform !== "win32")("ends a start that never opens its session, and lets the next run in", async () => {
    const dir = await mkdtemp(join(tmpdir(), "scarlet-agy-stuck-start-"));
    try {
      const hangs = join(dir, "hangs");
      const script = join(dir, "fake-agy-hangs");
      // It never answers the run that carries on in a session. A new one works.
      await writeFile(script, `#!/bin/sh
while IFS= read -r line; do
  id=$(printf '%s' "$line" | grep -o '"id":[0-9]*' | head -1 | cut -d: -f2)
  case "$line" in
    *'"method":"initialize"'*) echo '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentCapabilities":{"_meta":{"antigravity":{"systemPrompt":{"append":true}}}}}}' ;;
    *'"method":"session/resume"'*) : > '${hangs}' ;;
    *'"method":"session/new"'*) echo '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"s-1"}}' ;;
    *'"method":"session/prompt"'*) echo "{\\"jsonrpc\\":\\"2.0\\",\\"id\\":$id,\\"result\\":{\\"stopReason\\":\\"end_turn\\"}}" ;;
  esac
done
`);
      await chmod(script, 0o755);
      const events: RunnerEvent[] = [];
      const start = async (task: string, extra: Partial<RunAgentOptions> = {}) => {
        const cwd = join(dir, task);
        await mkdir(cwd);
        // The start limit is long enough for the stand-in to start and ask for its session on a busy machine.
        return runGeminiWithRetry({
          agent: "gemini", systemPrompt: "SYS", instruction: "edit", cwd, mcp, bin: script, stallMs: 6_000,
          env: { ...process.env, HOME: dir, USERPROFILE: dir }, onEvent: () => {}, ...extra,
        }, { budgetMs: 0, pollIntervalMs: 10, settleDelayMs: 0, maxRetries: 0, startLimitMs: 3_000, probe: async () => true });
      };

      const first = start("task1", { resumeSession: "s-prev", onEvent: (event) => events.push(event) });
      await vi.waitFor(() => stat(hangs), 10_000);
      const second = await start("task2");
      expect(second.ok, second.error).toBe(true);

      // It says why, in words the engine reads as a model that couldn't be reached. Its session isn't given up as lost.
      const stuck = await first;
      expect(stuck).toMatchObject({ ok: false, error: GEMINI_SLOW_START_ERROR });
      expect([stuck.aborted, stuck.timedOut, stuck.resumeFailed]).toEqual([undefined, undefined, undefined]);
      expect(events).toContainEqual({ type: "error", text: GEMINI_SLOW_START_ERROR });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.runIf(process.platform !== "win32")("passes SCARLET_GEMINI_DIR to the MCP server and allows read-only access to the run's brain folder", async () => {
    const dir = await mkdtemp(join(tmpdir(), "scarlet-gemini-brain-"));
    const home = join(dir, "home");
    const task = join(dir, "task");
    const recorded = join(dir, "recorded.jsonl");
    await mkdir(home, { recursive: true });
    await mkdir(task, { recursive: true });
    try {
      const script = join(dir, "fake-agy-brain");
      await writeFile(script, `#!/bin/sh
gemini_dir=""
while [ $# -gt 0 ]; do
  if [ "$1" = "--gemini-dir" ]; then
    gemini_dir="$2"
    shift 2
  else
    shift
  fi
done
while IFS= read -r line; do
  id=$(printf '%s' "$line" | grep -o '"id":[0-9]*' | head -1 | cut -d: -f2)
  case "$line" in
    *'"method":"initialize"'*)
      echo '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentCapabilities":{"_meta":{"antigravity":{"systemPrompt":{"append":true}}}}}}'
      ;;
    *'"method":"session/new"'*)
      printf '%s\n' "$line" >> '${recorded}'
      echo '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"s-brain","configOptions":[]}}'
      ;;
    *'"method":"session/prompt"'*)
      if [ "$seen_prompt" != "1" ]; then
        seen_prompt=1
        mkdir -p "$gemini_dir/antigravity-cli/brain/s-brain"
        printf 'ok' > "$gemini_dir/antigravity-cli/brain/s-brain/generated.png"
        echo "{\\"jsonrpc\\":\\"2.0\\",\\"id\\":91,\\"method\\":\\"session/request_permission\\",\\"params\\":{\\"toolCall\\":{\\"toolCallId\\":\\"t1\\",\\"kind\\":\\"read\\",\\"title\\":\\"Read image\\",\\"locations\\":[{\\"path\\":\\"$gemini_dir/antigravity-cli/brain/s-brain/generated.png\\"}]},\\"options\\":[{\\"optionId\\":\\"allow_once\\",\\"kind\\":\\"allow_once\\"},{\\"optionId\\":\\"reject_once\\",\\"kind\\":\\"reject_once\\"}]}}"
        IFS= read -r perm1
        printf 'READ=%s\n' "$perm1" >> '${recorded}'
        echo "{\\"jsonrpc\\":\\"2.0\\",\\"id\\":92,\\"method\\":\\"session/request_permission\\",\\"params\\":{\\"toolCall\\":{\\"toolCallId\\":\\"t2\\",\\"kind\\":\\"edit\\",\\"title\\":\\"Write brain\\",\\"locations\\":[{\\"path\\":\\"$gemini_dir/antigravity-cli/brain/s-brain/out.png\\"}]},\\"options\\":[{\\"optionId\\":\\"allow_once\\",\\"kind\\":\\"allow_once\\"},{\\"optionId\\":\\"reject_once\\",\\"kind\\":\\"reject_once\\"}]}}"
        IFS= read -r perm2
        printf 'WRITE=%s\n' "$perm2" >> '${recorded}'
      fi
      echo "{\\"jsonrpc\\":\\"2.0\\",\\"id\\":$id,\\"result\\":{\\"stopReason\\":\\"end_turn\\"}}"
      ;;
  esac
done
`);
      await chmod(script, 0o755);
      const res = await runGemini({
        agent: "gemini",
        systemPrompt: "SYS",
        instruction: "generate",
        cwd: task,
        mcp,
        bin: script,
        workspace: { readDirs: [] },
        refusedTool: "Continue without it.",
        env: { ...process.env, HOME: home, USERPROFILE: home },
        onEvent: () => {},
      });
      expect(res.ok, res.error).toBe(true);
      const lines = (await readFile(recorded, "utf8")).trim().split("\n");
      const sessionNew = JSON.parse(lines[0]!) as { params: { mcpServers: Array<{ env: Array<{ name: string; value: string }> }> } };
      const geminiDirEnv = sessionNew.params.mcpServers[0]?.env.find(e => e.name === "SCARLET_GEMINI_DIR")?.value;
      expect(geminiDirEnv).toBe(`${task}.gemini`);
      expect(lines.find(l => l.startsWith("READ="))).toContain('"optionId":"allow_once"');
      expect(lines.find(l => l.startsWith("WRITE="))).toContain('"optionId":"reject_once"');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe.runIf(process.platform !== "win32")("Gemini opened without Scarlet's tools", () => {
  /** An agy whose session has Scarlet's tools from its `upOn`th start, and whose model uses one when `uses`. */
  const run = async (upOn: number, uses: boolean, saysReady = true) => {
    const dir = await mkdtemp(join(tmpdir(), "scarlet-gemini-tools-")), home = join(dir, "home"), task = join(dir, "task"), did = join(dir, "did");
    await mkdir(home);
    await mkdir(task);
    await writeFile(did, "");
    const script = join(dir, "fake-agy");
    await writeFile(script, `#!/bin/sh
while [ $# -gt 0 ]; do
  if [ "$1" = "--gemini-dir" ]; then gemini_dir="$2"; fi
  shift
done
echo start >> '${did}'
starts=$(grep -c start '${did}')
while IFS= read -r line; do
  id=$(printf '%s' "$line" | grep -o '"id":[0-9]*' | head -1 | cut -d: -f2)
  case "$line" in
    *'"method":"initialize"'*)
      echo '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentCapabilities":{"_meta":{"antigravity":{"systemPrompt":{"append":true}}}}}}'
      ;;
    *'"method":"session/new"'*)
      # Each start is given a file of its own: a stopped one's tools can still take theirs up.
      ready=$(printf '%s' "$line" | grep -o 'scarlet-tools-ready-[0-9a-f-]*' | head -1)
      if [ -z "$ready" ]; then echo unnamed >> '${did}'; ready=none
      elif grep -q "$ready" '${did}.files' 2>/dev/null; then echo reused >> '${did}'; fi
      echo "$ready" >> '${did}.files'
      if [ "$starts" -ge ${upOn} ]; then : > "$gemini_dir/$ready"; fi
      echo '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"s-tools","configOptions":[]}}'
      ;;
    *'"method":"session/prompt"'*)
      echo prompt >> '${did}'
      if [ ${uses ? 1 : 0} = 1 ]; then
        echo '{"jsonrpc":"2.0","id":91,"method":"session/request_permission","params":{"toolCall":{"toolCallId":"t1","name":"call_mcp_tool","kind":"execute","title":"MCP Tool project_get","rawInput":{"ServerName":"scarlet","ToolName":"project_get","Arguments":{}},"args":{"ServerName":"scarlet","ToolName":"project_get","Arguments":{}}},"options":[{"optionId":"allow_once","kind":"allow_once"},{"optionId":"reject_once","kind":"reject_once"}]}}'
        IFS= read -r permission
      fi
      echo "{\\"jsonrpc\\":\\"2.0\\",\\"id\\":$id,\\"result\\":{\\"stopReason\\":\\"end_turn\\"}}"
      ;;
  esac
done
`);
    await chmod(script, 0o755);
    const events: RunnerEvent[] = [];
    try {
      const res = await runGemini({
        agent: "gemini", systemPrompt: "SYS", instruction: "edit", cwd: task, bin: script, workspace: { readDirs: [] }, refusedTool: "Continue without it.",
        mcp: { ...mcp, saysReady }, env: { ...process.env, HOME: home, USERPROFILE: home }, onEvent: ev => events.push(ev),
      });
      return { res, did: (await readFile(did, "utf8")).trim().split("\n"), restarts: events.filter(e => e.text.includes("starts again")).length };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };

  it("starts again before anything is asked of the model", async () => {
    const late = await run(2, true);
    expect(late.res.ok, late.res.error).toBe(true);
    expect(late.did).toEqual(["start", "start", "prompt"]);
    expect(late.restarts).toBe(1);
    expect((await run(1, true)).did).toEqual(["start", "prompt"]);
  });

  it("fails with the reason when they never come, and not when the model has them after all", async () => {
    const never = await run(9, false);
    expect(never.res).toMatchObject({ ok: false, error: expect.stringContaining("took too long to start") });
    expect(never.did).toEqual(["start", "start", "start", "prompt"]);
    const later = await run(9, true);
    expect(later.res.ok, later.res.error).toBe(true);
  });

  it("asks nothing of a server that doesn't say when it is ready", async () => {
    const quiet = await run(9, false, false);
    expect(quiet.res.ok, quiet.res.error).toBe(true);
    expect(quiet.did).toEqual(["start", "unnamed", "prompt"]);
  });
});

describe("Gemini steps", () => {
  it("flags a step that read far less from the cache than the step before sent, and reports steps and peak context", () => {
    const step = (n: number, input: number, cacheRead: number, output = 500) => ({ step: n, input, cacheRead, cacheWrite: 0, output });
    // The cache holds the whole of the request before, so a step normally reads what the one before it sent.
    const steps = [step(1, 26_000, 0), step(2, 2_000, 26_000), step(3, 3_000, 28_000), step(4, 120_000, 0), step(5, 1_000, 120_000), step(6, 1_000, 112_000)];
    expect(cacheMiss(steps[0]!, steps[1]!)).toBeUndefined();
    expect(cacheMiss(steps[2]!, steps[3]!)).toEqual({ step: 4, context: 31_000, cached: 0, missed: 31_000 });
    // A shortfall under a quarter of the context is a trimmed prompt, not a miss.
    expect(cacheMiss(steps[4]!, steps[5]!)).toBeUndefined();
    const report = stepsReport(steps)!;
    expect(report).toEqual({ steps: 6, peakContext: 121_000, misses: [{ step: 4, context: 31_000, cached: 0, missed: 31_000 }], missedTokens: 31_000 });
    expect(stepsReport([])).toBeUndefined();
    const events: RunnerEvent[] = [], lines: string[] = [];
    reportSteps(report, ev => events.push(ev), line => lines.push(line));
    expect(events).toEqual([{ type: "log", text: "", data: { kind: "usage_steps", ...report } }]);
    expect(lines).toEqual(["6 steps, peak context 121000 tokens, 1 cache miss (31000 tokens sent again uncached)"]);
    reportSteps(undefined, ev => events.push(ev), line => lines.push(line));
    expect(events).toHaveLength(1);
  });
});

describe("runAgent", () => {
  const base: RunAgentOptions = { agent: "claude", systemPrompt: "SYS", instruction: "x", cwd: tmpdir(), mcp, onEvent: () => {}, bin: "/nonexistent/scarlet-test-cli" };

  it("refuses a model or option that could be read as a launcher argument, before anything is started", async () => {
    const refused = { ok: false, summary: "", error: "Invalid model or model option" };
    for (const model of ["--settings={}", "opus;rm -rf", "opus sonnet", "-m", "opus\n"]) expect(await runAgent({ ...base, model })).toEqual(refused);
    expect(await runAgent({ ...base, effort: "high --dangerously" })).toEqual(refused);
    expect(await runAgent({ ...base, serviceTier: "fast&calc" })).toEqual(refused);
    expect(await runAgent({ ...base, model: "opus", effort: "" })).toEqual(refused);
  });

  it("lets through the model names the CLIs really use", async () => {
    for (const model of ["opus", "claude-opus-4-1[1m]", "gpt-5.1-codex", "us.anthropic.claude-sonnet-4-5:0", "models/gemini-2.5-pro", "org/model@v2+exp"]) {
      // Past validation the fake CLI is started, and fails because it doesn't exist.
      const result = await runAgent({ ...base, model, effort: "high", serviceTier: "fast" });
      expect(result.error).toMatch(/^claude exited with code null/);
    }
  });

  it("has a runner for each CLI agent and none for the API agent", async () => {
    expect([runnerFor("claude"), runnerFor("codex"), runnerFor("gemini")]).toEqual([runClaude, runCodex, runGemini]);
    expect(() => runnerFor("api")).toThrow('no runner for agent "api"');
    await expect(runAgent({ ...base, agent: "api" })).rejects.toThrow('no runner for agent "api"');
  });

  it.runIf(process.platform !== "win32")("retries Claude without unsupported optional flags and caches them per binary", async () => {
    const dir = await mkdtemp(join(tmpdir(), "scarlet-claude-compat-"));
    try {
      const counts = join(dir, "counts");
      const bin = join(dir, "old-claude");
      const init = JSON.stringify({ type: "system", subtype: "init", session_id: "s1", model: "opus", mcp_servers: [{ name: "scarlet", status: "connected" }] });
      const done = JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "Trimmed it." });
      await writeFile(bin, `#!/bin/sh
echo x >> "${counts}"
for arg in "$@"; do
  if [ "$arg" = "--restricted" ]; then
    echo "error: unknown option '--restricted'" >&2
    exit 1
  fi
  if [ "$arg" = "--effort" ]; then
    echo "error: unknown option '--effort'" >&2
    exit 1
  fi
done
printf '%s\\n' '${init}'
printf '%s\\n' '${done}'
`);
      await chmod(bin, 0o755);
      const first = await runClaude({ ...base, cwd: dir, bin, effort: "high" });
      expect(first.ok).toBe(true);
      expect(first.summary).toBe("Trimmed it.");
      expect((await readFile(counts, "utf8")).trim().split("\n")).toHaveLength(3);

      // Second run on the same binary skips the rejected flags on attempt 1.
      const second = await runClaude({ ...base, cwd: dir, bin, effort: "high" });
      expect(second.ok).toBe(true);
      expect((await readFile(counts, "utf8")).trim().split("\n")).toHaveLength(4);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
