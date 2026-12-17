/**
 * Where on screen the speaker reads aloud, and when.
 *
 * A framing pass has to know when the speaker is reading a passage off the screen (push in on it) and when they are
 * demoing (show the whole pane). The words heard and the text on screen are both measured, but matching one against
 * the other by hand across a whole edit is work a model skips: a pass that wrote every framing in one bulk edit never
 * looked (2026-11-17). This lines the two up on a version of the edit.
 */
import { clipEnd, sourceAt, type MediaClip, type Timeline } from "@scarlet/timeline";
import { round2, round3 } from "./analysis.js";
import type { TimelineWord } from "./timeline-perception.js";

export interface ScreenLine { start: number; end: number; text: string; box: [number, number, number, number] }

export interface ScreenReading {
  /** Timeline seconds from the first matched word's start to the last one's end. */
  from: number; to: number;
  /** The recording whose picture holds the text. */
  mediaId: string;
  /** Its source seconds over the reading. */
  source: [number, number];
  /** The heard words in order, as transcribed. */
  said: string;
  /** How many of them were found on screen. */
  matched: number;
  /** The most of them found one after another. */
  longest: number;
  /** The lines they were found on, top to bottom. */
  lines: Array<{ text: string; box: [number, number, number, number] }>;
  /** The area those lines cover, as fractions of the source picture. */
  box: [number, number, number, number];
  /** The web address a browser shows above them while they are read: most likely the page they are on. */
  page?: string;
}

/** A run must hold this many consecutive words found in the same order on screen. */
const MIN_RUN = 3;
/** And this many letters, so "and of the" on a page is no reading. */
const MIN_LETTERS = 12;
/** Text read once a second can be on screen up to a second either side of where its span says. */
const SLACK = 1;
/** Runs this close in the edit, with no more heard words between, are one reading. */
const JOIN_SECONDS = 2.5, JOIN_WORDS = 6;

export const tokens = (text: string) => text.toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "")
  .split(/[^a-z0-9]+/).filter(Boolean);

/** A web address as a browser shows it: a dotted name and a path, or the name alone for a site's first page. */
const ADDRESS = /(?<![@\w.-])(https?:\/\/)?(?:[a-z0-9-]+\.)+([a-z]{2,})(\/\S*)?/i;
/** What a name with no path ends in when it is a site's: "Settings.tsx" and "alpha.ts" are files. */
const SITE_ENDINGS = new Set("com org net io ai dev co gov edu app me tv news info blog xyz tech us uk ca eu de fr".split(" "));
/** And what one ends in when it is a file's, path or not: "Node.js/React", "README.md/CHANGELOG.md". */
const FILE_ENDINGS = new Set("js jsx ts tsx json html css txt pdf csv md py go cpp yml yaml toml swift java php xml png jpg jpeg gif svg mp4 mov zip doc docx xls xlsx ppt pptx".split(" "));
/** An address bar holds nothing else but its buttons, which can be read as a letter or two. A line with more is a sentence or a search suggestion. */
const BAR_LETTERS = 6;
/** How far down the picture an address bar is looked for, and how far apart two windows' bars can sit to count as side by side. */
const BAR_REACH = 0.3, SAME_ROW = 0.03;
/** How far under a tab's name its bar sits, and how level two bars are when there are tabs to tell them from. */
const UNDER_TAB = 0.06, LEVEL = 0.012;

/** The address in a browser's bar, when a line of a screen's text reads as one. */
function addressIn(text: string): string | undefined {
  const found = ADDRESS.exec(text);
  if (!found) return undefined;
  const [address, scheme, ending, path] = found, kind = ending!.toLowerCase();
  if (!scheme && (FILE_ENDINGS.has(kind) || (!path && !SITE_ENDINGS.has(kind)))) return undefined;
  if (tokens(text.replace(address, " ").replace(/\bnot secure\b/i, " ")).join("").length > BAR_LETTERS) return undefined;
  return address.slice(0, 200);
}

interface Bar { address: string; top: number; left: number; during: number }

/** Of the addresses up at once, the topmost window's. */
function topRow(bars: readonly Bar[]): Bar[] {
  // A tab can be named like a site ("Cal.com"), right over the bar with the page's address: the bar is the one with a path.
  const highest = Math.min(...bars.map(b => b.top)), whole = bars.filter(b => b.top <= highest + UNDER_TAB && b.address.includes("/"));
  const top = Math.min(...(whole.length ? whole : bars).map(b => b.top));
  return bars.filter(b => Math.abs(b.top - top) <= (whole.length ? LEVEL : SAME_ROW));
}

