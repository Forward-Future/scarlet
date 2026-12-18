// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import type { StyleGuideRecord, TaskState } from "@scarlet/shared";
import { api } from "../lib/client";
import { desktop } from "../lib/desktop";
import { dropTargets } from "../lib/dropTargets";
import { buildDb } from "../lib/mock/fixtures";
import { useHostsStore } from "../stores/hosts";
import { useStyleGuidesStore } from "../stores/styleGuides";
import { useUiStore } from "../stores/ui";
import { StyleGuideEditorPage } from "./StyleGuideEditorPage";
import { StyleGuidesPage } from "./StyleGuidesPage";

afterEach(() => localStorage.clear());

async function attachFile(el: HTMLElement, name: string) {
  vi.spyOn(desktop, "pickFile").mockResolvedValueOnce("/styles/" + name);
  await act(async () => el.querySelector<HTMLButtonElement>('button[aria-label^="Attach style file"]')!.click());
}

it("leaves Enter to an input method that is composing the style guide's name", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const now = "2026-11-24T12:00:00.000Z";
  let guide: StyleGuideRecord = { id: "sg_main", name: "channel-brand", description: "", instructions: "", isDefault: false, assets: [], transitions: [], graphics: [], sounds: [], createdAt: now, updatedAt: now };
  useHostsStore.setState({ hosts: [buildDb().hosts.find(h => h.online)!] });
  useUiStore.setState({ agent: { agent: "claude", model: "claude-opus-4-6" } });
  useStyleGuidesStore.setState({ styleGuides: [guide], status: "ready", error: null });
  vi.spyOn(api, "styleGuide").mockImplementation(async () => ({ styleGuide: guide, edits: [] }));
  const update = vi.spyOn(api, "updateStyleGuide").mockImplementation(async (_id, patch) => {
    const { captionStyle, colorLook, ...rest } = patch;
    guide = {
      ...guide,
      ...rest,
      ...(captionStyle ? { captionStyle } : captionStyle === null ? { captionStyle: undefined } : {}),
      ...(colorLook ? { colorLook } : colorLook === null ? { colorLook: undefined } : {}),
    };
    return { styleGuide: guide };
  });
  const el = document.createElement("div");
  document.body.append(el);
  const root = createRoot(el);
  const router = createMemoryRouter([{ path: "/settings/style-guides/:styleGuideId", element: <StyleGuideEditorPage /> }],
    { initialEntries: [`/settings/style-guides/${guide.id}`] });
  try {
    await act(async () => root.render(<RouterProvider router={router} />));
    const name = el.querySelector<HTMLInputElement>("#sg-name")!;
    const key = (init: KeyboardEventInit) => act(async () => { name.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init })); });
    await act(async () => name.focus());
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, "show");
      name.dispatchEvent(new Event("input", { bubbles: true }));
    });
    // The Enter that commits a composition (keyCode 229 in WebKit) doesn't save the half-written name.
    await key({ key: "Enter", keyCode: 229 });
    await key({ key: "Enter", isComposing: true });
    expect(document.activeElement).toBe(name);
    expect(update).not.toHaveBeenCalled();
    await key({ key: "Enter" });
    expect(update).toHaveBeenCalledWith(guide.id, { name: "show" });
  } finally {
    await act(async () => root.unmount());
    el.remove();
    router.dispose();
    useStyleGuidesStore.setState(useStyleGuidesStore.getInitialState());
    useHostsStore.setState(useHostsStore.getInitialState());
    useUiStore.setState(useUiStore.getInitialState());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("reuses the created style guide and uploaded asset when retrying a failed send, and moves Esc to Send while typed", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const now = "2026-11-24T12:00:00.000Z";
  const created: StyleGuideRecord = {
    id: "sg_new", name: "bold-editorial", description: "", instructions: "", isDefault: false, assets: [], transitions: [], graphics: [], sounds: [], createdAt: now, updatedAt: now,
  };
  const asset = { id: "ast_logo", name: "logo.png", path: "assets/logo.png", size: 128, mime: "image/png", createdAt: now };
  useHostsStore.setState({ hosts: [buildDb().hosts.find(h => h.online)!] });
  useUiStore.setState({ agent: { agent: "claude", model: "claude-opus-4-6" } });
  useStyleGuidesStore.setState({ styleGuides: [], status: "ready", error: null });
  const create = vi.spyOn(api, "createStyleGuide").mockResolvedValue({ styleGuide: created });
  const upload = vi.spyOn(api, "uploadStyleGuideAsset").mockResolvedValue({
    asset, styleGuide: { ...created, assets: [asset] },
  });
  vi.spyOn(api, "styleGuide").mockResolvedValue({ styleGuide: { ...created, assets: [asset] }, edits: [] });
  const task = { ...buildDb().tasks[0]!, id: "task_sg_1", kind: "style_guide_edit" as const, state: "done" as const };
  const editGuide = vi.spyOn(api, "editStyleGuide")
    .mockRejectedValueOnce(new Error("Temporary network error"))
    .mockResolvedValueOnce({ task });

  const el = document.createElement("div");
  document.body.append(el);
  const root = createRoot(el);
  const router = createMemoryRouter([
    { path: "/settings/styles", element: <div>Library</div> },
    { path: "/settings/styles/new", element: <StyleGuideEditorPage /> },
    { path: "/settings/styles/:styleGuideId", element: <StyleGuideEditorPage /> },
  ], { initialEntries: ["/settings/styles/new"] });

  try {
    await act(async () => root.render(<RouterProvider router={router} />));
    await attachFile(el, "logo.png");
    const box = el.querySelector<HTMLTextAreaElement>("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, "Bold editorial captions");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });

    // Pressing Escape outside the textarea focuses Send instead of leaving "/settings/styles/new" and losing the prompt.
    const nameInput = el.querySelector<HTMLInputElement>("#sg-name")!;
    nameInput.blur();
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    expect(router.state.location.pathname).toBe("/settings/styles/new");
    expect(document.activeElement).toBe(el.querySelector<HTMLButtonElement>('button[aria-label="Send"]'));

    // First send fails on editStyleGuide after creating the guide and uploading logo.png.
    await act(async () => el.querySelector<HTMLButtonElement>('button[aria-label="Send"]')!.click());
    expect(create).toHaveBeenCalledTimes(1);
    expect(upload).toHaveBeenCalledTimes(1);
    expect(editGuide).toHaveBeenCalledTimes(1);
    expect(el.textContent).toContain("Temporary network error");

    // Retrying reuses sg_new and ast_logo without duplicating either.
    await act(async () => el.querySelector<HTMLButtonElement>('button[aria-label="Send"]')!.click());
    expect(create).toHaveBeenCalledTimes(1);
    expect(upload).toHaveBeenCalledTimes(1);
    expect(editGuide).toHaveBeenCalledTimes(2);
    expect(editGuide.mock.calls[1]![0]).toBe("sg_new");
    expect(editGuide.mock.calls[1]![1]).toMatchObject({
      prompt: "Bold editorial captions",
      attachments: [{ id: "ast_logo", name: "logo.png", size: 128, mime: "image/png" }],
    });
    expect(router.state.location.pathname).toBe("/settings/styles/sg_new");
  } finally {
    await act(async () => root.unmount());
    el.remove();
    router.dispose();
    useStyleGuidesStore.setState(useStyleGuidesStore.getInitialState());
    useHostsStore.setState(useHostsStore.getInitialState());
    useUiStore.setState(useUiStore.getInitialState());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("sends attached files without requiring a typed message, derives a slug from the file, and renders only one working status in chat", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  const now = "2026-11-25T08:00:00.000Z";
  const created: StyleGuideRecord = {
    id: "sg_brand", name: "forward-future-brand-guide", description: "", instructions: "", isDefault: false, assets: [], transitions: [], graphics: [], sounds: [], createdAt: now, updatedAt: now,
  };
  const asset = { id: "sga_doc", name: "forward_future_brand_guide.md", size: 420, mime: "text/markdown", createdAt: now };
  const runningTask = {
    ...buildDb().tasks[0]!,
    id: "task_sg_file",
    kind: "style_guide_edit" as const,
    state: "running" as const,
    instruction: "",
    context: {
      styleGuideId: created.id,
      attachments: [{ id: asset.id, name: asset.name, size: asset.size, mime: asset.mime }],
    },
    question: null,
    summary: null,
  };
  useHostsStore.setState({ hosts: [buildDb().hosts.find(h => h.online)!] });
  useUiStore.setState({ agent: { agent: "claude", model: "claude-opus-4-6" } });
  useStyleGuidesStore.setState({ styleGuides: [], status: "ready", error: null });

  const create = vi.spyOn(api, "createStyleGuide").mockResolvedValue({ styleGuide: created });
  const upload = vi.spyOn(api, "uploadStyleGuideAsset").mockResolvedValue({
    asset, styleGuide: { ...created, assets: [asset] },
  });
  const editGuide = vi.spyOn(api, "editStyleGuide").mockResolvedValue({ task: runningTask });
  vi.spyOn(api, "styleGuide").mockResolvedValue({ styleGuide: { ...created, assets: [asset] }, edits: [runningTask] });
  vi.spyOn(api, "task").mockResolvedValue({
    task: runningTask,
    events: [{ id: "ev_1", taskId: runningTask.id, at: now, type: "tool", text: "attachment_read", data: { tool: "attachment_read" } }],
  });

  const el = document.createElement("div");
  document.body.append(el);
  const root = createRoot(el);
  const router = createMemoryRouter([
    { path: "/settings/styles", element: <div>Library</div> },
    { path: "/settings/styles/new", element: <StyleGuideEditorPage /> },
    { path: "/settings/styles/:styleGuideId", element: <StyleGuideEditorPage /> },
  ], { initialEntries: ["/settings/styles/new"] });

  try {
    await act(async () => root.render(<RouterProvider router={router} />));
    expect(el.querySelector('button[aria-label="Send"]')).toBeNull();

    // Stage a file without typing any message.
    await attachFile(el, "forward_future_brand_guide.md");

    // Send button appears immediately and Esc moves focus to Send.
    const sendBtn = el.querySelector<HTMLButtonElement>('button[aria-label="Send"]');
    expect(sendBtn).not.toBeNull();
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    expect(document.activeElement).toBe(sendBtn);

    // Clicking Send submits the file without a text message.
    await act(async () => sendBtn!.click());
    expect(create).toHaveBeenCalledWith({ name: "forward-future-brand-guide", isDefault: false });
    expect(upload).toHaveBeenCalledTimes(1);
    expect(editGuide).toHaveBeenCalledWith("sg_brand", expect.objectContaining({
      prompt: "",
      attachments: [{ id: "sga_doc", name: "forward_future_brand_guide.md", size: 420, mime: "text/markdown" }],
    }));
    expect(router.state.location.pathname).toBe("/settings/styles/sg_brand");

    // Advance polling timer so live tool activity renders.
    await act(async () => { await vi.advanceTimersByTimeAsync(1100); });

    // File chip renders cleanly without an empty Said paragraph above it.
    expect(el.querySelector(".unit-msg .said")).toBeNull();
    expect(el.querySelector(".style-guide-msg-files.is-only")?.textContent).toContain("forward_future_brand_guide.md");

    // Working status appears once in chat and is not duplicated in the main preview area.
    const statuses = [...el.querySelectorAll('[role="status"]')];
    expect(statuses).toHaveLength(1);
    expect(statuses[0]!.textContent).toBe("Reading an attached file…");
    expect(el.querySelector(".style-guide-preview-pane [role='status']")).toBeNull();
    expect(el.querySelector(".style-guide-preview-status")).toBeNull();
  } finally {
    vi.useRealTimers();
    await act(async () => root.unmount());
    el.remove();
    router.dispose();
    useStyleGuidesStore.setState(useStyleGuidesStore.getInitialState());
    useHostsStore.setState(useHostsStore.getInitialState());
    useUiStore.setState(useUiStore.getInitialState());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("shows the graphics over one list of the style's transitions, sounds and color look, with no tabs, and saves what a × takes out", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const now = "2026-11-26T10:00:00.000Z";
  let guide: StyleGuideRecord = {
    id: "sg_tabbed",
    name: "studio-kit",
    description: "Editorial dark kit",
    instructions: "Use #141416 panels.",
    isDefault: true,
    assets: [{ id: "sga_lut", name: "StudioWarm.cube", size: 2048, mime: "text/plain", createdAt: now }],
    transitions: [
      { id: "tr_push", name: "Section push", type: "push", duration: 0.4, direction: "left", soundId: "sfx_whoosh", usageRule: "Default between sections", isDefault: true },
    ],
    graphics: [],
    sounds: [
      { id: "sfx_whoosh", name: "Soft whoosh", source: "builtin", builtInId: "soft-whoosh", volumeDb: -14, duration: 0.45, usageRule: "Paired with push" },
    ],
    colorLook: {
      name: "Warm Studio",
      notes: "Warm skin tones with soft highlight rolloff",
      lutAssetId: "sga_lut",
      lutName: "StudioWarm.cube",
      adjustments: { exposure: 0.15, contrast: 1.06, saturation: 1.04, warmth: 0.24, tint: -0.04, shadows: 0.12, highlights: -0.18, blacks: 0, whites: 0, gamma: 1 },
    },
    createdAt: now,
    updatedAt: now,
  };
  useHostsStore.setState({ hosts: [buildDb().hosts.find(h => h.online)!] });
  useUiStore.setState({ agent: { agent: "claude", model: "claude-opus-4-6" } });
  useStyleGuidesStore.setState({ styleGuides: [guide], status: "ready", error: null });
  vi.spyOn(api, "styleGuide").mockImplementation(async () => ({ styleGuide: guide, edits: [] }));
  const update = vi.spyOn(api, "updateStyleGuide").mockImplementation(async (_id, patch) => {
    const { captionStyle, colorLook, ...rest } = patch;
    guide = {
      ...guide,
      ...rest,
      ...(captionStyle ? { captionStyle } : captionStyle === null ? { captionStyle: undefined } : {}),
      ...(colorLook ? { colorLook } : colorLook === null ? { colorLook: undefined } : {}),
    };
    return { styleGuide: guide };
  });

  const el = document.createElement("div");
  document.body.append(el);
  const root = createRoot(el);
  const router = createMemoryRouter([{ path: "/settings/style-guides/:styleGuideId", element: <StyleGuideEditorPage /> }], {
    initialEntries: [`/settings/style-guides/${guide.id}`],
  });

  try {
    await act(async () => root.render(<RouterProvider router={router} />));
    expect(el.querySelectorAll('[role="tab"]')).toHaveLength(0);
    const stage = el.querySelector(".style-guide-preview-pane")!;
    expect(stage.querySelector(".style-guide-preview-frame")).not.toBeNull();
    expect(stage.textContent).toContain("Editorial dark kit");
    expect([...stage.querySelectorAll(".sg-item-name")].map(n => n.textContent)).toEqual(["Section push", "Soft whoosh", "Warm Studio"]);
    expect(stage.textContent).toContain("Default between sections");
    expect(stage.textContent).toContain("0.45s · −14 dB");
    expect(stage.textContent).toContain("StudioWarm.cube");
    expect(stage.textContent).toContain("To add or change anything, ask Scarlet in the chat or drop a file.");
    // Nothing is set by hand beside the chat.
    expect(stage.querySelectorAll("input, select, textarea")).toHaveLength(0);

    // The color look shows before and after in the picture, with what it changes on its row.
    const lookRow = [...stage.querySelectorAll<HTMLButtonElement>(".sg-item-main")].find(b => b.textContent?.includes("Warm Studio"))!;
    await act(async () => lookRow.click());
    const splitSlider = stage.querySelector<HTMLElement>('[role="slider"][aria-label="Before and after split position"]');
    expect(splitSlider).not.toBeNull();
    expect(stage.querySelector(".style-guide-preview-frame")).toBeNull();
    expect(stage.textContent).toContain("Warmth +24");
    // A second click on the same item keeps it selected, and clicking in the chat keeps the preview up.
    await act(async () => lookRow.click());
    expect(stage.querySelector(".style-guide-preview-frame")).toBeNull();
    await act(async () => el.querySelector<HTMLElement>(".skill-chat")!.click());
    expect(stage.querySelector(".style-guide-preview-frame")).toBeNull();
    // Clicking outside of an item in the preview pane deselects it.
    await act(async () => (stage as HTMLElement).click());
    expect(stage.querySelector(".style-guide-preview-frame")).not.toBeNull();

    // A row's × takes it out of the style.
    await act(async () => stage.querySelector<HTMLButtonElement>('[aria-label="Remove Warm Studio"]')!.click());
    expect(update).toHaveBeenLastCalledWith(guide.id, { colorLook: null });
    expect([...stage.querySelectorAll(".sg-item-name")].map(n => n.textContent)).toEqual(["Section push", "Soft whoosh"]);
  } finally {
    await act(async () => root.unmount());
    el.remove();
    router.dispose();
    useStyleGuidesStore.setState(useStyleGuidesStore.getInitialState());
    useHostsStore.setState(useHostsStore.getInitialState());
    useUiStore.setState(useUiStore.getInitialState());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("imports a dropped structured .style.json file defining all settings directly, and stages freeform docs to chat", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const now = "2026-11-26T11:00:00.000Z";
  const initial: StyleGuideRecord = {
    id: "sg_drop",
    name: "starter",
    description: "",
    instructions: "",
    isDefault: false,
    assets: [],
    transitions: [],
    graphics: [],
    sounds: [],
    createdAt: now,
    updatedAt: now,
  };
  const importedGuide: StyleGuideRecord = {
    ...initial,
    description: "Imported full studio kit",
    instructions: "Use #141416 panels and Inter.",
    transitions: [
      { id: "tr_push", name: "Section push", type: "push", duration: 0.4, direction: "left", soundId: "sfx_whoosh", usageRule: "Between sections", isDefault: true },
    ],
    graphics: [],
    sounds: [
      { id: "sfx_whoosh", name: "Soft whoosh", source: "builtin", builtInId: "soft-whoosh", volumeDb: -14, duration: 0.45, usageRule: "Section pushes" },
    ],
    colorLook: {
      name: "Warm Studio",
      notes: "Warm balanced studio look",
      adjustments: { exposure: 0.1, contrast: 1.05, saturation: 1.04, warmth: 0.2, tint: 0, shadows: 0.1, highlights: -0.15, blacks: 0, whites: 0, gamma: 1 },
    },
  };
  useHostsStore.setState({ hosts: [buildDb().hosts.find(h => h.online)!] });
  useUiStore.setState({ agent: { agent: "claude", model: "claude-opus-4-6" } });
  useStyleGuidesStore.setState({ styleGuides: [initial], status: "ready", error: null });
  vi.spyOn(api, "styleGuide").mockResolvedValue({ styleGuide: initial, edits: [] });
  const importFile = vi.spyOn(api, "importStyleGuideFile").mockResolvedValue({ imported: true, styleGuide: importedGuide });

  const el = document.createElement("div");
  document.body.append(el);
  const root = createRoot(el);
  const router = createMemoryRouter([{ path: "/settings/style-guides/:styleGuideId", element: <StyleGuideEditorPage /> }], {
    initialEntries: [`/settings/style-guides/${initial.id}`],
  });

  try {
    await act(async () => root.render(<RouterProvider router={router} />));
    const zone = el.querySelector<HTMLElement>(".skill-editor-body[data-file-drop]")!;
    const path = "/styles/studio.style.json";
    await act(async () => dropTargets.get(zone)!.drop([path]));
    expect(importFile).toHaveBeenCalledWith({ path }, { styleGuideId: "sg_drop", name: "studio.style.json" });
    expect(el.textContent).toContain("Imported settings from studio.style.json.");
    // The list fills at once with the imported transitions, sounds, and color look
    expect([...el.querySelectorAll(".sg-item-list .sg-item-name")].map(n => n.textContent)).toEqual(["Section push", "Soft whoosh", "Warm Studio"]);
  } finally {
    await act(async () => root.unmount());
    el.remove();
    router.dispose();
    useStyleGuidesStore.setState(useStyleGuidesStore.getInitialState());
    useHostsStore.setState(useHostsStore.getInitialState());
    useUiStore.setState(useUiStore.getInitialState());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

const sampleStyle: StyleGuideRecord = { id: "sg_main", name: "studio-kit", description: "", instructions: "", isDefault: false, assets: [], transitions: [], graphics: [], sounds: [], createdAt: "2026-12-14T10:00:00.000Z", updatedAt: "2026-12-14T10:00:00.000Z" };

/** The editor page on a route, torn down with its stores after the check. */
async function showEditor(path: string, check: (el: HTMLDivElement, router: ReturnType<typeof createMemoryRouter>) => Promise<void>) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useHostsStore.setState({ hosts: [buildDb().hosts.find(h => h.online)!] });
  useUiStore.setState({ agent: { agent: "claude", model: "claude-opus-4-6" } });
  const el = document.createElement("div");
  document.body.append(el);
  const root = createRoot(el);
  const router = createMemoryRouter([
    { path: "/settings/style-guides/new", element: <StyleGuideEditorPage /> },
    { path: "/settings/style-guides/:styleGuideId", element: <StyleGuideEditorPage /> },
    { path: "/settings/styles/new", element: <StyleGuideEditorPage /> },
    { path: "/settings/styles/:styleGuideId", element: <StyleGuideEditorPage /> },
    { path: "/p/:id", element: <p>Project</p> },
  ], { initialEntries: [path] });
  try {
    await act(async () => root.render(<RouterProvider router={router} />));
    await check(el, router);
  } finally {
    await act(async () => root.unmount());
    el.remove();
    router.dispose();
    useStyleGuidesStore.setState(useStyleGuidesStore.getInitialState());
    useHostsStore.setState(useHostsStore.getInitialState());
    useUiStore.setState(useUiStore.getInitialState());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
}
it("keeps a sound file dropped on the page for the next message, for Scarlet to add", async () => {
  useStyleGuidesStore.setState({ styleGuides: [], status: "ready", error: null });
  const create = vi.spyOn(api, "createStyleGuide");
  const upload = vi.spyOn(api, "uploadStyleGuideAsset");
  await showEditor("/settings/style-guides/new", async el => {
    const zone = el.querySelector<HTMLElement>(".skill-editor-body[data-file-drop]")!;
    await act(async () => dropTargets.get(zone)!.drop(["/Users/me/whoosh.wav"]));
    expect([...el.querySelectorAll(".composer-file-name")].map(n => n.textContent)).toEqual(["whoosh.wav"]);
    expect(window.dispatchEvent(new Event("beforeunload", { cancelable: true }))).toBe(false);
    // Nothing is made or uploaded until the message is sent.
    expect(create).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
  });
});

it("takes a file dropped on a style that couldn't be read at first", async () => {
  useStyleGuidesStore.setState({ styleGuides: [], status: "ready", error: null });
  vi.spyOn(api, "styleGuide").mockRejectedValueOnce(new Error("Offline")).mockResolvedValue({ styleGuide: sampleStyle, edits: [] });
  await showEditor(`/settings/style-guides/${sampleStyle.id}`, async el => {
    expect(el.textContent).toContain("Couldn’t load style");
    await act(async () => [...el.querySelectorAll("button")].find(b => b.textContent === "Retry")!.click());
    const zone = el.querySelector<HTMLElement>(".skill-editor-body[data-file-drop]")!;
    await act(async () => dropTargets.get(zone)?.drop(["/Users/me/whoosh.wav"]));
    expect([...el.querySelectorAll(".composer-file-name")].map(n => n.textContent)).toEqual(["whoosh.wav"]);
  });
});

it("takes no dropped file while Scarlet updates the style, and takes them again once it asks or finishes", async () => {
  const now = "2026-11-28T10:00:00.000Z";
  const guide: StyleGuideRecord = { id: "sg_busy", name: "studio-kit", description: "", instructions: "", isDefault: false, assets: [], transitions: [], graphics: [], sounds: [], createdAt: now, updatedAt: now };
  let update = { ...buildDb().tasks[0]!, id: "tsk_busy", kind: "style_guide_edit" as const, state: "running" as TaskState, instruction: "Add a push between sections.",
    context: { styleGuideId: guide.id }, question: null as string | null, summary: null };
  useStyleGuidesStore.setState({ styleGuides: [guide], status: "ready", error: null });
  vi.spyOn(api, "styleGuide").mockImplementation(async () => ({ styleGuide: guide, edits: [update] }));
  vi.spyOn(api, "task").mockImplementation(async () => ({ task: update, events: [] }));
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  try {
    await showEditor(`/settings/style-guides/${guide.id}`, async el => {
      const body = el.querySelector<HTMLElement>(".skill-editor-body")!;
      const takesFiles = () => [body.hasAttribute("data-file-drop"), dropTargets.has(body)];
      expect(el.querySelector<HTMLTextAreaElement>("textarea")!.disabled).toBe(true);
      expect(takesFiles()).toEqual([false, false]);
      for (const next of [{ state: "waiting_for_user" as const, question: "How long should the push be?" }, { state: "done" as const, question: null }]) {
        update = { ...update, ...next };
        await act(async () => vi.advanceTimersByTimeAsync(1000));
        expect(takesFiles()).toEqual([true, true]);
      }
    });
  } finally {
    vi.useRealTimers();
  }
});

it("takes a removed starter sound off the transition paired with it, so its row doesn't name a sound that's gone", async () => {
  const now = "2026-11-28T10:00:00.000Z";
  const push = { id: "tr_push", name: "Section push", type: "push" as const, duration: 0.4, direction: "left" as const, soundId: "sfx_tick", usageRule: "", isDefault: true };
  let guide: StyleGuideRecord = {
    id: "sg_paired", name: "studio-kit", description: "", instructions: "", isDefault: false, assets: [], transitions: [push], graphics: [],
    sounds: [{ id: "sfx_tick", name: "Tech tick", source: "builtin", builtInId: "crisp-tick", volumeDb: -14, duration: 0.2, usageRule: "" }],
    createdAt: now, updatedAt: now,
  };
  useStyleGuidesStore.setState({ styleGuides: [guide], status: "ready", error: null });
  vi.spyOn(api, "styleGuide").mockImplementation(async () => ({ styleGuide: guide, edits: [] }));
  const update = vi.spyOn(api, "updateStyleGuide").mockImplementation(async (_id, patch) => {
    guide = { ...guide, ...(patch.sounds && { sounds: patch.sounds }), ...(patch.transitions && { transitions: patch.transitions }) };
    return { styleGuide: guide };
  });
  await showEditor(`/settings/style-guides/${guide.id}`, async el => {
    await act(async () => el.querySelector<HTMLButtonElement>('[aria-label="Remove Tech tick"]')!.click());
    expect(update).toHaveBeenCalledExactlyOnceWith("sg_paired", { sounds: [], transitions: [{ ...push, soundId: undefined }] });
    const chips = [...el.querySelectorAll(".sg-item-list .sg-meta-chip")].map(c => c.textContent?.trim());
    expect(chips).toEqual(["Push left · 0.40s"]);
    expect(el.textContent).not.toContain("sfx_tick");
  });
});

/** A saved style guide's page with Export in its header. */
async function withExport(check: (el: HTMLDivElement, press: () => Promise<void>, guide: StyleGuideRecord) => Promise<void>) {
  const now = "2026-11-28T10:00:00.000Z";
  const guide: StyleGuideRecord = { id: "sg_kit", name: "studio-kit", description: "", instructions: "Keep titles small.", isDefault: false, assets: [], transitions: [], graphics: [], sounds: [], createdAt: now, updatedAt: now };
  useStyleGuidesStore.setState({ styleGuides: [guide], status: "ready", error: null });
  vi.spyOn(api, "styleGuide").mockImplementation(async () => ({ styleGuide: guide, edits: [] }));
  vi.spyOn(api, "exportStyleGuide").mockResolvedValue({ definition: { version: 1, name: guide.name, instructions: guide.instructions } });
  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  try {
    await showEditor(`/settings/style-guides/${guide.id}`, async el => {
      const exportButton = () => [...el.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent?.trim() === "Export")!;
      await check(el, async () => { await act(async () => exportButton().click()); await act(async () => {}); }, guide);
    });
  } finally {
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  }
}
/** Every press on a download link, and what it would have saved as. */
const downloads = () => {
  const saved: string[] = [];
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) { saved.push(this.download); });
  return saved;
};

it("saves an exported style guide where a native Save dialog says in the desktop app, under the style guide's name", async () => {
  const saved = downloads();
  const choose = vi.spyOn(desktop, "chooseVideoExport").mockResolvedValue({ ticket: 7, path: "/Users/me/Desktop/studio-kit.style.json" });
  const finish = vi.spyOn(desktop, "finishTextExport").mockResolvedValue("/Users/me/Desktop/studio-kit.style.json");
  await withExport(async (el, press) => {
    await press();
    expect(choose).toHaveBeenCalledExactlyOnceWith("studio-kit.style.json");
    expect(finish).toHaveBeenCalledTimes(1);
    const [ticket, text] = finish.mock.calls[0]!;
    expect(ticket).toBe(7);
    expect(JSON.parse(text)).toMatchObject({ name: "studio-kit", instructions: "Keep titles small." });
    // The window's own download is not used there: the Mac window would drop it.
    expect([saved, el.querySelector('[role="alert"]')]).toEqual([[], null]);
  });
});

it("says nothing when the Save dialog for a style guide is cancelled", async () => {
  const saved = downloads();
  vi.spyOn(desktop, "chooseVideoExport").mockResolvedValue(null);
  const finish = vi.spyOn(desktop, "finishTextExport");
  await withExport(async (el, press) => {
    await press();
    expect([finish.mock.calls.length, saved, el.querySelector('[role="alert"]')]).toEqual([0, [], null]);
  });
});

it("says why an exported style guide couldn't be saved", async () => {
  downloads();
  vi.spyOn(desktop, "chooseVideoExport").mockResolvedValue({ ticket: 7, path: "/Volumes/Locked/studio-kit.style.json" });
  vi.spyOn(desktop, "finishTextExport").mockRejectedValue("Could not write to the chosen folder (permission denied)");
  await withExport(async (el, press) => {
    await press();
    expect(el.querySelector('[role="alert"]')?.textContent).toBe("Could not write to the chosen folder (permission denied)");
    // The next export that works clears it.
    vi.mocked(desktop.finishTextExport).mockResolvedValue("/Users/me/Desktop/studio-kit.style.json");
    await press();
    expect(el.querySelector('[role="alert"]')).toBeNull();
  });
});

it("exports a style without files or a preview as the engine writes it, with no folder of this computer in it", async () => {
  vi.spyOn(desktop, "chooseVideoExport").mockResolvedValue({ ticket: 7, path: "/Users/me/Desktop/studio-kit.style.json" });
  const finish = vi.spyOn(desktop, "finishTextExport").mockResolvedValue("/Users/me/Desktop/studio-kit.style.json");
  await withExport(async (_el, press, guide) => {
    // Its captions can still name a font that was taken out of the style, by its path here.
    guide.captionStyle = { fontFamily: "/Users/me/Library/Application Support/Scarlet/style-guides/sg_kit/assets/sga_1/Brand.ttf" };
    const definition = { version: 1, name: "studio-kit", captionStyle: { fontFamily: "{scarlet-styles}/sg_kit/assets/sga_1/Brand.ttf" } };
    vi.spyOn(api, "exportStyleGuide").mockResolvedValue({ definition });
    await press();
    expect(JSON.parse(finish.mock.calls[0]![1])).toEqual(definition);
  });
});

it("fetches the full server export (with preview and assets) when exporting a style guide that has a preview", async () => {
  const now = "2026-11-30T10:00:00.000Z";
  const guide: StyleGuideRecord = {
    id: "sg_prev",
    name: "ff-style",
    description: "Bold orange and charcoal.",
    instructions: "# Forward Future\nUse #FF5033.",
    isDefault: false,
    assets: [],
    transitions: [],
    graphics: [],
    sounds: [],
    preview: { updatedAt: now, width: 1280, height: 720 },
    createdAt: now,
    updatedAt: now,
  };
  useStyleGuidesStore.setState({ styleGuides: [guide], status: "ready", error: null });
  vi.spyOn(api, "styleGuide").mockResolvedValue({ styleGuide: guide, edits: [] });
  const exportDef = {
    version: 1,
    name: "ff-style",
    description: guide.description,
    instructions: guide.instructions,
    transitions: [],
    sounds: [],
    preview: { width: 1280, height: 720, pngBase64: "iVBORw0KGgo=" },
  };
  const exportSpy = vi.spyOn(api, "exportStyleGuide").mockResolvedValue({ definition: exportDef });
  const choose = vi.spyOn(desktop, "chooseVideoExport").mockResolvedValue({ ticket: 9, path: "/Users/me/Desktop/ff-style.style.json" });
  const finish = vi.spyOn(desktop, "finishTextExport").mockResolvedValue("/Users/me/Desktop/ff-style.style.json");
  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  try {
    await showEditor(`/settings/style-guides/${guide.id}`, async el => {
      const btn = [...el.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent?.trim() === "Export")!;
      await act(async () => btn.click());
      await act(async () => {});
      expect(exportSpy).toHaveBeenCalledExactlyOnceWith("sg_prev");
      expect(choose).toHaveBeenCalledExactlyOnceWith("ff-style.style.json");
      const [ticket, text] = finish.mock.calls[0]!;
      expect(ticket).toBe(9);
      expect(JSON.parse(text)).toMatchObject({ name: "ff-style", preview: { width: 1280, height: 720, pngBase64: "iVBORw0KGgo=" } });
    });
  } finally {
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  }
});

it("shows import confirmation, parsed rules preview, full rules modal, and Render preview when importing a preview-less .style.json from Style guides", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const now = "2026-11-30T16:00:00.000Z";
  const imported: StyleGuideRecord = {
    id: "sg_ff",
    name: "ff-style",
    description: "Bold orange and charcoal with stepped geometry.",
    instructions: [
      "# Forward Future motion graphics",
      "",
      "## Art direction",
      "Create clear, optimistic editorial graphics for technology and AI coverage.",
      "",
      "## Color and contrast",
      "- Core palette: FF Orange #FF5033, FF Charcoal #101010, FF Light #FAF8F7, FF Violet #CCA5FF.",
      "",
      "## Typography",
      "- Primary display family is Object Sans Bold.",
    ].join("\n"),
    isDefault: false,
    assets: [],
    transitions: [],
    graphics: [],
    sounds: [],
    createdAt: now,
    updatedAt: now,
  };
  const task = {
    ...buildDb().tasks[0]!,
    id: "tsk_render_preview",
    kind: "style_guide_edit" as const,
    state: "queued" as const,
    instruction: "Render a 16:9 visual preview sheet from this style's rules.",
    context: { styleGuideId: imported.id },
    summary: null,
    question: null,
  };
  useHostsStore.setState({ hosts: [buildDb().hosts.find(h => h.online)!] });
  useUiStore.setState({ agent: { agent: "claude", model: "claude-opus-4-6" } });
  useStyleGuidesStore.setState({ styleGuides: [], status: "ready", error: null });
  vi.spyOn(api, "importStyleGuideFile").mockResolvedValue({ imported: true, styleGuide: imported });
  vi.spyOn(api, "styleGuide").mockResolvedValue({ styleGuide: imported, edits: [] });
  const editGuide = vi.spyOn(api, "editStyleGuide").mockResolvedValue({ task });

  const el = document.createElement("div");
  document.body.append(el);
  const root = createRoot(el);
  const router = createMemoryRouter([
    { path: "/settings/styles", element: <StyleGuidesPage /> },
    { path: "/settings/styles/:styleGuideId", element: <StyleGuideEditorPage /> },
  ], { initialEntries: ["/settings/styles"] });

  try {
    await act(async () => root.render(<RouterProvider router={router} />));
    vi.spyOn(desktop, "pickFile").mockResolvedValue("/styles/ff-style.style.json");
    const pick = [...el.querySelectorAll("button")].find(b => b.textContent?.trim() === "Import file")!;
    await act(async () => pick.click());

    expect(router.state.location.pathname).toBe("/settings/styles/sg_ff");
    expect(el.textContent).toContain("Imported settings from ff-style.style.json.");
    expect(el.querySelector<HTMLInputElement>("#sg-name")?.value).toBe("ff-style");

    // Preview pane shows the imported style rules, extracted swatches, and sections instead of an empty placeholder.
    const stage = el.querySelector(".style-guide-preview-pane")!;
    expect(stage.textContent).toContain("Forward Future motion graphics");
    expect(stage.textContent).toContain("#FF5033");
    expect(stage.textContent).toContain("#101010");
    expect(stage.textContent).toContain("#FAF8F7");
    expect(stage.textContent).toContain("#CCA5FF");
    expect(stage.textContent).toContain("Art direction");
    expect(stage.textContent).toContain("Typography");
    expect(stage.textContent).not.toContain("Describe what you want or drop a logo");
    expect(stage.querySelectorAll("input, select, textarea")).toHaveLength(0);
    expect(stage.querySelector('[role="status"]')).toBeNull();

    // Clicking "View full rules" opens the modal with the complete imported instructions.
    const viewRules = [...stage.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent?.includes("View full rules"))!;
    await act(async () => viewRules.click());
    expect(el.querySelector(".style-guide-rules-modal")?.textContent).toContain("Primary display family is Object Sans Bold.");
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });

    // Clicking "Render preview" sends a request to Scarlet to draw the 16:9 visual preview sheet.
    const renderBtn = [...stage.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent?.includes("Render preview"))!;
    await act(async () => renderBtn.click());
    expect(editGuide).toHaveBeenCalledWith("sg_ff", expect.objectContaining({
      prompt: "Render a 16:9 visual preview sheet from this style's rules.",
    }));
  } finally {
    await act(async () => root.unmount());
    el.remove();
    router.dispose();
    useStyleGuidesStore.setState(useStyleGuidesStore.getInitialState());
    useHostsStore.setState(useHostsStore.getInitialState());
    useUiStore.setState(useUiStore.getInitialState());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("keeps an unsent style request when the editor closes and forgets it when cleared", async () => {
  const reopen = async (before: string, after: string) => {
    useStyleGuidesStore.setState({ styleGuides: [], status: "ready", error: null });
    await showEditor("/settings/style-guides/new", async el => {
      const field = el.querySelector<HTMLTextAreaElement>("textarea")!;
      expect(field.value).toBe(before);
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, after);
        field.dispatchEvent(new Event("input", { bubbles: true }));
      });
    });
  };
  await reopen("", "Try a thinner border");
  await reopen("Try a thinner border", "");
  await reopen("", "");
});

/** An engine with one style: the one the page makes or imports, as it was last saved. */
function engineWithOneStyle(saved?: StyleGuideRecord) {
  let guide = saved ?? { ...sampleStyle, id: "sg_one", name: "" };
  useStyleGuidesStore.setState({ styleGuides: saved ? [saved] : [], status: "ready", error: null });
  const task = { ...buildDb().tasks[0]!, id: "tsk_one", kind: "style_guide_edit" as const, state: "done" as const, question: null };
  vi.spyOn(api, "styleGuide").mockImplementation(async () => ({ styleGuide: guide, edits: [] }));
  return {
    guide: () => guide,
    create: vi.spyOn(api, "createStyleGuide").mockImplementation(async body => ({ styleGuide: guide = { ...guide, name: body.name, isDefault: !!body.isDefault } })),
    update: vi.spyOn(api, "updateStyleGuide").mockImplementation(async (_id, patch) => ({ styleGuide: guide = { ...guide, ...patch } as StyleGuideRecord })),
    importFile: vi.spyOn(api, "importStyleGuideFile").mockImplementation(async (_file, opts) => ({ imported: true, styleGuide: guide = { ...guide, name: opts?.name?.split(".")[0] ?? "kit" } })),
    upload: vi.spyOn(api, "uploadStyleGuideAsset").mockImplementation(async (_id, _file, name) => {
      const asset = { id: `sga_${guide.assets.length}`, name: name!, size: 9 };
      guide = { ...guide, assets: [...guide.assets, asset] };
      return { asset, styleGuide: guide };
    }),
    send: vi.spyOn(api, "editStyleGuide").mockResolvedValue({ task }),
  };
}
/** Makes the next call wait until it is let through. */
function hold<A extends unknown[], R>(call: { getMockImplementation(): ((...args: A) => Promise<R>) | undefined; mockImplementationOnce(fn: (...args: A) => Promise<R>): unknown }) {
  const answer = call.getMockImplementation()!;
  let letThrough!: () => void;
  const held = new Promise<void>(resolve => { letThrough = resolve; });
  call.mockImplementationOnce(async (...args) => { await held; return answer(...args); });
  return () => act(async () => letThrough());
}
const type = (field: HTMLInputElement | HTMLTextAreaElement, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, value);
  field.dispatchEvent(new Event("input", { bubbles: true }));
});
const onStylePage = (el: HTMLElement) => ({
  box: el.querySelector<HTMLTextAreaElement>("textarea")!,
  name: el.querySelector<HTMLInputElement>("#sg-name")!,
  isDefault: el.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Use as default style"]')!,
  files: () => [...el.querySelectorAll(".composer-file-name")].map(n => n.textContent),
  drop: (path: string) => act(async () => dropTargets.get(el.querySelector(".skill-editor-body")!)!.drop([path])),
  send: () => act(async () => el.querySelector<HTMLButtonElement>('button[aria-label="Send"]')!.click()),
  rename: async (name: string) => {
    const field = el.querySelector<HTMLInputElement>("#sg-name")!;
    await act(async () => field.focus());
    await type(field, name);
    await act(async () => field.blur());
  },
});

it.each(["/settings/styles/new", "/settings/styles/sg_one"])("keeps a file dropped while a message is sending for the next one, from %s", async path => {
  const engine = engineWithOneStyle(path.endsWith("sg_one") ? { ...sampleStyle, id: "sg_one" } : undefined);
  await showEditor(path, async (el, router) => {
    const page = onStylePage(el);
    await attachFile(el, "logo.mov");
    const uploaded = hold(engine.upload);
    await page.send();
    await page.drop("/Users/me/whoosh.wav");
    expect(page.files()).toEqual(["logo.mov", "whoosh.wav"]);
    await uploaded();
    expect(engine.send).toHaveBeenCalledExactlyOnceWith("sg_one", expect.objectContaining({ attachments: [expect.objectContaining({ name: "logo.mov" })] }));
    expect(router.state.location.pathname).toBe("/settings/styles/sg_one");
    expect(page.files()).toEqual(["whoosh.wav"]);
    await page.send();
    expect(engine.send).toHaveBeenLastCalledWith("sg_one", expect.objectContaining({ attachments: [expect.objectContaining({ name: "whoosh.wav" })] }));
    expect(page.files()).toEqual([]);
  });
});

it("plays a video sting from its row for as long as it is, with the cut under its middle", async () => {
  engineWithOneStyle({
    ...sampleStyle, id: "sg_one",
    assets: [{ id: "sga_wipe", name: "wipe.webm", size: 9, mime: "video/webm" }],
    graphics: [{ id: "gfx_wipe", name: "Logo wipe", kind: "sting", assetId: "sga_wipe", editableText: false, duration: 2, usageRule: "" }],
    transitions: [{ id: "tr_wipe", name: "Between topics", type: "sting", duration: 0.4, direction: "left", graphicId: "gfx_wipe", usageRule: "", isDefault: true }],
  });
  await showEditor("/settings/styles/sg_one", async el => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "requestAnimationFrame", "cancelAnimationFrame", "performance"] });
    try {
      await act(async () => [...el.querySelectorAll("button")].find(b => b.textContent?.includes("Between topics"))!.click());
      const seen = async (ms: number) => {
        await act(async () => { vi.advanceTimersByTime(ms); });
        return el.querySelector<HTMLElement>(".sg-ab-clip.is-b")!.style.opacity;
      };
      expect([await seen(250 + 900), await seen(200)]).toEqual(["0", "1"]);
    } finally {
      vi.useRealTimers();
    }
  });
});

