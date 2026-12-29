import { isBlankCaption } from "./captions.js";
import type { MediaAsset } from "./mediaSchema.js";
import type { TimeRange } from "./schemaBase.js";
import type { Clip, MediaClip, Timeline, Track } from "./timelineSchema.js";
import { shiftClip, straightenCrossfades, trimHead, trimTail } from "./ops.js";
import { firstIndex, intervalCandidates } from "./intervals.js";
import { clipDuration, clipEnd, mainFootage, sourceAt, sourceToTimeline, subtractRanges, timelineDuration } from "./time.js";
import { sphericalCameraAt } from "./sphericalCamera.js";
import { CUT_LEAD_SECONDS, CUT_TAIL_SECONDS } from "./cutReview.js";
import { MAX_PICTURE_OFFSET } from "./pictureSync.js";
import { sourceTimeMap } from "./timeMap.js";

/** Minimal media metadata used to keep review-copy fills from extending graphics or running past a file's end. */
export type ReviewMedia = ReadonlyMap<string, Pick<MediaAsset, "kind" | "duration">>;

/** A stretch of footage to lay back, on the passage's own clock, whether the shot after the passage opened with it, and the
 * track it played on. */
type Piece = MediaClip & { opens?: boolean; from?: string };
/** A stretch of `base`'s clock: footage the latest version plays `shift` seconds later, or footage it left out. */
type Segment = { start: number; end: number; shift: number | null };

const EPS = 1e-6;
const playing = (clip: Clip): clip is MediaClip => clip.kind === "media" && clip.enabled !== false;
/** Plays its footage forwards at one speed: not held on a frame, backwards or on a ramp. */
const straightOn = (clip: MediaClip) => !clip.freezeFrame && !clip.reverse && !clip.speedKeyframes?.length;

/**
 * An earlier version as it reads on the latest one: `head`'s video laid out on `base`'s clock, with the footage `base`
 * still has put back where it came out, so a cut's review shows the video as it is now (its screen and camera inset,
 * punch-ins, captions, levels) around the footage it took out, and not the video as it was when the cut was made
 * (2026-11-30).
 *
 * Every moment `base` plays is at the same time on it, so a passage read on `base` reads the same on it. Each stretch
 * `head` still plays brings everything `head` has over it, whichever order `head` now plays it in. Each passage `head`
 * left out goes back on every track: the footage `base` played there, in the look of the clip beside it now; a
 * recording `base` didn't have (a screen recording laid in since) runs on from the clip before the passage, in step
 * with the footage beside it; a colour or a caption that ran across the join runs on through it; and what lay over that
 * footage alone comes back with it. It answers nothing where `base`'s clock can't be kept (a passage retimed since), so
 * the caller keeps `base`. `madeOn` is the version the cuts were saved on, where `base` was built from the video after
 * that save (`playedOver`).
 */
export function reviewCopy(base: Timeline, head: Timeline, fps: number, madeOn?: Timeline, media?: ReviewMedia): Timeline | undefined {
  if (base.version && base.version === head.version) return head;
  const segments = segmentsOf(base, head, fps);
  if (!segments.some(s => s.shift !== null)) return;
  // Nothing left out and nothing moved: the latest version reads as it is.
  if (segments.every(s => s.shift !== null && Math.abs(s.shift) < 0.5 / fps)) return sameClock(base, head, fps) ? head : undefined;
  const footage = footageOf(base), over = playedOver(base, madeOn, fps);
  const copy = layOut(head, segments, fps, passage => over(footage, passage), media);
  return sameClock(base, copy, fps) ? copy : undefined;
}

/** Footage a cut took out of `base`, and where `head` joins over it. `madeOn` as for `reviewCopy`. */
export interface CutPassage { base: Timeline; removed: TimeRange; at: number; madeOn?: Timeline }

/**
 * The latest video with the footage of these cuts put back at their joins, and nothing else about it changed. It's for a
 * cut whose earlier version no longer runs beside the latest one (`cutsLineUp`): a shot next to it was made longer, or
 * footage before it moved. `removed` is each passage on it, in the order given; a join holds one passage at most.
 */
export function putBackPassages(head: Timeline, passages: readonly CutPassage[], fps: number, media?: ReviewMedia): { timeline: Timeline; removed: TimeRange[] } {
  const segments: Segment[] = [], footage = new Map<Segment, BaseFootage>(), over = new Map<Timeline, ReturnType<typeof playedOver>>();
  const removed: TimeRange[] = [], edges = pictureEdges(head);
  // The video's sound can end a frame after its picture: the footage follows the picture.
  const joins = passages.map(p => nearestEdge(edges, p.at, 1.5 / fps));
  let from = 0, added = 0;
  for (const i of passages.map((_, i) => i).sort((a, b) => joins[a]! - joins[b]!)) {
    const { base, removed: cut, madeOn } = passages[i]!;
    const start = joins[i]! + added, length = cut.end - cut.start;
    if (start > from) segments.push({ start: from, end: start, shift: -added });
    const back: Segment = { start, end: start + length, shift: null };
    segments.push(back);
    if (!over.has(base)) over.set(base, playedOver(base, madeOn, fps));
    footage.set(back, over.get(base)!(footageOf(base, cut, start - cut.start), cut, start - cut.start));
    removed[i] = { start: back.start, end: back.end };
    from = back.end;
    added += length;
  }
  const end = timelineDuration(head) + added;
  if (end > from) segments.push({ start: from, end, shift: -added });
  return { timeline: layOut(head, segments, fps, s => footage.get(s)!, media), removed };
}

