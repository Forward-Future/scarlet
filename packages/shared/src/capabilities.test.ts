import { afterEach, describe, expect, it, vi } from "vitest";
import { AGENT_LABEL, AgentAvailability } from "./agents.js";
import { listenerKey, agentCapabilities, canHear, harnessResumes, imageGeneratorForAgent, modelAbilities, modelInputModalities, modelSeesImages, chooseImageGenerator, chooseListener, chooseWatcher, hearingModels, imageGenerationModels, listenerAmong, modelHearsAudioFiles, modelWatchesVideoFiles, toolWait, watchingModels, workspaceCapabilities } from "./capabilities.js";

afterEach(() => vi.restoreAllMocks());

describe("refreshed media inputs", () => {
  const catalog = (id: string, inputModalities: string[]) => AgentAvailability.parse({
    id, installed: true, loggedIn: true, model: "example", models: ["example"],
    modelOptions: { example: { efforts: [], speeds: [], inputModalities } },
  });

  it("updates the same entry in both directions, including automatic and saved selections", () => {
    const selected = { agent: "codex", model: "example" };
    for (const audio of [false, true, false]) {
      const inputs = audio ? ["image", "audio"] : ["text"];
      const agents = [catalog(selected.agent, inputs)];
      expect(modelInputModalities(agents, selected.agent, undefined)).toEqual(inputs);
      expect(modelInputModalities(agents, selected.agent, "other")).toBeUndefined();
      expect(hearingModels(agents)).toEqual(audio ? [selected] : []);
      expect(chooseListener(agents)).toEqual(audio ? selected : undefined);
      expect(chooseListener(agents, "codex:example")).toEqual(audio ? selected : undefined);
      expect(chooseListener(agents, "off")).toBeUndefined();
      expect(watchingModels(agents)).toEqual(audio ? [{ ...selected, sampledVision: true }] : []);
      expect(modelAbilities(selected.agent, selected.model, inputs)).toEqual({ images: audio, audio, video: false, ...(audio && { sampledVision: true }) });
    }
  });

  it.each(Object.keys(AGENT_LABEL))(
    "follows each reported input independently on %s, including after a refresh", id => {
      const selected = { agent: id, model: "example" };
      for (const inputs of [["text"], ["video"], ["image", "audio"], ["image", "audio", "video"], ["text"]]) {
        const agents = [catalog(id, inputs)];
        // ACP cannot forward audio or open video files on OpenCode, whatever the underlying model accepts.
        const video = id !== "opencode" && inputs.includes("video");
        const audio = id !== "opencode" && inputs.includes("audio");
        const sampled = id === "codex" && !video && audio && inputs.includes("image");
        expect(modelAbilities(id, selected.model, inputs)).toEqual({ images: inputs.includes("image"), audio, video, ...(sampled && { sampledVision: true }) });
        for (const setting of ["auto", id + ":example"]) {
          expect(chooseWatcher(agents, setting)).toEqual(video ? selected : sampled ? { ...selected, sampledVision: true } : undefined);
          expect(chooseListener(agents, setting)).toEqual(audio ? selected : undefined);
        }
      }
    },
  );

  it("prefers direct video in Automatic, and needs both inline inputs on the same host for sampled Vision", () => {
    const samples = catalog("codex", ["image", "audio"]);
    const direct = catalog("custom", ["video"]);
    expect(chooseWatcher([samples, direct])).toEqual({ agent: "custom", model: "example" });
    expect(chooseWatcher([samples, direct], "codex:example")).toEqual({ agent: "codex", model: "example", sampledVision: true });
    expect(chooseWatcher([catalog("codex", ["image"]), catalog("codex", ["audio"])])).toBeUndefined();
    expect(chooseWatcher([{ ...samples, loggedIn: false }])).toBeUndefined();
    expect(chooseWatcher([samples], "off")).toBeUndefined();
    expect(agentCapabilities("codex", { audio: false }, "example", ["audio", "image"]).sampledVision).toBeUndefined();
  });

  it("preserves explicit overrides", () => {
    expect(agentCapabilities("codex", '{"audio":false}', "example", ["audio"]).audio).toBe(false);
  });

  it("ignores stale signed-out entries and never pools disconnected inputs across hosts", () => {
    const allowed = catalog("codex", ["audio"]);
    const signedOut = { ...allowed, loggedIn: false };
    expect(hearingModels([signedOut])).toEqual([]);
    expect(modelInputModalities([signedOut], "codex", "example")).toBeUndefined();
    expect(hearingModels([signedOut, allowed, allowed])).toEqual([{ agent: "codex", model: "example" }]);
    const hosts = [catalog("custom", ["audio"]), catalog("custom", ["video"])];
    expect(modelInputModalities(hosts, "custom", "example")).toEqual(["audio"]);
    expect(watchingModels(hosts)).toEqual([{ agent: "custom", model: "example" }]);
  });
});

