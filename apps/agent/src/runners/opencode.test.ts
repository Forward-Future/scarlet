import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { link, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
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
vi.mock("node:fs/promises", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, symlink: vi.fn(fs.symlink), link: vi.fn(fs.link), rm: vi.fn(fs.rm) };
});

type SignIns = Record<string, Record<string, unknown>>;
const oauth = (n: number) => ({ type: "oauth", refresh: `refresh-${n}`, access: `access-${n}`, expires: n });
const dataFolder = (env: NodeJS.ProcessEnv) => join(env.XDG_DATA_HOME ?? join(env.HOME!, ".local", "share"), "opencode");

/** How OpenCode 1 keeps its sign-ins: in `auth.json`, though it reads the variable instead for as long as that is set. */
function openCode1(env: NodeJS.ProcessEnv) {
  const file = join(dataFolder(env), "auth.json");
  const all = (): SignIns => JSON.parse(env.OPENCODE_AUTH_CONTENT || (existsSync(file) ? readFileSync(file, "utf8") : "{}"));
  const save = (signIns: SignIns) => {
    mkdirSync(dataFolder(env), { recursive: true });
    writeFileSync(file, JSON.stringify(signIns));
  };
  return { all, save, renew: (provider: string, tokens: object) => save({ ...all(), [provider]: { ...all()[provider], ...tokens } }) };
}

/** Version 1 makes this table in its database as well, and leaves it empty. */
const CREDENTIAL = `CREATE TABLE IF NOT EXISTS credential (id TEXT PRIMARY KEY, integration_id TEXT, label TEXT NOT NULL, value TEXT NOT NULL,
  connector_id TEXT, method_id TEXT, active INTEGER, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL)`;

/** How OpenCode 2 does: in its database, which takes in `auth.json` once. It never reads that again, nor the variable. */
function openCode2(env: NodeJS.ProcessEnv) {
  const file = join(dataFolder(env), "opencode.db");
  const query = (sql: string, ...values: (string | number | null)[]) => {
    const db = new DatabaseSync(file);
    try {
      return db.prepare(sql).all(...values);
    } finally {
      db.close();
    }
  };
  /** Another account of a provider has another id. The one in use is the active one, or the newest. */
  const add = (provider: string, value: object, active: number | null = 1, id = provider) => query(
    "INSERT INTO credential (id, integration_id, label, value, active, time_created, time_updated) VALUES (?, ?, 'default', ?, ?, 1, 1)",
    id, provider, JSON.stringify(value), active);
  mkdirSync(dataFolder(env), { recursive: true });
  query("PRAGMA journal_mode = WAL");
  query(CREDENTIAL);
  if (!query("SELECT 1 FROM sqlite_master WHERE name = 'kv'").length) {
    query("CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL)");
    const old = openCode1({ ...env, OPENCODE_AUTH_CONTENT: "" }).all();
    for (const [provider, { type, key, metadata, token, refresh, access, expires, accountId }] of Object.entries(old)) add(provider,
      type === "oauth" ? { type, methodID: "imported", refresh, access, expires, ...(accountId ? { metadata: { accountID: accountId } } : {}) }
        : { type: "key", key: token ?? key, metadata }, null);
  }
  return {
    add,
    all: (): SignIns => Object.fromEntries(query("SELECT integration_id, value FROM credential ORDER BY active, time_created, id")
      .map(row => [row.integration_id, JSON.parse(row.value as string)])),
    renew: (provider: string, tokens: object) => query(`UPDATE credential SET value = json_patch(value, ?) WHERE id =
      (SELECT id FROM credential WHERE integration_id = ? ORDER BY active DESC, time_created DESC, id DESC)`, JSON.stringify(tokens), provider),
    signOut: (provider: string) => query("DELETE FROM credential WHERE integration_id = ?", provider),
  };
}

/** What the launched OpenCode does besides answering: as it starts, as it works, and the models it adds to the list. */
interface Program {
  version?: string;
  start?: (env: NodeJS.ProcessEnv) => void;
  turn?: (env: NodeJS.ProcessEnv) => void | Promise<void>;
  models?: (env: NodeJS.ProcessEnv) => string[];
}

