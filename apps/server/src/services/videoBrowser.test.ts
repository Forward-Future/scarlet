import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { LibraryMediaResponse } from "@scarlet/shared";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken } from "../auth.js";
import { findLocalMatches } from "../devices/existingMedia.js";
import { quickFingerprint } from "../devices/fileFingerprints.js";
import { PEER_HEADER } from "../devices/origin.js";
import { defaultVideoFolder, withFolderVideo } from "./videoFolders.js";
import { browseVideos, isMacProtectedFolder } from "./videoBrowser.js";
import { boundedVideoAccess } from "./videoFolderAccess.js";

// macOS lists the names on an exFAT or FAT drive, such as a camera card, with their accents apart. The real path has them joined.
type FakeDirent = { name: string; isDirectory(): boolean; isSymbolicLink(): boolean; isFile(): boolean };
const card = vi.hoisted(() => ({
  path: "", stalledDir: "", gate: Promise.withResolvers<void>(),
  entered: Promise.withResolvers<void>(), exited: Promise.withResolvers<void>(),
}));
const fakeFs = vi.hoisted(() => ({
  dirs: null as Record<string, FakeDirent[]> | null,
  links: null as Record<string, string> | null,
  stats: null as Record<string, { dir: boolean } | NodeJS.ErrnoException> | null,
}));
const fakeDir = (name: string): FakeDirent => ({ name, isDirectory: () => true, isSymbolicLink: () => false, isFile: () => false });
const fakeLink = (name: string): FakeDirent => ({ name, isDirectory: () => false, isSymbolicLink: () => true, isFile: () => false });
const lookupFake = <T,>(map: Record<string, T> | null, key: string): [boolean, T | undefined] => {
  if (!map) return [false, undefined];
  if (key in map) return [true, map[key]];
  const slash = key.replaceAll("\\", "/");
  return slash in map ? [true, map[slash]] : [false, undefined];
};
vi.mock("node:fs/promises", async real => {
  const fs = await real<typeof import("node:fs/promises")>();
  return {
    ...fs,
    async readdir(...args: Parameters<typeof fs.readdir>) {
      const key = String(args[0]);
      const stalled = Boolean(card.stalledDir && key === card.stalledDir);
      if (stalled) {
        card.entered.resolve();
        await card.gate.promise;
      }
      try {
        const [hit, mocked] = lookupFake(fakeFs.dirs, key);
        if (hit) return mocked!.slice() as unknown as Awaited<ReturnType<typeof fs.readdir>>;
        const entries = await fs.readdir(...args);
        if (card.path && key.startsWith(card.path)) {
          for (const entry of entries as unknown as { name: string }[]) entry.name = entry.name.normalize("NFD");
        }
        return entries;
      } finally {
        if (stalled) card.exited.resolve();
      }
    },
    async readlink(...args: Parameters<typeof fs.readlink>) {
      const [hit, mocked] = lookupFake(fakeFs.links, String(args[0]));
      if (hit) return mocked!;
      return fs.readlink(...args);
    },
    async stat(...args: Parameters<typeof fs.stat>) {
      const [hit, entry] = lookupFake(fakeFs.stats, String(args[0]));
      if (hit) {
        if (entry instanceof Error) throw entry;
        return { isDirectory: () => entry!.dir, isFile: () => !entry!.dir } as Awaited<ReturnType<typeof fs.stat>>;
      }
      return fs.stat(...args);
    },
  };
});

let root: string, home: string, workspace: ScarletApp;
beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "scarlet-video-browser-")));
  home = join(root, "home");
  workspace = createApp({ dataDir: join(root, "Médiathèque"), env: { HOME: home }, log() {} });
});
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  card.path = "";
  fakeFs.dirs = null;
  fakeFs.links = null;
  fakeFs.stats = null;
  card.stalledDir = "";
  card.gate.resolve();
  card.gate = Promise.withResolvers<void>();
  card.entered = Promise.withResolvers<void>();
  card.exited = Promise.withResolvers<void>();
  vi.restoreAllMocks();
  await workspace.ctx.close();
  rmSync(root, { recursive: true, force: true });
});