describe("agentCapabilities", () => {
  it("gives each known harness what it delivers, and an unknown one the conservative set", () => {
    // Claude Code and Codex have their own to-do tool, for the model's steps (off until 2026-12-13). Gemini's runner reads none.
    expect(agentCapabilities("claude")).toEqual({ images: true, audio: false, files: false, plan: true, resultChars: 40_000, toolPrefix: "mcp__scarlet__", toolWaitSeconds: 240, resume: true, unlistedDefault: true });
    expect(agentCapabilities("codex")).toEqual({ images: true, audio: false, files: true, plan: true, briefTools: true, resultChars: 40_000, toolWaitSeconds: 240, resume: true });
    expect(agentCapabilities("gemini")).toEqual({ images: true, audio: false, audioFiles: true, videoFiles: true, mediaBytes: 18_000_000, files: false, plan: false, briefTools: true, resultChars: 9_000, toolWaitSeconds: 120, resume: true });
    for (const agent of [undefined, "", "api", "toString", "Claude"]) expect(agentCapabilities(agent), String(agent)).toEqual({ images: true, audio: false, files: false, plan: false, resultChars: 40_000 });
  });

  it("knows which harnesses carry a run on in its own session from the table, not a list of agents", () => {
    for (const agent of ["claude", "codex", "gemini", "opencode", "ollama", "lmstudio", "openrouter", "custom"]) expect(harnessResumes(agent), agent).toBe(true);
    // A client Scarlet didn't launch, or an agent it doesn't know, starts afresh with the engine's recap.
    for (const agent of [undefined, "", "api", "toString"]) expect(harnessResumes(agent), String(agent)).toBe(false);
  });

  it("treats only Gemini models on agy as hearing WAV files, not third-party models hosted there", () => {
    for (const model of [undefined, "gemini-4-neon", "gemini-3.8-flash", "models/gemini-2.5-pro", "agy-cobalt", "agy-cobalt-medium"]) {
      const caps = agentCapabilities("gemini", undefined, model);
      expect(caps.audioFiles, String(model)).toBe(true);
      expect(canHear(caps), String(model)).toBe(true);
      expect(modelHearsAudioFiles("gemini", model), String(model)).toBe(true);
    }
    for (const model of ["claude-opus-5-5", "claude-sonnet-5-5", "gpt-oss-120b-medium"]) {
      const caps = agentCapabilities("gemini", undefined, model);
      expect(caps, model).toEqual({ images: true, audio: false, audioFiles: false, videoFiles: false, mediaBytes: 18_000_000, files: false, plan: false, briefTools: true, resultChars: 9_000, toolWaitSeconds: 120, resume: true });
      expect(canHear(caps), model).toBe(false);
      expect(modelHearsAudioFiles("gemini", model), model).toBe(false);
    }
    // An explicit override still wins.
    expect(agentCapabilities("gemini", { audioFiles: true }, "claude-opus-5-5").audioFiles).toBe(true);
  });

  it("applies an override given as an object or as SCARLET_AGENT_CAPS JSON, taking its supported capabilities", () => {
    expect(agentCapabilities("claude", { audio: true })).toEqual({ images: true, audio: true, files: false, plan: true, resultChars: 40_000, toolPrefix: "mcp__scarlet__", toolWaitSeconds: 240, resume: true, unlistedDefault: true });
    expect(agentCapabilities("claude", '{"plan":false}').plan).toBe(false);
    expect(agentCapabilities("codex", '{"plan":false}').plan).toBe(false);
    expect(agentCapabilities("codex", '{"audio":true,"files":false}')).toEqual({ images: true, audio: true, files: false, plan: true, briefTools: true, resultChars: 40_000, toolWaitSeconds: 240, resume: true });
    expect(agentCapabilities("claude", ' {"images": false, "audio": "yes", "files": 1, "shell": "yes"} ')).toEqual({ images: false, audio: false, files: false, plan: true, resultChars: 40_000, toolPrefix: "mcp__scarlet__", toolWaitSeconds: 240, resume: true, unlistedDefault: true });
    expect(agentCapabilities("codex", '{"resultChars":8000}').resultChars).toBe(8_000);
    expect(agentCapabilities("gemini", '{"resultChars":20000}').resultChars).toBe(20_000);
    // A tool wait and brief listing are set the same way, for a harness whose deadline or tool budget differs.
    expect(agentCapabilities("codex", '{"toolWaitSeconds":90,"briefTools":false}')).toMatchObject({ toolWaitSeconds: 90, briefTools: false });
    expect(agentCapabilities("gemini", '{"briefTools":false}').briefTools).toBe(false);
    // So is how much sound and video a conversation holds, which a harness's update can change.
    expect(agentCapabilities("gemini", '{"mediaBytes":50000000}').mediaBytes).toBe(50_000_000);
    expect(agentCapabilities("gemini", '{"mediaBytes":-1}').mediaBytes).toBe(18_000_000);
    for (const bad of ['{"toolWaitSeconds":0}', '{"toolWaitSeconds":-5}', '{"toolWaitSeconds":"90"}', '{"briefTools":"yes"}'])
      expect(agentCapabilities("claude", bad), bad).toMatchObject({ toolWaitSeconds: 240 });
    expect(agentCapabilities("claude", '{"briefTools":"yes"}').briefTools).toBeUndefined();
    expect(agentCapabilities("codex", { resultChars: 200 }).resultChars).toBe(40_000);
    expect(agentCapabilities("gemini", { resultChars: 200 }).resultChars).toBe(9_000);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    for (const unset of [undefined, "", "   "]) expect(agentCapabilities("codex", unset)).toEqual({ images: true, audio: false, files: true, plan: true, briefTools: true, resultChars: 40_000, toolWaitSeconds: 240, resume: true });
    expect(agentCapabilities("codex", "{}")).toEqual({ images: true, audio: false, files: true, plan: true, briefTools: true, resultChars: 40_000, toolWaitSeconds: 240, resume: true });
    expect(warn).not.toHaveBeenCalled();
  });

  it("ignores a SCARLET_AGENT_CAPS that isn't a JSON object, and says so without repeating its value", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    for (const bad of ["files=true", "{files:true}", '{"files":true', "null", '["files"]', '"files"', "17"]) {
      warn.mockClear();
      expect(agentCapabilities("codex", bad), bad).toEqual({ images: true, audio: false, files: true, plan: true, briefTools: true, resultChars: 40_000, toolWaitSeconds: 240, resume: true });
      expect(warn, bad).toHaveBeenCalledTimes(1);
      // One fixed line: the variable's name and what it should hold, never what it held.
      expect(warn.mock.calls[0]).toEqual(['[scarlet] SCARLET_AGENT_CAPS ignored: it must be a JSON object such as {"audio":true}']);
      expect(warn.mock.calls[0]![0]).not.toContain(bad);
    }
  });
});

