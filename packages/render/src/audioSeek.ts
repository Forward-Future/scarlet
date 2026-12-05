import { stat } from "node:fs/promises";
import type { ResolvedAudioTrack } from "./audioTrack.js";
import { LOCAL_MEDIA_INPUT, logReason, logRender, resolveFfprobe, runCapture } from "./exec.js";
import { shareAudio, type SharedAudio } from "./sharedAudio.js";

interface Clock {
  rate: number;
  frame: number;
  /** End of the first decoded frame, in samples relative to the container's origin. */
  firstEnd: number;
}
interface Probe {
  format?: { start_time?: string };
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

const clocks = new Map<string, Clock | undefined>();
const pending = new Map<string, SharedAudio<Clock | undefined>>();

async function readClock(file: string, stream: number, bin: string, stamp: string, signal?: AbortSignal) {
  const key = JSON.stringify([bin, file, stamp, stream]);
  signal?.throwIfAborted();
  if (clocks.has(key)) return clocks.get(key);
  return shareAudio(pending, key, signal, async stop => {
    const probe = () => runCapture(bin, ["-v", "error", "-select_streams", `a:${stream}`, "-read_intervals", "%+#8",
      "-show_entries", "frame=pts_time,nb_samples:stream=codec_name,sample_rate,start_time:format=start_time",
      "-of", "json", ...LOCAL_MEDIA_INPUT, file], { signal: stop, maxStdout: 64 * 1024 });
    // Retry a transient failure before rendering anything cacheable. Never remember a failed read.
    const { stdout } = await probe().catch(() => { stop.throwIfAborted(); return probe(); });
    const clock = roundedClock(JSON.parse(stdout.toString()));
    clocks.set(key, clock);
    if (clocks.size > 256) clocks.delete(clocks.keys().next().value!);
    return clock;
  });
}

/**
 * Seek a little early on a tenth of a second shared by ordinary sample rates. Restore the
 * frame clock before trimming off the first 100 ms by timestamp. That discards the partial
 * packet at the seek and lets the ordinary sample clock handle delayed tracks and mixing.
 */
function correction(clock: Clock | undefined, start: number): string {
  const trim = "atrim=start=0.1,asetpts=PTS-round(0.1/TB)";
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
  opts: { ffprobePath?: string; signal?: AbortSignal }): Promise<{ start: number; skip: number; filters?: string[] }> {
  const { signal } = opts;
  signal?.throwIfAborted();
  if (seek <= firstPicture) return { start: 0, skip: seek };
  const normal = { start: seek, skip: 0 };
  try {
    const bin = resolveFfprobe(opts.ffprobePath);
    const info = await stat(file, { bigint: true });
    // Never consume a pipe or another one-shot input to inspect it before the actual render.
    if (!info.isFile()) return normal;
    const stamp = [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":");
    const selected = track.mode === "single" ? [track.stream] : Array.from({ length: track.count }, (_, i) => i);
    const inputs = [];
    for (const stream of selected) inputs.push(await readClock(file, stream, bin, stamp, signal));
    if (!inputs.some(Boolean)) return normal;
    const start = (Math.floor(seek * 10) - 2) / 10;
    if (start <= firstPicture) return { start: 0, skip: seek };
    return { start, skip: seek - start - 0.1, filters: inputs.map(clock => correction(clock, start)) };
  } catch (error) {
    signal?.throwIfAborted();
    // FFmpeg can sometimes read recordings that FFprobe cannot inspect.
    logRender(() => `[render] Using the recording's own audio timestamps: ${logReason(error)}`, `audio-clock:${file}`);
    return normal;
  }
}
