import { describe, expect, it } from "vitest";
import { applyOps } from "./ops.js";
import { bulkSweepFromOps, bulkSweepOnly } from "./bulkSweep.js";
import { emptyTimeline, makeMediaClip, makeTrack } from "./builders.js";
import type { Timeline } from "./timelineSchema.js";

function sampleTimeline(): Timeline {
  const base = emptyTimeline("prj_1");
  return {
    ...base,
    tracks: [
      {
        ...makeTrack("video", "Main", "v1"),
        clips: [
          makeMediaClip("cam", 0, 10, 0, { id: "v1_1" }),
          makeMediaClip("cam", 12, 22, 10, { id: "v1_2" }),
          makeMediaClip("cam", 25, 35, 20, { id: "v1_3" }),
        ],
      },
      {
        ...makeTrack("video", "Overlays", "v2"),
        clips: [
          makeMediaClip("card", 0, 3, 2, { id: "ov_1" }),
          makeMediaClip("card", 0, 3, 12, { id: "ov_2" }),
          makeMediaClip("card", 0, 3, 22, { id: "ov_3" }),
        ],
      },
      {
        ...makeTrack("audio", "SFX", "a_sfx"),
        clips: [
          makeMediaClip("sfx_pf", 0, 0.24, 1, { id: "sfx_1" }),
          makeMediaClip("sfx_ms", 0, 0.28, 4.2, { id: "sfx_2" }),
          makeMediaClip("sfx_pf", 0, 0.24, 18.5, { id: "sfx_3" }),
          makeMediaClip("sfx_wipe", 0, 0.4, 25, { id: "sfx_wipe" }),
        ],
      },
      {
        ...makeTrack("caption", "Captions", "c1"),
        clips: [
          { id: "cap_1", kind: "caption", text: "One", timelineIn: 1, timelineOut: 3, enabled: true },
          { id: "cap_2", kind: "caption", text: "Two", timelineIn: 5, timelineOut: 7, enabled: true },
          { id: "cap_3", kind: "caption", text: "Three", timelineIn: 12, timelineOut: 14, enabled: true },
        ],
      },
    ],
  };
}