describe("video and what each model can take in", () => {
  it("counts only the Gemini models that watched a test clip, picture and sound, as watching video", () => {
    // The same models at another thinking effort watch the same way: `pnpm hear` runs gemini-4-neon-medium.
    for (const model of [undefined, "gemini-4-neon", "gemini-4-carbon", "gemini-4-argon", "gemini-pro-orchestrator", "gemini-pro-orchestrator-neon",
      "gemini-4-neon-medium", "gemini-4-neon-xhigh", "models/gemini-4-carbon", "agy-cobalt", "agy-cobalt-medium", "agy-cobalt-xhigh"]) {
      expect(modelWatchesVideoFiles("gemini", model), String(model)).toBe(true);
      expect(agentCapabilities("gemini", undefined, model).videoFiles, String(model)).toBe(true);
    }
    // Flash and Hydrogen got the frames without the sound; Claude on agy was refused the file.
    for (const model of ["gemini-3.8-flash", "gemini-4-hydrogen", "gemini-pro-orchestrator-argon", "claude-opus-5-5", "gpt-oss-120b-medium"]) {
      expect(modelWatchesVideoFiles("gemini", model), model).toBe(false);
      expect(agentCapabilities("gemini", undefined, model).videoFiles, model).toBe(false);
    }
    for (const [agent, model] of [["claude", "opus"], ["codex", "gpt-6-astra-audio"], ["openrouter", "google/gemini-3-pro"], ["ollama", "gemma3:4b"]] as const) {
      expect(modelWatchesVideoFiles(agent, model), `${agent}:${model}`).toBe(false);
    }
    expect(agentCapabilities("claude", '{"videoFiles":true}').videoFiles).toBe(true);
  });

  it("says what a request's model sees and hears of the footage, for the model selector", () => {
    expect(modelAbilities("gemini", "gemini-4-neon")).toEqual({ images: true, audio: true, video: true });
    expect(modelAbilities("gemini", "gemini-3.8-flash")).toEqual({ images: true, audio: true, video: false });
    expect(modelAbilities("gemini", "claude-opus-5-5")).toEqual({ images: true, audio: false, video: false });
    expect(modelAbilities("claude", "opus")).toEqual({ images: true, audio: false, video: false });
    expect(modelAbilities("codex", "gpt-6.1-sol")).toEqual({ images: true, audio: false, video: false });
    // A name alone gives no evidence that the client accepts inline sound.
    expect(modelAbilities("codex", "gpt-6-astra-audio")).toEqual({ images: true, audio: false, video: false });
    expect(modelAbilities("openrouter", "anthropic/claude-sonnet-4")).toEqual({ images: true, audio: false, video: false });
    expect(modelAbilities("openrouter", "qwen/qwen3-coder:free")).toEqual({ images: false, audio: false, video: false });
    expect(modelAbilities("ollama", "qwen3:8b")).toEqual({ images: false, audio: false, video: false });
  });
});

