import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createProject, timelineFromKeepRanges, type Change, type Project } from "@scarlet/timeline";
import { ADD_MESSAGE, ATTEMPT_HEADER, TASK_HEADER } from "@scarlet/shared";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken, localUser } from "../auth.js";
import { proposeChange } from "../services/changes.js";
import { createTask } from "../services/tasks.js";
import { resolveTimeline, storeVersion } from "../services/timeline.js";

let directory: string;
let workspace: ScarletApp;
let project: Project;
let lines: string[];

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "scarlet-change-routes-test-"));
  const said: string[] = lines = [];
  workspace = createApp({ dataDir: directory, skillsSeedDir: join(directory, "empty-seed"), env: {}, log: line => said.push(line) });
  project = workspace.ctx.repos.projects.insert(createProject("Test"));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await workspace.ctx.close();
  rmSync(directory, { recursive: true, force: true });
});

/** `body` goes over the wire as given when it is a string, so a request can carry text that isn't JSON. */
function api(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  return workspace.app.request("/api" + path, { method, body: typeof body === "string" ? body : JSON.stringify(body),
    headers: { Authorization: `Bearer ${accessToken(workspace.ctx)}`, ...(body !== undefined && { "Content-Type": "application/json" }), ...headers } });
}
const marker = [{ op: "addMarker", marker: { id: "marker", time: 0, text: "Start" } }];

it("logs committed call choices and schedule changes without repeating saved decisions or logging their prose", async () => {
  const { ctx } = workspace;
  const task = createTask(ctx, { projectId: project.id, kind: "edit", agent: "codex", instruction: "/first-cut-dialogue", createdBy: { type: "human", name: "Editor" } });
  const startedAt = new Date().toISOString();
  ctx.repos.tasks.put({ ...task, state: "running", startedAt });
  ctx.repos.projects.putMedia(project.id, { id: "mic", name: "Mic", path: "mic.wav", kind: "audio", duration: 20, hasAudio: true }, "ready");
  const base = proposeChange(ctx, localUser(ctx), project.id, { intent: "requested", taskId: task.id, description: "Assemble",
    ops: [{ op: "addClip", trackId: "a1", clip: { id: "raw", kind: "media", mediaId: "mic", timelineIn: 0, sourceIn: 0, sourceOut: 20 } }] }).change.toVersion;
  const staged = await api("POST", `/projects/${project.id}/dialogue-cuts`, { taskId: task.id, fromVersion: base, description: "Pass",
    cuts: [{ start: 10, end: 11, review: true, reason: "Private reason" }, { start: 14, end: 15, review: true, reason: "Other reason" }] },
    { [TASK_HEADER]: task.id, [ATTEMPT_HEADER]: startedAt });
  expect(staged.status, await staged.clone().text()).toBe(201);
  const { changes: [change] } = await staged.json() as { changes: Change[] };
  const choose = (choices: { index: number; choice: "cut" | "keep" }[], applyWhenDone: boolean) => api("PUT", `/changes/${change!.id}/cut-choices`, {
    fromVersion: change!.fromVersion, toVersion: change!.toVersion, choices, applyWhenDone,
  });
  const choices = [{ index: 0, choice: "cut" }, { index: 1, choice: "keep" }] as const;
  lines.length = 0;
  expect((await choose([...choices], true)).status).toBe(200);
  expect((await choose([...choices], true)).status).toBe(200);
  expect((await choose([choices[1]], false)).status).toBe(200);
  const target = `change=${change!.id} project=${project.id} task=${task.id}`;
  expect(lines.filter(line => line.startsWith("[review] choices") || line.startsWith("[review] schedule"))).toEqual([
    `[review] choices ${target} approved=1 approvedCuts=[0] skipped=1 skippedCuts=[1] cleared=0 clearedCuts=[]`,
    `[review] schedule ${target} outcome=set reason=editor`,
    `[review] choices ${target} approved=0 approvedCuts=[] skipped=0 skippedCuts=[] cleared=1 clearedCuts=[0]`,
    `[review] schedule ${target} outcome=cleared reason=editor`,
  ]);
  expect(lines.join("\n")).not.toContain("Private reason");
  // What the editor's own presses are refused with reads as the chat does: pass, calls, the video.
  const refused = async (response: Promise<Response>) => { const r = await response; return [r.status, (await r.json()).error.message]; };
  expect(await refused(api("PUT", `/changes/${change!.id}/cut-choices`, { fromVersion: "ver_gone", toVersion: change!.toVersion, choices: [...choices] })))
    .toEqual([409, "This pass isn’t waiting on your calls any more."]);
  expect(await refused(api("POST", `/changes/${change!.id}/cut-review?view=draft`, { restoredCuts: [0], ontoVersion: "ver_gone" })))
    .toEqual([409, "The video changed while this cut was open. Open it again."]);
});

