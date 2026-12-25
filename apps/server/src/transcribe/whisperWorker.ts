/**
 * The bundled whisper-cli kept running between readings, with its model loaded (`whisper-cli --serve`, built by
 * apps/desktop/scripts/build-whisper.mjs from apps/desktop/scripts/whisper-serve.h).
 *
 * Started for every reading, whisper-cli read the 574 MB model and set up the GPU before it heard anything, and an
 * hour of footage is about 30 two-minute windows, 60 one-minute pages of the reread and as many again for a dialogue
 * pass's scan, each paying that again, as did every voice note. A helper reads one request at a time, each in a fresh
 * whisper_state with the options a run of its own would get, and writes the same JSON file. It exits after half a
 * minute without a request, which gives back the model's memory, unless an agent is at work (audioWorker.wanted).
 *
 * Readings that came at the same time ran side by side as separate runs, and still do: a request that finds every
 * helper busy starts another. Background work's readings (an import's) and the editor's (a voice note, a pass's page)
 * never share a helper, so a helper lowered to let the editor play (editorFirst) never reads what the editor waits for.
 * A request that fails ends its helper, and the caller reads it with a run of its own (whispercpp.ts).
 */
import { spawn, type ChildProcess } from "node:child_process";
import type { Readable } from "node:stream";
import { mediaToolLaunchError } from "@scarlet/render";
import { clip, humanDuration } from "../logText.js";
import { FfmpegError } from "../render/ffmpeg.js";
import { editorFirst, type StillBackground } from "../services/editorFirst.js";
import { audioWorker } from "./audioWorker.js";

export interface WhisperRequest {
  /** How the helper is started (`--serve` and the options every reading shares): one serves only requests that would start it the same way. */
  binary: string;
  cudaDevice?: string;
  args: string[];
  wav: string;
  /** whisper-cli writes `out`.json, as with `-of out`. */
  out: string;
  language: string;
  /** `--prompt`, or empty for none. */
  prompt: string;
  /** `-mc`, or -1 for whisper-cli's own. */
  maxContext: number;
  /** `-pp`. */
  progress: boolean;
  signal?: AbortSignal;
  /** Each line whisper-cli writes to stderr while it reads this request. */
  onStderrLine?: (line: string) => void;
  /** Where the helper's start and exit go: the request that starts a helper gives it this for its life. */
  log?: (message: string) => void;
}

type Job = { id: number; request: WhisperRequest; resolve(): void; reject(error: unknown): void; background?: StillBackground;
  cancel?: () => void; replied?: boolean; stderrEnded?: boolean };
/** `why`: what the engine stopped it for, for the line its exit leaves in the log. `gone`: it exited or is on its way out. */
type Helper = { key: string; child: ChildProcess; named: string; errors: string; job?: Job; idle?: ReturnType<typeof setTimeout>;
  failure?: string; kill?: ReturnType<typeof setTimeout>; log?: (message: string) => void; startedAt: number; why?: string; gone?: boolean };

const IDLE_MS = 30_000;
/** Even while an agent is at work, stop an idle helper after 5 minutes so Whisper weights aren't pinned indefinitely (matches crisperWorker.ts). */
const AGENT_IDLE_TICKS = 10;
/**
 * The line whisper-cli writes on stderr after everything else it wrote for a request and before its reply. Stdout and
 * stderr are read separately, so a request is done only once both have arrived: its last stderr lines are its own.
 */
const STDERR_END = /^scarlet-whisper-end (-?\d+)$/;
const helpers = new Set<Helper>();
let next = 0;