/** Where the picture cuts. Sound crossfades over a join, so its own edges sit a frame either side. */
const pictureEdges = (timeline: Timeline) => [...new Set((mainFootage(timeline)?.clips ?? []).filter(playing).flatMap(c => [c.timelineIn, clipEnd(c)]))].sort((a, b) => a - b);

/** The picture cut a saved time means: one that reads a hair inside a clip maps as that clip, not as the join. */
function nearestEdge(edges: number[], at: number, within: number) {
  const i = firstIndex(edges, t => t >= at);
  const near = [edges[i - 1], edges[i]].filter((t): t is number => t !== undefined && Math.abs(t - at) <= within);
  return near.sort((a, b) => Math.abs(a - at) - Math.abs(b - at))[0] ?? at;
}

/** How far a cut's edge can have moved since, as a join is smoothed or a picture slips for lip sync, and still be that edge. */
const EDGE_SLIP = 0.5;

/**
 * The footage a cut on `base` still leaves out of `head` at its join, in whole frames: less what `head` plays again at
 * either edge. None when all of it plays.
 */
export function stillLeftOut(base: Timeline, head: Timeline, fps: number): (cut: TimeRange, at: number) => TimeRange | undefined {
  const back = sourceTimeMap(head, base, fps), edges = pictureEdges(head);
  return (cut, join) => {
    const at = nearestEdge(edges, join, 1.5 / fps);
    const left = back(at, "left"), right = back(at, "right");
    const start = left !== null && left > cut.start - EDGE_SLIP && left < cut.end ? left : cut.start;
    const end = right !== null && right < cut.end + EDGE_SLIP && right > cut.start ? right : cut.end;
    const frames = Math.round((end - start) * fps);
    return frames > 0 ? { start, end: start + frames / fps } : undefined;
  };
}

/**
 * Whether `head` plays what `before` does round a cut, less the footage that came out: what its review needs to show the
 * cut on `before` while `head` plays. `at` is the cut's join on `head`.
 */
export function cutsLineUp(before: Timeline, head: Timeline, fps: number): (cut: TimeRange, at: number) => boolean {
  const back = sourceTimeMap(head, before, fps), forth = sourceTimeMap(before, head, fps);
  const main = mainFootage(before)?.clips.filter(playing) ?? [], shown = mainFootage(head)?.clips.filter(playing) ?? [];
  const playsAgain = (clip: MediaClip, t: number) => {
    const source = sourceAt(clip, t);
    return shown.some(c => c.mediaId === clip.mediaId && source > c.sourceIn && source < c.sourceOut);
  };
  /**
   * Footage beside the cut `head` plays somewhere else now: its join jumps over a passage that only moved, or over the
   * cut's own first or last moments, which it is named without where the line the video opens with repeats them.
   */
  const moved = (from: number, to: number) => to - from > 1.5 / fps && main.some(c => {
    const a = Math.max(from, c.timelineIn), b = Math.min(to, clipEnd(c));
    return b - a > 1 / fps && (forth((a + b) / 2) !== null || playsAgain(c, (a + b) / 2));
  });
  const end = timelineDuration(head), beforeEnd = timelineDuration(before), near = 0.5 / fps, frame = 1.5 / fps;
  const edges = pictureEdges(head);
  return (cut, join) => {
    const at = nearestEdge(edges, join, frame);
    const left = at <= near ? 0 : back(at, "left"), right = at >= end - near ? beforeEnd : back(at, "right");
    if (left === null || right === null || left > cut.start + frame || right < cut.end - frame || moved(left, cut.start) || moved(cut.end, right)) return false;
    const from = Math.max(0, at - CUT_LEAD_SECONDS), to = Math.min(end, at + CUT_TAIL_SECONDS);
    const inside = edges.slice(firstIndex(edges, t => t > from), firstIndex(edges, t => t >= to));
    let last = -Infinity, start = from;
    for (const stop of [...inside, to]) {
      if (stop - start < frame) continue;
      const a = back(start, "right"), b = back(stop, "left");
      if (a === null || b === null || Math.abs(b - a - (stop - start)) > near || a < last - frame) return false;
      last = b;
      start = stop;
    }
    return true;
  };
}

