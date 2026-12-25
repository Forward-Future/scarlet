import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FlagEditRequest, type Task } from "@scarlet/shared";
import { createProject, type Change, type Project } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "../../app.js";
import { localUser } from "../../auth.js";
import { scarletRenderAdapter } from "../../render/scarletRender.js";
import { flagEdit, openFlagsOf, proposeChange } from "../changes.js";
import { createTask } from "../tasks.js";

let directory: string;
let workspace: ScarletApp;
let project: Project;

const by = { type: "human" as const, name: "Editor" };
const author = { type: "human" as const, id: "user_editor", name: "Editor" };

function iso(seconds: number): string {
  return new Date(Date.UTC(2026, 0, 1, 0, 0, 0) + seconds * 1000).toISOString();
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const entry of Object.values(value as Record<string, unknown>)) deepFreeze(entry);
  }
  return value;
}

function makeChange(id: string, overrides: Partial<Change> = {}): Change {
  return {
    id,
    projectId: project.id,
    fromVersion: "v0",
    toVersion: "v1",
    description: `Change ${id}`,
    author,
    noteIds: [],
    ranges: [],
    renders: [],
    state: "approved",
    timelineEdits: [
      { label: "First edit", range: { start: 0, end: 2 } },
      { label: "Second edit", range: { start: 4, end: 6 } },
    ],
    createdAt: iso(1),
    updatedAt: iso(1),
    ...overrides,
  };
}

function newTask(instruction: string, extra: Partial<Parameters<typeof createTask>[1]> = {}): Task {
  return createTask(workspace.ctx, { projectId: project.id, kind: "edit", agent: "codex", instruction, createdBy: by, ...extra });
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "scarlet-edit-reviews-memo-test-"));
  workspace = createApp({
    dataDir: directory,
    skillsSeedDir: join(directory, "empty-seed"),
    env: {},
    log: () => {},
    render: {
      ...scarletRenderAdapter,
      async renderFullCached(p, _tl, _cache, file) {
        writeFileSync(file, JSON.stringify(p.settings));
      },
    },
  });
  workspace.ctx.speakers.beside = false;
  project = workspace.ctx.repos.projects.insert(createProject("Memo test"));
});

afterEach(async () => {
  await workspace.ctx.close();
  rmSync(directory, { recursive: true, force: true });
});

it("reads changes through changes.shared when omitted and honors an explicit changes list", () => {
  const { ctx } = workspace;
  const task = newTask("Check cut");
  ctx.repos.changes.put(makeChange("chg_db", {
    taskId: task.id,
    threadId: task.id,
    flags: [{ spot: 0, check: "From database", taskId: task.id, at: iso(10) }],
  }));

  const sharedSpy = vi.spyOn(ctx.repos.changes, "shared");
  const selectSpy = vi.spyOn(ctx.repos.changes, "select");

  expect(openFlagsOf(ctx, project.id, task)).toEqual([
    { changeId: "chg_db", spot: 0, check: "From database", label: "First edit" },
  ]);
  expect(sharedSpy).toHaveBeenCalledTimes(1);
  expect(sharedSpy).toHaveBeenCalledWith("project_id = ?", [project.id]);
  expect(selectSpy).not.toHaveBeenCalled();

  sharedSpy.mockClear();
  selectSpy.mockClear();

  const explicit: readonly Change[] = [
    makeChange("chg_explicit", {
      taskId: task.id,
      threadId: task.id,
      flags: [{ spot: 1, check: "From caller", taskId: task.id, at: iso(12) }],
    }),
  ];
  expect(openFlagsOf(ctx, project.id, task, explicit)).toEqual([
    { changeId: "chg_explicit", spot: 1, check: "From caller", label: "Second edit" },
  ]);
  expect(sharedSpy).not.toHaveBeenCalled();
  expect(selectSpy).not.toHaveBeenCalled();
});

