/**
 * Word-addressed and pause-addressed source-range placement on measured silence.
 */
import type { TimeRange } from "@scarlet/timeline";
import { isVocalFiller, normalizeTranscriptToken } from "@scarlet/shared";
import { round3 } from "./analysis.js";
import {
  BREATH_UNDER_WORD_DB,
  DEFAULT_PACE,
  extremeLevel,
  levelBars,
  PAUSE_BEAT,
  besideWord,
  breathBetween,
  breathInRun,
  breathNote,
  dipBetween,
  gaps,
  keptAsPageReads,
  keptSlack,
  onsetLimit,
  padEdge,
  pageReaches,
  plain,
  quietMargin,
  removedSlack,
  roomAfterBreath,
  roomBeforeBreath,
  roomToneAfter,
  soundBeforeWord,
  soundingWord,
  splitLeave,
  wordMargin,
  wordPeakAt,
  type Breath,
  type JoinPace,
  type JoinPage,
  type Word,
} from "./dialogue-acoustics.js";

export interface WordCut extends TimeRange {
  /** The removed words, for the editor-facing reason and the model's own check. */
  text: string;
  /** Edges that found no measured silence and fell back to the word timings. */
  problems: string[];
  /** Edges placed at a dip in the level between two words that run together, with what was measured there. */
  dips: string[];
  /**
   * The stretch of the recording each placed edge can sit anywhere in and still be on what was measured: the quiet
   * run it was padded in, or the dip at room tone between two words. A version's frames rarely fall on the padded
   * instant, and the frame the edge is saved on should be one of these.
   */
  room: { start?: TimeRange; end?: TimeRange };
  /** Kept words beside the cut that sound somewhere other than their timing, and where the edge found them. */
  retimed: string[];
  /** A breath measured beside a kept word, where the edge looked for quiet or room tone, and where the edge is beside it. */
  breath?: string;
}

/** Where the page places a transcript word that it moved onto its sound (onTheirSound), if it did. */
function onSound(word: Word, page: JoinPage["edges"] | undefined): Word | undefined {
  const moved = page?.words.find(w => w.timed && w.text === word.text && Math.abs(w.timed.start - word.start) < 1e-6 && Math.abs(w.timed.end - word.end) < 1e-6);
  return moved && { text: moved.text, start: moved.start, end: moved.end };
}

function movedNote(word: Word, moved: Word, role: "kept" | "removed") {
  return `The transcript times the ${role} “${plain(word)}” at ${round3(word.start)}–${round3(word.end)} s, too short to say it and on another word's sound; the recording has speech no word explains at ${
    round3(moved.start)}–${round3(moved.end)} s beside it, and the edge is placed with “${plain(word)}” there.`;
}

/** A short word's far side can fall inside ASR's slack. Keep its strongest sound on the side the agent named. */
function betweenWords(page: NonNullable<JoinPage["edges"]>, kept: Word, removed: Word, side: "start" | "end"): TimeRange {
  // A stretched timing can contain several attempts at the same word. The first and last resolved utterances
  // bound the removal even if the transcript counted them as one.
  const same = normalizeTranscriptToken(removed.text);
  const spoken = page.words.filter(w => w.start >= removed.start - wordMargin && w.end <= removed.end + wordMargin &&
    (w.start + w.end) / 2 >= removed.start && (w.start + w.end) / 2 < removed.end && normalizeTranscriptToken(w.text) === same);
  const outer = (side === "start" ? spoken[0] : spoken.at(-1)) ?? removed;
  const left = side === "start" ? kept : outer, right = side === "start" ? outer : kept;
  // Below the level that counts as quiet, the recording cannot locate the word inside its timing.
  const bounds = { start: wordPeakAt(page, left, left.start), end: wordPeakAt(page, right, right.end) };
  // A named word comes out when its middle does: that is how the cut's words, what it plays and the check for a word
  // played twice all read it. A word too quiet to locate left its far end as the bound, and the edge went to the quiet
  // after it: “nice you ‖ you can see” was placed past the “you” the model named, then refused for playing it twice (2026-11-17).
  const named = (outer.start + outer.end) / 2;
  return side === "start" ? { start: bounds.start, end: Math.min(bounds.end, named) } : { start: Math.max(bounds.start, named), end: bounds.end };
}

