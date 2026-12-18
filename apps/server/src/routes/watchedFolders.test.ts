import { appendFileSync, copyFileSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { TASK_HEADER, type WatchedFolder } from "@scarlet/shared";
import { createProject } from "@scarlet/timeline";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken, editorToken, publishDesktopSession } from "../auth.js";
import { ffmpeg } from "../render/ffmpeg.js";
import * as diskSpace from "../services/diskSpace.js";
import { recoverIngest } from "../services/ingest.js";
import { watchedFolders } from "../services/watchedFolders.js";

// Model two NTFS files created in the same clock tick with adjacent 64-bit file IDs.
const fileIds = vi.hoisted(() => new Map<string, bigint>());
// Model a drive that lists a path where a name belongs.
const listedAs = vi.hoisted(() => new Map<string, string>());
// Model the watched folder on a drive of its own. The system numbers a drive afresh each time it is connected.
const drive = vi.hoisted((): { folder: string; dev?: bigint; born?: bigint } => ({ folder: "" }));
// Model that drive as a memory card. `id`: its own ID, and `asked`: how often that was read. `watched`: the number and creation
// time of the watched folder, which is the card itself or the folder `below` on it. `kind`: what Linux calls an exFAT or FAT
// card. It gives each thing on one a new number (`numbers`) whenever it reads it in. `made`: when each recording was made.
type Card = { kind?: number; id?: string; asked: number; watched?: [number: bigint, born: bigint]; below: string; numbers?: Map<string, bigint>; made: Map<string, bigint>; next: bigint };
const card = vi.hoisted((): Card => ({ asked: 0, below: "", made: new Map(), next: 2n }));
vi.mock("../services/driveId.js", () => ({ driveId: async () => { card.asked++; return card.id; } }));
vi.mock("node:fs/promises", async real => {
  const fs = await real<typeof import("node:fs/promises")>();
  const connected = <T extends { dev: number | bigint; ino: number | bigint }>(path: unknown, info: T) => {
    if (drive.dev === undefined || !String(path).startsWith(drive.folder)) return info;
    const watched = String(path) === join(drive.folder, card.below) ? card.watched : undefined;
    if (!watched && card.numbers && !card.numbers.has(String(path))) card.numbers.set(String(path), card.next++);
    const ino = watched?.[0] ?? card.numbers?.get(String(path)), born = watched?.[1] ?? drive.born ?? card.made.get(String(path));
    return Object.assign(info, typeof info.dev === "bigint"
      ? { dev: drive.dev, ...(ino !== undefined && { ino }), ...(born !== undefined && { birthtimeNs: born }),
        // An exFAT card has no times of its own.
        ...(card.watched && String(path) === drive.folder && { mtimeNs: 0n, ctimeNs: 0n }) }
      : { dev: Number(drive.dev), ...(ino !== undefined && { ino: Number(ino) }) });
  };
  return { ...fs, stat: async (...args: Parameters<typeof fs.stat>) => connected(args[0], await fs.stat(...args)),
    statfs: async (path: string) => Object.assign(await fs.statfs(path), path.startsWith(drive.folder) && { type: card.kind ?? 0 }),
    lstat: async (...args: Parameters<typeof fs.lstat>) => {
    const info = connected(args[0], await fs.lstat(...args));
    const id = fileIds.get(String(args[0]));
    if (id !== undefined) Object.assign(info, typeof info.ino === "bigint"
      ? { ino: id, birthtimeNs: 1000000n, birthtimeMs: 1n }
      : { ino: Number(id), birthtimeMs: 1 });
    return info;
  }, opendir: async (...args: Parameters<typeof fs.opendir>) => {
    const dir = await fs.opendir(...args);
    return !listedAs.size ? dir : (async function* () {
      for await (const entry of dir) yield Object.assign(entry, { name: listedAs.get(entry.name) ?? entry.name });
    })();
  } };
});

