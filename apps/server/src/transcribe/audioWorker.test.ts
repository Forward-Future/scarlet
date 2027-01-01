import { EventEmitter, getEventListeners } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AudioRequest } from "./audioWorker.js";

/** A stand-in for the helper process: it records what it is sent, and the test answers and exits for it. */
class Helper extends EventEmitter {
  readonly sent: Array<AudioRequest & { id: number }> = [];
  readonly killed: Array<string | undefined> = [];
  /** Whether the engine waits for it before exiting. */
  held = true;
  sendError?: Error;
  readonly stderr = Object.assign(new EventEmitter(), { ref: () => { this.held = true; }, unref: () => { this.held = false; } });
  readonly channel = { ref: () => { this.held = true; }, unref: () => { this.held = false; } };
  constructor(readonly args: string[]) { super(); }
  ref() { this.held = true; }
  unref() { this.held = false; }
  send(message: AudioRequest & { id: number }, callback: (error: Error | null) => void) {
    this.sent.push(message);
    const error = this.sendError ?? null;
    this.sendError = undefined;
    queueMicrotask(() => callback(error));
    return true;
  }
  kill(signal?: string) { this.killed.push(signal); return true; }
  reply(reply: unknown) { this.emit("message", reply); }
}

const spawned = vi.hoisted(() => ({ helpers: [] as Helper[], fail: undefined as Error | undefined }));
const machine = vi.hoisted(() => ({ cores: 4, gib: 8 }));
vi.mock("node:os", async importOriginal => ({
  ...await importOriginal<typeof import("node:os")>(),
  availableParallelism: () => machine.cores,
  totalmem: () => machine.gib * 1024 ** 3,
}));
vi.mock("node:child_process", () => ({
  spawn: (_program: string, args: string[]) => {
    if (spawned.fail) throw spawned.fail;
    const helper = new Helper(args);
    spawned.helpers.push(helper);
    return helper;
  },
}));

const fillers = (wav: string): AudioRequest => ({ kind: "fillers", wav, model: "fillers.onnx", origin: 0 });
const screen = (frames: string): AudioRequest => ({ kind: "screenText", frames, width: 32, height: 32,
  finder: "finder.onnx", reader: "reader.onnx", letters: "letters.txt" });
const faces = (frames: string): AudioRequest => ({ kind: "faces", frames, width: 32, height: 32, model: "faces.onnx" });
const wavs = (helper: Helper) => helper.sent.map(message => message.wav);
/** Each test gets its own queues. */
const load = async () => (await import("./audioWorker.js")).audioWorker;

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  spawned.helpers.length = 0;
  spawned.fail = undefined;
  machine.cores = 4;
  machine.gib = 8;
});
afterEach(() => { vi.useRealTimers(); });

