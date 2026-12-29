import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { resolveFontFile, resolveLutFile, resolveWebFontFile, restoredTransitionFile, seekableGraphicsSupported } from "@scarlet/render";
import { TASK_HEADER } from "@scarlet/shared";
import { createProject, timelineFromKeepRanges } from "@scarlet/timeline";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken, editorToken } from "../auth.js";
import { digest } from "../devices/files.js";
import { PEER_HEADER } from "../devices/origin.js";
import { importNames, installRows, type Manifest, manifestForPeer, snapshot, withoutPaths } from "../devices/projectSnapshot.js";
import * as disk from "../services/diskSpace.js";
import { archiveStoredGraphics } from "../services/graphicStorage.js";
import { buildHandoff } from "../services/handoff.js";
import { restoreProjectBackup } from "../services/projectBackup.js";
import * as copies from "../services/steadyCopy.js";
import { projectBusy, pruneCaches } from "../services/storage.js";
import { storeVersion } from "../services/timeline.js";
import { writeTransitionPacks } from "../services/transitions.js";

let dir: string, drive: string, id: string, url: string, workspace: ScarletApp;
const editor = () => ({ Authorization: "Bearer " + editorToken(workspace.ctx) });
const api = (method: string, path: string, body?: unknown, headers: HeadersInit = editor()) =>
  workspace.app.request("/api" + path, { method, body: JSON.stringify(body), headers });
const jobPath = (jobId: string) => "/project-backups/" + jobId;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "scarlet-copy-"));
  drive = join(dir, "drive");
  await mkdir(drive);
  workspace = createApp({ dataDir: join(dir, "library"), env: {}, log: () => {} });
  const { ctx } = workspace;
  id = ctx.repos.projects.insert(createProject("Interview")).id;
  ctx.paths.ensureProject(id);
  url = "/projects/" + id + "/backup";
});

afterEach(async () => {
  letGo();
  vi.useRealTimers();
  vi.restoreAllMocks();
  await workspace.ctx.close();
  await rm(dir, { recursive: true, force: true });
});

async function start(path: string, body: unknown) {
  const response = await api("POST", path, body);
  expect(response.status).toBe(202);
  return jobPath((await response.json()).jobId);
}

async function done(path: string) {
  let copied = 0;
  for (let i = 0; i < 500; i++) {
    const status = await (await api("GET", path)).json();
    expect(status.copied).toBeGreaterThanOrEqual(copied);
    copied = status.copied;
    if (status.result || status.error) return status;
    await delay(10);
  }
  throw new Error("Project copy did not finish");
}

async function backup(includeExport = false) {
  const status = await done(await start(url, { folder: drive, includeExport }));
  expect(status.error).toBeUndefined();
  expect(status.result.bytes).toEqual(status.total);
  expect(status.copied).toEqual(status.total);
  return status.result.folder as string;
}

const restore = async (folder: string) => done(await start("/projects/restore", { folder }));

let letGo = () => {};
/** Starts a backup and holds it at its first file until `go`, or the end of the test. */
async function heldBackup(includeExport = false) {
  const begun = Promise.withResolvers<void>(), held = Promise.withResolvers<void>();
  letGo = held.resolve;
  const copy = copies.steadyCopy;
  const holding = vi.spyOn(copies, "steadyCopy").mockImplementation(async (...args) => {
    begun.resolve();
    await held.promise;
    return copy(...args);
  });
  const path = await start(url, { folder: drive, includeExport });
  await begun.promise;
  return { path, go: () => { holding.mockRestore(); held.resolve(); return done(path); } };
}

/** A graphic Scarlet drew, large enough to be packed once nobody uses the project. */
async function drawnTitle() {
  const { ctx } = workspace;
  const bytes = Buffer.alloc(1024 * 1024 + 1, 17);
  await writeFile(join(ctx.paths.media(id), "med_title.mov"), bytes);
  await mkdir(join(ctx.paths.graphics(id), "gfx_title"), { recursive: true });
  await writeFile(join(ctx.paths.graphics(id), "gfx_title", "index.html"), "<div>Title</div>");
  ctx.repos.projects.putMedia(id, { id: "med_title", name: "Title", kind: "graphic", path: "med_title.mov", duration: 1,
    hash: createHash("sha256").update(bytes).digest("hex"), provenance: { by: "agent" }, graphic: { source: "graphics/gfx_title/index.html" } }, "ready");
  ctx.db.prepare("UPDATE projects SET updated_at = '2025-01-01T00:00:00.000Z'").run();
  vi.spyOn(disk, "freeDiskBytes").mockResolvedValue(100 * 1024 ** 3);
}

async function footage() {
  const { ctx } = workspace;
  const outside = join(dir, "outside.mov");
  await writeFile(outside, "original camera file");
  ctx.repos.projects.putMedia(id, {
    id: "med_camera", name: "Camera.mov", kind: "video", path: outside, storage: "linked", transcriptId: "tr_audio", folder: "Interview/A-roll",
  }, "ready");
  ctx.repos.transcripts.put({ id: "tr_audio", projectId: id, mediaId: "med_camera", segments: [
    { id: "seg_intro", start: 0, end: 1, text: "Welcome", words: [] },
  ] });
  const { version } = storeVersion(ctx, id, timelineFromKeepRanges(id, "med_camera", [{ start: 0, end: 4 }]), { parent: null });
  const next = storeVersion(ctx, id, timelineFromKeepRanges(id, "med_camera", [{ start: 1, end: 4 }]), { parent: version });
  ctx.repos.projects.update(id, { head: next.version });
  return { outside, version: next.version };
}

/** A finished request, with what its model called as the host reports it. */
function asked(...calls: { text: string; data: Record<string, unknown> }[]) {
  const { repos } = workspace.ctx, at = new Date().toISOString();
  repos.tasks.put({ id: "tsk_edit", state: "done", projectId: id, kind: "edit", agent: "codex", createdAt: at,
    createdBy: { type: "human", name: "Editor" }, instruction: "Add our logo", context: {}, hostId: null, changeIds: [], question: null, summary: "Added" });
  calls.forEach((call, i) => repos.taskEvents.append({ id: "ev_" + i, taskId: "tsk_edit", at, type: "tool", ...call }));
}

/** As installed, the library sits in the editor's home folder. */
async function atHome() {
  const home = join(dir, "jane.doe");
  await workspace.ctx.close();
  workspace = createApp({ dataDir: join(home, "Application Support/Scarlet"), env: { HOME: home }, log: () => {} });
  id = workspace.ctx.repos.projects.insert(createProject("Interview")).id;
  workspace.ctx.paths.ensureProject(id);
  url = "/projects/" + id + "/backup";
  return home;
}