it("lists a hand-off's doubt about an applied edit under the request it works for", async () => {
  const { ctx } = workspace;
  ctx.repos.projects.putMedia(project.id, { id: "camera", name: "Interview", kind: "video", path: "camera.mov" }, "ready");
  const base = storeVersion(ctx, project.id, timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 120 }]), { parent: null });
  ctx.repos.projects.update(project.id, { head: base.version });
  const by = { type: "human", name: "Editor" } as const;
  const startedAt = new Date().toISOString();
  const request = createTask(ctx, { projectId: project.id, kind: "edit", agent: "claude", instruction: "Tighten the pauses", createdBy: by });
  ctx.repos.tasks.put({ ...request, state: "running", startedAt });
  const cutting = createTask(ctx, { projectId: project.id, kind: "hand_off", agent: "gemini", model: "gemini-3-pro", instruction: "Cut the long pauses",
    context: { threadId: request.context.threadId, checksTaskId: request.id, handOff: { typeId: "cutting", name: "Cutting", brief: "Cut the long pauses" } }, createdBy: by });
  ctx.repos.tasks.put({ ...cutting, state: "running", startedAt });
  const asCutting = { [TASK_HEADER]: cutting.id, [ATTEMPT_HEADER]: startedAt };
  const saved = await api("POST", `/projects/${project.id}/changes`, { intent: "requested", description: "Cut the pause", skipRender: true,
    ops: [{ op: "rippleDelete", start: 10, end: 12 }] }, asCutting);
  expect(saved.status, await saved.clone().text()).toBe(201);
  const { change } = await saved.json() as { change: Change };
  expect(change).toMatchObject({ state: "approved", taskId: request.id, handedOff: { taskId: cutting.id } });
  const flagged = await api("POST", `/projects/${project.id}/edit-flags`, { check: "Listen to the join", changeId: change.id, spot: 0 }, asCutting);
  expect(flagged.status, await flagged.clone().text()).toBe(201);
  // The request's thread is where the editor looks, so its list of edits carries the doubt.
  const listed = await api("GET", `/projects/${project.id}/threads/${request.context.threadId ?? request.id}/edits`);
  const { edits } = await listed.json() as { edits: Array<{ changeId: string; check?: string }> };
  expect(edits).toEqual([expect.objectContaining({ changeId: change.id, check: "Listen to the join" })]);
});

it("refuses to apply an edit that was rejected in words the editor reads, not the engine's states", async () => {
  const { change } = await (await api("POST", `/projects/${project.id}/changes`, { description: "Add label", ops: marker })).json();
  expect((await api("POST", `/changes/${change.id}/reject`, {})).status).toBe(200);
  const refused = await api("POST", `/changes/${change.id}/approve`);
  expect([refused.status, (await refused.json()).error]).toEqual([409, { code: "invalid_state", message: "This edit was already rejected." }]);
});

it("refuses to reject, reopen or call an edit from a window left open on a project that is in Trash", async () => {
  const { ctx } = workspace;
  const { change } = await (await api("POST", `/projects/${project.id}/changes`, { description: "Add label", ops: marker })).json() as { change: Change };
  // The project was moved to another computer, which decides its edits from then on.
  expect((await api("DELETE", `/projects/${project.id}`)).status).toBe(200);
  const gone = { code: "not_found", message: `project ${project.id} not found` };
  const refused = async (response: Promise<Response>) => { const r = await response; return [r.status, (await r.json()).error]; };
  expect(await refused(api("POST", `/changes/${change.id}/reject`, {}))).toEqual([404, gone]);
  expect(await refused(api("PUT", `/changes/${change.id}/cut-choices`, { fromVersion: change.fromVersion, toVersion: change.toVersion, choices: [] }))).toEqual([404, gone]);
  expect(ctx.repos.changes.get(change.id)?.state).toBe("ready");
  ctx.repos.projects.restore(project.id);
  expect((await api("POST", `/changes/${change.id}/reject`, {})).status).toBe(200);
  ctx.repos.projects.softDelete(project.id);
  expect(await refused(api("POST", `/changes/${change.id}/reopen`))).toEqual([404, gone]);
  expect(ctx.repos.changes.get(change.id)?.state).toBe("rejected");
});

/** A reframe in four places: too large to check for separable spots while it is proposed, so the engine's worker does. */
function fourPlaces() {
  const { ctx } = workspace;
  ctx.repos.projects.putMedia(project.id, { id: "camera", name: "Camera", kind: "video", path: "camera.mov" }, "ready");
  const tl = timelineFromKeepRanges(project.id, "camera", Array.from({ length: 80 }, (_, i) => ({ start: i, end: i + 1 })));
  const { version } = storeVersion(ctx, project.id, tl, { parent: null });
  ctx.repos.projects.update(project.id, { head: version });
  return { description: "Reframe four regions", skipRender: true,
    ops: [2, 12, 22, 32].map(i => ({ op: "updateClip", clipId: tl.tracks[0]!.clips[i]!.id, patch: { transform: { scale: 0.8 } } })) };
}

it("answers an approval whose body isn't JSON with 400, and approves with no body at all", async () => {
  const { change } = await (await api("POST", `/projects/${project.id}/changes`, { description: "Add label", ops: marker })).json();
  const garbled = await api("POST", `/changes/${change.id}/approve`, "{\"spots\": [0");
  expect(garbled.status).toBe(400);
  expect((await garbled.json()).error).toEqual({ code: "bad_json", message: "request body is not valid JSON" });
  expect(workspace.ctx.repos.changes.get(change.id)?.state).toBe("ready");
  expect(lines.filter(line => line.startsWith("[error]"))).toEqual([]);

  const both = await api("POST", `/changes/${change.id}/approve`, { spots: [0], restoredCuts: [0] });
  expect(both.status).toBe(400);
  expect((await both.json()).error.code).toBe("validation_error");

  const approved = await api("POST", `/changes/${change.id}/approve`);
  expect(approved.status).toBe(200);
  expect((await approved.json()).outcome).toBe("applied");
});

