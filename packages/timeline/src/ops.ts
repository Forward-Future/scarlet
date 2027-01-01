/**
 * Timeline operations. Agents propose changes as a list of ops (or a full
 * replacement timeline). Ops are applied immutably and validated.
 */
import { z } from "zod/v3";
import { Seconds, Id, RenderColor } from "./schemaBase.js";
import { duplicateClipId, WritableTimeline, Clip, Effect, Marker, Track, Timeline, CaptionStyle } from "./timelineSchema.js";
import type { CaptionClip, CaptionWord } from "./timelineSchema.js";
import { captionTextFor, isBlankCaption } from "./captions.js";
import { newId, sameJson } from "./ids.js";
import { firstIndexBy } from "./intervals.js";
import { shiftSphericalCamera } from "./sphericalCamera.js";
import { timelineOffsetForSource } from "./speedRamp.js";
import { clipEnd, descendingCuts, findClipLocation, pictureOrder, sourceAt } from "./time.js";

/** Two times this close are the same instant: far under a sample, far over floating-point error. */
const MEET = 1e-9;
/** A piece of a clip shorter than this is never wanted: a time this near a clip's edge means the edge. */
const SLIVER = 0.001;
/**
 * How far a centered audio crossfade's overlap can drift from its stored fade durations and still be recognized as
 * that crossfade: well under a frame at any rate, matching `TOUCHING_SECONDS` in `joinCrossfade.ts` so sub-millisecond
 * rounding or frame-snapping never breaks straightening, undo, or cut-edge dragging.
 */
export const CROSSFADE_TOL = 0.004;

export const AddClipOp = z.object({
  op: z.literal("addClip"),
  trackId: Id,
  clip: Clip,
});

export const RemoveClipOp = z.object({
  op: z.literal("removeClip"),
  clipId: Id,
});

export const UpdateClipOp = z.object({
  op: z.literal("updateClip"),
  clipId: Id,
  /** Shallow patch of clip fields. `kind` and `id` cannot change. */
  patch: z.record(z.unknown()),
});

export const MoveClipOp = z.object({
  op: z.literal("moveClip"),
  clipId: Id,
  timelineIn: Seconds,
  /** Optionally move to another track. */
  trackId: Id.optional(),
});

/** Split a clip at a timeline time into two clips. */
export const SplitClipOp = z.object({
  op: z.literal("splitClip"),
  clipId: Id,
  at: Seconds,
  /** Id for the new right-hand clip (generated if omitted). */
  newClipId: Id.optional(),
});

/**
 * Remove a timeline range from every track (or the listed tracks) and close
 * the gap. This is the "cut out the false start" primitive.
 */
export const RippleDeleteOp = z.object({
  op: z.literal("rippleDelete"),
  start: Seconds,
  end: Seconds,
  trackIds: z.array(Id).optional(),
});

/** Insert a gap (push everything after `at` later by `duration`). */
export const RippleInsertGapOp = z.object({
  op: z.literal("rippleInsertGap"),
  at: Seconds,
  duration: Seconds,
  trackIds: z.array(Id).optional(),
});

export const AddTrackOp = z.object({
  op: z.literal("addTrack"),
  track: Track,
  /** Insert position; appended if omitted. */
  index: z.number().int().min(0).optional(),
});

export const RemoveTrackOp = z.object({
  op: z.literal("removeTrack"),
  trackId: Id,
});

export const UpdateTrackOp = z.object({
  op: z.literal("updateTrack"),
  trackId: Id,
  patch: Track.omit({ id: true, clips: true }).partial(),
});

export const AddMarkerOp = z.object({
  op: z.literal("addMarker"),
  marker: Marker,
});

export const RemoveMarkerOp = z.object({
  op: z.literal("removeMarker"),
  markerId: Id,
});

export const UpdateMarkerOp = z.object({
  op: z.literal("updateMarker"),
  markerId: Id,
  patch: Marker.omit({ id: true }).partial(),
});

export const SetTimelineOp = z.object({
  op: z.literal("setTimeline"),
  patch: z.object({
    name: z.string().optional(),
    background: RenderColor.optional(),
    captionStyle: CaptionStyle.partial().optional(),
    audioEffects: z.array(Effect).optional(),
  }),
});

