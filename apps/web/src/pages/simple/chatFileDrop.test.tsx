// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api } from "../../lib/client";
import { desktop } from "../../lib/desktop";
import { dropTargets, fileDropZone, listenForFileDrops, setFileDragActive } from "../../lib/dropTargets";
import { buildDb, PRJ } from "../../lib/mock/fixtures";
import { useAttachmentsStore } from "../../stores/attachments";
import { usePlayerStore } from "../../stores/player";
import { useProjectStore, type ProjectData } from "../../stores/project";
import { useUiStore } from "../../stores/ui";
import { SimpleWorkspace } from "../SimpleWorkspace";

vi.mock("../../components/agent/AgentChip", async importOriginal => ({
  ...await importOriginal<typeof import("../../components/agent/AgentChip")>(),
  useAgentAvailability: () => ({ effective: { agent: "claude", model: "opus" }, available: [], none: false, unavailableReason: "" }),
  useModelsConnecting: () => false,
}));

let root: Root;
let container: HTMLDivElement;
let data: ProjectData;
const initialStore = useProjectStore.getState();

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  setFileDragActive(false);
  useAttachmentsStore.setState({ byProject: {} });
  usePlayerStore.setState({ time: 0, duration: 0, playing: false, rate: 1 });
  useUiStore.setState({ agentDraft: "", agentContext: null, savedDrafts: {}, draftOwner: null, notePopover: null, speaking: false });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const db = buildDb();
  vi.spyOn(api, "renders").mockResolvedValue({ renders: [] });
  vi.spyOn(api, "preparePlayback").mockResolvedValue(undefined);
  vi.spyOn(api, "cutPlaybackFile").mockRejectedValue(new Error("Still streaming"));
  vi.spyOn(api, "sourceCaches").mockResolvedValue({ caches: [] });
  vi.spyOn(api, "recordEditReview").mockResolvedValue(undefined);
  vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings, transcriptionAvailable: true });
  vi.spyOn(api, "skills").mockResolvedValue({ skills: [] });
  vi.spyOn(api, "waveform").mockImplementation(async (mediaId, from, to) => ({ mediaId, from, to, peaks: [0.2, 0.8] }));
  vi.spyOn(api, "cutReview").mockResolvedValue({ review: null });
  vi.spyOn(api, "retakes").mockResolvedValue({ groups: [] } as never);
  vi.spyOn(api, "threadEdits").mockRejectedValue(new Error("No engine in this test"));
  const project = db.projects.find(p => p.id === PRJ)!;
  const withAttachments = db.tasks.map((t, i) => i === 0
    ? { ...t, context: { ...t.context, attachments: [
      { id: "att_img", name: "reference.png", size: 1200, mime: "image/png" },
      { id: "att_sfx", name: "whoosh.mp3", size: 4200, mime: "audio/mpeg" },
    ] } }
    : t);
  data = {
    id: PRJ, project, timeline: db.timelines[project.head!]!,
    media: project.media, changes: db.changes, notes: db.notes, renders: db.renders,
    tasks: withAttachments, taskEvents: db.taskEvents, taskEventScopes: {}, taskUsage: {},
    learnings: [],
  };
  useProjectStore.setState({ ...initialStore, current: data });
});

afterEach(() => {
  act(() => { root.unmount(); });
  container.remove();
  setFileDragActive(false);
  useAttachmentsStore.setState({ byProject: {} });
  useProjectStore.setState(initialStore);
  useUiStore.setState({ alphaFeatures: useUiStore.getInitialState().alphaFeatures });
  vi.restoreAllMocks();
});

async function mount() {
  await act(async () => {
    root.render(<MemoryRouter initialEntries={[`/p/${PRJ}`]}><SimpleWorkspace /></MemoryRouter>);
  });
}

