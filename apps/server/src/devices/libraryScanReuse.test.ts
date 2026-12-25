import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Skill, type LibrarySyncView } from "@scarlet/shared";
import { newId } from "@scarlet/timeline";
import { afterEach, beforeEach, expect, expectTypeOf, it, vi } from "vitest";
import { createApp, type ScarletApp } from "../app.js";
import { createSkill } from "../services/skills.js";
import { createStyleGuide } from "../services/styleGuides.js";
import type { SharedLibrary } from "./library.js";
import { DeviceLinks } from "./links.js";
import { MODEL_INDEX } from "./taskModelSync.js";

interface ScanResult {
  saved: Map<string, { kind: string; id: string; time: number; origin: string; deleted: boolean; fingerprint: string; over?: number; format?: number; asked?: boolean }>;
  current: Set<string>;
  acknowledged: Set<string>;
  localErrors: Partial<Record<"skill" | "style" | "lut" | "transition", string>>;
}

interface LibraryInternals {
  scan(): ScanResult;
  publishIfChanged(scan?: ScanResult): void;
  buildStatus(now: number, scan?: ScanResult): LibrarySyncView;
  pullPeer(peerId: string, recheckMissing: boolean): Promise<ScanResult | undefined>;
  apply(peer: string, revision: unknown, key: string, deleted: Map<string, unknown>): Promise<void>;
  lastStatusSig: string;
}

type PeerInfo = ReturnType<DeviceLinks["peers"]>[number];
type RequestHandler = (peerId: string, path: string, init?: RequestInit) => Promise<Response> | Response;

const internals = (library: SharedLibrary) => library as unknown as LibraryInternals;

const makePeer = (id: string, name: string, online: boolean): PeerInfo => ({
  id,
  name,
  online,
  status: online ? "online" : "offline",
});

const snapshotScan = (scan: ScanResult) => ({
  saved: [...scan.saved.entries()].map(([k, v]) => [k, { ...v }]),
  current: [...scan.current],
  acknowledged: [...scan.acknowledged],
  localErrors: { ...scan.localErrors },
});

let root: string;
let app: ScarletApp;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "scarlet-library-scan-reuse-"));
  app = createApp({ dataDir: root, env: {}, log: () => {} });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await app.ctx.close();
  rmSync(root, { recursive: true, force: true });
});

function setup(initialPeers: PeerInfo[], handler: RequestHandler, opts: { sameAccount?: boolean } = {}) {
  const links = new DeviceLinks(app.ctx, 0, { name: "MacBook Pro", net: null });
  links.library.stop();
  let peers = initialPeers;
  const sameAccount = opts.sameAccount ?? false;
  vi.spyOn(links, "enabled").mockReturnValue(true);
  vi.spyOn(links, "peers").mockImplementation(() => peers);
  vi.spyOn(links, "sameAccount").mockReturnValue(sameAccount);
  vi.spyOn(links, "request").mockImplementation(async (peerId, path, init) => handler(peerId, path, init));
  return {
    links,
    library: links.library,
    lib: internals(links.library),
    setPeers(next: PeerInfo[]) { peers = next; },
  };
}

async function localIndex(library: SharedLibrary, withModels = false) {
  const req = new Request("http://local/library/index", {
    headers: withModels ? { accept: MODEL_INDEX } : undefined,
  });
  const res = await library.receive("/library/index", req, withModels);
  return await res.json() as unknown;
}

function makeRemoteSkill(name: string, origin: string) {
  const id = newId();
  const nowIso = new Date().toISOString();
  const skill = Skill.parse({
    id,
    name,
    description: `Remote ${name}`,
    content: `# ${name}\n\nKeep pacing tight.\n`,
    scope: "team",
    version: 1,
    createdAt: nowIso,
    updatedAt: nowIso,
  });
  const revision = { kind: "skill" as const, id, time: Date.now() + 10, origin, deleted: false };
  return { skill, revision };
}