function video(...path: string[]) {
  const file = join(root, ...path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, basename(file));
  return file;
}
const share = (videoBrowsing: "folders" | "computer", ...remoteVideoFolders: string[]) =>
  workspace.ctx.repos.settings.update({ videoBrowsing, remoteVideoFolders });

/** Everything below is asked as another computer asks it. */
const ask = (path: string) => workspace.app.request("/api/storage/" + path,
  { headers: { Authorization: `Bearer ${accessToken(workspace.ctx)}`, [PEER_HEADER]: "1" } });
const check = async (chosen: { id: string }) => (await ask(`folder-videos/${chosen.id}/check`)).status;
async function open(directory?: string) {
  const reply = await ask("media" + (directory ? `?directory=${directory}` : ""));
  return { status: reply.status, ...await reply.json() as LibraryMediaResponse };
}
type Place = { name: string };
const named = <T extends Place>(items: T[] | undefined, name: string) => items!.find(item => item.name.normalize("NFC") === name)!;
const openIn = (place: LibraryMediaResponse, name: string) => open(named(place.directories, name).id);
const names = (items: Place[] | undefined) => items?.map(item => item.name.normalize("NFC"));

it("opens a place that is a link or sits under one", async () => {
  // The home folder was moved to another drive, with a link left where it was.
  video("Drive", "Intro.mp4");
  video("Drive", "Footage", "Day 1", "Take 1.mp4");
  symlinkSync(join(root, "Drive"), home, "junction");
  share("folders", home, join(home, "Footage"));
  const folders = await open("root");
  expect(names((await openIn(folders, "home")).folderVideos)).toEqual(["Intro.mp4"]);
  const [take] = (await openIn(await openIn(folders, "Footage"), "Day 1")).folderVideos!;
  expect([take!.name, await check(take!)]).toEqual(["Take 1.mp4", 200]);
  share("computer");
  expect(names((await openIn(await open("root"), "Home")).folderVideos)).toEqual(["Intro.mp4"]);
});

it("shows nothing a link leads to outside the shared folders, nor the library", async () => {
  const shared = join(root, "Shared"), day = dirname(video("Shared", "Day 1", "Take 1.mp4"));
  video("Drive", "Footage", "Old take.mp4");
  video("Private", "Day 1", "Secret.mp4");
  symlinkSync(join(root, "Drive"), join(shared, "Link"), "junction");
  share("folders", shared, join(shared, "Link"));
  const folders = await open("root"), inShared = await openIn(folders, "Shared"), inLink = await openIn(folders, "Link");
  expect(names(inShared.directories)).toEqual(["Day 1"]);
  expect(names(inLink.directories)).toEqual(["Footage"]);
  const [old] = (await openIn(inLink, "Footage")).folderVideos!;
  expect(await check(old!)).toBe(200);

  // Both now lead elsewhere, after they were listed.
  rmSync(day, { recursive: true });
  symlinkSync(join(root, "Private"), day, "junction");
  expect((await openIn(inShared, "Day 1")).status).toBe(404);
  rmSync(join(shared, "Link"), { recursive: true });
  symlinkSync(workspace.ctx.paths.root, join(shared, "Link"), "junction");
  expect((await openIn(inLink, "Footage")).status).toBe(404);
  expect(await check(old!)).toBe(404);
  expect((await openIn(folders, "Link")).status).toBe(404);
});

it("offers the folder Scarlet saves videos in once there is one", async () => {
  video("Shared", "Take 1.mp4");
  share("folders", join(root, "Shared"));
  expect(names((await open("root")).directories)).toEqual(["Shared"]);
  mkdirSync(defaultVideoFolder(workspace.ctx), { recursive: true });
  expect(names((await open("root")).directories)).toEqual(["Scarlet", "Shared"]);
});

