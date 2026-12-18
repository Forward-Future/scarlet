import files from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import timers from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderLog } from "./exec.js";
import { removeTemporary, removeWithRetry, renameWithRetry, renameWithRetrySync } from "./heldFile.js";

const { platform } = process;
const on = (value: NodeJS.Platform) => Object.defineProperty(process, "platform", { value });
const refusal = (code: string) => Object.assign(new Error(`${code}: refused`), { code });

afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  on(platform);
  renderLog.log = undefined;
});

describe("a finished file another program holds", () => {
  it("is renamed once it is let go", async () => {
    const rename = vi.spyOn(fs, "rename").mockResolvedValue();
    for (const code of ["EPERM", "EACCES", "EBUSY"]) rename.mockRejectedValueOnce(refusal(code));
    await renameWithRetry("a.part", "a.mp4", undefined, { delayMs: 0 });
    expect(rename.mock.calls).toEqual(Array(4).fill(["a.part", "a.mp4"]));
  });

  it("gives the refusal itself once the tries are over, and at once when waiting can't help", async () => {
    const held = refusal("EPERM"), full = refusal("ENOSPC"), missing = refusal("ENOENT");
    const rename = vi.spyOn(fs, "rename").mockRejectedValue(held);
    await expect(renameWithRetry("a.part", "a.mp4", undefined, { delayMs: 0 })).rejects.toBe(held);
    expect(rename).toHaveBeenCalledTimes(6);
    for (const error of [full, missing]) {
      rename.mockReset().mockRejectedValue(error);
      await expect(renameWithRetry("a.part", "a.mp4")).rejects.toBe(error);
      expect(rename).toHaveBeenCalledTimes(1);
    }
  });

  it("isn't waited for once the work is stopped", async () => {
    const rename = vi.spyOn(fs, "rename").mockRejectedValue(refusal("EBUSY")), stop = new AbortController();
    const renamed = renameWithRetry("a.part", "a.mp4", stop.signal, { delayMs: 60_000 });
    await vi.waitFor(() => expect(rename).toHaveBeenCalled());
    stop.abort(new Error("The export was cancelled."));
    await expect(renamed).rejects.toThrow("The export was cancelled.");
    expect(rename).toHaveBeenCalledTimes(1);
  });

  it("holds up a step that can't pause for half a second at most, and only on Windows", () => {
    const held = refusal("EPERM");
    const rename = vi.spyOn(files, "renameSync").mockImplementation(() => { throw held; });
    syncBuiltinESMExports();
    const wait = vi.spyOn(Atomics, "wait").mockReturnValue("timed-out");
    for (const [system, waits] of [["darwin", []], ["linux", []], ["win32", [50, 150, 350]]] as const) {
      on(system);
      rename.mockClear();
      wait.mockClear();
      expect(() => renameWithRetrySync("a.part", "a.mp4")).toThrow(held);
      expect(rename).toHaveBeenCalledTimes(waits.length + 1);
      expect(wait.mock.calls.map(call => call[3])).toEqual(waits);
    }
    rename.mockClear().mockImplementation(() => {}).mockImplementationOnce(() => { throw held; });
    renameWithRetrySync("a.part", "a.mp4");
    expect(rename).toHaveBeenCalledTimes(2);
  });
});

describe("a temporary file or folder another program holds", () => {
  let lines: string[], waits: unknown[];
  beforeEach(() => {
    lines = [];
    waits = [];
    renderLog.log = line => { lines.push(line); };
    vi.spyOn(timers, "setTimeout").mockImplementation(async ms => { waits.push(ms); });
    syncBuiltinESMExports();
  });

  it("is deleted once it is let go", async () => {
    const remove = vi.spyOn(fs, "rm").mockResolvedValue();
    // The last is a folder's, while a file deleted from it is still open.
    for (const code of ["EPERM", "EACCES", "EBUSY", "ENOTEMPTY"]) remove.mockRejectedValueOnce(refusal(code));
    await removeTemporary("/tmp/scarlet-graph-1");
    // Never with Node's own tries, which it counts anew in every folder inside.
    expect(remove.mock.calls).toEqual(Array(5).fill(["/tmp/scarlet-graph-1", { recursive: true, force: true }]));
    expect(waits).toEqual([100, 200, 300, 400]);
    expect(lines).toEqual([]);
  });

  it("is left there after a second and a half, or at once when waiting can't help, and the log says so", async () => {
    const remove = vi.spyOn(fs, "rm").mockRejectedValue(refusal("EBUSY"));
    await removeTemporary("/tmp/scarlet-graph-1");
    expect(remove).toHaveBeenCalledTimes(6);
    remove.mockClear().mockRejectedValue(refusal("EROFS"));
    await removeTemporary("/tmp/scarlet-graph-2");
    expect(remove).toHaveBeenCalledTimes(1);
    expect(waits).toEqual([100, 200, 300, 400, 500]);
    expect(lines).toEqual(["[render] couldn't remove scarlet-graph-1: EBUSY", "[render] couldn't remove scarlet-graph-2: EROFS"]);
    await expect(removeWithRetry("/library/prj_1")).rejects.toThrow("EROFS: refused");
    expect(lines).toHaveLength(2);
  });

  // Windows ignores a folder's mode, and root deletes from one it can't write to.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("is waited for no longer when it is folders deep", async () => {
    const work = await fs.mkdtemp(path.join(os.tmpdir(), "scarlet-held-")), frames = path.join(work, "drawing", "frames");
    await fs.mkdir(frames, { recursive: true });
    await fs.writeFile(path.join(frames, "1.png"), "frame");
    await fs.chmod(frames, 0o500);
    try {
      await removeTemporary(work);
      expect(waits).toEqual([100, 200, 300, 400, 500]);
      expect(await fs.readdir(frames)).toEqual(["1.png"]);
    } finally {
      await fs.chmod(frames, 0o700);
      await removeTemporary(work);
    }
    expect(files.existsSync(work)).toBe(false);
  });
});
