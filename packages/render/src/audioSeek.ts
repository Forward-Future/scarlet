import type { BigIntStats } from "node:fs";
import { stat } from "node:fs/promises";
import type { MediaAsset } from "@scarlet/timeline";
import type { ResolvedAudioTrack } from "./audioTrack.js";
import { LOCAL_MEDIA_INPUT, resolveFfprobe, runCapture } from "./exec.js";
import { cachedMediaHeaders } from "./probe.js";
import { shareAudio, type SharedAudio } from "./sharedAudio.js";

interface Clock {
  rate: number;
  frame: number;
  /** End of the first decoded frame, in samples relative to the container's origin. */
  firstEnd: number;
}
interface Probe {
  format?: { start_time?: string; format_name?: string };
  streams?: { codec_name?: string; sample_rate?: string; start_time?: string }[];
  frames?: { pts_time?: string; nb_samples?: number }[];
}

/**
 * A recorder can stamp 1024-sample AAC frames to milliseconds. At 48 kHz they then appear
 * 1008 or 1056 samples apart, even after remuxing to MP4. Seeking from a different packet
 * for each section puts the same sound at different offsets on either side of the join.
 * Only correct a regular decoded cadence with this small timestamp jitter.
 */
function roundedClock(probe: Probe): Clock | undefined {
  const stream = probe.streams?.[0], frames = probe.frames ?? [];
  if (stream?.codec_name !== "aac" || frames.length < 3) return;
  const rate = Number(stream.sample_rate), frame = frames[1]!.nb_samples;
  const first = frames[0]!.nb_samples;
  if (!(rate > 0) || !frame || !first || first > frame || frames.slice(1).some(f => f.nb_samples !== frame)) return;
  const origin = Number(probe.format?.start_time), start = Number(stream.start_time);
  const pts = frames.map(f => (Number(f.pts_time) - origin) * rate);
  if (!Number.isFinite(start) || !pts.every(Number.isFinite)) return;
  const tick = rate / 1000 + 1;
  const firstSample = Math.round((start - origin) * rate);
  if (Math.abs(pts[0]! - firstSample) > tick) return;
  // The decoder may have dropped priming across several packets. Its first frame can be
  // shorter, with its timestamp rounded again. The declared stream start already excludes it.
  const firstEnd = firstSample + first;
  const errors = pts.slice(1).map((t, i) => Math.abs(t - (firstEnd + i * frame)));
  if (errors.every(n => n <= 1) || errors.some(n => n > tick)) return;
  return { rate, frame, firstEnd };
}

// Keep every selected stream's rate, even when only its neighbor needs timestamp correction.
interface StreamClock { rate: number; clock?: Clock; moviePcm: boolean; overlaps: boolean }

export function moviePcm(format?: string, codec?: string) {
  return !!format?.split(",").includes("mov") && /^pcm_s(?:16|24|32)(?:be|le)$/.test(codec ?? "");
}
/** Whether a codec builds each packet on the ones before it, as all but the lossless ones do. */
const overlapsPackets = (codec?: string) => !!codec && !/^(?:pcm_|flac$|alac$)/.test(codec);
/**
 * Whether a cut into this file used to open on silence or on a wrong wave, by its name or what its import recorded: the
 * packets of its sound overlap, and only AAC was given a lead-in. The sound of a file with a picture was read from the
 * key picture before the cut, which is lead-in enough, but an MP4's MP3 or Opus had none for a cut on a key picture,
 * where sections of playback often start. Cache keys say so, which sets its cuts apart from the ones made then.
 */
export function openedOnGap(asset: MediaAsset | undefined): boolean {
  const type = asset?.originalPlaybackType ?? "";
  return asset?.kind === "audio" ? /\.(mp[23]|og[ga]|opus|wma|web[ma]|e?ac3)$/i.test(asset.path) || /codecs="(?!mp4a|alac|flac|pcm_)/.test(type)
    : /^video\/(mp4|quicktime); codecs="[^"]*,(mp3|opus)"/.test(type);
}
/**
 * Whether the end of a speed ramp used to skip a moment of this file, by the same signs: its sound comes in longer frames
 * than the bit that is repeated there.
 */
export function lostAtRampEnd(asset: MediaAsset | undefined): boolean {
  return !!asset && (/\.(wav|w64|flac)$/i.test(asset.path) || /codecs="[^"]*(alac|flac)/.test(asset.originalPlaybackType ?? ""));
}
const clocks = new Map<string, StreamClock>();
const pending = new Map<string, SharedAudio<StreamClock>>();

