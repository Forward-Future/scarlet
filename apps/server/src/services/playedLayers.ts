/**
 * What a version plays at each moment, layer by layer: every picture, caption and sound with where its footage is and
 * how it is placed and levelled just then. Two versions compare by what plays, not by how it was saved, so a clip split
 * in two, a sound moved to its own track for a crossfade or a keyframe added elsewhere in a long clip is no difference.
 */
import { effectKind, isAudibleClip } from "@scarlet/render";
import {
  clipRange, eased, firstIndex, intervalCandidates, pictureOrder, sourceAt, stableStringify, timelineDuration, transitionAt, volumeDbAt, clipEnd,
  type Clip, type ColorClip, type Effect, type KeyframeEase, type MediaAsset, type MediaClip, type Timeline, type TimeRange, type Track,
} from "@scarlet/timeline";

export type LibraryMedia = ReadonlyMap<string, MediaAsset>;

/** Where a layer is at one moment. Each value is scaled so `SLIGHT` is about the least anyone could see or hear. */
interface Pose { source: number; values: number[]; transition?: string }

export interface PlayedLayer {
  as: "picture" | "caption" | "sound";
  clip: Clip;
  /** What plays, apart from where it is just then. */
  what: string;
  at(t: number): Pose;
}

export interface LayerReading {
  timeline: Timeline;
  duration: number;
  /** Where anything starts, ends or turns, in order. Between two of these each layer moves smoothly. */
  edges: number[];
  /** The layers playing at a moment, pictures from the bottom up. */
  layers(t: number): PlayedLayer[];
}

/** A stretch of the first version the second plays differently: the layers only the first plays, and only the second. */
export interface LayerDifference extends TimeRange {
  gone: PlayedLayer[];
  added: PlayedLayer[];
}

const SLIGHT = 1e-3;
const SAME_TIME = 1e-4;

/** Where one animated number is `at` seconds into its clip. */
function valueAt<K extends { time: number; ease?: KeyframeEase }>(keys: readonly K[], read: (key: K) => number, at: number): number {
  const next = keys.findIndex(key => key.time > at);
  const a = keys[next < 0 ? keys.length - 1 : Math.max(0, next - 1)]!;
  if (next <= 0) return read(a);
  const b = keys[next]!;
  return read(a) + (read(b) - read(a)) * eased(a.ease, (at - a.time) / (b.time - a.time));
}

const PLACED = { x: 0, y: 0, scale: 1, rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0 };
const MASKED = ["progress", "angle", "centerX", "centerY", "radius", "x", "y", "width", "height", "cornerRadius", "feather"] as const;
const degrees = (prop: string) => prop === "rotation" || prop === "angle" ? 360 : 1;
/** How far a fade has come. A fiftieth of it, since a few hundredths of a fade is nothing anyone notices. */
const fade = (into: number, length: number) => (length > 0 && into < length ? into / length : 1) / 50;

const effectsOf = (clip: Clip, track: Track, sound: boolean): Effect[] =>
  [...clip.kind === "media" ? clip.effects : [], ...track.effects ?? []].filter(e => e.enabled !== false && (effectKind(e.type) === "audio") === sound);

