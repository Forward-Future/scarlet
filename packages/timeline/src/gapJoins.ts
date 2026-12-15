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

/** Closer than this, in seconds, is the same moment. */
const SAME = 1e-6;

/** What a save lays in a gap moves with it, by the few milliseconds the gap did. So does a ripple asked for at its edge. */
function withGap(op: TimelineOp, moved: readonly Moved[]): TimelineOp {
  const holds = (t: unknown, edge = false) => typeof t !== "number" ? undefined
    : moved.find(m => t > m.from - SAME && (edge ? t < m.to + SAME : t < m.to - SAME));
  if (op.op === "addClip") {
    const clip = op.clip as { timelineIn?: number; timelineOut?: number; sourceIn?: number; sourceOut?: number; speed?: number };
    const start = clip.timelineIn, end = clip.timelineOut ?? (start ?? NaN) + ((clip.sourceOut ?? NaN) - (clip.sourceIn ?? NaN)) / (clip.speed ?? 1);
    // Sound laid a frame ahead of its picture, for a crossfade, belongs to the gap too: most of it plays there.
    const gap = start === undefined ? undefined : moved.find(m => Math.min(end, m.to) - Math.max(start, m.from) > (end - start) / 2);
    return gap ? { ...op, clip: { ...op.clip, timelineIn: start! + gap.by, ...(clip.timelineOut !== undefined && { timelineOut: clip.timelineOut + gap.by }) } } as TimelineOp : op;
  }
  if (op.op === "updateClip") {
    const patch = op.patch as { timelineIn?: number; timelineOut?: number }, gap = holds(patch.timelineIn);
    return gap ? { ...op, patch: { ...patch, timelineIn: patch.timelineIn! + gap.by, ...(patch.timelineOut !== undefined && { timelineOut: patch.timelineOut + gap.by }) } } as TimelineOp : op;
  }
  if (op.op === "moveClip") return { ...op, timelineIn: op.timelineIn + (holds(op.timelineIn)?.by ?? 0) };
  if (op.op === "rippleInsertGap") return { ...op, at: op.at + (holds(op.at, true)?.by ?? 0) };
  if (op.op === "rippleDelete") return { ...op, start: op.start + (holds(op.start, true)?.by ?? 0), end: op.end + (holds(op.end, true)?.by ?? 0) };
  return op;
}

/** Where the gaps moved so far are once a later ripple, as asked, has moved what plays after it. */
function afterRipple(moved: readonly Moved[], op: TimelineOp): Moved[] {
  if (op.op === "rippleInsertGap") {
    return moved.map(m => op.at < m.from + SAME ? { ...m, from: m.from + op.duration, to: m.to + op.duration } : op.at < m.to - SAME ? { ...m, to: m.to + op.duration } : m);
  }
  if (op.op === "rippleDelete") {
    const left = (t: number) => t <= op.start ? t : Math.max(op.start, t - (op.end - op.start));
    return moved.map(m => ({ ...m, from: left(m.from), to: left(m.to) })).filter(m => m.to - m.from > SAME);
  }
  return [...moved];
}

/**
 * A save's ops with each gap asked for a few frames or less from a cut in the main picture opened on that cut, and what the
 * save lays in it moved along. Opened where it was asked, the gap leaves what lay between as a clip of its own, on the
 * wrong side of what goes in: a run moved the sponsor's segue to 5:14.25, 3 ms past a cut, and one frame of the take
 * after it played before it (2026-12-15). One in seven of the section moves in the test libraries had left such a piece.
 * A save can open several gaps, or take out the place a line came from, before it lays anything in them.
 * `opened` hears of each. An op that can't be laid leaves the ops as they came, for the save to report, and so does a
 * ripple of some tracks only once a gap has moved: it leaves the gap in two places.
 */
export function gapsOnCuts(ops: TimelineOp[], base: Timeline, fps: number, opened?: (asked: number, at: number) => void): TimelineOp[] {
  if (!ops.some(opensGap)) return ops;
  const tl = structuredClone(base), heard: [number, number][] = [];
  let moved: Moved[] = [];
  const last = ops.findLastIndex(opensGap);
  const placed: TimelineOp[] = [];
  try {
    for (const [i, asked] of ops.entries()) {
      let op = moved.length ? withGap(asked, moved) : asked;
      if (moved.length && (asked.op === "rippleDelete" || asked.op === "rippleInsertGap")) {
        if (asked.trackIds) return ops;
        moved = afterRipple(moved, asked);
      }
      if (opensGap(op) && opensGap(asked)) {
        const cut = meetingNear(tl, op.at, fps);
        // A gap within a millisecond of a cut opens on it as it is.
        if (cut !== undefined && Math.abs(cut - op.at) > 1e-3) op = { ...op, at: cut };
        if (op.at !== asked.at) {
          moved.push({ from: asked.at, to: asked.at + asked.duration, by: op.at - asked.at });
          heard.push([asked.at, op.at]);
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
