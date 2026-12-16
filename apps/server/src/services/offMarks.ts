/**
 * Marks that miss the words they are on. A highlight is placed by numbers, and one a hundredth out begins in the middle
 * of a letter, which looks right to a model going over the card: on four cards of a finished edit they began or ended
 * inside a word, and on one they sat a third of a line high (2026-12-15). Where each mark comes to rest is held against
 * the picture's own letters once the card is drawn.
 */
import { basename } from "node:path";
import type { GraphicImageSample, GraphicLegibilitySample } from "@scarlet/render";
import type { GraphicHighlight } from "@scarlet/shared";
import { wordPlaces } from "@scarlet/mcp/read-aloud";
import { quote } from "./activity.js";
import { fraction, overPictures, PAST, plainPart, type LinesBetween, type PictureNotes } from "./cutLines.js";
import type { StillLine } from "./stillText.js";

type Box = NonNullable<GraphicLegibilitySample["marks"]>[number]["box"];
/** `moving` when its end never came to rest: it is still being swept across when the graphic leaves, or no two of the frames looked at agree on it. */
type Mark = NonNullable<GraphicLegibilitySample["marks"]>[number] & { moving?: true };

/** What an element shows of a picture in one frame. */
type View = Pick<GraphicImageSample, "path" | "image" | "opacity" | "turned" | "sourceLeft" | "sourceTop" | "sourceRight" | "sourceBottom">;

/** A mark in one place for less than this is on its way: wiping in, or sliding to the next words. */
const RESTS_SECONDS = 0.4;
/** One that comes on all at once, within this of its place coming into view, is part of the picture. Any other is timed: to the voice, as a rule. */
const WITH_PICTURE_SECONDS = 0.4, SWEPT_SECONDS = 0.2;
/** A page dimmed so that its lit line stands out still shows at this strength. A mark is seen from half of it, so one that fades in with its page comes on soon after. */
const DIMMED = 0.3;

const startOf = ({ path, box: [left, top, , bottom] }: Mark) => [path, ...[left, top, bottom].map(n => n.toFixed(4))].join("|");
const wholeOf = (mark: Mark) => `${startOf(mark)}|${mark.box[2].toFixed(4)}`;
/** How much of a place in its picture an element shows. */
const shares = ({ sourceLeft = 0, sourceTop = 0, sourceRight = 1, sourceBottom = 1 }: View, [left, top, right, bottom]: Box) =>
  Math.max(0, Math.min(right, sourceRight) - Math.max(left, sourceLeft)) * Math.max(0, Math.min(bottom, sourceBottom) - Math.max(top, sourceTop));