/** The ops that put no clip at a time of its own, so a proposal takes them as they are stored. */
const otherOps = [RemoveClipOp, UpdateClipOp, SplitClipOp, RippleDeleteOp, RippleInsertGapOp, AddTrackOp, RemoveTrackOp,
  UpdateTrackOp, AddMarkerOp, RemoveMarkerOp, UpdateMarkerOp, SetTimelineOp] as const;
export const TimelineOp = z.discriminatedUnion("op", [AddClipOp, MoveClipOp, ...otherOps]);
export type TimelineOp = z.infer<typeof TimelineOp>;

/**
 * A J or L cut at the join from `leftClipId` to `rightClipId` on a video track: the incoming sound `leads` its
 * picture, or the outgoing sound `trails` past it, by that many seconds (0 puts the sound back on the cut). Proposed
 * only: Scarlet expands it into the clip ops that move the sound (`expandSplitJoins`), and those are what a change keeps.
 */
export const SplitJoinOp = z.object({
  op: z.literal("splitJoin"),
  leftClipId: Id,
  rightClipId: Id,
  leads: z.number().finite().min(0).max(5).optional(),
  trails: z.number().finite().min(0).max(5).optional(),
});
export type SplitJoinOp = z.infer<typeof SplitJoinOp>;

/**
 * Dip a clip, such as music, under speech. It reads the transcript, so it is a step of a proposal only: Scarlet turns it
 * into the clip's `volumeKeyframes` (an updateClip) before the edit is checked and saved. Unset fields are what the shipped
 * music skill says (`DIP_DEFAULTS`).
 */
export const DuckUnderSpeechOp = z.object({
  op: z.literal("duckUnderSpeech"),
  clipId: Id,
  depthDb: z.number().min(-60).max(0).optional(),
  fadeDown: z.number().min(0).max(5).optional(),
  fadeUp: z.number().min(0).max(10).optional(),
  minGap: z.number().min(0).max(30).optional(),
  /** [start, end] timeline seconds to dip under instead of the transcribed speech. */
  ranges: z.array(z.array(Seconds).length(2)).optional(),
});
export type DuckUnderSpeechOp = z.infer<typeof DuckUnderSpeechOp>;

/**
 * Restore the cut at timeline second `at` (on the base version): puts the cut footage back across all synced tracks,
 * merges matching clips back into one, and shifts everything after along. Proposed only: Scarlet expands it into stored
 * TimelineOps (`expandCutEdits`).
 */
export const RestoreCutOp = z.object({
  op: z.literal("restoreCut"),
  at: Seconds,
});
export type RestoreCutOp = z.infer<typeof RestoreCutOp>;

/**
 * Move the left and/or right edge of an applied cut at timeline second `at` (on the base version) across all synced
 * tracks. Pass `deltaStart`/`deltaEnd` in timeline seconds (`deltaStart > 0` restores onto the outgoing clip, `< 0`
 * trims more; `deltaEnd < 0` restores onto the incoming clip, `> 0` trims more), or `sourceOut`/`sourceIn` directly
 * in source seconds. Pulling both edges together restores the whole cut. Proposed only: Scarlet expands it into stored
 * TimelineOps (`expandCutEdits`).
 */
export const AdjustCutOp = z.object({
  op: z.literal("adjustCut"),
  at: Seconds,
  deltaStart: z.number().finite().optional(),
  deltaEnd: z.number().finite().optional(),
  sourceOut: Seconds.optional(),
  sourceIn: Seconds.optional(),
});
export type AdjustCutOp = z.infer<typeof AdjustCutOp>;

/**
 * The transcript word a clip starts on, by its index in the recording's transcript, `offset` seconds later or, negative,
 * earlier. It reads the transcript, so it is part of a proposal only: Scarlet turns it into the clip's `timelineIn`
 * (`placeOnWords`) before the edit is checked and saved.
 */
export const AtWord = z.object({
  mediaId: Id,
  word: z.number().int().nonnegative(),
  offset: z.number().finite().optional(),
});
export type AtWord = z.infer<typeof AtWord>;
const onWord = { atWord: AtWord.optional() };

/** What an edit may be proposed as: the stored ops, and the steps Scarlet expands into them. */
export const ProposedOp = z.discriminatedUnion("op", [AddClipOp.extend(onWord), MoveClipOp.extend(onWord), ...otherOps,
  SplitJoinOp, DuckUnderSpeechOp, RestoreCutOp, AdjustCutOp]);
