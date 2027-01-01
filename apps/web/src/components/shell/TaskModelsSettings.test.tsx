// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { expect, it, vi } from "vitest";
import { DEFAULT_TASK_MODELS, REVIEW_TASK_ID, TASK_MODELS_MAX, taskModelRevision, type ServerSettings, type Skill, type TaskModelSyncView } from "@scarlet/shared";
import { buildDb } from "../../lib/mock/fixtures";
import { api } from "../../lib/client";
import { useHostsStore } from "../../stores/hosts";
import { useModelPreferences } from "../../stores/modelPicker";
import { useSkillsStore } from "../../stores/skills";
import { SettingsRevision } from "./useServerSetting";
import { TaskModelsSettings } from "./TaskModelsSettings";

function makeSkill(name: string, header: string, extra: Partial<Skill> = {}): Skill {
  return {
    id: `skl_${name}`,
    name,
    description: "",
    content: `---\nname: ${name}\n${header}\n---\nSteps.\n`,
    scope: "team",
    ownerId: null,
    projectId: null,
    agents: [],
    enabled: true,
    version: 1,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...extra,
  };
}

async function setup(taskModels: ServerSettings["taskModels"] = DEFAULT_TASK_MODELS, initial: Partial<ServerSettings> = {}, skills: Skill[] = []) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const oldHosts = useHostsStore.getState();
  const oldPrefs = useModelPreferences.getState();
  const oldSkills = useSkillsStore.getState();
  const host = buildDb().hosts[0]!;
  useHostsStore.setState({ status: "ready", hosts: [{ ...host, online: true, agents: [
    { id: "claude", installed: true, models: ["opus"], modelLabels: { opus: "Opus 5.5" } },
    {
      id: "gemini", installed: true, models: ["gemini-3-pro"], modelLabels: { "gemini-3-pro": "Gemini 3 Pro" },
      modelOptions: { "gemini-3-pro": { efforts: [{ id: "medium" }, { id: "high" }], defaultEffort: "medium", speeds: [] } },
    },
  ] }] });
  useModelPreferences.setState({ hidden: [], favorites: [], taskModelPreset: undefined });
  useSkillsStore.setState({ skills, status: "ready", error: null });
  let saved: ServerSettings = { ...buildDb().settings, taskModels, ...initial };
  vi.spyOn(api, "settings").mockImplementation(async () => ({ settings: saved, transcriptionAvailable: true }));
  const update = vi.spyOn(api, "updateSettings").mockImplementation(async patch => ({ settings: (saved = { ...saved, ...patch }) }));
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const render = (sync?: TaskModelSyncView, failed = false, revision = 0) => act(async () => {
    root.render(<MemoryRouter><SettingsRevision.Provider value={revision}><TaskModelsSettings sync={sync} syncFailed={failed} /></SettingsRevision.Provider></MemoryRouter>);
  });
  await render();
  await act(async () => {});
  const cleanup = async () => {
    await act(async () => root.unmount());
    container.remove();
    useHostsStore.setState(oldHosts, true);
    useModelPreferences.setState(oldPrefs, true);
    useSkillsStore.setState(oldSkills, true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  };
  return { container, update, cleanup, render, saved: () => saved };
}

