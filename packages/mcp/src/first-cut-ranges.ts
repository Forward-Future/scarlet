import { timelineFromKeepRanges, type MediaAsset } from "@scarlet/timeline";
import { round3 } from "./analysis.js";
import { DEFAULT_PACE, dialogueAudioStream } from "./dialogue-join.js";
import { NoPauseToTrim, planDialogueCuts, SETTLED_MARGIN, type DialoguePlanSources } from "./dialogue-plan.js";
import { measureQuietKeptWords } from "./quiet-kept-word.js";

/**
 * Keeps placed in seconds that don't play what they ask, all of them at once, with where each was placed. Thrown after
 * every handle is placed, so the caller can measure the assembled edit's edges too and send the model one list.
 */
export class KeepsNeedRevision extends Error {
  constructor(readonly issues: string[], readonly ranges: Array<{ start: number; end: number; label?: string }>,
    /** Whether the ranges make a timeline: each starts before it ends, inside the recording. */
    readonly buildable: boolean, readonly advice = "",
    /** Edges nothing placed (`3.end`), standing at their word's own time so the rest can be measured. What they play says nothing. */
    readonly unplaced: ReadonlySet<string> = new Set()) {
    super(["First cut needs revision:", ...issues, ...(advice ? [advice] : [])].join("\n"));
  }
}

export interface FirstCutKeep {
  start?: number;
  end?: number;
  fromWord?: number;
  toWord?: number;
  label?: string;
}

