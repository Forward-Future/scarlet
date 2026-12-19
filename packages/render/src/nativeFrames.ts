import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { FFMPEG_BASE_ARGS, resolveFfmpeg, runCapture } from "./exec.js";
import { existsSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { isSea } from "node:sea";
import { availableParallelism, totalmem } from "node:os";
import { Socket } from "node:net";
import type { Project, Timeline } from "@scarlet/timeline";
import { nativePlan, type NativePlanOptions, type NativeRequest } from "./nativePlan.js";

/**
 * Whether the installed app draws with its helper on this computer. On Windows that takes an NVIDIA graphics card, the only
 * make it has been tried on: their driver brings the encoder it uses.
 */
function packagedHelper() {
  if (process.platform === "darwin") return process.arch === "arm64";
  return process.platform === "win32" && existsSync(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "nvEncodeAPI64.dll"));
}

export function nativeFrameBinary(): string | undefined {
  if (isSea() && !packagedHelper()) return;
  // An explicit worker path remains available to standalone Node benchmarks.
  const configured = process.env.SCARLET_NATIVE_FRAMES;
  if (configured) return isAbsolute(configured) ? configured : undefined;
  if (!isSea()) return;
  const file = join(dirname(process.execPath), process.platform === "win32" ? "scarlet-frames.exe" : "scarlet-frames");
  return existsSync(file) ? file : undefined;
}

export type OutputPlan = NativeRequest & {
  packing?: "nv12" | "p010";
  planarInput?: true;
  hevc?: { scale: number; ticks: number; transfer: "hlg" | "pq"; bitrate: number; interval: number };
  /** A still for a check, not for a seek the editor waits on: it has its own workers, which average every source pixel. */
  check?: boolean;
  /** The player waits for this movie: it has its own workers beside those of background jobs. */
  editorWaiting?: boolean;
  avc?: {
    scale: number; ticks: number; quality: number; interval: number; boundaries?: number[]; copy?: boolean; planar?: boolean;
    /** Whose encoder the helper opens, with that maker's own preset and quality. Apple's needs no name. */
    encoder?: "nvidia"; preset?: number; lowLatency?: boolean;
    /** Pictures may leave in the order they are decoded. Each packet then follows the number (uint32) of the one it shows. */
    reorder?: boolean;
  };
};

export class UnsupportedPicture extends Error {
  constructor() { super("This picture needs the reference compositor"); }
}

/** What a helper says when the driver has no encoder session left, or the graphics card no memory for one more. */
const NO_SESSION = "every encoder session is taken";
/** Then the section is made on another helper of ours, which has a session and will be done with its own section. */
class SessionTaken extends Error {
  constructor() { super(NO_SESSION); }
}

interface PlanarInput { ffmpegPath?: string; args: string[] }
type Lane = "movie" | "playback" | "still" | "check";
const isMovie = ({ packing, frames }: OutputPlan) => !!packing || frames.length > 1;

