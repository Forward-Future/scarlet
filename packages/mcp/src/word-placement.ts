import {
  applyOps,
  clipEnd,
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
import { SETTLED_MARGIN, type DialoguePlanSources } from "./dialogue-cut-resolve.js";
import { timelineWords } from "./timeline-perception.js";

type WordSources = Pick<DialoguePlanSources, "words" | "sameWordsAsRead">;
type Placeable = Extract<ProposedOp, { op: "addClip" | "moveClip" }>;
/** A clip placed on a word: which, and how long after it. */
export interface PlacedOnWord { clipId: string; mediaId: string; word: TranscriptWord; offset: number }

const byWord = (op: ProposedOp): op is Placeable & { atWord: AtWord } => (op.op === "addClip" || op.op === "moveClip") && !!op.atWord;
const cutEdit = (op: ProposedOp) => op.op === "restoreCut" || op.op === "adjustCut";
/** Every time `word` is heard on `tl`. One word at a time, so a repeat of it nearby isn't read as the same one. */
const plays = (tl: Timeline, mediaId: string, word: TranscriptWord) => timelineWords(tl, new Map([[mediaId, [word]]])).map(w => w.start);
const nearest = (times: readonly number[], to: number) => times.length ? times.reduce((best, t) => Math.abs(t - to) < Math.abs(best - to) ? t : best) : undefined;

/**
 * Each recording's words as the numbers given name them, or null where it has no transcript. Read as a cut by word reads
 * them (`resolveWordCut`): refused when the list has gained words since the model read it, with times final past the last
 * word named. It never starts a transcription.
 */
async function wordsNamed(refs: readonly AtWord[], sources: WordSources) {
  const lists = new Map<string, readonly TranscriptWord[] | null>();
  for (const mediaId of new Set(refs.map(r => r.mediaId))) {
    const named = refs.filter(r => r.mediaId === mediaId).map(r => r.word);
    const read = async (through?: number) => {
      const words = await sources.words(mediaId, through, false);
      if (words) for (const word of named) sources.sameWordsAsRead?.(mediaId, words, word, word);
      return words;
    };
    const words = await read();
    const ends = named.flatMap(i => words?.[i] ? [words[i].end] : []);
    lists.set(mediaId, ends.length ? await read(Math.max(...ends) + SETTLED_MARGIN) : words);
  }
  return lists;
}

/**
 * A proposal's steps with each clip placed by a transcript word (`atWord`) put at the time that word is heard, on the
 * timeline the steps before it leave. The stored change holds only the time. One edit's cards went where its plan had
 * them, and after the cuts three came up to ten seconds before their words and left as they were said, with the words
 * around each card in the save's result (2026-12-17). A word the edit doesn't play has no time, so it is refused, every
 * such word at once. The steps after it build on where it went, so the save waits for all of them.
 */
export async function placeOnWords(steps: ProposedOp[], before: Timeline, { fps, media, sources }: {
  fps: number; media: readonly MediaAsset[]; sources: WordSources;
}): Promise<{ ops: ProposedOp[]; placed: PlacedOnWord[] }> {
  const refs = steps.filter(byWord).map(step => step.atWord);
  if (!refs.length) return { ops: steps, placed: [] };
  const lists = await wordsNamed(refs, sources);
  const ops: ProposedOp[] = [], placed: PlacedOnWord[] = [], missing: string[] = [];
  let on = before, laid = 0;
  for (const [i, step] of steps.entries()) {
    if (!byWord(step)) { ops.push(step); continue; }
    // Splits and dips are expanded later and move no clip. A cut put back or moved is named by its place on the base, so
    // the steps up to one are laid from there.
    const lay = (from: number) => ops.slice(from).filter(op => op.op !== "splitJoin" && op.op !== "duckUnderSpeech");
    on = ops.slice(laid).some(cutEdit)
      ? applyOps(before, expandCutEdits(before, media, fps, lay(0)).ops as TimelineOp[])
      : applyOps(on, lay(laid) as TimelineOp[]);
    laid = ops.length;

    const { atWord: { mediaId, word: index, offset = 0 }, ...op } = step;
    const words = lists.get(mediaId), word = words?.[index];
    const asked = op.op === "addClip" ? op.clip.timelineIn : op.timelineIn;
    const start = word && nearest(plays(on, mediaId, word), asked - offset);
    if (!word || start === undefined) {
      missing.push(`ops[${i}] ${word ? `“${word.text.trim()}” (#${index} of ${mediaId}) isn't heard there: it is cut, or the clip that says it is silent`
        : words ? `${mediaId} has no transcript word #${index} (#0–#${words.length - 1})` : `${mediaId} has no transcript`}`);
      ops.push(op);
      continue;
    }
    const at = Math.max(0, snapToFrame(start + offset, fps));
    ops.push(op.op === "addClip" ? { ...op, clip: shiftClip(op.clip, at - asked) } : { ...op, timelineIn: at });
    placed.push({ clipId: op.op === "addClip" ? op.clip.id : op.clipId, mediaId, word, offset });
  }
  if (missing.length) throw new Error(`${missing.join("; ")}. Nothing was saved. timeline_transcript lists the words the edit plays with their indices.`);
  return { ops, placed };
}

/** Where each clip placed on a word starts in the finished edit, for the model, and where else its word is heard. */
export function atWordsReport(placed: readonly PlacedOnWord[], final: Timeline) {
  const clips = new Map(final.tracks.flatMap(t => t.clips.map(c => [c.id, c] as const)));
  return placed.flatMap(({ clipId, mediaId, word, offset }) => {
    const at = clips.get(clipId)?.timelineIn;
    if (at === undefined) return [];
    const times = plays(final, mediaId, word), on = nearest(times, at - offset);
    const alsoAt = times.filter(t => t !== on).map(round3);
    return [{ clipId, word: word.text.trim(), at: round3(at), ...(alsoAt.length && { alsoAt }) }];
  });
}

/** Edits with each that names its clips given the range those clips play over in the finished edit. */
export function clipRanges<Edit extends { range?: { start: number; end: number }; clipIds?: string[] }>(edits: readonly Edit[], final: Timeline) {
  const clips = new Map(final.tracks.flatMap(t => t.clips.map(c => [c.id, c] as const)));
  const wrong: string[] = [];
  const ranged = edits.map(({ clipIds, ...edit }, i) => {
    const named = clipIds?.flatMap(id => clips.get(id) ?? []) ?? [];
    const gone = clipIds?.filter(id => !clips.has(id)) ?? [];
    if (gone.length) wrong.push(`timelineEdits[${i}] names ${gone.join(", ")}, not in the edit once saved`);
    else if (!named.length && !edit.range) wrong.push(`timelineEdits[${i}] needs range or clipIds`);
    const range = named.length
      ? { start: round3(Math.min(...named.map(c => c.timelineIn))), end: round3(Math.max(...named.map(clipEnd))) }
      : edit.range!;
    return { ...edit, range };
  });
  if (wrong.length) throw new Error(`${wrong.join("; ")}. Nothing was saved.`);
  return ranged;
}