it("offers both of Scarlet's folders when the system keeps Videos outside the home folder", async () => {
  const videos = process.platform === "darwin" ? "Movies" : "Videos", system = join(root, "Drive", "My videos");
  // Saved before the desktop app told Scarlet where Videos is.
  video("home", videos, "Scarlet", "Earlier.mp4");
  workspace.ctx.options.env!["SCARLET_FOLDER_" + videos.toUpperCase()] = system;
  share("folders");
  const offered = async () => Promise.all((await open("root")).directories!.map(async place => {
    const [clip] = (await open(place.id)).folderVideos!;
    return [place.name, clip!.name, await check(clip!)];
  }));
  expect(await offered()).toEqual([["Scarlet", "Earlier.mp4", 200]]);
  video("Drive", "My videos", "Scarlet", "New.mp4");
  expect(await offered()).toEqual([["Scarlet", "New.mp4", 200], ["Scarlet", "Earlier.mp4", 200]]);
  // A link from the home folder to the system's makes them one.
  rmSync(join(home, videos), { recursive: true });
  symlinkSync(system, join(home, videos), "junction");
  expect(await offered()).toEqual([["Scarlet", "New.mp4", 200]]);
});

it.skipIf(process.platform !== "darwin")("opens videos and folders whose accents the drive lists its own way", async () => {
  const interview = video("Carte vidéo", "Entrevista José.mp4"), beach = video("Carte vidéo", "Été", "가족.mp4");
  card.path = root;
  share("folders", dirname(interview));
  const library = (await open()).folderVideos!;
  expect(await Promise.all(library.map(check))).toEqual([200, 200]);
  const inCard = await openIn(await open("root"), "Carte vidéo");
  expect(names(inCard.folderVideos)).toEqual(["Entrevista José.mp4"]);
  const inFolder = await openIn(inCard, "Été");
  expect(names(inFolder.folderVideos)).toEqual(["가족.mp4"]);
  for (const chosen of [...library, ...inCard.folderVideos!, ...inFolder.folderVideos!]) {
    // It is read under the name the drive lists, not one put together for comparing.
    const path = await withFolderVideo(workspace.ctx, chosen.id, undefined, async original => original.path);
    expect([basename(path), realpathSync.native(path)]).toEqual([chosen.name, named([chosen], "가족.mp4") ? beach : interview]);
  }

  // The library stays out of sight, and the editor can type a shared folder's name another way than the disk has it.
  share("folders", root, join(root, "carte vidéo".normalize("NFD")));
  const folders = await open("root");
  expect(names((await openIn(folders, basename(root))).directories)).toEqual(["Carte vidéo"]);
  expect(names((await openIn(folders, "carte vidéo")).folderVideos)).toEqual(["Entrevista José.mp4"]);
});

it.skipIf(process.platform !== "darwin")("keeps the library out of sight under the second path a Mac has for its data", async () => {
  const again = (path: string) => "/System/Volumes/Data" + path;
  video("Médiathèque", "Private.mp4");
  share("folders", again(root));
  expect((await open()).folderVideos).toEqual([]);
  expect((await openIn(await open("root"), basename(root))).directories).toEqual([]);
  symlinkSync(again(workspace.ctx.paths.root), join(root, "Link"));
  share("folders", join(root, "Link"));
  expect((await openIn(await open("root"), "Link")).status).toBe(404);
});

it.skipIf(process.platform !== "darwin")("finds a video another computer sends on a drive that lists its accents its own way", async () => {
  const beach = video("Card", "Été", "Plage à Nice.mp4");
  card.path = join(root, "Card");
  share("folders", card.path);
  const { size, quickHash } = await quickFingerprint(beach);
  const sha256 = createHash("sha256").update(basename(beach)).digest("hex");
  expect(await findLocalMatches(workspace.ctx, [{ size, quickHash, sha256 }])).toMatchObject([{ status: "matched", sha256 }]);
});

