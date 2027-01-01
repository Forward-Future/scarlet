import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildThreads, threadTimeline } from "@scarlet/shared";
import { applyOps, clipEnd, createProject, crossfadeJoins, emptyTimeline, expandCutEdits, makeMediaClip, makeTrack, splitJoinOps, SOUND_EFFECTS, timelineDuration, timelineFromKeepRanges, type Change, type Clip, type MediaClip, type Project, type Timeline, type TimelineOp, type Track } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "../app.js";
import { localUser } from "../auth.js";
import { leftOutOf } from "./changes/leftOutAndRepairs.js";
import { adjustAppliedCut, adjustAppliedEdit, recordHistoryEdit, rejectEdits } from "./cutHistory.js";
import { reviewOnLatest } from "./reviewOnLatest.js";
import { storeVersion } from "./timeline.js";

let dataDir: string;
let app: ScarletApp;
let project: Project;

// One library for all of them, each with a project of its own: opening one takes Windows seconds.
beforeAll(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "scarlet-cut-history-"));
  app = createApp({ dataDir, env: {}, log: () => {} });
});
beforeEach(() => { project = app.ctx.repos.projects.insert(createProject("Long interview")); });
afterEach(async () => {
  while (app.ctx.pending.size) await Promise.allSettled(app.ctx.pending);
  app.ctx.repos.projects.remove(project.id);
});
afterAll(async () => {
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

/** A 60 s interview with things laid over it: some run into 20–26 s, lie inside it or run out of it. */
function laidOver(): Timeline {
  const tl = timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 60 }]);
  const caption = (id: string, timelineIn: number, timelineOut: number, text: string) => ({ id, kind: "caption" as const, timelineIn, timelineOut, text, enabled: true });
  tl.tracks.push(
    { ...makeTrack("video", "Titles", "v2"), clips: [makeMediaClip("title", 0, 5, 17, { id: "runs_in", volume: 0, videoFadeOut: 0.5 })] },
    { ...makeTrack("video", "Street", "v3"), clips: [makeMediaClip("street", 3, 8, 25, { id: "runs_out", volume: 0, videoFadeIn: 0.5 })] },
    { ...makeTrack("video", "Charts", "v4"), clips: [makeMediaClip("chart", 0, 2, 22.5, { id: "inside", volume: 0 }), makeMediaClip("chart", 2, 6, 40, { id: "later", volume: 0 })] },
    { ...makeTrack("audio", "Effects", "a2"), clips: [makeMediaClip("chime", 0, 1, 21, { id: "chime", volume: 0.5 })] },
    { ...makeTrack("caption", "Captions", "c1"), clips: [caption("c1", 17, 19.5, "so that is why"), caption("c2", 20.5, 23, "no, the second"), caption("c3", 27, 29, "works like this")] },
  );
  tl.markers = [{ id: "inside", time: 23, kind: "note", text: "Look here", resolved: false }, { id: "after", time: 50, kind: "note", text: "The end", resolved: false }];
  return tl;
}

/** That interview with 20–26 s cut out of it by one request, on the video as `since` has left it. */
function cutAside(since: (cut: Timeline) => Timeline = cut => cut, interview = laidOver()) {
  const { ctx } = app;
  const user = localUser(ctx);
  for (const [id, kind] of [["camera", "video"], ["title", "graphic"], ["chart", "graphic"], ["street", "video"], ["chime", "audio"]] as const) {
    ctx.repos.projects.putMedia(project.id, { id, name: id, kind, path: id }, "ready");
  }
  const first = storeVersion(ctx, project.id, interview, { parent: null });
  const ops = [{ op: "rippleDelete" as const, start: 20, end: 26 }];
  const cut = storeVersion(ctx, project.id, applyOps(first, ops), { parent: first.version, changeId: "chg_aside" });
  const change: Change = { id: "chg_aside", projectId: project.id, description: "Cut the aside", author: { type: "agent", id: "codex", name: "codex" }, state: "approved", threadId: "thread",
    fromVersion: first.version, toVersion: cut.version, appliedOnto: first.version, appliedVersion: cut.version, ops, timelineEdits: [{ label: "Cut the aside", range: { start: 20, end: 20 } }],
    noteIds: [], renders: [], ranges: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  ctx.repos.changes.put(change);
  const head = storeVersion(ctx, project.id, since(cut), { parent: cut.version });
  ctx.repos.projects.update(project.id, { head: head.version });
  const branch = ctx.repos.projects.get(project.id)!.branch ?? "main";
  const aside = { changeId: "chg_aside", spot: 0, label: "Cut the aside", range: { start: 20, end: 20 }, at: 20, before: { version: first.version, removed: { start: 20, end: 26 } } };
  return { first, head, change, aside, branch,
    reject: (before = aside.before) => rejectEdits(ctx, user, project.id, "thread", [{ ...aside, before }], head.version, branch).timeline,
    /** Both its edges dragged together. */
    close: () => ctx.repos.versions.get(project.id, adjustAppliedCut(ctx, user, project.id, "thread", aside, { start: 23, end: 23 }, head.version, branch).project.head!)!.timeline };
}

it("puts back everything a rejected cut took out, each thing where it was", () => {
  const { first, head, reject, close } = cutAside();
  // The cut took the chart, the chime, a caption and a marker's place, and an end of the title and of the street shot.
  expect(head.tracks.map(t => t.clips.map(c => c.id))).not.toEqual(first.tracks.map(t => t.clips.map(c => c.id)));
  const back = reject();
  expect(back.tracks).toEqual(first.tracks);
  expect(back.markers).toEqual(first.markers);
  // The same when both its edges are dragged together.
  app.ctx.repos.projects.update(project.id, { head: head.version });
  const closed = close();
  expect(closed.tracks).toEqual(first.tracks);
  expect(closed.markers).toEqual(first.markers);
});

it("puts back what lay over a rejected cut whichever version the window names, and leaves later edits as they are", () => {
  // Since the cut, a title came in after it and 30–32 s went.
  const { first, head, change, reject } = cutAside(cut => applyOps(cut, [
    { op: "addClip", trackId: "v2", clip: makeMediaClip("title", 0, 3, 30, { id: "new", volume: 0 }) },
    { op: "rippleDelete", start: 24, end: 26 }]));
  const { ctx } = app;
  const read = (v: string) => ctx.repos.versions.get(project.id, v)?.timeline;
  const row = threadTimeline({ id: "thread", title: "Tighten", changes: [change], tasks: [], notes: [] } as never, head, ctx.repos.versions.links(project.id), read, 30);
  // A window that names the copy its Before plays, which has none of it, gets it all back too.
  const [shown] = reviewOnLatest(ctx, project.id, head, 30, row, read);
  expect(shown!.beforeCut!.version).not.toBe(first.version);
  expect(read(shown!.beforeCut!.version)!.tracks.flatMap(t => t.clips).some(c => c.id === "inside")).toBe(false);
  const back = reject(shown!.beforeCut);
  const spans = (id: string) => back.tracks.find(t => t.id === id)!.clips.map(c => [c.id, c.timelineIn, clipEnd(c)]);
  expect(spans("v2")).toEqual([["runs_in", 17, 22], ["new", 34, 37]]);
  expect(spans("v3")).toEqual([["runs_out", 25, 30]]);
  expect(spans("v4")).toEqual([["inside", 22.5, 24.5], ["later", 38, 42]]);
  expect(spans("a2")).toEqual([["chime", 21, 22]]);
  expect(spans("c1")).toEqual([["c1", 17, 19.5], ["c2", 20.5, 23], ["c3", 27, 29]]);
  expect(back.markers.map(m => [m.id, m.time])).toEqual([["inside", 23], ["after", 48]]);
});

it("asks Scarlet when something that lay over a rejected cut can't go back as it was", () => {
  type Clips = Timeline["tracks"][number]["clips"];
  const on = (id: string, clips: (now: Clips) => Clips) => (cut: Timeline): Timeline => ({ ...cut, tracks: cut.tracks.map(t => t.id === id ? { ...t, clips: clips(t.clips) } : t) });
  const since = {
    "its track is gone": (cut: Timeline): Timeline => ({ ...cut, tracks: cut.tracks.filter(t => t.id !== "a2") }),
    "a backdrop plays there now": on("v4", now => [{ id: "bg", kind: "color", timelineIn: 18, timelineOut: 24, color: "#000000", opacity: 1, enabled: true }, ...now]),
    "the title looks different": on("v2", now => now.map(c => ({ ...c, opacity: 0.5 }))),
    "the captions were made again": on("c1", now => now.map(c => ({ ...c, id: `${c.id}_new` }))),
  };
  for (const [what, later] of Object.entries(since)) {
    const { head, reject, close } = cutAside(later);
    expect(() => reject(), what).toThrow("This edit can’t be put back as it was.");
    expect(() => close(), what).toThrow("This cut can’t be adjusted directly. Use Revise instead.");
    expect(app.ctx.repos.projects.get(project.id)!.head).toBe(head.version);
  }
  // One that was moved away since stays there, as it is.
  const moved = cutAside(on("v2", now => now.map(c => ({ ...c, timelineIn: 16 }))));
  expect(moved.reject().tracks.find(t => t.id === "v2")!.clips.map(c => [c.timelineIn, clipEnd(c)])).toEqual([[16, 19]]);
});

/** That interview with its picture silent beside its sound, and a small chart over each stretch the cut can take later. */
function apart(): Timeline {
  const interview = laidOver();
  interview.tracks[0]!.clips = [makeMediaClip("camera", 0, 60, 0, { id: "picture", volume: 0 })];
  interview.tracks.push({ ...makeTrack("audio", "Sound", "snd"), clips: [makeMediaClip("camera", 0, 60, 0, { id: "sound" })] },
    { ...makeTrack("video", "Arrows", "v5"), clips: [makeMediaClip("chart", 6, 7, 18.5, { id: "early", volume: 0 }), makeMediaClip("chart", 7, 8, 26.5, { id: "late", volume: 0 })] });
  return interview;
}

/**
 * That cut with 2 s more gone before it or after it, by its edge or by a second cut its conversation made at the same join.
 * `since` is what had changed by then, with `put` seconds of something put into those 2 s, and `later` what has changed
 * after it.
 */
function widerAside(how: "its edge" | "a second cut", side: "before" | "after", since?: (cut: Timeline) => Timeline, later: (now: Timeline) => Timeline = now => now, put = 0) {
  const { ctx } = app;
  const user = localUser(ctx);
  const { first, head, change, aside, branch } = cutAside(since, apart());
  let wider: string;
  if (how === "its edge") {
    wider = adjustAppliedCut(ctx, user, project.id, "thread", aside, side === "before" ? { start: 18, end: 26 } : { start: 20, end: 28 }, head.version, branch).project.head!;
  } else {
    const start = side === "before" ? 18 : 20, ops = [{ op: "rippleDelete" as const, start, end: start + 2 + put }];
    wider = storeVersion(ctx, project.id, applyOps(head, ops), { parent: head.version, changeId: "chg_more" }).version;
    ctx.repos.changes.put({ ...change, id: "chg_more", description: "Cut more of it", fromVersion: head.version, toVersion: wider, appliedOnto: head.version, appliedVersion: wider,
      ops, timelineEdits: [{ label: "Cut more of it", range: { start, end: start } }], createdAt: new Date(Date.now() + 1000).toISOString() });
  }
  const now = storeVersion(ctx, project.id, later(ctx.repos.versions.get(project.id, wider)!.timeline), { parent: wider });
  ctx.repos.projects.update(project.id, { head: now.version });
  // The one row the list has for it.
  const thread = ctx.repos.projects.threads(project.id).find(t => t.id === "thread")!;
  const rows = threadTimeline(thread, now, ctx.repos.versions.links(project.id), v => ctx.repos.versions.get(project.id, v)?.timeline, 30).filter(e => e.beforeCut);
  expect(rows.map(e => [e.at, e.beforeCut!.removed])).toEqual([side === "before" ? [18, { start: 18, end: 26 }] : [20, { start: 20, end: 28 }]]);
  const { changeId, spot, label, range, at, beforeCut } = rows[0]!, row = { changeId, spot, label, range, at: at!, before: beforeCut! };
  return { first, now,
    reject: () => rejectEdits(ctx, user, project.id, "thread", [row], now.version, branch).timeline,
    close: () => ctx.repos.versions.get(project.id, adjustAppliedCut(ctx, user, project.id, "thread", row, { start: 23, end: 23 }, now.version, branch).project.head!)!.timeline };
}

it("puts back all that a cut took however it grew, as it looks and sounds now", () => {
  const { ctx } = app;
  const round = (v: unknown) => typeof v === "number" ? Math.round(v * 1e3) / 1e3 : v;
  const plays = (tl: Timeline) => tl.tracks.map(t => t.clips.map(c => [c.id, c.timelineIn, clipEnd(c), ...c.kind === "media" ? [c.sourceIn, c.volume] : [c.kind === "caption" && c.text]].map(round)));
  const every = (track: string, change: (c: MediaClip) => Partial<MediaClip>) => (tl: Timeline): Timeline =>
    ({ ...tl, tracks: tl.tracks.map(t => t.id === track ? { ...t, clips: t.clips.map(c => ({ ...c, ...change(c as MediaClip) }) as MediaClip) } : t) });
  const asIs = (tl: Timeline) => tl, quiet = every("snd", () => ({ volume: 0.8 })), quieter = every("snd", () => ({ volume: 0.6 }));
  const inTime = every("v1", c => ({ sourceIn: c.sourceIn + 0.1, sourceOut: c.sourceOut + 0.1 }));
  for (const how of ["its edge", "a second cut"] as const) for (const side of ["before", "after"] as const) {
    for (const [since, later] of [[asIs, asIs], [quiet, quieter], [inTime, asIs], [asIs, inTime]] as const) {
      const { first, now, reject, close } = widerAside(how, side, since, later);
      const back = reject();
      expect(plays(back), `${how}, ${side}`).toEqual(plays(later(since(first))));
      expect(back.markers).toEqual(first.markers);
      ctx.repos.projects.update(project.id, { head: now.version });
      expect(plays(close()), `${how}, ${side}, by its edges`).toEqual(plays(later(since(first))));
    }
  }
});

it("puts back a cut that grew as it would have just before, with what came after it was first made and went as it grew", () => {
  const { ctx } = app;
  // Each cut names the clips it makes anew.
  const plays = (tl: Timeline) => ({ tracks: tl.tracks.map(t => t.clips.map(({ id: _id, label: _label, ...clip }) => clip)), markers: tl.markers });
  for (const side of ["before", "after"] as const) {
    // The two seconds that go when it grows, on the cut's clock, and a caption's place at the far end of them.
    const [start, from, to] = side === "before" ? [18, 17, 19.5] : [20, 20.5, 23], n = side === "before" ? 0 : 1;
    const beside = (cut: Timeline, track: string) => cut.tracks.find(t => t.id === track)!.clips[n]!.id;
    const since: Record<string, (cut: Timeline) => Timeline> = {
      "a graphic": cut => applyOps(cut, [{ op: "addClip", trackId: "v4", clip: makeMediaClip("chart", 10, 11, start + 0.5, { id: "new", volume: 0 }) }]),
      "a caption that runs past it": cut => ({ ...cut, tracks: [...cut.tracks, { ...makeTrack("caption", "Notes", "c9"),
        clips: [{ id: "new", kind: "caption", timelineIn: from, timelineOut: to, text: "in other words", enabled: true }] }] }),
      "a to-do": cut => ({ ...cut, markers: [...cut.markers, { id: "new", time: start + 1, kind: "todo", text: "Check this", resolved: false }] }),
      "a caption's new words": cut => applyOps(cut, [{ op: "updateClip", clipId: side === "before" ? "c1" : "c3", patch: { text: "said another way" } }]),
      "the gap a chart left": cut => applyOps(cut, [{ op: "removeClip", clipId: side === "before" ? "early" : "late" }]),
      "a punch-in on the shot it grew into": cut => applyOps(cut, [{ op: "updateClip", clipId: beside(cut, "v1"), patch: { transform: { x: 0, y: 0, scale: 1.15, rotation: 0 } } }]),
      "a level on the shot it grew into": cut => applyOps(cut, [{ op: "updateClip", clipId: beside(cut, "snd"), patch: { volume: 0.5 } }]),
    };
    // An edge goes no further than the shot beside it runs, and a second cut can take several.
    const several = (cut: Timeline) => applyOps(cut, [{ op: "splitClip", clipId: beside(cut, "snd"), at: start + 0.5, newClipId: "loud" },
      { op: "splitClip", clipId: "loud", at: start + 1.5, newClipId: "rest" }, { op: "updateClip", clipId: "loud", patch: { volume: 2 } }]);
    for (const [what, how, change] of [...Object.entries(since).flatMap(([what, change]) => (["its edge", "a second cut"] as const).map(how => [what, how, change] as const)), ["a louder shot", "a second cut", several] as const]) {
      const { now, reject, close } = widerAside(how, side, change);
      const back = [reject(), (ctx.repos.projects.update(project.id, { head: now.version }), close())];
      const before = cutAside(change, apart()).reject();
      for (const video of back) expect(plays(video), `${what}: ${how}, ${side}`).toEqual(plays(before));
    }
  }
});

it("asks Scarlet when a cut that grew took a card that came after it was first made", () => {
  const { ctx } = app;
  for (const side of ["before", "after"] as const) {
    const start = side === "before" ? 18 : 20;
    for (const card of [makeMediaClip("chart", 0, 1, start + 1, { id: "new", volume: 0 }), { id: "new", kind: "color" as const, color: "#000000", timelineIn: start + 1, timelineOut: start + 2, enabled: true }]) {
      const { now, reject, close } = widerAside("a second cut", side, cut => applyOps(cut, [{ op: "rippleInsertGap", at: start + 1, duration: 1 }, { op: "addClip", trackId: "v1", clip: card }]), undefined, 1);
      expect(() => reject(), `${card.kind}, ${side}`).toThrow("This edit can’t be put back as it was.");
      expect(() => close(), `${card.kind}, ${side}, by its edges`).toThrow("This cut can’t be adjusted directly. Use Revise instead.");
      expect(ctx.repos.projects.get(project.id)!.head).toBe(now.version);
    }
  }
});

it("asks Scarlet when a cut made shorter took a caption laid over what it gave back once it was longer again", () => {
  const { ctx } = app;
  const user = localUser(ctx);
  for (const laid of [false, true]) {
    const { first, head, aside, branch } = cutAside();
    const drag = (from: typeof aside, start: number, version: string) => {
      const { change, project: { head: made } } = adjustAppliedCut(ctx, user, project.id, "thread", from, { start, end: 26 }, version, branch);
      return { ...aside, changeId: change.id, at: start, before: { version: first.version, removed: { start, end: 26 } }, made: made! };
    };
    const shorter = drag(aside, 22, head.version);
    const given = ctx.repos.versions.get(project.id, shorter.made)!.timeline;
    const captioned = storeVersion(ctx, project.id, laid ? { ...given, tracks: [...given.tracks, { ...makeTrack("caption", "Notes", "c9"),
      clips: [{ id: "new", kind: "caption", timelineIn: 20.5, timelineOut: 21.5, text: "in other words", enabled: true }] }] } : given, { parent: shorter.made });
    ctx.repos.projects.update(project.id, { head: captioned.version });
    const { made, ...again } = drag(shorter, 20, captioned.version);
    const reject = () => rejectEdits(ctx, user, project.id, "thread", [again], made, branch).timeline;
    if (laid) expect(() => reject()).toThrow("This edit can’t be put back as it was.");
    else expect(reject().tracks[0]).toEqual(first.tracks[0]);
  }
});

it("asks Scarlet when an edge of a cut was dragged back in over something it had taken whole, which would be lost", () => {
  const { ctx } = app;
  const user = localUser(ctx);
  const interview = (change: (tl: Timeline) => void) => {
    const tl = timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 60 }]);
    change(tl);
    return tl;
  };
  const shot = (start: number, end: number, extra: Partial<MediaClip> = {}) => makeMediaClip("camera", start, end, start, extra);
  const took: Record<string, Timeline> = {
    "B-roll": interview(tl => tl.tracks.push({ ...makeTrack("video", "Street", "v3"), clips: [makeMediaClip("street", 3, 8.8, 20.1, { volume: 0 })] })),
    "a caption": interview(tl => tl.tracks.push({ ...makeTrack("caption", "Captions", "c1"), clips: [{ id: "c1", kind: "caption", timelineIn: 20.1, timelineOut: 25.9, text: "so that is why", enabled: true }] })),
    "a zoomed shot": interview(tl => { tl.tracks[0]!.clips = [shot(0, 20.1), shot(20.1, 25.9, { transform: { x: 0, y: 0, scale: 1.3, rotation: 0 } }), shot(25.9, 60)]; }),
  };
  for (const [what, tl] of Object.entries(took)) {
    const { first, head, aside, branch, reject } = cutAside(undefined, tl);
    expect(reject().tracks.map(t => t.clips.map(({ id: _id, ...clip }) => clip)), what).toEqual(first.tracks.map(t => t.clips.map(({ id: _id, ...clip }) => clip)));
    for (const [start, end] of [[20 + 10 / 30, 26], [20, 26 - 10 / 30]] as const) {
      ctx.repos.projects.update(project.id, { head: head.version });
      const { change, project: { head: made } } = adjustAppliedCut(ctx, user, project.id, "thread", aside, { start, end }, head.version, branch), dragged = made!;
      const row = { ...aside, changeId: change.id, at: start, before: { version: first.version, removed: { start, end } } };
      expect(() => rejectEdits(ctx, user, project.id, "thread", [row], dragged, branch), `${what}, ${start}–${end}`).toThrow("This edit can’t be put back as it was.");
      expect(() => adjustAppliedCut(ctx, user, project.id, "thread", row, { start: 23, end: 23 }, dragged, branch), `${what}, ${start}–${end}, by its edges`).toThrow("This cut can’t be adjusted directly. Use Revise instead.");
      expect(ctx.repos.projects.get(project.id)!.head).toBe(dragged);
    }
  }
});

