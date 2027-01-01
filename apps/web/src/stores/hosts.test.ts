// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import type { AgentHost } from "@scarlet/shared";
import * as client from "../lib/client";
import { api } from "../lib/client";
import { buildDb } from "../lib/mock/fixtures";
import { desktop } from "../lib/desktop";
import { useModelPreferences } from "./modelPicker";
import { useHostsStore } from "./hosts";

const host = (id: string, online = true) => ({ id, name: id, online, agents: [] }) as unknown as AgentHost;
const ids = () => useHostsStore.getState().hosts.map(h => `${h.id}${h.online ? "" : " (offline)"}`).sort();
function deferred<T = { hosts: AgentHost[] }>() {
  let resolve!: (value: T) => void, reject!: (err: Error) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

beforeEach(() => useHostsStore.setState({ hosts: [], status: "idle", error: null }));
afterEach(() => vi.restoreAllMocks());

it("keeps the newer read and every host the socket reported when an older read of the list finishes last", async () => {
  const older = deferred(), newer = deferred();
  vi.spyOn(api, "hosts").mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);
  const first = useHostsStore.getState().load();
  const second = useHostsStore.getState().load();
  // Reported while both reads are out: newer than either.
  useHostsStore.getState().apply(host("reported"));
  newer.resolve({ hosts: [host("mac"), host("linux")] });
  await second;
  expect(ids()).toEqual(["linux", "mac", "reported"]);
  // The older read, from before the refresh, says the Mac was offline and knows nothing of the reported host.
  older.resolve({ hosts: [host("mac", false)] });
  await first;
  expect(ids()).toEqual(["linux", "mac", "reported"]);
  expect(useHostsStore.getState().status).toBe("ready");
});

it("lays a host reported during an older read over that read when it lands first, and leaves a newer read's failure to say so", async () => {
  const older = deferred(), newer = deferred();
  vi.spyOn(api, "hosts").mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);
  const first = useHostsStore.getState().load();
  useHostsStore.getState().apply(host("reported"));
  const second = useHostsStore.getState().load();
  older.resolve({ hosts: [host("mac")] });
  await first;
  expect(ids()).toEqual(["mac", "reported"]);
  newer.resolve({ hosts: [host("mac"), host("reported", false)] });
  await second;
  // The newer read began after the report, so it already holds that host as it now stands.
  expect(ids()).toEqual(["mac", "reported (offline)"]);
});

it("stays ready while a list it has already read is read again", async () => {
  const read = deferred();
  vi.spyOn(api, "hosts").mockReturnValueOnce(read.promise);
  useHostsStore.setState({ hosts: [host("mac")], status: "ready" });
  const again = useHostsStore.getState().load();
  expect(useHostsStore.getState().status).toBe("ready");
  read.resolve({ hosts: [host("mac"), host("linux")] });
  await again;
  expect([useHostsStore.getState().status, ids()]).toEqual(["ready", ["linux", "mac"]]);
});

it("doesn't let an older read's failure mark the list as failed while a newer read is on its way", async () => {
  const older = deferred(), newer = deferred();
  vi.spyOn(api, "hosts").mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);
  const first = useHostsStore.getState().load();
  const second = useHostsStore.getState().load();
  older.reject(new Error("Gone"));
  await first;
  expect(useHostsStore.getState().status).toBe("loading");
  newer.resolve({ hosts: [host("mac")] });
  await second;
  expect([useHostsStore.getState().status, ids()]).toEqual(["ready", ["mac"]]);
});

it("re-checks a remote host that answered mid-startup with empty agents, and stops once live agents arrive", async () => {
  vi.useFakeTimers();
  try {
    vi.spyOn(client, "activeDevice", "get").mockReturnValue("2f1b15a7-5282-4989-9b16-2fb18f7114c5");
    const readyHost: AgentHost = {
      ...host("studio"),
      agents: [{ id: "codex", installed: true, loggedIn: true, models: ["gpt-6.2-sol"] }],
    };
    const read = vi.spyOn(api, "hosts")
      .mockResolvedValueOnce({ hosts: [host("studio")] })
      .mockResolvedValueOnce({ hosts: [readyHost] });

    await useHostsStore.getState().load();
    expect(useHostsStore.getState().hosts).toEqual([host("studio")]);
    expect(read).toHaveBeenCalledTimes(1);

    // Fallback poll recovers even if the remote peer didn't push host.updated.
    await vi.advanceTimersByTimeAsync(2_000);
    expect(read).toHaveBeenCalledTimes(2);
    expect(useHostsStore.getState().hosts).toEqual([readyHost]);

    // Once agents are online, no further startup retries are scheduled.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(read).toHaveBeenCalledTimes(2);

    // If a live host.updated arrives before the retry fires, the pending timer is cancelled.
    read.mockResolvedValueOnce({ hosts: [host("studio")] });
    await useHostsStore.getState().load();
    expect(read).toHaveBeenCalledTimes(3);
    useHostsStore.getState().apply(readyHost);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(read).toHaveBeenCalledTimes(3);
  } finally {
    vi.useRealTimers();
  }
});

