// @vitest-environment happy-dom
import { beforeEach, expect, it } from "vitest";
import { RECOMMENDED_MODELS } from "@scarlet/shared";
import { isConfiguredAgent, useHostsStore, type OnlineAgent } from "./hosts";
import { modelChoices, visibleModelChoices, hiddenModelChoices, isModelHidden, newProjectModel, resolvedModelMap, useModelPreferences } from "./modelPicker";

beforeEach(() => useModelPreferences.setState({ hidden: [], shown: [], favorites: [] }));

it("starts with a visible model and its remembered settings when no model has been chosen yet", () => {
  const agent: OnlineAgent = { id: "claude", hostNames: ["Studio"], modelLabels: {}, modelOptions: {},
    models: ["opus", "fable"], defaultModel: "fable" };
  const prefs = { ...useModelPreferences.getState(), tuningByModel: { "claude:fable": { effort: "high" } } };
  expect(newProjectModel({ agent: "claude" }, [], prefs)).toBeUndefined();
  expect(newProjectModel({ agent: "claude" }, [agent], prefs)).toEqual({ agent: "claude", model: "fable", effort: "high" });
  expect(newProjectModel({ agent: "claude" }, [agent], { ...prefs, hidden: ["claude:fable"] }))
    .toEqual({ agent: "claude", model: "opus" });
});

it("starts a new project with a connected model when a saved GPT model is gone", () => {
  const agents: OnlineAgent[] = [
    { id: "claude", models: ["opus"], hostNames: ["Studio"], modelLabels: {}, modelOptions: {} },
    { id: "gemini", models: ["video"], hostNames: ["Studio"], modelLabels: {}, modelOptions: {} },
  ];
  const saved = { agent: "codex", model: "gpt-retired", effort: "high", serviceTier: "priority" } as const;
  const prefs = useModelPreferences.getState();
  expect(newProjectModel(saved, [], prefs)).toBeUndefined();
  expect(newProjectModel(saved, agents, prefs)).toEqual({ agent: "claude", model: "opus" });
  expect(newProjectModel(saved, agents, { ...prefs, favorites: ["gemini:video"] })).toEqual({ agent: "gemini", model: "video" });
  expect(newProjectModel({ agent: "claude" }, agents, { ...prefs, defaultProjectModel: saved })).toEqual(saved);
});

it("uses visible favorites and provider defaults for missing picks without carrying over stale tuning", () => {
  const agents: OnlineAgent[] = [
    { id: "codex", models: ["gpt"], hostNames: ["Studio"], modelLabels: {}, modelOptions: {} },
    { id: "gemini", models: ["one", "two"], defaultModel: "two", hostNames: ["Studio"], modelLabels: {}, modelOptions: {} },
  ];
  const prefs = { ...useModelPreferences.getState(), tuningByModel: { "gemini:two": { effort: "low" } } };
  const gemini = { agent: "gemini", model: "two", effort: "low" };
  const saved = { agent: "codex", model: "gpt", serviceTier: "priority" } as const;
  expect(newProjectModel({ agent: "gemini", model: "gone", effort: "high" }, agents, prefs)).toEqual(gemini);
  expect(newProjectModel(saved, agents, { ...prefs, hidden: ["codex:gpt"] })).toEqual(gemini);
  expect(newProjectModel({ agent: "claude" }, agents, { ...prefs, favorites: ["gemini:two"] })).toEqual(gemini);
  expect(newProjectModel(saved, agents, { ...prefs, favorites: ["gemini:two"] })).toEqual(saved);
  expect(newProjectModel(saved, agents, { ...prefs, hidden: ["codex:gpt", "gemini:one", "gemini:two"] })).toBeUndefined();
});

it("keeps deliberate selections even when the recommended list or available providers change", () => {
  const agents: OnlineAgent[] = [
    { id: "claude", models: ["opus", "sonnet"], hostNames: ["Studio"], modelLabels: {}, modelOptions: {} },
  ];
  const prefs = useModelPreferences.getState();
  const saved = { agent: "claude", model: "sonnet", effort: "high" } as const;
  const offline = { agent: "ollama", model: "local" } as const;
  expect(newProjectModel(saved, agents, prefs)).toEqual(saved);
  expect(newProjectModel(saved, agents, { ...prefs, defaultProjectModel: offline })).toEqual(offline);
  expect(newProjectModel(offline, agents, prefs)).toEqual(offline);
});

