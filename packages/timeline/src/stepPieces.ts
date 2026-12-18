import { isBlankCaption } from "./captions.js";
import { newId } from "./ids.js";
import { replayOnCopy, trimTail, type ProposedOp, type TimelineOp } from "./ops.js";
import { WritableTimeline, type Timeline } from "./timelineSchema.js";

type SplitStep = Extract<TimelineOp, { op: "splitClip" }>;

/**
 * The pieces a save's steps divide clips into, for steps worked out here on the timeline those leave. A removal, a gap
 * or a split that names no new clip gives the later piece another id every time it is applied, so a step written for that
 * piece would name a clip that isn't there once the save is. `named` writes the id into the steps.
 */
export function stepPieces() {
  const made: Array<{ by: TimelineOp; split: SplitStep & { newClipId: string } }> = [];
  const cutFrom = new Map<string, string>();
  return {
    /** Each piece a step made without naming it, in order: the step, and the split that makes the piece by name. */
    made: made as ReadonlyArray<(typeof made)[number]>,
    /** The clip each piece was cut from. */
    cutFrom: cutFrom as ReadonlyMap<string, string>,
    /** What `applyOps` gives, noting each piece `ops` make on the way. */
    apply(timeline: Timeline, ops: TimelineOp[]): Timeline {
      for (const op of ops) if (op.op === "splitClip" && op.newClipId) cutFrom.set(op.newClipId, op.clipId);
      return WritableTimeline.parse(replayOnCopy(timeline, ops, (clip, by) => {
        const newClipId = newId("clip");
        // A caption with nothing to read before a removal goes with it: split where the removal ends, it still does.
        const at = by.op !== "rippleDelete" ? (by as { at: number }).at : isBlankCaption(trimTail(clip, by.start)) ? by.end : by.start;
        made.push({ by, split: { op: "splitClip", clipId: clip.id, at, newClipId } });
        cutFrom.set(newClipId, clip.id);
        return newClipId;
      }));
    },
    /**
     * `ops` with a split before the one that made it for each piece `written`, the steps worked out from them, names.
     * Nothing where they name none, so every other save is kept as it was written.
     */
    named(ops: readonly ProposedOp[], written: readonly ProposedOp[]): ProposedOp[] | undefined {
      // The sound a J or L cut puts beside a piece is named after it (`splitJoinOps`).
      const names = new Set(written.flatMap(op => "clipId" in op ? [op.clipId, op.clipId.replace(/_audio_*$/, "")] : []));
      // A piece cut from another needs that one's id first.
      for (const { split } of made.toReversed()) if (names.has(split.newClipId)) names.add(split.clipId);
      const splits = made.filter(({ split }) => names.has(split.newClipId));
      if (!splits.length) return;
      return ops.flatMap(op => {
        const own = splits.flatMap(({ by, split }) => by === op ? [split] : []);
        return op.op === "splitClip" && own.length ? own : [...own, op];
      });
    },
  };
}
