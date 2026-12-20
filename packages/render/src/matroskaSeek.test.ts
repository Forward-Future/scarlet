import { copyFile, mkdtemp, readFile, rm, stat, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createProject, timelineFromKeepRanges } from "@scarlet/timeline";
import { LOCAL_MEDIA_INPUT, resolveFfmpeg, runCapture, runFfmpeg, supportsFileSlices, withStreamInfoFallback } from "./exec.js";
import { buildFilterGraph } from "./graph.js";
import { seekInput } from "./matroskaSeek.js";
import { probeMedia, probeToAssetFields } from "./probe.js";

let root: string, file: string, indexed: string;
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "scarlet-seek-"));
  file = join(root, "live recording.mkv");
  indexed = join(root, "finalized.mkv");
  // A moving picture with B frames and a changing tone expose off-by-one errors in either read.
  await runFfmpeg(["-f", "lavfi", "-i", "testsrc2=s=64x36:r=12:d=70",
    "-f", "lavfi", "-i", "aevalsrc=0.2*sin(2*PI*(330*t+60*t*t)):s=48000:d=70",
    "-c:v", "libx264", "-threads", "1", "-g", "24", "-c:a", "aac", "-cluster_time_limit", "1000", "-live", "1", file]);
  await runFfmpeg(["-i", file, "-c", "copy", indexed]);
});
afterAll(async () => { if (root) await rm(root, { recursive: true, force: true }); });

const normal = (path: string) => [...LOCAL_MEDIA_INPUT, "-i", path];

it("skips most of the file without changing picture timestamps, frames or audio samples", async () => {
  const supported = await supportsFileSlices();
  for (const time of [20.04, 37.159, 65.2]) {
    const args = await seekInput(file, time, {});
    if (!supported) { expect(args).toEqual(normal(file)); continue; }
    expect(args.at(-1)).toContain("concat:subfile,");
    const hash = async (input: string[], video: boolean) => (await runCapture(resolveFfmpeg(), [
      "-v", "error", "-ss", String(time), "-t", "2.7", ...input, "-map", video ? "0:v" : "0:a",
      "-f", video ? "framemd5" : "streamhash", "-",
    ])).stdout.toString();
    for (const video of [true, false]) {
      const reference = await hash(normal(file), video);
      expect(reference).toMatch(video ? /^0,\s*\d+/m : /^0,(?:a,SHA256=|\s*\d+,\s*)[\da-f]{64}$/m);
      expect(await hash(args, video)).toBe(reference);
    }
  }
});

it("retries with the ordinary local file if a sliced input fails to decode", async () => {
  const input = await seekInput(file, 40, {});
  if (!await supportsFileSlices()) return;
  const args = ["-ss", "40", ...input, "-ss", "41", ...input, "-map", "0:v"];
  const attempts: string[][] = [];
  await withStreamInfoFallback(args, undefined, async actual => {
    attempts.push(actual);
    if (attempts.length === 1) throw new Error("Unsupported seek");
  });
  expect(attempts).toEqual([args, ["-ss", "40", ...normal(file), "-ss", "41", ...normal(file), "-map", "0:v"]]);
});

it("uses the same recording for the video and the sample-aligned audio seek and honors the decoder choice", async () => {
  const probe = await probeMedia(file);
  const project = createProject("Screen", { width: 64, height: 36, fps: 12 });
  project.media.push({ id: "screen", kind: "video", path: file, name: "Recording", ...probeToAssetFields(probe),
    originalPlaybackType: "video/x-matroska" });
  const timeline = timelineFromKeepRanges(project.id, "screen", [{ start: 42.123, end: 45.123 }]);
  for (const decoder of ["videotoolbox", "videotoolbox-hevc", undefined] as const) {
    const graph = await buildFilterGraph(project, timeline, { start: 0, end: 3 }, { mediaRoot: root, decoder });
    try {
      expect(graph.args.includes("-hwaccel")).toBe(decoder === "videotoolbox");
      expect(graph.inputs).toEqual([file, file]);
      if (await supportsFileSlices()) expect(graph.args.filter(s => s.startsWith("concat:subfile,"))).toHaveLength(2);
    } finally { await graph.cleanup(); }
  }
});

it("does not reopen the original to pick a decoder when the prepared picture is enough", async () => {
  const { size, mtimeMs, ctimeMs } = await stat(file);
  const project = createProject("Prepared", { width: 64, height: 36, fps: 12 });
  project.media.push({ id: "screen", kind: "video", path: file, name: "Recording", width: 64, height: 36, fps: 12,
    duration: 70, fingerprintStamp: { size, mtimeMs, ctimeMs }, hasAlpha: false, hasAudio: true, color: { read: 2 },
    previewClock: { startPts: 0, frameRate: "12/1", videoStart: 0 }, originalPlaybackType: "video/x-matroska" });
  const timeline = timelineFromKeepRanges(project.id, "screen", [{ start: 42.123, end: 45.123 }]);
  const probes = new Map();
  const graph = await buildFilterGraph(project, timeline, { start: 0, end: 3 }, {
    mediaRoot: root, decoder: "videotoolbox", probes, pictureOnly: true, rowThreads: true,
    pictureSource: async () => ({ file: "prepared.mp4", start: 0 }),
  });
  try {
    expect(graph.inputs).toEqual(["prepared.mp4"]);
    expect(graph.args).not.toContain("-hwaccel");
    expect(probes.size).toBe(0);
  } finally { await graph.cleanup(); }
});

it("keeps intact clusters before a partial tail, drops stale indexes, and leaves ordinary files and ambiguous paths alone", async () => {
  const partial = join(root, "cut short.mkv");
  await copyFile(file, partial);
  await truncate(partial, (await readFile(file)).length - 100);
  const fast = await seekInput(partial, 40, {});
  if (await supportsFileSlices()) expect(fast.at(-1)).toContain("concat:subfile,");
  await copyFile(indexed, partial);
  expect(await seekInput(partial, 40, {})).toEqual(normal(partial));
  await writeFile(partial, Buffer.from("1a45dfa3801853806701ffffffffffffff1f43b675ff", "hex"));
  expect(await seekInput(partial, 40, {})).toEqual(normal(partial));
  for (const name of [indexed, "relative.mkv", "file:other.mkv", join(root, "one|two.mkv")]) {
    expect(await seekInput(name, 40, {})).toEqual(normal(name));
  }
  expect(await seekInput(file, 0, {})).toEqual(normal(file));
  const controller = new AbortController();
  controller.abort();
  await expect(seekInput(file, 40, { signal: controller.signal })).rejects.toBe(controller.signal.reason);
});
