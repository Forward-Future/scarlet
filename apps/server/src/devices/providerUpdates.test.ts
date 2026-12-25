import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compareVersions, highestVersion, isVersionAtLeast, type ComputerProviderUpdates } from "@scarlet/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken, editorToken } from "../auth.js";
import { DeviceLinks } from "./links.js";

let root: string;
let app: ScarletApp;
let links: DeviceLinks;
let editor: string;
let workspace: string;

const req = (path: string, method = "GET", body?: unknown, token = editor) =>
  app.app.request("/api/devices" + path, {
    method,
    headers: { authorization: "Bearer " + token, ...(body !== undefined && { "content-type": "application/json" }) },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });

function insertPeer(id: string, name: string, requiresApproval = 0) {
  app.ctx.db.prepare("INSERT INTO device_peers(id,node,name,requires_approval) VALUES(?,?,?,?)").run(id, "node-" + id, name, requiresApproval);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "scarlet-provider-updates-"));
  app = createApp({ dataDir: root, env: {}, log: () => {} });
  links = new DeviceLinks(app.ctx, 0, { name: "MacBook Pro", net: null });
  editor = editorToken(app.ctx);
  workspace = accessToken(app.ctx);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await app.ctx.close();
  rmSync(root, { recursive: true, force: true });
});

it("compares strict semver strings and preserves unparseable exact matches", () => {
  expect(compareVersions("2.1.0", "2.0.9")).toBe(1);
  expect(compareVersions("1.0.0", "1.0.0-beta.2")).toBe(1);
  expect(compareVersions("1.0.0-beta.2", "1.0.0-beta.10")).toBe(-1);
  expect(compareVersions("1.0.0", "not-semver")).toBeNull();
  expect(isVersionAtLeast("2.1.0", "2.1.0")).toBe(true);
  expect(isVersionAtLeast("2.2.0", "2.1.0")).toBe(true);
  expect(isVersionAtLeast("2.0.9", "2.1.0")).toBe(false);
  expect(isVersionAtLeast("custom-1", "custom-1")).toBe(true);
  expect(isVersionAtLeast("custom-1", "custom-2")).toBe(false);
  expect(highestVersion(["1.2.0", "1.10.0", "1.3.0"])).toBe("1.10.0");
  expect(highestVersion(["custom", "1.0.0"])).toBe("custom");
});

it("requires the local editor token for provider update routes and reports", async () => {
  const base = { version: "0.1.0", release: true };
  // Workspace token cannot read or start provider updates, and cannot report or consume provider updates via /app-update.
  expect((await req("/provider-updates", "GET", undefined, workspace)).status).toBe(403);
  expect((await req("/provider-updates/start", "POST", { provider: "claude" }, workspace)).status).toBe(403);
  const nonEditorReport = await req("/app-update", "PUT", { ...base, providers: { claude: { installed: true, updatable: true } } }, workspace);
  expect(nonEditorReport.status).toBe(200);
  expect(await nonEditorReport.json()).toEqual({ restart: null });
  expect(links.providerUpdates.current()).toBeNull();

  // Editor report without providers keeps the exact legacy reply shape.
  const plain = await req("/app-update", "PUT", base, editor);
  expect(await plain.json()).toEqual({ restart: null });
  expect(links.providerUpdates.current()).toBeNull();

  // Editor report with providers publishes live state and receives queued remote asks.
  const providers = { claude: { installed: true, version: "2.0.0", latestVersion: "2.1.0", updatable: true } };
  expect(await (await req("/app-update", "PUT", { ...base, providers }, editor)).json()).toEqual({ restart: null });
  const requestId = randomUUID();
  expect(links.providerUpdates.ask("claude", requestId, "2.1.0")).toMatchObject({ accepted: true, requestId });

  // A workspace-token /app-update cannot observe or clear the pending remote ask.
  expect(await (await req("/app-update", "PUT", { ...base, providers }, workspace)).json()).toEqual({ restart: null });

  // The desktop editor report receives the ask until it echoes the requestId back.
  expect(await (await req("/app-update", "PUT", { ...base, providers }, editor)).json()).toEqual({
    restart: null,
    providerUpdates: [{ id: requestId, provider: "claude", targetVersion: "2.1.0" }],
  });
  const ack = { claude: { installed: true, version: "2.0.0", updatable: true, updating: true, requestId } };
  expect(await (await req("/app-update", "PUT", { ...base, providers: ack }, editor)).json()).toEqual({ restart: null });
});

