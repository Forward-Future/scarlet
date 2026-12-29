import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { acquireGeminiAuthGate } from "./geminiAuthGate.js";
import { discoverModels, ModelCatalogError } from "./modelCatalog.js";
import { privateDirectory } from "./private-files.js";
import type * as PrivateFiles from "./private-files.js";
import { spawnLines, type SpawnHandle } from "./runners/spawn.js";

vi.mock("./runners/spawn.js", () => ({
  spawnLines: vi.fn(),
  errMsg: (e: unknown) => e instanceof Error ? e.message : String(e),
}));
vi.mock("./private-files.js", async (importOriginal) => {
  const actual = await importOriginal<typeof PrivateFiles>();
  return { ...actual, privateDirectory: vi.fn(async () => {}) };
});
afterEach(() => vi.clearAllMocks());

/** Drive the same stdin/stdout exchange on platforms with and without these CLIs installed. */
function peer(reply: (request: Record<string, any>) => unknown, killed = vi.fn()) {
  const requests: Array<Record<string, any>> = [];
  vi.mocked(spawnLines).mockImplementation((_file, _args, opts) => {
    let finish!: () => void;
    const done = new Promise<void>((resolve) => { finish = resolve; });
    const stdin = {
      write(line: string) {
        const request = JSON.parse(line);
        requests.push(request);
        const response = reply(request);
        if (response) queueMicrotask(() => opts.onLine(JSON.stringify(response)));
      },
      end: finish,
    };
    return { child: { stdin }, done, kill: () => { killed(); finish(); } } as unknown as SpawnHandle;
  });
  return requests;
}

it("reads every Codex page, preserves CLI IDs and labels, and includes the ones Codex hides from its own picker", async () => {
  const requests = peer(({ id, method, params }) => {
    if (method === "initialized") return;
    const result = method === "initialize" ? {} : params.cursor
      ? { data: [{ model: "other/model:2", displayName: "Other", additionalSpeedTiers: ["turbo"] }], nextCursor: null }
      : { data: [{ model: "first", displayName: "First", isDefault: true,
        supportedReasoningEfforts: [{ reasoningEffort: "ultra", description: "Think longer" }, { reasoningEffort: "--unsafe" }],
        serviceTiers: [{ id: "priority", name: "Fast", description: "Higher usage" }], additionalSpeedTiers: ["fast"],
        defaultReasoningEffort: "ultra", defaultServiceTier: "priority" }, { model: "private", displayName: "Private", hidden: true }], nextCursor: "page2" };
    return { id, result };
  });
  expect(await discoverModels("codex", "codex", {})).toEqual({
    model: "first", modelOptions: {
      first: { efforts: [{ id: "ultra", description: "Think longer" }], speeds: [{ id: "priority", label: "Fast", description: "Higher usage" }], defaultEffort: "ultra", defaultSpeed: "priority" },
      private: { efforts: [], speeds: [] },
      "other/model:2": { efforts: [], speeds: [{ id: "turbo" }] },
    },
    models: ["first", "private", "other/model:2"], modelLabels: { first: "First", private: "Private", "other/model:2": "Other" },
  });
  expect(requests.map((r) => r.method)).toEqual(["initialize", "initialized", "model/list", "model/list"]);
  expect(requests.filter((r) => r.method === "model/list").map((r) => r.params.includeHidden)).toEqual([true, true]);
});

it("uses the installed Codex image tool and honors a session that rules it out", async () => {
  peer(({ id, method }) => method === "initialized" ? undefined : { id, result: method === "initialize" ? {} : { data: [
    { model: "sample-model", displayName: "Maker" },
    { model: "sample-other", displayName: "Other", supportsImageGeneration: false },
  ] } });
  const catalog = vi.mocked(spawnLines).getMockImplementation()!;
  vi.mocked(spawnLines).mockImplementation((file, args, opts) => {
    if (args[0] !== "features") return catalog(file, args, opts);
    opts.onLine("image_generation      stable       true");
    return { child: {}, done: Promise.resolve({ code: 0 }) } as unknown as SpawnHandle;
  });
  const found = await discoverModels("codex", "codex", {});
  expect(found?.modelOptions?.["sample-model"]?.imageGeneration).toBe(true);
  expect(found?.modelOptions?.["sample-other"]?.imageGeneration).toBe(false);
});

