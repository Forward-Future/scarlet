import { expect, it } from "vitest";
import { emptyTimeline, timelineFromKeepRanges, type Timeline } from "@scarlet/timeline";
import { fastReleases, ignoredValues, introducedStretchedGraphics, newClipEdges, stretchedGraphicText, validateOps } from "./timeline-validation.js";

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

it("finds what an edit gives a mask that its shape isn't drawn from, and a shape given to its keyframes alone", () => {
  const found = (patch: object) => ignoredValues([{ op: "updateClip", clipId: "c1", patch }]);
  const iris = (mask: object) => [{ time: 0, mask: { ...mask, radius: 0 } }, { time: 1, mask: { ...mask, radius: 1 }, transform: { scale: 1.1 } }];
  expect(found({ mask: { centerX: 0.8, radius: 0.2, feather: 0.1 } })).toEqual([{ mask: "linear", keys: ["centerX", "radius"] }]);
  expect(found({ mask: { shape: "circle", x: 0.8, y: 0.8, radius: 0.2 } })).toEqual([{ mask: "circle", keys: ["x", "y"] }]);
  expect(found({ keyframes: iris({ shape: "circle" }) })).toEqual([{ mask: "keyframes", keys: ["shape"] }, { mask: "keyframes", keys: ["shape"] }]);
  // Said again in the keyframes, the clip's own shape is drawn all the same.
  expect(found({ mask: { shape: "circle", radius: 0 }, keyframes: iris({ shape: "circle" }) })).toEqual([]);
  expect(found({ keyframes: iris({}) })).toEqual([]);
  expect(found({ mask: null, effects: [{ type: "glow", enabled: false }] })).toEqual([]);
});

it("finds a mask given where none is read: in a transform, on a track or on a caption", () => {
  const mask = { shape: "circle", radius: 0.2 }, whole = [{ mask: "circle", keys: ["shape", "radius"] }];
  const clip = { kind: "media", mediaId: "m1", sourceIn: 0, sourceOut: 1, timelineIn: 0 };
  expect(ignoredValues([{ op: "updateClip", clipId: "c1", patch: { transform: { scale: 0.5, mask } } }])).toEqual(whole);
  expect(ignoredValues([{ op: "updateTrack", trackId: "v2", patch: { mask } }])).toEqual(whole);
  expect(ignoredValues([{ op: "addClip", trackId: "c1", clip: { kind: "caption", text: "Hi", timelineIn: 0, timelineOut: 1, mask } }])).toEqual(whole);
  expect(ignoredValues({ tracks: [{ id: "v2", kind: "video", mask, clips: [{ ...clip, mask }] }] })).toEqual(whole);
  // On the clip itself it is drawn, whichever way the clip comes in.
  expect(ignoredValues([{ op: "addClip", trackId: "v1", clip: { ...clip, mask } }, { op: "updateClip", clipId: "c1", patch: { mask } },
    { op: "addTrack", track: { kind: "video", clips: [{ kind: "color", timelineIn: 0, timelineOut: 1, mask }] } }])).toEqual([]);
  // A clip given without its kind is what it plays, here as in the save.
  const { kind: _kind, ...unnamed } = clip;
  expect(ignoredValues([{ op: "addClip", trackId: "v1", clip: { ...unnamed, mask } }])).toEqual([]);
  expect(ignoredValues([{ op: "addClip", trackId: "c1", clip: { text: "Hi", timelineIn: 0, timelineOut: 1, mask } }])).toEqual(whole);
  // A name Scarlet has no shape for is said, not tripped over: the edit is in by the time this runs.
  expect(ignoredValues([{ op: "updateTrack", trackId: "v2", patch: { mask: { shape: "ellipse" } } }, { op: "updateTrack", trackId: "v2", patch: { mask: { shape: "constructor" } } }]))
    .toEqual([{ mask: "ellipse", keys: ["shape"] }, { mask: "constructor", keys: ["shape"] }]);
});

