// node apps/server/scripts/bench-review-history.mjs <baseline apps/server/dist> [pairs=30] [requests=320]
// Time a library refresh and the workspace's three history reads after one request changes.
// Includes SQLite, request handling and response decoding. Excludes transport, rendering and paint.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createProject } from "@scarlet/timeline";

const [baseline, count = "30", size = "320"] = process.argv.slice(2);
const pairs = Number(count), requests = Number(size);
assert(baseline && Number.isSafeInteger(pairs) && pairs >= 20 && Number.isSafeInteger(requests) && requests > 0);
const project = createProject("Interview");
const author = { type: "human", name: "Editor" };
const instruction = "Correct the spelling of the company name in the captions.";

async function prepare(base, dataDir) {
  const { createApp } = await import(new URL("app.js", base));
  const { accessToken } = await import(new URL("auth.js", base));
  const { app, ctx } = createApp({ dataDir, skillsSeedDir: dataDir, env: { SCARLET_TELEMETRY_ENABLED: "false" }, log() {} });
  const { repos } = ctx;
  const { id } = repos.projects.insert(structuredClone(project));
  ctx.db.transaction(() => {
    for (let i = 0; i < requests; i++) {
      const createdAt = new Date(i * 1000).toISOString(), taskId = "task" + i, changeId = "change" + i;
      const ranges = Array.from({ length: i % 10 ? 3 : 80 }, (_, j) => ({ start: i * 10 + j, end: i * 10 + j + 0.8 }));
      repos.tasks.put({ id: taskId, projectId: id, state: "done", createdBy: author, kind: "edit", agent: "codex", instruction,
        context: { branch: "main", message: instruction }, createdAt, finishedAt: createdAt, summary: "Updated the captions.", changeIds: [changeId] });
      repos.taskEvents.append({ id: "event" + i, taskId, at: createdAt, type: "log", data: { kind: "editor_progress" }, text: "Editing captions" });
      repos.changes.put({ id: changeId, projectId: id, taskId, state: "approved", intent: "requested", description: "Corrected the captions.",
        fromVersion: "v" + i, toVersion: "v" + (i + 1), createdAt, author: { type: "agent", name: "Scarlet" }, ranges,
        timelineEdits: ranges.map(range => ({ range, label: "Caption", reason: "Fix a spelling error in the company name." })),
        ops: ranges.map((_, j) => ({ op: "updateClip", clipId: "caption" + j, patch: { text: "Corrected line " + j } })) });
      repos.notes.put({ id: "note" + i, projectId: id, version: "v" + (i + 1), changeId, createdAt, author, text: instruction, state: "resolved", time: i });
    }
    // The workspace reads hand-offs separately. Reading this one row must not
    // throw away the larger conversation the editor will need on the next refresh.
    repos.tasks.put({ id: "helper", projectId: id, state: "done", createdBy: author, kind: "hand_off", agent: "codex", instruction,
      context: { branch: "main", checksTaskId: "task0" }, createdAt: new Date(0).toISOString(), changeIds: [] });
  })();
  const headers = { Authorization: "Bearer " + accessToken(ctx) };
  const get = async (suffix = "") => {
    const response = await app.request("/api/projects" + (suffix ? "/" + id + "/" + suffix : ""), { headers });
    assert.equal(response.status, 200);
    return response.json();
  };
  return {
    update: i => repos.tasks.put({ ...repos.tasks.get("task0"), summary: "Corrected the opening line, revision " + i }),
    library: async () => (await get()).projects[0].pendingChanges,
    history: () => Promise.all([get("changes"), get("tasks?events=conversation"), get("notes")]),
    close: () => ctx.close(),
  };
}

const root = await mkdtemp(join(tmpdir(), "scarlet-history-"));
const engines = {}, times = {};
try {
  engines.before = await prepare(pathToFileURL(resolve(baseline) + "/"), join(root, "before"));
  engines.after = await prepare(new URL("../dist/", import.meta.url), join(root, "after"));
  for (let i = 0; i <= pairs; i++) {
    const values = {};
    for (const name of i % 2 ? ["before", "after"] : ["after", "before"]) {
      const run = engines[name];
      run.update(i);
      values[name] = {};
      for (const label of ["library", "history"]) {
        const start = performance.now();
        values[name][label] = await run[label]();
        if (i) (times[name + " " + label] ??= []).push(performance.now() - start); // One warm-up pair.
      }
    }
    assert.deepEqual(values.before, values.after);
    const [{ changes }, { tasks, conversation, handOffs }, { notes }] = values.after.history;
    for (const rows of [changes, tasks, notes]) assert.equal(rows.length, requests);
    assert.equal(tasks.find(task => task.id === "task0").summary, "Corrected the opening line, revision " + i);
    assert.equal(conversation.task0[0].text, "Editing captions");
    assert.deepEqual(handOffs.map(task => task.id), ["helper"]);
  }
  console.log({ requests, pairs, unit: "ms" });
  console.table(Object.fromEntries(Object.entries(times).map(([name, values]) => {
    values.sort((a, b) => a - b);
    return [name, { p50: +values[Math.ceil(pairs / 2) - 1].toFixed(2), p95: +values[Math.ceil(pairs * 0.95) - 1].toFixed(2) }];
  })));
} finally {
  for (const run of Object.values(engines)) await run.close();
  await rm(root, { recursive: true, force: true });
}