/**
 * The addresses that stand where the browser's bar does. A bar keeps its height on the screen while one page after
 * another shows in it; a link in a chat or in notes beside the page holds the one address. So a height with fewer than
 * half the different addresses of the fullest one holds links.
 */
function inBar<T extends Pick<Bar, "address" | "top">>(found: readonly T[]): T[] {
  const pages = found.map(b => new Set(found.filter(o => Math.abs(o.top - b.top) <= LEVEL).map(o => o.address.toLowerCase())).size);
  const most = Math.max(...pages);
  return found.filter((_, i) => pages[i]! * 2 >= most);
}

/** The address a recording's browser shows at a source second, or undefined where none does. Undefined altogether for a recording that never shows one. */
export function addressReader(lines: readonly ScreenLine[]): ((second: number) => string | undefined) | undefined {
  const bars = inBar(lines.flatMap(l => {
    const address = l.box[1] <= BAR_REACH ? addressIn(l.text) : undefined;
    return address ? [{ address, start: l.start, end: l.end, top: l.box[1], left: Math.round(l.box[0] / 0.05) }] : [];
  }));
  if (!bars.length) return undefined;
  // Of two windows side by side, the left one's. A tab switched there leaves both addresses beside that second: the one up in it is the page's.
  return second => topRow(bars.filter(b => b.start - SLACK <= second && second <= b.end + SLACK)
    .map(b => ({ ...b, during: Math.min(0, second - b.start, b.end - second) }))).sort((a, b) => b.during - a.during || a.left - b.left)[0]?.address;
}

/**
 * The page a passage is read from, by the browser's bar above it. A visual pass searched the web for pages the speaker
 * had open (33 searches in one edit), and the closing check couldn't tell a passage read off a source from the speaker's
 * own script (2026-12-15). What stands above a passage is evidence, not proof: a window with no bar of its own beside
 * the browser reads as the browser's page.
 */
function pageAt(lines: readonly ScreenLine[], [from, to]: readonly [number, number], box: ScreenLine["box"]): string | undefined {
  const bars = lines.flatMap(l => {
    // Up when the reading starts, above the passage, and of a window that doesn't begin past it.
    if (l.start - SLACK > from || l.end + SLACK < from || l.box[3] > box[1] + 0.01 || l.box[1] > BAR_REACH || l.box[0] >= box[2]) return [];
    const address = addressIn(l.text);
    return address ? [{ address, top: l.box[1], left: Math.round(l.box[0] / 0.05), during: Math.min(l.end, to) - Math.max(l.start, from) }] : [];
  });
  const row = topRow(bars);
  // A tab switched as the reading starts leaves both addresses beside its first word: the page's is the one that stays.
  // Of two windows side by side, the passage is under the bar nearest its left.
  const stays = Math.max(...row.map(b => b.during)) - SLACK;
  return row.filter(b => b.during >= stays).sort((a, b) => b.left - a.left || b.during - a.during)[0]?.address;
}

interface Played { clip: MediaClip; mediaId: string }

/** The clips of these recordings' pictures that play, in timeline order. */
function pictureClips(tl: Timeline, mediaIds: ReadonlySet<string>): Played[] {
  return tl.tracks.filter(t => t.kind === "video" && !t.hidden)
    .flatMap(t => t.clips.filter((c): c is MediaClip => c.kind === "media" && c.enabled !== false && mediaIds.has(c.mediaId)))
    .map(clip => ({ clip, mediaId: clip.mediaId }))
    .sort((a, b) => a.clip.timelineIn - b.clip.timelineIn);
}

/**
 * The readings on a version: runs of heard words found, in order, in the text on screen of a recording whose picture
 * plays as they are said. `lines` holds each recording's screen text in source seconds.
 */
export function screenReadings(tl: Timeline, words: readonly TimelineWord[], lines: ReadonlyMap<string, readonly ScreenLine[]>): ScreenReading[] {
  const played = pictureClips(tl, new Set(lines.keys()));
  if (!played.length) return [];
  return readingsAt(words, lines, t => played.filter(({ clip }) => t >= clip.timelineIn && t < clipEnd(clip))
    .map(({ clip, mediaId }) => ({ mediaId, source: (x: number) => sourceAt(clip, x), end: clipEnd(clip) })));
}