/** Another computer's library, for as long as `work` takes. */
async function elsewhere<T>(work: (there: ScarletApp) => T | Promise<T>) {
  const there = createApp({ dataDir: join(dir, randomUUID()), env: {}, log: () => {} });
  try { return await work(there); } finally { await there.ctx.close(); }
}
const open = (there: ScarletApp, folder: string) =>
  restoreProjectBackup(there.ctx, folder, { copied: 0, total: 0 }, new AbortController().signal);

it("copies linked and managed originals, graphic sources, chat, references, transcripts and every cut into an independent editable project", async () => {
  const { ctx } = workspace;
  const { outside, version } = await footage();
  await writeFile(join(ctx.paths.media(id), "med_title.mov"), "title movie");
  await mkdir(join(ctx.paths.graphics(id), "gfx_intro"), { recursive: true });
  await writeFile(join(ctx.paths.graphics(id), "gfx_intro", "index.html"), "<div>Title</div>");
  ctx.repos.projects.putMedia(id, { id: "med_title", kind: "graphic", name: "Intro", path: "med_title.mov",
    graphic: { source: "graphics/gfx_intro/index.html" } }, "ready");
  const attachment = { id: "att_script", name: "Brief.txt", size: 5 };
  await mkdir(join(ctx.paths.attachments(id), attachment.id), { recursive: true });
  await writeFile(join(ctx.paths.attachments(id), attachment.id, attachment.name), "Brief");
  const original = ctx.repos.projects.update(id, {
    mediaFolders: ["Interview/A-roll", "Interview/Unused"], referenceFiles: [{ ...attachment, folder: "Interview" }],
  });
  const at = new Date().toISOString();
  ctx.repos.tasks.put({ id: "tsk_edit", state: "done", projectId: id, kind: "edit", agent: "codex", createdAt: at,
    createdBy: { type: "human", name: "Editor" }, instruction: "Edit my interview", context: { attachments: [attachment] },
    session: { agent: "codex", id: "fixture" }, hostId: "hst_source", changeIds: [], question: null, summary: "Edited" });
  ctx.repos.taskEvents.append({ id: "ev_answer", taskId: "tsk_edit", at, type: "answer", text: "Yes" });
  ctx.repos.notes.put({ id: "note_intro", projectId: id, version, mediaId: "med_camera", time: 1, text: "Use this",
    clipIds: [], author: { type: "human", name: "Editor" }, state: "open", replies: [] });
  await writeFile(join(ctx.paths.renders(id), "rnd_preview.mp4"), "not a final export");
  await writeFile(join(ctx.paths.proxies(id), "cache.mp4"), "cache");
  const save = await backup();
  const indexText = await readFile(join(save, "project.scarlet"), "utf8");
  expect(indexText).not.toContain(outside);
  expect(indexText).not.toContain("fixture");
  expect(await readdir(join(save, "Files"))).toEqual(["attachments", "graphics", "media"]);
  expect(await readdir(save)).not.toContain("Export");
  expect(ctx.repos.projects.get(id)).toEqual(original);
  expect(await readFile(outside, "utf8")).toBe("original camera file");
  await rm(outside);
  for (let i = 0; i < 2; i++) {
    const status = await restore(save);
    expect(status.error).toBeUndefined();
    const copy = status.result.projectId;
    expect(copy).not.toBe(id);
    const project = ctx.repos.projects.get(copy)!;
    expect(project).toMatchObject({ name: "Interview (restored)", mediaFolders: original.mediaFolders, referenceFiles: original.referenceFiles });
    expect(project.branchId).not.toBe(original.branchId);
    const camera = project.media.find(m => m.kind === "video")!;
    expect(camera.id).not.toBe("med_camera");
    expect(camera.folder).toBe("Interview/A-roll");
    expect(camera.storage).not.toBe("linked");
    expect(await readFile(join(ctx.paths.media(copy), camera.path), "utf8")).toBe("original camera file");
    expect(await readFile(join(ctx.paths.media(copy), project.media.find(m => m.kind === "graphic")!.path), "utf8")).toBe("title movie");
    expect(await readFile(join(ctx.paths.graphics(copy), "gfx_intro", "index.html"), "utf8")).toContain("Title");
    expect(await readFile(join(ctx.paths.attachments(copy), attachment.id, attachment.name), "utf8")).toBe("Brief");
    expect(ctx.repos.transcripts.get(camera.transcriptId!)).toMatchObject({ projectId: copy, mediaId: camera.id, segments: [{ text: "Welcome" }] });
    const head = ctx.repos.versions.get(copy, project.head!)!;
    expect(head.timeline.tracks[0]!.clips[0]).toMatchObject({ mediaId: camera.id });
    expect(ctx.repos.versions.get(copy, head.parent!)?.timeline.projectId).toBe(copy);
    const task = ctx.repos.tasks.select("project_id=?", [copy])[0]!;
    expect(task).toMatchObject({ instruction: "Edit my interview", summary: "Edited", context: { attachments: [attachment], fromLinkedComputer: true } });
    expect(task.session).toBeUndefined();
    expect(ctx.repos.taskEvents.list(task.id)[0]).toMatchObject({ text: "Yes" });
    expect(ctx.repos.notes.select("project_id=?", [copy])[0]).toMatchObject({ text: "Use this", mediaId: camera.id });
  }
  expect(ctx.repos.projects.get(id)).toEqual(original);
});

it("opens a backup when a request had looked at one of its style's files, whose path is outside the project", async () => {
  await footage();
  const logo = join(workspace.ctx.paths.styleGuidesLibrary, "sg_brand/assets/sga_logo/logo.png");
  asked({ text: "Read " + JSON.stringify({ file_path: logo }), data: { tool: "Read", input: { file_path: logo } } });
  const folder = await backup();
  expect((await restore(folder)).error).toBeUndefined();
  await expect(elsewhere(there => open(there, folder))).resolves.toMatchObject({ name: "Interview (restored)" });
  // Earlier builds wrote the path as one in their library, and refuse to open that. The copy can move to a computer with one next.
  await changeIndex(folder, m => {
    for (const row of m.rows.task_events!) row.json = String(row.json).replaceAll("{scarlet-library}", "scarlet-library");
  });
  const earlier = await restore(folder);
  expect(earlier.error).toBeUndefined();
  expect(manifestForPeer((await snapshot(workspace.ctx, earlier.result.projectId)).manifest).replace(/\\+/g, "/")).toContain("{scarlet-library}/style-guides/sg_brand/assets/sga_logo/logo.png");
});

