import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { clipEnd, intervalCandidates, volumeCurve, type AudioTrackSelection, type MediaAsset,
  type Clip, type Timeline } from "@scarlet/timeline";
import type { WaveformResponse } from "@scarlet/shared";
import { originalClipAt } from "./thumbs";
import { api } from "../../lib/client";
import { useArrival, wavePhase } from "./laneLoading";
import { applyLevelChain, bindMasterLoudness, bindSpanLoudness, buildLoudnessPlan, clipLevelEffects, clipTiming,
  coveringWaveForSpan, hasSoundAsset, levelEffects, peaksKey, resolveLoudnessPlan, sourceTime, SPEECH_CREST,
  trackLoudnessGroupKey, type LevelEffect, type LoudnessPlan, type PeakMap, type RecordingPeaks, type Span } from "./waveformEffects";

export type { LevelEffect, PeakMap, Span };

/**
 * scaleWith: another version on the same clock, such as the other side of a Before/After comparison.
 * Both share one scale, so a level change shows as a change in height instead of being normalized away.
 */
export type WaveformMedia = { source?: MediaAsset; timeline?: Timeline | null; media: MediaAsset[]; mediaPaused?: boolean; original?: boolean; scaleWith?: Timeline | null;
  /** Draw this version's sound instead of the timeline's own, on the same clock. Before uses it for an edit that moves nothing. */
  audioFrom?: Timeline | null };

/** While panning or zooming, index each immutable clip list once. Candidates keep their stacking
 * order and include touching edges. The same checks below still decide which clips contribute. */
export function indexWaveformClips() {
  const indexes = new WeakMap<Clip[], ReturnType<typeof intervalCandidates<Clip>>>();
  return (clips: Clip[], start: number, end: number) => {
    let lookup = indexes.get(clips);
    if (!lookup) {
      lookup = intervalCandidates(clips, clip => clip.timelineIn, clipEnd);
      indexes.set(clips, lookup);
    }
    return lookup(start, end);
  };
}

export function audioSpans({ source, timeline, media, original }: WaveformMedia, start: number, end: number,
  visible?: ReturnType<typeof indexWaveformClips>): Span[] {
  if (source) return hasSoundAsset(source) && start < (source.duration ?? end)
    ? [{ id: source.id, track: source.audioTrack ?? 0, start: 0, end: source.duration ?? end, sourceIn: 0, speed: 1, gain: 1, fadeIn: 0, fadeOut: 0, ingesting: source.status === "ingesting" }] : [];
  const assets = new Map(media.filter(hasSoundAsset).map(m => [m.id, m]));
  const spans: Span[] = [];
  if (!timeline) return spans;
  if (original) {
    const boundaries = new Set([start, end]);
    for (const track of timeline.tracks) {
      for (const clip of visible?.(track.clips, start, end) ?? track.clips) {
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
        spans.push({ id: asset.id, track: clip.audioTrack ?? asset.audioTrack ?? 0, start: from, end: to, ...clipTiming(clip), gain: 1, fadeIn: 0, fadeOut: 0, ingesting: asset.status === "ingesting" });
      }
    }
    return spans;
  }
  for (let ti = 0; ti < timeline.tracks.length; ti++) {
    const track = timeline.tracks[ti]!;
    if (track.kind === "caption" || track.muted) continue;
    let trackGroup: string | undefined;
    for (const clip of visible?.(track.clips, start, end) ?? track.clips) {
      if (clip.kind !== "media" || !clip.enabled || !clip.volume || clip.freezeFrame) continue;
      const asset = assets.get(clip.mediaId);
      const out = clipEnd(clip);
      if (!asset || clip.timelineIn >= end || out <= start) continue;
      trackGroup ??= trackLoudnessGroupKey(track.id, ti, track.effects);
      const effects = clipLevelEffects(clip, track.effects, trackGroup);
      spans.push({ id: clip.mediaId, track: clip.audioTrack ?? asset.audioTrack ?? 0, start: clip.timelineIn, end: out, ...clipTiming(clip),
        gain: clip.volume, fadeIn: clip.audioFadeIn, fadeOut: clip.audioFadeOut,
        ...(clip.volumeKeyframes?.length && { levels: clip.volumeKeyframes }),
        ...(effects && { effects }), ingesting: asset.status === "ingesting" });
    }
  }
  return spans;
}

