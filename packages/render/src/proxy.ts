/**
 * Low-bitrate H.264 proxies for scrubbing in the browser and for agents that
 * want to look at frames without pulling the original.
 */
import { randomUUID } from "node:crypto";
import { mkdir, readdir, stat, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { previewPixelHeight, type AudioTrackSelection } from "@scarlet/timeline";
import { audioMapArgs } from "./audioTrack.js";
import { FfmpegError, LOCAL_MEDIA_INPUT, canDeleteAmbientViewing, even, failureReason, ffmpegVersion, logRender, resolveFfprobe, runCapture, runFfmpeg, threadedAvcPreview, withStreamInfoFallback, type RunFfmpegOptions } from "./exec.js";
import { removeTemporary, renameWithRetry } from "./heldFile.js";
import { renderBatch } from "./segmentUtils.js";
import { seekInput } from "./matroskaSeek.js";
import { CUDA_FRAMES_INPUT, PRORES_INPUT, VIDEOTOOLBOX_INPUT, webmAlphaInput } from "./mediaInput.js";
import { cudaDecodes, cudaFailedOn } from "./cudaDecode.js";
import { nextVaapiDecoder, type VaapiDecoder, platformDecodeArgs, platformDecoder, platformDecoderFailed, type PlatformDecoder } from "./platformDecode.js";
import { NO_INDEX, OWN_CLOCK, PICTURE_EDGE, declaredRate, fromMoment, heldFrames, isSetRate, onScreenSeek, opensWithin, promisesRate, standsStill } from "./pictureSeek.js";
import { probeMedia, storedAsShown, unnamedMatrix, type FfprobeOutput, type ProbeResult } from "./probe.js";
import { toneMapFilters, type PictureColor } from "./hdr.js";
import { logConversionFilters } from "./effects.js";
import { yuvInputFilters, type LogConversion } from "./logConversion.js";
import { PROXY_AUDIO_BITRATE, resolveEncoding, softwareEncoder, type HwAccel, type VideoEncoder } from "./encoder.js";
import { chipWatch } from "./chipWatch.js";

const encodeWithSeek = (args: string[], opts: RunFfmpegOptions) =>
  withStreamInfoFallback(args, opts.signal, input => runFfmpeg(input, opts));

/** A preview copy's sound: stereo AAC at the proxy bitrate. */
const PROXY_AUDIO = ["-c:a", "aac", "-b:a", PROXY_AUDIO_BITRATE, "-ac", "2"];

export interface ProxyOptions {
  /** Directory keyed by source identity and proxy format. */
  checkpointDir?: string;
  /** Limit simultaneous HEVC hardware sessions. The engine leaves headroom for editing. */
  checkpointConcurrency?: number;
  /** Current editor demand, in source seconds. Consumed only when a worker can start a part. */
  takePriorityTime?: () => number | undefined;
  /** Seek at input and encode only this source-time window. */
  range?: { start: number; end: number };
  /** Target height in pixels (never upscaled); default 540 on the short edge. */
  height?: number;
  /** Zero-based audio stream index or `"all"` to mix all streams. Defaults to `0`. */
  audioTrack?: AudioTrackSelection;
  /** Hardware acceleration policy. Default "none" (libx264). */
  hwaccel?: HwAccel;
  /**
   * Turn camera Log footage into ordinary colour, for a copy that is played as it is. A video's own preview copy keeps
   * its Log picture, which the video's graph converts.
   */
  log?: LogConversion;
  /** Keep an alpha channel in a lightweight ProRes 4444 `.mov` preview copy instead of H.264 `.mp4`. */
  preserveAlpha?: boolean;
  onProgress?: (fraction: number) => void;
  onFallback?: (stage: "decode" | "encode") => void;
  /**
   * Asked before a whole video's copy is encoded, and again if another encoder takes over. The recipe names everything
   * besides the recording's own bytes that shapes the copy, so two copies of the same bytes by one recipe are
   * interchangeable. True when the caller has put such a copy at `output` itself: nothing is encoded then.
   */
  takeFinished?: (recipe: string) => Promise<boolean>;
  signal?: AbortSignal;
  ffmpegPath?: string;
  ffprobePath?: string;
}

export interface ProxyResult {
  output: string;
  duration: number;
  hasVideo: boolean;
  hasAudio: boolean;
  /** Video encoder used ("libx264" when no hardware encoder applied). */
  encoder?: string;
  /** Why a hardware encoder was passed over or given up on, when one was. */
  warnings: string[];
  /** `takeFinished` supplied the copy. */
  reused?: boolean;
}

/** One checkpoint of a preview copy: its file and the source seconds it holds. */
interface Part { index: number; name: string; path: string; start: number; end: number }

/** Checkpoints start on source frames, including at fractional rates. */
function checkpointSpan(fps: number) {
  return Math.max(1, Math.round(fps * 30)) / fps;
}

/** Locate an atomically published, video-only part while the rest of the
 * recording is being prepared. The caller verifies the source and picture clocks. */
export async function proxyCheckpoint(dir: string, height: number, fps: number, from: number, to: number) {
  const span = checkpointSpan(fps);
  const index = Math.floor((from + 1e-7) / span);
  if (from < 0 || to > (index + 1) * span + 1e-6) return;
  const encoders = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of encoders) {
    if (!entry.isDirectory() || !entry.name.endsWith("-" + height)) continue;
    const file = join(dir, entry.name, index + ".mp4");
    if ((await stat(file).catch(() => null))?.size) return { file, start: index * span };
  }
}

