import { detachedAudioClip, makeTrack, retimeAudioKeys } from "./builders.js";
import { applyOps, type TimelineOp } from "./ops.js";
import type { MediaAsset } from "./mediaSchema.js";
import type { Timeline, Track } from "./timelineSchema.js";
import { clipDuration, clipEnd, isGlobalRippleDelete, uniqueId } from "./time.js";
import { intervalCandidates } from "./intervals.js";
import { sourceOffsetAt } from "./speedRamp.js";
import { plays, type Placed } from "./audible.js";

/**
 * Centered audio-only crossfades at dialogue joins. Each side of a join reaches half the overlap into its real source
 * handle and fades over the whole overlap, so the picture edit and the runtime stay as they were. A clip on a picture
 * track keeps its picture and goes silent; a copy of its sound on that track's dialogue track carries the fade.
 */

const EPS = 1e-6;

export interface ClipJoin { leftClipId: string; rightClipId: string }

/** A join that got the crossfade: where it is on the version the crossfade made, and the track its clips sit on. */
export interface JoinFade { at: number; trackId: string; duration?: number }

/** What the crossfade did at each join: joins faded, and joins left as a straight cut with why. */
export interface JoinFadeReport {
  faded: number[];
  plain: Array<{ at: number; reason: string }>;
}

type Refusal = { clipId: string; reason: "fade" | "audio" | "handles" | "short" | "occupied" };

const REASON: Record<Refusal["reason"], string> = {
  fade: "already has a fade",
  audio: "has no confirmed audio",
  handles: "not enough recorded sound past the cut for the crossfade",
  short: "a clip at the join is too short for the crossfade",
  occupied: "the dialogue track already has sound there",
};

/** Audible clips on tracks that play sound, by id. */
function audibleClips(timeline: Timeline): Map<string, Placed> {
  const clips = new Map<string, Placed>();
  for (const track of timeline.tracks) {
    for (const clip of track.clips) {
      if (clip.kind === "media" && plays(track, clip)) clips.set(clip.id, { clip, track });
    }
  }
  return clips;
}

/** The unmuted dialogue track a picture track's sound goes to: reused when it is there, so passes don't stack new tracks. */
function dialogueTrackId(timeline: Timeline, track: Track): { id: string; exists: boolean } {
  let id = `${track.id}_dialogue`;
  for (;;) {
    const found = timeline.tracks.find(t => t.id === id);
    if (!found) return { id, exists: false };
    if (found.kind === "audio" && !found.muted && !found.effects?.some(e => e.enabled !== false)) return { id, exists: true };
    id += "_";
  }
}

/** Extend each end in playback order. A reversed clip reads the upper source edge first. */
function extendedSource(clip: Placed["clip"], pre: number, post: number) {
  const before = -sourceOffsetAt(clip, -pre);
  const after = clip.speedKeyframes?.length && post
    ? sourceOffsetAt(clip, clipDuration(clip) + post) - (clip.sourceOut - clip.sourceIn)
    : post * clip.speed;
  return {
    sourceIn: clip.sourceIn - (clip.reverse ? after : before),
    sourceOut: clip.sourceOut + (clip.reverse ? before : after),
  };
}

