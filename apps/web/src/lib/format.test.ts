import { afterEach, expect, it, vi } from "vitest";
import { absTime, cacheHitDescription, clock, clockRange, distinctClock, fmtBytes, fmtRate, formatCacheHitRate, initials, inlineDay, pct, lengthLabel, nameFieldWidth, playbackClock, plural, preciseRange, relTime, remainingTimeLabel, sameCalendarDay, tokenBreakdown, tokenCount, tokenLabel, trashedLine } from "./format";

afterEach(() => vi.useRealTimers());

it("words a past time in whole units that have passed, never 60 minutes or 24 hours", () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2030-01-10T12:00:00Z"));
  const ago = (seconds: number) => relTime(new Date(Date.now() - seconds * 1000).toISOString());
  expect(ago(20)).toBe("just now");
  expect(ago(50)).toBe("1m ago");
  expect(ago(59 * 60 + 40)).toBe("59m ago");
  expect(ago(60 * 60)).toBe("1h ago");
  expect(ago(23 * 3600 + 50 * 60)).toBe("23h ago");
  expect(ago(24 * 3600)).toBe("1d ago");
  expect(ago(6 * 86400 + 20 * 3600)).toBe("6d ago");
});

it("words a project in the Trash one way: when it was deleted, then when it goes for good", () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2030-01-10T12:00:00Z"));
  const hours = (n: number) => new Date(Date.now() + n * 3_600_000).toISOString();
  expect(trashedLine(hours(-1), hours(30 * 24 - 1))).toBe("Moved to Trash 1h ago · deleted for good in 30 days");
  expect(trashedLine(hours(-72), hours(20))).toBe("Moved to Trash 3d ago · deleted for good in 1 day");
  // Past its date a project waits for the next sweep: never "in 0 days".
  expect(trashedLine(hours(-72), hours(-1))).toBe("Moved to Trash 3d ago · deleted for good today");
  // An older engine's storage list doesn't say the day.
  expect(trashedLine(hours(-72))).toBe("Moved to Trash 3d ago");
});

it("rounds lengths to tenths under ten seconds, whole seconds above and clock time from a minute", () => {
  expect(lengthLabel(0.44)).toBe("0.4 s");
  expect(lengthLabel(9.94)).toBe("9.9 s");
  expect(lengthLabel(9.97)).toBe("10 s");
  expect(lengthLabel(10)).toBe("10 s");
  expect(lengthLabel(12.4)).toBe("12 s");
  expect(lengthLabel(59.4)).toBe("59 s");
  expect(lengthLabel(59.5)).toBe("1:00");
  expect(lengthLabel(59.7)).toBe("1:00");
  expect(lengthLabel(118)).toBe("1:58");
  expect(lengthLabel(119.6)).toBe("2:00");
  expect(lengthLabel(221)).toBe("3:41");
});

it("reads a clock for people: minutes and seconds, with hours only when there are any", () => {
  expect(clock(0)).toBe("0:00");
  expect(clock(5.9)).toBe("0:05");
  expect(clock(62)).toBe("1:02");
  expect(clock(3727)).toBe("1:02:07");
  expect(clock(3599)).toBe("59:59");
  expect(clock(3600)).toBe("1:00:00");
  expect(clock(4503)).toBe("1:15:03");
  // A time a hair under the second, as arithmetic leaves it, is that second. Nothing reads before zero.
  expect(clock(59.9999999)).toBe("1:00");
  expect(clock(-3)).toBe("0:00");
});

it("reads a stretch as its two ends on the clock, with their tenths only when both fall in the same second", () => {
  expect(clockRange(4, 6)).toBe("0:04 – 0:06");
  expect(clockRange(4.2, 5.1)).toBe("0:04 – 0:05");
  expect(clockRange(3725.5, 3727)).toBe("1:02:05 – 1:02:07");
  // Inside one second the clock alone would read "0:04 – 0:04".
  expect(clockRange(4.2, 4.8)).toBe("0:04.2 – 0:04.8");
  expect(clockRange(3727.04, 3727.96)).toBe("1:02:07.0 – 1:02:07.9");
  // A tenth is cut, not rounded, so an end never reads as the second after it; 4.3 is 4.3 though it is stored a hair under.
  expect(clockRange(4.3, 4.99)).toBe("0:04.3 – 0:04.9");
  expect(clockRange(0.1 + 0.2, 0.7)).toBe("0:00.3 – 0:00.7");
});

it("reads the player's position to the millisecond, carrying a rounded-up millisecond into the seconds", () => {
  expect(playbackClock(0)).toBe("0:00.000");
  expect(playbackClock(61.0421)).toBe("1:01.042");
  expect(playbackClock(59.9996)).toBe("1:00.000");
  expect(playbackClock(-1)).toBe("0:00.000");
});