/** The ACP messages observed through opencode acp, including separate pending and in-progress tool notifications. */
async function fixture(mode: "reply" | "ask" | "ask-unanswered" | "auth" | "no-session" | "cancel" | "wrong-model" | "legacy" | "overlap" | "startup-stall" | "prompt-stall" | "rate-limit" | "provider-400" | "context-long" | "network" | "provider-503" | "auth-401" = "reply", program: Program = {}) {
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
  let given: SignIns = {};
  const controller = new AbortController();
  const options: RunAgentOptions = {
    cwd, agent: "opencode", bin: "opencode", model: "demo/chosen", systemPrompt: "engine rules", instruction: "edit the clip",
    env: { HOME: home, SCARLET_TOKEN: "host-secret", OPENCODE_PERMISSION: '{"*":"allow"}', OPENCODE_CONFIG_DIR: "personal" },
    mcp: { command: "engine", args: ["mcp"], env: { SCARLET_TOKEN: "task-secret" } }, onEvent: e => events.push(e),
    signal: controller.signal,
  };
  const configs = (currentValue: string) => [{ id: "model", category: "model", currentValue,
    options: [{ value: "demo/other", name: "Other" }, { value: "demo/chosen", name: "Chosen" },
      ...(program.models?.(launch!.env) ?? []).map(value => ({ value, name: value }))] }];
  vi.mocked(spawnLines).mockImplementation((_file, _args, opts) => {
    launch = opts;
    given = openCode1(opts.env).all();
    let stalled = false;
    program.start?.(opts.env);
    let finish!: () => void;
    const done = new Promise(resolve => { finish = () => resolve({ code: 0, stalled, timedOut: stalled, aborted: controller.signal.aborted }); });
    const send = (msg: object) => queueMicrotask(() => opts.onLine(JSON.stringify({ jsonrpc: "2.0", ...msg })));
    const update = (data: object) => send({ method: "session/update", params: { sessionId: "s1", update: data } });
    let turn: number | undefined;
    const answer = (stopReason: string) => send({ id: turn, result: { stopReason, usage: { inputTokens: 22, outputTokens: 3 } } });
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
        if (method === "initialize") send({ id, result: { protocolVersion: 1, ...(program.version && { agentInfo: { name: "OpenCode", version: program.version } }) } });
        if (method === "session/new" || method === "session/resume") {
          authSeen.push(existsSync(join(cwd + ".opencode", "data", "opencode", "auth.json")));
          if (mode === "no-session") send({ id, error: { code: -32602 } });
          else if (mode === "legacy") send({ id, result: { models: {
            currentModelId: "demo/other", availableModels: [{ modelId: "demo/other", name: "Other" }],
          } } });
          else send({ id, result: { sessionId: "s1", configOptions: configs("demo/other") } });
        }
        if (method === "session/set_config_option") {
          send({ id, result: { configOptions: configs(mode === "wrong-model" ? "demo/other" : message.params.value) } });
        }
        if (method === "session/cancel" && mode === "ask") answer("cancelled");
        if (method === "session/prompt") {
          if (mode === "overlap") return void held.push(() => {
            update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done." } });
            send({ id, result: { stopReason: "end_turn" } });
          });
          turn = id;
          const worked = Promise.resolve(program.turn?.(opts.env));
          const asks = mode === "ask" || mode === "ask-unanswered";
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
          const title = asks ? "scarlet_task_question" : "scarlet_project_get";
          update({ sessionUpdate: "tool_call", title, toolCallId: "t", status: "pending", rawInput: {} });
          update({ sessionUpdate: "tool_call_update", title, toolCallId: "t", status: "in_progress", rawInput: asks ? { text: "Keep it?" } : {} });
          update({ sessionUpdate: "tool_call_update", toolCallId: "t", status: "completed" });
          update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done." } });
          if (!asks) void worked.then(() => answer("end_turn"));
        }
      },
      end: finish,
    };
    return { child: { stdin }, done, kill: finish } as unknown as SpawnHandle;
  });
  return { options, requests, events, authSeen, held, launch: () => launch!, given: () => given };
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
  const { options, requests, launch, events, authSeen, given } = await fixture();
  const result = await runAgent(options);
  expect(result).toMatchObject({ ok: true, sessionId: "s1", summary: "Done.", usage: { model: "demo/chosen", inputTokens: 22, outputTokens: 3 } });
  expect(launch().env).toMatchObject({ HOME: options.cwd + ".opencode", OPENCODE_DISABLE_PROJECT_CONFIG: "1" });
  expect(launch().env.SCARLET_TOKEN).toBeUndefined();
  expect(launch().env.OPENCODE_PERMISSION).toBeUndefined();
  expect(launch().env.OPENCODE_CONFIG_DIR).toBeUndefined();
  expect(launch().env.OPENCODE_AUTH_CONTENT).toBeUndefined();
  expect(given()).toEqual({ provider: { type: "api", key: "test-secret" } });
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
  const { env } = await openCodeEnv({ HOME: userHome, OPENCODE_AUTH_CONTENT: sentinel }, home, "opencode");
  expect(env.OPENCODE_AUTH_CONTENT).toBe(sentinel);
  expect(readFileSync(authFile, "utf8")).toBe(sentinel);
  await openCodeEnv({ HOME: userHome }, home, "opencode");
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

