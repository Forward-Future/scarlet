import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ATTEMPT_HEADER, FlagEditRequest, TASK_HEADER } from "@scarlet/shared";
import { createProject, type Project } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken, localUser } from "../auth.js";
import { scarletRenderAdapter } from "../render/scarletRender.js";
import { flagEdit, keepEdits, openFlagsOf, proposeChange, reviseStagedCut, saveCutAssessments, submitDialogueCuts } from "./changes.js";
import { createTask } from "./tasks.js";

let directory: string;
let workspace: ScarletApp;
let project: Project;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "scarlet-changes-test-"));
  workspace = createApp({ dataDir: directory, skillsSeedDir: join(directory, "empty-seed"), env: {}, log: () => {},
    render: { ...scarletRenderAdapter, async renderFullCached(p, _tl, _cache, file) { writeFileSync(file, JSON.stringify(p.settings)); } } });
  workspace.ctx.speakers.beside = false;
  project = workspace.ctx.repos.projects.insert(createProject("Test"));
});
afterEach(async () => {
  await workspace.ctx.close();
  rmSync(directory, { recursive: true, force: true });
});

it("reviews the exact pieces just saved without loading the proposal again during approval", () => {
  const { ctx } = workspace;
  ctx.repos.projects.putMedia(project.id, { id: "cam", name: "cam", path: "cam.mp4", kind: "video", duration: 30 }, "ready");
  const read = vi.spyOn(ctx.repos.versions, "get");
  const { change, timeline } = proposeChange(ctx, localUser(ctx), project.id, {
    description: "Keep both answers", autoApprove: true, ops: [
      { op: "addClip", trackId: "v1", clip: { id: "one", kind: "media", mediaId: "cam", timelineIn: 0, sourceIn: 0, sourceOut: 5 } },
      { op: "addClip", trackId: "v1", clip: { id: "two", kind: "media", mediaId: "cam", timelineIn: 5, sourceIn: 8, sourceOut: 12 } },
    ],
  });
  expect(change.appliedVersion).toBe(timeline.version);
  expect(change.leftOut?.joins).toEqual([{ at: 5, removed: { start: 5, end: 8 } }]);
  // The first lookup checks whether the version exists. Approval must not read its whole document back.
  expect(read.mock.calls.filter(([, version]) => version === timeline.version)).toHaveLength(1);
  read.mockRestore();
  expect(ctx.repos.versions.get(project.id, timeline.version)?.timeline).toEqual(timeline);
});

it("keeps review on the proposed pieces when approval also carries a newer edit forward", () => {
  const { ctx } = workspace;
  const user = localUser(ctx);
  ctx.repos.projects.putMedia(project.id, { id: "cam", name: "cam", path: "cam.mp4", kind: "video", duration: 30 }, "ready");
  const first = proposeChange(ctx, user, project.id, {
    description: "Open", autoApprove: true, ops: [
      { op: "addClip", trackId: "v1", clip: { id: "one", kind: "media", mediaId: "cam", timelineIn: 0, sourceIn: 0, sourceOut: 5 } },
    ],
  });
  proposeChange(ctx, user, project.id, { description: "Mark opening", autoApprove: true,
    ops: [{ op: "addMarker", marker: { id: "note", time: 1, text: "Opening" } }] });
  const { change, timeline } = proposeChange(ctx, user, project.id, {
    description: "Append second answer", autoApprove: true, fromVersion: first.timeline.version, ops: [
      { op: "addClip", trackId: "v1", clip: { id: "two", kind: "media", mediaId: "cam", timelineIn: 5, sourceIn: 8, sourceOut: 12 } },
    ],
  });
  expect(change.appliedVersion).not.toBe(change.toVersion);
  expect(timeline.markers).toMatchObject([{ id: "note" }]);
  expect(change.leftOut?.joins).toEqual([{ at: 5, removed: { start: 5, end: 8 } }]);
  expect(ctx.repos.versions.get(project.id, change.leftOut!.version!)!.timeline.markers).toEqual([]);
});

it("places an agent's later ripple removal on the footage it was written for, after an earlier one went onto whole frames", () => {
  const { ctx } = workspace;
  const task = createTask(ctx, { projectId: project.id, kind: "edit", agent: "codex", instruction: "Cut the stumbles", createdBy: { type: "human", name: "Editor" } });
  ctx.repos.projects.putMedia(project.id, { id: "mic", name: "mic", path: "mic.wav", kind: "audio", duration: 60, hasAudio: true }, "ready");
  proposeChange(ctx, localUser(ctx), project.id, { intent: "requested", taskId: task.id, description: "Assemble",
    ops: [{ op: "addClip", trackId: "a1", clip: { id: "raw", kind: "media", mediaId: "mic", timelineIn: 0, sourceIn: 0, sourceOut: 60 } }] });
  // At 30 fps the first removal is frames 301 to 360: 1.9667 s of the 2.010 s asked. The second was written on the edit
  // with 2.010 s out, so the footage it meant (22.01–23.01 s) now plays from 20.0433 s, and it goes inward onto frames from there.
  const cut = proposeChange(ctx, localUser(ctx), project.id, { intent: "requested", taskId: task.id, description: "Stumbles",
    ops: [{ op: "rippleDelete", start: 10.01, end: 12.02 }, { op: "rippleDelete", start: 20, end: 21 }] });
  expect(cut.change.ops).toEqual([{ op: "rippleDelete", start: 301 / 30, end: 12 }, { op: "rippleDelete", start: 602 / 30, end: 631 / 30 }]);
  // The footage after the second removal resumes at 23.0 s of the source, inside the 22.01–23.01 s asked, not before it.
  const clips = cut.timeline.tracks.find(t => t.id === "a1")!.clips;
  expect(clips.map(c => c.kind === "media" && c.sourceIn)).toEqual([0, 12, expect.closeTo(631 / 30 + (12 - 301 / 30), 9)]);

  // A second removal running to the end of the shortened timeline leaves no sub-frame tail stub.
  const tail = proposeChange(ctx, localUser(ctx), project.id, { intent: "requested", taskId: task.id, description: "Trim middle and tail",
    ops: [{ op: "rippleDelete", start: 2, end: 4 }, { op: "rippleDelete", start: 40, end: 56 }] });
  const tailClips = tail.timeline.tracks.find(t => t.id === "a1")!.clips;
  expect(tailClips.every(c => c.kind === "media" && (c.sourceOut - c.sourceIn) >= 1 / 30 - 1e-6)).toBe(true);
});

it("flags an edit once for a run, also when the run was resumed as a new attempt", async () => {
  const { ctx } = workspace;
  ctx.repos.projects.putMedia(project.id, { id: "mic", name: "mic", path: "mic.wav", kind: "audio", duration: 20, hasAudio: true }, "ready");
  const by = { type: "human" as const, name: "Editor" };
  const cutting = createTask(ctx, { projectId: project.id, kind: "edit", agent: "codex", instruction: "Assemble", createdBy: by });
  const made = proposeChange(ctx, localUser(ctx), project.id, { intent: "requested", taskId: cutting.id, description: "Assemble",
    ops: [{ op: "addClip", trackId: "a1", clip: { id: "raw", kind: "media", mediaId: "mic", timelineIn: 0, sourceIn: 0, sourceOut: 20 } }],
    timelineEdits: [{ label: "Open on the answer", range: { start: 0, end: 4 } }] }).change;
  expect(made.state).toBe("approved");
  const first = createTask(ctx, { projectId: project.id, kind: "edit", agent: "codex", instruction: "Check the music", createdBy: by });
  const resumed = createTask(ctx, { projectId: project.id, kind: "edit", agent: "codex", instruction: "Check the music", createdBy: by, resumeRootId: first.id });
  const body = { changeId: made.id, spot: 0, check: "The music swells over the answer" };
  flagEdit(ctx, project.id, first, body);
  flagEdit(ctx, project.id, resumed, body);
  expect(ctx.repos.changes.get(made.id)!.flags).toMatchObject([{ spot: 0, check: body.check, taskId: first.id }]);
  const range = { start: 12, end: 13 };
  const location = { version: made.toVersion, range };
  flagEdit(ctx, project.id, resumed, { ...body, range });
  flagEdit(ctx, project.id, resumed, { ...body, range });
  expect(ctx.repos.changes.get(made.id)!.flags).toMatchObject([{ spot: 0, check: body.check, taskId: first.id, location }]);
  // Another request that finds the same doubt flags it on its own.
  const other = createTask(ctx, { projectId: project.id, kind: "edit", agent: "codex", instruction: "Check the mix", createdBy: by });
  flagEdit(ctx, project.id, other, body);
  expect(ctx.repos.changes.get(made.id)!.flags).toHaveLength(2);
});

