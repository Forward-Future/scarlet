import { expect, it } from "vitest";
import { timelineFromKeepRanges } from "@scarlet/timeline";
import { fastReleases, newClipEdges, validateOps } from "./timeline-validation.js";

it("lists a cut at a second where another clip of the recording plays straight on", () => {
  // 0-10 and 10-20 are the halves of a split, and 5-10 plays again after them: its end at 10 s is a real cut.
  const next = timelineFromKeepRanges("prj", "cam", [{ start: 0, end: 10 }, { start: 10, end: 20 }, { start: 5, end: 10 }]);
  const repeat = next.tracks.flatMap(t => t.clips).filter(c => c.kind === "media" && c.sourceIn === 5).map(c => c.id);
  const edges = newClipEdges(null, next, [{ id: "cam", duration: 20 }]);
  expect(edges.map(e => [e.side, e.source])).toEqual([["in", 5], ["out", 10]]);
  expect(repeat).toContain(edges[1]!.clipId);
});

it("fills in the stock skills' loudness and voice cleanup defaults where an effect leaves them out, and keeps what it gives", () => {
  const checked = validateOps([
    { op: "setTimeline", patch: { audioEffects: [{ type: "loudnorm", params: {} }, { type: "limiter", params: {} }] } },
    { op: "updateTrack", trackId: "a1", patch: { effects: [{ type: "loudnorm", params: { I: -16 } }, { type: "voiceCleanup" }] } },
    { op: "updateClip", clipId: "c1", patch: { effects: [{ type: "voiceCleanup", params: { amount: 0.5 } }, { type: "constructor", params: {} }] } },
  ]);
  expect(checked.ok).toBe(true);
  if (!checked.ok) return;
  const [master, track, clip] = checked.ops as Array<{ patch: { audioEffects?: Array<{ params: object }>; effects?: Array<{ params: object }> } }>;
  expect(master!.patch.audioEffects!.map(e => e.params)).toEqual([{ i: -14, tp: -1 }, {}]);
  expect(track!.patch.effects!.map(e => e.params)).toEqual([{ I: -16, tp: -1 }, { mix: 0.67 }]);
  expect(clip!.patch.effects!.map(e => e.params)).toEqual([{ amount: 0.5 }, {}]);
});

it("finds compressors, gates and limiters whose release is so short it distorts the voice, wherever an edit puts them", () => {
  const seconds = { type: "compressor", params: { attack: 0.015, release: 0.15 } };
  const gate = { type: "expander", params: { attack: 0.01, release: 0.15 } };
  const milliseconds = { type: "compressor", params: { attack: 15, release: 150 } };
  expect(fastReleases([
    { op: "updateTrack", trackId: "a1", patch: { effects: [seconds, milliseconds, gate] } },
    { op: "updateClip", clipId: "c1", patch: { effects: [{ ...seconds, enabled: false }, { type: "compressor", params: {} }, { type: "reverb", params: { release: 0.1 } }] } },
    { op: "setTimeline", patch: { audioEffects: [{ type: "limiter", params: { release: 0.05 } }] } },
  ])).toEqual([{ type: "compressor", release: 0.15 }, { type: "expander", release: 0.15 }, { type: "limiter", release: 0.05 }]);
  expect(fastReleases([{ op: "updateTrack", trackId: "a1", patch: { effects: [milliseconds] } }])).toEqual([]);
});
