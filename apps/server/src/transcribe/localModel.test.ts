import { createHash } from "node:crypto";
import fs, { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { speakerGpuRuntime } from "./speakerWorker.js";
const inaccessible = vi.hoisted(() => new Set<string>());
vi.mock("node:fs", async original => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, statSync(path: string, ...args: []) {
    if (inaccessible.has(path)) throw Object.assign(new Error("access denied"), { code: "EACCES" });
    return fs.statSync(path, ...args);
  } };
});
const hashing = vi.hoisted(() => ({ count: 0 }));
vi.mock("@scarlet/render", async actual => {
  const render = await actual<typeof import("@scarlet/render")>();
  return { ...render, hashFile: (...args: Parameters<typeof render.hashFile>) => { hashing.count++; return render.hashFile(...args); } };
});
import { BUNDLED_WHISPER_CPP, LocalWhisperModel, bundledWhisperCli, bundledWhisperGpus, bundledWhisperModel, devWhisperCli, parseRetryAfterMs, supportsWhisperArm, supportsWhisperAvx2 } from "./localModel.js";

const bytes = Buffer.from("test model");
const model = { name: "test.bin", url: "https://example.invalid/test.bin", size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
const signal = new AbortController().signal;
let dir: string;
/** What the cache wrote to the engine's log, with the time each download took left out. */
let said: string[];
const log = (line: string) => { said.push(line.replace(/ (in|after) \d+(ms|s)/, " $1 <time>")); };
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "scarlet-model-")); said = []; });
afterEach(async () => { vi.unstubAllGlobals(); await rm(dir, { recursive: true, force: true }); });

it("downloads on first use, joins concurrent requests and verifies the cache after restart", async () => {
  const fetchModel = vi.fn(() => Promise.resolve(new Response(bytes)));
  vi.stubGlobal("fetch", fetchModel);
  const cache = new LocalWhisperModel(dir, model, log);
  expect(await cache.status()).toEqual({ state: "missing" });
  expect(fetchModel).not.toHaveBeenCalled();
  const [first, second] = await Promise.all([cache.get(signal), cache.get(signal)]);
  expect(second).toBe(first);
  expect(await new LocalWhisperModel(dir, model, log).status()).toEqual({ state: "ready" });
  expect(await readFile(first)).toEqual(bytes);
  expect(await new LocalWhisperModel(dir, model, log).get(signal)).toBe(first);
  expect(fetchModel).toHaveBeenCalledTimes(1);
  // One download, logged as it starts and as it ends. A model already there says nothing.
  expect(said).toEqual(["[model] test.bin: downloading 1 MB", "[model] test.bin: downloaded in <time>"]);
});

it("bundles Whisper large-v3-turbo at a pinned revision in place of base", () => {
  expect(bundledWhisperModel).toEqual({
    displayName: "Whisper large-v3-turbo",
    name: "ggml-large-v3-turbo-q5_0.bin",
    url: "https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-large-v3-turbo-q5_0.bin",
    size: 574041195,
    sha256: "394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2",
    replaces: ["ggml-base.bin"],
  });
});

it("removes the file a new model replaces once the new one is in place, and keeps it while the download fails", async () => {
  const earlier = join(dir, "earlier.bin");
  await writeFile(earlier, "old weights");
  const replacing = { ...model, replaces: ["earlier.bin"] };
  vi.stubGlobal("fetch", vi.fn()
    .mockResolvedValueOnce(new Response(Buffer.from("bad weights")))
    .mockResolvedValueOnce(new Response(bytes)));
  const cache = new LocalWhisperModel(dir, replacing, log);
  await expect(cache.get(signal)).rejects.toThrow("Could not download");
  expect(await readFile(earlier, "utf8")).toBe("old weights");
  expect(await readFile(await cache.get(signal))).toEqual(bytes);
  expect((await readdir(dir)).sort()).toEqual(["test.bin"]);
});