describe("listening model selection", () => {
  it("excludes third-party models exposed by agy from hearingModels, listenerAmong, and chooseListener", () => {
    const mixed = [{ id: "gemini", installed: true, model: "claude-opus-5-5", models: ["claude-opus-5-5", "gpt-oss-120b-medium", "gemini-4-neon"] }];
    expect(hearingModels(mixed)).toEqual([{ agent: "gemini", model: "gemini-4-neon" }]);
    expect(listenerAmong(mixed)).toEqual({ agent: "gemini", model: "gemini-4-neon" });
    expect(chooseListener(mixed, "gemini:claude-opus-5-5")).toBeUndefined();
    expect(chooseListener(mixed, "gemini:gemini-4-neon")).toEqual({ agent: "gemini", model: "gemini-4-neon" });

    // Neither catalog supplies a usable listener here.
    const noGeminiModels = [
      { id: "gemini", installed: true, models: ["claude-opus-5-5", "gpt-oss-120b-medium"] },
      { id: "codex", installed: true, models: ["gpt-6.2-sol", "gpt-6-astra-audio"] },
    ];
    expect(hearingModels(noGeminiModels)).toEqual([]);
    expect(listenerAmong(noGeminiModels)).toBeUndefined();
  });

  it("picks vision models independently of hearing, lists only models that watch video, and never swaps in another when one picked is signed out", () => {
    const agents = [
      { id: "claude", installed: true, models: ["opus"] },
      { id: "codex", installed: true, models: ["gpt-6.2-sol", "gpt-6-astra-audio"] },
      { id: "gemini", installed: true, model: "gemini-3.8-flash", models: ["gemini-3.8-flash", "gemini-4-neon", "gemini-4-carbon", "claude-opus-5-5"] },
    ];
    expect(watchingModels(agents)).toEqual([
      { agent: "gemini", model: "gemini-4-neon" },
      { agent: "gemini", model: "gemini-4-carbon" },
    ]);
    expect(chooseWatcher(agents, "auto")).toEqual({ agent: "gemini", model: "gemini-4-neon" });
    expect(chooseWatcher(agents, "gemini:gemini-4-carbon")).toEqual({ agent: "gemini", model: "gemini-4-carbon" });
    expect(chooseWatcher(agents, "gemini:gemini-3.8-flash")).toBeUndefined();
    expect(chooseWatcher(agents, "codex:gpt-6-astra-audio")).toBeUndefined();
    expect(chooseWatcher(agents, "gemini:gemini-4-argon")).toBeUndefined();
    expect(chooseWatcher(agents, "off")).toBeUndefined();
    expect(chooseWatcher([{ id: "gemini", installed: true }], "auto")).toEqual({ agent: "gemini" });
  });
});

