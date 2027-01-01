import { describe, expect, it } from "vitest";
import { applyOps, Change, diffTimelines, emptyTimeline, makeMediaClip, makeTrack, type Timeline, type TimelineOp } from "@scarlet/timeline";
import { buildThreads, Task, threadTimeline } from "@scarlet/shared";
import { editComparison, editDetail } from "./editDetail";

const media = [{ id: "med_broll", name: "city-skyline.mp4" }, { id: "med_music", name: "Warm bed.wav" }, { id: "med_main", name: "Interview.mov" }];
const timeline = {
  version: "v2",
  tracks: [
    { id: "trk_v1", kind: "video", name: "Main", clips: [{ id: "clp_main", kind: "media", mediaId: "med_main", timelineIn: 0, sourceIn: 0, sourceOut: 60, speed: 1 }] },
    { id: "trk_v2", kind: "video", name: "Overlay", clips: [] },
    { id: "trk_a2", kind: "audio", name: "Music", clips: [{ id: "clp_music", kind: "media", mediaId: "med_music", timelineIn: 0, sourceIn: 0, sourceOut: 60, speed: 1 }] },
  ],
} as unknown as Timeline;
const change = (ops: unknown[]) => ({ ops }) as unknown as Pick<Change, "ops">;
const at = { start: 10, end: 14 };

