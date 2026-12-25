#!/usr/bin/env node
/**
 * scarlet-mcp — run the Scarlet MCP server over stdio.
 *
 *   scarlet-mcp [--server http://localhost:4000] [--token-file <path>] [--project <projectId>|latest]
 *               [--data <dir>] [--task <taskId>] [--agent claude|codex|gemini|opencode] [--model <m>] [--workdir <dir>]
 *
 * Without --task (external MCP clients like Antigravity, Cursor or Claude Desktop):
 *   - --server defaults to the running Scarlet desktop session (<data>/desktop-session.json).
 *   - --project defaults to "latest" (tracks the most recently updated non-archived project),
 *     and project_list / project_select tools allow inspecting and switching projects mid-session.
 *
 * Env fallbacks: SCARLET_SERVER, SCARLET_TOKEN, SCARLET_DATA, SCARLET_PROJECT, SCARLET_TASK,
 * SCARLET_AGENT, SCARLET_MODEL, SCARLET_WORKDIR. SCARLET_AGENT_CAPS='{"audio":true}' overrides what the
 * agent's harness is known to deliver (see agentCapabilities).
 */
import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { agentCapabilities, ScarletClient, taskCapabilities } from "@scarlet/shared";
import { createDesktopSessionClient, DesktopSessionMissingError } from "./desktop-session.js";
import { pickLatestProject } from "./project-selection.js";
import { createScarletMcpServer } from "./server.js";

export interface CliOptions {
  server?: string;
  token?: string;
  dataDir?: string;
  project?: string;
  task?: string;
  agent?: string;
  model?: string;
  workDir?: string;
}

export function readTokenFile(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || !st.size || st.size > 4096 || (process.platform !== "win32" && (st.mode & 0o077))) {
      throw new Error("Use a private, owner-readable token file.");
    }
    const token = readFileSync(fd, "utf8").trim();
    if (!token || /\s/.test(token)) throw new Error("Invalid token file");
    return token;
  } finally { closeSync(fd); }
}

/** One script command gets the same tool schemas, validation and permissions as a standalone MCP client. */
export async function withStandaloneTools<T>(workspace: ScarletClient, projectId: string | undefined,
  run: (client: import("@modelcontextprotocol/sdk/client/index.js").Client) => Promise<T>): Promise<T> {
  const [{ Client }, { InMemoryTransport }] = await Promise.all([
    import("@modelcontextprotocol/sdk/client/index.js"), import("@modelcontextprotocol/sdk/inMemory.js"),
  ]);
  const server = createScarletMcpServer(workspace, {
    projectId, allowProjectSwitch: true,
    author: { type: "agent", id: "scarlet-cli", name: "Scarlet CLI" },
  });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "scarlet-cli", version: "1" });
  try {
    await server.connect(remote);
    await client.connect(local);
    return await run(client);
  } finally {
    await Promise.allSettled([client.close(), server.close()]);
  }
}

export function parseArgs(argv: string[], env: NodeJS.ProcessEnv = process.env): CliOptions {
  const flags: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith("--")) continue;
    // A value may hold its own equals signs, as a base64 token does: only the first one divides flag from value.
    const eq = a.indexOf("=");
    const k = eq < 0 ? a.slice(2) : a.slice(2, eq), inline = eq < 0 ? undefined : a.slice(eq + 1);
    const next = argv[i + 1];
    if (inline !== undefined) flags[k] = inline;
    else if (next !== undefined && !next.startsWith("--")) {
      flags[k] = next;
      i++;
    } else flags[k] = "true";
  }
  if ("token" in flags) throw new Error("Use --token-file PATH or SCARLET_TOKEN to supply the workspace token.");
  const server = flags.server || env.SCARLET_SERVER || undefined;
  const project = flags.project || env.SCARLET_PROJECT || undefined;
  const task = flags.task ?? env.SCARLET_TASK;
  const dataDir = flags.data || env.SCARLET_DATA || undefined;
  if (task) {
    if (!server) throw new Error("missing --server (or SCARLET_SERVER)");
    if (!project || project.toLowerCase() === "latest") throw new Error("missing --project (or SCARLET_PROJECT)");
  } else if (!server && flags["token-file"]) {
    throw new Error("missing --server (or SCARLET_SERVER)");
  }
  return {
    server,
    token: flags["token-file"] ? readTokenFile(flags["token-file"]) : server ? env.SCARLET_TOKEN : undefined,
    ...(dataDir !== undefined && { dataDir }),
    project,
    task,
    agent: flags.agent ?? env.SCARLET_AGENT,
    model: flags.model ?? env.SCARLET_MODEL,
    workDir: flags.workdir ?? flags.workDir ?? env.SCARLET_WORKDIR,
  };
}

/**
 * A host can't always see whether its agent has Scarlet's tools: agy opens a session without them when they take more
 * than 5 seconds to start, and says nothing. So the server puts down `file` when its agent asks for the tools, and takes
 * it up when the agent hangs up.
 */
export function markReady(transport: Transport, file: string): void {
  const receive = transport.onmessage, close = transport.onclose;
  const mark = (change: () => void) => {
    try { change(); } catch (err) { console.error(`[scarlet-mcp] ready file: ${err instanceof Error ? err.message : String(err)}`); }
  };
  transport.onmessage = (message, extra) => {
    if ("method" in message && message.method === "tools/list") mark(() => writeFileSync(file, ""));
    receive?.(message, extra);
  };
  transport.onclose = () => {
    mark(() => rmSync(file, { force: true }));
    close?.();
  };
}

