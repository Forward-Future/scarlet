// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { createMemoryRouter, MemoryRouter, Route, RouterProvider, Routes } from "react-router-dom";
import { expect, it, onTestFinished, vi } from "vitest";
import type { AgentHost } from "@scarlet/shared";
import * as client from "../../lib/client";
import { api } from "../../lib/client";
import { buildDb, PRJ } from "../../lib/mock/fixtures";
import { desktop, type AgentLoginStatus, type HostStatus } from "../../lib/desktop";
import { ProjectLayout } from "../shell/ProjectLayout";
import { usePlayerStore } from "../../stores/player";
import { useProjectStore } from "../../stores/project";
import { SettingsPage } from "../../pages/SettingsPage";
import { useHostsStore } from "../../stores/hosts";
import { useModelPreferences } from "../../stores/modelPicker";
import { useUiStore } from "../../stores/ui";
import { AgentChip, useAgentAvailability } from "./AgentChip";
import { Dropdown } from "../shell/WorkspaceNavigation";
import { ProviderSettings } from "../shell/ProviderSettings";

function modelHost(models: string[]): AgentHost {
  return { ...buildDb().hosts[0]!, online: true, agents: [{
    id: "codex", installed: true, loggedIn: true, models,
    modelOptions: { "gpt-6.1-sol": { efforts: [{ id: "high" }], speeds: [{ id: "priority" }] } },
  }] };
}

function setupModelRefresh(initial: AgentHost) {
  const oldHosts = useHostsStore.getState();
  const oldUi = useUiStore.getState();
  const oldPrefs = useModelPreferences.getState();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  const hostStatus: HostStatus = { hostId: initial.id, agents: initial.agents, connected: true, configured: true,
    name: initial.name, running: [], error: null, mcpCommand: null };
  vi.spyOn(desktop, "hostStatus").mockResolvedValue(hostStatus);
  vi.spyOn(desktop, "onHostStatus").mockResolvedValue(() => {});
  vi.spyOn(desktop, "info").mockResolvedValue({ version: "test", platform: "macos", arch: "arm64",
    dataDir: "", logDir: "", customOpenaiModels: ["studio-model"] });
  const discover = vi.spyOn(desktop, "hostRefreshAgents").mockResolvedValue(hostStatus);
  const readHosts = vi.spyOn(api, "hosts").mockResolvedValue({ hosts: [initial] });
  useHostsStore.setState({ hosts: [initial], status: "ready", error: null, customOpenaiModels: [], customClaudeModels: [] });
  useUiStore.setState({ agentSetupOpen: false, agent: { agent: "codex", model: "gpt-6.1-sol", effort: "high", serviceTier: "priority" } });
  useModelPreferences.setState({ hidden: ["codex:gpt-6-luna"], favorites: ["codex:gpt-6.1-sol"] });
  const container = document.createElement("div");
  const root = createRoot(container);
  onTestFinished(async () => {
    await act(() => root.unmount());
    useHostsStore.setState(oldHosts, true);
    useUiStore.setState(oldUi, true);
    useModelPreferences.setState(oldPrefs, true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });
  return { container, root, hostStatus, discover, readHosts };
}

function refreshButton(container: Element) {
  const button = [...container.querySelectorAll("button")].find(b => b.textContent === "Refresh models");
  expect(button).toBeDefined();
  return button!;
}

it("keeps the model tooltip compact while the accessible name explains the default effort", async () => {
  const host = modelHost([]);
  host.agents = [{
    id: "gemini", installed: true, loggedIn: true, models: ["example"], modelLabels: { example: "Gemini Example" },
    modelOptions: { example: {
      efforts: [{ id: "medium" }, { id: "high" }], defaultEffort: "medium",
      speeds: [{ id: "standard" }, { id: "fast" }],
    } },
  }];
  const { container, root } = setupModelRefresh(host);
  const pick = { agent: "gemini" as const, model: "example" };
  useUiStore.setState({ agent: pick });
  await act(() => root.render(<MemoryRouter><AgentChip variant="header" /></MemoryRouter>));
  const button = container.querySelector<HTMLButtonElement>(".simple-model")!;
  expect(button.title).toBe("Gemini Example · Medium effort");
  expect(button.getAttribute("aria-label")).toContain("Thinking effort: Medium");
  await act(() => useUiStore.setState({ agent: { ...pick, effort: "high", serviceTier: "fast" } }));
  expect(button.title).toBe("Gemini Example · High effort · Fast");
  await act(() => useUiStore.setState({ agent: { ...pick, serviceTier: "standard" } }));
  expect(button.title).toBe("Gemini Example · Medium effort");
});

it("saves project choices without changing the default and recovers from a failed save", async () => {
  const { container, root } = setupModelRefresh(modelHost(["gpt-6.1-sol", "gpt-6-astra"]));
  const previous = useProjectStore.getState();
  const project = buildDb().projects.find(p => p.id === PRJ)!;
  const saveDefault = vi.spyOn(desktop, "saveEditorModel").mockResolvedValue(undefined);
  onTestFinished(() => { useProjectStore.setState(previous, true); });
  useProjectStore.setState({ current: { id: PRJ, project, timeline: null, media: [], changes: [],
    notes: [], renders: [], tasks: [], taskEvents: {} } });
  const save = vi.spyOn(api, "updateProject").mockImplementation(async (_, body) => ({
    project: { ...project, chatModel: body.chatModel },
  }));
  const click = (b: HTMLButtonElement) => act(async () => b.click());
  const byLabel = (label: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
  const byText = (text: string) => [...container.querySelectorAll("button")].find(b => b.textContent === text)!;
  await act(async () => root.render(<MemoryRouter>
    <AgentChip modelScope="project" variant="header" /><AgentChip variant="icon" />
  </MemoryRouter>));
  const header = container.querySelector<HTMLButtonElement>(".simple-model")!;
  await click(header);
  await click(byLabel("Tune gpt-6.1-sol options"));
  await click(byText("Standard"));
  await click(byLabel("Codex · gpt-6-astra"));
  expect(header.title).toContain("gpt-6-astra");
  expect(byLabel("Choose model").title).toContain("gpt-6.1-sol");
  await click(byLabel("Codex · gpt-6.1-sol"));
  const tuned = { agent: "codex", model: "gpt-6.1-sol", effort: "high" };
  expect(useProjectStore.getState().current?.project.chatModel).toEqual(tuned);
  expect(useUiStore.getState().agent).toEqual({ ...tuned, serviceTier: "priority" });
  expect(saveDefault).not.toHaveBeenCalled();
  expect(container.textContent).not.toMatch(/app default|This project only|Keep for this project/i);
  save.mockRejectedValueOnce(new Error("Connection lost."));
  await click(byLabel("Codex · gpt-6-astra"));
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("Connection lost.");
  expect(useProjectStore.getState().current?.project.chatModel).toEqual(tuned);
  await click(byLabel("Codex · gpt-6-astra"));
  expect(container.querySelector('[role="alert"]')).toBeNull();
  expect(useProjectStore.getState().current?.project.chatModel?.model).toBe("gpt-6-astra");
  expect(saveDefault).not.toHaveBeenCalled();
});

it.each(["local", "linked"])("opens Models in one click from a %s project", async (computer) => {
  const { container, root } = setupModelRefresh(buildDb().hosts[0]!);
  if (computer === "linked") vi.spyOn(client, "activeDevice", "get").mockReturnValue("2f1b15a7-5282-4989-9b16-2fb18f7114c5");
  const router = createMemoryRouter([
    { path: "/p/:id", element: <AgentChip variant="header" modelScope="project" /> },
    { path: "/settings", element: <SettingsPage /> },
  ], { initialEntries: ["/p/test"] });
  await act(async () => root.render(<RouterProvider router={router} />));
  await act(() => container.querySelector<HTMLButtonElement>(".simple-model")!.click());
  const picker = container.querySelector('[aria-label="Model selector"]')!;
  expect(!!picker.querySelector("[data-model-computer]")).toBe(computer === "linked");
  const settings = picker.querySelector<HTMLElement>('[aria-label="Model settings"]')!;
  expect(settings.title).toBe("Model settings");
  expect(settings.hasAttribute("aria-haspopup")).toBe(false);
  await act(async () => settings.click());
  expect(router.state.location).toMatchObject({ pathname: "/settings", hash: "#models" });
  expect(container.querySelector('[aria-label="Model selector"]')).toBeNull();
  expect(container.querySelector(".settings-section-title")?.textContent).toBe("Models");
  expect(useUiStore.getState().agentSetupOpen).toBe(false);
});

it("shares one discovery between the empty picker and Settings while preserving model preferences", async () => {
  const { container, root, hostStatus, discover, readHosts } = setupModelRefresh(modelHost([]));
  readHosts.mockResolvedValue({ hosts: [modelHost(["gpt-6.1-sol", "gpt-6-luna", "gpt-6.2-sol", "studio-model"])] });
  let finishDiscovery!: (value: HostStatus) => void;
  discover.mockReturnValueOnce(new Promise(resolve => { finishDiscovery = resolve; }));
  await act(() => root.render(<MemoryRouter><AgentChip variant="icon" /><ProviderSettings /></MemoryRouter>));
  const trigger = container.querySelector<HTMLButtonElement>('[aria-haspopup="dialog"]')!;
  await act(() => trigger.click());
  const picker = container.querySelector('[aria-label="Model selector"]')!;
  expect(picker.querySelector('a[href="/settings#models"]')?.textContent).toBe("Model settings");
  const refreshPicker = refreshButton(picker);
  const refreshSettings = refreshButton(container.querySelector("section")!);
  try {
    await act(() => { refreshPicker.click(); refreshPicker.click(); refreshSettings.click(); });
    expect(discover).toHaveBeenCalledTimes(1);
    expect(readHosts).not.toHaveBeenCalled();
    expect(refreshPicker.disabled).toBe(true);
    expect(refreshSettings.disabled).toBe(true);
    expect(picker.querySelector('[aria-label="Models"]')).toBeNull();
  } finally {
    await act(() => finishDiscovery(hostStatus));
  }
  expect(readHosts).toHaveBeenCalledTimes(1);
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
  expect(picker.querySelector('[role="status"]')?.textContent).toContain("Models refreshed");
  expect(picker.contains(refreshPicker)).toBe(false);
  expect(refreshSettings.disabled).toBe(false);
  expect(picker.querySelector('[aria-label="Codex · gpt-6.2-sol"]')).toBeTruthy();
  expect(picker.querySelector('[aria-label="Codex · studio-model · Custom"]')).toBeTruthy();
  expect(picker.querySelector('[aria-label="Codex · gpt-6-luna"]')).toBeNull();
  expect(picker.querySelector('[aria-label="Favorite Codex · gpt-6.1-sol"]')?.getAttribute("aria-pressed")).toBe("true");
  expect(picker.querySelector('[aria-label="Codex · gpt-6.1-sol"]')?.getAttribute("aria-checked")).toBe("true");
  expect(useUiStore.getState().agent).toEqual({ agent: "codex", model: "gpt-6.1-sol", effort: "high", serviceTier: "priority" });
});

it("refreshes an empty catalog directly and lets the editor retry a failed discovery from the picker", async () => {
  const { container, root, discover, readHosts, hostStatus } = setupModelRefresh(modelHost([]));
  discover.mockResolvedValueOnce({ ...hostStatus, error: "Codex timed out. Try refreshing again." });
  await act(() => root.render(<MemoryRouter initialEntries={["/p/test"]}>
    <Dropdown label="More" button="⋯">{() => <AgentChip variant="menu" />}</Dropdown>
  </MemoryRouter>));
  await act(() => container.querySelector<HTMLButtonElement>('[aria-label="More"]')!.click());
  const row = container.querySelector<HTMLButtonElement>('[role="menuitem"][aria-label="Refresh models"]')!;
  await act(() => row.click());
  const picker = container.querySelector('[aria-label="Model selector"]')!;
  expect(discover).toHaveBeenCalledTimes(1);
  expect(useUiStore.getState().agentSetupOpen).toBe(false);
  expect(picker.querySelector('[role="alert"]')?.textContent).toContain("Codex timed out. Try refreshing again.");
  expect(picker.textContent).not.toContain("Models refreshed");

  readHosts.mockResolvedValue({ hosts: [modelHost(["gpt-6.2-sol"])] });
  await act(() => refreshButton(picker).click());
  expect(row.getAttribute("aria-expanded")).toBe("true");
  expect(container.querySelector('[role="menu"]')).toBeTruthy();
  expect(discover).toHaveBeenCalledTimes(2);
  expect(picker.querySelector('[role="alert"]')).toBeNull();
  expect(picker.querySelector('[role="status"]')?.textContent).toContain("Models refreshed");
  expect(picker.querySelector('[aria-label="Codex · gpt-6.2-sol"]')).toBeTruthy();
});

it("shows the model name and effort dial and returns focus after keyboard navigation", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const oldHosts = useHostsStore.getState();
  const oldUi = useUiStore.getState();
  const savedPick = localStorage.getItem("scarlet.agent");
  const model = "sample-model";
  const host = { ...buildDb().hosts[0]!, online: true };
  useHostsStore.setState({ customOpenaiModels: [model], hosts: [{ ...host, agents: [{
    id: "codex", installed: true, models: [model, "gpt-6-astra"], modelLabels: { [model]: "Sample Model" },
    modelOptions: {
      [model]: { efforts: [{ id: "medium" }, { id: "high" }], defaultEffort: "medium", speeds: [{ id: "priority" }] },
      "gpt-6-astra": { efforts: [{ id: "low" }], defaultEffort: "low", speeds: [] },
    },
  }] }, { ...host, id: "second", agents: [{ id: "codex", installed: true, models: ["gpt-6-astra"] }] }] });
  useUiStore.setState({ agent: { agent: "codex", model, serviceTier: "priority" } });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const press = (key: string) => act(() => {
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  });
  try {
    await act(() => root.render(<MemoryRouter><AgentChip /></MemoryRouter>));
    const trigger = container.querySelector<HTMLButtonElement>('[aria-haspopup="dialog"]')!;
    expect(trigger.textContent).toBe("Sample Model");
    expect(trigger.querySelectorAll("svg")).toHaveLength(1);
    expect(trigger.title).toBe("Thinking effort: Medium");
    expect(trigger.getAttribute("aria-label")).toContain(trigger.title);
    // What is picked is the model, by that name.
    expect(trigger.getAttribute("aria-label")).toMatch(/^Model: Codex · Sample Model\. .* Change model, effort or speed$/);
    const defaultDial = trigger.querySelector("svg")!.innerHTML;

    await act(() => trigger.click());
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Model selector");
    await press("ArrowDown");
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Codex · Sample Model · Custom");
    // Tuning dock starts collapsed showing current effort & speed summary.
    expect(container.querySelector('[aria-label="Effort"]')).toBeNull();
    await act(() => container.querySelector<HTMLButtonElement>('[aria-label="Tune Sample Model · Custom options"]')!.click());
    const effortButtons = [...container.querySelectorAll<HTMLButtonElement>('[aria-label="Effort"] [role="radio"]')];
    const high = effortButtons.find(button => button.textContent === "High")!;
    effortButtons.find(button => button.textContent === "Medium")!.focus();
    await press("ArrowRight");
    expect(document.activeElement).toBe(high);
    await act(() => high.click());
    await press("Escape");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(trigger);
    expect(trigger.textContent).toBe("Sample Model");
    expect(trigger.querySelector("svg")!.innerHTML).not.toBe(defaultDial);
    expect(trigger.title).toBe("Thinking effort: High");
    expect(trigger.getAttribute("aria-label")).toContain(trigger.title);
    expect(useUiStore.getState().agent.serviceTier).toBe("priority");

    await act(() => trigger.click());
    await act(() => container.querySelector<HTMLButtonElement>('[aria-label="Codex · gpt-6-astra"]')!.click());
    await press("Escape");
    expect(trigger.textContent).toBe("gpt-6-astra");
    // The second computer doesn't say what this model runs at, so the first one's level stands.
    expect(trigger.title).toBe("Thinking effort: Low");
  } finally {
    await act(() => root.unmount());
    container.remove();
    useUiStore.setState(oldUi, true);
    useHostsStore.setState(oldHosts, true);
    if (savedPick === null) localStorage.removeItem("scarlet.agent");
    else localStorage.setItem("scarlet.agent", savedPick);
    vi.unstubAllGlobals();
  }
});

it("lists Standard once when the model names its own standard speed", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const oldHosts = useHostsStore.getState();
  const oldUi = useUiStore.getState();
  const savedPick = localStorage.getItem("scarlet.agent");
  const host = { ...buildDb().hosts[0]!, online: true };
  useHostsStore.setState({ hosts: [{ ...host, agents: [{
    id: "claude", installed: true, models: ["claude-opus-5-5"], modelLabels: { "claude-opus-5-5": "Opus 5.5" },
    modelOptions: { "claude-opus-5-5": { efforts: [{ id: "high" }], speeds: [{ id: "standard", label: "Standard" }, { id: "fast", label: "Fast" }] } },
  }] }] });
  useUiStore.setState({ agent: { agent: "claude", model: "claude-opus-5-5" } });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(() => root.render(<MemoryRouter><AgentChip /></MemoryRouter>));
    await act(() => container.querySelector<HTMLButtonElement>('[aria-haspopup="dialog"]')!.click());
    await act(() => container.querySelector<HTMLButtonElement>('[aria-label="Tune Opus 5.5 options"]')!.click());
    const speeds = () => [...container.querySelectorAll<HTMLButtonElement>('[aria-label="Speed"] [role="radio"]')];
    expect(speeds().map(b => b.textContent)).toEqual(["Standard", "Fast"]);
    expect(speeds()[0]!.getAttribute("aria-checked")).toBe("true");
    await act(() => speeds()[1]!.click());
    expect(useUiStore.getState().agent.serviceTier).toBe("fast");
    await act(() => speeds()[0]!.click());
    expect(useUiStore.getState().agent.serviceTier).toBe("standard");
  } finally {
    await act(() => root.unmount());
    container.remove();
    useUiStore.setState(oldUi, true);
    useHostsStore.setState(oldHosts, true);
    if (savedPick === null) localStorage.removeItem("scarlet.agent");
    else localStorage.setItem("scarlet.agent", savedPick);
    vi.unstubAllGlobals();
  }
});