it("finds the bundled whisper-cli beside the engine only when its program is really there", async () => {
  const file = join(dir, process.platform === "win32" ? "whisper-cli.exe" : "whisper-cli");
  expect(bundledWhisperCli({ SCARLET_BIN_DIR: dir })).toBeUndefined();
  await writeFile(file, "");
  expect(bundledWhisperCli({ SCARLET_BIN_DIR: dir })).toBeUndefined();
  await writeFile(file, "program");
  expect(bundledWhisperCli({ SCARLET_BIN_DIR: dir })).toBe(file);
  // A folder of that name is not a program.
  await rm(file);
  await mkdir(file);
  expect(bundledWhisperCli({ SCARLET_BIN_DIR: dir })).toBeUndefined();
  // Only Windows has a separate GPU build.
  if (process.platform !== "win32") expect(bundledWhisperGpus({ SCARLET_BIN_DIR: dir })).toEqual([]);
});

it("keeps the CPU runtime available on startup when access to optional Windows runtimes is denied", async () => {
  const env = { SCARLET_BIN_DIR: dir };
  const cpu = join(dir, "whisper-cli.exe");
  await writeFile(cpu, "cpu");
  const platform = process.platform;
  try {
    Object.defineProperty(process, "platform", { value: "win32" });
    inaccessible.add(join(dir, "whisper-gpu", "whisper-cli.exe"));
    inaccessible.add(join(dir, "speaker-gpu", "sherpa-onnx.node"));
    expect(bundledWhisperCli(env)).toBe(cpu);
    expect(bundledWhisperGpus(env)).toEqual([]);
    expect(speakerGpuRuntime(env)).toBeUndefined();
    // Even if the required binary is also locked, only transcription should be unavailable.
    inaccessible.add(cpu);
    expect(bundledWhisperCli(env)).toBeUndefined();
  } finally {
    inaccessible.clear();
    Object.defineProperty(process, "platform", { value: platform });
  }
});

it("falls back in dev to SCARLET_WHISPER_CLI or a usable whisper-cli on PATH, never in packaged SEA builds", async () => {
  const name = process.platform === "win32" ? "whisper-cli.exe" : "whisper-cli";
  const emptyDir = join(dir, "empty"), nonExecDir = join(dir, "nonexec"), realDir = join(dir, "real");
  for (const d of [emptyDir, nonExecDir, realDir]) await mkdir(d, { recursive: true });
  const empty = join(emptyDir, name), nonExec = join(nonExecDir, name), onPath = join(realDir, name);
  const explicit = join(dir, `explicit-${name}`);
  await writeFile(empty, "", { mode: 0o755 });
  await writeFile(nonExec, "program", { mode: 0o644 });
  if (process.platform !== "win32") await chmod(nonExec, 0o644);
  await writeFile(onPath, "program", { mode: 0o755 });
  await writeFile(explicit, "explicit", { mode: 0o755 });

  const pathList = [emptyDir, ...(process.platform === "win32" ? [] : [nonExecDir]), realDir].join(delimiter);
  expect(devWhisperCli({}, false)).toBeUndefined();
  expect(devWhisperCli({ PATH: pathList }, false)).toBe(onPath);
  expect(devWhisperCli({ SCARLET_WHISPER_CLI: explicit, PATH: pathList }, false)).toBe(explicit);
  // An empty or missing SCARLET_WHISPER_CLI falls through to PATH.
  expect(devWhisperCli({ SCARLET_WHISPER_CLI: empty, PATH: pathList }, false)).toBe(onPath);
  expect(devWhisperCli({ SCARLET_WHISPER_CLI: join(dir, "missing"), PATH: pathList }, false)).toBe(onPath);
  // Packaged SEA builds never fall back outside the bundle.
  expect(devWhisperCli({ SCARLET_WHISPER_CLI: explicit, PATH: pathList }, true)).toBeUndefined();
});

it("requires dot product and both forms of half precision on every ARM core", () => {
  const flags = ["asimddp", "fphp", "asimdhp"];
  const core = (n: number, features: string[]) => `processor\t: ${n}\nFeatures\t: fp asimd ${features.join(" ")}`;
  const info = core(0, flags) + "\n\n";
  expect(supportsWhisperArm(info + core(1, flags))).toBe(true);
  for (const flag of flags) {
    expect(supportsWhisperArm(info + core(1, flags.filter(f => f !== flag)))).toBe(false);
  }
  expect(supportsWhisperArm(info + "processor : 1")).toBe(false);
  expect(supportsWhisperArm(core(0, []))).toBe(false);
  expect(supportsWhisperArm("")).toBe(false);
});

