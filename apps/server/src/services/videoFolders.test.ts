import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { link, realpath, rename, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ATTEMPT_HEADER, TASK_HEADER } from "@scarlet/shared";
import { createProject } from "@scarlet/timeline";

import { createApp, type ScarletApp } from "../app.js";
import { accessToken } from "../auth.js";
import { PEER_HEADER } from "../devices/origin.js";
import { ffmpeg } from "../render/ffmpeg.js";
import { previewIdentity } from "./previewPictures.js";
import { createTask, saveTask } from "./tasks.js";
import { defaultVideoFolder, listFolderVideos, mirrorMovedProjectVideos, selectedFolderVideo, saveTransferredVideoToDefaultFolder, standardVideoFoldersFor, userFoldersFor, videoFoldersInfo, writeFolderVideoMeta } from "./videoFolders.js";
import * as copies from "./steadyCopy.js";

vi.mock("node:fs/promises", async real => {
  const fs = await real<typeof import("node:fs/promises")>();
  return { ...fs, link: vi.fn(fs.link), rename: vi.fn(fs.rename), rm: vi.fn(fs.rm), stat: vi.fn(fs.stat) };
});
/** A received video stays in its project when its folder takes over two seconds, as it can on a busy test machine. */
const saving = vi.hoisted(() => ({ timeoutMs: 30_000 as number | undefined }));
vi.mock("./videoFolderAccess.js", async real => {
  const access = await real<typeof import("./videoFolderAccess.js")>();
  const boundedVideoAccess: typeof access.boundedVideoAccess = (ctx, key, work, options) =>
    access.boundedVideoAccess(ctx, key, work, key.startsWith("mirror:") ? { timeoutMs: saving.timeoutMs, ...options } : options);
  return { ...access, boundedVideoAccess };
});
const disk = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
const refusal = (code: string) => Object.assign(new Error(`${code}: refused`), { code });

let sandbox: string;
let homeDir: string;
let dataDir: string;
let workspace: ScarletApp;

beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), "scarlet-video-folders-test-"));
  homeDir = join(sandbox, "home");
  dataDir = join(sandbox, "data");
  mkdirSync(join(homeDir, "Movies", "Scarlet"), { recursive: true });
  mkdirSync(join(homeDir, "Downloads"), { recursive: true });
  mkdirSync(join(homeDir, "Desktop"), { recursive: true });
  mkdirSync(join(homeDir, "Videos", "Scarlet"), { recursive: true });
  workspace = createApp({ dataDir, env: { HOME: homeDir }, log: () => {} });
});

afterEach(async () => {
  vi.mocked(link).mockReset().mockImplementation(disk.link);
  vi.mocked(rename).mockReset().mockImplementation(disk.rename);
  vi.mocked(rm).mockReset().mockImplementation(disk.rm);
  vi.mocked(stat).mockReset().mockImplementation(disk.stat);
  saving.timeoutMs = 30_000;
  if (!workspace.ctx.shutdown.aborted) await workspace.ctx.close();
  rmSync(sandbox, { recursive: true, force: true });
});

const authHeaders = () => ({ Authorization: `Bearer ${accessToken(workspace.ctx)}` });
const peerHeaders = () => ({ ...authHeaders(), [PEER_HEADER]: "1" });

async function makeClip(target: string, color = "blue") {
  await ffmpeg(["-f", "lavfi", "-i", `color=${color}:size=160x90:d=1`, "-c:v", "libx264", "-y", target]);
}

it("uses Movies/Scarlet on macOS and Videos/Scarlet on Windows and Linux", () => {
  expect(defaultVideoFolder(workspace.ctx)).toBe(join(homeDir, process.platform === "darwin" ? "Movies" : "Videos", "Scarlet"));

  expect(standardVideoFoldersFor("/Users/alex", "darwin").map(f => f.name)).toEqual(["Movies", "Downloads", "Desktop"]);
  expect(standardVideoFoldersFor("/home/alex", "linux").map(f => f.name)).toEqual(["Videos", "Downloads", "Desktop"]);
  expect(standardVideoFoldersFor("C:\\Users\\alex", "win32").map(f => f.name)).toEqual(["Videos", "Downloads", "Desktop"]);
});

