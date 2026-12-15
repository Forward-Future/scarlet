/**
 * Put a save onto a video that another request or the editor changed while it was being made, by what each of them
 * changed and not only by when: captions, music, b-roll and a colour look over the same seconds are all kept. A cut
 * made meanwhile, or footage put back, moves the save's edits with the footage under them.
 *
 * It answers null whenever it can't tell that both stand whole, and the save then goes back to its request, which reads
 * the video again: both changed the same thing, or the save would double what the other made (a second set of captions,
 * b-roll over b-roll, two music beds), or both cut footage.
 */
import { sameJson as equal, stableStringify } from "./ids.js";
import { intervalCandidates } from "./intervals.js";
import { rangesOverlapWithin } from "./changedSpots.js";
import { conflict, HistoryConflict, mergeFields, mergeItems } from "./mergeItems.js";
import { applyOps, OpError, type TimelineOp } from "./ops.js";
import type { TimeRange } from "./schemaBase.js";
import { clipEnd, mainFootage, mergeRanges, subtractRanges, timelineDuration, uniqueId } from "./time.js";
import { removedJoins } from "./timeMap.js";
import { WritableTimeline, type Clip, type Effect, type Timeline, type Track } from "./timelineSchema.js";

/** Effects that change only sound. Any other effect changes the picture. */
export const SOUND_EFFECTS: ReadonlySet<string> = new Set(["denoise", "deesser", "declick", "pan", "reverb", "expander", "eq", "compressor", "limiter", "loudnorm", "voiceCleanup"]);

const PLACE = ["kind", "mediaId", "timelineIn", "timelineOut", "sourceIn", "sourceOut", "speed", "speedKeyframes", "reverse", "freezeFrame"];
const SOUND = ["volume", "volumeKeyframes", "audioFadeIn", "audioFadeOut", "audioTrack", "splitEdit"];
const pick = (clip: Clip, keys: readonly string[]) => keys.map(key => (clip as Record<string, unknown>)[key] ?? null);
const span = (clip: Clip): TimeRange => ({ start: clip.timelineIn, end: clipEnd(clip) });
const clipsById = (tl: Timeline) => new Map(tl.tracks.flatMap(track => track.clips.map(clip => [clip.id, { clip, track }] as const)));

/** The same footage plays at the same time on both, split or not, so a time on one is that time on the other. */
function sameClock(base: Timeline, other: Timeline, fps: number): boolean {
  const slack = 0.5 / fps;
  const main = mainFootage(base);
  const now = main && other.tracks.find(t => t.id === main.id);
  if (main && !now) return false;
  const lead = (clip: Clip) => clip.kind === "media" ? clip.sourceIn - clip.timelineIn * clip.speed : 0;
  const plain = (clip: Clip) => clip.kind === "media" && !clip.reverse && !clip.freezeFrame && !clip.speedKeyframes?.length;
  // Only footage intersecting this window can cover it. Include both touching
  // edges so a split within half a frame still uses the original tolerance.
  const intersecting = intervalCandidates(now?.clips ?? [], c => c.timelineIn, clipEnd);
  const covered = (clip: Clip) => {
    const candidates = intersecting(clip.timelineIn - slack, clipEnd(clip) + slack);
    if (!plain(clip)) return candidates.some(c => c.enabled === clip.enabled && equal(pick(c, PLACE), pick(clip, PLACE)));
    const under = candidates.filter(c => c.kind === "media" && clip.kind === "media" && c.enabled && plain(c)
      && c.mediaId === clip.mediaId && c.speed === clip.speed && Math.abs(lead(c) - lead(clip)) <= slack * c.speed);
    return !subtractRanges([span(clip)], mergeRanges(under.map(span), slack)).some(r => r.end - r.start > slack);
  };
  if (main && !main.clips.every(clip => !clip.enabled || covered(clip))) return false;
  // Sound kept on its own track is the clock too: a voice slid along is not where its words were.
  const there = clipsById(other);
  return base.tracks.every(track => track.kind !== "audio" || track.clips.every(clip => {
    const found = there.get(clip.id)?.clip;
    return !found || Math.abs(lead(found) - lead(clip)) <= slack;
  }));
}

/** The cuts and put-backs that take `base`'s clock to `onto`'s, last first so each is in `base`'s own seconds. */
function clockMoves(base: Timeline, onto: Timeline, fps: number): TimelineOp[] {
  const cuts = removedJoins(base, onto, fps).map(({ removed }) => ({ at: removed.start, op: { op: "rippleDelete" as const, ...removed } }));
  const back = removedJoins(onto, base, fps).map(({ at, removed }) => ({ at, op: { op: "rippleInsertGap" as const, at, duration: removed.end - removed.start } }));
  return [...cuts, ...back].sort((a, b) => b.at - a.at).map(move => move.op);
}

