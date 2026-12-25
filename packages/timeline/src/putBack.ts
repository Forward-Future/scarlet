import { isBlankCaption } from "./captions.js";
import type { MediaAsset } from "./mediaSchema.js";
import type { TimeRange } from "./schemaBase.js";
import type { Clip, Effect, MediaClip, Timeline, Track } from "./timelineSchema.js";
import { plays, SOUND_EFFECTS } from "./audible.js";
import { detachedAudioClip } from "./builders.js";
import { firstIndex, intervalCandidates } from "./intervals.js";
import { crossfadeJoins, type JoinFade } from "./joinCrossfade.js";
import { mergeItems } from "./mergeItems.js";
import { clipOver } from "./mergeSave.js";
import { applyOps, CROSSFADE_TOL, shiftClip, splitFrom, straightenCrossfades, trimHead, trimTail, type TimelineOp } from "./ops.js";
import { MAX_PICTURE_OFFSET } from "./pictureSync.js";
import { inSync } from "./splitJoin.js";
import { makeTimeMap, unplayedRanges } from "./timeMap.js";
import { clipDuration, clipEnd, mainFootage, sourceAt, sourceToTimeline, timelineDuration, uniqueId } from "./time.js";
import { shiftSphericalCamera } from "./sphericalCamera.js";

const onRamp = (clip: MediaClip) => !!clip.speedKeyframes?.length && !clip.reverse && !clip.freezeFrame;
/** How long `clip` would play on past its end to reach `source` in its recording: at its speed, or along its ramp. */
export const playsOnTo = (clip: MediaClip, source: number) => onRamp(clip) ? sourceToTimeline(clip, source) - clipEnd(clip) : (source - clip.sourceOut) / clip.speed;
/** How much sooner `clip` would start to play from `source` in its recording. */
export const startsSooner = (clip: MediaClip, source: number) => onRamp(clip) ? clip.timelineIn - sourceToTimeline(clip, source) : (clip.sourceIn - source) / clip.speed;
/** Where in its recording `clip` ends with that edge `by` seconds later. */
const endsAt = (clip: MediaClip, by: number) => onRamp(clip) ? sourceAt(clip, clipEnd(clip) + by) : clip.sourceOut + by * clip.speed;
/** Where it starts with that edge `by` seconds later. */
export const startsAt = (clip: MediaClip, by: number) => onRamp(clip) ? sourceAt(clip, clip.timelineIn + by) : clip.sourceIn + by * clip.speed;
/** How much of the footage between two clips of a recording stays out with the edges of the cut there moved this far. */
export const staysOut = (left: MediaClip, right: MediaClip, deltaStart: number, deltaEnd: number) => (startsAt(right, deltaEnd) - endsAt(left, deltaStart)) / left.speed;
/** How long the footage missing between two clips of a recording lasts: along the ramp both are on, else at their speed. */
export function missingBetween(left: MediaClip, right: MediaClip): number {
  const along = playsOnTo(left, right.sourceIn);
  return Math.abs(along - startsSooner(right, left.sourceOut)) < 1e-3 ? along : (right.sourceIn - left.sourceOut) / left.speed;
}

/**
 * The timeline with the footage a cut took out put back at its join, and every other edit as it was. A cut leaves two
 * clips of one recording meeting at `at`, the second starting `length` seconds of footage after the first ends; that
 * footage goes back between them, and everything after the join moves along. Clips that look the same either side are
 * one clip again, as before the cut; where a later edit gave them different looks they stay two, and the footage put
 * back takes the look of the clip before it.
 *
 * `original` is the version the cut was made on and where its footage starts there: only it knows what else the cut took.
 * With it, footage that played in more than one shot goes back to the shots that played it, of whichever recording
 * (`ownShots`), what was cut off the very start or end of the video goes back on the shot there (`outerShot`), and what
 * lay over the footage comes back with it (`putBackOver`).
 *
 * It answers nothing where the join isn't that simple (a clip laid across it or a transition put on it since, a clip before
 * it that was held, turned round or changed speed since, or, without `original`, another recording after it), or where
 * something the original had there can't go back as it was, so the caller can ask Scarlet instead. A plain colour laid
 * across it (`isFill`) runs on over the footage put back. `apart` names a clip after the join, by its id, that stays a clip
 * of its own even where it looks the same as the one before it.
 */
export function putBackCut(head: Timeline, at: number, length: number, fps: number, original?: OriginalCut, apart?: (right: string) => boolean): Timeline | undefined {
  const tl = structuredClone(head);
  const near = 0.5 / fps;
  const played: PlayedThen = new Map();
  /** What meets the join on each track: the clips either side, with the footage put back on them, and `until` where the one before it plays on to. */
  const sides: Array<{ track: Track; fills: Set<Clip>; left?: Clip; right?: Clip; joined?: MediaClip; sooner?: MediaClip; until?: MediaClip; dropped?: Clip }> = [];
  // What was cut off the very start or end of the video goes back on the one shot there.
  const outer = !!original && (at <= near ? original.start <= near
    : at >= timelineDuration(head) - near && original.start + length >= timelineDuration(original.timeline) - near);
  let restored = 0;
  for (const track of tl.tracks) {
    // A crossfade (or cleaned asymmetric audio fade overlap) on the join goes back to the straight cut at `at`.
    straightenCrossfades(track, at, at);
    straightenAsymmetricJoinAudio(track, at, near);
    const ends: Clip[] = [], starts: Clip[] = [], fills = new Set<Clip>();
    for (const clip of track.clips) {
      const end = clipEnd(clip);
      if (Math.abs(clip.timelineIn - at) <= near) starts.push(clip);
      else if (Math.abs(end - at) <= near) ends.push(clip);
      else if (clip.timelineIn < at && end > at) {
        if (!isFill(clip)) return;
        fills.add(clip);
      }
    }
    if (ends.length > 1 || starts.length > 1) return;
    const left = ends[0], right = starts[0];
    let joined: MediaClip | undefined, sooner: MediaClip | undefined, until: MediaClip | undefined, dropped: Clip | undefined;
    // Captions and colours that meet there play no footage: how they went on is up to `putBackOver`.
    const laid = original && left && right && left.kind !== "media" && right.kind !== "media";
    if (left && right && !laid) {
      if (left.kind !== "media" || right.kind !== "media") return;
      const own = original && ownShots(original, track, left, right, length, near, played);
      // A transition stays on the shot that came in with it. One put on the cut since goes with it, or on to another join.
      const then = own && played.get(right.id);
      if (own === null || (right.transitionIn && !(then?.kind === "media" && alike(right.transitionIn, then.transitionIn, near)))) return;
      restored++;
      if (own) {
        ({ joined, sooner } = own);
        until = joined;
        // One picture held on both sides of the join was one shot, and is one again where they look the same.
        const held = left.freezeFrame && then?.kind === "media" && then.timelineIn < original!.start - near && reachTo(sooner, then, "start", clipDuration(left), near);
        if (held && !apart?.(right.id) && alike(unplaced(left), unplaced(held), near)) {
          joined = { ...left, sourceOut: held.sourceOut, audioFadeOut: held.audioFadeOut, videoFadeOut: held.videoFadeOut };
          sooner = undefined;
          dropped = right;
          played.set(left.id, then);
        }
      } else {
        // One shot played all of it, or nothing says which did: it has to run on from the one to the other.
        const back = !!left.reverse, [edge, opens] = back ? ["sourceIn", "sourceOut"] as const : ["sourceOut", "sourceIn"] as const;
        if (left.mediaId !== right.mediaId || left.speed !== right.speed || left.freezeFrame || !!right.reverse !== back
          || Math.abs((back ? (left.sourceIn - right.sourceOut) / left.speed : playsOnTo(left, right.sourceIn)) - length) > 1 / fps) return;
        joined = until = { ...left, [edge]: right[opens], audioFadeOut: 0, videoFadeOut: 0 };
        if (!apart?.(right.id) && !left.sphericalCamera?.keyframes?.length && alike(unplaced(left), unplaced(right), near)) {
          joined = { ...until, [edge]: right[edge], audioFadeOut: right.audioFadeOut, videoFadeOut: right.videoFadeOut,
            ...(right.splitEdit && { splitEdit: { ...left.splitEdit, ...right.splitEdit } }) };
          dropped = right;
        }
      }
    } else if (outer && (left ?? right)?.kind === "media") {
      const back = outerShot(original!, track, (left ?? right) as MediaClip, left ? "left" : "right", length, near, played);
      if (back === null) return;
      if (left) joined = until = back;
      else sooner = back;
    }
    sides.push({ track, fills, left, right, joined, sooner, until, dropped });
  }
  if (!restored && !outer) return;
  for (const { track, left, right, sooner, until } of sides) {
    if (track.kind !== "video") continue;
    for (const [side, picture, to] of [["left", left, until], ["right", right, sooner]] as const) {
      if (!to || picture?.kind !== "media" || plays(track, picture)) continue;
      for (const own of sides) {
        const sound = own[side];
        if (own[side === "left" ? "right" : "left"] || own.joined || own.sooner || !isSoundOf(own.track, sound, picture)) continue;
        const edge = side === "left" ? "end" : "start", was = played.get(picture.id);
        // On that track already when the cut was made, it goes back as its own clip there was: that needn't start or end with its picture.
        const on = original?.timeline.tracks.find(t => t.id === own.track.id);
        const then = on && clipThen(original!, on, sound, side, side === "left" ? original!.start : original!.start + length, near)?.was;
        const by = !then ? clipDuration(to) - clipDuration(picture) : side === "left" ? clipEnd(then) - original!.start : original!.start + length - then.timelineIn;
        const next = by <= length + near ? reachTo(sound, then ?? to, edge, by, near) : undefined;
        if (!next) return;
        if (side === "left") own.joined = next;
        else own.sooner = { ...next, timelineIn: to.timelineIn + (then && was ? then.timelineIn - was.timelineIn : 0) };
        if (then ?? was) played.set(sound.id, (then ?? was)!);
      }
    }
  }
  for (const { track, fills, left, right, joined, sooner, dropped } of sides) {
    track.clips = track.clips.flatMap(clip => {
      if (clip === dropped) return [];
      if (clip === left && joined) return [joined];
      if (fills.has(clip) && clip.kind === "color") return [{ ...clip, timelineOut: clip.timelineOut + length }];
      if (clip.timelineIn < at - near) return [clip];
      if (clip === right && sooner) return [sooner];
      const moved = shiftClip(clip, length);
      // The clip after the join starts where the footage put back ends, with no fade in: the picture and sound run on.
      return [clip === right && joined && moved.kind === "media" ? { ...moved, timelineIn: clipEnd(joined), audioFadeIn: 0, videoFadeIn: 0 } : moved];
    });
  }
  for (const m of tl.markers) {
    if (m.end !== undefined && (m.end > at + near || m.time >= at - near)) m.end += length;
    if (m.time >= at - near) m.time += length;
  }
  return !original || putBackOver(tl, head, original, at, length, near, played) ? tl : undefined;
}

/**
 * Whether a clip is the sound of `picture`, which is silent itself: a J or L cut at the picture's other end has put it on
 * an audio track of its own. A join there on the picture alone is its sound's too, and footage put back on the picture
 * plays on it. It still is where it has been muted, which can be undone.
 */
const isSoundOf = (track: Track, clip: Clip | undefined, picture: MediaClip): clip is MediaClip =>
  track.kind === "audio" && clip?.kind === "media" && inSync(clip, picture);

/** The version a cut was made on, where the footage it took out starts there, and the video as it first left it. */
interface OriginalCut { timeline: Timeline; start: number; made?: Timeline }
/** The clip of that version each clip beside the cut's join is what's left of, by the id it has now. */
type PlayedThen = Map<string, Clip>;
interface ClipThen { was: MediaClip; slip: number }

/** Whether `clip` plays some of the footage `was` does, or is up with the same words. */
const playsSome = (clip: Clip, was: Clip, near: number) => clip.kind === "media" && was.kind === "media"
  ? clip.mediaId === was.mediaId && clip.sourceIn < was.sourceOut - near && clip.sourceOut > was.sourceIn + near
  : clip.kind === "caption" && was.kind === "caption" && clip.text === was.text;

/**
 * Whether the video a cut first left still had some of `was`, a clip of the version it was made on. What it had none of
 * went with the cut, even where an edge dragged in since has given back footage it lay on: that plays without it. A video
 * saved whole has a new name for every clip, so there one is known by what it plays.
 */
function cutLeftSome({ timeline, made }: OriginalCut, was: Clip, near: number): boolean {
  if (!made) return true;
  const clips = made.tracks.flatMap(t => t.clips);
  if (clips.some(c => c.id === was.id)) return true;
  const had = new Set(timeline.tracks.flatMap(t => t.clips.map(c => c.id)));
  return clips.some(c => !had.has(c.id) && playsSome(c, was, near));
}

/** Whether the cut left some of `was`, or of the shot on its `side` that it is one with: they look alike, and that one plays straight on into it. */
function leftBeside(original: OriginalCut, track: Track, was: MediaClip, side: "left" | "right", near: number): boolean {
  let shot: Clip | undefined = was;
  while (shot && !cutLeftSome(original, shot, near)) {
    const of: Clip = shot;
    shot = track.clips.find(c => (side === "left" ? straightOn(c, of, near) : straightOn(of, c, near)) && alike(unplaced(c), unplaced(of), near));
  }
  return !!shot;
}

/**
 * The clip on `track` that played `clip`'s footage at `t` in the version a cut was made on: the one that ran up to there for
 * the clip before the join, and the one that ran on from there for the clip after it. `slip` is how much further into the
 * recording it plays now, as a picture moved since to put it in time does.
 */
function clipThen(original: OriginalCut, track: Track, clip: MediaClip, side: "left" | "right", t: number, near: number): ClipThen | undefined {
  const source = sourceAt(clip, side === "left" ? clipEnd(clip) : clip.timelineIn);
  return track.clips.flatMap(was => {
    if (was.kind !== "media" || was.mediaId !== clip.mediaId || was.speed !== clip.speed) return [];
    const start = was.timelineIn, end = clipEnd(was), slip = source - sourceAt(was, t);
    if (Math.abs(slip) > MAX_PICTURE_OFFSET || (side === "left" ? start >= t - near || end < t - 2 * near : end <= t + near || start > t + 2 * near)) return [];
    // A shot the cut took whole isn't what a clip that runs into its footage now is left of, but one that looks like the
    // shot beside it goes on from what is left of that: an edge dragged in since has given some of it back there.
    if (was.id !== clip.id && !leftBeside(original, track, was, side, near)) return [];
    // One that plays at `t` before one a frame off it. Where two do, as on a crossfade, it is the one that ends or starts there.
    const off = side === "left" ? end < t - near : start > t + near;
    return [{ was, slip, rank: [was.id !== clip.id, off, side === "left" ? end : -start].map(Number) }];
  }).sort((a, b) => a.rank.map((n, i) => n - b.rank[i]!).find(Boolean) ?? 0)[0];
}

/**
 * The clips of the original that the ones either side of a cut's join are what's left of, noted in `played`: none for a
 * recording laid in there since, wherever else the original plays it, and null where they aren't that any more. They were
 * on one track: their own, or where a crossfade since put their sound on a track for it, the one that had it.
 */
