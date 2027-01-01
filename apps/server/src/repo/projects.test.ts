import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Task } from "@scarlet/shared";
import { applyOps, Change, createProject, timelineFromKeepRanges, type TimelineOp } from "@scarlet/timeline";
import { ensureBranchSettings } from "../dbMigrations.js";
import { openDb, type Db } from "../db.js";
import { createRepos, type Repos } from "./index.js";

let db: Db;
let repos: Repos;

beforeEach(() => {
  db = openDb(":memory:");
  repos = createRepos(db);
});
afterEach(() => {
  vi.useRealTimers();
  db.close();
});

it("backfills existing mix identities once and assigns one to inserts from an older engine", () => {
  const project = repos.projects.insert(createProject("Interview"));
  db.exec("DROP TRIGGER identify_cut_branch; DROP INDEX cut_branch_identity; ALTER TABLE cut_branches DROP COLUMN branch_id;");
  db.prepare("INSERT INTO cut_branches (project_id, name) VALUES (?, ?)").run(project.id, "Promo");
  ensureBranchSettings(db);
  const ids = () => db.prepare("SELECT branch_id FROM cut_branches ORDER BY name").all().map(row => row.branch_id);
  const original = ids();
  expect(original).toHaveLength(2);
  expect(original.every(id => typeof id === "string" && id.length === 32)).toBe(true);
  expect(new Set(original).size).toBe(2);
  ensureBranchSettings(db);
  expect(ids()).toEqual(original);
  db.prepare("INSERT INTO cut_branches (project_id, name) VALUES (?, ?)").run(project.id, "Short");
  expect(new Set(ids()).size).toBe(3);
});

it("orders project snapshots even for writes by an older engine that leave Last edited alone", () => {
  const project = repos.projects.insert(createProject("Interview"));
  db.prepare("UPDATE projects SET media_paused = 1 WHERE id = ?").run(project.id);
  const paused = repos.projects.get(project.id)!;
  expect(paused).toMatchObject({ rowRevision: 1, mediaPaused: true, updatedAt: project.updatedAt });

  const renamed = repos.projects.update(project.id, { name: "Renamed interview" });
  expect(renamed).toMatchObject({ rowRevision: 2, updatedAt: project.updatedAt });
  repos.projects.saveCompletedThreads(project.id, { thread_a: "filed" });
  expect(repos.projects.header(project.id)).toMatchObject({ rowRevision: 3, completedThreads: { thread_a: "filed" } });
});

it("moves Last edited only when the video changes, and lists a renamed, archived, paused or restored project where it was", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2030-01-07T09:00:00Z"));
  const older = repos.projects.insert(createProject("Older"));
  vi.setSystemTime(new Date("2030-01-09T09:00:00Z"));
  const newer = repos.projects.insert(createProject("Newer"));
  const listed = () => repos.projects.summaries().map(p => [p.name, p.updatedAt]);
  const start = [["Newer", "2030-01-09T09:00:00.000Z"], ["Older", "2030-01-07T09:00:00.000Z"]];
  expect(listed()).toEqual(start);

  vi.setSystemTime(new Date("2030-01-10T12:00:00Z"));
  expect(repos.projects.update(older.id, { archived: true })).toMatchObject({ archived: true, updatedAt: older.updatedAt });
  repos.projects.update(older.id, { archived: false });
  repos.projects.update(older.id, { mediaPaused: true });
  repos.projects.update(older.id, { mediaPaused: false });
  // A setting sent back as it already is changes nothing in the video.
  repos.projects.update(older.id, { settings: { fps: older.settings.fps } });
  repos.projects.update(older.id, { head: null });
  repos.projects.softDelete(older.id);
  repos.projects.restore(older.id);
  expect(listed()).toEqual(start);
  expect(repos.projects.update(older.id, { name: "Renamed" })).toMatchObject({ name: "Renamed", updatedAt: older.updatedAt });
  expect(listed()).toEqual([start[0], ["Renamed", "2030-01-07T09:00:00.000Z"]]);

  // A setting that changes the video is an edit, and so is a new head.
  expect(repos.projects.update(older.id, { settings: { fps: 24 } }).updatedAt).toBe("2030-01-10T12:00:00.000Z");
  expect(listed().map(([name]) => name)).toEqual(["Renamed", "Newer"]);
  vi.setSystemTime(new Date("2030-01-11T12:00:00Z"));
  expect(repos.projects.update(newer.id, { head: "ver_1" })).toMatchObject({ head: "ver_1", updatedAt: "2030-01-11T12:00:00.000Z" });
  expect(listed().map(([name]) => name)).toEqual(["Newer", "Renamed"]);
});