it("returns a proposal that was saved even when its spots can't be checked", async () => {
  const { ctx } = workspace;
  const check = vi.spyOn(ctx.spotChecks, "get").mockRejectedValue(new Error("the worker exited with code 1"));
  const proposed = await api("POST", `/projects/${project.id}/changes`, fourPlaces());
  // The proposal is committed before its spots are checked. A 500 here made an agent propose it a second time.
  expect(proposed.status).toBe(201);
  const { change } = await proposed.json() as { change: Change };
  expect(change).toMatchObject({ description: "Reframe four regions", state: "ready" });
  expect(change.ranges).toHaveLength(4);
  expect(ctx.repos.changes.select("project_id = ?", [project.id]).map(c => c.id)).toEqual([change.id]);
  expect(lines.filter(line => line.startsWith("[review]"))).toEqual([`[review] Could not check spots for ${change.id}: Error: the worker exited with code 1`]);

  // Reading it back gives the edit and its diff, without the spots, each time the check fails.
  lines.length = 0;
  const read = await api("GET", `/changes/${change.id}`);
  expect(read.status).toBe(200);
  const body = await read.json();
  expect(body.change).toMatchObject({ id: change.id, state: "ready" });
  expect(body.change.spotAssignment).toBeUndefined();
  expect(body.diff.spots).toHaveLength(4);
  expect(lines.filter(line => !line.startsWith("[http]"))).toEqual([`[review] Could not check spots for ${change.id}: Error: the worker exited with code 1`]);

  // Once the check works, the same read saves which spots can be approved on their own.
  check.mockRestore();
  expect((await (await api("GET", `/changes/${change.id}`)).json()).change.spotAssignment).toEqual({ fps: 30, owners: [0, 1, 2, 3] });
});

it("rejects unchanged content while accepting a rename on the same footage", async () => {
  const path = `/projects/${project.id}/changes`;
  const { timeline } = await (await api("GET", `/projects/${project.id}/timeline`)).json();
  const unchanged = await api("POST", path, { timeline: { ...timeline, version: "draft", parent: null }, description: "Same edit" });
  expect((await unchanged.json()).error.code).toBe("no_change");
  const renamed = await api("POST", path, { timeline: { ...timeline, name: "Interview" }, description: "Rename" });
  expect((await renamed.json()).timeline.name).toBe("Interview");
});

it("lists each to-do of a save that named no edits as an edit of its own", async () => {
  const { ctx } = workspace;
  const task = createTask(ctx, { projectId: project.id, kind: "edit", agent: "claude", instruction: "give me a list of b-roll and where", createdBy: { type: "human", name: "Editor" } });
  const startedAt = new Date().toISOString();
  ctx.repos.tasks.put({ ...task, state: "running", startedAt });
  ctx.repos.projects.putMedia(project.id, { id: "mic", name: "Mic", path: "mic.wav", kind: "audio", duration: 20, hasAudio: true }, "ready");
  proposeChange(ctx, localUser(ctx), project.id, { autoApprove: true, description: "Assemble",
    ops: [{ op: "addClip", trackId: "a1", clip: { id: "raw", kind: "media", mediaId: "mic", timelineIn: 0, sourceIn: 0, sourceOut: 20 } }] });
  const long = "B-roll on \"what happens when humans can't understand math anymore\": " + "the post that says no human understands it yet ".repeat(5);
  const saved = await api("POST", `/projects/${project.id}/changes?summary=true`, { taskId: task.id, intent: "requested", description: "Left B-roll picks as To dos", skipRender: true,
    ops: [{ op: "addMarker", marker: { id: "b1", time: 4, kind: "todo", text: "B-roll: the Clay Millennium Problems page." } },
      { op: "addMarker", marker: { id: "b2", time: 12, kind: "todo", text: long } }] }, { [TASK_HEADER]: task.id, [ATTEMPT_HEADER]: startedAt });
  expect(saved.status, await saved.clone().text()).toBe(201);

  const { edits } = await (await api("GET", `/projects/${project.id}/threads/${task.id}/edits`)).json() as
    { edits: Array<{ label: string; marker?: boolean; check?: string; todo?: string; at?: number }> };
  expect(edits.map(e => e.at)).toEqual([4, 12]);
  expect(edits[0]).toMatchObject({ label: "B-roll: the Clay Millennium Problems page.", marker: true, todo: "B-roll: the Clay Millennium Problems page.", check: "B-roll: the Clay Millennium Problems page." });
  expect(edits[1]!.label).toBe("B-roll on \"what happens when humans can't understand math anymore\"…");
  expect(edits[1]!.label.endsWith("…")).toBe(true);
  expect(edits[1]).toMatchObject({ marker: true, todo: long.trim() });

  // One name for the lot is still a row a to-do: Scarlet's name stays only where it named one to-do alone.
  const again = await api("POST", `/projects/${project.id}/changes?summary=true`, { taskId: task.id, intent: "requested", description: "Left more To dos", skipRender: true,
    ops: [{ op: "addMarker", marker: { id: "b3", time: 6, kind: "todo", text: "Graphic: primes on a number line." } },
      { op: "addMarker", marker: { id: "b4", time: 15, kind: "todo", text: "B-roll: the Move 37 clip." } },
      { op: "addMarker", marker: { id: "b5", time: 18, kind: "todo", text: "B-roll: the Lean repo, scrolling." } }],
    timelineEdits: [{ label: "B-roll plan", range: { start: 14, end: 19 } }, { label: "Primes graphic", range: { start: 6, end: 6 } }] }, { [TASK_HEADER]: task.id, [ATTEMPT_HEADER]: startedAt });
  expect(again.status, await again.clone().text()).toBe(201);
  const all = (await (await api("GET", `/projects/${project.id}/threads/${task.id}/edits`)).json() as { edits: Array<{ label: string; at?: number }> }).edits;
  expect(all.map(e => [e.at, e.label])).toEqual([[4, "B-roll: the Clay Millennium Problems page."], [6, "Primes graphic"], [12, edits[1]!.label],
    [15, "B-roll: the Move 37 clip."], [18, "B-roll: the Lean repo, scrolling."]]);
});