it("asks Scarlet when the shot before a rejected cut was held or turned round since, and doesn't play that in place of the footage", () => {
  const { ctx } = app;
  const read = (v: string) => ctx.repos.versions.get(project.id, v)?.timeline;
  const plain = () => timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 60 }]);
  for (const interview of [plain, laidOver]) for (const how of [{ freezeFrame: true }, { reverse: true }]) {
    const { head, change, reject, close } = cutAside(cut => {
      const [shot, after] = cut.tracks[0]!.clips as [MediaClip, MediaClip];
      const last: MediaClip = { ...shot, id: "last", timelineIn: 19, sourceIn: 19, ...how };
      return { ...cut, tracks: [{ ...cut.tracks[0]!, clips: [{ ...shot, sourceOut: 19 }, last, after] }, ...cut.tracks.slice(1)] };
    }, interview());
    // The window can name the copy its Before plays instead of the version the cut was made on.
    const row = threadTimeline({ id: "thread", title: "Tighten", changes: [change], tasks: [], notes: [] } as never, head, ctx.repos.versions.links(project.id), read, 30);
    const [shown] = reviewOnLatest(ctx, project.id, head, 30, row, read);
    const what = `${interview.name}, ${JSON.stringify(how)}`;
    expect(() => reject(), what).toThrow("This edit can’t be put back as it was.");
    expect(() => reject(shown!.beforeCut), `${what}, from its Before`).toThrow("This edit can’t be put back as it was.");
    expect(() => close(), `${what}, by its edges`).toThrow("This cut can’t be adjusted directly. Use Revise instead.");
    expect(ctx.repos.projects.get(project.id)!.head).toBe(head.version);
  }
});

it("asks Scarlet when a cut is dragged shut from a shot held, slowed down or sped up since, and puts it back whole from one that plays on as it did", () => {
  const { ctx } = app;
  const user = localUser(ctx);
  for (const id of ["camera", "mic"]) ctx.repos.projects.putMedia(project.id, { id, name: id, kind: "video", path: `${id}.mov`, duration: 100 }, "ready");
  const branch = ctx.repos.projects.get(project.id)!.branch ?? "main";
  const shot = (sourceIn: number, sourceOut: number, timelineIn: number, extra: Partial<MediaClip> = {}) => makeMediaClip("camera", sourceIn, sourceOut, timelineIn, extra);
  const paced = (...keys: [time: number, speed: number][]) => ({ speedKeyframes: keys.map(([time, speed]) => ({ time, speed, ease: "linear" as const })) });
  /** 40 s of a recording with `removed` cut out, as its shots play now, and both edges of that cut dragged to `to`. */
  const shut = (removed: [number, number], shots: MediaClip[], to: number, voice?: MediaClip) => {
    const first = timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 40 }]);
    if (voice) first.tracks[1]!.clips = [{ ...voice, sourceOut: 40 }];
    const madeOn = storeVersion(ctx, project.id, first, { parent: null });
    const now = { ...first, tracks: first.tracks.map((t, i) => ({ ...t, clips: i === 0 ? shots : voice && i === 1 ? [voice] : t.clips })) };
    const head = storeVersion(ctx, project.id, now, { parent: madeOn.version });
    ctx.repos.projects.update(project.id, { head: head.version });
    const at = removed[0] === 0 ? 0 : clipEnd(shots.findLast(s => s.sourceIn < removed[0])!);
    const cut = { changeId: "chg_pass", spot: 0, label: "Cut the aside", range: { start: at, end: at }, at, before: { version: madeOn.version, removed: { start: removed[0], end: removed[1] } } };
    const saved = adjustAppliedCut(ctx, user, project.id, "thread", cut, { start: to, end: to }, head.version, branch).project.head!;
    return ctx.repos.versions.get(project.id, saved)!.timeline.tracks[0]!.clips.map(c => c.kind === "media" && [c.timelineIn, clipEnd(c), c.sourceIn, c.sourceOut]);
  };
  const refused = "This cut can’t be adjusted directly. Use Revise instead.";
  // The 4 s before the join slow to half speed: they'd play 3 s of the 6 in that time.
  const slowed = [shot(0, 16, 0), shot(16, 20, 16, paced([0, 1], [2, 0.5])), shot(26, 40, 23)];
  expect(() => shut([20, 26], slowed, 26), "by its left edge").toThrow(refused);
  expect(() => shut([20, 26], slowed, 23), "by both").toThrow(refused);
  expect(shut([20, 26], slowed, 20)).toEqual([[0, 16, 0, 16], [16, 23, 16, 20], [23, 43, 20, 40]]);
  // The start and the end of the video have a shot on one side only.
  expect(() => shut([0, 6], [shot(6, 40, 0, paced([0, 0.5], [2, 1]))], 0), "the start is slower").toThrow(refused);
  expect(shut([0, 6], [shot(6, 40, 0)], 0)).toEqual([[0, 40, 0, 40]]);
  const ends = { slower: [shot(0, 34, 0, paced([0, 1], [30, 1], [32, 0.5]))], faster: [shot(0, 34, 0, paced([0, 1], [30, 1], [32, 2]))], held: [shot(0, 32, 0), shot(32, 34, 32, { freezeFrame: true })] };
  for (const [how, shots] of Object.entries(ends)) expect(() => shut([34, 40], shots, 40), `the end is ${how}`).toThrow(refused);
  expect(shut([34, 40], [shot(0, 34, 0)], 40)).toEqual([[0, 40, 0, 40]]);
  // The voice on a track of its own plays on as it did. The picture over it doesn't.
  const voice = makeMediaClip("mic", 0, 34, 0);
  expect(() => shut([34, 40], [shot(0, 33, 0, { volume: 0, ...paced([0, 1], [31.5, 1], [32.5, 0.5]) })], 40, voice), "only its picture is slower").toThrow(refused);
});

it("gives a rejected cut's footage back as it looked and sounded, not as the shot before it does", () => {
  const { ctx } = app;
  const user = localUser(ctx);
  ctx.repos.projects.putMedia(project.id, { id: "camera", name: "interview.mov", kind: "video", path: "camera.mov" }, "ready");
  // The answer, 20–30 s, is punched in and quieter.
  const tl = timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 20 }, { start: 20, end: 30 }, { start: 30, end: 60 }]);
  Object.assign(tl.tracks[0]!.clips[1]!, { transform: { x: 0, y: 0, scale: 1.3, rotation: 0 }, volume: 0.4 });
  const first = storeVersion(ctx, project.id, tl, { parent: null });
  const branch = ctx.repos.projects.get(project.id)!.branch ?? "main";
  // Its first seconds, some either side of where it starts, some either side of where it ends, and all of it and more.
  for (const [start, end] of [[20, 23], [18, 22], [28, 33], [18, 33]] as const) {
    const cut = storeVersion(ctx, project.id, applyOps(first, [{ op: "rippleDelete", start, end }]), { parent: first.version });
    ctx.repos.projects.update(project.id, { head: cut.version });
    const edit = { changeId: "chg_pass", spot: 0, label: "Cut the restart", range: { start, end: start }, at: start, before: { version: first.version, removed: { start, end } } };
    expect(rejectEdits(ctx, user, project.id, "thread", [edit], cut.version, branch).timeline.tracks, `${start}–${end}`).toEqual(first.tracks);
  }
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

/** One request's edit, saved on `onto`. */
function save(id: string, onto: Timeline, ops: TimelineOp[], label: string, range: { start: number; end: number }, threadId?: string, made = applyOps(onto, ops)) {
  const { ctx } = app;
  const next = storeVersion(ctx, project.id, made, { parent: onto.version, changeId: id });
  ctx.repos.changes.put({ id, projectId: project.id, threadId, description: label, author: { type: "agent", id: "codex", name: "codex" }, state: "approved", noteIds: [], renders: [], ranges: [],
    fromVersion: onto.version, toVersion: next.version, appliedOnto: onto.version, appliedVersion: next.version, ops, timelineEdits: [{ label, range }],
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
  ctx.repos.projects.update(project.id, { head: next.version });
  return next;
}

describe.each(["rejected", "undone"])("a look that is %s once later edits have been to its shot", way => {
  const grade = { effects: [{ type: "grade", params: { exposure: 0.4 }, enabled: true }] };
  /** The video once the grade saved as `graded` is taken off it again. */
  const without = (graded: Timeline, range: { start: number; end: number }) => {
    const { ctx } = app;
    const user = localUser(ctx), { head, branch } = ctx.repos.projects.get(project.id)!;
    const { project: after } = way === "undone" ? recordHistoryEdit(ctx, user, project.id, graded.version, "revert", head!, branch ?? "main")
      : rejectEdits(ctx, user, project.id, "thread", [{ changeId: "chg_grade", spot: 0, label: "Brightened the recording", range }], head!, branch ?? "main");
    return ctx.repos.versions.get(project.id, after.head!)!.timeline;
  };

  it("comes off every piece a zoom split the shot into, and the zoom stays", () => {
    const { ctx } = app;
    ctx.repos.projects.putMedia(project.id, { id: "camera", name: "interview.mov", kind: "video", path: "camera.mov" }, "ready");
    const first = storeVersion(ctx, project.id, timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 10 }, { start: 12, end: 40 }]), { parent: null });
    const shots = first.tracks.find(t => t.kind === "video")!.clips.map(c => c.id);
    const graded = save("chg_grade", first, shots.map(clipId => ({ op: "updateClip", clipId, patch: grade })), "Brightened the recording", { start: 0, end: 38 });
    save("chg_zoom", graded, [{ op: "splitClip", clipId: shots[1]!, at: 20, newClipId: "in" }, { op: "splitClip", clipId: "in", at: 24, newClipId: "after" },
      { op: "updateClip", clipId: "in", patch: { transform: { x: 0, y: 0, scale: 1.2, rotation: 0 } } }], "Punch in", { start: 20, end: 24 });
    const now = without(graded, { start: 0, end: 38 }).tracks.find(t => t.kind === "video")!.clips;
    expect(now.map(c => c.kind === "media" && [c.timelineIn, c.effects, c.transform?.scale])).toEqual([[0, [], undefined], [10, [], undefined], [20, [], 1.2], [24, [], undefined]]);
  });

  it("comes off a clip a cut took out and the cut's rejection put back", () => {
    const { ctx } = app;
    for (const id of ["camera", "street"]) ctx.repos.projects.putMedia(project.id, { id, name: `${id}.mov`, kind: "video", path: `${id}.mov` }, "ready");
    const interview = timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 60 }]);
    interview.tracks.push({ ...makeTrack("video", "Street", "v2"), clips: [makeMediaClip("street", 0, 3, 22, { id: "street", volume: 0 })] });
    const first = storeVersion(ctx, project.id, interview, { parent: null });
    const graded = save("chg_grade", first, [{ op: "updateClip", clipId: "street", patch: grade }], "Brightened the recording", { start: 22, end: 25 });
    const cut = save("chg_cut", graded, [{ op: "rippleDelete", start: 20, end: 26 }], "Cut the aside", { start: 20, end: 20 });
    const back = rejectEdits(ctx, localUser(ctx), project.id, "thread", [{ changeId: "chg_cut", spot: 0, label: "Cut the aside", range: { start: 20, end: 20 }, at: 20,
      before: { version: graded.version, removed: { start: 20, end: 26 } } }], cut.version, ctx.repos.projects.get(project.id)!.branch ?? "main");
    expect(back.timeline.tracks).toEqual(graded.tracks);
    expect(without(graded, { start: 22, end: 25 }).tracks).toEqual(first.tracks);
  });
});

describe.each(["rejected", "dragged shut"])("a cut %s after an edit made before it was undone", way => {
  /** The video before and after that edit, and with the cut's 6 s back once the edit was undone, and the video with the cut was brought back after that if `again`. */
  const takenBack = (edit: TimelineOp, start: number, again = false) => {
    const { ctx } = app, user = localUser(ctx);
    for (const id of ["camera", "street", "chart"]) ctx.repos.projects.putMedia(project.id, { id, name: `${id}.mov`, kind: "video", path: `${id}.mov` }, "ready");
    const interview = timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 60 }]);
    interview.tracks.push({ ...makeTrack("video", "Street", "v2"), clips: [makeMediaClip("street", 5, 8, 40, { id: "later", volume: 0 })] },
      { ...makeTrack("video", "Charts", "v3"), clips: [makeMediaClip("chart", 0, 2, 23, { id: "chart", volume: 0 }), makeMediaClip("chart", 2, 4, 50, { id: "chart_later", volume: 0 })] });
    const first = storeVersion(ctx, project.id, interview, { parent: null });
    const edited = save("chg_first", first, [edit], "An edit", { start: 22, end: 25 });
    const cut = save("chg_cut", edited, [{ op: "rippleDelete", start, end: start + 6 }], "Cut the aside", { start, end: start });
    const { head, branch = "main" } = ctx.repos.projects.get(project.id)!;
    let { project: after } = recordHistoryEdit(ctx, user, project.id, edited.version, "revert", head!, branch);
    if (again) after = recordHistoryEdit(ctx, user, project.id, cut.version, "restore", after.head!, branch).project;
    const aside = { changeId: "chg_cut", spot: 0, label: "Cut the aside", range: { start: 20, end: 20 }, at: 20, before: { version: edited.version, removed: { start, end: start + 6 } } };
    const { project: back } = way === "rejected" ? rejectEdits(ctx, user, project.id, "thread", [aside], after.head!, branch)
      : adjustAppliedCut(ctx, user, project.id, "thread", aside, { start: start + 3, end: start + 3 }, after.head!, branch);
    return { first, edited, back: ctx.repos.versions.get(project.id, back.head!)!.timeline };
  };

  it.each<[string, TimelineOp, number]>([
    ["what that laid over it", { op: "addClip", trackId: "v2", clip: makeMediaClip("street", 0, 3, 22, { id: "street", volume: 0 }) }, 20],
    ["the look that gave a clip over it", { op: "updateClip", clipId: "chart", patch: { opacity: 0.4 } }, 20],
    ["the cut that made, which had moved it", { op: "rippleDelete", start: 5, end: 8 }, 17],
  ])("gets its footage back without %s", (_, undone, start) => {
    const { first, back } = takenBack(undone, start);
    expect(back.tracks).toEqual(first.tracks);
  });

  it("gets back all of what that laid over it where an earlier version has brought the rest back", () => {
    const { edited, back } = takenBack({ op: "addClip", trackId: "v2", clip: makeMediaClip("street", 0, 5, 22, { id: "street", volume: 0 }) }, 20, true);
    expect(back.tracks).toEqual(edited.tracks);
  });
});

/** What each track plays and how that looks and sounds, clips that run straight on into each other as one. */
function plays(tl: Timeline) {
  const round = (n: number) => Math.round(n * 1e3) / 1e3;
  return tl.tracks.map(({ clips }) => clips.reduce<{ at: number; end: number; from: number; look: unknown }[]>((all, clip) => {
    const { id: _id, label: _label, linkId: _linkId, timelineIn, sourceIn, sourceOut: _sourceOut, ...look } = clip as MediaClip;
    const next = { at: round(timelineIn), end: round(clipEnd(clip)), from: round(sourceIn - timelineIn), look }, last = all.at(-1);
    if (last && last.end === next.at && last.from === next.from && isDeepStrictEqual(last.look, look)) last.end = next.end;
    else all.push(next);
    return all;
  }, []));
}