export type ProposedOp = z.infer<typeof ProposedOp>;
export const ProposeOp = ProposedOp;
export type ProposeOp = ProposedOp;

export class OpError extends Error {
  constructor(
    message: string,
    public readonly op: TimelineOp,
  ) {
    super(message);
    this.name = "OpError";
  }
}

function sortClips(track: Track) {
  track.clips.sort((a, b) => a.timelineIn - b.timelineIn);
}

// A time sort can put the new tail over a picture that covered the original.
// Make room under that picture, keeping earlier layers below both halves. Include
// the whole overlapping group so splitting a middle layer also preserves the bottom.
function keepSplitLayer(track: Track, index: number, at: number) {
  if (track.kind !== "video") return;
  const original = track.clips[index]!;
  const layer = original.pictureLayer ?? 0;
  if (!track.clips.some((c, i) => i > index && (c.pictureLayer ?? 0) === layer && c.timelineIn < at && clipEnd(c) > at)) return;
  const stack = pictureOrder(track.clips);
  let start = original.timelineIn, end = clipEnd(original);
  for (let i = stack.indexOf(original); i >= 0; i--) {
    const clip = stack[i]!;
    if (clip.timelineIn >= end || clipEnd(clip) <= start) continue;
    clip.pictureLayer = (clip.pictureLayer ?? 0) - 1;
    start = Math.min(start, clip.timelineIn);
    end = Math.max(end, clipEnd(clip));
  }
}

/** How a clip is framed, whenever its moves fall: a trim that times them again frames it the same. */
const framedAs = (clip: Clip) => clip.kind === "media" && [
  clip.transform, clip.mask, clip.keyframes?.map(k => [k.transform, k.mask]),
  clip.sphericalCamera && { ...clip.sphericalCamera, keyframes: clip.sphericalCamera.keyframes?.map(({ time: _time, ...pose }) => pose) },
];

// Adds and property edits address clips by id. With fixed start times, sorting each touched
// track once preserves the same stacking order at ties as sorting it after every operation.
function clipBatch(tl: Timeline, ops: TimelineOp[]) {
  if (ops.length < 2 || !ops.every(op => op.op === "addClip" ||
      (op.op === "updateClip" && op.patch && !Object.hasOwn(op.patch, "timelineIn")))) return;
  const locations = new Map<string, { track: Track; index: number }>();
  for (const track of tl.tracks) for (const [index, clip] of track.clips.entries()) {
    if (locations.has(clip.id)) return; // On older timelines with duplicate ids, sorting can change the first match.
    locations.set(clip.id, { track, index });
  }
  return { locations, touched: new Set<Track>() };
}

/** Apply ops to a timeline and return a new validated timeline. */
export function applyOps(timeline: Timeline, ops: TimelineOp[]): Timeline {
  return WritableTimeline.parse(replayOnCopy(timeline, ops));
}

/** Replay on a private copy. Comparing old versions must preserve their original clip geometry. */
export function replayOnCopy(timeline: Timeline, ops: TimelineOp[], splitId = freshClipId): Timeline {
  let tl = structuredClone(timeline);
  if (ops.length > 1 && descendingCuts(ops)) {
    applyDescendingCuts(tl, ops, splitId);
    return tl;
  }
  // Effect parameters can contain arbitrary nested data shared by multiple ops.
  const batch = clipBatch(tl, ops);
  for (const op of ops) tl = applyToDraft(tl, structuredClone(op), clip => splitId(clip, op), batch);
  if (batch) for (const track of batch.touched) sortClips(track);
  return tl;
}

export function applyOp(input: Timeline, op: TimelineOp): Timeline {
  return applyToDraft(structuredClone(input), op);
}

/**
 * Apply `op` to a timeline the caller owns, changing it in place. The op is copied first: a later op changes the
 * timeline in place too, and would otherwise change the data it shares with this one.
 */
export function applyOpInPlace(draft: Timeline, op: TimelineOp, splitId?: () => string): Timeline {
  return applyToDraft(draft, structuredClone(op), splitId);
}

type Removal = Extract<TimelineOp, { op: "rippleDelete" }>;
/** The id of the later piece of a clip, where the op that divides it doesn't name one. */
type PieceId = (clip: Clip, op: TimelineOp) => string;
const freshClipId: PieceId = () => newId("clip");

/** The two surviving pieces, still on the original clock. Meeting edges can
 * differ in the thirteenth decimal after several ripples. A caption stays up
 * past its last word to be read, and a piece of just that isn't kept. */