it("offers the system's own folders by the names Scarlet uses for them", () => {
  const home = resolve("/home/alex"), french = { VIDEOS: "Vidéos", DOWNLOADS: "Téléchargements", DESKTOP: "Bureau" };
  const env = Object.fromEntries(Object.entries(french).map(([name, folder]) => ["SCARLET_FOLDER_" + name, join(home, folder)]));
  expect(standardVideoFoldersFor(home, "linux", env)).toEqual([
    { name: "Videos", path: join(home, "Vidéos") }, { name: "Downloads", path: join(home, "Téléchargements") }, { name: "Desktop", path: join(home, "Bureau") },
  ]);
});

it.each([
  ["nothing", undefined],
  ["the home folder, as Linux does when there is no such folder", "/home/alex"],
  ["a folder the home folder is in", "/home"],
  ["part of a path", "Videos"],
  ["a folder on another computer", "//studio/alex/Videos"],
  ["the folder it would guess", "/home/alex/Videos/"],
])("looks for Videos in the home folder when the system gives %s", (_what, SCARLET_FOLDER_VIDEOS) => {
  expect(userFoldersFor("Videos", "/home/alex", { SCARLET_FOLDER_VIDEOS })).toEqual([join("/home/alex", "Videos")]);
});

/** Save a video as one another computer sent. */
const receive = (file: string, name: string) => saveTransferredVideoToDefaultFolder(workspace.ctx, file, { name, allowMove: false,
  hash: createHash("sha256").update(readFileSync(file)).digest("hex"),
  probe: { kind: "video", formatName: "mov,mp4", width: 160, height: 90, duration: 1, hasAudio: false } });

it("receives videos in the system's own Videos folder and keeps offering those it received before it knew that folder", async () => {
  const { ctx } = workspace;
  const guess = process.platform === "darwin" ? "Movies" : "Videos";
  const received = join(homeDir, guess, "Scarlet", "Interview.mp4");
  await makeClip(received);
  // A home folder in French, as the desktop app passes it on: the English names are gone, but for the one Scarlet made.
  for (const [name, folder] of [[guess, "Vidéos"], ["Downloads", "Téléchargements"], ["Desktop", "Bureau"]] as const) {
    ctx.options.env!["SCARLET_FOLDER_" + name.toUpperCase()] = join(homeDir, folder);
    if (name === guess) mkdirSync(join(homeDir, folder));
    else renameSync(join(homeDir, name), join(homeDir, folder));
  }
  const folder = join(homeDir, "Vidéos", "Scarlet");
  expect(await videoFoldersInfo(ctx)).toMatchObject({
    defaultFolder: { path: folder },
    standardFolders: [
      { name: guess, path: join(homeDir, "Vidéos"), exists: true }, { name: "Downloads", path: join(homeDir, "Téléchargements"), exists: true },
      { name: "Desktop", path: join(homeDir, "Bureau"), exists: true },
    ],
  });
  expect((await listFolderVideos(ctx)).map(v => v.name)).toEqual(["Interview.mp4"]);

  const arrived = join(sandbox, "arrived.mp4");
  // The same video again is the one already here. Another goes where the system keeps Videos.
  copyFileSync(received, arrived);
  expect(await receive(arrived, "Interview.mp4")).toEqual({ path: await realpath(received), moved: false });
  await makeClip(arrived, "red");
  expect(await receive(arrived, "B-roll.mp4")).toEqual({ path: join(await realpath(folder), "B-roll.mp4"), moved: false });
  expect((await listFolderVideos(ctx)).map(v => [v.name, v.isDefaultFolder]).sort()).toEqual([["B-roll.mp4", true], ["Interview.mp4", true]]);
});

it("receives videos in the home folder while the system's own Videos folder is out of reach", async () => {
  const guess = process.platform === "darwin" ? "Movies" : "Videos";
  const folder = join(homeDir, guess, "Scarlet"), missing = join(sandbox, "drive"), arrived = join(sandbox, "arrived.mp4");
  // As a drive that isn't connected: nothing can be made there.
  writeFileSync(missing, "");
  workspace.ctx.options.env!["SCARLET_FOLDER_" + guess.toUpperCase()] = join(missing, "Videos");
  await makeClip(arrived);
  const saved = { path: join(await realpath(folder), "Interview.mp4"), moved: false };
  expect(await receive(arrived, "Interview.mp4")).toEqual(saved);
  // The same video again is the one already there.
  expect(await receive(arrived, "Interview.mp4")).toEqual(saved);
  expect(readdirSync(folder)).toEqual(["Interview.mp4"]);
});

