import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { leftovers, sweepLibrary } from "../src/leftovers.ts";

it("sweeps the projects still in the library, not one the editor deleted", () => {
  const dir = mkdtempSync(join(tmpdir(), "leftovers-"));
  try {
    const path = join(dir, "scarlet.db"), db = new DatabaseSync(path);
    db.exec(`create table projects (id text, name text, branch text, head text, deleted_at text);
      create table cut_branches (project_id text, name text, head text);
      create table timeline_versions (project_id text, version text, json text);
      create table transcripts (media_id text, json text);
      create table tasks (id text, project_id text, kind text, created_at text);
      create table task_events (id integer, task_id text, json text)`);
    // A word a second for a minute and a half, with one wait of 5 s: one flag for each edit that plays it.
    const words = Array.from({ length: 90 }, (_, i) => ({ text: `word${i}`, start: i, end: i + 0.9 })).filter((_, i) => i < 40 || i >= 45);
    db.prepare("insert into transcripts values ('med_mic', ?)").run(JSON.stringify({ segments: [{ words }] }));
    for (const [id, deletedAt] of [["kept", null], ["deleted", "2026-12-01T00:00:00.000Z"]] as const) {
      db.prepare("insert into projects values (?, ?, 'main', 'v1', ?)").run(id, id, deletedAt);
      db.prepare("insert into timeline_versions values (?, 'v1', ?)").run(id,
        JSON.stringify({ tracks: [{ kind: "audio", clips: [{ mediaId: "med_mic", sourceIn: 0, sourceOut: 90, timelineIn: 0 }] }] }));
    }
    db.close();
    expect(leftovers(path).map(p => p.name)).toEqual(["kept"]);
    expect(sweepLibrary(path)).toMatchObject({ edits: 1, minutes: 1.5, families: { deadAir: { count: 1 } } });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("starts every script by the shared check, which holds in a folder with a space and on Windows", () => {
  const src = new URL("../src/", import.meta.url);
  expect(readdirSync(src).filter(f => f.endsWith(".ts") && readFileSync(new URL(f, src), "utf8").includes("file://${process.argv[1]}"))).toEqual([]);
});