it("puts a doubt on a part of an edit saved in steps, and names the edit that replaced one since revised", () => {
  const { ctx } = workspace, user = localUser(ctx);
  ctx.repos.projects.putMedia(project.id, { id: "cam", name: "cam.mp4", path: "cam.mp4", kind: "video", duration: 90, hasAudio: true }, "ready");
  const task = createTask(ctx, { projectId: project.id, kind: "edit", agent: "codex", instruction: "Frame the demo", createdBy: { type: "human", name: "Editor" } });
  const clip = (id: string, at: number) => ({ op: "addClip" as const, trackId: "v1", clip: { id, kind: "media" as const, mediaId: "cam", timelineIn: at, sourceIn: at, sourceOut: at + 30 } });
  const save = (label: string, clipId: string, scale: number, range: { start: number; end: number }, more: object = {}, replaces?: { changeId: string; spot: number }) =>
    proposeChange(ctx, user, project.id, { intent: "requested", taskId: task.id, description: label, skipRender: true, ...more,
      ops: [{ op: "updateClip", clipId, patch: { transform: { scale } } }], timelineEdits: [{ label, range, ...(replaces && { replaces }) }] }).change;
  proposeChange(ctx, user, project.id, { intent: "requested", taskId: task.id, description: "Assemble", skipRender: true, ops: [clip("one", 0), clip("two", 30), clip("three", 60)] });
  const table = save("Frame the table", "one", 1.2, { start: 0, end: 30 }, { reviewGroup: "demo" }), chart = save("Frame the chart", "two", 1.3, { start: 30, end: 60 }, { reviewGroup: "demo" });
  const flag = (changeId: string, check: string) => flagEdit(ctx, project.id, task, FlagEditRequest.parse({ changeId, spot: 0, check, range: { start: 40, end: 42 } }));
  // The editor sees one edit, by both labels. The doubt stays on the part it is about, where the run can take it back.
  expect(flag(chart.id, "The number said isn't the one shown")).toMatchObject({ flagged: { changeId: chart.id, spot: 0, label: "Frame the table + Frame the chart", range: { start: 0, end: 60 } } });
  expect(ctx.repos.changes.get(chart.id)!.flags).toMatchObject([{ spot: 0, check: "The number said isn't the one shown", location: { range: { start: 40, end: 42 } } }]);
  expect(ctx.repos.changes.get(table.id)!.flags).toBeUndefined();
  expect(flagEdit(ctx, project.id, task, FlagEditRequest.parse({ changeId: chart.id, spot: 0, withdraw: true }))).toMatchObject({ withdrawn: 1 });
  // One Keep answers for the whole edit: what was raised about any part until then is settled, and a later doubt isn't.
  const asked = () => openFlagsOf(ctx, project.id, task).map(f => [f.changeId, f.check]);
  flag(table.id, "Is the total cropped?");
  flag(chart.id, "Is this the right number?");
  expect(asked()).toEqual([[table.id, "Is the total cropped?"], [chart.id, "Is this the right number?"]]);
  keepEdits(ctx, project.id, { threadId: task.id, edits: [{ changeId: chart.id, spot: 0, recheck: ctx.repos.changes.get(chart.id)!.flags!.at(-1)!.at }] });
  expect(asked()).toEqual([]);
  flag(table.id, "Is the header cropped?");
  expect(asked()).toEqual([[table.id, "Is the header cropped?"]]);

  const end = save("Frame the end", "three", 1.1, { start: 60, end: 90 }), closer = save("Frame the end closer", "three", 1.4, { start: 60, end: 90 }, {}, { changeId: end.id, spot: 0 });
  expect(() => flag(end.id, "Is this too close?")).toThrow(expect.objectContaining({ code: "not_found", message: expect.stringContaining(`It is now edit 0 of ${closer.id}, “Frame the end closer”`) }));
  expect([end, closer].map(change => ctx.repos.changes.get(change.id)!.flags)).toEqual([undefined, undefined]);
  expect(() => flag("chg_of_nobody", "Is this right?")).toThrow(/working cut not found$/);
});

it("puts a doubt about one of the cuts that meet at a join on the cut they are now", () => {
  const { ctx } = workspace, user = localUser(ctx);
  ctx.repos.projects.putMedia(project.id, { id: "cam", name: "cam.mp4", path: "cam.mp4", kind: "video", duration: 80, hasAudio: true }, "ready");
  const task = createTask(ctx, { projectId: project.id, kind: "edit", agent: "codex", instruction: "Cut the dead air", createdBy: { type: "human", name: "Editor" } });
  const base = proposeChange(ctx, user, project.id, { intent: "requested", taskId: task.id, description: "Assemble", skipRender: true,
    ops: [{ op: "addClip", trackId: "v1", clip: { id: "raw", kind: "media", mediaId: "cam", timelineIn: 0, sourceIn: 0, sourceOut: 80 } }] }).change.toVersion;
  const made = submitDialogueCuts(ctx, user, project.id, { fromVersion: base, taskId: task.id, description: "Cut the dead air", cuts: [
    { start: 40, end: 46, review: false, kind: "pause", summary: "Cut the wait", reason: "Nothing is said." },
    { start: 46, end: 50, review: false, kind: "retake", summary: "Cut the line about the plan", reason: "Said again later." },
    { start: 50, end: 60, review: false, kind: "pause", summary: "Cut the typing", reason: "Nothing is said." }] }).changes[0]!;
  const ask = (spot: number, check: string) => flagEdit(ctx, project.id, task, FlagEditRequest.parse({ changeId: made.id, spot, check }));
  const first = ask(1, "Is it fine to lose the line about the plan?");
  expect(first).toMatchObject({ flagged: { changeId: made.id, at: 40 } });
  const { spot } = (first as { flagged: { spot: number } }).flagged;
  expect(ask(2, "Is the typing worth seeing?")).toMatchObject({ flagged: { changeId: made.id, spot, at: 40 } });
  expect(openFlagsOf(ctx, project.id, task).map(f => [f.spot, f.check])).toEqual([[spot, "Is it fine to lose the line about the plan?"], [spot, "Is the typing worth seeing?"]]);
});

it("records a flag's playback range in the version it refers to", () => {
  const { ctx } = workspace;
  ctx.repos.projects.putMedia(project.id, { id: "mic", name: "mic", path: "mic.wav", kind: "audio", duration: 20, hasAudio: true }, "ready");
  const user = localUser(ctx);
  const task = createTask(ctx, { projectId: project.id, kind: "edit", agent: "codex", instruction: "Assemble", createdBy: { type: "human", name: "Editor" } });
  const made = proposeChange(ctx, user, project.id, { intent: "requested", taskId: task.id, description: "Assemble",
    ops: [{ op: "addClip", trackId: "a1", clip: { id: "raw", kind: "media", mediaId: "mic", timelineIn: 0, sourceIn: 0, sourceOut: 20 } }],
    timelineEdits: [{ label: "Open on the answer", range: { start: 0, end: 4 } }] }).change;
  const moved = proposeChange(ctx, user, project.id, { intent: "requested", taskId: task.id, description: "Tighten the pause",
    ops: [{ op: "rippleDelete", start: 5, end: 7 }] }).change;
  const historical = { check: "Check the mix later in the opening", range: { start: 12, end: 12 }, version: made.toVersion };
  expect(() => flagEdit(ctx, project.id, task, historical)).toThrow(expect.objectContaining({ code: "stale_flag_range" }));
  const named = FlagEditRequest.parse({ ...historical, changeId: made.id, spot: 0 });
  const result = flagEdit(ctx, project.id, task, named);
  expect(result).toMatchObject({ flagged: { changeId: made.id, spot: 0, range: { start: 0, end: 4 } }, version: moved.toVersion });
  expect(ctx.repos.changes.get(made.id)!.flags).toMatchObject([{ location: { version: made.toVersion, range: historical.range } }]);
  expect(() => flagEdit(ctx, project.id, task, { ...named, range: { start: 21, end: 21 } }))
    .toThrow(expect.objectContaining({ code: "invalid_flag_range" }));

  const range = { start: 1, end: 2 };
  const found = flagEdit(ctx, project.id, task, FlagEditRequest.parse({ check: "Check the first line", range }));
  expect(found.flagged).toMatchObject({ changeId: made.id, spot: 0 });
  expect(ctx.repos.changes.get(made.id)!.flags?.[1]?.location).toEqual({ version: moved.toVersion, range });
  expect(FlagEditRequest.safeParse({ check: "Check the mix", changeId: made.id, spot: 0, version: made.toVersion }).success).toBe(false);
});

