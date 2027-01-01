import { spawn } from "node:child_process";
import type { ClaudeRunTrace, ClaudeUsageSummary, ToolCallRecord } from "./types.js";

export interface RunClaudeOptions {
  cwd: string;
  prompt: string;
  model?: string;
  effort?: string;
  maxTurns?: number;
  timeoutMs?: number;
  appendSystemPromptFile?: string;
  systemPromptFile?: string;
  mcpConfigPath?: string;
  strictMcpConfig?: boolean;
  settingSources?: string;
  disableSlashCommands?: boolean;
  tools?: string;
  allowedTools?: string[];
  disallowedTools?: string[];
  permissionMode?: "default" | "acceptEdits" | "auto" | "bypassPermissions" | "dontAsk" | "plan";
  settings?: Record<string, unknown>;
  env?: Record<string, string | undefined>;
}

function flattenContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((item) => {
        if (typeof item === "string") return item;
        if (item && typeof item === "object" && "text" in item) return String((item as { text: unknown }).text ?? "");
        if (item && typeof item === "object" && (item as { type?: string }).type === "image") return "[image]";
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  return content === undefined || content === null ? "" : JSON.stringify(content);
}

function shortToolName(name: string): string {
  return name.startsWith("mcp__scarlet__") ? name.slice("mcp__scarlet__".length) : name;
}

/**
 * Invoke `claude -p` directly using the user's logged-in Claude Code subscription
 * (intentionally omitting `--bare`, which disables OAuth/keychain auth).
 */
export async function runClaude(opts: RunClaudeOptions): Promise<ClaudeRunTrace> {
  const args: string[] = [
    "-p",
    "--output-format", "stream-json",
    "--verbose",
    "--no-session-persistence",
    "--exclude-dynamic-system-prompt-sections",
  ];
  if (opts.settingSources !== undefined) args.push("--setting-sources", opts.settingSources);
  if (opts.disableSlashCommands) args.push("--disable-slash-commands");
  if (opts.mcpConfigPath) args.push("--mcp-config", opts.mcpConfigPath);
  if (opts.strictMcpConfig) args.push("--strict-mcp-config");
  if (opts.systemPromptFile) args.push("--system-prompt-file", opts.systemPromptFile);
  if (opts.appendSystemPromptFile) args.push("--append-system-prompt-file", opts.appendSystemPromptFile);
  if (opts.tools !== undefined) args.push("--tools", opts.tools);
  if (opts.allowedTools?.length) args.push("--allowedTools", opts.allowedTools.join(","));
  if (opts.disallowedTools?.length) args.push("--disallowedTools", opts.disallowedTools.join(","));
  if (opts.permissionMode) {
    args.push("--permission-mode", opts.permissionMode);
    if (opts.permissionMode === "bypassPermissions") args.push("--allow-dangerously-skip-permissions");
  }
  if (opts.model) args.push("--model", opts.model);
  if (opts.effort) args.push("--effort", opts.effort);
  if (opts.maxTurns) args.push("--max-turns", String(opts.maxTurns));
  if (opts.settings) args.push("--settings", JSON.stringify(opts.settings));

  const env: NodeJS.ProcessEnv = { ...process.env, ...opts.env };
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_ENTRYPOINT;
  delete env.ANTHROPIC_API_KEY;
  env.MCP_TOOL_TIMEOUT ??= "60000";

  const startedAt = Date.now();
  const timeoutMs = opts.timeoutMs ?? 150_000;
  const toolCalls: ToolCallRecord[] = [];
  const callById = new Map<string, ToolCallRecord>();
  const assistantTexts: string[] = [];
  const stderrChunks: string[] = [];
  let lineBuf = "";
  const seenMessageIds = new Set<string>();
  let turns = 0;
  let model: string | undefined;
  let mcpStatus: string | undefined;
  let resultText = "";
  let resultIsError = false;
  let resultError: string | undefined;
  let timedOut = false;
  const usage: ClaudeUsageSummary = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0,
  };

  const handleLine = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed) return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return;
    }
    const type = msg.type;
    if (type === "system" && msg.subtype === "init") {
      if (typeof msg.model === "string") model = msg.model;
      const servers = Array.isArray(msg.mcp_servers) ? msg.mcp_servers as Array<{ name?: string; status?: string }> : [];
      const scarlet = servers.find((s) => s.name === "scarlet");
      if (scarlet?.status) mcpStatus = scarlet.status;
      return;
    }
    if (type === "assistant") {
      const message = msg.message as { id?: string; content?: unknown; model?: string } | undefined;
      if (typeof message?.id === "string") {
        if (!seenMessageIds.has(message.id)) {
          seenMessageIds.add(message.id);
          turns++;
        }
      } else {
        turns++;
      }
      if (typeof message?.model === "string" && !model) model = message.model;
      const content = message?.content;
      if (typeof content === "string" && content.trim()) {
        assistantTexts.push(content.trim());
      } else if (Array.isArray(content)) {
        for (const block of content as Array<Record<string, unknown>>) {
          if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
            assistantTexts.push(block.text.trim());
          } else if (block.type === "tool_use" && typeof block.id === "string" && typeof block.name === "string") {
            const rec: ToolCallRecord = {
              id: block.id,
              name: block.name,
              shortName: shortToolName(block.name),
              input: (block.input && typeof block.input === "object" ? block.input : {}) as Record<string, unknown>,
              isError: false,
              resultText: "",
              turn: turns,
            };
            toolCalls.push(rec);
            callById.set(block.id, rec);
          }
        }
      }
      return;
    }
    if (type === "user") {
      const message = msg.message as { content?: unknown } | undefined;
      const content = message?.content;
      if (Array.isArray(content)) {
        for (const block of content as Array<Record<string, unknown>>) {
          if (block.type === "tool_result" && typeof block.tool_use_id === "string") {
            const rec = callById.get(block.tool_use_id);
            if (rec) {
              const text = flattenContent(block.content);
              rec.isError = Boolean(block.is_error);
              rec.resultText = text.length > 8000 ? `${text.slice(0, 8000)}…[truncated]` : text;
            }
          }
        }
      }
      return;
    }
    if (type === "result") {
      resultIsError = Boolean(msg.is_error) || (typeof msg.subtype === "string" && msg.subtype.startsWith("error"));
      if (typeof msg.result === "string") resultText = msg.result;
      if (typeof msg.num_turns === "number") turns = msg.num_turns;
      if (typeof msg.total_cost_usd === "number") usage.costUsd += msg.total_cost_usd;
      const u = msg.usage as Record<string, unknown> | undefined;
      if (u) {
        usage.inputTokens += Number(u.input_tokens ?? 0);
        usage.outputTokens += Number(u.output_tokens ?? 0);
        usage.cacheReadTokens += Number(u.cache_read_input_tokens ?? 0);
        usage.cacheWriteTokens += Number(u.cache_creation_input_tokens ?? 0);
      }
      if (resultIsError) {
        const errs = Array.isArray(msg.errors) ? msg.errors.map(String).filter(Boolean) : [];
        resultError = errs[0] || (typeof msg.subtype === "string" ? msg.subtype : "claude error");
      }
    }
  };

  return await new Promise<ClaudeRunTrace>((resolve) => {
    const child = spawn("claude", args, { cwd: opts.cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 3000).unref();
    }, timeoutMs);
    timer.unref();

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      lineBuf += chunk;
      let nl: number;
      while ((nl = lineBuf.indexOf("\n")) >= 0) {
        handleLine(lineBuf.slice(0, nl));
        lineBuf = lineBuf.slice(nl + 1);
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => stderrChunks.push(chunk));

    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({
        ok: false,
        exitCode: null,
        timedOut,
        durationMs: Date.now() - startedAt,
        turns,
        model,
        mcpStatus,
        finalText: resultText || assistantTexts.at(-1) || "",
        assistantTexts,
        toolCalls,
        stderr: stderrChunks.join(""),
        usage,
        error: err.message,
      });
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      if (lineBuf.trim()) handleLine(lineBuf);
      const stderr = stderrChunks.join("");
      const finalText = resultText || assistantTexts.at(-1) || "";
      const ok = !timedOut && !resultIsError && code === 0 && mcpStatus !== "failed";
      resolve({
        ok,
        exitCode: code,
        timedOut,
        durationMs: Date.now() - startedAt,
        turns,
        model,
        mcpStatus,
        finalText,
        assistantTexts,
        toolCalls,
        stderr,
        usage,
        error: ok ? undefined : timedOut ? `timed out after ${timeoutMs} ms` : mcpStatus === "failed" ? "scarlet MCP server failed to connect" : resultError || `exit code ${code}`,
      });
    });

    child.stdin.write(opts.prompt);
    child.stdin.end();
  });
}
