// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useHostsStore, type OnlineAgent } from "../../stores/hosts";
import { useModelPreferences, type ModelChoice } from "../../stores/modelPicker";
import { ModelSelectorPicker } from "./ModelSelectorPicker";
import { TaskModelPicker } from "./TaskModelPicker";

let root: Root;
let container: HTMLDivElement;
let oldPrefs: ReturnType<typeof useModelPreferences.getState>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  oldPrefs = useModelPreferences.getState();
  useModelPreferences.setState({ hidden: [], favorites: [] });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  useModelPreferences.setState(oldPrefs, true);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const choice = (agent: "claude" | "gemini" | "codex", model: string, label: string, extra: Partial<ModelChoice> = {}): ModelChoice =>
  ({ key: `${agent}:${model}`, agent, model, name: model, label, profiles: [], ...extra });
const choices = [choice("claude", "opus", "Opus 5.5"), choice("claude", "sonnet", "Sonnet 5"), choice("gemini", "gemini-3-pro", "Gemini 3 Pro")];
const agent = (id: OnlineAgent["id"]): OnlineAgent => ({ id, models: [], modelLabels: {}, modelOptions: {}, hostNames: ["Studio Mac"] });
const agents = [agent("claude"), agent("gemini"), agent("codex")];

type Props = Parameters<typeof TaskModelPicker>[0];
function show(props: Partial<Props> = {}) {
  return act(async () => root.render(
    <TaskModelPicker id="task-model-motion" label="Model for Motion graphics" value="same" choices={choices} agents={agents} onChange={() => {}} {...props} />,
  ));
}
const trigger = () => container.querySelector<HTMLButtonElement>("#task-model-motion")!;
const panel = () => container.querySelector<HTMLElement>('[role="dialog"][aria-label="Model selector"]');
const rows = () => [...container.querySelectorAll<HTMLElement>('[aria-label="Models"] [role="radio"]')].map(r => r.getAttribute("aria-label") ?? r.textContent);
const pressed = () => [...container.querySelectorAll<HTMLButtonElement>('[aria-label="Providers"] button[aria-pressed="true"]')].map(b => b.textContent || b.getAttribute("aria-label"));
const open = () => act(async () => trigger().click());
const key = (target: EventTarget, init: KeyboardEventInit) =>
  act(async () => { target.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init })); });
const byLabel = (label: string) => container.querySelector<HTMLElement>(`[aria-label="${label}"]`)!;

it("names the chosen model on its button, with its provider", async () => {
  await show();
  expect(trigger().getAttribute("aria-label")).toBe("Model for Motion graphics: Main model");
  expect(trigger().title).toBe("Main model");
  expect(trigger().getAttribute("aria-expanded")).toBe("false");
  await show({ value: "gemini:gemini-3-pro" });
  expect(trigger().textContent).toBe("Gemini 3 Pro");
  expect(trigger().title).toBe("Gemini · Gemini 3 Pro");
  await show({ value: "codex:gpt-6", missing: { agent: "codex", model: "gpt-6", name: "GPT-6" } });
  expect(trigger().textContent).toBe("GPT-6 (not signed in)");
  expect(trigger().title).toBe("Codex · GPT-6 (not signed in)");
  // A saved model nobody can name yet, as while the models are still read, shows "…", never its internal key.
  await show({ value: "claude:old-model" });
  expect(trigger().textContent).toBe("…");
  expect(trigger().title).toBe("…");
});

it("opens on every model with Main model first, and on the chosen model's provider", async () => {
  await show();
  await open();
  expect(trigger().getAttribute("aria-expanded")).toBe("true");
  expect(document.activeElement).toBe(panel());
  // Only providers with models get a button.
  expect([...container.querySelectorAll('[aria-label="Providers"] button')].map(b => b.textContent || b.getAttribute("aria-label"))).toEqual(["All", "Favorites", "Claude Code", "Gemini"]);
  expect(pressed()).toEqual(["All"]);
  expect(rows()).toEqual(["Main modelYour main model does it", "Claude Code · Opus 5.5", "Claude Code · Sonnet 5", "Gemini · Gemini 3 Pro"]);
  expect(container.querySelector('[aria-label="Models"] [aria-checked="true"]')!.textContent).toContain("Main model");
  await act(async () => trigger().click());
  expect(panel()).toBeNull();

  await show({ value: "claude:sonnet" });
  await open();
  expect(pressed()).toEqual(["Claude Code"]);
  expect(rows()).toEqual(["Main modelYour main model does it", "Claude Code · Opus 5.5", "Claude Code · Sonnet 5"]);
  expect(container.querySelector('[aria-label="Models"] [aria-checked="true"]')!.getAttribute("aria-label")).toBe("Claude Code · Sonnet 5");
});

