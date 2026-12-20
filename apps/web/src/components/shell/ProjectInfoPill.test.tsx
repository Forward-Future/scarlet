// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { LinkedDevicesView, StyleGuideRecord } from "@scarlet/shared";
import { buildDb } from "../../lib/mock/fixtures";
import { AGENT_LABEL, useHostsStore } from "../../stores/hosts";
import { useProjectStore } from "../../stores/project";
import { useStyleGuidesStore } from "../../stores/styleGuides";
import { useUiStore } from "../../stores/ui";

const mocks = vi.hoisted(() => ({
  activeDevice: "",
  devicesView: null as LinkedDevicesView | null,
}));

vi.mock("../../lib/client", async () => {
  const actual = await vi.importActual<typeof import("../../lib/client")>("../../lib/client");
  return {
    ...actual,
    get activeDevice() { return mocks.activeDevice; },
  };
});

vi.mock("../../lib/linkedDevices", async () => {
  const actual = await vi.importActual<typeof import("../../lib/linkedDevices")>("../../lib/linkedDevices");
  return {
    ...actual,
    useDeviceList: () => ({ view: mocks.devicesView, peers: [], refresh: vi.fn(), error: "" }),
  };
});

import { describeProjectComputer, ProjectInfoPill } from "./ProjectInfoPill";

let root: Root;
let el: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mocks.activeDevice = "";
  mocks.devicesView = null;
  useUiStore.setState({ projectSettingsOpen: false, wsStatus: "open" });
  useStyleGuidesStore.setState({ styleGuides: [], status: "ready", error: null });
  el = document.createElement("div");
  document.body.appendChild(el);
  root = createRoot(el);
});

afterEach(async () => {
  await act(async () => root.unmount());
  el.remove();
  useProjectStore.setState({ current: null });
  vi.restoreAllMocks();
});

