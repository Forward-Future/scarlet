import { spawnSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProject } from "@scarlet/timeline";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createApp } from "../app.js";
import type { Ctx } from "../context.js";
import { OPENING, sweepLeftovers } from "./leftovers.js";
import { backUpProject, restoreProjectBackup } from "./projectBackup.js";

const DAY = 24 * 60 * 60 * 1000;
let dir: string, ctx: Ctx;
const open = () => { ctx = createApp({ dataDir: join(dir, "library"), env: {}, log() {} }).ctx; };
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "scarlet-leftovers-")); open(); });
afterEach(async () => {
  vi.unstubAllEnvs();
  await ctx.close();
  rmSync(dir, { recursive: true, force: true });
});

function project(name: string) {
  const { id } = ctx.repos.projects.insert(createProject(name));
  ctx.paths.ensureProject(id);
  return id;
}
function footage(project: string, id: string) {
  writeFileSync(join(ctx.paths.media(project), id + ".mp4"), id);
  ctx.repos.projects.putMedia(project, { id, name: id, kind: "video", path: id + ".mp4", duration: 4 }, "ready");
}

it("keeps footage, voice recordings and whole projects added since a library backup the editor put back", async () => {
  const id = project("Interview");
  footage(id, "med_before");
  ctx.db.prepare("VACUUM INTO ?").run(join(dir, "backup.db"));
  footage(id, "med_after");
  mkdirSync(ctx.paths.notes(id));
  writeFileSync(join(ctx.paths.notes(id), "note_after.webm"), "voice");
  const later = project("Trailer");
  footage(later, "med_trailer");
  const folders = [ctx.paths.media(id), ctx.paths.notes(id), ctx.paths.media(later)], db = ctx.paths.db;
  await ctx.close();
  // As docs/development.md says to recover a damaged library.
  for (const suffix of ["", "-wal", "-shm", "-journal"]) rmSync(db + suffix, { force: true });
  copyFileSync(join(dir, "backup.db"), db);
  open();
  expect(ctx.repos.projects.listMedia(id).map(m => m.id)).toEqual(["med_before"]);
  await sweepLeftovers(ctx, Date.now() + 2 * DAY);
  expect(folders.map(folder => readdirSync(folder).sort())).toEqual([["med_after.mp4", "med_before.mp4"], ["note_after.webm"], ["med_trailer.mp4"]]);
});

it("keeps what Open backup has copied when the cleanup comes round before it is done", async () => {
  const id = project("Interview");
  footage(id, "med_wide");
  footage(id, "med_close");
  const progress = () => ({ copied: 0, total: 0 }), going = new AbortController().signal;
  const { folder } = await backUpProject(ctx, id, dir, false, progress(), going);
  // The computer sleeps for a day after the files are copied and before the project is saved.
  const { rm } = fs;
  let slept = false;
  vi.spyOn(fs, "rm").mockImplementation(async (path, options) => {
    await rm(path, options);
    if (slept || !String(path).endsWith(OPENING)) return;
    slept = true;
    await sweepLeftovers(ctx, Date.now() + 2 * DAY);
  });
  syncBuiltinESMExports();
  const { projectId } = await restoreProjectBackup(ctx, folder, progress(), going)
    .finally(() => { vi.restoreAllMocks(); syncBuiltinESMExports(); });
  expect(slept).toBe(true);
  const copied = ctx.repos.projects.listMedia(projectId);
  expect(copied).toHaveLength(2);
  expect(copied.filter(m => !existsSync(join(ctx.paths.media(projectId), m.path)))).toEqual([]);
});

it("removes the folders a killed engine's browsers left in the system's temporary folder, and none that can still be in use", async () => {
  const temporary = join(dir, "temporary");
  mkdirSync(temporary);
  for (const name of ["TMPDIR", "TEMP"]) vi.stubEnv(name, temporary);
  const folder = (name: string, days: number) => {
    const path = join(temporary, name), at = (Date.now() - days * DAY) / 1000;
    mkdirSync(path);
    writeFileSync(join(path, "Local State"), "{}");
    utimesSync(path, at, at);
    return name;
  };
  const gone = spawnSync(process.execPath, ["-e", ""]).pid;
  for (const kind of ["chrome", "cap-host", "hdr", "luts"]) folder(`scarlet-${kind}-${gone}-aB3dE6`, 2);
  // An earlier version didn't say whose it was. No computer has run for this long.
  folder("scarlet-chrome-aB3dE6", 10_000);
  const stays = [
    // Another Scarlet's, which this process stands in for: it can have slept for days with a browser open.
    folder(`scarlet-chrome-${process.pid}-aB3dE6`, 10_000),
    folder(`scarlet-chrome-${gone}-fG7hI8`, 0.5), folder("scarlet-chrome-fG7hI8", 0), folder("scarlet-chrome-notes", 10_000),
  ];
  await sweepLeftovers(ctx, Date.now() + 2 * DAY);
  expect(readdirSync(temporary).sort()).toEqual(stays.sort());
});

