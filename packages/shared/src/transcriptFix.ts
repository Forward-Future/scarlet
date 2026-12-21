import type { Transcript, TranscriptSegment, TranscriptWord, TranscriptWordFix } from "@scarlet/timeline";
import { closesSentence } from "./joinFragments.js";
import { normalizeTranscriptToken } from "./transcriptSearch.js";

/** One place a fix changed, by the index the word had before (the index transcript_get showed). */
export interface WordFixPlace {
  index: number;
  start: number;
  end: number;
  before: string;
  after: string;
}

/** Words a fix found and left as they are: the first one's index, their times, and what they read. */
export interface WordFixFound {
  index: number;
  start: number;
  end: number;
  text: string;
  /** The word after them, where the transcript lays it over the second the missing ones were given. */
  over?: { text: string; start: number; end: number };
}

export interface WordFixResult {
  transcript: Transcript;
  places: WordFixPlace[];
  /** Places the find is said in that already read the fix, so nothing changed there. */
  already: WordFixFound[];
  /** With `addedAt`, the places the find is said in that don't hold that second. */
  apart: WordFixFound[];
  /** How many words the transcript gained (negative: lost) where the fix has another number of words than it replaced. */
  wordsAdded: number;
  /** With `addedAt`, once written in: how many times in a row the words after the place said the added ones before. Saved with the fix (`again`). */
  again?: number;
}

