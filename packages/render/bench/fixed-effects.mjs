// Compare cold renders of the bundled interview after building both checkouts.
// node packages/render/bench/fixed-effects.mjs <baseline render dist directory> [pairs]
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createProject, makeMediaClip, makeTrack, timelineFromKeepRanges, Transform } from "@scarlet/timeline";
import * as current from "../dist/index.js";

assert(process.argv[2], "Supply the baseline render dist directory");
const baseline = await import(pathToFileURL(resolve(process.argv[2], "index.js")).href);
const pairs = Number(process.argv[3] ?? 20);
assert(Number.isSafeInteger(pairs) && pairs > 0);
const source = fileURLToPath(new URL("../../../samples/first-project/Scott Kelly on bullying.mp4", import.meta.url));
const project = createProject("Fixed effects", { width: 640, height: 360, fps: 30 });
const info = await current.probeMedia(source);
project.media.push({ id: "camera", kind: "video", name: "Interview", path: source, hash: "sample",
  ...current.probeToAssetFields(info), previewClock: info.previewClock });

const dir = await mkdtemp(join(tmpdir(), "scarlet-fixed-effects-"));
try {
  const still = join(dir, "photo.jpg");
  const ff = args => current.runCapture(current.resolveFfmpeg(), ["-v", "error", ...args]);
  await ff(["-ss", "5", "-i", source, "-vf", "scale=1920:1080", "-frames:v", "1", still]);
  project.media.push({ id: "photo", kind: "image", name: "Still", path: still, hash: "photo", width: 1920, height: 1080, hasAlpha: false });
  const shot = () => timelineFromKeepRanges(project.id, "camera", [{ start: 1, end: 5 }]);
  const photo = shot(), region = shot(), accent = shot();
  const layer = makeTrack("video", "Photo");
  layer.clips.push(makeMediaClip("photo", 0, 3.7, 0.1, {
    transform: Transform.parse({ x: 0.1, scale: 0.65 }), videoFadeIn: 0.25, videoFadeOut: 0.25,
    effects: [{ type: "blur", enabled: true, params: { amount: 7 } }, { type: "saturation", enabled: true, params: { amount: 0.6 } }],
  }));
  photo.tracks.push(layer);
  region.tracks[0].clips[0].effects = [{ type: "spotBlur", enabled: true, params: { box: [0.05, 0.1, 0.8, 0.85], sigma: 12, cornerRadius: 0.09 } }];

  const shape = makeTrack("video", "Accent");
  shape.clips.push({ id: "card", kind: "color", timelineIn: 0.17, timelineOut: 3.88, enabled: true, color: "#33aaff", opacity: 0.65,
    transform: Transform.parse({ x: 0.2, scale: 0.7, rotation: 4 }),
    mask: { shape: "circle", centerX: 0.7, centerY: 0.5, radius: 0.28, feather: 0.04, invert: false } });
  accent.tracks.push(shape);

  for (const [name, timeline] of Object.entries({ photo, region, accent })) {
    const times = { baseline: [], current: [] };
    let reference;
    for (let i = 0; i < pairs; i++) {
      const builds = Object.entries({ baseline, current });
      for (const [build, engine] of i % 2 ? builds.reverse() : builds) {
        const cache = await mkdtemp(join(dir, "cache-")), out = join(cache, "out.mp4");
        const start = performance.now();
        const result = await engine.renderFullCached(project, timeline, cache, out, { mediaRoot: dir, hwaccel: "none", quality: "delivery" });
        times[build].push(performance.now() - start);
        assert.equal(result.reused, 0);
        assert.deepEqual(result.warnings, []);
        const { stdout } = await ff(["-i", out, "-map", "0:v", "-map", "0:a", "-fps_mode", "passthrough", "-f", "framemd5", "-"]);
        reference ??= stdout;
        assert(reference.equals(stdout), name + " changed decoded video, audio or timestamps");
        await rm(cache, { recursive: true, force: true });
      }
    }
    for (const [build, runs] of Object.entries(times)) {
      const sorted = runs.toSorted((a, b) => a - b);
      console.log(JSON.stringify({ name, build, pairs, medianMs: (sorted[(pairs - 1) >> 1] + sorted[pairs >> 1]) / 2,
        p95Ms: sorted[Math.ceil(pairs * 0.95) - 1], samplesMs: runs.map(Math.round) }));
    }
  }
} finally {
  await rm(dir, { recursive: true, force: true });
}
