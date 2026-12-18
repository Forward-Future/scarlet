/** Source-anchored time mapping between timeline versions. */
import type { TimeRange } from "./schemaBase.js";
import type { Clip, MediaClip, Timeline, Track } from "./timelineSchema.js";
import { clipEnd, mainFootage, mergeRanges, sourceAt, sourceToTimeline, subtractRanges, timelineDuration } from "./time.js";
import { firstIndex, indexBySource, intervalCandidates } from "./intervals.js";
import { plays } from "./audible.js";
import { sameJson } from "./ids.js";
import { MAX_PICTURE_OFFSET } from "./pictureSync.js";
import { straightenJoinFades } from "./putBack.js";
import { indexOf, isSettled, reading, readingBetween } from "./settled.js";

export const REBASE_EPS = 1e-6;

/**
 * Picture-sync offset (`sourceAt(video) - sourceAt(sound)`) for each silent video clip whose own recording's
 * sound plays beside it on an unmuted audio track (as `pictureSyncOps` leaves it). Sound stays anchored on the
 * timeline while picture slips by `soundLeads`, so normalizing video clips by `source - offset` keeps every time
 * map locked to the dialogue clock across lip-sync edits without losing sharp video cut boundaries at audio
 * crossfades.
 */
export function pictureSyncOffsets(tl: Timeline): ReadonlyMap<MediaClip, number> {
  return indexOf(tl, "picture sync", () => readPictureSync(tl));
}

function readPictureSync(tl: Timeline): Map<MediaClip, number> {
  const soundsByMedia = new Map<string, MediaClip[]>();
  for (const track of tl.tracks) {
    if (track.kind !== "audio" || track.muted) continue;
    for (const clip of track.clips) {
      if (clip.kind !== "media" || !plays(track, clip) || clip.reverse || clip.freezeFrame || clip.speedKeyframes?.length) continue;
      const list = soundsByMedia.get(clip.mediaId);
      if (list) list.push(clip);
      else soundsByMedia.set(clip.mediaId, [clip]);
    }
  }
  const offsets = new Map<MediaClip, number>();
  if (!soundsByMedia.size) return offsets;
  const soundAt = new Map([...soundsByMedia].map(([id, clips]) =>
    [id, intervalCandidates(clips, c => c.timelineIn - REBASE_EPS, c => clipEnd(c) + REBASE_EPS)]));
  for (const track of tl.tracks) {
    if (track.kind !== "video") continue;
    for (const clip of track.clips) {
      if (clip.kind !== "media" || clip.enabled === false || plays(track, clip) || clip.reverse || clip.freezeFrame || clip.speedKeyframes?.length) continue;
      const lookup = soundAt.get(clip.mediaId);
      if (!lookup) continue;
      const start = clip.timelineIn;
      const end = clipEnd(clip);
      const dur = end - start;
      if (!(dur > REBASE_EPS)) continue;
      const mid = (start + end) / 2;
      let bestMid: { abs: number; overlap: number; offset: number } | undefined;
      let bestOverlap: { overlap: number; abs: number; offset: number } | undefined;
      const minOverlap = Math.min(dur * 0.25, 0.25);
      for (const s of lookup(start, end)) {
        if (s.speed !== clip.speed) continue;
        const sEnd = clipEnd(s);
        const overlap = Math.min(end, sEnd) - Math.max(start, s.timelineIn);
        if (overlap <= REBASE_EPS) continue;
        const sample = (Math.max(start, s.timelineIn) + Math.min(end, sEnd)) / 2;
        const offset = sourceAt(clip, sample) - sourceAt(s, sample);
        const abs = Math.abs(offset);
        if (abs > MAX_PICTURE_OFFSET + REBASE_EPS) continue;
        if (s.timelineIn <= mid + REBASE_EPS && sEnd >= mid - REBASE_EPS) {
          if (!bestMid || abs < bestMid.abs - REBASE_EPS || (Math.abs(abs - bestMid.abs) <= REBASE_EPS && overlap > bestMid.overlap)) {
            bestMid = { abs, overlap, offset };
          }
        } else if (overlap > minOverlap) {
          if (!bestOverlap || overlap > bestOverlap.overlap + REBASE_EPS || (Math.abs(overlap - bestOverlap.overlap) <= REBASE_EPS && abs < bestOverlap.abs)) {
            bestOverlap = { overlap, abs, offset };
          }
        }
      }
      const picked = bestMid ?? bestOverlap;
      if (picked && picked.abs > REBASE_EPS) offsets.set(clip, picked.offset);
    }
  }
  return offsets;
}

