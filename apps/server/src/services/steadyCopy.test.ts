import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import { cloneOrSteadyCopy, steadyCopy, tryCloneFile } from "./steadyCopy.js";

const dir = mkdtempSync(join(tmpdir(), "scarlet-copy-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const digest = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");

it("copies a file byte for byte in chunks, flushing as it goes, and keeps its times", async () => {
  const source = join(dir, "recording.mp4"), destination = join(dir, "copy.mp4");
  // Not a whole number of chunks, and several flushes, with the sizes scaled down.
  writeFileSync(source, randomBytes(1_000_003));
  // A time with a fraction finer than a millisecond, as a recorder leaves.
  const recorded = Date.parse("2026-10-27T10:39:35Z") / 1000 + 0.2354752;
  utimesSync(source, recorded, recorded);
  await steadyCopy(source, destination, undefined, { chunk: 64 * 1024, flushEvery: 256 * 1024 });
  expect(statSync(destination).size).toBe(1_000_003);
  expect(digest(destination)).toBe(digest(source));
  const apart = statSync(destination, { bigint: true }).mtimeNs - statSync(source, { bigint: true }).mtimeNs;
  // Within a microsecond: some file systems and Node builds keep a file's time no finer than that.
  expect(Number(apart < 0n ? -apart : apart)).toBeLessThanOrEqual(1000);
});

it("stops when the import is cancelled", async () => {
  const source = join(dir, "long.mp4"), destination = join(dir, "stopped.mp4");
  writeFileSync(source, randomBytes(400_000));
  const cancel = new AbortController();
  cancel.abort(new Error("cancelled"));
  await expect(steadyCopy(source, destination, cancel.signal, { chunk: 64 * 1024 })).rejects.toThrow("cancelled");
});

it("copies a large file steadily where the disk can't clone it, and clones it where it can", async () => {
  const source = join(dir, "camera.mp4");
  writeFileSync(source, randomBytes(300_000));
  const refused: string[] = [];
  await cloneOrSteadyCopy(source, join(dir, "steady.mp4"), undefined, { smallBytes: 1000, clone: async (_from, to) => (refused.push(to), false) });
  expect(refused).toEqual([join(dir, "steady.mp4")]);
  expect(digest(join(dir, "steady.mp4"))).toBe(digest(source));
  // The platform's own clone, or a steady copy when this disk has none.
  await cloneOrSteadyCopy(source, join(dir, "cloned.mp4"), undefined, { smallBytes: 1000 });
  expect(digest(join(dir, "cloned.mp4"))).toBe(digest(source));
  // A small file is copied as it is.
  await cloneOrSteadyCopy(source, join(dir, "small.mp4"));
  expect(digest(join(dir, "small.mp4"))).toBe(digest(source));
});

it("leaves nothing behind when a copy stops part-way", async () => {
  const source = join(dir, "stopping.mp4"), destination = join(dir, "partial.mp4");
  writeFileSync(source, randomBytes(300_000));
  const cancel = new AbortController();
  await expect(cloneOrSteadyCopy(source, destination, cancel.signal, { smallBytes: 1000, clone: async () => {
    writeFileSync(destination, "part");
    cancel.abort(new Error("cancelled"));
    return false;
  } })).rejects.toThrow("cancelled");
  expect(existsSync(destination)).toBe(false);
});

it("checks only the bytes still to copy after each flush and removes a partial file when space falls", async () => {
  const source = join(dir, "original.mp4"), destination = join(dir, "guarded.mp4");
  writeFileSync(source, randomBytes(23));
  const checks: number[] = [];
  let low = true;
  const copy = () => cloneOrSteadyCopy(source, destination, undefined, {
    smallBytes: 1, clone: async () => false, chunk: 4, flushEvery: 8,
    checkSpace: async remaining => {
      checks.push(remaining);
      if (low && remaining === 15) {
        expect(statSync(destination).size).toBe(8);
        throw Error("insufficient space");
      }
    },
  });
  await expect(copy()).rejects.toThrow("insufficient space");
  expect(checks).toEqual([23, 15]);
  expect(existsSync(destination)).toBe(false);
  expect(statSync(source).size).toBe(23);
  low = false;
  await copy();
  expect(checks).toEqual([23, 15, 23, 15, 7]);
  expect(digest(destination)).toBe(digest(source));
});

it("does not require room for a physical copy when the drive can clone it", async () => {
  const source = join(dir, "shared.mp4"), destination = join(dir, "clone.mp4");
  writeFileSync(source, "source");
  await cloneOrSteadyCopy(source, destination, undefined, {
    smallBytes: 1,
    clone: async (_source, target) => { writeFileSync(target, "cloned"); return true; },
    checkSpace: async () => { throw Error("insufficient space"); },
  });
  expect(readFileSync(destination, "utf8")).toBe("cloned");
});

it("tryCloneFile clones when supported or returns false without leaving a partial file", async () => {
  const source = join(dir, "clone-src.mp4"), destination = join(dir, "clone-dst.mp4");
  writeFileSync(source, randomBytes(64_000));
  const cloned = await tryCloneFile(source, destination);
  if (cloned) {
    expect(digest(destination)).toBe(digest(source));
  } else {
    expect(existsSync(destination)).toBe(false);
  }
  await expect(tryCloneFile(join(dir, "does-not-exist.mp4"), join(dir, "never.mp4"))).rejects.toMatchObject({ code: "ENOENT" });
});