function shotsThen(original: OriginalCut, track: Track, left: MediaClip | undefined, right: MediaClip | undefined,
  end: number, near: number, played: PlayedThen): { l?: ClipThen; r?: ClipThen } | null {
  const clip = left ?? right, { start, timeline: { tracks } } = original;
  if (!clip) return {};
  const [found] = tracks.flatMap(from => {
    const l = left && clipThen(original, from, left, "left", start, near), r = right && clipThen(original, from, right, "right", end, near);
    return (left && !l) || (right && !r) ? [] : [{ l, r, rank: from.id === track.id ? 0 : clip.volume > 0 && !(l ?? r)!.was.volume ? 2 : 1 }];
  }).sort((a, b) => a.rank - b.rank);
  if (!found) {
    const over = (c: Clip) => c.kind === "media" && c.mediaId === clip.mediaId && c.timelineIn < end - near && clipEnd(c) > start + near;
    return tracks.some(t => t.id === track.id && t.clips.some(over)) ? null : {};
  }
  if (found.l) played.set(left!.id, found.l.was);
  if (found.r) played.set(right!.id, found.r.was);
  return found;
}

/** Whether `clip` goes through as much footage in the `by` seconds from `t` as `was` did from `then`: held, or on a ramp, since, it doesn't. */
const keepsPace = (clip: MediaClip, t: number, was: MediaClip, then: number, by: number, near: number) =>
  Math.abs(sourceAt(clip, t + by) - sourceAt(clip, t) - (sourceAt(was, then + by) - sourceAt(was, then))) <= near * clip.speed;

/** `clip` as far as `was` went at one end, over the footage a cut took off it there: as it looks now, playing on as it did. */
function reachTo(clip: MediaClip, was: MediaClip, side: "start" | "end", by: number, near: number): MediaClip | undefined {
  if (by <= 1e-6) return clip;
  // Held or turned round since, it doesn't play on into that footage.
  if (!!clip.freezeFrame !== !!was.freezeFrame || !!clip.reverse !== !!was.reverse) return;
  const edge = (side === "end") === !clip.reverse ? "sourceOut" : "sourceIn";
  const split = side === "end" ? "trails" : "leads";
  const later = <T extends { time: number }>(keys: T[]) => keys.map(k => ({ ...k, time: k.time + by }));
  const next: MediaClip = {
    ...clip,
    ...(clip.freezeFrame ? { sourceOut: clip.sourceOut + by * clip.speed } : { [edge]: was[edge] }),
    ...(side === "end" ? { audioFadeOut: was.audioFadeOut, videoFadeOut: was.videoFadeOut } : {
      audioFadeIn: was.audioFadeIn, videoFadeIn: was.videoFadeIn,
      ...(clip.keyframes?.length && { keyframes: later(clip.keyframes) }),
      ...(clip.sphericalCamera?.keyframes?.length && { sphericalCamera: shiftSphericalCamera(clip.sphericalCamera, by) }),
      ...(clip.volumeKeyframes?.length && { volumeKeyframes: later(clip.volumeKeyframes) }),
      ...(clip.speedKeyframes?.length && { speedKeyframes: later(clip.speedKeyframes) }),
    }),
    ...(was.splitEdit?.[split] !== undefined && { splitEdit: { ...clip.splitEdit, [split]: was.splitEdit[split] } }),
  };
  return Math.abs(clipDuration(next) - clipDuration(clip) - by) <= near ? next : undefined;
}

/**
 * The clips either side of a cut's join with the footage it took back in the shots that played it, where that was more
 * than one: a punch-in cut into at its start starts where it did, and doesn't take the look of the shot before it. Each
 * keeps the look it has now. Undefined where one shot played it all, so there is nothing to tell apart, and null where the
 * join isn't what the cut left of those shots any more. A frame held where the footage starts can't play on into it: the
 * shot after it starts there, where that one played it all.
 */
function ownShots(original: OriginalCut, track: Track, left: MediaClip, right: MediaClip, length: number, near: number, played: PlayedThen): { joined: MediaClip; sooner: MediaClip } | null | undefined {
  const { start } = original, end = start + length;
  const after = left.freezeFrame ? shotsThen(original, track, undefined, right, end, near, played)?.r : undefined;
  if (after && after.was.timelineIn <= start + near && Math.max(Math.abs(after.slip), Math.abs(left.sourceIn - sourceAt(after.was, start))) <= near * left.speed) {
    const was = after.was.timelineIn < start - near ? { ...trimHead(after.was, start), audioFadeIn: 0, videoFadeIn: 0 } : after.was;
    const sooner = reachTo(right, was, "start", length, near);
    return sooner ? { joined: left, sooner: { ...sooner, timelineIn: clipEnd(left) } } : null;
  }
  const shots = shotsThen(original, track, left, right, end, near, played), off = near * left.speed;
  const { l, r } = shots ?? {};
  if (shots && (!l || !r || l.was === r.was)) return;
  if (!l || !r || Math.max(Math.abs(l.slip), Math.abs(r.slip)) > off) {
    // Another cut that met this one has been given back since: the shot that played all of this one's footage starts or ends
    // with it there, and the clip on that side runs up to the footage again.
    played.delete(left.id);
    played.delete(right.id);
    const after = shotsThen(original, track, undefined, right, end, near, played)?.r;
    if (after && Math.abs(after.slip) <= off && after.was.timelineIn <= start + near && Math.abs(sourceAt(left, clipEnd(left)) - sourceAt(after.was, start)) <= off) return;
    const before = shotsThen(original, track, left, undefined, end, near, played)?.l;
    return before && Math.abs(before.slip) <= off && clipEnd(before.was) >= end - near && Math.abs(sourceAt(right, right.timelineIn) - sourceAt(before.was, end)) <= off ? undefined : null;
  }
  const joined = reachTo(left, l.was, "end", clipEnd(l.was) - start, near);
  const sooner = reachTo(right, r.was, "start", end - r.was.timelineIn, near);
  // They meet, or overlap in a crossfade, or leave room for the shots between them, just as they did.
  return joined && sooner ? { joined, sooner: { ...sooner, timelineIn: Math.max(0, clipEnd(joined) + r.was.timelineIn - clipEnd(l.was)) } } : null;
}

/**
 * The shot at the start or the end of the video with the footage a cut took off it there, as it looks now. Nothing where it
 * isn't what the cut left of one, or can't play on into that. A fade the video has got there since stays, and it is null
 * where a shot the cut took whole comes back outside that: whose fade it is then can't be told.
 */
function outerShot(original: OriginalCut, track: Track, clip: MediaClip, side: "left" | "right", length: number, near: number, played: PlayedThen): MediaClip | null | undefined {
  const { start, timeline } = original, end = start + length, left = side === "left", on = timeline.tracks.find(t => t.id === track.id);
  const was = on && clipThen(original, on, clip, side, left ? start : end, near)?.was;
  const back = was && reachTo(clip, was, left ? "end" : "start", left ? clipEnd(was) - start : end - was.timelineIn, near);
  if (!back) return;
  for (const fade of left ? ["audioFadeOut", "videoFadeOut"] as const : ["audioFadeIn", "videoFadeIn"] as const) {
    if (!clip[fade] || clip[fade] === was[fade]) continue;
    if (left ? clipEnd(was) < end - near : was.timelineIn > start + near) return null;
    back[fade] = clip[fade];
  }
  played.set(clip.id, was);
  return left ? back : { ...back, timelineIn: was.timelineIn };
}

const TIMES = new Set(["timelineIn", "timelineOut", "sourceIn", "sourceOut", "start", "end", "time"]);

/** Whether two clips are the same thing: every field alike, and every time within half a frame. */
function alike(a: unknown, b: unknown, near: number, key = ""): boolean {
  if (typeof a === "number" && typeof b === "number") return Math.abs(a - b) <= (TIMES.has(key) ? near : 1e-6);
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return a === b;
  const x = a as Record<string, unknown>, y = b as Record<string, unknown>;
  return [...new Set([...Object.keys(x), ...Object.keys(y)])].every(k => alike(x[k], y[k], near, k));
}

/** What says where a clip is, how much of it plays and how it comes in and goes out. */
const PLACING = new Set(["timelineIn", "timelineOut", "sourceIn", "sourceOut", "text", "words", "audioFadeIn", "audioFadeOut", "videoFadeIn", "videoFadeOut", "transitionIn", "splitEdit"]);
const placing = (clip: Clip) => Object.fromEntries(Object.entries(clip).filter(([key]) => PLACING.has(key)));
/** How a clip looks and sounds, by field: which of its effects are heard is one of its own (`soundEffects`). */
type Fields = Record<string, unknown>;
/** The ones that move over the clip they are on. */
const MOVING = new Set(["keyframes", "volumeKeyframes", "speedKeyframes"]);
/** How a clip looks and sounds, whichever part of it plays, wherever and whatever it is called: what moves over it, if anything does, by the footage it is on. */
const unplaced = (clip: Clip): Fields => Object.fromEntries(Object.entries(clip).flatMap(([key, value]) => {
  if (PLACING.has(key) || key === "id" || key === "label") return [];
  if (!MOVING.has(key)) return [[key, value]];
  const moves = (value ?? []) as { time: number }[];
  return moves.length ? [[key, clip.kind === "media" && !clip.freezeFrame ? moves.map(k => ({ ...k, time: sourceAt(clip, clip.timelineIn + k.time) })) : moves]] : [];
}));

/** Whether two clips look and sound the same, whichever part of them plays and wherever that is. */
export const sameLook = (a: Clip, b: Clip, fps: number) => alike(unplaced(a), unplaced(b), 0.5 / fps);

/**
 * What a silent picture sounds as: what plays in step with it on a track of its own, where a crossfade or a J or L cut has
 * put its sound, and whether that is heard.
 */
function soundOf(clip: MediaClip, track: Track, tracks: Track[]): { sound: MediaClip; heard: boolean } | undefined {
  const shared = (c: Clip) => Math.min(clipEnd(c), clipEnd(clip)) - Math.max(c.timelineIn, clip.timelineIn);
  if (track.kind !== "video" || plays(track, clip)) return;
  const sounds = tracks.flatMap(t => t.clips.filter((c): c is MediaClip => isSoundOf(t, c, clip) && shared(c) > 0).map(sound => ({ sound, heard: plays(t, sound) })));
  return sounds.sort((a, b) => Number(b.heard) - Number(a.heard) || shared(b.sound) - shared(a.sound))[0];
}

/** A clip, the track it is on, and all of them, for what plays the sound of a silent picture. */
interface On { clip: Clip; track: Track; tracks: Track[] }

const isSilent = ({ clip, track, tracks }: On) => clip.kind === "media" && !plays(track, clip) && !soundOf(clip, track, tracks)?.heard;

/**
 * Whether a shot is read as it looks alone: it is silent, and how loud those `beside` it are is no matter of its. Where
 * none of them was heard either, and it has no sound on a track of its own, it is: sound given to them since is wanted on
 * it too.
 */
const silentAlone = ({ clip, track, tracks }: On, beside: On[]) => clip.kind !== "media" || (!plays(track, clip)
  && !(beside.length && !soundOf(clip, track, tracks) && beside.every(isSilent)));

const HEARD = new Set(["volume", "volumeKeyframes", "audioTrack"]);
/** Whether a field of `lookOf` says how a clip sounds. */
const isSound = (key: string) => HEARD.has(key) || key === "soundEffects";
/** What `look` says of how a clip sounds, or of the rest. */
const half = (look: Fields, sound: boolean): Fields => Object.fromEntries(Object.entries(look).filter(([key]) => isSound(key) === sound));
const isHeard = (e: Effect) => SOUND_EFFECTS.has(e.type);
const lessThese = (effects: Effect[], these: Effect[]) => effects.filter(e => !these.some(a => alike(a, e, 0)));

/**
 * How a clip looks and sounds, or only one of the two: a silent picture as its sound does (`soundOf`). A sound put on a
 * track of its own has the effects of its picture's track on it too, and those aren't its own: `copied`, for one read by
 * itself.
 */
function lookOf({ clip, track, tracks }: On, read?: "seen" | "heard", copied: Effect[] = []): Fields {
  if (clip.kind !== "media") return unplaced(clip);
  const part = (of: MediaClip, heard: boolean) => Object.fromEntries(Object.entries(unplaced(of)).filter(([key]) => HEARD.has(key) === heard));
  const seen = { ...part(clip, false), effects: clip.effects.filter(e => !isHeard(e)) };
  if (read === "seen") return seen;
  const own = soundOf(clip, track, tracks)?.sound, added = own ? track.effects ?? [] : track.kind === "audio" ? copied : [];
  const heard = { ...part(own ?? clip, true), soundEffects: lessThese((own ?? clip).effects.filter(isHeard), added) };
  return read === "heard" ? { enabled: (own ?? clip).enabled, ...heard } : { ...seen, ...heard };
}

/** `clip` with the fields `given`, as `lookOf` reads them. */
function dressed(clip: Clip, { soundEffects, ...given }: Fields, copied: Effect[] = []): Clip {
  if (clip.kind !== "media" || !(soundEffects || given.effects)) return { ...clip, ...given } as Clip;
  const heard = clip.effects.filter(isHeard), seen = (given.effects as Effect[] | undefined) ?? clip.effects.filter(e => !isHeard(e));
  return { ...clip, ...given, effects: [...seen, ...soundEffects ? [...soundEffects as Effect[], ...heard.filter(e => !lessThese([e], copied).length)] : heard] } as Clip;
}

/**
 * All that is left of the shot `was` on the track it was on, going by `is`, the piece of it that kept its name or is at the
 * join. Where it was divided since, the rest of it has a name of its own, which nothing on the video had `then`. A clip of
 * footage that piece still plays was put there besides it.
 */
function partsOf(was: On, is: On, then: { has(id: string): boolean }, near: number): On[] {
  const all = was.clip as MediaClip, part = is.clip as MediaClip;
  if (part.sourceIn <= all.sourceIn + near && part.sourceOut >= all.sourceOut - near) return [is];
  const track = is.tracks.find(t => t.id === was.track.id), rest = track?.clips.filter(c => c.id !== part.id && (c.id === all.id || !then.has(c.id)) && playsSome(c, all, near) && !playsSome(c, part, near)) ?? [];
  return [is, ...rest.map(clip => ({ clip, track: track!, tracks: is.tracks }))];
}

/**
 * The shots beside one that a cut took whole, for what has been done to them since, and how to read them for it. They are
 * the nearest on each side that `stands`, where those play its recording. Something only one of them was given can be meant
 * for that shot alone, so where there is only one the rest of the recording that `isLeft` on its track counts too, or all
 * else there where that is the only shot of it. One that is silent can't be given a level, so how a shot that is heard is to
 * sound goes by the next ones that are `heard`. The sound of a picture that went with it goes by the shots beside that
 * picture: only a crossfade or a J or L cut puts a sound on that track, so the ones beside it there can belong to shots far off.
 */
