import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { buildThreads, threadTimeline } from "@scarlet/shared";
import { applyOps, createProject, emptyTimeline, makeMediaClip, splitJoinOps, timelineFromKeepRanges, type Change, type MediaClip, type Project } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "../app.js";
import { localUser } from "../auth.js";
import { adjustAppliedCut, adjustAppliedEdit, recordHistoryEdit, rejectEdits } from "./cutHistory.js";
import { storeVersion } from "./timeline.js";

let dataDir: string;
let app: ScarletApp;
let project: Project;

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "scarlet-cut-history-"));
  app = createApp({ dataDir, env: {}, log: () => {} });
  project = app.ctx.repos.projects.insert(createProject("Long interview"));
});
afterEach(async () => {
  await app.ctx.close();
  await rm(dataDir, { recursive: true, force: true });
});

it("calls the whole video the video when a restore can't go ahead, and restores as a new version when it can", () => {
  const { ctx } = app;
  const user = localUser(ctx);
  ctx.repos.projects.putMedia(project.id, { id: "camera", name: "interview.mov", kind: "video", path: "camera.mov" }, "ready");
  const first = storeVersion(ctx, project.id, timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 60 }]), { parent: null });
  const second = storeVersion(ctx, project.id, timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 40 }]), { parent: first.version });
  ctx.repos.projects.update(project.id, { head: second.version });
  const branch = ctx.repos.projects.get(project.id)!.branch ?? "main";
  const restore = (version: string, expectedHead: string) => recordHistoryEdit(ctx, user, project.id, version, "restore", expectedHead, branch);
  // Asked for from a video that has moved on since, and for the version the video is on already.
  expect(() => restore(first.version, first.version)).toThrow("The video changed. Try again.");
  expect(() => restore(second.version, second.version)).toThrow("The video is already on this version.");
  expect(ctx.repos.projects.get(project.id)!.head).toBe(second.version);
  // The earlier version comes back as a new one on top: both versions stay.
  const { project: restored, change, timeline } = restore(first.version, second.version);
  expect(change.description).toBe(`Restore · ${first.version}`);
  // The new version's timeline comes back with the answer, so the window needn't read it again.
  expect(timeline.version).toBe(restored.head);
  expect(ctx.repos.versions.summaries(project.id, restored.head).map(v => v.version)).toEqual(expect.arrayContaining([first.version, second.version, restored.head]));
  expect(ctx.repos.versions.summaries(project.id, restored.head).find(v => v.isHead)).toMatchObject({ parent: second.version, duration: 60 });
  const entry = ctx.repos.activity.select("project_id = ? AND type = 'version.restored'", [project.id])[0]!;
  expect(entry.data).toMatchObject({ changeId: change.id, target: first.version, from: second.version, version: restored.head, branch, durationBefore: 40, durationAfter: 60 });
});

it("puts a rejected cut's footage back itself, and refuses a cut whose join it can't find", () => {
  const { ctx } = app;
  const user = localUser(ctx);
  ctx.repos.projects.putMedia(project.id, { id: "camera", name: "interview.mov", kind: "video", path: "camera.mov" }, "ready");
  const first = storeVersion(ctx, project.id, timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 60 }]), { parent: null });
  const cut = storeVersion(ctx, project.id, timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 10 }, { start: 12, end: 40 }, { start: 45, end: 60 }]), { parent: first.version });
  ctx.repos.projects.update(project.id, { head: cut.version });
  const branch = ctx.repos.projects.get(project.id)!.branch ?? "main";
  const pause = { changeId: "chg_pass", spot: 0, label: "Trimmed the pause.", range: { start: 8.5, end: 11.5 }, at: 10, before: { version: first.version, removed: { start: 10, end: 12 } } };
  const reject = (cuts: (typeof pause)[], head = cut.version) => rejectEdits(ctx, user, project.id, "thread", cuts, head, branch);
  // Asked for from a video that has moved on, at a place with no join, and for more footage than the join is missing.
  expect(() => reject([pause], first.version)).toThrow("The video changed. Try again.");
  expect(() => reject([{ ...pause, at: 20 }])).toThrow("This edit can’t be put back as it was.");
  expect(() => reject([{ ...pause, before: { version: first.version, removed: { start: 10, end: 13 } } }])).toThrow("This edit can’t be put back as it was.");
  expect(ctx.repos.projects.get(project.id)!.head).toBe(cut.version);
  // The pause is back and the other cut is as it was: 53 s plus the 2 s it took.
  const { project: after, change, timeline } = reject([pause]);
  expect(timeline.version).toBe(after.head);
  expect(change).toMatchObject({ rejects: true, state: "approved", threadId: "thread", description: "Rejected · Trimmed the pause.",
    timelineEdits: [{ label: "Trimmed the pause.", range: { start: 10, end: 12 }, replaces: { changeId: "chg_pass", spot: 0 } }] });
  const now = ctx.repos.versions.get(project.id, after.head!)!.timeline;
  expect(now.tracks.flatMap(t => t.clips).filter(c => c.kind === "media").map(c => [c.timelineIn, c.sourceIn, c.sourceOut]).sort((a, b) => a[0]! - b[0]!))
    .toEqual(expect.arrayContaining([[0, 0, 40], [40, 45, 60]]));
  expect(ctx.repos.versions.summaries(project.id, after.head).find(v => v.isHead)).toMatchObject({ parent: cut.version, duration: 55 });
  const entry = ctx.repos.activity.select("project_id = ? AND type = 'change.undone'", [project.id])[0]!;
  expect(entry.data).toMatchObject({
    changeId: change.id, threadId: "thread", from: cut.version, version: after.head, branch, durationBefore: 53, durationAfter: 55,
    rejected: [{ changeId: "chg_pass", spot: 0, label: "Trimmed the pause.", range: { start: 8.5, end: 11.5 } }],
  });
});

it("takes a look edit off again itself, undoes a request whose every edit is rejected, and asks Scarlet for the rest", () => {
  const { ctx } = app;
  const user = localUser(ctx);
  ctx.repos.projects.putMedia(project.id, { id: "camera", name: "interview.mov", kind: "video", path: "camera.mov" }, "ready");
  const first = storeVersion(ctx, project.id, timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 10 }, { start: 12, end: 40 }, { start: 45, end: 60 }]), { parent: null });
  const clips = first.tracks.find(t => t.kind === "video")!.clips;
  const punch = { x: 0, y: 0, scale: 1.1, rotation: 0 };
  const ops = [{ op: "updateClip" as const, clipId: clips[1]!.id, patch: { transform: punch } }, { op: "updateClip" as const, clipId: clips[2]!.id, patch: { transform: punch } }];
  const punched = storeVersion(ctx, project.id, applyOps(first, ops), { parent: first.version, changeId: "chg_punch" });
  const base = { projectId: project.id, author: { type: "agent" as const, id: "codex", name: "codex" }, state: "approved" as const, noteIds: [], renders: [], ranges: [],
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  ctx.repos.changes.put({ ...base, id: "chg_punch", description: "Punched in twice", fromVersion: first.version, toVersion: punched.version, appliedOnto: first.version, appliedVersion: punched.version, ops,
    timelineEdits: [{ label: "Punch in on the answer", range: { start: 10, end: 38 } }, { label: "Punch in on the close", range: { start: 38, end: 53 } }] });
  ctx.repos.projects.update(project.id, { head: punched.version });
  const branch = ctx.repos.projects.get(project.id)!.branch ?? "main";
  const scales = (version: string) => ctx.repos.versions.get(project.id, version)!.timeline.tracks.find(t => t.kind === "video")!.clips.map(c => c.kind === "media" && c.transform?.scale);
  const reject = (edits: Parameters<typeof rejectEdits>[4]) => rejectEdits(ctx, user, project.id, "thread", edits, ctx.repos.projects.get(project.id)!.head!, branch);
  const answer = { changeId: "chg_punch", spot: 0, label: "Punch in on the answer", range: { start: 10, end: 38 } };
  const close = { changeId: "chg_punch", spot: 1, label: "Punch in on the close", range: { start: 38, end: 53 } };
  // An edit that has been revised is only known by its latest version: Scarlet is asked.
  expect(() => reject([{ ...answer, revised: true }])).toThrow("This edit can’t be put back as it was.");
  // One of the two punch-ins comes off, and the other stays.
  const one = reject([answer]);
  expect(one.change).toMatchObject({ rejects: true, timelineEdits: [{ label: "Punch in on the answer", replaces: { changeId: "chg_punch", spot: 0 } }] });
  expect(scales(one.project.head!)).toEqual([undefined, undefined, 1.1]);
  // Rejected again, there is nothing of it left to take off.
  expect(() => reject([answer])).toThrow("This edit can’t be put back as it was.");
  // The other comes off the same way.
  expect(scales(reject([close]).project.head!)).toEqual([undefined, undefined, undefined]);
});

