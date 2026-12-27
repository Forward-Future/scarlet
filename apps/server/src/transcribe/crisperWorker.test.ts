import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { FfmpegError } from "../render/ffmpeg.js";
import { editorFirst } from "../services/editorFirst.js";
import { audioWorker } from "./audioWorker.js";
import { crisperWorker, secondCrisperFits, type CrisperRequest } from "./crisperWorker.js";

/**
 * Answers as the adapter's --serve does: one JSON line a request, its stderr as it reads closed by the end marker, and
 * an exit after a failure. late.wav's reply goes out before its last stderr lines, as Windows can deliver them, and
 * later.wav's before later.wav.go is written; old.wav answers as an adapter from before the marker did. held.wav is read
 * until held.wav.go is written. loading.wav's worker says nothing until loading.wav.go is, and starting.wav's only then
 * looks for memory. While the folder has a file called full, a worker waits for memory unless it is the one that file
 * names, as when other programs have it; alone.wav waits for it as long as another worker runs. The end of lingers.wav's
 * worker is noticed only once lingers.wav.go is written, as something it started keeps its output open until then.
 */
const FAKE_ADAPTER = `
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
const folder = dirname(process.argv[1]), workers = join(folder, "workers"), full = join(folder, "full");
appendFileSync(workers, process.pid + "\\n");
const wait = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const running = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
const others = () => readFileSync(workers, "utf8").split("\\n").map(Number).some(pid => pid && pid !== process.pid && running(pid));
const fits = () => { try { return readFileSync(full, "utf8") === String(process.pid); } catch { return true; } };
const crowded = wav => !fits() || wav.endsWith("alone.wav") && others();
let served = 0;
const err = text => process.stderr.write(text + "\\n");
const out = text => process.stdout.write(text + "\\n");
const input = createInterface({ input: process.stdin });
input.on("line", line => {
  const request = JSON.parse(line);
  served++;
  const old = request.wav.endsWith("old.wav");
  if (request.wav.endsWith("starting.wav")) while (!existsSync(request.wav + ".go")) wait(5);
  if (request.wav.endsWith("lingers.wav")) {
    const until = "setTimeout(process.exit, 20000); setInterval(() => { if (require('node:fs').existsSync(process.argv[1])) process.exit(); }, 5)";
    // On Windows it would end with this process if it weren't detached.
    spawn(process.execPath, ["-e", until, request.wav + ".go"], { stdio: ["ignore", "inherit", "inherit"], detached: true, windowsHide: true });
  }
  if (crowded(request.wav)) {
    err("crisperwhisper waiting for memory (slots=1/2, headroom=16.0 GiB, needed=20.0 GiB)");
    while (crowded(request.wav)) wait(5);
    err("crisperwhisper memory slot claimed after 1.0 s");
  }
  if (request.wav.endsWith("loading.wav")) while (!existsSync(request.wav + ".go")) wait(5);
  if (request.wav.endsWith("gpu.wav") && others()) err("crisperwhisper fallback = mps");
  err("crisperwhisper device = mps");
  if (/held\\d*\\.wav$/.test(request.wav)) while (!existsSync(request.wav + ".go")) wait(5);
  if (request.wav.endsWith("crowd.wav") && others()) process.exit(9);
  if (request.wav.endsWith("broken.wav")) {
    err("Traceback: the decoder broke");
    err("scarlet-crisper-end " + request.id);
    out(JSON.stringify({ id: request.id, error: "the decoder broke", stderr_end: true }));
    // As the adapter returns 1: it stops reading, and exits once what it wrote has gone.
    process.exitCode = 1;
    input.close();
    process.stdin.destroy();
    return;
  }
  if (request.wav.endsWith("long.wav")) return;
  writeFileSync(request.out + ".json", JSON.stringify({ pid: process.pid, served, language: request.language }));
  const end = () => {
    if (request.progress) err("progress = 50%");
    if (!old) err("scarlet-crisper-end " + request.id);
  };
  const reply = () => out("not a reply\\n" + JSON.stringify({ id: request.id, ok: true, ...(!old && { stderr_end: true }) }));
  if (!/later?\.wav$/.test(request.wav)) return (end(), reply());
  reply();
  if (request.wav.endsWith("late.wav")) return setTimeout(end, 100);
  err("replied");
  const ended = setInterval(() => { if (existsSync(request.wav + ".go")) { clearInterval(ended); end(); } }, 5);
});
`;

let dir: string;
let adapter: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "scarlet-crisper-worker-"));
  adapter = join(dir, "adapter.mjs");
  await writeFile(adapter, FAKE_ADAPTER);
});
const roomForTwo = crisperWorker.roomForTwo;
afterEach(() => { crisperWorker.stop(); crisperWorker.roomForTwo = roomForTwo; vi.useRealTimers(); vi.restoreAllMocks(); });
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

