import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { fileInDirectory, fileInDirectoryAsync, isLinkedMedia, mediaFilePath, resolveMediaFile, resolveMediaFileAsync } from "./assetPath.js";

// Keep both the raw temp path (which can carry a Windows 8.3 short name like RUNNER~1) and its native realpath so
// tests prove sync and async lookups canonicalize identically.
const rawRoot = mkdtempSync(join(tmpdir(), "scarlet-asset-"));
const root = realpathSync.native(rawRoot);
const rawMedia = join(rawRoot, "media");
const media = join(root, "media");
mkdirSync(join(media, "folder"), { recursive: true });
writeFileSync(join(media, "clip.mp4"), "x");
writeFileSync(join(root, "outside.mp4"), "x");
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("fileInDirectory", () => {
  // The engine's request handlers use the one that doesn't block. Both must answer the same.
  it.each(["clip.mp4", "../outside.mp4", "missing.mp4", "folder", "", join(root, "outside.mp4")])("answers the same with and without blocking for %j", async name => {
    expect(await fileInDirectoryAsync(media, name)).toBe(fileInDirectory(media, name));
    expect(await fileInDirectoryAsync(rawMedia, name)).toBe(fileInDirectory(rawMedia, name));
  });

  it("returns a file inside the directory and nothing for a path that leaves it", async () => {
    expect(await fileInDirectoryAsync(media, "clip.mp4")).toMatch(/clip\.mp4$/);
    expect(await fileInDirectoryAsync(media, "../outside.mp4")).toBeUndefined();
    expect(await fileInDirectoryAsync(media, "folder")).toBeUndefined();
    expect(await fileInDirectoryAsync(media, "missing.mp4")).toBeUndefined();
  });
});

describe("resolveMediaFile", () => {
  const outside = join(root, "outside.mp4");

  it("allows linked absolute files while still confining library assets to mediaRoot", async () => {
    expect(isLinkedMedia({ storage: "linked" })).toBe(true);
    expect(isLinkedMedia({ storage: "library" })).toBe(false);
    expect(isLinkedMedia({})).toBe(false);

    expect(mediaFilePath(media, { path: "clip.mp4" })).toBe(join(media, "clip.mp4"));
    expect(mediaFilePath(media, { path: outside, storage: "linked" })).toBe(outside);

    expect(resolveMediaFile(media, { path: "clip.mp4" })).toBe(join(media, "clip.mp4"));
    expect(await resolveMediaFileAsync(media, { path: "clip.mp4" })).toBe(join(media, "clip.mp4"));

    // Library assets (storage omitted or "library") must never resolve outside mediaRoot, even if given an absolute path.
    expect(resolveMediaFile(media, { path: outside })).toBeUndefined();
    expect(await resolveMediaFileAsync(media, { path: outside })).toBeUndefined();
    expect(resolveMediaFile(media, { path: "../outside.mp4", storage: "library" })).toBeUndefined();

    // Linked assets resolve an existing regular absolute file outside mediaRoot.
    const rawOutside = join(rawRoot, "outside.mp4");
    expect(resolveMediaFile(media, { path: outside, storage: "linked" })).toBe(outside);
    expect(await resolveMediaFileAsync(media, { path: outside, storage: "linked" })).toBe(outside);
    expect(resolveMediaFile(rawMedia, { path: rawOutside, storage: "linked" })).toBe(outside);
    expect(await resolveMediaFileAsync(rawMedia, { path: rawOutside, storage: "linked" })).toBe(outside);

    // Linked assets reject relative paths, directories, missing files, and NUL bytes.
    for (const bad of ["../outside.mp4", "clip.mp4", join(media, "folder"), join(root, "gone.mp4"), `${outside}\0`]) {
      expect(resolveMediaFile(media, { path: bad, storage: "linked" })).toBeUndefined();
      expect(await resolveMediaFileAsync(media, { path: bad, storage: "linked" })).toBeUndefined();
    }
  });
});
