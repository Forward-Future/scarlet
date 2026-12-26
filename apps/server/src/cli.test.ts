import type { Stats } from "node:fs";
import * as fs from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ScarletClient } from "@scarlet/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Paths } from "./paths.js";
import { SCARLET_VERSION } from "./telemetry/config.js";

// The engine's sub-commands hand over to workers that take over the process. Each is replaced by one that only records
// the call. The two the serving engine also uses are replaced only in the tests that start them.
const workers = vi.hoisted(() => ({
  spots: vi.fn(),
  runSpeakerWorker: vi.fn(),
  serveAudioWorker: vi.fn(),
  discoverModels: vi.fn(),
  mcp: vi.fn(),
  cli: vi.fn(),
  stdin: undefined as Partial<Stats> | Error | undefined,
}));
vi.mock("./services/spotWorker.mjs", () => { workers.spots(); return {}; });
vi.mock("@scarlet/agent/dist/modelCatalog.js", () => ({ discoverModels: workers.discoverModels }));
vi.mock("./engineCli.js", () => ({ runEngineCli: workers.cli }));
vi.mock("@scarlet/mcp/cli", () => ({ main: workers.mcp }));
// What the engine's stdin is decides whether it stops with the app that started it.
vi.mock("node:fs", async importOriginal => {
  const actual = await importOriginal<typeof fs>();
  return { ...actual, fstatSync: (fd: number, ...rest: []) => {
    if (fd !== 0 || workers.stdin === undefined) return actual.fstatSync(fd, ...rest);
    if (workers.stdin instanceof Error) throw workers.stdin;
    return { isCharacterDevice: () => false, isFile: () => false, isDirectory: () => false, ...workers.stdin };
  } };
});

const WATCHED = ["SIGINT", "SIGTERM", "uncaughtException", "unhandledRejection"] as const;
let directory: string;
let out: string[], err: string[], exits: number[];
let before: Record<string, Function[]>, stdinBefore: Record<string, Function[]>;
const argv = process.argv, env = { ...process.env };

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "scarlet-cli-test-"));
  out = []; err = []; exits = [];
  vi.spyOn(console, "log").mockImplementation((...args) => { out.push(args.join(" ")); });
  vi.spyOn(console, "error").mockImplementation((...args) => { err.push(args.join(" ")); });
  vi.spyOn(process, "exit").mockImplementation(((code?: number) => { exits.push(code ?? 0); }) as never);
  vi.spyOn(process.stdin, "resume").mockReturnValue(process.stdin);
  before = Object.fromEntries(WATCHED.map(name => [name, process.listeners(name as "SIGINT")]));
  stdinBefore = { end: process.stdin.listeners("end"), close: process.stdin.listeners("close") };
  workers.stdin = undefined;
  for (const fn of [workers.spots, workers.runSpeakerWorker, workers.serveAudioWorker, workers.discoverModels, workers.mcp, workers.cli]) fn.mockReset();
  vi.resetModules();
});
afterEach(() => {
  // Whatever a run registered on this process goes with it, so the next test and the runner aren't stopped by it.
  for (const name of WATCHED) for (const fn of added(name)) process.off(name, fn as never);
  for (const name of ["end", "close"] as const) for (const fn of process.stdin.listeners(name)) {
    if (!stdinBefore[name]!.includes(fn)) process.stdin.off(name, fn as never);
  }
  process.argv = argv;
  process.exitCode = undefined;
  for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key];
  Object.assign(process.env, env);
  vi.restoreAllMocks();
  rmSync(directory, { recursive: true, force: true });
});

const added = (name: (typeof WATCHED)[number]) => process.listeners(name as "SIGINT").filter(fn => !before[name]!.includes(fn));

/** Run the engine as `scarlet-engine <args>` would, in this process. */
async function engine(...args: string[]) {
  process.argv = [argv[0]!, "scarlet-engine", ...args];
  await import("./cli.js");
  // A cold worker can still be compiling the command when the next test would reset its mocks.
  await vi.dynamicImportSettled();
}
/** A started engine's handshake, once it is listening. */
async function ready() {
  // A start that failed says why on stderr: show that instead of waiting out the clock.
  await vi.waitFor(() => expect([...err, ...out].find(line => !line.startsWith("["))).toMatch(/^SCARLET_READY /), { timeout: 20_000 });
  return JSON.parse(out.find(line => line.startsWith("SCARLET_READY "))!.slice("SCARLET_READY ".length)) as
    { port: number; url: string; token: string; editorToken: string; userId: string; dataDir: string; version: string };
}

