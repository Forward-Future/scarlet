import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createProject, emptyTimeline, type Project, type Timeline } from "@scarlet/timeline";
import type { Task } from "@scarlet/shared";
import { createApp, type ScarletApp } from "../app.js";
import type { Ctx } from "../context.js";
import { auditDialogueAudio } from "./dialogueRepeatAudit.js";
import { createTask } from "./tasks.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length) await cleanups.pop()!();
});

interface RecordedQuery {
  sql: string;
  params: unknown[];
}

function traceChangeQueries(ctx: Ctx) {
  const queries: RecordedQuery[] = [];
  const origPrepare = ctx.db.prepare.bind(ctx.db);
  const prepareSpy = vi.spyOn(ctx.db, "prepare").mockImplementation((sql: string) => {
    const stmt = origPrepare(sql);
    const isChangeLookup = /\b(?:FROM|JOIN)\s+changes\b/i.test(sql) && !/\bFROM\s+timeline_versions\b/i.test(sql);
    if (!isChangeLookup) return stmt;
    return {
      run: (...params: unknown[]) => {
        queries.push({ sql, params });
        return stmt.run(...params);
      },
      get: (...params: unknown[]) => {
        queries.push({ sql, params });
        return stmt.get(...params);
      },
      all: (...params: unknown[]) => {
        queries.push({ sql, params });
        return stmt.all(...params);
      },
      iterate: (...params: unknown[]) => {
        queries.push({ sql, params });
        return stmt.iterate(...params);
      },
    } as ReturnType<Ctx["db"]["prepare"]>;
  });
  const getSpy = vi.spyOn(ctx.repos.changes, "get");
  const parseSpy = vi.spyOn(ctx.repos.changes, "parse");
  return {
    queries,
    getSpy,
    parseSpy,
    restore() {
      prepareSpy.mockRestore();
      getSpy.mockRestore();
      parseSpy.mockRestore();
    },
  };
}

function timelineWithGaps(projectId: string, version: string, parent: string | null, gaps: ReadonlyArray<readonly [number, number]>, duration = 160): Timeline {
  const base = emptyTimeline(projectId);
  const clips: Timeline["tracks"][number]["clips"] = [];
  let sourceCursor = 0;
  let timelineCursor = 0;
  let clipIndex = 0;
  const pushSegment = (from: number, to: number) => {
    if (to <= from) return;
    clips.push({
      id: `clip_${version}_${clipIndex++}`,
      kind: "media",
      mediaId: "m1",
      sourceIn: from,
      sourceOut: to,
      timelineIn: timelineCursor,
      enabled: true,
      volume: 1,
      speed: 1,
      fadeIn: 0,
      fadeOut: 0,
    });
    timelineCursor += to - from;
  };
  for (const [out, inn] of gaps) {
    pushSegment(sourceCursor, out);
    sourceCursor = inn;
  }
  pushSegment(sourceCursor, duration);
  return {
    ...base,
    version,
    parent,
    tracks: base.tracks.map(track => (track.id === "a1" ? { ...track, clips } : track)),
  };
}

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-repeat-audit-batch-"));
  const workspace: ScarletApp = createApp({ dataDir: join(dir, "library"), skillsSeedDir: join(dir, "empty"), env: {}, log: () => {} });
  cleanups.push(async () => {
    await workspace.ctx.close();
    await rm(dir, { recursive: true, force: true });
  });
  const { ctx } = workspace;
  const inserted = ctx.repos.projects.insert(createProject("AuditBatch"));
  ctx.repos.projects.putMedia(
    inserted.id,
    { id: "m1", name: "m1", path: "m1.wav", kind: "audio", hasAudio: true, duration: 160, transcriptId: "trs_m1" },
    "ready",
  );
  const words = Array.from({ length: 160 }, (_, i) => ({ text: `token${i}`, start: i + 0.1, end: i + 0.9 }));
  ctx.repos.transcripts.put({
    id: "trs_m1",
    projectId: inserted.id,
    mediaId: "m1",
    language: "en",
    segments: [{ id: "seg_0", start: 0, end: 160, text: words.map(w => w.text).join(" "), words }],
  });
  const project: Project = ctx.repos.projects.get(inserted.id)!;
  const task: Task = createTask(ctx, {
    projectId: project.id,
    kind: "edit",
    agent: "codex",
    instruction: "Check cuts",
    context: {},
    createdBy: { type: "human", name: "Editor" },
  });
  let seq = 0;
  const at = () => new Date(Date.UTC(2026, 11, 25, 0, 0, ++seq)).toISOString();
  const saveVersion = (version: string, parent: string | null, changeId: string | null, gaps: ReadonlyArray<readonly [number, number]>) => {
    const timeline = timelineWithGaps(project.id, version, parent, gaps);
    ctx.repos.versions.insert({ version, projectId: project.id, parent, timeline, changeId, createdAt: at() });
    return timeline;
  };
  const insertChange = (id: string, doc: Record<string, unknown>, state = "ready", projectId = project.id) => {
    ctx.db
      .prepare("INSERT INTO changes (id, project_id, state, json, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(id, projectId, state, JSON.stringify({ id, projectId, ...doc }), at());
  };
  const runAudit = async (tl: Timeline) => {
    const result = await auditDialogueAudio(ctx, project, tl, task, new AbortController().signal);
    return result.fragments.map(f => [f.out, f.in] as const);
  };
  return { ctx, project, saveVersion, insertChange, runAudit, at };
}

