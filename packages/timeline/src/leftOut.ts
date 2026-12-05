/**
 * Footage a version left out as it was built.
 *
 * A cut is usually made by taking footage out of a version that plays it, and is read from that removal. A version
 * can also be built by placing only the footage to keep: the pieces of a recording, one after another, with whatever
 * came between them never on the timeline at all. Matt's first dialogue pass on a screen and a camera recording was
 * saved that way (2026-11-12): 20 minutes of the recording were left out and the editor was shown one 30 s cut.
 *
 * Wherever two pieces of the same recording meet and the second starts later in the recording than the first ended,
 * the stretch between them was left out. This reads those joins from the version alone, and builds the version that
 * plays them, so a cut made this way has footage to show like any other.
 */
import type { TimeRange } from "./schemaBase.js";
import type { Clip, MediaClip, Timeline } from "./timelineSchema.js";
import { firstIndex, firstIndexBy } from "./intervals.js";
import { shiftClip, splitClip, straightenCrossfades } from "./ops.js";
import { clipEnd, mergeRanges, timelineDuration } from "./time.js";

const EPS = 1e-6;
const EDGE = 1e-3;

/**
 * Which reading of left-out footage a change's joins come from. 2: a join the version before already had on any track
 * is not the change's (2026-11-20). 3: a centered audio crossfade on a join is straightened before reading and opening
 * it, instead of splitting both overlapping clips out of sync (2026-11-22). 4: pieces half a frame apart or less still
 * meet, so a join whose sound is a millisecond off its picture isn't a new one (2026-11-23). 5: footage the
 * version plays elsewhere is not left out, so a first cut that moves a later take to the front leaves out only what it
 * never plays (2026-11-23). 6: moving an existing clip earlier on the timeline does not count the unused stretch before
 * it that the previous version already never played as a new cut (2026-12-01). 7: a track whose existing gap closes does not hide a new cut on another track. Joins from earlier readings are read again.
 */
export const LEFT_OUT_READING = 7;

export interface LeftOut {
  /** `after` with every stretch it left out played where it was left out. */
  original: Timeline;
  /** Each stretch, in `original`'s clock, and where its two sides join on `after`. In timeline order. */
  joins: Array<{ at: number; removed: TimeRange }>;
}

interface Pair { track: number; left: MediaClip; right: MediaClip }
interface Join { at: number; gap: number; tracks: Set<number>; back?: boolean }

const plays = (clip: Clip): clip is MediaClip => clip.kind === "media" && clip.enabled !== false && (clip.speed ?? 1) === 1;
const pairKey = (left: MediaClip, right: MediaClip) => `${left.mediaId}:${left.sourceOut.toFixed(3)}:${right.sourceIn.toFixed(3)}`;

/** The footage of each recording a track plays, wherever on the track it plays it. */
function usedOn(clips: readonly Clip[]): MediaClip[] {
  return clips.filter((c): c is MediaClip => c.kind === "media" && c.enabled !== false);
}

/**
 * How much of the recording just before `sourceIn` the track never plays: back to the footage before it that the track
 * plays anywhere, or to the start of the recording. None when footage the track plays runs on through `sourceIn`. A
 * first cut that put Matt's later Claude intro at the front was read as leaving out the 18:55 before it, all but a
 * couple of minutes of which it played straight after (2026-11-23).
 */
function indexUsage(used: readonly MediaClip[], touch: number) {
  const recordings = new Map<string, MediaClip[]>();
  for (const piece of used) {
    const pieces = recordings.get(piece.mediaId);
    if (pieces) pieces.push(piece);
    else recordings.set(piece.mediaId, [piece]);
  }
  return new Map([...recordings].map(([id, pieces]) => {
    pieces.sort((a, b) => a.sourceIn - b.sourceIn);
    const starts = pieces.map(p => p.sourceIn);
    // A longer take may cover the join even if a later, shorter repeat ends before it.
    let end = 0;
    const furthest = pieces.map(p => end = Math.max(end, p.sourceOut));
    const ends = pieces.map(p => p.sourceOut).sort((a, b) => a - b);
    let ranges: TimeRange[] | undefined;
    return [id, {
      unusedBefore(sourceIn: number) {
        const earlier = firstIndex(starts, start => start >= sourceIn - touch);
        if (earlier && furthest[earlier - 1]! > sourceIn + touch) return 0;
        const prior = firstIndex(ends, end => end > sourceIn + touch);
        return sourceIn - (ends[prior - 1] ?? 0);
      },
      startsAt(sourceIn: number) {
        const i = firstIndex(starts, start => start - sourceIn >= -touch);
        return i < starts.length && Math.abs(starts[i]! - sourceIn) <= touch;
      },
      previousStart(sourceIn: number) {
        ranges ??= mergeRanges(pieces.map(p => ({ start: p.sourceIn, end: p.sourceOut })), touch);
        const at = sourceIn - touch;
        const previous = ranges[firstIndexBy(ranges, r => r.end >= at)];
        return previous && previous.start < at ? previous.start : undefined;
      },
    }] as const;
  }));
}

