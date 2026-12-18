import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { ATTEMPT_HEADER, TASK_HEADER, type WsEvent } from "@scarlet/shared";
import { applyOps, createProject, makeMediaClip, makeTrack, timelineFromKeepRanges, type Change, type Project, type Timeline } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken } from "../auth.js";
import { MAX_SPAWNED_VERSIONS } from "../services/branches.js";
import { createSkill } from "../services/skills.js";
import { taskPrompt } from "../services/taskPrompts.js";
import { createTask } from "../services/tasks.js";
import { storeVersion } from "../services/timeline.js";

let directory: string;
let workspace: ScarletApp;
let project: Project;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "scarlet-timeline-routes-test-"));
  workspace = createApp({ dataDir: directory, skillsSeedDir: join(directory, "empty-seed"), env: {}, log: () => {} });
  project = workspace.ctx.repos.projects.insert(createProject("Weekly interview"));
  workspace.ctx.repos.projects.putMedia(project.id, { id: "camera", name: "interview.mov", kind: "video", path: "camera.mov", duration: 60 }, "ready");
});
afterEach(async () => {
  await workspace.ctx.close();
  rmSync(directory, { recursive: true, force: true });
});

async function api(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await workspace.app.request("/api" + path, { method, body: body === undefined ? undefined : JSON.stringify(body),
    headers: { Authorization: `Bearer ${accessToken(workspace.ctx)}`, ...(body !== undefined && { "Content-Type": "application/json" }), ...headers } });
  const text = await res.text();
  let json: any;
  try { json = text ? JSON.parse(text) : undefined; } catch { json = text; }
  return { status: res.status, json, text, headers: res.headers, code: json?.error?.code as string | undefined };
}
const path = (rest = "") => `/projects/${project.id}${rest}`;
const head = () => workspace.ctx.repos.projects.get(project.id)!.head!;
const branchOf = () => workspace.ctx.repos.projects.get(project.id)!.branch ?? "main";
const activity = (type: string) => workspace.ctx.repos.activity.select("project_id = ? AND type = ?", [project.id, type]);

/** An hour-long camera take, then a version with a pause cut from it, as a pass leaves them. */
function twoVersions() {
  const { ctx } = workspace;
  const first = storeVersion(ctx, project.id, timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 60 }]), { parent: null, description: "Whole take" });
  const cut = storeVersion(ctx, project.id, timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 10 }, { start: 12, end: 60 }]),
    { parent: first.version, changeId: "chg_pass", description: "Trimmed a pause" });
  ctx.repos.projects.update(project.id, { head: cut.version });
  return { first, cut };
}

/** The camera take covered by back-to-back B-roll, each shot its own edit. The edits column lists them as one row. */
function brollSection(count: number) {
  const { ctx } = workspace;
  ctx.repos.projects.putMedia(project.id, { id: "street", name: "street.mov", kind: "video", path: "street.mov", duration: 60 }, "ready");
  const first = storeVersion(ctx, project.id, timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 60 }]), { parent: null });
  const shots = Array.from({ length: count }, (_, i) => ({ label: `Street ${i + 1}`, range: { start: i, end: i + 1 } }));
  const ops = [{ op: "addTrack" as const, track: makeTrack("video", "B-roll", "broll") },
    ...shots.map(({ range }, i) => ({ op: "addClip" as const, trackId: "broll", clip: makeMediaClip("street", 0, 1, range.start, { id: `shot_${i}` }) }))];
  const covered = storeVersion(ctx, project.id, applyOps(first, ops), { parent: first.version, changeId: "chg_broll" });
  const at = new Date().toISOString();
  ctx.repos.changes.put({ id: "chg_broll", projectId: project.id, description: "Covered the talk with B-roll", author: { type: "agent", id: "codex", name: "codex" }, state: "approved",
    threadId: "thread", noteIds: [], renders: [], ranges: [], fromVersion: first.version, toVersion: covered.version, appliedOnto: first.version, appliedVersion: covered.version, ops,
    timelineEdits: shots, createdAt: at, updatedAt: at });
  ctx.repos.projects.update(project.id, { head: covered.version });
  return shots.map((shot, spot) => ({ changeId: "chg_broll", spot, ...shot }));
}

it("starts a project with no edit on an empty timeline, and reads a version by its name", async () => {
  const empty = await api("GET", path("/timeline"));
  expect(empty.status).toBe(200);
  expect(empty.json.timeline).toMatchObject({ projectId: project.id, tracks: expect.any(Array) });
  expect(head()).toBe(empty.json.timeline.version);
  expect((await api("GET", path("/timeline?version=head"))).json.timeline.version).toBe(head());

  const { first, cut } = twoVersions();
  expect((await api("GET", path("/timeline"))).json.timeline.version).toBe(cut.version);
  expect((await api("GET", path(`/timeline?version=${first.version}`))).json.timeline.version).toBe(first.version);
  expect(await api("GET", path("/timeline?version=nope"))).toMatchObject({ status: 404, code: "not_found" });
  expect(await api("GET", "/projects/prj_missing/timeline")).toMatchObject({ status: 404, code: "not_found" });
});

it("lists the versions with the one in use marked, and the cut's branches", async () => {
  const { first, cut } = twoVersions();
  const { json } = await api("GET", path("/versions"));
  expect(json.versions.map((v: { version: string }) => v.version)).toEqual(expect.arrayContaining([first.version, cut.version]));
  expect(json.versions.find((v: { isHead?: boolean }) => v.isHead)).toMatchObject({ version: cut.version, parent: first.version });
  const main = { name: "main", branchId: project.branchId, head: cut.version, settings: project.settings };
  expect(main.branchId).toMatch(/^[a-f0-9]{32}$/);
  expect((await api("GET", path("/branches"))).json).toEqual({ branches: [main] });
  expect(await api("GET", "/projects/prj_missing/versions")).toMatchObject({ status: 404 });
  expect(await api("GET", "/projects/prj_missing/branches")).toMatchObject({ status: 404 });
});

