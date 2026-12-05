// From the repository root after building both engines:
// node apps/server/scripts/bench-shifted-stills.mjs <baseline server dist> <recording> [pairs]
// Reads a constant-rate video through a disposable project's linked media entry.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { applyOps, createProject, timelineFromKeepRanges } from "@scarlet/timeline";

const [baseline, recording, count = "5"] = process.argv.slice(2);
const pairs = Number(count);
assert(baseline && recording && Number.isInteger(pairs) && pairs > 0, "Supply a baseline server dist directory, recording and optional pair count");
const engines = { before: pathToFileURL(resolve(baseline) + "/"), after: new URL("../dist/", import.meta.url) };
const { scarletRenderAdapter } = await import("../dist/render/scarletRender.js");
const path = resolve(recording), meta = await scarletRenderAdapter.probeMedia(path);
const { fps, width, height } = meta;
assert(meta.previewClock?.videoStart === 0 && meta.duration >= 12, "Use at least 12 seconds of constant-rate footage starting at zero");
const length = Math.floor(Math.min(meta.duration, 300) * fps);
const shift = Math.round(fps / 2);
const frames = Array.from({ length: 6 }, (_, i) => Math.floor(length * (i + 1) / 7));

async function trial(base) {
  const load = file => import(new URL(file + ".js", base));
  const { createApp } = await load("app");
  const { accessToken } = await load("auth");
  const { storeVersion } = await load("services/timeline");
  const dataDir = await mkdtemp(join(tmpdir(), "scarlet-review-"));
  const { ctx, app } = createApp({ dataDir, skillsSeedDir: dataDir,
    env: { SCARLET_BIN_DIR: process.env.SCARLET_BIN_DIR, SCARLET_TELEMETRY_ENABLED: "false" }, log: () => {} });
  try {
    const project = ctx.repos.projects.insert({ ...createProject("Review", { fps, width, height }), mediaPaused: true });
    ctx.paths.ensureProject(project.id);
    ctx.repos.projects.putMedia(project.id, { id: "camera", kind: "video", name: "Camera", storage: "linked", path,
      ...meta }, "ready");
    const timeline = timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: length / fps }]);
    const original = storeVersion(ctx, project.id, timeline, { parent: null });
    const trimmed = applyOps(timeline, [{ op: "rippleDelete", start: shift / fps, end: 2 * shift / fps }]);
    const changed = storeVersion(ctx, project.id, trimmed, { parent: original.version });
    const headers = { Authorization: "Bearer " + accessToken(ctx) };
    async function visit(version, offset) {
      const hash = createHash("sha256"), start = performance.now();
      for (const pos of frames) for (const view of ["thumbnail", "monitor"]) {
        const url = `/api/projects/${project.id}/versions/${version}/frame?frame=${pos - offset}&view=${view}&format=${width}x${height}@${fps}`;
        const response = await app.request(url, { headers });
        if (!response.ok) throw Error(await response.text());
        hash.update(Buffer.from(await response.arrayBuffer()));
      }
      return { ms: performance.now() - start, hash: hash.digest("hex") };
    }
    const first = await visit(original.version, 0);
    const repeat = await visit(original.version, 0);
    const moved = await visit(changed.version, shift);
    assert.equal(repeat.hash, first.hash);
    assert.equal(moved.hash, first.hash);
    return { first, repeat, moved };
  } finally {
    await ctx.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}

for (let i = 0; i < pairs; i++) {
  const results = {};
  for (const name of i % 2 ? ["after", "before"] : ["before", "after"]) results[name] = await trial(engines[name]);
  assert.equal(results.before.moved.hash, results.after.moved.hash);
  console.log(JSON.stringify(results));
}
