// Time the work before choosing playback levels and before reusing them in a mix.
// node packages/render/bench/playback-levels.mjs <baseline render dist directory> [pairs]
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createProject, emptyTimeline, makeMediaClip } from "@scarlet/timeline";
import * as current from "../dist/index.js";

assert(process.argv[2], "Supply a baseline render dist directory");
const baseline = await import(pathToFileURL(resolve(process.argv[2], "index.js")).href);
const pairs = Number(process.argv[3] ?? 20);
assert(Number.isSafeInteger(pairs) && pairs > 0);
const dir = await mkdtemp(join(tmpdir(), "scarlet-playback-levels-"));
try {
  // Distinct measurement files for 300 cuts, plus unrelated media in the project.
  const tone = join(dir, "tone.wav");
  await baseline.runCapture(baseline.resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i",
    "sine=frequency=440:sample_rate=48000:duration=8", tone]);
  const project = createProject("Interview");
  project.media = Array.from({ length: 800 }, (_, i) => ({
    id: "m" + i, path: i ? i + ".wav" : tone, name: "Recording " + i, kind: "audio", hasAudio: true, duration: 8, hash: "fixture-" + i,
  }));
  const timeline = emptyTimeline(project.id);
  const effect = { type: "loudnorm", enabled: true, params: { i: -16 } };
  timeline.tracks[1].clips = Array.from({ length: 300 }, (_, i) =>
    makeMediaClip("m0", i / 100, 4 + i / 100, i * 4, { effects: [effect] }));
  const options = { mediaRoot: dir };
  const reference = await baseline.resolveLoudness(project, timeline, dir, options);
  const files = (await readdir(dir)).sort();
  assert.equal(files.filter(name => name.startsWith("loudness-")).length, 300);
  const master = { ...timeline, audioEffects: [effect] };
  const times = { baseline: { ready: [], resolve: [], soundKey: [] }, current: { ready: [], resolve: [], soundKey: [] } };
  for (let i = -1; i < pairs; i++) {
    const builds = Object.entries({ baseline, current });
    let key;
    for (const [label, engine] of i % 2 ? builds.reverse() : builds) {
      const start = performance.now();
      const ready = await engine.loudnessReady(project, timeline, dir);
      const checked = performance.now();
      const resolved = await engine.resolveLoudness(project, timeline, dir, options);
      const applied = performance.now();
      const soundKey = engine.sectionSoundKey(project, master, { start: i + 1, end: i + 5 });
      const finished = performance.now();
      assert(ready);
      assert.deepEqual(resolved, reference);
      if (key) assert.equal(soundKey, key);
      key = soundKey;
      if (i >= 0) {
        times[label].ready.push(checked - start);
        times[label].resolve.push(applied - checked);
        times[label].soundKey.push(finished - applied);
      }
    }
  }
  assert.deepEqual((await readdir(dir)).sort(), files);
  for (const [build, steps] of Object.entries(times)) {
    for (const [step, ms] of Object.entries(steps)) {
      ms.sort((a, b) => a - b);
      const median = (ms[(pairs - 1) >> 1] + ms[pairs >> 1]) / 2;
      console.log(JSON.stringify({ build, step, pairs, medianMs: median, p95Ms: ms[Math.ceil(0.95 * pairs) - 1] }));
    }
  }
} finally {
  await rm(dir, { recursive: true, force: true });
}