it("keeps a chosen video when only its tags or permissions change, until it is rewritten", async () => {
  const take = video("Shared", "Take 1.mp4");
  share("folders", dirname(take));
  const [listed] = (await open()).folderVideos!, [browsed] = (await openIn(await open("root"), "Shared")).folderVideos!;
  const both = async () => [await check(listed!), await check(browsed!)];
  // A Finder tag, or the note of when it was last opened, moves the change time as this does.
  await chmod(take, 0o600);
  expect(await both()).toEqual([200, 200]);
  writeFileSync(take, "Another take");
  expect(await both()).toEqual([404, 404]);
});

it("carries on with a copy an earlier Scarlet queued, whose id also held the change time", async () => {
  const take = video("Shared", "Take 1.mp4");
  share("folders", dirname(take));
  const { size, mtimeMs, ctimeMs } = statSync(take);
  const id = "bv_" + createHash("sha256").update(JSON.stringify([take, size, mtimeMs, ctimeMs])).digest("hex").slice(0, 32);
  const resume = () => withFolderVideo(workspace.ctx, id, undefined, async original => original, undefined, take);
  expect(await resume()).toMatchObject({ id, path: take });
  writeFileSync(take, "Another take");
  await expect(resume()).rejects.toMatchObject({ status: 404 });
});

it("lists Mac standard places, connected drives by name and the startup disk under more locations", async () => {
  accessToken(workspace.ctx);
  vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
  mkdirSync(join(home, "Movies"), { recursive: true });
  mkdirSync(join(home, "Desktop"), { recursive: true });
  video("home", "Movies", "Intro.mp4");
  fakeFs.stats = { [join(home, "Downloads")]: Object.assign(new Error("denied"), { code: "EACCES" }) };
  fakeFs.dirs = {
    "/Volumes": [
      fakeDir("Samsung T7"),
      fakeDir(".timemachine"),
      fakeLink("Studio SSD"),
      fakeLink("Alias"),
      fakeDir("EOS_DIGITAL"),
    ],
  };
  fakeFs.links = { "/Volumes/Studio SSD": "/", "/Volumes/Alias": "/tmp" };
  share("computer");

  const listed = await open("root");
  expect(JSON.stringify(listed)).not.toContain(home);
  expect(listed.directories?.map(({ name, icon, group, detail }) => ({ name, icon, group, detail }))).toEqual([
    { name: "Movies", icon: "film", group: undefined, detail: undefined },
    { name: "Downloads", icon: "download", group: undefined, detail: undefined },
    { name: "Desktop", icon: "monitor", group: undefined, detail: undefined },
    { name: "Home", icon: "home", group: undefined, detail: undefined },
    { name: "EOS_DIGITAL", icon: "drive", group: "drives", detail: undefined },
    { name: "Samsung T7", icon: "drive", group: "drives", detail: undefined },
    { name: "Studio SSD", icon: "drive", group: "more", detail: "Entire drive" },
  ]);
  expect(names((await openIn(listed, "Movies")).folderVideos)).toEqual(["Intro.mp4"]);

  // Omit the Drives group when only the startup disk is present, and fall back to Macintosh HD if no link points to /.
  fakeFs.dirs = { "/Volumes": [] };
  fakeFs.links = {};
  const withoutDrives = await open("root");
  expect(withoutDrives.directories?.some(d => d.group === "drives")).toBe(false);
  expect(withoutDrives.directories?.filter(d => d.group === "more").map(d => d.name)).toEqual(["Macintosh HD"]);
});