it("leaves this computer's folders out of what a request's calls say, and keeps the editor's answers as given", async () => {
  const home = await atHome();
  const { paths, repos } = workspace.ctx;
  const { outside } = await footage();
  const picture = join(paths.attachments(id), "att_brief/Brief.png");
  const read = JSON.stringify({ file_path: picture });
  asked(
    { text: "Read " + read, data: { tool: "Read", input: { file_path: picture } } },
    // The host keeps only the start of a long call, so its path can stop inside the library's.
    { text: "Read " + read.slice(0, read.indexOf("Scarlet")), data: { tool: "Read" } },
    { text: "shell", data: { tool: "command_execution",
      command: `cp ${paths.root.replaceAll(" ", "\\ ")}/a.png ${home}/out.png && ffprobe "${outside}" && ls ${home} ${home}2` } });
  const answer = `The one in ${home}/Movies`;
  repos.taskEvents.append({ id: "ev_answer", taskId: "tsk_edit", at: new Date().toISOString(), type: "answer", text: answer });
  const saved = JSON.parse((await readFile(join(await backup(), "project.scarlet"), "utf8")).slice(65)).manifest as Manifest;
  const [called, cut, shell, said] = saved.rows.task_events!.map(row => JSON.parse(String(row.json)));
  const slashes = (text: string) => text.replace(/\\+/g, "/");
  const brief = `{scarlet-library}/projects/${id}/attachments/att_brief/Brief.png`;
  expect(slashes(called.data.input.file_path)).toBe(brief);
  expect(slashes(called.text)).toBe(`Read {"file_path":"${brief}"}`);
  expect(slashes(cut.text)).toBe('Read {"file_path":"~/Application Support/');
  expect(shell.data.command).toBe(`cp {scarlet-library}/a.png ~/out.png && ffprobe "linked/med_camera.mov" && ls ~ ${home}2`);
  expect(said.text).toBe(answer);
});

/** A request for each of these, whose history ends in the first of its words, as the chat finds them. */
function told(...requests: { state: string; type: string; words: { question?: string; summary?: string; error?: string; instruction?: string } }[]) {
  const { repos } = workspace.ctx;
  requests.forEach(({ state, type, words }, i) => {
    const at = new Date(Date.now() + i).toISOString();
    repos.tasks.put({ id: "tsk_" + i, state, projectId: id, kind: "edit", agent: "codex", createdAt: at, createdBy: { type: "human", name: "Editor" },
      instruction: "Bring in the other takes", context: {}, hostId: null, changeIds: [], question: null, summary: null, ...words } as never);
    repos.taskEvents.append({ id: "ev_" + i, taskId: "tsk_" + i, at, type, text: Object.values(words)[0]! } as never);
  });
}

/** Opens a backup of the project here and moves it to another library. `check` gets the words of its requests in each. */
async function retold(check: (words: string[], there: ScarletApp, project: string) => void) {
  const read = (there: ScarletApp, project: string) => check(there.ctx.repos.tasks.select("project_id=?", [project]).map(task => {
    const words = (task.question ?? task.summary ?? task.error)!;
    expect(there.ctx.repos.taskEvents.list(task.id).at(-1)!.text).toBe(words);
    return words;
  }), there, project);
  const { error, result } = await restore(await backup());
  expect(error).toBeUndefined();
  read(workspace, result.projectId);
  const sent = JSON.parse(manifestForPeer((await snapshot(workspace.ctx, id)).manifest)) as Manifest;
  await elsewhere(there => {
    there.ctx.db.transaction(() => installRows(there.ctx, sent, importNames(there.ctx, sent)))();
    read(there, id);
  });
}

it("keeps what was said in a request word for word, so the chat finds the question still waiting and the closing reply", async () => {
  const home = await atHome();
  const question = `I found two more takes in ${home}/Movies/Shoot A. Should I bring in both?`, summary = `I saved the list to ${home}/Desktop/cuts.txt.`;
  told({ state: "waiting_for_user", type: "question", words: { question } }, { state: "done", type: "log", words: { summary } });
  await retold(words => expect(words).toEqual([question, summary]));
});

it("opens and moves a project when a request, a question, a reply or an error starts with a file's path, also one outside the project", async () => {
  const { paths } = workspace.ctx;
  const picture = join("attachments", "att_brief", "Brief.png"), logo = "/style-guides/sg_brand/assets/sga_logo/logo.png: this is the logo I used.";
  const clip = "/projects/prj_other/media/med_b.mov goes after the intro";
  told({ state: "waiting_for_user", type: "question", words: { question: `${join(paths.project(id), picture)} is cut off. Is there a larger one?` } },
    { state: "done", type: "log", words: { summary: paths.root + logo, instruction: paths.root + clip } },
    { state: "failed", type: "error", words: { error: paths.root + "/tools/reader: permission denied" } });
  await retold((words, there, project) => {
    expect(words).toEqual([`${join(there.ctx.paths.project(project), picture)} is cut off. Is there a larger one?`,
      "{scarlet-library}" + logo, "{scarlet-library}/tools/reader: permission denied"]);
    expect(there.ctx.repos.tasks.select("project_id=?", [project])[1]!.instruction).toBe("{scarlet-library}" + clip);
  });
  // A record that names a file to open still has to stay in its project.
  const stray = JSON.parse(manifestForPeer((await snapshot(workspace.ctx, id)).manifest)) as Manifest;
  stray.rows.projects![0]!.style_guide = JSON.stringify({ name: "House style", file: stray.sourceRoot + clip, savedAt: new Date().toISOString() });
  await elsewhere(there => expect(() => installRows(there.ctx, stray, importNames(there.ctx, stray))).toThrow("A project record points outside its own folder."));
});

