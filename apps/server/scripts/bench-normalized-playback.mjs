// After building both servers: node apps/server/scripts/bench-normalized-playback.mjs <baseline server dist>
// Time the three content checks at queue, start and completion. No decoding or display is included.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createProject, emptyTimeline, makeMediaClip } from "@scarlet/timeline";
import { createApp } from "../dist/app.js";
import * as current from "../dist/services/renderKeys.js";
import { storeVersion } from "../dist/services/timeline.js";

assert(process.argv[2], "Supply the baseline server dist directory");
const baseline = await import(pathToFileURL(resolve(process.argv[2], "services/renderKeys.js")).href);
const dir = await mkdtemp(join(tmpdir(), "scarlet-normalized-playback-"));
const { ctx } = createApp({ dataDir: dir, skillsSeedDir: join(dir, "none"), env: {}, log: () => {} });
try {
  const { id } = ctx.repos.projects.insert(createProject("Long edit"));
  await mkdir(ctx.paths.media(id), { recursive: true });
  await writeFile(join(ctx.paths.media(id), "camera.mp4"), "fixture");
  ctx.repos.projects.putMedia(id, { id: "camera", name: "Camera", kind: "video", path: "camera.mp4", duration: 3600, hasAudio: true }, "ready");
  const project = ctx.repos.projects.get(id);
  for (const scope of ["none", "master", "track"]) {
    const timeline = emptyTimeline(id);
    timeline.tracks[0].clips = Array.from({ length: 900 }, (_, i) => makeMediaClip("camera", i * 4, i * 4 + 3.5, i * 3.5));
    const loudness = [{ type: "loudnorm", params: { i: -16 }, enabled: true }];
    if (scope === "master") timeline.audioEffects = loudness;
    if (scope === "track") timeline.tracks[0].effects = loudness;
    const version = storeVersion(ctx, id, timeline, { parent: null }).version;
    const builds = { baseline, current };
    const versions = { baseline: new Map(), current: new Map() };
    const times = { baseline: [], current: [] };
    for (let i = 0; i <= 40; i++) {
      const start = i * 10;
      const input = { projectId: id, version, kind: "playback", quality: "preview", range: { start, end: start + 2 } };
      let reference;
      for (const name of i % 2 ? ["baseline", "current"] : ["current", "baseline"]) {
        const before = performance.now();
        const keys = Array.from({ length: 3 }, () => builds[name].computeRenderContentKey(ctx, versions[name], project, input));
        if (i) times[name].push(performance.now() - before);
        reference ??= keys[0];
        assert(reference && keys.every(key => key === reference));
      }
    }
    for (const [name, samples] of Object.entries(times)) {
      samples.sort((a, b) => a - b);
      console.log({ scope, name, medianMs: (samples[19] + samples[20]) / 2, p95Ms: samples[37] });
    }
  }
} finally {
  await ctx.close();
  await rm(dir, { recursive: true, force: true });
}