it("lists only existing Linux standard folders, mounted drives and the file system under more locations", async () => {
  accessToken(workspace.ctx);
  vi.spyOn(process, "platform", "get").mockReturnValue("linux");
  workspace.ctx.options.env = { HOME: home, USER: "alex" };
  mkdirSync(join(home, "Videos"), { recursive: true });
  mkdirSync(join(workspace.ctx.paths.root, "Inside"), { recursive: true });
  workspace.ctx.options.env.SCARLET_FOLDER_DOWNLOADS = join(workspace.ctx.paths.root, "Inside");
  fakeFs.dirs = {
    "/media/alex": [fakeDir("USB Drive"), fakeLink("Link")],
    "/run/media/alex": [fakeDir("Camera Card")],
    "/mnt": [fakeDir("NAS"), fakeDir(".hidden")],
  };
  share("computer");

  const listed = await open("root");
  expect(listed.directories?.map(({ name, icon, group, detail }) => ({ name, icon, group, detail }))).toEqual([
    { name: "Videos", icon: "film", group: undefined, detail: undefined },
    { name: "Home", icon: "home", group: undefined, detail: undefined },
    { name: "Camera Card", icon: "drive", group: "drives", detail: undefined },
    { name: "NAS", icon: "drive", group: "drives", detail: undefined },
    { name: "USB Drive", icon: "drive", group: "drives", detail: undefined },
    { name: "File system", icon: "drive", group: "more", detail: "Entire drive" },
  ]);
});

it("groups extra Windows drives separately from the system drive", async () => {
  accessToken(workspace.ctx);
  vi.spyOn(process, "platform", "get").mockReturnValue("win32");
  workspace.ctx.options.env = { HOME: home, SystemDrive: "C:" };
  mkdirSync(join(home, "Videos"), { recursive: true });
  const stats: Record<string, { dir: boolean } | NodeJS.ErrnoException> = {};
  for (const letter of "ABCDEFGHIJKLMNOPQRSTUVWXYZ") {
    stats[letter + ":\\"] = letter === "C" || letter === "D"
      ? { dir: true }
      : Object.assign(new Error("missing"), { code: "ENOENT" });
  }
  fakeFs.stats = stats;
  share("computer");

  const listed = await open("root");
  expect(listed.directories?.map(({ name, icon, group, detail }) => ({ name, icon, group, detail }))).toEqual([
    { name: "Videos", icon: "film", group: undefined, detail: undefined },
    { name: "Home", icon: "home", group: undefined, detail: undefined },
    { name: "D:", icon: "drive", group: "drives", detail: undefined },
    { name: "C:", icon: "drive", group: "more", detail: "Entire drive" },
  ]);
});

it("identifies macOS TCC-protected folders and mounted volumes", () => {
  expect(isMacProtectedFolder("/Users/alex/Desktop", "/Users/alex", "darwin")).toBe(true);
  expect(isMacProtectedFolder("/Users/alex/downloads/Clips", "/Users/alex", "darwin")).toBe(true);
  expect(isMacProtectedFolder("/Users/alex/Documents", "/Users/alex", "darwin")).toBe(true);
  expect(isMacProtectedFolder("/Volumes/CameraCard", "/Users/alex", "darwin")).toBe(true);
  expect(isMacProtectedFolder("/Volumes/CameraCard/DCIM", "/Users/alex", "darwin")).toBe(true);
  expect(isMacProtectedFolder("/Volumes", "/Users/alex", "darwin")).toBe(false);
  expect(isMacProtectedFolder("/", "/Users/alex", "darwin")).toBe(false);
  expect(isMacProtectedFolder("/Users/alex", "/Users/alex", "darwin")).toBe(false);
  expect(isMacProtectedFolder("/Users/alex/DesktopBackup", "/Users/alex", "darwin")).toBe(false);
  expect(isMacProtectedFolder("/Users/alex/Projects", "/Users/alex", "darwin")).toBe(false);
  expect(isMacProtectedFolder("/Users/alex/Desktop", "/Users/alex", "linux")).toBe(false);
  expect(isMacProtectedFolder("C:\\Users\\alex\\Desktop", "C:\\Users\\alex", "win32")).toBe(false);
});

