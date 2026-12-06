import { cutText } from "./text.js";

/** Elapsed time for log lines: "850ms", "12s", "45m 2s", "1h 3m". Matches the desktop host's log. */
export function humanDuration(ms: number): string {
  const secs = Math.floor(ms / 1000);
  if (secs <= 0) return `${Math.max(0, Math.round(ms))}ms`;
  const h = Math.floor(secs / 3600), m = Math.floor((secs % 3600) / 60), s = secs % 60;
  if (h) return m ? `${h}h ${m}m` : `${h}h`;
  if (m) return s ? `${m}m ${s}s` : `${m}m`;
  return `${s}s`;
}

/** Report each repeated failure once per interval, counting the messages suppressed in between. */
export function throttledLog(log: (line: string) => void, everyMs = 60_000, capacity = 200) {
  const last = new Map<string, { at: number; more: number }>();
  return (key: string, line: string, now = Date.now()) => {
    const seen = last.get(key);
    if (seen && now - seen.at < everyMs) { seen.more++; return; }
    last.delete(key);
    last.set(key, { at: now, more: 0 });
    // Keys are in the order they were last logged: expired ones go first, and a live key only when the map is still
    // over capacity, so many keys at once don't defeat the throttle.
    for (const [old, entry] of last) {
      if (last.size <= capacity && now - entry.at < everyMs) break;
      last.delete(old);
    }
    log(seen?.more ? `${line} (and ${seen.more} more like it)` : line);
  };
}

/** One line of a request or error for the log. */
export function clipLogLine(text: string, max = 160): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${cutText(line, max - 1)}…` : line;
}