it("prints its usage for help, and refuses a command it doesn't have", async () => {
  await engine("help");
  expect(out.join("\n")).toMatch(/^scarlet-engine <command> \[options\]\n\n {2}serve {3}\[--port 4000\] \[--data \.\/data\] \[--solo \| --headless \[--import-dir DIR\] \[--export-dir DIR\]\]/);
  expect(exits).toEqual([]);
  vi.resetModules();
  out.length = 0;
  await engine("serve", "--help");
  expect(out.join("\n")).toContain("scarlet-engine <command> [options]");
  expect(added("SIGTERM")).toEqual([]);
  vi.resetModules();
  await engine("transcode", "--fast");
  expect(err[0]).toMatch(/^unknown command: transcode\n\nscarlet-engine <command>/);
  expect(exits).toEqual([2]);
});

it("refuses to serve the editor, which lives in the desktop app", async () => {
  await engine("--web");
  await vi.waitFor(() => expect(process.exitCode).toBe(2));
  expect(err).toEqual(["The engine serves the API only. Open the Scarlet desktop app to edit a project."]);
  expect(added("SIGTERM")).toEqual([]);
});

it("stops with a safe, distinct exit code when Windows refuses the library privacy check", async ({ onTestFinished }) => {
  vi.doMock("./app.js", async () => {
    const { WindowsPrivacyError } = await import("./privateStorage.js");
    return { createApp() { throw new WindowsPrivacyError(82); } };
  });
  onTestFinished(() => vi.doUnmock("./app.js"));
  await engine("serve", "--solo", "--data", directory);
  await vi.waitFor(() => expect(exits).toEqual([82]), { timeout: 10_000 });
  expect(err).toEqual(["[lifecycle] startup-access stage=library operation=privacy code=82"]);
  expect(out.some(line => line.startsWith("SCARLET_READY"))).toBe(false);
});

it("prepares new footage in the background and reads its pictures ahead", async ({ onTestFinished }) => {
  const createApp = vi.fn(() => { throw new Error("no further"); });
  vi.doMock("./app.js", () => ({ createApp }));
  onTestFinished(() => vi.doUnmock("./app.js"));
  await engine("serve", "--solo", "--data", directory);
  await vi.waitFor(() => expect(createApp).toHaveBeenCalledWith(expect.objectContaining({ prepareSourceProxies: true, readPicturesAhead: true })), { timeout: 10_000 });
  await vi.waitFor(() => expect(exits).toHaveLength(1), { timeout: 10_000 });
});

it("disables speculative background prep with --no-background-prep or SCARLET_BACKGROUND_PREP=0", async ({ onTestFinished }) => {
  const createApp = vi.fn(() => { throw new Error("no further"); });
  vi.doMock("./app.js", () => ({ createApp }));
  onTestFinished(() => vi.doUnmock("./app.js"));
  await engine("serve", "--no-background-prep", "--data", directory);
  await vi.waitFor(() => expect(createApp).toHaveBeenCalledWith(expect.objectContaining({
    prepareSourceProxies: false,
    readPicturesAhead: false,
    scanDialogueAhead: false,
    backgroundCheckpoints: false,
  })), { timeout: 10_000 });
  await vi.waitFor(() => expect(exits).toHaveLength(1), { timeout: 10_000 });

  createApp.mockClear();
  vi.resetModules();
  const previous = process.env.SCARLET_BACKGROUND_PREP;
  process.env.SCARLET_BACKGROUND_PREP = "0";
  onTestFinished(() => {
    if (previous === undefined) delete process.env.SCARLET_BACKGROUND_PREP;
    else process.env.SCARLET_BACKGROUND_PREP = previous;
  });
  await engine("serve", "--data", directory);
  await vi.waitFor(() => expect(createApp).toHaveBeenCalledWith(expect.objectContaining({
    prepareSourceProxies: false,
    readPicturesAhead: false,
    scanDialogueAhead: false,
    backgroundCheckpoints: false,
  })), { timeout: 10_000 });
});

