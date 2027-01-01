import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, vi } from "vitest";
import { fullRenderContext, Task, type ThreadEdit } from "@scarlet/shared";
import { api } from "../../lib/client";
import { buildDb, PRJ } from "../../lib/mock/fixtures";
import { buildThreads } from "../../lib/threads";
import { useHostsStore } from "../../stores/hosts";
import { useProjectStore, type ProjectData } from "../../stores/project";
import { useUiStore } from "../../stores/ui";

export type MockDb = ReturnType<typeof buildDb>;
export type ProjectStoreState = ReturnType<typeof useProjectStore.getState>;

/** Stubs the no-op `HTMLMediaElement` playback methods required under happy-dom. */
export function stubMedia() {
  Object.defineProperty(HTMLMediaElement.prototype, "pause", { configurable: true, value: vi.fn() });
  Object.defineProperty(HTMLMediaElement.prototype, "play", { configurable: true, value: vi.fn(() => Promise.resolve()) });
  Object.defineProperty(HTMLMediaElement.prototype, "load", { configurable: true, value: vi.fn() });
}

/** Stubs `window.matchMedia` with a static `matches` result and spy listeners. */
export function stubMatchMedia(matches = false) {
  return vi.spyOn(window, "matchMedia").mockImplementation(query => ({
    matches,
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  } as unknown as MediaQueryList));
}

export interface WorkspaceHarness {
  readonly container: HTMLDivElement;
  readonly root: Root;
  readonly oldUi: ReturnType<typeof useUiStore.getState>;
  readonly oldProject: ProjectStoreState;
}

/** Registers happy-dom root, media stub, localStorage, and workspace store lifecycle hooks. */
export function createWorkspaceHarness(options: { hosts?: boolean; matchMedia?: boolean } = {}): WorkspaceHarness {
  let container!: HTMLDivElement;
  let root!: Root;
  const oldUi = useUiStore.getState();
  const oldProject = useProjectStore.getState();
  const oldHosts = options.hosts ? useHostsStore.getState() : undefined;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    stubMedia();
    localStorage.clear();
    useUiStore.setState(oldUi, true);
    if (options.matchMedia) stubMatchMedia();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    localStorage.clear();
    useUiStore.setState(oldUi, true);
    useProjectStore.setState(oldProject, true);
    if (oldHosts) useHostsStore.setState(oldHosts, true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  return {
    get container() { return container; },
    get root() { return root; },
    oldUi,
    oldProject,
  };
}

/** Builds a ready `ProjectData` snapshot for the default fixture project with targeted overrides. */
export function makeProjectData(db: MockDb, overrides: Partial<ProjectData> = {}): ProjectData {
  const baseProject = db.projects.find(p => p.id === PRJ)!;
  const preview = db.renders.find(r => r.kind === "full")?.key ?? "empty-preview";
  return {
    id: PRJ,
    project: baseProject,
    timeline: db.timelines[baseProject.head!]!,
    media: baseProject.media,
    changes: db.changes,
    notes: db.notes,
    renders: db.renders,
    tasks: db.tasks,
    taskEvents: db.taskEvents,
    versions: db.versions[PRJ]!,
    fullRenderKeys: { context: fullRenderContext(baseProject), preview, delivery: "current-delivery" },
    ...overrides,
  };
}

/** Returns the standard ready `useProjectStore` patch for mounting `SimpleWorkspace`. */
export function readyProjectState(current: ProjectData, extra: Partial<ProjectStoreState> = {}) {
  return {
    current,
    status: "ready" as const,
    load: vi.fn(),
    refreshHead: vi.fn(),
    loadTaskEvents: vi.fn().mockResolvedValue(undefined),
    ...extra,
  };
}

/** Stubs the baseline `api.*` calls made when mounting `SimpleWorkspace`. */
export function stubWorkspaceApi(db: MockDb, options: { emptyThreadEdits?: string } = {}) {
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
  if (options.emptyThreadEdits !== undefined) {
    vi.spyOn(api, "threadEdits").mockResolvedValue({ version: options.emptyThreadEdits, edits: [] });
  }
}

/** Configures a single approved batch-edit change on a 180s timeline with queued revision task spying. */
export function setupBatchEditWorkspace(buildEdits: (changeId: string) => Omit<ThreadEdit, "at">[]) {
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
  const data = makeProjectData(db, { timeline: baseTimeline, changes: [batchChange], notes: [], tasks: [batchTask], taskEvents: {} });
  stubMatchMedia();
  useHostsStore.setState({ hosts: db.hosts });
  useProjectStore.setState(readyProjectState(data));
  stubWorkspaceApi(db);
  vi.spyOn(api, "threadEdits").mockImplementation(async (_projectId, threadId) => ({
    version: project.head!,
    edits: threadId === batchThread.id ? buildEdits(batchChange.id) : [],
  }));
  // The engine takes the request: the store has the new task before the message box hears it was sent, as in the app.
  const createTask = vi.spyOn(api, "createTask").mockImplementation(async (projectId, body) => ({
    task: Task.parse({
      id: "task_revise_sonnet", projectId, kind: "edit", agent: "claude", instruction: body.instruction, state: "queued",
      createdBy: { type: "human", name: "Editor" }, changeIds: [], createdAt: "2026-11-24T10:05:00.000Z", context: body.context,
    }),
  }));
  return { batchChange, createTask };
}

/** Opens the Done section in the review rail and returns locators for its edit rows and composer aim row. */
export async function openDoneEdits(container: HTMLElement) {
  await act(async () => container.querySelector<HTMLButtonElement>(".review-rail-foot > .review-sec:last-of-type")!.click());
  const appliedRows = () => [...container.querySelectorAll<HTMLButtonElement>('.review-sec-body[aria-label="Done"] button.simple-edit')];
  const aim = () => container.querySelector(".composer-aim-row")?.textContent ?? "";
  return { appliedRows, aim };
}

/** Mounts the mixed safe-plus-flagged batch fixture and opens the "Rocket b-roll" edit from Done. */
export async function openRocketBrollBatch(container: HTMLElement, render: () => Promise<void>) {
  const { batchChange, createTask } = setupBatchEditWorkspace(changeId => [
    { changeId, spot: 0, label: "Opening zoom", range: { start: 25, end: 28 }, kind: "zoom", previous: [] },
    { changeId, spot: 1, label: "Rocket b-roll", range: { start: 60, end: 63 }, kind: "broll", previous: [] },
    { changeId, spot: 2, label: "Hum taken out", range: { start: 100, end: 103 }, kind: "audio", previous: [] },
    { changeId, spot: 3, label: "Sponsor segment", range: { start: 140, end: 143 }, kind: "insert", previous: [], check: "Is the sponsor in the right place?" },
  ]);
  await render();
  await act(async () => {});
  const { appliedRows, aim } = await openDoneEdits(container);
  expect(appliedRows()).toHaveLength(3);
  const rocket = appliedRows().find(r => r.textContent?.includes("Rocket b-roll"))!;
  await act(async () => rocket.click());
  await act(async () => {});
  expect(aim()).toContain("Rocket b-roll");
  return { batchChange, createTask, aim };
}