/** The size `scale=w=-2:h=2*trunc(min(height,ih)/2)` produces, for the encoder probe. */
function proxySize(probe: ProbeResult, height: number) {
  const h = Math.max(2, 2 * Math.trunc(Math.min(height, probe.height) / 2));
  return { width: even((probe.width * h) / probe.height), height: h };
}

/**
 * The label of a copy in BT.709. Chromium takes a picture under 720 lines for BT.601 unless its matrix, primaries and
 * transfer are all named, and a recording may leave out any of them. What it does name, the copy keeps.
 */
const bt709Label = (color?: PictureColor) =>
  `setparams=colorspace=bt709${color?.primaries ? "" : ":color_primaries=bt709"}${color?.transfer ? "" : ":color_trc=bt709"}`;

function videoArgs(probe: ProbeResult, height: number, encoding: VideoEncoder, opts: ProxyOptions, hardwareDecode: boolean, toneMap: string[], chip?: PlatformDecoder): {
  input: string[]; output: string[];
  /** Input arguments for a second, hardware-decoded lane beside the CPU's, when parts can be made side by side. */
  hardwareLane?: string[];
} {
  const encoder = encoding.name;
  const scale = `w=-2:h='2*trunc(min(${height},ih)/2)'`;
  const stream = (probe.raw as FfprobeOutput | undefined)?.streams?.find(s => s.codec_type === "video" && !s.disposition?.attached_pic);
  const label = !toneMap.length && (stream?.color_space === "bt709" || unnamedMatrix(probe) === "bt709") ? [bt709Label(probe.color)] : [];
  // An HDR picture is made small first and then tone-mapped to SDR, so the tone-mapping works on the preview's pixels.
  const picture = [...yuvInputFilters(probe), `scale=${scale}`, ...toneMap, ...label].join(",");
  // Every half second is a keyframe so a seek decodes at most 15 pictures.
  const keyframes = ["-force_key_frames", "expr:gte(t,n_forced*0.5)"];
  // Older FFmpeg MP4 defaults duplicate the first picture to fill an audio lead.
  // Keep each filtered frame and its timestamp, including a partial-frame input seek.
  const clock = ["-fps_mode:v", "passthrough"];
  if (probe.videoTimeBase) clock.push("-enc_time_base:v", probe.videoTimeBase);
  const hevcPlatformDecode = hardwareDecode && chip && probe.videoCodec === "hevc" ? platformDecodeArgs(chip) : [];
  if (encoder === "libx264") {
    return { input: hevcPlatformDecode, output: [
      "-vf", picture, "-c:v", "libx264", "-preset", opts.range ? "ultrafast" : "veryfast",
      "-crf", "28", ...keyframes, ...clock, "-pix_fmt", "yuv420p", "-profile:v", "high",
    ] };
  }
  const nativeCodec = probe.videoCodec === "h264" || probe.videoCodec === "hevc";
  const upright = storedAsShown(probe);
  // Not every hardware encoder honours forced keyframes, but all of them bound the GOP.
  const gop = Math.max(1, Math.round((probe.fps || 30) / 2));
  const encode = ["-c:v", encoder, ...encoding.args, ...keyframes, ...clock, "-g", String(gop),
    // A forced I-frame is a seek point only when it is also an IDR frame.
    ...(encoder === "h264_nvenc" ? ["-forced-idr", "1"] : encoder === "h264_qsv" ? ["-forced_idr", "1"] : []), "-profile:v", "high"];
  // Keep 4K pictures on the GPU from decode to encode; only the small proxy is written out.
  if (hardwareDecode && encoder === "h264_nvenc" && nativeCodec && upright && !probe.hasAlpha && !toneMap.length && cudaDecodes(probe)) {
    return { input: [...CUDA_FRAMES_INPUT],
      output: ["-vf", [`scale_cuda=${scale}:format=yuv420p:interp_algo=bicubic`, ...label].join(","), ...encode] };
  }
  const threaded = opts.hwaccel === "auto" && threadedAvcPreview && probe.videoCodec === "h264";
  const appleDecode = hardwareDecode && encoder === "h264_videotoolbox" && nativeCodec;
  const vaapi = encoder === "h264_vaapi" && encoding.vaapiDevice;
  const decodeInput = appleDecode && !threaded ? [...VIDEOTOOLBOX_INPUT] : hevcPlatformDecode;
  return {
    // Windows and Linux read an HEVC original with the graphics chip's decoder when hardware is enabled.
    input: vaapi ? ["-vaapi_device", vaapi, ...decodeInput] : decodeInput,
    output: vaapi
      ? ["-vf", `${picture},format=nv12,hwupload`, ...encode]
      : ["-vf", picture, ...encode, "-pix_fmt", "yuv420p"],
    // The CPU decodes AVC fastest here, and VideoToolbox's decoder is otherwise idle: it makes parts of its own at
    // the same time, the same pictures, while costing the CPU's lane little. A 30 s 4K part took 2.0 s on the CPU
    // alone and 2.1 s beside a VideoToolbox part, which took 5.0 s (M5 Max, 2026-11-26).
    hardwareLane: appleDecode && threaded ? [...VIDEOTOOLBOX_INPUT] : undefined,
  };
}