it("reads each entry's current input types on every refresh without inferring any from its name", async () => {
  let inputs: unknown[] = ["text", " Image ", "image", "file", null];
  const requests = peer(({ id, method }) => {
    if (method === "initialized") return;
    return { id, result: method === "initialize" ? {} : { data: [
      { model: "first", displayName: "First", inputModalities: inputs },
      { model: "second", displayName: "Second", inputModalities: [] },
      { model: "third", displayName: "Audio and Video" },
      { model: "fourth", displayName: "Fourth", inputModalities: null },
    ] } };
  });
  const first = await discoverModels("codex", "codex", {});
  expect(first?.modelOptions?.first?.inputModalities).toEqual(["text", "image"]);
  expect(first?.modelOptions?.second).not.toHaveProperty("inputModalities");
  expect(first?.modelOptions?.third).not.toHaveProperty("inputModalities");
  expect(first?.modelOptions?.fourth).not.toHaveProperty("inputModalities");
  inputs = ["text", "audio"];
  const next = await discoverModels("codex", "codex", {});
  expect(next?.modelOptions?.first?.inputModalities).toEqual(inputs);
  expect(requests.filter(r => r.method === "model/list")).toHaveLength(2);
});

it("removes the folder a list left behind when Scarlet was stopped, with the sign-ins in it, and leaves one still in use", async () => {
  const old = await mkdtemp(join(tmpdir(), "scarlet-models-"));
  const inUse = await mkdtemp(join(tmpdir(), "scarlet-models-"));
  onTestFinished(() => Promise.all([old, inUse].map(dir => rm(dir, { recursive: true, force: true }))));
  await writeFile(join(old, "auth.json"), "{}");
  const hourAgo = new Date(Date.now() - 3_600_000);
  await utimes(old, hourAgo, hourAgo);
  peer(({ id, method }) => method === "initialized" ? undefined : { id, result: method === "initialize" ? {} : { data: [] } });
  await discoverModels("codex", "codex", {});
  const left = await readdir(tmpdir());
  expect(left).toContain(basename(inUse));
  expect(left).not.toContain(basename(old));
});

it("keeps input types specific to the advertised alias or session choice", async () => {
  peer(r => ({ type: "control_response", response: { request_id: r.request_id, response: { models: [
    { value: "default", displayName: "Default", inputModalities: ["text"] },
    { value: "first", displayName: "First", inputModalities: ["image"] },
  ] } } }));
  const aliases = await discoverModels("claude", "claude", {});
  expect(aliases?.modelOptions?.[""]?.inputModalities).toEqual(["text"]);
  expect(aliases?.modelOptions?.first?.inputModalities).toEqual(["image"]);

  peer(({ id, method }) => ({ id, result: method === "initialize" ? {} : {
    configOptions: [{ id: "model", options: [{ value: "first", inputModalities: ["video"] }, { value: "second" }] }],
    models: { availableModels: [
      { modelId: "first", name: "First", inputModalities: ["text"] },
      { modelId: "second", name: "Second", inputModalities: ["audio"] },
    ] },
  } }));
  const choices = await discoverModels("gemini", "agy", {});
  expect(choices?.modelOptions?.first?.inputModalities).toEqual(["video"]);
  expect(choices?.modelOptions?.second?.inputModalities).toEqual(["audio"]);
});

it("reads Claude picker aliases, keeps resolved targets for aliases only, and lets the CLI finish saving its login", async () => {
  const killed = vi.fn();
  peer((r) => ({ type: "control_response", response: { request_id: r.request_id, response: {
    models: [{ value: "default", displayName: "Default", resolvedModel: "sample-opus-v1", supportedEffortLevels: ["high"] },
      { value: "sonnet", displayName: "Sonnet", resolvedModel: "sample-sonnet-v1", supportsFastMode: true, supportsEffort: false, supportedEffortLevels: ["low"] },
      { value: "sample-model[1m]", displayName: "Sample", resolvedModel: "sample-model" }],
  } } }), killed);
  expect(await discoverModels("claude", "claude", {})).toEqual({
    models: ["sonnet", "sample-model[1m]"],
    modelLabels: { "": "Default", sonnet: "Sonnet", "sample-model[1m]": "Sample" },
    modelOptions: {
      "": { efforts: [{ id: "high" }], speeds: [], resolvedModel: "sample-opus-v1" },
      sonnet: { efforts: [], speeds: [{ id: "standard", label: "Standard" }, { id: "fast", label: "Fast" }], resolvedModel: "sample-sonnet-v1" },
      "sample-model[1m]": { efforts: [], speeds: [] },
    },
  });
  expect(killed).not.toHaveBeenCalled();
});

