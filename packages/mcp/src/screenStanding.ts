/**
 * The text a recording keeps on screen: each line of three words or more, however often it scrolls or comes back,
 * held for at least `STANDING_SECONDS` in all (a tenth of a shorter range). An outline beside the browser stays while
 * pages come and go: the editor's plan for testing2, "Visual / pattern interrupt: three results in five weeks", sat
 * among 14,443 lines a review read the first page of (2026-12-05).
 */
export const STANDING_SECONDS = 60;

export interface ScreenSpan { start: number; end: number; text: string; box: [number, number, number, number] }
export interface StandingLine { first: number; seconds: number; box: [number, number, number, number]; text: string }

const plain = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

export function standingText(spans: readonly ScreenSpan[], rangeSeconds: number): StandingLine[] {
  const least = Math.min(STANDING_SECONDS, rangeSeconds / 10);
  const lines = new Map<string, StandingLine & { said: Map<string, number> }>();
  for (const s of spans) {
    const key = plain(s.text);
    if (key.split(" ").length < 3) continue;
    const held = Math.max(0, s.end - s.start);
    const line = lines.get(key);
    if (!line) { lines.set(key, { first: s.start, seconds: held, box: s.box, text: s.text, said: new Map([[s.text, held]]) }); continue; }
    line.seconds += held;
    line.said.set(s.text, (line.said.get(s.text) ?? 0) + held);
    if (s.start < line.first) { line.first = s.start; line.box = s.box; }
  }
  return [...lines.values()]
    .filter(l => l.seconds >= least)
    // Read as written where it first shows: the spelling seen longest, in order down the screen.
    .map(({ said, ...l }) => ({ ...l, text: [...said].sort((a, b) => b[1] - a[1])[0]![0] }))
    .sort((a, b) => Math.round(a.first) - Math.round(b.first) || a.box[1] - b.box[1] || a.box[0] - b.box[0]);
}