it("moves a request typed on New style to the style a dropped file makes, and starts the next new style empty", async () => {
  engineWithOneStyle();
  await showEditor("/settings/styles/new", async (el, router) => {
    const words = "Use this kit, but with teal accents";
    await type(onStylePage(el).box, words);
    await onStylePage(el).drop("/styles/kit.style.json");
    expect(router.state.location.pathname).toBe("/settings/styles/sg_one");
    expect(onStylePage(el).box.value).toBe(words);
    await act(async () => router.navigate("/p/prj_1"));
    await act(async () => router.navigate("/settings/styles/new"));
    expect(onStylePage(el).box.value).toBe("");
  });
});

it("keeps the name and Default chosen on New style when a dropped file makes it", async () => {
  const engine = engineWithOneStyle();
  await showEditor("/settings/styles/new", async (el, router) => {
    await onStylePage(el).rename("Acme Brand");
    await act(async () => onStylePage(el).isDefault.click());
    await onStylePage(el).drop("/styles/kit.style.json");
    expect(router.state.location.pathname).toBe("/settings/styles/sg_one");
    expect(engine.guide()).toMatchObject({ name: "acme-brand", isDefault: true });
    expect([onStylePage(el).name.value, onStylePage(el).isDefault.getAttribute("aria-checked")]).toEqual(["acme-brand", "true"]);
  });
});

