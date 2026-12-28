import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createProject, sha256 } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "../app.js";
import type { RenderAdapter } from "../render/adapter.js";
import { scarletRenderAdapter } from "../render/scarletRender.js";
import * as machine from "./machine.js";
import { sourcePreviews } from "./sourcePreviews.js";
import { pruneCaches } from "./storage.js";
import * as steadyCopy from "./steadyCopy.js";

const MOVIE = "a finished preview copy ".repeat(4096);
let dir: string, app: ScarletApp, recipe: string, encodes: number, duration: number;
/** Runs once, as the next copy is read back to be checked. */
let whileTaking: (() => void) | undefined;

const render: Partial<RenderAdapter> = {
  probeMedia: async () => ({ kind: "video", duration, hasAudio: false, hasAlpha: false, width: 1920, height: 1080, fps: 30 }) as never,
  hashFile: async (file, told, signal) => {
    if (file.includes(".part")) { const act = whileTaking; whileTaking = undefined; act?.(); }
    return scarletRenderAdapter.hashFile(file, told, signal);
  },
  makeProxy: async (_input, output, opts) => {
    if (await opts.takeFinished?.(recipe)) return;
    opts.signal?.throwIfAborted();
    encodes++;
    writeFileSync(output, MOVIE);
  },
};
const open = () => createApp({ dataDir: dir, skillsSeedDir: join(dir, "empty-seed"), env: {}, log: () => {}, render: { ...scarletRenderAdapter, ...render } });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "scarlet-finished-copies-"));
  recipe = "encoder one"; encodes = 0; duration = 90; whileTaking = undefined;
  vi.spyOn(machine, "effectiveRenderLimits").mockReturnValue({ concurrency: 2, burst: 0, lowMemory: false });
  app = open();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await app.ctx.close();
  rmSync(dir, { recursive: true, force: true });
});

/** A new project holding this recording, fingerprinted. */
function project(bytes = "camera original", more: Record<string, unknown> = {}) {
  const { ctx } = app, { id } = ctx.repos.projects.insert(createProject("Project"));
  ctx.paths.ensureProject(id);
  const file = join(ctx.paths.media(id), "source.mov"), mediaId = "med_" + id.replace(/\W/g, "");
  writeFileSync(file, bytes);
  const { size, mtimeMs, ctimeMs } = statSync(file);
  ctx.repos.projects.putMedia(id, { id: mediaId, name: "source", path: "source.mov", kind: "video", duration: 90, fps: 30, width: 1920, height: 1080,
    previewMode: "on-demand", hash: sha256(bytes), fingerprintStamp: { size, mtimeMs, ctimeMs }, ...more } as never, "ready");
  return { id, mediaId, proxies: ctx.paths.proxies(id) };
}
type Made = ReturnType<typeof project>;
const media = ({ id, mediaId }: Made) => ({ ...app.ctx.repos.projects.getMedia(mediaId)!, projectId: id });
async function prepare(made: Made) {
  await (await sourcePreviews.full(app.ctx, media(made), true)).run;
  return copyOf(made);
}
const copyOf = ({ proxies }: Made) => join(proxies, readdirSync(proxies).find(name => name.startsWith("cached-") && !name.includes(".part")) ?? "missing");
const leftovers = ({ proxies }: Made) => readdirSync(proxies).filter(name => name.includes(".part"));
const noted = () => (app.ctx.db.prepare("SELECT count(*) AS n FROM finished_copies").get() as { n: number }).n;

it("takes a recording's finished copy from another project, as a file of its own that looks new to cleanup", async () => {
  const first = project(), second = project();
  const from = await prepare(first);
  // Old enough to detect a preserved timestamp, recent enough to survive low-disk cleanup.
  const earlier = new Date(Date.now() - 2 * 3_600_000);
  utimesSync(from, earlier, earlier);
  await pruneCaches(app.ctx, { freeBytes: 6 * 1024 ** 3 });
  const to = await prepare(second);
  expect(encodes).toBe(1);
  expect(readFileSync(to, "utf8")).toBe(MOVIE);
  expect(lstatSync(to).isSymbolicLink()).toBe(false);
  expect(statSync(to).ino).not.toBe(statSync(from).ino);
  expect(statSync(to).nlink).toBe(1);
  expect(Date.now() - statSync(to).mtimeMs).toBeLessThan(3_600_000);
  // Clearing or damaging one leaves the other as it was, and a third project can take either.
  writeFileSync(from, "overwritten");
  expect(readFileSync(to, "utf8")).toBe(MOVIE);
  rmSync(from);
  expect(readFileSync(await prepare(project()), "utf8")).toBe(MOVIE);
  expect(encodes).toBe(1);
});