/** Pieces a ripple made have new ids each time. Give them those `like` has for the same piece. */
function withIdsOf(like: Timeline, tl: Timeline, known: ReadonlySet<string>, fps: number): Timeline {
  const near = (a: number, b: number) => Math.abs(a - b) <= 0.5 / fps;
  return { ...tl, tracks: tl.tracks.map(track => {
    const pieces = like.tracks.find(t => t.id === track.id)?.clips.filter(c => !known.has(c.id)) ?? [];
    return { ...track, clips: track.clips.map(clip => {
      if (known.has(clip.id)) return clip;
      const same = pieces.filter(p => p.kind === clip.kind && near(p.timelineIn, clip.timelineIn)
        && (p.kind !== "media" || clip.kind !== "media" || (p.mediaId === clip.mediaId && near(p.sourceIn, clip.sourceIn))));
      return same.length === 1 ? { ...clip, id: same[0]!.id } : clip;
    }) };
  }) };
}

const half = (effects: Effect[], sound: boolean) => effects.filter(e => SOUND_EFFECTS.has(e.type) === sound);

/** A clip's picture and sound effects are one list, changed by different requests. */
function mergeEffects(base: Effect[], next: Effect[], onto: Effect[], id: string): Effect[] {
  if (equal(base, next)) return onto;
  if (equal(base, onto)) return next;
  return [false, true].flatMap(sound => {
    const [a, b, c] = [half(base, sound), half(next, sound), half(onto, sound)];
    if (equal(a, b)) return c;
    return equal(a, c) ? b : conflict(`${id}.effects`);
  });
}

function mergeClip(base: Clip, next: Clip, onto: Clip): Clip {
  const moved = (clip: Clip) => !equal(pick(base, PLACE), pick(clip, PLACE));
  // Once one side trimmed, split or moved a clip, what the other changed on it may not be about the same footage.
  if (moved(next) ? !equal(base, onto) : moved(onto)) conflict(base.id);
  if (base.kind !== "media" || next.kind !== "media" || onto.kind !== "media") return mergeFields(base, next, onto, base.id);
  return { ...mergeFields(base, next, onto, base.id, ["effects"]), effects: mergeEffects(base.effects, next.effects, onto.effects, base.id) };
}

/** Where `next` changed what is seen over the footage, and the new sounds it plays. */
function laidOver(base: Timeline, next: Timeline) {
  const captions: TimeRange[] = [], picture: TimeRange[] = [], sounds: TimeRange[] = [];
  const before = clipsById(base), after = clipsById(next);
  const recordings = new Set([...before.values()].flatMap(({ clip }) => clip.kind === "media" ? [clip.mediaId] : []));
  const seen = (clip: Clip) => Object.fromEntries(Object.entries(clip).filter(([key]) => !["id", "label", "shot", "effects", ...SOUND].includes(key)));
  const whole = { start: 0, end: timelineDuration(next) };
  for (const id of new Set([...before.keys(), ...after.keys()])) {
    const was = before.get(id), now = after.get(id);
    const { track } = (now ?? was)!;
    const at = [was, now].flatMap(found => found ? [span(found.clip)] : []);
    if (track.kind === "audio") {
      if (!was && now!.clip.kind === "media" && !recordings.has(now!.clip.mediaId)) sounds.push(...at);
    } else if (!was || !now || stableStringify(seen(was.clip)) !== stableStringify(seen(now.clip))) {
      (track.kind === "caption" ? captions : picture).push(...at);
    }
  }
  const restyled = base.tracks.some(track => {
    const now = next.tracks.find(t => t.id === track.id);
    return now && !equal(track.captionStyle ?? null, now.captionStyle ?? null);
  });
  if (restyled || !equal(base.captionStyle ?? null, next.captionStyle ?? null)) captions.push(whole);
  if (base.background !== next.background) picture.push(whole);
  return { captions, picture, sounds };
}

/** Two sounds that each play over most of the other are the same job done twice; a whoosh over a music bed isn't. */
function doubled(a: TimeRange, b: TimeRange): boolean {
  const both = Math.min(a.end, b.end) - Math.max(a.start, b.start);
  return both > (a.end - a.start) / 2 && both > (b.end - b.start) / 2;
}

function overlapping(track: Track, ours: ReadonlySet<string>, theirs: ReadonlySet<string>, slack: number): boolean {
  return track.clips.some(a => ours.has(a.id) && track.clips.some(b => theirs.has(b.id)
    && Math.min(clipEnd(a), clipEnd(b)) - Math.max(a.timelineIn, b.timelineIn) > slack));
}

/** Two playback spans share real time (not just touching at a cut boundary). */
function pictureOverlaps(a: readonly TimeRange[], b: readonly TimeRange[], slack: number): boolean {
  return a.some(x => b.some(y => {
    const xPoint = x.end - x.start <= 1e-6, yPoint = y.end - y.start <= 1e-6;
    if (xPoint || yPoint) return x.start <= y.end + 1e-6 && y.start <= x.end + 1e-6;
    return Math.min(x.end, y.end) - Math.max(x.start, y.start) > slack;
  }));
}