it("moves Last edited when a file is added, not as an added file's import, transcript or labels are saved", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2030-01-07T09:00:00Z"));
  const project = repos.projects.insert(createProject("Interview"));
  const edited = () => repos.projects.summaries()[0]!.updatedAt;
  vi.setSystemTime(new Date("2030-01-08T09:00:00Z"));
  const asset = { id: "camera", name: "Camera", path: "camera.mov", kind: "video" as const, duration: 60 };
  repos.projects.putMedia(project.id, asset, "ingesting");
  expect(edited()).toBe("2030-01-08T09:00:00.000Z");

  // Its import finishing, a transcript linked and voice roles saved all update the same file.
  vi.setSystemTime(new Date("2030-01-09T09:00:00Z"));
  repos.projects.putMedia(project.id, asset, "ready");
  repos.projects.putMedia(project.id, { ...asset, transcriptId: "trn_1" }, "ready");
  repos.projects.putMedia(project.id, { ...asset, transcriptId: "trn_1", voiceRoles: { me: 1, other: 2 } }, "ready");
  expect(edited()).toBe("2030-01-08T09:00:00.000Z");
});

it("counts for the library what the project's chat counts: a pass's calls that still wait, and a question as one", () => {
  const project = repos.projects.insert(createProject("Interview"));
  const count = () => repos.projects.summaries()[0]!.pendingChanges;
  const task = (id: string, fields: Record<string, unknown> = {}) => repos.tasks.put(Task.parse({ id, projectId: project.id, kind: "edit", agent: "claude",
    instruction: "/first-cut-dialogue", state: "done", createdBy: { type: "human", name: "Editor" }, createdAt: new Date(0).toISOString(), ...fields }));
  expect(count()).toBe(0);

  // A pass that staged eight cuts and asks about five of them.
  task("run");
  const cuts = Array.from({ length: 8 }, (_, i) => ({ start: i * 10, end: i * 10 + 1, reason: "Retake" }));
  const pass = repos.changes.put(Change.parse({ id: "pass", projectId: project.id, threadId: "run", taskId: "run", intent: "suggestion", description: "Dialogue pass",
    fromVersion: "v0", toVersion: "v1", author: { type: "agent", name: "Scarlet" }, state: "ready", createdAt: new Date(1000).toISOString(), cutReasons: cuts,
    cutAssessments: cuts.map((cut, index) => ({ index, ...cut, verdict: index < 5 ? "ask" : "cut" })) }));
  expect(count()).toBe(5);
  repos.changes.put({ ...pass, cutChoices: [{ index: 0, start: 0, end: 1, choice: "cut" }, { index: 1, start: 10, end: 11, choice: "keep" }] });
  expect(count()).toBe(3);

  // One call sent back: no proposal is ready while Scarlet revises it, and the pass's other calls still wait.
  repos.changes.put({ ...pass, state: "revising" });
  const revision = task("revision", { kind: "revise", state: "queued", context: { threadId: "run", changeId: "pass", cutIndex: 4 }, createdAt: new Date(2000).toISOString() });
  expect(count()).toBe(4);
  // Another one sent back beside it, and Scarlet asks about both: each waits on its own answer, and so do the other three.
  repos.tasks.put({ ...revision, state: "waiting_for_user", question: "Which take?" });
  const beside = task("beside", { kind: "revise", state: "waiting_for_user", question: "Keep the laugh?", context: { threadId: "run", changeId: "pass", cutIndex: 3 },
    createdAt: new Date(2500).toISOString() });
  expect(count()).toBe(5);
  // A number saved when a conversation's questions counted as one is worked out again.
  db.exec("UPDATE project_review_counts SET format = 1, pending = 4");
  expect(createRepos(db).projects.summaries()[0]!.pendingChanges).toBe(5);
  for (const sent of [revision, beside]) repos.tasks.put({ ...sent, state: "cancelled" });
  expect(count()).toBe(0);

  // A question waits with nothing proposed at all.
  task("ask", { instruction: "Add a title card for each guest.", state: "waiting_for_user", question: "Which guests?", createdAt: new Date(3000).toISOString() });
  expect(count()).toBe(1);
});

