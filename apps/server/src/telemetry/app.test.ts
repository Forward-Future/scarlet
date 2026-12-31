import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import type { Task } from "@scarlet/shared";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken, editorToken } from "../auth.js";

interface SentEvent {
  event: string;
  properties: Record<string, unknown>;
}

interface Batch {
  api_key: string;
  batch: SentEvent[];
}

interface Booted {
  app: ScarletApp;
  dataDir: string;
  /** Every request the engine made to the ingest host. */
  requests: Batch[];
  events(name?: string): SentEvent[];
  api<T>(method: string, path: string, body?: unknown, token?: string): Promise<{ status: number; body: T }>;
  close(): Promise<void>;
}

const booted: Booted[] = [];

afterEach(async () => {
  const engines = booted.splice(0);
  for (const engine of engines) await engine.close();
  for (const engine of engines) {
    rmSync(engine.dataDir, { recursive: true, force: true });
  }
});

function boot(options: { env?: NodeJS.ProcessEnv; key?: string; dataDir?: string } = {}): Booted {
  const dataDir = options.dataDir ?? mkdtempSync(join(tmpdir(), "scarlet-telemetry-app-"));
  const requests: Batch[] = [];
  const fakeFetch = async (_input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): Promise<Response> => {
    requests.push(JSON.parse(String(init!.body)) as Batch);
    return new Response(null, { status: 200 });
  };
  const app = createApp({
    dataDir,
    skillsSeedDir: join(dataDir, "empty-seed"),
    env: options.env ?? {},
    log: () => {},
    telemetry: { posthogKey: options.key, fetch: fakeFetch as typeof fetch },
  });
  let closed = false;
  const engine: Booted = {
    app,
    dataDir,
    requests,
    events: name => requests.flatMap(request => request.batch).filter(event => name === undefined || event.event === name),
    async api<T>(method: string, path: string, body?: unknown, token = accessToken(app.ctx)) {
      const headers = new Headers({ Authorization: `Bearer ${token}` });
      if (body !== undefined) headers.set("Content-Type", "application/json");
      const res = await app.app.request("/api" + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: res.status, body: await res.json().catch(() => undefined) as T };
    },
    async close() {
      if (closed) return;
      closed = true;
      await app.ctx.close();
    },
  };
  booted.push(engine);
  return engine;
}

it("reports that the engine started", async () => {
  const engine = boot({ key: "phc_test" });
  expect(engine.app.ctx.telemetry.active).toBe(true);
  await engine.app.ctx.telemetry.flush();

  expect(engine.requests[0]!.api_key).toBe("phc_test");
  expect(engine.events()).toEqual([
    { event: "server.boot.heartbeat", properties: expect.objectContaining({ projectCount: 0 }) },
  ].map(event => expect.objectContaining(event)));
  expect(existsSync(join(engine.dataDir, "telemetry-id"))).toBe(true);
});

it("honors the Settings switch for queued events, other engines, and subsequent launches", async () => {
  const key = "phc_test";
  const first = boot({ key });
  const dataDir = first.dataDir;
  const peer = boot({ key, dataDir });
  expect((await first.api("PATCH", "/settings", { telemetryEnabled: false })).status).toBe(200);
  for (const engine of [first, peer]) {
    await engine.api("POST", "/projects", { name: "While off" });
    await engine.close();
    expect(engine.requests).toEqual([]);
  }
  expect(existsSync(join(dataDir, "telemetry-id"))).toBe(false); // Turning reports off forgets the install's id.
  const next = boot({ key, dataDir });
  expect((await next.api("GET", "/settings")).body).toMatchObject({ settings: { telemetryEnabled: false } });
  expect(next.app.ctx.telemetry.active).toBe(false);
  expect(existsSync(join(dataDir, "telemetry-id"))).toBe(false);
  await next.api("PATCH", "/settings", { telemetryEnabled: true });
  await next.api("POST", "/projects", { name: "After enabling" });
  await next.close();
  expect(next.events().map(event => event.properties.feature)).toContain("project.create");
  expect(next.events("server.boot.heartbeat")).toEqual([]);
});