interface BaseFootage { tracks: BaseTrack[]; media: Pick<Set<string>, "has">; clips: Pick<Set<string>, "has"> }

/** What `base` plays, or what it plays through `passage` and right up to it, `shift` seconds later. */
function footageOf(base: Timeline, passage?: TimeRange, shift = 0): BaseFootage {
  const tracks = base.tracks.map(track => {
    const clips = track.clips.filter(c => c.enabled !== false);
    const shown = passage ? clips.filter(c => clipEnd(c) > passage.start - EPS && c.timelineIn < passage.end + EPS)
      .map(c => c.kind === "media" ? { ...c, timelineIn: c.timelineIn + shift } : shiftClip(c, shift)) : clips;
    return { track, over: intervalCandidates(shown, c => c.timelineIn, clipEnd) };
  });
  return { tracks, media: new Set(base.tracks.flatMap(track => track.clips.filter(playing).map(clip => clip.mediaId))),
    clips: new Set(base.tracks.flatMap(track => track.clips.map(clip => clip.id))) };
}

/**
 * A passage's footage with what lay over it too. A cut saved with other steps is read on the video as those left it, with
 * only the cut's footage back: the captions, B-roll and sounds over that are on the version the save was made on, `madeOn`.
 */
function playedOver(base: Timeline, madeOn: Timeline | undefined, fps: number): (footage: BaseFootage, passage: TimeRange, shift?: number) => BaseFootage {
  if (!madeOn) return footage => footage;
  const on = sourceTimeMap(base, madeOn, fps), had = footageOf(madeOn);
  return (footage, { start, end }, shift = 0) => {
    const from = on(start, "right"), to = on(end, "left");
    if (from === null || to === null || Math.abs(to - from - (end - start)) > 1 / fps) return footage;
    const by = start + shift - from, either = (key: "media" | "clips") => ({ has: (id: string) => footage[key].has(id) || had[key].has(id) });
    const over = had.tracks.map((t): BaseTrack => ({ track: t.track, over: (a, b) => t.over(a - by, b - by)
      .filter(c => clipEnd(c) > from - EPS && c.timelineIn < from + end - start + EPS).map(c => c.kind === "media" ? { ...c, timelineIn: c.timelineIn + by } : shiftClip(c, by)) }));
    return { tracks: [...footage.tracks, ...over], media: either("media"), clips: either("clips") };
  };
}

/** `head` laid out in `segments`, with the footage each passage it left out had put back on every track. */
function layOut(head: Timeline, segments: Segment[], fps: number, footage: (passage: Segment) => BaseFootage, media?: ReviewMedia): Timeline {
  const near = 0.5 / fps;
  const source = structuredClone(head);
  // A crossfade on a join that comes apart goes back to the straight cut at its centre, as when the cut is put back.
  const edges = segments.flatMap(s => s.shift === null ? [] : [s.start + s.shift, s.end + s.shift]).sort((a, b) => a - b);
  const reaches = (start: number, end: number) => (edges[firstIndex(edges, edge => edge >= start)] ?? Infinity) <= end;
  const copy: Timeline = { ...source, tracks: [], markers: [] };
  const indexed = [];
  for (const track of source.tracks) {
    straightenCrossfades(track, edges[0]!, edges.at(-1)!, reaches);
    const overlaps = intervalCandidates(track.clips, c => c.timelineIn, clipEnd);
    const used = new Map<string, number>();
    const laid: { clip: Clip; origin: string }[] = [];
    for (const s of segments) {
      if (s.shift === null) continue;
      const from = s.start + s.shift, to = s.end + s.shift;
      const sliver = Math.min(0.001, near);
      for (const clip of overlaps(from, to)) {
        if (clipEnd(clip) <= from + EPS || clip.timelineIn >= to - EPS) continue;
        // A crossfade midpoint or inset timed a fraction of a millisecond across a segment boundary belongs to the
        // stretch that holds the clip, not as a microsecond sliver that hijacks `left`/`right` in `putBackPassage`.
        if (clipEnd(clip) > to + sliver && to - clip.timelineIn <= sliver) continue;
        if (clip.timelineIn < from - sliver && clipEnd(clip) - from <= sliver) continue;
        let piece: Clip = clip.timelineIn < from ? trimHead(clip, from) : clip;
        if (clipEnd(piece) > to + EPS) piece = trimTail(piece, to);
        piece = shiftClip(piece, -s.shift);
        const n = used.get(clip.id) ?? 0;
        used.set(clip.id, n + 1);
        laid.push({ clip: n ? { ...piece, id: `${clip.id}~${n}` } : piece, origin: clip.id });
      }
    }
    const target = { ...track, clips: laid.map(l => l.clip) };
    copy.tracks.push(target);
    indexed.push({ ...indexReviewTrack(target, laid, near), now: new Map(track.clips.map(c => [c.id, c])) });
  }
  for (const s of segments) if (s.shift === null) putBackPassage(indexed, footage(s), { start: s.start, end: s.end }, 1.5 / fps, media);
  for (const { track, removed } of indexed) track.clips = rejoin(track.clips.filter(c => !removed.has(c)).sort((a, b) => a.timelineIn - b.timelineIn), near);
  copy.markers = source.markers.flatMap(m => {
    const time = onBase(segments, m.time, "right");
    if (time === null) return [];
    const end = m.end === undefined ? undefined : onBase(segments, m.end, "left");
    return [{ ...m, time, ...(m.end !== undefined && { end: end !== null && end !== undefined && end >= time ? end : time }) }];
  });
  return copy;
}