describe("bulkSweepOnly", () => {
  it("detects bulk removal of 3+ sound effect clips while keeping other SFX intact", () => {
    const before = sampleTimeline();
    const after = applyOps(before, [
      { op: "removeClip", clipId: "sfx_1" },
      { op: "removeClip", clipId: "sfx_2" },
      { op: "removeClip", clipId: "sfx_3" },
    ]);
    expect(bulkSweepOnly(before, after)).toEqual({
      kind: "remove",
      count: 3,
      start: 1,
      end: 18.74,
    });

    // Sting transitions paired with audio swooshes (non-primary video + audio) also collapse as one removal sweep.
    const wipeAndSwoosh = applyOps(before, [
      { op: "removeClip", clipId: "ov_1" },
      { op: "removeClip", clipId: "sfx_1" },
      { op: "removeClip", clipId: "ov_2" },
      { op: "removeClip", clipId: "sfx_2" },
    ]);
    expect(bulkSweepOnly(before, wipeAndSwoosh)).toEqual({
      kind: "remove",
      count: 4,
      start: 1,
      end: 15,
    });
  });

  it("does not collapse removal of fewer than 3 clips", () => {
    const before = sampleTimeline();
    const after = applyOps(before, [
      { op: "removeClip", clipId: "sfx_1" },
      { op: "removeClip", clipId: "sfx_2" },
    ]);
    expect(bulkSweepOnly(before, after)).toBeUndefined();
  });

  it("never collapses removal of primary video track clips", () => {
    const before = sampleTimeline();
    const after = applyOps(before, [
      { op: "removeClip", clipId: "v1_1" },
      { op: "removeClip", clipId: "v1_2" },
      { op: "removeClip", clipId: "v1_3" },
    ]);
    expect(bulkSweepOnly(before, after)).toBeUndefined();
  });

  it("detects uniform audio volume, effects, caption style, and transition sweeps across 3+ clips", () => {
    const before = sampleTimeline();
    const quieter = applyOps(before, [
      { op: "updateClip", clipId: "sfx_1", patch: { volume: 0.4 } },
      { op: "updateClip", clipId: "sfx_2", patch: { volume: 0.4 } },
      { op: "updateClip", clipId: "sfx_3", patch: { volume: 0.4 } },
    ]);
    expect(bulkSweepOnly(before, quieter)).toEqual({ kind: "audio", count: 3, start: 1, end: 18.74 });

    const styled = applyOps(before, [
      { op: "updateClip", clipId: "cap_1", patch: { style: { fontSize: 64 } } },
      { op: "updateClip", clipId: "cap_2", patch: { style: { fontSize: 64 } } },
      { op: "updateClip", clipId: "cap_3", patch: { style: { fontSize: 64 } } },
    ]);
    expect(bulkSweepOnly(before, styled)).toEqual({ kind: "style", count: 3, start: 1, end: 14 });

    const fx = applyOps(before, [
      { op: "updateClip", clipId: "v1_1", patch: { effects: [{ type: "voiceCleanup", enabled: true, params: { mix: 0.7 } }] } },
      { op: "updateClip", clipId: "v1_2", patch: { effects: [{ type: "voiceCleanup", enabled: true, params: { mix: 0.7 } }] } },
      { op: "updateClip", clipId: "v1_3", patch: { effects: [{ type: "voiceCleanup", enabled: true, params: { mix: 0.7 } }] } },
    ]);
    expect(bulkSweepOnly(before, fx)).toEqual({ kind: "effects", count: 3, start: 0, end: 30 });
  });

  it("never collapses separate fixes of one kind, or switching the main footage off, into one sweep", () => {
    const before = sampleTimeline();
    const fixes = applyOps(before, [
      { op: "updateClip", clipId: "sfx_1", patch: { volume: 0.5 } },
      { op: "updateClip", clipId: "sfx_2", patch: { volume: 1.4 } },
      { op: "updateClip", clipId: "sfx_3", patch: { audioFadeOut: 0.1 } },
    ]);
    expect(bulkSweepOnly(before, fixes)).toBeUndefined();
    const off = applyOps(before, ["v1_1", "v1_2", "v1_3"].map(clipId => ({ op: "updateClip" as const, clipId, patch: { enabled: false } })));
    expect(bulkSweepOnly(before, off)).toBeUndefined();
    // The same change made to every clip still is one: one level set, or every level moved by one amount.
    const set = applyOps(before, ["sfx_1", "sfx_2", "sfx_3"].map(clipId => ({ op: "updateClip" as const, clipId, patch: { audioFadeOut: 0.1 } })));
    expect(bulkSweepOnly(before, set)?.kind).toBe("audio");
    const varied = applyOps(before, [
      { op: "updateClip", clipId: "sfx_1", patch: { volume: 0.8 } },
      { op: "updateClip", clipId: "sfx_2", patch: { volume: 0.6 } },
      { op: "updateClip", clipId: "sfx_3", patch: { volume: 1 } },
    ]);
    const halved = applyOps(varied, [
      { op: "updateClip", clipId: "sfx_1", patch: { volume: 0.4 } },
      { op: "updateClip", clipId: "sfx_2", patch: { volume: 0.3 } },
      { op: "updateClip", clipId: "sfx_3", patch: { volume: 0.5 } },
    ]);
    expect(bulkSweepOnly(varied, halved)?.kind).toBe("audio");
    const muted = applyOps(before, ["sfx_1", "sfx_2", "sfx_3"].map(clipId => ({ op: "updateClip" as const, clipId, patch: { enabled: false } })));
    expect(bulkSweepOnly(before, muted)?.kind).toBe("audio");
  });

  it("never collapses framing/punch-in edits, cuts, mixed edits, or clip additions", () => {
    const before = sampleTimeline();
    const punchIns = applyOps(before, [
      { op: "updateClip", clipId: "v1_1", patch: { transform: { scale: 1.15 } } },
      { op: "updateClip", clipId: "v1_2", patch: { transform: { scale: 1.15 } } },
      { op: "updateClip", clipId: "v1_3", patch: { transform: { scale: 1.15 } } },
    ]);
    expect(bulkSweepOnly(before, punchIns)).toBeUndefined();

    const mixed = applyOps(before, [
      { op: "removeClip", clipId: "sfx_1" },
      { op: "removeClip", clipId: "sfx_2" },
      { op: "removeClip", clipId: "sfx_3" },
      { op: "updateClip", clipId: "ov_1", patch: { opacity: 0.8 } },
    ]);
    expect(bulkSweepOnly(before, mixed)).toBeUndefined();

    const crossKind = applyOps(before, [
      { op: "removeClip", clipId: "sfx_1" },
      { op: "removeClip", clipId: "sfx_2" },
      { op: "removeClip", clipId: "cap_1" },
    ]);
    expect(bulkSweepOnly(before, crossKind)).toBeUndefined();
  });

  it("detects uniform updates from ops fallback, and leaves what it can't check to the timelines", () => {
    const ranges = [{ start: 1, end: 1.2 }, { start: 5, end: 5.3 }, { start: 20, end: 20.4 }];
    // A removal's ops don't say which track each clip was on, and the main footage never sweeps.
    expect(bulkSweepFromOps([{ op: "removeClip", clipId: "a" }, { op: "removeClip", clipId: "b" }, { op: "removeClip", clipId: "c" }], ranges))
      .toBeUndefined();
    expect(bulkSweepFromOps(["a", "b", "c"].map(clipId => ({ op: "updateClip", clipId, patch: { volume: 0.5 } })), ranges))
      .toEqual({ kind: "audio", count: 3, start: 1, end: 20.4 });
    // Separate fixes, or switching clips off, aren't a sweep it can read from the ops.
    expect(bulkSweepFromOps([
      { op: "updateClip", clipId: "a", patch: { volume: 0.5 } },
      { op: "updateClip", clipId: "b", patch: { volume: 1.4 } },
      { op: "updateClip", clipId: "c", patch: { audioFadeOut: 1 } },
    ], ranges)).toBeUndefined();
    expect(bulkSweepFromOps(["a", "b", "c"].map(clipId => ({ op: "updateClip", clipId, patch: { enabled: false } })), ranges)).toBeUndefined();

    expect(bulkSweepFromOps(
      [
        { op: "updateClip", clipId: "a", patch: { transform: { scale: 1.2 } } },
        { op: "updateClip", clipId: "b", patch: { transform: { scale: 1.2 } } },
        { op: "updateClip", clipId: "c", patch: { transform: { scale: 1.2 } } },
      ],
      [{ start: 1, end: 2 }, { start: 5, end: 6 }, { start: 10, end: 11 }],
    )).toBeUndefined();
  });
});