/**
 * A drawn graphic's movie keeps a held picture once and points its repeats at the same bytes (`compactGraphicMovie`).
 * Decode and scale each kept picture once, and give it back at its repeats' own times: the file is the same, byte for
 * byte, as when every repeat is decoded. Undefined for a movie that shares nothing, or whose clock isn't near a steady one.
 */
async function heldPictures(input: string, probe: ProbeResult, opts: ProxyOptions): Promise<{ input: string[]; filter: string } | undefined> {
  // Only packets that share bytes make the picture larger than the file that holds it.
  const { streams, format } = (probe.raw ?? {}) as FfprobeOutput;
  const ticks = /^1\/(\d+)$/.exec(probe.videoTimeBase ?? "")?.[1];
  if (!ticks || streams?.length !== 1 || !(Number(streams[0]!.bit_rate) > Number(format?.bit_rate))) return;
  const { stdout } = await runCapture(resolveFfprobe(opts.ffprobePath), ["-v", "error", "-select_streams", "v:0",
    "-show_entries", "packet=pts,pos", "-of", "csv=p=0", ...LOCAL_MEDIA_INPUT, input], { signal: opts.signal });
  const times = stdout.toString("utf8").trim().split(/\r?\n/).map(line => Number(line.split(",")[0]));
  const last = times.length - 1, step = Math.round(times[last]! / last);
  if (times[0] !== 0 || !(step > 0)) return;
  // The packets' own times, as the even step and the few places that leave it by a tick.
  let clock = `N*${step}`, drift = 0;
  for (const [i, time] of times.entries()) {
    const change = time - i * step - drift;
    if (!change) continue;
    drift += change;
    if (!(Math.abs(drift) < step / 2) || clock.length > 16_000) return;
    clock += `${change > 0 ? "+" : "-"}${Math.abs(change)}*gte(N,${i})`;
  }
  // Keep the last packet even when it repeats: the pictures end with it.
  return { input: ["-bsf:v", `noise=drop='lt(n,${last})*eq(pos,ld(0))+0*st(0,pos)'`],
    filter: `fps=${ticks}/${step},settb=1/${ticks},setpts='${clock}'` };
}

