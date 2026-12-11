// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { gridTabs, loadTabs, reorderTabs, saveTabs, tabAddress, tabKey, type ProjectTab } from "./projectTabs";

const tabs = ["a", "b", "c", "d", "e", "f"].map(id => ({ id, key: tabKey(id), name: "Project " + id }));
const keys = (open: ProjectTab[]) => open.map(t => t.key);
afterEach(() => { sessionStorage.clear(); localStorage.clear(); });

it("fills one through four monitors without duplicating projects", () => {
  for (const count of [1, 2, 3, 4]) {
    const open = tabs.slice(0, count);
    expect(gridTabs(open, tabKey("a"), [])).toEqual(open);
  }
});

it("keeps the chosen fifth project visible when picking another monitor and fills its spot when closed", () => {
  const visible = gridTabs(tabs, tabKey("e"), []);
  expect(visible.map(t => t.id)).toEqual(["a", "b", "c", "e"]);
  expect(gridTabs(tabs, tabKey("b"), keys(visible))).toEqual(visible);
  expect(gridTabs(tabs.filter(t => t.id !== "b"), tabKey("e"), keys(visible)).map(t => t.id)).toEqual(["a", "c", "d", "e"]);
  expect(gridTabs(tabs, tabKey("f"), keys(visible)).map(t => t.id)).toEqual(["a", "b", "c", "f"]);
});

it("moves a tab either way without changing its address or mutating the original order", () => {
  const moved = reorderTabs(tabs, tabKey("a"), tabKey("c"));
  expect(moved.map(t => t.id)).toEqual(["b", "c", "a", "d", "e", "f"]);
  expect(reorderTabs(moved, tabKey("a"), tabKey("b"))).toEqual(tabs);
  expect(reorderTabs(tabs, tabKey("gone"), tabKey("a"))).toBe(tabs);
});

it("scopes positions by computer, preserves review bookmarks and restores no stale activity or poster", () => {
  const local = tabs[0]!;
  const device = "11111111-2222-3333-4444-555555555555";
  const remote = { ...local, key: tabKey(local.id, device), device };
  const places = new Map([[local.key, { time: 4 }], [remote.key, { time: 12, speed: 1.5, open: "edit:A:B:0" }]]);
  saveTabs({ tabs: [{ ...local, activity: [{ kind: "editing" }], poster: { mediaId: "clip", time: 1 } }, remote],
    places, grid: true, visible: [local.key, remote.key] });
  sessionStorage.clear();
  const restored = loadTabs();
  expect(restored.tabs).toEqual([local, remote]);
  expect(restored.grid).toBe(true);
  expect(restored.visible).toEqual([local.key, remote.key]);
  expect(tabAddress(local, restored.places.get(local.key))).toBe("/p/a?t=4");
  expect(tabAddress(remote, restored.places.get(remote.key))).toBe("/p/a?device=" + device + "&t=12&speed=1.5&open=edit%3AA%3AB%3A0");
});

it("ignores corrupt, duplicate and foreign tab addresses", () => {
  sessionStorage.setItem("scarlet.projectTabs", "{");
  expect(loadTabs().tabs).toEqual([]);
  sessionStorage.setItem("scarlet.projectTabs", JSON.stringify({ tabs: [tabs[0], tabs[0], null,
    { id: "../path", name: "Invalid" }, { id: "a", device: "unknown", name: "Bad computer" }] }));
  expect(loadTabs().tabs).toEqual([tabs[0]]);
});

it("upgrades a tab row from an earlier window and never revives it after the last close", () => {
  sessionStorage.setItem("scarlet.projectTabs", JSON.stringify({ tabs, grid: true, visible: keys(tabs.slice(1, 5)) }));
  saveTabs(loadTabs());
  const restored = loadTabs();
  expect(restored.tabs).toEqual(tabs);
  saveTabs({ ...restored, tabs: [], grid: false, visible: [] });
  expect(loadTabs().tabs).toEqual([]);
  sessionStorage.clear();
  expect(loadTabs().tabs).toEqual([]);
});

it("keeps a raw clip and its time separate from the working cut across a new window", () => {
  const tab = tabs[0]!;
  saveTabs({ tabs: [tab], places: new Map([[tab.key, { time: 2, source: { id: "clip", time: 18.5 }, transcript: true }]]),
    grid: false, fromGrid: true, visible: [tab.key] });
  sessionStorage.clear();
  expect(loadTabs().fromGrid).toBe(true);
  expect(tabAddress(tab, loadTabs().places.get(tab.key))).toBe("/p/a?t=2&resumeSource=clip&sourceTime=18.5&transcript=1");
});

it("keeps the latest positions during a computer switch even when durable storage is temporarily unavailable", () => {
  const session = { tabs, grid: false, visible: [], places: new Map() };
  saveTabs(session);
  vi.stubGlobal("localStorage", { setItem() { throw Error("full"); }, getItem() { return null; } });
  try {
    saveTabs({ ...session, grid: true });
    expect(loadTabs().grid).toBe(true);
  } finally { vi.unstubAllGlobals(); }
  saveTabs(loadTabs());
  expect(sessionStorage.getItem("scarlet.projectTabs")).toBeNull();
  expect(loadTabs().grid).toBe(true);
});
