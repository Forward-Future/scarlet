import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { clipEnd, integrateSpeed, sortedSpeedKeyframes, volumeDbAt, type AudioTrackSelection, type MediaAsset, type MediaClip,
  type SpeedKeyframe, type Timeline, type VolumeKeyframe } from "@scarlet/timeline";
import type { WaveformResponse } from "@scarlet/shared";
import { originalClipAt } from "./thumbs";
import { api } from "../../lib/client";
import { useArrival, wavePhase } from "./laneLoading";

/** `levels`: the clip's volume keyframes, in seconds from `start`, on top of `gain`, as the render plays them. */
export type Span = { id: string; track: AudioTrackSelection; start: number; end: number; sourceIn: number; speed: number; gain: number; fadeIn: number; fadeOut: number;
  clockStart?: number; ramp?: readonly SpeedKeyframe[]; levels?: readonly VolumeKeyframe[]; ingesting?: boolean };

// Keep the clip's clock even when the original comparison shows only part of it. Reverse starts at the
// far source edge. Sort ramp keys once per span and use the renderer's speed integral for every bar.
function timing(clip: MediaClip) {
  return { clockStart: clip.timelineIn, sourceIn: clip.reverse ? clip.sourceOut : clip.sourceIn,
    speed: clip.reverse ? -clip.speed : clip.speed, ramp: clip.speedKeyframes?.length ? sortedSpeedKeyframes(clip) : undefined };
}

function sourceTime(span: Omit<Span, "track">, time: number) {
  const elapsed = time - (span.clockStart ?? span.start);
  const offset = span.ramp ? Math.sign(span.speed) * integrateSpeed(span.ramp, 0, elapsed) : span.speed * elapsed;
  return Math.max(0, span.sourceIn + offset);
}

/**
 * scaleWith: another version on the same clock, such as the other side of a Before/After comparison.
 * Both share one scale, so a level change shows as a change in height instead of being normalized away.
 */
export type WaveformMedia = { source?: MediaAsset; timeline?: Timeline | null; media: MediaAsset[]; mediaPaused?: boolean; original?: boolean; scaleWith?: Timeline | null;
  /** Draw this version's sound instead of the timeline's own, on the same clock. Before uses it for an edit that moves nothing. */
  audioFrom?: Timeline | null };

export function audioSpans({ source, timeline, media, original }: WaveformMedia, start: number, end: number): Span[] {
  const hasSound = (m: MediaAsset) => m.hasAudio !== false && (m.kind === "video" || m.kind === "audio") && m.status !== "failed";
  if (source) return hasSound(source) && start < (source.duration ?? end)
    ? [{ id: source.id, track: source.audioTrack ?? 0, start: 0, end: source.duration ?? end, sourceIn: 0, speed: 1, gain: 1, fadeIn: 0, fadeOut: 0, ingesting: source.status === "ingesting" }] : [];
  const assets = new Map(media.filter(hasSound).map(m => [m.id, m]));
  const spans: Span[] = [];
  if (!timeline) return spans;
  if (original) {
    const boundaries = new Set([start, end]);
    for (const track of timeline.tracks) {
      for (const clip of track.clips) {
        for (const t of [clip.timelineIn, clipEnd(clip)]) if (t > start && t < end) boundaries.add(t);
      }
    }
    const edges = [...boundaries].sort((a, b) => a - b);
    for (let i = 1; i < edges.length; i++) {
      const from = edges[i - 1]!, to = edges[i]!;
      const clip = originalClipAt(timeline, (from + to) / 2, media);
      if (clip?.kind !== "media" || clip.freezeFrame) continue;
      const asset = assets.get(clip.mediaId);
      if (asset) {
        spans.push({ id: asset.id, track: asset.audioTrack ?? 0, start: from, end: to, ...timing(clip), gain: 1, fadeIn: 0, fadeOut: 0, ingesting: asset.status === "ingesting" });
      }
    }
    return spans;
  }
  for (const track of timeline.tracks) {
    if (track.kind === "caption" || track.muted) continue;
    for (const clip of track.clips) {
      if (clip.kind !== "media" || !clip.enabled || !clip.volume || clip.freezeFrame) continue;
      const asset = assets.get(clip.mediaId);
      const out = clipEnd(clip);
      if (!asset || clip.timelineIn >= end || out <= start) continue;
      spans.push({ id: clip.mediaId, track: asset.audioTrack ?? 0, start: clip.timelineIn, end: out, ...timing(clip),
        gain: clip.volume, fadeIn: clip.audioFadeIn, fadeOut: clip.audioFadeOut,
        ...(clip.volumeKeyframes?.length && { levels: clip.volumeKeyframes }), ingesting: asset.status === "ingesting" });
    }
  }
  return spans;
}