it("makes a branch from a version and switches to it, and switches back to one that exists", async () => {
  const { first, cut } = twoVersions();
  const made = await api("POST", path("/branches"), { name: "  Short cut ", from: first.version, expectedHead: cut.version, expectedBranch: "main" });
  expect(made.status).toBe(200);
  expect(made.json.project).toMatchObject({ branch: "Short cut", head: first.version });
  expect(activity("version.branch")[0]).toMatchObject({ summary: "Created branch “Short cut”",
    data: { branch: "Short cut", version: first.version, fromBranch: "main", fromVersion: cut.version, createdFrom: first.version } });
  const shortId = made.json.project.branchId;
  expect(shortId).toMatch(/^[a-f0-9]{32}$/);
  expect(shortId).not.toBe(project.branchId);
  expect((await api("GET", path("/branches"))).json.branches).toEqual(expect.arrayContaining([
    { name: "Short cut", branchId: shortId, head: first.version, settings: project.settings },
    { name: "main", branchId: project.branchId, head: cut.version, settings: project.settings },
  ]));

  const back = await api("POST", path("/branches"), { name: "main", expectedHead: first.version, expectedBranch: "Short cut" });
  expect(back.status).toBe(200);
  expect(back.json.project).toMatchObject({ branch: "main", branchId: project.branchId, head: cut.version });
  expect(activity("version.branch").map(a => a.summary)).toContain("Switched to branch “main”");
});

it("makes a version before the project's first edit, from the footage that loaded in it", async () => {
  expect(workspace.ctx.repos.projects.get(project.id)!.head).toBeFalsy();
  const made = await api("POST", path("/branches"), { name: "Short", from: null, expectedHead: null, expectedBranch: "main",
    settings: { aspect: "9:16" } });
  expect(made.status).toBe(200);
  // Main now has its first version, the empty timeline the footage goes on, and the new version starts from it.
  const initial = workspace.ctx.repos.projects.get(project.id)!.head!;
  expect(initial).toBeTruthy();
  expect(made.json.project).toMatchObject({ branch: "Short", head: initial, settings: { aspect: "9:16", width: 1080, height: 1920 } });
  const { branches } = (await api("GET", path("/branches"))).json;
  expect(branches).toEqual(expect.arrayContaining([
    expect.objectContaining({ name: "main", head: initial, settings: project.settings }),
    expect.objectContaining({ name: "Short", head: initial }),
  ]));

  // Once a project has a saved edit, a request that thinks it has none is out of date.
  const { cut } = twoVersions();
  expect(await api("POST", path("/branches"), { name: "Another", from: null, expectedHead: null, expectedBranch: "Short" }))
    .toMatchObject({ status: 409, code: "cut_changed" });
  // And `from: null` starts from the version open now.
  const fromOpen = await api("POST", path("/branches"), { name: "Another", from: null, expectedHead: cut.version, expectedBranch: "Short" });
  expect(fromOpen.json.project).toMatchObject({ branch: "Another", head: cut.version });
});

it("hints at other versions in the prompt and returns their durations on demand", async () => {
  const { first, cut } = twoVersions();
  const promptOf = async () => {
    const task = createTask(workspace.ctx, { projectId: project.id, kind: "edit", agent: "claude", instruction: "Make a short, not about the same topic as the others",
      context: {}, createdBy: { type: "human", name: "Editor" } });
    return (await api("GET", `/tasks/${task.id}/prompt`)).json.instruction as string;
  };
  // One mix: nothing added to the prompt.
  expect(await promptOf()).not.toContain("other mix");

  expect((await api("POST", path("/branches"), { name: "Short 1", from: first.version, expectedHead: cut.version, expectedBranch: "main",
    settings: { ...project.settings, aspect: "9:16", width: 1080, height: 1920 } })).status).toBe(200);
  expect((await api("POST", path("/branches"), { name: "Short 2", from: cut.version, expectedHead: first.version, expectedBranch: "Short 1" })).status).toBe(200);

  // Prompt gets only a compact count hint; full mix details are fetched on demand.
  const prompt = await promptOf();
  expect(prompt).toContain('Mix "Short 2" (2 other mixes in this project; `project_get` lists them).');
  expect(prompt).not.toContain(`version ${first.version}`);

  // On demand, GET /branches?include=duration returns each version's duration; plain GET /branches stays unchanged.
  const withDur = await api("GET", path("/branches?include=duration"));
  expect(withDur.status).toBe(200);
  expect(withDur.json.branches).toEqual(expect.arrayContaining([
    expect.objectContaining({ name: "Short 1", head: first.version, duration: 60 }),
    expect.objectContaining({ name: "main", head: cut.version, duration: 58 }),
  ]));
  expect((await api("GET", path("/branches"))).json.branches[0]).not.toHaveProperty("duration");
});

