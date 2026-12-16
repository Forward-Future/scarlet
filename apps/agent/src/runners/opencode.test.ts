import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { agentCapabilities, workspaceCapabilities } from "@scarlet/shared";
import { detect } from "../detect.js";
import { discoverModels } from "../modelCatalog.js";
import { runAgent } from "./index.js";
import { spawnLines, type SpawnHandle, type SpawnLinesOptions } from "./spawn.js";
import { isAuthError, type RunAgentOptions, type RunnerEvent } from "./types.js";

vi.mock("./spawn.js", async importOriginal => ({
  ...await importOriginal<typeof import("./spawn.js")>(), spawnLines: vi.fn(),
}));

/** The ACP messages observed through opencode acp, including separate pending and in-progress tool notifications. */
async function fixture(mode: "reply" | "ask" | "auth" | "no-session" | "cancel" | "wrong-model" | "legacy" | "startup-stall" | "prompt-stall" = "reply") {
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
          if (mode === "auth") return send({ id, error: { code: -32000, message: "test-secret" } });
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
  return { options, requests, events, launch: () => launch! };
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
  const { options, requests, launch, events } = await fixture();
  const result = await runAgent(options);
  expect(result).toMatchObject({ ok: true, sessionId: "s1", summary: "Done.", usage: { model: "demo/chosen", inputTokens: 22, outputTokens: 3 } });
  expect(launch().env).toMatchObject({ HOME: options.cwd + ".opencode", OPENCODE_DISABLE_PROJECT_CONFIG: "1" });
  expect(launch().env.SCARLET_TOKEN).toBeUndefined();
  expect(launch().env.OPENCODE_PERMISSION).toBeUndefined();
  expect(launch().env.OPENCODE_CONFIG_DIR).toBeUndefined();
  expect(launch().env.OPENCODE_AUTH_CONTENT).toContain("test-secret");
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

it("stops on an accepted question and resumes the same isolated session", async () => {
  const { options, requests } = await fixture("ask");
  expect(await runAgent({ ...options, resumeSession: "s1" })).toMatchObject({ questionPosted: true, question: "Keep it?", ok: true });
  expect(requests[1]).toMatchObject({ method: "session/resume", params: { sessionId: "s1" } });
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

it("handles login without exposing provider errors or a prompt in the catalog", async () => {
  const { options } = await fixture("auth");
  const result = await runAgent(options);
  expect(isAuthError(result.error)).toBe(true);
  expect(result.error).toContain("opencode auth login");
  expect(JSON.stringify(result)).not.toContain("test-secret");
});

it("cancels an in-flight prompt through ACP", async () => {
  const { options, requests } = await fixture("cancel");
  expect(await runAgent(options)).toMatchObject({ aborted: true, ok: false });
  expect(requests.at(-1)?.method).toBe("session/cancel");
});

it("restarts a silent OpenCode startup once without replaying work", async () => {
  const { options, requests } = await fixture("startup-stall");
  expect((await runAgent(options)).ok).toBe(true);
  expect(requests.filter(r => r.method === "initialize")).toHaveLength(2);
  expect(requests.filter(r => r.method === "session/prompt")).toHaveLength(1);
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