it("finds a folder in a call however Windows, JSON or a shell spells its path", () => {
  const words = withoutPaths([["C:\\Users\\jane", "~"], ["C:\\Users\\jane\\Scarlet", "{scarlet-library}"], ["E:\\Day 1\\Cam (A).mov", "linked/med_camera.mov"], ["C:\\", "~"]]);
  expect(words(JSON.stringify({ file_path: "C:\\Users\\jane\\Scarlet\\brief.png" }))).toBe(JSON.stringify({ file_path: "{scarlet-library}\\brief.png" }));
  expect(words("ls c:/users/jane/Videos /c/Users/jane/Videos; dir C:\\Users\\janet C:\\")).toBe("ls ~/Videos ~/Videos; dir C:\\Users\\janet C:\\");
  expect(words("ffprobe /e/Day\\ 1/Cam\\ \\(A\\).mov 'E:\\Day 1\\Cam (A).mov'")).toBe("ffprobe linked/med_camera.mov 'linked/med_camera.mov'");
  expect(words("ls /mnt/c/Users/jane/Videos file:///C:/Users/jane/Videos")).toBe("ls ~/Videos file:///~/Videos");
  // An engine on a server can have short ones, which are also part of longer paths and addresses.
  const short = withoutPaths([["/data", "{scarlet-library}"], ["/root", "~"]]);
  for (const other of ["curl https://api.example.com/data/list.json", "cat src/data/index.ts ./data/a ~/data/b ${HOME}/data/c", "ls /mnt/root/etc /var/data", "rg --glob '**/data/**'"])
    expect(short(other)).toBe(other);
  expect(short("ls /data/projects '/root/x' --out=/data/y file:///root/z")).toBe("ls {scarlet-library}/projects '~/x' --out={scarlet-library}/y file:~/z");
  expect(short(JSON.stringify({ command: "cd /root\n/data/run" }))).toBe(JSON.stringify({ command: "cd ~\n{scarlet-library}/run" }));
});

it("opens and moves a project between a library that kept Make shorts' retired columns and one that never had them", async () => {
  const keepColumns = ({ ctx }: ScarletApp) =>
    ctx.db.exec("ALTER TABLE projects ADD COLUMN source TEXT; ALTER TABLE projects ADD COLUMN source_notice INTEGER NOT NULL DEFAULT 0;");
  const move = async (there: ScarletApp) => {
    const sent = JSON.parse(manifestForPeer((await snapshot(workspace.ctx, id)).manifest)) as Manifest;
    there.ctx.db.transaction(() => installRows(there.ctx, sent, importNames(there.ctx, sent)))();
    expect(there.ctx.repos.projects.get(id)?.name).toBe("Interview");
  };
  const restored = { name: "Interview (restored)" };
  await footage();
  const clean = await backup();
  await elsewhere(async there => {
    keepColumns(there);
    await expect(open(there, clean)).resolves.toMatchObject(restored);
    await move(there);
  });
  keepColumns(workspace);
  workspace.ctx.db.prepare("UPDATE projects SET source=?, source_notice=1").run(JSON.stringify({ projectId: "prj_long", name: "Long video" }));
  const kept = await backup();
  expect((await restore(kept)).error).toBeUndefined();
  await elsewhere(async there => {
    await expect(open(there, kept)).resolves.toMatchObject(restored);
    await move(there);
  });
});

it("only offers a completed current full export and never overwrites a previous backup", async () => {
  const { ctx } = workspace;
  const { version } = await footage();
  const render = { id: "rnd_export", projectId: id, version, kind: "full" as const, key: "render_key", path: "rnd_export.mp4",
    state: "done" as const, progress: 1, range: null, createdAt: new Date().toISOString() };
  await writeFile(join(ctx.paths.renders(id), render.path), "final");
  ctx.repos.renders.put({ ...render, quality: "preview" });
  expect((await (await api("GET", url)).json()).exportBytes).toBe(0);
  const missing = await done(await start(url, { folder: drive, includeExport: true }));
  expect(missing.error).toContain("unavailable");
  ctx.repos.renders.put({ ...render, quality: "delivery" });
  const summary = await (await api("GET", url)).json();
  expect(summary).toMatchObject({ exportName: "Interview.mp4", exportBytes: 5, mediaCount: 1, mediaBytes: 20 });
  const first = await backup(true);
  const other = await backup();
  expect(first).not.toBe(other);
  expect(summary.mediaBytes + summary.projectBytes + summary.exportBytes).toEqual(
    20 + 5 + (await readFile(join(first, "project.scarlet"))).length);
  expect(await readFile(join(first, "Export", summary.exportName), "utf8")).toBe("final");
  expect(await readdir(other)).not.toContain("Export");
});

it("backs up the active format when two mixes share the same timeline", async () => {
  const { ctx } = workspace;
  const { version } = await footage();
  const settings = ctx.repos.projects.header(id)!.settings;
  const save = async (key: string, projectSettings: typeof settings, createdAt: string) => {
    const path = key + ".mp4";
    await writeFile(join(ctx.paths.renders(id), path), key);
    ctx.repos.renders.put({ id: "rnd_" + key, projectId: id, version, kind: "export", quality: "delivery",
      path, key, projectSettings, state: "done", progress: 1, range: null, createdAt });
  };
  await save("vertical", { ...settings, aspect: "9:16", width: 1080, height: 1920 }, "2026-01-02T00:00:00.000Z");
  expect((await (await api("GET", url)).json()).exportBytes).toBe(0);
  await save("wide", settings, "2026-01-01T00:00:00.000Z");
  const folder = await backup(true);
  expect(await readFile(join(folder, "Export", "Interview.mp4"), "utf8")).toBe("wide");
});

it("keeps a project name that Windows reserves out of backup filenames", async () => {
  const { ctx } = workspace;
  const { version } = await footage();
  ctx.repos.projects.update(id, { name: "CON.test" });
  await writeFile(join(ctx.paths.renders(id), "final.mp4"), "final");
  ctx.repos.renders.put({ id: "rnd_final", projectId: id, version, kind: "full", quality: "delivery",
    path: "final.mp4", key: "final", state: "done", progress: 1, range: null, createdAt: new Date().toISOString() });
  const folder = await backup(true);
  expect(basename(folder)).toMatch(/^CON_\.test /);
  expect(await readFile(join(folder, "Export", "CON_.test.mp4"), "utf8")).toBe("final");
});

it("opens an offline copy in a clean library after the entire source library is gone", async () => {
  const { outside } = await footage();
  const folder = await backup();
  await workspace.ctx.close();
  await rm(join(dir, "library"), { recursive: true });
  await rm(outside);
  workspace = createApp({ dataDir: join(dir, "new-library"), log: () => {}, env: {} });
  const status = await restore(folder);
  expect(status.error).toBeUndefined();
  const copy = status.result.projectId;
  expect(copy).not.toBe(id);
  await rm(drive, { recursive: true });
  const saved = workspace.ctx.repos.projects.get(copy)!;
  expect(await readFile(join(workspace.ctx.paths.media(copy), saved.media[0]!.path), "utf8")).toBe("original camera file");
  expect(workspace.ctx.repos.projects.update(copy, { name: "New cut" }).name).toBe("New cut");
});

it("refuses missing originals and never creates a partial backup", async () => {
  await rm((await footage()).outside);
  const summary = await api("GET", url);
  expect(summary.status).toBe(409);
  expect((await summary.json()).error.message).toContain("Camera.mov");
  expect((await done(await start(url, { folder: drive, includeExport: false }))).error).toContain("Camera.mov");
  expect(await readdir(drive)).toEqual([]);
});

