import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import type { LibraryMediaResponse } from "@scarlet/shared";
import { createProject, type MediaAsset } from "@scarlet/timeline";
import { createApp } from "../app.js";
import { accessToken } from "../auth.js";
import { ffmpeg } from "../render/ffmpeg.js";
import * as copies from "../services/steadyCopy.js";
import { removeTrashed } from "../services/trash.js";
import { boundedVideoAccess } from "../services/videoFolderAccess.js";
import { defaultVideoFolder, withFolderVideo } from "../services/videoFolders.js";
import { PEER_HEADER } from "./origin.js";

// On the locked Studio, stat and realpath still returned. Opening Movies or its files did not.
const stalled = vi.hoisted(() => ({ folder: "", file: "", gate: Promise.withResolvers<void>() }));
const failure = vi.hoisted(() => ({ operation: "", path: "", code: "" }));
vi.mock("node:fs/promises", async real => {
  const fs = await real<typeof import("node:fs/promises")>();
  const check = (operation: string, path: unknown) => {
    if (failure.operation === operation && failure.path === String(path)) {
      throw Object.assign(new Error(`${failure.code}: ${operation} ${path}`), { code: failure.code });
    }
  };
  return {
    ...fs,
    async stat(...args: Parameters<typeof fs.stat>) {
      check("stat", args[0]);
      return fs.stat(...args);
    },
    async readdir(...args: Parameters<typeof fs.readdir>) {
      check("readdir", args[0]);
      if (String(args[0]) === stalled.folder) await stalled.gate.promise;
      return fs.readdir(...args);
    },
    async copyFile(...args: Parameters<typeof fs.copyFile>) {
      if (String(args[0]) === stalled.file) await stalled.gate.promise;
      return fs.copyFile(...args);
    },
    async open(...args: Parameters<typeof fs.open>) {
      check("open", args[0]);
      if (String(args[0]) === stalled.file) await stalled.gate.promise;
      return fs.open(...args);
    },
  };
});

async function withinDeadline<T>(action: string, work: T | Promise<T>): Promise<T> {
  const deadline = Promise.withResolvers<never>();
  const timer = setTimeout(() => deadline.reject(new Error(action + " is still waiting for Movies")), 5_000);
  try { return await Promise.race([work, deadline.promise]); }
  finally { clearTimeout(timer); }
}

async function previousTransfer() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "scarlet-locked-studio-")));
  const { app, ctx } = createApp({ dataDir: join(root, "library"), env: { HOME: join(root, "home") }, log() {} });
  const peer = { Authorization: `Bearer ${accessToken(ctx)}`, [PEER_HEADER]: "1" };
  onTestFinished(async () => {
    failure.operation = "";
    stalled.gate.resolve();
    vi.restoreAllMocks();
    await ctx.close();
    rmSync(root, { recursive: true, force: true });
  });

  ctx.repos.settings.update({ mediaStorage: "copy", transcription: { provider: "none" } });
  const source = ctx.repos.projects.insert(createProject("Old edit"));
  const clip = join(root, "Take.mp4");
  await ffmpeg(["-f", "lavfi", "-i", "color=size=160x90:d=1", "-c:v", "libx264", "-y", clip]);
  const bytes = readFileSync(clip);
  const form = new FormData();
  form.append("file", new Blob([bytes], { type: "video/mp4" }), "Take.mp4");
  const upload = await app.request(`/api/projects/${source.id}/media`, { method: "POST", headers: peer, body: form });
  expect(upload.status).toBe(201);
  const original = ctx.repos.projects.listMedia(source.id)[0]!;
  expect(original.hash).toBeTruthy();
  expect(original.storage).not.toBe("linked");
  // Transfers made before fingerprint stamps were recorded still need a verified fallback.
  if (original.fingerprintStamp) ctx.repos.projects.putMedia(source.id, { ...original, fingerprintStamp: undefined }, "ready");
  const privateFile = join(ctx.paths.media(source.id), original.path);
  const folder = realpathSync.native(defaultVideoFolder(ctx));
  const sharedFile = join(folder, "Take.mp4");
  expect(readFileSync(sharedFile)).toEqual(bytes);
  ctx.repos.projects.softDelete(source.id);
  ctx.repos.settings.update({ mediaStorage: "link" });

  const blockMovies = () => Object.assign(stalled, { folder, file: sharedFile, gate: Promise.withResolvers<void>() });
  const rawList = () => withinDeadline("Remote video picker", app.request("/api/storage/media", { headers: peer }));
  const list = async () => {
    const listing = await rawList();
    expect(listing.status).toBe(200);
    const body = await listing.json() as LibraryMediaResponse;
    expect(body.projects).toEqual([]);
    expect(JSON.stringify(body)).not.toContain(JSON.stringify(root).slice(1, -1));
    return body.folderVideos!;
  };
  return { root, app, ctx, peer, bytes, source, original, sharedFile, privateFile, clip, rawList, list, blockMovies };
}

