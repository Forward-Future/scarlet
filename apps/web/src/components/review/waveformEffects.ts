import { clipEnd, integrateSpeed, sortedSpeedKeyframes, type AudioTrackSelection, type Effect, type MediaAsset, type MediaClip, type SpeedKeyframe,
  type Timeline, type VolumeKeyframe } from "@scarlet/timeline";
import type { WaveformResponse } from "@scarlet/shared";

/**
 * How far above its RMS level speech peaks, typically: 10 dB. Each bar draws its RMS lifted by this, so two sounds that
 * play as loud draw as tall. Peaks alone don't: a mastered sponsor read peaks some 3 dB under the raw camera sound it
 * was matched to by loudness, and drew a third shorter at the join although the two sounded the same (2026-11-23).
 */
export const SPEECH_CREST = Math.pow(10, 10 / 20);

/** Parsed audio effect whose level change can be mirrored on the timeline waveform (matching `@scarlet/render`). */
export type LevelEffect =
  | { kind: "compressor"; threshold: number; ratio: number; makeup: number }
  | { kind: "expander"; threshold: number; range: number; ratio: number }
  | { kind: "limiter"; limit: number }
  | { kind: "loudnorm"; target: number; limit: number; measured?: number; targetKey?: string };

/** `levels`: the clip's volume keyframes, in seconds from `start`, on top of `gain`, as the render plays them. */
export type Span = { id: string; track: AudioTrackSelection; start: number; end: number; sourceIn: number; speed: number; gain: number; fadeIn: number; fadeOut: number;
  clockStart?: number; ramp?: readonly SpeedKeyframe[]; levels?: readonly VolumeKeyframe[]; effects?: readonly LevelEffect[]; ingesting?: boolean };

export type RecordingPeaks = { windows: WaveformResponse[] };
export type PeakMap = Map<string, RecordingPeaks>;

/** Clips can play different tracks of one recording, so its peaks are kept by both. */
export const peaksKey = ({ id, track }: { id: string; track?: AudioTrackSelection }) => track ? `${id}:t${track}` : id;

// Keep the clip's clock even when the original comparison shows only part of it. Reverse starts at the
// far source edge. Sort ramp keys once per span and use the renderer's speed integral for every bar.
export function clipTiming(clip: MediaClip) {
  return { clockStart: clip.timelineIn, sourceIn: clip.reverse ? clip.sourceOut : clip.sourceIn,
    speed: clip.reverse ? -clip.speed : clip.speed, ramp: clip.speedKeyframes?.length ? sortedSpeedKeyframes(clip) : undefined };
}

export function sourceTime(span: Omit<Span, "track">, time: number) {
  const elapsed = time - (span.clockStart ?? span.start);
  const offset = span.ramp ? Math.sign(span.speed) * integrateSpeed(span.ramp, 0, elapsed) : span.speed * elapsed;
  return Math.max(0, span.sourceIn + offset);
}

const clamp = (value: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, value));
const dbToLinear = (db: number) => Math.pow(10, db / 20);
const num = (value: unknown, fallback: number) => {
  const parsed = typeof value === "string" ? Number(value) : value;
  return typeof parsed === "number" && Number.isFinite(parsed) ? parsed : fallback;
};
const pick = (params: Record<string, unknown>, keys: readonly string[], fallback: number) => {
  for (const key of keys) if (params[key] !== undefined) return num(params[key], fallback);
  return fallback;
};

const EXPANDER_FLOOR = dbToLinear(-96);
const ABS_GATE_ENERGY = Math.pow(10, (-70 + 0.691) / 10);
const MAX_SCOPE_BUCKETS = 2048;
const MAX_MEASURED_CACHE = 256;

// Bounded LRU of resolved loudness estimates keyed by scope audio content and preceding effects,
// so unrelated edits (such as graphics) and pans/zooms never re-read or re-measure unchanged audio.
const measuredCache = new Map<string, number>();

function readCachedMeasured(key: string) {
  const value = measuredCache.get(key);
  if (value === undefined) return undefined;
  measuredCache.delete(key);
  measuredCache.set(key, value);
  return value;
}

function writeCachedMeasured(key: string, value: number) {
  measuredCache.delete(key);
  measuredCache.set(key, value);
  if (measuredCache.size > MAX_MEASURED_CACHE) measuredCache.delete(measuredCache.keys().next().value!);
}