export const roundedTime = (t: number) => Math.round(t / REBASE_EPS);

// Mapping through different sequences of cuts can put the same source time a few
// ulps either side of a half frame. Use a stable tie only when comparing edits.
export function sameFrame(a: number, b: number, fps: number) {
  return Math.abs(a - b) <= 1e-9 || Math.round(a * fps + 1e-7) === Math.round(b * fps + 1e-7);
}

type Kind = "video" | "audio";
interface Placed {
  track: Track;
  clip: MediaClip;
}

function mediaOn(tl: Timeline, kind: Kind): Placed[] {
  const out: Placed[] = [];
  for (const track of tl.tracks) {
    if (track.kind !== kind) continue;
    for (const clip of track.clips) if (clip.kind === "media" && clip.enabled !== false) out.push({ track, clip });
  }
  return out;
}

/** Same timeline content (ignores version bookkeeping). */
export function sameContent(a: Timeline, b: Timeline): boolean {
  if (a === b) return true;
  const content = ({ version, parent, createdAt, name, ...rest }: Timeline) => rest;
  return sameJson(content(a), content(b));
}

export function sameTracks(a: Timeline, b: Timeline): boolean {
  if (a.tracks === b.tracks) return true;
  if (a.tracks.length !== b.tracks.length || a.tracks.some((track, i) => track.clips.length !== b.tracks[i]!.clips.length)) return false;
  return sameJson(a.tracks, b.tracks);
}

export type TimeMap = (t: number, side?: "left" | "right") => number | null;

/**
 * Translate a time on timeline `a` to the same footage moment on timeline `b`.
 * Returns null when that moment was cut from `b`. `side` picks the clip ending
 * at `t` ("left") or starting at `t` ("right") when `t` is a cut point.
 */
export function makeTimeMap(a: Timeline, b: Timeline, fps = 30): TimeMap {
  return sameTracks(a, b) ? (t) => t : sourceTimeMap(a, b, fps);
}

function isActiveClip(track: Track, clip: Clip): boolean {
  if (clip.enabled === false) return false;
  if (track.kind === "audio") return !track.muted;
  if (!track.hidden) return true;
  return clip.kind === "media" && !track.muted && clip.volume > 0;
}

function activeDuration(tl: Timeline): number {
  let max = 0;
  let any = false;
  for (const track of tl.tracks) {
    for (const clip of track.clips) {
      if (!isActiveClip(track, clip)) continue;
      any = true;
      const end = clipEnd(clip);
      if (end > max) max = end;
    }
  }
  return any ? max : timelineDuration(tl);
}

function activeMedia(tl: Timeline): Placed[] {
  const active: Placed[] = [];
  const all: Placed[] = [];
  for (const track of tl.tracks) {
    if (track.kind !== "video" && track.kind !== "audio") continue;
    for (const clip of track.clips) {
      if (clip.kind !== "media" || clip.enabled === false) continue;
      all.push({ track, clip });
      if (isActiveClip(track, clip)) active.push({ track, clip });
    }
  }
  return active.length ? active : all;
}

/**
 * Stretches of `before` (in `before`'s clock) whose visible/audible footage is no longer played anywhere in `after`
 * (plus any pure-silence gaps in `before` within its active duration). Straightens join audio crossfades first so
 * crossfade overhangs trimmed when a clip moves never register as removed footage.
 */
