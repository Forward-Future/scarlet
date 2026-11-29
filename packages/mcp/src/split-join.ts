import { clipEnd, clock, mediaSourceToTimeline, sourceAt, type MediaClip, type SplitJoinPlaced, type Timeline, type TranscriptWord } from "@scarlet/timeline";

/** What one split join will sound like, measured from the transcript of each side's recording, for the model to judge. */
export interface SplitJoinEvidence {
  /** The picture cut and the sound cut, timeline seconds. */
  at: number;
  soundAt: number;
  /** "J" when the incoming sound leads, "L" when the outgoing sound carries on, "straight" when they cut together. */
  split: "J" | "L" | "straight";
  /** Seconds from the picture cut to the first word of the incoming shot as it plays now: negative is heard before its picture. */
  voiceIn?: number;
  /** Seconds from the picture cut to the end of the outgoing shot's last word: positive is heard over the next picture. */
  voiceOut?: number;
  /** Words the split now plays that the join didn't, from footage either side outside the picture. */
  nowHeard: string[];
  /** Words the join played that the split takes away. */
  noLongerHeard: string[];
}

const round = (n: number) => Math.round(n * 1000) / 1000;
const isWord = (w: TranscriptWord) => w.end > w.start && /\w/.test(w.text);
const between = (words: readonly TranscriptWord[], from: number, to: number, reverse = false) => {
  const lo = Math.min(from, to) - 1e-3, hi = Math.max(from, to) + 1e-3;
  const hit = words.filter(w => isWord(w) && w.start >= lo && w.end <= hi);
  if (reverse) hit.sort((a, b) => (b.start + b.end) - (a.start + a.end));
  return hit.map(w => w.text.trim());
};

/**
 * What each split join will sound like, read from the transcripts: how soon the voice comes in and goes out against
 * the picture cut, and which whole words the split brings in or takes away. A word cut while it sounds is refused
 * before this, from the recording itself. `words` gives each recording's transcript, or null where it has none.
 */
export function splitJoinEvidence(after: Timeline, joins: readonly SplitJoinPlaced[],
  words: (mediaId: string) => readonly TranscriptWord[] | null | undefined): SplitJoinEvidence[] {
  const clip = (tl: Timeline, id: string) => tl.tracks.flatMap(t => t.clips).find((c): c is MediaClip => c.id === id && c.kind === "media");
  return joins.map(join => {
    const soundAt = join.at + join.shift;
    const evidence: SplitJoinEvidence = { at: round(join.at), soundAt: round(soundAt),
      split: join.shift < -1e-6 ? "J" : join.shift > 1e-6 ? "L" : "straight", nowHeard: [], noLongerHeard: [] };
    const left = clip(after, join.left.clipId), right = clip(after, join.right.clipId);
    // Before the split each side's sound ended or started where the join's sound cut then.
    const wasAt = join.at + join.was;
    if (left && !left.freezeFrame) {
      const said = words(left.mediaId);
      if (said) {
        let lastSource: number | undefined;
        for (const w of said) {
          if (!isWord(w) || w.start < left.sourceIn - 1e-3 || w.end > left.sourceOut + 1e-3) continue;
          const edge = left.reverse ? w.start : w.end;
          if (lastSource === undefined || (left.reverse ? edge < lastSource : edge > lastSource)) lastSource = edge;
        }
        if (lastSource !== undefined) evidence.voiceOut = round(mediaSourceToTimeline(left, lastSource) - join.at);
        if (Math.abs(soundAt - wasAt) > 1e-6) {
          const wasOut = sourceAt(left, wasAt), nowOut = sourceAt(left, soundAt);
          (soundAt > wasAt ? evidence.nowHeard : evidence.noLongerHeard).push(...between(said, wasOut, nowOut, left.reverse));
        }
      }
    }
    if (right && !right.freezeFrame) {
      const said = words(right.mediaId);
      if (said) {
        let firstSource: number | undefined;
        for (const w of said) {
          if (!isWord(w) || w.start < right.sourceIn - 1e-3 || w.end > right.sourceOut + 1e-3) continue;
          const edge = right.reverse ? w.end : w.start;
          if (firstSource === undefined || (right.reverse ? edge > firstSource : edge < firstSource)) firstSource = edge;
        }
        if (firstSource !== undefined) {
          const voiceAt = mediaSourceToTimeline(right, firstSource);
          if (voiceAt < clipEnd(right)) evidence.voiceIn = round(voiceAt - join.at);
        }
        if (Math.abs(soundAt - wasAt) > 1e-6) {
          const wasIn = sourceAt(right, wasAt), nowIn = sourceAt(right, soundAt);
          (soundAt < wasAt ? evidence.nowHeard : evidence.noLongerHeard).push(...between(said, nowIn, wasIn, right.reverse));
        }
      }
    }
    return evidence;
  });
}

/** The row a split join gets in the request's list when the save names none: what it is and the second it is at. */
export function splitJoinLabel(join: Pick<SplitJoinPlaced, "at" | "shift">): string {
  return `${join.shift < 0 ? "J cut" : join.shift > 0 ? "L cut" : "Sound back on the cut"} at ${clock(join.at)}`;
}
