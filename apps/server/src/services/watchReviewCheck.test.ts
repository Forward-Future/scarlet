import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createProject } from "@scarlet/timeline";
import { CLOSING_LEFTOVERS_MOST, type ClosingLeftover, type Task } from "@scarlet/shared";
import type { Change } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken, localUser } from "../auth.js";
import { flagEdit, keepEdits, proposeChange, rejectChange } from "./changes.js";
import * as pictureCuts from "./pictureCuts.js";
import { hostTaskPrompt, taskPrompt } from "./taskPrompts.js";
import { appendTaskEvent, completeTask, createTask, saveTask } from "./tasks.js";
import { resolveTimeline } from "./timeline.js";
import { currentProjection } from "./reviewProjection.js";
import { checkWatchReviews, fitCheck, prepareWatchCompletion, reviewAppliedPass, warmWatchReviewChecks, watchReviewCheckContext } from "./watchReviewCheck.js";

let app: ScarletApp;
let directory: string;
let projectId: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "scarlet-watch-review-"));
  app = createApp({ dataDir: directory, env: {}, log: () => {} });
  projectId = app.ctx.repos.projects.insert(createProject("Demo")).id;
});

afterEach(async () => {
  vi.restoreAllMocks();
  await app.ctx.close();
  rmSync(directory, { recursive: true, force: true });
});

const head = () => resolveTimeline(app.ctx, app.ctx.repos.projects.header(projectId)!);
const checks = () => app.ctx.repos.tasks.select("kind = 'watch_review_check'", [], "rowid");
const makeEdit = () => createTask(app.ctx, {
  projectId, kind: "edit", agent: "codex", instruction: "Add B-roll and polish",
  createdBy: { type: "human", name: "Editor" }, state: "running",
});
// A host finishes a run inside one transaction (`POST /tasks/:id/complete`), so the review's flags are saved inside it.
const done = (task: Task, summary: string) =>
  app.ctx.db.transaction(() => completeTask(app.ctx, app.ctx.repos.tasks.get(task.id)!, { state: "done", summary }), "immediate")();

function setupEditWithWatch(watchType: "edit" | "source" | "none" = "edit") {
  const { ctx } = app;
  const user = localUser(ctx);
  ctx.repos.projects.putMedia(projectId, { id: "cam", name: "cam.mp4", path: "cam.mp4", kind: "video", duration: 60, hasAudio: true }, "ready");
  ctx.repos.projects.putMedia(projectId, { id: "card", name: "card.mov", path: "card.mov", kind: "graphic", duration: 10, hasAudio: false }, "ready");
  const task = makeEdit();
  proposeChange(ctx, user, projectId, {
    taskId: task.id, intent: "requested", description: "Assemble base", skipRender: true,
    ops: [{ op: "addClip", trackId: "v1", clip: { id: "raw", kind: "media", mediaId: "cam", timelineIn: 0, sourceIn: 0, sourceOut: 60 } }],
    timelineEdits: [{ label: "Base footage", range: { start: 0, end: 60 } }],
  });
  const graphicChange = proposeChange(ctx, user, projectId, {
    taskId: task.id, intent: "requested", description: "Added chart card", skipRender: true,
    ops: [
      { op: "addTrack", track: { id: "v2", kind: "video", name: "Graphics", muted: false, hidden: false, clips: [] } },
      { op: "addClip", trackId: "v2", clip: { id: "g1", kind: "media", mediaId: "card", timelineIn: 10, sourceIn: 0, sourceOut: 10 } },
    ],
    timelineEdits: [{ label: "Chart card", range: { start: 10, end: 20 } }],
  }).change;
  const watchedVersion = head().version;
  if (watchType !== "none") {
    const watch = createTask(ctx, {
      projectId, kind: "listen_check", agent: "gemini", instruction: "Watch the edit",
      context: {
        checksTaskId: task.id,
        watchCheck: watchType === "edit"
          ? { version: watchedVersion, from: 0, to: 60, question: "Anything look off?" }
          : { mediaId: "cam", from: 0, to: 30, question: "What is on screen?" },
      },
      createdBy: task.createdBy, state: "running",
    });
    appendTaskEvent(ctx, watch, { type: "log", text: "", data: { kind: "helper_delivery", ...watch.context.watchCheck, video: true, audio: true } });
    done(watch, "SEEN\nAt 14 s the chart card clips the top row, and at 55 s the ending cuts off abruptly.");
  }
  return { task, graphicChange, watchedVersion };
}

it("gives a finished request that changed the video its final review, with no watch-through to read", () => {
  const { task } = setupEditWithWatch("none");
  done(task, "Done");
  const [check] = checks();
  expect(check).toMatchObject({ state: "queued", context: { checksTaskId: task.id, finalReview: true, watchCheckIds: [] } });
  const told = watchReviewCheckContext(app.ctx, check!);
  // Base footage and the card span the whole minute: the review hears and watches all of it.
  expect(told.final).toMatchObject({ scope: [{ start: 0, end: 60 }], closingCheckLeft: [], recordings: [expect.objectContaining({ mediaId: "cam" })] });
  expect(taskPrompt(app.ctx, check!).systemPrompt).toContain("final review");
  // Only once: reading the finished request again doesn't queue another.
  checkWatchReviews(app.ctx, app.ctx.repos.tasks.get(task.id)!);
  expect(checks()).toHaveLength(1);
});

it.each(["edit", "review"] as const)("serves playback between history reads for a %s prompt without changing its contents", async kind => {
  const { task } = setupEditWithWatch("none");
  done(task, "Added a chart.");
  const next = kind === "edit" ? makeEdit() : checks()[0]!;
  let served = false;
  setImmediate(() => { served = true; });
  const prompt = await hostTaskPrompt(app.ctx, next);
  expect(served).toBe(true);
  expect(prompt).toEqual(taskPrompt(app.ctx, next));
});

