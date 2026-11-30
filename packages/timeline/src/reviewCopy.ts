import type { TimeRange } from "./schemaBase.js";
import type { Clip, MediaClip, Timeline, Track } from "./timelineSchema.js";
import { shiftClip, straightenCrossfades, trimHead, trimTail } from "./ops.js";
import { clipEnd, timelineDuration } from "./time.js";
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
  const near = 0.5 / fps;
  const source = structuredClone(head);
  // A crossfade on a join that comes apart goes back to the straight cut at its centre, as when the cut is put back.
  for (const track of source.tracks) for (const s of segments) if (s.shift !== null) {
    straightenCrossfades(track, s.start + s.shift, s.start + s.shift);
    straightenCrossfades(track, s.end + s.shift, s.end + s.shift);
  }
  const copy: Timeline = { ...source, tracks: [], markers: [] };
  for (const track of source.tracks) {
    const used = new Map<string, number>();
    const laid: { clip: Clip; origin: string }[] = [];
    for (const s of segments) {
      if (s.shift === null) continue;
      const from = s.start + s.shift, to = s.end + s.shift;
      for (const clip of track.clips) {
        if (clipEnd(clip) <= from + EPS || clip.timelineIn >= to - EPS) continue;
        let piece: Clip = clip.timelineIn < from ? trimHead(clip, from) : clip;
        if (clipEnd(piece) > to + EPS) piece = trimTail(piece, to);
        piece = shiftClip(piece, -s.shift);
        const n = used.get(clip.id) ?? 0;
        used.set(clip.id, n + 1);
        laid.push({ clip: n ? { ...piece, id: `${clip.id}~${n}` } : piece, origin: clip.id });
      }
    }
    copy.tracks.push({ ...track, clips: laid.map(l => l.clip) });
    origins.set(copy.tracks.at(-1)!, laid);
  }
  for (const s of segments) if (s.shift === null) putBackPassage(copy, base, { start: s.start, end: s.end }, near);
  for (const track of copy.tracks) track.clips = rejoin(track.clips.sort((a, b) => a.timelineIn - b.timelineIn), near);
  copy.markers = source.markers.flatMap(m => {
    const time = onBase(segments, m.time, "right");
    if (time === null) return [];
    const end = m.end === undefined ? undefined : onBase(segments, m.end, "left");
    return [{ ...m, time, ...(m.end !== undefined && { end: end !== null && end !== undefined && end >= time ? end : time }) }];
  });
  return sameClock(base, copy, fps) ? copy : undefined;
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
        Math.abs(clip.timelineIn - clipEnd(last)) <= near && Math.abs(clip.sourceIn - last.sourceOut) <= near * clip.speed && look(last) === look(clip)) {
      out[out.length - 1] = { ...last, sourceOut: clip.sourceOut, audioFadeOut: clip.audioFadeOut, videoFadeOut: clip.videoFadeOut };
    } else out.push(clip);
  }
  return out;
}

/** Which clip of `head` each clip laid on a track of the copy came from, so a colour split by a passage is one again. */
const origins = new WeakMap<Track, { clip: Clip; origin: string }[]>();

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

function putBackPassage(copy: Timeline, base: Timeline, removed: TimeRange, near: number) {
  const baseMedia = new Set(base.tracks.flatMap(track => track.clips.filter(playing).map(clip => clip.mediaId)));
  const sides = copy.tracks.map(track => {
    let left: MediaClip | undefined, right: MediaClip | undefined;
    for (const clip of track.clips) {
      if (!playing(clip)) continue;
      const end = clipEnd(clip);
      if (Math.abs(end - removed.start) <= near && (!left || end >= clipEnd(left))) left = clip;
      if (Math.abs(clip.timelineIn - removed.end) <= near && !right) right = clip;
    }
    return { track, left, right };
  });
  // Clips beside the passage that play recordings `base` has: footage on other tracks keeps in step with them.
  const beside = (pick: "left" | "right") => sides.flatMap(side => side[pick] && baseMedia.has(side[pick]!.mediaId) ? [{ track: side.track, clip: side[pick]! }] : []);
  const anchors = { left: beside("left"), right: beside("right") };
  for (const { track, left, right } of sides) {
    bridge(track, removed, near);
    const look = left ?? right;
    const pieces = look ? piecesFor(track, look, look === left, base, baseMedia, look === left ? anchors.left : anchors.right, removed) : [];
    const fills = pieces.filter(p => p.sourceOut - p.sourceIn > EPS).map((p, i): MediaClip => {
      const { keyframes: _keyframes, transitionIn: _transitionIn, ...rest } = look!;
      return { ...rest, id: `${look!.id}~back${Math.round(removed.start * 1000)}-${i}`, timelineIn: removed.start + p.offset,
        sourceIn: p.sourceIn, sourceOut: p.sourceOut, speed: p.speed, audioFadeIn: 0, audioFadeOut: 0, videoFadeIn: 0, videoFadeOut: 0 };
    });
    if (!fills.length) continue;
    // The footage put back runs straight on from the clip before it and into the one after: no fade at either end.
    track.clips = track.clips.map(clip => {
      if (clip === left) return { ...left, audioFadeOut: 0, videoFadeOut: 0 };
      if (clip !== right) return clip;
      const { transitionIn: _transitionIn, ...plain } = right;
      return { ...plain, audioFadeIn: 0, videoFadeIn: 0 };
    });
    track.clips.push(...fills);
  }
}

/** A colour or a caption that ran across the join runs on through the passage put back: its two halves are one again. */
function bridge(track: Track, removed: TimeRange, near: number) {
  const laid = origins.get(track);
  const originOf = (clip: Clip) => laid?.find(l => l.clip === clip)?.origin;
  const before = track.clips.find(c => c.kind !== "media" && Math.abs(c.timelineOut - removed.start) <= near);
  if (!before || before.kind === "media") return;
  const after = track.clips.find(c => c !== before && c.kind === before.kind && Math.abs(c.timelineIn - removed.end) <= near && originOf(c) === originOf(before));
  if (!after || after.kind === "media" || !originOf(before)) return;
  const words = before.kind === "caption" && after.kind === "caption" && (before.words || after.words) ? { words: [...before.words ?? [], ...after.words ?? []] } : {};
  const joined = { ...before, timelineOut: after.timelineOut, ...words } as Clip;
  track.clips = track.clips.filter(c => c !== after).map(c => c === before ? joined : c);
  if (laid) {
    const entry = laid.find(l => l.clip === before);
    if (entry) entry.clip = joined;
  }
}

/**
 * The footage that goes back on a track whose clip beside the passage is `look`. The voice keeps time: it plays what
 * `base` played there, and a picture slipped against it for lip sync, or a recording laid in since, plays as far from
 * it as it does beside the passage now.
 */
function piecesFor(track: Track, look: MediaClip, isLeft: boolean, base: Timeline, baseMedia: Set<string>,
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
function basePieces(base: Timeline, mediaId: string, track: Track, removed: TimeRange): Piece[] {
  const over = (t: Track) => t.clips.filter((c): c is MediaClip => playing(c) && c.mediaId === mediaId && clipEnd(c) > removed.start + EPS && c.timelineIn < removed.end - EPS);
  const rank = (t: Track) => t.id === track.id ? 0 : t.kind === track.kind ? 1 : 2;
  const candidates = base.tracks.filter(t => over(t).length).sort((a, b) => rank(a) - rank(b));
  const pieces: Piece[] = [];
  let covered: TimeRange[] = [];
  for (const from of candidates) {
    const found: TimeRange[] = [];
    for (const clip of over(from)) {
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
