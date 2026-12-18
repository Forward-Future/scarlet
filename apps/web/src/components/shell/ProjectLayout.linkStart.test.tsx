// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useNavigate, type NavigateFunction } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { rememberDevice } from "../../lib/deviceScope";
import { useProjectStore } from "../../stores/project";
import { startup } from "./BootSplash";

const STUDIO = "33333333-3333-4333-8333-333333333333";
type Look = { path: string; answer: (view: object) => void };
const engine = vi.hoisted(() => ({ looks: [] as Array<{ path: string; answer: (view: object) => void }>, realtime: 0 }));

vi.mock("../../lib/realtime", async original => ({ ...await original<object>(), reconnectRealtime: () => { engine.realtime++; } }));
vi.mock("../../lib/client", async original => {
  const mod = await original<typeof import("../../lib/client")>();
  const { MockClient } = await import("../../lib/mock/MockClient");
  const api = new MockClient(() => "test");
  return {
    ...mod, IS_DESKTOP: true, IS_MOCK: false, activeDevice: "33333333-3333-4333-8333-333333333333", api,
    localApi: () => ({ ...api, url: (path: string) => path, token: "tok" }),
    loggedFetch: (path: string) => path === "/devices/sends" ? Promise.resolve(Response.json({ sends: [] }))
      : new Promise<Response>(resolve => engine.looks.push({ path, answer: view => resolve(Response.json(view)) })),
  };
});
const { ProjectLayout } = await import("./ProjectLayout");

const before = useProjectStore.getState();
const refused = { status: "error" as const, error: "Mac Studio is offline.", errorStatus: 503, errorCode: "device_offline", current: null, trashedProject: null };
const view = (state: string, status: string) => ({ state, device: { id: "here", name: "MacBook Pro" },
  peers: [{ id: STUDIO, name: "Mac Studio", online: status === "online", status }] });
const load = vi.fn();
const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const answer = (look: Look | undefined, says: object) => act(async () => { look!.answer(says); await vi.advanceTimersByTimeAsync(0); });
const paths = () => engine.looks.map(look => look.path);
let root: Root;
let go: NavigateFunction;
function Navigator() { go = useNavigate(); return null; }
/** As the real one does: the screen sees the project load before it hears that it was refused. */
const refuseAfterLoading = async () => {
  useProjectStore.setState({ status: "loading" });
  await new Promise(resolve => setTimeout(resolve, 10));
  useProjectStore.setState(refused);
};

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  engine.looks = [];
  engine.realtime = 0;
  startup.done = true;
  load.mockReset().mockImplementation(async () => { useProjectStore.setState(refused); });
  rememberDevice({ id: STUDIO, name: "Mac Studio" });
  useProjectStore.setState({ ...refused, load });
  root = createRoot(document.createElement("div"));
  await act(async () => root.render(
    <MemoryRouter initialEntries={["/p/prj_1?device=" + STUDIO]}>
      <Navigator />
      <Routes><Route path="/p/:id" element={<ProjectLayout />} /></Routes>
    </MemoryRouter>,
  ));
  load.mockClear();
});
afterEach(async () => {
  await act(async () => root.unmount());
  useProjectStore.setState(before, true);
  localStorage.clear();
  sessionStorage.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("reads the project the moment this computer's own link is up, not after a fixed pause", async () => {
  expect(paths()).toEqual(["/devices"]);
  await answer(engine.looks[0], view("starting", "reconnecting"));
  // The engine holds the next look until the link is up, so it is made straight away.
  await tick(100);
  expect(paths()).toEqual(["/devices", "/devices?wait=2.5"]);
  await tick(2_000);
  expect(load).not.toHaveBeenCalled();
  await answer(engine.looks[1], view("on", "online"));
  expect(load).toHaveBeenCalledTimes(1);
  expect(engine.realtime).toBe(1);
});

it("reads the project again at once when the first look finds the link already up, and with a pause if that fails too", async () => {
  load.mockImplementation(refuseAfterLoading);
  await answer(engine.looks[0], view("on", "online"));
  await tick(100);
  expect(load).toHaveBeenCalledTimes(1);
  await tick(10);
  for (let refusals = 2; refusals < 4; refusals++) {
    await answer(engine.looks[refusals - 1], view("on", "online"));
    await tick(1_400);
    expect(load).toHaveBeenCalledTimes(refusals - 1);
    await tick(100);
    expect(load).toHaveBeenCalledTimes(refusals);
    await tick(10);
  }
});

it("reads the next project opened there at once as well", async () => {
  load.mockImplementation(refuseAfterLoading);
  await answer(engine.looks[0], view("on", "online"));
  await tick(110);
  expect(load).toHaveBeenCalledTimes(1);
  await act(async () => { await go("/p/prj_2?device=" + STUDIO); });
  await tick(10);
  load.mockClear();
  await answer(engine.looks.at(-1), view("on", "online"));
  await tick(100);
  expect(load).toHaveBeenCalledTimes(1);
});

it.each([
  ["a link that failed or has been starting too long", view("starting", "offline"), 1_500],
  ["a computer that is offline", view("on", "offline"), 3_500],
])("keeps its pause between looks for %s", async (_, says, pause) => {
  await answer(engine.looks[0], says);
  await tick(pause - 100);
  expect(paths()).toHaveLength(1);
  await tick(100);
  expect(paths()).toHaveLength(2);
});
