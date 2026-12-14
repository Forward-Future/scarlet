import type { TimeRange } from "./schemaBase.js";
import type { Clip, MediaClip, Timeline, Track } from "./timelineSchema.js";
import { shiftClip, straightenCrossfades, trimHead, trimTail } from "./ops.js";
import { firstIndex, intervalCandidates } from "./intervals.js";
import { clipDuration, clipEnd, mainFootage, timelineDuration } from "./time.js";
import { sphericalCameraAt } from "./sphericalCamera.js";
import { CUT_LEAD_SECONDS, CUT_TAIL_SECONDS } from "./cutReview.js";
import { MAX_PICTURE_OFFSET } from "./pictureSync.js";
import { sourceTimeMap } from "./timeMap.js";

/** A stretch of footage to lay back, `offset` seconds into the passage put back. */
interface Piece { offset: number; sourceIn: number; sourceOut: number; speed: number }
/** A stretch of `base`'s clock: footage the latest version plays `shift` seconds later, or footage it left out. */
type Segment = { start: number; end: number; shift: number | null };

const EPS = 1e-6;
const playing = (clip: Clip): clip is MediaClip => clip.kind === "media" && clip.enabled !== false;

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
 * with the footage beside it; a colour or a caption that ran across the join runs on through it. It answers nothing
 * where `base`'s clock can't be kept (a passage retimed since), so the caller keeps `base`.
 */
export function reviewCopy(base: Timeline, head: Timeline, fps: number): Timeline | undefined {
  if (base.version && base.version === head.version) return head;
  const segments = segmentsOf(base, head, fps);
  if (!segments.some(s => s.shift !== null)) return;
  // Nothing left out and nothing moved: the latest version reads as it is.
  if (segments.every(s => s.shift !== null && Math.abs(s.shift) < 0.5 / fps)) return sameClock(base, head, fps) ? head : undefined;
  const footage = footageOf(base);
  const copy = layOut(head, segments, fps, () => footage);
  return sameClock(base, copy, fps) ? copy : undefined;
}

/** Footage a cut took out of `base`, and where `head` joins over it. */
export interface CutPassage { base: Timeline; removed: TimeRange; at: number }

/**
 * The latest video with the footage of these cuts put back at their joins, and nothing else about it changed. It's for a
 * cut whose earlier version no longer runs beside the latest one (`cutsLineUp`): a shot next to it was made longer, or
 * footage before it moved. `removed` is each passage on it, in the order given; a join holds one passage at most.
 */