it("counts only the latest manual revision until it is kept, even in an otherwise settled project", () => {
  const { id: projectId } = repos.projects.insert(createProject("Interview"));
  const count = () => repos.projects.summaries(projectId)[0]!.pendingChanges;
  const caption = { label: "Opening caption", range: { start: 2, end: 5 } };
  const author = { type: "human" as const, name: "Editor" };
  const original = repos.changes.put(Change.parse({ id: "original", projectId, threadId: "request", description: caption.label,
    state: "approved", author: { type: "agent", name: "Scarlet" }, fromVersion: "v0", toVersion: "v1",
    createdAt: new Date(0).toISOString(), timelineEdits: [caption] }));
  expect(count()).toBe(0);
  repos.tasks.put(Task.parse({ id: "revision", projectId, kind: "edit", agent: "claude", instruction: "Hold it longer",
    context: { threadId: "request", changeId: original.id, editIndex: 0 }, state: "done", createdBy: author, createdAt: new Date(1000).toISOString() }));
  const earlier = repos.changes.put({ ...original, id: "revised", taskId: "revision", fromVersion: "v1", toVersion: "v2",
    createdAt: new Date(2000).toISOString(), timelineEdits: [{ ...caption, replaces: { changeId: original.id, spot: 0 } }] });
  // Saved before manual revisions asked for review, it stays settled.
  expect(count()).toBe(0);
  const revised = repos.changes.put({ ...earlier, manualRevision: true });
  expect(count()).toBe(1);
  const keep = [{ threadId: "request", spot: 0, at: new Date(3000).toISOString() }];
  repos.changes.put({ ...revised, kept: keep });
  expect(count()).toBe(0);
  const dragged = repos.changes.put({ ...original, id: "dragged", author, fromVersion: "v2", toVersion: "v3",
    createdAt: new Date(4000).toISOString(), timelineEdits: [{ ...caption, replaces: { changeId: revised.id, spot: 0 } }] });
  expect(count()).toBe(1);
  repos.changes.put({ ...dragged, rejects: true });
  expect(count()).toBe(0);
});

it("sends how long each project's video runs with the library, and works out a head saved before lengths were kept", () => {
  const cut = repos.projects.insert(createProject("Cut"));
  const fresh = repos.projects.insert(createProject("Fresh"));
  const timeline = { ...timelineFromKeepRanges(cut.id, "camera", [{ start: 0, end: 1002 }]), version: "ver_cut" };
  repos.versions.insert({ version: "ver_cut", projectId: cut.id, parent: null, timeline, changeId: null, createdAt: new Date(0).toISOString() });
  repos.projects.update(cut.id, { head: "ver_cut" });
  const lengths = () => Object.fromEntries(repos.projects.summaries().map(p => [p.name, p.duration]));
  // A project with no video yet has no length.
  expect(lengths()).toEqual({ Cut: 1002, Fresh: undefined });
  db.prepare("UPDATE timeline_versions SET duration = NULL WHERE version = 'ver_cut'").run();
  expect(lengths()).toEqual({ Cut: 1002, Fresh: undefined });
  expect(db.prepare("SELECT duration FROM timeline_versions WHERE version = 'ver_cut'").get()).toEqual({ duration: 1002 });
  // A head the library holds no version for has none either.
  repos.projects.update(fresh.id, { head: "ver_gone" });
  expect(lengths()).toEqual({ Cut: 1002, Fresh: undefined });
});