/** Raise this when a copy changes in a way FFmpeg's arguments don't show, such as how its parts are joined. */
const PROXY_FORMAT = 1;

/** Undefined when this FFmpeg can't say what it is: its copies can't be told from another version's. */
async function proxyRecipe(input: string, probe: ProbeResult, picture: string[], encoding: VideoEncoder, opts: ProxyOptions): Promise<string | undefined> {
  const version = await ffmpegVersion(opts.ffmpegPath).catch(() => "");
  if (!version) return;
  const sound = probe.hasAudio
    ? [...audioMapArgs({ audioTrack: opts.audioTrack, audioStreamCount: probe.audioStreams?.length }, { channelLayout: "stereo", label: "pa" }), ...PROXY_AUDIO] : [];
  // A file is read by its ending as well as its bytes: one without an index is never made in parts.
  return JSON.stringify([PROXY_FORMAT, version, extname(input).toLowerCase(), !!opts.checkpointDir, encoding.cacheKey, picture, sound]);
}

export async function makeProxy(input: string, output: string, opts: ProxyOptions = {}): Promise<ProxyResult> {
  const { onProgress } = opts;
  if (!onProgress) return encodeProxy(input, output, opts, true);
  // A retry can start at an earlier checkpoint or switch encoders and start over.
  // Keep one progress bar across attempts and finish only after the file is ready.
  let shown = 0;
  const result = await encodeProxy(input, output, { ...opts, onProgress: fraction => {
    if (fraction > shown && fraction < 1) onProgress(shown = fraction);
  } }, true);
  onProgress(1);
  return result;
}