it("preserves ranged todo marker spans across unnamed, point-named, and back-to-back saves", async () => {
  const { ctx } = workspace;
  const task = createTask(ctx, { projectId: project.id, kind: "edit", agent: "claude", instruction: "/b-roll", createdBy: { type: "human", name: "Editor" } });
  const startedAt = new Date().toISOString();
  ctx.repos.tasks.put({ ...task, state: "running", startedAt });
  ctx.repos.projects.putMedia(project.id, { id: "mic", name: "Mic", path: "mic.wav", kind: "audio", duration: 60, hasAudio: true }, "ready");
  proposeChange(ctx, localUser(ctx), project.id, { autoApprove: true, description: "Assemble",
    ops: [{ op: "addClip", trackId: "a1", clip: { id: "raw", kind: "media", mediaId: "mic", timelineIn: 0, sourceIn: 0, sourceOut: 60 } }] });
  const attempt = { [TASK_HEADER]: task.id, [ATTEMPT_HEADER]: startedAt };

  // Unnamed ranged marker keeps its full span instead of collapsing to a ±1.5 s point window.
  const unnamed = await api("POST", `/projects/${project.id}/changes?summary=true`, { taskId: task.id, intent: "requested",
    description: "Plan checkout visual", skipRender: true,
    ops: [{ op: "addMarker", marker: { id: "r1", time: 2, end: 14, kind: "todo", text: "Animate a checkout screen encrypting card details." } }] }, attempt);
  expect(unnamed.status, await unnamed.clone().text()).toBe(201);

  // Back-to-back ranged markers keep their own labels, reasons, and spans, and a point-named edit expands to its marker's end.
  const paired = await api("POST", `/projects/${project.id}/changes?summary=true`, { taskId: task.id, intent: "requested",
    description: "Plan Sudoku analogy", skipRender: true,
    ops: [
      { op: "addMarker", marker: { id: "r2", time: 20, end: 32, kind: "todo", text: "Animate checking rows and columns on a solved Sudoku." } },
      { op: "addMarker", marker: { id: "r3", time: 32, end: 50, kind: "todo", text: "Animate brute-forcing a blank Sudoku grid." } },
      { op: "addMarker", marker: { id: "r4", time: 52, end: 59, kind: "todo", text: "Animate hashing and verifying a paper title." } },
    ],
    timelineEdits: [
      { label: "Checking a solved Sudoku", range: { start: 20, end: 32 }, reason: "Shows how fast verification is." },
      { label: "Solving a blank Sudoku", range: { start: 32, end: 50 }, reason: "Shows why brute forcing takes much longer." },
      { label: "Paper title hash", range: { start: 52, end: 52 }, reason: "Shows how the hash verifies the title later." },
    ] }, attempt);
  expect(paired.status, await paired.clone().text()).toBe(201);

  const { edits } = await (await api("GET", `/projects/${project.id}/threads/${task.id}/edits`)).json() as
    { edits: Array<{ label: string; marker?: boolean; todo?: string; reason?: string; at?: number; range: { start: number; end: number } }> };
  expect(edits).toMatchObject([
    { label: "Animate a checkout screen encrypting card details.", marker: true, range: { start: 2, end: 14 } },
    { label: "Checking a solved Sudoku", marker: true, reason: "Shows how fast verification is.", range: { start: 20, end: 32 } },
    { label: "Solving a blank Sudoku", marker: true, reason: "Shows why brute forcing takes much longer.", range: { start: 32, end: 50 } },
    { label: "Paper title hash", marker: true, reason: "Shows how the hash verifies the title later.", range: { start: 52, end: 59 } },
  ]);
  expect(edits.every(e => e.at === undefined)).toBe(true);
});