const names = (c: HTMLElement) => [...c.querySelectorAll<HTMLInputElement>(".task-model-name")].map(i => i.value);
/** Types into a field the way React hears it, then leaves it or presses a key. */
async function typeInto(input: HTMLInputElement | HTMLTextAreaElement, text: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")!.set!.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const leave = (input: HTMLInputElement | HTMLTextAreaElement) => act(async () => { input.focus(); input.blur(); });
const inDialog = (c: HTMLElement, text: string) => [...c.querySelectorAll<HTMLButtonElement>("dialog button:not([data-close])")].find(b => b.textContent?.trim() === text)!;
const menuItem = (text: string) => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(b => b.textContent?.trim() === text)!;
const menuItemStarting = (text: string) => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(b =>
  (b.querySelector("span")?.textContent ?? b.textContent)?.trim() === text)!;
async function openTaskAction(c: HTMLElement, taskName: string, actionLabel: "Edit" | "Delete") {
  await act(async () => c.querySelector<HTMLButtonElement>(`[aria-label="Actions for ${taskName}"]`)!.click());
  await act(async () => menuItem(actionLabel).click());
}

it("lists Hearing, Vision and Motion graphics in one card, and saves a model picked for one", async () => {
  const { container, update, cleanup } = await setup();
  try {
    expect(container.querySelector("#task-models-heading")?.textContent).toBe("Task models");
    expect([...container.querySelectorAll("h3")].map(h => h.textContent)).toEqual(["Built-in", "Custom tasks"]);
    expect(container.querySelector("#hearing-heading")?.textContent).toBe("Hearing");
    expect(container.querySelector("#vision-heading")?.textContent).toBe("Vision");
    expect(container.querySelector("#image-generation-heading")?.textContent).toBe("Image generation");
    expect(container.querySelector("#review-heading")).toBeNull();
    expect(container.querySelector("#automatic-review-model")).toBeNull();
    expect(names(container)).toEqual(["Motion graphics"]);
    expect([...container.querySelectorAll<HTMLTextAreaElement>(".task-model-description")].map(i => i.value)).toEqual(DEFAULT_TASK_MODELS.map(t => t.description));
    const pick = container.querySelector<HTMLButtonElement>("#task-model-motion-graphics")!;
    expect(pick.textContent).toContain("Main model");
    await act(async () => pick.click());
    // The model selector: providers and search on top, Main model first, then every model, or one provider's.
    expect(document.querySelector('[role=dialog][aria-label="Model selector"] [role=group][aria-label=Providers]')).not.toBeNull();
    const rows = () => [...document.querySelectorAll<HTMLElement>("[role=radio]")].map(o => o.textContent);
    expect(rows()).toEqual(["Main modelYour main model does it", "Opus 5.5", "Gemini 3 Pro"]);
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Gemini"][aria-pressed]')!.click());
    expect(rows()).toEqual(["Main modelYour main model does it", "Gemini 3 Pro"]);
    await act(async () => document.querySelector<HTMLElement>('[role=radio][aria-label="Gemini · Gemini 3 Pro"]')!.click());
    expect(update).toHaveBeenLastCalledWith({ taskModels: [{ ...DEFAULT_TASK_MODELS[0], model: "gemini:gemini-3-pro" }] });
    expect(container.querySelector("#task-model-motion-graphics")!.textContent).toContain("Gemini 3 Pro");
    // Selector stays open so the editor can adjust thinking effort right away, just like the main page's model selector.
    expect(document.querySelector('[aria-label="Model selector"]')).not.toBeNull();
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Tune Gemini 3 Pro options"]')!.click());
    const high = [...document.querySelectorAll<HTMLButtonElement>('[aria-label="Effort"] [role="radio"]')].find(b => b.textContent === "High")!;
    await act(async () => high.click());
    expect(update).toHaveBeenLastCalledWith({ taskModels: [{ ...DEFAULT_TASK_MODELS[0], model: "gemini:gemini-3-pro", effort: "high" }] });
    expect(container.querySelector("#task-model-motion-graphics")!.textContent).toContain("High");
    // Switching back to Main model clears the saved effort and closes the selector.
    const same = [...document.querySelectorAll<HTMLButtonElement>('[aria-label="Models"] [role="radio"]')].find(r => r.textContent?.startsWith("Main model"))!;
    await act(async () => same.click());
    expect(update).toHaveBeenLastCalledWith({ taskModels: DEFAULT_TASK_MODELS });
    expect(document.querySelector('[aria-label="Model selector"]')).toBeNull();
  } finally {
    await cleanup();
  }
});

it.each([
  { otherVisible: true },
  { otherVisible: false },
])("keeps Claude accessible in a custom task picker when its models are hidden (otherVisible=$otherVisible)", async ({ otherVisible }) => {
  const { container, update, cleanup } = await setup([{ ...DEFAULT_TASK_MODELS[0]!, model: "gemini:gemini-3-pro" }]);
  try {
    const prefs = () => useModelPreferences.getState();
    const otherHidden = otherVisible ? [] : ["gemini:gemini-3-pro"];
    await act(async () => prefs().setVisible(["claude:opus", ...otherHidden], false));
    await act(async () => container.querySelector<HTMLButtonElement>("#task-model-motion-graphics")!.click());
    const tab = () => container.querySelector<HTMLButtonElement>('[aria-label="Providers"] [aria-label="Claude Code"]');
    expect(tab()).not.toBeNull();
    await act(async () => tab()!.click());
    expect(container.querySelector('[aria-label="Claude Code · Opus 5.5"]')).toBeNull();
    const show = [...container.querySelectorAll("button")].find(b => b.textContent === "Show all Claude models");
    await act(async () => show!.click());
    expect(container.querySelector('[aria-label="Claude Code · Opus 5.5"]')).not.toBeNull();
    expect(prefs().hidden).toEqual(otherHidden);
    expect(update).not.toHaveBeenCalled();
    await act(async () => useHostsStore.setState({ hosts: [] }));
    expect(tab()).toBeNull();
  } finally {
    await cleanup();
  }
});

it("adds a task named New task, renames it, describes it, and deletes one", async () => {
  const { container, update, cleanup, saved } = await setup();
  try {
    const add = [...container.querySelectorAll("button")].find(b => b.textContent === "Add task")!;
    await act(async () => add.click());
    expect(names(container)).toEqual(["Motion graphics", "New task"]);
    const id = saved().taskModels[1]!.id;
    expect(id).toMatch(/^task-[a-z0-9]+$/);
    expect(update).toHaveBeenLastCalledWith({ taskModels: [...DEFAULT_TASK_MODELS, { id, name: "New task", description: "", model: "same" }] });
    // The new row's name is ready to type over.
    const name = container.querySelectorAll<HTMLInputElement>(".task-model-name")[1]!;
    expect(document.activeElement).toBe(name);
    await typeInto(name, "  Captions ");
    await act(async () => name.blur());
    expect(saved().taskModels[1]).toEqual({ id, name: "Captions", description: "", model: "same" });
    const description = container.querySelector<HTMLTextAreaElement>('[aria-label="What counts as Captions"]')!;
    expect(description.placeholder).toBe("What counts as this work");
    await typeInto(description, "Words on screen\nfor what's said.");
    await act(async () => description.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    await leave(description);
    expect(saved().taskModels[1]!.description).toBe("Words on screen for what's said.");
    // An emptied name goes back to what it was, and nothing is saved.
    const calls = update.mock.calls.length;
    const motion = container.querySelectorAll<HTMLInputElement>(".task-model-name")[0]!;
    await typeInto(motion, "   ");
    await leave(motion);
    expect(motion.value).toBe("Motion graphics");
    expect(update.mock.calls.length).toBe(calls);
    await openTaskAction(container, "Motion graphics", "Edit");
    await act(async () => new Promise(resolve => requestAnimationFrame(() => resolve(undefined))));
    expect(document.activeElement).toBe(motion);
    // Delete asks first, then takes the row out.
    const before = update.mock.calls.length;
    await openTaskAction(container, "Motion graphics", "Delete");
    expect([update.mock.calls.length, names(container)]).toEqual([before, ["Motion graphics", "Captions"]]);
    await act(async () => inDialog(container, "Delete").click());
    expect(container.querySelector("dialog")).toBeNull();
    expect(names(container)).toEqual(["Captions"]);
    expect(saved().taskModels.map(t => t.id)).toEqual([id]);
  } finally {
    await cleanup();
  }
});

it("keeps a task on Cancel", async () => {
  const { container, update, cleanup } = await setup();
  try {
    await openTaskAction(container, "Motion graphics", "Delete");
    await act(async () => inDialog(container, "Cancel").click());
    expect([container.querySelector("dialog"), update.mock.calls.length, names(container)]).toEqual([null, 0, ["Motion graphics"]]);
  } finally {
    await cleanup();
  }
});

it("asks before it deletes a task", async () => {
  const { container, update, cleanup } = await setup();
  try {
    await openTaskAction(container, "Motion graphics", "Delete");
    const dialog = container.querySelector("dialog")!;
    expect(update).not.toHaveBeenCalled();
    expect([dialog.open, dialog.querySelector("h2")?.textContent, dialog.querySelector(".text-muted")?.textContent,
      [...dialog.querySelectorAll("button:not([data-close])")].map(b => [b.textContent, b.className])])
      .toEqual([true, "Delete “Motion graphics”?", "Scarlet stops handing this kind of work to a separate model. Your main model handles it instead.", [["Cancel", "btn-ghost"], ["Delete", "btn-danger"]]]);
  } finally {
    await cleanup();
  }
});

it("keeps a model that isn't signed in now, saying so, and offers no Add at the limit", async () => {
  const many = Array.from({ length: TASK_MODELS_MAX }, (_, i) => ({ id: `t${i}`, name: `Task ${i}`, description: "", model: i === 0 ? "codex:gpt-6" : "same" }));
  const { container, cleanup } = await setup(many);
  try {
    expect(container.querySelector("#task-model-t0")!.textContent).toContain("gpt-6 (not signed in)");
    expect([...container.querySelectorAll("button")].some(b => b.textContent === "Add task")).toBe(false);
  } finally {
    await cleanup();
  }
});

it("never shows a model's internal key while the models are still being read", async () => {
  const { container, cleanup } = await setup([{ id: "t0", name: "Cutting", description: "", model: "claude:claude-opus-5-5" }]);
  try {
    await act(async () => useHostsStore.setState({ status: "loading", hosts: [] }));
    const field = container.querySelector("#task-model-t0")!;
    expect(field.textContent).not.toContain("claude:claude-opus-5-5");
    expect(field.textContent).not.toContain("not signed in");
    expect(field.textContent).toContain("…");
  } finally {
    await cleanup();
  }
});

it("keeps a task added while a rename is still being saved and commits both in order", async () => {
  const { container, update, cleanup } = await setup();
  try {
    // Hold the rename on the way to the engine. The add must not arrive ahead of it.
    const answers: Array<() => void> = [];
    update.mockImplementation(patch => new Promise(resolve => {
      answers.push(() => resolve({ settings: { ...buildDb().settings, ...patch } }));
    }));
    const name = container.querySelector<HTMLInputElement>(".task-model-name")!;
    await typeInto(name, "Dialogue");
    await leave(name);
    await act(async () => container.querySelector<HTMLButtonElement>(".task-models-add-btn")!.click());
    expect(names(container)).toEqual(["Dialogue", "New task"]);
    expect(update).toHaveBeenCalledTimes(1);
    await act(async () => answers[0]!());
    expect(update).toHaveBeenCalledTimes(2);
    expect(update.mock.calls[1]![0].taskModels?.map(t => t.name)).toEqual(["Dialogue", "New task"]);
    expect(names(container)).toEqual(["Dialogue", "New task"]);
    await act(async () => answers[1]!());
    expect(names(container)).toEqual(["Dialogue", "New task"]);
  } finally { await cleanup(); }
});

it("leaves Enter and Esc to an input method that is composing a task's name", async () => {
  const { container, update, cleanup } = await setup();
  try {
    const name = container.querySelectorAll<HTMLInputElement>(".task-model-name")[0]!;
    const key = (init: KeyboardEventInit) => act(async () => { name.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init })); });
    await act(async () => name.focus());
    await typeInto(name, "カット");
    // The Enter that commits a composition (keyCode 229 in WebKit) doesn't save the half-written name.
    await key({ key: "Enter", keyCode: 229 });
    await key({ key: "Enter", isComposing: true });
    expect(document.activeElement).toBe(name);
    expect(update).not.toHaveBeenCalled();
    // Its Esc closes the input method's list, and the words stay.
    await key({ key: "Escape", isComposing: true });
    expect(name.value).toBe("カット");
    await key({ key: "Enter" });
    expect(document.activeElement).not.toBe(name);
    expect(update).toHaveBeenLastCalledWith({ taskModels: [{ ...DEFAULT_TASK_MODELS[0]!, name: "カット" }, ...DEFAULT_TASK_MODELS.slice(1)] });
  } finally {
    await cleanup();
  }
});