it("says why the name typed on New style can't be used when a dropped file makes it", async () => {
  const engine = engineWithOneStyle();
  engine.update.mockRejectedValueOnce(new Error("A style named @acme already exists"));
  await showEditor("/settings/styles/new", async (el, router) => {
    await onStylePage(el).rename("acme");
    await onStylePage(el).drop("/styles/kit.style.json");
    expect(router.state.location.pathname).toBe("/settings/styles/sg_one");
    expect([onStylePage(el).name.value, el.querySelector('[role="alert"]')?.textContent]).toEqual(["acme", "A style named @acme already exists"]);
  });
});

it("leaves the words of another new style where they are when an import begun before it ends", async () => {
  const engine = engineWithOneStyle();
  await showEditor("/settings/styles/new", async (el, router) => {
    await type(onStylePage(el).box, "Use this kit");
    const imported = hold(engine.importFile);
    await onStylePage(el).drop("/styles/kit.style.json");
    await act(async () => router.navigate("/p/prj_1"));
    await act(async () => router.navigate("/settings/styles/new"));
    await type(onStylePage(el).box, "A quiet documentary look");
    await imported();
    expect(router.state.location.pathname).toBe("/settings/styles/new");
    expect(onStylePage(el).box.value).toBe("A quiet documentary look");
  });
});