async function encodeProxy(input: string, output: string, opts: ProxyOptions, hardwareDecode: boolean, retryDecoder?: VaapiDecoder): Promise<ProxyResult> {
  // The chip got stuck a moment ago. Read on the CPU from the start, as `renderRange` does.
  if (performance.now() < chipWatch.restUntil) hardwareDecode = false;
  const probe = await probeMedia(input, { ffprobePath: opts.ffprobePath, signal: opts.signal });
  const height = Math.max(2, Math.round(opts.height ?? previewPixelHeight(probe)));
  const hasVideo = probe.hasVideo && !probe.isStillImage;
  const alphaProxy = hasVideo && !!probe.hasAlpha && (opts.preserveAlpha || /\.mov$/i.test(output));
  const warnings: string[] = [];
  const encoding = alphaProxy
    ? undefined
    : hasVideo && probe.width && probe.height
      ? await resolveEncoding(opts.hwaccel, opts.ffmpegPath, { ...proxySize(probe, height), fps: probe.fps || 30 },
        "preview", reason => warnings.push(reason))
      : softwareEncoder("preview");
  const encoder = alphaProxy ? "prores_ks" : encoding!.name;
  const hardwarePolicy = opts.hwaccel ?? "none";
  // Allow VA-API / D3D11VA HEVC decoding even when encoding falls back to libx264,
  // while honoring an explicit (or default) software setting (`hwaccel: "none"`).
  const chip = !alphaProxy && hasVideo && hardwareDecode && probe.videoCodec === "hevc" && hardwarePolicy !== "none"
    ? retryDecoder ?? await platformDecoder(opts.ffmpegPath) : undefined;
  // FFmpeg turns RGB into BT.601 by itself, and says nothing of it.
  const fromRgb = !probe.color?.hdr && /rgb|bgr|gbr|pal8/.test(probe.pixFmt ?? "")
    ? ["format=gbrp", "scale=out_color_matrix=bt709:out_range=tv", "format=yuv420p", bt709Label(probe.color)] : [];
  const stripAmbient = !alphaProxy && hasVideo && probe.color?.hdr && await canDeleteAmbientViewing(opts.ffmpegPath)
    ? ["sidedata=mode=delete:type=AMBIENT_VIEWING_ENVIRONMENT"] : [];
  const video = alphaProxy
    ? {
        input: probe.videoCodec === "prores" ? [...PRORES_INPUT] : await webmAlphaInput(probe, opts.ffmpegPath, warning => warnings.push(warning)),
        output: [
          // As a graphic of Scarlet's own: BT.709, whatever the file is in.
          "-vf", [...yuvInputFilters(probe), ...(unnamedMatrix(probe) === "bt709" ? ["setparams=colorspace=bt709"] : []), ...(probe.pixFmt === "pal8" ? ["format=rgba"] : []),
            `scale=w=-2:h='2*trunc(min(${height},ih)/2)':flags=bicubic:out_color_matrix=bt709:out_range=tv,format=yuva444p10le,setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709`].join(","),
          "-c:v", "prores_ks", "-thread_type:v", "slice", "-profile:v", "4444", "-qscale:v", "13", "-pix_fmt", "yuva444p10le", "-alpha_bits", "8", "-vendor", "apl0",
          "-fps_mode:v", "passthrough",
          ...(probe.videoTimeBase ? ["-enc_time_base:v", probe.videoTimeBase] : []),
          "-color_range", "tv", "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709",
        ],
      }
    : hasVideo
      ? videoArgs(probe, height, encoding!, opts, hardwareDecode, [...await toneMapFilters(probe.color?.hdr, opts.ffmpegPath, probe.color?.sdrLook), ...stripAmbient, ...logConversionFilters(opts.log), ...fromRgb], chip)
      : undefined;

  // A transparent copy is always decoded on the CPU, so there `hardwareDecode` is false only once this has failed.
  const held = alphaProxy && hardwareDecode && !opts.range && probe.videoCodec === "prores" ? await heldPictures(input, probe, opts) : undefined;
  if (held && video) {
    video.input.push(...held.input);
    video.output[1] += "," + held.filter;
  }

  async function retry(error: unknown): Promise<ProxyResult> {
    // FFmpeg before 7.0 can't filter an input's packets. Decoding every repeat makes the same file.
    if (held && error instanceof FfmpegError && !opts.signal?.aborted) return encodeProxy(input, output, opts, false);
    if (alphaProxy || !(error instanceof FfmpegError) || opts.signal?.aborted) throw error;
    // The decoder or scale filter can reject this stream even though the encoder works. Completed
    // checkpoints have the same codec and clock, so this retry picks up at the failed part.
    if (video?.input.includes("-hwaccel")) {
      const next = typeof chip === "object" && video.input.includes("vaapi") ? nextVaapiDecoder(chip.remaining) : undefined;
      if (!next) opts.onFallback?.("decode");
      const result = await encodeProxy(input, output, opts, !!next, next);
      if (result.encoder === encoder) {
        if (!next) warnings.push(`The accelerated input failed (${failureReason(error)}); decoded on the CPU and encoded with ${encoder}.`);
        // The same encoder worked once the CPU decoded: CUDA can't read this format, so its other reads skip it too.
        if (video.input.includes("cuda")) cudaFailedOn(probe, error);
        else if (chip && video.input.some(arg => arg === "d3d11va" || arg === "vaapi")) platformDecoderFailed(chip, error);
      }
      return { ...result, warnings: [...warnings, ...result.warnings] };
    }
    if (encoder === "libx264") throw error;
    opts.onFallback?.("encode");
    const result = await encodeProxy(input, output, { ...opts, hwaccel: "none" }, false);
    return { ...result, warnings: [...warnings, `${encoder} could not make this preview copy (${failureReason(error)}); used libx264.`, ...result.warnings] };
  }

  if (opts.takeFinished && encoding && video && !opts.range) {
    const recipe = await proxyRecipe(input, probe, video.output, encoding, opts);
    if (recipe && await opts.takeFinished(recipe)) {
      return { output, duration: probe.duration, hasVideo, hasAudio: probe.hasAudio, encoder, warnings, reused: true };
    }
    opts.signal?.throwIfAborted();
  }

  const pictureDuration = probe.videoDuration ?? probe.duration;
  // Phone recordings whose frame rate drifts a little are saved in parts too, so a restart keeps them; only the
  // scrub previews need a steady rate to map a part's pictures back to source frames, and they check for it. Without an
  // index, a part would begin at the next key picture.
  if (!alphaProxy && opts.checkpointDir && !opts.range && !NO_INDEX.test(input) && video && encoding && pictureDuration > 30 && probe.fps > 0 && probe.videoStartPts === 0 && probe.videoStart === 0) {
    // Align each boundary to a picture frame. Encode audio from the original once
    // so independent AAC encodes cannot introduce gaps at those boundaries.
    // An earlier version's parts of a recording that names no colours don't name any either. Where a file starts to, FFmpeg
    // starts its clocks again, so parts of both kinds would throw the picture out of step. Those are made again.
    const named = fromRgb.length || (!probe.color?.hdr && !opts.log && unnamedMatrix(probe) === "bt709") ? "-bt709" : "";
    const dir = join(opts.checkpointDir, encoding.cacheKey + named + "-" + height);
    await mkdir(dir, { recursive: true });
    const span = checkpointSpan(probe.fps);
    // The final pass copies the parts and the sound into one file, so it keeps a share of the bar.
    const PARTS = 0.9;
    // The sound needs no picture decoding, so it is encoded while the parts are rather than after them.
    const heard = { audioTrack: opts.audioTrack, audioStreamCount: probe.audioStreams?.length };
    const sound = probe.hasAudio ? encodeSound(input, join(dir, randomUUID() + ".sound.m4a"), heard, opts) : undefined;
    const all: Part[] = [];
    for (let i = 0; i * span < pictureDuration - 0.000001; i++) {
      // A VFR checkpoint can begin between pictures. Older parts after the first rounded that offset to milliseconds.
      const name = (i > 0 && !probe.previewClock ? "pts-" : "") + i + ".mp4";
      all.push({ index: i, name, path: join(dir, name), start: i * span, end: Math.min(pictureDuration, (i + 1) * span) });
    }
    const todo: Part[] = [];
    for (const part of all) if (!(await stat(part.path).catch(() => null))?.size) todo.push(part);
    // Progress counts finished parts and the seconds of each part being made, whichever lane is making it.
    let finished = all.filter(part => !todo.includes(part)).reduce((sum, part) => sum + part.end - part.start, 0);
    const making = new Map<number, number>();
    const report = () => {
      const fraction = PARTS * Math.min(pictureDuration, finished + [...making.values()].reduce((a, b) => a + b, 0)) / pictureDuration;
      opts.onProgress?.(fraction);
    };
    report();
    // A part is published by the first lane to finish it; the other one's copy is dropped.
    const published = new Set<number>();
    async function makePart(part: Part, inputArgs: string[], signal: AbortSignal | undefined) {
      const temp = part.path + "." + randomUUID() + ".part.mp4";
      try {
        await encodeWithSeek(["-y", ...inputArgs, "-ss", String(part.start), ...await seekInput(input, part.start, { signal, ffmpegPath: opts.ffmpegPath }),
          "-t", String(part.end - part.start), "-map", "0:v:0", ...video!.output, "-movie_timescale", "1000000", "-an", temp], {
          ffmpegPath: opts.ffmpegPath, signal,
          onProgress: t => {
            if (published.has(part.index)) return;
            making.set(part.index, Math.max(making.get(part.index) ?? 0, Math.min(part.end - part.start, t)));
            report();
          },
        });
        if (published.has(part.index)) return;
        published.add(part.index);
        // Only a stop of the whole copy ends the wait: the other lane counts on this part now.
        await renameWithRetry(temp, part.path, opts.signal);
        making.delete(part.index);
        finished += part.end - part.start;
        report();
      } finally {
        // A cancelled encode can reject immediately on retry. Clean up before creating that promise.
        await removeTemporary(temp);
      }
    }
    // The CPU makes parts from the front, the hardware lane from the back, until they meet.
    let front = 0, back = todo.length - 1;
    // A seek changes only the next unclaimed part. The assembly list stays in source order.
    // Variable-rate checkpoints aren't eligible as individual previews, so finish those in order.
    const takePart = (atFront: boolean) => {
      const time = probe.previewClock && opts.takePriorityTime?.();
      if (time !== undefined) {
        const index = Math.floor((time + 1e-7) / span);
        const wanted = todo.findIndex((part, i) => i >= front && i <= back && part.index === index);
        const next = atFront ? front : back;
        if (wanted >= 0 && wanted !== next) todo.splice(next, 0, todo.splice(wanted, 1)[0]!);
      }
      return todo[atFront ? front++ : back--]!;
    };
    // A single HEVC decode leaves other Apple media engines idle. Give each session its own
    // checkpoint, with the same frame clock and encoder. AVC already has its own two-lane policy.
    const parallel = probe.videoCodec === "hevc" && !probe.color?.hdr && encoder === "h264_videotoolbox" && hardwareDecode
      ? Math.min(todo.length, 4, Math.floor(opts.checkpointConcurrency ?? 1)) : 1;
    const stopHardware = new AbortController();
    const hardwareSignal = opts.signal ? AbortSignal.any([opts.signal, stopHardware.signal]) : stopHardware.signal;
    const held = new Map<number, Promise<boolean>>();
    const hardwareLane = (async () => {
      if (!video.hardwareLane) return;
      while (front < back) {
        const part = takePart(false);
        const job = makePart(part, video.hardwareLane, hardwareSignal).then(() => true, (error: unknown) => {
          if (!hardwareSignal.aborted) warnings.push(`VideoToolbox could not decode part ${part.index + 1} of this preview copy (${failureReason(error)}); decoded it on the CPU.`);
          return false;
        });
        held.set(part.index, job);
        if (!await job) return;
      }
    })();
    try {
      try {
        if (parallel > 1) {
          await renderBatch(todo.length, parallel, opts.signal, (_, signal) => makePart(takePart(true), video.input, signal));
        } else {
          while (front <= back) await makePart(takePart(true), video.input, opts.signal);
        }
        // Then the parts the hardware lane took: one it couldn't make is made here, and the one it is still making is
        // raced, so a slow hardware decode never makes the copy later than the CPU alone would have.
        for (const part of todo) {
          if (published.has(part.index)) continue;
          const hardware = held.get(part.index);
          if (!hardware) { await makePart(part, video.input, opts.signal); continue; }
          const race = new AbortController();
          const cpu = makePart(part, video.input, opts.signal ? AbortSignal.any([opts.signal, race.signal]) : race.signal);
          const first = await Promise.race([hardware.then(ok => ok ? "hardware" : "failed"), cpu.then(() => "cpu")]);
          if (first === "hardware") {
            race.abort();
            await cpu.catch(() => {});
          } else if (first === "cpu") stopHardware.abort();
          else await cpu;
        }
      } catch (error) {
        stopHardware.abort();
        await hardwareLane;
        await sound?.stop();
        // A busy device may still accept one session. All writers have closed and published
        // parts survive the retry, just as they do when an interrupted import resumes.
        if (parallel > 1 && error instanceof FfmpegError && !opts.signal?.aborted) {
          const result = await encodeProxy(input, output, { ...opts, checkpointConcurrency: 1 }, hardwareDecode, retryDecoder);
          result.warnings.unshift(`Could not cache multiple sections at once (${failureReason(error)}); continued one at a time.`);
          return result;
        }
        // Awaited here, so the finally below doesn't leave its rejection unheard while it stops the sound.
        return await retry(error);
      }
      await hardwareLane;
      const parts: Part[] = [];
      for (const part of all) {
        opts.signal?.throwIfAborted();
        // A VFR screen capture may hold a picture for this entire part. An empty MP4 stops concat at that point.
        if ((probe.previewClock && !promisesRate(input)) || (await probeMedia(part.path, { ffprobePath: opts.ffprobePath, signal: opts.signal })).hasVideo) parts.push(part);
      }
      const manifest = join(dir, randomUUID() + ".ffconcat");
      try {
        // Place each part at its source boundary, preserving the hold through any intervening empty parts.
        const list = parts.flatMap(({ name, start }, i) => [
          "file " + name, "inpoint 0", "duration " + ((parts[i + 1]?.start ?? pictureDuration) - start).toFixed(9),
        ]);
        await writeFile(manifest, list.join("\n") + "\n");
        const audio = sound
          ? [...LOCAL_MEDIA_INPUT, "-i", await sound.ready(), "-map", "0:v:0", "-map", "1:a:0", "-c:a", "copy"]
          : ["-map", "0:v:0", "-an"];
        await runFfmpeg(["-y", "-f", "concat", "-safe", "1", "-i", manifest, ...audio,
          "-c:v", "copy", "-movflags", "+faststart", output], { signal: opts.signal, ffmpegPath: opts.ffmpegPath,
          onProgress: opts.onProgress && (t => opts.onProgress!(PARTS + (1 - PARTS) * Math.min(1, t / Math.max(probe.duration, pictureDuration)))) });
      } finally { await removeTemporary(manifest); }
    } finally { await sound?.stop(); }
    // The engine logs every finished proxy; this says only what it can't, that an earlier run's parts were reused.
    const kept = all.length - todo.length;
    if (kept) logRender(`[media] proxy resumed: ${kept} of ${all.length} parts kept from an earlier run, ${todo.length} encoded now`);
    return { output, duration: probe.duration, hasVideo, hasAudio: probe.hasAudio, encoder, warnings };
  }
  const args = ["-y", ...(video?.input ?? [])];
  const uneven = !!opts.range && await standsStill(probe, opts.range, opts), first = probe.videoStart ?? 0;
  // A short copy opens on the picture on screen at its start, which these files don't give a seek there. Its sound is read apart.
  const apart = !!opts.range && !!video && (uneven || NO_INDEX.test(input)) && (first <= PICTURE_EDGE || opts.range.start >= first);
  if (apart) {
    // An average says nothing of how close the pictures come.
    const { start, end } = opts.range!, at = Math.max(start, first), told = Math.max(probe.fps, declaredRate(probe)), rate = isSetRate(told) ? Math.min(60, told) : 60;
    const { from, lead } = await onScreenSeek(input, at, opts), moment = lead + start - at;
    video.output[1] = [...(uneven ? heldFrames(moment, end - start, rate, Math.ceil((end - start) * rate), opensWithin(declaredRate(probe))) : fromMoment(moment, end - start)), video.output[1]].join(",");
    args.push(...OWN_CLOCK, ...(from > 0 ? ["-noaccurate_seek", "-ss", String(from)] : []), ...await seekInput(input, from, opts));
  }
  if (!apart || probe.hasAudio) {
    if (opts.range) args.push("-ss", String(opts.range.start));
    args.push(...await seekInput(input, opts.range?.start ?? 0, opts));
  }
  if (opts.range) args.push("-t", String(opts.range.end - opts.range.start));
  if (video) args.push("-map", "0:v:0", ...video.output);
  else args.push("-vn");
  if (probe.hasAudio) {
    args.push(...audioMapArgs({ audioTrack: opts.audioTrack, audioStreamCount: probe.audioStreams?.length }, { channelLayout: "stereo", label: "pa", input: apart ? 1 : 0 }), ...PROXY_AUDIO);
  } else {
    args.push("-an");
  }
  // Preserve a first picture that starts between millisecond ticks, including when it starts after the sound.
  args.push("-movie_timescale", "1000000", "-movflags", "+faststart", output);

  const duration = opts.range ? opts.range.end - opts.range.start : probe.duration;
  try {
    await encodeWithSeek(args, {
      ffmpegPath: opts.ffmpegPath,
      signal: opts.signal,
      onProgress: opts.onProgress
        ? (t) => opts.onProgress!(duration > 0 ? Math.min(1, t / duration) : 0)
        : undefined,
    });
  } catch (error) {
    return retry(error);
  }
  return { output, duration, hasVideo, hasAudio: probe.hasAudio, encoder, warnings };
}

/**
 * Encode a preview copy's sound alone from the original, as the one-pass copy does, into `file`. `ready` gives the
 * file once it is complete; `stop` ends the encode if it still runs and removes the file.
 */
function encodeSound(input: string, file: string, heard: { audioTrack?: AudioTrackSelection; audioStreamCount?: number }, opts: ProxyOptions) {
  const stopped = new AbortController();
  const signal = opts.signal ? AbortSignal.any([opts.signal, stopped.signal]) : stopped.signal;
  const job = runFfmpeg(["-y", ...LOCAL_MEDIA_INPUT, "-i", input, "-vn",
    ...audioMapArgs(heard, { channelLayout: "stereo", label: "pa" }), ...PROXY_AUDIO, file], { ffmpegPath: opts.ffmpegPath, signal });
  // Its failure is reported when the file is asked for; a copy stopped early never asks.
  job.catch(() => {});
  return {
    async ready() { await job; return file; },
    async stop() {
      stopped.abort();
      await job.catch(() => {});
      await removeTemporary(file);
    },
  };
}