it("saves a model picked while staying open to tune effort, closes on Main model, and ignores picking the current model", async () => {
  const onChange = vi.fn();
  await show({ onChange });
  await open();
  await act(async () => byLabel("Gemini · Gemini 3 Pro").click());
  expect(onChange).toHaveBeenLastCalledWith({ model: "gemini:gemini-3-pro" });
  // Stays open on model selection so thinking effort/speed can be adjusted right away, matching the main page's selector.
  expect(panel()).not.toBeNull();
  // Picking what's already chosen for Main model closes the selector without a save.
  const same = [...container.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(r => r.textContent?.startsWith("Main model"))!;
  await act(async () => same.click());
  expect(onChange).toHaveBeenCalledTimes(1);
  expect(panel()).toBeNull();
  expect(document.activeElement).toBe(trigger());
  await show({ value: "claude:opus", effort: "high", onChange });
  await open();
  await act(async () => byLabel("Claude Code · Opus 5.5").click());
  expect(onChange).toHaveBeenCalledTimes(1);
  await act(async () => [...container.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(r => r.textContent?.startsWith("Main model"))!.click());
  expect(onChange).toHaveBeenLastCalledWith({ model: "same" });
  expect(panel()).toBeNull();
});

it("lets the editor select thinking effort and speed with the same tuning dock as the main page", async () => {
  const tunedChoices = [
    choice("claude", "opus", "Opus 5.5", {
      defaultEffort: "high",
      profiles: [{ efforts: [{ id: "low" }, { id: "high" }, { id: "max" }], defaultEffort: "high", speeds: [{ id: "standard", label: "Standard" }, { id: "fast", label: "Fast" }] }],
    }),
    choice("codex", "jupiter-alpha", "jupiter-alpha", {
      defaultEffort: "medium",
      profiles: [{ efforts: [{ id: "low" }, { id: "medium" }, { id: "high" }, { id: "xhigh", label: "Extra high" }], defaultEffort: "medium", speeds: [{ id: "priority", label: "Fast" }] }],
    }),
  ];
  const onChange = vi.fn();
  await show({ value: "codex:jupiter-alpha", choices: tunedChoices, onChange });
  expect(trigger().textContent).toContain("jupiter-alpha");
  expect(trigger().textContent).toContain("Medium");
  expect(trigger().title).toBe("Codex · jupiter-alpha. Thinking effort: Medium (provider default)");

  await open();
  // Collapsed dock summarizes current effort and speed.
  const tuneBtn = byLabel("Tune jupiter-alpha options");
  expect(tuneBtn.textContent).toContain("Medium");
  expect(tuneBtn.textContent).toContain("Standard");
  expect(container.querySelector('[aria-label="Effort"]')).toBeNull();

  // Switching to another provider tab shows which model is being tuned above the dock.
  await act(async () => byLabel("Claude Code").click());
  expect(panel()!.textContent).toContain("jupiter-alpha");

  // Expanding opens the Effort slider and Speed selector; choosing Effort and Speed saves them cleanly.
  await act(async () => byLabel("Tune jupiter-alpha options").click());
  const effortButtons = [...container.querySelectorAll<HTMLButtonElement>('[aria-label="Effort"] [role="radio"]')];
  expect(effortButtons.map(b => b.textContent)).toEqual(["Low", "Medium", "High", "Extra high"]);
  const high = effortButtons.find(b => b.textContent === "High")!;
  effortButtons.find(b => b.textContent === "Medium")!.focus();
  await key(document.activeElement!, { key: "ArrowRight" });
  expect(document.activeElement).toBe(high);
  await act(async () => high.click());
  expect(onChange).toHaveBeenLastCalledWith({ model: "codex:jupiter-alpha", effort: "high" });

  await show({ value: "codex:jupiter-alpha", effort: "high", choices: tunedChoices, onChange });
  expect(trigger().textContent).toContain("High");
  expect(trigger().title).toBe("Codex · jupiter-alpha. Thinking effort: High");

  const speedButtons = [...container.querySelectorAll<HTMLButtonElement>('[aria-label="Speed"] [role="radio"]')];
  expect(speedButtons.map(b => b.textContent)).toEqual(["Standard", "Fast"]);
  await act(async () => speedButtons[1]!.click());
  expect(onChange).toHaveBeenLastCalledWith({ model: "codex:jupiter-alpha", effort: "high", serviceTier: "priority" });

  await show({ value: "codex:jupiter-alpha", effort: "high", serviceTier: "priority", choices: tunedChoices, onChange });
  expect(trigger().title).toBe("Codex · jupiter-alpha. Thinking effort: High, speed: Fast");

  // Collapsing with Done folds the drawer back to the summary bar.
  const doneBtn = [...container.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent?.includes("Done"))!;
  await act(async () => doneBtn.click());
  expect(byLabel("Tune jupiter-alpha options").textContent).toContain("High");
  expect(byLabel("Tune jupiter-alpha options").textContent).toContain("Fast");
});

it("keeps a saved model that isn't signed in chosen, right under Main model", async () => {
  const onChange = vi.fn();
  await show({ value: "codex:gpt-6", missing: { agent: "codex", model: "gpt-6", name: "GPT-6" }, onChange });
  await open();
  expect(rows().slice(0, 2)).toEqual(["Main modelYour main model does it", "Codex · GPT-6 (not signed in)"]);
  const missing = byLabel("Codex · GPT-6 (not signed in)");
  expect(missing.getAttribute("aria-checked")).toBe("true");
  // It has no star.
  expect(container.querySelector('[aria-label^="Favorite Codex"]')).toBeNull();
  await act(async () => missing.click());
  expect(onChange).not.toHaveBeenCalled();
  expect(panel()).toBeNull();
});

it("shows one provider's models, or the favorites, and says when there are none to show", async () => {
  useModelPreferences.setState({ favorites: ["gemini:gemini-3-pro"] });
  await show();
  await open();
  // Favorites lead the list.
  expect(rows()).toEqual(["Main modelYour main model does it", "Gemini · Gemini 3 Pro", "Claude Code · Opus 5.5", "Claude Code · Sonnet 5"]);
  await act(async () => byLabel("Gemini").click());
  expect(pressed()).toEqual(["Gemini"]);
  // Within one provider the rows don't repeat its mark (ability icons still appear beside capable models).
  const nonAbilitySvgs = [...container.querySelectorAll('[aria-label="Models"] [role="radio"] svg')].filter(s => !s.closest("[data-model-abilities]"));
  expect(nonAbilitySvgs.length).toBe(1);
  await act(async () => byLabel("Favorites").click());
  expect(rows()).toEqual(["Main modelYour main model does it", "Gemini · Gemini 3 Pro"]);
  await act(async () => byLabel("Favorite Gemini · Gemini 3 Pro").click());
  expect(rows()).toEqual(["Main modelYour main model does it"]);
  expect(container.textContent).toContain("Star a model to find it here.");
  await act(async () => [...container.querySelectorAll<HTMLButtonElement>('[aria-label="Providers"] button')].find(b => b.textContent === "All")!.click());
  expect(rows()).toHaveLength(4);
});

it("types to search across providers, and Esc closes the search before the selector", async () => {
  await show();
  await open();
  // A plain letter typed on the selector opens the search with it.
  await key(panel()!, { key: "g" });
  const search = container.querySelector<HTMLInputElement>('input[aria-label="Search models"]')!;
  expect(search.value).toBe("g");
  expect(document.activeElement).toBe(search);
  // A search doesn't lead with Same as chat.
  expect(rows()).toEqual(["Gemini · Gemini 3 Pro"]);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "nothing like it");
    search.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(rows()).toEqual([]);
  expect(container.textContent).toContain("No matching models.");
  // An input method's Esc is its own.
  await key(search, { key: "Escape", isComposing: true });
  expect(container.querySelector('input[aria-label="Search models"]')).not.toBeNull();
  const behind = vi.fn();
  document.addEventListener("keydown", behind);
  try {
    await key(search, { key: "Escape" });
    expect(container.querySelector('input[aria-label="Search models"]')).toBeNull();
    expect(document.activeElement).toBe(panel());
    expect(rows()).toHaveLength(4);
    await key(panel()!, { key: "Escape" });
    expect(panel()).toBeNull();
    expect(document.activeElement).toBe(trigger());
    // Settings behind the selector never hear its Esc.
    expect(behind).not.toHaveBeenCalled();
  } finally {
    document.removeEventListener("keydown", behind);
  }
});

it("leaves modified keys, Space and other keys to the selector's own handling", async () => {
  await show();
  await open();
  for (const init of [{ key: "k", metaKey: true }, { key: "k", ctrlKey: true }, { key: "k", altKey: true }, { key: " " }, { key: "Enter" }]) {
    await key(panel()!, init);
  }
  expect(container.querySelector('input[aria-label="Search models"]')).toBeNull();
  // ↓ from the selector steps into the model list.
  await key(panel()!, { key: "ArrowDown" });
  expect(document.activeElement?.textContent).toContain("Main model");
  await key(document.activeElement!, { key: "ArrowDown" });
  expect(document.activeElement?.getAttribute("aria-label")).toBe("Claude Code · Opus 5.5");
  // A letter typed on a row also opens the search.
  await key(document.activeElement!, { key: "s" });
  expect(container.querySelector<HTMLInputElement>('input[aria-label="Search models"]')!.value).toBe("s");
});

it("opens the search from its button and closes it from its ×", async () => {
  await show();
  await open();
  await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Search models"]')!.click());
  expect(document.activeElement).toBe(container.querySelector('input[aria-label="Search models"]'));
  await act(async () => byLabel("Close search").click());
  expect(container.querySelector('input[aria-label="Search models"]')).toBeNull();
  expect(document.activeElement).toBe(panel());
});

it("closes on a press outside it, but not on one inside", async () => {
  const outside = document.createElement("button");
  document.body.append(outside);
  try {
    await show();
    await open();
    await act(async () => { panel()!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); });
    expect(panel()).not.toBeNull();
    await act(async () => { outside.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); });
    expect(panel()).toBeNull();
  } finally {
    outside.remove();
  }
});