it("signals permanent library damage separately so the desktop can stop restarting", async () => {
  // Damage an existing private library. Windows refuses to take ownership of a shared
  // folder containing an unrecognizable database before SQLite can check it.
  const paths = new Paths(directory);
  paths.ensureRoot();
  const file = paths.db;
  const damaged = Buffer.alloc(4096, 42);
  fs.writeFileSync(file, damaged);
  await engine("serve", "--solo", "--port", "0", "--data", directory);
  await vi.waitFor(() => expect(exits).toHaveLength(1), { timeout: 10_000 });
  expect(exits, err.join("\n")).toEqual([78]);
  expect(err.join("\n")).toContain("SQLITE_CORRUPT");
  expect(out.some(line => line.startsWith("SCARLET_READY"))).toBe(false);
  expect(fs.readFileSync(file)).toEqual(damaged);
});

it.for([78, 80])("stops on unsafe storage while the socket is opening, before the desktop handshake (code %i)", async (code, { onTestFinished }) => {
  // Hold the listening callback to exercise the error handler after serve() has returned.
  vi.doMock("@hono/node-server", async original => {
    const actual = await original<typeof import("@hono/node-server")>();
    return { ...actual, serve: (options: Parameters<typeof actual.serve>[0]) => actual.serve(options) };
  });
  onTestFinished(() => vi.doUnmock("@hono/node-server"));
  await engine("serve", "--solo", "--port", "0", "--data", directory);
  await vi.waitFor(() => expect(added("SIGTERM")).toHaveLength(1), { timeout: 10_000 });
  try {
    const [uncaught] = added("uncaughtException") as Array<(e: unknown) => void>;
    const { WindowsPrivacyError } = await import("./privateStorage.js");
    uncaught!(code === 80 ? new WindowsPrivacyError(80) : Object.assign(new Error("database disk image is malformed"), { code: "ERR_SQLITE_ERROR", errcode: 11 }));
    expect(exits).toEqual([code]);
    if (code === 80) expect(err).toEqual(["[lifecycle] startup-access stage=session operation=privacy code=80"]);
    expect(out.some(line => line.startsWith("SCARLET_READY"))).toBe(false);
  } finally {
    await (added("SIGTERM")[0] as () => Promise<void>)();
  }
});

it("serves for the desktop app: hands over its address and token, and stops when the app goes away", async () => {
  workers.stdin = {}; // A pipe from the app that started it.
  const data = join(directory, "library=mine");
  // No command means serve. A value given with "=" is everything after the first one.
  await engine("--solo", "--port=0", `--data=${data}`);
  const info = await ready();
  expect(info).toEqual({ port: expect.any(Number), url: `http://127.0.0.1:${info.port}`, token: expect.stringMatching(/^sct_[a-f0-9]{64}$/),
    editorToken: expect.stringMatching(/^sct_[a-f0-9]{64}$/), userId: expect.stringMatching(/^usr_/), dataDir: resolve(data), version: SCARLET_VERSION });
  expect(out.filter(line => !line.startsWith("[") && !line.startsWith("SCARLET_READY"))).toEqual([]);
  // One line in the log says what started: never the token.
  await vi.waitFor(() => expect(out.filter(line => line.startsWith("[lifecycle] ready "))).toEqual([
    expect.stringMatching(new RegExp(`^\\[lifecycle\\] ready port=${info.port} version=\\S+ node=v\\S+ solo=true transcription=\\S+ telemetry=(on|off|unavailable) startup=\\d+(ms|s|m \\d+s) data=`)),
  ]), { timeout: 10_000 });
  expect(out.filter(line => !line.startsWith("SCARLET_READY")).join("\n")).not.toContain(info.token);
  expect(fs.existsSync(join(data, "access-token"))).toBe(true);
  const session = JSON.parse(fs.readFileSync(join(data, "desktop-session.json"), "utf8"));
  expect(session.port).toBe(info.port);
  expect(session.token).not.toBe(info.token);
  expect(out.filter(line => !line.startsWith("SCARLET_READY")).join("\n")).not.toContain(info.editorToken);
  const channel = `${info.url}/api/settings/youtube`;
  for (const token of [session.token, info.token]) {
    expect(token).not.toBe(info.editorToken);
    expect((await fetch(channel, { headers: { Authorization: `Bearer ${token}` } })).status).toBe(403);
  }
  expect((await fetch(`${channel}?token=${info.editorToken}`)).status).toBe(403);
  expect((await fetch(channel, { headers: { Authorization: `Bearer ${info.editorToken}` } })).status).toBe(200);
  expect((await fetch(`${info.url}/api/settings`, { headers: { Authorization: `Bearer ${session.token}` } })).status).toBe(200);
  expect(await (await fetch(`${info.url}/health`)).json()).toEqual({ ok: true });
  expect((await fetch(`${info.url}/api/settings`)).status).toBe(401);
  expect((await fetch(`${info.url}/api/settings`, { headers: { Authorization: `Bearer ${info.token}` } })).status).toBe(200);
  // The realtime channel is on the same port, behind the same token.
  const refused = await new Promise<string>((done, fail) => {
    const socket = connect(info.port, "127.0.0.1");
    let answer = "";
    socket.on("data", chunk => { answer += chunk; }).on("close", () => done(answer.split("\r\n")[0]!)).on("error", fail);
    socket.write("GET /ws HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n");
  });
  expect(refused).toBe("HTTP/1.1 401 Unauthorized");

  // The app closes the engine's stdin when it exits, however it exits.
  process.stdin.emit("end");
  process.stdin.emit("close");
  await vi.waitFor(() => expect(exits).toEqual([0]), { timeout: 10_000 });
  await expect(fetch(`${info.url}/health`)).rejects.toThrow();
  expect(out).not.toContain("shutting down...");
  expect(out.filter(line => line.startsWith("[lifecycle] shutting down"))).toEqual(["[lifecycle] shutting down via=stdin"]);
});

