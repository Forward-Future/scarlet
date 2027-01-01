import type { HdrTransfer } from "./hdr.js";
import { FFMPEG_BASE_ARGS, FfmpegError, failureReason, ffmpegEncoders, fnum, logReason, logRender, resolveFfmpeg, runCapture } from "./exec.js";
import { findVaapiDevice } from "./platformDecode.js";
import { MissingAvcPictures } from "./joinMovies.js";

/**
 * The player's preview and a High export. FFmpeg's AAC encoder changes the 3–12 kHz of a voice about 20 dB more at 128 kb/s
 * than at 256, where it was the largest change to the sound in a preview the editor found distorted (2026-12-03).
 */
export const PROGRAM_AUDIO_BITRATE = "256k";
export const BEST_AUDIO_BITRATE = "320k";
/** A Compressed export, where a small file is what the editor asked for. */
export const COMPRESSED_AUDIO_BITRATE = "128k";
export const PROXY_AUDIO_BITRATE = "96k";

export type RenderQuality = "preview" | "delivery";
export type HwAccel = "none" | "auto" | "nvenc" | "qsv" | "amf" | "vaapi" | "videotoolbox";

interface VideoFormat { width: number; height: number; fps: number }

export interface VideoEncoder {
  hdr?: HdrTransfer;
  nativeHdr?: { transfer: HdrTransfer; bitrate: number; metadata: string };
  /** 16-char lowercase hex payload of the canonical ISO/IEC 23001-8 `amve` box to stamp onto HEVC outputs. */
  ambientViewing?: string;
  name: string;
  args: string[];
  pixelFormat: string;
  /** Linux VA-API render node (`/dev/dri/renderD*`) when using `h264_vaapi`. */
  vaapiDevice?: string;
  /** Stays compatible with older caches for encoders whose settings are unchanged. */
  cacheKey: string;
}

const hardware = {
  nvenc: "h264_nvenc", amf: "h264_amf", qsv: "h264_qsv", vaapi: "h264_vaapi", videotoolbox: "h264_videotoolbox",
} as const;

const encoderProbe = new Map<string, Promise<VideoEncoder | undefined>>();

function busyEncoder(error: unknown): boolean {
  if (!(error instanceof FfmpegError)) return false;
  return /out of memory|device (?:is )?busy|too many (?:concurrent )?sessions|MFX_WRN_DEVICE_BUSY|kVTVideoEncoderMalfunctionErr|cannot create compression session|error creating compression session|-129(?:02|05|11|12|15)\b/i.test(error.stderr) ||
    (error.stderr.includes("-12908") && /hardware encoder may be busy/i.test(error.stderr));
}