it("shows milliseconds on a precise range only when both ends fall in the same second", () => {
  expect(preciseRange(42, 51.5)).toBe("0:42 – 0:51");
  expect(preciseRange(812.444, 812.478)).toBe("13:32.444 – 13:32.478");
  expect(preciseRange(4.2, 4.8)).toBe("0:04.200 – 0:04.800");
});

it("sizes a file in the unit that reads best", () => {
  expect(fmtBytes(0)).toBe("0 B");
  expect(fmtBytes(1023)).toBe("1023 B");
  expect(fmtBytes(1024)).toBe("1 KB");
  expect(fmtBytes(1536 * 1024)).toBe("1.5 MB");
  expect(fmtBytes(3.25 * 1024 ** 3)).toBe("3.25 GB");
  // Just under the next unit, the figure rounds up to it and reads in that unit, not "1024 KB" or "1024.0 MB".
  expect(fmtBytes(1024 ** 2 - 1)).toBe("1.0 MB");
  expect(fmtBytes(1024 ** 3 - 1)).toBe("1.00 GB");
});

it("counts tokens at a glance and in full", () => {
  expect(tokenCount(1)).toBe("1");
  expect(tokenCount(850)).toBe("850");
  expect(tokenCount(48_240)).toBe("48.2K");
  expect(tokenCount(110_393_475)).toBe("110M");
  expect(tokenLabel(1)).toBe("1 token");
  expect(tokenLabel(850)).toBe("850 tokens");
  expect(tokenLabel(48_240)).toBe("48.2K tokens");
  expect(tokenLabel(312_400)).toBe("312K tokens");
  // Just under a million rounds to a million, not to "1000K".
  expect(tokenLabel(999_499)).toBe("999K tokens");
  expect(tokenLabel(999_500)).toBe("1M tokens");
  expect(tokenLabel(1_240_000)).toBe("1.2M tokens");
  // Past a billion it counts in billions, as the figures beside it in Settings → Usage do, not "1235M".
  expect(tokenLabel(999_499_999)).toBe("999M tokens");
  expect(tokenLabel(999_500_000)).toBe("1B tokens");
  expect(tokenLabel(1_235_000_000)).toBe("1.2B tokens");
  const usage = { inputTokens: 1200, outputTokens: 340, cacheReadTokens: 0, cacheWriteTokens: 0 };
  expect(tokenBreakdown(usage)).toBe(`${(1200).toLocaleString()} input · 340 output`);
  expect(tokenBreakdown({ ...usage, cacheReadTokens: 50, cacheWriteTokens: 7, runs: 3 })).toBe(`${(1200).toLocaleString()} input · 340 output · 50 cache read · 7 cache write · 3 runs`);
  expect(tokenBreakdown({ ...usage, runs: 1 })).not.toContain("runs");
  expect(formatCacheHitRate({ inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 })).toBe("—");
  expect(formatCacheHitRate({ inputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 20 })).toBe("0%");
  expect(formatCacheHitRate({ inputTokens: 1000, cacheReadTokens: 5, cacheWriteTokens: 0 })).toBe("<1%");
  expect(formatCacheHitRate({ inputTokens: 54, cacheReadTokens: 5_807_985, cacheWriteTokens: 675_600 })).toBe("90%");
  expect(formatCacheHitRate({ inputTokens: 1, cacheReadTokens: 999, cacheWriteTokens: 0 })).toBe(">99%");
  expect(formatCacheHitRate({ inputTokens: 0, cacheReadTokens: 500, cacheWriteTokens: 0 })).toBe("100%");
  expect(cacheHitDescription({ inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 })).toBe("No input tokens reported.");
  expect(cacheHitDescription({ inputTokens: 200, cacheReadTokens: 800, cacheWriteTokens: 0 }))
    .toBe(`800 of ${(1000).toLocaleString()} input tokens read from cache`);
  expect(cacheHitDescription({ inputTokens: 100, cacheReadTokens: 800, cacheWriteTokens: 100 }))
    .toBe(`800 of ${(1000).toLocaleString()} input tokens read from cache · 100 cache write`);
});

it("computes initials from names", () => {
  expect(initials("Matthew Berman")).toBe("MB");
  expect(initials("  ada   king  lovelace ")).toBe("AL");
  expect(initials("matt")).toBe("MA");
  expect(initials("   ")).toBe("?");
});

