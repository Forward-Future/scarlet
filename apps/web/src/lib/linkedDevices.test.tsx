// @vitest-environment happy-dom
import type { DeviceProjects, FileSend, LinkedDevicesView, ProjectMove } from "@scarlet/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildDb, PRJ } from "./mock/fixtures";

const fetchState = vi.hoisted(() => ({
  view: null as LinkedDevicesView | null,
  self: null as { id: string; name: string; kind?: "laptop" | "desktop" | "mac-studio" } | null,
  devices: [] as DeviceProjects[],
  sends: [] as FileSend[],
  calls: [] as string[],
  failures: new Set<string>(),
  refusals: new Map<string, () => Response>(),
  moves: new Map<string, ProjectMove[]>(),
  /** Set to keep replies back until each is let go. */
  held: undefined as (() => void)[] | undefined,
}));

vi.mock("./client", () => ({
  IS_DESKTOP: true,
  IS_MOCK: false,
  errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  localApi: () => ({ url: (p: string) => "http://127.0.0.1:4000/api" + p, token: "tok" }),
  loggedFetch: vi.fn(async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname + new URL(url).search;
    fetchState.calls.push(`${init?.method ?? "GET"} ${path}`);
    if (fetchState.held) await new Promise<void>(resolve => fetchState.held!.push(resolve));
    if (fetchState.failures.has(path)) throw new TypeError("Load failed");
    if (path === "/api/devices/updates") return Response.json({ computers: [] });
    if (fetchState.refusals.has(path)) return fetchState.refusals.get(path)!();
    if (path.startsWith("/api/devices/moves/")) {
      return Response.json({ moves: fetchState.moves.get(path) ?? [] });
    }
    if (path === "/api/devices") {
      return new Response(JSON.stringify(fetchState.view), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (path === "/api/devices/self") {
      return new Response(JSON.stringify(fetchState.self ?? fetchState.view?.device ?? null), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (path === "/api/devices/projects?cached=1") {
      return new Response(JSON.stringify({ devices: fetchState.devices }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (path === "/api/devices/sends" || path.startsWith("/api/devices/sends/")) {
      const sends = init?.method === "GET" ? fetchState.sends : fetchState.sends.filter(send => !send.source);
      return new Response(JSON.stringify({ sends }), { status: init?.method === "POST" ? 202 : 200, headers: { "content-type": "application/json" } });
    }
    if (path.startsWith("/api/devices/receive/")) {
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    return new Response("{}", { status: 404 });
  }),
}));

const { cachedComputer, changeFileSend, clearDeviceCache, deviceCall, rememberLocalComputer, setTailnetPeerApproval, useDeviceList, useFileSends, useLocalComputer, useProjectMoves } = await import("./linkedDevices");
const { useOtherComputersUpdate } = await import("./otherComputersUpdate");

const here = { id: "11111111-1111-4111-8111-111111111111", name: "MacBook Pro" };
const studio = { id: "22222222-2222-4222-8222-222222222222", name: "Mac Studio" };

let el: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  fetchState.refusals.clear();
  clearDeviceCache();
  sessionStorage.clear();
  fetchState.calls = [];
  fetchState.failures.clear();
  fetchState.moves.clear();
  fetchState.devices = [];
  fetchState.sends = [];
  fetchState.held = undefined;
  el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
});

afterEach(async () => {
  await act(async () => root.unmount());
  el.remove();
  clearDeviceCache();
  sessionStorage.clear();
  vi.useRealTimers();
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
  expect(fetchState.calls).toContain("GET /api/devices");
  expect(fetchState.calls).toContain("GET /api/devices/projects?cached=1");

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

it("revokes by Tailscale ID locally and drops only the revoked computer’s projects, even on a stale catalog read", async () => {
  const { loggedFetch } = await import("./client");
  const kept = { id: "other", name: "Other", online: true };
  const project = buildDb().summaries[PRJ]!;
  const peer = { id: "nStudio", name: "Studio", approved: true, online: true };
  fetchState.view = { state: "on", device: here, peers: [{ ...studio, online: true }, kept], tailnetPeers: [peer] };
  fetchState.devices = [{ ...studio, online: true, projects: [project] }, { ...kept, projects: [] }];
  function Probe() {
    const { peers } = useDeviceList(true);
    return <span>{peers.map(p => p.name).join(",")}</span>;
  }
  await act(async () => root.render(<Probe />));
  expect(el.textContent).toBe("Mac Studio,Other");

  fetchState.view = { ...fetchState.view, peers: [kept], tailnetPeers: [{ ...peer, approved: false }] };
  vi.mocked(loggedFetch).mockResolvedValueOnce(new Response(JSON.stringify(fetchState.view)));
  // Hold the automatic refresh to check the result of the decision itself first.
  let release!: () => void;
  vi.mocked(loggedFetch).mockImplementationOnce(() => new Promise<Response>(resolve => {
    release = () => resolve(new Response(JSON.stringify(fetchState.view)));
  }));
  await act(async () => setTailnetPeerApproval(peer.id, false));
  expect(loggedFetch).toHaveBeenCalledWith("http://127.0.0.1:4000/api/devices/tailnet-peers", expect.objectContaining({
    method: "PUT", headers: expect.objectContaining({ authorization: "Bearer tok" }),
    body: JSON.stringify({ id: peer.id, approved: false }),
  }));
  expect(el.textContent).toBe("Other");
  expect(sessionStorage.getItem("scarlet.devices.cache.v1")).not.toContain(project.id);
  await act(async () => release());
  expect(el.textContent).toBe("Other");
  expect(sessionStorage.getItem("scarlet.devices.cache.v1")).not.toContain(project.id);
});

it("shares a device check across open panels, ignores unchanged replies, and stops after the last reader", async () => {
  vi.useFakeTimers();
  fetchState.view = { state: "off", device: here, peers: [] };
  let draws = 0;
  function Probe() {
    const { view } = useDeviceList();
    draws++;
    return <span>{view?.state}</span>;
  }
  try {
    await act(async () => root.render(<><Probe /><Probe /></>));
    expect(el.textContent).toBe("offoff");
    expect(fetchState.calls).toEqual(["GET /api/devices"]);
    const painted = draws;
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(fetchState.calls).toHaveLength(2);
    expect(draws).toBe(painted);

    await act(async () => root.render(<><Probe /></>));
    fetchState.view = { state: "starting", device: here, peers: [] };
    await act(async () => { window.dispatchEvent(new Event("scarlet:device-change")); });
    expect(el.textContent).toBe("starting");
    fetchState.view = { state: "on", device: here, peers: [{ ...studio, online: true }] };
    await act(async () => vi.advanceTimersByTimeAsync(1500));
    expect(el.textContent).toBe("on");
    await act(async () => root.render(null));
    const done = fetchState.calls.length;
    await act(async () => {
      window.dispatchEvent(new Event("scarlet:device-change"));
      await vi.advanceTimersByTimeAsync(10000);
    });
    expect(fetchState.calls).toHaveLength(done);
  } finally {
    vi.useRealTimers();
  }
});

it("applies changes queued during a shared check and discards a response after every reader left", async () => {
  const { loggedFetch } = await import("./client");
  let release!: () => void;
  const hold = () => vi.mocked(loggedFetch).mockImplementationOnce(() => new Promise<Response>(resolve => {
    release = () => resolve(new Response(JSON.stringify({ state: "off", device: here, peers: [] })));
  }));
  function Probe() {
    const { view } = useDeviceList();
    return <span>{view?.state}</span>;
  }
  fetchState.view = { state: "on", device: here, peers: [{ ...studio, online: true }] };
  hold();
  await act(async () => root.render(<><Probe /><Probe /></>));
  await act(async () => {
    window.dispatchEvent(new Event("scarlet:device-change"));
    release();
  });
  expect(el.textContent).toBe("onon");
  expect(fetchState.calls).toEqual(["GET /api/devices"]);
  hold();
  await act(async () => { window.dispatchEvent(new Event("scarlet:device-change")); });
  await act(async () => root.render(null));
  await act(async () => root.render(<Probe />));
  await act(async () => release());
  expect(el.textContent).toBe("on");
});

it("keeps the project catalog through a stale offline response followed by a failed catalog read", async () => {
  const { loggedFetch } = await import("./client");
  const projects = [buildDb().summaries[PRJ]!];
  fetchState.view = { state: "on", device: here, peers: [{ ...studio, online: true }] };
  fetchState.devices = [{ ...studio, online: true, projects }];
  function Probe() {
    const { peers } = useDeviceList(true);
    return <span>{peers[0]?.projects.length ?? 0}</span>;
  }
  await act(async () => root.render(<Probe />));
  expect(el.textContent).toBe("1");
  let release!: () => void;
  vi.mocked(loggedFetch).mockImplementationOnce(() => new Promise<Response>(resolve => {
    release = () => resolve(new Response(JSON.stringify({ state: "off", device: here, peers: [] })));
  }));
  await act(async () => { window.dispatchEvent(new Event("scarlet:device-change")); });
  vi.mocked(loggedFetch).mockResolvedValueOnce(new Response(JSON.stringify(fetchState.view)))
    .mockResolvedValueOnce(new Response("{}", { status: 502 }));
  await act(async () => {
    window.dispatchEvent(new Event("scarlet:device-change"));
    release();
  });
  expect(el.textContent).toBe("1");
  vi.mocked(loggedFetch).mockResolvedValueOnce(new Response(JSON.stringify(fetchState.view)))
    .mockResolvedValueOnce(new Response(JSON.stringify({ devices: {} })));
  await act(async () => { window.dispatchEvent(new Event("scarlet:device-change")); });
  expect(el.textContent).toBe("1");
});

it("applies sends returned by changeFileSend immediately and ignores older in-flight polls", async () => {
  const { loggedFetch } = await import("./client");
  const activeSend: FileSend = {
    id: "send_1", projectId: PRJ, destination: studio.id, state: "sending", phase: "connecting",
    name: "a.mov", file: 1, files: 1, sent: 0, total: 1024,
    items: [{ name: "a.mov", size: 1024, sent: 0, state: "sending" }],
  };

  let resolveInitialPoll!: (res: Response) => void;
  vi.mocked(loggedFetch).mockImplementationOnce(() => new Promise<Response>(resolve => { resolveInitialPoll = resolve; }));

  function Probe({ on = true }: { on?: boolean }) {
    const sends = useFileSends(on);
    return <div data-ids={sends.map(s => s.id).join(",")} />;
  }

  await act(async () => root.render(<Probe />));
  expect(el.querySelector("div")?.getAttribute("data-ids")).toBe("");

  // Start a send while the initial empty GET /sends poll is still in flight.
  fetchState.sends = [activeSend];
  await act(async () => {
    await changeFileSend("POST", "", { destination: studio.id, projectId: PRJ, sources: ["/clips/a.mov"] });
  });
  // Updated immediately from the POST response without waiting for another GET /sends.
  expect(el.querySelector("div")?.getAttribute("data-ids")).toBe("send_1");
  expect(fetchState.calls.filter(c => c === "GET /api/devices/sends")).toHaveLength(0);

  // When the stale empty poll finally resolves, it must not overwrite the fresher send list.
  await act(async () => {
    resolveInitialPoll(new Response(JSON.stringify({ sends: [] }), { status: 200, headers: { "content-type": "application/json" } }));
    await Promise.resolve();
  });
  expect(el.querySelector("div")?.getAttribute("data-ids")).toBe("send_1");

  // Turning the hook off clears stale sends.
  await act(async () => root.render(<Probe on={false} />));
  expect(el.querySelector("div")?.getAttribute("data-ids")).toBe("");
});

it("preserves incoming transfers on outbound updates and polls again after controlling the source", async () => {
  const incoming: FileSend = {
    id: "send_1", projectId: PRJ, source: studio.id, destination: here.id, state: "sending",
    name: "a.mov", file: 1, files: 1, sent: 0, total: 1024,
  };
  const arrived = vi.fn();
  function Probe() {
    return <div>{useFileSends(true, arrived).map(s => s.name + " " + s.state).join(", ")}</div>;
  }
  fetchState.sends = [incoming];
  await act(async () => root.render(<Probe />));
  expect(el.textContent).toBe("a.mov sending");
  const outgoing = { ...incoming, source: undefined, destination: studio.id, name: "b.mov" };
  fetchState.sends = [outgoing, incoming];
  await act(async () => changeFileSend("POST", "", { destination: studio.id, projectId: PRJ, sources: ["/clips/b.mov"] }));
  expect(el.textContent).toBe("b.mov sending, a.mov sending");
  expect(arrived).not.toHaveBeenCalled();
  await act(async () => { window.dispatchEvent(new CustomEvent("scarlet:file-sends", { detail: fetchState.sends })); });
  expect(el.textContent).toBe("b.mov sending, a.mov sending");

  fetchState.sends = [outgoing, { ...incoming, state: "paused" }];
  await act(async () => changeFileSend("PUT", incoming.id, { paused: true }, studio.id));
  expect(fetchState.calls.slice(-2)).toEqual([`PUT /api/devices/receive/${studio.id}/send_1`, "GET /api/devices/sends"]);
  expect(el.textContent).toBe("b.mov sending, a.mov paused");
  fetchState.sends = [outgoing];
  await act(async () => changeFileSend("DELETE", incoming.id, undefined, studio.id));
  expect(fetchState.calls.slice(-2)).toEqual([`DELETE /api/devices/receive/${studio.id}/send_1`, "GET /api/devices/sends"]);
  expect(el.textContent).toBe("b.mov sending");
  expect(arrived).toHaveBeenCalledTimes(1);

  const remote = "33333333-3333-4333-8333-333333333333";
  await act(async () => changeFileSend("PUT", "send_2", { paused: true }, studio.id, remote));
  expect(fetchState.calls.at(-2)).toBe(`PUT /api/devices/receive/${studio.id}/send_2?destination=${remote}`);
});

it("loads local computer identity via /devices/self and keeps its laptop kind after the 5-minute peer cache expires", async () => {
  fetchState.self = { id: here.id, name: "Matthew’s MacBook Pro", kind: "laptop" };

  function Probe() {
    const device = useLocalComputer();
    return <div data-name={device.name} data-kind={device.kind ?? ""} />;
  }

  await act(async () => root.render(<Probe />));
  await vi.waitFor(() => expect(el.querySelector("div")?.getAttribute("data-kind")).toBe("laptop"));
  expect(el.querySelector("div")?.getAttribute("data-name")).toBe("Matthew’s MacBook Pro");
  expect(fetchState.calls).toEqual(["GET /api/devices/self"]);

  // Even after sessionStorage is cleared (fresh window / expired 5-minute TTL), cachedComputer keeps the remembered laptop identity.
  sessionStorage.clear();
  expect(cachedComputer()).toEqual({ id: here.id, name: "Matthew’s MacBook Pro", kind: "laptop" });

  // Updating local identity from another endpoint (such as /devices/updates) notifies mounted subscribers immediately.
  await act(async () => {
    rememberLocalComputer({ id: here.id, name: "Travel MacBook", kind: "laptop" });
  });
  expect(el.querySelector("div")?.getAttribute("data-name")).toBe("Travel MacBook");
});

const advance = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));
const reads = (path: string) => fetchState.calls.filter(c => c === "GET " + path).length;

it("backs off repeated device, catalog, send and move failures, then refreshes once on reconnect", async () => {
  vi.useFakeTimers();
  const paths = ["/api/devices", "/api/devices/projects?cached=1", "/api/devices/sends", "/api/devices/moves/" + here.id];
  paths.forEach(path => fetchState.failures.add(path));
  fetchState.view = { state: "off", device: here, peers: [] };
  function Probe() {
    const { view, error } = useDeviceList(true);
    useFileSends();
    useProjectMoves([here.id], () => {});
    return <span>{error || view?.state}</span>;
  }

  await act(async () => root.render(<Probe />));
  expect(el.textContent).toBe("Load failed");
  for (let i = 0; i < 6; i++) {
    await advance(10_000);
    await act(async () => {
      window.dispatchEvent(new CustomEvent("scarlet:device-change", { detail: "devices.updated" }));
    });
  }
  // Catalog reads at 0, 10, 30s. Idle transfers at 0, 5, 15, 35s.
  expect(paths.map(reads)).toEqual([3, 3, 4, 4]);
  await advance(120_000);
  expect(paths.map(reads)).toEqual([5, 5, 6, 6]);

  fetchState.failures.clear();
  await act(async () => {
    window.dispatchEvent(new Event("scarlet:reconnected"));
    window.dispatchEvent(new Event("scarlet:device-change"));
  });
  expect(paths.map(reads)).toEqual([6, 6, 7, 7]);
  expect(el.textContent).toBe("off");
  await advance(10_000);
  expect(paths.map(reads)).toEqual([7, 7, 9, 9]);
  await act(async () => {
    for (let i = 0; i < 3; i++) {
      window.dispatchEvent(new CustomEvent("scarlet:device-change", { detail: "devices.updated" }));
    }
  });
  expect(paths.map(reads)).toEqual([8, 8, 10, 10]);
  await act(async () => root.render(null));
  await advance(60_000);
  expect(paths.map(reads)).toEqual([8, 8, 10, 10]);
});

it("keeps checking healthy devices during a catalog failure and honors manual refresh", async () => {
  vi.useFakeTimers();
  const catalog = "/api/devices/projects?cached=1";
  fetchState.failures.add(catalog);
  fetchState.view = { state: "on", device: here, peers: [{ ...studio, online: true }] };
  let refresh!: () => void;
  function Probe() {
    const devices = useDeviceList(true);
    refresh = devices.refresh;
    return <span>{devices.peers.length}</span>;
  }

  await act(async () => root.render(<Probe />));
  await advance(20_000);
  expect(reads("/api/devices")).toBe(3);
  expect(reads(catalog)).toBe(2);
  fetchState.failures.clear();
  fetchState.devices = [{ ...studio, online: true, projects: [] }];
  await act(async () => refresh());
  expect(el.textContent).toBe("1");
  expect(reads(catalog)).toBe(3);
});

it("refreshes the library once when a failed move restores its original", async () => {
  vi.useFakeTimers();
  const path = "/api/devices/moves/" + here.id;
  const move: ProjectMove = { id: "m1", projectId: PRJ, destination: studio.id, state: "finishing", copied: 10, total: 10 };
  fetchState.moves.set(path, [move]);
  const refresh = vi.fn();
  function Probe() {
    useProjectMoves([here.id], refresh);
    return null;
  }
  await act(async () => root.render(<Probe />));
  expect(refresh).not.toHaveBeenCalled();
  fetchState.moves.set(path, [{ ...move, state: "failed" }]);
  await act(async () => { window.dispatchEvent(new CustomEvent("scarlet:device-change", { detail: "devices.updated" })); });
  expect(refresh).toHaveBeenCalledTimes(1);
  await advance(5000);
  expect(refresh).toHaveBeenCalledTimes(1);
});

it("keeps live transfers fast while one source fails and preserves its last known move", async () => {
  vi.useFakeTimers();
  const local = "/api/devices/moves/" + here.id, remote = "/api/devices/moves/" + studio.id;
  const move: ProjectMove = { id: "m1", projectId: PRJ, destination: studio.id, state: "copying", copied: 1, total: 10 };
  fetchState.moves.set(local, [move]);
  fetchState.moves.set(remote, [{ ...move, id: "m2", destination: here.id }]);
  fetchState.sends = [{ id: "send_1", projectId: PRJ, destination: studio.id, state: "sending", phase: "connecting",
    name: "a.mov", file: 1, files: 1, sent: 0, total: 1024, items: [] }];
  function Probe() {
    useFileSends();
    const { moves } = useProjectMoves([here.id, studio.id], () => {});
    return <span>{moves.map(m => m.copied).join(",")}</span>;
  }
  await act(async () => root.render(<Probe />));
  fetchState.failures.add(remote);
  fetchState.moves.set(local, [{ ...move, copied: 4 }]);
  await advance(6000);
  expect(el.textContent).toBe("4,1");
  expect(reads(local)).toBe(11);
  expect(reads("/api/devices/sends")).toBe(11);
  expect(reads(remote)).toBe(5);
  fetchState.failures.clear();
  fetchState.moves.set(remote, []);
  await act(async () => { window.dispatchEvent(new Event("scarlet:reconnected")); });
  expect(el.textContent).toBe("4");
  expect(reads(remote)).toBe(6);
});

it("publishes linked computers from /devices immediately and processes device-change while a slow remote catalog read is still pending", async () => {
  const { loggedFetch } = await import("./client");
  const project = { ...buildDb().summaries[PRJ]!, poster: null };
  fetchState.view = { state: "starting", account: "you@example.com", device: here, peers: [{ ...studio, online: false, status: "reconnecting" }] };
  fetchState.devices = [{ ...studio, online: true, status: "online", projects: [project] }];

  let releaseCatalog!: () => void;
  let catalogCalls = 0;
  const origImpl = vi.mocked(loggedFetch).getMockImplementation()!;
  vi.mocked(loggedFetch).mockImplementation((url, init) => {
    if (String(url).includes("/projects?cached=1")) {
      catalogCalls += 1;
      if (catalogCalls === 1) {
        return new Promise<Response>(resolve => {
          releaseCatalog = () => resolve(new Response(JSON.stringify({ devices: [] }), {
            status: 200, headers: { "content-type": "application/json" },
          }));
        });
      }
    }
    return origImpl(url, init);
  });

  function Probe() {
    const { view, peers } = useDeviceList(true);
    return <div data-state={view?.state ?? ""} data-online={view?.peers.filter(p => p.online).length ?? 0} data-projects={peers[0]?.projects.length ?? 0} />;
  }

  try {
    await act(async () => root.render(<Probe />));
    // Initial starting view appears right away while the remote project list is still loading.
    await vi.waitFor(() => expect(el.querySelector("div")?.getAttribute("data-state")).toBe("starting"));
    expect(el.querySelector("div")?.getAttribute("data-online")).toBe("0");

    // While the first slow catalog read is still blocked, a peer comes online and triggers an automatic devices.updated event.
    fetchState.view = { state: "on", account: "you@example.com", device: here, peers: [{ ...studio, online: true, status: "online" }] };
    await act(async () => { window.dispatchEvent(new CustomEvent("scarlet:device-change", { detail: "devices.updated" })); });
    await vi.waitFor(() => expect(el.querySelector("div")?.getAttribute("data-online")).toBe("1"));
    expect(el.querySelector("div")?.getAttribute("data-projects")).toBe("0");

    // When the slow initial catalog finishes, the queued follow-up catalog runs and loads projects.
    await act(async () => { releaseCatalog(); });
    await vi.waitFor(() => expect(el.querySelector("div")?.getAttribute("data-projects")).toBe("1"));
  } finally {
    vi.mocked(loggedFetch).mockImplementation(origImpl);
  }
});

it("shares a single transfer poll across the header and drawer until the last reader leaves", async () => {
  vi.useFakeTimers();
  fetchState.sends = [{ id: "in", projectId: PRJ, source: studio.id, destination: here.id, state: "sending",
    name: "a.mov", file: 1, files: 1, sent: 17, total: 100 }];
  function Reader() { return <span>{useFileSends()[0]?.sent}</span>; }
  await act(async () => root.render(<><Reader /><Reader /></>));
  expect(el.textContent).toBe("1717");
  expect(reads("/api/devices/sends")).toBe(1);
  fetchState.sends = [{ ...fetchState.sends[0]!, sent: 36 }];
  await advance(600);
  expect(el.textContent).toBe("3636");
  expect(reads("/api/devices/sends")).toBe(2);
  await act(async () => root.render(<><Reader /></>));
  await advance(600);
  expect(reads("/api/devices/sends")).toBe(3);
  await act(async () => root.render(null));
  await advance(1200);
  expect(reads("/api/devices/sends")).toBe(3);
});

it("asks each list just once more for all the news of other computers that came while it was being read", async () => {
  const lists = ["/api/devices/sends", `/api/devices/moves/${studio.id}`, "/api/devices/updates"];
  const reads = () => lists.map(path => fetchState.calls.filter(call => call === `GET ${path}`).length);
  const news = () => act(async () => { window.dispatchEvent(new CustomEvent("scarlet:device-change", { detail: "devices.updated" })); });
  const completed = () => {};
  function Lists() {
    useFileSends();
    useProjectMoves([studio.id], completed);
    useOtherComputersUpdate();
    return null;
  }
  await act(async () => root.render(<Lists />));
  expect(reads()).toEqual([1, 1, 1]);
  const held: (() => void)[] = fetchState.held = [];
  for (let i = 0; i < 5; i++) await news();
  expect(reads()).toEqual([2, 2, 2]);
  fetchState.held = undefined;
  await act(async () => { held.forEach(go => go()); await new Promise(resolve => setTimeout(resolve, 0)); });
  expect(reads()).toEqual([3, 3, 3]);
});

// The network helper answers in plain words when that computer no longer allows this one or its engine is silent, and
// an engine that is closing answers with nothing at all.
it.each([
  ["refuses this one", 403, "forbidden\n"],
  ["has no Scarlet answering", 502, "Scarlet isn't answering\n"],
  ["is closing", 503, null],
])("says a linked computer couldn't be reached when it %s", async (_, status, body) => {
  fetchState.refusals.set(`/api/devices/to/${studio.id}/api/storage/media`, () => new Response(body, { status }));
  await expect(deviceCall(`/to/${studio.id}/api/storage/media`))
    .rejects.toMatchObject({ status, code: "device_error", message: "Couldn’t reach the device." });
});