it("keeps the imported original when the video folder has no room for a second copy", async () => {
  const { ctx } = workspace;
  const source = join(dataDir, "arrived.mp4");
  writeFileSync(source, "recording");
  ctx.options.env!.SCARLET_MIN_FREE_BYTES = "9999999999999999";
  const clone = vi.spyOn(copies, "tryCloneFile").mockResolvedValue(false);
  try {
    const result = await saveTransferredVideoToDefaultFolder(ctx, source, { name: "arrived.mp4", allowMove: false,
      probe: { kind: "video", formatName: "mov,mp4", width: 160, height: 90, duration: 1, hasAudio: false } });
    expect(clone).toHaveBeenCalledOnce();
    expect(result).toBeUndefined();
    expect(existsSync(source)).toBe(true);
    expect(readdirSync(defaultVideoFolder(ctx))).toEqual([]);
  } finally { clone.mockRestore(); }
});

it("saves videos transferred from a linked computer into Scarlet's default video folder, deduplicates by hash, and keeps them after project deletion", async () => {
  const { ctx } = workspace;
  const project = ctx.repos.projects.insert(createProject("Draft"));
  const clipA = join(sandbox, "Crypto2.mp4");
  const clipB = join(sandbox, "Crypto2_v2.mp4");
  await makeClip(clipA, "blue");
  await makeClip(clipB, "red");

  const uploadRemote = async (filePath: string, fileName: string) => {
    const bytes = await import("node:fs/promises").then(fs => fs.readFile(filePath));
    const fd = new FormData();
    fd.append("file", new Blob([bytes], { type: "video/mp4" }), fileName);
    return workspace.app.request(`/api/projects/${project.id}/media`, {
      method: "POST",
      headers: peerHeaders(),
      body: fd,
    });
  };

  // First transfer lands in Scarlet's default video folder.
  const firstRes = await uploadRemote(clipA, "Crypto2.mp4");
  expect(firstRes.status).toBe(201);
  const transferred = ctx.repos.projects.listMedia(project.id)[0]!;
  if (transferred.storage !== "linked") expect(transferred.fingerprintStamp?.size).toBe((await stat(clipA)).size);
  const defFolder = defaultVideoFolder(ctx);
  expect(existsSync(join(defFolder, "Crypto2.mp4"))).toBe(true);

  // Re-sending the exact same bytes does not create a duplicate "Crypto2 (2).mp4".
  const dupRes = await uploadRemote(clipA, "Crypto2.mp4");
  expect(dupRes.status).toBe(201);
  expect(readdirSync(defFolder).filter(f => !f.startsWith("."))).toEqual(["Crypto2.mp4"]);

  // Sending a different video with the same filename gets a unique suffix without overwriting.
  const secondRes = await uploadRemote(clipB, "Crypto2.mp4");
  expect(secondRes.status).toBe(201);
  expect(readdirSync(defFolder).filter(f => !f.startsWith(".")).sort()).toEqual(["Crypto2 (2).mp4", "Crypto2.mp4"]);

  // Trashing the original project still leaves the transferred videos available in /api/storage/media folderVideos.
  ctx.repos.projects.softDelete(project.id);
  const listingRes = await workspace.app.request("/api/storage/media", { headers: peerHeaders() });
  expect(listingRes.status).toBe(200);
  const body = await listingRes.json() as { projects: unknown[]; folderVideos: Array<{ id: string; name: string; folderName: string; isDefaultFolder?: boolean; duration?: number }> };
  expect(body.projects).toEqual([]);
  expect(body.folderVideos.map(v => v.name).sort()).toEqual(["Crypto2 (2).mp4", "Crypto2.mp4"]);
  expect(body.folderVideos.every(v => v.folderName === "Scarlet" && v.isDefaultFolder)).toBe(true);
  // Paths never leak in the response.
  expect(JSON.stringify(body)).not.toContain(homeDir);
  expect(JSON.stringify(body)).not.toContain(sandbox);
});