it("keeps both warnings on one edit and maps each passage onto the current cut", async () => {
  const { ctx, app } = workspace;
  ctx.repos.projects.putMedia(project.id, { id: "chart", name: "Chart", path: "chart.mov", kind: "video", duration: 20 }, "ready");
  const user = localUser(ctx);
  const task = createTask(ctx, { projectId: project.id, kind: "edit", agent: "codex", instruction: "Show the chart",
    createdBy: { type: "human", name: "Editor" } });
  const change = proposeChange(ctx, user, project.id, { intent: "requested", taskId: task.id, description: "Show the chart", skipRender: true,
    ops: [{ op: "addClip", trackId: "v1", clip: { id: "chart", kind: "media", mediaId: "chart", timelineIn: 0, sourceIn: 0, sourceOut: 20 } }],
    timelineEdits: [{ label: "Show the chart", range: { start: 0, end: 20 } }] }).change;
  const ref = { changeId: change.id, spot: 0 };
  const startedAt = new Date().toISOString();
  ctx.repos.tasks.put({ ...ctx.repos.tasks.get(task.id)!, state: "running", startedAt });
  const headers = { Authorization: `Bearer ${accessToken(ctx)}`, "Content-Type": "application/json",
    [TASK_HEADER]: task.id, [ATTEMPT_HEADER]: startedAt };
  const path = `/api/projects/${project.id}`;
  const flag = async (check: string, start: number, end: number) => {
    const response = await app.request(path + "/edit-flags", { method: "POST", headers,
      body: JSON.stringify({ ...ref, taskId: task.id, check, version: change.toVersion, range: { start, end } }) });
    expect(response.status).toBe(201);
  };
  await flag("Recorded player timer", 2, 4);
  await flag("Desktop notification", 13, 15);
  await flag("Desktop notification", 13, 15);
  proposeChange(ctx, user, project.id, { intent: "requested", description: "Trim the opening", autoApprove: true, skipRender: true,
    ops: [{ op: "rippleDelete", start: 0.5, end: 1.5 }] });
  const list = await app.request(`${path}/threads/${task.id}/edits`, { headers });
  expect(list.status).toBe(200);
  const { edits } = await list.json();
  expect(edits).toEqual([expect.objectContaining({ ...ref, checks: [
    { check: "Recorded player timer", at: expect.any(String), reviewRange: { start: 1, end: 3 } },
    { check: "Desktop notification", at: expect.any(String), reviewRange: { start: 12, end: 14 } },
  ] })]);
  expect(openFlagsOf(ctx, project.id, task).map(f => f.check)).toEqual(["Recorded player timer", "Desktop notification"]);
  keepEdits(ctx, project.id, { threadId: task.id, edits: [{ ...ref, recheck: edits[0].recheck }] });
  expect(openFlagsOf(ctx, project.id, task)).toEqual([]);
  await flag("Desktop notification", 17, 18);
  expect(openFlagsOf(ctx, project.id, task)).toMatchObject([{ check: "Desktop notification", location: { version: change.toVersion, range: { start: 17, end: 18 } } }]);
  const reopened = await app.request(`${path}/threads/${task.id}/edits`, { headers });
  const [latest] = (await reopened.json()).edits;
  expect(latest.reviewRange).toEqual({ start: 16, end: 17 });
  expect(latest.checks).toBeUndefined();
});