it("selects Linux's optimized Whisper only on CPUs that can run it", async () => {
  const flags = ["sse4_2", "avx", "f16c", "fma", "avx2", "bmi2"];
  const core = (n: number, flags: string[]) => `processor\t: ${n}\nflags\t: fpu ${flags.join(" ")}`;
  const info = core(0, flags);
  expect(supportsWhisperAvx2(info + "\n\n" + core(1, flags))).toBe(true);
  for (const flag of flags) {
    expect(supportsWhisperAvx2(info + "\n\n" + core(1, flags.filter(f => f !== flag)))).toBe(false);
  }
  expect(supportsWhisperAvx2("")).toBe(false);
  const name = process.platform === "win32" ? "whisper-cli.exe" : "whisper-cli";
  const env = { SCARLET_BIN_DIR: dir };
  const baseline = join(dir, name);
  const optimized = join(dir, "whisper-cpu", name);
  await writeFile(baseline, "baseline");
  await mkdir(join(dir, "whisper-cpu"));
  await writeFile(optimized, "");
  expect(bundledWhisperCli(env, true)).toBe(baseline);
  await writeFile(optimized, "optimized");
  expect(bundledWhisperCli(env, false)).toBe(baseline);
  expect(bundledWhisperCli(env, true)).toBe(optimized);
});

it("selects an executable Linux CUDA helper unless GPUs are disabled", async () => {
  const file = join(dir, "whisper-cuda", "whisper-cli");
  const env = { SCARLET_BIN_DIR: dir };
  await mkdir(join(dir, "whisper-cuda"));
  await writeFile(file, "", { mode: 0o755 });
  expect(bundledWhisperGpus(env, "linux", true)).toEqual([]);
  await writeFile(file, "program");
  expect(bundledWhisperGpus(env, "linux", true)).toEqual([file]);
  expect(bundledWhisperGpus(env, "linux", false, false)).toEqual([]);
  const vulkan = join(dir, "whisper-vulkan", "whisper-cli");
  await mkdir(join(dir, "whisper-vulkan"));
  await writeFile(vulkan, "program", { mode: 0o755 });
  expect(bundledWhisperGpus(env, "linux", true, true)).toEqual([file, vulkan]);
  expect(bundledWhisperGpus(env, "linux", false, true)).toEqual([vulkan]);
  expect(bundledWhisperGpus(env, "linux", false, false)).toEqual([]);
  for (const value of ["", "-1"]) {
    expect(bundledWhisperGpus({ ...env, CUDA_VISIBLE_DEVICES: value }, "linux", true)).toEqual([]);
  }
  expect(bundledWhisperGpus({ ...env, CUDA_VISIBLE_DEVICES: "1" }, "linux", true)).toEqual([file]);
});

it.runIf(process.platform === "win32")("uses the GPU whisper-cli only when its program is really there", async () => {
  const file = join(dir, "whisper-gpu", "whisper-cli.exe");
  await mkdir(join(dir, "whisper-gpu"));
  // A build without the GPU program ships an empty file, which replaces one an earlier update installed.
  await writeFile(file, "");
  expect(bundledWhisperGpus({ SCARLET_BIN_DIR: dir })).toEqual([]);
  await writeFile(file, "program");
  expect(bundledWhisperGpus({ SCARLET_BIN_DIR: dir })).toEqual([file]);
});

it("rejects corrupt downloads, cleans up partial files and repairs a damaged cache on retry", async () => {
  vi.stubGlobal("fetch", vi.fn()
    .mockResolvedValueOnce(new Response(Buffer.alloc(bytes.length)))
    .mockResolvedValueOnce(new Response(bytes)));
  const cache = new LocalWhisperModel(dir, model, log);
  await expect(cache.get(signal)).rejects.toThrow("checksum mismatch");
  expect(await cache.status()).toEqual({ state: "failed" });
  expect(await readdir(dir)).toEqual([]);
  await writeFile(join(dir, model.name), Buffer.alloc(bytes.length));
  expect(await readFile(await cache.get(signal))).toEqual(bytes);
  expect(said).toEqual([
    "[model] test.bin: downloading 1 MB", "[model] test.bin: download failed after <time>: model checksum mismatch",
    "[model] test.bin: the saved copy is damaged, downloading 1 MB", "[model] test.bin: downloaded in <time>",
  ]);
});