/** How many source windows are kept, the latest used last. */
const KEPT_PEAKS = 32;
// Completed and in-flight source windows are shared by the cut, comparison, and zoomed-scrub views.
const peakCache = new Map<string, { id: string; track: AudioTrackSelection; from: number; to: number; points: number; read: Promise<WaveformResponse>; value?: WaveformResponse }>();
/** How much coarser than asked a window read already may be and still answer: a few bars more per bucket than drawn. */
const COARSE_ENOUGH = 0.75;
const peakPoints = (from: number, to: number) => Math.min(8192, Math.max(128, Math.ceil((to - from) * 100)));

/** The part of a window read already that covers `from`–`to`, on the read's own buckets. */
function peaksWithin(wave: WaveformResponse, from: number, to: number): WaveformResponse {
  const rate = wave.peaks.length / (wave.to - wave.from);
  const lo = Math.max(0, Math.floor((from - wave.from) * rate + 1e-9));
  const hi = Math.min(wave.peaks.length, Math.max(lo, Math.ceil((to - wave.from) * rate - 1e-9)));
  return { mediaId: wave.mediaId, from: wave.from + lo / rate, to: wave.from + hi / rate,
    peaks: wave.peaks.slice(lo, hi), ...(wave.rms && { rms: wave.rms.slice(lo, hi) }) };
}

/**
 * A recording's peaks over one source window. A window read already that holds this one nearly as finely answers
 * it without a read: zooming in, and back out to a window seen before, ask the engine for nothing. Neither does each
 * new working cut of a pass, whose window is a little shorter than the last and so asks for a little finer peaks than
 * the capped read already has; on 2026-11-21 each of those took 15 s under the pass's load and the sound never drew.
 */
export function sourcePeaks(id: string, from: number, to: number, track: AudioTrackSelection = 0) {
  // The engine answers with whichever track the recording hears now, so switching tracks drops older reads, in-flight ones included.
  for (const [heldKey, held] of peakCache) if (held.id === id && held.track !== track) peakCache.delete(heldKey);
  const key = JSON.stringify([id, from, to]);
  const points = peakPoints(from, to);
  let entry = peakCache.get(key);
  let within = false;
  if (!entry) {
    entry = [...peakCache.values()].findLast(held => held.id === id && held.from <= from && held.to >= to
      && held.points / (held.to - held.from) >= COARSE_ENOUGH * points / (to - from));
    within = !!entry;
  }
  if (!entry) {
    const record: { id: string; track: AudioTrackSelection; from: number; to: number; points: number; read: Promise<WaveformResponse>; value?: WaveformResponse } = {
      id, track, from, to, points,
      read: api.waveform(id, from, to, points).then(wave => {
        record.value = wave;
        return wave;
      }).catch(error => {
        if (peakCache.get(key)?.read === record.read) peakCache.delete(key);
        throw error;
      }),
    };
    entry = record;
  }
  // The one used last is the last to go.
  const held = JSON.stringify([entry.id, entry.from, entry.to]);
  peakCache.delete(held);
  peakCache.set(held, entry);
  while (peakCache.size > KEPT_PEAKS) peakCache.delete(peakCache.keys().next().value!);
  return within ? entry.read.then(wave => peaksWithin(wave, from, to)) : entry.read;
}