/** Everything about a clip but where it sits, what footage it plays and the fades at its ends. */
const look = (clip: MediaClip) => JSON.stringify({ ...clip, id: "", timelineIn: 0, sourceIn: 0, sourceOut: 0,
  audioFadeIn: 0, audioFadeOut: 0, videoFadeIn: 0, videoFadeOut: 0 });

/** Neighbouring clips that play one run of footage in one look are one clip, as before the footage came out. */
function rejoin(clips: Clip[], near: number): Clip[] {
  const out: Clip[] = [];
  for (const clip of clips) {
    const last = out.at(-1);
    if (last?.kind === "media" && clip.kind === "media" && last.mediaId === clip.mediaId && last.speed === clip.speed && !clip.transitionIn &&
        !last.keyframes?.length && !clip.keyframes?.length && !last.volumeKeyframes?.length && !clip.volumeKeyframes?.length && straightOn(last) && !last.audioFadeOut && !last.videoFadeOut && !clip.audioFadeIn && !clip.videoFadeIn &&
        !last.sphericalCamera?.keyframes?.length && !clip.sphericalCamera?.keyframes?.length &&
        Math.abs(clip.timelineIn - clipEnd(last)) <= near && Math.abs(clip.sourceIn - last.sourceOut) <= near * clip.speed && look(last) === look(clip)) {
      out[out.length - 1] = { ...last, sourceOut: clip.sourceOut, audioFadeOut: clip.audioFadeOut, videoFadeOut: clip.videoFadeOut };
    } else out.push(clip);
  }
  return out;
}

/** Edges remain searchable as a restored passage extends a caption or inserts media.
 * Keep the original ordering for ties between clips within half a frame. */
function indexReviewTrack(track: Track, laid: { clip: Clip; origin: string }[], near: number) {
  const starts = new Map<number, Clip[]>(), ends = new Map<number, Clip[]>();
  const endBucket = new Map<Clip, number>();
  const origin = new Map(laid.map(l => [l.clip, l.origin]));
  const removed = new Set<Clip>(), order = new Map<Clip, number>();
  const bucket = (time: number) => Math.floor(time / near);
  function put(index: Map<number, Clip[]>, time: number, clip: Clip) {
    const key = bucket(time), clips = index.get(key);
    if (clips) clips.push(clip); else index.set(key, [clip]);
    return key;
  }
  function add(clip: Clip) {
    order.set(clip, order.size);
    put(starts, clip.timelineIn, clip);
    endBucket.set(clip, put(ends, clipEnd(clip), clip));
  }
  track.clips.forEach(add);
  function at(index: Map<number, Clip[]>, time: number, edge: (clip: Clip) => number) {
    const key = bucket(time);
    return [key - 1, key, key + 1].flatMap(k => index.get(k) ?? [])
      .filter(c => !removed.has(c) && Math.abs(edge(c) - time) <= near).sort((a, b) => order.get(a)! - order.get(b)!);
  }
  return { track, origin, removed, add, starting: (time: number) => at(starts, time, c => c.timelineIn),
    ending: (time: number) => at(ends, time, clipEnd),
    extended: (clip: Clip) => {
      const prevKey = endBucket.get(clip);
      const nextKey = bucket(clipEnd(clip));
      if (prevKey === nextKey) return;
      const previous = prevKey !== undefined ? ends.get(prevKey) : undefined;
      if (previous) {
        const idx = previous.indexOf(clip);
        if (idx >= 0) previous.splice(idx, 1);
      }
      endBucket.set(clip, put(ends, clipEnd(clip), clip));
    } };
}

/** `now` is what the latest version has on the track. */
type ReviewTrack = ReturnType<typeof indexReviewTrack> & { now: Map<string, Clip> };
interface BaseTrack { track: Track; over: (start: number, end: number) => Clip[] }

