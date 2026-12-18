import {
  applyOps,
  expandCutEdits,
  shiftClip,
  snapToFrame,
  type AtWord,
  type MediaAsset,
  type ProposedOp,
  type Timeline,
  type TimelineOp,
  type TranscriptWord,
} from "@scarlet/timeline";
import { round3 } from "./analysis.js";
import { timelineWords } from "./timeline-perception.js";

/** Where a clip placed by a word went, for the model: the word, its time, how far that is from the time given, and where else the word plays. */
export interface WordPlacement { clipId: string; word: string; at: number; movedBy?: number; alsoAt?: number[] }

type Placeable = Extract<ProposedOp, { op: "addClip" | "moveClip" }>;
const byWord = (op: ProposedOp): op is Placeable & { atWord: AtWord } => (op.op === "addClip" || op.op === "moveClip") && !!op.atWord;
/** Steps expanded later that move no clip in time. */
const keepsTimes = (op: ProposedOp) => op.op === "splitJoin" || op.op === "duckUnderSpeech";

/**
 * A proposal's steps with each clip placed by a transcript word (`atWord`) put at the time that word plays, on the
 * timeline the steps before it leave. The stored change holds only the time. One edit's cards went where its plan had
 * them, and after the cuts three came up to ten seconds before their words and left as they were said, with the words
 * around each card in the save's result (2026-12-17). A word that isn't in the edit has no time, so it is the one thing
 * refused, every such word at once.
 */
export async function placeOnWords(steps: ProposedOp[], before: Timeline, { fps, media, wordsOf }: {
  fps: number; media: readonly MediaAsset[]; wordsOf: (mediaId: string) => Promise<readonly TranscriptWord[] | null>;
}): Promise<{ ops: ProposedOp[]; placed: WordPlacement[] }> {
  if (!steps.some(byWord)) return { ops: steps, placed: [] };
  const ops: ProposedOp[] = [], placed: WordPlacement[] = [], missing: string[] = [];
  let on = before, since = 0;
  for (const [i, step] of steps.entries()) {
    if (!byWord(step)) { ops.push(step); continue; }
    // A cut put back or moved is named by its place on the base, so those before this step are worked out from there.
    const run = ops.slice(since).filter(op => !keepsTimes(op));
    on = ops.some(op => op.op === "restoreCut" || op.op === "adjustCut")
      ? applyOps(before, expandCutEdits(before, media, fps, ops.filter(op => !keepsTimes(op))).ops as TimelineOp[])
      : applyOps(on, run as TimelineOp[]);
    since = ops.length;

    const { atWord: { mediaId, word: index, offset = 0 }, ...op } = step;
    const word = (await wordsOf(mediaId))?.[index];
    const plays = word ? timelineWords(on, new Map([[mediaId, [word]]])).map(w => w.start) : [];
    const asked = op.op === "addClip" ? op.clip.timelineIn : op.timelineIn;
    const start = plays.length ? plays.reduce((best, t) => Math.abs(t - asked) < Math.abs(best - asked) ? t : best) : undefined;
    if (start === undefined) {
      missing.push(`ops[${i}] ${word ? `“${word.text.trim()}” (#${index} of ${mediaId}) isn't in the edit there` : `${mediaId} has no transcript word #${index}`}`);
      ops.push(op);
      continue;
    }
    const at = Math.max(0, snapToFrame(start + offset, fps));
    ops.push(op.op === "addClip" ? { ...op, clip: shiftClip(op.clip, at - asked) } : { ...op, timelineIn: at });
    const alsoAt = plays.filter(t => t !== start).map(round3);
    placed.push({ clipId: op.op === "addClip" ? op.clip.id : op.clipId, word: word!.text.trim(), at: round3(at),
      ...(Math.abs(at - asked) >= 0.5 / fps && { movedBy: round3(at - asked) }), ...(alsoAt.length && { alsoAt }) });
  }
  if (missing.length) throw new Error(`${missing.join("; ")}. Nothing was saved. timeline_transcript lists the words the edit plays with their indices.`);
  return { ops, placed };
}

/** The edits' ranges with each that starts where a clip was asked for moved with that clip, so its row covers it as it plays. */
export function rangesOnWords<Edit extends { range: { start: number; end: number } }>(edits: Edit[], placed: readonly WordPlacement[], fps: number): Edit[] {
  return edits.map(edit => {
    const moved = placed.find(p => p.movedBy && Math.abs(edit.range.start - (p.at - p.movedBy)) <= 1 / fps);
    return moved ? { ...edit, range: { start: round3(edit.range.start + moved.movedBy!), end: round3(edit.range.end + moved.movedBy!) } } : edit;
  });
}