it("reads the effort Claude Code runs each model at, for the editor's own models too, and does without on an older CLI", async () => {
  const runsAt: Record<string, string | null> = { start: "medium", opus: "medium", older: "high", added: "xhigh", plain: null };
  const levels = ["low", "medium", "high", "xhigh"];
  let model = "start";
  let knows = true;
  const requests = peer(({ request_id, request }) => {
    const reply = (response: object) => ({ type: "control_response", response: { subtype: "success", request_id, response } });
    if (request.subtype === "initialize") return reply({ models: [
      { value: "default", displayName: "Default", resolvedModel: "sample-default-v1", supportedEffortLevels: levels, inputModalities: ["text"] },
      { value: "opus", displayName: "Opus", supportedEffortLevels: levels },
      { value: "older", displayName: "Older", supportedEffortLevels: levels },
      { value: "plain", displayName: "Plain" },
    ] });
    if (!knows) return { type: "control_response", response: { subtype: "error", request_id, error: "Unsupported control request subtype" } };
    if (request.subtype === "apply_flag_settings") model = request.settings.model;
    return reply(request.subtype === "get_settings" ? { applied: { model, effort: runsAt[model] } } : {});
  });
  const catalog = await discoverModels("claude", "claude", {}, ["added", "opus", "--unsafe"]);
  const efforts = () => Object.fromEntries(Object.entries(catalog!.modelOptions!).map(([id, options]) => [id, options.defaultEffort]));
  expect(efforts()).toEqual({ "": "medium", opus: "medium", older: "high", plain: undefined, added: "xhigh" });
  // The editor's own model is listed by the host that knows its name; only its options come from here.
  expect(catalog?.models).toEqual(["opus", "older", "plain"]);
  expect(catalog?.modelOptions?.added?.inputModalities).toBeUndefined();
  expect(catalog?.modelOptions?.added?.resolvedModel).toBeUndefined();
  // A run starts restricted, which leaves the editor's own Claude Code settings out, so the question is asked the same way.
  expect(vi.mocked(spawnLines).mock.calls[1]![1]).toContain("--restricted");
  // `set_model` would check each model with the provider.
  expect(new Set(requests.map(r => r.request.subtype))).toEqual(new Set(["initialize", "get_settings", "apply_flag_settings"]));

  knows = false;
  const older = await discoverModels("claude", "claude", {});
  expect(older?.models).toEqual(catalog?.models);
  expect(older?.modelOptions?.opus?.efforts).toEqual(levels.map(id => ({ id })));
  expect(older?.modelOptions?.opus?.defaultEffort).toBeUndefined();
});