export function unplayedRanges(before: Timeline, after: Timeline, fps = 30): TimeRange[] {
  if (!isSettled(before) || !isSettled(after)) return readUnplayed(before, after, fps);
  // A history asks what each version played that the working cut doesn't, several times over. Keep the last answer.
  const last = reading(before, `unplayed ${fps}`, (): { in?: string; ranges: TimeRange[] } => ({ ranges: [] }));
  if (last.in !== after.version) {
    last.ranges = readUnplayed(before, after, fps);
    last.in = after.version;
  }
  return last.ranges.map(range => ({ ...range }));
}

/** What a version plays with the fades at its joins straightened, and how far. */
function straightened(tl: Timeline, fps: number) {
  return indexOf(tl, `straightened ${fps}`, () => {
    const straight: Timeline = { ...tl, tracks: straightenJoinFades(tl, fps) };
    return { placed: activeMedia(straight), end: activeDuration(straight), sync: pictureSyncOffsets(straight) };
  });
}

/** The footage a version plays, found by its moment in its recording. */
function straightFootage(tl: Timeline, fps: number) {
  return indexOf(tl, `straight footage ${fps}`, () => {
    const { placed, sync } = straightened(tl, fps);
    const synced = (x: Placed) => {
      const off = x.track.kind === "video" ? (sync.get(x.clip) ?? 0) : 0;
      return off ? { mediaId: x.clip.mediaId, sourceIn: x.clip.sourceIn - off, sourceOut: x.clip.sourceOut - off } : x.clip;
    };
    const freezes = new Map<string, Placed[]>();
    for (const item of placed) {
      if (!item.clip.freezeFrame) continue;
      const key = `${item.track.kind}:${item.clip.mediaId}`;
      const list = freezes.get(key);
      if (list) list.push(item);
      else freezes.set(key, [item]);
    }
    return {
      sync, freezes,
      video: indexBySource(placed.filter(x => x.track.kind === "video"), synced, 0.5 / fps),
      audio: indexBySource(placed.filter(x => x.track.kind === "audio" || (x.track.kind === "video" && !x.track.muted && x.clip.volume > 0)), synced, 0.5 / fps),
    };
  });
}