it("saves picker changes to the desktop in order even when WebView storage rejects the write", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  const oldHosts = useHostsStore.getState();
  const oldUi = useUiStore.getState();
  const oldWrite = localStorage.getItem("scarlet.agent");
  const write = vi.spyOn(localStorage, "setItem").mockImplementation(() => { throw new Error("Storage is full"); });
  vi.spyOn(desktop, "hostStatus").mockResolvedValue({
    agents: [], hostId: null, running: [], connected: false, configured: false, name: null, error: null, mcpCommand: null,
  });
  vi.spyOn(desktop, "onHostStatus").mockResolvedValue(() => {});
  let finishWrite!: () => void;
  const firstWrite = new Promise<void>(resolve => { finishWrite = resolve; });
  const save = vi.spyOn(desktop, "saveEditorModel").mockReturnValueOnce(firstWrite).mockResolvedValue(undefined);
  const host = { ...buildDb().hosts[0]!, online: true };
  useHostsStore.setState({ hosts: [{ ...host, agents: [{
    id: "codex", installed: true, model: "gpt-6.1-sol", models: ["gpt-6.1-sol", "gpt-6.1-terra", "gpt-6-astra"],
  }] }] });
  useUiStore.setState({ agent: { agent: "claude" }, agentSelected: false });
  useUiStore.getState().setDefaultAgent("codex");
  expect(useUiStore.getState().agent).toEqual({ agent: "codex" });
  expect(save).not.toHaveBeenCalled();
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const click = (selector: string) => act(() => container.querySelector<HTMLButtonElement>(selector)!.click());
  try {
    await act(() => root.render(<MemoryRouter><AgentChip /></MemoryRouter>));
    await click('[aria-haspopup="dialog"]');
    await click('[aria-label="Codex · gpt-6.1-terra"]');
    await click('[aria-label="Codex · gpt-6-astra"]');
    expect(container.querySelector('[aria-haspopup="dialog"]')?.textContent).toBe("gpt-6-astra");
    expect(save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ agent: "codex", model: "gpt-6.1-terra" }));
    finishWrite();
    await vi.waitFor(() => expect(save).toHaveBeenNthCalledWith(2, expect.objectContaining({ agent: "codex", model: "gpt-6-astra" })));

    const catalog = useHostsStore.getState().hosts;
    await act(() => useHostsStore.setState({ hosts: [{ ...host, agents: [{
      id: "codex", installed: true, model: "gpt-6.1-sol", models: ["gpt-6.1-sol"],
    }] }] }));
    expect(container.querySelector('[aria-haspopup="dialog"]')?.textContent).toBe("gpt-6.1-sol");
    await act(() => useHostsStore.setState({ hosts: catalog }));
    expect(container.querySelector('[aria-haspopup="dialog"]')?.textContent).toBe("gpt-6-astra");
    expect(save).toHaveBeenCalledTimes(2);
  } finally {
    finishWrite();
    await act(() => root.unmount());
    container.remove();
    useUiStore.setState(oldUi, true);
    useHostsStore.setState(oldHosts, true);
    write.mockRestore();
    if (oldWrite === null) localStorage.removeItem("scarlet.agent");
    else localStorage.setItem("scarlet.agent", oldWrite);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("keeps the Esc that closes the picker from the dialog around it", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const oldHosts = useHostsStore.getState();
  useHostsStore.setState({ hosts: buildDb().hosts });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const esc = async () => {
    const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    await act(() => { document.activeElement!.dispatchEvent(event); });
    return event;
  };
  try {
    // As in a note, where the picker sits inside a native dialog.
    await act(() => root.render(<MemoryRouter><dialog open><AgentChip /></dialog></MemoryRouter>));
    const trigger = container.querySelector<HTMLButtonElement>('[aria-haspopup="dialog"]')!;
    await act(() => trigger.click());
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    // A native dialog cancels on an Esc that nothing claimed, and what was typed in it is lost. The picker claims this one.
    const closing = await esc();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(trigger);
    expect(closing.defaultPrevented).toBe(true);
    // With the picker closed, Esc is the dialog's again.
    expect((await esc()).defaultPrevented).toBe(false);
  } finally {
    await act(() => root.unmount());
    container.remove();
    useHostsStore.setState(oldHosts, true);
    vi.unstubAllGlobals();
  }
});