it("checks a damaged saved model once, not on every look at Settings, until the file changes", async () => {
  const file = join(dir, model.name);
  await writeFile(file, Buffer.alloc(bytes.length));
  const cache = new LocalWhisperModel(dir, model, log);
  hashing.count = 0;
  expect(await cache.status()).toEqual({ state: "invalid" });
  expect(await cache.status()).toEqual({ state: "invalid" });
  expect(await cache.status()).toEqual({ state: "invalid" });
  expect(hashing.count).toBe(1);
  // A file put back in its place is read again.
  await rm(file);
  await writeFile(file, bytes);
  expect(await cache.status()).toEqual({ state: "ready" });
  expect(hashing.count).toBe(2);
});

it("logs why a download failed: the server's status, a file of the wrong size, or what the network said", async () => {
  vi.stubGlobal("fetch", vi.fn()
    .mockResolvedValueOnce(new Response("Service Unavailable", { status: 503 }))
    .mockResolvedValueOnce(new Response(Buffer.concat([bytes, bytes])))
    .mockRejectedValueOnce(new TypeError("fetch failed", { cause: new Error("getaddrinfo ENOTFOUND example.invalid") })));
  const cache = new LocalWhisperModel(dir, model, log, { maxAttempts: 1 });
  await expect(cache.get(signal)).rejects.toThrow("Could not download the local model test.bin: HTTP 503. Retry transcription to try again.");
  await expect(cache.get(signal)).rejects.toThrow("model exceeds expected size");
  await expect(cache.get(signal)).rejects.toThrow("fetch failed");
  expect(await cache.status()).toEqual({ state: "failed" });
  expect(said.filter(line => line.includes("download failed"))).toEqual([
    "[model] test.bin: download failed after <time>: HTTP 503",
    "[model] test.bin: download failed after <time>: model exceeds expected size",
    "[model] test.bin: download failed after <time>: fetch failed (getaddrinfo ENOTFOUND example.invalid)",
  ]);
  expect(await readdir(dir)).toEqual([]);
});

it("retries transient HTTP 5xx, network drops, truncated streams, and stalls automatically before failing", async () => {
  const fetchModel = vi.fn()
    .mockResolvedValueOnce(new Response("Service Unavailable", { status: 503 }))
    .mockResolvedValueOnce(new Response(bytes.subarray(0, 3)))
    .mockResolvedValueOnce(new Response(bytes));
  vi.stubGlobal("fetch", fetchModel);
  const cache = new LocalWhisperModel(dir, model, log, { maxAttempts: 3, retryDelayMs: 0 });
  expect(await readFile(await cache.get(signal))).toEqual(bytes);
  expect(fetchModel).toHaveBeenCalledTimes(3);
  expect(await readdir(dir)).toEqual(["test.bin"]);

  // A stalled stream aborts after the idle timeout and recovers on retry.
  await rm(join(dir, model.name));
  const stalledFetch = vi.fn()
    .mockImplementationOnce(async (_url: string, init: RequestInit) => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.subarray(0, 2));
        init.signal!.addEventListener("abort", () => controller.error(init.signal!.reason));
      },
    })))
    .mockResolvedValueOnce(new Response(bytes));
  vi.stubGlobal("fetch", stalledFetch);
  const stallCache = new LocalWhisperModel(dir, model, log, { maxAttempts: 2, retryDelayMs: 0, stallTimeoutMs: 1_000 });
  // Time passes only until the second try, so a busy computer can't make that one look stalled too.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const download = stallCache.get(signal);
    await vi.waitUntil(() => stalledFetch.mock.calls.length === 2, { timeout: 10_000, interval: 20 });
    expect(await readFile(await download)).toEqual(bytes);
    expect(stalledFetch).toHaveBeenCalledTimes(2);
  } finally { vi.useRealTimers(); }
});

