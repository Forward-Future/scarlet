import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createApp, type ScarletApp } from "./app.js";
import { accessToken } from "./auth.js";
import { parseEngineCliArgs, runEngineCli } from "./engineCli.js";
import { ffmpeg } from "./render/ffmpeg.js";

let root: string, data: string, inbox: string, app: ScarletApp | undefined;
const output: string[] = [];
beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "scarlet-engine-cli-")));
  data = join(root, "library");
  inbox = join(root, "inbox");
  mkdirSync(inbox);
  for (const name of ["SCARLET_SERVER", "SCARLET_PORT", "SCARLET_DATA", "SCARLET_TOKEN_FILE"]) vi.stubEnv(name, undefined);
  vi.spyOn(console, "log").mockImplementation(line => { output.push(line); });
});
afterEach(async () => {
  await app?.ctx.close();
  app = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function start() {
  const engine = app = createApp({ dataDir: data, env: {}, headless: { importDir: inbox }, log: () => {} });
  engine.ctx.repos.settings.update({ transcription: { provider: "none" } });
  const token = accessToken(engine.ctx);
  vi.stubGlobal("fetch", async (input: string, init: RequestInit) => {
    expect(new URL(input).origin).toBe("http://127.0.0.1:4000");
    expect(new Headers(init.headers).get("Authorization")).toBe(`Bearer ${token}`);
    expect(init.redirect).toBe("error");
    return engine.app.request(input, init);
  });
  return engine;
}

async function run(...argv: string[]) {
  output.length = 0;
  await runEngineCli(["--data", data, ...argv]);
  expect(output).toHaveLength(1);
  expect(output[0]).not.toContain("sct_");
  return JSON.parse(output[0]!);
}

it("lists names and shows just one standalone schema without reading a token or contacting the engine", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const { tools } = await run("tools");
  expect(tools).toContain("timeline_propose");
  expect(tools).toContain("media_import");
  expect(tools).not.toContain("media_find");
  expect(tools.every((name: unknown) => typeof name === "string")).toBe(true);
  const info = await run("tool", "media_import", "--help");
  expect(info).toMatchObject({ name: "media_import", inputSchema: { properties: { paths: { type: "array" } } } });
  await expect(run("tool", "not_a_tool", "--help")).rejects.toThrow("Unknown tool");
  expect(fetch).not.toHaveBeenCalled();
});

it("refuses ambiguous commands, project selection and unsafe server addresses before opening a token file", async () => {
  for (const args of [
    ["creat", "News"], ["create", "One", "Two"], ["projects", "extra"], ["import"], ["tool"], ["tool", "project_get", "--json"],
    ["projects", "--token", "bad"], ["create", "Name", "--project", "other"], ["status", "--project="],
    ["status", "--project", "latest"], ["status", "--project=.."], ["status", "--project=a", "--project=b"],
    ["status", "--json", "{}"], ["status", "--token-file=path", "--data=dir"],
  ]) expect(() => parseEngineCliArgs(args, {})).toThrow();
  for (const address of ["http://example.com", "https://example.com", "http://127.0.0.1@remote.test", "http://u@127.0.0.1",
    "http://localhost/path", "http://localhost?token=no", "file:///tmp"]) {
    expect(() => parseEngineCliArgs(["--server", address, "status"], {})).toThrow();
  }
  expect(parseEngineCliArgs(["--server=http://localhost:8123", "projects"], { SCARLET_DATA: data }))
    .toMatchObject({ server: "http://127.0.0.1:8123", tokenFile: join(data, "access-token") });
  expect(parseEngineCliArgs(["projects"], { SCARLET_PORT: "9123", SCARLET_TOKEN_FILE: "/token" }))
    .toMatchObject({ server: "http://127.0.0.1:9123", tokenFile: "/token" });
  vi.stubEnv("SCARLET_PROJECT", "prj_different");
  await expect(run("import", "/video.mov")).rejects.toThrow("--project");
  await expect(run("tool", "timeline_propose", "--json={}")).rejects.toThrow("--project");
  for (const value of ["[]", "null", "{", "true"]) {
    await expect(run("tool", "project_get", "--json", value)).rejects.toThrow("JSON object");
  }
});

it("authenticates even with no projects, pins changes, and leaves whole-video exports out of MCP", async () => {
  start();
  expect(await run("status")).toEqual({ ok: true, projectCount: 0 });
  expect((await run("projects")).projects).toEqual([]);
  const { project } = await run("create", "Interview");
  const { project: other } = await run("create", "Other");
  expect((await run("projects")).projects).toHaveLength(2);
  const id = project.id;
  expect((await run("tool", "project_get", "--project", id)).id).toBe(id);
  expect(await run("status", "--project", id)).toMatchObject({ workspace: {}, renders: { recentRenders: [] } });
  const changed = await run("--project", id, "tool", "media_manage", "--json", '{"action":"pause_processing"}');
  expect(changed.mediaPaused).toBe(true);
  expect(app!.ctx.repos.projects.header(id)?.mediaPaused).toBe(true);
  expect(app!.ctx.repos.projects.header(other.id)?.mediaPaused).not.toBe(true);
  await expect(run("tool", "render_request", "--json", '{"kind":"full"}', "--project", id)).rejects.toThrow(/whole video/i);
  await expect(run("tool", "project_get", "--project", "prj_missing")).rejects.toThrow(/not found/i);
  await expect(run("tool", "media_manage", "--json", '{"action":"wrong"}', "--project", id)).rejects.toThrow(/action/);
});

it("imports an approved recording through the engine and fails the command on a refused path", async () => {
  start();
  const path = join(inbox, "First take.wav");
  await ffmpeg(["-f", "lavfi", "-i", "sine=d=0.3", "-y", path]);
  const { project } = await run("create", "Takes");
  const args = ["--project", project.id, "import"];
  const result = await run(...args, path);
  expect(result).toMatchObject({ projectId: project.id, media: [{ mediaId: expect.any(String), name: "First take.wav", status: "ready" }] });
  await expect(run(...args, join(root, "private.wav"))).rejects.toThrow(/folder|outside/i);
  await expect(run(...args, `${inbox}/../inbox/First take.wav`)).rejects.toThrow();
  await expect(run(...args, "file:///private.wav")).rejects.toThrow(/absolute local path/);
  expect(app!.ctx.repos.projects.listMedia(project.id)).toHaveLength(1);
});

it("sends web imports to the existing engine downloader, then waits for the returned media ID", async () => {
  mkdirSync(data);
  writeFileSync(join(data, "access-token"), "private", { mode: 0o600 });
  const address = "https://example.com/movie.mp4";
  const paths: string[] = [];
  vi.stubGlobal("fetch", async (input: string, init: RequestInit) => {
    const url = new URL(input);
    expect(url.origin).toBe("http://127.0.0.1:4000");
    paths.push(url.pathname);
    if (url.pathname === "/api/projects/p") return Response.json({ project: { id: "p" } });
    if (url.pathname === "/api/projects/p/media/import") {
      expect(JSON.parse(String(init.body))).toEqual({ url: address });
      return Response.json({ media: { id: "take" } });
    }
    if (url.pathname === "/api/projects/p/media") {
      expect(url.searchParams.get("mediaId")).toBe("take");
      return Response.json({ media: [{ id: "take", name: "movie.mp4", status: "ready" }], transcriptions: {} });
    }
    return Response.json({ error: { code: "not_found", message: "Unexpected request" } }, { status: 404 });
  });
  expect(await run("import", address, "--project=p")).toMatchObject({ media: [{ mediaId: "take", status: "ready" }] });
  expect(paths).toContain("/api/projects/p/media/import");
});

it("requires one explicit project and output for an export, except when asking for help", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  vi.stubEnv("SCARLET_PROJECT", "prj_unrelated");
  for (const args of [
    ["export"], ["export", "--out=Movie.mp4"], ["export", "--project=p"],
    ["export", "--project=latest", "--out=Movie.mp4"], ["export", "--project=p", "--out= "],
    ["export", "--project=p", "--out=a.mp4", "--out=b.mp4"], ["export", "--project=p", "--out=a.mp4", "b.mp4"],
    ["export", "--project=p", "--mix=main"], ["export", "--project=p", "--name={mix}"], ["export", "--mix=main", "--name={mix}"],
    ["export", "--project=p", "--mix=main", "--all-mixes", "--name={mix}"], ["export", "--project=p", "--mix=main", "--name={mix}", "--out=a.mp4"],
    ["export", "--project=p", "--mix= ", "--name={mix}"], ["status", "--project=p", "--all-mixes"],
    ["status", "--project=p", "--out=Movie.mp4"], ["tool", "render_request", "--project=p", "--out=Movie.mp4"],
  ]) expect(() => parseEngineCliArgs(args)).toThrow();
  output.length = 0;
  await runEngineCli(["export", "--help"]);
  expect(output).toEqual([expect.stringContaining("export --project ID --out")]);
  expect(fetch).not.toHaveBeenCalled();
});

