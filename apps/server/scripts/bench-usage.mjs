// Compare the original Settings reads with the combined Usage report on the same built engine.
// Includes the database, request handling and JSON decoding. Excludes transport and display.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ScarletClient } from "@scarlet/shared";
import { createProject } from "@scarlet/timeline";
import { createApp } from "../dist/app.js";
import { accessToken } from "../dist/auth.js";

const root = await mkdtemp(join(tmpdir(), "scarlet-usage-"));
const { ctx, app } = createApp({ dataDir: root, skillsSeedDir: root, env: { SCARLET_TELEMETRY_ENABLED: "false" }, log() {} });
const client = new ScarletClient({ baseUrl: "https://fixture.test", token: accessToken(ctx), fetch: (input, init) => app.request(input, init) });
const pairs = 40;

async function separate() {
  const [project, library, trash] = await Promise.all([client.usage(), client.projects(), client.trash()]);
  const [agent, model, day] = await Promise.all([client.usage("agent"), client.usage("model"), client.usage("day")]);
  const used = new Set(project.groups.map(g => g.key));
  const projects = [library, trash].flatMap(list => list.projects
    .filter(p => used.has(p.id)).map(({ id, name }) => ({ id, name, trashed: list === trash })));
  return { ...project, projects, breakdowns: { agent: agent.groups, model: model.groups, day: day.groups } };
}

try {
  ctx.db.transaction(() => {
    for (let p = 0; p < 128; p++) {
      const { id } = ctx.repos.projects.insert(createProject("Episode " + p));
      for (let n = 0; n < p % 32; n++) {
        const task = { id: id + "-" + n, projectId: id, context: {}, agent: n % 2 ? "codex" : "claude" };
        ctx.repos.usage.record(task, { inputTokens: 1024, outputTokens: 200 + n, cacheReadTokens: 500, cacheWriteTokens: 10, reasoningTokens: 100 });
      }
      if (p % 9 === 0) ctx.repos.projects.softDelete(id);
    }
  })();
  const times = { separate: [], combined: [] };
  const reads = { separate, combined: () => client.usage("project", { report: true }) };
  for (let i = 0; i <= pairs; i++) {
    const result = {};
    for (const key of i % 2 ? ["separate", "combined"] : ["combined", "separate"]) {
      const start = performance.now();
      result[key] = await reads[key]();
      if (i) times[key].push(performance.now() - start);
      result[key].projects.sort((a, b) => a.id.localeCompare(b.id));
    }
    assert.equal(result.combined.total.runs, 1984);
    assert.equal(result.combined.projects.length, 124);
    assert.deepEqual(result.combined, result.separate);
  }
  for (const [name, samples] of Object.entries(times)) {
    samples.sort((a, b) => a - b);
    const ms = p => +samples[Math.ceil(samples.length * p) - 1].toFixed(2);
    console.log({ name, pairs, medianMs: ms(0.5), p95Ms: ms(0.95) });
  }
} finally {
  await ctx.close();
  await rm(root, { recursive: true, force: true });
}