const tokens = (s: string) => s.trim().split(/\s+/).map(normalizeTranscriptToken).filter(Boolean);
/** Punctuation standing alone, as in "by noon — so". A sign alone is a word: "Q & A" is said as three. */
const MARK = /^(?:(?![%#&@*/\\])\p{P})+$/u;
/**
 * The words of a fix as they are written. A mark standing alone stays with the word before it, or the one after it at the
 * start: nobody says it, and as a word of its own it doubled the words a fix writes in (2026-12-16).
 */
const written = (s: string) => {
  const words: string[] = [];
  let marks = "";
  for (const piece of s.trim().split(/\s+/).filter(Boolean)) {
    if (!MARK.test(piece)) { words.push(marks + piece); marks = ""; }
    else if (words.length) words.push(`${words.pop()} ${piece}`);
    else marks += `${piece} `;
  }
  return marks ? [marks.trim()] : words;
};
const LEAD = /^[^\p{L}\p{N}]*/u;
// The marks on a word's last letter are the word's own: a Hindi vowel sign, a Thai tone, an accent.
const TRAIL = /(?:[^\p{L}\p{M}\p{N}]\p{M}*)*$/u;
/** The punctuation at a word's edges. A sign that is part of how it is written, as in "$20", "30%" or "C++", is none. */
const OPENS = /^(?:(?![%#&@*/\\-])\p{P})*/u;
const CLOSES = /(?:(?![%#&@*/\\-])\p{P})*$/u;
const POSSESSIVE = /['’]s$/iu;
/** "U.S" and "p.m", whose last dot is theirs. In "4.7." and "site.com." it ends the sentence. */
const INITIALS = /^(?:\p{L}\.)+\p{L}$/u;

/** A word's text in parts: punctuation and signs before its letters, its letters, a possessive 's (unless told to keep it in the letters), and signs and punctuation after. */
function parts(text: string, splitPossessive = true) {
  const lead = LEAD.exec(text)![0];
  const rest = text.slice(lead.length);
  const trail = TRAIL.exec(rest)![0];
  const letters = rest.slice(0, rest.length - trail.length);
  const opens = OPENS.exec(lead)![0], closes = CLOSES.exec(trail)![0];
  const ends = splitPossessive ? POSSESSIVE.exec(letters)?.[0] ?? "" : "", possessive = letters.length > ends.length ? ends : "";
  return { opens, signBefore: lead.slice(opens.length), core: letters.slice(0, letters.length - possessive.length), possessive,
    signAfter: trail.slice(0, trail.length - closes.length), closes };
}

/** A spelling with a form of its own, written as given wherever it stands: "xAI", "n8n", "llama.cpp". */
const OWN_FORM = /\p{Lu}|\p{L}\p{N}|\p{N}\p{L}|\p{L}\.\p{L}/u;

/** The replacement in the case the original word had at its start: "there" at the head of a sentence reads "There". */
function cased(original: string, replacement: string) {
  if (OWN_FORM.test(replacement)) return replacement;
  const first = original.charAt(0), second = replacement.charAt(0);
  return first && first === first.toUpperCase() && first !== first.toLowerCase() && second === second.toLowerCase() && second !== second.toUpperCase()
    ? second.toUpperCase() + replacement.slice(1) : replacement;
}

/**
 * A word of the fix where it stands in for words said: it takes what stood before the first of them, in its case, and
 * what stood after the last, a possessive 's with it. Punctuation the fix writes itself is the punctuation there: "30."
 * for "30" in "at 30." read "30.." (2026-12-15). So is a sign it writes: "30%" for "30 percent." reads "30%.". The dot
 * initials end in is no punctuation: "U.S." for "US?" reads "U.S.?". A possessive it writes is the only one. With
 * `asGiven` it doesn't take the case.
 */
function standIn(word: string, before?: ReturnType<typeof parts>, after?: ReturnType<typeof parts>, asGiven = false) {
  const own = parts(word, false), dot = own.closes.startsWith(".") && INITIALS.test(own.core) ? "." : "";
  const closes = own.closes.slice(dot.length) || (dot ? (after?.closes ?? "").replace(/^\./, "") : after?.closes ?? "");
  // A mark it opens with can stand inside others: ".NET" for "NET" in "(.NET Core)".
  const opens = before?.opens.endsWith(own.opens) ? before.opens : own.opens;
  return opens + (own.signBefore || (before?.signBefore ?? "")) + (before && !asGiven ? cased(before.core, own.core) : own.core) + dot +
    (own.signAfter || (after?.signAfter ?? "")) + (POSSESSIVE.test(own.core) ? "" : after?.possessive ?? "") + closes;
}

const round3 = (x: number) => Math.round(x * 1000) / 1000;

/** The most seconds a word written in where none was transcribed is given: nothing measured says where it ends, and a word given too little is cut into. */
const ADDED_WORD = 0.5;
/** The least seconds a word takes to say. */
const LEAST_WORD = 0.1;
/** The least room, in seconds, a word can be written into. Less isn't a gap: the word after it is laid over the missing ones. */
const LEAST_ROOM = 0.04;

/** How many words a fix adds after the ones it finds, where it starts with them: the words `addedAt` gives a time. */
export function wordsAddedAfter(fix: Pick<TranscriptWordFix, "find" | "replace">): number {
  const find = tokens(fix.find), replace = written(fix.replace);
  return find.length && replace.length > find.length && find.every((t, j) => normalizeTranscriptToken(replace[j]!) === t) ? replace.length - find.length : 0;
}

/**
 * Replace a word or phrase everywhere it is said in a transcript, keeping each word's time. Matching reads words as
 * transcript search does, case and punctuation aside, and a possessive 's on the last word stays. Where the fix has
 * as many words as it replaces, each keeps its own time; otherwise the new words share the stretch the old ones took,
 * by length, and every word index after them moves. Words already reading the fix are left alone, and listed.
 *
 * `addedAt` writes in words that were said and never transcribed, such as a false start before the line is said again
 * ("by noon. [So here is] So here is the door"): it is the second the words the fix adds after the ones it finds start,
 * in the time of the words found, which the transcriber may have stretched over them, or in the gap after. The fix is made
 * at the one place that holds it. The words said again after it are no sign that it was made already, as they are without
 * it (2026-12-15), unless they come too soon for the missing ones to have been said first. A saved fix also knows how
 * often they were said again then (`again`): once more in a row is a transcription that heard the missing ones since.
 */
export function applyWordFix(transcript: Transcript, fix: TranscriptWordFix): WordFixResult {
  const find = tokens(fix.find);
  const replace = written(fix.replace);
  if (!find.length || !replace.length) return { transcript, places: [], already: [], apart: [], wordsAdded: 0 };
  // The order transcript readers give the words (flattenWords): by start, stable. Segments without word times are
  // read as evenly spaced words there; they have no words to fix and keep their places in the order.
  type Entry = { segment: number; word: number; w: TranscriptWord } | { segment: number; word: -1; w: { start: number; end: number; text: string } };
  const entries: Entry[] = [];
  transcript.segments.forEach((segment, s) => {
    if (segment.words.length) segment.words.forEach((w, i) => entries.push({ segment: s, word: i, w }));
    else if (segment.text.trim()) {
      const n = segment.text.trim().split(/\s+/).length, step = (segment.end - segment.start) / n;
      for (let i = 0; i < n; i++) entries.push({ segment: s, word: -1, w: { text: "", start: round3(segment.start + i * step), end: round3(segment.start + (i + 1) * step) } });
    }
  });
  entries.sort((a, b) => a.w.start - b.w.start);
  // One for each word written: a sign alone reads as nothing, and stands for its place.
  const full = replace.map(normalizeTranscriptToken), missing = full.slice(find.length);
  /** The same words less a possessive 's, as `stems` has the transcript's. */
  const bare = replace.map(r => normalizeTranscriptToken(parts(r).core));
  const added = wordsAddedAfter(fix), addedAt = added ? fix.addedAt : undefined;
  // Words read as transcript search reads them, and across a dash that stands as a word of its own. So is a sign, unless
  // the fix writes one. The last word of find also matches a word with a possessive 's after it.
  const signs = full.includes("");
  const said = entries.map((entry, at) => ({ entry, at, text: entry.word < 0 ? undefined : normalizeTranscriptToken(entry.w.text) }))
    .filter(s => s.text !== "" || (signs && !!s.entry.w.text.trim() && !MARK.test(s.entry.w.text.trim())));
  const stems = said.map(s => s.text && normalizeTranscriptToken(parts(s.entry.w.text).core));
  // A fix of how the same words are written ("Internet" → "internet"), or one that shows its capitals ("Guido Fan Rossem"
  // → "Guido van Rossum"), is written as given, except where a sentence starts. Any other is all in small letters, and
  // says nothing about capitals.
  const ownCase = find.join("") === full.join("") || /\p{Lu}/u.test(fix.replace);
  /** Whether the word at `at` is written as the fix has it, whatever the case of the word it replaces. */
  const asGiven = (at: number) => { const before = entries[at - 1]?.w.text; return ownCase && !!before && !closesSentence(before); };
  /** Whether the words from `at` read `want`, the last of them with or without a possessive 's. */
  const reads = (at: number, want: readonly string[]) => at >= 0 && at + want.length <= said.length &&
    want.every((t, j) => said[at + j]!.text === t || (j === want.length - 1 && stems[at + j] === t));
  const found = (at: number, count: number): WordFixFound => {
    const from = said[at]!, to = said[at + count - 1]!;
    return { index: from.at, start: from.entry.w.start, end: to.entry.w.end, text: entries.slice(from.at, to.at + 1).map(e => e.w.text.trim()).join(" ") };
  };
  /** How many times in a row the words from `at` say the added ones. */
  const saysMissing = (at: number) => { let times = 0; while (added && reads(at + times * added, missing)) times++; return times; };
  const places: WordFixPlace[] = [], already: WordFixFound[] = [], apart: WordFixFound[] = [];
  let wordsAdded = 0, again: number | undefined;
  /** New words by segment and word position, and the words taken out. */
  const replaced = new Map<string, TranscriptWord[]>();
  const removed = new Set<string>();
  const key = (e: Entry) => `${e.segment}/${e.word}`;
  /** The first word no earlier place took in. */
  let done = 0;
  for (let i = 0; i + find.length <= said.length; i++) {
    if (!reads(i, find)) continue;
    let begin = i, want = find;
    /** The word after the ones found, and where it starts. */
    const after = said[i + find.length]?.entry.w, next = after?.start ?? Infinity;
    if (addedAt !== undefined) {
      // The words after it that say the same start too near it for others to have been said first: they are the missing
      // ones, written in by this fix or heard by a transcription made since.
      const times = saysMissing(i + find.length), start = said[i]!.entry.w.start;
      const since = fix.again !== undefined && times > fix.again && start < addedAt && addedAt < (said[i + find.length + times * added]?.entry.w.start ?? Infinity);
      if (since || (times && Math.abs(next - addedAt) < LEAST_WORD * (added + 1))) want = full;
      else if (!(start < addedAt && next - addedAt >= LEAST_ROOM * added)) {
        apart.push({ ...found(i, find.length), ...(after?.text.trim() && start < addedAt && addedAt < after.end &&
          { over: { text: after.text.trim(), start: after.start, end: after.end } }) });
        continue;
      }
      else again = times;
    } else {
      // A place that already says the whole fix around the words found ("Claude Code" for Claude → Claude Code) is
      // that fix's place: read as it, it keeps its words, where reading the find alone would say a word twice.
      // "Levi's Jeans" is one too, for Levi → Levi's Jeans.
      for (let o = 0; full.length > find.length && o + find.length <= full.length; o++) {
        if (find.every((t, j) => full[o + j] === t || (j === find.length - 1 && bare[o + j] === t)) && i - o >= done && reads(i - o, full)) { begin = i - o; want = full; break; }
      }
    }
    const lastWord = want.length - 1;
    const possessive = said[begin + lastWord]!.text !== want[lastWord];
    const span = said.slice(begin, begin + want.length).map(s => s.entry) as Array<Extract<Entry, { word: number }> & { w: TranscriptWord }>;
    /** The words found, with any dash that stands alone between them. */
    const stretch = entries.slice(said[begin]!.at, said[begin + lastWord]!.at + 1);
    const first = span[0]!.w, last = span.at(-1)!.w;
    if (addedAt === undefined && ((fix.from !== undefined && last.end <= fix.from) || (fix.to !== undefined && first.start >= fix.to))) continue;
    const head = parts(first.text), tail = parts(last.text, possessive);
    let words: TranscriptWord[];
    if (replace.length === span.length) {
      words = span.map(({ w }, k) => {
        const p = parts(w.text, k === lastWord && possessive);
        return { ...w, text: standIn(replace[k]!, p, p, asGiven(said[begin + k]!.at)) };
      });
    } else {
      const { confidence: _c, ...like } = first;
      // Missing words go in after ones the transcript has. One the fix only repeats to say where keeps the case it has there.
      const repeats = addedAt !== undefined && written(fix.find)[0] === replace[0];
      const texts = replace.map((r, k) => standIn(r, k === 0 ? head : undefined, k === replace.length - 1 ? tail : undefined, !repeats && asGiven(said[begin]!.at)));
      /** Words `a` up to `b` share `start`–`end` by length. */
      const share = (a: number, b: number, start: number, end: number): TranscriptWord[] => {
        const total = replace.slice(a, b).reduce((n, r) => n + r.length, 0);
        let at = start;
        return replace.slice(a, b).map((r, k) => {
          const from = at;
          at = a + k === b - 1 ? end : round3(at + (end - start) * r.length / total);
          return { ...like, text: texts[a + k]!, start: round3(from), end: at };
        });
      };
      if (addedAt === undefined) words = share(0, replace.length, first.start, last.end);
      else {
        // The words found keep their own times, up to where the missing ones start.
        const kept = span.every(({ w }) => w.start < addedAt) ? span.map(({ w }, k) => ({ ...w, text: texts[k]!, end: Math.min(w.end, addedAt) }))
          : share(0, find.length, first.start, addedAt);
        const by = fix.to !== undefined && fix.to > addedAt ? fix.to : Infinity;
        const end = Math.min(next, Math.max(last.end, Math.min(by, addedAt + ADDED_WORD * added)));
        words = [...kept, ...share(find.length, replace.length, addedAt, round3(end))];
      }
    }
    // A word for each word: the dash between them stays. Otherwise it goes with the words it stood between.
    const paired = words.length === span.length;
    const was = stretch.map(e => e.w.text.trim()).join(" ");
    const reading = (paired ? stretch.map(e => words[span.findIndex(s => s === e)] ?? e.w) : words).map(w => w.text.trim()).join(" ");
    i = begin + want.length - 1;
    done = i + 1;
    if (was === reading) { already.push(found(begin, want.length)); continue; }
    places.push({ index: said[begin]!.at, start: first.start, end: Math.max(last.end, words.at(-1)!.end), before: was, after: reading });
    // A word for each word stays in the line it was in, where a phrase runs from one line into the next.
    if (paired) span.forEach((e, k) => replaced.set(key(e), [words[k]!]));
    else {
      wordsAdded += words.length - stretch.length;
      replaced.set(key(span[0]!), words);
      for (const e of stretch.slice(1)) removed.add(key(e));
    }
  }
  if (!places.length) return { transcript, places, already, apart, wordsAdded: 0 };
  const segments = transcript.segments.map((segment, s): TranscriptSegment => {
    if (!segment.words.length) return segment;
    let changed = false;
    const words = segment.words.flatMap((w, i) => {
      const k = `${s}/${i}`;
      if (removed.has(k)) { changed = true; return []; }
      const fixed = replaced.get(k);
      if (!fixed) return [w];
      changed = true;
      return fixed;
    });
    return changed ? { ...segment, end: words.reduce((end, w) => Math.max(end, w.end), segment.end), words, text: words.map(w => w.text.trim()).filter(Boolean).join(" ") } : segment;
  });
  return { transcript: { ...transcript, segments }, places, already, apart, wordsAdded, ...(again !== undefined && { again }) };
}

/** Apply each fix in the order the editor made them: a transcription made again reads as the one it replaced did. */
export function applyWordFixes(transcript: Transcript, fixes: readonly TranscriptWordFix[] | undefined): Transcript {
  let out = transcript;
  for (const fix of fixes ?? []) out = applyWordFix(out, fix).transcript;
  return fixes?.length ? { ...out, wordFixes: [...fixes] } : out;
}