/** `base`'s clock in stretches, each with where `head` plays it now. */
function segmentsOf(base: Timeline, head: Timeline, fps: number): Segment[] {
  const toHead = sourceTimeMap(base, head, fps), toBase = sourceTimeMap(head, base, fps);
  const end = timelineDuration(base), near = 0.5 / fps;
  const points = new Set([0, end]);
  for (const track of base.tracks) for (const clip of track.clips) if (playing(clip) && track.kind !== "caption") {
    points.add(clip.timelineIn);
    points.add(clipEnd(clip));
  }
  for (const track of head.tracks) for (const clip of track.clips) if (playing(clip) && track.kind !== "caption") {
    for (const t of [clip.timelineIn, clipEnd(clip)]) for (const side of ["left", "right"] as const) {
      const at = toBase(t, side);
      if (at !== null && at > 0 && at < end) points.add(at);
    }
  }
  const sorted = [...points].sort((a, b) => a - b);
  const out: Segment[] = [];
  for (let i = 1; i < sorted.length; i++) {
    const start = sorted[i - 1]!, stop = sorted[i]!;
    if (stop - start < EPS) continue;
    const middle = (start + stop) / 2, to = toHead(middle), under = to === null ? null : toBase(to);
    // A picture or a sound that lay over footage cut out since can be used again somewhere else: that isn't where it plays.
    const shift = to === null || (under !== null && Math.abs(under - middle) >= 1 / fps) ? null : to - middle;
    const last = out.at(-1);
    // A sliver under a frame belongs to the stretch before it.
    if (last && (stop - start < near || (shift === null ? last.shift === null : last.shift !== null && Math.abs(last.shift - shift) < near))) last.end = stop;
    else out.push({ start, end: stop, shift });
  }
  return out;
}

/** A time on `head` on `base`'s clock: in the stretch that starts there ("right") or ends there ("left"). */
function onBase(segments: Segment[], t: number, side: "left" | "right"): number | null {
  const hits = segments.filter(s => s.shift !== null && t >= s.start + s.shift! - EPS && t <= s.end + s.shift! + EPS);
  const hit = side === "right" ? hits.find(s => t < s.end + s.shift! - EPS) ?? hits.at(-1) : hits.find(s => t > s.start + s.shift! + EPS) ?? hits[0];
  return hit ? t - hit.shift! : null;
}

