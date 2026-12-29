import { describe, expect, it } from "vitest";
import { clipEnd, sourceAt } from "./time.js";
import { applyOps } from "./ops.js";
import { emptyTimeline, makeMediaClip } from "./builders.js";
import type { MediaAsset } from "./mediaSchema.js";
import type { Clip, MediaClip, Timeline } from "./timelineSchema.js";
import { bySound, pictureOffsets, pictureSyncOnly, pictureSyncOps, unevenPictures } from "./pictureSync.js";
import { sphericalCameraAt } from "./sphericalCamera.js";

const media: MediaAsset[] = [
  { id: "cam", kind: "video", name: "Camera", path: "cam", duration: 100, hasAudio: true },
  { id: "screen", kind: "video", name: "Screen", path: "screen", duration: 100, hasAudio: true },
];

/** Camera clips that play their own sound, a cut between them, and the screen above with its sound off. */
function edit(): Timeline {
  const tl = emptyTimeline("p");
  tl.tracks[0]!.clips.push(
    makeMediaClip("cam", 10, 20, 0, { id: "c1" }),
    makeMediaClip("cam", 25, 40, 10, { id: "c2", keyframes: [{ time: 2, transform: { scale: 1.1 }, ease: "linear" }] }),
  );
  tl.tracks.push({ id: "v2", kind: "video", name: "V2", muted: false, hidden: false, clips: [makeMediaClip("screen", 12, 37, 0, { id: "s1", volume: 0 })] });
  return tl;
}

const sync = (tl: Timeline, soundLeads: number) => {
  const { ops, report } = pictureSyncOps(tl, media, "cam", soundLeads);
  return { timeline: applyOps(tl, ops), report };
};
const clip = (tl: Timeline, id: string) => tl.tracks.flatMap(t => t.clips).find(c => c.id === id) as MediaClip;
const trackOf = (tl: Timeline, id: string) => tl.tracks.find(t => t.clips.some(c => c.id === id))!;
const dialogue = (id: string, muted: boolean, clips: Clip[] = []) => ({
  id, kind: "audio" as const, name: "V1 dialogue", muted, hidden: false, clips,
});

