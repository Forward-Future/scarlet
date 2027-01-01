/**
 * Helpers keep the aligner, the filler model, the screen-text reader and the face detector loaded between requests.
 *
 * A dialogue pass asks for both once per scan page, 120 times for two hour-long recordings. Started fresh each
 * time, a process spent about a second starting Node, loading ONNX Runtime and reading the weights before it
 * inferred anything: filler detection took 1.3 s a page with 0.4 s of it inference on the GPU. The helper starts on
 * the first request, takes one request at a time, and exits after half a minute without one, which frees the models'
 * memory. It stays while an agent is at work, whose requests come a turn apart: on 2026-11-14 a pass's filler reads
 * took 1-3 s each time the helper had gone in between, and 1-9 ms otherwise. Inference stays out of the engine's own
 * process, which serves playback.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { availableParallelism, totalmem } from "node:os";
import { isSea } from "node:sea";
import { fileURLToPath } from "node:url";
import { clip, humanDuration } from "../logText.js";
import { editorFirst, type StillBackground } from "../services/editorFirst.js";

export type AudioRequest =
  /** `request`: a file holding an AlignRequest (wordAlign.ts). `wav` may be empty when the recording's store has every window. */
  | { kind: "align"; wav: string; model: string; request: string }
  /** `origin`: source seconds of the start of `wav`. */
  | { kind: "fillers"; wav: string; model: string; origin: number }
  /** `frames`: packed RGB frames of `width` by `height`, one after another (screenTextModel.ts). `readers`: how many batches of lines may be read at once.
   * `places`: with where each letter sits. */
  | { kind: "screenText"; frames: string; width: number; height: number; finder: string; reader: string; letters: string; readers?: number; places?: boolean }
  /** `frames`: packed RGB frames of `width` by `height`, one after another, each side at most 640 (faceModel.ts). */
  | { kind: "faces"; frames: string; width: number; height: number; model: string; eyes?: { mesh: string; blendshapes: string } };

type Reply = { id: number; result?: unknown; error?: string; progress?: number } | { note: string };
/**
 * `worker`: the helper the job was sent to. `cancel`: stops listening to its signal, in the queue and then at work.
 * `background`: the request is background work's (editorFirst.ts), such as an import's word alignment.
 */
type Job = RequestOptions & { id: number; message: AudioRequest;
  resolve(value: unknown): void; reject(error: unknown): void; cancel?: () => void; worker?: ChildProcess; background?: StillBackground };

const IDLE_MS = 30_000;
/** Even while an agent is at work, stop an idle helper after 5 minutes so speech/OCR models aren't pinned indefinitely (matches crisperWorker.ts). */
const AGENT_IDLE_TICKS = 10;
const AGENT_IDLE_MS = IDLE_MS * AGENT_IDLE_TICKS;
/** Requests that load the speech models: with them a helper holds 3.1-3.4 GB, and with the face detector alone 0.2 (2026-12-16). */
const SPEECH: ReadonlySet<AudioRequest["kind"]> = new Set(["align", "fillers"]);
let next = 0;
/** `unasked`: whether nothing has asked yet for what this is for, a recording read ahead. It lets every other request go first. */
type RequestOptions = { signal?: AbortSignal; onProgress?: (done: number) => void; unasked?: () => boolean };