async function readClock(file: string, stream: number, bin: string, info: BigIntStats, signal?: AbortSignal) {
  const stamp = [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":");
  const key = JSON.stringify([bin, file, stamp, stream]);
  signal?.throwIfAborted();
  const known = clocks.get(key);
  if (known) return known;
  return shareAudio(pending, key, signal, async stop => {
    // A late microphone can be a long scan from the start. Reuse verified headers for other codecs.
    const headers = bin === resolveFfprobe() ? cachedMediaHeaders(file, info) : undefined;
    const header = headers?.streams?.filter(s => s.codec_type === "audio")[stream];
    const probe = async (): Promise<StreamClock> => {
      if (header?.codec_name && header.codec_name !== "aac") return {
        rate: Number(header.sample_rate), moviePcm: moviePcm(headers?.format?.format_name, header.codec_name),
        overlaps: overlapsPackets(header.codec_name),
      };
      const { stdout } = await runCapture(bin, ["-v", "error", "-select_streams", `a:${stream}`, "-read_intervals", "%+#8",
        "-show_entries", "frame=pts_time,nb_samples:stream=codec_name,sample_rate,start_time:format=start_time,format_name",
        "-of", "json", ...LOCAL_MEDIA_INPUT, file], { signal: stop, maxStdout: 64 * 1024 });
      const parsed: Probe = JSON.parse(stdout.toString());
      const selected = parsed.streams?.[0];
      if (!selected) throw new Error(`Could not inspect audio stream ${stream + 1}.`);
      return { rate: Number(selected.sample_rate), clock: roundedClock(parsed), overlaps: overlapsPackets(selected.codec_name),
        moviePcm: moviePcm(parsed.format?.format_name, selected.codec_name) };
    };
    // A failed inspection must not publish uncorrected samples under a corrected mix or loudness key.
    // Retry once, then let the caller retry the render.
    const clock = await probe().catch(() => { stop.throwIfAborted(); return probe(); });
    clocks.set(key, clock);
    if (clocks.size > 256) clocks.delete(clocks.keys().next().value!);
    return clock;
  });
}

/**
 * Seek a little early on a boundary shared by every sample rate. Restore the frame clock
 * before trimming the partial packet at the seek and resuming ordinary mixing.
 */
function correction(clock: Clock | undefined, start: number, lead: number): string {
  const trim = `atrim=start=${lead},asetpts=PTS-round(${lead}/TB)`;
  if (!clock) return trim;
  const { rate, frame, firstEnd } = clock;
  const offset = Math.round(start * rate) - firstEnd;
  // If a delayed stream begins here its first decoded frame can still include the priming
  // trim. Snap that frame's end, then each subsequent frame's start, including a short tail.
  const partial = "if(eq(N,0),NB_SAMPLES,0)";
  const restored = `round((PTS+${partial}+(${offset}))/${frame})*${frame}-(${offset})-${partial}`;
  // Leave a larger discontinuity later in the recording alone. Only move a timestamp
  // within the millisecond of rounding the opening packets demonstrated.
  const pts = `if(lte(abs(PTS-(${restored})),${Math.ceil(rate / 1000) + 1}),${restored},PTS)`;
  return `asettb=1/${rate},asetpts='${pts}',${trim}`;
}

export async function planAudioSeek(file: string, track: ResolvedAudioTrack, seek: number, firstPicture: number,
  opts: { ffprobePath?: string; signal?: AbortSignal; sampleRate?: number }): Promise<{ start: number; skip: number; filters?: string[]; readAhead?: number; pcmStreams?: number[] }> {
  const { signal } = opts;
  signal?.throwIfAborted();
  const normal = seek <= firstPicture ? { start: 0, skip: seek } : { start: seek, skip: 0 };
  const info = await stat(file, { bigint: true }).catch(error => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  // Never consume a pipe or another one-shot input to inspect it before the actual render.
  if (!info?.isFile()) return normal;
  const bin = resolveFfprobe(opts.ffprobePath);
  const selected = track.mode === "single" ? [track.stream] : Array.from({ length: track.count }, (_, i) => i);
  const inputs: StreamClock[] = [];
  for (const stream of selected) inputs.push(await readClock(file, stream, bin, info, signal));
  // Movie PCM has no codec priming. On a seek FFmpeg can reapply a leading edit-list
  // skip, leaving a gap at every cut. Use the timestamp trim for these streams alone.
  const pcmStreams = selected.filter((_, i) => inputs[i]!.moviePcm);
  const manual = pcmStreams.length ? { pcmStreams } : {};
  const direct = normal.start > 0 ? { ...normal, ...manual } : normal;
  // Even with exact packet timestamps, a seek between source samples resets the resampler at
  // the nearest source sample. Start on a tick shared with the output and trim after resampling.
  const outputRate = opts.sampleRate ?? 48000;
  // Compressed sound overlaps neighboring packets. A direct seek can lose the first ones even
  // on an exact clock. Decode a short lead-in, keeping a shared read from zero intact.
  if (!inputs.some(input => input.clock || input.rate !== outputRate || (input.overlaps && normal.start > 0))) return direct;
  // A tenth is half a sample off at 11,025 Hz. A fifth is exact there and at all standard AAC rates.
  const rates = [outputRate, ...inputs.map(input => input.rate)];
  const grid = rates.every(rate => rate % 10 === 0) ? 10 : 5;
  if (!rates.every(rate => rate % grid === 0)) return direct;
  // A precise output trim needs the same following samples for the resampler even when reading
  // from zero. Stopping the input at a rounded packet time can otherwise leave silence at the join.
  const readAhead = 0.1;
  const start = (Math.floor(seek * grid) - 2) / grid;
  if (start <= Math.max(0, firstPicture)) return { start: 0, skip: seek, readAhead };
  const lead = 1 / grid;
  return { ...manual, start, skip: seek - start - lead, filters: inputs.map(input => correction(input.clock, start, lead)), readAhead };
}