describe("editDetail", () => {
  it("names the file an overlay lays over the picture, without its extension", () => {
    const ops = [{ op: "addClip", trackId: "trk_v2", clip: { id: "c1", kind: "media", mediaId: "med_broll", timelineIn: 10, sourceIn: 0, sourceOut: 4, speed: 1 } }];
    expect(editDetail(change(ops), { kind: "overlay", range: at }, { timeline, media })).toBe("city-skyline");
  });

  it("prefers a clip's label over a raw recording filename, and omits unhelpful camera/date filenames", () => {
    const rawMedia = [
      { id: "med_board", name: "2026-11-24 10-26-50.mp4" },
      { id: "med_cam", name: "2026-11-24 10-26-49.mp4" },
      { id: "med_phone", name: "IMG_4821.MOV" },
      { id: "med_screen", name: "Screen Recording 2026-11-24 at 10.26.50 AM.mov" },
      { id: "med_named", name: "2026-11-24 keynote intro.mp4" },
    ];
    const labeledOps = [
      { op: "addClip", trackId: "trk_v2", clip: { id: "b1", kind: "media", mediaId: "med_board", label: "Tier board", timelineIn: 10, sourceIn: 0, sourceOut: 4, speed: 1 } },
      { op: "addClip", trackId: "trk_v2", clip: { id: "i1", kind: "media", mediaId: "med_cam", label: "Matt at the tier board", timelineIn: 10, sourceIn: 0, sourceOut: 4, speed: 1 } },
    ];
    expect(editDetail(change(labeledOps), { kind: "overlay", range: at }, { timeline, media: rawMedia }))
      .toBe("Tier board · Matt at the tier board");

    const unlabeledRawOps = [
      { op: "addClip", trackId: "trk_v2", clip: { id: "b2", kind: "media", mediaId: "med_board", timelineIn: 10, sourceIn: 0, sourceOut: 4, speed: 1 } },
      { op: "addClip", trackId: "trk_v2", clip: { id: "p1", kind: "media", mediaId: "med_phone", timelineIn: 10, sourceIn: 0, sourceOut: 4, speed: 1 } },
      { op: "addClip", trackId: "trk_v2", clip: { id: "s1", kind: "media", mediaId: "med_screen", timelineIn: 10, sourceIn: 0, sourceOut: 4, speed: 1 } },
    ];
    expect(editDetail(change(unlabeledRawOps), { kind: "overlay", range: at }, { timeline, media: rawMedia })).toBeUndefined();

    // A date followed by real words stays readable.
    expect(editDetail(change([{ op: "addClip", trackId: "trk_v2", clip: { id: "k1", kind: "media", mediaId: "med_named", timelineIn: 10, sourceIn: 0, sourceOut: 4, speed: 1 } }]),
      { kind: "overlay", range: at }, { timeline, media: rawMedia })).toBe("2026-11-24 keynote intro");

    // Audio updates on a raw recording fall back to plain "Sound" phrasing instead of printing the timestamp filename.
    const rawTimeline = { ...timeline, tracks: [
      { id: "trk_v1", kind: "video", name: "Main", clips: [{ id: "clp_raw", kind: "media", mediaId: "med_cam", timelineIn: 0, sourceIn: 0, sourceOut: 60, speed: 1 }] },
    ] } as unknown as Timeline;
    expect(editDetail(change([{ op: "updateClip", clipId: "clp_raw", patch: { volume: 0.5 } }]), { kind: "audio", range: at }, { timeline: rawTimeline, media: rawMedia }))
      .toBe("Sound −6 dB");
    expect(editDetail(change([{ op: "updateClip", clipId: "clp_raw", patch: { effects: [{ type: "voiceCleanup", params: {}, enabled: true }] } }]),
      { kind: "voice", range: at }, { timeline: rawTimeline, media: rawMedia })).toBe("Voice cleanup");
  });

  it("quotes a caption's words and counts the rest of a run", () => {
    const caption = (id: string, text: string, t: number) => ({ op: "addClip", trackId: "trk_c", clip: { id, kind: "caption", timelineIn: t, timelineOut: t + 1, text } });
    const ops = [caption("a", "Welcome back", 10), caption("b", "to the  show", 11), caption("c", "today", 12), caption("d", "far away", 40)];
    expect(editDetail(change(ops), { kind: "text", range: at }, { timeline, media })).toBe("“Welcome back” · “to the show” · 1 more");
  });

  it("says how far a zoom goes, as a still scale or from its first keyframe to its last", () => {
    expect(editDetail(change([{ op: "updateClip", clipId: "clp_main", patch: { transform: { scale: 1.4 } } }]), { kind: "zoom", range: at }, { timeline, media }))
      .toBe("Zoom to 140%");
    expect(editDetail(change([{ op: "updateClip", clipId: "clp_main", patch: { keyframes: [{ transform: { scale: 1 } }, { transform: { scale: 1.25 } }] } }]),
      { kind: "zoom", range: at }, { timeline, media })).toBe("Zooms 100% → 125%");
  });

  it("says how far a music dip goes and in how many places, from its keyframes and the clip's own level", () => {
    const dips = (n: number, db: number) => Array.from({ length: n }, (_, i) => [
      { time: i * 10, db: 0, ease: "easeInOut" }, { time: i * 10 + 0.3, db, ease: "linear" },
      { time: i * 10 + 4, db, ease: "easeInOut" }, { time: i * 10 + 4.8, db: 0, ease: "linear" }]).flat();
    const dip = (patch: Record<string, unknown>) => editDetail(change([{ op: "updateClip", clipId: "clp_music", patch }]), { kind: "dip", range: at }, { timeline, media });
    expect(dip({ volumeKeyframes: dips(4, -18) })).toBe("Warm bed down to −18 dB in 4 places");
    // With the clip's own level set too, both are said, and the dip's depth counts from where the level now sits.
    expect(dip({ volumeKeyframes: dips(1, -12), volume: 0.5 })).toBe("Warm bed −6 dB · Warm bed down to −18 dB");
    expect(dip({ volumeKeyframes: [] })).toBe("Warm bed back to a steady level");
  });

  it("names a voice cleanup and the clip it is on, and how much of it plays", () => {
    const clean = (params: Record<string, unknown>) => editDetail(change([{ op: "updateClip", clipId: "clp_main",
      patch: { effects: [{ type: "voiceCleanup", params, enabled: true }] } }]), { kind: "voice", range: at }, { timeline, media });
    expect(clean({})).toBe("Voice cleanup on Interview");
    expect(clean({ mix: 0.6 })).toBe("Voice cleanup on Interview at 60%");
  });

  it("names voice cleanup only where the edit put it on or changed it, read against the version it was made on", () => {
    const cleanup = (mix: number) => ({ type: "voiceCleanup", params: { mix }, enabled: true });
    const eq = { type: "eq", params: { highpass: 80 }, enabled: true };
    const on = (effects: unknown[]) => ({ ...timeline, version: "v1", tracks: timeline.tracks.map(t => ({ ...t,
      clips: t.clips.map(c => c.id === "clp_main" ? { ...c, effects } : c) })) }) as unknown as Timeline;
    const said = (effects: unknown[], before: Timeline | undefined, kind: "audio" | "voice" = "audio") =>
      editDetail(change([{ op: "updateClip", clipId: "clp_main", patch: { effects } }]), { kind, range: at }, { timeline, before, media });
    // An EQ added to a clip already cleaned says nothing of the cleanup, with or without the earlier version read.
    expect(said([cleanup(1), eq], on([cleanup(1)]))).toBeUndefined();
    expect(said([cleanup(1), eq], undefined)).toBeUndefined();
    // Put on, or turned down, it is named.
    expect(said([cleanup(1), eq], on([eq]))).toBe("Voice cleanup on Interview");
    expect(said([cleanup(0.5)], on([cleanup(1)]))).toBe("Voice cleanup on Interview at 50%");
    expect(said([cleanup(1)], undefined, "voice")).toBe("Voice cleanup on Interview");
    // A piece the edit split off keeps the cleanup its clip had.
    const onPiece = (effects: unknown[], before: Timeline) => editDetail(change([{ op: "splitClip", clipId: "clp_main", at: 10, newClipId: "clp_piece" },
      { op: "updateClip", clipId: "clp_piece", patch: { effects } }]), { kind: "audio", range: at }, { timeline, before, media });
    expect(onPiece([cleanup(1), eq], on([cleanup(1)]))).toBeUndefined();
    expect(onPiece([cleanup(1), eq], on([eq]))).toBe("Voice cleanup");
  });

  it("gives a level in decibels and names the clip it is on", () => {
    expect(editDetail(change([{ op: "updateClip", clipId: "clp_music", patch: { volume: 0.5 } }]), { kind: "audio", range: at }, { timeline, media }))
      .toBe("Warm bed −6 dB");
    expect(editDetail(change([{ op: "updateTrack", trackId: "trk_a2", patch: { muted: true } }]), { kind: "audio", range: at }, { timeline, media }))
      .toBe("Muted Music");
  });

  it("says how far a split edit's sound leads or trails its picture, and nothing of the copy and the silenced picture", () => {
    const ops = [
      { op: "addTrack", track: { id: "trk_v1_dialogue", kind: "audio", name: "Main dialogue", clips: [] } },
      { op: "addClip", trackId: "trk_v1_dialogue", clip: { id: "c_a", kind: "media", mediaId: "med_main", timelineIn: 0, sourceIn: 0, sourceOut: 11.76, speed: 1, volume: 1 } },
      { op: "updateClip", clipId: "clp_main", patch: { volume: 0 } },
      { op: "addClip", trackId: "trk_v1_dialogue", clip: { id: "c_b", kind: "media", mediaId: "med_main", timelineIn: 11.76, sourceIn: 30, sourceOut: 40, speed: 1, volume: 1, splitEdit: { leads: 0.24 } } },
    ];
    expect(editDetail(change(ops), { kind: "split", range: { start: 11.76, end: 12 } }, { timeline, media, fps: 25 })).toBe("Sound leads by 6 frames");
    expect(editDetail(change([{ op: "updateClip", clipId: "clp_music", patch: { sourceOut: 14.4, splitEdit: { trails: 0.4 } } }]),
      { kind: "split", range: { start: 14, end: 14.4 } }, { timeline, media })).toBe("Sound carries 0.4 s past the cut");
    expect(editDetail(change([{ op: "updateClip", clipId: "clp_music", patch: { sourceOut: 14, splitEdit: null } }]),
      { kind: "split", range: { start: 14, end: 14 } }, { timeline, media })).toBe("Sound cuts with the picture");
  });

  it("says only what a framing save did to its own edit, not to the clip that starts where that edit ends", () => {
    // A camera inset over 0–10 s and a punch-in on the full-screen clip from 10 s, framed in one save as two edits.
    const framed = { ...timeline, tracks: [
      { id: "trk_v1", kind: "video", name: "Main", clips: [
        { id: "a", kind: "media", mediaId: "med_main", timelineIn: 0, sourceIn: 0, sourceOut: 10, speed: 1 },
        { id: "b", kind: "media", mediaId: "med_main", timelineIn: 10, sourceIn: 10, sourceOut: 20, speed: 1 }] },
      { id: "trk_v2", kind: "video", name: "Camera inset", clips: [
        { id: "inset", kind: "media", mediaId: "med_main", timelineIn: 0, sourceIn: 0, sourceOut: 10, speed: 1 }] },
    ] } as unknown as Timeline;
    const save = change([
      { op: "updateClip", clipId: "inset", patch: { transform: { scale: 0.3, cropLeft: 0.2, cropRight: 0.2 } } },
      { op: "updateClip", clipId: "b", patch: { transform: { scale: 1.3 } } },
    ]);
    expect(editDetail(save, { kind: "reframe", range: { start: 0, end: 10 } }, { timeline: framed, media })).toBe("Inset at 30%");
    expect(editDetail(save, { kind: "zoom", range: { start: 10, end: 20 } }, { timeline: framed, media })).toBe("Zoom to 130%");
    // A reframe edit never prints "Zoom to ..." or scale-up keyframes from another clip overlapping its range.
    const overlapped = change([
      { op: "updateClip", clipId: "a", patch: { transform: { scale: 1.15 } } },
      { op: "updateClip", clipId: "inset", patch: { transform: { scale: 1, cropLeft: 0.2, cropRight: 0.2 } } },
    ]);
    expect(editDetail(overlapped, { kind: "reframe", range: { start: 0, end: 10 } }, { timeline: framed, media })).toBeUndefined();
    const scaleUpKeys = change([
      { op: "updateClip", clipId: "a", patch: { keyframes: [{ transform: { scale: 1 } }, { transform: { scale: 1.2 } }] } },
    ]);
    expect(editDetail(scaleUpKeys, { kind: "reframe", range: { start: 0, end: 10 } }, { timeline: framed, media })).toBeUndefined();
    const scaleDownKeys = change([
      { op: "updateClip", clipId: "inset", patch: { keyframes: [{ transform: { scale: 1 } }, { transform: { scale: 0.4 } }] } },
    ]);
    expect(editDetail(scaleDownKeys, { kind: "reframe", range: { start: 0, end: 10 } }, { timeline: framed, media })).toBe("Scales 100% → 40%");
  });

  it("names a transition and a speed", () => {
    expect(editDetail(change([{ op: "updateClip", clipId: "clp_main", patch: { transitionIn: { type: "push", duration: 0.4, direction: "right" } } }]),
      { kind: "transition", range: at }, { timeline, media })).toBe("Push right, 0.4 s");
    expect(editDetail(change([{ op: "updateClip", clipId: "clp_main", patch: { speed: 1.5 } }]), { kind: "speed", range: at }, { timeline, media }))
      .toBe("1.5× speed");
    expect(editDetail(change([{ op: "updateClip", clipId: "clp_main", patch: { freezeFrame: true } }]), { kind: "speed", range: at }, { timeline, media }))
      .toBe("Freeze frame");
    expect(editDetail(change([{ op: "updateClip", clipId: "clp_main", patch: { reverse: true } }]), { kind: "speed", range: at }, { timeline, media }))
      .toBe("Reversed");
    expect(editDetail(change([{ op: "updateClip", clipId: "clp_main", patch: { speedKeyframes: [{ time: 0, speed: 1, ease: "linear" }, { time: 2, speed: 3, ease: "linear" }] } }]), { kind: "speed", range: at }, { timeline, media }))
      .toBe("Speed ramp 1× – 3×");
  });

  it("says a zoom flipped a shot only when it did, not when it kept the mirror the shot had", () => {
    // A patch sets the clip's whole transform, here on a piece the edit split off.
    const zoom = change([{ op: "splitClip", clipId: "clp_main", at: 10, newClipId: "clp_piece" },
      { op: "updateClip", clipId: "clp_piece", patch: { transform: { scale: 1.003, cropLeft: 0.2, cropRight: 0.4, flipX: true } } }]);
    const main = timeline.tracks[0]!;
    const was = (transform?: object) => ({ ...timeline, tracks: [{ ...main, clips: [{ ...main.clips[0], transform }] }] }) as unknown as Timeline;
    const edit = { kind: "zoom" as const, range: at };
    expect(editDetail(zoom, edit, { timeline, before: was({ flipX: true }), media })).toBeUndefined();
    expect(editDetail(zoom, edit, { timeline, before: was(), media })).toBe("Flipped horizontally");
    // An edit's row has no earlier version to read on hover.
    expect(editDetail(zoom, edit, { timeline, media })).toBeUndefined();
  });

  it("describes flip, border/shadow, spot blur, blend mode, track effects, and master audio bus effects", () => {
    expect(editDetail(change([{ op: "updateClip", clipId: "clp_main", patch: { transform: { flipX: true } } }]), { kind: "reframe", range: at }, { timeline, media }))
      .toBe("Flipped horizontally");
    expect(editDetail(change([{ op: "updateClip", clipId: "clp_main", patch: { transform: { scale: 0.35, borderWidth: 4, shadow: true } } }]), { kind: "reframe", range: at }, { timeline, media }))
      .toBe("Inset at 35% · Border & drop shadow");
    expect(editDetail(change([{ op: "updateClip", clipId: "clp_main", patch: { effects: [{ type: "spotBlur", params: { left: 0.1, top: 0.1, right: 0.4, bottom: 0.4 }, enabled: true }] } }]), { kind: "overlay", range: at }, { timeline, media }))
      .toBe("Blurs a region");
    expect(editDetail(change([{ op: "updateClip", clipId: "clp_main", patch: { blendMode: "screen" } }]), { kind: "overlay", range: at }, { timeline, media }))
      .toBe("Screen blend");
    expect(editDetail(change([{ op: "updateClip", clipId: "clp_main", patch: { effects: [{ type: "deesser", params: {}, enabled: true }] } }]), { kind: "audio", range: at }, { timeline, media }))
      .toBe("De-esser");
    expect(editDetail(change([{ op: "updateTrack", trackId: "trk_a2", patch: { effects: [{ type: "declick", params: {}, enabled: true }] } }]), { kind: "audio", range: at }, { timeline, media }))
      .toBe("Track effects on Music");
    expect(editDetail(change([{ op: "setTimeline", patch: { audioEffects: [{ type: "limiter", params: { limitDb: -1 }, enabled: true }] } }]), { kind: "audio", range: at }, { timeline, media }))
      .toBe("Master audio mix effects");
  });

  it("names animated rotation, animated crop, and split-screen or circular masks", () => {
    expect(editDetail(change([{
      op: "updateClip",
      clipId: "clp_main",
      patch: { keyframes: [{ time: 0, transform: { rotation: 0 }, ease: "expoOut" }, { time: 1, transform: { rotation: 12 }, ease: "linear" }] },
    }]), { kind: "reframe", range: at }, { timeline, media })).toBe("Rotates 0° → 12°");

    expect(editDetail(change([{
      op: "updateClip",
      clipId: "clp_main",
      patch: { keyframes: [{ time: 0, transform: { cropRight: 1 }, ease: "expoOut" }, { time: 1, transform: { cropRight: 0 }, ease: "linear" }] },
    }]), { kind: "reframe", range: at }, { timeline, media })).toBe("Animated crop");

    expect(editDetail(change([{
      op: "updateClip",
      clipId: "clp_main",
      patch: {
        mask: { shape: "linear", angle: 0 },
        keyframes: [{ time: 0, mask: { progress: 0 }, ease: "expoOut" }, { time: 1, mask: { progress: 0.5 }, ease: "linear" }],
      },
    }]), { kind: "reframe", range: at }, { timeline, media })).toBe("Split-screen reveal");

    expect(editDetail(change([{
      op: "updateClip",
      clipId: "clp_main",
      patch: {
        mask: { shape: "linear", angle: 45 },
        keyframes: [{ time: 0, mask: { progress: 0 }, ease: "expoOut" }, { time: 1, mask: { progress: 1 }, ease: "linear" }],
      },
    }]), { kind: "reframe", range: at }, { timeline, media })).toBe("Diagonal reveal");

    expect(editDetail(change([{
      op: "updateClip",
      clipId: "clp_main",
      patch: { mask: { shape: "circle", radius: 0.4 } },
    }]), { kind: "reframe", range: at }, { timeline, media })).toBe("Circular mask");

    expect(editDetail(change([{
      op: "updateClip",
      clipId: "clp_main",
      patch: { mask: null },
    }]), { kind: "reframe", range: at }, { timeline, media })).toBe("Removed mask");
  });

  it("says nothing for a cut, a mix, or steps it can't name", () => {
    const ops = [{ op: "rippleDelete", start: 10, end: 12 }];
    expect(editDetail(change(ops), { kind: "cut", range: at }, { timeline, media })).toBeUndefined();
    expect(editDetail(change(ops), { kind: "other", range: at }, { timeline, media })).toBeUndefined();
    expect(editDetail(change([{ op: "updateClip", clipId: "clp_main", patch: { transform: { x: 0.1 } } }]), { kind: "reframe", range: at }, { timeline, media }))
      .toBeUndefined();
  });

  it("reads framing and captions from whole-timeline saves without ops and from addTrack caption imports", () => {
    const portraitTimeline = {
      version: "v2",
      tracks: [
        {
          id: "v1", kind: "video", name: "V1", clips: [
            { id: "c1", kind: "media", mediaId: "med_main", timelineIn: 0, sourceIn: 0, sourceOut: 12, speed: 1, transform: { x: -0.04, y: 0, scale: 3.21 } },
            { id: "c2", kind: "media", mediaId: "med_main", timelineIn: 12, sourceIn: 12, sourceOut: 24, speed: 1, transform: { x: -0.05, y: 0.02, scale: 3.43 } },
          ],
        },
      ],
    } as unknown as Timeline;
    const whole = { ops: undefined } as unknown as Pick<Change, "ops">;
    expect(editDetail(whole, { kind: "zoom", range: { start: 0, end: 12 } }, { timeline: portraitTimeline, media })).toBe("Zoom to 321%");
    expect(editDetail(whole, { kind: "zoom", range: { start: 12, end: 24 } }, { timeline: portraitTimeline, media })).toBe("Zoom to 343%");

    const addCaptionTrack = change([{
      op: "addTrack",
      track: {
        id: "cap_1", kind: "caption", name: "Dialogue captions", clips: [
          { id: "k1", kind: "caption", timelineIn: 0, timelineOut: 2, text: "First line" },
          { id: "k2", kind: "caption", timelineIn: 2, timelineOut: 4, text: "Second line" },
          { id: "k3", kind: "caption", timelineIn: 4, timelineOut: 6, text: "Third line" },
        ],
      },
    }]);
    expect(editDetail(addCaptionTrack, { kind: "text", range: { start: 0, end: 6 } }, { timeline, media }))
      .toBe("“First line” · “Second line” · 1 more");
  });

  it("never prints 100% as a zoom or inset and ignores bundled camera side-shifts on graphic or overlay saves", () => {
    // A 1.003 framing scale rounds to 100% — never "Zoom to 100%".
    expect(editDetail(change([{ op: "updateClip", clipId: "clp_main", patch: { transform: { scale: 1.003 } } }]), { kind: "zoom", range: at }, { timeline, media }))
      .toBeUndefined();
    expect(editDetail(change([{ op: "updateClip", clipId: "clp_main", patch: { transform: { scale: 0.996 } } }]), { kind: "reframe", range: at }, { timeline, media }))
      .toBeUndefined();
    expect(editDetail(change([{ op: "updateClip", clipId: "clp_main", patch: { keyframes: [{ transform: { scale: 1 } }, { transform: { scale: 1.003 } }] } }]),
      { kind: "zoom", range: at }, { timeline, media })).toBeUndefined();

    // Whole-timeline saves with tiny 1.003 scale also never emit "Zoom to 100%".
    const subtleTl = {
      ...timeline,
      tracks: [{
        id: "trk_v1", kind: "video", name: "Main", clips: [
          { id: "clp_main", kind: "media", mediaId: "med_main", timelineIn: 0, sourceIn: 0, sourceOut: 60, speed: 1, transform: { scale: 1.003 } },
        ],
      }],
    } as unknown as Timeline;
    expect(editDetail({ ops: undefined } as unknown as Pick<Change, "ops">, { kind: "zoom", range: at }, { timeline: subtleTl, media })).toBeUndefined();

    // A graphic bundled with a camera side-shift on v1 (1.003 or 1.62) names only the graphic, never "· Zoom to ...".
    const gfxMedia = [...media, { id: "med_gfx", name: "The warning, joint statement and market reaction.png" }];
    const bundledSmall = change([
      { op: "addClip", trackId: "trk_v2", clip: { id: "gfx1", kind: "media", mediaId: "med_gfx", label: "The warning, joint statement and market reaction", timelineIn: 10, sourceIn: 0, sourceOut: 4, speed: 1 } },
      { op: "updateClip", clipId: "clp_main", patch: { transform: { scale: 1.003, cropLeft: 0.3264, cropRight: 0.0536 } } },
    ]);
    expect(editDetail(bundledSmall, { kind: "graphic", range: at }, { timeline, media: gfxMedia }))
      .toBe("The warning, joint statement and market reaction");

    const bundledShift = change([
      { op: "addClip", trackId: "trk_v2", clip: { id: "gfx2", kind: "media", mediaId: "med_gfx", label: "Market charts", timelineIn: 10, sourceIn: 0, sourceOut: 4, speed: 1 } },
      { op: "updateClip", clipId: "clp_main", patch: { transform: { x: -0.22, y: 0.27, scale: 1.62 } } },
    ]);
    expect(editDetail(bundledShift, { kind: "graphic", range: at }, { timeline, media: gfxMedia }))
      .toBe("Market charts");
    expect(editDetail(bundledShift, { kind: "overlay", range: at }, { timeline, media: gfxMedia }))
      .toBe("Market charts");
  });
});

