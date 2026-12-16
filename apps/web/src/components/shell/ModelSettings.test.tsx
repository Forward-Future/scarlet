// @vitest-environment happy-dom
import { act } from "react";
import { selectOption } from "../../../test/selectOption";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { expect, it, vi } from "vitest";
import { AgentId, harnessGeneratesImages, type ServerSettings } from "@scarlet/shared";
import { buildDb } from "../../lib/mock/fixtures";
import { useHostsStore } from "../../stores/hosts";
import { useUiStore } from "../../stores/ui";
import { useModelPreferences } from "../../stores/modelPicker";
import { api } from "../../lib/client";
import * as client from "../../lib/client";
import { useProjectStore } from "../../stores/project";
import { showThisComputer } from "../../stores/computerScope";
import { AgentChip } from "../agent/AgentChip";
import { desktop, type HostStatus } from "../../lib/desktop";
import { currentRunChoice } from "../agent/useModelSelection";
import { TaskModelsSettings } from "./TaskModelsSettings";
import { ModelSettings } from "./ModelSettings";

it.each(["local", "linked"])("shares the %s project's choice and tuning with the chat header, separately from new projects", async computer => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const before = useProjectStore.getState(), hosts = useHostsStore.getState(), prefs = useModelPreferences.getState();
  const project = { ...buildDb().projects[0]!, name: "Interview", chatModel: { agent: "codex" as const, model: "missing" } };
  const current = { id: project.id, project, timeline: null, media: [], changes: [], notes: [], renders: [], tasks: [], taskEvents: {} };
  const projectHost = { ...buildDb().hosts[0]!, online: true, agents: [{
    id: "claude" as const, installed: true, loggedIn: true, models: ["opus", "sonnet"], modelLabels: { opus: "Opus", sonnet: "Sonnet" },
    modelOptions: { opus: { efforts: [{ id: "low" }, { id: "high" }], speeds: [{ id: "standard" }, { id: "fast" }] } },
  }] };
  const here = { ...projectHost, agents: [{ id: "ollama" as const, installed: true, loggedIn: true, models: ["local"] }] };
  const defaultProjectModel = computer === "linked" ? { agent: "ollama" as const, model: "local" } : { agent: "claude" as const, model: "sonnet" };
  const studio = "11111111-1111-4111-8111-111111111111";
  const save = vi.spyOn(api, "updateProject").mockImplementation(async (_, body) => ({ project: { ...project, chatModel: body.chatModel } }));
  vi.spyOn(api, "settings").mockResolvedValue({ settings: buildDb().settings });
  vi.spyOn(api, "hosts").mockResolvedValue({ hosts: [projectHost] });
  useProjectStore.setState({ current });
  useHostsStore.setState({ hosts: [projectHost], status: "ready", error: null });
  useModelPreferences.setState({ defaultProjectModel, shown: ["claude:sonnet"],
    hidden: computer === "linked" ? ["claude:opus"] : [], favorites: [], tuningByModel: {} });
  const el = document.createElement("div");
  const root = createRoot(el);
  document.body.append(el);
  const visit = async (settings: boolean) => {
    await act(async () => {
      if (computer === "linked") showThisComputer(settings);
      root.render(<MemoryRouter>{settings ? <ModelSettings projectOpen /> : <AgentChip modelScope="project" variant="header" />}</MemoryRouter>);
    });
  };
  const button = (selector: string) => el.querySelector<HTMLButtonElement>(selector)!;
  const click = (selector: string) => act(async () => button(selector).click());
  try {
    if (computer === "linked") {
      vi.spyOn(client, "activeDevice", "get").mockReturnValue(studio);
      localStorage.setItem("scarlet.device." + studio, "Mac Studio");
      const local = Object.create(api);
      local.hosts = async () => ({ hosts: [here] });
      vi.spyOn(client, "localApi").mockReturnValue(local);
      vi.spyOn(api, "skills").mockResolvedValue({ skills: [] });
      vi.spyOn(api, "styleGuides").mockResolvedValue({ styleGuides: [] });
    }
    await visit(true);
    expect(el.querySelector("#current-project-model")).not.toBeNull();
    expect(el.textContent).toContain("Interview");
    const source = button('[aria-label="Show models from"]');
    if (computer === "linked") {
      expect(source?.textContent).toContain("Mac Studio");
      const toggle = button('[aria-label="Show Claude Code · Opus in selector"]');
      expect(toggle.getAttribute("aria-checked")).toBe("false");
      await act(() => toggle.click());
      expect(button('[aria-label="Show Claude Code · Opus in selector"]').getAttribute("aria-checked")).toBe("true");
      expect(el.querySelector('[aria-label="Show Ollama · local in selector"]')).toBeNull();
      await selectOption(source, "This computer");
      expect(el.querySelector('[aria-label="Show Ollama · local in selector"]')).not.toBeNull();
      expect(el.querySelector('[aria-label="Show Claude Code · Opus in selector"]')).toBeNull();
      expect(save).not.toHaveBeenCalled();
    } else expect(source).toBeNull();
    expect(button("#default-project-model").textContent).toContain(computer === "linked" ? "local" : "Sonnet");
    expect(button("#current-project-model").textContent).toContain("unavailable");
    await click("#current-project-model");
    expect(el.querySelector('[role="dialog"]')!.textContent).not.toContain("local");
    await click('[aria-label="Claude Code · Opus"]');
    await click('[aria-label="Tune Opus options"]');
    await click('[aria-label="Effort"] [role="radio"]:last-child');
    await click('[aria-label="Speed"] [role="radio"]:last-child');
    const tuned = { agent: "claude", model: "opus", effort: "high", serviceTier: "fast" };
    expect(save).toHaveBeenLastCalledWith(project.id, { chatModel: tuned });
    expect(useProjectStore.getState().current?.project.chatModel).toEqual(tuned);
    const selected = button("#current-project-model").textContent;
    await act(() => useModelPreferences.getState().setVisible(["claude:opus"], false));
    expect(button("#current-project-model").textContent).toBe(selected);
    expect(useModelPreferences.getState().hidden).toContain("claude:opus");
    await visit(false);
    expect(currentRunChoice()).toEqual(tuned);
    expect(button(".simple-model").title).toContain("Opus · High effort · Fast");
    await click(".simple-model");
    await click('[aria-label="Claude Code · Sonnet"]');
    await visit(true);
    expect(button("#current-project-model").textContent).toBe("Sonnet");
    await click("#current-project-model");
    expect(el.querySelector('[aria-label="Claude Code · Opus"]')).toBeNull();
    await act(() => useModelPreferences.getState().setVisible(["claude:opus"], true));
    await click('[aria-label="Claude Code · Opus"]');
    expect(save).toHaveBeenLastCalledWith(project.id, { chatModel: tuned });
    expect(useModelPreferences.getState().defaultProjectModel).toEqual(defaultProjectModel);
    let reject!: (error: Error) => void;
    save.mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }));
    await click('[aria-label="Claude Code · Sonnet"]');
    expect(useProjectStore.getState().current?.savingModel).toBe(true);
    await visit(false);
    await act(async () => reject(new Error("Connection lost.")));
    expect(button(".simple-model").title).toContain("Connection lost.");
    expect(useProjectStore.getState().current?.savingModel).toBeFalsy();
    await visit(true);
    expect(button("#current-project-model").textContent).toContain("Opus");
    expect(el.querySelector('[role="alert"]')?.textContent).toContain("Connection lost.");
    await act(() => root.render(<MemoryRouter><ModelSettings /></MemoryRouter>));
    expect(el.querySelector("#current-project-model")).toBeNull();
  } finally {
    await act(async () => { root.unmount(); showThisComputer(false); });
    el.remove();
    localStorage.removeItem("scarlet.device." + studio);
    useProjectStore.setState(before, true);
    useHostsStore.setState(hosts, true);
    useModelPreferences.setState(prefs, true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("sets a persistent default for new projects with the full model selector and effort/speed tuning without changing the editor model", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const hosts = useHostsStore.getState(), prefs = useModelPreferences.getState(), ui = useUiStore.getState();
  const host = buildDb().hosts[0]!;
  const previous = { agent: "claude", model: "opus" } as const;
  const local = { agent: "ollama", model: "qwen3:8b" } as const;
  const claude = {
    id: previous.agent,
    installed: true,
    models: ["opus", "sonnet"],
    modelLabels: { opus: "Opus", sonnet: "Sonnet" },
    modelOptions: {
      opus: {
        efforts: [{ id: "low" }, { id: "high" }],
        defaultEffort: "high",
        speeds: [{ id: "standard", label: "Standard" }, { id: "fast", label: "Fast" }],
      },
    },
  };
  const ollama = { id: local.agent, installed: true, loggedIn: true, models: [local.model] };
  useHostsStore.setState({ status: "ready", hosts: [{ ...host, online: true, agents: [claude, ollama] }] });
  useUiStore.setState({ agent: previous });
  useModelPreferences.setState({ defaultProjectModel: undefined, hidden: [], shown: [], favorites: [] });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const field = () => container.querySelector<HTMLButtonElement>("#default-project-model")!;
  const dialog = () => container.querySelector<HTMLElement>('[role="dialog"][aria-label="Model selector"]');
  try {
    await act(() => root.render(<MemoryRouter><ModelSettings /></MemoryRouter>));
    expect(field().textContent).toContain("Opus");
    expect(field().textContent).toContain("High");
    await act(() => field().click());
    // Opens the full model selector with provider scope bar, search, and tuning dock.
    expect(dialog()).not.toBeNull();
    expect(dialog()!.querySelector('[role="group"][aria-label="Providers"]')).not.toBeNull();
    expect(dialog()!.querySelector('button[aria-label="Search models"]')).not.toBeNull();
    // Tuning effort and speed saves them onto defaultProjectModel without changing the editor's active model.
    await act(() => dialog()!.querySelector<HTMLButtonElement>('button[aria-label="Tune Opus options"]')!.click());
    const low = [...dialog()!.querySelectorAll<HTMLButtonElement>('[aria-label="Effort"] [role="radio"]')].find(b => b.textContent === "Low")!;
    await act(() => low.click());
    const fast = [...dialog()!.querySelectorAll<HTMLButtonElement>('[aria-label="Speed"] [role="radio"]')].find(b => b.textContent === "Fast")!;
    await act(() => fast.click());
    expect(useModelPreferences.getState().defaultProjectModel).toEqual({ agent: "claude", model: "opus", effort: "low", serviceTier: "fast" });
    expect(useUiStore.getState().agent).toEqual(previous);
    // Switching to All lists every visible provider's models; choosing Ollama persists cleanly.
    const allBtn = [...dialog()!.querySelectorAll<HTMLButtonElement>('[aria-label="Providers"] button')].find(b => b.textContent === "All")!;
    await act(() => allBtn.click());
    const options = [...dialog()!.querySelectorAll<HTMLElement>('[aria-label="Models"] [role="radio"]')];
    expect(options.map(o => o.getAttribute("aria-label"))).toEqual(["Claude Code · Opus", `Ollama · ${local.model}`]);
    await act(() => options[1]!.click());
    expect(field().textContent).toBe(local.model);
    expect(useUiStore.getState().agent).toEqual(previous);
    expect(useModelPreferences.getState().defaultProjectModel).toEqual(local);
    expect(JSON.parse(localStorage.getItem("scarlet.modelPicker.v1")!).state.defaultProjectModel).toEqual(local);
    await act(() => useHostsStore.setState({ hosts: [{ ...host, online: true, agents: [claude] }] }));
    expect(field().textContent).toBe("qwen3:8b (offline)");
    expect(field().className).toContain("is-warn");
    expect(useModelPreferences.getState().defaultProjectModel).toEqual(local);
  } finally {
    await act(() => root.unmount());
    container.remove();
    useUiStore.setState(ui, true);
    useHostsStore.setState(hosts, true);
    useModelPreferences.setState(prefs, true);
    vi.unstubAllGlobals();
  }
});

it("remembers the provider being browsed without changing the default or the current project", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const hosts = useHostsStore.getState(), prefs = useModelPreferences.getState(), ui = useUiStore.getState();
  const host = buildDb().hosts[0]!;
  const claude = { id: "claude" as const, installed: true, models: ["opus"] };
  const ollama = { id: "ollama" as const, installed: true, loggedIn: true, models: ["local"] };
  const setOnline = (online: boolean) => useHostsStore.setState({
    status: "ready", hosts: [{ ...host, online: true, agents: online ? [claude, ollama] : [claude] }],
  });
  const defaultModel = { agent: claude.id, model: "opus" };
  setOnline(true);
  useModelPreferences.setState({ defaultProjectModel: defaultModel, hidden: [], shown: [], favorites: [] });
  const container = document.createElement("div");
  const root = createRoot(container);
  const visit = (key: number) => act(() => root.render(<MemoryRouter><ModelSettings key={key} /></MemoryRouter>));
  const selectedTab = () => container.querySelector('[aria-label="Providers"] [aria-pressed="true"]')?.textContent;
  try {
    await visit(1);
    expect(selectedTab()).toBe("Claude Code");
    await act(() => container.querySelector<HTMLButtonElement>('button[aria-label="Ollama"]')!.click());
    await visit(2);
    expect(selectedTab()).toBe("Ollama");
    expect(container.textContent).toContain("Manage visible models");
    expect(container.querySelector('input[type="search"]')?.getAttribute("placeholder")).toContain("Ollama");
    // A temporary fallback during discovery must not overwrite the editor’s choice.
    await act(() => setOnline(false));
    expect(selectedTab()).toBe("Claude Code");
    await visit(3);
    await act(() => setOnline(true));
    expect(selectedTab()).toBe("Ollama");
    expect(useModelPreferences.getState().defaultProjectModel).toEqual(defaultModel);
    expect(useUiStore.getState().agent).toEqual(ui.agent);
  } finally {
    await act(() => root.unmount());
    useHostsStore.setState(hosts, true);
    useModelPreferences.setState(prefs, true);
    vi.unstubAllGlobals();
  }
});