it("ignores a local server that has no tool models ready yet", () => {
  expect(isConfiguredAgent({ id: "ollama", installed: true, loggedIn: true, models: [] })).toBe(false);
  expect(isConfiguredAgent({ id: "ollama", installed: true, loggedIn: true, models: ["qwen3:8b"] })).toBe(true);
  expect(isConfiguredAgent({ id: "claude", installed: true, loggedIn: true })).toBe(true);
});

it("keeps OpenRouter's long list out of the selector until a model is shown or starred, and local models in until hidden", () => {
  const prefs = () => useModelPreferences.getState();
  expect(isModelHidden(prefs(), "openrouter:anthropic/claude-sonnet-4.5")).toBe(true);
  expect(isModelHidden(prefs(), "ollama:qwen3:8b")).toBe(false);
  expect(isModelHidden(prefs(), "claude:opus")).toBe(false);

  prefs().setVisible(["openrouter:anthropic/claude-sonnet-4.5", "ollama:qwen3:8b"], true);
  expect(prefs().shown).toEqual(["openrouter:anthropic/claude-sonnet-4.5"]);
  expect(isModelHidden(prefs(), "openrouter:anthropic/claude-sonnet-4.5")).toBe(false);

  prefs().setVisible(["openrouter:anthropic/claude-sonnet-4.5", "ollama:qwen3:8b"], false);
  expect([prefs().shown, prefs().hidden]).toEqual([[], ["ollama:qwen3:8b"]]);
  expect(isModelHidden(prefs(), "ollama:qwen3:8b")).toBe(true);

  // A star shows a model wherever it is.
  prefs().toggleFavorite("openrouter:google/gemini-3-pro");
  expect(isModelHidden(prefs(), "openrouter:google/gemini-3-pro")).toBe(false);
});

it("shows versioned Fable with Opus by default and respects an explicit hide", () => {
  const prefs = () => useModelPreferences.getState();
  const choices = ["opus", "claude-fable-5-2", "claude-fable-5-2[1m]", "claude-fable-5-1", "sonnet", "haiku"]
    .map(model => ({ agent: "claude" as const, key: `claude:${model}` }));
  const visible = () => {
    const hidden = hiddenModelChoices(prefs(), choices);
    return choices.filter(c => !hidden.has(c)).map(c => c.key);
  };
  expect(visible()).toEqual(["claude:opus", "claude:claude-fable-5-2", "claude:claude-fable-5-2[1m]"]);
  prefs().setVisible(["claude:claude-fable-5-2[1m]"], false);
  expect(visible()).toEqual(["claude:opus", "claude:claude-fable-5-2"]);
});