/** Send a video here as a linked computer does, onto a disk that can't clone files, such as ext4 or NTFS. */
async function receiveWithoutClones(name: string) {
  const { ctx } = workspace;
  const project = ctx.repos.projects.insert(createProject("Draft"));
  const clip = join(sandbox, "sent.mp4");
  await makeClip(clip);
  const clone = vi.spyOn(copies, "tryCloneFile").mockResolvedValue(false);
  try {
    const form = new FormData();
    form.append("file", new Blob([readFileSync(clip)], { type: "video/mp4" }), name);
    const reply = await workspace.app.request(`/api/projects/${project.id}/media`, { method: "POST", headers: peerHeaders(), body: form });
    expect(reply.status).toBe(201);
    const [media] = ctx.repos.projects.listMedia(project.id);
    const file = await workspace.app.request(`/api/media/${media!.id}/file`, { headers: authHeaders() });
    const intact = file.status === 200 && Buffer.from(await file.arrayBuffer()).equals(readFileSync(clip));
    return { project, media: media!, intact, saved: readdirSync(defaultVideoFolder(ctx)) };
  } finally { clone.mockRestore(); }
}

it.each(["ENAMETOOLONG", "EIO"])("keeps a received video in its project when the video folder refuses its name with %s", async code => {
  vi.mocked(link).mockRejectedValueOnce(refusal(code));
  const { media, intact, saved } = await receiveWithoutClones("Interview.mp4");
  expect({ intact, storage: media.storage, saved }).toEqual({ intact: true, storage: undefined, saved: [] });
});

it("saves a received video on a disk without hard links, which exFAT on Windows reports as EISDIR", async () => {
  vi.mocked(link).mockRejectedValueOnce(refusal("EISDIR"));
  const { media, intact, saved } = await receiveWithoutClones("Interview.mp4");
  expect({ intact, storage: media.storage, saved }).toEqual({ intact: true, storage: "linked", saved: ["Interview.mp4"] });
});

it.each(["ENOTSUP", "EPERM", "EISDIR"])("keeps both of two videos of one name that arrive together on a disk without hard links, which answers %s", async code => {
  const { ctx } = workspace;
  const { id } = ctx.repos.projects.insert(createProject("Shoot"));
  ctx.paths.ensureProject(id);
  // Neither goes on before both have been refused a hard link, so each finds the name free.
  const refused = Promise.withResolvers<void>();
  let asked = 0;
  vi.mocked(link).mockImplementation(async () => {
    if (++asked === 2) refused.resolve();
    await refused.promise;
    throw refusal(code);
  });
  const clone = vi.spyOn(copies, "tryCloneFile").mockResolvedValue(false);
  try {
    const saved = await Promise.all(["one card", "another card"].map(async (recording, i) => {
      const source = join(ctx.paths.media(id), `med_${i}.mp4`);
      writeFileSync(source, recording);
      const result = await saveTransferredVideoToDefaultFolder(ctx, source, { name: "C0001.MP4",
        probe: { kind: "video", formatName: "mov,mp4", width: 160, height: 90, duration: 1, hasAudio: false } });
      return { recording, moved: result?.moved, there: readFileSync(result!.path, "utf8") };
    }));
    expect(saved).toEqual(["one card", "another card"].map(recording => ({ recording, moved: true, there: recording })));
    expect(readdirSync(defaultVideoFolder(ctx)).sort()).toEqual(["C0001 (2).MP4", "C0001.MP4"]);
  } finally { clone.mockRestore(); }
});

it.each([
  ["stays in its project when the video folder can't take it (EBUSY)", "EBUSY", undefined, []],
  ["is copied to a video folder on another drive (EXDEV)", "EXDEV", "linked", ["Interview.mp4"]],
] as const)("a received video %s, with nothing empty left under its name", async (_what, code, storage, files) => {
  vi.mocked(link).mockRejectedValueOnce(refusal(code === "EXDEV" ? code : "EISDIR"));
  vi.mocked(rename).mockImplementation(async (from, to) => {
    if (basename(String(to)) === "Interview.mp4") throw refusal(code);
    return disk.rename(from, to);
  });
  const { media, intact, saved } = await receiveWithoutClones("Interview.mp4");
  expect({ intact, storage: media.storage, saved }).toEqual({ intact: true, storage, saved: files });
});

it.each(["EPERM", "EBUSY"])("names a received video once when its library name can't be removed yet (%s)", async code => {
  vi.mocked(rm).mockImplementation(async (path, options) => {
    if (/^(med_|\.scarlet-)/.test(basename(String(path)))) throw refusal(code);
    return disk.rm(path, options);
  });
  const { media, intact, saved } = await receiveWithoutClones("Interview.mp4");
  expect({ intact, storage: media.storage, saved }).toEqual({ intact: true, storage: "linked", saved: ["Interview.mp4"] });
});

