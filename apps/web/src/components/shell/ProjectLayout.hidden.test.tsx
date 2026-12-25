// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { rememberDevice } from "../../lib/deviceScope";
import { useProjectStore } from "../../stores/project";
import { useUiStore } from "../../stores/ui";
import { startup } from "./BootSplash";

const STUDIO = "33333333-3333-4333-8333-333333333333";
const HOUR = 60 * 60_000;
/** How long a reconnect to a computer that doesn't answer takes. */
const DIAL_MS = 8_000;
const engine = vi.hoisted(() => ({ calls: [] as string[], online: false, realtime: 0 }));

vi.mock("../../lib/realtime", async original => ({ ...await original<object>(), reconnectRealtime: () => { engine.realtime++; } }));
vi.mock("../../lib/client", async original => {
  const mod = await original<typeof import("../../lib/client")>();
  const { MockClient } = await import("../../lib/mock/MockClient");
  const api = new MockClient(() => "test");
  const view = () => ({ state: "on", device: { id: "here", name: "MacBook Pro" },
    peers: [{ id: "33333333-3333-4333-8333-333333333333", name: "Mac Studio", online: engine.online, status: engine.online ? "online" : "offline" }] });
  return {
    ...mod, IS_DESKTOP: true, IS_MOCK: false, activeDevice: "33333333-3333-4333-8333-333333333333", api,
    localApi: () => ({ ...api, url: (path: string) => path, token: "tok" }),
    loggedFetch: async (path: string) => {
      if (path === "/devices/sends") return Response.json({ sends: [] });
      engine.calls.push(path);
      if (path === "/devices/reconnect" && !engine.online) await new Promise(resolve => setTimeout(resolve, 8_000));
      return Response.json(view());
    },
  };
});
const { ProjectLayout } = await import("./ProjectLayout");

const before = useProjectStore.getState();
const wsBefore = useUiStore.getState().wsStatus;
const load = vi.fn(async () => {});
const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const reconnects = () => engine.calls.filter(path => path === "/devices/reconnect").length;
let hidden = false;
const setHidden = (value: boolean) => act(async () => {
  hidden = value;
  document.dispatchEvent(new Event("visibilitychange"));
  await vi.advanceTimersByTimeAsync(0);
});
let root: Root;

/** `waiting`: Scarlet opened on the project and never reached it. `open`: it was on screen when its computer went away. */
async function show(screen: "waiting" | "open") {
  const project = { id: "prj_1", name: "Interview" };
  useProjectStore.setState(screen === "waiting"
    ? { load, status: "error", error: "Mac Studio is offline.", errorStatus: 503, errorCode: "device_offline", current: null, trashedProject: null }
    : { load, status: "ready", error: null, trashedProject: null,
      current: { id: "prj_1", project, timeline: null, media: [], changes: [], notes: [], renders: [], tasks: [], taskEvents: {}, reviewStatus: "loading" } } as never);
  await act(async () => root.render(
    <MemoryRouter initialEntries={["/p/prj_1?device=" + STUDIO]}>
      <Routes><Route path="/p/:id" element={<ProjectLayout />} /></Routes>
    </MemoryRouter>,
  ));
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  hidden = false;
  vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
  Object.assign(engine, { calls: [], online: false, realtime: 0 });
  load.mockClear();
  startup.done = true;
  rememberDevice({ id: STUDIO, name: "Mac Studio" });
  useUiStore.setState({ wsStatus: "closed" });
  root = createRoot(document.createElement("div"));
});
afterEach(async () => {
  await act(async () => root.unmount());
  useProjectStore.setState(before, true);
  useUiStore.setState({ wsStatus: wsBefore });
  localStorage.clear();
  sessionStorage.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each(["waiting", "open"] as const)("stops forcing reconnects while the window is hidden, and tries at once when it is shown (%s)", async screen => {
  await show(screen);
  await setHidden(true);
  // A try already under way may finish.
  await tick(2 * DIAL_MS);
  engine.calls = [];
  await tick(HOUR);
  expect(reconnects()).toBe(0);
  // Waiting for a first look at the project, it still asks this computer's own engine now and then.
  expect(engine.calls.length).toBeLessThanOrEqual(screen === "waiting" ? 60 : 0);

  await setHidden(false);
  expect(reconnects()).toBe(1);
  // From here it tries as often as it did before.
  engine.calls = [];
  await tick(HOUR);
  expect(reconnects()).toBeGreaterThan(200);
});

it.each(["waiting", "open"] as const)("tries at once when the network returns (%s)", async screen => {
  await show(screen);
  // Between two tries.
  await tick(screen === "waiting" ? 1_000 : 5_000);
  expect(reconnects()).toBe(0);
  await act(async () => { window.dispatchEvent(new Event("online")); await vi.advanceTimersByTimeAsync(0); });
  expect(reconnects()).toBe(1);
});

it("opens the project while hidden once its computer is back", async () => {
  await show("waiting");
  await setHidden(true);
  await tick(5 * 60_000);
  expect(load).not.toHaveBeenCalledWith("prj_1", undefined);
  load.mockClear();
  engine.online = true;
  await tick(60_000);
  expect(load).toHaveBeenCalledTimes(1);
  expect(engine.realtime).toBe(1);
});

it("never runs two reconnects at once, and tries again when shown during one that began before", async () => {
  await show("open");
  await tick(15_000);
  expect(reconnects()).toBe(1);
  await setHidden(true);
  await setHidden(false);
  expect(reconnects()).toBe(1);
  await tick(DIAL_MS);
  expect(reconnects()).toBe(2);
});
