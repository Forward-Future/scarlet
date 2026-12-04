// @vitest-environment happy-dom
import type { LibraryMediaProject, LinkedDevicesView } from "@scarlet/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  view: null as LinkedDevicesView | null,
  here: [] as LibraryMediaProject[],
  away: {} as Record<string, LibraryMediaProject[]>,
  calls: [] as string[],
  revealed: [] as string[],
}));
vi.mock("../../lib/linkedDevices", () => ({
  devicesAvailable: true,
  useDeviceList: () => ({ view: state.view, peers: [{ id: "33333333-3333-4333-8333-333333333333", name: "Mac mini", online: false,
    projects: [{ id: "prj_old", name: "Old shoot", mediaCount: 4 }] }], refresh: vi.fn(), error: "" }),
  deviceCall: vi.fn(async (path: string) => {
    state.calls.push(path);
    const id = /^\/to\/([^/]+)\/api\/storage\/media$/.exec(path)?.[1];
    return { projects: id ? state.away[id] ?? [] : [] };
  }),
}));
vi.mock("../../lib/computerApi", () => ({ computerApi: () => ({ libraryMedia: async () => ({ projects: state.here }) }) }));
vi.mock("../../lib/desktop", () => ({ isDesktop: () => true, desktop: { revealPath: async (path: string) => { state.revealed.push(path); } } }));
const { AllMediaSettings } = await import("./AllMediaSettings");

let el: HTMLDivElement;
let root: Root;
const device = { id: "11111111-1111-4111-8111-111111111111", name: "MacBook Pro" };
const studio = { id: "22222222-2222-4222-8222-222222222222", name: "Mac Studio" };
const mini = { id: "33333333-3333-4333-8333-333333333333", name: "Mac mini" };
const text = () => el.textContent?.replace(/\s+/g, " ") ?? "";
const show = () => act(async () => { root.render(<AllMediaSettings />); });

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  state.calls = []; state.revealed = [];
  state.here = [
    { id: "prj_a", name: "Interview", files: [
      { id: "med_a", name: "A-cam.mov", kind: "video", duration: 125, size: 2_000_000_000, storage: "library", file: "/lib/projects/prj_a/media/med_a.mov" },
      { id: "med_b", name: "Lav.wav", kind: "audio", duration: 60, storage: "linked", missing: true, file: "/Volumes/Card/Lav.wav" },
    ] },
    { id: "prj_b", name: "Nothing yet", files: [] },
  ];
  state.away = { [studio.id]: [{ id: "prj_c", name: "Sent over", files: [{ id: "med_c", name: "Drone.mp4", kind: "video", duration: 30, size: 500_000_000, storage: "library" }] }] };
  el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
});
afterEach(async () => {
  await act(async () => root.unmount());
  el.remove();
  vi.unstubAllGlobals();
});

describe("AllMediaSettings", () => {
  it("lists this computer's files by project, without naming computers when there's only one", async () => {
    state.view = { state: "off", device, peers: [] };
    await show();
    expect(text()).toContain("All media");
    expect(text()).toContain("Every file you’ve added, project by project.");
    expect(text()).toContain("Interview");
    expect(text()).toContain("2 files");
    expect(text()).toContain("Nothing yet");
    expect(text()).toContain("No files");
    expect(text()).not.toContain("This computer");
    expect(el.querySelectorAll(".all-media-file")).toHaveLength(2);
    expect(text()).toContain("A-cam.mov");
    expect(text()).toContain("2:05");
    expect(text()).toContain("Missing");
    expect(state.calls).toEqual([]);
  });

  it("shows a file of this computer in its folder, but never one that's missing", async () => {
    state.view = { state: "off", device, peers: [] };
    await show();
    const reveals = el.querySelectorAll<HTMLButtonElement>(".all-media-reveal");
    expect(reveals).toHaveLength(1);
    await act(async () => reveals[0]!.click());
    expect(state.revealed).toEqual(["/lib/projects/prj_a/media/med_a.mov"]);
  });

  it.each(["starting", "signingIn"] as const)("keeps remembered projects while this computer is %s", async connection => {
    const reconnecting = connection === "starting";
    state.view = { state: connection, device, peers: [{ ...mini, online: false, status: reconnecting ? "reconnecting" : "offline" }] };
    await show();
    expect(text()).toContain("Mac mini");
    expect(text()).toContain("Old shoot");
    expect(text()).toContain(reconnecting ? "Reconnecting…" : "Offline");
    expect(!!el.querySelector('[aria-label="Reconnect to Mac mini"]')).toBe(!reconnecting);
    expect(state.calls).toEqual([]);

    state.view = { state: "off", device, peers: [{ ...mini, online: false }] };
    await show();
    expect(text()).not.toContain("Mac mini");
    expect(text()).not.toContain("Old shoot");
  });

  it("groups by computer, reads the connected ones and dims the offline ones", async () => {
    state.view = { state: "on", device, peers: [{ ...studio, online: true }, { ...mini, online: false, status: "offline" }] };
    await show();
    expect(state.calls).toEqual([`/to/${studio.id}/api/storage/media`]);
    expect(text()).toContain("on each of your computers");
    expect(text()).toContain("MacBook Pro");
    expect(text()).toContain("This computer");
    expect(text()).toContain("Mac Studio");
    expect(text()).toContain("Sent over");
    expect(text()).toContain("Drone.mp4");
    const groups = [...el.querySelectorAll(".all-media-computer")];
    expect(groups).toHaveLength(3);
    // Another computer's files are listed, not shown in a folder here.
    expect(groups[1]!.querySelector(".all-media-reveal")).toBeNull();
    expect(groups[2]!.classList.contains("is-offline")).toBe(true);
    expect(groups[2]!.textContent).toContain("Old shoot");
    expect(groups[2]!.textContent).toContain("4 files");
  });
});
