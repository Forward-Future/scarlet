import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, linkSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { createProject, emptyTimeline, makeMediaClip } from "@scarlet/timeline";
import { resolveFfmpeg } from "@scarlet/render";
import { createApp, type ScarletApp } from "../app.js";
import { Db } from "../db.js";
import { DeviceHandoffs } from "../devices/handoff.js";
import { editorFirst } from "./editorFirst.js";
import { compactStoredGraphics, prepareGraphicMovie, scheduleGraphicCompaction } from "./graphicStorage.js";
import { storeVersion } from "./timeline.js";
import * as disk from "./diskSpace.js";

vi.mock("node:fs", async original => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, linkSync: vi.fn(fs.linkSync), renameSync: vi.fn(fs.renameSync) };
});

let root: string, project: string, path: string, movie: Buffer, app: ScarletApp;
const id = "med_title";
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const graphic = { source: "graphics/gfx_title/index.html", renderHash: "page", holds: [{ start: 0, end: 1 }] };

beforeAll(() => {
  const temp = mkdtempSync(join(tmpdir(), "scarlet-draw-"));
  try {
    const file = join(temp, "title.mov");
    execFileSync(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "color=c=red@0.5:s=96x64:r=24,format=yuva444p10le",
      "-frames:v", "24", "-c:v", "prores_ks", "-profile:v", "4444", "-threads:v", "1", file], { windowsHide: true });
    movie = readFileSync(file);
  } finally { rmSync(temp, { recursive: true, force: true }); }
});

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "scarlet-graphic-storage-"));
  app = createApp({ dataDir: root, skillsSeedDir: join(root, "empty-seed"), env: {}, log() {} });
  const { ctx } = app;
  project = ctx.repos.projects.insert(createProject("Titles")).id;
  ctx.paths.ensureProject(project);
  path = join(ctx.paths.media(project), id + ".mov");
  writeFileSync(path, movie);
  ctx.repos.projects.putMedia(project, { id, name: "Title", path: id + ".mov", kind: "graphic", duration: 1,
    hash: hash(movie), provenance: { by: "agent" }, graphic }, "ready");
  vi.spyOn(disk, "freeDiskBytes").mockResolvedValue(100 * 1024 ** 3);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await app.ctx.close();
  rmSync(root, { recursive: true, force: true });
});

it("stages a new draw separately, falling back to the complete original when low on space", async () => {
  const { ctx } = app;
  vi.mocked(disk.freeDiskBytes).mockResolvedValueOnce(10);
  expect(await prepareGraphicMovie(path, ctx.paths.tmp, ctx.shutdown)).toBeUndefined();
  const staged = await prepareGraphicMovie(path, ctx.paths.tmp, ctx.shutdown);
  expect(staged?.hash).toBe(hash(readFileSync(staged!.path)));
  expect(statSync(staged!.path).size).toBeLessThan(movie.length / 2);
  expect(readFileSync(path)).toEqual(movie);
});

it("compacts a graphic used only by an earlier edit and preserves history, source, name, and last edit time", async () => {
  const { ctx } = app;
  const first = emptyTimeline(project);
  first.tracks[0]!.clips.push(makeMediaClip(id, 0, 1, 0));
  const previous = storeVersion(ctx, project, first, { parent: null });
  const current = storeVersion(ctx, project, emptyTimeline(project), { parent: previous.version });
  ctx.db.prepare("UPDATE projects SET head=? WHERE id=?").run(current.version, project);
  const header = ctx.repos.projects.header(project);
  const history = () => ctx.db.prepare("SELECT * FROM timeline_versions WHERE project_id=? ORDER BY version").all(project);
  const before = history();
  expect(before).toHaveLength(2);
  const events: string[] = [];
  ctx.bus.on("ws", e => { if (e.type === "media.updated") events.push(e.media.id); });
  expect(await compactStoredGraphics(ctx)).toBe(1);
  expect(statSync(path).size).toBeLessThan(movie.length / 2);
  const media = ctx.repos.projects.getMedia(id)!;
  expect(media).toMatchObject({ id, name: "Title", path: id + ".mov", hash: hash(readFileSync(path)), graphic });
  expect(media.fingerprintStamp).toBeUndefined();
  expect(history()).toEqual(before);
  expect(ctx.repos.projects.header(project)).toEqual(header);
  expect(await compactStoredGraphics(ctx)).toBe(0);
  expect(events).toEqual([id]);
  expect(readdirSync(ctx.paths.tmp)).toEqual([]);
});