it("removes what a killed engine had copied of a backup it was opening, and no other folder without a project", async () => {
  const id = project("Interview");
  footage(id, "med_wide");
  const going = new AbortController().signal, projects = join(ctx.paths.root, "projects");
  const { folder } = await backUpProject(ctx, id, dir, false, { copied: 0, total: 0 }, going);
  // The new project's folder part-way is what a killed engine leaves.
  const left = join(projects, "prj_left"), mark = join(left, ".opening");
  const { projectId } = await restoreProjectBackup(ctx, folder, { total: 0, get copied() { return 0; }, set copied(_bytes) {
    if (!existsSync(left)) cpSync(join(projects, readdirSync(projects).find(name => name !== id)!), left, { recursive: true });
  } }, going);
  expect(readdirSync(left).sort()).toEqual([".opening", "media"]);
  expect(readdirSync(join(projects, projectId))).not.toContain(".opening");
  // Footage added after the library's records were made, and a project that was saved while its mark's removal was lost.
  mkdirSync(join(projects, "prj_later", "media"), { recursive: true });
  writeFileSync(join(projects, "prj_later", "media", "med_later.mp4"), "later");
  const gone = String(spawnSync(process.execPath, ["-e", ""]).pid);
  writeFileSync(join(projects, projectId, ".opening"), gone);

  // This engine can still be at it, however long it takes.
  await sweepLeftovers(ctx, Date.now() + 2 * DAY);
  expect(readFileSync(mark, "utf8")).toBe(String(process.pid));
  writeFileSync(mark, gone);
  await sweepLeftovers(ctx);
  expect(existsSync(mark)).toBe(true);
  await sweepLeftovers(ctx, Date.now() + 2 * DAY);
  expect(readdirSync(projects).sort()).toEqual([id, projectId, "prj_later"].sort());
  expect(readdirSync(join(projects, "prj_later", "media"))).toEqual(["med_later.mp4"]);
  expect(readdirSync(join(projects, projectId))).not.toContain(".opening");
  expect(readdirSync(ctx.paths.media(projectId))).toEqual(ctx.repos.projects.listMedia(projectId).map(m => m.path));
});

it.each([["empty", ""], ["as zeros", "\0".repeat(5)]])("removes what was copied of a backup when a power cut left its mark %s", async (_what, mark) => {
  const left = join(ctx.paths.root, "projects", "prj_left");
  mkdirSync(join(left, "media"), { recursive: true });
  writeFileSync(join(left, "media", "med_wide.mp4"), "footage");
  writeFileSync(join(left, ".opening"), mark);
  // It can be a moment old, before its engine's number is in it.
  await sweepLeftovers(ctx);
  expect(existsSync(left)).toBe(true);
  await sweepLeftovers(ctx, Date.now() + 2 * DAY);
  expect(existsSync(left)).toBe(false);
});

it("removes the web videos and other working files a stopped engine left in the system's temporary folder, and nobody else's", async () => {
  const temporary = join(dir, "temporary");
  mkdirSync(temporary);
  for (const name of ["TMPDIR", "TEMP"]) vi.stubEnv(name, temporary);
  const folder = (prefix: string, days: number) => {
    const path = mkdtempSync(join(tmpdir(), prefix)), at = (Date.now() - days * DAY) / 1000;
    writeFileSync(join(path, "part.mp4"), "video");
    utimesSync(path, at, at);
    return path;
  };
  folder("scarlet-web-video-", 2);
  folder("scarlet-web-video-part-", 2);
  // What yt-dlp unpacks for a run, and the copy a picture is located from.
  folder("scarlet-yt-dlp-", 2);
  folder("scarlet-picture-", 2);
  // The keys a computer was known by while Scarlet Server was installed on it.
  folder("scarlet-ssh-", 2);
  // What a render works in, which can also stay behind on Windows while another program holds a file of it.
  for (const work of ["graph", "concat", "captions", "sound", "loudness", "strips"]) folder(`scarlet-${work}-`, 2);
  // Another engine on this computer can still be saving into its own, whatever this one takes the time to be.
  const stays = [folder("scarlet-web-video-part-", 0.9), folder("scarlet-web-video-", 0), folder("another-app-", 40)];
  await sweepLeftovers(ctx, Date.now() + 2 * DAY);
  expect(readdirSync(temporary).map(name => join(temporary, name)).sort()).toEqual(stays.sort());
});
