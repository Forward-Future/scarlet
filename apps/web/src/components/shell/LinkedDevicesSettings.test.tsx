// @vitest-environment happy-dom
import { computerKinds, type LinkedDevicesView } from "@scarlet/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const setApproval = vi.hoisted(() => vi.fn<(id: string, approved: boolean) => Promise<void>>());
const readHosts = vi.hoisted(() => vi.fn());
const state = vi.hoisted(() => ({ readError: "", view: null as LinkedDevicesView | null, reconnected: null as LinkedDevicesView | null, calls: [] as string[], bodies: [] as unknown[], refresh: vi.fn(), opened: [] as string[], awakeAsked: 0, peerHosts: {} as Record<string, unknown[]> }));
vi.mock("../../lib/client", async () => {
  const actual = await vi.importActual<typeof import("../../lib/client")>("../../lib/client");
  return {
    ...actual,
    clientForDevice: (id: string) => ({
      hosts: async () => { readHosts(id); return { hosts: state.peerHosts[id] ?? [] }; },
    }),
  };
});
vi.mock("../../lib/linkedDevices", () => ({
  devicesAvailable: true,
  setTailnetPeerApproval: setApproval,
  useDeviceList: () => ({ view: state.view, peers: [], refresh: state.refresh, error: state.readError }),
  deviceCall: vi.fn(async (path: string, method = "GET", body?: unknown) => {
    state.calls.push(method + " " + path);
    if (body !== undefined) state.bodies.push(body);
    if (path === "/server-candidates") return [
      { id: "a", name: "Station", ip: "100.70.0.1", online: true },
      { id: "b", name: "Spark", ip: "100.70.0.2", online: false },
    ];
    if (path === "/install-server") return { id: studio.id, name: "Office", authURL: "https://login.tailscale.com/a/setup" };
    if (path.startsWith("/server/")) return { automatic: true, phase: "ready", version: "1.2.3", free: 30e9, tasks: 0, renders: 2, transcription: true };
    return path === "/sign-in" ? { ...state.view, state: "signingIn", authURL: "https://login.tailscale.com/a/abc" } : state.view;
  }),
  reconnectDevice: vi.fn(async (id?: string) => { state.calls.push("POST /reconnect " + id); return state.reconnected ?? state.view; }),
}));
vi.mock("../../lib/desktop", () => ({ isDesktop: () => true, desktop: { openUrl: async (url: string) => { state.opened.push(url); }, stayAwakeRefresh: async () => { state.awakeAsked++; } } }));
const { LinkedDevicesSettings } = await import("./LinkedDevicesSettings");

let el: HTMLDivElement;
let root: Root;
const device = { id: "11111111-1111-4111-8111-111111111111", name: "MacBook Pro" };
const studio = { id: "22222222-2222-4222-8222-222222222222", name: "Mac Studio" };
const show = (view: LinkedDevicesView) => act(async () => { state.view = view; root.render(<LinkedDevicesSettings />); });
const button = (text: string) => [...el.querySelectorAll("button")].find(b => b.textContent?.trim() === text);
const text = () => el.textContent?.replace(/\s+/g, " ") ?? "";

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setApproval.mockReset().mockResolvedValue(undefined); readHosts.mockClear();
  state.readError = ""; state.calls = []; state.bodies = []; state.opened = []; state.reconnected = null; state.refresh.mockClear(); state.awakeAsked = 0; state.peerHosts = {};
  el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
});
afterEach(async () => {
  await act(async () => root.unmount());
  el.remove();
  vi.unstubAllGlobals();
});