it("retries renaming a finished partial file on transient Windows file locks", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response(bytes)));
  const rename = vi.spyOn(fs, "rename");
  for (const code of ["EPERM", "EBUSY"]) rename.mockRejectedValueOnce(Object.assign(new Error("busy"), { code }));
  const cache = new LocalWhisperModel(dir, model, log, { maxAttempts: 1, renameRetries: 4, renameDelayMs: 0 });
  expect(await readFile(await cache.get(signal))).toEqual(bytes);
  expect(rename).toHaveBeenCalledTimes(3);
  rename.mockRestore();
});

it("removes the partial file of a download that fails on its first bytes, before the file has been created", async () => {
  // Twice the size: the first chunk is already too much, and the download ends while its file is still being opened.
  vi.stubGlobal("fetch", vi.fn(async () => new Response(Buffer.concat([bytes, bytes]))));
  const cache = new LocalWhisperModel(dir, model, log);
  for (let attempt = 0; attempt < 40; attempt++) await expect(cache.get(signal)).rejects.toThrow("model exceeds expected size");
  expect(await readdir(dir)).toEqual([]);
});

it("logs a download stopped when its last request is cancelled, and does not call it failed", async () => {
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => new Response(new ReadableStream<Uint8Array>({
    start(controller) { init.signal!.addEventListener("abort", () => controller.error(init.signal!.reason)); },
  }))));
  const cache = new LocalWhisperModel(dir, model, log);
  const stop = new AbortController();
  const job = cache.get(stop.signal);
  await vi.waitFor(async () => expect(await cache.status()).toMatchObject({ state: "downloading" }));
  stop.abort(new Error("cancelled"));
  await expect(job).rejects.toThrow("cancelled");
  await vi.waitFor(async () => expect(await cache.status()).toEqual({ state: "missing" }));
  expect(said).toEqual(["[model] test.bin: downloading 1 MB", "[model] test.bin: download stopped after <time>"]);
  expect(await readdir(dir)).toEqual([]);
});

it("logs a download stopped without calling fetch when cancelled before the network request starts", async () => {
  const fetchModel = vi.fn(async (_url: string, init: RequestInit) => new Response(new ReadableStream<Uint8Array>({
    start(controller) { init.signal!.addEventListener("abort", () => controller.error(init.signal!.reason)); },
  })));
  vi.stubGlobal("fetch", fetchModel);
  const stop = new AbortController();
  const cache = new LocalWhisperModel(dir, model, line => {
    log(line);
    if (line.includes("downloading")) stop.abort(new Error("cancelled"));
  });
  await expect(cache.get(stop.signal)).rejects.toThrow("cancelled");
  await vi.waitFor(async () => expect(await cache.status()).toEqual({ state: "missing" }));
  expect(said).toEqual(["[model] test.bin: downloading 1 MB", "[model] test.bin: download stopped after <time>"]);
  expect(fetchModel).not.toHaveBeenCalled();
  expect(await readdir(dir)).toEqual([]);
});

it("cancels the response stream and stops cleanly even if the stream ignores the abort signal", async () => {
  let streamCancelled = false;
  vi.stubGlobal("fetch", vi.fn(async () => new Response(new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(bytes.subarray(0, 1)); },
    cancel() { streamCancelled = true; },
  }))));
  const cache = new LocalWhisperModel(dir, model, log);
  const stop = new AbortController();
  const job = cache.get(stop.signal);
  await vi.waitFor(async () => expect(await cache.status()).toEqual({ state: "downloading", received: 1, total: bytes.length }));
  stop.abort(new Error("cancelled"));
  await expect(job).rejects.toThrow("cancelled");
  await vi.waitFor(async () => expect(await cache.status()).toEqual({ state: "missing" }));
  expect(said).toEqual(["[model] test.bin: downloading 1 MB", "[model] test.bin: download stopped after <time>"]);
  expect(streamCancelled).toBe(true);
  expect(await readdir(dir)).toEqual([]);
});

it("reports live byte progress without starting a second download", async () => {
  let writer!: ReadableStreamDefaultController<Uint8Array>;
  vi.stubGlobal("fetch", vi.fn(async () => new Response(new ReadableStream<Uint8Array>({
    start(controller) { writer = controller; controller.enqueue(bytes.subarray(0, 3)); },
  }))));
  const cache = new LocalWhisperModel(dir, model, log);
  const job = cache.get(signal);
  await vi.waitFor(async () => expect(await cache.status()).toEqual({ state: "downloading", received: 3, total: bytes.length }));
  writer.enqueue(bytes.subarray(3));
  writer.close();
  await job;
  expect(await cache.status()).toEqual({ state: "ready" });
});