it.each(["done", "failed"] as const)("reads unrelated edit history only for the full review prompt when the review ends %s", async state => {
  const { ctx } = app;
  const { graphicChange } = setupEditWithWatch("none");
  const task = makeEdit();
  // At the prompt's millisecond precision this covers exactly half the video with handles.
  // Using the raw times would incorrectly report all 60 seconds as unverified.
  ctx.repos.projects.putMedia(projectId, { id: "chart", name: "chart.mov", path: "chart.mov", kind: "graphic", duration: 30, hasAudio: false }, "ready");
  const own = proposeChange(ctx, localUser(ctx), projectId, {
    taskId: task.id, intent: "requested", description: "Added a second chart", skipRender: true,
    ops: [{ op: "addClip", trackId: "v2", clip: { id: "g2", kind: "media", mediaId: "chart", timelineIn: 27.0001, sourceIn: 0, sourceOut: 24.0003 } }],
    timelineEdits: [{ label: "Second chart", range: { start: 27.0001, end: 51.0004 } }],
  }).change;
  const read = vi.spyOn(ctx.repos.versions, "get");
  const readEarlier = () => read.mock.calls.some(([, version]) => version === graphicChange.fromVersion);
  try {
    done(task, "Added a second chart.");
    const check = checks()[0]!;
    expect(readEarlier()).toBe(false);
    await warmWatchReviewChecks(ctx, check, 0);
    expect(readEarlier()).toBe(false);
    read.mockClear();
    const told = watchReviewCheckContext(ctx, check);
    // The first request's result is also the second request's starting point.
    expect(read.mock.calls.filter(([, version]) => version === graphicChange.toVersion)).toHaveLength(1);
    expect(told.appliedEdits.some(e => e.changeId === graphicChange.id)).toBe(true);
    expect(told.final!.madeByRequest).toEqual([own.id]);
    expect(told.final!.scope).toEqual([{ start: 24, end: 54 }]);
    read.mockClear();
    if (state === "done") done(check, "[]");
    else ctx.db.transaction(() => completeTask(ctx, check, { state, error: "Signed out" }), "immediate")();
    expect(readEarlier()).toBe(false);
    expect(ctx.repos.tasks.get(task.id)?.reviewPlayback).toEqual({
      version: told.version, status: "unverified", unheard: told.final!.scope, unwatched: told.final!.scope,
    });
  } finally { read.mockRestore(); }
});

it("uses the selected Vision options for the final review", () => {
  const { task } = setupEditWithWatch("none");
  const { ctx } = app;
  ctx.repos.hosts.put({ id: "host", userId: "editor", name: "Desktop", platform: "test", online: true,
    lastSeenAt: new Date().toISOString(), agents: [{ id: task.agent, installed: true, model: "first",
      modelOptions: { first: { efforts: [{ id: "a" }], speeds: [{ id: "b" }], inputModalities: ["video"] } } }] });
  const options = { effort: "a", serviceTier: "b" };
  ctx.repos.settings.update({ watching: { model: `${task.agent}:first`, ...options } });
  done(task, "Done");
  expect(checks()[0]).toMatchObject({ model: "first", ...options });
});

it("reads only edit watch-throughs, not a watch of a raw recording", () => {
  done(setupEditWithWatch("source").task, "Done");
  expect(checks()).toEqual([expect.objectContaining({ context: expect.objectContaining({ finalReview: true, watchCheckIds: [] }) })]);
});

it("gives no final review to a request Scarlet made itself, or one that changed nothing", () => {
  const own = createTask(app.ctx, { projectId, kind: "edit", agent: "codex", instruction: "Recheck", createdBy: { type: "scarlet", name: "Scarlet" }, state: "running" });
  done(own, "Done");
  done(makeEdit(), "Nothing to change.");
  expect(checks()).toHaveLength(0);
});

it("looks up a review’s named and range findings on the same cut without rereading its history for every flag", () => {
  const { task, graphicChange, watchedVersion } = setupEditWithWatch("none");
  done(task, "Finished editing.");
  const findings = Array.from({ length: 22 }, (_, i) => ({
    start: 12 + i / 10, end: 16 + i / 10, check: `Check chart detail ${i}`,
    ...(i % 2 ? { changeId: graphicChange.id, spot: 0 } : {}),
  }));
  const links = vi.spyOn(app.ctx.repos.versions, "links");
  try {
    done(checks()[0]!, JSON.stringify([...findings, findings[0]]));
    const flags = app.ctx.repos.changes.get(graphicChange.id)?.flags;
    expect(flags?.map(f => f.check)).toEqual(findings.map(f => f.check));
    expect(flags?.every(f => f.location?.version === watchedVersion && f.spot === 0)).toBe(true);
    expect(head().markers).toHaveLength(0);
    // The closing check and the flags each read the cut, independent of the number of findings.
    expect(links.mock.calls.length).toBeLessThanOrEqual(4);
  } finally { links.mockRestore(); }
});

it("flags matching edits and leaves folded To dos for uncovered spots when watch findings remain unfixed", () => {
  const { task, graphicChange } = setupEditWithWatch("edit");
  done(task, "Finished editing.");
  const [check] = checks();
  expect(check).toMatchObject({ state: "queued", context: { checksTaskId: task.id } });

  const ctxObj = watchReviewCheckContext(app.ctx, check!);
  expect(ctxObj.watches).toHaveLength(1);
  expect(ctxObj.watches[0]!.seen).toContain("clips the top row");
  expect(ctxObj.appliedEdits).toEqual(expect.arrayContaining([
    expect.objectContaining({ changeId: graphicChange.id, spot: 0, label: "Chart card", needsReview: false }),
  ]));
  expect(taskPrompt(app.ctx, check!).systemPrompt).toContain("watch-through");

  done(check!, JSON.stringify([
    { start: 14, end: 16, check: "Top row of the chart is clipped by the edge of the card." },
    { start: 55, end: 57, check: "Ending cuts off abruptly right after the last word, and the black screen that follows holds for four and a half seconds of silence." },
  ]));

  const updatedGraphic = app.ctx.repos.changes.get(graphicChange.id)!;
  expect(updatedGraphic.flags).toEqual([
    expect.objectContaining({ spot: 0, check: "Top row of the chart is clipped by the edge of the card.", taskId: task.id }),
  ]);
  expect(head().markers).toEqual([
    expect.objectContaining({ kind: "todo", time: 55, text: "Ending cuts off abruptly right after the last word, and the black screen that follows holds for four and a half…", resolved: false }),
  ]);
  const saved = app.ctx.repos.tasks.get(task.id)!;
  expect(app.ctx.repos.changes.get(saved.changeIds.at(-1)!)).toMatchObject({ state: "approved", taskId: task.id });
});