it("shows only Hearing, Vision and Image generation under Built-in even when no custom tasks exist", async () => {
  const { container, cleanup } = await setup([]);
  try {
    expect([...container.querySelectorAll('[aria-label="Built-in models"] .task-model-helper-name')].map(el => el.textContent))
      .toEqual(["Hearing", "Vision", "Image generation"]);
    expect(container.querySelector("#automatic-review-model")).toBeNull();
    expect(container.querySelector("#review-heading")).toBeNull();
    expect(names(container)).toEqual([]);
  } finally { await cleanup(); }
});

it("hides a legacy built-in Review entry while keeping a custom task named Review editable", async () => {
  const { container, saved, cleanup } = await setup([
    { id: "review", name: "Review", model: "same", description: "Check captions" },
    { id: REVIEW_TASK_ID, name: "Review", model: "claude:opus", description: "" },
  ]);
  try {
    expect(names(container)).toEqual(["Review"]);
    expect(container.querySelector("#automatic-review-model")).toBeNull();
    await openTaskAction(container, "Review", "Delete");
    await act(async () => inDialog(container, "Delete").click());
    expect(saved().taskModels.map(t => t.id)).toEqual([REVIEW_TASK_ID]);
  } finally { await cleanup(); }
});

it("lists enabled linked skills by plain display name and warns before deleting a task they use", async () => {
  const tasks = [
    { id: "motion-graphics", name: "Visual pass", description: "Graphics", model: "same" },
    { id: "captions", name: "Captions", description: "Subtitles", model: "same" },
    { id: "color", name: "Color", description: "Grading", model: "same" },
  ];
  const skills = [
    makeSkill("motion-graphics", "runs: motion-graphics"),
    makeSkill("b-roll", "label: B-roll\nlead-task: motion-graphics\nruns: motion-graphics"),
    makeSkill("disabled-guide", "lead-task: motion-graphics", { enabled: false }),
    makeSkill("subtitles", "label: Clean captions\nlead-task: captions"),
    makeSkill("dialogue-pass", "runs: dialogue-pass"),
  ];
  const { container, cleanup } = await setup(tasks, {}, skills);
  try {
    const rows = [...container.querySelectorAll('[aria-label="Custom task models"] .task-model-row')];
    expect(rows.map(r => r.querySelector(".task-model-skills")?.textContent ?? null)).toEqual([
      "Used by B-roll and Motion graphics",
      "Used by Clean captions",
      null,
    ]);
    await openTaskAction(container, "Visual pass", "Delete");
    expect(container.querySelector("dialog")?.textContent)
      .toContain("Used by B-roll and Motion graphics. Scarlet stops handing this kind of work to a separate model, and those skills fall back to your main model.");
    await act(async () => inDialog(container, "Cancel").click());

    await openTaskAction(container, "Captions", "Delete");
    expect(container.querySelector("dialog")?.textContent)
      .toContain("Used by Clean captions. Scarlet stops handing this kind of work to a separate model, and that skill falls back to your main model.");
    await act(async () => inDialog(container, "Cancel").click());

    await openTaskAction(container, "Color", "Delete");
    expect(container.querySelector("dialog")?.textContent)
      .toContain("Scarlet stops handing this kind of work to a separate model. Your main model handles it instead.");
    expect(container.querySelector("dialog")?.textContent).not.toContain("Used by");
  } finally { await cleanup(); }
});