function besideShot(shot: On, stands: (on: On) => boolean, isLeft = stands) {
  const { clip, track, tracks } = shot;
  const picture = track.kind !== "audio" ? undefined : tracks.flatMap(on => on.clips.map(c => ({ clip: c, track: on, tracks })))
    .find(p => p.clip.kind === "media" && isSoundOf(track, clip, p.clip) && soundOf(p.clip, p.track, tracks)?.sound === clip && !stands(p));
  const own = ({ clip: c }: On) => c.kind === "media" && clip.kind === "media" && c.mediaId === clip.mediaId;
  const nearest = (of: On, counts: (on: On) => boolean) => [-1, 1].map(side => {
    const there = of.track.clips.map(c => ({ ...of, clip: c })).filter(({ clip: c }) => (c.timelineIn - of.clip.timelineIn) * side > 0)
      .sort((a, b) => (a.clip.timelineIn - b.clip.timelineIn) * side);
    const first = there.findIndex(stands), next = first < 0 ? undefined : there.slice(first).find(on => counts(on) && isLeft(on));
    return next && own(next) ? next : undefined;
  });
  const around = (counts: (on: On) => boolean) => {
    const pictures = picture && nearest(picture, counts), beside = nearest(shot, counts).flatMap((next, i) => pictures?.[i] ?? next ?? []), [one] = beside;
    if (!one || beside.length > 1) return { beside, all: beside };
    const others = one.track.clips.map(c => ({ ...one, clip: c })).filter(on => on.clip !== one.clip && on.clip !== picture?.clip && counts(on) && isLeft(on));
    return { beside, all: [one, ...others.some(own) ? others.filter(own) : others] };
  };
  const { beside: next, all: beside } = around(() => true), heard = isSilent(shot) ? beside : around(on => !isSilent(on)).all;
  const read = picture ? "heard" : silentAlone(shot, next) ? "seen" : undefined, copied = picture?.track.effects;
  const look = (on: On) => lookOf(on, read, copied);
  /** One of them as it was `old` and as it looks now. What only some of its parts were given is for those seconds, not for the shot. */
  const pair = (old: On, is: On, then: { has(id: string): boolean }, near: number): Since => {
    const was = look(old), [now, ...rest] = partsOf(old, is, then, near).map(look) as [Fields, ...Fields[]];
    const all = (key: string) => rest.every(other => MOVING.has(key) ? !other[key] === !now[key] : alike(other[key], now[key], near, key));
    return { old: was, now: rest.length ? Object.fromEntries(Object.keys({ ...was, ...now }).map(key => [key, all(key) ? now[key] : was[key]])) : now };
  };
  return { beside, heard, look, pair, dress: (to: Clip, given: Fields) => dressed(to, given, copied) };
}

/** A clip as it was before the cut, and as it is now. */
interface Since { old: Fields; now: Fields }

const UNCLEAR = Symbol();
/**
 * What a shot of the recording should have for `key` now, that was `was`: a colour or a level all the shots beside it were
 * given since is wanted on it too. They were each `old` before and are `now`. `UNCLEAR` where they were each changed in
 * their own way, or none of them was as it was, so that can't be told.
 */
function since(key: string, was: Fields, beside: Since[], near: number): unknown {
  const same = (a: Fields, b: Fields) => alike(a[key], b[key], near, key);
  if (beside.some(({ old, now }) => same(old, now)) || beside.every(({ now }) => same(now, was))) return was[key];
  const { now } = beside[0]!;
  return (MOVING.has(key) && now[key]) || beside.some(b => !same(b.now, now)) || !beside.some(({ old }) => same(old, was)) ? UNCLEAR : now[key];
}
const keysOf = (beside: Since[]) => new Set(beside.flatMap(({ old, now }) => Object.keys({ ...old, ...now })));

/** All that was given to a shot of the recording since, going by those beside it and those that are heard, or nothing where some of that can't be told. */
function givenSince(was: Fields, beside: Since[], heard: Since[], near: number): Fields | undefined {
  const given = [...keysOf([...beside, ...heard])].map(key => [key, since(key, was, isSound(key) ? heard : beside, near)] as const);
  return given.some(([, value]) => value === UNCLEAR) ? undefined : Object.fromEntries(given.filter(([key, value]) => value !== was[key]));
}

/** Every clip of a version, by its id, with where it is. */
const onTracks = (t: Timeline) => new Map<string, On>(t.tracks.flatMap(track => track.clips.map(clip => [clip.id, { clip, track, tracks: t.tracks }] as const)));

/**
 * `now` with the shots that rejected cuts put back since, `back`, as they are to look there. Each came back with what had
 * been done since to those beside it (`givenSince`), and `now` is the video `was` with one of those edits taken off them:
 * it comes off such a shot too, and off all that another cut has left of it since. `back` has the version each was on
 * before its cut, which says what it had of its own. A shot beside it that was divided since is read by all its parts, so a
 * look only one of them has says nothing. `out` names clips of `now` that weren't on the video then. Nothing where what it is
 * to look like can't be told.
 */
export function followLooks(was: Timeline, now: Timeline, back: ReadonlyMap<string, Timeline | undefined>, fps: number, out: ReadonlySet<string> = new Set()): Timeline | undefined {
  if (!back.size) return now;
  const near = 0.5 / fps, tl = structuredClone(now);
  const before = onTracks(was), after = onTracks(tl), earlier = new Map<Timeline, Map<string, On>>();
  /** Those shots, and all that is left of them, each with how the shot was before its cut and what was on the video then. */
  const shots = new Map<string, { own: On; clips: Map<string, On> } | undefined>([...back.keys()].map(id => [id, undefined]));
  for (const [id, version] of back) {
    if (version && !earlier.has(version)) earlier.set(version, onTracks(version));
    const then = version && earlier.get(version)!, own = then?.get(id);
    if (own?.clip.kind !== "media") continue;
    const { mediaId, sourceIn, sourceOut } = own.clip;
    shots.set(id, { own, clips: then! });
    for (const [part, { clip: c, track }] of before) if (!shots.has(part) && !then!.has(part) && track.id === own.track.id
      && c.kind === "media" && c.mediaId === mediaId && c.sourceIn >= sourceIn - near && c.sourceOut <= sourceOut + near) shots.set(part, { own, clips: then! });
  }
  for (const [id, of] of shots) {
    const shot = before.get(id), is = after.get(id);
    if (!of || !shot || !is) continue;
    const { own, clips: then } = of;
    const { beside, heard, look, dress } = besideShot(own, ({ clip: { id: next } }) => !shots.has(next) && !out.has(next) && before.has(next) && after.has(next));
    /** How the shots `next` to it looked before and look now, part by part, and what of that isn't the same. */
    const looks = (next: On[]) => {
      const [had, gets] = [before, after].map(on => next.flatMap(b => partsOf(b, on.get(b.clip.id)!, then, near).map(part => ({ b, part, old: look(b), now: look(part) })))) as [Array<Since & { b: On; part: On }>, Array<Since & { b: On; part: On }>];
      return { had, gets, changed: (key: string) => had.some(a => gets.some(g => g.b === a.b && !alike(a.now[key], g.now[key], near, key)
        && (g.part.clip.id === a.part.clip.id || playsSome(g.part.clip, a.part.clip, near)))) };
    };
    const seen = looks(beside), sounds = looks(heard), kept = look(own), showed = look(shot), shows = look(is), given: Fields = {};
    for (const key of keysOf([...seen.had, ...seen.gets, ...sounds.had, ...sounds.gets])) {
      const same = (a: unknown, b: unknown) => alike(a, b, near, key), { had, gets, changed } = isSound(key) ? sounds : seen;
      // What was changed on it by name, or isn't changed beside it, is as it should be.
      if (!same(shows[key], showed[key]) || !changed(key)) continue;
      const gave = since(key, kept, had, near), value = since(key, kept, gets, near);
      // One given a look of its own since keeps it.
      if (gave === UNCLEAR ? same(showed[key], kept[key]) : !same(showed[key], gave)) continue;
      if (gave === UNCLEAR || value === UNCLEAR || (MOVING.has(key) && value)) return;
      given[key] = value;
    }
    const { clip, track, tracks } = is, { clips } = track;
    // A crossfade since can have put its sound on a track for it.
    const sound = clip.kind === "media" && soundOf(clip, track, tracks)?.sound, on = sound && after.get(sound.id)!.track.clips;
    if (on && Object.keys(given).some(isSound)) on[on.indexOf(sound)] = dressed(sound, half(given, true), track.effects);
    if (Object.keys(given).length) clips[clips.indexOf(clip)] = dress(clip, on ? half(given, false) : given);
  }
  return tl;
}

/**
 * `tl`, where a save made on `base` with `ops` was put onto `onto`, which has footage back that was out then. A piece the save
 * divided a clip into beside that footage plays on into it now, and a look it gave those seconds isn't for that too: the piece
 * ends where it did, and the rest plays as it does on `onto`, but for what the save gave all there was of the clip. Nothing
 * where the two can't be told apart.
 */
export function endPieces(tl: Timeline, onto: Timeline, base: Timeline, next: Timeline, ops: readonly TimelineOp[], fps: number): Timeline | undefined {
  const given = new Set(ops.flatMap(op => op.op === "updateClip" ? [op.clipId] : [])), from = splitFrom(ops);
  if (!given.size) return tl;
  const near = 0.5 / fps, had = onTracks(base), saved = onTracks(next), there = onTracks(onto), names = new Set(onTracks(tl).keys());
  const value = (clip: Clip, key: string) => (MOVING.has(key) ? unplaced(clip) : clip as unknown as Fields)[key];
  const covers = (all: Clip, part: Clip) => all.kind === "media" && part.kind === "media" && all.mediaId === part.mediaId
    && all.sourceIn <= part.sourceIn + near && all.sourceOut >= part.sourceOut - near;
  const asLong = (a: Clip, b: Clip) => Math.abs(clipDuration(a) - clipDuration(b)) <= near;
  let clear = true;
  const tracks = tl.tracks.map(track => {
    const [others, own] = [saved, there].map(on => [...on.values()].filter(o => o.track.id === track.id).map(o => o.clip)) as [Clip[], Clip[]];
    if (!others.some(c => given.has(c.id))) return track;
    return { ...track, clips: track.clips.flatMap(clip => {
      const was = saved.get(clip.id)?.clip, before = had.get(clip.id)?.clip;
      // What it gave a clip it didn't split is for all of that.
      if (!was || (before && asLong(before, was)) || clipDuration(clip) <= clipDuration(was) + near) return [clip];
      const whole = there.get(from.get(clip.id) ?? clip.id)?.clip ?? own.find(c => covers(c, clip));
      const pieces = whole ? others.filter(c => playsSome(c, whole, near)) : [];
      /** Whether the save gave this only to some of what there was of the clip. */
      const some = (key: string) => key !== "id" && !PLACING.has(key) && !pieces.every(p => alike(value(p, key), value(was, key), near, key));
      if (whole?.kind !== "media" || clip.kind !== "media" || was.kind !== "media" || clip.freezeFrame) {
        // How much of a held picture, a colour or a caption is back, and where, can't be told from what plays.
        clear &&= !given.has(clip.id) || (!!whole && alike(unplaced(whole), unplaced(clip), near));
        return [clip];
      }
      const [start, end] = [was.sourceIn, was.sourceOut].map(source => sourceToTimeline(clip, source)).sort((a, b) => a - b) as [number, number];
      const spans = [{ start: clip.timelineIn, end: start }, { start, end }, { start: end, end: clipEnd(clip) }];
      let apart = false;
      const parts = spans.flatMap((span, i): Clip[] => {
        if (span.end - span.start <= near) return [];
        const part = clipOver(clip, span) as MediaClip;
        if (i === 1) return [part];
        const plain = clipOver(whole, { start: sourceToTimeline(whole, sourceAt(clip, span.start)), end: sourceToTimeline(whole, sourceAt(clip, span.end)) });
        clear &&= asLong(plain, part);
        const looks = Object.keys({ ...plain, ...part }).filter(key => some(key) && !alike(value(plain, key), value(part, key), near, key));
        apart ||= looks.length > 0;
        const rest = { ...part, id: others.find(c => !names.has(c.id) && covers(part, c))?.id ?? uniqueId(clip.id, names) } as MediaClip & Fields;
        names.add(rest.id);
        for (const key of looks) if (key in plain) rest[key] = (plain as unknown as Fields)[key];
          else delete rest[key];
        return [rest];
      });
      return apart ? parts : [clip];
    }) };
  });
  return clear ? { ...tl, tracks } : undefined;
}

/**
 * Put back what a cut took out besides its footage, on `tl`, which has the footage back: each clip of the original that
 * lay over it, where it was. One the cut took whole comes back whole, and one it cut short runs on from what is left of
 * it. Markers the cut moved to its join go back to where they were, and a crossfade over another join that it ran into is one
 * again.
 *
 * It answers false where it can't be sure that is still wanted, or is all there is to it: the track is gone, something
 * else plays there now, the clip isn't as the cut left it, or one the cut took whole can't be told to look as it did
 * (`givenSince`; one with nothing of its recording at the join goes by the rest of that on its track, or by any other clip
 * there). A clip taken off since stays off. One that lay over footage an edge of the cut has given back since is one it
 * can't be sure of: that came back without it (`missing`).
 */
