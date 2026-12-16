/**
 * Marks that miss the words they are on. A highlight is placed by numbers, and one a hundredth out begins in the middle
 * of a letter, which looks right to a model going over the card: on four cards of a finished edit they began or ended
 * inside a word, and on one they sat a third of a line high (2026-12-15). Where each mark comes to rest is held against
 * the picture's own letters once the card is drawn.
 */
import { basename } from "node:path";
import type { GraphicLegibilitySample } from "@scarlet/render";
import { wordPlaces } from "@scarlet/mcp/read-aloud";
import { quote } from "./activity.js";
import { fraction, overPictures, PAST, plainPart, type LinesBetween, type PictureNotes } from "./cutLines.js";
import type { StillLine } from "./stillText.js";

type Box = NonNullable<GraphicLegibilitySample["marks"]>[number]["box"];
/** `moving` when its end never came to rest: it is still being swept across when the graphic leaves, or no two of the frames looked at agree on it. */
type Mark = NonNullable<GraphicLegibilitySample["marks"]>[number] & { moving?: true };

/** A mark in one place for less than this is on its way: wiping in, or sliding to the next words. */
const RESTS_SECONDS = 0.4;

/** Follows a graphic's marks from frame to frame, in whatever order they are drawn, to where they come to rest. */
export function restingMarks() {
  const frames = new Map<number, Mark[]>();
  return {
    observe(marks: readonly Mark[] | undefined, at: number) { frames.set(at, [...marks ?? []]); },
    /** The place each rests in, and the ones whose start does while the rest is swept on. A few `sampled` frames say nothing of the time between them: a place seen on two of them is held. */
    list(duration: number, sampled = false): Mark[] {
      const times = [...frames.keys()].sort((a, b) => a - b), least = sampled ? 2 : 1, seconds = sampled ? 0 : Math.min(RESTS_SECONDS, duration / 2);
      // One frame says where a mark is, not whether it is still going.
      if (sampled && times.length === 1) return frames.get(times[0]!)!.map(mark => ({ ...mark, moving: true as const }));
      const whole = new Map<string, { mark: Mark; seconds: number; frames: number }>(), starts: typeof whole = new Map();
      const startOf = ({ path, box: [left, top, , bottom] }: Mark) => [path, ...[left, top, bottom].map(n => n.toFixed(4))].join("|");
      for (const [i, at] of times.entries()) for (const mark of frames.get(at)!) for (const [seen, key] of [[whole, `${startOf(mark)}|${mark.box[2].toFixed(4)}`], [starts, startOf(mark)]] as const) {
        const known = seen.get(key);
        seen.set(key, { mark, seconds: (known?.seconds ?? 0) + (times[i + 1] ?? duration) - at, frames: (known?.frames ?? 0) + 1 });
      }
      const held = (seen: typeof whole) => [...seen.values()].filter(m => m.frames >= least && m.seconds >= seconds).map(m => m.mark);
      const rested = held(whole), known = new Set(rested.map(startOf));
      return [...rested, ...held(starts).filter(mark => !known.has(startOf(mark))).map(mark => ({ ...mark, moving: true as const }))];
    },
  };
}

/** How many of its line's letters into a word an edge must be, from either end of it: less is the reader's own margin. The word's own letters say less, being narrow in “will” and wide in “mom”. */
const LETTERS_IN = 0.45;
/** How many letters past the end of its line an edge must be, where the other edge fits the words. A little air is a design's own; one ran on a third past a post's only line, and one began out in the margin (2026-12-16). */
const LETTERS_OUT = 2.5;

export interface OffMark {
  /** The letters it covers. */
  over: string;
  /** Each edge inside a word: where it would take the whole word, and where it would leave it out. */
  edges: Array<{ side: "left" | "right"; word: string; whole: number; without: number }>;
  /** The line it sits too high or low over, and how far, in lines. */
  row?: { top: number; bottom: number; off: number };
  /** The edge out past the end of the line, how many letters, and where the line ends. */
  out?: { side: "left" | "right"; letters: number; end: number };
}