function putBackPassage(tracks: ReviewTrack[], footage: BaseFootage, removed: TimeRange, frame: number, media?: ReviewMedia) {
  const { tracks: base, media: baseMedia } = footage;
  const length = removed.end - removed.start, around = { start: removed.start - frame, end: removed.end + frame };
  const sides = tracks.map(index => {
    const ending = index.ending(removed.start), starting = index.starting(removed.end);
    let left: MediaClip | undefined;
    for (const clip of ending) if (playing(clip) && (!left || clipEnd(clip) >= clipEnd(left))) left = clip;
    return { index, track: index.track, left, right: starting.find(playing), ending, starting };
  });
  // Clips beside the passage that play recordings `base` has: footage on other tracks keeps in step with them.
  const beside = (pick: "left" | "right") => sides.flatMap(({ track, [pick]: clip }): Beside[] => {
    if (!clip || !baseMedia.has(clip.mediaId)) return [];
    const pieces = basePieces(base, clip.mediaId, track, removed, frame);
    return [{ track, clip, pieces, there: pieces.length > 0 || basePieces(base, clip.mediaId, track, around, frame).length > 0 }];
  });
  const anchors = { left: beside("left"), right: beside("right") };
  const laid = sides.map(({ index, left, right }) => {
    // Where the cut ran on into the shot after it, that much looks as that shot does, and the rest as the one before it.
    const across = !!left && !!right && index.origin.get(left) === index.origin.get(right);
    const rawBefore = left ? piecesFor(left, true, anchors.left, length, frame, across, media) : [];
    const after = right ? piecesFor(right, false, anchors.right, length, frame, false, media).filter(p => p.opens || !rawBefore.length) : [];
    const upTo = rawBefore.length && after[0] ? after[0].timelineIn : length;
    const before = rawBefore.filter(p => p.timelineIn < upTo - EPS).map(p => trimTail(p, upTo));
    return [...before.map(p => ({ p, look: left! })), ...after.map(p => ({ p, look: right! }))];
  });
  /**
   * `sound` of a recording, put back on a sound track from `start` on, without what another track plays of it here itself:
   * the track it is `from`, or one whose picture was silent beside it. `base` played it once.
   */
  const once = <C extends MediaClip>(track: Track, sound: C, mediaId: string, from = track.id, start = 0): C[] => {
    if (track.kind !== "audio") return [sound];
    const heard = sides.flatMap((own, i) => own.track === track || own.track.muted ? [] : laid[i]!.filter(({ p, look }) => look.mediaId === mediaId && look.volume > 0
      && (own.track.id === from || (own.track.kind !== "audio" && !p.volume))).map(({ p }) => ({ start: start + p.timelineIn, end: start + clipEnd(p) })));
    return subtractRanges([{ start: sound.timelineIn, end: clipEnd(sound) }], heard).filter(r => r.end - r.start > frame / 2)
      .map((r, i) => ({ ...trimTail(trimHead(sound, r.start), r.end), id: i ? `${sound.id}-${i}` : sound.id }));
  };
  for (const [i, { index, track, left, right, ending, starting }] of sides.entries()) {
    const bridged = bridge(index, ending, starting);
    const pieces = laid[i]!.flatMap(({ p, look }) => once(track, p, look.mediaId, p.from).map(p => ({ p, look })));
    const minStart = track.kind === "video" && left ? Math.max(removed.start, clipEnd(left)) : removed.start;
    const maxEnd = track.kind === "video" && right && right !== left ? Math.min(removed.end, right.timelineIn) : removed.end;
    const fits = (p: Piece) => {
      if (track.kind !== "video") return p;
      const start = Math.max(0, minStart - removed.start), end = maxEnd - removed.start;
      if (end <= start + EPS || clipEnd(p) <= start + EPS || p.timelineIn >= end - EPS) return undefined;
      let next = p.timelineIn < start ? trimHead(p, start) as Piece : p;
      if (clipEnd(next) > end + EPS) next = trimTail(next, end) as Piece;
      return next;
    };
    const fills = pieces.flatMap(({ p, look }) => {
      const trimmed = fits(p);
      return trimmed && trimmed.sourceOut - trimmed.sourceIn > EPS ? [{ p: trimmed, look }] : [];
    }).map(({ p, look }, i): MediaClip => {
      const { keyframes: _keyframes, transitionIn: _transitionIn, sphericalCamera, volumeKeyframes: levels, ...rest } = look;
      // How it plays is its own: a shot held since, which is silent, neither holds nor silences what was cut out beside it.
      return { ...rest, id: `${look.id}~back${Math.round(removed.start * 1000)}-${i}`, timelineIn: removed.start + p.timelineIn,
        ...(sphericalCamera && { sphericalCamera: sphericalCameraAt(sphericalCamera, look === left ? clipDuration(look) : 0) }),
        sourceIn: p.sourceIn, sourceOut: p.sourceOut, speed: p.speed, freezeFrame: p.freezeFrame, reverse: p.reverse, speedKeyframes: p.speedKeyframes,
        // Each level change stays at the moment it was made for. A cut leaves the ones over the footage it takes on the clip beside it, past its edge.
        ...(levels?.length && { volumeKeyframes: levels.map(k => ({ ...k, time: k.time + look.timelineIn - removed.start - p.timelineIn })) }),
        ...(look.freezeFrame && { volume: p.volume }), audioFadeIn: 0, audioFadeOut: 0, videoFadeIn: 0, videoFadeOut: 0 };
    });
    if (fills.length) {
      // The footage put back runs straight on from the clip before it and into the one after: no fade at either end.
      if (left) { left.audioFadeOut = 0; left.videoFadeOut = 0; }
      if (right && right !== left) { delete right.transitionIn; right.audioFadeIn = 0; right.videoFadeIn = 0; }
    }
    const over = bridged ? [] : laidOver(tracks, index, [...ending, ...starting], footage, removed, fills, frame)
      .flatMap((clip): Clip[] => clip.kind === "media" ? once(track, clip, clip.mediaId, track.id, removed.start) : [clip]);
    for (const clip of [...fills, ...over]) { track.clips.push(clip); index.add(clip); }
  }
}

/**
 * What `base` played on a track over the footage put back, where nothing runs on there from beside it: a line of captions,
 * B-roll, a card, a sound. A caption or a colour the cut took one end of runs on as what is left of it looks now. As when a
 * cut is put back, one moved out of the cut's way is still in the video, and stays there alone.
 */