it("reuses the single peer scan in steady-state sync when nothing is applied", async () => {
  createSkill(app.ctx, null, { name: "steady-a", content: "# A\n\nRule A.\n" });
  createSkill(app.ctx, null, { name: "steady-b", content: "# B\n\nRule B.\n" });
  createStyleGuide(app.ctx, null, { name: "steady-style", description: "Clean", instructions: "Cut clean." });

  const peerId = randomUUID();
  let indexPayload: unknown = [];
  const { library, lib } = setup([makePeer(peerId, "Mac Studio", true)], () => Response.json(indexPayload), { sameAccount: true });
  indexPayload = await localIndex(library, true);

  // Warm up so initial restoreNames() and peer verification have completed.
  await library.sync();

  const events: string[] = [];
  app.ctx.bus.on("ws", ev => events.push(ev.type));
  const scanSpy = vi.spyOn(lib, "scan");
  const publishSpy = vi.spyOn(lib, "publishIfChanged");
  const buildSpy = vi.spyOn(lib, "buildStatus");

  await library.sync();

  expect(scanSpy).toHaveBeenCalledTimes(1);
  const onlyScan = scanSpy.mock.results[0]!.value as ScanResult;
  expect(publishSpy).toHaveBeenCalledTimes(1);
  expect(publishSpy).toHaveBeenCalledWith(onlyScan);
  expect(buildSpy).toHaveBeenCalledTimes(1);
  expect(buildSpy.mock.calls[0]![1]).toBe(onlyScan);
  expect(events).toEqual([]);
  expect(library.status().state).toBe("synced");
});

it("re-scans after apply succeeds and reuses that post-apply scan in publishIfChanged", async () => {
  createSkill(app.ctx, null, { name: "existing-skill", content: "# Existing\n\nRule.\n" });
  const peerId = randomUUID();
  let revisions: unknown[] = [];
  let descriptor: unknown;
  const { library, lib } = setup([makePeer(peerId, "Mac Studio", true)], (_id, path) => {
    if (path === "/library/index") return Response.json(revisions);
    if (descriptor && path.startsWith("/library/skill/")) return Response.json(descriptor);
    return Response.json({ error: { code: "not_found", message: "Missing" } }, { status: 404 });
  });

  revisions = await localIndex(library) as unknown[];
  await library.sync();

  const remote = makeRemoteSkill("incoming-skill", peerId);
  revisions = [...revisions, remote.revision];
  descriptor = { revision: remote.revision, item: remote.skill, versions: [], files: [] };

  const order: string[] = [];
  const origScan = lib.scan.bind(lib);
  const origApply = lib.apply.bind(lib);
  const origPublish = lib.publishIfChanged.bind(lib);
  const scanSpy = vi.spyOn(lib, "scan").mockImplementation(() => {
    order.push("scan");
    return origScan();
  });
  vi.spyOn(lib, "apply").mockImplementation(async (peer, rev, key, deleted) => {
    order.push("apply:start");
    await origApply(peer, rev, key, deleted);
    order.push("apply:end");
  });
  const publishSpy = vi.spyOn(lib, "publishIfChanged").mockImplementation(scan => {
    order.push("publishIfChanged");
    origPublish(scan);
  });

  await library.sync();

  expect(app.ctx.repos.skills.get(remote.skill.id)?.name).toBe("incoming-skill");
  const applyEndIdx = order.indexOf("apply:end");
  const publishIdx = order.indexOf("publishIfChanged");
  expect(applyEndIdx).toBeGreaterThan(order.indexOf("apply:start"));
  expect(publishIdx).toBeGreaterThan(applyEndIdx);
  // Exactly one scan after apply completes, and zero scans inside publishIfChanged.
  expect(order.slice(applyEndIdx + 1, publishIdx)).toEqual(["scan"]);
  expect(order.slice(publishIdx + 1)).toEqual([]);

  const firstScan = scanSpy.mock.results[0]!.value as ScanResult;
  const lastScan = scanSpy.mock.results.at(-1)!.value as ScanResult;
  expect(lastScan).not.toBe(firstScan);
  expect(lastScan.saved.get(`skill/${remote.skill.id}`)?.origin).toBe(peerId);
  expect(publishSpy).toHaveBeenCalledTimes(1);
  expect(publishSpy.mock.calls[0]![0]).toBe(lastScan);
  expect(library.status().state).toBe("synced");
});

