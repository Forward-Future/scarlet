import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProject } from "@scarlet/timeline";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createApp } from "../app.js";
import type { Ctx } from "../context.js";
import { sweepLeftovers } from "./leftovers.js";

const DAY = 24 * 60 * 60 * 1000;
let dir: string, ctx: Ctx;
const open = () => { ctx = createApp({ dataDir: join(dir, "library"), env: {}, log() {} }).ctx; };
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "scarlet-leftovers-")); open(); });
afterEach(async () => {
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