function sourceWindows(spans: Span[], start: number, end: number) {
  const windows = new Map<string, { from: number; to: number; track: AudioTrackSelection }>();
  for (const span of spans) {
    if (span.ingesting) continue;
    const a = Math.max(start, span.start), b = Math.min(end, span.end);
    if (b <= a) continue;
    const first = sourceTime(span, a), last = sourceTime(span, b);
    const from = Math.min(first, last), to = Math.max(first, last);
    if (to <= from) continue;
    const existing = windows.get(span.id);
    windows.set(span.id, { from: Math.min(existing?.from ?? from, from), to: Math.max(existing?.to ?? to, to), track: span.track });
  }
  return windows;
}

/** Best already-resolved cached peaks covering each recording's source window, for instant first-frame drawing before high-res arrives. */
export function cachedPeaks(spans: Span[], start: number, end: number) {
  const windows = sourceWindows(spans, start, end);
  const results = new Map<string, WaveformResponse>();
  for (const [id, { from, to, track }] of windows) {
    let best: { value: WaveformResponse; density: number } | undefined;
    for (const entry of peakCache.values()) {
      if (entry.id !== id || entry.track !== track || !entry.value || entry.from > from + 1e-6 || entry.to < to - 1e-6) continue;
      const density = entry.points / Math.max(1e-6, entry.to - entry.from);
      if (!best || density > best.density) best = { value: entry.value, density };
    }
    if (best) results.set(id, peaksWithin(best.value, from, to));
  }
  return results;
}

/** Read each recording once per visible window, even when a dialogue edit has hundreds of cuts. */
export async function readPeaks(spans: Span[], start: number, end: number, cancelled: () => boolean) {
  const windows = sourceWindows(spans, start, end);
  const results = new Map<string, WaveformResponse>();
  const queue = windows.entries();
  async function read() {
    for (const [id, { from, to, track }] of queue) {
      if (cancelled()) return;
      try {
        results.set(id, await sourcePeaks(id, from, to, track));
      } catch { /* Missing audio must not block video scrubbing. */ }
    }
  }
  await Promise.all(Array.from({ length: Math.min(3, windows.size) }, read));
  return results;
}