it("still settles flags from a sibling reviewGroup change that has kept set and no flags", () => {
  const { ctx } = workspace;
  const task = newTask("Frame demo");
  const otherThread = newTask("Unrelated thread");

  ctx.repos.changes.put(makeChange("chg_flagged_a", {
    taskId: task.id,
    threadId: task.id,
    reviewGroup: "group-a",
    flags: [
      { spot: 0, check: "Before keep", taskId: task.id, at: iso(10) },
      { spot: 0, check: "At keep", taskId: task.id, at: iso(20) },
      { spot: 0, check: "After keep", taskId: task.id, at: iso(30) },
    ],
  }));
  // No `flags` and non-approved state: must still be loaded to settle `group-a` through iso(20).
  ctx.repos.changes.put(makeChange("chg_kept_sibling_a", {
    taskId: task.id,
    threadId: task.id,
    reviewGroup: "group-a",
    state: "rejected",
    kept: [{ spot: 0, threadId: task.id, at: iso(20), recheck: iso(20) }],
  }));

  // Same reviewGroup key under another thread must not settle the flag.
  ctx.repos.changes.put(makeChange("chg_flagged_b", {
    taskId: task.id,
    threadId: task.id,
    reviewGroup: "group-b",
    flags: [{ spot: 0, check: "Still open", taskId: task.id, at: iso(10) }],
  }));
  ctx.repos.changes.put(makeChange("chg_kept_other_thread", {
    taskId: task.id,
    threadId: otherThread.id,
    reviewGroup: "group-b",
    kept: [{ spot: 0, threadId: otherThread.id, at: iso(50), recheck: iso(50) }],
  }));

  expect(openFlagsOf(ctx, project.id, task)).toEqual([
    { changeId: "chg_flagged_a", spot: 0, check: "After keep", label: "First edit" },
    { changeId: "chg_flagged_b", spot: 0, check: "Still open", label: "First edit" },
  ]);
});

it("memoizes task lookups per call (including missing tasks) in openFlagsOf and reads fresh state across calls", () => {
  const { ctx } = workspace;
  const root = newTask("Run root");
  const attempt1 = newTask("Attempt 1", { resumeRootId: root.id, context: { threadId: root.id } });
  const attempt2 = newTask("Attempt 2", { resumeRootId: root.id, context: { threadId: root.id } });
  const other = newTask("Other run");
  const missing = "task_does_not_exist";

  ctx.repos.changes.put(makeChange("chg_1", {
    taskId: root.id,
    threadId: root.id,
    flags: [
      { spot: 0, check: "From root", taskId: root.id, at: iso(10) },
      { spot: 0, check: "From attempt1", taskId: attempt1.id, at: iso(11) },
      { spot: 0, check: "From other", taskId: other.id, at: iso(12) },
      { spot: 0, check: "From missing", taskId: missing, at: iso(13) },
      { spot: 1, check: "From root again", taskId: root.id, at: iso(14) },
      { spot: 1, check: "From attempt1 again", taskId: attempt1.id, at: iso(15) },
      { spot: 1, check: "From other again", taskId: other.id, at: iso(16) },
      { spot: 1, check: "From missing again", taskId: missing, at: iso(17) },
      { spot: 1, check: "From current attempt", taskId: attempt2.id, at: iso(18) },
    ],
  }));
  ctx.repos.changes.put(makeChange("chg_2", {
    taskId: root.id,
    threadId: root.id,
    flags: [
      { spot: 0, check: "Second change root", taskId: root.id, at: iso(20) },
      { spot: 0, check: "Second change other", taskId: other.id, at: iso(21) },
      { spot: 0, check: "Second change missing", taskId: missing, at: iso(22) },
    ],
  }));

  const getSpy = vi.spyOn(ctx.repos.tasks, "get");
  const first = openFlagsOf(ctx, project.id, attempt2);
  expect(first.map(f => f.check)).toEqual([
    "From root",
    "From attempt1",
    "From root again",
    "From attempt1 again",
    "From current attempt",
    "Second change root",
  ]);
  const countsFor = (id: string) => getSpy.mock.calls.filter(([arg]) => arg === id).length;
  expect(countsFor(root.id)).toBe(1);
  expect(countsFor(attempt1.id)).toBe(1);
  expect(countsFor(other.id)).toBe(1);
  expect(countsFor(missing)).toBe(1);
  expect(countsFor(attempt2.id)).toBe(0);

  // Separate call must see updated task lineage with no cross-call cache.
  ctx.repos.tasks.put({ ...ctx.repos.tasks.get(other.id)!, resumeRootId: root.id });
  ctx.repos.tasks.put({ ...ctx.repos.tasks.get(attempt1.id)!, resumeRootId: undefined });
  getSpy.mockClear();

  const second = openFlagsOf(ctx, project.id, attempt2);
  expect(second.map(f => f.check)).toEqual([
    "From root",
    "From other",
    "From root again",
    "From other again",
    "From current attempt",
    "Second change root",
    "Second change other",
  ]);
  expect(countsFor(root.id)).toBe(1);
  expect(countsFor(attempt1.id)).toBe(1);
  expect(countsFor(other.id)).toBe(1);
  expect(countsFor(missing)).toBe(1);
  expect(countsFor(attempt2.id)).toBe(0);
});