/** Read centered audio crossfades at their straight cut, where they actually join. */
function straightTracks(timeline: Timeline): Clip[][] {
  return timeline.tracks.map(track => {
    const copy = { ...track, clips: [...track.clips].sort((a, b) => a.timelineIn - b.timelineIn) };
    straightenCrossfades(copy, 0, Number.POSITIVE_INFINITY);
    return copy.clips;
  });
}

/** Adjacent pieces of the same recording. Allow half a frame for sound slightly offset from picture. */
function pairs(tracks: Clip[][], touch: number): Pair[] {
  const found: Pair[] = [];
  tracks.forEach((clips, track) => {
    for (let i = 1; i < clips.length; i++) {
      const left = clips[i - 1]!, right = clips[i]!;
      if (!plays(left) || !plays(right) || left.mediaId !== right.mediaId || Math.abs(clipEnd(left) - right.timelineIn) > touch) continue;
      found.push({ track, left, right });
    }
  });
  return found;
}

/**
 * The footage `after` left out where its pieces join, as against `before`: a join `before` already had is not this
 * version's, on any of its tracks. A screen and a camera inset laid over a camera already cut there follow its cut and
 * leave nothing out: read as cuts, every demo framed on Matt's pass was called a Cut (2026-11-20). Null when it left
 * nothing out.
 *
 * Footage a track plays anywhere is never left out: a join leaves out only the footage just before its second piece
 * that the track never plays. A join counts when every track that changes piece there leaves out the same stretch of
 * its recording, as a screen and a camera recorded together do. Tracks that skip different amounts rearranged the
 * footage and took nothing out, and so do tracks that step back in the recording, unless `before` was empty: a first
 * cut built in a new order leaves out what it never plays before each piece. Footage before the first piece counts
 * when `before` was empty: the start of the recording was left out. Footage after the last piece doesn't, since a version built in parts has more to come,
 * unless `after` is a whole first cut and `lengths` gives each recording's length: a first cut built on an empty
 * timeline is the whole video, so the end of the recording it didn't use was left out too. Matt's talking head was cut
 * from 28 minutes to 15 that way, and the editor was told 20 s came out (2026-11-23).
 */