it("leaves a missing or unreadable date blank", () => {
  expect(relTime()).toBe("");
  expect(relTime("not a date")).toBe("");
  expect(absTime()).toBe("");
  expect(absTime("not a date")).toBe("");
  expect(absTime("2030-01-10T12:00:00Z")).toBe(new Date("2030-01-10T12:00:00Z").toLocaleString());
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2030-01-10T12:00:00Z"));
  // Older than a week reads as the day.
  expect(relTime("2030-01-01T12:00:00Z")).toBe(new Date("2030-01-01T12:00:00Z").toLocaleDateString());
});

it("formats inline dates cleanly and checks whether two timestamps share a calendar day", () => {
  const now = new Date(2026, 11, 5, 14, 30, 0);
  const todayMorning = new Date(2026, 11, 5, 9, 0, 0).toISOString();
  const yesterday = new Date(2026, 11, 4, 18, 0, 0).toISOString();
  const earlierThisYear = new Date(2026, 10, 18, 12, 0, 0).toISOString();
  const previousYear = new Date(2025, 10, 18, 12, 0, 0).toISOString();

  expect(inlineDay(todayMorning, now)).toBe("today");
  expect(inlineDay(yesterday, now)).toBe("yesterday");
  expect(inlineDay(earlierThisYear, now)).toBe(new Date(earlierThisYear).toLocaleDateString(undefined, { month: "short", day: "numeric" }));
  expect(inlineDay(previousYear, now)).toBe(new Date(previousYear).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" }));
  expect(inlineDay(undefined, now)).toBe("");
  expect(inlineDay("bad", now)).toBe("");

  expect(sameCalendarDay(todayMorning, now.toISOString())).toBe(true);
  expect(sameCalendarDay(yesterday, now.toISOString())).toBe(false);
  expect(sameCalendarDay(undefined, now.toISOString())).toBe(false);
});

it("keeps a share between 0 and 100 percent, counts things in the singular or plural, and reads frames as timecode", () => {
  expect(pct(0.424)).toBe("42%");
  expect(pct(1.7)).toBe("100%");
  expect(pct(-0.2)).toBe("0%");
  expect(plural(1, "cut")).toBe("1 cut");
  expect(plural(0, "cut")).toBe("0 cuts");
  expect(plural(2, "reply", "replies")).toBe("2 replies");
});

it("says a time to the millisecond only when another falls in the same second", () => {
  expect(distinctClock(167.12, [167.12, 200])).toBe("2:47");
  expect(distinctClock(167.12, [167.12, 167.8])).toBe("2:47.120");
  expect(distinctClock(167.8, [167.12, 167.8])).toBe("2:47.800");
});

it("rounds remaining export time honestly into plain human buckets", () => {
  expect(remainingTimeLabel(0)).toBe("Less than a minute left");
  expect(remainingTimeLabel(12)).toBe("Less than a minute left");
  expect(remainingTimeLabel(44.9)).toBe("Less than a minute left");
  expect(remainingTimeLabel(45)).toBe("About 1 min left");
  expect(remainingTimeLabel(89)).toBe("About 1 min left");
  expect(remainingTimeLabel(90)).toBe("About 2 min left");
  expect(remainingTimeLabel(245)).toBe("About 4 min left");
  expect(remainingTimeLabel(59 * 60 + 20)).toBe("About 59 min left");
  expect(remainingTimeLabel(59 * 60 + 30)).toBe("About 1 hr left");
  expect(remainingTimeLabel(3600)).toBe("About 1 hr left");
  expect(remainingTimeLabel(4500)).toBe("About 1 hr 15 min left");
  expect(remainingTimeLabel(7200)).toBe("About 2 hr left");
  expect(remainingTimeLabel(-5)).toBe("");
  expect(remainingTimeLabel(Number.NaN)).toBe("");
  expect(remainingTimeLabel(Number.POSITIVE_INFINITY)).toBe("");
});

it("formats transfer speeds cleanly and ignores non-positive or non-finite values", () => {
  expect(fmtRate(0)).toBe("");
  expect(fmtRate(-10)).toBe("");
  expect(fmtRate(Number.NaN)).toBe("");
  expect(fmtRate(Number.POSITIVE_INFINITY)).toBe("");
  expect(fmtRate(0.2)).toBe("1 B/s");
  expect(fmtRate(512.4)).toBe("512 B/s");
  expect(fmtRate(512 * 1024)).toBe("512 KB/s");
  expect(fmtRate(14.8 * 1024 ** 2)).toBe("14.8 MB/s");
  expect(fmtRate(1.12 * 1024 ** 3)).toBe("1.12 GB/s");
});

it("gives a name's field room for its wide letters", () => {
  expect(nameFieldWidth("skill", 9)).toBe(10);
  expect(nameFieldWidth("editing-style", 9)).toBe(14);
  // Measured in Windows' font: this name is 15.9ch wide.
  expect(nameFieldWidth("common-mammals", 9)).toBeGreaterThan(16);
});