type PeakWindow = { id: string; track: AudioTrackSelection; from: number; to: number };
type PeakRead = PeakWindow & { points: number; read: Promise<WaveformResponse>; value?: WaveformResponse };

// Budget the sample pairs (peak and RMS), not the source count. Eight MiB at two numbers per pair.
// The current view also keeps its own references, so a long mix can still draw after cache eviction.
const MAX_PEAK_PAIRS = 512 * 1024;
const byRecording = new Map<string, Set<PeakRead>>();
const recent = new Set<PeakRead>();
let cachedPairs = 0;
function forget(entry: PeakRead) {
  if (!recent.delete(entry)) return;
  cachedPairs -= entry.points;
  const entries = byRecording.get(peaksKey(entry))!;
  entries.delete(entry);
  if (!entries.size) byRecording.delete(peaksKey(entry));
}

/** How much coarser than asked a window read already may be and still answer: a few bars more per bucket than drawn. */
const COARSE_ENOUGH = 0.75;
const MAX_POINTS = 8192;
const POINTS_PER_SECOND = 100;
const SCOPE_DENSITY = { maxPoints: 2048, pointsPerSecond: 10 } as const;
const peakPoints = (from: number, to: number, maxPoints = MAX_POINTS, pointsPerSecond = POINTS_PER_SECOND) =>
  Math.min(maxPoints, Math.max(128, Math.ceil((to - from) * pointsPerSecond)));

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
export function sourcePeaks(id: string, from: number, to: number, track: AudioTrackSelection = 0,
  densityLimit?: { maxPoints?: number; pointsPerSecond?: number }) {
  const points = peakPoints(from, to, densityLimit?.maxPoints, densityLimit?.pointsPerSecond);
  const density = COARSE_ENOUGH * points / (to - from);
  const key = peaksKey({ id, track });
  let entry: PeakRead | undefined;
  for (const held of byRecording.get(key) ?? []) {
    if (held.from <= from && held.to >= to && held.points / (held.to - held.from) >= density
      && (!entry || held.points / (held.to - held.from) > entry.points / (entry.to - entry.from))) entry = held;
  }
  if (entry) {
    recent.delete(entry);
    recent.add(entry);
    return entry.from === from && entry.to === to ? entry.read : entry.read.then(wave => peaksWithin(wave, from, to));
  }
  const record: PeakRead = {
    id, track, from, to, points,
    read: api.waveform(id, from, to, points, false, false, { audioTrack: track }).then(wave => {
      record.value = wave;
      return wave;
    }).catch(error => {
      forget(record);
      throw error;
    }),
  };
  const entries = byRecording.get(key) ?? new Set<PeakRead>();
  entries.add(record);
  byRecording.set(key, entries);
  recent.add(record);
  cachedPairs += points;
  while (cachedPairs > MAX_PEAK_PAIRS) forget(recent.values().next().value!);
  return record.read;
}

// A gap longer than a full-resolution read would spend most of its buckets on discarded audio.
// Merge adjacent cuts, and bound fan-out even for a montage drawn from a very long recording.
const MAX_WINDOWS_PER_RECORDING = 8;
function sourceWindows(spans: Span[], start: number, end: number) {
  const sources = new Map<string, PeakWindow[]>();
  for (const span of spans) {
    if (span.ingesting) continue;
    const a = Math.max(start, span.start), b = Math.min(end, span.end);
    if (b <= a) continue;
    const first = sourceTime(span, a), last = sourceTime(span, b);
    const from = Math.min(first, last), to = Math.max(first, last);
    if (to <= from) continue;
    const list = sources.get(peaksKey(span)) ?? [];
    list.push({ id: span.id, track: span.track, from, to });
    sources.set(peaksKey(span), list);
  }
  const windows: PeakWindow[] = [];
  for (const list of sources.values()) {
    list.sort((a, b) => a.from - b.from);
    let previous: PeakWindow | undefined, count = 0;
    for (const range of list) {
      if (previous && (count >= MAX_WINDOWS_PER_RECORDING || range.from - previous.to <= MAX_POINTS / POINTS_PER_SECOND)) {
        previous.to = Math.max(previous.to, range.to);
      } else {
        windows.push(range);
        previous = range;
        count++;
      }
    }
  }
  return windows;
}

