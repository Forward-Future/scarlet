/**
 * The CrisperWhisper adapter kept running between requests, with its model loaded.
 *
 * Started fresh for every window, each run of the adapter started Python, imported torch and moved 3 GB of weights to
 * the GPU before it read anything, and a dialogue pass's short readings each paid that again. The worker starts on the
 * first request, reads one at a time, and releases its macOS admission slot between requests so an idle worker never
 * blocks another library. It exits after a minute without a request (or after five minutes even while an agent is at
 * work in `audioWorker.wanted`, so long non-ASR runs don't pin GPU weights indefinitely). A request that fails ends the
 * worker on its side, and the next request starts another.
 *
 * A Mac with room for two models (`secondCrisperFits`) can have a second worker while the first is busy. On an M3 Ultra
 * 16 minutes of speech took 67 s in one and 38 s in two, with the same words (2026-12-16). It is only ever a head
 * start: a reading it can't do goes back to the first, next in line, as if the second had never had it, or fails for a
 * reader that has it queued elsewhere (`ahead: "second"`, a pass's first page). It is started
 * only to read ahead, since loading its model takes about ten seconds, gets no work while the editor is active, and
 * stops ten seconds after its last reading so its 5 GB go back.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { totalmem } from "node:os";
import type { Readable } from "node:stream";
import { mediaToolLaunchError } from "@scarlet/render";
import { clip, humanDuration } from "../logText.js";
import { FfmpegError } from "../render/ffmpeg.js";
import { editorFirst, type StillBackground } from "../services/editorFirst.js";
import { audioWorker } from "./audioWorker.js";

export interface CrisperRequest {
  /** How the worker is started: one serves only requests that would start it the same way. */
  binary: string;
  args: string[];
  wav: string;
  /** The adapter writes `out`.json, as with `-of out`. */
  out: string;
  language: string;
  progress: boolean;
  /**
   * Read before its turn, while what comes before it is still being read: everything else that waits goes first, and
   * there is enough of it to start a second worker for. `"second"`: only the second worker reads it, before other
   * readings ahead, and it fails when that worker can't. It is never the first's, whose reader has it queued elsewhere.
   */
  ahead?: boolean | "second";
  signal?: AbortSignal;
  /** Each line the adapter writes to stderr while it reads this request. */
  onStderrLine?: (line: string) => void;
  /** Where the worker's start and exit go: the request that starts a worker gives it this for its life. */
  log?: (message: string) => void;
}

/** `why`: what the engine stopped it for, for the line its exit leaves in the log. */
type Worker = { key: string; child: ChildProcess; args: string[]; errors: string; failure?: string; kill?: ReturnType<typeof setTimeout>;
  log?: (message: string) => void; startedAt: number; why?: string };
type Job = { id: number; key: string; request: CrisperRequest; resolve(): void; reject(error: unknown): void; worker?: Worker;
  cancel?: () => void; background?: StillBackground; replied?: boolean; stderrEnded?: boolean;
  /** Whether its worker is waiting for memory, unknown until it says something, and how much longer the second may. */
  waiting?: boolean; patience?: ReturnType<typeof setTimeout>;
  /** The first has been silent long enough to have its memory (CLAIMED_MS). */
  claimed?: boolean;
  /** The second worker had it and couldn't read it, so it is the first's. */
  givenBack?: boolean };
/** One of the two workers, and the reading it is on. */
type Seat = { worker?: Worker; current?: Job; idle?: ReturnType<typeof setTimeout> };

const IDLE_MS = 60_000;
/** Even while an agent is at work, stop an idle worker after 5 minutes so ~3.8 GiB of GPU weights aren't pinned indefinitely. */
const AGENT_IDLE_LIMIT = 5;
/** The second worker's, whoever is at work: the next reading ahead comes at once or not at all. */
const SECOND_IDLE_MS = 10_000;
/** The second worker waits this long for memory before the first reads what it was given. */
const MEMORY_WAIT_MS = 5_000;
/**
 * The first has its memory once it has been silent this long. The adapter claims that before it loads anything, and
 * when it had to wait it said so within 0.3 s (5 s on a Mac at a load of 140). Loading its model took another 13 to
 * 26 s of an import (2026-12-16), which the second needn't wait out.
 */