function putBackOver(tl: Timeline, head: Timeline, cut: OriginalCut, at: number, length: number, near: number, played: PlayedThen): boolean {
  const { timeline: original, start } = cut;
  const end = start + length, shift = at - start, done = new Set(played.values()), main = mainFootage(original)?.id;
  const had = new Set(original.tracks.flatMap(t => t.clips.map(c => c.id))), now = tl.tracks.flatMap(t => t.clips);
  const within = (clip: Clip, from: number, to: number) => Math.max(0, Math.min(to, clipEnd(clip)) - Math.max(from, clip.timelineIn));
  const atJoin = tl.tracks.flatMap(track => track.clips.flatMap(clip => played.has(clip.id) ? [{ clip, track, tracks: tl.tracks }] : []));
  /** What is left at the join of a clip of the original, on the track it was on, or anywhere on that. */
  const nowOf = (old: On) => atJoin.find(({ clip, track }) => track.id === old.track.id && played.get(clip.id) === old.clip);
  const leftOf = (old: On): On | undefined => nowOf(old)
    ?? tl.tracks.flatMap(track => track.id === old.track.id ? track.clips.filter(c => c.id === old.clip.id).map(clip => ({ clip, track, tracks: tl.tracks })) : [])[0];
  let clock: ReturnType<typeof makeTimeMap> | undefined;
  /** Where a moment just inside each end of a stretch of the original is now, for those that still play: half a frame from a cut counts as beside it. */
  const placesOf = (from: number, to: number) => [from + 1.5 * near, to - 1.5 * near].flatMap(t => {
    const place = (clock ??= makeTimeMap(original, tl, 0.5 / near))(t);
    return place === null ? [] : [{ t, place }];
  });
  /** Whether either end of a clip still plays, or for a caption either end of a word: a cut leaves nothing of one without any. */
  const stillPlays = (clip: Clip) => clip.kind === "caption" && clip.words?.length ? clip.words.some(w => placesOf(w.start, w.end).length) : placesOf(clip.timelineIn, clipEnd(clip)).length > 0;
  /** Whether `others`, what the cut left on the track `from` beside `was`, went since with that track, or all captions did, though footage they were over still plays. */
  const offSince = (was: Clip, from: Track, track: Track | undefined, others: Clip[]) => others.some(o => stillPlays(o) && cutLeftSome(cut, o, near)) && (was.kind === "caption" ? !now.some(c => c.kind === "caption")
    : !track && !now.some(c => others.some(o => c.id === o.id || ((from.kind === "audio" || !had.has(c.id)) && playsSome(c, o, near)))));
  // All the cut took when it was made. An edge dragged in since gave some of it back, on the shot beside it and with nothing else.
  const first = cut.made && unplayedRanges(original, cut.made, 0.5 / near).find(r => r.start <= start + near && r.end >= end - near);
  /** Whether `was`, over none of the footage still out, was over some given back that way and isn't there now. */
  const missing = (was: Clip, from: Track, track: Track | undefined, others: Clip[]) => {
    if (!first || within(was, first.start, first.end) <= near) return false;
    // One the cut had left some of, taken off since, isn't wanted.
    const some = cutLeftSome(cut, was, near), is = (c: Clip) => c.id === was.id || (!had.has(c.id) && playsSome(c, was, near));
    if ((some && !now.some(is)) || offSince(was, from, track, others)) return false;
    const kept = was.kind === "media" ? leftBeside(cut, from, was, was.timelineIn < start ? "left" : "right", near) : some;
    return placesOf(Math.max(was.timelineIn, first.start), Math.min(clipEnd(was), first.end)).some(({ t, place }) => !kept || !track?.clips.some(c =>
      c.timelineIn <= place && clipEnd(c) >= place && (c.kind !== "media" || was.kind !== "media" ? c.id === was.id
        : c.mediaId === was.mediaId && Math.abs(sourceAt(c, place) - sourceAt(was, t)) <= near * was.speed)));
  };
  for (const from of original.tracks) {
    const track = tl.tracks.find(t => t.id === from.id && t.kind === from.kind);
    // Each clip as the cut met it: a crossfade it ran into was made a straight cut first.
    const met: Track = { ...from, clips: [...from.clips] };
    straightenCrossfades(met, start, end);
    // What a cut leaves of a caption with none of its words isn't kept, though an earlier version kept it as an empty one.
    const wordless = (piece: Clip, edge: number, edgeOf: (c: Clip) => number) => isBlankCaption(piece) && !track?.clips.some(c => isBlankCaption(c) && Math.abs(edgeOf(c) - edge) <= near);
    const clips = from.clips.map((was, i) => ({ was, over: within(met.clips[i]!, start, end) > near,
      before: met.clips[i]!.timelineIn < start - near && !wordless(trimTail(met.clips[i]!, start), at, clipEnd),
      after: clipEnd(met.clips[i]!) > end + near && !wordless(trimHead(met.clips[i]!, end), at + length, c => c.timelineIn) }));
    const others = clips.filter(c => !c.over || c.before || c.after).map(c => c.was);
    for (const { was, over, before, after } of clips) {
      if (done.has(was)) continue;
      if (!over) {
        if (missing(was, from, track, others)) return false;
        continue;
      }
      // Another recording plays over all of it there now, put in its place since.
      if (was.kind === "media" && track?.clips.some(c => c.kind === "media" && c.mediaId !== was.mediaId && c.timelineIn <= at + near && clipEnd(c) >= at + length - near)) continue;
      const ends = track?.clips.filter(c => Math.abs(clipEnd(c) - at) <= near) ?? [];
      const starts = track?.clips.filter(c => Math.abs(c.timelineIn - at - length) <= near) ?? [];
      const [next] = before === after ? [] : before ? ends : starts, rest = next && (was.kind !== "media" || from.id === main || playsSome(next, was, near)) ? next : undefined;
      /** Whether it was taken off since: none of it is left, though the cut had left some. A clip at the join that the original hadn't may be some of it. */
      const takenOff = () => !now.some(c => c.id === was.id) && ![...ends, ...starts].some(c => !had.has(c.id)) && cutLeftSome(cut, was, near);
      /**
       * Whether what the cut had left there was taken off, trimmed, moved or changed for something else since: none of it is at
       * the join, or only one half of what it went through. The picture itself can't be without it, and what plays in its
       * place from the video's start or to its end now may be meant to go on doing so.
       */
      const elsewhere = () => from.id !== main && !((at <= near || at + length >= timelineDuration(tl) - near) && [...ends, ...starts].some(c => c.kind === "media")) && [ends, starts].filter(side => side.some(c => playsSome(c, was, near))).length < (before && after ? 2 : 1) && cutLeftSome(cut, was, near);
      let back: Clip, gone = [rest];
      if (!before && !after) {
        // Its track has been taken off since with all that was left on it, or all captions have, so it isn't wanted either.
        if (offSince(was, from, track, others)) continue;
        // Still in the video, or in it again, it was moved out of the cut's way.
        if (!track || now.some(c => c.id === was.id || (!had.has(c.id) && !played.has(c.id) && playsSome(c, was, near)))) return false;
        back = shiftClip(was, shift);
        const own = (c: Clip) => c.kind === "media" && was.kind === "media" && c.mediaId === was.mediaId;
        const shot = { clip: was, track: from, tracks: original.tracks }, { beside, heard, look, pair, dress } = besideShot(shot, old => !!nowOf(old), old => !!leftOf(old));
        if (beside.length) {
          const pairs = (of: On[]) => of.map(old => pair(old, leftOf(old)!, had, near)), given = givenSince(look(shot), pairs(beside), pairs(heard), near);
          // Muted, or heard out of step with its picture: which of the two isn't known where that recording plays on a sound track there.
          const apart = ({ clip }: On) => tl.tracks.some(t => t.kind === "audio" && t.clips.some(c => own(c) && plays(t, c as MediaClip) && within(c, clip.timelineIn, clipEnd(clip)) > near));
          if (!given || (given.volume === 0 && heard.some(old => apart(leftOf(old)!)))) return false;
          back = dress(back, given);
        } else {
          const like = others.some(own) ? others.filter(own) : others;
          const then = (clip: Clip) => ({ ...shot, clip }), is = (clip: Clip) => ({ clip, track, tracks: tl.tracks });
          const asWas = (of: Clip[], sound: boolean) => !of.length || of.some(other => track.clips.some(c => c.id === other.id && alike(half(look(then(other)), sound), half(look(is(c)), sound), near)));
          if (!asWas(like, false) || !asWas(isSilent(shot) ? like : like.filter(other => !isSilent(then(other))), true)) return false;
        }
      } else if (was.kind !== "media" && before && after) {
        // A colour that still lies across the join ran on over the footage already.
        if (isFill(was) && track?.clips.some(c => isFill(c) && c.timelineIn < at - near && clipEnd(c) > at + length + near)) continue;
        const [left, right] = [ends[0], starts[0]];
        if (takenOff() || (!left && !right && elsewhere())) continue;
        if (!left || !right) return false;
        // Another cut may have taken some of either end: what is left of it there says how much.
        const since = start - clipDuration(left), until = end + clipDuration(right);
        const head = Math.abs(since - was.timelineIn) <= near ? was : trimHead(was, since);
        back = { ...shiftClip(Math.abs(until - clipEnd(was)) <= near ? head : trimTail(head, until), shift), id: left.id, label: left.label } as Clip;
        const named = { id: right.id, label: right.label };
        if (!alike(trimTail(back, at), left, near) || !alike({ ...trimHead(back, at + length), ...named }, right, near)) return false;
        gone = [left, right];
      } else if (rest) {
        // Another cut may have taken some of its far end: what is left of it says how much.
        const far = before ? start - clipDuration(rest) : end + clipDuration(rest);
        const kept = Math.abs(far - (before ? was.timelineIn : clipEnd(was))) <= near ? was : before ? trimHead(was, far) : trimTail(was, far);
        back = { ...shiftClip(kept, shift), id: rest.id, label: rest.label };
        if (back.kind === "media" && rest.kind === "media") {
          back = before ? { ...back, audioFadeIn: rest.audioFadeIn, videoFadeIn: rest.videoFadeIn, transitionIn: rest.transitionIn }
            : { ...back, audioFadeOut: rest.audioFadeOut, videoFadeOut: rest.videoFadeOut };
        }
        const left = { ...(before ? trimTail(back, at) : trimHead(back, at + length)) };
        if (left.kind === "media" && rest.kind === "media") {
          if (before && !rest.audioFadeOut) left.audioFadeOut = 0;
          if (after && !rest.audioFadeIn) left.audioFadeIn = 0;
        }
        if (!alike(left, rest, near)) return false;
      } else {
        if (!takenOff() && !elsewhere()) return false;
        continue;
      }
      const room = track!.clips.filter(c => !gone.includes(c));
      // What is left of it plays outside the footage already. One put back whole needs room for all of it.
      const [since, until] = before || after ? [start, end] : [was.timelineIn, clipEnd(was)];
      if (room.some(c => {
        const then = played.get(c.id);
        return within(c, Math.max(since + shift, back.timelineIn), Math.min(until + shift, clipEnd(back)))
          - (then ? within(then, Math.max(since, was.timelineIn), Math.min(until, clipEnd(was))) : 0) > near;
      })) return false;
      played.set(back.id, was);
      track!.clips = [...room, back].sort((a, b) => a.timelineIn - b.timelineIn);
    }
    // A crossfade over another join that the cut ran into was made straight too. It is one again with both its shots there as far as it goes.
    for (const [i, left] of from.clips.entries()) {
      if (!track || met.clips[i] === left) continue;
      const join = clipEnd(met.clips[i]!), right = from.clips.find((c, j) => c.timelineIn < join && Math.abs(met.clips[j]!.timelineIn - join) < 1e-6);
      if (!right) continue;
      const out = clipEnd(left) - join, lead = join - right.timelineIn;
      const a = track.clips.find((c): c is MediaClip => playsSome(c, left, near) && Math.abs(clipEnd(c) - join - shift) <= near && clipDuration(c) >= lead);
      const b = track.clips.find((c): c is MediaClip => playsSome(c, right, near) && Math.abs(c.timelineIn - join - shift) <= near && clipDuration(c) >= out);
      if (!a || !b || a.audioFadeOut || b.audioFadeIn) continue;
      const on = reachTo(a, left as MediaClip, "end", out, near), sooner = reachTo(b, right as MediaClip, "start", lead, near);
      if (!on || !sooner) return false;
      track.clips = track.clips.map(c => c === a ? on : c === b ? { ...sooner, timelineIn: b.timelineIn - lead } : c);
    }
  }
  const markers = new Map(original.markers.map(m => [m.id, m]));
  tl.markers.forEach((m, i) => {
    const then = markers.get(m.id), was = head.markers[i]!;
    const back = (is?: number, before?: number) => is !== undefined && before !== undefined && Math.abs(is - at) <= near
      && before >= start - near && before <= end + near ? before + shift : undefined;
    m.time = back(was.time, then?.time) ?? m.time;
    if (m.end !== undefined) m.end = back(was.end, then?.end) ?? m.end;
    // One that isn't at the join any more, as its end is back before it: an edge dragged out moved it, and in again left it there.
    if (then && m.end !== undefined && m.end < m.time - near) m.time = then.time + shift;
  });
  return true;
}

/**
 * Whether `tl`, with a cut's footage back, plays `length` seconds of it from `at` as `was` did just before a later change
 * took them out too. `putBackOver` goes by the version the cut was first made on, so what was laid over them, changed or
 * taken off them since is found here. `cut` is the video as that first cut left it, with where they start there if it still
 * played them: anything on `tl` that neither had over them was the first cut's own, or came in later. How a clip looks now
 * is read from what is left of it in the video, `head`, which has the cut at `join`.
 */
export function playsAsBefore(tl: Timeline, head: Timeline, was: OriginalCut, cut: { timeline: Timeline; start?: number },
  at: number, length: number, fps: number, join = at): boolean {
  const near = 0.5 / fps;
  const byId = (t: Timeline) => new Map(t.tracks.flatMap(track => track.clips.map(clip => [clip.id, { clip, track }] as const)));
  const left = byId({ ...head, tracks: straightenJoinFades(head, fps) }), whole = byId(was.timeline);
  /**
   * What is left of a clip in the video now. Where an earlier cut divided it, and this one then took the piece that kept its
   * name, the rest of it has a new one and is at the join: on its own track, where its sound or its picture is on another.
   */
  const restOf = (id: string) => {
    const then = whole.get(id), meets = (c: Clip) => c.timelineIn <= join + near && clipEnd(c) >= join - near;
    const named = left.get(id), found = named || !then ? [] : [...left.values()].filter(({ clip }) => !whole.has(clip.id) && meets(clip) && playsSome(clip, then.clip, near));
    return named ?? found.find(({ track }) => track.id === then!.track.id) ?? found[0];
  };
  /** What a track plays through them, each clip as far as it does, on a clock where they start at 1 s: a caption is trimmed at 0. */
  const through = (track: Track | undefined, start: number) => (track?.clips ?? []).flatMap(clip => {
    const end = start + length, from = clip.timelineIn, to = clipEnd(clip);
    if (Math.min(to, end) - Math.max(from, start) <= near) return [];
    const part = shiftClip(trimTail(trimHead(clip, from < start - near ? start : from), to > end + near ? end : to), 1 - start);
    // How it comes in or goes out at either end of them was the join's.
    return [part.kind !== "media" ? part : { ...part, ...(from < start + near && { audioFadeIn: 0, videoFadeIn: 0, transitionIn: undefined }),
      ...(to > end - near && { audioFadeOut: 0, videoFadeOut: 0 }) }];
  });
  /** The sound each silent picture is read with below. */
  const sounds = new Map<string, string>();
  /** What is left of a clip in the video now, with the sound it is read with there. */
  const nowOf = (id: string) => {
    const clip = restOf(id)?.clip, sound = sounds.has(id) ? restOf(sounds.get(id)!)?.clip : undefined;
    return !sounds.has(id) || clip?.kind !== "media" ? clip : sound?.kind === "media" ? { ...clip, volume: sound.volume, volumeKeyframes: sound.volumeKeyframes } : undefined;
  };
  /** One with nothing left of it, as `putBackOver` gives it back: with what was done to the shots of its recording beside it since. */
  const givenBack = (a: Clip, on: Track): Clip | undefined => {
    const { beside, heard, look, pair, dress } = besideShot({ ...whole.get(a.id)!, tracks: was.timeline.tracks }, old => !!restOf(old.clip.id));
    const pairs = (of: On[]) => of.map(old => pair(old, { ...restOf(old.clip.id)!, tracks: head.tracks }, whole, near));
    const given = beside.length ? givenSince(look({ clip: a, track: on, tracks: [] }), pairs(beside), pairs(heard), near) : undefined;
    const back = given && dress(a, given), own = whole.get(sounds.get(a.id)!), sound = own && givenBack(own.clip, own.track);
    return sound?.kind === "media" ? { ...back ?? a, volume: sound.volume, volumeKeyframes: sound.volumeKeyframes } as Clip : back;
  };
  /** Whether a clip of `tl` is `a`, one of `was` on the track `on`, as what is left of it looks now: as it was then, where nothing says that. */
  const same = (a: Clip, on: Track) => {
    const rest = restOf(a.id) ? nowOf(a.id) : givenBack(a, on), then = whole.get(a.id)?.clip;
    // A silent picture moved since to put it in time with its sound plays as much further on as what is left of it.
    const slips = a.kind === "media" && !a.volume && rest?.kind === "media" && then?.kind === "media"
      ? [0, rest.sourceIn - then.sourceIn, rest.sourceOut - then.sourceOut] : [0];
    return (b: Clip) => slips.some(by => alike(placing(a.kind === "media" ? { ...a, sourceIn: a.sourceIn + by, sourceOut: a.sourceOut + by } : a), placing(b), near))
      && alike(unplaced(rest ?? a), unplaced(b), near);
  };
  const stayed = new Set(cut.start === undefined ? [] : cut.timeline.tracks.flatMap(track => through(track, cut.start!).map(c => c.id)));
  const parts = (timeline: Timeline, start: number) => straightenJoinFades(timeline, fps).map(track => ({ track, clips: through(track, start) }));
  const before = parts(was.timeline, was.start), after = parts(tl, at);
  const asBefore = () => before.every(({ track, clips: had }) => {
    const has = after.find(o => o.track.id === track.id)?.clips ?? [], back = had.map(a => same(a, track));
    return back.every(is => has.some(is)) && has.every(b => !stayed.has(b.id) || back.some(is => is(b)));
  });
  /** A silent picture and its sound, which a crossfade put on a track of its own, read as the one clip that plays both. */
  const asOne = (tracks: typeof before) => tracks.forEach(({ track, clips }) => clips.forEach((picture, i) => {
    if (track.kind !== "video" || picture.kind !== "media" || plays(track, picture)) return;
    for (const own of tracks) {
      const sound = own.clips.find(c => isSoundOf(own.track, c, picture) && alike(placing(c), placing(picture), near));
      if (sound?.kind !== "media") continue;
      clips[i] = { ...picture, volume: sound.volume, volumeKeyframes: sound.volumeKeyframes };
      sounds.set(picture.id, sound.id);
      own.clips = own.clips.filter(c => c !== sound);
      return;
    }
  }));
  // They can be back in the shot beside their own, and only one of the two has its sound on a track for it.
  const clips = asBefore() || (asOne(before), asOne(after), asBefore());
  return clips && was.timeline.markers.every(m => {
    const is = tl.markers.find(({ id }) => id === m.id), now = head.markers.find(({ id }) => id === m.id);
    // One that isn't at the join in the video was moved since, and stays where that put it.
    const lost = (from: number, before?: number, after?: number, left?: number) => before !== undefined && after !== undefined && left !== undefined
      && Math.abs(left - join) <= near && before >= from && before <= was.start + length - near && Math.abs(after - at - (before - was.start)) > 1 / fps;
    // One the video had when the cut was first made can have been left at its join, where they start: `putBackOver` has
    // seen to that.
    const from = cut.timeline.markers.some(({ id }) => id === m.id) ? near : -near;
    return !lost(was.start + from, m.time, is?.time, now?.time) && !lost(was.start + near, m.end, is?.end, now?.end);
  });
}