describe("editComparison", () => {
  const context = { timeline, before: timeline, media, fps: 25 };
  const update = (patch: object, clipId = "clp_main") => ({ op: "updateClip", clipId, patch });
  const caption = (text: string) => ({ id: "cap", kind: "caption", timelineIn: 10, timelineOut: 14, text });
  const captioned = (text: string) => ({ ...timeline, tracks: [...timeline.tracks,
    { id: "captions", kind: "caption", name: "Captions", clips: [caption(text)] }] }) as Timeline;

  it("shows both the removed and revised words, including a replacement saved as a whole timeline", () => {
    const edit = { kind: "text" as const, range: at };
    const before = captioned("One small step");
    const after = captioned("One giant leap");
    const result = { before: "“One small step”", after: "“One giant leap”" };
    expect(editComparison(change([update({ text: "One giant leap" }, "cap")]), edit, { before, timeline: captioned("Later revision"), media })).toEqual(result);
    expect(editComparison({ toVersion: "v2" }, edit, { before, timeline: after, media })).toEqual(result);
    expect(editComparison({ toVersion: "v3" }, edit, { before, timeline: after, media })).toBeUndefined();
    expect(editComparison(change([{ op: "removeClip", clipId: "cap" }]), edit, { before, media }))
      .toEqual({ before: "“One small step”", after: "Without this caption" });
    expect(editComparison(change([{ op: "addTrack", track: after.tracks.at(-1) }]), edit, { media }))
      .toEqual({ addedOnly: true, before: "Without this caption", after: "“One giant leap”" });
  });

  it.each([
    ["zoom", { transform: { scale: 1.4 } }, "Scale 100%", "Scale 140%"],
    ["reframe", { transform: { rotation: 12 } }, "Rotation 0°", "Rotation 12°"],
    ["reframe", { transform: { x: -0.15, y: 0.08 } }, "Centered", "15% left, 8% down"],
    ["speed", { speed: 1.5 }, "1× speed", "1.5× speed"],
    ["voice", { effects: [{ type: "voiceCleanup", params: { mix: 0.6 } }] }, "Voice cleanup off", "Voice cleanup at 60%"],
    ["audio", { volume: 0.5 }, "Interview 0 dB", "Interview −6 dB"],
    ["dip", { volumeKeyframes: [{ time: 0, db: 0 }, { time: 1, db: -12 }] }, "Interview 0 dB", "Interview down to −12 dB"],
    ["split", { splitEdit: { leads: 0.24 } }, "Sound cuts with the picture", "Sound leads by 6 frames"],
    ["overlay", { opacity: 0.7 }, "100% opacity", "70% opacity"],
  ] as const)("compares the original and saved %s settings", (kind, patch, before, after) => {
    expect(editComparison(change([update(patch)]), { kind, range: at }, context)).toEqual({ before, after });
  });

  it("names each of two transitions saved together by its own, in a stretch that starts at its join", () => {
    const clipAt = (id: string, timelineIn: number) => ({ ...timeline.tracks[0]!.clips[0]!, id, timelineIn });
    const cut = (...clips: ReturnType<typeof clipAt>[]) => ({ ...timeline, tracks: [{ ...timeline.tracks[0]!, clips }] }) as Timeline;
    const both = { ...change([update({ transitionIn: { type: "push", duration: 0.4, direction: "right" } }, "b"), update({ transitionIn: { type: "dissolve", duration: 0.5 } }, "c")]),
      ranges: [{ start: 20, end: 22 }, { start: 40, end: 42 }] };
    // As the model names it: from the join to a little after it.
    const second = { kind: "transition" as const, range: { start: 40, end: 42 } };
    const now = cut(clipAt("a", 0), clipAt("b", 20), clipAt("c", 40));
    expect(editDetail(both, second, { timeline: now, media })).toBe("Dissolve, 0.5 s");
    expect(editComparison(both, second, { timeline: now, before: now, media })?.after).toBe("Dissolve, 0.5 s");
    // Once that clip is gone nothing says which it was, so it isn't called by the other's name.
    expect(editDetail(both, second, { timeline: cut(clipAt("a", 0), clipAt("b", 20)), media })).toBeUndefined();
  });

  it("chooses the matching transition and names a plain cut when it was removed", () => {
    const before = { ...timeline, tracks: [{ ...timeline.tracks[0]!, clips: [0, 12].map((timelineIn, i) =>
      ({ ...timeline.tracks[0]!.clips[0]!, timelineIn, id: String(i), transitionIn: { type: "dissolve", duration: 0.2 } })) }] } as Timeline;
    const changeSet = change([update({ transitionIn: { type: "push" } }, "0"), update({ transitionIn: null }, "1")]);
    expect(editComparison(changeSet, { kind: "transition", range: at }, { before, media }))
      .toEqual({ before: "Dissolve, 0.2 s", after: "Straight cut" });
  });

  it("names only this graphic, not the camera shift or other overlays in the same save", () => {
    const add = (timelineIn: number) => ({ op: "addClip", trackId: "trk_v2",
      clip: { ...timeline.tracks[0]!.clips[0]!, id: "b" + timelineIn, timelineIn, sourceOut: 4, mediaId: "med_broll" } });
    const save = change([add(10), add(14), update({ transform: { scale: 1.25 } })]);
    expect(editComparison(save, { kind: "graphic", range: at, label: "Market charts" }, context))
      .toEqual({ addedOnly: true, before: "Without this graphic", after: "Market charts" });
    expect(editComparison(save, { kind: "broll", range: at }, context)).toEqual({ addedOnly: true, before: "Without this B-roll", after: "city-skyline" });
    expect(editComparison(save, { kind: "overlay", range: { start: 4, end: 10 } }, context)).toBeUndefined();
  });

  it("uses the source framing of a punch-in split from the middle of a clip", () => {
    const save = change([
      { op: "splitClip", clipId: "clp_main", at: 10, newClipId: "middle" },
      { op: "splitClip", clipId: "middle", at: 14, newClipId: "tail" },
      update({ transform: { scale: 1.32 } }, "middle"),
      update({ transform: { scale: 1.44 } }, "tail"),
    ]);
    expect(editComparison(save, { kind: "zoom", range: at }, context)).toEqual({ before: "Scale 100%", after: "Scale 132%" });
  });

  it("keeps simultaneous audio and video placements separate and compares moves by time", () => {
    const mediaClip = timeline.tracks[0]!.clips[0]!;
    const save = change([
      { op: "addClip", trackId: "trk_v1", clip: { ...mediaClip, id: "footage", timelineIn: 10, mediaId: "med_broll" } },
      { op: "addClip", trackId: "trk_a2", clip: { ...mediaClip, id: "music", timelineIn: 10, mediaId: "med_music" } },
    ]);
    for (const kind of ["insert", "restore"] as const) {
      expect(editComparison(save, { kind, range: at }, context)).toEqual({ addedOnly: true, before: "Without this clip", after: "city-skyline" });
    }
    expect(editComparison(save, { kind: "audio", range: at }, context)).toEqual({ addedOnly: true, before: "Without this clip", after: "Warm bed" });
    expect(editComparison(change([{ op: "moveClip", clipId: "clp_main", timelineIn: 12 }]), { kind: "move", range: at }, context))
      .toEqual({ before: "At 0:00", after: "At 0:12" });
  });

  it("never invents a starting value or invents a difference after rounding", () => {
    const edit = { kind: "zoom" as const, range: at };
    expect(editComparison(change([update({ transform: { scale: 1.3 } })]), edit, { timeline, media })).toBeUndefined();
    expect(editComparison(change([update({ transform: { scale: 1.003 } })]), edit, context)).toBeUndefined();
    expect(editComparison(change([update({ transform: { scale: 1.3 } }, "missing")]), edit, context)).toBeUndefined();
  });
});