it("renders each model on one line and places disabled models below active ones", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const oldHosts = useHostsStore.getState();
  const oldPrefs = useModelPreferences.getState();
  const host = buildDb().hosts[0]!;
  useHostsStore.setState({
    hosts: [{
      ...host,
      online: true,
      agents: [{
        id: "claude",
        installed: true,
        models: ["opus", "fable[1m]", "sonnet", "haiku"],
        modelLabels: {
          opus: "Opus 5.5",
          "fable[1m]": "Fable 5.2",
          sonnet: "Sonnet 5.5",
          haiku: "Haiku 5.5",
        },
      }],
    }],
  });
  useModelPreferences.setState({ hidden: ["claude:opus", "claude:sonnet"], shown: ["claude:haiku"], favorites: [] });

  const container = document.createElement("div");
  const root = createRoot(container);
  const rows = () => [...container.querySelectorAll("li")];
  const labels = () => rows().map(li => li.querySelector("span")!.textContent);
  const toggle = (label: string) =>
    container.querySelector<HTMLButtonElement>(`button[aria-label="Show Claude Code · ${label} in selector"]`)!;

  try {
    await act(() => root.render(<MemoryRouter><ModelSettings /></MemoryRouter>));

    // Active models appear first in catalog order, disabled models below them in catalog order.
    expect(labels()).toEqual(["Fable 5.2", "Haiku 5.5", "Opus 5.5", "Sonnet 5.5"]);
    expect([...container.querySelectorAll("h4")].map(h => h.textContent)).toEqual(["Models", "Hidden· 2"]);

    // Label and raw model id share a single flex row.
    const textRow = rows()[0]!.querySelector("div")!;
    expect(textRow.className).toContain("flex");
    expect([...textRow.children].map(el => el.textContent)).toEqual(["Fable 5.2", "fable[1m]"]);

    // Turning off an active model moves it below the remaining active models.
    await act(() => toggle("Fable 5.2").click());
    expect(labels()).toEqual(["Haiku 5.5", "Opus 5.5", "Fable 5.2", "Sonnet 5.5"]);
    expect([...container.querySelectorAll("h4")].map(h => h.textContent)).toEqual(["Models", "Hidden· 3"]);

    // Turning a disabled model back on moves it back up with the active models.
    await act(() => toggle("Opus 5.5").click());
    expect(labels()).toEqual(["Opus 5.5", "Haiku 5.5", "Fable 5.2", "Sonnet 5.5"]);
    expect([...container.querySelectorAll("h4")].map(h => h.textContent)).toEqual(["Models", "Hidden· 2"]);
  } finally {
    await act(() => root.unmount());
    useHostsStore.setState(oldHosts, true);
    useModelPreferences.setState(oldPrefs, true);
    vi.unstubAllGlobals();
  }
});

