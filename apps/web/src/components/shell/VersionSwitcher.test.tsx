// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildDb } from "../../lib/mock/fixtures";
import { api } from "../../lib/client";
import { player } from "../../lib/player";
import { useProjectStore } from "../../stores/project";
import { VersionSwitcher } from "./VersionSwitcher";

let root: Root;
let el: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  el = document.createElement("div");
  document.body.appendChild(el);
  root = createRoot(el);
});

afterEach(async () => {
  await act(async () => root.unmount());
  el.remove();
  vi.restoreAllMocks();
});

async function click(target: Element) {
  await act(async () => {
    target.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

it("creates a 9:16 version with Enter, switches back, renames, and deletes cleanly", async () => {
  const db = buildDb();
  const baseProject = db.projects[0]!;
  const mainSettings: typeof baseProject.settings = { ...baseProject.settings, aspect: "16:9", width: 1920, height: 1080 };
  const shortsSettings: typeof baseProject.settings = { ...mainSettings, aspect: "9:16", width: 1080, height: 1920 };
  const branchesState: Array<{ name: string; head: string | null; settings: typeof mainSettings }> = [
    { name: "main", head: baseProject.head, settings: mainSettings },
  ];

  vi.spyOn(api, "branches").mockImplementation(async () => ({ branches: branchesState.map(b => ({ ...b })) }));
  vi.spyOn(api, "switchBranch").mockImplementation(async (_id, name, _eh, _eb, from, settings) => {
    if (from) {
      branchesState.push({ name, head: from, settings: settings?.aspect === "9:16" ? shortsSettings : mainSettings });
    }
    const target = branchesState.find(b => b.name === name)!;
    return { project: { ...baseProject, branch: target.name, head: target.head, settings: target.settings } };
  });
  vi.spyOn(api, "renameBranch").mockImplementation(async (_id, oldName, nextName) => {
    const entry = branchesState.find(b => b.name === oldName)!;
    entry.name = nextName;
    const cur = useProjectStore.getState().current!.project;
    return { project: { ...cur, branch: cur.branch === oldName ? nextName : cur.branch } };
  });
  vi.spyOn(api, "deleteBranch").mockImplementation(async (_id, name) => {
    const idx = branchesState.findIndex(b => b.name === name);
    branchesState.splice(idx, 1);
    const fallback = branchesState[0]!;
    return { project: { ...baseProject, branch: fallback.name, head: fallback.head, settings: fallback.settings } };
  });
  vi.spyOn(api, "renders").mockResolvedValue({ renders: [] });

  useProjectStore.setState({
    current: {
      id: baseProject.id,
      project: { ...baseProject, branch: "main", settings: mainSettings },
      timeline: db.timelines[baseProject.head!]!,
      media: baseProject.media,
      changes: db.changes,
      notes: db.notes,
      renders: db.renders,
      tasks: db.tasks,
      taskEvents: db.taskEvents,
      versions: db.versions[baseProject.id]!,
      branches: branchesState,
    },
  });

  await act(async () => { root.render(<VersionSwitcher />); });
  // Always visible on Main by default now that Video versions graduated out of Alpha.
  const pill = el.querySelector<HTMLButtonElement>(".version-pill")!;
  expect(pill).not.toBeNull();
  expect(pill.textContent).toBe("Main");
  expect(pill.title).toContain("Main · 16:9");

  // Open menu -> only 1 version so Delete is hidden, then click New version…
  await click(pill);
  expect(el.querySelector('button[aria-label="Delete Main"]')).toBeNull();
  const newBtn = el.querySelector<HTMLButtonElement>(".version-new-btn")!;
  await click(newBtn);

  // Fill name and submit form (as Enter does)
  const input = document.querySelector<HTMLInputElement>("#new-version-name")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Shorts");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const form = document.querySelector<HTMLFormElement>("#new-version-form")!;
  await act(async () => {
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });

  expect(useProjectStore.getState().current?.project).toMatchObject({
    branch: "Shorts",
    settings: { aspect: "9:16", width: 1080, height: 1920 },
  });
  expect(pill.textContent).toBe("Shorts");
  expect(pill.title).toContain("Shorts · 9:16");

  // Rename Shorts -> Reels
  await click(el.querySelector(".version-pill")!);
  await click(el.querySelector('button[aria-label="Rename Shorts"]')!);
  const renameInput = el.querySelector<HTMLInputElement>(".version-rename-input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(renameInput, "Reels");
    renameInput.dispatchEvent(new Event("input", { bubbles: true }));
  });
  // Esc that only puts away an input method's suggestions leaves the name being typed.
  await act(async () => { renameInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", keyCode: 229, bubbles: true })); });
  expect(el.querySelector(".version-rename-input")).toBe(renameInput);
  await act(async () => {
    el.querySelector<HTMLFormElement>(".version-rename-form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  expect(useProjectStore.getState().current?.project.branch).toBe("Reels");

  // Delete Reels -> switches back to Main (16:9)
  await click(el.querySelector('button[aria-label="Delete Reels"]')!);
  const confirmDelete = [...document.querySelectorAll("button")].find(b => b.textContent?.trim() === "Delete mix")!;
  await click(confirmDelete);
  expect(useProjectStore.getState().current?.project).toMatchObject({
    branch: "main",
    settings: { aspect: "16:9", width: 1920, height: 1080 },
  });
});

it("shows other active mixes before opening the menu and clears both indicators on pause", async () => {
  const db = buildDb();
  const baseProject = db.projects[0]!;
  const mainSettings: typeof baseProject.settings = { ...baseProject.settings, aspect: "16:9", width: 1920, height: 1080 };
  const shortsSettings: typeof baseProject.settings = { ...mainSettings, aspect: "9:16", width: 1080, height: 1920 };
  const branchesState = [
    { name: "main", head: baseProject.head, settings: mainSettings },
    { name: "Shorts", head: baseProject.head, settings: shortsSettings },
  ];
  vi.spyOn(api, "branches").mockImplementation(async () => ({ branches: branchesState.map(b => ({ ...b })) }));
  const template = db.tasks.find(t => t.kind !== "transcribe")!;
  const working = { ...template, id: "t_shorts_working", kind: "edit" as const, state: "running" as const,
    context: { ...template.context, branch: "Shorts" } };
  const waiting = { ...template, id: "t_main_waiting", kind: "edit" as const, state: "waiting_for_user" as const,
    context: { ...template.context, branch: "main" } };

  useProjectStore.setState({
    current: {
      id: baseProject.id,
      project: { ...baseProject, branch: "main", settings: mainSettings },
      timeline: db.timelines[baseProject.head!]!,
      media: baseProject.media,
      changes: db.changes,
      notes: db.notes,
      renders: db.renders,
      tasks: [working, waiting],
      taskEvents: db.taskEvents,
      versions: db.versions[baseProject.id]!,
      branches: branchesState,
    },
  });
  await act(async () => { root.render(<VersionSwitcher />); });
  const pill = el.querySelector<HTMLButtonElement>(".version-pill")!;
  expect(pill.querySelector(".req-mark[data-state=working]")).not.toBeNull();
  expect(pill.textContent).toBe("Main");
  expect(pill.title).toBe("Main · 16:9\nScarlet is editing Shorts");
  expect(pill.getAttribute("aria-label")).toBe("Mix: Main, 16:9. Scarlet is editing Shorts");
  await click(pill);

  const rows = [...el.querySelectorAll(".version-row")];
  const mainRow = rows.find(r => r.textContent?.includes("Main"))!;
  const shortsRow = rows.find(r => r.textContent?.includes("Shorts"))!;
  // Only the version with a request at work says so; one waiting on an answer doesn't.
  expect(shortsRow.querySelector(".version-row-editing")?.textContent).toBe("Editing");
  expect(shortsRow.querySelector(".req-mark[data-state=working]")).not.toBeNull();
  expect(mainRow.querySelector(".version-row-editing")).toBeNull();

  await act(async () => {
    const cur = useProjectStore.getState().current!;
    useProjectStore.setState({ current: { ...cur, project: { ...cur.project, editingPaused: true } } });
  });
  expect(el.querySelector(".version-row-editing")).toBeNull();
  expect(pill.querySelector(".req-mark")).toBeNull();
  expect(pill.title).toBe("Main · 16:9\nSwitch mix or create a new one");
});

it("uses one ring for all other mixes and names each once as work changes", async () => {
  const db = buildDb();
  const project = { ...db.projects[0]!, branch: "Shorts" };
  const template = db.tasks.find(t => t.kind === "edit")!;
  const task = (id: string, branch?: string) => ({
    ...template, id, context: { branch }, state: "running" as const,
  });
  const current = task("shorts", "Shorts");
  const main = task("main");
  const trailer = task("trailer", "Trailer");
  useProjectStore.setState({ current: {
    id: project.id, project, timeline: null, media: project.media, changes: [], notes: [], renders: [],
    tasks: [current, { ...main, state: "queued" }, { ...trailer, state: "waiting_for_user" }], taskEvents: {},
  } });
  await act(async () => { root.render(<VersionSwitcher />); });
  const pill = el.querySelector<HTMLButtonElement>(".version-pill")!;
  expect(pill.querySelector(".req-mark")).toBeNull();

  await act(async () => {
    for (const update of [main, task("also_main"), { ...trailer, state: "claimed" as const }]) {
      useProjectStore.getState().applyEvent({ type: "task.updated", projectId: project.id, task: update });
    }
  });
  expect(pill.textContent).toBe("Shorts");
  expect(pill.querySelectorAll(".req-mark")).toHaveLength(1);
  expect(pill.title.split("\n")[1]?.replace("Scarlet is editing ", "").split(", ").sort()).toEqual(["Main", "Trailer"]);

  await act(async () => {
    for (const update of [main, task("also_main"), trailer]) {
      useProjectStore.getState().applyEvent({ type: "task.updated", projectId: project.id, task: { ...update, state: "done" } });
    }
  });
  expect(pill.querySelector(".req-mark")).toBeNull();
  expect(pill.getAttribute("aria-label")).toBe("Mix: Shorts, 16:9");
});

it("explains what a mix is from the ? icon next to Mixes in the dropdown", async () => {
  const db = buildDb();
  const baseProject = db.projects[0]!;
  const mainSettings: typeof baseProject.settings = { ...baseProject.settings, aspect: "16:9", width: 1920, height: 1080 };
  const branchesState = [{ name: "main", head: baseProject.head, settings: mainSettings }];
  vi.spyOn(api, "branches").mockResolvedValue({ branches: branchesState });

  useProjectStore.setState({
    current: {
      id: baseProject.id,
      project: { ...baseProject, branch: "main", settings: mainSettings },
      timeline: db.timelines[baseProject.head!]!,
      media: baseProject.media,
      changes: db.changes,
      notes: db.notes,
      renders: db.renders,
      tasks: [],
      taskEvents: {},
      versions: db.versions[baseProject.id]!,
      branches: branchesState,
    },
  });

  await act(async () => { root.render(<VersionSwitcher />); });
  await click(el.querySelector(".version-pill")!);

  const titleWrap = el.querySelector(".version-menu-head .version-menu-title")!;
  expect(titleWrap.querySelector(".eyebrow")?.textContent).toBe("Mixes");
  const helpBtn = titleWrap.querySelector<HTMLButtonElement>(".version-help-btn")!;
  expect(helpBtn).not.toBeNull();
  expect(helpBtn.getAttribute("aria-label")).toBe("What is a mix?");
  expect(helpBtn.getAttribute("title")).toBeNull();
  expect(el.querySelector(".version-help-tip")).toBeNull();

  // Hover shows the explanation immediately; leaving hides it.
  await act(async () => { helpBtn.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" })); });
  const hoverTip = el.querySelector<HTMLElement>('.version-help-tip[role="tooltip"]')!;
  expect(hoverTip).not.toBeNull();
  expect(hoverTip.textContent).toContain("What is a mix?");
  expect(hoverTip.textContent).toContain("separate edit");
  await act(async () => { helpBtn.dispatchEvent(new PointerEvent("pointerout", { bubbles: true, pointerType: "mouse" })); });
  expect(el.querySelector(".version-help-tip")).toBeNull();

  // Keyboard focus shows it too; blur hides it.
  await act(async () => { helpBtn.focus(); });
  expect(el.querySelector('.version-help-tip[role="tooltip"]')).not.toBeNull();
  await act(async () => { helpBtn.blur(); });
  expect(el.querySelector(".version-help-tip")).toBeNull();

  // Clicking pins it open without closing the Versions menu; Escape closes the tip first, then the menu.
  await click(helpBtn);
  expect(el.querySelector(".version-help-tip")?.hasAttribute("data-pinned")).toBe(true);
  expect(el.querySelector(".version-menu")).not.toBeNull();
  await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  expect(el.querySelector(".version-help-tip")).toBeNull();
  expect(el.querySelector(".version-menu")).not.toBeNull();
  await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  expect(el.querySelector(".version-menu")).toBeNull();
});

it("is there from the start, before any edit, and makes a version from the footage that loaded", async () => {
  const db = buildDb();
  const baseProject = { ...db.projects[0]!, head: null };
  const mainSettings: typeof baseProject.settings = { ...baseProject.settings, aspect: "16:9", width: 1920, height: 1080 };
  const shortsSettings: typeof baseProject.settings = { ...mainSettings, aspect: "9:16", width: 1080, height: 1920 };
  vi.spyOn(api, "branches").mockResolvedValue({ branches: [{ name: "main", head: null, settings: mainSettings }] });
  const switchBranch = vi.spyOn(api, "switchBranch").mockImplementation(async (_id, name) =>
    ({ project: { ...baseProject, branch: name, settings: shortsSettings } }));
  vi.spyOn(api, "renders").mockResolvedValue({ renders: [] });

  useProjectStore.setState({
    current: {
      id: baseProject.id,
      project: { ...baseProject, branch: "main", settings: mainSettings },
      timeline: undefined,
      media: baseProject.media,
      changes: [],
      notes: [],
      renders: [],
      tasks: [],
      taskEvents: [],
      versions: [],
      branches: undefined,
    },
  } as never);

  await act(async () => { root.render(<VersionSwitcher />); });
  const pill = el.querySelector<HTMLButtonElement>(".version-pill")!;
  expect(pill).not.toBeNull();
  expect(pill.textContent).toContain("Main");

  await click(pill);
  await click(el.querySelector<HTMLButtonElement>(".version-new-btn")!);
  const input = document.querySelector<HTMLInputElement>("#new-version-name")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Shorts");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    document.querySelector<HTMLFormElement>("#new-version-form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });

  // With no saved edit, the new version starts from the one open now: the engine puts it on the project's first version.
  expect(switchBranch).toHaveBeenCalledWith(baseProject.id, "Shorts", null, "main", null, { aspect: "9:16" });
  expect(useProjectStore.getState().current?.project).toMatchObject({ branch: "Shorts", settings: { aspect: "9:16" } });
});

it("updates the version list live on branches.updated without switching away from Main", async () => {
  const db = buildDb();
  const baseProject = db.projects[0]!;
  const mainSettings: typeof baseProject.settings = { ...baseProject.settings, aspect: "16:9", width: 1920, height: 1080 };
  const clipSettings: typeof baseProject.settings = { ...mainSettings, aspect: "16:9", width: 1920, height: 1080 };
  const initialBranches = [{ name: "main", head: baseProject.head, settings: mainSettings }];
  vi.spyOn(api, "branches").mockResolvedValue({ branches: initialBranches });

  useProjectStore.setState({
    current: {
      id: baseProject.id,
      project: { ...baseProject, branch: "main", settings: mainSettings },
      timeline: db.timelines[baseProject.head!]!,
      media: baseProject.media,
      changes: db.changes,
      notes: db.notes,
      renders: db.renders,
      tasks: [],
      taskEvents: {},
      versions: db.versions[baseProject.id]!,
      branches: initialBranches,
    },
  });

  await act(async () => { root.render(<VersionSwitcher />); });
  await click(el.querySelector(".version-pill")!);
  expect(el.querySelectorAll(".version-row")).toHaveLength(1);

  const template = db.tasks.find(t => t.kind !== "transcribe")!;
  await act(async () => {
    useProjectStore.getState().applyEvent({
      type: "branches.updated",
      projectId: baseProject.id,
      branches: [
        { name: "main", head: baseProject.head, settings: mainSettings },
        { name: "Clip 1 - Hot take", head: baseProject.head, settings: clipSettings },
        { name: "Clip 2 - Big reveal", head: baseProject.head, settings: clipSettings },
      ],
    });
    useProjectStore.getState().applyEvent({
      type: "task.updated",
      projectId: baseProject.id,
      task: { ...template, id: "t_clip1", kind: "edit", state: "running", context: { ...template.context, branch: "Clip 1 - Hot take" } },
    });
  });

  expect(el.querySelector(".version-pill")?.textContent).toContain("Main");
  const rows = [...el.querySelectorAll(".version-row")];
  expect(rows).toHaveLength(3);
  const clip1 = rows.find(r => r.textContent?.includes("Clip 1 - Hot take"))!;
  expect(clip1.textContent).toContain("16:9");
  expect(clip1.querySelector(".version-row-editing")?.textContent).toBe("Editing");
});

it("leaves the open mix as it is when another one is deleted, and moves on when it goes itself", async () => {
  const db = buildDb();
  const project = { ...db.projects[0]!, branch: "main" };
  const main = { name: "main", branchId: "mix_main", head: project.head, settings: project.settings };
  let branches = [main, { ...main, name: "Short", branchId: "mix_short" }, { ...main, name: "Teaser", branchId: "mix_teaser" }];
  let open = "main";
  vi.spyOn(api, "branches").mockImplementation(async () => ({ branches }));
  vi.spyOn(api, "deleteBranch").mockImplementation(async (_id, name) => {
    branches = branches.filter(b => b.name !== name);
    if (open === name) open = branches[0]!.name;
    return { project: { ...project, branch: open } };
  });
  const pause = vi.spyOn(player, "pause");
  const switched = vi.fn();
  useProjectStore.setState({ current: {
    id: project.id, project, timeline: null, media: project.media, changes: [], notes: [], renders: [], tasks: [], taskEvents: {}, branches,
  } });
  await act(async () => { root.render(<VersionSwitcher onSwitched={switched} />); });
  const remove = async (name: string) => {
    await click(el.querySelector(".version-pill")!);
    await click(el.querySelector(`button[aria-label="Delete ${name}"]`)!);
    await click([...document.querySelectorAll("button")].find(b => b.textContent?.trim() === "Delete mix")!);
    expect(branches.map(b => b.name)).not.toContain(name);
  };
  // The video playing and the edit open belong to Main, which stays.
  await remove("Short");
  expect(pause).not.toHaveBeenCalled();
  expect(switched).not.toHaveBeenCalled();

  open = "Teaser";
  await act(async () => useProjectStore.setState(s => ({ current: { ...s.current!, project: { ...project, branch: open } } })));
  await remove("Teaser");
  expect(pause).toHaveBeenCalled();
  expect(switched).toHaveBeenCalledTimes(1);
});

it("keeps a replacement mix when the original name is reused during confirmation", async () => {
  const db = buildDb();
  const project = { ...db.projects[0]!, branch: "main" };
  const main = { name: "main", branchId: "mix_main", head: project.head, settings: project.settings };
  const old = { ...main, name: "Short", branchId: "mix_old" };
  const branches = [main, old];
  vi.spyOn(api, "branches").mockResolvedValue({ branches });
  const remove = vi.spyOn(api, "deleteBranch").mockResolvedValue({ project });
  useProjectStore.setState({ current: {
    id: project.id, project, timeline: null, media: project.media, changes: [], notes: [], renders: [], tasks: [], taskEvents: {}, branches,
  } });
  await act(async () => { root.render(<VersionSwitcher />); });
  await click(el.querySelector(".version-pill")!);
  await click(el.querySelector('button[aria-label="Delete Short"]')!);
  await act(async () => {
    useProjectStore.getState().applyEvent({ type: "branches.updated", projectId: project.id,
      branches: [main, { ...old, name: "Archive" }, { ...old, branchId: "mix_next" }] });
  });
  await click([...document.querySelectorAll("button")].find(b => b.textContent?.trim() === "Delete mix")!);
  expect(remove).not.toHaveBeenCalled();
  expect(document.body.textContent).toContain("That mix changed");
});