it("saves a kit of everything in a big library, though its address names each item", async () => {
  await engine("serve", "--solo", "--port", "0", "--data", directory);
  const info = await ready();
  // The window makes the address, with its token in it, and the desktop saves what is there.
  const address = new ScarletClient({ baseUrl: info.url, token: info.editorToken }).kitUrl({
    name: "Everything", items: Array.from({ length: 1000 }, (_, i) => `lut_${String(i).padStart(12, "0")}`), preferences: [],
  });
  const kit = await fetch(address, { headers: { "x-scarlet-download": "1" } });
  expect([kit.status, kit.headers.get("content-type")]).toEqual([200, "application/zip"]);
  await kit.arrayBuffer();
  await (added("SIGTERM")[0] as () => Promise<void>)();
  expect(exits).toEqual([0]);
});

it.each([
  ["a terminal", { isCharacterDevice: () => true }],
  ["a file", { isFile: () => true }],
  ["unreadable", new Error("EBADF: bad file descriptor, fstat")],
])("doesn't wait on stdin to stop when it is %s", async (_what, stdin) => {
  workers.stdin = stdin as Partial<Stats> | Error;
  await engine("serve", "--solo", "--port", "0", "--data", directory);
  await ready();
  expect(process.stdin.listeners("end")).toEqual(stdinBefore.end);
  await (added("SIGTERM")[0] as () => Promise<void>)();
  expect(exits).toEqual([0]);
});

it("serves on its own from the environment's port and library, says where, and stops once on a signal", async () => {
  process.env.SCARLET_PORT = "0";
  process.env.SCARLET_DATA = directory;
  await engine("serve");
  await vi.waitFor(() => expect(out.some(line => line.startsWith("Scarlet engine listening on 127.0.0.1:"))).toBe(true), { timeout: 20_000 });
  expect(out.filter(line => line.startsWith("  "))).toEqual([
    `  data:          ${resolve(directory)}`,
    expect.stringMatching(/^ {2}transcription: \w+$/),
    `  access token:  ${join(resolve(directory), "access-token")} (agent host / MCP: --token-file)`,
  ]);
  // The token is on disk for an agent host to read. It is never printed.
  expect(out.join("\n")).not.toMatch(/sct_[a-f0-9]{64}/);
  expect(process.stdin.listeners("end")).toEqual(stdinBefore.end);
  const [interrupt] = added("SIGINT") as Array<() => Promise<void>>, [terminate] = added("SIGTERM") as Array<() => Promise<void>>;
  await Promise.all([interrupt!(), terminate!()]);
  expect(out.filter(line => line === "shutting down...")).toHaveLength(1);
  expect(exits).toEqual([0]);
});