it("projects only the named change's thread on edit-flags by changeId and preserves route behavior for revisions, elsewhere edits, errors, and ranges", async () => {
  const { ctx, app } = workspace;
  ctx.repos.projects.putMedia(project.id, { id: "mic", name: "mic", path: "mic.wav", kind: "audio", duration: 60, hasAudio: true }, "ready");
  const user = localUser(ctx);
  const by = { type: "human" as const, id: user.id, name: user.name };
  const token = accessToken(ctx);
  const runner = createTask(ctx, { projectId: project.id, kind: "edit", agent: "codex", instruction: "Audit edits", createdBy: by });
  const startedAt = new Date().toISOString();
  ctx.repos.tasks.put({ ...runner, state: "running", startedAt });

  const postFlag = (body: object) => app.request(`/api/projects/${project.id}/edit-flags`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      [TASK_HEADER]: runner.id,
      [ATTEMPT_HEADER]: startedAt,
    },
    body: JSON.stringify({ taskId: runner.id, ...body }),
  });

  // Thread 1: assemble + edit covering 0..10
  const t1 = createTask(ctx, { projectId: project.id, kind: "edit", agent: "codex", instruction: "Assemble intro", createdBy: by });
  const c1 = proposeChange(ctx, user, project.id, {
    intent: "requested", taskId: t1.id, description: "Assemble", skipRender: true,
    ops: [{ op: "addClip", trackId: "a1", clip: { id: "raw", kind: "media", mediaId: "mic", timelineIn: 0, sourceIn: 0, sourceOut: 60 } }],
    timelineEdits: [{ label: "Assemble intro", range: { start: 0, end: 10 } }],
  }).change;

  // Thread 2: unrelated edit + same-thread revision covering 2..8
  const t2 = createTask(ctx, { projectId: project.id, kind: "edit", agent: "codex", instruction: "Boost opening", createdBy: by });
  const c2 = proposeChange(ctx, user, project.id, {
    intent: "requested", taskId: t2.id, description: "Boost opening", skipRender: true,
    ops: [{ op: "updateClip", clipId: "raw", patch: { volume: 0.9 } }],
    timelineEdits: [{ label: "Boost opening", range: { start: 2, end: 8 } }],
  }).change;
  const t2Rev = createTask(ctx, { projectId: project.id, kind: "revise", agent: "codex", instruction: "Dial back boost", createdBy: by, context: { threadId: t2.id, changeId: c2.id } });
  const c2Rev = proposeChange(ctx, user, project.id, {
    intent: "requested", taskId: t2Rev.id, description: "Boost opening gently", skipRender: true,
    ops: [{ op: "updateClip", clipId: "raw", patch: { volume: 0.95 } }],
    timelineEdits: [{ label: "Boost opening gently", range: { start: 2, end: 8 }, replaces: { changeId: c2.id, spot: 0 } }],
  }).change;

  // Thread 3: edit flagged by runner (enters runner's `flagged` / elsewhere list) and revised from runner's thread
  const t3 = createTask(ctx, { projectId: project.id, kind: "edit", agent: "codex", instruction: "Lower hum", createdBy: by });
  const c3 = proposeChange(ctx, user, project.id, {
    intent: "requested", taskId: t3.id, description: "Lower hum", skipRender: true,
    ops: [{ op: "updateClip", clipId: "raw", patch: { volume: 0.85 } }],
    timelineEdits: [{ label: "Lower hum", range: { start: 20, end: 25 } }],
  }).change;
  expect((await postFlag({ changeId: c3.id, spot: 0, check: "Still hear hum" })).status).toBe(201);
  const t4Rev = createTask(ctx, { projectId: project.id, kind: "revise", agent: "codex", instruction: "Fix hum", createdBy: by, context: { threadId: runner.id, changeId: c3.id } });
  const c4Rev = proposeChange(ctx, user, project.id, {
    intent: "requested", taskId: t4Rev.id, description: "Lower hum more", skipRender: true,
    ops: [{ op: "updateClip", clipId: "raw", patch: { volume: 0.8 } }],
    timelineEdits: [{ label: "Lower hum more", range: { start: 20, end: 25 }, replaces: { changeId: c3.id, spot: 0 } }],
  }).change;

  // Thread 5: ready suggestion (not applied)
  const t5 = createTask(ctx, { projectId: project.id, kind: "edit", agent: "codex", instruction: "Offer alternative", createdBy: by });
  const cReady = proposeChange(ctx, user, project.id, {
    intent: "suggestion", taskId: t5.id, description: "Try quieter", skipRender: true,
    ops: [{ op: "updateClip", clipId: "raw", patch: { volume: 0.7 } }],
    timelineEdits: [{ label: "Try quieter", range: { start: 30, end: 35 } }],
  }).change;

  // Flagging c1 by changeId must not read versions belonging only to unrelated threads (c2, c2Rev, c3).
  const readSpy = vi.spyOn(ctx.repos.versions, "get");
  const byIdRes = await postFlag({ changeId: c1.id, spot: 0, check: "Check intro pacing" });
  expect(byIdRes.status).toBe(201);
  const byIdBody = await byIdRes.json();
  expect(byIdBody).toEqual({
    flagged: { changeId: c1.id, spot: 0, label: "Assemble intro", request: "Assemble intro", range: { start: 0, end: 10 } },
    version: c4Rev.toVersion,
  });
  const readVersions = readSpy.mock.calls.map(([, version]) => version);
  expect(readVersions).not.toContain(c2.toVersion);
  expect(readVersions).not.toContain(c2Rev.toVersion);
  expect(readVersions).not.toContain(c3.toVersion);
  readSpy.mockRestore();

  // Same-thread revision: old replaced changeId is not found; replacement resolves to the revised edit.
  const replacedOld = await postFlag({ changeId: c2.id, spot: 0, check: "Flag old" });
  expect(replacedOld.status).toBe(404);
  expect(await replacedOld.json()).toMatchObject({ error: { code: "not_found" } });
  const replacedNew = await postFlag({ changeId: c2Rev.id, spot: 0, check: "Flag revision" });
  expect(replacedNew.status).toBe(201);
  expect(await replacedNew.json()).toEqual({
    flagged: { changeId: c2Rev.id, spot: 0, label: "Boost opening gently", request: "Boost opening", range: { start: 2, end: 8 } },
    version: c4Rev.toVersion,
  });

  // Cross-thread revision: old replaced changeId is superseded (404), and its replacement resolves in the revising thread.
  const elsewhereOrig = await postFlag({ changeId: c3.id, spot: 0, check: "Flag orig again" });
  expect(elsewhereOrig.status).toBe(404);
  expect(await elsewhereOrig.json()).toMatchObject({ error: { code: "not_found" } });
  const elsewhereRev = await postFlag({ changeId: c4Rev.id, spot: 0, check: "Flag elsewhere rev" });
  expect(elsewhereRev.status).toBe(201);
  expect(await elsewhereRev.json()).toMatchObject({ flagged: { changeId: c4Rev.id, spot: 0, label: "Lower hum more", request: "Audit edits" } });

  // Missing, wrong spot, and staged changes return the same errors without scanning unrelated threads.
  const errReadSpy = vi.spyOn(ctx.repos.versions, "get");
  expect((await postFlag({ changeId: "chg_missing", spot: 0, check: "Missing" })).status).toBe(404);
  expect((await postFlag({ changeId: c1.id, spot: 9, check: "Wrong spot" })).status).toBe(404);
  const staged = await postFlag({ changeId: cReady.id, spot: 0, check: "Staged" });
  expect(staged.status).toBe(400);
  expect(await staged.json()).toMatchObject({ error: { code: "not_applied" } });
  const errReadVersions = errReadSpy.mock.calls.map(([, version]) => version);
  expect(errReadVersions).not.toContain(c2.toVersion);
  expect(errReadVersions).not.toContain(c2Rev.toVersion);
  expect(errReadVersions).not.toContain(c3.toVersion);
  errReadSpy.mockRestore();

  // A range away from the edit named is said, so a doubt about one line doesn't stand on another line's card.
  const away = await postFlag({ changeId: c2Rev.id, spot: 0, range: { start: 8.5, end: 9.5 }, check: "Flag away" });
  expect(away.status).toBe(201);
  expect((await away.json() as { playsElsewhere?: string }).playsElsewhere).toMatch(/^This edit plays 2\.00\u20138\.00 s, outside the range given\. .*withdraw it/);
  const beside = await postFlag({ changeId: c2Rev.id, spot: 0, range: { start: 7, end: 9 }, check: "Flag beside" });
  expect(await beside.json()).not.toHaveProperty("playsElsewhere");

  // Range form still projects across threads, picks the best overlap, and reports alsoThere.
  const byRange = await postFlag({ range: { start: 2, end: 8 }, check: "Check overlap by range" });
  expect(byRange.status).toBe(201);
  expect(await byRange.json()).toEqual({
    flagged: { changeId: c2Rev.id, spot: 0, label: "Boost opening gently", request: "Boost opening", range: { start: 2, end: 8 } },
    version: c4Rev.toVersion,
    alsoThere: [{ changeId: c1.id, spot: 0, label: "Assemble intro", request: "Assemble intro", range: { start: 0, end: 10 } }],
  });
});

it("refuses a timelineEdit that bundles disjoint changed stretches across untouched gaps, while allowing individual, contiguous, and single-clip edits", () => {
  const { ctx } = workspace;
  ctx.repos.projects.putMedia(project.id, { id: "cam", name: "cam.mp4", path: "cam.mp4", kind: "video", duration: 120, hasAudio: true }, "ready");
  const user = localUser(ctx);
  const task = createTask(ctx, { projectId: project.id, kind: "edit", agent: "codex", instruction: "Frame clips", createdBy: { type: "human", name: "Editor" } });
  proposeChange(ctx, user, project.id, {
    intent: "requested", taskId: task.id, description: "Assemble four clips", skipRender: true,
    ops: [
      { op: "addClip", trackId: "v1", clip: { id: "c1", kind: "media", mediaId: "cam", timelineIn: 0, sourceIn: 0, sourceOut: 10 } },
      { op: "addClip", trackId: "v1", clip: { id: "c2", kind: "media", mediaId: "cam", timelineIn: 10, sourceIn: 10, sourceOut: 40 } },
      { op: "addClip", trackId: "v1", clip: { id: "c3", kind: "media", mediaId: "cam", timelineIn: 40, sourceIn: 40, sourceOut: 50 } },
      { op: "addClip", trackId: "v1", clip: { id: "c4", kind: "media", mediaId: "cam", timelineIn: 50, sourceIn: 50, sourceOut: 60 } },
    ],
  });

  // Bundling two separate reframes (c1 at 0..10 and c3 at 40..50) across untouched c2 (10..40) into one spanning edit is rejected.
  const scatteredOps = [
    { op: "updateClip" as const, clipId: "c1", patch: { transform: { scale: 1.15 } } },
    { op: "updateClip" as const, clipId: "c3", patch: { transform: { scale: 1.15 } } },
  ];
  expect(() => proposeChange(ctx, user, project.id, {
    intent: "requested", taskId: task.id, description: "Punch in on two moments", skipRender: true,
    ops: scatteredOps,
    timelineEdits: [{ label: "Punch in on two moments", range: { start: 0, end: 50 } }],
  })).toThrow(expect.objectContaining({
    code: "spanning_edit_range",
    message: expect.stringMatching(/0\.00–10\.00 s.*40\.00–50\.00 s/),
  }));

  // Listing each separate stretch as its own timelineEdit succeeds.
  const separate = proposeChange(ctx, user, project.id, {
    intent: "requested", taskId: task.id, description: "Punch in on two moments", skipRender: true,
    ops: scatteredOps,
    timelineEdits: [
      { label: "Punch in on opening", range: { start: 0, end: 10 } },
      { label: "Punch in on reveal", range: { start: 40, end: 50 } },
    ],
  }).change;
  expect(separate.timelineEdits).toHaveLength(2);

  // A single clip with audioFadeIn + audioFadeOut (diff ranges only at start and end) is one touched clip, not a bundle.
  const faded = proposeChange(ctx, user, project.id, {
    intent: "requested", taskId: task.id, description: "Fade clip edges", skipRender: true,
    ops: [{ op: "updateClip", clipId: "c2", patch: { audioFadeIn: 0.2, audioFadeOut: 0.2 } }],
    timelineEdits: [{ label: "Soften clip edges", range: { start: 10, end: 40 } }],
  }).change;
  expect(faded.timelineEdits).toHaveLength(1);

  // Two adjacent/contiguous clips edited together (c3 40..50 and c4 50..60) share one continuous range and succeed.
  const contiguous = proposeChange(ctx, user, project.id, {
    intent: "requested", taskId: task.id, description: "Frame closing pair", skipRender: true,
    ops: [
      { op: "updateClip", clipId: "c3", patch: { transform: { scale: 1.1 } } },
      { op: "updateClip", clipId: "c4", patch: { transform: { scale: 1.1 } } },
    ],
    timelineEdits: [{ label: "Tighten closing pair", range: { start: 40, end: 60 } }],
  }).change;
  expect(contiguous.timelineEdits).toHaveLength(1);

  // Revising an existing edit via `replaces` is never blocked even if its ops touch separated spots.
  const revised = proposeChange(ctx, user, project.id, {
    intent: "requested", taskId: task.id, description: "Adjust opening and reveal", skipRender: true,
    ops: [
      { op: "updateClip", clipId: "c1", patch: { transform: { scale: 1.12 } } },
      { op: "updateClip", clipId: "c3", patch: { transform: { scale: 1.12 } } },
    ],
    timelineEdits: [{ label: "Adjust both punches", range: { start: 0, end: 50 }, replaces: { changeId: separate.id, spot: 0 } }],
  }).change;
  expect(revised.timelineEdits).toHaveLength(1);
});