it("closes only the picker on Esc when it opened from a menu's Model row, and gives the row the focus", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const oldHosts = useHostsStore.getState();
  useHostsStore.setState({ hosts: buildDb().hosts });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const esc = () => act(() => {
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  });
  try {
    // As in the simple view's ⋯ menu, where the Model row opens the selector beside the menu.
    await act(() => root.render(<MemoryRouter><Dropdown label="More" button="⋯">{() => <AgentChip variant="menu" />}</Dropdown></MemoryRouter>));
    await act(() => container.querySelector<HTMLButtonElement>('button[aria-label="More"]')!.click());
    const row = container.querySelector<HTMLButtonElement>('[role="menu"] [aria-haspopup="dialog"]')!;
    await act(() => row.click());
    expect(container.querySelector('[aria-label="Model selector"]')).toBeTruthy();
    await esc();
    expect(container.querySelector('[aria-label="Model selector"]')).toBeNull();
    expect(container.querySelector('[role="menu"]')).toBeTruthy();
    expect(document.activeElement).toBe(row);
    // With the picker closed, the next Esc is the menu's.
    await esc();
    expect(container.querySelector('[role="menu"]')).toBeNull();
    expect(document.activeElement).toBe(container.querySelector('button[aria-label="More"]'));
  } finally {
    await act(() => root.unmount());
    container.remove();
    useHostsStore.setState(oldHosts, true);
    vi.unstubAllGlobals();
  }
});

it("opens a menu row's model selector beside the menu when there is room, and under the row when narrow", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const oldHosts = useHostsStore.getState();
  useHostsStore.setState({ hosts: buildDb().hosts, status: "ready" });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const selectorSize = (size: number) => function (this: HTMLElement) { return this.getAttribute("aria-label") === "Model selector" ? size : 0; };
  try {
    vi.stubGlobal("innerWidth", 1280);
    vi.stubGlobal("innerHeight", 780);
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(selectorSize(352));
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(selectorSize(250));
    await act(() => root.render(<MemoryRouter><Dropdown label="More" button="⋯">{() => <AgentChip variant="menu" direction="down" />}</Dropdown></MemoryRouter>));
    await act(() => container.querySelector<HTMLButtonElement>('button[aria-label="More"]')!.click());
    const row = container.querySelector<HTMLButtonElement>('[role="menu"] [aria-haspopup="dialog"]')!;
    vi.spyOn(container.querySelector('[role="menu"]')!, "getBoundingClientRect").mockReturnValue(new DOMRect(130, 50, 240, 312));
    vi.spyOn(row, "getBoundingClientRect").mockReturnValue(new DOMRect(134, 246, 232, 32));
    await act(() => row.click());
    const selector = () => container.querySelector<HTMLElement>('[role="dialog"][aria-label="Model selector"]')!;
    expect([selector().style.left, selector().style.top]).toEqual(["376px", "246px"]);
    // Narrow window: falls back under the row.
    vi.stubGlobal("innerWidth", 560);
    await act(() => { window.dispatchEvent(new Event("resize")); });
    expect([selector().style.left, selector().style.top]).toEqual(["14px", "284px"]);
  } finally {
    await act(() => root.unmount());
    container.remove();
    useHostsStore.setState(oldHosts, true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("says the model list couldn't be read, with Refresh to try again, when a signed-in agent offers no models", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const oldHosts = useHostsStore.getState();
  // Codex is signed in and online, but its list of models couldn't be read, so it offers none.
  const host = { ...buildDb().hosts[0]!, online: true, agents: [{ id: "codex" as const, installed: true, loggedIn: true, models: [] }] };
  useHostsStore.setState({ hosts: [host], status: "ready", error: null });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(() => root.render(<MemoryRouter><AgentChip /><ProviderSettings /></MemoryRouter>));
    const chip = container.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]')!;
    expect([chip.textContent?.trim(), chip.title]).toEqual(["Refresh models", "Couldn’t read the model list. Refresh models to try again."]);
    expect(container.textContent).toContain("Couldn’t read the model list. Refresh models to try again, and update Claude Code, Codex or Gemini if it still fails.");
    expect(container.textContent).not.toContain("current-generation");
  } finally {
    await act(() => root.unmount());
    container.remove();
    useHostsStore.setState(oldHosts, true);
    vi.unstubAllGlobals();
  }
});