it("puts one split edit's sound back on its picture cut itself, and keeps the other", () => {
  const { ctx } = app;
  const user = localUser(ctx);
  for (const id of ["host", "guest"]) ctx.repos.projects.putMedia(project.id, { id, name: `${id}.mov`, kind: "video", path: `${id}.mov`, hasAudio: true, duration: 60 }, "ready");
  const talk = emptyTimeline(project.id);
  talk.tracks[0]!.clips = [makeMediaClip("host", 2, 12, 0, { id: "ask" }), makeMediaClip("guest", 10, 20, 10, { id: "answer" }), makeMediaClip("host", 30, 40, 20, { id: "react" })];
  const first = storeVersion(ctx, project.id, talk, { parent: null });
  const { ops } = splitJoinOps(first, ctx.repos.projects.get(project.id)!.media, 25, [{ at: 10, shift: -0.24 }, { at: 20, shift: 0.5 }]);
  const split = storeVersion(ctx, project.id, applyOps(first, ops), { parent: first.version, changeId: "chg_split" });
  ctx.repos.changes.put({ id: "chg_split", projectId: project.id, description: "Split edits", author: { type: "agent", id: "codex", name: "codex" }, state: "approved", noteIds: [], renders: [], ranges: [],
    fromVersion: first.version, toVersion: split.version, appliedOnto: first.version, appliedVersion: split.version, ops,
    timelineEdits: [{ label: "J cut at 0:10", range: { start: 9.76, end: 10 } }, { label: "L cut at 0:20", range: { start: 20, end: 20.5 } }],
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
  ctx.repos.projects.update(project.id, { head: split.version });
  const { project: after } = rejectEdits(ctx, user, project.id, "thread", [{ changeId: "chg_split", spot: 1, label: "L cut at 0:20", range: { start: 20, end: 20.5 } }],
    split.version, ctx.repos.projects.get(project.id)!.branch ?? "main");
  const tl = ctx.repos.versions.get(project.id, after.head!)!.timeline;
  const clip = (id: string) => tl.tracks.flatMap(t => t.clips).find(c => c.id === id) as MediaClip;
  // The reaction plays its own sound again; the answer's sound still leads into its picture and ends on the cut.
  expect(clip("react").volume).toBe(1);
  const answer = tl.tracks.find(t => t.kind === "audio" && t.clips.some(c => c.kind === "media" && c.mediaId === "guest"))!.clips.find(c => c.kind === "media" && c.mediaId === "guest") as MediaClip;
  expect(answer).toMatchObject({ timelineIn: 9.76, sourceOut: 20, splitEdit: { leads: 0.24 } });
});

it("takes one music dip back with no model, after a later cut split the music it was on, and leaves the other", () => {
  const { ctx } = app;
  const user = localUser(ctx);
  ctx.repos.projects.putMedia(project.id, { id: "camera", name: "interview.mov", kind: "video", path: "camera.mov" }, "ready");
  ctx.repos.projects.putMedia(project.id, { id: "music", name: "bed.wav", kind: "audio", path: "bed.wav" }, "ready");
  const start = timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 60 }]);
  start.tracks.push({ id: "music", kind: "audio", name: "Music", muted: false, hidden: false, clips: [
    makeMediaClip("music", 0, 20, 0, { id: "intro" }), makeMediaClip("music", 100, 120, 40, { id: "outro" })] });
  const first = storeVersion(ctx, project.id, start, { parent: null });
  const dip = [{ time: 2, db: 0, ease: "easeInOut" as const }, { time: 2.3, db: -18, ease: "linear" as const },
    { time: 9, db: -18, ease: "easeInOut" as const }, { time: 9.8, db: 0, ease: "linear" as const }];
  const ops = [{ op: "updateClip" as const, clipId: "intro", patch: { volumeKeyframes: dip } }, { op: "updateClip" as const, clipId: "outro", patch: { volumeKeyframes: dip } }];
  const dipped = storeVersion(ctx, project.id, applyOps(first, ops), { parent: first.version, changeId: "chg_dip" });
  const base = { projectId: project.id, author: { type: "agent" as const, id: "codex", name: "codex" }, state: "approved" as const, noteIds: [], renders: [], ranges: [],
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  ctx.repos.changes.put({ ...base, id: "chg_dip", description: "Dipped the music under speech", fromVersion: first.version, toVersion: dipped.version,
    appliedOnto: first.version, appliedVersion: dipped.version, ops,
    timelineEdits: [{ label: "Dip the intro music", range: { start: 0, end: 20 } }, { label: "Dip the outro music", range: { start: 40, end: 60 } }] });
  // A later cut takes 5–6 s out of every track, through the intro's music.
  const cut = storeVersion(ctx, project.id, applyOps(dipped, [{ op: "rippleDelete", start: 5, end: 6 }]), { parent: dipped.version });
  ctx.repos.projects.update(project.id, { head: cut.version });
  const branch = ctx.repos.projects.get(project.id)!.branch ?? "main";
  const result = rejectEdits(ctx, user, project.id, "thread", [{ changeId: "chg_dip", spot: 0, label: "Dip the intro music", range: { start: 0, end: 19 } }],
    cut.version, branch);
  const music = ctx.repos.versions.get(project.id, result.project.head!)!.timeline.tracks.find(t => t.id === "music")!.clips;
  expect(music.map(c => [c.id === "outro" ? "outro" : "intro", c.kind === "media" && c.volumeKeyframes?.length])).toEqual([["intro", undefined], ["intro", undefined], ["outro", 4]]);
});

it("undoes a request whose only edit is rejected, whatever it changed", () => {
  const { ctx } = app;
  const user = localUser(ctx);
  ctx.repos.projects.putMedia(project.id, { id: "camera", name: "interview.mov", kind: "video", path: "camera.mov" }, "ready");
  const first = storeVersion(ctx, project.id, timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 60 }]), { parent: null });
  const ops = [{ op: "addMarker" as const, marker: { id: "mark", time: 5, text: "Title here" } }];
  const marked = storeVersion(ctx, project.id, applyOps(first, ops), { parent: first.version, changeId: "chg_title" });
  ctx.repos.changes.put({ id: "chg_title", projectId: project.id, description: "Marked a title", author: { type: "agent", id: "codex", name: "codex" }, state: "approved", noteIds: [], renders: [], ranges: [],
    fromVersion: first.version, toVersion: marked.version, appliedOnto: first.version, appliedVersion: marked.version, ops,
    timelineEdits: [{ label: "Title", range: { start: 5, end: 5 } }], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
  ctx.repos.projects.update(project.id, { head: marked.version });
  const { project: after, change } = rejectEdits(ctx, user, project.id, "thread", [{ changeId: "chg_title", spot: 0, label: "Title", range: { start: 5, end: 5 } }],
    marked.version, ctx.repos.projects.get(project.id)!.branch ?? "main");
  expect(change).toMatchObject({ rejects: true, description: "Rejected · Title" });
  expect(ctx.repos.versions.get(project.id, after.head!)!.timeline.markers).toEqual([]);
});

it("takes out a B-roll section two requests made, with no model, when both its shots are rejected at once", () => {
  const { ctx } = app;
  const user = localUser(ctx);
  ctx.repos.projects.putMedia(project.id, { id: "camera", name: "interview.mov", kind: "video", path: "camera.mov" }, "ready");
  ctx.repos.projects.putMedia(project.id, { id: "city", name: "city.mov", kind: "video", path: "city.mov" }, "ready");
  const plain = timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 60 }]);
  const first = storeVersion(ctx, project.id, applyOps(plain, [{ op: "addTrack", track: { id: "broll", kind: "video", name: "B-roll", muted: false, hidden: false, clips: [] } }]), { parent: null });
  const base = { projectId: project.id, author: { type: "agent" as const, id: "codex", name: "codex" }, state: "approved" as const, noteIds: [], renders: [], ranges: [],
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  // Each request lays one shot, the second where the first ends: the editor's list shows them as one B-roll row.
  let head = first;
  for (const [id, start] of [["chg_city", 10], ["chg_street", 14]] as const) {
    const ops = [{ op: "addClip" as const, trackId: "broll", clip: makeMediaClip("city", 0, 4, start, { id: `clip_${id}` }) }];
    const next = storeVersion(ctx, project.id, applyOps(head, ops), { parent: head.version, changeId: id });
    ctx.repos.changes.put({ ...base, id, threadId: `thread_${id}`, description: "B-roll", fromVersion: head.version, toVersion: next.version,
      appliedOnto: head.version, appliedVersion: next.version, ops, timelineEdits: [{ label: "City B-roll", range: { start, end: start + 4 } }] });
    head = next;
  }
  ctx.repos.projects.update(project.id, { head: head.version });
  const shots = [
    { changeId: "chg_city", spot: 0, label: "City B-roll", range: { start: 10, end: 14 } },
    { changeId: "chg_street", spot: 0, label: "City B-roll", range: { start: 14, end: 18 } },
  ];
  const { project: after, change } = rejectEdits(ctx, user, project.id, "thread_chg_street", shots, head.version, ctx.repos.projects.get(project.id)!.branch ?? "main");
  const timeline = ctx.repos.versions.get(project.id, after.head!)!.timeline;
  expect(timeline.tracks).toEqual(first.tracks);
  expect(change).toMatchObject({ rejects: true, description: "Rejected 2 edits", timelineEdits: [
    { label: "City B-roll", range: { start: 10, end: 14 }, replaces: { changeId: "chg_city", spot: 0 } },
    { label: "City B-roll", range: { start: 14, end: 18 }, replaces: { changeId: "chg_street", spot: 0 } },
  ] });
});

it("takes a rejected to-do's marker off with no model and leaves the change's other edits as they were", () => {
  const { ctx } = app;
  const user = localUser(ctx);
  ctx.repos.projects.putMedia(project.id, { id: "camera", name: "interview.mov", kind: "video", path: "camera.mov" }, "ready");
  const first = storeVersion(ctx, project.id, timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 30 }, { start: 30, end: 60 }]), { parent: null });
  const clip = first.tracks.find(t => t.kind === "video")!.clips[1]!;
  // One request punched in and marked two spots for B-roll.
  const ops = [{ op: "updateClip" as const, clipId: clip.id, patch: { transform: { x: 0, y: 0, scale: 1.1, rotation: 0 } } },
    { op: "addMarker" as const, marker: { id: "boats", time: 9, kind: "todo" as const, text: "Add B-roll of the boats" } },
    { op: "addMarker" as const, marker: { id: "harbour", time: 20, kind: "todo" as const, text: "Add B-roll of the harbour" } }];
  const marked = storeVersion(ctx, project.id, applyOps(first, ops), { parent: first.version, changeId: "chg_broll" });
  ctx.repos.changes.put({ id: "chg_broll", projectId: project.id, description: "Punched in and marked B-roll", author: { type: "agent", id: "codex", name: "codex" }, state: "approved", noteIds: [], renders: [], ranges: [],
    fromVersion: first.version, toVersion: marked.version, appliedOnto: first.version, appliedVersion: marked.version, ops,
    timelineEdits: [{ label: "Punch in", range: { start: 30, end: 60 } }, { label: "Boats B-roll", range: { start: 8, end: 11 } }, { label: "Harbour B-roll", range: { start: 19, end: 22 } }],
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
  ctx.repos.projects.update(project.id, { head: marked.version });
  const branch = ctx.repos.projects.get(project.id)!.branch ?? "main";
  const boats = { changeId: "chg_broll", spot: 1, label: "Boats B-roll", range: { start: 8, end: 11 }, marker: true };
  const reject = () => rejectEdits(ctx, user, project.id, "thread", [boats], ctx.repos.projects.get(project.id)!.head!, branch);
  const { project: after, change } = reject();
  expect(change).toMatchObject({ rejects: true, description: "Rejected · Boats B-roll", timelineEdits: [{ label: "Boats B-roll", replaces: { changeId: "chg_broll", spot: 1 } }] });
  const now = ctx.repos.versions.get(project.id, after.head!)!.timeline;
  expect(now.markers.map(m => m.id)).toEqual(["harbour"]);
  expect(now.tracks.find(t => t.kind === "video")!.clips.map(c => c.kind === "media" && c.transform?.scale)).toEqual([undefined, 1.1]);
  // Rejected again, its marker is gone: Scarlet is asked.
  expect(reject).toThrow("This edit can’t be put back as it was.");
});

