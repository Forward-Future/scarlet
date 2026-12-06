/**
 * Shared segment helpers: timeline slicing, ffconcat escaping, atomic temp-file
 * staging/publishing, scratch directories, and bounded parallel batch execution.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { clipRange, firstIndex } from "@scarlet/timeline";
import type { Timeline, TimeRange } from "@scarlet/timeline";

/** Preserve compositing order while visiting each clip only in segments it intersects. */
export function segmentTimelines(timeline: Timeline, ranges: TimeRange[]): Timeline[] {
  const parts: Timeline[] = ranges.map(() => ({
    ...timeline,
    tracks: timeline.tracks.map(track => ({ ...track, clips: [] })),
  }));
  const ends = ranges.map(r => r.end);
  timeline.tracks.forEach((track, trackIndex) => {
    for (const clip of track.clips) {
      if (clip.enabled === false) continue;
      const { start, end } = clipRange(clip);
      const lo = firstIndex(ends, rangeEnd => rangeEnd > start);
      for (let i = lo; i < ranges.length && ranges[i]!.start < end; i++) {
        parts[i]!.tracks[trackIndex]!.clips.push(clip);
      }
    }
  });
  return parts;
}

export function exportSegments(ranges: TimeRange[], trim?: TimeRange): TimeRange[] {
  if (!trim) return ranges;
  return ranges.filter(r => r.end > trim.start && r.start < trim.end)
    .map(r => ({ start: Math.max(trim.start, r.start), end: Math.min(trim.end, r.end) }));
}

export function concatFile(f: string): string {
  return `file '${path.resolve(f).replace(/\\/g, "/").replace(/'/g, "'\\''")}'`;
}

export async function fileHasContent(file: string): Promise<boolean> {
  try {
    const stat = await fs.stat(file);
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
}

/**
 * A Windows scanner can briefly hold the just-closed file. Retry only the rename so we
 * never have to re-encode it. An existing export may be unrelated to this render, while
 * a completed cache entry at the same content key can be used by both writers.
 */
export async function publishRenderFile(temp: string, file: string, kind: "cache" | "output", signal?: AbortSignal): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    try {
      await fs.rename(temp, file);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      const locked = code === "EPERM" || code === "EACCES" || code === "EBUSY";
      // The staging scope removes our temporary file when another writer won.
      if (kind === "cache" && (locked || code === "EEXIST") && await fileHasContent(file)) return;
      const wait = [50, 150, 350][attempt];
      if (!locked || wait === undefined) throw err;
      await delay(wait, undefined, { signal });
    }
  }
}

/** Run `work` writing into a unique sibling temp path, always cleaning it up on exit. */
export async function withStagedFile<T>(target: string, suffix: string, work: (temp: string) => Promise<T>): Promise<T> {
  const temp = `${target}.${randomUUID()}.${suffix}`;
  try {
    return await work(temp);
  } finally {
    await fs.rm(temp, { force: true });
  }
}

/** Run `work` in a new directory named `prefix` plus a random suffix under `parent` (default os.tmpdir()), removed on exit. */
export async function withTempDir<T>(parent: string | undefined, prefix: string, work: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(parent ?? os.tmpdir(), prefix));
  try {
    return await work(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

/**
 * Stop siblings on failure and wait for every encoder and temporary file to drain. Once `stop` is aborted no worker takes
 * another item, the ones under way finish, and the batch then rejects with its reason if any item was left.
 */
export async function renderBatch(
  count: number, concurrency: number, parent: AbortSignal | undefined,
  render: (index: number, signal: AbortSignal) => Promise<void>, stop?: AbortSignal,
): Promise<void> {
  const failed = new AbortController();
  const signal = parent ? AbortSignal.any([parent, failed.signal]) : failed.signal;
  let next = 0;
  async function worker() {
    try {
      while (next < count && !signal.aborted && !stop?.aborted) await render(next++, signal);
    } catch (error) {
      // An item that saw `stop` before it began left nothing half-done: the others go on to their ends.
      if (stop?.aborted && error === stop.reason) return;
      failed.abort(error);
    }
  }
  await Promise.all(Array.from({ length: Math.min(count, concurrency) }, worker));
  signal.throwIfAborted();
  if (stop?.aborted && next < count) throw stop.reason;
}