describe("pictureSyncOps", () => {
  it("keeps track processing and the original source clock on detached sound and leaves held frames silent", () => {
    const tl = edit(), picture = tl.tracks[0]!;
    const pan = { type: "pan", params: { value: -1 }, enabled: true };
    picture.effects = [pan];
    picture.clips = [
      makeMediaClip("cam", 10, 15, 0, { id: "reverse", reverse: true }),
      makeMediaClip("cam", 15, 20, 5, { id: "ramp", speedKeyframes: [{ time: 0, speed: 1.5, ease: "linear" }] }),
      makeMediaClip("cam", 25, 30, 10, { id: "held", freezeFrame: true }),
    ];
    tl.tracks.push({ ...dialogue("v1_dialogue", false), effects: [pan] });
    const { timeline, report } = sync(tl, 0);
    expect(report.soundMoved).toEqual(["reverse", "ramp"]);
    expect(clip(timeline, "reverse_audio")).toMatchObject({ reverse: true, effects: [pan] });
    expect(clip(timeline, "ramp_audio")).toMatchObject({ speedKeyframes: [{ time: 0, speed: 1.5 }], effects: [pan] });
    expect(trackOf(timeline, "reverse_audio").id).toBe("v1_dialogue_");
    expect(clip(timeline, "held_audio")).toBeUndefined();
  });

  it("clips the correct program edge when a reversed or ramped picture reaches a source boundary", () => {
    const tl = edit();
    const pose = { yaw: 0, pitch: 0, roll: 0, fov: 90 };
    tl.tracks[0]!.clips = [makeMediaClip("cam", 95, 100, 0, { id: "tail", reverse: true,
      sphericalCamera: { ...pose, keyframes: [
        { ...pose, time: 0, ease: "linear" }, { ...pose, yaw: 90, time: 2, ease: "linear" },
      ] },
      speedKeyframes: [{ time: 0, speed: 2, ease: "linear" }, { time: 2, speed: 1, ease: "linear" }] })];
    const old = clip(tl, "tail");
    const { timeline } = sync(tl, 1), moved = clip(timeline, "tail");
    expect(moved.timelineIn).toBeGreaterThan(0);
    expect(clipEnd(moved)).toBeCloseTo(clipEnd(old), 6);
    for (const at of [moved.timelineIn, 1.2, 2]) {
      expect(sourceAt(moved, at)).toBeCloseTo(sourceAt(old, at) + 1, 6);
      expect(sourceAt(clip(timeline, "tail_audio"), at)).toBeCloseTo(sourceAt(old, at), 6);
      expect(sphericalCameraAt(moved.sphericalCamera!, at - moved.timelineIn).yaw).toBeCloseTo(sphericalCameraAt(old.sphericalCamera!, at).yaw, 6);
    }
  });

  it("keeps the sound where it was and plays the picture later in the recording", () => {
    const { timeline, report } = sync(edit(), 0.65);
    // The sound goes to the dialogue track, as it was: the cuts heard stay where they were.
    expect(trackOf(timeline, "c1_audio")).toMatchObject({ id: "v1_dialogue", kind: "audio" });
    expect(clip(timeline, "c1_audio")).toMatchObject({ sourceIn: 10, sourceOut: 20, timelineIn: 0, volume: 1 });
    expect(clip(timeline, "c2_audio")).toMatchObject({ sourceIn: 25, sourceOut: 40, timelineIn: 10, volume: 1 });
    // The picture is silent and shows what was filmed 0.65 s later, at the same place in the edit.
    expect(clip(timeline, "c1")).toMatchObject({ sourceIn: 10.65, sourceOut: 20.65, timelineIn: 0, volume: 0 });
    expect(clip(timeline, "c2")).toMatchObject({ sourceIn: 25.65, sourceOut: 40.65, timelineIn: 10, volume: 0 });
    expect(clip(timeline, "c2").keyframes).toEqual([{ time: 2, transform: { scale: 1.1 }, ease: "linear" }]);
    // Another recording synced by sound is left alone.
    expect(clip(timeline, "s1")).toMatchObject({ sourceIn: 12, sourceOut: 37, timelineIn: 0 });
    expect(report.soundMoved).toEqual(["c1", "c2"]);
    expect(report.moved.map(m => m.by)).toEqual([0.65, 0.65]);
  });

  it("sets the offset rather than adding to it, and 0 puts the picture back", () => {
    const once = sync(edit(), 0.65).timeline;
    const again = sync(once, 0.5);
    expect(clip(again.timeline, "c1")).toMatchObject({ sourceIn: expect.closeTo(10.5, 9), sourceOut: expect.closeTo(20.5, 9) });
    expect(again.report.soundMoved).toEqual([]);
    expect(again.report.moved[0]!.by).toBeCloseTo(-0.15);
    const back = sync(again.timeline, 0).timeline;
    expect(clip(back, "c1")).toMatchObject({ sourceIn: expect.closeTo(10, 9), sourceOut: expect.closeTo(20, 9) });
    expect(clip(back, "c2")).toMatchObject({ sourceIn: expect.closeTo(25, 9), sourceOut: expect.closeTo(40, 9) });
    const same = pictureSyncOps(once, media, "cam", 0.65);
    expect(same.ops).toEqual([]);
    expect(same.report.unchanged).toBe(2);
  });

  it("moves a picture with none of its own sound beside it by the whole offset, and says so", () => {
    const tl = edit();
    clip(tl, "c1").volume = 0;
    const { timeline, report } = sync(tl, 0.65);
    expect(clip(timeline, "c1")).toMatchObject({ sourceIn: 10.65, volume: 0 });
    expect(report.pictureOnly).toEqual(["c1"]);
  });

  it("leaves a close-up from elsewhere in the recording on its own footage, not the talk it is laid over", () => {
    const tl = emptyTimeline("p");
    tl.tracks[0]!.clips.push(makeMediaClip("cam", 10, 20, 0, { id: "talk", volume: 0 }));
    tl.tracks.push({ id: "v2", kind: "video", name: "V2", muted: false, hidden: false, clips: [makeMediaClip("cam", 40, 44, 1, { id: "close-up", volume: 0 })] },
      dialogue("v1_dialogue", false, [makeMediaClip("cam", 10, 20, 0, { id: "voice" })]));
    const { timeline, report } = sync(tl, 0.12);
    expect(clip(timeline, "talk").sourceIn).toBeCloseTo(10.12, 6);
    expect(clip(timeline, "close-up")).toMatchObject({ sourceIn: 40.12, sourceOut: 44.12, timelineIn: 1 });
    expect(report.pictureOnly).toEqual(["close-up"]);
    // Its own sound is found beside the talk's, and it is put in time with that.
    tl.tracks.push(dialogue("a2", false, [makeMediaClip("cam", 40, 44, 1, { id: "its sound" })]));
    const own = sync(tl, 0.12);
    expect(clip(own.timeline, "close-up")).toMatchObject({ sourceIn: 40.12, sourceOut: 44.12 });
    expect(own.report.pictureOnly).toEqual([]);
    expect(clip(sync(own.timeline, 0).timeline, "close-up").sourceIn).toBeCloseTo(40, 6);
  });

  it("shortens a clip where the recording's picture runs out", () => {
    const tl = edit();
    clip(tl, "c2").sourceOut = 99.8;
    const { timeline, report } = sync(tl, 0.65);
    expect(clip(timeline, "c2")).toMatchObject({ sourceIn: 25.65, sourceOut: 100 });
    expect(report.shortened).toEqual([{ clipId: "c2", seconds: expect.closeTo(0.45, 6), at: expect.closeTo(84.8, 6) }]);
    // Sound heard after the picture: the first clip starts where the recording's picture does, later in the edit.
    const late = pictureSyncOps(edit(), media, "cam", -10.5);
    const early = applyOps(edit(), late.ops);
    expect(clip(early, "c1")).toMatchObject({ sourceIn: 0, timelineIn: 0.5 });
    expect(late.report.shortened[0]).toMatchObject({ clipId: "c1", seconds: expect.closeTo(0.5, 6) });
  });

  it("puts sound on a free track when the dialogue track already has sound there", () => {
    const tl = edit();
    tl.tracks.push(dialogue("v1_dialogue", false, [makeMediaClip("screen", 0, 5, 2, { id: "busy" })]));
    const { timeline } = sync(tl, 0.65);
    expect(trackOf(timeline, "c1_audio").id).toBe("v1_dialogue_");
    expect(trackOf(timeline, "c2_audio").id).toBe("v1_dialogue");
  });

  it("skips a muted dialogue track, keeps it untouched, and allows a 0 reset to restore timing", () => {
    const tl = edit();
    const earlier = makeMediaClip("screen", 0, 8, 0, { id: "old_dialogue" });
    tl.tracks.push(dialogue("v1_dialogue", true, [earlier]));

    const { timeline, report } = sync(tl, 0.65);
    expect(report.soundMoved).toEqual(["c1", "c2"]);
    expect(timeline.tracks.filter(t => t.id.startsWith("v1_dialogue")).map(t => t.id)).toEqual(["v1_dialogue", "v1_dialogue_"]);
    expect(timeline.tracks.find(t => t.id === "v1_dialogue")).toMatchObject({ muted: true, clips: [earlier] });
    expect(trackOf(timeline, "c1_audio")).toMatchObject({ id: "v1_dialogue_", kind: "audio", muted: false });
    expect(trackOf(timeline, "c2_audio")).toMatchObject({ id: "v1_dialogue_", kind: "audio", muted: false });

    const reset = sync(timeline, 0);
    expect(reset.report.pictureOnly).toEqual([]);
    expect(clip(reset.timeline, "c1")).toMatchObject({ sourceIn: expect.closeTo(10, 9), sourceOut: expect.closeTo(20, 9) });
    expect(clip(reset.timeline, "c2")).toMatchObject({ sourceIn: expect.closeTo(25, 9), sourceOut: expect.closeTo(40, 9) });
  });

  it("reuses an unmuted fallback dialogue track where free, falls through where occupied, and skips consecutive muted tracks", () => {
    const tl = edit();
    tl.tracks.push(
      dialogue("v1_dialogue", true),
      dialogue("v1_dialogue_", false, [makeMediaClip("screen", 0, 5, 2, { id: "busy" })]),
    );
    const { timeline } = sync(tl, 0.65);
    expect(trackOf(timeline, "c1_audio")).toMatchObject({ id: "v1_dialogue__", muted: false });
    expect(trackOf(timeline, "c2_audio")).toMatchObject({ id: "v1_dialogue_", muted: false });

    const twoMuted = edit();
    twoMuted.tracks.push(dialogue("v1_dialogue", true), dialogue("v1_dialogue_", true));
    const syncedTwoMuted = sync(twoMuted, 0.65).timeline;
    expect(trackOf(syncedTwoMuted, "c1_audio")).toMatchObject({ id: "v1_dialogue__", muted: false });
    expect(trackOf(syncedTwoMuted, "c2_audio")).toMatchObject({ id: "v1_dialogue__", muted: false });
    expect(syncedTwoMuted.tracks.find(t => t.id === "v1_dialogue")!.muted).toBe(true);
    expect(syncedTwoMuted.tracks.find(t => t.id === "v1_dialogue_")!.muted).toBe(true);
  });

  it("refuses a recording with no picture in the edit or no sound of its own", () => {
    expect(() => pictureSyncOps(edit(), [...media, { id: "mic", kind: "audio", name: "Mic", path: "mic", duration: 9, hasAudio: true }], "mic", 0.2)).toThrow(/only a video/);
    expect(() => pictureSyncOps(edit(), [{ ...media[0]!, hasAudio: false }], "cam", 0.2)).toThrow(/no sound of its own/);
    expect(() => pictureSyncOps(emptyTimeline("p"), media, "cam", 0.2)).toThrow(/No clip of cam/);
  });
});