function cutPieces(clip: Clip, op: Removal, splitId = freshClipId): [Clip?, Clip?] {
  const { start, end } = op;
  const a = clip.timelineIn, b = clipEnd(clip);
  if (b <= start + MEET) return [clip];
  if (a >= end - MEET) return [undefined, clip];
  const kept = (piece: Clip) => isBlankCaption(piece) ? undefined : piece;
  if (a < start - MEET && b > end + MEET) {
    const [left, right] = splitClip(clip, start, splitId(clip, op));
    return [kept(left), kept(trimHead(right, end))];
  }
  if (a < start - MEET) return [kept(trimTail(clip, start))];
  if (b > end + MEET) return [undefined, kept(trimHead(clip, end))];
  return [];
}

function rippleTrack(track: Track, op: Removal, splitId = freshClipId) {
  straightenCrossfades(track, op.start, op.end);
  const next: Clip[] = [];
  for (const clip of track.clips) {
    const [left, right] = cutPieces(clip, op, splitId);
    if (left) next.push(left);
    if (right) next.push(shiftClip(right, op.start - op.end));
  }
  track.clips = next;
  sortClips(track);
}

/**
 * Dialogue saves and partial reviews remove disjoint ranges from last to first.
 * Each range is still on the original clock. Split in that same order (so the
 * same piece retains the clip id and outer fades), then move each survivor once.
 * Overlapping sound needs its crossfades straightened at each affected join.
 */
function applyDescendingCuts(tl: Timeline, ops: Removal[], splitId = freshClipId) {
  const cuts = [...ops].reverse();
  const removed = [0];
  for (const cut of cuts) removed.push(removed.at(-1)! + (cut.end - cut.start));

  for (const track of tl.tracks) {
    let end = -Infinity;
    const ordered = track.clips.every(clip => {
      if (clip.timelineIn < end - MEET) return false;
      end = clipEnd(clip);
      return end > clip.timelineIn + MEET;
    });
    if (!ordered) {
      for (const op of ops) rippleTrack(track, op, splitId);
      continue;
    }
    const next: Clip[] = [];
    let first = 0;
    for (const clip of track.clips) {
      while (first < cuts.length && cuts[first]!.end <= clip.timelineIn + MEET) first++;
      const stop = clipEnd(clip);
      let last = first;
      while (last < cuts.length && cuts[last]!.start < stop - MEET) last++;
      const tails: Clip[] = [];
      let rest: Clip | undefined = clip;
      for (let i = last - 1; i >= first && rest; i--) {
        const [left, right]: [Clip?, Clip?] = cutPieces(rest, cuts[i]!, splitId);
        if (right) tails.push(shiftClip(right, -removed[i + 1]!));
        rest = left;
      }
      if (rest) next.push(first ? shiftClip(rest, -removed[first]!) : rest);
      for (let i = tails.length - 1; i >= 0; i--) next.push(tails[i]!);
    }
    track.clips = next;
  }

  const place = (time: number) => {
    const i = firstIndexBy(cuts, cut => cut.end > time);
    return Math.max(0, Math.min(time, cuts[i]?.start ?? time) - removed[i]!);
  };
  for (const m of tl.markers) {
    m.time = place(m.time);
    if (m.end !== undefined) m.end = place(m.end);
  }
}