// Each child processes one request at a time. Backpressure on its stdout also
// bounds how far a movie can render ahead of a slower consumer.
class FrameWorker {
  readonly child: ChildProcessWithoutNullStreams;
  private readonly stream: AsyncIterator<Buffer>;
  private pending: Buffer = Buffer.alloc(0);
  private diagnostic = "";
  private idle?: NodeJS.Timeout;
  private deadline?: NodeJS.Timeout;
  busy = true;
  constructor(readonly binary: string, public lane: Lane) {
    // A driver can outlast its card. The installed app then finds a card nobody has tried this on, and FFmpeg draws.
    const only = isSea() && process.platform === "win32" ? ["--nvidia"] : [];
    this.child = spawn(binary, only, { windowsHide: true, stdio: "pipe" });
    this.child.stderr.on("data", chunk => { this.diagnostic = (this.diagnostic + chunk).slice(-1024); });
    const failed = (error: Error) => { this.diagnostic = error.message; this.stop(); };
    this.child.once("error", failed);
    this.child.stdin.on("error", failed);
    this.child.stdout.on("error", failed);
    this.child.once("close", () => {
      this.stop();
      this.freeSession();
    });
    this.stream = this.child.stdout[Symbol.asyncIterator]();
  }
  private keepAlive(active: boolean) {
    if (active) this.child.ref(); else this.child.unref();
    for (const pipe of [this.child.stdout, this.child.stderr, this.child.stdin]) {
      if (pipe instanceof Socket) { if (active) pipe.ref(); else pipe.unref(); }
    }
  }
  stop() {
    clearTimeout(this.idle);
    clearTimeout(this.deadline);
    if (this.child.exitCode === null && !this.child.killed) this.child.kill("SIGKILL");
    // Its session is free once the process is gone. One that hangs in the driver may never be.
    if (encoding.has(this) && this.child.exitCode === null && this.child.signalCode === null)
      setTimeout(() => this.freeSession(), 5_000).unref();
    if (workers.delete(this)) serve();
  }
  private freeSession() { if (encoding.delete(this)) serve(); }
  /** The driver had no session for this one. Those that have one are all there are for a while. */
  private refused() {
    encoding.delete(this);
    room = { encoders: Math.max(1, encoding.size), until: Date.now() + 120_000 };
    if (encoding.size) return new SessionTaken();
    // Other programs have them all, so there is no helper to wait for.
    for (const turn of waiting.filter(turn => turn.refused)) turn.start(undefined, new Error(NO_SESSION));
    return new Error(NO_SESSION);
  }
  /** Why it refused. That comes through a pipe of its own, now and then a moment later. */
  private async reason() {
    if (!this.diagnostic) await once(this.child.stderr, "data", { signal: AbortSignal.timeout(250) }).catch(() => undefined);
    return this.diagnostic.trim();
  }
  private async read(length: number): Promise<Buffer> {
    const result = Buffer.allocUnsafe(length);
    for (let at = 0; at < length;) {
      if (!this.pending.length) {
        const next = await this.stream.next();
        if (next.done) throw new Error(this.diagnostic.trim() || "Native renderer closed mid-frame");
        this.pending = next.value;
      }
      const n = this.pending.copy(result, at, 0, Math.min(length - at, this.pending.length));
      this.pending = this.pending.subarray(n);
      at += n;
    }
    return result;
  }
  // Backpressure keeps only a few 4K pictures in flight. A short read or any
  // extra data invalidates the worker, including its next request boundary.
  private async feed(input: PlanarInput, bytes: number, signal: AbortSignal) {
    await runCapture(resolveFfmpeg(input.ffmpegPath), [...FFMPEG_BASE_ARGS, ...input.args], {
      signal,
      onStdoutChunk: chunk => {
        bytes -= chunk.length;
        if (bytes < 0) throw new UnsupportedPicture();
        if (!this.child.stdin.write(chunk)) return once(this.child.stdin, "drain", { signal }).then(() => undefined);
      },
    });
    if (bytes) throw new UnsupportedPicture();
  }
  /** Free for the next request. */
  wait() {
    this.busy = false;
    clearTimeout(this.idle);
    this.idle = setTimeout(() => this.rest(), 20_000).unref();
    this.keepAlive(false);
    serve();
  }
  /** After 20 seconds without work. The editor's last process stays three minutes, or the next seek would wait for a new one to start. */
  private rest() {
    const editors = [...workers].filter(({ lane }) => lane === "still" || lane === "playback");
    if (editors.length > 1 || editors[0] !== this) return this.stop();
    this.idle = setTimeout(() => this.stop(), 160_000).unref();
    void this.letGo();
  }
  /** Asked for nothing, a helper closes its movies and its encoder, hundreds of megabytes, and refuses. It keeps the GPU, which takes longest to open. */
  private async letGo() {
    this.busy = true;
    this.deadline = setTimeout(() => this.stop(), 2_000).unref();
    this.child.stdin.write("{}\n");
    const refused = await this.read(4).then(answer => !answer.readUInt32LE(), () => false);
    clearTimeout(this.deadline);
    if (!refused) return this.stop();
    await this.reason();
    this.diagnostic = "";
    this.busy = false;
    if (!workers.has(this)) return;
    encoding.delete(this);
    this.lane = "still";
    serve();
  }
  async *frames(request: OutputPlan, signal?: AbortSignal, onCopied?: (count: number) => void, input?: PlanarInput) {
    this.busy = true;
    clearTimeout(this.idle);
    this.keepAlive(true);
    const stop = () => this.stop();
    // Scrubbing leaves most pictures before they are drawn. Finishing one takes about a tenth of a second and a new
    // process, which opens the movies again, several times that. So only a stuck one is stopped.
    const abort = isMovie(request) ? stop : () => {
      clearTimeout(this.deadline);
      this.deadline = setTimeout(stop, 2_000).unref();
    };
    signal?.addEventListener("abort", abort, { once: true });
    let complete = false;
    const source = input && new AbortController();
    let feeding: Promise<void> | undefined;
    let inputError: unknown;
    try {
      signal?.throwIfAborted();
      this.child.stdin.write(JSON.stringify(request) + "\n");
      if (input && source) {
        feeding = this.feed(input, request.frames.length * request.width * request.height * 1.5, source.signal)
          .catch(error => { inputError = error; this.stop(); });
      }
      // A helper that is stuck is stopped. On a computer busy with other work a new one can take that long for its first picture, and
      // FFmpeg would then take minutes over the section. So a movie nobody waits for gives it longer.
      const patient = isMovie(request) && !request.editorWaiting;
      for (let i = 0; i < request.frames.length; ++i) {
        this.deadline = setTimeout(stop, patient && !i ? 60_000 : 15_000).unref();
        const length = (await this.read(4)).readUInt32LE();
        const pixels = request.width * request.height;
        const movie = request.avc ?? request.hevc;
        const encoded = movie || request.format === "jpeg", numbered = request.avc?.reorder ? 4 : 0;
        if (!length && !i && request.avc?.encoder && (await this.reason()).includes(NO_SESSION)) throw this.refused();
        if (!length || (encoded ? length > 4 * pixels + 65536 + numbered : length !== (request.packing === "nv12" ? 1.5 : 4) * pixels))
          throw new Error(this.diagnostic.trim() || "Native renderer rejected the frame");
        const frame = await this.read(length);
        // The final callback precedes VideoToolbox's drain status. Never
        // publish a movie whose hardware session later reported a failure.
        let copied = 0;
        if (movie && i === request.frames.length - 1) {
          const status = (await this.read(4)).readUInt32LE();
          await feeding;
          if (inputError) throw inputError;
          // Older workers always send the original trailer and no count.
          if (request.avc?.copy && status === 0xfffffffe) {
            copied = (await this.read(4)).readUInt32LE();
            if (copied > request.frames.length) throw new Error("Invalid AVC copy count");
          } else if (status !== 0xffffffff) throw new Error("Video session did not finish");
        }
        clearTimeout(this.deadline);
        if (request.format === "jpeg" && (length < 4 || frame.readUInt16BE(0) !== 0xffd8 || frame.readUInt16BE(length - 2) !== 0xffd9))
          throw new Error("Incomplete native JPEG");
        if (movie && (length < numbered + 5 || frame.readUInt32BE(numbered) !== 1))
          throw new Error("Missing video start code");
        complete = i === request.frames.length - 1;
        signal?.throwIfAborted();
        if (copied) onCopied?.(copied);
        yield frame;
      }
    } catch (error) {
      signal?.throwIfAborted();
      throw error;
    } finally {
      signal?.removeEventListener("abort", abort);
      clearTimeout(this.deadline);
      source?.abort();
      if (feeding) await feeding;
      if (complete && workers.has(this)) {
        this.diagnostic = "";
        // Whatever else it draws, it closes its encoder after that.
        if (!request.avc?.encoder) encoding.delete(this);
        this.wait();
      } else {
        this.busy = false;
        this.stop();
      }
    }
  }
}