it("stays quiet when sync is healthy, syncing, or offline, and surfaces only sync problems", async () => {
  const { container, saved, render, cleanup } = await setup();
  const peer = { id: "laptop", name: "Laptop" };
  const status = () => container.querySelector<HTMLElement>(".task-models-head [data-sync-state]");
  const picker = () => document.querySelector('[role=dialog] [data-sync-state]');
  const view = (state: TaskModelSyncView["peers"][number]["state"]): TaskModelSyncView =>
    ({ revision: taskModelRevision(saved()), peers: [{ ...peer, state }] });
  try {
    expect(status()).toBeNull();
    await render(view("synced"));
    expect(status()).toBeNull();
    await act(async () => container.querySelector<HTMLButtonElement>("#task-model-motion-graphics")!.click());
    expect(picker()).toBeNull();
    await act(async () => document.querySelector<HTMLElement>('[role=radio][aria-label="Gemini · Gemini 3 Pro"]')!.click());
    expect(picker()).toBeNull();
    await render(view("syncing"));
    expect(status()).toBeNull();
    await render(view("offline"));
    expect(status()).toBeNull();
    expect(picker()).toBeNull();
    await render(view("unsupported"));
    expect(status()?.textContent).toBe("Update Scarlet to sync");
    expect(picker()?.textContent).toBe("Update Scarlet to sync");
    await render(view("out_of_sync"));
    expect(status()?.getAttribute("data-sync-state")).toBe("out_of_sync");
    await render(view("synced"), true);
    expect(status()?.textContent).toBe("Couldn’t check sync");
  } finally { await cleanup(); }
});