/** Whether shot `b` starts where `a` ends and plays straight on from it. */
const straightOn = (a: Clip, b: Clip, near: number) => a.kind === "media" && b.kind === "media" && a.mediaId === b.mediaId && !b.transitionIn && a.timelineIn < b.timelineIn
  && Math.abs(b.timelineIn - clipEnd(a)) <= near && Math.abs(b.sourceIn - a.sourceOut) <= near * a.speed;

/**
 * Whether the shot `was` of the original played as far as `t`, or was one with the shots that did: they looked like it and
 * each played straight on into the next, as the pieces do that what a first cut left out divides a take into. Those are
 * noted in `played`: the footage goes back on the clip that is left of `was`.
 */
function playedTo({ timeline }: OriginalCut, was: MediaClip, t: number, near: number, played: PlayedThen): boolean {
  const { clips } = timeline.tracks.find(track => track.clips.includes(was))!, sooner = t < was.timelineIn;
  const onward = (a: Clip, b: Clip) => straightOn(a, b, near) && alike(unplaced(a), unplaced(b), near);
  let shot: Clip | undefined = was;
  while (shot && (sooner ? shot.timelineIn > t + near : clipEnd(shot) < t - near)) {
    const from: Clip = shot;
    shot = clips.find(c => sooner ? onward(c, from) : onward(from, c));
    if (shot) played.set(shot.id, shot);
  }
  return !!shot;
}

/** How far each edge of an applied cut at `at` can move locally without crossing another clip or edit. */
export interface CutAdjustBounds {
  /** For a layered cut, verify the move on its original, aligned footage, never a staggered picture or a later overlay. */
  anchorTrackIds?: string[];
  /** Most negative delta allowed on the cut's start edge (trimming left clip shorter), in seconds. */
  minStartDelta: number;
  /** Most positive delta allowed on the cut's start edge (restoring cut footage), in seconds. */
  maxStartDelta: number;
  /** Most negative delta allowed on the cut's end edge (restoring cut footage), in seconds. */
  minEndDelta: number;
  /** Most positive delta allowed on the cut's end edge (trimming right clip shorter), in seconds. */
  maxEndDelta: number;
  /**
   * The footage before the join starts at another cut's join of the same recording: the start edge dragged that far
   * takes all of it out and the two cuts meet. `delta` is the start delta that does (`minStartDelta` then), and
   * `short` the most negative one that still leaves a clip there (a frame and its fades); one between them
   * can't leave a clip, so it connects the cuts.
   */
  connectStart?: { delta: number; short: number };
  /** The same after the join: the end edge dragged `delta` takes out all the footage up to the next cut's join. */
  connectEnd?: { delta: number; short: number };
}

/**
 * Footage other cuts took out at the same join, beside this cut's: once two cuts meet, their join is missing both. `lead`
 * is what cuts before this one took out there, `trail` what cuts after it did. This cut's edge on that side stays put.
 */
export interface CutNeighbours { lead?: number; trail?: number }

interface CutContext extends CutNeighbours {
  original?: OriginalCut;
}

/**
 * Why an applied cut can't be adjusted on the spot: a clip laid across its join (`across`, the first one found), a
 * different recording on one side (`recordings`), footage at a different speed (`speed`), a transition on the join,
 * footage either side that no longer meets the cut's length (`footage`: a later edit reshaped it, or cuts beside it
 * meet it there), or edges with nowhere to go (`room`).
 */
export type CutLock =
  | { why: "across"; clip: Clip; track: Track }
  | { why: "recordings" | "speed" | "transition" | "footage" | "room" };

/**
 * A plain colour laid across a join, such as the backdrop a screen section sits on: it plays no footage, so it runs on
 * across the join and only its length follows the footage a cut puts back or takes out. Any other clip laid across a
 * join holds the join as it is.
 */
const isFill = (clip: Clip) => clip.kind === "color";

const FADE_MEET = 1e-3;
/** A piece of a clip shorter than this is never wanted (as in `ops.ts`): a clip this near a cut's edge ends on it. */
const SLIVER = 1e-3;

interface AsymmetricJoinFade {
  leftOverhang: number;
  rightOverhang: number;
  fadeOut: number;
  fadeIn: number;
}

interface ClosingTailFade {
  overhang: number;
  fadeOut: number;
}

/** Find a centered audio crossfade overlapping `at` on `track`, before `straightenCrossfades` removes it. */
function findCrossfadeAt(track: Track, at: number, near: number): number | undefined {
  const clips = track.clips;
  for (let i = 0; i < clips.length; i++) {
    const left = clips[i]!;
    if (left.timelineIn > at + FADE_MEET) break;
    const leftEnd = clipEnd(left);
    if (left.kind !== "media" || !left.audioFadeOut || leftEnd < at - FADE_MEET) continue;
    for (let j = i + 1; j < clips.length && clips[j]!.timelineIn < leftEnd - FADE_MEET; j++) {
      const right = clips[j]!;
      const overlap = leftEnd - right.timelineIn;
      if (right.kind !== "media" || right.timelineIn <= left.timelineIn + FADE_MEET || overlap <= FADE_MEET) continue;
      if (Math.abs(left.audioFadeOut - overlap) > CROSSFADE_TOL || Math.abs(right.audioFadeIn - overlap) > CROSSFADE_TOL) continue;
      const join = right.timelineIn + overlap / 2;
      if (Math.abs(join - at) <= Math.max(0.5 / 24, near) + FADE_MEET) return overlap;
    }
  }
  return undefined;
}

function asymmetricJoinFadeAt(left: MediaClip, right: MediaClip, leftEnd: number, at: number, near: number): AsymmetricJoinFade | undefined {
  if (right.mediaId !== left.mediaId || right.speed !== left.speed) return undefined;
  if (left.timelineIn >= at - near || leftEnd < at - near) return undefined;
  if (right.timelineIn > at + near || clipEnd(right) <= at + near) return undefined;
  const leftOverhang = Math.max(0, leftEnd - at);
  const rightOverhang = Math.max(0, at - right.timelineIn);
  if (leftOverhang <= near && rightOverhang <= near) return undefined;
  if (leftOverhang > (left.audioFadeOut ?? 0) + CROSSFADE_TOL) return undefined;
  if (rightOverhang > (right.audioFadeIn ?? 0) + CROSSFADE_TOL) return undefined;
  if ((leftOverhang > near && !(left.audioFadeOut > 0)) || (rightOverhang > near && !(right.audioFadeIn > 0))) return undefined;
  if (!(left.audioFadeOut > 0) && !(right.audioFadeIn > 0)) return undefined;
  return {
    leftOverhang,
    rightOverhang,
    fadeOut: left.audioFadeOut,
    fadeIn: right.audioFadeIn,
  };
}

/**
 * Straighten an asymmetric or one-sided audio fade overlap at cut join `at` (for example after an audio join cleanup
 * trimmed one side back to the picture cut and shortened its fade while leaving the other side's crossfade overhang).
 * Only touches same-media overlapping audio clips whose fade covers each side's overhang past `at`.
 */
function straightenAsymmetricJoinAudio(track: Track, at: number, near: number): AsymmetricJoinFade | undefined {
  if (track.kind !== "audio") return undefined;
  const clips = track.clips;
  for (let i = 0; i < clips.length; i++) {
    const left = clips[i]!;
    if (left.timelineIn >= at - near) break;
    const leftEnd = clipEnd(left);
    if (left.kind !== "media" || leftEnd < at - near) continue;
    for (let j = i + 1; j < clips.length && clips[j]!.timelineIn < leftEnd - FADE_MEET; j++) {
      const right = clips[j]!;
      if (right.kind !== "media") continue;
      const saved = asymmetricJoinFadeAt(left, right, leftEnd, at, near);
      if (!saved) continue;
      clips[i] = { ...(leftEnd > at ? trimTail(left, at) : left), audioFadeOut: 0 };
      clips[j] = { ...(right.timelineIn < at ? trimHead(right, at) : right), audioFadeIn: 0 };
      return saved;
    }
  }
  return undefined;
}

/**
 * Return shallow copies of `timeline`'s tracks with centered audio crossfades and asymmetric audio join fades
 * straightened back to their cut joins, matching `inspectCutJoin` without mutating `timeline`.
 */
export function straightenJoinFades(timeline: Timeline, fps: number): Track[] {
  const duration = timelineDuration(timeline);
  const near = 0.5 / fps;
  const tracks = timeline.tracks.map(track => ({
    ...track,
    clips: [...track.clips].sort((a, b) => a.timelineIn - b.timelineIn),
  }));
  for (const track of tracks) straightenCrossfades(track, 0, duration);
  const videoJoins = [...new Set(tracks.flatMap(track =>
    track.kind !== "video" ? [] : track.clips.flatMap(clip =>
      clip.kind !== "media" || clip.enabled === false ? [] : [clip.timelineIn, clipEnd(clip)],
    ),
  ))].sort((a, b) => a - b);
  if (!videoJoins.length) return tracks;
  for (const track of tracks) {
    if (track.kind !== "audio") continue;
    const clips = track.clips;
    for (let i = 0; i < clips.length; i++) {
      const left = clips[i]!;
      if (left.kind !== "media" || left.enabled === false) continue;
      const leftEnd = clipEnd(left);
      for (let j = i + 1; j < clips.length && clips[j]!.timelineIn < leftEnd - FADE_MEET; j++) {
        const right = clips[j]!;
        if (right.kind !== "media" || right.enabled === false) continue;
        if (!(left.audioFadeOut > 0) && !(right.audioFadeIn > 0)) continue;
        const low = firstIndex(videoJoins, at => at >= right.timelineIn - near);
        let chosen: number | undefined;
        for (let k = low; k < videoJoins.length && videoJoins[k]! <= leftEnd + near; k++) {
          const at = videoJoins[k]!;
          if (asymmetricJoinFadeAt(left, right, leftEnd, at, near)) { chosen = at; break; }
        }
        if (chosen === undefined) continue;
        clips[i] = { ...(leftEnd > chosen ? trimTail(left, chosen) : left), audioFadeOut: 0 };
        clips[j] = { ...(right.timelineIn < chosen ? trimHead(right, chosen) : right), audioFadeIn: 0 };
        break;
      }
    }
  }
  return tracks;
}

interface JoinTrackInfo {
  /** A silent picture cut deliberately a little before/after the dialogue, or a later overlay split at the join. */
  offset?: number;
  overlay?: boolean;
  track: Track;
  left?: MediaClip;
  right?: MediaClip;
  fade?: number;
  asymFade?: AsymmetricJoinFade;
  tailFade?: ClosingTailFade;
  /** Where the version the cut was made on has the shot that starts or ends the video beside it (`ranInto`). */
  ran?: RanInto;
  /** A plain colour laid across the join on this track (`isFill`): it runs on, and its end moves with the footage after the join. */
  fill?: Clip;
  /** A clip that ends (`left`) or starts at the join with none on the other side of it. */
  alone?: { left?: Clip; right?: Clip };
}

const plainPicture = (c: Clip | undefined): c is MediaClip => c?.kind === "media" && c.enabled !== false
  && !c.reverse && !c.freezeFrame && !c.speedKeyframes?.length && c.speed === 1;
const silentPicture = (c: MediaClip) => c.volume === 0 && !c.volumeKeyframes?.length;

// The original track must actually contain both source edges at this displacement. Equal gap lengths alone
// can describe unrelated shots. A cut shifted on one picture track never establishes the join by itself.
function originalPair(original: OriginalCut, track: Track, left: MediaClip, right: MediaClip,
  offset: number, length: number, near: number) {
  const start = original.start + offset;
  return original.timeline.tracks.find(t => t.id === track.id)?.clips.some(c => plainPicture(c)
    && c.mediaId === left.mediaId && c.mediaId === right.mediaId && c.timelineIn <= start && clipEnd(c) >= start + length
    && Math.abs(sourceAt(c, start) - left.sourceOut) <= near && Math.abs(sourceAt(c, start + length) - right.sourceIn) <= near);
}