it("only enables the recommended frontier models by default for Claude Code, Codex, and Gemini", () => {
  const prefs = () => useModelPreferences.getState();
  // Recommended frontier models are enabled by default.
  expect(isModelHidden(prefs(), "claude:opus")).toBe(false);
  expect(isModelHidden(prefs(), "claude:fable")).toBe(false);
  expect(isModelHidden(prefs(), "claude:fable[1m]")).toBe(false);
  expect(isModelHidden(prefs(), "claude:")).toBe(false);
  expect(isModelHidden(prefs(), "codex:gpt-6.2-sol")).toBe(false);
  expect(isModelHidden(prefs(), "codex:gpt-6.2-astra")).toBe(false);
  expect(isModelHidden(prefs(), "gemini:gemini-4-neon")).toBe(false);

  // Non-recommended models stay disabled until explicitly enabled or starred.
  expect(isModelHidden(prefs(), "claude:sonnet")).toBe(true);
  expect(isModelHidden(prefs(), "claude:haiku")).toBe(true);
  expect(isModelHidden(prefs(), "claude:claude-opus-5")).toBe(true);
  expect(isModelHidden(prefs(), "codex:gpt-6.1-sol")).toBe(true);
  expect(isModelHidden(prefs(), "codex:gpt-6-luna")).toBe(true);
  expect(isModelHidden(prefs(), "gemini:gemini-4-carbon")).toBe(true);
  expect(isModelHidden(prefs(), "gemini:gemini-3.8-flash")).toBe(true);

  // Turning a non-recommended model on adds it to `shown`; turning it off hides it again.
  prefs().setVisible(["claude:sonnet", "codex:gpt-6.1-sol"], true);
  expect(isModelHidden(prefs(), "claude:sonnet")).toBe(false);
  expect(isModelHidden(prefs(), "codex:gpt-6.1-sol")).toBe(false);
  prefs().setVisible(["claude:sonnet"], false);
  expect(isModelHidden(prefs(), "claude:sonnet")).toBe(true);

  // Turning a recommended model off hides it; turning it back on restores it.
  prefs().setVisible(["gemini:gemini-4-neon"], false);
  expect(isModelHidden(prefs(), "gemini:gemini-4-neon")).toBe(true);
  prefs().setVisible(["gemini:gemini-4-neon"], true);
  expect(isModelHidden(prefs(), "gemini:gemini-4-neon")).toBe(false);

  // Custom models and providers whose catalog lacks any recommended model stay visible by default.
  const catalog = [
    { agent: "codex" as const, key: "codex:gpt-6.2-sol" },
    { agent: "codex" as const, key: "codex:studio-model", custom: true },
    { agent: "gemini" as const, key: "gemini:gemini-3-pro" },
  ];
  const hidden = hiddenModelChoices(prefs(), catalog);
  expect(hidden.has(catalog[1]!)).toBe(false);
  expect(hidden.has(catalog[2]!)).toBe(false);
});

it("shows early access alongside recommended models until the editor hides it", () => {
  const choices = modelChoices([{ id: "claude", hostNames: ["Studio"], models: ["opus", "example", "ordinary"],
    modelLabels: {}, modelOptions: { example: [{ efforts: [], speeds: [], earlyAccess: true }] } }]);
  const visible = () => visibleModelChoices(choices, { agent: "claude", model: "opus" }, useModelPreferences.getState());
  expect(visible().map(c => c.label)).toEqual(["opus", "example"]);
  useModelPreferences.getState().setVisible(["claude:example"], false);
  expect(visible().map(c => c.label)).toEqual(["opus"]);
});

it("shows newer Codex releases of a recommended family on refresh and keeps explicit choices", () => {
  const original = RECOMMENDED_MODELS.codex;
  RECOMMENDED_MODELS.codex = ["gpt-2.9-example"];
  try {
    const prefs = { hidden: [], shown: [], favorites: [] };
    const models = ["gpt-2.9-example", "gpt-2.10-example", "gpt-3-example", "gpt-2.8-example", "gpt-3-other", "gpt-3-example-mini"];
    const catalog = models.map(model => ({ agent: "codex" as const, key: "codex:" + model }));
    const visible = (choices: typeof catalog, hidden: string[] = [], shown: string[] = []) => {
      const excluded = hiddenModelChoices({ ...prefs, hidden, shown }, choices);
      return choices.filter(choice => !excluded.has(choice)).map(choice => choice.key);
    };
    expect(visible(catalog.slice(0, 1))).toEqual(["codex:gpt-2.9-example"]);
    expect(visible(catalog)).toEqual(["codex:gpt-2.9-example", "codex:gpt-2.10-example", "codex:gpt-3-example"]);
    expect(visible(catalog, ["codex:gpt-2.10-example"], ["codex:gpt-3-other"]))
      .toEqual(["codex:gpt-2.9-example", "codex:gpt-3-example", "codex:gpt-3-other"]);
  } finally {
    RECOMMENDED_MODELS.codex = original;
  }
});

it("resolves recommended models anywhere in each catalog and respects explicit choices", () => {
  const catalog = ["older", "custom", "shown", "star", "opus"].map(model =>
    ({ key: "claude:" + model, agent: "claude" as const, custom: model === "custom" }));
  const prefs = { hidden: ["claude:opus"], shown: ["claude:shown"], favorites: ["claude:star"] };
  expect([...hiddenModelChoices(prefs, catalog)].map(c => c.key)).toEqual(["claude:older", "claude:opus"]);
  expect(hiddenModelChoices(prefs, catalog.slice(0, -1)).size).toBe(0);
});

