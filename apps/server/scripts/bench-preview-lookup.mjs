// After building the server, run node apps/server/scripts/bench-preview-lookup.mjs.
// Time just the database lookup. File checks, decoding and drawing happen later.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../dist/db.js";
import { RenderQueue } from "../dist/services/renderQueue.js";

const root = mkdtempSync(join(tmpdir(), "scarlet-preview-lookup-"));
const db = openDb(join(root, "library.db"));
try {
  const { sql: index } = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'renders_covering_preview'").get();
  db.exec("DROP INDEX renders_covering_preview");
  const insert = db.prepare("INSERT INTO renders(id,project_id,key,version,kind,state,json,created_at) VALUES (?,?,?,?,?,?,?,?)");
  db.transaction(() => {
    for (let i = 0; i <= 900; i++) {
      const row = {
        id: "r" + i, projectId: "p", version: "v", key: "key" + i, kind: i === 900 ? "full" : i % 13 ? "playback" : "segment",
        state: i % 119 === 2 ? "failed" : "done", quality: i % 53 === 1 ? "delivery" : "preview", height: i % 7 ? 540 : 360,
        range: i === 900 ? null : { start: i * 4, end: i * 4 + 4 }, createdAt: new Date(100000000 + i * 1000).toISOString(),
        previewContentKey: "a".repeat(64), projectSettings: { width: 1920, height: 1080, fps: 30, sampleRate: 48000, audioChannels: 2 },
        path: "exports/" + i + ".mp4", progress: 1, hwaccel: "auto", finishedAt: "2026-12-04T11:10:20Z",
      };
      insert.run(row.id, row.projectId, row.key, row.version, row.kind, row.state, JSON.stringify(row), row.createdAt);
    }
  })();

  // Collect the actual conditions, ordering and parameters from the player.
  const queries = [];
  const renders = { select(where, args, order) {
    queries.push({ sql: "SELECT json FROM renders WHERE " + where + " ORDER BY " + order, args });
    return [];
  } };
  const queue = new RenderQueue({ repos: { renders }, shutdown: new AbortController().signal });
  for (let i = 0; i < 32; i++) {
    const t = (i * 107 % 900) * 4;
    await queue.coveringPreview({ id: "p" }, "v", { start: t + 0.1, end: t + 0.15 }, 480);
  }
  assert.equal(queries.length, 32);
  assert(queries.every(q => q.sql === queries[0].sql));
  let expected;
  const times = { original: [], indexed: [] };
  for (let pair = 0; pair < 5; pair++) {
    for (const mode of pair % 2 ? ["indexed", "original"] : ["original", "indexed"]) {
      db.exec("DROP INDEX IF EXISTS renders_covering_preview");
      if (mode === "indexed") db.exec(index);
      const statement = db.prepare(queries[0].sql);
      statement.all(...queries[0].args);
      const start = performance.now();
      const rows = queries.map(q => statement.all(...q.args));
      times[mode].push((performance.now() - start) / rows.length);
      expected ??= rows;
      assert.deepEqual(rows, expected);
    }
  }
  for (const [mode, runs] of Object.entries(times)) {
    console.log({ mode, medianMsPerLookup: [...runs].sort((a, b) => a - b)[2], runs });
  }
} finally {
  db.close();
  rmSync(root, { recursive: true, force: true });
}