function picture(clip: MediaClip | ColorClip, track: Track, near: (start: number, end: number) => Clip[], library: LibraryMedia): PlayedLayer {
  const { start, end } = clipRange(clip);
  const t = clip.transform, mask = clip.mask;
  const media = clip.kind === "media" ? clip : undefined;
  const keys = [...media?.keyframes ?? []].sort((a, b) => a.time - b.time);
  const placed = keys.filter(k => !k.mask || Object.keys(k.transform ?? {}).length), masked = keys.filter(k => k.mask);
  // A still shows the same picture wherever in it playback is.
  const still = !media || media.freezeFrame || library.get(media.mediaId)?.kind === "image";
  return {
    as: "picture", clip,
    what: stableStringify({ of: media ? media.mediaId : (clip as ColorClip).color, held: media?.freezeFrame && Math.round(media.sourceIn * 1000),
      corners: t?.cornerRadius || 0, flipX: !!t?.flipX, flipY: !!t?.flipY, border: t?.borderWidth ? [t.borderWidth, t.borderColor ?? ""] : 0, shadow: t?.shadow || 0,
      mask: mask ? [mask.shape, mask.invert] : 0, blend: clip.blendMode ?? "normal", effects: effectsOf(clip, track, false) }),
    at(time) {
      const local = time - start;
      const values = (Object.keys(PLACED) as (keyof typeof PLACED)[]).map(prop => {
        const base = t?.[prop] ?? PLACED[prop];
        return (placed.length ? valueAt(placed, k => k.transform?.[prop] ?? base, local) : base) / degrees(prop);
      });
      if (mask) for (const prop of MASKED) {
        const base = mask[prop] ?? -1;
        values.push((masked.length ? valueAt(masked, k => k.mask![prop] ?? base, local) : base) / degrees(prop));
      }
      values.push(clip.opacity ?? 1, fade(local, media?.videoFadeIn ?? 0), fade(end - time, media?.videoFadeOut ?? 0));
      return { source: still ? 0 : sourceAt(media!, time), values, transition: transitionAt(near, clip, time, end) };
    },
  };
}

function sound(clip: MediaClip, track: Track): PlayedLayer {
  const { start, end } = clipRange(clip);
  return {
    as: "sound", clip,
    what: stableStringify({ of: clip.mediaId, stream: clip.audioTrack ?? "", backward: !!clip.reverse, effects: effectsOf(clip, track, true) }),
    at: time => ({ source: sourceAt(clip, time), values: [(20 * Math.log10(clip.volume) + volumeDbAt(clip.volumeKeyframes, time - start)) / 100,
      fade(time - start, clip.audioFadeIn), fade(end - time, clip.audioFadeOut)] }),
  };
}

function caption(clip: Extract<Clip, { kind: "caption" }>, track: Track): PlayedLayer {
  // A cut before the caption leaves a rounding error in its times. The hair makes half a millisecond round the same way with it.
  const local = (t: number) => Math.round((t - clip.timelineIn) * 1000 + 1e-6) / 1000;
  return {
    as: "caption", clip,
    what: stableStringify({ text: clip.text, style: { ...track.captionStyle, ...clip.style }, words: clip.words?.map(w => [w.text, local(w.start), local(w.end)]) }),
    at: time => ({ source: clip.words?.length ? time - clip.timelineIn : 0, values: [] }),
  };
}

export function readLayers(timeline: Timeline, library: LibraryMedia = new Map()): LayerReading {
  const duration = timelineDuration(timeline);
  const tracks = timeline.tracks.map(track => ({ track, near: intervalCandidates(pictureOrder(track.clips), c => c.timelineIn, clipEnd) }));
  const edges = [0, duration];
  for (const { clips } of timeline.tracks) for (const clip of clips) {
    const { start, end } = clipRange(clip);
    edges.push(start, end);
    if (clip.kind !== "media") continue;
    edges.push(start + clip.videoFadeIn, start + clip.audioFadeIn, end - clip.videoFadeOut, end - clip.audioFadeOut);
    if (clip.transitionIn) edges.push(start - clip.transitionIn.duration / 2, start + clip.transitionIn.duration / 2);
    for (const key of [...clip.keyframes ?? [], ...clip.volumeKeyframes ?? [], ...clip.speedKeyframes ?? []]) edges.push(start + key.time);
  }
  edges.sort((a, b) => a - b);
  const read = new Map<Clip, PlayedLayer[]>();
  return {
    timeline, duration, edges,
    layers: t => tracks.flatMap(({ track, near }) => near(t).flatMap(clip => {
      if (clip.enabled === false || t < clip.timelineIn || t >= clipEnd(clip)) return [];
      let layers = read.get(clip);
      if (!layers) {
        layers = clip.kind === "caption" ? (track.kind === "caption" && !track.hidden ? [caption(clip, track)] : [])
          : [...track.kind === "video" && !track.hidden ? [picture(clip, track, near, library)] : [],
            ...!track.muted && track.kind !== "caption" && isAudibleClip(clip, library) ? [sound(clip, track)] : []];
        read.set(clip, layers);
      }
      return layers;
    })),
  };
}

