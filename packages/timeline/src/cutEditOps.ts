import type { MediaAsset } from "./mediaSchema.js";
import { applyOps, rippleMovesMainTrack, shiftClip, type AdjustCutOp, type ProposedOp, type RestoreCutOp, type TimelineOp } from "./ops.js";
import { adjustCut, cutAdjustBounds, missingBetween, playsOnTo, putBackCut, startsAt, startsSooner, staysOut, straightenJoinFades } from "./putBack.js";
import type { TimeRange } from "./schemaBase.js";
import { splitJoinOps, splitJoinTarget } from "./splitJoin.js";
import { stepPieces } from "./stepPieces.js";
import { clipEnd, timelineDuration } from "./time.js";
import type { Clip, MediaClip, Timeline } from "./timelineSchema.js";

/** What one expanded `restoreCut` or `adjustCut` op changed, in resulting timeline seconds. */
export interface CutEditPlaced {
  op: "restoreCut" | "adjustCut";
  /** The join's time on the base version. */
  requestedAt: number;
  /** The join's time (or start of restored footage) on the timeline right after this op ran. */
  at: number;
  /** Seconds added to (> 0) or removed from (< 0) timeline duration by this op. */
  shift: number;
  /** The join's time on the timeline the ops before this one left, and how far this one moved it there. */
  on: number;
  by: number;
  /** `by` and `shift` as the op gave them: an edge it moves goes on a whole frame. */
  asked: { by: number; shift: number };
  /** True when the cut was completely restored (either via `restoreCut` or pulling `adjustCut` edges together). */
  restored?: true;
  /** Resulting range on the timeline after this op (start..end for a restored span, or start==end for a moved join). */
  range: TimeRange;
}

interface LocatedJoin {
  at: number;
  length: number;
  kind: "interior" | "opening" | "closing";
  left?: MediaClip;
  right?: MediaClip;
}

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Locate a clean cut join near `at` on `tl` (after straightening join crossfades), or list the nearest join if none matches.
 * A time anywhere in a join's own crossfade names that join: the checks that send a model here give a join by where its
 * incoming sound starts, half the crossfade before the cut, and one frame's tolerance refused that by a rounded millisecond.
 */
function locateCutJoin(tl: Timeline, at: number, fps: number, media?: readonly MediaAsset[]): { join?: LocatedJoin; nearest?: number } {
  const near = 0.5 / fps;
  const tol = Math.max(1 / fps, 0.025);
  const duration = timelineDuration(tl);
  const assets = media ? new Map(media.map(a => [a.id, a])) : undefined;
  const tracks = straightenJoinFades(tl, fps);
  // Where each clip's sound starts and ends with its crossfades, before they were straightened.
  const laid = new Map(tl.tracks.flatMap(t => t.clips.map(c => [c.id, c] as const)));
  const candidates: Array<LocatedJoin & { isVideo: boolean; reach?: number }> = [];

  for (const track of tracks) {
    const isVideo = track.kind === "video";
    const clips = track.clips;
    for (let i = 0; i < clips.length; i++) {
      const c = clips[i]!;
      if (c.kind !== "media") continue;
      // A clip that plays backwards, or starts held, doesn't say what was cut off it there.
      if (i === 0 && !c.reverse && !c.freezeFrame && c.timelineIn <= near && startsSooner(c, 0) > near) {
        candidates.push({ at: 0, length: startsSooner(c, 0), kind: "opening", right: c, isVideo });
      }
      if (i === clips.length - 1 && !c.reverse && duration > near && Math.abs(clipEnd(c) - duration) <= near) {
        const assetDur = assets?.get(c.mediaId)?.duration;
        const avail = assetDur !== undefined ? Math.max(0, playsOnTo(c, assetDur)) : 0;
        candidates.push({ at: duration, length: avail, kind: "closing", left: c, isVideo });
      }
      const next = clips[i + 1];
      if (!next || next.kind !== "media") continue;
      const cEnd = clipEnd(c);
      if (c.mediaId !== next.mediaId || c.speed !== next.speed || next.transitionIn) continue;
      if (Math.abs(next.timelineIn - cEnd) > 1 / fps) continue;
      const missing = missingBetween(c, next);
      if (missing <= near) continue;
      const cut = next.timelineIn, reach = Math.max(0, clipEnd(laid.get(c.id) ?? c) - cut, cut - (laid.get(next.id) ?? next).timelineIn);
      candidates.push({ at: cut, length: missing, kind: "interior", left: c, right: next, isVideo, reach });
    }
  }
  if (!candidates.length) return {};
  candidates.sort((a, b) => {
    const da = Math.abs(a.at - at), db = Math.abs(b.at - at);
    if (Math.abs(da - db) <= near) return Number(b.isVideo) - Number(a.isVideo);
    return da - db;
  });
  const best = candidates[0]!;
  const reach = Math.max(0, ...candidates.filter(c => Math.abs(c.at - best.at) <= near).map(c => c.reach ?? 0));
  if (Math.abs(best.at - at) <= tol + reach) return { join: best };
  return { nearest: best.at };
}

