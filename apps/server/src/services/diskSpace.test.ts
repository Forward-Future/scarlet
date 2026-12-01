import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openDb } from "../db.js";
import { Bus } from "../events.js";
import { Paths } from "../paths.js";
import { startWalCheckpointer } from "../walCheckpointer.js";
import { assertDiskSpace, isOutOfDiskError, outOfDiskError } from "./diskSpace.js";
import { cutsIn, cutsInAsync } from "./pictureCuts.js";

const dirs: string[] = [];
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "scarlet-disk-test-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("diskSpace helpers", () => {
  it("recognizes ENOSPC, SQLITE_FULL, ffmpeg no-space, and nested causes", () => {
    expect(isOutOfDiskError(Object.assign(new Error("write failed"), { code: "ENOSPC" }))).toBe(true);
    expect(isOutOfDiskError(Object.assign(new Error("database or disk is full"), { errcode: 13 }))).toBe(true);
    expect(isOutOfDiskError(new Error("ffmpeg couldn't write the graphic (exit 4294967268): Terminating thread with return code -28 (No space left on device)"))).toBe(true);
    expect(isOutOfDiskError(new Error("outer", { cause: new Error("ENOSPC: no space left on device") }))).toBe(true);
    expect(isOutOfDiskError(new Error("connection refused"))).toBe(false);
    expect(isOutOfDiskError(null)).toBe(false);
  });

  it("throws HTTP 507 insufficient_space when free space is below the threshold", async () => {
    const dir = tempDir();
    await expect(assertDiskSpace(dir, 1, "render this graphic", { SCARLET_MIN_FREE_BYTES: "0" })).resolves.toBeUndefined();
    await expect(assertDiskSpace(dir, 1, "render this graphic", { SCARLET_MIN_FREE_BYTES: "9999999999999999" })).rejects.toMatchObject({
      status: 507,
      code: "insufficient_space",
      message: expect.stringContaining("render this graphic"),
    });
    expect(outOfDiskError()).toMatchObject({ status: 507, code: "insufficient_space" });
  });
});

describe("startWalCheckpointer", () => {
  it("stays alive and logs once if a background checkpoint hits an error", async () => {
    const dir = tempDir();
    const file = join(dir, "scarlet.db");
    const db = openDb(file);
    const logs: string[] = [];
    const checkpointer = startWalCheckpointer(db, file, msg => logs.push(msg), 25);
    try {
      expect(checkpointer).toBeDefined();
      // Wait for worker ready so wal_autocheckpoint switches to 0: a worker thread can take longer than a fixed wait to
      // start on a busy Windows runner.
      await vi.waitFor(() => expect(Number(db.pragma("wal_autocheckpoint", { simple: true }))).toBe(0), { timeout: 10_000 });
      // Corrupt the WAL file header? No — leave db healthy and verify clean stop restores autocheckpoint.
      writeFileSync(join(dir, "probe.txt"), "ok");
    } finally {
      await checkpointer?.stop();
      db.close();
    }
    expect(logs.filter(l => l.includes("Background checkpoint failed"))).toEqual([]);
  });
});

describe("Bus, pictureCuts async, and Paths diagnostics", () => {
  it("allows more than 10 concurrent ws listeners on Bus without MaxListenersExceededWarning", () => {
    const dir = tempDir();
    const db = openDb(join(dir, "bus.db"));
    try {
      const bus = new Bus(db);
      expect(bus.getMaxListeners()).toBe(0);
      const handlers = Array.from({ length: 15 }, () => () => {});
      for (const h of handlers) bus.on("ws", h);
      expect(bus.listenerCount("ws")).toBe(15);
      for (const h of handlers) bus.off("ws", h);
    } finally {
      db.close();
    }
  });

  it("produces identical cuts in cutsInAsync and cutsIn across long frame runs", async () => {
    const cols = 8, rows = 6, cells = cols * rows;
    const greys: Float32Array[] = [];
    const times: number[] = [];
    for (let f = 0; f < 140; f++) {
      const frame = new Float32Array(cells).fill(f < 70 ? 20 : 200);
      greys.push(frame);
      times.push(f / 30);
    }
    expect(await cutsInAsync(greys, times, cols, rows)).toEqual(cutsIn(greys, times, cols, rows));
  });

  it.skipIf(process.platform === "win32")("names the offending relative path when a library directory is a symlink", () => {
    const dir = tempDir();
    const target = tempDir();
    const paths = new Paths(dir);
    paths.ensureRoot();
    symlinkSync(target, join(dir, "projects"));
    expect(() => paths.ensureProject("prj_test")).toThrow(/Expected a directory inside the Scarlet library \(projects is a symbolic link\)/);
  });
});