function addWindow(results: PeakMap, range: PeakWindow, wave: WaveformResponse) {
  const recording = results.get(peaksKey(range)) ?? { windows: [] };
  // A broad overview can cover both excerpts while only one has a finer read. Use the finest
  // available samples for that excerpt regardless of window order or which request finished first.
  if (recording.windows.includes(wave)) return;
  recording.windows.push(wave);
  if (recording.windows.length > 1) recording.windows.sort((a, b) => b.peaks.length / (b.to - b.from) - a.peaks.length / (a.to - a.from));
  results.set(peaksKey(range), recording);
}

function coveringWave(current: PeakMap | undefined, range: PeakWindow) {
  return current?.get(peaksKey(range))?.windows.find(wave => wave.from <= range.from + 1e-6 && wave.to >= range.to - 1e-6);
}

/** Reuse covering arrays directly while moving. The bar sampler already restricts reads to the visible times. */
export function cachedPeaks(spans: Span[], start: number, end: number, current?: PeakMap) {
  const results: PeakMap = new Map();
  for (const range of sourceWindows(spans, start, end)) {
    const { from, to } = range;
    let best = coveringWave(current, range);
    let density = best ? best.peaks.length / (best.to - best.from) : 0;
    for (const entry of byRecording.get(peaksKey(range)) ?? []) {
      if (!entry.value || entry.from > from + 1e-6 || entry.to < to - 1e-6) continue;
      const rate = entry.points / (entry.to - entry.from);
      if (rate > density) { best = entry.value; density = rate; }
    }
    if (best) addWindow(results, range, best);
  }
  return results;
}

/** Nearby cuts share a read, even when a dialogue edit has hundreds of cuts. */
export async function readPeaks(spans: Span[], start: number, end: number, cancelled: () => boolean, current?: PeakMap,
  densityLimit?: { maxPoints?: number; pointsPerSecond?: number }) {
  const windows = sourceWindows(spans, start, end);
  const results: PeakMap = new Map();
  const queue = windows.values();
  async function read() {
    for (const range of queue) {
      if (cancelled()) return;
      const { id, from, to, track } = range;
      const held = coveringWave(current, range);
      if (held && held.peaks.length / (held.to - held.from) >= COARSE_ENOUGH * peakPoints(from, to, densityLimit?.maxPoints, densityLimit?.pointsPerSecond) / (to - from)) {
        addWindow(results, range, held);
        continue;
      }
      try {
        addWindow(results, range, await sourcePeaks(id, from, to, track, densityLimit));
      } catch { /* Missing audio must not block video scrubbing. */ }
    }
  }
  await Promise.all(Array.from({ length: Math.min(3, windows.length) }, read));
  return results;
}

export interface ResolvedLoudness {
  shown: Map<string, number>;
  reference: Map<string, number>;
  byCacheKey: Map<string, number>;
}

const EMPTY_LEVELS = new Map<string, number>();
export const NO_LOUDNESS: ResolvedLoudness = { shown: EMPTY_LEVELS, reference: EMPTY_LEVELS, byCacheKey: EMPTY_LEVELS };

/** Fetch coarse overviews for any unmeasured `loudnorm` scopes not yet cached, then compute their gated levels. */
export async function readLoudness(shownPlan: LoudnessPlan | undefined, referencePlan: LoudnessPlan | undefined,
  cancelled: () => boolean, current?: PeakMap): Promise<ResolvedLoudness> {
  if (!shownPlan && !referencePlan) return NO_LOUDNESS;
  const missing = [...(shownPlan?.missingSpans ?? []), ...(referencePlan?.missingSpans ?? [])];
  const scopeWaves = missing.length ? await readPeaks(missing, -Infinity, Infinity, cancelled, current, SCOPE_DENSITY) : undefined;
  if (cancelled()) return NO_LOUDNESS;
  const shown = resolveLoudnessPlan(shownPlan, scopeWaves, waveformBars);
  const reference = resolveLoudnessPlan(referencePlan, scopeWaves, waveformBars);
  const byCacheKey = new Map<string, number>([...shown.byCacheKey, ...reference.byCacheKey]);
  return { shown: shown.measured, reference: reference.measured, byCacheKey };
}