/** How a mark misses the words of `lines` under it. Undefined when it fits them, covers several lines, or is on none. Where it is `moving`, its end is nowhere yet. */
export function offMark([left, top, right, bottom]: Box, lines: readonly StillLine[], moving = false): OffMark | undefined {
  const middle = ({ box: [, t, , b] }: StillLine) => (t + b) / 2;
  const shared = ({ box: [l, t, r, b] }: StillLine) => Math.max(0, Math.min(bottom, b) - Math.max(top, t)) * Math.max(0, Math.min(right, r) - Math.max(left, l));
  const main = lines.reduce<StillLine | undefined>((best, line) => shared(line) > (best ? shared(best) : 0) ? line : best, undefined);
  if (!main) return undefined;
  const [, t, , b] = main.box, tall = b - t, mark = bottom - top;
  // An underline has no height to compare, and a block over several lines is meant to run past their ends.
  if (mark < 0.4 * tall || mark > 2 * tall) return undefined;
  // The reader can find a row in pieces.
  const row = lines.filter(line => Math.abs(middle(line) - middle(main)) < 0.4 * tall).sort((x, y) => x.box[0] - y.box[0]);
  const words = row.flatMap(line => {
    const printed = [...line.text.matchAll(/[\p{L}\p{N}\p{M}]+/gu)], letter = (line.box[2] - line.box[0]) / line.text.length, margin = LETTERS_IN * letter;
    return wordPlaces(line).map(place => ({ ...place, letter, margin, line: line.box, word: printed.find(p => p[0].toLowerCase().startsWith(place.token))?.[0] ?? place.token }));
  });
  const edges: OffMark["edges"] = [];
  for (const [side, x] of [["left", left], ...(moving ? [] : [["right", right] as const])] as const) {
    const i = words.findIndex(({ from, to, margin }) => x > from + margin && x < to - margin);
    if (i < 0) continue;
    const { word, from, to } = words[i]!, next = words[i + 1], prior = words[i - 1];
    edges.push(side === "left" ? { side, word, whole: from, without: next ? (to + next.from) / 2 : to } : { side, word, whole: to, without: prior ? (prior.to + from) / 2 : from });
  }
  const off = ((top + bottom) - (t + b)) / 2 / tall, covered = Math.max(0, Math.min(bottom, b) - Math.max(top, t)) / tall;
  const misses = mark >= 0.8 * tall && covered < 0.85 && Math.abs(off) > 0.2;
  // Both ends out are the design's own room, or a bar as wide as its column. One out where the other fits was meant for the words.
  const on = words.filter(({ from, to }) => to > left && from < right), first = on[0], last = on.at(-1);
  const ends = first && last && !moving ? [{ side: "left" as const, letters: (first.line[0] - left) / first.letter, end: first.line[0] }, { side: "right" as const, letters: (right - last.line[2]) / last.letter, end: last.line[2] }] : [];
  const out = ends.find((end, i) => end.letters > LETTERS_OUT && ends[1 - i]!.letters < 1);
  if (!edges.length && !misses && !out) return undefined;
  const over = row.map(({ text, box: [l, , r], at }) => [...text].filter((_, i) => { const x = l + (at.length === text.length ? at[i]! : (i + 0.5) / text.length) * (r - l); return x >= left && x <= right; }).join("")).join(" ").trim();
  return { over, edges, ...(misses && { row: { top: t, bottom: b, off } }), ...(out && { out }) };
}

/** Marks looked at, and notes given: a page with more off than this is out all over. */
const MOST_MARKS = 24, MOST_NOTES = 4;

/** Say which of a graphic's resting `marks` cut through a word, run on past the words or sit off their line, and where the words are. */
export async function offMarkNotes(folder: string, marks: readonly Mark[], signal: AbortSignal, linesBetween: LinesBetween): Promise<PictureNotes> {
  const notes: string[] = [], pictures = new Map<string, { path: string; on: Mark[] }>();
  for (const mark of marks.slice(0, MOST_MARKS)) {
    if (!pictures.has(mark.path)) pictures.set(mark.path, { path: mark.path, on: [] });
    pictures.get(mark.path)!.on.push(mark);
  }
  const unread = await overPictures(folder, pictures.values(), signal, async (file, { on }) => {
    const size = on[0]!, told = (n: number) => fraction(n, size.height), seen = new Set<string>();
    // Marks close together are read in one go. Far apart on a long page, what lies between them isn't read.
    const stretches: Array<{ top: number; bottom: number }> = [], near = 2 * PAST * size.width / size.height;
    for (const { box: [, top, , bottom] } of [...on].sort((a, b) => a.box[1] - b.box[1])) {
      const last = stretches.at(-1);
      if (last && top - last.bottom < near) last.bottom = Math.max(last.bottom, bottom);
      else stretches.push({ top, bottom });
    }
    for (const { box, moving } of on) {
      const { top, bottom } = stretches.find(s => s.top <= box[1] && s.bottom >= box[3])!;
      const off = offMark(box, await linesBetween(file, size, Math.max(0, top), Math.min(1, bottom)), moving), key = box.map(told).join();
      if (!off || seen.has(key)) continue;
      seen.add(key);
      if (off.out) {
        // Marks on several lines that end together were made for the column, and what the reader passed over, such as an emoji, can be meant.
        const { side, end } = off.out, at = side === "left" ? 0 : 2, tall = box[3] - box[1], air = Math.abs(box[at] - end) / off.out.letters / 4;
        const column = on.some(m => Math.abs(m.box[at] - box[at]) < 0.002 && Math.abs(m.box[1] - box[1]) > tall / 2);
        const strip = [side === "left" ? box[0] : end + air, box[1] + tall / 5, side === "left" ? end - air : box[2], box[3] - tall / 5] as const;
        if (column || !await plainPart(file, size, strip, signal)) delete off.out;
        if (!off.out && !off.edges.length && !off.row) continue;
      }
      const said = [...(off.out ? [off.out.side === "left" ? `it starts ${Math.round(off.out.letters)} letters before them, over nothing (they start at ${told(off.out.end)})` : `it runs on ${Math.round(off.out.letters)} letters past them, over nothing (they end at ${told(off.out.end)})`] : []), ...off.edges.map(e => `its ${e.side} edge goes through “${e.word}” (at ${told(e.whole)} the word is marked whole, at ${told(e.without)} it is left out)`),
        ...(off.row ? [`it sits ${Math.abs(off.row.off).toFixed(1)} of a line too ${off.row.off < 0 ? "high" : "low"} (the words run from ${told(off.row.top)} to ${told(off.row.bottom)} down the picture, the highlight from ${told(box[1])} to ${told(box[3])})`] : [])];
      notes.push(`The highlight over ${quote(off.over, 60)} in ${basename(file)} is off its words: ${said.join(", and ")}. These are fractions of the whole picture; screen_reading with \`picture\` and \`locate\` finds any words' place.`);
    }
  });
  return { notes: notes.length > MOST_NOTES ? [...notes.slice(0, MOST_NOTES), `${notes.length - MOST_NOTES} more highlights are off their words the same way.`] : notes, ...(unread && { unread }) };
}