it("keeps moved, shared, paused, externally modified and user-supplied media out of the migration", async () => {
  const { ctx } = app;
  const original = ctx.repos.projects.getMedia(id)!;
  ctx.db.exec("CREATE TABLE IF NOT EXISTS linked_outgoing (id TEXT PRIMARY KEY, project TEXT, peer TEXT, state TEXT)");
  ctx.db.prepare("INSERT INTO linked_outgoing(id,project,peer,state) VALUES ('move',?,'peer','copying')").run(project);
  expect(await compactStoredGraphics(ctx)).toBe(0);
  ctx.db.exec("DELETE FROM linked_outgoing");
  const link = join(root, "other.mov");
  linkSync(path, link);
  expect(await compactStoredGraphics(ctx)).toBe(0);
  unlinkSync(link);
  const other = ctx.repos.projects.insert(createProject("Other")).id;
  ctx.repos.projects.putMedia(other, { id: "shared", name: "Shared", path, storage: "linked", kind: "graphic" }, "ready");
  expect(await compactStoredGraphics(ctx)).toBe(0);
  ctx.repos.projects.removeMedia("shared");
  ctx.db.prepare("UPDATE projects SET media_paused=1 WHERE id=?").run(project);
  expect(await compactStoredGraphics(ctx)).toBe(0);
  ctx.db.prepare("UPDATE projects SET media_paused=0 WHERE id=?").run(project);
  ctx.repos.projects.putMedia(project, { ...original, provenance: { by: "human" } }, "ready");
  expect(await compactStoredGraphics(ctx)).toBe(0);
  ctx.repos.projects.putMedia(project, { ...original, hash: "a".repeat(64) }, "ready");
  expect(await compactStoredGraphics(ctx)).toBe(0);
  expect(readFileSync(path)).toEqual(movie);
});

it("rechecks active work at installation and rolls back a failed database commit", async () => {
  const { ctx } = app;
  const pending = vi.spyOn(ctx, "projectWorkPending").mockReturnValueOnce(false).mockReturnValue(true);
  expect(await compactStoredGraphics(ctx)).toBe(0);
  pending.mockRestore();
  expect(readFileSync(path)).toEqual(movie);
  ctx.db.exec("CREATE TRIGGER reject_update BEFORE UPDATE ON media BEGIN SELECT RAISE(ABORT, 'full'); END;");
  expect(await compactStoredGraphics(ctx)).toBe(0);
  expect(readFileSync(path)).toEqual(movie);
  expect(ctx.repos.projects.getMedia(id)?.hash).toBe(hash(movie));
  expect(readdirSync(ctx.paths.tmp)).toEqual([]);
  ctx.db.exec("DROP TRIGGER reject_update");
  expect(await compactStoredGraphics(ctx)).toBe(1);
});

it("stops converting graphics on a volume that cannot link the original", async () => {
  const { ctx } = app;
  const second = "med_second";
  writeFileSync(join(ctx.paths.media(project), second + ".mov"), movie);
  ctx.repos.projects.putMedia(project, { ...ctx.repos.projects.getMedia(id)!, id: second, path: second + ".mov" }, "ready");
  const inspected = new Map<string, string>();
  const unsupported = new Set<number>();
  vi.mocked(linkSync).mockImplementationOnce(() => { throw Object.assign(new Error("unsupported"), { code: "ENOTSUP", syscall: "link" }); });
  expect(await compactStoredGraphics(ctx, inspected, unsupported)).toBe(0);
  expect(await compactStoredGraphics(ctx, inspected, unsupported)).toBe(0);
  expect(disk.freeDiskBytes).toHaveBeenCalledTimes(1);
  expect(readFileSync(path)).toEqual(movie);
  expect(readdirSync(ctx.paths.tmp)).toEqual([]);
});

it("does not keep rewriting a graphic that cannot be replaced, but retries a busy file", async () => {
  const { ctx } = app;
  const inspected = new Map<string, string>();
  vi.mocked(renameSync).mockImplementationOnce(() => { throw Object.assign(new Error("read only"), { code: "EROFS", syscall: "rename" }); });
  expect(await compactStoredGraphics(ctx, inspected)).toBe(0);
  expect(await compactStoredGraphics(ctx, inspected)).toBe(0);
  expect(disk.freeDiskBytes).toHaveBeenCalledTimes(1);
  expect(readFileSync(path)).toEqual(movie);
  expect(ctx.repos.projects.getMedia(id)?.hash).toBe(hash(movie));
  expect(readdirSync(ctx.paths.tmp)).toEqual([]);

  // A new session can pick it up after the drive is writable again.
  inspected.clear();
  vi.mocked(renameSync).mockImplementationOnce(() => { throw Object.assign(new Error("busy"), { code: "EBUSY", syscall: "rename" }); });
  expect(await compactStoredGraphics(ctx, inspected)).toBe(0);
  expect(await compactStoredGraphics(ctx, inspected)).toBe(1);
});