it("routes chat drops to message attachments and stage drops to project media", async () => {
  type Drop = Parameters<Parameters<typeof desktop.onDropFiles>[0]>[0];
  let fire!: (event: Drop) => void;
  vi.spyOn(desktop, "onDropFiles").mockImplementation(handler => { fire = handler; return Promise.resolve(() => {}); });
  const uploadAttachment = vi.spyOn(api, "uploadAttachment").mockImplementation(async (_project, file) => {
    const p = (file as { path: string }).path;
    const name = p.split("/").pop()!;
    const mime = name.endsWith(".png") ? "image/png" : "audio/mpeg";
    return { attachment: { id: `att_${name}`, name, size: 128, mime } };
  });
  const importMedia = vi.spyOn(api, "importMedia").mockResolvedValue({ media: data.media[0]! });

  await mount();
  const stop = listenForFileDrops("macos");
  const under = vi.spyOn(document, "elementFromPoint");

  const thread = container.querySelector<HTMLElement>(".simple-thread")!;
  const chatArea = container.querySelector<HTMLElement>(".simple-chat")!;
  const stage = container.querySelector<HTMLElement>(".workspace-stage")!;
  expect(fileDropZone(chatArea)).toBe(thread);
  expect(fileDropZone(container.querySelector(".review-rail"))).toBe(thread);
  expect(fileDropZone(stage)).toBe(stage);
  // The rest of the workspace hands its drops to Media, as the stage does; the chat and the stage stay their own zones.
  expect(fileDropZone(container.querySelector(".simple-header"))).toBe(container.querySelector(".edit-workspace"));

  // Dragging over the chat conversation shows the chat overlay and keeps the stage unobscured (with a quiet hint).
  under.mockReturnValue(chatArea);
  await act(async () => { fire({ type: "enter", paths: ["/Users/me/logo.png", "/Users/me/whoosh.mp3"], position: { x: 100, y: 200 } } as Drop); });
  expect(thread.querySelector(".chat-drop-overlay")?.textContent).toContain("Attach to your message");
  expect(stage.querySelector(".drop-zone-hint")?.textContent).toContain("Drop here to add to media");

  // Dropping onto the chat conversation attaches both image and audio to the message, without adding to media or opening Media drawer.
  await act(async () => { fire({ type: "drop", paths: ["/Users/me/logo.png", "/Users/me/whoosh.mp3"], position: { x: 100, y: 200 } } as Drop); });
  expect(uploadAttachment).toHaveBeenCalledTimes(2);
  expect(uploadAttachment).toHaveBeenNthCalledWith(1, PRJ, { path: "/Users/me/logo.png" });
  expect(uploadAttachment).toHaveBeenNthCalledWith(2, PRJ, { path: "/Users/me/whoosh.mp3" });
  expect(importMedia).not.toHaveBeenCalled();
  expect(container.querySelector("dialog")).toBeNull();
  const pending = Array.from(container.querySelectorAll<HTMLElement>(".composer-files .composer-file"));
  expect(pending.map(el => [el.dataset.kind, el.querySelector(".composer-file-name")?.textContent])).toEqual([
    ["image", "logo.png"],
    ["audio", "whoosh.mp3"],
  ]);

  // Dragging over the video stage highlights only the stage and keeps chat visible with a quiet attach hint.
  under.mockReturnValue(stage);
  await act(async () => { fire({ type: "enter", paths: ["/Users/me/clip.mov"], position: { x: 900, y: 300 } } as Drop); });
  expect(thread.querySelector(".chat-drop-overlay")).toBeNull();
  expect(thread.querySelector(".drop-zone-hint")?.textContent).toContain("Drop in chat to attach");
  expect(dropTargets.get(stage)).toBeDefined();

  // Sent chat messages display their attached images and sounds.
  const sentAttachments = Array.from(container.querySelectorAll<HTMLElement>(".unit-attachments .unit-attachment"));
  expect(sentAttachments.map(el => el.querySelector(".unit-attachment-name")?.textContent)).toEqual(["reference.png", "whoosh.mp3"]);
  expect(sentAttachments[0]!.querySelector("img")?.getAttribute("src")).toContain("/attachments/att_img");
  expect(sentAttachments[0]!.tagName).toBe("BUTTON");
  expect(sentAttachments[1]!.tagName).toBe("SPAN");

  // Clicking a sent image thumbnail opens a modal preview without dismissing or mutating the chat.
  await act(async () => { sentAttachments[0]!.click(); });
  const dialog = document.querySelector<HTMLDialogElement>("dialog.image-preview-dialog[open]");
  expect(dialog).not.toBeNull();
  expect(dialog!.querySelector("img")?.getAttribute("src")).toContain("/attachments/att_img");
  expect(dialog!.querySelector(".image-preview-title")?.textContent).toBe("reference.png");
  await act(async () => { dialog!.querySelector<HTMLButtonElement>("[data-close]")!.click(); });
  expect(document.querySelector("dialog.image-preview-dialog[open]")).toBeNull();

  act(() => { stop(); });
});

it("adds footage dropped over the separate edits column to Media, lighting the stage while it is held there", async () => {
  useUiStore.getState().setAlphaFeatures({ unifiedReview: false });
  type Drop = Parameters<Parameters<typeof desktop.onDropFiles>[0]>[0];
  let fire!: (event: Drop) => void;
  vi.spyOn(desktop, "onDropFiles").mockImplementation(handler => { fire = handler; return Promise.resolve(() => {}); });
  const uploadAttachment = vi.spyOn(api, "uploadAttachment");
  const importMedia = vi.spyOn(api, "importMedia").mockResolvedValue({ media: data.media[0]! });

  await mount();
  const stop = listenForFileDrops("macos");
  const under = vi.spyOn(document, "elementFromPoint");
  const column = container.querySelector<HTMLElement>(".review-rail")!;
  const stage = container.querySelector<HTMLElement>(".workspace-stage")!;
  expect(column).not.toBeNull();

  under.mockReturnValue(column);
  await act(async () => { fire({ type: "enter", paths: ["/Users/me/clip.mov"], position: { x: 500, y: 300 } } as Drop); });
  expect(stage.textContent).toContain("Add to project media");
  await act(async () => { fire({ type: "drop", paths: ["/Users/me/clip.mov"], position: { x: 500, y: 300 } } as Drop); });
  expect(importMedia).toHaveBeenCalled();
  expect(uploadAttachment).not.toHaveBeenCalled();
  expect(stage.textContent).not.toContain("Add to project media");

  act(() => { stop(); });
});
