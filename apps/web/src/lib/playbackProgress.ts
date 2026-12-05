import type { Render } from "@scarlet/shared";
import type { TimeRange } from "@scarlet/timeline";

interface PlaybackProgressEntry {
  state: "queued" | "running" | "done";
  progress: number;
  updatedAt: number;
}

const MAX_ENTRIES = 128;
const entries = new Map<string, PlaybackProgressEntry>();
const listeners = new Map<string, Set<() => void>>();

const scopeKey = (projectId: string, version: string) => `${projectId}\0${version}`;
const snapRange = (t: number) => Math.round(t * 10_000);
const rangeKey = (projectId: string, version: string, range: TimeRange) =>
  `${projectId}\0${version}\0${snapRange(range.start)}:${snapRange(range.end)}`;

function notify(projectId: string, version: string) {
  const subs = listeners.get(scopeKey(projectId, version));
  if (!subs) return;
  for (const fn of subs) fn();
}

/** Record live encoder progress from `render.updated` for segmented playback renders without touching project store renders. */
export function reportPlaybackRenderProgress(render: Pick<Render, "projectId" | "version" | "kind" | "state" | "range" | "progress">) {
  if (render.kind !== "playback" || !render.range) return;
  const key = rangeKey(render.projectId, render.version, render.range);
  if (render.state === "failed" || render.state === "cancelled") {
    if (entries.delete(key)) notify(render.projectId, render.version);
    return;
  }
  const raw = render.state === "done" ? 1 : Math.min(1, Math.max(0, render.progress ?? 0));
  const prev = entries.get(key);
  // Keep progress monotonic for a running/completed render so late out-of-order ticks never jump backwards.
  const progress = prev && prev.state !== "done" && render.state === "running" ? Math.max(prev.progress, raw) : raw;
  const changed = !prev || prev.state !== render.state || Math.abs(prev.progress - progress) >= 0.005;
  entries.delete(key);
  entries.set(key, { state: render.state, progress, updatedAt: Date.now() });
  while (entries.size > MAX_ENTRIES) {
    const oldest = entries.keys().next().value;
    if (oldest !== undefined) entries.delete(oldest);
    else break;
  }
  if (changed) notify(render.projectId, render.version);
}

/** Live 0..1 progress for one playback section when the engine has reported real progress; undefined while queued or unknown. */
export function playbackSectionProgress(projectId: string, version: string, range: TimeRange): number | undefined {
  const entry = entries.get(rangeKey(projectId, version, range));
  if (!entry) return undefined;
  if (entry.state === "done") return 1;
  if (entry.state === "running" && entry.progress > 0) return entry.progress;
  return undefined;
}

/** Subscribe to playback progress updates for one `(projectId, version)` stream. */
export function subscribePlaybackProgress(projectId: string, version: string, listener: () => void): () => void {
  const key = scopeKey(projectId, version);
  let subs = listeners.get(key);
  if (!subs) {
    subs = new Set();
    listeners.set(key, subs);
  }
  subs.add(listener);
  return () => {
    subs.delete(listener);
    if (!subs.size) listeners.delete(key);
  };
}

/** Combine ready sections and live per-section render progress into one 0..1 fraction, or undefined when none is known yet. */
export function aggregatePlaybackProgress(
  projectId: string,
  version: string,
  ranges: readonly TimeRange[],
  first: number,
  last: number,
  isReady: (index: number) => boolean,
): number | undefined {
  if (first < 0 || last < first || last >= ranges.length) return undefined;
  const total = last - first + 1;
  let sum = 0;
  let hasMeasured = false;
  for (let i = first; i <= last; i++) {
    if (isReady(i)) {
      sum += 1;
      hasMeasured = true;
      continue;
    }
    const p = playbackSectionProgress(projectId, version, ranges[i]!);
    if (p !== undefined) {
      sum += p;
      hasMeasured = true;
    }
  }
  if (!hasMeasured) return undefined;
  return Math.min(1, Math.max(0, sum / total));
}

export function resetPlaybackProgress() {
  entries.clear();
  listeners.clear();
}