it("still finds a received video it has moved when noting it in the folder's list fails", async () => {
  const { ctx } = workspace;
  writeFolderVideoMeta(ctx, "/earlier.mp4", 1, 1, {});
  ctx.db.exec("CREATE TRIGGER full BEFORE INSERT ON folder_video_meta BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END");
  const { media, intact, saved } = await receiveWithoutClones("Interview.mp4");
  expect({ intact, storage: media.storage, saved }).toEqual({ intact: true, storage: "linked", saved: ["Interview.mp4"] });
});

it("notes a received video's stamp once it is where it stays, so the timeline uses its preview copy", async () => {
  const { project, media } = await receiveWithoutClones("Interview.mp4");
  expect(media.storage).toBe("linked");
  const { size, mtimeMs, ctimeMs } = await stat(media.path);
  expect(media.fingerprintStamp).toEqual({ size, mtimeMs, ctimeMs });
  // Only a recording whose stamp matches gets, and uses, a copy under its fingerprint.
  expect((await previewIdentity(workspace.ctx.paths.media(project.id), media)).shared).toEqual(expect.any(String));
});

it("shortens a received video's name to what Linux allows, by its bytes and in whole characters", async () => {
  vi.mocked(link).mockImplementation(async (from, to) => {
    if (Buffer.byteLength(basename(String(to))) > 255) throw refusal("ENAMETOOLONG");
    return disk.link(from, to);
  });
  const name = "撮影".repeat(47) + ".mp4";
  const { media, intact, saved } = await receiveWithoutClones(name);
  expect({ intact, storage: media.storage, name: media.name }).toEqual({ intact: true, storage: "linked", name });
  // Room is kept for the number a second video of the same name gets.
  expect(saved).toEqual(["撮影".repeat(40) + "撮.mp4"]);

  const probe = { kind: "video", formatName: "mov,mp4", width: 160, height: 90, duration: 1, hasAudio: false } as const;
  const save = async (name: string) => basename((await saveTransferredVideoToDefaultFolder(workspace.ctx, join(sandbox, "sent.mp4"), { name, allowMove: false, probe }))!.path);
  expect(await save("a" + "🎬".repeat(90) + ".mp4")).toBe("a" + "🎬".repeat(60) + ".mp4");
  expect(await save("a".repeat(200) + ".mp4")).toBe("a".repeat(160) + ".mp4");
});

it("mirrors only verified movies with matching video names from a transferred project", async () => {
  const { ctx } = workspace;
  const project = ctx.repos.projects.insert(createProject("Transferred"));
  ctx.paths.ensureProject(project.id);
  const root = ctx.paths.media(project.id);
  for (const [id, name] of [["bad", "Unrecognized.mp4"], ["other", "Other.txt"], ["wrong", "Wrong.avi"], ["good", "Interview.MP4"]] as const) {
    const path = id + ".mp4";
    if (id === "bad") writeFileSync(join(root, path), "ordinary text");
    else await makeClip(join(root, path));
    ctx.repos.projects.putMedia(project.id, { id, path, kind: "video", name }, "ready");
  }
  const hashes = new Map([["media/good.mp4", "measured-by-receiver"]]);
  await mirrorMovedProjectVideos(ctx, project.id, hashes);
  await mirrorMovedProjectVideos(ctx, project.id, hashes);
  expect(readdirSync(defaultVideoFolder(ctx))).toEqual(["Interview.MP4"]);
  expect(readdirSync(root).sort()).toEqual(["bad.mp4", "good.mp4", "other.mp4", "wrong.mp4"]);
});