it("leaves a removed clip out of a backup and a move when its file is gone, and takes one whose file is still there", async () => {
  const { db, repos } = workspace.ctx;
  await footage();
  const take = join(dir, "take.mov");
  await writeFile(take, "wrong take");
  repos.projects.putMedia(id, { id: "med_take", name: "Wrong take.mov", kind: "video", path: take, storage: "linked", transcriptId: "tr_take" }, "ready");
  repos.transcripts.put({ id: "tr_take", projectId: id, mediaId: "med_take", segments: [] });
  // Everything else that can be known of a clip, down to a transcription a quit cut short.
  repos.tasks.put({ id: "tsk_words", state: "failed", projectId: id, kind: "transcribe", agent: "api", createdAt: new Date().toISOString(), interrupted: true,
    createdBy: { type: "scarlet", name: "Scarlet" }, instruction: "Transcribe", context: { mediaId: "med_take" }, hostId: null, changeIds: [], question: null, summary: null });
  db.exec(`INSERT INTO show_areas (media_id, at, json, created_at) VALUES ('med_take', 0, '{}', 'now');
    INSERT INTO dialogue_scan_pages (media_id, fingerprint, start, end, result) VALUES ('med_take', 'print', 0, 60, '{}');
    INSERT INTO transcription_work (media_id, task_id) VALUES ('med_take', 'tsk_words');
    INSERT INTO transcription_chunks (media_id, through, result) VALUES ('med_take', 1, '{}');`);
  asked({ text: "Read " + JSON.stringify({ path: take }), data: { tool: "Read", input: { path: take } } });
  expect((await api("POST", `/projects/${id}/media/med_take/organize`, { action: "remove", name: "Wrong take.mov" })).status).toBe(200);
  const names = ({ ctx }: ScarletApp, project: string) => (ctx.db.prepare("SELECT json_extract(json, '$.name') AS name FROM media WHERE project_id = ? ORDER BY name")
    .all(project) as { name: string }[]).map(m => m.name);
  // Its file is still there: it goes along, and can be brought back in the copy.
  const whole = await restore(await backup());
  expect(names(workspace, whole.result.projectId)).toEqual(["Camera.mov", "Wrong take.mov"]);
  await rm(take);
  const folder = await backup();
  const restored = await restore(folder);
  expect(restored.error).toBeUndefined();
  expect(names(workspace, restored.result.projectId)).toEqual(["Camera.mov"]);
  await elsewhere(async there => {
    const opened = await open(there, folder);
    expect(names(there, opened.projectId)).toEqual(["Camera.mov"]);
    const travels = manifestForPeer((await snapshot(workspace.ctx, id)).manifest), sent = JSON.parse(travels) as Manifest;
    // A request's calls name where the clip was, which stays on this computer as every other folder does.
    expect(travels).toContain("linked/med_take.mov");
    expect(travels).not.toContain(take);
    there.ctx.db.transaction(() => installRows(there.ctx, sent, importNames(there.ctx, sent)))();
    expect(names(there, id)).toEqual(["Camera.mov"]);
  });
  // Here it stays under Removed files with what is known of it, in case its drive comes back.
  expect(names(workspace, id)).toEqual(["Camera.mov", "Wrong take.mov"]);
  expect(db.prepare("SELECT count(*) AS n FROM transcription_chunks WHERE media_id = 'med_take'").get()).toEqual({ n: 1 });
});

it.skipIf(!seekableGraphicsSupported())("keeps a drawn graphic as it is while a backup copies for more than an hour", async () => {
  const { ctx } = workspace;
  await footage();
  await drawnTitle();
  const { go } = await heldBackup();
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 61 * 60_000 });
  const packed = await archiveStoredGraphics(ctx);
  expect((await go()).error).toBeUndefined();
  expect(packed).toBe(0);
  // With the copy made, it is packed like any other the editor hasn't used for an hour.
  expect(await archiveStoredGraphics(ctx)).toBe(1);
});

it("keeps the finished export a backup has yet to copy, also when an export of the project makes room for itself", async () => {
  const { ctx } = workspace;
  const { version } = await footage();
  const name = "rnd_export.mp4", path = join(ctx.paths.renders(id), name), old = new Date(Date.now() - 8 * 86_400_000);
  await writeFile(path, "final");
  await utimes(path, old, old);
  ctx.repos.renders.put({ id: "rnd_export", projectId: id, version, kind: "export", quality: "delivery", key: "render_key", path: name,
    state: "done", progress: 1, range: null, createdAt: old.toISOString() });
  const makeRoom = () => pruneCaches(ctx, { activeProjectId: id, reason: "low_disk", freeBytes: 1, minFreeBytes: 2 });
  const { go } = await heldBackup(true);
  await makeRoom();
  const copied = await go();
  expect(copied.error).toBeUndefined();
  expect(await readFile(join(copied.result.folder, "Export", "Interview.mp4"), "utf8")).toBe("final");
  await makeRoom();
  expect(await readdir(ctx.paths.renders(id))).toEqual([]);
});

it("keeps other work off a project while a backup copies it, and lets it go when the copy ends, fails or is stopped", async () => {
  const { ctx } = workspace;
  await footage();
  await drawnTitle();
  const clear = async (kind: "cache" | "trash", deletedAt: string | null) =>
    (await api("POST", "/storage/cleanup", { kind, projects: [{ id, deletedAt }], scopes: ["renders"] })).status;
  const ends: [name: string, error: string | undefined, end: (path: string) => unknown][] = [
    ["saved", undefined, () => {}],
    ["failed", "changed during the backup", () => ctx.repos.projects.update(id, { name: "Interview, again" })],
    ["stopped", "cancelled", path => api("DELETE", path)],
  ];
  for (const [name, error, end] of ends) {
    const { path, go } = await heldBackup();
    expect(projectBusy(ctx, id), name).toBe(true);
    expect(await clear("cache", null)).toBe(409);
    await expect(snapshot(ctx, id)).rejects.toThrow("backup");
    // Two hours on, the cleanup would take a graphic no version uses.
    await pruneCaches(ctx, { nowMs: Date.now() + 2 * 3600_000, activeProjectId: name === "saved" ? id : undefined });
    expect(await readdir(ctx.paths.media(id))).toContain("med_title.mov");
    // It stands in the way of no other backup, nor of the editor looking at what one would hold.
    expect((await api("GET", url)).status).toBe(200);
    // An engine that ended here leaves no mark behind for the next one.
    if (name === "stopped") {
      const next = createApp({ dataDir: ctx.paths.root, env: {}, log: () => {} });
      try { expect(projectBusy(next.ctx, id)).toBe(false); } finally { await next.ctx.close(); }
    }
    await end(path);
    const { error: said } = await go();
    if (error) expect(said).toContain(error); else expect(said).toBeUndefined();
    expect(projectBusy(ctx, id), name).toBe(false);
    expect(await clear("cache", null)).toBe(200);
  }
  // Moving it to the Trash stops the copy. It can go for good once the copy has let go of its files.
  const { go } = await heldBackup();
  expect((await api("DELETE", "/projects/" + id)).status).toBe(200);
  const { deletedAt } = ctx.repos.projects.listDeleted()[0]!;
  expect(await clear("trash", deletedAt)).toBe(409);
  expect((await go()).error).toBeDefined();
  expect(await clear("trash", deletedAt)).toBe(200);
});