it("makes no changes when every finding was resolved, and retries once if head moves during the check", () => {
  const { task, graphicChange } = setupEditWithWatch("edit");
  done(task, "Done");
  const first = checks()[0]!;
  // Move head before the check finishes.
  proposeChange(app.ctx, localUser(app.ctx), projectId, {
    taskId: makeEdit().id, intent: "requested", description: "Small trim", skipRender: true,
    ops: [{ op: "updateClip", clipId: "raw", patch: { volume: 0.95 } }],
    timelineEdits: [{ label: "Volume nudge", range: { start: 0, end: 60 } }],
  });
  done(first, JSON.stringify([{ start: 14, end: 16, changeId: graphicChange.id, spot: 0, check: "Stale finding" }]));
  expect(checks()).toHaveLength(2);
  expect(app.ctx.repos.changes.get(graphicChange.id)!.flags).toBeUndefined();

  done(checks()[1]!, "[]");
  expect(app.ctx.repos.changes.get(graphicChange.id)!.flags).toBeUndefined();
  expect(head().markers).toHaveLength(0);
});

/** What a pass's closing check left, as the run's latest reading recorded it on the head it read. */
function leaveFindings(task: Task, left: ClosingLeftover[]) {
  saveTask(app.ctx, { ...app.ctx.repos.tasks.get(task.id)!, repeatAudit: { version: head().version, checkedAt: new Date().toISOString(), remaining: left.length, returns: 0, left } });
}
const LEFT: ClosingLeftover[] = [
  { id: "join-12-in", kind: "join", start: 11.5, end: 12.5, what: "A word sounds cut off at the cut: “ma”" },
  { id: "rp1", kind: "repeat", start: 30, end: 33, what: "Plays twice: “we strongly support”" },
  { id: "sil1", kind: "silence", start: 40, end: 42, what: "2.0 s with no words" },
];

function reviewNotes() {
  const flags = app.ctx.repos.changes.select("project_id = ?", [projectId]).flatMap(c => c.flags ?? []).map(f => f.check);
  const todos = head().markers.filter(m => m.kind === "todo").map(m => m.text);
  return [...flags, ...todos];
}

it.each(["empty", "failed", "unreadable", "no reviewer"] as const)(
  "on Less, leaves routine measurements in the audit and still surfaces sound problems (%s)", outcome => {
    const { ctx } = app;
    ctx.repos.settings.update({ checkIn: "less" });
    const { task } = setupEditWithWatch("none");
    const left: ClosingLeftover[] = [
      ...LEFT,
      { id: "pic", kind: "picture", start: 15, end: 17, what: "The framing changes after an overlay ends" },
      { id: "rb", kind: "readBack", start: 50, end: 51, what: "Heard a different word at the cut" },
    ];
    leaveFindings(task, left);
    if (outcome === "no reviewer") saveTask(ctx, { ...ctx.repos.tasks.get(task.id)!, agent: "api" });
    done(task, "Done");
    const [review] = checks();
    if (outcome === "no reviewer") {
      expect(review).toBeUndefined();
    } else {
      expect(watchReviewCheckContext(ctx, review!).final!.closingCheckLeft).toEqual([...left].sort((a, b) => a.start - b.start));
      expect(taskPrompt(ctx, review!).instruction).toContain("The editor chose Less");
      if (outcome === "failed") {
        ctx.db.transaction(() => completeTask(ctx, review!, { state: "failed", error: "Signed out" }), "immediate")();
      } else if (outcome === "unreadable") {
        done(review!, "invalid");
        done(checks()[1]!, "still invalid");
      } else {
        done(review!, "[]");
      }
      expect(ctx.repos.tasks.get(task.id)?.reviewPlayback?.status).toBe("unverified");
    }
    expect(reviewNotes().sort()).toEqual([left[0]!.what, left[4]!.what].sort());
    expect(ctx.repos.tasks.get(task.id)?.repeatAudit?.left).toEqual(left);
  },
);

it("on Less, still surfaces a reported repeat and an unrelated defect, but no speculative follow-ups", () => {
  app.ctx.repos.settings.update({ checkIn: "less" });
  const { task, graphicChange } = setupEditWithWatch("none");
  leaveFindings(task, LEFT);
  done(task, "Done");
  const review = checks()[0]!;
  heard(review, 10, 14);
  heard(review, 28, 36);
  done(review, JSON.stringify([
    { left: "join-12-in", fine: "Many" },
    { start: 30, end: 33, left: "rp1", check: "The speaker starts the line twice." },
    { start: 12, end: 15, changeId: graphicChange.id, spot: 0, check: "The inset hides the total." },
  ]));
  expect(reviewNotes().sort()).toEqual(["The inset hides the total.", "The speaker starts the line twice."]);
});

it("on Less, tells the reviewer which concerns the editor already kept without hiding new problems", () => {
  const { ctx } = app;
  ctx.repos.settings.update({ checkIn: "less" });
  const { task, graphicChange } = setupEditWithWatch("none");
  const edit = { changeId: graphicChange.id, spot: 0 };
  const check = "Did you want this card here?";
  flagEdit(ctx, projectId, task, { ...edit, check });
  const recheck = ctx.repos.changes.get(edit.changeId)!.flags![0]!.at;
  keepEdits(ctx, projectId, { threadId: task.id, edits: [{ ...edit, recheck }] });
  done(task, "Done");
  const review = checks()[0]!;
  const listed = watchReviewCheckContext(ctx, review).appliedEdits.find(e => e.changeId === edit.changeId);
  expect(listed).toMatchObject({ needsReview: false, keptChecks: [check] });
  done(review, JSON.stringify([{ ...edit, start: 12, end: 15, check: "The inset hides the total." }]));
  expect(reviewNotes()).toContain("The inset hides the total.");
});

it("on Less, a local review never forwards a finding outside the section the reviewer saw", () => {
  const { ctx } = app;
  ctx.repos.settings.update({ checkIn: "less" });
  setupEditWithWatch("none");
  const task = makeEdit();
  proposeChange(ctx, localUser(ctx), projectId, {
    taskId: task.id, intent: "requested", description: "Adjusted the chart", skipRender: true,
    ops: [{ op: "updateClip", clipId: "g1", patch: { opacity: 0.95 } }],
    timelineEdits: [{ label: "Chart", range: { start: 10, end: 20 } }],
  });
  const covered = { ...LEFT[1]!, start: 5, end: 30 };
  const outside = { ...LEFT[0]!, id: "outside", start: 45, end: 46, what: "Elsewhere" };
  leaveFindings(task, [covered, LEFT[0]!, outside]);
  done(task, "Done");
  const review = checks()[0]!;
  expect(watchReviewCheckContext(ctx, review).final!.closingCheckLeft).toEqual([covered, LEFT[0]]);
  done(review, JSON.stringify([{ left: LEFT[0]!.id, fine: "Many" }]));
  // No close playback, so the suspected clipped word still needs attention.
  expect(reviewNotes()).toEqual([LEFT[0]!.what]);
});