it("edits just the chosen task when another computer changed Review before the card refreshed", async () => {
  const { container, saved, render, cleanup } = await setup();
  try {
    await render({ revision: taskModelRevision(saved()), peers: [{ id: "laptop", name: "Laptop", state: "synced" }] });
    const field = container.querySelector<HTMLInputElement>(".task-model-name")!;
    await typeInto(field, "Titles");
    const review = { id: REVIEW_TASK_ID, name: "Review", model: "claude:opus", description: "" };
    const incoming = { ...saved(), taskModels: [...DEFAULT_TASK_MODELS, review] };
    vi.mocked(api.settings).mockResolvedValue({ settings: incoming, transcriptionAvailable: true });
    await leave(field);
    expect(saved().taskModels).toEqual([{ ...DEFAULT_TASK_MODELS[0], name: "Titles" }, review]);
  } finally { await cleanup(); }
});

const click = (button: HTMLElement) => act(async () => button.click());
const presetTrigger = (c: HTMLElement) => c.querySelector<HTMLButtonElement>(".task-preset-trigger")!;
const presetText = (c: HTMLElement) => presetTrigger(c).textContent?.replace(/\s+/g, " ").trim();
const configName = (c: HTMLElement) => c.querySelector<HTMLInputElement>("#configuration-name")!;
async function openPresetMenu(c: HTMLElement) {
  await click(presetTrigger(c));
}
async function saveAs(c: HTMLElement, name: string) {
  if (presetTrigger(c).getAttribute("aria-haspopup") === "menu") {
    await openPresetMenu(c);
    await click(menuItem("Save as new preset…"));
  } else {
    await click(presetTrigger(c));
  }
  await typeInto(configName(c), name);
  await click(inDialog(c, "Save"));
}
async function selectPreset(c: HTMLElement, name: string) {
  await openPresetMenu(c);
  await click(menuItemStarting(name));
}