export const isUnmeasuredLoudnorm = (effect: LevelEffect): effect is Extract<LevelEffect, { kind: "loudnorm" }> =>
  effect.kind === "loudnorm" && effect.measured === undefined;

/** Extract enabled level-affecting audio effects in render order, using `@scarlet/render`'s defaults and clamps. */
export function levelEffects(effects: readonly Effect[] | undefined, keyPrefix?: string): LevelEffect[] | undefined {
  if (!effects?.length) return undefined;
  let out: LevelEffect[] | undefined;
  for (let i = 0; i < effects.length; i++) {
    const effect = effects[i]!;
    if (effect.enabled === false) continue;
    const p = effect.params ?? {};
    let parsed: LevelEffect | undefined;
    if (effect.type === "compressor") {
      const threshold = p.threshold !== undefined ? clamp(num(p.threshold, 0.125), 0.001, 1) : clamp(dbToLinear(pick(p, ["thresholdDb"], -18)), 0.001, 1);
      const ratio = clamp(pick(p, ["ratio"], 3), 1, 20);
      const makeup = p.makeup !== undefined ? clamp(num(p.makeup, 1), 1, 64) : clamp(dbToLinear(pick(p, ["makeupDb"], 0)), 1, 64);
      parsed = { kind: "compressor", threshold, ratio, makeup };
    } else if (effect.type === "expander") {
      const threshold = clamp(dbToLinear(pick(p, ["thresholdDb", "threshold"], -45)), EXPANDER_FLOOR, 1);
      const range = clamp(dbToLinear(pick(p, ["rangeDb"], -12)), EXPANDER_FLOOR, 1);
      const ratio = clamp(pick(p, ["ratio"], 2), 1, 20);
      parsed = { kind: "expander", threshold, range, ratio };
    } else if (effect.type === "limiter") {
      const limit = p.limit !== undefined ? clamp(num(p.limit, 0.89), 0.0625, 1) : clamp(dbToLinear(pick(p, ["limitDb"], -1)), 0.0625, 1);
      parsed = { kind: "limiter", limit };
    } else if (effect.type === "loudnorm") {
      const target = clamp(pick(p, ["i", "I", "target"], -16), -70, -5);
      const tp = clamp(pick(p, ["tp", "TP", "truePeak"], -1.5), -9, 0);
      const measured = typeof p.measured === "number" && Number.isFinite(p.measured) ? p.measured : undefined;
      parsed = { kind: "loudnorm", target, limit: dbToLinear(tp), ...(measured !== undefined ? { measured } : keyPrefix ? { targetKey: `${keyPrefix}:${i}` } : {}) };
    }
    if (parsed) (out ??= []).push(parsed);
  }
  return out;
}

/**
 * Apply parsed level effects in place to `[peak, rms, bodyRms]` (or `[peak, maxSpanPeak, rms, bodyRms]` for master).
 * `rmsIndex` points to the RMS slot (`bodyRms` is used as detector when `rms` is absent in peak-only waveforms).
 */
export function applyLevelChain(values: Float64Array, count: number, rmsIndex: number, hasRms: boolean, effects: readonly LevelEffect[]) {
  const bodyIndex = rmsIndex + 1;
  for (let i = 0; i < effects.length; i++) {
    const effect = effects[i]!;
    if (effect.kind === "compressor") {
      const det = hasRms ? values[rmsIndex]! : values[bodyIndex]!;
      const gain = det <= effect.threshold ? effect.makeup : Math.pow(det / effect.threshold, 1 / effect.ratio - 1) * effect.makeup;
      if (gain !== 1) for (let j = 0; j < count; j++) values[j] = values[j]! * gain;
    } else if (effect.kind === "expander") {
      const det = hasRms ? values[rmsIndex]! : values[bodyIndex]!;
      if (det > 0 && det < effect.threshold) {
        const gain = Math.max(effect.range, Math.pow(det / effect.threshold, effect.ratio - 1));
        for (let j = 0; j < count; j++) values[j] = values[j]! * gain;
      }
    } else if (effect.kind === "limiter") {
      for (let j = 0; j < count; j++) if (values[j]! > effect.limit) values[j] = effect.limit;
    } else {
      if (effect.measured !== undefined && effect.measured > -70) {
        const gain = dbToLinear(effect.target - effect.measured);
        if (gain !== 1) for (let j = 0; j < count; j++) values[j] = values[j]! * gain;
      }
      for (let j = 0; j < count; j++) if (values[j]! > effect.limit) values[j] = effect.limit;
    }
  }
}