it("refreshes remote models from the remote computer without re-scanning this computer's local host", async () => {
  vi.spyOn(client, "activeDevice", "get").mockReturnValue("2f1b15a7-5282-4989-9b16-2fb18f7114c5");
  const localScan = vi.spyOn(desktop, "hostRefreshAgents");
  const readyHost: AgentHost = {
    ...host("studio"),
    agents: [{ id: "codex", installed: true, loggedIn: true, models: ["gpt-6.2-sol"] }],
  };
  const read = vi.spyOn(api, "hosts").mockResolvedValueOnce({ hosts: [readyHost] });
  await useHostsStore.getState().refreshModels();
  expect(localScan).not.toHaveBeenCalled();
  expect(read).toHaveBeenCalledTimes(1);
  expect(useHostsStore.getState().hosts).toEqual([readyHost]);
});

it.each(["this computer", "a linked computer"])("refreshes the plan limits of the computer the project is on: %s", async where => {
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  onTestFinished(() => { vi.unstubAllGlobals(); });
  const linked = where === "a linked computer";
  if (linked) vi.spyOn(client, "activeDevice", "get").mockReturnValue("2f1b15a7-5282-4989-9b16-2fb18f7114c5");
  const here = vi.spyOn(desktop, "hostRefreshQuota").mockResolvedValue(null as never);
  const there = vi.spyOn(api, "refreshHostQuota").mockResolvedValue({ ok: true });
  await useHostsStore.getState().refreshQuota({ force: true });
  expect([here.mock.calls, there.mock.calls]).toEqual(linked ? [[], [[true]]] : [[[true]], []]);
});

it("waits for refreshed helper choices and ignores older settings that arrive after the refresh", async () => {
  vi.spyOn(client, "activeDevice", "get").mockReturnValue("2f1b15a7-5282-4989-9b16-2fb18f7114c5");
  const settings = buildDb().settings;
  const old = deferred<Awaited<ReturnType<typeof api.settings>>>();
  const fresh = deferred<Awaited<ReturnType<typeof api.settings>>>();
  vi.spyOn(api, "settings").mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise);
  vi.spyOn(api, "hosts").mockResolvedValue({ hosts: [] });
  const first = useHostsStore.getState().load();
  const refresh = useHostsStore.getState().refreshModels();
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(useHostsStore.getState().refreshingModels).toBe(true);
  fresh.resolve({ settings: { ...settings, watching: "auto" } });
  await refresh;
  expect(useHostsStore.getState().modelSettings?.watching).toBe("auto");
  old.resolve({ settings: { ...settings, watching: "codex:missing" } });
  await first;
  expect(useHostsStore.getState().modelSettings?.watching).toBe("auto");
});

it("keeps local hosts ahead of linked hosts across live updates and overlapping loads", async () => {
  const local = host("host_local");
  const linked = host("linked_peer");
  useHostsStore.setState({ hosts: [local, linked], status: "ready" });
  const updatedLocal = { ...local, name: "updated" } as AgentHost;
  useHostsStore.getState().apply(updatedLocal);
  expect(useHostsStore.getState().hosts.map(h => h.id)).toEqual(["host_local", "linked_peer"]);

  // A live update for the local host arriving while `load()` is in flight must stay in front too.
  const read = deferred();
  vi.spyOn(api, "hosts").mockReturnValueOnce(read.promise);
  const pending = useHostsStore.getState().load();
  useHostsStore.getState().apply({ ...local, name: "in-flight" } as AgentHost);
  read.resolve({ hosts: [local, linked] });
  await pending;
  expect(useHostsStore.getState().hosts.map(h => [h.id, h.name])).toEqual([
    ["host_local", "in-flight"],
    ["linked_peer", "linked_peer"],
  ]);
});

it("asks linked computers to refresh their model lists when refreshing on desktop", async () => {
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  onTestFinished(() => { vi.unstubAllGlobals(); });
  vi.spyOn(desktop, "hostRefreshAgents").mockResolvedValue({ agents: [], error: null } as never);
  vi.spyOn(desktop, "info").mockResolvedValue({ customOpenaiModels: [], customClaudeModels: [], customGeminiModels: [] } as never);
  vi.spyOn(api, "hosts").mockResolvedValue({ hosts: [] });
  const refreshPeers = vi.spyOn(client.localApi(), "refreshHosts").mockResolvedValue({ ok: true });
  await useHostsStore.getState().refreshModels();
  expect(refreshPeers).toHaveBeenCalledWith({ local: false, peers: true });
});

it("imports a local default once and reads subsequent synced choices without echoing them", async () => {
  const before = useModelPreferences.getState();
  onTestFinished(() => { useModelPreferences.setState(before, true); });
  const initial = { agent: "claude" as const, model: "sample-model" };
  const newer = { ...initial, effort: "high" };
  const settings = buildDb().settings;
  before.setDefaultProjectModel(initial);
  vi.spyOn(api, "settings").mockResolvedValueOnce({ settings })
    .mockResolvedValue({ settings: { ...settings, defaultProjectModel: newer } });
  const write = vi.spyOn(api, "updateSettings").mockResolvedValue({ settings: { ...settings, defaultProjectModel: initial } });
  await useHostsStore.getState().loadModelSettings();
  expect(write).toHaveBeenCalledWith({ initialProjectModel: initial });
  await useHostsStore.getState().loadModelSettings();
  expect(useModelPreferences.getState().defaultProjectModel).toEqual(newer);
  expect(write).toHaveBeenCalledTimes(1);
});
