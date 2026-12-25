/**
 * On-the-fly fragmented MP4 streaming for high-speed (>2×) playback on macOS WebKit.
 *
 * Direct `<video src="...mp4">` playback in WKWebView uses Apple's AVPlayer, which drops to
 * keyframe-only trick-play above 2× (~3–5 fps on 0.5 s preview GOPs). Feeding the exact same
 * compressed video packets through MediaSource (MSE) routes playback through WebKit's
 * AVSampleBufferDisplayLayer + AVSampleBufferAudioRenderer instead, preserving full frame rate
 * and pitch-corrected audio up to 4× and beyond without re-encoding video.
 */
import { spawn } from "node:child_process";
import { statSync } from "node:fs";
import { FFMPEG_BASE_ARGS, LOCAL_MEDIA_INPUT, resolveFfmpeg } from "@scarlet/render";
import { HttpError } from "./errors.js";
import { clip } from "./logText.js";
import { editorFirst } from "./services/editorFirst.js";

const SUPPORTED_VIDEO_CODECS = new Set(["h264", "hevc"]);
const COPYABLE_AUDIO_CODECS = new Set(["aac", "flac"]);
const FALLBACK_AUDIO_BITRATE = "256k";

export interface Fmp4StreamOptions {
  /** Timeline offset in seconds to begin streaming from (snapped back to the nearest keyframe). */
  start?: number;
  /** Known probed video codec; non-H.264/HEVC streams are rejected with 415 without spawning FFmpeg. */
  videoCodec?: string;
  /** Known probed audio codec; non-AAC/FLAC audio (e.g. camera PCM) is transcoded to AAC while video copies losslessly. */
  audioCodec?: string;
  /** Set when serving an untrusted user upload so passive sandbox headers match `serveOriginal`. */
  untrustedOriginal?: boolean;
  /** Additional abort signal (typically `ctx.shutdown`) so engine shutdown terminates live remuxes immediately. */
  signal?: AbortSignal;
  ffmpegPath?: string;
  log?: (message: string) => void;
}