let outputs = 0;
async function read(wav: string, extra: Partial<CrisperRequest> = {}) {
  const out = extra.out ?? join(dir, `out${outputs++}`);
  await crisperWorker.transcribe({ binary: process.execPath, args: [adapter], wav: join(dir, wav), out, language: "en", progress: false, ...extra });
  return JSON.parse(await readFile(out + ".json", "utf8")) as { pid: number; served: number; language: string };
}

const exited = async (pid: number) => {
  for (let i = 0; i < 200; i++) {
    try { process.kill(pid, 0); } catch { return true; }
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  return false;
};

it("reads every request in one worker, which keeps its model, and gives each its own stderr lines", async () => {
  const lines: string[][] = [[], []];
  const first = await read("a.wav", { progress: true, onStderrLine: line => lines[0]!.push(line) });
  const second = await read("b.wav", { language: "fr", onStderrLine: line => lines[1]!.push(line) });
  expect(second).toEqual({ pid: first.pid, served: 2, language: "fr" });
  expect(lines).toEqual([["crisperwhisper device = mps", "progress = 50%"], ["crisperwhisper device = mps"]]);
  // Requests made together are read one after another, by the same worker.
  const together = await Promise.all([read("c.wav"), read("d.wav"), read("e.wav")]);
  expect(together.map(r => [r.pid, r.served])).toEqual([[first.pid, 3], [first.pid, 4], [first.pid, 5]]);
});

it("keeps a request's last stderr lines with it when its reply arrives first, and starts the next after them", async () => {
  const lines: string[][] = [[], []];
  const late = read("late.wav", { progress: true, onStderrLine: line => lines[0]!.push(line) });
  const next = read("b.wav", { onStderrLine: line => lines[1]!.push(line) });
  const [first, second] = await Promise.all([late, next]);
  expect(second.pid).toBe(first.pid);
  expect(lines).toEqual([["crisperwhisper device = mps", "progress = 50%"], ["crisperwhisper device = mps"]]);
});

it("takes the reply alone as the end of a request from an adapter from before the stderr marker", async () => {
  const first = await read("old.wav");
  const second = await read("a.wav");
  expect(second).toMatchObject({ pid: first.pid, served: 2 });
});

it("reports a reading that fails with the adapter's reason, and starts the next request in a new worker", async () => {
  const before = await read("a.wav");
  const failed = crisperWorker.transcribe({ binary: process.execPath, args: [adapter], wav: join(dir, "broken.wav"), out: join(dir, "broken"), language: "en", progress: false });
  const queued = read("a.wav");
  await expect(failed).rejects.toThrow(FfmpegError);
  await expect(failed).rejects.toThrow(/failed: the decoder broke\ncrisperwhisper device = mps\nTraceback: the decoder broke$/);
  expect(await exited(before.pid)).toBe(true);
  const after = await queued;
  expect(after.pid).not.toBe(before.pid);
  expect(after.served).toBe(1);
});

it("stops the worker to stop a reading, drops a queued one without starting it, and starts the next request afresh", async () => {
  const before = await read("a.wav");
  const reading = new AbortController(), waiting = new AbortController();
  const long = crisperWorker.transcribe({ binary: process.execPath, args: [adapter], wav: join(dir, "long.wav"), out: join(dir, "long"), language: "en", progress: false, signal: reading.signal });
  const queued = read("b.wav", { signal: waiting.signal });
  waiting.abort(new Error("not wanted"));
  await expect(queued).rejects.toThrow("not wanted");
  reading.abort(new Error("cancelled"));
  await expect(long).rejects.toThrow("cancelled");
  expect(await exited(before.pid)).toBe(true);
  expect((await read("c.wav")).served).toBe(1);
});

it("starts another worker for a request that would start it another way", async () => {
  const first = await read("a.wav");
  const other = await read("a.wav", { args: [adapter, "--threads", "4"] });
  expect(other.pid).not.toBe(first.pid);
  expect(await exited(first.pid)).toBe(true);
});

it("stops an idle worker after a minute, which gives its memory back", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { pid } = await read("a.wav");
  vi.advanceTimersByTime(59_000);
  expect(() => process.kill(pid, 0)).not.toThrow();
  vi.advanceTimersByTime(1_000);
  vi.useRealTimers();
  expect(await exited(pid)).toBe(true);
});