describe("a cut rejected by the row the list gives it", () => {
  type Which = (clip: MediaClip) => boolean;
  const punch = { x: 0, y: 0, scale: 1.3, rotation: 0 }, recording: Which = c => c.mediaId === "camera", all: Which = () => true;
  const now = () => { const { ctx } = app; return ctx.repos.versions.get(project.id, ctx.repos.projects.get(project.id)!.head!)!.timeline; };

  /** These pieces of the recording, one after the other, then an outro of another one, and a track for B-roll. */
  const video = (pieces: [number, number][], outro = true) => {
    for (const id of ["camera", "street", "outro"]) app.ctx.repos.projects.putMedia(project.id, { id, name: `${id}.mov`, kind: "video", path: `${id}.mov`, duration: 600 }, "ready");
    const tl = timelineFromKeepRanges(project.id, "camera", pieces.map(([start, end]) => ({ start, end }))), [main] = tl.tracks;
    if (outro) main!.clips.push(makeMediaClip("outro", 3, 7, clipEnd(main!.clips.at(-1)!), { id: "outro" }));
    tl.tracks.push({ ...makeTrack("video", "Street", "v2"), clips: [] });
    return tl;
  };
  const start = (tl: Timeline) => {
    const first = storeVersion(app.ctx, project.id, tl, { parent: null });
    app.ctx.repos.projects.update(project.id, { head: first.version });
    return first;
  };

  let saves: number;
  beforeEach(() => { saves = 0; });
  /** The next save, on the video as it is, by one of two conversations. */
  const next = (label: string, ops: TimelineOp[], thread: string, range = { start: 0, end: 1 }) => save(`chg_${++saves}`, now(), ops, label, range, thread);
  const cut = (start: number, end: number, thread = "a") => next("Cut", [{ op: "rippleDelete", start, end }], thread, { start, end: start });
  const cutFaded = (start: number, end: number) => {
    const ops: TimelineOp[] = [{ op: "rippleDelete", start, end }], onto = now();
    return save(`chg_${++saves}`, onto, ops, "Cut", { start, end: start }, "a", crossfadeJoins(applyOps(onto, ops), undefined, [start], 0.1).timeline);
  };
  const patches = (patch: Partial<MediaClip>, which: Which) => now().tracks[0]!.clips.filter(c => which(c as MediaClip)).map((c): TimelineOp => ({ op: "updateClip", clipId: c.id, patch }));
  const give = (patch: Partial<MediaClip>, which: Which) => next("Look", patches(patch, which), "b");
  /** A video with that on some of its clips, as if made by hand. */
  const looking = (tl: Timeline, patch: Partial<MediaClip>, which: Which): Timeline =>
    ({ ...tl, tracks: tl.tracks.map((t, i) => i ? t : { ...t, clips: t.clips.map(c => which(c as MediaClip) ? { ...c, ...patch } as MediaClip : c) }) });

  const rowAt = (at: number) => listed().find(({ row }) => row.beforeCut && !row.rejected && Math.abs(row.at! - at) < 0.05)!;
  const asked = ({ row: { changeId, spot, label, range, at, savedCut, beforeCut } }: ReturnType<typeof rowAt>) => ({ changeId, spot, label, range, at: at!, before: (savedCut ?? beforeCut)! });
  const reject = (at: number, listed = rowAt(at)) => {
    const { thread, head, branch } = listed;
    return rejectEdits(app.ctx, localUser(app.ctx), project.id, thread, [asked(listed)], head, branch).timeline;
  };
  const inHistory = (action: "revert" | "restore") => (version: Timeline) => {
    const { head, branch = "main" } = app.ctx.repos.projects.get(project.id)!;
    recordHistoryEdit(app.ctx, localUser(app.ctx), project.id, version.version!, action, head!, branch);
  };
  const undo = inHistory("revert"), restore = inHistory("restore");
  const drag = (at: number, by: { start?: number; end?: number }, listed = rowAt(at)) => {
    const { row: { changeId, spot, label, range, at: join, savedCut, beforeCut }, thread, head, branch } = listed, before = (savedCut ?? beforeCut)!;
    adjustAppliedCut(app.ctx, localUser(app.ctx), project.id, thread, { changeId, spot, label, range, at: join!, before }, { start: before.removed.start + (by.start ?? 0), end: before.removed.end + (by.end ?? 0) }, head, branch);
  };

  /** A new version of a cut, by its own conversation or another: these steps on the video as it is, and where the cut is then. */
  const revise = (listed: Pick<ReturnType<typeof rowAt>, "row">, ops: TimelineOp[], at: number, thread = "a") => {
    const { changeId, spot } = listed.row, made = next("Cut again", ops, thread, { start: at, end: at }), { changes } = app.ctx.repos, change = changes.get(`chg_${saves}`)!;
    changes.put({ ...change, timelineEdits: change.timelineEdits!.map(edit => ({ ...edit, replaces: { changeId, spot } })) });
    return made;
  };
  const restoreCutAt = (at: number) => next("Put back", expandCutEdits(now(), [], 30, [{ op: "restoreCut", at }]).ops as TimelineOp[], "b", { start: at, end: at });
  const steps = (...removed: [number, number][]) => removed.map(([start, end]): TimelineOp => ({ op: "rippleDelete", start, end }));
  /** What the model does to give some of a cut back, or take more. */
  const adjusted = (at: number, deltaStart: number, deltaEnd: number) => expandCutEdits(now(), [], 30, [{ op: "adjustCut", at, deltaStart, deltaEnd }]).ops as TimelineOp[];
  const versions: [string, (() => TimelineOp[])[], number[]][] = [
    ["took more before it", [() => steps([18, 20])], [18]],
    ["took more after it", [() => steps([20, 22])], [20]],
    ["took more on both sides", [() => steps([20, 21], [19, 20])], [19]],
    ["took more twice", [() => steps([18, 20]), () => steps([18, 19])], [18, 18]],
    ["gave some of its start back", [() => adjusted(20, 1, 0)], [21]],
    ["gave some of its end back", [() => adjusted(20, 0, -1)], [20]],
    ["took more before it and gave some of its end back", [() => steps([18, 20]), () => adjusted(18, 0, -2)], [18, 18]],
  ];
  it.each(versions.flatMap(([what, made, at]) => [[], [[0, 12], [15, 45], [48, 63]]].map(pieces => [what, pieces.length ? "in one of three shots" : "in the only shot", made, at, pieces] as const)))(
    "puts back all that a cut took whose new version %s, %s", (_what, _where, made, at, pieces) => {
      const first = start(video(pieces.length ? pieces as [number, number][] : [[0, 60]])), before = plays(first);
      cut(20, 25);
      made.forEach((ops, i) => revise(rowAt(at[i - 1] ?? 20), ops(), at[i]!));
      const join = at.at(-1)!, saved = now().version!;
      expect(plays(reject(join))).toEqual(before);
      // Its edges dragged together do the same, and it comes back in the look the shot has been given since.
      app.ctx.repos.projects.update(project.id, { head: saved });
      const { removed } = rowAt(join).row.beforeCut!;
      drag(join, { start: removed.end - removed.start });
      expect(plays(now())).toEqual(before);
      app.ctx.repos.projects.update(project.id, { head: saved });
      give({ opacity: 0.5 }, recording);
      expect(plays(reject(join))).toEqual(plays(looking(first, { opacity: 0.5 }, recording)));
    });
  it.each([["on an empty video", false], ["in place of the recording", true]])("puts back all that a cut a first cut made took, made %s, whose new version took more", async (_, inPlace) => {
    const { proposeChange } = await import("./changes/propose.js");
    const { ctx } = app, first = start(inPlace ? video([[0, 60]]) : emptyTimeline(project.id));
    const { change } = proposeChange(ctx, localUser(ctx), project.id, { fromVersion: first.version, description: "First cut", firstCut: !inPlace, autoApprove: true, timeline: video([[0, 20], [25, 40], [42, 60]]) });
    revise(rowAt(20), steps([19.5, 20]), 19.5, change.threadId!);
    expect(plays(reject(19.5))).toEqual(plays(video([[0, 40], [42, 60]])));
  });
  it("puts back all that a cut took whose new version another conversation made", () => {
    const before = plays(start(video([[0, 60]])));
    cut(20, 25);
    revise(rowAt(20), steps([18, 20]), 18, "b");
    expect(rowAt(18).thread).toBe("b");
    expect(plays(reject(18))).toEqual(before);
  });
  it("asks Scarlet to take off a new version of a cut that left what the first one took out somewhere else, and takes it off where that is back", () => {
    const first = start(video([[0, 60]]));
    cut(20, 25);
    // It cut another passage too, and its row is that one.
    revise(rowAt(20), steps([35, 37]), 35);
    expect(() => reject(35)).toThrow("This edit can’t be put back as it was.");
    expect(() => drag(35, { start: 2 })).toThrow("This cut can’t be adjusted directly. Use Revise instead.");
    // Another conversation has given the first passage back since: the second one is all there is of the edit.
    restoreCutAt(20);
    expect(plays(reject(40))).toEqual(plays(first));
  });
  it("puts a cut back whose earlier version had taken more, where another conversation cut some of that since", () => {
    start(video([[0, 60]]));
    cut(20, 25);
    revise(rowAt(20), steps([20, 23]), 20);
    revise(rowAt(20), adjusted(20, 0, -3), 20);
    cut(21, 22, "b");
    expect(plays(reject(20))).toEqual(plays(video([[0, 26], [27, 60]])));
  });
  it("puts a cut back whose new version was saved with a cut elsewhere, and leaves that one", () => {
    start(video([[0, 60]]));
    cut(20, 25);
    const both = expandCutEdits(now(), [], 30, [{ op: "adjustCut", at: 20, deltaStart: 1 }, { op: "rippleDelete", start: 41, end: 43 }]);
    revise(rowAt(20), both.ops as TimelineOp[], 21);
    const { changes } = app.ctx.repos, change = changes.get(`chg_${saves}`)!;
    changes.put({ ...change, timelineEdits: [...change.timelineEdits!, { label: "Cut", range: { start: 41, end: 41 } }] });
    expect(plays(reject(21))).toEqual(plays(video([[0, 45], [47, 60]])));
  });
  it("puts a cut back whose versions met at times that add up only to a rounding error", () => {
    const before = plays(start(video([[0, 60]])));
    cut(20.1, 25.3);
    revise(rowAt(20.1), steps([18.7, 20.1]), 18.7);
    revise(rowAt(18.7), steps([18.7, 20.3]), 18.7);
    expect(plays(reject(18.7))).toEqual(before);
  });
  it("asks Scarlet to put a cut back where the window says less than its versions took", () => {
    start(video([[0, 60]]));
    const once = cut(20, 25);
    revise(rowAt(20), steps([18, 20]), 18);
    // What a linked computer on an earlier Scarlet says of it.
    const listed = rowAt(18), row = { ...listed.row, beforeCut: { version: once.version!, removed: { start: 18, end: 20 } } };
    expect(() => reject(18, { ...listed, row })).toThrow("This edit can’t be put back as it was.");
  });

  /** An edit's row, whatever it did, by its words. */
  const rowOf = (label: string) => listed().find(({ row }) => row.label === label)!;
  /** Something set on part of a video's only shot. */
  const over = (start: number, end: number, patch: Partial<MediaClip>, clipId = now().tracks[0]!.clips[0]!.id, id = "part"): TimelineOp[] =>
    [{ op: "splitClip", clipId, at: start, newClipId: id }, { op: "splitClip", clipId: id, at: end, newClipId: `${id}_rest` }, { op: "updateClip", clipId: id, patch }];
  const zoom = (scale: number) => ({ transform: { ...punch, scale } }) as Partial<MediaClip>;
  const part = (patch: Partial<MediaClip>): TimelineOp => ({ op: "updateClip", clipId: "part", patch });
  /** What an edit from 20 to 25 s did before it was a cut, and what takes that off again. */
  const earlier: [string, () => TimelineOp[], TimelineOp[]][] = [
    ["a zoom", () => over(20, 25, zoom(1.3)), [part(zoom(1))]],
    ["a level", () => over(20, 25, { volume: 0.5 }), [part({ volume: 1 })]],
    ["B-roll", () => [street(20, 5)], [{ op: "removeClip", clipId: "street" }]],
    ["B-roll with a zoom under it", () => [...over(20, 25, zoom(1.3)), street(20, 5)], [{ op: "removeClip", clipId: "street" }, part(zoom(1))]],
  ];
  /** What plays, with a framing set back to none as none. */
  const unframed = (tl: Timeline) => plays({ ...tl, tracks: tl.tracks.map(t => ({ ...t, clips: t.clips.map(c => {
    const { transform, ...clip } = c as MediaClip;
    return transform?.scale === 1 ? clip as MediaClip : c;
  }) })) });
  it.each(earlier.flatMap(([what, ops, off]) => ([[20, 25], [20.5, 24.5], [18, 23], [22, 27], [19, 26]] as const).flatMap(at => [
    [what, ...at, "", ops, []] as const, [what, ...at, ", in a save that takes it off first", ops, off] as const])))(
    "gets its footage back without what its edit was before, %s from 20 to 25 s, sent back to be cut from %s to %s s instead%s", (_, from, to, _how, ops, off) => {
      const first = plays(start(video([[0, 60]])));
      next("Help the point", ops(), "a", { start: 20, end: 25 });
      revise(rowOf("Help the point"), [...off, ...steps([from, to])], from);
      const saved = now().version!;
      expect(unframed(reject(from))).toEqual(first);
      app.ctx.repos.projects.update(project.id, { head: saved });
      drag(from, { start: to - from });
      expect(unframed(now())).toEqual(first);
    });

  /** The street again, or another recording, as B-roll of its own name. */
  const laid = (id: string, at: number, length: number, more: Partial<MediaClip> = {}, trackId = "v2") => {
    const { clip, ...op } = street(at, length) as { op: "addClip"; trackId: string; clip: MediaClip };
    return { ...op, trackId, clip: { ...clip, id, ...more } } as TimelineOp;
  };
  /** Gives the last save these edits, each its words and its stretch. */
  const naming = (...edits: [string, number, number][]) => {
    const { changes } = app.ctx.repos, change = changes.get(`chg_${saves}`)!;
    changes.put({ ...change, timelineEdits: edits.map(([label, start, end]) => ({ label, range: { start, end } })) });
  };
  it("leaves the other zoom of a save on, where one of them was sent back to be cut instead", () => {
    const first = start(video([[0, 60]])), other = over(10, 15, zoom(1.3), undefined, "other");
    next("Zooms", [...other, ...over(20, 25, zoom(1.5), "other_rest")], "a");
    naming(["Zoom on the hands", 10, 15], ["Zoom", 20, 25]);
    revise(rowOf("Zoom"), steps([20, 25]), 20);
    expect(plays(reject(20))).toEqual(plays(applyOps(first, other)));
  });
  it("leaves the other zoom of a save on, where the one sent back had been taken off with the cut", () => {
    const first = start(video([[0, 60]])), other = over(10, 15, zoom(1.3), undefined, "other");
    next("Zooms", [...other, ...over(20, 25, zoom(1.5), "other_rest")], "a");
    naming(["Zoom on the hands", 10, 15], ["Zoom", 20, 25]);
    revise(rowOf("Zoom"), [part(zoom(1)), ...steps([20, 24])], 20);
    expect(unframed(reject(20))).toEqual(plays(applyOps(first, other)));
  });
  it("leaves the other B-roll of a save on, where one piece was sent back to be cut instead", () => {
    const first = start(video([[0, 60]])), other = { ...street(10, 5), clip: { ...(street(10, 5) as { clip: Clip }).clip, id: "other" } } as TimelineOp;
    next("B-roll", [other, street(20, 5)], "a");
    naming(["The bridge", 10, 15], ["The street", 20, 25]);
    revise(rowOf("The street"), steps([20, 25]), 20);
    expect(plays(reject(20))).toEqual(plays(applyOps(first, [other])));
  });
  it("takes the piece off too that its save had left of the B-roll its edit was before, and leaves the same shot on that another request laid", () => {
    const first = start(video([[0, 60]])), other = { ...street(40, 5), clip: { ...(street(40, 5) as { clip: Clip }).clip, id: "other" } } as TimelineOp;
    next("Show the street", [street(20, 5)], "a", { start: 20, end: 25 });
    next("Show it again", [other], "b", { start: 40, end: 45 });
    // The cut divides the B-roll, and only the part with its name goes.
    revise(rowOf("Show the street"), [...steps([20.5, 24.5]), { op: "removeClip", clipId: "street" }], 20.5);
    expect(now().tracks.find(t => t.id === "v2")!.clips.map(c => [c.timelineIn, clipEnd(c)])).toEqual([[20.5, 21], [36, 41]]);
    expect(plays(reject(20.5))).toEqual(plays(applyOps(first, [other])));
  });
  it("gets its footage back plain where its edit was one zoom, then another, before it was a cut", () => {
    const first = plays(start(video([[0, 60]])));
    next("Zoom", over(20, 25, zoom(1.3)), "a", { start: 20, end: 25 });
    revise(rowOf("Zoom"), [part(zoom(1.6))], 20);
    const { changes } = app.ctx.repos, change = changes.get(`chg_${saves}`)!;
    changes.put({ ...change, timelineEdits: change.timelineEdits!.map(edit => ({ ...edit, label: "Closer", range: { start: 20, end: 25 } })) });
    revise(rowOf("Closer"), steps([20, 25]), 20);
    expect(plays(reject(20))).toEqual(first);
  });
  it("keeps what another request set on the passage while its edit was still a zoom", () => {
    const first = start(video([[0, 60]]));
    next("Zoom", over(20, 25, zoom(1.3)), "a", { start: 20, end: 25 });
    next("Softer", [part({ volume: 0.5 })], "b", { start: 20, end: 25 });
    revise(rowOf("Zoom"), steps([20, 25]), 20);
    expect(plays(reject(20))).toEqual(plays(applyOps(first, over(20, 25, { volume: 0.5 }, first.tracks[0]!.clips[0]!.id))));
  });
  it("keeps the zoom another request put in place of the one its edit was before", () => {
    const first = start(video([[0, 60]]));
    next("Zoom", over(20, 25, zoom(1.3)), "a", { start: 20, end: 25 });
    next("Closer", [part(zoom(1.6))], "b", { start: 20, end: 25 });
    revise(rowOf("Zoom"), steps([20, 25]), 20);
    expect(plays(reject(20))).toEqual(plays(applyOps(first, over(20, 25, zoom(1.6), first.tracks[0]!.clips[0]!.id))));
  });
  it("goes with the sound its edit was before, which lies right beside it", () => {
    const first = start({ ...video([[0, 60]]), tracks: [...video([[0, 60]]).tracks, { ...makeTrack("audio", "Sounds", "s1"), clips: [] }] });
    next("Whoosh", [{ op: "addClip", trackId: "s1", clip: makeMediaClip("street", 0, 1, 19, { id: "whoosh" }) }], "a", { start: 19, end: 20 });
    revise(rowOf("Whoosh"), steps([20, 25]), 20);
    expect(plays(reject(20))).toEqual(plays(first));
  });
  it("leaves on what its edit had set all along the video before it was a cut", () => {
    const first = start(video([[0, 60]]));
    next("Brighten the recording", patches({ opacity: 0.5 }, recording), "a", { start: 0, end: 60 });
    revise(rowOf("Brighten the recording"), steps([20, 25]), 20);
    expect(plays(reject(20))).toEqual(plays(looking(first, { opacity: 0.5 }, recording)));
  });
  it.each<[string, [number, number][]]>([["left on", []], ["taken off with the cut", [[0, 60]]]])("has the music along the video that its edit was before %s, as it is now", (_, off) => {
    const first = start(applyOps(video([[0, 60]]), [{ op: "addTrack", track: { ...makeTrack("audio", "Music", "m1"), clips: [] } }] as TimelineOp[]));
    const music = laid("song", 0, 60, { volume: 0.3 }, "m1");
    next("Music under it", [music], "a", { start: 0, end: 60 });
    revise(rowOf("Music under it"), [...off.map((): TimelineOp => ({ op: "removeClip", clipId: "song" })), ...steps([22, 23])], 22);
    expect(plays(reject(22))).toEqual(plays(off.length ? first : applyOps(first, [music])));
  });
  it.each([["left on round it", []], ["taken off with it", [{ op: "removeClip", clipId: "street" }]]] as [string, TimelineOp[]][])("goes with the B-roll its edit was before, %s, where only a second of its passage was cut", (_, off) => {
    const first = start(video([[0, 60]]));
    next("Cover the stumble", [street(20, 5)], "a", { start: 20, end: 25 });
    revise(rowOf("Cover the stumble"), [...off, ...steps([22, 23])], 22);
    expect(plays(reject(22))).toEqual(plays(first));
  });
  it("gets the shot back that its edit had put in before it was a cut", () => {
    start(video([[0, 60]]));
    const shot = makeMediaClip("street", 5, 10, 20, { id: "shot" }), put = next("Show the street", [{ op: "rippleInsertGap", at: 20, duration: 5 }, { op: "addClip", trackId: now().tracks[0]!.id, clip: shot }], "a", { start: 20, end: 25 });
    revise(rowOf("Show the street"), steps([20, 25]), 20);
    expect(plays(reject(20))).toEqual(plays(put));
  });
  it("leaves a to-do open again that its edit was before it was a cut", () => {
    const first = start(video([[0, 60]]));
    const todo = { op: "addMarker", marker: { id: "todo", time: 22, text: "Cut the aside?", kind: "todo", author: "agent" } } as TimelineOp;
    const left = next("Cut the aside?", [todo], "a", { start: 22, end: 22 });
    revise({ row: { changeId: `chg_${saves}`, spot: 0 } } as Pick<ReturnType<typeof rowAt>, "row">, steps([20, 25]), 20);
    const back = reject(20);
    expect(plays(back)).toEqual(plays(first));
    expect(back.markers.map(({ id, time }) => [id, time])).toEqual(left.markers.map(({ id, time }) => [id, time]));
  });

  it("gets the footage back that its edit had put back before it was a cut", () => {
    const first = start(video([[0, 60]]));
    cut(20, 25, "b");
    next("Keep the aside", expandCutEdits(now(), [], 30, [{ op: "restoreCut", at: 20 }]).ops as TimelineOp[], "a", { start: 20, end: 25 });
    revise(rowOf("Keep the aside"), steps([20, 25]), 20);
    // The first cut is in the list again too, at the same place.
    expect(plays(reject(20, rowOf("Cut again")))).toEqual(plays(first));
  });
  /** Names the last save's edit over a stretch. */
  const called = (label: string, start: number, end: number) => {
    const { changes } = app.ctx.repos, change = changes.get(`chg_${saves}`)!;
    changes.put({ ...change, timelineEdits: change.timelineEdits!.map(edit => ({ ...edit, label, range: { start, end } })) });
  };
  /** The footage of the cut at 20 s back, as the model puts it back, with more steps in the same save. */
  const given = (more: () => TimelineOp[]) => expandCutEdits(now(), [], 30, [{ op: "restoreCut", at: 20 }, ...more()]).ops as TimelineOp[];
  /** The same as a clip of its own that looks another way. */
  const relaid = (look: Partial<MediaClip>): TimelineOp[] => [{ op: "rippleInsertGap", at: 20, duration: 5 }, { op: "addClip", trackId: now().tracks[0]!.id, clip: makeMediaClip("camera", 20, 25, 20, { id: "part", ...look }) }];
  const came: [string, () => TimelineOp[]][] = [...earlier.map(([what, ops]): [string, () => TimelineOp[]] => [what, () => given(ops)]),
    ["a zoom, as a clip of its own,", () => relaid(zoom(1.3))], ["a level, as a clip of its own,", () => relaid({ volume: 0.5 })]];
  it.each(came.flatMap(([what, ops]) => (["its own", "another request's"] as const).flatMap(whose => ([[20, 25], [18, 27], [21, 24]] as const).map(at => [what, whose, ...at, ops] as const))))(
    "gets its footage back plain where %s had come with it as %s cut was put back, before it was cut from %s to %s s after all", (_, whose, from, to, ops) => {
      const first = plays(start(video([[0, 60]])));
      cut(20, 25, whose === "its own" ? "a" : "b");
      if (whose === "its own") revise(rowAt(20), ops(), 20);
      else next("Put back", ops(), "a");
      called("Put back, another way", 20, 25);
      revise(rowOf("Put back, another way"), steps([from, to]), from);
      // The other request's cut can be in the list again too, at the same place.
      const saved = now().version!, again = rowOf("Cut again");
      expect(unframed(reject(from, again))).toEqual(first);
      app.ctx.repos.projects.update(project.id, { head: saved });
      drag(from, { start: to - from }, again);
      expect(unframed(now())).toEqual(first);
    });
  it("asks Scarlet where some of another request's cut had been put back with a zoom, before it was cut after all", () => {
    start(video([[0, 60]]));
    cut(20, 26, "b");
    next("Put back", [{ op: "rippleInsertGap", at: 20, duration: 3 }, { op: "addClip", trackId: now().tracks[0]!.id, clip: makeMediaClip("camera", 20, 23, 20, { id: "part", ...zoom(1.3) }) }], "a", { start: 20, end: 23 });
    revise(rowOf("Put back"), steps([20, 23]), 20);
    const again = rowOf("Cut again");
    expect(() => reject(20, again)).toThrow("This edit can’t be put back as it was.");
    expect(() => drag(20, { start: 3 }, again)).toThrow("This cut can’t be adjusted directly. Use Revise instead.");
  });
  it.each([["all", 60, 66], ["some", 62, 64]] as const)("gets back %s of the footage its edit had added at the end before it was a cut", (_, from, to) => {
    start(video([[0, 60]], false));
    const put = next("One more thing", [{ op: "addClip", trackId: now().tracks[0]!.id, clip: makeMediaClip("camera", 80, 86, 60, { id: "more" }) }], "a", { start: 60, end: 66 });
    revise(rowOf("One more thing"), steps([from, to]), from);
    expect(plays(reject(from))).toEqual(plays(put));
  });
  it("gets all of it back where its edit had made several cuts under one name before it was one over all of them", () => {
    const first = plays(start(video([[0, 60]])));
    next("Tightened the pauses", steps([26, 27], [22, 23]), "a", { start: 21, end: 28 });
    revise(rowOf("Tightened the pauses"), steps([21, 27]), 21);
    expect(rowAt(21).row.beforeCut!.removed).toEqual({ start: 21, end: 29 });
    const saved = now().version!;
    expect(plays(reject(21))).toEqual(first);
    app.ctx.repos.projects.update(project.id, { head: saved });
    drag(21, { start: 8 });
    expect(plays(now())).toEqual(first);
  });
  /** The two shots of the recording in each other's place. */
  const swapped = (): TimelineOp[] => now().tracks[0]!.clips.slice(0, 2).map((clip, i): TimelineOp => ({ op: "moveClip", clipId: clip.id, timelineIn: i ? 0 : 30 }));
  const take = (from: number, to: number): TimelineOp => ({ op: "addClip", trackId: now().tracks[0]!.id, clip: makeMediaClip("street", from, to, 20, { id: "take" }) });
  const pace: [string, () => TimelineOp[], [number, number], number][] = [
    ["put another take in place of a longer one", () => [...steps([20, 25]), { op: "rippleInsertGap", at: 20, duration: 3 }, take(5, 8)], [20, 23], 20],
    ["put another take in place of a shorter one", () => [...steps([20, 21]), { op: "rippleInsertGap", at: 20, duration: 3 }, take(5, 8)], [20, 23], 20],
    ["sped it up", () => [...over(20, 25, { speed: 2 }), ...steps([22.5, 25])], [20, 22.5], 20],
    ["sped up what is beside it", () => [...over(20, 25, { speed: 2 }), ...steps([22.5, 25])], [20, 22.5], 24],
    ["slowed it down", () => [...over(20, 25, {}), { op: "rippleInsertGap", at: 25, duration: 5 }, part({ speed: 0.5 })], [20, 30], 21],
    ["put the shots in another order", swapped, [0, 60], 20],
    ["cut into it and zoomed in on the rest", () => [...over(20, 25, zoom(1.3)), ...steps([20, 22])], [20, 23], 20],
  ];
  it.each(pace)("comes back as the video was where its edit had %s before it was a cut", (_, ops, [from, to], at) => {
    const first = start(video([[0, 30], [40, 70]]));
    next("Another way", ops(), "a", { start: from, end: to });
    revise(rowOf("Another way"), steps([at, at + 2]), at);
    const saved = now().version!;
    expect(plays(reject(at))).toEqual(plays(first));
    app.ctx.repos.projects.update(project.id, { head: saved });
    const { removed } = rowAt(at).row.beforeCut!;
    drag(at, { start: removed.end - removed.start });
    expect(plays(now())).toEqual(plays(first));
    // What another request has done elsewhere since stays.
    app.ctx.repos.projects.update(project.id, { head: saved });
    next("Louder", patches({ volume: 0.5 }, c => c.mediaId === "outro"), "b");
    expect(plays(reject(at))).toEqual(plays(looking(first, { volume: 0.5 }, c => c.mediaId === "outro")));
  });
  it("leaves a voice cleaned all along as it is where the edit that did it sped a part up since, and was then cut", () => {
    const first = start(video([[0, 60]])), cleaned = { effects: [{ type: "denoise" as const, params: {}, enabled: true }] };
    next("Another way", patches(cleaned, recording), "a", { start: 0, end: 60 });
    revise(rowOf("Another way"), pace[2]![1](), 20);
    called("Faster", 20, 22.5);
    revise(rowOf("Faster"), steps([20, 22]), 20);
    const saved = now().version!, again = rowOf("Cut again");
    expect(plays(reject(20, again))).toEqual(plays(looking(first, cleaned, recording)));
    app.ctx.repos.projects.update(project.id, { head: saved });
    drag(20, { start: again.row.beforeCut!.removed.end - again.row.beforeCut!.removed.start }, again);
    expect(plays(now())).toEqual(plays(looking(first, cleaned, recording)));
  });
  it("says where the footage plays now of a cut that its edit had sped up before", () => {
    start(video([[0, 60]]));
    next("Faster", [...over(20, 25, { speed: 2 }), ...steps([22.5, 25])], "a", { start: 20, end: 22.5 });
    revise(rowOf("Faster"), steps([21, 22]), 21);
    const saved = now().version!, range = () => app.ctx.repos.changes.get(app.ctx.repos.versions.get(project.id, now().version!)!.changeId!)!.timelineEdits![0]!.range;
    reject(21);
    expect(range()).toEqual({ start: 22, end: 24 });
    app.ctx.repos.projects.update(project.id, { head: saved });
    drag(21, { start: 1 });
    expect(range()).toEqual({ start: 22, end: 24 });
  });
  it.each<[string, () => TimelineOp[], [number, number], number, (() => void)?]>([
    ["made several cuts under one name, and then one elsewhere", () => steps([26, 27], [22, 23]), [21, 28], 40],
    ["sped it up, and another request has changed that since", pace[2]![1], [20, 22.5], 24, () => next("Look", patches({ opacity: 0.5 }, c => c.speed === 2), "b")],
    ...[20, 22, 26].map((at): [string, () => TimelineOp[], [number, number], number] => ["cut into it and zoomed in on the rest, which are two rows in the list", () => [...over(20, 27, zoom(1.3)), ...steps([20, 22])], [20, 25], at]),
    ["sped it up, in one save with another edit", () => [...pace[2]![1](), ...patches({ volume: 0.5 }, c => c.mediaId === "outro")], [20, 22.5], 20, () => naming(["Another way", 20, 22.5], ["Quieter", 57.5, 61.5])],
  ])("asks Scarlet where its edit had %s before it was a cut", (_, ops, [from, to], at, since) => {
    start(video([[0, 30], [40, 70]]));
    next("Another way", ops(), "a", { start: from, end: to });
    since?.();
    revise(rowOf("Another way"), steps([at, at + 2]), at);
    // Where both of its cuts meet at one join, they are one row.
    const again = rowOf("Cut again") ?? rowAt(at), { removed } = again.row.beforeCut!;
    expect(() => reject(at, again)).toThrow("This edit can’t be put back as it was.");
    expect(() => drag(at, { start: removed.end - removed.start }, again)).toThrow("This cut can’t be adjusted directly. Use Revise instead.");
  });
  it("comes back as the video was where its edit, a look at first, had cut several places under one name, and then another", () => {
    const first = start(video([[0, 60]]));
    next("Dimmed", patches({ opacity: 0.9 }, recording), "a", { start: 0, end: 20 });
    revise(rowOf("Dimmed"), steps([12, 13], [9, 10], [6, 7]), 6);
    called("Cut the pauses instead", 5, 12);
    revise(rowOf("Cut the pauses instead"), steps([14, 15]), 14);
    const saved = now().version!, again = rowOf("Cut again");
    expect(plays(reject(14, again))).toEqual(plays(first));
    app.ctx.repos.projects.update(project.id, { head: saved });
    drag(14, { start: 1 }, again);
    expect(plays(now())).toEqual(plays(first));
  });
  it("takes the mark off that its edit had left before it was a cut", () => {
    const first = start(video([[0, 60]]));
    next("Look here", [{ op: "addMarker", marker: { id: "note", time: 22, text: "Look here", kind: "note", resolved: false } }] as TimelineOp[], "a", { start: 22, end: 22 });
    revise(rowOf("Look here"), steps([20, 25]), 20);
    const back = reject(20);
    expect(plays(back)).toEqual(plays(first));
    expect(back.markers).toEqual([]);
  });
  it("leaves one join of a save as it is, where the sound led the picture at the other before that was sent back to be cut", () => {
    const first = start(video([[0, 20], [30, 50], [60, 90]])), files = [{ id: "camera", name: "camera.mov", kind: "video" as const, path: "camera.mov", duration: 600, hasAudio: true }];
    const led = (...joins: { at: number; shift: number }[]) => splitJoinOps(first, files, 30, joins).ops;
    next("Smooth it", led({ at: 20, shift: -0.5 }, { at: 40, shift: -0.5 }), "a");
    naming(["The sound leads", 19.5, 20], ["It leads here too", 39.5, 40]);
    revise(rowOf("It leads here too"), steps([41, 44]), 41);
    expect(plays(reject(41))).toEqual(plays(applyOps(first, led({ at: 20, shift: -0.5 }))));
  });
  it("leaves a to-do in that was saved with the B-roll its edit was before", () => {
    const first = start(video([[0, 60]])), todo = { op: "addMarker", marker: { id: "todo", time: 40, text: "Is this right?", kind: "todo", author: "agent" } } as TimelineOp;
    next("Show the street", [street(20, 5), todo], "a", { start: 20, end: 25 });
    revise(rowOf("Show the street"), steps([20, 25]), 20);
    const back = reject(20);
    expect(plays(back)).toEqual(plays(first));
    expect(back.markers.map(({ id, time }) => [id, time])).toEqual([["todo", 40]]);
  });
  it("asks Scarlet where its edit was a part of the first cut before, which has no steps to tell it by", async () => {
    const { proposeChange } = await import("./changes/propose.js");
    const { ctx } = app, empty = start(emptyTimeline(project.id)), kept = video([[0, 20], [24, 60]]), made = applyOps(kept, [street(10, 5)]);
    const { change } = proposeChange(ctx, localUser(ctx), project.id, { fromVersion: empty.version, description: "First cut", firstCut: true, autoApprove: true, timeline: made, timelineEdits: [{ label: "Show the street", range: { start: 10, end: 15 } }] });
    expect(change.leftOut?.joins).not.toHaveLength(0);
    revise({ row: { changeId: change.id, spot: 0 } } as Pick<ReturnType<typeof rowAt>, "row">, steps([10, 15]), 10, change.threadId!);
    expect(() => reject(10)).toThrow("This edit can’t be put back as it was.");
  });
  it("gets its footage back plain where the zoom it was before was saved whole, without its steps", () => {
    const first = start(video([[0, 60]]));
    next("Zoom", over(20, 25, zoom(1.3)), "a", { start: 20, end: 25 });
    const { changes } = app.ctx.repos, { ops: _steps, ...whole } = changes.get(`chg_${saves}`)!;
    changes.put(whole as Change);
    revise(rowOf("Zoom"), steps([20, 25]), 20);
    expect(plays(reject(20))).toEqual(plays(first));
  });
  it.each<[string, number, number, TimelineOp[]]>([
    ["elsewhere, in step with it", 40, 50, []],
    ["in its place, from later in the recording", 20, 60, [{ op: "removeClip", clipId: "street" }]],
  ])("leaves the B-roll on that another request laid %s, where its edit was some of the same recording before", (_, at, from, off) => {
    const first = start(video([[0, 60]])), other = laid("other", at, 5, { sourceIn: from, sourceOut: from + 5 });
    next("Show the street", [street(20, 5)], "a", { start: 20, end: 25 });
    next("Show it again", [...off, other], "b", { start: at, end: at + 5 });
    // The list has it no more where another took its place, and it can still be named.
    revise({ row: { changeId: `chg_${saves - 1}`, spot: 0 } } as Pick<ReturnType<typeof rowAt>, "row">, steps([21, 23]), 21);
    expect(plays(reject(21))).toEqual(plays(applyOps(first, [other])));
  });
  /** A caption with its words, evenly over it. */
  const line = (id: string, from: number, to: number, text: string) => ({ id, kind: "caption", timelineIn: from, timelineOut: to, text, enabled: true,
    words: text.split(" ").map((word, i, { length }) => ({ text: word, start: from + (to - from) * i / length, end: from + (to - from) * (i + 1) / length })) }) as unknown as Clip;
  it.each<[string, () => TimelineOp[], TimelineOp[]]>([
    ["a caption", () => [{ op: "addClip", trackId: "words", clip: line("said", 20, 25, "and so we went home") }], [{ op: "addClip", trackId: "words", clip: line("other", 20, 25, "Oslo, 2019") }]],
    ["a colour in place of B-roll", () => [street(20, 5)], [{ op: "addClip", trackId: "v2", clip: { id: "other", kind: "color", color: "#000000", timelineIn: 20, timelineOut: 25, enabled: true, opacity: 1 } as Clip }]],
  ])("leaves %s that another request put there in its place", (_, show, others) => {
    const own = show();
    const first = start({ ...video([[0, 60]]), tracks: [...video([[0, 60]]).tracks, { ...makeTrack("caption", "Words", "words"), clips: [] }] });
    next("Show it", own, "a", { start: 20, end: 25 });
    next("Another there", [{ op: "removeClip", clipId: (own[0] as { clip: Clip }).clip.id }, ...others], "b", { start: 20, end: 25 });
    revise({ row: { changeId: `chg_${saves - 1}`, spot: 0 } } as Pick<ReturnType<typeof rowAt>, "row">, steps([21, 23]), 21);
    expect(plays(reject(21))).toEqual(plays(applyOps(first, others)));
  });
  it.each<[string, TimelineOp[]]>([["", []], [" and half of it was taken off with the cut", [{ op: "removeClip", clipId: "street" }]]])("goes with all that is left of a caption and of B-roll its edit had laid on a track of its own, with a zoom under it, where another request has cut through them since%s", (_, off) => {
    const first = start({ ...video([[0, 60]]), tracks: [...video([[0, 60]]).tracks, { ...makeTrack("caption", "Words", "words"), clips: [] }] });
    next("Show the street", [{ op: "addTrack", track: { ...makeTrack("video", "More", "v9"), clips: [] } }, laid("street", 20, 5, {}, "v9"), { op: "addClip", trackId: "words", clip: line("said", 20, 25, "and so we went home") },
      ...over(20, 25, zoom(1.3))] as TimelineOp[], "a", { start: 20, end: 25 });
    cut(22, 23, "b");
    revise(rowOf("Show the street"), [...off, ...steps([20.5, 21.5])], 20.5);
    const back = reject(20.5);
    expect(plays(back)).toEqual(plays(applyOps(first, [{ op: "rippleDelete", start: 22, end: 23 }])));
    expect(back.tracks.map(t => t.id)).toEqual(first.tracks.map(t => t.id));
  });
  it.each([["before", false, []], ["after", true, []], ["before", false, [[50, 3]]], ["after", true, [[50, 3]]]] as [string, boolean, [number, number][]][])(
    "leaves out what its edit had laid before it was a cut that another request's cut took whole, where that is rejected %s it (last: %s, other B-roll at %j)", (_, last, others) => {
    const first = start(applyOps(video([[0, 60]]), others.map(([at, length]) => laid("other", at, length, { sourceIn: 70, sourceOut: 70 + length }))));
    next("Show the street", [laid("one", 20, 3), laid("two", 28, 2, { sourceIn: 40, sourceOut: 42 }), laid("three", 34, 2, { sourceIn: 50, sourceOut: 52 })], "a", { start: 20, end: 36 });
    cut(27, 32, "b");
    revise(rowOf("Show the street"), steps([20, 23]), 20);
    if (last) reject(20), reject(27);
    else reject(24), reject(20);
    expect(plays(now())).toEqual(plays(first));
  });
  it("leaves a track in that another request has added since, with nothing on it", () => {
    const first = start(video([[0, 60]])), track = [{ op: "addTrack", track: { ...makeTrack("video", "Titles", "v8"), clips: [] } }] as TimelineOp[];
    next("Show the street", [street(20, 5)], "a", { start: 20, end: 25 });
    next("A place for titles", track, "b");
    revise(rowOf("Show the street"), steps([20, 25]), 20);
    expect(reject(20).tracks.map(t => t.id)).toEqual([...first.tracks.map(t => t.id), "v8"]);
  });
  it.each(["graphic", "video"] as const)("leaves the other %s of a save on, with its framing, where one and its own was sent back to be cut", async kind => {
    const { proposeChange } = await import("./changes/propose.js"), { ctx, user, first, place, shift } = pairedEdits(kind);
    const { change } = proposeChange(ctx, user, project.id, { fromVersion: first.version, description: "Show two cards", autoApprove: true,
      ops: [place("left", 1), place("right", 21), shift("a"), shift("c")], timelineEdits: [{ label: "First", range: { start: 1, end: 9 } }, { label: "Second", range: { start: 21, end: 29 } }] });
    revise(rowOf("First"), steps([3, 5]), 3, change.threadId!);
    expect(plays(reject(3))).toEqual(plays(applyOps(first, [place("right", 21), shift("c")])));
  });
  it.each<[string, string, Partial<MediaClip>]>([["laid over it, as an inset", "v2", { transform: { ...punch, scale: 0.4 } }], ["doubled the sound of", "m1", { volume: 1 }]])(
    "keeps a piece of the shot whose own recording its edit had %s, where another request has cut on both sides of it since", (_, on, look) => {
    const first = start({ ...video([[0, 60]]), tracks: [...video([[0, 60]]).tracks, { ...makeTrack("audio", "Voice", "m1"), clips: [] }] });
    next("Show the detail", [laid("inset", 20, 8, { mediaId: "camera", sourceIn: 20, sourceOut: 28, ...look }, on)], "a", { start: 20, end: 28 });
    cut(26, 27, "b");
    cut(21, 22, "b");
    revise(rowOf("Show the detail"), steps([23, 24]), 23);
    expect(plays(reject(23))).toEqual(plays(applyOps(first, steps([26, 27], [21, 22]))));
  });
  it("keeps the shot whose own recording its edit had laid over it, as an inset, before it was a cut", () => {
    const first = start(video([[0, 20], [20, 28], [30, 60]])), shot = first.tracks[0]!.clips[1] as MediaClip;
    next("Show the detail", [laid("inset", 20, 8, { mediaId: shot.mediaId, sourceIn: shot.sourceIn, sourceOut: shot.sourceIn + 8, transform: { ...punch, scale: 0.4 } })], "a", { start: 20, end: 28 });
    revise(rowOf("Show the detail"), steps([21, 24]), 21);
    expect(plays(reject(21))).toEqual(plays(first));
  });
  it.each<[string, TimelineOp, number]>([
    ["given the B-roll its edit was before another look", { op: "updateClip", clipId: "street", patch: { opacity: 0.5 } }, 20],
    ["moved the B-roll its edit was before", { op: "moveClip", clipId: "street", timelineIn: 40 }, 40],
    ["given the caption its edit was before other words", { op: "updateClip", clipId: "said", patch: { text: "Oslo, 2019", words: undefined } }, 20],
  ])("asks Scarlet where another request has %s since", (_, change, at) => {
    start({ ...video([[0, 60]]), tracks: [...video([[0, 60]]).tracks, { ...makeTrack("caption", "Words", "words"), clips: [] }] });
    next("Show it", [street(20, 5), { op: "addClip", trackId: "words", clip: line("said", 20, 25, "and so we went home") }], "a", { start: 20, end: 25 });
    next("Another way", [change], "b", { start: at, end: at + 5 });
    revise(rowOf("Show it"), steps([20, 23]), 20);
    expect(() => reject(20)).toThrow("This edit can’t be put back as it was.");
  });
  it("gets the B-roll back that its edit had taken off before it was a cut", () => {
    const first = start(applyOps(video([[0, 60]]), [street(20, 5)]));
    next("Stay on the speaker", [{ op: "removeClip", clipId: "street" }], "a", { start: 20, end: 25 });
    revise(rowOf("Stay on the speaker"), steps([20, 25]), 20);
    expect(plays(reject(20))).toEqual(plays(first));
  });
  it.each([["whole", [20, 25]], ["but for its ends", [21, 24]]] as [string, [number, number]][])("goes with the track its edit had laid B-roll on before it was a cut, which took it %s", (_, taken) => {
    const first = start(video([[0, 60]]));
    next("Show the street", [{ op: "addTrack", track: { ...makeTrack("video", "More", "v9"), clips: [] } }, laid("street", 20, 5, {}, "v9")] as TimelineOp[], "a", { start: 20, end: 25 });
    revise(rowOf("Show the street"), steps(taken), taken[0]);
    const back = reject(taken[0]);
    expect(plays(back)).toEqual(plays(first));
    expect(back.tracks.map(t => t.id)).toEqual(first.tracks.map(t => t.id));
  });
  it.each<[string, TimelineOp[]]>([["", []], [", and that was taken off with the cut", [{ op: "removeClip", clipId: "street" }]]])("goes with B-roll its edit had laid and dimmed in one save before it was a cut%s", (_, off) => {
    const first = start(video([[0, 60]]));
    next("Show the street", [street(20, 5), { op: "updateClip", clipId: "street", patch: { opacity: 0.5 } }], "a", { start: 20, end: 25 });
    revise(rowOf("Show the street"), [...off, ...steps([21, 24])], 21);
    expect(plays(reject(21))).toEqual(plays(first));
  });
  it("goes with B-roll its edit had put in place of another, which is back, before it was a cut", () => {
    const first = start(applyOps(video([[0, 60]]), [laid("bridge", 20, 5, { sourceIn: 90, sourceOut: 95 })]));
    next("Show the street", [{ op: "removeClip", clipId: "bridge" }, street(20, 5)], "a", { start: 20, end: 25 });
    revise(rowOf("Show the street"), steps([20, 25]), 20);
    expect(plays(reject(20))).toEqual(plays(first));
  });

  /** Scarlet keeps four pieces of the recording, and a passage that takes the third of them whole goes next. */
  const tookPiece = async (outro = true) => {
    const { proposeChange } = await import("./changes/propose.js");
    const { ctx } = app, kept = video([[0, 20], [21, 24], [26, 30], [33, 60]], outro), empty = start(emptyTimeline(project.id));
    const { change } = proposeChange(ctx, localUser(ctx), project.id, { fromVersion: empty.version, description: "First cut", firstCut: true, autoApprove: true, timeline: kept });
    cut(22, 28, change.threadId!);
  };
  it.each<[string, string, Partial<MediaClip>, Which, boolean]>([
    ["look", "the recording but not the outro", { opacity: 0.5 }, recording, true],
    ["level", "the recording but not the outro", { volume: 0.5 }, recording, true],
    ["look", "every piece but the first", { opacity: 0.5 }, c => c.timelineIn > 1, false],
  ])("gets a piece back that it took whole with the %s it would have now, set since on %s", async (_what, _where, patch, which, outro) => {
    await tookPiece(outro);
    give(patch, which);
    expect(plays(reject(22))).toEqual(plays(looking(video([[0, 20], [21, 60]], outro), patch, which)));
  });

  it.each([["on an empty video", false], ["in place of the recording", true]])(
    "gets a passage back that ran across a join of the first cut, made %s, with the look set since on the shot after it on just what that one played", async (_, inPlace) => {
      const { proposeChange } = await import("./changes/propose.js");
      const { ctx } = app, first = start(inPlace ? video([[0, 60]]) : emptyTimeline(project.id)), after: Which = c => c.sourceIn >= 21;
      const { change } = proposeChange(ctx, localUser(ctx), project.id, { fromVersion: first.version, description: "First cut", firstCut: !inPlace, autoApprove: true, timeline: video([[0, 20], [21, 60]]) });
      cut(19, 22, change.threadId!);
      give({ opacity: 0.5 }, c => recording(c) && after(c));
      expect(plays(reject(19))).toEqual(plays(looking(video([[0, 21], [21, 60]]), { opacity: 0.5 }, c => recording(c) && after(c))));
    });

  /** The camera, six seconds of the street at 20 s, and the camera again from a moment of its recording. */
  const cutaway = (goesOnAt: number) => {
    const tl = video([[0, 20], [goesOnAt, 60]]), [main] = tl.tracks, street = makeMediaClip("street", 5, 11, 20, { id: "street" });
    main!.clips = [main!.clips[0]!, street, ...main!.clips.slice(1).map(c => ({ ...c, timelineIn: c.timelineIn + 6 }))];
    return tl;
  };
  it.each([[18, 26], [20, 28], [18, 28]])("puts back all that a cut from %i to %i s took, with the shot of another recording it took whole", (from, to) => {
    start(cutaway(26));
    const before = plays(now());
    cut(from, to);
    expect(plays(reject(from))).toEqual(before);
  });
  it.each([[18, 26], [20, 28], [18, 28]])("puts back all that a cut from %i to %i s took, with the shot of another recording it took whole, where the first one goes straight on after it", (from, to) => {
    start(cutaway(20));
    const before = plays(now());
    cut(from, to);
    expect(plays(reject(from))).toEqual(before);
  });
  it.each([[18, 22], [17, 20], [20, 23], [24, 29], [23, 26], [26, 30]])("puts back what a cut from %i to %i s took, where it starts in a shot of one recording and ends in one of another", (from, to) => {
    const first = start(cutaway(26));
    cut(from, to);
    // Everything looks another way since.
    give({ opacity: 0.5 }, all);
    expect(plays(reject(from))).toEqual(plays(looking(first, { opacity: 0.5 }, all)));
  });

  /** Three shots, the middle one of them from earlier in the recording than the first, or backwards. */
  const outOfOrder = { "from earlier in the recording": { sourceIn: 5, sourceOut: 15 }, "that plays backwards": { sourceIn: 50, sourceOut: 60, reverse: true } };
  it.each(Object.entries(outOfOrder).flatMap(([what, middle]) => [[17, 23], [20, 24], [22, 26], [26, 30], [27, 33], [17, 33]].map(([from, to]) => [from!, to!, what, middle] as const)))(
    "puts back what a cut from %i to %i s took around or inside a shot %s", (from, to, _, middle) => {
      const first = video([[0, 20], [20, 50]]), [main] = first.tracks;
      main!.clips = [main!.clips[0]!, makeMediaClip("camera", 70, 80, 20, { id: "middle", ...middle }), ...main!.clips.slice(1).map(c => ({ ...c, timelineIn: c.timelineIn + 10 }))];
      start(first);
      cut(from, to);
      give({ opacity: 0.5 }, all);
      expect(comesAcross(reject(from))).toEqual(comesAcross(looking(first, { opacity: 0.5 }, all)));
    });

  /** Four shots, B-roll and captions over where the video starts and ends, and a cut there: into the first or the last of them, or past it. */
  const edges = [["start", 0, 4], ["start", 0, 10], ["start", 0, 13], ["end", 36, 40], ["end", 30, 40], ["end", 27, 40]] as const;
  const wholeVideo = (sound?: "on a track of its own") => {
    const first = shots({}, {}, {}, {}), roll = (id: string, from: number) => ({ op: "addClip", trackId: "v2", clip: makeMediaClip("street", 40 + from, 44 + from, from, { id, volume: 0 }) }) as const;
    const tl = applyOps({ ...first, tracks: [...first.tracks, lines([1, 2.5], [3, 5], [35, 37], [38, 39])] }, [roll("early", 2), roll("late", 34)]);
    if (!sound) return tl;
    tl.tracks[1]!.clips = tl.tracks[0]!.clips.map(c => ({ ...structuredClone(c), id: `${c.id} sound` }));
    tl.tracks[0]!.clips = tl.tracks[0]!.clips.map(c => ({ ...c, volume: 0 }) as MediaClip);
    return tl;
  };
  it.each(edges.flatMap(([edge, from, to]) => ["", "graded", "quieter", "punched in"].flatMap(look => [undefined, "on a track of its own" as const].map(sound => [edge, from, to, look, sound] as const))))(
    "puts back by itself what a cut at the very %s of the video took, %i–%i s, with what lay over it (since: %s; its sound: %s)", (_, from, to, look, sound) => {
      const first = start(wholeVideo(sound));
      cut(from, to);
      if (look) dress(looks[look]!, "one row", c => recording(c));
      const heard = "volume" in (looks[look] ?? {}), meant = { ...first, tracks: first.tracks.map(t => ({ ...t, clips: t.clips.map(c =>
        look && c.kind === "media" && recording(c) && (heard ? c.volume : t.kind === "video") ? { ...c, ...looks[look] } as MediaClip : c) })) };
      const back = reject(from), words = (tl: Timeline) => JSON.parse(JSON.stringify(tl.tracks.find(t => t.id === "c1")!.clips));
      expect(comesAcross(back)).toEqual(comesAcross(meant));
      expect(words(back)).toEqual(words(meant));
    });
  it.each([["at the start", 0, 4], ["at the end", 26, 34]] as const)("keeps the fades the video has got since when what a cut took %s comes back, and brings back the ones it left out", (_, from, to) => {
    const at = from ? "end" : "start", ends = from ? { audioFadeOut: 0.5, videoFadeOut: 1 } : { audioFadeIn: 0.5, videoFadeIn: 1 }, others = from ? { audioFadeOut: 0.2, videoFadeOut: 0.4 } : { audioFadeIn: 0.2, videoFadeIn: 0.4 };
    const shot = () => (from ? now().tracks[0]!.clips.at(-1)! : now().tracks[0]!.clips[0]!) as MediaClip, fades = () => ({ ...ends, ...Object.fromEntries(Object.keys(ends).map(k => [k, shot()[k as "audioFadeIn"]])) });
    const first = video([[0, 10], [12, 36]], false);
    // Given since the cut, to a video that had none or others.
    for (const had of [{}, others]) {
      start({ ...first, tracks: first.tracks.map((t, i) => i ? t : { ...t, clips: t.clips.map((c, n) => n === (from ? 1 : 0) ? { ...c, ...had } as MediaClip : c) }) });
      cut(from, to);
      next("Fade", [{ op: "updateClip", clipId: shot().id, patch: ends }], "b");
      expect([comesAcross(reject(from)), fades()], at).toEqual([comesAcross(first), ends]);
    }
    // A cut saved as a whole video can have left them out.
    const whole = structuredClone(first);
    Object.assign(whole.tracks[0]!.clips[from ? 1 : 0]!, ends);
    start(whole);
    const ops: TimelineOp[] = [{ op: "rippleDelete", start: from, end: to }], without = applyOps(now(), ops);
    for (const c of without.tracks[0]!.clips) for (const fade of Object.keys(ends)) delete (c as unknown as Record<string, unknown>)[fade];
    save(`chg_${++saves}`, now(), ops, "Cut", { start: from, end: from }, "a", without);
    reject(from);
    expect(fades(), at).toEqual(ends);
  });

  it.each([["start", 0, [0, 20]], ["end", 20, [20, 58]]] as const)("asks Scarlet for a cut from inside the video that is at its %s now, as another conversation has cut the rest there", (_, at, rest) => {
    start(video([[0, 60]], false));
    const { version } = now(), { version: made } = cut(20, 22);
    cut(...rest, "b");
    const { head, branch = "main" } = app.ctx.repos.projects.get(project.id)!, edit = { changeId: "chg_1", spot: 0, label: "Cut", range: { start: 20, end: 20 }, at, before: { version: version!, removed: { start: 20, end: 22 } } };
    expect(made).toBeDefined();
    expect(() => rejectEdits(app.ctx, localUser(app.ctx), project.id, "a", [edit], head!, branch)).toThrow("This edit can’t be put back as it was.");
  });
  it.each([["fades in", 0, 4, "audioFadeIn"], ["fades out", 36, 40, "audioFadeOut"]] as const)("keeps it so that the sound of the video %s since, on a track of its own, when what a cut took there comes back", (_, from, to, fade) => {
    start(wholeVideo("on a track of its own"));
    cut(from, to);
    const sound = () => now().tracks[1]!.clips.at(from ? -1 : 0) as MediaClip;
    next("Fade", [{ op: "updateClip", clipId: sound().id, patch: { [fade]: 0.5 } }], "b");
    reject(from);
    expect([sound().timelineIn, clipEnd(sound()), sound()[fade]]).toEqual([from ? 30 : 0, from ? 40 : 10, 0.5]);
  });

  it("puts back by itself what a cut took off the start of the video where a crossfade since has put the first shot's sound on a track for it", () => {
    const pieces = video([[2, 10], [14, 22], [26, 34]], false), faded = (tl: Timeline) => crossfadeJoins(tl, undefined, [clipEnd(tl.tracks[0]!.clips[0]!)], 0.1).timeline;
    start(pieces);
    cut(0, 3);
    save(`chg_${++saves}`, now(), [], "Crossfade", { start: 5, end: 5 }, "b", faded(now()));
    expect(now().tracks.map(t => t.id)).toContain("v1_dialogue");
    const back = reject(0);
    expect(comesAcross(back)).toEqual(comesAcross(faded(pieces)));
    expect(back.tracks.find(t => t.id === "v1_dialogue")!.clips[0]).toMatchObject({ timelineIn: 0, sourceIn: 2 });
  });

  it.each([[18, 20], [18, 22], [20, 22], [18, 33]])("puts back what a cut from %i to %i s took, beside a shot that comes in with a transition, with that as it was", (from, to) => {
    const first = shots({}, {}, {}, {});
    for (const clip of first.tracks[0]!.clips.slice(1)) (clip as MediaClip).transitionIn = { type: "dissolve", duration: 1, direction: "left" };
    start(first);
    cut(from, to);
    const back = reject(from);
    expect(comesAcross(back)).toEqual(comesAcross(first));
    expect(back.tracks[0]!.clips.map(c => [c.timelineIn, (c as MediaClip).transitionIn])).toEqual(first.tracks[0]!.clips.map(c => [c.timelineIn, (c as MediaClip).transitionIn]));
  });
  it.each([["put", undefined, 1], ["changed", 1, 2]])("asks Scarlet where a transition has been %s on the cut since", (_, had, duration) => {
    const first = shots({}, {}, {});
    if (had) (first.tracks[0]!.clips[1] as MediaClip).transitionIn = { type: "dissolve", duration: had, direction: "left" };
    start(first);
    cut(8, 12);
    next("Dissolve", [{ op: "updateClip", clipId: now().tracks[0]!.clips[1]!.id, patch: { transitionIn: { type: "dissolve", duration, direction: "left" } } }], "b");
    expect(() => reject(8)).toThrow("This edit can’t be put back as it was.");
  });

  it.each<[string, number, number, () => void]>([
    ["slower since", 0, 4, () => next("Slower", [{ op: "updateClip", clipId: now().tracks[0]!.clips[0]!.id, patch: { speed: 0.5 } }], "b")],
    ["held since", 0, 4, () => next("Held", [{ op: "updateClip", clipId: now().tracks[0]!.clips[0]!.id, patch: { freezeFrame: true } }], "b")],
    ["backwards since", 36, 40, () => next("Backwards", [{ op: "updateClip", clipId: now().tracks[0]!.clips.at(-1)!.id, patch: { reverse: true } }], "b")],
    ["faded in since, and starts after others it took", 0, 13, () => next("Fade", [{ op: "updateClip", clipId: now().tracks[0]!.clips[0]!.id, patch: { videoFadeIn: 1 } }], "b")],
    ["faded out since, and ends before others it took", 27, 40, () => next("Fade", [{ op: "updateClip", clipId: now().tracks[0]!.clips.at(-1)!.id, patch: { videoFadeOut: 1 } }], "b")],
    ["moved since to sit with its sound", 0, 4, () => next("Moved", [{ op: "updateClip", clipId: now().tracks[0]!.clips[0]!.id, patch: { sourceIn: 4.2 } }], "b")],
    ["cut again there by another conversation", 0, 4, () => cut(0, 2, "b")],
    ["cut again at its end by another conversation", 36, 40, () => cut(34, 36, "b")],
  ])("asks Scarlet for what a cut took at the start or end of the video where that shot is %s", (_, from, to, then) => {
    start(shots({}, {}, {}, {}));
    cut(from, to);
    const row = rowAt(from);
    then();
    const { head, branch = "main" } = app.ctx.repos.projects.get(project.id)!;
    expect(() => rejectEdits(app.ctx, localUser(app.ctx), project.id, row.thread, [{ ...asked(row), at: Math.min(from, timelineDuration(now())) }], head!, branch)).toThrow("This edit can’t be put back as it was.");
  });

  it.each([["start", [0, 4], [0, 1], [4.5, 60]], ["end", [56, 60], [55, 56], [0, 55.5]]] as const)(
    "doesn't give back what another conversation's cut took at the %s of the video when a cut there is dragged", (edge, own, others, after) => {
      start(video([[0, 60]], false));
      cut(...own);
      const first = rowAt(own[0]);
      cut(...others, "b");
      const left = plays(now()), back = (by: number, { row, ...listed }: typeof first) =>
        drag(0, edge === "start" ? { end: -by } : { start: by }, { ...listed, head: now().version!, row: { ...row, at: Math.min(row.at!, timelineDuration(now())) } });
      // At the end it is on the list no more, though a window that hasn't read that again still shows it.
      for (const by of [4, 1]) expect(() => back(by, first), `${by} s`).toThrow("This cut can’t be adjusted directly. Use Revise instead.");
      expect(plays(now())).toEqual(left);
      // The later one's edge still goes: nothing else has been cut there since.
      back(0.5, listed().find(({ row }) => row.changeId === "chg_2")!);
      expect(plays(now())).toEqual(plays(video([[...after]], false)));
    });

  const punchIn = () => {
    const first = start(video([[0, 60]]));
    return next("Punch in", [{ op: "splitClip", clipId: first.tracks[0]!.clips[0]!.id, at: 20, newClipId: "in" }, { op: "splitClip", clipId: "in", at: 25, newClipId: "after" }, { op: "updateClip", clipId: "in", patch: { transform: punch } }], "b");
  };
  const shotTaken = {
    "a piece": { take: tookPiece, at: 22, before: () => video([[0, 20], [21, 60]]) },
    "a punch-in": { take: () => { punchIn(); cut(20, 25); }, at: 20, before: punchIn },
  };
  it.each([["a piece", "undone in History"], ["a piece", "rejected"], ["a punch-in", "undone in History"], ["a punch-in", "rejected"], ["a punch-in", "rejected, and not the other edit saved with it"]] as const)(
    "gets %s back that it took whole, and what was set on the whole recording in between comes off that too once it is %s", async (what, how) => {
      const { take, at, before } = shotTaken[what], both = how.endsWith("with it"), { changes } = app.ctx.repos;
      for (const patch of [{ opacity: 0.5 }, { volume: 0.5 }, { volume: 0 }]) {
        await take();
        const looked = give(patch, both ? all : recording), { timelineIn: end } = looked.tracks[0]!.clips.at(-1)!;
        if (both) changes.put({ ...changes.get(`chg_${saves}`)!, timelineEdits: [{ label: "Look", range: { start: 0, end } }, { label: "Outro", range: { start: end, end: end + 4 } }] });
        reject(at);
        if (how === "undone in History") undo(looked);
        else {
          const { row: { changeId, spot, label, range }, thread, head, branch } = listed().find(({ row }) => row.label === "Look" && row.changeId === `chg_${saves}`)!;
          rejectEdits(app.ctx, localUser(app.ctx), project.id, thread, [{ changeId, spot, label, range }], head, branch);
        }
        expect(plays(now()), JSON.stringify(patch)).toEqual(plays(looking(before(), patch, c => both && c.id === "outro")));
      }
    });
  /** What is seen and heard half-way through every second. */
  const comesAcross = (tl: Timeline) => Array.from({ length: Math.round(timelineDuration(tl)) }, (_, s) => tl.tracks.flatMap(track => track.clips.flatMap(c => {
    if (c.kind !== "media" || c.timelineIn > s + 0.5 || clipEnd(c) <= s + 0.5) return [];
    const { mediaId, opacity = 1, transform, volume, effects } = c, from = Math.round((c.sourceIn + s + 0.5 - c.timelineIn) * 1e3) / 1e3;
    return [...track.kind === "video" ? [["seen", mediaId, from, opacity, transform?.scale ?? 1, effects.filter(e => !SOUND_EFFECTS.has(e.type))]] : [],
      ...volume ? [["heard", mediaId, from, volume, effects.filter(e => SOUND_EFFECTS.has(e.type))]] : []].map(x => JSON.stringify(x));
  })).sort());
  /** Three shots of the recording or more, ten seconds each, that play on from one another, each with what it is given. */
  const shots = (...looks: Partial<MediaClip>[]) => {
    const tl = video([[0, 10]], false);
    tl.tracks[0]!.clips = Array.from({ length: Math.max(3, looks.length) }, (_, i) => makeMediaClip("camera", i * 10, i * 10 + 10, i * 10, { id: "abcde"[i]!, ...looks[i] }));
    return tl;
  };
  const looks: Record<string, Partial<MediaClip>> = { muted: { volume: 0 }, quieter: { volume: 0.5 }, "cleaned up": { effects: [{ type: "denoise", params: {}, enabled: true }] },
    "see-through": { opacity: 0.5 }, "punched in": { transform: punch }, graded: { effects: [{ type: "grade", params: { contrast: 1.2 }, enabled: true }] } };
  /** A look on the shots there, or some of them, with one row for all of them or a row for each: on the pictures, or on whatever plays the sound. */
  const dress = (patch: Partial<MediaClip>, rows: "one row" | "a row each" = "one row", which: Which = all) => {
    const sound = "volume" in patch || !!patch.effects?.some(e => SOUND_EFFECTS.has(e.type));
    const clips = now().tracks.flatMap(t => t.clips.filter(c => recording(c as MediaClip) && which(c as MediaClip) && (sound ? (c as MediaClip).volume : t.kind === "video")));
    const spans = clips.map(c => ({ start: c.timelineIn, end: clipEnd(c) }));
    const looked = next("Look", clips.map(c => ({ op: "updateClip", clipId: c.id, patch })), "b", { start: spans[0]!.start, end: spans.at(-1)!.end }), { changes } = app.ctx.repos;
    if (rows === "a row each") changes.put({ ...changes.get(`chg_${saves}`)!, timelineEdits: spans.map(range => ({ label: "Look", range })) });
    return looked;
  };
  const looksRows = () => listed().filter(({ row, thread }) => thread === "b" && row.label === "Look" && !row.rejected);
  /** Turn rows of the looks down, all at once or one after the other. */
  const turnDown = (which = looksRows()) => {
    const { thread, head, branch } = which[0]!;
    return rejectEdits(app.ctx, localUser(app.ctx), project.id, thread, which.map(({ row: { changeId, spot, label, range } }) => ({ changeId, spot, label, range })), head, branch);
  };

  it.each(Object.keys(looks))("gets a shot back that it took whole as it grew with a crossfade at its join, %s as all the others have been since", what => {
    // It grows into the shots beside that one, or to take exactly that one.
    for (const [from, to] of [[9, 18], [10, 17]] as const) {
      start(shots());
      cutFaded(12, 15);
      cutFaded(from, to);
      dress(looks[what]!);
      expect(comesAcross(reject(from)), `${from}-${to}`).toEqual(comesAcross(shots(looks[what]!, looks[what]!, looks[what]!)));
    }
  });

  it.each(Object.keys(looks))("gets a shot back that it took whole with its sound on a track of its own, %s as those beside it have been since, and as it was once that is taken off", what => {
    const look = looks[what]!, sound = "volume" in look || what === "cleaned up";
    for (const taken of ["undone", "turned down", "turned down shot by shot", "turned down on one of them"] as const) {
      // As a cut with a crossfade that is back since leaves it: only this shot's sound is on a track for it.
      const first = start(shots({}, { volume: 0 }));
      first.tracks.push({ ...makeTrack("audio", "Dialogue", "v1_dialogue"), clips: [makeMediaClip("camera", 10, 20, 10, { id: "b_audio" })] });
      start(first);
      // One row of a look can't come off a shot by itself once that plays more than it did then.
      const rows = taken.startsWith("turned down "), from = rows ? 10 : 8;
      cut(from, 30 - from);
      const looked = dress(look, rows ? "a row each" : "one row");
      reject(from);
      expect(comesAcross(now()), taken).toEqual(comesAcross(applyOps(first, ["a", sound ? "b_audio" : "b", "c"].map(clipId => ({ op: "updateClip", clipId, patch: look })))));
      if (taken === "undone") undo(looked);
      else if (taken === "turned down on one of them") turnDown(looksRows().slice(0, 1));
      else if (taken === "turned down") turnDown();
      else for (let rows; (rows = looksRows()).length;) turnDown(rows.slice(0, 1));
      const left = taken === "turned down on one of them" ? ["c"] : [];
      expect(comesAcross(now()), taken).toEqual(comesAcross(applyOps(first, left.map(clipId => ({ op: "updateClip", clipId, patch: look })))));
    }
  });

  it.each(Object.keys(looks))("gets a shot back that it took whole, %s as it was before all of them were, and it stays so once that is taken off the others", what => {
    const look = looks[what]!;
    for (const taken of ["undone", "turned down"] as const) for (const first of ["the cut", "the look"]) {
      start(shots({}, look));
      const looked = dress(look);
      cut(10, 20);
      for (const next of first === "the cut" ? ["cut", "look"] : ["look", "cut"]) {
        if (next === "cut") reject(10);
        else if (taken === "undone") undo(looked);
        else turnDown();
      }
      expect(comesAcross(now()), `${taken}, ${first} first`).toEqual(comesAcross(shots({}, look)));
    }
  });

  it.each(Object.keys(looks))("gets a shot back that it took whole as it was, where it had been %s like the one after it and that was undone before, and another look on them can still be undone after", what => {
    for (const order of [["one", "other", "cut"], ["other", "one", "cut"], ["one", "cut", "other"]]) {
      const first = start(shots({}, {}, looks[what]!)), saved: Record<string, Timeline> = {};
      for (const step of order) saved[step] = step === "cut" ? cut(8, 22) : dress(step === "one" ? looks[what]! : { videoFadeIn: 0.2 });
      undo(saved.one!);
      reject(8);
      undo(saved.other!);
      expect(plays(now()), order.join(", ")).toEqual(plays(first));
    }
  });
  it.each(Object.keys(looks))("gets a shot back that it took whole as it was, where those beside it had been %s and aren't any more", what => {
    const look = looks[what]!, bare: Partial<MediaClip> = { volume: 1, opacity: 1, transform: undefined, effects: [] };
    start(shots(look, {}, look));
    cut(8, 22);
    next("Look off", ["a", "c"].map(clipId => ({ op: "updateClip", clipId, patch: Object.fromEntries(Object.keys(look).map(key => [key, bare[key as keyof MediaClip]])) })), "b");
    expect(comesAcross(reject(8))).toEqual(comesAcross(shots()));
  });

  it.each(Object.keys(looks))("gets a shot back that it took whole, without having it %s where that was turned down since", what => {
    const look = looks[what]!, given: Which = c => c.id !== "c";
    for (const own of [{}, look]) {
      const first = start(shots({}, own, {}, {}));
      dress(look, "one row", given);
      cut(8, 22);
      turnDown();
      expect(comesAcross(reject(8)), Object.keys(own).length ? "with that look of its own" : "").toEqual(comesAcross(first));
    }
  });
  it("gets B-roll back that it took whole, without the blur that was turned down since", () => {
    const first = start(applyOps(video([[0, 60]]), [street(22, 3)])), at = broll(first);
    next("Look", [first.tracks[0]!.clips[0]!.id, "street"].map(clipId => ({ op: "updateClip", clipId, patch: { effects: [{ type: "blur", params: { radius: 3 }, enabled: true }] } })), "b", { start: 0, end: 60 });
    cut(20, 26);
    turnDown();
    expect(plays(reject(20))[at]).toEqual(plays(first)[at]);
  });
  it("gets a shot back that it took whole as it was before a look on the whole video saved with an edit for each shot, turned down since as the one row that is listed as", () => {
    const first = start(shots({}, looks.graded!, {}, {}, {}));
    dress(looks.graded!, "a row each");
    cut(8, 22);
    expect(looksRows().map(({ row }) => row.spot)).toEqual([0]);
    turnDown();
    expect(comesAcross(reject(8))).toEqual(comesAcross(first));
  });

  it("comes off with a look on the whole video saved with an edit for each shot, rejected at once as the one row that is listed as", () => {
    for (const first of ["the cut", "the look"]) {
      const before = start(shots({}, {}, {}, {}, {})), saved = [() => cut(8, 22), () => dress(looks.graded!, "a row each")];
      for (const save of first === "the cut" ? saved : saved.reverse()) save();
      const [look, ...more] = looksRows(), { thread, head, branch } = look!, { row: { changeId, spot, label, range } } = look!;
      expect(more).toEqual([]);
      rejectEdits(app.ctx, localUser(app.ctx), project.id, thread, [asked(rowAt(8)), { changeId, spot, label, range }], head, branch);
      expect(comesAcross(now()), `${first} first`).toEqual(comesAcross(before));
    }
  });
  it.each(Object.keys(looks).flatMap(what => [[what, "a cut", cut], [what, "a crossfaded cut", cutFaded]] as const))(
    "gets a shot back that it took whole, %s as those beside it have been since, and that comes off all that %s inside it has left since once it is turned down shot by shot", (what, _, more) => {
      const first = start(shots());
      cut(10, 20);
      dress(looks[what]!, "a row each");
      reject(10);
      more(14, 16);
      for (let rows; (rows = looksRows()).length;) turnDown(rows.slice(0, 1));
      expect(comesAcross(now())).toEqual(comesAcross(applyOps(first, [{ op: "rippleDelete", start: 14, end: 16 }])));
    });

  it.each([["start", { start: 4 }, 12], ["end", { end: -4 }, 8], ["start and its end", { start: 3, end: -3 }, 11]] as const)(
    "gets the rest of its footage back once its %s has been dragged in, to inside a shot it had taken whole", (_, by, at) => {
      const first = start(shots());
      cut(8, 22);
      drag(8, by);
      expect(comesAcross(reject(at))).toEqual(comesAcross(first));
    });

  const captionsAt = (...at: number[]) => ({ ...makeTrack("caption", "Captions", "c1"), clips: at.map((t, i) => ({ id: `line_${i}`, kind: "caption" as const, timelineIn: t, timelineOut: t + 2, text: `Line ${i}`, enabled: true })) });
  const without = (trackId: string) => next("Taken off", now().tracks.find(t => t.id === trackId)!.clips.map(({ id }) => ({ op: "removeClip", clipId: id })), "b");
  const trackOff = (trackId: string) => next("Taken off", [{ op: "removeTrack", trackId }], "b");
  it.each<[string, (tl: Timeline) => Timeline, () => void]>([
    ["the captions, with their track,", tl => ({ ...tl, tracks: [...tl.tracks, captionsAt(5, 21, 30)] }), () => trackOff("c1")],
    ["the captions, one by one,", tl => ({ ...tl, tracks: [...tl.tracks, captionsAt(5, 21, 30)] }), () => without("c1")],
    ["all B-roll, with its track,", tl => applyOps(tl, [street(22, 3), { op: "addClip", trackId: "v2", clip: makeMediaClip("street", 50, 53, 30, { id: "later", volume: 0 }) }]), () => trackOff("v2")],
  ])("gets its footage back where %s been taken off the video since, one of which it had taken whole", (_, laid, off) => {
    start(laid(video([[0, 60]])));
    cut(20, 26);
    off();
    const back = reject(20);
    expect(plays(back)[0]).toEqual(plays(video([[0, 60]]))[0]);
    expect(back.tracks.slice(1).flatMap(t => t.clips)).toEqual([]);
  });
  /** Captions up from one time to another, each with two words. */
  const lines = (...at: [from: number, to: number][]) => ({ ...makeTrack("caption", "Captions", "c1"), clips: at.map(([from, to], i) => {
    const middle = (from + to) / 2, words = [{ text: "Line", start: from, end: middle }, { text: `${i}`, start: middle, end: to }];
    return { id: `line_${i}`, kind: "caption" as const, timelineIn: from, timelineOut: to, text: `Line ${i}`, words, enabled: true };
  }) });
  const backdrop = { ...makeTrack("video", "Backdrop", "v0"), clips: [{ id: "backdrop", kind: "color" as const, timelineIn: 17, timelineOut: 30, color: "#112233", enabled: true }] };
  it.each<[string, Track]>([
    ["the caption it was in the middle of", lines([14, 17], [18, 24], [25, 27])],
    ["the caption it ran from and the one it ran into", lines([17, 21], [21, 25])],
    ["the captions on both sides of it, and the one between them", lines([18, 20.5], [20.5, 21.5], [21.5, 24])],
    ["the captions that ended and started where it did", lines([18, 20], [20, 22], [22, 24])],
    ["the captions that met once it was made", lines([18, 20], [22, 24])],
    ["the backdrop it was in the middle of", backdrop],
  ])("puts back %s as they were", (_, laid) => {
    const first = video([[0, 60]]), over = laid.kind === "caption" ? [...first.tracks, laid] : [laid, ...first.tracks];
    const { tracks } = start({ ...first, tracks: over });
    cut(20, 22);
    // Cuts since have moved them, and taken the far end of the first.
    cut(5, 8, "b");
    cut(13, 15.5, "b");
    reject(14.5);
    const meant = applyOps({ ...now(), tracks }, [{ op: "rippleDelete", start: 16, end: 18.5 }, { op: "rippleDelete", start: 5, end: 8 }]);
    const lying = (tl: Timeline) => JSON.parse(JSON.stringify(tl.tracks.find(t => t.id === laid.id)));
    expect(lying(now())).toEqual(lying(meant));
    expect(comesAcross(now())).toEqual(comesAcross(meant));
  });

  it("runs a backdrop on over the footage it puts back, where the cut's save had made it shorter instead of dividing it", () => {
    const first = video([[0, 60]]), { tracks } = start({ ...first, tracks: [backdrop, ...first.tracks] });
    next("Cut", [{ op: "rippleDelete", start: 20, end: 22, trackIds: tracks.slice(1).map(t => t.id) }, { op: "updateClip", clipId: "backdrop", patch: { timelineOut: 28 } }], "a", { start: 20, end: 20 });
    expect(plays(reject(20))).toEqual(plays({ ...first, tracks }));
  });
  it.each<[string, (halves: Clip[]) => TimelineOp]>([
    ["corrected", ([, half]) => ({ op: "updateClip", clipId: half!.id, patch: { text: "Said another way" } })],
    ["taken off", ([half]) => ({ op: "removeClip", clipId: half!.id })],
    ["moved", ([, half]) => ({ op: "moveClip", clipId: half!.id, timelineIn: 20.5 })],
  ])("asks Scarlet where one half of a caption it was in the middle of has been %s since", (_, change) => {
    const first = video([[0, 60]]);
    start({ ...first, tracks: [...first.tracks, lines([18, 24])] });
    cut(20, 22);
    next("Caption", [change(now().tracks.find(t => t.id === "c1")!.clips)], "b");
    expect(() => reject(20)).toThrow("This edit can’t be put back as it was.");
  });
  it.each<[string, (tl: Timeline) => Timeline, () => void]>([
    ["the captions made again since", tl => ({ ...tl, tracks: [...tl.tracks, captionsAt(5, 21, 30)] }), () => {
      without("c1");
      next("Captions", captionsAt(6, 28).clips.map(clip => ({ op: "addClip", trackId: "c1", clip: { ...clip, id: `${clip.id}_new` } })), "b");
    }],
    ["the only other B-roll taken off since, by itself", tl => applyOps(tl, [street(22, 3), { op: "addClip", trackId: "v2", clip: makeMediaClip("street", 50, 53, 30, { id: "later", volume: 0 }) }]), () => without("v2")],
    ["the B-roll moved to another track since", tl => applyOps(tl, [street(22, 3), { op: "addClip", trackId: "v2", clip: makeMediaClip("street", 50, 53, 30, { id: "later", volume: 0 }) }]), () => {
      next("Moved", [{ op: "addTrack", track: makeTrack("video", "Over", "v5") }, { op: "moveClip", clipId: "later", timelineIn: 24, trackId: "v5" }, { op: "removeTrack", trackId: "v2" }], "b");
    }],
  ])("asks Scarlet with %s, one of which it had taken whole", (_, laid, then) => {
    start(laid(video([[0, 60]])));
    cut(20, 26);
    then();
    expect(() => reject(20)).toThrow("This edit can’t be put back as it was.");
  });

  it("reads the history as often for a long run of edits saved together as for a short one", () => {
    const { changes, projects, versions } = app.ctx.repos, history = vi.spyOn(versions, "links");
    const reads = [2, 9].map(count => {
      start(video(Array.from({ length: count + 1 }, (_, i) => [i * 4, i * 4 + 3])));
      give({ opacity: 0.5 }, recording);
      const timelineEdits = now().tracks[0]!.clips.slice(0, -1).map(c => ({ label: "Look", range: { start: c.timelineIn, end: clipEnd(c) } }));
      changes.put({ ...changes.get(`chg_${saves}`)!, timelineEdits });
      const { head, branch = "main" } = projects.get(project.id)!;
      history.mockClear();
      rejectEdits(app.ctx, localUser(app.ctx), project.id, "b", timelineEdits.slice(1).map((edit, i) => ({ changeId: `chg_${saves}`, spot: i + 1, ...edit })), head!, branch);
      expect(now().tracks[0]!.clips.map(c => (c as MediaClip).opacity ?? 1)).toEqual([0.5, ...Array(count + 1).fill(1)]);
      return history.mock.calls.length;
    });
    expect(reads[1]).toBe(reads[0]);
  });
  it("reads each version of the history once, for the looks of several saves and several cuts rejected at once with others undone since", () => {
    const first = start(shots(...Array.from({ length: 5 }, () => ({})))), { versions } = app.ctx.repos, two: Which = c => "bd".includes(c.id);
    const undone = dress({ opacity: 0.9 }, "one row", c => c.id === "a");
    cut(32, 34);
    cut(12, 14);
    reject(12);
    const looks = [{ opacity: 0.5 }, { volume: 0.5 }, { videoFadeIn: 0.2 }].map(patch => {
      dress(patch, "a row each", two);
      return { changeId: `chg_${saves}`, spot: 1, ...app.ctx.repos.changes.get(`chg_${saves}`)!.timelineEdits![1]! };
    });
    cut(22, 24);
    undo(undone);
    const cuts = listed().filter(({ row }) => row.beforeCut && !row.rejected);
    const got = vi.spyOn(versions, "get"), { head, branch } = cuts[0]!;
    rejectEdits(app.ctx, localUser(app.ctx), project.id, "a", [...cuts.map(asked), ...looks], head, branch);
    const reads = got.mock.calls.map(([, version]) => version);
    got.mockRestore();
    expect(comesAcross(now())).toEqual(comesAcross(applyOps(first, [{ op: "updateClip", clipId: "b", patch: { opacity: 0.5, volume: 0.5, videoFadeIn: 0.2 } }])));
    // The video itself is read once more, for the copy that is changed.
    expect(reads.filter((version, i) => version !== head && reads.indexOf(version) !== i)).toEqual([]);
  });
  it.each<[string, string, Partial<MediaClip>, boolean, Partial<MediaClip>?]>([
    ["look", "after it", { opacity: 0.5 }, true], ["level", "after it", { volume: 0.5 }, true], ["look", "before it", { opacity: 0.5 }, false],
    ["level", "after it that had been muted", { volume: 0.5 }, true, { volume: 0 }],
  ])("gets a passage back that ran across two earlier cuts of its conversation, with a %s given to the whole video %s", (_what, _when, patch, after, then = {}) => {
    start(looking(video([[0, 60]]), then, all));
    cut(20, 21);
    cut(23, 24);
    if (!after) give(patch, all);
    cut(19, 25);
    if (after) give(patch, all);
    expect(plays(reject(19))).toEqual(plays(looking(video([[0, 60]]), patch, all)));
  });

  it.each<[string, Partial<MediaClip>]>([["look", { opacity: 0.5 }], ["level", { volume: 0.5 }]])(
    "gets a shot back that an earlier cut of its conversation had divided, with a %s given since to what is left of it but not to the shot after it", (_, patch) => {
      const first = start(video([[0, 40], [43, 60]])), shown: Which = c => recording(c) && c.sourceOut <= 40;
      cut(20, 21);
      cut(23, 24);
      cut(19, 25);
      give(patch, shown);
      expect(plays(reject(19))).toEqual(plays(looking(first, patch, shown)));
    });

  const moving = {
    "a punch-in": { transform: punch },
    "a zoom that moves": { keyframes: [{ time: 2, transform: { ...punch, scale: 1 } }, { time: 4, transform: punch }] },
    "a dip in its level": { volumeKeyframes: [{ time: 2, db: 0 }, { time: 3, db: -12 }, { time: 4, db: 0 }] },
  } satisfies Record<string, Partial<MediaClip>>;
  it.each(Object.keys(moving).flatMap(what => ([["took whole", 20, 23], ["took whole with some of the shots beside it", 19, 25]] as const).map(row => [what as keyof typeof moving, ...row] as const)))(
    "gets a piece between two earlier cuts back as it was, with %s given since to the shot before it: one that it %s", (what, _, from, to) => {
      const first = start(video([[0, 60]])), shot = first.tracks[0]!.clips[0]!.id, patch = moving[what];
      cut(20, 21);
      cut(23, 24);
      cut(from, to);
      next("Look", [{ op: "updateClip", clipId: shot, patch }], "b");
      expect(plays(reject(from))).toEqual(plays(applyOps(first, [{ op: "splitClip", clipId: shot, at: 21, newClipId: "rest" }, { op: "updateClip", clipId: shot, patch }])));
    });

  it.each<[string, Partial<MediaClip>[]]>([
    ["with a look the recording was given since", [{ opacity: 0.5 }]],
    ["only by Scarlet where the shots either side of it were each framed in their own way since", [{ transform: { ...punch, scale: 1.1 } }, { transform: { ...punch, scale: 1.2 } }]],
  ])("gets a punch-in back that it took whole %s", (_, [look, other]) => {
    const punched = punchIn(), before = punched.tracks[0]!.clips[0]!.id;
    cut(18, 27);
    give(look!, c => recording(c) && (!other || c.id === before));
    if (!other) return expect(plays(reject(18))).toEqual(plays(looking(punched, look!, recording)));
    give(other, c => recording(c) && c.id !== before);
    expect(() => reject(18)).toThrow("This edit can’t be put back as it was.");
  });

  it.each<[string, [number, number][], [number, { start?: number; end?: number }][], TimeRange]>([
    ["more after it", [[20, 22], [20, 21]], [[20, { start: -1 }]], { start: 19, end: 23 }],
    ["more before it", [[20, 22], [19, 20]], [[19, { end: 1 }]], { start: 19, end: 23 }],
    ["more on both sides of it", [[20, 22], [20, 21], [19, 20]], [[19, { start: -1, end: 1 }], [18, { start: 0.5 }]], { start: 18.5, end: 24 }],
    ["more after it, and past its first go,", [[20, 22], [20, 21]], [[20, { end: 1 }], [20, { start: 2.5 }]], { start: 22.5, end: 24 }],
    ["more before it, and past its first go,", [[20, 22], [19, 20]], [[19, { start: -1 }], [18, { end: -2.5 }]], { start: 18, end: 19.5 }],
    ["more after it, and past its second go,", [[20, 22], [20, 21]], [[20, { start: -1 }], [19, { end: -1.5 }]], { start: 19, end: 21.5 }],
    ["more before it, and past its second go,", [[20, 22], [19, 20]], [[19, { end: 1 }], [19, { start: 1.5 }]], { start: 20.5, end: 23 }],
  ])("that took %s in another go is one row with all of it once an edge has been dragged, and gets it all back", (_, cuts, drags, removed) => {
    const whole = start(video([[0, 60]]));
    for (const [from, to] of cuts) cut(from, to);
    for (const [at, by] of drags) drag(at, by);
    expect(listed().filter(({ row }) => row.beforeCut).map(({ row }) => row.beforeCut)).toEqual([{ version: whole.version, removed }]);
    expect(plays(reject(removed.start))).toEqual(plays(video([[0, 60]])));
  });

  it.each([["wider than it was", 19, 24], ["over part of it", 20.5, 22.5], ["over the end of it", 22, 26]])("that took more in another go and was rejected leaves nothing in the row of a cut made there since, %s, which gets all of its own back", (_, from, to) => {
    start(video([[0, 60]]));
    cut(20, 22);
    cut(20, 21);
    const whole = reject(20);
    cut(from, to);
    expect(listed().filter(({ row }) => row.beforeCut && !row.rejected).map(({ row }) => row.beforeCut)).toEqual([{ version: whole.version, removed: { start: from, end: to } }]);
    expect(plays(reject(from))).toEqual(plays(video([[0, 60]])));
  });

  it("that a first cut left out is one row with what was cut beside it once an edge has been dragged, and gets it all back", async () => {
    const { proposeChange } = await import("./changes/propose.js");
    const { ctx } = app, kept = video([[0, 20], [22, 60]]), empty = start(emptyTimeline(project.id));
    const { change } = proposeChange(ctx, localUser(ctx), project.id, { fromVersion: empty.version, description: "First cut", firstCut: true, autoApprove: true, timeline: kept });
    const { version } = rowAt(20).row.beforeCut!;
    cut(20, 21, change.threadId!);
    drag(20, { start: -1 });
    expect(rowAt(19).row.beforeCut).toEqual({ version, removed: { start: 19, end: 23 } });
    expect(plays(reject(19))).toEqual(plays(video([[0, 60]])));
  });

  const broll = (tl: Timeline) => tl.tracks.findIndex(t => t.id === "v2");
  const street = (at: number, length: number): TimelineOp => ({ op: "addClip", trackId: "v2", clip: makeMediaClip("street", 30, 30 + length, at, { id: "street", volume: 0 }) });
  /** A cut saved with something else, B-roll further on or a zoom, and the footage that left out noted as a real save notes it. */
  const cutWith = (label: string, start: number, end: number, more: () => TimelineOp[], other: [string, number, number]) => {
    next(label, [...steps([start, end]), ...more()], "a", { start, end: start });
    naming([label, start, start], other);
    const { changes, projects } = app.ctx.repos, change = changes.get(`chg_${saves}`)!;
    changes.put({ ...change, leftOut: leftOutOf(app.ctx, projects.get(project.id)!, change) });
  };
  const further = (): TimelineOp[] => [street(30, 3)], shot: [string, number, number] = ["The street", 30, 33];
  /** How much of the recording a video plays. */
  const played = (tl: Timeline) => tl.tracks[0]!.clips.reduce((sum, clip) => sum + (clip.kind === "media" && clip.mediaId === "camera" ? clip.sourceOut - clip.sourceIn : 0), 0);
  const out = ({ row }: ReturnType<typeof rowOf>) => row.beforeCut!.removed.end - row.beforeCut!.removed.start;
  it("says only what it took of a join where another request had already cut, when it was saved with B-roll", () => {
    start(video([[0, 60]]));
    cut(20, 24, "b");
    cutWith("Trimmed the breath", 19, 20, further, shot);
    const row = rowOf("Trimmed the breath");
    expect(out(row)).toBeCloseTo(1, 3);
    expect(played(reject(19, row))).toBeCloseTo(56, 3);
  });
  it("has a row for all of it where a cut made in two goes was rejected and is made again with B-roll", () => {
    start(video([[0, 60]]));
    cut(10, 12);
    cut(10, 11);
    reject(10);
    cutWith("Cut it again", 9, 14, further, shot);
    const again = listed().find(({ row }) => row.beforeCut && !row.rejected)!;
    expect(out(again)).toBeCloseTo(5, 3);
    expect(played(reject(9, again))).toBeCloseTo(60, 3);
  });
  it("is one row for all that went at a join where the second of three cuts came with B-roll and was then revised", () => {
    start(video([[0, 60]]));
    cut(20, 22);
    cutWith("Cut the aside", 18, 20, further, shot);
    revise(rowAt(18), steps([18, 19]), 18);
    cut(16, 18);
    expect(out(rowAt(16))).toBeCloseTo(7, 3);
    expect(played(reject(16))).toBeCloseTo(60, 3);
  });
  it("asks the new question of a revised cut under its own save, where the cut beside it had one that was kept", () => {
    start(video([[0, 60]]));
    cut(10, 12);
    cut(10, 11);
    const { changes } = app.ctx.repos, asks = (check: string) => { const change = changes.get(`chg_${saves}`)!; changes.put({ ...change, timelineEdits: change.timelineEdits!.map(edit => ({ ...edit, check })) }); };
    asks("Does it jump?");
    revise(rowAt(10), steps([10, 11]), 10);
    asks("Is the point still made?");
    const { row } = rowAt(10);
    expect(row.check).toContain("Is the point still made?");
    expect((row.reviewRef ?? row).changeId).toBe(`chg_${saves}`);
  });
  // B-roll over a cut holds its edges, and one that a dragged edge takes the start of is no row to reject any more.
  const grown = { "a cut": () => cut(20, 21), "a drag": () => drag(20, { end: 1 }) };
  it.each<[string, keyof typeof grown, number, (laid: Timeline) => void]>([
    ["undone in History", "a cut", 18, undo],
    ["undone in History", "a drag", 20.5, undo],
    ["rejected", "a cut", 18, () => {
      const { row: { changeId, spot, label, range }, thread, head, branch } = listed().find(({ row }) => row.label === "B-roll")!;
      rejectEdits(app.ctx, localUser(app.ctx), project.id, thread, [{ changeId, spot, label, range }], head, branch);
    }],
    ...(["a cut", "a drag"] as const).map((by): [string, keyof typeof grown, number, () => void] =>
      ["taken off by Scarlet", by, by === "a cut" ? 18 : 20.5, () => next("Without B-roll", now().tracks[broll(now())]!.clips.map(({ id }) => ({ op: "removeClip", clipId: id })), "b")]),
  ])("gets all its footage back where B-roll has been %s that %s had taken some of as it grew", (_, by, at, off) => {
    start(video([[0, 60]]));
    cut(20, 21);
    const laid = next("B-roll", [street(at, 5)], "b", { start: at, end: at + 5 });
    grown[by]();
    off(laid);
    expect(plays(reject(20))).toEqual(plays(video([[0, 60]])));
  });

  it.each(["a cut", "a drag"] as const)("gets all its footage back without the B-roll that %s took whole as it grew, undone since", by => {
    start(video([[0, 60]]));
    cut(20, 21);
    const laid = next("B-roll", [street(20.25, 0.5)], "b", { start: 20.25, end: 20.75 });
    grown[by]();
    expect(now().tracks[broll(laid)]!.clips).toEqual([]);
    undo(laid);
    expect(plays(reject(20))).toEqual(plays(video([[0, 60]])));
  });

  it.each(["a cut", "a drag"] as const)("gets all its footage back, and the B-roll that %s had taken the start of as it grew, undone since and brought back with an earlier version", by => {
    start(video([[0, 60]]));
    cut(20, 21);
    const laid = next("B-roll", [street(20.5, 5)], "b", { start: 20.5, end: 25.5 });
    grown[by]();
    const both = now();
    undo(laid);
    restore(both);
    const back = plays(reject(20)), [over] = plays(laid)[broll(laid)]!;
    expect(back[0]).toEqual(plays(video([[0, 60]]))[0]);
    expect(back[broll(laid)]).toEqual([{ ...over, at: 21.5, end: 26.5, from: 8.5 }]);
  });

  const other = (mediaId: string): TimelineOp => ({ op: "addClip", trackId: "v2", clip: makeMediaClip(mediaId, 50, 53, 20, { id: "other", volume: 0 }) });
  it.each([["other B-roll", "outro"], ["another part of the same recording", "street"]])("leaves out B-roll taken off since, where %s was laid in its place", (_, mediaId) => {
    start(video([[0, 60]]));
    cut(20, 21);
    const laid = next("B-roll", [street(18, 5)], "b", { start: 18, end: 23 });
    cut(20, 21);
    next("Other B-roll", [...now().tracks[broll(laid)]!.clips.map(({ id }): TimelineOp => ({ op: "removeClip", clipId: id })), other(mediaId)], "b", { start: 20, end: 23 });
    const back = plays(reject(20));
    expect(back[0]).toEqual(plays(video([[0, 60]]))[0]);
    expect(back[broll(laid)]).toEqual([{ at: 22, end: 25, from: 28, look: expect.objectContaining({ mediaId }) }]);
  });

  it("leaves out B-roll taken off since that it had taken the end of, with another part of the same recording right after it", () => {
    start(video([[0, 60]]));
    cut(20, 21);
    const laid = next("B-roll", [street(15, 4.5), other("street")], "b", { start: 15, end: 23 });
    cut(19, 20);
    next("B-roll off", [{ op: "removeClip", clipId: "street" }], "b", { start: 15, end: 19 });
    const back = plays(reject(19));
    expect(back[0]).toEqual(plays(video([[0, 60]]))[0]);
    expect(back[broll(laid)]).toEqual([{ at: 21, end: 24, from: 29, look: expect.objectContaining({ mediaId: "street" }) }]);
  });

  it("gets a passage back that ran across two earlier cuts of its conversation, each with a crossfade, at the level given to their sound since", () => {
    const first = start(video([[0, 60]])), dialogue = (tl: Timeline) => tl.tracks.findIndex(t => t.id === "v1_dialogue");
    cutFaded(20, 21);
    cutFaded(23, 24);
    cutFaded(19, 25);
    next("Level", now().tracks[dialogue(now())]!.clips.map(({ id }) => ({ op: "updateClip", clipId: id, patch: { volume: 0.5 } })), "b");
    const tl = reject(19), back = plays(tl);
    expect(back[0]).toEqual(plays(looking(first, { volume: 0 }, recording))[0]);
    expect(back[dialogue(tl)]).toEqual([{ at: 0, end: 60, from: 0, look: expect.objectContaining({ mediaId: "camera", volume: 0.5 }) }]);
  });
  it.each<[string, string, typeof cut, number, (divided: Timeline) => void]>([
    ["under all of it", "undone in History", cut, 45, undo], ["under all of it", "rejected", cut, 45, () => reject(14)],
    ["under all of it, with a crossfade at each cut,", "rejected", cutFaded, 45, () => reject(14)], ["whose end it took", "rejected", cut, 25, () => reject(14)],
  ])("gets its footage back with the music %s that an earlier cut had divided, %s since", (_where, _how, cut, length, back) => {
    const tl = looking(video([[0, 60]]), { volume: 0 }, all);
    tl.tracks[1]!.clips = [makeMediaClip("street", 0, length, 10, { id: "music", volume: 0.3 })];
    const first = start(tl);
    cut(36, 40);
    const divided = cut(14, 16);
    // 33–36 s of the recording, up to where it is out already.
    cut(31, 34);
    back(divided);
    expect(plays(reject(33))).toEqual(plays(first));
  });

  it.each<[string, TimelineOp[], TimelineOp[]]>([
    ["laid the only other B-roll", [], [{ op: "addClip", trackId: "v2", clip: makeMediaClip("street", 50, 52, 40, { id: "far", volume: 0 }) }]],
    ["gave the only other B-roll a look", [{ op: "addClip", trackId: "v2", clip: makeMediaClip("street", 50, 52, 40, { id: "far", volume: 0 }) }], [{ op: "updateClip", clipId: "far", patch: { opacity: 0.4 } }]],
  ])("gets B-roll back that it took whole where an edit undone since %s", (_, before, edit) => {
    const first = start(applyOps(video([[0, 60]]), [street(21, 2), ...before])), edited = next("B-roll", edit, "b", { start: 40, end: 42 });
    cut(20, 25);
    undo(edited);
    expect(plays(reject(20))).toEqual(plays(first));
  });

  it("gets the end of B-roll back whose start another cut has taken since", () => {
    start(video([[0, 60]]));
    cut(20, 21);
    const laid = next("B-roll", [street(15, 4.5)], "b", { start: 15, end: 19.5 });
    cut(19, 20);
    // Only a piece named anew is left of it: the first of these divides it, and the second takes out what kept its name.
    cut(17, 18, "b");
    cut(14, 17.5, "b");
    const back = plays(reject(14.5)), [over] = plays(laid)[broll(laid)]!;
    expect(back[0]).toEqual(plays(video([[0, 14], [18.5, 60]]))[0]);
    expect(back[broll(laid)]).toEqual([{ ...over, at: 14, end: 15, from: 33.5 - 14 }]);
  });

  it("gets the B-roll back that it took bit by bit as it grew", () => {
    start(video([[0, 60]]));
    cut(20, 21);
    const laid = next("B-roll", [street(20.5, 2.5)], "b", { start: 20.5, end: 23 });
    cut(20, 21.5);
    cut(20, 22);
    expect(now().tracks[broll(laid)]!.clips).toEqual([]);
    const back = plays(reject(20)), [over] = plays(laid)[broll(laid)]!;
    expect(back[0]).toEqual(plays(video([[0, 60]]))[0]);
    expect(back[broll(laid)]).toEqual([{ ...over, at: 21.5, end: 24, from: 8.5 }]);
  });

  it.each<[string, number, number, () => void]>([
    ["just after it", 20, 22, () => next("Put back", expandCutEdits(now(), app.ctx.repos.projects.listMedia(project.id), 30, [{ op: "adjustCut", at: 20, sourceOut: 21 }]).ops, "a", { start: 20, end: 21 })],
    ["just before it", 18, 20, () => next("Put back", expandCutEdits(now(), app.ctx.repos.projects.listMedia(project.id), 30, [{ op: "adjustCut", at: 18, sourceIn: 20 }]).ops, "a", { start: 18, end: 19 })],
  ])("gets its footage back where Scarlet has given back a cut since that met it from %s", (_, from, to, give) => {
    start(video([[0, 60]]));
    cut(20, 21);
    cut(from, to, "b");
    give();
    expect(plays(reject(from === 20 ? 21 : 18))).toEqual(plays(video([[0, 60]])));
  });

  it.each([["just after it", 20, 22], ["just before it", 18, 20]])("gets its footage back in a shot that plays backwards where Scarlet has given back a cut since that met it from %s", (_, from, to) => {
    const first = video([[0, 60]], false);
    first.tracks[0]!.clips = [makeMediaClip("camera", 0, 60, 0, { id: "shot", reverse: true })];
    start(first);
    cut(20, 21);
    cut(from, to, "b");
    // The second just after the first, or just before it, plays again: on the piece before the join, or on the one after it.
    const [left, right] = now().tracks[0]!.clips as MediaClip[], after = from === 20;
    next("Put back", [{ op: "rippleInsertGap", at: from, duration: 1 }, ...after ? [{ op: "updateClip", clipId: left!.id, patch: { sourceIn: left!.sourceIn - 1 } } as const]
      : [{ op: "updateClip", clipId: right!.id, patch: { sourceOut: right!.sourceOut + 1 } } as const, { op: "moveClip", clipId: right!.id, timelineIn: from } as const]], "a", { start: from, end: from + 1 });
    expect(comesAcross(reject(after ? 21 : 18))).toEqual(comesAcross(first));
  });

  it.each([["after", 20, 22, { start: 1 }, 21], ["before", 18, 20, { end: -1 }, 18]] as const)("gets its footage back where it grew by a cut just %s it and its other end was dragged back to there", (_, from, to, by, at) => {
    start(video([[0, 60]]));
    cut(20, 21);
    cut(from, to);
    drag(from, by);
    expect(plays(reject(at))).toEqual(plays(video([[0, 60]])));
  });

  it.each<[string, number, TimelineOp, boolean]>([
    ["the look B-roll was given before it was moved there", 40, { op: "updateClip", clipId: "street", patch: { opacity: 0.4 } }, true],
    ["the fade at the far end of B-roll that starts in it", 24, { op: "updateClip", clipId: "street", patch: { videoFadeOut: 0.5 } }, false],
    ["the shorter end of B-roll that starts in it", 24, { op: "updateClip", clipId: "street", patch: { sourceOut: 32.5 } }, false],
  ])("gets its footage back without %s, undone since", (_, at, edit, moves) => {
    const first = start(applyOps(video([[0, 60]]), [street(at, 3)])), move: TimelineOp = { op: "moveClip", clipId: "street", timelineIn: 22 };
    const edited = next("B-roll changed", [edit], "b", { start: at, end: at + 3 });
    if (moves) next("B-roll moved", [move], "b", { start: 22, end: 25 });
    cut(20, 26);
    undo(edited);
    expect(plays(reject(20))).toEqual(plays(moves ? applyOps(first, [move]) : first));
  });

  const todo = (time: number): TimelineOp => ({ op: "addMarker", marker: { id: "boats", time, kind: "todo", text: "Add B-roll of the boats" } });
  const moveTodo = (time: number) => next("Moved the to-do", [{ op: "updateMarker", markerId: "boats", patch: { time } }], "b", { start: time, end: time });
  it.each<[string, number, number, () => void]>([
    ["that has been moved to later in the video since", 22, 33, () => { cut(20, 21); cut(20, 22); moveTodo(30); }],
    ["that has been moved to before it since", 22, 10, () => { cut(20, 21); cut(20, 22); moveTodo(10); }],
    ["whose move to there has been undone since", 40, 40, () => { const moved = moveTodo(22); cut(20, 21); cut(20, 22); undo(moved); }],
    ["whose move away from there has been undone since", 22, 22, () => { const moved = moveTodo(40); cut(20, 21); cut(20, 22); undo(moved); }],
    ["laid there, moved away and back by an undo", 22, 22, () => { const moved = moveTodo(40); cut(20, 23); undo(moved); }],
  ])("gets all its footage back with a to-do %s", (_, time, back, then) => {
    start(applyOps(video([[0, 60]]), [todo(time)]));
    then();
    const { markers, ...tl } = reject(20);
    expect(plays({ ...tl, markers })).toEqual(plays(video([[0, 60]])));
    expect(markers.map(m => m.time)).toEqual([back]);
  });

  it.each([["start", { start: -1 }, { start: 1 }, 7], ["end", { end: 1 }, { end: -1 }, 8]] as const)(
    "gets its footage back with a to-do for a stretch that starts before it where it was, once its %s has been dragged out and in again", (_, out, back, at) => {
      const first = start(applyOps(shots(), [{ op: "addMarker", marker: { id: "boats", time: 7, end: 12, kind: "todo", text: "Add B-roll of the boats" } }]));
      cut(8, 22);
      drag(8, out);
      drag(at, back);
      const { markers, ...tl } = reject(8);
      expect(comesAcross({ ...tl, markers })).toEqual(comesAcross(first));
      expect(markers.map(m => [m.time, m.end])).toEqual([[7, 12]]);
    });

  it("gets its footage back with a to-do in its place whose edit was undone and brought back with an earlier version", () => {
    start(video([[0, 60]]));
    const laid = next("To-do", [todo(22)], "b", { start: 22, end: 22 });
    cut(20, 26);
    const saved = now();
    undo(laid);
    restore(saved);
    const { markers, ...tl } = reject(20);
    expect(plays({ ...tl, markers })).toEqual(plays(video([[0, 60]])));
    expect(markers.map(m => m.time)).toEqual([22]);
  });

  it("reads no more of the history the more was saved between it and an earlier edit, undone since, that was nowhere near it", () => {
    const { ctx } = app, reads = [3, 12].map(between => {
      start(video([[0, 60]]));
      const early = give({ videoFadeIn: 0.5 }, c => c.mediaId === "outro");
      for (let i = 0; i < between; i++) next("B-roll", [{ op: "addClip", trackId: "v2", clip: makeMediaClip("street", 5, 6, 30 + 2 * i, { volume: 0 }) }], "b");
      cut(20, 26);
      undo(early);
      const listed = rowAt(20), got = vi.spyOn(ctx.repos.versions, "get"), back = reject(20, listed);
      expect(plays(back)[0]).toEqual(plays(video([[0, 60]]))[0]);
      const { length } = got.mock.calls;
      got.mockRestore();
      return length;
    });
    expect(reads[1]).toBe(reads[0]);
  });
});