it("installs Codex and signs in without leaving the project or clearing the draft", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  const stores = [useUiStore.getState(), useProjectStore.getState(), useHostsStore.getState(), usePlayerStore.getState()] as const;
  const db = buildDb();
  const project = db.projects.find(p => p.id === PRJ)!;
  useProjectStore.setState({ status: "ready", load: vi.fn(), current: {
    id: PRJ, project, timeline: null, media: project.media, changes: [],
    notes: [], renders: [], tasks: [], taskEvents: {}, versions: [],
  } });
  useHostsStore.setState({ hosts: [], status: "loading" });
  usePlayerStore.setState({ time: 12 });
  useUiStore.setState({ agentSetupOpen: false, agentDraft: "Tighten the pause", agentContext: { time: 12, clipIds: [] } });
  let host: HostStatus = { hostId: "local", agents: [{ id: "codex", installed: false }], connected: true, configured: true,
    running: [], name: "Here", error: null, mcpCommand: null };
  const listeners = new Set<(status: HostStatus) => void>();
  vi.spyOn(desktop, "onHostStatus").mockImplementation(async cb => { listeners.add(cb); return () => { listeners.delete(cb); }; });
  vi.spyOn(desktop, "hostStatus").mockImplementation(async () => host);
  vi.spyOn(desktop, "engineStatus").mockResolvedValue({ state: "ready" } as Awaited<ReturnType<typeof desktop.engineStatus>>);
  vi.spyOn(desktop, "onEngineStatus").mockResolvedValue(() => {});
  vi.spyOn(desktop, "onAgentLogin").mockResolvedValue(() => {});
  vi.spyOn(desktop, "agentLoginStatus").mockResolvedValue(null);
  const install = vi.spyOn(desktop, "agentInstall").mockImplementation(async () => {
    host = { ...host, agents: [{ id: "codex", installed: true, loggedIn: false }] };
    listeners.forEach(cb => cb(host));
    return "installed";
  });
  const login = vi.spyOn(desktop, "agentLoginStart").mockResolvedValue({ agent: "codex", state: "waiting", acceptsCode: false });
  const el = document.createElement("div");
  document.body.append(el);
  const root = createRoot(el);
  const click = (label: string) => act(async () => {
    const button = [...el.querySelectorAll("button")].find(b => b.textContent?.trim() === label);
    expect(button, label).toBeTruthy();
    button!.click();
  });
  try {
    await act(async () => root.render(<MemoryRouter initialEntries={[`/p/${PRJ}`]}><Routes>
      <Route path="/p/:id" element={<ProjectLayout />}><Route index element={<AgentChip />} /></Route>
    </Routes></MemoryRouter>));
    expect(el.textContent).not.toContain("Set up a model");
    await act(() => {
      listeners.forEach(cb => cb({ ...host, agents: [] }));
      useHostsStore.setState({ status: "ready" });
    });
    expect(el.textContent).not.toContain("Set up a model");
    await act(() => {
      listeners.forEach(cb => cb(host));
      useHostsStore.setState({ hosts: db.hosts.map(h => ({ ...h, online: false })) });
    });
    expect(el.textContent).not.toContain("Set up a model");
    await act(() => useHostsStore.setState({ hosts: [] }));
    await click("Set up a model");
    // The dialog is the sign-in card, in the card's words.
    expect(el.querySelector("dialog[open] h2")?.textContent).toBe("Sign in");
    expect(el.querySelector("dialog[open] p")?.textContent).toBe("Choose Claude Code, Codex or Gemini. Install it if needed, then sign in with your subscription.");
    await click("Install Codex");
    expect(install).toHaveBeenCalledWith("codex");
    await click("Sign in with ChatGPT");
    expect(login).toHaveBeenCalledWith("codex");
    await act(async () => {
      host = { ...host, agents: [{ id: "codex", installed: true, loggedIn: true, auth: "subscription" }] };
      listeners.forEach(cb => cb(host));
    });
    expect(el.querySelector("dialog[open]")).toBeNull();
    expect(el.textContent).not.toContain("Set up a model");
    expect(useUiStore.getState()).toMatchObject({ agentDraft: "Tighten the pause", agentContext: { time: 12 }, agentSetupOpen: false });
    expect(usePlayerStore.getState().time).toBe(12);
  } finally {
    await act(async () => root.unmount());
    el.remove();
    useUiStore.setState(stores[0], true);
    useProjectStore.setState(stores[1], true);
    useHostsStore.setState(stores[2], true);
    usePlayerStore.setState(stores[3], true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("shares provider-scoped visibility and favorites between Settings and the picker across reloads", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const oldHosts = useHostsStore.getState();
  const oldUi = useUiStore.getState();
  const oldPrefs = useModelPreferences.getState();
  const host = buildDb().hosts[0]!;
  useHostsStore.setState({ hosts: [{ ...host, online: true, agents: [
    { id: "codex", installed: true, models: ["gpt-6.1-sol", "gpt-6-astra"], model: "gpt-6.1-sol", modelLabels: { "gpt-6.1-sol": "Shared", "gpt-6-astra": "New model" },
      modelOptions: { "gpt-6.1-sol": { efforts: [{ id: "auto" }, { id: "ultra" }], speeds: [{ id: "priority", label: "Expedited" }] }, "gpt-6-astra": { efforts: [], speeds: [] } } },
    { id: "claude", installed: true, models: ["claude-opus-5-5"], model: "claude-opus-5-5", modelLabels: { "claude-opus-5-5": "Shared" } },
  ] }, { ...host, id: "second", online: true, agents: [{ id: "codex", installed: true, models: ["gpt-6.1-sol"],
    modelOptions: { "gpt-6.1-sol": { efforts: [{ id: "low" }], speeds: [{ id: "economy", label: "Economy" }] } } }] }] });
  useUiStore.setState({ agent: { agent: "codex", model: "gpt-6.1-sol" } });
  const container = document.createElement("div");
  const root = createRoot(container);
  const button = (name: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)!;
  const click = (el: HTMLElement) => act(() => el.click());
  const picker = () => container.querySelector<HTMLButtonElement>('[aria-haspopup="dialog"]')!;
  /** Open or close one account's models in Settings → Providers. */
  const models = (provider: string) => container.querySelector<HTMLButtonElement>(`[data-provider="${provider}"] [aria-expanded]`)!;
  let mount = 0;
  const render = (url: string) => act(() => root.render(
    <MemoryRouter key={++mount} initialEntries={[url]}><Routes>
      <Route path="/" element={<AgentChip />} /><Route path="/settings" element={<SettingsPage />} />
    </Routes></MemoryRouter>,
  ));
  try {
    await render("/");
    await click(picker());
    await click(button("Favorite Codex · New model"));
    expect(button("Favorites")).toBeNull();
    expect(button("Favorite Codex · New model").getAttribute("aria-pressed")).toBe("true");
    expect(button("Codex · Shared").getAttribute("aria-checked")).toBe("true");
    await click(button("Search models"));
    const search = container.querySelector<HTMLInputElement>('input[aria-label="Search models"]')!;
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "shared");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(button("Codex · New model")).toBeNull();
    expect(button("Codex · Shared")).toBeTruthy();
    expect(button("Claude Code · Shared")).toBeTruthy();
    await click(button("Close search"));
    await click(button("Codex"));
    expect(button("Claude Code · Shared")).toBeNull();
    await click(button("Tune Shared options"));
    const option = (group: string, label: string) => [...container.querySelectorAll<HTMLButtonElement>(`[aria-label="${group}"] button`)].find(b => b.textContent === label)!;
    expect(option("Effort", "Auto")).toBeUndefined();
    await click(option("Effort", "Ultra"));
    await click(option("Speed", "Expedited"));
    expect(useUiStore.getState().agent).toMatchObject({ effort: "ultra", serviceTier: "priority" });
    await click(option("Speed", "Economy"));
    expect(useUiStore.getState().agent.effort).toBeUndefined();
    await click(option("Effort", "Ultra"));
    expect(useUiStore.getState().agent.serviceTier).toBeUndefined();
    await click(button("Codex · New model"));
    expect(container.querySelector('[aria-label="Speed"]')).toBeNull();
    expect(container.querySelector('[aria-label="Effort"]')).toBeNull();
    expect(useUiStore.getState().agent.serviceTier).toBeUndefined();
    expect(useUiStore.getState().agent.effort).toBeUndefined();
    await click(button("Codex · Shared"));
    expect(picker().textContent).toContain("Shared");
    expect(container.querySelector('[aria-label="Models"] [role="radio"]')?.textContent).toContain("New model");
    await click(container.querySelector<HTMLAnchorElement>('a[aria-label="Model settings"]')!);
    await click(container.querySelector<HTMLAnchorElement>('nav a[href="/settings#accounts"]')!);
    await click(models("codex"));
    await click(button("Show Codex · Shared in selector"));
    await click(models("claude"));
    expect(button("Show Claude Code · Shared in selector").getAttribute("aria-checked")).toBe("true");
    await click(models("codex"));
    expect(button("Favorite Codex · New model").getAttribute("aria-pressed")).toBe("true");

    const snapshot = localStorage.getItem("scarlet.modelPicker.v1")!;
    await act(() => useModelPreferences.setState({ hidden: [], favorites: [] }));
    localStorage.setItem("scarlet.modelPicker.v1", snapshot);
    await act(async () => { await useModelPreferences.persist.rehydrate(); });
    await render("/");
    await click(picker());
    expect(button("Codex · Shared")).toBeNull();
    expect(button("Claude Code · Shared")).toBeNull();
    expect(button("Codex · New model").getAttribute("aria-checked")).toBe("true");
    await click(button("Claude Code"));
    await click(button("Claude Code · Shared"));
    expect(useUiStore.getState().agent).toMatchObject({ agent: "claude", model: "claude-opus-5-5" });

    await render("/settings#accounts");
    for (const provider of ["claude", "codex"]) {
      if (models(provider).getAttribute("aria-expanded") === "false") await click(models(provider));
      for (const on of container.querySelectorAll<HTMLButtonElement>('[role="group"] [role="switch"][aria-checked="true"]')) await click(on);
    }
    await render("/");
    expect(container.querySelector('a[href="/settings#accounts"]')?.textContent).toContain("Choose visible models");
    await click(container.querySelector("a")!);
    await click(button("Favorite Codex · New model"));
    expect(button("Show Codex · New model in selector").getAttribute("aria-checked")).toBe("true");
    await render("/");
    expect(picker().textContent).toContain("New model");
  } finally {
    await act(() => root.unmount());
    useHostsStore.setState(oldHosts, true);
    useUiStore.setState(oldUi, true);
    useModelPreferences.setState(oldPrefs, true);
    vi.unstubAllGlobals();
  }
});

it("keeps a sign-in row to its name and one control, with why a sign-in failed on a row under both", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  const oldHosts = useHostsStore.getState();
  const oldUi = useUiStore.getState();
  // Codex is signed in. Claude Code is installed on this computer and isn't, so the selector offers its sign-in.
  useHostsStore.setState({ hosts: [{ ...buildDb().hosts[0]!, online: true, agents: [{ id: "codex", installed: true, models: ["gpt-6-astra"] }] }] });
  useUiStore.setState({ agent: { agent: "codex", model: "gpt-6-astra" } });
  vi.spyOn(desktop, "onHostStatus").mockResolvedValue(() => {});
  vi.spyOn(desktop, "hostStatus").mockResolvedValue({ hostId: "local", agents: [{ id: "claude", installed: true, loggedIn: false }], connected: true, configured: true,
    running: [], name: "Here", error: null, mcpCommand: null });
  let report: (status: AgentLoginStatus) => void = () => {};
  vi.spyOn(desktop, "onAgentLogin").mockImplementation(async cb => { report = cb; return () => {}; });
  vi.spyOn(desktop, "agentLoginStatus").mockResolvedValue(null);
  vi.spyOn(desktop, "agentLoginStart").mockResolvedValue({ agent: "claude", state: "waiting", acceptsCode: true });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<MemoryRouter><AgentChip /></MemoryRouter>));
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-haspopup="dialog"]')!.click());
    const signIn = () => [...container.querySelectorAll("button")].find(b => b.textContent === "Sign in with Claude")!;
    const row = signIn().parentElement!;
    const parts = () => [...row.children].map(part => part.textContent);
    expect(parts()).toEqual(["Claude Code", "Sign in with Claude"]);
    // A test lays nothing out, so the classes stand for it: the name and its control share a line, centred on each other.
    expect(row.className).toContain("grid grid-cols-[1fr_auto] items-center");
    await act(async () => signIn().click());
    expect(parts()).toEqual(["Claude Code", "Finish signing in in your browser…Cancel"]);
    // A sign-in that started and failed reports what the CLI printed last, sign-in address and all. It is the row's
    // third part, across the row's whole width and free to break anywhere, so the name keeps its line and the button
    // stays in the menu.
    const printed = `If the browser didn't open, visit: https://example.test/authorize?state=${"x".repeat(300)}\nLogin failed`;
    await act(async () => report({ agent: "claude", state: "failed", acceptsCode: true, message: printed }));
    expect(parts()).toEqual(["Claude Code", "Sign in with Claude", printed]);
    expect(row.lastElementChild!.className).toBe("col-span-full min-w-0 wrap-anywhere");
  } finally {
    await act(async () => root.unmount());
    container.remove();
    useHostsStore.setState(oldHosts, true);
    useUiStore.setState(oldUi, true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("reflects each selected model's actual available efforts and speeds in the tuning dock", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const oldHosts = useHostsStore.getState();
  const oldUi = useUiStore.getState();
  const savedPick = localStorage.getItem("scarlet.agent");
  const host = { ...buildDb().hosts[0]!, online: true };
  useHostsStore.setState({
    hosts: [{
      ...host,
      agents: [
        {
          id: "codex", installed: true,
          models: ["gpt-5.4", "codex-fast-only"],
          modelLabels: { "gpt-5.4": "GPT-5.4", "codex-fast-only": "Fast Only" },
          modelOptions: {
            "gpt-5.4": {
              efforts: [{ id: "high" }, { id: "low" }, { id: "xhigh", label: "Extra high" }, { id: "medium" }],
              defaultEffort: "medium",
              speeds: [{ id: "priority", label: "Fast" }],
            },
            "codex-fast-only": {
              efforts: [],
              speeds: [{ id: "priority", label: "Fast" }],
            },
          },
        },
        {
          id: "claude", installed: true,
          models: ["claude-opus", "claude-haiku"],
          modelLabels: { "claude-opus": "Opus", "claude-haiku": "Haiku" },
          modelOptions: {
            "claude-opus": {
              efforts: [{ id: "max" }, { id: "low" }, { id: "high" }],
              speeds: [{ id: "standard", label: "Standard" }, { id: "fast", label: "Fast" }],
            },
            "claude-haiku": { efforts: [], speeds: [] },
          },
        },
        {
          id: "gemini", installed: true,
          models: ["gemini-pro"],
          modelLabels: { "gemini-pro": "Gemini 2.5 Pro" },
          modelOptions: {
            "gemini-pro": {
              efforts: [{ id: "high" }, { id: "low" }],
              defaultEffort: "low",
              speeds: [],
            },
          },
        },
      ],
    }],
  });
  useUiStore.setState({ agent: { agent: "codex", model: "gpt-5.4" } });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const click = (el: HTMLElement) => act(() => el.click());
  const byLabel = (name: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)!;
  const labelsIn = (group: string) => [...container.querySelectorAll<HTMLButtonElement>(`[aria-label="${group}"] [role="radio"]`)].map(b => b.textContent);
  const press = (key: string) => act(() => {
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  });
  try {
    await act(() => root.render(<MemoryRouter><AgentChip /></MemoryRouter>));
    const trigger = container.querySelector<HTMLButtonElement>('[aria-haspopup="dialog"]')!;
    await click(trigger);

    // Collapsed dock summarizes the selected model's actual default effort and speed (without redundant "Tune" text).
    const tuneBtn = byLabel("Tune GPT-5.4 options");
    expect(tuneBtn.textContent).toContain("Medium");
    expect(tuneBtn.textContent).not.toContain("Standard");
    expect(tuneBtn.textContent).not.toContain("Tune");
    expect(container.querySelector('[aria-label="Effort"]')).toBeNull();

    // Expanding shows efforts ordered low -> high and the exact speeds offered by GPT-5.4.
    await click(tuneBtn);
    expect(labelsIn("Effort")).toEqual(["Low", "Medium", "High", "Extra high"]);
    expect(labelsIn("Speed")).toEqual(["Standard", "Fast"]);
    await click([...container.querySelectorAll<HTMLButtonElement>('[aria-label="Effort"] [role="radio"]')].find(b => b.textContent === "Extra high")!);
    await click([...container.querySelectorAll<HTMLButtonElement>('[aria-label="Speed"] [role="radio"]')].find(b => b.textContent === "Fast")!);
    expect(useUiStore.getState().agent).toMatchObject({ agent: "codex", model: "gpt-5.4", effort: "xhigh", serviceTier: "priority" });

    // Collapsing updates the summary bar with the chosen values.
    const doneBtn = [...container.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent?.includes("Done"))!;
    await click(doneBtn);
    expect(byLabel("Tune GPT-5.4 options").textContent).toContain("Extra high");
    expect(byLabel("Tune GPT-5.4 options").textContent).toContain("Fast");

    // Switching to another provider tab while GPT-5.4 stays selected displays its name above the dock.
    await click(byLabel("Claude Code"));
    expect(container.querySelector('[aria-label="Model selector"]')?.textContent).toContain("GPT-5.4");

    // Switching to Claude Opus clears unsupported options and shows only Opus's 3 efforts + 2 speeds.
    await click(byLabel("Claude Code · Opus"));
    expect(useUiStore.getState().agent).toMatchObject({ agent: "claude", model: "claude-opus", effort: undefined, serviceTier: undefined });
    await click(byLabel("Tune Opus options"));
    expect(labelsIn("Effort")).toEqual(["Low", "High", "Max"]);
    expect(labelsIn("Speed")).toEqual(["Standard", "Fast"]);

    // Switching to Claude Haiku (no efforts, no speeds) removes the tuning dock entirely.
    await click(byLabel("Claude Code · Haiku"));
    expect(container.querySelector('[aria-label="Effort"]')).toBeNull();
    expect(container.querySelector('[aria-label="Speed"]')).toBeNull();
    expect(container.querySelector('[aria-label^="Tune "]')).toBeNull();

    // Switching to Gemini (efforts only, no speeds) renders Effort slider without Speed controls.
    await click(byLabel("Gemini"));
    await click(byLabel("Gemini · Gemini 2.5 Pro"));
    expect(labelsIn("Effort")).toEqual(["Low", "High"]);
    expect(container.querySelector('[aria-label="Speed"]')).toBeNull();

    // Switching to Codex Fast Only (speeds only, no efforts) renders Speed control without Effort slider.
    await click(byLabel("Codex"));
    await click(byLabel("Codex · Fast Only"));
    expect(container.querySelector('[aria-label="Effort"]')).toBeNull();
    expect(labelsIn("Speed")).toEqual(["Standard", "Fast"]);

    // Switching to All tab shows models from every provider.
    const allTab = [...container.querySelectorAll<HTMLButtonElement>('[aria-label="Providers"] button')].find(b => b.textContent === "All")!;
    await click(allTab);
    expect(byLabel("Codex · GPT-5.4")).toBeTruthy();
    expect(byLabel("Claude Code · Opus")).toBeTruthy();
    expect(byLabel("Gemini · Gemini 2.5 Pro")).toBeTruthy();

    // Typing a printable character jumps straight into inline search.
    await press("k");
    const searchInput = container.querySelector<HTMLInputElement>('input[aria-label="Search models"]')!;
    expect(searchInput).toBeTruthy();
    expect(searchInput.value).toBe("k");
    expect(byLabel("Claude Code · Haiku")).toBeTruthy();
    expect(byLabel("Claude Code · Opus")).toBeNull();

    // Escape closes inline search without closing the picker; next Escape closes the picker.
    await press("Escape");
    expect(container.querySelector('input[aria-label="Search models"]')).toBeNull();
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    await press("Escape");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(trigger);
  } finally {
    await act(() => root.unmount());
    container.remove();
    useUiStore.setState(oldUi, true);
    useHostsStore.setState(oldHosts, true);
    if (savedPick === null) localStorage.removeItem("scarlet.agent");
    else localStorage.setItem("scarlet.agent", savedPick);
    vi.unstubAllGlobals();
  }
});

it("saves the effort the slider is let go on, also after a drag away and back to where it began", async () => {
  const host = modelHost(["gpt-6.1-sol"]);
  const levels = ["low", "medium", "high"];
  host.agents[0]!.modelOptions = { "gpt-6.1-sol": { efforts: levels.map(id => ({ id })), speeds: [] } };
  const { container, root } = setupModelRefresh(host);
  document.body.append(container);
  onTestFinished(() => container.remove());
  await act(async () => root.render(<MemoryRouter><AgentChip /></MemoryRouter>));
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-haspopup="dialog"]')!.click());
  await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label^="Tune"]')!.click());
  const track = container.querySelector<HTMLElement>('[role="radiogroup"][aria-label="Effort"] > div')!;
  vi.spyOn(track, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 226, 22));
  const at = (type: string, target: EventTarget, level: string) => act(async () => {
    target.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, button: 0, pointerId: 1, clientX: 13 + levels.indexOf(level) * 100 }));
  });
  await at("pointerdown", track, "high");
  await at("pointermove", window, "low");
  expect(useUiStore.getState().agent?.effort).toBe("low");
  await at("pointermove", window, "high");
  await at("pointerup", window, "high");
  expect(useUiStore.getState().agent?.effort).toBe("high");
});