it("keeps a shared model download alive when one transcription is cancelled", async () => {
  let writer!: ReadableStreamDefaultController<Uint8Array>;
  vi.stubGlobal("fetch", vi.fn(async () => new Response(new ReadableStream<Uint8Array>({
    start(controller) { writer = controller; },
  }))));
  const cache = new LocalWhisperModel(dir, model, log);
  const first = new AbortController();
  const cancelled = cache.get(first.signal);
  const remaining = cache.get(signal);
  await vi.waitFor(() => expect(writer).toBeDefined());
  first.abort();
  await expect(cancelled).rejects.toThrow();
  writer.enqueue(bytes);
  writer.close();
  expect(await readFile(await remaining)).toEqual(bytes);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("keys bundled Whisper readings on the revision the desktop build compiles", () => {
  const script = readFileSync(fileURLToPath(new URL("../../../desktop/scripts/build-whisper.mjs", import.meta.url)), "utf8");
  expect(/const revision = "([0-9a-f]{40})"/.exec(script)?.[1]).toBe(BUNDLED_WHISPER_CPP);
});

it("resumes a dropped download using HTTP Range and verifies the full checksum", async () => {
  const ranges: Array<string | undefined> = [];
  const fetchModel = vi.fn(async (_url: string, init?: RequestInit) => {
    const range = (init?.headers as Record<string, string> | undefined)?.Range;
    ranges.push(range);
    if (!range) {
      // First attempt drops after 4 bytes.
      return new Response(bytes.subarray(0, 4), { status: 200 });
    }
    expect(range).toBe("bytes=4-");
    return new Response(bytes.subarray(4), {
      status: 206,
      headers: { "Content-Range": `bytes 4-${bytes.length - 1}/${bytes.length}` },
    });
  });
  vi.stubGlobal("fetch", fetchModel);
  const cache = new LocalWhisperModel(dir, model, log, { maxAttempts: 3, retryDelayMs: 0 });
  expect(await readFile(await cache.get(signal))).toEqual(bytes);
  expect(ranges).toEqual([undefined, "bytes=4-"]);
  expect(await readdir(dir)).toEqual(["test.bin"]);
});

it("keeps partial bytes across failed get() calls and recovers on a later retry or HTTP 416", async () => {
  const fetchModel = vi.fn()
    .mockResolvedValueOnce(new Response(bytes.subarray(0, 4), { status: 200 }))
    .mockResolvedValueOnce(new Response("Range Not Satisfiable", { status: 416 }))
    .mockResolvedValueOnce(new Response(bytes, { status: 200 }));
  vi.stubGlobal("fetch", fetchModel);
  // First get() gives up after 1 attempt, leaving valid partial bytes behind.
  const first = new LocalWhisperModel(dir, model, log, { maxAttempts: 1, retryDelayMs: 0 });
  await expect(first.get(signal)).rejects.toThrow("model download ended early");
  expect(await readdir(dir)).toEqual(["test.bin.part"]);
  // Second get() resumes with Range, receives 416, clears the partial file and downloads cleanly from byte 0.
  const second = new LocalWhisperModel(dir, model, log, { maxAttempts: 2, retryDelayMs: 0 });
  expect(await readFile(await second.get(signal))).toEqual(bytes);
  expect(await readdir(dir)).toEqual(["test.bin"]);
});

it("restarts from byte zero when a resumed download fails its checksum", async () => {
  await writeFile(join(dir, model.name + ".part"), Buffer.alloc(4));
  const fetchModel = vi.fn()
    .mockResolvedValueOnce(new Response(bytes.subarray(4), {
      status: 206,
      headers: { "Content-Range": `bytes 4-${bytes.length - 1}/${bytes.length}` },
    }))
    .mockResolvedValueOnce(new Response(bytes));
  vi.stubGlobal("fetch", fetchModel);
  const cache = new LocalWhisperModel(dir, model, log, { maxAttempts: 2, retryDelayMs: 0 });
  expect(await readFile(await cache.get(signal))).toEqual(bytes);
  expect(fetchModel.mock.calls.map(([, init]) => init.headers?.Range)).toEqual(["bytes=4-", undefined]);
  expect(await readdir(dir)).toEqual(["test.bin"]);
});

it("keeps a verified download after a blocked rename and installs it offline after restart", async () => {
  const destination = join(dir, model.name);
  await mkdir(destination); // Block the final rename on every platform.
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response(bytes)));
  const first = new LocalWhisperModel(dir, model, log, { maxAttempts: 1, renameRetries: 1 });
  await expect(first.get(signal)).rejects.toThrow("Could not download");
  expect(await readFile(destination + ".part")).toEqual(bytes);
  await rm(destination, { recursive: true });
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
  const cache = new LocalWhisperModel(dir, model, log, { maxAttempts: 1 });
  expect(await readFile(await cache.get(signal))).toEqual(bytes);
  expect(fetch).not.toHaveBeenCalled();
  expect(await readdir(dir)).toEqual(["test.bin"]);
  expect(await cache.status()).toEqual({ state: "ready" });
});