/** Probe one frame with the same size, rate and encoder arguments as the job. */
function probeEncoder(name: string, format: VideoFormat, quality: RenderQuality, bin: string, warn?: (reason: string) => void) {
  const vaapiDevice = name === "h264_vaapi" ? findVaapiDevice() : undefined;
  if (name === "h264_vaapi" && !vaapiDevice) return Promise.resolve(undefined);
  const dimensions = format.width + "x" + format.height;
  const key = [bin, name, vaapiDevice ?? "", dimensions, format.fps, quality].join("|");
  const pixelFormat = name === "h264_mf" ? "nv12" : name === "h264_vaapi" ? "vaapi" : "yuv420p";
  let promise = encoderProbe.get(key);
  if (!promise) {
    const test = async (args: string[], cacheKey: string) => {
      const probeArgs = name === "h264_vaapi"
        ? [...FFMPEG_BASE_ARGS, "-vaapi_device", vaapiDevice!, "-f", "lavfi", "-i",
          `color=c=black:s=${dimensions}:r=${fnum(format.fps)}`, "-frames:v", "1",
          "-vf", "format=nv12,hwupload", "-c:v", name, ...args, "-f", "null", "-"]
        : [...FFMPEG_BASE_ARGS, "-f", "lavfi", "-i",
          `color=c=black:s=${dimensions}:r=${fnum(format.fps)}`, "-frames:v", "1",
          "-c:v", name, ...args, "-pix_fmt", pixelFormat, "-f", "null", "-"];
      await runCapture(bin, probeArgs);
      return { name, args, cacheKey, pixelFormat, ...(vaapiDevice ? { vaapiDevice } : {}) };
    };
    promise = test(encoderArgs(name, quality), name).catch((error: unknown) => {
      if (name !== "h264_videotoolbox" || !(error instanceof FfmpegError) || !/qscale not available/i.test(error.stderr)) throw error;
      // Intel VideoToolbox accepts average bitrate instead of constant quality. Scale the
      // target with the output: about 12.4 Mb/s for a 1080p30 delivery, half for a preview.
      const bitrate = Math.max(128_000, Math.round(format.width * format.height * format.fps * (quality === "delivery" ? 0.2 : 0.1)));
      logRender(`[render] ${name} has no constant quality here; trying an average bitrate of ${Math.round(bitrate / 1000)} kb/s`);
      return test(["-allow_sw", "0", "-b:v", String(bitrate)], name + "-" + bitrate);
    }).then(encoding => {
      logRender(`[render] hardware encoder ${name} works for ${dimensions} ${quality}`);
      return encoding;
    }, (error: unknown) => {
      // Process-start and session-limit failures can clear before the next job, and a stuck chip can answer again.
      const transient = (error instanceof FfmpegError && (!error.started || error.stuck)) || busyEncoder(error);
      if (transient) encoderProbe.delete(key);
      logRender(() => `[render] hardware encoder ${name} can't encode ${dimensions} ${quality}${transient ? " for now (busy, stuck or didn't start)" : ""}: ${logReason(error)}`, `probe:${key}`);
      warn?.(`${name} could not encode a ${dimensions} frame (${failureReason(error)}).`);
      return undefined;
    });
    encoderProbe.set(key, promise);
  }
  return promise;
}

export function softwareEncoder(quality: RenderQuality): VideoEncoder {
  return { name: "libx264", cacheKey: "libx264", args: encoderArgs("libx264", quality), pixelFormat: "yuv420p" };
}

/**
 * Original quality: software x264 at a rate that keeps up with camera originals (about 25 Mb/s for a 4K interview
 * shot at 20 Mb/s), so an export adds no visible loss of its own. Hardware encoders can't match it per bit.
 */
export function bestEncoder(): VideoEncoder {
  return { name: "libx264", cacheKey: "libx264-crf10", args: ["-preset", "slow", "-crf", "10"], pixelFormat: "yuv420p" };
}

export async function resolveEncoding(hwaccel: HwAccel | undefined, ffmpegPath: string | undefined, format: VideoFormat,
  quality: RenderQuality, warn?: (reason: string) => void, exporting = quality === "delivery", failed = new Set<string>()): Promise<VideoEncoder> {
  const policy = hwaccel ?? (exporting ? "auto" : "none");
  if (policy === "none") return softwareEncoder(quality);
  const available = await ffmpegEncoders(ffmpegPath).catch((error: unknown) => {
    logRender(() => `[render] couldn't list this ffmpeg's encoders: ${logReason(error)}`, "encoders");
    warn?.(`Could not list this ffmpeg's encoders (${failureReason(error)}).`);
    return new Set<string>();
  });
  const preferred = policy === "auto" ? [] : [hardware[policy]];
  const candidates = new Set<string>(preferred);
  if (policy === "auto" || exporting) {
    for (const vendor of Object.values(hardware)) candidates.add(vendor);
    // Windows drivers may expose their hardware H.264 encoder only through Media Foundation.
    if (exporting) candidates.add("h264_mf");
  }
  for (const name of candidates) {
    if (!available.has(name) || failed.has(name)) continue;
    const encoding = await probeEncoder(name, format, quality, resolveFfmpeg(ffmpegPath), warn);
    if (encoding) return encoding;
  }
  // Once per policy and outcome: a preview asks this for every section it plays.
  const skipped = [...candidates].filter(name => failed.has(name));
  const why = !candidates.size ? "none offered" : ![...candidates].some(name => available.has(name)) ? "this ffmpeg lists none of them"
    : skipped.length ? `${skipped.join(", ")} failed during a render` : "none could encode a test frame";
  const said = `${policy}|${quality}|${exporting}|${why}`;
  if (!softwareNoted.has(said)) {
    softwareNoted.add(said);
    logRender(`[render] using software encoder libx264 for ${exporting ? "exports" : "previews"} (hardware ${policy}: ${why})`);
  }
  return softwareEncoder(quality);
}

