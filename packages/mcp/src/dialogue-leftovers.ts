/**
 * What a saved part of a dialogue pass still plays once its cuts are out: pauses long enough to hear as a wait, and
 * words said twice in a row. A pass reads the recording, not the edit it leaves, so a wait it trimmed too little, a
 * restart it missed and a word doubled across one of its own joins all went unseen until the editor played the cut.
 * Scarlet reports them; the model decides.
 */
import { adjacentRepeatCandidates, isJoinWordOverlap, normalizeTranscriptToken, SHORT_PIECE_SECONDS } from "@scarlet/shared";
import { clipEnd, type MediaClip, type TimeRange, type Timeline, type TranscriptWord } from "@scarlet/timeline";
import type { TimelineWord } from "./timeline-perception.js";
import { audibleClipsByTrack, isTag, round2, round3 } from "./analysis.js";

/**
 * Under this, word to word, a gap is the rhythm of speech and not a pause, so it is never listed. Which pauses are worth
 * a look above it is taste: the model says from what length it wants them (`pausesFrom`), by the pace its skill and the
 * editor ask for. A fixed 0.75 s here hid every pause a skill calling half a second dead air would have cut (2026-11-14).
 */
export const PAUSE_FLOOR_SECONDS = 0.3;
/** The second saying starts within this long of the first, as played. */
export const REPEAT_WITHIN = 3;

export interface KeptPause {
  mediaId: string;
  /** Where it starts on the planned version: the same seconds of a recording can play more than once. */
  start: number;
  /** The recording's seconds from the word before the pause to the word after it. */
  source: TimeRange;
  /** How long the pause plays, word to word, with this part's cuts out. */
  seconds: number;
  after: string;
  before: string;
  /** The word the pause follows, where nothing of it has been cut: `afterWord` in dialogue_apply_cuts trims it. */
  afterWord?: number;
}

export interface RepeatedWords {
  mediaId: string;
  /** Where it starts on the planned version. */
  start: number;
  /** Where the first saying starts in the recording. */
  source: number;
  /** Both sayings as they play. */
  text: string;
  /** The first saying's words by their transcript indices. */
  fromWord: number;
  toWord: number;
  /** A cut of this part sits between the two sayings: its join made the repeat. */
  atJoin: boolean;
  /**
   * Seconds the edit plays between the two sayings, by the words' times. A stutter repeats at once; "click into it,
   * it kind of highlights" said "it" twice with 0.74 s of room tone between, and a pass cut one as a restart (2026-11-16).
   */
  pause: number;
}

/** A stretch of a recording the part still plays between two words it keeps, for a reading of what sounds in it. `start` is on the planned version. */
export interface KeptGap { mediaId: string; start: number; source: TimeRange; after: string; before: string }
/** The shortest stretch between two kept words worth a reading: a syllable. */
const KEPT_GAP_SECONDS = 0.12;

export interface PartShortPiece {
  /** Timeline range on the version the part continues on. */
  from: number;
  to: number;
  seconds: number;
  mediaId: string;
  source: TimeRange;
  plays: string;
  fromWord?: number;
  toWord?: number;
  before: string;
  after: string;
  cutBefore: number;
  cutAfter: number;
  removedBefore?: string;
  removedAfter?: string;
  silenceBefore?: number;
  silenceAfter?: number;
}

function summarizeRemovedWords(words: readonly string[]): string | undefined {
  if (!words.length) return undefined;
  if (words.length <= 12) return words.join(" ");
  return `${words.slice(0, 6).join(" ")} … ${words.slice(-6).join(" ")}`;
}