/** Two words the transcript times this close are said as one: their edge goes where it parts them. */
export const RUN_ON_GAP = .06;

/**
 * A spoken filler the verbatim scan heard strictly between `kept` and `removed` (dropped from the main transcript),
 * adjacent to `kept` with no other scan word in between. A word-addressed cut cannot name a filler the transcript
 * omits; placing the edge against the filler keeps a quiet run on its far side from leaving the filler at the join.
 */
function unwrittenFiller(page: JoinPage["edges"] | undefined, kept: Word, removed: Word, side: "start" | "end"): Word | undefined {
  if (!page) return;
  const lo = side === "start" ? kept.end : removed.end;
  const hi = side === "start" ? removed.start : kept.start;
  if (hi <= lo + 1e-6) return;
  const between = page.words
    .filter(w => {
      if (w.end <= w.start) return false;
      const mid = (w.start + w.end) / 2;
      if (mid <= lo + 1e-6 || mid >= hi - 1e-6) return false;
      return side === "start" ? w.start >= lo - keptSlack : w.end <= hi + keptSlack;
    })
    .sort((a, b) => a.start - b.start);
  const candidate = side === "start" ? between[0] : between.at(-1);
  if (!candidate || !isVocalFiller(candidate.text)) return;
  if (page.levels) {
    const { from, step, db } = page.levels;
    const bars = levelBars(page.levels);
    const i0 = Math.max(0, Math.floor((candidate.start - from) / step + 1e-6));
    const i1 = Math.min(db.length, Math.ceil((candidate.end - from) / step - 1e-6));
    // Whisper/CTC often begins a filler's timing at the kept word's end, spanning its tail and the room-tone dip before
    // the filler actually sounds. Trim past a room-tone dip on the kept side when the filler sounds on the far side.
    if (side === "start") {
      let sawDip = false, start = candidate.start;
      for (let i = i0; i < i1; i++) {
        if (db[i]! <= bars.dip) sawDip = true;
        else if (sawDip && db[i]! > bars.speech) { start = from + i * step; break; }
      }
      const peak = extremeLevel(page, start, candidate.end, "highest");
      if (!peak || peak.db <= bars.speech) return;
      return start > candidate.start ? { ...candidate, start } : candidate;
    }
    let sawDip = false, end = candidate.end;
    for (let i = i1 - 1; i >= i0; i--) {
      if (db[i]! <= bars.dip) sawDip = true;
      else if (sawDip && db[i]! > bars.speech) { end = from + (i + 1) * step; break; }
    }
    const peak = extremeLevel(page, candidate.start, end, "highest");
    if (!peak || peak.db <= bars.speech) return;
    return end < candidate.end ? { ...candidate, end } : candidate;
  }
  return candidate;
}

/** The kept word beside an edge, where the recording says it is. */
function heardKeptWord(
  kept: Word | undefined,
  neighbour: Word | undefined,
  side: "start" | "end",
  removed: Word,
  pageAt: (t: number) => JoinPage["edges"] | undefined,
  retimed: string[],
): Word | undefined {
  if (!kept) return kept;
  // The page that measures the edge can read the kept word as sounding on where the cut's words have it over.
  const page = pageAt(side === "end" ? kept.start : kept.end);
  const read = keptAsPageReads(page, kept, removed, side);
  if (read) {
    retimed.push(`The words the edge is measured with have the kept “${plain(read)}” at ${round3(read.start)}–${round3(read.end)} s, sounding ${side === "start" ? "on past" : "from before"} where “${
      plain(kept)}” ${side === "start" ? "ends" : "starts"} (${round3(side === "start" ? kept.end : kept.start)} s), and the ${side} is placed beside it.`);
    return read;
  }
  const moved = onSound(kept, page);
  if (moved) {
    retimed.push(movedNote(kept, moved, "kept"));
    return moved;
  }
  const found = soundingWord(page, kept, neighbour, side);
  if (!found) return kept;
  retimed.push(`The recording is quiet where the transcript times the kept “${plain(kept)}” (${round3(kept.start)}–${round3(kept.end)} s); its sound ${
    side === "end" ? "starts" : "ends"} at ${round3(side === "end" ? found.start : found.end)} s, and the ${side} is placed beside that.`);
  return found;
}

