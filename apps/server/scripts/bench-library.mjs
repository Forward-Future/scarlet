// Compare the first project list from two built engines, including review counts and poster checks.
// node apps/server/scripts/bench-library.mjs <baseline apps/server/dist> [pairs=20]
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createProject, timelineFromKeepRanges } from "@scarlet/timeline";
import { createApp } from "../dist/app.js";
import { localUser } from "../dist/auth.js";
import { proposeChange } from "../dist/services/changes.js";
import { createTask } from "../dist/services/tasks.js";
import { storeVersion } from "../dist/services/timeline.js";

const [baseline, size = "20"] = process.argv.slice(2);
const pairs = Number(size);
assert(baseline && Number.isSafeInteger(pairs) && pairs > 0);
const root = await mkdtemp(join(tmpdir(), "scarlet-library-"));
const options = { dataDir: root, skillsSeedDir: root, env: { SCARLET_TELEMETRY_ENABLED: "false" }, log() {} };

async function seed() {
  const { ctx } = createApp(options);
  try {
    const user = localUser(ctx);
    const author = { type: "human", id: user.id, name: user.name };
    for (let p = 0; p < 16; p++) {
      const { id } = ctx.repos.projects.insert(createProject("Interview " + p));
      const mediaId = "camera" + p;
      ctx.repos.projects.putMedia(id, { id: mediaId, kind: "video", path: "camera.mp4", name: "Camera", duration: 360 }, "ready");
      const cut = timelineFromKeepRanges(id, mediaId, Array.from({ length: 60 }, (_, i) => ({ start: i * 6, end: i * 6 + 5 })));
      const { version } = storeVersion(ctx, id, cut, { parent: null });
      ctx.repos.projects.update(id, { head: version });
      for (const [i, clip] of cut.tracks[0].clips.slice(0, 16).entries()) {
        const instruction = "Lower the volume of take " + i;
        const task = createTask(ctx, { projectId: id, kind: "edit", agent: "codex", instruction, createdBy: author });
        const { change } = proposeChange(ctx, user, id, {
          description: instruction, intent: "requested", taskId: task.id, autoApprove: true,
          ops: [{ op: "updateClip", clipId: clip.id, patch: { volume: 0.5 } }],
        });
        assert.equal(change.state, "approved");
        const waiting = i === 15 && p % 4 === 0;
        ctx.repos.tasks.put({ ...ctx.repos.tasks.get(task.id), ...(waiting
          ? { state: "waiting_for_user", question: "Should I lower the rest too?" }
          : { state: "done", finishedAt: new Date().toISOString() }) });
        ctx.repos.notes.put({ id: "note-" + p + "-" + i, projectId: id, version: change.toVersion,
          time: clip.timelineIn, author, text: instruction, state: "resolved", changeId: change.id });
      }
    }
  } finally { await ctx.close(); }
}

async function trial(base) {
  const { createApp } = await import(new URL("app.js", base));
  const { accessToken } = await import(new URL("auth.js", base));
  const app = createApp(options);
  try {
    const headers = { Authorization: "Bearer " + accessToken(app.ctx) };
    const start = performance.now();
    const response = await app.app.request("/api/projects", { headers });
    const { projects } = await response.json();
    const ms = performance.now() - start;
    assert.equal(response.status, 200);
    assert.equal(projects.length, 16);
    assert.equal(projects.filter(p => p.pendingChanges === 1).length, 4);
    assert.equal(projects.filter(p => p.pendingChanges === 0).length, 12);
    return { ms, projects };
  } finally { await app.ctx.close(); }
}

try {
  await seed();
  const engines = { before: pathToFileURL(resolve(baseline) + "/"), after: new URL("../dist/", import.meta.url) };
  const times = { before: [], after: [] };
  for (let i = 0; i <= pairs; i++) {
    const result = {};
    for (const name of i % 2 ? ["before", "after"] : ["after", "before"]) {
      result[name] = await trial(engines[name]);
      if (i) times[name].push(result[name].ms);
    }
    assert.deepEqual(result.before.projects, result.after.projects);
  }
  for (const [name, values] of Object.entries(times)) {
    values.sort((a, b) => a - b);
    const percentile = p => +values[Math.ceil(pairs * p) - 1].toFixed(2);
    console.log({ name, pairs, unit: "ms", p50: percentile(0.5), p95: percentile(0.95) });
  }
} finally { await rm(root, { recursive: true, force: true }); }