it("takes an unlisted to-do marker from an already-saved mixed change off without reverting the clip edit", () => {
  const { ctx } = app;
  const user = localUser(ctx);
  ctx.repos.projects.putMedia(project.id, { id: "camera", name: "interview.mov", kind: "video", path: "camera.mov" }, "ready");
  const first = storeVersion(ctx, project.id, timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 30 }, { start: 30, end: 60 }]), { parent: null });
  const clip = first.tracks.find(t => t.kind === "video")!.clips[1]!;
  // Pre-fix mixed change: updated a clip AND added a todo marker, but only listed the clip in timelineEdits.
  const ops = [
    { op: "updateClip" as const, clipId: clip.id, patch: { transform: { x: 0, y: 0, scale: 1.15, rotation: 0 } } },
    { op: "addMarker" as const, marker: { id: "mk_sponsor", time: 30, kind: "todo" as const, text: "Drop the sponsor integration clip here.", resolved: false } },
  ];
  const marked = storeVersion(ctx, project.id, applyOps(first, ops), { parent: first.version, changeId: "chg_mixed" });
  ctx.repos.changes.put({
    id: "chg_mixed", projectId: project.id, description: "Placed segue and marked sponsor slot",
    author: { type: "agent", id: "gemini", name: "gemini" }, state: "approved", noteIds: [], renders: [], ranges: [],
    fromVersion: first.version, toVersion: marked.version, appliedOnto: first.version, appliedVersion: marked.version, ops,
    timelineEdits: [{ label: "Placed sponsor segue", range: { start: 30, end: 60 } }],
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  });
  ctx.repos.projects.update(project.id, { head: marked.version });
  const branch = ctx.repos.projects.get(project.id)!.branch ?? "main";

  // Rejecting only the unlisted todo marker (spot 1) removes only the marker and keeps the clip framing intact.
  const todoReject = { changeId: "chg_mixed", spot: 1, label: "Drop the sponsor integration clip here.", range: { start: 28.5, end: 31.5 }, marker: true };
  const { project: after, change } = rejectEdits(ctx, user, project.id, "thread", [todoReject], marked.version, branch);
  expect(change).toMatchObject({ rejects: true, timelineEdits: [{ replaces: { changeId: "chg_mixed", spot: 1 } }] });
  const now = ctx.repos.versions.get(project.id, after.head!)!.timeline;
  expect(now.markers).toEqual([]);
  expect(now.tracks.find(t => t.kind === "video")!.clips.map(c => c.kind === "media" && c.transform?.scale)).toEqual([undefined, 1.15]);
});

it("keeps the cuts a built video left out when its one named edit is rejected", () => {
  const { ctx } = app;
  const user = localUser(ctx);
  ctx.repos.projects.putMedia(project.id, { id: "camera", name: "interview.mov", kind: "video", path: "camera.mov" }, "ready");
  const first = storeVersion(ctx, project.id, timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 60 }]), { parent: null });
  // The change built the video from two pieces, which left 20-30 s out, and named one edit besides: a title's marker.
  const built = timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 20 }, { start: 30, end: 60 }]);
  const ops = [{ op: "addMarker" as const, marker: { id: "mark", time: 5, text: "Title here" } }];
  const marked = storeVersion(ctx, project.id, applyOps(built, ops), { parent: first.version, changeId: "chg_built" });
  ctx.repos.changes.put({ id: "chg_built", projectId: project.id, description: "Built the video", author: { type: "agent", id: "codex", name: "codex" }, state: "approved", noteIds: [], renders: [], ranges: [],
    fromVersion: first.version, toVersion: marked.version, appliedOnto: first.version, appliedVersion: marked.version, ops,
    timelineEdits: [{ label: "Title", range: { start: 5, end: 5 } }], leftOut: { version: first.version, joins: [{ at: 20, removed: { start: 20, end: 30 } }] },
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
  ctx.repos.projects.update(project.id, { head: marked.version });
  // The title isn't every edit of the change: taking the change out would put the cut's footage back unasked.
  expect(() => rejectEdits(ctx, user, project.id, "thread", [{ changeId: "chg_built", spot: 0, label: "Title", range: { start: 5, end: 5 } }],
    marked.version, ctx.repos.projects.get(project.id)!.branch ?? "main")).toThrow("This edit can’t be put back as it was.");
  expect(ctx.repos.projects.get(project.id)!.head).toBe(marked.version);
});

it("adjusts an applied cut's edges directly, projects the updated cut through threadTimeline, and reverts cleanly with undo", async () => {
  const { threadTimeline } = await import("@scarlet/shared");
  const { ctx } = app;
  const user = localUser(ctx);
  ctx.repos.projects.putMedia(project.id, { id: "camera", name: "interview.mov", kind: "video", path: "camera.mov", duration: 60 }, "ready");
  const first = storeVersion(ctx, project.id, timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 60 }]), { parent: null });
  const cut = storeVersion(ctx, project.id, timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 10 }, { start: 12, end: 40 }, { start: 45, end: 60 }]), { parent: first.version, changeId: "chg_pass" });
  const passChange = {
    id: "chg_pass", projectId: project.id, description: "Trimmed pauses", author: { type: "agent" as const, id: "claude", name: "Claude" },
    state: "approved" as const, threadId: "thread", fromVersion: first.version, toVersion: cut.version, appliedOnto: first.version, appliedVersion: cut.version,
    timelineEdits: [
      { label: "Cut pause", range: { start: 10, end: 10 }, reason: "Removed filler before next sentence." },
      { label: "Cut tangent", range: { start: 38, end: 38 }, reason: "Tightened tangent." },
    ],
    leftOut: { version: first.version, joins: [{ at: 10, removed: { start: 10, end: 12 } }, { at: 38, removed: { start: 40, end: 45 } }] },
    noteIds: [], renders: [], ranges: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  };
  ctx.repos.changes.put(passChange);
  ctx.repos.projects.update(project.id, { head: cut.version });
  const branch = ctx.repos.projects.get(project.id)!.branch ?? "main";

  // Pull left edge forward by 0.5 s (restores 10.0–10.5 s).
  const target = { changeId: "chg_pass", spot: 0, label: "Cut pause", range: { start: 8.5, end: 11.5 }, at: 10, before: { version: first.version, removed: { start: 10, end: 12 } } };
  const { project: after, change } = adjustAppliedCut(ctx, user, project.id, "thread", target, { start: 10.5, end: 12 }, cut.version, branch);
  expect(change).toMatchObject({ state: "approved", threadId: "thread", description: "Adjusted · Cut pause" });
  const headTl = ctx.repos.versions.get(project.id, after.head!)!.timeline;
  expect(headTl.tracks[0]!.clips.map(c => c.kind === "media" && [c.timelineIn, c.sourceIn, c.sourceOut]))
    .toEqual([[0, 0, 10.5], [10.5, 12, 40], [38.5, 45, 60]]);

  // threadTimeline keeps the cut's identity (via previous), preserves the note, and updates its removed range!
  const links = ctx.repos.versions.links(project.id);
  const read = (v: string) => ctx.repos.versions.get(project.id, v)?.timeline;
  const projected = threadTimeline({ id: "thread", title: "Tighten", changes: [passChange, change], tasks: [], notes: [] } as never, headTl, links, read, 30);
  expect(projected).toHaveLength(2);
  expect(projected[0]).toMatchObject({ changeId: change.id, at: 10.5, reason: "Removed filler before next sentence.", beforeCut: { version: first.version, removed: { start: 10.5, end: 12 } } });
  expect(projected[0]!.previous).toEqual([{ changeId: "chg_pass", spot: 0 }]);

  // ⌘Z revert takes back the adjustment cleanly.
  const { project: reverted } = recordHistoryEdit(ctx, user, project.id, change.appliedVersion!, "revert", after.head!, branch);
  expect(ctx.repos.versions.get(project.id, reverted.head!)!.timeline.tracks[0]!.clips.map(c => c.kind === "media" && [c.timelineIn, c.sourceIn, c.sourceOut]))
    .toEqual([[0, 0, 10], [10, 12, 40], [38, 45, 60]]);

  // Pulling edges together to zero puts back the full footage cleanly.
  const { project: restored, change: rej } = adjustAppliedCut(ctx, user, project.id, "thread", target, { start: 12, end: 12 }, reverted.head!, branch);
  expect(rej.rejects).toBe(true);
  expect(ctx.repos.versions.get(project.id, restored.head!)!.timeline.tracks[0]!.clips.length).toBe(2);

  // Opening cut pulled all the way to zero restores the opening footage cleanly too.
  const openCut = storeVersion(ctx, project.id, timelineFromKeepRanges(project.id, "camera", [{ start: 2, end: 60 }]), { parent: first.version, changeId: "chg_open" });
  ctx.repos.projects.update(project.id, { head: openCut.version });
  const openTarget = { changeId: "chg_open", spot: 0, label: "Trim opening", range: { start: 0, end: 0 }, at: 0, before: { version: first.version, removed: { start: 0, end: 2 } } };
  const { project: openRestored, change: openRej } = adjustAppliedCut(ctx, user, project.id, "thread", openTarget, { start: 0, end: 0 }, openCut.version, branch);
  expect(openRej.rejects).toBe(true);
  expect(ctx.repos.versions.get(project.id, openRestored.head!)!.timeline.tracks[0]!.clips[0]).toMatchObject({ timelineIn: 0, sourceIn: 0, sourceOut: 60 });
});