it("fills the to-do an Add asked for with the first edit that changes the video, and ticks the to-do off", async () => {
  const { ctx } = workspace;
  const editor = { type: "human", name: "Editor" } as const;
  const plan = createTask(ctx, { projectId: project.id, kind: "edit", agent: "codex", instruction: "/b-roll", createdBy: editor });
  ctx.repos.tasks.put({ ...plan, state: "running", startedAt: new Date().toISOString() });
  ctx.repos.projects.putMedia(project.id, { id: "mic", name: "Mic", path: "mic.wav", kind: "audio", duration: 60, hasAudio: true }, "ready");
  ctx.repos.projects.putMedia(project.id, { id: "gfx", name: "Grids", path: "grids.mp4", kind: "video", duration: 5, hasAudio: false }, "ready");
  proposeChange(ctx, localUser(ctx), project.id, { autoApprove: true, description: "Assemble",
    ops: [{ op: "addClip", trackId: "a1", clip: { id: "raw", kind: "media", mediaId: "mic", timelineIn: 0, sourceIn: 0, sourceOut: 60 } }] });
  const todos = proposeChange(ctx, localUser(ctx), project.id, { taskId: plan.id, intent: "requested", description: "Marked two B-roll ideas",
    ops: [{ op: "addMarker", marker: { id: "t1", time: 4, kind: "todo", text: "Show a checkout." } },
      { op: "addMarker", marker: { id: "t2", time: 30, kind: "todo", text: "Show a Sudoku grid." } }] }).change;
  expect(todos.state).toBe("approved");
  ctx.repos.tasks.put({ ...ctx.repos.tasks.get(plan.id)!, state: "done" });
  const add = createTask(ctx, { projectId: project.id, kind: "edit", agent: "codex", createdBy: editor,
    instruction: "The editor asked you to add what this to-do asks for: “Show a Sudoku grid.”. Make or find it, put it in the video at this spot, and mark the to-do resolved.",
    context: { changeId: todos.id, editIndex: 1, time: 28.5, end: 31.5, threadId: plan.id, message: ADD_MESSAGE } });
  ctx.repos.tasks.put({ ...add, state: "running", startedAt: new Date().toISOString() });
  const markers = (version: string) => resolveTimeline(ctx, ctx.repos.projects.header(project.id)!, version).markers
    .map(m => [m.id, m.resolved]);

  // The graphic a hand-off saved for the request names no to-do and leaves it open.
  const graphic = proposeChange(ctx, localUser(ctx), project.id, { taskId: add.id, intent: "requested", description: "Added the Sudoku grids",
    ops: [{ op: "addTrack", track: { id: "g1", kind: "video", name: "Graphics", muted: false, hidden: false, clips: [] } },
      { op: "addClip", trackId: "g1", clip: { id: "sudoku", kind: "media", mediaId: "gfx", timelineIn: 29, sourceIn: 0, sourceOut: 4 } }],
    timelineEdits: [{ kind: "graphic", label: "Sudoku grids", range: { start: 29, end: 33 }, reason: "Shows the grid as you explain checking it." }] }).change;
  expect(graphic.state).toBe("approved");
  expect(ctx.repos.changes.get(graphic.id)?.timelineEdits?.[0]).toMatchObject({ kind: "graphic", replaces: { changeId: todos.id, spot: 1 } });
  expect(markers(graphic.toVersion)).toEqual([["t1", false], ["t2", true]]);

  // Ticking it off again changes nothing, so the request's own model can't add an empty "resolved" edit.
  expect(() => proposeChange(ctx, localUser(ctx), project.id, { taskId: add.id, intent: "requested", description: "Resolved the Sudoku to-do",
    ops: [{ op: "updateMarker", markerId: "t2", patch: { resolved: true } }],
    timelineEdits: [{ label: "Sudoku to-do resolved", range: { start: 30, end: 30 }, replaces: { changeId: todos.id, spot: 1 } }] })).toThrow("identical");
  // A later save of the request that only changes markers doesn't take the to-do's place from the graphic.
  const note = proposeChange(ctx, localUser(ctx), project.id, { taskId: add.id, intent: "requested", description: "Noted the grid",
    ops: [{ op: "updateMarker", markerId: "t2", patch: { text: "Sudoku grid added." } }],
    timelineEdits: [{ label: "Sudoku to-do noted", range: { start: 30, end: 30 }, replaces: { changeId: todos.id, spot: 1 } }] }).change;
  expect(note.timelineEdits?.[0]?.replaces).toBeUndefined();

  // A request that isn't an Add leaves its saves as named.
  const other = createTask(ctx, { projectId: project.id, kind: "edit", agent: "codex", createdBy: editor, instruction: "Add a title at the start",
    context: { changeId: todos.id, editIndex: 0, time: 4, threadId: plan.id, message: "Add a title at the start" } });
  ctx.repos.tasks.put({ ...other, state: "running", startedAt: new Date().toISOString() });
  const title = proposeChange(ctx, localUser(ctx), project.id, { taskId: other.id, intent: "requested", description: "Added a title",
    ops: [{ op: "addClip", trackId: "g1", clip: { id: "title", kind: "media", mediaId: "gfx", timelineIn: 3, sourceIn: 0, sourceOut: 2 } }],
    timelineEdits: [{ label: "Title", range: { start: 3, end: 5 } }] }).change;
  expect(title.timelineEdits?.[0]?.replaces).toBeUndefined();
  expect(markers(title.toVersion)).toEqual([["t1", false], ["t2", true]]);
});