it("lists videos from enabled extra folders, serves thumbnails, imports by folderVideoId, and enforces folder boundaries and guards", async () => {
  const { ctx } = workspace;
  const defFolder = defaultVideoFolder(ctx);
  const downloads = join(homeDir, "Downloads");
  const secretDir = join(sandbox, "secret");
  mkdirSync(secretDir, { recursive: true });

  const defaultClip = join(defFolder, "Studio_Take.mp4");
  const downloadClip = join(downloads, "Screen_Demo.mp4");
  const secretClip = join(secretDir, "Private.mp4");
  await makeClip(defaultClip, "blue");
  await makeClip(downloadClip, "green");
  await makeClip(secretClip, "yellow");

  // Non-video and TypeScript files must be ignored, and symlinks pointing outside allowed folders must be ignored.
  writeFileSync(join(downloads, "notes.txt"), "hello");
  writeFileSync(join(downloads, "index.ts"), "export const x = 1;\n");
  symlinkSync(secretClip, join(downloads, "escape.mp4"));

  // Initially only Scarlet's default video folder is scanned.
  const initial = await listFolderVideos(ctx);
  expect(initial.map(v => v.name)).toEqual(["Studio_Take.mp4"]);

  // Enabling Downloads exposes Screen_Demo.mp4 while ignoring notes.txt, index.ts, and the symlink escape.
  const patchRes = await workspace.app.request("/api/settings", {
    method: "PATCH",
    headers: { ...authHeaders(), "content-type": "application/json" },
    body: JSON.stringify({ remoteVideoFolders: [downloads, defFolder, downloads] }),
  });
  expect(patchRes.status).toBe(200);
  // Default folder is always included so it is deduplicated out of remoteVideoFolders.
  expect((await patchRes.json() as { settings: { remoteVideoFolders: string[] } }).settings.remoteVideoFolders).toEqual([downloads]);

  const expanded = await listFolderVideos(ctx);
  expect(expanded.map(v => ({ name: v.name, folderName: v.folderName })).sort((a, b) => a.name.localeCompare(b.name))).toEqual([
    { name: "Screen_Demo.mp4", folderName: "Downloads" },
    { name: "Studio_Take.mp4", folderName: "Scarlet" },
  ]);

  const dlVideo = expanded.find(v => v.name === "Screen_Demo.mp4")!;
  expect(dlVideo.duration).toBeGreaterThan(0);

  // Thumbnail endpoint returns a valid JPEG frame.
  const thumbRes = await workspace.app.request(`/api/storage/folder-videos/${dlVideo.id}/frame?w=120`, { headers: authHeaders() });
  expect(thumbRes.status).toBe(200);
  expect(thumbRes.headers.get("content-type")).toBe("image/jpeg");
  const thumbBytes = new Uint8Array(await thumbRes.arrayBuffer());
  expect(thumbBytes[0]).toBe(0xff);
  expect(thumbBytes[1]).toBe(0xd8);

  // Importing by folderVideoId works cleanly and idempotently, and blocks agent requests.
  const dest = ctx.repos.projects.insert(createProject("New Project"));
  const importId = crypto.randomUUID();
  const importedRes = await workspace.app.request(`/api/projects/${dest.id}/media/import`, {
    method: "POST",
    headers: { ...authHeaders(), "content-type": "application/json" },
    body: JSON.stringify({ folderVideoId: dlVideo.id, importId }),
  });
  expect(importedRes.status).toBe(201);
  const { media } = await importedRes.json() as { media: { id: string; name: string; width: number; height: number } };
  expect(media).toMatchObject({ name: "Screen_Demo.mp4", width: 160, height: 90 });

  const repeatRes = await workspace.app.request(`/api/projects/${dest.id}/media/import`, {
    method: "POST",
    headers: { ...authHeaders(), "content-type": "application/json" },
    body: JSON.stringify({ folderVideoId: dlVideo.id, importId }),
  });
  expect(repeatRes.status).toBe(201);
  expect((await repeatRes.json() as { media: { id: string } }).media.id).toBe(media.id);

  // Agent calls are forbidden from importing folder videos.
  const startedAt = new Date().toISOString();
  const task = createTask(ctx, { projectId: dest.id, kind: "edit", agent: "api", instruction: "edit", createdBy: { type: "scarlet", name: "Scarlet" }, state: "running" });
  saveTask(ctx, { ...task, state: "running", startedAt });
  const agentRes = await workspace.app.request(`/api/projects/${dest.id}/media/import`, {
    method: "POST",
    headers: { ...authHeaders(), "content-type": "application/json", [TASK_HEADER]: task.id, [ATTEMPT_HEADER]: startedAt },
    body: JSON.stringify({ folderVideoId: dlVideo.id }),
  });
  expect(agentRes.status).toBe(403);

  // Disabling Downloads immediately revokes access to dlVideo's opaque id.
  await workspace.app.request("/api/settings", {
    method: "PATCH",
    headers: { ...authHeaders(), "content-type": "application/json" },
    body: JSON.stringify({ remoteVideoFolders: [] }),
  });
  expect(await selectedFolderVideo(ctx, dlVideo.id)).toBeUndefined();
  const revokedThumb = await workspace.app.request(`/api/storage/folder-videos/${dlVideo.id}/frame`, { headers: authHeaders() });
  expect(revokedThumb.status).toBe(404);
  const revokedImport = await workspace.app.request(`/api/projects/${dest.id}/media/import`, {
    method: "POST",
    headers: { ...authHeaders(), "content-type": "application/json" },
    body: JSON.stringify({ folderVideoId: dlVideo.id }),
  });
  expect(revokedImport.status).toBe(404);
});

