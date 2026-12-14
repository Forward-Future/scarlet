// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { expect, it, vi } from "vitest";
import { DEFAULT_TASK_MODELS, REVIEW_TASK_ID, TASK_MODELS_MAX, taskModelRevision, type TaskModelSyncView, type ServerSettings } from "@scarlet/shared";
import { buildDb } from "../../lib/mock/fixtures";
import { api } from "../../lib/client";
import { useHostsStore } from "../../stores/hosts";
import { useModelPreferences } from "../../stores/modelPicker";
import { TaskModelsSettings } from "./TaskModelsSettings";

async function setup(taskModels: ServerSettings["taskModels"] = DEFAULT_TASK_MODELS) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const oldHosts = useHostsStore.getState();
  const oldPrefs = useModelPreferences.getState();
  const host = buildDb().hosts[0]!;
  useHostsStore.setState({ status: "ready", hosts: [{ ...host, online: true, agents: [
    { id: "claude", installed: true, models: ["opus"], modelLabels: { opus: "Opus 5.5" } },
    {
      id: "gemini", installed: true, models: ["gemini-3-pro"], modelLabels: { "gemini-3-pro": "Gemini 3 Pro" },
      modelOptions: { "gemini-3-pro": { efforts: [{ id: "medium" }, { id: "high" }], defaultEffort: "medium", speeds: [] } },
    },
  ] }] });
  useModelPreferences.setState({ hidden: [], favorites: [] });
  let saved: ServerSettings = { ...buildDb().settings, taskModels };
  vi.spyOn(api, "settings").mockImplementation(async () => ({ settings: saved, transcriptionAvailable: true }));
  const update = vi.spyOn(api, "updateSettings").mockImplementation(async patch => ({ settings: (saved = { ...saved, ...patch }) }));
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const render = (sync?: TaskModelSyncView, failed = false) => act(async () => {
    root.render(<MemoryRouter><TaskModelsSettings sync={sync} syncFailed={failed} /></MemoryRouter>);
  });
  await render();
  await act(async () => {});
  const cleanup = async () => {
    await act(async () => root.unmount());
    container.remove();
    useHostsStore.setState(oldHosts, true);
    useModelPreferences.setState(oldPrefs, true);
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

it("lists Hearing, Vision and Motion graphics in one card, and saves a model picked for one", async () => {
  const { container, update, cleanup } = await setup();
  try {
    expect(container.querySelector("h2")?.textContent).toBe("Task models");
    expect(container.querySelector("#hearing-heading")?.textContent).toBe("Hearing");
    expect(container.querySelector("#vision-heading")?.textContent).toBe("Vision");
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
    // Delete asks first, then takes the row out.
    const before = update.mock.calls.length;
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Delete Motion graphics"]')!.click());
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
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Delete Motion graphics"]')!.click());
    await act(async () => inDialog(container, "Cancel").click());
    expect([container.querySelector("dialog"), update.mock.calls.length, names(container)]).toEqual([null, 0, ["Motion graphics"]]);
  } finally {
    await cleanup();
  }
});

it("asks before it deletes a task", async () => {
  const { container, update, cleanup } = await setup();
  try {
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Delete Motion graphics"]')!.click());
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
    await act(async () => container.querySelector<HTMLButtonElement>(".task-models-add button")!.click());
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

it("always offers one automatic review alongside editable tasks, even with no starter tasks", async () => {
  const { container, saved, cleanup } = await setup([]);
  try {
    const pick = container.querySelector<HTMLButtonElement>("#automatic-review-model")!;
    expect(pick.textContent).toContain("Main model");
    expect(container.querySelector('[aria-label="Delete Review"]')).toBeNull();
    expect(names(container)).toEqual([]);
    await act(async () => pick.click());
    await act(async () => document.querySelector<HTMLElement>('[role=radio][aria-label="Gemini · Gemini 3 Pro"]')!.click());
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Tune Gemini 3 Pro options"]')!.click());
    const high = [...document.querySelectorAll<HTMLButtonElement>('[aria-label="Effort"] [role="radio"]')].find(b => b.textContent === "High")!;
    await act(async () => high.click());
    expect(saved().taskModels).toEqual([{ id: REVIEW_TASK_ID, name: "Review", description: "", model: "gemini:gemini-3-pro", effort: "high" }]);
    expect(pick.textContent).toContain("High");
    const same = [...document.querySelectorAll<HTMLButtonElement>('[aria-label="Models"] [role="radio"]')].find(r => r.textContent?.startsWith("Main model"))!;
    await act(async () => same.click());
    expect(saved().taskModels).toEqual([]);
    expect(pick.textContent).toContain("Main model");
  } finally { await cleanup(); }
});

it("keeps a custom task named Review separate from the built-in reviewer", async () => {
  const { container, saved, cleanup } = await setup([
    { id: "review", name: "Review", model: "same", description: "Check captions" },
    { id: REVIEW_TASK_ID, name: "Review", model: "claude:opus", description: "" },
  ]);
  try {
    expect(names(container)).toEqual(["Review"]);
    expect(container.querySelector("#automatic-review-model")!.textContent).toContain("Opus 5.5");
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Delete Review"]')!.click());
    await act(async () => inDialog(container, "Delete").click());
    expect(saved().taskModels.map(t => t.id)).toEqual([REVIEW_TASK_ID]);
  } finally { await cleanup(); }
});

it("shows sync in the card and open picker, and waits for confirmation of the visible choice", async () => {
  const { container, saved, render, cleanup } = await setup();
  const peer = { id: "laptop", name: "Laptop" };
  const status = () => container.querySelector<HTMLElement>(".task-models-head [data-sync-state]");
  const view = (state: TaskModelSyncView["peers"][number]["state"]): TaskModelSyncView =>
    ({ revision: taskModelRevision(saved()), peers: [{ ...peer, state }] });
  try {
    expect(status()).toBeNull();
    await render(view("synced"));
    expect(status()?.textContent).toBe("Synced with linked computers");
    expect(status()?.title).toContain("Laptop");
    await act(async () => container.querySelector<HTMLButtonElement>("#automatic-review-model")!.click());
    const picker = () => document.querySelector('[role=dialog] [data-sync-state]');
    expect(picker()?.textContent).toBe("Synced with linked computers");
    await act(async () => document.querySelector<HTMLElement>('[role=radio][aria-label="Gemini · Gemini 3 Pro"]')!.click());
    // Even an old, successful device report cannot confirm the new choice.
    expect(picker()?.getAttribute("data-sync-state")).toBe("syncing");
    await render(view("syncing"));
    expect(status()?.textContent).toBe("Syncing with linked computers…");
    await render(view("synced"));
    expect(picker()?.getAttribute("data-sync-state")).toBe("synced");
    await render(view("offline"));
    expect(status()?.textContent).toContain("Syncs on reconnect");
    await render(view("unsupported"));
    expect(status()?.textContent).toBe("Update Scarlet to sync");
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