it("adjusts a non-cut caption edit directly, preserves its kind in threadTimeline, reverts with undo, and removes when pulled to zero", async () => {
  const { threadTimeline } = await import("@scarlet/shared");
  const { ctx } = app;
  const user = localUser(ctx);
  ctx.repos.projects.putMedia(project.id, { id: "camera", name: "interview.mov", kind: "video", path: "camera.mov", duration: 20 }, "ready");
  const base = storeVersion(ctx, project.id, timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 20 }]), { parent: null });
  const withCap = storeVersion(ctx, project.id, {
    ...base,
    tracks: [
      ...base.tracks,
      { id: "c1", kind: "caption", name: "Captions", muted: false, hidden: false, clips: [{ id: "cap_1", kind: "caption", timelineIn: 1, timelineOut: 3, text: "Welcome", enabled: true }] },
    ],
  }, { parent: base.version, changeId: "chg_cap" });
  const capChange = {
    id: "chg_cap", projectId: project.id, description: "Add opening caption", author: { type: "agent" as const, id: "claude", name: "Claude" },
    state: "approved" as const, threadId: "thr_cap", fromVersion: base.version, toVersion: withCap.version, appliedOnto: base.version, appliedVersion: withCap.version,
    ops: [{ op: "addClip", trackId: "c1", clip: { id: "cap_1", kind: "caption", timelineIn: 1, timelineOut: 3, text: "Welcome", enabled: true } }],
    timelineEdits: [{ label: "Opening caption", range: { start: 1, end: 3 }, reason: "Call out intro." }],
    noteIds: [], renders: [], ranges: [{ start: 1, end: 3 }], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  };
  ctx.repos.changes.put(capChange);
  ctx.repos.projects.update(project.id, { head: withCap.version });
  const branch = ctx.repos.projects.get(project.id)!.branch ?? "main";

  const target = { changeId: "chg_cap", spot: 0, label: "Opening caption", range: { start: 1, end: 3 }, kind: "text" };
  const { project: after, change } = adjustAppliedEdit(ctx, user, project.id, "thr_cap", target, { start: 0.5, end: 4.5 }, withCap.version, branch);
  expect(change).toMatchObject({ state: "approved", threadId: "thr_cap", description: "Adjusted · Opening caption" });
  const headTl = ctx.repos.versions.get(project.id, after.head!)!.timeline;
  const cap = headTl.tracks.find(t => t.id === "c1")!.clips[0]!;
  expect(cap.kind === "caption" && [cap.timelineIn, cap.timelineOut]).toEqual([0.5, 4.5]);

  // threadTimeline preserves kind: "text", reason, and previous identity while updating range.
  const links = ctx.repos.versions.links(project.id);
  const read = (v: string) => ctx.repos.versions.get(project.id, v)?.timeline;
  const projected = threadTimeline({ id: "thr_cap", title: "Caption", changes: [capChange, change], tasks: [], notes: [] } as never, headTl, links, read, 30);
  expect(projected).toHaveLength(1);
  expect(projected[0]).toMatchObject({ changeId: change.id, kind: "text", reason: "Call out intro.", range: { start: 0.5, end: 4.5 } });
  expect(projected[0]!.previous).toEqual([{ changeId: "chg_cap", spot: 0 }]);

  // ⌘Z revert restores original caption timing.
  const { project: reverted } = recordHistoryEdit(ctx, user, project.id, change.appliedVersion!, "revert", after.head!, branch);
  const revCap = ctx.repos.versions.get(project.id, reverted.head!)!.timeline.tracks.find(t => t.id === "c1")!.clips[0]!;
  expect(revCap.kind === "caption" && [revCap.timelineIn, revCap.timelineOut]).toEqual([1, 3]);

  // Pulling edges together removes the caption and marks the change as rejected.
  const { project: removed, change: rej } = adjustAppliedEdit(ctx, user, project.id, "thr_cap", target, { start: 2, end: 2 }, reverted.head!, branch);
  expect(rej.rejects).toBe(true);
  expect(ctx.repos.versions.get(project.id, removed.head!)!.timeline.tracks.find(t => t.id === "c1")!.clips).toHaveLength(0);
});

it("keeps unmoved non-frame-aligned cut edges intact, handles sub-ms video overlaps and picture-sync offsets, and preserves crossfades in proposeChange", async () => {
  const { proposeChange } = await import("./changes/propose.js");
  const { ctx } = app;
  const user = localUser(ctx);
  const fps = 29.970037204161414;
  ctx.repos.projects.update(project.id, { settings: { ...project.settings, fps } });
  ctx.repos.projects.putMedia(project.id, { id: "camera", name: "interview.mov", kind: "video", path: "camera.mov", duration: 60.12, hasAudio: true }, "ready");
  const before = storeVersion(ctx, project.id, timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 60.12 }]), { parent: null });
  const branch = ctx.repos.projects.get(project.id)!.branch ?? "main";

  // 1. Closing cut whose recording end (60.12 s) is not an exact frame multiple: dragging start keeps end untouched.
  const closedTl = timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 50 }]);
  const closed = storeVersion(ctx, project.id, closedTl, { parent: before.version, changeId: "chg_close" });
  ctx.repos.projects.update(project.id, { head: closed.version });
  const closeTarget = { changeId: "chg_close", spot: 0, label: "Cut outro", range: { start: 50, end: 50 }, at: 50, before: { version: before.version, removed: { start: 50, end: 60.12 } } };
  const { project: afterClose } = adjustAppliedCut(ctx, user, project.id, "thr_close", closeTarget, { start: 51, end: 60.12 }, closed.version, branch);
  expect(ctx.repos.versions.get(project.id, afterClose.head!)!.timeline.tracks[0]!.clips[0]).toMatchObject({ sourceOut: expect.closeTo(51, 1) });

  // 2. Interior cut with a sub-ms video overlap AND a 0.16 s whole-track picture-sync offset relative to `before`.
  const syncedTl = timelineFromKeepRanges(project.id, "camera", [{ start: 0.16, end: 10.16 }, { start: 20.16, end: 40.16 }]);
  // Introduce a 0.3 ms micro-overlap between the two video clips (as seen in real timelines).
  syncedTl.tracks[0]!.clips[1]!.timelineIn = 10 - 0.0003;
  const synced = storeVersion(ctx, project.id, syncedTl, { parent: before.version, changeId: "chg_sync" });
  ctx.repos.projects.update(project.id, { head: synced.version });
  const syncTarget = { changeId: "chg_sync", spot: 0, label: "Cut middle", range: { start: 10, end: 10 }, at: 10 - 0.0003, before: { version: before.version, removed: { start: 10, end: 20 } } };
  const { project: afterSync } = adjustAppliedCut(ctx, user, project.id, "thr_sync", syncTarget, { start: 10, end: 19 }, synced.version, branch);
  expect(ctx.repos.versions.get(project.id, afterSync.head!)!.timeline.tracks[0]!.clips[1]).toMatchObject({ sourceIn: expect.closeTo(19.16, 1) });

  // 3. Rearranged cut that mapped to 0:00 while its `before` removal starts at 42 s is refused safely.
  const badOpenTarget = { changeId: "chg_sync", spot: 1, label: "Rearranged", range: { start: 0, end: 0 }, at: 0, before: { version: before.version, removed: { start: 42, end: 45 } } };
  expect(() => adjustAppliedCut(ctx, user, project.id, "thr_sync", badOpenTarget, { start: 42, end: 44 }, afterSync.head!, branch)).toThrow(/adjusted directly/);

  // 4. proposeChange does not independently frame-snap audio clips that carry crossfade durations.
  const fade = 2 / fps;
  const half = fade / 2;
  const headNow = ctx.repos.versions.get(project.id, afterSync.head!)!.timeline;
  const joinAt = 10;
  const srcOutL = 10.16 + half;
  const srcInR = 19.16 - half;
  const res = proposeChange(ctx, user, project.id, {
    fromVersion: headNow.version,
    description: "Add two-frame dialogue crossfade",
    autoApprove: true,
    ops: [
      { op: "addClip", trackId: "a1", clip: { id: "a_l", kind: "media", mediaId: "camera", timelineIn: 0, sourceIn: 0.16, sourceOut: srcOutL, speed: 1, opacity: 1, volume: 1, audioFadeIn: 0, audioFadeOut: fade, videoFadeIn: 0, videoFadeOut: 0, effects: [], enabled: true } },
      { op: "addClip", trackId: "a1", clip: { id: "a_r", kind: "media", mediaId: "camera", timelineIn: joinAt - half, sourceIn: srcInR, sourceOut: 40.16, speed: 1, opacity: 1, volume: 1, audioFadeIn: fade, audioFadeOut: 0, videoFadeIn: 0, videoFadeOut: 0, effects: [], enabled: true } },
    ],
  });
  const savedA1 = ctx.repos.versions.get(project.id, res.change.toVersion)!.timeline.tracks.find(t => t.id === "a1")!;
  const [al, ar] = savedA1.clips;
  expect(al!.kind === "media" && al.sourceOut).toBe(srcOutL);
  expect(ar!.kind === "media" && [ar.timelineIn, ar.sourceIn]).toEqual([joinAt - half, srcInR]);
});