it("keeps keyboard focus on the dock's button while the tuning drawer opens and folds", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const oldHosts = useHostsStore.getState();
  const oldUi = useUiStore.getState();
  const savedPick = localStorage.getItem("scarlet.agent");
  const host = { ...buildDb().hosts[0]!, online: true };
  useHostsStore.setState({
    hosts: [{
      ...host,
      agents: [{
        id: "codex", installed: true,
        models: ["gpt-5.4"],
        modelLabels: { "gpt-5.4": "GPT-5.4" },
        modelOptions: {
          "gpt-5.4": {
            efforts: [{ id: "low" }, { id: "medium" }, { id: "high" }],
            defaultEffort: "medium",
            speeds: [{ id: "priority", label: "Fast" }],
          },
        },
      }],
    }],
  });
  useUiStore.setState({ agent: { agent: "codex", model: "gpt-5.4" } });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(() => root.render(<MemoryRouter><AgentChip /></MemoryRouter>));
    await act(() => container.querySelector<HTMLButtonElement>('[aria-haspopup="dialog"]')!.click());

    const tuneBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Tune GPT-5.4 options"]')!;
    act(() => tuneBtn.focus());
    await act(() => tuneBtn.click());
    const focused = document.activeElement as HTMLElement;
    expect(focused.tagName).toBe("BUTTON");
    expect(focused.textContent).toContain("Done");
    expect(focused.getAttribute("aria-expanded")).toBe("true");

    await act(() => focused.click());
    expect(document.activeElement).toBe(container.querySelector('button[aria-label="Tune GPT-5.4 options"]'));
    expect((document.activeElement as HTMLElement).getAttribute("aria-expanded")).toBe("false");
  } finally {
    await act(() => root.unmount());
    container.remove();
    useUiStore.setState(oldUi, true);
    useHostsStore.setState(oldHosts, true);
    if (savedPick === null) localStorage.removeItem("scarlet.agent");
    else localStorage.setItem("scarlet.agent", savedPick);
    vi.unstubAllGlobals();
  }
});

it("remembers and restores the last effort and speed settings independently for each model", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const oldHosts = useHostsStore.getState();
  const oldUi = useUiStore.getState();
  const oldPrefs = useModelPreferences.getState();
  const savedPick = localStorage.getItem("scarlet.agent");
  const host = { ...buildDb().hosts[0]!, online: true };
  const makeHost = (gpt54Efforts = [{ id: "low" }, { id: "medium" }, { id: "high" }, { id: "xhigh", label: "Extra high" }]): AgentHost => ({
    ...host,
    agents: [
      {
        id: "codex" as const,
        installed: true,
        models: ["gpt-5.4"],
        modelLabels: { "gpt-5.4": "GPT-5.4" },
        modelOptions: {
          "gpt-5.4": {
            efforts: gpt54Efforts,
            defaultEffort: "medium",
            speeds: [{ id: "priority", label: "Fast" }],
          },
        },
      },
      {
        id: "claude" as const,
        installed: true,
        models: ["claude-opus", "claude-sonnet"],
        modelLabels: { "claude-opus": "Opus", "claude-sonnet": "Sonnet" },
        modelOptions: {
          "claude-opus": {
            efforts: [{ id: "low" }, { id: "high" }, { id: "max" }],
            speeds: [{ id: "standard", label: "Standard" }, { id: "fast", label: "Fast" }],
          },
          "claude-sonnet": {
            efforts: [{ id: "low" }, { id: "high" }],
            speeds: [],
          },
        },
      },
    ],
  });
  useHostsStore.setState({ hosts: [makeHost()], status: "ready" });
  useModelPreferences.setState({ hidden: [], favorites: [], tuningByModel: {} });
  useUiStore.setState({ agent: { agent: "codex", model: "gpt-5.4" } });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const click = (el: HTMLElement) => act(() => el.click());
  const byLabel = (name: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)!;
  const radioIn = (group: string, label: string) =>
    [...container.querySelectorAll<HTMLButtonElement>(`[aria-label="${group}"] [role="radio"]`)].find((b) => b.textContent === label)!;
  try {
    await act(() => root.render(<MemoryRouter><AgentChip /></MemoryRouter>));
    await click(container.querySelector<HTMLButtonElement>('[aria-haspopup="dialog"]')!);

    // Tune GPT-5.4 to Extra high + Fast.
    await click(byLabel("Tune GPT-5.4 options"));
    await click(radioIn("Effort", "Extra high"));
    await click(radioIn("Speed", "Fast"));
    expect(useUiStore.getState().agent).toMatchObject({ agent: "codex", model: "gpt-5.4", effort: "xhigh", serviceTier: "priority" });

    // Switch to Claude Opus (never tuned yet) -> uses Opus's defaults, not GPT-5.4's settings.
    await click(byLabel("Claude Code"));
    await click(byLabel("Claude Code · Opus"));
    expect(useUiStore.getState().agent).toMatchObject({ agent: "claude", model: "claude-opus", effort: undefined, serviceTier: undefined });

    // Tune Opus to Max + Fast.
    await click(radioIn("Effort", "Max"));
    await click(radioIn("Speed", "Fast"));
    expect(useUiStore.getState().agent).toMatchObject({ agent: "claude", model: "claude-opus", effort: "max", serviceTier: "fast" });

    // Switch to Sonnet and set Low.
    await click(byLabel("Claude Code · Sonnet"));
    expect(useUiStore.getState().agent).toMatchObject({ agent: "claude", model: "claude-sonnet", effort: undefined, serviceTier: undefined });
    await click(radioIn("Effort", "Low"));
    expect(useUiStore.getState().agent).toMatchObject({ agent: "claude", model: "claude-sonnet", effort: "low", serviceTier: undefined });

    // Switch back to GPT-5.4 -> restores Extra high + Fast.
    await click(byLabel("Codex"));
    await click(byLabel("Codex · GPT-5.4"));
    expect(useUiStore.getState().agent).toMatchObject({ agent: "codex", model: "gpt-5.4", effort: "xhigh", serviceTier: "priority" });

    // Switch back to Claude Opus -> restores Max + Fast.
    await click(byLabel("Claude Code"));
    await click(byLabel("Claude Code · Opus"));
    expect(useUiStore.getState().agent).toMatchObject({ agent: "claude", model: "claude-opus", effort: "max", serviceTier: "fast" });

    // Reset Opus speed back to Standard and switch away & back -> restores Standard (not Fast).
    await click(radioIn("Speed", "Standard"));
    expect(useUiStore.getState().agent).toMatchObject({ agent: "claude", model: "claude-opus", effort: "max", serviceTier: "standard" });
    await click(byLabel("Claude Code · Sonnet"));
    expect(useUiStore.getState().agent).toMatchObject({ agent: "claude", model: "claude-sonnet", effort: "low", serviceTier: undefined });
    await click(byLabel("Claude Code · Opus"));
    expect(useUiStore.getState().agent).toMatchObject({ agent: "claude", model: "claude-opus", effort: "max", serviceTier: "standard" });

    // If a model's catalog later drops a previously remembered effort ("xhigh"), switching to it safely clamps.
    await act(() => {
      useHostsStore.setState({ hosts: [makeHost([{ id: "low" }, { id: "medium" }, { id: "high" }])] });
    });
    await click(byLabel("Codex"));
    await click(byLabel("Codex · GPT-5.4"));
    expect(useUiStore.getState().agent).toMatchObject({ agent: "codex", model: "gpt-5.4", effort: undefined, serviceTier: "priority" });
  } finally {
    await act(() => root.unmount());
    container.remove();
    useUiStore.setState(oldUi, true);
    useHostsStore.setState(oldHosts, true);
    useModelPreferences.setState(oldPrefs, true);
    if (savedPick === null) localStorage.removeItem("scarlet.agent");
    else localStorage.setItem("scarlet.agent", savedPick);
    vi.unstubAllGlobals();
  }
});

