import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { approveImmichMount, reuseImmichMount, suggestImmichMounts } from "./immichMounts.js";
import { resolveImmichOriginal } from "./immichOriginal.js";

const content = "the selected original";
const checksum = createHash("sha1").update(content).digest("base64");
const video = (originalPath: string) => ({ originalPath, checksum });
const table = (text: string, platform: "darwin" | "linux" = "darwin") => async () => ({ text, platform });
const drive = (root: string, share = "Footage") => "//sample:secret@files.test/" + share + " on " + root + " (smbfs, nodev)";
const clip = video("/external/Footage/Day 1/camera.MOV");

// Synthetic POSIX mount tables only. No test enumerates the computer's actual drives.
describe.skipIf(process.platform === "win32")("suggesting a mounted Immich original", () => {
  let base: string, library: string, root: string;
  beforeEach(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), "scarlet-mounts-")));
    library = join(base, "private");
    root = join(base, "Test Drive");
    await mkdir(library);
  });
  afterEach(() => rm(base, { recursive: true, force: true }));

  it("suggests a drive from metadata alone and exposes only a local label, count and opaque id", async () => {
    // The local path does not even exist until after confirmation.
    const read = table(drive(root));
    const [mount] = await suggestImmichMounts([clip], library, read);
    expect(JSON.parse(JSON.stringify(mount))).toEqual({ id: expect.any(String), label: "Test Drive", count: 1 });
    await expect(approveImmichMount(mount!, library, read)).rejects.toMatchObject({ status: 400 });
    const error = async (): Promise<never> => { throw new Error(drive(root)); };
    await expect(suggestImmichMounts([clip], library, error)).resolves.toEqual([]);
    await expect(approveImmichMount(mount!, library, error)).rejects.toThrow(/^Network drives changed/);
  });

  it("preserves every directory after the share, irrespective of matching basenames", async () => {
    const read = table(drive(root));
    const other = video("/external/Footage/Day 2/camera.MOV");
    const [mount] = await suggestImmichMounts([clip, other], library, read);
    expect(mount?.count).toBe(2);
    await mkdir(join(root, "Day 1"), { recursive: true });
    const selected = join(root, "Day 1", "camera.MOV");
    await writeFile(selected, content);
    await writeFile(join(root, "camera.MOV"), content);
    const folder = await approveImmichMount(mount!, library, read);
    const signal = new AbortController().signal;
    expect(await resolveImmichOriginal(folder, clip, signal)).toHaveProperty("path", selected);
    expect(await resolveImmichOriginal(folder, other)).toHaveProperty("reason");
    await mkdir(join(root, "Day 2"));
    await writeFile(join(root, "Day 2", "camera.MOV"), "different");
    expect(await resolveImmichOriginal(folder, other)).toHaveProperty("path", join(root, "Day 2", "camera.MOV"));
    expect(await resolveImmichOriginal(folder, other, signal)).toHaveProperty("reason", expect.stringMatching(/match/));
  });

  it.each(["/data/library", "upload/upload"])("maps only Immich's original media trees under %s", async prefix => {
    const read = table(drive(root, "Immich"));
    const selected = video(prefix + "/owner/trip.mp4");
    const outside = video(prefix.replace(/\/[^/]+$/, "") + "/backups/trip.mp4");
    const [mount] = await suggestImmichMounts([selected, outside], library, read);
    expect(mount?.count).toBe(1);
    const dir = join(root, prefix.split("/").at(-1)!, "owner");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "trip.mp4"), content);
    const folder = await approveImmichMount(mount!, library, read);
    expect(await resolveImmichOriginal(folder, selected)).toHaveProperty("path", join(dir, "trip.mp4"));
    expect(await resolveImmichOriginal(folder, outside)).toHaveProperty("reason");
  });

  it("understands macOS NFS, escaped SMB names and Linux network mountinfo, ignoring local filesystems", async () => {
    const original = video("/data/Trip Videos/day/clip.mp4");
    const linux = "42 11 0:27 / " + root.replaceAll(" ", "\\040") + " rw - ";
    for (const read of [
      table("files.test:/exports/Trip Videos on " + root + " (nfs, nodev)"),
      table(drive(root, "Trip%20Videos")),
      table(linux + "cifs //files.test/Trip\\040Videos rw,username=secret", "linux"),
      table(linux + "nfs4 files.test:/exports/Trip\\040Videos rw", "linux"),
    ]) {
      const [mount] = await suggestImmichMounts([original], library, read);
      expect(mount?.label).toBe("Test Drive");
    }
    for (const read of [
      table(drive(root).replace("smbfs", "apfs")),
      table(linux + "ext4 //files.test/Footage rw", "linux"),
      table(linux.replace(" / ", " /subdir ") + "cifs //files.test/Footage rw", "linux"),
      table(drive(root, "%2Fetc")), table(drive(root, "%zz")), table(drive(root + "/../escape")),
    ]) expect(await suggestImmichMounts([clip], library, read)).toEqual([]);
  });

  it("skips missing metadata, malformed paths, repeated segments and ambiguous drives", async () => {
    const videos = ["camera.MOV", "/data/Footage-old/camera.MOV", "/data/../Footage/a.mp4", "/Footage/../a.mp4",
      "/Footage/Footage/a.mp4", "/Footage//a.mp4", "/Footage/.private/a.mp4", "/Footage/a.jpg", "/Footage/a\\b.mp4",
    ].map(video);
    expect(await suggestImmichMounts([...videos, {}, { originalPath: clip.originalPath }], library, table(drive(root)))).toEqual([]);
    expect(await suggestImmichMounts([clip], library, table(drive(root) + "\n" + drive(root + "-2")))).toEqual([]);
    const read = table(drive(root) + "\n" + drive(root + "-2", "Day 1"));
    const [mount] = await suggestImmichMounts([clip, video("/external/Footage/Day 2/camera.MOV")], library, read);
    expect(mount?.count).toBe(1);
    await mkdir(join(root, "Day 1"), { recursive: true });
    await writeFile(join(root, "Day 1", "camera.MOV"), content);
    // An ambiguous clip cannot ride along on an approved sibling's prefix.
    const folder = await approveImmichMount(mount!, library, read);
    expect(await resolveImmichOriginal(folder, clip)).toHaveProperty("reason");
  });

  it("never offers a label that could stand for two volumes or two different server prefixes", async () => {
    const sameLabel = table(drive(root) + "\n" + drive(join(base, "other", "Test Drive"), "Archive"));
    expect(await suggestImmichMounts([clip], library, sameLabel)).toEqual([]);
    const unrelated = video("/other/Footage/Day 1/camera.MOV");
    expect(await suggestImmichMounts([clip, unrelated], library, table(drive(root)))).toEqual([]);
  });

  it("excludes Scarlet's library and rechecks its canonical path before approving a drive", async () => {
    for (const path of [base, library, join(library, "clips")]) {
      expect(await suggestImmichMounts([clip], library, table(drive(path)))).toEqual([]);
    }
    const read = table(drive(root));
    await mkdir(root);
    const link = join(base, "redirect");
    await symlink(root, link);
    const [mount] = await suggestImmichMounts([clip], link, read);
    await expect(approveImmichMount(mount!, link, read)).rejects.toThrow(/library/);
  });

  it("carries approval across albums only on the same share, server prefix and mounted directory", async () => {
    const read = table(drive(root));
    await mkdir(root);
    const [mount] = await suggestImmichMounts([clip], library, read);
    const folder = await approveImmichMount(mount!, library, read);
    const other = video("/external/Footage/Day 2/camera.MOV");
    const [next] = await suggestImmichMounts([other], library, read);
    const reused = await reuseImmichMount(folder, next!, library, read);
    expect(reused?.mount?.paths).toEqual(new Set([other.originalPath]));
    const [different] = await suggestImmichMounts([video("/other/Footage/camera.MOV")], library, read);
    expect(await reuseImmichMount(folder, different!, library, read)).toBeUndefined();
    const swapped = table(drive(root).replace("files.test", "other.test"));
    await expect(approveImmichMount(mount!, library, swapped)).rejects.toThrow(/changed/);
    const [replacement] = await suggestImmichMounts([clip], library, swapped);
    expect(await reuseImmichMount(folder, replacement!, library, swapped)).toBeUndefined();
    await rename(root, join(base, "old"));
    await mkdir(root);
    expect(await reuseImmichMount(folder, next!, library, read)).toBeUndefined();
  });
});