export function waveformBars(spans: Omit<Span, "track">[], waves: Map<string, WaveformResponse>, start: number, duration: number, count: number) {
  const peaks = new Float32Array(count);
  const energy = new Float32Array(count);
  const bodyEnergy = new Float32Array(count);
  const clipped = new Uint8Array(count);
  const cutEdges = new Map<number, { time: number; delta: number }[]>();
  const step = duration / count;
  for (const span of spans) {
    const wave = waves.get(span.id);
    if (!wave?.peaks.length || wave.to <= wave.from || step <= 0) continue;
    const samplesPerSecond = wave.peaks.length / (wave.to - wave.from);
    const hasRms = !!wave.rms?.length;
    const first = Math.max(0, Math.floor((span.start - start) / step));
    const last = Math.min(count, Math.ceil((span.end - start) / step));
    for (let i = first; i < last; i++) {
      const a = Math.max(span.start, start + i * step);
      const b = Math.min(span.end, start + (i + 1) * step);
      const left = (sourceTime(span, a) - wave.from) * samplesPerSecond;
      const right = (sourceTime(span, b) - wave.from) * samplesPerSecond;
      // A rounded boundary must not borrow the next bucket's peak.
      const lo = Math.max(0, Math.floor(Math.min(left, right) + 1e-9));
      const hi = Math.min(wave.peaks.length, Math.ceil(Math.max(left, right) - 1e-9));
      let peak = 0;
      let sumSquares = 0;
      let bodySquares = 0;
      for (let k = lo; k < hi; k++) {
        const samplePeak = wave.peaks[k]!;
        peak = Math.max(peak, samplePeak);
        if (hasRms) {
          const sampleRms = wave.rms![k] ?? 0;
          sumSquares += sampleRms * sampleRms;
          bodySquares += sampleRms * sampleRms;
        } else {
          const fallback = samplePeak / SPEECH_CREST;
          bodySquares += fallback * fallback;
        }
      }
      const mid = (a + b) / 2;
      const fade = Math.min(1, span.fadeIn ? (mid - span.start) / span.fadeIn : 1, span.fadeOut ? (span.end - mid) / span.fadeOut : 1);
      const keyed = span.levels ? Math.pow(10, volumeDbAt(span.levels, mid - span.start) / 20) : 1;
      const gain = span.gain * keyed * fade;
      const amplitude = peak * gain;
      if (amplitude >= CLIP_THRESHOLD) clipped[i] = 1;
      if (a > start + i * step || b < start + (i + 1) * step) {
        // Two clips meeting inside one pixel are consecutive, not twice as loud.
        const edges = cutEdges.get(i) ?? [];
        edges.push({ time: a, delta: amplitude }, { time: b, delta: -amplitude });
        cutEdges.set(i, edges);
      } else peaks[i] = Math.min(1, peaks[i]! + amplitude);
      if (hi > lo) {
        const weight = gain ** 2 / (hi - lo) * (b - a) / step;
        if (hasRms) energy[i] = energy[i]! + sumSquares * weight;
        bodyEnergy[i] = bodyEnergy[i]! + bodySquares * weight;
      }
    }
  }
  for (const [i, edges] of cutEdges) {
    let level = 0, max = 0;
    for (const edge of edges.sort((a, b) => a.time - b.time || a.delta - b.delta)) {
      level += edge.delta;
      max = Math.max(max, level);
    }
    peaks[i] = Math.min(1, peaks[i]! + max);
  }
  const rms = energy.map((value, i) => Math.min(peaks[i]!, Math.sqrt(value)));
  const body = bodyEnergy.map((value, i) => Math.min(peaks[i]!, Math.sqrt(value) * SPEECH_CREST));
  return { peaks, rms, body, clipped };
}

/**
 * How far above its RMS level speech peaks, typically: 10 dB. Each bar draws its RMS lifted by this, so two sounds that
 * play as loud draw as tall. Peaks alone don't: a mastered sponsor read peaks some 3 dB under the raw camera sound it
 * was matched to by loudness, and drew a third shorter at the join although the two sounded the same (2026-11-23).
 */
const SPEECH_CREST = Math.pow(10, 10 / 20);

/**
 * True digital clipping threshold (~−0.13 dBFS). Cleanly limited audio (−1 to −0.5 dBFS) stays neutral; samples or gain
 * boosts that actually hit digital full scale are flagged with red tips.
 */
export const CLIP_THRESHOLD = 0.985;

/** Normal audio scales to at most 72% of half-height (36 / 50), leaving headroom so healthy recordings don't look clipped. */
const TARGET_HEIGHT = 36;
/** Clipping bars reach the lane ceiling (46 / 50) with their outer tips drawn in `--color-bad`. */
const CLIP_HEIGHT = 46;
const CLIP_TIP = 7;
/** Floor for auto-scaling so quiet recordings stay legible while near-silence stays flat. */
const SCALE_FLOOR = 0.25;

/**
 * Bar height per unit of loudness. Keeps ~28% headroom on healthy recordings, lifts quiet recordings without amplifying
 * near-silence, and shares the louder side's scale across Before/After comparisons.
 */
export function waveformScale(levels: ArrayLike<number>, reference?: ArrayLike<number>) {
  let loudest = SCALE_FLOOR;
  for (const set of [levels, reference ?? []]) for (let i = 0; i < set.length; i++) loudest = Math.max(loudest, set[i]!);
  return TARGET_HEIGHT / loudest;
}

