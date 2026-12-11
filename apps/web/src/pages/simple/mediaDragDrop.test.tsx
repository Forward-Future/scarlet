// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api } from "../../lib/client";
import { buildDb, PRJ } from "../../lib/mock/fixtures";
import { useAttachmentsStore } from "../../stores/attachments";
import { useMediaDragStore } from "../../stores/mediaDrag";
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

function rect(left: number, top: number, right: number, bottom: number): DOMRect {
  return {
    left, top, right, bottom,
    width: right - left, height: bottom - top,
    x: left, y: top,
    toJSON: () => ({}),
  } as DOMRect;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  useMediaDragStore.getState().cancel();
  useAttachmentsStore.setState({ byProject: {}, mediaByProject: {} });
  usePlayerStore.setState({ time: 0, duration: 0, playing: false, rate: 1 });
  useUiStore.setState({ agentDraft: "", agentContext: null, savedDrafts: {}, draftOwner: null, speaking: false });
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
  const video = project.media.find(m => m.kind === "video")!;
  const logo = project.media.find(m => m.kind === "image")!;
  const withMediaRef = db.tasks.map((t, i) => i === 0
    ? { ...t, context: { ...t.context, mediaIds: [video.id, logo.id] } }
    : t);
  data = {
    id: PRJ, project, timeline: db.timelines[project.head!]!,
    media: project.media, changes: db.changes, notes: db.notes, renders: db.renders,
    tasks: withMediaRef, taskEvents: db.taskEvents, taskEventScopes: {}, taskUsage: {},
    learnings: [],
  };
  useProjectStore.setState({ ...initialStore, current: data });
});

afterEach(() => {
  useMediaDragStore.getState().cancel();
  act(() => { root.unmount(); });
  container.remove();
  useAttachmentsStore.setState({ byProject: {}, mediaByProject: {} });
  useProjectStore.setState(initialStore);
  vi.restoreAllMocks();
});

async function mount() {
  await act(async () => {
    root.render(<MemoryRouter initialEntries={[`/p/${PRJ}?panel=media`]}><SimpleWorkspace /></MemoryRouter>);
  });
  await act(async () => { await vi.dynamicImportSettled(); });
}

function wireLayoutRects() {
  const drawer = container.querySelector<HTMLDialogElement>("dialog.studio-drawer[open]")!;
  const thread = container.querySelector<HTMLElement>(".simple-thread")!;
  const dock = container.querySelector<HTMLElement>(".composer-dock")!;
  vi.spyOn(drawer, "getBoundingClientRect").mockReturnValue(rect(840, 0, 1440, 900));
  vi.spyOn(thread, "getBoundingClientRect").mockReturnValue(rect(0, 54, 380, 900));
  vi.spyOn(dock, "getBoundingClientRect").mockReturnValue(rect(0, 780, 380, 900));
  return { drawer, thread, dock };
}

function pointer(target: EventTarget, type: string, clientX: number, clientY: number) {
  target.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, button: 0, clientX, clientY }));
}