it("refuses range-only edit flags that do not match an edit's time range, while naming broader overlapping edits and still allowing explicit changeId + spot", () => {
  const { ctx } = workspace;
  ctx.repos.projects.putMedia(project.id, { id: "cam", name: "cam.mp4", path: "cam.mp4", kind: "video", duration: 240, hasAudio: true }, "ready");
  const user = localUser(ctx);
  const by = { type: "human" as const, name: "Editor" };
  const task = createTask(ctx, { projectId: project.id, kind: "edit", agent: "codex", instruction: "Assemble", createdBy: by });
  const bed = proposeChange(ctx, user, project.id, {
    intent: "requested", taskId: task.id, description: "Assemble full take", skipRender: true,
    ops: [{ op: "addClip", trackId: "v1", clip: { id: "raw", kind: "media", mediaId: "cam", timelineIn: 0, sourceIn: 0, sourceOut: 240 } }],
    timelineEdits: [{ label: "Full-length music bed", range: { start: 0, end: 240 } }],
  }).change;
  const cut = proposeChange(ctx, user, project.id, {
    intent: "requested", taskId: task.id, description: "Cut stumble", skipRender: true,
    ops: [{ op: "rippleDelete", start: 100, end: 102 }],
  }).change;
  const local = proposeChange(ctx, user, project.id, {
    intent: "requested", taskId: task.id, description: "Trim quiet intro", skipRender: true,
    ops: [{ op: "updateClip", clipId: "raw", patch: { volume: 0.9 } }],
    timelineEdits: [{ label: "Local volume tweak", range: { start: 95, end: 115 } }],
  }).change;

  // A short range-only flag (50..55 s) inside a 240 s spanning edit (IoU ~ 0.02 < 0.2) refuses to hijack it and names the broader edit.
  expect(() => flagEdit(ctx, project.id, task, FlagEditRequest.parse({
    check: "Dialogue cut feels tight", range: { start: 50, end: 55 },
  }))).toThrow(expect.objectContaining({
    code: "no_edit_there",
    message: expect.stringMatching(new RegExp(`${bed.id}\\[0\\].*Full-length music bed.*Pass changeId and spot explicitly`)),
  }));

  // A point flag at 50 s inside the 240 s spanning edit (> 30 s) also refuses to hijack it.
  expect(() => flagEdit(ctx, project.id, task, FlagEditRequest.parse({
    check: "Check pause here", range: { start: 50, end: 50 },
  }))).toThrow(expect.objectContaining({ code: "no_edit_there" }));

  // A point flag at the cut (100 s) prefers the point cut over the overlapping 20 s local span edit.
  const atCut = flagEdit(ctx, project.id, task, FlagEditRequest.parse({
    check: "Check this join", range: { start: 100, end: 100 },
  }));
  expect(atCut.flagged).toMatchObject({ changeId: cut.id, spot: 0 });

  // A point flag at 108 s (away from the cut, inside the 20 s local edit <= 30 s) matches the local edit, not the 240 s bed.
  const atLocal = flagEdit(ctx, project.id, task, FlagEditRequest.parse({
    check: "Check local tweak", range: { start: 108, end: 108 },
  }));
  expect(atLocal.flagged).toMatchObject({ changeId: local.id, spot: 0 });

  // A short range flag (107..110 s, IoU 0.15 < 0.2) contained inside a local edit (<= 30 s) matches that local edit too.
  const shortInsideLocal = flagEdit(ctx, project.id, task, FlagEditRequest.parse({
    check: "Brief glitch inside the local edit", range: { start: 107, end: 110 },
  }));
  expect(shortInsideLocal.flagged).toMatchObject({ changeId: local.id, spot: 0 });

  // Flagging a short passage inside the 240 s edit still works when changeId and spot are passed explicitly.
  const explicit = flagEdit(ctx, project.id, task, FlagEditRequest.parse({
    changeId: bed.id, spot: 0, range: { start: 50, end: 55 }, check: "Bed feels loud here",
  }));
  expect(explicit.flagged).toMatchObject({ changeId: bed.id, spot: 0 });
});

it("flags standalone edits in their own mix and keeps them separate when its name is reused", async () => {
  const { ctx, app } = workspace;
  const headers = { Authorization: `Bearer ${accessToken(ctx)}`, "Content-Type": "application/json" };
  const path = `/api/projects/${project.id}/branches`;
  const createMix = (from: string | null) => app.request(path, { method: "POST", headers, body: JSON.stringify({
    name: "Other", from, expectedHead: ctx.repos.projects.header(project.id)!.head, expectedBranch: "main",
  }) });
  ctx.repos.projects.putMedia(project.id, { id: "cam", name: "camera", path: "cam.mp4", kind: "video", duration: 30 }, "ready");
  expect((await createMix(null)).status).toBe(200);
  const { change } = proposeChange(ctx, localUser(ctx), project.id, {
    autoApprove: true, description: "Assemble", skipRender: true,
    ops: [{ op: "addClip", trackId: "v1", clip: { id: "c", kind: "media", mediaId: "cam", timelineIn: 0, sourceIn: 0, sourceOut: 5 } }],
    timelineEdits: [{ label: "First shot", range: { start: 0, end: 5 } }],
  });
  const request = () => createTask(ctx, { projectId: project.id, kind: "edit", agent: "codex", instruction: "Check this",
    createdBy: { type: "human", name: "Editor" }, context: { branch: "Other", branchId: ctx.repos.projects.header(project.id)!.branchId } });
  const task = request();
  const body = FlagEditRequest.parse({ changeId: change.id, spot: 0, check: "Is this the right shot?" });
  // Populate the cache for a different view first.
  expect(ctx.repos.projects.threads(project.id, "main")).toHaveLength(0);
  expect(flagEdit(ctx, project.id, task, body)).toMatchObject({ flagged: { changeId: change.id, spot: 0 } });
  ctx.repos.tasks.put({ ...task, state: "done" });
  expect((await app.request(path + "/Other", { method: "DELETE", headers })).status).toBe(200);
  expect(() => flagEdit(ctx, project.id, task, body)).toThrow(/no longer exists/);
  expect((await createMix(change.toVersion)).status).toBe(200);
  expect(() => flagEdit(ctx, project.id, task, body)).toThrow(/replaced/);
  const replacement = request();
  expect(() => flagEdit(ctx, project.id, replacement, body)).toThrow(/working cut/);
});