const softwareNoted = new Set<string>();

/** The encoder available for this output. A named device is preferred first for delivery. */
export async function resolveVideoEncoder(hwaccel?: HwAccel, ffmpegPath?: string, size = { width: 1280, height: 720 },
  warn?: (reason: string) => void, quality: RenderQuality = "preview"): Promise<string> {
  return (await resolveEncoding(hwaccel, ffmpegPath, { ...size, fps: 30 }, quality, warn)).name;
}

// Windows access violations, heap corruption and fast-fail exits can leave no diagnostic.
// Node can report the same exception as a signed or unsigned 32-bit exit code.
function driverCrash(error: FfmpegError) {
  return error.code !== null && [0xc0000005, 0xc0000374, 0xc0000409].includes(error.code >>> 0);
}

// How the same crash ends FFmpeg on a Mac or Linux. SIGKILL and SIGTERM mean something else: a system short of memory, or
// somebody stopping it.
const CRASH_SIGNALS = new Set<NodeJS.Signals | null>(["SIGSEGV", "SIGBUS", "SIGILL", "SIGABRT", "SIGTRAP"]);

const encodedWith = (error: unknown, encoder: string): error is FfmpegError =>
  error instanceof FfmpegError && error.started && encoder !== "libx264" &&
  error.args.some((arg, i) => arg === "-c:v" && error.args[i + 1] === encoder);

/** An encoder's own diagnostic, scoped to an invocation actually encoding video. */
export function hardwareEncoderFailure(error: unknown, encoder: string): boolean {
  if (!encodedWith(error, encoder)) return false;
  if (driverCrash(error)) return true;
  return error.stderr.includes("[" + encoder + " @") ||
    error.stderr.split("\n").some(line => line.includes("/" + encoder + " @") &&
      /error while opening encoder|could not open encoder|error submitting (?:a|video) frame to the encoder|error encoding a frame/i.test(line)) ||
    /No capable devices found|OpenEncodeSessionEx failed/i.test(error.stderr);
}

const endedAbruptly = (error: FfmpegError) => driverCrash(error) || error.stuck || CRASH_SIGNALS.has(error.killedBy);

/**
 * Whether the next encoder may do what this one didn't: it failed, crashed or got stuck. `renderRange` doesn't ask this, since
 * a hardware decoder can crash or stick the same run: it reads the footage on the CPU first, and only then does the encoder change.
 */
export function hardwareEncoderGaveUp(error: unknown, encoder: string): boolean {
  return hardwareEncoderFailure(error, encoder) || encodedWith(error, encoder) && endedAbruptly(error);
}

interface RenderEncoderOptions {
  hwaccel?: HwAccel;
  ffmpegPath?: string;
  quality?: RenderQuality;
  exportHeight?: number;
  best?: boolean;
  signal?: AbortSignal;
  concurrency?: number;
  stopBeforeBatch?: AbortSignal;
  onProgress?: (fraction: number) => void;
}

/**
 * Retry a render as a whole with the next encoder, so remuxing can never mix segments from different encoders. A
 * preview falls back as an export does: a hardware encoder that fails retries on the next one and finally on x264,
 * which also reads the footage with the software decoder.
 */