function readUnplayed(before: Timeline, after: Timeline, fps: number): TimeRange[] {
  if (sameTracks(before, after)) return [];
  const halfFrame = 0.5 / fps;
  const { placed: beforePlaced, end: beforeEnd, sync: syncBefore } = straightened(before, fps);
  if (beforeEnd <= REBASE_EPS) return [];
  const { video: afterVideo, audio: afterAudio, freezes: afterFreezes, sync: syncAfter } = straightFootage(after, fps);
  const beforeSourceById = new Map<string, TimeRange>();
  for (const { track, clip } of beforePlaced) {
    const off = track.kind === "video" ? (syncBefore.get(clip) ?? 0) : 0;
    beforeSourceById.set(`${track.kind}:${clip.id}`, { start: clip.sourceIn - off, end: clip.sourceOut - off });
  }
  const mediaSpans: TimeRange[] = [];
  const unplayed: TimeRange[] = [];
  for (const { track, clip: x } of beforePlaced) {
    const xStart = x.timelineIn;
    const xEnd = clipEnd(x);
    if (xEnd - xStart <= REBASE_EPS) continue;
    mediaSpans.push({ start: xStart, end: xEnd });
    const covered: TimeRange[] = [];
    if (x.freezeFrame) {
      const matches = afterFreezes.get(`${track.kind}:${x.mediaId}`) ?? [];
      if (matches.some(y => (y.clip.id === x.id || !beforeSourceById.has(`${track.kind}:${y.clip.id}`)) && sameFrame(x.sourceIn, y.clip.sourceIn, fps))) {
        covered.push({ start: xStart, end: xEnd });
      }
    } else {
      const isVideo = track.kind === "video";
      const offX = isVideo ? (syncBefore.get(x) ?? 0) : 0;
      const xIn = x.sourceIn - offX;
      const xOut = x.sourceOut - offX;
      const lookup = (isVideo ? afterVideo : afterAudio).get(x.mediaId);
      for (const y of lookup?.(xIn, xOut) ?? []) {
        if (y.clip.freezeFrame) continue;
        const offY = y.track.kind === "video" ? (syncAfter.get(y.clip) ?? 0) : 0;
        const yIn = y.clip.sourceIn - offY;
        const yOut = y.clip.sourceOut - offY;
        // A surviving clip in `before` with the same ID claims its own source range; only the remainder of `y`
        // (e.g. when `before` split `y` into `y` + `y_r`) can account for a different clip `x`.
        const claimed = y.clip.id !== x.id ? beforeSourceById.get(`${track.kind}:${y.clip.id}`) : undefined;
        const available = claimed ? subtractRanges([{ start: yIn, end: yOut }], [claimed]) : [{ start: yIn, end: yOut }];
        for (const piece of available) {
          const lo = Math.max(xIn, piece.start);
          const hi = Math.min(xOut, piece.end);
          if (hi - lo <= REBASE_EPS) continue;
          const a = sourceToTimeline(x, Math.min(Math.max(lo + offX, x.sourceIn), x.sourceOut));
          const b = sourceToTimeline(x, Math.min(Math.max(hi + offX, x.sourceIn), x.sourceOut));
          const s = Math.min(a, b);
          const e = Math.max(a, b);
          if (e - s > REBASE_EPS) covered.push({ start: s, end: e });
        }
      }
    }
    const missing = covered.length
      ? subtractRanges([{ start: xStart, end: xEnd }], mergeRanges(covered, halfFrame))
      : [{ start: xStart, end: xEnd }];
    for (const r of missing) {
      if (r.end - r.start > halfFrame) unplayed.push(r);
    }
  }
  const gaps = mediaSpans.length
    ? subtractRanges([{ start: 0, end: beforeEnd }], mergeRanges(mediaSpans, halfFrame))
    : [{ start: 0, end: beforeEnd }];
  for (const g of gaps) {
    if (g.end - g.start > halfFrame) unplayed.push(g);
  }
  return mergeRanges(unplayed, halfFrame);
}

/**
 * What an earlier version, `was`, plays between the two shots that meet at `join` on `head`: each stretch of `footage`, a
 * passage of `original`, with where it starts on `was` (`from`). Only between them, since an opening can play the same words
 * as the passage a cut took out. `other` says that something `original` doesn't play was between them too.
 */