let app: ScarletApp, root: string, folder: string, project: string, fixture: string, desktop: string, clock: number;
const endpoint = (id = project) => `/projects/${id}/watched-folders`;
const open = (dataDir = join(root, "library")) => {
  app = createApp({ dataDir, skillsSeedDir: join(root, "empty"), env: {}, log() {} });
  publishDesktopSession(app.ctx, 41001);
  desktop = JSON.parse(readFileSync(join(dataDir, "desktop-session.json"), "utf8")).token;
};
beforeEach(async () => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "scarlet-watches-")));
  folder = join(root, "Audio drops");
  mkdirSync(folder);
  drive.folder = folder;
  open();
  clock = Date.now();
  app.ctx.repos.settings.update({ transcription: { provider: "none" }, mediaStorage: "copy" });
  project = app.ctx.repos.projects.insert(createProject("Interview")).id;
  fixture = join(root, "fixture.wav");
  await ffmpeg(["-f", "lavfi", "-i", "sine=d=0.3", "-y", fixture]);
});
afterEach(async () => {
  fileIds.clear();
  listedAs.clear();
  drive.dev = drive.born = undefined;
  Object.assign(card, { kind: undefined, id: undefined, asked: 0, watched: undefined, below: "", numbers: undefined });
  card.made.clear();
  vi.restoreAllMocks();
  vi.useRealTimers();
  await app.ctx.close();
  rmSync(root, { recursive: true, force: true });
});
function call(path: string, method = "GET", body?: unknown, token = editorToken(app.ctx), headers = {}) {
  return app.app.request("/api" + path, { method, body: JSON.stringify(body),
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", ...headers } });
}
async function add(id = project) {
  const reply = await call(endpoint(id), "POST", { folder });
  expect(reply.status, await reply.clone().text()).toBe(200);
  return ((await reply.json()) as { watch: WatchedFolder }).watch;
}
async function list(id = project, token = editorToken(app.ctx)) {
  const reply = await call(endpoint(id), "GET", undefined, token);
  expect(reply.status).toBe(200);
  return ((await reply.json()) as { folders: WatchedFolder[] }).folders;
}
const scan = (advance = 5_000) => watchedFolders(app.ctx).scan(clock += advance);
const media = (id = project) => app.ctx.repos.projects.listMedia(id);
const drop = (name: string) => copyFileSync(fixture, join(folder, name));
const stop = (id: string) => call(endpoint() + "/" + id, "DELETE");

it("only lets the local editor opt in or stop, and hides paths from standalone results without granting folder access", async () => {
  const watch = await add();
  expect(watch).toEqual({ id: expect.any(String), name: "Audio drops", folder, results: [] });
  expect((await add()).id).toBe(watch.id);
  expect(await list()).toEqual([watch]);
  expect(await list(project, desktop)).toEqual([{ id: watch.id, name: "Audio drops", results: [] }]);
  for (const [token, headers] of [[desktop, {}], [accessToken(app.ctx), {}],
    [editorToken(app.ctx), { "x-scarlet-peer": "1" }], [editorToken(app.ctx), { [TASK_HEADER]: "task" }]] as const) {
    expect((await call(endpoint(), "POST", { folder }, token, headers)).status).toBe(403);
    expect((await call(endpoint() + "/" + watch.id, "DELETE", undefined, token, headers)).status).toBe(403);
  }
  expect((await call(endpoint(), "GET", undefined, accessToken(app.ctx))).status).toBe(403);
  for (const headers of [{ "x-scarlet-peer": "1" }, { [TASK_HEADER]: "task" }]) {
    expect((await call(endpoint(), "GET", undefined, desktop, headers)).status).toBe(403);
  }
  const other = app.ctx.repos.projects.insert(createProject("Other")).id;
  expect(await list(other)).toEqual([]);
  expect((await call(endpoint(other) + "/" + watch.id, "DELETE")).status).toBe(404);
  expect(await (await call("/media-import-access")).json()).toEqual({ grants: [], pending: [] });
  expect((await stop(watch.id)).status).toBe(200);
  expect(await list()).toEqual([]);
});

it("ignores pre-existing, partial, hidden, nested and changing files until the new recording finishes copying", async () => {
  drop("existing.wav");
  const events: string[] = [];
  app.ctx.bus.on("ws", event => { if (event.type === "watched_folders.updated") events.push(event.projectId); });
  const watch = await add();
  drop("take.part.wav");
  drop("take.wav.partial");
  drop("take.tmp.wav");
  drop(".hidden.wav");
  drop("notes.txt");
  mkdirSync(join(folder, "subfolder"));
  copyFileSync(fixture, join(folder, "subfolder", "other.wav"));
  const source = join(folder, "new.WAV");
  writeFileSync(source, "starting");
  await scan();
  appendFileSync(source, "more data");
  await scan();
  copyFileSync(fixture, source);
  await scan();
  await scan(4_999);
  expect(media()).toHaveLength(0);
  await scan(1);
  expect(media().map(m => m.name)).toEqual(["new.WAV"]);
  const id = media()[0]!.id;
  expect((await list(project, desktop))[0]?.results).toEqual([{ name: "new.WAV", at: expect.any(Number), mediaId: id }]);
  expect(events).toEqual([project, project]);
  await vi.waitFor(() => expect(app.ctx.db.prepare("SELECT 1 FROM activity WHERE project_id = ? AND type = 'media.added'").get(project)).toBeTruthy(), { timeout: 10_000 });
  await stop(watch.id);
  drop("after.wav");
  await scan();
  await scan();
  expect(media().map(m => m.id)).toEqual([id]);
});

it("recovers arrivals while closed, deduplicates approved imports per project, and never resurrects removed media", async () => {
  const other = app.ctx.repos.projects.insert(createProject("Other")).id;
  await add();
  await add(other);
  drop("shared.wav");
  const path = join(folder, "shared.wav");
  const first = call(`/projects/${project}/media/import-local`, "POST", { path }, desktop);
  const prompt = await vi.waitFor(async () => {
    const body = await (await call("/media-import-access")).json() as { pending: { id: string }[] };
    expect(body.pending).toHaveLength(1);
    return body.pending[0]!;
  }, { timeout: 10_000 });
  await call("/media-import-access/requests/" + prompt.id, "POST", { decision: "once" });
  const id = (await (await first).json() as { media: { id: string } }).media.id;
  await app.ctx.close();
  drop("offline.wav");
  open();
  await scan();
  await scan();
  expect(media()).toHaveLength(2);
  expect(media(other)).toHaveLength(2);
  expect((await list())[0]?.results.find(r => r.name === "shared.wav")?.mediaId).toBe(id);
  expect(media(other).some(m => m.id === id)).toBe(false);
  await vi.waitFor(() => expect(media().every(m => m.status === "ready")).toBe(true), { timeout: 10_000 });
  app.ctx.repos.projects.removeMedia(id);
  await app.ctx.close();
  open();
  await scan();
  await scan();
  expect(media().map(m => m.name)).toEqual(["offline.wav"]);
  expect((await list())[0]?.results).toHaveLength(2);
});

it.each(["current", "older"])("imports the original watched recording after Locate in a %s build points its item at another take", async build => {
  await add();
  drop("first.wav");
  await scan();
  await scan();
  // Both imports return before the background job fingerprints the audio.
  await Promise.all(app.ctx.pending);
  const first = media()[0]!;
  expect(first).toMatchObject({ status: "ready", hash: expect.any(String) });
  const other = join(root, "other.wav");
  await ffmpeg(["-f", "lavfi", "-i", "sine=f=880:d=0.3", "-y", other]);
  const moved = await call(`/projects/${project}/media/${first.id}/relink`, "PUT", { path: other });
  expect(moved.status, await moved.clone().text()).toBe(200);
  expect(media()[0]!.hash).not.toEqual(first.hash);
  expect(media()[0]!.importId).not.toBe(first.importId);
  if (build === "older") app.ctx.repos.projects.putMedia(project, { ...media()[0]!, importId: first.importId }, "ready");
  const original = () => call(`/projects/${project}/media/import-local`, "POST", { path: join(folder, "first.wav") }, desktop);
  const importing = original();
  const prompt = await vi.waitFor(async () => {
    const body = await (await call("/media-import-access")).json() as { pending: { id: string }[] };
    expect(body.pending).toHaveLength(1);
    return body.pending[0]!;
  }, { timeout: 10_000 });
  await call("/media-import-access/requests/" + prompt.id, "POST", { decision: "folder" });
  const result = await importing;
  expect(result.status).toBe(201);
  const added = (await result.json()).media;
  expect(added.id).not.toBe(first.id);
  await Promise.all(app.ctx.pending);
  expect(app.ctx.repos.projects.getMedia(added.id)).toMatchObject({ status: "ready", hash: first.hash });
  expect((await (await original()).json()).media.id).toBe(added.id);
  expect(media()).toHaveLength(2);
});

it.skipIf(process.platform === "win32")("refuses redirected folders and ignores links, including a swap after the first observation", async () => {
  const alias = join(root, "alias");
  symlinkSync(folder, alias, "dir");
  for (const path of [alias, app.ctx.paths.root, "/", folder + "/../Audio drops"]) {
    expect((await call(endpoint(), "POST", { folder: path })).ok).toBe(false);
  }
  await add();
  symlinkSync(fixture, join(folder, "link.wav"));
  linkSync(fixture, join(folder, "hard.wav"));
  drop("swap.wav");
  await scan();
  rmSync(join(folder, "swap.wav"));
  symlinkSync(fixture, join(folder, "swap.wav"));
  await scan();
  await scan();
  expect(media()).toEqual([]);
  expect((await list())[0]?.results).toEqual([]);
});

it("pauses for an offline or replaced folder, media pause and Trash, then resumes the original folder", async () => {
  await add();
  const moved = join(root, "original");
  renameSync(folder, moved);
  await scan();
  expect((await list())[0]?.error).toMatch(/drive/);
  mkdirSync(folder);
  drop("wrong.wav");
  await scan(30_000);
  expect((await list())[0]?.error).toMatch(/changed/);
  rmSync(folder, { recursive: true });
  renameSync(moved, folder);
  drop("right.wav");
  app.ctx.repos.projects.update(project, { mediaPaused: true });
  await scan(30_000);
  await scan();
  app.ctx.repos.projects.update(project, { mediaPaused: false });
  app.ctx.repos.projects.softDelete(project);
  await scan();
  await scan();
  expect(media()).toEqual([]);
  app.ctx.repos.projects.restore(project);
  await scan();
  await scan();
  expect((await list())[0]?.error).toBeUndefined();
  expect(media().map(m => m.name)).toEqual(["right.wav"]);
});

it.skipIf(process.platform !== "darwin")("watches a folder whichever way its accent is typed", async () => {
  // Mac apps store an accent apart from its letter. People type the two as one.
  const stored = join(root, "Sesión".normalize("NFD"));
  mkdirSync(stored);
  folder = stored.normalize("NFC");
  await add();
  drop("one.wav");
  await scan();
  await scan();
  expect((await list())[0]?.error).toBeUndefined();
  expect(media().map(m => m.name)).toEqual(["one.wav"]);
});

it("carries on when the folder's drive comes back under another device number", async () => {
  drive.dev = 101n;
  drop("before.wav");
  await add();
  drop("one.wav");
  await scan();
  await scan();
  expect(media().map(m => m.name)).toEqual(["one.wav"]);
  // Another drive was connected first this time.
  drive.dev = 102n;
  drop("two.wav");
  await scan(65_000);
  await scan();
  expect((await list())[0]?.error).toBeUndefined();
  expect(media().map(m => m.name).sort()).toEqual(["one.wav", "two.wav"]);
  await app.ctx.close();
  drive.dev = 103n;
  open();
  await scan();
  await scan();
  expect((await list())[0]?.error).toBeUndefined();
  expect(media()).toHaveLength(2);
});

// What a date that nothing wrote reads as: the start of 1980 on an exFAT or FAT card, here in the time zone furthest west.
const EMPTY = BigInt(Date.UTC(1980, 0, 1, 12)) * 1_000_000n;

it.each([
  ["nothing", 0n],
  ["the start of 1980", EMPTY],
  // Windows counts from there.
  ["1601", BigInt(Date.UTC(1601, 0, 1)) * 1_000_000n],
])("doesn't take a folder on another drive for the original when only the device number tells them apart, and its date reads as %s", async (_date, born) => {
  drive.dev = 101n;
  drive.born = born;
  await add();
  drive.dev = 102n;
  drop("other.wav");
  await scan();
  await scan(30_000);
  expect((await list())[0]?.error).toMatch(/changed/);
  expect(media()).toEqual([]);
});

const EXFAT = 0x2011bab0, FAT = 0x4d44;
const time = (n: bigint) => BigInt(Date.UTC(2026, 0, 1)) * 1_000_000n + n * 10_000_000n;
/** A recording made on the card, after the one before. `born`: what its creation time reads as. */
function record(name: string, born?: bigint) {
  drop(name);
  const at = time(card.next++), seconds = Number(at / 1_000_000n) / 1000;
  utimesSync(join(folder, name), seconds, seconds);
  card.made.set(join(folder, name), born ?? at);
}
/** Take the card out and put one in, so quickly that no look at the folder falls in between. What it shows up in changes. */
function reconnect({ dev = drive.dev, ...as }: Partial<Card> & { dev?: bigint } = {}) {
  drive.dev = dev;
  Object.assign(card, as);
  card.numbers?.clear();
  mkdirSync(join(root, "place"));
  rmdirSync(join(root, "place"));
}
/** What was added so far, after the folder was looked at often enough for anything new in it. */
async function added() {
  await scan(65_000);
  await scan();
  const { error } = (await list())[0]!;
  return { ...(error && { error }), names: media().map(m => m.name).sort() };
}
const changed = expect.stringMatching(/changed/);

it.each([
  // Before version 6.0, Linux doesn't say when anything on a FAT card was made.
  ["an exFAT card", { kind: EXFAT }],
  ["a FAT card", { kind: FAT }],
  ["a FAT card before Linux 6.0", { kind: FAT, id: "1A2B-3C4D", born: 0n }],
  ["a card whose recorder dates no take", { kind: EXFAT, made: EMPTY }],
])("adds only new takes from a folder on %s, though Linux gives all of it new numbers", async (_kind, { born, made, ...kind }: { kind: number; id?: string; born?: bigint; made?: bigint }) => {
  Object.assign(card, kind, { numbers: new Map() });
  drive.dev = 101n;
  drive.born = born;
  record("before.wav", made);
  await add();
  record("one.wav", made);
  expect(await added()).toEqual({ names: ["one.wav"] });
  // Linux let go of what it had read of the card, as it does when it needs the memory.
  card.numbers!.clear();
  expect(await added()).toEqual({ names: ["one.wav"] });
  reconnect({ dev: 102n });
  record("two.wav", made);
  expect(await added()).toEqual({ names: ["one.wav", "two.wav"] });
  // One recorded over the first is new, under its old name.
  rmSync(join(folder, "one.wav"));
  record("one.wav", made);
  expect(await added()).toEqual({ names: ["one.wav", "one.wav", "two.wav"] });
  await app.ctx.close();
  card.numbers!.clear();
  open();
  expect(await added()).toEqual({ names: ["one.wav", "one.wav", "two.wav"] });
});

it.each<[string, Partial<Card>, (connection: bigint) => Card["watched"]]>([
  // Linux dates an exFAT card from when it was connected. A Mac doesn't date a card, and gives them all the same number.
  ["a card on Linux", { kind: EXFAT }, n => [1n, time(n)]],
  ["a card on a Mac", {}, () => [5n, 0n]],
  // The first folder on a card often has the same number too, and not every recorder dates it.
  ["a recorder's folder on a FAT card on a Mac", { below: "FOLDER01" }, () => [3n, 0n]],
  ["a recorder's folder on an exFAT card on a Mac", { below: "FOLDER01" }, () => [6n, EMPTY]],
  ["a recorder's folder on Linux", { kind: EXFAT, below: "FOLDER01" }, n => [n * 100n, EMPTY]],
  // One whose clock was never set can date it the same on every card.
  ["a recorder's folder with a wrong date on Linux", { kind: FAT, below: "FOLDER01" }, n => [n * 100n, time(0n)]],
])("knows %s from the one on a card of the same name", async (_what, kind, watched) => {
  Object.assign(card, kind, { id: "1A2B-3C4D", watched: watched(1n), numbers: kind.kind && new Map() });
  folder = join(folder, card.below);
  mkdirSync(folder, { recursive: true });
  drive.dev = 101n;
  record("before.wav");
  await add();
  record("one.wav");
  expect(await added()).toEqual({ names: ["one.wav"] });
  // A Mac starts a program to read the ID, so that is no part of a later look.
  const { asked } = card;
  for (let i = 0; i < 3; i++) await scan(65_000);
  expect(card.asked).toBe(asked);
  // The other card has its own older recordings.
  const other = join(root, "other"), original = join(root, "original");
  mkdirSync(join(other, card.below), { recursive: true });
  copyFileSync(fixture, join(other, card.below, "wedding.wav"));
  renameSync(drive.folder, original);
  renameSync(other, drive.folder);
  reconnect({ id: "5E6F-7081", watched: watched(2n) });
  expect(await added()).toEqual({ error: changed, names: ["one.wav"] });
  for (let i = 0; i < 3; i++) await scan(30_000);
  expect(media()).toHaveLength(1);
  expect(card.asked).toBeLessThanOrEqual(asked + 1);
  // The first one is known again, whatever its number is this time.
  renameSync(drive.folder, other);
  renameSync(original, drive.folder);
  reconnect({ dev: 102n, id: "1A2B-3C4D", watched: watched(3n) });
  record("two.wav");
  await scan(30_000);
  expect(await added()).toEqual({ names: ["one.wav", "two.wav"] });
  await app.ctx.close();
  reconnect({ dev: 103n, watched: watched(4n) });
  open();
  expect(await added()).toEqual({ names: ["one.wav", "two.wav"] });
});

it("keeps watching a card whose ID can't be read, and saves it once it can be", async () => {
  card.watched = [5n, 0n];
  drive.dev = 101n;
  await add();
  record("one.wav");
  expect(await added()).toEqual({ names: ["one.wav"] });
  reconnect();
  record("two.wav");
  expect(await added()).toEqual({ names: ["one.wav", "two.wav"] });
  // A card watched since before IDs were saved gets its own in the same way.
  reconnect({ id: "1A2B-3C4D" });
  expect(await added()).toEqual({ names: ["one.wav", "two.wav"] });
  reconnect({ id: undefined });
  expect(await added()).toEqual({ names: ["one.wav", "two.wav"] });
  // With another number too, nothing tells it is the same card until the ID can be read.
  reconnect({ dev: 102n });
  expect(await added()).toMatchObject({ error: changed });
  card.id = "1A2B-3C4D";
  await scan(30_000);
  expect(await added()).toEqual({ names: ["one.wav", "two.wav"] });
  reconnect({ id: "5E6F-7081" });
  expect(await added()).toMatchObject({ error: changed });
});

it.each([
  ["a folder on an exFAT card", { kind: EXFAT }],
  ["a folder whose recorder dates no take", { kind: EXFAT, made: EMPTY }],
  ["an exFAT card", { kind: EXFAT, watched: [1n, time(1n)] as [bigint, bigint] }],
  ["a FAT card before version 6.0", { kind: FAT, watched: [1n, 0n] as [bigint, bigint], born: 0n }],
])("goes on with what an earlier Scarlet watched on Linux, %s, without adding anything again", async (_what, { kind, watched, born, made }: { kind: number; watched?: [bigint, bigint]; born?: bigint; made?: bigint }) => {
  Object.assign(card, { watched, id: "1A2B-3C4D", numbers: new Map() });
  drive.dev = 101n;
  drive.born = born;
  record("before.wav", made);
  writeFileSync(join(folder, "broken.wav"), "broken");
  await add();
  record("one.wav", made);
  writeFileSync(join(folder, "bad.wav"), "broken");
  expect(await added()).toEqual({ names: ["one.wav"] });
  expect((await list())[0]!.results).toHaveLength(2);
  await app.ctx.close();
  // It took no notice of the kind of card, went by the numbers and saved no ID.
  open();
  expect(JSON.parse((app.ctx.db.prepare("SELECT identity FROM watched_folders").get() as { identity: string }).identity)[1]).toMatch(/^\d+$/);
  app.ctx.db.exec("UPDATE watched_folders SET drive_id = NULL");
  card.kind = kind;
  card.numbers!.clear();
  if (born === undefined) record("two.wav");
  const names = born === undefined ? ["one.wav", "two.wav"] : ["one.wav"];
  expect(await added()).toEqual({ names });
  // From here on it is known like any other.
  reconnect({ dev: 102n, ...(watched && { watched: [1n, watched[1] && time(2n)] as [bigint, bigint] }) });
  record("three.wav", made);
  expect(await added()).toEqual({ names: [...names, "three.wav"].sort() });
  expect((await list())[0]!.results.filter(r => r.error)).toHaveLength(1);
});

it.each([["an exFAT card", EXFAT], ["a FAT card", FAT]])("tells takes that were moved or renamed on %s from new ones on Linux", async (_what, kind) => {
  Object.assign(card, { kind, id: "1A2B-3C4D", numbers: new Map() });
  drive.dev = 101n;
  card.made.set(folder, time(0n));
  const move = (from: string, to: string, onLinux = true) => {
    const old = join(folder, from), moved = join(folder, to);
    renameSync(old, moved);
    for (const kept of [card.made, card.numbers!]) for (const [path, value] of [...kept]) if (path.startsWith(old)) {
      kept.delete(path);
      kept.set(moved + path.slice(old.length), value);
    }
    // On an exFAT card, Linux dates the folder something is renamed into as if it was made just then.
    if (onLinux && kind === EXFAT) card.made.set(dirname(moved), time(card.next++));
  };
  mkdirSync(join(folder, "Day 1"));
  record("before.wav");
  expect((await call(endpoint(), "POST", { folder, recursive: true })).status).toBe(200);
  record("one.wav");
  record("left.wav");
  expect(await added()).toEqual({ names: ["left.wav", "one.wav"] });
  // A recorder with two microphones can write two files of the same length at the same time.
  const { atime, mtime } = statSync(join(folder, "left.wav"));
  drop("right.wav");
  utimesSync(join(folder, "right.wav"), atime, mtime);
  card.made.set(join(folder, "right.wav"), card.made.get(join(folder, "left.wav"))!);
  const names = ["left.wav", "one.wav", "right.wav"];
  expect(await added()).toEqual({ names });
  move("before.wav", "Day 1/before.wav");
  move("left.wav", "Day 1/left.wav");
  move("right.wav", "Day 1/right.wav");
  move("one.wav", "Interview.wav");
  expect(await added()).toEqual({ names });
  // The card was sorted further on another computer.
  await app.ctx.close();
  move("Day 1/before.wav", "Day 1/first.wav", false);
  move("Day 1", "Day one", false);
  reconnect({ dev: 102n });
  open();
  expect(await added()).toEqual({ names });
  // One as long as a take that is gone is still new, and so is one under a name that is free again.
  rmSync(join(folder, "Interview.wav"));
  record("two.wav");
  record("one.wav");
  names.push("one.wav", "two.wav");
  expect(await added()).toEqual({ names: names.sort() });
  // Without any date, the same length says nothing.
  for (const name of ["three.wav", "four.wav"]) {
    record(name, EMPTY);
    utimesSync(join(folder, name), 0, 0);
    names.push(name);
    expect(await added()).toEqual({ names: names.sort() });
    rmSync(join(folder, name));
  }
});

it("names a full disk and brings the same take in once there is room for it", async () => {
  drive.dev = 101n; // A take from another drive can't be cloned, so it needs room of its own.
  await add();
  app.ctx.options.env!.SCARLET_MIN_FREE_BYTES = "9999999999999999";
  drop("one.wav");
  await scan();
  await scan();
  const full = { error: expect.stringMatching(/enough free disk space to copy this recording/), waitingForSpace: ["one.wav"], results: [] };
  expect((await list(project, desktop))[0]).toMatchObject(full);
  await scan(30_000);
  expect((await list())[0]).toMatchObject(full);
  app.ctx.options.env!.SCARLET_MIN_FREE_BYTES = "0";
  await scan(30_000);
  const [watch] = await list();
  expect(watch).not.toHaveProperty("error");
  expect(watch).not.toHaveProperty("waitingForSpace");
  expect(media().map(m => m.name)).toEqual(["one.wav"]);
});

it("keeps bringing in takes that fit while larger ones wait for space", async () => {
  drive.dev = 101n;
  await add();
  const large = Array.from({ length: 5 }, (_, i) => `large-${i}.wav`), size = 1024 ** 2;
  for (const name of large) {
    drop(name);
    truncateSync(join(folder, name), size);
  }
  drop("small.wav");
  let refused = 0;
  vi.spyOn(diskSpace, "assertDiskSpace").mockImplementation(async (_dir, bytes) => {
    if (bytes < diskSpace.IMPORT_RESERVE_BYTES + size) return;
    refused++;
    throw diskSpace.outOfDiskError("copy this recording");
  });
  const folderNow = async () => {
    const { error, waitingForSpace, results } = (await list(project, desktop))[0]!;
    return { error, waiting: waitingForSpace?.sort(), added: results.map(r => r.mediaId && r.name) };
  };
  const full = { error: expect.stringMatching(/enough free disk space/), waiting: large };
  await scan();
  await scan();
  expect(await folderNow()).toEqual({ ...full, added: ["small.wav"] });
  // Another one that fits is in as soon as ever. One of the large ones is tried again every half minute, for all of
  // them, and the folder isn't read for them before that.
  drop("next.wav");
  await scan();
  await scan();
  expect(await folderNow()).toEqual({ ...full, added: ["next.wav", "small.wav"] });
  const look = vi.spyOn(fileIds, "get"), files = () => look.mock.calls.filter(([path]) => path === join(folder, "large-0.wav")).length;
  await scan(15_000);
  expect([refused, files()]).toEqual([1, 0]);
  await scan();
  expect([refused, files() > 0]).toEqual([2, true]);
  rmSync(join(folder, large.pop()!));
  await scan();
  expect(await folderNow()).toEqual({ ...full, added: ["next.wav", "small.wav"] });
  expect(media().map(m => m.name)).toEqual(["small.wav", "next.wav"]);
  // After a restart the takes that wait aren't known until the next look.
  await app.ctx.close();
  open();
  expect(await folderNow()).toMatchObject({ error: full.error, waiting: [] });
});

it("cancels an in-flight import when the editor removes its watch", async () => {
  const watch = await add();
  drop("revoked.wav");
  await scan();
  const probe = vi.spyOn(app.ctx.render, "probeMedia").mockImplementationOnce(async (_path, signal) => {
    await new Promise<void>(resolve => signal!.addEventListener("abort", () => resolve(), { once: true }));
    throw new Error("aborted");
  });
  const importing = scan();
  await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(1), { timeout: 10_000 });
  await stop(watch.id);
  await importing;
  expect(media()).toEqual([]);
  expect(await list()).toEqual([]);
});

it("distinguishes a new arrival from an existing file even when their 64-bit IDs round to the same number", async () => {
  fileIds.set(join(folder, "before.wav"), 2n ** 54n);
  fileIds.set(join(folder, "after.wav"), 2n ** 54n + 1n);
  drop("before.wav");
  await add();
  drop("after.wav");
  await scan();
  await scan();
  expect(media().map(m => m.name)).toEqual(["after.wav"]);
  await app.ctx.close();
  open();
  await scan();
  await scan();
  expect(media().map(m => m.name)).toEqual(["after.wav"]);
});

it("records safe, bounded failures once per version and rechecks a file changed during the probe", async () => {
  const watch = await add();
  const probe = vi.spyOn(app.ctx.render, "probeMedia").mockImplementation(async () => { throw new Error(root + "/private decoder detail"); });
  for (let i = 0; i < 52; i++) writeFileSync(join(folder, `bad-${i}.wav`), "broken");
  await scan();
  for (let i = 0; i < 14; i++) await scan();
  const results = (await list(project, desktop))[0]!.results;
  expect(results).toHaveLength(50);
  expect(results.every(r => r.error && !r.mediaId)).toBe(true);
  expect(JSON.stringify(results)).not.toContain(root);
  expect(app.ctx.db.prepare("SELECT COUNT(*) AS n FROM watched_files WHERE watch_id = ?").get(watch.id)).toEqual({ n: 52 });
  await scan(65_000);
  await scan();
  expect(probe).toHaveBeenCalledTimes(52);
  probe.mockRestore();
  drop("changing.wav");
  const original = app.ctx.render.probeMedia;
  vi.spyOn(app.ctx.render, "probeMedia").mockImplementationOnce(async (...args) => {
    const result = await original(...args);
    appendFileSync(join(folder, "changing.wav"), "changed");
    return result;
  });
  await scan();
  await scan();
  expect(media()).toEqual([]);
  expect((await list())[0]?.results.some(r => r.name === "changing.wav")).toBe(false);
});

it("reports a later preparation failure without exposing decoder details", async () => {
  await add();
  drop("recording.wav");
  await scan();
  await scan();
  const source = media()[0]!;
  expect((await list(project, desktop))[0]?.results[0]?.mediaId).toBe(source.id);
  app.ctx.bus.publish({ type: "media.updated", projectId: project,
    media: { ...source, status: "failed", error: root + "/private decoder detail" } });
  const result = (await list(project, desktop))[0]?.results[0];
  expect(result?.error).toMatch(/import/);
  expect(result?.mediaId).toBeUndefined();
  expect(JSON.stringify(result)).not.toContain(root);
});

it("retries only a changed file after a late failure, even across a restart", async () => {
  await add();
  drop("later.wav");
  await scan();
  await scan();
  await vi.waitFor(() => expect(media()[0]?.status).toBe("ready"), { timeout: 10_000 });
  const first = media()[0]!;
  await app.ctx.close();
  open();
  const failed = app.ctx.repos.projects.putMedia(project, first, "failed");
  app.ctx.bus.publish({ type: "media.updated", projectId: project, media: failed });
  expect((await list())[0]?.results[0]?.error).toMatch(/import/);
  await scan(65_000);
  await scan();
  expect((await list())[0]?.results).toHaveLength(1);
  const path = join(folder, "later.wav");
  const before = statSync(path, { bigint: true });
  const corrected = join(root, "corrected.wav");
  await ffmpeg(["-f", "lavfi", "-i", "sine=f=990:d=0.6", "-y", corrected]);
  writeFileSync(path, readFileSync(corrected));
  expect(statSync(path, { bigint: true }).ino).toBe(before.ino);
  await scan(65_000);
  expect(media()).toHaveLength(1);
  await scan();
  await vi.waitFor(() => expect(media().find(m => m.id !== first.id)).toMatchObject({ status: "ready", duration: 0.6 }), { timeout: 10_000 });
  await scan(65_000);
  await scan();
  expect((await list())[0]?.results).toHaveLength(2);
  expect(media()).toHaveLength(2);
});

it.each(["during", "after"])("counts a take as added, and brings it in only once, when another app opens it %s its second read", async when => {
  app.ctx.repos.settings.update({ mediaStorage: "link" });
  await add();
  drop("take.wav");
  const path = join(folder, "take.wav"), modified = 1_700_000_000;
  utimesSync(path, modified, modified);
  vi.spyOn(app.ctx.render, "hashFile").mockRejectedValueOnce(Object.assign(new Error("EIO: i/o error, read"), { code: "EIO" }));
  await scan();
  await scan();
  await vi.waitFor(() => expect(media()[0]?.status).toBe("failed"), { timeout: 10_000 });
  const { id } = media()[0]!;
  expect((await list())[0]?.results).toEqual([{ name: "take.wav", at: expect.any(Number), error: expect.stringMatching(/import/) }]);
  await app.ctx.close();
  open();
  const { hashFile } = app.ctx.render;
  let finish!: () => void;
  const finished = new Promise<void>(resolve => { finish = resolve; });
  vi.spyOn(app.ctx.render, "hashFile").mockImplementationOnce(async (...args) => {
    await finished;
    return hashFile(...args);
  });
  await vi.waitFor(() => expect(media()[0]?.status).toBe("ingesting"), { timeout: 10_000 });
  const openElsewhere = async () => {
    // Playing it marks when it was last used.
    utimesSync(path, modified + 1, modified);
    await scan(65_000);
    await scan();
    await scan();
  };
  if (when === "during") await openElsewhere();
  finish();
  await vi.waitFor(() => expect(media().every(m => m.status === "ready")).toBe(true), { timeout: 10_000 });
  if (when === "after") await openElsewhere();
  expect(media().map(m => m.id)).toEqual([id]);
  expect((await list())[0]?.results).toEqual([{ name: "take.wav", at: expect.any(Number), mediaId: id }]);
});

it("brings a take in only once when its second read starts while the folder is importing it as a new one", async () => {
  app.ctx.repos.settings.update({ mediaStorage: "link" });
  await add();
  drop("take.wav");
  const path = join(folder, "take.wav"), modified = 1_700_000_000;
  utimesSync(path, modified, modified);
  vi.spyOn(app.ctx.render, "hashFile").mockRejectedValueOnce(Object.assign(new Error("EIO: i/o error, read"), { code: "EIO" }));
  await scan();
  await scan();
  await vi.waitFor(() => expect(media()[0]?.status).toBe("failed"), { timeout: 10_000 });
  const { id } = media()[0]!;
  // Another app has opened it since, so it counts as a new arrival.
  utimesSync(path, modified + 1, modified);
  await scan(65_000);
  const { probeMedia } = app.ctx.render;
  let finish!: () => void;
  const finished = new Promise<void>(resolve => { finish = resolve; });
  const probe = vi.spyOn(app.ctx.render, "probeMedia").mockImplementationOnce(async (...args) => {
    await finished;
    return probeMedia(...args);
  });
  const importing = scan();
  await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(1), { timeout: 10_000 });
  await recoverIngest(app.ctx);
  finish();
  await importing;
  expect(media().map(m => [m.id, m.status])).toEqual([[id, "ready"]]);
  expect((await list())[0]?.results).toEqual([{ name: "take.wav", at: expect.any(Number), mediaId: id }]);
});