it("drags video, audio, and image assets from the Media shelf into the input box and sends them as context", async () => {
  await mount();
  const { drawer, dock } = wireLayoutRects();

  // Media drawer opens non-modally so chat and the input box stay reachable on the left.
  expect(drawer.classList.contains("is-non-modal")).toBe(true);
  expect(drawer.open).toBe(true);

  const video = data.media.find(m => m.kind === "video")!;
  const audio = data.media.find(m => m.kind === "audio")!;
  const logo = data.media.find(m => m.kind === "image")!;
  const videoCard = drawer.querySelector<HTMLElement>(`[data-media-drag-id="${video.id}"]`)!;
  const videoThumbButton = videoCard.querySelector<HTMLButtonElement>(".media-thumb-button")!;
  const audioCard = drawer.querySelector<HTMLElement>(`[data-media-drag-id="${audio.id}"]`)!;
  const imageTile = drawer.querySelector<HTMLElement>(`[data-media-drag-id="${logo.id}"]`)!;

  // Dragging from the video card's thumbnail starts a media drag, shows the ghost + hint, and lights up the input box.
  await act(async () => { pointer(videoThumbButton, "pointerdown", 1000, 260); });
  expect(document.querySelector("[data-media-drag-ghost]")).toBeNull();
  await act(async () => { pointer(window, "pointermove", 600, 420); });
  expect(document.querySelector("[data-media-drag-ghost]")?.textContent).toContain(video.name);
  expect(dock.classList.contains("is-media-drag-hint")).toBe(true);
  expect(dock.querySelector(".composer-media-hint")?.textContent).toBe("Drop here for context");
  expect(videoCard.classList.contains("is-dragging")).toBe(true);

  // Hovering over the input box shows the active drop overlay.
  await act(async () => { pointer(window, "pointermove", 180, 840); });
  expect(dock.classList.contains("is-media-drop-over")).toBe(true);
  expect(dock.querySelector(".composer-drop.is-media-drop")?.textContent).toContain("Add to your message");
  expect(document.querySelector("[data-media-drag-ghost]")?.classList.contains("is-ready")).toBe(true);

  // Releasing over the input box attaches the video as context without opening Notes mode or closing Media.
  await act(async () => { pointer(window, "pointerup", 180, 840); });
  expect(document.querySelector("[data-media-drag-ghost]")).toBeNull();
  expect(container.querySelector("dialog.studio-drawer[open]")).not.toBeNull();
  expect(container.querySelector(".simple-thread")?.hasAttribute("data-notes-mode")).toBe(false);
  expect(document.activeElement).toBe(dock.querySelector("textarea"));

  // Dragging the audio card and image tile adds them too; dragging the same video again deduplicates.
  for (const el of [audioCard, imageTile, videoCard]) {
    await act(async () => { pointer(el, "pointerdown", 1020, 320); });
    await act(async () => { pointer(window, "pointermove", 180, 840); });
    await act(async () => { pointer(window, "pointerup", 180, 840); });
  }

  const rows = () => Array.from(dock.querySelectorAll<HTMLElement>(".composer-files .composer-file.is-media"));
  expect(rows().map(r => [r.dataset.mediaId, r.dataset.kind, r.querySelector(".composer-file-name")?.textContent])).toEqual([
    [video.id, "video", video.name],
    [audio.id, "audio", audio.name],
    [logo.id, "image", logo.name],
  ]);

  // The attached image opens a full-size preview.
  await act(async () => { rows()[2]!.querySelector<HTMLButtonElement>(".composer-file-preview")!.click(); });
  const preview = document.querySelector<HTMLDialogElement>("dialog.image-preview-dialog[open]");
  expect(preview).not.toBeNull();
  expect(preview!.querySelector(".image-preview-title")?.textContent).toBe(logo.name);
  const large = preview!.querySelector<HTMLImageElement>(".image-preview-img")!;
  const thumb = rows()[2]!.querySelector<HTMLImageElement>("img")!;
  expect(large.src).not.toBe(thumb.src);
  expect(large.style.aspectRatio).toBe(`${logo.width} / ${logo.height}`);
  expect(large.style.backgroundImage).toContain(thumb.getAttribute("src"));
  await act(async () => { large.dispatchEvent(new Event("load")); });
  expect(large.style.backgroundImage).toBe("");
  expect(large.style.aspectRatio).toBe(`${logo.width} / ${logo.height}`);
  await act(async () => { preview!.querySelector<HTMLButtonElement>("[data-close]")!.click(); });

  // Removing the audio asset leaves the video and logo attached.
  await act(async () => { rows()[1]!.querySelector<HTMLButtonElement>(".composer-file-remove")!.click(); });
  expect(rows().map(r => r.dataset.mediaId)).toEqual([video.id, logo.id]);
  expect(container.querySelector("dialog.studio-drawer[open]")).not.toBeNull();

  // Submitting while Scarlet's question is open sends mediaIds on answerTask and clears the staged rows.
  const waitingTask = data.tasks.find(t => t.state === "waiting_for_user")!;
  const answerTask = vi.spyOn(api, "answerTask").mockResolvedValue({ task: { ...waitingTask, state: "queued", question: null } });
  const createTask = vi.spyOn(api, "createTask").mockResolvedValue({ task: data.tasks[0]! });
  const liveDock = () => {
    const el = container.querySelector<HTMLElement>(".composer-dock")!;
    vi.spyOn(el, "getBoundingClientRect").mockReturnValue(rect(0, 780, 380, 900));
    return el;
  };
  const typeAndSend = async (words: string) => {
    const textarea = liveDock().querySelector<HTMLTextAreaElement>("textarea")!;
    await act(async () => {
      const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
      set.call(textarea, words);
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    await act(async () => {});
  };

  await typeAndSend("Use this clip and logo instead");
  expect(answerTask).toHaveBeenCalledWith(
    waitingTask.id,
    "Use this clip and logo instead",
    undefined,
    expect.objectContaining({ agent: "claude", model: "opus" }),
    { mediaIds: [video.id, logo.id], expectedQuestion: { question: waitingTask.question, questionAt: waitingTask.questionAt } },
  );
  expect(liveDock().querySelector(".composer-files")).toBeNull();

  // Dragging audio for a new edit sends context.mediaIds to createTask and clears the staged row.
  await act(async () => { pointer(audioCard, "pointerdown", 1020, 320); });
  await act(async () => { pointer(window, "pointermove", 180, 840); });
  await act(async () => { pointer(window, "pointerup", 180, 840); });
  expect(Array.from(liveDock().querySelectorAll<HTMLElement>(".composer-files .composer-file.is-media")).map(r => r.dataset.mediaId)).toEqual([audio.id]);
  await typeAndSend("Put this music bed under the intro");
  expect(createTask).toHaveBeenCalledWith(PRJ, expect.objectContaining({
    instruction: "Put this music bed under the intro",
    context: expect.objectContaining({ mediaIds: [audio.id] }),
  }));
  expect(liveDock().querySelector(".composer-files")).toBeNull();

  // Sent chat bubbles display their referenced project media pills.
  const sentPills = Array.from(container.querySelectorAll<HTMLElement>(".unit-attachments .unit-attachment.is-media"));
  expect(sentPills.map(p => [p.dataset.mediaId, p.querySelector(".unit-attachment-name")?.textContent])).toEqual([
    [video.id, video.name],
    [logo.id, logo.name],
  ]);
});

it.each([".simple-chat", ".composer-dock textarea", ".simple-stage"])("dismisses Media on a press outside the drawer in %s", async selector => {
  await mount();
  const drawer = container.querySelector<HTMLDialogElement>("dialog.studio-drawer[open]")!;
  await act(() => { pointer(drawer.querySelector("h2")!, "pointerdown", 900, 30); });
  expect(drawer.open).toBe(true);

  await act(() => { pointer(container.querySelector(selector)!, "pointerdown", 180, 400); });
  expect(container.querySelector("dialog.studio-drawer[open]")).toBeNull();
});

it("cancels a media drag on Escape and dismisses Media on Escape at rest", async () => {
  await mount();
  const { drawer, dock } = wireLayoutRects();
  const logo = data.media.find(m => m.kind === "image")!;
  const imageTile = drawer.querySelector<HTMLElement>(`[data-media-drag-id="${logo.id}"]`)!;

  // Escape mid-drag cancels only the drag; the drawer stays open and nothing attaches.
  await act(async () => { pointer(imageTile, "pointerdown", 950, 520); });
  await act(async () => { pointer(window, "pointermove", 180, 840); });
  expect(document.querySelector("[data-media-drag-ghost]")).not.toBeNull();
  await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
  expect(document.querySelector("[data-media-drag-ghost]")).toBeNull();
  expect(container.querySelector("dialog.studio-drawer[open]")).not.toBeNull();
  expect(dock.querySelector(".composer-files")).toBeNull();

  // Pressing Escape when not dragging closes the Media drawer.
  await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
  expect(container.querySelector("dialog.studio-drawer[open]")).toBeNull();
});

it("does not start dragging from inner action buttons or failed media cards", async () => {
  const failed = { ...data.media[0]!, id: "med_failed", name: "corrupt.mov", status: "failed" as const, error: "Invalid data" };
  data = { ...data, media: [...data.media, failed] };
  useProjectStore.setState({ current: data });

  await mount();
  const { drawer, dock } = wireLayoutRects();

  // Failed media card has no drag handle and dragging it does nothing.
  const failedCard = [...drawer.querySelectorAll<HTMLElement>(".media-card")].find(el => el.textContent?.includes("corrupt.mov"))!;
  expect(failedCard.dataset.mediaDragId).toBeUndefined();
  await act(async () => { pointer(failedCard, "pointerdown", 1000, 300); });
  await act(async () => { pointer(window, "pointermove", 180, 840); });
  await act(async () => { pointer(window, "pointerup", 180, 840); });
  expect(dock.querySelector(".composer-files")).toBeNull();

  // Grabbing the Take notes button does not initiate a drag.
  const takeNotesBtn = drawer.querySelector<HTMLButtonElement>(".media-open")!;
  await act(async () => { pointer(takeNotesBtn, "pointerdown", 1000, 220); });
  await act(async () => { pointer(window, "pointermove", 180, 840); });
  expect(document.querySelector("[data-media-drag-ghost]")).toBeNull();
  await act(async () => { pointer(window, "pointerup", 180, 840); });
  expect(dock.querySelector(".composer-files")).toBeNull();
});
