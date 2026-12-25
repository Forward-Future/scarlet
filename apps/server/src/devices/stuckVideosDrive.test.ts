import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Task } from "@scarlet/shared";
import { createProject } from "@scarlet/timeline";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createApp, type ScarletApp } from "../app.js";
import { ffmpeg } from "../render/ffmpeg.js";
import { requestedMedia } from "../services/requestedMedia.js";
import { browseVideos } from "../services/videoBrowser.js";
import { statInTime } from "../services/videoFolderAccess.js";
import { defaultVideoFolders, listFolderVideos, saveTransferredVideoToDefaultFolder, selectedFolderVideo, standardVideoFoldersFor, videoFoldersInfo } from "../services/videoFolders.js";
import { findLocalMatches } from "./existingMedia.js";
import { downloadHostExport, saveOnDevice } from "./export.js";
import { quickFingerprint } from "./fileFingerprints.js";

// The system can keep Videos on a mapped drive or a mounted share. While the computer behind it is off, asking about
// anything on that drive brings no answer, not even an error.
const drive = vi.hoisted(() => ({
  path: "",
  back: Promise.withResolvers<void>(),
  blocked: new Set<string>(),
  realpaths: new Set<string>(),
  pending: 0,
  wake: undefined as (() => void) | undefined,
}));
vi.mock("node:fs/promises", async real => {
  const fs = await real<typeof import("node:fs/promises")>();
  const bump = () => { const wake = drive.wake; drive.wake = undefined; wake?.(); };
  const waits = <A extends unknown[], T>(call: (...args: A) => Promise<T>, onDone?: (target: string) => void) => async (...args: A) => {
    const target = String(args[0]);
    if (drive.path && target.startsWith(drive.path)) {
      const { back, blocked } = drive;
      blocked.add(target);
      bump();
      try { await back.promise; } finally { blocked.delete(target); bump(); }
      return call(...args);
    }
    drive.pending++;
    try { return await call(...args); } finally { onDone?.(target); drive.pending--; bump(); }
  };
  return { ...fs, stat: waits(fs.stat), lstat: waits(fs.lstat), realpath: waits(fs.realpath, target => drive.realpaths.add(target)), mkdir: waits(fs.mkdir),
    readdir: waits(fs.readdir), open: waits(fs.open) };
});

const videos = process.platform === "darwin" ? "Movies" : "Videos";
let root: string, home: string, system: string, workspace: ScarletApp;

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "scarlet-stuck-drive-")));
  home = join(root, "home", videos);
  system = join(root, "drive", "My videos");
  for (const folder of [home, system]) mkdirSync(join(folder, "Scarlet"), { recursive: true });
  workspace = createApp({ dataDir: join(root, "library"), log: () => {},
    env: { HOME: join(root, "home"), [`SCARLET_FOLDER_${videos.toUpperCase()}`]: system } });
});
afterEach(async () => {
  vi.useRealTimers();
  drive.back.resolve();
  drive.path = "";
  drive.wake = undefined;
  await workspace.ctx.close();
  rmSync(root, { recursive: true, force: true });
});

function stopsAnswering(shouldAdvanceTime = true) {
  Object.assign(drive, { path: join(root, "drive"), back: Promise.withResolvers<void>(), blocked: new Set<string>(), realpaths: new Set<string>() });
  // The clock still runs, for the folders that do answer. The tests only skip the wait for this drive.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"], shouldAdvanceTime });
}
async function waitForStuckDrive(mustFinish?: string) {
  const ready = () => drive.blocked.size > 0 && drive.pending === 0 && (!mustFinish || drive.realpaths.has(mustFinish));
  while (true) {
    if (ready()) {
      await new Promise<void>(resolve => setImmediate(resolve));
      if (ready()) return;
    }
    await new Promise<void>(resolve => { drive.wake = resolve; });
  }
}
async function answersAgain() {
  drive.back.resolve();
  // Whoever asks before these checks return still shares them.
  for (const folder of [system, join(system, "Scarlet")]) await statInTime(folder, 60_000);
}

it("lists, receives and finds videos in the home folder while the drive with the system's Videos folder doesn't answer", async () => {
  const { ctx } = workspace;
  const interview = join(home, "Scarlet", "Interview.mp4"), arrived = join(root, "arrived.mp4"), sound = join(home, "Room tone.wav");
  for (const [path, color] of [[interview, "blue"], [arrived, "red"], [join(system, "Scarlet", "Drone.mp4"), "green"]] as const) {
    await ffmpeg(["-f", "lavfi", "-i", `color=${color}:size=160x90:d=1`, "-c:v", "libx264", "-y", path]);
  }
  writeFileSync(sound, "sound kept beside the videos");
  stopsAnswering();

  const onUnavailable = vi.fn(), listing = listFolderVideos(ctx, { onUnavailable });
  await vi.advanceTimersByTimeAsync(1_000);
  const listed = await listing;
  expect(listed.map(v => v.name)).toEqual(["Interview.mp4"]);
  expect(onUnavailable.mock.calls[0]?.[0]).toMatchObject({ status: 503, details: { reason: "timeout" } });
  expect(await selectedFolderVideo(ctx, listed[0]!.id)).toMatchObject({ path: interview });

  const sha256 = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
  const receiving = saveTransferredVideoToDefaultFolder(ctx, arrived, { name: "B-roll.mp4", allowMove: false, hash: sha256(arrived),
    probe: { kind: "video", formatName: "mov,mp4", width: 160, height: 90, duration: 1, hasAudio: false } });
  await vi.advanceTimersByTimeAsync(1_000);
  expect(await receiving).toEqual({ path: join(home, "Scarlet", "B-roll.mp4"), moved: false });

  const settings = videoFoldersInfo(ctx);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(await settings).toMatchObject({ standardFolders: [{ name: videos, path: system, exists: false }, { name: "Downloads" }, { name: "Desktop" }] });

  // Before a project's files are sent here, the ones this computer already has are looked up by name.
  const { size, quickHash } = await quickFingerprint(sound);
  expect(await findLocalMatches(ctx, [{ size, quickHash, sha256: sha256(sound), name: "Room tone.wav" }])).toMatchObject([{ status: "matched" }]);

  await answersAgain();
  expect((await listFolderVideos(ctx)).map(v => v.name).sort()).toEqual(["B-roll.mp4", "Drone.mp4", "Interview.mp4"]);
  expect(await videoFoldersInfo(ctx)).toMatchObject({ standardFolders: [{ exists: true }, {}, {}] });
});