it("restores a default, favorites and tuning independently from a partial older snapshot", async () => {
  const model = { agent: "ollama", model: "offline", effort: "high" };
  const key = JSON.stringify(["project", "ollama:offline"]);
  localStorage.setItem("scarlet.modelPicker.v1", JSON.stringify({ state: {
    defaultProjectModel: model, favorites: [null, "ollama:offline"], hidden: "bad", shown: ["claude:custom"],
    tuningByModel: { [key]: { effort: "low", serviceTier: "priority" }, "other:bad": { effort: 12 } },
    setVisible: false,
  } }));
  await useModelPreferences.persist.rehydrate();
  const restored = useModelPreferences.getState();
  expect(restored).toMatchObject({ defaultProjectModel: model, favorites: ["ollama:offline"], hidden: [], shown: ["claude:custom"] });
  expect(restored.tuningByModel).toEqual({ [key]: { effort: "low", serviceTier: "priority" } });
  expect(typeof restored.setVisible).toBe("function");
  useModelPreferences.setState(useModelPreferences.getInitialState(), true);
});

it("restores the last provider browsed in Settings independently of the default model", async () => {
  const prefs = useModelPreferences.getState();
  const model = { agent: "claude", model: "opus" } as const;
  prefs.setDefaultProjectModel(model);
  prefs.setSettingsProvider("ollama");
  const snapshot = localStorage.getItem("scarlet.modelPicker.v1")!;
  useModelPreferences.setState(useModelPreferences.getInitialState(), true);
  localStorage.setItem("scarlet.modelPicker.v1", snapshot);
  await useModelPreferences.persist.rehydrate();
  expect(useModelPreferences.getState()).toMatchObject({ settingsProvider: "ollama", defaultProjectModel: model });
  localStorage.setItem("scarlet.modelPicker.v1", JSON.stringify({ state: { settingsProvider: "unknown", defaultProjectModel: model } }));
  await useModelPreferences.persist.rehydrate();
  expect(useModelPreferences.getState().settingsProvider).toBeUndefined();
  expect(useModelPreferences.getState().defaultProjectModel).toEqual(model);
  useModelPreferences.setState(prefs, true);
});

it("remembers explicitly showing a recommended model even if a later build stops recommending it", async () => {
  const key = "claude:opus";
  useModelPreferences.getState().setVisible([key], false);
  useModelPreferences.getState().setVisible([key], true);
  await useModelPreferences.persist.rehydrate();
  expect(useModelPreferences.getState().shown).toContain(key);
});