it("allows only the local editor, including for progress and cancellation", async () => {
  for (const headers of [{ Authorization: "Bearer " + accessToken(workspace.ctx) }, { ...editor(), [PEER_HEADER]: "1" }, { ...editor(), [TASK_HEADER]: "tsk_one" }]) {
    for (const [method, path] of [["GET", url], ["POST", url], ["POST", "/projects/restore"], ["GET", jobPath(randomUUID())], ["DELETE", jobPath(randomUUID())]] as const) {
      expect((await api(method, path, undefined, headers)).status).toBe(403);
    }
  }
  expect((await api("GET", url + "?token=" + editorToken(workspace.ctx), undefined, {})).status).toBe(403);
});

async function changeIndex(folder: string, modify: (m: Manifest) => void) {
  const file = join(folder, "project.scarlet");
  const parsed = JSON.parse((await readFile(file, "utf8")).slice(65));
  modify(parsed.manifest);
  const json = JSON.stringify(parsed);
  await writeFile(file, digest(json) + "\n" + json);
}

it("keeps shared looks, style LUTs, custom fonts and transition packs used only in an older edit without installing them globally", async () => {
  const { ctx } = workspace;
  const { version, outside } = await footage();
  const old = timelineFromKeepRanges(id, "med_camera", [{ start: 0, end: 1 }, { start: 2, end: 3 }]);
  const track = old.tracks[0]!;
  const style = "style_film/assets/att_grade/Film.3dl";
  track.effects = [{ enabled: true, type: "lut", params: { file: "lut_sunset.cube" } }];
  const clip = track.clips[1]!;
  if (clip.kind !== "media") throw new Error("Expected camera clip");
  clip.effects = [{ enabled: false, type: "lut", params: { path: style } }];
  clip.transitionIn = { type: "pack", packId: "txp_flash", packMode: "screen", direction: "left", duration: 0.5 };
  old.tracks.push({ id: "track_titles", name: "Titles", kind: "caption", hidden: false, muted: false,
    captionStyle: { fontFamily: "BackupFace" },
    clips: [{ id: "cap_title", kind: "caption", enabled: true, text: "Welcome", timelineIn: 0, timelineOut: 1, style: { fontWeight: "bold" } }] });
  const earlier = storeVersion(ctx, id, old, { parent: version });
  const latest = storeVersion(ctx, id, timelineFromKeepRanges(id, "med_camera", [{ start: 1, end: 3 }]), { parent: earlier.version });
  ctx.repos.projects.update(id, { head: latest.version });
  expect((await (await api("GET", url)).json()).error.code).toBe("missing_lut");
  await writeFile(join(ctx.paths.luts, "lut_sunset.cube"), "sunset");
  await mkdir(join(ctx.paths.styleGuidesLibrary, "style_film/assets/att_grade"), { recursive: true });
  await writeFile(join(ctx.paths.styleGuidesLibrary, style), "film");
  await writeFile(join(ctx.paths.styleGuidesLibrary, "BackupFace-Bold.woff2"), "web");
  await writeFile(join(ctx.paths.styleGuidesLibrary, "BackupFace-Bold.ttf"), "native");
  await writeFile(join(ctx.paths.styleGuidesLibrary, "Other.ttf"), "unrelated");
  expect((await (await api("GET", url)).json()).error.code).toBe("missing_pack");
  await mkdir(ctx.paths.transitions, { recursive: true });
  await writeFile(join(ctx.paths.transitions, "txp_flash.mp4"), "flash");
  writeTransitionPacks(ctx, () => [{ id: "txp_flash", name: "Flash", path: "txp_flash.mp4", fileName: "Flash.mp4",
    mode: "screen", duration: 1, hasAlpha: false, createdAt: new Date().toISOString() }]);
  const folder = await backup();
  const index = await readFile(join(folder, "project.scarlet"), "utf8");
  expect(index).not.toContain("Other.ttf");
  // A missing manifest entry cannot be rescued by a matching file still present in the source library.
  for (const name of ["media/lut_sunset.cube", "media/.scarlet-transitions/txp_flash.mp4"]) {
    await writeFile(join(folder, "project.scarlet"), index);
    await changeIndex(folder, m => { m.files.find(f => f.name === name)!.name = "media/elsewhere"; });
    expect((await restore(folder)).error).toMatch(/incomplete/);
  }
  await writeFile(join(folder, "project.scarlet"), index);
  await ctx.close();
  await rm(join(dir, "library"), { recursive: true });
  await rm(outside);
  workspace = createApp({ dataDir: join(dir, "new-library"), log: () => {}, env: {} });
  const status = await restore(folder);
  expect(status.error).toBeUndefined();
  const copy = status.result.projectId;
  const { paths } = workspace.ctx;
  const root = paths.media(copy);
  const fonts = { fontDirs: [paths.styleGuidesLibrary, paths.attachments(copy)] };
  expect(await readFile(resolveLutFile("lut_sunset.cube", root, paths.lutRoots)!, "utf8")).toBe("sunset");
  expect(await readFile(resolveLutFile(style, root, paths.lutRoots)!, "utf8")).toBe("film");
  const pack = await restoredTransitionFile(root, "txp_flash");
  expect(await readFile(pack!, "utf8")).toBe("flash");
  const { repos } = workspace.ctx;
  const restored = repos.projects.get(copy)!;
  const history = repos.versions.get(copy, repos.versions.get(copy, restored.head!)!.parent!)!;
  const handoff = await buildHandoff(workspace.ctx, restored, history.timeline, join(dir, "Handoff"));
  expect(handoff.files).toContainEqual({ path: "Media/txp_flash.mp4", source: pack, size: 5 });
  expect(await readFile(resolveWebFontFile("BackupFace", fonts, "bold")!, "utf8")).toBe("web");
  expect(await readFile(resolveFontFile("BackupFace", fonts, false, "bold")!.file, "utf8")).toBe("native");
  for (const global of [paths.luts, paths.styleGuidesLibrary, paths.transitions]) {
    expect(await readdir(global).catch(() => [])).toEqual([]);
  }
  // A subsequent backup of the restored project still works without the original style library.
  url = "/projects/" + copy + "/backup";
  await backup();
});