it("finishes an interrupted swap and keeps the backup if the installed file was damaged", async () => {
  const { ctx } = app;
  const staged = (await prepareGraphicMovie(path, ctx.paths.tmp, ctx.shutdown))!;
  const backup = join(ctx.paths.tmp, `original-${id}-${staged.hash}.mov`);
  linkSync(path, backup);
  renameSync(staged.path, path);
  await compactStoredGraphics(ctx);
  expect(ctx.repos.projects.getMedia(id)?.hash).toBe(staged.hash);
  expect(existsSync(backup)).toBe(false);
  copyFileSync(path, backup);
  writeFileSync(path, "incomplete");
  await compactStoredGraphics(ctx);
  expect(hash(readFileSync(backup))).toBe(staged.hash);
});

it("yields between missing movies without checking project work, and notices a restored movie", async () => {
  const { ctx } = app;
  const title = ctx.repos.projects.getMedia(id)!;
  unlinkSync(path);
  ctx.repos.projects.putMedia(project, { ...title, id: "med_other", path: "med_other.mov" }, "ready");
  const active = vi.spyOn(editorFirst, "editorActive").mockReturnValue(false);
  const pending = vi.spyOn(ctx, "projectWorkPending");
  const getMedia = ctx.repos.projects.getMedia.bind(ctx.repos.projects);
  const reads = vi.spyOn(ctx.repos.projects, "getMedia").mockImplementation(mediaId => {
    setImmediate(() => active.mockReturnValue(true));
    return getMedia(mediaId);
  });
  expect(await compactStoredGraphics(ctx)).toBe(0);
  expect(reads).toHaveBeenCalledTimes(1);
  expect(pending).not.toHaveBeenCalled();

  reads.mockRestore();
  active.mockReturnValue(false);
  writeFileSync(path, movie);
  expect(await compactStoredGraphics(ctx)).toBe(1);
});

it("retries after playback interrupts cleanup, then returns to the regular interval", async () => {
  const { ctx } = app;
  ctx.repos.projects.update(project, { archived: true });
  const active = vi.spyOn(editorFirst, "editorActive").mockReturnValue(true);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const stop = scheduleGraphicCompaction(ctx);
  const advance = async (ms: number) => {
    await vi.advanceTimersByTimeAsync(ms);
    await Promise.allSettled([...ctx.pending]);
  };
  try {
    await advance(60_000);
    expect(disk.freeDiskBytes).not.toHaveBeenCalled();
    active.mockReturnValue(false);
    vi.mocked(disk.freeDiskBytes).mockImplementationOnce(async () => {
      active.mockReturnValue(true);
      return 100 * 1024 ** 3;
    });
    await advance(60_000);
    expect(disk.freeDiskBytes).toHaveBeenCalledTimes(1);
    expect(readFileSync(path)).toEqual(movie);
    active.mockReturnValue(false);
    await advance(60_000);
    expect(statSync(path).size).toBeLessThan(movie.length / 2);
    const second = "med_later";
    writeFileSync(join(ctx.paths.media(project), second + ".mov"), movie);
    ctx.repos.projects.putMedia(project, { ...ctx.repos.projects.getMedia(id)!, id: second, path: second + ".mov", hash: hash(movie) }, "ready");
    await advance(14 * 60_000);
    expect(disk.freeDiskBytes).toHaveBeenCalledTimes(2);
    await advance(60_000);
    expect(disk.freeDiskBytes).toHaveBeenCalledTimes(3);
  } finally {
    stop();
    vi.useRealTimers();
  }
});

it("protects the advertised bytes of a linked hand-off from another engine until its last offer expires", async () => {
  const { ctx } = app;
  const db = new Db(ctx.paths.db);
  const handoffs = new DeviceHandoffs({ ...ctx, db });
  const day = 86_400_000;
  const start = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(start);
  const offer = async (size: number) => {
    const response = await handoffs.offer("peer", { files: [{ path: "Media/Title.mov", source: path, size }], mediaBytes: size });
    return await response.json() as { files: { source: string; size: number }[]; mediaBytes: number };
  };
  try {
    // A hand-off starting after conversion begins must still stop the final swap.
    vi.mocked(disk.freeDiskBytes).mockImplementationOnce(async () => {
      await offer(movie.length);
      return 100 * 1024 ** 3;
    });
    expect(await compactStoredGraphics(ctx)).toBe(0);
    clock.mockReturnValue(start + day / 2);
    const next = await offer(movie.length);
    clock.mockReturnValue(start + day + 1);
    expect(await compactStoredGraphics(ctx)).toBe(0);
    const download = handoffs.read("peer", next.files[0]!.source);
    expect(download.headers.get("content-length")).toBe(String(movie.length));
    expect(Buffer.from(await download.arrayBuffer())).toEqual(movie);
    clock.mockReturnValue(start + 2 * day);
    expect(await compactStoredGraphics(ctx)).toBe(1);
    // A graphic compacted between building the file list and making the offer advertises its new size.
    const size = statSync(path).size;
    expect(size).toBeLessThan(movie.length);
    expect(await offer(movie.length)).toMatchObject({ files: [{ size }], mediaBytes: size });
  } finally { db.close(); }
});
