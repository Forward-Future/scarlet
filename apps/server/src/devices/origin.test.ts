import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { AgentId } from "@scarlet/shared";
import { Change, createProject } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken } from "../auth.js";
import { saveAttachment } from "../services/graphics.js";
import { PEER_HEADER, peerJson } from "./origin.js";

let root: string;
let workspace: ScarletApp;
const project = "prj_footage";
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "scarlet-peer-paths-")));
  workspace = createApp({ dataDir: root, env: {}, log: () => {} });
  const { ctx } = workspace;
  ctx.repos.projects.insert({ ...createProject("Footage"), id: project });
  ctx.paths.ensureProject(project);
});
afterEach(async () => { await workspace.ctx.close(); rmSync(root, { recursive: true, force: true }); });

/** A request as another computer's arrives here (`linked`), or as a window or a tool on this computer makes it. */
async function ask(linked: boolean, path: string, body?: unknown) {
  const res = await workspace.app.request("/api" + path, {
    method: body === undefined ? "GET" : "POST",
    headers: { Authorization: "Bearer " + accessToken(workspace.ctx), ...(linked && { [PEER_HEADER]: "1" }), ...(body !== undefined && { "Content-Type": "application/json" }) },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  return { status: res.status, text: await res.text() };
}
/** Neither the library's own folder nor one the editor picked, however JSON or Windows writes it. */
const names = (text: string) => text.includes(basename(root)) || text.includes("Client X");

it("gives another computer a graphic, a document and a style without the folders they are in", async () => {
  const { ctx } = workspace;
  const page = "graphics/gfx_one/index.html";
  mkdirSync(join(ctx.paths.project(project), "graphics", "gfx_one"), { recursive: true });
  writeFileSync(join(ctx.paths.project(project), page), "<h1>Title</h1>");
  ctx.repos.projects.putMedia(project, { id: "med_graphic", name: "Title card", path: "graphic.mov", kind: "graphic", duration: 1, graphic: { source: page, duration: 1 } }, "ready");
  const attachment = await saveAttachment(ctx, project, "script.md", (async function* () { yield Buffer.from("# Script"); })());
  const style = JSON.parse((await ask(false, "/style-guides", { name: "house", isDefault: true, instructions: "Plain." })).text).styleGuide as { id: string };
  const form = new FormData();
  form.set("file", new File(["hello"], "notes.txt"));
  await workspace.app.request(`/api/style-guides/${style.id}/assets`, { method: "POST", headers: { Authorization: "Bearer " + accessToken(ctx) }, body: form });
  for (const [path, body, name] of [
    [`/projects/${project}/graphics/med_graphic`, undefined, "index.html"],
    [`/projects/${project}/documents/read`, { attachmentId: attachment.id }, "script.md"],
    [`/style-guides/active?projectId=${project}`, undefined, "notes.txt"],
  ] as const) {
    const here = await ask(false, path, body), there = await ask(true, path, body);
    expect([here.status, there.status], path).toEqual([200, 200]);
    expect(names(here.text), path).toBe(true); // A model running here opens the file where it is.
    expect(there.text, path).toContain(`"${name}"`);
    expect(names(there.text), path).toBe(false);
  }
});

it("tells another computer which recording couldn't be read, not where it was", async () => {
  workspace.ctx.repos.projects.putMedia(project, { id: "med_gone", name: "Gone", path: join(root, "Client X", "gone.mp4"), kind: "video", storage: "linked",
    duration: 2, hasAudio: true, fps: 30, width: 320, height: 180 }, "ready");
  const there = await ask(true, "/media/med_gone/waveform?from=0&to=1&points=100");
  expect(there.status).toBeGreaterThanOrEqual(400);
  expect(there.text).toContain("gone.mp4");
  expect(names(there.text)).toBe(false);
});

it("keeps FFmpeg's own words about a failed render on this computer", async () => {
  workspace.ctx.repos.renders.put({ id: "rnd_failed", projectId: project, version: "v1", kind: "full", quality: "preview", key: "k", range: null, state: "failed", progress: 0, path: null,
    error: "Scarlet can’t find “Gone”.", errorDetail: `Error opening input file ${join(root, "Client X", "gone.mp4")}.`, createdAt: new Date().toISOString() });
  for (const path of ["/renders/rnd_failed", `/projects/${project}/renders`]) {
    expect(names((await ask(false, path)).text), path).toBe(true);
    const there = await ask(true, path);
    expect(there.text, path).toContain("Scarlet can’t find “Gone”.");
    expect(names(there.text), path).toBe(false);
  }
});

it("shows another computer what a run did and why it stopped without the folders it worked in", async () => {
  const { repos } = workspace.ctx, file = join(root, "Client X", "notes.md");
  const task = repos.tasks.put({ id: "tsk_run", projectId: project, kind: "edit", instruction: "Cut the pauses", agent: AgentId.options[0], state: "failed",
    createdAt: new Date().toISOString(), createdBy: { type: "human", name: "Editor" }, context: {}, hostId: null, changeIds: [], question: null, summary: null,
    error: `ENOENT: no such file or directory, open '${file}'` });
  repos.taskEvents.append({ id: "evt_read", taskId: task.id, at: task.createdAt, type: "tool", text: "Read " + JSON.stringify({ file_path: file }), data: { input: { file_path: file } } });
  repos.taskEvents.append({ id: "evt_retry", taskId: task.id, at: task.createdAt, type: "log", text: `Couldn’t read '${file}'. Trying again.`, data: { kind: "connection" } });
  const path = "/tasks/tsk_run";
  expect(names((await ask(false, path)).text)).toBe(true);
  const there = await ask(true, path);
  expect(JSON.parse(there.text)).toMatchObject({
    task: { error: "ENOENT: no such file or directory, open 'notes.md'" },
    events: [{ text: 'Read {"file_path":"notes.md"}', data: { input: { file_path: "notes.md" } } }, { text: "Couldn’t read 'notes.md'. Trying again." }],
  });
  expect(names(there.text)).toBe(false);
});

it("gives another computer what a model and the editor wrote word for word", async () => {
  const { repos } = workspace.ctx, at = new Date().toISOString();
  // A command or a speech sound looks like the start of a path, which would take the words up to the last slash with it.
  const said = "He runs /usr/bin/git and/or stops. The /s/ of “so” is clipped, so the second take stays.";
  // The window there sends a waiting cut's reason back when the editor moves the cut, and it is saved here.
  repos.changes.put(Change.parse({ id: "chg_cuts", projectId: project, fromVersion: "ver_a", toVersion: "ver_b", createdAt: at, description: "Cut the retake.", author: { type: "agent", name: "Scarlet" },
    reason: said, rejectReason: said, state: "rejected", cutReasons: [{ start: 1, end: 2, reason: said }], cutAssessments: [{ index: 0, start: 1, end: 2, verdict: "ask", reason: said }],
    timelineEdits: [{ label: "Retake", range: { start: 1, end: 1 }, reason: said }] }));
  repos.tasks.put({ id: "tsk_said", projectId: project, kind: "edit", instruction: "Cut the retakes", agent: AgentId.options[0], state: "done", createdAt: at, createdBy: { type: "human", name: "Editor" },
    context: {}, hostId: null, changeIds: [], question: null, summary: said });
  // A progress note, then a message as the model wrote it. The chat leaves out the message that repeats the summary.
  repos.taskEvents.append({ id: "evt_note", taskId: "tsk_said", at, type: "log", text: said, data: { kind: "editor_progress", excerpt: said } });
  repos.taskEvents.append({ id: "evt_message", taskId: "tsk_said", at, type: "log", text: said });
  for (const path of [`/projects/${project}/changes`, "/tasks/tsk_said"]) {
    const here = await ask(false, path), there = await ask(true, path);
    expect(here.text, path).toContain(said);
    expect(JSON.parse(there.text), path).toEqual(JSON.parse(here.text));
  }
});

it.each([
  ["EACCES: permission denied, open '/Users/sam/Client X/take 1.mp4'", "EACCES: permission denied, open 'take 1.mp4'"],
  ["EPERM: operation not permitted, open 'D:\\Client X\\take.mp4'", "EPERM: operation not permitted, open 'take.mp4'"],
  ["EPERM: operation not permitted, open '\\\\studio\\media\\Client X\\take.mp4'", "EPERM: operation not permitted, open 'take.mp4'"],
  ["EACCES: permission denied, mkdir '/Volumes/Work/Client X'", "EACCES: permission denied, mkdir '…'"],
  ["EXDEV: cross-device link not permitted, rename '/Users/sam/Client X/a.mp4' -> '/Volumes/Work/Client X/b.mp4'", "EXDEV: cross-device link not permitted, rename 'b.mp4'"],
  ["/Users/sam/Client X/take.mp4: No such file or directory", "take.mp4: No such file or directory"],
  ["Error opening input file /Users/sam/Client X/take.mp4.\nError opening input files: No such file", "Error opening input file take.mp4.\nError opening input files: No such file"],
  // A quoted path ends with its quotes, and what follows stays.
  ['Write {"file_path":"/Users/sam/Client X/index.html","content":"<p>a</p>"}', 'Write {"file_path":"index.html","content":"<p>a</p>"}'],
  ["Reading `/Users/sam/Client X/script.md` for names. The intro/outro split is at 3:04.", "Reading `script.md` for names. The intro/outro split is at 3:04."],
  // Cut short to fit a line.
  ["EACCES: permission denied, open '/Users/sam/Client", "EACCES: permission denied, open '…"],
  // Nothing here is a folder on this computer.
  ["Couldn’t download https://example.com/a/b/take.mp4", undefined],
  ["no route for GET /api/projects/prj_one/changes/chg_one", undefined],
  ["Use /shorts or /captions, 16/9 and/or 30000/1001 fps, in media/take.mp4", undefined],
])("takes this computer's folders out of what went wrong: %s", async (message, sent = message) => {
  expect(await peerJson({ error: { code: "failed", message } }).json()).toEqual({ error: { code: "failed", message: sent } });
});