function applyToDraft(tl: Timeline, op: TimelineOp, splitId = freshClipId, batch?: ReturnType<typeof clipBatch>): Timeline {
  switch (op.op) {
    case "addClip": {
      const track = tl.tracks.find((t) => t.id === op.trackId);
      if (!track) throw new OpError(`track ${op.trackId} not found`, op);
      if (batch ? batch.locations.has(op.clip.id) : findClipLocation(tl, op.clip.id)) throw new OpError(`clip ${op.clip.id} already exists`, op);
      if (!clipFitsTrack(op.clip, track)) {
        throw new OpError(`clip kind ${op.clip.kind} cannot go on ${track.kind} track`, op);
      }
      const clip = Clip.parse(op.clip);
      track.clips.push(clip);
      if (batch) {
        batch.locations.set(clip.id, { track, index: track.clips.length - 1 });
        batch.touched.add(track);
      } else sortClips(track);
      return tl;
    }
    case "removeClip": {
      const found = findClipLocation(tl, op.clipId);
      if (!found) throw new OpError(`clip ${op.clipId} not found`, op);
      found.track.clips.splice(found.index, 1);
      return tl;
    }
    case "updateClip": {
      const found = batch ? batch.locations.get(op.clipId) : findClipLocation(tl, op.clipId);
      if (!found) throw new OpError(`clip ${op.clipId} not found`, op);
      const patch = { ...op.patch };
      delete patch.id;
      delete patch.kind;
      const original = found.track.clips[found.index]!;
      const next: Record<string, unknown> = { ...original, ...patch };
      // A null transition takes the transition off: the join is a straight cut again.
      if (next.transitionIn === null) delete next.transitionIn;
      // A null split edit says the sound cuts with its picture again.
      if (next.splitEdit === null) delete next.splitEdit;
      // A null mask, keyframes, speed ramp, blend mode, reverse, or freeze frame takes it off.
      if (next.mask === null) delete next.mask;
      if (next.keyframes === null) delete next.keyframes;
      if (next.sphericalCamera === null) delete next.sphericalCamera;
      if (next.speedKeyframes === null) delete next.speedKeyframes;
      if (next.blendMode === null) delete next.blendMode;
      if (next.reverse === null) delete next.reverse;
      if (next.freezeFrame === null) delete next.freezeFrame;
      if (next.shot === null) delete next.shot;
      const merged = Clip.parse(next);
      if (original.kind === "media" && original.sphericalCamera?.keyframes?.length && merged.kind === "media" &&
          original.mediaId === merged.mediaId && !!original.reverse === !!merged.reverse &&
          !!original.freezeFrame === !!merged.freezeFrame && !Object.hasOwn(patch, "sphericalCamera")) {
        // Keep the camera on the same footage when the playback start moves. A supplied camera already uses the new clock.
        let headShift = 0;
        if (original.freezeFrame) {
          // The held frame stays at sourceIn. Resizing changes sourceOut, but the head moves on the timeline clock.
          if (merged.sourceIn === original.sourceIn && merged.sourceOut !== original.sourceOut) {
            headShift = merged.timelineIn - original.timelineIn;
          }
        } else {
          const sourceShift = original.reverse ? original.sourceOut - merged.sourceOut : merged.sourceIn - original.sourceIn;
          if (sourceShift !== 0) headShift = timelineOffsetForSource(original, sourceShift);
        }
        if (headShift !== 0) merged.sphericalCamera = shiftSphericalCamera(original.sphericalCamera, -headShift);
      }
      // Framed some other way than the saved shot has it, the recording isn't that shot any more.
      if (merged.shot?.recording && !("shot" in patch) && !sameJson(framedAs(found.track.clips[found.index]!), framedAs(merged))) delete merged.shot;
      found.track.clips[found.index] = merged;
      if (batch) batch.touched.add(found.track);
      else sortClips(found.track);
      return tl;
    }
    case "moveClip": {
      const found = findClipLocation(tl, op.clipId);
      if (!found) throw new OpError(`clip ${op.clipId} not found`, op);
      const clip = shiftClip(found.clip, op.timelineIn - found.clip.timelineIn);
      found.track.clips.splice(found.index, 1);
      const target = op.trackId ? tl.tracks.find((t) => t.id === op.trackId) : found.track;
      if (!target) throw new OpError(`track ${op.trackId} not found`, op);
      if (!clipFitsTrack(clip, target)) {
        throw new OpError(`clip kind ${clip.kind} cannot go on ${target.kind} track`, op);
      }
      target.clips.push(clip);
      sortClips(target);
      return tl;
    }
    case "splitClip": {
      const found = findClipLocation(tl, op.clipId);
      if (!found) throw new OpError(`clip ${op.clipId} not found`, op);
      const { clip } = found;
      const end = clipEnd(clip);
      if (op.at <= clip.timelineIn || op.at >= end) {
        throw new OpError(`split point ${op.at} outside clip [${clip.timelineIn}, ${end})`, op);
      }
      const rightId = op.newClipId ?? splitId(clip, op);
      if (findClipLocation(tl, rightId)) throw new OpError(`clip ${rightId} already exists`, op);
      keepSplitLayer(found.track, found.index, op.at);
      const [left, right] = splitClip(clip, op.at, rightId);
      found.track.clips.splice(found.index, 1, left, right);
      sortClips(found.track);
      return tl;
    }
    case "rippleDelete": {
      if (op.end <= op.start) throw new OpError("end must be > start", op);
      const dur = op.end - op.start;
      for (const track of tl.tracks) {
        if (op.trackIds && !op.trackIds.includes(track.id)) continue;
        rippleTrack(track, op, splitId);
      }
      // Markers sit on the main footage: a ripple that leaves it in place (music only, say) leaves them where they are.
      if (rippleMovesMainTrack(tl, op.trackIds)) for (const m of tl.markers) {
        if (m.time >= op.end) m.time -= dur;
        else if (m.time > op.start) m.time = op.start;
        if (m.end !== undefined) {
          if (m.end >= op.end) m.end -= dur;
          else if (m.end > op.start) m.end = op.start;
        }
      }
      return tl;
    }
    case "rippleInsertGap": {
      if (op.duration === 0) return tl;
      for (const track of tl.tracks) {
        if (op.trackIds && !op.trackIds.includes(track.id)) continue;
        // A centred crossfade at the gap goes back to its straight cut first, as a removal's does: split as it is, each
        // side's fade overhang would play on the far side of the gap.
        straightenCrossfades(track, op.at, op.at);
        const next: Clip[] = [];
        for (const clip of track.clips) {
          // A gap asked for where two clips meet opens between them. Times are read to four decimals, so the request
          // can miss the join by a few microseconds, and splitting there left a clip of that length on each track.
          if (clip.timelineIn >= op.at - SLIVER) next.push(shiftClip(clip, op.duration));
          else if (clipEnd(clip) > op.at + SLIVER) {
            const [l, r] = splitClip(clip, op.at, splitId(clip, op));
            next.push(l, shiftClip(r, op.duration));
          } else next.push(clip);
        }
        track.clips = next;
        sortClips(track);
      }
      if (rippleMovesMainTrack(tl, op.trackIds)) for (const m of tl.markers) {
        if (m.end !== undefined && (m.end > op.at || m.time >= op.at)) m.end += op.duration;
        if (m.time >= op.at) m.time += op.duration;
      }
      return tl;
    }
    case "addTrack": {
      if (tl.tracks.some((t) => t.id === op.track.id)) {
        throw new OpError(`track ${op.track.id} already exists`, op);
      }
      const track = Track.parse(op.track);
      const duplicate = duplicateClipId([...tl.tracks, track]);
      if (duplicate !== undefined) throw new OpError(`clip ${duplicate} already exists`, op);
      if (op.index === undefined) tl.tracks.push(track);
      else tl.tracks.splice(op.index, 0, track);
      return tl;
    }
    case "removeTrack": {
      const i = tl.tracks.findIndex((t) => t.id === op.trackId);
      if (i < 0) throw new OpError(`track ${op.trackId} not found`, op);
      tl.tracks.splice(i, 1);
      return tl;
    }
    case "updateTrack": {
      const track = tl.tracks.find((t) => t.id === op.trackId);
      if (!track) throw new OpError(`track ${op.trackId} not found`, op);
      Object.assign(track, withCaptionStyle(track.captionStyle, op.patch));
      return tl;
    }
    case "addMarker": {
      if (tl.markers.some((m) => m.id === op.marker.id)) {
        throw new OpError(`marker ${op.marker.id} already exists`, op);
      }
      tl.markers.push(Marker.parse(op.marker));
      tl.markers.sort((a, b) => a.time - b.time);
      return tl;
    }
    case "removeMarker": {
      const i = tl.markers.findIndex((m) => m.id === op.markerId);
      if (i < 0) throw new OpError(`marker ${op.markerId} not found`, op);
      tl.markers.splice(i, 1);
      return tl;
    }
    case "updateMarker": {
      const m = tl.markers.find((m) => m.id === op.markerId);
      if (!m) throw new OpError(`marker ${op.markerId} not found`, op);
      Object.assign(m, op.patch);
      if (op.patch.time !== undefined) tl.markers.sort((a, b) => a.time - b.time);
      return tl;
    }
    case "setTimeline": {
      Object.assign(tl, withCaptionStyle(tl.captionStyle, op.patch));
      return tl;
    }
  }
}