it.each(["balanced", "more"] as const)("keeps the existing closing-check fallback on %s", checkIn => {
  app.ctx.repos.settings.update({ checkIn });
  const { task } = setupEditWithWatch("none");
  leaveFindings(task, LEFT);
  done(task, "Done");
  done(checks()[0]!, "[]");
  expect(reviewNotes().sort()).toEqual(LEFT.map(l => l.what).sort());
});

it("hands the review what the closing check left, and flags what it reports or leaves unsaid", () => {
  const { task, graphicChange } = setupEditWithWatch("none");
  leaveFindings(task, LEFT);
  done(task, "Done");
  const [check] = checks();
  expect(watchReviewCheckContext(app.ctx, check!).final!.closingCheckLeft.map(l => l.id)).toEqual(["join-12-in", "rp1", "sil1"]);
  heard(check!, 35, 50);
  done(check!, JSON.stringify([
    { start: 11.6, end: 12.4, changeId: graphicChange.id, spot: 0, left: "join-12-in", check: "“Many” loses its start as the card comes in." },
    { left: "sil1", fine: "A pause while the chart builds on screen." },
  ]));
  // The reported one in the review's words, the one it left unsaid as the check said it, the cleared one not at all.
  expect(app.ctx.repos.changes.get(graphicChange.id)!.flags).toEqual([expect.objectContaining({ check: "“Many” loses its start as the card comes in." })]);
  const all = app.ctx.repos.changes.select("project_id = ?", [projectId]).flatMap(c => c.flags ?? []).map(f => f.check);
  const todos = head().markers.filter(m => m.kind === "todo").map(m => m.text);
  expect([...all, ...todos]).toEqual(expect.arrayContaining(["Plays twice: “we strongly support”"]));
  expect([...all, ...todos]).not.toEqual(expect.arrayContaining(["2.0 s with no words"]));
});

// The review heard a stretch of the edit as the viewer will (`edit_heard`, logged by its listens).
const heard = (check: Task, from: number, to: number) =>
  appendTaskEvent(app.ctx, app.ctx.repos.tasks.get(check.id)!, { type: "log", text: "", data: { kind: "edit_heard", confirmed: true, version: head().version, from, to } });

it("flags a closing-check finding the review cleared without hearing it close up", () => {
  const { task } = setupEditWithWatch("none");
  leaveFindings(task, LEFT.slice(1));
  done(task, "Done");
  const [check] = checks();
  // A minute of the edit heard at once, then the silence alone: the restart's clear doesn't count, the silence's does.
  heard(check!, 0, 60);
  heard(check!, 38, 44);
  done(check!, JSON.stringify([
    { left: "rp1", fine: "“we strongly support” plays once." },
    { left: "sil1", fine: "A pause while the chart builds on screen." },
  ]));
  const all = [...app.ctx.repos.changes.select("project_id = ?", [projectId]).flatMap(c => c.flags ?? []).map(f => f.check),
    ...head().markers.filter(m => m.kind === "todo").map(m => m.text)];
  expect(all).toContain("Plays twice: “we strongly support”");
  expect(all).not.toContain("2.0 s with no words");
});

it("clears a picture finding on a close watch, never on a listen alone", () => {
  const watched = (check: Task, from: number, to: number) =>
    appendTaskEvent(app.ctx, app.ctx.repos.tasks.get(check.id)!, { type: "log", text: "", data: { kind: "edit_watched", confirmed: true, watched: true, version: head().version, from, to } });
  const pictures: ClosingLeftover[] = [
    { id: "pic1", kind: "picture", start: 14, end: 15, what: "A picture shows for only a moment" },
    { id: "pic2", kind: "picture", start: 40, end: 41, what: "A recording leaves the picture while it still shows what it showed" },
  ];
  const { task } = setupEditWithWatch("none");
  leaveFindings(task, pictures);
  done(task, "Done");
  const [check] = checks();
  // The first is watched close up. The second is only heard: sound says nothing of a picture that flashes by.
  watched(check!, 10, 20);
  heard(check!, 36, 46);
  done(check!, JSON.stringify([
    { left: "pic1", fine: "The card holds for a full second and reads." },
    { left: "pic2", fine: "“and that is the whole story”" },
  ]));
  const all = [...app.ctx.repos.changes.select("project_id = ?", [projectId]).flatMap(c => c.flags ?? []).map(f => f.check),
    ...head().markers.filter(m => m.kind === "todo").map(m => m.text)];
  expect(all).toEqual(["A recording leaves the picture while it still shows what it showed"]);
});

it("hands the review each graphic it plays and where a hand-off asked for one the style doesn't have", () => {
  const { task } = setupEditWithWatch("none");
  createTask(app.ctx, {
    projectId, kind: "hand_off", agent: "gemini", instruction: "Build the cards. Use gfx_mb_split with Matt in the left 62% for the NSA advisory. Keep stats.",
    context: { checksTaskId: task.id }, createdBy: { type: "scarlet", name: "Scarlet" }, state: "done",
  });
  app.ctx.repos.projects.putMedia(projectId, { id: "screen", name: "screen.mov", path: "screen.mov", kind: "video", duration: 600, hasAudio: false }, "ready");
  done(task, "Done");
  const final = watchReviewCheckContext(app.ctx, checks()[0]!).final!;
  expect(final.graphics).toEqual([{ start: 10, end: 20, name: "card" }]);
  expect(final.askedOffStyle).toEqual([{ graphic: "gfx_mb_split", asked: ["Use gfx_mb_split with Matt in the left 62% for the NSA advisory."] }]);
  // A screen recording the edit doesn't play is still one whose outline the review reads.
  expect(final.recordings).toEqual(expect.arrayContaining([expect.objectContaining({ mediaId: "screen", plays: false }), expect.objectContaining({ mediaId: "cam", plays: true })]));
});