it("scopes range-based edit_flag to the active version's threads so a short never flags main's ancestor edits", async () => {
  const { ctx, app } = workspace;
  ctx.repos.projects.putMedia(project.id, { id: "cam", name: "cam.mp4", path: "cam.mp4", kind: "video", duration: 600, hasAudio: true }, "ready");
  const user = localUser(ctx);
  const by = { type: "human" as const, id: user.id, name: user.name };
  const token = accessToken(ctx);

  // Main branch has a 10-minute video with an edit on 200..215 s.
  const mainTask = createTask(ctx, { projectId: project.id, kind: "edit", agent: "codex", instruction: "Edit main", createdBy: by, context: { branch: "main" } });
  const mainBase = proposeChange(ctx, user, project.id, {
    intent: "requested", taskId: mainTask.id, description: "Assemble main", skipRender: true,
    ops: [{ op: "addClip", trackId: "v1", clip: { id: "raw", kind: "media", mediaId: "cam", timelineIn: 0, sourceIn: 0, sourceOut: 600 } }],
    timelineEdits: [{ label: "Main edit on clip", range: { start: 200, end: 215 } }],
  }).change;

  // Spin off a vertical short branch from main's head.
  const switchRes = await app.request(`/api/projects/${project.id}/branches`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ name: "short 1", from: mainBase.toVersion, expectedHead: mainBase.toVersion, expectedBranch: "main", settings: { aspect: "9:16" } }),
  });
  expect(switchRes.status).toBe(200);

  // Build a 15 s short excerpt pulling 200..215 s from main.
  const shortTask = createTask(ctx, { projectId: project.id, kind: "edit", agent: "codex", instruction: "Build short", createdBy: by, context: { branch: "short 1" } });
  const shortChange = proposeChange(ctx, user, project.id, {
    intent: "requested", taskId: shortTask.id, description: "Build 15 s short", skipRender: true,
    timeline: {
      version: "draft",
      projectId: project.id,
      tracks: [
        { id: "v1", kind: "video", name: "Video", clips: [{ id: "s1", kind: "media", mediaId: "cam", timelineIn: 0, sourceIn: 200, sourceOut: 215, transform: { x: 0, y: 0, scale: 3.1, rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0 } }] },
        { id: "a1", kind: "audio", name: "Audio", clips: [] },
      ],
      markers: [],
    },
    timelineEdits: [{ label: "Short portrait framing", range: { start: 0, end: 15 } }],
  }).change;

  // Flagging 0..15 s by range on short 1 must hit short 1's own edit and never main's ancestor edit.
  const flagged = flagEdit(ctx, project.id, shortTask, FlagEditRequest.parse({
    check: "Check framing on short", range: { start: 0, end: 15 },
  }));
  expect("flagged" in flagged && flagged.flagged).toMatchObject({ changeId: shortChange.id, spot: 0, label: "Short portrait framing" });
  expect("alsoThere" in flagged ? flagged.alsoThere : undefined).toBeUndefined();
  expect(ctx.repos.changes.get(mainBase.id)?.flags).toBeUndefined();
});

it("snaps agent global rippleDelete slivers onto adjacent joins without touching wider gaps", () => {
  const { ctx } = workspace;
  const user = localUser(ctx);
  const task = createTask(ctx, { projectId: project.id, kind: "edit", agent: "codex", instruction: "Trim stumbles", createdBy: { type: "human", name: "Editor" } });
  ctx.repos.projects.putMedia(project.id, { id: "cam", name: "cam.mp4", path: "cam.mp4", kind: "video", duration: 60, hasAudio: true }, "ready");
  proposeChange(ctx, user, project.id, {
    intent: "requested", taskId: task.id, description: "Assemble", skipRender: true,
    ops: [{ op: "addClip", trackId: "v1", clip: { id: "raw", kind: "media", mediaId: "cam", timelineIn: 0, sourceIn: 0, sourceOut: 60 } }],
  });
  // First cut creates an existing join at 20 s (removing source 20..24 s).
  proposeChange(ctx, user, project.id, {
    intent: "requested", taskId: task.id, description: "First cut", skipRender: true,
    ops: [{ op: "rippleDelete", start: 20, end: 24 }],
  });
  // Second cut stops 2 frames (67 ms) short of that join at 20 s -> snaps cleanly to 20 s with no 2-frame clip left.
  const second = proposeChange(ctx, user, project.id, {
    intent: "requested", taskId: task.id, description: "Second cut beside join", skipRender: true,
    ops: [{ op: "rippleDelete", start: 16, end: 20 - 2 / 30 }],
  });
  expect(second.change.ops).toEqual([{ op: "rippleDelete", start: 16, end: 20 }]);
  const clipsAfter = second.timeline.tracks.find(t => t.id === "v1")!.clips;
  expect(clipsAfter).toHaveLength(2);
  expect(clipsAfter.map(c => c.kind === "media" && [c.sourceIn, c.sourceOut])).toEqual([[0, 16], [24, 60]]);

  // Two rippleDelete ops in the same call leaving 2 frames between them (reverse order) also close cleanly.
  const pair = proposeChange(ctx, user, project.id, {
    intent: "requested", taskId: task.id, description: "Two adjacent cuts", skipRender: true,
    ops: [
      { op: "rippleDelete", start: 10 + 2 / 30, end: 12 },
      { op: "rippleDelete", start: 8, end: 10 },
    ],
  });
  expect(pair.change.ops).toEqual([
    { op: "rippleDelete", start: 10 + 2 / 30, end: 12 },
    { op: "rippleDelete", start: 8, end: 10 + 2 / 30 },
  ]);
  const pairClips = pair.timeline.tracks.find(t => t.id === "v1")!.clips;
  expect(pairClips.every(c => c.kind === "media" && (c.sourceOut - c.sourceIn) >= 1)).toBe(true);
});

it("snaps agent reviseStagedCut slivers onto existing joins while leaving human direct drags intact", () => {
  const { ctx } = workspace;
  const user = localUser(ctx);
  const task = createTask(ctx, { projectId: project.id, kind: "edit", agent: "codex", instruction: "Clean up dialogue", createdBy: { type: "human", name: "Editor" } });
  ctx.repos.projects.putMedia(project.id, { id: "cam", name: "cam.mp4", path: "cam.mp4", kind: "video", duration: 60, hasAudio: true }, "ready");
  const base = proposeChange(ctx, user, project.id, {
    intent: "requested", taskId: task.id, description: "Assemble", skipRender: true,
    ops: [{ op: "addClip", trackId: "v1", clip: { id: "raw", kind: "media", mediaId: "cam", timelineIn: 0, sourceIn: 0, sourceOut: 60 } }],
  }).change.toVersion;
  // Apply an earlier cut leaving a join at 20 s (source 20..24 s removed), and stage a review cut at 14..18 s.
  const pass1 = submitDialogueCuts(ctx, user, project.id, {
    fromVersion: base, taskId: task.id, description: "First pass",
    cuts: [
      { start: 14, end: 18, review: true, kind: "retake", reason: "Optional callback." },
      { start: 20, end: 24, review: false, kind: "retake", reason: "False start." },
    ],
  });
  const staged = pass1.changes.find(c => c.intent === "suggestion")!;
  // Agent revises staged cut 0 to end 2 frames (67 ms) before the existing join at 20 s -> snaps cleanly to 20 s.
  const agentMoved = reviseStagedCut(ctx, user, staged, 0, {
    start: 15, end: 20 - 2 / 30, reason: "Tighten cleanly to the join.", taskId: task.id, author: { type: "agent", id: "codex", name: "Codex" },
  });
  expect(agentMoved.change.ops).toEqual([{ op: "rippleDelete", start: 15, end: 20 }]);

  // A direct human adjustment (no taskId, human author) stays at the exact frames requested.
  const humanMoved = reviseStagedCut(ctx, user, agentMoved.change, 0, {
    start: 15, end: 20 - 2 / 30, reason: "Manual trim.",
  });
  expect(humanMoved.change.ops).toEqual([{ op: "rippleDelete", start: 15, end: 20 - 2 / 30 }]);
});

