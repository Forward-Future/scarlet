import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { applyOps, createProject, diffTimelines, makeMediaClip, timelineFromKeepRanges, type EditOp, type MediaClip, type Project, type TimeRange } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "../app.js";
import { localUser } from "../auth.js";
import { sharedVersions } from "../repo/versions.js";
import { proposeChange } from "./changes/propose.js";
import { recordHistoryEdit, rejectEdits } from "./cutHistory.js";
import { storeVersion } from "./timeline.js";

vi.mock("@scarlet/timeline", async original => {
  const all = await original<typeof import("@scarlet/timeline")>();
  return { ...all, diffTimelines: vi.fn(all.diffTimelines) };
});

let dataDir: string;
let app: ScarletApp;
let project: Project;

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "scarlet-turned-down-"));
  app = createApp({ dataDir, env: {}, log: () => {} });
  project = app.ctx.repos.projects.insert(createProject("Long interview"));
});
afterEach(async () => {
  await app.ctx.close();
  await rm(dataDir, { recursive: true, force: true });
});

/** Twelve shots of 5 s of one interview, and what the editor and Scarlet do to them. */
function interview() {
  const { ctx } = app, user = localUser(ctx), { projects, changes } = ctx.repos;
  projects.putMedia(project.id, { id: "camera", name: "interview.mov", kind: "video", path: "camera.mov", duration: 300, hasAudio: true }, "ready");
  const made = timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 5 }]);
  made.tracks[0]!.clips = Array.from({ length: 12 }, (_, i) => makeMediaClip("camera", i * 10, i * 10 + 5, i * 5, { id: `shot${i}` }));
  projects.update(project.id, { head: storeVersion(ctx, project.id, made, { parent: null }).version });
  const head = () => projects.get(project.id)!.head!, branch = projects.get(project.id)!.branch ?? "main";
  const save = (label: string, ops: EditOp[], ranges: TimeRange[], fromVersion = head()) =>
    changes.get(proposeChange(ctx, user, project.id, { fromVersion, description: label, ops, timelineEdits: ranges.map(range => ({ label, range })), autoApprove: true }).change.id)!;
  const reject = (change: ReturnType<typeof save>, spot = 0, more = {}) => rejectEdits(ctx, user, project.id, change.threadId!, [{ changeId: change.id, spot, label: change.description, range: change.timelineEdits![spot]!.range, ...more }], head(), branch).timeline;
  return {
    head, reject,
    /** A look on one shot, which was at `at` on the version it was made on. */
    look: (shot: number, at: number, from?: string) => save("Look", [{ op: "updateClip", clipId: `shot${shot}`, patch: { opacity: 0.5 } }], [{ start: at, end: at + 5 }], from),
    /** Cuts made in one go, first to last. Put them back last first: the places of the others are as they were then. */
    cut: (...cuts: [number, number][]) => {
      const before = head(), joins = cuts.map(([start], i) => cuts.slice(0, i).reduce((at, [from, to]) => at - to + from, start));
      const change = save("Cut", cuts.map(([start, end]) => ({ op: "rippleDelete" as const, start, end })).reverse(), joins.map(at => ({ start: at, end: at })));
      return { id: change.id, reject: (spot = 0) => reject(change, spot, { at: joins[spot], before: { version: before, removed: { start: cuts[spot]![0], end: cuts[spot]![1] } } }) };
    },
    undo: (change: ReturnType<typeof save>) => recordHistoryEdit(ctx, user, project.id, change.appliedVersion!, "revert", head(), branch),
    looks: (tl = ctx.repos.versions.get(project.id, head())!.timeline) => tl.tracks[0]!.clips.map(clip => [clip.id, clip.timelineIn, (clip as MediaClip).opacity ?? 1]),
  };
}

it("puts a cut's footage back without comparing whole videos for each edit undone or turned down since", () => {
  const { look, cut, reject, undo, looks } = interview(), plain = looks();
  const there = look(4, 20), took = cut([20, 25]);
  for (const i of [0, 1, 2]) reject(look(i, i * 5));
  for (const i of [7, 8]) undo(look(i, i * 5 - 5));
  undo(there);
  vi.mocked(diffTimelines).mockClear();
  expect(looks(took.reject())).toEqual(plain);
  // Once, for where the reject itself changed the video.
  expect(diffTimelines).toHaveBeenCalledTimes(1);
});