export function leftOutJoins(before: Timeline, after: Timeline, fps = 30, lengths?: ReadonlyMap<string, number>): LeftOut | null {
  const frame = 1 / fps;
  const touch = frame / 2;
  const earlier = straightTracks(before), later = straightTracks(after);
  const known = new Set(pairs(earlier, touch).map(p => pairKey(p.left, p.right)));
  const byTime = new Map<number, Pair[]>();
  for (const pair of pairs(later, touch)) {
    const key = Math.round(pair.right.timelineIn * fps * 2);
    const group = byTime.get(key);
    if (group) group.push(pair); else byTime.set(key, [pair]);
  }
  // A level, caption or marker edit usually has no new joins. Only look up unused footage at new ones.
  const groups = [...byTime.values()].filter(group => !group.some(p => known.has(pairKey(p.left, p.right))));
  const empty = timelineDuration(before) <= EPS;
  if (!empty && !groups.length) return null;
  const previous = indexUsage(empty ? [] : earlier.flatMap(usedOn), touch);
  const movedJoin = ({ right }: Pair, gap: number) => {
    const recording = previous.get(right.mediaId);
    return recording?.startsAt(right.sourceIn) && recording.unusedBefore(right.sourceIn) >= gap - touch;
  };
  const usage: ReturnType<typeof indexUsage>[] = [];
  const gapAt = ({ track, left, right }: Pair) => {
    const step = right.sourceIn - left.sourceOut;
    // Stepping back is a rearrangement. Only a first assembly counts unused footage before the moved piece.
    if (!empty && step <= -touch) return step;
    const used = usage[track] ??= indexUsage(usedOn(later[track]!), touch);
    const gap = used.get(right.mediaId)!.unusedBefore(right.sourceIn);
    // A moved take can also lose a few seconds off its head. Stop at the previous source gap.
    if (!empty && gap > touch && step > gap + touch) {
      const start = previous.get(right.mediaId)?.previousStart(right.sourceIn);
      if (start !== undefined) return Math.min(gap, right.sourceIn - start);
    }
    return gap;
  };
  // `back`: the stretch left out runs up to the piece after the join but not from the piece before it, so the version
  // that plays it opens the later piece earlier instead of playing the earlier one on.
  const found: Join[] = [];
  const head = empty ? after.tracks.flatMap((track, index) => {
    const first = track.clips.find(c => c.timelineIn <= EPS);
    if (!first || !plays(first)) return [];
    const used = indexUsage(usedOn(track.clips), touch);
    return [{ index, unused: used.get(first.mediaId)!.unusedBefore(first.sourceIn) }];
  }) : [];
  const lead = head.length ? Math.min(...head.map(h => h.unused)) : 0;
  if (lead > frame / 2) found.push({ at: 0, gap: lead, tracks: new Set(head.map(h => h.index)) });
  for (const group of groups) {
    const gap = gapAt(group[0]!);
    if (gap <= frame / 2 || group.some((p, i) => i > 0 && Math.abs(gapAt(p) - gap) > frame)) continue;
    const changed = group.filter(p => !movedJoin(p, gap));
    if (!changed.length) continue;
    const back = changed.some(p => Math.abs(p.right.sourceIn - gap - p.left.sourceOut) > touch);
    found.push({ at: group[0]!.right.timelineIn, gap, tracks: new Set(changed.map(p => p.track)), back });
  }
  const end = timelineDuration(after);
  const tails = empty && lengths ? after.tracks.flatMap((track, index) => {
    const last = track.clips.reduce<Clip | undefined>((latest, c) => !latest || clipEnd(c) > clipEnd(latest) ? c : latest, undefined);
    if (!last || !plays(last) || Math.abs(clipEnd(last) - end) > touch) return [];
    // Footage after the last piece that the track plays earlier on isn't the end of the recording left out.
    if (usedOn(track.clips).some(u => u.mediaId === last.mediaId && u.sourceOut > last.sourceOut + touch)) return [];
    const length = lengths.get(last.mediaId);
    return length === undefined ? [] : [{ index, rest: length - last.sourceOut }];
  }) : [];
  const tail = tails.length ? Math.min(...tails.map(t => t.rest)) : 0;
  if (tail > frame / 2 && end > EPS) found.push({ at: end, gap: tail, tracks: new Set(tails.map(t => t.index)) });
  if (!found.length) return null;
  found.sort((a, b) => a.at - b.at);

  let shift = 0;
  const joins = found.map(({ at, gap }) => {
    const start = at + shift;
    shift += gap;
    return { at, removed: { start, end: start + gap } };
  });
  const tracks = after.tracks.map((track, index) => {
    let clips = [...track.clips].sort((a, b) => a.timelineIn - b.timelineIn);
    const opened = openStraightTrack(clips, index, found);
    if (opened) return { ...track, clips: opened };
    // Last join first, so each is opened at the time it has on `after`.
    for (let j = found.length - 1; j >= 0; j--) {
      const { at, gap, tracks: changing, back } = found[j]!;
      if (at > EPS) {
        // Put a crossfade at this join back to its straight cut first; otherwise both overlapping clips get split and
        // the clip after the cut stretches across the footage put back, throwing sound out of sync.
        const working = { ...track, clips: [...clips].sort((a, b) => a.timelineIn - b.timelineIn) };
        straightenCrossfades(working, at, at);
        clips = working.clips;
      }
      const next: Clip[] = [];
      for (const clip of clips) {
        if (clip.timelineIn >= at - EDGE) next.push(shiftClip(clip, gap));
        else if (clipEnd(clip) > at + EDGE) {
          // A clip that plays on through the join keeps playing through the footage put back, as far as it has any.
          const [left, right] = splitClip(clip, at, `${clip.id}_after${j}`);
          const more = left.kind === "media" && right.kind === "media" ? Math.min(gap, right.sourceOut - right.sourceIn) : 0;
          next.push(left.kind === "media" && more > 0 ? { ...left, sourceOut: left.sourceOut + more * (left.speed ?? 1) } : left, shiftClip(right, gap));
        } else next.push(clip);
      }
      clips = next;
      if (!changing.has(index)) continue;
      if (at <= EPS) {
        // The start of the recording: the first piece begins that much earlier.
        clips = clips.map((clip, i) => i === 0 && clip.kind === "media"
          ? { ...clip, timelineIn: 0, sourceIn: clip.sourceIn - gap, audioFadeIn: 0, videoFadeIn: 0 } : clip);
        continue;
      }
      if (back) {
        // The piece after the join begins that much earlier, where the footage it never played starts.
        const first = clips.findIndex(clip => clip.kind === "media" && Math.abs(clip.timelineIn - (at + gap)) <= EDGE);
        const right = clips[first];
        if (right?.kind === "media") clips[first] = { ...right, timelineIn: at, sourceIn: right.sourceIn - gap, audioFadeIn: 0, videoFadeIn: 0 };
        continue;
      }
      // The piece before the join plays on to where the piece after it begins.
      const last = clips.findLastIndex(clip => clip.kind === "media" && Math.abs(clipEnd(clip) - at) <= EDGE);
      const left = clips[last];
      if (left?.kind === "media") clips[last] = { ...left, sourceOut: left.sourceOut + gap, audioFadeOut: 0, videoFadeOut: 0 };
    }
    return { ...track, clips };
  });
  const markers = after.markers.map(marker => {
    const moved = (time: number) => time + found.reduce((sum, f) => f.at <= time + EPS ? sum + f.gap : sum, 0);
    return { ...marker, time: moved(marker.time), ...(marker.end !== undefined && { end: moved(marker.end) }) };
  });
  return { original: { ...after, tracks, markers }, joins };
}

