import { spawn, type ChildProcess } from "node:child_process";
import { rm, stat } from "node:fs/promises";
import { FFMPEG_BASE_ARGS, fnum, resolveFfmpeg } from "./exec.js";

interface EncodingOptions {
  fps: number;
  codecArgs: readonly string[];
  ffmpegPath?: string;
  signal?: AbortSignal;
}

/**
 * Streams PNG frames sequentially to an ffmpeg `image2pipe` stdin process with backpressure.
 * Used for both variable-length animated runs and single-frame ProRes hold chunks.
 */
export class FrameEncoder {
  private readonly ffmpeg: ChildProcess;
  private readonly finished: Promise<void>;
  private readonly kill: () => void;
  private closed = false;
  private ending = false;
  private exited = false;
  private failed: unknown;

  constructor(
    private readonly output: string,
    private readonly opts: EncodingOptions,
  ) {
    this.ffmpeg = spawn(resolveFfmpeg(opts.ffmpegPath), [
      ...FFMPEG_BASE_ARGS, "-y",
      // Chrome supplies complete PNGs at a known rate. Probe only the first packet
      // and decode as each arrives instead of queuing full-size pictures per core.
      "-f", "image2pipe", "-probesize", "32", "-c:v", "png", "-threads:v", "1", "-framerate", fnum(opts.fps), "-i", "pipe:0",
      ...opts.codecArgs, "-r", fnum(opts.fps), "-an", output,
    ], { stdio: ["pipe", "ignore", "pipe"], windowsHide: true });
    let ffmpegError = "";
    this.ffmpeg.stderr!.on("data", (c: Buffer) => { ffmpegError = (ffmpegError + c.toString("utf8")).slice(-4000); });
    this.ffmpeg.stdin!.on("error", () => undefined);
    this.finished = new Promise<void>((resolve, reject) => {
      this.ffmpeg.on("error", err => { this.exited = true; this.failed = err; reject(err); });
      this.ffmpeg.on("exit", code => {
        this.exited = true;
        if (!this.ending && code === 0 && !this.failed) {
          this.failed = new Error("ffmpeg stopped before the graphic was drawn.");
        }
      });
      this.ffmpeg.on("close", code => {
        this.exited = true;
        if (this.failed) return reject(this.failed);
        if (code === 0 && this.ending) return resolve();
        const err = code === 0
          ? new Error("ffmpeg stopped before the graphic was drawn.")
          : new Error(`ffmpeg couldn't write the graphic (exit ${code}): ${ffmpegError.trim().split("\n").slice(-3).join(" ")}`);
        this.failed = err;
        reject(err);
      });
    });
    this.finished.catch(() => undefined);
    this.kill = () => this.ffmpeg.kill("SIGKILL");
    opts.signal?.addEventListener("abort", this.kill, { once: true });
  }

  private waitDrain(): Promise<void> {
    return new Promise<void>(resolve => {
      const stdin = this.ffmpeg.stdin!;
      if (stdin.destroyed || stdin.writableEnded || this.exited || this.opts.signal?.aborted) return resolve();
      const done = () => {
        stdin.off("drain", done);
        stdin.off("close", done);
        stdin.off("error", done);
        this.ffmpeg.off("close", done);
        this.opts.signal?.removeEventListener("abort", done);
        resolve();
      };
      stdin.once("drain", done);
      stdin.once("close", done);
      stdin.once("error", done);
      this.ffmpeg.once("close", done);
      this.opts.signal?.addEventListener("abort", done, { once: true });
    });
  }

  private checkRunning(): void {
    this.opts.signal?.throwIfAborted();
    if (this.failed) throw this.failed;
    if (this.exited) throw new Error("ffmpeg stopped before the graphic was drawn.");
  }

  private async writeFrame(png: Buffer): Promise<void> {
    this.checkRunning();
    if (!this.ffmpeg.stdin!.write(png)) await this.waitDrain();
    this.checkRunning();
  }

  async write(png: Buffer, frames: number, onProgress?: (fraction: number) => void): Promise<void> {
    for (let i = 0; i < frames; i++) {
      await this.writeFrame(png);
      onProgress?.((i + 1) / frames);
    }
  }

  private async discard(): Promise<void> {
    this.kill();
    await this.finished.catch(() => undefined);
    this.opts.signal?.removeEventListener("abort", this.kill);
    await rm(this.output, { force: true });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      this.checkRunning();
      this.ending = true;
      this.ffmpeg.stdin!.end();
      await this.finished;
      const info = await stat(this.output).catch(() => null);
      if (!info || info.size === 0) throw new Error("ffmpeg stopped before the graphic was drawn.");
    } catch (error) {
      await this.discard();
      throw error;
    }
    this.opts.signal?.removeEventListener("abort", this.kill);
  }

  async abort(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.discard();
  }
}

/** Write a still directly, or just one frame when the caller will repeat it by packet copy. */
export async function encodeStill(
  output: string,
  png: Buffer,
  opts: EncodingOptions,
  frames = 1,
  onProgress?: (fraction: number) => void,
): Promise<void> {
  const encoder = new FrameEncoder(output, opts);
  try {
    await encoder.write(png, frames, onProgress);
    await encoder.close();
  } catch (error) {
    await encoder.abort();
    throw error;
  }
}
