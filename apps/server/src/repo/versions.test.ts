import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { applyOps, createProject, isSettled, Timeline, timelineFromKeepRanges, type Author, type MediaClip } from "@scarlet/timeline";
import { openDb, type Db } from "../db.js";
import { ensureLookupIndexes } from "../dbMigrations.js";
import { createApp } from "../app.js";
import { keptEdits } from "../services/changes/editReviews.js";
import { createRepos, type Repos } from "./index.js";
import { sharedVersions } from "./versions.js";

let db: Db;
let repos: Repos;

beforeEach(() => {
  db = openDb(":memory:");
  repos = createRepos(db);
});
afterEach(() => db.close());

const NEW_INDEXES = ["timeline_versions_meta", "changes_reverts", "changes_kept"];

it("serves validated timeline JSON on cold and warm reads, respecting defaults, rollbacks and purges", () => {
  const { id } = seed();
  const read = () => repos.versions.timelineJson(id, "ver_a");
  // Older versions can omit defaults. Unknown fields must still be stripped.
  const legacy = { version: "ver_a", projectId: id, extra: "old field" };
  const write = db.prepare("UPDATE timeline_versions SET json = ? WHERE project_id = ? AND version = 'ver_a'");
  expect(() => db.transaction(() => {
    write.run(JSON.stringify({ ...legacy, name: "never committed" }), id);
    expect(JSON.parse(read()!).name).toBe("never committed");
    throw Error("roll back");
  })()).toThrow("roll back");
  write.run(JSON.stringify(legacy), id);
  const cold = read()!;
  expect(JSON.parse(cold)).toEqual({ version: "ver_a", projectId: id, name: "Main", parent: null, tracks: [], markers: [], background: "#000000" });
  repos.versions.get(id, "ver_a")!.timeline.name = "local copy";
  expect(read()).toBe(cold);
  db.prepare("DELETE FROM timeline_versions WHERE project_id = ? AND version = 'ver_a'").run(id);
  expect(read()).toBeNull();
});

/** The queries as they were before the indexes, word for word, to compare what they find. */
const BEFORE = {
  links: `SELECT v.version, v.parent, v.change_id AS changeId, v.description, v.created_at AS createdAt,
      json_extract(c.json, '$.revertsVersion') AS revertsVersion
      FROM timeline_versions v LEFT JOIN changes c ON c.id = v.change_id WHERE v.project_id = ?`,
  summaries: `SELECT v.version, v.parent, v.author, v.change_id, v.description, v.created_at, v.timeline_name, v.duration,
      json_extract(c.json, '$.revertsVersion') AS reverts_version
      FROM timeline_versions v LEFT JOIN changes c ON c.id = v.change_id WHERE v.project_id = ? ORDER BY v.created_at DESC, v.rowid DESC`,
  duration: "SELECT duration FROM timeline_versions WHERE project_id = ? AND version = ?",
  kept: "SELECT json FROM changes WHERE project_id = ? AND json_extract(json, '$.kept') IS NOT NULL ORDER BY created_at ASC",
  library: "SELECT p.id, (SELECT duration FROM timeline_versions WHERE project_id = p.id AND version = p.head) AS duration FROM projects p ORDER BY p.updated_at DESC",
};

