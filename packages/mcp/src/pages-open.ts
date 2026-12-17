/**
 * Which page a screen recording had open through a version of the edit, on picture or not.
 *
 * A visual pass took the camera back twice while the report the speaker was going through was still open, and its brief
 * said the screen held only notes where it held the search answer they were reading from. Nothing measured said
 * otherwise, so neither its own closing look nor the final review found it (2026-12-17). The addresses are already read
 * with the recording's text: this lines them up with the edit. Whether a page belongs on picture is the skill's call.
 */
import { sourceAt, type MediaClip } from "@scarlet/timeline";
import { round2 } from "./analysis.js";
import { addressReader, type ScreenLine } from "./screen-reading.js";

type Span = [number, number];

/** A page a recording had open, by its address. */
export interface PageOpen {
  mediaId: string;
  /** Left out for the seconds no address shows: another app, or a window whose bar is out of view. */
  page?: string;
  /** Timeline seconds it was open. */
  open: Span[];
  /** Those of them in which the recording isn't on picture with it. */
  away?: Span[];
}

/** A recording's text, read through from one source second to another. */
export interface RecordingText { mediaId: string; lines: readonly ScreenLine[]; from: number; to: number }

/** Seconds between two looks, the least a page stays open to be listed (a tab flicked past isn't), and the least it is away. */
const STEP = 0.5, LEAST_OPEN = 2, LEAST_AWAY = 1;
/** A setting no longer than this ("s=20", "tab=t.0") doesn't name a page; what was searched for or watched does. */
const SETTING_LETTERS = 7;

/** An address down to what names its page: no scheme, no place on the page, and of its settings only the first, where a search or a video is. */
function pageOf(address: string): string {
  const [path = "", settings = ""] = address.replace(/^(https?:\/\/)?(www\.)?/i, "").replace(/#.*$/, "").split("?");
  const first = settings.split("&")[0]!;
  // What a recognizer adds at the end of a bar ("|", "(") goes with the last slash.
  return path.replace(/[^a-z0-9]+$/i, "") + (first.length > SETTING_LETTERS ? `?${first}` : "");
}

/** One page's address reads a letter differently from minute to minute, mostly in these. */
const alike = (page: string) => page.toLowerCase().replace(/[ijl|]/g, "1").replace(/o/g, "0");

/** Spans in order, with those less than `apart` seconds from the last joined to it, and then the ones shorter than `least` left out. */
function joined(spans: readonly Span[], apart: number, least: number): Span[] {
  const out: Span[] = [];
  for (const [from, to] of spans) {
    const last = out.at(-1);
    if (last && from - last[1] < apart) last[1] = Math.max(last[1], to);
    else out.push([from, to]);
  }
  return out.filter(([from, to]) => to - from >= least - 1e-6).map(([from, to]) => [round2(from), round2(to)]);
}

/**
 * The pages each recording had open over a range of the timeline, in the order they were first opened. `places` says
 * where a recording had got to at a moment. With `onPicture`, the clips on picture at one, also when each was away.
 * A recording that never shows an address is left out.
 */
export function pagesOpen(recordings: readonly RecordingText[], places: ReadonlyMap<string, (t: number) => number | undefined>,
  range: { start: number; end: number }, onPicture?: (t: number) => readonly MediaClip[]): PageOpen[] {
  return recordings.flatMap(({ mediaId, lines, from, to }) => {
    const at = places.get(mediaId), address = addressReader(lines);
    if (!at || !address) return [];
    const pageAt = (source: number) => { const read = address(source); return read ? pageOf(read) : ""; };
    const pages = new Map<string, { page: string; open: Span[]; away: Span[] }>();
    for (let start = range.start; start < range.end; start += STEP) {
      const end = Math.min(start + STEP, range.end), t = (start + end) / 2, source = at(t);
      if (source === undefined || source < from || source > to) continue;
      const page = pageAt(source), key = alike(page), seen = pages.get(key) ?? { page, open: [], away: [] };
      pages.set(key, seen);
      seen.open.push([start, end]);
      if (onPicture && !onPicture(t).some(clip => clip.mediaId === mediaId && alike(pageAt(sourceAt(clip, t))) === key)) seen.away.push([start, end]);
    }
    return [...pages.values()].flatMap(({ page, open, away }) => {
      const stays = joined(open, LEAST_OPEN, LEAST_OPEN);
      if (!stays.length) return [];
      const gone = joined(away, STEP / 2, LEAST_AWAY).filter(([a, b]) => stays.some(([from, to]) => a >= from - 1e-6 && b <= to + 1e-6));
      return [{ mediaId, ...(page && { page }), open: stays, ...(gone.length && { away: gone }) }];
    });
  }).sort((a, b) => a.open[0]![0] - b.open[0]![0]);
}