it("moves only the edge of a staged cut that was asked to move, and leaves the other on its join between two frames or at the end of the video", () => {
  const { ctx } = workspace;
  const user = localUser(ctx);
  const task = createTask(ctx, { projectId: project.id, kind: "edit", agent: "codex", instruction: "Clean up dialogue", createdBy: { type: "human", name: "Editor" } });
  ctx.repos.projects.putMedia(project.id, { id: "cam", name: "cam.mp4", path: "cam.mp4", kind: "video", duration: 200, hasAudio: true }, "ready");
  // A first cut lays its pieces in milliseconds: a join at 10.012 s and an end at 120.017 s, each between two frames at 30 fps.
  const base = proposeChange(ctx, user, project.id, {
    intent: "requested", taskId: task.id, description: "First cut", skipRender: true,
    ops: [
      { op: "addClip", trackId: "v1", clip: { id: "a", kind: "media", mediaId: "cam", timelineIn: 0, sourceIn: 0, sourceOut: 10.012 } },
      { op: "addClip", trackId: "v1", clip: { id: "b", kind: "media", mediaId: "cam", timelineIn: 10.012, sourceIn: 20, sourceOut: 130.005 } },
    ],
  }).change.toVersion;
  const staged = submitDialogueCuts(ctx, user, project.id, {
    fromVersion: base, taskId: task.id, description: "Pass",
    cuts: [
      { start: 10.012, end: 14, review: true, kind: "retake", reason: "Leftover of a restart." },
      { start: 110, end: 118, review: true, kind: "retake", reason: "Said again." },
    ],
  }).changes.find(c => c.intent === "suggestion")!;
  expect(staged.ops).toEqual([{ op: "rippleDelete", start: 110, end: 118 }, { op: "rippleDelete", start: 10.012, end: 14 }]);

  // The editor drags the end alone. The start went to 10.0333 s, and 21 ms of the take before it played ahead of the cut.
  const drag = () => reviseStagedCut(ctx, user, staged, 0, { start: 10.012, end: 13.5, reason: "Manual trim." });
  const dragged = drag();
  expect(dragged.change.ops).toEqual([{ op: "rippleDelete", start: 110, end: 118 }, { op: "rippleDelete", start: 10.012, end: 13.5 }]);
  const pieces = ctx.repos.versions.get(project.id, dragged.change.toVersion)!.timeline.tracks[0]!.clips;
  expect(pieces.map(c => +(c.sourceOut - c.sourceIn).toFixed(3))).toEqual([10.012, 96.5, 2.017]);
  // Sent again when its answer was lost, it finds the save it made.
  expect(drag().change.id).toBe(dragged.change.id);

  // Dragged to the end of the video, the cut takes all of it: 17 ms of the raw recording was left as a last clip.
  const toEnd = reviseStagedCut(ctx, user, dragged.change, 1, { start: 110, end: 120.017, reason: "Nothing said after it." });
  expect(toEnd.change.ops).toEqual([{ op: "rippleDelete", start: 110, end: 120.017 }, { op: "rippleDelete", start: 10.012, end: 13.5 }]);
  // Then its start alone: the end it already has stays.
  const later = reviseStagedCut(ctx, user, toEnd.change, 1, { start: 111, end: 120.017, reason: "Keep the first word." });
  expect(later.change.ops?.[0]).toEqual({ op: "rippleDelete", start: 111, end: 120.017 });
  // An edge that is asked to move still goes onto a whole frame.
  const moved = reviseStagedCut(ctx, user, later.change, 0, { start: 10.05, end: 13.5, reason: "Leave the breath." });
  expect(moved.change.ops?.[1]).toEqual({ op: "rippleDelete", start: 302 / 30, end: 13.5 });
});

it("leaves an agent's revised cut on the join it met when the join is within 1 ms of a frame", () => {
  const { ctx } = workspace;
  const user = localUser(ctx);
  const task = createTask(ctx, { projectId: project.id, kind: "edit", agent: "codex", instruction: "Clean up dialogue", createdBy: { type: "human", name: "Editor" } });
  ctx.repos.projects.putMedia(project.id, { id: "cam", name: "cam.mp4", path: "cam.mp4", kind: "video", duration: 100, hasAudio: true }, "ready");
  const base = proposeChange(ctx, user, project.id, {
    intent: "requested", taskId: task.id, description: "First cut", skipRender: true,
    ops: [
      { op: "addClip", trackId: "v1", clip: { id: "a", kind: "media", mediaId: "cam", timelineIn: 0, sourceIn: 0, sourceOut: 10.0007 } },
      { op: "addClip", trackId: "v1", clip: { id: "b", kind: "media", mediaId: "cam", timelineIn: 10.0007, sourceIn: 50, sourceOut: 60 } },
    ],
  }).change.toVersion;
  const staged = submitDialogueCuts(ctx, user, project.id, {
    fromVersion: base, taskId: task.id, description: "Pass",
    cuts: [{ start: 7, end: 9, review: true, kind: "retake", reason: "Said again." }],
  }).changes.find(c => c.intent === "suggestion")!;
  // Put back on the frame after meeting the join, the end was 10.0 s and a 0.7 ms clip was left between them.
  const move = () => reviseStagedCut(ctx, user, staged, 0, { start: 8, end: 9.95, reason: "Take the whole repeat.", taskId: task.id, author: { type: "agent", id: "codex", name: "Codex" } });
  const revised = move();
  expect(revised.change.ops).toEqual([{ op: "rippleDelete", start: 8, end: 10.0007 }]);
  expect(ctx.repos.versions.get(project.id, revised.change.toVersion)!.timeline.tracks[0]!.clips).toHaveLength(2);
  expect(move().change.id).toBe(revised.change.id);
});

it("closes a 2-frame sliver between a new cut and a carried staged cut without merging protected calls", () => {
  const { ctx } = workspace;
  const user = localUser(ctx);
  const task = createTask(ctx, { projectId: project.id, kind: "edit", agent: "codex", instruction: "Clean up dialogue", createdBy: { type: "human", name: "Editor" } });
  ctx.repos.projects.putMedia(project.id, { id: "cam", name: "cam.mp4", path: "cam.mp4", kind: "video", duration: 60, hasAudio: true }, "ready");
  const base = proposeChange(ctx, user, project.id, {
    intent: "requested", taskId: task.id, description: "Assemble", skipRender: true,
    ops: [{ op: "addClip", trackId: "v1", clip: { id: "raw", kind: "media", mediaId: "cam", timelineIn: 0, sourceIn: 0, sourceOut: 60 } }],
  }).change.toVersion;
  // Part 1 stages two review calls at 10..12 s and 20..24 s and publishes them to the editor.
  const part1 = submitDialogueCuts(ctx, user, project.id, {
    fromVersion: base, taskId: task.id, description: "Part 1",
    cuts: [
      { start: 10, end: 12, review: true, kind: "retake", reason: "Call 1." },
      { start: 20, end: 24, review: true, kind: "retake", reason: "Call 2." },
    ],
  });
  const review1 = part1.changes[0]!;
  saveCutAssessments(ctx, review1, task, {
    fromVersion: review1.fromVersion, toVersion: review1.toVersion,
    assessments: [
      { index: 0, start: 10, end: 12, verdict: "ask", reason: "Check first retake." },
      { index: 1, start: 20, end: 24, verdict: "ask", reason: "Check second retake." },
    ],
  });
  // Part 2 submits an applied cut at 16..19.9333 (2 frames before carried protected call 2 at 20..24 s).
  // The applied cut extends 2 frames to meet 20 s without moving the protected call or merging the two calls.
  const part2 = submitDialogueCuts(ctx, user, project.id, {
    fromVersion: base, taskId: task.id, description: "Part 2",
    cuts: [{ start: 16, end: 20 - 2 / 30, review: false, kind: "pause", reason: "Tighten wait." }],
  });
  const applied = part2.changes.find(c => c.intent === "requested")!;
  const review2 = part2.changes.find(c => c.intent === "suggestion")!;
  expect(applied.ops).toEqual([{ op: "rippleDelete", start: 16, end: 20 }]);
  // After removing 16..20 s (4 s), call 2 starts right at 16 s — flush with the applied cut's join.
  expect(review2.ops).toEqual([
    { op: "rippleDelete", start: 16, end: 20 },
    { op: "rippleDelete", start: 10, end: 12 },
  ]);
});