/** Plans crossfades one join at a time. `assets` absent: replaying fades already checked against the media. */
function crossfadePlanner(timeline: Timeline, assets: Map<string, MediaAsset> | undefined) {
  const plans = new Map<string, { placed: Placed; pre: number; post: number }>();

  const extent = (placed: Placed, pre: number, post: number) =>
    ({ start: placed.clip.timelineIn - pre, end: clipEnd(placed.clip) + post });

  /** Why one side can't take its half of the overlap, with the half it would add. */
  const check = (placed: Placed, side: "pre" | "post", half: number): Refusal | undefined => {
    const { clip, track } = placed;
    const planned = plans.get(clip.id);
    const pre = side === "pre" ? half : planned?.pre ?? 0;
    const post = side === "post" ? half : planned?.post ?? 0;
    if ((side === "pre" ? clip.audioFadeIn || planned?.pre : clip.audioFadeOut || planned?.post)) return { clipId: clip.id, reason: "fade" };
    const asset = assets?.get(clip.mediaId);
    if (assets && (!asset || !(asset.kind === "audio" || asset.hasAudio))) return { clipId: clip.id, reason: "audio" };
    const { sourceIn, sourceOut } = extendedSource(clip, pre, post);
    if (sourceIn < -EPS || clip.timelineIn - pre < -EPS || (sourceOut > clip.sourceOut && assets && (asset!.duration === undefined || sourceOut > asset!.duration + EPS)))
      return { clipId: clip.id, reason: "handles" };
    const fadeIn = pre ? 2 * pre : clip.audioFadeIn, fadeOut = post ? 2 * post : clip.audioFadeOut;
    if (fadeIn + fadeOut > clipDuration(clip) + pre + post + EPS) return { clipId: clip.id, reason: "short" };
    if (track.kind !== "audio") {
      const target = dialogueTrackId(timeline, track);
      const span = extent(placed, pre, post);
      const existing = target.exists ? timeline.tracks.find(t => t.id === target.id)!.clips : [];
      if (existing.some(c => c.timelineIn < span.end - EPS && clipEnd(c) > span.start + EPS)) return { clipId: clip.id, reason: "occupied" };
    }
  };

  return {
    /** Plan the crossfade on one join, or say why it can't take one. Nothing is planned for a join that is refused. */
    add(left: Placed, right: Placed, duration: number): Refusal | undefined {
      const half = duration / 2;
      const refused = check(left, "post", half) ?? check(right, "pre", half);
      if (refused) return refused;
      const l = plans.get(left.clip.id) ?? { placed: left, pre: 0, post: 0 };
      const r = plans.get(right.clip.id) ?? { placed: right, pre: 0, post: 0 };
      plans.set(left.clip.id, { ...l, post: half });
      plans.set(right.clip.id, { ...r, pre: half });
    },
    ops(): TimelineOp[] {
      const ops: TimelineOp[] = [];
      const ids = new Set(timeline.tracks.flatMap(t => t.clips.map(c => c.id)));
      const added = new Set<string>();
      for (const { placed: { clip, track }, pre, post } of plans.values()) {
        const audioFadeIn = pre ? 2 * pre : clip.audioFadeIn;
        const audioFadeOut = post ? 2 * post : clip.audioFadeOut;
        const { sourceIn, sourceOut } = extendedSource(clip, pre, post);
        const patch = { timelineIn: Math.max(0, clip.timelineIn - pre), sourceIn: Math.max(0, sourceIn), sourceOut, audioFadeIn, audioFadeOut };
        if (track.kind === "audio") {
          ops.push({ op: "updateClip", clipId: clip.id, patch: { ...patch, ...retimeAudioKeys(clip, patch.timelineIn) } });
          continue;
        }
        const target = dialogueTrackId(timeline, track);
        if (!target.exists && !added.has(target.id)) {
          added.add(target.id);
          ops.push({ op: "addTrack", track: makeTrack("audio", `${track.name} dialogue`, target.id) });
        }
        const id = uniqueId(`${clip.id}_audio`, ids);
        ids.add(id);
        const copy = detachedAudioClip(clip, id, patch, track.effects);
        ops.push({ op: "addClip", trackId: target.id, clip: copy }, { op: "updateClip", clipId: clip.id, patch: { volume: 0 } });
      }
      return ops;
    },
  };
}

/**
 * How far apart two clips can be and still meet, in seconds: well under a frame at any rate. A version rebuilt from
 * unrounded times can leave its sound pieces a millisecond or two apart or overlapping at a join (picture sync on Matt's
 * talking head, 2026-11-23). Refused there, the model spent an edit closing every seam by hand, which the editor saw as
 * 96 rows of "no audible change", and then faded the joins instead of crossfading them.
 */
export const TOUCHING_SECONDS = 0.004;

/**
 * Expand touching audio clips into real source handles, keeping the picture edit and total runtime intact. Clips that
 * meet within `TOUCHING_SECONDS` touch: the crossfade is centred on the seam and spans it, so the overlap is the
 * duration asked for.
 */
export function audioCrossfadeOps(timeline: Timeline, media: MediaAsset[], joins: ClipJoin[], duration: number): TimelineOp[] {
  const clips = audibleClips(timeline);
  const planner = crossfadePlanner(timeline, new Map(media.map(asset => [asset.id, asset])));
  for (const { leftClipId, rightClipId } of joins) {
    const left = clips.get(leftClipId);
    const right = clips.get(rightClipId);
    const seam = left && right ? right.clip.timelineIn - clipEnd(left.clip) : 0;
    if (!left || !right || left === right || left.track !== right.track || Math.abs(seam) > TOUCHING_SECONDS) {
      const apart = left && right && left !== right && left.track === right.track
        ? ` (${seam > 0 ? `${(seam * 1000).toFixed(1)} ms apart` : `overlapping by ${(-seam * 1000).toFixed(1)} ms`})` : "";
      throw new Error(`Choose touching audible clips on the same track: ${leftClipId}, ${rightClipId}${apart}`);
    }
    // Each side reaches half the overlap past the seam's middle, so the two sounds overlap by `duration` exactly.
    const refused = planner.add(left, right, duration + seam);
    if (refused?.reason === "fade") throw new Error(`The join at ${rightClipId} already has a fade or is selected twice`);
    if (refused?.reason === "audio") throw new Error(`No confirmed audio on ${refused.clipId}`);
    if (refused?.reason === "occupied") throw new Error(`The dialogue track already has sound where ${refused.clipId}'s crossfade would go`);
    if (refused) throw new Error(`Insufficient audio handles on ${refused.clipId} for a ${duration} s crossfade; shorten it or leave this join intact`);
  }
  return planner.ops();
}