it("serves headless on loopback: a local client with the token on disk imports from the operator's folder and nowhere else", async () => {
  const folder = join(fs.realpathSync.native(directory), "approved"), library = join(directory, "library");
  fs.mkdirSync(folder);
  const inside = join(folder, "Take 1.wav"), outside = join(fs.realpathSync.native(directory), "Secret.wav");
  const { ffmpeg } = await import("./render/ffmpeg.js");
  await ffmpeg(["-f", "lavfi", "-i", "sine=d=0.3", "-y", outside]);
  fs.copyFileSync(outside, inside);
  // Only this computer reaches a headless engine, whatever bind address the environment asks for.
  process.env.SCARLET_HOST = "0.0.0.0";
  await engine("serve", "--headless", "--import-dir", folder, "--port", "0", "--data", library);
  await vi.waitFor(() => expect(out.some(line => line.startsWith("Scarlet engine listening on 127.0.0.1:"))).toBe(true), { timeout: 20_000 });
  expect(out).toContain(`  import folder: ${fs.realpathSync.native(folder)}`);
  expect(out).toContain("  SCARLET_HOST 0.0.0.0 is ignored: a headless engine listens on 127.0.0.1 only.");
  const port = Number(/:(\d+)$/.exec(out.find(line => line.startsWith("Scarlet engine listening on"))!)![1]);
  const tokenFile = join(library, "access-token");
  if (process.platform !== "win32") expect(fs.statSync(tokenFile).mode & 0o777).toBe(0o600);
  const token = fs.readFileSync(tokenFile, "utf8").trim();
  const api = (path: string, method: string, body: unknown, bearer = token) => fetch(`http://127.0.0.1:${port}/api${path}`, {
    method, body: JSON.stringify(body), headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json" },
  });
  expect((await api("/settings", "PATCH", { transcription: { provider: "none" } })).status).toBe(403);
  expect((await api("/settings", "PATCH", { talkingToYou: "Keep it brief." })).status).toBe(200);
  const created = await api("/projects", "POST", { name: "Interview" });
  expect(created.status).toBe(201);
  const { project } = await created.json() as { project: { id: string } };
  const add = (path: string, bearer?: string) => api(`/projects/${project.id}/media/import-local`, "POST", { path }, bearer);
  expect((await add(inside, "sct_" + "0".repeat(64))).status).toBe(401);
  // No linked computers in a headless engine.
  expect((await fetch(`http://127.0.0.1:${port}/api/devices`, { headers: { Authorization: `Bearer ${token}` } })).status).toBe(403);
  expect((await add(inside)).status).toBe(201);
  expect((await add(outside)).status).toBe(403);
  if (process.platform !== "win32") {
    fs.symlinkSync(outside, join(folder, "link.wav"));
    expect((await add(join(folder, "link.wav"))).status).toBe(403);
  }
  await (added("SIGTERM")[0] as () => Promise<void>)();
  expect(exits).toEqual([0]);
});

it("refuses a headless start it can't keep to the operator's folder", async () => {
  for (const args of [["--headless", "--solo"], ["--export-dir", directory], ["--headless", "--export-dir"],
    ["--headless", "--export-dir", join(directory, "missing")], ["--headless", directory], ["--headless", "--import-dir"], ["--import-dir", directory], ["--headless", "--import-dir", join(directory, "missing")]]) {
    vi.resetModules();
    err.length = 0;
    process.exitCode = undefined;
    await engine("serve", "--port", "0", "--data", join(directory, "library"), ...args);
    await vi.waitFor(() => expect(process.exitCode).toBe(2));
    expect(err).toHaveLength(1);
    expect(out.some(line => line.startsWith("Scarlet engine listening") || line.startsWith("SCARLET_READY"))).toBe(false);
    expect(added("SIGTERM")).toEqual([]);
  }
});

it("says what stopped it, in the log's form, when an error nothing caught ends the engine", async () => {
  await engine("serve", "--solo", "--port", "0", "--data", directory);
  await ready();
  const [uncaught] = added("uncaughtException") as Array<(e: unknown) => void>;
  const [unhandled] = added("unhandledRejection") as Array<(e: unknown) => void>;
  uncaught!(new TypeError("Invalid URL"));
  unhandled!("database is locked");
  expect(err).toEqual([
    expect.stringMatching(/^\[error\] engine stopped on an uncaught error: TypeError: Invalid URL\n\s+at /),
    "[error] engine stopped on an unhandled rejection: database is locked",
  ]);
  expect(exits).toEqual([1, 1]);
  await (added("SIGTERM")[0] as () => Promise<void>)();
});

