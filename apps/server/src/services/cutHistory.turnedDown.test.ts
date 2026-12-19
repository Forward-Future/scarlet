import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createProject, diffTimelines, makeMediaClip, timelineFromKeepRanges, type EditOp, type MediaClip, type Project, type TimeRange } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "../app.js";
import { localUser } from "../auth.js";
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