it("fills a to-do that an earlier Scarlet saved with B-roll under the B-roll's name, and ticks it off", async () => {
  const { ctx } = workspace;
  const editor = { type: "human", name: "Editor" } as const;
  const plan = createTask(ctx, { projectId: project.id, kind: "edit", agent: "codex", instruction: "/b-roll", createdBy: editor });
  ctx.repos.tasks.put({ ...plan, state: "running", startedAt: new Date().toISOString() });
  ctx.repos.projects.putMedia(project.id, { id: "mic", name: "Mic", path: "mic.wav", kind: "audio", duration: 60, hasAudio: true }, "ready");
  ctx.repos.projects.putMedia(project.id, { id: "gfx", name: "Grids", path: "grids.mp4", kind: "video", duration: 5, hasAudio: false }, "ready");
  const clip = (id: string, timelineIn: number) => ({ op: "addClip" as const, trackId: "g1", clip: { id, kind: "media" as const, mediaId: "gfx", timelineIn, sourceIn: 0, sourceOut: 4 } });
  proposeChange(ctx, localUser(ctx), project.id, { autoApprove: true, description: "Assemble",
    ops: [{ op: "addClip", trackId: "a1", clip: { id: "raw", kind: "media", mediaId: "mic", timelineIn: 0, sourceIn: 0, sourceOut: 60 } },
      { op: "addTrack", track: { id: "g1", kind: "video", name: "Graphics", muted: false, hidden: false, clips: [] } }] });
  const { change: saved } = proposeChange(ctx, localUser(ctx), project.id, { taskId: plan.id, intent: "requested", description: "Laid one, marked one",
    ops: [clip("checkout", 4), { op: "addMarker", marker: { id: "t2", time: 30, kind: "todo", text: "Show a Sudoku grid." } }],
    timelineEdits: [{ label: "Checkout", range: { start: 4, end: 8 } }] });
  ctx.repos.changes.put({ ...saved, timelineEdits: saved.timelineEdits!.slice(0, 1) });
  ctx.repos.tasks.put({ ...ctx.repos.tasks.get(plan.id)!, state: "done" });
  const add = createTask(ctx, { projectId: project.id, kind: "edit", agent: "codex", createdBy: editor,
    instruction: "The editor asked you to add what this to-do asks for: “Show a Sudoku grid.”.",
    context: { changeId: saved.id, editIndex: 1, time: 28.5, end: 31.5, threadId: plan.id, message: ADD_MESSAGE } });
  ctx.repos.tasks.put({ ...add, state: "running", startedAt: new Date().toISOString() });
  const { change } = proposeChange(ctx, localUser(ctx), project.id, { taskId: add.id, intent: "requested", description: "Added the Sudoku grids",
    ops: [clip("sudoku", 29)], timelineEdits: [{ label: "Sudoku grids", range: { start: 29, end: 33 } }] });
  expect(change.timelineEdits?.[0]).toMatchObject({ label: "Sudoku grids", replaces: { changeId: saved.id, spot: 1 } });
  expect(resolveTimeline(ctx, ctx.repos.projects.header(project.id)!, change.toVersion).markers.map(m => [m.id, m.resolved])).toEqual([["t2", true]]);
});

it("fills a to-do an Add asked for when the save takes the to-do's marker off itself", async () => {
  const { ctx } = workspace;
  const editor = { type: "human", name: "Editor" } as const;
  const plan = createTask(ctx, { projectId: project.id, kind: "edit", agent: "codex", instruction: "/b-roll", createdBy: editor });
  ctx.repos.tasks.put({ ...plan, state: "running", startedAt: new Date().toISOString() });
  ctx.repos.projects.putMedia(project.id, { id: "mic", name: "Mic", path: "mic.wav", kind: "audio", duration: 60, hasAudio: true }, "ready");
  ctx.repos.projects.putMedia(project.id, { id: "gfx", name: "Grids", path: "grids.mp4", kind: "video", duration: 5, hasAudio: false }, "ready");
  proposeChange(ctx, localUser(ctx), project.id, { autoApprove: true, description: "Assemble",
    ops: [{ op: "addClip", trackId: "a1", clip: { id: "raw", kind: "media", mediaId: "mic", timelineIn: 0, sourceIn: 0, sourceOut: 60 } }] });
  const todos = proposeChange(ctx, localUser(ctx), project.id, { taskId: plan.id, intent: "requested", description: "Marked a B-roll idea",
    ops: [{ op: "addMarker", marker: { id: "t2", time: 30, kind: "todo", text: "Show a Sudoku grid." } }] }).change;
  ctx.repos.tasks.put({ ...ctx.repos.tasks.get(plan.id)!, state: "done" });
  const add = createTask(ctx, { projectId: project.id, kind: "edit", agent: "codex", createdBy: editor,
    instruction: "The editor asked you to add what this to-do asks for: “Show a Sudoku grid.”.",
    context: { changeId: todos.id, editIndex: 0, time: 28.5, end: 31.5, threadId: plan.id, message: ADD_MESSAGE } });
  ctx.repos.tasks.put({ ...add, state: "running", startedAt: new Date().toISOString() });

  const graphic = proposeChange(ctx, localUser(ctx), project.id, { taskId: add.id, intent: "requested", description: "Added the Sudoku grids",
    ops: [{ op: "addTrack", track: { id: "g1", kind: "video", name: "Graphics", muted: false, hidden: false, clips: [] } },
      { op: "addClip", trackId: "g1", clip: { id: "sudoku", kind: "media", mediaId: "gfx", timelineIn: 29, sourceIn: 0, sourceOut: 4 } },
      { op: "removeMarker", markerId: "t2" }],
    timelineEdits: [{ label: "Sudoku grids", range: { start: 29, end: 33 } }] }).change;
  expect(graphic.state).toBe("approved");
  expect(graphic.timelineEdits?.[0]?.replaces).toEqual({ changeId: todos.id, spot: 0 });
  expect(resolveTimeline(ctx, ctx.repos.projects.header(project.id)!, graphic.toVersion).markers).toEqual([]);
});