it("memoizes task lookups per call in applyFlag and withdrawFlags and reads fresh state across calls", () => {
  const { ctx } = workspace;
  const user = localUser(ctx);
  ctx.repos.projects.putMedia(project.id, { id: "mic", name: "mic", path: "mic.wav", kind: "audio", duration: 30, hasAudio: true }, "ready");
  const root = newTask("Assemble");
  const attempt1 = newTask("Resume 1", { resumeRootId: root.id, context: { threadId: root.id } });
  const attempt2 = newTask("Resume 2", { resumeRootId: root.id, context: { threadId: root.id } });
  const other = newTask("Other");
  const missing = "task_missing_flag_owner";

  const made = proposeChange(ctx, user, project.id, {
    intent: "requested",
    taskId: root.id,
    description: "Assemble",
    skipRender: true,
    ops: [{ op: "addClip", trackId: "a1", clip: { id: "raw", kind: "media", mediaId: "mic", timelineIn: 0, sourceIn: 0, sourceOut: 30 } }],
    timelineEdits: [{ label: "Opening", range: { start: 0, end: 10 } }],
  }).change;

  const check = "Check the level";
  ctx.repos.changes.put({
    ...made,
    flags: [
      { spot: 0, check, taskId: other.id, at: iso(10), location: { version: made.toVersion, range: { start: 1, end: 2 } } },
      { spot: 0, check, taskId: missing, at: iso(11), location: { version: made.toVersion, range: { start: 1, end: 2 } } },
      { spot: 0, check, taskId: other.id, at: iso(12), location: { version: made.toVersion, range: { start: 1, end: 2 } } },
      { spot: 0, check, taskId: missing, at: iso(13), location: { version: made.toVersion, range: { start: 1, end: 2 } } },
      // Same-run flags with different locations so `find` evaluates `sameRun(attempt1.id)` twice before returning.
      { spot: 0, check, taskId: attempt1.id, at: iso(14), location: { version: made.toVersion, range: { start: 5, end: 6 } } },
      { spot: 0, check, taskId: attempt1.id, at: iso(15), location: { version: made.toVersion, range: { start: 7, end: 8 } } },
    ],
  });

  const getSpy = vi.spyOn(ctx.repos.tasks, "get");
  const countsFor = (id: string) => getSpy.mock.calls.filter(([arg]) => arg === id).length;

  flagEdit(ctx, project.id, attempt2, FlagEditRequest.parse({
    changeId: made.id,
    spot: 0,
    check,
    range: { start: 1, end: 2 },
  }));
  expect(countsFor(other.id)).toBe(1);
  expect(countsFor(missing)).toBe(1);
  expect(countsFor(attempt1.id)).toBe(1);
  expect(ctx.repos.changes.get(made.id)!.flags).toHaveLength(7);

  // withdrawFlags: removes the two attempt1 flags and the one attempt2 flag, looking up each distinct non-self taskId once.
  getSpy.mockClear();
  const withdrawn = flagEdit(ctx, project.id, attempt2, FlagEditRequest.parse({
    changeId: made.id,
    spot: 0,
    withdraw: true,
  }));
  expect(withdrawn).toEqual({ withdrawn: 3, changeId: made.id, spot: 0 });
  expect(countsFor(other.id)).toBe(1);
  expect(countsFor(missing)).toBe(1);
  expect(countsFor(attempt1.id)).toBe(1);
  expect(countsFor(attempt2.id)).toBe(0);
  expect(ctx.repos.changes.get(made.id)!.flags?.map(f => f.taskId)).toEqual([other.id, missing, other.id, missing]);

  // Across separate calls, changing `other`'s resumeRootId is seen immediately by applyFlag and withdrawFlags.
  ctx.repos.tasks.put({ ...ctx.repos.tasks.get(other.id)!, resumeRootId: root.id });
  getSpy.mockClear();
  flagEdit(ctx, project.id, attempt2, FlagEditRequest.parse({
    changeId: made.id,
    spot: 0,
    check,
    range: { start: 1, end: 2 },
  }));
  expect(ctx.repos.changes.get(made.id)!.flags).toHaveLength(4);
  expect(countsFor(other.id)).toBe(1);

  getSpy.mockClear();
  const withdrawnAfter = flagEdit(ctx, project.id, attempt2, FlagEditRequest.parse({
    changeId: made.id,
    spot: 0,
    withdraw: true,
  }));
  expect(withdrawnAfter).toEqual({ withdrawn: 2, changeId: made.id, spot: 0 });
  expect(countsFor(other.id)).toBe(1);
  expect(countsFor(missing)).toBe(1);
  expect(ctx.repos.changes.get(made.id)!.flags?.map(f => f.taskId)).toEqual([missing, missing]);
});

