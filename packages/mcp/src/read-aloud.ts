/**
 * When each line of a picture is read aloud, and where it sits: what a mark that follows the voice is made of.
 *
 * Passes measured this by hand, from the words' times and boxes guessed off a frame: a mark ran five to eight seconds
 * ahead where the speaker starts a sentence again, and sat half a line low (2026-12-15). The words heard are lined up
 * with the picture's own text here, a repeated line comes back once for each time it is said, and a line's ends are
 * where its letters are.
 */
import { round2, round3 } from "./analysis.js";
import { tokens } from "./screen-reading.js";
import type { TimelineWord } from "./timeline-perception.js";

type Box = [number, number, number, number];
/** A line of text in a picture, as fractions of it, with where each letter sits across the box when that is known. */
export interface PictureLine { text: string; box: Box; at?: readonly number[] }
/** One line, or the part of it that is said, each time it is read: its place in the picture and the seconds it takes. */
export interface LineRead { line: number; text: string; box: Box; from: number; to: number }

type Heard = Pick<TimelineWord, "text" | "start" | "end">;
interface Token { token: string; line: number; from: number; to: number; before: number[] }

/** A reading holds this many words of the picture, and this many letters, so "and of the" is none. */
const MIN_WORDS = 3, MIN_LETTERS = 12;
/** Words of the picture passed over inside one reading, and words said there that it doesn't hold. A sentence begun
 * again is more of those than this: it is read twice. */
const MOST_PASSED = 6, MOST_SAID = 3;
const LONGEST_PAUSE = 2.5;
const SAME = 2, NEAR = 1.2, OTHER = -1.5, SKIP = -0.6;

const height = ({ box }: PictureLine) => box[3] - box[1];
const middle = ({ box }: PictureLine) => (box[1] + box[3]) / 2;

/** The lines a sentence can run on to from each: the next piece of the same row, or a line close below it. */
function linesBefore(lines: readonly PictureLine[], aspect: number) {
  const before = lines.map(() => [] as number[]);
  lines.forEach((line, i) => {
    let beside = -1;
    lines.forEach((other, j) => {
      if (i === j) return;
      const drop = middle(other) - middle(line), tall = Math.max(height(line), height(other));
      if (Math.abs(drop) < tall * 0.5) {
        // Fractions of the width, so a gap is measured against a line's height in the same units.
        const gap = (other.box[0] - line.box[2]) * aspect;
        if (gap > -tall && gap < tall * 4 && other.box[0] > line.box[0] && (beside < 0 || other.box[0] < lines[beside]!.box[0])) beside = j;
      } else if (drop > 0 && other.box[1] - line.box[3] < tall * 1.6 && other.box[0] < line.box[2] && other.box[2] > line.box[0]) before[j]!.push(i);
    });
    if (beside >= 0) before[beside]!.push(i);
  });
  return before;
}

/** A line's words with where each starts and ends across the picture. Letters with no measured place are spread evenly. */
function placed(line: PictureLine): Array<{ token: string; from: number; to: number }> {
  const { text, box, at } = line, n = Math.max(1, text.length), known = at?.length === text.length ? at : undefined;
  const middleOf = (i: number) => known ? known[i]! : (i + 0.5) / n;
  // A letter's place is its middle, so a word's edge is halfway to the letter beside it.
  const edge = (before: number, after: number) => before < 0 ? 0 : after >= n ? 1 : (middleOf(before) + middleOf(after)) / 2;
  const across = (share: number) => box[0] + Math.max(0, Math.min(1, share)) * (box[2] - box[0]);
  return [...text.matchAll(/[\p{L}\p{N}\p{M}]+/gu)].flatMap(m => {
    const last = m.index + m[0].length - 1;
    return tokens(m[0]).map(token => ({ token, from: across(edge(m.index - 1, m.index)), to: across(edge(last, last + 1)) }));
  });
}

function distance(a: string, b: string) {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next.push(Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1)));
    row = next;
  }
  return row[b.length]!;
}
/** The same word, or one the text reader or the transcript got a letter or two of wrong. */
function alike(a: string, b: string) {
  if (a === b) return SAME;
  const long = Math.max(a.length, b.length);
  return long >= 5 && Math.abs(a.length - b.length) <= 2 && distance(a, b) <= Math.floor(long / 4) ? NEAR : OTHER;
}

interface Pair { heard: number; page: number }

