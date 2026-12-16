import type { ScarletClient } from "@scarlet/shared";
import { clipEnd, type Timeline, type TranscriptWord } from "@scarlet/timeline";
import { captionSourceClips } from "./analysis.js";
import { timelineWords, type TimelineWord } from "./timeline-perception.js";

/**
 * The words an edit plays in a range as they sound: the scan's word-for-word reading where it has read the recording,
 * and the transcript elsewhere. The transcript keeps one tidy copy of a line the speaker began three times and
 * stretches it over the take that plays, so a highlight timed by it skipped the line's first half (2026-12-15).
 */
export async function heardWords(client: Pick<ScarletClient, "dialogueVerbatimWords">, projectId: string, tl: Timeline, transcripts: Map<string, TranscriptWord[]>,
  range: { start: number; end: number }, unread: (mediaId: string, err: unknown) => void): Promise<TimelineWord[]> {
  const heard = new Map(transcripts), clips = captionSourceClips(tl, id => transcripts.has(id)).filter(c => c.timelineIn < range.end && clipEnd(c) > range.start);
  await Promise.all([...new Set(clips.map(c => c.mediaId))].map(async mediaId => {
    const played = clips.filter(c => c.mediaId === mediaId), from = Math.min(...played.map(c => c.sourceIn)), to = Math.max(...played.map(c => c.sourceOut));
    const saved = await client.dialogueVerbatimWords(projectId, { mediaId, from, to }).catch((err: unknown) => { unread(mediaId, err); return undefined; });
    if (!saved?.words.length) return;
    const scanned = ({ start, end }: TranscriptWord) => saved.covered.some(r => (start + end) / 2 >= r.start && (start + end) / 2 < r.end);
    heard.set(mediaId, [...saved.words, ...transcripts.get(mediaId)!.filter(w => !scanned(w))].sort((a, b) => a.start - b.start));
  }));
  return timelineWords(tl, heard, range);
}