/**
 * A caption style in a patch changes only the settings it names. Naming the style with no value still clears it.
 */
function withCaptionStyle<P extends { captionStyle?: Partial<CaptionStyle> }>(current: Partial<CaptionStyle> | undefined, patch: P): P {
  return patch.captionStyle ? { ...patch, captionStyle: { ...current, ...patch.captionStyle } } : patch;
}

/**
 * A centered audio crossfade a removal reaches goes back to the straight cut at its centre first: two clips on one track
 * that overlap by exactly the fades they carry there. Cut through as it is, the overlap would leave one side fading out
 * over nothing and a sliver of the other fading in after it. The removal's own join can take a crossfade again.
 */
export function straightenCrossfades(track: Pick<Track, "clips">, start: number, end: number, reaches?: (start: number, end: number) => boolean) {
  const clips = track.clips;
  for (let i = 0; i < clips.length; i++) {
    const left = clips[i]!;
    if (left.timelineIn > end + MEET) break;
    const leftEnd = clipEnd(left);
    if (left.kind !== "media" || !left.audioFadeOut || leftEnd < start - MEET) continue;
    for (let j = i + 1; j < clips.length && clips[j]!.timelineIn < leftEnd - MEET; j++) {
      const right = clips[j]!;
      const overlap = leftEnd - right.timelineIn;
      if (right.kind !== "media" || right.timelineIn <= left.timelineIn + MEET || overlap <= MEET ||
          Math.abs(left.audioFadeOut - overlap) > CROSSFADE_TOL ||
          Math.abs(right.audioFadeIn - overlap) > CROSSFADE_TOL || start > leftEnd + MEET || end < right.timelineIn - MEET ||
          (reaches && !reaches(right.timelineIn - MEET, leftEnd + MEET))) continue;
      const join = right.timelineIn + overlap / 2;
      clips[i] = { ...trimTail(left, join), audioFadeOut: 0 };
      clips[j] = { ...trimHead(right, join), audioFadeIn: 0 };
      break;
    }
  }
}