function staggeredPicture(track: Track, across: Clip, at: number, length: number, near: number,
  original: OriginalCut): JoinTrackInfo | undefined {
  if (track.kind !== "video" || !plainPicture(across) || !silentPicture(across)) return;
  const index = track.clips.indexOf(across);
  const matches: JoinTrackInfo[] = [];
  for (const i of [index - 1, index]) {
    const left = track.clips[i], right = track.clips[i + 1];
    if (!plainPicture(left) || !plainPicture(right) || !silentPicture(left) || !silentPicture(right) || right.transitionIn || left.videoFadeOut || right.videoFadeIn) continue;
    const offset = right.timelineIn - at;
    if (Math.abs(offset) > 0.5 || Math.abs(clipEnd(left) - right.timelineIn) > 1e-6
      || Math.abs(right.sourceIn - left.sourceOut - length) > 1e-3) continue;
    if (!originalPair(original, track, left, right, offset, length, near)) continue;
    if (track.clips.some(c => c !== left && c !== right && c.timelineIn <= Math.max(at, right.timelineIn) + near
      && clipEnd(c) >= Math.min(at, right.timelineIn) - near)) continue;
    matches.push({ track, left, right, offset });
  }
  return matches.length === 1 ? matches[0] : undefined;
}

interface RanInto { slip: number; room: number }

/**
 * Where the version a cut was made on has the shot beside it that starts or ends the video now, by what plays at `t` there,
 * where the cut let go of it: how much further into its recording that shot is (`slip`), as a picture moved since to sit
 * with its sound is, and how long the footage had been playing by then, or played on (`room`), in the cut's own time.
 * Undefined for a shot laid in there since.
 */
function ranInto({ timeline }: OriginalCut, clip: MediaClip, side: "left" | "right", t: number, near: number): RanInto | undefined {
  const source = sourceAt(clip, side === "left" ? clipEnd(clip) : clip.timelineIn);
  return timeline.tracks.flatMap(({ clips }) => clips.flatMap((was): RanInto[] => {
    if (was.kind !== "media" || was.mediaId !== clip.mediaId || !!was.freezeFrame !== !!clip.freezeFrame || !!was.reverse !== !!clip.reverse
      || was.timelineIn > t + 2 * near || clipEnd(was) < t - 2 * near) return [];
    const slip = Math.abs(source - sourceAt(was, t));
    let last: Clip = was;
    for (let next: Clip | undefined = was; next; next = clips.find(c => side === "left" ? straightOn(last, c, near) : straightOn(c, last, near))) last = next;
    return slip > MAX_PICTURE_OFFSET ? [] : [{ slip, room: Math.max(0, side === "left" ? clipEnd(last) - t : t - last.timelineIn) }];
  })).sort((a, b) => a.slip - b.slip || b.room - a.room)[0];
}

/**
 * Inspect a timeline at cut join `at` with removed duration `length`, returning affected tracks or undefined if unsafe.
 * `missing` is all the footage the join is missing, when cuts beside this one meet it there (`CutNeighbours`).
 */
function inspectCutJoin(tl: Timeline, at: number, length: number, fps: number, missing = length,
  report?: (lock: CutLock) => void, original?: OriginalCut): JoinTrackInfo[] | undefined {
  if (!(length > 0)) return void report?.({ why: "footage" });
  const near = 0.5 / fps;
  const duration = timelineDuration(tl);
  const opening = at <= near;
  const hasAnyStartingAtOrAfter = tl.tracks.some(track => track.clips.some(clip => clip.timelineIn >= at - near));
  const closing = !opening && !hasAnyStartingAtOrAfter && duration > near && tl.tracks.every(track => {
    const last = track.clips.at(-1);
    if (!last) return true;
    const end = clipEnd(last);
    if (end <= at + near) return true;
    return track.kind === "audio" && last.kind === "media" && last.audioFadeOut > 0 && end - at <= last.audioFadeOut + CROSSFADE_TOL;
  });
  const infos: JoinTrackInfo[] = [];
  // Layered moves require one unambiguous interior join, independent of neighbouring cuts.
  const source = !opening && !closing && missing === length ? original : undefined;
  let matched = 0;
  // A clip laid across the join, said only once another track shows the cut's join: with none, there's no join here.
  let across: { clip: Clip; track: Track } | undefined;

  tracks: for (const track of tl.tracks) {
    const fade = findCrossfadeAt(track, at, near);
    straightenCrossfades(track, at, at);
    const asymFade = fade === undefined ? straightenAsymmetricJoinAudio(track, at, near) : undefined;
    let tailFade: ClosingTailFade | undefined;
    if (closing && track.kind === "audio" && track.clips.length) {
      const lastIdx = track.clips.length - 1;
      const last = track.clips[lastIdx]!;
      const end = clipEnd(last);
      if (last.kind === "media" && last.audioFadeOut > 0 && end > at + near && end - at <= last.audioFadeOut + CROSSFADE_TOL) {
        tailFade = { overhang: end - at, fadeOut: last.audioFadeOut };
        track.clips[lastIdx] = { ...trimTail(last, at), audioFadeOut: 0 };
      }
    }
    const ends: Clip[] = [], starts: Clip[] = [];
    let fill: Clip | undefined;
    for (const clip of track.clips) {
      const end = clipEnd(clip);
      if (Math.abs(clip.timelineIn - at) <= near) starts.push(clip);
      else if (Math.abs(end - at) <= near) ends.push(clip);
      else if (clip.timelineIn < at && end > at) {
        if (!isFill(clip) || fill) {
          const pair = source && staggeredPicture(track, clip, at, length, near, source);
          if (pair) {
            infos.push(pair);
            continue tracks;
          }
          if (!report) return;
          across ??= { clip, track };
          continue tracks;
        }
        fill = clip;
      }
    }
    if (ends.length > 1 || starts.length > 1) return void report?.({ why: "footage" });
    const left = ends[0], right = starts[0];
    if (fill && (left || right)) {
      if (!report) return;
      across ??= { clip: fill, track };
      continue;
    }
    if (fill) {
      infos.push({ track, fill });
      continue;
    }
    if (left && right) {
      if (left.kind !== "media" || right.kind !== "media" || left.mediaId !== right.mediaId) return void report?.({ why: "recordings" });
      if (left.speed !== right.speed) return void report?.({ why: "speed" });
      if (right.transitionIn) return void report?.({ why: "transition" });
      const out = missingBetween(left, right), afterFrame = left.freezeFrame ? (right.sourceIn - left.sourceIn) / left.speed : out;
      if (Math.min(Math.abs(out - missing), Math.abs(afterFrame - missing)) > 1 / fps) {
        // A later silent overlay split exactly at the join has no original footage to restore. Ripple its
        // two pieces independently, just like separate clips ending and starting there on different tracks.
        if (source && track.kind === "video" && !source.timeline.tracks.some(t => t.id === track.id)
          && silentPicture(left) && silentPicture(right) && Math.abs(clipEnd(left) - at) < 1e-6 && Math.abs(right.timelineIn - at) < 1e-6) {
          infos.push({ track, overlay: true });
          continue;
        }
        return void report?.({ why: "footage" });
      }
      matched++;
      infos.push({ track, left, right, fade, asymFade });
    } else if (opening && !left && right) {
      if (right.kind !== "media") return void report?.({ why: "recordings" });
      if (right.transitionIn) return void report?.({ why: "transition" });
      matched++;
      infos.push({ track, right, ran: original && ranInto(original, right, "right", original.start + missing, near) });
    } else if (closing && left && !right) {
      if (left.kind !== "media") return void report?.({ why: "recordings" });
      matched++;
      infos.push({ track, left, tailFade, ran: original && ranInto(original, left, "left", original.start + length - missing, near) });
    } else if (left || right) {
      // One track has an unrelated clip ending/starting at `at` with no matching cut pair.
      infos.push({ track, alone: { left, right } });
    } else {
      infos.push({ track });
    }
  }
  if (across) return void report?.(matched ? { why: "across", ...across } : { why: "footage" });
  if (!matched) return void report?.({ why: "footage" });
  // Nothing on the other side of the video's start or end says how much is missing there. It is this cut's join where a shot
  // is still where the cut left it: another cut can have taken more of that shot since, or all of it.
  const isThere = original && (opening || closing) ? infos.some(({ left, right, ran }) => ran && ran.slip <= (left ?? right)!.speed / fps)
    // On an opening cut, synced multi-track recordings (e.g. screen + camera) may start slightly apart; require at least
    // one track to hold the full removed opening while `cutAdjustBounds` clamps restoration to the shortest track's start.
    : !opening || infos.some(i => i.right && startsSooner(i.right, 0) >= length - 1 / fps);
  if (!isThere) return void report?.({ why: "footage" });
  return infos;
}

/** Take any fade at join `at` on every track back to a straight cut there, and say which tracks had one and how long. */
function straightenJoinAt(tl: Timeline, at: number, near: number): Map<string, number> {
  const fades = new Map<string, number>();
  for (const track of tl.tracks) {
    const fade = findCrossfadeAt(track, at, near);
    straightenCrossfades(track, at, at);
    const asym = fade === undefined ? straightenAsymmetricJoinAudio(track, at, near) : undefined;
    const length = fade ?? (asym && Math.max(asym.fadeOut, asym.fadeIn));
    if (length) fades.set(track.id, length);
  }
  return fades;
}

/**
 * Where the footage before (`side` "start") or after ("end") cut join `at` meets another cut's join of the same
 * recording, every track alike, and nothing else runs across it: the edge dragged that far takes all that footage out and
 * the two cuts meet. Undefined where the footage runs to the video's start or end, or the other join isn't that simple.
 */
function neighbourJoin(head: Timeline, at: number, length: number, fps: number, side: "start" | "end", missing: number): number | undefined {
  const near = 0.5 / fps;
  const probe = structuredClone(head);
  const infos = inspectCutJoin(probe, at, length, fps, missing);
  // The picture's join says where the footage begins; crossfaded sound overlaps it by half its fade.
  const piece = infos?.find(i => i.track.kind === "video" && (side === "start" ? i.left : i.right));
  const edge = piece && (side === "start" ? piece.left!.timelineIn : clipEnd(piece.right!));
  if (!infos || edge === undefined || edge <= near || edge >= timelineDuration(probe) - near) return;
  const tl = structuredClone(head);
  straightenJoinAt(tl, at, near);
  straightenJoinAt(tl, edge, near);
  for (const { track, left, right } of infos) {
    const own = side === "start" ? left : right;
    if (!own) continue;
    // This track's piece, as it is with both joins straight, and the clip of the other cut beside it.
    const clips = tl.tracks.find(t => t.id === track.id)?.clips ?? [];
    const piece = clips.find(c => Math.abs((side === "start" ? clipEnd(c) : c.timelineIn) - at) <= near);
    const other = clips.find(c => Math.abs((side === "start" ? clipEnd(c) : c.timelineIn) - edge) <= near && c !== piece);
    if (!piece || !other || piece.kind !== "media" || other.kind !== "media") return;
    if (Math.abs((side === "start" ? piece.timelineIn : clipEnd(piece)) - edge) > near) return;
    const [first, second] = side === "start" ? [other, piece] : [piece, other];
    if (first.mediaId !== second.mediaId || first.speed !== second.speed || second.transitionIn) return;
    if ((second.sourceIn - first.sourceOut) / first.speed <= near) return;
    if (clips.some(c => c !== first && c !== second && c.timelineIn < edge - near && clipEnd(c) > edge + near)) return;
  }
  return edge;
}

/**
 * Legal local edge-drag bounds for an applied cut at `at` (with removed duration `length`), or undefined when
 * another edit spans the join or the join isn't a clean local cut (same safety contract as `putBackCut`).
 */
export function cutAdjustBounds(head: Timeline, at: number, length: number, fps: number, media?: readonly MediaAsset[],
  neighbours: CutContext = {}): CutAdjustBounds | undefined {
  return adjustBounds(head, at, length, fps, media, neighbours);
}

/**
 * Why an applied cut's edges can't be dragged on the spot (`cutAdjustBounds` answers nothing), or undefined when they
 * can. The interface says it on the cut's dimmed handles, so the editor knows to ask Scarlet instead.
 */
export function cutAdjustLock(head: Timeline, at: number, length: number, fps: number, media?: readonly MediaAsset[],
  neighbours: CutContext = {}): CutLock | undefined {
  let lock: CutLock | undefined;
  return adjustBounds(head, at, length, fps, media, neighbours, found => { lock ??= found; }) ? undefined : lock ?? { why: "footage" };
}