it("lists video B-roll overlays in scope for frame-level boundary review while skipping primary camera", () => {
  const { ctx } = app;
  const { task } = setupEditWithWatch("none");
  const user = localUser(ctx);
  ctx.repos.projects.putMedia(projectId, { id: "broll1", name: "demo_clip.mp4", path: "demo_clip.mp4", kind: "video", duration: 14, fps: 24000 / 1001, hasAudio: true }, "ready");
  proposeChange(ctx, user, projectId, {
    taskId: task.id, intent: "requested", description: "Add B-roll clip", skipRender: true,
    ops: [
      { op: "addTrack", track: { id: "v_broll", kind: "video", name: "B-roll", clips: [] } },
      { op: "addClip", trackId: "v_broll", clip: { id: "broll_1", kind: "media", mediaId: "broll1", sourceIn: 0, sourceOut: 10, timelineIn: 12, volume: 0 } },
      { op: "addClip", trackId: "v_broll", clip: { id: "cam_pip", kind: "media", mediaId: "cam", sourceIn: 22, sourceOut: 26, timelineIn: 22, volume: 0 } },
    ],
  });
  done(task, "Done");
  const final = watchReviewCheckContext(ctx, checks()[0]!).final!;
  expect(final.broll).toEqual([{ start: 12, end: 22, name: "demo_clip" }]);
});

it("flags what the closing check left when the review fails", () => {
  const { task } = setupEditWithWatch("none");
  leaveFindings(task, LEFT.slice(1, 2));
  done(task, "Done");
  app.ctx.db.transaction(() => completeTask(app.ctx, app.ctx.repos.tasks.get(checks()[0]!.id)!, { state: "failed", error: "Signed out" }), "immediate")();
  expect(app.ctx.repos.tasks.get(task.id)?.reviewPlayback?.status).toBe("unverified");
  const all = [...app.ctx.repos.changes.select("project_id = ?", [projectId]).flatMap(c => c.flags ?? []).map(f => f.check),
    ...head().markers.filter(m => m.kind === "todo").map(m => m.text)];
  expect(all).toContain("Plays twice: “we strongly support”");
});

it("starts final review when the last open proposal is rejected", () => {
  const { ctx } = app;
  const { task, watchedVersion } = setupEditWithWatch("none");
  const user = localUser(ctx);
  const options = [30, 50].map(start => proposeChange(ctx, user, projectId, {
    taskId: task.id, intent: "suggestion", description: "Tighten a pause", skipRender: true,
    ops: [{ op: "rippleDelete", start, end: start + 1 }],
  }).change);
  leaveFindings(task, LEFT.slice(0, 1));
  done(task, "Done");
  const reject = (change: Change) => ctx.db.transaction(() => rejectChange(ctx, user, change), "immediate")();
  reject(options[0]!);
  expect(checks()).toHaveLength(0);
  reject(options[1]!);
  expect(checks()).toEqual([expect.objectContaining({ context: expect.objectContaining({
    finalReview: true, version: watchedVersion, checksTaskId: task.id,
  }) })]);
  expect(watchReviewCheckContext(ctx, checks()[0]!).final!.closingCheckLeft).toEqual(LEFT.slice(0, 1));
});

it("reviews replies, skill selections and confirmed watch-throughs added after a restart", () => {
  const { ctx } = app;
  const { task, watchedVersion: version } = setupEditWithWatch("none");
  const skill = ctx.repos.skills.select("1=1", [], "name ASC").find(s => s.enabled)!;
  const resumed = createTask(ctx, { projectId, kind: "edit", agent: task.agent, instruction: "Continue",
    createdBy: task.createdBy, context: { ...task.context, skillIds: [skill.id] }, resumeRootId: task.id, state: "running" });
  saveTask(ctx, { ...ctx.repos.tasks.get(task.id)!, state: "failed", retryTaskId: resumed.id });
  const waiting = appendTaskEvent(ctx, resumed, { type: "question", text: "Which chart?" }).task;
  const answered = appendTaskEvent(ctx, waiting, { type: "answer", text: "Only the second one." }).task;
  saveTask(ctx, { ...answered, state: "running" });
  const watchCheck = { version, from: 10, to: 20, question: "What is on the card?" };
  const watch = createTask(ctx, { projectId, kind: "listen_check", agent: "gemini", instruction: "Check the card",
    context: { checksTaskId: resumed.id, watchCheck }, createdBy: task.createdBy, state: "running" });
  appendTaskEvent(ctx, watch, { type: "log", text: "", data: { kind: "helper_delivery", ...watchCheck, video: true, audio: true } });
  done(watch, "SEEN\nThe second chart is on screen.");
  done(resumed, "Done");
  const review = watchReviewCheckContext(ctx, checks()[0]!);
  expect(review.asked).toBe(task.instruction);
  expect(review.answers).toEqual([{ question: "Which chart?", answer: "Only the second one." }]);
  expect(review.watches.map(w => w.id)).toEqual([watch.id]);
  expect(review.final!.skills.map(s => s.name)).toContain(skill.name);
});

it("uses the latest closing check even when a resumed run cleared every finding", () => {
  const { ctx } = app;
  const { task, watchedVersion: version } = setupEditWithWatch("none");
  const resumed = createTask(ctx, { projectId, kind: "edit", agent: task.agent, instruction: task.instruction,
    createdBy: task.createdBy, context: task.context, resumeRootId: task.id, state: "running" });
  saveTask(ctx, { ...ctx.repos.tasks.get(task.id)!, state: "failed", retryTaskId: resumed.id,
    repeatAudit: { version, checkedAt: "2026-12-01T10:00:00.000Z", remaining: 1, returns: 0, left: LEFT.slice(0, 1) } });
  saveTask(ctx, { ...resumed, repeatAudit: { version, checkedAt: "2026-12-01T10:01:00.000Z", remaining: 0, returns: 0 } });
  done(resumed, "Done");
  expect(watchReviewCheckContext(ctx, checks()[0]!).final!.closingCheckLeft).toEqual([]);
});