const CLAIMED_MS = 3_000;
/**
 * How long none is tried again after the second couldn't read: twice as long each time, up to half an hour, until one
 * of its readings comes through. Other programs can have the memory for as long as a whole import takes.
 */
const GIVEN_BACK_MS = 60_000;
const GIVEN_BACK_DOUBLES = 5;
/** How often readings that wait look again for an editor who has stopped. */
const LOOK_AGAIN_MS = 2_000;
/** What the adapter says when other programs, or another worker, have the memory its model needs. */
const WAITS_FOR_MEMORY = /^(?:crisperwhisper|local transcription) waiting for memory/;
/** The adapter goes on without the GPU, on the CPU, where words can come out differently. */
const LOST_GPU = /^crisperwhisper fallback = /;
/** From here the adapter lets two of its runs load their models at once (ASR_MAX_SLOTS and ASR_WORKER_BUDGET in crisper_cli.py). */
const SECOND_WORKER_MEMORY = 48 * 1024 ** 3;

/** Whether this computer has room for a second worker. */
export function secondCrisperFits(platform: string = process.platform, memory = totalmem()) {
  return platform === "darwin" && memory >= SECOND_WORKER_MEMORY;
}

/**
 * The line an adapter writes on stderr, after everything else it wrote for a request and before its reply, when the
 * reply says `stderr_end`. Stdout and stderr are read separately (on Windows the reply often comes first), so a request
 * is done only once both have arrived: its last stderr lines are its own, not dropped or given to the next request.
 */
const STDERR_END = /^scarlet-crisper-end (-?\d+)$/;
const first: Seat = {}, second: Seat = {};
let next = 0;
const queue: Job[] = [];
/** While this runs the second worker is given nothing: the editor was active, or it couldn't read what it had. */
let aside: ReturnType<typeof setTimeout> | undefined;
/** How many times running it couldn't. */
let givenBack = 0;

export function lines(stream: Readable, each: (line: string) => void) {
  let rest = "";
  stream.on("data", (data: Buffer) => {
    rest += data.toString("utf8");
    let nl: number;
    while ((nl = rest.indexOf("\n")) >= 0) {
      each(rest.slice(0, nl).trim());
      rest = rest.slice(nl + 1);
    }
  });
  stream.on("end", () => {
    const final = rest.trim();
    rest = "";
    if (final) each(final);
  });
}

export const tail = (errors: string) => errors.trim().split("\n").slice(-6).join("\n");