/** Follows a graphic's marks from frame to frame, in whatever order they are drawn, to where they come to rest. */
export function restingMarks() {
  const frames = new Map<number, Mark[]>(), views = new Map<number, View[]>();
  let came: { starts: Map<string, { at: number; mark: Mark }>; wholes: Map<string, number> } | undefined;
  /** Since when the element a mark is on has shown the mark's place, up to `at` and with no break. A page can scroll to its lit line, or have a blurred copy of itself behind it, so when the picture first shows says little. */
  const inView = ({ path, image, box }: Mark, at: number): number => {
    const times = [...views.keys()].sort((a, b) => b - a);
    const share = (time: number) => Math.max(0, ...views.get(time)!.filter(view => view.path === path && view.image === image).map(view => shares(view, box)));
    const most = Math.max(0, ...times.map(share));
    let since = at;
    for (const time of times.filter(t => t <= at)) { if (!most || share(time) < most / 2) break; since = time; }
    return since;
  };
  /** The first frame from which no copy of the picture shows the mark's place at half the strength it had at `lit`: the card has faded, or the page has gone on. Undefined where the last frame shows it. */
  const goneAt = ({ path, box }: Mark, lit: number): number | undefined => {
    const times = [...views.keys()].sort((a, b) => a - b);
    const strength = (time: number) => Math.max(0, ...(views.get(time) ?? []).filter(view => view.path === path).map(view => shares(view, box) * (view.opacity ?? 1)));
    const half = strength(lit) / 2;
    return half > 0 ? times[times.findLastIndex(time => strength(time) >= half) + 1] : undefined;
  };
  return {
    observe(marks: readonly Mark[] | undefined, at: number) { frames.set(at, [...marks ?? []]); },
    /** What the graphic's pictures show in the same frame, for whether a mark comes on with its own. No mark is seen on one that lies turned. */
    shown(samples: readonly View[], at: number) { views.set(at, samples.filter(({ opacity = 1, turned }) => opacity > DIMMED && !turned)); },
    /** When a mark that rests comes on, when it reaches the end of its words and when those are gone, once every frame has been seen. Undefined for one that is simply there with its picture. */
    timed(mark: Mark): { from: number; to: number; until?: number } | undefined {
      if (!came) {
        came = { starts: new Map(), wholes: new Map() };
        for (const at of [...frames.keys()].sort((a, b) => b - a)) for (const m of frames.get(at)!) { came.starts.set(startOf(m), { at, mark: m }); came.wholes.set(wholeOf(m), at); }
      }
      const first = came.starts.get(startOf(mark)), to = came.wholes.get(wholeOf(mark));
      if (!first || to === undefined) return undefined;
      const { at: from, mark: seen } = first;
      if (to - from <= SWEPT_SECONDS && from - inView(seen, from) <= WITH_PICTURE_SECONDS) return undefined;
      const until = goneAt(mark, to);
      return { from, to, ...(until !== undefined && { until }) };
    },
    /** The place each rests in, and the ones whose start does while the rest is swept on. A few `sampled` frames say nothing of the time between them: a place seen on two of them is held. */
    list(duration: number, sampled = false): Mark[] {
      const times = [...frames.keys()].sort((a, b) => a - b), least = sampled ? 2 : 1, seconds = sampled ? 0 : Math.min(RESTS_SECONDS, duration / 2);
      // One frame says where a mark is, not whether it is still going.
      if (sampled && times.length === 1) return frames.get(times[0]!)!.map(mark => ({ ...mark, moving: true as const }));
      const whole = new Map<string, { mark: Mark; seconds: number; frames: number }>(), starts: typeof whole = new Map();
      for (const [i, at] of times.entries()) for (const mark of frames.get(at)!) for (const [seen, key] of [[whole, wholeOf(mark)], [starts, startOf(mark)]] as const) {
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
/** How many lines of nothing a mark too tall for one line must cover on one side of its words, where the other side fits them. */
const LINES_OUT = 1.5, LINES_FIT = 0.75;

export interface OffMark {
  /** The letters it covers. */
  over: string;
  /** Each edge inside a word: where it would take the whole word, and where it would leave it out. */
  edges: Array<{ side: "left" | "right"; word: string; whole: number; without: number }>;
  /** The line it sits too high or low over, and how far, in lines. */
  row?: { top: number; bottom: number; off: number };
  /** The edge out past the end of the line, how many letters, and where the line ends. */
  out?: { side: "left" | "right"; letters: number; end: number };
  /** The lines it covers above or below its words, of a mark over two lines tall, and where the words run. */
  room?: { side: "above" | "below"; lines: number; top: number; bottom: number };
}

const middle = ({ box: [, top, , bottom] }: StillLine) => (top + bottom) / 2;
/** The line a mark is on, in the pieces the reader found it in. Undefined when it covers several lines, or is on none. */
function lineUnder([left, top, right, bottom]: Box, lines: readonly StillLine[]): { main: StillLine; row: StillLine[] } | undefined {
  const shared = ({ box: [l, t, r, b] }: StillLine) => Math.max(0, Math.min(bottom, b) - Math.max(top, t)) * Math.max(0, Math.min(right, r) - Math.max(left, l));
  const main = lines.reduce<StillLine | undefined>((best, line) => shared(line) > (best ? shared(best) : 0) ? line : best, undefined);
  if (!main) return undefined;
  const tall = main.box[3] - main.box[1], mark = bottom - top;
  // An underline has no height to compare, and a block over several lines is meant to run past their ends.
  if (mark < 0.4 * tall || mark > 2 * tall) return undefined;
  return { main, row: lines.filter(line => Math.abs(middle(line) - middle(main)) < 0.4 * tall).sort((x, y) => x.box[0] - y.box[0]) };
}
/** How a mark over two lines tall misses the lines it is on: it fits them on one side, and on the other goes on over as much again of the page, as one laid by the numbers of a line further up does. */
function roomOver(box: Box, lines: readonly StillLine[]): OffMark | undefined {
  const [left, top, right, bottom] = box;
  const on = lines.filter(({ box: [l, t, r, b] }) => Math.min(right, r) > Math.max(left, l) && Math.min(bottom, b) - Math.max(top, t) > 0.4 * (b - t));
  if (!on.length) return undefined;
  const tall = on.map(({ box: [, t, , b] }) => b - t).sort((a, b) => a - b)[on.length >> 1]!, first = Math.min(...on.map(line => line.box[1])), last = Math.max(...on.map(line => line.box[3]));
  const above = (first - top) / tall, below = (bottom - last) / tall, side = above > below ? "above" : "below";
  if (Math.max(above, below) < LINES_OUT || Math.min(above, below) > LINES_FIT) return undefined;
  const rows = [...on].sort((a, b) => Math.abs(middle(a) - middle(b)) < 0.4 * tall ? a.box[0] - b.box[0] : middle(a) - middle(b));
  return { over: lettersUnder(box, rows), edges: [], room: { side, lines: Math.max(above, below), top: first, bottom: last } };
}
/**
 * The line a sentence goes on to where a mark stops with its own line in the middle of one, and no mark is on it: “…solve
 * problems related to” was lit, and “cryptography.” under it never was (2026-12-16). Only one that starts in lower case,
 * as tall, right under it: a post's date, a byline or the next cell of a table goes on from nothing.
 */
export function goesOnTo(box: Box, lines: readonly StillLine[], marks: readonly Box[]): string | undefined {
  const under = lineUnder(box, lines);
  const end = under?.row.filter(line => line.box[0] < box[2] && line.box[2] > box[0]).at(-1), start = under?.row[0];
  if (!end || !start) return undefined;
  const letter = (end.box[2] - end.box[0]) / end.text.length, tall = end.box[3] - end.box[1];
  if (box[2] < end.box[2] - letter || box[2] > end.box[2] + LETTERS_OUT * letter || /[.!?:;…]["'”’)\]]*\s*$/u.test(end.text)) return undefined;
  const next = lines.filter(({ text, box: [l, t, , b] }) => /^\p{Ll}/u.test(text) && t > end.box[3] - 0.3 * tall && t < end.box[3] + 0.9 * tall
    && b - t > 0.75 * tall && b - t < 1.33 * tall && Math.abs(l - start.box[0]) < 4 * letter).sort((a, b) => a.box[1] - b.box[1])[0];
  if (!next || marks.some(([l, t, r, b]) => l < next.box[2] && r > next.box[0] && Math.min(b, next.box[3]) - Math.max(t, next.box[1]) > 0.4 * (next.box[3] - next.box[1]))) return undefined;
  return next.text;
}
/** The letters of a row between a mark's ends. */
const lettersUnder = ([left, , right]: Box, row: readonly StillLine[]) => row.map(({ text, box: [l, , r], at }) =>
  [...text].filter((_, i) => { const x = l + (at.length === text.length ? at[i]! : (i + 0.5) / text.length) * (r - l); return x >= left && x <= right; }).join("")).join(" ").trim();

/** How a mark misses the words of `lines` under it. Undefined when it fits them, covers several lines, or is on none. Where it is `moving`, its end is nowhere yet. */
export function offMark(box: Box, lines: readonly StillLine[], moving = false): OffMark | undefined {
  const under = lineUnder(box, lines);
  if (!under) return roomOver(box, lines);
  const { main, row } = under, [left, top, right, bottom] = box, [, t, , b] = main.box, tall = b - t, mark = bottom - top;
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
  return { over: lettersUnder(box, row), edges, ...(misses && { row: { top: t, bottom: b, off } }), ...(out && { out }) };
}

const round2 = (n: number) => Math.round(n * 100) / 100;
/** Marks looked at, and notes given: a page with more off than this is out all over. */
const MOST_MARKS = 24, MOST_NOTES = 4, MOST_OPEN = 2;

/** Say which of a graphic's resting `marks` cut through a word, run on past the words, sit off their line or stop short of their sentence, and where the words are. The `timed` ones come back with their words, for whoever knows when those are said. */
export async function offMarkNotes(folder: string, marks: readonly Mark[], signal: AbortSignal, linesBetween: LinesBetween, timed?: (mark: Mark) => { from: number; to: number; until?: number } | undefined): Promise<PictureNotes & { highlights?: GraphicHighlight[] }> {
  const notes: string[] = [], open: string[] = [], highlights: GraphicHighlight[] = [], pictures = new Map<string, { path: string; on: Mark[] }>();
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
    for (const mark of on) {
      const { box, moving } = mark, { top, bottom } = stretches.find(s => s.top <= box[1] && s.bottom >= box[3])!, lines = await linesBetween(file, size, Math.max(0, top), Math.min(1, bottom));
      const when = timed?.(mark), text = when && lettersUnder(box, lineUnder(box, lines)?.row ?? []);
      if (when && text) highlights.push({ picture: basename(file), text, from: round2(when.from), to: round2(when.to), ...(when.until !== undefined && { until: round2(when.until) }) });
      const off = offMark(box, lines, moving), key = box.map(told).join();
      if (seen.has(key)) continue;
      seen.add(key);
      const next = moving ? undefined : goesOnTo(box, lines, marks.filter(m => m !== mark && m.path === mark.path).map(m => m.box));
      if (next) open.push(`The highlight over ${quote(lettersUnder(box, lineUnder(box, lines)!.row), 60)} in ${basename(file)} stops with its line in the middle of a sentence, which goes on to a line with none: ${quote(next, 60)}. If the voice reads on, that line needs one too.`);
      if (!off) continue;
      if (off.out) {
        // Marks on several lines that end together were made for the column, and what the reader passed over, such as an emoji, can be meant.
        const { side, end } = off.out, at = side === "left" ? 0 : 2, tall = box[3] - box[1], air = Math.abs(box[at] - end) / off.out.letters / 4;
        const column = on.some(m => Math.abs(m.box[at] - box[at]) < 0.002 && Math.abs(m.box[1] - box[1]) > tall / 2);
        const strip = [side === "left" ? box[0] : end + air, box[1] + tall / 5, side === "left" ? end - air : box[2], box[3] - tall / 5] as const;
        if (column || !await plainPart(file, size, strip, signal)) delete off.out;
        if (!off.out && !off.edges.length && !off.row) continue;
      }
      if (off.room) {
        // What it covers there can be meant: a picture, or lines the reader passed over.
        const { side, lines: much, top: first, bottom: last } = off.room, air = Math.max(first - box[1], box[3] - last) / much / 4;
        if (!await plainPart(file, size, side === "above" ? [box[0], box[1], box[2], first - air] : [box[0], last + air, box[2], box[3]], signal)) continue;
      }
      const said = [...(off.out ? [off.out.side === "left" ? `it starts ${Math.round(off.out.letters)} letters before them, over nothing (they start at ${told(off.out.end)})` : `it runs on ${Math.round(off.out.letters)} letters past them, over nothing (they end at ${told(off.out.end)})`] : []), ...off.edges.map(e => `its ${e.side} edge goes through “${e.word}” (at ${told(e.whole)} the word is marked whole, at ${told(e.without)} it is left out)`),
        ...(off.room ? [`it covers ${Math.round(off.room.lines)} lines of nothing ${off.room.side} them (the words run from ${told(off.room.top)} to ${told(off.room.bottom)} down the picture, the highlight from ${told(box[1])} to ${told(box[3])})`] : []),
        ...(off.row ? [`it sits ${Math.abs(off.row.off).toFixed(1)} of a line too ${off.row.off < 0 ? "high" : "low"} (the words run from ${told(off.row.top)} to ${told(off.row.bottom)} down the picture, the highlight from ${told(box[1])} to ${told(box[3])})`] : [])];
      notes.push(`The highlight over ${quote(off.over, 60)} in ${basename(file)} is off its words: ${said.join(", and ")}. These are fractions of the whole picture; screen_reading with \`picture\` and \`locate\` finds any words' place.`);
    }
  });
  const off = notes.length > MOST_NOTES ? [...notes.slice(0, MOST_NOTES), `${notes.length - MOST_NOTES} more highlights are off their words the same way.`] : notes;
  return { notes: [...off, ...open.slice(0, MOST_OPEN)], ...(highlights.length && { highlights: highlights.sort((a, b) => a.from - b.from) }), ...(unread && { unread }) };
}
