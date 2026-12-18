import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { agentCapabilities, workspaceCapabilities } from "@scarlet/shared";
import { detect } from "../detect.js";
import { discoverModels } from "../modelCatalog.js";
import { runAgent } from "./index.js";
import { openCodeEnv } from "./openCodeEnv.js";
import { spawnLines, type SpawnHandle, type SpawnLinesOptions } from "./spawn.js";
import { isAuthError, type RunAgentOptions, type RunnerEvent } from "./types.js";

vi.mock("./spawn.js", async importOriginal => ({
  ...await importOriginal<typeof import("./spawn.js")>(), spawnLines: vi.fn(),
}));

/** The ACP messages observed through opencode acp, including separate pending and in-progress tool notifications. */
async function fixture(mode: "reply" | "ask" | "auth" | "no-session" | "cancel" | "wrong-model" | "legacy" | "overlap" | "startup-stall" | "prompt-stall" | "rate-limit" | "provider-400" | "context-long" | "network" | "provider-503" | "auth-401" = "reply") {
  const home = await mkdtemp(join(tmpdir(), "scarlet-opencode-"));
  onTestFinished(() => rm(home, { recursive: true, force: true }));
  const cwd = join(home, "task");
  const data = join(home, ".local", "share", "opencode");
  const config = join(home, ".config", "opencode");
  await Promise.all([mkdir(cwd), mkdir(data, { recursive: true }), mkdir(config, { recursive: true })]);
  await writeFile(join(data, "auth.json"), '{"provider":{"type":"api","key":"test-secret"}}');
  await writeFile(join(config, "opencode.jsonc"), `{
    // Bring my own provider, without my unrelated tools.
    "enabled_providers":["demo"], "provider":{"demo":{"name":"Demo"}},
    "instructions":["personal.md"], "plugin":["not-for-scarlet"], "mcp":{"private":{}}, "permission":"allow"
  }`);
  const events: RunnerEvent[] = [];
  const requests: Record<string, any>[] = [];
  const authSeen: boolean[] = [];
  const held: Array<() => void> = [];
  let launch: SpawnLinesOptions | undefined;
  const controller = new AbortController();
  const options: RunAgentOptions = {
    cwd, agent: "opencode", bin: "opencode", model: "demo/chosen", systemPrompt: "engine rules", instruction: "edit the clip",
    env: { HOME: home, SCARLET_TOKEN: "host-secret", OPENCODE_PERMISSION: '{"*":"allow"}', OPENCODE_CONFIG_DIR: "personal" },
    mcp: { command: "engine", args: ["mcp"], env: { SCARLET_TOKEN: "task-secret" } }, onEvent: e => events.push(e),
    signal: controller.signal,
  };
  const configs = (currentValue: string) => [{ id: "model", category: "model", currentValue,
    options: [{ value: "demo/other", name: "Other" }, { value: "demo/chosen", name: "Chosen" }] }];
  vi.mocked(spawnLines).mockImplementation((_file, _args, opts) => {
    launch = opts;
    let stalled = false;
    let finish!: () => void;
    const done = new Promise(resolve => { finish = () => resolve({ code: 0, stalled, timedOut: stalled, aborted: controller.signal.aborted }); });
    const send = (msg: object) => queueMicrotask(() => opts.onLine(JSON.stringify({ jsonrpc: "2.0", ...msg })));
    const update = (data: object) => send({ method: "session/update", params: { sessionId: "s1", update: data } });
    opts.signal?.addEventListener("abort", () => { opts.interrupt?.(); finish(); }, { once: true });
    const stdin = {
      write(line: string) {
        const message = JSON.parse(line);
        requests.push(message);
        const { method, id } = message;
        if ((method === "initialize" && mode === "startup-stall" && requests.length === 1)
          || (method === "session/prompt" && mode === "prompt-stall")) {
          stalled = true;
          return finish();
        }
        if (method === "initialize") send({ id, result: { protocolVersion: 1 } });
        if (method === "session/new" || method === "session/resume") {
          authSeen.push(existsSync(join(cwd + ".opencode", "data", "opencode", "auth.json")));
          if (mode === "no-session") send({ id, error: { code: -32602 } });
          else if (mode === "legacy") send({ id, result: { models: {
            currentModelId: "demo/other", availableModels: [{ modelId: "demo/other", name: "Other" }],
          } } });
          else send({ id, result: { sessionId: "s1", configOptions: configs("demo/other") } });
        }
        if (method === "session/set_config_option") {
          send({ id, result: { configOptions: configs(mode === "wrong-model" ? "demo/other" : "demo/chosen") } });
        }
        if (method === "session/prompt") {
          if (mode === "overlap") return void held.push(() => {
            update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done." } });
            send({ id, result: { stopReason: "end_turn" } });
          });
          if (mode === "auth") return send({ id, error: { code: -32000, message: "test-secret" } });
          if (mode === "auth-401") return send({ id, error: { code: -32603, message: "Authorization: Bearer raw-secret-header 401 unauthorized" } });
          if (mode === "rate-limit") return send({ id, error: { code: -32603, message: "raw-secret-header", data: { status: 429, message: "Too many requests" } } });
          if (mode === "context-long") return send({ id, error: { code: -32603, message: "prompt is too long (raw-secret-header)" } });
          if (mode === "provider-400") return send({ id, error: { code: -32603, data: { statusCode: 400, error: "bad request raw-secret-header" } } });
          if (mode === "network") return send({ id, error: { code: -32603, message: "fetch failed ECONNREFUSED raw-secret-header" } });
          if (mode === "provider-503") return send({ id, error: { code: -32603, data: { status: 503, message: "service unavailable raw-secret-header" } } });
          if (mode === "cancel") return queueMicrotask(() => controller.abort());
          send({ id: 900, method: "session/request_permission", params: {
            toolCall: { kind: "execute", title: "scarlet_project_get" },
            options: [{ kind: "allow_always", optionId: "always" }, { kind: "reject_once", optionId: "reject" }],
          } });
          const title = mode === "ask" ? "scarlet_task_question" : "scarlet_project_get";
          update({ sessionUpdate: "tool_call", title, toolCallId: "t", status: "pending", rawInput: {} });
          update({ sessionUpdate: "tool_call_update", title, toolCallId: "t", status: "in_progress", rawInput: mode === "ask" ? { text: "Keep it?" } : {} });
          update({ sessionUpdate: "tool_call_update", toolCallId: "t", status: "completed" });
          update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done." } });
          send({ id, result: { stopReason: "end_turn", usage: { inputTokens: 22, outputTokens: 3 } } });
        }
      },
      end: finish,
    };
    return { child: { stdin }, done, kill: finish } as unknown as SpawnHandle;
  });
  return { options, requests, events, authSeen, held, launch: () => launch! };
}

