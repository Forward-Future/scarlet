import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createProject } from "@scarlet/timeline";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createApp, type ScarletApp } from "../app.js";
import { installRows, projectRows } from "../devices/projectSnapshot.js";
import { backUpProject, restoreProjectBackup } from "./projectBackup.js";
import { migrateBackupV1, v1Columns } from "./projectBackupV1.js";

// This is a real archive written by v1. Never rebuild it with the current writer.
const saved = fileURLToPath(new URL("./fixtures/project-backup-v1", import.meta.url));
let dir: string, workspace: ScarletApp;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "scarlet-archive-version-"));
  workspace = createApp({ dataDir: join(dir, "library"), env: {}, log: () => {} });
});
afterEach(async () => {
  await workspace.ctx.close();
  await rm(dir, { recursive: true, force: true });
});

it("requires an archive migration and a saved v1 round trip when project tables or columns change", () => {
  const { ctx } = workspace;
  const project = ctx.repos.projects.insert(createProject("Empty"));
  const schema = Object.fromEntries(Object.entries(projectRows(ctx, project.id)).map(([table, rows]) => {
    const fields = rows[0] ? Object.keys(rows[0])
      : (ctx.db.prepare("PRAGMA table_info(" + table + ")").all() as { name: string }[]).map(c => c.name);
    return [table, fields.sort().join(" ")];
  }));
  expect(schema, "Keep v1 frozen. Migrate old archives, keep the saved v1 test, and record the new writer schema.").toEqual(v1Columns);
});

const open = (folder: string) => restoreProjectBackup(workspace.ctx, folder, { copied: 0, total: 0 }, new AbortController().signal);

it.each(["original", "new nullable column"])("opens and re-archives a saved v1 project with the %s schema", async schema => {
  const { ctx } = workspace;
  if (schema === "new nullable column") ctx.db.exec("ALTER TABLE projects ADD COLUMN future_label TEXT");
  const first = await open(saved);
  const copy = await backUpProject(ctx, first.projectId, dir, false, { copied: 0, total: 0 }, new AbortController().signal);
  const again = await open(copy.folder);
  expect(again.projectId).not.toBe(first.projectId);
  for (const id of [first.projectId, again.projectId]) {
    const project = ctx.repos.projects.get(id)!;
    expect(ctx.repos.versions.get(id, project.head!)?.timeline).toMatchObject({ projectId: id, name: "First cut" });
    expect(ctx.repos.tasks.select("project_id=?", [id])[0]?.instruction).toBe("Keep the short opening.");
    const brief = project.referenceFiles![0]!;
    expect(await readFile(join(ctx.paths.attachments(id), brief.id, brief.name), "utf8")).toBe("Keep the short opening.\n");
  }
});

it("requires an explicit migration for a new required field", async () => {
  workspace.ctx.db.exec("ALTER TABLE projects ADD COLUMN future_mode TEXT NOT NULL DEFAULT 'new'");
  await expect(open(saved)).rejects.toThrow(/incomplete/);
  expect(workspace.ctx.repos.projects.summaries()).toEqual([]);
});

it("never fills a missing v1 field or relaxes a linked transfer's exact schema check", async () => {
  const { ctx } = workspace;
  const index = await readFile(join(saved, "project.scarlet"), "utf8");
  const { manifest } = JSON.parse(index.slice(65));
  ctx.db.exec("ALTER TABLE projects ADD COLUMN future_label TEXT");
  expect(() => ctx.db.transaction(() => installRows(ctx, manifest, {}))()).toThrow(/different project formats/);
  delete manifest.rows.projects[0].reviewer_id;
  expect(() => migrateBackupV1(ctx.db, manifest)).toThrow(/Missing column/);
  expect(ctx.repos.projects.summaries()).toEqual([]);
});
