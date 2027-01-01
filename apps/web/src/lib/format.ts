import { clock } from "@scarlet/timeline";
export { fileBaseName } from "./fileName";

/** How wide the field a name is edited in is, in CSS ch: one a letter, and more for m, w and capitals, which are wider. */
export const nameFieldWidth = (name: string, atLeast: number): number =>
  Math.max(name.length + .4 * (name.match(/[mwA-Z]/g)?.length ?? 0), atLeast) + 1;

export function relTime(iso?: string): string {
  if (!iso) return "";
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "";
  const diff = (Date.now() - t) / 1000;
  if (diff < 45) return "just now";
  // Whole units that have passed, so the minutes never reach 60 nor the hours 24.
  if (diff < 3600) return `${Math.max(1, Math.floor(diff / 60))}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  if (diff < 86400 * 7) return `${Math.floor(diff / 86400)}d ago`;
  return new Date(t).toLocaleDateString();
}

/**
 * A project in the Trash, in one wording wherever the Trash is listed: "Moved to Trash 1h ago · deleted for good in 20 days".
 * Without the day it goes (an older engine's storage list) only the first half is said.
 */
export function trashedLine(deletedAt: string, purgeAt?: string): string {
  if (!purgeAt) return `Moved to Trash ${relTime(deletedAt)}`;
  const days = Math.max(0, Math.ceil((Date.parse(purgeAt) - Date.now()) / 86_400_000));
  // A project past its date waits for the next sweep: "in 0 days" reads as a mistake.
  return `Moved to Trash ${relTime(deletedAt)} · deleted for good ${days === 0 ? "today" : `in ${plural(days, "day")}`}`;
}

/** The day something happened, for a heading over a list by day: "Today", "Yesterday", "Nov 13", or with its year. */
export function dayName(iso: string, now = new Date()): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const days = Math.round((new Date(now).setHours(0, 0, 0, 0) - new Date(d).setHours(0, 0, 0, 0)) / 86_400_000);
  if (days === 0) return "Today";
  if (days === 1) return "Yesterday";
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric", ...(d.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }) });
}

/** Inline date for compact metadata ("today", "yesterday", "Nov 13", or "Nov 13, 2025"). */
export function inlineDay(iso?: string, now = new Date()): string {
  if (!iso) return "";
  const label = dayName(iso, now);
  if (label === "Today") return "today";
  if (label === "Yesterday") return "yesterday";
  return label;
}

/** Whether two ISO timestamps fall on the same local calendar day. */
export function sameCalendarDay(a?: string, b?: string): boolean {
  if (!a || !b) return false;
  const da = new Date(a);
  const db = new Date(b);
  if (Number.isNaN(da.getTime()) || Number.isNaN(db.getTime())) return false;
  return da.getFullYear() === db.getFullYear() && da.getMonth() === db.getMonth() && da.getDate() === db.getDate();
}

/** The time of day, as "9:35 AM" where the clock reads that way. */
export function clockTime(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}

export function absTime(iso?: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleString();
}

/** Parse an ISO timestamp to epoch ms, returning 0 when absent or invalid. */
export function parseTimestamp(iso?: string | null): number {
  return Date.parse(iso ?? "") || 0;
}

/** Parse an ISO timestamp to epoch ms, returning undefined when absent or invalid. */
export function parseIsoMs(iso?: string): number | undefined {
  if (!iso) return undefined;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : undefined;
}

export function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  const first = parts[0];
  if (!first) return "?";
  const last = parts[parts.length - 1];
  if (parts.length === 1 || !last) return first.slice(0, 2).toUpperCase();
  return `${first.charAt(0)}${last.charAt(0)}`.toUpperCase();
}

export function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  // The unit is picked from the rounded figure, so a size just under the next unit reads "1.0 MB", not "1024 KB".
  const kb = (n / 1024).toFixed(0);
  if (Number(kb) < 1024) return `${kb} KB`;
  const mb = (n / 1024 ** 2).toFixed(1);
  if (Number(mb) < 1024) return `${mb} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

/** A transfer speed in bytes per second: "512 B/s", "420 KB/s", "14.8 MB/s", "1.12 GB/s". */
export function fmtRate(bytesPerSecond: number): string {
  if (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) return "";
  return `${fmtBytes(Math.max(1, Math.round(bytesPerSecond)))}/s`;
}

const usd = new Intl.NumberFormat(undefined, { style: "currency", currency: "USD" });

export function formatEstimatedCost(estimate: number | null | undefined) {
  if (estimate == null) return "Unavailable";
  return estimate > 0 && estimate < 0.01 ? `<${usd.format(0.01)}` : usd.format(estimate);
}

/** A token count without its unit word: 850, 48.2K, 312K, 1.2M, 1.2B. */
export function tokenCount(n: number): string {
  if (n < 1000) return `${n}`;
  const [value, unit] = n < 999_500 ? [n / 1000, "K"] : n < 999_500_000 ? [n / 1_000_000, "M"] : [n / 1_000_000_000, "B"];
  const shown = value >= 100 ? Math.round(value).toString() : (Math.round(value * 10) / 10).toString();
  return `${shown}${unit}`;
}

/** A token count at a glance: 850 tokens, 48.2K tokens, 312K tokens, 1.2M tokens, 1.2B tokens. */
export function tokenLabel(n: number): string {
  return n === 1 ? "1 token" : `${tokenCount(n)} tokens`;
}

/** Every part of a token total, for a tooltip or an accessible label. */
export function tokenBreakdown(u: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; runs?: number }): string {
  const parts = [
    `${u.inputTokens.toLocaleString()} input`,
    `${u.outputTokens.toLocaleString()} output`,
    u.cacheReadTokens ? `${u.cacheReadTokens.toLocaleString()} cache read` : "",
    u.cacheWriteTokens ? `${u.cacheWriteTokens.toLocaleString()} cache write` : "",
    u.runs && u.runs > 1 ? `${u.runs} runs` : "",
  ];
  return parts.filter(Boolean).join(" · ");
}

