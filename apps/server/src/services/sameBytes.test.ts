import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createProject, timelineFromKeepRanges, type MediaAsset } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "../app.js";
import { quickFingerprint } from "../devices/fileFingerprints.js";
import type { RenderAdapter } from "../render/adapter.js";
import { cacheInputs, scarletRenderAdapter } from "../render/scarletRender.js";
import * as machine from "./machine.js";
import { previewIdentity } from "./previewPictures.js";
import { changedTimes, sameBytes, sameBytesWithin } from "./sameBytes.js";
import { sourcePreviews } from "./sourcePreviews.js";

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const hashFile = vi.fn<RenderAdapter["hashFile"]>(scarletRenderAdapter.hashFile);
const encode = vi.fn<RenderAdapter["makeProxy"]>();
const draw = vi.fn<RenderAdapter["renderFullCached"]>();
let dir: string, app: ScarletApp, projectId: string, log: string[];
const open = () => createApp({ dataDir: join(dir, "data"), skillsSeedDir: join(dir, "empty-seed"), env: {}, log: line => { log.push(line); },
  prepareSourceProxies: false, render: { ...scarletRenderAdapter, hashFile, makeProxy: encode, renderFullCached: draw } });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "scarlet-same-bytes-"));
  log = [];
  hashFile.mockReset().mockImplementation(scarletRenderAdapter.hashFile);
  encode.mockReset().mockImplementation(async (_, file) => writeFileSync(file, "copy"));
  draw.mockReset().mockImplementation(async (_project, _timeline, _cache, output) => { writeFileSync(output, "video"); });
  vi.spyOn(machine, "effectiveRenderLimits").mockReturnValue({ concurrency: 2, burst: 0, lowMemory: false });
  // The files here are seconds old. The check would let the drive's clock move on before it reads them.
  const now = Date.now;
  vi.spyOn(Date, "now").mockImplementation(() => now() + 60_000);
  app = open();
  projectId = app.ctx.repos.projects.insert(createProject("Test")).id;
  app.ctx.paths.ensureProject(projectId);
});
afterEach(async () => {
  await app.ctx.close();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

const stamp = (file: string) => { const { size, mtimeMs, ctimeMs } = statSync(file); return { size, mtimeMs, ctimeMs }; };
const media = (id = "one") => app.ctx.repos.projects.getMedia(id)!;
/** A linked recording, fingerprinted as its file is now. */
function recording(id = "one", bytes = "the recording " + id, more: Partial<MediaAsset> = {}) {
  const file = join(dir, id + ".mov");
  writeFileSync(file, bytes);
  app.ctx.repos.projects.putMedia(projectId, { id, name: id, path: file, storage: "linked", kind: "video", duration: 90, width: 320, height: 180, fps: 30,
    hasAlpha: false, previewMode: "on-demand", hash: sha(bytes), fingerprintStamp: stamp(file), ...more }, "ready");
  return file;
}
/** The file's times as a backup or another app would leave them, its bytes alone. */
const touch = (file: string, seconds = 1000) => utimesSync(file, seconds, seconds);
/** Only the attribute time differs from what was recorded, as after a tag. */
function tagged(id = "one", kind: MediaAsset["kind"] = "video") {
  const { status, error, ...asset } = media(id), file = asset.path;
  app.ctx.repos.projects.putMedia(projectId, { ...asset, kind, fingerprintStamp: { ...stamp(file), ctimeMs: stamp(file).ctimeMs - 5000 } }, status, error);
  return file;
}
async function copy(id = "one") {
  const { run } = await sourcePreviews.full(app.ctx, media(id), true);
  await run;
  return (await sourcePreviews.full(app.ctx, media(id), false)).status;
}

it("records new times only once every byte is read and the same", async () => {
  const file = recording();
  expect(await changedTimes(app.ctx, media())).toBeUndefined();
  touch(file);
  expect(await changedTimes(app.ctx, media())).toEqual(stamp(file));
  expect((await previewIdentity("", media())).shared).toBeUndefined();
  const before = { ...media(), fingerprintStamp: undefined };
  expect(await sameBytes(app.ctx, media())).toBe(true);
  expect(media().fingerprintStamp).toEqual(stamp(file));
  expect({ ...media(), fingerprintStamp: undefined }).toEqual(before);
  expect(hashFile).toHaveBeenCalledTimes(1);
  // An untouched file isn't read.
  expect(await sameBytes(app.ctx, media())).toBe(true);
  expect(hashFile).toHaveBeenCalledTimes(1);
});

it("notices a replacement of the same size and modified time, and doesn't read it again after a restart", async () => {
  const file = recording("one", "first take"), { mtimeMs } = statSync(file);
  writeFileSync(join(dir, "other"), "other take");
  utimesSync(join(dir, "other"), mtimeMs / 1000, mtimeMs / 1000);
  renameSync(join(dir, "other"), file);
  const { status, error, ...asset } = media();
  app.ctx.repos.projects.putMedia(projectId, { ...asset, fingerprintStamp: { ...stamp(file), ctimeMs: asset.fingerprintStamp!.ctimeMs - 5000 } }, status, error);
  const recorded = media().fingerprintStamp;
  expect(await sameBytes(app.ctx, media())).toBe(false);
  expect(media().fingerprintStamp).toEqual(recorded);
  await app.ctx.close();
  app = open();
  expect(await sameBytes(app.ctx, media())).toBe(false);
  expect(hashFile).toHaveBeenCalledTimes(1);
});

it("never reads a file of another size, one that is away, a graphic, or one without a whole fingerprint", async () => {
  const longer = recording("longer"), away = recording("away"), quick = recording("quick"), unstamped = recording("unstamped");
  recording("graphic");
  writeFileSync(longer, "a longer recording than it was");
  rmSync(away);
  touch(quick);
  touch(unstamped);
  tagged("graphic", "graphic");
  for (const [id, change] of [["quick", { hash: "quick:1" }], ["unstamped", { fingerprintStamp: undefined }]] as const) {
    const { status, error, ...asset } = media(id);
    app.ctx.repos.projects.putMedia(projectId, { ...asset, ...change }, status, error);
  }
  for (const id of ["longer", "away", "quick", "unstamped", "graphic"]) {
    expect(await changedTimes(app.ctx, media(id))).toBeUndefined();
    expect(await sameBytes(app.ctx, media(id))).toBe(false);
  }
  expect(hashFile).not.toHaveBeenCalled();
});

it("isn't fooled by a quick fingerprint saved where the whole one belongs", async () => {
  const file = recording();
  const { quickHash } = await quickFingerprint(file), { status, error, ...asset } = media();
  app.ctx.repos.projects.putMedia(projectId, { ...asset, hash: quickHash }, status, error);
  touch(file);
  expect(await sameBytes(app.ctx, media())).toBe(false);
});

it("reads once more when the file was tagged during the read, and trusts nothing still being written", async () => {
  const file = recording(), real = scarletRenderAdapter.hashFile;
  touch(file);
  hashFile.mockImplementationOnce(async (...args) => { const digest = await real(...args); touch(file, 2000); return digest; });
  expect(await sameBytes(app.ctx, media())).toBe(true);
  expect(hashFile).toHaveBeenCalledTimes(2);
  expect(media().fingerprintStamp).toEqual(stamp(file));
  let seconds = 3000;
  touch(file, seconds);
  hashFile.mockImplementation(async (...args) => { const digest = await real(...args); touch(file, ++seconds); return digest; });
  const recorded = media().fingerprintStamp;
  expect(await sameBytes(app.ctx, media())).toBe(false);
  // Its size changed during the read: another file, at once.
  hashFile.mockClear();
  hashFile.mockImplementation(async (...args) => { const digest = await real(...args); writeFileSync(file, "written over with more"); return digest; });
  expect(await sameBytes(app.ctx, media())).toBe(false);
  expect(hashFile).toHaveBeenCalledTimes(1);
  expect(media().fingerprintStamp).toEqual(recorded);
});

it("saves nothing over a Locate that lands during the read", async () => {
  const file = recording(), real = scarletRenderAdapter.hashFile;
  touch(file);
  const asked = media(), { status, error, ...asset } = asked, elsewhere = { ...asset, path: join(dir, "elsewhere.mov"), hash: sha("elsewhere") };
  hashFile.mockImplementationOnce(async (...args) => { app.ctx.repos.projects.putMedia(projectId, elsewhere, status, error); return real(...args); });
  expect(await sameBytes(app.ctx, asked)).toBe(false);
  expect(media()).toMatchObject(elsewhere);
});

it("reads one recording at a time, once for everyone who asks, and stops for a pause or a quit", async () => {
  const ids = Array.from({ length: 12 }, (_, i) => "tagged" + i);
  for (const id of ids) touch(recording(id));
  let reading = 0, most = 0;
  hashFile.mockImplementation(async (...args) => {
    most = Math.max(most, ++reading);
    try { return await scarletRenderAdapter.hashFile(...args); } finally { reading--; }
  });
  expect(await Promise.all([...ids, ...ids].map(id => sameBytes(app.ctx, media(id))))).toEqual(Array(24).fill(true));
  expect(most).toBe(1);
  expect(hashFile).toHaveBeenCalledTimes(12);

  for (const id of ids) touch(join(dir, id + ".mov"), 5000);
  const recorded = ids.map(id => media(id).fingerprintStamp);
  let begun = Promise.withResolvers<void>();
  hashFile.mockClear();
  hashFile.mockImplementation((_file, _told, signal) => new Promise((_, reject) => {
    signal!.addEventListener("abort", () => reject(signal!.reason), { once: true });
    begun.resolve();
  }));
  const paused = Promise.all(ids.map(id => sameBytes(app.ctx, media(id))));
  await begun.promise;
  // One who gives up waiting leaves at once, and the read goes on for the others.
  const left = new AbortController(), gone = sameBytes(app.ctx, media(ids[0]!), left.signal);
  left.abort(new Error("gone"));
  await expect(gone).rejects.toThrow("gone");
  app.ctx.stopMedia(projectId);
  expect(await paused).toEqual(Array(12).fill(false));
  expect(hashFile).toHaveBeenCalledTimes(1);

  begun = Promise.withResolvers<void>();
  const quitting = sameBytes(app.ctx, media(ids[0]!));
  await begun.promise;
  await app.ctx.close();
  expect(await quitting).toBe(false);
  hashFile.mockImplementation(scarletRenderAdapter.hashFile);
  app = open();
  expect(ids.map(id => media(id).fingerprintStamp)).toEqual(recorded);
  expect(await sameBytes(app.ctx, media(ids[0]!))).toBe(true);
});

it("agrees with a second engine that checks the same recording", async () => {
  const file = recording();
  touch(file);
  const other = open();
  try {
    expect(await Promise.all([sameBytes(app.ctx, media()), sameBytes(other.ctx, media())])).toEqual([true, true]);
    expect(other.ctx.repos.projects.getMedia("one")!.fingerprintStamp).toEqual(stamp(file));
  } finally { await other.ctx.close(); }
});

it("stops waiting once the read is seen to need longer, and lets it go on", async () => {
  const file = recording();
  touch(file);
  const { size } = statSync(file), finish = Promise.withResolvers<void>();
  hashFile.mockImplementationOnce(async (path, told, ...rest) => {
    told!(size / 1e9);
    await finish.promise;
    return scarletRenderAdapter.hashFile(path, told, ...rest);
  });
  // An hour is allowed. So little of the file came in at first that it returns long before that.
  await sameBytesWithin(app.ctx, [media()], 3_600_000, app.ctx.shutdown);
  expect(await changedTimes(app.ctx, media())).toBeDefined();
  finish.resolve();
  expect(await sameBytes(app.ctx, media())).toBe(true);
});

it("keeps a tagged recording's preview copy without encoding, and its finished sections' names", async () => {
  const file = recording();
  expect(await copy()).toMatchObject({ state: "ready" });
  const made = readdirSync(app.ctx.paths.proxies(projectId));
  touch(file);
  const project = { ...app.ctx.repos.projects.get(projectId)!, media: [media()] };
  const root = app.ctx.paths.media(projectId), used = new Set(["one"]);
  // Until the bytes are read, nothing made before is used.
  expect((await cacheInputs(project, root, used)).media[0]!.hash).not.toBe(media().hash);
  expect((await sourcePreviews.full(app.ctx, media(), false)).status.state).toBe("uncached");
  expect(await copy()).toMatchObject({ state: "ready" });
  expect(encode).toHaveBeenCalledTimes(1);
  expect(readdirSync(app.ctx.paths.proxies(projectId))).toEqual(made);
  expect((await cacheInputs({ ...project, media: [media()] }, root, used)).media[0]!.hash).toBe(media().hash);
  expect(log.some(line => line.includes("proxy_kept"))).toBe(true);
});

it("makes a new copy of a replacement, and reads nothing where there is no copy to keep", async () => {
  const file = recording("one", "first take");
  touch(file);
  await copy();
  expect(hashFile).not.toHaveBeenCalled();
  expect(encode).toHaveBeenCalledTimes(1);
  writeFileSync(file, "first take");
  await sameBytes(app.ctx, media());
  await copy();
  expect(encode).toHaveBeenCalledTimes(2);
  hashFile.mockClear();
  writeFileSync(file, "other take");
  expect(await copy()).toMatchObject({ state: "ready" });
  expect(hashFile).toHaveBeenCalledTimes(1);
  expect(encode).toHaveBeenCalledTimes(3);
  expect((await previewIdentity("", media())).shared).toBeUndefined();
});

it("keeps a finished copy of a recording tagged while it was made, and throws away one of a file written over", async () => {
  const file = recording("one", "first take");
  encode.mockImplementationOnce(async (_, output) => { writeFileSync(output, "copy"); touch(file); });
  expect(await copy()).toMatchObject({ state: "ready" });
  expect(encode).toHaveBeenCalledTimes(1);
  expect(media().fingerprintStamp).toEqual(stamp(file));

  recording("two", "first take!");
  encode.mockImplementationOnce(async (input, output) => { writeFileSync(output, "copy"); writeFileSync(input, "other take!"); });
  expect((await copy("two")).state).not.toBe("ready");
  const { shared } = await previewIdentity("", { ...media("two"), fingerprintStamp: stamp(media("two").path) });
  expect(readdirSync(app.ctx.paths.proxies(projectId)).some(name => name.includes(shared!))).toBe(false);
  expect(existsSync(media("two").path)).toBe(true);
});

/** Ask for the whole video's preview, or an export of it, and wait for its end. */
async function whole(quality: "preview" | "delivery" = "preview") {
  const asked = app.ctx.renders.request({ projectId, version: "v1", kind: "full", range: null, quality }, "viewer");
  for (;;) {
    const render = app.ctx.repos.renders.get(asked.id)!;
    if (render.state !== "queued" && render.state !== "running") return render;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}
function edited(file: string, seconds = 90) {
  const timeline = timelineFromKeepRanges(projectId, "one", [{ start: 0, end: seconds }]);
  app.ctx.repos.versions.insert({ version: "v1", projectId, parent: null, timeline: { ...timeline, version: "v1" }, changeId: null, createdAt: new Date().toISOString() });
  mkdirSync(app.ctx.paths.segments(projectId), { recursive: true });
  writeFileSync(join(app.ctx.paths.segments(projectId), "section.mp4"), "drawn before");
  touch(file);
}
const drawnAs = async () => {
  const [project] = draw.mock.lastCall!;
  return (await cacheInputs(project, app.ctx.paths.media(projectId), new Set(["one"]))).media[0]!.hash;
};

it("draws the whole preview from the sections made before a recording was tagged, and never waits to export", async () => {
  edited(recording());
  expect((await whole("delivery")).state).toBe("done");
  expect(hashFile).not.toHaveBeenCalled();
  expect(await drawnAs()).not.toBe(media().hash);
  expect((await whole()).state).toBe("done");
  expect(hashFile).toHaveBeenCalledTimes(1);
  expect(await drawnAs()).toBe(media().hash);
  // Nothing is read for a file that wasn't touched.
  await whole();
  expect(hashFile).toHaveBeenCalledTimes(1);
});

it("finishes a preview under way when its recording is proven the same meanwhile", async () => {
  const file = recording();
  edited(file);
  rmSync(join(app.ctx.paths.segments(projectId), "section.mp4"));
  draw.mockImplementationOnce(async (_project, _timeline, _cache, output) => {
    expect(await sameBytes(app.ctx, media())).toBe(true);
    writeFileSync(output, "video");
  });
  expect(await whole()).toMatchObject({ state: "done" });
  expect(media().fingerprintStamp).toEqual(stamp(file));
});

it("draws the preview as ever when the file is another recording, or its drive goes away during the read", async () => {
  const file = recording("one", "first take");
  edited(file);
  writeFileSync(file, "other take");
  expect((await whole()).state).toBe("done");
  expect(await drawnAs()).not.toBe(media().hash);
  touch(file, 7000);
  hashFile.mockRejectedValueOnce(new Error("Device not configured"));
  expect((await whole()).state).toBe("done");
  expect(await drawnAs()).not.toBe(media().hash);
});