describe("toolWait", () => {
  it("waits a margin under the harness's tool deadline, and as before for a client Scarlet didn't launch", () => {
    // Claude Code and Codex are launched with a 300 s tool deadline, so one call can wait for a whole batch of pictures.
    expect(toolWait(agentCapabilities("claude"), 20)).toBe(220);
    expect(toolWait(agentCapabilities("codex"), 30)).toBe(210);
    // agy ends a tool call at 180 s: Gemini waits a minute under it, as Claude Code and Codex do under their 300 s.
    expect(toolWait(agentCapabilities("gemini"), 20)).toBe(100);
    expect(toolWait(agentCapabilities("gemini"), 30)).toBe(90);
    // Unknown deadline: the common 60 s one, which leaves the 25 s a picture batch always waited.
    expect(toolWait(agentCapabilities(undefined), 20)).toBe(25);
    // Never under five seconds, never over the four minutes a launched harness allows.
    expect(toolWait({ toolWaitSeconds: 10 }, 20)).toBe(5);
    expect(toolWait({ toolWaitSeconds: 900 }, 20)).toBe(240);
  });
});

describe("a run launched with its harness's own tools", () => {
  it("has files, a shell and the web on every harness, as every request is launched, and a side check has no shell or web", () => {
    for (const agent of ["claude", "codex", "gemini"]) {
      const request = agentCapabilities(agent);
      expect([request.shell, request.web], agent).toEqual([undefined, undefined]);
      expect(workspaceCapabilities(request), agent).toEqual({ ...request, files: true, shell: true, web: true });
    }
  });
});

describe("Ollama, LM Studio, OpenRouter and a custom endpoint", () => {
  it("run on Claude Code's harness with tools listed briefly, and send pictures only to a model that reads them", () => {
    for (const agent of ["ollama", "lmstudio", "openrouter", "custom"]) {
      const caps = agentCapabilities(agent);
      expect([caps.images, caps.audio, caps.briefTools, caps.toolDescriptionChars, caps.toolPrefix, caps.toolWaitSeconds], agent)
        .toEqual([false, false, true, 4_000, "mcp__scarlet__", 240]);
    }
    // A local model's smaller context gets shorter pages.
    expect(agentCapabilities("ollama").resultChars).toBe(16_000);
    expect(agentCapabilities("openrouter").resultChars).toBe(40_000);
    for (const model of ["anthropic/claude-sonnet-4.5", "google/gemini-3-pro", "openai/gpt-5.1", "openai/o4-mini"]) {
      expect(agentCapabilities("openrouter", undefined, model).images, model).toBe(true);
    }
    for (const model of ["deepseek/deepseek-chat", "qwen/qwen3-coder", "openai/gpt-oss-120b", undefined]) {
      expect(agentCapabilities("openrouter", undefined, model).images, String(model)).toBe(false);
    }
    // Only OpenRouter's and a gateway's names say what a model reads; a local model's never turn pictures on.
    expect(modelSeesImages("ollama", "anthropic/claude")).toBe(false);
    // GPT-6 reads pictures as GPT-5 does, through a gateway too.
    expect(modelSeesImages("openrouter", "openai/gpt-6.2-sol")).toBe(true);
    expect(modelSeesImages("custom", "gpt-6.2-sol")).toBe(true);
    expect(agentCapabilities("custom").resultChars).toBe(40_000);
    for (const model of ["claude-sonnet-4-5", "anthropic/claude-opus-4", "gemini-2.5-pro", "gpt-5", "openai/gpt-4o", "o4-mini", "o3"]) {
      expect(agentCapabilities("custom", undefined, model).images, model).toBe(true);
    }
    for (const model of ["qwen3-coder", "gpt-oss-120b", "deepseek-chat", "llama-3.3-70b", "glm-4.6", undefined]) {
      expect(agentCapabilities("custom", undefined, model).images, String(model)).toBe(false);
    }
  });
});