it("keeps serving when a full disk refuses a save nobody waits for, and says so once a minute", async () => {
  await engine("serve", "--solo", "--port", "0", "--data", directory);
  await ready();
  const [uncaught] = added("uncaughtException") as Array<(e: unknown) => void>;
  const [unhandled] = added("unhandledRejection") as Array<(e: unknown) => void>;
  // The engine that would take its place meets the same full disk.
  unhandled!(Object.assign(new Error("database or disk is full"), { code: "ERR_SQLITE_ERROR", errcode: 13 }));
  uncaught!(Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" }));
  expect(exits).toEqual([]);
  // With the rest of its log: only what stops an engine goes to stderr.
  expect(out.filter(line => line.startsWith("[error]"))).toEqual([expect.stringMatching(/^\[error\] out of disk space for an unhandled rejection: Error: database or disk is full\n\s+at /)]);
  expect(err).toEqual([]);
  // Anything else still stops it.
  unhandled!("database is locked");
  expect(exits).toEqual([1]);
  await (added("SIGTERM")[0] as () => Promise<void>)();
});

it("checks a worker's arguments before starting it", async () => {
  await engine("review-spots", "library.db", "chg_1");
  expect(exits).toEqual([2]);
  vi.resetModules(); exits.length = 0;
  vi.doMock("./transcribe/speakerWorker.js", () => ({ runSpeakerWorker: workers.runSpeakerWorker.mockResolvedValue([]) }));
  vi.spyOn(process.stdout, "write").mockReturnValue(true);
  await engine("diarize-audio", "a.wav", "segmentation.onnx");
  vi.resetModules();
  await engine("diarize-audio", "a.wav", "segmentation.onnx", "embedding.onnx", "gpu");
  vi.resetModules();
  await engine("diarize-audio", "a.wav", "segmentation.onnx", "embedding.onnx", "--sessions=40");
  expect(exits).toEqual([2, 2, 2]);
  vi.resetModules(); exits.length = 0;
  await engine("model-catalog", "copilot", "/usr/local/bin/copilot");
  vi.resetModules();
  await engine("model-catalog", "claude");
  expect(exits).toEqual([2, 2]);
  vi.doUnmock("./transcribe/speakerWorker.js");
});

it("runs speaker analysis on the GPU unless told to stay on the CPU, and writes the turns it found", async () => {
  const written: string[] = [];
  vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string) => { written.push(chunk); return true; }) as never);
  vi.doMock("./transcribe/speakerWorker.js", () => ({ runSpeakerWorker: workers.runSpeakerWorker }));
  workers.runSpeakerWorker.mockResolvedValue([{ start: 0, end: 1.5, speaker: 0 }]);
  await engine("diarize-audio", "a.wav", "segmentation.onnx", "embedding.onnx");
  await vi.waitFor(() => expect(written).toEqual(['[{"start":0,"end":1.5,"speaker":0}]']));
  expect(workers.runSpeakerWorker).toHaveBeenLastCalledWith("a.wav", "segmentation.onnx", "embedding.onnx", expect.any(Function), false);
  vi.resetModules();
  await engine("diarize-audio", "a.wav", "segmentation.onnx", "embedding.onnx", "cpu");
  await vi.waitFor(() => expect(written).toHaveLength(2));
  expect(workers.runSpeakerWorker).toHaveBeenLastCalledWith("a.wav", "segmentation.onnx", "embedding.onnx", expect.any(Function), true);
  vi.resetModules();
  await engine("diarize-audio", "a.wav", "segmentation.onnx", "embedding.onnx", "--min-duration-on=0.5");
  await vi.waitFor(() => expect(written).toHaveLength(3));
  expect(workers.runSpeakerWorker).toHaveBeenLastCalledWith("a.wav", "segmentation.onnx", "embedding.onnx", expect.any(Function), false, 0.5);
  vi.resetModules();
  await engine("diarize-audio", "a.wav", "segmentation.onnx", "embedding.onnx", "--sessions=4");
  await vi.waitFor(() => expect(written).toHaveLength(4));
  expect(workers.runSpeakerWorker).toHaveBeenLastCalledWith("a.wav", "segmentation.onnx", "embedding.onnx", expect.any(Function), false, 0.25, { sessions: 4, onLimit: expect.any(Function) });
  expect(exits).toEqual([]);

  vi.resetModules();
  workers.runSpeakerWorker.mockRejectedValue(new Error("model file is truncated"));
  await engine("diarize-audio", "a.wav", "segmentation.onnx", "embedding.onnx");
  await vi.waitFor(() => expect(process.exitCode).toBe(1));
  expect(err).toEqual(["[speakers] model file is truncated"]);
  vi.doUnmock("./transcribe/speakerWorker.js");
});