it("never reuses a leftover ID after opting out, including across engines and restarts", async () => {
  const key = "phc_test";
  const first = boot({ key });
  const dataDir = first.dataDir;
  const peer = boot({ key, dataDir });
  const file = join(dataDir, "telemetry-id");
  const saved = readFileSync(file);
  const reportId = async (engine: Booted) => (await engine.api<{ installId: string | null }>(
    "GET", "/usage-report-id", undefined, editorToken(engine.app.ctx),
  )).body.installId;
  await first.app.ctx.telemetry.flush();
  const before = first.events()[0]!.properties.installId;
  expect((await first.api("GET", "/usage-report-id")).status).toBe(403);
  expect(await reportId(first)).toBe(before);
  await first.api("PATCH", "/settings", { telemetryEnabled: false });
  // Leave the old file readable as it would be after a failed removal or a restore.
  writeFileSync(file, saved);
  expect(await reportId(first)).toBeNull();
  await first.api("PATCH", "/settings", { telemetryEnabled: true });
  const after = await reportId(peer);
  expect(after).toMatch(/^[0-9a-f]{64}$/);
  expect(after).not.toEqual(before);
  expect(await reportId(first)).toBe(after);
  const restarted = boot({ key, dataDir });
  expect(await reportId(restarted)).toBe(after);
  await restarted.app.ctx.telemetry.flush();
  expect(restarted.events()[0]!.properties.installId).toBe(after);
  expect(await reportId(boot({ dataDir }))).toBeNull();
  expect(await reportId(boot({ key, dataDir, env: { SCARLET_TELEMETRY_ENABLED: "false" } }))).toBeNull();
});

it("drops a peer's buffered events even when the editor turns reports back on before its next flush", async () => {
  const first = boot({ key: "phc_test" });
  const peer = boot({ key: "phc_test", dataDir: first.dataDir });
  await first.api("PATCH", "/settings", { telemetryEnabled: false });
  await first.api("PATCH", "/settings", { telemetryEnabled: true });
  await peer.api("POST", "/projects", { name: "After enabling" });
  await peer.close();
  expect(peer.events().map(event => event.properties.feature)).toEqual(["project.create"]);
});

it("keeps reports off when the switch is sent something other than true or false", async () => {
  const engine = boot({ key: "phc_test" });
  await engine.app.ctx.telemetry.flush();
  expect(existsSync(join(engine.dataDir, "telemetry-id"))).toBe(true);
  expect((await engine.api("PATCH", "/settings", { telemetryEnabled: false })).status).toBe(200);
  expect(existsSync(join(engine.dataDir, "telemetry-id"))).toBe(false);
  for (const value of ["true", 1, "yes"]) {
    expect((await engine.api("PATCH", "/settings", { telemetryEnabled: value })).status).toBe(400);
  }
  expect((await engine.api("GET", "/settings")).body).toMatchObject({ settings: { telemetryEnabled: false } });
  const before = engine.requests.length;
  await engine.api("POST", "/projects", { name: "While off" });
  await engine.close();
  expect(engine.requests.length).toBe(before);
  expect(existsSync(join(engine.dataDir, "telemetry-id"))).toBe(false);
});

it.each([false, true])("retires an open peer's usage ID on environment opt-out (removal blocked: %s)", async blocked => {
  const key = "phc_test";
  const peer = boot({ key });
  const dataDir = peer.dataDir;
  const file = join(dataDir, "telemetry-id");
  const before = peer.app.ctx.telemetry.installId;
  const saved = readFileSync(file);
  if (blocked) {
    // A directory cannot be removed as a regular file, on any supported OS.
    rmSync(file);
    mkdirSync(file);
  }
  const off = boot({ key, dataDir, env: { SCARLET_TELEMETRY_ENABLED: "off" } });
  expect(off.app.ctx.telemetry.installId).toBeUndefined();
  if (blocked) {
    rmSync(file, { recursive: true });
    writeFileSync(file, saved);
  }
  await peer.app.ctx.telemetry.flush();
  expect(peer.requests).toHaveLength(0);
  const after = peer.app.ctx.telemetry.installId;
  expect(after).toMatch(/^[0-9a-f]{64}$/);
  expect(after).not.toBe(before);
  expect(boot({ key, dataDir }).app.ctx.telemetry.installId).toBe(after);
});

