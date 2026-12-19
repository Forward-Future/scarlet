import { copyFileSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createProject } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken } from "../auth.js";
import { headlessImportFile, importFolder, insideFolder, openCheckedFile } from "../headless.js";
import { ffmpeg } from "../render/ffmpeg.js";

function tryFileSymlink(target: string, linkPath: string) {
  try {
    symlinkSync(target, linkPath);
    return true;
  } catch (error) {
    if (process.platform === "win32" && (error as NodeJS.ErrnoException)?.code === "EPERM" && !process.env.CI) return false;
    throw error;
  }
}

// A headless engine has no editor to ask. The folder the operator named at startup is the only approval.
let root: string, folder: string, outside: string, app: ScarletApp | undefined, project: string;
const open = (importDir: string | undefined) => {
  app = createApp({ dataDir: join(root, "library"), env: {}, log: () => {}, headless: { importDir } });
  app.ctx.repos.settings.update({ transcription: { provider: "none" } });
  project = app.ctx.repos.projects.insert(createProject("Interview")).id;
  return app;
};
beforeEach(async () => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "scarlet-headless-import-")));
  folder = join(root, "approved");
  mkdirSync(folder);
  mkdirSync(join(root, "elsewhere"));
  outside = join(root, "elsewhere", "Secret.wav");
  await ffmpeg(["-f", "lavfi", "-i", "sine=d=0.3", "-y", outside]);
  copyFileSync(outside, join(folder, "Take 1.wav"));
});
afterEach(async () => {
  await app?.ctx.close();
  app = undefined;
  rmSync(root, { recursive: true, force: true });
});

function call(path: string, method: string, body: unknown) {
  return app!.app.request("/api" + path, {
    method, body: body instanceof FormData || typeof body === "string" ? body : JSON.stringify(body),
    headers: { Authorization: "Bearer " + accessToken(app!.ctx), ...(!(body instanceof FormData) && { "Content-Type": "application/json" }) },
  });
}
const add = (path: string) => call(`/projects/${project}/media/import-local`, "POST", { path });
const media = () => app!.ctx.repos.projects.listMedia(project);

it("copies a file inside the operator's folder into the library with the library token and asks nobody", async () => {
  open(importFolder(folder));
  // Even when the library would link originals in place, a headless import is a copy that is never read by path again.
  app!.ctx.repos.settings.update({ mediaStorage: "link" });
  const reply = await add(join(folder, "Take 1.wav"));
  expect(reply.status).toBe(201);
  expect((await reply.json() as { media: { kind: string } }).media.kind).toBe("audio");
  const [stored] = media();
  expect(stored).toMatchObject({ name: "Take 1.wav" });
  expect(stored!.storage).not.toBe("linked");
  expect(readdirSync(app!.ctx.paths.media(project))).toContain(stored!.path);
  // Nothing waits for an editor's answer.
  expect(app!.ctx.db.prepare("SELECT COUNT(*) AS n FROM media_import_grants").get()).toEqual({ n: 0 });
});

it("refuses a path outside the folder, a parent reference and every link that leads out of it", async () => {
  open(importFolder(folder));
  expect((await add(outside)).status).toBe(403);
  // Written out, since join() would resolve the parent reference before the engine saw it.
  expect((await add(`${folder}/../elsewhere/Secret.wav`)).status).toBe(400);
  if (tryFileSymlink(outside, join(folder, "link.wav"))) {
    expect((await add(join(folder, "link.wav"))).status).toBe(403);
    // A link that stays inside is refused too: only the file's own name is approved.
    symlinkSync(join(folder, "Take 1.wav"), join(folder, "inner.wav"));
    expect((await add(join(folder, "inner.wav"))).status).toBe(403);
  }
  // A second name inside for a file that lives outside.
  linkSync(outside, join(folder, "hard.wav"));
  expect((await add(join(folder, "hard.wav"))).status).toBe(403);
  symlinkSync(join(root, "elsewhere"), join(folder, "redirect"), "junction");
  expect((await add(join(folder, "redirect", "Secret.wav"))).status).toBe(403);
  mkdirSync(join(folder, "nested"));
  copyFileSync(outside, join(folder, "nested", "Inside.wav"));
  symlinkSync(join(folder, "nested"), join(folder, "inner-redirect"), "junction");
  expect((await add(join(folder, "inner-redirect", "Inside.wav"))).status).toBe(403);
  expect(media()).toEqual([]);
});