export async function main(argv = process.argv.slice(2), transport?: Transport): Promise<void> {
  if (argv.includes("--help") || argv.includes("-h")) {
    console.error(
      "usage: scarlet-mcp [--server URL] [--token-file PATH] [--project ID|latest] [--data DIR] [--task ID] [--agent claude|codex|gemini|opencode] [--model M] [--workdir DIR]",
    );
    return;
  }
  const opts = parseArgs(argv);
  const author = { type: "agent" as const, id: opts.agent ?? "agent", name: opts.agent ?? "agent", model: opts.model };

  let server: ReturnType<typeof createScarletMcpServer>;
  let connectedLine: string;

  if (opts.task) {
    const client = new ScarletClient({ baseUrl: opts.server!, token: opts.token });
    const [, assignment] = await Promise.all([
      client.settings(), client.forProject(opts.project!).task(opts.task, "none"),
    ]);
    const task = assignment?.task;
    if (assignment?.checksTaskAttempts !== true) throw new Error("Update the Scarlet engine to use task-scoped editing tools.");
    const taskStartedAt = process.env.SCARLET_TASK_STARTED_AT ?? task?.startedAt;
    if (!task || task.id !== opts.task || task.projectId !== opts.project || !taskStartedAt ||
        task.startedAt !== taskStartedAt || !["claimed", "running"].includes(task.state))
      throw new Error("This task attempt is no longer active.");
    server = createScarletMcpServer(client, {
      projectId: opts.project!,
      taskId: opts.task,
      taskStartedAt,
      task,
      agent: opts.agent,
      capabilities: taskCapabilities(task, process.env.SCARLET_AGENT_CAPS),
      ...(assignment?.listener && { listener: assignment.listener }),
      ...(assignment?.watcher && { watcher: assignment.watcher }),
      ...(assignment?.imageGenerator && { imageGenerator: assignment.imageGenerator }),
      ...(process.env.SCARLET_GEMINI_DIR && { geminiDir: process.env.SCARLET_GEMINI_DIR }),
      ...(process.env.SCARLET_CODEX_HOME && { codexHome: process.env.SCARLET_CODEX_HOME }),
      ...(assignment?.taskModels?.length && { taskModels: assignment.taskModels }),
      workDir: opts.workDir,
      author,
    });
    connectedLine = `project ${opts.project} task ${opts.task} -> ${opts.server}`;
  } else {
    let client: ScarletClient;
    let fetchImpl: typeof fetch | undefined;
    let targetLabel: string;
    let reachable = true;

    if (opts.server) {
      client = new ScarletClient({ baseUrl: opts.server, token: opts.token });
      await client.settings();
      targetLabel = opts.server;
    } else {
      const desktop = createDesktopSessionClient(opts.dataDir);
      client = desktop.client;
      fetchImpl = desktop.fetch;
      try {
        await client.settings();
        targetLabel = desktop.current()!.url;
      } catch (err) {
        if (err instanceof DesktopSessionMissingError || (err instanceof Error && err.message.startsWith("Could not reach Scarlet desktop"))) {
          reachable = false;
          targetLabel = `desktop session (${desktop.sessionFile})`;
          console.error(`[scarlet-mcp] waiting for Scarlet desktop session (${desktop.sessionFile})`);
        } else {
          throw err;
        }
      }
    }

    const followLatest = !opts.project || opts.project.toLowerCase() === "latest";
    let initialProjectId: string | undefined = followLatest ? undefined : opts.project;
    if (followLatest && reachable) {
      try {
        const { projects } = await client.projects();
        initialProjectId = pickLatestProject(projects)?.id;
      } catch {
        // Resolve lazily on the first tool call.
      }
    }

    server = createScarletMcpServer(client, {
      projectId: initialProjectId,
      allowProjectSwitch: true,
      followLatest,
      agent: opts.agent,
      capabilities: agentCapabilities(opts.agent, process.env.SCARLET_AGENT_CAPS, opts.model),
      workDir: opts.workDir,
      ...(fetchImpl && { fetch: fetchImpl }),
      author,
    });
    const projectLabel = followLatest
      ? `latest project${initialProjectId ? ` (${initialProjectId})` : " (none yet)"}`
      : `project ${initialProjectId}`;
    connectedLine = `${projectLabel} -> ${targetLabel}`;
  }

  const activeTransport = transport ?? new StdioServerTransport();
  await server.connect(activeTransport);
  if (process.env.SCARLET_READY_FILE) markReady(activeTransport, process.env.SCARLET_READY_FILE);
  if (!transport) {
    process.stdin.once("end", () => { void server.close().catch(err => console.error("[scarlet-mcp] close:", err)); });
  }
  // Keep stdout clean for the protocol; diagnostics go to stderr.
  console.error(`[scarlet-mcp] connected: ${connectedLine}`);
}

const isMain = (() => {
  if (process.env.SCARLET_ENGINE_EMBEDDED) return false;
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return pathToFileURL(realpathSync(entry)).href === import.meta.url;
  } catch {
    return false;
  }
})();

if (isMain) {
  main().catch((err) => {
    console.error(`[scarlet-mcp] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