describe("LinkedDevicesSettings", () => {
  it("signs in with one press and opens the sign-in page", async () => {
    await show({ state: "off", device, peers: [] });
    expect(text()).toContain("Your other computers");
    expect(text()).toContain("Not signed in");
    expect(text()).toContain("Uses a free Tailscale account");
    await act(async () => button("Sign in")!.click());
    expect(state.calls).toEqual(["POST /sign-in"]);
    expect(state.opened).toEqual(["https://login.tailscale.com/a/abc"]);
  });

  it("waits on the browser, with Cancel", async () => {
    await show({ state: "signingIn", authURL: "https://login.tailscale.com/a/abc", device, peers: [] });
    expect(text()).toContain("Finish signing in to Tailscale in your browser…");
    expect(button("Sign in")).toBeUndefined();
    await act(async () => button("Cancel")!.click());
    expect(state.calls).toEqual(["POST /sign-out"]);
  });

  it("lists this computer, says what to do next, and lists the others with live connected/offline status", async () => {
    await show({ state: "on", account: "you@gmail.com", device, peers: [] });
    expect(text()).toContain("MacBook ProConnected · This computer");
    expect(text()).toContain("Now sign in on your other computers with the same Tailscale account.");
    expect(text()).toContain("Signed in to Tailscale as you@gmail.com");
    const rows = () => [...el.querySelectorAll(".linked-setting-row")];
    expect(rows()[0]!.querySelector(".bg-ok")).not.toBeNull();
    await show({ state: "on", account: "you@gmail.com", device, peers: [{ ...studio, online: true, projects: 1 }] });
    expect(text()).toContain("Mac StudioConnected · 1 project");
    expect(text()).not.toContain("Now sign in on your other computers");
    expect(rows()[1]!.querySelector(".bg-ok")).not.toBeNull();
    expect(rows()[1]!.querySelector(".bg-bad")).toBeNull();
    await show({ state: "on", account: "you@gmail.com", device, peers: [{ ...studio, online: false, lastSeen: new Date(Date.now() - 2 * 3600e3).toISOString() }] });
    expect(text()).toContain("Mac StudioOffline · last seen 2h ago");
    expect(rows()[1]!.querySelector(".bg-bad")).not.toBeNull();
    expect(rows()[1]!.querySelector(".bg-ok")).toBeNull();
    // Without an account email, the footer still makes it clear the sign-in is Tailscale.
    await show({ state: "on", device, peers: [] });
    expect(text()).toContain("Signed in to Tailscale");
    expect(text()).not.toContain("Signed in to Tailscale as");
  });

  it("keeps approval out of the usual sign-in and confirms the exact Tailscale ID, even for identical names", async () => {
    const first = { id: "nFirst", name: "Edit bay", approved: false, online: true };
    const second = { ...first, id: "nSecond" };
    const active = { state: "on" as const, device, peers: [] };
    await show(active);
    expect(text()).not.toContain("Tailscale ID");
    expect(button("Approve")).toBeUndefined();
    const optedIn = { ...active, tailnetNodeId: "nLocal", tailnetPeers: [first, second] };
    await show(optedIn);
    expect(text()).toContain("This computer · Tailscale ID nLocal");
    expect(text()).toContain("Not approved · Tailscale ID nSecond");
    expect(button("Remove")).toBeUndefined();
    expect(readHosts).not.toHaveBeenCalled();
    const open = () => act(async () => el.querySelector<HTMLButtonElement>('[aria-label="Approve Edit bay (nSecond)"]')!.click());
    await open();
    const dialog = () => document.querySelector("dialog");
    expect(dialog()?.textContent).toContain("Tailscale ID nSecond");
    expect(dialog()?.textContent).not.toContain("nFirst");
    expect(dialog()?.textContent).toContain("open and edit your projects");
    expect(setApproval).not.toHaveBeenCalled();
    // A replacement with the same name cannot inherit the first computer’s confirmation.
    await show({ ...optedIn, tailnetPeers: [first] });
    expect(dialog()).toBeNull();
    await show(optedIn);
    await open();
    await act(async () => dialog()!.querySelector<HTMLButtonElement>(".btn-primary")!.click());
    expect(setApproval).toHaveBeenCalledExactlyOnceWith(second.id, true);
    expect(dialog()).toBeNull();
    await show({ ...optedIn, state: "starting" });
    expect(button("Approve")).toBeUndefined();
    expect(text()).not.toContain("Tailscale ID");
  });

  it("can revoke an offline computer, keeping a failed decision visible for retry", async () => {
    const peer = { id: "nOffline", name: "Edit bay", approved: true, online: false };
    await show({ state: "on", device, peers: [], tailnetPeers: [peer] });
    expect(text()).toContain("Approved · Offline · Tailscale ID nOffline");
    const open = () => act(async () => button("Revoke access")!.click());
    await open();
    await act(async () => document.querySelector<HTMLButtonElement>("dialog .btn-ghost")!.click());
    expect(setApproval).not.toHaveBeenCalled();
    await open();
    setApproval.mockRejectedValueOnce(new Error("Couldn’t revoke access."));
    const confirm = () => act(async () => document.querySelector<HTMLButtonElement>("dialog .btn-danger")!.click());
    await confirm();
    expect(document.querySelector("dialog")?.textContent).toContain("Couldn’t revoke access.");
    expect(setApproval).toHaveBeenCalledExactlyOnceWith(peer.id, false);
    await confirm();
    expect(setApproval).toHaveBeenCalledTimes(2);
    expect(document.querySelector("dialog")).toBeNull();
    expect(readHosts).not.toHaveBeenCalled();
  });

  it("shows the hardware beside renamed computers and a fallback for older peers", async () => {
    await show({ state: "on", device: { ...device, name: "Field kit", kind: "laptop" }, peers: [
      { ...studio, name: "Color suite", kind: "mac-studio", online: false },
      { id: "mini", name: "Mira’s Mac mini", online: true },
      { id: "imac", name: "Editing iMac", online: true },
      { id: "tower", name: "Mira’s Mac Pro", online: true },
      { id: "unknown", name: "Bay 2", online: true },
    ] });
    expect([...el.querySelectorAll(".linked-setting-row strong .computer-icon")].map(icon => icon.getAttribute("title")))
      .toEqual(["Laptop", "Mac Studio", "Mac mini", "All-in-one desktop", "Mac Pro", "Computer"]);
  });

  it("draws a different shape for every hardware type and for an unidentified computer", async () => {
    await show({ state: "on", device: { ...device, name: "Field kit" },
      peers: computerKinds.map(kind => ({ id: kind, name: "Edit bay", kind, online: true })) });
    const drawings = [...el.querySelectorAll(".linked-setting-row strong svg")].map(svg => svg.innerHTML);
    expect(drawings).toHaveLength(computerKinds.length + 1);
    expect(new Set(drawings).size).toBe(drawings.length);
  });

  it("asks before removing a computer, and signs out in one press", async () => {
    await show({ state: "on", account: "you@gmail.com", device, peers: [{ ...studio, online: true, projects: 0 }] });
    await act(async () => button("Remove")!.click());
    expect(document.body.textContent).toContain("Remove Mac Studio?");
    expect(state.calls).toEqual([]);
    const confirm = [...document.querySelectorAll("dialog button")].find(b => b.textContent?.trim() === "Remove") as HTMLButtonElement;
    await act(async () => confirm.click());
    expect(state.calls).toEqual(["DELETE /peers/" + studio.id]);
    await act(async () => button("Sign out")!.click());
    expect(state.calls).toContain("POST /sign-out");
  });

  it("stays awake for the other computers by default, and turns it off with one switch", async () => {
    await show({ state: "on", account: "you@gmail.com", stayAwake: true, device, peers: [{ ...studio, online: true, projects: 0 }] });
    expect(text()).toContain("Stay awake for your other computers");
    expect(text()).toContain("The screen still locks and turns off.");
    const awakeRow = el.querySelector(".linked-awake-row")!;
    expect(awakeRow).not.toBeNull();
    expect(awakeRow.classList.contains("linked-setting-row")).toBe(false);
    const toggle = awakeRow.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Stay awake for your other computers"]')!;
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(el.querySelector(".linked-footer")?.textContent).toContain("Signed in to Tailscale as you@gmail.com");
    const changed = vi.fn();
    window.addEventListener("scarlet:device-change", changed);
    try { await act(async () => toggle.click()); }
    finally { window.removeEventListener("scarlet:device-change", changed); }
    expect(state.calls).toEqual(["PUT /stay-awake"]);
    expect(state.bodies).toEqual([{ on: false }]);
    // The desktop app asks the engine again at once instead of at its next look.
    expect(state.awakeAsked).toBe(1);
    expect(changed).toHaveBeenCalledOnce();
    expect(state.refresh).not.toHaveBeenCalled();
    await show({ state: "on", account: "you@gmail.com", stayAwake: false, device, peers: [{ ...studio, online: true, projects: 0 }] });
    expect(el.querySelector('[role="switch"]')!.getAttribute("aria-checked")).toBe("false");
    // Signed out, there's nothing to stay awake for, and no switch.
    await show({ state: "off", device, peers: [] });
    expect(el.querySelector('[role="switch"]')).toBeNull();
  });

  it("keeps an offline computer listed with Reconnect, which tries it now and says when it still doesn't answer", async () => {
    const offline = { state: "on" as const, account: "you@gmail.com", device, peers: [{ ...studio, online: false, projects: 3 }] };
    await show(offline);
    expect(button("Remove")).toBeDefined();
    await act(async () => button("Reconnect")!.click());
    expect(state.calls).toEqual(["POST /reconnect " + studio.id]);
    expect(text()).toContain("Still offline");
    expect(state.refresh).not.toHaveBeenCalled();
    state.reconnected = { ...offline, peers: [{ ...studio, online: true, projects: 3 }] };
    await act(async () => button("Reconnect")!.click());
    expect(state.refresh).not.toHaveBeenCalled(); // reconnectDevice already refreshed every reader.
    // A connected computer has no Reconnect.
    await show(state.reconnected);
    expect(button("Reconnect")).toBeUndefined();
  });

  it("keeps the computers it knows listed, offline, while this computer's own link is down", async () => {
    await show({ state: "starting", device, peers: [{ ...studio, online: false, projects: 3 }] });
    expect(text()).toContain("Connecting to Tailscale…");
    expect(text()).toContain("MacBook ProNot connected · This computer");
    expect(text()).toContain("Mac StudioOffline");
    expect(button("Reconnect")).toBeDefined();
    expect(text()).not.toContain("Now sign in on your other computers");
  });

  it("keeps last seen current while the device list stays unchanged", async () => {
    vi.useFakeTimers();
    try {
      const lastSeen = new Date().toISOString();
      await show({ state: "on", device, peers: [{ ...studio, online: false, lastSeen }] });
      expect(text()).toContain("last seen just now");
      await act(async () => vi.advanceTimersByTimeAsync(60_000));
      expect(text()).toContain("last seen 1m ago");
      expect(state.refresh).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows Reconnecting… with no Reconnect button while actively reconnecting to a peer", async () => {
    await show({ state: "starting", device, peers: [{ ...studio, online: false, status: "reconnecting", projects: 3 }] });
    expect(text()).toContain("Mac StudioReconnecting…");
    expect(text()).not.toContain("Mac StudioOffline");
    expect(button("Reconnect")).toBeUndefined();
    expect(el.querySelector(".linked-setting-row.is-offline")).toBeNull();
  });

  it("opens sign-in again when Reconnect finds this computer has to sign in", async () => {
    await show({ state: "on", account: "you@gmail.com", device, peers: [{ ...studio, online: false }] });
    state.reconnected = { state: "signingIn", authURL: "https://login.tailscale.com/a/again", device, peers: [{ ...studio, online: false }] };
    await act(async () => button("Reconnect")!.click());
    expect(state.opened).toEqual(["https://login.tailscale.com/a/again"]);
  });

  it("stays out of a build that can't link computers", async () => {
    await show({ state: "unavailable", device, peers: [] });
    expect(el.innerHTML).toBe("");
  });

  it("shows what syncs automatically and live sync status once another computer is linked", async () => {
    await show({ state: "on", account: "you@gmail.com", device, peers: [] });
    expect(text()).not.toContain("Synced automatically");

    await show({
      state: "on",
      account: "you@gmail.com",
      device,
      peers: [{ ...studio, online: true, projects: 4 }],
      librarySync: {
        state: "synced",
        kinds: { style: "synced", skill: "synced", transition: "synced", lut: "synced" },
        syncing: false,
        peers: [{
          id: studio.id,
          name: studio.name,
          state: "synced",
          kinds: { style: "synced", skill: "synced", transition: "synced", lut: "synced" },
          pending: { style: [], skill: [], transition: [], lut: [] },
        }],
      },
    });
    expect(text()).toContain("Synced automatically");
    expect(text()).toContain("Styles, skills, custom transitions, and LUTs sync across your computers.");
    expect(text()).toContain("Task models sync across computers on the same Tailscale account.");
    expect(text()).toContain("Check their sync status in Models & accounts.");
    expect(text()).toContain("Projects, media, and sign-ins stay on each one.");
    expect(el.querySelector(".linked-sync-row .sync-status")?.textContent).toBe("Library up to date");
  });

  it("shows signed-out providers in amber on connected linked computers", async () => {
    state.peerHosts[studio.id] = [{
      id: "hst_studio",
      name: "Mac Studio",
      platform: "darwin",
      online: true,
      agents: [
        { id: "claude", installed: true, loggedIn: true, models: ["claude-opus-4-6"] },
        { id: "gemini", installed: true, loggedIn: false, models: [] },
      ],
    }];
    await show({ state: "on", account: "you@gmail.com", device, peers: [{ ...studio, online: true, projects: 2 }] });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(text()).toContain("Mac Studio");
    expect(text()).toContain("Connected · 2 projects");
    expect(el.querySelector(".linked-setting-row .text-warn")?.textContent).toBe("Gemini signed out");
  });
});

it("keeps a cold computer list visible and offers a retry on failure", async () => {
  state.view = null;
  await act(async () => root.render(<LinkedDevicesSettings />));
  expect(text()).toContain("Loading linked computers");
  state.readError = "Cannot reach this computer.";
  await act(async () => root.render(<LinkedDevicesSettings />));
  expect(text()).toContain(state.readError);
  await act(async () => button("Retry")!.click());
  expect(state.refresh).toHaveBeenCalledOnce();
});

it("discovers Linux servers when expanded and installs only the selected online machine", async () => {
  await show({ state: "on", account: "editor@example.com", device, peers: [] });
  expect(state.calls).not.toContain("GET /server-candidates");
  const setup = el.querySelector<HTMLInputElement>("#server-ssh")!.closest("details")!;
  await act(async () => { setup.open = true; setup.dispatchEvent(new Event("toggle")); });
  expect(el.querySelector<HTMLButtonElement>('[aria-label="Install Scarlet on Spark"]')?.disabled).toBe(true);
  await act(async () => el.querySelector<HTMLButtonElement>('[aria-label="Install Scarlet on Station"]')!.click());
  expect(state.bodies).toEqual([{ id: "a", ip: "100.70.0.1", user: "editor" }]);
  expect(state.opened).toEqual(["https://login.tailscale.com/a/setup"]);
});

it("installs with the chosen SSH host, opens sign-in and manages only online servers", async () => {
  await show({ state: "on", device, peers: [{ ...studio, online: true }] });
  expect(button("Manage Scarlet Server")).toBeUndefined();
  expect(button("Install on server")?.disabled).toBe(true);
  const host = el.querySelector<HTMLInputElement>("input[placeholder*='SSH']")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(host, "user@office");
    host.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => button("Install on server")!.click());
  expect(state.bodies).toContainEqual({ host: "user@office" });
  expect(state.opened).toEqual(["https://login.tailscale.com/a/setup"]);
  await show({ state: "on", device, peers: [{ ...studio, id: "other", name: "Office", online: true, managedServer: true }] });
  expect(button("Finish Tailscale sign-in")).toBeDefined();
  await show({ state: "on", device, peers: [{ ...studio, name: "Office", online: true, managedServer: true }] });
  expect(text()).toContain("Office is connected");
  await act(async () => button("Manage Scarlet Server")!.click());
  expect(text()).toContain("30.0 GB free");
  expect(text()).toContain("2 renders");
  await act(async () => button("Restart server")!.click());
  expect(state.bodies).not.toContainEqual({ action: "restart" });
});
