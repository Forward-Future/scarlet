import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Change, createProject, isSettled } from "@scarlet/timeline";
import { Skill } from "@scarlet/shared";
import { openDb, type Db } from "../db.js";
import { createRepos, type Repos } from "./index.js";

let db: Db;
let repos: Repos;
beforeEach(() => {
  db = openDb(":memory:");
  repos = createRepos(db);
});
afterEach(() => {
  vi.restoreAllMocks();
  db.close();
});

function saveChange() {
  const { id: projectId } = repos.projects.insert(createProject("Interview"));
  return repos.changes.put(Change.parse({
    id: "change", projectId, fromVersion: "v0", toVersion: "v1", state: "approved",
    author: { type: "agent", name: "Scarlet" }, description: "Update the opening caption",
    timelineEdits: [{ label: "Caption", range: { start: 0, end: 2 } }],
  }));
}

it("validates unchanged review rows once and gives each reader independent edits", () => {
  const saved = saveChange();
  const validate = vi.spyOn(Change, "parse");
  const read = () => repos.changes.get(saved.id)!;
  repos.changes.select()[0]!.timelineEdits![0]!.label = "Private copy";
  repos.changes.select()[0]!.timelineEdits![0]!.range.start = 1;
  expect(read()).toEqual(saved);
  expect(validate).toHaveBeenCalledOnce();

  // A second engine can change the document without replacing its row or advancing a timestamp.
  const patch = db.prepare("UPDATE changes SET json = json_set(json, '$.description', ?) WHERE id = ?");
  patch.run("New caption", saved.id);
  expect(read().description).toBe("New caption");
  expect(validate).toHaveBeenCalledTimes(2);
  expect(() => db.transaction(() => {
    patch.run("Rolled back", saved.id);
    expect(repos.changes.select()[0]!.description).toBe("Rolled back");
    throw Error("cancel");
  })()).toThrow("cancel");
  expect(read().description).toBe("New caption");
  repos.changes.remove(saved.id);
  expect(repos.changes.get(saved.id)).toBeNull();
});

it("keeps the main history when another list opens between reads", () => {
  const first = saveChange();
  const second = repos.changes.put({ ...first, id: "another" });
  const validate = vi.spyOn(Change, "parse");
  const read = (id: string) => repos.changes.select("id = ?", [id]);
  expect(read(first.id)).toEqual([first]);
  expect(read(second.id)).toEqual([second]);
  expect(read(first.id)).toEqual([first]);
  expect(validate).toHaveBeenCalledTimes(2);
});

it("keeps supplying defaults, trimming and stripping unknown fields on repeated history reads", () => {
  const saved = saveChange();
  db.prepare(`UPDATE changes SET json = json_set(json_remove(json, '$.ranges'),
    '$.timelineEdits[0].label', ' Caption ', '$.unknown', 'old') WHERE id = ?`).run(saved.id);
  for (let i = 0; i < 2; i++) expect(repos.changes.select()).toStrictEqual([saved]);

  db.prepare("UPDATE changes SET json = json_remove(json, '$.author') WHERE id = ?").run(saved.id);
  for (let i = 0; i < 2; i++) expect(() => repos.changes.select()).toThrow();
});

it("keeps the start of a history that is too long to remember in full", () => {
  const saved = saveChange();
  db.transaction(() => {
    for (let i = 0; i < 2300; i++) repos.changes.put({ ...saved, id: "change" + i });
  })();
  const first = repos.changes.select();
  const validate = vi.spyOn(Change, "parse");
  expect(repos.changes.select()).toEqual(first);
  expect(validate.mock.calls.length).toBeGreaterThan(0);
  expect(validate.mock.calls.length).toBeLessThan(first.length / 2);
});

it("reuses only complete, settled lists for the library and checks every change when any one needs review", () => {
  const saved = saveChange();
  const review = () => repos.changes.select("project_id = ?", [saved.projectId], "created_at DESC", "unlessSettled");
  for (let i = 0; i < 2; i++) expect(review()).toEqual([]);
  expect(repos.changes.select()).toEqual([saved]);

  const flagged = repos.changes.put({ ...saved, id: "flagged", timelineEdits: [{ ...saved.timelineEdits![0]!, check: "Check this name." }] });
  for (let i = 0; i < 2; i++) expect(review()).toEqual(expect.arrayContaining([saved, flagged]));
  repos.changes.remove(flagged.id);
  expect(review()).toEqual([]);
  // A pending proposal needs the rest of its thread even when every earlier save was settled.
  const ready = repos.changes.put({ ...saved, id: "ready", state: "ready" });
  for (let i = 0; i < 2; i++) expect(review()).toEqual(expect.arrayContaining([saved, ready]));
});

