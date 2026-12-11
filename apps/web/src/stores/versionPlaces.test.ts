// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { buildDb, PRJ } from "../lib/mock/fixtures";
import { api } from "../lib/client";
import { player } from "../lib/player";
import { usePlayerStore } from "./player";
import { useProjectStore, type ProjectData } from "./project";
import { useCaughtUpStore, useShownCutStore } from "./shownCut";
import { clearVersionPlaces, registerCutTimeReader, saveVersionPlace, savedVersionTime } from "./versionPlaces";

const initialProject = useProjectStore.getState();
const initialPlayer = usePlayerStore.getState();

afterEach(() => {
  player.detach();
  clearVersionPlaces();
  localStorage.clear();
  useCaughtUpStore.setState({ caughtUp: undefined, waiting: false });
  useProjectStore.setState(initialProject, true);
  usePlayerStore.setState(initialPlayer, true);
  vi.restoreAllMocks();
});

function openProject(branch = "main") {
  const db = buildDb();
  const base = db.projects.find(p => p.id === PRJ)!;
  const project = { ...base, branch };
  const timeline = db.timelines[project.head!]!;
  const current = {
    id: PRJ,
    project,
    timeline,
    media: project.media,
    changes: [],
    notes: [],
    tasks: [],
    renders: [],
    taskEvents: {},
    branches: [{ name: branch, head: project.head, settings: project.settings }],
  } as unknown as ProjectData;
  useProjectStore.setState({ current });
  return { project, timeline };
}

function setBranch(branch: string, head?: string | null) {
  const cur = useProjectStore.getState().current!;
  const nextHead = head === undefined ? cur.project.head : head;
  useProjectStore.setState({
    current: {
      ...cur,
      project: { ...cur.project, branch, head: nextHead },
      timeline: cur.timeline && nextHead ? { ...cur.timeline, version: nextHead } : cur.timeline,
    },
  });
}

it("starts at 0:00 the first time a version is opened, even with the same head, and restores saved places on return", () => {
  openProject("main");
  usePlayerStore.getState().setTime(42.5);

  // First time switching to Clip 1 (same head): starts at 0:00.
  setBranch("Clip 1");
  expect(useShownCutStore.getState().branch).toBe("Clip 1");
  expect(usePlayerStore.getState().time).toBe(0);

  // Move playhead in Clip 1, then switch back to Main: Main returns to 42.5.
  usePlayerStore.getState().setTime(11.25);
  setBranch("main");
  expect(usePlayerStore.getState().time).toBe(42.5);

  // Switch back to Clip 1 (second time): returns to 11.25.
  setBranch("Clip 1");
  expect(usePlayerStore.getState().time).toBe(11.25);

  // Switch to Clip 2 for the first time (different head): starts at 0:00.
  setBranch("Clip 2", "v_clip2");
  expect(usePlayerStore.getState().time).toBe(0);
});

it("keeps the playhead when renaming the active version and preserves saved places on inactive renames", async () => {
  const { project } = openProject("main");
  usePlayerStore.getState().setTime(30);

  // Visit Shorts and move to 14s, then return to Main (30s).
  setBranch("Shorts");
  expect(usePlayerStore.getState().time).toBe(0);
  usePlayerStore.getState().setTime(14);
  setBranch("main");
  expect(usePlayerStore.getState().time).toBe(30);

  vi.spyOn(api, "branches").mockResolvedValue({ branches: [] });
  vi.spyOn(api, "renameBranch").mockImplementation(async (_id, oldName, nextName) => {
    const cur = useProjectStore.getState().current!.project;
    return { project: { ...cur, branch: cur.branch === oldName ? nextName.trim() : cur.branch } };
  });

  // Rename inactive version Shorts -> Reels: saved 14s moves under Reels.
  await useProjectStore.getState().renameBranch("Shorts", "Reels");
  expect(useProjectStore.getState().current?.project.branch).toBe("main");
  expect(usePlayerStore.getState().time).toBe(30);

  // Switch to Reels: restores 14s.
  setBranch("Reels");
  expect(usePlayerStore.getState().time).toBe(14);

  // Rename active version Reels -> Vertical (even when project.updated arrives over WS before HTTP returns).
  vi.spyOn(api, "renameBranch").mockImplementationOnce(async (_id, _oldName, nextName) => {
    const updated = { ...useProjectStore.getState().current!.project, branch: nextName.trim() };
    useProjectStore.getState().applyEvent({ type: "project.updated", projectId: project.id, project: updated });
    return { project: updated };
  });
  await useProjectStore.getState().renameBranch("Reels", "Vertical");
  expect(useProjectStore.getState().current?.project.branch).toBe("Vertical");
  expect(usePlayerStore.getState().time).toBe(14);
});

