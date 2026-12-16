/**
 * Whether the highlights over a graphic's words come on with the voice. A drawn graphic says when each one does, and what
 * is read aloud under it says when it should. Checked where the graphic is drawn for, and again where it is laid: one
 * drawn for 633.5 s and laid at 630 ran every line 3.5 to 4.8 s ahead of the speaker, and nothing said so (2026-12-16).
 */
import type { GraphicHighlight, ScarletClient } from "@scarlet/shared";
import { clipEnd, sourceAt, type MediaAsset, type MediaClip, type Timeline } from "@scarlet/timeline";
import { round3 } from "./analysis.js";
import { heardWords } from "./heard-words.js";
import type { MediaSession } from "./media-session.js";
import { readAloud, wordPlaces, type LineRead } from "./read-aloud.js";
import type { TimelineWord } from "./timeline-perception.js";
import { changedInserts, spokenAround } from "./visual-cues.js";

/**
 * A highlight that comes on this long before its words are said runs ahead of the voice, and one said within this long
 * before it came on follows them. Timed by the words, highlights come on within a quarter of a second of them. Timed by
 * hand, on five cards of two finished edits, they were 1.3 to 4.8 s early.
 */
const AHEAD_SECONDS = 0.7, JUST_SAID_SECONDS = 2;
/** Further ahead than this, the words are said again for another reason. */
const MOST_AHEAD_SECONDS = 10;
/**
 * Put another way, the opening of a line takes about this long to say for each of its words, and longer for a figure: “1.4”
 * is three. Words can take longer still, as “The FDA” does read out in full, where the number of a list isn't said at all.
 */
const WORD_SECONDS = 0.4, FIGURE_SECONDS = 1, REWORDED_SECONDS = 2;
const BY_THE_VOICE = "screen_reading with `picture` gives each line's place and its times by the voice.";
export const DRAWN_AHEAD_NEXT = `Seconds are the graphic's own. ${BY_THE_VOICE}`;
/** Laid, there are two clocks: the edit's, for the clip, and the graphic's. */
export const LAID_AHEAD_NEXT = `The seconds in \`notes\` are the graphic's own, those of the clip the edit's. ${BY_THE_VOICE}`;

type Heard = Pick<TimelineWord, "text" | "start" | "end">;
/** Whether the voice goes on from one time to another with no gap to notice. */
function keepsTalking(words: readonly Heard[], from: number, to: number): boolean {
  let reached = from;
  for (const { start, end } of words) {
    if (end < from || start >= to) continue;
    if (start - reached > AHEAD_SECONDS) return false;
    reached = Math.max(reached, end);
  }
  return to - reached <= AHEAD_SECONDS;
}

