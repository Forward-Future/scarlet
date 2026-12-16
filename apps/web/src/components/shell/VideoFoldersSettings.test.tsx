// @vitest-environment happy-dom
import type { ServerSettings, VideoFoldersResponse } from "@scarlet/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildDb } from "../../lib/mock/fixtures";

const state = vi.hoisted(() => ({
  configured: [] as string[],
  customMissing: false,
  picked: null as string | null,
  revealed: [] as string[],
  updates: [] as Partial<ServerSettings>[],
}));

const defaultPath = "/Users/alex/Movies/Scarlet";
const moviesPath = "/Users/alex/Movies";
const downloadsPath = "/Users/alex/Downloads";
const desktopPath = "/Users/alex/Desktop";

function buildResponse(): VideoFoldersResponse {
  const std = [
    { name: "Movies", path: moviesPath },
    { name: "Downloads", path: downloadsPath },
    { name: "Desktop", path: desktopPath },
  ];
  const stdSet = new Set(std.map(s => s.path));
  return {
    homeDir: "/Users/alex",
    defaultFolder: { path: defaultPath, name: "Scarlet", exists: true },
    standardFolders: std.map(s => ({ ...s, exists: true, enabled: state.configured.includes(s.path) })),
    customFolders: state.configured
      .filter(p => !stdSet.has(p) && p !== defaultPath)
      .map(p => ({ path: p, name: p.split("/").pop() || p, exists: !state.customMissing, enabled: true })),
  };
}

vi.mock("../../lib/computerApi", () => ({
  computerApi: () => ({
    videoFolders: async () => buildResponse(),
    settings: async () => ({ settings: { ...buildDb().settings, remoteVideoFolders: state.configured } }),
    updateSettings: async (patch: Partial<ServerSettings>) => {
      state.updates.push(patch);
      if (patch.remoteVideoFolders) state.configured = [...patch.remoteVideoFolders];
      return { settings: { ...buildDb().settings, remoteVideoFolders: state.configured } };
    },
  }),
}));

vi.mock("../../lib/desktop", () => ({
  isDesktop: () => true,
  desktop: {
    pickFolder: async () => state.picked,
    revealPath: async (path: string) => { state.revealed.push(path); },
  },
}));

const { VideoFoldersSettings, formatFolderLocation } = await import("./VideoFoldersSettings");

let el: HTMLDivElement;
let root: Root;

const show = () => act(async () => { root.render(<VideoFoldersSettings />); });
const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  state.configured = [];
  state.customMissing = false;
  state.picked = null;
  state.revealed = [];
  state.updates = [];
  el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
});

afterEach(async () => {
  await act(async () => root.unmount());
  el.remove();
  vi.unstubAllGlobals();
});

describe("VideoFoldersSettings", () => {
  it("shows Scarlet's default video folder, reveals it on click, and toggles standard folders", async () => {
    await show();
    await flush();

    expect(el.textContent).toContain("Video folders");
    expect(el.querySelector('[aria-label="Browse from linked computers"]')?.textContent).toBe("Whole computer");
    expect(el.textContent).toContain("Scarlet");
    expect(el.textContent).toContain("Default");
    expect(el.textContent).toContain("Movies › Scarlet");
    expect(el.textContent).toContain("Home › Downloads");
    expect(el.textContent).toContain("Transferred videos are saved here");

    const revealBtn = el.querySelector<HTMLButtonElement>(".video-folder-action")!;
    await act(async () => revealBtn.click());
    expect(state.revealed).toEqual([defaultPath]);

    const downloadsToggle = el.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Include Downloads"]')!;
    expect(downloadsToggle.getAttribute("aria-checked")).toBe("false");
    await act(async () => downloadsToggle.click());
    await flush();

    expect(state.updates).toEqual([{ remoteVideoFolders: [downloadsPath] }]);
    expect(el.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Include Downloads"]')!.getAttribute("aria-checked")).toBe("true");
  });

  it("adds custom folders via the native picker, warns on duplicates, and lets the editor remove them", async () => {
    await show();
    await flush();

    const addBtn = [...el.querySelectorAll("button")].find(b => b.textContent?.includes("Add folder"))!;

    // Picking Scarlet's default folder explains it is already included.
    state.picked = defaultPath;
    await act(async () => addBtn.click());
    await flush();
    expect(el.textContent).toContain("already included");
    expect(state.updates).toEqual([]);

    // Picking a custom folder adds it and shows its human-readable location in the list.
    state.picked = "/Volumes/Footage/YouTube Raw";
    await act(async () => addBtn.click());
    await flush();
    expect(state.updates).toEqual([{ remoteVideoFolders: ["/Volumes/Footage/YouTube Raw"] }]);
    expect(el.textContent).toContain("YouTube Raw");
    expect(el.textContent).toContain("Footage › YouTube Raw");

    // Removing the custom folder clears it from settings.
    const removeBtn = el.querySelector<HTMLButtonElement>('button[aria-label="Remove YouTube Raw"]')!;
    await act(async () => removeBtn.click());
    await flush();
    expect(state.updates).toEqual([
      { remoteVideoFolders: ["/Volumes/Footage/YouTube Raw"] },
      { remoteVideoFolders: [] },
    ]);
    expect(el.textContent).not.toContain("YouTube Raw");
  });

  it("formats folder locations cleanly for home, nested, iCloud, external drive, and Windows paths", () => {
    expect(formatFolderLocation("/Users/alex/Movies/Scarlet", "/Users/alex")).toBe("Movies › Scarlet");
    expect(formatFolderLocation("/Users/alex/Downloads", "/Users/alex")).toBe("Home › Downloads");
    expect(formatFolderLocation("/Users/alex/Documents/Work/2026/Clients/YouTube", "/Users/alex")).toBe("Documents › … › Clients › YouTube");
    expect(formatFolderLocation("/Users/alex/Library/Mobile Documents/com~apple~CloudDocs/Clips", "/Users/alex")).toBe("iCloud Drive › Clips");
    expect(formatFolderLocation("/Volumes/Samsung T7/Archive/2026/Raw/YouTube", "/Users/alex")).toBe("Samsung T7 › … › Raw › YouTube");
    expect(formatFolderLocation("C:\\Users\\Alex\\Videos\\Scarlet", "C:\\Users\\Alex")).toBe("Videos › Scarlet");
    expect(formatFolderLocation("D:\\Footage\\YouTube", "C:\\Users\\Alex")).toBe("D: › Footage › YouTube");
    // Respects custom homeDir so non-standard home paths still read cleanly.
    expect(formatFolderLocation("/tmp/custom-home/Movies/Scarlet", "/tmp/custom-home")).toBe("Movies › Scarlet");
    expect(formatFolderLocation("/tmp/custom-home/YouTube Footage", "/tmp/custom-home")).toBe("Home › YouTube Footage");
  });
});
