/** Source-anchored time mapping between timeline versions. */
import type { TimeRange } from "./schemaBase.js";
import type { Clip, MediaClip, Timeline, Track } from "./timelineSchema.js";
import { clipEnd, mainFootage, mergeRanges, sourceAt, sourceToTimeline, subtractRanges, timelineDuration } from "./time.js";
import { firstIndex, indexBySource, intervalCandidates } from "./intervals.js";
import { plays } from "./audible.js";
import { sameJson } from "./ids.js";
import { MAX_PICTURE_OFFSET } from "./pictureSync.js";
import { straightenJoinFades } from "./putBack.js";

export const REBASE_EPS = 1e-6;

/**
 * Picture-sync offset (`sourceAt(video) - sourceAt(sound)`) for each silent video clip whose own recording's
 * sound plays beside it on an unmuted audio track (as `pictureSyncOps` leaves it). Sound stays anchored on the
 * timeline while picture slips by `soundLeads`, so normalizing video clips by `source - offset` keeps every time
 * map locked to the dialogue clock across lip-sync edits without losing sharp video cut boundaries at audio
 * crossfades.
 */
export function pictureSyncOffsets(tl: Timeline): Map<MediaClip, number> {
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
  if (sameTracks(before, after)) return [];
  const halfFrame = 0.5 / fps;
  const beforeStraight: Timeline = { ...before, tracks: straightenJoinFades(before, fps) };
  const afterStraight: Timeline = { ...after, tracks: straightenJoinFades(after, fps) };
  const beforeEnd = activeDuration(beforeStraight);
  if (beforeEnd <= REBASE_EPS) return [];
  const syncBefore = pictureSyncOffsets(beforeStraight);
  const syncAfter = pictureSyncOffsets(afterStraight);
  const syncedSource = (clip: MediaClip, isVideo: boolean, sync: ReadonlyMap<MediaClip, number>) => {
    const off = isVideo ? (sync.get(clip) ?? 0) : 0;
    return off ? { mediaId: clip.mediaId, sourceIn: clip.sourceIn - off, sourceOut: clip.sourceOut - off } : clip;
  };
  const afterPlaced = activeMedia(afterStraight);
  const afterVideo = indexBySource(
    afterPlaced.filter(x => x.track.kind === "video"),
    x => syncedSource(x.clip, true, syncAfter),
    halfFrame,
  );
  const afterAudio = indexBySource(
    afterPlaced.filter(x => x.track.kind === "audio" || (x.track.kind === "video" && !x.track.muted && x.clip.volume > 0)),
    x => syncedSource(x.clip, x.track.kind === "video", syncAfter),
    halfFrame,
  );
  const afterFreezes = new Map<string, Placed[]>();
  for (const item of afterPlaced) {
    if (!item.clip.freezeFrame) continue;
    const key = `${item.track.kind}:${item.clip.mediaId}`;
    const list = afterFreezes.get(key);
    if (list) list.push(item);
    else afterFreezes.set(key, [item]);
  }
  const beforePlaced = activeMedia(beforeStraight);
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
 * Each stretch of `before` that `after` no longer plays, in `before`'s clock, with the time on `after` where its two
 * sides now join. It reads the two versions alone, for a change that saved the video and not the steps that made it.
 * Read the other way round, it is the footage `after` put back.
 */
export function removedJoins(before: Timeline, after: Timeline, fps = 30): Array<{ at: number; removed: TimeRange }> {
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

export function sourceTimeMap(a: Timeline, b: Timeline, fps: number): TimeMap {
  const halfFrame = 0.5 / fps;
  const kinds: Kind[] = ["video", "audio"];
  const syncA = pictureSyncOffsets(a);
  const syncB = pictureSyncOffsets(b);
  const syncedSource = (clip: MediaClip, sync: ReadonlyMap<MediaClip, number>) => {
    const off = sync.get(clip);
    return off ? { mediaId: clip.mediaId, sourceIn: clip.sourceIn - off, sourceOut: clip.sourceOut - off } : clip;
  };
  const fromClips = kinds.map((k) => mediaOn(a, k));
  const fromAt = fromClips.map(clips => intervalCandidates(clips, x => x.clip.timelineIn - REBASE_EPS, x => clipEnd(x.clip) + REBASE_EPS));
  const toClips = kinds.map((k, idx) => indexBySource(mediaOn(b, k), x => idx === 0 ? syncedSource(x.clip, syncB) : x.clip, halfFrame));
  const allFrom = [...fromClips[0]!, ...fromClips[1]!];
  const starts = allFrom.map(x => x.clip.timelineIn).sort((a, b) => a - b);
  const ends = allFrom.map(x => clipEnd(x.clip)).sort((a, b) => a - b);

  const find = (k: number, x: Placed, s: number, t: number, side: "left" | "right"): number | null => {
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
      const at = sourceToTimeline(y.clip, Math.min(Math.max(s + off, y.clip.sourceIn), y.clip.sourceOut));
      const inside = s > yIn + REBASE_EPS && s < yOut - REBASE_EPS ? 0 : 1;
      const score = [y.clip.id === x.clip.id ? 0 : 1, y.track.id === x.track.id ? 0 : 1, inside, Math.abs(at - t)];
      if (!best || compare(score, best.score) < 0) best = { score, t: at };
    }
    return best ? best.t : null;
  };

  const locate = (t: number, side: "left" | "right"): { covered: boolean; value: number | null } => {
    let covered = false;
    for (let k = 0; k < kinds.length; k++) {
      for (const x of fromAt[k]!(t)) {
        const s = x.clip.timelineIn;
        const e = clipEnd(x.clip);
        const inside = side === "left" ? t > s + REBASE_EPS && t <= e + REBASE_EPS : t >= s - REBASE_EPS && t < e - REBASE_EPS;
        if (!inside) continue;
        covered = true;
        const off = k === 0 ? (syncA.get(x.clip) ?? 0) : 0;
        const found = find(k, x, sourceAt(x.clip, Math.min(t, e)) - off, t, side);
        if (found !== null) return { covered, value: found };
      }
    }
    return { covered, value: null };
  };

  const map: TimeMap = (t, side) => {
    const sides: Array<"left" | "right"> = side ? [side] : ["right", "left"];
    let covered = false;
    for (const sd of sides) {
      const r = locate(t, sd);
      if (r.value !== null) return r.value;
      covered ||= r.covered;
    }
    if (covered) return null;
    // In a gap: anchor on the nearest clip edge before t, else after it.
    if (!ends.length) return t;
    if (Number.isNaN(t)) return null;
    const prevEnd = ends[firstIndex(ends, end => end > t + REBASE_EPS) - 1];
    if (prevEnd !== undefined) {
      const m = locate(prevEnd, "left").value;
      if (m !== null) return m + (t - prevEnd);
    }
    const nextStart = starts[firstIndex(starts, start => start >= t - REBASE_EPS)];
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