it("keeps a project's threads until one of its edits, requests or notes changes, and only what committed", () => {
  const project = repos.projects.insert(createProject("Interview"));
  const task = (id: string, fields: Record<string, unknown> = {}) => repos.tasks.put(Task.parse({ id, projectId: project.id, kind: "edit", agent: "claude",
    instruction: "Tighten the intro", state: "done", createdBy: { type: "human", name: "Editor" }, createdAt: new Date(0).toISOString(), ...fields }));
  task("first");
  const threads = repos.projects.threads(project.id);
  expect(threads.map(t => t.id)).toEqual(["first"]);
  const reads = vi.spyOn(db, "prepare");
  expect(repos.projects.threads(project.id)).toBe(threads);
  expect(reads.mock.calls.filter(([sql]) => /FROM (changes|tasks|notes)\b/.test(sql))).toEqual([]);
  reads.mockRestore();

  // A request saved inside a transaction is seen there, and isn't kept when the transaction rolls back.
  expect(() => db.transaction(() => {
    task("second", { createdAt: new Date(1000).toISOString() });
    expect(repos.projects.threads(project.id).map(t => t.id)).toEqual(["first", "second"]);
    throw Error("rollback");
  })()).toThrow("rollback");
  expect(repos.projects.threads(project.id).map(t => t.id)).toEqual(["first"]);

  // Another engine's write, made in SQL, counts as well.
  db.prepare("UPDATE tasks SET json = json_set(json, '$.instruction', 'Tighten the outro') WHERE id = 'first'").run();
  expect(repos.projects.threads(project.id)[0]!.title).toContain("outro");
  task("second", { createdAt: new Date(1000).toISOString() });
  expect(repos.projects.threads(project.id).map(t => t.id)).toEqual(["first", "second"]);
  // A transcription isn't a request, and leaves the threads as they were.
  const kept = repos.projects.threads(project.id);
  task("words", { kind: "transcribe", agent: "api", createdAt: new Date(2000).toISOString() });
  expect(repos.projects.threads(project.id)).toBe(kept);
});

it("skips saved timelines for ordinary markers but checks a moved to-do against the video", () => {
  const { id } = repos.projects.insert(createProject("Interview"));
  const createdAt = new Date(0).toISOString();
  const start = { ...timelineFromKeepRanges(id, "camera", [{ start: 0, end: 60 }]), version: "v0" };
  start.markers.push({ id: "todo", time: 5, kind: "todo", text: "Add the opening", resolved: false });
  repos.versions.insert({ version: start.version, projectId: id, parent: null, timeline: start, changeId: null, createdAt });
  function save(parent: typeof start, version: string, ops: TimelineOp[]) {
    const timeline = { ...applyOps(parent, ops), version };
    repos.versions.insert({ version, projectId: id, parent: parent.version, timeline, changeId: version, createdAt });
    repos.projects.update(id, { head: version });
    repos.changes.put(Change.parse({
      id: version, projectId: id, state: "approved", fromVersion: parent.version, toVersion: version,
      description: "Mark the opening", author: { type: "agent", name: "Scarlet" }, createdAt, ops,
      timelineEdits: [{ label: "Opening", range: { start: 10, end: 10 } }],
    }));
    return timeline;
  }
  const marked = save(start, "v1", [
    { op: "addMarker", marker: { id: "note", time: 10, text: "Good take", kind: "note", resolved: false } },
    { op: "addMarker", marker: { id: "chapter", time: 10, text: "Opening", kind: "chapter", resolved: false } },
  ]);
  const read = vi.spyOn(repos.versions, "get");
  const tasks = vi.spyOn(repos.tasks, "select");
  const notes = vi.spyOn(repos.notes, "select");
  expect(repos.projects.summaries(id)[0]!.pendingChanges).toBe(0);
  expect(read).not.toHaveBeenCalled();
  expect(tasks).not.toHaveBeenCalled();
  expect(notes).not.toHaveBeenCalled();

  // Moving a marker needn't repeat its kind or the words that ask the editor to act.
  save(marked, "v2", [{ op: "updateMarker", markerId: "todo", patch: { time: 10 } }]);
  expect(repos.projects.summaries(id)[0]!.pendingChanges).toBe(1);
});