/** Group key for a track's loudness scope; `expandCut` splits one track into slices with the same id and effects. */
export function trackLoudnessGroupKey(trackId: string, trackIndex: number, effects: readonly Effect[] | undefined) {
  const parsed = levelEffects(effects);
  return parsed?.some(isUnmeasuredLoudnorm) ? `${trackId}:${JSON.stringify(parsed)}` : String(trackIndex);
}

/** Group key for a clip's own loudness scope; `expandCut` splits one clip into slices with the same id and effects. */
export function clipLoudnessGroupKey(clipId: string, effects: readonly Effect[] | undefined) {
  const parsed = levelEffects(effects);
  return parsed?.some(isUnmeasuredLoudnorm) ? `${clipId}:${JSON.stringify(parsed)}` : clipId;
}

/** Combine a clip's enabled level effects with its track's, tagged so unmeasured `loudnorm` entries can be filled in. */
export function clipLevelEffects(clip: MediaClip, trackEffects: readonly Effect[] | undefined, trackGroup: string): LevelEffect[] | undefined {
  const own = levelEffects(clip.effects, `c:${clipLoudnessGroupKey(clip.id, clip.effects)}`);
  const track = levelEffects(trackEffects, `t:${trackGroup}`);
  if (!own) return track;
  if (!track) return own;
  return [...own, ...track];
}

export interface LoudnessTask {
  targetKey: string;
  cacheKey: string;
  kind: "clip" | "track" | "master";
  spans: Span[];
  preEffects?: readonly LevelEffect[];
}

export interface LoudnessPlan {
  /** Stable identifier covering every unmeasured `loudnorm` scope affecting the window. */
  key: string;
  tasks: LoudnessTask[];
  /** Spans whose waveform overviews still need to be fetched (omits scopes already in `measuredCache`). */
  missingSpans: Span[];
}

export const hasSoundAsset = (media: MediaAsset) =>
  media.hasAudio !== false && (media.kind === "video" || media.kind === "audio") && media.status !== "failed";

const stripTarget = (effect: LevelEffect) => effect.kind === "loudnorm" && effect.targetKey
  ? { kind: effect.kind, target: effect.target, limit: effect.limit, measured: effect.measured } : effect;

function cacheSpan(span: Span, hash: string | undefined, includeGain: boolean) {
  return [
    span.id, hash ?? "", span.track, +span.sourceIn.toFixed(6), +(span.end - span.start).toFixed(6),
    span.speed, span.ramp ?? null, includeGain ? span.gain : 1, span.fadeIn, span.fadeOut,
    includeGain ? (span.levels ?? null) : null, span.effects?.map(stripTarget) ?? null,
  ];
}

function withResolvedMeasured(effects: readonly LevelEffect[] | undefined, resolved: ReadonlyMap<string, number>): LevelEffect[] | undefined {
  if (!effects?.length) return effects as LevelEffect[] | undefined;
  let changed = false;
  const next = effects.map(effect => {
    if (effect.kind !== "loudnorm" || effect.measured !== undefined || !effect.targetKey) return effect;
    const value = resolved.get(effect.targetKey);
    if (value === undefined) return effect;
    changed = true;
    return { kind: "loudnorm" as const, target: effect.target, limit: effect.limit, measured: value };
  });
  return changed ? next : effects as LevelEffect[];
}

/**
 * Plan the unmeasured `loudnorm` scopes (clip, track, master) that affect `[start, end]`, matching
 * `@scarlet/render`'s `resolveLoudness` order. Returns `undefined` when nothing needs estimation.
 */