/**
 * Resolve a quiet run beside a kept word with breath and unexplained-sound handling:
 * checks for a breath outside the quiet run (`roomBeforeBreath`/`roomAfterBreath`), held inside it (`breathInRun`),
 * or a stray non-word sound before an incoming word (`soundBeforeWord`).
 */
function resolveBreathInRun(
  runPage: JoinPage["edges"] | undefined,
  kept: Word,
  run: TimeRange,
  side: "start" | "end",
  breath: Breath,
) {
  const outside = runPage && (side === "start" ? roomBeforeBreath(runPage, kept, run) : roomAfterBreath(runPage, kept, run));
  const inside = runPage && !outside ? breathInRun(runPage, kept, run, side) : undefined;
  const keptSide = inside && (side === "start" ? { start: inside.breath.end, end: run.end } : { start: run.start, end: inside.breath.start });
  const roomKeep = keptSide && keptSide.end - keptSide.start >= 2 * quietMargin - 1e-6 ? keptSide : undefined;
  // A sound in no word between the quiet and the word after the cut, apart from the word: not the word's voice, so
  // the voice the pace counts from starts after it. One far enough under the word is a breath, the model's to keep.
  const stray = runPage && !outside && !inside && side === "end" ? soundBeforeWord(runPage, kept, run) : undefined;
  const strayBreath = !!stray && (stray.underWord ?? 0) >= BREATH_UNDER_WORD_DB;
  const strayGoes = stray && (!strayBreath || breath === "cut") ? stray : undefined;
  const quiet = outside && breath === "cut" ? outside.room : strayGoes ? strayGoes.room : roomKeep && breath === "keep" ? roomKeep : run;
  const found = outside ?? inside ?? (strayBreath ? stray : undefined);
  const note = (at: number) => {
    if (found) {
      return breathNote(kept, found, at, breath, inside && breath === "keep" && !roomKeep
        ? `since the quiet ${side === "start" ? "after" : "before"} it is too short to ${side === "start" ? "start" : "end"} a cut in` : undefined, side);
    }
    return stray && !strayBreath
      ? `Sound no word explains comes before “${plain(kept)}”: ${(stray.breath.end - stray.breath.start).toFixed(2)} s at up to ${
        Math.round(stray.db)} dBFS${stray.underWord === undefined ? "" : ` (${Math.round(stray.underWord)} dB under the word)`}, at ${round3(stray.breath.start)}–${round3(stray.breath.end)} s, with the level low between it and the word; the cut ends ${
        at >= stray.breath.end - 1e-6 ? "after it" : "before it, so it plays"}.`
      : undefined;
  };
  return { quiet, note };
}

/**
 * Clamp a placed instant inside quiet run `q` so it stays strictly inside `bounds` (never crossing the removed word's
 * midpoint `named` or the kept word's peak).
 */
function clampEdgeToBounds(t: number, q: TimeRange, bounds: TimeRange, side: "start" | "end"): number {
  const loQ = q.start + quietMargin, hiQ = q.end - quietMargin;
  const clamped = side === "start" ? Math.min(t, bounds.end - 1e-4) : Math.max(t, bounds.start + 1e-4);
  return Math.min(Math.max(clamped, loQ), hiQ);
}

/**
 * Clamp `room` to `bounds` so frame rounding (`edgeOnFrame`) stays on the side of the removed word's midpoint that
 * actually removes that word. When clamping squeezes `room` narrower than ~1 frame (40 ms), allow the room to reach the
 * quiet run's own edge on the kept side (still inside measured silence) so a frame inside the silence is chosen instead
 * of letting downstream inward frame rounding cross the removed word's midpoint.
 */
function boundRoom(raw: TimeRange, quiet: TimeRange, bounds: TimeRange | undefined, side: "start" | "end"): TimeRange {
  if (!bounds) return raw;
  if (side === "start") {
    const end = Math.min(raw.end, bounds.end - 1e-4);
    if (end >= raw.end - 1e-6) return raw;
    const start = end - raw.start < 0.04 ? Math.max(quiet.start, Math.min(raw.start, end - 0.04)) : raw.start;
    return { start: Math.min(start, end), end: Math.max(start, end) };
  }
  const start = Math.max(raw.start, bounds.start + 1e-4);
  if (start <= raw.start + 1e-6) return raw;
  const end = raw.end - start < 0.04 ? Math.min(quiet.end, Math.max(raw.end, start + 0.04)) : raw.end;
  return { start: Math.min(start, end), end: Math.max(start, end) };
}