it("reads a shared version once when counting consecutive requests in the library", () => {
  const { id } = repos.projects.insert(createProject("Interview"));
  for (let i = 0; i <= 3; i++) {
    const version = "v" + i, parent = i ? "v" + (i - 1) : null;
    const createdAt = new Date(i * 1000).toISOString();
    const timeline = { ...timelineFromKeepRanges(id, "camera", [{ start: 0, end: 60 }]), version };
    repos.versions.insert({ version, projectId: id, parent, timeline, changeId: i ? "change" + i : null, createdAt });
    if (parent) repos.changes.put(Change.parse({
      id: "change" + i, projectId: id, threadId: "thread" + i, state: "approved", fromVersion: parent, toVersion: version,
      description: "Mark a passage", author: { type: "agent", name: "Scarlet" }, createdAt,
      timelineEdits: [{ label: "Passage", range: { start: i, end: i + 1 }, check: "Check this passage." }],
    }));
  }
  repos.projects.update(id, { head: "v3" });
  const read = vi.spyOn(repos.versions, "get");
  expect(repos.projects.summaries(id)[0]!.pendingChanges).toBe(3);
  expect(read.mock.calls.filter(([, v]) => v === "v1")).toHaveLength(1);

  // An empty in-memory cache still needs no timelines. A missing head changes which edits count.
  const fresh = createRepos(db);
  const reread = vi.spyOn(fresh.versions, "get");
  expect(fresh.projects.summaries(id)[0]!.pendingChanges).toBe(3);
  expect(reread).not.toHaveBeenCalled();
  db.exec("DELETE FROM timeline_versions WHERE version = 'v3'");
  fresh.projects.summaries(id);
  expect(reread.mock.calls.map(([project, version]) => [project, version])).toContainEqual([id, "v3"]);
});

it("counts unkept flagged edits and to-do markers on approved changes, updates when kept/unkept, and scopes by active branch", () => {
  const project = repos.projects.insert(createProject("Video"));
  const count = () => repos.projects.summaries(project.id)[0]!.pendingChanges;
  const v0 = { ...timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 100 }]), version: "ver_0" };
  const v1 = { ...timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 100 }]), version: "ver_1" };
  const vShort = { ...timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 30 }]), version: "ver_short" };
  repos.versions.insert({ version: "ver_0", projectId: project.id, parent: null, timeline: v0, changeId: null, createdAt: new Date(0).toISOString() });
  repos.versions.insert({ version: "ver_1", projectId: project.id, parent: "ver_0", timeline: v1, changeId: "chg_flagged", createdAt: new Date(1000).toISOString() });
  repos.versions.insert({ version: "ver_short", projectId: project.id, parent: "ver_1", timeline: vShort, changeId: null, createdAt: new Date(2000).toISOString() });
  repos.projects.update(project.id, { head: "ver_1" });

  repos.tasks.put(Task.parse({
    id: "tsk_main", projectId: project.id, kind: "edit", agent: "codex", instruction: "First cut", state: "done",
    context: { threadId: "tsk_main", branch: "main" },
    createdBy: { type: "human", name: "Editor" }, createdAt: new Date(500).toISOString(),
  }));
  const flagged = repos.changes.put(Change.parse({
    id: "chg_flagged", projectId: project.id, threadId: "tsk_main", taskId: "tsk_main",
    description: "Applied edits", fromVersion: "ver_0", toVersion: "ver_1",
    author: { type: "agent", name: "Scarlet" }, state: "approved", createdAt: new Date(1000).toISOString(),
    timelineEdits: [
      { label: "Opening take", range: { start: 0, end: 5 }, check: "Check the opening take." },
      { label: "Sponsor segment", range: { start: 50, end: 50 } },
    ],
    ops: [{ op: "addMarker", marker: { id: "todo_sponsor", time: 50, kind: "todo", text: "Insert sponsor.", resolved: false } }],
  }));

  // No ready changes and no pending tasks, yet both the flagged edit and to-do marker wait on the editor.
  expect(count()).toBe(2);

  // Keeping one drops the count to 1; keeping both drops it to 0; unkeeping restores it.
  repos.changes.put({ ...flagged, kept: [{ spot: 0, threadId: "tsk_main", at: new Date(1500).toISOString() }] });
  expect(count()).toBe(1);
  repos.changes.put({ ...flagged, kept: [
    { spot: 0, threadId: "tsk_main", at: new Date(1500).toISOString() },
    { spot: 1, threadId: "tsk_main", at: new Date(1600).toISOString() },
  ] });
  expect(count()).toBe(0);
  repos.changes.put({ ...flagged, kept: [] });
  expect(count()).toBe(2);

  // Switching to a clean branch ("short 1") invalidates the cached count and reports 0 for that branch.
  db.prepare("INSERT INTO cut_branches (project_id, name, head, settings) VALUES (?, ?, ?, ?)")
    .run(project.id, "short 1", "ver_short", JSON.stringify(project.settings));
  db.prepare("UPDATE projects SET branch = 'short 1', head = 'ver_short' WHERE id = ?").run(project.id);
  const read = vi.spyOn(repos.versions, "get");
  expect(count()).toBe(0);
  expect(read).not.toHaveBeenCalled();
  db.prepare("UPDATE projects SET branch = 'main', head = 'ver_1' WHERE id = ?").run(project.id);
  expect(count()).toBe(2);
});

