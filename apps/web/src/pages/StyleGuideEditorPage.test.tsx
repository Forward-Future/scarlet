// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { expect, it, vi } from "vitest";
import type { StyleGuideRecord } from "@scarlet/shared";
import { api } from "../lib/client";
import { desktop } from "../lib/desktop";
import { dropTargets } from "../lib/dropTargets";
import { buildDb } from "../lib/mock/fixtures";
import { useHostsStore } from "../stores/hosts";
import { useStyleGuidesStore } from "../stores/styleGuides";
import { useUiStore } from "../stores/ui";
import { StyleGuideEditorPage } from "./StyleGuideEditorPage";

it("leaves Enter to an input method that is composing the style guide's name", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const now = "2026-11-24T12:00:00.000Z";
  let guide: StyleGuideRecord = { id: "sg_main", name: "channel-brand", description: "", instructions: "", isDefault: false, assets: [], transitions: [], sounds: [], createdAt: now, updatedAt: now };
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
    id: "sg_new", name: "bold-editorial", description: "", instructions: "", isDefault: false, assets: [], transitions: [], sounds: [], createdAt: now, updatedAt: now,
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
    { path: "/settings/style-guides", element: <div>Library</div> },
    { path: "/settings/style-guides/new", element: <StyleGuideEditorPage /> },
    { path: "/settings/style-guides/:styleGuideId", element: <StyleGuideEditorPage /> },
  ], { initialEntries: ["/settings/style-guides/new"] });

  try {
    await act(async () => root.render(<RouterProvider router={router} />));
    const fileInput = el.querySelector<HTMLInputElement>('input[type="file"]')!;
    const file = new File(["png"], "logo.png", { type: "image/png" });
    await act(async () => {
      Object.defineProperty(fileInput, "files", { value: [file], configurable: true });
      fileInput.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const box = el.querySelector<HTMLTextAreaElement>("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, "Bold editorial captions");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });

    // Pressing Escape outside the textarea focuses Send instead of leaving "/settings/style-guides/new" and losing the prompt.
    const nameInput = el.querySelector<HTMLInputElement>("#sg-name")!;
    nameInput.blur();
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    expect(router.state.location.pathname).toBe("/settings/style-guides/new");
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
    expect(router.state.location.pathname).toBe("/settings/style-guides/sg_new");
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
    id: "sg_brand", name: "forward-future-brand-guide", description: "", instructions: "", isDefault: false, assets: [], transitions: [], sounds: [], createdAt: now, updatedAt: now,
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
    { path: "/settings/style-guides", element: <div>Library</div> },
    { path: "/settings/style-guides/new", element: <StyleGuideEditorPage /> },
    { path: "/settings/style-guides/:styleGuideId", element: <StyleGuideEditorPage /> },
  ], { initialEntries: ["/settings/style-guides/new"] });

  try {
    await act(async () => root.render(<RouterProvider router={router} />));
    expect(el.querySelector('button[aria-label="Send"]')).toBeNull();

    // Stage a file without typing any message.
    const fileInput = el.querySelector<HTMLInputElement>('input[type="file"]')!;
    const file = new File(["# Brand guide"], "forward_future_brand_guide.md", { type: "text/markdown" });
    await act(async () => {
      Object.defineProperty(fileInput, "files", { value: [file], configurable: true });
      fileInput.dispatchEvent(new Event("change", { bubbles: true }));
    });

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
    expect(router.state.location.pathname).toBe("/settings/style-guides/sg_brand");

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

it("renders the Tabbed Stage (Graphics, Transitions, Sounds, Color look) and persists edits across tabs", async () => {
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
    const tabs = [...el.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
    expect(tabs.map(t => t.textContent?.trim())).toEqual(["Graphics", "Transitions1", "Sounds1", "Color look"]);
    expect(tabs[0]!.getAttribute("aria-selected")).toBe("true");

    // Switch to Transitions tab
    await act(async () => tabs[1]!.click());
    expect(tabs[1]!.getAttribute("aria-selected")).toBe("true");
    expect(el.textContent).toContain("Section push");
    expect(el.textContent).toContain("Default between sections");
    expect(el.textContent).toContain("Soft whoosh");

    // Switch to Sounds tab and add a built-in starter sound
    await act(async () => tabs[2]!.click());
    expect(el.textContent).toContain("Soft whoosh");
    expect(el.textContent).toContain("-14 dB");
    expect(el.textContent).toContain("Subtle pop");
    const addButtons = [...el.querySelectorAll<HTMLButtonElement>(".sg-starter-card button")].filter(b => b.textContent?.trim() === "Add");
    expect(addButtons.length).toBeGreaterThan(0);
    await act(async () => addButtons[0]!.click());
    expect(update).toHaveBeenCalledWith(guide.id, expect.objectContaining({
      sounds: expect.arrayContaining([
        expect.objectContaining({ id: "sfx_whoosh" }),
        expect.objectContaining({ source: "builtin", builtInId: "subtle-pop" }),
      ]),
    }));

    // Switch to Color look tab and verify prompt-only readouts (no manual sliders or inputs) + Before/After split
    await act(async () => tabs[3]!.click());
    const splitSlider = el.querySelector<HTMLElement>('[role="slider"][aria-label="Before and after split position"]');
    expect(splitSlider).not.toBeNull();
    expect(splitSlider!.getAttribute("aria-valuenow")).toBe("50");
    await act(async () => {
      splitSlider!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
    });
    expect(splitSlider!.getAttribute("aria-valuenow")).toBe("55");
    expect(el.textContent).toContain("Warm Studio");
    expect(el.textContent).toContain("StudioWarm.cube");
    expect(el.textContent).toContain("Warmth");
    expect(el.textContent).toContain("+24");
    expect(el.querySelectorAll(".sg-tab-panel input")).toHaveLength(0);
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
    const fileInput = el.querySelector<HTMLInputElement>('input[type="file"]')!;
    const styleJson = new File([JSON.stringify({ description: "Imported full studio kit" })], "studio.style.json", { type: "application/json" });
    await act(async () => {
      Object.defineProperty(fileInput, "files", { value: [styleJson], configurable: true });
      fileInput.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(importFile).toHaveBeenCalledWith(styleJson, { styleGuideId: "sg_drop", name: "studio.style.json" });
    expect(el.textContent).toContain("Imported settings from studio.style.json.");
    // Tab badges update immediately with the imported transitions, sounds, and color look
    const tabs = [...el.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
    expect(tabs.map(t => t.textContent?.trim())).toEqual(["Graphics", "Transitions1", "Sounds1", "Color look"]);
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
const stageTab = (el: HTMLElement, label: string) => [...el.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(t => t.textContent?.trim().startsWith(label))!;

it("makes a new style guide once for a sound dropped on its Sounds tab, and adds the sound to it", async () => {
  const now = "2026-11-28T10:00:00.000Z";
  const created: StyleGuideRecord = { id: "sg_new", name: "style-guide", description: "", instructions: "", isDefault: false, assets: [], transitions: [], sounds: [], createdAt: now, updatedAt: now };
  const asset = { id: "ast_whoosh", name: "whoosh.wav", size: 2048, mime: "audio/wav", createdAt: now };
  let guide: StyleGuideRecord = created;
  useStyleGuidesStore.setState({ styleGuides: [], status: "ready", error: null });
  const create = vi.spyOn(api, "createStyleGuide").mockImplementation(async () => ({ styleGuide: guide }));
  const upload = vi.spyOn(api, "uploadStyleGuideAsset").mockImplementation(async () => {
    guide = { ...guide, assets: [asset] };
    return { asset, styleGuide: guide, duration: 0.6 };
  });
  vi.spyOn(api, "styleGuide").mockImplementation(async () => ({ styleGuide: guide, edits: [] }));
  const update = vi.spyOn(api, "updateStyleGuide").mockImplementation(async (_id, patch) => {
    guide = { ...guide, ...(patch.sounds && { sounds: patch.sounds }) };
    return { styleGuide: guide };
  });
  await showEditor("/settings/style-guides/new", async (el, router) => {
    await act(async () => stageTab(el, "Sounds").click());
    const zone = el.querySelector<HTMLElement>(".sg-tab-body[data-file-drop]")!;
    await act(async () => dropTargets.get(zone)!.drop(["/Users/me/whoosh.wav"]));
    expect(create).toHaveBeenCalledExactlyOnceWith({ name: "style-guide", isDefault: false });
    expect(upload).toHaveBeenCalledExactlyOnceWith("sg_new", { path: "/Users/me/whoosh.wav" }, "whoosh.wav");
    expect(update).toHaveBeenCalledExactlyOnceWith("sg_new", { sounds: [expect.objectContaining({ name: "whoosh", source: "asset", assetId: "ast_whoosh", duration: 0.6 })] });
    expect(router.state.location.pathname).toBe("/settings/style-guides/sg_new");
    // The page stays on Sounds, with the new sound listed.
    expect(stageTab(el, "Sounds").getAttribute("aria-selected")).toBe("true");
    expect([...el.querySelectorAll('[aria-label="Saved sound effects"] .sg-item-name')].map(n => n.textContent)).toEqual(["whoosh"]);
  });
});

it("takes a removed starter sound off the transition paired with it, so the Transitions tab doesn't name a sound that's gone", async () => {
  const now = "2026-11-28T10:00:00.000Z";
  const push = { id: "tr_push", name: "Section push", type: "push" as const, duration: 0.4, direction: "left" as const, soundId: "sfx_tick", usageRule: "", isDefault: true };
  let guide: StyleGuideRecord = {
    id: "sg_paired", name: "studio-kit", description: "", instructions: "", isDefault: false, assets: [], transitions: [push],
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
    await act(async () => stageTab(el, "Sounds").click());
    await act(async () => el.querySelector<HTMLButtonElement>('[aria-label="Remove Tech tick"]')!.click());
    expect(update).toHaveBeenCalledExactlyOnceWith("sg_paired", { sounds: [], transitions: [{ ...push, soundId: undefined }] });
    await act(async () => stageTab(el, "Transitions").click());
    const chips = [...el.querySelectorAll('[aria-label="Style guide transitions"] .sg-meta-chip')].map(c => c.textContent?.trim());
    expect(chips).toEqual(["Push left · 0.40s"]);
    expect(el.textContent).not.toContain("sfx_tick");
  });
});

it("stops a sound that is playing when the editor leaves its tab", async () => {
  /** An <audio> element as the player drives it. */
  class FakeAudio extends EventTarget {
    static made: FakeAudio[] = [];
    volume = 1;
    currentTime = 0;
    duration = Number.NaN;
    paused = true;
    ended = false;
    constructor(public src: string) { super(); FakeAudio.made.push(this); }
    play() { this.paused = false; return Promise.resolve(); }
    pause() { this.paused = true; }
  }
  vi.stubGlobal("Audio", FakeAudio);
  vi.stubGlobal("requestAnimationFrame", () => 1);
  vi.stubGlobal("cancelAnimationFrame", () => {});
  vi.spyOn(api, "builtInStyleSoundUrl").mockImplementation(id => `/sounds/${id}`);
  const now = "2026-11-28T10:00:00.000Z";
  const guide: StyleGuideRecord = {
    id: "sg_long", name: "studio-kit", description: "", instructions: "", isDefault: false, assets: [], transitions: [],
    sounds: [{ id: "sfx_bed", name: "Long riser", source: "builtin", builtInId: "soft-whoosh", volumeDb: -14, duration: 90, usageRule: "" }],
    createdAt: now, updatedAt: now,
  };
  useStyleGuidesStore.setState({ styleGuides: [guide], status: "ready", error: null });
  vi.spyOn(api, "styleGuide").mockResolvedValue({ styleGuide: guide, edits: [] });
  await showEditor(`/settings/style-guides/${guide.id}`, async el => {
    await act(async () => stageTab(el, "Sounds").click());
    await act(async () => el.querySelector<HTMLButtonElement>('[aria-label="Play Long riser"]')!.click());
    const playing = FakeAudio.made.at(-1)!;
    expect(playing.paused).toBe(false);
    expect(el.querySelector('[aria-label="Stop Long riser"]')).not.toBeNull();
    // Leaving the tab takes the stop control out of view, so the sound stops with it.
    await act(async () => stageTab(el, "Graphics").click());
    expect(playing.paused).toBe(true);
    await act(async () => stageTab(el, "Sounds").click());
    expect(el.querySelector('[aria-label="Stop Long riser"]')).toBeNull();
    expect(el.querySelector('[aria-label="Play Long riser"]')).not.toBeNull();
  });
});

/** A saved style guide's page with Export in its header, in the desktop app or outside it. */
async function withExport(inDesktop: boolean, check: (el: HTMLDivElement, press: () => Promise<void>, guide: StyleGuideRecord) => Promise<void>) {
  const now = "2026-11-28T10:00:00.000Z";
  const guide: StyleGuideRecord = { id: "sg_kit", name: "studio-kit", description: "", instructions: "Keep titles small.", isDefault: false, assets: [], transitions: [], sounds: [], createdAt: now, updatedAt: now };
  useStyleGuidesStore.setState({ styleGuides: [guide], status: "ready", error: null });
  vi.spyOn(api, "styleGuide").mockImplementation(async () => ({ styleGuide: guide, edits: [] }));
  if (inDesktop) (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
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
  await withExport(true, async (el, press) => {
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
  await withExport(true, async (el, press) => {
    await press();
    expect([finish.mock.calls.length, saved, el.querySelector('[role="alert"]')]).toEqual([0, [], null]);
  });
});

it("says why an exported style guide couldn't be saved", async () => {
  downloads();
  vi.spyOn(desktop, "chooseVideoExport").mockResolvedValue({ ticket: 7, path: "/Volumes/Locked/studio-kit.style.json" });
  vi.spyOn(desktop, "finishTextExport").mockRejectedValue("Could not write to the chosen folder (permission denied)");
  await withExport(true, async (el, press) => {
    await press();
    expect(el.querySelector('[role="alert"]')?.textContent).toBe("Could not write to the chosen folder (permission denied)");
    // The next export that works clears it.
    vi.mocked(desktop.finishTextExport).mockResolvedValue("/Users/me/Desktop/studio-kit.style.json");
    await press();
    expect(el.querySelector('[role="alert"]')).toBeNull();
  });
});

it("downloads an exported style guide outside the desktop app", async () => {
  const saved = downloads();
  const choose = vi.spyOn(desktop, "chooseVideoExport");
  vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: vi.fn(() => "blob:style"), revokeObjectURL: vi.fn() }));
  await withExport(false, async (_el, press) => {
    await press();
    expect([saved, choose.mock.calls.length]).toEqual([["studio-kit.style.json"], 0]);
  });
});