it("takes off only the rejected edit of a save that landed on a video another request had made shorter", () => {
  const { ctx } = app;
  const user = localUser(ctx);
  ctx.repos.projects.putMedia(project.id, { id: "camera", name: "interview.mov", kind: "video", path: "camera.mov" }, "ready");
  const first = storeVersion(ctx, project.id, timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 20 }, { start: 20, end: 28 }, { start: 28, end: 32 }, { start: 32, end: 60 }]), { parent: null });
  const [, answer, claim] = first.tracks.find(t => t.kind === "video")!.clips.map(c => c.id);
  const cut = storeVersion(ctx, project.id, applyOps(first, [{ op: "rippleDelete", start: 5, end: 8 }]), { parent: first.version });
  // Two edits side by side, made while another request cut 5–8 s. The save went on that, where it all plays 3 s sooner.
  const save = (id: string, ops: (sooner: number) => TimelineOp[], timelineEdits: NonNullable<Change["timelineEdits"]>) => {
    const proposed = storeVersion(ctx, project.id, applyOps(first, ops(0)), { parent: first.version });
    const landed = storeVersion(ctx, project.id, applyOps(cut, ops(3)), { parent: cut.version, changeId: id });
    ctx.repos.changes.put({ id, projectId: project.id, description: id, author: { type: "agent", id: "codex", name: "codex" }, state: "approved", noteIds: [], renders: [], ranges: [],
      fromVersion: first.version, toVersion: proposed.version, appliedOnto: cut.version, appliedVersion: landed.version, ops: ops(0), timelineEdits,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
    /** The punch-ins and to-dos left on the video once one of the two is rejected. */
    return (spot: number) => {
      ctx.repos.projects.update(project.id, { head: landed.version });
      const { label, range } = timelineEdits[spot]!;
      const { project: after } = rejectEdits(ctx, user, project.id, "thread", [{ changeId: id, spot, label, range: { start: range.start - 3, end: range.end - 3 }, ...(id === "chg_shots" && { marker: true }) }],
        landed.version, ctx.repos.projects.get(project.id)!.branch ?? "main");
      const { tracks, markers } = ctx.repos.versions.get(project.id, after.head!)!.timeline;
      return [...tracks.flatMap(t => t.clips).filter(c => c.kind === "media" && c.transform), ...markers].map(left => left.id);
    };
  };
  const shots = save("chg_shots", sooner => [["car", 40, 45], ["chart", 45, 50]].map(([id, time, end]) => ({ op: "addMarker" as const,
    marker: { id: String(id), time: Number(time) - sooner, end: Number(end) - sooner, kind: "todo" as const, text: `Add the ${id}`, resolved: false } })),
    [{ label: "Shot of the car", range: { start: 40, end: 45 } }, { label: "Price chart", range: { start: 45, end: 50 } }]);
  expect([shots(0), shots(1)]).toEqual([["chart"], ["car"]]);
  const punches = save("chg_punches", () => [answer!, claim!].map(clipId => ({ op: "updateClip" as const, clipId, patch: { transform: { x: 0, y: 0, scale: 1.1, rotation: 0 } } })),
    [{ label: "Punch in on the answer", range: { start: 20, end: 28 } }, { label: "Punch in on the claim", range: { start: 28, end: 32 } }]);
  expect([punches(0), punches(1)]).toEqual([[claim], [answer]]);
});

