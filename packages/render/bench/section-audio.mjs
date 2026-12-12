// Warm section lookup on an hour-long edit before playback, with a large source library.
// node packages/render/bench/section-audio.mjs <baseline render dist directory> [pairs]
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createProject, emptyTimeline, makeMediaClip } from "@scarlet/timeline";
import { resolveFfmpeg, runCapture } from "../dist/index.js";
import * as current from "../dist/programAudio.js";

assert(process.argv[2], "Supply a baseline render dist directory");
const baseline = await import(pathToFileURL(resolve(process.argv[2], "programAudio.js")).href);
const pairs = Number(process.argv[3] ?? 100);
assert(Number.isSafeInteger(pairs) && pairs > 0);
const dir = await mkdtemp(join(tmpdir(), "scarlet-section-audio-"));
try {
  const tone = join(dir, "tone.wav");
  await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "sine=sample_rate=48000:duration=8", tone]);
  const project = createProject("Interview");
  project.media = Array.from({ length: 4000 }, (_, i) => ({
    id: "m" + i, path: i ? i + ".wav" : tone, name: "Take " + i, kind: "audio", duration: 8, hasAudio: true, hash: "fixture-" + i,
  }));
  const timeline = emptyTimeline(project.id);
  timeline.tracks[1].clips = Array.from({ length: 900 }, (_, i) => makeMediaClip("m0", i % 4, i % 4 + 4, i * 4));
  const range = { start: 1801, end: 1805 };
  for (const temporaryLevels of [false, true]) {
    const opts = { mediaRoot: dir, temporaryLevels, previewSound: async asset => { assert.equal(asset.id, "m0"); } };
    const edit = temporaryLevels ? { ...timeline, audioEffects: [{ type: "loudnorm", enabled: true, params: { i: -16 } }] } : timeline;
    const section = engine => engine.renderSectionSound(project, edit, range, dir, opts);
    const reference = await section(baseline);
    const files = (await readdir(dir)).sort();
    const times = { baseline: [], current: [] };
    for (let i = -5; i < pairs; i++) {
      const builds = Object.entries({ baseline, current });
      for (const [label, engine] of i % 2 ? builds.reverse() : builds) {
        const start = performance.now();
        const file = await section(engine);
        if (i >= 0) times[label].push(performance.now() - start);
        assert.equal(file, reference);
      }
    }
    assert.deepEqual((await readdir(dir)).sort(), files);
    for (const [build, runs] of Object.entries(times)) {
      const sorted = runs.toSorted((a, b) => a - b);
      console.log(JSON.stringify({ build, temporaryLevels, pairs, medianMs: (sorted[(pairs - 1) >> 1] + sorted[pairs >> 1]) / 2,
        p95Ms: sorted[Math.ceil(pairs * 0.95) - 1] }));
    }
  }
} finally {
  await rm(dir, { recursive: true, force: true });
}