describe("the audio helper's queue", () => {
  it("drops only idle models under pressure, even during an edit, and reloads on demand", async () => {
    machine.cores = 16;
    machine.gib = 32;
    const worker = await load();
    worker.wanted = () => true;
    const speech = worker.request(fillers("one"));
    const reading = worker.request(screen("two"));
    const [first, busy] = spawned.helpers;
    expect(worker.releaseIdle()).toBe(false);
    first!.reply({ id: 0, result: 1 });
    await speech;
    expect(worker.releaseIdle()).toBe(true);
    expect(first!.killed).toHaveLength(1);
    expect(busy!.killed).toHaveLength(0);
    expect(worker.releaseIdle()).toBe(false);
    const next = worker.request(fillers("three"));
    first!.emit("exit", null, "SIGTERM");
    busy!.reply({ id: 1, result: 2 });
    spawned.helpers[2]!.reply({ id: 2, result: 3 });
    expect(await Promise.all([reading, next])).toEqual([2, 3]);
    expect(worker.releaseIdle()).toBe(true);
    expect(busy!.killed).toHaveLength(1);
    expect(spawned.helpers[2]!.killed).toHaveLength(1);
  });

  it("uses at most one extra helper for screen text and can stop it without interrupting speech", async () => {
    machine.cores = 16;
    machine.gib = 32;
    const worker = await load();
    const stop = new AbortController();
    const screenRead = worker.request(screen("1"), { signal: stop.signal });
    const next = worker.request(screen("2"));
    const speech = worker.request(fillers("speech"));
    expect(spawned.helpers).toHaveLength(2);
    const [reader, speechReader] = spawned.helpers;
    expect(reader!.sent.map(m => m.id)).toEqual([0]);
    expect(speechReader!.sent.map(m => m.id)).toEqual([2]);
    stop.abort(new Error("stopped"));
    expect(reader!.killed).toEqual(["SIGKILL"]);
    expect(speechReader!.killed).toEqual([]);
    reader!.emit("exit", null, "SIGKILL");
    await expect(screenRead).rejects.toThrow("stopped");
    speechReader!.reply({ id: 2, result: "heard" });
    spawned.helpers[2]!.reply({ id: 1, result: "read" });
    expect(await Promise.all([next, speech])).toEqual(["read", "heard"]);
  });

  it.each([[4, 32], [16, 8]])("shares one helper on %i cores and %i GiB, taking turns without reordering screen frames", async (cores, gib) => {
    machine.cores = cores;
    machine.gib = gib;
    const worker = await load();
    const jobs = [screen("1"), screen("2"), screen("3"), fillers("a"), fillers("b")].map(m => worker.request(m));
    expect(spawned.helpers).toHaveLength(1);
    const helper = spawned.helpers[0]!;
    for (const id of [0, 3, 1, 4, 2]) {
      expect(helper.sent.at(-1)!.id).toBe(id);
      helper.reply({ id, result: id });
    }
    expect(await Promise.all(jobs)).toEqual([0, 1, 2, 3, 4]);
  });

  it("skips cancelled and still-background reads but lets a promoted read take the next turn", async () => {
    const worker = await load();
    const { editorFirst } = await import("../services/editorFirst.js");
    const stop = new AbortController();
    let waiting = false;
    const jobs = [worker.request(screen("1")), worker.request(screen("2")),
      editorFirst.run(() => true, () => worker.request(fillers("background"))),
      editorFirst.run(() => !waiting, () => worker.request(fillers("promoted")))];
    const cancelled = worker.request(fillers("cancelled"), { signal: stop.signal });
    stop.abort(new Error("stopped"));
    await expect(cancelled).rejects.toThrow("stopped");
    waiting = true;
    const helper = spawned.helpers[0]!;
    for (const id of [0, 3, 1, 2]) {
      expect(helper.sent.at(-1)!.id).toBe(id);
      helper.reply({ id, result: id });
    }
    expect(await Promise.all(jobs)).toEqual([0, 1, 2, 3]);
  });

  it("puts what nobody asked for behind what somebody did, until somebody does", async () => {
    const worker = await load();
    let asked = false;
    const jobs = [worker.request(fillers("first")), worker.request(fillers("ahead"), { unasked: () => true }),
      worker.request(fillers("joined"), { unasked: () => !asked }), worker.request(fillers("asked")), worker.request(screen("asked"))];
    asked = true;
    const helper = spawned.helpers[0]!;
    for (const id of [0, 2, 3, 4, 1]) {
      expect(helper.sent.at(-1)!.id).toBe(id);
      helper.reply({ id, result: id });
    }
    expect(await Promise.all(jobs)).toEqual([0, 1, 2, 3, 4]);
  });

  it("sends a request as it stands when its turn comes, not as it was when it joined the line", async () => {
    const worker = await load();
    let readers = 4;
    const jobs = [worker.request(fillers("first")), worker.request({ ...screen("waits"), get readers() { return readers; } })];
    readers = 1;
    spawned.helpers[0]!.reply({ id: 0, result: 0 });
    expect(spawned.helpers[0]!.sent.at(-1)).toEqual({ id: 1, ...screen("waits"), readers: 1 });
    spawned.helpers[0]!.reply({ id: 1, result: 1 });
    await Promise.all(jobs);
  });

  it("reads the screen for a question before what is read unasked, still taking turns with a waiting read", async () => {
    const worker = await load();
    const jobs = [...["1", "2", "3"].map(frames => worker.request(screen(frames), { unasked: () => true })),
      ...[screen("asked 1"), screen("asked 2"), fillers("a")].map(m => worker.request(m))];
    const helper = spawned.helpers[0]!;
    for (const id of [0, 5, 3, 4, 1, 2]) {
      expect(helper.sent.at(-1)!.id).toBe(id);
      helper.reply({ id, result: id });
    }
    expect(await Promise.all(jobs)).toEqual([0, 1, 2, 3, 4, 5]);
  });

  it("starts one helper on the first request and gives it one request at a time, in order", async () => {
    const worker = await load();
    expect(spawned.helpers).toEqual([]);
    const progress: number[] = [];
    const first = worker.request<string>(fillers("a.wav"), { onProgress: done => progress.push(done) });
    const second = worker.request<string>(fillers("b.wav"));
    const [helper] = spawned.helpers;
    expect(spawned.helpers).toHaveLength(1);
    expect(helper!.args.at(-1)).toBe("audio-worker");
    expect(helper!.sent).toEqual([{ id: 0, kind: "fillers", wav: "a.wav", model: "fillers.onnx", origin: 0 }]);
    expect(helper!.held).toBe(true);
    helper!.reply({ id: 0, progress: 0.5 });
    // An answer to a request it isn't on is not this one's.
    helper!.reply({ id: 1, result: "early" });
    helper!.reply({ id: 0, result: "a" });
    expect(await first).toBe("a");
    expect(progress).toEqual([0.5]);
    expect(wavs(helper!)).toEqual(["a.wav", "b.wav"]);
    helper!.reply({ id: 1, error: "No complete PCM audio in the analysis window." });
    await expect(second).rejects.toThrow("No complete PCM audio in the analysis window.");
    expect(spawned.helpers).toHaveLength(1);
    // With nothing left to do it no longer keeps the engine from exiting.
    expect(helper!.held).toBe(false);
  });

  it("writes the helper's notes to the engine's log", async () => {
    const worker = await load();
    const log = worker.log = vi.fn();
    const request = worker.request(fillers("a.wav"));
    spawned.helpers[0]!.reply({ note: "fillers.onnx runs on the GPU (webgpu)" });
    spawned.helpers[0]!.reply({ id: 0, result: [] });
    await request;
    expect(log.mock.calls).toEqual([["[audio] started the audio helper"], ["[audio] fillers.onnx runs on the GPU (webgpu)"]]);
  });

  it("logs each helper's start and exit, with its code or signal and why it went", async () => {
    const worker = await load();
    const log = worker.log = vi.fn();
    const first = worker.request(fillers("a.wav"));
    spawned.helpers[0]!.emit("exit", 1, null);
    await expect(first).rejects.toThrow();
    const stop = new AbortController();
    const second = worker.request(fillers("b.wav"), { signal: stop.signal });
    stop.abort(new Error("stopped"));
    spawned.helpers[1]!.emit("exit", null, "SIGKILL");
    await expect(second).rejects.toThrow("stopped");
    expect(log.mock.calls.map(([line]) => (line as string).replace(/after \S+,/, "after <time>,"))).toEqual([
      "[audio] started the audio helper",
      "[audio] the audio helper exited with code 1 after <time>, while it read a fillers request",
      "[audio] started the audio helper",
      "[audio] the audio helper exited with signal SIGKILL after <time>, stopped to cancel a fillers request",
    ]);
  });

  it("takes a request that is stopped while it waits out of the queue, without disturbing the helper", async () => {
    const worker = await load();
    const stop = new AbortController();
    const first = worker.request(fillers("a.wav"));
    const second = worker.request(fillers("b.wav"), { signal: stop.signal });
    const third = worker.request<string>(fillers("c.wav"));
    stop.abort(new Error("stopped"));
    await expect(second).rejects.toThrow("stopped");
    const [helper] = spawned.helpers;
    expect(helper!.killed).toEqual([]);
    helper!.reply({ id: 0, result: "a" });
    await first;
    expect(wavs(helper!)).toEqual(["a.wav", "c.wav"]);
    helper!.reply({ id: 2, result: "c" });
    expect(await third).toBe("c");
    // One stopped before it was asked never reaches the helper either.
    await expect(worker.request(fillers("d.wav"), { signal: stop.signal })).rejects.toThrow("stopped");
    expect(wavs(helper!)).toEqual(["a.wav", "c.wav"]);
  });

  it("kills the helper to stop the request it is on, and starts another for the next", async () => {
    const worker = await load();
    const stop = new AbortController();
    const first = worker.request(fillers("a.wav"), { signal: stop.signal });
    const second = worker.request<string>(fillers("b.wav"));
    stop.abort(new Error("stopped"));
    const [helper] = spawned.helpers;
    expect(helper!.killed).toEqual(["SIGKILL"]);
    helper!.emit("exit", null, "SIGKILL");
    await expect(first).rejects.toThrow("stopped");
    expect(spawned.helpers).toHaveLength(2);
    expect(wavs(spawned.helpers[1]!)).toEqual(["b.wav"]);
    spawned.helpers[1]!.reply({ id: 1, result: "b" });
    expect(await second).toBe("b");
  });

  it("fails the request a helper was on when it stops, with what it wrote, and starts another for the next", async () => {
    const worker = await load();
    const first = worker.request(fillers("a.wav"));
    const second = worker.request(fillers("b.wav"));
    spawned.helpers[0]!.stderr.emit("data", Buffer.from("Error: Cannot find module 'onnxruntime-node'\n"));
    spawned.helpers[0]!.emit("exit", 1, null);
    await expect(first).rejects.toThrow("Error: Cannot find module 'onnxruntime-node'");
    // The next request has a helper of its own, and one that says nothing gets a plain reason.
    expect(spawned.helpers).toHaveLength(2);
    spawned.helpers[1]!.emit("exit", null, "SIGSEGV");
    await expect(second).rejects.toThrow("The audio helper stopped before it answered.");
    const third = worker.request(fillers("c.wav"));
    expect(spawned.helpers).toHaveLength(3);
    spawned.helpers[2]!.emit("error", new Error("spawn EAGAIN"));
    await expect(third).rejects.toThrow("spawn EAGAIN");
  });

  it("fails a request it can't start or can't send, and goes on to the next", async () => {
    const worker = await load();
    spawned.fail = new Error("spawn ENOENT");
    await expect(worker.request(fillers("a.wav"))).rejects.toThrow("spawn ENOENT");
    spawned.fail = undefined;
    const second = worker.request<string>(fillers("b.wav"));
    const [helper] = spawned.helpers;
    helper!.reply({ id: 1, result: "b" });
    expect(await second).toBe("b");
    helper!.sendError = new Error("channel closed");
    const third = worker.request(fillers("c.wav"));
    const fourth = worker.request<string>(fillers("d.wav"));
    await expect(third).rejects.toThrow("channel closed");
    expect(wavs(helper!)).toEqual(["b.wav", "c.wav", "d.wav"]);
    helper!.reply({ id: 3, result: "d" });
    expect(await fourth).toBe("d");
  });

  it("stops an idle helper after half a minute, and not while requests keep coming", async () => {
    const worker = await load();
    const ask = async (wav: string, id: number, helper: Helper) => {
      const request = worker.request(fillers(wav));
      helper.reply({ id, result: wav });
      await request;
    };
    const first = worker.request(fillers("a.wav"));
    const [helper] = spawned.helpers;
    // One at work is never stopped for being idle.
    vi.advanceTimersByTime(60_000);
    helper!.reply({ id: 0, result: "a" });
    await first;
    vi.advanceTimersByTime(29_000);
    await ask("b.wav", 1, helper!);
    vi.advanceTimersByTime(29_000);
    expect(helper!.killed).toEqual([]);
    vi.advanceTimersByTime(1_000);
    expect(helper!.killed).toEqual([undefined]);
  });

  it("keeps an idle helper while an agent is at work up to 5 minutes, and stops it half a minute after the agent finishes", async () => {
    const worker = await load();
    let atWork = true;
    worker.wanted = () => atWork;
    const first = worker.request(fillers("a.wav"));
    const [helper] = spawned.helpers;
    helper!.reply({ id: 0, result: "a" });
    await first;
    vi.advanceTimersByTime(4 * 60_000 + 30_000);
    expect(helper!.killed).toEqual([]);
    // Finishing before the cap releases it half a minute later.
    atWork = false;
    vi.advanceTimersByTime(30_000);
    expect(helper!.killed).toEqual([undefined]);

    // A long-running agent that never comes back to audio still releases the helper after 5 minutes.
    atWork = true;
    const second = worker.request(fillers("b.wav"));
    helper!.emit("exit", null, "SIGTERM");
    const longIdle = spawned.helpers[1]!;
    longIdle.reply({ id: 1, result: "b" });
    await second;
    vi.advanceTimersByTime(4 * 60_000 + 30_000);
    expect(longIdle.killed).toEqual([]);
    vi.advanceTimersByTime(30_000);
    expect(longIdle.killed).toEqual([undefined]);
  });

  it("keeps the idle speech helper while more is sure to come for it, and still frees it when memory is short", async () => {
    machine.cores = 16;
    machine.gib = 32;
    const worker = await load();
    const ask = async (message: AudioRequest, id: number, helper: number) => {
      const request = worker.request(message);
      spawned.helpers[helper]!.reply({ id, result: "" });
      await request;
    };
    const [release, other] = [worker.keep(() => true), worker.keep(() => true)];
    await ask(fillers("a.wav"), 0, 0);
    await ask(screen("b"), 1, 1);
    vi.advanceTimersByTime(10 * 60_000);
    // The screen reader's helper is nobody's to keep.
    expect(spawned.helpers.map(helper => helper.killed.length)).toEqual([0, 1]);
    release();
    release();
    vi.advanceTimersByTime(60_000);
    expect(spawned.helpers[0]!.killed).toEqual([]);
    other();
    vi.advanceTimersByTime(30_000);
    expect(spawned.helpers[0]!.killed).toEqual([undefined]);

    const again = worker.keep(() => true);
    await ask(fillers("c.wav"), 2, 2);
    expect(worker.releaseIdle()).toBe(true);
    expect(spawned.helpers[2]!.killed).toHaveLength(1);
    again();
  });

  it("frees the speech models half a minute after their last use though footage read ahead keeps the helper going, unless an agent is at work", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const worker = await load();
    let id = 0;
    const answer = async (job: Promise<unknown>) => { spawned.helpers.at(-1)!.reply({ id: id++, result: 1 }); await job; };
    const readAhead = async (seconds: number, unasked = () => true) => {
      for (let i = 0; i < seconds; i++) { vi.advanceTimersByTime(1_000); await answer(worker.request(faces("frames"), { unasked })); }
    };
    await answer(worker.request(fillers("import.wav")));
    await readAhead(29);
    expect(spawned.helpers).toHaveLength(1);
    await readAhead(1);
    expect(spawned.helpers[0]!.killed).toHaveLength(1);
    // The one that took its place has only the model it uses.
    await readAhead(60);
    expect(spawned.helpers).toHaveLength(2);
    // Whoever asks for something doesn't wait for another to start.
    await answer(worker.request(fillers("another.wav")));
    await readAhead(60, () => false);
    expect(spawned.helpers).toHaveLength(2);
    worker.wanted = () => true;
    await answer(worker.request(fillers("pass.wav")));
    await readAhead(60);
    expect(spawned.helpers).toHaveLength(2);
    expect(spawned.helpers[1]!.killed).toHaveLength(0);
    // Past the 5-minute agent idle cap, speech models are freed even if the agent is still active.
    await readAhead(240);
    expect(spawned.helpers).toHaveLength(3);
    expect(spawned.helpers[1]!.killed).toHaveLength(1);
  });

  it("lets a kept helper go half a minute after its memory is wanted elsewhere", async () => {
    const worker = await load();
    let spare = true;
    const release = worker.keep(() => spare);
    const request = worker.request(fillers("a.wav"));
    spawned.helpers[0]!.reply({ id: 0, result: "" });
    await request;
    vi.advanceTimersByTime(10 * 60_000);
    expect(spawned.helpers[0]!.killed).toEqual([]);
    spare = false;
    vi.advanceTimersByTime(30_000);
    expect(spawned.helpers[0]!.killed).toEqual([undefined]);
    release();
  });

  it("does not fail a request made just after the idle helper was stopped when that helper exits", async () => {
    const worker = await load();
    const first = worker.request(fillers("a.wav"));
    const [old] = spawned.helpers;
    old!.reply({ id: 0, result: "a" });
    await first;
    vi.advanceTimersByTime(30_000);
    expect(old!.killed).toEqual([undefined]);
    // The old helper has been told to stop and has not gone yet.
    const second = worker.request<string>(fillers("b.wav"));
    expect(spawned.helpers).toHaveLength(2);
    old!.emit("exit", null, "SIGTERM");
    spawned.helpers[1]!.reply({ id: 1, result: "b" });
    expect(await second).toBe("b");
  });

  it("leaves nothing listening to a request's signal once the request has ended", async () => {
    const worker = await load();
    const stop = new AbortController();
    const listening = () => getEventListeners(stop.signal, "abort").length;
    const first = worker.request(fillers("a.wav"), { signal: stop.signal });
    const second = worker.request(fillers("b.wav"), { signal: stop.signal });
    const third = worker.request(fillers("c.wav"), { signal: stop.signal });
    // One listener for each request: to stop the helper for the one it is on, to leave the queue for the others.
    expect(listening()).toBe(3);
    const [helper] = spawned.helpers;
    helper!.reply({ id: 0, result: "a" });
    await first;
    expect(listening()).toBe(2);
    helper!.reply({ id: 1, error: "failed" });
    await expect(second).rejects.toThrow("failed");
    expect(listening()).toBe(1);
    helper!.emit("exit", 1, null);
    await expect(third).rejects.toThrow("The audio helper stopped before it answered.");
    expect(listening()).toBe(0);
  });
});

