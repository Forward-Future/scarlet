// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { ScarletApiError, type Skill, type SkillVersion } from "@scarlet/shared";
import { expect, it, vi } from "vitest";
import { api } from "../lib/client";
import { buildDb } from "../lib/mock/fixtures";
import { useHostsStore } from "../stores/hosts";
import { useSkillsStore } from "../stores/skills";
import { useUiStore } from "../stores/ui";
import { SkillEditorPage } from "./SkillEditorPage";
import { chatFailure } from "./skills/chatFailure";

it("shows the name as it was saved once a renamed skill is saved", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const db = buildDb();
  let skill = db.skills.find(s => s.version > 1)!;
  const versions = db.skillVersions[skill.id]!;
  vi.spyOn(api, "skill").mockImplementation(async () => ({ skill, versions }));
  // The engine keeps a skill's name as a slug, which is what the page sends.
  const update = vi.spyOn(api, "updateSkill").mockImplementation(async (_id, body) => {
    skill = { ...skill, name: body.name ?? skill.name };
    return { skill };
  });
  const el = document.createElement("div");
  document.body.append(el);
  const root = createRoot(el);
  const router = createMemoryRouter([{ path: "/settings/skills/:skillId", element: <SkillEditorPage /> }], { initialEntries: [`/settings/skills/${skill.id}`] });
  try {
    await act(async () => root.render(<RouterProvider router={router} />));
    const name = el.querySelector<HTMLInputElement>("#sk-name")!;
    const save = [...el.querySelectorAll("button")].find(b => b.textContent?.trim() === "Save")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, "My Skill");
      name.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(save.disabled).toBe(false);
    await act(async () => save.click());
    expect(update).toHaveBeenCalledWith(skill.id, expect.objectContaining({ name: "my-skill" }));
    // With nothing left to save, the field and the saved skill say the same name.
    expect(save.disabled).toBe(true);
    expect(name.value).toBe("my-skill");
  } finally {
    await act(async () => root.unmount());
    el.remove();
    router.dispose();
    useSkillsStore.setState(useSkillsStore.getInitialState());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("says Learn's wording waits beside the editor's when an Update changed the same lines", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const db = buildDb(), createdAt = "2026-12-04T10:00:00.000Z";
  const content = (music: string) => `---\nname: my-brand\ndescription: Mine\n---\n\nPacing.\n\n${music}\n`;
  const skill = { ...db.skills[0]!, name: "my-brand", description: "Mine", version: 2, content: content("Music: none under jokes."),
    conflicts: [{ computer: "Learn", learnSessionId: "lrn_1", content: content("Music: duck under speech."), createdAt }] as Skill["conflicts"] };
  const versions = [{ version: 1, content: content("Music: duck.") }, { version: 2, content: skill.content, createdAt }];
  vi.spyOn(api, "skill").mockImplementation(async () => ({ skill, versions }));
  const el = document.createElement("div");
  document.body.append(el);
  const root = createRoot(el);
  const router = createMemoryRouter([{ path: "/settings/skills/:skillId", element: <SkillEditorPage /> }], { initialEntries: [`/settings/skills/${skill.id}`] });
  try {
    await act(async () => root.render(<RouterProvider router={router} />));
    expect(el.textContent).toContain("Also changed in Learn, in the same place.");
    await act(async () => [...el.querySelectorAll("button")].find(b => b.textContent?.trim() === "Compare")!.click());
    expect(el.textContent).toContain("How Learn has it");
    expect([...el.querySelectorAll("ins")].map(i => i.textContent)).toEqual(["Music: duck under speech."]);
  } finally {
    await act(async () => root.unmount());
    el.remove();
    router.dispose();
    useSkillsStore.setState(useSkillsStore.getInitialState());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("shows lines two computers changed at once, and settles on either wording", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const db = buildDb(), createdAt = "2026-12-04T10:00:00.000Z";
  const content = (cut: string, color = "Use blue.") => `---\nname: my-style\ndescription: Mine\n---\n\n${cut}\n\nMiddle.\n\n${color}\n`;
  let skill = { ...db.skills[0]!, name: "my-style", description: "Mine", version: 2, content: content("Never cut."),
    conflicts: [{ computer: "MacBook Pro", content: content("Cut loose.", "Try green."), createdAt }] as Skill["conflicts"] };
  const versions = [{ version: 1, content: content("Cut tight.") }, { version: 2, content: content("Never cut."), createdAt }];
  vi.spyOn(api, "skill").mockImplementation(async () => ({ skill, versions }));
  const settle = vi.spyOn(api, "settleSkillConflict").mockImplementation(async (_id, { use }) => {
    // The first press takes one change, and the second turns the other down.
    skill = use ? { ...skill, version: 3, content: content("Cut loose.") } : { ...skill, conflicts: undefined };
    if (use) versions.push({ version: 3, content: skill.content, createdAt: "2026-12-04T11:00:00.000Z" });
    return { skill };
  });
  const el = document.createElement("div");
  document.body.append(el);
  const root = createRoot(el);
  const router = createMemoryRouter([{ path: "/settings/skills/:skillId", element: <SkillEditorPage /> }], { initialEntries: [`/settings/skills/${skill.id}`] });
  const buttons = (text: string) => [...el.querySelectorAll("button")].filter(b => b.textContent?.trim() === text);
  try {
    await act(async () => root.render(<RouterProvider router={router} />));
    expect(el.textContent).toContain("Also changed on MacBook Pro");
    await act(async () => buttons("Compare")[0]!.click());
    expect([...el.querySelectorAll("ins")].map(i => i.textContent)).toEqual(["Cut loose.", "Try green."]);
    expect(el.querySelector(".skill-version-text[aria-label*='MacBook Pro']")!.textContent).not.toContain("name: my-style");
    expect([buttons("Accept").length, buttons("Reject").length]).toEqual([2, 2]);
    await act(async () => buttons("Accept")[0]!.click());
    expect(settle).toHaveBeenLastCalledWith(skill.id, { createdAt, use: true, change: { index: 0, of: 2, version: 2 } });
    expect([...el.querySelectorAll("ins")].map(i => i.textContent)).toEqual(["Try green."]);
    expect(buttons("Accept all")).toEqual([]);
    await act(async () => buttons("Reject")[0]!.click());
    expect(settle).toHaveBeenLastCalledWith(skill.id, { createdAt, use: false, change: { index: 0, of: 1, version: 3 } });
    expect(el.querySelector<HTMLTextAreaElement>('[aria-label="Skill markdown"]')!.value).toContain("Cut loose.\n\nMiddle.\n\nUse blue.");
    expect(el.textContent).not.toContain("Also changed on MacBook Pro");
  } finally {
    await act(async () => root.unmount());
    el.remove();
    router.dispose();
    useSkillsStore.setState(useSkillsStore.getInitialState());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it.each(["\n", "\r\n"])("says unsaved only while the page differs from what was loaded (line endings %j)", async (lineEnding) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const db = buildDb();
  const bundled = db.skills[0]!;
  const skill = { ...bundled, content: bundled.content.replace(/\r?\n/g, lineEnding) };
  vi.spyOn(api, "skill").mockImplementation(async () => ({ skill, versions: db.skillVersions[skill.id] ?? [] }));
  const el = document.createElement("div");
  document.body.append(el);
  const root = createRoot(el);
  const router = createMemoryRouter([{ path: "/settings/skills/:skillId", element: <SkillEditorPage /> }, { path: "/settings/skills", element: <p>Skill library</p> }],
    { initialEntries: [`/settings/skills/${skill.id}`] });
  const button = (text: string) => [...el.querySelectorAll("button")].find(b => b.textContent?.trim() === text)!;
  const type = (field: HTMLInputElement | HTMLTextAreaElement, value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const unsaved = () => [...el.querySelectorAll(".chip")].some(chip => chip.textContent === "Unsaved");
  const draft = () => localStorage.getItem(`scarlet.skillDraft.v1/${skill.id}`);
  try {
    await act(async () => root.render(<RouterProvider router={router} />));
    const name = el.querySelector<HTMLInputElement>("#sk-name")!;
    const body = el.querySelector<HTMLTextAreaElement>('[aria-label="Skill markdown"]')!;
    const enabled = el.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Enabled"]')!;
    expect([unsaved(), button("Save").disabled, draft()]).toEqual([false, true, null]);
    // A letter typed in the name is unsaved, and kept in case Scarlet quits.
    await type(name, `${skill.name}x`);
    expect([unsaved(), button("Save").disabled]).toEqual([true, false]);
    expect(draft()).toContain(`${skill.name}x`);
    // Deleted again, the page is as it was loaded: no chip, nothing to save and no draft to restore.
    await type(name, skill.name);
    expect([unsaved(), button("Save").disabled, draft()]).toEqual([false, true, null]);
    // The instructions and the switch the same.
    await type(body, `${body.value}\nNever cut laughter.`);
    await act(async () => enabled.click());
    expect(unsaved()).toBe(true);
    await type(body, body.value.replace("\nNever cut laughter.", ""));
    expect(unsaved()).toBe(true);
    await act(async () => enabled.click());
    expect([unsaved(), button("Save").disabled, draft()]).toEqual([false, true, null]);
    // Leaving doesn't ask about a change that isn't there.
    await act(async () => button("← Skills").click());
    expect(el.querySelector("dialog")).toBeNull();
    expect(el.textContent).toBe("Skill library");
  } finally {
    await act(async () => root.unmount());
    el.remove();
    router.dispose();
    localStorage.clear();
    useSkillsStore.setState(useSkillsStore.getInitialState());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("sends the editor's words to the chosen model and shows the revision it saved", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  const previousHosts = useHostsStore.getState().hosts;
  const previousAgent = useUiStore.getState().agent;
  const savedAgent = localStorage.getItem("scarlet.agent");
  const db = buildDb();
  let skill = db.skills[0]!;
  let versions = db.skillVersions[skill.id] ?? [];
  const host = db.hosts.find(h => h.online)!;
  useHostsStore.setState({ hosts: [host] });
  useUiStore.setState({ agent: { agent: "codex", model: "gpt-6.1-sol" } });
  let task = { ...db.tasks[0]!, id: "task_skill", kind: "skill_edit" as const, state: "queued" as const, instruction: "Never cut laughter.", context: { skillId: skill.id }, summary: null, question: null };
  // An earlier request is already in the conversation.
  const earlier = { ...task, id: "task_earlier", state: "done" as const, instruction: "Keep the cold open.", summary: "Added a rule for the cold open." };
  vi.spyOn(api, "skill").mockImplementation(async () => ({ skill, versions, edits: task.state === "queued" ? [earlier] : [earlier, task] }));
  const editSkill = vi.spyOn(api, "editSkill").mockImplementation(async () => ({ task }));
  vi.spyOn(api, "task").mockImplementation(async () => ({ task, events: [] }));
  const el = document.createElement("div");
  document.body.append(el);
  const root = createRoot(el);
  const router = createMemoryRouter([{ path: "/settings/skills/:skillId", element: <SkillEditorPage /> }], { initialEntries: [`/settings/skills/${skill.id}`] });
  try {
    await act(async () => root.render(<RouterProvider router={router} />));
    const picker = el.querySelector<HTMLButtonElement>('.skill-editor-toolbar button[aria-label="Choose model"]')!;
    expect(picker.textContent?.trim()).toBe("");
    expect(picker.querySelector("svg")).not.toBeNull();
    expect(picker.title).toContain("gpt-6.1-sol");
    await act(() => picker.click());
    const model = "gpt-6-astra";
    const option = el.querySelector<HTMLButtonElement>(`[role="radio"][aria-label="Codex · ${model}"]`)!;
    await act(() => option.click());
    expect(picker.title).toContain(model);
    option.focus();
    await act(() => option.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
    expect(router.state.location.pathname).toBe(`/settings/skills/${skill.id}`);
    expect(el.querySelector('[aria-label="Model selector"]')).toBeNull();
    expect(document.activeElement).toBe(picker);

    const box = el.querySelector<HTMLTextAreaElement>(".skill-chat textarea")!;
    const body = el.querySelector<HTMLTextAreaElement>('[aria-label="Skill markdown"]')!;
    expect(box.placeholder).toBe("Tell Scarlet what to change…");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, "Never cut laughter.");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    expect(editSkill).toHaveBeenCalledWith(skill.id, expect.objectContaining({ prompt: "Never cut laughter.", agent: "codex", model }));
    // While Scarlet works the request is over the box, and the skill can't be changed under it.
    // The conversation is the left column, with the name and description over the instructions.
    expect(el.querySelector(".skill-chat")!.compareDocumentPosition(el.querySelector(".skill-details")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // The name is edited in the toolbar, and one line over its field says what the description is for.
    expect(el.querySelector(".skill-editor-toolbar #sk-name")).not.toBeNull();
    expect(el.querySelector('.skill-details label[for="sk-desc"]')!.textContent).toBe("When to use it");
    expect(el.querySelector<HTMLTextAreaElement>(".skill-details #sk-desc")!.value).toBe(skill.description);
    expect(el.querySelector(".skill-details")!.textContent).not.toContain("Agents use it");
    expect([...el.querySelectorAll(".skill-chat .unit-msg p")].map(p => p.textContent)).toEqual(["Keep the cold open.", "Never cut laughter."]);
    expect(el.querySelector('.skill-chat [role="status"]')!.textContent).toBe("Revising the skill…");
    expect(box.value).toBe("");
    expect(box.disabled).toBe(true);
    expect(body.readOnly).toBe(true);
    // Scarlet saves its revision as the next version and says what it changed.
    const content = `${skill.content.trimEnd()}\n\nNever cut laughter.\n`;
    skill = { ...skill, content, version: skill.version + 1 };
    versions = [...versions, { version: skill.version, content }];
    task = { ...task, state: "done" as never, summary: "Added a rule to keep laughter." as never, resultSkillId: skill.id } as typeof task;
    await act(async () => { await vi.advanceTimersByTimeAsync(1100); });
    expect([...el.querySelectorAll(".skill-chat .req-say")].map(p => p.textContent)).toEqual(["Added a rule for the cold open.", "Added a rule to keep laughter."]);
    expect(el.querySelector('.skill-chat [role="status"]')).toBeNull();
    // The version Scarlet saved opens as the history shows it, with what it changed marked, and the message box
    // still takes the next request.
    const changes = el.querySelector(`[aria-label="Skill markdown, v${skill.version}"]`)!;
    expect([...changes.querySelectorAll("ins")].map(i => i.textContent).filter(Boolean)).toEqual(["Never cut laughter."]);
    expect(el.querySelector(".skill-instructions-head")!.textContent).toContain(`v${skill.version}`);
    expect(box.disabled).toBe(false);
    // Done goes back to the skill to edit, as it does from the history.
    await act(async () => [...el.querySelectorAll("button")].find(b => b.textContent === "Done")!.click());
    const edited = el.querySelector<HTMLTextAreaElement>('[aria-label="Skill markdown"]')!;
    expect(edited.value).toContain("Never cut laughter.");
    expect(edited.readOnly).toBe(false);
    expect(box.disabled).toBe(false);
    // The history leads with the version Scarlet saved, as the skill stands now.
    await act(async () => el.querySelector<HTMLButtonElement>('[aria-label="Version history"]')!.click());
    expect(document.querySelector('[role="option"]')!.textContent).toMatch(new RegExp(`v${skill.version}Now$`));
  } finally {
    await act(async () => root.unmount());
    el.remove();
    router.dispose();
    useSkillsStore.setState(useSkillsStore.getInitialState());
    useHostsStore.setState({ hosts: previousHosts });
    useUiStore.setState({ agent: previousAgent });
    if (savedAgent === null) localStorage.removeItem("scarlet.agent");
    else localStorage.setItem("scarlet.agent", savedAgent);
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("gives a skill that can't be read the way back to the library, and reads it again on Retry", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const db = buildDb();
  const skill = db.skills[0]!;
  const read = vi.spyOn(api, "skill").mockRejectedValueOnce(new Error("Engine unreachable"))
    .mockImplementation(async () => ({ skill, versions: db.skillVersions[skill.id] ?? [] }));
  const el = document.createElement("div");
  document.body.append(el);
  const root = createRoot(el);
  const router = createMemoryRouter([{ path: "/settings/skills/:skillId", element: <SkillEditorPage /> }, { path: "/settings/skills", element: <p>Skill library</p> }],
    { initialEntries: [`/settings/skills/${skill.id}`] });
  const button = (text: string) => [...el.querySelectorAll("button")].find(b => b.textContent?.trim() === text)!;
  try {
    await act(async () => root.render(<RouterProvider router={router} />));
    expect(el.querySelector('[role="alert"]')?.textContent).toContain("Engine unreachable");
    expect(button("← Skills")).toBeTruthy();
    // Retry reads the skill again in place and the failure leaves the page.
    await act(async () => button("Retry").click());
    expect(read).toHaveBeenCalledTimes(2);
    expect(el.querySelector('[role="alert"]')).toBeNull();
    expect(el.querySelector<HTMLInputElement>("#sk-name")!.value).toBe(skill.name);
    await act(async () => button("← Skills").click());
    expect(el.textContent).toBe("Skill library");
  } finally {
    await act(async () => root.unmount());
    el.remove();
    router.dispose();
    useSkillsStore.setState(useSkillsStore.getInitialState());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("keeps the way back, on a row that moves the window, while a skill is still being read, and in a project's dialog doesn't move the window", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const db = buildDb();
  const skill = db.skills[0]!;
  let arrive!: () => void;
  vi.spyOn(api, "skill").mockImplementation(() => new Promise(resolve => { arrive = () => resolve({ skill, versions: [] }); }));
  const el = document.createElement("div");
  document.body.append(el);
  const root = createRoot(el);
  const router = createMemoryRouter([{ path: "/settings/skills/:skillId", element: <SkillEditorPage /> }, { path: "/settings/skills", element: <p>Skill library</p> }],
    { initialEntries: [`/settings/skills/${skill.id}`] });
  const toolbar = () => el.querySelector<HTMLElement>(".skill-editor-toolbar")!;
  try {
    await act(async () => root.render(<RouterProvider router={router} />));
    expect(el.textContent).toContain("Loading skill…");
    expect(toolbar().getAttribute("data-tauri-drag-region")).toBe("deep");
    expect(toolbar().querySelector("button")!.textContent?.trim()).toBe("← Skills");
    await act(async () => arrive());
    expect(toolbar().getAttribute("data-tauri-drag-region")).toBe("deep");
    // Create a skill, inside a project, is a dialog: its top row is not the window's, and doesn't move it.
    await act(async () => root.render(<RouterProvider router={createMemoryRouter(
      [{ path: "*", element: <SkillEditorPage onReturnToEdit={() => {}} /> }], { initialEntries: ["/projects/p/skills/new"] })} />));
    expect(toolbar().hasAttribute("data-tauri-drag-region")).toBe(false);
    expect(toolbar().querySelector("button")!.textContent?.trim()).toBe("← Back to edit");
  } finally {
    await act(async () => root.unmount());
    el.remove();
    router.dispose();
    useSkillsStore.setState(useSkillsStore.getInitialState());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("says why a request in the chat failed in plain words, never a host's raw line", () => {
  expect(chatFailure("stalled: no output for 1 minute")).toBe("Scarlet went quiet for 1 minute, so it was stopped.");
  expect(chatFailure("timed out after 45 minutes")).toBe("Scarlet ran out of time.");
  expect(chatFailure("claude exited with code 1: You've hit your usage limit")).toBe("You've hit your usage limit.");
  expect(chatFailure("ENOENT: no such file or directory, open '/Users/me/.scarlet/skills/a.md'")).toBe("Scarlet couldn’t finish this.");
  expect(chatFailure(undefined)).toBe("Scarlet couldn’t finish this.");
});

/** The page at an address, with the library behind it. */
async function open(path: string) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const el = document.createElement("div");
  document.body.append(el);
  const root = createRoot(el);
  const page = <SkillEditorPage />;
  const router = createMemoryRouter([{ path: "/settings/skills/new", element: page }, { path: "/settings/skills/:skillId", element: page }, { path: "/settings/skills", element: <p>Skill library</p> }],
    { initialEntries: [path] });
  await act(async () => root.render(<RouterProvider router={router} />));
  /** Scarlet quits with the page as it is: what it kept on this computer is still there for the next visit. */
  const quit = async () => {
    await act(async () => root.unmount());
    el.remove();
    router.dispose();
    document.body.replaceChildren();
  };
  const close = async () => {
    await quit();
    localStorage.clear();
    useSkillsStore.setState(useSkillsStore.getInitialState());
    useHostsStore.setState(useHostsStore.getInitialState());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  };
  return { el, router, quit, close };
}

const write = async (field: HTMLInputElement | HTMLTextAreaElement, text: string) => act(async () => {
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, text);
  field.dispatchEvent(new Event("input", { bubbles: true }));
});
const named = (el: Element, text: string) => [...el.querySelectorAll("button")].find(b => b.textContent?.trim() === text);
const markdown = (el: Element) => el.querySelector<HTMLTextAreaElement>('[aria-label="Skill markdown"]')!;

it("replaces the active match or every match in the draft", async () => {
  let skill = {
    ...buildDb().skills[0]!,
    id: "skill-replace-test",
    description: "cut [here]",
    content: "First CUT [HERE].\r\nThen cut [here].\r\nLast Cut [here].\r\nLeave the cut here.",
  };
  vi.spyOn(api, "skill").mockImplementation(async () => ({ skill, versions: [] }));
  const update = vi.spyOn(api, "updateSkill").mockImplementation(async (_id, input) => {
    skill = { ...skill, content: input.content ?? skill.content };
    return { skill };
  });
  vi.spyOn(api, "skills").mockResolvedValue({ skills: [] });
  const view = await open(`/settings/skills/${skill.id}`);
  const { el } = view;
  const button = (label: string) => el.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`) ?? named(el, label)!;
  const click = (label: string) => act(() => button(label).click());
  const replacement = () => el.querySelector<HTMLInputElement>('input[aria-label="Replace with"]');
  const replacementIsHidden = () => !replacement() || !!replacement()?.closest("[hidden]");
  const search = () => el.querySelector<HTMLInputElement>('input[aria-label="Find in skill"]')!;
  try {
    const editor = markdown(el);
    expect(button("Save").disabled).toBe(true);
    await act(() => editor.dispatchEvent(new KeyboardEvent("keydown", { key: "f", metaKey: true, bubbles: true, cancelable: true })));
    expect(document.activeElement).toBe(search());
    expect(button("Show replace").getAttribute("aria-expanded")).toBe("false");
    expect(replacementIsHidden()).toBe(true);
    await click("Show replace");
    expect(replacementIsHidden()).toBe(false);
    await write(search(), "cut [here]");
    await write(replacement()!, "$& beat");
    await click("Next match");
    await click("Replace");
    const oneChanged = "First CUT [HERE].\nThen $& beat.\nLast Cut [here].\nLeave the cut here.";
    expect(editor.value).toBe(oneChanged);
    expect(el.querySelector("mark[data-active]")?.textContent).toBe("Cut [here]");
    await click("Replace all");
    const final = "First $& beat.\nThen $& beat.\nLast $& beat.\nLeave the cut here.";
    expect(editor.value).toBe(final);
    expect(button("Replace all").disabled).toBe(true);
    await click("Undo");
    expect(editor.value).toBe(oneChanged);
    await click("Replace all");
    expect(editor.value).toBe(final);
    expect(button("Save").disabled).toBe(false);
    expect(update).not.toHaveBeenCalled();
    await act(() => search().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
    expect(view.router.state.location.pathname).toBe(`/settings/skills/${skill.id}`);
    await click("Find in skill");
    expect(button("Show replace").getAttribute("aria-expanded")).toBe("false");
    expect(replacementIsHidden()).toBe(true);
    await click("Save");
    expect(update).toHaveBeenCalledExactlyOnceWith(skill.id, expect.objectContaining({
      content: expect.stringContaining(final.replace(/\n/g, "\r\n")),
      description: "cut [here]",
    }));
    expect(button("Save").disabled).toBe(true);
  } finally { await view.close(); }
});

it("opens Find with Ctrl+F on a keyboard that types another alphabet", async () => {
  const skill = buildDb().skills[0]!;
  vi.spyOn(api, "skill").mockResolvedValue({ skill, versions: [] });
  const view = await open(`/settings/skills/${skill.id}`);
  try {
    await act(() => markdown(view.el).dispatchEvent(new KeyboardEvent("keydown", { key: "а", code: "KeyF", ctrlKey: true, bubbles: true, cancelable: true })));
    const field = view.el.querySelector('input[aria-label="Find in skill"]');
    expect(field).not.toBeNull();
    expect(document.activeElement).toBe(field);
  } finally { await view.close(); }
});

it("lists what each version changed, newest first, and shows a picked one with its changes until Done", async () => {
  const db = buildDb();
  const skill = db.skills.find(s => s.version === 2)!;
  const versions = db.skillVersions[skill.id]!;
  vi.spyOn(api, "skill").mockImplementation(async () => ({ skill, versions }));
  const view = await open(`/settings/skills/${skill.id}`);
  const { el } = view;
  const picker = () => el.querySelector<HTMLButtonElement>('[aria-label="Version history"]')!;
  const choices = () => [...document.querySelectorAll<HTMLElement>('[role="option"]')];
  const pick = async (i: number) => { await act(async () => picker().click()); await act(async () => choices()[i]!.click()); };
  const said = () => el.querySelector(".skill-version-said")?.textContent;
  try {
    // Closed, the picker is the history. Open, each version says what it changed, who saved it and when, by day.
    expect(picker().textContent).toBe("History");
    await act(async () => picker().click());
    expect(choices()).toHaveLength(2);
    expect(choices()[0]!.textContent).toMatch(/^Changed the openingScarlet · .+ · v2Now$/);
    expect(choices()[1]!.textContent).toMatch(/^First versionDemo Editor · .+ · v1$/);
    expect(document.querySelectorAll(".preference-group").length).toBeGreaterThan(0);
    // While the skill is being edited, no version is picked.
    expect(choices().some(c => c.getAttribute("aria-selected") === "true")).toBe(false);
    await act(async () => picker().click());
    // An older one reads as it was, with the way to put it back, and can't be edited.
    await pick(1);
    expect(markdown(el)).toBeNull();
    expect(el.querySelector('[aria-label="Skill markdown, v1"]')!.textContent).toContain("(v1)");
    expect(said()).toMatch(/^v1, the first version/);
    expect(named(el, "Restore v1")).toBeDefined();
    await act(() => el.querySelector<HTMLButtonElement>('button[aria-label="Find in skill"]')!.click());
    const find = el.querySelector<HTMLInputElement>('input[aria-label="Find in skill"]')!;
    await write(find, "(v1)");
    expect(find.closest('[role="search"]')?.querySelector('[role="status"]')?.textContent).toBe("1 of 1");
    expect(el.querySelector('button[aria-label="Show replace"], button[aria-label="Hide replace"]')).toBeNull();
    // The newest shows what it changed from the one before, with the way to undo it.
    await pick(0);
    expect(said()).toMatch(/^What Scarlet changed in v2/);
    expect(el.querySelector('[aria-label="Skill markdown, v2"] [data-changed] del')!.textContent).toContain("(v1)");
    expect(named(el, "Undo this change")).toBeDefined();
    expect(named(el, "Restore v2")).toBeUndefined();
    // Done goes back to editing the skill as it stands.
    await act(async () => named(el, "Done")!.click());
    expect(markdown(el).readOnly).toBe(false);
    expect(said()).toBeUndefined();
  } finally {
    await view.close();
  }
});

it.each(["", 'description: ""\n'])("restores a version with a blank description (%j)", async olderDescription => {
  const db = buildDb();
  const original = db.skills.find(s => s.version === 2)!;
  const description = "When there is a longer pause.";
  const skill = { ...original, description, content: `---\nname: ${original.name}\ndescription: ${description}\n---\nCurrent instructions.\n` };
  const versions = db.skillVersions[skill.id]!.map(version => ({
    ...version, content: version.version === 2 ? skill.content : `---\nname: ${skill.name}\n${olderDescription}---\nOriginal instructions.\n`,
  }));
  vi.spyOn(api, "skill").mockResolvedValue({ skill, versions });
  const update = vi.spyOn(api, "updateSkill").mockResolvedValue({ skill });
  const view = await open(`/settings/skills/${skill.id}`);
  const { el } = view;
  try {
    expect(el.querySelector<HTMLTextAreaElement>("#sk-desc")!.value).toBe(description);
    await act(async () => el.querySelector<HTMLButtonElement>('[aria-label="Version history"]')!.click());
    await act(async () => [...document.querySelectorAll<HTMLElement>('[role="option"]')][1]!.click());
    await act(async () => named(el, "Restore v1")!.click());
    expect(markdown(el).value).toContain("Original instructions.");
    expect(el.querySelector<HTMLTextAreaElement>("#sk-desc")!.value).toBe("");
    await act(async () => named(el, "Save")!.click());
    expect(update).toHaveBeenCalledExactlyOnceWith(skill.id, expect.objectContaining({
      description: "", content: expect.stringContaining("Original instructions."),
    }));
  } finally {
    await view.close();
  }
});

it("lists the latest eight versions until the older ones are asked for", async () => {
  const db = buildDb();
  const first = db.skills.find(s => s.version === 2)!;
  const versions = Array.from({ length: 12 }, (_, i) => ({ version: i + 1, content: `${first.content}\n${i}`, note: `Change ${i + 1}`,
    author: { type: "human" as const, id: "usr_other", name: "Sam" }, createdAt: new Date(Date.now() - (12 - i) * 3_600_000).toISOString() }));
  const skill = { ...first, version: 12, content: versions.at(-1)!.content };
  vi.spyOn(api, "skill").mockImplementation(async () => ({ skill, versions }));
  const view = await open(`/settings/skills/${skill.id}`);
  const choices = () => [...document.querySelectorAll<HTMLElement>('[role="option"]')];
  try {
    await act(async () => view.el.querySelector<HTMLButtonElement>('[aria-label="Version history"]')!.click());
    expect(choices()).toHaveLength(9);
    expect(choices().at(-1)!.textContent).toBe("Show 4 older versions");
    await act(async () => choices().at(-1)!.click());
    // The rest join the list, which stays open.
    expect(choices()).toHaveLength(12);
    expect(choices().at(-1)!.textContent).toMatch(/^Change 1Sam · /);
  } finally {
    await view.close();
  }
});

it("has no version history on a skill with one version", async () => {
  const db = buildDb();
  const skill = db.skills.find(s => s.version === 1)!;
  vi.spyOn(api, "skill").mockImplementation(async () => ({ skill, versions: db.skillVersions[skill.id]! }));
  const view = await open(`/settings/skills/${skill.id}`);
  try {
    expect(view.el.querySelector<HTMLInputElement>("#sk-name")!.value).toBe(skill.name);
    expect(view.el.querySelector('[aria-label="Version history"]')).toBeNull();
  } finally {
    await view.close();
  }
});

/** A skill at v2 with unsaved edits, left by quitting. Returns how Scarlet saves it again as the next version, as an approved Learning does. */
async function leaveUnsaved() {
  const db = buildDb();
  let skill = db.skills.find(s => s.version === 2)!;
  let versions = db.skillVersions[skill.id]!;
  vi.spyOn(api, "skill").mockImplementation(async () => ({ skill, versions }));
  const first = await open(`/settings/skills/${skill.id}`);
  const saved = markdown(first.el).value;
  await write(markdown(first.el), `${saved}\nMy unsaved line.\n`);
  await first.quit();
  const learn = () => {
    const content = `${skill.content.trimEnd()}\n\nKeep a laugh in.\n`;
    skill = { ...skill, content, version: skill.version + 1 };
    versions = [...versions, { version: skill.version, content }];
  };
  return { path: `/settings/skills/${skill.id}`, saved, learn, id: skill.id };
}

it("puts unsaved edits back on the page when the skill is still the version they were made on", async () => {
  const left = await leaveUnsaved();
  const view = await open(left.path);
  try {
    expect(markdown(view.el).value).toContain("My unsaved line.");
    expect(view.el.querySelector(".skill-editor-toolbar .chip")?.textContent?.toLowerCase()).toBe("unsaved");
    expect(view.el.querySelector(".skill-kept")).toBeNull();
    expect(named(view.el, "Save")!.disabled).toBe(false);
  } finally {
    await view.close();
  }
});

it("shows the skill as saved when it has moved past unsaved edits, and brings them back only when asked", async () => {
  const left = await leaveUnsaved();
  left.learn();
  const update = vi.spyOn(api, "updateSkill").mockImplementation(async (_id, body) => ({ skill: { ...buildDb().skills.find(s => s.id === left.id)!, ...body, version: 4 } as never }));
  const view = await open(left.path);
  const { el } = view;
  try {
    // The page shows v3 as saved, with the rule the editor approved, and nothing to save.
    expect(markdown(el).value).toContain("Keep a laugh in.");
    expect(markdown(el).value).not.toContain("My unsaved line.");
    expect(el.querySelector(".skill-editor-toolbar .chip")).toBeNull();
    expect(named(el, "Save")!.disabled).toBe(true);
    // One line over the instructions says the edits are from before that version, with its two actions.
    const line = el.querySelector(".skill-kept")!;
    expect(line.textContent).toBe("You have unsaved changes from before v3.Bring them backDiscard");
    expect([...line.querySelectorAll("button")].map(b => b.className)).toEqual(["simple-link", "simple-link"]);
    // Asked for, they are on the page again as unsaved changes, and saving them is the editor's own doing.
    await act(async () => named(el, "Bring them back")!.click());
    expect(markdown(el).value).toContain("My unsaved line.");
    expect(markdown(el).value).not.toContain("Keep a laugh in.");
    expect(el.querySelector(".skill-kept")).toBeNull();
    expect(el.querySelector(".skill-editor-toolbar .chip")).not.toBeNull();
    await act(async () => named(el, "Save")!.click());
    expect(update).toHaveBeenCalledWith(left.id, expect.objectContaining({ content: expect.stringContaining("My unsaved line.") }));
  } finally {
    await view.close();
  }
});

it("sets aside what is unsaved on the page when earlier edits are brought back, and offers it in the same line", async () => {
  const left = await leaveUnsaved();
  left.learn();
  let view = await open(left.path);
  const name = () => view.el.querySelector<HTMLInputElement>("#sk-name")!;
  const line = () => view.el.querySelector(".skill-kept")?.textContent;
  try {
    // On v3, with the earlier edits still waiting, a line is typed and the skill renamed.
    const was = name().value;
    await write(markdown(view.el), `${markdown(view.el).value}\nA newer line.\n`);
    await write(name(), "renamed-skill");
    await act(async () => named(view.el, "Bring them back")!.click());
    // The earlier edits are on the page. What was there waits in their place, and the line says so.
    expect(markdown(view.el).value).toContain("My unsaved line.");
    expect(markdown(view.el).value).not.toContain("A newer line.");
    expect(name().value).toBe(was);
    expect(line()).toBe("You have unsaved changes set aside.Bring them backDiscard");
    // Both are there on the next visit, and the same link brings back what was set aside.
    await view.quit();
    view = await open(left.path);
    expect(markdown(view.el).value).toContain("My unsaved line.");
    expect(line()).toBe("You have unsaved changes set aside.Bring them backDiscard");
    await act(async () => named(view.el, "Bring them back")!.click());
    expect(markdown(view.el).value).toContain("A newer line.");
    expect(markdown(view.el).value).toContain("Keep a laugh in.");
    expect(markdown(view.el).value).not.toContain("My unsaved line.");
    expect(name().value).toBe("renamed-skill");
    // Only Discard lets a set go.
    expect(line()).toBe("You have unsaved changes set aside.Bring them backDiscard");
    await act(async () => named(view.el, "Discard")!.click());
    expect(line()).toBeUndefined();
    expect(markdown(view.el).value).toContain("A newer line.");
  } finally {
    await view.close();
  }
});

it("keeps each set of unsaved edits the skill moves past, and offers the latest first", async () => {
  const left = await leaveUnsaved();
  left.learn();
  let view = await open(left.path);
  const line = () => view.el.querySelector(".skill-kept")?.textContent;
  try {
    // A line typed on v3 is left by quitting while the edits from before v3 still wait. Then the skill is saved again, as v4.
    await write(markdown(view.el), `${markdown(view.el).value}\nA newer line.\n`);
    await view.quit();
    left.learn();
    view = await open(left.path);
    expect(markdown(view.el).value).not.toContain("A newer line.");
    expect(view.el.querySelector(".skill-editor-toolbar .chip")).toBeNull();
    expect(line()).toBe("You have unsaved changes from before v4.Bring them backDiscard");
    // The latest set comes back first, and the line then offers the one before it.
    await act(async () => named(view.el, "Bring them back")!.click());
    expect(markdown(view.el).value).toContain("A newer line.");
    expect(line()).toBe("You have unsaved changes from before v4.Bring them backDiscard");
    await view.quit();
    view = await open(left.path);
    await act(async () => named(view.el, "Discard")!.click());
    expect(line()).toBeUndefined();
    expect(markdown(view.el).value).toContain("A newer line.");
    expect(markdown(view.el).value).not.toContain("My unsaved line.");
  } finally {
    await view.close();
  }
});

it("keeps edits from before the saved version until they are discarded, whatever is typed meanwhile", async () => {
  const left = await leaveUnsaved();
  left.learn();
  let view = await open(left.path);
  try {
    // Leaving them alone keeps them: the line is there on the next visit too.
    await view.quit();
    view = await open(left.path);
    expect(view.el.querySelector(".skill-kept")).not.toBeNull();
    // New edits typed on the saved skill don't take their place.
    await write(markdown(view.el), `${markdown(view.el).value}\nA newer line.\n`);
    await view.quit();
    view = await open(left.path);
    expect(markdown(view.el).value).toContain("A newer line.");
    expect(markdown(view.el).value).toContain("Keep a laugh in.");
    expect(view.el.querySelector(".skill-kept")?.textContent).toContain("from before v3");
    // Discard lets them go and leaves the page as it is.
    await act(async () => named(view.el, "Discard")!.click());
    expect(view.el.querySelector(".skill-kept")).toBeNull();
    expect(markdown(view.el).value).toContain("A newer line.");
    await view.quit();
    view = await open(left.path);
    expect(view.el.querySelector(".skill-kept")).toBeNull();
    expect(markdown(view.el).value).toContain("A newer line.");
  } finally {
    await view.close();
  }
});

/** A skill at v2, saved as the engine saves: a whole save made on an earlier version is refused. `put` is a save from elsewhere, as a request in a project makes. */
function savedSkill() {
  const text = (rules: string, more = "runs: dialogue-pass\n") => `---\nname: podcast\ndescription: How I cut\n${more}---\n\n${rules}\n`;
  let skill: Skill = { ...buildDb().skills[0]!, id: "skl_podcast", name: "podcast", description: "How I cut", content: text("Cut long pauses.", ""), version: 1, favorite: undefined };
  let versions: SkillVersion[] = [{ version: 1, content: skill.content }];
  const put = (content: string) => {
    skill = { ...skill, content, version: skill.version + 1 };
    versions = [...versions, { version: skill.version, content }];
  };
  put(text("Cut long pauses.\nKeep every laugh."));
  vi.spyOn(api, "skill").mockImplementation(async () => ({ skill, versions }));
  const update = vi.spyOn(api, "updateSkill").mockImplementation(async (_id, { baseVersion, ...body }) => {
    if (body.content !== undefined && body.content !== skill.content) {
      if (baseVersion !== undefined && baseVersion !== skill.version) throw new ScarletApiError(409, "skill_changed", "This skill changed.");
      put(body.content);
    }
    skill = { ...skill, ...body };
    return { skill };
  });
  return { path: `/settings/skills/${skill.id}`, put: (rules: string, conflicts?: Skill["conflicts"]) => { put(text(rules)); skill = { ...skill, conflicts }; }, update, now: () => skill };
}
const keptLine = (el: Element) => el.querySelector(".skill-kept")?.textContent;

it("saves nothing over a version the page hasn't shown, and sets what was typed aside to bring back", async () => {
  const saved = savedSkill();
  const view = await open(saved.path);
  const { el } = view;
  try {
    // Scarlet saves a rule into the skill while its page is open. Pressing the star changes nothing about what the page shows.
    saved.put("Cut long pauses.\nKeep every laugh.\nNever cut the sponsor read.");
    await act(async () => el.querySelector<HTMLElement>('[aria-label="Favorite skill"]')!.click());
    await write(markdown(el), `${markdown(el).value}My unsaved line.\n`);
    // Another line is typed while the save is on its way.
    let answer!: () => void;
    const answered = new Promise<void>(resolve => { answer = resolve; });
    const engine = saved.update.getMockImplementation()!;
    saved.update.mockImplementationOnce(async (...asked) => { await answered; return engine(...asked); });
    await act(async () => named(el, "Save")!.click());
    await write(markdown(el), `${markdown(el).value}And one more.\n`);
    await act(async () => answer());
    expect(saved.now()).toMatchObject({ version: 3, content: expect.stringContaining("Never cut the sponsor read.") });
    // The page shows the skill as it was saved, with nothing to save, and the line offers what was typed.
    expect(markdown(el).value).toBe("\nCut long pauses.\nKeep every laugh.\nNever cut the sponsor read.\n");
    expect(el.querySelector(".skill-editor-toolbar .chip")).toBeNull();
    expect(keptLine(el)).toBe("You have unsaved changes from before v3.Bring them backDiscard");
    // Brought back, it is the editor's own doing that they take v3's place.
    await act(async () => named(el, "Bring them back")!.click());
    expect(markdown(el).value).toBe("\nCut long pauses.\nKeep every laugh.\nMy unsaved line.\nAnd one more.\n");
    await act(async () => named(el, "Save")!.click());
    expect(saved.now()).toMatchObject({ version: 4, content: expect.stringContaining("My unsaved line.\nAnd one more.") });
    expect(keptLine(el)).toBeUndefined();
  } finally {
    await view.close();
  }
});

it("offers what was typed beside a question another computer's version brings with it", async () => {
  const saved = savedSkill();
  const view = await open(saved.path);
  const { el } = view;
  const lines = () => [...el.querySelectorAll(".skill-kept")].map(line => line.textContent);
  try {
    await write(markdown(el), `${markdown(el).value}My unsaved line.\n`);
    // The laptop's edit of a line this computer changed too arrives, as putting the two together leaves it.
    saved.put("Cut long pauses.\nKeep every laugh.\nEnd on the logo.", [{ computer: "MacBook Pro", createdAt: "2026-12-14T10:00:00.000Z",
      content: "---\nname: podcast\ndescription: How I cut\nruns: dialogue-pass\n---\n\nCut every pause.\nKeep every laugh.\nEnd on the logo.\n" }]);
    await act(async () => named(el, "Save")!.click());
    expect(saved.now().version).toBe(3);
    expect(markdown(el).value).not.toContain("My unsaved line.");
    expect(lines()).toEqual(["Also changed on MacBook Pro, in the same place.Compare", "You have unsaved changes from before v3.Bring them backDiscard"]);
    await act(async () => named(el, "Bring them back")!.click());
    expect(markdown(el).value).toContain("My unsaved line.");
    expect(lines()).toEqual(["Also changed on MacBook Pro, in the same place.Compare"]);
  } finally {
    await view.close();
  }
});

it("reads a quoted summary an earlier Scarlet stored with backslashes as the header has it, and saves it so", async () => {
  const summary = 'Cut to "the point" fast', content = `---\nname: podcast\ndescription: ${JSON.stringify(summary)} \n---\n\nStart.\n`;
  let skill: Skill = { ...buildDb().skills[0]!, name: "podcast", description: 'Cut to \\"the point\\" fast', content, version: 2 };
  vi.spyOn(api, "skill").mockImplementation(async () => ({ skill, versions: [{ version: 2, content }] }));
  const update = vi.spyOn(api, "updateSkill").mockImplementation(async (_id, { baseVersion: _, ...body }) => ({ skill: skill = { ...skill, ...body } }));
  const field = (el: Element) => el.querySelector<HTMLTextAreaElement>("#sk-desc")!.value;
  const view = await open(`/settings/skills/${skill.id}`);
  expect(field(view.el)).toBe(summary);
  await write(markdown(view.el), "\nStart tight.\n");
  await act(async () => named(view.el, "Save")!.click());
  expect(update).toHaveBeenCalledWith(skill.id, expect.objectContaining({ description: summary, content: content.replace("Start.", "Start tight.") }));
  await view.quit();
  // One the editor customized apart from the header is theirs.
  skill = { ...skill, description: "My summary" };
  const again = await open(`/settings/skills/${skill.id}`);
  try {
    expect(field(again.el)).toBe("My summary");
  } finally {
    await again.close();
  }
});

it.each([
  ["in a block", "description: >-\n  Cut the pauses.\n  Keep every laugh.", ">-"],
  ["over two lines", "description: Cut the pauses.\n  Keep every laugh.", "Cut the pauses."],
])("brings back what an earlier Scarlet kept unsaved in a skill with its summary %s, and leaves the summary as it is", async (_, lines, read) => {
  const summary = "Cut the pauses. Keep every laugh.", text = (body: string) => `---\nname: podcast\n${lines}\n---\n${body}`;
  let skill: Skill = { ...buildDb().skills[0]!, name: "podcast", description: read, content: text("\nStart.\n"), version: 2 };
  const versions = [{ version: 1, content: text("\nOnce.\n") }, { version: 2, content: skill.content }];
  vi.spyOn(api, "skill").mockImplementation(async () => ({ skill, versions }));
  const update = vi.spyOn(api, "updateSkill").mockImplementation(async (_id, { baseVersion: _, ...body }) => ({ skill: skill = { ...skill, ...body } }));
  // It had read only the first line. One set of edits is for the page, and one waits beside it.
  const key = `scarlet.skillDraft.v1/${skill.id}`, path = `/settings/skills/${skill.id}`, kept = { name: "podcast", description: read, enabled: true };
  localStorage.setItem(key, JSON.stringify({ ...kept, body: "\nStart tight.\n", version: 2 }));
  localStorage.setItem(`${key}/kept`, JSON.stringify([{ ...kept, body: "\nOnce more.\n", version: 1 }]));
  const field = (el: Element) => el.querySelector<HTMLTextAreaElement>("#sk-desc")!;
  let view = await open(path);
  try {
    expect([field(view.el).value, markdown(view.el).value]).toEqual([summary, "\nStart tight.\n"]);
    await act(async () => named(view.el, "Save")!.click());
    expect(update).toHaveBeenLastCalledWith(skill.id, expect.objectContaining({ description: summary, content: text("\nStart tight.\n") }));
    await act(async () => named(view.el, "Bring them back")!.click());
    expect([field(view.el).value, markdown(view.el).value]).toEqual([summary, "\nOnce more.\n"]);
    await act(async () => named(view.el, "Save")!.click());
    expect(update).toHaveBeenLastCalledWith(skill.id, expect.objectContaining({ description: summary, content: text("\nOnce more.\n") }));
    // Cut down to its first line here, the summary is what the editor typed.
    await write(field(view.el), "Cut the pauses.");
    await view.quit();
    view = await open(path);
    expect(field(view.el).value).toBe("Cut the pauses.");
  } finally {
    await view.close();
  }
});

it("stays on the page when Save and leave finds the skill was saved again", async () => {
  const saved = savedSkill();
  const view = await open(saved.path);
  try {
    await write(markdown(view.el), `${markdown(view.el).value}My unsaved line.\n`);
    saved.put("Cut long pauses.\nNever cut the sponsor read.");
    await act(async () => view.router.navigate("/settings/skills"));
    await act(async () => named(document.body, "Save and leave")!.click());
    expect(document.querySelector("dialog[open]")).toBeNull();
    expect(saved.now().version).toBe(3);
    expect(markdown(view.el).value).toContain("Never cut the sponsor read.");
    expect(keptLine(view.el)).toBe("You have unsaved changes from before v3.Bring them backDiscard");
  } finally {
    await view.close();
  }
});

it("sets unsaved edits aside when an earlier version is restored over them or a change is undone", async () => {
  const saved = savedSkill();
  const view = await open(saved.path);
  const { el } = view;
  const history = async (version: number, press: string) => {
    await act(async () => el.querySelector<HTMLElement>('[aria-label="Version history"]')!.click());
    await act(async () => [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(o => o.textContent!.includes(`v${version}`))!.click());
    await act(async () => named(el, press)!.click());
  };
  try {
    const was = markdown(el).value;
    for (const [version, press] of [[1, "Restore v1"], [2, "Undo this change"]] as const) {
      await write(markdown(el), `${was}My unsaved line.\n`);
      await history(version, press);
      expect(markdown(el).value).toBe("\nCut long pauses.\n");
      expect(keptLine(el)).toBe("You have unsaved changes set aside.Bring them backDiscard");
      await act(async () => named(el, "Bring them back")!.click());
      expect(markdown(el).value).toBe(`${was}My unsaved line.\n`);
      await act(async () => named(el, "Discard")!.click());
      expect(keptLine(el)).toBeUndefined();
    }
    // Saved, they have the header of the skill they were typed in, not the restored version's.
    await act(async () => named(el, "Save")!.click());
    expect(saved.now().content).toBe("---\nname: podcast\ndescription: How I cut\nruns: dialogue-pass\n---\n\nCut long pauses.\nKeep every laugh.\nMy unsaved line.\n");
    // Going from one version to another with nothing typed in between leaves nothing to offer: each is in the history.
    await history(1, "Restore v1");
    await history(2, "Restore v2");
    expect(markdown(el).value).toBe(was);
    expect(keptLine(el)).toBeUndefined();
  } finally {
    await view.close();
  }
});

it("takes an answer to Scarlet's question whichever version is showing, and a new request only on the current one", async () => {
  const db = buildDb();
  const skill = db.skills.find(s => s.version === 2)!;
  const asked = { ...db.tasks[0]!, id: "task_q", kind: "skill_edit" as const, state: "waiting_for_user", instruction: "Tighten the pauses.", context: { skillId: skill.id }, summary: null,
    question: "A quarter of a second, or a third?" };
  let edits: (typeof asked)[] = [];
  vi.spyOn(api, "skill").mockImplementation(async () => ({ skill, versions: db.skillVersions[skill.id]!, edits: edits as never }));
  vi.spyOn(api, "task").mockImplementation(async () => ({ task: asked as never, events: [] }));
  const answer = vi.spyOn(api, "answerTask").mockImplementation(async () => ({ task: { ...asked, state: "running", question: null } as never }));
  const box = () => view.el.querySelector<HTMLTextAreaElement>(".skill-chat textarea")!;
  const showOlder = async () => {
    await act(async () => view.el.querySelector<HTMLElement>('[aria-label="Version history"]')!.click());
    await act(async () => [...document.querySelectorAll<HTMLElement>('[role="option"]')][1]!.click());
    expect(view.el.querySelector('[aria-label="Skill markdown, v1"]')!.textContent).toContain("(v1)");
  };
  let view = await open(`/settings/skills/${skill.id}`);
  try {
    // Scarlet revises the skill as saved, so the box takes no new request while an older version shows.
    await showOlder();
    expect(box().disabled).toBe(true);
    await view.quit();
    // A question waits. Answer goes to the box with the older version still up, and the answer to the request that asked.
    edits = [asked];
    view = await open(`/settings/skills/${skill.id}`);
    await showOlder();
    expect(box().disabled).toBe(false);
    await act(async () => named(view.el, "Answer")!.click());
    expect(document.activeElement).toBe(box());
    await write(box(), "A quarter.");
    await act(async () => box().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    expect(answer).toHaveBeenCalledWith("task_q", "A quarter.", undefined, undefined, { expectedQuestion: { question: asked.question, questionAt: asked.questionAt } });
    expect(view.el.querySelector('[aria-label="Skill markdown, v1"]')!.textContent).toContain("(v1)");
    // With the answer sent, Scarlet has the request again and the box waits.
    expect(box().disabled).toBe(true);
  } finally {
    await view.close();
  }
});

it("draws each request as a project's chat does: its words in a band with where it stands, and Scarlet's lines under it", async () => {
  const db = buildDb();
  const skill = db.skills[0]!;
  const ask = (id: string, instruction: string, over: object) => ({ ...db.tasks[0]!, id, kind: "skill_edit" as const, instruction, context: { skillId: skill.id }, summary: null, question: null, error: undefined, ...over });
  let last = ask("task_4", "Tighten the pauses.", { state: "running" });
  const edits = () => [
    ask("task_1", "Keep the cold open.", { state: "done", summary: "Added a rule for the cold open." }),
    ask("task_2", "Cut every breath.", { state: "cancelled" }),
    ask("task_3", "Be stricter about filler.", { state: "failed", error: "stalled: no output for 10 minutes" }),
    last,
  ];
  vi.spyOn(api, "skill").mockImplementation(async () => ({ skill, versions: db.skillVersions[skill.id] ?? [], edits: edits() as never }));
  vi.spyOn(api, "task").mockImplementation(async () => ({ task: last as never, events: [] }));
  const cancel = vi.spyOn(api, "cancelTask").mockImplementation(async () => ({ task: (last = { ...last, state: "cancelled" }) as never }));
  let view = await open(`/settings/skills/${skill.id}`);
  const units = () => [...view.el.querySelectorAll(".skill-chat .simple-chat > .unit")];
  try {
    // The editor's words head each request, with where it stands at their right: a word once it stopped early, nothing once done.
    expect(units().map(u => [...u.querySelector(".unit-msg")!.children].map(c => c.className))).toEqual([
      ["simple-who", "said", "unit-state"], ["simple-who", "said", "unit-state"], ["simple-who", "said", "unit-state"], ["simple-who", "said", "unit-state", "simple-link unit-stop"]]);
    expect(units().map(u => u.querySelector(".unit-msg p")!.textContent)).toEqual(["Keep the cold open.", "Cut every breath.", "Be stricter about filler.", "Tighten the pauses."]);
    expect(units().map(u => u.querySelector(".unit-state")!.textContent)).toEqual(["", "Stopped", "Couldn’t finish", ""]);
    // Words longer than two lines open in full on a click and fold on the next, as a reply does (2026-11-15: a long request
    // couldn't be read once sent). There's no button, only the pointer.
    await view.quit();
    const tooLong = vi.spyOn(Element.prototype, "scrollHeight", "get").mockReturnValue(900);
    view = await open(`/settings/skills/${skill.id}`);
    const words = () => units()[0]!.querySelector<HTMLElement>(".unit-msg > p")!;
    expect([words().className, words().getAttribute("aria-expanded"), words().title]).toEqual(["said is-clipped", "false", "Show all of it"]);
    await act(async () => words().click());
    expect([words().className, words().getAttribute("aria-expanded")]).toEqual(["said is-open", "true"]);
    await act(async () => words().click());
    expect(words().className).toBe("said is-clipped");
    tooLong.mockRestore();
    // Under the heading: Scarlet's reply, nothing for a request that was stopped, why one couldn't finish, what Scarlet is doing.
    expect(units().map(u => u.querySelector(".req")?.textContent)).toEqual(["Added a rule for the cold open.", undefined, "Scarlet went quiet for 10 minutes, so it was stopped.", "Revising the skill…"]);
    expect(units()[2]!.querySelector(".req-say")!.className).toBe("req-say is-note is-bad");
    // Stop is in the heading of the request Scarlet has, and no row under it has another.
    expect([...view.el.querySelectorAll(".skill-chat button")].filter(b => b.textContent === "Stop")).toHaveLength(1);
    await act(async () => units()[3]!.querySelector<HTMLElement>(".unit-msg > .unit-stop")!.click());
    expect(cancel).toHaveBeenCalledWith("task_4");
    expect(units()[3]!.querySelector(".unit-state")!.textContent).toBe("Stopped");
    expect(units()[3]!.querySelector(".unit-stop")).toBeNull();
    // A question is the heading's amber dot with Stop after it, the question under it and Answer, which goes to the message box.
    await view.quit();
    last = ask("task_4", "Tighten the pauses.", { state: "waiting_for_user", question: "A quarter of a second, or a third?" });
    view = await open(`/settings/skills/${skill.id}`);
    const asking = units()[3]!;
    expect(asking.querySelector(".unit-state > .unit-dot")).not.toBeNull();
    expect(asking.querySelector(".unit-msg > .unit-stop")!.textContent).toBe("Stop");
    expect(asking.querySelector(".req-say")!.textContent).toBe("A quarter of a second, or a third?Answer");
    expect(view.el.textContent).not.toContain("Needs your answer");
    const box = view.el.querySelector<HTMLTextAreaElement>(".skill-chat textarea")!;
    expect(box.placeholder).toBe("Answer Scarlet…");
    await act(async () => asking.querySelector<HTMLElement>(".req-say > .simple-link.is-warn")!.click());
    expect(document.activeElement).toBe(box);
  } finally {
    await view.close();
  }
});

it("keeps the toolbar quiet: Delete is plain beside Save, the chip says Unsaved, and the window's status ends the row", async () => {
  vi.useFakeTimers();
  useUiStore.setState({ wsStatus: "connecting" });
  const db = buildDb();
  const skill = db.skills.find(s => s.version === 2)!;
  vi.spyOn(api, "skill").mockImplementation(async () => ({ skill, versions: db.skillVersions[skill.id]! }));
  const view = await open(`/settings/skills/${skill.id}`);
  const toolbar = view.el.querySelector(".skill-editor-toolbar")!;
  try {
    // Nothing in the row is red until Delete is pointed at; its dialog still confirms in red.
    const remove = named(toolbar, "Delete")!;
    expect(remove.className).toBe("btn-quiet hover:text-bad");
    expect(toolbar.querySelector(".btn-danger")).toBeNull();
    await act(async () => remove.click());
    expect(named(document.body, "Cancel")).toBeTruthy();
    expect([...document.querySelectorAll("dialog button")].find(b => b.textContent?.trim() === "Delete")!.className).toBe("btn-danger");
    await act(async () => named(document.body, "Cancel")!.click());
    await write(markdown(view.el), `${markdown(view.el).value}\nOne more line.\n`);
    expect(toolbar.querySelector(".chip")!.textContent).toBe("Unsaved");
    // Once the connection has been down a while the window says so, after Save, where the other pages have it.
    await act(async () => { await vi.advanceTimersByTimeAsync(2600); });
    const status = toolbar.querySelector('[role="status"]')!;
    expect(status.textContent).toBe("Reconnecting to Scarlet…");
    expect(named(toolbar, "Save")!.compareDocumentPosition(status) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(toolbar.lastElementChild!.contains(status)).toBe(true);
  } finally {
    await view.close();
    useUiStore.setState(useUiStore.getInitialState());
    vi.useRealTimers();
  }
});

it("leaves only the name's line once a skill whose save failed is saved with no name", async () => {
  const db = buildDb();
  const skill = db.skills.find(s => s.version === 2)!;
  vi.spyOn(api, "skill").mockImplementation(async () => ({ skill, versions: db.skillVersions[skill.id]! }));
  vi.spyOn(api, "updateSkill").mockRejectedValue(new Error("A skill named taken-name already exists"));
  const view = await open(`/settings/skills/${skill.id}`);
  const { el } = view;
  const name = el.querySelector<HTMLInputElement>("#sk-name")!;
  const said = () => [...el.querySelectorAll('[role="alert"]')].map(a => a.textContent);
  try {
    // Why a save failed is under the skill's details.
    await write(name, "taken-name");
    await act(async () => named(el, "Save")!.click());
    expect(el.querySelector('.skill-details [role="alert"]')!.textContent).toBe("A skill named taken-name already exists");
    // Saved again with the name emptied, the page says the one thing wrong now, beside the name.
    await write(name, "");
    await act(async () => named(el, "Save")!.click());
    expect(said()).toEqual(["Name the skill"]);
  } finally {
    await view.close();
  }
});

it("says what the name needs beside the name field when a skill is created without one", async () => {
  const create = vi.spyOn(api, "createSkill");
  const view = await open("/settings/skills/new");
  const { el } = view;
  const name = el.querySelector<HTMLInputElement>("#sk-name")!;
  const said = () => [...el.querySelectorAll('[role="alert"]')].map(a => a.textContent);
  try {
    await act(async () => named(el, "Create skill")!.click());
    // One line, right after the name in the toolbar, and the cursor is in the field it is about.
    expect(said()).toEqual(["Name the skill"]);
    expect(name.nextElementSibling!.getAttribute("role")).toBe("alert");
    expect(el.querySelector('.skill-details [role="alert"]')).toBeNull();
    expect(document.activeElement).toBe(name);
    expect(create).not.toHaveBeenCalled();
    // It goes as soon as a name is typed. Any name is taken; one with nothing to make a name from says so.
    await write(name, "!!!");
    expect(said()).toEqual([]);
    await act(async () => named(el, "Create skill")!.click());
    expect(said()).toEqual(["Use letters a–z or digits in the name"]);
    await write(name, "My Skill");
    expect(said()).toEqual([]);
  } finally {
    await view.close();
  }
});

// A key press goes to whatever has focus and bubbles from there.
const esc = () => act(async () => {
  (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
});

it("goes back to the library on Esc when nothing is unsaved, and to Save while something is", async () => {
  const db = buildDb();
  const skill = db.skills.find(s => s.version === 2)!;
  vi.spyOn(api, "skill").mockImplementation(async () => ({ skill, versions: db.skillVersions[skill.id]! }));
  let view = await open(`/settings/skills/${skill.id}`);
  try {
    // The back link names the key on hover, as the one out of Settings does.
    expect(named(view.el, "← Skills")!.title).toBe("Skills (Esc)");
    expect(view.el.querySelector(".skill-editor-toolbar[data-unsaved]")).toBeNull();
    // An open version list takes the first Esc for itself.
    await act(async () => view.el.querySelector<HTMLElement>('[aria-label="Version history"]')!.click());
    expect(document.querySelector('[role="listbox"]')).not.toBeNull();
    await esc();
    expect(document.querySelector('[role="listbox"]')).toBeNull();
    expect(view.el.querySelector("#sk-name")).not.toBeNull();
    await esc();
    expect(view.el.textContent).toBe("Skill library");
    await view.quit();
    // With a change unsaved, the first Esc leaves the text field and the next goes to Save: leaving would ask about the change.
    view = await open(`/settings/skills/${skill.id}`);
    markdown(view.el).focus();
    await write(markdown(view.el), `${markdown(view.el).value}\nOne more line.\n`);
    await esc();
    expect(document.activeElement).toBe(document.body);
    await esc();
    expect(view.el.querySelector("#sk-name")).not.toBeNull();
    expect(document.activeElement).toBe(named(view.el, "Save"));
    // Save shows that the keyboard is on it, as Settings' does: the stylesheet outlines the button Esc landed on in a toolbar marked unsaved.
    expect(named(view.el, "Save")!.matches(".skill-editor-toolbar[data-unsaved] > .btn-primary[data-esc-focus]")).toBe(true);
    // The mark goes with the focus, so a click on Save shows no outline.
    await act(async () => named(view.el, "Save")!.blur());
    expect(named(view.el, "Save")!.matches("[data-esc-focus]")).toBe(false);
    await act(async () => named(view.el, "Save")!.focus());
    expect(named(view.el, "Save")!.matches("[data-esc-focus]")).toBe(false);
    await esc();
    expect(named(view.el, "Save")!.matches("[data-esc-focus]")).toBe(true);
    await esc();
    expect(view.el.querySelector("#sk-name")).not.toBeNull();
  } finally {
    await view.close();
  }
});

it("stays on the skill on Esc while a request is typed and not sent, and moves to Send", async () => {
  const db = buildDb();
  const skill = db.skills.find(s => s.version === 2)!;
  vi.spyOn(api, "skill").mockImplementation(async () => ({ skill, versions: db.skillVersions[skill.id]! }));
  const view = await open(`/settings/skills/${skill.id}`);
  const box = view.el.querySelector<HTMLTextAreaElement>(".skill-chat textarea")!;
  try {
    box.focus();
    await write(box, "Never cut laughter.");
    // The first Esc leaves the box. Going back would drop what was typed without asking, so the next goes to Send.
    await esc();
    expect(document.activeElement).toBe(document.body);
    await esc();
    expect(view.el.querySelector("#sk-name")).not.toBeNull();
    expect(document.activeElement).toBe(view.el.querySelector('.skill-chat [aria-label="Send"]'));
    // Send shows that the keyboard is on it: the stylesheet outlines the skill chat's Send as it does Save.
    expect(document.activeElement!.matches(".skill-chat .composer-send[data-esc-focus]")).toBe(true);
    await esc();
    expect(view.el.querySelector("#sk-name")).not.toBeNull();
    expect(box.value).toBe("Never cut laughter.");
    // With the box emptied there is nothing to lose, and Esc goes back.
    await write(box, "");
    await esc();
    expect(view.el.textContent).toBe("Skill library");
  } finally {
    await view.close();
  }
});

it("keeps what was typed while a save was on its way as unsaved", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const db = buildDb();
  const skill = db.skills[0]!;
  vi.spyOn(api, "skill").mockImplementation(async () => ({ skill, versions: db.skillVersions[skill.id] ?? [] }));
  let finish!: () => void;
  const update = vi.spyOn(api, "updateSkill").mockImplementation(() => new Promise(resolve => { finish = () => resolve({ skill }); }));
  const el = document.createElement("div");
  document.body.append(el);
  const root = createRoot(el);
  const router = createMemoryRouter([{ path: "/settings/skills/:skillId", element: <SkillEditorPage /> }], { initialEntries: [`/settings/skills/${skill.id}`] });
  const button = (text: string) => [...el.querySelectorAll("button")].find(b => b.textContent?.trim() === text)!;
  const type = (field: HTMLTextAreaElement, value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const unsaved = () => [...el.querySelectorAll(".chip")].some(chip => chip.textContent === "Unsaved");
  try {
    await act(async () => root.render(<RouterProvider router={router} />));
    const body = el.querySelector<HTMLTextAreaElement>('[aria-label="Skill markdown"]')!;
    await type(body, `${body.value}\nNever cut laughter.`);
    await act(async () => button("Save").click());
    expect(update).toHaveBeenCalledTimes(1);
    // The save is still out when another line is typed. It isn't in what was sent.
    await type(body, `${body.value}\nKeep the pauses.`);
    await act(async () => finish());
    expect(unsaved()).toBe(true);
    expect(button("Save").disabled).toBe(false);
    expect(localStorage.getItem(`scarlet.skillDraft.v1/${skill.id}`)).toContain("Keep the pauses.");
  } finally {
    await act(async () => root.unmount());
    el.remove();
    router.dispose();
    localStorage.clear();
    useSkillsStore.setState(useSkillsStore.getInitialState());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("keeps a new skill's fields read-only while Create is saving and restores them if it fails", async () => {
  let fail!: () => void;
  vi.spyOn(api, "createSkill").mockImplementation(() => new Promise((_resolve, reject) => {
    fail = () => reject(new Error("Engine unreachable"));
  }));
  const view = await open("/settings/skills/new");
  const { el } = view;
  const name = el.querySelector<HTMLInputElement>("#sk-name")!;
  const description = el.querySelector<HTMLTextAreaElement>("#sk-desc")!;
  const enabled = el.querySelector<HTMLButtonElement>('[aria-label="Enabled"]')!;
  try {
    await write(name, "My new skill");
    await write(markdown(el), "Never cut laughter.");
    await act(async () => named(el, "Create skill")!.click());
    expect([name.disabled, description.disabled, enabled.disabled, markdown(el).readOnly]).toEqual([true, true, true, true]);
    await act(async () => fail());
    expect([name.disabled, description.disabled, enabled.disabled, markdown(el).readOnly]).toEqual([false, false, false, false]);
    expect(markdown(el).value).toBe("Never cut laughter.");
    expect(el.textContent).toContain("Engine unreachable");
  } finally {
    await view.close();
  }
});

it("holds Restore while a skill revision runs and shows its saved words when it stops", async () => {
  const db = buildDb();
  let skill = db.skills.find(s => s.version > 1)!;
  const versions = db.skillVersions[skill.id]!;
  const task = { ...db.tasks[0]!, kind: "skill_edit" as const, state: "running" as const, context: { skillId: skill.id } };
  vi.spyOn(api, "skill").mockImplementation(async () => ({ skill, versions, edits: [task] }));
  vi.spyOn(api, "task").mockResolvedValue({ task, events: [] });
  vi.spyOn(api, "cancelTask").mockImplementation(async () => {
    skill = { ...skill, content: skill.content + "\nKeep the laugh.", version: skill.version + 1 };
    return { task: { ...task, state: "cancelled" } };
  });
  const view = await open(`/settings/skills/${skill.id}`);
  try {
    await act(async () => view.el.querySelector<HTMLButtonElement>('[aria-label="Version history"]')!.click());
    await act(async () => [...document.querySelectorAll<HTMLElement>('[role="option"]')].at(-1)!.click());
    expect(named(view.el, `Restore v${versions[0]!.version}`)!.disabled).toBe(true);
    await act(async () => named(view.el, "Stop")!.click());
    expect(markdown(view.el).value).toContain("Keep the laugh.");
    expect(view.el.querySelector(".unit-state")?.textContent).toBe("Stopped");
  } finally { await view.close(); }
});

it("marks each /skill of the editor's in a skill's instructions, leaves $ as plain words, and opens no list in the skill's own message box", async () => {
  const db = buildDb();
  const skill = { ...db.skills[0]!, content: "---\nname: frame-screen\ndescription: Frame the screen.\n---\n\nKeep $9 and the price.\n" };
  vi.spyOn(api, "skill").mockImplementation(async () => ({ skill, versions: db.skillVersions[skill.id] ?? [] }));
  vi.spyOn(api, "skills").mockResolvedValue({ skills: [{ ...db.skills[0]!, name: "dialogue-pass" }] } as never);
  const view = await open(`/settings/skills/${skill.id}`);
  const { el } = view;
  const body = markdown(el);
  const type = (field: HTMLTextAreaElement, value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, value);
    field.setSelectionRange(value.length, value.length);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const marked = () => [...el.querySelectorAll(".skill-instructions-text .skill-keyword")].map(k => k.textContent);
  try {
    await act(async () => {});
    expect(marked()).toEqual([]);
    await act(async () => body.focus());
    // $ opens no list and marks nothing: there are no templates.
    await type(body, `${body.value}Every time I go from my camera to the screen recording, use $`);
    expect(el.querySelector("[role='listbox']")).toBeNull();
    // A skill's name has a faint fill in the text drawn under the field.
    await type(body, `${body.value}swipe after /dialogue-pass, and /nothing.`);
    expect(marked()).toEqual(["/dialogue-pass"]);
    expect(el.querySelector(".skill-instructions-text")!.textContent).toBe(`${body.value}​`);
    // The skill's own message box has no list for / or $.
    const ask = el.querySelector<HTMLTextAreaElement>('[aria-label="Tell Scarlet what to change in this skill"]')!;
    await act(async () => ask.focus());
    await type(ask, "/dial");
    expect(el.querySelector(".skill-chat [role='listbox']")).toBeNull();
    await type(ask, "Every time we cut to the screen, use $sw");
    expect(el.querySelector(".skill-chat [role='listbox']")).toBeNull();
  } finally { await view.close(); }
});

it("favorites an existing skill immediately without marking it unsaved, and includes favorite when creating a new skill", async () => {
  const db = buildDb();
  const skill = db.skills[0]!;
  vi.spyOn(api, "skill").mockResolvedValue({ skill, versions: db.skillVersions[skill.id] ?? [] });
  const update = vi.spyOn(api, "updateSkill").mockImplementation(async (_id, body) => ({ skill: { ...skill, ...body } as never }));
  const view = await open(`/settings/skills/${skill.id}`);
  try {
    const star = view.el.querySelector<HTMLButtonElement>('[aria-label="Favorite skill"]')!;
    await act(async () => star.click());
    expect(update).toHaveBeenCalledWith(skill.id, { favorite: true });
    expect(view.el.querySelector('[aria-label="Unfavorite skill"]')?.getAttribute("aria-pressed")).toBe("true");
    expect(view.el.querySelector(".skill-editor-toolbar .chip")).toBeNull();
  } finally { await view.close(); }

  const create = vi.spyOn(api, "createSkill").mockImplementation(async body => ({ skill: { ...skill, ...body, id: "skl_new_fav" } as never }));
  const fresh = await open("/settings/skills/new");
  try {
    await write(fresh.el.querySelector<HTMLInputElement>("#sk-name")!, "My favorite");
    await write(markdown(fresh.el), "Keep it snappy.");
    await act(async () => fresh.el.querySelector<HTMLButtonElement>('[aria-label="Favorite skill"]')!.click());
    await act(async () => named(fresh.el, "Create skill")!.click());
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ name: "my-favorite", favorite: true }));
  } finally { await fresh.close(); }
});