it("re-scans after apply throws a non-404 error because attempted is set before apply", async () => {
  const local = createSkill(app.ctx, null, { name: "local-skill", content: "# Local\n\nv1.\n" });
  const peerId = randomUUID();
  let revisions: unknown[] = [];
  const { library, lib } = setup([makePeer(peerId, "Mac Studio", true)], (_id, path) => {
    if (path === "/library/index") return Response.json(revisions);
    return Response.json({ error: { code: "boom", message: "Server error" } }, { status: 500 });
  });

  revisions = await localIndex(library) as unknown[];
  await library.sync();
  const prevRevTime = lib.scan().saved.get(`skill/${local.id}`)!.time;

  const remote = makeRemoteSkill("failing-skill", peerId);
  revisions = [...revisions, remote.revision];

  const scanSpy = vi.spyOn(lib, "scan");
  const publishSpy = vi.spyOn(lib, "publishIfChanged");
  vi.spyOn(lib, "apply").mockImplementation(async () => {
    await Promise.resolve();
    // Simulate a partial local write / concurrent edit before apply throws.
    app.ctx.repos.skills.put({ ...local, content: "# Local\n\nv2.\n", version: 2 });
    throw new Error("partial write failure");
  });

  await library.sync();

  expect(scanSpy).toHaveBeenCalledTimes(2);
  const initialScan = scanSpy.mock.results[0]!.value as ScanResult;
  const afterScan = scanSpy.mock.results[1]!.value as ScanResult;
  expect(afterScan).not.toBe(initialScan);
  expect(afterScan.saved.get(`skill/${local.id}`)!.time).toBeGreaterThan(prevRevTime);
  expect(publishSpy).toHaveBeenCalledTimes(1);
  expect(publishSpy.mock.calls[0]![0]).toBe(afterScan);
  const view = library.status();
  expect(view.state).toBe("out_of_sync");
  expect(view.peers[0]?.error).toBe("partial write failure");
});

it("returns the retried scan on a 404 recursive pullPeer and passes it to publishIfChanged", async () => {
  const peerId = randomUUID();
  const missing = makeRemoteSkill("vanished-skill", peerId);
  let indexCalls = 0;
  let advertiseMissing = false;
  const { library, lib } = setup([makePeer(peerId, "Mac Studio", true)], (_id, path) => {
    if (path === "/library/index") {
      indexCalls++;
      return Response.json(advertiseMissing && indexCalls === 1 ? [missing.revision] : []);
    }
    return Response.json({ error: { code: "not_found", message: "Gone" } }, { status: 404 });
  });

  await library.sync();
  indexCalls = 0;
  advertiseMissing = true;

  const scanSpy = vi.spyOn(lib, "scan");
  const publishSpy = vi.spyOn(lib, "publishIfChanged");

  await library.sync();

  expect(indexCalls).toBe(2);
  expect(scanSpy).toHaveBeenCalledTimes(2);
  const retriedScan = scanSpy.mock.results[1]!.value as ScanResult;
  expect(retriedScan).not.toBe(scanSpy.mock.results[0]!.value);
  expect(publishSpy).toHaveBeenCalledTimes(1);
  expect(publishSpy.mock.calls[0]![0]).toBe(retriedScan);
  expect(library.status().state).toBe("synced");
});

it("does not reuse peer 1's scan when peer 2 fails to fetch", async () => {
  const local = createSkill(app.ctx, null, { name: "two-peer-fail", content: "# Fail\n\nv1.\n" });
  const peer1 = randomUUID();
  const peer2 = randomUUID();
  let revisions: unknown[] = [];
  let failPeer2 = false;
  const { library, lib } = setup(
    [makePeer(peer1, "Studio", true), makePeer(peer2, "Mini", true)],
    (peerId, path) => {
      if (path !== "/library/index") throw new Error(`unexpected path ${path}`);
      if (peerId === peer2 && failPeer2) {
        // Edit locally after peer 1 succeeded so peer 1's scan is stale.
        app.ctx.repos.skills.put({ ...local, content: "# Fail\n\nv2.\n", version: 2 });
        throw new Error("peer 2 offline");
      }
      return Response.json(revisions);
    },
  );

  revisions = await localIndex(library) as unknown[];
  await library.sync();

  failPeer2 = true;
  const scanSpy = vi.spyOn(lib, "scan");
  const publishSpy = vi.spyOn(lib, "publishIfChanged");
  const buildSpy = vi.spyOn(lib, "buildStatus");

  await library.sync();

  // 1 scan for peer 1, 1 in peer 2's catch-block publishIfChanged(), 1 in pull()'s publishIfChanged(undefined).
  expect(scanSpy).toHaveBeenCalledTimes(3);
  const peer1Scan = scanSpy.mock.results[0]!.value as ScanResult;
  expect(publishSpy).toHaveBeenCalledTimes(2);
  expect(publishSpy.mock.calls[0]).toEqual([]);
  expect(publishSpy.mock.calls[1]).toEqual([undefined]);
  expect(publishSpy.mock.calls[1]![0]).not.toBe(peer1Scan);
  expect(buildSpy).toHaveBeenCalledTimes(2);
  expect(buildSpy.mock.calls[0]![1]).toBeUndefined();
  expect(buildSpy.mock.calls[1]![1]).toBeUndefined();

  const finalView = buildSpy.mock.results[1]!.value as LibrarySyncView;
  expect(finalView.peers.find(p => p.id === peer1)?.pending.skill).toEqual([local.id]);
  expect(finalView.peers.find(p => p.id === peer2)).toMatchObject({ state: "out_of_sync", error: "peer 2 offline" });
});

