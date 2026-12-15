import { spawn, type ChildProcess } from "node:child_process";
import { open, rm, stat, type FileHandle } from "node:fs/promises";
import { basename } from "node:path";
import { FFMPEG_BASE_ARGS, failureReason, fnum, logRender, resolveFfmpeg } from "./exec.js";
import { embedPngText } from "./pngMeta.js";

interface EncodingOptions {
  fps: number;
  codecArgs: readonly string[];
  ffmpegPath?: string;
  signal?: AbortSignal;
}

/**
 * Streams PNG frames sequentially to an ffmpeg `image2pipe` stdin process with backpressure.
 * Writes a file, or hands over what ffmpeg writes as it arrives.
 */
export class FrameEncoder {
  private readonly ffmpeg: ChildProcess;
  readonly finished: Promise<void>;
  private readonly kill: () => void;
  private closed = false;
  private ending = false;
  private exited = false;
  private failed: unknown;

  constructor(
    private readonly output: string | ((chunk: Buffer) => void),
    private readonly opts: EncodingOptions,
  ) {
    this.ffmpeg = spawn(resolveFfmpeg(opts.ffmpegPath), [
      ...FFMPEG_BASE_ARGS, "-y",
      // Chrome supplies complete PNGs at a known rate. Probe only the first packet
      // and decode as each arrives instead of queuing full-size pictures per core.
      "-f", "image2pipe", "-probesize", "32", "-c:v", "png", "-threads:v", "1", "-framerate", fnum(opts.fps), "-i", "pipe:0",
      ...opts.codecArgs, "-r", fnum(opts.fps), "-an", typeof output === "string" ? output : "pipe:1",
    ], { stdio: ["pipe", typeof output === "string" ? "ignore" : "pipe", "pipe"], windowsHide: true });
    if (typeof output !== "string") {
      this.ffmpeg.stdout!.on("data", (chunk: Buffer) => {
        try { output(chunk); } catch (error) { this.failed ??= error; this.kill(); }
      });
    }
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
    if (typeof this.output === "string") await rm(this.output, { force: true });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      this.checkRunning();
      this.ending = true;
      this.ffmpeg.stdin!.end();
      await this.finished;
      if (typeof this.output === "string") {
        const info = await stat(this.output).catch(() => null);
        if (!info || info.size === 0) throw new Error("ffmpeg stopped before the graphic was drawn.");
      }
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

/** Write a still as a movie of `frames` frames. */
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

const UNREADABLE = "ffmpeg wrote a movie Scarlet can't read.";

/** Hands `onBox` each whole box of a QuickTime stream, header and all, once its last byte is in. */
function boxReader(onBox: (type: string, box: Buffer) => void): (chunk: Buffer) => void {
  let parts: Buffer[] = [], length = 0, wanted = 8;
  return chunk => {
    parts.push(chunk);
    length += chunk.length;
    while (length >= wanted) {
      const data = parts.length === 1 ? parts[0]! : Buffer.concat(parts, length);
      const size = data.readUInt32BE(0);
      if (size < 8) throw new Error(UNREADABLE);
      if (length >= size) onBox(data.toString("latin1", 4, 8), data.subarray(0, size));
      parts = [length >= size ? data.subarray(size) : data];
      length = parts[0]!.length;
      wanted = length === data.length ? size : 8;
    }
  };
}

const u32 = (values: number[]) => {
  const data = Buffer.alloc(values.length * 4);
  values.forEach((value, i) => data.writeUInt32BE(value, i * 4));
  return data;
};
const box = (type: string, ...body: Buffer[]) =>
  Buffer.concat([u32([body.reduce((sum, b) => sum + b.length, 8)]), Buffer.from(type, "latin1"), ...body]);

function children(parent: Buffer) {
  const found: Array<{ type: string; data: Buffer }> = [];
  for (let at = 8; at < parent.length;) {
    const size = at + 8 <= parent.length ? parent.readUInt32BE(at) : 0;
    if (size < 8 || at + size > parent.length) throw new Error(UNREADABLE);
    found.push({ type: parent.toString("latin1", at + 4, at + 8), data: parent.subarray(at, at + size) });
    at += size;
  }
  return found;
}

/** The header ffmpeg wrote before it had a picture, with every frame of the movie in it: how large it is and where. */
function movieHeader(empty: Buffer, fps: number, frames: Array<{ at: number; size: number }>): Buffer {
  const inside = (...path: string[]) => path.reduce((parent, type) => {
    const child = children(parent).find(c => c.type === type);
    // Version 1 keeps its times in 64 bits, which an empty movie never needs.
    if (!child || child.data[8] !== 0 && path.at(-1) === type) throw new Error(UNREADABLE);
    return child.data;
  }, empty);
  const movie = inside("mvhd"), track = inside("trak", "tkhd"), media = inside("trak", "mdia", "mdhd");
  // ffmpeg picks a clock that the frame rate divides, so every frame lasts the same whole number of its ticks.
  const clock = media.readUInt32BE(20), ticks = Math.round(clock / fps);
  const milliseconds = Math.ceil(frames.length * ticks * movie.readUInt32BE(20) / clock);
  const lasting = (data: Buffer, at: number, duration: number) => { const copy = Buffer.from(data); copy.writeUInt32BE(duration, at); return copy; };
  const far = frames.some(f => f.at > 0xffffffff);
  const positions = Buffer.alloc(frames.length * (far ? 8 : 4));
  frames.forEach((f, i) => far ? positions.writeBigUInt64BE(BigInt(f.at), i * 8) : positions.writeUInt32BE(f.at, i * 4));
  const filled: Record<string, Buffer> = {
    mvhd: lasting(movie, 24, milliseconds), tkhd: lasting(track, 28, milliseconds), mdhd: lasting(media, 24, frames.length * ticks),
    stts: box("stts", u32([0, 1, frames.length, ticks])),
    stsc: box("stsc", u32([0, 1, 1, 1, 1])),
    stsz: box("stsz", u32([0, 0, frames.length, ...frames.map(f => f.size)])),
    stco: box(far ? "co64" : "stco", u32([0, frames.length]), positions),
  };
  const fill = (parent: Buffer): Buffer => box(parent.toString("latin1", 4, 8), ...children(parent)
    .filter(c => c.type !== "mvex" && c.type !== "edts")
    .map(c => filled[c.type] ?? (["trak", "mdia", "minf", "stbl"].includes(c.type) ? fill(c.data) : c.data)));
  return fill(empty);
}

async function writeAll(file: FileHandle, data: Buffer, at: number) {
  for (let done = 0; done < data.length;) done += (await file.write(data, done, data.length - done, at + done)).bytesWritten;
}

async function readAll(file: FileHandle, size: number, at: number): Promise<Buffer> {
  const data = Buffer.allocUnsafe(size);
  for (let done = 0; done < size;) {
    const { bytesRead } = await file.read(data, done, size - done, at + done);
    if (!bytesRead) throw new Error("A drawn picture is missing from the graphic.");
    done += bytesRead;
  }
  return data;
}

/** Pictures one ffmpeg has at a time: two it works on, and the last two, which it keeps until another follows. */
const PICTURES_AT_ONCE = 4;

/** ffmpeg reads this many bytes at a time, and would keep pictures smaller than that until enough of them had come. */
const READ_AT_ONCE = 4096;

/**
 * A ProRes movie made from pictures that come in any order. ProRes packs each picture on its own, so the browsers that
 * draw a graphic share a few encoders, which get every picture once, as soon as it is drawn. The movie then shows a
 * picture for as long as it is held by pointing each of those frames at the same data, as `compactGraphicMovie` does.
 */
export class PictureMovie {
  private readonly encoders: Array<{ ffmpeg: FrameEncoder; waiting: number[] }> = [];
  private readonly boxes = new Map<string, Buffer>();
  private readonly packets: Array<{ at: number; size: number }> = [];
  private pictures = 0;
  private size = 0;
  private saved: Promise<void> = Promise.resolve();
  private failure: { error: unknown } | undefined;
  private stuck: Array<() => void> = [];

  private constructor(private readonly scratch: string, private readonly file: FileHandle, private readonly most: number, private readonly opts: EncodingOptions) {}

  /** Encoded pictures wait in `scratch` for the movie. Up to `most` encoders run, each started once the others are busy. */
  static async create(scratch: string, most: number, opts: EncodingOptions): Promise<PictureMovie> {
    return new PictureMovie(scratch, await open(scratch, "w+"), most, opts);
  }

  private wake() {
    for (const go of this.stuck.splice(0)) go();
  }

  private fail(error: unknown) {
    this.failure ??= { error };
    this.wake();
  }

  private check() {
    this.opts.signal?.throwIfAborted();
    if (this.failure) throw this.failure.error;
  }

  private start() {
    const waiting: number[] = [];
    const ffmpeg = new FrameEncoder(boxReader((type, data) => {
      if (type !== "mdat") {
        if (!this.boxes.has(type)) this.boxes.set(type, data);
        return;
      }
      // Each picture is a fragment of its own, in the order this ffmpeg was given them.
      const packet = data.subarray(8), at = this.size;
      this.packets[waiting.shift()!] = { at, size: packet.length };
      this.size += packet.length;
      this.saved = this.saved.then(() => writeAll(this.file, packet, at)).catch(error => this.fail(error));
      this.wake();
    }), { ...this.opts, codecArgs: [...this.opts.codecArgs, "-f", "mov", "-movflags", "frag_keyframe+empty_moov", "-flush_packets", "1"] });
    ffmpeg.finished.catch(error => this.fail(error));
    const encoder = { ffmpeg, waiting };
    this.encoders.push(encoder);
    return encoder;
  }

  /** Give a picture to an encoder, once one has room for it. Returns the number `finish` knows it by. */
  async add(png: Buffer): Promise<number> {
    for (;;) {
      await this.saved;
      this.check();
      let encoder = this.encoders.toSorted((a, b) => a.waiting.length - b.waiting.length)[0];
      if (!encoder || (encoder.waiting.length > 1 && this.encoders.length < this.most)) encoder = this.start();
      if (encoder.waiting.length < PICTURES_AT_ONCE) {
        const picture = this.pictures++;
        encoder.waiting.push(picture);
        await encoder.ffmpeg.write(png.length < READ_AT_ONCE ? embedPngText(png, "padding", " ".repeat(READ_AT_ONCE)) : png, 1);
        return picture;
      }
      await new Promise<void>(resolve => this.stuck.push(resolve));
    }
  }

  /** Write the movie to `output`: these pictures in turn, each for its number of frames. */
  async finish(output: string, shown: Array<{ picture: number; frames: number }>): Promise<void> {
    await Promise.all(this.encoders.map(e => e.ffmpeg.close()));
    await this.saved;
    this.check();
    const type = this.boxes.get("ftyp"), header = this.boxes.get("moov");
    if (!type || !header) throw new Error(UNREADABLE);
    const movie = await open(output, "w");
    try {
      const start = type.length + 16;
      const frames: Array<{ at: number; size: number }> = [];
      let end = start;
      for (const { picture, frames: count } of shown) {
        this.opts.signal?.throwIfAborted();
        const packet = this.packets[picture];
        if (!packet) throw new Error("ffmpeg left a picture out of the graphic.");
        await writeAll(movie, await readAll(this.file, packet.size, packet.at), end);
        for (let i = 0; i < count; i++) frames.push({ at: end, size: packet.size });
        end += packet.size;
      }
      // A movie past 4 GB says so in the eight spare bytes ffmpeg leaves before the pictures.
      const length = Buffer.alloc(8);
      length.writeBigUInt64BE(BigInt(end - start + 16));
      const large = end - start + 8 > 0xffffffff;
      await writeAll(movie, Buffer.concat([type, large
        ? Buffer.concat([u32([1]), Buffer.from("mdat", "latin1"), length])
        : Buffer.concat([box("wide"), u32([end - start + 8]), Buffer.from("mdat", "latin1")])]), 0);
      await writeAll(movie, movieHeader(header, this.opts.fps, frames), end);
    } finally {
      await movie.close();
    }
  }

  /** Stop the encoders and remove the scratch file, or leave it when another program holds it. Safe after `finish`, and more than once. */
  async discard(): Promise<void> {
    await Promise.all(this.encoders.map(e => e.ffmpeg.abort()));
    await this.saved;
    await this.file.close();
    await rm(this.scratch, { force: true, maxRetries: 5, retryDelay: 100 })
      .catch((error: unknown) => logRender(() => `[graphics] couldn't remove ${basename(this.scratch)}: ${(error as NodeJS.ErrnoException).code ?? failureReason(error)}`));
  }
}