it("saves presets from one menu, marks edits from the last preset, offers Update, and restores in a single change", async () => {
  const visibleCustom = {
    listening: { model: "test:audio", effort: "high", serviceTier: "fast" },
    watching: "test:video", imageGeneration: "off",
    taskModels: [
      { id: "credits", name: "Credits", description: "End credits", model: "claude:opus", serviceTier: "fast" },
    ],
  };
  const custom = {
    ...visibleCustom,
    taskModels: [
      ...visibleCustom.taskModels,
      { id: REVIEW_TASK_ID, name: "Review", description: "", model: "gemini:gemini-3-pro", effort: "high" },
    ],
  };
  const { container, saved, render, update, cleanup } = await setup(custom.taskModels, custom);
  const report = () => render({ revision: taskModelRevision(saved()), peers: [{ id: "laptop", name: "Laptop", state: "synced" }] });
  try {
    await report();
    const first = taskModelRevision(saved());
    expect(presetText(container)).toBe("Save preset…");
    await saveAs(container, "  Finishing  ");
    const copy = saved().taskModelConfigurations![0]!;
    expect(copy).toEqual({ id: expect.stringMatching(/^[a-z0-9]{12}$/), name: "Finishing", settings: visibleCustom });
    expect(update).toHaveBeenLastCalledWith({ taskModelConfigurations: [copy] }, first);
    expect(container.querySelector("[data-sync-state]")).toBeNull();
    expect(presetTrigger(container).getAttribute("aria-label")).toBe("Preset: Finishing");
    await click(container.querySelector<HTMLButtonElement>(".task-models-add-btn")!);
    expect(presetTrigger(container).getAttribute("aria-label")).toBe("Preset: Finishing, edited");
    expect(copy.settings).toEqual(visibleCustom);
    // Picking the edited preset asks to revert.
    await selectPreset(container, "Finishing");
    expect(container.querySelector("dialog h2")?.textContent).toBe("Revert to “Finishing”?");
    await click(inDialog(container, "Cancel"));
    expect(names(container)).toEqual(["Credits", "New task"]);
    await saveAs(container, "Draft");
    expect(presetTrigger(container).getAttribute("aria-label")).toBe("Preset: Draft");
    const revision = taskModelRevision(saved());
    update.mockClear();
    await selectPreset(container, "Finishing");
    expect(update).toHaveBeenCalledExactlyOnceWith(visibleCustom, revision);
    expect(names(container)).toEqual(["Credits"]);
    expect(saved().taskModelConfigurations).toHaveLength(2);
    expect(presetTrigger(container).getAttribute("aria-label")).toBe("Preset: Finishing");
    // Direct Update rewrites the remembered edited preset without a separate Replace modal.
    await click(container.querySelector<HTMLButtonElement>(".task-models-add-btn")!);
    const updatedTasks = saved().taskModels;
    await openPresetMenu(container);
    await click(menuItem("Update “Finishing”"));
    expect(saved().taskModelConfigurations?.find(c => c.id === copy.id)?.settings.taskModels).toEqual(updatedTasks);
    expect(presetTrigger(container).getAttribute("aria-label")).toBe("Preset: Finishing");
  } finally { await cleanup(); }
});