export function barsPath(samples: Float32Array, scale: number, clipped?: Uint8Array) {
  const clipStem = CLIP_HEIGHT - CLIP_TIP;
  return Array.from(samples, (sample, i) => {
    if (clipped?.[i]) return `M${i + .5},${50 - clipStem}v${2 * clipStem}`;
    const height = Math.min(CLIP_HEIGHT, sample * scale);
    return height > 0 ? `M${i + .5},${(50 - height).toFixed(2)}v${(2 * height).toFixed(2)}` : "";
  }).join("");
}

export function clipTipsPath(clipped: Uint8Array) {
  const top = 50 - CLIP_HEIGHT;
  const bottom = 50 + CLIP_HEIGHT - CLIP_TIP;
  let d = "";
  for (let i = 0; i < clipped.length; i++) {
    if (clipped[i]) d += `M${i + .5},${top}v${CLIP_TIP}M${i + .5},${bottom}v${CLIP_TIP}`;
  }
  return d || undefined;
}

export function waveformPaths(samples: Float32Array, scale: number, clipped?: Uint8Array) {
  return {
    bars: barsPath(samples, scale, clipped),
    clips: clipped ? clipTipsPath(clipped) : undefined,
  };
}

export const NO_SPANS: Span[] = [];

/** Keep the same span list while its contents and window match, so unrelated media updates don't drop and redraw the bars. */
export function useStableSpans(next: Span[], start: number, duration: number) {
  const held = useRef<{ key: string; spans: Span[] }>(undefined);
  const key = useMemo(() => JSON.stringify([start, duration, next]), [next, start, duration]);
  const spans = held.current?.key === key ? held.current.spans : next;
  useLayoutEffect(() => { held.current = { key, spans }; }, [key, spans]);
  return spans;
}