export function buildLoudnessPlan(timeline: Timeline | null | undefined, media: readonly MediaAsset[],
  start: number, end: number, original?: boolean): LoudnessPlan | undefined {
  if (!timeline || original || !(end > start)) return undefined;
  const assets = new Map(media.filter(hasSoundAsset).map(asset => [asset.id, asset]));
  const masterParsed = levelEffects(timeline.audioEffects, "m");
  const hasMaster = masterParsed?.some(isUnmeasuredLoudnorm) ?? false;

  type ClipEntry = { clip: MediaClip; asset: MediaAsset; out: number; clipGroup: string; own?: LevelEffect[] };
  type Group = { key: string; effects: readonly Effect[]; clips: ClipEntry[]; visible: boolean };
  const groups = new Map<string, Group>();
  const clipGroups = new Map<string, ClipEntry[]>();
  const wantedClipGroups = new Set<string>();
  const allAudible: { clip: MediaClip; asset: MediaAsset; out: number; effects?: LevelEffect[] }[] = [];

  for (let ti = 0; ti < timeline.tracks.length; ti++) {
    const track = timeline.tracks[ti]!;
    if (track.kind === "caption" || track.muted) continue;
    const trackParsed = levelEffects(track.effects);
    const trackHasLoudnorm = trackParsed?.some(isUnmeasuredLoudnorm) ?? false;
    const groupKey = trackHasLoudnorm ? `${track.id}:${JSON.stringify(trackParsed)}` : String(ti);
    let group = trackHasLoudnorm ? groups.get(groupKey) : undefined;
    if (trackHasLoudnorm && !group) {
      group = { key: groupKey, effects: track.effects!, clips: [], visible: false };
      groups.set(groupKey, group);
    }
    for (const clip of track.clips) {
      if (clip.kind !== "media" || !clip.enabled || !clip.volume || clip.freezeFrame) continue;
      const asset = assets.get(clip.mediaId);
      if (!asset) continue;
      const out = clipEnd(clip);
      const visible = clip.timelineIn < end && out > start;
      const clipGroup = clipLoudnessGroupKey(clip.id, clip.effects);
      const own = levelEffects(clip.effects, `c:${clipGroup}`);
      const entry: ClipEntry = { clip, asset, out, clipGroup, own };
      if (own?.some(isUnmeasuredLoudnorm)) {
        const list = clipGroups.get(clipGroup) ?? [];
        list.push(entry);
        clipGroups.set(clipGroup, list);
        if (hasMaster || visible) wantedClipGroups.add(clipGroup);
      }
      if (group) {
        group.clips.push(entry);
        if (visible) group.visible = true;
      }
      if (hasMaster) {
        const trackTagged = levelEffects(track.effects, `t:${groupKey}`);
        allAudible.push({ clip, asset, out, effects: own && trackTagged ? [...own, ...trackTagged] : own ?? trackTagged });
      }
    }
  }

  for (const group of groups.values()) {
    if (group.visible) for (const entry of group.clips) if (entry.own?.some(isUnmeasuredLoudnorm)) wantedClipGroups.add(entry.clipGroup);
  }

  const tasks: LoudnessTask[] = [];
  const cacheKeyByTarget = new Map<string, string>();
  // A track's key is named by every clip under the mix's, so each key holds the ones it builds on once.
  let builtOn: string[] = [];
  const refOf = (effect: LevelEffect) => {
    if (effect.kind !== "loudnorm" || !effect.targetKey) return effect;
    const known = cacheKeyByTarget.get(effect.targetKey);
    if (known === undefined) return stripTarget(effect);
    let at = builtOn.indexOf(known);
    if (at < 0) at = builtOn.push(known) - 1;
    return at;
  };
  const keyOf = (parts: unknown[]) => {
    const key = JSON.stringify(builtOn.length ? [...parts, builtOn] : parts);
    builtOn = [];
    return key;
  };

  for (const clipGroup of wantedClipGroups) {
    const entries = clipGroups.get(clipGroup)!;
    const own = entries[0]!.own!;
    const pre: LevelEffect[] = [];
    for (const effect of own) {
      if (isUnmeasuredLoudnorm(effect) && effect.targetKey) {
        const spans: Span[] = entries.map(({ clip, asset, out }) => ({
          id: clip.mediaId, track: clip.audioTrack ?? asset.audioTrack ?? 0, start: clip.timelineIn, end: out,
          ...clipTiming(clip), gain: 1, fadeIn: 0, fadeOut: 0,
          ...(pre.length && { effects: [...pre] }), ingesting: asset.status === "ingesting",
        }));
        const cacheKey = keyOf(["c", entries.map(({ asset }, i) => cacheSpan(spans[i]!, asset.hash, false)), pre.map(refOf)]);
        cacheKeyByTarget.set(effect.targetKey, cacheKey);
        tasks.push({ targetKey: effect.targetKey, cacheKey, kind: "clip", spans });
      }
      pre.push(effect);
    }
  }

  for (const group of groups.values()) {
    if (!group.clips.length || (!hasMaster && !group.visible)) continue;
    const trackTagged = levelEffects(group.effects, `t:${group.key}`)!;
    const pre: LevelEffect[] = [];
    for (const effect of trackTagged) {
      if (isUnmeasuredLoudnorm(effect) && effect.targetKey) {
        const spans: Span[] = group.clips.map(({ clip, asset, out, own }) => {
          const combined = own && pre.length ? [...own, ...pre] : own ?? (pre.length ? [...pre] : undefined);
          return {
            id: clip.mediaId, track: clip.audioTrack ?? asset.audioTrack ?? 0, start: clip.timelineIn, end: out,
            ...clipTiming(clip), gain: 1, fadeIn: clip.audioFadeIn, fadeOut: clip.audioFadeOut,
            ...(combined && { effects: combined }), ingesting: asset.status === "ingesting",
          };
        });
        const refs = group.clips.map(({ clip, asset }, i) => [
          cacheSpan(spans[i]!, asset.hash, false),
          clip.effects.length ? spans[i]!.effects?.map(refOf) : null,
        ]);
        const cacheKey = keyOf(["t", refs, pre.map(refOf)]);
        cacheKeyByTarget.set(effect.targetKey, cacheKey);
        tasks.push({ targetKey: effect.targetKey, cacheKey, kind: "track", spans });
      }
      pre.push(effect);
    }
  }

  if (hasMaster && masterParsed && allAudible.length) {
    const pre: LevelEffect[] = [];
    const spans: Span[] = allAudible.map(({ clip, asset, out, effects }) => ({
      id: clip.mediaId, track: clip.audioTrack ?? asset.audioTrack ?? 0, start: clip.timelineIn, end: out,
      ...clipTiming(clip), gain: clip.volume, fadeIn: clip.audioFadeIn, fadeOut: clip.audioFadeOut,
      ...(clip.volumeKeyframes?.length && { levels: clip.volumeKeyframes }),
      ...(effects && { effects }), ingesting: asset.status === "ingesting",
    }));
    const refs = allAudible.map(({ asset }, i) => [
      cacheSpan(spans[i]!, asset.hash, true),
      spans[i]!.effects?.map(refOf) ?? null,
    ]);
    const shared = builtOn;
    for (const effect of masterParsed) {
      if (isUnmeasuredLoudnorm(effect) && effect.targetKey) {
        builtOn = [...shared];
        const cacheKey = keyOf(["m", refs, pre.map(refOf)]);
        cacheKeyByTarget.set(effect.targetKey, cacheKey);
        tasks.push({ targetKey: effect.targetKey, cacheKey, kind: "master", spans, ...(pre.length && { preEffects: [...pre] }) });
      }
      pre.push(effect);
    }
  }

  if (!tasks.length) return undefined;
  const missingSpans: Span[] = [];
  for (const task of tasks) {
    if (readCachedMeasured(task.cacheKey) !== undefined) continue;
    for (const span of task.spans) if (!span.ingesting) missingSpans.push(span);
  }
  const key = JSON.stringify(tasks.map(task => [task.targetKey, task.cacheKey]));
  return { key, tasks, missingSpans };
}

