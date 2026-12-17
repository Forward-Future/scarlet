/**
 * Whether what the speaker reads aloud is on the finished picture while they read it, and how tall it is there.
 *
 * Two passes each left passages read off the screen with nothing of them in view, or too small to follow on a phone,
 * and neither was told: what was measured followed the screen recording alone, not the stills and drawn pages that take
 * its place (2026-12-15). So the finished frames themselves are read, with the reader that reads a recording's screen,
 * and the words said at that moment are looked for in them: the same figure whatever shows the words.
 */
import { clipEnd, sourceAt, type MediaAsset, type MediaClip, type Timeline } from "@scarlet/timeline";
import { captionSourceClips, round2 } from "./analysis.js";
import { readAloud, type PictureLine } from "./read-aloud.js";
import { readingsAt, type ScreenLine } from "./screen-reading.js";
import type { TimelineWord } from "./timeline-perception.js";

/** A passage read aloud off a recording's screen, with the moments of it to look at. */
export interface Passage { from: number; to: number; said: string; mediaId: string; source: [number, number]; looks: number[]; page?: string }
/** How a passage plays on the finished picture. */
export interface PassageShown {
  from: number; to: number; said: string; mediaId: string; source: [number, number];
  /** The web address it was read at, where the recording shows one. */
  page?: string;
  /** Percent of the moments looked at with the words being said on the picture. */
  shown: number;
  /** Seconds of it with those words nowhere on the picture. */
  missing?: Array<[number, number]>;
  /** The height of the lines being read on the picture, in percent of the video's: the smallest seen. */
  tall?: number;
}

/** A reading runs on: fewer words in a row than this are a phrase the page happens to hold, as in talk about it. */
const LEAST_RUN = 5, MIN_SECONDS = 1.2;
/** Seconds between two looks at a passage, and the most looks at one. */
const APART = 3, MOST_LOOKS = 6;
/** Words around a moment that are looked for: enough to tell a line from the words any page holds. */
const AROUND = 1.6, LEAST_AROUND = 5;

/** Where each recording had got to as the words at a moment of the video were said, on picture or not: as far from the sound's clip as the two play together elsewhere. Without that, where its own clip is. */
export function recordingPlaces(tl: Timeline, mediaIds: readonly string[], spoken: ReadonlySet<string>): Map<string, (t: number) => number | undefined> {
  const media = (c: { kind: string; enabled?: boolean }): c is MediaClip => c.kind === "media" && c.enabled !== false;
  const heard = captionSourceClips(tl, id => spoken.has(id));
  const at = (clips: readonly MediaClip[], t: number) => clips.find(c => t >= c.timelineIn - 1e-6 && t < clipEnd(c));
  return new Map(mediaIds.map(id => {
    const clips = tl.tracks.flatMap(track => track.clips).filter(media).filter(c => c.mediaId === id);
    // Seconds each distance between the two is played with: the one they are synced at plays longest.
    const apart = new Map<string, { offset: number; seconds: number }>();
    for (const clip of clips) for (const voice of heard) {
      const from = Math.max(clip.timelineIn, voice.timelineIn), to = Math.min(clipEnd(clip), clipEnd(voice));
      if (to - from < 0.1 || voice.mediaId === id) continue;
      const offset = sourceAt(clip, from) - sourceAt(voice, from), key = `${voice.mediaId} ${offset.toFixed(1)}`, was = apart.get(key);
      apart.set(key, { offset: was?.offset ?? offset, seconds: (was?.seconds ?? 0) + to - from });
    }
    const synced = new Map<string, { offset: number; seconds: number }>();
    for (const [key, found] of apart) {
      const voice = key.slice(0, key.lastIndexOf(" "));
      if (found.seconds > (synced.get(voice)?.seconds ?? 0)) synced.set(voice, found);
    }
    return [id, (t: number) => {
      const voice = at(heard, t), sync = voice && synced.get(voice.mediaId);
      if (sync) return sourceAt(voice, t) + sync.offset;
      const own = at(clips, t);
      return own && sourceAt(own, t);
    }];
  }));
}

/**
 * The recordings of a screen a timeline plays (every video whose sound isn't the one heard, or else every one; `mediaId`
 * for one alone), where each had got to at a moment, and the source seconds that play as `words` are said.
 */