it("records kept edits whose summary exceeds 180 characters or whose marker note exceeds 120", async () => {
  const { ctx } = workspace;
  const task = createTask(ctx, { projectId: project.id, kind: "edit", agent: "codex", instruction: "/dialogue-pass", createdBy: { type: "human", name: "Editor" } });
  const startedAt = new Date().toISOString();
  ctx.repos.tasks.put({ ...task, state: "running", startedAt });
  ctx.repos.projects.putMedia(project.id, { id: "mic", name: "Mic", path: "mic.wav", kind: "audio", duration: 20, hasAudio: true }, "ready");
  const base = proposeChange(ctx, localUser(ctx), project.id, { autoApprove: true, description: "Assemble",
    ops: [{ op: "addClip", trackId: "a1", clip: { id: "raw", kind: "media", mediaId: "mic", timelineIn: 0, sourceIn: 0, sourceOut: 20 } }] }).change.toVersion;
  const attempt = { [TASK_HEADER]: task.id, [ATTEMPT_HEADER]: startedAt };
  const longSummary = "Cut the aside quoting the speaker's note to the editor: " + "a".repeat(180);
  const longTodo = "Add the benchmark chart screenshot and highlight the bottom rows: " + "b".repeat(100);
  const cuts = await api("POST", `/projects/${project.id}/dialogue-cuts`, { taskId: task.id, fromVersion: base, description: "Pass",
    cuts: [
      { start: 2, end: 3, review: false, kind: "coaching", reason: "Aside to editor.", summary: longSummary, check: "Confirm the join stays clean." },
      { start: 6, end: 7, review: false, kind: "pause", reason: "Long pause.", summary: "Shortened the pause." },
    ] }, attempt);
  expect(cuts.status, await cuts.clone().text()).toBe(201);
  const todo = await api("POST", `/projects/${project.id}/changes?summary=true`, { taskId: task.id, intent: "requested",
    description: "Mark chart spot", skipRender: true,
    ops: [{ op: "addMarker", marker: { id: "m1", time: 10, kind: "todo", text: longTodo } }],
    timelineEdits: [{ label: "Add chart", range: { start: 10, end: 10 } }] }, attempt);
  expect(todo.status, await todo.clone().text()).toBe(201);

  const listed = await api("GET", `/projects/${project.id}/threads/${task.id}/edits`);
  expect(listed.status).toBe(200);
  const { version, edits } = await listed.json() as { version: string; edits: Array<{ changeId: string; spot: number; label: string; check?: string; range: { start: number; end: number } }> };
  expect(edits).toHaveLength(3);

  const kept = await api("POST", `/projects/${project.id}/kept-edits`, {
    threadId: task.id,
    version,
    edits: edits.map(({ changeId, spot, label, check, range }) => ({ changeId, spot, label, ...(check && { check }), range })),
  });
  expect(kept.status, await kept.clone().text()).toBe(204);

  const heard = await (await api("GET", `/projects/${project.id}/kept-edits?thread=${task.id}`)).json() as { kept: Array<{ label: string; check?: string }> };
  expect(heard.kept).toHaveLength(3);
  expect(heard.kept[0]).toMatchObject({ label: longSummary.slice(0, 180), check: "Confirm the join stays clean." });
  expect(heard.kept[1]).toMatchObject({ label: "Shortened the pause." });
  expect(heard.kept[2]).toMatchObject({ label: "Add chart", check: longTodo.slice(0, 120) });
});

it("queues a delayed revision on the mix that owns its suggestion", async () => {
  const { ctx } = workspace;
  const version = storeVersion(ctx, project.id, timelineFromKeepRanges(project.id, "mic", [{ start: 0, end: 8 }]),
    { parent: null, description: "Interview" }).version;
  ctx.repos.projects.update(project.id, { head: version });
  const change = ctx.repos.changes.put({ id: "chg_original", projectId: project.id, branch: "main", intent: "suggestion",
    fromVersion: version, toVersion: version, state: "ready", description: "Cut a pause", noteIds: [], renders: [],
    ranges: [{ start: 2, end: 3 }], author: { type: "human", name: "Editor" } });
  expect((await api("POST", `/projects/${project.id}/branches`, { name: "Short", from: version, expectedHead: version, expectedBranch: "main" })).status).toBe(200);
  const response = await api("POST", `/changes/${change.id}/revise`, { branch: "main", text: "Leave another beat" });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ task: { context: { branch: "main", changeId: change.id } } });
  expect(ctx.repos.projects.header(project.id)?.branch).toBe("Short");
});

it("avoids repeating failed left-out refreshes on subsequent polls and measures another mix at its own fps", async () => {
  const { ctx } = workspace;
  const vMissing = "ver_missing_for_test";
  ctx.repos.changes.put({
    id: "chg_unreadable",
    projectId: project.id,
    branch: "main",
    intent: "requested",
    fromVersion: vMissing,
    toVersion: vMissing,
    state: "approved",
    description: "Unreadable legacy cut",
    ops: [{ op: "removeClip", clipId: "c1" }],
    leftOut: { joins: [], reading: 1 },
    noteIds: [],
    renders: [],
    ranges: [],
    author: { type: "human", name: "Editor" },
  });
  lines.length = 0;
  expect((await api("GET", `/projects/${project.id}/changes`)).status).toBe(200);
  const firstLogs = lines.filter(l => l.includes("chg_unreadable"));
  expect(firstLogs).toHaveLength(1);
  expect((await api("GET", `/projects/${project.id}/changes`)).status).toBe(200);
  expect(lines.filter(l => l.includes("chg_unreadable"))).toHaveLength(1);
});

