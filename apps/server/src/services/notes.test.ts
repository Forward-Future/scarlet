import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createProject, type Project } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "../app.js";
import { localUser } from "../auth.js";
import { proposeChange } from "./changes.js";
import { createNote } from "./notes.js";
import { taskPrompt } from "./taskPrompts.js";
import { createTask } from "./tasks.js";

let dataDir: string;
let app: ScarletApp;
let project: Project;

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "scarlet-note-log-"));
  app = createApp({ dataDir, env: {}, log: () => {} });
  project = app.ctx.repos.projects.insert(createProject("Long interview"));
});
afterEach(async () => {
  await app.ctx.close();
  await rm(dataDir, { recursive: true, force: true });
});

it("writes a note's time in the full history with hours past the first one", async () => {
  const user = localUser(app.ctx);
  // What the log says about a note made at this time.
  const logged = async (time: number) => {
    const { note } = await createNote(app.ctx, user, project.id, { time, text: "Check this" });
    return app.ctx.repos.activity.select("project_id = ?", [project.id]).find(entry => entry.data.noteId === note.id)?.summary;
  };
  expect(await logged(63.4)).toBe(`${user.name} noted at 1:03: “Check this”`);
  expect(await logged(3599)).toBe(`${user.name} noted at 59:59: “Check this”`);
  // 75 minutes in reads as the player's clock does, not as 75:03.
  expect(await logged(4503.2)).toBe(`${user.name} noted at 1:15:03: “Check this”`);
});

it("keeps a note on a raw file for every later request, at its time in the file, until the editor takes it off", async () => {
  const user = localUser(app.ctx);
  app.ctx.repos.projects.putMedia(project.id, { id: "acam", name: "A-cam interview.mp4", path: "acam.mp4", kind: "video", duration: 760, hasAudio: true }, "ready");
  const { note, task } = await createNote(app.ctx, user, project.id, { mediaId: "acam", time: 312, text: "Great laugh. Keep all of it." });
  // Kept for later: nothing is sent to a model, and the time stays the file's own.
  expect(task).toBeUndefined();
  expect(note).toMatchObject({ mediaId: "acam", time: 312, state: "open" });
  expect(app.ctx.repos.activity.select("project_id = ?", [project.id]).find(e => e.data.noteId === note.id)?.summary)
    .toBe(`${user.name} noted at 5:12 in A-cam interview.mp4: “Great laugh. Keep all of it.”`);
  await createNote(app.ctx, user, project.id, { mediaId: "acam", time: 130, end: 185, text: "Phone rings and we start over" });

  const request = () => createTask(app.ctx, { projectId: project.id, kind: "edit", agent: "claude", instruction: "Make a first cut", context: {}, createdBy: { type: "human", name: "Editor" } });
  const prompt = taskPrompt(app.ctx, request()).instruction;
  expect(prompt).toContain("# The editor's notes on the raw files");
  expect(prompt).toContain('- "A-cam interview.mp4" (acam):\n  - at 130.00–185.00 s: "Phone rings and we start over"\n  - at 312.00 s: "Great laugh. Keep all of it."');
  // They aren't counted as review notes to list as well.
  expect(prompt).toContain("The project has no open review notes.");

  // Taken off, a note is no longer read.
  app.ctx.repos.notes.put({ ...note, state: "dismissed" });
  expect(taskPrompt(app.ctx, request()).instruction).not.toContain("Great laugh");
});

it("leaves a note on a raw file open when an edit names it, and resolves the timeline note it answers", async () => {
  const user = localUser(app.ctx);
  app.ctx.repos.projects.putMedia(project.id, { id: "acam", name: "A-cam interview.mp4", path: "acam.mp4", kind: "video", duration: 760, hasAudio: true }, "ready");
  const { note: onFile } = await createNote(app.ctx, user, project.id, { mediaId: "acam", time: 3, text: "Never use the first take" });
  const { note: onTimeline } = await createNote(app.ctx, user, project.id, { time: 0, text: "Mark the intro" });
  const { change } = proposeChange(app.ctx, user, project.id, { intent: "requested", autoApprove: true, description: "Mark the intro", noteIds: [onFile.id, onTimeline.id],
    ops: [{ op: "addMarker", marker: { id: "intro", time: 0, text: "Intro" } }] });
  expect(change.state).toBe("approved");
  const state = (id: string) => app.ctx.repos.notes.get(id)?.state;
  expect([state(onFile.id), state(onTimeline.id)]).toEqual(["open", "resolved"]);
  const next = createTask(app.ctx, { projectId: project.id, kind: "edit", agent: "claude", instruction: "Tighten the ending", context: {}, createdBy: { type: "human", name: "Editor" } });
  expect(taskPrompt(app.ctx, next).instruction).toContain("Never use the first take");
});

it("refuses a note on a file of another project, and one sent to a model", async () => {
  const user = localUser(app.ctx);
  const other = app.ctx.repos.projects.insert(createProject("Other"));
  app.ctx.repos.projects.putMedia(other.id, { id: "elsewhere", name: "b.mp4", path: "b.mp4", kind: "video", duration: 10, hasAudio: true }, "ready");
  await expect(createNote(app.ctx, user, project.id, { mediaId: "elsewhere", time: 1, text: "Here" })).rejects.toMatchObject({ code: "unknown_media" });
  app.ctx.repos.projects.putMedia(project.id, { id: "acam", name: "a.mp4", path: "a.mp4", kind: "video", duration: 10, hasAudio: true }, "ready");
  await expect(createNote(app.ctx, user, project.id, { mediaId: "acam", time: 1, text: "Here", assignTo: "claude" })).rejects.toMatchObject({ code: "note_on_file_assigned" });
});