export const TimelineWaveform = memo(function TimelineWaveform({ timeline, source, media, mediaPaused, original, scaleWith, audioFrom, start, duration,
  visibleStart = start, visibleSpan = duration, hold, onLoading }: WaveformMedia & { start: number; duration: number; visibleStart?: number; visibleSpan?: number;
  /** Keep the ripple a moment longer while the picture lane is about to land, so both arrive together. */
  hold?: boolean; onLoading?(loading: boolean): void }) {
  const lane = useRef<HTMLDivElement>(null);
  const [count, setCount] = useState(0);
  const shown = useStableSpans(
    useMemo(() => audioSpans({ timeline: audioFrom ?? timeline, source, media, original }, start, start + duration), [audioFrom, timeline, source, media, original, start, duration]),
    start, duration);
  const reference = useStableSpans(
    useMemo(() => scaleWith && !source ? audioSpans({ timeline: scaleWith, media }, start, start + duration) : NO_SPANS,
      [scaleWith, source, media, start, duration]),
    start, duration);
  // One read covers both versions; the reference only sets the scale.
  const spans = useMemo(() => reference.length ? [...shown, ...reference] : shown, [shown, reference]);
  const preparing = useMemo(() => spans.some(span => span.ingesting), [spans]);
  const [loaded, setLoaded] = useState<{ spans: Span[]; waves: Map<string, WaveformResponse> }>();
  useLayoutEffect(() => {
    const el = lane.current!;
    const measure = () => {
      const hidden = getComputedStyle(el).visibility === "hidden";
      const next = Math.min(1600, Math.ceil(el.clientWidth / 2.4));
      // Full screen hides the widened lane; keep its bars until it is visible again.
      setCount(current => current && hidden ? current : next);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    let stale = false;
    // Warm the ready sources while the rest import. Draw only once the whole mix is available.
    if (duration > 0 && shown.length) void readPeaks(spans, start, start + duration, () => stale)
      .then(waves => { if (!stale && !preparing) setLoaded({ spans, waves }); });
    return () => { stale = true; };
  }, [spans, shown, preparing, start, duration, mediaPaused]);
  const settled = loaded?.spans === spans;
  // A zoom or a scroll is drawn where it is now from the peaks read so far, and so is the stretch it stops on until its
  // own are in: the bars keep their place and width while the sound moves under them, and only get finer.
  const moving = visibleStart !== start || visibleSpan !== duration;
  const drawn = useRef<{ from: number; span: number; scale: number }>(undefined);
  const paths = useMemo(() => {
    if (!count) return;
    const last = drawn.current;
    const step = visibleSpan / count;
    // Scrolled at one scale, each bar stays on its own moment instead of measuring a new one every frame.
    const shift = moving && last?.span === visibleSpan && step > 0 ? (((visibleStart - last.from) / step) % 1 + 1) % 1 : 0;
    const from = visibleStart - shift * step;
    const across = shift ? count + 1 : count;
    let here = shown, other = reference, waves = loaded?.waves;
    if (moving || !settled) {
      if (preparing) return;
      const until = visibleStart + visibleSpan;
      if (moving) {
        here = audioSpans({ timeline: audioFrom ?? timeline, source, media, original }, visibleStart, until);
        other = scaleWith && !source ? audioSpans({ timeline: scaleWith, media }, visibleStart, until) : NO_SPANS;
      }
      const heard = [...here, ...other].filter(span => Math.min(until, span.end) - Math.max(visibleStart, span.start) > 1e-6);
      const known = cachedPeaks(heard, visibleStart, until);
      // A read that failed stays silent, as it was before the move.
      if (heard.some(span => !known.has(span.id) && !(loaded?.spans.some(s => s.id === span.id) && !loaded.waves.has(span.id)))) return;
      waves = known;
    }
    if (!waves) return;
    const { body, clipped } = waveformBars(here, waves, from, across * step, across);
    const against = other.length ? waveformBars(other, waves, from, across * step, across).body : undefined;
    const fit = waveformScale(body, against);
    // The height follows the loudest moment in view. On the way it eases, so one leaving the edge doesn't make the rest jump.
    const scale = moving && last ? last.scale + (fit - last.scale) * .2 : fit;
    return { ...waveformPaths(body, scale, clipped), scale, shift };
  }, [loaded, settled, shown, reference, preparing, count, moving, visibleStart, visibleSpan, timeline, audioFrom, source, media, original, scaleWith]);
  useLayoutEffect(() => {
    if (!paths) return;
    const last = drawn.current;
    const scrolled = moving && last?.span === visibleSpan;
    drawn.current = { from: scrolled ? last.from : visibleStart, span: visibleSpan, scale: paths.scale };
  }, [paths, moving, visibleStart, visibleSpan]);
  const loading = duration > 0 && shown.length > 0 && !settled && !paths && !(preparing && mediaPaused);
  useLayoutEffect(() => onLoading?.(loading), [onLoading, loading]);
  const waiting = loading || !!hold;
  const arriving = useArrival(waiting);
  // Each ripple starts at the shared wave's current point, so it moves with the picture lane's glow.
  const phase = useMemo(() => waiting ? wavePhase() : undefined, [waiting]);
  return <div ref={lane} className={`timeline-waveform${waiting ? " is-loading" : ""}`}
    role={waiting ? "img" : undefined} aria-label={waiting ? "Loading audio waveform" : undefined} aria-hidden={waiting ? undefined : true}>
    {waiting ? <div className="waveform-ripple" style={{ "--wave-phase": phase } as CSSProperties} /> :
      // After a wait the bars grow out of the line the ripple ran along.
      <svg className={arriving ? "is-arriving" : undefined} width="100%" height="100%" viewBox={`${paths?.shift ?? 0} 0 ${count || 1} 100`} preserveAspectRatio="none">
        <path d={paths?.bars} stroke="currentColor" strokeWidth={0.7} />
        {paths?.clips && <path className="waveform-clip" d={paths.clips} stroke="var(--color-bad)" strokeWidth={0.7} />}
        <line x1={paths?.shift} x2={count + (paths?.shift ?? 0)} y1="50" y2="50" stroke="currentColor" opacity=".25" vectorEffect="non-scaling-stroke" />
      </svg>}
  </div>;
});