describe("an edit on a video that has changed since", () => {
  const media = [{ id: "talk", name: "Talk.mov", kind: "video" }, { id: "chart", name: "price chart.mp4", kind: "video" },
    { id: "skyline", name: "city skyline.mp4", kind: "video" }, { id: "bed", name: "Warm bed.wav", kind: "audio" },
    { id: "whoosh", name: "Whoosh.wav", kind: "audio" }, { id: "pop", name: "Pop.wav", kind: "audio" }, { id: "ding", name: "Ding.wav", kind: "audio" }];
  const base: Timeline = { ...emptyTimeline("project"), version: "base" };
  base.tracks[0]!.clips = [0, 10, 20, 30, 40, 50].map((at, i) => makeMediaClip("talk", at, at + 10, at, { id: `clip${i}` }));
  base.tracks.push(makeTrack("video", "Overlay", "overlay"), makeTrack("caption", "Captions", "captions"), makeTrack("audio", "Dialogue", "dialogue"),
    { ...makeTrack("audio", "Music", "music"), clips: [makeMediaClip("bed", 0, 60, 0, { id: "bed" })] },
    { ...makeTrack("audio", "Effects", "effects"), clips: ["whoosh", "pop", "ding"].map((id, i) => makeMediaClip(id, 0, 1, 25 + i * 10, { id })) });
  const task = Task.parse({ id: "turn", projectId: "project", kind: "edit", agent: "codex", instruction: "edit", state: "done",
    createdBy: { type: "human", name: "Editor" }, createdAt: "2026-01-01T00:00:00Z", context: { threadId: "request" } });
  const save = (patch: Partial<Change>) => Change.parse({ id: "save", projectId: "project", threadId: "request", taskId: "turn", fromVersion: "base",
    toVersion: "saved", state: "approved", author: { type: "agent", name: "Scarlet" }, description: "Edit", createdAt: "2026-01-01T00:00:00Z", ...patch });
  const steps = (ops: TimelineOp[]) => ({ ops: ops as Change["ops"] });
  const zoom = (clipId: string, scale: number): TimelineOp => ({ op: "updateClip", clipId, patch: { transform: { scale } } });
  const level = (clipId: string, volume: number): TimelineOp => ({ op: "updateClip", clipId, patch: { volume } });
  const fade = (clipId: string, audioFadeOut: number): TimelineOp => ({ op: "updateClip", clipId, patch: { audioFadeOut } });

  /** The request's edits on the working cut, given each version with the one it was made from. */
  function listed(changes: Change[], head: Timeline, parents: Map<Timeline, string | null>) {
    const thread = buildThreads({ notes: [], tasks: [task], changes }).find(t => t.id === "request")!;
    return threadTimeline(thread, head, [...parents].map(([{ version }, parent]) => ({ version, parent })),
      id => [...parents.keys()].find(v => v.version === id), 30, media as never, changes);
  }
  /**
   * What the card says of each edit one save made, as the workspace reads it: once another request's `later` steps have
   * run, or with `first`, the steps of a save that landed between this one being written and applied. `approved` is the
   * one step the editor took of it, where they left the others out.
   */
  function cards(made: Change, later: TimelineOp[] = [], { result, first, approved }: { result?: Timeline; first?: TimelineOp[]; approved?: number } = {}) {
    const ops = (made.ops ?? []) as TimelineOp[];
    const saved = { ...result ?? applyOps(base, ops), version: "saved" };
    const onto = first ? { ...applyOps(base, first), version: "onto" } : base;
    const applied = first ? { ...applyOps(onto, approved === undefined ? ops : [ops[approved]!]), version: "applied" } : saved;
    if (first) made = { ...made, ...(approved !== undefined && { approvedSpots: [approved] }), appliedOnto: "onto", appliedVersion: "applied",
      appliedWindows: diffTimelines(onto, applied, 30).spots.map(({ before, after }) => ({ spot: after, range: after, beforeRange: before })) };
    const head = later.length ? { ...applyOps(applied, later), version: "head" } : applied;
    const other = save({ id: "later", threadId: "other", taskId: undefined, fromVersion: applied.version, toVersion: "head", createdAt: "2026-01-02T00:00:00Z", ...steps(later) });
    const parents = new Map([[saved, base], [onto, base], [applied, onto], [head, applied]].flatMap(([v, parent]) => v === parent ? [] : [[v!, parent!.version]]));
    const edits = listed(later.length ? [made, other] : [made], head, new Map([[base, null], ...parents]));
    const context = { timeline: ops.length ? head : saved, before: onto, writtenOn: base, media, fps: 30 };
    return edits.map(edit => {
      const pair = editComparison(made, edit, context);
      return pair ? `${pair.before} → ${pair.after}` : editDetail(made, edit, context);
    });
  }
  const cutOpening: TimelineOp[] = [{ op: "rippleDelete", start: 0, end: 20 }];
  const openGap: TimelineOp[] = [{ op: "rippleInsertGap", at: 5, duration: 20 }];
  const named = (...spans: [number, number][]) => ({ timelineEdits: spans.map(([start, end], i) => ({ label: `edit ${i + 1}`, range: { start, end } })) });

  const lead = (id: string, at: number, leads: number): TimelineOp => ({ op: "addClip", trackId: "dialogue",
    clip: makeMediaClip("talk", at - leads, at + 5, at - leads, { id, splitEdit: { leads } }) });
  const title = (id: string, timelineIn: number, text: string): TimelineOp => ({ op: "addClip", trackId: "captions",
    clip: { id, kind: "caption", timelineIn, timelineOut: timelineIn + 3, text } as never });
  const join = (clipId: string, type: string): TimelineOp => ({ op: "updateClip", clipId, patch: { transitionIn: { type, duration: 0.5 } } });
  const shot = (id: string, mediaId: string, at: number): TimelineOp => ({ op: "addClip", trackId: "overlay", clip: makeMediaClip(mediaId, 0, 4, at, { id }) });
  it.each<[string, TimelineOp[], [number, number, string], [number, number, string]]>([
    ["punch-ins", [zoom("clip3", 1.2), zoom("clip5", 1.5)], [30, 40, "Scale 100% → Scale 120%"], [50, 60, "Scale 100% → Scale 150%"]],
    ["B-roll shots", [shot("b1", "chart", 30), shot("b2", "skyline", 50)], [30, 34, "Without this B-roll → price chart"], [50, 54, "Without this B-roll → city skyline"]],
    ["captions", [title("t1", 30, "What it costs"), title("t2", 50, "How it works")],
      [30, 33, "Without this caption → “What it costs”"], [50, 53, "Without this caption → “How it works”"]],
    ["transitions", [join("clip3", "dissolve"), join("clip5", "push")],
      [30, 30, "Straight cut → Dissolve, 0.5 s"], [50, 50, "Straight cut → Push left, 0.5 s"]],
    ["joins whose sound leads", [lead("s1", 30, 0.2), lead("s2", 50, 0.4)], [29.8, 30, "Sound leads by 6 frames"], [49.6, 50, "Sound leads by 12 frames"]],
    ["sounds named at a point", [level("whoosh", 0.5), level("ding", 0.25)], [24.5, 24.5, "Whoosh 0 dB → Whoosh −6 dB"], [44.5, 44.5, "Ding 0 dB → Ding −12 dB"]],
  ])("keeps two %s of one save apart when a later cut or insert moves them", (_, ops, [from, to, first], [at, end, second]) => {
    const made = save({ ...steps(ops), ...named([from, to], [at, end]) });
    expect(cards(made)).toEqual([first, second]);
    expect(cards(made, cutOpening)).toEqual([first, second]);
    expect(cards(made, openGap)).toEqual([first, second]);
  });

  it("keeps two edits apart in a save that named none of its edits", () => {
    const made = save({ ...steps([zoom("clip3", 1.2), zoom("clip5", 1.5)]), ranges: [{ start: 30, end: 40 }, { start: 50, end: 60 }] });
    expect(cards(made, cutOpening)).toEqual(["Scale 100% → Scale 120%", "Scale 100% → Scale 150%"]);
  });

  it("reads a save of the whole timeline on the version it made", () => {
    const made = save(named([30, 40], [50, 60]));
    const result = applyOps(base, [zoom("clip3", 1.2), zoom("clip5", 1.5)]);
    expect(cards(made, [], { result })).toEqual(["Scale 100% → Scale 120%", "Scale 100% → Scale 150%"]);
    expect(cards(made, cutOpening, { result })).toEqual(["Scale 100% → Scale 120%", "Scale 100% → Scale 150%"]);
    // Read on the working cut instead, it is described where it is there.
    const working = { ...applyOps(result, cutOpening), version: "head" };
    expect(editDetail(made, { changeId: "save", spot: 1, kind: "zoom", range: { start: 30, end: 40 } }, { timeline: working, media })).toBe("Zoom to 150%");
  });

  it("times a save's steps on the version they were written on when another save landed first", () => {
    const made = save({ ...steps([zoom("clip3", 1.2), zoom("clip5", 1.5)]), ...named([30, 40], [50, 60]) });
    // The other save shortened the opening, and had already set one of these zooms.
    const first: TimelineOp[] = [{ op: "rippleDelete", start: 0, end: 6 }, zoom("clip3", 1.1)];
    expect(cards(made, [], { first })).toEqual(["Scale 110% → Scale 120%", "Scale 100% → Scale 150%"]);
    expect(cards(made, openGap, { first })).toEqual(["Scale 110% → Scale 120%", "Scale 100% → Scale 150%"]);
  });

  it("follows a clip through the cuts and gaps its own save made after placing it", () => {
    // Its cut of the opening, which it named nothing for, has a row of its own.
    expect(cards(save({ ...steps([...cutOpening, zoom("clip3", 1.2), zoom("clip5", 1.5)]), ...named([10, 20], [30, 40]) })))
      .toEqual([undefined, "Scale 100% → Scale 120%", "Scale 100% → Scale 150%"]);
    // Two inserts written last to first: the second one moves the first along.
    const insert = (id: string, at: number): TimelineOp[] => [{ op: "rippleInsertGap", at, duration: 4 },
      { op: "addClip", trackId: base.tracks[0]!.id, clip: makeMediaClip(id, 0, 4, at, { id }) }];
    expect(cards(save({ ...steps([...insert("skyline", 40), ...insert("chart", 20)]), ...named([20, 24], [44, 48]) })))
      .toEqual(["Without this clip → price chart", "Without this clip → city skyline"]);
  });

  const split = (clipId: string, at: number, newClipId: string): TimelineOp => ({ op: "splitClip", clipId, at, newClipId });
  const update = (clipId: string, patch: object): TimelineOp => ({ op: "updateClip", clipId, patch: { ...patch } });
  it.each<[string, TimelineOp[], ...[number, number, string?][]]>([
    ["split a shot", [split("clip3", 34, "rest"), zoom("clip3", 1.2), update("rest", { effects: [{ id: "b", type: "spotBlur", enabled: true, params: {} }] })],
      [30, 34, "Scale 100% → Scale 120%"], [34, 40, "Blurs a region"]],
    ["split a shot it had changed", [level("clip3", 0.5), split("clip3", 34, "rest"), zoom("rest", 1.2)], [30, 40], [34, 40, "Zoom to 120%"]],
    ["opened a gap and split the shot after it", [{ op: "rippleInsertGap", at: 20, duration: 12 }, split("clip3", 45, "rest"), zoom("clip3", 1.2), zoom("rest", 1.5)],
      [42, 45, "Scale 100% → Scale 120%"], [45, 52, "Zoom to 150%"]],
    ["opened a gap in a shot", [{ op: "rippleInsertGap", at: 43, duration: 2 }, fade("clip4", 1), fade("ding", 0.5)],
      [40, 43, "Sound fades out over 1 s"], [47, 48, "Sound fades out over 0.5 s"]],
    ["opened a gap in a shot it had changed", [level("clip3", 0.5), { op: "rippleInsertGap", at: 34, duration: 20 }, level("pop", 0.25)],
      [30, 60], [55, 56, "Pop 0 dB → Pop −12 dB"]],
    ["cut a track alone", [fade("whoosh", 1), fade("ding", 0.5), { op: "rippleDelete", start: 5, end: 8, trackIds: ["effects"] }],
      [22, 23, "Sound fades out over 1 s"], [42, 43, "Sound fades out over 0.5 s"]],
    ["moved a sound", [{ op: "moveClip", clipId: "whoosh", timelineIn: 48 }, level("whoosh", 0.5), fade("clip2", 1)],
      [20, 30, "Sound fades out over 1 s"], [48, 49, "Whoosh 0 dB → Whoosh −6 dB"]],
    ["sped a shot up", [update("clip4", { speed: 2 }), fade("ding", 0.5)], [40, 45, "1× speed → 2× speed"], [45, 46, "Sound fades out over 0.5 s"]],
  ])("keeps the edits of a save apart when it also %s", (_, ops, ...edits) => {
    const made = save({ ...steps(ops), ...named(...edits.map(([start, end]): [number, number] => [start, end])) });
    for (const later of [[], cutOpening, openGap]) expect(cards(made, later).filter(Boolean)).toEqual(edits.flatMap(([, , says]) => says ?? []));
  });

  it("keeps the edits of a save apart when it also cut into music it had changed", () => {
    const made = save({ ...steps([fade("bed", 2), { op: "rippleDelete", start: 10, end: 20 }, fade("ding", 0.5)]), ...named([0, 50], [10, 10], [35, 36]) });
    for (const later of [[], openGap]) expect(cards(made, later)).toEqual(["Sound fades out over 2 s", undefined, "Sound fades out over 0.5 s"]);
    // The first leaves the list with its first moment.
    expect(cards(made, cutOpening).at(-1)).toBe("Sound fades out over 0.5 s");
  });

  it.each<[string, TimelineOp[], string]>([
    ["a fade", [fade("bed", 2), fade("ding", 0.5)], "Sound fades out over 2 s"],
    ["a level", [level("bed", 0.5), level("ding", 0.25), level("whoosh", 0.25)], "Warm bed 0 dB · Whoosh 0 dB → Warm bed −6 dB · Whoosh −12 dB"],
    ["a new sound", [level("bed", 0.5), { op: "addClip", trackId: "effects", clip: makeMediaClip("pop", 0, 0.5, 45.2, { id: "new" }) }], "Warm bed 0 dB → Warm bed −6 dB"],
  ])("doesn’t say %s of a shorter edit of the same save for one that runs under it", (_, ops, says) => {
    const made = save({ ...steps(ops), ...named([0, 60], [45, 46]) });
    for (const later of [[], openGap]) expect(cards(made, later)[0]).toBe(says);
  });

  it("says what a step did in each of two edits that both run over it, neither of them inside the other", () => {
    for (const [first, second] of [[[20, 40], [30, 50]], [[30, 40], [30, 40]]] as const) {
      const made = save({ ...steps([level("clip3", 0.5)]), ...named([...first], [...second]) });
      expect(cards(made)).toEqual(["Talk 0 dB → Talk −6 dB", "Talk 0 dB → Talk −6 dB"]);
    }
  });

  it("goes by the list when only part of a save was approved, though another one landed first", () => {
    const made = save({ ...steps([zoom("clip3", 1.2), zoom("clip5", 1.5)]), ranges: [{ start: 30, end: 40 }, { start: 50, end: 60 }] });
    expect(cards(made, [], { first: cutOpening, approved: 1 })).toEqual(["Scale 100% → Scale 150%"]);
  });

  it("leaves out what the save did to a clip that has since been cut out", () => {
    const gone: TimelineOp[] = [{ op: "rippleDelete", start: 8, end: 22 }];
    const spots = named([10, 20], [50, 60]);
    expect(cards(save({ ...steps([zoom("clip1", 1.2), zoom("clip5", 1.5)]), ...spots }), gone)).toEqual(["Scale 100% → Scale 150%"]);
    // The same for a setting with no Before to compare, on a whole clip and on a piece the save split off.
    expect(cards(save({ ...steps([fade("clip1", 0.5), fade("clip5", 1)]), ...spots }), gone)).toEqual(["Sound fades out over 1 s"]);
    expect(cards(save({ ...steps([split("clip1", 12, "piece"), fade("piece", 0.5), fade("clip5", 1)]), ...spots }), gone)).toEqual(["Sound fades out over 1 s"]);
  });

  it("still says what it did to a long clip that a later cut has split before it", () => {
    const before: TimelineOp[] = [{ op: "rippleDelete", start: 10, end: 20 }];
    expect(cards(save({ ...steps([level("bed", 0.5)]), ...named([50, 60]) }), before)).toEqual(["Warm bed 0 dB → Warm bed −6 dB"]);
    expect(cards(save({ ...steps([fade("bed", 2)]), ...named([50, 60]) }), before)).toEqual(["Sound fades out over 2 s"]);
  });

  it("reads what the first attempt at a revised edit did where that save had it", () => {
    const made = save({ ...steps([title("t1", 30, "What it costs"), title("t2", 50, "How it works")]), ...named([30, 33], [50, 53]) });
    const revised = { changeId: "revised", spot: 0, previous: [{ changeId: "save", spot: 1 }], kind: "text" as const, range: { start: 30, end: 33 } };
    expect(editDetail(made, revised, { timeline: applyOps(applyOps(base, made.ops as TimelineOp[]), cutOpening), media })).toBe("“How it works”");
  });

  it("says everything a row that stands for several edits of a save did", () => {
    const lower = (...volumes: number[]) => steps(["whoosh", "pop", "ding"].map((clipId, i) => level(clipId, volumes[i]!)));
    // An older save of one small change to many clips is one row. So are the edits a save groups for one decision.
    const sweep = save({ ...lower(0.5, 0.5, 0.5), ...named([25, 26], [35, 36], [45, 46]) });
    const group = save({ ...lower(0.5, 0.25, 0.7), ...named([25, 26], [35, 36], [45, 46]), reviewGroup: "effects" });
    for (const later of [[], cutOpening]) {
      expect(cards(sweep, later)).toEqual(["Whoosh 0 dB · Pop 0 dB · 1 more → Whoosh −6 dB · Pop −6 dB · 1 more"]);
      expect(cards(group, later)).toEqual(["Whoosh 0 dB · Pop 0 dB · 1 more → Whoosh −6 dB · Pop −12 dB · 1 more"]);
    }
    // The older save again, once another one has joined its decision.
    const saved = { ...applyOps(base, sweep.ops as TimelineOp[]), version: "saved" }, more = steps([level("bed", 0.25)]);
    const both = { ...applyOps(saved, more.ops as TimelineOp[]), version: "both" }, first = { ...sweep, reviewGroup: "effects" };
    const joined = save({ id: "more", fromVersion: "saved", toVersion: "both", createdAt: "2026-01-01T00:01:00Z", ...more, ...named([0, 60]), reviewGroup: "effects" });
    const [row, ...others] = listed([first, joined], both, new Map([[base, null], [saved, "base"], [both, "saved"]]));
    expect(others).toEqual([]);
    expect(editComparison(first, row!, { timeline: both, before: base, writtenOn: base, media, fps: 30 }))
      .toEqual({ before: "Whoosh 0 dB · Pop 0 dB · 1 more", after: "Whoosh −6 dB · Pop −6 dB · 1 more" });
  });

  it("does not treat a single named edit split across disjoint ranges as a collapsed whole-save sweep", () => {
    const two = save({
      ...steps([level("whoosh", 0.5), level("pop", 0.5), level("ding", 0.25)]),
      ranges: [{ start: 25, end: 26 }, { start: 35, end: 36 }, { start: 45, end: 46 }],
      ...named([25, 36], [45, 46]),
    });
    const after = { ...applyOps(base, two.ops as TimelineOp[]), version: two.toVersion };
    const [first] = listed([two], after, new Map([[base, null], [after, base.version]]));
    expect(first?.affected).toEqual([
      { start: 25, end: 26, kind: "audio", split: true },
      { start: 35, end: 36, kind: "audio", split: true },
    ]);
    expect(cards(two)).toEqual(["Whoosh 0 dB · Pop 0 dB → Whoosh −6 dB · Pop −6 dB", "Ding 0 dB → Ding −12 dB"]);
  });
});
