import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { Render } from "@scarlet/shared";
import { createProject, emptyTimeline } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "../app.js";
import { exportReports } from "./exportReport.js";
import { storeVersion } from "./timeline.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-export-report-"));
  const workspace: ScarletApp = createApp({ dataDir: join(dir, "library"), skillsSeedDir: join(dir, "empty"), env: {}, log: () => {} });
  cleanups.push(async () => {
    await workspace.ctx.close();
    await rm(dir, { recursive: true, force: true });
  });
  const { ctx } = workspace;
  const project = ctx.repos.projects.insert(createProject("Demo", { width: 160, height: 90, fps: 25 }));
  const version = storeVersion(ctx, project.id, emptyTimeline(project.id), { parent: null }).version;
  ctx.repos.projects.initializeHead(project.id, null, version);
  return { ctx, projectId: project.id, version, settings: project.settings };
}

it("queries finished exports through renders_owed without parsing non-export renders", async () => {
  const { ctx, projectId, version, settings } = await setup();
  let seq = 0;
  const at = (n: number) => new Date(Date.UTC(2026, 11, 25, 0, 0, n)).toISOString();
  const put = (id: string, over: Partial<Render>) => ctx.repos.renders.put({
    id, projectId, version, kind: "preview", projectSettings: settings, range: null, key: `key_${id}`,
    path: null, state: "done", progress: 1, width: 160, height: 90, createdAt: at(++seq), ...over,
  });

  // Bulk finished previews so ANALYZE reflects a realistic skew toward non-export rows.
  const bulk = ctx.db.prepare(
    "INSERT INTO renders (id, project_id, key, version, kind, state, json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  );
  ctx.db.transaction(() => {
    for (let i = 0; i < 250; i++) {
      const id = `rnd_bulk_${i}`;
      const createdAt = at(++seq);
      const doc = { id, projectId, version, kind: "preview", quality: "preview", range: null, key: `k_${id}`, path: null, state: "done", progress: 1, createdAt };
      bulk.run(id, projectId, doc.key, version, "preview", "done", JSON.stringify(doc), createdAt);
    }
  })();

  put("rnd_full_delivery", { kind: "full", quality: "delivery" });
  put("rnd_export", { kind: "export" });
  // Newer candidates that must still be excluded: audio-only, HDR preview, unfinished, or non-export kinds.
  put("rnd_export_audio", { kind: "export", audioOnly: true });
  put("rnd_delivery_hdr", { kind: "full", quality: "delivery", hdrPreview: true });
  put("rnd_export_running", { kind: "export", state: "running" });
  put("rnd_preview", { kind: "preview", quality: "preview" });
  put("rnd_preview_delivery", { kind: "preview", quality: "delivery" });
  put("rnd_segment", { kind: "segment", quality: "preview" });
  put("rnd_playback", { kind: "playback", quality: "preview" });
  put("rnd_proxy", { kind: "proxy" });
  put("rnd_full_preview", { kind: "full", quality: "preview" });
  put("rnd_full_unqualified", { kind: "full" });
  put("rnd_full_owned_preview", {
    kind: "full",
    quality: "preview",
    export: { owner: "00000000-0000-4000-8000-000000000001", name: "out.mp4", ticket: 1 },
  });

  const prepare = vi.spyOn(ctx.db, "prepare");
  const parse = vi.spyOn(ctx.repos.renders, "parse");
  const first = await exportReports(ctx, projectId, { waitMs: 5000 });
  const query = prepare.mock.calls.find(([sql]) => sql.includes("FROM renders"))?.[0];
  const parsedIds = parse.mock.calls.map(([json]) => (JSON.parse(json) as { id: string }).id);
  prepare.mockRestore();
  parse.mockRestore();

  expect(first).toMatchObject([{ mix: "main", version, state: "unavailable", renderId: "rnd_export" }]);
  expect(parsedIds).toEqual(["rnd_delivery_hdr", "rnd_export_audio", "rnd_export", "rnd_full_delivery"]);
  expect(query).toBeDefined();
  expect(query).not.toContain("INDEXED BY");

  const planOf = () => (ctx.db.prepare(`EXPLAIN QUERY PLAN ${query}`).all(projectId) as Array<{ detail: string }>)
    .map(row => row.detail)
    .join("; ");
  expect(ctx.db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'sqlite_stat1'").get()).toBeUndefined();
  expect(planOf()).toContain("USING INDEX renders_owed (project_id=?)");

  ctx.db.exec("ANALYZE");
  expect(planOf()).toContain("USING INDEX renders_owed (project_id=?)");

  // Removing the newest export falls back to the finished full delivery render.
  ctx.repos.renders.remove("rnd_export");
  const second = await exportReports(ctx, projectId, { waitMs: 5000 });
  expect(second).toMatchObject([{ mix: "main", version, state: "unavailable", renderId: "rnd_full_delivery" }]);

  // Without INDEXED BY, dropping renders_owed still returns the same result.
  ctx.db.exec("DROP INDEX renders_owed");
  expect(await exportReports(ctx, projectId, { waitMs: 5000 })).toEqual(second);

  // With only filtered-out and non-export renders left, the mix reports not_exported.
  ctx.repos.renders.remove("rnd_full_delivery");
  expect(await exportReports(ctx, projectId, { waitMs: 5000 })).toEqual([{ mix: "main", version, state: "not_exported" }]);
});