describe("image generation helper selection", () => {
  it("offers image generation on the Gemini and Codex harnesses only", () => {
    expect(imageGeneratorForAgent("gemini")).toEqual({ agent: "gemini", label: "Nano Banana" });
    expect(imageGeneratorForAgent("codex")).toEqual({ agent: "codex", label: "Codex image generation" });
    for (const agent of ["claude", "openrouter", "ollama", "lmstudio", "custom", undefined, ""]) {
      expect(imageGeneratorForAgent(agent), String(agent)).toBeUndefined();
    }
  });

  it("prefers Gemini automatically and falls back to Codex, which runs on its own default model", () => {
    const codex = { id: "codex", installed: true, loggedIn: true, model: "runner-a", models: ["runner-a", "runner-b"] };
    const gemini = { id: "gemini", installed: true, loggedIn: true, model: "helper-a", models: ["helper-a"] };
    const codexGenerator = { agent: "codex", label: "Codex image generation" };
    expect(imageGenerationModels([codex, gemini]).map(g => g.agent)).toEqual(["gemini", "codex"]);
    expect(chooseImageGenerator([codex, gemini], "auto")).toEqual({ agent: "gemini", label: "Nano Banana", model: "helper-a" });
    expect(chooseImageGenerator([codex, { ...gemini, loggedIn: false }], "auto")).toEqual({ ...codexGenerator, model: "runner-a" });
    expect(chooseImageGenerator([codex, gemini], listenerKey(codexGenerator))).toEqual({ ...codexGenerator, model: "runner-a" });
    expect(chooseImageGenerator([codex, gemini], { model: "codex:runner-b", effort: "low" })).toEqual({ ...codexGenerator, model: "runner-b", effort: "low" });
    expect(chooseImageGenerator([{ ...codex, loggedIn: false }, gemini], listenerKey(codexGenerator))).toBeUndefined();
    expect(chooseImageGenerator([codex], "off")).toBeUndefined();
  });

  it("lists the built-in generator once, keeping the session model separate", () => {
    const hosts = [
      { id: "claude", installed: true, loggedIn: true, models: ["editor-a"] },
      { id: "codex", installed: true, loggedIn: true, models: ["editor-b"] },
      { id: "gemini", installed: true, loggedIn: true, model: "helper-a", models: ["helper-a", "helper-b"] },
    ];
    const generator = { agent: "gemini", label: "Nano Banana" };
    expect(imageGenerationModels([...hosts, ...hosts])).toEqual([generator, { agent: "codex", label: "Codex image generation" }]);
    const withoutCatalog = [{ id: "gemini", installed: true, loggedIn: true }];
    expect(imageGenerationModels(withoutCatalog)).toEqual([generator]);
    expect(chooseImageGenerator(withoutCatalog)).toEqual(generator);
    expect(chooseImageGenerator(hosts, "auto")).toEqual({ ...generator, model: "helper-a" });
    expect(chooseImageGenerator(hosts, listenerKey(generator))).toEqual({ ...generator, model: "helper-a" });
    expect(chooseImageGenerator(hosts, "off")).toBeUndefined();
    expect(chooseImageGenerator(hosts, "gemini:helper-b")).toEqual({ ...generator, model: "helper-b" });
    expect(chooseImageGenerator(hosts, { model: "gemini:helper-b", effort: "high", serviceTier: "fast" }))
      .toEqual({ ...generator, model: "helper-b", effort: "high", serviceTier: "fast" });
    expect(chooseImageGenerator(hosts, { model: "gemini:default", effort: "low" }))
      .toEqual({ ...generator, model: "helper-a", effort: "low" });
    expect(chooseImageGenerator(hosts, "gemini:missing-helper")).toBeUndefined();
    expect(chooseImageGenerator(hosts, "claude:editor-a")).toBeUndefined();

    const signedOut = [
      { id: "claude", installed: true, loggedIn: true, models: ["editor-a"] },
      { id: "gemini", installed: true, loggedIn: false, models: ["helper-a"] },
    ];
    expect(imageGenerationModels(signedOut)).toEqual([]);
    expect(chooseImageGenerator(signedOut, "auto")).toBeUndefined();
    expect(chooseImageGenerator(signedOut, "gemini:helper-a")).toBeUndefined();
  });
});