function start(seat: Seat, request: CrisperRequest, key: string): Worker {
  const { binary, args } = request;
  const child = spawn(binary, args, { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
  const started: Worker = { key, child, args, errors: "", log: request.log, startedAt: Date.now() };
  const named = `the CrisperWhisper worker${child.pid !== undefined ? ` (pid ${child.pid})` : ""}`;
  // A program that couldn't be started has no pid, and its error says so.
  if (child.pid !== undefined) started.log?.(`[transcribe] started ${named}`);
  // Background work's readings yield to the editor, as each run of the adapter did. Where a page of a pass can wait here
  // behind a transcript's window rather than in the audio lane, the window doesn't yield while one does.
  if (child.pid !== undefined) {
    const release = editorFirst.adopt(child.pid, () => seat.current?.worker === started && !!seat.current.background?.()
      && !(crisperWorker.roomForTwo && queue.some(job => !job.background?.())));
    child.once("exit", release);
    child.once("error", release);
  }
  lines(child.stderr!, line => {
    const end = STDERR_END.exec(line);
    if (end) {
      const job = seat.current;
      if (job?.worker !== started || Number(end[1]) !== job.id) return;
      job.stderrEnded = true;
      if (job.replied) finish(seat, job, () => job.resolve());
      return;
    }
    started.errors = (started.errors + line + "\n").slice(-16000);
    const job = seat.current;
    if (job?.worker !== started) return;
    job.request.onStderrLine?.(line);
    noteMemory(seat, job, WAITS_FOR_MEMORY.test(line));
    if (seat === second && LOST_GPU.test(line)) giveBack("stopped after it lost the GPU");
  });
  lines(child.stdout!, line => {
    const job = seat.current;
    if (!line || job?.worker !== started) return;
    let reply: { id?: number; ok?: boolean; error?: string; stderr_end?: boolean };
    try { reply = JSON.parse(line); } catch { return; }
    if (reply.id !== job.id) return;
    if (reply.ok) {
      // An adapter from before the marker says nothing about its stderr, and its reply is the end of the request.
      job.replied = true;
      if (seat === second) givenBack = 0;
      if (!reply.stderr_end || job.stderrEnded) finish(seat, job, () => job.resolve());
      return;
    }
    // The worker exits after an error reply. Detach it now so nothing queued is sent to it, and wait for close so
    // stderr's traceback has finished arriving before we report the failure.
    if (seat.worker === started) seat.worker = undefined;
    started.failure = reply.error ?? "no reason given";
    child.stdin?.end();
    started.kill = setTimeout(() => child.kill("SIGKILL"), 1_000);
    started.kill.unref?.();
  });
  // Writing to a worker that has just exited fails; its close says why.
  child.stdin!.on("error", () => {});
  const stopped = (why: () => Error) => {
    clearTimeout(started.kill);
    if (seat.worker === started) seat.worker = undefined;
    const job = seat.current;
    if (job?.worker !== started) return;
    const { signal } = job.request;
    // Whatever stopped the second by itself, the first may still read this. Its failure is the one to report.
    if (seat === second && !signal?.aborted && started.why === undefined) return giveBack();
    finish(seat, job, () => job.reject(signal?.aborted ? signal.reason : why()));
  };
  child.on("error", error => {
    started.log?.(`[transcribe] ${named} failed${child.pid === undefined ? " to start" : ""}: ${clip(error.message)}`);
    stopped(() => new FfmpegError(mediaToolLaunchError(binary, error, `${binary} failed to start: ${error.message}`), args, started.errors));
  });
  child.on("close", (code, signal) => {
    // A worker that never started has no exit worth a line of its own.
    if (child.pid !== undefined) {
      const job = seat.current?.worker === started ? seat.current : undefined;
      const why = started.failure !== undefined ? "after the adapter reported a failure" : started.why ?? (job ? "while it read a recording" : "on its own");
      started.log?.(`[transcribe] ${named} exited with ${signal ? `signal ${signal}` : `code ${code}`} after ${humanDuration(Date.now() - started.startedAt)}, ${why}`);
    }
    stopped(() => started.failure !== undefined
      ? new FfmpegError(`${binary} failed: ${started.failure}\n${tail(started.errors)}`, args, started.errors)
      : new FfmpegError(`${binary} exited with ${signal ? `signal ${signal}` : `code ${code}`}: ${tail(started.errors)}`, args, started.errors));
  });
  return started;
}

/** An idle worker never keeps the engine from exiting, and it exits itself when the engine goes. One at work is waited for. */
function hold(target: Worker, working: boolean) {
  const { child } = target;
  for (const handle of [child, child.stdin, child.stdout, child.stderr] as Array<{ ref?(): void; unref?(): void } | null>) {
    (working ? handle?.ref : handle?.unref)?.call(handle);
  }
}

function stop(seat: Seat, why = "stopped") {
  const stopping = seat.worker;
  seat.worker = undefined;
  if (stopping) stopping.why ??= why;
  return stopping?.child.kill() ?? false;
}

function finish(seat: Seat, job: Job, settle: () => void) {
  if (seat.current !== job) return;
  seat.current = undefined;
  clearTimeout(job.patience);
  job.cancel?.();
  settle();
  pump();
  rest(seat);
}

/** A worker with nothing to read waits a while for more, and then stops. */
function rest(seat: Seat) {
  if (!seat.worker || seat.current) return;
  hold(seat.worker, false);
  let minutes = 0;
  const wait = () => {
    seat.idle = setTimeout(() => {
      if (seat === second) return void stop(seat, "stopped after 10 seconds idle");
      minutes++;
      if (seat.worker && audioWorker.wanted?.() && minutes < AGENT_IDLE_LIMIT) return wait();
      stop(seat, minutes > 1 ? `stopped after ${minutes} minutes idle` : "stopped after a minute idle");
    }, seat === second ? SECOND_IDLE_MS : IDLE_MS);
    seat.idle.unref?.();
  };
  wait();
}

/** Put a job in the queue, which it leaves if it is cancelled before a worker takes it. */
function enqueue(job: Job, at: number) {
  const { signal } = job.request;
  const dequeue = () => {
    const index = queue.indexOf(job);
    if (index < 0) return;
    queue.splice(index, 1);
    job.reject(signal!.reason);
  };
  signal?.addEventListener("abort", dequeue, { once: true });
  job.cancel = () => signal?.removeEventListener("abort", dequeue);
  queue.splice(at, 0, job);
}

/** Give the second worker nothing for a while, then look at what waits again. */
function standAside(ms: number) {
  clearTimeout(aside);
  aside = setTimeout(() => { aside = undefined; pump(); }, ms);
  aside.unref?.();
}

/** Stop the second worker, and have the first read what it was on, next. A cancelled reading ends with the worker, which the cancel has stopped. */
function giveBack(why?: string) {
  const { worker, current: job } = second;
  if (job?.request.signal?.aborted) return;
  second.worker = second.current = undefined;
  clearTimeout(second.idle);
  if (worker && why) {
    worker.why ??= why;
    worker.child.kill("SIGKILL");
  }
  standAside(GIVEN_BACK_MS * 2 ** Math.min(givenBack++, GIVEN_BACK_DOUBLES));
  if (!job) return;
  clearTimeout(job.patience);
  job.cancel?.();
  if (job.request.ahead === "second") job.reject(new Error("The second CrisperWhisper worker couldn't read this."));
  else {
    job.waiting = job.replied = job.stderrEnded = undefined;
    job.givenBack = true;
    enqueue(job, 0);
  }
  pump();
}

/**
 * The first worker comes first for memory. The second asks for some only once the first has its own. When the first has
 * to wait, the second gives up what it has. The second gives up a reading that waits longer than MEMORY_WAIT_MS, or
 * that the first is free to read, so it is read no later than if there had been one worker.
 */
function noteMemory(seat: Seat, job: Job, waiting: boolean) {
  const had = job.waiting === false;
  job.waiting = waiting;
  clearTimeout(job.patience);
  if (!waiting) {
    if (seat === first && !had) pump();
    return;
  }
  if (seat === first) {
    if (!second.worker) return;
    // One whose reply is in was read, and only the last lines about it are still to come.
    const read = second.current;
    if (read?.replied) finish(second, read, () => read.resolve());
    // The adapter drops the model the first had loaded while it waits, so this costs more than a try that found no room.
    givenBack += 2;
    giveBack("stopped to leave its memory to the first");
  } else if (!first.current) giveBack("stopped once the first could read instead");
  else {
    job.patience = setTimeout(() => giveBack("stopped after 5 seconds without memory"), MEMORY_WAIT_MS);
    job.patience.unref?.();
  }
}

/** What the second worker reads now: anything that waits once its model is loaded, and until then only a reading ahead. */
function forSecond() {
  if (!crisperWorker.roomForTwo || aside || second.current || !first.current) return;
  if (first.current.waiting ?? !first.current.claimed) return;
  const at = queue.findIndex(job => !job.givenBack && (job.request.ahead || second.worker?.key === job.key));
  if (at < 0) return;
  // The editor may stop while the first is minutes from done, and nothing else would ask again until then.
  if (editorFirst.editorActive()) return standAside(LOOK_AGAIN_MS);
  return queue.splice(at, 1)[0];
}

function pump() {
  if (!first.current) {
    // The first is free before the second has its memory: it reads that one, as it would have.
    if (second.current?.waiting && !second.current.request.signal?.aborted) return giveBack("stopped once the first could read instead");
    const at = queue.findIndex(waiting => waiting.request.ahead !== "second");
    if (at >= 0) give(first, queue.splice(at, 1)[0]!);
  }
  const ahead = forSecond();
  if (ahead) give(second, ahead);
}

function give(seat: Seat, job: Job) {
  clearTimeout(seat.idle);
  seat.current = job;
  job.cancel?.();
  const { key, request } = job;
  try {
    if (seat.worker && seat.worker.key !== key) stop(seat, "replaced by one started another way");
    const target = job.worker = seat.worker ??= start(seat, request, key);
    hold(target, true);
    // What the adapter writes from here on is about this request, and is what a failure reports.
    target.errors = "";
    // Killing the worker is the only way to stop a reading under way. The next request starts another.
    const abort = () => {
      if (seat.worker === target) seat.worker = undefined;
      target.why ??= "stopped to cancel a reading";
      target.child.kill("SIGKILL");
    };
    request.signal?.addEventListener("abort", abort, { once: true });
    job.cancel = () => request.signal?.removeEventListener("abort", abort);
    if (seat === first && crisperWorker.roomForTwo) {
      job.patience = setTimeout(() => { job.claimed = true; pump(); }, CLAIMED_MS);
      job.patience.unref?.();
    }
    editorFirst.check();
    target.child.stdin!.write(JSON.stringify({ id: job.id, wav: request.wav, out: request.out, language: request.language, progress: request.progress }) + "\n");
  } catch (error) {
    finish(seat, job, () => job.reject(error));
  }
}

export const crisperWorker = {
  /** Whether a second worker may read beside the first. Decided by the computer; tests set it. */
  roomForTwo: secondCrisperFits(),
  /** Read one WAV in a worker. Aborting stops the reading, and the worker with it. */
  transcribe(request: CrisperRequest): Promise<void> {
    const { signal } = request;
    if (signal?.aborted) return Promise.reject(signal.reason);
    return new Promise<void>((resolve, reject) => {
      const job: Job = { id: next++, key: [request.binary, ...request.args].join("\0"), request, resolve, reject, background: editorFirst.current() };
      const before = request.ahead === true ? -1
        : queue.findIndex(other => (request.ahead ? other.request.ahead === true : other.request.ahead) && !other.givenBack);
      enqueue(job, before < 0 ? queue.length : before);
      pump();
    });
  },
  /** Whether every worker has said that it has the memory for what it reads, or one has yet to. Nothing while none reads. */
  memory(): "held" | "wanted" | undefined {
    const reading = [first, second].flatMap(({ current }) => current ?? []);
    if (!reading.length) return undefined;
    return reading.every(job => job.waiting === false) ? "held" : "wanted";
  },
  releaseIdle() {
    return [first, second].map(seat => {
      if (!seat.worker || seat.current) return false;
      clearTimeout(seat.idle);
      return stop(seat, "stopped while idle to free memory");
    }).some(Boolean);
  },
  /** Stop the workers now, between requests or in the middle of one. */
  stop() {
    clearTimeout(aside);
    aside = undefined;
    givenBack = 0;
    for (const seat of [second, first]) {
      const target = seat.worker;
      stop(seat);
      target?.child.kill("SIGKILL");
    }
  },
};