it("the environment opt-out takes precedence over a saved opt-in", async () => {
  const engine = boot({ key: "phc_test", env: { SCARLET_TELEMETRY_ENABLED: "off" } });
  await engine.api("PATCH", "/settings", { telemetryEnabled: true });
  expect((await engine.api("GET", "/settings")).body).toMatchObject({ telemetryUnavailable: "environment" });
  await engine.api("POST", "/projects", { name: "While off" });
  await engine.close();
  expect(engine.requests).toEqual([]);
  expect(existsSync(join(engine.dataDir, "telemetry-id"))).toBe(false);
});

it("counts a listed request once it succeeds, and nothing else", async () => {
  const engine = boot({ key: "phc_test" });
  expect((await engine.api("POST", "/projects", { name: "" })).status).toBeGreaterThanOrEqual(400);
  expect((await engine.api("POST", "/projects", { name: "Secret film" }, "wrong-token")).status).toBe(401);
  expect((await engine.api("GET", "/projects")).status).toBe(200);
  expect((await engine.api("POST", "/projects", { name: "Secret film" })).status).toBeLessThan(300);
  await engine.app.ctx.telemetry.flush();

  expect(engine.events("feature.used").map(event => event.properties.feature)).toEqual(["project.create"]);
});

it("reports a request from start to finish without what it says", async () => {
  const engine = boot({ key: "phc_test" });
  const { project } = (await engine.api<{ project: { id: string } }>("POST", "/projects", { name: "Secret film" })).body;
  const queued = await engine.api<{ task: Task }>("POST", `/projects/${project.id}/tasks`, {
    kind: "edit",
    agent: "codex",
    instruction: "Cut the secret scene",
  });
  expect(queued.status).toBeLessThan(300);
  const { task } = queued.body;
  expect((await engine.api("POST", `/tasks/${task.id}/cancel`)).status).toBeLessThan(300);
  await engine.app.ctx.telemetry.flush();

  expect(engine.events("task.requested").map(event => event.properties)).toEqual([
    expect.objectContaining({ kind: "edit", agent: "codex", fast: false }),
  ]);
  expect(engine.events("task.finished").map(event => event.properties)).toEqual([
    expect.objectContaining({
      kind: "edit",
      agent: "codex",
      state: "cancelled",
      changeCount: 0,
      interrupted: false,
      durationMs: expect.any(Number),
    }),
  ]);
  expect(engine.events("feature.used").map(event => event.properties.feature)).toEqual(["project.create", "task.cancel"]);

  const everything = JSON.stringify(engine.requests);
  for (const secret of ["Secret film", "Cut the secret scene", project.id, task.id]) expect(everything).not.toContain(secret);
});