function laidOver(tracks: ReviewTrack[], index: ReviewTrack, beside: Clip[], base: BaseFootage, removed: TimeRange, fills: MediaClip[], frame: number): Clip[] {
  const from = base.tracks.filter(({ track }) => track.id === index.track.id && track.kind === index.track.kind);
  const bare = subtractRanges([removed], fills.map(f => ({ start: f.timelineIn, end: clipEnd(f) }))).filter(r => r.end - r.start > frame / 2);
  if (!bare.length) return [];
  const over = from.flatMap(t => t.over(removed.start, removed.end)).filter(c => clipEnd(c) > removed.start + EPS && c.timelineIn < removed.end - EPS)
    .filter((c, i, all) => all.findIndex(({ id }) => id === c.id) === i);
  // Captions all taken off since, or made again, are the video's as it is now.
  const captions = from.flatMap(({ track }) => track.kind === "caption" ? [track.clips] : []);
  if (captions.reduce((n, clips) => n + clips.length, 0) > over.length && !captions.some(clips => clips.some(c => index.now.has(c.id)))) return [];
  const moved = (clip: Clip) => tracks.some(({ now }) => now.has(clip.id) || (clip.kind === "media" && [...now.values()].some(c => c.kind === "media"
    && !base.clips.has(c.id) && c.mediaId === clip.mediaId && c.sourceIn < clip.sourceOut - EPS && c.sourceOut > clip.sourceIn + EPS)));
  return over.flatMap(clip => {
    const rest = beside.find(c => index.origin.get(c) === clip.id);
    // What a cut leaves of a caption with none of its words isn't kept, so such a caption went whole.
    const left = !rest && (clip.timelineIn < removed.start - frame && !isBlankCaption(trimTail(clip, removed.start)) || clipEnd(clip) > removed.end + frame && !isBlankCaption(trimHead(clip, removed.end)));
    if (rest ? rest.kind === "media" : left || moved(clip)) return [];
    return bare.flatMap(({ start, end }, i): Clip[] => {
      const at = Math.max(start, clip.timelineIn), to = Math.min(end, clipEnd(clip));
      if (to - at <= EPS) return [];
      const part = { ...trimTail(trimHead(clip, at), to), id: `${clip.id}~back${Math.round(removed.start * 1000)}-${i}` };
      if (part.kind === "caption" && rest?.kind === "caption") return [{ ...part, style: rest.style }];
      return [part.kind === "color" && rest?.kind === "color" ? { ...rest, id: part.id, timelineIn: at, timelineOut: to } : part];
    });
  });
}

/** A colour or a caption that ran across the join runs on through the passage put back: its two halves are one again. */
function bridge(index: ReviewTrack, ending: Clip[], starting: Clip[]): boolean {
  const before = ending.find(c => c.kind !== "media");
  if (!before) return false;
  const origin = index.origin.get(before);
  if (!origin) return false;
  const after = starting.find(c => c !== before && c.kind === before.kind && index.origin.get(c) === origin);
  if (!after || after.kind === "media") return false;
  if (before.kind === "caption" && after.kind === "caption" && (before.words || after.words)) {
    before.words = [...before.words ?? [], ...after.words ?? []];
  }
  before.timelineOut = after.timelineOut;
  index.extended(before);
  index.removed.add(after);
  return true;
}

/** A clip beside the passage, what `base` played of its recording in it, and whether it played there at all, or right up to it. */
interface Beside { track: Track; clip: MediaClip; pieces: Piece[]; there: boolean }

/**
 * The footage that goes back on a track whose clip beside the passage is `look`: what `base` played of its recording
 * there. The voice keeps time: a picture slipped against it since for lip sync is slipped as far there, and a recording
 * laid in since plays as far from it as it does beside the passage now.
 */
function piecesFor(look: MediaClip, isLeft: boolean, beside: Beside[], length: number, frame: number, across = false, media?: ReviewMedia): Piece[] {
  const own = beside.find(s => s.clip === look);
  const sounding = (s: Beside) => !s.track.muted && s.clip.volume > 0;
  // Footage that plays its own sound keeps its own time.
  if (own && sounding(own)) return own.pieces;
  // A recording laid in since: only footage that ran up to the passage can run on through it.
  const known = own?.there;
  if (!known && !isLeft) return [];
  const asset = !known ? media?.get(look.mediaId) : undefined;
  // A graphic added after the cut that ended right at the join is not a continuous recording: leave it
  // stopped there so the following shot or any restored original footage can fill the gap instead.
  if (!known && !across && asset?.kind === "graphic") return [];
  const limit = !known && !look.freezeFrame && asset?.duration !== undefined && asset.duration > 0 ? asset.duration : undefined;
  const bound = (pieces: Piece[]) => limit === undefined ? pieces : pieces.flatMap(p => {
    if (p.freezeFrame || p.reverse || p.sourceOut <= limit + EPS) return [p];
    if (p.sourceIn >= limit - EPS) return [];
    if (p.speedKeyframes?.length) {
      const end = sourceToTimeline(p, limit);
      return end > p.timelineIn + EPS ? [trimTail(p, end) as Piece] : [];
    }
    return [{ ...p, sourceOut: limit }];
  });
  const itself = known ? own!.pieces : bound([runningOn(look, length)]);
  // What is held, backwards or on a ramp is in step with nothing, and neither is a graphic that runs across the join.
  if (!straightOn(look) || (!known && across)) return itself;
  const now = (clip: MediaClip) => isLeft ? clip.sourceOut : clip.sourceIn;
  /** Where `base` was in a clip's recording at this edge of the passage. */
  const then = ({ pieces }: Beside) => isLeft ? pieces.find(p => p.timelineIn < EPS)?.sourceIn : pieces.find(p => clipEnd(p) > length - EPS)?.sourceOut;
  // A sound that ended inside the passage can't say where a recording laid in since is in the rest of it.
  const through = ({ pieces }: Beside) => pieces.reduce((sum, p) => sum + clipDuration(p), 0) > length - frame;
  const same = beside.filter(s => straightOn(s.clip) && (s.clip.speed ?? 1) === (look.speed ?? 1) && (known ? then(s) !== undefined : through(s)));
  const clock = same.find(s => sounding(s) && s.clip.mediaId === look.mediaId) ?? same.find(sounding)
    ?? same.find(s => s.clip.mediaId === look.mediaId) ?? same[0];
  if (!clock || clock === own) return itself;
  const apart = now(look) - now(clock.clip);
  if (!known) return bound(further(clock.pieces, apart));
  // The same recording further off than lip sync slips it isn't playing in step with the voice beside the passage (a
  // picture held over a cut, say), so it plays what `base` played there.
  const from = then(own!), slip = from === undefined ? 0 : apart - (from - then(clock)!);
  return Math.abs(slip) <= MAX_PICTURE_OFFSET + EPS ? further(itself, slip) : itself;
}