it("shuts down during a probe and retries the unfinished arrival on restart", async () => {
  await add();
  drop("interrupted.wav");
  await scan();
  const probe = vi.spyOn(app.ctx.render, "probeMedia").mockImplementationOnce(async (_path, signal) => {
    await new Promise<void>(resolve => signal!.addEventListener("abort", () => resolve(), { once: true }));
    throw new Error("aborted");
  });
  const importing = scan();
  await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(1), { timeout: 10_000 });
  await app.ctx.close();
  await importing;
  probe.mockRestore();
  open();
  expect((await list())[0]?.results).toEqual([]);
  await scan();
  await scan();
  expect(media().map(m => m.name)).toEqual(["interrupted.wav"]);
});

it("preserves nested paths on opt-in, including new files inside an unchanged parent, without following links", async () => {
  const nested = join(folder, "Day one", "Audio");
  mkdirSync(nested, { recursive: true });
  copyFileSync(fixture, join(nested, "old.wav"));
  const reply = await call(endpoint(), "POST", { folder, recursive: true, mediaFolder: "Incoming" });
  expect(reply.status).toBe(200);
  expect(await list()).toMatchObject([{ recursive: true, mediaFolder: "Incoming" }]);
  await scan();
  const elsewhere = join(root, "elsewhere");
  mkdirSync(elsewhere);
  copyFileSync(fixture, join(elsewhere, "outside.wav"));
  symlinkSync(elsewhere, join(nested, "link"), "junction");
  copyFileSync(fixture, join(nested, "new.wav"));
  await scan();
  await scan();
  expect(media().map(({ name, folder }) => ({ name, folder }))).toEqual([{ name: "new.wav", folder: "Incoming/Day one/Audio" }]);
  expect((await list())[0]?.results[0]?.name).toBe("new.wav");
  expect((await call(endpoint(), "POST", { folder, mediaFolder: "../bad" })).status).toBe(400);
});