it("stops on an accepted question with the tokens used until then, and resumes the same isolated session", async () => {
  const { options, requests, events } = await fixture("ask");
  const onUsage = vi.fn();
  const result = await runAgent({ ...options, resumeSession: "s1", onUsage });
  expect(result).toMatchObject({ questionPosted: true, question: "Keep it?", ok: true, summary: "" });
  // They come in the answer to the cancelled turn. What the model wrote after asking is left out.
  expect(result.usage).toMatchObject({ model: "demo/chosen", inputTokens: 22, outputTokens: 3 });
  expect(onUsage.mock.calls).toEqual([[result.usage]]);
  expect(events.at(-1)).toMatchObject({ type: "question", text: "Keep it?" });
  expect(requests[1]).toMatchObject({ method: "session/resume", params: { sessionId: "s1" } });
  expect(requests.at(-1)?.method).toBe("session/cancel");
});

it("ends on the question when OpenCode never answers the turn it cancelled", async () => {
  const { options } = await fixture("ask-unanswered");
  const result = await runAgent(options);
  expect(result).toMatchObject({ questionPosted: true, question: "Keep it?", ok: true });
  expect(result.usage).toBeUndefined();
});

it("counts every step of an OpenCode 1 turn, though its answer has the tokens of the last one only", async () => {
  const { options } = await fixture("reply", { turn: env => {
    mkdirSync(dataFolder(env), { recursive: true });
    const db = new DatabaseSync(join(dataFolder(env), "opencode.db"));
    db.exec("CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL)");
    const message = (id: string, data: object, created = Date.now(), session = "s1") => db.prepare("INSERT INTO message VALUES (?, ?, ?, ?, ?)")
      .run(id, session, created, created, JSON.stringify({ time: { created }, ...data }));
    const tokens = (input: number, output: number, reasoning = 0, read = 0, write = 0) => ({ role: "assistant", tokens: { input, output, reasoning, cache: { read, write } } });
    // The engine has the tokens of the attempt before this one already.
    message("m1", tokens(7000, 70), 1);
    message("m2", tokens(9000, 90), Date.now(), "another-session");
    message("m3", { role: "user" });
    message("m4", tokens(40_000, 500, 60, 8000, 900));
    message("m5", tokens(22, 3));
    db.close();
  } });
  const onUsage = vi.fn();
  const result = await runAgent({ ...options, resumeSession: "s1", onUsage });
  expect(result.usage).toEqual({ model: "demo/chosen", inputTokens: 40_022, outputTokens: 563, reasoningTokens: 60, cacheReadTokens: 8000, cacheWriteTokens: 900 });
  expect(onUsage.mock.calls).toEqual([[result.usage]]);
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

it("shares an OpenCode 1 sign-in, so that one renewed in a request works in the next and for the user", async () => {
  const used: unknown[] = [];
  const { options } = await fixture("reply", { turn: env => {
    used.push(openCode1(env).all().openai!.refresh);
    openCode1(env).renew("openai", oauth(used.length + 1));
  } });
  const mine = openCode1(options.env!);
  const other = { type: "api", key: "test-secret" };
  mine.save({ openai: { ...oauth(1), accountId: "account" }, other });
  await runAgent(options);
  await runAgent(options);
  expect(used).toEqual(["refresh-1", "refresh-2"]);
  expect(mine.all()).toEqual({ openai: { ...oauth(3), accountId: "account" }, other });
});

it("copies an OpenCode 1 sign-in where it can't be linked, and gives a renewed one back unless the user's changed meanwhile", async () => {
  let meanwhile = () => {};
  const { options } = await fixture("reply", { turn: env => { openCode1(env).renew("openai", oauth(2)); meanwhile(); } });
  const mine = openCode1(options.env!);
  const other = { type: "api", key: "test-secret" };
  const run = async (signIns: SignIns) => {
    mine.save(signIns);
    vi.mocked(symlink).mockRejectedValueOnce(new Error("EPERM"));
    vi.mocked(link).mockRejectedValueOnce(new Error("EXDEV"));
    await runAgent(options);
    return mine.all();
  };
  expect(await run({ openai: oauth(1), other })).toEqual({ openai: oauth(2), other });
  meanwhile = () => mine.save({ other });
  expect(await run({ openai: oauth(1), other })).toEqual({ other });
  meanwhile = () => mine.save({ openai: oauth(9) });
  expect(await run({ openai: oauth(1), other })).toEqual({ openai: oauth(9) });
  expect(await readdir(dataFolder(options.env!))).toEqual(["auth.json"]);
});

it("gives an OpenCode 1 request that works on a copy what the user renews meanwhile", async () => {
  let seen: SignIns = {};
  const { options } = await fixture("reply", { turn: async env => {
    openCode1(options.env!).save({ openai: oauth(9) });
    await vi.waitFor(() => expect(openCode1(env).all().openai).toEqual(oauth(9)), 4000).catch(() => {});
    seen = openCode1(env).all();
  } });
  openCode1(options.env!).save({ openai: oauth(1) });
  vi.mocked(symlink).mockRejectedValueOnce(new Error("EPERM"));
  vi.mocked(link).mockRejectedValueOnce(new Error("EXDEV"));
  await runAgent(options);
  expect(seen).toEqual({ openai: oauth(9) });
});

it("passes on the sign-ins the user's own environment sets, and keeps them out of their file", async () => {
  const { options, launch } = await fixture("reply", { turn: env => openCode1(env).renew("openai", oauth(2)) });
  const mine = openCode1(options.env!).all();
  const content = JSON.stringify({ openai: oauth(1) });
  await runAgent({ ...options, env: { ...options.env, OPENCODE_AUTH_CONTENT: content } });
  expect(launch().env.OPENCODE_AUTH_CONTENT).toBe(content);
  expect(openCode1(options.env!).all()).toEqual(mine);
});

/** OpenCode 2, with a model for each provider it is signed in to, and the user's own database. */
async function fixture2(turn: Program["turn"] = () => {}) {
  const made = await fixture("reply", { version: "2.5.1", start: openCode2, models: env => Object.keys(openCode2(env).all()).map(id => `${id}/model`), turn });
  const file = join(dataFolder(made.options.env!), "auth.json");
  await rm(file);
  return { ...made, options: { ...made.options, model: "openai/model" }, file, mine: () => openCode2(made.options.env!) };
}

it("lists the models of the providers signed in to with OpenCode 2", async () => {
  const { options, mine } = await fixture2();
  mine().add("openai", oauth(1));
  expect((await discoverModels("opencode", "opencode", options.env!))?.models).toContain("openai/model");
});

it("gives OpenCode 2 the sign-ins the user's own environment sets as well, though it doesn't read them itself", async () => {
  const seen: SignIns[] = [];
  const { options, mine } = await fixture2(env => { seen.push(openCode2(env).all()); openCode2(env).renew("openai", oauth(9)); });
  mine().add("openai", oauth(1));
  mine().add("azure", { type: "key", key: "test-secret" });
  const env = { ...options.env, OPENCODE_AUTH_CONTENT: JSON.stringify({ openai: oauth(5), xai: { type: "api", key: "test-secret" } }) };
  await runAgent({ ...options, env });
  await runAgent({ ...options, env, resumeSession: "s1" });
  expect(seen).toHaveLength(2);
  for (const signIns of seen) expect(signIns).toMatchObject({ openai: oauth(5), azure: { type: "key", key: "test-secret" }, xai: { type: "key", key: "test-secret" } });
  expect(mine().all()).toEqual({ openai: oauth(1), azure: { type: "key", key: "test-secret" } });
});

it("runs with the accounts chosen in OpenCode 2, and gives a renewed sign-in back", async () => {
  const { options, given, mine } = await fixture2(env => openCode2(env).renew("openai", oauth(2)));
  const account = { methodID: "chatgpt-browser", metadata: { accountID: "account" } };
  mine().add("openai", { ...oauth(1), ...account });
  mine().add("openai", oauth(7), 0, "zz-another-account");
  mine().add("azure", { type: "key", key: "test-secret", metadata: { resourceName: "video" }, configuration: { region: "north", beta: true } });
  mine().add("https://gateway.example.com", { type: "key", key: "test-secret" });
  mine().add("azure-cli", { type: "external" });
  expect(await runAgent(options)).toMatchObject({ ok: true });
  // In the form it takes them in from as it makes the run's own database.
  expect(given()).toEqual({
    openai: { ...oauth(1), accountId: "account" }, azure: { type: "api", key: "test-secret", metadata: { resourceName: "video", region: "north" } },
    "https://gateway.example.com": { type: "wellknown", key: "", token: "test-secret" },
  });
  expect(mine().all().openai).toEqual({ ...oauth(2), ...account });
});

it("leaves the user's OpenCode 2 sign-in alone when they renewed it or signed out during the request", async () => {
  let meanwhile = () => {};
  const { options, mine } = await fixture2(env => { openCode2(env).renew("openai", oauth(2)); meanwhile(); });
  mine().add("openai", oauth(1));
  meanwhile = () => mine().renew("openai", oauth(9));
  await runAgent(options);
  expect(mine().all().openai).toEqual(oauth(9));
  meanwhile = () => mine().signOut("openai");
  await runAgent(options);
  expect(mine().all().openai).toBeUndefined();
});

it("gives a sign-in renewed during a request back while that still runs, each time, and never one used up before", async () => {
  const given: unknown[] = [];
  // Some issuers give a sign-in no end.
  const endless = (n: number) => ({ ...oauth(n), expires: 0 });
  const { options, mine } = await fixture2(async env => {
    const own = openCode2(env);
    for (const n of [2, 3]) {
      own.renew("openai", oauth(n));
      own.renew("gateway", endless(n));
      await vi.waitFor(() => expect(mine().all()).toEqual({ openai: oauth(n), gateway: endless(n) }), 4000).catch(() => {});
      given.push(mine().all().openai!.refresh, mine().all().gateway!.refresh);
    }
    own.renew("openai", oauth(1));
  });
  mine().add("openai", oauth(1));
  mine().add("gateway", endless(1));
  await runAgent(options);
  expect(given).toEqual(["refresh-2", "refresh-2", "refresh-3", "refresh-3"]);
  expect(mine().all().openai).toEqual(oauth(3));
});

it("passes a renewed sign-in on to the other requests that run on it, from one of them or the user", async () => {
  const seen: unknown[] = [];
  let runs = 0;
  let bothRun = () => {};
  const both = new Promise<void>(resolve => { bothRun = resolve; });
  const { options, mine } = await fixture2(async env => {
    const own = openCode2(env);
    if (runs++) bothRun();
    else await both.then(() => own.renew("openai", oauth(2)));
    for (const n of [2, 9]) {
      await vi.waitFor(() => expect(own.all().openai!.refresh).toBe(`refresh-${n}`), 4000).catch(() => {});
      seen.push(own.all().openai!.refresh);
      if (seen.length === 2) mine().renew("openai", oauth(9));
    }
  });
  mine().add("openai", oauth(1));
  await Promise.all([runAgent(options), runAgent({ ...options, cwd: `${options.cwd}-2` })]);
  expect(seen).toEqual(["refresh-2", "refresh-2", "refresh-9", "refresh-9"]);
});

it("saves a sign-in renewed by an attempt cut short before that could give it back, unless the user's changed since", async () => {
  const seen: unknown[] = [];
  const { options, mine, launch } = await fixture2(env => { seen.push(openCode2(env).all().openai!.refresh); });
  mine().add("openai", oauth(1));
  await runAgent(options);
  openCode2(launch().env).renew("openai", oauth(2));
  await runAgent({ ...options, resumeSession: "s1" });
  openCode2(launch().env).renew("openai", oauth(3));
  await runAgent(options);
  expect(mine().all().openai).toEqual(oauth(3));
  openCode2(launch().env).renew("openai", oauth(9));
  mine().renew("openai", oauth(4));
  await runAgent(options);
  expect(mine().all().openai).toEqual(oauth(4));
  expect(seen).toEqual(["refresh-1", "refresh-2", "refresh-3", "refresh-4"]);
});

it("starts a new session with every provider signed in to by then, though an earlier attempt left its database", async () => {
  const { options, mine } = await fixture2();
  mine().add("openai", oauth(1));
  await runAgent(options);
  mine().add("xai", { type: "key", key: "test-secret" });
  expect(await runAgent({ ...options, model: "xai/model" })).toMatchObject({ ok: true });
});

it("brings the sign-ins of an earlier attempt up to date where Windows can't remove its database", async () => {
  const seen: SignIns[] = [];
  const { options, mine } = await fixture2(env => { seen.push(openCode2(env).all()); });
  mine().add("openai", oauth(1));
  await runAgent(options);
  mine().renew("openai", oauth(2));
  vi.mocked(rm).mockRejectedValueOnce(new Error("EBUSY"));
  await runAgent(options);
  expect(seen).toEqual([{ openai: { ...oauth(1), methodID: "imported" } }, { openai: oauth(2) }]);
});

it("resumes an OpenCode 2 session with what the user is signed in with by then", async () => {
  const seen: SignIns[] = [];
  const { options, mine } = await fixture2(env => { seen.push(openCode2(env).all()); });
  mine().add("openai", oauth(1));
  mine().add("azure", { type: "key", key: "test-secret" });
  await runAgent(options);
  mine().renew("openai", oauth(2));
  mine().signOut("azure");
  await runAgent({ ...options, resumeSession: "s1" });
  expect(seen[0]).toHaveProperty("azure");
  expect(seen[1]).not.toHaveProperty("azure");
  expect(seen[1]!.openai).toEqual(oauth(2));
});

it("gives OpenCode 2 the sign-ins in auth.json while the user's own has no database, and a renewed one back", async () => {
  const seen: SignIns[] = [];
  const { options, file } = await fixture2(env => {
    seen.push(openCode2(env).all());
    openCode2(env).renew("openai", oauth(seen.length + 1));
  });
  const mine = openCode1(options.env!);
  mine.save({ openai: oauth(1), other: { type: "api", key: "test-secret" } });
  await runAgent(options);
  await runAgent({ ...options, resumeSession: "s1" });
  expect(seen.map(all => all.openai!.refresh)).toEqual(["refresh-1", "refresh-2"]);
  expect(mine.all()).toEqual({ openai: oauth(3), other: { type: "api", key: "test-secret" } });
  expect(await readdir(dirname(file))).toEqual(["auth.json"]);
});

it("resumes an OpenCode 2 session with what auth.json has by then, where the user's own has no database", async () => {
  const seen: SignIns[] = [];
  const { options } = await fixture2(env => { seen.push(openCode2(env).all()); });
  const mine = openCode1(options.env!);
  const gateway = "https://gateway.example.com";
  const api = (key: string) => ({ type: "api", key });
  mine.save({ openai: oauth(1), other: api("old"), [gateway]: { type: "wellknown", key: "KEY", token: "old" }, xai: api("old") });
  await runAgent(options);
  mine.save({ openai: { ...oauth(2), accountId: "another" }, other: api("new"), [gateway]: { type: "wellknown", key: "KEY", token: "new" }, xai: oauth(3) });
  await runAgent({ ...options, resumeSession: "s1" });
  mine.save({ openai: api("instead") });
  await runAgent({ ...options, resumeSession: "s1" });
  const key = (value: string) => ({ type: "key", key: value });
  expect(seen[0]!.xai).toEqual(key("old"));
  // How an account was signed in to isn't in the file, and version 2 can't use one without.
  expect(seen[1]).toEqual({ openai: { ...oauth(2), methodID: "imported", metadata: { accountID: "another" } }, other: key("new"), [gateway]: key("new") });
  expect(seen[2]).toEqual({ openai: key("instead") });
});

it.skipIf(process.platform === "win32")("goes by the version that runs, once OpenCode 2 has taken in the user's sign-ins", async () => {
  const seen: SignIns[] = [];
  const { options, file, mine } = await fixture2(env => { seen.push(openCode1(env).all()); });
  const run = async (version: string) => {
    const bin = join(options.env!.HOME!, version);
    await writeFile(bin, `#!/bin/sh\necho ${version}`, { mode: 0o700 });
    await runAgent({ ...options, bin });
  };
  openCode1(options.env!).save({ openai: oauth(5) });
  const left = new DatabaseSync(join(dirname(file), "opencode.db"));
  left.exec(CREDENTIAL);
  left.close();
  await run("2.5.1");
  mine().add("openai", oauth(1), 1, "signed-in-again");
  await run("1.19.6");
  await run("2.5.1");
  expect(seen).toEqual([{ openai: oauth(5) }, { openai: oauth(5) }, { openai: oauth(1) }]);
});
