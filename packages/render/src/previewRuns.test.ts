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
