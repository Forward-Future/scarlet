// After building @scarlet/render, compare with a second build on the bundled sample.
// node packages/render/bench/edited-playback.mjs <baseline render dist directory> [pairs]
// Use the software encoder so independent runs can compare every decoded frame and sample.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createProject, makeTrack, timelineFromKeepRanges, Transform } from "@scarlet/timeline";
import * as current from "../dist/index.js";

assert(process.argv[2], "Supply the baseline render dist directory and optionally the number of pairs");
const baseline = await import(pathToFileURL(resolve(process.argv[2], "index.js")).href);
const pairs = Number(process.argv[3] ?? 5);
assert(Number.isInteger(pairs) && pairs > 0);
const source = fileURLToPath(new URL("../../../samples/first-project/Scott Kelly on bullying.mp4", import.meta.url));
const info = await current.probeMedia(source);
const project = createProject("Playback comparison", { width: 640, height: 360, fps: 30 });
project.media.push({ id: "sample", name: "Sample", path: source, kind: "video", hash: "sample",
  ...current.probeToAssetFields(info), previewClock: info.previewClock });
const inset = timelineFromKeepRanges(project.id, "sample", [{ start: 1, end: 3 }, { start: 8, end: 10 }]);
for (const clip of inset.tracks[0].clips) {
  clip.transform = Transform.parse({ x: 0.1, scale: 0.8 });
  clip.mask = { shape: "circle", radius: 0.45, feather: 0.05, invert: false };
}
const titled = timelineFromKeepRanges(project.id, "sample", [{ start: 0, end: 8 }]);
titled.tracks.push({ ...makeTrack("caption", "Title"),
  clips: [{ id: "title", kind: "caption", enabled: true, timelineIn: 2, timelineOut: 4, text: "Title" }] });

const dir = await mkdtemp(join(tmpdir(), "scarlet-edited-playback-"));
const options = { mediaRoot: dir, hwaccel: "none", height: 360, quality: "delivery", captionRenderer: "drawtext", segmentSeconds: 2 };
const samples = new Map(), reference = new Map();
async function measure(name, build, file, run, compareWith = name) {
  const start = performance.now();
  const result = await run();
  const ms = performance.now() - start;
  const { stdout } = await current.runCapture(current.resolveFfmpeg(), [
    "-v", "error", "-i", file, "-map", "0:v", "-map", "0:a", "-fps_mode", "passthrough", "-f", "framemd5", "-",
  ]);
  if (!reference.has(compareWith)) reference.set(compareWith, { decoded: stdout, warnings: result.warnings });
  assert.deepEqual(result.warnings, reference.get(compareWith).warnings);
  assert(stdout.equals(reference.get(compareWith).decoded), name + " changed decoded video, audio or timing");
  const label = name + " " + build;
  if (!samples.has(label)) samples.set(label, []);
  samples.get(label).push({ ms: Math.round(ms), rendered: result.rendered, reused: result.reused });
}

try {
  for (let i = 0; i < pairs; i++) {
    const builds = Object.entries({ baseline, current });
    for (const [build, engine] of i % 2 ? builds.reverse() : builds) {
      const cache = join(dir, build + i), out = cache + ".mp4";
      const play = () => engine.renderPlaybackSegment(project, inset, { start: 0, end: 2 }, cache, out, options);
      await measure("Prepare masked playback", build, out, play);
      await measure("Repeat masked playback", build, out, play, "Prepare masked playback");
      await measure("Export masked edit", build, out, () => engine.renderFullCached(project, inset, cache, out, options));
      const title = color => engine.renderFullCached(project, { ...titled, captionStyle: { fontFamily: "Arial", color } }, cache, out, options);
      await title("#ffffff");
      await measure("Change caption color and export", build, out, () => title("#00ff00"));
    }
  }
  for (const [name, runs] of samples) {
    const times = runs.map(r => r.ms).sort((a, b) => a - b);
    const medianMs = (times[(pairs - 1) >> 1] + times[pairs >> 1]) / 2;
    console.log(JSON.stringify({ name, medianMs, runs }));
  }
} finally {
  await rm(dir, { recursive: true, force: true });
}