/** Place the missing source handles. The same recording can occur more than once, in any playback order. */
/** `leave` is the pause, word to word, that two adjacent keeps play; it defaults to the pace's room tone either side. */
export async function firstCutRanges(keep: FirstCutKeep[], projectId: string, audio: MediaAsset, sources: DialoguePlanSources, leave?: number) {
  const pause = leave ?? (sources.pace ?? DEFAULT_PACE).after + (sources.pace ?? DEFAULT_PACE).before;
  const rows = keep.map(r => ({ ...r }));
  const indexed = rows.some(r => r.fromWord !== undefined || r.toWord !== undefined);
  const evidence: string[] = [];
  const ranges = () => rows.map(r => ({ start: r.start!, end: r.end!, label: r.label }));
  if (!indexed) return { ranges: ranges(), evidence };

  const duration = audio.duration;
  if (!duration || audio.kind === "image" || audio.hasAudio === false || (dialogueAudioStream(audio) ?? 0) !== 0)
    throw new Error(`Indexed keeps need a timed recording with dialogue on its first audio stream. Give source seconds for ${audio.id}.`);
  const ref = await sources.words(audio.id);
  if (!ref?.length) throw new Error(`No transcript words for ${audio.id}. Use source seconds.`);
  sources.sameWordsAsRead?.(audio.id, ref);
  let furthest = 0;
  // One end in seconds and the other by its word says which words play: those whose middles lie between the two.
  for (const [i, r] of rows.entries()) {
    if (r.fromWord === undefined && r.toWord !== undefined) {
      const first = ref.findIndex(w => (w.start + w.end) / 2 >= r.start!);
      if (first < 0 || first > r.toWord) throw new Error(`keep[${i}] starts at ${round3(r.start!)} s, after word #${r.toWord} of ${audio.id} is said.`);
      r.fromWord = first;
    } else if (r.toWord === undefined && r.fromWord !== undefined) {
      const last = ref.findLastIndex(w => (w.start + w.end) / 2 < r.end!);
      if (last < r.fromWord) throw new Error(`keep[${i}] ends at ${round3(r.end!)} s, before word #${r.fromWord} of ${audio.id} is said.`);
      r.toWord = last;
    } else continue;
    evidence.push(`keep[${i}] plays #${r.fromWord}–#${r.toWord}.`);
  }
  for (const [i, r] of rows.entries()) {
    if (r.fromWord === undefined) continue;
    if (r.toWord! < r.fromWord || r.toWord! >= ref.length)
      throw new Error(`keep[${i}] needs an inclusive word range in ${audio.id}, #0–#${ref.length - 1}.`);
    sources.sameWordsAsRead?.(audio.id, ref, r.fromWord, r.toWord);
    furthest = Math.max(furthest, r.toWord!);
  }
  const words = await sources.words(audio.id, (ref[furthest + 1] ?? ref[furthest]!).end + SETTLED_MARGIN);
  if (!words || words.length !== ref.length) throw new Error(`The transcript of ${audio.id} changed. Read transcript_get and resubmit the word ranges.`);
  sources.sameWordsAsRead?.(audio.id, words);
  const midpoint = words.map(w => (w.start + w.end) / 2);
  const source = timelineFromKeepRanges(projectId, audio.id, [{ start: 0, end: duration }]);
  // Assembly clips meet at their source edges. Even optional clip fades stay inside each kept range.
  const assemblySources = { ...sources, crossfadeFrames: 0 };
  const issues: string[] = [];
  // One boundary between successive pieces, with a one-sided boundary at the head and tail.
  for (let i = 0; i <= rows.length; i++) {
    const left = rows[i - 1], right = rows[i];
    const handles = [left && left.end === undefined && `keep[${i - 1}].end`, right && right.start === undefined && `keep[${i}].start`].filter(Boolean).join(" and ");
    const l = left ? left.toWord : -1, h = right ? right.fromWord : words.length;
    if (l === undefined || h === undefined || h <= l) {
      if (handles) issues.push(`${handles}: give exact source seconds where the order repeats, moves backward, or meets a seconds-only piece.`);
      continue;
    }
    if (!handles) continue;
    const set = (end: number, start: number, why?: string) => {
      if (left) left.end ??= end;
      if (right) right.start ??= start;
      if (left && right && left.end! > right.start!)
        issues.push(`${handles}: the measured placement and supplied source handle overlap. Inspect the pause and give both handles in seconds.`);
      if (why) evidence.push(`${handles}: ${why}`);
    };
    if (l === -1 && h === 0) { set(0, 0); continue; }
    if (h === words.length && l === h - 1) { set(duration, duration); continue; }

    const adjacent = h === l + 1;
    const kind: "pause" | "retake" = adjacent ? "pause" : "retake";
    // When the pause already fits, keep the recording playing continuously across the two pieces.
    const continuous = (reason: string) => {
      const split = left?.end ?? right?.start ?? (midpoint[l]! + midpoint[h]!) / 2;
      set(split, split, reason);
    };
    // Two kept pieces that follow one another: the pause between them comes down to `leave`.
    const cut = { mediaId: audio.id, ...(adjacent ? { afterWord: l, leave: pause } : { fromWord: l + 1, toWord: h - 1 }),
      kind, decision: "cut" as const, reason: "Place the edges of the selected words." };
    try {
      const plan = await planDialogueCuts({ tl: source, cuts: [cut], only: kind, localPauses: false,
        repeatHint: "Revise the kept word indices to keep one occurrence. If both belong, inspect the source and supply these handles in exact source seconds." }, assemblySources);
      if (plan.outcome === "ready") {
        if (plan.decisions.length !== 1) {
          issues.push(`${handles}: placement produced additional or missing removals. Inspect the source and supply exact seconds for these handles.`);
          continue;
        }
        const decision = plan.decisions[0]!;
        const note = plan.removals[0]?.notes?.join(" ");
        if (decision.review || note) {
          issues.push(`${handles}: ${note || decision.held || decision.reason} Hear the passage (source_audio or listen) before cutting here: keep these words together in timeline_first_cut and handle this cut with dialogue_apply_cuts (which stages unsure joins for review), or supply exact source seconds only after confirming by ear that the cut belongs.`);
        } else {
          const detail = plan.gate.get(0)?.evidence;
          set(decision.start, decision.end, typeof detail === "string" ? detail : undefined);
        }
      } else {
        const why = plan.outcome === "needsRevision" ? plan.disputedEdges.map(e => e.reason).join(" ")
          : "The removal was preserved. Inspect the source and supply exact seconds for these handles.";
        issues.push(`${handles}: ${why}`);
      }
    } catch (err) {
      if (!(err instanceof NoPauseToTrim)) throw err;
      continuous(err.message);
    }
  }
  // An edge left unplaced stands at its word's own time, so the keeps around it are still read and every problem comes
  // back at once: 121 keeps were sent four times over, each answer naming what the one before had held back (2026-12-19).
  const unplaced = new Set<string>();
  for (const [i, r] of rows.entries()) {
    if (r.start === undefined) { unplaced.add(`${i}.start`); r.start = Math.min(words[r.fromWord!]!.start, r.end ?? Infinity); }
    if (r.end === undefined) { unplaced.add(`${i}.end`); r.end = Math.max(words[r.toWord!]!.end, r.start); }
  }
  const placed = ranges();
  // Every keep that doesn't play exactly its words is listed in one answer. Listed one at a time, with the edges in
  // sound only after them, a pass's first cut of 70 keeps was refused ten times in a row (2026-11-30).
  const inexact = new Set<number>();
  const unplayed: string[] = [];
  let buildable = true;
  for (const [i, r] of rows.entries()) {
    if (r.fromWord === undefined) continue;
    const { start, end } = placed[i]!;
    const invalid = start < 0 || end <= start || end > duration;
    if (unplaced.has(`${i}.start`) || unplaced.has(`${i}.end`)) { if (invalid) buildable = false; inexact.add(i); continue; }
    if (invalid || midpoint.some((t, n) => (t >= start && t < end) !== (n >= r.fromWord! && n <= r.toWord!))) {
      if (invalid) buildable = false;
      inexact.add(i);
      unplayed.push(`keep[${i}] at ${round3(start)}–${round3(end)} s does not play exactly #${r.fromWord}–#${r.toWord} of ${audio.id}.`);
    }
  }
  // A word-indexed keep promises that the word plays. A seconds-only keep can deliberately hold on the picture.
  const isolated = placed.flatMap((r, i) => {
    const before = placed[i - 1], after = placed[i + 1];
    if (rows[i]!.fromWord === undefined || inexact.has(i) || !before || !after ||
      Math.abs(r.start - before.end) < 1e-6 || Math.abs(after.start - r.end) < 1e-6) return [];
    return [{ mediaId: audio.id, start: r.start, end: r.end }];
  });
  const conflicts = await measureQuietKeptWords(isolated, sources);
  if (issues.length || unplayed.length || conflicts.length) throw new KeepsNeedRevision([...issues, ...unplayed, ...conflicts.map(c => c.reason)], placed, buildable,
    [unplayed.length && "Inspect the source and correct each one's handles or word range.",
      conflicts.length && "Use corrected source handles, or a seconds-only keep for an intentional hold."].filter(Boolean).join(" "), unplaced);
  evidence.unshift(`Resolved ${rows.filter(r => r.fromWord !== undefined).length} indexed keep(s) against ${audio.id}.`);
  return { ranges: placed, evidence };
}