/**
 * A straight assembly only extends existing clips at their edges. Walk backwards as in the full replay,
 * but move each clip once when we pass its start. Keep adding the gaps in the same order so fractional
 * frame rates give exactly the same timestamps and version hash. A split, overlap or rearrangement needs
 * the full replay, which can also straighten crossfades and move words inside captions.
 */
function openStraightTrack(sorted: Clip[], index: number, joins: Join[]): MediaClip[] | undefined {
  if (!sorted.length) return [];
  const clips: MediaClip[] = [];
  let end = 0;
  for (const clip of sorted) {
    if (clip.kind !== "media" || clip.timelineIn < end - EPS || clip.audioFadeOut ||
        clip.speed !== 1 || clip.speedKeyframes?.length || clip.reverse || clip.freezeFrame) return;
    end = clipEnd(clip);
    // A clip short enough to match either edge needs the full search for the piece to extend.
    if (end - clip.timelineIn <= 2 * EDGE) return;
    clips.push({ ...clip });
  }
  let i = clips.length;
  for (let j = joins.length - 1; j >= 0; j--) {
    const { at, gap, tracks, back } = joins[j]!;
    while (i && clips[i - 1]!.timelineIn >= at - EDGE) {
      const clip = clips[--i]!;
      for (let k = j; k >= 0; k--) clip.timelineIn += joins[k]!.gap;
    }
    const left = clips[i - 1];
    if (left && clipEnd(left) > at + EDGE) return;
    if (!tracks.has(index)) continue;
    if (at <= EPS) {
      if (j !== 0) return;
      const first = clips[0]!;
      first.timelineIn = 0;
      first.sourceIn -= gap;
      first.audioFadeIn = first.videoFadeIn = 0;
    } else {
      if (back || !left || Math.abs(clipEnd(left) - at) > EDGE) return;
      left.sourceOut += gap;
      left.audioFadeOut = left.videoFadeOut = 0;
    }
  }
  return clips;
}