it("puts a cut's footage back without a look undone since that was made before another save had moved the shot", () => {
  const { head, look, cut, undo, looks } = interview(), early = head();
  cut([0, 10]);
  const plain = looks(), there = look(4, 20, early);
  expect(looks()).toContainEqual(["shot4", 10, 0.5]);
  const took = cut([10, 15]);
  undo(there);
  expect(looks(took.reject())).toEqual(plain);
});

it("reads a pass of cuts as often after many of them were turned down as after one", () => {
  const { cut, looks } = interview(), plain = looks(), pass = cut([1, 2], [11, 12], [21, 22], [31, 32], [41, 42], [51, 52]), read = vi.spyOn(app.ctx.repos.changes, "get");
  const [, second, , , , last] = [5, 4, 3, 2, 1, 0].map(spot => {
    read.mockClear();
    pass.reject(spot);
    return read.mock.calls.filter(([id]) => id === pass.id).length;
  });
  expect(looks()).toEqual(plain);
  expect(last).toBe(second);
});

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value;
}

it("reuses shared timelines on revert and batch reject without mutating cached timelines or leaking rollbacks", () => {
  const { ctx } = app;
  const user = localUser(ctx);
  const { head, look, cut, undo } = interview();
  const branch = ctx.repos.projects.get(project.id)!.branch ?? "main";
  const base = head();
  const first = look(0, 0);
  const cutA = ctx.repos.changes.get(cut([10, 12]).id)!;
  const cutB = ctx.repos.changes.get(cut([20, 22]).id)!;
  const late = look(9, 41);

  const warm = sharedVersions(ctx.repos.versions, project.id);
  const snapshots = new Map<string, string>();
  for (const link of ctx.repos.versions.links(project.id)) {
    const tl = warm(link.version)!;
    snapshots.set(link.version, JSON.stringify(tl));
    deepFreeze(tl);
  }

  const getVersion = vi.spyOn(ctx.repos.versions, "get");
  const getChange = vi.spyOn(ctx.repos.changes, "get");
  const reverted = undo(first);
  const readIds = getVersion.mock.calls.map(([, v]) => v);
  for (const version of [base, cutA.appliedVersion!, cutB.appliedVersion!]) expect(readIds).not.toContain(version);
  for (const changeId of [cutA.id, cutB.id, late.id]) {
    expect(getChange.mock.calls.filter(([id]) => id === changeId).length).toBeLessThanOrEqual(1);
  }
  for (const [version, snap] of snapshots) expect(JSON.stringify(warm(version))).toBe(snap);

  // When head === target, planRevert returns selected.parent directly; the stored result stays isolated from the frozen cache.
  const parentBeforeUndo = warm(late.appliedVersion!)!;
  expect(Object.isFrozen(parentBeforeUndo)).toBe(true);
  getVersion.mockClear();
  const undoneLatest = undo(reverted.change);
  expect(getVersion.mock.calls.map(([, v]) => v)).not.toContain(late.appliedVersion!);
  undoneLatest.timeline.name = "caller copy";
  expect(parentBeforeUndo.name).not.toBe("caller copy");

  // Batch rejecting multiple edits through withoutSaves reuses shared versions and memoizes changes.
  const a = look(6, 26);
  const b = look(7, 31);
  const c = look(8, 36);
  const sweepBase = head();
  const sweepOps: EditOp[] = warm(sweepBase)!.tracks[0]!.clips.map(clip => ({ op: "updateClip", clipId: clip.id, patch: { volume: 0.5 } }));
  const sweepVersion = storeVersion(ctx, project.id, applyOps(warm(sweepBase)!, sweepOps), { parent: sweepBase, changeId: "chg_legacy_sweep" }).version;
  const ts = new Date().toISOString();
  ctx.repos.changes.put({
    id: "chg_legacy_sweep", projectId: project.id, branch, description: "Fade all", author: { type: "agent", id: "codex", name: "Codex" },
    state: "approved", threadId: "thr_sweep", fromVersion: sweepBase, toVersion: sweepVersion, appliedOnto: sweepBase, appliedVersion: sweepVersion,
    ops: sweepOps as unknown as Array<Record<string, unknown>>,
    timelineEdits: [{ label: "1", range: { start: 0, end: 5 } }, { label: "2", range: { start: 5, end: 10 } }, { label: "3", range: { start: 10, end: 15 } }],
    noteIds: [], renders: [], ranges: [{ start: 0, end: 56 }], createdAt: ts, updatedAt: ts,
  });
  ctx.repos.projects.update(project.id, { head: sweepVersion });
  for (const link of ctx.repos.versions.links(project.id)) deepFreeze(warm(link.version)!);

  getVersion.mockClear();
  getChange.mockClear();
  rejectEdits(ctx, user, project.id, a.threadId!, [
    { changeId: a.id, spot: 0, label: "Look", range: { start: 26, end: 31 } },
    { changeId: b.id, spot: 0, label: "Look", range: { start: 31, end: 36 } },
  ], head(), branch);
  const batchRead = getVersion.mock.calls.map(([, v]) => v);
  for (const version of [a.appliedVersion!, b.appliedVersion!, c.appliedVersion!]) expect(batchRead).not.toContain(version);
  expect(getChange.mock.calls.filter(([id]) => id === c.id).length).toBeLessThanOrEqual(1);

  // Collapsed-sweep check in rejectEdits also reuses shared versions instead of calling versions.get.
  for (const link of ctx.repos.versions.links(project.id)) warm(link.version);
  getVersion.mockClear();
  rejectEdits(ctx, user, project.id, "thr_sweep", [
    { changeId: "chg_legacy_sweep", spot: 0, label: "Fade all", range: { start: 0, end: 56 } },
  ], head(), branch);
  expect(getVersion.mock.calls.map(([, v]) => v)).not.toContain(sweepBase);
  expect(getVersion.mock.calls.map(([, v]) => v)).not.toContain(sweepVersion);

  // An uncommitted version read inside an outer transaction that rolls back never enters sharedVersions.
  const firstUncommitted = look(5, 21);
  const secondUncommitted = look(11, 51);
  let intermediateVersion: string | undefined;
  let finalVersion: string | undefined;
  expect(() => ctx.db.transaction(() => {
    const step1 = rejectEdits(ctx, user, project.id, firstUncommitted.threadId!, [
      { changeId: firstUncommitted.id, spot: 0, label: "Look", range: { start: 21, end: 26 } },
    ], head(), branch);
    intermediateVersion = step1.project.head!;
    const step2 = rejectEdits(ctx, user, project.id, secondUncommitted.threadId!, [
      { changeId: secondUncommitted.id, spot: 0, label: "Look", range: { start: 51, end: 56 } },
    ], intermediateVersion, branch);
    finalVersion = step2.project.head!;
    throw new Error("abort batch");
  })()).toThrow("abort batch");
  for (const version of [intermediateVersion!, finalVersion!]) {
    expect(ctx.repos.versions.cachedSize(project.id, version)).toBeUndefined();
    expect(sharedVersions(ctx.repos.versions, project.id)(version)).toBeUndefined();
  }

  // A rolled-back recordHistoryEdit leaves neither the database nor sharedVersions holding its uncommitted version.
  const beforeIds = ctx.repos.versions.ids(project.id);
  let rolledBackVersion: string | undefined;
  const origInsert = ctx.repos.versions.insert.bind(ctx.repos.versions);
  const insertSpy = vi.spyOn(ctx.repos.versions, "insert").mockImplementation((row, validated) => {
    rolledBackVersion = row.version;
    return origInsert(row, validated);
  });
  const putSpy = vi.spyOn(ctx.repos.changes, "put").mockImplementationOnce(() => { throw new Error("abort revert"); });
  expect(() => recordHistoryEdit(ctx, user, project.id, secondUncommitted.appliedVersion!, "revert", head(), branch)).toThrow("abort revert");
  insertSpy.mockRestore();
  putSpy.mockRestore();
  expect(rolledBackVersion).toBeTruthy();
  expect(ctx.repos.versions.ids(project.id)).toEqual(beforeIds);
  expect(ctx.repos.versions.cachedSize(project.id, rolledBackVersion!)).toBeUndefined();
  expect(sharedVersions(ctx.repos.versions, project.id)(rolledBackVersion!)).toBeUndefined();
});