export async function withRenderEncoder<O extends RenderEncoderOptions, R extends { warnings: string[] }>(
  format: VideoFormat, opts: O, render: (attempt: O & { videoEncoder: VideoEncoder }, sectionReady: () => void) => Promise<R>,
): Promise<R> {
  const quality = opts.quality ?? "preview";
  const exporting = quality === "delivery" || opts.exportHeight !== undefined;
  const failed = new Set<string>();
  const warnings: string[] = [];
  const warn = (reason: string) => warnings.push(reason);
  const select = async () => opts.best ? bestEncoder() : resolveEncoding(opts.hwaccel, opts.ffmpegPath, format, quality, warn, exporting, failed);
  opts.signal?.throwIfAborted();
  let encoding = await select();
  let concurrency = opts.concurrency;
  let progress = 0;
  const onProgress = opts.onProgress && ((fraction: number) => {
    progress = Math.max(progress, fraction);
    opts.onProgress!(progress);
  });
  const useNext = async (error: unknown) => {
    const previous = encoding.name;
    failed.add(previous);
    encoding = await select();
    // Software x264 is already multi-threaded and holds much larger frame buffers per process.
    concurrency = encoding.name === "libx264" ? Math.min(opts.concurrency ?? 1, 2) : opts.concurrency;
    warn(`${previous} could not encode this ${exporting ? "export" : "preview"} (${failureReason(error)}); retried with ${encoding.name}.`);
  };
  for (;;) {
    opts.signal?.throwIfAborted();
    opts.stopBeforeBatch?.throwIfAborted();
    let reusable = false;
    try {
      const result = await render({ ...opts, videoEncoder: encoding, concurrency, onProgress }, () => { reusable = true; });
      result.warnings = [...warnings, ...result.warnings];
      return result;
    } catch (error) {
      // Its section was rendered again already and still lacks a picture: this encoder drops it every time.
      if (error instanceof MissingAvcPictures && encoding.name !== "libx264" && !opts.signal?.aborted && !opts.stopBeforeBatch?.aborted) {
        await useNext(error);
        continue;
      }
      if (opts.signal?.aborted || opts.stopBeforeBatch?.aborted ||
          !(error instanceof FfmpegError) || !hardwareEncoderGaveUp(error, encoding.name)) throw error;
      // A late failure can discard most of a delivery if we immediately switch encoder keys.
      // Both this and a busy session get the same single serial attempt. Crashed drivers still
      // go to the next encoder, leaving Windows recovery to renderFullCached.
      // A decoder failure can still benefit from the existing fallback to software decoding.
      // Retrying the same encoder with the same decoder won't help in that case.
      const decodeFailed = /error while decoding stream|error submitting packet to decoder/i.test(error.stderr);
      const resume = reusable && quality === "delivery" && !encoding.hdr && !decodeFailed;
      const crashed = endedAbruptly(error);
      // An encoder warning can precede the actual error opening a recording.
      if (resume && !crashed && /error opening input|invalid data found when processing input/i.test(error.stderr))
        throw error;
      const busy = busyEncoder(error);
      if ((concurrency ?? 1) > 1 && !crashed && (busy || resume)) {
        concurrency = 1;
        const reason = busy ? "could not open parallel sessions" : "stopped during export";
        logRender(() => `[render] retrying ${encoding.name} one section at a time: ${logReason(error)}`);
        warn(`${encoding.name} ${reason} (${failureReason(error)}) and retried the ${exporting ? "export" : "preview"} one section at a time.`);
      } else {
        await useNext(error);
      }
    }
  }
}

/** Encoder-specific quality flags. */
export function encoderArgs(encoder: string, quality: RenderQuality): string[] {
  const preview = quality === "preview";
  switch (encoder) {
    case "h264_nvenc":
      return preview
        // Low-latency tuning drops B-frames and lookahead: ~30% faster, same picture at preview quality.
        ? ["-preset", "p2", "-tune", "ll", "-rc", "vbr", "-cq", "28", "-b:v", "0"]
        : ["-preset", "p6", "-tune", "hq", "-rc", "vbr", "-cq", "19", "-b:v", "0", "-profile:v", "high"];
    case "h264_qsv":
      return preview ? ["-preset", "veryfast", "-global_quality", "28"] : ["-preset", "slow", "-global_quality", "20"];
    case "h264_amf":
      return preview
        ? ["-quality", "speed", "-rc", "cqp", "-qp_i", "26", "-qp_p", "26"]
        : ["-quality", "quality", "-rc", "cqp", "-qp_i", "18", "-qp_p", "18"];
    case "h264_vaapi":
      return preview ? ["-qp", "26"] : ["-qp", "20", "-profile:v", "high"];
    case "h264_mf":
      return ["-hw_encoding", "1", "-rate_control", "quality", "-quality", preview ? "55" : "80"];
    case "h264_videotoolbox":
      return ["-allow_sw", "0", "-q:v", preview ? "55" : "72"];
    default:
      return preview ? ["-preset", "veryfast", "-crf", "23"] : ["-preset", "slow", "-crf", "18"];
  }
}