/**
 * Convert a single local timeline transform (`before` -> `after`, such as `putBackCut` or `adjustCut`) into exact
 * standard `TimelineOp[]` that replay identically via `applyOps`.
 */
export function timelineDiffToOps(before: Timeline, after: Timeline): TimelineOp[] {
  const ops: TimelineOp[] = [];
  const beforeClips = new Map<string, { trackId: string; clip: Clip }>();
  for (const track of before.tracks) for (const clip of track.clips) beforeClips.set(clip.id, { trackId: track.id, clip });
  const afterClips = new Map<string, { trackId: string; clip: Clip }>();
  for (const track of after.tracks) for (const clip of track.clips) afterClips.set(clip.id, { trackId: track.id, clip });

  for (const [clipId] of beforeClips) {
    if (!afterClips.has(clipId)) ops.push({ op: "removeClip", clipId });
  }
  for (const [clipId, { trackId, clip: next }] of afterClips) {
    const prevEntry = beforeClips.get(clipId);
    if (!prevEntry) {
      ops.push({ op: "addClip", trackId, clip: structuredClone(next) });
      continue;
    }
    let cur = prevEntry.clip;
    if (Math.abs(next.timelineIn - cur.timelineIn) > 1e-9 || trackId !== prevEntry.trackId) {
      ops.push({ op: "moveClip", clipId, timelineIn: next.timelineIn, ...(trackId !== prevEntry.trackId && { trackId }) });
      cur = shiftClip(cur, next.timelineIn - cur.timelineIn);
    }
    const patch: Record<string, unknown> = {};
    const curRec = cur as unknown as Record<string, unknown>;
    const nextRec = next as unknown as Record<string, unknown>;
    const keys = new Set([...Object.keys(curRec), ...Object.keys(nextRec)]);
    for (const key of keys) {
      if (key === "id" || key === "kind" || key === "timelineIn") continue;
      if (!sameJson(curRec[key], nextRec[key])) {
        patch[key] = nextRec[key] === undefined ? null : structuredClone(nextRec[key]);
      }
    }
    if (Object.keys(patch).length) ops.push({ op: "updateClip", clipId, patch });
  }

  const beforeMarkers = new Map(before.markers.map(m => [m.id, m]));
  const afterMarkers = new Map(after.markers.map(m => [m.id, m]));
  for (const [markerId] of beforeMarkers) {
    if (!afterMarkers.has(markerId)) ops.push({ op: "removeMarker", markerId });
  }
  for (const [markerId, next] of afterMarkers) {
    const prev = beforeMarkers.get(markerId);
    if (!prev) {
      ops.push({ op: "addMarker", marker: structuredClone(next) });
      continue;
    }
    if (!sameJson(prev, next)) {
      const patch: Record<string, unknown> = {};
      const prevRec = prev as unknown as Record<string, unknown>;
      const nextRec = next as unknown as Record<string, unknown>;
      for (const key of new Set([...Object.keys(prevRec), ...Object.keys(nextRec)])) {
        if (key === "id") continue;
        if (!sameJson(prevRec[key], nextRec[key]) && nextRec[key] !== undefined) {
          patch[key] = structuredClone(nextRec[key]);
        }
      }
      if (Object.keys(patch).length) ops.push({ op: "updateMarker", markerId, patch });
    }
  }
  return ops;
}