/** Share of total input (uncached input, cache read, and cache write) served from cache. */
export function formatCacheHitRate(u: { inputTokens: number; cacheReadTokens: number; cacheWriteTokens: number }): string {
  const input = u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens;
  if (input <= 0) return "—";
  if (u.cacheReadTokens <= 0) return "0%";
  if (u.cacheReadTokens >= input) return "100%";
  const share = (u.cacheReadTokens / input) * 100;
  if (share < 1) return "<1%";
  if (share >= 99.5) return ">99%";
  return `${Math.round(share)}%`;
}

/** Plain explanation of a cache hit rate for hover tooltips. */
export function cacheHitDescription(u: { inputTokens: number; cacheReadTokens: number; cacheWriteTokens: number }): string {
  const input = u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens;
  if (input <= 0) return "No input tokens reported.";
  const base = `${u.cacheReadTokens.toLocaleString()} of ${input.toLocaleString()} input tokens read from cache`;
  return u.cacheWriteTokens > 0 ? `${base} · ${u.cacheWriteTokens.toLocaleString()} cache write` : base;
}

export function pct(p: number): string {
  return `${Math.round(Math.max(0, Math.min(1, p)) * 100)}%`;
}

/** A level as the mixer writes it: "−14 dB". */
export function levelDb(db: number): string {
  return `${String(db).replace("-", "−")} dB`;
}

export function plural(n: number, word: string, pluralWord = `${word}s`): string {
  return `${n} ${n === 1 ? word : pluralWord}`;
}

/**
 * Where something is in the video, for people: 0:05, 1:02:07. One form everywhere a position is read: the player,
 * tags, lists and the transcript. `playbackClock` is the exact time, for where the editor places something to the
 * frame: the timeline's playhead and the note under the pointer, and Export's range.
 */
