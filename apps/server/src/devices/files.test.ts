import fs, { mkdtemp, open, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { HttpError } from "../errors.js";
import { digest, hashFileOnDisk, receiveFile } from "./files.js";
import { hashFullFile } from "./incomingSends.js";

async function sparseFile(file: string, size: number) {
  const handle = await open(file, "w");
  try {
    await handle.truncate(size);
  } finally {
    await handle.close();
  }
}

it("keeps a received file that a scanner on Windows holds for a moment", async () => {
  const root = await mkdtemp(join(tmpdir(), "scarlet-received-"));
  const publish = vi.spyOn(fs, "rename").mockRejectedValueOnce(Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" }));
  syncBuiltinESMExports();
  try {
    const hash = await receiveFile(root, { name: "media/take.mov", size: 7 }, new Blob(["footage"]).stream(), new AbortController().signal);
    expect(hash).toBe(digest("footage"));
    expect(await readdir(join(root, "media"))).toEqual(["take.mov"]);
    expect(await readFile(join(root, "media", "take.mov"), "utf8")).toBe("footage");
  } finally {
    publish.mockRestore();
    syncBuiltinESMExports();
    await rm(root, { recursive: true, force: true });
  }
});

it("hashFileOnDisk rejects symlinks and preserves custom abort reasons", async () => {
  const root = await mkdtemp(join(tmpdir(), "scarlet-hash-disk-"));
  try {
    const file = join(root, "clip.mov");
    const link = join(root, "clip-link.mov");
    const large = join(root, "large.mov");
    await writeFile(file, "footage");
    await symlink(file, link);
    await sparseFile(large, 2 * 1024 ** 3);

    expect(await hashFileOnDisk(file)).toBe(digest("footage"));
    await expect(hashFileOnDisk(link)).rejects.toMatchObject({ code: "ELOOP", syscall: "open" });

    const pre = new AbortController();
    const reason = new Error("move cancelled");
    pre.abort(reason);
    await expect(hashFileOnDisk(file, pre.signal)).rejects.toBe(reason);

    const mid = new AbortController();
    const timer = setTimeout(() => mid.abort(reason), 20);
    try {
      await expect(hashFileOnDisk(large, mid.signal)).rejects.toBe(reason);
    } finally {
      clearTimeout(timer);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("hashFullFile preserves HttpError(409, transfer_missing) on abort", async () => {
  const root = await mkdtemp(join(tmpdir(), "scarlet-hash-full-"));
  try {
    const file = join(root, "staged.part");
    const large = join(root, "large.part");
    await writeFile(file, "staged-upload");
    await sparseFile(large, 2 * 1024 ** 3);

    expect(await hashFullFile(file)).toBe(digest("staged-upload"));

    const reset = new HttpError(409, "transfer_missing", "The staged transfer was reset.");
    const pre = new AbortController();
    pre.abort(reset);
    await expect(hashFullFile(file, pre.signal)).rejects.toBe(reset);

    const mid = new AbortController();
    const timer = setTimeout(() => mid.abort(reset), 20);
    try {
      await expect(hashFullFile(large, mid.signal)).rejects.toBe(reset);
    } finally {
      clearTimeout(timer);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