/** Whether both layers play the same recording in step over a difference, whatever either looks or sounds like. */
export function sameFootage(a: PlayedLayer, b: PlayedLayer, { start, end }: TimeRange, shift: number, fps: number): boolean {
  return a.as === b.as && a.clip.kind === "media" && b.clip.kind === "media" && a.clip.mediaId === b.clip.mediaId &&
    [start + (end - start) / 4, end - (end - start) / 4].every(t => Math.abs(a.at(t).source - b.at(t + shift).source) < 0.5 / fps);
}

function playsAlike(a: PlayedLayer, b: PlayedLayer, times: number[], shift: number, fps: number): boolean {
  return a.as === b.as && a.what === b.what && times.every(t => {
    const x = a.at(t), y = b.at(t + shift);
    return Math.abs(x.source - y.source) < 0.5 / fps && x.transition === y.transition && x.values.every((v, i) => Math.abs(v - y.values[i]!) <= SLIGHT);
  });
}

/** What `to` plays `shift` seconds after `t`, from the layer that plays as this one does at `t`: that one first, then all
 * that lies over it. Nothing where it doesn't play. */
export function fromLayer(layer: PlayedLayer, t: number, to: LayerReading, shift: number, fps: number): PlayedLayer[] {
  const playing = to.layers(t + shift), i = playing.findIndex(other => playsAlike(layer, other, [t], shift, fps));
  return i < 0 ? [] : playing.slice(i);
}

/**
 * Where `to` plays something else than `from` does over a stretch, laid `shift` seconds later on its clock. `loose`
 * layers may change place in the stack without that being a difference in the ones around them. `cuts` are further
 * times on `from` to read either side of.
 */
export function* layerDifferences(from: LayerReading, to: LayerReading, stretch: TimeRange, shift: number, fps: number,
  { cuts = [], loose = () => false }: { cuts?: number[]; loose?: (layer: PlayedLayer) => boolean } = {}): Generator<LayerDifference> {
  const within = (edges: number[], by: number) => edges
    .slice(firstIndex(edges, t => t - by > stretch.start), firstIndex(edges, t => t - by >= stretch.end)).map(t => t - by);
  const points = [stretch.start, ...within(from.edges, 0), ...within(to.edges, shift), ...cuts.filter(t => t > stretch.start && t < stretch.end), stretch.end]
    .sort((a, b) => a - b);
  let start = stretch.start;
  for (const end of points) {
    if (end - start < SAME_TIME) continue;
    const middle = (start + end) / 2, inset = Math.min(SAME_TIME, (end - start) / 4);
    const times = [middle, start + inset, end - inset];
    const gone: PlayedLayer[] = [], added = to.layers(middle + shift);
    // Pictures are drawn in order, so one both versions play is still a change where it moved over or under another.
    const order = new Map(added.map((layer, i) => [layer, i]));
    let top = -1;
    for (const layer of from.layers(middle)) {
      const i = added.findIndex(other => playsAlike(layer, other, times, shift, fps));
      const place = i < 0 ? -1 : order.get(added[i]!)!;
      if (i < 0 || (layer.as === "picture" && !loose(layer) && place < top)) { gone.push(layer); continue; }
      if (layer.as === "picture" && !loose(layer)) top = place;
      added.splice(i, 1);
    }
    if (gone.length || added.length) yield { start, end, gone, added };
    start = end;
  }
}