it("refuses newly time-stretched or speed-ramped rendered graphics while allowing 1x reverse, splits of pre-existing stretched graphics, normal video speed changes, and freeze frames", () => {
  const media = [
    { id: "cam", kind: "video", name: "Camera.mp4" },
    { id: "gfx1", kind: "graphic", name: "Card.mov" },
    { id: "gfx2", kind: "graphic", name: "Chart.mov" },
  ];
  const makeTl = (clips: Timeline["tracks"][number]["clips"]): Timeline => ({
    ...emptyTimeline("prj"),
    tracks: [{ id: "v1", kind: "video", name: "V1", muted: false, hidden: false, clips }],
  });
  const base = makeTl([
    { id: "old_stretched", kind: "media", mediaId: "gfx1", timelineIn: 0, sourceIn: 0, sourceOut: 5, speed: 0.75, volume: 1, opacity: 1, enabled: true, effects: [] },
  ]);
  const next = makeTl([
    // Pre-existing stretched graphic split into two new clip IDs by an unrelated cut: allowed.
    { id: "old_stretched_left", kind: "media", mediaId: "gfx1", timelineIn: 0, sourceIn: 0, sourceOut: 2, speed: 0.75, volume: 1, opacity: 1, enabled: true, effects: [] },
    { id: "old_stretched_right", kind: "media", mediaId: "gfx1", timelineIn: 2, sourceIn: 2.5, sourceOut: 5, speed: 0.75, volume: 1, opacity: 1, enabled: true, effects: [] },
    // Video speed change: allowed.
    { id: "v_fast", kind: "media", mediaId: "cam", timelineIn: 5, sourceIn: 0, sourceOut: 10, speed: 2, volume: 1, opacity: 1, enabled: true, effects: [] },
    // Normal graphic at speed 1, and reversed graphic at speed 1: allowed.
    { id: "g_ok", kind: "media", mediaId: "gfx1", timelineIn: 10, sourceIn: 0, sourceOut: 5, speed: 1, volume: 1, opacity: 1, enabled: true, effects: [] },
    { id: "g_rev", kind: "media", mediaId: "gfx1", timelineIn: 12, sourceIn: 0, sourceOut: 2, speed: 1, reverse: true, volume: 1, opacity: 1, enabled: true, effects: [] },
    // Freeze-frame graphic: allowed.
    { id: "g_freeze", kind: "media", mediaId: "gfx1", timelineIn: 15, sourceIn: 2, sourceOut: 6, speed: 0.5, freezeFrame: true, volume: 1, opacity: 1, enabled: true, effects: [] },
    // Newly stretched graphic: refused.
    { id: "g_slow", kind: "media", mediaId: "gfx1", timelineIn: 20, sourceIn: 0, sourceOut: 5, speed: 0.65, volume: 1, opacity: 1, enabled: true, effects: [] },
    // Speed-ramped graphic: refused.
    { id: "g_ramp", kind: "media", mediaId: "gfx2", timelineIn: 30, sourceIn: 0, sourceOut: 5, speed: 1, speedKeyframes: [{ time: 0, speed: 1 }, { time: 5, speed: 1.5 }], volume: 1, opacity: 1, enabled: true, effects: [] },
  ]);
  // The same clip given a graphic drawn again keeps the speed it had: allowed. Made slower still, it isn't.
  const redrawn = (speed: number) => makeTl([{ ...base.tracks[0]!.clips[0]!, mediaId: "gfx2", speed } as never]);
  expect(introducedStretchedGraphics(base, redrawn(0.75), media)).toEqual([]);
  expect(introducedStretchedGraphics(base, redrawn(0.6), media)).toMatchObject([{ clipId: "old_stretched", speed: 0.6 }]);
  const found = introducedStretchedGraphics(base, next, media);
  expect(found).toEqual([
    { clipId: "g_slow", mediaId: "gfx1", name: "Card.mov", speed: 0.65 },
    { clipId: "g_ramp", mediaId: "gfx2", name: "Chart.mov", hasSpeedKeyframes: true },
  ]);
  expect(stretchedGraphicText(found[0]!)).toBe("clip g_slow (Card.mov) sets speed 0.65× on a rendered graphic");
  expect(stretchedGraphicText(found[1]!)).toBe("clip g_ramp (Chart.mov) sets speedKeyframes on a rendered graphic");
});