it("matches and applies a legacy saved preset while ignoring its removed Review entry", async () => {
  const legacyReview = { id: REVIEW_TASK_ID, name: "Review", description: "", model: "gemini:gemini-3-pro", effort: "high" };
  const base = { listening: "auto", watching: "auto", imageGeneration: "off", taskModels: DEFAULT_TASK_MODELS };
  const { container, saved, cleanup } = await setup(DEFAULT_TASK_MODELS, {
    imageGeneration: "off",
    taskModelConfigurations: [
      { id: "aaaaaaaaaaaa", name: "Legacy", settings: { ...base, taskModels: [...DEFAULT_TASK_MODELS, legacyReview] } },
      { id: "bbbbbbbbbbbb", name: "Quiet", settings: { ...base, listening: "off", taskModels: [legacyReview] } },
    ],
  });
  try {
    expect(presetTrigger(container).getAttribute("aria-label")).toBe("Preset: Legacy");
    await selectPreset(container, "Quiet");
    expect(saved().listening).toBe("off");
    expect(saved().taskModels).toEqual([]);
  } finally { await cleanup(); }
});

it("falls back to Unsaved when current choices match no preset and none is remembered", async () => {
  const base = { listening: "auto", watching: "auto", imageGeneration: "off", taskModels: [] };
  const { container, cleanup } = await setup(DEFAULT_TASK_MODELS, {
    taskModelConfigurations: [{ id: "aaaaaaaaaaaa", name: "Daily", settings: base }],
  });
  try {
    expect(presetTrigger(container).getAttribute("aria-label")).toBe("Preset: Unsaved");
    await openPresetMenu(container);
    expect([...document.querySelectorAll('[role="menuitem"]')].some(el => el.textContent?.startsWith("Update "))).toBe(false);
  } finally { await cleanup(); }
});

it("remembers the edited base preset across reopen and clears it when deleted", async () => {
  const { container, saved, cleanup } = await setup();
  try {
    await saveAs(container, "Daily");
    await click(container.querySelector<HTMLButtonElement>(".task-models-add-btn")!);
    expect(presetTrigger(container).getAttribute("aria-label")).toBe("Preset: Daily, edited");
    const persisted = saved();
    const remembered = useModelPreferences.getState().taskModelPreset;
    expect(remembered).toBe(persisted.taskModelConfigurations![0]!.id);
    // Clearing the preset removes the remembered base cleanly.
    await openPresetMenu(container);
    await click(menuItem("Manage presets…"));
    await click(container.querySelector<HTMLButtonElement>('[aria-label="Delete Daily"]')!);
    await click(inDialog(container, "Delete"));
    expect(useModelPreferences.getState().taskModelPreset).toBeUndefined();
  } finally { await cleanup(); }
});

it("keeps the edited base preset when another preset is renamed", async () => {
  const other = { listening: "auto", watching: "auto", imageGeneration: "off", taskModels: [] };
  const { container, saved, cleanup } = await setup(DEFAULT_TASK_MODELS, {
    taskModelConfigurations: [{ id: "aaaaaaaaaaaa", name: "Other", settings: other }],
  });
  try {
    await saveAs(container, "Daily");
    await click(container.querySelector<HTMLButtonElement>(".task-models-add-btn")!);
    expect(presetTrigger(container).getAttribute("aria-label")).toBe("Preset: Daily, edited");
    await openPresetMenu(container);
    await click(menuItem("Manage presets…"));
    await click(container.querySelector<HTMLButtonElement>('[aria-label="Rename Other"]')!);
    await typeInto(configName(container), "Renamed");
    await click(inDialog(container, "Rename"));
    expect(saved().taskModelConfigurations?.map(c => c.name)).toContain("Renamed");
    expect(presetTrigger(container).getAttribute("aria-label")).toBe("Preset: Daily, edited");
    await openPresetMenu(container);
    expect(menuItem("Update “Daily”")).toBeDefined();
  } finally { await cleanup(); }
});

