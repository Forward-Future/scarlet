import { describe, expect, it } from "vitest";
import { applyOps } from "./ops.js";
import { bulkSweepFromOps, bulkSweepOnly } from "./bulkSweep.js";
import { emptyTimeline, makeMediaClip, makeTrack } from "./builders.js";
import type { Effect, Timeline } from "./timelineSchema.js";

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

  const shots = (stacks: Effect[][]) => {
    const tl = emptyTimeline("prj_1");
    tl.tracks[0]!.clips = stacks.map((effects, i) => makeMediaClip("cam", i * 5, i * 5 + 5, i * 15, { id: "shot" + i, effects }));
    return tl;
  };
  const sweep = { kind: "effects", count: 3, start: 0, end: 35 };

  it("keeps an identical appended or replaced grade together across separate shots with different existing effects", () => {
    const blur = { type: "blur", enabled: true, params: { radius: 4 } };
    const voice = { type: "voiceCleanup", enabled: false, params: {} };
    const grade = { type: "grade", enabled: true, params: { contrast: 1.1, exposure: .4 } };
    const reordered = { ...grade, params: { exposure: .4, contrast: 1.1 } };
    const old = { ...grade, params: { tint: .1 } };
    const different = shots([[], [blur], [old, voice]]);
    expect(bulkSweepOnly(different, shots([[grade], [blur, reordered], [old, voice, grade]]))).toEqual(sweep);
    expect(bulkSweepOnly(shots([[voice, old], [blur, old, voice], [old, old]]),
      shots([[voice, grade], [blur, grade, voice], [old, grade]]))).toEqual(sweep);

    // A different grade, a second adjustment, or a change to another effect is a separate edit.
    expect(bulkSweepOnly(different, shots([[grade], [blur, old], [old, voice, grade]]))).toBeUndefined();
    expect(bulkSweepOnly(different, shots([[grade], [voice, grade], [old, voice, grade]]))).toBeUndefined();
    expect(bulkSweepOnly(different, shots([[grade], [grade, blur], [old, voice, grade]]))).toBeUndefined();
    expect(bulkSweepOnly(different, shots([[grade], [blur, grade], [grade, voice]]))).toBeUndefined();
    expect(bulkSweepOnly(shots([[old], [old, voice], [old, old]]),
      shots([[grade], [grade, voice], [old, grade]]))).toBeUndefined();
    expect(bulkSweepOnly(shots([[old], [blur, voice], [old, voice, blur]]),
      shots([[grade], [grade, voice], [grade, voice, blur]]))).toBeUndefined();
    expect(bulkSweepOnly(shots([[old], [old, voice], [old, voice, blur]]),
      shots([[grade], [grade, voice], [grade, voice, old]]))).toBeUndefined();
  });

  it("compares all layers in order, including after replacing one grade on each clip", () => {
    const original = { type: "grade", enabled: true, params: { exposure: .1 } };
    const primary = { type: "grade", enabled: true, params: { exposure: .4 } };
    const secondary = { type: "grade", enabled: true, params: { saturation: .9 } };
    const finish = { type: "grade", enabled: true, params: { tint: -.02 } };
    const sound = { type: "voiceCleanup", enabled: true, params: {} };
    const stacks = [[original], [original, sound], [original, sound, original]];
    const before = shots(stacks);
    const append = (...effects: Effect[]) => shots(stacks.map(stack => [...stack, ...effects]));
    expect(bulkSweepOnly(before, append(primary, secondary, finish))).toEqual(sweep);
    const replaced = stacks.map(stack => [primary, ...stack.slice(1), secondary, finish]);
    expect(bulkSweepOnly(before, shots(replaced))).toEqual(sweep);

    // No other changes to the original stack, and the same ordered, enabled grades on every shot.
    expect(bulkSweepOnly(before, append(primary, sound))).toBeUndefined();
    expect(bulkSweepOnly(before, append(primary, { ...secondary, enabled: false }))).toBeUndefined();
    const varyLast = (...last: Effect[]) => bulkSweepOnly(before, shots([...replaced.slice(0, 2), last]));
    expect(varyLast(primary, sound, original, finish, secondary)).toBeUndefined();
    expect(varyLast(primary, sound, original, secondary)).toBeUndefined();
    expect(varyLast(primary, sound, primary, secondary, finish)).toBeUndefined();
    expect(varyLast(original, sound, original, secondary, finish)).toBeUndefined();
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

  it("detects bulk removal and uniform updates from ops fallback, and leaves what it can't check to the timelines", () => {
    const ranges = [{ start: 1, end: 1.2 }, { start: 5, end: 5.3 }, { start: 20, end: 20.4 }];
    expect(bulkSweepFromOps([{ op: "removeClip", clipId: "a" }, { op: "removeClip", clipId: "b" }, { op: "removeClip", clipId: "c" }], ranges))
      .toEqual({ kind: "remove", count: 3, start: 1, end: 20.4 });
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
