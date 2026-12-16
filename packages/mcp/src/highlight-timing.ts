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
import { readAloud, type LineRead } from "./read-aloud.js";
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
const BY_THE_VOICE = "screen_reading with `picture` gives each line's place and its times by the voice.";
export const DRAWN_AHEAD_NEXT = `Seconds are the graphic's own. ${BY_THE_VOICE}`;
/** Laid, there are two clocks: the edit's, for the clip, and the graphic's. */
export const LAID_AHEAD_NEXT = `The seconds in \`notes\` are the graphic's own, those of the clip the edit's. ${BY_THE_VOICE}`;

/** Say which highlights come on before the voice reaches their words. `words` are in the graphic's own seconds. */
export function highlightsAhead(highlights: readonly GraphicHighlight[], words: readonly Pick<TimelineWord, "text" | "start" | "end">[]): string[] {
  const early = new Map<string, Array<{ at: number; said: LineRead }>>();
  for (const { picture, text, from, to } of highlights) {
    // Where a part of the line is read, the highlight gets to it partway through its sweep. Most of the line has to be, not a few of its words in another sentence.
    const reads = readAloud(words, [{ text, box: [0, 0, 1, 0.05] }], 1).filter(({ box: [left, , right] }) => right - left >= 0.5)
      .map(said => ({ at: from + (to - from) * said.box[0], said }));
    if (reads.some(({ at, said }) => said.from <= at + AHEAD_SECONDS && said.to >= at - JUST_SAID_SECONDS)) continue;
    const next = reads.find(({ at, said }) => said.from > at && said.from - at <= MOST_AHEAD_SECONDS);
    if (next) early.set(picture, [...early.get(picture) ?? [], next]);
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