export function putBackPassages(head: Timeline, passages: readonly CutPassage[], fps: number): { timeline: Timeline; removed: TimeRange[] } {
  const segments: Segment[] = [], footage = new Map<Segment, BaseFootage>();
  const removed: TimeRange[] = [], edges = pictureEdges(head);
  // The video's sound can end a frame after its picture: the footage follows the picture.
  const joins = passages.map(p => nearestEdge(edges, p.at, 1.5 / fps));
  let from = 0, added = 0;
  for (const i of passages.map((_, i) => i).sort((a, b) => joins[a]! - joins[b]!)) {
    const { base, removed: cut } = passages[i]!;
    const start = joins[i]! + added, length = cut.end - cut.start;
    if (start > from) segments.push({ start: from, end: start, shift: -added });
    const back: Segment = { start, end: start + length, shift: null };
    segments.push(back);
    footage.set(back, footageOf(base, cut, start - cut.start));
    removed[i] = { start: back.start, end: back.end };
    from = back.end;
    added += length;
  }
  const end = timelineDuration(head) + added;
  if (end > from) segments.push({ start: from, end, shift: -added });
  return { timeline: layOut(head, segments, fps, s => footage.get(s)!), removed };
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
  const main = mainFootage(before)?.clips.filter(playing) ?? [];
  /** Footage beside the cut `head` plays somewhere else now: its join jumps over a passage that only moved. */
  const moved = (from: number, to: number) => to - from > 1.5 / fps && main.some(c => {
    const a = Math.max(from, c.timelineIn), b = Math.min(to, clipEnd(c));
    return b - a > 1 / fps && forth((a + b) / 2) !== null;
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

interface BaseFootage { tracks: BaseTrack[]; media: Set<string> }

/** What `base` plays, or what it plays through `passage`, `shift` seconds later. */
function footageOf(base: Timeline, passage?: TimeRange, shift = 0): BaseFootage {
  const tracks = base.tracks.map(track => {
    const clips = track.clips.filter(playing);
    const shown = passage ? clips.filter(c => clipEnd(c) > passage.start && c.timelineIn < passage.end).map(c => ({ ...c, timelineIn: c.timelineIn + shift })) : clips;
    return { track, over: intervalCandidates(shown, c => c.timelineIn, clipEnd) };
  });
  return { tracks, media: new Set(base.tracks.flatMap(track => track.clips.filter(playing).map(clip => clip.mediaId))) };
}

/** `head` laid out in `segments`, with the footage each passage it left out had put back on every track. */
function layOut(head: Timeline, segments: Segment[], fps: number, footage: (passage: Segment) => BaseFootage): Timeline {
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
      for (const clip of overlaps(from, to)) {
        if (clipEnd(clip) <= from + EPS || clip.timelineIn >= to - EPS) continue;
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
    indexed.push(indexReviewTrack(target, laid, near));
  }
  for (const s of segments) if (s.shift === null) {
    const base = footage(s);
    putBackPassage(indexed, base.tracks, base.media, { start: s.start, end: s.end });
  }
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
        !last.keyframes?.length && !clip.keyframes?.length && !last.audioFadeOut && !last.videoFadeOut && !clip.audioFadeIn && !clip.videoFadeIn &&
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

type ReviewTrack = ReturnType<typeof indexReviewTrack>;
interface BaseTrack { track: Track; over: (start: number, end: number) => MediaClip[] }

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
    const at = toHead((start + stop) / 2);
    const shift = at === null ? null : at - (start + stop) / 2;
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

function putBackPassage(tracks: ReviewTrack[], base: BaseTrack[], baseMedia: Set<string>, removed: TimeRange) {
  const sides = tracks.map(index => {
    const ending = index.ending(removed.start), starting = index.starting(removed.end);
    let left: MediaClip | undefined;
    for (const clip of ending) if (playing(clip) && (!left || clipEnd(clip) >= clipEnd(left))) left = clip;
    return { index, track: index.track, left, right: starting.find(playing), ending, starting };
  });
  // Clips beside the passage that play recordings `base` has: footage on other tracks keeps in step with them.
  const beside = (pick: "left" | "right") => sides.flatMap(side => side[pick] && baseMedia.has(side[pick]!.mediaId) ? [{ track: side.track, clip: side[pick]! }] : []);
  const anchors = { left: beside("left"), right: beside("right") };
  for (const { index, track, left, right, ending, starting } of sides) {
    bridge(index, ending, starting);
    const look = left ?? right;
    const pieces = look ? piecesFor(track, look, look === left, base, baseMedia, look === left ? anchors.left : anchors.right, removed) : [];
    const fills = pieces.filter(p => p.sourceOut - p.sourceIn > EPS).map((p, i): MediaClip => {
      const { keyframes: _keyframes, transitionIn: _transitionIn, sphericalCamera, ...rest } = look!;
      return { ...rest, id: `${look!.id}~back${Math.round(removed.start * 1000)}-${i}`, timelineIn: removed.start + p.offset,
        ...(sphericalCamera && { sphericalCamera: sphericalCameraAt(sphericalCamera, look === left ? clipDuration(look!) : 0) }),
        sourceIn: p.sourceIn, sourceOut: p.sourceOut, speed: p.speed, audioFadeIn: 0, audioFadeOut: 0, videoFadeIn: 0, videoFadeOut: 0 };
    });
    if (!fills.length) continue;
    // The footage put back runs straight on from the clip before it and into the one after: no fade at either end.
    if (left) { left.audioFadeOut = 0; left.videoFadeOut = 0; }
    if (right && right !== left) { delete right.transitionIn; right.audioFadeIn = 0; right.videoFadeIn = 0; }
    for (const fill of fills) { track.clips.push(fill); index.add(fill); }
  }
}

/** A colour or a caption that ran across the join runs on through the passage put back: its two halves are one again. */
function bridge(index: ReviewTrack, ending: Clip[], starting: Clip[]) {
  const before = ending.find(c => c.kind !== "media");
  if (!before) return;
  const origin = index.origin.get(before);
  if (!origin) return;
  const after = starting.find(c => c !== before && c.kind === before.kind && index.origin.get(c) === origin);
  if (!after || after.kind === "media") return;
  if (before.kind === "caption" && after.kind === "caption" && (before.words || after.words)) {
    before.words = [...before.words ?? [], ...after.words ?? []];
  }
  before.timelineOut = after.timelineOut;
  index.extended(before);
  index.removed.add(after);
}

/**
 * The footage that goes back on a track whose clip beside the passage is `look`. The voice keeps time: it plays what
 * `base` played there, and a picture slipped against it for lip sync, or a recording laid in since, plays as far from
 * it as it does beside the passage now.
 */
function piecesFor(track: Track, look: MediaClip, isLeft: boolean, base: BaseTrack[], baseMedia: Set<string>,
  beside: { track: Track; clip: MediaClip }[], removed: TimeRange): Piece[] {
  const known = baseMedia.has(look.mediaId);
  // A recording laid in since: only footage that ran up to the passage can run on through it.
  if (!known && !isLeft) return [];
  const speed = look.speed ?? 1;
  const sounding = (s: { track: Track; clip: MediaClip }) => s.track.kind === "audio" && !s.track.muted && s.clip.volume > 0;
  const same = beside.filter(s => (s.clip.speed ?? 1) === speed);
  const clock = same.find(s => sounding(s) && s.clip.mediaId === look.mediaId) ?? same.find(sounding)
    ?? same.find(s => s.clip.mediaId === look.mediaId) ?? same[0];
  const shift = clock && clock.clip !== look ? isLeft ? look.sourceOut - clock.clip.sourceOut : look.sourceIn - clock.clip.sourceIn : undefined;
  // The same recording further off than lip sync slips it isn't playing in step with the voice beside the passage (a
  // picture held over a cut, say), so it plays what `base` played there.
  const inStep = shift !== undefined && (clock!.clip.mediaId !== look.mediaId || Math.abs(shift) <= MAX_PICTURE_OFFSET + EPS);
  if (clock && shift !== undefined && inStep) {
    return basePieces(base, clock.clip.mediaId, clock.track, removed).flatMap(p => {
      const sourceIn = Math.max(0, p.sourceIn + shift), sourceOut = p.sourceOut + shift;
      return sourceOut > sourceIn ? [{ ...p, offset: p.offset + (sourceIn - p.sourceIn - shift) / p.speed, sourceIn, sourceOut }] : [];
    });
  }
  if (known) return basePieces(base, look.mediaId, track, removed);
  return [{ offset: 0, sourceIn: look.sourceOut, sourceOut: look.sourceOut + (removed.end - removed.start) * speed, speed }];
}

/**
 * What `base` played of a recording through `removed`, from the track most like `track` first, and from its other tracks
 * where that one had none of it (a voice that had a track of its own for part of the video, and played with the picture
 * for the rest).
 */
function basePieces(base: BaseTrack[], mediaId: string, track: Track, removed: TimeRange): Piece[] {
  const rank = (t: Track) => t.id === track.id ? 0 : t.kind === track.kind ? 1 : 2;
  const candidates = base.map(({ track, over }) => ({ track, clips: over(removed.start, removed.end)
    .filter(c => c.mediaId === mediaId && clipEnd(c) > removed.start + EPS && c.timelineIn < removed.end - EPS) }))
    .filter(candidate => candidate.clips.length).sort((a, b) => rank(a.track) - rank(b.track));
  const pieces: Piece[] = [];
  let covered: TimeRange[] = [];
  for (const from of candidates) {
    const found: TimeRange[] = [];
    for (const clip of from.clips) {
      const speed = clip.speed ?? 1;
      let open: TimeRange[] = [{ start: Math.max(clip.timelineIn, removed.start), end: Math.min(clipEnd(clip), removed.end) }];
      for (const c of covered) open = open.flatMap(o => c.end <= o.start || c.start >= o.end ? [o]
        : [{ start: o.start, end: c.start }, { start: c.end, end: o.end }].filter(q => q.end - q.start > EPS));
      for (const { start, end } of open) {
        const sourceIn = clip.sourceIn + (start - clip.timelineIn) * speed;
        pieces.push({ offset: start - removed.start, sourceIn, sourceOut: sourceIn + (end - start) * speed, speed });
        found.push({ start, end });
      }
    }
    covered = [...covered, ...found];
  }
  return pieces.sort((a, b) => a.offset - b.offset);
}

/** Whether every moment `base` plays is at the same time on `copy`. */
function sameClock(base: Timeline, copy: Timeline, fps: number): boolean {
  if (Math.abs(timelineDuration(base) - timelineDuration(copy)) > 1 / fps) return false;
  const map = sourceTimeMap(base, copy, fps);
  for (const track of base.tracks) for (const clip of track.clips) {
    if (!playing(clip) || track.kind === "caption") continue;
    for (const part of [0.1, 0.5, 0.9]) {
      const t = clip.timelineIn + (clipEnd(clip) - clip.timelineIn) * part;
      const at = map(t);
      if (at === null || Math.abs(at - t) > 1 / fps) return false;
    }
  }
  return true;
}
