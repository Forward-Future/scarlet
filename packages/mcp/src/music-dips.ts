import {
  applyOps,
  clampRange,
  clipEnd,
  dipKeyframes,
  dipStretches,
  expandCutEdits,
  findClipLocation,
  mergeRanges,
  stepPieces,
  type DipShape,
  type MediaClip,
  type Project,
  type ProposeOp,
  type Timeline,
  type TimelineOp,
  type TimeRange,
} from "@scarlet/timeline";
import { round3 } from "./analysis.js";

/** The dip the shipped music skill describes, for each field a duckUnderSpeech step leaves out. The step's own fields win. */
export const DIP_DEFAULTS = { depthDb: -18, fadeDown: 0.3, fadeUp: 0.8, minGap: 2 } as const;

type Duck = Extract<ProposeOp, { op: "duckUnderSpeech" }>;
type CutEdit = Extract<ProposeOp, { op: "restoreCut" | "adjustCut" }>;
const isCutEdit = (step: ProposeOp): step is CutEdit => step.op === "restoreCut" || step.op === "adjustCut";
/** Timeline seconds where someone speaks on the timeline given, on any recording but the ones named. */
export type SpeechOn = (timeline: Timeline, except: ReadonlySet<string>) => Promise<TimeRange[]>;

/** What one duckUnderSpeech step placed, for the model: each dip where the clip plays, and the speech still over it at its level. */
export interface DipReport {
  clipId: string;
  under: "speech" | "ranges";
  depthDb: number;
  dips: TimeRange[];
  moreDips?: number;
  speechNotUnder?: TimeRange[];
  moreSpeechNotUnder?: number;
}

/** The updateClip that sets a clip's volumeKeyframes to these dips. They take the place of its earlier keyframes. */
const dipOp = (clip: MediaClip, dips: readonly TimeRange[], shape: DipShape): TimelineOp =>
  ({ op: "updateClip", clipId: clip.id, patch: { volumeKeyframes: dipKeyframes(clip, dips, shape).keys } });

/**
 * The dips one duckUnderSpeech step asks for, on the timeline the steps before it leave. Speech closer than `minGap`
 * shares a dip, so the level comes back up only in longer pauses. `rest` is the clip's other pieces, where those steps
 * divided it.
 */
function dipStep(on: Timeline, step: Duck, words: readonly TimeRange[], rest: readonly MediaClip[]): { clip: MediaClip; dips: TimeRange[]; shape: DipShape; report: DipReport } {
  const found = findClipLocation(on, step.clipId);
  if (!found || found.clip.kind !== "media") throw new Error(`duckUnderSpeech: no media clip ${step.clipId} on the timeline.`);
  const clip = found.clip;
  const shape = { depth: step.depthDb ?? DIP_DEFAULTS.depthDb, down: step.fadeDown ?? DIP_DEFAULTS.fadeDown, up: step.fadeUp ?? DIP_DEFAULTS.fadeUp };
  const gap = step.minGap ?? DIP_DEFAULTS.minGap;
  const ranges = step.ranges?.map(([start, end]) => {
    if (!(end! > start!)) throw new Error(`duckUnderSpeech ${step.clipId}: each range must be [start, end] with end after start.`);
    return { start: start!, end: end! };
  });
  if (!ranges && !words.length) throw new Error(`duckUnderSpeech ${step.clipId}: no transcribed speech plays on the other clips; give ranges to dip under.`);
  const speech = [...words].sort((a, b) => a.start - b.start).reduce<TimeRange[]>((runs, w) => {
    const last = runs.at(-1);
    if (last && w.start - last.end < gap) last.end = Math.max(last.end, w.end);
    else runs.push({ start: w.start, end: w.end });
    return runs;
  }, []);
  const dips = dipStretches(ranges ?? speech, shape);
  const plays = mergeRanges([clip, ...rest].map(c => ({ start: c.timelineIn, end: clipEnd(c) })), 1e-6);
  const over = (stretches: readonly TimeRange[]) => plays.flatMap(p => stretches.map(s => clampRange(s, p.start, p.end)).filter(s => s.end - s.start > 1e-6));
  const placed = over(dips);
  // Speech over the clip with no dip under it: evidence for the model, which decides what to do about it.
  const open = over(speech).flatMap(s => {
    let parts = [s];
    for (const d of placed) parts = parts.flatMap(p => d.end <= p.start || d.start >= p.end ? [p]
      : [{ start: p.start, end: d.start }, { start: d.end, end: p.end }].filter(q => q.end - q.start > 0.05));
    return parts;
  });
  const at = (r: TimeRange) => ({ start: round3(r.start), end: round3(r.end) });
  return {
    clip, dips, shape,
    report: { clipId: clip.id, under: ranges ? "ranges" : "speech", depthDb: shape.depth, dips: placed.slice(0, 40).map(at),
      ...(placed.length > 40 && { moreDips: placed.length - 40 }),
      ...(open.length && { speechNotUnder: open.slice(0, 20).map(at), ...(open.length > 20 && { moreSpeechNotUnder: open.length - 20 }) }) },
  };
}

/**
 * Where a dip on the timeline `steps` leave goes on the one they were made on, for a clip on this track. A fade with a
 * join in it is put on the side that has most of it, so the level hardly jumps at the join.
 */