it("connects a cut to the one beside it when its edge is dragged onto it, and keeps both cuts' edges that are free", async () => {
  const { matchesEdit, threadTimeline } = await import("@scarlet/shared");
  const { ctx } = app;
  const user = localUser(ctx);
  ctx.repos.projects.putMedia(project.id, { id: "camera", name: "interview.mov", kind: "video", path: "camera.mov", duration: 60 }, "ready");
  const first = storeVersion(ctx, project.id, timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 60 }]), { parent: null });
  // One pass took out 10–12 s and 13–20 s, leaving a second of footage between its joins at 0:10 and 0:11.
  const cut = storeVersion(ctx, project.id, timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 10 }, { start: 12, end: 13 }, { start: 20, end: 60 }]), { parent: first.version, changeId: "chg_pass" });
  const passChange = {
    id: "chg_pass", projectId: project.id, description: "Trimmed pauses", author: { type: "agent" as const, id: "claude", name: "Claude" },
    state: "approved" as const, threadId: "thread", fromVersion: first.version, toVersion: cut.version, appliedOnto: first.version, appliedVersion: cut.version,
    timelineEdits: [{ label: "Cut pause", range: { start: 10, end: 10 } }, { label: "Cut tangent", range: { start: 11, end: 11 } }],
    leftOut: { version: first.version, joins: [{ at: 10, removed: { start: 10, end: 12 } }, { at: 11, removed: { start: 13, end: 20 } }] },
    noteIds: [], renders: [], ranges: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  };
  ctx.repos.changes.put(passChange);
  ctx.repos.projects.update(project.id, { head: cut.version });
  const branch = ctx.repos.projects.get(project.id)!.branch ?? "main";
  const clipsOf = (version: string) => ctx.repos.versions.get(project.id, version)!.timeline.tracks[0]!.clips.map(c => c.kind === "media" && [c.timelineIn, c.sourceIn, c.sourceOut]);

  // The tangent's start, dragged onto the pause's end, meets it: the second between them goes too.
  const tangent = { changeId: "chg_pass", spot: 1, label: "Cut tangent", range: { start: 11, end: 11 }, at: 11, before: { version: first.version, removed: { start: 13, end: 20 } } };
  const { project: met, change } = adjustAppliedCut(ctx, user, project.id, "thread", tangent, { start: 12, end: 20 }, cut.version, branch);
  expect(clipsOf(met.head!)).toEqual([[0, 0, 10], [10, 20, 60]]);
  expect(change.leftOut).toEqual({ version: first.version, joins: [{ at: 10, removed: { start: 12, end: 20 } }] });
  const headTl = ctx.repos.versions.get(project.id, met.head!)!.timeline;
  const read = (v: string) => ctx.repos.versions.get(project.id, v)?.timeline;
  const projected = threadTimeline({ id: "thread", title: "Tighten", changes: [passChange, change], tasks: [], notes: [] } as never, headTl, ctx.repos.versions.links(project.id), read, 30);
  // The two are one cut now, as any cuts at one join are: the earlier one, with all the footage that went.
  expect(projected.map(e => [e.label, e.at, e.beforeCut?.removed])).toEqual([["Cut pause", 10, { start: 10, end: 20 }]]);
  // The tangent is in it now: its card, open while its edge was dragged, stays open on the one cut, and so does any link
  // to the tangent or to the version the drag saved.
  expect(matchesEdit(projected[0]!, { changeId: "chg_pass", spot: 1 })).toBe(true);
  expect(matchesEdit(projected[0]!, { changeId: change.id, spot: 0 })).toBe(true);
  // Its edges move as any cut's do: a second of the end goes back.
  const merged = { changeId: "chg_pass", spot: 0, label: "Cut pause", range: { start: 10, end: 10 }, at: 10, before: { version: first.version, removed: { start: 10, end: 20 } } };
  expect(clipsOf(adjustAppliedCut(ctx, user, project.id, "thread", merged, { start: 10, end: 19 }, met.head!, branch).project.head!)).toEqual([[0, 0, 10], [10, 19, 60]]);
  ctx.repos.projects.update(project.id, { head: met.head! });

  // Asked about by the tangent's own footage, its end still moves too. Its start is the pause's end, which stays.
  const joined = { ...tangent, changeId: change.id, spot: 0, at: 10, range: { start: 10, end: 10 }, before: { version: first.version, removed: { start: 12, end: 20 } } };
  expect(() => adjustAppliedCut(ctx, user, project.id, "thread", joined, { start: 12.5, end: 20 }, met.head!, branch)).toThrow(/adjusted directly/);
  const { project: shorter } = adjustAppliedCut(ctx, user, project.id, "thread", joined, { start: 12, end: 19 }, met.head!, branch);
  expect(clipsOf(shorter.head!)).toEqual([[0, 0, 10], [10, 19, 60]]);
  // Pulled to nothing, the tangent goes and the pause is left as it was.
  const { project: alone, change: gone } = adjustAppliedCut(ctx, user, project.id, "thread",
    { ...joined, before: { version: first.version, removed: { start: 12, end: 19 } } }, { start: 12, end: 12 }, shorter.head!, branch);
  expect(gone.rejects).toBe(true);
  expect(clipsOf(alone.head!)).toEqual([[0, 0, 10], [10, 12, 60]]);
});

it("adjusts and rejects an applied cut under a colour backdrop a later edit laid across its join", () => {
  const { ctx } = app;
  const user = localUser(ctx);
  ctx.repos.projects.putMedia(project.id, { id: "camera", name: "interview.mov", kind: "video", path: "camera.mov", duration: 60 }, "ready");
  const first = storeVersion(ctx, project.id, timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 60 }]), { parent: null });
  // A pass cut 10–12 s; a later edit sat a screen section on a black backdrop from 4 s to 20 s, across the join.
  const cut = timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 10 }, { start: 12, end: 60 }]);
  cut.tracks.push({ id: "v_screen", kind: "video", name: "Screen background", muted: false, hidden: false,
    clips: [{ id: "bg", kind: "color", timelineIn: 4, timelineOut: 20, color: "#000000", opacity: 1, enabled: true }] });
  const backed = storeVersion(ctx, project.id, cut, { parent: first.version });
  ctx.repos.projects.update(project.id, { head: backed.version });
  const branch = ctx.repos.projects.get(project.id)!.branch ?? "main";
  const target = { changeId: "chg_pass", spot: 0, label: "Cut pause", range: { start: 10, end: 10 }, at: 10, before: { version: first.version, removed: { start: 10, end: 12 } } };
  const backdrop = (version: string) => ctx.repos.versions.get(project.id, version)!.timeline.tracks.find(t => t.id === "v_screen")!.clips[0]!;
  // The cut's start dragged 1 s earlier: a second more goes, and the backdrop ends a second earlier.
  const { project: longer } = adjustAppliedCut(ctx, user, project.id, "thread", target, { start: 9, end: 12 }, backed.version, branch);
  const tl = ctx.repos.versions.get(project.id, longer.head!)!.timeline;
  expect(tl.tracks[0]!.clips.map(c => c.kind === "media" && [c.timelineIn, c.sourceIn, c.sourceOut])).toEqual([[0, 0, 9], [9, 12, 60]]);
  expect(backdrop(longer.head!)).toMatchObject({ timelineIn: 4, timelineOut: 19 });
  // Rejected from there, the footage comes back with no model and the backdrop runs on over it.
  const { project: back } = rejectEdits(ctx, user, project.id, "thread",
    [{ ...target, at: 9, before: { version: first.version, removed: { start: 9, end: 12 } } }], longer.head!, branch);
  expect(backdrop(back.head!)).toMatchObject({ timelineIn: 4, timelineOut: 22 });
});

