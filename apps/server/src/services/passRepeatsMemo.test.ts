import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Change, MediaClip, Timeline, TimelineOp } from "@scarlet/timeline";

const makeTimeMapSpy = vi.hoisted(() => vi.fn());

vi.mock("@scarlet/timeline", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@scarlet/timeline")>();
  makeTimeMapSpy.mockImplementation(actual.makeTimeMap);
  return {
    ...actual,
    makeTimeMap: ((...args: Parameters<typeof actual.makeTimeMap>) =>
      makeTimeMapSpy(...args)) as typeof actual.makeTimeMap,
  };
});

import { RepeatAuditRequest, type Task } from "@scarlet/shared";
import { applyOps, createProject, emptyTimeline, makeMediaClip, makeTimeMap, makeTrack, planCutReview, reviewedTimeline, type Project } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "../app.js";
import { sharedVersions } from "../repo/versions.js";
import { prepareCutReview } from "./changes.js";
import * as repeatAudit from "./dialogueRepeatAudit.js";
import * as heardSlipsMod from "./heardSlips.js";
import { versionJoins } from "./joinsHeard.js";
import { readPassRepeats } from "./passRepeats.js";
import { appendTaskEvent } from "./tasks.js";
import { storeVersion } from "./timeline.js";

const STARTED_AT = "2026-12-25T10:00:00.000Z";
const AUTHOR = { type: "agent" as const, id: "codex", name: "Codex", model: "sample-model" };

let dataDir: string;
let app: ScarletApp;
let project: Project;

function deepFreeze<T>(value: T, seen = new WeakSet<object>()): T {
  if (!value || typeof value !== "object" || seen.has(value as object)) return value;
  seen.add(value as object);
  for (const key of Object.keys(value as Record<string, unknown>)) {
    deepFreeze((value as Record<string, unknown>)[key], seen);
  }
  return Object.freeze(value);
}

function makeTask(id: string, overrides: Partial<Task> = {}): Task {
  return app.ctx.repos.tasks.put({
    id,
    projectId: project.id,
    kind: "edit",
    agent: "codex",
    model: "sample-model",
    instruction: "Tighten dialogue",
    state: "running",
    createdBy: { type: "human", name: "Editor" },
    startedAt: STARTED_AT,
    context: { threadId: "thr_memo" },
    createdAt: STARTED_AT,
    updatedAt: STARTED_AT,
    ...overrides,
  });
}

function makeChange(id: string, fields: Omit<Change, "id" | "projectId" | "author" | "noteIds" | "ranges" | "renders" | "createdAt" | "updatedAt"> & Partial<Change>): Change {
  return app.ctx.repos.changes.put({
    id,
    projectId: project.id,
    author: AUTHOR,
    noteIds: [],
    ranges: [],
    renders: [],
    createdAt: STARTED_AT,
    updatedAt: STARTED_AT,
    ...fields,
  });
}

function emptyAudit(version: string, overrides: Record<string, unknown> = {}) {
  return {
    version,
    repeats: [],
    silences: [],
    shortPieces: [],
    quietPhrases: [],
    fragments: [],
    unavailable: [],
    joins: [],
    unheardJoins: [],
    readBack: [],
    unreadPlayback: [],
    played: [],
    ...overrides,
  } as unknown as Awaited<ReturnType<typeof repeatAudit.auditDialogueAudio>>;
}

function linearTimeline(projectId: string, duration: number): Timeline {
  return {
    ...emptyTimeline(projectId),
    tracks: [
      { ...makeTrack("video", "V1", "t_v1"), clips: [makeMediaClip("cam", 0, duration, 0, { id: "vc_0" })] },
      { ...makeTrack("audio", "A1", "t_a1"), clips: [makeMediaClip("cam", 0, duration, 0, { id: "ac_0" })] },
    ],
  };
}

function segmentedTimeline(projectId: string, keeps: Array<[number, number]>): Timeline {
  const vClips: MediaClip[] = [];
  const aClips: MediaClip[] = [];
  let cursor = 0;
  keeps.forEach(([start, end], i) => {
    vClips.push(makeMediaClip("cam", start, end, cursor, { id: `vc_${i}` }));
    aClips.push(makeMediaClip("cam", start, end, cursor, { id: `ac_${i}` }));
    cursor += end - start;
  });
  return {
    ...emptyTimeline(projectId),
    tracks: [
      { ...makeTrack("video", "V1", "t_v1"), clips: vClips },
      { ...makeTrack("audio", "A1", "t_a1"), clips: aClips },
    ],
  };
}

