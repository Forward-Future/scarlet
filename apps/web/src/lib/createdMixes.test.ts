import { describe, expect, it } from "vitest";
import { archivedMixName, CREATED_MIX_OFFER, Task, type BranchSummary, type TaskEvent } from "@scarlet/shared";
import { ProjectSettings } from "@scarlet/timeline";
import { createdMixesForRun, createdMixKey, createdMixSummary } from "./createdMixes";

const baseSettings = ProjectSettings.parse({ width: 1920, height: 1080, fps: 30, sampleRate: 48000, aspect: "16:9" });
const verticalSettings = ProjectSettings.parse({ ...baseSettings, width: 1080, height: 1920, aspect: "9:16" });

const makeTask = (id: string, overrides: Partial<Task> = {}): Task => Task.parse({
  id,
  projectId: "prj_1",
  kind: "edit",
  agent: "claude",
  instruction: "/short",
  state: "done",
  createdBy: { type: "human", name: "Editor" },
  createdAt: "2026-12-07T10:00:00.000Z",
  ...overrides,
});

const createdMixEvent = (
  taskId: string,
  branch: string,
  extra: { branchId?: string; aspect?: string; spawnedTaskId?: string } = {},
): TaskEvent => ({
  id: `ev_${branch}`,
  taskId,
  type: "log",
  text: `Created mix “${branch}”`,
  data: { kind: "editor_progress", offer: CREATED_MIX_OFFER, branch, ...extra },
});

describe("createdMixKey", () => {
  const progress = (id: string): TaskEvent => ({ id, taskId: "tsk_busy", type: "log", text: "Checking the ending", data: { kind: "editor_progress" } });

  it("changes when a run makes a mix, and not when one reports progress", () => {
    const made = createdMixEvent("tsk_parent", "Short");
    const before = createdMixKey({ tsk_parent: [made], tsk_busy: [progress("ev_1")] });
    expect(createdMixKey({ tsk_parent: [made], tsk_busy: [progress("ev_1"), progress("ev_2")] })).toBe(before);
    expect(createdMixKey({ tsk_parent: [made], tsk_busy: [progress("ev_1"), createdMixEvent("tsk_busy", "Square")] })).not.toBe(before);
    expect(createdMixKey()).toBe(createdMixKey({ tsk_busy: [progress("ev_1")] }));
  });
});

describe("createdMixesForRun", () => {
  it("resolves created mix events, tracks renames via branchId, and reports live activity", () => {
    const parent = makeTask("tsk_parent");
    const child = makeTask("tsk_child", {
      state: "running",
      context: { branch: "NSA Short (Renamed)", spawnedFromTaskId: parent.id },
    });
    const branches: BranchSummary[] = [
      { name: "main", branchId: "br_main", head: "v1", settings: baseSettings },
      { name: "NSA Short (Renamed)", branchId: "br_short", head: "v1", settings: verticalSettings },
    ];
    const resolved = createdMixesForRun(
      { root: parent.id, attempts: [parent] },
      {
        events: {
          [parent.id]: [createdMixEvent(parent.id, "NSA Short", { branchId: "br_short", aspect: "9:16", spawnedTaskId: child.id })],
        },
        allTasks: [parent, child],
        branches,
        activeBranch: "main",
        editingPaused: false,
      },
    );
    expect(resolved).toEqual([{
      key: "br_short",
      branch: "NSA Short (Renamed)",
      name: "NSA Short (Renamed)",
      aspect: "9:16",
      removed: false,
      current: false,
      activity: "editing",
    }]);
    expect(createdMixSummary(resolved)).toBe("Created mix · NSA Short (Renamed)");
  });

  it("marks a deleted mix removed without falsely linking to a replacement mix that reused its name", () => {
    const parent = makeTask("tsk_parent");
    const branches: BranchSummary[] = [
      { name: "main", branchId: "br_main", head: "v1", settings: baseSettings },
      { name: "Vertical Short", branchId: "br_replacement", head: "v2", settings: verticalSettings },
    ];
    const resolved = createdMixesForRun(
      { root: parent.id, attempts: [parent] },
      {
        events: { [parent.id]: [createdMixEvent(parent.id, "Vertical Short", { branchId: "br_original", aspect: "9:16" })] },
        allTasks: [parent],
        branches,
        activeBranch: "main",
        editingPaused: false,
      },
    );
    expect(resolved).toEqual([{
      key: "br_original",
      name: "Vertical Short",
      aspect: "9:16",
      removed: true,
      current: false,
    }]);
  });

  it("keeps links openable while branches are still loading", () => {
    const parent = makeTask("tsk_parent");
    const resolved = createdMixesForRun(
      { root: parent.id, attempts: [parent] },
      {
        events: { [parent.id]: [createdMixEvent(parent.id, "Vertical Short", { branchId: "br_short", aspect: "9:16" })] },
        allTasks: [parent],
        branches: undefined,
        activeBranch: "main",
        editingPaused: false,
      },
    );
    expect(resolved).toMatchObject([{
      branch: "Vertical Short",
      name: "Vertical Short",
      aspect: "9:16",
      removed: false,
      current: false,
    }]);
  });

  it("falls back to historical spawnedFromTaskId sibling tasks and unarchives deleted mix names", () => {
    const parent = makeTask("tsk_parent");
    const liveChild = makeTask("tsk_child_live", {
      state: "waiting_for_user",
      question: "Keep the cold open?",
      context: { branch: "Clip 1", spawnedFromTaskId: parent.id },
      createdAt: "2026-12-07T10:01:00.000Z",
    });
    const archivedChild = makeTask("tsk_child_deleted", {
      state: "done",
      context: { branch: archivedMixName("Clip 2"), spawnedFromTaskId: parent.id },
      createdAt: "2026-12-07T10:02:00.000Z",
    });
    const branches: BranchSummary[] = [
      { name: "main", branchId: "br_main", head: "v1", settings: baseSettings },
      { name: "Clip 1", branchId: "br_c1", head: "v1", settings: verticalSettings },
    ];
    const resolved = createdMixesForRun(
      { root: parent.id, attempts: [parent] },
      {
        events: {},
        allTasks: [parent, archivedChild, liveChild],
        branches,
        activeBranch: "main",
        editingPaused: false,
      },
    );
    expect(resolved).toEqual([
      { key: "clip 1:0", branch: "Clip 1", name: "Clip 1", aspect: "9:16", removed: false, current: false, activity: "waiting" },
      { key: "clip 2:1", name: "Clip 2", aspect: undefined, removed: true, current: false },
    ]);
    expect(createdMixSummary(resolved)).toBe("Created 2 mixes");
  });

  it("hides editing/queued activity when project editing is paused, while keeping waiting questions visible", () => {
    const parent = makeTask("tsk_parent");
    const child = makeTask("tsk_child", {
      state: "running",
      context: { branch: "Short", spawnedFromTaskId: parent.id },
    });
    const branches: BranchSummary[] = [
      { name: "main", branchId: "br_main", head: "v1", settings: baseSettings },
      { name: "Short", branchId: "br_short", head: "v1", settings: verticalSettings },
    ];
    const resolved = createdMixesForRun(
      { root: parent.id, attempts: [parent] },
      {
        events: { [parent.id]: [createdMixEvent(parent.id, "Short", { branchId: "br_short", spawnedTaskId: child.id })] },
        allTasks: [parent, child],
        branches,
        activeBranch: "main",
        editingPaused: true,
      },
    );
    expect(resolved[0]?.activity).toBeUndefined();
  });
});
