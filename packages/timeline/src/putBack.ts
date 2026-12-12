import type { MediaAsset } from "./mediaSchema.js";
import type { TimeRange } from "./schemaBase.js";
import type { Clip, MediaClip, Timeline, Track } from "./timelineSchema.js";
import { firstIndex } from "./intervals.js";
import { crossfadeJoins, type JoinFade } from "./joinCrossfade.js";
import { CROSSFADE_TOL, shiftClip, straightenCrossfades, trimHead, trimTail } from "./ops.js";
import { clipDuration, clipEnd, sourceAt, timelineDuration } from "./time.js";
import { shiftSphericalCamera } from "./sphericalCamera.js";

/** Everything about a clip but where it sits, what footage it plays and the fades at its ends. */
const look = (clip: MediaClip) => JSON.stringify({ ...clip, id: "", timelineIn: 0, sourceIn: 0, sourceOut: 0,
  audioFadeIn: 0, audioFadeOut: 0, videoFadeIn: 0, videoFadeOut: 0 });

/**
 * The timeline with the footage a cut took out put back at its join, and every other edit as it was. A cut leaves two
 * clips of one recording meeting at `at`, the second starting `length` seconds of footage after the first ends; that
 * footage goes back between them, and everything after the join moves along. Clips that look the same either side are
 * one clip again, as before the cut; where a later edit gave them different looks they stay two, and the footage put
 * back takes the look of the clip before it.
 *
 * It answers nothing where the join isn't that simple (a clip laid across it since, another recording after it, a
 * transition on it), so the caller can ask Scarlet instead. A plain colour laid across it (`isFill`) runs on over the
 * footage put back.
 */
export function putBackCut(head: Timeline, at: number, length: number, fps: number): Timeline | undefined {
  const tl = structuredClone(head);
  const near = 0.5 / fps;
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
    let joined: MediaClip | undefined, dropped: Clip | undefined;
    if (left && right) {
      if (left.kind !== "media" || right.kind !== "media" || left.mediaId !== right.mediaId || left.speed !== right.speed || right.transitionIn) return;
      if (Math.abs((right.sourceIn - left.sourceOut) / left.speed - length) > 1 / fps) return;
      restored++;
      if (look(left) === look(right) && !left.keyframes?.length && !left.sphericalCamera?.keyframes?.length) {
        joined = { ...left, sourceOut: right.sourceOut, audioFadeOut: right.audioFadeOut, videoFadeOut: right.videoFadeOut };
        dropped = right;
      } else {
        joined = { ...left, sourceOut: right.sourceIn, audioFadeOut: 0, videoFadeOut: 0 };
      }
    }
    track.clips = track.clips.flatMap(clip => {
      if (clip === dropped) return [];
      if (clip === left && joined) return [joined];
      if (fills.has(clip) && clip.kind === "color") return [{ ...clip, timelineOut: clip.timelineOut + length }];
      if (clip.timelineIn < at - near) return [clip];
      const moved = shiftClip(clip, length);
      // The clip after the join starts where the footage put back ends, with no fade in: the picture and sound run on.
      return [clip === right && joined && moved.kind === "media" ? { ...moved, timelineIn: clipEnd(joined), audioFadeIn: 0, videoFadeIn: 0 } : moved];
    });
  }
  if (!restored) return;
  for (const m of tl.markers) {
    if (m.end !== undefined && (m.end > at + near || m.time >= at - near)) m.end += length;
    if (m.time >= at - near) m.time += length;
  }
  return tl;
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