/** Parse the `?start=` query value into a safe non-negative seek time in seconds. */
export function parseFmp4Start(raw: string | undefined | null): number {
  if (!raw) return 0;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

/** Build the FFmpeg arguments for a zero-reencode fragmented MP4 stream starting near `start`. */
export function fmp4StreamArgs(file: string, opts: Pick<Fmp4StreamOptions, "start" | "videoCodec" | "audioCodec"> = {}): string[] {
  const start = Number.isFinite(opts.start) && opts.start! > 0 ? opts.start! : 0;
  const copyAudio = !opts.audioCodec || COPYABLE_AUDIO_CODECS.has(opts.audioCodec.toLowerCase());
  const args: string[] = [...FFMPEG_BASE_ARGS];
  // Always seek at input (including 0.000000) so pre-zero AAC priming packets are trimmed
  // rather than shifting t=0 video forward relative to mid-file seeks, while preserving true
  // timeline timestamps normalized to 0 for MSE SourceBuffer ranges.
  args.push("-ss", start.toFixed(6), "-copyts", "-start_at_zero");
  args.push(...LOCAL_MEDIA_INPUT, "-i", file);
  args.push("-map", "0:v:0", "-map", "0:a:0?", "-map_chapters", "-1");
  args.push("-c:v", "copy");
  if (opts.videoCodec?.toLowerCase() === "hevc") args.push("-tag:v", "hvc1");
  if (copyAudio) args.push("-c:a", "copy");
  else args.push("-c:a", "aac", "-b:a", FALLBACK_AUDIO_BITRATE, "-ac", "2");
  // Prevent uint64 wraparound in `tfdt` when an assembled MP4 has negative AAC priming at t=0,
  // while keeping non-negative timestamps (including mid-file seeks) untouched.
  args.push(
    "-avoid_negative_ts", "make_non_negative",
    "-movflags", "+frag_keyframe+default_base_moof+delay_moov+negative_cts_offsets+frag_discont+skip_trailer",
    "-f", "mp4",
    "pipe:1",
  );
  return args;
}

/**
 * Stream a local MP4/MOV file as fragmented MP4 (`video/mp4`) for MediaSource playback.
 * Waits for the first output bytes before committing to HTTP 200 so unsupported inputs return 415 cleanly.
 */
export async function serveFmp4Stream(req: Request, file: string, opts: Fmp4StreamOptions = {}): Promise<Response> {
  try {
    if (!statSync(file).isFile()) throw new Error("not a file");
  } catch {
    throw new HttpError(404, "not_found", "file not found");
  }
  if (opts.videoCodec && !SUPPORTED_VIDEO_CODECS.has(opts.videoCodec.toLowerCase())) {
    return new Response(null, { status: 415 });
  }
  const headers = new Headers({
    "Content-Type": "video/mp4",
    "Cache-Control": "no-store",
  });
  if (opts.untrustedOriginal) {
    headers.set("Content-Security-Policy", "sandbox; default-src 'none'");
    headers.set("X-Content-Type-Options", "nosniff");
  }
  if (req.method === "HEAD") return new Response(null, { status: 200, headers });

  const signal = opts.signal ? AbortSignal.any([req.signal, opts.signal]) : req.signal;
  if (signal.aborted) return new Response(null, { status: 499 });

  editorFirst.touch();

  const bin = resolveFfmpeg(opts.ffmpegPath);
  const args = fmp4StreamArgs(file, opts);
  const proc = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });

  let killed = false;
  const kill = () => {
    if (killed) return;
    killed = true;
    try { proc.kill("SIGKILL"); } catch { /* already exited */ }
  };

  let stderr = "";
  proc.stderr.on("data", (chunk: Buffer) => {
    if (stderr.length < 4096) stderr += chunk.toString("utf8");
  });

  // Wait for the first output bytes before committing HTTP 200. Pause stdout immediately so no
  // subsequent chunks are lost before the ReadableStream takes over.
  const firstChunk = await new Promise<Uint8Array | null>(resolve => {
    let settled = false;
    const done = (value: Uint8Array | null) => {
      if (settled) return;
      settled = true;
      proc.stdout.off("data", onFirstData);
      proc.stdout.off("end", onEnd);
      proc.stdout.off("error", onFail);
      proc.off("error", onFail);
      proc.off("close", onFail);
      signal.removeEventListener("abort", onAbort);
      resolve(value);
    };
    const onFirstData = (chunk: Buffer) => {
      if (!chunk.length) return;
      proc.stdout.pause();
      done(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
    };
    const onEnd = () => done(null);
    const onFail = () => done(null);
    const onAbort = () => { kill(); done(null); };
    proc.stdout.on("data", onFirstData);
    proc.stdout.once("end", onEnd);
    proc.stdout.once("error", onFail);
    proc.once("error", onFail);
    proc.once("close", onFail);
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
  });

  if (!firstChunk) {
    kill();
    if (signal.aborted) return new Response(null, { status: 499 });
    if (stderr.trim()) opts.log?.(`[playback] fmp4 stream unavailable: ${clip(stderr.trim())}`);
    return new Response(null, { status: 415 });
  }

  let closed = false;
  let onAbort: (() => void) | undefined;

  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const finish = () => {
        if (closed) return;
        closed = true;
        if (onAbort) signal.removeEventListener("abort", onAbort);
        proc.stdout.off("data", onData);
        try { controller.close(); } catch { /* already closed or cancelled */ }
      };
      onAbort = () => {
        kill();
        finish();
      };
      const onData = (chunk: Buffer) => {
        if (closed || !chunk.length) return;
        try {
          controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
          if ((controller.desiredSize ?? 0) <= 0) proc.stdout.pause();
        } catch {
          closed = true;
          if (onAbort) signal.removeEventListener("abort", onAbort);
          kill();
        }
      };
      if (signal.aborted) { onAbort(); return; }
      controller.enqueue(firstChunk);
      proc.stdout.on("data", onData);
      proc.stdout.once("end", finish);
      proc.stdout.once("error", finish);
      proc.once("error", finish);
      proc.once("exit", () => {
        if (proc.stdout.readableEnded || proc.stdout.destroyed) finish();
      });
      signal.addEventListener("abort", onAbort, { once: true });
      if (proc.stdout.readableEnded || proc.stdout.destroyed) finish();
      else if ((controller.desiredSize ?? 0) > 0) proc.stdout.resume();
    },
    pull() {
      if (!closed) proc.stdout.resume();
    },
    cancel() {
      closed = true;
      if (onAbort) signal.removeEventListener("abort", onAbort);
      kill();
    },
  }, { highWaterMark: 4 });

  return new Response(body, { status: 200, headers });
}