/**
 * The source range that removes words[from..to] (indices into one transcript, sorted by start).
 * Each edge goes in the measured silence between a removed word and its kept neighbor, padded by
 * the default edge padding. `pageAt` returns measured evidence covering a source time. Without a kept
 * neighbor the edge runs to the start or end of the material.
 */
export function wordCutRange(words: Word[], from: number, to: number, pageAt: (t: number) => JoinPage["edges"] | undefined, leave?: number, pace: JoinPace = DEFAULT_PACE, voiceIn?: number, breath: Breath = "cut"): WordCut {
  const first = words[from]!, last = words[to]!;
  // The pause the join should play, word to word, and how much of it follows the cut, in the recording's seconds.
  const air = leave === undefined ? { after: pace.after, before: voiceIn ?? pace.before } : splitLeave(leave, pace, voiceIn);
  const problems: string[] = [], dips: string[] = [], retimed: string[] = [];
  const breathNotes: { start?: string; end?: string } = {};
  // A word the aligner couldn't place takes no time (end === start), right after the word before it, and is meant to
  // hold up no pause (ctcAlign.ts). Skip zero-duration kept neighbors when one measured quiet run spans to the next
  // sounding word, so removing a filler beside one doesn't strand its tail; if a separate speech island sits inside the
  // gap, keep the original neighbor so unlabelled speech is never swallowed.
  const sounds = (w: Word) => w.end > w.start;
  const keptNeighbor = (index: number, step: -1 | 1, boundary: Word): [Word | undefined, Word | undefined] => {
    let i = index;
    while (i >= 0 && i < words.length && !sounds(words[i]!)) i += step;
    const next = words[i];
    if (i !== index) {
      if (!next) return [words[index], undefined];
      const lo = step > 0 ? boundary.end : next.end, hi = step > 0 ? next.start : boundary.start;
      const page = pageAt((lo + hi) / 2);
      if (!page || !pageReaches(page, lo) || !pageReaches(page, hi)) return [words[index], words[index + step]];
      const runs = gaps(page).filter(q => q.end - q.start >= 2 * quietMargin - 1e-6);
      if (!runs.some(q => q.start <= lo + removedSlack && q.end >= hi - removedSlack)) {
        return [words[index], words[index + step]];
      }
    }
    let j = i + step;
    while (j >= 0 && j < words.length && !sounds(words[j]!)) j += step;
    return [next, words[j]];
  };
  const [rawBefore, prevBefore] = keptNeighbor(from - 1, -1, first);
  const [rawAfter, nextAfter] = keptNeighbor(to + 1, 1, last);
  const before = heardKeptWord(rawBefore, prevBefore, "start", first, pageAt, retimed);
  const after = heardKeptWord(rawAfter, nextAfter, "end", last, pageAt, retimed);
  const used: { start?: TimeRange; end?: TimeRange } = {}, room: WordCut["room"] = {};
  const edge = (kept: Word | undefined, removed: Word, side: "start" | "end", timed = false) => {
    room[side] = undefined;
    breathNotes[side] = undefined;
    if (!kept) return side === "start" ? 0 : Infinity;
    const rawLo = side === "start" ? kept.end : removed.end, rawHi = side === "start" ? removed.start : kept.start;
    const besideKept = side === "start" ? kept.end : kept.start;
    const target = (!timed && unwrittenFiller(pageAt(besideKept) ?? pageAt((rawLo + rawHi) / 2), kept, removed, side)) || removed;
    const lo = side === "start" ? kept.end : target.end, hi = side === "start" ? target.start : kept.start;
    const inGap = (page: JoinPage["edges"]) => {
      if (!page || timed) return [];
      const bounds = betweenWords(page, kept, target, side);
      return gaps(page).filter(q => {
        if (q.end - q.start < 2 * quietMargin - 1e-6) return false;
        const fits = side === "start" ? q.end > lo - keptSlack && q.start < hi + removedSlack : q.start < hi + keptSlack && q.end > lo - removedSlack;
        const at = clampEdgeToBounds(padEdge(q, side, air), q, bounds, side);
        return fits && bounds.start < at && at < bounds.end;
      });
    };
    // The run beside the kept word: the air after kept speech, or the air before it resumes. A deep trough is listed
    // beside the quiet run it lies in, so the run that reaches furthest toward the kept word is the one beside it:
    // taking the last to start put the edge at the trough's end, up to a second before the word.
    const nearest = (runs: TimeRange[]) => besideWord(runs, side);
    const page = pageAt((lo + hi) / 2), beside = side === "start" ? lo : hi;
    const seen = nearest(inGap(page));
    // A pause can be longer than the page read at its middle. That page stops short of the kept word, so its quiet run
    // begins or ends where the page does, and an edge padded from there left seconds of dead air beside the word.
    // The page that reaches the kept word shows the pause from the word itself. Which gap the edge found is still
    // told by the middle page's run, the one both edges of a stray word would share.
    const run = (page && !pageReaches(page, beside) ? nearest(inGap(pageAt(beside))) : undefined) ?? seen;
    if (run) {
      used[side] = seen ?? run;
      // A breath beside the kept word: outside the quiet run (between the word and the quiet), or held in the quiet.
      // Until 2026-11-21 the start edge always cut it; now the model decides (`breath`), the default is the skill's
      // ("cut"), and both outgoing and incoming breaths are measured and reported the same way.
      const runPage = page ? pageAt(side === "start" ? run.start : run.end) ?? page : undefined;
      const { quiet, note } = resolveBreathInRun(runPage, kept, run, side, breath);
      const edgeBounds = runPage ? betweenWords(runPage, kept, target, side) : undefined;
      // Asked for less than the margin before the voice, the edge goes to the end of the quiet, where the word starts.
      if (side === "end" && air && air.before < quietMargin) {
        const rawRoom = { start: quiet.start + quietMargin, end: onsetLimit(pageAt(quiet.end) ?? page, quiet.end) };
        room[side] = boundRoom(rawRoom, quiet, edgeBounds, side);
        const rawAt = Math.max(quiet.start + quietMargin, quiet.end - air.before);
        const at = edgeBounds ? Math.max(rawAt, Math.min(rawRoom.end, edgeBounds.start + 1e-4)) : rawAt;
        breathNotes[side] = note(at);
        return at;
      }
      const rawRoom = { start: quiet.start + quietMargin, end: quiet.end - quietMargin };
      room[side] = boundRoom(rawRoom, quiet, edgeBounds, side);
      const at = edgeBounds ? clampEdgeToBounds(padEdge(quiet, side, air), quiet, edgeBounds, side) : padEdge(quiet, side, air);
      breathNotes[side] = note(at);
      return at;
    }
    // No run of silence: the two words run together. The lowest level between them, reaching a little way into each
    // word's timing and no further into the kept one than a quiet run may.
    const bounds = page && betweenWords(page, kept, target, side);
    // Near where the transcript parts the words first. A word stretched over the pause after it hides the pause from
    // that window: of 31 word edges one pass had handed back in sound, 9 had a trough at -48 dBFS or lower between the
    // two words' sounds, some of them silence, outside it (2026-11-16). So the whole span between their loudest points
    // is searched too, at the deep bar only, since the stop before a final “s” is a shallower trough in the same span.
    const near = page && bounds && dipBetween(page, Math.max(bounds.start, Math.min(lo, hi) - keptSlack), Math.min(bounds.end, Math.max(lo, hi) + keptSlack), (lo + hi) / 2, { side, kept });
    const low = near?.dip ? near : (page && bounds && bounds.end > bounds.start && dipBetween(page, bounds.start, bounds.end, undefined, { side, kept })) || near;
    if (low?.dip) {
      dips.push(`No pause between “${plain(side === "start" ? kept : target)}” and “${plain(side === "start" ? target : kept)}”: the ${side} is at the lowest level between them (${Math.round(low.db)} dBFS).`);
      // The room right after the kept word, then a breath up to the next room tone before the removed word's sound: the
      // default is the skill's, this room; kept (`breath`), the start goes to the middle of the room after the breath,
      // as it does in any stretch at room tone (2026-11-21).
      const next = side === "start" && page && bounds && low.room && low.db <= levelBars(page.levels).dip ? roomToneAfter(page, low.room.end, bounds.end) : undefined;
      const found = next && breathBetween(page!, kept, low.room!, next);
      const rawAt = found && breath === "keep" ? (next.start + next.end) / 2 : low.at;
      const rawRoom = found && breath === "keep" ? next : low.room;
      room[side] = rawRoom && bounds ? boundRoom(rawRoom, rawRoom, bounds, side) : rawRoom;
      const at = bounds
        ? (side === "start" ? Math.min(rawAt, bounds.end - 1e-4) : Math.max(rawAt, bounds.start + 1e-4))
        : rawAt;
      if (found) breathNotes[side] = breathNote(kept, found, at, breath, undefined, side);
      return at;
    }
    const at = lo <= hi ? (lo + hi) / 2 : side === "start" ? target.start : target.end;
    // Spoken straight through, the words part where the transcript parts them: the published editor's cuts in running
    // speech on Muse were 13–35 ms from it, all five, and the editor's own pick on another recording 12 ms, where the
    // lowest level and the sharpest change in the sound were up to 96 ms off (2026-11-18). Held there instead, a pass
    // cut other words to get round the join and nobody heard it. An edge whose words share one gap, or with no level
    // reading, isn't placed from the recording, and stays the agent's to settle. So does a gap the transcript leaves
    // between them that the recording fills with sound: that is not two words said as one.
    if (page?.levels && !timed && hi - lo <= RUN_ON_GAP) {
      dips.push(`No pause or low point between “${plain(side === "start" ? kept : target)}” and “${plain(side === "start" ? target : kept)}”: they run together, and the ${side} is where the transcript parts them.`);
      return at;
    }
    problems.push(`No measured silence between “${plain(side === "start" ? kept : target)}” and “${plain(side === "start" ? target : kept)}”${
      page ? "" : " (no level reading)"}. The ${side} uses the word timing.`);
    return at;
  };
  // A removed word the recording has no sound for takes no time, right after the word before it (the aligner puts a
  // word Whisper invented over a silence there). The removal's sound starts at its first word that has some: measured
  // from the soundless one, "period." and a "Thank" nobody said had no pause between them, and the edge went to a dip
  // in the kept word's tail with half a second of silence just after it (2026-11-15).
  const removed = words.slice(from, to + 1).map(w => {
    const moved = onSound(w, pageAt((w.start + w.end) / 2));
    if (moved) retimed.push(movedNote(w, moved, "removed"));
    return moved ?? w;
  });
  const firstHeard = removed.find(sounds) ?? (after ? { ...first, start: after.start, end: after.start } : first);
  const lastHeard = removed.findLast(sounds) ?? (before ? { ...last, start: before.end, end: before.end } : last);
  let start = edge(before, firstHeard, "start"), end = edge(after, lastHeard, "end");
  // A short word with a gap on one side only: both edges found that one gap, and the range came out empty
  // ("Words #1424–#1424 do not form one forward range", on three passes). The gap belongs to the edge on its side of
  // the words; the other edge has no silence of its own and uses the word timing, which says so.
  if (used.start && used.end && used.start.start === used.end.start && used.start.end === used.end.end) {
    if ((used.start.start + used.start.end) / 2 < (firstHeard.start + lastHeard.end) / 2) end = edge(after, lastHeard, "end", true);
    else start = edge(before, firstHeard, "start", true);
  }
  const text = words.slice(from, to + 1).map(w => w.text.trim()).join(" ");
  // One edge between words that run together leaves the other in silence, where the ear resets. With both there, a
  // short word comes out of the middle of running speech: a doubled “the” cut that way took the kept “the” with it.
  if (dips.length === 2) problems.push(`No pause on either side of “${text}”: both edges sit between words that run together.`);
  const breathFound = [breathNotes.start, breathNotes.end].filter(Boolean).join(" ") || undefined;
  return { start, end, problems, dips, text, room, retimed, ...(breathFound && { breath: breathFound }) };
}