async function click(target: Element) {
  await act(async () => {
    target.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

function seedProject(overrides?: {
  name?: string;
  settings?: Partial<ReturnType<typeof buildDb>["projects"][0]["settings"]>;
  media?: ReturnType<typeof buildDb>["projects"][0]["media"];
  styleGuide?: ReturnType<typeof buildDb>["projects"][0]["styleGuide"];
}) {
  const db = buildDb();
  const base = db.projects[0]!;
  const project = {
    ...base,
    name: overrides?.name ?? "Cryptography Emergency",
    settings: { ...base.settings, aspect: "16:9" as const, width: 1920, height: 1080, fps: 30, ...overrides?.settings },
    styleGuide: overrides?.styleGuide,
  };
  useProjectStore.setState({
    current: {
      id: project.id,
      project,
      timeline: db.timelines[project.head!]!,
      media: overrides?.media ?? base.media,
      changes: db.changes,
      notes: db.notes,
      renders: db.renders,
      tasks: db.tasks,
      taskEvents: db.taskEvents,
    },
  });
}

it("keeps the full project name accessible in the tab bar without repeating it beside the tab", async () => {
  seedProject({ name: "Documentary" });
  await act(async () => root.render(<ProjectInfoPill compact />));
  const button = el.querySelector("button.project-info-trigger")!;
  expect(button.getAttribute("aria-label")).toContain("Documentary");
  expect(button.textContent).not.toContain("Documentary");
  await click(button);
  expect(el.querySelector(".project-info-menu-title")?.textContent).toBe("Documentary");
});

it("shows the project name without device chrome on a single computer, opens the clean-list dropdown, and opens Project settings", async () => {
  const db = buildDb();
  const sizedMedia = [
    { ...db.projects[0]!.media[0]!, fingerprintStamp: { size: 3 * 1024 ** 3, mtimeMs: 1, ctimeMs: 1 } },
    { ...db.projects[0]!.media[1]!, fingerprintStamp: { size: 512 * 1024 ** 2, mtimeMs: 1, ctimeMs: 1 } },
    // Generated graphic must not inflate the user media file count.
    { id: "med_gfx", kind: "graphic" as const, name: "title.html", path: "graphics/title.html" },
  ];
  seedProject({ media: sizedMedia });
  useStyleGuidesStore.setState({
    styleGuides: [{
      id: "sg_1",
      name: "matt-talking-head",
      isDefault: true,
      createdAt: "2026-12-01T00:00:00Z",
      updatedAt: "2026-12-01T00:00:00Z",
    } as StyleGuideRecord],
  });

  await act(async () => { root.render(<ProjectInfoPill />); });

  const container = el.querySelector<HTMLElement>(".project-info")!;
  expect(container.getAttribute("data-tauri-drag-region")).toBe("false");

  const trigger = el.querySelector<HTMLButtonElement>(".project-info-trigger")!;
  expect(trigger.textContent).toContain("Cryptography Emergency");
  expect(trigger.querySelector(".project-info-device")).toBeNull();
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  expect(trigger.getAttribute("title")).toBeNull();
  expect(el.querySelector(".project-info-menu")).toBeNull();

  await click(trigger);
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
  expect(trigger.getAttribute("title")).toBeNull();

  const menu = el.querySelector<HTMLElement>('.project-info-menu[role="menu"]')!;
  expect(menu).not.toBeNull();
  expect(menu.querySelector(".project-info-menu-title")).toBeNull();
  expect(menu.querySelector(".project-info-menu-device")?.textContent).toBe("This computer");
  expect(menu.querySelector(".project-info-dot")).toBeNull();

  const rows = [...menu.querySelectorAll(".project-info-kv-row")].map(r => [
    r.querySelector("dt")?.textContent,
    r.querySelector("dd")?.textContent,
  ]);
  expect(rows).toEqual([
    ["Computer", "This computer"],
    ["Format", "1080p · 30 fps"],
    ["Media", "2 files · 3.50 GB"],
    ["Style", "@matt-talking-head"],
  ]);

  const settingsBtn = menu.querySelector<HTMLButtonElement>(".project-info-action")!;
  expect(settingsBtn.textContent).toContain("Project settings");
  await click(settingsBtn);

  expect(useUiStore.getState().projectSettingsOpen).toBe(true);
  expect(el.querySelector(".project-info-menu")).toBeNull();
});

it("shows the full project title at the top of the menu only when the bar title is truncated", async () => {
  seedProject({ name: "Very Long Project Name That Overflows The Header Bar" });
  await act(async () => { root.render(<ProjectInfoPill />); });

  const nameEl = el.querySelector<HTMLElement>(".project-info-name")!;
  Object.defineProperty(nameEl, "clientWidth", { configurable: true, value: 120 });
  Object.defineProperty(nameEl, "scrollWidth", { configurable: true, value: 260 });

  await click(el.querySelector(".project-info-trigger")!);
  expect(el.querySelector(".project-info-menu-title")?.textContent).toBe(
    "Very Long Project Name That Overflows The Header Bar",
  );

  // Widening the bar so the title fits removes the repeated header on resize.
  Object.defineProperty(nameEl, "clientWidth", { configurable: true, value: 260 });
  await act(async () => { window.dispatchEvent(new Event("resize")); });
  expect(el.querySelector(".project-info-menu-title")).toBeNull();
});

it("closes on Escape (restoring trigger focus) and on outside mousedown", async () => {
  seedProject({ media: [], settings: { width: 3840, height: 2160, fps: 23.976 } });
  await act(async () => { root.render(<ProjectInfoPill />); });

  const trigger = el.querySelector<HTMLButtonElement>(".project-info-trigger")!;
  await click(trigger);
  const menu = el.querySelector(".project-info-menu")!;
  const rows = [...menu.querySelectorAll(".project-info-kv-row")].map(r => [
    r.querySelector("dt")?.textContent,
    r.querySelector("dd")?.textContent,
  ]);
  expect(rows).toEqual([
    ["Computer", "This computer"],
    ["Format", "4K · 23.976 fps"],
    ["Media", "No files"],
  ]);

  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  expect(el.querySelector(".project-info-menu")).toBeNull();
  expect(document.activeElement).toBe(trigger);

  await click(trigger);
  expect(el.querySelector(".project-info-menu")).not.toBeNull();
  await act(async () => {
    document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
  });
  expect(el.querySelector(".project-info-menu")).toBeNull();
});

it("shows the computer badge without a green dot when connected, and shows an offline dot only when disconnected", async () => {
  const studioId = "22222222-2222-4222-8222-222222222222";
  mocks.devicesView = {
    state: "on",
    device: { id: "11111111-1111-4111-8111-111111111111", name: "MacBook Pro" },
    peers: [{ id: studioId, name: "Mac Studio", online: true }],
  };
  seedProject();

  // Local project when another computer is linked
  await act(async () => { root.render(<ProjectInfoPill />); });
  expect(el.querySelector(".project-info-device-name")?.textContent).toBe("MacBook Pro");
  expect(el.querySelector(".project-info-device-name .computer-icon")?.getAttribute("title")).toBe("Laptop");
  expect(el.querySelector(".project-info-trigger .project-info-dot")).toBeNull();
  await click(el.querySelector(".project-info-trigger")!);
  expect(el.querySelector(".project-info-menu .project-info-dot")).toBeNull();
  expect(el.querySelector(".project-info-menu-device")?.textContent).toBe("MacBook Pro·This computer");
  await click(el.querySelector(".project-info-trigger")!);

  // Remote project hosted on Mac Studio (online)
  mocks.activeDevice = studioId;
  await act(async () => { root.render(<ProjectInfoPill />); });
  expect(el.querySelector(".project-info-device-name")?.textContent).toBe("Mac Studio");
  expect(el.querySelector(".project-info-trigger .project-info-dot")).toBeNull();
  await click(el.querySelector(".project-info-trigger")!);
  expect(el.querySelector(".project-info-menu .project-info-dot")).toBeNull();
  expect(el.querySelector(".project-info-menu-device")?.textContent).toBe("Mac Studio");

  // Remote project when Mac Studio goes offline
  mocks.devicesView = {
    ...mocks.devicesView,
    peers: [{ id: studioId, name: "Mac Studio", online: false }],
  };
  await act(async () => { root.render(<ProjectInfoPill />); });
  expect(el.querySelector(".project-info-trigger .project-info-dot.is-bad")).not.toBeNull();
  expect(el.querySelector(".project-info-menu .project-info-dot.is-bad")).not.toBeNull();
  expect(el.querySelector(".project-info-device")?.firstElementChild?.classList.contains("project-info-device-name")).toBe(true);
  expect(el.querySelector(".project-info-menu-device")?.firstElementChild?.classList.contains("project-info-menu-device-name")).toBe(true);
  expect(el.querySelector(".project-info-menu-device-detail .project-info-dot.is-bad")).not.toBeNull();
  expect(el.querySelector(".project-info-menu-device")?.textContent).toBe("Mac Studio·Offline");
  expect(el.querySelector(".project-info-menu-device .computer-icon")?.getAttribute("title")).toBe("Mac Studio");
});

it("resolves computer display cleanly across edge states", () => {
  expect(describeProjectComputer({ activeDevice: "", devices: null, wsStatus: "open" })).toEqual({
    showBadge: false, tone: "dim",
  });
  expect(describeProjectComputer({
    activeDevice: "",
    devices: { state: "off", device: { id: "a", name: "Studio Mac" }, peers: [] },
    wsStatus: "open",
  })).toEqual({
    device: { id: "a", name: "Studio Mac" }, showBadge: false, tone: "dim",
  });
  expect(describeProjectComputer({
    activeDevice: "99999999-9999-4999-8999-999999999999",
    devices: null,
    wsStatus: "closed",
  })).toEqual({
    device: { id: "99999999-9999-4999-8999-999999999999", name: "Linked device" }, showBadge: true, tone: "bad", detail: "Offline",
  });
});

it("prefers the project's own style over the default style and formats custom aspect sizes", async () => {
  seedProject({
    settings: { aspect: "custom", width: 1440, height: 1080, fps: 25 },
    styleGuide: { name: "Brand guide.pdf", savedAt: "2026-12-01T00:00:00Z" },
  });
  useStyleGuidesStore.setState({
    styleGuides: [{
      id: "sg_1",
      name: "default-look",
      isDefault: true,
      createdAt: "2026-12-01T00:00:00Z",
      updatedAt: "2026-12-01T00:00:00Z",
    } as StyleGuideRecord],
  });
  await act(async () => { root.render(<ProjectInfoPill />); });
  await click(el.querySelector(".project-info-trigger")!);
  const rows = [...el.querySelectorAll(".project-info-kv-row")].map(r => [
    r.querySelector("dt")?.textContent,
    r.querySelector("dd")?.textContent,
  ]);
  expect(rows).toEqual([
    ["Computer", "This computer"],
    ["Format", "1440×1080 · 25 fps"],
    ["Media", "3 files"],
    ["Style", "Brand guide.pdf"],
  ]);
});

it("shows live monochrome Synced (and amber Out of sync) on library styles for remote projects, but never for project-only style files", async () => {
  const studioId = "22222222-2222-4222-8222-222222222222";
  mocks.activeDevice = studioId;
  seedProject({ name: "Crypto2 Mac Studio" });
  useStyleGuidesStore.setState({
    styleGuides: [{
      id: "sg_1",
      name: "matthew-berman",
      isDefault: true,
      createdAt: "2026-12-01T00:00:00Z",
      updatedAt: "2026-12-01T00:00:00Z",
    } as StyleGuideRecord],
  });
  mocks.devicesView = {
    state: "on",
    device: { id: "11111111-1111-4111-8111-111111111111", name: "Matthew’s MacBook Pro", kind: "laptop" },
    peers: [{ id: studioId, name: "Matthew’s Mac Studio", kind: "mac-studio", online: true, status: "online" }],
    librarySync: {
      state: "synced",
      kinds: { style: "synced", skill: "synced", transition: "synced", lut: "synced" },
      syncing: false,
      peers: [{
        id: studioId,
        name: "Matthew’s Mac Studio",
        state: "synced",
        kinds: { style: "synced", skill: "synced", transition: "synced", lut: "synced" },
        pending: { style: [], skill: [], transition: [], lut: [] },
      }],
    },
  };

  await act(async () => { root.render(<ProjectInfoPill />); });
  await click(el.querySelector(".project-info-trigger")!);
  const syncEl = el.querySelector<HTMLElement>(".project-info-menu .sync-status")!;
  expect(syncEl).not.toBeNull();
  expect(syncEl.textContent).toBe("Synced");
  expect(syncEl.classList.contains("is-warn")).toBe(false);
  expect(syncEl.getAttribute("title")).toBe("Same version as on this computer — click to open");

  // Out of sync switches to amber warning state.
  mocks.devicesView = {
    ...mocks.devicesView,
    librarySync: {
      state: "out_of_sync",
      kinds: { style: "out_of_sync", skill: "synced", transition: "synced", lut: "synced" },
      syncing: false,
      peers: [{
        id: studioId,
        name: "Matthew’s Mac Studio",
        state: "out_of_sync",
        kinds: { style: "out_of_sync", skill: "synced", transition: "synced", lut: "synced" },
        pending: { style: ["sg_1"], skill: [], transition: [], lut: [] },
      }],
    },
  };
  await act(async () => { root.render(<ProjectInfoPill />); });
  const warnEl = el.querySelector<HTMLElement>(".project-info-menu .sync-status")!;
  expect(warnEl.textContent).toBe("Out of sync");
  expect(warnEl.classList.contains("is-warn")).toBe(true);

  // Project-only legacy style guide never claims to be synced.
  seedProject({ name: "Crypto2 Mac Studio", styleGuide: { name: "Brand.pdf", savedAt: "2026-12-01T00:00:00Z" } });
  await act(async () => { root.render(<ProjectInfoPill />); });
  expect(el.querySelector(".project-info-menu .sync-status")).toBeNull();
});

it("keeps unused signed-out providers muted on a linked computer and warns only when a selected model is affected", async () => {
  const studioId = "22222222-2222-4222-8222-222222222222";
  const oldHosts = useHostsStore.getState();
  mocks.activeDevice = studioId;
  seedProject({ name: "Remote Interview" });
  mocks.devicesView = {
    state: "on",
    device: { id: "11111111-1111-4111-8111-111111111111", name: "MacBook Pro", kind: "laptop" },
    peers: [{ id: studioId, name: "Mac Studio", kind: "mac-studio", online: true, status: "online" }],
  };
  useHostsStore.setState({
    hosts: [{
      id: "hst_studio",
      userId: "usr_local",
      name: "Mac Studio",
      platform: "darwin",
      lastSeenAt: "2026-12-06T00:00:00Z",
      online: true,
      agents: [
        { id: "claude", installed: true, loggedIn: true, models: ["claude-opus-4-6"] },
        { id: "codex", installed: true, loggedIn: true, models: ["gpt-5.4"] },
        { id: "gemini", installed: true, loggedIn: false, models: [] },
      ],
    }],
    status: "ready",
  });
  try {
    await act(async () => { root.render(<ProjectInfoPill />); });
    expect(el.querySelector(".project-info-dot.is-warn")).toBeNull();
    await click(el.querySelector(".project-info-trigger")!);
    const rows = [...el.querySelectorAll(".project-info-kv-row")];
    const providersRow = rows.find(r => r.querySelector("dt")?.textContent === "Providers");
    const hosts = useHostsStore.getState().hosts;
    const signedOut = hosts[0]!.agents.find(a => !a.loggedIn)!;
    expect(providersRow?.querySelector("dd")?.textContent).toBe(`${AGENT_LABEL[signedOut.id]} signed out`);
    expect(providersRow?.querySelector(".text-warn")).toBeNull();
    expect(providersRow?.querySelector(".text-muted")).not.toBeNull();
    expect(providersRow?.querySelector("button, a")).toBeNull();
    expect(providersRow?.classList.contains("is-style-link")).toBe(false);

    await act(() => useHostsStore.setState({ modelSettings: { watching: "gemini:sample-model", listening: "auto", taskModels: [] } }));
    expect(el.querySelector(".project-info-dot.is-warn")).not.toBeNull();
    expect(el.querySelector("[data-project-info-providers] .text-warn")).not.toBeNull();

    await act(() => useHostsStore.setState({
      hosts: hosts.map(h => ({ ...h, agents: h.agents.filter(a => a.loggedIn) })),
      modelSettings: null,
    }));
    expect(el.querySelector(".project-info-dot.is-warn")).toBeNull();
    expect(el.querySelector("[data-project-info-providers]")).toBeNull();

    mocks.activeDevice = "";
    await act(() => useHostsStore.setState({ hosts }));
    await click(el.querySelector("[data-project-info-providers] button")!);
    expect(useUiStore.getState().agentSetupOpen).toBe(true);
  } finally {
    useHostsStore.setState(oldHosts, true);
    useUiStore.setState({ agentSetupOpen: false });
  }
});