function adjustBounds(head: Timeline, at: number, length: number, fps: number, media: readonly MediaAsset[] | undefined,
  { lead = 0, trail = 0, original }: CutContext, report?: (lock: CutLock) => void): CutAdjustBounds | undefined {
  const near = 0.5 / fps;
  const led = lead > near, trailed = trail > near;
  const missing = length + (led ? lead : 0) + (trailed ? trail : 0);
  const tl = structuredClone(head);
  const infos = inspectCutJoin(tl, at, length, fps, missing, report, original);
  if (!infos) return;
  const anchorTrackIds = original && infos.some(i => i.offset || i.overlay)
    ? infos.filter(i => !i.offset && i.track.kind === "video" && plainPicture(i.left) && plainPicture(i.right)
      && originalPair(original, i.track, i.left, i.right, 0, length, near)).map(i => i.track.id)
    : undefined;
  if (anchorTrackIds && !anchorTrackIds.length) return void report?.({ why: "footage" });
  const minClip = 1 / fps;
  const assets = media ? new Map(media.map(a => [a.id, a])) : undefined;
  let minStartDelta = -Infinity, maxStartDelta = Infinity;
  let minEndDelta = -Infinity, maxEndDelta = Infinity;
  let hasLeft = false, hasRight = false;
  // A colour laid across the join keeps two frames either side of it, so the join stays inside it and never reads as its end.
  let fillStart = -Infinity, fillEnd = Infinity;

  for (const { left, right, fill, ran, offset = 0 } of infos) {
    if (fill) {
      fillStart = Math.max(fillStart, fill.timelineIn + 2 / fps - at);
      fillEnd = Math.min(fillEnd, clipEnd(fill) - 2 / fps - at);
    }
    if (left) {
      hasLeft = true;
      const dur = clipDuration(left);
      const minKeep = Math.max(minClip + Math.max(0, offset), (left.audioFadeIn ?? 0) + (left.audioFadeOut ?? 0) + minClip, (left.videoFadeIn ?? 0) + (left.videoFadeOut ?? 0) + minClip);
      const maxTrimLeft = Math.max(0, dur - minKeep);
      minStartDelta = Math.max(minStartDelta, -maxTrimLeft);
      if (right) {
        // On a ramp that slows it, the footage takes longer to play than the cut was long.
        maxStartDelta = Math.min(maxStartDelta, left.freezeFrame ? 0 : onRamp(left) && !trailed ? Math.max(length, playsOnTo(left, right.sourceIn)) : length);
      } else {
        const assetDur = assets?.get(left.mediaId)?.duration;
        const avail = assetDur !== undefined ? Math.max(0, playsOnTo(left, assetDur)) : length;
        maxStartDelta = Math.min(maxStartDelta, length, avail, ran?.room ?? Infinity);
      }
    }
    if (right) {
      hasRight = true;
      const dur = clipDuration(right);
      const minKeep = Math.max(minClip + Math.max(0, -offset), (right.audioFadeIn ?? 0) + (right.audioFadeOut ?? 0) + minClip, (right.videoFadeIn ?? 0) + (right.videoFadeOut ?? 0) + minClip);
      const maxTrimRight = Math.max(0, dur - minKeep);
      maxEndDelta = Math.min(maxEndDelta, maxTrimRight);
      if (left) {
        minEndDelta = Math.max(minEndDelta, -(onRamp(right) && !led ? Math.max(length, startsSooner(right, left.sourceOut)) : length));
      } else {
        minEndDelta = Math.max(minEndDelta, -Math.min(length, startsSooner(right, 0), ran?.room ?? Infinity));
      }
    }
  }
  // An edge another cut meets is that cut's too: moving it would take out or put back footage of the other's. One of a
  // clip that plays backwards, or starts held, has other footage past it than the recording has there.
  const startStays = !hasLeft || led || infos.some(i => i.left?.reverse), endStays = !hasRight || trailed || infos.some(i => i.right?.reverse || i.right?.freezeFrame);
  if (startStays) { minStartDelta = 0; maxStartDelta = 0; }
  if (endStays) { minEndDelta = 0; maxEndDelta = 0; }
  // Sound on a track of its own stops while a frame is held, with nothing before the join to say how much of it the cut took:
  // footage put back after the frame would play without it. What only comes in at the join lost nothing there.
  const lost = (track: Track) => !original || original.timeline.tracks.some(t => t.id === track.id && t.clips.some(c => c.kind === "media"
    && c.timelineIn < original.start + length - near && clipEnd(c) > original.start + near));
  if (infos.some(i => i.left?.freezeFrame) && infos.some(i => !i.left && !i.overlay && lost(i.track)
    && i.track.clips.some(c => c.kind === "media" && Math.abs(c.timelineIn - at) <= near))) minEndDelta = 0;
  minStartDelta = Math.max(minStartDelta, Math.min(0, fillStart));
  maxEndDelta = Math.min(maxEndDelta, Math.max(0, fillEnd));
  if (minStartDelta > maxStartDelta + 1e-6 || minEndDelta > maxEndDelta + 1e-6) return void report?.({ why: "room" });
  const before = !startStays && !anchorTrackIds ? neighbourJoin(head, at, length, fps, "start", missing) : undefined;
  const after = !endStays && !anchorTrackIds ? neighbourJoin(head, at, length, fps, "end", missing) : undefined;
  // Meeting the next cut along can't take the join out of a colour laid across it.
  const connectStart = before !== undefined && before - at < minStartDelta && before - at >= fillStart ? { delta: before - at, short: Math.min(0, minStartDelta) } : undefined;
  const connectEnd = after !== undefined && after - at > maxEndDelta && after - at <= fillEnd ? { delta: after - at, short: Math.max(0, maxEndDelta) } : undefined;
  return {
    ...(anchorTrackIds && { anchorTrackIds }),
    minStartDelta: connectStart?.delta ?? Math.min(0, minStartDelta),
    maxStartDelta: Math.max(0, maxStartDelta),
    minEndDelta: Math.min(0, minEndDelta),
    maxEndDelta: connectEnd?.delta ?? Math.max(0, maxEndDelta),
    ...(connectStart && { connectStart }),
    ...(connectEnd && { connectEnd }),
  };
}

/**
 * Adjust an applied cut's left and/or right edge directly on the timeline, without invoking a model.
 * `deltaStart > 0` restores footage onto the end of the clip before the join; `deltaStart < 0` trims more off it.
 * `deltaEnd < 0` restores footage onto the start of the clip after the join; `deltaEnd > 0` trims more off it.
 * Pulling both edges together (remaining cut <= half a frame) puts back the whole cut, matching `putBackCut`. Beside a
 * shot on a speed ramp they can meet with footage still out: the join stays then, and with the version the cut was made
 * on (`original`) it answers nothing.
 * An edge dragged past the last frame it can leave of the footage between this cut and the next one along takes all of
 * that footage out (`CutAdjustBounds.connectStart`, `connectEnd`): the two cuts meet at one join.
 */
export function adjustCut(head: Timeline, at: number, length: number, deltaStart: number, deltaEnd: number, fps: number, media?: readonly MediaAsset[],
  neighbours: CutContext = {}): Timeline | undefined {
  const near = 0.5 / fps;
  const led = (neighbours.lead ?? 0) > near, trailed = (neighbours.trail ?? 0) > near;
  const missing = length + (led ? neighbours.lead! : 0) + (trailed ? neighbours.trail! : 0);
  if (Math.abs(length + deltaEnd - deltaStart) <= near && !led && !trailed) {
    // Pulled all the way to zero: restore full footage for interior, opening, or closing cuts.
    const whole = putBackCut(head, at, length, fps, neighbours.original);
    if (whole) return whole;
  }
  const bounds = cutAdjustBounds(head, at, length, fps, media, neighbours);
  if (!bounds) return;
  const eps = 1e-4;
  // Past the last frame the edge can leave, it connects: there is no clip shorter than that to leave.
  const { connectStart, connectEnd } = bounds;
  if (connectStart && deltaStart < connectStart.short - eps && deltaStart >= connectStart.delta - near) deltaStart = connectStart.delta;
  if (connectEnd && deltaEnd > connectEnd.short + eps && deltaEnd <= connectEnd.delta + near) deltaEnd = connectEnd.delta;
  if (deltaStart < bounds.minStartDelta - eps || deltaStart > bounds.maxStartDelta + eps) return;
  if (deltaEnd < bounds.minEndDelta - eps || deltaEnd > bounds.maxEndDelta + eps) return;
  const connectsStart = !!connectStart && deltaStart === connectStart.delta;
  const connectsEnd = !!connectEnd && deltaEnd === connectEnd.delta;
  const newLength = length + deltaEnd - deltaStart;

  const tl = structuredClone(head);
  // The fades at the join this cut meets go back to straight cuts first, and come back at the one join left.
  const metFades = new Map<string, number>();
  for (const met of [connectsStart ? at + deltaStart : undefined, connectsEnd ? at + deltaEnd : undefined]) {
    if (met !== undefined) for (const [track, fade] of straightenJoinAt(tl, met, near)) metFades.set(track, fade);
  }
  const infos = inspectCutJoin(tl, at, length, fps, missing, undefined, neighbours.original);
  if (!infos) return;
  const assets = media ? new Map(media.map(a => [a.id, a])) : undefined;
  const shift = deltaStart - deltaEnd;
  const newJoin = Math.max(0, at + deltaStart);
  // Where the footage newly cut from the clip after the join ends, on the timeline as it is now.
  const cutEnd = at + deltaEnd;
  const fadesToReplay: JoinFade[] = [];

  /** The sound of a picture beside the join, on a track of its own: it takes back the footage its picture does. */
  const soundAt = (side: "left" | "right", { track, alone }: JoinTrackInfo) => infos.flatMap(i => {
    const picture = i.track.kind === "video" && i.left && i.right && i[side], sound = alone?.[side];
    return picture && !plays(i.track, picture) && isSoundOf(track, sound, picture) ? [sound] : [];
  })[0];
  for (const info of infos) {
    const { track, fade, asymFade, tailFade, fill } = info;
    const left = info.left ?? (deltaStart > 0 ? soundAt("left", info) : undefined);
    const right = info.right ?? (deltaEnd < 0 ? soundAt("right", info) : undefined);
    let nextLeft: MediaClip | undefined;
    let nextRight: MediaClip | undefined;
    // A piece the move takes out whole goes, and the clip of the cut it met is the one beside the join.
    // On a speed ramp the footage an edge lands on is read from the ramp, not the clip's base speed.
    if (left && !connectsStart) {
      const nextSourceOut = endsAt(left, deltaStart);
      if (nextSourceOut <= left.sourceIn + 1e-6) return;
      nextLeft = { ...left, sourceOut: nextSourceOut };
    }
    if (right && !connectsEnd) {
      const nextSourceIn = startsAt(right, deltaEnd);
      if (nextSourceIn < -1e-6 || nextSourceIn >= right.sourceOut - 1e-6) return;
      const keyShift = -deltaEnd;
      nextRight = {
        ...right,
        timelineIn: nextLeft ? clipEnd(nextLeft) : Math.max(0, right.timelineIn + deltaStart),
        sourceIn: Math.max(0, nextSourceIn),
        ...(right.keyframes?.length && {
          keyframes: right.keyframes.map(k => ({ ...k, time: k.time + keyShift })),
        }),
        ...(right.sphericalCamera?.keyframes?.length && { sphericalCamera: shiftSphericalCamera(right.sphericalCamera, keyShift) }),
        ...(right.volumeKeyframes?.length && {
          volumeKeyframes: right.volumeKeyframes.map(k => ({ ...k, time: k.time + keyShift })),
        }),
        // A ramp stays on the footage it was set on, as the clip's other keys do (`trimHead`).
        ...(right.speedKeyframes?.length && {
          speedKeyframes: right.speedKeyframes.map(k => ({ ...k, time: k.time + keyShift })),
        }),
      };
    }
    // Along a ramp set since, an edge can run into the footage after the join before it has gone as far as the cut is long.
    if (nextLeft && nextRight && !nextLeft.freezeFrame && nextLeft.sourceOut > nextRight.sourceIn + nextLeft.speed / fps) return;
    // Or it goes that far with footage still out, and the join stays.
    const joinStays = led || trailed || (left && right ? staysOut(left, right, deltaStart, deltaEnd) : newLength) > near;
    if ((connectsStart || connectsEnd) && left && right) {
      // The cuts meet at one join, faded as either was.
      const duration = fade ?? (asymFade && Math.max(asymFade.fadeOut, asymFade.fadeIn)) ?? metFades.get(track.id);
      if (duration) fadesToReplay.push({ at: newJoin, trackId: track.id, duration });
    } else if (left && right && fade && joinStays && nextLeft) {
      // Use this track's exact post-move join time so `crossfadeJoins` always matches even when the prior overlap drifted sub-ms from `at`.
      fadesToReplay.push({ at: clipEnd(nextLeft), trackId: track.id, duration: fade });
    } else if (left && right && asymFade && joinStays && nextLeft && nextRight) {
      const leftAssetDur = assets?.get(nextLeft.mediaId)?.duration;
      const leftAvail = leftAssetDur !== undefined ? Math.max(0, playsOnTo(nextLeft, leftAssetDur)) : asymFade.leftOverhang;
      const leftExt = Math.min(asymFade.leftOverhang, leftAvail);
      const nextLeftDur = clipDuration(nextLeft) + leftExt;
      const fadeOut = Math.min(asymFade.fadeOut, Math.max(0, nextLeftDur - nextLeft.audioFadeIn - 1e-4));
      nextLeft = { ...nextLeft, sourceOut: endsAt(nextLeft, leftExt), audioFadeOut: fadeOut };

      const rightAvail = Math.min(nextRight.timelineIn, startsSooner(nextRight, 0));
      const rightExt = Math.min(asymFade.rightOverhang, rightAvail);
      const nextRightIn = Math.max(0, startsAt(nextRight, -rightExt));
      const nextRightDur = clipDuration(nextRight) + rightExt;
      const fadeIn = Math.min(asymFade.fadeIn, Math.max(0, nextRightDur - nextRight.audioFadeOut - 1e-4));
      nextRight = {
        ...nextRight,
        timelineIn: Math.max(0, nextRight.timelineIn - rightExt),
        sourceIn: nextRightIn,
        audioFadeIn: fadeIn,
        ...(rightExt > 1e-6 && nextRight.keyframes?.length && {
          keyframes: nextRight.keyframes.map(k => ({ ...k, time: k.time + rightExt })),
        }),
        ...(rightExt > 1e-6 && nextRight.sphericalCamera?.keyframes?.length && {
          sphericalCamera: shiftSphericalCamera(nextRight.sphericalCamera, rightExt),
        }),
        ...(rightExt > 1e-6 && nextRight.volumeKeyframes?.length && {
          volumeKeyframes: nextRight.volumeKeyframes.map(k => ({ ...k, time: k.time + rightExt })),
        }),
        ...(rightExt > 1e-6 && nextRight.speedKeyframes?.length && {
          speedKeyframes: nextRight.speedKeyframes.map(k => ({ ...k, time: k.time + rightExt })),
        }),
      };
    } else if (left && !right && tailFade && newLength > near && nextLeft) {
      const leftAssetDur = assets?.get(nextLeft.mediaId)?.duration;
      const leftAvail = leftAssetDur !== undefined ? Math.max(0, playsOnTo(nextLeft, leftAssetDur)) : tailFade.overhang;
      const leftExt = Math.min(tailFade.overhang, leftAvail);
      const nextLeftDur = clipDuration(nextLeft) + leftExt;
      nextLeft = {
        ...nextLeft,
        sourceOut: endsAt(nextLeft, leftExt),
        audioFadeOut: Math.min(tailFade.fadeOut, Math.max(0, nextLeftDur - nextLeft.audioFadeIn - 1e-4)),
      };
    }
    // An edge dragged to cut more takes what plays over the newly cut footage with it, as a ripple delete does: any
    // other clip is cut where it runs into that stretch and goes where it lies wholly inside it. Only a colour runs across
    // the join itself (`inspectCutJoin`): it runs on, ending as much later or earlier as the footage after the join does.
    // Every other clip is before the join or after it.
    track.clips = track.clips.flatMap(clip => {
      if (clip === fill && clip.kind === "color") return [{ ...clip, timelineOut: clip.timelineOut + shift }];
      if ((clip === left && connectsStart) || (clip === right && connectsEnd)) return [];
      if (clip === left && nextLeft) return [nextLeft];
      if (clip === right && nextRight) return [nextRight];
      if (clip.timelineIn < at - near) {
        if (deltaStart >= 0 || clipEnd(clip) <= newJoin + SLIVER) return [clip];
        return clip.timelineIn >= newJoin - SLIVER ? [] : [trimTail(clip, newJoin)];
      }
      if (deltaEnd <= 0 || clip.timelineIn >= cutEnd - SLIVER) return [shiftClip(clip, shift)];
      return clipEnd(clip) <= cutEnd + SLIVER ? [] : [shiftClip(trimHead(clip, cutEnd), shift)];
    });
  }

  const { original } = neighbours, marked = new Map(original?.timeline.markers.map(m => [m.id, m]));
  /** Where a time goes. One the cut left at its join goes back to its place once the footage there plays again, and stays at the join till then. */
  const placed = (time: number, then?: number) => {
    if (original && then !== undefined && Math.abs(time - at) <= near && then >= original.start - near && then <= original.start + length + near) {
      const from = original.start + deltaStart, to = original.start + length + deltaEnd;
      return newJoin + Math.min(0, then - from) + Math.max(0, then - to);
    }
    return time >= at - near ? Math.max(newJoin, time + shift) : deltaStart < 0 ? Math.min(time, newJoin) : time;
  };
  for (const m of tl.markers) {
    const then = marked.get(m.id);
    if (m.end !== undefined) m.end = placed(m.end, then?.end);
    m.time = placed(m.time, then?.time);
  }

  if (original && newLength <= near) {
    // Put back whole, it brings back all the cut took. A cut that meets this one took its share of what lay over them both.
    const end = original.start + length, played: PlayedThen = new Map();
    for (const { track, left, right, offset = 0 } of infos) {
      const moved = { ...original, start: original.start + offset };
      const shots = shotsThen(moved, track, led ? undefined : left, trailed ? undefined : right, end + offset, near, played);
      // Each side takes back only footage its own shot played, and all that it played in that time.
      if (!shots || (shots.l && !playedTo(moved, shots.l.was, moved.start + deltaStart, near, played)) || (shots.r && !playedTo(moved, shots.r.was, end + offset + deltaEnd, near, played))) return;
      if ((shots.l && !keepsPace(left!, clipEnd(left!), shots.l.was, moved.start, deltaStart, near))
        || (shots.r && !keepsPace(right!, right!.timelineIn, shots.r.was, end + offset, deltaEnd, near))) return;
    }
    const done = new Set(played.values());
    if (led || trailed ? original.timeline.tracks.some(t => t.clips.some(c => !done.has(c) && c.timelineIn < end - near && clipEnd(c) > original.start + near))
      : !putBackOver(tl, head, original, at, length, near, played)) return;
  }

  if (fadesToReplay.length) {
    return crossfadeJoins(tl, media ? [...media] : undefined, [], fadesToReplay[0]!.duration!, { only: fadesToReplay }).timeline;
  }
  return tl;
}