it("offers only Main model when no model is signed in, and typing searches nothing", async () => {
  await show({ choices: [] });
  await open();
  expect(container.querySelector('[aria-label="Providers"]')).toBeNull();
  expect(rows()).toEqual(["Main modelYour main model does it"]);
  await key(panel()!, { key: "o" });
  expect(container.querySelector('input[aria-label="Search models"]')).toBeNull();
});

it("places the selector again when the window resizes or scrolls, and stops once closed", async () => {
  await show();
  await open();
  const menu = panel()!;
  expect(menu.style.top).not.toBe("");
  menu.style.top = "";
  await act(async () => { window.dispatchEvent(new Event("resize")); });
  expect(menu.style.top).not.toBe("");
  menu.style.top = "";
  await act(async () => { document.body.dispatchEvent(new Event("scroll")); });
  expect(menu.style.top).not.toBe("");
  await key(menu, { key: "Escape" });
  menu.style.top = "";
  await act(async () => { window.dispatchEvent(new Event("resize")); });
  expect(menu.style.top).toBe("");
});

it("shows the shared subscription quota pill and drawer in the dock when subscription quota is available", async () => {
  const refreshQuota = vi.fn().mockResolvedValue(undefined);
  const oldRefresh = useHostsStore.getState().refreshQuota;
  useHostsStore.setState({ refreshQuota });
  const now = new Date().toISOString();
  const quotaAgents: OnlineAgent[] = [
    {
      ...agent("claude"),
      auth: "subscription",
      plan: "Max",
      quota: { fetchedAt: now, buckets: [{ id: "5h", label: "5-hour limit", remainingPercent: 82, window: "5h" }] },
    },
    {
      ...agent("gemini"),
      auth: "subscription",
      quota: { fetchedAt: now, buckets: [{ id: "gemini", label: "Gemini Models", remainingPercent: 95 }] },
    },
  ];
  try {
    await show({ value: "gemini:gemini-3-pro", agents: quotaAgents });
    await open();
    const quotaBtn = byLabel("Subscription quota");
    expect(quotaBtn.textContent).toContain("95%");
    await act(async () => quotaBtn.click());
    expect(byLabel("Subscription quota details").textContent).toContain("Claude");
    expect(byLabel("Subscription quota details").textContent).toContain("82%");
    await act(async () => byLabel("Refresh subscription quota").click());
    expect(refreshQuota).toHaveBeenCalledWith({ force: true });
    const doneBtn = [...container.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent?.includes("Done"))!;
    await act(async () => doneBtn.click());
    expect(container.querySelector('[aria-label="Subscription quota details"]')).toBeNull();
    expect(byLabel("Subscription quota").textContent).toContain("95%");
  } finally {
    useHostsStore.setState({ refreshQuota: oldRefresh });
  }
});