it("scopes hiding a moving alias to its resolved version so a newer release still shows", () => {
  const prefs = () => useModelPreferences.getState();
  const choicesFor = (opusResolved: string | string[], extra: string[] = []) => {
    const opusProfiles = (Array.isArray(opusResolved) ? opusResolved : [opusResolved])
      .map(resolvedModel => ({ efforts: [], speeds: [], resolvedModel }));
    return modelChoices([{
      id: "claude",
      hostNames: opusProfiles.map((_, i) => `Host ${i + 1}`),
      models: ["opus", "fable", "fable[1m]", ...extra],
      modelLabels: { opus: { name: "Opus", custom: false }, fable: { name: "Fable", custom: false }, "fable[1m]": { name: "Fable 1M", custom: false } },
      modelOptions: {
        opus: opusProfiles,
        fable: [{ efforts: [], speeds: [], resolvedModel: "claude-fable-5-2" }],
        "fable[1m]": [{ efforts: [], speeds: [], resolvedModel: "claude-fable-5-2" }],
      },
    }]);
  };
  const visibleKeys = (choices: ReturnType<typeof choicesFor>) => {
    const excluded = hiddenModelChoices(prefs(), choices);
    return choices.filter(c => !excluded.has(c)).map(c => c.key);
  };

  // Hiding Opus while it points to 5.5 hides 5.5 (and any later standalone 5.5 entry), not 5.6.
  const v55 = choicesFor("claude-opus-5-5");
  prefs().setVisible(["claude:opus"], false, resolvedModelMap(v55));
  expect(prefs().hidden).toEqual(["claude:claude-opus-5-5"]);
  expect(visibleKeys(v55)).toEqual(["claude:fable", "claude:fable[1m]"]);
  expect(visibleModelChoices(v55, { agent: "claude", model: "opus" }, prefs(), "app").map(c => c.key))
    .toEqual(["claude:fable", "claude:fable[1m]"]);

  const v56 = choicesFor("claude-opus-5-6", ["claude-opus-5-5"]);
  expect(visibleKeys(v56)).toEqual(["claude:opus", "claude:fable", "claude:fable[1m]"]);
  expect(visibleKeys(choicesFor(["claude-opus-5-5", "claude-opus-5-6"]))).toEqual(["claude:opus", "claude:fable", "claude:fable[1m]"]);

  // Hiding Fable [1m] leaves standard Fable visible and keeps 5.2 hidden if it moves to overflow.
  prefs().setVisible(["claude:fable[1m]"], false, resolvedModelMap(v56));
  expect(visibleKeys(choicesFor("claude-opus-5-6", ["claude-fable-5-2[1m]"]))).toEqual(["claude:opus", "claude:fable"]);

  // Showing or starring clears the matching resolved hide entry.
  prefs().setVisible(["claude:opus"], true, resolvedModelMap(v55));
  expect(prefs().hidden).toEqual(["claude:claude-fable-5-2[1m]"]);
  expect(prefs().shown).toContain("claude:opus");
  expect(visibleKeys(v55)).toEqual(["claude:opus", "claude:fable"]);

  prefs().toggleFavorite("claude:fable[1m]", ["claude-fable-5-2"]);
  expect(prefs().hidden).toEqual([]);
});

it("shows newer versioned Claude releases of recommended families by default and pins legacy hidden aliases on local host load", () => {
  const original = RECOMMENDED_MODELS.claude;
  RECOMMENDED_MODELS.claude = ["opus", "claude-opus-2-6", "fable", "claude-fable-2-2"];
  const oldHosts = useHostsStore.getState();
  try {
    const models = [
      "claude-opus-2-5", "claude-opus-2-6", "claude-opus-2-7", "claude-opus-3",
      "claude-opus-2-6[1m]", "claude-opus-2-6-20261221",
      "claude-fable-2-1", "claude-fable-2-2", "claude-fable-2-3",
      "claude-sonnet-2-6",
    ];
    const catalog = models.map(model => ({ agent: "claude" as const, key: `claude:${model}` }));
    const excluded = hiddenModelChoices({ hidden: [], shown: [], favorites: [] }, catalog);
    expect(catalog.filter(c => !excluded.has(c)).map(c => c.key)).toEqual([
      "claude:claude-opus-2-6", "claude:claude-opus-2-7", "claude:claude-opus-3",
      "claude:claude-opus-2-6[1m]", "claude:claude-fable-2-2", "claude:claude-fable-2-3",
    ]);

    // Legacy unversioned alias entries get rewritten to the concrete version when a local host reports it.
    useModelPreferences.setState({ hidden: ["claude:opus", "claude:fable"], shown: [], favorites: [] });
    useModelPreferences.getState().pinHiddenVersions({ "claude:fable": ["claude-fable-2-2", "claude-fable-2-3"] });
    expect(useModelPreferences.getState().hidden).toEqual(["claude:opus", "claude:fable"]);

    useHostsStore.getState().apply({
      id: "host_local", userId: "usr_1", name: "Laptop", platform: "macos", online: true,
      agents: [{
        id: "claude", installed: true, loggedIn: true, models: ["opus"],
        modelOptions: { opus: { efforts: [], speeds: [], resolvedModel: "claude-opus-2-5" } },
      }],
    });
    expect(useModelPreferences.getState().hidden).toEqual(["claude:claude-opus-2-5", "claude:fable"]);
  } finally {
    RECOMMENDED_MODELS.claude = original;
    useHostsStore.setState(oldHosts, true);
  }
});