it("saves a name and Default chosen after a new style's first message failed", async () => {
  const engine = engineWithOneStyle();
  engine.send.mockRejectedValueOnce(new Error("Create a project first"));
  await showEditor("/settings/styles/new", async (el, router) => {
    await type(onStylePage(el).box, "Bold editorial captions");
    await onStylePage(el).send();
    expect(el.textContent).toContain("Create a project first");
    await onStylePage(el).rename("Acme");
    await act(async () => onStylePage(el).isDefault.click());
    expect(engine.guide()).toMatchObject({ name: "acme", isDefault: true });
    await onStylePage(el).send();
    expect(router.state.location.pathname).toBe("/settings/styles/sg_one");
    expect(engine.create).toHaveBeenCalledOnce();
    expect(engine.guide()).toMatchObject({ name: "acme", isDefault: true });
    expect([onStylePage(el).name.value, onStylePage(el).isDefault.getAttribute("aria-checked")]).toEqual(["acme", "true"]);
  });
});

it("saves a name and Default chosen while a new style's files upload, and keeps a name still being typed when it opens", async () => {
  const engine = engineWithOneStyle();
  await showEditor("/settings/styles/new", async (el, router) => {
    await type(onStylePage(el).box, "Bold editorial captions");
    await attachFile(el, "logo.mov");
    const made = hold(engine.create), uploaded = hold(engine.upload);
    await onStylePage(el).send();
    // There is no style yet to keep either.
    expect([onStylePage(el).name.disabled, onStylePage(el).isDefault.disabled]).toEqual([true, true]);
    await made();
    await onStylePage(el).rename("Acme");
    await act(async () => onStylePage(el).isDefault.click());
    expect(engine.guide()).toMatchObject({ name: "acme", isDefault: true });
    await type(onStylePage(el).name, "acme brand");
    await uploaded();
    expect(router.state.location.pathname).toBe("/settings/styles/sg_one");
    expect([onStylePage(el).name.value, onStylePage(el).isDefault.getAttribute("aria-checked")]).toEqual(["acme brand", "true"]);
  });
});

