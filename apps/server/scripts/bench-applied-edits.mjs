// Build both checkouts, then run from the candidate checkout:
// node apps/server/scripts/bench-applied-edits.mjs <baseline apps/server/dist> [pairs=9] [pieces=50] [--detached]
// Each piece uses six seconds of source. This measures saving through the engine, including review preparation.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createProject, makeTrack, timelineFromKeepRanges } from "@scarlet/timeline";

const [baseline, count = "9", size = "50"] = process.argv.slice(2);
const pairs = Number(count), pieces = Number(size);
assert(baseline && [pairs, pieces].every(n => Number.isSafeInteger(n) && n > 0));
const engines = { before: pathToFileURL(resolve(baseline) + "/"), after: new URL("../dist/", import.meta.url) };
const project = createProject("Interview");
const timeline = timelineFromKeepRanges(project.id, "camera",
  Array.from({ length: pieces }, (_, i) => ({ start: 6 * i + 0.25, end: 6 * i + 5 })));
const detached = process.argv.includes("--detached");
if (detached) {
  timeline.tracks[1].clips = timeline.tracks[0].clips.map(c => ({ ...c, id: c.id + "_audio" }));
  for (const clip of timeline.tracks[0].clips) clip.volume = 0;
}
const captions = makeTrack("caption", "Subtitles");
captions.clips = timeline.tracks[0].clips.map(({ timelineIn }, i) => ({
  id: "line" + i, kind: "caption", timelineIn, timelineOut: timelineIn + 3, enabled: true, text: "Line " + i,
}));
const middle = Math.floor(pieces / 2);
const edits = {
  assemble: { timeline, firstCut: true },
  captions: { ops: [{ op: "addTrack", track: captions }] },
  correctLine: { ops: [{ op: "updateClip", clipId: captions.clips[middle].id, patch: { text: "Correction" } }] },
  adjustLevel: { ops: [{ op: "updateClip", clipId: timeline.tracks[detached ? 1 : 0].clips[middle].id, patch: { volume: 0.5 } }] },
  allLevels: { ops: timeline.tracks[detached ? 1 : 0].clips.map(c => ({ op: "updateClip", clipId: c.id, patch: { volume: 0.25 } })) },
  marker: { ops: [{ op: "addMarker", marker: { id: "note", time: 2, text: "Check" } }] },
  trim: { ops: [{ op: "rippleDelete", start: 0, end: 0.2 }] },
};

async function trial(base) {
  const { createApp } = await import(new URL("app.js", base));
  const { localUser } = await import(new URL("auth.js", base));
  const { proposeChange } = await import(new URL("services/changes.js", base));
  const dataDir = await mkdtemp(join(tmpdir(), "scarlet-edit-"));
  const { ctx } = createApp({ dataDir, skillsSeedDir: dataDir, env: { SCARLET_TELEMETRY_ENABLED: "false" }, log() {} });
  try {
    const user = localUser(ctx);
    const { id } = ctx.repos.projects.insert(structuredClone(project));
    ctx.repos.projects.putMedia(id, { id: "camera", kind: "video", path: "camera.mp4", name: "Camera", duration: pieces * 6 }, "ready");
    const times = {}, saved = {};
    for (const [description, body] of Object.entries(edits)) {
      const request = { description, autoApprove: true, ...structuredClone(body) };
      const start = performance.now();
      const { change } = proposeChange(ctx, user, id, request);
      times[description] = performance.now() - start;
      assert.equal(change.state, "approved");
      const { tracks, markers } = ctx.repos.versions.get(id, change.appliedVersion).timeline;
      const original = change.leftOut?.version && ctx.repos.versions.get(id, change.leftOut.version).timeline;
      saved[description] = { tracks, markers, ranges: change.ranges, joins: change.leftOut?.joins, original: original?.tracks };
    }
    assert.equal(saved.assemble.joins.length, pieces + 1);
    assert.equal(saved.correctLine.joins.length, 0);
    return { times, saved };
  } finally {
    await ctx.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}

const runs = { before: [], after: [] };
for (let i = 0; i <= pairs; i++) {
  const results = {};
  for (const name of i % 2 ? ["after", "before"] : ["before", "after"]) results[name] = await trial(engines[name]);
  assert.deepEqual(results.after.saved, results.before.saved);
  if (i) for (const name of Object.keys(engines)) runs[name].push(results[name].times); // One warmup pair.
}
const median = values => {
  values.sort((a, b) => a - b);
  return +((values[Math.floor((pairs - 1) / 2)] + values[Math.floor(pairs / 2)]) / 2).toFixed(2);
};
console.log({ pieces, pairs, detached, unit: "ms" });
console.table(Object.fromEntries(Object.keys(edits).map(edit => [edit, {
  before: median(runs.before.map(t => t[edit])), after: median(runs.after.map(t => t[edit])),
}])));