export function playedAtJoin(head: Timeline, join: number, was: Timeline, original: Timeline, footage: TimeRange, fps = 30):
  { stretches: Array<TimeRange & { from: number }>; other: boolean } {
  const halfFrame = 0.5 / fps;
  const straight = (tl: Timeline): Timeline => ({ ...tl, tracks: straightenJoinFades(tl, fps) });
  const meets = (t: number) => Math.abs(t - join) <= halfFrame;
  // The shots at the join and the tracks they are on: a screen recording can play straight through it.
  const beside = { ...head, tracks: straightenJoinFades(head, fps).map(track => ({ ...track,
    clips: track.clips.filter(c => c.kind === "media" && (meets(c.timelineIn) || meets(clipEnd(c)))) })).filter(track => track.clips.length) };
  const shots = beside.tracks.flatMap(track => track.clips), on = new Set(beside.tracks.map(track => track.id));
  const ends = shots.map(clipEnd).filter(meets), starts = shots.map(c => c.timelineIn).filter(meets);
  const earlier = straight(was), total = timelineDuration(earlier), there = makeTimeMap(beside, earlier, fps);
  const before = ends.length ? there(Math.min(...ends, ...starts), "left") : 0;
  const after = starts.length ? there(Math.max(...ends, ...starts), "right") : total;
  // Where one of them came in later, what was between them can be anywhere.
  const known = before !== null && after !== null && after > before - halfFrame;
  const [first, last] = known ? [before, after] : [0, total];
  const stretches: Array<TimeRange & { from: number }> = [];
  let other = false;
  if (last - first <= halfFrame) return { stretches, other };
  const same = { ...earlier, tracks: earlier.tracks.filter(track => on.has(track.id)) }, whole = straight(original);
  const back = makeTimeMap(same, whole, fps);
  const recorded = (tl: Timeline, t: number) =>
    tl.tracks.some(track => track.clips.some(c => c.kind === "media" && c.enabled !== false && c.timelineIn < t && clipEnd(c) > t));
  const inside = same.tracks.flatMap(track => track.clips.flatMap(c => c.kind === "media" ? [c.timelineIn, clipEnd(c)] : []))
    .filter(t => t > first && t < last);
  const edges = [first, ...inside.sort((a, b) => a - b), last];
  for (const [i, edge] of edges.slice(0, -1).entries()) {
    const length = edges[i + 1]! - edge;
    if (length <= halfFrame) continue;
    const a = back(edge, "right"), b = back(edge + length, "left");
    // A map runs straight on over a stretch with no recording in it, such as a plain colour put in since.
    if (a === null || b === null || Math.abs(b - a - length) > 1 / fps || recorded(same, edge + length / 2) !== recorded(whole, a + length / 2)) {
      other ||= known;
      continue;
    }
    const start = Math.max(a, footage.start), end = Math.min(b, footage.end), from = edge + start - a, prior = stretches.at(-1);
    if (end - start <= halfFrame) continue;
    if (prior && Math.abs(prior.end - start) <= halfFrame && Math.abs(prior.from + start - prior.start - from) <= halfFrame) prior.end = end;
    else stretches.push({ start, end, from });
  }
  return { stretches, other };
}

/**
 * Each stretch of `before` that `after` no longer plays, in `before`'s clock, with the time on `after` where its two
 * sides now join. It reads the two versions alone, for a change that saved the video and not the steps that made it.
 * Read the other way round, it is the footage `after` put back.
 */
export function removedJoins(before: Timeline, after: Timeline, fps = 30): Array<{ at: number; removed: TimeRange }> {
  return readingBetween(before, after, `removed ${fps}`, () => readRemovedJoins(before, after, fps))
    .map(({ at, removed }) => ({ at, removed: { ...removed } }));
}

function readRemovedJoins(before: Timeline, after: Timeline, fps: number): Array<{ at: number; removed: TimeRange }> {
  if (sameTracks(before, after)) return [];
  const back = sourceTimeMap(after, before, fps);
  const beforeEnd = activeDuration(before);
  const afterEnd = activeDuration(after);
  const edges = [0, afterEnd];
  for (const { clip } of activeMedia(after)) edges.push(clip.timelineIn, clipEnd(clip));
  edges.sort((a, b) => a - b);
  const candidates: Array<{ at: number; start: number; end: number }> = [];
  let last = -Infinity;
  for (const at of edges) {
    if (at <= last + REBASE_EPS) continue;
    last = at;
    // Nothing plays before the start or after the end, so a trim there runs to the edge of the earlier version.
    const start = at <= REBASE_EPS ? 0 : back(at, "left");
    const end = at >= afterEnd - REBASE_EPS ? beforeEnd : back(at, "right");
    if (start !== null && end !== null && end - start > 0.5 / fps) candidates.push({ at, start, end });
  }
  if (!candidates.length) return [];
  const unplayed = unplayedRanges(before, after, fps);
  if (!unplayed.length) return [];
  const frame = 1 / fps;
  const joins: Array<{ at: number; removed: TimeRange }> = [];
  for (const { at, start, end } of candidates) {
    for (const gap of unplayed) {
      if (gap.end <= start + REBASE_EPS) continue;
      if (gap.start >= end - REBASE_EPS) break;
      const from = Math.max(start, gap.start);
      const to = Math.min(end, gap.end);
      if (to - from <= 0.5 / fps) continue;
      // Only removals anchored to an edge of this join belong to this join; a cut buried inside a
      // reordered block that still plays on both sides belongs to its own join elsewhere on `after`.
      if (from > start + frame && to < end - frame) continue;
      // A single cut sitting beside a moved clip can border both the clip's new edge and its old edge.
      if (joins.some(prev => Math.abs(prev.removed.start - from) <= frame && Math.abs(prev.removed.end - to) <= frame)) continue;
      joins.push({ at, removed: { start: from, end: to } });
    }
  }
  return joins;
}