it("sends a request to the style a dropped file is still making, not to another one", async () => {
  const engine = engineWithOneStyle();
  await showEditor("/settings/styles/new", async (el, router) => {
    await type(onStylePage(el).box, "Use this kit, but with teal accents");
    const imported = hold(engine.importFile);
    await onStylePage(el).drop("/styles/kit.style.json");
    await onStylePage(el).send();
    await imported();
    expect(router.state.location.pathname).toBe("/settings/styles/sg_one");
    expect([engine.create.mock.calls.length, engine.send.mock.calls.length]).toEqual([0, 0]);
    await onStylePage(el).send();
    expect(engine.send).toHaveBeenCalledExactlyOnceWith("sg_one", expect.objectContaining({ prompt: "Use this kit, but with teal accents" }));
    expect(onStylePage(el).box.value).toBe("");
  });
});

it("empties the box of what it sent when a style file dropped meanwhile opened the new style first", async () => {
  const engine = engineWithOneStyle();
  await showEditor("/settings/styles/new", async (el, router) => {
    await type(onStylePage(el).box, "Bold editorial captions");
    await attachFile(el, "logo.mov");
    const uploaded = hold(engine.upload);
    await onStylePage(el).send();
    await onStylePage(el).drop("/styles/kit.style.json");
    expect(engine.importFile).toHaveBeenCalledExactlyOnceWith({ path: "/styles/kit.style.json" }, expect.objectContaining({ styleGuideId: "sg_one" }));
    expect(router.state.location.pathname).toBe("/settings/styles/sg_one");
    await uploaded();
    expect(engine.send).toHaveBeenCalledExactlyOnceWith("sg_one", expect.objectContaining({ prompt: "Bold editorial captions" }));
    expect([onStylePage(el).box.value, onStylePage(el).files()]).toEqual(["", []]);
  });
});