it("prints an agent's models as JSON, null when it has none to list, and why when it can't ask", async () => {
  workers.discoverModels.mockResolvedValueOnce({ models: ["opus"], model: "opus" }).mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(new Error("spawn /usr/local/bin/claude EACCES"));
  await engine("model-catalog", "claude", "/usr/local/bin/claude");
  await vi.waitFor(() => expect(out).toEqual(['{"models":["opus"],"model":"opus"}']));
  expect(workers.discoverModels).toHaveBeenCalledWith("claude", "/usr/local/bin/claude", process.env, []);
  vi.resetModules();
  await engine("model-catalog", "gemini", "/usr/local/bin/gemini");
  await vi.waitFor(() => expect(out.at(-1)).toBe("null"));
  expect(process.exitCode).toBeUndefined();
  vi.resetModules();
  await engine("model-catalog", "claude", "/usr/local/bin/claude", "added-model");
  await vi.waitFor(() => expect(process.exitCode).toBe(1));
  expect(workers.discoverModels).toHaveBeenLastCalledWith("claude", "/usr/local/bin/claude", process.env, ["added-model"]);
  expect(err).toEqual(["[models] claude: spawn /usr/local/bin/claude EACCES"]);
});

it("starts the audio helper and the agent tools without loading the server, and reports either one failing", async ({ onTestFinished }) => {
  vi.doMock("./devices/links.js", () => { throw Error("Workers should not load linked computers"); });
  vi.doMock("./services/machine.js", () => { throw Error("Workers should not load server diagnostics"); });
  onTestFinished(() => {
    vi.doUnmock("./devices/links.js");
    vi.doUnmock("./services/machine.js");
  });
  vi.doMock("./transcribe/audioWorker.js", () => ({ serveAudioWorker: workers.serveAudioWorker }));
  workers.serveAudioWorker.mockImplementationOnce(() => {}).mockImplementationOnce(() => { throw new Error("no model"); });
  await engine("audio-worker");
  await vi.waitFor(() => expect(workers.serveAudioWorker).toHaveBeenCalledTimes(1));
  expect(exits).toEqual([]);
  vi.resetModules();
  await engine("audio-worker");
  await vi.waitFor(() => expect(exits).toEqual([1]));
  expect(err).toEqual(["[audio] no model"]);
  vi.doUnmock("./transcribe/audioWorker.js");

  vi.resetModules(); err.length = 0; exits.length = 0;
  workers.mcp.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("--project is required"));
  await engine("mcp", "--server", "http://127.0.0.1:4000", "--project", "prj_1");
  await vi.waitFor(() => expect(workers.mcp).toHaveBeenCalledWith(["--server", "http://127.0.0.1:4000", "--project", "prj_1"]));
  // Tells the tools module the engine is running it, so it doesn't also start itself.
  expect(process.env.SCARLET_ENGINE_EMBEDDED).toBe("1");
  expect(exits).toEqual([]);
  vi.resetModules();
  await engine("mcp");
  await vi.waitFor(() => expect(exits).toEqual([1]));
  expect(err).toEqual(["[scarlet-engine mcp] --project is required"]);
});

it("runs one CLI command without starting the engine or stdio MCP, and fails visibly for scripts", async () => {
  workers.cli.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("Choose a project."));
  await engine("cli", "tool", "project_get", "--project", "prj_1");
  await vi.waitFor(() => expect(workers.cli).toHaveBeenCalledWith(["tool", "project_get", "--project", "prj_1"]));
  expect(process.env.SCARLET_ENGINE_EMBEDDED).toBe("1");
  expect(workers.mcp).not.toHaveBeenCalled();
  expect(added("SIGTERM")).toEqual([]);
  expect(process.exitCode).toBeUndefined();
  vi.resetModules();
  await engine("cli", "import", "/inbox/clip.mp4");
  await vi.waitFor(() => expect(process.exitCode).toBe(1));
  expect(err).toEqual(["[scarlet-engine cli] Choose a project."]);
  expect(out).toEqual([]);
});