function addSuggestion(library: Repos) {
  const { id } = library.projects.insert(createProject("Interview"));
  return library.changes.put(Change.parse({
    id: "suggestion", projectId: id, threadId: "intro", intent: "suggestion", description: "Trim the intro",
    fromVersion: "v0", toVersion: "v1", state: "ready", createdAt: new Date(0).toISOString(),
    author: { type: "human", name: "Editor" },
  }));
}

it("shares a cold library read and rechecks work changed or deleted while it yielded", async () => {
  const suggestion = addSuggestion(repos);
  const read = vi.spyOn(repos.changes, "select");
  const sync = vi.spyOn(repos.projects, "summaries");
  const first = repos.projects.librarySummaries();
  expect(repos.projects.librarySummaries()).toBe(first);
  expect(read).toHaveBeenCalledTimes(1);
  repos.changes.put({ ...suggestion, state: "approved" });
  expect((await first)[0]!.pendingChanges).toBe(0);
  expect(read).toHaveBeenCalledTimes(2);
  expect(sync).not.toHaveBeenCalled();

  repos.changes.put(suggestion);
  const next = repos.projects.librarySummaries();
  repos.projects.remove(suggestion.projectId);
  expect(await next).toEqual([]);
  expect(db.prepare("SELECT * FROM project_review_counts").all()).toEqual([]);
});