/** Say which highlights come on before the voice reaches their words. `words` are in the graphic's own seconds. */
export function highlightsAhead(highlights: readonly GraphicHighlight[], words: readonly Heard[]): string[] {
  const early = new Map<string, Array<{ at: number; said: LineRead }>>();
  for (const { picture, text, from, to } of highlights) {
    // Where a part of the line is read, the highlight gets to it partway through its sweep.
    const line = { text, box: [0, 0, 1, 0.05] as [number, number, number, number] };
    const reads = readAloud(words, [line], 1).map(said => ({ at: from + (to - from) * said.box[0], said, most: said.box[2] - said.box[0] >= 0.5 }));
    // Any of it said as the highlight gets there will do: an aside parts a line into two readings. A line read earlier can be marked while it is talked about.
    // Words from the middle of it that are said again as it is read were another sentence's: “so what the new model will do for you is …”.
    const borrowed = ({ from: at, box: [left, , right] }: LineRead) => left > 0.05 && reads.some(({ said, most }) => most && said.from > at && said.box[0] <= left && said.box[2] >= right);
    if (reads.some(({ at, said, most }) => said.from <= at + AHEAD_SECONDS && (most || (said.to >= from - JUST_SAID_SECONDS && !borrowed(said))))) continue;
    // Most of the line has to be said later, not a few of its words in another sentence.
    const next = reads.find(({ at, said, most }) => most && said.from > at && said.from - at <= MOST_AHEAD_SECONDS);
    if (!next) continue;
    // Said from partway in, its opening can have been put another way: “On December fifth” for “On December 5, 2025”.
    const opening = wordPlaces(line).filter(place => place.to <= next.said.box[0] + 1e-6).map(({ token }) => token);
    const takes = opening.reduce((sum, token) => sum + (/\d/.test(token) ? FIGURE_SECONDS : WORD_SECONDS), 0);
    if (next.said.from - next.at <= AHEAD_SECONDS + Math.max(takes, opening.some(token => /\p{L}/u.test(token)) ? REWORDED_SECONDS : 0) && keepsTalking(words, from, next.said.from)) continue;
    early.set(picture, [...early.get(picture) ?? [], next]);
  }
  const words60 = (text: string) => `“${text.length > 60 ? `${text.slice(0, 59).trimEnd()}…` : text}”`, sec = (n: number) => n.toFixed(1);
  return [...early].map(([picture, on]) => on.length === 1
    ? `The highlight in ${picture} reaches ${words60(on[0]!.said.text)} at ${sec(on[0]!.at)} s, ${sec(on[0]!.said.from - on[0]!.at)} s before those words are said (${sec(on[0]!.said.from)} to ${sec(on[0]!.said.to)} s).`
    : `Highlights in ${picture} come on before their words are said: ${on.slice(0, 4).map(({ at, said }) => `${words60(said.text)} at ${sec(at)} s (said ${sec(said.from)} to ${sec(said.to)} s)`).join(", ")}${on.length > 4 ? `, and ${on.length - 4} more` : ""}.`);
}

interface Voice {
  client: Pick<ScarletClient, "dialogueVerbatimWords">;
  projectId: string;
  read: MediaSession["transcriptWords"];
  /** What couldn't be read, once. */
  unread(err: unknown): void;
}
async function wordsAround({ client, projectId, read, unread }: Voice, tl: Timeline, spans: Array<{ from: number; to: number }>) {
  const { spoken, transcripts, range } = await spokenAround(tl, spans, read);
  return transcripts.size ? await heardWords(client, projectId, spoken, transcripts, range, (_, err) => unread(err)) : [];
}

/** The highlights of a graphic just drawn that run ahead of the voice, laid from `from` on `tl`. */
export async function drawnAhead(voice: Voice, tl: Timeline, from: number, duration: number, highlights: readonly GraphicHighlight[]): Promise<string[]> {
  const words = await wordsAround(voice, tl, [{ from, to: from + duration }]);
  return highlightsAhead(highlights, words.map(w => ({ text: w.text, start: w.start - from, end: w.end - from })));
}

/** The same of every graphic a save laid, moved or cut the words under. */
export async function laidAhead(voice: Voice, before: Timeline | null, saved: Timeline, media: MediaAsset[], fps = 30) {
  const clips = new Map(saved.tracks.flatMap(t => t.clips).map(c => [c.id, c])), assets = new Map(media.map(m => [m.id, m]));
  const laid = changedInserts(before, saved, media, fps).flatMap(({ clip: id, name }) => {
    const clip = clips.get(id) as MediaClip, highlights = assets.get(clip.mediaId)?.graphic?.highlights?.filter(h => h.from >= clip.sourceIn - 1 / fps && h.from < clip.sourceOut);
    return highlights?.length && !clip.reverse && !clip.freezeFrame && !clip.speedKeyframes?.length ? [{ clip, name, highlights }] : [];
  });
  if (!laid.length) return [];
  const words = await wordsAround(voice, saved, laid.map(({ clip }) => ({ from: clip.timelineIn, to: clipEnd(clip) })));
  return laid.flatMap(({ clip, name, highlights }) => {
    const notes = highlightsAhead(highlights, words.map(w => ({ text: w.text, start: sourceAt(clip, w.start), end: sourceAt(clip, w.end) })));
    return notes.length ? [{ clip: clip.id, name, from: round3(clip.timelineIn), to: round3(clipEnd(clip)), notes }] : [];
  });
}