function clipFitsTrack(clip: Clip, track: Track): boolean {
  if (track.kind === "caption") return clip.kind === "caption";
  if (clip.kind === "caption") return false;
  return true;
}

/** Words that meet a caption's new edge by less than this only touch it. */
const WORD_TOUCH = 1e-6;

/**
 * Whether a ripple on these tracks moves the main footage, and with it the markers. Markers point at the main footage (the first picture track, or
 * the first sound track with no picture): a ripple that names tracks without it leaves that footage, and them, in place.
 */
export function rippleMovesMainTrack(tl: Timeline, trackIds: readonly string[] | undefined): boolean {
  if (!trackIds) return true;
  const main = tl.tracks.find((t) => t.kind === "video") ?? tl.tracks.find((t) => t.kind === "audio");
  return !main || trackIds.includes(main.id);
}

/** Keep the words audible in a trimmed caption, including partial boundary words. */
function trimCaption(clip: CaptionClip, start: number, end: number): CaptionClip {
  const out = { ...clip, timelineIn: start, timelineOut: end };
  if (!clip.words?.length) return out;
  // A word that only touches the kept span by rounding is outside it: kept, it would be a word of no length on screen.
  const heard = (w: CaptionWord) => w.end > start + WORD_TOUCH && w.start < end - WORD_TOUCH;
  out.words = clip.words
    .filter(heard)
    .map((w) => ({ ...w, start: Math.max(start, w.start), end: Math.min(end, w.end) }))
    .filter((w) => w.end - w.start > WORD_TOUCH);
  if (!clip.words.every(heard)) out.text = captionTextFor(clip.text, clip.words, heard);
  return out;
}

/**
 * A caption's words moved along with it. Its start can be later than its first words, once the start alone was moved, and
 * a word that would then go before the start of the video is held there.
 */
export function shiftWords(words: readonly CaptionWord[], delta: number): CaptionWord[] {
  return words.map((w) => ({ ...w, start: Math.max(0, w.start + delta), end: Math.max(0, w.end + delta) }));
}

export function shiftClip<T extends Clip>(clip: T, delta: number): T;
export function shiftClip(clip: Clip, delta: number): Clip {
  const timelineIn = Math.max(0, clip.timelineIn + delta);
  if (clip.kind === "media") return { ...clip, timelineIn };
  const timelineOut = Math.max(0, clip.timelineOut + delta);
  if (clip.kind === "caption" && clip.words) {
    const shifted = { ...clip, timelineIn, timelineOut, words: shiftWords(clip.words, delta) };
    return clip.timelineIn + delta < 0 ? trimCaption(shifted, timelineIn, timelineOut) : shifted;
  }
  return { ...clip, timelineIn, timelineOut };
}

