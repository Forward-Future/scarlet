import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ScarletClient } from "@scarlet/shared";
import { createScarletMcpServer } from "@scarlet/mcp";
import { accessToken } from "./auth.js";
import { createApp, type ScarletApp } from "./app.js";

let dir: string, workspace: ScarletApp, api: ScarletClient, first: string, second: string;
const editor = new Client({ name: "project-scope-test", version: "1" });
const call = (name: string, args: Record<string, unknown>) => editor.callTool({ name, arguments: args });

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "scarlet-project-scope-"));
  workspace = createApp({ dataDir: dir, env: {}, log: () => {} });
  const fetch: typeof globalThis.fetch = (input, init) => Promise.resolve(workspace.app.request(input, init));
  api = new ScarletClient({ baseUrl: "https://fixture.test", token: accessToken(workspace.ctx), fetch });
  first = (await api.createProject({ name: "Current" })).project.id;
  second = (await api.createProject({ name: "Other" })).project.id;
  const server = createScarletMcpServer(api, { projectId: first, author: { type: "agent", name: "Fixture" }, fetch });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await editor.connect(b);
});

afterAll(async () => {
  await editor.close();
  await workspace?.ctx.close();
  if (dir) await rm(dir, { recursive: true, force: true });
});

it("treats a note ID as one segment and never dispatches another command", async () => {
  const { task } = await api.createTask(first, { instruction: "Fixture", kind: "edit", agent: "claude" });
  for (const noteId of [`../tasks/${task.id}/cancel#`, "%2e%2e%2ftasks", "..", ".", "bad\\id", "id?other=1"]) {
    expect((await call("note_reply", { noteId, text: "A reply" })).isError).toBe(true);
  }
  expect((await api.task(task.id)).task.state).toBe("queued");
});

it("refuses to change another project's notes and allows the current project's notes", async () => {
  const foreign = (await api.createNote(second, { time: 0, text: "Foreign note" })).note;
  const local = (await api.createNote(first, { time: 0, text: "Local note" })).note;
  for (const [name, args] of [["note_reply", { text: "A reply" }], ["note_resolve", {}]] as const) {
    expect((await call(name, { noteId: foreign.id, ...args })).isError).toBe(true);
    expect((await call(name, { noteId: local.id, ...args })).isError).toBeFalsy();
  }
  expect((await api.notes(second)).notes).toContainEqual(foreign);
  expect((await api.notes(first)).notes).toContainEqual(expect.objectContaining({
    id: local.id, state: "resolved", replies: [expect.objectContaining({ text: "A reply" })],
  }));
});

it("keeps queued requests and their reworded notes in the same project", async () => {
  const instruction = "Hold this shot";
  const local = (await api.createNote(first, { time: 1, text: instruction })).note;
  const foreign = (await api.createNote(second, { time: 1, text: instruction, voiceTranscript: instruction })).note;
  const request = { kind: "note", agent: "claude", instruction } as const;
  const noteIds = [local.id, foreign.id];
  await expect(api.createTask(first, { ...request, context: { noteIds } })).rejects.toMatchObject({ status: 404 });

  const { task } = await api.createTask(first, { ...request, context: { noteIds: [local.id] } });
  // Earlier builds could save a request with a note from another project.
  workspace.ctx.repos.tasks.put({ ...task, context: { ...task.context, noteIds } });
  await api.rewordTask(task.id, "Keep the whole shot");
  expect((await api.notes(first)).notes).toContainEqual(expect.objectContaining({ id: local.id, text: "Keep the whole shot" }));
  expect((await api.notes(second)).notes).toContainEqual(foreign);
});

it("checks source ownership before reading existing transcripts", async () => {
  const { ctx } = workspace;
  for (const projectId of [first, second]) {
    const id = "media_" + projectId;
    ctx.repos.projects.putMedia(projectId, { id, kind: "audio", path: "fixture.wav", name: "Fixture", transcriptId: "tr_" + id }, "ready");
    ctx.repos.transcripts.put({ id: "tr_" + id, projectId, mediaId: id, segments: [{ id: "s", text: projectId, start: 0, end: 1, words: [] }] });
  }
  const local = await call("transcript_get", { mediaId: "media_" + first });
  expect(local.isError).toBeFalsy();
  expect(JSON.stringify(local.content)).toContain(first);
  const foreign = await call("transcript_get", { mediaId: "media_" + second });
  expect(foreign.isError).toBe(true);
});

it("limits change details and render status to the selected project", async () => {
  for (const projectId of [first, second]) {
    const { change } = await api.proposeChangeSummary(projectId, { description: "Fixture marker", skipRender: true,
      ops: [{ op: "addMarker", marker: { id: "beat", time: 0, text: "Opening" } }] });
    const render = workspace.ctx.repos.renders.put({ id: "render_" + projectId, projectId, version: change.toVersion,
      key: "key_" + projectId, kind: "full", quality: "preview", range: null, state: "done", path: "fixture.mp4", progress: 1 });
    const expectError = projectId !== first;
    expect(Boolean((await call("change_get", { changeId: change.id })).isError)).toBe(expectError);
    expect(Boolean((await call("render_status", { renderId: render.id })).isError)).toBe(expectError);
  }
});