it("handles idempotent, joined, busy, current, missing and non-updatable asks cleanly", () => {
  expect(() => links.providerUpdates.ask("claude", randomUUID())).toThrow(/not reporting|isn’t reporting/);
  links.providerUpdates.report({
    claude: { installed: true, version: "2.0.0", latestVersion: "2.1.0", updatable: true },
    codex: { installed: true, version: "0.174.0", updatable: false },
    gemini: { installed: false, updatable: false },
  });
  expect(links.providerUpdates.ask("gemini", randomUUID(), "1.0.0")).toEqual({ accepted: false, outcome: "not_installed" });
  expect(links.providerUpdates.ask("codex", randomUUID(), "0.174.0")).toEqual({ accepted: false, outcome: "current" });
  expect(links.providerUpdates.ask("codex", randomUUID(), "0.175.0")).toMatchObject({ accepted: false, outcome: "failed" });

  const first = randomUUID();
  expect(links.providerUpdates.ask("claude", first, "2.1.0")).toMatchObject({ accepted: true, requestId: first });
  // Idempotent replay and second caller both reuse the active remote requestId.
  expect(links.providerUpdates.ask("claude", first, "2.1.0")).toMatchObject({ accepted: true, requestId: first });
  expect(links.providerUpdates.ask("claude", randomUUID(), "2.1.0")).toMatchObject({ accepted: true, requestId: first });

  // Acknowledge and finish the remote request, then verify a local update without requestId cannot be joined.
  links.providerUpdates.report({
    claude: { installed: true, version: "2.1.0", updatable: true, requestId: first, outcome: "updated" },
  });
  links.providerUpdates.report({
    claude: { installed: true, version: "2.1.0", updatable: true, updating: true },
  });
  expect(() => links.providerUpdates.ask("claude", randomUUID(), "2.2.0")).toThrow(/Already updating/);
});