it("stores independent aspect ratios and resolutions per version, and renames and deletes versions safely", async () => {
  const { cut } = twoVersions();
  const uhd = await api("PATCH", path(), { settings: { aspect: "16:9", width: 3840, height: 2160 } });
  expect(uhd.status).toBe(200);

  // Create a 9:16 version from main — short-side 2160 preserved (2160x3840).
  const shorts = await api("POST", path("/branches"), {
    name: "Shorts",
    from: cut.version,
    expectedHead: cut.version,
    expectedBranch: "main",
    settings: { aspect: "9:16" },
  });
  expect(shorts.status).toBe(200);
  expect(shorts.json.project).toMatchObject({
    branch: "Shorts",
    head: cut.version,
    settings: { aspect: "9:16", width: 2160, height: 3840 },
  });

  // Update Shorts resolution via PATCH; main stays 4K 16:9.
  expect((await api("PATCH", path(), { settings: { aspect: "9:16", width: 1080, height: 1920 } })).status).toBe(200);

  // Rename Shorts -> Reels (updates active branch).
  const renamed = await api("PATCH", path("/branches/Shorts"), { name: "Reels" });
  expect(renamed.status).toBe(200);
  expect(renamed.json.project).toMatchObject({ branch: "Reels", settings: { aspect: "9:16", width: 1080, height: 1920 } });
  expect(await api("PATCH", path("/branches/Reels"), { name: "main" })).toMatchObject({ status: 409, code: "branch_exists" });
  expect(await api("PATCH", path("/branches/Reels"), { name: "MAIN" })).toMatchObject({ status: 409, code: "branch_exists" });
  expect(await api("POST", path("/branches"), { name: "Main", from: cut.version, expectedHead: cut.version, expectedBranch: "Reels" }))
    .toMatchObject({ status: 409, code: "branch_exists" });

  // Refuse rename or delete while a task is actively running on that version.
  const queuedTask = createTask(workspace.ctx, {
    projectId: project.id, kind: "edit", agent: "claude", instruction: "Reframe",
    context: { branch: "Reels", version: cut.version }, createdBy: { type: "human", name: "Editor" },
  });
  const runningTask = workspace.ctx.repos.tasks.put({ ...queuedTask, state: "running" });
  expect(await api("PATCH", path("/branches/Reels"), { name: "TikTok" })).toMatchObject({ status: 409, code: "branch_busy" });
  const whileRunning = await api("DELETE", path("/branches/Reels"));
  expect(whileRunning).toMatchObject({ status: 409, code: "branch_busy" });
  expect(whileRunning.json.error.message).toBe("Wait for Scarlet to finish editing this mix, or stop the edit first.");
  workspace.ctx.repos.tasks.put({ ...runningTask, state: "done" });

  // Renaming after the task finishes migrates the task's context.branch.
  expect((await api("PATCH", path("/branches/Reels"), { name: "TikTok" })).status).toBe(200);
  expect(workspace.ctx.repos.tasks.get(runningTask.id)?.context.branch).toBe("TikTok");

  // Delete active TikTok version -> switches back to main with its 4K 16:9 settings restored.
  const deleted = await api("DELETE", path("/branches/TikTok"));
  expect(deleted.status).toBe(200);
  expect(deleted.json.project).toMatchObject({
    branch: "main",
    head: cut.version,
    settings: { aspect: "16:9", width: 3840, height: 2160 },
  });

  // Cannot delete the last remaining version.
  expect(await api("DELETE", path("/branches/main"))).toMatchObject({ status: 400, code: "last_branch" });
});

it("refuses a stale deletion when another mix took the confirmed name", async () => {
  const { cut } = twoVersions();
  const create = (expectedBranch: string) => api("POST", path("/branches"), {
    name: "Short", from: cut.version, expectedHead: cut.version, expectedBranch,
  });
  const original = (await create("main")).json.project;
  expect((await api("PATCH", path("/branches/Short"), { name: "Archive" })).status).toBe(200);
  const replacement = (await create("Archive")).json.project;
  expect(replacement.branchId).not.toBe(original.branchId);
  const remove = (id: string) => api("DELETE", path(`/branches/Short?branchId=${id}`));
  expect(await remove(original.branchId)).toMatchObject({ status: 409, code: "branch_changed" });
  expect(branchOf()).toBe("Short");
  expect((await remove(replacement.branchId)).status).toBe(200);
});

it("keeps a version that still has a request waiting its turn, a question, or an edit waiting on the editor", async () => {
  const { ctx } = workspace;
  const { cut } = twoVersions();
  expect((await api("POST", path("/branches"), { name: "Short", from: cut.version, expectedHead: cut.version, expectedBranch: "main" })).status).toBe(200);
  const busy = { status: 409, code: "branch_busy" };
  const remove = () => api("DELETE", path("/branches/Short"));

  // Waiting its turn, then waiting for the editor's answer.
  const request = createTask(ctx, { projectId: project.id, kind: "edit", agent: "claude", instruction: "Tighten the dialogue",
    context: { branch: "Short", version: cut.version }, createdBy: { type: "human", name: "Editor" } });
  expect(request.state).toBe("queued");
  // Each refusal says what holds the version, since nothing is running for the editor to wait for.
  const held = async () => {
    const refused = await remove();
    expect(refused).toMatchObject(busy);
    return refused.json.error.message as string;
  };
  expect(await held()).toBe("This mix has a request waiting its turn. Take it out of the queue first.");
  ctx.repos.tasks.put({ ...request, state: "waiting_for_user" });
  expect(await held()).toBe("Scarlet is waiting on your answer for this mix. Answer or stop that edit first.");

  // Finished, with a pass whose calls wait on the editor: it could never go in once its mix had gone.
  ctx.repos.tasks.put({ ...request, state: "done" });
  const at = new Date().toISOString();
  const pass: Change = { id: "chg_calls", projectId: project.id, taskId: request.id, description: "Tightened the dialogue", author: { type: "agent", id: "claude", name: "Claude" },
    state: "ready", intent: "suggestion", noteIds: [], renders: [], ranges: [], fromVersion: cut.version, toVersion: cut.version, ops: [], createdAt: at, updatedAt: at };
  ctx.repos.changes.put(pass);
  expect(await held()).toBe("This mix has edits waiting on you. Keep or reject them first.");
  // The same request on another version holds nothing here.
  expect(await api("DELETE", path("/branches/main"))).toMatchObject({ status: 200 });
  expect(branchOf()).toBe("Short");
  expect((await api("POST", path("/branches"), { name: "Other", from: cut.version, expectedHead: cut.version, expectedBranch: "Short" })).status).toBe(200);

  // Decided, nothing waits: a check Scarlet runs beside a request isn't the editor's to wait for or stop.
  ctx.repos.changes.put({ ...pass, state: "approved" });
  ctx.repos.tasks.put({ ...request, id: "tsk_side_check", kind: "learning_check", state: "queued" });
  const removed = await remove();
  expect(removed.status).toBe(200);
  expect(removed.json.project.branch).toBe("Other");
});