it("enables only recommended frontier models by default across Claude Code, Codex, and Gemini", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const oldHosts = useHostsStore.getState();
  const oldPrefs = useModelPreferences.getState();
  const host = buildDb().hosts[0]!;
  useHostsStore.setState({
    hosts: [{
      ...host,
      online: true,
      agents: [
        {
          id: "claude",
          installed: true,
          models: ["opus", "fable", "sonnet", "haiku"],
          modelLabels: { opus: "Opus 5.5", fable: "Fable 5.2", sonnet: "Sonnet 5.5", haiku: "Haiku 5.5" },
        },
        {
          id: "codex",
          installed: true,
          models: ["gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.1-sol", "gpt-6-luna"],
          modelLabels: { "gpt-6.2-sol": "GPT-6.2-Sol", "gpt-6.2-astra": "GPT-6.2-Astra", "gpt-6.1-sol": "GPT-6.1-Sol", "gpt-6-luna": "GPT-6-Luna" },
        },
        {
          id: "gemini",
          installed: true,
          models: ["gemini-4-neon", "gemini-4-carbon", "gemini-3.8-flash"],
          modelLabels: { "gemini-4-neon": "Gemini 4 Neon", "gemini-4-carbon": "Gemini 4 Carbon", "gemini-3.8-flash": "Gemini 3.8 Flash" },
        },
      ],
    }],
  });
  useModelPreferences.setState({ hidden: [], shown: [], favorites: [] });

  const container = document.createElement("div");
  const root = createRoot(container);
  const activeLabels = () => [...container.querySelectorAll('li[data-model-state="active"]')].map(li => li.querySelector("span")!.textContent);
  const hiddenLabels = () => [...container.querySelectorAll('li[data-model-state="hidden"]')].map(li => li.querySelector("span")!.textContent);
  const switchProvider = (name: string) =>
    [...container.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent?.trim() === name)!;

  try {
    await act(() => root.render(<MemoryRouter><ModelSettings /></MemoryRouter>));
    expect(activeLabels()).toEqual(["Opus 5.5", "Fable 5.2"]);
    expect(hiddenLabels()).toEqual(["Sonnet 5.5", "Haiku 5.5"]);

    await act(() => switchProvider("Codex").click());
    expect(activeLabels()).toEqual(["GPT-6.2-Sol", "GPT-6.2-Astra"]);
    expect(hiddenLabels()).toEqual(["GPT-6.1-Sol", "GPT-6-Luna"]);

    const hidden = hiddenLabels()[0]!;
    const filter = container.querySelector<HTMLInputElement>('input[aria-label="Filter models"]')!;
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(filter, hidden.replaceAll("-", " "));
      filter.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(activeLabels()).toEqual([]);
    expect(hiddenLabels()).toEqual([hidden]);

    await act(() => switchProvider("Gemini").click());
    expect(activeLabels()).toEqual(["Gemini 4 Neon"]);
    expect(hiddenLabels()).toEqual(["Gemini 4 Carbon", "Gemini 3.8 Flash"]);
  } finally {
    await act(() => root.unmount());
    useHostsStore.setState(oldHosts, true);
    useModelPreferences.setState(oldPrefs, true);
    vi.unstubAllGlobals();
  }
});

