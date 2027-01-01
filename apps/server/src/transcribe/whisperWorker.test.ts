import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { FfmpegError } from "../render/ffmpeg.js";
import { editorFirst } from "../services/editorFirst.js";
import { audioWorker } from "./audioWorker.js";
import { whisperWorker, type WhisperRequest } from "./whisperWorker.js";

/**
 * Answers as whisper-cli --serve does (apps/desktop/scripts/whisper-serve.h): one JSON line a request, its stderr as it
 * reads closed by the end marker, and an exit after a failure. late.wav's reply goes out before its last stderr lines.
 */
const FAKE_HELPER = `
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
let served = 0;
const err = text => process.stderr.write(text + "\\n");
const out = text => process.stdout.write(text + "\\n");
const input = createInterface({ input: process.stdin });
input.on("line", line => {
  const request = JSON.parse(line);
  served++;
  err("read_audio_data: reading audio data from '" + request.wav + "' ...");
  if (request.wav.endsWith("broken.wav")) {
    err("error: failed to read audio file");
    err("scarlet-whisper-end " + request.id);
    out(JSON.stringify({ id: request.id, ok: false, error: "the input file could not be read", stderr_end: true }));
    process.exitCode = 11;
    input.close();
    process.stdin.destroy();
    return;
  }
  if (request.wav.endsWith("long.wav")) return;
  const reply = () => out("[00:00.000 --> 00:01.000]  a printed line\\n" + JSON.stringify({ id: request.id, ok: true, stderr_end: true }));
  const end = () => {
    if (request.progress) err("whisper_print_progress_callback: progress = 100%");
    err("scarlet-whisper-end " + request.id);
  };
  const write = () => writeFileSync(request.out + ".json", JSON.stringify({ pid: process.pid, served, args: process.argv.slice(2), request }));
  if (request.wav.endsWith("slow.wav")) return setTimeout(() => (write(), end(), reply()), 300);
  write();
  if (!request.wav.endsWith("late.wav")) return (end(), reply());
  reply();
  setTimeout(end, 100);
});
`;

type Served = { pid: number; served: number; args: string[]; request: Record<string, unknown> };

let dir: string;
let helper: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "scarlet-whisper-worker-"));
  helper = join(dir, "helper.mjs");
  await writeFile(helper, FAKE_HELPER);
});
afterEach(() => { audioWorker.wanted = undefined; whisperWorker.stop(); vi.useRealTimers(); });
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

let outputs = 0;
async function read(wav: string, extra: Partial<WhisperRequest> = {}) {
  const out = extra.out ?? join(dir, `out${outputs++}`);
  await whisperWorker.transcribe({ binary: process.execPath, args: [helper, "--serve", "-m", "model.bin"], wav: join(dir, wav), out,
    language: "auto", prompt: "", maxContext: 0, progress: false, ...extra });
  return JSON.parse(await readFile(out + ".json", "utf8")) as Served;
}

const exited = async (pid: number) => {
  for (let i = 0; i < 200; i++) {
    try { process.kill(pid, 0); } catch { return true; }
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  return false;
};

it("reads one request after another in one helper, with each request's own options and stderr lines", async () => {
  const lines: string[][] = [[], []];
  const first = await read("a.wav", { progress: true, onStderrLine: line => lines[0]!.push(line) });
  const second = await read("b.wav", { language: "en", dictation: true, prompt: "Um, uh.", maxContext: -1, onStderrLine: line => lines[1]!.push(line) });
  expect(second.pid).toBe(first.pid);
  expect(second.served).toBe(2);
  expect(first.args).toEqual(["--serve", "-m", "model.bin"]);
  expect(first.request).toEqual({ id: expect.any(Number), wav: join(dir, "a.wav"), out: expect.any(String), language: "auto", prompt: "",
    max_context: 0, progress: true });
  expect(second.request).toMatchObject({ language: "en", dictation: true, prompt: "Um, uh.", max_context: -1, progress: false });
  expect(lines).toEqual([
    [`read_audio_data: reading audio data from '${join(dir, "a.wav")}' ...`, "whisper_print_progress_callback: progress = 100%"],
    [`read_audio_data: reading audio data from '${join(dir, "b.wav")}' ...`],
  ]);
  expect(whisperWorker.count()).toEqual({ running: 1, busy: 0 });
});

it("keeps a request's last stderr lines with it when its reply arrives first", async () => {
  const lines: string[] = [];
  const first = await read("late.wav", { progress: true, onStderrLine: line => lines.push(line) });
  const second = await read("b.wav");
  expect(second.pid).toBe(first.pid);
  expect(lines.at(-1)).toBe("whisper_print_progress_callback: progress = 100%");
});

it("reads requests that come together side by side, as separate runs did, and reuses those helpers afterwards", async () => {
  const together = await Promise.all([read("slow.wav"), read("slow.wav"), read("slow.wav")]);
  expect(new Set(together.map(r => r.pid)).size).toBe(3);
  expect(whisperWorker.count()).toEqual({ running: 3, busy: 0 });
  const later = await read("a.wav");
  expect(together.map(r => r.pid)).toContain(later.pid);
  expect(later.served).toBe(2);
});

it("never gives background work's readings and the editor's the same helper", async () => {
  const editor = await read("a.wav");
  const background = await editorFirst.run(() => true, () => read("a.wav"));
  expect(background.pid).not.toBe(editor.pid);
  expect((await read("a.wav")).pid).toBe(editor.pid);
  expect((await editorFirst.run(() => true, () => read("a.wav"))).pid).toBe(background.pid);
});

it("reports a reading that fails with whisper-cli's reason and stderr, and starts the next request in a new helper", async () => {
  const before = await read("a.wav");
  const failed = read("broken.wav");
  await expect(failed).rejects.toThrow(FfmpegError);
  await expect(failed).rejects.toThrow(/failed: the input file could not be read\n.*\nerror: failed to read audio file$/);
  expect(await exited(before.pid)).toBe(true);
  const after = await read("a.wav");
  expect(after.pid).not.toBe(before.pid);
  expect(after.served).toBe(1);
});

it("stops the helper to stop a reading, and starts the next request afresh", async () => {
  const before = await read("a.wav");
  const reading = new AbortController();
  const long = read("long.wav", { signal: reading.signal });
  await new Promise(resolve => setTimeout(resolve, 50));
  reading.abort(new Error("cancelled"));
  await expect(long).rejects.toThrow("cancelled");
  expect(await exited(before.pid)).toBe(true);
  expect((await read("c.wav")).served).toBe(1);
  // A request already cancelled starts nothing.
  const cancelled = new AbortController();
  cancelled.abort(new Error("not wanted"));
  await expect(read("d.wav", { signal: cancelled.signal })).rejects.toThrow("not wanted");
  expect(whisperWorker.count()).toEqual({ running: 1, busy: 0 });
});

it("starts another helper for a request that would start it another way, and stops the idle one", async () => {
  const first = await read("a.wav");
  const other = await read("a.wav", { args: [helper, "--serve", "-m", "other.bin"] });
  expect(other.pid).not.toBe(first.pid);
  expect(await exited(first.pid)).toBe(true);
});

it("stops an idle helper after half a minute, which gives its memory back", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { pid } = await read("a.wav");
  vi.advanceTimersByTime(29_000);
  expect(() => process.kill(pid, 0)).not.toThrow();
  vi.advanceTimersByTime(1_000);
  vi.useRealTimers();
  expect(await exited(pid)).toBe(true);
  expect(whisperWorker.count()).toEqual({ running: 0, busy: 0 });
});

