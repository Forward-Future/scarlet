import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { main, parseArgs, withStandaloneTools } from "./cli.js";
import { createDesktopSessionClient, defaultScarletDataDir, DesktopSessionMissingError, readDesktopSession } from "./desktop-session.js";

describe("parseArgs", () => {
  const required = ["--server", "http://localhost:4000", "--project", "prj_1"];

  it("reads flags given as two arguments or as --flag=value", () => {
    expect(parseArgs(["--server", "http://localhost:4000", "--project=prj_1", "--task", "task_9",
      "--agent=codex", "--model", "gpt", "--workdir=/tmp/run"], { SCARLET_TOKEN: "abc" })).toEqual({
      server: "http://localhost:4000", token: "abc", project: "prj_1", task: "task_9", agent: "codex", model: "gpt", workDir: "/tmp/run" });
  });

  it("keeps everything after the first = of an inline value", () => {
    // Base64 padding and a URL's own query both carry more equals signs.
    const opts = parseArgs(["--server=http://localhost:4000/?a=b", "--project=prj_1"], { SCARLET_TOKEN: "dGVzdA==" });
    expect(opts.token).toBe("dGVzdA==");
    expect(opts.server).toBe("http://localhost:4000/?a=b");
    expect(parseArgs([...required, "--model="], {}).model).toBe("");
  });

  it("falls back to the environment, and a flag wins over it", () => {
    const env = { SCARLET_SERVER: "http://engine:4000", SCARLET_TOKEN: "env-token", SCARLET_PROJECT: "prj_env", SCARLET_TASK: "task_env",
      SCARLET_AGENT: "gemini", SCARLET_MODEL: "pro", SCARLET_WORKDIR: "/work", SCARLET_DATA: "/data-env" };
    expect(parseArgs([], env)).toEqual({ server: "http://engine:4000", token: "env-token", dataDir: "/data-env", project: "prj_env", task: "task_env",
      agent: "gemini", model: "pro", workDir: "/work" });
    expect(parseArgs(["--project", "prj_flag", "--workDir", "/elsewhere", "--data", "/data-flag"], env))
      .toMatchObject({ project: "prj_flag", workDir: "/elsewhere", dataDir: "/data-flag", token: "env-token" });
  });

  it("rejects workspace tokens on the command line before using them", () => {
    for (const args of [["--token", "fixture"], ["--token=fixture"]]) {
      expect(() => parseArgs([...required, ...args], {})).toThrow("--token-file");
    }
  });

  it("allows omitting server and project for standalone MCP sessions, while keeping them required for tasks", () => {
    expect(parseArgs([], {})).toEqual({
      server: undefined, token: undefined, project: undefined, task: undefined, agent: undefined, model: undefined, workDir: undefined,
    });
    expect(parseArgs(["--server", "http://localhost:4000"], {})).toMatchObject({
      server: "http://localhost:4000", project: undefined, task: undefined,
    });
    expect(parseArgs(["--server", "http://localhost:4000", "--project", "latest"], {})).toMatchObject({
      server: "http://localhost:4000", project: "latest",
    });
    expect(parseArgs(["--project", "prj_1"], {})).toMatchObject({
      server: undefined, project: "prj_1",
    });
    expect(() => parseArgs(["--token-file", "/tmp/tok"], {})).toThrow("missing --server (or SCARLET_SERVER)");
    expect(() => parseArgs(["--task", "tsk_1", "--project", "prj_1"], {})).toThrow("missing --server (or SCARLET_SERVER)");
    expect(() => parseArgs(["--task", "tsk_1", "--server", "http://localhost:4000"], {})).toThrow("missing --project (or SCARLET_PROJECT)");
    expect(() => parseArgs(["--task", "tsk_1", "--server", "http://localhost:4000", "--project", "latest"], {}))
      .toThrow("missing --project (or SCARLET_PROJECT)");
  });

  it("treats a flag with no value as set, and never takes the next flag as its value", () => {
    // --task is followed by another flag, so it has no value of its own.
    const opts = parseArgs([...required, "--task", "--agent", "claude"], {});
    expect(opts.task).toBe("true");
    expect(opts.agent).toBe("claude");
    // Arguments that are not flags are ignored.
    expect(parseArgs(["stray", ...required], {})).toMatchObject({ server: "http://localhost:4000", project: "prj_1" });
  });
});

