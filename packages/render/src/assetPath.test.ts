import fs, { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { fileInDirectory, fileInDirectoryAsync, isLinkedMedia, mediaFilePath, resolveMediaFile, resolveMediaFileAsync } from "./assetPath.js";

// The temporary folder in its full spelling: on Windows it can be given with a short name (RUNNER~1), which one
// lookup expands and the other leaves.
const root = realpathSync.native(mkdtempSync(join(tmpdir(), "scarlet-asset-")));
const media = join(root, "media");
mkdirSync(join(media, "folder"), { recursive: true });
writeFileSync(join(media, "clip.mp4"), "x");
writeFileSync(join(root, "outside.mp4"), "x");
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("fileInDirectory", () => {
  // The engine's request handlers use the one that doesn't block. Both must answer the same.
  it.each(["clip.mp4", "../outside.mp4", "missing.mp4", "folder", "", join(root, "outside.mp4")])("answers the same with and without blocking for %j", async name => {
    expect(await fileInDirectoryAsync(media, name)).toBe(fileInDirectory(media, name));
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
  const linked = { path: outside, storage: "linked" } as const;
  afterEach(() => { vi.restoreAllMocks(); });

  it("checks the same link again when its drive temporarily refuses the file check", async () => {
    const denied = Object.assign(new Error("temporarily denied"), { code: "EPERM" });
    vi.spyOn(fs.promises, "stat").mockRejectedValueOnce(denied);
    expect(await resolveMediaFileAsync(media, linked)).toBe(outside);
    vi.spyOn(fs, "statSync").mockImplementationOnce(() => { throw denied; });
    expect(resolveMediaFile(media, linked)).toBe(outside);
  });

  it("stops after a second busy response and never guesses a substitute for an unavailable link", async () => {
    const busy = Object.assign(new Error("busy"), { code: "EBUSY" });
    const lookup = vi.spyOn(fs.promises, "realpath").mockRejectedValue(busy);
    expect(await resolveMediaFileAsync(media, linked)).toBeUndefined();
    expect(lookup).toHaveBeenCalledTimes(2);
    lookup.mockClear().mockRejectedValue(Object.assign(new Error("gone"), { code: "ENOENT" }));
    expect(await resolveMediaFileAsync(media, linked)).toBeUndefined();
    expect(lookup).toHaveBeenCalledTimes(1);
    lookup.mockClear();
    expect(await resolveMediaFileAsync(media, linked, undefined, { retryMissing: true })).toBeUndefined();
    expect(lookup.mock.calls.map(([path]) => path)).toEqual([outside, outside]);
  });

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
    expect(resolveMediaFile(media, { path: outside, storage: "linked" })).toBe(outside);
    expect(await resolveMediaFileAsync(media, { path: outside, storage: "linked" })).toBe(outside);

    // Linked assets reject relative paths, directories, missing files, and NUL bytes.
    for (const bad of ["../outside.mp4", "clip.mp4", join(media, "folder"), join(root, "gone.mp4"), `${outside}\0`]) {
      expect(resolveMediaFile(media, { path: bad, storage: "linked" })).toBeUndefined();
      expect(await resolveMediaFileAsync(media, { path: bad, storage: "linked" })).toBeUndefined();
    }
  });
});