it("keeps starting places and video browsing available when read slots are stalled, and preserves sorted clip order", async () => {
  vi.stubEnv("UV_THREADPOOL_SIZE", "16");
  const { ctx } = workspace;
  const gate = Promise.withResolvers<void>();
  try {
    for (const name of ["Clip 10.mp4", "Clip 2.mp4", "Clip 1.mp4", "Clip 3.mp4", "Clip 4.mp4", "Clip 5.mp4"]) {
      video("home", "Projects", name);
    }
    share("computer");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    const blocked = Array.from({ length: 4 }, (_, i) => boundedVideoAccess(ctx, "stuck-read:" + i, () => gate.promise, { timeoutMs: 10 }));
    await vi.advanceTimersByTimeAsync(10);
    await Promise.all(blocked);
    vi.useRealTimers();

    const places = await open("root");
    expect(places.status).toBe(200);
    const inHome = await openIn(places, "Home");
    const inProjects = await openIn(inHome, "Projects");
    expect(inProjects.status).toBe(200);
    expect(names(inProjects.folderVideos)).toEqual(["Clip 1.mp4", "Clip 2.mp4", "Clip 3.mp4", "Clip 4.mp4", "Clip 5.mp4", "Clip 10.mp4"]);

    // Even when all browse slots are stalled, the root listing still runs on the metadata pool.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    const blockedBrowse = Array.from({ length: 6 }, (_, i) =>
      boundedVideoAccess(ctx, "stuck-browse:" + i, () => gate.promise, { pool: "browse", timeoutMs: 10 }));
    await vi.advanceTimersByTimeAsync(10);
    await Promise.all(blockedBrowse);
    vi.useRealTimers();
    expect((await browseVideos(ctx, home, [defaultVideoFolder(ctx)], "root", 0, new AbortController().signal)).directories?.length).toBeGreaterThan(0);
  } finally {
    gate.resolve();
  }
});

it.skipIf(process.platform !== "darwin")("flags a stalled macOS-protected folder as possibly waiting on permission until it unwinds", async () => {
  video("home", "Desktop", "Take 1.mp4");
  video("home", "Projects", "Take 2.mp4");
  share("computer");
  const inHome = await openIn(await open("root"), "Home");
  const desktop = named(inHome.directories, "Desktop");
  const projects = named(inHome.directories, "Projects");
  const logs: string[] = [];
  workspace.ctx.log = line => logs.push(line);

  card.stalledDir = realpathSync.native(join(home, "Desktop"));
  card.gate = Promise.withResolvers<void>();
  card.entered = Promise.withResolvers<void>();
  card.exited = Promise.withResolvers<void>();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
  const first = open(desktop.id);
  await card.entered.promise;
  await vi.advanceTimersByTimeAsync(4_000);
  expect(await first).toMatchObject({ status: 503, error: { code: "video_folder_unavailable", details: { reason: "timeout", mayNeedPermission: true } } });
  // A repeat request while the original readdir is still blocked fails immediately and keeps the same hint.
  const second = await open(desktop.id);
  expect(second).toMatchObject({ status: 503, error: { code: "video_folder_unavailable", details: { reason: "timeout", mayNeedPermission: true } } });
  expect(logs.some(line => line.includes("macOS may be waiting for permission"))).toBe(true);
  // Once macOS releases the directory read, the next request succeeds.
  card.stalledDir = "";
  card.gate.resolve();
  await card.exited.promise;
  await vi.advanceTimersByTimeAsync(0);
  vi.useRealTimers();
  const recovered = await open(desktop.id);
  expect(recovered.status).toBe(200);
  expect(names(recovered.folderVideos)).toEqual(["Take 1.mp4"]);

  // An unprotected folder that stalls reports a plain timeout with no permission hint.
  card.stalledDir = realpathSync.native(join(home, "Projects"));
  card.gate = Promise.withResolvers<void>();
  card.entered = Promise.withResolvers<void>();
  card.exited = Promise.withResolvers<void>();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
  const stalledProject = open(projects.id);
  await card.entered.promise;
  await vi.advanceTimersByTimeAsync(4_000);
  const projectBody = await stalledProject as { status: number; error: { details?: Record<string, unknown> } };
  expect(projectBody.status).toBe(503);
  expect(projectBody.error.details).toEqual({ reason: "timeout" });
});