it("keeps video folder paths local to this computer and validates settings patches", async () => {
  const downloads = join(homeDir, "Downloads");
  const custom = join(sandbox, "Archive Footage");
  mkdirSync(custom, { recursive: true });

  await workspace.app.request("/api/settings", {
    method: "PATCH",
    headers: { ...authHeaders(), "content-type": "application/json" },
    body: JSON.stringify({ remoteVideoFolders: [downloads, custom] }),
  });

  // Local Settings UI gets default, standard, and custom folders.
  const localFolders = await workspace.app.request("/api/settings/video-folders", { headers: authHeaders() });
  expect(localFolders.status).toBe(200);
  const data = await localFolders.json() as {
    defaultFolder: { path: string; name: string; exists: boolean };
    standardFolders: Array<{ name: string; path: string; enabled: boolean }>;
    customFolders: Array<{ name: string; path: string; exists: boolean }>;
  };
  expect(data.defaultFolder).toEqual({ path: defaultVideoFolder(workspace.ctx), name: "Scarlet", exists: true });
  expect(data.standardFolders.find(f => f.name === "Downloads")?.enabled).toBe(true);
  expect(data.standardFolders.find(f => f.name === "Desktop")?.enabled).toBe(false);
  expect(data.customFolders).toEqual([{ name: "Archive Footage", path: custom, exists: true, enabled: true }]);

  // Peer computers cannot read /api/settings/video-folders and never see paths in /api/settings.
  const remoteFolders = await workspace.app.request("/api/settings/video-folders", { headers: peerHeaders() });
  expect(remoteFolders.status).toBe(403);

  const remoteSettings = await workspace.app.request("/api/settings", { headers: peerHeaders() });
  expect(remoteSettings.status).toBe(200);
  expect((await remoteSettings.json() as { settings: { remoteVideoFolders: string[] } }).settings.remoteVideoFolders).toEqual([]);

  // Relative paths and drive roots are refused.
  const badRelative = await workspace.app.request("/api/settings", {
    method: "PATCH",
    headers: { ...authHeaders(), "content-type": "application/json" },
    body: JSON.stringify({ remoteVideoFolders: ["relative/path"] }),
  });
  expect(badRelative.status).toBe(400);

  const badRoot = await workspace.app.request("/api/settings", {
    method: "PATCH",
    headers: { ...authHeaders(), "content-type": "application/json" },
    body: JSON.stringify({ remoteVideoFolders: [process.platform === "win32" ? "C:\\" : "/"] }),
  });
  expect(badRoot.status).toBe(400);
});

it("drops the old transfer hash when probing a replacement file at the same path", async () => {
  const { ctx } = workspace;
  const folder = defaultVideoFolder(ctx);
  const clip = join(folder, "Interview.mp4");
  await makeClip(clip);
  const info = await stat(clip);
  writeFolderVideoMeta(ctx, await realpath(clip), info.size, info.mtimeMs - 1000, { hash: "a".repeat(64), duration: 12 });
  expect((await listFolderVideos(ctx))[0]!.hash).toBeUndefined();
  expect((await listFolderVideos(ctx))[0]!.hash).toBeUndefined();
});

it("keeps the project file available when the optional transfer mirror cannot open its folder", async () => {
  const { ctx } = workspace;
  const source = join(dataDir, "arrived.mp4");
  writeFileSync(source, "recording");
  saving.timeoutMs = undefined;
  const gate = Promise.withResolvers<boolean>();
  const clone = vi.spyOn(copies, "tryCloneFile").mockReturnValue(gate.promise);
  try {
    const result = await saveTransferredVideoToDefaultFolder(ctx, source, { name: "arrived.mp4", allowMove: false,
      probe: { kind: "video", formatName: "mov,mp4", width: 160, height: 90, duration: 1, hasAudio: false } });
    expect(result).toBeUndefined();
    expect(existsSync(source)).toBe(true);
    expect(clone).toHaveBeenCalledOnce();
  } finally {
    clone.mockRestore();
    gate.resolve(false);
    await new Promise(resolve => setImmediate(resolve));
    expect(existsSync(source)).toBe(true);
    expect(readdirSync(defaultVideoFolder(ctx))).toEqual([]);
  }
});