it.each<[string, () => Made]>([
  ["other bytes", () => project("another recording")],
  ["another audio track", () => project(undefined, { audioTrack: 1, hasAudio: true, audioStreams: [{ index: 0 }, { index: 1 }] })],
  ["another way of reading its colours", () => project(undefined, { color: { hdr: "pq" } })],
  ["a file changed since its fingerprint", () => { const made = project(); writeFileSync(join(app.ctx.paths.media(made.id), "source.mov"), "edited original"); return made; }],
  ["another encoder", () => { recipe = "encoder two"; return project(); }],
  ["another preview size", () => { app.ctx.repos.settings.update({ render: { previewHeight: 720 } }); return project(); }],
])("makes the copy from the recording for %s", async (_, next) => {
  await prepare(project());
  const second = next();
  await prepare(second);
  expect(encodes).toBe(2);
  expect(existsSync(copyOf(second))).toBe(true);
});

it("never takes a copy from a project in the trash or gone for good", async () => {
  const first = project();
  await prepare(first);
  app.ctx.repos.projects.softDelete(first.id);
  await prepare(project());
  expect(encodes).toBe(2);
  app.ctx.db.prepare("DELETE FROM projects WHERE id = ?").run(first.id);
  expect(noted()).toBe(1);
});

it.each<[string, (file: string) => void]>([
  ["cut short", file => truncateSync(file, 1000)],
  ["damaged without changing size", file => writeFileSync(file, "x" + MOVIE.slice(1))],
  ["cleared", file => rmSync(file)],
  ["replaced by a folder", file => { rmSync(file); mkdirSync(file); }],
])("makes the copy again when the other project's is %s, and forgets that one", async (_, spoil) => {
  const first = project(), second = project();
  spoil(await prepare(first));
  expect(readFileSync(await prepare(second), "utf8")).toBe(MOVIE);
  expect(encodes).toBe(2);
  expect(leftovers(second)).toEqual([]);
  expect(app.ctx.db.prepare("SELECT project_id FROM finished_copies").all()).toEqual([{ project_id: second.id }]);
});

it("doesn't trust a copy of another length", async () => {
  await prepare(project());
  duration = 30;
  await prepare(project());
  expect(encodes).toBe(2);
});

it("carries nothing on from a project trashed while its copy is taken", async () => {
  const first = project(), second = project();
  await prepare(first);
  whileTaking = () => app.ctx.repos.projects.softDelete(first.id);
  await prepare(second);
  expect(encodes).toBe(2);
  expect(leftovers(second)).toEqual([]);
});

it("finishes with the bytes it already has when the other project's copy is cleared meanwhile", async () => {
  const first = project(), second = project();
  const from = await prepare(first);
  whileTaking = () => rmSync(from);
  expect(readFileSync(await prepare(second), "utf8")).toBe(MOVIE);
  expect(encodes).toBe(1);
});

it("copies the bytes on a drive that can't clone, and makes the copy itself when that fails", async () => {
  const copy = steadyCopy.cloneOrSteadyCopy;
  const copies = vi.spyOn(steadyCopy, "cloneOrSteadyCopy").mockImplementation((from, to, signal, options) => copy(from, to, signal, { ...options, clone: async () => false }));
  await prepare(project());
  expect(readFileSync(await prepare(project()), "utf8")).toBe(MOVIE);
  expect(copies).toHaveBeenCalledTimes(1);
  expect(encodes).toBe(1);
  // A full drive partway: what was written goes, and the encoder reports the drive as it always did.
  copies.mockImplementation(async (_, to) => { writeFileSync(to, "half"); throw Object.assign(new Error("no space left"), { code: "ENOSPC" }); });
  const third = project();
  await prepare(third);
  expect(encodes).toBe(2);
  expect(leftovers(third)).toEqual([]);
});

it("stops with its project, leaves no half copy, and takes the copy after a restart", async () => {
  await prepare(project());
  const second = project();
  whileTaking = () => app.ctx.stopMedia(second.id, true);
  await prepare(second);
  expect(existsSync(copyOf(second))).toBe(false);
  expect(leftovers(second)).toEqual([]);
  expect(encodes).toBe(1);
  await app.ctx.close();
  app = open();
  expect(readFileSync(await prepare(second), "utf8")).toBe(MOVIE);
  expect(encodes).toBe(1);
});

it("finds a copy by its name alone, however many projects there are", async () => {
  const plan = app.ctx.db.prepare(`EXPLAIN QUERY PLAN SELECT c.project_id FROM finished_copies c JOIN projects p ON p.id = c.project_id
    WHERE c.name = ? AND c.recipe = ? AND c.project_id <> ? AND p.deleted_at IS NULL LIMIT 4`).all("", "", "") as { detail: string }[];
  expect(plan.map(step => step.detail).join("\n")).not.toMatch(/SCAN/);
  // Copies that went missing are looked for once, and a bounded number at a time.
  const first = project();
  const name = (await prepare(first)).slice(first.proxies.length + 1);
  for (let i = 0; i < 9; i++) {
    const other = project();
    copyFileSync(join(first.proxies, name), join(other.proxies, name));
    app.ctx.db.prepare("INSERT INTO finished_copies VALUES (?, ?, ?, ?, ?)").run(name, other.id, recipe, 1, "stale");
  }
  const before = noted();
  await prepare(project());
  expect(before - noted()).toBeLessThanOrEqual(4);
});