function beforeSteps({ start, end }: TimeRange, steps: readonly TimelineOp[], trackId: string, { down, up }: DipShape): TimeRange {
  for (const op of steps.toReversed()) {
    if ((op.op !== "rippleDelete" && op.op !== "rippleInsertGap") || (op.trackIds && !op.trackIds.includes(trackId))) continue;
    const [at, by] = op.op === "rippleDelete" ? [op.start, op.end - op.start] : [op.at, -op.duration];
    start = start - down / 2 >= at ? Math.max(at, start + by) : Math.min(at, start);
    if (end + up / 2 > at) end = Math.max(at, Math.max(at, end) + by);
  }
  return { start, end };
}

/**
 * What the removals and gaps among these steps cut from a clip: the pieces' ids, and the steps its dips go in ahead of so
 * that every piece gets its share. That is the first to divide the clip, and again the first after any step that moved or
 * set the clip itself. `open` where such a step came last, so the clip is still to be dipped where it is now. A clip that
 * footage put back since made one with it, as `joined` has it, counts as the clip itself.
 */
function cutUp(steps: readonly TimelineOp[], made: ReturnType<typeof stepPieces>["made"], clipId: string, joined: ReadonlyMap<string, string>): { ids: Set<string>; first: TimelineOp[]; open: boolean } {
  const ids = new Set<string>(), itself = new Set([clipId]);
  for (const id of itself) for (const [gone, into] of joined) if (into === id) itself.add(gone);
  let first: TimelineOp[] = [], open = true;
  for (const step of steps) {
    if ("clipId" in step && step.clipId === clipId) {
      open = true;
      // Split or taken off, it isn't the clip those pieces were cut from any more.
      if (step.op === "splitClip" || step.op === "removeClip") { ids.clear(); first = []; }
      continue;
    }
    for (const { by, split } of made) {
      if (by !== step || (!itself.has(split.clipId) && !ids.has(split.clipId))) continue;
      ids.add(split.newClipId);
      if (open && itself.has(split.clipId)) { first.push(step); open = false; }
    }
  }
  return { ids, first, open };
}

/**
 * A proposal's steps with each duckUnderSpeech made into the updateClip it stands for, placed on the timeline the steps
 * before it leave, so music added in the same proposal can be dipped. Where a removal or a gap among them divided the
 * music, only its first piece keeps the id the step names, so the dips go in ahead of that removal and each piece takes
 * its share along. The stored change holds only timeline ops. A cut put back or moved is laid here and written out later,
 * so that step stays as it is.
 */
export async function expandDips(steps: ProposeOp[], before: Timeline, speechOn: SpeechOn, getProject: () => Promise<{ project: Project }>): Promise<{ ops: TimelineOp[]; dips: DipReport[] }> {
  if (!steps.some(s => s.op === "duckUnderSpeech")) return { ops: steps as TimelineOp[], dips: [] };
  const ops: TimelineOp[] = [], dips: DipReport[] = [], pieces = stepPieces(), joined = new Map<string, string>();
  const cutEdits = async (base: Timeline, these: readonly ProposeOp[]) => {
    if (!these.some(isCutEdit)) return { ops: these, edits: [] };
    const { media, settings: { fps } } = (await getProject()).project;
    return expandCutEdits(base, media, fps, these);
  };
  let on = before;
  for (const step of steps) {
    let op: TimelineOp;
    if (step.op === "duckUnderSpeech") {
      const found = findClipLocation(on, step.clipId);
      const own = new Set(found?.clip.kind === "media" ? [found.clip.mediaId] : []);
      // A song's own lyrics aren't the speech it dips under. With ranges, the speech is still read for what plays over it at full level.
      const words = await speechOn(on, own);
      const { ids, first, open } = cutUp(ops, pieces.made, step.clipId, joined);
      const rest = on.tracks.flatMap(t => t.clips.filter((c): c is MediaClip => c.kind === "media" && ids.has(c.id)));
      const { clip, dips: placed, shape, report } = dipStep(on, step, words, rest);
      dips.push(report);
      op = dipOp(clip, placed, shape);
      // Dips an earlier save gave a piece are replaced too, as they are where the cut comes after the dip.
      if (rest.some(c => c.volumeKeyframes?.length || dipKeyframes(c, placed, shape).dips.length)) {
        for (const cut of first) {
          const at = ops.indexOf(cut), since = ops.slice(at);
          if (since.some(isCutEdit)) throw new Error(`duckUnderSpeech ${step.clipId}: this save cuts the clip and then puts back or moves a cut. Dip it in a save after this one.`);
          const until = (await cutEdits(before, ops.slice(0, at))).ops.filter(o => o.op !== "splitJoin") as TimelineOp[];
          const was = findClipLocation(applyOps(before, until), step.clipId)!;
          ops.splice(at, 0, dipOp(was.clip as MediaClip, placed.map(d => beforeSteps(d, since, was.track.id, shape)), shape));
        }
        // The first piece has its share too, unless a step has moved or set it since.
        if (!open) continue;
      }
    } else op = step as TimelineOp;
    ops.push(op);
    // A splitJoin step is expanded later, where it falls among the others; it moves no clip in time.
    if (step.op === "splitJoin") continue;
    if (isCutEdit(step)) {
      // Its time is one on the timeline before them all.
      const { on: at } = (await cutEdits(before, ops)).edits.at(-1)!, was = on;
      on = pieces.apply(on, (await cutEdits(on, [{ ...step, at }])).ops as TimelineOp[]);
      // Footage back at a join makes the two clips beside it one, by the first one's id.
      const left = new Set(on.tracks.flatMap(t => t.clips.map(c => c.id)));
      for (const { clips } of was.tracks) for (const [i, { id }] of clips.entries()) if (i && !left.has(id)) joined.set(id, clips[i - 1]!.id);
    } else on = pieces.apply(on, [op]);
  }
  return { ops, dips };
}
