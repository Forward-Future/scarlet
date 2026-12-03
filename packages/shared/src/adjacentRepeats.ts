/** Index possible second starts of an immediately repeated phrase in playback order.
 * Each caller can try the longest match first, then reject it for its own evidence
 * (for example an intervening pause, overlapping speakers or a protected word).
 */
export function adjacentRepeatCandidates(tokens: readonly string[], starts: readonly number[]): (at: number) => number[] {
  const nextSame = new Int32Array(tokens.length).fill(-1);
  const seen = new Map<string, number>();
  for (let i = tokens.length - 1; i >= 0; i--) {
    const token = tokens[i]!;
    nextSame[i] = seen.get(token) ?? -1;
    seen.set(token, i);
  }

  return at => {
    const lengths: number[] = [];
    for (let next = nextSame[at]!; next >= 0; next = nextSame[next]!) {
      const length = next - at;
      if (next + length > tokens.length) break;
      // Look for a pickup within the same 25 seconds as the source scan. Short
      // repeats that earlier releases detected still qualify at a slower pace.
      if (length > 5 && starts[next]! - starts[at]! > 25) break;
      let matched = 1;
      while (matched < length && tokens[at + matched] === tokens[next + matched]) matched++;
      if (matched === length) lengths.push(length);
    }
    return lengths.reverse();
  };
}

const JOIN_OVERLAP_STOP = new Set([
  "the", "for", "and", "but", "not", "you", "are", "was", "has", "had", "his", "her", "our", "out", "one", "can", "all",
  "any", "now", "how", "who", "why", "get", "got", "let", "put", "set", "say", "see", "did", "too", "two", "use", "way",
  "new", "its", "she", "him", "may", "own", "off", "end", "big", "old", "top", "far", "few", "bit", "lot", "run", "try",
]);
const JOIN_OVERLAP_SUFFIXES = new Set(["s", "es", "ed", "d", "ing", "er", "ly"]);

/**
 * Two distinct words meeting directly across a cut join that share a lexical stem ("cars" || "car", "model" || "models",
 * "build" || "building") or a cut-off prefix fragment directly before the finished word ("algor" || "algorithm").
 * Used only across a cut join (and not across sentence-ending punctuation), so ordinary speech isn't flagged.
 */
export function isJoinWordOverlap(aRaw: string, bRaw: string): boolean {
  const a = aRaw.toLowerCase().replace(/[^a-z0-9]/g, "");
  const b = bRaw.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (!a || !b || a === b) return false;
  const [sh, lo] = a.length <= b.length ? [a, b] : [b, a];
  if (sh.length < 3 || JOIN_OVERLAP_STOP.has(sh) || !lo.startsWith(sh)) return false;
  const tail = lo.slice(sh.length);
  if (JOIN_OVERLAP_SUFFIXES.has(tail)) return true;
  return a.length < b.length && sh.length >= 4 && tail.length >= 2;
}