/** Prefer the finest wave covering `[from, to]`, falling back to one containing its midpoint. */
export function coveringWaveForSpan(recording: RecordingPeaks | WaveformResponse | undefined, span: Omit<Span, "track">, start: number, end: number) {
  if (!recording || "peaks" in recording) return recording;
  if (recording.windows.length === 1) return recording.windows[0];
  const a = sourceTime(span, Math.max(start, span.start));
  const b = sourceTime(span, Math.min(end, span.end));
  const lo = Math.min(a, b), hi = Math.max(a, b);
  return recording.windows.find(wave => wave.from <= lo + 1e-6 && wave.to >= hi - 1e-6)
    ?? recording.windows.find(wave => wave.from <= (lo + hi) / 2 && wave.to >= (lo + hi) / 2);
}

/** BS.1770-style two-pass gated loudness from per-bucket stereo energies (`2 * monoRms^2`). */
function gatedLufsFromBlocks(energies: number[]) {
  if (!energies.length) return -70;
  let sum1 = 0;
  for (let i = 0; i < energies.length; i++) sum1 += energies[i]!;
  const l1 = -0.691 + 10 * Math.log10(sum1 / energies.length);
  const relGate = Math.pow(10, (l1 - 10 + 0.691) / 10);
  let sum2 = 0, kept = 0;
  for (let i = 0; i < energies.length; i++) {
    const e = energies[i]!;
    if (e >= relGate) { sum2 += e; kept++; }
  }
  return kept ? -0.691 + 10 * Math.log10(sum2 / kept) : l1;
}

