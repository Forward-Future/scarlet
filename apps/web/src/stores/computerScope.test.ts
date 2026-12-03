// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { buildDb } from "../lib/mock/fixtures";

const STUDIO = "11111111-1111-4111-8111-111111111111";
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.resetModules(); window.history.replaceState(null, "", "/"); });

/** A window open on a project on another computer, with each computer's engine answering for itself. */
async function remoteWindow() {
  vi.resetModules();
  window.history.replaceState(null, "", `/p/prj_1?device=${STUDIO}`);
  const skill = buildDb().skills[0]!;
  const asked: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: string) => {
    const there = input.includes(`/api/devices/to/${STUDIO}/`);
    const route = input.replace(/^.*\/api\//, "");
    asked.push(`${there ? "studio" : "here"} ${route}`);
    const body = route === "skills" ? { skills: [{ ...skill, id: there ? "skl_studio" : "skl_here" }] }
      : route === "hosts" ? { hosts: [{ id: there ? "host_studio" : "host_here", agents: [] }] }
      : { styleGuides: [] };
    return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
  }));
  const client = await import("../lib/client");
  client.connectDesktopEngine("http://127.0.0.1:5999", "token");
  const scope = await import("./computerScope");
  const { useSkillsStore } = await import("./skills");
  const { useHostsStore } = await import("./hosts");
  return { client, asked, ...scope, skills: useSkillsStore, hosts: useHostsStore,
    listed: () => [...useSkillsStore.getState().skills.map(s => s.id), ...useHostsStore.getState().hosts.map(h => h.id)] };
}

it("shows this computer's lists in Settings, and the project's again at once on the way back", async () => {
  const w = await remoteWindow();
  await Promise.all([w.skills.getState().load(), w.hosts.getState().load()]);
  expect(w.listed()).toEqual(["skl_studio", "host_studio"]);

  w.showThisComputer(true);
  expect(w.listed()).toEqual([]);
  await vi.waitFor(() => expect(w.listed()).toEqual(["skl_here", "host_here"]));

  // Back in the project nothing is waited for: the model button has its model, where an empty list reads "Connecting…".
  w.showThisComputer(false);
  expect(w.listed()).toEqual(["skl_studio", "host_studio"]);
  expect(w.hosts.getState().status).toBe("ready");
  await vi.waitFor(() => expect(w.asked.filter(a => a === "studio hosts")).toHaveLength(2));
});

it("ends a refresh of the models that Settings opened over, wherever it ends", async () => {
  const w = await remoteWindow();
  w.hosts.setState({ refreshingModels: true });
  w.showThisComputer(true);
  expect(w.hosts.getState().refreshingModels).toBe(true);
  w.hosts.setState({ refreshingModels: false });
  w.showThisComputer(false);
  expect(w.hosts.getState().refreshingModels).toBe(false);
});

it("drops an answer from the computer whose lists have left the screen", async () => {
  const w = await remoteWindow();
  const late = Promise.all([w.skills.getState().load(), w.hosts.getState().load()]);
  w.showThisComputer(true);
  await late;
  await vi.waitFor(() => expect(w.listed()).toEqual(["skl_here", "host_here"]));
  w.showThisComputer(false);
  await vi.waitFor(() => expect(w.listed()).toEqual(["skl_studio", "host_studio"]));
});

it("hears Settings' news from this computer", async () => {
  await remoteWindow();
  const asked: string[] = [];
  vi.stubGlobal("WebSocket", class { constructor(url: string) { asked.push(url); } close() {} });
  const { followThisComputer } = await import("../lib/realtime");
  followThisComputer()();
  expect(asked).toEqual(["ws://127.0.0.1:5999/ws?token=token"]);
});

it("stays with the project's computer when the engine restarts under Settings", async () => {
  const w = await remoteWindow();
  window.history.replaceState(null, "", "/settings");
  w.client.connectDesktopEngine("http://127.0.0.1:6001", "token");
  expect(w.client.activeDevice).toBe(STUDIO);
  expect(w.client.api.wsUrl()).toContain(`127.0.0.1:6001/api/devices/to/${STUDIO}/ws`);
});