/** Trim the start of a clip so it begins at timeline time `at`. */
export function trimHead<T extends Clip>(clip: T, at: number): T {
  const delta = at - clip.timelineIn;
  if (delta <= 0) return clip;
  if (clip.kind === "media") {
    const shiftedKeys = {
      ...(clip.keyframes?.length && { keyframes: clip.keyframes.map(key => ({ ...key, time: key.time - delta })) }),
      ...(clip.volumeKeyframes?.length && { volumeKeyframes: clip.volumeKeyframes.map(key => ({ ...key, time: key.time - delta })) }),
      ...(clip.speedKeyframes?.length && { speedKeyframes: clip.speedKeyframes.map(key => ({ ...key, time: key.time - delta })) }),
      ...(clip.sphericalCamera && { sphericalCamera: shiftSphericalCamera(clip.sphericalCamera, -delta) }),
    };
    if (clip.freezeFrame) {
      // Keep the frozen frame at `sourceIn`; shorten `sourceOut` by the trimmed duration.
      return withoutSplitAt({
        ...clip,
        timelineIn: at,
        sourceOut: Math.max(clip.sourceIn, clip.sourceOut - delta * (clip.speed ?? 1)),
        ...shiftedKeys,
      }, "leads") as T;
    }
    const cutSource = sourceAt(clip, at);
    return withoutSplitAt({
      ...clip,
      timelineIn: at,
      ...(clip.reverse
        ? { sourceOut: Math.max(clip.sourceIn, cutSource) }
        : { sourceIn: Math.min(clip.sourceOut, cutSource) }),
      ...shiftedKeys,
    }, "leads") as T;
  }
  if (clip.kind === "caption") return trimCaption(clip, at, clip.timelineOut) as T;
  return { ...clip, timelineIn: at } as T;
}

/** Trim the end of a clip so it ends at timeline time `at`. */
export function trimTail<T extends Clip>(clip: T, at: number): T {
  const end = clipEnd(clip);
  if (at >= end) return clip;
  if (clip.kind === "media") {
    if (clip.freezeFrame) {
      const keep = Math.max(0, at - clip.timelineIn);
      return withoutSplitAt({ ...clip, sourceOut: clip.sourceIn + keep * (clip.speed ?? 1) }, "trails") as T;
    }
    const cutSource = sourceAt(clip, at);
    return withoutSplitAt({
      ...clip,
      ...(clip.reverse
        ? { sourceIn: Math.min(clip.sourceOut, Math.max(0, cutSource)) }
        : { sourceOut: Math.max(clip.sourceIn, cutSource) }),
    }, "trails") as T;
  }
  if (clip.kind === "caption") return trimCaption(clip, clip.timelineIn, at) as T;
  return { ...clip, timelineOut: at } as T;
}

/** A sound trimmed at one end no longer meets its split edit there: the record of that end goes, the other stays. */
function withoutSplitAt<T extends object>(clip: T, end: "leads" | "trails"): T {
  const split = (clip as { splitEdit?: { leads?: number; trails?: number } }).splitEdit;
  if (split?.[end] === undefined) return clip;
  const { [end]: _gone, ...rest } = split;
  const { splitEdit: _old, ...plain } = clip as T & { splitEdit?: unknown };
  return (Object.keys(rest).length ? { ...plain, splitEdit: rest } : plain) as T;
}

/** The clip each piece that `ops` split off came from, by the ids the splits name. */
export function splitFrom(ops: readonly TimelineOp[]): Map<string, string> {
  const from = new Map<string, string>();
  for (const op of ops) if (op.op === "splitClip" && op.newClipId) from.set(op.newClipId, from.get(op.clipId) ?? op.clipId);
  return from;
}

export function splitClip(clip: Clip, at: number, newId: string): [Clip, Clip] {
  const left = trimTail(clip, at);
  const right = { ...trimHead(clip, at), id: newId } as Clip;
  // fades belong to the outer edges only
  if (left.kind === "media") {
    left.audioFadeOut = 0;
    left.videoFadeOut = 0;
  }
  if (right.kind === "media") {
    right.audioFadeIn = 0;
    right.videoFadeIn = 0;
    // A transition plays at the join it was put on, not at a split made inside the clip.
    delete right.transitionIn;
  }
  return [left, right];
}