it("uses Claude's account catalog with telemetry off and only marks models the current login offers", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-catalog-"));
  const env = { CLAUDE_CONFIG_DIR: dir };
  const cache = join(dir, "cache", "model-catalog");
  try {
    await mkdir(cache, { recursive: true });
    const file = join(cache, "masked-ids.json");
    await writeFile(file, JSON.stringify({ ids: ["example", "gone", "resolved"] }));
    peer(r => ({ type: "control_response", response: { request_id: r.request_id, response: { models: [
      { value: "ordinary", displayName: "Ordinary", overflow: true },
      { value: "example", displayName: "Example", supportedEffortLevels: ["high"] },
      { value: "alias", displayName: "Alias", resolvedModel: "resolved" },
    ] } } }));
    const catalog = await discoverModels("claude", "claude", env);
    expect(vi.mocked(spawnLines).mock.calls[0]![2].env.CLAUDE_CODE_GB_DISK_CACHE_WHEN_TELEMETRY_OFF).toBe("1");
    expect(catalog?.models).toEqual(["ordinary", "example", "alias"]);
    expect(catalog?.modelOptions?.ordinary).not.toHaveProperty("earlyAccess");
    expect(catalog?.modelOptions?.example).toMatchObject({ earlyAccess: true, efforts: [{ id: "high" }] });
    expect(catalog?.modelOptions?.alias?.earlyAccess).toBe(true);
    await writeFile(file, "{");
    const refreshed = await discoverModels("claude", "claude", env);
    expect(refreshed?.models).toEqual(catalog?.models);
    expect(refreshed?.modelOptions?.example).not.toHaveProperty("earlyAccess");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("keeps explicit early access flags across provider formats without promoting every hidden model", async () => {
  peer(({ id, method }) => {
    if (method === "initialized") return;
    return { id, result: method === "initialize" ? {} : { data: [
      { model: "first", displayName: "First", earlyAccess: true },
      { model: "other", displayName: "Other", hidden: true },
    ] } };
  });
  const codex = await discoverModels("codex", "codex", {});
  expect(codex?.modelOptions?.first?.earlyAccess).toBe(true);
  expect(codex?.modelOptions?.other?.earlyAccess).toBeUndefined();

  peer(({ id, method }) => ({ id, result: method === "initialize" ? {} : {
    configOptions: [{ id: "model", options: [{ value: "first" }, { value: "second", earlyAccess: true }] }],
    models: { availableModels: [{ modelId: "first", name: "First", early_access: true }] },
  } }));
  const gemini = await discoverModels("gemini", "agy", {});
  expect(gemini?.modelOptions?.first?.earlyAccess).toBe(true);
  expect(gemini?.modelOptions?.second?.earlyAccess).toBe(true);
});

it("reads Gemini ACP session choices, configOptions efforts, and API-key authenticate fallback", async () => {
  const requests = peer(({ id, method }) => ({ id, result: method === "initialize" ? {} : { models: { availableModels: [{ modelId: "flash", name: "Flash" }] } } }));
  expect(await discoverModels("gemini", "agy", {})).toEqual({ models: ["flash"], modelLabels: { flash: "Flash" }, modelOptions: { flash: { efforts: [], speeds: [] } } });
  expect(requests.map((r) => r.method)).toEqual(["initialize", "session/new"]);

  // Modern ACP configOptions with model + thought_level + auth fallback on -32000.
  let authed = false;
  const modernReqs = peer(({ id, method }) => {
    if (method === "initialize") return { id, result: {} };
    if (method === "authenticate") {
      authed = true;
      return { id, result: {} };
    }
    if (!authed) return { id, error: { code: -32000, message: "Authentication required" } };
    return {
      id,
      result: {
        configOptions: [
          {
            id: "model",
            category: "model",
            currentValue: "gemini-2.5-pro",
            options: [
              { value: "gemini-2.5-pro", name: "Gemini 2.5 Pro" },
              { value: "gemini-2.5-flash", name: "Gemini 2.5 Flash" },
            ],
          },
          {
            id: "thought_level",
            category: "thought_level",
            currentValue: "high",
            options: [
              { value: "low", name: "Low", description: "Fast thinking" },
              { value: "medium", name: "Medium" },
              { value: "high", name: "High" },
            ],
          },
        ],
      },
    };
  });
  expect(await discoverModels("gemini", "agy", { GEMINI_API_KEY: "test-key" })).toEqual({
    model: "gemini-2.5-pro",
    models: ["gemini-2.5-pro", "gemini-2.5-flash"],
    modelLabels: { "gemini-2.5-pro": "Gemini 2.5 Pro", "gemini-2.5-flash": "Gemini 2.5 Flash" },
    modelOptions: {
      "gemini-2.5-pro": {
        efforts: [{ id: "low", label: "Low", description: "Fast thinking" }, { id: "medium", label: "Medium" }, { id: "high", label: "High" }],
        speeds: [],
        defaultEffort: "medium",
      },
      "gemini-2.5-flash": {
        efforts: [{ id: "low", label: "Low", description: "Fast thinking" }, { id: "medium", label: "Medium" }, { id: "high", label: "High" }],
        speeds: [],
        defaultEffort: "medium",
      },
    },
  });
  expect(modernReqs.map((r) => r.method)).toEqual(["initialize", "session/new", "authenticate", "session/new"]);

  peer(({ id, method }) => ({ id, result: method === "initialize" ? {} : { models: { availableModels: [] } } }));
  expect((await discoverModels("gemini", "agy", {}))?.models).toEqual([]);
  peer(({ id }) => ({ id, error: { code: -1 } }));
  await expect(discoverModels("gemini", "agy", {})).rejects.toMatchObject({ reason: "initialize_failed" });
});


it("doesn't wait for as long as a Gemini run is stuck on its start", async () => {
  peer(({ id }) => ({ id, result: {} }));
  onTestFinished(await acquireGeminiAuthGate() as () => void);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => void vi.useRealTimers());
  let failed: unknown;
  void discoverModels("gemini", "agy", {}).catch((err) => { failed = err; });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(failed).toMatchObject({ reason: "timed_out" });
  expect(spawnLines).not.toHaveBeenCalled();
});

it("stops a CLI that stays up once its model list is read", async () => {
  // agy can keep running after its input closes: only a stop ends it.
  vi.mocked(spawnLines).mockImplementation((_file, _args, opts) => {
    let finish!: () => void;
    const done = new Promise<void>((resolve) => { finish = resolve; });
    const stdin = {
      write(line: string) {
        const { id, method } = JSON.parse(line);
        const result = method === "initialize" ? {} : { models: { availableModels: [{ modelId: "flash", name: "Flash" }] } };
        queueMicrotask(() => opts.onLine(JSON.stringify({ id, result })));
      },
      end: () => undefined,
    };
    return { child: { stdin }, done, kill: finish } as unknown as SpawnHandle;
  });
  const waited = new Promise((resolve) => setTimeout(() => resolve("still waiting"), 1000));
  expect(await Promise.race([discoverModels("gemini", "agy", {}), waited])).toEqual({ models: ["flash"], modelLabels: { flash: "Flash" }, modelOptions: { flash: { efforts: [], speeds: [] } } });
});

it("reports a failed or malformed later page without exposing its contents", async () => {
  peer(({ id }) => id === 1 ? { id, result: {} } : id === 2
    ? { id, result: { data: [], nextCursor: "again" } }
    : { id, error: { message: "private RPC reply" } });
  await expect(discoverModels("codex", "codex", {})).rejects.toMatchObject({ message: "request_failed" });

  peer(({ id }) => id === 1 ? { id, result: {} } : { id, result: { data: [], nextCursor: "again" } });
  await expect(discoverModels("codex", "codex", {})).rejects.toMatchObject({ message: "repeated_cursor" });
});

it("distinguishes genuine auth_required from offline network failures during session discovery", async () => {
  const home = await mkdtemp(join(tmpdir(), "scarlet-catalog-auth-"));
  try {
    peer(({ id, method }) => method === "initialize"
      ? { id, result: {} }
      : { id, error: { code: -32000, message: "Authentication required" } });
    await expect(discoverModels("gemini", "agy", { HOME: home })).rejects.toMatchObject({ reason: "auth_required" });

    // Offline token-validation failure in a fresh log stays a transient request_failed, never auth_required.
    const logDir = join(home, ".gemini", "antigravity-cli", "log");
    await mkdir(logDir, { recursive: true });
    vi.mocked(spawnLines).mockImplementation((_file, _args, opts) => {
      let finish!: () => void;
      const done = new Promise<void>((resolve) => { finish = resolve; });
      const stdin = {
        write(line: string) {
          const { id, method } = JSON.parse(line);
          if (method === "initialize") {
            queueMicrotask(() => opts.onLine(JSON.stringify({ id, result: {} })));
          } else {
            void writeFile(
              join(logDir, "acp-server-offline.log"),
              'W1208 keyring.go:74] keyringAuth: token validation failed due to network error: dial tcp: lookup oauth2.googleapis.com: no such host\n',
            ).then(() => opts.onLine(JSON.stringify({ id, error: { code: -32000, message: "Authentication required" } })));
          }
        },
        end: finish,
      };
      return { child: { stdin }, done, kill: finish } as unknown as SpawnHandle;
    });
    await expect(discoverModels("gemini", "agy", { HOME: home })).rejects.toMatchObject({ reason: "request_failed" });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

it("names a failed OpenCode settings read instead of hiding it behind a bare process failure", async () => {
  const home = await mkdtemp(join(tmpdir(), "scarlet-opencode-catalog-"));
  onTestFinished(async () => { await rm(home, { recursive: true, force: true }); });
  await expect(discoverModels("opencode", "opencode", { HOME: home, OPENCODE_CONFIG: home })).rejects.toMatchObject({ reason: "process_failed", detail: expect.stringContaining("provider settings") });
});

it("names a failed pre-spawn step by its first stderr line, not the whole failed-command message", async () => {
  const home = await mkdtemp(join(tmpdir(), "scarlet-opencode-catalog-"));
  onTestFinished(async () => { await rm(home, { recursive: true, force: true }); });
  vi.mocked(privateDirectory).mockRejectedValueOnce(Object.assign(
    new Error("Command failed: powershell.exe -NoProfile -NonInteractive -Command <acl script>"),
    { stderr: "\nException calling \"SetAccessControl\" with \"2\" argument(s): \"Attempted to perform an unauthorized operation.\"\nAt line:1 char:543\n" },
  ));
  const failure = await discoverModels("opencode", "opencode", { HOME: home }).then(() => undefined, (err: unknown) => err);
  if (!(failure instanceof ModelCatalogError)) throw new Error("Expected a ModelCatalogError");
  expect(failure.reason).toBe("process_failed");
  expect(failure.detail).toContain("Exception calling \"SetAccessControl\"");
  expect(failure.detail).not.toContain("Command failed");
  expect(failure.detail).not.toContain("At line");
});