interface OriginalCut { timeline: Timeline; start: number }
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
  /** A plain colour laid across the join on this track (`isFill`): it runs on, and its end moves with the footage after the join. */
  fill?: Clip;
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
      if (Math.abs((right.sourceIn - left.sourceOut) / left.speed - missing) > 1 / fps) {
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
      infos.push({ track, right });
    } else if (closing && left && !right) {
      if (left.kind !== "media") return void report?.({ why: "recordings" });
      matched++;
      infos.push({ track, left, tailFade });
    } else if (left || right) {
      // One track has an unrelated clip ending/starting at `at` with no matching cut pair.
      infos.push({ track });
    } else {
      infos.push({ track });
    }
  }
  if (across) return void report?.(matched ? { why: "across", ...across } : { why: "footage" });
  if (!matched) return void report?.({ why: "footage" });
  // On an opening cut, synced multi-track recordings (e.g. screen + camera) may start slightly apart; require at least
  // one track to hold the full removed opening while `cutAdjustBounds` clamps restoration to the shortest track's start.
  if (opening && !infos.some(i => i.right && i.right.sourceIn / i.right.speed >= length - 1 / fps)) return void report?.({ why: "footage" });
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

  for (const { left, right, fill, offset = 0 } of infos) {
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
        maxStartDelta = Math.min(maxStartDelta, length);
      } else {
        const assetDur = assets?.get(left.mediaId)?.duration;
        const avail = assetDur !== undefined ? Math.max(0, (assetDur - left.sourceOut) / left.speed) : length;
        maxStartDelta = Math.min(maxStartDelta, Math.min(length, avail));
      }
    }
    if (right) {
      hasRight = true;
      const dur = clipDuration(right);
      const minKeep = Math.max(minClip + Math.max(0, -offset), (right.audioFadeIn ?? 0) + (right.audioFadeOut ?? 0) + minClip, (right.videoFadeIn ?? 0) + (right.videoFadeOut ?? 0) + minClip);
      const maxTrimRight = Math.max(0, dur - minKeep);
      maxEndDelta = Math.min(maxEndDelta, maxTrimRight);
      if (left) {
        minEndDelta = Math.max(minEndDelta, -length);
      } else {
        minEndDelta = Math.max(minEndDelta, -Math.min(length, right.sourceIn / right.speed));
      }
    }
  }
  // An edge another cut meets is that cut's too: moving it would take out or put back footage of the other's.
  if (!hasLeft || led) { minStartDelta = 0; maxStartDelta = 0; }
  if (!hasRight || trailed) { minEndDelta = 0; maxEndDelta = 0; }
  minStartDelta = Math.max(minStartDelta, Math.min(0, fillStart));
  maxEndDelta = Math.min(maxEndDelta, Math.max(0, fillEnd));
  if (minStartDelta > maxStartDelta + 1e-6 || minEndDelta > maxEndDelta + 1e-6) return void report?.({ why: "room" });
  const before = hasLeft && !led && !anchorTrackIds ? neighbourJoin(head, at, length, fps, "start", missing) : undefined;
  const after = hasRight && !trailed && !anchorTrackIds ? neighbourJoin(head, at, length, fps, "end", missing) : undefined;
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
 * Pulling both edges together (remaining cut <= half a frame) puts back the whole cut, matching `putBackCut`.
 * An edge dragged past the last frame it can leave of the footage between this cut and the next one along takes all of
 * that footage out (`CutAdjustBounds.connectStart`, `connectEnd`): the two cuts meet at one join.
 */
