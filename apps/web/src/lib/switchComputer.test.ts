// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { buildDb } from "./mock/fixtures";

const STUDIO = "11111111-1111-4111-8111-111111111111";

class FakeSocket {
  static all: FakeSocket[] = [];
  readyState = 0;
  closed = false;
  constructor(readonly url: string) { FakeSocket.all.push(this); }
  send() {}
  close() { this.closed = true; }
}

async function windowOnStudio() {
  vi.resetModules();
  FakeSocket.all = [];
  vi.stubGlobal("WebSocket", FakeSocket);
  window.history.replaceState(null, "", `/p/prj_1?device=${STUDIO}`);
  const db = buildDb();
  vi.stubGlobal("fetch", vi.fn(async (input: string) => {
    const there = input.includes(`/api/devices/to/${STUDIO}/`);
    const route = input.replace(/^.*\/api\//, "");
    const body = route === "skills" ? { skills: [{ ...db.skills[0]!, id: there ? "skl_studio" : "skl_here" }] }
      : route === "hosts" ? { hosts: [{ id: there ? "host_studio" : "host_here", agents: [] }] }
      : route.startsWith("projects") ? { projects: [{ id: there ? "prj_studio" : "prj_here", name: "Project" }] }
      : route === "settings" ? { settings: { alphaFeatures: { projectTabs: true } } }
      : route === "exports" ? { renders: [] }
      : {};
    return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
  }));
  const client = await import("./client");
  client.connectDesktopEngine("http://127.0.0.1:5999", "token");
  const { useHostsStore } = await import("../stores/hosts");
  const { useProjectStore } = await import("../stores/project");
  const listed = () => [...useHostsStore.getState().hosts, ...useProjectStore.getState().list].map(item => item.id);
  return { client, listed, ...await import("./switchComputer") };
}

it("changes computers only for the page that was made ready for it", async () => {
  const w = await windowOnStudio();
  expect(w.arriveOnComputer("")).toBe(false);
  w.readyForComputer("");
  // Something else came first.
  expect(w.arriveOnComputer(STUDIO)).toBe(false);
  expect(w.arriveOnComputer("")).toBe(false);
  expect(w.client.activeDevice).toBe(STUDIO);
  w.readyForComputer("");
  expect(w.arriveOnComputer("")).toBe(true);
  expect(w.client.activeDevice).toBe("");
  expect(w.client.api).toBe(w.client.localApi());
});

it("shows each computer's own lists, and those it had at once on the way back", async () => {
  const w = await windowOnStudio();
  w.loadComputer();
  await vi.waitFor(() => expect(w.listed()).toEqual(["host_studio", "prj_studio"]));

  w.readyForComputer("");
  w.arriveOnComputer("");
  expect(w.listed()).toEqual([]);
  await vi.waitFor(() => expect(w.listed()).toEqual(["host_here", "prj_here"]));

  w.readyForComputer(STUDIO);
  w.arriveOnComputer(STUDIO);
  expect(w.listed()).toEqual(["host_studio", "prj_studio"]);
});

it("knows a project that was open from another computer", async () => {
  const w = await windowOnStudio();
  expect(w.openedElsewhere("prj_1")).toBe(false);
  w.noteOpened("prj_1");
  expect(w.openedElsewhere("prj_1", STUDIO)).toBe(false);
  expect(w.openedElsewhere("prj_1")).toBe(true);
  expect(w.openedElsewhere("prj_2")).toBe(false);
});

it("brings what was being written on the computer it goes to, and keeps the model the editor picked", async () => {
  const w = await windowOnStudio();
  const { useUiStore } = await import("../stores/ui");
  const ui = useUiStore.getState();
  ui.openDraft("prj_1");
  ui.setAgentDraft("Tighten the opening");
  w.readyForComputer("");
  w.arriveOnComputer("");
  ui.openDraft("prj_1");
  expect(useUiStore.getState().agentDraft).toBe("");
  useUiStore.setState({ agent: { agent: "codex" }, agentSelected: true });
  w.readyForComputer(STUDIO);
  w.arriveOnComputer(STUDIO);
  ui.openDraft("prj_1");
  expect(useUiStore.getState()).toMatchObject({ agentDraft: "Tighten the opening", agent: { agent: "codex" } });
});

it("picks up the exports and imports waiting on the computer it goes to", async () => {
  const w = await windowOnStudio();
  localStorage.setItem("scarlet.imports.v1", JSON.stringify([{ projectId: "prj_waiting", source: "/clips/a.mov", at: new Date().toISOString() }]));
  const asked = () => vi.mocked(fetch).mock.calls.map(([url]) => String(url));
  // The router has the new address by the time it says which page took over.
  window.history.replaceState(null, "", "/p/prj_2");
  w.readyForComputer("");
  w.arriveOnComputer("");
  await vi.waitFor(() => expect(asked()).toEqual(expect.arrayContaining([
    "http://127.0.0.1:5999/api/exports", "http://127.0.0.1:5999/api/projects/prj_waiting/media",
  ])));
  localStorage.clear();
});
