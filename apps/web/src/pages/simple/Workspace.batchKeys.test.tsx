// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fullRenderContext, Task } from "@scarlet/shared";
import { buildDb, PRJ } from "../../lib/mock/fixtures";
import { buildThreads } from "../../lib/threads";
import { api } from "../../lib/client";
import { useProjectStore, type ProjectData } from "../../stores/project";
import { useHostsStore } from "../../stores/hosts";
import { useUiStore } from "../../stores/ui";
import { usePlayerStore } from "../../stores/player";
import { useShortcutsStore } from "../../stores/shortcuts";
import { SimpleWorkspace } from "../SimpleWorkspace";

function stubMedia() {
  Object.defineProperty(HTMLMediaElement.prototype, "pause", { configurable: true, value: vi.fn() });
  Object.defineProperty(HTMLMediaElement.prototype, "play", { configurable: true, value: vi.fn(() => Promise.resolve()) });
  Object.defineProperty(HTMLMediaElement.prototype, "load", { configurable: true, value: vi.fn() });
}

describe("[ and ] with the Video editor (J/K/L) keys", () => {

  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  const oldUi = useUiStore.getState();
  const oldProject = useProjectStore.getState();
  const oldHosts = useHostsStore.getState();

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    stubMedia();
    localStorage.clear();
    useUiStore.setState({ ...oldUi, newLayout: true }, true);
    useShortcutsStore.getState().setPreset("jkl");
    usePlayerStore.setState({ rate: 1 });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    useShortcutsStore.getState().setPreset("default");
    usePlayerStore.setState({ rate: 1 });
    localStorage.clear();
    useUiStore.setState(oldUi, true);
    useProjectStore.setState(oldProject, true);
    useHostsStore.setState(oldHosts, true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  /** A request whose four titles are one grouped row in the edits column. */
  async function open() {
  const db = buildDb();
    const project = db.projects.find(p => p.id === PRJ)!;
    const baseTimeline = structuredClone(db.timelines[project.head!]!);
    const leadClip = baseTimeline.tracks[0]!.clips[0]!;
    if (leadClip.kind === "media") leadClip.sourceOut = leadClip.sourceIn + 180;
    const baseApproved = db.changes.find(c => c.state === "approved") ?? db.changes[0]!;
    const batchChange = {
      ...baseApproved, id: "chg_batch_revise", state: "approved" as const, taskId: "task_batch_revise", appliedVersion: project.head!,
      appliedReview: undefined, approvedSpots: undefined, cutChoices: undefined, noteIds: [], createdAt: "2026-11-24T10:00:00.000Z",
      description: "Added model titles.", ops: [],
    };
    const batchTask = Task.parse({
      id: "task_batch_revise", projectId: PRJ, kind: "edit", agent: "claude",
      instruction: "Add titles for every model", state: "done", createdBy: { type: "human", name: "Editor" },
      changeIds: [batchChange.id], createdAt: "2026-11-24T10:00:00.000Z",
    });
    const batchThread = buildThreads({ changes: [batchChange], tasks: [batchTask], notes: [] })[0]!;
    const data: ProjectData = {
      id: PRJ, project, timeline: baseTimeline, media: project.media, changes: [batchChange], notes: [], renders: db.renders,
      tasks: [batchTask], taskEvents: {}, versions: db.versions[PRJ]!,
      fullRenderKeys: { context: fullRenderContext(project), preview: db.renders.find(r => r.kind === "full")!.key, delivery: "current-delivery" },
    };
    vi.spyOn(window, "matchMedia").mockImplementation(query => ({
      matches: false, media: query, onchange: null,
      addListener: vi.fn(), removeListener: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn(),
    } as unknown as MediaQueryList));
    useHostsStore.setState({ hosts: db.hosts });
    useProjectStore.setState({ current: data, status: "ready", load: vi.fn(), refreshHead: vi.fn(), loadTaskEvents: vi.fn().mockResolvedValue(undefined) });
    vi.spyOn(api, "renders").mockResolvedValue({ renders: [] });
    vi.spyOn(api, "preparePlayback").mockResolvedValue(undefined);
    vi.spyOn(api, "cutPlaybackFile").mockRejectedValue(new Error("Still streaming"));
    vi.spyOn(api, "sourceCaches").mockResolvedValue({ caches: [] });
    vi.spyOn(api, "recordEditReview").mockResolvedValue(undefined);
    vi.spyOn(api, "summarizeBatches").mockResolvedValue({ summaries: {}, pending: [] });
    vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings, transcriptionAvailable: true });
    vi.spyOn(api, "skills").mockResolvedValue({ skills: [] });
    vi.spyOn(api, "waveform").mockImplementation(async (mediaId, from, to) => ({ mediaId, from, to, peaks: [0.2, 0.8] }));
    vi.spyOn(api, "cutReview").mockResolvedValue({ review: null });
    vi.spyOn(api, "retakes").mockResolvedValue({ groups: [] } as never);
    vi.spyOn(api, "threadEdits").mockImplementation(async (_projectId, threadId) => ({
      version: project.head!,
      edits: threadId === batchThread.id ? [
        { changeId: batchChange.id, spot: 0, label: "Haiku title", range: { start: 25, end: 28 }, kind: "graphic", previous: [] },
        { changeId: batchChange.id, spot: 1, label: "Sonnet title", range: { start: 60, end: 63 }, kind: "graphic", previous: [] },
        { changeId: batchChange.id, spot: 2, label: "Hydrogen title", range: { start: 100, end: 103 }, kind: "graphic", previous: [] },
        { changeId: batchChange.id, spot: 3, label: "Neon title", range: { start: 140, end: 143 }, kind: "graphic", previous: [] },
      ] : [],
    }));
    vi.spyOn(api, "createTask").mockRejectedValue(new Error("Not asked"));
    await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
    await act(async () => {});
  }

  const safeRows = () => [...container.querySelectorAll<HTMLButtonElement>('.review-low-body[aria-label="Safe edits"] ol > li > button')];
  const press = (key: string) => act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })); });
  const place = () => container.querySelector(".edit-card-step-count")?.textContent;
  const rate = () => usePlayerStore.getState().rate;

  it("step the grouped card and leave the playback speed alone while the card is open", async () => {
    await open();
    await act(async () => safeRows()[0]!.click());
    await act(async () => {});
    expect(place()).toBe("1 of 4");

    await press("]");
    expect([place(), rate()]).toEqual(["2 of 4", 1]);
    await press("]");
    expect([place(), rate()]).toEqual(["3 of 4", 1]);
    await press("[");
    expect([place(), rate()]).toEqual(["2 of 4", 1]);
    // At the group's first edit there is nowhere to step back to, and the key still isn't the speed's.
    await press("[");
    await press("[");
    expect([place(), rate()]).toEqual(["1 of 4", 1]);
  });

  const pressShift = (key: string) => act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key, shiftKey: true, bubbles: true, cancelable: true })); });
  const keepButtons = () => [...container.querySelectorAll<HTMLButtonElement>(".edit-card .review-actions button")].map(b => b.textContent);
  const shownTitle = () => container.querySelector(".edit-card")?.textContent ?? "";

  it("keep just the edit shown with Keep, and every one with Keep all", async () => {
    await open();
    await act(async () => safeRows()[0]!.click());
    await act(async () => {});
    expect(place()).toBe("1 of 4");
    expect(keepButtons()).toEqual(["Revise", "Keep all 4", "Keep"]);
    expect(shownTitle()).toContain("Haiku title");

    // Keep (A with these keys) keeps only Haiku: the card goes on to the next of the group, which is one smaller.
    await press("a");
    await act(async () => {});
    expect(place()).toBe("1 of 3");
    expect(shownTitle()).toContain("Sonnet title");
    expect(keepButtons()).toEqual(["Revise", "Keep all 3", "Keep"]);

    // Shift with the Keep key keeps the rest of the group at once.
    await pressShift("A");
    await act(async () => {});
    expect(container.querySelector(".edit-card-stepper")).toBeNull();
    // The group's row says Kept a moment before it leaves for Done.
    expect(safeRows().map(r => r.textContent?.endsWith("Kept"))).toEqual([true]);
  });

  it("change the playback speed while no grouped card is open", async () => {
    await open();
    expect(container.querySelector(".edit-card-stepper")).toBeNull();
    await press("]");
    expect(rate()).toBe(usePlayerStore.getState().speedUpRate);
    await press("]");
    expect(rate()).toBe(1);
    await press("[");
    expect(rate()).toBe(0.75);
  });
});