/** The best run of heard words found in order on the page, with a few skipped or misread on either side. */
function bestRun(said: ReadonlyArray<{ token: string; word: number }>, page: readonly Token[], heard: readonly Heard[], likeness: (token: string) => Float32Array, from: number, to: number): Pair[] {
  const wide = page.length, tall = to - from;
  const score = new Float32Array(tall * wide), back = new Int32Array(tall * wide).fill(-1), step = new Uint8Array(tall * wide), run = new Uint8Array(tall * wide);
  const MATCH = 1, HEARD = 2, PAGE = 3;
  let best = 0, end = -1;
  for (let i = 0; i < tall; i++) {
    const spoken = said[from + i]!, likely = likeness(spoken.token);
    const pause = i ? heard[spoken.word]!.start - heard[said[from + i - 1]!.word]!.end : 0;
    for (let p = 0; p < wide; p++) {
      const here = i * wide + p, printed = page[p]!, same = likely[p]!;
      let top = 0, by = 0, was = -1;
      if (same > 0) { top = same; by = MATCH; }
      if (i && pause <= LONGEST_PAUSE) {
        for (const q of printed.before) {
          const prior = (i - 1) * wide + q, value = score[prior]! + same;
          if (score[prior]! > 0 && value > top && (same > 0 || run[prior]! < MOST_SAID)) { top = value; by = MATCH; was = prior; }
        }
        const prior = (i - 1) * wide + p, value = score[prior]! + SKIP;
        if (score[prior]! > 0 && value > top && run[prior]! < MOST_SAID) { top = value; by = HEARD; was = prior; }
      }
      for (const q of printed.before) {
        const prior = i * wide + q, value = score[prior]! + SKIP;
        if (score[prior]! > 0 && value > top && run[prior]! < MOST_PASSED) { top = value; by = PAGE; was = prior; }
      }
      if (top <= 0) continue;
      score[here] = top; back[here] = was; step[here] = by;
      run[here] = by === MATCH && same > 0 ? 0 : (was >= 0 ? run[was]! : 0) + 1;
      if (top > best) { best = top; end = here; }
    }
  }
  const pairs: Pair[] = [];
  for (let at = end; at >= 0; at = back[at]!) {
    const i = Math.floor(at / wide), p = at % wide;
    if (step[at] === MATCH && likeness(said[from + i]!.token)[p]! > 0) pairs.push({ heard: from + i, page: p });
  }
  return pairs.reverse();
}

/** Every line of a picture each time it is read aloud, in the order it is said. `aspect` is the picture's width over its height. */
export function readAloud(words: readonly Heard[], lines: readonly PictureLine[], aspect: number): LineRead[] {
  const before = linesBefore(lines, aspect);
  const page: Token[] = [], first: number[] = [], last: number[] = [];
  lines.forEach((line, i) => {
    first.push(page.length);
    for (const word of placed(line)) page.push({ ...word, line: i, before: page.length > first[i]! ? [page.length - 1] : [] });
    last.push(page.length - 1);
  });
  // A line's first word follows the last one of each line that can run on to it, and of the one before that when a line holds no words.
  lines.forEach((_, i) => { if (last[i]! >= first[i]!) page[first[i]!]!.before = before[i]!.filter(j => last[j]! >= first[j]!).map(j => last[j]!); });
  // The tables are filled in reading order, so each line comes after those that lead into it.
  const order: number[] = [], state = new Uint8Array(lines.length);
  const visit = (i: number) => { if (state[i]) return; state[i] = 1; for (const j of before[i]!) visit(j); order.push(i); };
  lines.forEach((_, i) => visit(i));
  const place = new Map<number, number>(), sorted: Token[] = [];
  for (const i of order) for (let p = first[i]!; p <= last[i]!; p++) { place.set(p, sorted.length); sorted.push(page[p]!); }
  for (const token of sorted) token.before = token.before.map(q => place.get(q)!);

  const said = words.flatMap((w, word) => tokens(w.text).map(token => ({ token, word })));
  const known = new Map<string, Float32Array>();
  const likeness = (token: string) => {
    let row = known.get(token);
    if (!row) known.set(token, row = Float32Array.from(sorted, printed => alike(token, printed.token)));
    return row;
  };
  const runs: Pair[][] = [];
  const search = (from: number, to: number) => {
    if (to - from < MIN_WORDS || !sorted.length) return;
    const pairs = bestRun(said, sorted, words, likeness, from, to);
    if (pairs.length < MIN_WORDS || pairs.reduce((n, x) => n + said[x.heard]!.token.length, 0) < MIN_LETTERS) return;
    search(from, pairs[0]!.heard);
    runs.push(pairs);
    search(pairs.at(-1)!.heard + 1, to);
  };
  search(0, said.length);
  return runs.flatMap(pairs => lineReads(pairs, said, sorted, words, lines));
}

/** A run cut into its lines. What the page holds between two matched words is read in between them. */
function lineReads(pairs: Pair[], said: ReadonlyArray<{ token: string; word: number }>, page: readonly Token[], words: readonly Heard[], lines: readonly PictureLine[]): LineRead[] {
  const reads: Array<{ line: number; first: number; last: number; from: number; to: number }> = [];
  pairs.forEach(({ heard, page: p }, i) => {
    const word = words[said[heard]!.word]!, token = page[p]!, open = reads.at(-1), prior = pairs[i - 1];
    if (open && open.line === token.line && p > open.last) { open.last = p; open.to = word.end; return; }
    const read = { line: token.line, first: p, last: p, from: word.start, to: word.end };
    if (open && prior) {
      // The voice runs on from one line to the next: the words neither side matched belong to the end of the one and the start of the other.
      const endOf = (q: number) => { while (page[q + 1]?.line === page[q]!.line) q++; return q; };
      const startOf = (q: number) => { while (page[q - 1]?.line === page[q]!.line) q--; return q; };
      const tail = endOf(open.last), head = startOf(p), missing = tail - open.last + p - head;
      const gap = read.from - open.to;
      if (missing && missing <= MOST_PASSED) {
        const turn = open.to + gap * (tail - open.last) / missing;
        if (tail > open.last) { open.last = tail; open.to = turn; }
        if (p > head) { read.first = head; read.from = turn; }
      }
    }
    reads.push(read);
  });
  return reads.map(({ line, first, last, from, to }) => {
    const { box, text } = lines[line]!, whole = page[first - 1]?.line !== line && page[last + 1]?.line !== line;
    return { line, text: whole ? text : page.slice(first, last + 1).map(t => t.token).join(" "),
      box: (whole ? [...box] : [page[first]!.from, box[1], page[last]!.to, box[3]]).map(round3) as Box, from: round2(from), to: round2(to) };
  });
}