it("refuses to post to a foreign task even when the embedded caller omits its task object", async () => {
  const { task } = await api.createTask(second, { instruction: "Other project task", kind: "edit", agent: "claude" });
  const linked = createScarletMcpServer(api, { projectId: first, taskId: task.id, author: { type: "agent", name: "Fixture" } });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const session = new Client({ name: "embedded-agent", version: "1" });
  await linked.connect(a);
  await session.connect(b);
  try {
    await session.callTool({ name: "task_log", arguments: { text: "Wrong project" } });
    expect((await api.task(task.id)).events).toEqual([]);
  } finally { await session.close(); }
});

it("restricts every queue action to the selected project, including retry and transcript waits", async () => {
  const request = { kind: "edit", agent: "claude", instruction: "Trim the intro" } as const;
  const { task: local } = await api.createTask(first, request);
  const { task: foreign } = await api.createTask(second, request);
  const manage = async (action: string, options: Record<string, unknown> = {}) => {
    const before = (await api.task(foreign.id)).task;
    expect((await call("task_manage", { action, taskId: foreign.id, ...options })).isError).toBe(true);
    expect((await api.task(foreign.id)).task).toEqual(before);
    expect((await call("task_manage", { action, taskId: local.id, ...options })).isError).toBeFalsy();
    return (await api.task(local.id)).task;
  };
  expect((await manage("reword", { text: "Shorten the intro" })).instruction).toBe("Shorten the intro");
  expect((await manage("start_now")).startsBeforeCalls).toBe(true);
  expect((await manage("cancel", { queuedOnly: true })).state).toBe("cancelled");
  // Both requests are eligible to retry. The unscoped desktop client can still cancel by ID.
  await api.cancelTask(foreign.id);
  const retried = await manage("retry");
  expect(retried.retryTaskId).toBeTruthy();
  expect((await api.task(retried.retryTaskId!)).task.projectId).toBe(first);
  for (const task of [local, foreign]) {
    workspace.ctx.repos.tasks.put({ ...task, state: "done", needsTranscripts: ["waiting"], continueWhenReady: true });
  }
  expect((await manage("continue_when_ready", { on: false })).continueWhenReady).toBeUndefined();
});

it("only uses a legacy resource endpoint after checking the owning project's list", async () => {
  const local = (await api.createNote(first, { time: 0, text: "Legacy local" })).note;
  const foreign = (await api.createNote(second, { time: 0, text: "Legacy foreign" })).note;
  const routes: string[] = [];
  const legacy = new ScarletClient({ baseUrl: "https://fixture.test", token: accessToken(workspace.ctx),
    fetch: async (input, init) => {
      const path = new URL(String(input)).pathname;
      routes.push(path);
      if (path.startsWith(`/api/projects/${first}/notes/`)) return Response.json({
        error: { code: "not_found", message: `no route for ${init?.method} ${path}` },
      }, { status: 404 });
      return workspace.app.request(input, init);
    },
  }).forProject(first);
  await expect(legacy.replyNote(foreign.id, "Leak")).rejects.toMatchObject({ status: 404 });
  expect(routes).not.toContain(`/api/notes/${foreign.id}/reply`);
  const { note } = await legacy.replyNote(local.id, "Allowed");
  expect(note.replies?.map(reply => reply.text)).toEqual(["Allowed"]);
});

it("follows newly created projects in standalone MCP sessions while still isolating resources to the active project", async () => {
  const standalone = createScarletMcpServer(api, {
    allowProjectSwitch: true,
    followLatest: true,
    author: { type: "agent", name: "Antigravity" },
    fetch: (input, init) => Promise.resolve(workspace.app.request(input, init)),
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "standalone-agent", version: "1" });
  await standalone.connect(a);
  await client.connect(b);
  try {
    const newest = (await api.createProject({ name: "Brand New Project" })).project;
    // Ensure its updatedAt is strictly newer than earlier fixture projects created in the same millisecond.
    workspace.ctx.db.prepare("UPDATE projects SET updated_at = ? WHERE id = ?").run("2099-01-01T00:00:00.000Z", newest.id);

    const res = await client.callTool({ name: "project_get", arguments: {} });
    const body = JSON.parse((res.content as Array<{ type: string; text: string }>)[0]!.text);
    expect(body).toMatchObject({ id: newest.id, name: "Brand New Project" });

    // While active on `newest`, a note belonging to `first` is still refused.
    const foreignNote = (await api.createNote(first, { time: 0, text: "First project note" })).note;
    const ownNote = (await api.createNote(newest.id, { time: 0, text: "Newest project note" })).note;
    expect((await client.callTool({ name: "note_reply", arguments: { noteId: foreignNote.id, text: "Nope" } })).isError).toBe(true);
    expect((await client.callTool({ name: "note_reply", arguments: { noteId: ownNote.id, text: "Works" } })).isError).toBeFalsy();

    // Explicitly switching to `first` unlocks `first`'s notes and locks out `newest`'s notes.
    const switched = await client.callTool({ name: "project_select", arguments: { projectId: first } });
    expect(switched.isError).toBeFalsy();
    expect((await client.callTool({ name: "note_reply", arguments: { noteId: foreignNote.id, text: "Now allowed" } })).isError).toBeFalsy();
    expect((await client.callTool({ name: "note_reply", arguments: { noteId: ownNote.id, text: "Now blocked" } })).isError).toBe(true);
  } finally {
    await client.close();
    await standalone.close();
  }
});