it.skipIf(process.platform === "win32")("adds new files from subfolders whose names Media can't show, and leaves only those names out", async () => {
  // A slash typed in Finder is a colon on disk. A backslash is an ordinary character here, so the second name leads nowhere else.
  const dated = join(folder, "12:14 Interview", "Audio"), odd = join(folder, "Day one", "Take\\..\\..\\..\\Elsewhere"), outside = join(root, "Elsewhere");
  for (const dir of [dated, odd, outside]) mkdirSync(dir, { recursive: true });
  copyFileSync(fixture, join(dated, "old.wav"));
  expect((await call(endpoint(), "POST", { folder, recursive: true, mediaFolder: "Shoot" })).status).toBe(200);
  copyFileSync(fixture, join(dated, "dated.wav"));
  copyFileSync(fixture, join(odd, "odd.wav"));
  copyFileSync(fixture, join(outside, "outside.wav"));
  await scan();
  await scan();
  expect(media().map(({ name, folder }) => ({ name, folder })).sort((a, b) => a.name.localeCompare(b.name)))
    .toEqual([{ name: "dated.wav", folder: "Shoot/Audio" }, { name: "odd.wav", folder: "Shoot/Day one" }]);
  expect((await list())[0]?.results.every(result => result.mediaId)).toBe(true);
});

