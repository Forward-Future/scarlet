import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProject, timelineFromKeepRanges } from "@scarlet/timeline";
import { expect, it, vi } from "vitest";
import * as exec from "./exec.js";
import * as program from "./programAudio.js";
import * as render from "./render.js";
import { renderFullCached } from "./segments.js";

it("publishes short batches after interruption, then regains throughput and reuses the same sections", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-preview-runs-"));
  const project = createProject("Preview", { width: 160, height: 90, fps: 30 });
  project.media.push({ id: "camera", kind: "video", name: "Footage", path: "camera.mp4", hash: "unchanged",
    hasAudio: false, hasAlpha: false, duration: 80, fps: 30, width: 160, height: 90 });
  const timeline = timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 80 }]);
  const batches: number[] = [];
  vi.spyOn(program, "renderProgramAudio").mockResolvedValue(join(dir, "sound.m4a"));
  vi.spyOn(exec, "runFfmpeg").mockImplementation(async args => {
    await writeFile(args.at(-1)!, "assembled");
    return { stderr: "" };
  });
  vi.spyOn(render, "renderRange").mockImplementation(async (_project, _timeline, _range, output, opts) => {
    const files = opts.splits?.map(split => split.output) ?? [output];
    batches.push(files.length);
    await Promise.all(files.map(file => writeFile(file, "part")));
    return { warnings: [] } as render.RenderResult;
  });
  const run = (shortPreviewRuns: boolean) => renderFullCached(project, timeline, join(dir, "cache"), join(dir, "watch.mp4"),
    { mediaRoot: dir, hwaccel: "none", quality: "preview", height: 90, concurrency: 1, shortPreviewRuns });
  try {
    const resumed = await run(true);
    expect(batches.slice(0, 2)).toEqual([2, 8]);
    expect(resumed.rendered).toBe(20);
    batches.length = 0;
    const normal = await run(false);
    expect(normal.reused).toBe(20);
    expect(batches).toEqual([]);
  } finally {
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  }
});

it("caps multi-worker runs to 4 outputs, releases picture batch leases, and aborts program audio on drain", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-preview-runs-bound-"));
  const project = createProject("Preview", { width: 160, height: 90, fps: 30 });
  project.media.push({ id: "camera", kind: "video", name: "Footage", path: "camera.mp4", hash: "unchanged",
    hasAudio: true, hasAlpha: false, duration: 80, fps: 30, width: 160, height: 90 });
  const timeline = timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 80 }]);
  const batches: number[] = [];
  let activeLeases = 0;
  let peakLeases = 0;
  let audioSignal: AbortSignal | undefined;
  let assembleCalled = false;
  vi.spyOn(program, "renderProgramAudio").mockImplementation(async (_p, _t, _c, opts) => {
    audioSignal = opts.signal;
    await new Promise<void>((_resolve, reject) => opts.signal!.addEventListener("abort", () => reject(opts.signal!.reason), { once: true }));
    return join(dir, "sound.m4a");
  });
  vi.spyOn(exec, "runFfmpeg").mockImplementation(async args => {
    assembleCalled = true;
    await writeFile(args.at(-1)!, "assembled");
    return { stderr: "" };
  });
  const stop = new AbortController();
  vi.spyOn(render, "renderRange").mockImplementation(async (_project, _timeline, _range, output, opts) => {
    const files = opts.splits?.map(split => split.output) ?? [output];
    batches.push(files.length);
    await new Promise<void>(resolve => setTimeout(resolve, 15));
    stop.abort(new Error("winding down"));
    await Promise.all(files.map(file => writeFile(file, "part")));
    return { warnings: [] } as render.RenderResult;
  });
  try {
    await expect(renderFullCached(project, timeline, join(dir, "cache"), join(dir, "watch.mp4"), {
      mediaRoot: dir,
      hwaccel: "none",
      quality: "preview",
      height: 90,
      concurrency: 6,
      stopBeforeBatch: stop.signal,
      beforePictureBatch: () => {
        activeLeases++;
        peakLeases = Math.max(peakLeases, activeLeases);
        return () => { activeLeases--; };
      },
    })).rejects.toThrow("winding down");
    // Software libx264 caps internal concurrency to 2, multi-worker runs cap splits to 4, and all batch leases release.
    expect(peakLeases).toBeLessThanOrEqual(2);
    expect(activeLeases).toBe(0);
    expect(batches.length).toBeGreaterThan(0);
    expect(Math.max(...batches)).toBeLessThanOrEqual(4);
    expect(audioSignal?.aborted).toBe(true);
    expect(assembleCalled).toBe(false);
  } finally {
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  }
});