describe("rejecting one of two zooms a save made on one shot", () => {
  const edits = [{ label: "Punch in on the first", range: { start: 10, end: 14 } }, { label: "Punch in on the second", range: { start: 30, end: 35 } }];
  /** Saves the zooms, and answers what the shot's pieces are framed at once one of the two is rejected. */
  const saved = (ops: (shot: string) => TimelineOp[]) => {
    const { ctx } = app;
    const { id, branch } = project;
    ctx.repos.projects.putMedia(id, { id: "camera", name: "interview.mov", kind: "video", path: "camera.mov" }, "ready");
    const first = storeVersion(ctx, id, timelineFromKeepRanges(id, "camera", [{ start: 0, end: 60 }]), { parent: null });
    const made = ops(first.tracks.find(t => t.kind === "video")!.clips[0]!.id);
    const next = storeVersion(ctx, id, applyOps(first, made), { parent: first.version, changeId: "chg_zooms" });
    ctx.repos.changes.put({ id: "chg_zooms", projectId: id, description: "Punched in twice", author: { type: "agent", id: "codex", name: "codex" }, state: "approved", noteIds: [], renders: [], ranges: [],
      fromVersion: first.version, toVersion: next.version, appliedOnto: first.version, appliedVersion: next.version, ops: made, timelineEdits: edits, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
    ctx.repos.projects.update(id, { head: next.version });
    return (spot: number) => ctx.repos.versions.get(id, rejectEdits(ctx, localUser(ctx), id, "thread", [{ changeId: "chg_zooms", spot, ...edits[spot]! }], next.version, branch ?? "main").project.head!)!
      .timeline.tracks.find(t => t.kind === "video")!.clips.map(c => c.kind === "media" && c.transform?.scale);
  };

  it("asks Scarlet where both are keyed on the one clip", () => {
    const keyframes = [[9, 1], [10, 1.2], [14, 1.2], [15, 1], [29, 1], [30, 1.3], [35, 1.3], [36, 1]].map(([time, scale]) => ({ time, transform: { scale }, ease: "linear" }));
    const reject = saved(shot => [{ op: "updateClip", clipId: shot, patch: { keyframes } }]);
    for (const spot of [0, 1]) expect(() => reject(spot)).toThrow("This edit can’t be put back as it was.");
  });

  it("takes one off the piece of the shot it was made on, with no model", () => {
    const zoom = (clipId: string, scale: number): TimelineOp => ({ op: "updateClip", clipId, patch: { transform: { x: 0, y: 0, scale, rotation: 0 } } });
    const reject = saved(shot => [{ op: "splitClip", clipId: shot, at: 10, newClipId: "one" }, { op: "splitClip", clipId: "one", at: 14, newClipId: "between" }, zoom("one", 1.2),
      { op: "splitClip", clipId: "between", at: 30, newClipId: "two" }, { op: "splitClip", clipId: "two", at: 35, newClipId: "rest" }, zoom("two", 1.3)]);
    expect(reject(0)).toEqual([undefined, undefined, undefined, 1.3, undefined]);
  });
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

it("puts each edit back once when one is named twice, as a B-roll section names a shot another request flagged", () => {
  const { ctx } = app;
  const user = localUser(ctx);
  ctx.repos.projects.putMedia(project.id, { id: "camera", name: "interview.mov", kind: "video", path: "camera.mov" }, "ready");
  for (const id of ["map", "chart"]) ctx.repos.projects.putMedia(project.id, { id, name: `${id}.png`, kind: "image", path: `${id}.png` }, "ready");
  const talk = timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 40 }, { start: 45, end: 60 }]);
  talk.tracks.push({ ...makeTrack("video", "B-roll", "broll"), clips: [makeMediaClip("map", 0, 4, 10, { id: "map" }), makeMediaClip("chart", 0, 4, 14, { id: "chart" })] });
  const first = storeVersion(ctx, project.id, talk, { parent: null });
  // One save pushes in on two stills that play back to back, and on the close.
  const close = first.tracks[0]!.clips[1]!.id;
  const ops = ["map", "chart", close].map(clipId => ({ op: "updateClip" as const, clipId, patch: { transform: { x: 0, y: 0, scale: 1.1, rotation: 0 } } }));
  const pushed = storeVersion(ctx, project.id, applyOps(first, ops), { parent: first.version, changeId: "chg_push" });
  const shots = [{ label: "Push in on the map", range: { start: 10, end: 14 } }, { label: "Push in on the chart", range: { start: 14, end: 18 } }];
  ctx.repos.changes.put({ id: "chg_push", projectId: project.id, description: "Pushed in", author: { type: "agent", id: "codex", name: "codex" }, state: "approved", noteIds: [], renders: [], ranges: [],
    fromVersion: first.version, toVersion: pushed.version, appliedOnto: first.version, appliedVersion: pushed.version, ops,
    timelineEdits: [...shots, { label: "Push in on the close", range: { start: 40, end: 55 } }], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
  ctx.repos.projects.update(project.id, { head: pushed.version });
  const [map, chart] = shots.map((shot, spot) => ({ changeId: "chg_push", spot, ...shot }));
  const { project: after, change } = rejectEdits(ctx, user, project.id, "thread", [map!, chart!, map!], pushed.version, ctx.repos.projects.get(project.id)!.branch ?? "main");
  expect(change).toMatchObject({ rejects: true, description: "Rejected 2 edits", timelineEdits: [
    { label: "Push in on the map", replaces: { changeId: "chg_push", spot: 0 } }, { label: "Push in on the chart", replaces: { changeId: "chg_push", spot: 1 } }] });
  // Both stills hold still again, and the close keeps its push.
  expect(ctx.repos.versions.get(project.id, after.head!)!.timeline.tracks.flatMap(t => t.clips).filter(c => c.kind === "media" && c.transform).map(c => c.id)).toEqual([close]);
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

it.each([
  ["takes the to-do off alone", [1], ["street"]],
  ["takes both off", [0, 1], []],
  ["asks for the B-roll alone, so the to-do isn’t lost with it,", [0], undefined],
] as const)("%s where an earlier Scarlet saved a to-do with B-roll under the B-roll’s name", (_, which, left) => {
  const { ctx } = app;
  ctx.repos.projects.putMedia(project.id, { id: "camera", name: "interview.mov", kind: "video", path: "camera.mov", duration: 60 }, "ready");
  ctx.repos.projects.putMedia(project.id, { id: "street", name: "street.mov", kind: "video", path: "street.mov", duration: 60 }, "ready");
  const first = storeVersion(ctx, project.id, applyOps(timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 60 }]), [{ op: "addTrack", track: makeTrack("video", "B-roll", "v2") }]), { parent: null });
  ctx.repos.projects.update(project.id, { head: first.version });
  save("v2", first, [{ op: "addClip", trackId: "v2", clip: makeMediaClip("street", 0, 5, 10, { id: "street", volume: 0 }) },
    { op: "addMarker", marker: { id: "plant", time: 30, kind: "todo", text: "Add B-roll of the plant", resolved: false } }] as TimelineOp[], "Show the street", { start: 10, end: 15 });
  const rows = listed();
  expect(rows.map(({ row }) => [row.label, row.spot])).toEqual([["Show the street", 0], ["Add B-roll of the plant", 1]]);
  const { thread, head, branch } = rows[0]!, refs = which.map(i => rows[i]!.row).map(({ changeId, spot, label, range, marker }) => ({ changeId, spot, label, range, marker }));
  const reject = () => rejectEdits(ctx, localUser(ctx), project.id, thread, refs, head, branch).timeline;
  if (!left) return expect(reject).toThrow("This edit can’t be put back as it was.");
  const { tracks, markers } = reject();
  expect([tracks.find(t => t.id === "v2")!.clips.map(c => c.id), markers]).toEqual([left, []]);
});

/** The rows of the editor's list for the video as it is, from the engine's own records. */
function listed() {
  const { ctx } = app, now = ctx.repos.projects.get(project.id)!, head = ctx.repos.versions.get(project.id, now.head!)!.timeline;
  const threads = ctx.repos.projects.threads(project.id), changes = threads.flatMap(thread => thread.changes);
  return threads.flatMap(thread => threadTimeline(thread, head, ctx.repos.versions.links(project.id),
    v => ctx.repos.versions.get(project.id, v)?.timeline, 30, now.media, changes).map(row => ({ row, thread: thread.id, head: now.head!, branch: now.branch ?? "main" })));
}

it("takes a to-do off, or puts a cut back, that one save made without naming either, each by the row the list gives it", async () => {
  const { proposeChange } = await import("./changes/propose.js");
  const { ctx } = app;
  const user = localUser(ctx);
  ctx.repos.projects.putMedia(project.id, { id: "camera", name: "interview.mov", kind: "video", path: "camera.mov", duration: 60 }, "ready");
  const first = storeVersion(ctx, project.id, timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 60 }]), { parent: null });
  ctx.repos.projects.update(project.id, { head: first.version });
  // It takes 10–13 s out by trimming, closes the gap and marks a place for B-roll.
  proposeChange(ctx, user, project.id, { fromVersion: first.version, description: "Tightened the opening", autoApprove: true, ops: [
    { op: "splitClip", clipId: first.tracks[0]!.clips[0]!.id, at: 10, newClipId: "rest" }, { op: "updateClip", clipId: "rest", patch: { sourceIn: 13, timelineIn: 10 } },
    { op: "addMarker", marker: { id: "plant", time: 30, end: 35, kind: "todo", text: "B-roll: the plant", resolved: false } }] });
  const { timeline: cut } = ctx.repos.versions.get(project.id, ctx.repos.projects.get(project.id)!.head!)!;
  const [, todo] = listed();
  expect(listed().map(({ row }) => [row.kind, row.marker, row.beforeCut?.removed])).toEqual([["cut", undefined, { start: 10, end: 13 }], ["other", true, undefined]]);
  const { row, thread, head, branch } = todo!;
  const { timeline } = rejectEdits(ctx, user, project.id, thread, [{ changeId: row.changeId, spot: row.spot, label: row.label, range: row.range, marker: true }], head, branch);
  expect(timeline.markers).toEqual([]);
  expect(timeline.tracks).toEqual(cut.tracks);
});