/** Resolve any `loudnorm` scopes synchronously from cached values or already-cached peaks during pans/zooms. */
export function cachedLoudness(shownPlan: LoudnessPlan | undefined, referencePlan: LoudnessPlan | undefined,
  current?: PeakMap, byCacheKey?: ReadonlyMap<string, number>, failed?: (key: string) => boolean): ResolvedLoudness | undefined {
  if (!shownPlan && !referencePlan) return NO_LOUDNESS;
  const missing = [...(shownPlan?.missingSpans ?? []), ...(referencePlan?.missingSpans ?? [])];
  const scopeWaves = missing.length ? cachedPeaks(missing, -Infinity, Infinity, current) : undefined;
  const shown = resolveLoudnessPlan(shownPlan, scopeWaves, waveformBars, byCacheKey);
  const reference = resolveLoudnessPlan(referencePlan, scopeWaves, waveformBars, byCacheKey);
  if (!shown.complete || !reference.complete) {
    const unresolved = [...(shownPlan?.tasks ?? []), ...(referencePlan?.tasks ?? [])]
      .filter(task => !shown.byCacheKey.has(task.cacheKey) && !reference.byCacheKey.has(task.cacheKey));
    const stillPending = unresolved.some(task => task.spans.some(span => !span.ingesting && !failed?.(peaksKey(span))));
    if (stillPending) return undefined;
  }
  return { shown: shown.measured, reference: reference.measured, byCacheKey: new Map([...shown.byCacheKey, ...reference.byCacheKey]) };
}