it("lets a linked editor browse, preview and import previous transfers while the Studio cannot open Movies", async () => {
  const { root, app, ctx, peer, bytes, source, original, privateFile, clip, list, blockMovies } = await previousTransfer();
  const extra = join(root, "Other footage");
  mkdirSync(extra);
  copyFileSync(clip, join(extra, "Second.mp4"));
  ctx.repos.settings.update({ remoteVideoFolders: [extra] });
  blockMovies();
  const videos = await list();
  expect(videos).toHaveLength(2);
  expect(videos).toContainEqual(expect.objectContaining({ name: "Second.mp4", folderName: "Other footage" }));
  const take = videos.find(video => video.name === "Take.mp4")!;
  expect(take).toMatchObject({ isDefaultFolder: true, hash: original.hash });
  const frame = vi.spyOn(ctx.render, "extractFrame");
  const preview = await withinDeadline("Thumbnail", app.request(`/api/storage/folder-videos/${take.id}/frame`, { headers: peer }));
  expect(preview.status).toBe(200);
  expect(preview.headers.get("content-type")).toBe("image/jpeg");
  expect(frame.mock.calls[0]?.[0]).toBe(privateFile);
  const chosen = await withinDeadline("Copy to this computer", withFolderVideo(ctx, take.id, undefined, async ({ name }, path) => ({ path, name })));
  expect(chosen).toEqual({ path: privateFile, name: "Take.mp4" });

  const dest = ctx.repos.projects.insert(createProject("New edit"));
  const imported = await withinDeadline("Remote video import", app.request(`/api/projects/${dest.id}/media/import`, {
    method: "POST", headers: { ...peer, "content-type": "application/json" },
    body: JSON.stringify({ folderVideoId: take.id, folder: "Shoot/Cameras", importId: crypto.randomUUID() }),
  }));
  expect(imported.status, await imported.clone().text()).toBe(201);
  const { media } = await imported.json() as { media: MediaAsset };
  expect(media.name).toBe("Take.mp4");
  expect(media.folder).toBe("Shoot/Cameras");
  expect(media.storage).not.toBe("linked");
  await removeTrashed(ctx, ctx.repos.projects.listDeleted(), false, { force: true });
  expect(existsSync(ctx.paths.media(source.id))).toBe(false);
  expect(readFileSync(join(ctx.paths.media(dest.id), media.path))).toEqual(bytes);
});

it.each(["renamed", "replaced", "corrupted copy"])("does not serve stale bytes after a transfer changes (%s)", async change => {
  const { root, ctx, sharedFile, privateFile, bytes, rawList, list, blockMovies } = await previousTransfer();
  const [take] = await list();
  blockMovies();
  if (change === "renamed") renameSync(sharedFile, sharedFile + ".moved");
  if (change === "replaced") appendFileSync(sharedFile, "different file");
  if (change === "corrupted copy") {
    // Neither the original nor a snapshot is available on this volume.
    vi.spyOn(copies, "cloneSharedVideo").mockResolvedValue(false);
    writeFileSync(privateFile, Buffer.alloc(bytes.length));
  }
  const request = withFolderVideo(ctx, take!.id, undefined, async (_, path) => path);
  await expect(withinDeadline("Recheck selection", request)).rejects.toMatchObject({
    status: expect.toSatisfy((status: number) => status === 404 || status === 503),
  });
  if (change !== "corrupted copy") {
    // With folder browsing on by default, a stalled default folder warns without hiding the folder browser or leaking names.
    const browsable = await rawList();
    expect(browsable.status).toBe(200);
    const browsableText = await browsable.text();
    expect(JSON.parse(browsableText)).toMatchObject({ canBrowseFolders: true, folderWarning: expect.any(String), folderVideos: [] });
    expect(browsableText).not.toContain(take!.name);
    expect(browsableText).not.toContain(take!.id);
    expect(browsableText).not.toContain(JSON.stringify(root).slice(1, -1));
    // With browsing off, there is nothing else to show; a stalled folder cannot establish that the library is empty.
    ctx.repos.settings.update({ videoBrowsing: "off" });
    const reply = await rawList();
    expect(reply.status).toBe(503);
    const body = await reply.text();
    expect(JSON.parse(body)).toMatchObject({ error: { code: "video_folder_unavailable", details: { reason: "timeout" } } });
    expect(body).not.toContain(take!.name);
    expect(body).not.toContain(take!.id);
    expect(body).not.toContain(JSON.stringify(root).slice(1, -1));
  }
});