function appendSlidingBlocks(dest: number[], bucketEnergies: ArrayLike<number>, count: number, step: number) {
  if (!count) return;
  const window = Math.max(1, Math.round(0.4 / step));
  if (window === 1) {
    for (let i = 0; i < count; i++) if (bucketEnergies[i]! > ABS_GATE_ENERGY) dest.push(bucketEnergies[i]!);
    return;
  }
  if (count <= window) {
    let sum = 0;
    for (let i = 0; i < count; i++) sum += bucketEnergies[i]!;
    const mean = sum / count;
    if (mean > ABS_GATE_ENERGY) dest.push(mean);
    return;
  }
  const hop = Math.max(1, Math.round(0.1 / step));
  let sum = 0;
  for (let i = 0; i < window; i++) sum += bucketEnergies[i]!;
  for (let i = 0; i + window <= count; i += hop) {
    if (i > 0) {
      for (let j = i - hop; j < i; j++) sum -= bucketEnergies[j]!;
      for (let j = i + window - hop; j < i + window; j++) sum += bucketEnergies[j]!;
    }
    const mean = sum / window;
    if (mean > ABS_GATE_ENERGY) dest.push(mean);
  }
}

function measureSeries(spans: Span[], waves: PeakMap, resolved: ReadonlyMap<string, number>,
  includeFade: boolean): { value?: number; partial: boolean } {
  let totalDur = 0;
  for (const span of spans) totalDur += Math.max(0, span.end - span.start);
  if (!(totalDur > 0)) return { value: -70, partial: false };
  const step = Math.max(0.1, totalDur / MAX_SCOPE_BUCKETS);
  const blocks: number[] = [];
  const scratch = new Float64Array(3);
  let readAny = false;
  let partial = false;
  for (const span of spans) {
    if (span.ingesting) { partial = true; continue; }
    const wave = coveringWaveForSpan(waves.get(peaksKey(span)), span, span.start, span.end);
    if (!wave?.peaks.length || wave.to <= wave.from) { partial = true; continue; }
    const a0 = sourceTime(span, span.start), b0 = sourceTime(span, span.end);
    if (wave.from > Math.min(a0, b0) + 1e-3 || wave.to < Math.max(a0, b0) - 1e-3) { partial = true; continue; }
    readAny = true;
    const rate = wave.peaks.length / (wave.to - wave.from);
    const hasRms = !!wave.rms?.length;
    const effects = withResolvedMeasured(span.effects, resolved);
    const count = Math.max(1, Math.ceil((span.end - span.start) / step));
    const bucket = new Float64Array(count);
    for (let i = 0; i < count; i++) {
      const a = span.start + i * step;
      const b = Math.min(span.end, a + step);
      const left = (sourceTime(span, a) - wave.from) * rate;
      const right = (sourceTime(span, b) - wave.from) * rate;
      let lo = Math.max(0, Math.floor(Math.min(left, right) + 1e-9));
      let hi = Math.min(wave.peaks.length, Math.ceil(Math.max(left, right) - 1e-9));
      if (hi <= lo) {
        lo = clamp(Math.floor((left + right) / 2), 0, wave.peaks.length - 1);
        hi = lo + 1;
      }
      let sumSq = 0;
      for (let k = lo; k < hi; k++) {
        const sp = wave.peaks[k]!;
        const sr = hasRms ? (wave.rms![k] ?? 0) : 0;
        const sb = hasRms ? sr : sp / SPEECH_CREST;
        if (effects?.length) {
          scratch[0] = sp; scratch[1] = sr; scratch[2] = sb;
          applyLevelChain(scratch, 3, 1, hasRms, effects);
          sumSq += scratch[2]! * scratch[2]!;
        } else {
          sumSq += sb * sb;
        }
      }
      let gain = 1;
      if (includeFade) {
        const mid = (a + b) / 2;
        gain = Math.min(1, span.fadeIn ? (mid - span.start) / span.fadeIn : 1, span.fadeOut ? (span.end - mid) / span.fadeOut : 1);
      }
      // Waveform caches store mono downmixes; EBU R128 on stereo sums both channels (+3.01 dB).
      bucket[i] = 2 * (sumSq / (hi - lo)) * gain * gain;
    }
    appendSlidingBlocks(blocks, bucket, count, step);
  }
  if (!readAny) return { value: undefined, partial: true };
  return { value: gatedLufsFromBlocks(blocks), partial };
}