it("collapses whole-video SFX removal sweeps into one edit on save and reverts legacy multi-entry sweeps in one reject", async () => {
  const { proposeChange } = await import("./changes.js");
  const { ctx } = app;
  const user = localUser(ctx);
  ctx.repos.projects.putMedia(project.id, { id: "camera", name: "interview.mov", kind: "video", path: "camera.mov", duration: 60 }, "ready");
  ctx.repos.projects.putMedia(project.id, { id: "sfx_pf", name: "paper-flip.wav", kind: "audio", path: "pf.wav", duration: 0.24 }, "ready");
  ctx.repos.projects.putMedia(project.id, { id: "sfx_wipe", name: "wipe.wav", kind: "audio", path: "wipe.wav", duration: 0.4 }, "ready");
  const base = timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 60 }]);
  base.tracks.push({
    id: "a_sfx", kind: "audio", name: "SFX", muted: false, hidden: false,
    clips: [
      { id: "sfx_1", kind: "media", mediaId: "sfx_pf", timelineIn: 1, sourceIn: 0, sourceOut: 0.24, speed: 1, opacity: 1, volume: 0.5, audioFadeIn: 0, audioFadeOut: 0, videoFadeIn: 0, videoFadeOut: 0, effects: [], enabled: true },
      { id: "sfx_2", kind: "media", mediaId: "sfx_pf", timelineIn: 8, sourceIn: 0, sourceOut: 0.24, speed: 1, opacity: 1, volume: 0.5, audioFadeIn: 0, audioFadeOut: 0, videoFadeIn: 0, videoFadeOut: 0, effects: [], enabled: true },
      { id: "sfx_3", kind: "media", mediaId: "sfx_pf", timelineIn: 20, sourceIn: 0, sourceOut: 0.24, speed: 1, opacity: 1, volume: 0.5, audioFadeIn: 0, audioFadeOut: 0, videoFadeIn: 0, videoFadeOut: 0, effects: [], enabled: true },
      { id: "sfx_wipe", kind: "media", mediaId: "sfx_wipe", timelineIn: 30, sourceIn: 0, sourceOut: 0.4, speed: 1, opacity: 1, volume: 0.5, audioFadeIn: 0, audioFadeOut: 0, videoFadeIn: 0, videoFadeOut: 0, effects: [], enabled: true },
    ],
  });
  const first = storeVersion(ctx, project.id, base, { parent: null });
  ctx.repos.projects.update(project.id, { head: first.version });
  const branch = ctx.repos.projects.get(project.id)!.branch ?? "main";

  // 1. A single spanning timelineEdits entry for a bulk SFX removal sweep is accepted (not rejected by spanning_edit_range).
  const singleSaved = proposeChange(ctx, user, project.id, {
    fromVersion: first.version,
    description: "Removed 3 paper-flip sound effects",
    autoApprove: true,
    ops: [{ op: "removeClip", clipId: "sfx_1" }, { op: "removeClip", clipId: "sfx_2" }, { op: "removeClip", clipId: "sfx_3" }],
    timelineEdits: [{ label: "Removed 3 sound effects", range: { start: 1, end: 20.24 }, reason: "Removed paper-flip SFX while keeping wipes." }],
  });
  expect(singleSaved.change.timelineEdits).toEqual([
    { label: "Removed 3 sound effects", range: { start: 1, end: 20.24 }, reason: "Removed paper-flip SFX while keeping wipes." },
  ]);

  // 2. Submitting 3 separate per-clip timelineEdits for a pure bulk sweep collapses automatically to 1 edit.
  const multiSaved = proposeChange(ctx, user, project.id, {
    fromVersion: first.version,
    description: "Removed all 3 paper-flip sound effects, keeping only the wipe swoosh",
    autoApprove: false,
    ops: [{ op: "removeClip", clipId: "sfx_1" }, { op: "removeClip", clipId: "sfx_2" }, { op: "removeClip", clipId: "sfx_3" }],
    timelineEdits: [
      { label: "Removed paper-flip 1", range: { start: 1, end: 1.24 }, reason: "You asked to remove SFX." },
      { label: "Removed paper-flip 2", range: { start: 8, end: 8.24 }, reason: "You asked to remove SFX." },
      { label: "Removed paper-flip 3", range: { start: 20, end: 20.24 }, reason: "You asked to remove SFX." },
    ],
  });
  expect(multiSaved.change.timelineEdits).toEqual([
    { label: "Removed all 3 paper-flip sound effects, keeping only the wipe swoosh", range: { start: 1, end: 20.24 }, reason: "You asked to remove SFX." },
  ]);

  // 3. Rejecting spot 0 on an existing legacy change that stored 3 timelineEdits reverts all 3 clips via planRevert.
  const legacyRemoved = storeVersion(ctx, project.id, {
    ...base,
    tracks: base.tracks.map(t => t.id === "a_sfx" ? { ...t, clips: t.clips.filter(c => c.id === "sfx_wipe") } : t),
  }, { parent: first.version, changeId: "chg_legacy_sfx" });
  ctx.repos.changes.put({
    id: "chg_legacy_sfx", projectId: project.id, description: "Removed 3 SFX", author: { type: "agent", id: "gemini", name: "Gemini" },
    state: "approved", threadId: "thr_sfx", fromVersion: first.version, toVersion: legacyRemoved.version,
    appliedOnto: first.version, appliedVersion: legacyRemoved.version,
    ops: [{ op: "removeClip", clipId: "sfx_1" }, { op: "removeClip", clipId: "sfx_2" }, { op: "removeClip", clipId: "sfx_3" }],
    timelineEdits: [
      { label: "Removed 1", range: { start: 1, end: 1.24 } },
      { label: "Removed 2", range: { start: 8, end: 8.24 } },
      { label: "Removed 3", range: { start: 20, end: 20.24 } },
    ],
    noteIds: [], renders: [], ranges: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  });
  ctx.repos.projects.update(project.id, { head: legacyRemoved.version });
  const { project: restored } = rejectEdits(ctx, user, project.id, "thr_sfx",
    [{ changeId: "chg_legacy_sfx", spot: 0, label: "Removed 3 SFX", range: { start: 1, end: 20.24 } }], legacyRemoved.version, branch);
  const sfxAfter = ctx.repos.versions.get(project.id, restored.head!)!.timeline.tracks.find(t => t.id === "a_sfx")!.clips.map(c => c.id);
  expect(sfxAfter).toEqual(["sfx_1", "sfx_2", "sfx_3", "sfx_wipe"]);
});

it("rejects one row of an older sweep alone once the list shows its rows apart", () => {
  const { ctx } = app;
  const user = localUser(ctx);
  ctx.repos.projects.putMedia(project.id, { id: "camera", name: "interview.mov", kind: "video", path: "camera.mov", duration: 60 }, "ready");
  ctx.repos.projects.putMedia(project.id, { id: "sfx_pf", name: "paper-flip.wav", kind: "audio", path: "pf.wav", duration: 0.24 }, "ready");
  ctx.repos.projects.putMedia(project.id, { id: "sfx_wipe", name: "wipe.wav", kind: "audio", path: "wipe.wav", duration: 0.4 }, "ready");
  const sound = (id: string, mediaId: string, timelineIn: number, length: number) => ({ id, kind: "media" as const, mediaId, timelineIn, sourceIn: 0, sourceOut: length,
    speed: 1, opacity: 1, volume: 0.5, audioFadeIn: 0, audioFadeOut: 0, videoFadeIn: 0, videoFadeOut: 0, effects: [], enabled: true });
  const base = timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 60 }]);
  base.tracks.push({ id: "a_sfx", kind: "audio", name: "SFX", muted: false, hidden: false,
    clips: [sound("sfx_1", "sfx_pf", 1, 0.24), sound("sfx_2", "sfx_pf", 8, 0.24), sound("sfx_3", "sfx_pf", 20, 0.24), sound("sfx_wipe", "sfx_wipe", 30, 0.4)] });
  const first = storeVersion(ctx, project.id, base, { parent: null });
  const branch = ctx.repos.projects.get(project.id)!.branch ?? "main";
  const at = new Date().toISOString();
  // A change saved before sweeps were saved as one edit: it took three sound effects out and named each.
  const legacy = (id: string, extra: Partial<Change> = {}) => {
    const removed = storeVersion(ctx, project.id, {
      ...base, tracks: base.tracks.map(t => t.id === "a_sfx" ? { ...t, clips: t.clips.filter(c => c.id === "sfx_wipe") } : t),
    }, { parent: first.version, changeId: id });
    const change: Change = {
      id, projectId: project.id, description: "Removed 3 SFX", author: { type: "agent", id: "gemini", name: "Gemini" },
      state: "approved", threadId: `thr_${id}`, fromVersion: first.version, toVersion: removed.version,
      appliedOnto: first.version, appliedVersion: removed.version,
      ops: [{ op: "removeClip", clipId: "sfx_1" }, { op: "removeClip", clipId: "sfx_2" }, { op: "removeClip", clipId: "sfx_3" }],
      timelineEdits: [
        { label: "Removed 1", range: { start: 1, end: 1.24 } },
        { label: "Removed 2", range: { start: 8, end: 8.24 } },
        { label: "Removed 3", range: { start: 20, end: 20.24 } },
      ],
      noteIds: [], renders: [], ranges: [], createdAt: at, updatedAt: at, ...extra,
    };
    ctx.repos.changes.put(change);
    ctx.repos.projects.update(project.id, { head: removed.version });
    return { change, head: removed.version };
  };
  const read = (version: string) => ctx.repos.versions.get(project.id, version)?.timeline;
  const rows = (change: Change, head: string, others: Change[] = []) => threadTimeline(buildThreads({ changes: [change], notes: [], tasks: [] })[0]!,
    read(head)!, ctx.repos.versions.links(project.id), read, 30, ctx.repos.projects.listMedia(project.id), [change, ...others]);
  // The engine has no exact way to put back one removed sound, so the first row's × asks Scarlet: the sweep's other
  // removals, the kept one included, stay out of the video.
  const rejectFirst = (change: Change, head: string) => {
    let refused: unknown;
    try {
      rejectEdits(ctx, user, project.id, change.threadId!, [{ changeId: change.id, spot: 0, label: "Removed 1", range: { start: 1, end: 1.24 } }], head, branch);
    } catch (e) {
      refused = e;
    }
    expect(refused).toMatchObject({ code: "needs_scarlet" });
    const now = ctx.repos.projects.get(project.id)!.head!;
    expect(now).toBe(head);
    return read(now)!.tracks.find(t => t.id === "a_sfx")!.clips.map(c => c.id);
  };

  // The editor kept the third sound effect's removal: the list shows each removal as its own row, so rejecting the
  // first is about the first only, never the whole sweep.
  const kept = legacy("chg_kept_sfx", { kept: [{ spot: 2, threadId: "thr_chg_kept_sfx", at }] });
  expect(rows(kept.change, kept.head).map(e => e.spot)).toEqual([0, 1, 2]);
  expect(rejectFirst(kept.change, kept.head)).toEqual(["sfx_wipe"]);

  // A later edit revised the second removal: the rows stay apart, and rejecting the first again leaves the rest out.
  const revised = legacy("chg_revised_sfx");
  const revision: Change = { ...revised.change, id: "chg_revision", description: "Kept the second one quieter", ops: [],
    timelineEdits: [{ label: "Kept the second one quieter", range: { start: 8, end: 8.24 }, replaces: { changeId: revised.change.id, spot: 1 } }] };
  ctx.repos.changes.put(revision);
  expect(rows(revised.change, revised.head, [revision]).map(e => e.spot)).toEqual([0, 1, 2]);
  expect(rejectFirst(revised.change, revised.head)).toEqual(["sfx_wipe"]);

  // Kept as a whole, the sweep is still one row, and rejecting it still takes the whole sweep out.
  const whole = legacy("chg_whole_sfx", { kept: [0, 1, 2].map(spot => ({ spot, threadId: "thr_chg_whole_sfx", at })) });
  expect(rows(whole.change, whole.head).map(e => e.spot)).toEqual([0]);
  const { project: back } = rejectEdits(ctx, user, project.id, whole.change.threadId!,
    [{ changeId: whole.change.id, spot: 0, label: "Removed 3 SFX", range: { start: 1, end: 20.24 } }], whole.head, branch);
  expect(read(back.head!)!.tracks.find(t => t.id === "a_sfx")!.clips.map(c => c.id)).toEqual(["sfx_1", "sfx_2", "sfx_3", "sfx_wipe"]);
});

