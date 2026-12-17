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

export function nativeFrameBinary(): string | undefined {
  // An explicit worker path remains available to standalone Node benchmarks.
  // Packaged engines must never discover or honor a Windows helper, even a stale one.
  if (isSea() && (process.platform !== "darwin" || process.arch !== "arm64")) return;
  const configured = process.env.SCARLET_NATIVE_FRAMES;
  if (configured) return isAbsolute(configured) ? configured : undefined;
  if (!isSea()) return;
  const file = join(dirname(process.execPath), "scarlet-frames");
  return existsSync(file) ? file : undefined;
}

type OutputPlan = NativeRequest & {
  packing?: "nv12" | "p010";
  planarInput?: true;
  hevc?: { scale: number; ticks: number; transfer: "hlg" | "pq"; bitrate: number; interval: number };
  /** Only an interactive preview may start two independent movie readers together. */
  parallelFirstFrame?: boolean;
  /** A still for a check, not for a seek the editor waits on: it has its own workers, which average every source pixel. */
  check?: boolean;
  avc?: { scale: number; ticks: number; quality: number; interval: number; boundaries?: number[]; copy?: boolean; planar?: boolean };
};

export class UnsupportedPicture extends Error {
  constructor() { super("This picture needs the reference compositor"); }
}

interface PlanarInput { ffmpegPath?: string; args: string[] }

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
  constructor(readonly binary: string, public lane: string) {
    this.child = spawn(binary, [], { windowsHide: true, stdio: "pipe" });
    this.child.stderr.on("data", chunk => { this.diagnostic = (this.diagnostic + chunk).slice(-1024); });
    const failed = (error: Error) => { this.diagnostic = error.message; this.stop(); };
    this.child.once("error", failed);
    this.child.stdin.on("error", failed);
    this.child.stdout.on("error", failed);
    this.child.once("close", () => this.stop());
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
    workers.delete(this);
    if (this.child.exitCode === null && !this.child.killed) this.child.kill("SIGKILL");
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
  async *frames(request: OutputPlan, signal?: AbortSignal, onCopied?: (count: number) => void, input?: PlanarInput) {
    this.busy = true;
    clearTimeout(this.idle);
    this.keepAlive(true);
    const abort = () => this.stop();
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
      for (let i = 0; i < request.frames.length; ++i) {
        this.deadline = setTimeout(abort, 15_000).unref();
        const length = (await this.read(4)).readUInt32LE();
        const pixels = request.width * request.height;
        const movie = request.avc ?? request.hevc;
        const encoded = movie || request.format === "jpeg";
        if (!length || (encoded ? length > 4 * pixels + 65536 : length !== (request.packing === "nv12" ? 1.5 : 4) * pixels))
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
        signal?.throwIfAborted();
        if (request.format === "jpeg" && (length < 4 || frame.readUInt16BE(0) !== 0xffd8 || frame.readUInt16BE(length - 2) !== 0xffd9))
          throw new Error("Incomplete native JPEG");
        if (movie && (length < 5 || frame.readUInt32BE(0) !== 1))
          throw new Error("Missing video start code");
        complete = i === request.frames.length - 1;
        if (copied) onCopied?.(copied);
        yield frame;
      }
    } catch (error) {
      signal?.throwIfAborted();
      throw error;
    } finally {
      signal?.removeEventListener("abort", abort);
      source?.abort();
      if (feeding) await feeding;
      this.busy = false;
      if (!complete || !workers.has(this)) this.stop();
      else {
        this.idle = setTimeout(abort, 20_000).unref();
        this.keepAlive(false);
      }
    }
  }
}

const workers = new Set<FrameWorker>();
// Match the desktop's normal upper bound for simultaneous 4K jobs. The
// scheduler may choose fewer. Seeks always have independent workers.
const limits = {
  movie: Math.max(2, Math.min(8, Math.floor(availableParallelism() / 4), Math.floor(totalmem() / (4 * 1024 ** 3)))),
  still: 2,
  // As many as the engine's picture lane draws at once.
  check: Math.max(2, Math.min(4, Math.floor(availableParallelism() / 6))),
};

export async function* renderNativeFrames(project: Project, timeline: Timeline, opts: NativePlanOptions) {
  const binary = nativeFrameBinary();
  if (!binary) throw new UnsupportedPicture();
  opts.signal?.throwIfAborted();
  const plan = await nativePlan(project, timeline, opts);
  if (!plan) throw new UnsupportedPicture();
  yield* renderFramePlan(binary, { ...plan, ...(opts.check && { check: true }) }, opts.signal);
}

export async function* renderFramePlan(binary: string, plan: OutputPlan, signal?: AbortSignal, onCopied?: (count: number) => void, input?: PlanarInput) {
  signal?.throwIfAborted();
  const lane = plan.packing || plan.frames.length > 1 ? "movie" : plan.check ? "check" : "still";
  const pool = [...workers].filter(w => w.binary === binary && w.lane === lane);
  let worker = pool.find(w => !w.busy);
  if (!worker) {
    // Keep interactive seeks independent of a long background render.
    if (pool.length >= limits[lane]) throw new UnsupportedPicture();
    // After a seek, the first playback request can reuse the open movie and
    // compiled shaders. A busy movie can never take either reserved seek slot, and a
    // check never takes a seek's idle worker: the next seek would open its movie again.
    worker = [...workers].find(w => w.binary === binary && !w.busy && !(lane === "check" && w.lane === "still"));
    if (worker) worker.lane = lane;
    else {
      worker = new FrameWorker(binary, lane);
      workers.add(worker);
    }
  }
  yield* worker.frames(plan, signal, onCopied, input);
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
  for (const worker of workers) worker.stop();
}