it.each(["first", "last"])("puts a style file dropped while the sent style is being made into that style, when the import ends %s", async when => {
  const engine = engineWithOneStyle();
  engine.importFile.mockImplementation(async (_file, opts) => ({ imported: true, styleGuide: { ...engine.guide(), id: opts?.styleGuideId ?? "sg_two" } }));
  await showEditor("/settings/styles/new", async (el, router) => {
    await type(onStylePage(el).box, "Bold editorial captions");
    const made = hold(engine.create), sent = hold(engine.send), imported = hold(engine.importFile);
    await onStylePage(el).send();
    await onStylePage(el).drop("/styles/kit.style.json");
    await made();
    for (const done of when === "first" ? [imported, sent] : [sent, imported]) await done();
    expect(router.state.location.pathname).toBe("/settings/styles/sg_one");
    expect(engine.importFile).toHaveBeenCalledExactlyOnceWith({ path: "/styles/kit.style.json" }, expect.objectContaining({ styleGuideId: "sg_one" }));
    expect(engine.send).toHaveBeenCalledExactlyOnceWith("sg_one", expect.objectContaining({ prompt: "Bold editorial captions" }));
    expect(onStylePage(el).box.value).toBe("");
    expect(el.textContent).toContain("Imported settings from kit.style.json.");
  });
});