it("refuses a branch with no name, from a cut that moved on, from a version it doesn't have, or one taken or unknown", async () => {
  const { first, cut } = twoVersions();
  const ask = (body: Record<string, unknown>) => api("POST", path("/branches"), { expectedHead: cut.version, expectedBranch: "main", ...body });
  expect(await ask({ name: "   " })).toMatchObject({ status: 400 });
  expect(await ask({ name: "x".repeat(81) })).toMatchObject({ status: 400 });
  expect(await api("POST", path("/branches"), { name: "Alt" })).toMatchObject({ status: 400 });
  expect(await ask({ name: "Alt", expectedHead: first.version })).toMatchObject({ status: 409, code: "cut_changed" });
  expect(await ask({ name: "Alt", expectedBranch: "Other" })).toMatchObject({ status: 409, code: "cut_changed" });
  expect(await ask({ name: "Alt", from: "v_missing" })).toMatchObject({ status: 404, code: "not_found" });
  expect(await ask({ name: "Nowhere" })).toMatchObject({ status: 404, code: "not_found" });
  expect((await ask({ name: "Alt", from: first.version })).status).toBe(200);
  expect(await api("POST", path("/branches"), { name: "Alt", from: cut.version, expectedHead: first.version, expectedBranch: "Alt" }))
    .toMatchObject({ status: 409, code: "branch_exists" });
  expect(branchOf()).toBe("Alt");
});

it("restores an earlier version as a new one on top, and undoes a version's change", async () => {
  const { first, cut } = twoVersions();
  expect(await api("POST", path(`/versions/${first.version}/restore`), { expectedHead: cut.version })).toMatchObject({ status: 400 });
  const restored = await api("POST", path(`/versions/${first.version}/restore`), { expectedHead: cut.version, branch: "main" });
  expect(restored.status).toBe(200);
  expect(restored.json.change).toMatchObject({ description: "Restore · Whole take", fromVersion: cut.version, state: "approved" });
  expect(restored.json.project.head).not.toBe(cut.version);
  expect(await api("POST", path(`/versions/${first.version}/restore`), { expectedHead: cut.version, branch: "main" })).toMatchObject({ status: 409, code: "cut_changed" });

  const undone = await api("POST", path(`/versions/${restored.json.project.head}/revert`), { expectedHead: restored.json.project.head, branch: "main" });
  expect(undone.status).toBe(200);
  expect(undone.json.change).toMatchObject({ revertsVersion: restored.json.project.head });
  expect(await api("POST", path("/versions/v_missing/revert"), { expectedHead: head(), branch: "main" })).toMatchObject({ status: 404 });
});

it("checks out a version, and refuses the one in use and one it doesn't have", async () => {
  const { first, cut } = twoVersions();
  const out = await api("POST", path(`/versions/${first.version}/checkout`));
  expect(out.status).toBe(200);
  expect(head()).toBe(first.version);
  expect(await api("POST", path(`/versions/${first.version}/checkout`))).toMatchObject({ status: 409, code: "already_head" });
  expect(await api("POST", path("/versions/v_missing/checkout"))).toMatchObject({ status: 404 });
  expect((await api("POST", path(`/versions/${cut.version}/checkout`))).status).toBe(200);
});

it("describes what changed between two versions, naming clips by id when asked", async () => {
  const { first, cut } = twoVersions();
  const named = await api("GET", path(`/versions/${first.version}/diff/${cut.version}`));
  expect(named.status).toBe(200);
  expect(named.json.diff.ranges.length).toBeGreaterThan(0);
  expect(named.json.description).toContain("Duration 60.00 → 58.00");
  // A labelled clip goes by its label, or by its id with the label beside it.
  const clip = cut.tracks[0]!.clips[1]!;
  const labelled = storeVersion(workspace.ctx, project.id, applyOps(cut, [{ op: "updateClip", clipId: clip.id, patch: { label: "Answer", sourceOut: 50 } }]), { parent: cut.version });
  const byLabel = await api("GET", path(`/versions/${cut.version}/diff/${labelled.version}`));
  const byId = await api("GET", path(`/versions/${cut.version}/diff/${labelled.version}?clipNames=id`));
  expect(byId.json.diff).toEqual(byLabel.json.diff);
  expect(byLabel.json.description.join("\n")).toContain("Answer");
  expect(byLabel.json.description.join("\n")).not.toContain(clip.id);
  expect(byId.json.description.join("\n")).toContain(`${clip.id} “Answer”`);
  expect(await api("GET", path(`/versions/${first.version}/diff/v_missing`))).toMatchObject({ status: 404 });
  expect(await api("GET", `/projects/prj_missing/versions/${first.version}/diff/${cut.version}`)).toMatchObject({ status: 404 });
});

it("refuses a Reject that names no edit, an empty label, a range that runs backwards, or too many edits", async () => {
  twoVersions();
  const edit = { changeId: "chg_pass", spot: 0, label: "Cut pause", range: { start: 8, end: 11 } };
  const reject = (edits: unknown[]) => api("POST", path("/rejected-edits"), { expectedHead: head(), branch: "main", threadId: "thread", edits });
  expect(await reject([])).toMatchObject({ status: 400 });
  expect(await reject([{ ...edit, label: "  " }])).toMatchObject({ status: 400 });
  expect(await reject([{ ...edit, range: { start: 11, end: 8 } }])).toMatchObject({ status: 400 });
  expect(await reject([{ ...edit, spot: 1.5 }])).toMatchObject({ status: 400 });
  expect(await reject([{ ...edit, at: 10, before: { version: "v", removed: { start: 10, end: 10 } } }])).toMatchObject({ status: 400 });
  expect(await reject(Array.from({ length: 501 }, (_, spot) => ({ ...edit, spot })))).toMatchObject({ status: 400 });
  // Well formed, but for a change it doesn't know: Scarlet is asked instead.
  expect(await reject([edit])).toMatchObject({ status: 409, code: "needs_scarlet" });
  expect(await api("POST", path("/rejected-edits"), { expectedHead: "v_old", branch: "main", threadId: "thread", edits: [edit] })).toMatchObject({ status: 409, code: "cut_changed" });
});