it("starts updates only on eligible same-account linked computers and skips missing or current ones", async () => {
  const studio = randomUUID();
  const mini = randomUUID();
  const iMac = randomUUID();
  const offlineWith = randomUUID();
  const offlineWithout = randomUUID();
  const older = randomUUID();
  const server = randomUUID();
  const external = randomUUID();
  for (const [id, name, approval] of [
    [studio, "Mac Studio", 0],
    [mini, "Mac mini", 0],
    [iMac, "iMac", 0],
    [offlineWith, "MacBook Air", 0],
    [offlineWithout, "Office Mac", 0],
    [older, "Old Mac", 0],
    [server, "Linux Server", 0],
    [external, "Colleague Mac", 1],
  ] as const) insertPeer(id, name, approval);
  app.ctx.db.prepare("UPDATE device_peers SET installed_providers=? WHERE id=?").run(JSON.stringify(["claude"]), offlineWith);
  app.ctx.db.prepare("UPDATE device_peers SET installed_providers=? WHERE id=?").run(JSON.stringify(["codex"]), offlineWithout);

  vi.spyOn(links, "peers").mockReturnValue([
    { id: studio, name: "Mac Studio", online: true, status: "online" },
    { id: mini, name: "Mac mini", online: true, status: "online" },
    { id: iMac, name: "iMac", online: true, status: "online" },
    { id: offlineWith, name: "MacBook Air", online: false, status: "offline" },
    { id: offlineWithout, name: "Office Mac", online: false, status: "offline" },
    { id: older, name: "Old Mac", online: true, status: "online" },
    { id: server, name: "Linux Server", online: true, status: "online" },
    { id: external, name: "Colleague Mac", online: true, status: "online" },
  ]);
  vi.spyOn(links, "sameAccount").mockImplementation(id => id !== external);

  const started: { id: string; body: { provider: string; requestId: string; targetVersion?: string } }[] = [];
  let studioRequestId: string | undefined;
  vi.spyOn(links, "request").mockImplementation(async (id, path, init) => {
    if (path === "/provider-updates") {
      if (id === studio) {
        return Response.json({
          providers: {
            // Behind target even without latestVersion set yet: should still be updated.
            claude: { installed: true, version: "2.0.0", updatable: true, ...(studioRequestId && { updating: true, requestId: studioRequestId }) },
          },
        });
      }
      if (id === mini) return Response.json({ providers: { claude: { installed: true, version: "2.1.0", updatable: true } } });
      if (id === iMac) return Response.json({ providers: { claude: { installed: false, updatable: false } } });
      if (id === older) return new Response(null, { status: 403 });
      if (id === server) return Response.json({ providers: null, managedServer: true, installed: ["claude"] });
    }
    if (path === "/provider-updates/start" && id === studio) {
      const body = JSON.parse(String(init?.body)) as { provider: string; requestId: string; targetVersion?: string };
      started.push({ id, body });
      studioRequestId = body.requestId;
      return Response.json({ accepted: true, requestId: body.requestId }, { status: 202 });
    }
    throw new Error(`unexpected peer call: ${id} ${path}`);
  });

  const list = await (await req("/provider-updates")).json() as { computers: ComputerProviderUpdates[] };
  expect(list.computers.map(c => c.id)).not.toContain(external);
  expect(list.computers.find(c => c.id === server)).toMatchObject({ managedServer: true, unavailable: "unsupported" });

  const { results } = await (await req("/provider-updates/start", "POST", { provider: "claude", targetVersion: "2.1.0" })).json() as {
    results: { id: string; status: string; requestId?: string; error?: string }[];
  };
  expect(started).toHaveLength(1);
  expect(started[0]!.body).toMatchObject({ provider: "claude", targetVersion: "2.1.0" });
  expect(results).toEqual(expect.arrayContaining([
    { id: studio, name: "Mac Studio", status: "started", requestId: started[0]!.body.requestId },
    { id: offlineWith, name: "MacBook Air", status: "offline", error: "Offline." },
    { id: older, name: "Old Mac", status: "unsupported", error: "Update Scarlet there to update providers together." },
    { id: server, name: "Linux Server", status: "unsupported", error: "Update Scarlet on that server to update providers together." },
  ]));
  // Already-current, uninstalled, offline-without-claude, and external-owner peers are omitted.
  expect(results).toHaveLength(4);
});

it("accepts provider update reports from a managed Scarlet Server and reports busy providers", async () => {
  app.ctx.options.managedServer = true;
  const providers = { claude: { installed: true, version: "2.1.352", latestVersion: "2.1.358", updatable: true } };
  // Before the supervisor reports, peerView stays unreported rather than permanently unsupported.
  expect(links.providerUpdates.peerView()).toEqual({ providers: null });
  // Workspace token still cannot report or read provider updates on a managed server.
  expect(await (await req("/app-update", "PUT", { version: "0.1.0", release: true, providers }, workspace)).json()).toEqual({ restart: null });
  expect(links.providerUpdates.current()).toBeNull();

  // Supervisor report with the local editor token publishes live providers (without managedServer blocking older desktops).
  expect(await (await req("/app-update", "PUT", { version: "0.1.0", release: true, providers }, editor)).json()).toEqual({ restart: null });
  expect(links.providerUpdates.peerView()).toEqual({ providers });

  links.providerUpdates.requestCheck();
  const reply = await (await req("/app-update", "PUT", { version: "0.1.0", release: true, providers }, editor)).json();
  expect(reply).toEqual({ restart: null, checkProviders: true });

  // Active shared-model runs are reported as busy providers.
  vi.spyOn(links.models, "activeAgents").mockReturnValue(new Set(["claude"]));
  const busyReply = await (await req("/app-update", "PUT", { version: "0.1.0", release: true, providers }, editor)).json();
  expect(busyReply).toEqual({ restart: null, busyProviders: ["claude"] });
});