const workers = new Set<FrameWorker>();
// The desktop's normal upper bound for simultaneous 4K jobs. The scheduler may choose fewer.
const jobs = Math.max(2, Math.min(8, Math.floor(availableParallelism() / 4), Math.floor(totalmem() / (4 * 1024 ** 3))));
// Off the Mac the graphics card is the limit, not the cores: it has three encoders at most, and one more job prepares the
// next section. Older drivers open only five sessions for all programs together. What they refuse waits for one of ours.
const mac = process.platform === "darwin";
const limits: Record<Lane, number> = {
  movie: mac ? jobs : Math.min(4, jobs),
  playback: mac ? jobs : 2,
  still: 2,
  // As many as the engine's picture lane draws at once.
  check: Math.max(2, Math.min(4, Math.floor(availableParallelism() / 6))),
};

/** Workers with one of the graphics card's encoder sessions, open or about to be. They keep it between movies. */
const encoding = new Set<FrameWorker>();
/** How many can have one, learned from a driver that refused another, and until when that is believed. */
let room = { encoders: Infinity, until: 0 };

/** A worker for one more request, if its lane has room. Seeks and playback have lanes of their own beside background jobs. */
function freeWorker(binary: string, lane: Lane, encodes: boolean) {
  const own = [...workers].filter(w => w.binary === binary && w.lane === lane);
  // Once every session is taken, a movie can only go to a worker that has one.
  const taken = encodes && encoding.size >= room.encoders && Date.now() < room.until;
  const free = (w: FrameWorker) => w.binary === binary && !w.busy && (!taken || encoding.has(w));
  let worker = own.find(free);
  if (!worker) {
    if (own.length >= limits[lane]) return;
    // After a seek, the first playback request can reuse the open movie and compiled shaders, and the other way around.
    // A background job never takes the editor's idle worker: the next seek would open its movie again. Only when no
    // other has an encoder session does it take the player's.
    const background = (lane === "movie" || lane === "check") && !(taken && !own.some(w => encoding.has(w)));
    worker = [...workers].find(w => free(w) && !(background && (w.lane === "still" || w.lane === "playback")));
    if (worker) worker.lane = lane;
    else if (taken) return;
    else {
      worker = new FrameWorker(binary, lane);
      workers.add(worker);
    }
  }
  worker.busy = true;
  if (encodes) encoding.add(worker);
  return worker;
}

