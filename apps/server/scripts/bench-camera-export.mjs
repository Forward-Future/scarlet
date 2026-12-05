// Build both engines, then run with a local camera recording, baseline render dist and pair count.
// Use the same sound corrections in both engines. Missing audio must fail this comparison.
// Each trial uses a fresh cache. SCARLET_BENCH_OUT keeps the first pair of movies for visual checks.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import * as current from "@scarlet/render";
import { applyOps, createProject, timelineDuration, timelineFromKeepRanges, Transform } from "@scarlet/timeline";
import { scarletRenderAdapter } from "../dist/render/scarletRender.js";

const [recording, baseline, count = "3"] = process.argv.slice(2);
const pairs = Number(count);
assert(recording && baseline && Number.isInteger(pairs) && pairs > 0, "Supply a camera recording, baseline render dist and optional pair count");
const before = await import(pathToFileURL(resolve(baseline, "index.js")).href);
const path = resolve(recording), meta = await scarletRenderAdapter.probeMedia(path);
const { width, height, fps } = meta;
assert(meta.kind === "video" && meta.hasAudio && meta.duration >= 300 && fps > 0, "Use five minutes or more of video with sound");
const project = createProject("Camera edit", { width, height, fps });
project.media.push({ id: "camera", name: "Camera", path, hash: "isolated-fixture", ...meta });
const snap = t => Math.round(t * fps) / fps;
const offset = Math.min(2, meta.duration - 299.2);
const keeps = Array.from({ length: 25 }, (_, i) => ({
  start: snap(12 * i + offset + (i % 4) * 0.17), end: snap(12 * i + offset + 11.15 - (i % 3) * 0.23),
}));
const cut = timelineFromKeepRanges(project.id, "camera", keeps);
const clipId = cut.tracks[0].clips[12].id;
const punch = applyOps(cut, [{ op: "updateClip", clipId, patch: { transform: Transform.parse({ scale: 1.12 }) } }]);
const level = applyOps(punch, [{ op: "updateClip", clipId, patch: { volume: 0.7 } }]);
const trim = applyOps(level, [{ op: "rippleDelete", start: snap(2), end: snap(2.5) }]);
const edits = { cut, repeat: cut, punch, level, trim };
const references = new Map(), times = [];
async function check(file, edit) {
  const probe = await current.probeMedia(file);
  const frames = Math.round(timelineDuration(edits[edit]) * fps);
  assert.equal(probe.width, width);
  assert.equal(probe.height, height);
  assert.equal(probe.videoFrameCount, frames);
  assert(Math.abs(probe.audioDuration - frames / fps) < 1 / project.settings.sampleRate);
  // Compare every packet clock and the complete AAC payload. Hardware video can vary between runs.
  const hash = createHash("sha256");
  for (const stream of ["v", "a"]) {
    const fields = "stream=time_base:packet=pts,dts,duration" + (stream === "a" ? ",data_hash" : "");
    const { stdout } = await current.runCapture(current.resolveFfprobe(), ["-v", "error", "-select_streams", stream,
      "-show_packets", "-show_entries", fields, ...(stream === "a" ? ["-show_data_hash", "sha256"] : []), "-of", "json", file]);
    const { packets, streams } = JSON.parse(stdout.toString());
    const [num, den] = streams[0].time_base.split("/").map(Number);
    const ordered = [...packets].sort((a, b) => a.pts - b.pts);
    if (stream === "v") {
      assert.equal(ordered.length, frames);
      // Concat rounds section offsets to microseconds. Require each picture within
      // one hundredth of a frame and still compare the exact packet clocks across builds.
      ordered.forEach(({ pts }, i) => assert(Math.abs(pts * num / den * fps - i) <= 0.01, "Unexpected picture time at frame " + i));
    } else {
      for (let i = 1; i < ordered.length; i++) {
        assert.equal(ordered[i - 1].duration, 1024, "Unexpected AAC packet length before packet " + i);
        assert.equal(ordered[i].pts, ordered[i - 1].pts + ordered[i - 1].duration, "Gap in the soundtrack at packet " + i);
      }
    }
    hash.update(stdout);
  }
  const key = edit === "repeat" ? "cut" : edit;
  const digest = hash.digest("hex");
  if (!references.has(key)) references.set(key, digest);
  assert.equal(digest, references.get(key), "Changed packet timing or audio for " + edit);
}

const keep = process.env.SCARLET_BENCH_OUT;
if (keep) await mkdir(keep, { mode: 0o700 });
for (let pair = 0; pair < pairs; pair++) {
  const builds = Object.entries({ before, after: current });
  for (const [build, engine] of pair % 2 ? builds.reverse() : builds) {
    const root = await mkdtemp(join(tmpdir(), "scarlet-camera-"));
    try {
      for (const [edit, timeline] of Object.entries(edits)) {
        const output = join(keep && !pair ? keep : root, build + "-" + edit + ".mp4");
        let assembly;
        const start = performance.now();
        const result = await engine.renderFullCached(project, timeline, join(root, "cache"), output, {
          mediaRoot: root, quality: "delivery", hwaccel: "auto", concurrency: 2, onAssembling() { assembly = performance.now(); },
        });
        const end = performance.now();
        const { rendered, reused, encoder, warnings } = result;
        const row = { pair, build, edit, ms: Math.round(end - start), assemblyMs: Math.round(end - assembly), rendered, reused, encoder, warnings };
        times.push(row);
        console.log(JSON.stringify(row));
        assert.equal(warnings.length, 0);
        if (edit === "repeat" || edit === "level") assert.equal(rendered, 0);
        await check(output, edit);
        if (!keep || pair) await rm(output);
      }
    } finally { await rm(root, { recursive: true, force: true }); }
  }
}

function median(edit, build) {
  const values = times.filter(row => row.edit === edit && row.build === build).map(row => row.ms).sort((a, b) => a - b);
  return (values[Math.floor((pairs - 1) / 2)] + values[Math.floor(pairs / 2)]) / 2;
}
console.table(Object.keys(edits).map(edit => ({ edit, beforeMs: median(edit, "before"), afterMs: median(edit, "after") })));