it("shows quota remaining once in the dock, keeps drawers mutually exclusive, and omits API-key providers", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const oldHosts = useHostsStore.getState();
  const oldUi = useUiStore.getState();
  const oldPrefs = useModelPreferences.getState();
  const savedPick = localStorage.getItem("scarlet.agent");
  const now = Date.now();
  const freshIso = new Date(now - 20_000).toISOString();
  const staleIso = new Date(now - 180_000).toISOString();
  const resetsSoon = new Date(now + 102 * 60_000).toISOString();
  const resetsWeekly = new Date(now + (3 * 24 + 4) * 60 * 60_000).toISOString();

  const refreshQuotaSpy = vi.fn().mockResolvedValue(undefined);
  const host = { ...buildDb().hosts[0]!, online: true };
  useHostsStore.setState({
    status: "ready",
    refreshingQuota: false,
    refreshQuota: refreshQuotaSpy,
    hosts: [{
      ...host,
      agents: [
        {
          id: "claude",
          installed: true,
          loggedIn: true,
          auth: "subscription",
          plan: "Max",
          models: ["claude-opus"],
          modelLabels: { "claude-opus": "Opus" },
          modelOptions: { "claude-opus": { efforts: [{ id: "high" }], speeds: [] } },
          quota: {
            plan: "Max",
            fetchedAt: freshIso,
            buckets: [
              { id: "five_hour", label: "5-hour", window: "5h", remainingPercent: 14, resetsAt: resetsSoon },
              { id: "seven_day", label: "Weekly", window: "weekly", remainingPercent: 59, resetsAt: resetsWeekly },
            ],
          },
        },
        {
          id: "codex",
          installed: true,
          loggedIn: true,
          auth: "api_key",
          models: ["gpt-5.4"],
          modelLabels: { "gpt-5.4": "GPT-5.4" },
          modelOptions: { "gpt-5.4": { efforts: [{ id: "high" }], speeds: [] } },
          // Even if stale quota were attached on the wire, API-key auth must omit it everywhere.
          quota: {
            plan: "Pro",
            fetchedAt: freshIso,
            buckets: [{ id: "5h", label: "5-hour", window: "5h", remainingPercent: 50 }],
          },
        },
        {
          id: "gemini",
          installed: true,
          loggedIn: true,
          auth: "subscription",
          plan: "Google AI Ultra",
          models: ["gemini-3-pro"],
          modelLabels: { "gemini-3-pro": "Gemini 3 Pro" },
          modelOptions: { "gemini-3-pro": { efforts: [{ id: "high" }], speeds: [] } },
          quota: {
            plan: "Google AI Ultra",
            fetchedAt: staleIso,
            buckets: [
              { id: "gemini-5h", label: "5-hour", window: "5h", remainingPercent: 92, resetsAt: resetsSoon },
              { id: "gemini-weekly", label: "Weekly", window: "weekly", remainingPercent: 100, resetsAt: resetsWeekly },
            ],
          },
        },
      ],
    }],
  });
  useModelPreferences.setState({ hidden: [], favorites: [], tuningByModel: {} });
  useUiStore.setState({ agent: { agent: "claude", model: "claude-opus" } });

  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const click = (el: HTMLElement) => act(() => el.click());
  const byLabel = (name: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)!;

  try {
    await act(() => root.render(<MemoryRouter><AgentChip /></MemoryRouter>));
    const trigger = container.querySelector<HTMLButtonElement>('[aria-haspopup="dialog"]')!;
    await click(trigger);

    // Opening with stale Gemini quota triggers a non-blocking background refresh (force: false).
    expect(refreshQuotaSpy).toHaveBeenCalledWith({ force: false });

    // Keep the provider tabs quiet. The lower of the two limits appears once, beside effort.
    expect(container.querySelector("[data-quota-bar]")).toBeNull();
    expect(byLabel("Codex").title).not.toContain("%");
    expect(byLabel("Tune Opus options")).toBeTruthy();
    const quotaPill = byLabel("Subscription quota");
    expect(quotaPill.textContent).toBe("14% left");
    expect(quotaPill.getAttribute("data-low")).toBe("true");

    // Expanding Quota drawer hides Tune controls and shows Claude + Gemini cards (omitting API-key Codex, and NO "Switch").
    await click(quotaPill);
    expect(container.querySelector('[aria-label="Effort"]')).toBeNull();
    const details = container.querySelector('[aria-label="Subscription quota details"]')!;
    expect(details).toBeTruthy();
    expect(details.textContent).toContain("Max");
    expect(details.textContent).toContain("Low quota");
    expect(details.textContent).toContain("14%");
    expect(details.textContent).toContain("59%");
    expect(details.textContent).toContain("Google AI Ultra");
    expect(details.textContent).toContain("92%");
    expect(details.textContent).not.toContain("Switch");
    expect(details.querySelector('[data-quota-card="claude"]')?.getAttribute("data-low")).toBe("true");
    expect(details.querySelector('[data-quota-card="gemini"]')?.getAttribute("data-low")).toBe("false");
    expect(details.querySelector('[data-quota-card="codex"]')).toBeNull();

    // Manual refresh button triggers forced refresh.
    await click(byLabel("Refresh subscription quota"));
    expect(refreshQuotaSpy).toHaveBeenCalledWith({ force: true });

    // Collapsing Quota drawer restores the shared dock, and opening Tune hides Quota details.
    const doneBtn = [...details.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.includes("Done"))!;
    await click(doneBtn);
    expect(container.querySelector('[aria-label="Subscription quota details"]')).toBeNull();
    await click(byLabel("Tune Opus options"));
    expect(container.querySelector('[aria-label="Effort"]')).toBeTruthy();
    expect(container.querySelector('[aria-label="Subscription quota details"]')).toBeNull();
  } finally {
    await act(() => root.unmount());
    container.remove();
    useUiStore.setState(oldUi, true);
    useHostsStore.setState(oldHosts, true);
    useModelPreferences.setState(oldPrefs, true);
    if (savedPick === null) localStorage.removeItem("scarlet.agent");
    else localStorage.setItem("scarlet.agent", savedPick);
    vi.unstubAllGlobals();
  }
});

it("keeps Antigravity Claude/GPT limits from pulling down Gemini's pill, shows window breakdowns on hover, and refreshes elapsed resets", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const oldUi = useUiStore.getState();
  const oldHosts = useHostsStore.getState();
  const oldPrefs = useModelPreferences.getState();
  const savedPick = localStorage.getItem("scarlet.agent");
  const now = Date.now();
  const freshIso = new Date(now - 5_000).toISOString();
  const pastReset = new Date(now - 1_000).toISOString();
  const futureReset = new Date(now + 120 * 60_000).toISOString();

  const refreshQuotaSpy = vi.fn().mockResolvedValue(undefined);
  const host = { ...buildDb().hosts[0]!, online: true };
  useHostsStore.setState({
    status: "ready",
    refreshingQuota: false,
    refreshQuota: refreshQuotaSpy,
    hosts: [{
      ...host,
      agents: [{
        id: "gemini",
        installed: true,
        loggedIn: true,
        auth: "subscription",
        plan: "Google AI Ultra",
        models: ["gemini-4-neon", "claude-opus-5-5-high"],
        modelLabels: { "gemini-4-neon": "Gemini 4 Neon", "claude-opus-5-5-high": "Claude Opus 5.5 (High)" },
        modelOptions: {
          "gemini-4-neon": { efforts: [{ id: "high" }], speeds: [] },
          "claude-opus-5-5-high": { efforts: [{ id: "high" }], speeds: [] },
        },
        quota: {
          plan: "Google AI Ultra",
          fetchedAt: freshIso,
          buckets: [
            { id: "gemini-5h", label: "Gemini · 5h", window: "5h", remainingPercent: 99, resetsAt: futureReset },
            { id: "gemini-weekly", label: "Gemini · 7d", window: "weekly", remainingPercent: 99, resetsAt: futureReset },
            { id: "3p-5h", label: "Claude/GPT · 5h", window: "5h", remainingPercent: 15, resetsAt: pastReset },
            { id: "3p-weekly", label: "Claude/GPT · 7d", window: "weekly", remainingPercent: 51, resetsAt: futureReset },
          ],
        },
      }],
    }],
  });
  useModelPreferences.setState({ hidden: [], shown: ["gemini:claude-opus-5-5-high"], favorites: [], tuningByModel: {} });
  useUiStore.setState({ agent: { agent: "gemini", model: "gemini-4-neon" } });

  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const click = (el: HTMLElement) => act(() => el.click());
  const byLabel = (name: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)!;

  try {
    await act(() => root.render(<MemoryRouter><AgentChip /></MemoryRouter>));
    await click(container.querySelector<HTMLButtonElement>('[aria-haspopup="dialog"]')!);

    // Even with fetchedAt 5s ago, an elapsed bucket reset triggers a background refresh.
    expect(refreshQuotaSpy).toHaveBeenCalledWith({ force: false });

    // Both tooltips name the two Gemini limits. The dock shows the remaining quota for the selected model.
    const geminiPill = byLabel("Gemini");
    expect(geminiPill.title).toBe("Gemini · 5h 99% · Weekly 99% left");
    expect(geminiPill.querySelector("[data-quota-bar]")).toBeNull();
    const quotaPill = byLabel("Subscription quota");
    expect(quotaPill.textContent).toBe("99% left");
    expect(quotaPill.getAttribute("data-low")).toBe("false");
    expect(quotaPill.title).toBe("Gemini · 5h 99% · Weekly 99% left");

    // Expanding Quota details still shows all four rows, without flagging the whole Gemini card Low.
    await click(quotaPill);
    const details = container.querySelector('[aria-label="Subscription quota details"]')!;
    expect(details.querySelector('[data-quota-card="gemini"]')?.getAttribute("data-low")).toBe("false");
    expect(details.textContent).toContain("Claude/GPT · 5h");
    expect(details.textContent).toContain("15%");

    // Selecting a Claude model hosted through Antigravity switches the dock to the Claude/GPT pool.
    await act(() => { useUiStore.setState({ agent: { agent: "gemini", model: "claude-opus-5-5-high" } }); });
    const doneBtn = [...details.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.includes("Done"))!;
    await click(doneBtn);
    const updatedPill = byLabel("Subscription quota");
    expect(updatedPill.textContent).toBe("15% left");
    expect(updatedPill.getAttribute("data-low")).toBe("true");
    expect(updatedPill.title).toBe("Claude/GPT · 5h 15% · Weekly 51% left");
  } finally {
    await act(() => root.unmount());
    container.remove();
    useUiStore.setState(oldUi, true);
    useHostsStore.setState(oldHosts, true);
    useModelPreferences.setState(oldPrefs, true);
    if (savedPick === null) localStorage.removeItem("scarlet.agent");
    else localStorage.setItem("scarlet.agent", savedPick);
    vi.unstubAllGlobals();
  }
});

it("updates Claude Code and Codex independently from the model selector", async () => {
  const host = modelHost(["model"]);
  host.agents = [
    { id: "claude", installed: true, loggedIn: true, version: "1.0.0", latestVersion: "1.1.0" },
    { ...host.agents[0]!, version: "2.0.0", latestVersion: "2.1.0" },
  ];
  const { container, root } = setupModelRefresh(host);
  const finish = new Map<string, (version: string) => void>();
  const update = vi.spyOn(desktop, "agentUpdate").mockImplementation(id => new Promise(resolve => finish.set(id, resolve)));
  await act(async () => root.render(<MemoryRouter><AgentChip variant="header" /></MemoryRouter>));
  await act(() => container.querySelector<HTMLButtonElement>(".simple-model")!.click());
  const row = (id: string) => container.querySelector(`[data-agent-update="${id}"]`)!;
  const button = (id: string) => row(id).querySelector("button")!;
  const first = button("claude");
  await act(() => { first.click(); first.click(); });
  expect(row("claude").textContent).toContain("Updating…");
  expect(button("codex").disabled).toBe(false);
  await act(() => button("codex").click());
  expect(update.mock.calls).toEqual([["claude"], ["codex"]]);
  expect(row("claude").textContent).toContain("Updating…");
  expect(row("codex").textContent).toContain("Updating…");
  await act(async () => finish.get("codex")!("2.1.0"));
  expect(row("claude").textContent).toContain("Updating…");
  await act(async () => finish.get("claude")!("1.1.0"));
});