it("puts a second style file into the style the first one is still making", async () => {
  const engine = engineWithOneStyle();
  await showEditor("/settings/styles/new", async (el, router) => {
    const imported = hold(engine.importFile);
    await onStylePage(el).drop("/styles/kit.style.json");
    await onStylePage(el).drop("/styles/captions.style.json");
    await imported();
    expect(engine.importFile.mock.calls.map(([, opts]) => opts)).toEqual([{ name: "kit.style.json" }, { name: "captions.style.json", styleGuideId: "sg_one" }]);
    expect(router.state.location.pathname).toBe("/settings/styles/sg_one");
  });
});

it("makes a style from the file dropped meanwhile when the one being sent couldn't be made", async () => {
  const engine = engineWithOneStyle();
  let fail!: (reason: Error) => void;
  engine.create.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
  await showEditor("/settings/styles/new", async (el, router) => {
    await type(onStylePage(el).box, "Bold editorial captions");
    await onStylePage(el).send();
    await onStylePage(el).drop("/styles/kit.style.json");
    await act(async () => fail(new Error("The disk is full")));
    expect(engine.importFile).toHaveBeenCalledExactlyOnceWith({ path: "/styles/kit.style.json" }, { name: "kit.style.json" });
    expect(router.state.location.pathname).toBe("/settings/styles/sg_one");
    // What couldn't be sent waits in its box, and the page says why.
    expect(onStylePage(el).box.value).toBe("Bold editorial captions");
    expect(el.textContent).toContain("The disk is full");
  });
});

it.each(["sending its first message", "importing a style file"])("stays where the editor went while a new style was %s", async what => {
  const engine = engineWithOneStyle();
  await showEditor("/settings/styles/new", async (el, router) => {
    await type(onStylePage(el).box, "Bold editorial captions");
    const done = what.startsWith("sending") ? hold(engine.send) : hold(engine.importFile);
    if (what.startsWith("sending")) await onStylePage(el).send();
    else await onStylePage(el).drop("/styles/kit.style.json");
    await act(async () => router.navigate("/p/prj_1"));
    await done();
    expect(router.state.location.pathname).toBe("/p/prj_1");
    // Its request is on the style: sent, or waiting in its box.
    await act(async () => router.navigate("/settings/styles/sg_one"));
    expect(onStylePage(el).box.value).toBe(what.startsWith("sending") ? "" : "Bold editorial captions");
  });
});