it("still resolves a previous transfer after repeated stalled reads consume every file slot", async () => {
  const { ctx, list, blockMovies, privateFile } = await previousTransfer();
  const { gate } = blockMovies();
  await Promise.all(Array.from({ length: 4 }, (_, i) =>
    boundedVideoAccess(ctx, "busy:" + i, () => gate.promise, { timeoutMs: 20 })));
  const [take] = await list();
  const result = await withFolderVideo(ctx, take!.id, undefined, async (_, path) => path);
  expect(result).toBe(privateFile);
});

it("does not return an older take if the shared recording was replaced with the same size and modification time", async () => {
  const { ctx, sharedFile, bytes, rawList, blockMovies } = await previousTransfer();
  const before = statSync(sharedFile);
  writeFileSync(sharedFile, Buffer.alloc(bytes.length));
  utimesSync(sharedFile, before.atimeMs / 1000, before.mtimeMs / 1000);
  blockMovies();
  ctx.repos.settings.update({ videoBrowsing: "off" });
  expect((await rawList()).status).toBe(503);
});


it("recovers a recording indexed by an earlier release without either change stamp", async () => {
  const { ctx, privateFile, sharedFile, bytes, list, blockMovies } = await previousTransfer();
  const date = new Date("2026-12-01T12:00:00Z");
  utimesSync(sharedFile, date, date);
  ctx.db.prepare("UPDATE folder_video_meta SET ctime_ms = NULL, mtime_ms = ?").run(date.getTime());
  blockMovies();
  const [take] = await list();
  const selected = () => withFolderVideo(ctx, take!.id, undefined, async (_, path) => path);
  expect(await selected()).toBe(privateFile);

  // Only the change time since it was chosen tells that this is another recording.
  writeFileSync(sharedFile, Buffer.alloc(bytes.length));
  utimesSync(sharedFile, date, date);
  await expect(selected()).rejects.toMatchObject({ status: 404 });
});