it("keeps each project's cancellation signals alive until pause or Trash, then renews them", async () => {
  const { ctx } = workspace;
  const { id } = (await api.createProject({ name: "Cancellation" })).project;
  const policy = new AbortController();
  const read = AbortSignal.any([ctx.projectSignal(id), policy.signal]);
  const cached = AbortSignal.any([ctx.mediaSignal(id), policy.signal]);
  // A later worker can compose these again after the original caller has gone.
  expect(ctx.projectSignal(id)).toBe(ctx.projectSignal(id));
  expect(ctx.mediaSignal(id)).toBe(ctx.mediaSignal(id));
  const edit = AbortSignal.any([ctx.shutdown, read]);
  const cache = AbortSignal.any([ctx.shutdown, cached]);
  await api.updateProject(id, { mediaPaused: true });
  expect(cache.aborted).toBe(true);
  expect(edit.aborted).toBe(false);
  await api.updateProject(id, { mediaPaused: false });
  const resumed = ctx.mediaSignal(id);
  expect(resumed.aborted).toBe(false);
  await api.deleteProject(id);
  expect(edit.aborted).toBe(true);
  expect(resumed.aborted).toBe(true);
  expect(ctx.projectSignal(second).aborted).toBe(false);
  await api.restoreProject(id);
  expect(ctx.projectSignal(id).aborted).toBe(false);
  expect(ctx.mediaSignal(id).aborted).toBe(false);
});

it("edits two named mixes concurrently without switching or changing the open mix", async () => {
  const names = ["English", "Persian"];
  for (const name of names) await api.createBranch(first, { name });
  const before = (await api.projectInfo(first)).project;
  await Promise.all(names.map(async branch => {
    const result = await call("timeline_propose", { branch, description: "Marked " + branch, autoApprove: true,
      reason: "Label the current edition.", ops: [{ op: "addMarker", marker: { id: "spot", time: 0, text: branch } }] });
    expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
    const proposal = workspace.ctx.repos.changes.select().find(c => c.description === "Marked " + branch)!;
    expect(proposal).toMatchObject({ branch, state: "ready" });
    const approved = await call("edit_manage", { action: "approve_change", branch, changeId: proposal.id });
    expect(approved.isError, JSON.stringify(approved.content)).toBeFalsy();
    const read = await call("timeline_get", { branch, format: "full" });
    expect(JSON.stringify(read.content)).toContain(branch);
    const mix = (await api.branches(first)).branches.find(b => b.name === branch)!;
    expect((await api.timeline(first, mix.head!)).timeline.markers.map(m => m.text)).toEqual([branch]);
  }));
  expect((await api.projectInfo(first)).project).toMatchObject({ head: before.head, branch: before.branch });
  expect((await call("timeline_get", { branch: "missing" })).isError).toBe(true);
});

it("refuses an edit of a named mix that changed after it was read, until it is read again", async () => {
  await api.createBranch(first, { name: "Dutch" });
  const mark = (text: string) => ({ branch: "Dutch", description: "Marked " + text, reason: "Label the opening.", autoApprove: true,
    ops: [{ op: "addMarker" as const, marker: { id: text, time: 0, text } }] });
  const changes = () => workspace.ctx.repos.changes.select().filter(c => c.branch === "Dutch").map(c => [c.description, c.state]);
  await call("timeline_get", { branch: "Dutch" });
  // The tool's first edit waits for the editor, who marks the opening by hand meanwhile.
  expect((await call("timeline_propose", mark("first"))).isError).toBeFalsy();
  await api.proposeChangeSummary(first, mark("by hand"));
  const late = await call("timeline_propose", mark("late"));
  expect(late.isError).toBe(true);
  expect(JSON.stringify(late.content)).toContain("This mix changed. Read its current version and try again.");
  await call("timeline_get", { branch: "Dutch" });
  expect((await call("timeline_propose", mark("late"))).isError).toBeFalsy();
  expect(changes()).toEqual([["Marked first", "ready"], ["Marked by hand", "approved"], ["Marked late", "ready"]]);
});