describe("the helper's side", () => {
  type Sent = { id?: number; result?: unknown; error?: string; progress?: number; note?: string };
  const ours = (message: unknown): message is Sent => !!message && typeof message === "object" && ("note" in message || "id" in message);

  /** Starts the helper's loop in this process, and returns how to send it a request and what it answered. */
  async function serve() {
    const { serveAudioWorker } = await import("./audioWorker.js");
    const handlers: Record<string, (message?: unknown) => void> = {};
    const listen = vi.spyOn(process, "on").mockImplementation(((event: string, handler: (message?: unknown) => void) => { handlers[event] = handler; return process; }) as never);
    serveAudioWorker();
    listen.mockRestore();
    // The test runner talks to its own parent over the same channel: only the helper's answers are kept back.
    const sent: Sent[] = [];
    const send = process.send, connected = Object.getOwnPropertyDescriptor(process, "connected");
    process.send = ((message: unknown, ...rest: unknown[]) => ours(message) ? (sent.push(message), true) : (send as (...args: unknown[]) => boolean).call(process, message, ...rest)) as never;
    Object.defineProperty(process, "connected", { value: true, configurable: true });
    const restore = () => {
      process.send = send;
      if (connected) Object.defineProperty(process, "connected", connected);
      else delete (process as { connected?: boolean }).connected;
    };
    return { handlers, sent, restore };
  }

  it("answers requests one at a time in the order they came, with progress, notes and each failure's reason", async () => {
    const uhm = await import("./uhm.js"), align = await import("./wordAlign.js");
    const order: string[] = [];
    let release!: () => void;
    const fillers = vi.spyOn(uhm, "runFillerWorker").mockImplementation(async (wav, _model, origin, sessions) => {
      order.push(`fillers ${wav} began`);
      if (wav === "a.wav") await new Promise<void>(resolve => { release = resolve; });
      if (wav === "bad.wav") throw new Error("No complete PCM audio in the analysis window.");
      if (wav === "odd.wav") throw "out of memory";
      sessions!.tell("fillers.onnx runs on the GPU (webgpu)");
      order.push(`fillers ${wav} done`);
      return [{ start: origin, end: origin + 1, confidence: 1 }];
    });
    const aligner = vi.spyOn(align, "runAlignWorker").mockImplementation(async (wav, _model, _request, onProgress) => {
      order.push(`align ${wav}`);
      onProgress?.(0.5);
      return [[null]];
    });
    const { handlers, sent, restore } = await serve();
    try {
      handlers.message!({ id: 4, kind: "fillers", wav: "a.wav", model: "fillers.onnx", origin: 10 });
      handlers.message!({ id: 5, kind: "fillers", wav: "bad.wav", model: "fillers.onnx", origin: 0 });
      handlers.message!({ id: 6, kind: "fillers", wav: "odd.wav", model: "fillers.onnx", origin: 0 });
      handlers.message!({ id: 7, kind: "align", wav: "b.wav", model: "aligner.onnx", request: "b.json" });
      // Native inference blocks the helper, so the second request waits for the first to end.
      await vi.waitFor(() => expect(order).toEqual(["fillers a.wav began"]));
      release();
      await vi.waitFor(() => expect(sent.at(-1)).toEqual({ id: 7, result: [[null]] }));
      expect(order).toEqual(["fillers a.wav began", "fillers a.wav done", "fillers bad.wav began", "fillers odd.wav began", "align b.wav"]);
      expect(sent).toEqual([
        { note: "fillers.onnx runs on the GPU (webgpu)" },
        { id: 4, result: [{ start: 10, end: 11, confidence: 1 }] },
        { id: 5, error: "No complete PCM audio in the analysis window." },
        { id: 6, error: "out of memory" },
        { id: 7, progress: 0.5 },
        { id: 7, result: [[null]] },
      ]);
      // Both models share the helper's open sessions.
      expect(aligner.mock.calls[0]![4]).toBe(fillers.mock.calls[0]![3]);
      expect(aligner.mock.calls[0]!.slice(0, 3)).toEqual(["b.wav", "aligner.onnx", "b.json"]);
    } finally { restore(); vi.restoreAllMocks(); }
  });

  it("hands on how many batches of screen text may be read at once", async () => {
    const text = await import("./screenTextModel.js");
    const read = vi.spyOn(text, "runScreenTextWorker").mockResolvedValue([[]]);
    const { handlers, sent, restore } = await serve();
    try {
      handlers.message!({ id: 1, ...screen("a.rgb"), readers: 4 });
      handlers.message!({ id: 2, ...screen("b.rgb") });
      await vi.waitFor(() => expect(sent).toEqual([{ id: 1, result: [[]] }, { id: 2, result: [[]] }]));
      expect(read.mock.calls.map(args => [args[0], args[7]])).toEqual([["a.rgb", 4], ["b.rgb", undefined]]);
    } finally { restore(); vi.restoreAllMocks(); }
  });

  it("goes when the engine does, without winding down threads that run a model", async () => {
    const { handlers, restore } = await serve();
    try {
      const kill = vi.spyOn(process, "kill").mockReturnValue(true), exit = vi.spyOn(process, "exit").mockImplementation((() => {}) as never);
      handlers.disconnect!();
      expect(kill).toHaveBeenCalledWith(process.pid, "SIGKILL");
      expect(exit).not.toHaveBeenCalled();
    } finally { restore(); vi.restoreAllMocks(); }
  });
});