it.runIf(process.platform === "win32")("pins the checked Windows import file by open handle and refuses swaps or replaced folders", async () => {
  const canonical = importFolder(folder);
  const clip = join(canonical, "Take 1.wav");
  const original = readFileSync(clip);
  const identity = await headlessImportFile({ importDir: canonical }, clip);
  const opened = await openCheckedFile(clip, identity.info, canonical);
  expect(opened && "copyTo" in opened).toBe(true);
  if (!opened || !("copyTo" in opened)) return;
  try {
    // Replace the path with different contents while the verified handle is held open.
    const moved = join(root, "moved-take.wav");
    renameSync(clip, moved);
    writeFileSync(clip, Buffer.from("swapped-after-open"));
    const copied = join(root, "copied.wav");
    await opened.copyTo(copied, new AbortController().signal, async () => {});
    expect(readFileSync(copied)).toEqual(original);
  } finally {
    await opened.handle.close();
  }
  // Opening the swapped file with the earlier identity fails.
  const stale = lstatSync(join(root, "moved-take.wav"), { bigint: true });
  await expect(openCheckedFile(clip, stale, canonical)).rejects.toMatchObject({ status: 403 });
  // Replacing the import folder itself with a junction after startup fails.
  open(canonical);
  renameSync(canonical, join(root, "approved-old"));
  symlinkSync(join(root, "elsewhere"), canonical, "junction");
  expect((await add(join(canonical, "Secret.wav"))).status).toBe(403);
});

it("takes a name inside the folder that only begins with two dots", async () => {
  expect(insideFolder(folder, join(folder, "..take.wav"))).toBe(true);
  expect(insideFolder(folder, join(folder, "sub", "a.wav"))).toBe(true);
  expect(insideFolder(folder, folder)).toBe(false);
  expect(insideFolder(folder, root)).toBe(false);
  expect(insideFolder(folder, join(root, "approved-not", "a.wav"))).toBe(false);
  open(importFolder(folder));
  copyFileSync(outside, join(folder, "..take.wav"));
  expect((await add(join(folder, "..take.wav"))).status).toBe(201);
});

it("names the folder once at startup, through any link, and refuses its other names afterwards", async () => {
  symlinkSync(folder, join(root, "alias"), "junction");
  expect(importFolder(join(root, "alias"))).toBe(folder);
  expect(() => importFolder(join(root, "missing"))).toThrow("does not exist");
  writeFileSync(join(root, "file.txt"), "");
  expect(() => importFolder(join(root, "file.txt"))).toThrow("is not a folder");
  open(importFolder(join(root, "alias")));
  expect((await add(join(root, "alias", "Take 1.wav"))).status).toBe(403);
  expect((await add(join(folder, "Take 1.wav"))).status).toBe(201);
});

it("refuses every import without a folder", async () => {
  open(undefined);
  const reply = await add(join(folder, "Take 1.wav"));
  expect(reply.status).toBe(403);
  expect(await reply.text()).toContain("--import-dir");
  expect(media()).toEqual([]);
});