it("shows a scroll cue for hidden models below when the list overflows and lets you scroll through it", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const oldHosts = useHostsStore.getState();
  const oldPrefs = useModelPreferences.getState();
  const host = buildDb().hosts[0]!;
  useHostsStore.setState({
    hosts: [{
      ...host,
      online: true,
      agents: [{
        id: "gemini",
        installed: true,
        models: ["m1", "m2", "m3", "m4", "m5", "m6"],
        modelLabels: {
          m1: "Model 1",
          m2: "Model 2",
          m3: "Model 3",
          m4: "Model 4",
          m5: "Model 5",
          m6: "Model 6",
        },
      }],
    }],
  });
  useModelPreferences.setState({ hidden: ["gemini:m4", "gemini:m5", "gemini:m6"], favorites: [] });

  const container = document.createElement("div");
  const root = createRoot(container);

  const clientHeight = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(200);
  const scrollHeight = vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(360);

  try {
    await act(() => root.render(<MemoryRouter><ModelSettings /></MemoryRouter>));

    const list = container.querySelector<HTMLDivElement>(".model-list-scroll")!;
    // Simulate viewport height 200 where m4 (first hidden model) is visible and m5/m6 are below the fold.
    const rowTops = [20, 60, 100, 150, 210, 250];
    vi.spyOn(list, "getBoundingClientRect").mockImplementation(() => ({
      top: 0, bottom: 200, left: 0, right: 400, width: 400, height: 200, x: 0, y: 0, toJSON: () => ({}),
    }));
    const rows = [...list.querySelectorAll<HTMLLIElement>("li[data-model-state]")];
    rows.forEach((row, i) => {
      vi.spyOn(row, "getBoundingClientRect").mockImplementation(() => {
        const top = rowTops[i]! - list.scrollTop;
        return { top, bottom: top + 36, left: 0, right: 400, width: 400, height: 36, x: 0, y: top, toJSON: () => ({}) };
      });
    });

    const scrollTo = vi.spyOn(list, "scrollTo").mockImplementation((options?: ScrollToOptions | number, y?: number) => {
      list.scrollTop = typeof options === "number" ? (y ?? 0) : (options?.top ?? 0);
      list.dispatchEvent(new Event("scroll"));
    });

    await act(() => {
      list.dispatchEvent(new Event("scroll"));
    });

    const cueButton = () => [...container.querySelectorAll("button")].find(b =>
      /below|Back to top/.test(b.textContent ?? ""),
    );
    expect(cueButton()?.textContent).toBe("2 more hidden models below");

    // Clicking the cue scrolls down to the bottom and switches the button to Back to top.
    await act(() => {
      cueButton()!.click();
    });
    expect(scrollTo).toHaveBeenLastCalledWith({ top: 160, behavior: "smooth" });
    expect(list.scrollTop).toBe(160);
    expect(cueButton()?.textContent).toBe("Back to top");

    // Clicking Back to top scrolls back up and restores the below-the-fold cue.
    await act(() => {
      cueButton()!.click();
    });
    expect(scrollTo).toHaveBeenLastCalledWith({ top: 0, behavior: "smooth" });
    expect(list.scrollTop).toBe(0);
    expect(cueButton()?.textContent).toBe("2 more hidden models below");

    // When both active and hidden rows lie below the fold, the cue mentions both.
    clientHeight.mockReturnValue(110);
    vi.spyOn(list, "getBoundingClientRect").mockImplementation(() => ({
      top: 0, bottom: 110, left: 0, right: 400, width: 400, height: 110, x: 0, y: 0, toJSON: () => ({}),
    }));
    await act(() => {
      list.dispatchEvent(new Event("scroll"));
    });
    expect(cueButton()?.textContent).toBe("4 more models below · 3 hidden");

    // When the list no longer overflows, no scroll cue is rendered.
    scrollHeight.mockReturnValue(110);
    await act(() => {
      list.dispatchEvent(new Event("scroll"));
    });
    expect(cueButton()).toBeUndefined();
  } finally {
    clientHeight.mockRestore();
    scrollHeight.mockRestore();
    await act(() => root.unmount());
    useHostsStore.setState(oldHosts, true);
    useModelPreferences.setState(oldPrefs, true);
    vi.unstubAllGlobals();
  }
});