it("reviews a pass that waited on the editor's calls once it goes in", () => {
  const { task } = setupEditWithWatch("none");
  const ts = new Date().toISOString();
  const pass = { id: "chg_pass", projectId, fromVersion: head().version, toVersion: head().version, description: "Dialogue pass",
    author: { type: "agent", name: "Codex" }, noteIds: [], timelineEdits: [], ranges: [], state: "ready", renders: [], taskId: task.id, createdAt: ts, updatedAt: ts };
  app.ctx.repos.changes.put(pass as unknown as Change);
  done(task, "Done");
  expect(checks()).toHaveLength(0);
  app.ctx.repos.changes.put({ ...app.ctx.repos.changes.get(pass.id)!, state: "approved" });
  reviewAppliedPass(app.ctx, { projectId, taskId: task.id });
  expect(checks()).toEqual([expect.objectContaining({ context: expect.objectContaining({ checksTaskId: task.id, finalReview: true }) })]);
});

it("ends a note longer than an edit's card holds at a word, and flags the rest of the review's findings with it", () => {
  const long = "The cut removes 'But quantum,' leaving the sentence starting abruptly on 'computers have always been something that's coming around the corner.'";
  expect(fitCheck(long)).toBe("The cut removes 'But quantum,' leaving the sentence starting abruptly on 'computers have always been something that's…");
  expect(fitCheck(long).length).toBeLessThanOrEqual(120);
  expect(fitCheck("  Plays twice:\n “we strongly” ")).toBe("Plays twice: “we strongly”");
});

it("gives a reviewer without playback the editor's answers and records an empty review as unverified", () => {
  const { task } = setupEditWithWatch("none");
  const { ctx } = app;
  const waiting = appendTaskEvent(ctx, ctx.repos.tasks.get(task.id)!, { type: "question", text: "Replace the introduction?" }).task;
  const answer = "Leave the opening alone. Only use the chart.";
  const queued = appendTaskEvent(ctx, waiting, { type: "answer", text: answer }).task;
  saveTask(ctx, { ...queued, state: "running" });
  done(task, "Made the chart.");
  const check = checks()[0]!;
  expect(check.agent).toBe("codex");
  const prompt = taskPrompt(ctx, check);
  expect(prompt.instruction).toContain(answer);
  expect(prompt.systemPrompt).toContain("timeline_join_audit");
  expect(prompt.systemPrompt).not.toMatch(/Hear every join|watch_video|source_audio|playback_confirm/);
  done(check, "[]");
  const all = [{ start: 0, end: 60 }];
  expect(ctx.repos.tasks.get(task.id)?.reviewPlayback).toEqual({ version: head().version, status: "unverified", unheard: all, unwatched: all });
  expect(head().markers).toHaveLength(0);
});

it.each([false, true])("distinguishes unverified picture and sound on the pinned edit (complete %s)", complete => {
  const { task } = setupEditWithWatch("none");
  done(task, "Done");
  const check = checks()[0]!;
  const version = head().version;
  const record = (data: Record<string, unknown>) => appendTaskEvent(app.ctx, check, { type: "log", text: "", data });
  record({ kind: "edit_heard", version, from: 0, to: 60 }); // Old delivery, never confirmed.
  record({ kind: "edit_heard", version: "wrong", confirmed: true, watched: true, from: 0, to: 60 });
  record({ kind: "edit_watched", version, confirmed: true, watched: true, from: 0, to: 25 });
  record({ kind: "edit_heard", version, confirmed: true, watched: true, from: 25, to: 60 });
  if (complete) heard(check, 0, 25);
  done(check, "[]");
  expect(app.ctx.repos.tasks.get(task.id)?.reviewPlayback).toEqual({
    version, status: complete ? "complete" : "partial", unheard: complete ? [] : [{ start: 0, end: 25 }], unwatched: [],
  });
});

it("honors disabled playback tools and records a review that never returned a readable result", () => {
  const { task } = setupEditWithWatch("none");
  done(task, "Done");
  const check = checks()[0]!;
  const reviewer = { ...check, agent: "gemini" as const, model: "gemini-4-neon" };
  expect(taskPrompt(app.ctx, reviewer).systemPrompt).toContain("watch_video");
  app.ctx.options.env!.SCARLET_AGENT_CAPS = JSON.stringify({ videoFiles: false, audioFiles: false, images: false });
  expect(taskPrompt(app.ctx, reviewer).systemPrompt).not.toMatch(/watch_video|source_audio|frame_contact_sheet_batch/);
  done(check, "invalid");
  expect(checks()).toHaveLength(2);
  done(checks()[1]!, "still invalid");
  expect(app.ctx.repos.tasks.get(task.id)?.reviewPlayback?.status).toBe("unverified");
});

function editScreenWithCuts(times: number[]) {
  const { ctx } = app;
  const task = makeEdit();
  ctx.repos.settings.update({ checkIn: "less" });
  ctx.repos.projects.putMedia(projectId, { id: "screen", name: "screen.mp4", path: "screen.mp4", kind: "video",
    width: 1920, height: 1080, duration: 90, hasAudio: true }, "ready");
  const cells = Buffer.alloc(64 * 36 / 8, 255).toString("base64");
  vi.spyOn(pictureCuts, "cachedPictureCuts").mockImplementation((_ctx, media) =>
    media.id === "screen" ? times.map(at => ({ at, share: 1, cells })) : undefined);
  proposeChange(ctx, localUser(ctx), projectId, {
    taskId: task.id, intent: "requested", description: "Add the screen recording", skipRender: true,
    ops: [{ op: "addClip", trackId: "v1", clip: { id: "screen-1", kind: "media", mediaId: "screen", sourceIn: 0, sourceOut: 60, timelineIn: 0 } }],
    timelineEdits: [{ label: "Screen recording", range: { start: 0, end: 60 } }],
  });
  done(task, "Done");
  return task;
}

it("on Less, a lost reviewer and its interrupted retry do not turn a recording's own changes into flags", () => {
  const { ctx } = app;
  const task = editScreenWithCuts(Array.from({ length: 75 }, (_, i) => [1 + i * 0.7, 1.1 + i * 0.7]).flat());
  const fail = (review: Task) => ctx.db.transaction(() => completeTask(ctx, review,
    { state: "failed", interrupted: true, error: "Worker lost" }), "immediate")();
  expect(watchReviewCheckContext(ctx, checks()[0]!).final!.closingCheckLeft).toHaveLength(75);
  fail(checks()[0]!);
  expect(checks()).toHaveLength(2);
  fail(checks()[1]!);
  expect(ctx.repos.tasks.get(task.id)?.reviewPlayback?.status).toBe("unverified");
  expect(reviewNotes()).toEqual([]);
});