/** Where a recording's text could be read at a moment of the video: its source second there, and the video time it stops playing on. */
export interface ReadPlace { mediaId: string; source: (t: number) => number; end: number }

/**
 * The readings among these words: runs of heard words found, in order, in the text a recording shows where `at` places
 * it as they are said, on picture or not.
 */
export function readingsAt(words: ReadonlyArray<Pick<TimelineWord, "text" | "start" | "end">>, lines: ReadonlyMap<string, readonly ScreenLine[]>, at: (t: number) => ReadPlace[]): ScreenReading[] {
  const heard = words.map(w => ({ ...w, tokens: tokens(w.text) })).filter(w => w.tokens.length);
  // Each heard token, with the word it came from.
  const stream = heard.flatMap((w, word) => w.tokens.map(token => ({ token, word })));
  const tokenized = new Map([...lines].map(([id, spans]) => [id, spans.map(s => ({ ...s, tokens: tokens(s.text) }))]));

  type Run = { mediaId: string; first: number; last: number; source: [number, number]; lines: Set<number> };
  const runs: Run[] = [];
  let i = 0;
  while (i < stream.length) {
    const w = heard[stream[i]!.word]!;
    const t = (w.start + w.end) / 2;
    let best: { length: number; run: Run } | undefined;
    for (const { mediaId, source, end } of at(t)) {
      const s = source(t);
      const spans = tokenized.get(mediaId);
      if (!spans) continue;
      // What is on screen as the word is said, read top to bottom, left to right: a sentence runs on to the next line.
      const shown = spans.map((span, index) => ({ span, index })).filter(({ span }) => span.start - SLACK <= s && s <= span.end + SLACK)
        .sort((a, b) => a.span.box[1] - b.span.box[1] || a.span.box[0] - b.span.box[0]);
      const page = shown.flatMap(({ span, index }) => span.tokens.map(token => ({ token, line: index })));
      for (let p = 0; p < page.length; p++) {
        if (page[p]!.token !== stream[i]!.token) continue;
        let k = 0;
        while (i + k < stream.length && p + k < page.length && page[p + k]!.token === stream[i + k]!.token) k++;
        const letters = stream.slice(i, i + k).reduce((n, x) => n + x.token.length, 0);
        if (k < MIN_RUN || letters < MIN_LETTERS || (best && best.length >= k)) continue;
        const lastWord = heard[stream[i + k - 1]!.word]!;
        best = { length: k, run: { mediaId, first: stream[i]!.word, last: stream[i + k - 1]!.word,
          source: [source(w.start), source(Math.min(lastWord.end, end))],
          lines: new Set(page.slice(p, p + k).map(x => x.line)) } };
      }
    }
    if (best) { runs.push(best.run); i += best.length; } else i++;
  }

  // Runs of one passage, read with a word or a pause between, are one reading.
  const joined: Run[] = [];
  for (const run of runs) {
    const prev = joined.at(-1);
    if (prev && prev.mediaId === run.mediaId && run.first - prev.last <= JOIN_WORDS && heard[run.first]!.start - heard[prev.last]!.end <= JOIN_SECONDS) {
      prev.last = run.last; prev.source[1] = run.source[1];
      for (const l of run.lines) prev.lines.add(l);
    } else joined.push({ ...run, source: [...run.source], lines: new Set(run.lines) });
  }

  return joined.map(run => {
    const spans = [...run.lines].map(l => lines.get(run.mediaId)![l]!).sort((a, b) => a.box[1] - b.box[1] || a.box[0] - b.box[0]);
    const box: [number, number, number, number] = [Math.min(...spans.map(s => s.box[0])), Math.min(...spans.map(s => s.box[1])),
      Math.max(...spans.map(s => s.box[2])), Math.max(...spans.map(s => s.box[3]))];
    const said = heard.slice(run.first, run.last + 1);
    const found = runs.filter(r => r.mediaId === run.mediaId && r.first >= run.first && r.last <= run.last).map(r => r.last - r.first + 1);
    const page = pageAt(lines.get(run.mediaId)!, run.source, box);
    return { from: round3(said[0]!.start), to: round3(said.at(-1)!.end), mediaId: run.mediaId, source: [round2(run.source[0]), round2(run.source[1])] as [number, number],
      said: said.map(w => w.text).join(" "), matched: found.reduce((n, x) => n + x, 0), longest: Math.max(...found),
      lines: spans.map(s => ({ text: s.text, box: s.box })), box, ...(page && { page }) };
  });
}
