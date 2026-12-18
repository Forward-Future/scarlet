import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import timers from "node:timers/promises";
import { createProject, emptyTimeline } from "@scarlet/timeline";
import { describe, expect, it, vi } from "vitest";
import { buildFilterGraph } from "./graph.js";
import { renderBatch, withStagedFile, withTempDir } from "./segmentUtils.js";

it("finishes the items under way once told to stop, starts no more, and then says it stopped", async () => {
  const stop = new AbortController();
  const started: number[] = [], finished: number[] = [];
  const release: Array<() => void> = [];
  const batch = renderBatch(6, 2, undefined, async index => {
    started.push(index);
    await new Promise<void>(resolve => release.push(resolve));
    finished.push(index);
  }, stop.signal);
  await new Promise(resolve => setImmediate(resolve));
  expect(started).toEqual([0, 1]);
  stop.abort(new Error("let go"));
  for (const go of release.splice(0)) go();
  await expect(batch).rejects.toThrow("let go");
  expect(finished).toEqual([0, 1]);
  expect(started).toEqual([0, 1]);
});

it("completes normally when every item was done before the stop", async () => {
  const stop = new AbortController();
  await renderBatch(2, 2, undefined, async () => {}, stop.signal);
  stop.abort();
});

it("lets an item that sees the stop before it begins end quietly beside the others", async () => {
  const stop = new AbortController();
  const finished: number[] = [];
  let go!: () => void;
  const batch = renderBatch(3, 2, undefined, async index => {
    if (index === 0) { await new Promise<void>(resolve => { go = resolve; }); finished.push(0); return; }
    stop.abort(new Error("let go"));
    stop.signal.throwIfAborted();
  }, stop.signal);
  await new Promise(resolve => setImmediate(resolve));
  go();
  await expect(batch).rejects.toThrow("let go");
  expect(finished).toEqual([0]);
});

describe("a temporary file or folder another program on Windows still holds", () => {
  /** Run `work` while nothing can be deleted, without the waits for that. */
  async function held<T>(work: (dir: string) => Promise<T>): Promise<T> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "scarlet-held-"));
    vi.spyOn(fs, "rm").mockRejectedValue(Object.assign(new Error("EBUSY: resource busy or locked, rmdir"), { code: "EBUSY" }));
    vi.spyOn(timers, "setTimeout").mockResolvedValue(undefined);
    syncBuiltinESMExports();
    try { return await work(dir); } finally {
      vi.restoreAllMocks();
      syncBuiltinESMExports();
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
  const project = createProject("Held", { width: 64, height: 36 });
  const graph = (tempDir: string, seconds: number) =>
    buildFilterGraph(project, emptyTimeline(project.id), { start: 0, end: seconds }, { mediaRoot: tempDir, tempDir });

  it.each<[string, (dir: string, work: () => Promise<string>) => Promise<string>]>([
    ["a file staged for the result", (dir, work) => withStagedFile(path.join(dir, "movie.mp4"), "part.mp4", work)],
    ["a folder for the work", (dir, work) => withTempDir(dir, "parts-", work)],
  ])("leaves %s behind, and gives the work's own result or error", async (_, stage) => {
    expect(await held(dir => stage(dir, async () => "finished"))).toBe("finished");
    await expect(held(dir => stage(dir, async () => { throw new Error("the disk is full"); }))).rejects.toThrow("the disk is full");
  });

  it("leaves a filter graph's folder behind once its render is over, and says why a graph couldn't be made", async () => {
    await held(async dir => (await graph(dir, 1)).cleanup());
    await expect(held(dir => graph(dir, 0))).rejects.toThrow("empty render range");
  });
});
