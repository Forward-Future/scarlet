import { mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CACHE_TOUCH_INTERVAL_MS, fileHasContent, touchCacheIfStale } from "./segmentUtils.js";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "scarlet-segment-utils-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

it("refreshes mtime on cache reuse only when older than the touch interval", async () => {
  const file = join(dir, "seg.mp4");
  writeFileSync(file, "cached-bytes");

  const now = Date.now();
  const recent = new Date(now - 5 * 60 * 1000);
  utimesSync(file, recent, recent);
  const recentMtime = statSync(file).mtimeMs;

  touchCacheIfStale(file, recentMtime, now);
  await new Promise(r => setTimeout(r, 25));
  expect(statSync(file).mtimeMs).toBe(recentMtime);

  const stale = new Date(now - CACHE_TOUCH_INTERVAL_MS - 60_000);
  utimesSync(file, stale, stale);
  const staleMtime = statSync(file).mtimeMs;

  expect(await fileHasContent(file)).toBe(true);
  await vi.waitFor(() => expect(statSync(file).mtimeMs).toBeGreaterThan(staleMtime + 60_000));
});