it("reports the engine's refusal when the operator has not enabled exports", async () => {
  start();
  const { project } = await run("create", "Private");
  await expect(run("export", "--project", project.id, "--out", "Private.mp4")).rejects.toThrow("--export-dir");
  expect(output).toEqual([]);
});

it("prints one matching export receipt after the engine's progress whitespace", async () => {
  mkdirSync(data);
  writeFileSync(join(data, "access-token"), "private", { mode: 0o600 });
  const receipt = { projectId: "prj_film", version: "v1", renderId: "rnd_1", out: "Final cut.mp4" };
  const fetch = vi.fn(async (input: string, init: RequestInit) => {
    expect(input).toBe("http://127.0.0.1:4000/api/projects/prj_film/headless-export");
    expect(new Headers(init.headers).get("Authorization")).toBe("Bearer private");
    expect(init).toMatchObject({ method: "POST", redirect: "error" });
    expect(JSON.parse(String(init.body))).toEqual({ out: receipt.out });
    return new Response("   " + JSON.stringify(receipt), { headers: { "Content-Type": "application/json" } });
  });
  vi.stubGlobal("fetch", fetch);
  expect(await run("--project=prj_film", "export", "--out", receipt.out)).toEqual(receipt);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("saves several mixes in one request, prints what was saved and fails when any mix did", async () => {
  mkdirSync(data);
  writeFileSync(join(data, "access-token"), "private", { mode: 0o600 });
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const saved = { mix: "main", out: "main.mp4", version: "v1", renderId: "rnd_1" }, failed = { mix: "9:16", out: "9 16.mp4", error: { message: "That output file already exists." } };
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const before = process.exitCode;
  try {
    fetch.mockResolvedValueOnce(Response.json({ projectId: "p", files: [saved] }));
    expect(await run("export", "--project=p", "--all-mixes", "--name={mix}")).toEqual({ projectId: "p", files: [saved] });
    expect(JSON.parse(fetch.mock.calls[0]![1].body)).toEqual({ mixes: "all", name: "{mix}" });
    expect(process.exitCode).toBe(before);
    fetch.mockResolvedValueOnce(Response.json({ projectId: "p", files: [saved, failed] }));
    expect(await run("export", "--project=p", "--mix=main", "--mix=9:16", "--name={mix}")).toEqual({ projectId: "p", files: [saved, failed] });
    expect(JSON.parse(fetch.mock.calls[1]![1].body)).toEqual({ mixes: ["main", "9:16"], name: "{mix}" });
    expect(process.exitCode).toBe(1);
    expect(errors).toHaveBeenCalledWith("[scarlet-engine cli] 1 of 2 mixes were not exported.");
  } finally { process.exitCode = before; }
  for (const body of ["null", "{}", '{"projectId":"p","files":[]}', '{"projectId":"other","files":[{"renderId":"r"}]}', '{"projectId":"p","files":[{"mix":"main"}]}']) {
    fetch.mockResolvedValueOnce(new Response(body, { headers: { "Content-Type": "application/json" } }));
    await expect(run("export", "--project=p", "--mix=main", "--name={mix}")).rejects.toThrow(/not confirmed/i);
  }
});

it("does not print or retry a failed, truncated or mismatched export receipt even on HTTP 200", async () => {
  mkdirSync(data);
  writeFileSync(join(data, "access-token"), "private", { mode: 0o600 });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const receipt = { projectId: "p", version: "v1", renderId: "rnd_1", out: "Movie.mp4" };
  const invalid = [
    "  ", '  {"projectId":"p"', "null", "{}",
    ...[{ projectId: "different" }, { out: "Other.mp4" }, { version: undefined }, { renderId: undefined },
      { version: {} }, { renderId: 1 }, { version: " " }, { renderId: " " }].map(change => JSON.stringify({ ...receipt, ...change })),
  ];
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({ error: { message: "The export was interrupted." } }));
  vi.stubGlobal("fetch", fetch);
  const save = () => run("export", "--out=Movie.mp4", "--project=p");
  await expect(save()).rejects.toThrow("The export was interrupted.");
  expect(output).toEqual([]);
  for (const body of invalid) {
    fetch.mockResolvedValueOnce(new Response(body, { headers: { "Content-Type": "application/json" } }));
    await expect(save()).rejects.toThrow(/not confirmed/i);
    expect(output).toEqual([]);
  }
  expect(fetch).toHaveBeenCalledTimes(1 + invalid.length);
});