it("keeps preset names distinct, allows renaming and replacing, and deletes only the copy", async () => {
  const { container, update, saved, cleanup } = await setup();
  const manage = async () => {
    await openPresetMenu(container);
    await click(menuItem("Manage presets…"));
  };
  try {
    await click(presetTrigger(container));
    await typeInto(configName(container), "   ");
    expect(inDialog(container, "Save").disabled).toBe(true);
    await typeInto(configName(container), "Draft");
    await click(inDialog(container, "Save"));
    const id = saved().taskModelConfigurations?.[0]?.id;
    await saveAs(container, "  draft  ");
    expect(container.querySelector("dialog")?.textContent).toContain("already has that name");
    expect(update).toHaveBeenCalledTimes(1);
    await click(inDialog(container, "Cancel"));
    await manage();
    await click(container.querySelector<HTMLButtonElement>('[aria-label="Rename Draft"]')!);
    await typeInto(configName(container), "Quick cuts");
    await click(inDialog(container, "Rename"));
    expect(saved().taskModelConfigurations?.[0]).toMatchObject({ id, name: "Quick cuts" });
    await click(container.querySelector<HTMLButtonElement>(".task-models-add-btn")!);
    const tasks = saved().taskModels;
    await manage();
    await click(inDialog(container, "Replace…"));
    await click(inDialog(container, "Replace"));
    expect(saved().taskModelConfigurations?.[0]).toMatchObject({ id, settings: { taskModels: tasks } });
    await manage();
    await click(container.querySelector<HTMLButtonElement>('[aria-label="Delete Quick cuts"]')!);
    expect(saved().taskModelConfigurations).toHaveLength(1);
    await click(inDialog(container, "Delete"));
    expect(saved().taskModelConfigurations).toEqual([]);
    expect(saved().taskModels).toEqual(tasks);
    expect(presetText(container)).toBe("Save preset…");
  } finally { await cleanup(); }
});

it("shows a failed switch and preserves the current choices until retry succeeds", async () => {
  const { container, saved, update, cleanup } = await setup();
  try {
    await saveAs(container, "Interview");
    await click(container.querySelector<HTMLButtonElement>(".task-models-add-btn")!);
    await selectPreset(container, "Interview");
    update.mockRejectedValueOnce(new Error("Couldn’t save changes."));
    await click(inDialog(container, "Revert"));
    expect(container.querySelector("dialog")?.textContent).toContain("Couldn’t save changes.");
    expect(names(container)).toEqual(["Motion graphics", "New task"]);
    await click(inDialog(container, "Revert"));
    expect(saved().taskModels).toEqual(DEFAULT_TASK_MODELS);
    expect(names(container)).toEqual(["Motion graphics"]);
  } finally { await cleanup(); }
});

it("does not silently save a different setup after a linked change while naming it", async () => {
  const { container, saved, render, update, cleanup } = await setup();
  try {
    await click(presetTrigger(container));
    await typeInto(configName(container), "Draft");
    const incoming = { ...saved(), taskModels: [] };
    vi.mocked(api.settings).mockResolvedValue({ settings: incoming });
    await render(undefined, false, 1);
    expect(names(container)).toEqual([]);
    await click(inDialog(container, "Save"));
    expect(container.querySelector("dialog")?.textContent).toContain("Your task models changed");
    expect(update).not.toHaveBeenCalled();
  } finally { await cleanup(); }
});

it("distinguishes same-name copies made offline and applies the chosen one", async () => {
  const base = { listening: "auto", watching: "auto", imageGeneration: "auto", taskModels: DEFAULT_TASK_MODELS };
  const { container, saved, cleanup } = await setup(DEFAULT_TASK_MODELS, { taskModelConfigurations: [
    { id: "bbbbbbbbbbbb", name: "Interview", settings: { ...base, imageGeneration: "off", taskModels: [] } },
    { id: "aaaaaaaaaaaa", name: "Interview", settings: base },
  ] });
  try {
    await selectPreset(container, "Interview (2)");
    expect(saved().imageGeneration).toBe("off");
    expect(container.querySelector("#image-generation-model")?.textContent).toBe("Off");
    expect(names(container)).toEqual([]);
    expect(saved().taskModelConfigurations).toHaveLength(2);
  } finally { await cleanup(); }
});