it("overwrites lastScan for each online peer and reuses peer 2's scan across 2 peers", async () => {
  const local = createSkill(app.ctx, null, { name: "two-peer-ok", content: "# Ok\n\nv1.\n" });
  const peer1 = randomUUID();
  const peer2 = randomUUID();
  let revisions: unknown[] = [];
  let editOnPeer2 = false;
  const { library, lib } = setup(
    [makePeer(peer1, "Studio", true), makePeer(peer2, "Mini", true)],
    peerId => {
      if (peerId === peer2 && editOnPeer2) {
        editOnPeer2 = false;
        app.ctx.repos.skills.put({ ...local, content: "# Ok\n\nv2.\n", version: 2 });
      }
      return Response.json(revisions);
    },
  );

  revisions = await localIndex(library) as unknown[];
  await library.sync();

  const scanSpy = vi.spyOn(lib, "scan");
  const publishSpy = vi.spyOn(lib, "publishIfChanged");
  const buildSpy = vi.spyOn(lib, "buildStatus");

  await library.sync();

  // 2 scans total (1 per online peer) instead of 5.
  expect(scanSpy).toHaveBeenCalledTimes(2);
  const scan1 = scanSpy.mock.results[0]!.value as ScanResult;
  const scan2 = scanSpy.mock.results[1]!.value as ScanResult;
  expect(scan2).not.toBe(scan1);
  expect(publishSpy).toHaveBeenCalledTimes(1);
  expect(publishSpy.mock.calls[0]![0]).toBe(scan2);
  expect(buildSpy).toHaveBeenCalledTimes(1);
  expect(buildSpy.mock.calls[0]![1]).toBe(scan2);

  // Confirm a local edit during peer 2's fetch replaces peer 1's scan rather than keeping it.
  scanSpy.mockClear();
  publishSpy.mockClear();
  buildSpy.mockClear();
  editOnPeer2 = true;

  await library.sync();

  expect(scanSpy).toHaveBeenCalledTimes(2);
  const nextScan1 = scanSpy.mock.results[0]!.value as ScanResult;
  const nextScan2 = scanSpy.mock.results[1]!.value as ScanResult;
  expect(nextScan2.saved.get(`skill/${local.id}`)!.time).toBeGreaterThan(nextScan1.saved.get(`skill/${local.id}`)!.time);
  expect(publishSpy.mock.calls[0]![0]).toBe(nextScan2);
  const publishedView = buildSpy.mock.results[0]!.value as LibrarySyncView;
  expect(publishedView.peers.every(p => p.pending.skill.includes(local.id))).toBe(true);
});

it("handles sync with zero online peers", async () => {
  createSkill(app.ctx, null, { name: "offline-skill", content: "# Offline\n\nRule.\n" });
  const offlinePeer = makePeer(randomUUID(), "Asleep Studio", false);
  const { library, lib, setPeers } = setup([offlinePeer], () => {
    throw new Error("should not fetch an offline peer");
  });

  lib.scan();
  const scanSpy = vi.spyOn(lib, "scan");
  const publishSpy = vi.spyOn(lib, "publishIfChanged");

  await library.sync();

  expect(publishSpy).toHaveBeenCalledTimes(1);
  expect(publishSpy).toHaveBeenCalledWith(undefined);
  expect(scanSpy).toHaveBeenCalledTimes(1);
  expect(library.status().state).toBe("offline");

  // With zero peers total, buildStatus exits before scanning.
  setPeers([]);
  scanSpy.mockClear();
  publishSpy.mockClear();

  await library.sync();

  expect(publishSpy).toHaveBeenCalledTimes(1);
  expect(publishSpy).toHaveBeenCalledWith(undefined);
  expect(scanSpy).toHaveBeenCalledTimes(0);
  expect(library.status().state).toBe("synced");
});

