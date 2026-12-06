export { clipLogLine as clip, humanDuration, throttledLog } from "@scarlet/shared";

/** The last few lines a CLI wrote on stderr, on one line, as the desktop host logs them (`stderr_tail_line`). */
export function stderrTail(stderr: string, max = 800): string | undefined {
  const lines = stderr.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return undefined;
  const tail = lines.slice(-5).join(" | ");
  return tail.length > max ? `…${tail.slice(-max)}` : tail;
}

/**
 * The flags of a CLI's command line, by name only and once each: what it was launched with, without a value (a
 * session id, a config value, a path) or anything else on the line.
 */
export function flagNames(args: readonly string[]): string {
  const names = new Set<string>();
  for (const arg of args) {
    const m = /^(--?[a-zA-Z][\w-]*)/.exec(arg);
    if (m) names.add(m[1]!);
  }
  return [...names].join(",");
}