/** A project's history with every kind of link a version can have to the edit that made it. */
function seed() {
  const project = repos.projects.insert(createProject("Interview"));
  const author: Author = { type: "agent", name: "Scarlet" };
  // Seeded as 'rejected' so ProjectsRepo.summaries() doesn't run Change.parse() over the minimal/null lookup-index fixtures.
  const change = (id: string, json: object, createdAt: string) =>
    db.prepare("INSERT INTO changes (id, project_id, state, json, created_at) VALUES (?, ?, 'rejected', ?, ?)")
      .run(id, project.id, JSON.stringify({ id, projectId: project.id, ...json }), createdAt);
  change("chg_cut", { description: "Cut the pause", kept: [{ threadId: "thr_a", spot: 0, at: "2030-01-01T00:00:05.000Z" }] }, "2030-01-01T00:00:01.000Z");
  change("chg_undo", { revertsVersion: "ver_b" }, "2030-01-01T00:00:02.000Z");
  change("chg_null_undo", { revertsVersion: null }, "2030-01-01T00:00:03.000Z");
  change("chg_kept_too", { kept: [] }, "2030-01-01T00:00:03.000Z");
  const version = (id: string, parent: string | null, changeId: string | null, createdAt: string, end: number, description?: string) =>
    repos.versions.insert({ version: id, projectId: project.id, parent, changeId, createdAt, description,
      author: changeId ? author : undefined, timeline: timelineFromKeepRanges(project.id, "med_a", [{ start: 0, end }]) });
  // Version ids out of creation order, and two versions saved in the same millisecond, keep the orders apart.
  version("ver_c", null, null, "2030-01-01T00:00:00.000Z", 30);
  version("ver_a", "ver_c", "chg_cut", "2030-01-01T00:00:01.000Z", 20, "Cut the pause");
  version("ver_b", "ver_a", "chg_undo", "2030-01-01T00:00:02.000Z", 30, "Undo");
  version("ver_e", "ver_b", "chg_null_undo", "2030-01-01T00:00:02.000Z", 25);
  version("ver_d", "ver_e", "chg_missing", "2030-01-01T00:00:03.000Z", 15);
  repos.projects.update(project.id, { head: "ver_d" });
  const other = repos.projects.insert(createProject("Other"));
  repos.versions.insert({ version: "ver_c", projectId: other.id, parent: null, changeId: null, createdAt: "2030-01-02T00:00:00.000Z",
    timeline: timelineFromKeepRanges(other.id, "med_b", [{ start: 0, end: 7 }]) });
  repos.projects.update(other.id, { head: "ver_c" });
  return project;
}

const plan = (sql: string) => (db.prepare("EXPLAIN QUERY PLAN " + sql).all(...Array(sql.split("?").length - 1).fill("x")) as { detail: string }[])
  .map(row => row.detail);

