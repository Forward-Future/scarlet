import { closesSentence, type WaveformResponse } from "@scarlet/shared";
import type { Transcript } from "@scarlet/timeline";
import type { WaveformCache } from "../render/adapter.js";

const seconds = (n: number) => Math.round(n * 1000) / 1000;

/** Measure the original peak buckets before reducing them for display. A pause can cross
 * many display buckets or be shorter than one. Never count padding beyond the audio. */
export function waveformPauses(cache: WaveformCache, from: number, to: number, thresholdDb: number, minSilence: number,
  transcript: (start: number, end: number) => Transcript | null): Pick<WaveformResponse, "silences" | "moreSilencesFrom"> {
  const { peaks, pointsPerSecond: rate } = cache;
  const end = Math.min(to, cache.duration, peaks.length / rate);
  const limit = Math.ceil(end * rate);
  const threshold = 10 ** (thresholdDb / 20);
  const silences: NonNullable<WaveformResponse["silences"]> = [];
  let start: number | undefined, moreSilencesFrom: number | undefined;
  for (let i = Math.max(0, Math.floor(from * rate)); i <= limit; i++) {
    if (i < limit && peaks[i]! < threshold) {
      start ??= Math.max(from, i / rate);
      continue;
    }
    if (start === undefined) continue;
    const stop = Math.min(end, i / rate);
    // Compare with a small tolerance so exactly 120 ms also qualifies late in a recording.
    if (stop > start && stop - start + 1e-9 >= minSilence) {
      if (silences.length === 128) { moreSilencesFrom = start; break; }
      silences.push({ start: seconds(start), end: seconds(stop), duration: seconds(stop - start), suggestedCut: Math.round((start + stop) * 5000) / 10000 });
    }
    start = undefined;
  }
  if (silences.length) {
    // The transcript is optional evidence, never a reason to start recognition or invent a pause.
    const words = transcript(silences[0]!.start, silences.at(-1)!.end)?.segments.flatMap(segment =>
      segment.words.map((word, i) => ({
        start: word.start, end: word.end,
        boundary: closesSentence(word.text) || (i === segment.words.length - 1 && closesSentence(segment.text)),
      }))).filter(word => word.end > word.start).sort((a, b) => a.start - b.start) ?? [];
    let next = 0, left: (typeof words)[number] | undefined;
    for (const gap of silences) {
      while (next < words.length && words[next]!.start <= gap.suggestedCut) {
        const word = words[next++]!;
        if (!left || word.end >= left.end) left = word;
      }
      if (left && words[next] && left.end <= gap.suggestedCut) gap.sentenceBoundary = left.boundary;
    }
  }
  return { silences, moreSilencesFrom };
}