export function screensBeside(tl: Timeline, media: readonly MediaAsset[], words: readonly TimelineWord[], mediaId?: string) {
  const spoken = new Set(words.map(w => w.mediaId)), videos = new Map(media.filter(m => m.kind === "video").map(m => [m.id, m]));
  const played = [...new Set(tl.tracks.filter(t => t.kind === "video").flatMap(t => t.clips.flatMap(c => c.kind === "media" && c.enabled !== false && videos.has(c.mediaId) ? [c.mediaId] : [])))];
  const silent = played.filter(id => !spoken.has(id));
  const places = recordingPlaces(tl, mediaId ? played.filter(id => id === mediaId) : silent.length ? silent : played, spoken);
  const sources = [...places].flatMap(([id, at]) => {
    const seconds = words.flatMap(w => { const s = at(w.start); return s !== undefined && s >= 0 ? [s] : []; });
    const end = videos.get(id)?.duration ?? Infinity, from = Math.max(0, Math.min(...seconds) - 1), to = Math.min(end, Math.max(...seconds) + 2);
    return seconds.length && to > from ? [{ id, from, to }] : [];
  });
  return { spoken, places, sources };
}

/** The passages read aloud off these recordings' screens, whether or not the recording is on picture, and when to look at each. */
export function passagesRead(words: readonly TimelineWord[], lines: ReadonlyMap<string, readonly ScreenLine[]>, places: ReadonlyMap<string, (t: number) => number | undefined>): Passage[] {
  return readingsAt(words, lines, t => [...lines.keys()].flatMap(mediaId => {
    const at = places.get(mediaId), here = at?.(t);
    return at && here !== undefined && here >= 0 ? [{ mediaId, source: (x: number) => at(x) ?? here, end: Infinity }] : [];
  })).filter(r => r.longest >= LEAST_RUN && r.to - r.from >= MIN_SECONDS).map(r => {
    const length = r.to - r.from, edge = Math.min(0.4, length / 4), looks = length < 2 ? 1 : Math.min(MOST_LOOKS, Math.max(2, Math.ceil(length / APART) + 1));
    return { from: r.from, to: r.to, said: r.said, mediaId: r.mediaId, source: r.source, ...(r.page && { page: r.page }),
      looks: looks === 1 ? [round2((r.from + r.to) / 2)] : Array.from({ length: looks }, (_, i) => round2(r.from + edge + i * (length - 2 * edge) / (looks - 1))) };
  });
}

/** The words being said about a moment, within the passage. */
function wordsAround(words: readonly TimelineWord[], passage: Passage, t: number) {
  const inside = words.filter(w => w.end > passage.from && w.start < passage.to);
  const middle = (w: TimelineWord) => Math.abs((w.start + w.end) / 2 - t);
  const near = inside.filter(w => middle(w) <= AROUND);
  if (near.length >= LEAST_AROUND) return near;
  const closest = new Set([...inside].sort((a, b) => middle(a) - middle(b)).slice(0, LEAST_AROUND));
  return inside.filter(w => closest.has(w));
}

/** How each passage plays, from the text read off the finished picture at its looks. `aspect` is the video's width over its height. */
export function passagesShown(passages: readonly Passage[], words: readonly TimelineWord[], picture: ReadonlyMap<number, readonly PictureLine[]>, aspect: number): PassageShown[] {
  return passages.flatMap(passage => {
    const looks = passage.looks.filter(t => picture.has(t)).map(t => {
      const lines = picture.get(t)!, reads = readAloud(wordsAround(words, passage, t), lines, aspect);
      const heights = reads.filter(r => r.from - 0.5 <= t && t <= r.to + 0.5).map(r => lines[r.line]!.box[3] - lines[r.line]!.box[1]);
      return { t, shown: reads.length > 0, tall: heights.length ? Math.min(...heights) : undefined };
    });
    if (!looks.length) return [];
    // A moment stands for the time up to halfway to the next look.
    const missing: Array<[number, number]> = [];
    looks.forEach((look, i) => {
      if (look.shown) return;
      const from = i ? (looks[i - 1]!.t + look.t) / 2 : passage.from, to = i < looks.length - 1 ? (look.t + looks[i + 1]!.t) / 2 : passage.to, last = missing.at(-1);
      if (last && Math.abs(last[1] - from) < 1e-6) last[1] = to;
      else missing.push([from, to]);
    });
    const tall = looks.flatMap(l => l.tall ?? []);
    return [{ from: round2(passage.from), to: round2(passage.to), said: passage.said, mediaId: passage.mediaId, source: passage.source, ...(passage.page && { page: passage.page }),
      shown: Math.round(100 * looks.filter(l => l.shown).length / looks.length),
      ...(missing.length && { missing: missing.map(([a, b]) => [round2(a), round2(b)] as [number, number]) }),
      ...(tall.length && { tall: Math.round(Math.min(...tall) * 1000) / 10 }) }];
  });
}
