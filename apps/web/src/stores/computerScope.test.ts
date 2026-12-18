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
      : route === "settings" ? { settings: { promptSuggestions: !there } }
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

it("holds on to new project models reported during a refresh and ignores replies after leaving Settings", async () => {
  const w = await remoteWindow();
  await w.hosts.getState().load();
  w.showThisComputer(true);
  const studio = { ...buildDb().hosts[0]!, id: "host_studio", online: true };
  const read = w.refreshLinkedProjectCatalog();
  w.applyLinkedProjectHost(studio);
  await read;
  expect(w.useLinkedProjectCatalog.getState().hosts).toEqual([studio]);
  const late = w.refreshLinkedProjectCatalog();
  w.showThisComputer(false);
  expect(w.hosts.getState().hosts).toEqual([studio]);
  await late;
  expect(w.useLinkedProjectCatalog.getState().hosts).toEqual([studio]);
});

it("keeps this computer’s prompt suggestions out of a project on another computer", async () => {
  const w = await remoteWindow();
  const { useUiStore } = await import("./ui");
  w.showThisComputer(true);
  await vi.waitFor(() => expect(useUiStore.getState().promptSuggestions).toBe(true));
  w.showThisComputer(false);
  expect(useUiStore.getState().promptSuggestions).toBe(false);
  await vi.waitFor(() => expect(useUiStore.getState().editorUsageLoaded).toBe(true));
  expect(useUiStore.getState().promptSuggestions).toBe(false);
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

it("saves the editor's own skill changes on this computer from a project on another one, and lists them there", async () => {
  const w = await remoteWindow();
  const skill = buildDb().skills[0]!;
  // Each computer has the skill under an id of its own. This one's favorite is the one the list shows.
  const here = new Map([["skl_here", { ...skill, id: "skl_here" }]]);
  const studio = { ...skill, id: "skl_studio", favorite: undefined };
  const asked: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
    const there = input.includes(`/api/devices/to/${STUDIO}/`);
    const route = input.replace(/^.*\/api\//, "");
    const method = init?.method ?? "GET";
    asked.push(`${method} ${there ? "studio" : "here"} ${route}`);
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    // The link to another computer only reads its skills.
    if (there && method !== "GET") return json({ error: { code: "forbidden", message: "Do this on Mac Studio." } }, 403);
    if (route === "skills" && method === "GET") return json({ skills: there ? [studio] : [...here.values()] });
    const body = JSON.parse(String(init?.body ?? "{}"));
    if (route === "skills" && method === "POST") {
      const made = { ...skill, ...body, id: "skl_made" };
      here.set(made.id, made);
      return json({ skill: made });
    }
    const id = route.replace("skills/", "");
    const saved = { ...here.get(id)!, ...body, favorite: body.favorite || undefined };
    here.set(id, saved);
    return json({ skill: saved });
  }));
  await w.skills.getState().load();
  expect(w.skills.getState().skills).toMatchObject([{ id: "skl_studio", name: skill.name }]);
  expect(w.skills.getState().skills[0]!.favorite).toBeUndefined();

  // Starred from the / list: saved here, under this computer's id for it, and starred in the list at once.
  await w.skills.getState().update("skl_studio", { favorite: true });
  expect(asked.filter(a => !a.startsWith("GET"))).toEqual([`PUT here skills/skl_here`]);
  expect(w.skills.getState().skills).toMatchObject([{ id: "skl_studio", favorite: true }]);
  // Read again, the list keeps the star this computer has.
  await w.skills.getState().load();
  expect(w.skills.getState().skills).toMatchObject([{ id: "skl_studio", favorite: true }]);

  // A skill made from the / list is made here, and is in the list.
  asked.length = 0;
  await w.skills.getState().create({ name: "punch-ins", description: "Punch in on the big lines.", content: "Punch in.", enabled: true });
  expect(asked.filter(a => !a.startsWith("GET"))).toEqual(["POST here skills"]);
  expect(w.skills.getState().skills.map(s => s.name)).toContain("punch-ins");
});

it("saves and deletes a LUT on this computer from a project on another one", async () => {
  await remoteWindow();
  const lut = { id: "lut_warm", name: "Warm", fileName: "Warm.cube", path: "lut_warm.cube", createdAt: "2026-12-01T00:00:00Z" };
  const asked: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
    const there = input.includes(`/api/devices/to/${STUDIO}/`);
    asked.push(`${init?.method ?? "GET"} ${there ? "studio" : "here"} ${input.replace(/^.*\/api\/|\?.*$/g, "")}`);
    // The link to another computer only reads its LUTs. The two share them by themselves.
    const body = there ? { error: { code: "forbidden", message: "Do this on Mac Studio." } } : { lut };
    return new Response(JSON.stringify(body), { status: there ? 403 : 200, headers: { "content-type": "application/json" } });
  }));
  const { useLutsStore } = await import("./luts");
  await useLutsStore.getState().add(new File(["LUT_3D_SIZE 2"], "Warm.cube"));
  expect(useLutsStore.getState().luts).toEqual([lut]);
  await useLutsStore.getState().remove(lut.id);
  expect(useLutsStore.getState().luts).toEqual([]);
  expect(asked).toEqual(["POST here luts/import", "DELETE here luts/lut_warm"]);
});