it.each(["by its edges", "by a later request of its conversation", "by a later request that says which edit it replaces"])("puts back a cut that was moved whole since, %s", async how => {
  const { proposeChange } = await import("./changes/propose.js");
  const { createTask } = await import("./tasks.js");
  const { ctx } = app;
  const user = localUser(ctx);
  ctx.repos.projects.putMedia(project.id, { id: "camera", name: "interview.mov", kind: "video", path: "camera.mov", duration: 60 }, "ready");
  const first = storeVersion(ctx, project.id, timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 60 }]), { parent: null });
  ctx.repos.projects.update(project.id, { head: first.version });
  const { change } = proposeChange(ctx, user, project.id, { fromVersion: first.version, description: "Cut the aside", autoApprove: true, ops: [{ op: "rippleDelete", start: 20, end: 26 }],
    timelineEdits: [{ label: "Cut the aside", range: { start: 20, end: 20 } }] });
  /** The list's one row for it, as the window sends it. */
  const cut = () => {
    const rows = listed().filter(({ row }) => row.beforeCut);
    expect(rows).toHaveLength(1);
    const { row: { changeId, spot, label, range, at, savedCut, beforeCut }, thread, head, branch } = rows[0]!;
    return { row: { changeId, spot, label, range, at: at!, before: (savedCut ?? beforeCut)! }, thread, head, branch };
  };
  const { row, thread, head, branch } = cut();
  if (how === "by its edges") adjustAppliedCut(ctx, user, project.id, thread, row, { start: 19.8, end: 25.8 }, head, branch);
  else {
    const { ops, edits } = expandCutEdits(ctx.repos.versions.get(project.id, head)!.timeline, ctx.repos.projects.listMedia(project.id), 30, [{ op: "adjustCut", at: 20, deltaStart: -0.2, deltaEnd: -0.2 }]);
    const task = createTask(ctx, { projectId: project.id, kind: "edit", agent: ctx.settings().defaultAgent, instruction: "Start and end it a little sooner.", context: { threadId: thread }, createdBy: { type: "human", name: "Editor" }, state: "running" });
    const { change: second } = proposeChange(ctx, user, project.id, { fromVersion: head, taskId: task.id, intent: "requested", skipRender: true, description: "Moved the cut", ops,
      timelineEdits: [{ label: "Cut the aside", range: edits[0]!.range, ...(how.includes("replaces") && { replaces: { changeId: change.id, spot: 0 } }) }] });
    expect(second).toMatchObject({ state: "approved", threadId: thread });
  }
  const moved = cut();
  expect([moved.row.at, moved.row.before.removed]).toEqual([19.8, { start: 19.8, end: 25.8 }]);
  const { timeline } = rejectEdits(ctx, user, project.id, moved.thread, [moved.row], moved.head, moved.branch);
  expect(timeline.tracks[0]!.clips.map(c => c.kind === "media" && [c.timelineIn, c.sourceIn, c.sourceOut])).toEqual([[0, 0, 60]]);
});