it("shows the active Hearing and Vision models and lets the editor save each choice independently", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const oldHosts = useHostsStore.getState();
  const host = buildDb().hosts[0]!;
  let saved: ServerSettings = { ...buildDb().settings, listening: "auto", watching: "auto" };
  vi.spyOn(api, "settings").mockImplementation(async () => ({ settings: saved }));
  const update = vi.spyOn(api, "updateSettings").mockImplementation(async patch => ({ settings: (saved = { ...saved, ...patch }) }));
  const container = document.createElement("div");
  const root = createRoot(container);
  const status = (id: string) => container.querySelector(`li[aria-labelledby="${id}"] .task-model-helper-status`)!.textContent;
  const shown = (id: string) => container.querySelector(`#${id}`)!.textContent;
  const show = async (agents: typeof host.agents) => {
    useHostsStore.setState({ hosts: [{ ...host, online: true, agents }], status: "ready" });
    await act(async () => root.render(<MemoryRouter><TaskModelsSettings key={`tm-${Math.random()}`} /></MemoryRouter>));
    await act(async () => {});
  };
  const claude = { id: "claude" as const, installed: true };
  const gemini = { id: "gemini" as const, installed: true, models: ["gemini-4-neon", "gemini-3.8-flash", "claude-opus-5-5"], modelLabels: { "gemini-4-neon": "Gemini 4 Neon", "gemini-3.8-flash": "Gemini 3.8 Flash", "claude-opus-5-5": "Opus 5.5" } };
  const codex = { id: "codex" as const, installed: true, models: ["gpt-6.2-sol", "gpt-6-astra-audio"], modelLabels: { "gpt-6-astra-audio": "GPT-6 Astra Audio" } };
  try {
    await show([claude]);
    expect(container.querySelectorAll("section.card")).toHaveLength(1);
    expect(shown("hearing-model")).toBe("None");
    expect(shown("vision-model")).toBe("None");
    expect(status("hearing-heading")).toBe("No model here can hear. Refresh models or sign in to an account that supports audio. Manage sign-in");
    expect(status("vision-heading")).toBe("No Vision model is available. Refresh models or sign in to an account that supports video review. Manage sign-in");
    await show([claude, gemini, codex]);
    expect(shown("hearing-model")).toBe("Gemini");
    expect(container.querySelector("#hearing-model")?.getAttribute("title")).not.toContain("Automatic");
    expect(status("hearing-heading")).toBe("Gemini hears the sound for models that can’t, so Scarlet catches a stumble or a clipped word the transcript misses.");
    expect(shown("vision-model")).toBe("Gemini 4 Neon");
    expect(container.querySelector("#vision-model")?.getAttribute("title")).not.toContain("Automatic");
    expect(status("vision-heading")).toBe("Gemini 4 Neon watches video for models that can’t, so Scarlet sees how cuts, graphics and demos play with sound.");
    // The two menus filter this catalog independently.
    await act(async () => container.querySelector<HTMLButtonElement>("#hearing-model")!.click());
    const hearingDialog = container.querySelector<HTMLElement>('[role="dialog"][aria-label="Model selector"]')!;
    expect(hearingDialog).not.toBeNull();
    expect(hearingDialog.querySelector('[role="group"][aria-label="Providers"]')).not.toBeNull();
    expect(hearingDialog.querySelector('button[aria-label="Search models"]')).not.toBeNull();
    expect([...hearingDialog.querySelectorAll<HTMLElement>('[aria-label="Models"] [role="radio"]')].map(o => o.getAttribute("aria-label") ?? o.textContent))
      .toEqual(Object.values(gemini.modelLabels).slice(0, 2).map(name => `Gemini · ${name}`));
    expect(update).not.toHaveBeenCalled();
    await act(async () => hearingDialog.querySelector<HTMLElement>('[role="radio"][aria-label="Gemini · Gemini 3.8 Flash"]')!.click());
    expect(container.querySelector('[role="dialog"][aria-label="Model selector"]')).toBe(hearingDialog);
    await act(async () => container.querySelector<HTMLButtonElement>("#hearing-model")!.click());
    expect(update).toHaveBeenLastCalledWith({ listening: "gemini:gemini-3.8-flash" });
    expect(status("hearing-heading")).toMatch(/^Gemini 3.8 Flash hears the sound/);
    await act(async () => container.querySelector<HTMLButtonElement>("#vision-model")!.click());
    const visionDialog = container.querySelector<HTMLElement>('[role="dialog"][aria-label="Model selector"]')!;
    expect(visionDialog).not.toBeNull();
    expect(visionDialog.querySelector('[role="group"][aria-label="Providers"]')).not.toBeNull();
    expect([...visionDialog.querySelectorAll<HTMLElement>('[aria-label="Models"] [role="radio"]')].map(o => o.getAttribute("aria-label") ?? o.textContent))
      .toEqual([`Gemini · ${shown("vision-model")}`]);
    expect(visionDialog.querySelector('[aria-label="Models"] [aria-checked="true"]')?.textContent).toBe(shown("vision-model"));
    await act(async () => visionDialog.querySelector<HTMLElement>('[role="radio"][aria-label="Gemini · Gemini 4 Neon"]')!.click());
    expect(container.querySelector('[role="dialog"][aria-label="Model selector"]')).toBe(visionDialog);
    await act(async () => container.querySelector<HTMLButtonElement>("#vision-model")!.click());
    expect(update).toHaveBeenLastCalledWith({ watching: "gemini:gemini-4-neon" });
    // A picked Hearing model Scarlet can't use says so in amber while Vision keeps working independently.
    saved = { ...saved, listening: "codex:gpt-6-astra-audio" };
    await show([claude, gemini]);
    expect(status("hearing-heading")).toBe("gpt-6-astra-audio isn’t available, so nothing hears for now. Sign in again or choose another model. Manage sign-in");
    expect(container.querySelector("#hearing-model")?.className).toContain("is-warn");
    expect(status("vision-heading")).toMatch(/^Gemini 4 Neon watches video/);
    saved = { ...saved, listening: "codex:example" };
    const refreshed = (inputModalities: string[]) => ({
      ...codex, models: ["example"], modelLabels: { example: "Example" },
      modelOptions: { example: { efforts: [], speeds: [], inputModalities } },
    });
    await show([refreshed(["audio"]), gemini]);
    expect(status("hearing-heading")).toMatch(/^Example hears/);
    const updateInputs = async (inputs: string[]) => {
      await act(async () => useHostsStore.setState({ hosts: [{ ...host, online: true, agents: [refreshed(inputs), gemini] }] }));
    };
    await updateInputs(["image"]);
    expect(shown("hearing-model")).toBe("Example (unavailable)");
    expect(status("hearing-heading")).toContain("no longer available for Hearing");
    await updateInputs(["audio"]);
    expect(shown("hearing-model")).toBe("Example");
    expect(saved.listening).toBe("codex:example");
    const reviewer = { ...codex, models: ["sample-review"], modelOptions: {
      "sample-review": { efforts: [], speeds: [], inputModalities: ["text", "image", "audio"] },
    } };
    saved = { ...saved, watching: "auto" };
    await show([reviewer, gemini]);
    await act(async () => container.querySelector<HTMLButtonElement>("#vision-model")!.click());
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Providers"] [aria-label="Codex"]')!.click());
    const row = container.querySelector<HTMLButtonElement>('[role=radio][aria-label="Codex · sample-review"]');
    expect(row).not.toBeNull();
    await act(async () => row!.click());
    expect(update).toHaveBeenLastCalledWith({ watching: "codex:sample-review" });
    expect(shown("vision-model")).toBe("sample-review");
    expect(status("vision-heading")).toContain("timestamped frames");
    expect(saved.listening).toBe("codex:example");
    saved = { ...saved, listening: "off", watching: "off" };
    await show([claude, gemini]);
    expect(status("hearing-heading")).toBe("Off: models that can’t hear read the transcript and a picture of the sound instead.");
    expect(status("vision-heading")).toBe("Off: models that can’t watch video look at still frames and the transcript instead.");
    expect(container.querySelector("#hearing-model")?.className).toContain("is-muted");
  } finally {
    act(() => root.unmount());
    useHostsStore.setState(oldHosts, true);
    vi.restoreAllMocks();
  }
});