it("takes out a request whose only edit is rejected", async () => {
  const { ctx } = workspace;
  const first = storeVersion(ctx, project.id, timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 60 }]), { parent: null });
  const ops = [{ op: "addMarker" as const, marker: { id: "mark", time: 5, text: "Title here", kind: "note" as const, resolved: false } }];
  const marked = storeVersion(ctx, project.id, applyOps(first, ops), { parent: first.version, changeId: "chg_title" });
  const at = new Date().toISOString();
  ctx.repos.changes.put({ id: "chg_title", projectId: project.id, description: "Marked a title", author: { type: "agent", id: "codex", name: "codex" }, state: "approved",
    noteIds: [], renders: [], ranges: [], fromVersion: first.version, toVersion: marked.version, appliedOnto: first.version, appliedVersion: marked.version, ops,
    timelineEdits: [{ label: "Title", range: { start: 5, end: 5 } }], createdAt: at, updatedAt: at });
  ctx.repos.projects.update(project.id, { head: marked.version });
  const rejected = await api("POST", path("/rejected-edits"), { expectedHead: marked.version, branch: "main", threadId: "thread",
    edits: [{ changeId: "chg_title", spot: 0, label: "Title", range: { start: 5, end: 5 }, marker: true, revised: false }] });
  expect(rejected.status).toBe(200);
  expect(rejected.json.change).toMatchObject({ rejects: true, description: "Rejected · Title" });
  expect(ctx.repos.versions.get(project.id, head())!.timeline.markers).toEqual([]);
});

it("takes a whole B-roll section out in one Reject, however many shots it has", async () => {
  const edits = brollSection(33);
  const rejected = await api("POST", path("/rejected-edits"), { expectedHead: head(), branch: "main", threadId: "thread", edits });
  expect(rejected).toMatchObject({ status: 200, json: { change: { rejects: true } } });
  expect(workspace.ctx.repos.versions.get(project.id, head())!.timeline.tracks.find(t => t.id === "broll")?.clips ?? []).toEqual([]);
});

it("takes a message about a B-roll section that names all of its shots", async () => {
  const [first, ...others] = brollSection(60);
  const momentEdits = others.map(({ changeId, spot, label }) => ({ changeId, spot, label }));
  const sent = await api("POST", path("/tasks"), { agent: "claude", instruction: "Use warmer shots here",
    context: { branch: "main", version: head(), threadId: "thread", changeId: first!.changeId, editIndex: first!.spot, time: 0, end: 60, momentEdits } });
  expect(sent).toMatchObject({ status: 201, json: { task: { context: { momentEdits } } } });
});

it("adjusts an applied cut's edges, and refuses a cut with no footage before or edges that run backwards", async () => {
  const { ctx } = workspace;
  const first = storeVersion(ctx, project.id, timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 60 }]), { parent: null });
  const cut = storeVersion(ctx, project.id, timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 10 }, { start: 12, end: 60 }]), { parent: first.version, changeId: "chg_pass" });
  const at = new Date().toISOString();
  ctx.repos.changes.put({ id: "chg_pass", projectId: project.id, description: "Trimmed a pause", author: { type: "agent", id: "claude", name: "Claude" }, state: "approved",
    threadId: "thread", fromVersion: first.version, toVersion: cut.version, appliedOnto: first.version, appliedVersion: cut.version,
    timelineEdits: [{ label: "Cut pause", range: { start: 10, end: 10 } }], leftOut: { version: first.version, joins: [{ at: 10, removed: { start: 10, end: 12 } }] },
    noteIds: [], renders: [], ranges: [], createdAt: at, updatedAt: at });
  ctx.repos.projects.update(project.id, { head: cut.version });
  const target = { changeId: "chg_pass", spot: 0, label: "Cut pause", range: { start: 8.5, end: 11.5 }, at: 10, before: { version: first.version, removed: { start: 10, end: 12 } } };
  const adjust = (body: Record<string, unknown>) => api("POST", path("/adjusted-cut"), { expectedHead: cut.version, branch: "main", threadId: "thread", cut: target, removed: { start: 10.5, end: 12 }, ...body });
  expect(await adjust({ removed: { start: 12, end: 10.5 } })).toMatchObject({ status: 400 });
  expect(await adjust({ cut: { ...target, before: { version: first.version, removed: { start: 10, end: 10 } } } })).toMatchObject({ status: 400 });
  expect(await adjust({ cut: { ...target, at: -1 } })).toMatchObject({ status: 400 });
  expect(await adjust({ cut: { ...target, before: { version: "v_missing", removed: { start: 10, end: 12 } } } })).toMatchObject({ status: 409, code: "needs_scarlet" });

  const adjusted = await adjust({});
  expect(adjusted.status).toBe(200);
  expect(adjusted.json.change).toMatchObject({ state: "approved", threadId: "thread", description: "Adjusted · Cut pause" });
  const clips = (ctx.repos.versions.get(project.id, head())!.timeline as Timeline).tracks[0]!.clips;
  expect(clips.map(c => c.kind === "media" && [c.timelineIn, c.sourceIn, c.sourceOut])).toEqual([[0, 0, 10.5], [10.5, 12, 60]]);
});