it("discovers OpenCode's own models and default without a Claude installation or subscription claim", async () => {
  const { options, requests } = await fixture();
  const agents = await detect({
    env: options.env, find: async name => name === "opencode" ? name : null,
    exec: async () => ({ code: 0, stdout: "1.19.6", stderr: "" }),
    fetch: async () => { throw new Error("offline"); },
  });
  const provider = agents.find(a => a.id === "opencode");
  expect(provider).toMatchObject({ installed: true, loggedIn: true, model: "demo/other", version: "1.19.6",
    models: ["demo/other", "demo/chosen"], modelLabels: { "demo/chosen": "Chosen" } });
  expect(provider?.auth).toBeUndefined();
  expect(requests.map(r => r.method)).toEqual(["initialize", "session/new"]);
});

it("isolates credentials, selects the requested model, uses only Scarlet tools and reports the reply and usage", async () => {
  const { options, requests, launch, events, authSeen } = await fixture();
  const result = await runAgent(options);
  expect(result).toMatchObject({ ok: true, sessionId: "s1", summary: "Done.", usage: { model: "demo/chosen", inputTokens: 22, outputTokens: 3 } });
  expect(launch().env).toMatchObject({ HOME: options.cwd + ".opencode", OPENCODE_DISABLE_PROJECT_CONFIG: "1" });
  expect(launch().env.SCARLET_TOKEN).toBeUndefined();
  expect(launch().env.OPENCODE_PERMISSION).toBeUndefined();
  expect(launch().env.OPENCODE_CONFIG_DIR).toBeUndefined();
  expect(launch().env.OPENCODE_AUTH_CONTENT).toContain("test-secret");
  expect(authSeen).toEqual([true]);
  expect(existsSync(join(options.cwd + ".opencode", "data", "opencode", "auth.json"))).toBe(false);
  expect(JSON.parse(launch().env.OPENCODE_CONFIG_CONTENT!)).toEqual({
    enabled_providers: ["demo"], provider: { demo: { name: "Demo" } }, permission: { "*": "deny", "scarlet_*": "allow" }, share: "disabled",
  });
  expect(requests[1]?.params.mcpServers).toEqual([{ name: "scarlet", command: "engine", args: ["mcp"], env: [{ name: "SCARLET_TOKEN", value: "task-secret" }] }]);
  expect(requests[2]).toMatchObject({ method: "session/set_config_option", params: { value: options.model } });
  expect(requests[3]?.params.prompt.map((b: { text: string }) => b.text)).toEqual([options.systemPrompt, options.instruction]);
  expect(requests.find(r => r.id === 900)?.result.outcome.optionId).toBe("reject");
  expect(events.filter(e => e.type === "tool")).toMatchObject([{ data: { tool: "scarlet.project_get" } }]);
  const caps = workspaceCapabilities(agentCapabilities("opencode"));
  expect(caps.files || caps.shell || caps.web).toBeFalsy();
  expect(caps).toMatchObject({ briefTools: true, resume: true, toolPrefix: "scarlet_" });
});