it("shows only image generators, including when an earlier selection named a chat model", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const oldHosts = useHostsStore.getState();
  const host = buildDb().hosts[0]!;
  let saved: ServerSettings = { ...buildDb().settings, imageGeneration: "auto" };
  vi.spyOn(api, "settings").mockImplementation(async () => ({ settings: saved }));
  const update = vi.spyOn(api, "updateSettings").mockImplementation(async patch => ({ settings: (saved = { ...saved, ...patch }) }));
  const container = document.createElement("div");
  const root = createRoot(container);
  const status = (id: string) => container.querySelector(`li[aria-labelledby="${id}"] .task-model-helper-status`)!.textContent;
  const shown = (id: string) => container.querySelector(`#${id}`)!.textContent;
  const show = async (agents: typeof host.agents) => {
    useHostsStore.setState({ hosts: [{ ...host, online: true, agents }], status: "ready" });
    await act(async () => root.render(<MemoryRouter><TaskModelsSettings key={`img-${Math.random()}`} /></MemoryRouter>));
    await act(async () => {});
  };
  const claude = { id: "claude" as const, installed: true };
  const gemini = {
    id: "gemini" as const,
    installed: true,
    loggedIn: true,
    model: "helper-a",
    models: ["helper-a", "helper-b"],
    modelLabels: { "helper-a": "Helper A", "helper-b": "Helper B" },
  };
  try {
    await show([claude]);
    expect(shown("image-generation-model")).toBe("None");
    expect(status("image-generation-heading")).toContain("Sign in to Gemini to generate images with Nano Banana");

    await show([claude, gemini]);
    expect(shown("image-generation-model")).toBe("Nano Banana");
    expect(status("image-generation-heading")).toContain("generates custom illustrations");

    await act(async () => container.querySelector<HTMLButtonElement>("#image-generation-model")!.click());
    const dialog = container.querySelector<HTMLElement>('[role="dialog"][aria-label="Model selector"]')!;
    expect(dialog).not.toBeNull();
    const options = [...dialog.querySelectorAll<HTMLElement>('[aria-label="Models"] [role="radio"]')].map(o => o.getAttribute("aria-label") ?? o.textContent);
    expect(options).toEqual(["OffDon’t generate images", "Gemini · Nano Banana"]);
    expect(dialog.querySelector('[aria-label="Models"] [aria-checked="true"]')?.textContent).toBe("Nano Banana");
    expect(update).not.toHaveBeenCalled();

    expect(dialog.querySelector("[data-model-abilities]")).toBeNull();
    await act(async () => dialog.querySelector<HTMLElement>('[role="radio"][aria-label="Gemini · Nano Banana"]')!.click());
    expect(update).toHaveBeenLastCalledWith({ imageGeneration: "gemini:default" });
    expect(status("image-generation-heading")).toContain("Nano Banana generates custom illustrations");
    expect(shown("image-generation-model")).toBe("Nano Banana");

    saved.imageGeneration = { model: "gemini:helper-b", effort: "high" };
    const tuned = { ...gemini, modelOptions: {
      "helper-b": { efforts: [{ id: "low" }, { id: "high" }], speeds: [], inputModalities: ["video", "audio"] },
    } };
    await show([claude, tuned]);
    expect(shown("image-generation-model")).toContain("Nano Banana");
    expect(shown("image-generation-model")).toContain("High");
    await act(async () => container.querySelector<HTMLButtonElement>("#image-generation-model")!.click());
    const reopened = container.querySelector<HTMLElement>('[role="dialog"][aria-label="Model selector"]')!;
    expect(reopened.querySelector('[role="radio"][aria-checked="true"]')?.textContent).toBe("Nano Banana");
    expect(reopened.textContent).not.toContain("Helper B");
    expect(reopened.querySelector("[data-model-abilities]")).toBeNull();
    await act(async () => reopened.querySelector<HTMLButtonElement>('[aria-label^="Tune "]')!.click());
    await act(async () => reopened.querySelector<HTMLButtonElement>('[aria-label="Effort"] [role="radio"]:first-child')!.click());
    expect(update).toHaveBeenLastCalledWith({ imageGeneration: { model: "gemini:helper-b", effort: "low" } });
    await show([claude]);
    expect(shown("image-generation-model")).toBe("Nano Banana (not signed in)");
    await show([claude, { ...gemini, models: ["helper-a"] }]);
    expect(shown("image-generation-model")).toBe("Previous selection (unavailable)");

    await act(async () => container.querySelector<HTMLButtonElement>("#image-generation-model")!.click());
    const offOption = [...container.querySelectorAll<HTMLElement>('[aria-label="Models"] [role="radio"]')].find(o => o.textContent?.startsWith("Off"))!;
    await act(async () => offOption.click());
    expect(update).toHaveBeenLastCalledWith({ imageGeneration: "off" });
    expect(status("image-generation-heading")).toContain("Off: Scarlet only uses your footage, web captures, and drawn motion graphics.");
    expect(container.querySelector("#image-generation-model")?.className).toContain("is-muted");
  } finally {
    act(() => root.unmount());
    useHostsStore.setState(oldHosts, true);
    vi.restoreAllMocks();
  }
});

