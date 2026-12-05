import { afterEach, expect, it, vi } from "vitest";
import {
  aggregatePlaybackProgress,
  playbackSectionProgress,
  reportPlaybackRenderProgress,
  resetPlaybackProgress,
  subscribePlaybackProgress,
} from "./playbackProgress";

afterEach(() => {
  resetPlaybackProgress();
});

it("tracks live playback render progress monotonically per version and range, ignoring non-playback renders", () => {
  const notified = vi.fn();
  const unsub = subscribePlaybackProgress("prj_1", "v2", notified);

  // Non-playback renders are ignored.
  reportPlaybackRenderProgress({ projectId: "prj_1", version: "v2", kind: "full", state: "running", range: { start: 0, end: 4 }, progress: 0.5 });
  expect(playbackSectionProgress("prj_1", "v2", { start: 0, end: 4 })).toBeUndefined();
  expect(notified).not.toHaveBeenCalled();

  // Queued / 0 progress stays indeterminate until encoder ticks arrive.
  reportPlaybackRenderProgress({ projectId: "prj_1", version: "v2", kind: "playback", state: "queued", range: { start: 0, end: 4 }, progress: 0 });
  expect(playbackSectionProgress("prj_1", "v2", { start: 0, end: 4 })).toBeUndefined();

  // Running progress updates and stays monotonic against late out-of-order ticks.
  reportPlaybackRenderProgress({ projectId: "prj_1", version: "v2", kind: "playback", state: "running", range: { start: 0, end: 4 }, progress: 0.42 });
  expect(playbackSectionProgress("prj_1", "v2", { start: 0, end: 4 })).toBeCloseTo(0.42, 4);
  reportPlaybackRenderProgress({ projectId: "prj_1", version: "v2", kind: "playback", state: "running", range: { start: 0, end: 4 }, progress: 0.3 });
  expect(playbackSectionProgress("prj_1", "v2", { start: 0, end: 4 })).toBeCloseTo(0.42, 4);

  // Completion reports 1; cancellation/failure clears it.
  reportPlaybackRenderProgress({ projectId: "prj_1", version: "v2", kind: "playback", state: "done", range: { start: 0, end: 4 }, progress: 1 });
  expect(playbackSectionProgress("prj_1", "v2", { start: 0, end: 4 })).toBe(1);
  reportPlaybackRenderProgress({ projectId: "prj_1", version: "v2", kind: "playback", state: "cancelled", range: { start: 0, end: 4 }, progress: 0 });
  expect(playbackSectionProgress("prj_1", "v2", { start: 0, end: 4 })).toBeUndefined();

  expect(notified).toHaveBeenCalled();
  unsub();
});

it("aggregates ready sections and live per-section progress across multi-section waits", () => {
  const ranges = [{ start: 0, end: 4 }, { start: 4, end: 8 }, { start: 8, end: 12 }];

  // Nothing ready and no encoder progress yet -> indeterminate.
  expect(aggregatePlaybackProgress("prj_1", "v2", ranges, 0, 1, () => false)).toBeUndefined();

  // Live ticks on both sections rendering in parallel combine smoothly.
  reportPlaybackRenderProgress({ projectId: "prj_1", version: "v2", kind: "playback", state: "running", range: ranges[0]!, progress: 0.6 });
  reportPlaybackRenderProgress({ projectId: "prj_1", version: "v2", kind: "playback", state: "running", range: ranges[1]!, progress: 0.2 });
  expect(aggregatePlaybackProgress("prj_1", "v2", ranges, 0, 1, () => false)).toBeCloseTo(0.4, 4);

  // First section ready in buffer + second at 70% -> 85%.
  reportPlaybackRenderProgress({ projectId: "prj_1", version: "v2", kind: "playback", state: "running", range: ranges[1]!, progress: 0.7 });
  expect(aggregatePlaybackProgress("prj_1", "v2", ranges, 0, 1, i => i === 0)).toBeCloseTo(0.85, 4);
});