function expandOneCutEdit(
  before: Timeline,
  current: Timeline,
  op: RestoreCutOp | AdjustCutOp,
  atOnCurrent: number,
  fps: number,
  media?: readonly MediaAsset[],
): { next: Timeline; placed: CutEditPlaced } {
  const { join, nearest } = locateCutJoin(current, atOnCurrent, fps, media);
  if (!join) {
    // A time after the first ripple isn't a valid suggestion for a request on the original timeline.
    if (Math.abs(atOnCurrent - op.at) > 1e-4) {
      const original = locateCutJoin(before, op.at, fps, media);
      const closest = original.join?.at ?? original.nearest;
      throw new Error(`Use times on the saved version for all cuts. Earlier changes moved ${op.at.toFixed(3)} s to ${atOnCurrent.toFixed(3)} s, where there is no cut join.` +
        (closest === undefined ? "" : ` The nearest cut join on the saved version is at ${closest.toFixed(3)} s.`));
    }
    throw new Error(`No cut join at ${op.at.toFixed(2)} s.${nearest !== undefined ? ` The nearest cut join is at ${nearest.toFixed(3)} s.` : ""}`);
  }
  if (op.op === "restoreCut") {
    if (join.kind !== "interior") {
      throw new Error(`Cut at ${op.at.toFixed(2)} s is an ${join.kind} cut; use adjustCut to restore footage at the start or end of the edit.`);
    }
    const next = putBackCut(current, join.at, join.length, fps);
    if (!next) {
      const { left } = join;
      throw new Error(`Could not restore the cut at ${op.at.toFixed(2)} s: ` + (left?.freezeFrame || left?.reverse || left?.speedKeyframes?.length
        ? `the clip before it is held, plays backwards or changes speed. Use adjustCut there with sourceIn ${left.sourceOut.toFixed(3)} to give the footage back.`
        : "another clip spans the join, a transition sits on it, or the tracks don't share one cut."));
    }
    const shift = timelineDuration(next) - timelineDuration(current);
    return {
      next,
      placed: { op: "restoreCut", requestedAt: op.at, at: join.at, shift, on: join.at, by: 0, asked: { by: 0, shift }, restored: true, range: { start: join.at, end: join.at + join.length } },
    };
  }
  // adjustCut
  if (op.sourceOut !== undefined && op.deltaStart !== undefined) {
    throw new Error(`adjustCut at ${op.at.toFixed(2)} s: give either deltaStart or sourceOut, not both.`);
  }
  if (op.sourceIn !== undefined && op.deltaEnd !== undefined) {
    throw new Error(`adjustCut at ${op.at.toFixed(2)} s: give either deltaEnd or sourceIn, not both.`);
  }
  if (op.sourceOut !== undefined && !join.left) {
    throw new Error(`adjustCut at ${op.at.toFixed(2)} s: no outgoing clip precedes this join for sourceOut.`);
  }
  if (op.sourceIn !== undefined && !join.right) {
    throw new Error(`adjustCut at ${op.at.toFixed(2)} s: no incoming clip follows this join for sourceIn.`);
  }
  const rawDs = op.sourceOut !== undefined ? playsOnTo(join.left!, op.sourceOut) : (op.deltaStart ?? 0);
  const rawDe = op.sourceIn !== undefined ? -startsSooner(join.right!, op.sourceIn) : (op.deltaEnd ?? 0);
  if (Math.abs(rawDs) < 1e-6 && Math.abs(rawDe) < 1e-6) {
    throw new Error(`adjustCut at ${op.at.toFixed(2)} s makes no change: give non-zero deltaStart/deltaEnd or sourceOut/sourceIn.`);
  }
  // Closing cuts with no asset duration still allow trimming more off the tail (deltaStart < 0).
  const effectiveLength = join.length > 0.5 / fps ? join.length : Math.max(0.5 / fps + 1e-3, Math.abs(rawDs) + Math.abs(rawDe));
  const near = 0.5 / fps;
  // On a ramp an edge goes through more or less footage than the time it moves by, so the footage says when all of it is back.
  const allBack = (start: number, end: number) => join.kind === "interior" && staysOut(join.left!, join.right!, start, end) <= near;
  const pullsToZero = allBack(rawDs, rawDe);
  // Snap deltas to project frames unless restoring the entire cut to zero (which keeps exact source continuity).
  const snapDelta = (d: number) => Math.abs(d) < 1e-6 ? 0 : Math.round(d * fps) / fps;
  let ds = pullsToZero ? rawDs : snapDelta(rawDs);
  let de = pullsToZero ? rawDe : snapDelta(rawDe);
  if (!pullsToZero && !ds && !de) {
    throw new Error(`adjustCut at ${op.at.toFixed(2)} s makes no change: less than half a frame (${near.toFixed(3)} s) rounds to nothing.`);
  }
  let next = adjustCut(current, join.at, effectiveLength, ds, de, fps, media);
  if (!next && pullsToZero) {
    // A shot sped up since has given all of it back before its edge has moved that far.
    de = Math.max(de, -startsSooner(join.right!, join.left!.sourceOut));
    ds = Math.min(ds, playsOnTo(join.left!, startsAt(join.right!, de)));
    next = adjustCut(current, join.at, effectiveLength, ds, de, fps, media);
  }
  if (!next) {
    const bounds = cutAdjustBounds(current, join.at, effectiveLength, fps, media);
    if (!bounds) {
      throw new Error(`Could not adjust the cut at ${op.at.toFixed(2)} s: another clip spans the join, a transition sits on it, or the tracks don't share one cut.`);
    }
    throw new Error(`adjustCut at ${op.at.toFixed(2)} s (deltaStart=${ds.toFixed(3)}, deltaEnd=${de.toFixed(3)}) exceeds legal bounds: ` +
      `deltaStart in [${bounds.minStartDelta.toFixed(3)}, ${bounds.maxStartDelta.toFixed(3)}], deltaEnd in [${bounds.minEndDelta.toFixed(3)}, ${bounds.maxEndDelta.toFixed(3)}].`);
  }
  const shift = timelineDuration(next) - timelineDuration(current);
  const newJoin = Math.max(0, join.at + ds);
  // Edges that meet in time can leave footage out beside a ramp, and another track can have more out than this one.
  const still = locateCutJoin(next, newJoin, fps, media).join;
  const restored = join.kind === "interior" && (allBack(ds, de) || effectiveLength + de - ds <= near)
    && !(still?.kind === "interior" && Math.abs(still.at - newJoin) <= near);
  return {
    next,
    placed: {
      op: "adjustCut",
      requestedAt: op.at,
      at: newJoin,
      shift,
      on: join.at,
      by: newJoin - join.at,
      asked: pullsToZero ? { by: newJoin - join.at, shift } : { by: rawDs, shift: shift + rawDs - rawDe - (ds - de) },
      ...(restored && { restored: true as const }),
      range: restored ? { start: join.at, end: join.at + shift } : { start: newJoin, end: newJoin },
    },
  };
}