it("sends only the decision and a stable installation-specific code for each reviewed edit", async () => {
  const first = boot({ key: "phc_test" });
  const second = boot({ key: "phc_test" });
  const disabled = boot({ key: "phc_test", env: { SCARLET_TELEMETRY_ENABLED: "false" } });
  const project = "prj_private";
  const change = "chg_private";
  const path = `/projects/${project}/edit-reviews`;
  const keep = { changeId: change, spot: 0, decision: "keep" };
  for (const engine of [first, second, disabled]) {
    engine.app.ctx.db.prepare("INSERT INTO changes (id, project_id, state, json, created_at) VALUES (?, ?, 'approved', '{}', ?)").run(change, project, new Date().toISOString());
    expect((await engine.api("POST", path, keep)).status).toBe(204);
  }
  for (const decision of ["revise", "undo"]) expect((await first.api("POST", path, { ...keep, decision })).status).toBe(204);
  expect((await first.api("POST", path, { ...keep, spot: 1 })).status).toBe(204);
  expect((await first.api("POST", path, { ...keep, text: "private words" })).status).toBe(400);
  expect((await first.api("POST", path, { ...keep, decision: "private words" })).status).toBe(400);
  expect((await first.api("POST", path, { ...keep, changeId: "wrong" })).status).toBe(404);
  await Promise.all([first, second, disabled].map(engine => engine.app.ctx.telemetry.flush()));
  const events = first.events("edit.reviewed");
  expect(events.map(e => e.properties.decision)).toEqual(["keep", "revise", "undo", "keep"]);
  const ids = events.map(e => e.properties.editId);
  expect(ids[0]).toMatch(/^[a-f0-9]{64}$/);
  expect(ids.slice(1, 3)).toEqual([ids[0], ids[0]]);
  expect(ids[3]).not.toBe(ids[0]);
  expect(second.events("edit.reviewed")[0]!.properties.editId).not.toBe(ids[0]);
  const common = Object.keys(first.events("server.boot.heartbeat")[0]!.properties).filter(k => k !== "projectCount");
  expect(Object.keys(events[0]!.properties).sort()).toEqual([...common, "editId", "decision"].sort());
  for (const privateValue of [project, change, "private words"]) expect(JSON.stringify(first.requests)).not.toContain(privateValue);
  expect(disabled.requests).toEqual([]);
});

it("accepts only fixed usage checkpoints, respects opt-out and never relays extra properties", async () => {
  const engine = boot({ key: "phc_test" });
  const path = "/usage-checkpoints";
  const checkpoints = [
    { event: "onboarding.progress", step: "shown" },
    { event: "onboarding.progress", step: "sign_in_failed" },
    { event: "onboarding.progress", step: "sign_in_failed", provider: "codex", failureReason: "callback_in_use" },
    { event: "onboarding.progress", step: "video_tools_install_failed" },
    { event: "onboarding.progress", step: "sample_import_cancelled" },
    { event: "edit.previewed" },
    { event: "export.opened" },
    { event: "export.dismissed", route: "handoff" },
    { event: "export.destination_cancelled", route: "vtt" },
    { event: "export.started", route: "youtube" },
    { event: "export.saved", route: "render" },
    { event: "export.save_failed", route: "srt" },
    { event: "export.save_failed", route: "render", failureReason: "file_access" },
  ];
  expect((await engine.api("POST", path, checkpoints[0], "wrong-token")).status).toBe(401);
  for (const body of checkpoints) expect((await engine.api("POST", path, body)).status).toBe(204);
  for (const body of [
    { event: "private words" }, { event: "export.started" }, { event: "export.started", route: "private words" },
    { event: "export.saved", route: "youtube" }, { event: "edit.previewed", time: 30 },
    { event: "onboarding.progress", step: "signed_in", account: "private words" },
    { event: "onboarding.progress", step: "signed_in", provider: "claude", failureReason: "timeout" },
    { event: "onboarding.progress", step: "sign_in_failed", provider: "private words", failureReason: "timeout" },
    { event: "onboarding.progress", step: "sign_in_failed", provider: "claude", failureReason: "private words" },
    { event: "onboarding.progress", step: "sign_in_failed", provider: "gemini", failureReason: "network", message: "private words" },
    { event: "onboarding.progress", step: "private words" }, { event: "onboarding.progress", route: "render" },
    { event: "export.opened", step: "shown" }, { event: "export.saved", route: "render", path: "private words" },
    { event: "export.save_failed", route: "render", failureReason: "private words" },
  ]) expect((await engine.api("POST", path, body)).status).toBe(400);
  await engine.app.ctx.telemetry.flush();
  const [bootEvent, ...events] = engine.events();
  const common = new Set(Object.keys(bootEvent!.properties).filter(k => k !== "projectCount"));
  expect(events.map(({ event, properties }) => ({
    event, ...Object.fromEntries(Object.entries(properties).filter(([key]) => !common.has(key))),
  }))).toEqual(checkpoints);
  expect(JSON.stringify(engine.requests)).not.toContain("private words");
  await engine.api("PATCH", "/settings", { telemetryEnabled: false });
  for (const body of checkpoints) expect((await engine.api("POST", path, body)).status).toBe(204);
  await engine.close();
  expect(engine.events()).toHaveLength(checkpoints.length + 1);
});