it("gives an unresolved todo marker saved alongside clip edits its own Needs review row and supports Add on already-saved mixed changes", async () => {
  const { ctx } = workspace;
  const editor = { type: "human", name: "Editor" } as const;
  const task = createTask(ctx, { projectId: project.id, kind: "edit", agent: "gemini", instruction: "/matt-talking-head", createdBy: editor });
  const startedAt = new Date().toISOString();
  ctx.repos.tasks.put({ ...task, state: "running", startedAt });
  ctx.repos.projects.putMedia(project.id, { id: "cam", name: "Cam", path: "cam.mp4", kind: "video", duration: 60, hasVideo: true, hasAudio: true }, "ready");
  ctx.repos.projects.putMedia(project.id, { id: "segue_src", name: "Segue", path: "segue.mp4", kind: "video", duration: 10, hasVideo: true, hasAudio: true }, "ready");
  ctx.repos.projects.putMedia(project.id, { id: "sponsor", name: "Sponsor", path: "sponsor.mp4", kind: "video", duration: 10, hasVideo: true, hasAudio: true }, "ready");
  proposeChange(ctx, localUser(ctx), project.id, { autoApprove: true, description: "Assemble",
    ops: [{ op: "addClip", trackId: "v1", clip: { id: "main", kind: "media", mediaId: "cam", timelineIn: 0, sourceIn: 0, sourceOut: 40 } }] });
  const attempt = { [TASK_HEADER]: task.id, [ATTEMPT_HEADER]: startedAt };

  // Save a mixed change (clip insert + unresolved todo marker) where timelineEdits only names the clip edit.
  const mixedRes = await api("POST", `/projects/${project.id}/changes?summary=true`, {
    taskId: task.id,
    intent: "requested",
    description: "Placed the sponsor segue and marked the sponsor slot",
    skipRender: true,
    ops: [
      { op: "rippleInsertGap", at: 20, duration: 5 },
      { op: "addClip", trackId: "v1", clip: { id: "segue", kind: "media", mediaId: "segue_src", timelineIn: 20, sourceIn: 0, sourceOut: 5 } },
      { op: "addMarker", marker: { id: "mk_sponsor_slot", time: 25, kind: "todo", text: "Drop the sponsor integration clip here right after the segue.", resolved: false } },
    ],
    timelineEdits: [{ label: "Placed sponsor segue", range: { start: 20, end: 25 } }],
  }, attempt);
  expect(mixedRes.status, await mixedRes.clone().text()).toBe(201);

  const { edits } = await (await api("GET", `/projects/${project.id}/threads/${task.id}/edits`)).json() as
    { edits: Array<{ changeId: string; spot: number; label: string; marker?: boolean; todo?: string; check?: string; at?: number }> };
  expect(edits).toHaveLength(2);
  expect(edits[0]).toMatchObject({ spot: 0, label: "Placed sponsor segue" });
  expect(edits[0]!.marker).toBeUndefined();
  expect(edits[1]).toMatchObject({
    spot: 1,
    label: "Drop the sponsor integration clip here right after the segue.",
    marker: true,
    todo: "Drop the sponsor integration clip here right after the segue.",
    check: "Drop the sponsor integration clip here right after the segue.",
    at: 25,
  });

  // Also test Add against an already-saved mixed change whose stored timelineEdits has only 1 entry (pre-fix data).
  const legacyId = edits[0]!.changeId;
  const legacy = ctx.repos.changes.get(legacyId)!;
  ctx.repos.changes.put({ ...legacy, timelineEdits: [legacy.timelineEdits![0]!] });
  ctx.repos.tasks.put({ ...ctx.repos.tasks.get(task.id)!, state: "done" });

  // Thread edits still surface the unlisted todo at spot 1.
  const legacyListed = await (await api("GET", `/projects/${project.id}/threads/${task.id}/edits`)).json() as
    { edits: Array<{ changeId: string; spot: number; marker?: boolean; check?: string }> };
  expect(legacyListed.edits).toHaveLength(2);
  expect(legacyListed.edits[1]).toMatchObject({ changeId: legacyId, spot: 1, marker: true });

  // Add on spot 1 succeeds, replaces spot 1, and resolves mk_sponsor_slot.
  const add = createTask(ctx, { projectId: project.id, kind: "edit", agent: "codex", createdBy: editor,
    instruction: "The editor asked you to add what this to-do asks for.",
    context: { changeId: legacyId, editIndex: 1, time: 25, end: 25, threadId: task.id, message: ADD_MESSAGE } });
  ctx.repos.tasks.put({ ...add, state: "running", startedAt: new Date().toISOString() });
  const filled = proposeChange(ctx, localUser(ctx), project.id, {
    taskId: add.id,
    intent: "requested",
    description: "Inserted sponsor clip",
    ops: [{ op: "addClip", trackId: "v1", clip: { id: "sp_clip", kind: "media", mediaId: "sponsor", timelineIn: 25, sourceIn: 0, sourceOut: 10 } }],
    timelineEdits: [{ label: "Sponsor integration", range: { start: 25, end: 35 } }],
  }).change;
  expect(filled.timelineEdits?.[0]?.replaces).toEqual({ changeId: legacyId, spot: 1 });
  expect(resolveTimeline(ctx, ctx.repos.projects.header(project.id)!, filled.toVersion).markers).toEqual([
    expect.objectContaining({ id: "mk_sponsor_slot", resolved: true }),
  ]);
});