it("writes the forwarded sign-in to the isolated home and removes it after sign-out", async () => {
  const home = await mkdtemp(join(tmpdir(), "scarlet-opencode-home-"));
  const userHome = await mkdtemp(join(tmpdir(), "scarlet-opencode-user-"));
  onTestFinished(() => rm(home, { recursive: true, force: true }));
  onTestFinished(() => rm(userHome, { recursive: true, force: true }));
  const sentinel = '{"provider":{"type":"api","key":"sentinel"}}';
  const authFile = join(home, "data", "opencode", "auth.json");
  const env = await openCodeEnv({ HOME: userHome, OPENCODE_AUTH_CONTENT: sentinel }, home);
  expect(env.OPENCODE_AUTH_CONTENT).toBe(sentinel);
  expect(readFileSync(authFile, "utf8")).toBe(sentinel);
  await openCodeEnv({ HOME: userHome }, home);
  expect(existsSync(authFile)).toBe(false);
});

it("stops on an accepted question, removes the copied auth on exit, and recreates it on resume", async () => {
  const { options, requests, authSeen } = await fixture("ask");
  const authFile = join(options.cwd + ".opencode", "data", "opencode", "auth.json");
  expect(await runAgent(options)).toMatchObject({ questionPosted: true, question: "Keep it?", ok: true });
  expect(authSeen).toEqual([true]);
  expect(existsSync(authFile)).toBe(false);
  expect(existsSync(join(options.cwd + ".opencode", "session"))).toBe(true);
  expect(await runAgent({ ...options, resumeSession: "s1" })).toMatchObject({ questionPosted: true, question: "Keep it?", ok: true });
  expect(authSeen).toEqual([true, true]);
  expect(existsSync(authFile)).toBe(false);
  expect(requests[1]).toMatchObject({ method: "session/new" });
  expect(requests.find(r => r.method === "session/resume")).toMatchObject({ params: { sessionId: "s1" } });
  expect(requests.at(-1)?.method).toBe("session/cancel");
});

it("does not offer legacy model lists the OpenCode runner cannot select from", async () => {
  const { options } = await fixture("legacy");
  await expect(discoverModels("opencode", "opencode", options.env!)).rejects.toMatchObject({ reason: "invalid_response" });
});

it("refuses a silent model fallback before sending the request", async () => {
  const { options, requests } = await fixture("wrong-model");
  expect((await runAgent(options)).ok).toBe(false);
  expect(requests.some(r => r.method === "session/prompt")).toBe(false);
});

it("reports an unavailable resume to the host", async () => {
  const { options } = await fixture("no-session");
  expect(await runAgent({ ...options, resumeSession: "gone" })).toMatchObject({ ok: false, resumeFailed: true });
});