it("marks provider updates with a green dot on the model button and shows an inline update row", async () => {
  const host = modelHost(["example"]);
  host.agents = [{ ...host.agents[0]!, version: "1.0.0", latestVersion: "1.1.0" }];
  const { container, root, hostStatus } = setupModelRefresh(host);
  useUiStore.setState({ agent: { agent: "codex", model: "example" } });
  const render = (key: string) => act(async () => root.render(<MemoryRouter><AgentChip key={key} variant="header" /></MemoryRouter>));
  await render("before");
  const trigger = () => container.querySelector<HTMLButtonElement>(".simple-model")!;
  expect(trigger().classList.contains("needs-you")).toBe(false);
  expect(trigger().classList.contains("has-update")).toBe(true);
  expect(trigger().textContent).toBe("");
  expect(trigger().title).toBe("Codex · example\nUpdate available for Codex");
  expect(trigger().getAttribute("aria-label")).toContain("Codex · example");
  expect(trigger().querySelectorAll("svg")).toHaveLength(1);
  const dot = trigger().querySelector(".menu-dot")!;
  expect(dot.classList.contains("is-ok")).toBe(true);
  expect(dot.getAttribute("aria-label")).toBe("Update available for Codex");
  expect(trigger().getAttribute("aria-description")).toBe("Update available for Codex");

  await act(async () => trigger().click());
  const settings = () => container.querySelector<HTMLAnchorElement>('[aria-label="Model settings"]')!;
  expect(container.querySelector('[aria-label="Provider updates"]')).toBeNull();
  expect(settings().getAttribute("href")).toBe("/settings#models");
  expect(container.querySelector('[data-agent-update="codex"]')?.textContent).toContain("Update to 1.1.0");
  expect(container.querySelector('[data-agent-update="codex"] .bg-ok')).not.toBeNull();

  // An active warning keeps the amber dot in priority while the update row remains visible inside.
  await act(async () => useHostsStore.getState().applyModelSettings({ ...buildDb().settings, watching: "gemini:watcher", listening: "off" }));
  expect(trigger().classList.contains("needs-you")).toBe(true);
  expect(trigger().classList.contains("has-update")).toBe(false);
  expect(trigger().querySelector(".menu-dot")?.classList.contains("is-ok")).toBe(false);
  expect(trigger().title).toContain("Update available for Codex");
  expect(container.querySelector('[data-agent-update="codex"]')?.textContent).toContain("Update to 1.1.0");

  hostStatus.agents = [{ ...host.agents[0]!, version: "1.1.0", latestVersion: undefined }];
  await act(async () => useHostsStore.getState().applyModelSettings({ ...buildDb().settings, watching: "auto", listening: "auto" }));
  await render("after");
  expect(trigger().classList.contains("has-update")).toBe(false);
  expect(trigger().querySelector(".menu-dot")).toBeNull();
  await act(async () => trigger().click());
  expect(settings().title).toBe("Model settings");
  expect(container.querySelector("[data-agent-update]")).toBeNull();
});

it("shows a Vision warning only while the assigned helper is unavailable", async () => {
  const host = modelHost(["editor"]);
  host.agents.push({ id: "gemini", installed: true, loggedIn: true, models: ["watcher"],
    modelOptions: { watcher: { efforts: [], speeds: [], inputModalities: ["video"] } } });
  const { container, root } = setupModelRefresh(host);
  useUiStore.setState({ agent: { agent: "codex", model: "editor" } });
  vi.spyOn(api, "settings").mockResolvedValue({ settings: { ...buildDb().settings, watching: "gemini:watcher", listening: "off" } });
  await act(async () => root.render(<MemoryRouter><AgentChip variant="header" /></MemoryRouter>));
  const trigger = container.querySelector<HTMLButtonElement>(".simple-model")!;
  await act(async () => trigger.click());
  const notice = () => container.querySelector<HTMLAnchorElement>("[data-model-helpers]");
  expect(notice()).toBeNull();
  expect(trigger.querySelector(".menu-dot")).toBeNull();

  const signedOut = { ...host, agents: [host.agents[0]!, { ...host.agents[1]!, loggedIn: false, models: [] }] };
  await act(() => useHostsStore.setState({ hosts: [signedOut] }));
  expect(notice()?.textContent).toMatch(/Vision.*signed out/i);
  expect(trigger.title).toMatch(/^Codex · editor\n.*signed out/i);
  expect(notice()?.getAttribute("href")).toBe("/settings#models");
  expect(trigger.querySelector(".menu-dot")).toBeTruthy();

  await act(() => useHostsStore.setState({ hosts: [host] }));
  expect(notice()).toBeNull();
  expect(trigger.querySelector(".menu-dot")).toBeNull();
});

it("keeps the model the editor already picked though it is off the recommended list, until they pick another or hide it", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const oldHosts = useHostsStore.getState();
  const oldUi = useUiStore.getState();
  const oldPrefs = useModelPreferences.getState();
  const savedPick = localStorage.getItem("scarlet.agent");
  const host = { ...buildDb().hosts[0]!, online: true };
  useHostsStore.setState({ hosts: [{ ...host, agents: [
    { id: "claude", installed: true, loggedIn: true, models: ["opus", "sonnet", "haiku"] },
    { id: "openrouter", installed: true, loggedIn: true, models: ["a/b"] },
  ] }] });
  useModelPreferences.setState({ hidden: [], shown: [], favorites: [], tuningByModel: {} });
  // Picked before only the recommended models were shown.
  useUiStore.setState({ agent: { agent: "claude", model: "sonnet" } });
  let availability!: ReturnType<typeof useAgentAvailability>;
  function Probe() { availability = useAgentAvailability(); return null; }
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const row = (name: string) => container.querySelector<HTMLButtonElement>(`[aria-label="Claude Code · ${name}"]`);
  try {
    await act(() => root.render(<MemoryRouter><AgentChip /><Probe /></MemoryRouter>));
    const trigger = container.querySelector<HTMLButtonElement>('[aria-haspopup="dialog"]')!;
    // The next request goes to the model they picked, not to another one.
    expect(availability.effective).toMatchObject({ agent: "claude", model: "sonnet" });
    expect(trigger.textContent).toBe("sonnet");
    await act(() => trigger.click());
    expect(row("sonnet")?.getAttribute("aria-checked")).toBe("true");
    expect(row("opus")).not.toBeNull();
    // The other models off the list stay out.
    expect(row("haiku")).toBeNull();

    // Once they pick another, it is off the list like the rest.
    await act(() => row("opus")!.click());
    expect(availability.effective).toMatchObject({ agent: "claude", model: "opus" });
    expect(row("sonnet")).toBeNull();

    // One they hid themselves in Settings is hidden though it is picked.
    await act(() => useUiStore.setState({ agent: { agent: "claude", model: "sonnet" } }));
    expect(availability.effective).toMatchObject({ agent: "claude", model: "sonnet" });
    await act(() => useModelPreferences.getState().setVisible(["claude:sonnet"], false));
    expect(availability.effective).toMatchObject({ agent: "claude", model: "opus" });
    expect(row("sonnet")).toBeNull();

    // A provider whose models are all opt-in shows only what the editor turned on.
    await act(() => useUiStore.setState({ agent: { agent: "openrouter", model: "a/b" } }));
    expect(availability.choices.map(c => c.key)).toEqual(["claude:opus"]);
  } finally {
    await act(() => root.unmount());
    container.remove();
    useUiStore.setState(oldUi, true);
    useHostsStore.setState(oldHosts, true);
    useModelPreferences.setState(oldPrefs, true);
    if (savedPick === null) localStorage.removeItem("scarlet.agent");
    else localStorage.setItem("scarlet.agent", savedPick);
    vi.unstubAllGlobals();
  }
});

