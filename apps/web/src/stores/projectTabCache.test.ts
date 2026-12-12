// @vitest-environment happy-dom
import { expect, it } from "vitest";
import { buildDb } from "../lib/mock/fixtures";
import { ProjectTabCache } from "./projectTabCache";
import { projectTab } from "./projectTabs";

it("keeps four recent tabs and drops closed projects, including a local twin of a linked tab", () => {
  const cache = new ProjectTabCache();
  const first = cache.forProject("a");
  const second = cache.forProject("b");
  for (const id of ["c", "d", "e"]) cache.forProject(id);
  expect(cache.forProject("b")).toBe(second);
  expect(cache.forProject("a")).not.toBe(first);
  const local = cache.forProject("copy");
  cache.retain([{ id: "copy", key: "studio/copy", name: "Linked", device: "studio" }]);
  expect(cache.forProject("copy")).not.toBe(local);
});

it("discards the old picture and edits when the catalog reports another cut or format", () => {
  const db = buildDb();
  const project = db.projects[0]!;
  const tab = projectTab(db.summaries[project.id]!);
  const cache = new ProjectTabCache();
  for (const changed of [{ ...tab, head: "new" }, { ...tab, settings: { ...project.settings, width: 1234 } }]) {
    const entry = cache.forProject(project.id);
    cache.remember({ id: project.id, project, timeline: null, media: project.media, changes: [], notes: [], tasks: [], renders: [], taskEvents: {} });
    cache.retain([tab]);
    expect(cache.forProject(project.id)).toBe(entry);
    cache.retain([changed]);
    expect(cache.forProject(project.id)).not.toBe(entry);
  }
});