/**
 * Each stretch of `after`'s main picture that `before` never played, with the stretch of `before` it took the place of:
 * what `before` played between the same two neighbours, which both versions play. A take swapped for a later one is
 * one, though `removedJoins` reads nothing or a sliver there, since neither side of the new take is in `before`.
 * Footage put back where `before` joined its neighbours took the place of nothing, and isn't one. Each stretch is in
 * its own version's clock.
 */
export function replacedStretches(before: Timeline, after: Timeline, fps = 30): Array<{ after: TimeRange; before: TimeRange }> {
  return readingBetween(before, after, `replaced ${fps}`, () => readReplacedStretches(before, after, fps))
    .map(({ after, before }) => ({ after: { ...after }, before: { ...before } }));
}

function readReplacedStretches(before: Timeline, after: Timeline, fps: number): Array<{ after: TimeRange; before: TimeRange }> {
  if (sameTracks(before, after)) return [];
  const main = mainFootage(after), was = mainFootage(before);
  if (!main || !was) return [];
  const halfFrame = 0.5 / fps;
  const played = indexBySource(was.clips.filter((c): c is MediaClip => c.kind === "media" && c.enabled !== false), c => c, halfFrame);
  const fresh: TimeRange[] = [];
  for (const clip of main.clips) {
    if (clip.kind !== "media" || clip.enabled === false || clip.freezeFrame) continue;
    let pieces: TimeRange[] = [{ start: clip.sourceIn, end: clip.sourceOut }];
    for (const prior of played.get(clip.mediaId)?.(clip.sourceIn, clip.sourceOut) ?? []) {
      const start = prior.sourceIn - halfFrame, end = prior.sourceOut + halfFrame;
      pieces = pieces.flatMap(p => end <= p.start || start >= p.end ? [p]
        : [{ start: p.start, end: start }, { start: end, end: p.end }].filter(q => q.end - q.start > halfFrame));
      if (!pieces.length) break;
    }
    for (const p of pieces) {
      const a = sourceToTimeline(clip, p.start), b = sourceToTimeline(clip, p.end);
      fresh.push({ start: Math.min(a, b), end: Math.max(a, b) });
    }
  }
  if (!fresh.length) return [];
  const back = sourceTimeMap(after, before, fps);
  const total = timelineDuration(after), beforeTotal = timelineDuration(before);
  return mergeRanges(fresh, halfFrame).flatMap(range => {
    if (range.end - range.start < 1 / fps) return [];
    const start = range.start <= halfFrame ? 0 : back(range.start, "left");
    const end = range.end >= total - halfFrame ? beforeTotal : back(range.end, "right");
    return start !== null && end !== null && end - start > halfFrame ? [{ after: range, before: { start, end } }] : [];
  });
}

/** The clip that plays at a time, on the picture (0) or the sound (1), and the moment of its footage there. */
interface Playing { k: number; x: Placed; s: number }
type Edges = [before: number | undefined, after: number | undefined] | undefined;
type Side = "left" | "right";
const KINDS: Kind[] = ["video", "audio"];