export function waveformBars(spans: (Omit<Span, "track"> & Partial<Pick<Span, "track">>)[], waves: ReadonlyMap<string, RecordingPeaks | WaveformResponse>,
  start: number, duration: number, count: number, masterEffects?: readonly LevelEffect[]) {
  const hasMaster = !!masterEffects?.length;
  const peaks = new Float32Array(count);
  const maxSpanPeak = hasMaster ? new Float32Array(count) : undefined;
  const energy = new Float32Array(count);
  const bodyEnergy = new Float32Array(count);
  const clipped = new Uint8Array(count);
  const cutEdges = new Map<number, { time: number; delta: number }[]>();
  const step = duration / count;
  const scratch = new Float64Array(3);
  for (const span of spans) {
    const wave = coveringWaveForSpan(waves.get(peaksKey(span)), span, start, start + duration);
    if (!wave?.peaks.length || wave.to <= wave.from || step <= 0) continue;
    const samplesPerSecond = wave.peaks.length / (wave.to - wave.from);
    const hasRms = !!wave.rms?.length;
    const effects = span.effects?.length ? span.effects : undefined;
    const first = Math.max(0, Math.floor((span.start - start) / step));
    const last = Math.min(count, Math.ceil((span.end - start) / step));
    const levelAt = span.levels && volumeCurve(span.levels);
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
        let samplePeak = wave.peaks[k]!;
        let sampleRms = hasRms ? (wave.rms![k] ?? 0) : 0;
        let sampleBody = hasRms ? sampleRms : samplePeak / SPEECH_CREST;
        if (effects) {
          // Clip and track effects run before clip volume, keyframes and fades (matching `@scarlet/render`).
          scratch[0] = samplePeak; scratch[1] = sampleRms; scratch[2] = sampleBody;
          applyLevelChain(scratch, 3, 1, hasRms, effects);
          samplePeak = scratch[0]!;
          sampleRms = scratch[1]!;
          sampleBody = scratch[2]!;
        }
        peak = Math.max(peak, samplePeak);
        if (hasRms) {
          sumSquares += sampleRms * sampleRms;
          bodySquares += sampleBody * sampleBody;
        } else {
          bodySquares += sampleBody * sampleBody;
        }
      }
      const mid = (a + b) / 2;
      const fade = Math.min(1, span.fadeIn ? (mid - span.start) / span.fadeIn : 1, span.fadeOut ? (span.end - mid) / span.fadeOut : 1);
      const keyed = levelAt ? Math.pow(10, levelAt(mid - span.start) / 20) : 1;
      const gain = span.gain * keyed * fade;
      const amplitude = peak * gain;
      if (maxSpanPeak) {
        if (amplitude > maxSpanPeak[i]!) maxSpanPeak[i] = amplitude;
      } else if (amplitude >= CLIP_THRESHOLD) clipped[i] = 1;
      if (a > start + i * step || b < start + (i + 1) * step) {
        // Two clips meeting inside one pixel are consecutive, not twice as loud.
        const edges = cutEdges.get(i) ?? [];
        edges.push({ time: a, delta: amplitude }, { time: b, delta: -amplitude });
        cutEdges.set(i, edges);
      } else peaks[i] = hasMaster ? peaks[i]! + amplitude : Math.min(1, peaks[i]! + amplitude);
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
    peaks[i] = hasMaster ? peaks[i]! + max : Math.min(1, peaks[i]! + max);
  }
  const rms = new Float32Array(count);
  const body = new Float32Array(count);
  if (hasMaster && maxSpanPeak) {
    const bus = new Float64Array(4);
    for (let i = 0; i < count; i++) {
      const mixRms = Math.sqrt(energy[i]!);
      const bodyRms = Math.sqrt(bodyEnergy[i]!);
      bus[0] = peaks[i]!; bus[1] = maxSpanPeak[i]!; bus[2] = mixRms; bus[3] = bodyRms;
      applyLevelChain(bus, 4, 2, mixRms > 0, masterEffects);
      const peak = Math.min(1, bus[0]!);
      peaks[i] = peak;
      if (bus[1]! >= CLIP_THRESHOLD) clipped[i] = 1;
      rms[i] = Math.min(peak, bus[2]!);
      body[i] = Math.min(peak, bus[3]! * SPEECH_CREST);
    }
  } else {
    for (let i = 0; i < count; i++) {
      const peak = peaks[i]!;
      rms[i] = Math.min(peak, Math.sqrt(energy[i]!));
      body[i] = Math.min(peak, Math.sqrt(bodyEnergy[i]!) * SPEECH_CREST);
    }
  }
  return { peaks, rms, body, clipped };
}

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
  const shownTimeline = audioFrom ?? timeline;
  const shown = useStableSpans(
    useMemo(() => audioSpans({ timeline: shownTimeline, source, media, original }, start, start + duration), [shownTimeline, source, media, original, start, duration]),
    start, duration);
  const reference = useStableSpans(
    useMemo(() => scaleWith && !source ? audioSpans({ timeline: scaleWith, media }, start, start + duration) : NO_SPANS,
      [scaleWith, source, media, start, duration]),
    start, duration);
  const masterShown = useMemo(() => !source && !original ? levelEffects(shownTimeline?.audioEffects, "m") : undefined, [source, original, shownTimeline]);
  const masterRef = useMemo(() => !source ? levelEffects(scaleWith?.audioEffects, "m") : undefined, [source, scaleWith]);
  const shownPlan = useMemo(() => source ? undefined : buildLoudnessPlan(shownTimeline, media, start, start + duration, original),
    [source, shownTimeline, media, start, duration, original]);
  const referencePlan = useMemo(() => scaleWith && !source ? buildLoudnessPlan(scaleWith, media, start, start + duration, false) : undefined,
    [scaleWith, source, media, start, duration]);
  const planKey = `${shownPlan?.key ?? ""}|${referencePlan?.key ?? ""}`;
  const plans = useRef({ shownPlan, referencePlan });
  useLayoutEffect(() => { plans.current = { shownPlan, referencePlan }; }, [shownPlan, referencePlan]);
  // One read covers both versions; the reference only sets the scale.
  const spans = useMemo(() => reference.length ? [...shown, ...reference] : shown, [shown, reference]);
  const preparing = useMemo(() => spans.some(span => span.ingesting), [spans]);
  const [loaded, setLoaded] = useState<{ spans: Span[]; planKey: string; waves: PeakMap; levels?: ResolvedLoudness }>();
  const activeWaves = useRef<PeakMap>(undefined);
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
    const { shownPlan: activeShown, referencePlan: activeRef } = plans.current;
    // Warm the ready sources while the rest import. Draw only once the whole mix is available.
    if (duration > 0 && shown.length) void (async () => {
      const waves = await readPeaks(spans, start, start + duration, () => stale, activeWaves.current);
      if (stale || preparing) return;
      const levels = activeShown || activeRef ? await readLoudness(activeShown, activeRef, () => stale, waves) : NO_LOUDNESS;
      if (stale || preparing) return;
      activeWaves.current = waves;
      setLoaded({ spans, planKey, waves, levels });
    })();
    return () => { stale = true; };
  }, [spans, shown, planKey, preparing, start, duration, mediaPaused]);
  const settled = loaded?.spans === spans && loaded?.planKey === planKey;
  // A zoom or a scroll is drawn where it is now from the peaks read so far, and so is the stretch it stops on until its
  // own are in: the bars keep their place and width while the sound moves under them, and only get finer.
  const moving = visibleStart !== start || visibleSpan !== duration;
  const visibleClips = useMemo(() => moving ? indexWaveformClips() : undefined, [moving]);
  const drawn = useRef<{ from: number; span: number; scale: number }>(undefined);
  const paths = useMemo(() => {
    if (!count) return;
    const last = drawn.current;
    const step = visibleSpan / count;
    // Scrolled at one scale, each bar stays on its own moment instead of measuring a new one every frame.
    const shift = moving && last?.span === visibleSpan && step > 0 ? (((visibleStart - last.from) / step) % 1 + 1) % 1 : 0;
    const from = visibleStart - shift * step;
    const across = shift ? count + 1 : count;
    let here = shown, other = reference, waves = loaded?.waves, levels = loaded?.levels;
    if (moving || !settled) {
      if (preparing) return;
      const until = visibleStart + visibleSpan;
      let herePlan = shownPlan, otherPlan = referencePlan;
      if (moving) {
        here = audioSpans({ timeline: shownTimeline, source, media, original }, visibleStart, until, visibleClips);
        other = scaleWith && !source ? audioSpans({ timeline: scaleWith, media }, visibleStart, until, visibleClips) : NO_SPANS;
        herePlan = source ? undefined : buildLoudnessPlan(shownTimeline, media, visibleStart, until, original);
        otherPlan = scaleWith && !source ? buildLoudnessPlan(scaleWith, media, visibleStart, until, false) : undefined;
      }
      const heard = [...here, ...other].filter(span => Math.min(until, span.end) - Math.max(visibleStart, span.start) > 1e-6);
      const known = cachedPeaks(heard, visibleStart, until, loaded?.waves);
      // A read that failed stays silent, as it was before the move.
      const failed = (key: string) => !!loaded?.spans.some(span => peaksKey(span) === key) && !loaded.waves.has(key);
      if (heard.map(peaksKey).some(key => !known.has(key) && !failed(key))) return;
      levels = cachedLoudness(herePlan, otherPlan, loaded?.waves, loaded?.levels?.byCacheKey, failed);
      if (!levels) return;
      waves = known;
    }
    if (!waves) return;
    const resolvedHere = bindSpanLoudness(here, levels?.shown);
    const resolvedMasterHere = bindMasterLoudness(masterShown, levels?.shown);
    const { body, clipped } = waveformBars(resolvedHere, waves, from, across * step, across, resolvedMasterHere);
    const resolvedOther = other.length ? bindSpanLoudness(other, levels?.reference) : other;
    const resolvedMasterOther = other.length ? bindMasterLoudness(masterRef, levels?.reference) : undefined;
    const against = resolvedOther.length ? waveformBars(resolvedOther, waves, from, across * step, across, resolvedMasterOther).body : undefined;
    const fit = waveformScale(body, against);
    // The height follows the loudest moment in view. On the way it eases, so one leaving the edge doesn't make the rest jump.
    const scale = moving && last ? last.scale + (fit - last.scale) * .2 : fit;
    return { ...waveformPaths(body, scale, clipped), scale, shift };
  }, [loaded, settled, shown, reference, masterShown, masterRef, shownPlan, referencePlan, preparing, count, moving, visibleStart, visibleSpan, visibleClips, shownTimeline, source, media, original, scaleWith]);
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