it("closes on model pick and hides tuning when allowTuning is false, while keeping search and special options", async () => {
  const onChange = vi.fn();
  const tunedChoices = [
    choice("gemini", "gemini-4-neon", "Gemini 4 Neon", {
      defaultEffort: "medium",
      profiles: [{ efforts: [{ id: "medium" }, { id: "high" }], defaultEffort: "medium", speeds: [] }],
    }),
  ];
  await act(async () => root.render(
    <ModelSelectorPicker
      id="task-model-motion"
      label="Hearing model"
      value="auto"
      allowTuning={false}
      choices={tunedChoices}
      agents={[agent("gemini")]}
      leadingOptions={[{ value: "auto", label: "Automatic", description: "Gemini 4 Neon" }]}
      triggerLabel="Gemini 4 Neon"
      triggerAgent="gemini"
      onChange={onChange}
    />,
  ));
  expect(trigger().textContent).toBe("Gemini 4 Neon");
  expect(container.querySelector("[data-task-model-effort]")).toBeNull();
  await open();
  expect(rows()).toEqual(["AutomaticGemini 4 Neon", "Gemini · Gemini 4 Neon"]);
  expect(container.querySelector('[aria-label^="Tune "]')).toBeNull();
  await act(async () => byLabel("Gemini · Gemini 4 Neon").click());
  expect(onChange).toHaveBeenLastCalledWith({ model: "gemini:gemini-4-neon" });
  expect(panel()).toBeNull();
});
