import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { Task } from "@scarlet/shared";
import { createProject } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "../app.js";
import type { Ctx } from "../context.js";
import { Statement } from "../db.js";
import { unusedGraphics } from "./storage.js";

const HASH = "a".repeat(64);
const OLD = "2020-01-01T00:00:00.000Z";
const NOW = Date.parse("2026-12-25T12:00:00.000Z");

let workspace: ScarletApp;
let root: string;
let id: string;
const extraRoots: string[] = [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "scarlet-drafts-test-"));
  workspace = createApp({ dataDir: root, skillsSeedDir: join(root, "empty-seed"), env: {}, log() {} });
  id = workspace.ctx.repos.projects.insert(createProject("Draft scan")).id;
  workspace.ctx.paths.ensureProject(id);
});

afterEach(async () => {
  await workspace.ctx.close();
  rmSync(root, { recursive: true, force: true });
  for (const dir of extraRoots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function addGraphic(
  ctx: Ctx,
  projectId: string,
  mediaId: string,
  opts: { packed?: boolean; packedBytes?: string; original?: boolean; taskId?: string; createdAt?: string } = {},
) {
  const dir = ctx.paths.media(projectId);
  const path = `${mediaId}.mov`;
  const packed = opts.packed ?? false;
  const original = opts.original ?? !packed;
  ctx.db.prepare("INSERT INTO media (id,project_id,status,json,created_at) VALUES (?,?,?,?,?)").run(
    mediaId,
    projectId,
    "ready",
    JSON.stringify({
      id: mediaId,
      kind: "graphic",
      name: path,
      path,
      hash: HASH,
      provenance: { by: "agent", ...(opts.taskId ? { taskId: opts.taskId } : {}) },
      graphic: { source: `graphics/gfx_${mediaId.replace(/[^a-zA-Z0-9]/g, "")}/index.html` },
    }),
    opts.createdAt ?? OLD,
  );
  if (original) writeFileSync(join(dir, path), "raw");
  if (packed) writeFileSync(join(dir, `${path}.zst`), opts.packedBytes ?? "packed");
}

function addTask(ctx: Ctx, projectId: string, taskId: string, state: Task["state"], extraJson?: string) {
  const json = extraJson ?? JSON.stringify({
    id: taskId,
    projectId,
    kind: "edit",
    agent: "codex",
    state,
    instruction: "Draw",
    context: {},
    hostId: null,
    changeIds: [],
    question: null,
    summary: null,
    createdBy: { type: "human", name: "Editor" },
    createdAt: OLD,
  });
  ctx.db.prepare("INSERT INTO tasks (id,project_id,kind,agent,state,json,created_at) VALUES (?,?,?,?,?,?,?)")
    .run(taskId, projectId, "edit", "codex", state, json, OLD);
}

function traceQueries<T>(ctx: Ctx, fn: () => T): { result: T; executed: string[] } {
  const executed: string[] = [];
  const stmtSql = new WeakMap<Statement, string>();
  const origPrepare = ctx.db.prepare.bind(ctx.db);
  const origGet = Statement.prototype.get;
  const origAll = Statement.prototype.all;
  const origIterate = Statement.prototype.iterate;
  ctx.db.prepare = (sql: string) => {
    const stmt = origPrepare(sql);
    stmtSql.set(stmt, sql.replace(/\s+/g, " ").trim());
    return stmt;
  };
  const wrap = <A extends unknown[], R>(orig: (this: Statement, ...args: A) => R) => function (this: Statement, ...args: A): R {
    const sql = stmtSql.get(this);
    if (sql) executed.push(sql);
    return orig.apply(this, args);
  };
  Statement.prototype.get = wrap(origGet);
  Statement.prototype.all = wrap(origAll);
  Statement.prototype.iterate = wrap(origIterate);
  try {
    return { result: fn(), executed };
  } finally {
    ctx.db.prepare = origPrepare;
    Statement.prototype.get = origGet;
    Statement.prototype.all = origAll;
    Statement.prototype.iterate = origIterate;
  }
}

it("protects standard-ID drafts matched by uppercase and wildcard chars across changes, notes, and pending tasks without LIKE scans", () => {
  const { ctx } = workspace;
  const ids = [
    "med_c1", "med_c2", "med_c3",
    "med_n1", "med_n2",
    "med_t1", "med_t2",
    "med_done", "med_free", "med_k",
  ];
  for (const mediaId of ids) addGraphic(ctx, id, mediaId);

  const insChange = ctx.db.prepare("INSERT INTO changes (id,project_id,state,json,created_at) VALUES (?,?,?,?,?)");
  insChange.run("ch_case", id, "approved", '{"ref":"MED_C1","kelvin":"med_\u212A"}', OLD);
  insChange.run("ch_wild", id, "approved", '{"a":"med-c2","b":"med😀c3"}', OLD);

  const insNote = ctx.db.prepare("INSERT INTO notes (id,project_id,state,json,created_at) VALUES (?,?,?,?,?)");
  insNote.run("nt_open", id, "open", '{"ref":"MED_N1"}', OLD);
  insNote.run("nt_closed", id, "done", '{"ref":"med-n2"}', OLD);

  addTask(ctx, id, "tsk_q", "queued", '{"ref":"MED_T1"}');
  addTask(ctx, id, "tsk_w", "waiting_for_user", '{"ref":"med-t2"}');
  addTask(ctx, id, "tsk_done", "done", '{"ref":"med_done"}');

  const { result, executed } = traceQueries(ctx, () => unusedGraphics(ctx, id));
  expect(result.map(d => d.mediaId)).toEqual(["med_done", "med_free", "med_k"]);
  expect(executed.filter(sql => /\bFROM (changes|notes|tasks)\b/.test(sql) && /\bLIKE\b/.test(sql))).toEqual([]);
  expect(executed.filter(sql => sql.startsWith("SELECT json FROM changes"))).toHaveLength(1);
  expect(executed.filter(sql => sql.startsWith("SELECT json FROM notes"))).toHaveLength(1);
  expect(executed.filter(sql => sql.startsWith("SELECT json FROM tasks"))).toHaveLength(1);
});

it("protects standard-ID drafts in raw newline and overlapping malformed JSON across changes, notes, and pending tasks", () => {
  const { ctx } = workspace;
  // Drop JSON-inspecting indexes and triggers in this isolated DB so raw malformed rows can be inserted directly.
  for (const row of ctx.db.prepare(
    `SELECT type, name FROM sqlite_schema
      WHERE tbl_name IN ('changes', 'notes', 'tasks')
        AND type IN ('index', 'trigger')
        AND sql LIKE '%json_%'`,
  ).all() as Array<{ type: string; name: string }>) {
    ctx.db.exec(`DROP ${row.type} "${row.name}"`);
  }

  for (const mediaId of ["med_c1", "med_c2", "med_c3", "med_n1", "med_n2", "med_n3", "med_t1", "med_t2", "med_t3", "med_free"]) {
    addGraphic(ctx, id, mediaId);
  }
  ctx.db.prepare("INSERT INTO changes (id,project_id,state,json,created_at) VALUES (?,?,?,?,?)")
    .run("ch_raw", id, "approved", '"med\nc1"med_c2"med_c3"', OLD);
  ctx.db.prepare("INSERT INTO notes (id,project_id,state,json,created_at) VALUES (?,?,?,?,?)")
    .run("nt_raw", id, "resolved", '"med\nn1"med_n2"med_n3"', OLD);
  addTask(ctx, id, "tsk_raw_nl", "claimed", '"med\nt1"');
  addTask(ctx, id, "tsk_raw_ov", "running", '"med_t2"med_t3"');

  const { result, executed } = traceQueries(ctx, () => unusedGraphics(ctx, id));
  expect(result.map(d => d.mediaId)).toEqual(["med_free"]);
  expect(executed.filter(sql => /\bFROM (changes|notes|tasks)\b/.test(sql) && /\bLIKE\b/.test(sql))).toEqual([]);
});

it("stops scanning early once all standard-ID drafts are accounted for and keeps cached iterators reusable", () => {
  const { ctx } = workspace;
  addGraphic(ctx, id, "med_a1");
  const insChange = ctx.db.prepare("INSERT INTO changes (id,project_id,state,json,created_at) VALUES (?,?,?,?,?)");
  insChange.run("ch_1", id, "approved", '{"ref":"MED_A1"}', OLD);
  insChange.run("ch_2", id, "approved", '{"ref":"other"}', OLD);

  const first = traceQueries(ctx, () => unusedGraphics(ctx, id));
  expect(first.result).toEqual([]);
  expect(first.executed.filter(sql => sql.startsWith("SELECT json FROM changes"))).toHaveLength(1);
  expect(first.executed.filter(sql => sql.startsWith("SELECT json FROM notes"))).toHaveLength(0);
  expect(first.executed.filter(sql => sql.startsWith("SELECT json FROM tasks"))).toHaveLength(0);

  // Re-running after an early break must reuse the cached statement cleanly.
  addGraphic(ctx, id, "med_a2");
  expect(unusedGraphics(ctx, id).map(d => d.mediaId)).toEqual(["med_a2"]);
});

it("skips reference scans completely when all drafts are filtered out by age", () => {
  const { ctx } = workspace;
  addGraphic(ctx, id, "med_recent", { createdAt: new Date(NOW - 60_000).toISOString() });
  const { result, executed } = traceQueries(ctx, () => unusedGraphics(ctx, id, { olderThanMs: 3_600_000, nowMs: NOW }));
  expect(result).toEqual([]);
  expect(executed.filter(sql => /^SELECT json FROM (changes|notes|tasks)\b/.test(sql))).toEqual([]);
});

it("falls back to LIKE for non-standard IDs while preserving output order", () => {
  const { ctx } = workspace;
  for (const mediaId of ["med_keep-1", "med_foo-bar", "med_note_old", "med_task-pend", "med_std1", "med_keep_2"]) {
    addGraphic(ctx, id, mediaId);
  }
  ctx.db.prepare("INSERT INTO changes (id,project_id,state,json,created_at) VALUES (?,?,?,?,?)")
    .run("ch_1", id, "approved", '{"ref":"MED_FOO-BAR"}', OLD);
  ctx.db.prepare("INSERT INTO notes (id,project_id,state,json,created_at) VALUES (?,?,?,?,?)")
    .run("nt_1", id, "resolved", '{"ref":"med-note-old"}', OLD);
  addTask(ctx, id, "tsk_1", "waiting_for_user", '{"ref":"med_task-pend"}');

  const { result, executed } = traceQueries(ctx, () => unusedGraphics(ctx, id));
  expect(result.map(d => d.mediaId)).toEqual(["med_keep-1", "med_std1", "med_keep_2"]);
  expect(executed.filter(sql => sql.includes("FROM changes") && sql.includes("LIKE")).length).toBeGreaterThan(0);
  expect(executed.filter(sql => sql.includes("FROM notes") && sql.includes("LIKE")).length).toBeGreaterThan(0);
  expect(executed.filter(sql => sql.includes("FROM tasks") && sql.includes("LIKE")).length).toBeGreaterThan(0);
});

it("memoizes unfinishedRequest per distinct taskId for finished, active, and missing tasks", () => {
  const { ctx } = workspace;
  addTask(ctx, id, "tsk_done1", "done");
  addTask(ctx, id, "tsk_done2", "done");
  addTask(ctx, id, "tsk_wait1", "waiting_for_user");

  for (let i = 0; i < 6; i++) addGraphic(ctx, id, `med_d${i}`, { taskId: i % 2 === 0 ? "tsk_done1" : "tsk_done2" });
  for (let i = 0; i < 4; i++) addGraphic(ctx, id, `med_w${i}`, { taskId: "tsk_wait1" });
  for (let i = 0; i < 3; i++) addGraphic(ctx, id, `med_m${i}`, { taskId: "tsk_missing" });

  const { result, executed } = traceQueries(ctx, () => unusedGraphics(ctx, id));
  expect(result.map(d => d.mediaId)).toEqual([
    "med_d0", "med_d1", "med_d2", "med_d3", "med_d4", "med_d5",
    "med_m0", "med_m1", "med_m2",
  ]);
  expect(executed.filter(sql => sql.includes("FROM tasks WHERE id = ?"))).toHaveLength(4);
  expect(executed.filter(sql => sql.includes("FROM tasks") && sql.includes("resumeRootId"))).toHaveLength(3);
});

it("builds the packed graphic collision map lazily and scans media once for many packed drafts", () => {
  const { ctx } = workspace;
  addGraphic(ctx, id, "med_raw", { packed: false });
  addGraphic(ctx, id, "med_both", { packed: true, original: true });
  addGraphic(ctx, id, "med_empty", { packed: true, packedBytes: "" });

  const noPacked = traceQueries(ctx, () => unusedGraphics(ctx, id));
  expect(noPacked.result.map(d => d.mediaId)).toEqual(["med_raw"]);
  expect(noPacked.executed.filter(sql => sql.includes("FROM media") && sql.includes("LIKE '%.mov.zst'"))).toHaveLength(0);

  for (let i = 0; i < 10; i++) addGraphic(ctx, id, `med_p${i}`, { packed: true });
  const manyPacked = traceQueries(ctx, () => unusedGraphics(ctx, id));
  expect(manyPacked.result).toHaveLength(11);
  expect(manyPacked.executed.filter(sql => sql.includes("FROM media") && sql.includes("LIKE '%.mov.zst'"))).toHaveLength(1);
});

it("detects packed path collisions across ASCII case, in-project/global paths, removed/trashed rows, and literal 'many' IDs", async () => {
  const accentedRoot = mkdtempSync(join(tmpdir(), "scarlet-CAFÉ-drafts-"));
  extraRoots.push(accentedRoot);
  const app = createApp({ dataDir: accentedRoot, skillsSeedDir: join(accentedRoot, "empty-seed"), env: {}, log() {} });
  const { ctx } = app;
  try {
    const p1 = ctx.repos.projects.insert(createProject("Main")).id;
    const p2 = ctx.repos.projects.insert(createProject("Other")).id;
    const pTrashed = ctx.repos.projects.insert(createProject("Trashed")).id;
    ctx.paths.ensureProject(p1);
    ctx.paths.ensureProject(p2);
    ctx.paths.ensureProject(pTrashed);
    const mediaDir = ctx.paths.media(p1);
    const ins = ctx.db.prepare("INSERT INTO media (id,project_id,status,removed_at,json,created_at) VALUES (?,?,?,?,?,?)");

    for (const key of [
      "med_local",
      "med_otherrel",
      "med_sameabs",
      "med_crossabs",
      "med_nonascii",
      "med_removed",
      "med_failed",
      "med_trashed",
      "med_many1",
      "med_many2",
      "med_free",
    ]) addGraphic(ctx, p1, key, { packed: true });

    // Non-text $.path values must be ignored cleanly.
    ins.run("med_nullpath", p1, "ready", null, JSON.stringify({ path: null }), OLD);
    ins.run("med_numpath", p1, "ready", null, JSON.stringify({ path: 123 }), OLD);
    ins.run("med_objpath", p1, "ready", null, JSON.stringify({ path: {} }), OLD);

    // Same-project relative path matches ASCII case-insensitively.
    ins.run("med_col_local", p1, "ready", null, JSON.stringify({ path: "MED_LOCAL.MOV.ZST" }), OLD);
    // Relative path in another project must NOT collide.
    ins.run("med_col_otherrel", p2, "ready", null, JSON.stringify({ path: "med_otherrel.mov.zst" }), OLD);
    // Same-project row referencing absolute archive path must collide via global map.
    ins.run("med_col_sameabs", p1, "ready", null, JSON.stringify({ path: resolve(mediaDir, "med_sameabs.mov.zst") }), OLD);
    // Cross-project absolute path: ASCII case folded ("CAFÉ" -> "cafÉ") collides; non-ASCII ("É" -> "é") does NOT collide.
    const crossAbs = resolve(mediaDir, "med_crossabs.mov.zst").replace("CAFÉ", "cafÉ");
    ins.run("med_col_crossabs", p2, "ready", null, JSON.stringify({ path: crossAbs }), OLD);
    const nonAsciiAbs = resolve(mediaDir, "med_nonascii.mov.zst").replace("CAFÉ", "café");
    expect(nonAsciiAbs).not.toBe(resolve(mediaDir, "med_nonascii.mov.zst"));
    ins.run("med_col_nonascii", p2, "ready", null, JSON.stringify({ path: nonAsciiAbs }), OLD);

    // Soft-removed, failed, and soft-deleted-project rows still collide.
    ins.run("med_col_removed", p1, "ready", OLD, JSON.stringify({ path: "med_removed.mov.zst" }), OLD);
    ins.run("med_col_failed", p1, "failed", null, JSON.stringify({ path: "med_failed.mov.zst" }), OLD);
    ins.run("med_col_trashed", pTrashed, "ready", null, JSON.stringify({ path: resolve(mediaDir, "med_trashed.mov.zst") }), OLD);
    ctx.repos.projects.softDelete(pTrashed);

    // Literal "many" media ID must not confuse the MANY collision sentinel.
    ins.run("many", p1, "ready", null, JSON.stringify({ path: "med_many1.mov.zst" }), OLD);
    ins.run("med_many_dup1", p1, "ready", null, JSON.stringify({ path: "med_many2.mov.zst" }), OLD);
    ins.run("med_many_dup2", p1, "ready", null, JSON.stringify({ path: "med_many2.mov.zst" }), OLD);

    const { result, executed } = traceQueries(ctx, () => unusedGraphics(ctx, p1));
    expect(result.map(d => d.mediaId)).toEqual(["med_otherrel", "med_nonascii", "med_free"]);
    expect(executed.filter(sql => sql.includes("FROM media") && sql.includes("LIKE '%.mov.zst'"))).toHaveLength(1);
  } finally {
    await ctx.close();
  }
});