it("saves a save's edits over the same moment as one edit, keeps flagged and separate ones apart, and rejects the joined one whole", async () => {
  const { proposeChange } = await import("./changes.js");
  const { ctx } = app;
  const user = localUser(ctx);
  ctx.repos.projects.putMedia(project.id, { id: "camera", name: "interview.mov", kind: "video", path: "camera.mov", duration: 60 }, "ready");
  ctx.repos.projects.putMedia(project.id, { id: "fx", name: "whoosh.wav", kind: "audio", path: "fx.wav", duration: 10 }, "ready");
  const base = timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 60 }]);
  const sound = (id: string, timelineIn: number, length: number) => ({ id, kind: "media" as const, mediaId: "fx", timelineIn, sourceIn: 0, sourceOut: length,
    speed: 1, opacity: 1, volume: 1, audioFadeIn: 0, audioFadeOut: 0, videoFadeIn: 0, videoFadeOut: 0, effects: [], enabled: true });
  base.tracks.push({ id: "a_fx", kind: "audio", name: "FX", muted: false, hidden: false, clips: [sound("music", 10, 4), sound("hit", 40, 2)] });
  base.tracks.push({ id: "a_fx2", kind: "audio", name: "FX 2", muted: false, hidden: false, clips: [sound("whoosh", 11, 2), sound("swell", 13, 4)] });
  const first = storeVersion(ctx, project.id, base, { parent: null });
  ctx.repos.projects.update(project.id, { head: first.version });
  const branch = ctx.repos.projects.get(project.id)!.branch ?? "main";
  const volume = (clipId: string, value: number) => ({ op: "updateClip" as const, clipId, patch: { volume: value } });

  const saved = proposeChange(ctx, user, project.id, {
    fromVersion: first.version,
    description: "Balanced the sound effects",
    autoApprove: true,
    ops: [volume("music", 0.5), volume("whoosh", 0.4), volume("hit", 0.6), volume("swell", 0.3)],
    timelineEdits: [
      { label: "Lower the music", range: { start: 10, end: 14 }, reason: "The music covered the words.", summary: "Music sits under the voice." },
      { label: "Quieter whoosh", range: { start: 11, end: 13 }, reason: "The whoosh was too loud" },
      { label: "Softer hit", range: { start: 40, end: 42 }, reason: "The hit was harsh." },
      { label: "Quieter swell", range: { start: 13, end: 17 }, reason: "The swell may now be too quiet.", check: "Listen to the swell" },
    ],
  });
  expect(saved.change.timelineEdits).toEqual([
    { label: "Lower the music + Quieter whoosh", range: { start: 10, end: 14 },
      summary: "Music sits under the voice.", reason: "The music covered the words. The whoosh was too loud." },
    { label: "Softer hit", range: { start: 40, end: 42 }, reason: "The hit was harsh." },
    { label: "Quieter swell", range: { start: 13, end: 17 }, reason: "The swell may now be too quiet.", check: "Listen to the swell" },
  ]);

  // Rejecting the joined edit puts back both of its parts and leaves the others as they are.
  const head = ctx.repos.projects.get(project.id)!.head!;
  const { project: after } = rejectEdits(ctx, user, project.id, saved.change.threadId,
    [{ changeId: saved.change.id, spot: 0, label: "Lower the music + Quieter whoosh", range: { start: 10, end: 14 } }], head, branch);
  const volumes = Object.fromEntries(ctx.repos.versions.get(project.id, after.head!)!.timeline.tracks
    .flatMap(t => t.clips).filter(c => c.id !== undefined && ["music", "whoosh", "hit", "swell"].includes(c.id)).map(c => [c.id, (c as { volume: number }).volume]));
  expect(volumes).toEqual({ music: 1, whoosh: 1, hit: 0.6, swell: 0.3 });
});

it("adjusts either edge on the aligned camera when a staggered screen cut is first and a later overlay has its own timing", () => {
  const { ctx } = app;
  const user = localUser(ctx);
  for (const id of ["camera", "screen"]) {
    ctx.repos.projects.putMedia(project.id, { id, name: id + ".mov", kind: "video", path: id + ".mov", duration: 60 }, "ready");
  }
  const before = emptyTimeline(project.id);
  const screen = before.tracks[0]!;
  screen.clips = [makeMediaClip("screen", 0, 60, 0, { volume: 0 })];
  const camera = { ...screen, id: "camera", clips: [makeMediaClip("camera", 0, 60, 0, { volume: 0 })] };
  before.tracks.push(camera);
  const first = storeVersion(ctx, project.id, before, { parent: null });
  const timeline = applyOps(before, [{ op: "rippleDelete", start: 10, end: 12 }]);
  timeline.tracks[0]!.clips = [
    makeMediaClip("screen", 0, 10.3, 0, { volume: 0 }),
    makeMediaClip("screen", 12.3, 60, 10.3, { volume: 0 }),
  ];
  timeline.tracks.push({ ...screen, id: "overlay", clips: [
    makeMediaClip("screen", 20, 23, 7, { volume: 0, freezeFrame: true }),
    makeMediaClip("screen", 35, 38, 10, { volume: 0 }),
  ] });
  const cut = storeVersion(ctx, project.id, timeline, { parent: first.version });
  ctx.repos.projects.update(project.id, { head: cut.version });
  const branch = ctx.repos.projects.get(project.id)!.branch ?? "main";
  const target = { changeId: "chg_layered", spot: 0, label: "Cut pause", range: { start: 10, end: 10 }, at: 10,
    before: { version: first.version, removed: { start: 10, end: 12 } } };
  const firstMove = adjustAppliedCut(ctx, user, project.id, "thread", target, { start: 10.5, end: 12 }, cut.version, branch);
  const second = adjustAppliedCut(ctx, user, project.id, "thread", { ...target, changeId: firstMove.change.id, at: 10.5,
    before: { version: first.version, removed: { start: 10.5, end: 12 } } }, { start: 10.5, end: 11.5 }, firstMove.project.head!, branch);
  const result = ctx.repos.versions.get(project.id, second.project.head!)!.timeline;
  expect(result.tracks[0]!.clips[1]!.timelineIn).toBeCloseTo(10.8);
  expect(result.tracks[0]!.clips[1]).toMatchObject({ sourceIn: 11.8 });
  expect(result.tracks[2]!.clips[1]).toMatchObject({ timelineIn: 10.5, sourceIn: 11.5 });
  expect(result.tracks[3]!.clips[0]).toMatchObject({ timelineIn: 7, sourceIn: 20, sourceOut: 23, freezeFrame: true });
  expect(result.tracks[3]!.clips[1]).toMatchObject({ timelineIn: 11, sourceIn: 35, sourceOut: 38 });
});

it("rejecting a bundled graphic + camera framing edit undoes both the graphic and its camera zoom while keeping later graphics intact", async () => {
  const { proposeChange } = await import("./changes.js");
  const { ctx } = app;
  const user = localUser(ctx);
  ctx.repos.projects.putMedia(project.id, { id: "camera", name: "cam.mov", kind: "video", path: "cam.mov", duration: 90, width: 1920, height: 1080 }, "ready");
  ctx.repos.projects.putMedia(project.id, { id: "gfx1", name: "Card1.png", kind: "graphic", path: "gfx1.png", duration: 10, width: 1920, height: 1080, hasAlpha: true }, "ready");
  ctx.repos.projects.putMedia(project.id, { id: "gfx2", name: "Card2.png", kind: "graphic", path: "gfx2.png", duration: 10, width: 1920, height: 1080, hasAlpha: true }, "ready");
  // Two separate camera clips on v1 (as on any cut talking-head edit) + a shared graphics track.
  const base = emptyTimeline(project.id);
  base.tracks[0]!.clips = [
    makeMediaClip("camera", 0, 30, 0, { id: "cam_a", volume: 0 }),
    makeMediaClip("camera", 32, 62, 30, { id: "cam_b", volume: 0 }),
  ];
  base.tracks.push({ id: "visuals", kind: "video", name: "Graphics", muted: false, hidden: false, clips: [] });
  const v0 = storeVersion(ctx, project.id, base, { parent: null });
  ctx.repos.projects.update(project.id, { head: v0.version });
  const branch = ctx.repos.projects.get(project.id)!.branch ?? "main";

  // Save 1: graphic 1 at 10–20s bundled with camera shift on cam_a.
  const save1 = proposeChange(ctx, user, project.id, {
    fromVersion: v0.version,
    description: "Added Card 1 beside you",
    reason: "Shows Card 1 while you explain it.",
    autoApprove: true,
    ops: [
      { op: "addClip", trackId: "visuals", clip: makeMediaClip("gfx1", 0, 10, 10, { id: "clip_gfx1", volume: 0 }) },
      { op: "splitClip", clipId: "cam_a", at: 9.25, newClipId: "cam_a_mid" },
      { op: "splitClip", clipId: "cam_a_mid", at: 20.75, newClipId: "cam_a_end" },
      { op: "updateClip", clipId: "cam_a_mid", patch: { transform: { x: -0.22, y: 0.27, scale: 1.62 } } },
    ],
    timelineEdits: [{ label: "Card 1", range: { start: 10, end: 20 }, reason: "Shows Card 1." }],
  });

  // Save 2: graphic 2 at 40–50s bundled with camera shift on cam_b.
  const save2 = proposeChange(ctx, user, project.id, {
    fromVersion: save1.change.toVersion,
    description: "Added Card 2 beside you",
    reason: "Shows Card 2 while you explain it.",
    autoApprove: true,
    ops: [
      { op: "addClip", trackId: "visuals", clip: makeMediaClip("gfx2", 0, 10, 40, { id: "clip_gfx2", volume: 0 }) },
      { op: "splitClip", clipId: "cam_b", at: 39.25, newClipId: "cam_b_mid" },
      { op: "splitClip", clipId: "cam_b_mid", at: 50.75, newClipId: "cam_b_end" },
      { op: "updateClip", clipId: "cam_b_mid", patch: { transform: { x: -0.22, y: 0.27, scale: 1.62 } } },
    ],
    timelineEdits: [{ label: "Card 2", range: { start: 40, end: 50 }, reason: "Shows Card 2." }],
  });

  // Rejecting Card 1 removes BOTH clip_gfx1 AND its camera shift on cam_a, while keeping Card 2 and cam_b's shift intact!
  const head = ctx.repos.projects.get(project.id)!.head!;
  const { project: after } = rejectEdits(
    ctx, user, project.id, save1.change.threadId,
    [{ changeId: save1.change.id, spot: 0, label: "Card 1", range: { start: 10, end: 20 } }],
    head,
    branch,
  );
  const tl = ctx.repos.versions.get(project.id, after.head!)!.timeline;
  const visuals = tl.tracks.find(t => t.id === "visuals")!;
  expect(visuals.clips.map(c => c.id)).toEqual(["clip_gfx2"]);
  const v1 = tl.tracks.find(t => t.id === "v1")!;
  // cam_a is restored to its original un-split, un-zoomed wide shot...
  const camA = v1.clips.filter(c => c.timelineIn < 29);
  expect(camA).toHaveLength(1);
  expect(camA[0]!.id).toBe("cam_a");
  expect((camA[0] as { transform?: unknown }).transform).toBeUndefined();
  // ...while cam_b's shifted framing for Card 2 stays intact.
  const camBMid = v1.clips.find(c => c.id === "cam_b_mid") as { transform?: { scale: number; x: number } } | undefined;
  expect(camBMid?.transform).toMatchObject({ x: -0.22, scale: 1.62 });
});