describe("pictureSyncOps sound copy", () => {
  it("keeps the clip's chosen audio stream and its level changes on the sound it hands to the dialogue track", () => {
    const tl = edit();
    const c1 = tl.tracks[0]!.clips[0] as MediaClip;
    c1.audioTrack = 1;
    c1.volumeKeyframes = [{ time: 2, db: 0, ease: "linear" }, { time: 3, db: -12, ease: "linear" }];
    const { timeline } = sync(tl, 0.65);
    expect(clip(timeline, "c1").volume).toBe(0);
    expect(clip(timeline, "c1_audio")).toMatchObject({ audioTrack: 1, volumeKeyframes: c1.volumeKeyframes });
  });
});

describe("a picture against its own sound", () => {
  const leads = (tl: Timeline) => Object.fromEntries(pictureOffsets(tl).map(o => [o.clipId, Math.round(o.soundLeads * 1000) / 1000]));

  it("keeps track order and the inclusive midpoint tolerance when several sounds overlap", () => {
    const tl = edit();
    clip(tl, "c1").volume = 0;
    tl.tracks.push(dialogue("first", false, [
      makeMediaClip("screen", 10, 20, 0),
      makeMediaClip("cam", 10, 30, 0, { speed: 2 }),
      makeMediaClip("cam", 14, 18, 5 + 1e-6),
    ]), dialogue("second", false, [makeMediaClip("cam", 8, 18, 0)]));
    // Both camera sounds cover 5 s. The first one in track order starts later, right at the tolerance.
    expect(leads(tl).c1).toBe(1);
    tl.tracks.at(-2)!.clips[2]!.timelineIn += 1e-6;
    expect(leads(tl).c1).toBe(2);
  });

  it("reads how far each picture plays from its sound, from the clip itself or the track beside it", () => {
    expect(leads(edit())).toEqual({ c1: 0, c2: 0 });
    const { timeline } = sync(edit(), 0.2);
    expect(leads(timeline)).toEqual({ c1: 0.2, c2: 0.2 });
    // Other footage of the recording laid silent over its sound isn't its picture out of time.
    timeline.tracks.push({ id: "v3", kind: "video", name: "V3", muted: false, hidden: false, clips: [makeMediaClip("cam", 60, 64, 2, { id: "cutaway", volume: 0 })] });
    expect(leads(timeline)).toEqual({ c1: 0.2, c2: 0.2 });
  });

  it("reads the same, as heard, before and after a picture is put in time", () => {
    const before = edit(), { timeline } = sync(before, 0.2);
    const heard = (tl: Timeline) => JSON.parse(JSON.stringify(bySound(tl).tracks.map(t => [t.id, t.clips.map(c => { const { id: _i, label: _l, ...rest } = c as MediaClip; return rest; })]),
      (_, value) => typeof value === "number" ? Math.round(value * 1e6) / 1e6 : value));
    expect(heard(timeline)).toEqual(heard(before));
    // A cut is still a change.
    expect(heard(applyOps(timeline, [{ op: "rippleDelete", start: 3, end: 4 }]))).not.toEqual(heard(before));
  });

  it("knows a save that only put pictures in time, whoever placed the clips", () => {
    const before = edit(), { timeline } = sync(before, 0.2);
    expect(pictureSyncOnly(before, timeline)).toEqual({ start: 0, end: expect.closeTo(25, 6) });
    // Moved again by hand, a third of a millisecond off here and there, and a note about the sync marked done.
    const noted = applyOps(timeline, [{ op: "addMarker", marker: { id: "check", time: 0.2, kind: "todo", text: "Check mouth sync" } }]);
    const byHand = applyOps(noted, [
      { op: "updateClip", clipId: "c1", patch: { sourceIn: 10.4, sourceOut: 20.4003 } },
      { op: "updateClip", clipId: "c2", patch: { sourceIn: 25.4, sourceOut: 40.4 } },
      { op: "updateMarker", markerId: "check", patch: { resolved: true } },
    ]);
    expect(pictureSyncOnly(noted, byHand)).toBeUndefined();
    expect(pictureSyncOnly(noted, byHand, 0.5 / 30)).toEqual({ start: 0, end: expect.closeTo(25, 3) });
    // Anything else in the save, and it is not only a sync: a cut, a new to-do, a picture moved further than one is.
    expect(pictureSyncOnly(before, applyOps(timeline, [{ op: "rippleDelete", start: 3, end: 4 }]))).toBeUndefined();
    expect(pictureSyncOnly(before, noted)).toBeUndefined();
    expect(pictureSyncOnly(before, applyOps(before, [{ op: "updateClip", clipId: "s1", patch: { sourceIn: 13, sourceOut: 38 } }]))).toBeUndefined();
    expect(pictureSyncOnly(before, before)).toBeUndefined();
  });

  it("reports pictures a save left at more than one distance from their sound", () => {
    const before = edit();
    // The opening moved seven frames by hand, the rest left as recorded.
    const opening = applyOps(sync(before, 0).timeline, [{ op: "updateClip", clipId: "c1", patch: { sourceIn: 10.234, sourceOut: 20.234 } }]);
    expect(unevenPictures(sync(before, 0).timeline, opening)).toEqual([{ mediaId: "cam",
      moved: [{ soundLeads: 0.234, clips: 1, from: 0, to: 10 }], unmoved: { soundLeads: 0, clips: 1 } }]);
    // Six more on every clip: the opening is at thirteen.
    const stacked = applyOps(opening, [
      { op: "updateClip", clipId: "c1", patch: { sourceIn: 10.434, sourceOut: 20.434 } },
      { op: "updateClip", clipId: "c2", patch: { sourceIn: 25.2, sourceOut: 40.2 } },
    ]);
    expect(unevenPictures(opening, stacked)).toEqual([{ mediaId: "cam", moved: [
      { soundLeads: 0.434, clips: 1, from: 0, to: 10 }, { soundLeads: 0.2, clips: 1, from: 10, to: 25 }] }]);
    // The tool sets one distance, replacing both: nothing to report, as for a save that moved no picture.
    expect(unevenPictures(stacked, sync(stacked, 0.2).timeline)).toEqual([]);
    expect(leads(sync(stacked, 0.2).timeline)).toEqual({ c1: 0.2, c2: 0.2 });
    expect(unevenPictures(before, applyOps(before, [{ op: "rippleDelete", start: 3, end: 4 }]))).toEqual([]);
  });
});