it("leaves old cut readings and pending spot checks in the decoded history on every read", () => {
  const saved = saveChange();
  const old = repos.changes.put({ ...saved, id: "old", leftOut: { joins: [] } });
  const ready = repos.changes.put({ ...saved, id: "ready", state: "ready" });
  const history = () => repos.changes.history(saved.projectId, undefined, true);
  history();
  expect(history()).toEqual(expect.arrayContaining([JSON.stringify(saved), old, ready]));
  expect(repos.changes.history(saved.projectId, "approved", false)).toEqual(expect.arrayContaining([saved, old]));

  const patch = db.prepare("UPDATE changes SET json = json_set(json, '$.description', ?) WHERE id = ?");
  expect(() => db.transaction(() => {
    patch.run("Replaced", saved.id);
    expect(history()).toContainEqual({ ...saved, description: "Replaced" });
    throw Error("rollback");
  })()).toThrow("rollback");
  expect(history()).toContain(JSON.stringify(saved));
  db.prepare("UPDATE changes SET json = json_remove(json, '$.author') WHERE id = ?").run(saved.id);
  expect(history).toThrow("Saved changes record is invalid");
});

// 2026-12-25: one skill with an empty `bundledName` kept a Windows library from opening any of its skills.
it("reads a saved skill whose optional details are empty, and leaves them out when it's saved again", () => {
  const skill = Skill.parse({ id: "skl_1", name: "my-style", description: "", content: "# My style", scope: "team" });
  repos.skills.put(skill);
  repos.skills.put({ ...skill, id: "skl_2", name: "other" });
  db.prepare("UPDATE skills SET json = json_set(json, '$.bundledName', NULL, '$.source', NULL, '$.favorite', NULL, '$.conflicts', NULL) WHERE id = ?").run(skill.id);
  expect(repos.skills.get(skill.id)).toEqual(skill);
  expect(repos.skills.select().map(s => s.name).sort()).toEqual(["my-style", "other"]);

  repos.skills.put(repos.skills.get(skill.id)!);
  expect(db.prepare("SELECT json_type(json, '$.bundledName') AS type FROM skills WHERE id = ?").get(skill.id)).toEqual({ type: null });
  // Anything a skill can't do without still says what is wrong.
  db.prepare("UPDATE skills SET json = json_set(json, '$.content', NULL) WHERE id = ?").run(skill.id);
  expect(() => repos.skills.get(skill.id)).toThrow("Saved skills record is invalid at content");
});

it("bounds reusable edit text and never exposes a mutable cached record", () => {
  const saved = saveChange();
  const description = "x".repeat(390_000);
  for (let i = 0; i < 14; i++) repos.changes.put({ ...saved, id: "edit" + i, description });
  repos.changes.put({ ...saved, id: "large", description: "x".repeat(530_000) });
  const history = () => repos.changes.history(saved.projectId, undefined, true);
  history();
  const rows = history();
  const reused = rows.filter(row => typeof row === "string");
  expect(reused.length).toBeGreaterThan(1);
  expect(reused.reduce((n, row) => n + row.length, 0)).toBeLessThanOrEqual(4 * 1024 * 1024);
  const large = rows.find(row => typeof row !== "string" && row.id === "large");
  if (!large || typeof large === "string") throw Error("Oversized edit was retained");
  large.timelineEdits![0]!.label = "Private";
  expect(repos.changes.get("large")!.timelineEdits![0]!.label).toBe("Caption");
});

it("gives readers that change nothing the same edits while one still holds them, and every write at once", () => {
  const saved = saveChange();
  const shared = () => repos.changes.shared("project_id = ?", [saved.projectId])[0]!;
  shared();
  const validate = vi.spyOn(Change, "parse");
  const held = shared();
  expect(held).toEqual(saved);
  expect(isSettled(held)).toBe(true);
  expect([shared(), repos.changes.shared("project_id = ?", [saved.projectId], "created_at DESC")[0]].every(doc => doc === held)).toBe(true);
  expect(validate).not.toHaveBeenCalled();
  // Any other reader still gets a copy of its own.
  repos.changes.select()[0]!.timelineEdits![0]!.label = "Private copy";
  expect(held).toEqual(saved);

  const patch = db.prepare("UPDATE changes SET json = json_set(json, '$.description', ?) WHERE id = ?");
  expect(() => db.transaction(() => {
    patch.run("Rolled back", saved.id);
    expect(shared().description).toBe("Rolled back");
    throw Error("cancel");
  })()).toThrow("cancel");
  expect(shared()).toBe(held);
  patch.run("From another engine", saved.id);
  expect(shared().description).toBe("From another engine");
  expect(held.description).toBe(saved.description);
  // One that needs its defaults filled in is read afresh each time.
  db.prepare("UPDATE changes SET json = json_remove(json, '$.ranges') WHERE id = ?").run(saved.id);
  expect(shared()).toEqual({ ...saved, description: "From another engine" });
  expect(shared()).not.toBe(shared());
});