/** The same stretches, `by` seconds further into the recording. */
function further(pieces: Piece[], by: number): Piece[] {
  return pieces.flatMap(p => {
    const sourceIn = Math.max(0, p.sourceIn + by), sourceOut = p.sourceOut + by;
    return sourceOut > sourceIn ? [{ ...p, timelineIn: p.timelineIn + (sourceIn - p.sourceIn - by) / (p.speed ?? 1), sourceIn, sourceOut }] : [];
  });
}

/** `clip` playing on past its end as it does up to there: straight on, held on its frame, backwards or at its ramp's speed. */
function runningOn(clip: MediaClip, length: number): Piece {
  const end = clipEnd(clip), to = sourceAt(clip, end + length);
  const longer = clip.freezeFrame ? { sourceOut: clip.sourceOut + length * (clip.speed ?? 1) } : clip.reverse ? { sourceIn: Math.max(0, to) } : { sourceOut: to };
  return { ...trimHead({ ...clip, ...longer }, end), timelineIn: 0 };
}

/**
 * What `base` played of a recording through `removed`, from the track most like `track` first, and from its other tracks
 * where that one had none of it (a voice that had a track of its own for part of the video, and played with the picture
 * for the rest).
 */
function basePieces(base: BaseTrack[], mediaId: string, track: Track, removed: TimeRange, frame: number): Piece[] {
  const rank = (t: Track) => t.id === track.id ? 0 : t.kind === track.kind ? 1 : 2;
  const candidates = base.map(({ track, over }) => ({ track, clips: over(removed.start, removed.end).filter(playing)
    .filter(c => c.mediaId === mediaId && clipEnd(c) > removed.start + EPS && c.timelineIn < removed.end - EPS) }))
    .filter(candidate => candidate.clips.length).sort((a, b) => rank(a.track) - rank(b.track));
  const pieces: Piece[] = [];
  let covered: TimeRange[] = [];
  for (const from of candidates) {
    const found: TimeRange[] = [];
    for (const clip of from.clips) {
      // A crossfade starts a shot's sound a frame before its picture.
      const opens = clip.timelineIn > removed.start - frame && clipEnd(clip) > removed.end + EPS;
      let open: TimeRange[] = [{ start: Math.max(clip.timelineIn, removed.start), end: Math.min(clipEnd(clip), removed.end) }];
      for (const c of covered) open = open.flatMap(o => c.end <= o.start || c.start >= o.end ? [o]
        : [{ start: o.start, end: c.start }, { start: c.end, end: o.end }].filter(q => q.end - q.start > EPS));
      for (const { start, end } of open) {
        pieces.push({ ...trimTail(trimHead(clip, start), end), timelineIn: start - removed.start, opens, from: from.track.id });
        found.push({ start, end });
      }
    }
    covered = [...covered, ...found];
  }
  return pieces.sort((a, b) => a.timelineIn - b.timelineIn);
}

/** Whether every moment `base` plays is at the same time on `copy`. */
function sameClock(base: Timeline, copy: Timeline, fps: number): boolean {
  if (Math.abs(timelineDuration(base) - timelineDuration(copy)) > 1 / fps) return false;
  const map = sourceTimeMap(base, copy, fps);
  /** A held frame is one picture all through, in however many pieces the copy has it. */
  const held = (clip: MediaClip, t: number) => !!clip.freezeFrame && copy.tracks.some(track => track.clips.some(c => playing(c) && c.freezeFrame
    && c.mediaId === clip.mediaId && Math.abs(c.sourceIn - clip.sourceIn) < 0.5 / fps && c.timelineIn <= t && clipEnd(c) > t));
  for (const track of base.tracks) for (const clip of track.clips) {
    if (!playing(clip) || track.kind === "caption") continue;
    for (const part of [0.1, 0.5, 0.9]) {
      const t = clip.timelineIn + (clipEnd(clip) - clip.timelineIn) * part;
      const at = map(t);
      if ((at === null || Math.abs(at - t) > 1 / fps) && !held(clip, t)) return false;
    }
  }
  return true;
}