interface Turn {
  binary: string; lane: Lane; encodes: boolean; refused: boolean; signal?: AbortSignal;
  start(worker?: FrameWorker, reason?: Error): void;
}
const waiting: Turn[] = [];

/** Give workers that have become free to those who waited longest, and to the player first where it has to share them. */
function serve() {
  for (const turn of [...waiting].sort((a, b) => Number(a.lane === "movie") - Number(b.lane === "movie"))) {
    const worker = turn.signal?.aborted ? undefined : freeWorker(turn.binary, turn.lane, turn.encodes);
    if (worker) turn.start(worker);
  }
}

/** Wait while a lane is full. FFmpeg would take longer, most of all on a computer this busy. */
async function nextWorker(binary: string, lane: Lane, encodes: boolean, refused: boolean, signal?: AbortSignal) {
  return freeWorker(binary, lane, encodes) ?? new Promise<FrameWorker>((resolve, reject) => {
    const turn: Turn = { binary, lane, encodes, refused, signal, start(worker, reason = new UnsupportedPicture()) {
      waiting.splice(waiting.indexOf(turn), 1);
      signal?.removeEventListener("abort", leave);
      if (worker) resolve(worker);
      else reject(reason);
    } };
    const leave = () => turn.start(undefined, signal!.reason as Error);
    signal?.addEventListener("abort", leave, { once: true });
    // A section that was refused has had its turn already.
    if (refused) waiting.unshift(turn); else waiting.push(turn);
  });
}

/** Have a worker open the GPU while its request is still being planned. Both take about as long. */
export function readyWorker(binary: string, lane: Lane, encodes = false) {
  freeWorker(binary, lane, encodes)?.wait();
}

export async function* renderNativeFrames(project: Project, timeline: Timeline, opts: NativePlanOptions) {
  const binary = nativeFrameBinary();
  if (!binary) throw new UnsupportedPicture();
  opts.signal?.throwIfAborted();
  readyWorker(binary, opts.check ? "check" : "still");
  const plan = await nativePlan(project, timeline, opts);
  if (!plan) throw new UnsupportedPicture();
  yield* renderFramePlan(binary, { ...plan, ...(opts.check && { check: true }) }, opts.signal);
}

export async function* renderFramePlan(binary: string, plan: OutputPlan, signal?: AbortSignal, onCopied?: (count: number) => void, input?: PlanarInput) {
  signal?.throwIfAborted();
  const lane = isMovie(plan) ? plan.editorWaiting ? "playback" : "movie" : plan.check ? "check" : "still";
  for (let refused = false; ; refused = true) {
    const worker = await nextWorker(binary, lane, !!plan.avc?.encoder, refused, signal);
    try { return yield* worker.frames(plan, signal, onCopied, input); }
    catch (error) {
      if (!(error instanceof SessionTaken)) throw error;
    }
  }
}

export function releaseIdleFrames() {
  let released = false;
  for (const worker of workers) {
    if (worker.busy) continue;
    worker.stop();
    released = true;
  }
  return released;
}

export function closeNativeFrames() {
  for (const turn of [...waiting]) turn.start();
  for (const worker of workers) worker.stop();
}