it.each(["app", "project"] as const)("waits for a remote host's scan, updates the %s picker and hides local prompts", async modelScope => {
  const oldHosts = useHostsStore.getState();
  const oldUi = useUiStore.getState();
  const previous = useProjectStore.getState();
  const project = { ...buildDb().projects[0]!, id: "prj_remote", chatModel: { agent: "codex" as const, model: "gpt-6.2-sol" } };
  useProjectStore.setState({ current: { id: project.id, project, timeline: null, media: [], changes: [],
    notes: [], renders: [], tasks: [], taskEvents: {} } });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  vi.spyOn(client, "activeDevice", "get").mockReturnValue("2f1b15a7-5282-4989-9b16-2fb18f7114c5");
  // This laptop is already signed in and has a CLI update pending, while the remote Mac Studio just booted with agents: [].
  const laptopHost: HostStatus = {
    hostId: "host_laptop",
    name: "MacBook Pro",
    connected: true,
    configured: true,
    error: null,
    running: [],
    mcpCommand: null,
    agents: [
      { id: "claude", installed: true, loggedIn: true, auth: "subscription", models: ["opus"] },
      { id: "codex", installed: true, loggedIn: false, version: "0.171.0", latestVersion: "0.174.0" },
    ],
  };
  vi.spyOn(desktop, "hostStatus").mockResolvedValue(laptopHost);
  vi.spyOn(desktop, "onHostStatus").mockResolvedValue(() => {});

  const studioBooting: AgentHost = { ...buildDb().hosts[0]!, id: "host_studio", name: "Mac Studio", online: true, agents: [] };
  const studioReady: AgentHost = {
    ...studioBooting,
    agents: [{
      id: "codex",
      installed: true,
      loggedIn: true,
      auth: "subscription",
      models: ["gpt-6.2-sol"],
      modelLabels: { "gpt-6.2-sol": "GPT-6.2-Sol" },
    }],
  };
  useHostsStore.setState({ hosts: [studioBooting], status: "ready", error: null });
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(() => root.render(<MemoryRouter initialEntries={["/p/prj_remote"]}><AgentChip variant="header" modelScope={modelScope} /></MemoryRouter>));
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    const bootingBtn = container.querySelector<HTMLButtonElement>(".simple-model")!;
    expect(bootingBtn.textContent).toBe("Connecting…");
    expect(bootingBtn.classList.contains("needs-you")).toBe(false);
    expect(bootingBtn.querySelector(".menu-dot")).toBeNull();

    vi.spyOn(api, "settings").mockResolvedValue({ settings: buildDb().settings });
    await act(async () => bootingBtn.click());
    const picker = container.querySelector('[aria-label="Model selector"]')!;
    expect(picker.textContent).toContain("Still connecting");
    expect(picker.querySelector("[data-linked-warnings]")).toBeNull();
    expect(useUiStore.getState().agentSetupOpen).toBe(false);
    await act(() => useHostsStore.getState().apply({ ...studioReady, online: false }));
    expect(bootingBtn.textContent).toBe("Offline");
    expect(picker.textContent).toContain("offline");
    expect(picker.textContent).not.toMatch(/sign in/i);

    // Remote host finishes scanning and pushes host.updated over the peer socket.
    await act(() => useHostsStore.getState().apply(studioReady));
    const readyBtn = container.querySelector<HTMLButtonElement>(".simple-model")!;
    expect(readyBtn.textContent).toBe("");
    expect(readyBtn.title).toContain("Codex · GPT-6.2-Sol");
    // Laptop's pending Codex update and sign-in prompt must not appear on the remote project's header button.
    expect(readyBtn.classList.contains("needs-you")).toBe(false);
    expect(readyBtn.querySelector(".menu-dot")).toBeNull();
  } finally {
    await act(() => root.unmount());
    useHostsStore.setState(oldHosts, true);
    useUiStore.setState(oldUi, true);
    useProjectStore.setState(previous, true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("shows one inline sign-in warning with all affected tasks and refreshes the linked computer", async () => {
  const oldHosts = useHostsStore.getState();
  const oldUi = useUiStore.getState();
  const previous = useProjectStore.getState();
  const studioId = "2f1b15a7-5282-4989-9b16-2fb18f7114c5";
  const project = { ...buildDb().projects[0]!, id: "prj_remote_warn", chatModel: { agent: "claude" as const, model: "claude-opus-4-6" } };
  useProjectStore.setState({ current: { id: project.id, project, timeline: null, media: [], changes: [],
    notes: [], renders: [], tasks: [], taskEvents: {} } });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.setItem("scarlet.device." + studioId, "Mac Studio");
  vi.spyOn(client, "activeDevice", "get").mockReturnValue(studioId);
  useHostsStore.setState({
    hosts: [{
      ...buildDb().hosts[0]!,
      id: "host_studio",
      name: "Mac Studio",
      online: true,
      agents: [
        { id: "claude", installed: true, loggedIn: true, auth: "subscription", models: ["claude-opus-4-6"], modelLabels: { "claude-opus-4-6": "Claude Opus 4.6" } },
        { id: "gemini", installed: true, loggedIn: false, models: [] },
      ],
    }],
    modelSettings: {
      watching: "gemini:gemini-4-neon",
      listening: "auto",
      taskModels: [{ id: "motion-graphics", name: "Motion graphics", description: "Titles", model: "gemini:gemini-4-neon" }],
    },
    status: "ready",
    error: null,
  });
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(() => root.render(<MemoryRouter initialEntries={["/p/prj_remote_warn"]}><AgentChip variant="header" modelScope="project" /></MemoryRouter>));
    const btn = container.querySelector<HTMLButtonElement>(".simple-model")!;
    expect(btn.classList.contains("needs-you")).toBe(true);
    expect(btn.querySelector(".menu-dot")).not.toBeNull();
    expect(btn.title).toContain("Gemini is signed out on Mac Studio");

    vi.spyOn(api, "settings").mockResolvedValue({ settings: { ...buildDb().settings, ...useHostsStore.getState().modelSettings } });
    await act(async () => btn.click());
    const pop = document.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(pop.textContent).toContain("On Mac Studio");
    expect(pop.textContent).toContain("Gemini");
    const warnings = pop.querySelector("[data-linked-warnings]")!;
    expect(warnings.textContent?.match(/signed out/gi)).toHaveLength(1);
    expect(warnings.textContent).toContain("Motion graphics");
    expect(warnings.textContent).toContain("Vision");
    expect(warnings.textContent).toContain("Sign in on Mac Studio");
    expect(warnings.querySelector("button, a")).toBeNull();
    const refresh = vi.spyOn(useHostsStore.getState(), "refreshModels").mockResolvedValue(undefined);
    await act(async () => refreshButton(pop).click());
    expect(refresh).toHaveBeenCalledOnce();
    expect(pop.textContent).toContain("Models refreshed");
    expect(useUiStore.getState().agentSetupOpen).toBe(false);
  } finally {
    await act(() => root.unmount());
    container.remove();
    localStorage.removeItem("scarlet.device." + studioId);
    useHostsStore.setState(oldHosts, true);
    useUiStore.setState({ ...oldUi, agentSetupOpen: false }, true);
    useProjectStore.setState(previous, true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("keeps setup and refresh in the linked picker when no account is signed in", async () => {
  const host = modelHost([]);
  host.agents[0]!.loggedIn = false;
  const { container, root, discover, readHosts } = setupModelRefresh(host);
  vi.spyOn(api, "settings").mockResolvedValue({ settings: buildDb().settings });
  vi.spyOn(client, "activeDevice", "get").mockReturnValue("2f1b15a7-5282-4989-9b16-2fb18f7114c5");
  await act(() => root.render(<MemoryRouter initialEntries={["/p/test"]}><AgentChip variant="header" /></MemoryRouter>));
  const trigger = container.querySelector<HTMLButtonElement>(".simple-model")!;
  expect(trigger.textContent).toBe("Set up a model");
  await act(() => trigger.click());
  const picker = container.querySelector('[aria-label="Model selector"]')!;
  expect(picker.querySelector("[data-linked-warnings]")?.textContent).toContain("Sign in on ");
  expect(picker.querySelector('a[href="/settings#models"]')?.getAttribute("title")).toBe("Model settings");
  expect(useUiStore.getState().agentSetupOpen).toBe(false);
  const ready = buildDb().hosts[0]!;
  readHosts.mockResolvedValue({ hosts: [{ ...ready, agents: ready.agents.filter(agent => agent.loggedIn) }] });
  await act(async () => refreshButton(picker).click());
  expect(readHosts).toHaveBeenCalledOnce();
  expect(discover).not.toHaveBeenCalled();
  expect(picker.querySelector('[role="radio"]')).toBeTruthy();
  expect(picker.querySelector("[data-linked-warnings]")).toBeNull();
  expect(picker.querySelector("[data-helper-warn]")).toBeNull();
});

it("replaces an unavailable project model on a linked computer while helpers are unavailable", async () => {
  const host = modelHost([]);
  host.agents = [
    { id: "gemini", installed: true, loggedIn: true, models: ["example"], modelLabels: { example: "Gemini Example" },
      modelOptions: { example: { efforts: [], speeds: [], inputModalities: ["audio", "video"] } } },
    { id: "claude", installed: true, loggedIn: true, models: ["opus"] },
  ];
  const { container, root } = setupModelRefresh(host);
  const previous = useProjectStore.getState();
  onTestFinished(async () => { await act(() => useProjectStore.setState(previous, true)); });
  const project = { ...buildDb().projects[0]!, chatModel: { agent: "codex" as const, model: "missing" } };
  useProjectStore.setState({ current: { id: project.id, project, timeline: null, media: [], changes: [],
    notes: [], renders: [], tasks: [], taskEvents: {} } });
  vi.spyOn(client, "activeDevice", "get").mockReturnValue("2f1b15a7-5282-4989-9b16-2fb18f7114c5");
  const settings = { ...buildDb().settings, listening: "codex:missing", watching: "codex:missing" };
  useHostsStore.setState({ modelSettings: settings });
  vi.spyOn(api, "settings").mockResolvedValue({ settings });
  const save = vi.spyOn(api, "updateProject").mockImplementation(async (_, body) => ({
    project: { ...project, chatModel: body.chatModel },
  }));
  await act(() => root.render(<MemoryRouter><AgentChip variant="header" modelScope="project" /></MemoryRouter>));
  const button = container.querySelector<HTMLButtonElement>(".simple-model")!;
  expect(button.textContent).toContain("Choose model");
  await act(async () => button.click());
  const warnings = () => container.querySelector("[data-linked-warnings]")?.textContent ?? "";
  expect(warnings()).toMatch(/Vision.*Hearing.*Choose another model/);
  expect(warnings().match(/missing/g)).toHaveLength(1);
  expect(warnings().match(/Linked device/g)).toHaveLength(1);
  const choice = [...container.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(b => b.textContent?.includes("Gemini Example"))!;
  await act(async () => choice.click());
  expect(save).toHaveBeenCalledWith(project.id, { chatModel: expect.objectContaining({ agent: "gemini", model: "example" }) });
  expect(button.title).toContain("Gemini Example");
  expect(button.textContent).not.toContain("Choose model");
  expect(choice.getAttribute("aria-checked")).toBe("true");
  expect(warnings()).not.toMatch(/Vision|Hearing|Choose another model/);
  expect(button.title).not.toMatch(/missing/);
  expect(button.querySelector(".menu-dot")).toBeNull();
  await act(async () => useHostsStore.getState().applyModelSettings({ ...settings, taskModels: [
    { id: "titles", name: "Titles", model: "codex:missing", description: "Titles" },
  ] }));
  expect(warnings()).toContain("Titles");
  expect(warnings()).not.toMatch(/Vision|Hearing/);
});

it.each([false, true])("keeps the header quiet for automatic Vision/Hearing when Gemini is signed out (remote: %s) and offers a muted optional row", async remote => {
  const host = modelHost(["sample-model"]);
  host.agents.push({ id: "gemini", installed: true, loggedIn: false, models: [] });
  const { container, root } = setupModelRefresh(host);
  useUiStore.setState({ agent: { agent: "codex", model: "sample-model" } });
  const settings = { ...buildDb().settings, watching: "auto" as const, listening: "auto" as const, taskModels: [] };
  useHostsStore.setState({ modelSettings: settings });
  vi.spyOn(api, "settings").mockResolvedValue({ settings });
  if (remote) vi.spyOn(client, "activeDevice", "get").mockReturnValue("2f1b15a7-5282-4989-9b16-2fb18f7114c5");
  await act(() => root.render(<MemoryRouter><AgentChip variant="header" /></MemoryRouter>));
  const trigger = container.querySelector<HTMLButtonElement>(".simple-model")!;
  expect(trigger.classList.contains("needs-you")).toBe(false);
  expect(trigger.querySelector(".menu-dot")).toBeNull();
  await act(async () => trigger.click());
  const picker = container.querySelector('[aria-label="Model selector"]')!;
  expect(picker.querySelector("[data-helper-warn]")).toBeNull();
  expect(picker.querySelector("[data-linked-warnings]")).toBeNull();
  const optional = picker.querySelector<HTMLAnchorElement>("[data-helper-optional]");
  expect(optional?.textContent).toContain("Optional · Add Vision & hearing");
  expect(optional?.getAttribute("href")).toBe("/settings#models");
  expect(optional?.title).toContain("Sign in to Gemini");
});

it("explains an explicitly chosen unavailable Image generation helper inside the open picker", async () => {
  const host = modelHost(["sample-model"]);
  host.agents.push({ id: "gemini", installed: true, loggedIn: false, models: [] });
  const { container, root } = setupModelRefresh(host);
  useUiStore.setState({ agent: { agent: "codex", model: "sample-model" } });
  const settings = { ...buildDb().settings, watching: "off" as const, listening: "off" as const, imageGeneration: "gemini:default" as const, taskModels: [] };
  useHostsStore.setState({ modelSettings: settings });
  vi.spyOn(api, "settings").mockResolvedValue({ settings });
  await act(() => root.render(<MemoryRouter><AgentChip variant="header" /></MemoryRouter>));
  const trigger = container.querySelector<HTMLButtonElement>(".simple-model")!;
  expect(trigger.querySelector(".menu-dot")).not.toBeNull();
  await act(async () => trigger.click());
  const row = container.querySelector('[data-task-model-issue="Image generation"]');
  expect(row?.textContent).toContain("Image generation");
  expect(row?.textContent).toContain("signed out");
});