it("says which program could not start", async () => {
  const log = vi.fn();
  await expect(whisperWorker.transcribe({ binary: join(dir, "missing-whisper-cli"), args: ["--serve"], wav: "a.wav", out: join(dir, "x"),
    language: "en", prompt: "", maxContext: 0, progress: false, log })).rejects.toThrow(FfmpegError);
  expect(log.mock.calls).toEqual([[expect.stringMatching(/^\[transcribe\] the Whisper helper failed to start: /)]]);
});

it("logs the helper's start and its exit, with its code and why it went", async () => {
  const log = vi.fn();
  await expect(read("broken.wav", { log })).rejects.toThrow(FfmpegError);
  expect(log.mock.calls.map(([line]) => (line as string).replace(/\(pid \d+\)/, "(pid <pid>)").replace(/after \S+,/, "after <time>,"))).toEqual([
    "[transcribe] started the Whisper helper (pid <pid>)",
    "[transcribe] the Whisper helper (pid <pid>) exited with code 11 after <time>, after whisper-cli reported a failure",
  ]);
});

it("pre-warms an editor helper for the first dictation, refreshes its idle timer, and retires it if unused", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  expect(whisperWorker.warm({ binary: process.execPath, args: [helper, "--serve", "-m", "model.bin"] })).toBe(true);
  expect(whisperWorker.count()).toEqual({ running: 1, busy: 0 });
  // Refreshing warm while speaking extends the idle timer instead of starting a second helper.
  vi.advanceTimersByTime(20_000);
  expect(whisperWorker.warm({ binary: process.execPath, args: [helper, "--serve", "-m", "model.bin"] })).toBe(true);
  expect(whisperWorker.count()).toEqual({ running: 1, busy: 0 });
  // The first editor reading reuses that pre-warmed helper immediately.
  vi.useRealTimers();
  const first = await read("a.wav");
  expect(first.served).toBe(1);
  expect(whisperWorker.count()).toEqual({ running: 1, busy: 0 });
  const second = await read("b.wav");
  expect(second.pid).toBe(first.pid);
  expect(second.served).toBe(2);
});

it("frees an idle model without stopping a reading, then reloads it on demand", async () => {
  const reading = read("late.wav");
  expect(whisperWorker.releaseIdle()).toBe(false);
  const first = await reading;
  expect(whisperWorker.releaseIdle()).toBe(true);
  expect(whisperWorker.releaseIdle()).toBe(false);
  const second = await read("next.wav");
  expect(second.pid).not.toBe(first.pid);
  expect(await exited(first.pid)).toBe(true);
});

it("keeps at most one idle helper warm during an agent run and retires it after 5 minutes", async () => {
  audioWorker.wanted = () => true;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const a = read("late.wav");
  const b = read("late.wav");
  const c = read("late.wav");
  await vi.advanceTimersByTimeAsync(150);
  const [first, second, third] = await Promise.all([a, b, c]);
  expect(new Set([first.pid, second.pid, third.pid]).size).toBe(3);
  expect(whisperWorker.count()).toEqual({ running: 3, busy: 0 });

  // After 30 seconds, the two extra burst helpers exit while one stays warm.
  vi.advanceTimersByTime(30_000);
  expect(whisperWorker.count()).toEqual({ running: 1, busy: 0 });

  // That one helper stays warm until 5 minutes of idleness, then exits even though the agent is still active.
  vi.advanceTimersByTime(4 * 60_000);
  expect(whisperWorker.count()).toEqual({ running: 1, busy: 0 });
  vi.advanceTimersByTime(30_000);
  expect(whisperWorker.count()).toEqual({ running: 0, busy: 0 });
  vi.useRealTimers();
  expect(await Promise.all([first, second, third].map(r => exited(r.pid)))).toEqual([true, true, true]);
});