it("leaves no sub-frame piece of a clip that starts or ends off the frame grid between it and a dialogue cut", () => {
  // A first cut began a clip at 2130.305 s of the recording, off the frame grid; the cut of the word at its head went
  // onto whole frames inward and began 9 ms into the clip, so a 9 ms scrap of "think" played between two cuts (2026-11-30).
  const { ctx } = workspace;
  const user = localUser(ctx);
  const task = createTask(ctx, { projectId: project.id, kind: "edit", agent: "codex", instruction: "Clean up dialogue", createdBy: { type: "human", name: "Editor" } });
  ctx.repos.projects.putMedia(project.id, { id: "cam", name: "cam.mp4", path: "cam.mp4", kind: "video", duration: 100, hasAudio: true }, "ready");
  // Joins at 10.02 s and 20.02 s, each 0.6 of a frame past a frame at 30 fps, where earlier cuts took footage out.
  const base = proposeChange(ctx, user, project.id, {
    intent: "requested", taskId: task.id, description: "First cut", skipRender: true,
    ops: [
      { op: "addClip", trackId: "v1", clip: { id: "a", kind: "media", mediaId: "cam", timelineIn: 0, sourceIn: 0, sourceOut: 10.02 } },
      { op: "addClip", trackId: "v1", clip: { id: "b", kind: "media", mediaId: "cam", timelineIn: 10.02, sourceIn: 50, sourceOut: 60 } },
      { op: "addClip", trackId: "v1", clip: { id: "c", kind: "media", mediaId: "cam", timelineIn: 20.02, sourceIn: 80, sourceOut: 100 } },
    ],
  }).change.toVersion;
  // The words at the head and the tail of clip b go. Inward onto frames alone, the cuts would start at 10.0333 s and end
  // at 20.0 s, and 13 ms and 20 ms of clip b would play beside the joins.
  const pass = submitDialogueCuts(ctx, user, project.id, {
    fromVersion: base, taskId: task.id, description: "Pass",
    cuts: [
      { start: 10.02, end: 11, review: false, kind: "retake", reason: "Leftover of a restart." },
      { start: 19, end: 20.02, review: false, kind: "retake", reason: "Leftover of a restart." },
    ],
  });
  const applied = pass.changes.find(c => c.intent === "requested")!;
  expect(applied.ops).toEqual([
    { op: "rippleDelete", start: 19, end: 20.02 },
    { op: "rippleDelete", start: 10.02, end: 11 },
  ]);
});

it("keeps a snapped dialogue cut on an off-grid join within 1 ms of a frame boundary", () => {
  // At 30 fps, frame 300 is 10.0 s. A join at 9.9994 s sits 0.6 ms off-frame (inside FRAME_SLACK); re-running
  // onFrame after snapping pulled the cut back onto 10.0 s and left a 0.6 ms sliver clip beside the join.
  const { ctx } = workspace;
  const user = localUser(ctx);
  const task = createTask(ctx, { projectId: project.id, kind: "edit", agent: "codex", instruction: "Clean up dialogue", createdBy: { type: "human", name: "Editor" } });
  ctx.repos.projects.putMedia(project.id, { id: "cam", name: "cam.mp4", path: "cam.mp4", kind: "video", duration: 100, hasAudio: true }, "ready");
  const base = proposeChange(ctx, user, project.id, {
    intent: "requested", taskId: task.id, description: "First cut", skipRender: true,
    ops: [
      { op: "addClip", trackId: "v1", clip: { id: "a", kind: "media", mediaId: "cam", timelineIn: 0, sourceIn: 0, sourceOut: 9.9994 } },
      { op: "addClip", trackId: "v1", clip: { id: "b", kind: "media", mediaId: "cam", timelineIn: 9.9994, sourceIn: 50, sourceOut: 60 } },
      { op: "addClip", trackId: "v1", clip: { id: "c", kind: "media", mediaId: "cam", timelineIn: 19.9994, sourceIn: 80, sourceOut: 100 } },
    ],
  }).change.toVersion;
  const pass = submitDialogueCuts(ctx, user, project.id, {
    fromVersion: base, taskId: task.id, description: "Pass",
    cuts: [{ start: 10.03, end: 11, review: false, kind: "retake", reason: "Cut restart at head of clip b." }],
  });
  const applied = pass.changes.find(c => c.intent === "requested")!;
  expect(applied.ops).toEqual([{ op: "rippleDelete", start: 9.9994, end: 11 }]);
  const after = ctx.repos.versions.get(project.id, applied.toVersion)!.timeline;
  expect(after.tracks[0]!.clips.map(c => +(c.sourceOut - c.sourceIn).toFixed(4))).toEqual([9.9994, 8.9994, 20]);
});

it("takes a whole piece out from join to join when its joins sit between two frames, given as they are or as they are printed", () => {
  const { ctx } = workspace;
  const user = localUser(ctx);
  const task = createTask(ctx, { projectId: project.id, kind: "edit", agent: "codex", instruction: "Take this part out", createdBy: { type: "human", name: "Editor" } });
  ctx.repos.projects.putMedia(project.id, { id: "cam", name: "cam.mp4", path: "cam.mp4", kind: "video", duration: 100, hasAudio: true }, "ready");
  const base = proposeChange(ctx, user, project.id, {
    intent: "requested", taskId: task.id, description: "First cut", skipRender: true,
    ops: [[0, 10.01996, 0], [50, 60.00008, 10.01996], [80, 100, 20.02004]].map(([sourceIn, sourceOut, timelineIn], i) =>
      ({ op: "addClip", trackId: "v1", clip: { id: `c${i}`, kind: "media", mediaId: "cam", timelineIn: timelineIn!, sourceIn: sourceIn!, sourceOut } })),
  }).change.toVersion;
  const whole = [{ op: "rippleDelete", start: expect.closeTo(10.01996, 9), end: expect.closeTo(20.02004, 9) }];
  const printed = { start: 10.02, end: 20.02 };
  // timeline_propose sends an edge it put on a join as that join, which used to be rounded off it again: 20 ms of the
  // piece stayed, and showed for a frame.
  for (const asked of [{ start: 10.01996, end: 20.02004 }, printed]) {
    const { change } = proposeChange(ctx, user, project.id, { intent: "suggestion", taskId: task.id, fromVersion: base, description: "Take it out", skipRender: true,
      ops: [{ op: "rippleDelete", ...asked }] });
    expect(change.ops).toEqual(whole);
  }
  // Dialogue cuts bring the range they were read in, which is printed a hair inside those joins too.
  const pass = submitDialogueCuts(ctx, user, project.id, { fromVersion: base, taskId: task.id, description: "Take it out", range: printed,
    cuts: [{ ...printed, review: false, kind: "coaching", reason: "Asked for." }] });
  expect(pass.changes.map(c => c.ops)).toEqual([whole]);
});

it("snaps B-roll sourceIn and sourceOut to the clip's own frame rate rather than the project frame grid", () => {
  // On a 29.97 fps timeline, 1.000 s is within 1 ms of project frame 30 (1.001 s).
  // Snapping a 24 fps B-roll clip's sourceOut to the project grid used to push 1.000 s up to 1.001 s,
  // crossing frame 24 and leaking a flash frame from the next scene.
  const { ctx } = workspace;
  const user = localUser(ctx);
  const ntsc = ctx.repos.projects.insert(createProject("NTSC", { fps: 30000 / 1001 }));
  const task = createTask(ctx, { projectId: ntsc.id, kind: "edit", agent: "custom", instruction: "Add B-roll", createdBy: { type: "human", name: "Editor" } });
  ctx.repos.projects.putMedia(ntsc.id, { id: "broll24", name: "broll24.mp4", path: "broll24.mp4", kind: "video", duration: 10, fps: 24, hasAudio: false }, "ready");
  const { timeline } = proposeChange(ctx, user, ntsc.id, {
    intent: "requested", taskId: task.id, description: "Add 24 fps B-roll", skipRender: true,
    ops: [
      { op: "addClip", trackId: "v1", clip: { id: "b1", kind: "media", mediaId: "broll24", timelineIn: 0, sourceIn: 0, sourceOut: 2 } },
      { op: "updateClip", clipId: "b1", patch: { sourceOut: 1 } },
    ],
  });
  const clip = timeline.tracks[0]!.clips[0]!;
  expect(clip.kind === "media" && clip.sourceOut).toBe(1);
});