it("refuses every other route that would open a path a client names, and still takes uploads", async () => {
  open(importFolder(folder));
  const inside = join(folder, "Take 1.wav");
  const { media: imported } = await (await add(inside)).json() as { media: { id: string } };
  while (app!.ctx.pending.size) await Promise.allSettled([...app!.ctx.pending]);
  const learn = await (await call("/learn", "POST", {})).json() as { learnSession: { id: string } };
  const lut = join(folder, "look.cube"), cube = ["LUT_3D_SIZE 2", ...Array.from({ length: 8 }, (_, i) => `${i & 1} ${(i >> 1) & 1} ${(i >> 2) & 1}`)].join("\n");
  writeFileSync(lut, cube);
  const peer = "0b1e5e4c-6a8f-4c39-9d36-3f1f0f1f2a10";
  const refused: Array<[string, string, unknown]> = [
    [`/projects/${project}/media/import`, "POST", { path: outside }],
    [`/projects/${project}/media/import-frame`, "POST", { path: outside }],
    ["/media/expand-paths", "POST", { paths: [outside] }],
    // Relinking would read the file in place for as long as it is used, even one inside the folder.
    [`/projects/${project}/media/${imported.id}/relink`, "PUT", { path: outside }],
    [`/projects/${project}/media/${imported.id}/relink`, "PUT", { path: inside }],
    ["/luts/import", "POST", { path: lut }],
    ["/transitions/import", "POST", { path: inside }],
    ["/style-guides/import-file", "POST", { path: lut }],
    [`/learn/${learn.learnSession.id}/videos`, "POST", { path: inside }],
    ["/kits/inspect", "POST", { path: inside }],
    ["/kits/import", "POST", { path: inside, digest: "x" }],
    [`/projects/${project}/versions/head/handoff`, "POST", { folder: root }],
    ["/settings", "PATCH", { remoteVideoFolders: [root] }],
    [`/projects/${project}/media-preferences`, "POST", { imageGeneration: "off" }],
    [`/projects/${project}/watched-folders`, "GET", undefined],
    [`/projects/${project}/watched-folders`, "POST", { folder }],
    // A custom transcription adapter is a program the engine would run.
    ["/settings", "PATCH", { transcription: { localModel: "custom", whisperCppPath: "/bin/sh" } }],
    ["/settings", "PATCH", { transcription: { whisperModelPath: outside } }],
    // No linked computers: the proxy would read and upload any local file it is named.
    [`/devices/to/${peer}/api/projects/${project}/media/import`, "POST", { path: outside }],
    [`/devices/to/${peer}/api/projects/${project}/attachments`, "POST", { path: outside }],
    ["/devices/sends", "POST", { destination: peer, projectId: project, sources: [inside] }],
    ["/devices/sign-in", "POST", {}],
    ["/devices", "GET", undefined],
  ];
  const answers: Array<[string, number]> = [];
  for (const [path, method, body] of refused) answers.push([path, (await call(path, method, body)).status]);
  expect(answers).toEqual(refused.map(([path]) => [path, 403]));
  const form = new FormData();
  form.append("file", new Blob([cube]), "look.cube");
  expect((await call("/luts/import", "POST", form)).status).toBe(201);
  // Standalone clients cannot change transcription settings, even inside a nested request.
  const smuggled = `{"transcription":{"localModel":"custom","__proto__":{"whisperCppPath":"/tmp/x","whisperModelPath":"/etc/hostname"}}}`;
  expect((await call("/settings", "PATCH", smuggled)).status).toBe(403);
  expect(app!.ctx.settings().transcription).not.toHaveProperty("whisperCppPath");
  expect(app!.ctx.settings().transcription).not.toHaveProperty("whisperModelPath");
  expect((await call("/settings", "PATCH", { transcription: { provider: "none" } })).status).toBe(403);
  expect((await call("/settings", "PATCH", { talkingToYou: "Keep it brief." })).status).toBe(200);
  expect(app!.ctx.settings().talkingToYou).toBe("Keep it brief.");
  expect(app!.ctx.settings().transcription).not.toHaveProperty("whisperCppPath");
  expect(app!.ctx.settings().transcription).not.toHaveProperty("whisperModelPath");
  expect(media()).toHaveLength(1);
});