export { clock };

/**
 * A stretch of the video on the clock, from where it starts to where it ends: "0:04 – 0:06". With both ends in the
 * same second the clock alone would say one time twice, so each then carries its tenth: "0:04.2 – 0:04.8".
 */
export function clockRange(start: number, end: number): string {
  if (clock(start) !== clock(end)) return `${clock(start)} – ${clock(end)}`;
  // Cut to the tenth, as the clock is cut to the second, so neither end reads as the next second.
  const tenth = (seconds: number) => `${clock(seconds)}.${Math.floor((Math.max(0, seconds) + 1e-6) * 10) % 10}`;
  return `${tenth(start)} – ${tenth(end)}`;
}

/**
 * Compact clock span for inline jump pills ("2:35–2:36", "2:35.4–2:35.5", or "2:35" for a point).
 */
export function compactClockRange(start: number, end: number): string {
  if (Math.max(0, end - start) < 0.05) return clock(start);
  if (clock(start) !== clock(end)) return `${clock(start)}–${clock(end)}`;
  const tenth = (seconds: number) => `${clock(seconds)}.${Math.floor((Math.max(0, seconds) + 1e-6) * 10) % 10}`;
  const a = tenth(start), b = tenth(end);
  return a === b ? clock(start) : `${a}–${b}`;
}

/**
 * A stretch on the clock: whole seconds ("0:42 – 0:51") when the two ends sit in different seconds, and milliseconds
 * ("13:32.444 – 13:32.478") when both fall inside the same second so tight ranges stay distinct.
 */
export function preciseRange(start: number, end: number): string {
  if (clock(start) !== clock(end)) return `${clock(start)} – ${clock(end)}`;
  return `${playbackClock(start)} – ${playbackClock(end)}`;
}

/**
 * A length as people read it: "0.4 s", "12 s", "3:41" from a minute up, and "1:12:15" from an hour, as a clock reads
 * it. One form everywhere a length shows: a cut's row, its mark, the band on the timeline, the sentence that counts
 * the cuts, and a run's steps and summary.
 */
export function lengthLabel(seconds: number): string {
  // Up to what rounds to 59 s. The half second below a minute carries to 1:00 instead of reading "60 s".
  if (seconds < 59.5) {
    // Rounded before the form is picked, so 9.97 reads "10" and not "10.0".
    const tenths = Math.round(seconds * 10) / 10;
    return `${tenths < 10 ? tenths.toFixed(1) : Math.round(seconds)} s`;
  }
  // Round once, so 119.6 s carries to 2:00 instead of reading 1:60, and 3599.7 s to 1:00:00 instead of 60:00.
  return clock(Math.round(seconds));
}

/**
 * An honest, rounded time-remaining label for long work such as exporting:
 * "Less than a minute left", "About 1 min left", "About 4 min left", "About 1 hr 15 min left".
 */
export function remainingTimeLabel(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "";
  if (seconds < 45) return "Less than a minute left";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `About ${minutes} min left`;
  const hours = Math.floor(minutes / 60);
  const rem = minutes % 60;
  return rem === 0 ? `About ${hours} hr left` : `About ${hours} hr ${rem} min left`;
}

/** Playback position with millisecond precision. Round once so carries reach the clock. */
export function playbackClock(seconds: number): string {
  const ms = Math.max(0, Math.round(seconds * 1000));
  return `${clock(Math.floor(ms / 1000))}.${String(ms % 1000).padStart(3, "0")}`;
}

/**
 * A time as the clock says it, to the millisecond only when another of `among` falls in the same second, so two cuts
 * named by their times never read alike: "2:47.120" and "2:47.800", and "2:47" on its own.
 */
export function distinctClock(seconds: number, among: readonly number[]): string {
  const label = clock(seconds);
  return among.some(t => Math.abs(t - seconds) > 1e-3 && clock(t) === label) ? playbackClock(seconds) : label;
}
