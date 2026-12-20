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
const { deviceCall } = await import("../../lib/linkedDevices");

let el: HTMLDivElement;
let root: Root;
const device = { id: "11111111-1111-4111-8111-111111111111", name: "MacBook Pro" };
const studio = { id: "22222222-2222-4222-8222-222222222222", name: "Mac Studio" };
const show = (view: LinkedDevicesView) => act(async () => { state.view = view; root.render(<LinkedDevicesSettings />); });
const button = (text: string) => [...document.querySelectorAll("button")].find(b => b.textContent?.trim() === text);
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

  it.each(["starting", "signingIn"] as const)("says Sign out, not Cancel, while computers are linked and this one's link is %s", async link => {
    // Signing out forgets them and their projects, which is more than Cancel beside a wait says.
    await show({ state: link, device, peers: [{ ...studio, online: false, projects: 3 }] });
    expect(button("Cancel")).toBeUndefined();
    await act(async () => button("Sign out")!.click());
    expect(state.calls).toEqual(["POST /sign-out"]);
    // Computers approved by hand can't be listed until the link is back, and are forgotten all the same.
    await show({ state: link, device, peers: [], unlistedPeers: true });
    expect(button("Cancel")).toBeUndefined();
    expect(button("Sign out")).toBeDefined();
    // With none linked there is only the sign-in to call off.
    await show({ state: link, device, peers: [] });
    expect(button("Cancel")).toBeDefined();
    expect(button("Sign out")).toBeUndefined();
  });

  it("lists this computer, says what to do next, and lists the others with live connected/offline status", async () => {
    await show({ state: "on", account: "you@gmail.com", device, peers: [] });
    expect(text()).not.toContain("Your other computers");
    expect(text()).toContain("MacBook ProThis computer");
    expect(text()).toContain("Now sign in on your other computers with the same Tailscale account.");
    expect(text()).toContain("Tailscale · you@gmail.com");
    const rows = () => [...el.querySelectorAll(".linked-setting-row")];
    expect(rows()[0]!.querySelector(".bg-ok")).not.toBeNull();
    await show({ state: "on", account: "you@gmail.com", device, peers: [{ ...studio, online: true, projects: 1 }] });
    expect(text()).toContain("Mac Studio1 project");
    expect(text()).not.toContain("Now sign in on your other computers");
    expect(rows()[1]!.querySelector(".bg-ok")).not.toBeNull();
    expect(rows()[1]!.querySelector(".bg-bad")).toBeNull();
    await show({ state: "on", account: "you@gmail.com", device, peers: [{ ...studio, online: false, lastSeen: new Date(Date.now() - 2 * 3600e3).toISOString() }] });
    expect(text()).toContain("Mac StudioOffline · last seen 2h ago");
    expect(rows()[1]!.querySelector(".bg-bad")).not.toBeNull();
    expect(rows()[1]!.querySelector(".bg-ok")).toBeNull();
    // Without an account email, the account bar still makes it clear the sign-in is Tailscale.
    await show({ state: "on", device, peers: [] });
    expect(text()).toContain("Signed in to Tailscale");
    expect(text()).not.toContain("Tailscale ·");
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
    expect(button("Remove computer…")).toBeUndefined();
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

  it("asks before removing a computer from its overflow menu, and signs out in one press", async () => {
    await show({ state: "on", account: "you@gmail.com", device, peers: [{ ...studio, online: true, projects: 0 }] });
    expect(text()).toContain("Mac StudioNo projects");
    await act(async () => el.querySelector<HTMLButtonElement>('[aria-label="More options for Mac Studio"]')!.click());
    await act(async () => button("Remove computer…")!.click());
    expect(document.body.textContent).toContain("Remove Mac Studio?");
    expect(state.calls).toEqual([]);
    const confirm = [...document.querySelectorAll("dialog button")].find(b => b.textContent?.trim() === "Remove") as HTMLButtonElement;
    await act(async () => confirm.click());
    expect(state.calls).toEqual(["DELETE /peers/" + studio.id]);
    await act(async () => button("Sign out")!.click());
    expect(state.calls).toContain("POST /sign-out");
  });

  it("stays awake when idle by default, and turns it off with one switch", async () => {
    await show({ state: "on", account: "you@gmail.com", stayAwake: true, device, peers: [{ ...studio, online: true, projects: 0 }] });
    expect(text()).toContain("Stay awake when idle");
    expect(text()).toContain("Your screen still locks.");
    const awakeRow = el.querySelector(".linked-awake-row")!;
    expect(awakeRow).not.toBeNull();
    expect(awakeRow.classList.contains("linked-setting-row")).toBe(false);
    const toggle = awakeRow.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Stay awake when idle"]')!;
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(el.querySelector(".linked-account-status")?.textContent).toContain("Tailscale · you@gmail.com");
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

  it("keeps an offline computer listed with Reconnect right on the row, which tries it now and says when it still doesn't answer", async () => {
    const offline = { state: "on" as const, account: "you@gmail.com", device, peers: [{ ...studio, online: false, projects: 3 }] };
    await show(offline);
    expect(el.querySelector('[aria-label="More options for Mac Studio"]')).not.toBeNull();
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

  it("shows a concise sync note with Models once another computer is linked", async () => {
    await show({ state: "on", account: "you@gmail.com", device, peers: [] });
    expect(text()).not.toContain("sync automatically");

    await show({
      state: "on",
      account: "you@gmail.com",
      device,
      peers: [{ ...studio, online: true, projects: 4 }],
    });
    expect(text()).toContain("Styles, skills, transitions, LUTs, and task models sync automatically");
    expect(text()).toContain("check task models in Models");
    expect(text()).toContain("Projects, media, and sign-ins stay on each computer.");
  });

  it("shows signed-out providers muted on a linked computer when another provider is signed in", async () => {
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
    expect(text()).toContain("2 projects");
    expect(el.querySelector(".linked-setting-row .text-warn")).toBeNull();
    expect(el.querySelector(".linked-setting-row .text-muted")?.textContent).toBe("Gemini signed out");
  });

  it("asks a linked computer about its sign-ins again on return to the window and every half minute, but not while hidden or once left", async () => {
    vi.useFakeTimers();
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    const signedIn = (loggedIn: boolean) => {
      state.peerHosts[studio.id] = [{ id: "hst_studio", name: "Mac Studio", platform: "darwin", online: true, agents: [{ id: "gemini", installed: true, loggedIn, models: [] }] }];
    };
    const note = () => el.querySelector(".linked-setting-row .text-warn")?.textContent;
    const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    try {
      signedIn(false);
      await show({ state: "on", account: "you@gmail.com", device, peers: [{ ...studio, online: true }] });
      expect(note()).toBe("Gemini signed out");
      signedIn(true);
      await act(async () => { window.dispatchEvent(new Event("focus")); });
      expect(note()).toBeUndefined();
      signedIn(false);
      await wait(30_000);
      expect(note()).toBe("Gemini signed out");
      signedIn(true);
      hidden.mockReturnValue(true);
      readHosts.mockClear();
      await wait(60_000);
      expect(readHosts).not.toHaveBeenCalled();
      hidden.mockReturnValue(false);
      await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
      expect(note()).toBeUndefined();
      await act(async () => root.render(null));
      readHosts.mockClear();
      window.dispatchEvent(new Event("focus"));
      await wait(60_000);
      expect(readHosts).not.toHaveBeenCalled();
    } finally {
      hidden.mockRestore();
      vi.useRealTimers();
    }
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

it("discovers Linux servers when Add server opens and installs only the selected online machine", async () => {
  await show({ state: "on", account: "editor@example.com", device, peers: [] });
  expect(state.calls).not.toContain("GET /server-candidates");
  await act(async () => button("Add server")!.click());
  expect(document.querySelector<HTMLButtonElement>('[aria-label="Install Scarlet on Spark"]')?.disabled).toBe(true);
  await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Install Scarlet on Station"]')!.click());
  expect(state.bodies).toEqual([{ id: "a", ip: "100.70.0.1", user: "editor" }]);
  expect(state.opened).toEqual(["https://login.tailscale.com/a/setup"]);
});

it("installs with the chosen SSH host in manual setup, opens sign-in and manages only online servers in a dialog", async () => {
  await show({ state: "on", device, peers: [{ ...studio, online: true }] });
  expect(button("Manage")).toBeUndefined();
  await act(async () => button("Add server")!.click());
  const installBtn = document.querySelector<HTMLButtonElement>('[aria-label="Install on server"]')!;
  expect(installBtn.disabled).toBe(true);
  const host = document.querySelector<HTMLInputElement>("#server-ssh")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(host, "user@office");
    host.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => installBtn.click());
  expect(state.bodies).toContainEqual({ host: "user@office" });
  expect(state.opened).toEqual(["https://login.tailscale.com/a/setup"]);
  await show({ state: "on", device, peers: [{ ...studio, id: "other", name: "Office", online: true, managedServer: true }] });
  expect(button("Finish Tailscale sign-in")).toBeDefined();
  await show({ state: "on", device, peers: [{ ...studio, name: "Office", online: true, managedServer: true }] });
  expect(document.body.textContent).toContain("Office is connected");
  await act(async () => document.querySelector<HTMLButtonElement>("dialog [data-close]")!.click());
  expect(text()).toContain("OfficeScarlet Server");
  await act(async () => button("Manage")!.click());
  expect(document.body.textContent).toContain("30.0 GB");
  expect(document.body.textContent).toContain("2 renders");
  await act(async () => button("Restart server")!.click());
  expect(state.bodies).not.toContainEqual({ action: "restart" });
});

it("keeps a server's dialog open while it restarts, and closed once the editor closes it", async () => {
  const office = { ...studio, name: "Office", online: true, managedServer: true };
  const dialog = () => document.querySelector("dialog");
  await show({ state: "on", device, peers: [office] });
  await act(async () => button("Manage")!.click());
  await show({ state: "on", device, peers: [{ ...office, online: false, status: "reconnecting" }] });
  expect(dialog()?.textContent).toContain("Office");
  await show({ state: "on", device, peers: [{ ...office, online: false, status: "offline" }] });
  expect(dialog()?.textContent).toContain("Office");
  await act(async () => dialog()!.querySelector<HTMLButtonElement>("[data-close]")!.click());
  await show({ state: "on", device, peers: [office] });
  expect(dialog()).toBeNull();
});

describe("a server that takes half an hour to build", () => {
  const dialog = () => document.querySelector("dialog");
  const press = (name: string) => act(async () => document.querySelector<HTMLButtonElement>(`dialog [aria-label="${name}"]`)!.click());
  const installs = () => vi.mocked(deviceCall).mock.calls.filter(([path]) => path === "/install-server").length;
  const chooseHost = (name: string) => act(async () => {
    const host = document.querySelector<HTMLInputElement>("#server-ssh")!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(host, name);
    host.dispatchEvent(new Event("input", { bubbles: true }));
  });
  /** Starts one from the open page, closes the setup, and answers how to end it. */
  async function building() {
    let end = { with: (_: { id: string; name: string }) => {}, for: (_: Error) => {} };
    await show({ state: "on", device, peers: [] });
    await act(async () => button("Add server")!.click());
    await chooseHost("user@office");
    vi.mocked(deviceCall).mockImplementationOnce(() => new Promise((resolve, reject) => { end = { with: resolve, for: reject }; }));
    await press("Install on server");
    await press("Close");
    return end;
  }
  /** To another page of Settings, or a project, and back to Add server. */
  async function leaveAndReturn(meanwhile = async () => {}, peers: LinkedDevicesView["peers"] = []) {
    await act(async () => root.unmount());
    await act(meanwhile);
    root = createRoot(el);
    await show({ state: "on", device, peers });
    await act(async () => button("Add server")!.click());
  }
  beforeEach(() => { vi.mocked(deviceCall).mockClear(); });

  it("lets the editor close the setup, and says how it went when it is opened again", async () => {
    const end = await building();
    expect(dialog()).toBeNull();
    await act(async () => button("Add server")!.click());
    expect(dialog()!.textContent).toContain("Building Scarlet Server on the other computer.");
    await press("Close");
    await act(async () => end.with({ id: studio.id, name: "Office" }));
    await act(async () => button("Add server")!.click());
    expect(dialog()!.textContent).toContain("Office is installed.");
    // Once it is connected it is in the list, and the setup is ready for the next one.
    await show({ state: "on", device, peers: [{ ...studio, name: "Office", online: true, managedServer: true }] });
    expect(dialog()!.textContent).toContain("Office is connected.");
    await press("Close");
    await act(async () => button("Add server")!.click());
    expect(dialog()!.textContent).not.toContain("Office is");
  });

  it("still says so after the editor was on another page, and doesn't start a second one", async () => {
    const end = await building();
    await leaveAndReturn();
    expect(dialog()!.textContent).toContain("Building Scarlet Server on the other computer.");
    await chooseHost("user@office");
    await press("Install on server");
    expect(installs()).toBe(1);
    await act(async () => end.for(new Error("Couldn’t connect.")));
    await press("Close");
  });

  it("says what went wrong while the editor was on another page, until the setup is closed", async () => {
    const end = await building();
    await leaveAndReturn(async () => end.for(new Error("Couldn’t connect.")));
    expect(dialog()!.textContent).toContain("Couldn’t connect.");
    await press("Close");
    await act(async () => button("Add server")!.click());
    expect(dialog()!.textContent).not.toContain("Couldn’t connect.");
  });
});
