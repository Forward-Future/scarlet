// From the repository root after building both engines:
// node apps/server/scripts/bench-restyled-stills.mjs <baseline server dist> [pairs]
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { timelineFromKeepRanges } from "@scarlet/timeline";

const baseline = process.argv[2], pairs = Number(process.argv[3] ?? 5);
assert(baseline && Number.isInteger(pairs) && pairs > 0, "Supply a baseline server dist directory and optional pair count");
const engines = { before: pathToFileURL(resolve(baseline) + "/"), after: new URL("../dist/", import.meta.url) };

async function trial(base) {
  const load = file => import(new URL(file + ".js", base));
  const { createApp } = await load("app");
  const { accessToken } = await load("auth");
  const { createSampleProject } = await load("services/sampleProject");
  const { storeVersion } = await load("services/timeline");
  const dataDir = await mkdtemp(join(tmpdir(), "scarlet-stills-"));
  const { ctx, app } = createApp({ dataDir, skillsSeedDir: dataDir, sampleDir: resolve("samples/first-project"),
    env: { SCARLET_BIN_DIR: process.env.SCARLET_BIN_DIR, SCARLET_TELEMETRY_ENABLED: "false" }, log: () => {} });
  try {
    const project = await createSampleProject(ctx);
    const timeline = timelineFromKeepRanges(project.id, project.media[0].id, [{ start: 0, end: 8 }]);
    timeline.tracks.push({ id: "title", name: "Title", kind: "caption", hidden: false, muted: false,
      clips: [{ id: "one", kind: "caption", enabled: true, timelineIn: 3, timelineOut: 5, text: "Hello" }] });
    const headers = { Authorization: "Bearer " + accessToken(ctx) };
    const { width, height, fps } = project.settings;
    async function visit(color) {
      timeline.captionStyle = { color };
      const { version } = storeVersion(ctx, project.id, timeline, { parent: project.head });
      const hash = createHash("sha256");
      const start = performance.now();
      for (const second of [0, 1, 2, 5, 6, 7]) for (const view of ["thumbnail", "monitor"]) {
        const url = `/api/projects/${project.id}/versions/${version}/frame?frame=${Math.round((second + 0.5) * fps)}&view=${view}&format=${width}x${height}@${fps}`;
        const response = await app.request(url, { headers });
        assert.equal(response.status, 200);
        hash.update(Buffer.from(await response.arrayBuffer()));
      }
      return { ms: performance.now() - start, hash: hash.digest("hex") };
    }
    const original = await visit("#ffffff");
    const result = await visit("#ff0000");
    assert.equal(result.hash, original.hash);
    return result;
  } finally {
    await ctx.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}

for (let i = 0; i < pairs; i++) {
  const results = {};
  for (const name of i % 2 ? ["after", "before"] : ["before", "after"]) results[name] = await trial(engines[name]);
  assert.equal(results.before.hash, results.after.hash);
  console.log({ before: results.before.ms, after: results.after.ms });
}