it("puts back the footage a save cut after holding a frame, and leaves the held frame", async () => {
  const { proposeChange } = await import("./changes/propose.js");
  const { ctx } = app;
  const user = localUser(ctx);
  ctx.repos.projects.putMedia(project.id, { id: "camera", name: "interview.mov", kind: "video", path: "camera.mov", duration: 60 }, "ready");
  const first = storeVersion(ctx, project.id, timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 60 }]), { parent: null });
  ctx.repos.projects.update(project.id, { head: first.version });
  // The picture holds for 3 s at 0:10, and the 10 s of the recording after it go.
  const hold: MediaClip = { ...first.tracks[0]!.clips[0] as MediaClip, id: "hold", timelineIn: 10, sourceIn: 10, sourceOut: 13, freezeFrame: true };
  proposeChange(ctx, user, project.id, { fromVersion: first.version, description: "Held the picture and cut the aside", autoApprove: true, ops: [
    { op: "splitClip", clipId: first.tracks[0]!.clips[0]!.id, at: 10, newClipId: "rest" }, { op: "updateClip", clipId: "rest", patch: { sourceIn: 20, timelineIn: 13 } },
    { op: "addClip", trackId: first.tracks[0]!.id, clip: hold }] });
  const cuts = listed().filter(({ row }) => row.beforeCut);
  expect(cuts.map(({ row }) => [row.at, row.beforeCut!.removed])).toEqual([[13, { start: 13, end: 23 }]]);
  const { row, thread, head, branch } = cuts[0]!;
  const { timeline } = rejectEdits(ctx, user, project.id, thread, [{ changeId: row.changeId, spot: row.spot, label: row.label, range: row.range, at: row.at!, before: row.beforeCut! }], head, branch);
  expect(timeline.tracks[0]!.clips.map(c => c.kind === "media" && [c.timelineIn, clipEnd(c), c.sourceIn, !!c.freezeFrame])).toEqual([[0, 10, 0, false], [10, 13, 10, true], [13, 63, 10, false]]);
});

