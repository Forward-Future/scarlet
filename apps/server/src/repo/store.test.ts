import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Change, createProject } from "@scarlet/timeline";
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