it("finds the same history, lengths and kept edits with the indexes as the queries did without them", () => {
  const project = seed();
  db.exec(NEW_INDEXES.map(name => `DROP INDEX ${name};`).join(""));
  const before = {
    links: db.prepare(BEFORE.links).all(project.id),
    summaries: db.prepare(BEFORE.summaries).all(project.id),
    durations: ["ver_a", "ver_d", "ver_missing"].map(v => (db.prepare(BEFORE.duration).get(project.id, v) as { duration: number } | undefined)?.duration),
    kept: db.prepare(BEFORE.kept).all(project.id),
    library: (db.prepare(BEFORE.library).all() as { id: string; duration: number }[]).map(p => [p.id, p.duration]),
  };
  ensureLookupIndexes(db);
  expect(NEW_INDEXES.filter(name => db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'index' AND name = ?").get(name))).toEqual(NEW_INDEXES);

  expect(before.links.length).toBe(5);
  expect(repos.versions.links(project.id)).toEqual(before.links);
  const summaries = repos.versions.summaries(project.id, "ver_d");
  expect(summaries.map(s => [s.version, s.parent, s.author ? JSON.stringify(s.author) : null, s.changeId, s.description ?? null,
    s.createdAt, s.name, s.duration, s.revertsVersion ?? null]))
    .toEqual(before.summaries.map(r => Object.values(r as object)));
  expect(summaries.find(s => s.version === "ver_b")?.revertsVersion).toBe("ver_b");
  expect(["ver_a", "ver_d", "ver_missing"].map(v => repos.versions.duration(project.id, v))).toEqual(before.durations);
  expect(before.durations).toEqual([20, 15, undefined]);
  expect(db.prepare(BEFORE.kept).all(project.id)).toEqual(before.kept);
  expect(before.kept.length).toBe(2);
  expect(repos.projects.summaries().map(p => [p.id, p.duration])).toEqual(before.library);
  expect(before.library.map(([, duration]) => duration).sort((a, b) => Number(a) - Number(b))).toEqual([7, 15]);
});

it("reads the same without the indexes, should another build have taken them out of the library", () => {
  const project = seed();
  const read = () => ({ links: repos.versions.links(project.id), summaries: repos.versions.summaries(project.id, "ver_d"),
    duration: repos.versions.duration(project.id, "ver_a"), library: repos.projects.summaries().map(p => [p.id, p.duration]) });
  const indexed = read();
  db.exec(NEW_INDEXES.map(name => `DROP INDEX ${name};`).join(""));
  expect(read()).toEqual(indexed);
  expect(indexed.links).toHaveLength(5);
  expect(() => db.prepare("SELECT 1 FROM timeline_versions INDEXED BY timeline_versions_meta")).toThrow(/no such index/);
});

it("reads a version's small fields from the index alone, and parses only the edits that undo or keep something", () => {
  const project = seed();
  const prepare = vi.spyOn(db, "prepare");
  // A version read before, whose edit wasn't named yet, looks again for its edit's name.
  db.prepare("UPDATE timeline_versions SET change_id = NULL WHERE project_id = ? AND version = 'ver_a'").run(project.id);
  const fresh = createRepos(db);
  fresh.versions.get(project.id, "ver_a");
  fresh.versions.get(project.id, "ver_a");
  fresh.versions.links(project.id);
  fresh.versions.summaries(project.id, "ver_d");
  fresh.versions.duration(project.id, "ver_d");
  fresh.projects.summaries();
  const queries = [...new Set(prepare.mock.calls.map(([sql]) => sql))].filter(sql => /\btimeline_versions\b/.test(sql) && /^SELECT (?!\*)/.test(sql));
  prepare.mockRestore();
  const details = queries.flatMap(sql => plan(sql));
  const versionReads = details.filter(detail => /\b(timeline_versions|v)\b USING/.test(detail));
  expect(queries.length).toBeGreaterThanOrEqual(4);
  expect(versionReads.length).toBeGreaterThanOrEqual(4);
  for (const detail of versionReads) expect(detail).toMatch(/USING COVERING INDEX (timeline_versions_meta|sqlite_autoindex_timeline_versions_1) /);
  expect(versionReads.filter(detail => detail.includes("timeline_versions_meta")).length).toBeGreaterThanOrEqual(4);
  expect(details.filter(detail => /SEARCH c /.test(detail))).toEqual([
    "SEARCH c USING INDEX changes_reverts (id=?) LEFT-JOIN",
    "SEARCH c USING INDEX changes_reverts (id=?) LEFT-JOIN",
  ]);
  expect(plan(BEFORE.kept)).toEqual(["SEARCH changes USING INDEX changes_kept (project_id=?)"]);
});

it("looks up the edits the editor kept through the kept index", async () => {
  const directory = mkdtempSync(join(tmpdir(), "scarlet-kept-"));
  const { ctx } = createApp({ dataDir: join(directory, "engine"), skillsSeedDir: join(directory, "empty-seed"), env: {}, log: () => {} });
  try {
    const project = ctx.repos.projects.insert(createProject("Interview"));
    const prepare = vi.spyOn(ctx.db, "prepare");
    expect(keptEdits(ctx, project.id, "thr_a")).toEqual([]);
    const sql = prepare.mock.calls.map(([text]) => text).find(text => text.includes("'$.kept'"))!;
    prepare.mockRestore();
    expect((ctx.db.prepare("EXPLAIN QUERY PLAN " + sql).all(project.id) as { detail: string }[]).map(row => row.detail))
      .toEqual(["SEARCH changes USING INDEX changes_kept (project_id=?)"]);
  } finally {
    await ctx.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

it("installs the indexes in a library an earlier build made, and keeps them up to date as an earlier build writes", () => {
  const project = seed();
  // An earlier build's library has none of them, and that build goes on writing rows without knowing of them.
  db.exec(NEW_INDEXES.map(name => `DROP INDEX ${name};`).join(""));
  db.prepare("INSERT INTO changes (id, project_id, state, json, created_at) VALUES ('chg_old_undo', ?, 'approved', ?, '2030-01-01T00:00:09.000Z')")
    .run(project.id, JSON.stringify({ revertsVersion: "ver_d" }));
  db.prepare(`INSERT INTO timeline_versions (version, project_id, parent, json, author, change_id, description, created_at)
    SELECT 'ver_old', project_id, 'ver_d', json, NULL, 'chg_old_undo', 'Undo', '2030-01-01T00:00:09.000Z' FROM timeline_versions
    WHERE project_id = ? AND version = 'ver_a'`).run(project.id);
  const log: string[] = [];
  ensureLookupIndexes(db, line => log.push(line));
  expect(log.join("\n")).toMatch(/Rebuilt 3 lookup indexes/);
  // The earlier build's version has no stored length: it is worked out from its timeline, as before.
  expect(repos.versions.duration(project.id, "ver_old")).toBe(20);
  expect(repos.versions.links(project.id).find(link => link.version === "ver_old")).toMatchObject({ revertsVersion: "ver_d", changeId: "chg_old_undo" });
  const old = repos.versions.summaries(project.id, "ver_old").find(s => s.version === "ver_old")!;
  expect(old).toMatchObject({ revertsVersion: "ver_d", name: "Main", duration: 20, isHead: true });
  // Opening the library again changes nothing.
  ensureLookupIndexes(db, line => log.push(line));
  expect(log).toHaveLength(1);
});

/** An interview saved `saves` times since it was laid out, each time with one more of its 20 clips turned down. */
function interview(saves: number) {
  const { id } = repos.projects.insert(createProject("Interview"));
  let timeline = timelineFromKeepRanges(id, "med_a", Array.from({ length: 20 }, (_, i) => ({ start: i * 10, end: i * 10 + 8 })));
  for (let i = 0; i <= saves; i++) {
    if (i) timeline = applyOps(timeline, [{ op: "updateClip", clipId: timeline.tracks[0]!.clips[i % 20]!.id, patch: { volume: 0.5 + i / 100 } }]);
    repos.versions.insert({ version: `v${i}`, projectId: id, parent: i ? `v${i - 1}` : null, changeId: null, createdAt: `2030-01-01T00:00:${String(i).padStart(2, "0")}.000Z`, timeline });
  }
  return id;
}

it("gives every reader of a history the same version, and anyone who asks for a version a copy to change", () => {
  const id = interview(2), other = interview(0);
  const read = sharedVersions(repos.versions, id), first = read("v1")!;
  expect(first).toEqual(repos.versions.get(id, "v1")!.timeline);
  const load = vi.spyOn(repos.versions, "get");
  expect([read("v1"), sharedVersions(repos.versions, id)("v1")].every(t => t === first)).toBe(true);
  expect(load).not.toHaveBeenCalled();
  expect(isSettled(first)).toBe(true);
  repos.versions.get(id, "v1")!.timeline.tracks[0]!.clips.length = 0;
  expect(sharedVersions(repos.versions, id)("v1")!.tracks[0]!.clips).toHaveLength(20);
  // A clip the next save left alone is held once for both, and a version of the same name in another project is its own.
  const next = read("v2")!;
  expect(next.tracks[0]!.clips.filter(clip => !first.tracks[0]!.clips.includes(clip)).map(clip => clip.id)).toEqual([next.tracks[0]!.clips[2]!.id]);
  expect(next).toEqual(repos.versions.get(id, "v2")!.timeline);
  for (const project of [other, id]) expect(sharedVersions(repos.versions, project)("v0")).toEqual(repos.versions.get(project, "v0")!.timeline);
});

it("reads a history's versions as each read alone, and checks only what a save changed", () => {
  const { id } = repos.projects.insert(createProject("Interview"));
  let timeline = Timeline.parse(timelineFromKeepRanges(id, "med_a", Array.from({ length: 60 }, (_, i) => ({ start: i * 10, end: i * 10 + 8 }))));
  const versions = Array.from({ length: 12 }, (_, i) => `v${i}`);
  for (const [i, version] of versions.entries()) {
    // Each cut moves every clip after it.
    if (i) timeline = Timeline.parse(applyOps(timeline, [{ op: "rippleDelete", start: i * 30, end: i * 30 + 1 }]));
    repos.versions.insert({ version, projectId: id, parent: i ? `v${i - 1}` : null, changeId: null, createdAt: `2030-01-01T00:00:${String(i).padStart(2, "0")}.000Z`,
      timeline: { ...timeline, version, parent: i ? `v${i - 1}` : null } });
  }
  // One an earlier build saved: without a field this one fills in, and with one it takes out.
  const old = JSON.parse(repos.versions.timelineJson(id, "v5")!) as Timeline & { extra?: string };
  for (const clip of old.tracks[0]!.clips as Partial<MediaClip>[]) delete clip.speed;
  old.extra = "old";
  db.prepare("UPDATE timeline_versions SET json = ? WHERE project_id = ? AND version = 'v5'").run(JSON.stringify(old), id);

  const find = (store: Repos["versions"], version: string) =>
    ({ row: store.get(id, version), text: store.timelineJson(id, version), size: store.cachedSize(id, version) });
  const alone = new Map(versions.map(version => [version, find(createRepos(db).versions, version)]));
  for (const order of [versions, versions.toReversed()]) {
    const { versions: store } = createRepos(db), read = sharedVersions(store, id);
    const checks = vi.spyOn(Timeline, "safeParse");
    onTestFinished(() => checks.mockRestore());
    for (const version of order) expect(JSON.stringify(read(version))).toBe(alone.get(version)!.text);
    const checked = checks.mock.calls.map(([saved]) => (saved as Timeline).tracks.reduce((n, track) => n + track.clips.length, 0));
    checks.mockRestore();
    expect(checked[0]).toBeGreaterThanOrEqual(60);
    // The old one is checked whole, and so is what the next one read has from it: its own check changed those clips.
    expect(checked.filter(n => n > 3)).toHaveLength(3);
    // Everyone else then finds each version as if it had been read alone, with nothing left to check.
    const parse = vi.spyOn(Timeline, "parse");
    onTestFinished(() => parse.mockRestore());
    for (const version of versions) expect(find(store, version)).toEqual(alone.get(version));
    expect(parse).not.toHaveBeenCalled();
    parse.mockRestore();
  }
});

it("never shares a version that was rolled back, purged or taken away by another engine", () => {
  const id = interview(1);
  const timeline = repos.versions.get(id, "v1")!.timeline;
  const save = () => repos.versions.insert({ version: "v2", projectId: id, parent: "v1", changeId: null, createdAt: "2030-01-01T00:00:09.000Z", timeline: { ...timeline, name: "Second" } });
  const shared = (version: string) => sharedVersions(repos.versions, id)(version);
  expect(() => db.transaction(() => {
    save();
    expect(shared("v2")!.name).toBe("Second");
    throw Error("rollback");
  })()).toThrow("rollback");
  expect(shared("v2")).toBeUndefined();
  // Saved while another reader is part way through the history.
  const reader = sharedVersions(repos.versions, id);
  reader("v1");
  reader("v1");
  save();
  expect(shared("v2")).toBe(reader("v2"));
  expect(reader("v2")).toBe(reader("v2"));

  const v1 = shared("v1");
  db.prepare("DELETE FROM timeline_versions WHERE project_id = ? AND version = 'v1'").run(id);
  expect(shared("v1")).toBeUndefined();
  repos.versions.insert({ version: "v1", projectId: id, parent: "v0", changeId: null, createdAt: "2030-01-01T00:00:01.000Z", timeline });
  expect(shared("v1")).toEqual(v1);
  expect(shared("v1")).not.toBe(v1);
});

it("counts footage versions have in common once, and shares none too large for its budget", () => {
  const saves = 40, id = interview(saves), MiB = 1024 * 1024;
  const load = vi.spyOn(repos.versions, "get"), size = vi.spyOn(repos.versions, "cachedSize").mockReturnValue(9 * MiB);
  const read = (version: string) => sharedVersions(repos.versions, id)(version)!;
  expect(read("v0")).not.toBe(read("v0"));
  // These would be five times the budget, were each counted whole. What each save changed comes to 24 MiB with the first.
  size.mockReturnValue(8 * MiB);
  const versions = Array.from({ length: saves + 1 }, (_, i) => `v${i}`);
  const first = versions.map(read);
  load.mockClear();
  expect(versions.map(read).every((t, i) => t === first[i])).toBe(true);
  expect(load).not.toHaveBeenCalled();
});

/** A history whose versions are counted as `size` bytes each, and what reading it decodes. */
function decodes(id: string, size: number) {
  vi.spyOn(repos.versions, "cachedSize").mockReturnValue(size);
  const load = vi.spyOn(repos.versions, "get");
  return (versions: string[], project = id) => {
    load.mockClear();
    const read = sharedVersions(repos.versions, project);
    for (const version of versions) expect(read(version)).toBeDefined();
    return load.mock.calls.length;
  };
}

/** As `interview`, but every save moves every clip, so the versions have no footage in common. */
function shifted(saves: number) {
  const { id } = repos.projects.insert(createProject("Shifted"));
  const base = timelineFromKeepRanges(id, "med_a", Array.from({ length: 20 }, (_, i) => ({ start: i * 10, end: i * 10 + 8 })));
  const versions = Array.from({ length: saves }, (_, i) => `v${i}`);
  for (const [i, version] of versions.entries()) {
    const timeline = structuredClone(base);
    for (const clip of timeline.tracks[0]!.clips as MediaClip[]) clip.volume = (i + 1) / 1000;
    repos.versions.insert({ version, projectId: id, parent: i ? `v${i - 1}` : null, changeId: null, createdAt: "2030-01-01T00:00:00.000Z", timeline });
  }
  return { id, versions };
}

const MiB = 1024 * 1024;

it("decodes again only about as much of a history as its budget has no room for", () => {
  // About 63 of the 70 fit.
  const { id, versions } = shifted(70), decoded = decodes(id, MiB);
  const alone = new Map(versions.map(version => [version, repos.versions.get(id, version)!.timeline]));
  expect(decoded(versions)).toBe(70);
  for (const order of [versions, versions, versions, versions.toReversed(), versions.toReversed(), versions]) {
    expect(decoded(order)).toBeLessThanOrEqual(25);
  }
  const read = sharedVersions(repos.versions, id);
  for (const version of versions) expect(read(version)).toEqual(alone.get(version));
});

it("keeps what is read again and again near the head of a history too long to keep", () => {
  const { id, versions } = shifted(90), decoded = decodes(id, MiB), near = versions.slice(-24);
  for (const walk of [versions, versions.toReversed()]) {
    decoded(walk);
    decoded(walk);
    decoded(near);
    expect(decoded(near)).toBe(0);
    expect(decoded(near.toReversed())).toBe(0);
  }
});

it("gives the project being read the room, and the other what is left", () => {
  // Each fits alone, and both together do not.
  const a = shifted(40), b = shifted(40), decoded = decodes(a.id, MiB);
  decoded(a.versions);
  expect(decoded(b.versions, b.id)).toBe(40);
  expect(decoded(b.versions, b.id)).toBe(0);
  for (let i = 0; i < 3; i++) for (const { id, versions } of [a, b]) {
    expect(decoded(versions, id)).toBeLessThanOrEqual(20);
    expect(decoded(versions, id)).toBe(0);
  }
});

it("counts a clip for as long as any version kept has it", () => {
  // Every other save moves every clip, and the one after it changes one.
  const { id } = repos.projects.insert(createProject("Interview"));
  let timeline = timelineFromKeepRanges(id, "med_a", Array.from({ length: 20 }, (_, i) => ({ start: i * 10, end: i * 10 + 8 })));
  const versions = Array.from({ length: 300 }, (_, i) => `v${i}`);
  for (const [i, version] of versions.entries()) {
    timeline = structuredClone(timeline);
    for (const clip of (timeline.tracks[0]!.clips as MediaClip[]).slice(0, i % 2 ? 1 : 20)) clip.volume = (i + 1) / 1000;
    repos.versions.insert({ version, projectId: id, parent: i ? `v${i - 1}` : null, changeId: null, createdAt: "2030-01-01T00:00:00.000Z", timeline });
  }
  const decoded = decodes(id, MiB);
  for (let i = 0; i < 4; i++) decoded(versions);
  // With nothing more to decode, a reader finds only what is kept.
  vi.spyOn(repos.versions, "get").mockReturnValue(null);
  const kept = versions.flatMap(version => sharedVersions(repos.versions, id)(version) ?? []);
  const clips = new Set(kept.flatMap(t => t.tracks.flatMap(track => track.clips)));
  expect(kept.length).toBeGreaterThan(20);
  expect(clips.size / 20 * MiB).toBeLessThanOrEqual(64 * MiB);
});
