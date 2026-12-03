// @vitest-environment happy-dom
import type { DeviceProjects, LinkedDevicesView } from "@scarlet/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildDb, PRJ } from "./mock/fixtures";

const fetchState = vi.hoisted(() => ({
  view: null as LinkedDevicesView | null,
  devices: [] as DeviceProjects[],
  calls: [] as string[],
}));

vi.mock("./client", () => ({
  IS_DESKTOP: true,
  IS_MOCK: false,
  errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  localApi: () => ({ url: (p: string) => "http://127.0.0.1:4000/api" + p, token: "tok" }),
  loggedFetch: vi.fn(async (url: string) => {
    const path = new URL(url).pathname + new URL(url).search;
    fetchState.calls.push(path);
    if (path === "/api/devices") {
      return new Response(JSON.stringify(fetchState.view), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (path === "/api/devices/projects?cached=1") {
      return new Response(JSON.stringify({ devices: fetchState.devices }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response("{}", { status: 404 });
  }),
}));

const { clearDeviceCache, useDeviceList } = await import("./linkedDevices");

const here = { id: "11111111-1111-4111-8111-111111111111", name: "MacBook Pro" };
const studio = { id: "22222222-2222-4222-8222-222222222222", name: "Mac Studio" };

let el: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  clearDeviceCache();
  sessionStorage.clear();
  fetchState.calls = [];
  el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
});

afterEach(async () => {
  await act(async () => root.unmount());
  el.remove();
  clearDeviceCache();
  sessionStorage.clear();
  vi.unstubAllGlobals();
});

it("persists linked device state across remounts and updates immediately on scarlet:device-change", async () => {
  const project = { ...buildDb().summaries[PRJ]!, poster: null };
  fetchState.view = { state: "on", account: "you@example.com", device: here, peers: [{ ...studio, online: true, status: "online", projects: 1 }] };
  fetchState.devices = [{ ...studio, online: true, status: "online", projects: [project] }];

  function Probe() {
    const { view, peers } = useDeviceList(true);
    return <div data-state={view?.state ?? "none"} data-peer={peers[0]?.status ?? (peers[0]?.online ? "online" : "empty")} data-count={peers[0]?.projects.length ?? 0} />;
  }

  await act(async () => root.render(<Probe />));
  await vi.waitFor(() => expect(el.querySelector("div")?.getAttribute("data-peer")).toBe("online"));
  expect(fetchState.calls).toContain("/api/devices");
  expect(fetchState.calls).toContain("/api/devices/projects?cached=1");

  // Unmount (leaving Projects page) and simulate a fresh page load (clear memory cache, keep sessionStorage).
  await act(async () => root.unmount());
  const saved = sessionStorage.getItem("scarlet.devices.cache.v1");
  expect(saved).toBeTruthy();

  // Hold the next server fetch so we can verify the first paint renders immediately from session cache as online.
  const { loggedFetch } = await import("./client");
  let release!: () => void;
  vi.mocked(loggedFetch).mockImplementationOnce(() => new Promise<Response>(resolve => {
    release = () => resolve(new Response(JSON.stringify(fetchState.view), { status: 200 }));
  }));

  root = createRoot(el);
  await act(async () => root.render(<Probe />));
  expect(el.querySelector("div")?.getAttribute("data-peer")).toBe("online");
  expect(el.querySelector("div")?.getAttribute("data-count")).toBe("1");

  release();
  await act(async () => { await Promise.resolve(); });

  // When a devices.updated event triggers scarlet:device-change, it immediately reflects the updated state.
  fetchState.view = { state: "starting", device: here, peers: [{ ...studio, online: false, status: "reconnecting", projects: 1 }] };
  fetchState.devices = [{ ...studio, online: false, status: "reconnecting", projects: [project] }];
  await act(async () => { window.dispatchEvent(new Event("scarlet:device-change")); });
  await vi.waitFor(() => expect(el.querySelector("div")?.getAttribute("data-peer")).toBe("reconnecting"));
});