export function adjustCut(head: Timeline, at: number, length: number, deltaStart: number, deltaEnd: number, fps: number, media?: readonly MediaAsset[],
  neighbours: CutContext = {}): Timeline | undefined {
  const near = 0.5 / fps;
  const led = (neighbours.lead ?? 0) > near, trailed = (neighbours.trail ?? 0) > near;
  const missing = length + (led ? neighbours.lead! : 0) + (trailed ? neighbours.trail! : 0);
  if (length + deltaEnd - deltaStart <= near && !led && !trailed) {
    // Pulled all the way to zero: restore full footage for interior, opening, or closing cuts.
    const interior = putBackCut(head, at, length, fps);
    if (interior) return interior;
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
  // A join that stays after the move: this cut's, or the one it meets or that meets it.
  const joinStays = newLength > near || led || trailed;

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

  for (const { track, left, right, fade, asymFade, tailFade, fill } of infos) {
    let nextLeft: MediaClip | undefined;
    let nextRight: MediaClip | undefined;
    // A piece the move takes out whole goes, and the clip of the cut it met is the one beside the join.
    // On a speed ramp the footage a trim leaves is read from the ramp, not the clip's base speed.
    const ramped = (c: MediaClip) => !!c.speedKeyframes?.length && !c.reverse && !c.freezeFrame;
    if (left && !connectsStart) {
      const nextSourceOut = ramped(left) && deltaStart < 0 ? sourceAt(left, clipEnd(left) + deltaStart) : left.sourceOut + deltaStart * left.speed;
      if (nextSourceOut <= left.sourceIn + 1e-6) return;
      nextLeft = { ...left, sourceOut: nextSourceOut };
    }
    if (right && !connectsEnd) {
      const nextSourceIn = ramped(right) && deltaEnd > 0 ? sourceAt(right, right.timelineIn + deltaEnd) : right.sourceIn + deltaEnd * right.speed;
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
    if ((connectsStart || connectsEnd) && left && right) {
      // The cuts meet at one join, faded as either was.
      const duration = fade ?? (asymFade && Math.max(asymFade.fadeOut, asymFade.fadeIn)) ?? metFades.get(track.id);
      if (duration) fadesToReplay.push({ at: newJoin, trackId: track.id, duration });
    } else if (left && right && fade && joinStays && nextLeft) {
      // Use this track's exact post-move join time so `crossfadeJoins` always matches even when the prior overlap drifted sub-ms from `at`.
      fadesToReplay.push({ at: clipEnd(nextLeft), trackId: track.id, duration: fade });
    } else if (left && right && asymFade && joinStays && nextLeft && nextRight) {
      const leftAssetDur = assets?.get(nextLeft.mediaId)?.duration;
      const leftAvail = leftAssetDur !== undefined ? Math.max(0, (leftAssetDur - nextLeft.sourceOut) / nextLeft.speed) : asymFade.leftOverhang;
      const leftExt = Math.min(asymFade.leftOverhang, leftAvail);
      const nextLeftOut = nextLeft.sourceOut + leftExt * nextLeft.speed;
      const nextLeftDur = (nextLeftOut - nextLeft.sourceIn) / nextLeft.speed;
      const fadeOut = Math.min(asymFade.fadeOut, Math.max(0, nextLeftDur - nextLeft.audioFadeIn - 1e-4));
      nextLeft = { ...nextLeft, sourceOut: nextLeftOut, audioFadeOut: fadeOut };

      const rightAvail = Math.min(nextRight.timelineIn, nextRight.sourceIn / nextRight.speed);
      const rightExt = Math.min(asymFade.rightOverhang, rightAvail);
      const nextRightIn = Math.max(0, nextRight.sourceIn - rightExt * nextRight.speed);
      const nextRightDur = (nextRight.sourceOut - nextRightIn) / nextRight.speed;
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
      };
    } else if (left && !right && tailFade && newLength > near && nextLeft) {
      const leftAssetDur = assets?.get(nextLeft.mediaId)?.duration;
      const leftAvail = leftAssetDur !== undefined ? Math.max(0, (leftAssetDur - nextLeft.sourceOut) / nextLeft.speed) : tailFade.overhang;
      const leftExt = Math.min(tailFade.overhang, leftAvail);
      const nextLeftOut = nextLeft.sourceOut + leftExt * nextLeft.speed;
      const nextLeftDur = (nextLeftOut - nextLeft.sourceIn) / nextLeft.speed;
      nextLeft = {
        ...nextLeft,
        sourceOut: nextLeftOut,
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

  for (const m of tl.markers) {
    if (m.end !== undefined) {
      if (m.end >= at - near) m.end = Math.max(newJoin, m.end + shift);
      else if (deltaStart < 0 && m.end > newJoin) m.end = newJoin;
    }
    if (m.time >= at - near) m.time = Math.max(newJoin, m.time + shift);
    else if (deltaStart < 0 && m.time > newJoin) m.time = newJoin;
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

/**
 * The timeline with one edit's look taken off again: an edit of a change that only set how clips look or sound (a
 * punch-in's framing, a level), and moved nothing in time. `before` and `after` are the versions the change was made on
 * and made; `range` is the edit's stretch on `after`. Each clip the change touched there goes back to how it was before,
 * wherever its footage is in the video now, a property at a time, and only where it still is as the change left it: what
 * a later edit set since stays.
 *
 * It answers nothing where the change did more than that, where it also set clips outside the edits it named (`named`:
 * a pass of punch-ins that framed every other shot to match, where "as it was before" would leave this stretch framed
 * unlike its neighbours), where the footage has since joined other footage in one clip, or where nothing of the edit
 * is left to take off, so the caller can ask Scarlet instead.
 */
export function putBackLooks(head: Timeline, before: Timeline, after: Timeline, ops: ReadonlyArray<Record<string, unknown>>, range: TimeRange,
  named: readonly TimeRange[], fps: number): Timeline | undefined {
  const patched = new Map<string, Set<string>>();
  for (const op of ops) {
    if (op.op !== "updateClip" || typeof op.clipId !== "string" || !op.patch || typeof op.patch !== "object") return;
    const keys = Object.keys(op.patch);
    if (keys.some(key => TIMING.has(key))) return;
    const had = patched.get(op.clipId) ?? new Set<string>();
    for (const key of keys) had.add(key);
    patched.set(op.clipId, had);
  }
  const was = new Map(before.tracks.flatMap(track => track.clips.map(clip => [clip.id, clip] as const)));
  const tl = structuredClone(head);
  const near = 1 / fps;
  let undone = 0;
  for (const track of after.tracks) for (const made of track.clips) {
    const keys = patched.get(made.id);
    if (!keys) continue;
    // A clip belongs to the edit its middle plays in: one clip is never part of two edits.
    const middle = (made.timelineIn + clipEnd(made)) / 2;
    if (!named.some(r => middle >= r.start && middle <= r.end)) return;
    if (made.kind !== "media" || middle < range.start || middle > range.end) continue;
    const old = was.get(made.id);
    if (!old || old.kind !== "media") return;
    const now = tl.tracks.find(t => t.id === track.id);
    if (!now) continue;
    const originalIds = new Set(track.clips.map(c => c.id));
    const retained = now.clips.find(c => c.id === made.id);
    const overlaps = (a: MediaClip, b: MediaClip) => a.mediaId === b.mediaId &&
      Math.min(a.sourceOut, b.sourceOut) - Math.max(a.sourceIn, b.sourceIn) > near * made.speed;
    for (const clip of now.clips) {
      if (clip.id !== made.id && originalIds.has(clip.id)) continue;
      if (clip.kind !== "media" || clip.mediaId !== made.mediaId || clip.sourceOut <= made.sourceIn + near * made.speed || clip.sourceIn >= made.sourceOut - near * made.speed) continue;
      // Footage that the original ID still plays is a later copy, never a piece split off the original.
      if (clip.id !== made.id && retained?.kind === "media" && retained.mediaId === clip.mediaId &&
          retained.sourceIn <= clip.sourceIn && retained.sourceOut >= clip.sourceOut) continue;
      // A split piece gets a fresh ID. Only source-match it when no other occurrence could own it.
      if (clip.id !== made.id && (track.clips.some(c => c.id !== made.id && c.kind === "media" && overlaps(c, clip)) ||
          now.clips.some(c => c.id !== clip.id && c.kind === "media" && overlaps(c, clip)))) return;
      // Footage that has since joined footage from outside the edit in one clip can't take the look back alone.
      if (clip.sourceIn < made.sourceIn - near * made.speed || clip.sourceOut > made.sourceOut + near * made.speed) return;
      const open = clip as unknown as Record<string, unknown>, set = made as unknown as Record<string, unknown>, prior = old as unknown as Record<string, unknown>;
      // Keyframes are timed from a clip's start, so a piece of the clip a later cut split off times the same keys
      // differently: they are compared, and put back, on the recording's clock.
      const value = (key: string, of: MediaClip, at: Record<string, unknown>) => KEYED.has(key) && Array.isArray(at[key])
        ? (at[key] as { time: number }[]).map(k => ({ ...k, time: Math.round((of.sourceIn + k.time * of.speed) * 1e6) / 1e6 })) : at[key];
      for (const key of keys) {
        if (!same(value(key, clip, open), value(key, made, set)) || same(value(key, clip, open), value(key, old, prior))) continue;
        if (prior[key] === undefined) delete open[key];
        else open[key] = KEYED.has(key) && Array.isArray(prior[key])
          ? (prior[key] as { time: number }[]).map(k => ({ ...k, time: (old.sourceIn + k.time * old.speed - clip.sourceIn) / clip.speed }))
          : structuredClone(prior[key]);
        undone++;
      }
    }
  }
  return undone ? tl : undefined;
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