/** Every clip a version plays, by when. */
function indexPlayed(a: Timeline) {
  const clips = KINDS.map(k => mediaOn(a, k));
  const all = [...clips[0]!, ...clips[1]!];
  return {
    sync: pictureSyncOffsets(a),
    at: clips.map(list => intervalCandidates(list, x => x.clip.timelineIn - REBASE_EPS, x => clipEnd(x.clip) + REBASE_EPS)),
    own: clips.map(list => new Map(list.map(x => [x.clip.id, x.clip]))),
    starts: all.map(x => x.clip.timelineIn).sort((x, y) => x - y),
    ends: all.map(x => clipEnd(x.clip)).sort((x, y) => x - y),
  };
}

/**
 * What a version plays at a time of its own, and the nearest clip edges to a time it plays nothing at. An edit asks
 * after the same few times of its version on each new cut, so a settled version keeps the answers.
 */
function playedFrom(a: Timeline) {
  let built: ReturnType<typeof indexPlayed> | undefined;
  const index = () => built ??= indexOf(a, "played", () => indexPlayed(a));
  const known = isSettled(a) ? reading(a, "played", () => ({ left: new Map<number, Playing[]>(), right: new Map<number, Playing[]>(), edges: new Map<number, Edges>() })) : undefined;
  const once = <T>(kept: Map<number, T> | undefined, t: number, read: () => T): T => {
    const answer = kept?.get(t);
    if (answer) return answer;
    const found = read();
    if (kept && kept.size < 256) kept.set(t, found);
    return found;
  };
  return {
    at: (t: number, side: Side) => once(known?.[side], t, () => {
      const { sync, at } = index();
      const playing: Playing[] = [];
      for (let k = 0; k < KINDS.length; k++) for (const x of at[k]!(t)) {
        const s = x.clip.timelineIn;
        const e = clipEnd(x.clip);
        const inside = side === "left" ? t > s + REBASE_EPS && t <= e + REBASE_EPS : t >= s - REBASE_EPS && t < e - REBASE_EPS;
        if (inside) playing.push({ k, x, s: sourceAt(x.clip, Math.min(t, e)) - (k === 0 ? sync.get(x.clip) ?? 0 : 0) });
      }
      return playing;
    }),
    /** The footage a clip plays, by its name, on the clock of its sound. */
    footage: (k: number, id: string) => {
      const { sync, own } = index();
      const clip = own[k]!.get(id);
      const off = clip && k === 0 ? sync.get(clip) ?? 0 : 0;
      return clip && { mediaId: clip.mediaId, start: clip.sourceIn - off, end: clip.sourceOut - off };
    },
    /** The last clip end by `t`, and the next clip start from it. */
    around: (t: number) => once(known?.edges, t, (): Edges => {
      const { starts, ends } = index();
      return !ends.length ? undefined : [ends[firstIndex(ends, end => end > t + REBASE_EPS) - 1], starts[firstIndex(starts, start => start >= t - REBASE_EPS)]];
    }),
  };
}

/** Where a version plays each moment of its footage. */
function playedAt(b: Timeline, fps: number) {
  return indexOf(b, `footage ${fps}`, () => {
    const sync = pictureSyncOffsets(b);
    const synced = (clip: MediaClip) => {
      const off = sync.get(clip);
      return off ? { mediaId: clip.mediaId, sourceIn: clip.sourceIn - off, sourceOut: clip.sourceOut - off } : clip;
    };
    return { sync, clips: KINDS.map((k, i) => indexBySource(mediaOn(b, k), x => i === 0 ? synced(x.clip) : x.clip, 0.5 / fps)) };
  });
}