/** Merge two sets of changes to a video whose footage plays at the same times on all three. */
function mergeInPlace(base: Timeline, next: Timeline, onto: Timeline, fps: number): Timeline {
  const mine = laidOver(base, next), theirs = laidOver(base, onto);
  if (rangesOverlapWithin(mine.captions, theirs.captions) || pictureOverlaps(mine.picture, theirs.picture, 0.5 / fps)
    || mine.sounds.some(a => theirs.sounds.some(b => doubled(a, b)))) conflict("the same moment");
  // Both may have named a new track the same. Its clips keep their ids, which are how an edit is found again.
  const taken = new Set([...onto.tracks, ...next.tracks].map(t => t.id));
  const known = new Set(base.tracks.map(t => t.id)), there = new Set(onto.tracks.map(t => t.id));
  const named = next.tracks.map(track => {
    if (known.has(track.id) || !there.has(track.id)) return track;
    const id = uniqueId(track.id, taken);
    taken.add(id);
    return { ...track, id };
  });
  // When `onto` removed an overlay track (e.g. reverting the first graphics change that created `visuals_mb`),
  // while `next` only appended new clips onto that track without editing its settings or any clip `onto` removed,
  // keep the track in `onto` with no base clips so `next`'s newly added clips survive cleanly.
  const ontoTracks = [...onto.tracks];
  const baseById = new Map(base.tracks.map(t => [t.id, t]));
  const ontoIds = new Set(ontoTracks.map(t => t.id));
  const trackMeta = (t: Track) => ({ ...t, clips: undefined });
  for (const nextTrack of named) {
    const baseTrack = baseById.get(nextTrack.id);
    if (!baseTrack || ontoIds.has(nextTrack.id)) continue;
    if (!equal(trackMeta(baseTrack), trackMeta(nextTrack))) continue;
    const baseIds = new Set(baseTrack.clips.map(c => c.id));
    const nextClips = new Map(nextTrack.clips.map(c => [c.id, c]));
    const baseUntouched = baseTrack.clips.every(bc => equal(bc, nextClips.get(bc.id)));
    if (baseUntouched && nextTrack.clips.some(c => !baseIds.has(c.id))) {
      ontoTracks.push({ ...baseTrack, clips: [] });
      ontoIds.add(nextTrack.id);
    }
  }
  const merged = mergeFields(base, next, onto, "timeline", ["tracks", "markers", "version", "parent", "createdAt"]);
  merged.markers = [...mergeItems(base.markers, next.markers, onto.markers, (a, b, c) => mergeFields(a, b, c, a.id))].sort((a, b) => a.time - b.time);
  merged.tracks = mergeItems(base.tracks, named, ontoTracks, (a, b, c) => ({
    ...mergeFields(a, b, c, a.id, ["clips"]),
    clips: [...mergeItems(a.clips, b.clips, c.clips, mergeClip)].sort((x, y) => x.timelineIn - y.timelineIn),
  }));
  const had = new Set(clipsById(base).keys());
  const added = (tl: Timeline) => new Set([...clipsById(tl).keys()].filter(id => !had.has(id)));
  const [ours, others] = [added(next), added(onto)];
  if ([...ours].some(id => others.has(id) && !equal(clipsById(next).get(id)?.clip, clipsById(onto).get(id)?.clip))) conflict("a new clip");
  if (merged.tracks.some(track => overlapping(track, ours, others, 0.5 / fps))) conflict("the same track");
  return WritableTimeline.parse(merged);
}

export function mergeSave(base: Timeline, next: Timeline, onto: Timeline, fps = 30): Timeline | null {
  const merged = carry(base, next, onto, fps) ?? carry(base, onto, next, fps);
  const { version, parent, createdAt } = onto;
  return merged && { ...merged, version, parent, createdAt };
}

/** Put what `next` changed onto `onto`, where `next` left the footage playing when it did. */
function carry(base: Timeline, next: Timeline, onto: Timeline, fps: number): Timeline | null {
  if (!sameClock(base, next, fps)) return null;
  try {
    if (sameClock(base, onto, fps)) return mergeInPlace(base, next, onto, fps);
    const moves = clockMoves(base, onto, fps);
    if (!moves.length) return null;
    const had = clipsById(base);
    // Footage put back under one of the save's own clips leaves a hole in it, such as a gap in the music.
    const split = (at: number) => [...clipsById(next).values()].some(({ clip }) => !had.has(clip.id)
      && clip.timelineIn < at - 0.5 / fps && clipEnd(clip) > at + 0.5 / fps);
    if (moves.some(move => move.op === "rippleInsertGap" && split(move.at))) return null;
    const moved = withIdsOf(onto, applyOps(base, moves), new Set(had.keys()), fps);
    if (!sameClock(moved, onto, fps)) return null;
    return mergeInPlace(moved, withIdsOf(moved, applyOps(next, moves), new Set(clipsById(next).keys()), fps), onto, fps);
  } catch (error) {
    if (error instanceof HistoryConflict || error instanceof OpError) return null;
    throw error;
  }
}