it("backs up, opens and moves a project whose saved edits name a style's look by its full path", async () => {
  const { ctx } = workspace;
  const { version } = await footage();
  const name = "style_film/assets/att_grade/Film.cube";
  const file = join(ctx.paths.styleGuidesLibrary, name);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, "film");
  // As earlier builds saved it: in the video, and in the change that put it there.
  const effects = [{ enabled: true, type: "lut", params: { file } }];
  const timeline = timelineFromKeepRanges(id, "med_camera", [{ start: 1, end: 4 }]);
  timeline.tracks[0]!.effects = effects;
  const looked = storeVersion(ctx, id, timeline, { parent: version, changeId: "chg_look" });
  ctx.repos.changes.put({ id: "chg_look", projectId: id, fromVersion: version, toVersion: looked.version, author: { type: "agent", name: "Scarlet" },
    description: "Warm look", createdAt: new Date().toISOString(), state: "approved", rationale: null, noteIds: [], reviewItems: [],
    ops: [{ op: "updateTrack", trackId: timeline.tracks[0]!.id, patch: { effects } }] } as never);
  // Any other spelling the engine takes is the same look.
  const dotted = structuredClone(timeline);
  dotted.tracks[0]!.effects = [{ enabled: true, type: "lut", params: { file: "./" + name } }];
  const relooked = storeVersion(ctx, id, dotted, { parent: looked.version });
  // Taking the look off again leaves it in the project's history.
  const plain = storeVersion(ctx, id, timelineFromKeepRanges(id, "med_camera", [{ start: 1, end: 4 }]), { parent: relooked.version });
  ctx.repos.projects.update(id, { head: plain.version });
  const folder = await backup();
  const { projectId: copy } = await open(workspace, folder);
  const before = ctx.repos.versions.get(copy, ctx.repos.versions.get(copy, ctx.repos.projects.get(copy)!.head!)!.parent!)!;
  expect(before.timeline.tracks[0]!.effects).toMatchObject([{ params: { file: name } }]);
  // The copy holds the look itself. One put on from the style again is the same look, also once the style is gone.
  const again = storeVersion(ctx, copy, { ...before.timeline, tracks: before.timeline.tracks.map(t => ({ ...t, effects })) }, { parent: before.version });
  ctx.repos.projects.update(copy, { head: again.version });
  url = "/projects/" + copy + "/backup";
  await backup();
  await rm(ctx.paths.styleGuidesLibrary, { recursive: true });
  await backup();
  expect(await readFile(resolveLutFile(name, ctx.paths.media(copy), ctx.paths.lutRoots)!, "utf8")).toBe("film");
  // A style deleted since doesn't keep the project from moving.
  const sent = JSON.parse(manifestForPeer((await snapshot(ctx, id)).manifest)) as Manifest;
  await elsewhere(there => {
    there.ctx.db.transaction(() => installRows(there.ctx, sent, importNames(there.ctx, sent)))();
    expect(there.ctx.repos.changes.get("chg_look")?.ops).toMatchObject([{ patch: { effects: [{ params: { file: name } }] } }]);
  });
});

// Windows can't hold these names, so only a Mac or Linux has them.
it.skipIf(process.platform === "win32")("backs up and opens attachments that an earlier build kept under a name Windows can't hold", async () => {
  const { ctx } = workspace;
  const attachments = ["AUX.wav", "Notes for the edit."].map((name, i) => ({ id: "att_old" + i, name, size: 5 }));
  for (const { id: folder, name } of attachments) {
    await mkdir(join(ctx.paths.attachments(id), folder), { recursive: true });
    await writeFile(join(ctx.paths.attachments(id), folder, name), "Brief");
  }
  ctx.repos.projects.update(id, { referenceFiles: attachments });
  expect((await api("GET", url)).status).toBe(200);
  const { projectId: copy } = await open(workspace, await backup());
  expect(ctx.repos.projects.get(copy)!.referenceFiles).toEqual(attachments);
  for (const { id: folder, name } of attachments)
    expect(await readFile(join(ctx.paths.attachments(copy), folder, name), "utf8")).toBe("Brief");
});

it("backs up, opens and moves files whose accents the library's drive lists apart from their letters", async () => {
  const { ctx } = workspace, at = new Date().toISOString();
  await footage();
  // A Mac lists them so on an exFAT or an HFS+ drive, however they were written.
  const keep = async (file: string, text: string) => {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file.normalize("NFD"), text);
  };
  const attachment = { id: "att_plan", name: "Überblick.pdf".normalize("NFC"), size: 4 };
  await keep(join(ctx.paths.attachments(id), attachment.id, attachment.name), "plan");
  ctx.repos.projects.update(id, { referenceFiles: [attachment] });
  // Attached to a message from Media, it is saved by the name listed.
  ctx.repos.tasks.put({ id: "tsk_plan", state: "done", projectId: id, kind: "edit", agent: "codex", createdAt: at,
    createdBy: { type: "human", name: "Editor" }, instruction: "Follow this", context: { attachments: [{ ...attachment, name: attachment.name.normalize("NFD") }] },
    hostId: null, changeIds: [], question: null, summary: "Done" });
  // A project from another computer or a backup brings names of its own: its style guide's, and those of a style's looks.
  const guide = "style-guide/Té.md".normalize("NFC"), look = "style_film/assets/att_grade/Été.cube".normalize("NFC");
  await keep(join(ctx.paths.project(id), guide), "guide");
  ctx.repos.projects.saveStyleGuide(id, { name: "House style", file: guide, savedAt: at });
  await keep(join(ctx.paths.media(id), look), "film");
  const timeline = timelineFromKeepRanges(id, "med_camera", [{ start: 1, end: 4 }]);
  timeline.tracks[0]!.effects = [{ enabled: true, type: "lut", params: { file: look } }];
  ctx.repos.projects.update(id, { head: storeVersion(ctx, id, timeline, { parent: ctx.repos.projects.get(id)!.head! }).version });

  const folder = await backup();
  for (const name of [`attachments/att_plan/${attachment.name}`, guide, "media/" + look])
    expect(await readdir(join(folder, "Files", dirname(name)))).toEqual([basename(name)]);
  const { projectId: copy } = await open(workspace, folder);
  expect(await readFile(join(ctx.paths.project(copy), ctx.repos.projects.get(copy)!.styleGuide!.file!), "utf8")).toBe("guide");
  // A computer with Windows or Linux finds a moved file only by the very name the project has.
  const { manifest } = await snapshot(ctx, id);
  expect(manifest.files.map(f => f.name)).toEqual(expect.arrayContaining([`attachments/att_plan/${attachment.name}`, guide]));
  expect(JSON.parse(String(manifest.rows.tasks![0]!.json)).context.attachments).toEqual([attachment]);
});