it("moves an applied caption's edges, and refuses an edit with no length", async () => {
  const { ctx } = workspace;
  const base = storeVersion(ctx, project.id, timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 20 }]), { parent: null });
  const clip = { id: "cap_1", kind: "caption" as const, timelineIn: 1, timelineOut: 3, text: "Welcome", enabled: true };
  const withCap = storeVersion(ctx, project.id, { ...base, tracks: [...base.tracks, { id: "c1", kind: "caption", name: "Captions", muted: false, hidden: false, clips: [clip] }] },
    { parent: base.version, changeId: "chg_cap" });
  const at = new Date().toISOString();
  const change: Change = { id: "chg_cap", projectId: project.id, description: "Add opening caption", author: { type: "agent", id: "claude", name: "Claude" }, state: "approved",
    threadId: "thr_cap", fromVersion: base.version, toVersion: withCap.version, appliedOnto: base.version, appliedVersion: withCap.version,
    ops: [{ op: "addClip", trackId: "c1", clip }], timelineEdits: [{ label: "Opening caption", range: { start: 1, end: 3 } }],
    noteIds: [], renders: [], ranges: [{ start: 1, end: 3 }], createdAt: at, updatedAt: at };
  ctx.repos.changes.put(change);
  ctx.repos.projects.update(project.id, { head: withCap.version });
  const target = { changeId: "chg_cap", spot: 0, label: "Opening caption", range: { start: 1, end: 3 }, kind: "text" };
  const adjust = (body: Record<string, unknown>) => api("POST", path("/adjusted-edit"), { expectedHead: withCap.version, branch: "main", threadId: "thr_cap", edit: target, nextRange: { start: 0.5, end: 4.5 }, ...body });
  expect(await adjust({ edit: { ...target, range: { start: 2, end: 2 } } })).toMatchObject({ status: 400 });
  expect(await adjust({ nextRange: { start: 4.5, end: 0.5 } })).toMatchObject({ status: 400 });
  expect(await adjust({ expectedHead: base.version })).toMatchObject({ status: 409, code: "cut_changed" });
  const moved = await adjust({});
  expect(moved.status).toBe(200);
  expect(moved.json.change).toMatchObject({ description: "Adjusted · Opening caption" });
  const caption = ctx.repos.versions.get(project.id, head())!.timeline.tracks.find(t => t.id === "c1")!.clips[0]!;
  expect([caption.timelineIn, caption.kind === "caption" && caption.timelineOut]).toEqual([0.5, 4.5]);
});

it("exports the timeline as OTIO named after the project and version, and logs the export", async () => {
  const { cut } = twoVersions();
  const res = await api("GET", path(`/versions/${cut.version}/export.otio`));
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toBe("application/json");
  expect(res.headers.get("content-disposition")).toBe(`attachment; filename="Weekly_interview-${cut.version}.otio"`);
  expect(res.json.OTIO_SCHEMA).toBe("Timeline.1");
  expect(activity("export.completed")[0]).toMatchObject({ summary: expect.stringContaining("exported timeline (.otio)"), data: { format: "otio", version: cut.version, duration: 58 } });
  expect(await api("GET", path("/versions/v_missing/export.otio"))).toMatchObject({ status: 404 });
  expect(await api("GET", "/projects/prj_missing/versions/head/export.otio")).toMatchObject({ status: 404 });
});

it("lets only a run at work in this project export, and logs a caption export's range and track", async () => {
  twoVersions();
  expect(await api("GET", path("/versions/head/export.otio"), undefined, { [TASK_HEADER]: "tsk_none" })).toMatchObject({ status: 400, code: "invalid_task" });
  const queued = createTask(workspace.ctx, { projectId: project.id, kind: "edit", agent: "claude", instruction: "Export", context: {}, createdBy: { type: "human", name: "Editor" } });
  const stale = { [TASK_HEADER]: queued.id, [ATTEMPT_HEADER]: "2026-01-01T00:00:00.000Z" };
  expect(await api("GET", path("/versions/head/export.otio"), undefined, stale)).toMatchObject({ status: 409, code: "inactive_task_attempt" });
  expect(await api("GET", path("/versions/head/export.srt"), undefined, stale)).toMatchObject({ status: 409, code: "inactive_task_attempt" });
  expect(await api("POST", path("/versions/head/handoff"), { folder: directory }, stale)).toMatchObject({ status: 409, code: "inactive_task_attempt" });

  await api("POST", path("/changes"), { description: "Captions", skipRender: true, autoApprove: true, ops: [
    { op: "addTrack", track: { id: "cap", kind: "caption", name: "Captions" } },
    { op: "addClip", trackId: "cap", clip: { id: "c1", kind: "caption", timelineIn: 1, timelineOut: 3, text: "Hello", enabled: true } },
  ] });
  const srt = await api("GET", path("/versions/head/export.srt?start=0&end=5&trackId=cap"));
  expect(srt.status).toBe(200);
  expect(srt.text).toContain("Hello");
  expect(activity("export.completed").find(a => a.data?.format === "srt")).toMatchObject({ data: { range: { start: 0, end: 5 }, trackId: "cap" } });
  expect(await api("GET", path("/versions/head/export.vtt?start=soon"))).toMatchObject({ status: 400, code: "bad_param" });
});

it("refuses a handoff without a folder", async () => {
  twoVersions();
  expect(await api("POST", path("/versions/head/handoff"), {})).toMatchObject({ status: 400 });
  expect(await api("POST", path("/versions/head/handoff"), { folder: "" })).toMatchObject({ status: 400 });
  expect(await api("POST", path("/versions/head/handoff"), { folder: "x".repeat(4097) })).toMatchObject({ status: 400 });
});

it("explains a requested WAV export when the timeline is silent", async () => {
  const res = await api("POST", path("/versions/head/handoff"), { folder: directory, includeProcessedAudio: true });
  expect(res.status).toBe(200);
  expect(res.json.processedAudio).toBe(false);
  expect(res.json.staging).toBeUndefined();
  expect(res.json.files).toContainEqual({ path: "Read me.txt", text: expect.stringContaining("no audible tracks") });
});

