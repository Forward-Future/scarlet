/**
 * A finished edit as a layout check reads it, in timeline seconds: what is on picture from start to end, the pages each
 * recording of a screen had open, and what is said.
 */
import { timelineDuration, type MediaAsset, type Timeline } from "@scarlet/timeline";
import { picturesOn, picturesShown, type PictureStretch } from "./brief-pictures.js";
import { pagesOpen, type PageOpen, type RecordingText } from "./pages-open.js";
import { screensBeside } from "./reads-shown.js";
import type { TimelineWord } from "./timeline-perception.js";

export { screensBeside };

export interface LayoutEvidence {
  /** The recordings it plays, by the names `shown` and `pages` use: `heard` is one whose sound plays. */
  recordings: Array<{ name: string; heard?: true }>;
  shown: PictureStretch[];
  pages: Array<Omit<PageOpen, "mediaId"> & { recording: string }>;
  words: string[];
}

/** A line of what is said ends with a sentence once it is this many seconds long, or here at the latest. */
const LINE_SECONDS = 4, LONGEST_LINE = 11;

/** What is said, a sentence or so to a line, each after the second it begins. */
function linesSaid(words: readonly TimelineWord[]): string[] {
  const lines: TimelineWord[][] = [];
  let open = false;
  for (const word of words) {
    if (open) lines.at(-1)!.push(word);
    else lines.push([word]);
    const seconds = word.start - lines.at(-1)![0]!.start;
    open = seconds <= LINE_SECONDS || (!/[.?!]$/.test(word.text) && seconds <= LONGEST_LINE);
  }
  return lines.map(line => `${line[0]!.start.toFixed(1)} ${line.map(w => w.text).join(" ")}`);
}

export function layoutEvidence(tl: Timeline, project: { media: readonly MediaAsset[]; settings: { width: number; height: number } },
  words: readonly TimelineWord[], { spoken, places }: ReturnType<typeof screensBeside>, texts: readonly RecordingText[]): LayoutEvidence {
  const { media, settings } = project, name = (id: string) => media.find(m => m.id === id)?.name ?? id;
  return {
    recordings: [...new Set([...spoken, ...places.keys()])].map(id => ({ name: name(id), ...(spoken.has(id) && { heard: true as const }) })),
    shown: picturesShown(tl, media, settings),
    pages: pagesOpen(texts, places, { start: 0, end: timelineDuration(tl) }, picturesOn(tl, media, settings))
      .map(({ mediaId, ...page }) => ({ recording: name(mediaId), ...page })),
    words: linesSaid(words),
  };
}