function addCam(duration: number) {
  app.ctx.repos.projects.putMedia(project.id, {
    id: "cam",
    name: "cam.mp4",
    path: "cam.mp4",
    kind: "video",
    hasAudio: true,
    duration,
  }, "ready");
}

function countVersionsGet(ctx = app.ctx) {
  const counts = new Map<string, number>();
  const orig = ctx.repos.versions.get.bind(ctx.repos.versions);
  const spy = vi.spyOn(ctx.repos.versions, "get").mockImplementation((pid, version, priorOf) => {
    counts.set(version, (counts.get(version) ?? 0) + 1);
    return orig(pid, version, priorOf);
  });
  return {
    counts,
    spy,
    forVersion: (version: string) => counts.get(version) ?? 0,
    reset: () => counts.clear(),
  };
}

beforeEach(async () => {
  makeTimeMapSpy.mockReset();
  const actual = await vi.importActual<typeof import("@scarlet/timeline")>("@scarlet/timeline");
  makeTimeMapSpy.mockImplementation(actual.makeTimeMap);
  dataDir = await mkdtemp(join(tmpdir(), "scarlet-pass-repeats-memo-"));
  app = createApp({ dataDir, log: () => {} });
  project = app.ctx.repos.projects.insert(createProject("Pass repeats memo"));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await app.ctx.close();
  await rm(dataDir, { recursive: true, force: true });
});

