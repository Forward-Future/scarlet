import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { resolveFontFile, resolveLutFile, resolveWebFontFile, restoredTransitionFile } from "@scarlet/render";
import { TASK_HEADER } from "@scarlet/shared";
import { createProject, timelineFromKeepRanges } from "@scarlet/timeline";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken, editorToken } from "../auth.js";
import { digest } from "../devices/files.js";
import { PEER_HEADER } from "../devices/origin.js";
import { type Manifest } from "../devices/projectSnapshot.js";
import { buildHandoff } from "../services/handoff.js";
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
