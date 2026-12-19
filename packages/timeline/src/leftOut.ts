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
import { firstIndex, firstIndexBy, intervalCandidates } from "./intervals.js";
import { shiftClip, splitClip, straightenCrossfades } from "./ops.js";
import { clipDuration, clipEnd, mergeRanges, timelineDuration } from "./time.js";

const EPS = 1e-6;
const EDGE = 1e-3;

/**
 * Which reading of left-out footage a change's joins come from. 2: a join the version before already had on any track
 * is not the change's (2026-11-20). 3: a centered audio crossfade on a join is straightened before reading and opening
 * it, instead of splitting both overlapping clips out of sync (2026-11-22). 4: pieces half a frame apart or less still
 * meet, so a join whose sound is a millisecond off its picture isn't a new one (2026-11-23). 5: footage the
 * version plays elsewhere is not left out, so a first cut that moves a later take to the front leaves out only what it
 * never plays (2026-11-23). 6: moving an existing clip earlier on the timeline does not count the unused stretch before
 * it that the previous version already never played as a new cut (2026-12-01). 7: a track whose existing gap closes does not hide a new cut on another track.
 * 8: a held frame plays one moment of its recording, however long it stands, and what was left out beside one, or beside a
 * piece that runs backwards or on a ramp, plays forwards; a J or L cut's sound joins where its picture does; and footage
 * left out before a line that plays twice is left out once (2026-12-15). Joins from earlier readings are read again.
 */
export const LEFT_OUT_READING = 8;

export interface LeftOut {
  /** `after` with every stretch it left out played where it was left out. */
  original: Timeline;
  /** Each stretch, in `original`'s clock, and where its two sides join on `after`. In timeline order. */
  joins: Array<{ at: number; removed: TimeRange }>;
}

/**
 * `from` is where the recording has played to when `right` comes in. After a held frame that is the frame, and `stood` is
 * where it would have got to had it played on: the frame can stand in place of the footage, as well as come in beside it.
 */
interface Pair { track: number; left: MediaClip; right: MediaClip; from: number; stood?: number[] }
/** Where one track joins over the stretch, where the stretch starts in its recording, and where the piece after it does. */
interface Side { at: number; mediaId: string; from: number; next?: number }
/** `split` is how long after its picture the sound of a J or L cut joins. */
interface Join { at: number; gap: number; tracks: Map<number, Side>; back?: boolean; split?: number }

const plays = (clip: Clip): clip is MediaClip => clip.kind === "media" && clip.enabled !== false && (clip.speed ?? 1) === 1;
/** Plays forwards at its own speed, so it can play on into the footage beside it. */
const straight = (clip: MediaClip) => !clip.freezeFrame && !clip.reverse && !clip.speedKeyframes?.length;
/** How long after its picture the sound of a J or L cut joins: before it when the next line leads in. */
const splitAt = ({ left, right }: Pair) => (left.splitEdit?.trails ?? 0) - (right.splitEdit?.leads ?? 0);
/** The footage either side of a join where its picture cuts: moving only the sound's side of it, or holding a frame there, makes no new join. */
const sidesOf = (pair: Pair) => [pair.from, ...pair.stood ?? []].map(from =>
  ({ mediaId: pair.left.mediaId, from: from - splitAt(pair), next: pair.right.sourceIn - splitAt(pair) }));