/** `kept`: whether more requests are sure to come, however long it takes. */
function helperQueue(kept = () => false) {
  let child: ChildProcess | undefined;
  let errors = "";
  let current: Job | undefined;
  let idle: ReturnType<typeof setTimeout> | undefined;
  /** When the helper last finished with its speech models, if it has loaded them. */
  let spoke: number | undefined;
  const queue: Job[] = [];
  /** Why the engine stopped a helper, for the line its exit leaves in the log. */
  const stopping = new WeakMap<ChildProcess, string>();

  const named = (worker: ChildProcess) => `the audio helper${worker.pid !== undefined ? ` (pid ${worker.pid})` : ""}`;

  function start() {
    const args = isSea() ? [] : [fileURLToPath(new URL("../../dist/cli.js", import.meta.url))];
    const started = spawn(process.execPath, [...args, "audio-worker"], { windowsHide: true, stdio: ["ignore", "ignore", "pipe", "ipc"] });
    errors = "";
    spoke = undefined;
    const startedAt = Date.now();
    audioWorker.log?.(`[audio] started ${named(started)}`);
    // The helper serves background work and a pass's alike: it yields to the editor while its request is background work's.
    if (started.pid !== undefined) {
      const release = editorFirst.adopt(started.pid, () => current?.worker === started && !!current.background?.());
      started.once("exit", release);
      started.once("error", release);
    }
    started.stderr!.on("data", (data: Buffer) => { errors = (errors + data.toString("utf8")).slice(-4000); });
    started.on("message", (reply: Reply) => {
      if ("note" in reply) return audioWorker.log?.(`[audio] ${reply.note}`);
      const job = current;
      if (!job || reply.id !== job.id) return;
      if (reply.progress !== undefined) return job.onProgress?.(reply.progress);
      finish(job, () => reply.error !== undefined ? job.reject(new Error(reply.error)) : job.resolve(reply.result));
    });
    const stopped = (error?: Error) => {
      if (child === started) child = undefined;
      const job = current;
      // A helper stopped for being idle can exit after the next request has started another: that job is not its own.
      if (job && job.worker === started) finish(job, () => job.reject(job.signal?.aborted ? job.signal.reason : error ?? new Error(errors.trim() || "The audio helper stopped before it answered.")));
    };
    started.on("error", error => {
      audioWorker.log?.(`[audio] ${named(started)} failed: ${clip(error.message)}`);
      stopped(error);
    });
    started.on("exit", (code, signal) => {
      const job = current?.worker === started ? current : undefined;
      const why = stopping.get(started) ?? (job ? `while it read a ${job.message.kind} request` : "on its own");
      audioWorker.log?.(`[audio] ${named(started)} exited with ${signal ? `signal ${signal}` : `code ${code}`} after ${humanDuration(Date.now() - startedAt)}, ${why}`);
      stopped();
    });
    return started;
  }

  /** An idle helper never keeps the engine from exiting, and it exits itself when the engine goes. One at work is waited for. */
  function hold(worker: ChildProcess, working: boolean) {
    const handles = [worker, worker.channel, worker.stderr] as Array<{ ref?(): void; unref?(): void } | null | undefined>;
    for (const handle of handles) (working ? handle?.ref : handle?.unref)?.call(handle);
  }

  function finish(job: Job, settle: () => void) {
    if (current !== job) return;
    current = undefined;
    if (SPEECH.has(job.message.kind)) spoke = performance.now();
    job.cancel?.();
    settle();
    pump(job.message.kind === "screenText");
  }

  function foregroundRead(job: Job) {
    if (job.message.kind === "screenText") return false;
    try { return !job.background?.(); }
    catch { return false; }
  }

  function pump(afterScreen = false) {
    if (current) return;
    clearTimeout(idle);
    const head = Math.max(0, queue.findIndex(job => !job.unasked?.()));
    // Screen batches can take many seconds each. Let one waiting read through between them.
    // Always return to the queue head afterwards, preserving screen order and preventing starvation.
    const nextRead = afterScreen && queue[head]?.message.kind === "screenText" ? queue.findIndex(foregroundRead) : -1;
    const job = queue.splice(nextRead < 0 ? head : nextRead, 1)[0];
    if (!job) {
      if (child) hold(child, false);
      let idleTicks = 0;
      const rest = () => {
        idle = setTimeout(() => {
          if (child && kept()) { idleTicks = 0; return rest(); }
          idleTicks++;
          if (child && audioWorker.wanted?.() && idleTicks < AGENT_IDLE_TICKS) return rest();
          if (child) {
            stopping.set(child, idleTicks > 1
              ? `stopped after ${humanDuration(idleTicks * IDLE_MS)} idle`
              : "stopped after half a minute idle");
          }
          child?.kill();
          child = undefined;
        }, IDLE_MS);
        idle.unref?.();
      };
      rest();
      return;
    }
    current = job;
    job.cancel?.();
    try {
      // Footage read ahead can keep a helper from ever being idle. Its speech models go after half a minute all the same
      // (or after 5 minutes even while an agent is at work), and only another process gives their memory back.
      const speechLimit = audioWorker.wanted?.() ? AGENT_IDLE_MS : IDLE_MS;
      if (child && spoke !== undefined && job.unasked?.() && !SPEECH.has(job.message.kind) && !kept() && performance.now() - spoke >= speechLimit) {
        stopping.set(child, "stopped to free its speech models' memory");
        child.kill();
        child = undefined;
      }
      const worker = job.worker = child ??= start();
      hold(worker, true);
      // Killing the helper is the only way to stop native inference. The next request starts another.
      const abort = () => {
        if (child === worker) child = undefined;
        stopping.set(worker, `stopped to cancel a ${job.message.kind} request`);
        worker.kill("SIGKILL");
      };
      job.signal?.addEventListener("abort", abort, { once: true });
      job.cancel = () => job.signal?.removeEventListener("abort", abort);
      editorFirst.check();
      // Copied only now, so a request can say what suits this moment (screenText.ts).
      worker.send({ id: job.id, ...job.message }, error => {
        if (error) audioWorker.log?.(`[audio] couldn't send a ${job.message.kind} request to ${named(worker)}: ${clip(error.message)}`);
        if (error) finish(job, () => job.reject(error));
      });
    } catch (error) {
      audioWorker.log?.(`[audio] couldn't start the audio helper for a ${job.message.kind} request: ${clip(error instanceof Error ? error.message : String(error))}`);
      finish(job, () => job.reject(error));
    }
  }

  function releaseIdle() {
    if (!child || current || queue.length) return false;
    clearTimeout(idle);
    stopping.set(child, "stopped while idle to free memory");
    const stopped = child.kill();
    child = undefined;
    return stopped;
  }

  function request<T>(message: AudioRequest, options: RequestOptions = {}): Promise<T> {
    const { signal } = options;
    if (signal?.aborted) return Promise.reject(signal.reason);
    return new Promise<T>((resolve, reject) => {
      const job: Job = { ...options, id: next++, message, resolve: resolve as (value: unknown) => void, reject,
        background: editorFirst.current() };
      const dequeue = () => {
        const index = queue.indexOf(job);
        if (index < 0) return;
        queue.splice(index, 1);
        reject(signal!.reason);
      };
      signal?.addEventListener("abort", dequeue, { once: true });
      job.cancel = () => signal?.removeEventListener("abort", dequeue);
      queue.push(job);
      pump();
    });
  }
  return { request, releaseIdle };
}