/**
 * The source range that trims the pause between two neighboring words down to `leave` seconds, word to word. The
 * beat plays after the outgoing word but for `voiceIn` before the incoming one (splitLeave), and each edge stays
 * inside the measured quiet beside its word: where a word's sound runs past its timing, the pause plays that much
 * longer rather than clip it. Sound in the middle of the pause, such as typing or a breath, goes with it.
 */
export function pauseCutRange(
  rawBefore: Word,
  rawAfter: Word,
  pageAt: (t: number) => JoinPage["edges"] | undefined,
  leave = PAUSE_BEAT,
  pace: JoinPace = DEFAULT_PACE,
  voiceIn?: number,
  options?: { prevBefore?: Word; nextAfter?: Word; breath?: Breath },
): TimeRange & { problems: string[]; plays: number; room: WordCut["room"]; retimed?: string[]; breath?: string } {
  const air = splitLeave(leave, pace, voiceIn);
  const breath = options?.breath ?? "cut";
  const problems: string[] = [], retimed: string[] = [];
  const before = heardKeptWord(rawBefore, options?.prevBefore, "start", rawAfter, pageAt, retimed) ?? rawBefore;
  const after = heardKeptWord(rawAfter, options?.nextAfter, "end", rawBefore, pageAt, retimed) ?? rawAfter;
  const long = (q: TimeRange) => q.end - q.start >= 2 * quietMargin - 1e-6;
  const inside = (run: TimeRange, t: number) => Math.min(Math.max(t, run.start + quietMargin), run.end - quietMargin);
  // The edge a run gives must fall between the two words' loudest points, as a word range's must (betweenWords): a word
  // timed a little late let the quiet after it pass for the pause before it, and the trim took the whole word out.
  const between = (page: JoinPage["edges"] | undefined, side: "start" | "end") => (page ? gaps(page) : []).filter(q => {
    if (!long(q) || q.end <= before.end - keptSlack || q.start >= after.start + keptSlack) return false;
    const at = side === "start" ? inside(q, before.end + air.after)
      : air.before < quietMargin ? Math.max(q.start + quietMargin, q.end - air.before) : inside(q, after.start - air.before);
    return wordPeakAt(page!, before, before.start) < at && at < wordPeakAt(page!, after, after.end);
  });
  // A long pause can run across two scan pages. Each edge reads the page that covers it.
  const firstPage = pageAt(Math.min(before.end + .1, (before.end + after.start) / 2));
  const lastPage = pageAt(Math.max(after.start - .1, (before.end + after.start) / 2));
  const first = besideWord(between(firstPage, "start"), "start");
  const last = besideWord(between(lastPage, "end"), "end");
  let start = before.end + air.after, end = after.start - air.before;
  // Asked to play its whole length or more, the pause has nothing to trim. With a breath or a click in the middle the
  // quiet runs either side would each pull an edge in, and the pause lost the sound between them.
  if (start >= end - 1e-6) return { start, end: start, problems, plays: Math.max(0, after.start - before.end), room: {}, ...(retimed.length && { retimed }) };
  const breathNotes: { start?: string; end?: string } = {};
  let quietStart = first;
  if (first) {
    const startPage = pageAt(first.start) ?? firstPage;
    const resolvedStart = resolveBreathInRun(startPage, before, first, "start", breath);
    quietStart = resolvedStart.quiet;
    start = inside(quietStart, start);
    breathNotes.start = resolvedStart.note(start);
  } else problems.push(`No measured silence after “${plain(before)}”. The pause's start uses the word timing.`);
  // Asked for less than the margin before the voice, the end goes to the end of the quiet, where the word starts.
  let quietEnd = last;
  let onWord = false;
  if (last) {
    const endPage = pageAt(last.end) ?? lastPage;
    const resolvedEnd = resolveBreathInRun(endPage, after, last, "end", breath);
    quietEnd = resolvedEnd.quiet;
    onWord = air.before < quietMargin;
    end = onWord ? Math.max(quietEnd.start + quietMargin, quietEnd.end - air.before) : inside(quietEnd, end);
    breathNotes.end = resolvedEnd.note(end);
  } else problems.push(`No measured silence before “${plain(after)}”. The pause's end uses the word timing.`);
  const within = (run: TimeRange | undefined) => run && { start: run.start + quietMargin, end: run.end - quietMargin };
  const breathFound = [breathNotes.start, breathNotes.end].filter(Boolean).join(" ") || undefined;
  return { start, end, problems, plays: Math.max(0, after.start - before.end),
    room: { start: within(quietStart), end: onWord && quietEnd ? { start: quietEnd.start + quietMargin, end: onsetLimit(pageAt(quietEnd.end) ?? lastPage, quietEnd.end) } : within(quietEnd) },
    ...(retimed.length && { retimed }),
    ...(breathFound && { breath: breathFound }) };
}
