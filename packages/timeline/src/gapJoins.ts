import { cutSliverLimit } from "./cutJoins.js";
import { applyOpInPlace, type TimelineOp } from "./ops.js";
import { TOUCHING_SECONDS } from "./joinCrossfade.js";
import { clipEnd, mainFootage } from "./time.js";
import type { Timeline } from "./timelineSchema.js";

type GapOp = Extract<TimelineOp, { op: "rippleInsertGap" }>;
/** A gap opened somewhere other than where it was asked for, and the stretch it was asked to be. */
type Moved = { from: number; to: number; by: number };

const opensGap = (op: TimelineOp): op is GapOp => op.op === "rippleInsertGap" && !op.trackIds && op.duration > 0;

/**
 * Where two clips of the main picture meet nearest `at`: a few frames off at a cut, under a frame where the recording
 * plays on across a split, since opening the gap there could take the end off a word.
 */
function meetingNear(tl: Timeline, at: number, fps: number): number | undefined {
  const clips = [...mainFootage(tl)?.clips ?? []].sort((a, b) => a.timelineIn - b.timelineIn);
  let nearest: number | undefined;
  for (let i = 1; i < clips.length; i++) {
    const a = clips[i - 1]!, b = clips[i]!, away = Math.abs(b.timelineIn - at);
    if (Math.abs(clipEnd(a) - b.timelineIn) > TOUCHING_SECONDS) continue;
    const playsOn = a.kind === "media" && b.kind === "media" && a.mediaId === b.mediaId && Math.abs(b.sourceIn - a.sourceOut) < 0.01;
    if (playsOn ? away >= 1 / fps - 1e-4 : away > cutSliverLimit(fps)) continue;
    if (nearest === undefined || away < Math.abs(nearest - at)) nearest = b.timelineIn;
  }
  return nearest;
}

/** What a save lays in a gap moves with it, by the few milliseconds the gap did. */
function withGap(op: TimelineOp, moved: readonly Moved[]): TimelineOp {
  for (const { from, to, by } of moved) {
    const inside = (t: unknown, end = t): t is number => typeof t === "number" && typeof end === "number" && end > from + 1e-6 && t < to - 1e-6;
    const starts = (t: unknown): t is number => typeof t === "number" && t > from - 1e-6 && t < to - 1e-6;
    if (op.op === "addClip") {
      const clip = op.clip as { timelineIn?: number; timelineOut?: number; sourceIn?: number; sourceOut?: number; speed?: number };
      const end = clip.timelineOut ?? (clip.timelineIn ?? NaN) + ((clip.sourceOut ?? NaN) - (clip.sourceIn ?? NaN)) / (clip.speed ?? 1);
      // Sound laid a frame ahead of its picture, for a crossfade, belongs to the gap too: most of it plays there.
      if (inside(clip.timelineIn, end) && Math.min(end, to) - Math.max(clip.timelineIn!, from) > (end - clip.timelineIn!) / 2) {
        op = { ...op, clip: { ...op.clip, timelineIn: clip.timelineIn! + by, ...(clip.timelineOut !== undefined && { timelineOut: clip.timelineOut + by }) } } as TimelineOp;
      }
    } else if (op.op === "updateClip" && starts((op.patch as { timelineIn?: number }).timelineIn)) {
      const patch = op.patch as { timelineIn: number; timelineOut?: number };
      op = { ...op, patch: { ...patch, timelineIn: patch.timelineIn + by, ...(patch.timelineOut !== undefined && { timelineOut: patch.timelineOut + by }) } } as TimelineOp;
    } else if (op.op === "moveClip" && starts(op.timelineIn)) op = { ...op, timelineIn: op.timelineIn + by };
  }
  return op;
}

/**
 * A save's ops with each gap asked for a few frames or less from a cut in the main picture opened on that cut, and what the
 * save lays in it moved along. Opened where it was asked, the gap leaves what lay between as a clip of its own, on the
 * wrong side of what goes in: a run moved the sponsor's segue to 5:14.25, 3 ms past a cut, and one frame of the take
 * after it played before it (2026-12-15). One in seven of the section moves in the test libraries had left such a piece.
 * `opened` hears of each. An op that can't be laid leaves the ops as they came, for the save to report.
 */
export function gapsOnCuts(ops: TimelineOp[], base: Timeline, fps: number, opened?: (asked: number, at: number) => void): TimelineOp[] {
  if (!ops.some(opensGap)) return ops;
  const tl = structuredClone(base), moved: Moved[] = [], heard: [number, number][] = [];
  const last = ops.findLastIndex(opensGap);
  const placed: TimelineOp[] = [];
  try {
    for (const [i, asked] of ops.entries()) {
      let op = withGap(asked, moved);
      if (op.op === "rippleDelete" || op.op === "rippleInsertGap") moved.length = 0;
      if (opensGap(op)) {
        const cut = meetingNear(tl, op.at, fps);
        // A gap within a millisecond of a cut opens on it as it is.
        if (cut !== undefined && Math.abs(cut - op.at) > 1e-3) {
          moved.push({ from: op.at, to: op.at + op.duration, by: cut - op.at });
          heard.push([op.at, cut]);
          op = { ...op, at: cut };
        }
      }
      placed.push(op);
      if (i < last) applyOpInPlace(tl, op);
    }
  } catch { return ops; }
  if (!heard.length) return ops;
  for (const [from, to] of heard) opened?.(from, to);
  return placed;
}