const keepers = new Set<{ kept: () => boolean }>();
// A minute of screen text can occupy the helper for tens of seconds while a dialogue scan
// waits for a fraction of a second of speech analysis. Where there is room, give the screen
// reader its own turn in parallel. Each process still starts only on demand and loads only
// the models it uses. Smaller machines share one process and alternate between batches.
const speech = helperQueue(() => [...keepers].some(keeper => keeper.kept()));
const screen = availableParallelism() >= 8 && totalmem() >= 16 * 1024 ** 3 ? helperQueue() : speech;

export const audioWorker = {
  /** Where the helper's notes go: which processor each model runs on, and why a GPU was given up. */
  log: undefined as ((message: string) => void) | undefined,
  /** Whether more requests are likely soon, which keeps an idle helper and its loaded models. */
  wanted: undefined as (() => boolean) | undefined,
  /**
   * Keep the speech helper and its models loaded while idle until the returned release is called: a recording's words
   * are still being recognized, and are placed on its audio next. Starting it again took 9 s of an import (2026-12-16).
   * While `kept` says no it goes after half a minute, as ever.
   */
  keep(kept: () => boolean): () => void {
    const keeper = { kept };
    keepers.add(keeper);
    return () => { keepers.delete(keeper); };
  },
  /** Whether screen text is read in a helper of its own, so it holds up nothing speech needs. */
  get screenApart() { return screen !== speech; },
  releaseIdle() {
    const released = speech.releaseIdle();
    return (screen !== speech && screen.releaseIdle()) || released;
  },
  /** Run one request in the helper. Aborting stops it, and the helper with it. */
  request<T>(message: AudioRequest, options?: RequestOptions): Promise<T> {
    return (message.kind === "screenText" ? screen : speech).request<T>(message, options);
  },
};

/** The helper's side: answer requests in order until the engine goes away. */
export function serveAudioWorker() {
  const ready = Promise.all([import("./uhm.js"), import("./wordAlign.js"), import("./screenTextModel.js"), import("./faceModel.js")]);
  let sessions: import("./uhm.js").Sessions | undefined;
  let chain: Promise<void> = Promise.resolve();
  // The engine can go while a model holds this process, which then hears of it only after its next answer. The callback
  // takes the refusal of that answer, and `disconnect` ends the helper.
  const send = (reply: Reply) => { if (process.connected) process.send!(reply, () => {}); };
  process.on("message", (message: AudioRequest & { id: number }) => {
    chain = chain.then(async () => {
      try {
        const [uhm, align, screen, faces] = await ready;
        sessions ??= new uhm.Sessions(note => send({ note }));
        const result = message.kind === "align"
          ? await align.runAlignWorker(message.wav, message.model, message.request, progress => send({ id: message.id, progress }), sessions)
          : message.kind === "screenText"
            ? await screen.runScreenTextWorker(message.frames, message.width, message.height, message.finder, message.reader, message.letters, sessions, message.readers, message.places)
            : message.kind === "faces"
              ? await faces.runFaceWorker(message.frames, message.width, message.height, message.model, sessions, message.eyes)
              : await uhm.runFillerWorker(message.wav, message.model, message.origin, sessions);
        send({ id: message.id, result });
      } catch (error) {
        send({ id: message.id, error: error instanceof Error ? error.message : String(error) });
      }
    });
  });
  // Killed, not exited: on macOS, ONNX Runtime 1.22 aborts a process that exits with it loaded, or in the middle of a run
  // on another thread (inferenceCrew.ts), and the system kept a crash report each time the engine stopped before its helper had.
  process.on("disconnect", () => process.kill(process.pid, "SIGKILL"));
}