it("keeps public status() signature unchanged and always reads fresh state", async () => {
  expectTypeOf<Parameters<SharedLibrary["status"]>>().toEqualTypeOf<[now?: number]>();

  const local = createSkill(app.ctx, null, { name: "public-status", content: "# Status\n\nv1.\n" });
  const peerId = randomUUID();
  let revisions: unknown[] = [];
  const { library, lib } = setup([makePeer(peerId, "Studio", true)], () => Response.json(revisions));
  expect(library.status.length).toBe(0);

  revisions = await localIndex(library) as unknown[];
  await library.sync();
  const staleScan = lib.scan();

  app.ctx.repos.skills.put({ ...local, content: "# Status\n\nv2.\n", version: 2 });
  const scanSpy = vi.spyOn(lib, "scan");

  // Even if a runtime caller passes a second argument, status() ignores it and scans fresh.
  const view = (library.status as (now?: number, extra?: unknown) => LibrarySyncView)(Date.now(), staleScan);

  expect(scanSpy).toHaveBeenCalledTimes(1);
  expect(view.state).toBe("syncing");
  expect(view.peers[0]?.pending.skill).toEqual([local.id]);
});

it("produces identical LibrarySyncView for reused and fresh scans without mutating the scan", async () => {
  const edited = createSkill(app.ctx, null, { name: "parity-skill", content: "# Parity\n\nv1.\n" });
  const bundled = createSkill(app.ctx, null, { name: "parity-bundled", content: "# Bundled\n\nStock.\n" });
  createStyleGuide(app.ctx, null, { name: "parity-style", description: "Style", instructions: "Clean." });

  const onlineId = randomUUID();
  const offlineId = randomUUID();
  let indexPayload: unknown = [];
  const { library, lib } = setup(
    [makePeer(onlineId, "Studio", true), makePeer(offlineId, "Laptop", false)],
    () => Response.json(indexPayload),
    { sameAccount: true },
  );
  indexPayload = await localIndex(library, true);
  await library.sync();

  const assertParity = (now: number) => {
    const scan = lib.scan();
    const before = snapshotScan(scan);
    const reused = lib.buildStatus(now, scan);
    expect(snapshotScan(scan)).toEqual(before);
    const fresh = library.status(now);
    expect(reused).toEqual(fresh);
    return reused;
  };

  const baseNow = Date.now() + 1_000;
  // Synced online peer + offline peer.
  assertParity(baseNow);

  // Convert shared skill back to an identical bundled copy so `acknowledged` is populated.
  app.ctx.repos.skills.put({ ...bundled, source: "bundled" });
  // Edit another skill so `aheadSince` and pending lists are active (inside and past grace).
  app.ctx.repos.skills.put({ ...edited, content: "# Parity\n\nv2.\n", version: 2 });
  const afterEdit = lib.scan();
  expect(afterEdit.acknowledged.has(`skill/${bundled.id}`)).toBe(true);
  assertParity(baseNow + 2_000);
  assertParity(baseNow + 60_000);

  // Corrupt the LUT index so `localErrors.lut` is populated.
  mkdirSync(app.ctx.paths.luts, { recursive: true });
  writeFileSync(join(app.ctx.paths.luts, "index.json"), "{broken");
  expect(lib.scan().localErrors.lut).toBeTruthy();
  const withError = assertParity(baseNow + 61_000);
  expect(withError.kinds.lut).toBe("out_of_sync");

  // Also verify sync()'s reused buildStatus output matches a fresh status() at the same timestamp.
  const fixedNow = baseNow + 62_000;
  vi.spyOn(Date, "now").mockReturnValue(fixedNow);
  const buildSpy = vi.spyOn(lib, "buildStatus");
  await library.sync();
  expect(buildSpy).toHaveBeenCalledTimes(1);
  expect(buildSpy.mock.results[0]!.value).toEqual(library.status(fixedNow));
});