it("lets another computer open the other shared folders while the drive with the system's Videos folder doesn't answer", async () => {
  const { ctx } = workspace;
  const takes = join(root, "Takes"), shared = join(root, "Shared");
  mkdirSync(takes);
  writeFileSync(join(takes, "Take 1.mp4"), "take");
  // Through a link, so Scarlet has to look where each shared folder leads. Several more are on that drive.
  symlinkSync(takes, shared, "junction");
  const others = ["A roll", "B roll", "Drone", "Stills"].map(name => join(root, "drive", name));
  ctx.repos.settings.update({ videoBrowsing: "folders", remoteVideoFolders: [...others, shared] });
  stopsAnswering();
  const open = (id: string) => browseVideos(ctx, join(root, "home"), defaultVideoFolders(ctx), id, 0, new AbortController().signal);
  const [{ directories }] = await Promise.all([open("root"), vi.advanceTimersByTimeAsync(1_000)]);
  expect(directories!.map(folder => folder.name)).toEqual(["Scarlet", "Scarlet", "A roll", "B roll", "Drone", "Stills", "Shared"]);
  expect((await open(directories!.at(-1)!.id)).folderVideos!.map(video => video.name)).toEqual(["Take 1.mp4"]);
});

it("still opens whole-computer starting places while a standard folder's drive doesn't answer", async () => {
  const { ctx } = workspace;
  const userHome = join(root, "home");
  mkdirSync(join(userHome, "Downloads"), { recursive: true });
  ctx.repos.settings.update({ videoBrowsing: "computer" });
  stopsAnswering(false);
  const standards = standardVideoFoldersFor(userHome, process.platform, ctx.options.env);
  const request = browseVideos(ctx, userHome, defaultVideoFolders(ctx), "root", 0, new AbortController().signal, standards);
  // Wait until real folder checks (including Downloads) finish before advancing past the stuck drive's 500 ms timeout.
  await waitForStuckDrive(join(userHome, "Downloads"));
  await vi.advanceTimersByTimeAsync(500);
  vi.useRealTimers();
  const { directories } = await request;
  const names = directories!.map(folder => folder.name);
  expect(names).not.toContain(videos);
  expect(names).toContain("Downloads");
  expect(names).toContain("Home");
});

it("says that a folder the editor named can't be opened while its drive doesn't answer", async () => {
  stopsAnswering();
  const search = requestedMedia(workspace.ctx).find({} as Task, { folder: system, terms: ["drone"] }, new AbortController().signal, () => {});
  const refused = expect(search).rejects.toMatchObject({ code: "folder_unavailable" });
  await vi.advanceTimersByTimeAsync(10_000);
  await refused;
});

it("saves and hands out exports in the home folder while the drive with the system's Videos folder doesn't answer", async () => {
  const { ctx } = workspace;
  const project = ctx.repos.projects.insert(createProject("Interview")).id, peer = randomUUID();
  ctx.paths.ensureProject(project);
  const finished = (name: string) => {
    const renderId = `rnd_${randomUUID()}`, owner = randomUUID();
    writeFileSync(join(ctx.paths.renders(project), `${renderId}.mp4`), name);
    ctx.repos.renders.put({
      id: renderId, projectId: project, version: "v1", kind: "full", quality: "delivery", key: renderId, range: null, state: "done", progress: 1,
      path: `${renderId}.mp4`, export: { owner, name, ticket: 0, onHost: true, deviceId: peer }, createdAt: new Date().toISOString(),
    });
    return { renderId, owner };
  };
  const save = (request: { renderId: string; owner: string }) => saveOnDevice(ctx, peer, request);
  const getFile = async ({ owner }: { owner: string }) => (await downloadHostExport(ctx, peer, owner, new Request("http://localhost/"))).text();
  const inHome = (name: string) => join(home, "Scarlet Exports", name), inSystem = (name: string) => join(system, "Scarlet Exports", name);

  // Saved before the desktop app told Scarlet where Videos is.
  const { env } = ctx.options, earlier = finished("Earlier.mp4");
  ctx.options.env = { HOME: env!.HOME };
  expect((await save(earlier)).path).toBe(inHome("Earlier.mp4"));
  ctx.options.env = env;
  stopsAnswering();

  const file = getFile(earlier);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(await file).toBe("Earlier.mp4");
  const during = finished("During.mp4");
  expect((await save(during)).path).toBe(inHome("During.mp4"));

  await answersAgain();
  const after = finished("After.mp4");
  expect((await save(after)).path).toBe(inSystem("After.mp4"));
  expect(await getFile(during)).toBe("During.mp4");

  // A drive that was only asleep is waited for.
  stopsAnswering();
  const woken = getFile(after);
  await vi.advanceTimersByTimeAsync(5_000);
  drive.back.resolve();
  expect(await woken).toBe("After.mp4");
  expect([home, system].map(folder => readdirSync(join(folder, "Scarlet Exports")).sort())).toEqual([["During.mp4", "Earlier.mp4"], ["After.mp4"]]);
});