it("keeps an idle worker warm while an agent is working, then stops it after 5 minutes idle", async () => {
  const previousWanted = audioWorker.wanted;
  audioWorker.wanted = () => true;
  try {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const log = vi.fn();
    const { pid } = await read("a.wav", { log });
    vi.advanceTimersByTime(4 * 60_000 + 59_000);
    expect(() => process.kill(pid, 0)).not.toThrow();
    vi.advanceTimersByTime(1_000);
    vi.useRealTimers();
    expect(await exited(pid)).toBe(true);
    // The line is written when the worker's pipes close, which on Windows can come a moment after the process is gone.
    await vi.waitFor(() => expect(log).toHaveBeenCalledWith(expect.stringContaining("stopped after 5 minutes idle")));
  } finally {
    audioWorker.wanted = previousWanted;
  }
});

it("says which program could not start", async () => {
  const log = vi.fn();
  await expect(crisperWorker.transcribe({ binary: join(dir, "missing-python"), args: [], wav: "a.wav", out: join(dir, "x"), language: "en", progress: false, log }))
    .rejects.toThrow(FfmpegError);
  expect(log.mock.calls).toEqual([[expect.stringMatching(/^\[transcribe\] the CrisperWhisper worker failed to start: /)]]);
});

it("logs the worker's start and its exit, with its code and why it went", async () => {
  const log = vi.fn();
  const failed = crisperWorker.transcribe({ binary: process.execPath, args: [adapter], wav: join(dir, "broken.wav"), out: join(dir, "broken"), language: "en", progress: false, log });
  await expect(failed).rejects.toThrow(FfmpegError);
  expect(log.mock.calls.map(([line]) => (line as string).replace(/\(pid \d+\)/, "(pid <pid>)").replace(/after \S+,/, "after <time>,"))).toEqual([
    "[transcribe] started the CrisperWhisper worker (pid <pid>)",
    "[transcribe] the CrisperWhisper worker (pid <pid>) exited with code 1 after <time>, after the adapter reported a failure",
  ]);
});

it("frees an idle model without stopping a reading, then reloads it on demand", async () => {
  const reading = read("late.wav");
  expect(crisperWorker.releaseIdle()).toBe(false);
  const first = await reading;
  expect(crisperWorker.releaseIdle()).toBe(true);
  expect(crisperWorker.releaseIdle()).toBe(false);
  const second = await read("next.wav");
  expect(second.pid).not.toBe(first.pid);
  expect(await exited(first.pid)).toBe(true);
});

it("has room for a second worker only on a Mac with 48 GB or more", () => {
  const fits = (platform: string, gb: number) => secondCrisperFits(platform, gb * 1024 ** 3);
  expect([fits("darwin", 48), fits("darwin", 128), fits("darwin", 36), fits("win32", 128), fits("linux", 128)])
    .toEqual([true, true, false, false, false]);
});