it("on Less, a real flash inside a recording can be reported, and an edit that ends a beat late still gets a check", () => {
  editScreenWithCuts([1, 1.1, 4, 4.1, 59.9]);
  const review = checks()[0]!;
  const left = watchReviewCheckContext(app.ctx, review).final!.closingCheckLeft;
  expect(left.map(l => l.start)).toEqual([1, 4, 59.9]);
  done(review, JSON.stringify([{ left: left[0]!.id, start: 1, end: 1.1, check: "The recording flashes to a different window." }]));
  expect(reviewNotes().sort()).toEqual([left[2]!.what, "The recording flashes to a different window."].sort());
});

it.each(["volume", "split", "ripple"] as const)("on Less, a %s edit leaves an accepted flash settled while a new use still gets checked", kind => {
  const { ctx } = app;
  ctx.repos.settings.update({ checkIn: "less" });
  const { task } = setupEditWithWatch("none");
  ctx.repos.projects.putMedia(projectId, { id: "b", name: "shot.mp4", path: "shot.mp4", kind: "video",
    width: 1920, height: 1080, duration: 10, hasAudio: false, hasAlpha: false }, "ready");
  const add = (owner: Task, t: number) => proposeChange(ctx, localUser(ctx), projectId, {
    taskId: owner.id, intent: "requested", description: "Insert a shot", skipRender: true,
    ops: [{ op: "addClip", trackId: "v2", clip: { id: `b-${t}`, kind: "media", mediaId: "b", sourceIn: 0, sourceOut: 0.25, timelineIn: t, volume: 0 } }],
    timelineEdits: [{ label: "Insert", range: { start: t, end: t + 0.25 } }],
  }).change;
  const first = add(task, 25);
  done(task, "Done");
  done(checks()[0]!, "[]");
  const flag = ctx.repos.changes.get(first.id)!.flags![0]!;
  keepEdits(ctx, projectId, { threadId: task.id, edits: [{ changeId: first.id, spot: flag.spot, recheck: flag.at }] });
  const next = makeEdit();
  proposeChange(ctx, localUser(ctx), projectId, {
    taskId: next.id, intent: "requested", description: "Adjust the camera clip", skipRender: true,
    ops: kind === "volume" ? [{ op: "updateClip", clipId: "raw", patch: { volume: 0.5 } }]
      : kind === "split" ? [{ op: "splitClip", clipId: "raw", at: 23, newClipId: "tail" }]
        : [{ op: "rippleDelete", start: 22, end: 23 }],
    timelineEdits: [{ label: "Camera", range: { start: 0, end: 60 } }],
  });
  const second = add(next, 35);
  done(next, "Done");
  expect(watchReviewCheckContext(ctx, checks()[1]!).final!.closingCheckLeft).toHaveLength(2);
  done(checks()[1]!, "[]");
  expect(ctx.repos.changes.get(first.id)!.flags).toHaveLength(1);
  expect(ctx.repos.changes.get(second.id)!.flags).toHaveLength(1);
  expect(reviewNotes()).toHaveLength(2);
});

it.each(["balanced", "less"] as const)("preserves a measured quick scene switch on %s", checkIn => {
  app.ctx.repos.settings.update({ checkIn });
  const { ctx } = app;
  const { task } = setupEditWithWatch("none");
  const user = localUser(ctx);
  ctx.repos.projects.putMedia(projectId, { id: "b1", name: "b1.mp4", path: "b1.mp4", kind: "video", width: 1920, height: 1080, duration: 10, hasAudio: false, hasAlpha: false }, "ready");
  ctx.repos.projects.putMedia(projectId, { id: "b2", name: "b2.mp4", path: "b2.mp4", kind: "video", width: 1920, height: 1080, duration: 10, hasAudio: false, hasAlpha: false }, "ready");
  // Place two full-screen B-roll clips with a 0.25 s flash of camera between them (no dialogue_check_repeats called).
  proposeChange(ctx, user, projectId, {
    taskId: task.id, intent: "requested", description: "Add B-roll", skipRender: true,
    ops: [
      { op: "addTrack", track: { id: "v_broll", kind: "video", name: "B-roll", clips: [] } },
      { op: "addClip", trackId: "v_broll", clip: { id: "clip1", kind: "media", mediaId: "b1", sourceIn: 0, sourceOut: 5, timelineIn: 25, volume: 0 } },
      { op: "addClip", trackId: "v_broll", clip: { id: "clip2", kind: "media", mediaId: "b2", sourceIn: 0, sourceOut: 5, timelineIn: 30.25, volume: 0 } },
    ],
    timelineEdits: [{ label: "B-roll sequence", range: { start: 25, end: 35.25 } }],
  });
  if (checkIn === "less") {
    // A full page of earlier leads must never push a flash out of the review or its fallback.
    leaveFindings(task, Array.from({ length: CLOSING_LEFTOVERS_MOST }, (_, i) =>
      ({ ...LEFT[1]!, id: `rp-${i}`, start: i / 4, end: i / 4 + 2 })));
  }
  done(task, "Done");
  const [check] = checks();
  const final = watchReviewCheckContext(ctx, check!).final!;
  expect(final.closingCheckLeft).toHaveLength(checkIn === "less" ? CLOSING_LEFTOVERS_MOST : 1);
  expect(final.closingCheckLeft.at(-1)).toMatchObject({ kind: "picture", start: 30, end: 30.25, what: "A shot shows for only 0.25 s before switching" });
  // If the final review misses it and returns [], Scarlet still flags it for the editor.
  done(check!, "[]");
  const flagged = [...ctx.repos.changes.select("project_id = ?", [projectId]).flatMap(c => c.flags ?? []).map(f => f.check),
    ...head().markers.filter(m => m.kind === "todo").map(m => m.text)];
  expect(flagged).toEqual(["A shot shows for only 0.25 s before switching"]);
});

