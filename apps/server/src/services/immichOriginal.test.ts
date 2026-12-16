import { createHash } from "node:crypto";
import { link, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { approveImmichFolder, resolveImmichOriginal, type ImmichFolder } from "./immichOriginal.js";

const content = Buffer.alloc(1024 * 1024 + 17, 7);
const checksum = createHash("sha1").update(content).digest("base64");
const video = { originalPath: "/data/library/trip/camera.MOV", checksum };
let base: string, root: string, file: string;
let folder: ImmichFolder;

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "scarlet-immich-")));
  root = join(base, "nas");
  await mkdir(join(root, "trip"), { recursive: true });
  file = join(root, "trip", "camera.MOV");
  await writeFile(file, content);
  folder = await approveImmichFolder(root, "/data/library/");
});
afterEach(() => rm(base, { recursive: true, force: true }));

it("maps only the exact relative path and returns Scarlet's fingerprint from the verification read", async () => {
  const relative = await approveImmichFolder(root, "upload/library");
  const clip = { ...video, originalPath: "upload/library/trip/camera.MOV" };
  const { size, mtimeMs, ctimeMs } = await stat(file);
  const stamp = { size, mtimeMs, ctimeMs };
  expect(await resolveImmichOriginal(relative, clip)).toEqual({ path: file, stamp });
  const result = await resolveImmichOriginal(relative, clip, new AbortController().signal);
  expect(result).toMatchObject({ path: file, stamp, hash: createHash("sha256").update(content).digest("hex") });
  expect((await readFile(file)).equals(content)).toBe(true);
});

it("checks content only on import and never substitutes another file with the same name", async () => {
  await writeFile(join(root, "camera.MOV"), content);
  await writeFile(file, Buffer.alloc(content.length, 8));
  expect(await resolveImmichOriginal(folder, video)).toMatchObject({ path: file });
  expect(await resolveImmichOriginal(folder, video, new AbortController().signal)).toEqual({ reason: expect.stringMatching(/match/) });
  await rename(file, join(root, "other.MOV"));
  expect(await resolveImmichOriginal(folder, video)).toEqual({ reason: expect.stringMatching(/mounted/) });
});

it("rejects broad and ambiguous folder mappings", async () => {
  for (const prefix of ["", "/", "//server", "/data//library", "data/../library", "C:\\library"]) {
    await expect(approveImmichFolder(root, prefix)).rejects.toMatchObject({ code: "invalid_immich_folder" });
  }
  for (const local of [parse(base).root, "relative", file, join(base, "missing")]) {
    await expect(approveImmichFolder(local, "upload")).rejects.toMatchObject({ status: 400 });
  }
});

it("skips missing metadata, unsupported files and paths that could escape the folder without revealing paths", async () => {
  const invalid = ["../camera.MOV", "trip/../../camera.MOV", "x/../trip/camera.MOV", "trip//camera.MOV",
    "trip\\camera.MOV", "trip/camera.MOV:fork.MOV", "trip/camera.MOV\0", ".hidden/private.mp4", "trip/picture.jpg"];
  for (const clip of [
    {}, { originalPath: video.originalPath }, { ...video, checksum: "bad" },
    { ...video, originalPath: "/data/library-backup/trip/camera.MOV" },
    ...invalid.map(name => ({ originalPath: "/data/library/" + name, checksum })),
  ]) {
    const result = await resolveImmichOriginal(folder, clip);
    expect(result).toEqual({ reason: expect.any(String) });
    expect(JSON.stringify(result)).not.toMatch(/camera|library|trip|private|scarlet-immich-/i);
  }
});

it("rejects swapped folders, even with an identical original at the same path", async () => {
  await rename(root, join(base, "moved"));
  await mkdir(join(root, "trip"), { recursive: true });
  await writeFile(file, content);
  expect(await resolveImmichOriginal(folder, video)).toEqual({ reason: expect.stringMatching(/folder changed/) });
  const replacement = await approveImmichFolder(root, "/data/library");
  expect(await resolveImmichOriginal({ ...replacement, dev: folder.dev + 1n }, video)).toHaveProperty("reason");
  expect(await resolveImmichOriginal(replacement, video)).toHaveProperty("path", file);
});

it.skipIf(process.platform === "win32")("refuses symlinked directories, symlink files and hard links", async () => {
  const outside = join(base, "outside");
  const target = join(outside, "camera.MOV");
  await rename(join(root, "trip"), outside);
  await symlink(outside, join(root, "trip"));
  await expect(approveImmichFolder(join(root, "trip"), "data")).rejects.toMatchObject({ status: 400 });
  expect(await resolveImmichOriginal(folder, video)).toHaveProperty("reason");
  await rm(join(root, "trip"));
  await mkdir(join(root, "trip"));
  await symlink(target, file);
  expect(await resolveImmichOriginal(folder, video)).toHaveProperty("reason");
  await rm(file);
  await link(target, file);
  expect(await resolveImmichOriginal(folder, video)).toHaveProperty("reason");
});

it("rechecks the exact linked path and file identity around the media probe", async () => {
  const result = await resolveImmichOriginal(folder, video, new AbortController().signal);
  if ("reason" in result) throw new Error(result.reason);
  await result.verify(file);
  await expect(result.verify()).rejects.toThrow(/changed/);
  await expect(result.verify(join(root, "different.MOV"))).rejects.toThrow(/changed/);
  await rename(file, join(root, "moved.MOV"));
  await writeFile(file, content);
  await expect(result.verify(file)).rejects.toThrow(/changed/);
});

it("respects revocation before hashing and before linking", async () => {
  const controller = new AbortController();
  const result = await resolveImmichOriginal(folder, video, controller.signal);
  if ("reason" in result) throw new Error(result.reason);
  controller.abort();
  await expect(result.verify(file)).rejects.toMatchObject({ name: "AbortError" });
  await expect(resolveImmichOriginal(folder, video, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
});