const endsSentence = (text: string) => /[.?!]["'”’)\]]*$/u.test(text.trim());

/**
 * `words` are the planned version's words in playback order inside the part; `cuts` the ranges the part removes and
 * `kept` the ones it keeps on purpose, all in timeline seconds. `transcripts` gives each word's time in its recording.
 */
export function partLeftovers(words: readonly TimelineWord[], cuts: readonly TimeRange[], kept: readonly TimeRange[],
  transcripts: ReadonlyMap<string, readonly TranscriptWord[]>, min = PAUSE_FLOOR_SECONDS): { pauses: KeptPause[]; repeats: RepeatedWords[]; gaps: KeptGap[] } {
  const removed = [...cuts].sort((a, b) => a.start - b.start);
  const cutIn = (from: number, to: number) => removed.reduce((sum, c) => sum + Math.max(0, Math.min(c.end, to) - Math.max(c.start, from)), 0);
  // A word plays when its middle does, the rule captions use.
  const heard = words.filter(w => w.end > w.start && !isTag(w.text) && normalizeTranscriptToken(w.text) &&
    !removed.some(c => c.start <= (w.start + w.end) / 2 && (w.start + w.end) / 2 < c.end));
  const sourceOf = (w: TimelineWord) => transcripts.get(w.mediaId)?.[w.index];
  const pauses: KeptPause[] = [];
  // What the part still plays of the recording between each two neighboring words it keeps. A word the transcript
  // missed, a cut-off syllable or a breath sits there, and beside a cut it is what is left of the take that came out.
  const gaps: KeptGap[] = [];
  for (let i = 0; i + 1 < heard.length; i++) {
    const left = heard[i]!, right = heard[i + 1]!;
    const a = sourceOf(left), b = sourceOf(right);
    // One stretch of one recording, played at its own speed, so timeline and recording seconds run together.
    if (a && b && left.mediaId === right.mediaId && right.index > left.index && Math.abs((right.start - left.end) - (b.start - a.end)) < .01) {
      let from = left.end;
      const piece = (to: number) => {
        if (to - from >= KEPT_GAP_SECONDS) gaps.push({ mediaId: left.mediaId, start: from, source: { start: a.end + from - left.end, end: a.end + to - left.end }, after: left.text, before: right.text });
      };
      for (const c of removed) {
        if (c.end <= from || c.start >= right.start) continue;
        piece(Math.min(c.start, right.start));
        from = Math.max(from, c.end);
      }
      piece(right.start);
    }
    if (right.start - left.end < min) continue;
    const out = cutIn(left.end, right.start), seconds = right.start - left.end - out;
    // A pause the part decided to keep stays: the agent has already said why.
    if (seconds < min || !a || !b || kept.some(k => k.start < right.start && k.end > left.end)) continue;
    // Untouched, and still one stretch of the recording: across a join an earlier part made, the pause is the join's.
    const whole = out < 1e-6 && left.mediaId === right.mediaId && right.index === left.index + 1 &&
      Math.abs((right.start - left.end) - (b.start - a.end)) < .01;
    pauses.push({ mediaId: left.mediaId, start: left.end, source: { start: a.end, end: b.start }, seconds: round3(seconds),
      after: left.text, before: right.text, ...(whole && { afterWord: left.index }) });
  }
  // Compare attempts on the clock the audience hears, including a long removal between the two.
  let cutIndex = 0, removedSeconds = 0;
  const starts = heard.map(w => {
    while (cutIndex < removed.length && removed[cutIndex]!.end <= w.start) {
      const cut = removed[cutIndex++]!;
      removedSeconds += cut.end - cut.start;
    }
    const cut = removed[cutIndex];
    return w.start - removedSeconds - (cut ? Math.max(0, w.start - cut.start) : 0);
  });
  const repeatLengths = adjacentRepeatCandidates(heard.map(w => normalizeTranscriptToken(w.text)), starts);
  const repeats: RepeatedWords[] = [];
  for (let i = 0; i < heard.length - 1;) {
    const found = repeatLengths(i).find(n => {
      const last = heard[i + n - 1]!, next = heard[i + n]!;
      if (next.start - last.end - cutIn(last.end, next.start) >= REPEAT_WITHIN) return false;
      // “…it. It…” ends one sentence and starts the next — unless a cut sits between them and joined the two words
      // (“Grok 4.7. Yeah. ‖ Yeah, so if you look right here”).
      if (n === 1 && endsSentence(heard[i]!.text) && cutIn(last.end, next.start) <= 1e-6) return false;
      // The first saying is one unbroken run of a recording, so its words can be named.
      return heard.slice(i, i + n).every((w, k) => w.mediaId === heard[i]!.mediaId && w.index === heard[i]!.index + k);
    });
    const first = heard[i]!, at = sourceOf(first);
    if (!found || !at) {
      // Across a cut join inside a sentence, stem/prefix collisions ("flying cars, || car flying") are splice mistakes.
      const next = heard[i + 1];
      if (at && next && cutIn(first.end, next.start) > 1e-6 &&
          next.start - first.end - cutIn(first.end, next.start) < REPEAT_WITHIN &&
          !endsSentence(first.text) && isJoinWordOverlap(first.text, next.text)) {
        repeats.push({
          mediaId: first.mediaId,
          start: first.start,
          source: at.start,
          text: `${first.text} ${next.text}`,
          fromWord: first.index,
          toWord: first.index,
          atJoin: true,
          pause: round2(Math.max(0, next.start - first.end - cutIn(first.end, next.start))),
        });
      }
      i++;
      continue;
    }
    const last = heard[i + found - 1]!, next = heard[i + found]!;
    repeats.push({ mediaId: first.mediaId, start: first.start, source: at.start, text: heard.slice(i, i + 2 * found).map(w => w.text).join(" "),
      fromWord: first.index, toWord: first.index + found - 1, atJoin: cutIn(first.start, heard[i + 2 * found - 1]!.end) > 1e-6,
      pause: round2(Math.max(0, next.start - last.end - cutIn(last.end, next.start))) });
    i += found;
  }
  return { pauses, repeats, gaps };
}

/**
 * Pieces under `under` seconds left playing between two cuts of the same recording inside `range` on `tl`.
 * Mirrors `piecesLeft` in dialogueRepeatAudit so a pass sees a stutter piece as soon as its part creates one,
 * instead of only in the closing repeat check.
 */
export function shortPiecesInPart(tl: Timeline, range: TimeRange,
  transcripts: ReadonlyMap<string, readonly TranscriptWord[]>, under = SHORT_PIECE_SECONDS): PartShortPiece[] {
  const found: PartShortPiece[] = [];
  const seen = new Set<string>();
  const wordsIn = (run: readonly MediaClip[]) => {
    const words = transcripts.get(run[0]!.mediaId);
    if (!words?.length) return [] as Array<{ text: string; index: number }>;
    const start = run[0]!.sourceIn, end = run.at(-1)!.sourceOut;
    const out: Array<{ text: string; index: number }> = [];
    for (let i = 0; i < words.length; i++) {
      const w = words[i]!;
      if (w.end <= w.start || isTag(w.text) || !w.text.trim()) continue;
      const mid = (w.start + w.end) / 2;
      if (mid >= start && mid < end) out.push({ text: w.text.trim(), index: i });
    }
    return out;
  };
  for (const clips of audibleClipsByTrack(tl)) {
    const sorted = [...clips].sort((a, b) => a.timelineIn - b.timelineIn);
    const runs: MediaClip[][] = [];
    for (const clip of sorted) {
      const run = runs.at(-1), last = run?.at(-1);
      if (run && last && last.mediaId === clip.mediaId && (last.speed ?? 1) === (clip.speed ?? 1) &&
          Math.abs(clip.timelineIn - clipEnd(last)) < 1e-3 && Math.abs(clip.sourceIn - last.sourceOut) < 1e-3) run.push(clip);
      else runs.push([clip]);
    }
    const cutBetween = (a: MediaClip[] | undefined, b: MediaClip[] | undefined) => !!a && !!b && a.at(-1)!.mediaId === b[0]!.mediaId &&
      b[0]!.timelineIn <= clipEnd(a.at(-1)!) + 1e-3 && Math.abs(b[0]!.sourceIn - a.at(-1)!.sourceOut) >= 1e-3;
    runs.forEach((run, i) => {
      const before = runs[i - 1], after = runs[i + 1];
      const from = run[0]!.timelineIn, to = clipEnd(run.at(-1)!);
      if (to - from >= under - 1e-6 || to <= range.start || from >= range.end) return;
      if (!cutBetween(before, run) || !cutBetween(run, after)) return;
      const mediaId = run[0]!.mediaId;
      const source = { start: round3(run[0]!.sourceIn), end: round3(run.at(-1)!.sourceOut) };
      const key = `${mediaId}:${round2(source.start)}:${round2(source.end)}`;
      if (seen.has(key)) return;
      seen.add(key);
      const played = wordsIn(run);
      const speed = run[0]!.speed || 1;
      const cutDetails = (start: number, end: number, side: "before" | "after") => {
        const words = transcripts.get(mediaId);
        if (!words?.length || end <= start) return {};
        const hit: TranscriptWord[] = [];
        for (const w of words) {
          if (w.end <= w.start || isTag(w.text) || !w.text.trim()) continue;
          const mid = (w.start + w.end) / 2;
          if (mid >= start && mid < end) hit.push(w);
        }
        const removed = summarizeRemovedWords(hit.map(w => w.text.trim()));
        const silentSrc = !hit.length
          ? end - start
          : side === "before"
            ? Math.max(0, end - Math.max(...hit.map(w => w.end)))
            : Math.max(0, Math.min(...hit.map(w => w.start)) - start);
        const silence = silentSrc / speed >= 0.1 - 1e-6 ? round2(silentSrc / speed) : undefined;
        return { removed, silence };
      };
      const beforeCut = cutDetails(before!.at(-1)!.sourceOut, run[0]!.sourceIn, "before");
      const afterCut = cutDetails(run.at(-1)!.sourceOut, after![0]!.sourceIn, "after");
      found.push({
        from: round3(from), to: round3(to), seconds: round2(to - from), mediaId, source,
        plays: played.map(w => w.text).join(" "),
        ...(played.length && { fromWord: played[0]!.index, toWord: played.at(-1)!.index }),
        before: wordsIn(before!).slice(-6).map(w => w.text).join(" "),
        after: wordsIn(after!).slice(0, 6).map(w => w.text).join(" "),
        cutBefore: round2(run[0]!.sourceIn - before!.at(-1)!.sourceOut),
        cutAfter: round2(after![0]!.sourceIn - run.at(-1)!.sourceOut),
        ...(beforeCut.removed && { removedBefore: beforeCut.removed }),
        ...(afterCut.removed && { removedAfter: afterCut.removed }),
        ...(beforeCut.silence !== undefined && { silenceBefore: beforeCut.silence }),
        ...(afterCut.silence !== undefined && { silenceAfter: afterCut.silence }),
      });
    });
  }
  return found.sort((a, b) => a.from - b.from);
}