export type MasterSampler = (spans: Span[], waves: PeakMap, start: number, duration: number, count: number,
  masterEffects?: readonly LevelEffect[]) => { rms: Float32Array; body: Float32Array };

/** Resolve as many tasks in `plan` as possible from `measuredCache`, optional `byCacheKey`, and `waves`. */
export function resolveLoudnessPlan(plan: LoudnessPlan | undefined, waves: PeakMap | undefined, sampleMaster: MasterSampler,
  byCacheKey?: ReadonlyMap<string, number>): { measured: Map<string, number>; byCacheKey: Map<string, number>; complete: boolean } {
  const measured = new Map<string, number>();
  const resolvedByCache = new Map<string, number>();
  if (!plan) return { measured, byCacheKey: resolvedByCache, complete: true };
  let complete = true;
  for (const task of plan.tasks) {
    const cached = readCachedMeasured(task.cacheKey) ?? byCacheKey?.get(task.cacheKey);
    if (cached !== undefined) {
      measured.set(task.targetKey, cached);
      resolvedByCache.set(task.cacheKey, cached);
      continue;
    }
    if (!waves) { complete = false; continue; }
    let value: number | undefined;
    let partial = false;
    if (task.kind === "master") {
      let minStart = Infinity, maxEnd = -Infinity, readAny = false;
      const ready: Span[] = [];
      for (const span of task.spans) {
        minStart = Math.min(minStart, span.start);
        maxEnd = Math.max(maxEnd, span.end);
        if (span.ingesting) { partial = true; continue; }
        const wave = coveringWaveForSpan(waves.get(peaksKey(span)), span, span.start, span.end);
        if (!wave?.peaks.length || wave.to <= wave.from) { partial = true; continue; }
        const a0 = sourceTime(span, span.start), b0 = sourceTime(span, span.end);
        if (wave.from > Math.min(a0, b0) + 1e-3 || wave.to < Math.max(a0, b0) - 1e-3) { partial = true; continue; }
        readAny = true;
        ready.push({ ...span, effects: withResolvedMeasured(span.effects, measured) });
      }
      const dur = maxEnd - minStart;
      if (!(dur > 0)) value = -70;
      else if (readAny) {
        const count = Math.min(MAX_SCOPE_BUCKETS, Math.max(1, Math.ceil(dur / 0.1)));
        const step = dur / count;
        const pre = withResolvedMeasured(task.preEffects, measured);
        const bars = sampleMaster(ready, waves, minStart, dur, count, pre);
        const bucket = new Float64Array(count);
        for (let i = 0; i < count; i++) {
          const r = bars.rms[i]! || bars.body[i]! / SPEECH_CREST;
          bucket[i] = 2 * r * r;
        }
        const blocks: number[] = [];
        appendSlidingBlocks(blocks, bucket, count, step);
        value = gatedLufsFromBlocks(blocks);
      }
    } else {
      ({ value, partial } = measureSeries(task.spans, waves, measured, task.kind === "track"));
    }
    if (value !== undefined) {
      measured.set(task.targetKey, value);
      resolvedByCache.set(task.cacheKey, value);
      if (!partial) writeCachedMeasured(task.cacheKey, value);
    } else {
      complete = false;
    }
  }
  return { measured, byCacheKey: resolvedByCache, complete };
}

/** Return copies of `spans` with every resolved `loudnorm` measurement filled into its effect chain. */
export function bindSpanLoudness(spans: Span[], measured: ReadonlyMap<string, number> | undefined): Span[] {
  if (!measured?.size) return spans;
  let changed = false;
  const next = spans.map(span => {
    const effects = withResolvedMeasured(span.effects, measured);
    if (effects === span.effects) return span;
    changed = true;
    return { ...span, effects };
  });
  return changed ? next : spans;
}

/** Return a copy of `master` with resolved `loudnorm` measurements filled in. */
export function bindMasterLoudness(master: readonly LevelEffect[] | undefined, measured: ReadonlyMap<string, number> | undefined) {
  return measured?.size ? withResolvedMeasured(master, measured) : master;
}