const TIMING = new Set(["sourceIn", "sourceOut", "timelineIn", "timelineOut", "speed", "id", "kind", "mediaId"]);
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
/** Clip fields whose items are timed from the clip's start. */
const KEYED = new Set(["keyframes", "volumeKeyframes"]);
/** Seconds an edit's named stretch can reach into the clip beside its own: a model gives ranges in round numbers. */
const NAMED_BESIDE = 0.05;

/**
 * A clip's effects with what a change did to them undone. Several edits add to the one list, so it is undone an effect at
 * a time, where the effect still is as the change left it.
 */
function effectsBack(now: Effect[], made: Effect[], old: Effect[]): Effect[] {
  const named = (effects: Effect[]) => effects.map((effect, i) => ({ id: `${effect.type} ${effects.slice(0, i).filter(e => e.type === effect.type).length}`, effect }));
  const current = named(now), set = named(made);
  const still = ({ id }: { id: string }) => same(current.find(e => e.id === id), set.find(e => e.id === id));
  try { return mergeItems(set.filter(still), named(old).filter(still), current, (_, before) => before).map(e => e.effect); } catch { return now; }
}

const mediaOf = (track?: Track) => track?.clips.filter((c): c is MediaClip => c.kind === "media") ?? [];
/** Whether `piece` plays footage `clip` does: more than a frame of it (`near`), or most of a piece no longer than that. */
const sharesFootage = (clip: MediaClip, piece: MediaClip, near: number) => clip.mediaId === piece.mediaId &&
  Math.min(clip.sourceOut, piece.sourceOut) - Math.max(clip.sourceIn, piece.sourceIn) > Math.min(near * clip.speed, (piece.sourceOut - piece.sourceIn) / 2);

/** A sound put on a track of its own since an edit was made, with the picture it goes with: `named` where its name says so. */
interface SoundCopy { sound: MediaClip; picture?: MediaClip; named?: boolean }

/**
 * The sounds a J or L cut or a crossfade has put on a track of their own since `after`. Each is a copy of its clip's, with
 * what was set on the clip by then, and named after it. A later cut through one leaves a piece with a name of its own,
 * which still plays in step with its picture.
 */
function soundCopies(tl: Timeline, after: Timeline, near: number): SoundCopy[] {
  const saved = new Set(after.tracks.flatMap(track => track.clips.map(clip => clip.id)));
  const pictures = tl.tracks.flatMap(track => track.kind === "audio" ? [] : mediaOf(track));
  const byId = new Map(pictures.map(clip => [clip.id, clip])), playing = intervalCandidates(pictures, c => c.timelineIn, clipEnd);
  return tl.tracks.flatMap(track => track.kind !== "audio" ? [] : mediaOf(track).flatMap((sound): SoundCopy[] => {
    if (saved.has(sound.id)) return [];
    const picture = byId.get(sound.id.replace(/_audio_*$/, ""));
    if (picture) return [{ sound, picture, named: true }];
    // A piece of a sound that was on a track of its own already is no copy.
    if (mediaOf(after.tracks.find(t => t.id === track.id)).some(c => sharesFootage(c, sound, near))) return [];
    const from = (c: MediaClip) => Math.max(c.timelineIn, sound.timelineIn), shared = (c: MediaClip) => Math.min(clipEnd(c), clipEnd(sound)) - from(c);
    const inStep = playing(sound.timelineIn, clipEnd(sound)).filter(c => c.mediaId === sound.mediaId && c.speed === sound.speed && shared(c) > near / 2
      && Math.abs(sourceAt(c, from(c)) - sourceAt(sound, from(c))) <= near / 2 * sound.speed);
    return [{ sound, picture: inStep.sort((a, b) => shared(b) - shared(a))[0] }];
  }));
}

/** A clip as a copy of its sound has it. The picture effects it has there too do nothing, so they don't count. */
function asCopied(clip: MediaClip, track: Track): MediaClip {
  const copy = detachedAudioClip(clip, clip.id, {}, track.effects);
  return { ...copy, effects: copy.effects.filter(e => SOUND_EFFECTS.has(e.type)) };
}

/** What a change set on a clip: the clip with it, the clip before it, and the fields it set. */
interface Look { made: MediaClip; old: MediaClip; keys: string[] }

/**
 * The timeline with one edit's look taken off again: an edit of a change that only set how clips look or sound (a
 * punch-in's framing, a level), and moved nothing in time. `before` and `after` are the versions the change was made on
 * and made; `range` is the edit's stretch on `after`. Each clip the change touched there goes back to how it was before,
 * wherever its footage is in the video now, a property at a time, and only where it still is as the change left it: what
 * a later edit set since stays. A clip the change split to set part of it stays in pieces, which play as the clip did.
 *
 * It answers nothing where the change did more than that, where it also set clips outside the edits it named (`named`:
 * a pass of punch-ins that framed every other shot to match, where "as it was before" would leave this stretch framed
 * unlike its neighbours), where a clip can be part of two of those edits (zooms keyed along one shot), where the edit
 * also changed a caption, where the footage has since joined other footage in one clip, where a sound on a track of its
 * own would keep the look and can't be told to be another shot's, or where nothing of the edit is left to take off, so
 * the caller can ask Scarlet instead. With `canBeGone` the timeline is answered as it is for that last one.
 */
export function putBackLooks(head: Timeline, before: Timeline, after: Timeline, ops: ReadonlyArray<Record<string, unknown>>, range: TimeRange,
  named: readonly TimeRange[], fps: number, canBeGone = false): Timeline | undefined {
  // Each field the change set on a clip, as often as it set it.
  const patched = new Map<string, string[]>(), splits: TimelineOp[] = [];
  for (const op of ops) {
    if (op.op === "splitClip" && typeof op.clipId === "string" && typeof op.newClipId === "string" && typeof op.at === "number") {
      splits.push({ op: "splitClip", clipId: op.clipId, at: op.at, newClipId: op.newClipId });
      // The new piece has what the change had set on the clip by then.
      const had = patched.get(op.clipId);
      if (had) patched.set(op.newClipId, had);
      continue;
    }
    if (op.op !== "updateClip" || typeof op.clipId !== "string" || !op.patch || typeof op.patch !== "object") return;
    const keys = Object.keys(op.patch);
    if (keys.some(key => TIMING.has(key))) return;
    patched.set(op.clipId, [...patched.get(op.clipId) ?? [], ...keys]);
  }
  let base = before;
  try { if (splits.length) base = applyOps(before, splits); } catch { return; }
  const was = new Map(base.tracks.flatMap(track => track.clips.map(clip => [clip.id, clip] as const)));
  const tl = structuredClone(head);
  const near = 1 / fps;
  let undone = false;
  const restore = (clip: MediaClip, { made, old, keys }: Look) => {
    const open = clip as unknown as Record<string, unknown>, set = made as unknown as Record<string, unknown>, prior = old as unknown as Record<string, unknown>;
    let changed = false;
    // Keyframes are timed from a clip's start, so a piece of the clip a later cut split off times the same keys
    // differently: they are compared, and put back, on the recording's clock.
    const value = (key: string, of: MediaClip, at: Record<string, unknown>) => KEYED.has(key) && Array.isArray(at[key])
      ? (at[key] as { time: number }[]).map(k => ({ ...k, time: Math.round((of.sourceIn + k.time * of.speed) * 1e6) / 1e6 })) : at[key];
    for (const key of new Set(keys)) {
      if (key === "effects") {
        const effects = effectsBack(clip.effects, made.effects, old.effects);
        if (same(effects, clip.effects)) continue;
        clip.effects = structuredClone(effects);
        changed = true;
        continue;
      }
      if (!same(value(key, clip, open), value(key, made, set)) || same(value(key, clip, open), value(key, old, prior))) continue;
      if (prior[key] === undefined) delete open[key];
      else open[key] = KEYED.has(key) && Array.isArray(prior[key])
        ? (prior[key] as { time: number }[]).map(k => ({ ...k, time: (old.sourceIn + k.time * old.speed - clip.sourceIn) / clip.speed }))
        : structuredClone(prior[key]);
      changed = true;
    }
    return changed;
  };
  const copies = soundCopies(tl, after, near), restored = new Set<MediaClip>(), heard: Look[] = [];
  const changed = after.tracks.flatMap(track => track.clips.filter(clip => patched.has(clip.id)));
  const shared = (r: TimeRange, clip: Clip) => Math.min(r.end, clipEnd(clip)) - Math.max(r.start, clip.timelineIn);
  const mostOf = (r: TimeRange, clip: Clip) => shared(r, clip) > (clipEnd(clip) - clip.timelineIn) / 2;
  const placed = new Set(named.filter(r => changed.some(clip => mostOf(r, clip))));
  // What is set for a whole clip shows all along it, so it is an edit's that plays most of the clip. Keys along it can be
  // any edit's that plays over it, and so can anything where that edit plays most of no clip.
  const canBeOf = (r: TimeRange, clip: Clip) => mostOf(r, clip)
    || (shared(r, clip) > Math.max(near, NAMED_BESIDE) && (!placed.has(r) || patched.get(clip.id)!.some(key => KEYED.has(key))));
  for (const track of after.tracks) for (const made of track.clips) {
    const keys = patched.get(made.id);
    if (!keys) continue;
    let edits = named.filter(r => canBeOf(r, made));
    if (!edits.length) return;
    // Set just once, it is one edit's: the one that can have set nothing else. Effects are one list that each edit adds to.
    if (edits.length > 1 && keys.length === 1 && !KEYED.has(keys[0]!) && keys[0] !== "effects") {
      const only = edits.filter(r => !changed.some(clip => clip !== made && canBeOf(r, clip)));
      if (only.length === 1) edits = only;
    }
    if (!edits.some(r => r.start === range.start && r.end === range.end)) continue;
    // Taking one of two edits off a clip would take the other off it too, or leave part of this one.
    if (edits.length > 1 || made.kind !== "media") return;
    const old = was.get(made.id);
    if (!old || old.kind !== "media") return;
    // A clip that wasn't heard had its sound on a track of its own already, and no copy is made of it.
    const look = { made, old, keys }, sound = plays(track, made) ? { made: asCopied(made, track), old: asCopied(old, track), keys } : undefined;
    if (sound) heard.push(sound);
    const originalIds = new Set(track.clips.map(c => c.id));
    const now = tl.tracks.find(t => t.id === track.id), playing = mediaOf(now);
    // A later edit can have moved a piece to another track: footage of the clip that its own track doesn't play any more.
    const moved = tl.tracks.flatMap(t => t === now || t.hidden || (t.kind === "audio") !== (track.kind === "audio") ? [] : mediaOf(t).filter(c =>
      (c.id === made.id || !was.has(c.id)) && sharesFootage(made, c, near)
        && !playing.some(other => (other.id === made.id || !originalIds.has(other.id)) && sharesFootage(other, c, near))));
    const retained = [...playing, ...moved].find(c => c.id === made.id);
    for (const clip of [...playing, ...moved]) {
      if (clip.id !== made.id && originalIds.has(clip.id)) continue;
      if (!sharesFootage(made, clip, near)) {
        // The clip itself can have come to play only other footage, with the look still on it.
        if (clip.id === made.id && restore({ ...clip }, look)) return;
        continue;
      }
      // Footage that the original ID still plays is a later copy, never a piece split off the original.
      if (clip.id !== made.id && retained?.mediaId === clip.mediaId && retained.sourceIn <= clip.sourceIn && retained.sourceOut >= clip.sourceOut) continue;
      // A split piece gets a fresh ID. Only source-match it when no other occurrence could own it.
      if (clip.id !== made.id && (mediaOf(track).some(c => c.id !== made.id && sharesFootage(c, clip, near)) ||
          playing.some(c => c.id !== clip.id && sharesFootage(c, clip, near)))) return;
      // Footage that has since joined footage from outside the edit in one clip can't take the look back alone.
      if (clip.sourceIn < made.sourceIn - near * made.speed || clip.sourceOut > made.sourceOut + near * made.speed) return;
      if (restore(clip, look)) undone = true;
      if (sound) for (const copy of copies) if (copy.picture === clip) {
        if (restore(copy.sound, sound)) undone = true;
        restored.add(copy.sound);
      }
    }
  }
  // A sound with the look still on it, not known to be that of a shot that keeps the same, would play on with it.
  const has = (clip: MediaClip) => heard.some(look => clip.mediaId === look.made.mediaId && restore({ ...clip }, look));
  const hadToo = (picture: MediaClip) => after.tracks.some(track => track.kind !== "audio" && mediaOf(track).some(clip =>
    (was.has(picture.id) ? clip.id === picture.id : sharesFootage(clip, picture, near)) && has(asCopied(clip, track))));
  if (copies.some(copy => !copy.named && !restored.has(copy.sound) && has(copy.sound) && !(copy.picture && hadToo(copy.picture)))) return;
  return undone || canBeGone ? tl : undefined;
}

/**
 * The timeline with the markers one edit left taken off again: a to-do the change marked for the editor, which changed
 * nothing in the video there. `before` and `after` are the versions the change was made on and made; `range` is the
 * edit's stretch on `after`. Each marker the change added there comes off by its id, wherever later edits moved it.
 *
 * It answers nothing where the change added no marker there, or none of them is on the timeline any more, so the caller
 * can ask Scarlet instead.
 */
export function putBackMarkers(head: Timeline, before: Timeline, after: Timeline, range: TimeRange, fps: number): Timeline | undefined {
  const had = new Set(before.markers.map(m => m.id));
  const near = 1 / fps;
  const inRange = (m: Timeline["markers"][number]) => {
    if (range.end > range.start + near && m.end !== undefined && m.end > m.time + near) {
      return Math.min(m.end, range.end) - Math.max(m.time, range.start) > near;
    }
    return m.time >= range.start - near && m.time <= range.end + near;
  };
  const added = new Set(after.markers.filter(m => !had.has(m.id) && inRange(m)).map(m => m.id));
  if (!head.markers.some(m => added.has(m.id))) return;
  return { ...head, markers: head.markers.filter(m => !added.has(m.id)) };
}