describe("where a second worker fits", () => {
  let busy: () => boolean = () => false;
  /** Drops whatever a test that stopped partway left reading or waiting. */
  let over: AbortController;
  beforeEach(async () => {
    over = new AbortController();
    crisperWorker.roomForTwo = true;
    busy = () => false;
    vi.spyOn(editorFirst, "editorActive").mockImplementation(() => busy());
    await Promise.all((await readdir(dir)).filter(name => name !== "adapter.mjs").map(name => rm(join(dir, name), { force: true })));
  });

  afterEach(() => { over.abort(new Error("The test is over.")); });

  const finish = (wav: string) => writeFile(join(dir, wav + ".go"), "");
  /** With setTimeout faked, only what the workers do moves time on. */
  const waitUntil = async (holds: () => boolean | Promise<boolean>) => {
    for (const until = Date.now() + 5_000; Date.now() < until;) {
      if (await holds()) return;
      await new Promise(resolve => setImmediate(resolve));
    }
    throw new Error("It didn't happen within five seconds.");
  };
  const exitedNow = async (pid: number) => {
    await waitUntil(() => { try { process.kill(pid, 0); return false; } catch { return true; } });
    return true;
  };
  /** Whether a reading has ended, without waiting for it. */
  const watched = <T>(reading: Promise<T>) => {
    const state = { done: false, reading };
    reading.then(() => { state.done = true; }, () => { state.done = true; });
    return state;
  };
  /** Resolves once the worker has begun to read: it says which device it reads on first. */
  const begun = (lines: string[]) => vi.waitFor(() => expect(lines).toContain("crisperwhisper device = mps"), { timeout: 5_000 });
  const started = async () => (await readFile(join(dir, "workers"), "utf8")).trim().split("\n").map(Number);
  function reading(wav: string, extra: Partial<CrisperRequest> = {}) {
    const lines: string[] = [];
    return Object.assign(watched(read(wav, { onStderrLine: line => lines.push(line), signal: over.signal, ...extra })), { lines });
  }

  it("reads ahead in the second while the first is busy, and never starts a third", async () => {
    const first = reading("held1.wav"), ahead = reading("held2.wav", { ahead: true }), third = reading("held3.wav", { ahead: true });
    await Promise.all([begun(first.lines), begun(ahead.lines)]);
    await new Promise(resolve => setTimeout(resolve, 150));
    expect(third.lines).toEqual([]);
    expect(await started()).toHaveLength(2);
    // Whichever is free first takes what waits, with its model already loaded.
    await finish("held2.wav");
    const second = await ahead.reading;
    await begun(third.lines);
    await finish("held3.wav");
    expect(await third.reading).toMatchObject({ pid: second.pid, served: 2 });
    await finish("held1.wav");
    expect((await first.reading).pid).not.toBe(second.pid);
    expect(await started()).toHaveLength(2);
  });

  it("starts the second once the first has its memory, so it never takes what the first needs", async () => {
    const log = vi.fn();
    await writeFile(join(dir, "full"), "nobody");
    const first = reading("held1.wav"), ahead = reading("a.wav", { ahead: true, log });
    // Neither before the first has said anything, nor while it waits.
    expect(log).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(first.lines).toHaveLength(1), { timeout: 5_000 });
    expect(log).not.toHaveBeenCalled();
    await rm(join(dir, "full"));
    await begun(first.lines);
    await vi.waitFor(() => expect(log).toHaveBeenCalledWith(expect.stringContaining("started the CrisperWhisper worker")), { timeout: 5_000 });
    await ahead.reading;
    expect(first.done).toBe(false);
    await finish("held1.wav");
    await first.reading;
  });

  it("starts the second three seconds into the first's silence, which has its memory then and only loads its model", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const log = vi.fn();
    const first = reading("loading.wav"), ahead = reading("a.wav", { ahead: true, log });
    vi.advanceTimersByTime(2_900);
    expect(log).not.toHaveBeenCalled();
    vi.advanceTimersByTime(100);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("started the CrisperWhisper worker"));
    // Nothing else counts on the memory before both have said that they read.
    expect(crisperWorker.memory()).toBe("wanted");
    await ahead.reading;
    expect(first.lines).toEqual([]);
    await finish("loading.wav");
    await first.reading;
  });

  it("doesn't start the second while the first waits for memory, however long it does", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const log = vi.fn();
    await writeFile(join(dir, "full"), "nobody");
    const first = reading("held1.wav"), ahead = reading("a.wav", { ahead: true, log });
    await waitUntil(() => first.lines.length > 0);
    vi.advanceTimersByTime(60_000);
    expect(log).not.toHaveBeenCalled();
    await rm(join(dir, "full"));
    await ahead.reading;
    expect(first.done).toBe(false);
    await finish("held1.wav");
    await first.reading;
  });

  it("says whether its workers have the memory for what they read, for others to leave it to them", async () => {
    expect(crisperWorker.memory()).toBeUndefined();
    const first = reading("held1.wav");
    expect(crisperWorker.memory()).toBe("wanted");
    await begun(first.lines);
    expect(crisperWorker.memory()).toBe("held");
    await writeFile(join(dir, "full"), String((await started())[0]));
    const ahead = reading("held2.wav", { ahead: true });
    expect(crisperWorker.memory()).toBe("wanted");
    await vi.waitFor(() => expect(ahead.lines).toHaveLength(1), { timeout: 5_000 });
    expect(crisperWorker.memory()).toBe("wanted");
    await rm(join(dir, "full"));
    await begun(ahead.lines);
    expect(crisperWorker.memory()).toBe("held");
    await Promise.all([finish("held1.wav"), finish("held2.wav")]);
    await Promise.all([first.reading, ahead.reading]);
    expect(crisperWorker.memory()).toBeUndefined();
  });

  it("reads one at a time in one worker where there is no room for two", async () => {
    crisperWorker.roomForTwo = false;
    const first = reading("held1.wav"), ahead = reading("a.wav", { ahead: true });
    await begun(first.lines);
    await new Promise(resolve => setTimeout(resolve, 150));
    expect(ahead.lines).toEqual([]);
    await finish("held1.wav");
    expect((await ahead.reading).pid).toBe((await first.reading).pid);
    expect(await started()).toHaveLength(1);
  });

  it("doesn't start the second for a short reading, which the first gets to sooner, but lets it read one once it runs", async () => {
    const first = reading("held1.wav"), short = reading("a.wav");
    await begun(first.lines);
    await new Promise(resolve => setTimeout(resolve, 150));
    expect(short.lines).toEqual([]);
    const ahead = await reading("b.wav", { ahead: true }).reading;
    // The second's model is loaded now, and the short reading takes it as soon as it is free.
    expect(await short.reading).toMatchObject({ pid: ahead.pid, served: 2 });
    expect(first.done).toBe(false);
    await finish("held1.wav");
    await first.reading;
  });

  it("puts everything else that waits before what is read ahead", async () => {
    crisperWorker.roomForTwo = false;
    const first = reading("held1.wav");
    await begun(first.lines);
    const rest = [reading("window.wav", { ahead: true }), reading("page.wav"), reading("next.wav", { ahead: true }), reading("other.wav")];
    await finish("held1.wav");
    await first.reading;
    expect((await Promise.all(rest.map(r => r.reading))).map(r => r.served)).toEqual([4, 2, 5, 3]);
  });

  it("neither starts the second nor gives it work while the editor is active, and does once they stop", async () => {
    busy = () => true;
    const first = reading("held1.wav"), ahead = reading("a.wav", { ahead: true });
    await begun(first.lines);
    await new Promise(resolve => setTimeout(resolve, 150));
    expect(await started()).toHaveLength(1);
    // Nothing else happens to a queue behind a long reading, so the wait itself looks again.
    busy = () => false;
    const { pid } = await ahead.reading;
    expect(first.done).toBe(false);
    // Running and idle, it still gets nothing from the moment they are back.
    busy = () => true;
    const later = reading("b.wav", { ahead: true });
    await new Promise(resolve => setTimeout(resolve, 150));
    expect(later.lines).toEqual([]);
    await finish("held1.wav");
    expect((await later.reading).pid).toBe((await first.reading).pid);
    expect((await first.reading).pid).not.toBe(pid);
  });

  it("stops the second ten seconds after its last reading, whatever the first does or an agent wants, and keeps the first", async () => {
    const previousWanted = audioWorker.wanted;
    audioWorker.wanted = () => true;
    try {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const log = vi.fn();
      const first = reading("held1.wav");
      const { pid } = await reading("a.wav", { ahead: true, log }).reading;
      vi.advanceTimersByTime(9_000);
      // The first goes on to other work meanwhile, which is no reason to keep the second.
      await finish("held1.wav");
      const kept = await first.reading;
      expect(await read("b.wav")).toMatchObject({ pid: kept.pid });
      expect(() => process.kill(pid, 0)).not.toThrow();
      vi.advanceTimersByTime(1_000);
      vi.useRealTimers();
      expect(await exited(pid)).toBe(true);
      await vi.waitFor(() => expect(log).toHaveBeenLastCalledWith(expect.stringContaining("stopped after 10 seconds idle")));
      expect(() => process.kill(kept.pid, 0)).not.toThrow();
    } finally { audioWorker.wanted = previousWanted; }
  });

  it("has only the second read what only it may, before what is read ahead, and leaves it waiting where there is none", async () => {
    const first = reading("held1.wav"), window = reading("window.wav", { ahead: true }), only = reading("only.wav", { ahead: "second" });
    const second = await only.reading;
    expect(second.served).toBe(1);
    expect(await window.reading).toMatchObject({ pid: second.pid, served: 2 });
    await finish("held1.wav");
    expect((await first.reading).pid).not.toBe(second.pid);
    // The first is free, and still leaves it to whoever has it queued elsewhere.
    crisperWorker.roomForTwo = false;
    const turn = new AbortController(), left = reading("left.wav", { ahead: "second", signal: turn.signal });
    expect((await read("after.wav")).pid).toBe((await first.reading).pid);
    expect(left.done).toBe(false);
    turn.abort(new Error("its turn came"));
    await expect(left.reading).rejects.toThrow("its turn came");
    expect(left.lines).toEqual([]);
  });

  it.each([["dies", "crowd.wav"], ["loses the GPU", "gpu.wav"]])("fails what only the second may read when it %s, and the first reads on", async (_why, wav) => {
    const first = reading("held1.wav");
    await begun(first.lines);
    await expect(reading(wav, { ahead: "second" }).reading).rejects.toThrow("The second CrisperWhisper worker couldn't read this.");
    expect(first.done).toBe(false);
    await finish("held1.wav");
    expect((await first.reading).served).toBe(1);
  });

  it("fails what only the second may read when that one gets no memory", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const first = reading("held1.wav");
    await waitUntil(() => first.lines.length > 0);
    await writeFile(join(dir, "full"), String((await started())[0]));
    const only = reading("a.wav", { ahead: "second" }), failed = expect(only.reading).rejects.toThrow("The second CrisperWhisper worker couldn't read this.");
    await waitUntil(() => only.lines.length > 0);
    vi.advanceTimersByTime(5_100);
    await failed;
    await finish("held1.wav");
    await first.reading;
  });

  it("gives its reading back to the first, to read next, when the second gets no memory within five seconds", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const first = reading("held1.wav");
    await waitUntil(() => first.lines.length > 0);
    const [kept] = await started();
    await writeFile(join(dir, "full"), String(kept));
    const log = vi.fn();
    const ahead = reading("a.wav", { ahead: true, log });
    await waitUntil(() => ahead.lines.length > 0);
    expect(ahead.lines).toEqual(["crisperwhisper waiting for memory (slots=1/2, headroom=16.0 GiB, needed=20.0 GiB)"]);
    const waiting = reading("b.wav");
    const [, refused] = await started();
    vi.advanceTimersByTime(4_900);
    expect(() => process.kill(refused!, 0)).not.toThrow();
    vi.advanceTimersByTime(200);
    expect(await exitedNow(refused!)).toBe(true);
    // For a minute no other is tried. What waits stays with the first.
    const next = reading("c.wav", { ahead: true });
    vi.advanceTimersByTime(50_000);
    expect(await started()).toHaveLength(2);
    await finish("held1.wav");
    const order = await Promise.all([first.reading, ahead.reading, waiting.reading, next.reading]);
    expect(order.map(r => [r.pid, r.served])).toEqual([[kept, 1], [kept, 2], [kept, 3], [kept, 4]]);
    expect(log).toHaveBeenLastCalledWith(expect.stringContaining("stopped after 5 seconds without memory"));
  });

  it("leaves the second alone twice as long each time it couldn't read, until it reads again", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const first = reading("held1.wav");
    await waitUntil(() => first.lines.length > 0);
    const rest: Array<Promise<unknown>> = [first.reading];
    /** Reads one ahead, for which the second is started once `minutes` have passed, and no sooner. */
    const readAfter = async (minutes: number, wav: string) => {
      const log = vi.fn(), ahead = reading(wav, { ahead: true, log });
      rest.push(ahead.reading);
      if (minutes) {
        vi.advanceTimersByTime(minutes * 60_000 - 1_000);
        expect(log).not.toHaveBeenCalled();
        vi.advanceTimersByTime(1_000);
      }
      expect(log).toHaveBeenCalledWith(expect.stringContaining("started the CrisperWhisper worker"));
      // The stand-in loses the GPU in the second, and reads on in the first.
      if (wav.endsWith("gpu.wav")) await waitUntil(() => log.mock.calls.some(([line]) => line.includes("stopped after it lost the GPU")));
      else await ahead.reading;
    };
    await readAfter(0, "1gpu.wav");
    // One that is cancelled doesn't count, either way.
    const stop = new AbortController(), dropped = reading("held3.wav", { ahead: true, signal: stop.signal });
    vi.advanceTimersByTime(60_000);
    await waitUntil(() => dropped.lines.length > 0);
    stop.abort(new Error("cancelled"));
    await expect(dropped.reading).rejects.toThrow("cancelled");
    await readAfter(0, "2gpu.wav");
    await readAfter(2, "a.wav");
    // That one was read, so the next failure counts as the first again.
    const lost = reading("3gpu.wav", { ahead: true });
    rest.push(lost.reading);
    await waitUntil(() => lost.lines.includes("crisperwhisper fallback = mps"));
    await readAfter(1, "b.wav");
    // The first has to wait while the second has its model, and the adapter drops the first's own meanwhile.
    await finish("held1.wav");
    await Promise.all(rest);
    await reading("alone.wav").reading;
    const next = reading("held2.wav");
    rest.push(next.reading);
    await waitUntil(() => next.lines.length > 0);
    await readAfter(4, "c.wav");
    await finish("held2.wav");
    await Promise.all(rest);
  });

  it("waits out a short wait for memory", async () => {
    const first = reading("held1.wav");
    await begun(first.lines);
    await writeFile(join(dir, "full"), String((await started())[0]));
    const ahead = reading("a.wav", { ahead: true });
    await vi.waitFor(() => expect(ahead.lines).toHaveLength(1), { timeout: 5_000 });
    await rm(join(dir, "full"));
    const { pid } = await ahead.reading;
    expect(ahead.lines).toContain("crisperwhisper memory slot claimed after 1.0 s");
    expect(first.done).toBe(false);
    await finish("held1.wav");
    expect((await first.reading).pid).not.toBe(pid);
  });

  it("gives its reading back at once when the first is free before the second has memory", async () => {
    // Time stands still: nothing comes of waiting for the five seconds to pass.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const first = reading("held1.wav");
    await waitUntil(() => first.lines.length > 0);
    await writeFile(join(dir, "full"), String((await started())[0]));
    const ahead = reading("a.wav", { ahead: true });
    await waitUntil(() => ahead.lines.length > 0);
    await finish("held1.wav");
    const { pid } = await first.reading;
    await waitUntil(() => ahead.done);
    expect(await ahead.reading).toMatchObject({ pid, served: 2 });
    expect(await exitedNow((await started())[1]!)).toBe(true);
  });

  it("goes straight on to what waits when a recording is cancelled while the second has no memory for it, and tries the second again", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const cancel = new AbortController();
    const first = reading("held1.wav", { signal: cancel.signal });
    await waitUntil(() => first.lines.length > 0);
    await writeFile(join(dir, "full"), String((await started())[0]));
    const ahead = reading("lingers.wav", { ahead: true, signal: cancel.signal });
    await waitUntil(() => ahead.lines.length > 0);
    const page = reading("held2.wav");
    cancel.abort(new Error("cancelled"));
    await rm(join(dir, "full"));
    // The first's end is noticed before the second's, which it needn't wait for.
    await expect(first.reading).rejects.toThrow("cancelled");
    await waitUntil(() => page.lines.length > 0);
    expect(ahead.done).toBe(false);
    await finish("lingers.wav");
    await expect(ahead.reading).rejects.toThrow("cancelled");
    // It wasn't for want of memory that the second read nothing.
    await reading("a.wav", { ahead: true }).reading;
    expect(page.done).toBe(false);
    await finish("held2.wav");
    expect(await page.reading).toMatchObject({ served: 1 });
  });

  it("never has the first read what was cancelled as the second's time for memory ran out", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const first = reading("held1.wav"), stop = new AbortController();
    await waitUntil(() => first.lines.length > 0);
    await writeFile(join(dir, "full"), String((await started())[0]));
    const ahead = reading("a.wav", { ahead: true, signal: stop.signal });
    await waitUntil(() => ahead.lines.length > 0);
    stop.abort(new Error("cancelled"));
    vi.advanceTimersByTime(5_000);
    await expect(ahead.reading).rejects.toThrow("cancelled");
    await finish("held1.wav");
    await first.reading;
    expect((await read("b.wav")).served).toBe(2);
  });

  it("gives its reading back at once when it finds no memory after the first is free", async () => {
    // Time stands still: nothing comes of waiting for the five seconds to pass.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const first = reading("held1.wav");
    await waitUntil(() => first.lines.length > 0);
    const [kept] = await started();
    await writeFile(join(dir, "full"), String(kept));
    const ahead = reading("starting.wav", { ahead: true });
    await finish("held1.wav");
    await first.reading;
    expect(ahead.lines).toEqual([]);
    await finish("starting.wav");
    await waitUntil(() => ahead.done);
    expect(await ahead.reading).toMatchObject({ pid: kept, served: 2 });
  });

  it("stops the second when the first has to wait for memory, and reads what it was on after", async () => {
    const start = await read("a.wav");
    const first = reading("held1.wav");
    await begun(first.lines);
    const ahead = reading("held2.wav", { ahead: true });
    await begun(ahead.lines);
    await finish("held1.wav");
    await first.reading;
    // The first can't go on until the second's memory is free.
    const next = await reading("alone.wav").reading;
    expect(next.pid).toBe(start.pid);
    expect(await exited((await started())[1]!)).toBe(true);
    await finish("held2.wav");
    expect((await ahead.reading).pid).toBe(start.pid);
  });

  it("keeps a reading whose reply is in when it stops the second for the first", async () => {
    const start = await read("a.wav");
    const first = reading("held1.wav");
    await begun(first.lines);
    const ahead = reading("later.wav", { ahead: true });
    await vi.waitFor(() => expect(ahead.lines).toContain("replied"), { timeout: 5_000 });
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(ahead.done).toBe(false);
    const next = reading("alone.wav");
    await finish("held1.wav");
    expect((await next.reading).pid).toBe(start.pid);
    const [, second] = await started();
    expect(await exited(second!)).toBe(true);
    await finish("later.wav");
    expect(await ahead.reading).toMatchObject({ pid: second, served: 1 });
  });

  it.each([["crashes", "crowd.wav", /exited with code 9 .* while it read a recording/], ["loses the GPU", "gpu.wav", /stopped after it lost the GPU/]] as const)(
    "has the first read it again when the second %s", async (_what, wav, why) => {
    const first = reading("held1.wav"), log = vi.fn();
    await begun(first.lines);
    const ahead = reading(wav, { ahead: true, log });
    await vi.waitFor(() => expect(log).toHaveBeenLastCalledWith(expect.stringMatching(why)), { timeout: 5_000 });
    expect(ahead.done).toBe(false);
    await finish("held1.wav");
    expect(await ahead.reading).toMatchObject({ pid: (await first.reading).pid, served: 2 });
    expect(await started()).toHaveLength(2);
  });

  it("fails a reading that fails in both once, with the adapter's reason", async () => {
    const first = reading("held1.wav");
    await begun(first.lines);
    const failed = crisperWorker.transcribe({ binary: process.execPath, args: [adapter], wav: join(dir, "broken.wav"), out: join(dir, "broken"), language: "en", progress: false, ahead: true, signal: over.signal });
    const outcome = expect(failed).rejects.toThrow(/failed: the decoder broke\ncrisperwhisper device = mps\nTraceback: the decoder broke$/);
    await finish("held1.wav");
    await first.reading;
    await outcome;
    expect((await read("a.wav")).served).toBe(1);
  });

  it("stops only the second to stop its reading, and leaves the first's alone", async () => {
    const first = reading("held1.wav"), stop = new AbortController();
    await begun(first.lines);
    const ahead = reading("held2.wav", { ahead: true, signal: stop.signal });
    await begun(ahead.lines);
    stop.abort(new Error("cancelled"));
    await expect(ahead.reading).rejects.toThrow("cancelled");
    expect(await exited((await started())[1]!)).toBe(true);
    await finish("held1.wav");
    expect((await first.reading).served).toBe(1);
  });

  it("drops a reading cancelled after the second gave it back", async () => {
    const first = reading("held1.wav"), stop = new AbortController();
    await begun(first.lines);
    const ahead = reading("crowd.wav", { ahead: true, signal: stop.signal });
    const second = await vi.waitFor(async () => { const [, pid] = await started(); expect(pid).toBeTruthy(); return pid!; }, { timeout: 5_000 });
    expect(await exited(second)).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 50));
    stop.abort(new Error("cancelled"));
    await expect(ahead.reading).rejects.toThrow("cancelled");
    await finish("held1.wav");
    await first.reading;
    expect((await read("a.wav")).served).toBe(2);
  });

  it("goes on in the second when the first dies, and starts another first for what comes next", async () => {
    const first = reading("held1.wav");
    await begun(first.lines);
    const ahead = reading("held2.wav", { ahead: true });
    await begun(ahead.lines);
    const [one, two] = await started();
    process.kill(one!, "SIGKILL");
    // Windows gives what another program ended a code and no signal.
    await expect(first.reading).rejects.toThrow(/exited with (signal SIGKILL|code 1)/);
    const next = await read("a.wav");
    expect([one, two]).not.toContain(next.pid);
    await finish("held2.wav");
    expect((await ahead.reading).pid).toBe(two);
  });

  it("frees the second while it is idle, even with the first at work, and neither while both read", async () => {
    const first = reading("held1.wav");
    await begun(first.lines);
    const ahead = reading("held2.wav", { ahead: true });
    await begun(ahead.lines);
    expect(crisperWorker.releaseIdle()).toBe(false);
    await finish("held2.wav");
    const { pid } = await ahead.reading;
    expect(crisperWorker.releaseIdle()).toBe(true);
    expect(crisperWorker.releaseIdle()).toBe(false);
    expect(await exited(pid)).toBe(true);
    await finish("held1.wav");
    const kept = await first.reading;
    expect(crisperWorker.releaseIdle()).toBe(true);
    expect(await exited(kept.pid)).toBe(true);
  });

  it("stops both at once, with each reading's failure its own", async () => {
    const first = reading("held1.wav");
    await begun(first.lines);
    const ahead = reading("held2.wav", { ahead: true });
    await begun(ahead.lines);
    const ended = [expect(first.reading).rejects.toThrow(/exited with signal/), expect(ahead.reading).rejects.toThrow(/exited with signal/)];
    crisperWorker.stop();
    await Promise.all(ended);
    expect(await Promise.all((await started()).map(exited))).toEqual([true, true]);
  });

  // Linux can't lift a lowered priority again, so nothing is lowered there (editorFirst.ts).
  it.skipIf(!editorFirst.lowers)("has both yield to the editor, until somebody waits behind them", async () => {
    let nobodyWaits = true;
    const background = <T>(job: () => T) => editorFirst.run(() => nobodyWaits, job);
    const first = background(() => reading("held1.wav"));
    await begun(first.lines);
    const ahead = background(() => reading("held2.wav", { ahead: true }));
    await begun(ahead.lines);
    const pids = await started();
    const lowered = () => pids.map(pid => editorFirst.snapshot().find(p => p.pid === pid)?.lowered);
    busy = () => true;
    editorFirst.check();
    expect(lowered()).toEqual([true, true]);
    // A page a request waits on is next in either.
    const page = reading("a.wav");
    editorFirst.check();
    expect(lowered()).toEqual([false, false]);
    await finish("held1.wav");
    await page.reading;
    editorFirst.check();
    expect(lowered()[1]).toBe(true);
    nobodyWaits = false;
    editorFirst.check();
    expect(lowered()[1]).toBe(false);
    await finish("held2.wav");
    await ahead.reading;
  });
});