function lines(stream: Readable, each: (line: string) => void) {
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

const tail = (errors: string) => errors.trim().split("\n").slice(-6).join("\n");

/** An idle helper never keeps the engine from exiting, and it exits itself when the engine goes. One at work is waited for. */
function hold(helper: Helper, working: boolean) {
  const { child } = helper;
  for (const handle of [child, child.stdin, child.stdout, child.stderr] as Array<{ ref?(): void; unref?(): void } | null>) {
    (working ? handle?.ref : handle?.unref)?.call(handle);
  }
}

function stop(helper: Helper, why: string, signal: NodeJS.Signals = "SIGTERM") {
  clearTimeout(helper.idle);
  helper.gone = true;
  helpers.delete(helper);
  helper.why ??= why;
  return helper.child.kill(signal);
}

function armIdle(helper: Helper) {
  clearTimeout(helper.idle);
  if (helper.gone || helper.job) return;
  hold(helper, false);
  let idleTicks = 0;
  const rest = () => {
    helper.idle = setTimeout(() => {
      if (helper.gone || helper.job) return;
      idleTicks++;
      // During an agent run, keep at most one warm idle helper per key and cap its idle lifetime.
      const keepWarm = Boolean(audioWorker.wanted?.())
        && idleTicks < AGENT_IDLE_TICKS
        && ![...helpers].some(other => other !== helper && !other.gone && !other.job && other.key === helper.key);
      if (keepWarm) return rest();
      stop(helper, idleTicks > 1
        ? `stopped after ${humanDuration(idleTicks * IDLE_MS)} idle`
        : "stopped after half a minute idle");
    }, IDLE_MS);
    helper.idle.unref?.();
  };
  rest();
}

function finish(helper: Helper, job: Job, settle: () => void) {
  if (helper.job !== job) return;
  helper.job = undefined;
  job.cancel?.();
  settle();
  if (helper.gone) return;
  armIdle(helper);
}

function start(request: Pick<WhisperRequest, "binary" | "args" | "log" | "cudaDevice">, key: string, background: boolean): Helper {
  const { binary, args } = request;
  const child = spawn(binary, args, {
    env: request.cudaDevice ? { ...process.env, CUDA_VISIBLE_DEVICES: request.cudaDevice } : undefined,
    windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
  const helper: Helper = { key, child, named: `the Whisper helper${child.pid !== undefined ? ` (pid ${child.pid})` : ""}`, errors: "",
    log: request.log, startedAt: Date.now() };
  helpers.add(helper);
  // A program that couldn't be started has no pid, and its error says so.
  if (child.pid !== undefined) helper.log?.(`[transcribe] started ${helper.named}`);
  // A helper for background work yields to the editor as each run did: while idle, and while its reading is still nobody's to wait for.
  if (child.pid !== undefined && background) {
    const release = editorFirst.adopt(child.pid, () => !helper.job?.background || helper.job.background());
    child.once("exit", release);
    child.once("error", release);
  }
  lines(child.stderr!, line => {
    const end = STDERR_END.exec(line);
    if (end) {
      const job = helper.job;
      if (!job || Number(end[1]) !== job.id) return;
      job.stderrEnded = true;
      if (job.replied) finish(helper, job, () => job.resolve());
      return;
    }
    helper.errors = (helper.errors + line + "\n").slice(-16000);
    helper.job?.request.onStderrLine?.(line);
  });
  lines(child.stdout!, line => {
    const job = helper.job;
    if (!line || !job) return;
    let reply: { id?: number; ok?: boolean; error?: string; stderr_end?: boolean };
    try { reply = JSON.parse(line); } catch { return; }
    if (reply.id !== job.id) return;
    if (reply.ok) {
      job.replied = true;
      if (!reply.stderr_end || job.stderrEnded) finish(helper, job, () => job.resolve());
      return;
    }
    // whisper-cli exits after an error reply. Nothing more is sent to it, and its close, once stderr has arrived, reports the failure.
    helpers.delete(helper);
    helper.gone = true;
    helper.failure = reply.error ?? "no reason given";
    child.stdin?.end();
    helper.kill = setTimeout(() => child.kill("SIGKILL"), 1_000);
    helper.kill.unref?.();
  });
  // Writing to a helper that has just exited fails; its close says why.
  child.stdin!.on("error", () => {});
  const stopped = (why: () => Error) => {
    clearTimeout(helper.kill);
    clearTimeout(helper.idle);
    helper.gone = true;
    helpers.delete(helper);
    const job = helper.job;
    if (!job) return;
    const { signal } = job.request;
    finish(helper, job, () => job.reject(signal?.aborted ? signal.reason : why()));
  };
  child.on("error", error => {
    helper.log?.(`[transcribe] ${helper.named} failed${child.pid === undefined ? " to start" : ""}: ${clip(error.message)}`);
    stopped(() => new FfmpegError(mediaToolLaunchError(binary, error, `${binary} failed to start: ${error.message}`), args, helper.errors));
  });
  child.on("close", (code, signal) => {
    // A helper that never started has no exit worth a line of its own.
    if (child.pid !== undefined) {
      const why = helper.failure !== undefined ? "after whisper-cli reported a failure" : helper.why ?? (helper.job ? "while it read a recording" : "on its own");
      helper.log?.(`[transcribe] ${helper.named} exited with ${signal ? `signal ${signal}` : `code ${code}`} after ${humanDuration(Date.now() - helper.startedAt)}, ${why}`);
    }
    stopped(() => helper.failure !== undefined
      ? new FfmpegError(`${binary} failed: ${helper.failure}\n${tail(helper.errors)}`, args, helper.errors)
      : new FfmpegError(`${binary} exited with ${signal ? `signal ${signal}` : `code ${code}`}: ${tail(helper.errors)}`, args, helper.errors));
  });
  return helper;
}

function send(job: Job) {
  const { request } = job;
  const background = !!job.background;
  const started = [request.binary, request.cudaDevice ?? "", ...request.args].join("\0");
  const key = `${background ? "background" : "editor"}\0${started}`;
  let helper = [...helpers].find(each => each.key === key && !each.job && !each.gone);
  if (!helper) {
    // Idle helpers started another way (another model, a build given up) only hold memory now.
    for (const idle of [...helpers]) if (!idle.job && !idle.key.endsWith(`\0${started}`)) stop(idle, "replaced by one started another way");
    helper = start(request, key, background);
  }
  const target = helper;
  clearTimeout(target.idle);
  target.job = job;
  hold(target, true);
  // What whisper-cli writes from here on is about this request, and is what a failure reports.
  target.errors = "";
  // Killing the helper is the only way to stop a reading under way. The next request starts another.
  const abort = () => stop(target, "stopped to cancel a reading", "SIGKILL");
  request.signal?.addEventListener("abort", abort, { once: true });
  job.cancel = () => request.signal?.removeEventListener("abort", abort);
  editorFirst.check();
  target.child.stdin!.write(JSON.stringify({ id: job.id, wav: request.wav, out: request.out, language: request.language,
    prompt: request.prompt, max_context: request.maxContext, progress: request.progress }) + "\n");
}

export const whisperWorker = {
  /**
   * Ensure an editor helper is started and loading its model before the recording arrives.
   * Refreshes an existing idle helper's timer so it stays warm while the editor speaks.
   */
  warm(request: Pick<WhisperRequest, "binary" | "args" | "log" | "cudaDevice">): boolean {
    const started = [request.binary, request.cudaDevice ?? "", ...request.args].join("\0");
    const key = `editor\0${started}`;
    const existing = [...helpers].find(each => each.key === key && !each.gone);
    if (existing) {
      if (!existing.job) armIdle(existing);
      return true;
    }
    for (const idle of [...helpers]) if (!idle.job && !idle.key.endsWith(`\0${started}`)) stop(idle, "replaced by one started another way");
    const helper = start(request, key, false);
    armIdle(helper);
    return true;
  },
  /** Read one WAV in a helper. Aborting stops the reading, and its helper with it. */
  async transcribe(request: WhisperRequest): Promise<void> {
    const { signal } = request;
    signal?.throwIfAborted();
    const background = editorFirst.current();
    // As with a run of its own (render/ffmpeg.ts): background work starts no reading while the editor waits for one.
    if (background && editorFirst.waiting()) await editorFirst.clear(signal);
    signal?.throwIfAborted();
    return new Promise<void>((resolve, reject) => {
      const job: Job = { id: next++, request, resolve, reject, background };
      try { send(job); } catch (error) { reject(error); }
    });
  },
  /** How many helpers are running, and how many of them are reading. */
  count() {
    let busy = 0;
    for (const helper of helpers) if (helper.job) busy++;
    return { running: helpers.size, busy };
  },
  releaseIdle() {
    let released = false;
    for (const helper of helpers) {
      if (!helper.job && stop(helper, "stopped while idle to free memory")) released = true;
    }
    return released;
  },
  /** Stop every helper now, between requests or in the middle of one. */
  stop() {
    for (const helper of [...helpers]) stop(helper, "stopped", "SIGKILL");
  },
};