it("offers sign-in in the model selector only for disconnected providers", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  const oldHosts = useHostsStore.getState();
  const oldPrefs = useModelPreferences.getState();
  const host = buildDb().hosts[0]!;
  const claude = { id: "claude" as const, installed: true, loggedIn: true, auth: "subscription" as const, plan: "max", models: ["opus"], modelLabels: { opus: "Opus 5.5" } };
  const geminiDisconnected = { id: "gemini" as const, installed: true, loggedIn: false };
  const localHost: HostStatus = {
    hostId: "local",
    agents: [claude, { id: "codex", installed: false }, geminiDisconnected],
    running: [],
    connected: true,
    name: "Studio Mac",
    error: null,
    mcpCommand: null,
    configured: true,
  };
  useHostsStore.setState({ status: "ready", hosts: [{ ...host, online: true, agents: [claude, geminiDisconnected] }] });
  useModelPreferences.setState({ hidden: [], shown: [], favorites: [] });
  vi.spyOn(desktop, "onHostStatus").mockResolvedValue(() => {});
  vi.spyOn(desktop, "hostStatus").mockResolvedValue(localHost);
  vi.spyOn(desktop, "onAgentLogin").mockResolvedValue(() => {});
  vi.spyOn(desktop, "agentLoginStatus").mockResolvedValue(null);
  const startLogin = vi.spyOn(desktop, "agentLoginStart").mockImplementation(async agent => ({ agent, state: "waiting", acceptsCode: true }));
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const button = (text: string) => [...container.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent?.trim() === text);
  try {
    await act(async () => root.render(<MemoryRouter><ModelSettings /></MemoryRouter>));
    await act(async () => {});
    // Disconnected installed provider (Gemini) stays visible in the provider bar, while uninstalled Codex stays out.
    const tabs = [...container.querySelectorAll<HTMLButtonElement>('[role="group"][aria-label="Providers"] button')];
    expect(tabs.map(b => b.textContent?.trim())).toEqual(["Claude Code", "Gemini"]);
    expect(tabs[1]?.getAttribute("title")).toBe("Gemini · Not signed in");
    expect(tabs[1]?.getAttribute("aria-description")).toBe("Not signed in");
    expect(button("Switch account")).toBeUndefined();
    expect(button("Sign in with Claude")).toBeUndefined();
    expect(button("Sign in with Google")).toBeUndefined();
    // Selecting disconnected Gemini shows its disconnected panel with one-click Sign in with Google.
    await act(async () => tabs[1]!.click());
    expect(container.querySelector('[data-provider-disconnected="gemini"]')?.textContent).toContain("Gemini isn’t signed in");
    expect(button("Sign in with Google")).toBeDefined();
    await act(async () => button("Sign in with Google")!.click());
    expect(startLogin).toHaveBeenCalledWith("gemini");
    // Even when every installed provider is disconnected (zero online models), tabs stay visible to sign back in.
    vi.mocked(desktop.hostStatus).mockResolvedValue({
      ...localHost,
      agents: [{ id: "claude", installed: true, loggedIn: false }, geminiDisconnected],
    });
    useHostsStore.setState({ status: "ready", hosts: [{ ...host, online: true, agents: [{ id: "claude", installed: true, loggedIn: false }, geminiDisconnected] }] });
    await act(async () => root.render(<MemoryRouter><ModelSettings key="all-disconnected" /></MemoryRouter>));
    await act(async () => {});
    expect([...container.querySelectorAll<HTMLButtonElement>('[role="group"][aria-label="Providers"] button')].map(b => b.textContent?.trim()))
      .toEqual(["Claude Code", "Gemini"]);
    expect(button("Sign in with Google")).toBeDefined();
    await act(() => button("Claude Code")!.click());
    expect(button("Sign in with Claude")).toBeDefined();
  } finally {
    await act(async () => root.unmount());
    container.remove();
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    useHostsStore.setState(oldHosts, true);
    useModelPreferences.setState(oldPrefs, true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it.each(["listening", "watching", "imageGeneration"] as const)("saves and restores %s options independently", async key => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const oldHosts = useHostsStore.getState();
  const host = buildDb().hosts[0]!;
  const model = "example";
  const profile = { efforts: [{ id: "first" }, { id: "second" }], defaultEffort: "first", speeds: [{ id: "express" }] };
  const provider = { id: AgentId.options.find(harnessGeneratesImages)!, installed: true, loggedIn: true, models: [model],
    modelOptions: { [model]: { ...profile, inputModalities: ["audio", "video"] } } };
  const original = buildDb().settings;
  let saved: ServerSettings = { ...original, [key]: "auto" };
  vi.spyOn(api, "settings").mockImplementation(async () => ({ settings: saved }));
  vi.spyOn(api, "updateSettings").mockImplementation(async patch => ({ settings: (saved = { ...saved, ...patch }) }));
  const container = document.createElement("div");
  const root = createRoot(container);
  const mount = async (id: number) => act(async () => root.render(<MemoryRouter><TaskModelsSettings key={id} /></MemoryRouter>));
  const field = () => container.querySelector<HTMLButtonElement>(`[data-helper="${key}"] .task-model-trigger`)!;
  const click = async (selector: string) => act(async () => container.querySelector<HTMLButtonElement>(selector)!.click());
  try {
    useHostsStore.setState({ status: "ready", hosts: [{ ...host, online: true, agents: [provider] }] });
    await mount(1);
    await act(async () => field().click());
    const modelKey = `${provider.id}:${key === "imageGeneration" ? "default" : model}`;
    expect(container.querySelector('[aria-label="Models"]')?.textContent).not.toContain("Automatic");
    expect(saved[key]).toBe("auto");
    await click('[aria-label="Models"] [role="radio"][aria-checked="true"]');
    expect(saved[key]).toBe(modelKey);
    expect(field().textContent).toContain("First");
    await click('[aria-label^="Tune "]');
    await click('[aria-label="Effort"] [role="radio"]:last-child');
    await click('[aria-label="Speed"] [role="radio"]:last-child');
    const tuned = { model: modelKey, effort: "second", serviceTier: "express" };
    expect(saved).toEqual({ ...original, [key]: tuned });
    await mount(2);
    expect(field().textContent).toContain("Second");
    await act(async () => field().click());
    await click('[aria-label^="Tune "]');
    expect(container.querySelector('[aria-label="Speed"] [aria-checked="true"]')?.textContent).toBe("Express");
    expect(container.querySelector('[aria-label="Models"]')?.textContent).not.toContain("Automatic");
    await click('[aria-label="Models"] [role="radio"][aria-checked="true"]');
    expect(saved[key]).toEqual(tuned);
  } finally {
    await act(() => root.unmount());
    useHostsStore.setState(oldHosts, true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