function pairedEdits(kindOfOverlay: "graphic" | "video" = "graphic") {
  const { ctx } = app;
  const user = localUser(ctx);
  for (const [id, kind] of [["cam", "video"], ["card", kindOfOverlay]] as const) {
    ctx.repos.projects.putMedia(project.id, { id, name: id, kind, path: id, duration: 90, width: 1920, height: 1080 }, "ready");
  }
  const base = emptyTimeline(project.id);
  base.tracks[0]!.clips = [makeMediaClip("cam", 0, 10, 0, { id: "a" }), makeMediaClip("cam", 12, 22, 10, { id: "b" }),
    makeMediaClip("cam", 25, 35, 20, { id: "c" })];
  base.tracks.push({ id: "cards", kind: "video", name: "Cards", muted: false, hidden: false, clips: [] });
  const first = storeVersion(ctx, project.id, base, { parent: null });
  ctx.repos.projects.update(project.id, { head: first.version });
  const place = (id: string, time: number) => ({ op: "addClip" as const, trackId: "cards", clip: makeMediaClip("card", 0, 8, time, { id, volume: 0 }) });
  const shift = (clipId: string) => ({ op: "updateClip" as const, clipId, patch: { transform: { x: -0.2, y: 0, scale: 1.5, rotation: 0 } } });
  return { ctx, user, first, place, shift, branch: project.branch ?? "main" };
}

it.each(["graphic", "video"] as const)("rejects a %s and its framing as one row in a batch, even when the rows are reversed", async kind => {
  const { proposeChange } = await import("./changes.js");
  const { ctx, user, first, place, shift, branch } = pairedEdits(kind);
  const rows = [{ label: "Second", range: { start: 21, end: 29 } }, { label: "First", range: { start: 1, end: 9 } }];
  const { change } = proposeChange(ctx, user, project.id, {
    fromVersion: first.version, description: "Show two cards", autoApprove: true,
    ops: [place("left", 1), place("right", 21), shift("a"), shift("c")], timelineEdits: rows,
  });
  const later = proposeChange(ctx, user, project.id, {
    fromVersion: change.toVersion, description: "Independent zoom", autoApprove: true,
    ops: [shift("b")], timelineEdits: [{ label: "Detail", range: { start: 10, end: 20 } }],
  });
  const read = (version: string) => ctx.repos.versions.get(project.id, version)?.timeline;
  const listed = threadTimeline(buildThreads({ changes: [change], notes: [], tasks: [] })[0]!, read(later.change.toVersion)!,
    ctx.repos.versions.links(project.id), read, project.settings.fps, ctx.repos.projects.listMedia(project.id));
  expect(listed.map(e => e.label).sort()).toEqual(["First", "Second"]);
  const { timeline } = rejectEdits(ctx, user, project.id, change.threadId, [{ changeId: change.id, spot: 1, ...rows[1]! }],
    later.change.toVersion, branch);
  expect(timeline.tracks).toEqual(applyOps(first, [place("right", 21), shift("c"), shift("b")]).tracks);
});

it("keeps separate supporting saves available for a scoped rejection without treating overlap as ownership", async () => {
  const { proposeChange } = await import("./changes.js");
  const { createTask } = await import("./tasks.js");
  const { taskPrompt } = await import("./taskPrompts.js");
  const { ctx, user, first, place, shift, branch } = pairedEdits();
  const { change: support } = proposeChange(ctx, user, project.id, {
    fromVersion: first.version, description: "Layout", autoApprove: true, ops: [shift("a"), shift("b"), shift("c")],
    timelineEdits: [{ label: "Layout", range: { start: 0, end: 30 }, reason: "Leave space for both cards." }],
  });
  const row = { label: "First", range: { start: 1, end: 9 } };
  const { change } = proposeChange(ctx, user, project.id, {
    fromVersion: support.toVersion, description: "Card", autoApprove: true, ops: [place("left", 1)], timelineEdits: [row],
  });
  for (const saved of [support, change]) ctx.repos.changes.put({ ...saved, taskId: "task_one", threadId: "thread_one" });
  const reject = () => rejectEdits(ctx, user, project.id, "thread_one", [{ changeId: change.id, spot: 0, ...row }], change.toVersion, branch);
  expect(reject).toThrow("This edit can’t be put back as it was.");
  expect(ctx.repos.projects.get(project.id)!.head).toBe(change.toVersion);
  const request = createTask(ctx, { projectId: project.id, kind: "edit", agent: "claude", instruction: "The editor rejected the first card.",
    context: { changeId: change.id, editIndex: 0, time: 1, end: 9, message: "Reject edit", threadId: "thread_one" },
    createdBy: { type: "human", name: "Editor" } });
  const { instruction } = taskPrompt(ctx, request);
  expect(instruction).toContain("Leave space for both cards.");
  expect(instruction).toContain(`"before":"${first.version}","after":"${support.toVersion}"`);
  expect(instruction).toContain("Preserve other uses of shared work");
  expect(taskPrompt(ctx, { ...request, context: { ...request.context, message: "Revise" } }).instruction).not.toContain("Preserve other uses of shared work");

  // An unrelated run's framing at the very same time is not part of this rejection.
  ctx.repos.changes.put({ ...support, taskId: "another_task", threadId: "thread_one" });
  expect(reject().timeline.tracks).toEqual(applyOps(first, [shift("a"), shift("b"), shift("c")]).tracks);
});

it("does not undo a shared move wholesale when rejecting one of its visuals", async () => {
  const { proposeChange } = await import("./changes.js");
  const { rejectionContext } = await import("./rejection.js");
  const { ctx, user, first, place, shift, branch } = pairedEdits();
  const rows = [{ label: "First card", range: { start: 1, end: 9 } }, { label: "Next card", range: { start: 11, end: 19 } }];
  const { change } = proposeChange(ctx, user, project.id, {
    fromVersion: first.version, description: "Two cards on a shared camera move", autoApprove: true,
    ops: [place("first", 1), place("second", 11), shift("a"), shift("b")], timelineEdits: rows,
  });
  expect(() => rejectEdits(ctx, user, project.id, change.threadId, [{ changeId: change.id, spot: 0, ...rows[0]! }],
    change.toVersion, branch)).toThrow("This edit can’t be put back as it was.");
  const head = ctx.repos.projects.get(project.id)!;
  expect(head.head).toBe(change.toVersion);
  const context = rejectionContext(ctx, head, ctx.repos.versions.get(project.id, head.head!)!.timeline, change, 0);
  expect(context).toContain("Next card");
  expect(context).not.toContain("First card");
});

it.each(["graphic", "video"] as const)("keeps a flagged %s and its explicit camera move on one line, including the lead-in and return", async kind => {
  const { proposeChange } = await import("./changes.js");
  const { ctx, user, first, place, shift, branch } = pairedEdits(kind);
  const { change } = proposeChange(ctx, user, project.id, {
    fromVersion: first.version, description: "Show the example beside the speaker", autoApprove: true,
    framedVisualId: "example",
    ops: [place("example", 1),
      { op: "splitClip", clipId: "a", at: 0.5, newClipId: "camera_move" },
      { op: "splitClip", clipId: "camera_move", at: 9.5, newClipId: "camera_return" },
      shift("camera_move")],
    timelineEdits: [
      { label: "Example", range: { start: 1, end: 9 }, reason: "Shows the example.", check: "Check the fine print." },
      { label: "Reframe", range: { start: 0.5, end: 9.5 }, reason: "Keeps the speaker visible." },
    ],
  });
  const read = (version: string) => ctx.repos.versions.get(project.id, version)?.timeline;
  const listed = threadTimeline(buildThreads({ changes: [change], notes: [], tasks: [] })[0]!, read(change.toVersion)!,
    ctx.repos.versions.links(project.id), read, project.settings.fps, ctx.repos.projects.listMedia(project.id));
  expect(ctx.repos.changes.get(change.id)?.framedVisualId).toBe("example");
  expect(listed).toMatchObject([{ spot: 0, range: { start: 0.5, end: 9.5 }, check: "Check the fine print." }]);
  const { timeline } = rejectEdits(ctx, user, project.id, change.threadId, [listed[0]!], change.toVersion, branch);
  expect(timeline.tracks).toEqual(first.tracks);
});