export function sourceTimeMap(a: Timeline, b: Timeline, fps: number): TimeMap {
  const halfFrame = 0.5 / fps;
  const from = playedFrom(a);
  const { sync: syncB, clips: toClips } = playedAt(b, fps);
  /** Whether a clip both versions have played this footage on `a` itself: a shot or a sound used twice isn't where its other use went. */
  const claimed = (k: number, x: MediaClip, y: MediaClip, s: number) => {
    const was = y.id === x.id ? undefined : from.footage(k, y.id);
    return was?.mediaId === y.mediaId && s > was.start && s < was.end;
  };

  const find = ({ k, x, s }: Playing, t: number, side: Side): number | null => {
    let best: { score: number[]; t: number } | null = null;
    for (const y of toClips[k]!.get(x.clip.mediaId)?.(s) ?? []) {
      // A hold plays one source frame for its entire length. Its sourceOut encodes
      // duration, not later footage. Only the same hold can carry an elapsed offset.
      if (x.clip.freezeFrame || y.clip.freezeFrame) {
        if (!x.clip.freezeFrame || !y.clip.freezeFrame || x.clip.id !== y.clip.id || !sameFrame(x.clip.sourceIn, y.clip.sourceIn, fps)) continue;
        const at = y.clip.timelineIn + (t - x.clip.timelineIn);
        const end = clipEnd(y.clip);
        if (side === "right" ? at < end - REBASE_EPS : at <= end + REBASE_EPS)
          return Math.min(end, Math.max(y.clip.timelineIn, at));
        continue;
      }
      const off = k === 0 ? (syncB.get(y.clip) ?? 0) : 0;
      const yIn = y.clip.sourceIn - off;
      const yOut = y.clip.sourceOut - off;
      if (s < yIn - halfFrame || s > yOut + halfFrame) continue;
      // A split can put the two sides of the same source frame on opposite
      // sides of a gap. Only a fragment containing the requested side counts.
      // On a reversed shot the footage to the right runs toward earlier source times.
      const towardLaterSource = x.clip.reverse ? side === "left" : side === "right";
      if (towardLaterSource ? s >= yOut - REBASE_EPS : s <= yIn + REBASE_EPS) continue;
      // Both at the moment itself and half a frame to that side: edges can be that far off, and between frames the next
      // piece can be that close.
      const to = towardLaterSource ? 1 : -1;
      if (claimed(k, x.clip, y.clip, s + to * REBASE_EPS) && claimed(k, x.clip, y.clip, s + to * halfFrame)) continue;
      const at = sourceToTimeline(y.clip, Math.min(Math.max(s + off, y.clip.sourceIn), y.clip.sourceOut));
      const inside = s > yIn + REBASE_EPS && s < yOut - REBASE_EPS ? 0 : 1;
      const score = [y.clip.id === x.clip.id ? 0 : 1, y.track.id === x.track.id ? 0 : 1, inside, Math.abs(at - t)];
      if (!best || compare(score, best.score) < 0) best = { score, t: at };
    }
    return best ? best.t : null;
  };

  const locate = (t: number, side: Side): { covered: boolean; value: number | null } => {
    const playing = from.at(t, side);
    for (const clip of playing) {
      const value = find(clip, t, side);
      if (value !== null) return { covered: true, value };
    }
    return { covered: playing.length > 0, value: null };
  };

  const map: TimeMap = (t, side) => {
    const sides: Side[] = side ? [side] : ["right", "left"];
    let covered = false;
    for (const sd of sides) {
      const r = locate(t, sd);
      if (r.value !== null) return r.value;
      covered ||= r.covered;
    }
    if (covered) return null;
    // In a gap: anchor on the nearest clip edge before t, else after it.
    const edges = from.around(t);
    if (!edges) return t;
    if (Number.isNaN(t)) return null;
    const [prevEnd, nextStart] = edges;
    if (prevEnd !== undefined) {
      const m = locate(prevEnd, "left").value;
      if (m !== null) return m + (t - prevEnd);
    }
    if (nextStart !== undefined) {
      const m = locate(nextStart, "right").value;
      if (m !== null) return Math.max(0, m - (nextStart - t));
    }
    return null;
  };
  return map;
}

function compare(a: number[], b: number[]): number {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i]! - b[i]!;
  return 0;
}