it("backs up the project that keeps a style's own request, without the style's file it was about", async () => {
  const { ctx } = workspace, at = new Date().toISOString();
  await footage();
  // Settings puts such a request in the project used last. Its file is the style's.
  ctx.repos.tasks.put({ id: "tsk_style", state: "done", projectId: id, kind: "style_guide_edit", agent: "codex", createdAt: at,
    createdBy: { type: "human", name: "Editor" }, instruction: "Use this logo", context: { styleGuideId: "sg_brand",
      attachments: [{ id: "sga_logo", name: "logo.png", size: 4 }] }, hostId: null, changeIds: [], question: null, summary: "Added" });
  const { projectId: copy } = await open(workspace, await backup());
  expect(ctx.repos.tasks.select("project_id=?", [copy])).toMatchObject([{ kind: "style_guide_edit", instruction: "Use this logo" }]);
});

it("preserves voice-note filenames and captured web pages, and requires both during backup and restore", async () => {
  const { ctx } = workspace;
  const { version } = await footage();
  const audioPath = "note_previous.webm";
  const recording = join(ctx.paths.notes(id), audioPath);
  const capture = join(ctx.paths.sources(id), "page.png");
  await mkdir(ctx.paths.notes(id), { recursive: true });
  await mkdir(ctx.paths.sources(id), { recursive: true });
  ctx.repos.notes.put({ id: "note_previous", projectId: id, version, time: 1, text: "Voice note", audioPath,
    clipIds: [], author: { type: "human", name: "Editor" }, state: "open", replies: [] });
  expect((await (await api("GET", url)).json()).error.code).toBe("missing_source");
  await writeFile(recording, "voice");
  ctx.repos.projects.putMedia(id, { ...ctx.repos.projects.getMedia("med_camera")!,
    source: { url: "https://example.org/interview", capture: "sources/page.png" } }, "ready");
  expect((await (await api("GET", url)).json()).error.code).toBe("missing_source");
  await writeFile(capture, "page");
  const folder = await backup();
  const copy = (await restore(folder)).result.projectId;
  const [note] = ctx.repos.notes.select("project_id=?", [copy]);
  expect(note!.audioPath).toBe(note!.id + ".webm");
  expect(await readFile(join(ctx.paths.notes(copy), note!.audioPath!), "utf8")).toBe("voice");
  expect(await readFile(join(ctx.paths.sources(copy), "page.png"), "utf8")).toBe("page");
  const index = await readFile(join(folder, "project.scarlet"));
  for (const audio of ["missing.webm", "../page.png", "sources/page.png"]) {
    await writeFile(join(folder, "project.scarlet"), index);
    await changeIndex(folder, m => {
      const row = m.rows.notes![0]!;
      row.json = JSON.stringify({ ...JSON.parse(String(row.json)), audioPath: audio });
    });
    expect((await restore(folder)).error).toMatch(/incomplete/);
  }
  await writeFile(join(folder, "project.scarlet"), index);
  await changeIndex(folder, m => {
    const row = m.rows.media![0]!;
    const asset = JSON.parse(String(row.json));
    asset.source.capture = "sources/missing.png";
    row.json = JSON.stringify(asset);
  });
  expect((await restore(folder)).error).toMatch(/incomplete/);
});

it("rejects corruption, path traversal and foreign project records even with a recomputed checksum", async () => {
  const { ctx } = workspace;
  await footage();
  const a = await backup();
  const file = join(a, "Files", "media", "med_camera.mov");
  await writeFile(file, "different data bytes");
  expect((await restore(a)).error).toMatch(/incomplete/);
  await writeFile(file, "original camera file");
  const index = await readFile(join(a, "project.scarlet"));
  for (const attack of [
    (m: Manifest) => { m.files[0]!.name = "media/../../outside.mov"; },
    (m: Manifest) => { m.rows.media![0]!.project_id = "prj_foreign"; },
    (m: Manifest) => { m.rows.projects![0]!.style_guide = JSON.stringify({ name: "Script", file: "../private", savedAt: new Date().toISOString() }); },
    (m: Manifest) => { m.rows.projects![0]!.settings = "invalid"; },
    (m: Manifest) => { m.rows.other_table = []; },
  ]) {
    await writeFile(join(a, "project.scarlet"), index);
    await changeIndex(a, attack);
    expect((await restore(a)).error).toMatch(/incomplete/);
    expect(await readdir(join(ctx.paths.root, "projects"))).toEqual([id]);
    expect(ctx.repos.projects.summaries().map(p => p.id)).toEqual([id]);
  }
  expect(await readFile(join(dir, "outside.mov"), "utf8")).toBe("original camera file");
});

it.skipIf(process.platform === "win32")("does not follow links in a backup or allow a destination in the library", async () => {
  const { outside } = await footage();
  const folder = await backup();
  const original = join(folder, "Files", "media", "med_camera.mov");
  await rm(original);
  await symlink(outside, original);
  expect((await restore(folder)).error).toMatch(/incomplete/);
  const job = await start(url, { folder: workspace.ctx.paths.project(id), includeExport: false });
  expect((await done(job)).error).toMatch(/outside/);
});

it("honors cancellation and does not leave a partial project", async () => {
  const { outside } = await footage();
  await writeFile(outside, Buffer.alloc(8 * 1024 ** 2));
  const path = await start(url, { folder: drive, includeExport: false });
  expect((await api("DELETE", path)).status).toBe(204);
  expect((await done(path)).error).toMatch(/cancelled/);
  expect(await readdir(drive)).toEqual([]);
  const save = await backup();
  const restorePath = await start("/projects/restore", { folder: save });
  expect((await api("DELETE", restorePath)).status).toBe(204);
  expect((await done(restorePath)).error).toMatch(/cancelled/);
  expect(await readdir(join(workspace.ctx.paths.root, "projects"))).toEqual([id]);
  expect(await readdir(drive)).toEqual([basename(save)]);
});