it("lists the handoff folder for the version and logs the export", async () => {
  twoVersions();
  workspace.ctx.paths.ensureProject(project.id);
  writeFileSync(join(workspace.ctx.paths.media(project.id), "camera.mov"), "take");
  const folder = join(directory, "Exports", "Weekly interview");
  const res = await api("POST", path("/versions/head/handoff"), { folder });
  expect(res.status).toBe(200);
  expect(res.json.files.map((f: { path: string }) => f.path)).toEqual(expect.arrayContaining(["Weekly interview.otio", "Read me.txt", "Media/interview.mov"]));
  expect(activity("export.completed")[0]).toMatchObject({ data: { format: "folder", version: head(), duration: 58 } });
});

it("makes no mix for a run given a skill that isn't there or is turned off, and lets a /word in its brief be no skill", async () => {
  const { ctx } = workspace;
  twoVersions();
  const skill = (name: string, enabled: boolean) => createSkill(ctx, null, { name, enabled, scope: "team", content: "Caption it." });
  const captions = skill("add-captions", true);
  skill("old-look", false);
  const make = (task: object) => api("POST", path("/branches"), { name: "Clip 1", switch: false, task });
  const refused = await make({ instruction: "Caption the hook.", skills: ["Add-Captions", "add-captoins", "old-look"] });
  expect(refused).toMatchObject({ status: 400, code: "unknown_skill" });
  expect(refused.json.error.message).toContain('"add-captoins" or "old-look"');
  expect((await api("GET", path("/branches"))).json.branches.map((b: { name: string }) => b.name)).toEqual(["main"]);
  expect(ctx.repos.tasks.select("project_id = ?", [project.id])).toEqual([]);
  const made = await make({ instruction: "Caption the hook, and end on a card for /pricing.", skills: ["Add-Captions"] });
  expect(made.status).toBe(201);
  expect(made.json.task.context.skillIds).toEqual([captions.id]);
});

