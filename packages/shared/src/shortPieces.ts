import { clipEnd, straightenCrossfades, type MediaClip, type TimeRange } from "@scarlet/timeline";

type Word = TimeRange & { text: string };
const ms = (seconds: number) => Math.round(seconds * 1000) / 1000;

/** Measure one audible track. A continuous split in the source is still one shot. */
export function* shortPiecesBetweenCuts(clips: readonly MediaClip[], under: number) {
  const runs: MediaClip[][] = [];
  // Use the same cut times as adjustCut. An audio overlap extends the sound, not the shot.
  const ordered = [...clips].sort((a, b) => a.timelineIn - b.timelineIn);
  straightenCrossfades({ clips: ordered }, 0, Infinity);
  for (const clip of ordered) {
    const run = runs.at(-1), last = run?.at(-1);
    if (run && last && last.mediaId === clip.mediaId && (last.speed ?? 1) === (clip.speed ?? 1) &&
        Math.abs(clip.timelineIn - clipEnd(last)) < 1e-3 && Math.abs(clip.sourceIn - last.sourceOut) < 1e-3) run.push(clip);
    else runs.push([clip]);
  }
  const cut = (a: MediaClip, b: MediaClip) => a.mediaId === b.mediaId &&
    b.timelineIn <= clipEnd(a) + 1e-3 && Math.abs(b.sourceIn - a.sourceOut) >= 1e-3;
  for (let i = 1; i < runs.length - 1; i++) {
    const before = runs[i - 1]!, run = runs[i]!, after = runs[i + 1]!;
    const first = run[0]!, last = run.at(-1)!;
    const from = first.timelineIn, to = clipEnd(last);
    if (to - from >= under - 1e-6 || !cut(before.at(-1)!, first) || !cut(last, after[0]!)) continue;
    const source = { start: ms(first.sourceIn), end: ms(last.sourceOut) };
    yield { before, run, after, from, to, mediaId: first.mediaId, source };
  }
}

/** Source durations removed on either side and wordless playback time next to the shot.
 * The save and the full review use different word readings and display precision. */
export function pieceMargins(
  { before, run, after }: { before: MediaClip[]; run: MediaClip[]; after: MediaClip[] },
  words: readonly Word[] | undefined, isTag: (text: string) => boolean, round: (seconds: number) => number,
) {
  const speed = run[0]!.speed || 1;
  function removed(start: number, end: number, side: "before" | "after") {
    const duration = round(end - start);
    if (!words?.length || end <= start) return { duration };
    const hit: string[] = [];
    let margin = end - start;
    for (const w of words) {
      const mid = (w.start + w.end) / 2;
      if (mid < start || mid >= end || w.end <= w.start || isTag(w.text) || !w.text.trim()) continue;
      hit.push(w.text.trim());
      margin = Math.min(margin, side === "before" ? end - w.end : w.start - start);
    }
    const text = hit.length <= 12 ? hit.join(" ") : [...hit.slice(0, 6), "…", ...hit.slice(-6)].join(" ");
    return { duration, text, silence: margin / speed >= 0.1 - 1e-6 ? round(margin / speed) : undefined };
  }
  const left = removed(before.at(-1)!.sourceOut, run[0]!.sourceIn, "before");
  const right = removed(run.at(-1)!.sourceOut, after[0]!.sourceIn, "after");
  return {
    cutBefore: left.duration, cutAfter: right.duration,
    ...(left.text && { removedBefore: left.text }), ...(right.text && { removedAfter: right.text }),
    ...(left.silence !== undefined && { silenceBefore: left.silence }),
    ...(right.silence !== undefined && { silenceAfter: right.silence }),
  };
}