it("previews and imports a legacy transfer after the last project copy was purged", async () => {
  const { app, ctx, peer, bytes, sharedFile, privateFile, list, blockMovies } = await previousTransfer();
  await removeTrashed(ctx, ctx.repos.projects.listDeleted(), false, { force: true });
  expect(existsSync(privateFile)).toBe(false);
  // The native helper has its own macOS test. Model the same operation on every CI platform.
  const clone = vi.spyOn(copies, "cloneSharedVideo").mockImplementation(async (from, to) => {
    expect(from).toBe(sharedFile);
    copyFileSync(from, to);
    return true;
  });
  ctx.db.exec("UPDATE folder_video_meta SET ctime_ms = NULL");
  blockMovies();
  const [take] = await list();
  const path = `/api/storage/folder-videos/${take!.id}`;
  // Even a timed-out direct open must not prevent a subsequent snapshot retry.
  clone.mockResolvedValueOnce(false);
  const failed = await withinDeadline("Check when unavailable", app.request(path + "/check", { headers: peer }));
  expect(failed.status).toBe(503);
  expect(await failed.json()).toMatchObject({ error: { code: "video_folder_unavailable", details: { reason: "timeout" } } });
  const preview = await withinDeadline("Preview after purge", app.request(path + "/frame", { headers: peer }));
  expect(preview.status).toBe(200);
  expect(preview.headers.get("content-type")).toBe("image/jpeg");
  const check = await app.request(path + "/check", { headers: peer });
  expect(check.status).toBe(200);
  expect(await check.json()).toEqual({ ready: true });
  expect(ctx.db.prepare("SELECT id FROM projects").all()).toEqual([]);
  const dest = ctx.repos.projects.insert(createProject("New edit"));
  const imported = await withinDeadline("Import after purge", app.request(`/api/projects/${dest.id}/media/import`, {
    method: "POST", headers: { ...peer, "content-type": "application/json" },
    body: JSON.stringify({ folderVideoId: take!.id, importId: crypto.randomUUID() }),
  }));
  expect(imported.status, await imported.clone().text()).toBe(201);
  const { media } = await imported.json() as { media: MediaAsset };
  expect(media.storage).not.toBe("linked");
  expect(media.name).toBe("Take.mp4");
  expect(readFileSync(join(ctx.paths.media(dest.id), media.path))).toEqual(bytes);
  expect(readFileSync(sharedFile)).toEqual(bytes);
  expect(clone).toHaveBeenCalledTimes(4);
  expect(readdirSync(ctx.paths.tmp).filter(name => name.startsWith("folder-video-"))).toEqual([]);
});

it.each([
  ["open", "EACCES", 409, "video_folder_permission"],
  ["stat", "EPERM", 409, "video_folder_permission"],
  ["open", "ENOENT", 404, "not_found"],
  ["open", "EIO", 503, "video_folder_unavailable"],
] as const)("reports %s %s consistently when checking, previewing and importing", async (operation, code, status, expected) => {
  const { root, app, ctx, peer, sharedFile, list } = await previousTransfer();
  const [take] = await list();
  const dest = ctx.repos.projects.insert(createProject("New edit"));
  Object.assign(failure, { operation, path: sharedFile, code });
  const url = `/api/storage/folder-videos/${take!.id}`;
  for (const res of [
    await app.request(url + "/check", { headers: peer }),
    await app.request(url + "/frame", { headers: peer }),
    await app.request(`/api/projects/${dest.id}/media/import`, {
      method: "POST", headers: { ...peer, "content-type": "application/json" },
      body: JSON.stringify({ folderVideoId: take!.id, importId: crypto.randomUUID() }),
    }),
  ]) {
    expect(res.status).toBe(status);
    const body = await res.text();
    expect(body).not.toContain(JSON.stringify(root).slice(1, -1));
    expect(body).not.toContain("locked");
    const { error } = JSON.parse(body);
    expect(error.code).toBe(expected);
    expect(error.details?.reason).not.toBe("timeout");
  }
  expect(ctx.repos.projects.listMedia(dest.id)).toHaveLength(0);
});

it("shares a folder permission error across concurrent listings without hiding other readable folders", async () => {
  const { root, ctx, rawList, list, clip } = await previousTransfer();
  ctx.repos.settings.update({ videoBrowsing: "off" });
  Object.assign(failure, { operation: "readdir", path: realpathSync.native(defaultVideoFolder(ctx)), code: "EPERM" });
  for (const reply of await Promise.all([rawList(), rawList()])) {
    expect(reply.status).toBe(409);
    const body = await reply.text();
    expect(JSON.parse(body)).toMatchObject({ error: { code: "video_folder_permission" } });
    expect(body).not.toContain(JSON.stringify(root).slice(1, -1));
  }
  const extra = join(root, "Other footage");
  mkdirSync(extra);
  copyFileSync(clip, join(extra, "Other.mp4"));
  ctx.repos.settings.update({ remoteVideoFolders: [extra] });
  expect((await list()).map(video => video.name)).toEqual(["Other.mp4"]);
});