it("creates background versions without switching main, isolates spawned edits to each version, and enforces guardrails", async () => {
  const { ctx } = workspace;
  const { cut } = twoVersions();
  const captionsSkill = createSkill(ctx, null, {
    name: "add-captions",
    scope: "team",
    content: "---\nname: add-captions\ndescription: Add captions\n---\nCaption it.",
  });
  const parentStartedAt = new Date().toISOString();
  const parent = ctx.repos.tasks.put({
    ...createTask(ctx, {
      projectId: project.id,
      kind: "edit",
      agent: "claude",
      model: "claude-sonnet-4-6",
      effort: "high",
      instruction: "/clips make 2 viral clips",
      context: { branch: "main", styleGuideIds: ["sg_brand"] },
      createdBy: { type: "human", name: "Editor" },
    }),
    state: "running",
    startedAt: parentStartedAt,
  });
  const parentHeaders = { [TASK_HEADER]: parent.id, [ATTEMPT_HEADER]: parentStartedAt };

  const branchEvents: WsEvent[] = [];
  const parentTaskEvents: WsEvent[] = [];
  const onWs = (ev: WsEvent) => {
    if (ev.type === "branches.updated") branchEvents.push(ev);
    if (ev.type === "task.event" && ev.taskId === parent.id) parentTaskEvents.push(ev);
  };
  ctx.bus.on("ws", onWs);
  try {
    const created = await api("POST", path("/branches"), {
      name: "Clip 1 - Hot take",
      settings: { aspect: "9:16" },
      switch: false,
      task: {
        instruction: "Trim to 12–42 s, reframe 9:16, and burn in captions.",
        message: "Clip 1: Hot take (0:12–0:42)",
        skills: ["add-captions"],
      },
    }, parentHeaders);
    expect(created.status).toBe(201);
    expect(created.json.branch).toMatchObject({
      name: "Clip 1 - Hot take",
      head: cut.version,
      settings: { aspect: "9:16", width: 1080, height: 1920 },
    });
    expect(created.json.task).toMatchObject({
      kind: "edit",
      agent: "claude",
      model: "claude-sonnet-4-6",
      effort: "high",
      state: "queued",
      context: {
        branch: "Clip 1 - Hot take",
        version: cut.version,
        message: "Clip 1: Hot take (0:12–0:42)",
        skillIds: [captionsSkill.id],
        styleGuideIds: ["sg_brand"],
        spawnedFromTaskId: parent.id,
      },
    });
    // The parent thread records a persistent conversation event pointing to the new mix and broadcasts it live.
    const createdMixEvents = ctx.repos.taskEvents.list(parent.id, "conversation");
    expect(createdMixEvents).toEqual([
      expect.objectContaining({
        type: "log",
        text: "Created mix “Clip 1 - Hot take”",
        data: {
          kind: "editor_progress",
          offer: "created_mix",
          branch: "Clip 1 - Hot take",
          branchId: created.json.branch.branchId,
          aspect: "9:16",
          spawnedTaskId: created.json.task.id,
        },
      }),
    ]);
    expect(parentTaskEvents.at(-1)).toMatchObject({
      type: "task.event",
      projectId: project.id,
      taskId: parent.id,
      event: expect.objectContaining({
        type: "log",
        data: expect.objectContaining({
          kind: "editor_progress",
          offer: "created_mix",
          branch: "Clip 1 - Hot take",
          branchId: created.json.branch.branchId,
        }),
      }),
    });
    // Editor stays on main untouched, and subscribers receive branches.updated live.
    expect(branchOf()).toBe("main");
    expect(head()).toBe(cut.version);
    expect(branchEvents.at(-1)).toMatchObject({
      type: "branches.updated",
      projectId: project.id,
      branches: expect.arrayContaining([
        expect.objectContaining({ name: "main", head: cut.version }),
        expect.objectContaining({ name: "Clip 1 - Hot take", head: cut.version, settings: expect.objectContaining({ aspect: "9:16" }) }),
      ]),
    });

    // Duplicate name (case-insensitive) is refused.
    expect(await api("POST", path("/branches"), { name: "clip 1 - hot take", switch: false }, parentHeaders))
      .toMatchObject({ status: 409, code: "branch_exists" });

    // Start the child task and verify every read/write/prompt is isolated to Clip 1 while main stays active.
    const childStartedAt = new Date(Date.now() + 1000).toISOString();
    const child = ctx.repos.tasks.put({ ...ctx.repos.tasks.get(created.json.task.id)!, state: "running", startedAt: childStartedAt });
    const childHeaders = { [TASK_HEADER]: child.id, [ATTEMPT_HEADER]: childStartedAt };

    const wsView = await api("GET", path("?view=workspace"), undefined, childHeaders);
    expect(wsView.status).toBe(200);
    expect(wsView.json.project).toMatchObject({
      branch: "Clip 1 - Hot take",
      head: cut.version,
      settings: { aspect: "9:16", width: 1080, height: 1920 },
    });

    const prompt = taskPrompt(ctx, child);
    expect(prompt.instruction).toContain("1080x1920");
    expect(prompt.systemPrompt).not.toContain("/clips make 2 viral clips");
    expect(prompt.instruction).not.toContain("/clips make 2 viral clips");

    // Child task proposes a requested edit: auto-applies onto Clip 1 without moving main.
    const proposed = await api("POST", path("/changes"), {
      taskId: child.id,
      intent: "requested",
      description: "Trim clip to the 20 s highlight",
      skipRender: true,
      ops: [{ op: "rippleDelete", start: 20, end: 58 }],
    }, childHeaders);
    expect(proposed.status).toBe(201);
    expect(proposed.json.change.state).toBe("approved");
    const clipHead = proposed.json.change.appliedVersion as string;
    expect(clipHead).not.toBe(cut.version);
    expect(branchOf()).toBe("main");
    expect(head()).toBe(cut.version);

    // Child task's timeline read now sees its updated 20 s head, while main still reads its 58 s cut.
    expect((await api("GET", path("/timeline"), undefined, childHeaders)).json.timeline.version).toBe(clipHead);
    expect((await api("GET", path("/timeline"))).json.timeline.version).toBe(cut.version);

    // Branches status reports the active edit state on Clip 1 even after it saved an intermediate edit,
    // ignores side-check tasks like listen_check, prioritizes running over queued, and clears once done.
    const queuedOnClip = createTask(ctx, {
      projectId: project.id,
      kind: "edit",
      agent: "claude",
      instruction: "Polish captions",
      context: { branch: "Clip 1 - Hot take" },
      createdBy: { type: "human", name: "Editor" },
    });
    const sideCheck = ctx.repos.tasks.put({
      ...createTask(ctx, {
        projectId: project.id,
        kind: "listen_check",
        agent: "gemini",
        instruction: "Hear clip edges",
        context: { branch: "main" },
        createdBy: { type: "human", name: "Editor" },
      }),
      state: "running",
    });
    const withStatus = await api("GET", path("/branches?include=duration,status"));
    expect(withStatus.status).toBe(200);
    expect(withStatus.json.branches).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "main", duration: 58, taskState: "running" }),
      expect.objectContaining({ name: "Clip 1 - Hot take", head: clipHead, duration: 20, taskState: "running" }),
    ]));
    // Without status requested, taskState is omitted.
    const withoutStatus = await api("GET", path("/branches"));
    expect(withoutStatus.json.branches.every((b: Record<string, unknown>) => !("taskState" in b))).toBe(true);
    // Parent's prompt notes that another mix is currently being edited.
    expect(taskPrompt(ctx, parent).instruction).toContain('Mix "main" (1 other mix in this project, 1 currently being edited; `project_get` lists it).');

    // Finishing the running edit leaves the queued edit visible; finishing both clears taskState even if a listen_check runs.
    ctx.repos.tasks.put({ ...child, state: "done" });
    const afterRunningDone = await api("GET", path("/branches?include=status"));
    expect(afterRunningDone.json.branches.find((b: { name: string }) => b.name === "Clip 1 - Hot take")).toMatchObject({ taskState: "queued" });
    expect(taskPrompt(ctx, parent).instruction).toContain('Mix "main" (1 other mix in this project; `project_get` lists it).');
    ctx.repos.tasks.put({ ...queuedOnClip, state: "done" });
    ctx.repos.tasks.put({ ...parent, state: "done" });
    const afterAllEditsDone = await api("GET", path("/branches?include=status"));
    expect(afterAllEditsDone.json.branches.find((b: { name: string }) => b.name === "main")).not.toHaveProperty("taskState");
    expect(afterAllEditsDone.json.branches.find((b: { name: string }) => b.name === "Clip 1 - Hot take")).not.toHaveProperty("taskState");
    // Re-activate parent for the remaining assertions below and finish the side-check task.
    ctx.repos.tasks.put({ ...sideCheck, state: "done" });
    ctx.repos.tasks.put({ ...parent, state: "running" });

    // A spawned child cannot recursively create more versions.
    ctx.repos.tasks.put({ ...child, state: "running" });
    expect(await api("POST", path("/branches"), { name: "Nested", switch: false }, childHeaders))
      .toMatchObject({ status: 400, code: "nested_version_create" });

    // Switching to Clip 1 loads its trimmed head and 9:16 settings.
    const switched = await api("POST", path("/branches"), { name: "Clip 1 - Hot take", expectedHead: cut.version, expectedBranch: "main" });
    expect(switched.status).toBe(200);
    expect(switched.json.project).toMatchObject({
      branch: "Clip 1 - Hot take",
      head: clipHead,
      settings: { aspect: "9:16", width: 1080, height: 1920 },
    });

    // Enforce MAX_SPAWNED_VERSIONS per parent request (1 already created above).
    for (let i = 2; i <= MAX_SPAWNED_VERSIONS; i++) {
      expect((await api("POST", path("/branches"), { name: `Clip ${i}`, switch: false }, parentHeaders)).status).toBe(201);
    }
    expect(await api("POST", path("/branches"), { name: `Clip ${MAX_SPAWNED_VERSIONS + 1}`, switch: false }, parentHeaders))
      .toMatchObject({ status: 400, code: "too_many_versions" });
  } finally {
    ctx.bus.off("ws", onWs);
  }
});