/**
 * Expand `restoreCut` and `adjustCut` proposed ops into stored `TimelineOp[]` on `before`.
 * Multiple `restoreCut` / `adjustCut` ops in one call all reference joins by their times on `before`: each earlier
 * edit's timeline shift carries forward automatically so later joins resolve without hand arithmetic.
 */
export function expandCutEdits(
  before: Timeline,
  media: readonly MediaAsset[] | undefined,
  fps: number,
  ops: readonly ProposedOp[],
): { ops: ProposedOp[]; edits: CutEditPlaced[] } {
  const expanded: ProposedOp[] = [];
  const edits: CutEditPlaced[] = [];
  let current = structuredClone(before);
  // Cumulative shifts indexed by base-timeline cut position, so multiple restoreCut/adjustCut ops in one batch all use base times.
  // A ripple among them (its times on the timeline the ops before it leave) moves the joins after it too.
  const shifts: Array<{ baseAt: number; delta: number; step: number }> = [];
  const shiftBefore = (baseAt: number) => shifts.reduce((sum, s) => s.baseAt < baseAt - 1e-4 ? sum + s.delta : sum, 0);
  const mapFromBase = (baseAt: number) => baseAt + shiftBefore(baseAt);
  // The base time a time on `current` was at: the shifts before it, undone.
  const toBase = (at: number) => {
    let base = at;
    for (let i = 0; i < 4; i++) base = at - shiftBefore(base);
    return base;
  };
  const editSteps: number[] = [];
  const pieces = stepPieces();

  for (const [step, op] of ops.entries()) {
    if (op.op === "restoreCut" || op.op === "adjustCut") {
      const atOnCurrent = mapFromBase(op.at);
      const { next, placed } = expandOneCutEdit(before, current, op, atOnCurrent, fps, media);
      const stepOps = timelineDiffToOps(current, next);
      expanded.push(...stepOps);
      edits.push(placed);
      editSteps.push(step);
      shifts.push({ baseAt: op.at, delta: placed.shift, step });
      current = next;
    } else {
      expanded.push(op);
      // Advance `current` for standard TimelineOps so later cut edits see the updated timeline.
      if (op.op !== "splitJoin" && op.op !== "duckUnderSpeech") {
        const moves = (op.op === "rippleDelete" || op.op === "rippleInsertGap") && rippleMovesMainTrack(current, op.trackIds);
        if (moves && op.op === "rippleDelete" && op.end > op.start) shifts.push({ baseAt: toBase(op.start), delta: op.start - op.end, step });
        if (moves && op.op === "rippleInsertGap" && op.duration) shifts.push({ baseAt: toBase(op.at), delta: op.duration, step });
        current = pieces.apply(current, [op]);
      } else if (op.op === "splitJoin") {
        // Written out after these steps, and refused there in its own words. A later cut edit moves the sound it lays too.
        try { current = applyOps(current, splitJoinOps(current, media ?? [], fps, [splitJoinTarget(op)], pieces.cutFrom).ops); } catch { /* `expandSplitJoins` says why */ }
      }
    }
  }
  // A step above can name a piece one before it made, which has that id nowhere else: it is given it, and all are worked out again.
  const named = pieces.named(ops, expanded);
  if (named) return expandCutEdits(before, media, fps, named);
  // Adjust each edit's reported range for shifts introduced by *later* ops that occurred earlier on the timeline.
  for (let i = 0; i < edits.length; i++) {
    let laterShift = 0;
    for (const s of shifts) {
      if (s.step > editSteps[i]! && s.baseAt < edits[i]!.requestedAt - 1e-4) laterShift += s.delta;
    }
    if (Math.abs(laterShift) > 1e-9) {
      edits[i] = {
        ...edits[i]!,
        at: edits[i]!.at + laterShift,
        range: { start: edits[i]!.range.start + laterShift, end: edits[i]!.range.end + laterShift },
      };
    }
  }
  return { ops: expanded, edits };
}