/** The footage of each recording a track plays, wherever on the track it plays it. A held frame plays none. */
function usedOn(clips: readonly Clip[]): MediaClip[] {
  return clips.filter((c): c is MediaClip => c.kind === "media" && c.enabled !== false && !c.freezeFrame);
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

/**
 * Read centered audio crossfades at their straight cut, where they actually join. Sound on a track of its own that stops
 * while a frame is held has that frame there too, so what is left out either side of it is out of both. A separate
 * microphone has it as far into its own recording as it plays from the picture's, where that is the same on both sides.
 */
function straightTracks(timeline: Timeline, touch: number): Clip[][] {
  const tracks = timeline.tracks.map(track => {
    const copy = { ...track, clips: [...track.clips].sort((a, b) => a.timelineIn - b.timelineIn) };
    straightenCrossfades(copy, 0, Number.POSITIVE_INFINITY);
    return copy.clips;
  });
  const held = tracks.flatMap(clips => clips.flatMap((frame, i) => plays(frame) && frame.freezeFrame ? [{ frame, sides: [clips[i - 1], clips[i + 1]] }] : []));
  if (!held.length) return tracks;
  return tracks.map((clips, i) => {
    if (timeline.tracks[i]!.kind !== "audio") return clips;
    const stops = held.flatMap(({ frame, sides: [before, after] }): MediaClip[] => {
      const start = frame.timelineIn, end = clipEnd(frame);
      if (clips.some(c => c.timelineIn < end - touch && clipEnd(c) > start + touch)) return [];
      const last = clips.filter(plays).find(c => Math.abs(clipEnd(c) - start) <= touch), next = clips.filter(plays).find(c => Math.abs(c.timelineIn - end) <= touch);
      if ([last, next].some(c => c?.mediaId === frame.mediaId)) return [frame];
      if (!last || last.mediaId !== next?.mediaId || ![before, after].every(c => c && plays(c) && c.mediaId === frame.mediaId)) return [];
      const ahead = last.sourceOut - (before as MediaClip).sourceOut;
      return Math.abs(next.sourceIn - (after as MediaClip).sourceIn - ahead) <= touch
        ? [{ ...frame, mediaId: last.mediaId, sourceIn: frame.sourceIn + ahead, sourceOut: frame.sourceOut + ahead }] : [];
    });
    return [...clips, ...stops].sort((a, b) => a.timelineIn - b.timelineIn);
  });
}

/** Adjacent pieces of the same recording. Allow half a frame for sound slightly offset from picture. */
function pairs(tracks: Clip[][], touch: number): Pair[] {
  const found: Pair[] = [];
  const meet = (left: MediaClip, right: MediaClip) => left.mediaId === right.mediaId && Math.abs(clipEnd(left) - right.timelineIn) <= touch;
  tracks.forEach((clips, track) => {
    for (let i = 1; i < clips.length; i++) {
      const left = clips[i - 1]!, right = clips[i]!, before = clips[i - 2];
      if (!plays(left) || !plays(right) || !meet(left, right)) continue;
      if (!left.freezeFrame) found.push({ track, left, right, from: left.sourceOut });
      else found.push({ track, left, right, from: left.sourceIn,
        stood: [left.sourceOut, ...before && plays(before) && meet(before, left) ? [before.sourceOut + clipDuration(left)] : []] });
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
  const earlier = straightTracks(before, touch), later = straightTracks(after, touch);
  const known = intervalCandidates(pairs(earlier, touch).flatMap(sidesOf), s => s.from, s => s.from);
  // The same moment of a recording can come out a hair apart in two versions, so a join is known by where it is.
  const had = (pair: Pair) => sidesOf(pair).some(({ mediaId, from, next }) =>
    known(from - touch, from + touch).some(s => s.mediaId === mediaId && Math.abs(s.next - next) <= touch));
  const byTime = new Map<number, Pair[]>(), joined = pairs(later, touch);
  for (const pair of joined) {
    const key = Math.round(pair.right.timelineIn * fps * 2);
    const group = byTime.get(key);
    if (group) group.push(pair); else byTime.set(key, [pair]);
  }
  // A level, caption or marker edit usually has no new joins. Only look up unused footage at new ones.
  const groups = [...byTime.values()].filter(group => !group.some(had));
  const empty = timelineDuration(before) <= EPS;
  if (!empty && !groups.length) return null;
  const previous = indexUsage(empty ? [] : earlier.flatMap(usedOn), touch);
  const movedJoin = ({ right }: Pair, gap: number) => {
    const recording = previous.get(right.mediaId);
    return recording && (right.freezeFrame || recording.startsAt(right.sourceIn)) && recording.unusedBefore(right.sourceIn) >= gap - touch;
  };
  const usage: ReturnType<typeof indexUsage>[] = [];
  const gapAt = ({ track, right, from, stood }: Pair) => {
    // A frame held in place of the footage it stands over took nothing else out.
    if (stood?.some(end => Math.abs(right.sourceIn - end) <= touch)) return 0;
    const step = right.sourceIn - from;
    // Stepping back is a rearrangement. Only a first assembly counts unused footage before the moved piece.
    if (step <= -touch && (!empty || right.freezeFrame)) return step;
    const used = usage[track] ??= indexUsage(usedOn(later[track]!), touch);
    const unused = used.get(right.mediaId)?.unusedBefore(right.sourceIn) ?? 0;
    // What comes before a frame held in the middle of a stretch is left out before that frame, and the rest after it.
    const gap = step > -touch ? Math.min(unused, step) : unused;
    // A frame held from somewhere else in the recording leaves nothing out.
    if (right.freezeFrame && gap < step - touch) return 0;
    // A moved take can also lose a few seconds off its head. Stop at the previous source gap, or at the frame held there before.
    if (!empty && gap > touch && (stood || step > gap + touch)) {
      const start = previous.get(right.mediaId)?.previousStart(right.sourceIn);
      if (start !== undefined) return Math.min(gap, right.sourceIn - start);
    }
    return gap;
  };
  // `back`: the stretch left out runs up to the piece after the join but not from the piece before it, so the version
  // that plays it opens the later piece earlier instead of playing the earlier one on.
  let found: Join[] = [];
  const head = empty ? later.flatMap((clips, index) => {
    const first = clips.find(c => c.timelineIn <= EPS);
    if (!first || !plays(first)) return [];
    const unused = indexUsage(usedOn(clips), touch).get(first.mediaId)?.unusedBefore(first.sourceIn);
    if (unused === undefined) return [];
    // A frame held at the start leaves out the start of the recording, and nothing from further in.
    return [{ index, first, unused: first.freezeFrame && unused < first.sourceIn - touch ? 0 : unused }];
  }) : [];
  const lead = head.length ? Math.min(...head.map(h => h.unused)) : 0;
  if (lead > frame / 2) found.push({ at: 0, gap: lead, back: true,
    tracks: new Map(head.map(({ index, first }) => [index, { at: 0, mediaId: first.mediaId, from: first.sourceIn - lead, next: first.sourceIn }])) });
  for (const group of groups) {
    // Sound that runs on under a held frame says how far the recording had got by the end of it.
    const heard = group.some(p => p.stood) ? joined.filter(p => !p.stood && Math.abs(p.right.timelineIn - splitAt(p) - group[0]!.right.timelineIn) <= touch) : [];
    const [first, ...rest] = heard.length ? heard : group, gap = gapAt(first!);
    if (gap <= frame / 2 || rest.some(p => Math.abs(gapAt(p) - gap) > frame)) continue;
    if (heard.length) for (const pair of group) if (pair.stood) pair.from = pair.right.sourceIn - gap;
    const changed = group.filter(p => !movedJoin(p, gap));
    if (!changed.length) continue;
    const back = changed.some(p => Math.abs(p.right.sourceIn - gap - p.from) > touch);
    found.push({ at: group[0]!.right.timelineIn, gap, back, split: splitAt(group[0]!), tracks: new Map(changed.map(({ track, right }) =>
      [track, { at: right.timelineIn, mediaId: right.mediaId, from: right.sourceIn - gap, next: right.sourceIn }])) });
  }
  // A line that opens the video and plays again in its place comes after the same unused footage twice. It was left out once:
  // where the piece before the join ran up to it, else at the first of them.
  const starts = (join: Join) => [...join.tracks].map(([track, { mediaId, next }]) => `${track}:${mediaId}:${Math.round(next! * fps * 2)}`);
  const shown = new Set(found.flatMap(join => join.back ? [] : starts(join)));
  found = found.sort((a, b) => a.at - b.at).filter(join => {
    if (!join.back) return true;
    const own = starts(join), again = own.some(start => shown.has(start));
    if (!again) for (const start of own) shown.add(start);
    return !again;
  });
  // The sound of a J or L cut made with its cut joins off its picture. The two are one cut, opened on each track where it joins.
  for (const sound of found.filter(join => join.split)) {
    const picture = found.find(join => !join.split && Math.abs(join.at - (sound.at - sound.split!)) <= touch && Math.abs(join.gap - sound.gap) <= frame);
    if (!picture) continue;
    for (const [track, side] of sound.tracks) picture.tracks.set(track, side);
    picture.back ||= sound.back;
    found.splice(found.indexOf(sound), 1);
  }
  const end = timelineDuration(after);
  const tails = empty && lengths ? later.flatMap((clips, index) => {
    const last = clips.reduce<Clip | undefined>((latest, c) => !latest || clipEnd(c) > clipEnd(latest) ? c : latest, undefined);
    if (!last || !plays(last) || Math.abs(clipEnd(last) - end) > touch) return [];
    const ends = usedOn(clips).filter(u => u.mediaId === last.mediaId).map(u => u.sourceOut);
    const from = last.freezeFrame ? Math.max(last.sourceIn, ends.at(-1) ?? 0) : last.sourceOut;
    // Footage after the last piece that the track plays earlier on isn't the end of the recording left out.
    if (!ends.length || ends.some(e => e > from + touch)) return [];
    const length = lengths.get(last.mediaId);
    if (length === undefined) return [];
    // A frame held in place of the end of the recording left nothing out.
    const rest = last.freezeFrame && Math.abs(length - last.sourceOut) <= touch ? 0 : length - from;
    return [{ index, at: clipEnd(last), mediaId: last.mediaId, from, held: last.freezeFrame, rest }];
  }) : [];
  // As at a join, sound that ran on under a frame held at the end says how far the recording had got.
  const runs = tails.filter(t => !t.held), tail = tails.length ? Math.min(...(runs.length ? runs : tails).map(t => t.rest)) : 0;
  if (tail > frame / 2 && end > EPS) found.push({ at: end, gap: tail,
    tracks: new Map(tails.map(t => [t.index, { ...t, from: (t.held ? runs.find(r => r.mediaId === t.mediaId) : undefined)?.from ?? t.from }])) });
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
      const { gap, tracks: changing, back } = found[j]!, side = changing.get(index), at = side?.at ?? found[j]!.at;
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
      if (!side) continue;
      const last = clips.findLastIndex(clip => clip.kind === "media" && Math.abs(clipEnd(clip) - at) <= EDGE);
      const first = clips.findIndex(clip => clip.kind === "media" && Math.abs(clip.timelineIn - (at + gap)) <= EDGE);
      const left = clips[last], right = clips[first];
      if (left?.kind === "media" && !back && straight(left)) {
        // The piece before the join plays on to where the piece after it begins.
        clips[last] = { ...left, sourceOut: left.sourceOut + gap, audioFadeOut: 0, videoFadeOut: 0 };
      } else if (right?.kind === "media" && straight(right)) {
        // The piece after the join begins that much earlier: at the start of the recording, or where the footage it never played starts.
        clips[first] = { ...right, timelineIn: at, sourceIn: right.sourceIn - gap, audioFadeIn: 0, videoFadeIn: 0 };
      } else {
        const beside = [left, right, ...clips].find((clip): clip is MediaClip => clip?.kind === "media" && clip.mediaId === side.mediaId && !clip.freezeFrame);
        if (beside) clips = [...clips, ownPiece(beside, `${beside.id}_left${j}`, at, side.from, gap)].sort((a, b) => a.timelineIn - b.timelineIn);
      }
    }
    return { ...track, clips };
  });
  const markers = after.markers.map(marker => {
    const moved = (time: number) => time + found.reduce((sum, f) => f.at <= time + EPS ? sum + f.gap : sum, 0);
    return { ...marker, time: moved(marker.time), ...(marker.end !== undefined && { end: moved(marker.end) }) };
  });
  return { original: { ...after, tracks, markers }, joins };
}

/** Footage left out where neither piece beside it can play on into it, as a piece of its own that looks as `beside` does. */
function ownPiece(beside: MediaClip, id: string, timelineIn: number, sourceIn: number, length: number): MediaClip {
  const { reverse: _reverse, speedKeyframes: _ramp, keyframes: _keyframes, volumeKeyframes: _levels, transitionIn: _transitionIn, splitEdit: _split, ...look } = beside;
  return { ...look, id, timelineIn, sourceIn, sourceOut: sourceIn + length, audioFadeIn: 0, audioFadeOut: 0, videoFadeIn: 0, videoFadeOut: 0 };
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
    const { gap, tracks, back } = joins[j]!, at = tracks.get(index)?.at ?? joins[j]!.at;
    while (i && clips[i - 1]!.timelineIn >= at - EDGE) {
      const clip = clips[--i]!;
      for (let k = j; k >= 0; k--) clip.timelineIn += joins[k]!.gap;
    }
    const left = clips[i - 1];
    if (left && clipEnd(left) > at + EDGE) return;
    if (!tracks.has(index)) continue;
    if (at <= EPS) {
      const first = clips[0]!;
      if (j !== 0 || first.timelineIn > gap + EDGE) return;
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