it("drops a deleted version's playhead so recreating that name starts at 0:00, and restores the fallback version's place", async () => {
  const { project } = openProject("main");
  usePlayerStore.getState().setTime(55);

  setBranch("Shorts");
  usePlayerStore.getState().setTime(18);

  vi.spyOn(api, "branches").mockResolvedValue({ branches: [] });
  vi.spyOn(api, "renders").mockResolvedValue({ renders: [] });
  vi.spyOn(api, "deleteBranch").mockImplementation(async () => ({
    project: { ...project, branch: "main", head: project.head },
  }));
  vi.spyOn(api, "switchBranch").mockImplementation(async (_id, name) => ({
    project: { ...project, branch: name, head: project.head },
  }));

  // Delete active version Shorts -> falls back to Main at its saved 55s.
  await useProjectStore.getState().deleteBranch("Shorts");
  expect(useProjectStore.getState().current?.project.branch).toBe("main");
  expect(usePlayerStore.getState().time).toBe(55);

  // Recreate a new version named Shorts -> starts at 0:00, not the deleted version's 18s.
  await useProjectStore.getState().switchBranch("Shorts", { from: project.head });
  expect(useProjectStore.getState().current?.project.branch).toBe("Shorts");
  expect(usePlayerStore.getState().time).toBe(0);
});

it("uses the workspace's working-cut time reader when leaving a version", () => {
  openProject("main");
  usePlayerStore.getState().setTime(99);
  const unregister = registerCutTimeReader(() => 24);
  try {
    setBranch("Clip 1");
    expect(usePlayerStore.getState().time).toBe(0);
    setBranch("main");
    expect(usePlayerStore.getState().time).toBe(24);
  } finally {
    unregister();
  }
});

it("prevents a delayed native pause event on the outgoing video from overwriting 0:00", () => {
  openProject("main");
  const video = document.createElement("video");
  let paused = false;
  Object.defineProperty(video, "readyState", { configurable: true, get: () => 4 });
  Object.defineProperty(video, "paused", { configurable: true, get: () => paused });
  Object.defineProperty(video, "ended", { configurable: true, get: () => false });
  Object.defineProperty(video, "duration", { configurable: true, get: () => 120 });
  Object.defineProperty(video, "currentTime", { configurable: true, value: 45, writable: true });
  video.pause = vi.fn(() => { paused = true; });
  player.attach(video);
  usePlayerStore.getState().setPlaying(true);
  usePlayerStore.getState().setTime(45);

  // Switching to Clip 1 pauses the outgoing video and resets playhead to 0:00.
  setBranch("Clip 1");
  expect(usePlayerStore.getState().playing).toBe(false);
  expect(usePlayerStore.getState().time).toBe(0);

  // Simulate the browser's queued async `pause` event firing on the outgoing video before unmount.
  video.dispatchEvent(new Event("pause"));
  expect(usePlayerStore.getState().time).toBe(0);
});

it("keeps each version's place after closing and reopening a project", () => {
  openProject("main");
  usePlayerStore.getState().setTime(40);
  setBranch("Clip 1");
  expect(usePlayerStore.getState().time).toBe(0);
  useProjectStore.setState({ current: null });

  openProject("Clip 1");
  usePlayerStore.getState().setTime(10);
  setBranch("main");
  expect(usePlayerStore.getState().time).toBe(40);
});

it("saves the working clock on quit but never applies it to another project or a replacement version", () => {
  const version = { projectId: PRJ, branch: "main", branchId: "original" };
  const unregister = registerCutTimeReader(() => 27.5, version);
  try {
    usePlayerStore.getState().setTime(99);
    saveVersionPlace();
    const write = vi.spyOn(localStorage, "setItem");
    saveVersionPlace();
    expect(write).not.toHaveBeenCalled();
  } finally { unregister(); }

  clearVersionPlaces();
  expect(savedVersionTime(version)).toBe(27.5);
  const renamed = { ...version, branch: "Renamed" };
  expect(savedVersionTime(renamed)).toBe(27.5);
  const leave = registerCutTimeReader(() => 35, renamed);
  try { saveVersionPlace(); } finally { leave(); }
  clearVersionPlaces();
  expect(savedVersionTime(renamed)).toBe(35);
  expect(savedVersionTime({ ...version, branchId: "replacement" })).toBe(0);
  expect(savedVersionTime({ ...version, projectId: "another" })).toBe(0);
  clearVersionPlaces(PRJ);
  expect(savedVersionTime(version)).toBe(0);
});

it("ignores broken saved times and keeps version switching working without storage", () => {
  const version = { projectId: PRJ, branch: "main" };
  const unregister = registerCutTimeReader(() => 40, version);
  try { saveVersionPlace(); } finally { unregister(); }
  const key = localStorage.key(0)!;
  for (const bad of ["{", "null", '[["main",{"time":"30"}]]', '[["main",{"time":-2}]]']) {
    localStorage.setItem(key, bad);
    clearVersionPlaces();
    expect(savedVersionTime(version)).toBe(0);
  }
  const denied = () => { throw new DOMException("unavailable", "SecurityError"); };
  vi.spyOn(localStorage, "getItem").mockImplementation(denied);
  vi.spyOn(localStorage, "setItem").mockImplementation(denied);
  openProject("main");
  usePlayerStore.getState().setTime(34);
  setBranch("Clip 1");
  setBranch("main");
  expect(usePlayerStore.getState().time).toBe(34);
});