it("does not mutate deeply frozen Change objects passed explicitly or returned from changes.shared", () => {
  const { ctx } = workspace;
  const task = newTask("Frozen check");
  const frozenFlagged = deepFreeze(makeChange("chg_frozen", {
    taskId: task.id,
    threadId: task.id,
    reviewGroup: "frozen-group",
    ops: [{ op: "updateClip", clipId: "c1", patch: { opacity: 0.5 } }],
    flags: [
      { spot: 0, check: "Settled note", taskId: task.id, at: iso(10), location: { version: "v1", range: { start: 0, end: 1 } } },
      { spot: 0, check: "Open note", taskId: task.id, at: iso(30), location: { version: "v1", range: { start: 1, end: 2 } } },
    ],
  }));
  const frozenKept = deepFreeze(makeChange("chg_frozen_kept", {
    taskId: task.id,
    threadId: task.id,
    reviewGroup: "frozen-group",
    kept: [{ spot: 0, threadId: task.id, at: iso(20), recheck: iso(20) }],
  }));
  const frozenList = Object.freeze([frozenFlagged, frozenKept]);

  const expected = [{
    changeId: "chg_frozen",
    spot: 0,
    check: "Open note",
    label: "First edit",
    location: { version: "v1", range: { start: 1, end: 2 } },
  }];

  expect(openFlagsOf(ctx, project.id, task, frozenList)).toEqual(expected);

  vi.spyOn(ctx.repos.changes, "shared").mockReturnValue(frozenList as Change[]);
  expect(openFlagsOf(ctx, project.id, task)).toEqual(expected);
});