it.skipIf(process.platform === "win32")("still ignores what was in those subfolders when an earlier Scarlet started the watch", async () => {
  const dated = join(folder, "12:14 Interview");
  mkdirSync(dated);
  expect((await call(endpoint(), "POST", { folder, recursive: true })).status).toBe(200);
  // It watched the other subfolders only, so nothing recorded this file.
  copyFileSync(fixture, join(dated, "old.wav"));
  app.ctx.db.prepare("UPDATE watched_folders SET recursive = 1").run();
  drop("arrived.wav");
  await scan();
  copyFileSync(fixture, join(dated, "new.wav"));
  await scan();
  await scan();
  expect(media().map(m => m.name).sort()).toEqual(["arrived.wav", "new.wav"]);
  expect(await list()).toMatchObject([{ recursive: true }]);
});

it("never follows a listed name out of the watched folder", async () => {
  const outside = join(root, "Elsewhere");
  mkdirSync(outside);
  copyFileSync(fixture, join(outside, "outside.wav"));
  expect((await call(endpoint(), "POST", { folder, recursive: true })).status).toBe(200);
  mkdirSync(join(folder, "Day one"));
  drop("take.wav");
  drop("inside.wav");
  listedAs.set("Day one", "Day one/../../Elsewhere").set("take.wav", "Day one/../../Elsewhere/outside.wav");
  await scan();
  await scan();
  expect(media().map(m => m.name)).toEqual(["inside.wav"]);
});

it.skipIf(process.platform !== "darwin")("watches subfolders whose accents the drive lists its own way, and still leaves Scarlet's library out", async () => {
  // A Mac lists a name on an exFAT or FAT card with its accents apart. The real path has them joined.
  for (const name of ["Médias", "Été", "Écho.wav"]) listedAs.set(name, name.normalize("NFD"));
  mkdirSync(join(folder, "Médias"));
  await app.ctx.close();
  open(join(folder, "Médias", "Scarlet"));
  app.ctx.repos.settings.update({ transcription: { provider: "none" }, mediaStorage: "copy" });
  project = app.ctx.repos.projects.insert(createProject("Interview")).id;
  const reply = await call(endpoint(), "POST", { folder, recursive: true });
  expect(reply.status, await reply.clone().text()).toBe(200);
  mkdirSync(join(folder, "Été"));
  drop("Été/Écho.wav");
  drop("Médias/Scarlet/private.wav");
  await scan();
  await scan();
  expect((await list())[0]?.error).toBeUndefined();
  expect(media().map(m => m.name)).toEqual(["Écho.wav"]);
});