describe("readPassRepeats lookup memoization", () => {
  it("memoizes versionOf and makeTimeMap within a single call across cold, warm, and uncached sizes", async () => {
    addCam(200);
    const v0 = storeVersion(app.ctx, project.id, linearTimeline(project.id, 180), { parent: null, description: "v0" });
    const v1 = storeVersion(app.ctx, project.id, applyOps(v0, [{ op: "rippleDelete", start: 10, end: 15 }]), { parent: v0.version, description: "v1" });
    const v2 = storeVersion(app.ctx, project.id, applyOps(v1, [{ op: "rippleDelete", start: 40, end: 42 }]), { parent: v1.version, description: "v2" });
    app.ctx.repos.projects.update(project.id, { head: v2.version });

    const task = makeTask("tsk_memo_1");
    for (let i = 0; i < 4; i++) {
      appendTaskEvent(app.ctx, task, {
        type: "log",
        text: "",
        data: { kind: "dialogue_preserved", version: i % 2 === 0 ? v0.version : v1.version, ranges: [{ start: 60 + i * 5, end: 62 + i * 5 }] },
      });
    }

    const ops: TimelineOp[] = [];
    const cutReasons: NonNullable<Change["cutReasons"]> = [];
    for (let i = 11; i >= 0; i--) {
      const start = 80 + i * 6;
      const end = start + 1;
      ops.push({ op: "rippleDelete", start, end });
      cutReasons.push({ start, end, reason: `Cut ${i}`, summary: `Pause ${i}` });
    }
    cutReasons.reverse();
    const stagedTo = storeVersion(app.ctx, project.id, applyOps(v1, ops), { parent: v1.version, description: "staged" });
    makeChange("chg_staged", {
      fromVersion: v1.version,
      toVersion: stagedTo.version,
      description: "Staged cuts",
      state: "ready",
      taskId: task.id,
      threadId: "thr_memo",
      ops,
      cutReasons,
      cutAssessments: [{ index: 0, start: cutReasons[0]!.start, end: cutReasons[0]!.end, verdict: "cut", reason: "Clean", summary: "Pause 0" }],
      cutChoices: [{ index: 1, start: cutReasons[1]!.start, end: cutReasons[1]!.end, choice: "keep", at: STARTED_AT }],
    });

    const keptSlips = [
      { id: "slip_h0", mediaId: "cam", source: { start: 2, end: 2.3 }, token: "first" },
      { id: "slip_h1", mediaId: "cam", source: { start: 20, end: 20.3 }, token: "second" },
      { id: "slip_u1", mediaId: "cam", source: { start: 100, end: 100.3 }, token: "third" },
      { id: "slip_u2", mediaId: "cam", source: { start: 110, end: 110.3 }, token: "fourth" },
      { id: "slip_u3", mediaId: "cam", source: { start: 120, end: 120.3 }, token: "fifth" },
      { id: "slip_u4", mediaId: "cam", source: { start: 130, end: 130.3 }, token: "sixth" },
    ];
    appendTaskEvent(app.ctx, task, {
      type: "log",
      text: "",
      data: { kind: "repeat_kept", version: v2.version, ids: keptSlips.map(s => s.id), slips: keptSlips },
    });
    for (const [ver, from, to] of [
      [v0.version, 0, 8],
      [v1.version, 0, 20],
      [v0.version, 25, 35],
      [v1.version, 25, 35],
      [v2.version, 0, 5],
    ] as const) {
      appendTaskEvent(app.ctx, task, {
        type: "log",
        text: "",
        data: { kind: "edit_heard", confirmed: true, version: ver, from, to },
      });
    }

    vi.spyOn(repeatAudit, "auditDialogueAudio").mockResolvedValue(emptyAudit(v2.version, { played: versionJoins(v2) }));
    vi.spyOn(heardSlipsMod, "heardSlips").mockResolvedValue({
      slips: keptSlips.map((s, i) => ({ ...s, at: i * 15 + 1, end: i * 15 + 1.3, heard: `${s.token}—` })),
    });

    const request = RepeatAuditRequest.parse({ version: v2.version, listenSeconds: 60 });
    const reads = countVersionsGet();

    // Call 1: cold sharedVersions (validated cache is warm from storeVersion).
    const first = await readPassRepeats(app.ctx, task, request, new AbortController().signal);
    expect(makeTimeMapSpy).toHaveBeenCalledTimes(2);
    expect(reads.forVersion(v0.version)).toBe(1);
    expect(reads.forVersion(v1.version)).toBe(1);
    expect(reads.forVersion(v2.version)).toBeLessThanOrEqual(2);
    expect(first.unrecommended).toHaveLength(10);

    // Call 2: warm sharedVersions; earlier versions need 0 versions.get calls, while timeMaps stay strictly per-call.
    makeTimeMapSpy.mockClear();
    reads.reset();
    const second = await readPassRepeats(app.ctx, app.ctx.repos.tasks.get(task.id)!, request, new AbortController().signal);
    expect(makeTimeMapSpy).toHaveBeenCalledTimes(2);
    expect(reads.forVersion(v0.version)).toBe(0);
    expect(reads.forVersion(v1.version)).toBe(0);
    expect(reads.forVersion(v2.version)).toBe(1); // resolveTimeline before the transaction
    expect(second).toEqual(first);

    // Call 3: fresh app (cold validated + cold sharedVersions, cachedSize returns undefined inside BEGIN IMMEDIATE).
    // Local per-call map must still cap versions.get at 1 per distinct earlier version.
    const freshApp = createApp({ dataDir, log: () => {} });
    try {
      const freshTask = freshApp.ctx.repos.tasks.put({ ...freshApp.ctx.repos.tasks.get(task.id)!, state: "running", startedAt: STARTED_AT });
      const freshReads = countVersionsGet(freshApp.ctx);
      makeTimeMapSpy.mockClear();
      const third = await readPassRepeats(freshApp.ctx, freshTask, request, new AbortController().signal);
      expect(makeTimeMapSpy).toHaveBeenCalledTimes(2);
      expect(freshReads.forVersion(v0.version)).toBe(1);
      expect(freshReads.forVersion(v1.version)).toBe(1);
      expect(third).toEqual(first);
    } finally {
      await freshApp.ctx.close();
    }
  });

  it("reads changes via changes.shared and never mutates deeply frozen shared timelines or changes", async () => {
    addCam(100);
    const v0 = storeVersion(app.ctx, project.id, linearTimeline(project.id, 90), { parent: null, description: "v0" });
    const restOps: TimelineOp[] = [{ op: "rippleDelete", start: 20, end: 25 }];
    const v1 = storeVersion(app.ctx, project.id, applyOps(v0, restOps), { parent: v0.version, description: "v1" });
    const v2 = storeVersion(app.ctx, project.id, applyOps(v1, [{ op: "rippleDelete", start: 50, end: 52 }]), { parent: v1.version, description: "v2" });
    app.ctx.repos.projects.update(project.id, { head: v2.version });

    const task = makeTask("tsk_frozen");
    const stagedOps: TimelineOp[] = [{ op: "rippleDelete", start: 60, end: 64 }];
    const stagedTo = storeVersion(app.ctx, project.id, applyOps(v1, stagedOps), { parent: v1.version, description: "staged" });

    makeChange("chg_frozen_restored", {
      fromVersion: v0.version,
      toVersion: v1.version,
      description: "Restored cut",
      state: "approved",
      taskId: task.id,
      threadId: "thr_memo",
      ops: restOps,
      restoredCuts: [0],
    });
    makeChange("chg_frozen_ready", {
      fromVersion: v1.version,
      toVersion: stagedTo.version,
      description: "Ready cut",
      state: "ready",
      taskId: task.id,
      threadId: "thr_memo",
      ops: stagedOps,
      cutReasons: [{ start: 60, end: 64, reason: "Pause", summary: "Long pause", held: "Check edge" }],
    });
    appendTaskEvent(app.ctx, task, {
      type: "log",
      text: "",
      data: { kind: "dialogue_preserved", version: v0.version, ranges: [{ start: 5, end: 10 }] },
    });
    appendTaskEvent(app.ctx, task, {
      type: "log",
      text: "",
      data: { kind: "edit_heard", confirmed: true, version: v0.version, from: 0, to: 12 },
    });
    appendTaskEvent(app.ctx, task, {
      type: "log",
      text: "",
      data: { kind: "repeat_kept", version: v2.version, ids: ["slip_1"], slips: [{ id: "slip_1", mediaId: "cam", source: { start: 2, end: 2.3 }, token: "hi" }] },
    });

    // Populate and deeply freeze shared timelines and shared changes (holding references so WeakRefs stay alive).
    const readShared = sharedVersions(app.ctx.repos.versions, project.id);
    const heldTimelines = [v0.version, v1.version, v2.version].map(v => deepFreeze(readShared(v)!));
    const heldChanges = app.ctx.repos.changes.shared("project_id = ?", [project.id]).map(c => deepFreeze(c));
    expect(heldChanges).toHaveLength(2);
    expect(heldTimelines.every(t => Object.isFrozen(t) && Object.isFrozen(t.tracks[0]!.clips))).toBe(true);

    const sharedSpy = vi.spyOn(app.ctx.repos.changes, "shared");
    const selectSpy = vi.spyOn(app.ctx.repos.changes, "select");
    const reads = countVersionsGet();

    vi.spyOn(repeatAudit, "auditDialogueAudio").mockResolvedValue(emptyAudit(v2.version, { played: versionJoins(v2) }));
    vi.spyOn(heardSlipsMod, "heardSlips").mockResolvedValue({
      slips: [{ id: "slip_1", at: 2, end: 2.3, heard: "hi—", mediaId: "cam", source: { start: 2, end: 2.3 }, token: "hi" }],
    });

    const result = await readPassRepeats(app.ctx, task, RepeatAuditRequest.parse({ version: v2.version, listenSeconds: 60 }), new AbortController().signal);
    expect(result.unrecommended).toEqual([
      { changeId: "chg_frozen_ready", index: 0, summary: "Long pause", held: true, start: 58, end: 62 },
    ]);
    expect(sharedSpy).toHaveBeenCalledWith(
      expect.stringContaining("restoredCuts"),
      expect.any(Array),
    );
    expect(selectSpy.mock.calls.some(([where]) => typeof where === "string" && where.includes("restoredCuts"))).toBe(false);
    // prepareCutReview still calls resolveTimeline for chg_frozen_restored (v0, v1), so assert v2 was only read once by resolveTimeline.
    expect(reads.forVersion(v2.version)).toBe(1);
    expect(heldChanges.every(c => Object.isFrozen(c))).toBe(true);
    expect(heldTimelines.every(t => Object.isFrozen(t))).toBe(true);
  });

  it("sees a brand-new firstCut original stored by prepareCutReview mid-call after an earlier miss and does not leak on rollback", async () => {
    addCam(40);
    const empty = storeVersion(app.ctx, project.id, emptyTimeline(project.id), { parent: null, description: "empty" });
    const v1 = storeVersion(app.ctx, project.id, segmentedTimeline(project.id, [[0, 10], [15, 25], [30, 40]]), { parent: empty.version, description: "first cut" });
    const plan = planCutReview(empty, v1, app.ctx.repos.projects.assets(project.id, new Set(["cam"])), undefined, true)!;
    expect(plan.firstCut).toBe(true);
    expect(plan.cuts.map(c => c.removed)).toEqual([{ start: 10, end: 15 }, { start: 25, end: 30 }]);

    // Restore cut 0 ([10, 15]) to form head v2: plays [0, 25] then [30, 40].
    const v2 = storeVersion(app.ctx, project.id, reviewedTimeline(plan, [0]), { parent: v1.version, description: "restored cut 0" });
    app.ctx.repos.projects.update(project.id, { head: v2.version });

    const task = makeTask("tsk_first_cut");
    const firstCutChange = makeChange("chg_first_cut", {
      fromVersion: empty.version,
      toVersion: v1.version,
      firstCut: true,
      description: "Initial assembly",
      state: "approved",
      taskId: task.id,
      threadId: "thr_memo",
      restoredCuts: [0],
    });

    // Discover the exact deterministic version ID storeVersion will assign, then roll back so it does not exist yet.
    let expectedOriginalVersion = "";
    const rollback = new Error("probe-rollback");
    expect(() => app.ctx.db.transaction(() => {
      const { review } = prepareCutReview(app.ctx, firstCutChange);
      expectedOriginalVersion = review!.original.version;
      throw rollback;
    }, "immediate")()).toThrow(rollback);
    expect(expectedOriginalVersion).toBeTruthy();
    expect(app.ctx.repos.versions.get(project.id, expectedOriginalVersion)).toBeNull();

    // Pre-seed dialogue_preserved BEFORE prepareCutReview runs, forcing an earlier miss for expectedOriginalVersion.
    appendTaskEvent(app.ctx, task, {
      type: "log",
      text: "",
      data: { kind: "dialogue_preserved", version: expectedOriginalVersion, ranges: [{ start: 1, end: 4 }] },
    });
    // Also record a kept slip and confirmed edit_heard on expectedOriginalVersion covering [10, 15] to test versionOf post-storeVersion.
    appendTaskEvent(app.ctx, task, {
      type: "log",
      text: "",
      data: { kind: "repeat_kept", version: v2.version, ids: ["slip_orig"], slips: [{ id: "slip_orig", mediaId: "cam", source: { start: 12, end: 12.3 }, token: "well" }] },
    });
    appendTaskEvent(app.ctx, task, {
      type: "log",
      text: "",
      data: { kind: "edit_heard", confirmed: true, version: expectedOriginalVersion, from: 10, to: 15 },
    });

    vi.spyOn(repeatAudit, "auditDialogueAudio").mockResolvedValue(emptyAudit(v2.version, {
      silences: [
        { id: "sil_before_store", start: 1.5, end: 3.5, seconds: 2.0 },
        { id: "sil_restored_cut", start: 11, end: 14, seconds: 3.0 },
      ],
    }));
    vi.spyOn(heardSlipsMod, "heardSlips").mockResolvedValue({
      slips: [{ id: "slip_orig", at: 12, end: 12.3, heard: "well—", mediaId: "cam", source: { start: 12, end: 12.3 }, token: "well" }],
    });

    // Rollback check: unknown keep aborts the transaction after prepareCutReview; nothing may leak into DB or sharedVersions.
    await expect(readPassRepeats(
      app.ctx,
      task,
      RepeatAuditRequest.parse({ version: v2.version, listenSeconds: 60, keep: [{ id: "missing_id", reason: "test" }] }),
      new AbortController().signal,
    )).rejects.toMatchObject({ status: 400, code: "unknown_repeat" });
    expect(app.ctx.repos.versions.get(project.id, expectedOriginalVersion)).toBeNull();
    expect(sharedVersions(app.ctx.repos.versions, project.id)(expectedOriginalVersion)).toBeUndefined();

    // Real call: earlier miss must not hide the freshly stored original from mapRanges or slipHeard.
    const result = await readPassRepeats(
      app.ctx,
      task,
      RepeatAuditRequest.parse({ version: v2.version, listenSeconds: 60 }),
      new AbortController().signal,
    );
    expect(result.silences?.map(s => s.id)).toEqual(["sil_before_store"]);
    expect(result.keptUnheard).toBeUndefined();
    const saved = app.ctx.repos.tasks.get(task.id)!;
    expect(saved.repeatAudit?.left?.some(item => item.kind === "slip" && item.kept)).toBe(false);
    expect(app.ctx.repos.versions.get(project.id, expectedOriginalVersion)).not.toBeNull();
  });

  it("matches exact filtering semantics across preserved, staged, restored, slips, and joins, and skips empty range mappings", async () => {
    addCam(120);
    const vUnused = storeVersion(app.ctx, project.id, linearTimeline(project.id, 100), { parent: null, description: "unused" });
    const v0 = storeVersion(app.ctx, project.id, applyOps(vUnused, [{ op: "rippleDelete", start: 90, end: 95 }]), { parent: vUnused.version, description: "v0" });
    const restOps: TimelineOp[] = [{ op: "rippleDelete", start: 30, end: 34 }];
    const v1 = storeVersion(app.ctx, project.id, applyOps(v0, restOps), { parent: v0.version, description: "v1" });
    const v2 = storeVersion(app.ctx, project.id, applyOps(v1, [{ op: "rippleDelete", start: 10, end: 12 }]), { parent: v1.version, description: "v2" });
    app.ctx.repos.projects.update(project.id, { head: v2.version });

    const task = makeTask("tsk_parity");
    // Empty ranges on vUnused should skip loading vUnused or building a timeMap.
    appendTaskEvent(app.ctx, task, {
      type: "log",
      text: "",
      data: { kind: "dialogue_preserved", version: vUnused.version, ranges: [] },
    });
    // Preserved range on v0 [20, 24] maps to [18, 22] on v2 (after [10, 12] was removed).
    appendTaskEvent(app.ctx, task, {
      type: "log",
      text: "",
      data: { kind: "dialogue_preserved", version: v0.version, ranges: [{ start: 20, end: 24 }] },
    });
    // Preserved range directly on v2 [5, 8] (no timeMap needed).
    appendTaskEvent(app.ctx, task, {
      type: "log",
      text: "",
      data: { kind: "dialogue_preserved", version: v2.version, ranges: [{ start: 5, end: 8 }] },
    });

    // Approved restored cut on v0 [30, 34] (note: removed in v1, so mapping onto v2 returns empty — test a cut that stayed in v2 instead: v0 [40, 44]).
    const v0WithKeep = storeVersion(app.ctx, project.id, applyOps(v0, [{ op: "rippleDelete", start: 40, end: 44 }]), { parent: v0.version, description: "v0WithKeep" });
    makeChange("chg_parity_restored", {
      fromVersion: v0.version,
      toVersion: v0WithKeep.version,
      description: "Restored 40-44",
      state: "approved",
      taskId: task.id,
      threadId: "thr_memo",
      ops: [{ op: "rippleDelete", start: 40, end: 44 }],
      restoredCuts: [0],
    });

    // Staged ready change on v1: cut 0 [50, 53] (kept by choice -> stays in!), cut 1 [60, 63] (assessed provisional -> still staged & unrecommended!), cut 2 [70, 73] (unrecommended -> staged & unrecommended!).
    const readyOps: TimelineOp[] = [
      { op: "rippleDelete", start: 70, end: 73 },
      { op: "rippleDelete", start: 60, end: 63 },
      { op: "rippleDelete", start: 50, end: 53 },
    ];
    const readyTo = storeVersion(app.ctx, project.id, applyOps(v1, readyOps), { parent: v1.version, description: "readyTo" });
    makeChange("chg_parity_ready", {
      fromVersion: v1.version,
      toVersion: readyTo.version,
      description: "Ready cuts",
      state: "ready",
      taskId: task.id,
      threadId: "thr_memo",
      ops: readyOps,
      cutReasons: [
        { start: 50, end: 53, reason: "r0", summary: "Keep me" },
        { start: 60, end: 63, reason: "r1", summary: "Provisional", held: "Check" },
        { start: 70, end: 73, reason: "r2", summary: "Unchecked" },
      ],
      cutChoices: [{ index: 0, start: 50, end: 53, choice: "keep", at: STARTED_AT }],
      cutAssessments: [{ index: 1, start: 60, end: 63, verdict: "keep", provisional: true, reason: "Maybe", summary: "Provisional" }],
    });

    // Kept slips: one heard on v1, one never heard.
    appendTaskEvent(app.ctx, task, {
      type: "log",
      text: "",
      data: {
        kind: "repeat_kept",
        version: v2.version,
        ids: ["rep_kept", "slip_heard", "slip_unheard"],
        slips: [
          { id: "slip_heard", mediaId: "cam", source: { start: 3, end: 3.2 }, token: "yes" },
          { id: "slip_unheard", mediaId: "cam", source: { start: 80, end: 80.2 }, token: "no" },
        ],
      },
    });
    // Confirmed edit_heard on v1 covering [0, 8] (covers slip_heard at 3..3.2, does not cover join at 10).
    appendTaskEvent(app.ctx, task, {
      type: "log",
      text: "",
      data: { kind: "edit_heard", confirmed: true, version: v1.version, from: 0, to: 8 },
    });

    const v0ToV2 = makeTimeMap(v0, v2, 30);
    const v1ToV2 = makeTimeMap(v1, v2, 30);
    expect([v0ToV2(40, "right"), v0ToV2(44, "left")]).toEqual([34, 38]);
    expect([v1ToV2(60, "right"), v1ToV2(63, "left")]).toEqual([58, 61]);
    expect([v1ToV2(70, "right"), v1ToV2(73, "left")]).toEqual([68, 71]);

    const rep = (id: string, f: [number, number], s: [number, number]) => ({
      id,
      phrase: id,
      first: { start: f[0], end: f[1] },
      second: { start: s[0], end: s[1] },
      occurrences: { first: { clipId: "c1", mediaId: "cam", words: [] }, second: { clipId: "c2", mediaId: "cam", words: [] } },
      before: "",
      after: "",
      atJoin: false,
    });

    vi.spyOn(repeatAudit, "auditDialogueAudio").mockResolvedValue(emptyAudit(v2.version, {
      repeats: [
        rep("rep_kept", [1, 2], [2.2, 3]),
        rep("rep_staged", [58.5, 59.5], [59.8, 60.5]),
        rep("rep_both_prot", [5.2, 6], [6.2, 7.5]),
        rep("rep_first_prot", [18.5, 19.5], [23, 24]),
        rep("rep_restored_prot", [34.5, 35.5], [36, 37.5]),
        rep("rep_open", [48.5, 49.5], [50, 50.5]), // inside cut 0 ([50,53] on v1 -> [48,51] on v2), which is kept by choice so NOT staged
      ],
      silences: [
        { id: "sil_prot", start: 18.5, end: 21.5, seconds: 3.0 },
        { id: "sil_staged", start: 68.5, end: 70.5, seconds: 2.0 },
        { id: "sil_open", start: 75, end: 77, seconds: 2.0 },
      ],
      played: versionJoins(v2).slice(0, 1),
    }));
    vi.spyOn(heardSlipsMod, "heardSlips").mockResolvedValue({
      slips: [
        { id: "slip_heard", at: 3, end: 3.2, heard: "yes—", mediaId: "cam", source: { start: 3, end: 3.2 }, token: "yes" },
        { id: "slip_unheard", at: 74, end: 74.2, heard: "no—", mediaId: "cam", source: { start: 80, end: 80.2 }, token: "no" },
      ],
    });

    makeTimeMapSpy.mockClear();
    const reads = countVersionsGet();
    const result = await readPassRepeats(app.ctx, task, RepeatAuditRequest.parse({ version: v2.version, listenSeconds: 60 }), new AbortController().signal);

    // vUnused only had an empty dialogue_preserved list, so it should never be loaded or mapped.
    expect(reads.forVersion(vUnused.version)).toBe(0);
    expect(makeTimeMapSpy).toHaveBeenCalledTimes(2); // v0 and v1 only

    expect(result.heard).toBe(6);
    expect(result.staged).toBe(1);
    expect(result.repeats.map(r => [r.id, (r as { protected?: string }).protected])).toEqual([
      ["rep_first_prot", "first"],
      ["rep_open", undefined],
    ]);
    expect(result.silences?.map(s => s.id)).toEqual(["sil_open"]);
    expect(result.unrecommended).toEqual([
      { changeId: "chg_parity_ready", index: 1, summary: "Provisional", held: true, start: 58, end: 61 },
      { changeId: "chg_parity_ready", index: 2, summary: "Unchecked", start: 68, end: 71 },
    ]);
    expect(result.notHeard?.joins).toBe(1);
    const saved = app.ctx.repos.tasks.get(task.id)!;
    expect(saved.repeatAudit?.left?.filter(item => item.kind === "slip" && item.kept).map(item => item.id)).toEqual(["slip_unheard"]);
  });
});
