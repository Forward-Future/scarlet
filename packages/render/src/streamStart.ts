/**
 * When a read of a camera's stream (.ts, .mts, .mpg) says that it begins. Such a file starts at a time of its own, often
 * over a second, and its picture a moment before or after its sound. FFmpeg counts a read of the later one from there, and
 * before version 8 it forgets the file's own start when it does: a clip showed what came a second before it, or was silent.
 */
import type { ResolvedAudioTrack } from "./audioTrack.js";
import { LOCAL_MEDIA_INPUT, fnum, resolveFfmpeg, runCapture } from "./exec.js";
import { probeMedia, type FfprobeOutput } from "./probe.js";

/** MPEG's streams keep no index of their pictures. A file's format is not on its record, so its name says so. The graph
 * and its cache key share this. */
export const NO_INDEX = /\.(m?ts|m2ts?|mpe?g|vob)$/i;

/** When a file begins, on its own clock, and how long after that what is read of it does. */
export interface StreamStart { origin: number; first: number }
interface Options { ffmpegPath?: string; ffprobePath?: string; signal?: AbortSignal }

const forgets = new Map<string, Promise<boolean>>();

/** Whether this FFmpeg forgets a file's start. The first such file is read for a moment to find out: FFmpeg can list what
 * it takes off a read's times, in millionths of a second. */
function forgetsStart(file: string, { origin, first }: StreamStart, stream: string, ffmpegPath?: string): Promise<boolean> {
  const bin = resolveFfmpeg(ffmpegPath), known = forgets.get(bin), from = first + 0.25;
  if (known) return known;
  const asked = runCapture(bin, ["-hide_banner", "-nostats", "-v", "info", "-debug_ts", "-ss", fnum(from), ...LOCAL_MEDIA_INPUT, "-i", file,
    "-map", `0:${stream}`, "-c", "copy", `-frames:${stream[0]}`, "1", "-f", "null", "-"], { signal: AbortSignal.timeout(20_000) }).then(({ stderr }) => {
    const off = /demuxer\+ffmpeg -> .* off:-(\d+)/.exec(stderr)?.[1];
    if (!off) throw new Error("FFmpeg didn't say how it counts a stream.");
    return Number(off) / 1e6 < origin + from - Math.min(origin, 0.25) / 2;
  }).catch(() => { forgets.delete(bin); return false; });
  forgets.set(bin, asked);
  return asked;
}

/** How long after its file begins a read that jumps to `from` says that it does. */
export async function countsFrom(file: string, from: number, start: StreamStart, stream: string, opts: Options = {}): Promise<number> {
  const { origin, first } = start;
  if (!(first > 0)) return from;
  const forgotten = from > 0 && origin > 0 && await forgetsStart(file, start, stream, opts.ffmpegPath);
  opts.signal?.throwIfAborted();
  return Math.max(forgotten ? from - origin : from, first);
}

/** Goes before the read of a file's sound from `from` on, so that its times count from there. */
export async function soundClock(file: string, from: number, track: ResolvedAudioTrack = { mode: "single", stream: 0 }, opts: Options = {}): Promise<string[]> {
  if (!NO_INDEX.test(file)) return [];
  const { format, streams = [] } = (await probeMedia(file, opts)).raw as FfprobeOutput, origin = Number(format?.start_time) || 0;
  const starts = streams.filter(s => s.codec_type === "audio").map(s => Number(s.start_time) - origin);
  const first = track.mode === "single" ? starts[track.stream] : Math.min(...starts);
  if (!Number.isFinite(first)) return [];
  const late = await countsFrom(file, from, { origin, first: first! }, `a:${track.mode === "single" ? track.stream : starts.indexOf(first!)}`, opts) - from;
  return Math.abs(late) < 1e-6 ? [] : ["-itsoffset", fnum(late)];
}