it("lists projects when counts cannot be saved and respects changes made by another engine", async () => {
  const directory = mkdtempSync(join(tmpdir(), "scarlet-library-"));
  const path = join(directory, "library.db");
  const writer = openDb(path);
  const reader = openDb(path);
  try {
    const editing = createRepos(writer);
    const library = createRepos(reader);
    const suggestion = addSuggestion(editing);
    const count = async () => (await library.projects.librarySummaries())[0]!.pendingChanges;
    writer.exec("BEGIN IMMEDIATE");
    try {
      expect(await count()).toBe(1);
      expect(reader.pragma("busy_timeout", { simple: true })).toBe(5000);
    } finally {
      writer.exec("ROLLBACK");
    }
    reader.pragma("query_only = ON");
    expect(await count()).toBe(1);
    expect(reader.prepare("SELECT * FROM project_review_counts").all()).toEqual([]);
    reader.pragma("query_only = OFF");
    expect(await count()).toBe(1);

    const read = vi.spyOn(editing.changes, "select");
    expect(editing.projects.summaries()[0]!.pendingChanges).toBe(1);
    expect(read).not.toHaveBeenCalled();
    editing.changes.put({ ...suggestion, state: "approved" });
    expect(await count()).toBe(0);
    expect(() => writer.transaction(() => {
      editing.changes.put(suggestion);
      expect(editing.projects.summaries()[0]!.pendingChanges).toBe(1);
      throw Error("rollback");
    })()).toThrow("rollback");
    expect(await count()).toBe(0);
  } finally {
    reader.close();
    writer.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

it("keeps a saved count through media progress but not a new visual classification", async () => {
  const { projectId } = addSuggestion(repos);
  const asset = { id: "photo", name: "Photo", path: "frame.png", kind: "image" as const };
  repos.projects.putMedia(projectId, asset, "ingesting");
  const read = vi.spyOn(repos.changes, "select");
  await repos.projects.librarySummaries();
  repos.projects.putMedia(projectId, { ...asset, preparation: { stage: "preview", fraction: 0.5 } }, "ingesting");
  await repos.projects.librarySummaries();
  expect(read).toHaveBeenCalledTimes(1);
  repos.projects.putMedia(projectId, { ...asset, name: "Screenshot" }, "ready");
  await repos.projects.librarySummaries();
  expect(read).toHaveBeenCalledTimes(2);
});

it("finishes a library read during continuous edits without caching a superseded count", async () => {
  const { projectId } = addSuggestion(repos);
  const select = repos.changes.select.bind(repos.changes);
  const read = vi.spyOn(repos.changes, "select").mockImplementation((...args) => {
    if (read.mock.calls.length > 2) throw Error("unbounded recount");
    const changes = select(...args);
    db.prepare("UPDATE projects SET review_revision = review_revision + 1 WHERE id = ?").run(projectId);
    return changes;
  });
  expect((await repos.projects.librarySummaries())[0]!.pendingChanges).toBe(1);
  expect(read).toHaveBeenCalledTimes(2);
  expect(db.prepare("SELECT * FROM project_review_counts").all()).toEqual([]);
});

it("omits project detail columns in summarySteps while preserving header fields and review counts", () => {
  const suggestion = addSuggestion(repos);
  const { projectId } = suggestion;
  repos.projects.saveStyleGuide(projectId, { name: "Brand", text: "G".repeat(10_000), savedAt: "2026-12-01T00:00:00.000Z" });
  repos.projects.saveCompletedThreads(projectId, { done_thread: "filed" });
  repos.projects.setEditingPaused(projectId, true);
  repos.projects.update(projectId, {
    mediaPaused: true,
    archived: true,
    chatModel: { agent: "claude", model: "sample-model" },
  });
  repos.projects.putMedia(projectId, { id: "cam", name: "Cam.mp4", kind: "video", path: "cam.mp4", duration: 6 }, "ready");
  const full = repos.projects.header(projectId)!;

  const indexed = vi.spyOn(db, "indexed");
  const [summary] = repos.projects.summaries();
  expect(repos.projects.summaries(projectId)).toEqual([summary]);
  try {
    expect(indexed).toHaveBeenCalled();
    for (const [sql] of indexed.mock.calls) {
      if (!sql.includes("FROM projects p")) continue;
      expect(sql).not.toMatch(/\bp\.\*/);
      expect(sql).not.toMatch(/\b(style_guide|media_folders|reference_files|chat_model|branch_id)\b/);
      expect(sql).toContain("p.review_revision");
    }
  } finally { indexed.mockRestore(); }
  const { styleGuide: _sg, chatModel: _cm, mediaFolders: _mf, referenceFiles: _rf, branchId: _bi, ...expectedHeader } = full;
  expect(summary).toEqual({
    ...expectedHeader,
    mediaCount: 1,
    pendingChanges: 1,
    openNotes: 0,
    poster: { mediaId: "cam", time: 2 },
    duration: undefined,
  });
  expect(summary).not.toHaveProperty("styleGuide");
  expect(summary).not.toHaveProperty("chatModel");
  expect(summary?.branchId).toBeUndefined();

  // Updating review_revision invalidates the cached count read by summarySteps.
  repos.changes.put({ ...suggestion, state: "approved" });
  expect(repos.projects.summaries(projectId)[0]!.pendingChanges).toBe(0);
});