it("leaves the copied sign-in in place when the host owns its removal", async () => {
  const { options, authSeen } = await fixture();
  await runAgent({ ...options, hostOwnsAuthCleanup: true });
  expect(authSeen).toEqual([true]);
  expect(existsSync(join(options.cwd + ".opencode", "data", "opencode", "auth.json"))).toBe(true);
});

it("removes the copied sign-in only when the last of two runs sharing one home exits", async () => {
  const { options, requests, authSeen, held } = await fixture("overlap");
  const authFile = join(options.cwd + ".opencode", "data", "opencode", "auth.json");
  const first = runAgent(options);
  await vi.waitFor(() => expect(requests.filter(r => r.method === "session/prompt")).toHaveLength(1), { timeout: 30000, interval: 25 });
  const second = runAgent(options);
  await vi.waitFor(() => expect(requests.filter(r => r.method === "session/prompt")).toHaveLength(2), { timeout: 30000, interval: 25 });
  expect(authSeen).toEqual([true, true]);
  held[0]!();
  await expect(first).resolves.toMatchObject({ ok: true });
  expect(existsSync(authFile)).toBe(true);
  held[1]!();
  await expect(second).resolves.toMatchObject({ ok: true });
  expect(existsSync(authFile)).toBe(false);
});

it("handles login without exposing provider errors or a prompt in the catalog", async () => {
  const { options, authSeen } = await fixture("auth");
  const result = await runAgent(options);
  expect(isAuthError(result.error)).toBe(true);
  expect(result.error).toContain("opencode auth login");
  expect(JSON.stringify(result)).not.toContain("test-secret");
  expect(authSeen).toEqual([true]);
  expect(existsSync(join(options.cwd + ".opencode", "data", "opencode", "auth.json"))).toBe(false);
});

it("cancels an in-flight prompt through ACP", async () => {
  const { options, requests, authSeen } = await fixture("cancel");
  expect(await runAgent(options)).toMatchObject({ aborted: true, ok: false });
  expect(requests.at(-1)?.method).toBe("session/cancel");
  expect(authSeen).toEqual([true]);
  expect(existsSync(join(options.cwd + ".opencode", "data", "opencode", "auth.json"))).toBe(false);
});

it("restarts a silent OpenCode startup once without replaying work", async () => {
  const { options, requests, authSeen } = await fixture("startup-stall");
  const authFile = join(options.cwd + ".opencode", "data", "opencode", "auth.json");
  expect((await runAgent(options)).ok).toBe(true);
  expect(requests.filter(r => r.method === "initialize")).toHaveLength(2);
  expect(requests.filter(r => r.method === "session/prompt")).toHaveLength(1);
  expect(authSeen).toEqual([true]);
  expect(existsSync(authFile)).toBe(false);
});

it("never replays a prompt when OpenCode stops answering", async () => {
  const { options, requests } = await fixture("prompt-stall");
  expect(await runAgent(options)).toMatchObject({ ok: false, stalled: true });
  expect(requests.filter(r => r.method === "initialize")).toHaveLength(1);
});

it("respects a custom OpenCode stall limit on the first launch", async () => {
  const { options, requests, launch } = await fixture("startup-stall");
  expect(await runAgent({ ...options, stallMs: 12000 })).toMatchObject({ ok: false, stalled: true });
  expect(launch().stallMs).toBe(12000);
  expect(requests.map(r => r.method)).toEqual(["initialize"]);
});

it.each([
  ["auth-401", /opencode auth login/i],
  ["rate-limit", /usage limit or rate limit/i],
  ["context-long", /prompt is too long/i],
  ["provider-400", /provider rejected the request/i],
  ["network", /network error/i],
  ["provider-503", /overloaded or returning an internal server error/i],
] as const)("classifies OpenCode %s errors into fixed safe messages without leaking provider payloads", async (mode, expected) => {
  const { options } = await fixture(mode);
  const result = await runAgent(options);
  expect(result.ok).toBe(false);
  expect(result.error).toMatch(expected);
  expect(JSON.stringify(result)).not.toContain("raw-secret-header");
});