it("leaves a deliberate fast shot of half a second or more to the editing run's judgement", () => {
  const { ctx } = app;
  const { task } = setupEditWithWatch("none");
  const user = localUser(ctx);
  ctx.repos.projects.putMedia(projectId, { id: "b1", name: "b1.mp4", path: "b1.mp4", kind: "video", width: 1920, height: 1080, duration: 10, hasAudio: false, hasAlpha: false }, "ready");
  ctx.repos.projects.putMedia(projectId, { id: "b2", name: "b2.mp4", path: "b2.mp4", kind: "video", width: 1920, height: 1080, duration: 10, hasAudio: false, hasAlpha: false }, "ready");
  proposeChange(ctx, user, projectId, {
    taskId: task.id, intent: "requested", description: "Add a montage", skipRender: true,
    ops: [
      { op: "addTrack", track: { id: "v_broll", kind: "video", name: "B-roll", clips: [] } },
      { op: "addClip", trackId: "v_broll", clip: { id: "clip1", kind: "media", mediaId: "b1", sourceIn: 0, sourceOut: 0.5, timelineIn: 25, volume: 0 } },
      { op: "addClip", trackId: "v_broll", clip: { id: "clip2", kind: "media", mediaId: "b2", sourceIn: 0, sourceOut: 0.5, timelineIn: 25.5, volume: 0 } },
    ],
    timelineEdits: [{ label: "Montage", range: { start: 25, end: 26 } }],
  });
  done(task, "Done");
  expect(watchReviewCheckContext(ctx, checks()[0]!).final!.closingCheckLeft).toEqual([]);
});

it("on Less, keeping a flash in one use of the footage leaves another use open", () => {
  const { ctx } = app;
  ctx.repos.settings.update({ checkIn: "less" });
  const { task } = setupEditWithWatch("none");
  ctx.repos.projects.putMedia(projectId, { id: "b", name: "shot.mp4", path: "shot.mp4", kind: "video",
    width: 1920, height: 1080, duration: 10, hasAudio: false, hasAlpha: false }, "ready");
  proposeChange(ctx, localUser(ctx), projectId, {
    taskId: task.id, intent: "requested", description: "Add two short inserts", skipRender: true,
    ops: [25, 35].map(t => ({ op: "addClip" as const, trackId: "v2",
      clip: { id: `b-${t}`, kind: "media" as const, mediaId: "b", sourceIn: 0, sourceOut: 0.25, timelineIn: t, volume: 0 } })),
  });
  appendTaskEvent(ctx, ctx.repos.tasks.get(task.id)!, {
    type: "log", text: "", data: { kind: "repeat_kept", version: head().version, ids: ["picture-brief:b@0.1"] },
  });
  done(task, "Done");
  const review = checks()[0]!;
  expect(watchReviewCheckContext(ctx, review).final!.closingCheckLeft).toEqual([
    expect.objectContaining({ id: "picture-brief:b@0.1:2", start: 35 }),
  ]);
  done(review, "[]");
  expect(reviewNotes()).toHaveLength(1);
});

it("respects explicitly kept brief-picture ids during final review", () => {
  const { ctx } = app;
  const { task } = setupEditWithWatch("none");
  const user = localUser(ctx);
  ctx.repos.projects.putMedia(projectId, { id: "b1", name: "b1.mp4", path: "b1.mp4", kind: "video", width: 1920, height: 1080, duration: 10, hasAudio: false, hasAlpha: false }, "ready");
  ctx.repos.projects.putMedia(projectId, { id: "b2", name: "b2.mp4", path: "b2.mp4", kind: "video", width: 1920, height: 1080, duration: 10, hasAudio: false, hasAlpha: false }, "ready");
  proposeChange(ctx, user, projectId, {
    taskId: task.id, intent: "requested", description: "Add B-roll", skipRender: true,
    ops: [
      { op: "addTrack", track: { id: "v_broll", kind: "video", name: "B-roll", clips: [] } },
      { op: "addClip", trackId: "v_broll", clip: { id: "clip1", kind: "media", mediaId: "b1", sourceIn: 0, sourceOut: 5, timelineIn: 25, volume: 0 } },
      { op: "addClip", trackId: "v_broll", clip: { id: "clip2", kind: "media", mediaId: "b2", sourceIn: 0, sourceOut: 5, timelineIn: 30.25, volume: 0 } },
    ],
    timelineEdits: [{ label: "B-roll sequence", range: { start: 25, end: 35.25 } }],
  });
  appendTaskEvent(ctx, ctx.repos.tasks.get(task.id)!, {
    type: "log", text: "", data: { kind: "repeat_kept", version: head().version, ids: ["picture-brief:cam@30.1"] },
  });
  done(task, "Done");
  const [check] = checks();
  expect(watchReviewCheckContext(ctx, check!).final!.closingCheckLeft).toEqual([]);
});

it("yields outside the completion lock, then saves 21 findings without projecting their history twice", async () => {
  const { task, graphicChange } = setupEditWithWatch("none");
  done(task, "Added a chart.");
  const check = checks()[0]!;
  const { ctx } = app;
  const summary = JSON.stringify(Array.from({ length: 21 }, (_, i) => ({
    start: 12 + i / 10, end: 14 + i / 10, check: "Inspect detail " + i, changeId: graphicChange.id, spot: 0,
  })));
  // Let the edit's independent picture warm-up finish before measuring the check's own history.
  await new Promise(resolve => setImmediate(resolve));
  const get = ctx.repos.versions.get.bind(ctx.repos.versions);
  const pastReads: boolean[] = [];
  vi.spyOn(ctx.repos.versions, "get").mockImplementation((id, version) => {
    if (version === graphicChange.fromVersion) pastReads.push(ctx.db.inTransaction);
    return get(id, version);
  });
  let served = false;
  setImmediate(() => { served = !ctx.db.inTransaction && ctx.repos.tasks.get(check.id)?.state === "queued"; });
  const result = await app.app.request("/api/tasks/" + check.id + "/complete", {
    method: "POST", headers: { Authorization: "Bearer " + accessToken(ctx), "Content-Type": "application/json" },
    body: JSON.stringify({ state: "done", summary }),
  });
  expect(result.status).toBe(200);
  expect(served).toBe(true);
  expect(ctx.repos.changes.get(graphicChange.id)?.flags).toHaveLength(21);
  expect(pastReads).toEqual([false]);
});

it("discards a prepared review when edits are flagged on the same working version before commit", async () => {
  const { task, graphicChange } = setupEditWithWatch("none");
  done(task, "Added the chart.");
  const { ctx } = app;
  const prepared = await prepareWatchCompletion(ctx, checks()[0]!, "[]");
  expect(prepared).toBeDefined();
  expect(currentProjection(ctx, prepared)).toBe(prepared);
  flagEdit(ctx, projectId, task, { changeId: graphicChange.id, spot: 0, check: "Read the title." });
  expect(currentProjection(ctx, prepared)).toBeUndefined();
});