describe("cutToolJoins batched changes lookup", () => {
  it("runs one PK-seeking query across lineage, matches cutReasons shapes, and preserves history order and cache", async () => {
    const { ctx, project, saveVersion, insertChange, runAudit, at } = await setup();

    // Seed skewed rows so ANALYZE reflects a realistic project-heavy table.
    const bulk = ctx.db.prepare("INSERT INTO changes (id, project_id, state, json, created_at) VALUES (?, ?, ?, ?, ?)");
    ctx.db.transaction(() => {
      for (let i = 0; i < 500; i++) {
        const id = `chg_bulk_${i}`;
        const owner = i < 480 ? project.id : "proj_unrelated";
        bulk.run(id, owner, "approved", JSON.stringify({ id, projectId: owner, cutReasons: [] }), at());
      }
    })();

    ctx.repos.changes.put({
      id: "chg_cut",
      projectId: project.id,
      intent: "requested",
      fromVersion: "v0",
      toVersion: "v1",
      description: "Dialogue cut",
      author: { type: "agent", name: "Scarlet" },
      state: "approved",
      ops: [],
      ranges: [],
      renders: [],
      createdAt: at(),
      cutReasons: [{ start: 10, end: 12, reason: "False start" }],
    });
    ctx.repos.changes.put({
      id: "chg_empty",
      projectId: project.id,
      intent: "requested",
      fromVersion: "v1",
      toVersion: "v2",
      description: "Empty reasons",
      author: { type: "agent", name: "Scarlet" },
      state: "approved",
      ops: [],
      ranges: [],
      renders: [],
      createdAt: at(),
      cutReasons: [],
    });
    insertChange("chg_missing_field", {});
    insertChange("chg_null_field", { cutReasons: null });
    insertChange("chg_str_array", { cutReasons: "[1,2]" });
    insertChange("chg_str_plain", { cutReasons: "abc" });
    insertChange("chg_obj", { cutReasons: { a: 1 } });
    insertChange("chg_num", { cutReasons: 42 });
    // Matches ChangesRepo.get(changeId), which looks up by PK without filtering by project_id.
    insertChange("chg_other_project", { cutReasons: [{ start: 130, end: 132, reason: "Cross-project row" }] }, "ready", "proj_other");
    insertChange("chg_unreachable", { cutReasons: [{ start: 2, end: 4, reason: "Other branch" }] });

    saveVersion("v0", null, null, []);
    saveVersion("v_sibling", "v0", "chg_unreachable", [[2, 4]]);
    saveVersion("v1", "v0", "chg_cut", [[10, 12]]);
    // Keeps [10, 12] across a later non-cut change (must stay attributed to chg_cut via unshift order).
    saveVersion("v2", "v1", "chg_empty", [[10, 12], [20, 22]]);
    // Duplicate changeId across versions must be deduplicated in the batched query.
    saveVersion("v3", "v2", "chg_cut", [[10, 12], [20, 22], [30, 32]]);
    saveVersion("v4", "v3", null, [[10, 12], [20, 22], [30, 32], [40, 42]]);
    saveVersion("v5", "v4", "", [[10, 12], [20, 22], [30, 32], [40, 42], [50, 52]]);
    saveVersion("v6", "v5", "chg_missing_field", [[10, 12], [20, 22], [30, 32], [40, 42], [50, 52], [60, 62]]);
    saveVersion("v7", "v6", "chg_null_field", [[10, 12], [20, 22], [30, 32], [40, 42], [50, 52], [60, 62], [70, 72]]);
    saveVersion("v8", "v7", "chg_missing_row", [[10, 12], [20, 22], [30, 32], [40, 42], [50, 52], [60, 62], [70, 72], [80, 82]]);
    saveVersion("v9", "v8", "chg_str_array", [[10, 12], [20, 22], [30, 32], [40, 42], [50, 52], [60, 62], [70, 72], [80, 82], [90, 92]]);
    saveVersion("v10", "v9", "chg_str_plain", [[10, 12], [20, 22], [30, 32], [40, 42], [50, 52], [60, 62], [70, 72], [80, 82], [90, 92], [100, 102]]);
    saveVersion("v11", "v10", "chg_obj", [[10, 12], [20, 22], [30, 32], [40, 42], [50, 52], [60, 62], [70, 72], [80, 82], [90, 92], [100, 102], [110, 112]]);
    saveVersion("v12", "v11", "chg_num", [[10, 12], [20, 22], [30, 32], [40, 42], [50, 52], [60, 62], [70, 72], [80, 82], [90, 92], [100, 102], [110, 112], [120, 122]]);
    saveVersion("v13", "v12", "chg_other_project", [[10, 12], [20, 22], [30, 32], [40, 42], [50, 52], [60, 62], [70, 72], [80, 82], [90, 92], [100, 102], [110, 112], [120, 122], [130, 132]]);
    // Non-cut join kept across a later cut-tool version must stay flagged (not attributed to the later version).
    saveVersion("v14", "v13", "chg_empty", [[10, 12], [20, 22], [30, 32], [40, 42], [50, 52], [60, 62], [70, 72], [80, 82], [90, 92], [100, 102], [110, 112], [120, 122], [130, 132], [140, 142]]);
    saveVersion("v15", "v14", "chg_cut", [[10, 12], [20, 22], [30, 32], [40, 42], [50, 52], [60, 62], [70, 72], [80, 82], [90, 92], [100, 102], [110, 112], [120, 122], [130, 132], [140, 142]]);
    // Moving [30, 32] -> [30, 33] in a non-cut version makes the moved join flagged.
    const head = saveVersion("v16", "v15", "chg_empty", [[10, 12], [20, 22], [30, 33], [40, 42], [50, 52], [60, 62], [70, 72], [80, 82], [90, 92], [100, 102], [110, 112], [120, 122], [130, 132], [140, 142]]);

    const expectedFragments = [
      [20, 22],
      [30, 33],
      [40, 42],
      [50, 52],
      [60, 62],
      [70, 72],
      [80, 82],
      [90, 92],
      [100, 102],
      [110, 112],
      [120, 122],
      [140, 142],
    ];

    const trace = traceChangeQueries(ctx);
    const fragments = await runAudit(head);
    trace.restore();

    expect(fragments).toEqual(expectedFragments);
    expect(trace.getSpy).not.toHaveBeenCalled();
    expect(trace.parseSpy).not.toHaveBeenCalled();
    expect(trace.queries).toHaveLength(1);

    const { sql, params } = trace.queries[0]!;
    expect(sql).not.toMatch(/INDEXED BY/i);
    expect(sql).toContain("json_array_length(c.json, '$.cutReasons')");
    expect(sql).not.toContain("json_extract(");

    const queriedIds = JSON.parse(params[0] as string) as string[];
    expect(queriedIds.slice().sort()).toEqual([
      "chg_cut",
      "chg_empty",
      "chg_missing_field",
      "chg_missing_row",
      "chg_null_field",
      "chg_num",
      "chg_obj",
      "chg_other_project",
      "chg_str_array",
      "chg_str_plain",
    ]);
    expect(new Set(queriedIds).size).toBe(queriedIds.length);

    const planOf = (bound: string) =>
      (ctx.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(bound) as Array<{ detail: string }>)
        .map(row => row.detail)
        .join("; ");
    const assertPkSeek = (plan: string) => {
      expect(plan).toContain("SEARCH c USING INDEX sqlite_autoindex_changes_1 (id=?)");
      expect(plan).not.toMatch(/\bSCAN\s+c\b/);
      expect(plan).not.toMatch(/\bchanges_(?:project_state|by_task|state)\b/);
    };

    expect(ctx.db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'sqlite_stat1'").get()).toBeUndefined();
    assertPkSeek(planOf(params[0] as string));

    ctx.db.exec("ANALYZE");
    expect(ctx.db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'sqlite_stat1'").get()).toBeDefined();
    assertPkSeek(planOf(params[0] as string));
    assertPkSeek(planOf(JSON.stringify(Array.from({ length: 200 }, (_, i) => `chg_bulk_${i}`))));

    // Second audit reuses joinsOfVersion (no versions.get reads) and still issues one batched query.
    const versionsGet = vi.spyOn(ctx.repos.versions, "get");
    const secondTrace = traceChangeQueries(ctx);
    const secondFragments = await runAudit(head);
    secondTrace.restore();

    expect(secondFragments).toEqual(expectedFragments);
    expect(versionsGet).not.toHaveBeenCalled();
    expect(secondTrace.queries).toHaveLength(1);
  });

  it("issues zero changes queries when no reachable version has a non-empty changeId", async () => {
    const { ctx, project, saveVersion, insertChange, runAudit } = await setup();
    insertChange("chg_unused", { cutReasons: [{ start: 10, end: 12, reason: "Unused" }] });
    saveVersion("v0", null, null, []);
    saveVersion("v1", "v0", null, [[10, 12]]);
    const head = saveVersion("v2", "v1", "", [[10, 12], [20, 22]]);

    const trace = traceChangeQueries(ctx);
    const fragments = await runAudit(head);
    expect(fragments).toEqual([[10, 12], [20, 22]]);
    expect(trace.queries).toHaveLength(0);
    expect(trace.getSpy).not.toHaveBeenCalled();

    const unsaved = timelineWithGaps(project.id, "v_outside", "v2", [[10, 12]]);
    expect(await runAudit(unsaved)).toEqual([[10, 12]]);
    expect(trace.queries).toHaveLength(0);
  });

  it("stops at a missing saved version without querying its changeId or earlier ancestors", async () => {
    const { ctx, saveVersion, insertChange, runAudit } = await setup();
    insertChange("chg_root", { cutReasons: [{ start: 1, end: 2, reason: "Root" }] });
    insertChange("chg_before", { cutReasons: [{ start: 10, end: 12, reason: "Before" }] });
    insertChange("chg_missing", { cutReasons: [{ start: 20, end: 22, reason: "Missing" }] });
    insertChange("chg_head", { cutReasons: [] });

    saveVersion("v0", null, "chg_root", []);
    saveVersion("v1", "v0", "chg_before", [[10, 12]]);
    saveVersion("v2", "v1", "chg_missing", [[10, 12], [20, 22]]);
    const head = saveVersion("v3", "v2", "chg_head", [[10, 12], [20, 22], [30, 32]]);

    const origGet = ctx.repos.versions.get.bind(ctx.repos.versions);
    vi.spyOn(ctx.repos.versions, "get").mockImplementation((projectId, version, priorOf) =>
      version === "v2" ? null : origGet(projectId, version, priorOf),
    );

    const trace = traceChangeQueries(ctx);
    const fragments = await runAudit(head);
    trace.restore();

    expect(fragments).toEqual([[10, 12], [20, 22], [30, 32]]);
    expect(trace.queries).toHaveLength(1);
    expect(JSON.parse(trace.queries[0]!.params[0] as string)).toEqual(["chg_head"]);

    // When the only reachable version before the missing parent has no changeId, issue zero queries.
    const second = await setup();
    second.insertChange("chg_past_gap", { cutReasons: [{ start: 10, end: 12, reason: "Past gap" }] });
    second.saveVersion("m0", null, "chg_past_gap", [[10, 12]]);
    second.saveVersion("m1", "m0", "chg_past_gap", [[10, 12]]);
    const headNoChange = second.saveVersion("m2", "m1", null, [[10, 12]]);
    const secondOrigGet = second.ctx.repos.versions.get.bind(second.ctx.repos.versions);
    vi.spyOn(second.ctx.repos.versions, "get").mockImplementation((projectId, version, priorOf) =>
      version === "m1" ? null : secondOrigGet(projectId, version, priorOf),
    );
    const secondTrace = traceChangeQueries(second.ctx);
    expect(await second.runAudit(headNoChange)).toEqual([[10, 12]]);
    expect(secondTrace.queries).toHaveLength(0);
  });

  it("preserves the cycle guard on cyclic version parents", async () => {
    const { ctx, project, saveVersion, insertChange, runAudit } = await setup();
    insertChange("chg_a", { cutReasons: [{ start: 10, end: 12, reason: "A" }] });
    insertChange("chg_b", { cutReasons: [] });
    saveVersion("va", null, "chg_a", [[10, 12]]);
    const vb = saveVersion("vb", "va", "chg_b", [[10, 12], [20, 22]]);
    ctx.db.prepare("UPDATE timeline_versions SET parent = ? WHERE project_id = ? AND version = ?").run("vb", project.id, "va");

    const trace = traceChangeQueries(ctx);
    const fragments = await runAudit(vb);
    expect(fragments).toEqual([[20, 22]]);
    expect(trace.queries).toHaveLength(1);
    expect((JSON.parse(trace.queries[0]!.params[0] as string) as string[]).sort()).toEqual(["chg_a", "chg_b"]);
  });
});
