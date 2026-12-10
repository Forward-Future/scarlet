import { indexTranscriptWords, normalizeTranscriptToken } from "@scarlet/shared";
import { clipDuration, onFrame, type MediaAsset, type MediaClip, type TimelineOp, type TranscriptWord } from "@scarlet/timeline";

type Takes = { from: TranscriptWord[]; to: TranscriptWord[] };
type Range = Pick<MediaClip, "sourceIn" | "sourceOut" | "speed">;

function aligner({ from, to }: Takes, fps: number) {
  const tokens = (list: TranscriptWord[]) => list.map(w => ({ ...w, text: normalizeTranscriptToken(w.text) })).filter(w => w.text);
  const original = tokens(from);
  const next = tokens(to);
  const search = indexTranscriptWords(next);
  const searchOriginal = indexTranscriptWords(original);
  const phrase = (words: TranscriptWord[]) => words.map(w => w.text).join(" ");
  // A corrected, added or removed word is safe to locate only between unique, unchanged phrases.
  // Never choose among possible readings by closeness or by the order of the takes.
  function correction(words: TranscriptWord[]) {
    if (words.length < 4) return;
    const head = phrase(words.slice(0, 2)), tail = phrase(words.slice(-2));
    const left = search(head, 0), right = search(tail, 0);
    if (left.length !== 1 || right.length !== 1 || searchOriginal(head, 0).length !== 1 || searchOriginal(tail, 0).length !== 1) return;
    const start = left[0]!.wordIndex, end = right[0]!.wordIndex + 1;
    const size = end - start + 1;
    if (size < 4 || Math.abs(size - words.length) > 1) return;
    let first = 0;
    while (first < Math.min(size, words.length) && words[first]!.text === next[start + first]!.text) first++;
    for (let i = 0; i < Math.max(size, words.length) - first - 1; i++) {
      if (words[words.length - 1 - i]!.text !== next[end - i]!.text) return;
    }
    return { start, end };
  }
  return (clip: MediaClip, duration: number): Range | string => {
    if (clip.freezeFrame || clip.reverse || clip.speedKeyframes?.length || clip.splitEdit) {
      return "Cannot match words through a freeze, reverse, speed ramp or split edit.";
    }
    const words = original.filter(w => w.start < clip.sourceOut && w.end > clip.sourceIn);
    if (!words.length) return "No words in this clip.";
    const text = phrase(words);
    const matches = search(text, 0);
    if (matches.length > 1 || searchOriginal(text, 0).length !== 1) return "The words occur more than once.";
    const span = matches[0] ? { start: matches[0].wordIndex, end: matches[0].wordIndex + words.length - 1 } : correction(words);
    if (!span) return "The words are missing or changed.";
    const { start, end } = span;
    const first = words[0]!, last = words.at(-1)!;
    const left = next[start]!, right = next[end]!;
    if (!right || [first, last, left, right].some(w => w.end <= w.start)) return "Incomplete word timings.";
    // Keep cuts inside a word at the same fraction. Keep silence only as far as the next word or file edge.
    const inside = (at: number, a: TranscriptWord, b: TranscriptWord) =>
      b.start + (at - a.start) / (a.end - a.start) * (b.end - b.start);
    const sourceIn = onFrame(clip.sourceIn > first.start ? inside(clip.sourceIn, first, left)
      : Math.max(0, next[start - 1]?.end ?? 0, left.start - (first.start - clip.sourceIn)), fps);
    const sourceOut = onFrame(clip.sourceOut < last.end ? inside(clip.sourceOut, last, right)
      : Math.min(duration, next[end + 1]?.start ?? duration, right.end + (clip.sourceOut - last.end)), fps);
    if (sourceOut <= sourceIn || sourceOut > duration || left.start < (next[start - 1]?.end ?? 0)
        || right.end > (next[end + 1]?.start ?? duration)) return "Word timings overlap or extend past the file.";
    return { sourceIn, sourceOut, speed: (sourceOut - sourceIn) / clipDuration(clip) };
  };
}

/** Only patch the source and its time mapping. Effects and all clip-local automation stay in place. */
export function planTakeReplacement(clips: MediaClip[], original: MediaAsset, next: MediaAsset, words?: Takes, fps = 30) {
  const ops: Extract<TimelineOp, { op: "updateClip" }>[] = [];
  const matched: ({ clipId: string } & Range)[] = [];
  const unmatched: { clipId: string; reason: string }[] = [];
  const align = words && aligner(words, next.fps ?? fps);
  const duration = next.duration ?? 0;
  function replacement(clip: MediaClip): Range | string {
    const track = clip.audioTrack ?? original.audioTrack ?? 0;
    if (typeof track === "number" && track > 0 && !next.audioStreams?.some(s => s.index === track)) {
      return "The replacement has no matching audio track.";
    }
    if (align && (track !== (original.audioTrack ?? 0) || track !== (next.audioTrack ?? 0))) {
      return "Clip and transcript use different audio tracks.";
    }
    if (align) return align(clip, duration);
    const { sourceIn, sourceOut, speed } = clip;
    if (next.kind !== "image" && (clip.freezeFrame ? sourceIn >= duration : sourceOut > duration)) return "The clip extends past the new take.";
    return { sourceIn, sourceOut, speed };
  }
  for (const clip of clips) {
    const range = replacement(clip);
    if (typeof range === "string") {
      unmatched.push({ clipId: clip.id, reason: range });
      continue;
    }
    matched.push({ clipId: clip.id, ...range });
    const audioTrack = original.audioTrack ?? 0;
    const preserveTrack = clip.audioTrack === undefined && audioTrack !== (next.audioTrack ?? 0);
    ops.push({ op: "updateClip", clipId: clip.id, patch: { mediaId: next.id,
      ...(preserveTrack && { audioTrack }), ...(align && range) } });
  }
  return { ops, matched, unmatched };
}