describe("desktop session discovery", () => {
  const temps: string[] = [];
  const mktemp = () => {
    const dir = mkdtempSync(join(tmpdir(), "scarlet-mcp-desktop-"));
    temps.push(dir);
    return dir;
  };
  afterEach(() => {
    for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("resolves Scarlet's default data directory per platform and env overrides", () => {
    expect(defaultScarletDataDir({ SCARLET_DATA: "/custom/data" }, "darwin", "/Users/ed")).toBe(resolve("/custom/data"));
    expect(defaultScarletDataDir({ SCARLET_APP_SUPPORT: "/custom/app" }, "darwin", "/Users/ed")).toBe(join("/custom/app", "data"));
    expect(defaultScarletDataDir({}, "darwin", "/Users/ed")).toBe(join("/Users/ed", "Library", "Application Support", "com.forwardfuture.scarlet", "data"));
    expect(defaultScarletDataDir({ APPDATA: "C:\\Users\\ed\\AppData\\Roaming" }, "win32", "C:\\Users\\ed"))
      .toBe(join("C:\\Users\\ed\\AppData\\Roaming", "com.forwardfuture.scarlet", "data"));
    expect(defaultScarletDataDir({}, "win32", "C:\\Users\\ed"))
      .toBe(join("C:\\Users\\ed", "AppData", "Roaming", "com.forwardfuture.scarlet", "data"));
    expect(defaultScarletDataDir({ XDG_DATA_HOME: "/home/ed/.data" }, "linux", "/home/ed"))
      .toBe(join("/home/ed/.data", "com.forwardfuture.scarlet", "data"));
  });

  /** The app's settings file in a made-up home, where each system keeps it. */
  const settings = { darwin: ["Library", "Application Support"], win32: ["AppData", "Roaming"], linux: [".config"] };
  const saveSettings = (folder: string, text: string) => {
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "desktop.json"), text);
  };

  it.each(["darwin", "win32", "linux"] as const)("finds a library moved in Settings on %s", platform => {
    const home = mktemp(), moved = join(home, "Big Drive", "Scarlet");
    // The app takes a byte order mark and stray spaces.
    saveSettings(join(home, ...settings[platform], "com.forwardfuture.scarlet"), "\uFEFF" + JSON.stringify({ models: {}, dataDir: ` ${moved} ` }));
    expect(defaultScarletDataDir({}, platform, home)).toBe(moved);
    expect(defaultScarletDataDir({ SCARLET_DATA: "/custom/data" }, platform, home)).toBe(resolve("/custom/data"));
  });

  it.each(["{}", '{"dataDir":" "}', '{"dataDir":"Scarlet"}', '{"dataDir":null}', "null", "not json"])("keeps to the usual folder when Settings names no other: %s", text => {
    const home = mktemp(), folder = join(home, "Library", "Application Support", "com.forwardfuture.scarlet");
    saveSettings(folder, text);
    expect(defaultScarletDataDir({}, "darwin", home)).toBe(join(folder, "data"));
  });

  it("validates desktop-session.json contents and private file permissions", () => {
    const dir = mktemp();
    const token = "sct_" + "a".repeat(64);
    expect(() => readDesktopSession(dir)).toThrow(DesktopSessionMissingError);

    const file = join(dir, "desktop-session.json");
    writeFileSync(file, JSON.stringify({ port: 43210, token }), { mode: 0o600 });
    expect(readDesktopSession(dir)).toEqual({ port: 43210, url: "http://127.0.0.1:43210", token });

    writeFileSync(file, JSON.stringify({ port: 0, token }), { mode: 0o600 });
    expect(() => readDesktopSession(dir)).toThrow("Invalid Scarlet desktop session");

    writeFileSync(file, JSON.stringify({ port: 43210, token: "bad" }), { mode: 0o600 });
    expect(() => readDesktopSession(dir)).toThrow("Invalid Scarlet desktop session");

    if (process.platform !== "win32") {
      writeFileSync(file, JSON.stringify({ port: 43210, token }), { mode: 0o600 });
      chmodSync(file, 0o644);
      expect(() => readDesktopSession(dir)).toThrow("Invalid private Scarlet desktop session file");

      const target = join(dir, "real-session.json");
      writeFileSync(target, JSON.stringify({ port: 43210, token }), { mode: 0o600 });
      rmSync(file);
      symlinkSync(target, file);
      expect(() => readDesktopSession(dir)).toThrow();
    }
  });

  it("uses the desktop session for a standalone Google Photos picker and never repeats a lost start", async () => {
    const dir = mktemp();
    const token = "sct_" + "a".repeat(64);
    const save = (port: number) => writeFileSync(join(dir, "desktop-session.json"), JSON.stringify({ port, token }), { mode: 0o600 });
    save(43210);
    const sessionId = "a46bb7c9-6ba9-403a-b383-08d1a8ffbea4";
    const send = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ sessionId, pickerUri: "https://photos.google.com/picker/selected", pollAfterMs: 1000 }))
      .mockResolvedValueOnce(Response.json({ state: "done", mediaIds: ["m1"] }))
      .mockImplementationOnce(async () => {
        save(43211);
        throw new Error("Lost response");
      });
    const desktop = createDesktopSessionClient(dir, send);
    await withStandaloneTools(desktop.client, "clip", async client => {
      const start = () => client.callTool({ name: "google_photos_picker", arguments: {} });
      expect((await start()).isError).toBeFalsy();
      expect((await client.callTool({ name: "google_photos_wait", arguments: { sessionId } })).isError).toBeFalsy();
      const lost = await start();
      expect(lost.isError).toBe(true);
      expect(JSON.stringify(lost.content)).toContain("Check Media");
    });
    const base = "http://127.0.0.1:43210/api/projects/clip/google-photos/picker";
    expect(send.mock.calls.map(([url, init]) => [String(url), init?.method])).toEqual([
      [base, "POST"], [`${base}/${sessionId}`, "GET"], [base, "POST"],
    ]);
    for (const [, init] of send.mock.calls) expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${token}`);
  });

  it("does not repeat a paid narration request after a lost response and engine restart", async () => {
    const dir = mktemp();
    const save = (port: number) => writeFileSync(join(dir, "desktop-session.json"),
      JSON.stringify({ port, token: "sct_" + "a".repeat(64) }), { mode: 0o600 });
    save(43210);
    const send = vi.fn(async () => {
      save(43211);
      throw new Error("Lost response");
    });
    const desktop = createDesktopSessionClient(dir, send);
    await expect(desktop.client.post("/projects/clip/narration/generate", {})).rejects.toThrow("Check Media");
    expect(send).toHaveBeenCalledOnce();
  });

  it("says a call ran out of its own time when Scarlet is slow, and keeps the session", async () => {
    const dir = mktemp();
    // It takes every request and answers none.
    const slow = createServer(() => {});
    await new Promise<void>(resolve => slow.listen(0, "127.0.0.1", resolve));
    const port = (slow.address() as AddressInfo).port;
    writeFileSync(join(dir, "desktop-session.json"), JSON.stringify({ port, token: "sct_" + "a".repeat(64) }), { mode: 0o600 });
    const desktop = createDesktopSessionClient(dir);
    try {
      await expect(desktop.client.request("GET", "/settings", undefined, { signal: AbortSignal.timeout(100) })).rejects.toMatchObject({ name: "TimeoutError" });
      expect(desktop.current()?.port).toBe(port);
    } finally {
      slow.closeAllConnections();
      await new Promise<void>(resolve => slow.close(() => resolve()));
    }
  });

  it("reconnects automatically when Scarlet desktop restarts on a new port and token", async () => {
    const dir = mktemp();
    const token1 = "sct_" + "1".repeat(64);
    const token2 = "sct_" + "2".repeat(64);

    const startEngine = async (expectedToken: string, tag: string) => {
      const srv = createServer((req, res) => {
        if (req.headers.authorization !== `Bearer ${expectedToken}`) {
          res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: { code: "unauthorized", message: "invalid token" } }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ settings: { tag } }));
      });
      await new Promise<void>(resolve => srv.listen(0, "127.0.0.1", resolve));
      const port = (srv.address() as AddressInfo).port;
      return { port, close: () => new Promise<void>((resolve, reject) => srv.close(e => (e ? reject(e) : resolve()))) };
    };

    const first = await startEngine(token1, "first");
    const second = await startEngine(token2, "second");
    try {
      const writeSession = (port: number, token: string) =>
        writeFileSync(join(dir, "desktop-session.json"), JSON.stringify({ port, token }), { mode: 0o600 });

      writeSession(first.port, token1);
      const desktop = createDesktopSessionClient(dir);
      expect(await desktop.client.settings()).toEqual({ settings: { tag: "first" } });

      // Simulate desktop restart: first engine stops, second writes a new port + token.
      await first.close();
      writeSession(second.port, token2);
      expect(await desktop.client.settings()).toEqual({ settings: { tag: "second" } });
      expect(desktop.current()?.port).toBe(second.port);

      // Simulate token rotation (401 on stale token, fresh session on disk).
      const third = await startEngine("sct_" + "3".repeat(64), "third");
      try {
        const staleToken = "sct_" + "9".repeat(64);
        writeSession(second.port, staleToken);
        desktop.refresh();
        writeSession(third.port, "sct_" + "3".repeat(64));
        expect(await desktop.client.settings()).toEqual({ settings: { tag: "third" } });
      } finally {
        await third.close();
      }
    } finally {
      await first.close().catch(() => {});
      await second.close().catch(() => {});
    }
  });
});

describe("main", () => {
  it("delivers audio from the active assignment without a separate launch override", async () => {
    const task = { id: "task", projectId: "project", kind: "listen_check", state: "running", startedAt: "2026-11-01T00:00:00.000Z",
      agent: "codex", inputModalities: ["text", "audio"], context: { listenCheck: { mediaId: "mic", from: 0, to: 1, question: "What plays?" } } };
    const wav = Buffer.from("fixture").toString("base64");
    const fetched = vi.spyOn(globalThis, "fetch").mockImplementation(async input => {
      const url = String(input);
      if (url.endsWith("/settings")) return Response.json({ settings: {} });
      if (url.endsWith("/source-audio")) return Response.json({ wav });
      return Response.json({ task, events: [], checksTaskAttempts: true });
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "1" });
    vi.stubEnv("SCARLET_TASK_STARTED_AT", task.startedAt);
    vi.stubEnv("SCARLET_AGENT_CAPS", undefined);
    try {
      await main(["--server", "http://localhost:4000", "--project", task.projectId, "--task", task.id, "--agent", task.agent], serverTransport);
      await client.connect(clientTransport);
      const result = await client.callTool({ name: "source_audio", arguments: { mediaId: "mic", from: 0, to: 1 } });
      expect(result.content).toContainEqual({ type: "audio", mimeType: "audio/wav", data: wav });
    } finally {
      await client.close();
      fetched.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it("puts down the ready file once its agent asks for the tools, and takes it up when the agent hangs up", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scarlet-ready-")), file = join(dir, "ready");
    const task = { id: "task", projectId: "project", kind: "edit", state: "running", startedAt: "2026-11-01T00:00:00.000Z", agent: "gemini", context: {} };
    const fetched = vi.spyOn(globalThis, "fetch").mockImplementation(async input =>
      Response.json(String(input).endsWith("/settings") ? { settings: {} } : { task, events: [], checksTaskAttempts: true }));
    vi.stubEnv("SCARLET_TASK_STARTED_AT", task.startedAt);
    vi.stubEnv("SCARLET_READY_FILE", file);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "1" });
    try {
      await main(["--server", "http://localhost:4000", "--project", task.projectId, "--task", task.id, "--agent", task.agent], serverTransport);
      await client.connect(clientTransport);
      expect(existsSync(file)).toBe(false);
      expect((await client.listTools()).tools.length).toBeGreaterThan(0);
      expect(existsSync(file)).toBe(true);
      await client.close();
      expect(existsSync(file)).toBe(false);
    } finally {
      await client.close();
      fetched.mockRestore();
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("requires the engine to fence task writes and preserves the original launch claim on reconnect", async () => {
    const active = { id: "task", projectId: "project", state: "running", startedAt: "2026-11-01T00:00:00.000Z" };
    let current = false;
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async input => Response.json(String(input).endsWith("/settings")
      ? { settings: {} } : { task: active, checksTaskAttempts: current }));
    vi.stubEnv("SCARLET_TASK_STARTED_AT", "2026-10-31T00:00:00.000Z");
    try {
      const args = ["--server", "http://localhost:4000", "--project", "project", "--task", "task"];
      await expect(main(args)).rejects.toThrow("Update the Scarlet engine");
      current = true;
      await expect(main(args)).rejects.toThrow("no longer active");
    } finally { fetch.mockRestore(); vi.unstubAllEnvs(); }
  });
  it("prints usage to stderr for --help and connects to nothing", async () => {
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
    const fetched = vi.spyOn(globalThis, "fetch");
    try {
      // --help wins even when the required flags are missing.
      await main(["--help"]);
      await main(["--server", "http://127.0.0.1:1", "-h"]);
      expect(stderr.mock.calls.map(args => args.join(" "))).toEqual(Array(2).fill(
        "usage: scarlet-mcp [--server URL] [--token-file PATH] [--project ID|latest] [--data DIR] [--task ID] [--agent claude|codex|gemini|opencode] [--model M] [--workdir DIR]"));
      expect(fetched).not.toHaveBeenCalled();
    } finally {
      stderr.mockRestore();
      fetched.mockRestore();
    }
  });

  it("stops before any request when a task session does not name a project", async () => {
    const fetched = vi.spyOn(globalThis, "fetch");
    const env = { server: process.env.SCARLET_SERVER, project: process.env.SCARLET_PROJECT, task: process.env.SCARLET_TASK };
    delete process.env.SCARLET_SERVER;
    delete process.env.SCARLET_PROJECT;
    delete process.env.SCARLET_TASK;
    try {
      await expect(main(["--server", "http://127.0.0.1:1", "--task", "tsk_1"])).rejects.toThrow("missing --project (or SCARLET_PROJECT)");
      expect(fetched).not.toHaveBeenCalled();
    } finally {
      fetched.mockRestore();
      if (env.server !== undefined) process.env.SCARLET_SERVER = env.server;
      if (env.project !== undefined) process.env.SCARLET_PROJECT = env.project;
      if (env.task !== undefined) process.env.SCARLET_TASK = env.task;
    }
  });

  it("follows a library moved in Settings while an outside app stays open, and doesn't name its folder to a model", async () => {
    const app = mkdtempSync(join(tmpdir(), "scarlet-mcp-moved-")), usual = join(app, "data"), moved = join(app, "Big Drive");
    for (const dir of [usual, moved]) mkdirSync(dir);
    for (const name of ["SERVER", "PROJECT", "TASK", "TOKEN", "DATA"]) vi.stubEnv(`SCARLET_${name}`, undefined);
    vi.stubEnv("SCARLET_APP_SUPPORT", app);
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
    const session = (dir: string) => join(dir, "desktop-session.json");
    /** Open Scarlet on a library, on a port of its own, and return what closes it. */
    const open = async (dir: string) => {
      const engine = createServer((req, res) => res.writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify(req.url?.startsWith("/api/projects") ? { projects: [] } : { settings: {} })));
      await new Promise<void>(resolve => engine.listen(0, "127.0.0.1", resolve));
      writeFileSync(session(dir), JSON.stringify({ port: (engine.address() as AddressInfo).port, token: "sct_" + "d".repeat(64) }), { mode: 0o600 });
      return async () => {
        await new Promise<void>(resolve => engine.close(() => resolve()));
        rmSync(session(dir));
      };
    };
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "moved-test", version: "1.0.0" });
    const list = async () => {
      const { content, isError } = await client.callTool({ name: "project_list", arguments: {} });
      return { isError: !!isError, said: (content as Array<{ text: string }>)[0]!.text };
    };
    const connects = async () => {
      const { isError, said } = await list();
      expect(isError, said).toBe(false);
    };
    try {
      await main([], serverTransport);
      await client.connect(clientTransport);
      expect(await list()).toEqual({ isError: true,
        said: `DesktopSessionMissingError: Scarlet desktop is not running (no session file at ${session(usual)}). Open Scarlet or pass --server URL.` });
      let close = await open(usual);
      await connects();

      await close();
      writeFileSync(join(app, "desktop.json"), JSON.stringify({ dataDir: moved }));
      close = await open(moved);
      await connects();

      await close();
      const closed = await list();
      expect(closed).toMatchObject({ isError: true, said: expect.stringContaining("Scarlet desktop is not running") });
      expect(closed.said).not.toContain("Big Drive");
      if (process.platform !== "win32") {
        // The system's own words for a file it won't open name the folder too.
        symlinkSync(join(moved, "elsewhere"), session(moved));
        const refused = await list();
        expect(refused).toMatchObject({ isError: true, said: expect.stringContaining("ELOOP") });
        expect(refused.said).not.toContain("Big Drive");
      }
    } finally {
      await client.close().catch(() => {});
      rmSync(app, { recursive: true, force: true });
      stderr.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it("connects to Scarlet desktop via --data with no --server/--project, waits until desktop opens, and tracks the latest project", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scarlet-mcp-main-e2e-"));
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
    const saved = {
      server: process.env.SCARLET_SERVER,
      project: process.env.SCARLET_PROJECT,
      task: process.env.SCARLET_TASK,
      token: process.env.SCARLET_TOKEN,
      data: process.env.SCARLET_DATA,
    };
    delete process.env.SCARLET_SERVER;
    delete process.env.SCARLET_PROJECT;
    delete process.env.SCARLET_TASK;
    delete process.env.SCARLET_TOKEN;
    delete process.env.SCARLET_DATA;

    const token = "sct_" + "d".repeat(64);
    const projects: Array<{ id: string; name: string; updatedAt: string; createdAt: string; head: string | null; mediaCount: number; duration: number }> = [
      { id: "prj_old", name: "Old Cut", updatedAt: "2026-11-20T10:00:00.000Z", createdAt: "2026-11-20T10:00:00.000Z", head: "v1", mediaCount: 1, duration: 10 },
      { id: "prj_cur", name: "Current Cut", updatedAt: "2026-11-25T10:00:00.000Z", createdAt: "2026-11-25T10:00:00.000Z", head: "v1", mediaCount: 1, duration: 20 },
    ];
    const httpServer = createServer((req, res) => {
      if (req.headers.authorization !== `Bearer ${token}`) {
        res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: { code: "unauthorized", message: "invalid token" } }));
        return;
      }
      const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      const send = (body: unknown, status = 200) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
      if (path === "/api/settings") return send({ settings: {} });
      if (path === "/api/projects") return send({ projects });
      const projectMatch = path.match(/^\/api\/projects\/([^/]+)$/);
      if (projectMatch) {
        const p = projects.find(row => row.id === projectMatch[1]);
        if (!p) return send({ error: { code: "not_found", message: "not found" } }, 404);
        return send({
          project: { id: p.id, name: p.name, head: p.head, createdAt: p.createdAt, updatedAt: p.updatedAt, media: [], settings: { fps: 30, width: 1920, height: 1080, aspect: "16:9", background: "#000000" } },
          timeline: { id: `tl_${p.id}`, version: p.head ?? "v1", tracks: [], markers: [], fps: 30, width: 1920, height: 1080 },
        });
      }
      if (path.endsWith("/notes")) return send({ notes: [] });
      if (path.endsWith("/changes")) return send({ changes: [] });
      if (path === "/api/style-guides/active") return send({ styleGuide: null, source: "none" });
      return send({ error: { code: "not_found", message: `no route for ${path}` } }, 404);
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "e2e-test", version: "1.0.0" });
    try {
      // Start scarlet-mcp BEFORE Scarlet desktop has written desktop-session.json.
      await main(["--data", dir], serverTransport);
      await client.connect(clientTransport);

      const beforeOpen = await client.callTool({ name: "project_get", arguments: {} });
      expect(beforeOpen.isError).toBe(true);
      expect((beforeOpen.content as Array<{ text: string }>)[0]!.text).toContain("Scarlet desktop is not running");

      // Now Scarlet desktop opens and publishes desktop-session.json.
      await new Promise<void>(resolve => httpServer.listen(0, "127.0.0.1", resolve));
      const port = (httpServer.address() as AddressInfo).port;
      writeFileSync(join(dir, "desktop-session.json"), JSON.stringify({ port, token }), { mode: 0o600 });

      const first = JSON.parse(((await client.callTool({ name: "project_get", arguments: {} })).content as Array<{ text: string }>)[0]!.text);
      expect(first.id).toBe("prj_cur");

      // User creates a brand-new project in Scarlet while Antigravity keeps this MCP process open.
      projects.push({ id: "prj_latest", name: "Latest Cut", updatedAt: "2026-11-28T10:00:00.000Z", createdAt: "2026-11-28T10:00:00.000Z", head: "v1", mediaCount: 0, duration: 0 });
      const second = JSON.parse(((await client.callTool({ name: "project_get", arguments: {} })).content as Array<{ text: string }>)[0]!.text);
      expect(second.id).toBe("prj_latest");
      expect(second.switchedFrom).toMatchObject({ id: "prj_cur" });

      // User explicitly switches back to an older project.
      const switched = JSON.parse(((await client.callTool({ name: "project_select", arguments: { projectId: "Old Cut" } })).content as Array<{ text: string }>)[0]!.text);
      expect(switched.id).toBe("prj_old");
      expect(switched.followLatest).toBe(false);
    } finally {
      await client.close().catch(() => {});
      await new Promise<void>(resolve => httpServer.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
      stderr.mockRestore();
      if (saved.server !== undefined) process.env.SCARLET_SERVER = saved.server;
      if (saved.project !== undefined) process.env.SCARLET_PROJECT = saved.project;
      if (saved.task !== undefined) process.env.SCARLET_TASK = saved.task;
      if (saved.token !== undefined) process.env.SCARLET_TOKEN = saved.token;
      if (saved.data !== undefined) process.env.SCARLET_DATA = saved.data;
    }
  });
});