it.each([["doesn’t answer", "didn’t respond in time"], ["refuses access", "permission"]])("says that a shared folder is missing from the list when it %s", async (problem, said) => {
  const { root, ctx, rawList, clip } = await previousTransfer();
  const extra = join(root, "Other footage");
  mkdirSync(extra);
  copyFileSync(clip, join(extra, "Other.mp4"));
  ctx.repos.settings.update({ remoteVideoFolders: [extra] });
  const listing = async () => await (await rawList()).json() as LibraryMediaResponse;
  expect(await listing()).not.toHaveProperty("folderWarning");
  if (problem === "refuses access") Object.assign(failure, { operation: "readdir", path: extra, code: "EACCES" });
  else Object.assign(stalled, { folder: extra, gate: Promise.withResolvers<void>() });
  const { folderVideos, folderWarning } = await listing();
  expect(folderVideos!.map(video => video.name)).toEqual(["Take.mp4"]);
  expect(folderWarning).toContain(said);
});

it("doesn't warn of a closed folder inside a shared one, unless there is nothing else or a video in it was chosen", async () => {
  const { root, app, ctx, peer, rawList, clip } = await previousTransfer();
  const drive = join(root, "Drive"), day = join(drive, "Day 2"), other = join(root, "Other drive");
  for (const dir of [day, join(other, "Private"), join(other, "lost+found")]) mkdirSync(dir, { recursive: true });
  for (const file of [join(drive, "Take 1.mp4"), join(day, "Take 2.mp4")]) copyFileSync(clip, file);
  const listing = async (shared: string, closed = "") => {
    ctx.repos.settings.update({ remoteVideoFolders: [shared] });
    Object.assign(failure, { operation: "readdir", path: closed, code: "EACCES" });
    const { folderVideos, folderWarning } = await (await rawList()).json() as LibraryMediaResponse;
    return { videos: folderVideos!, names: folderVideos!.map(video => video.name).sort(), folderWarning };
  };
  const chosen = (await listing(drive)).videos.find(video => video.name === "Take 2.mp4")!;
  // Another user's folder never opens. The rest of the list is complete.
  expect(await listing(drive, day)).toMatchObject({ names: ["Take 1.mp4", "Take.mp4"], folderWarning: undefined });
  const check = await app.request(`/api/storage/folder-videos/${chosen.id}/check`, { headers: peer });
  expect(await check.json()).toMatchObject({ error: { code: "video_folder_permission" } });
  expect(await listing(other, join(other, "Private"))).toMatchObject({ names: ["Take.mp4"], folderWarning: expect.stringContaining("permission") });
  // Linux makes this one on every drive, for root alone.
  expect(await listing(other, join(other, "lost+found"))).toMatchObject({ names: ["Take.mp4"], folderWarning: undefined });
});

it("distinguishes a blocked parent folder from a changed selection", async () => {
  const { app, ctx, peer, sharedFile, list } = await previousTransfer();
  const [take] = await list();
  const check = () => app.request(`/api/storage/folder-videos/${take!.id}/check`, { headers: peer });
  Object.assign(failure, { operation: "stat", path: defaultVideoFolder(ctx), code: "EPERM" });
  expect(await (await check()).json()).toMatchObject({ error: { code: "video_folder_permission" } });
  failure.operation = "";
  appendFileSync(sharedFile, "changed");
  expect(await (await check()).json()).toMatchObject({ error: { code: "not_found" } });
});

it("cleans up a snapshot if the original changes during recovery or the consumer fails", async () => {
  const { ctx, sharedFile, list, blockMovies } = await previousTransfer();
  await removeTrashed(ctx, ctx.repos.projects.listDeleted(), false, { force: true });
  blockMovies();
  const [take] = await list();
  const clone = vi.spyOn(copies, "cloneSharedVideo").mockImplementation(async (from, to) => {
    copyFileSync(from, to);
    return true;
  });
  const read = vi.fn(async () => { throw new Error("decode failed"); });
  await expect(withFolderVideo(ctx, take!.id, undefined, read)).rejects.toThrow("decode failed");
  expect(read).toHaveBeenCalledOnce();
  clone.mockImplementationOnce(async (from, to) => {
    copyFileSync(from, to);
    renameSync(sharedFile, sharedFile + ".moved");
    return true;
  });
  await expect(withFolderVideo(ctx, take!.id, undefined, read)).rejects.toMatchObject({ status: 404 });
  expect(read).toHaveBeenCalledOnce();
  expect(readdirSync(ctx.paths.tmp).filter(name => name.startsWith("folder-video-"))).toEqual([]);
});