it("returns discovered videos when probing duration stalls and retries the duration next time", async () => {
  const { ctx } = workspace;
  await makeClip(join(defaultVideoFolder(ctx), "Interview.mp4"));
  const gate = Promise.withResolvers<never>();
  const probe = vi.spyOn(ctx.render, "probeMedia").mockReturnValueOnce(gate.promise);
  try {
    const listing = await listFolderVideos(ctx);
    expect(listing.map(v => v.name)).toEqual(["Interview.mp4"]);
    expect(listing[0]!.duration).toBeUndefined();
    expect(probe.mock.calls[0]?.[1]?.aborted).toBe(true);
    gate.reject(new Error("late failure"));
    await new Promise(resolve => setImmediate(resolve));
    // A busy computer can need more than the two seconds of one look for this too.
    await vi.waitFor(async () => expect((await listFolderVideos(ctx))[0]!.duration).toBeGreaterThan(0), { timeout: 10_000 });
  } finally {
    gate.reject(new Error("stop"));
    probe.mockRestore();
  }
});

it("restores a moved transfer when claiming the final filename fails", async () => {
  const { ctx } = workspace;
  const source = join(dataDir, "arrived.mp4");
  writeFileSync(source, "only-copy");
  const clone = vi.spyOn(copies, "tryCloneFile").mockResolvedValueOnce(false);
  vi.mocked(link).mockRejectedValueOnce(refusal("EACCES"));
  try {
    const result = await saveTransferredVideoToDefaultFolder(ctx, source, {
      name: "arrived.mp4",
      allowMove: true,
      probe: { kind: "video", formatName: "mov,mp4", width: 160, height: 90, duration: 1, hasAudio: false },
    });
    expect(result).toBeUndefined();
    expect(existsSync(source)).toBe(true);
    expect(readFileSync(source, "utf8")).toBe("only-copy");
    expect(readdirSync(defaultVideoFolder(ctx))).toEqual([]);
  } finally {
    clone.mockRestore();
  }
});

it("skips stat on non-video regular files while still checking uppercase extensions, .ts files, and extensionless symlinks", async () => {
  const { ctx } = workspace;
  const folder = defaultVideoFolder(ctx);
  const hiddenTargets = join(folder, ".targets");
  mkdirSync(hiddenTargets, { recursive: true });
  for (const name of ["notes.txt", "report.pdf", "photo.jpg", "archive.zip"]) {
    writeFileSync(join(folder, name), "ignored");
  }
  writeFileSync(join(folder, "clip.mp4"), "video");
  writeFileSync(join(folder, "camera.MOV"), "video");
  writeFileSync(join(folder, "script.ts"), "export const x = 1;\n");
  const mpegTs = Buffer.alloc(188 * 4, 0);
  for (let i = 0; i < 4; i++) mpegTs[i * 188] = 0x47;
  writeFileSync(join(folder, "broadcast.ts"), mpegTs);
  writeFileSync(join(folder, "CAPTURE.TS"), mpegTs);
  const linkedTarget = join(hiddenTargets, "real.mp4");
  writeFileSync(linkedTarget, "linked");
  symlinkSync(linkedTarget, join(folder, "latest"));

  vi.mocked(stat).mockClear();
  const videos = await listFolderVideos(ctx, { probeMissing: false });
  expect(videos.map(v => v.name).sort()).toEqual(["CAPTURE.TS", "broadcast.ts", "camera.MOV", "clip.mp4", "latest"]);

  const statted = new Set(vi.mocked(stat).mock.calls.map(([target]) => basename(String(target))));
  for (const skipped of ["notes.txt", "report.pdf", "photo.jpg", "archive.zip"]) {
    expect(statted).not.toContain(skipped);
  }
  for (const checked of ["clip.mp4", "camera.MOV", "script.ts", "broadcast.ts", "CAPTURE.TS", "real.mp4"]) {
    expect(statted).toContain(checked);
  }
});