/** The audible clips that meet at a time with a cut between them, on each track. Sound that runs on through a time is no join. */
function indexJoins(clips: Placed[]) {
  // Each join needs only clips touching it. Keep track and clip order for stacked sound.
  const tracks = new Map<Track, Placed[]>();
  for (const placed of clips) {
    const list = tracks.get(placed.track);
    if (list) list.push(placed);
    else tracks.set(placed.track, [placed]);
  }
  const indexed = [...tracks].map(([track, list]) => ({
    track, near: intervalCandidates(list, p => p.clip.timelineIn, p => clipEnd(p.clip)),
  }));
  return (at: number, trackId?: string) => {
    const found: Array<{ left: Placed; right: Placed }> = [];
    for (const { track, near } of indexed) {
      if (trackId !== undefined && track.id !== trackId) continue;
      const list = near(at - EPS, at + EPS);
      const left = list.find(p => Math.abs(clipEnd(p.clip) - at) < EPS);
      const right = list.find(p => p !== left && Math.abs(p.clip.timelineIn - at) < EPS);
      if (!left || !right) continue;
      const end = left.clip.reverse ? left.clip.sourceIn : left.clip.sourceOut;
      const start = right.clip.reverse ? right.clip.sourceOut : right.clip.sourceIn;
      const continuous = left.clip.mediaId === right.clip.mediaId && left.clip.speed === right.clip.speed && Math.abs(end - start) < EPS;
      if (!continuous) found.push({ left, right });
    }
    return found;
  };
}

/**
 * Crossfade the joins at these times, as far as each allows. A join that already has a fade, lacks recorded sound past
 * the cut or has a clip too short for it stays a straight cut, and the report says why. A time where no sound is cut
 * is not a join and isn't reported. `media` absent replays fades already checked: see `replayJoinFades`.
 */
export function crossfadeJoins(timeline: Timeline, media: MediaAsset[] | undefined, times: readonly number[], duration: number,
  { only, durations }: {
    /** Requested overlap at individual joins of a combined dialogue review. */
    durations?: ReadonlyMap<number, number>;
    /** Just these fades, on their own tracks. */
    only?: readonly JoinFade[];
  } = {}): { timeline: Timeline; fades: JoinFade[]; report: JoinFadeReport } {
  const report: JoinFadeReport = { faded: [], plain: [] };
  if (!times.length && !only?.length) return { timeline, fades: [], report };
  const joinsAt = indexJoins([...audibleClips(timeline).values()]);
  const planner = crossfadePlanner(timeline, media && new Map(media.map(asset => [asset.id, asset])));
  const fades: JoinFade[] = [];
  const wanted = only ? only.map(f => ({ at: f.at, trackId: f.trackId as string | undefined, overlap: f.duration ?? duration }))
    : [...new Set(times)].sort((a, b) => a - b).map(at => ({ at, trackId: undefined as string | undefined, overlap: durations?.get(at) ?? duration }));
  for (const { at, trackId, overlap } of wanted) {
    if (!(overlap > 0)) continue;
    const pairs = joinsAt(at, trackId);
    if (!pairs.length) continue;
    const reasons: string[] = [];
    for (const { left, right } of pairs) {
      const refused = planner.add(left, right, overlap);
      if (refused) reasons.push(REASON[refused.reason]);
      else fades.push({ at, trackId: left.track.id, ...(overlap !== duration && { duration: overlap }) });
    }
    if (reasons.length) report.plain.push({ at, reason: [...new Set(reasons)].join("; ") });
    else report.faded.push(at);
  }
  const ops = planner.ops();
  return { timeline: ops.length ? applyOps(timeline, ops) : timeline, fades, report };
}

/** Put recorded crossfades back on the timeline they were made on, as they were made. */
export function replayJoinFades(timeline: Timeline, fades: readonly JoinFade[], duration: number): Timeline {
  return crossfadeJoins(timeline, undefined, [], duration, { only: fades }).timeline;
}

/** Where each ripple removal's join is on the timeline they all produce, in the order they are applied. */
export function eachRippleJoin(ops: ReadonlyArray<Record<string, unknown>>): number[] {
  let joins: number[] = [];
  for (const op of ops) {
    if (!isGlobalRippleDelete(op)) continue;
    const { start, end } = op;
    joins = joins.map(j => j >= end ? j - (end - start) : j > start ? start : j);
    joins.push(start);
  }
  return joins;
}

/**
 * Crossfades recorded on the joins `ops` made, each on the join its removal made where the ops that went in (`include`)
 * were replayed, as `placed`. Looked for by its footage, that join can be another place the footage plays.
 */
export function followJoinFades(fades: readonly JoinFade[], ops: ReadonlyArray<Record<string, unknown>>,
  placed: ReadonlyArray<Record<string, unknown>>, include: (i: number) => boolean = () => true): JoinFade[] {
  const went = ops.flatMap((op, i) => isGlobalRippleDelete(op) ? [include(i)] : []);
  const joins = eachRippleJoin(ops).filter((_, i) => went[i]), there = eachRippleJoin(placed);
  return fades.flatMap(f => there.filter((_, i) => Math.abs(joins[i]! - f.at) <= EPS).map(at => ({ ...f, at })));
}

/** Where ripple removals, applied in order, leave joins on the timeline they produce. */
export function rippleJoins(ops: ReadonlyArray<Record<string, unknown>>): number[] {
  return eachRippleJoin(ops).sort((a, b) => a - b).filter((j, i, all) => i === 0 || j - all[i - 1]! > EPS);
}