it("sends what is queued when the engine closes", async () => {
  const engine = boot({ key: "phc_test" });
  await engine.api("POST", "/projects", { name: "Secret film" });
  expect(engine.requests).toEqual([]);
  await engine.close();

  expect(engine.events().map(event => event.event)).toEqual(["server.boot.heartbeat", "feature.used"]);
});

it("sends nothing and keeps no id without a project key", async () => {
  const engine = boot();
  expect(engine.app.ctx.telemetry.active).toBe(false);
  await engine.api("POST", "/projects", { name: "Secret film" });
  await engine.close();

  expect(engine.requests).toEqual([]);
  expect(existsSync(join(engine.dataDir, "telemetry-id"))).toBe(false);
});

it("sends nothing when turned off", async () => {
  const engine = boot({ key: "phc_test", env: { SCARLET_TELEMETRY_ENABLED: "false" } });
  expect(engine.app.ctx.telemetry.active).toBe(false);
  await engine.api("POST", "/projects", { name: "Secret film" });
  await engine.close();

  expect(engine.requests).toEqual([]);
  expect(existsSync(join(engine.dataDir, "telemetry-id"))).toBe(false);
});

it("reports to the project key in the environment", async () => {
  const engine = boot({ env: { SCARLET_POSTHOG_KEY: "phc_env" } });
  await engine.app.ctx.telemetry.flush();

  expect(engine.requests.map(request => request.api_key)).toEqual(["phc_env"]);
});

it("reports each export by its route, and the install's first export once", async () => {
  const off = boot({ key: "phc_test", env: { SCARLET_TELEMETRY_ENABLED: "false" } });
  const { project } = (await off.api<{ project: { id: string } }>("POST", "/projects", { name: "Secret film" })).body;
  expect((await off.api("GET", `/projects/${project.id}/versions/head/export.otio`)).status).toBe(200);
  await off.close();
  expect(existsSync(join(off.dataDir, "telemetry-exported"))).toBe(false);

  // This library exported while reports were off, so its next export isn't its first.
  const engine = boot({ key: "phc_test", dataDir: off.dataDir });
  expect((await engine.api("GET", `/projects/${project.id}/versions/head/export.otio`)).status).toBe(200);
  const fresh = boot({ key: "phc_test" });
  const second = (await fresh.api<{ project: { id: string } }>("POST", "/projects", { name: "Secret film" })).body.project;
  expect((await fresh.api("GET", `/projects/${second.id}/versions/head/export.otio`)).status).toBe(200);
  expect((await fresh.api("GET", `/projects/${second.id}/versions/head/export.otio`)).status).toBe(200);
  await Promise.all([engine.close(), fresh.close()]);

  const exports = (e: Booted) => e.events("export.finished").map(event => [event.properties.route, event.properties.firstExport]);
  expect(exports(engine)).toEqual([["otio", false]]);
  expect(exports(fresh)).toEqual([["otio", true], ["otio", false]]);
  expect(fresh.events("feature.used").map(event => event.properties.feature)).toEqual(["project.create", "timeline.export_otio", "timeline.export_otio"]);
  expect(existsSync(join(fresh.dataDir, "telemetry-exported"))).toBe(true);
  expect(fresh.events("server.boot.heartbeat")[0]!.properties.channel).toBe("dev");
  expect(JSON.stringify(fresh.requests)).not.toContain(second.id);
});