it("keeps what was said about a cut on that cut when an update reads again what a first cut left out", async () => {
  const { proposeChange, recordLeftOutFootage } = await import("./changes.js");
  const { createTask } = await import("./tasks.js");
  const { ctx } = app;
  const user = localUser(ctx);
  ctx.repos.projects.putMedia(project.id, { id: "camera", name: "interview.mov", kind: "video", path: "camera.mov", duration: 600 }, "ready");
  const empty = storeVersion(ctx, project.id, emptyTimeline(project.id), { parent: null });
  ctx.repos.projects.update(project.id, { head: empty.version });
  // The video opens on a line that plays again in its own place. An earlier build listed the 10 s before that line at both.
  const { change } = proposeChange(ctx, user, project.id, { fromVersion: empty.version, description: "First cut", firstCut: true, autoApprove: true, timeline: timelineFromKeepRanges(project.id, "camera",
    [{ start: 300, end: 308 }, { start: 0, end: 100 }, { start: 110, end: 200 }, { start: 220, end: 290 }, { start: 300, end: 600 }]) });
  const whole = storeVersion(ctx, project.id, timelineFromKeepRanges(project.id, "camera", [{ start: 290, end: 308 }, { start: 0, end: 600 }]), { parent: empty.version });
  const saved: Change = { ...change, leftOut: { version: whole.version, reading: 7, joins: [{ at: 0, removed: { start: 0, end: 10 } }, { at: 108, removed: { start: 118, end: 128 } },
    { at: 198, removed: { start: 218, end: 238 } }, { at: 268, removed: { start: 308, end: 318 } }] } };
  const rows = () => listed().map(({ row }) => [row.spot, row.at, row.check ?? (row.rejected ? "rejected" : "")]);
  /** The list as an earlier build left it, with what was said about it since, and once this build has read it again. */
  const readAgain = (said: Partial<Change> = {}) => {
    ctx.repos.changes.put({ ...saved, ...said });
    const before = rows();
    recordLeftOutFootage(ctx);
    return { before, after: rows() };
  };
  expect(readAgain()).toEqual({ before: [[0, 0, ""], [1, 108, ""], [2, 198, ""], [3, 268, ""]], after: [[0, 108, ""], [1, 198, ""], [2, 268, ""]] });
  const at = new Date().toISOString(), threadId = change.threadId!;
  // An edit it named keeps its number either way.
  expect(readAgain({ timelineEdits: [{ label: "The opening", range: { start: 2, end: 6 } }], kept: [{ spot: 0, threadId, at }] }).after)
    .toEqual([[0, undefined, ""], [1, 108, ""], [2, 198, ""], [3, 268, ""]]);
  // A cut that was kept or asked about, that a request is about on its own or among others, or that was rejected.
  const stays = (what: string, said?: Partial<Change>) => { const { before, after } = readAgain(said); expect(after, what).toEqual(before); };
  stays("kept", { kept: [{ spot: 2, threadId, at }] });
  stays("asked about", { flags: [{ spot: 2, taskId: "task_look", at, check: "Too soon?" }] });
  for (const context of [{ changeId: change.id, editIndex: 2 }, { momentEdits: [{ changeId: change.id, spot: 2 }] }]) {
    const { id } = createTask(ctx, { projectId: project.id, kind: "edit", agent: ctx.settings().defaultAgent, instruction: "Cut a little less here.", context: { threadId, ...context }, createdBy: { type: "human", name: "Editor" } });
    stays("the subject of a request");
    ctx.repos.tasks.remove(id);
  }
  ctx.repos.changes.put(saved);
  const { row, thread, head, branch } = listed()[1]!;
  rejectEdits(ctx, user, project.id, thread, [{ changeId: row.changeId, spot: row.spot, label: row.label, range: row.range, at: row.at!, before: row.beforeCut! }], head, branch);
  expect(rows().map(([, , said]) => said)).toEqual(["", "rejected", "", ""]);
  stays("rejected");
});

it("keeps a request about a to-do on that to-do when opening the project finds a cut an earlier build missed", async () => {
  const { proposeChange, refreshEmptyLeftOut } = await import("./changes.js");
  const { createTask } = await import("./tasks.js");
  const { ctx } = app;
  const user = localUser(ctx);
  ctx.repos.projects.putMedia(project.id, { id: "camera", name: "interview.mov", kind: "video", path: "camera.mov", duration: 60 }, "ready");
  const first = storeVersion(ctx, project.id, timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 60 }]), { parent: null });
  ctx.repos.projects.update(project.id, { head: first.version });
  // The picture holds for 4 s at 0:10, the 2 s of the recording after it go, and a place is marked for B-roll. An earlier build found no cut there.
  const hold: MediaClip = { ...first.tracks[0]!.clips[0] as MediaClip, id: "hold", timelineIn: 10, sourceIn: 10, sourceOut: 14, freezeFrame: true };
  const { change } = proposeChange(ctx, user, project.id, { fromVersion: first.version, description: "Held the picture and cut the aside", autoApprove: true, ops: [
    { op: "splitClip", clipId: first.tracks[0]!.clips[0]!.id, at: 10, newClipId: "rest" }, { op: "updateClip", clipId: "rest", patch: { sourceIn: 12, timelineIn: 14 } },
    { op: "addClip", trackId: first.tracks[0]!.id, clip: hold }, { op: "addMarker", marker: { id: "plant", time: 30, end: 35, kind: "todo", text: "B-roll: the plant", resolved: false } }] });
  const reopen = () => {
    const missed = ctx.repos.changes.put({ ...change, leftOut: { joins: [], reading: 7 } });
    const rows = () => listed().map(({ row }) => [row.spot, row.beforeCut?.removed, row.todo]), before = rows();
    refreshEmptyLeftOut(ctx, ctx.repos.projects.header(project.id)!, missed);
    return { before, after: rows() };
  };
  const { before, after } = reopen(), todo = before.find(([, , todo]) => todo)!, cuts = after.filter(([, removed]) => removed);
  expect(cuts.map(([, removed]) => removed)).toEqual([{ start: 14, end: 16 }]);
  createTask(ctx, { projectId: project.id, kind: "edit", agent: ctx.settings().defaultAgent, instruction: "Add it.", context: { changeId: change.id, editIndex: todo[0] as number }, createdBy: { type: "human", name: "Editor" } });
  expect(reopen()).toEqual({ before, after: before });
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

it("keeps music that dips and B-roll that pushes in what they are once their start is dragged, so either can be dragged again", () => {
  const { ctx } = app;
  const user = localUser(ctx);
  for (const [id, kind] of [["camera", "video"], ["song", "audio"], ["plant", "video"]] as const) ctx.repos.projects.putMedia(project.id, { id, name: id, kind, path: id, duration: 60 }, "ready");
  const plain = timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 60 }]);
  plain.tracks.push(makeTrack("audio", "Music", "music"), makeTrack("video", "B-roll", "broll"));
  const first = storeVersion(ctx, project.id, plain, { parent: null });
  const level = ([time, db]: [number, number]) => ({ time, db, ease: "linear" as const }), size = ([time, scale]: [number, number]) => ({ time, transform: { scale }, ease: "linear" as const });
  const ops = [
    { op: "addClip" as const, trackId: "music", clip: makeMediaClip("song", 10, 30, 20, { id: "song", volumeKeyframes: ([[0, 0], [4, 0], [4.3, -18], [8, -18], [8.5, 0]] as [number, number][]).map(level) }) },
    { op: "addClip" as const, trackId: "broll", clip: makeMediaClip("plant", 10, 16, 45, { id: "plant", volume: 0, keyframes: ([[0, 1], [6, 1.1]] as [number, number][]).map(size) }) }];
  const laid = storeVersion(ctx, project.id, applyOps(first, ops), { parent: first.version, changeId: "chg_laid" });
  ctx.repos.changes.put({ id: "chg_laid", projectId: project.id, description: "Music and a shot of the plant", author: { type: "agent", name: "Scarlet" }, state: "approved", threadId: "thread", noteIds: [], renders: [], ranges: [],
    fromVersion: first.version, toVersion: laid.version, appliedOnto: first.version, appliedVersion: laid.version, ops,
    timelineEdits: [{ label: "Music", kind: "audio", range: { start: 20, end: 40 } }, { label: "The plant", kind: "broll", range: { start: 45, end: 51 } }],
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
  ctx.repos.projects.update(project.id, { head: laid.version });
  const rows = () => listed().map(({ row }) => [row.label, row.kind, row.range.start, row.range.end]);
  for (const [music, plant] of [[21, 46], [22, 47]] as const) {
    for (const [i, start] of [[0, music], [1, plant]] as const) {
      const { row, thread, head, branch } = listed()[i]!;
      adjustAppliedEdit(ctx, user, project.id, thread, { changeId: row.changeId, spot: row.spot, label: row.label, range: row.range, kind: row.kind }, { start, end: row.range.end }, head, branch);
    }
    expect(rows()).toEqual([["Music", "audio", music, 40], ["The plant", "broll", plant, 51]]);
  }
});

it("refuses to trim dialogue for an edit that only changed its level, and still moves what an earlier save of the edit laid", () => {
  const { ctx } = app;
  const user = localUser(ctx);
  for (const [id, kind] of [["camera", "video"], ["mic", "audio"]] as const) ctx.repos.projects.putMedia(project.id, { id, name: id, kind, path: id, duration: 60 }, "ready");
  const cut = timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 10 }, { start: 12, end: 20 }, { start: 25, end: 50 }], { audioMediaId: "mic" });
  cut.tracks.push(makeTrack("video", "Inset", "inset"));
  let head = storeVersion(ctx, project.id, cut, { parent: null });
  const range = { start: 10, end: 18 };
  const save = (id: string, ops: TimelineOp[], { replaces, steps = true }: { replaces?: string; steps?: boolean } = {}) => {
    const next = storeVersion(ctx, project.id, applyOps(head, ops), { parent: head.version, changeId: id });
    ctx.repos.changes.put({ id, projectId: project.id, description: id, author: { type: "agent", name: "Scarlet" }, state: "approved", threadId: "thread", noteIds: [], renders: [], ranges: [range],
      fromVersion: head.version, toVersion: next.version, appliedOnto: head.version, appliedVersion: next.version, ...(steps && { ops }),
      timelineEdits: [{ label: id, range, ...(replaces && { replaces: { changeId: replaces, spot: 0 } }) }], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
    ctx.repos.projects.update(project.id, { head: next.version });
    head = next;
  };
  const branch = ctx.repos.projects.get(project.id)!.branch ?? "main";
  const drag = (changeId: string, kind: string, to = { start: 10, end: 16 }, from = range) =>
    adjustAppliedEdit(ctx, user, project.id, "thread", { changeId, spot: 0, label: changeId, range: from, kind }, to, head.version, branch);

  const line = cut.tracks[1]!.clips[1]!.id;
  save("chg_louder", [{ op: "updateClip", clipId: line, patch: { volume: 1.5 } }]);
  expect(() => drag("chg_louder", "audio")).toThrow("Use Revise instead");
  expect(() => drag("chg_louder", "audio", { start: 18, end: 18 })).toThrow("Use Revise instead");
  save("chg_quieter", [{ op: "updateClip", clipId: line, patch: { volume: 0.5 } }], { steps: false });
  expect(() => drag("chg_quieter", "audio")).toThrow("Use Revise instead");
  expect(ctx.repos.projects.get(project.id)!.head).toBe(head.version);

  // A copy of the camera in step with it, laid by the first save and only reframed by the revision.
  save("chg_inset", [{ op: "addClip", trackId: "inset", clip: makeMediaClip("camera", 12, 20, 10, { id: "copy", volume: 0 }) }]);
  save("chg_reframed", [{ op: "updateClip", clipId: "copy", patch: { opacity: 0.5 } }], { replaces: "chg_inset" });
  const once = drag("chg_reframed", "overlay");
  head = ctx.repos.versions.get(project.id, once.project.head!)!.timeline;
  const twice = drag(once.change.id, "overlay", { start: 11, end: 16 }, { start: 10, end: 16 });
  const after = ctx.repos.versions.get(project.id, twice.project.head!)!.timeline;
  expect(after.tracks.at(-1)!.clips.map(c => [c.timelineIn, clipEnd(c)])).toEqual([[11, 16]]);
  expect(after.tracks[1]!.clips.map(c => [c.timelineIn, clipEnd(c)])).toEqual(cut.tracks[1]!.clips.map(c => [c.timelineIn, clipEnd(c)]));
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
  proposeChange(ctx, user, project.id, {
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