it("replaces a full-size but corrupted partial file with a verified copy", async () => {
  await writeFile(join(dir, model.name + ".part"), Buffer.alloc(bytes.length));
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response(bytes)));
  const cache = new LocalWhisperModel(dir, model, log, { maxAttempts: 1 });
  expect(await readFile(await cache.get(signal))).toEqual(bytes);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(await readdir(dir)).toEqual(["test.bin"]);
});

it("deletes a corrupt resumed partial file when out of attempts", async () => {
  const fetchModel = vi.fn()
    .mockResolvedValueOnce(new Response(bytes.subarray(0, 4), { status: 200 }))
    .mockResolvedValueOnce(new Response(Buffer.alloc(bytes.length - 4), {
      status: 206,
      headers: { "Content-Range": `bytes 4-${bytes.length - 1}/${bytes.length}` },
    }));
  vi.stubGlobal("fetch", fetchModel);
  const cache = new LocalWhisperModel(dir, model, log, { maxAttempts: 2, retryDelayMs: 0 });
  await expect(cache.get(signal)).rejects.toThrow("checksum mismatch");
  expect(await readdir(dir)).toEqual([]);
});

it("parses Retry-After headers", () => {
  expect(parseRetryAfterMs("5")).toBe(5000);
  expect(parseRetryAfterMs("999")).toBe(30_000);
  expect(parseRetryAfterMs(null)).toBeUndefined();
  expect(parseRetryAfterMs("not-a-date")).toBeUndefined();
});

it("preserves valid partial bytes on engine shutdown and resumes via HTTP Range on next startup", async () => {
  const shutdown = new AbortController();
  let sentChunk!: () => void;
  const firstSent = new Promise<void>(resolve => { sentChunk = resolve; });
  const ranges: Array<string | undefined> = [];
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
    const range = (init?.headers as Record<string, string> | undefined)?.Range;
    ranges.push(range);
    if (!range) {
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes.subarray(0, 4));
          sentChunk();
          init?.signal?.addEventListener("abort", () => controller.error(init.signal!.reason), { once: true });
        },
      }));
    }
    return new Response(bytes.subarray(4), {
      status: 206,
      headers: { "Content-Range": `bytes 4-${bytes.length - 1}/${bytes.length}` },
    });
  }));
  const first = new LocalWhisperModel(dir, model, log, { shutdown: shutdown.signal });
  const running = first.get(signal);
  await firstSent;
  await vi.waitFor(async () => expect(await first.status()).toEqual({ state: "downloading", received: 4, total: bytes.length }));
  shutdown.abort(new Error("engine shutting down"));
  await expect(running).rejects.toThrow();
  expect(await readdir(dir)).toEqual(["test.bin.part"]);

  const restarted = new LocalWhisperModel(dir, model, log);
  expect(await readFile(await restarted.get(signal))).toEqual(bytes);
  expect(ranges).toEqual([undefined, "bytes=4-"]);
  expect(await readdir(dir)).toEqual(["test.bin"]);
});
