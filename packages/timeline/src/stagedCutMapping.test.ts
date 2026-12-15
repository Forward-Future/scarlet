import { expect, it } from "vitest";
import { applyOps, emptyTimeline, makeMediaClip, makeStagedCutMapper, makeTrack, mapStagedCut, pictureSyncOps, timelineFromKeepRanges, timelineToSource, type MediaAsset, type MediaClip, type Timeline } from "./index.js";

const range = { start: 5, end: 10 };
const original = () => timelineFromKeepRanges("project", "camera", [{ start: 0, end: 20 }], { audioMediaId: "mic" });
const remove = (start: number, end: number) => ({ op: "rippleDelete" as const, start, end });

it("locates the same source after an earlier cut and across existing joins", () => {
  const from = timelineFromKeepRanges("project", "camera", [{ start: 0, end: 8 }, { start: 12, end: 24 }], { audioMediaId: "mic" });
  const head = applyOps(from, [remove(1, 2)]);
  expect(mapStagedCut(from, head, range, 30)).toEqual({ kind: "exact", range: { start: 4, end: 9 } });
});

it("finds only the remaining footage when the head, tail, or middle was already taken out", () => {
  const from = original();
  const head = applyOps(from, [remove(7, 9)]);
  const map = makeStagedCutMapper(from, head, 30);
  expect(map({ start: 8, end: 11 })).toEqual({ kind: "shortened", range: { start: 7, end: 9 } });
  expect(map({ start: 4, end: 8 })).toEqual({ kind: "shortened", range: { start: 4, end: 7 } });
  expect(map(range)).toEqual({ kind: "shortened", range: { start: 5, end: 8 } });
  expect(map({ start: 8, end: 9 })).toEqual({ kind: "gone", at: 7 });
  expect(map({ start: 9, end: 10 })).toEqual({ kind: "exact", range: { start: 7, end: 8 } });
});

it("can prove a removed opening or ending from the adjacent source and the timeline edge", () => {
  const from = original();
  const head = applyOps(from, [remove(18, 20), remove(0, 3)]);
  expect(mapStagedCut(from, head, { start: 0.5, end: 2 }, 30)).toEqual({ kind: "gone", at: 0 });
  expect(mapStagedCut(from, head, { start: 18.5, end: 20 }, 30)).toEqual({ kind: "gone", at: 15 });
  expect(mapStagedCut(from, emptyTimeline("project"), range, 30)).toEqual({ kind: "gone", at: 0 });
});

it("bounds inserted and replacement footage by the surrounding recording, even when no original frames survive", () => {
  const from = original();
  const insert = { op: "rippleInsertGap" as const, at: 6, duration: 2 };
  const added = { op: "addClip" as const, trackId: "v1", clip: makeMediaClip("other", 0, 2, 6) };
  const head = applyOps(from, [insert, added]);
  expect(mapStagedCut(from, head, range, 30)).toMatchObject({ kind: "conflict", range: { start: 5, end: 12 } });
  const replaced = applyOps(from, [remove(6, 8), insert, added]);
  expect(mapStagedCut(from, replaced, range, 30)).toMatchObject({ kind: "conflict", range });
  expect(mapStagedCut(from, replaced, { start: 6, end: 8 }, 30)).toMatchObject({ kind: "conflict", range: { start: 6, end: 8 } });
});

it("rejects repeated source occurrences in either version even when one copy kept its clip ID", () => {
  const from = original();
  const head = applyOps(from, [{ op: "addClip", trackId: "v1", clip: makeMediaClip("camera", 5, 10, 22) },
    { op: "addClip", trackId: "a1", clip: makeMediaClip("mic", 5, 10, 22) }]);
  expect(mapStagedCut(from, head, range, 30)).toMatchObject({ kind: "conflict" });
  expect(mapStagedCut(head, from, range, 30)).toMatchObject({ kind: "conflict" });
  // The picture alone shown again elsewhere is an inset or a callback: what is said there plays once, where it was.
  const again = applyOps(from, [{ op: "addClip", trackId: "v1", clip: makeMediaClip("camera", 5, 10, 22) }]);
  expect(mapStagedCut(from, again, range, 30)).toEqual({ kind: "exact", range });
});

it("detects a changed sound on otherwise identical footage", () => {
  const from = original();
  const mic = from.tracks[1]!.clips[0]!;
  for (const patch of [{ volume: 0 }, { enabled: false }, { mediaId: "other-mic" }])
    expect(mapStagedCut(from, applyOps(from, [{ op: "updateClip", clipId: mic.id, patch }]), range, 30)).toMatchObject({ kind: "conflict", range });
  // Slid against the picture, the words are found where they now play.
  const slid = applyOps(from, [{ op: "updateClip", clipId: mic.id, patch: { sourceIn: 1, sourceOut: 21 } }]);
  expect(mapStagedCut(from, slid, range, 30)).toEqual({ kind: "exact", range: { start: 4, end: 9 } });
  // Its picture gone with nothing in its place isn't framing either.
  const dark = applyOps(from, [{ op: "updateClip", clipId: from.tracks[0]!.clips[0]!.id, patch: { enabled: false } }]);
  expect(mapStagedCut(from, dark, range, 30)).toMatchObject({ kind: "conflict", range });
});

it("keeps a cut where its words still play, whatever a save does to the picture over them or the level under them", () => {
  // "Framed the benchmarks PDF beside Matt in split-screen" was refused up to six times a run for taking away a waiting
  // cut of a fifth of a second: the split masks the clip under it, and a mask wasn't on the list of what framing is.
  const from = applyOps(original(), [remove(1, 2)]), camera = from.tracks[0]!.clips.at(-1)!, mic = from.tracks[1]!.clips.at(-1)!;
  const pdf = { op: "addTrack" as const, track: { id: "v_pdf", kind: "video" as const, name: "Page", clips: [makeMediaClip("pdf", 0, 19, 0)] } };
  const split = [{ op: "updateClip" as const, clipId: camera.id, patch: { mask: { shape: "rect" as const, x: 0.83, y: 0.5, width: 0.34, height: 1, feather: 0, invert: false } } }, pdf];
  const angle = [{ op: "updateClip" as const, clipId: camera.id, patch: { mediaId: "wide" } }];
  const hidden = [{ op: "updateTrack" as const, trackId: "v1", patch: { hidden: true } }, pdf];
  const level = [{ op: "updateClip" as const, clipId: mic.id, patch: { volume: 0.7 } },
    { op: "addTrack" as const, track: { id: "a_music", kind: "audio" as const, name: "Music", clips: [makeMediaClip("song", 0, 19, 0)] } }];
  // The picture cut into pieces and its sound moved to a track of its own still says the same words in the same place.
  const apart = [{ op: "splitClip" as const, clipId: camera.id, at: 7 }, { op: "splitClip" as const, clipId: mic.id, at: 7 }];
  for (const ops of [split, angle, hidden, level, apart])
    expect(mapStagedCut(from, applyOps(from, ops), range, 30), JSON.stringify(ops[0])).toEqual({ kind: "exact", range });
  const moved = { ...from, tracks: from.tracks.map(t => t.id === "a1" ? { ...t, id: "a_voice" } : t) };
  expect(mapStagedCut(from, moved, range, 30)).toEqual({ kind: "exact", range });
  // Part of the words taken out, or some of them played elsewhere, is not the same footage.
  expect(mapStagedCut(from, applyOps(from, [...split, remove(6, 7)]), range, 30)).not.toMatchObject({ kind: "exact" });
  expect(mapStagedCut(from, applyOps(from, [...split, { op: "rippleInsertGap", at: 6, duration: 1 }]), range, 30)).not.toMatchObject({ kind: "exact" });
});

it("asks again about a cut something new is said over, and not one with music under it", () => {
  const from = original(), laid = (mediaId: string, sourceIn = 0) => applyOps(from, [{ op: "addTrack", track: makeTrack("audio", "New", "a9") }, { op: "addClip", trackId: "a9", clip: makeMediaClip(mediaId, sourceIn, sourceIn + 7, 4) }]);
  const words = new Map([["voice", [{ start: 2, end: 2.4 }]], ["mic", [{ start: 6, end: 6.3 }, { start: 13, end: 13.4 }]]]);
  const said = (mediaId: string, source: { start: number; end: number }) => !!words.get(mediaId)?.some(w => w.start < source.end && w.end > source.start);
  const map = (head: Timeline) => makeStagedCutMapper(from, head, 30, said)(range).kind;
  expect([map(laid("music")), map(laid("voice")), map(laid("mic", 10))]).toEqual(["exact", "conflict", "conflict"]);
  // The words of a voice-over that fall outside the cut are not over it.
  words.set("voice", [{ start: 0.1, end: 0.6 }]);
  expect(map(laid("voice"))).toBe("exact");
});

it("follows a cut that waits past a wait sped up on a ramp, and never into one", () => {
  const from = original(), sped = applyOps(from, from.tracks.flatMap(t => t.clips.map(c => ({ op: "updateClip" as const, clipId: c.id,
    patch: { speedKeyframes: [{ time: 0, speed: 1 }, { time: 4, speed: 1 }, { time: 5, speed: 3 }, { time: 7, speed: 3 }, { time: 8, speed: 1 }] } }))));
  const mic = sped.tracks[1]!.clips[0] as MediaClip, source = (r: { start: number; end: number }) => [r.start, r.end].map(t => Number(timelineToSource(mic, t).toFixed(3)));
  // The same words, wherever the ramp before them moved them to: read at the start of the clip, the cut took five seconds nobody had approved (2026-12-15).
  const after = mapStagedCut(from, sped, { start: 15, end: 18 }, 30);
  expect(after.kind === "exact" && source(after.range)).toEqual([15, 18]);
  expect(mapStagedCut(from, sped, { start: 1, end: 3 }, 30)).toEqual({ kind: "exact", range: { start: 1, end: 3 } });
  expect(mapStagedCut(from, sped, { start: 6, end: 9 }, 30).kind).toBe("conflict");
  expect(mapStagedCut(from, sped, { start: 3, end: 15 }, 30).kind).toBe("conflict");
});

it("finds the same footage under a picture laid over it, on a new track or one that already had pictures elsewhere", () => {
  // A framing save that laid the screen over a waiting call was refused, so the screen was left off over the call's
  // footage: once the call was approved, the camera flashed full frame for under a second (Neon review 2, 2026-11-20).
  const screen = (clips: ReturnType<typeof makeMediaClip>[]) => ({ op: "addTrack" as const, track: { id: "v_screen", kind: "video" as const, name: "Screen", clips } });
  const from = applyOps(original(), [screen([makeMediaClip("screen", 0, 2, 0)])]);
  const laid = applyOps(from, [{ op: "addClip", trackId: "v_screen", clip: makeMediaClip("screen", 2, 10, 2) }]);
  expect(mapStagedCut(from, laid, range, 30)).toEqual({ kind: "exact", range });
  const inset = applyOps(laid, [{ op: "addTrack", track: { id: "v_presenter", kind: "video", name: "Presenter", hidden: true,
    clips: [makeMediaClip("camera", 4, 11, 4, { enabled: false })] } }]);
  expect(mapStagedCut(from, inset, range, 30)).toEqual({ kind: "exact", range });
  // Taking the picture laid over away again is framing too.
  expect(mapStagedCut(laid, from, range, 30)).toEqual({ kind: "exact", range });
  // Over a recording that is only sound, every picture is laid over it.
  const sound = timelineFromKeepRanges("project", "mic", [{ start: 0, end: 20 }], { audioMediaId: "mic" });
  const voice = { ...sound, tracks: sound.tracks.filter(t => t.kind === "audio") };
  expect(mapStagedCut(voice, applyOps(voice, [screen([makeMediaClip("screen", 0, 20, 0)])]), range, 30)).toEqual({ kind: "exact", range });
});

it("finds the same footage after it was reframed, as a punch-in leaves it", () => {
  const from = original();
  const camera = from.tracks[0]!.clips[0]!;
  const punched = applyOps(from, [{ op: "updateClip", clipId: camera.id, patch: { transform: { x: 0, y: 0, scale: 1.2 }, opacity: 0.9 } }]);
  expect(mapStagedCut(from, punched, range, 30)).toEqual({ kind: "exact", range });
  // A zoom that moves over the passage is framing too.
  const still = { x: 0, y: 0, scale: 1, rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0 };
  const zoomed = applyOps(from, [{ op: "updateClip", clipId: camera.id, patch: { keyframes: [{ time: 0, transform: still }, { time: 8, transform: { ...still, scale: 1.5 } }] } }]);
  expect(mapStagedCut(from, zoomed, range, 30)).toEqual({ kind: "exact", range });
});

it("refuses a full-track cut when the picture disappeared and the same sound survived elsewhere", () => {
  const from = original();
  const head = applyOps(from, [remove(5, 10), { op: "addClip", trackId: "a1", clip: makeMediaClip("mic", 5, 10, 16) }]);
  expect(mapStagedCut(from, head, range, 30)).toMatchObject({ kind: "conflict" });
});

it("uses the picture to locate a passage nothing is heard in, and says when it was replaced", () => {
  const sound = original(), from = { ...sound, tracks: sound.tracks.filter(t => t.kind === "video") };
  const head = applyOps(from, [{ op: "updateClip", clipId: from.tracks[0]!.clips[0]!.id, patch: { mediaId: "other-camera" } }]);
  expect(mapStagedCut(from, from, range, 30)).toEqual({ kind: "exact", range });
  expect(mapStagedCut(from, head, range, 30)).toMatchObject({ kind: "conflict" });
});

it("keeps a unique passage on a recording whose other frames were reused", () => {
  const from = original();
  const before = applyOps(from, [{ op: "addClip", trackId: "v1", clip: makeMediaClip("camera", 15, 18, 21) }]);
  const after = applyOps(before, [remove(1, 2)]);
  expect(mapStagedCut(before, after, range, 30)).toEqual({ kind: "exact", range: { start: 4, end: 9 } });
});

it("keeps a staged cut in place when the recording's picture is put in time with its sound", () => {
  const camera: MediaAsset[] = [{ id: "camera", kind: "video", name: "Camera", path: "camera", duration: 60, hasAudio: true }];
  // The camera plays its own sound in one clip and has handed it to a dialogue track in the next.
  const from = emptyTimeline("project");
  from.tracks[0]!.clips.push(makeMediaClip("camera", 0, 12, 0, { id: "a" }), makeMediaClip("camera", 20, 32, 12, { id: "b", volume: 0 }));
  from.tracks.push({ id: "v1_dialogue", kind: "audio", name: "V1 dialogue", muted: false, hidden: false, clips: [makeMediaClip("camera", 20, 32, 12, { id: "b_audio" })] });
  const head = applyOps(from, pictureSyncOps(from, camera, "camera", 4 / 30).ops);
  const map = makeStagedCutMapper(from, head, 30);
  expect(map(range)).toEqual({ kind: "exact", range });
  expect(map({ start: 15, end: 18 })).toEqual({ kind: "exact", range: { start: 15, end: 18 } });
  // The engine reads a save without the tracks it added: the sound handed over is then missing, and the cut isn't whole.
  const kept = { ...head, tracks: head.tracks.filter(t => from.tracks.some(f => f.id === t.id)) };
  expect(makeStagedCutMapper(from, kept, 30)({ start: 15, end: 18 })).toEqual({ kind: "exact", range: { start: 15, end: 18 } });
  // Footage a later save takes out is still gone, and still found shortened, with the picture in time.
  const cut = applyOps(head, [remove(6, 9)]);
  expect(mapStagedCut(from, cut, range, 30)).toEqual({ kind: "shortened", range: { start: 5, end: 7 } });
  expect(mapStagedCut(from, cut, { start: 6.5, end: 8 }, 30)).toEqual({ kind: "gone", at: 6 });
  // Other sound in its place is a conflict, as before.
  const voice = head.tracks.find(t => t.kind === "audio" && t.clips.some(c => c.timelineIn < 5))!.clips[0]!;
  const replaced = applyOps(head, [{ op: "updateClip", clipId: voice.id, patch: { sourceIn: 40, sourceOut: 52 } }]);
  expect(mapStagedCut(from, replaced, range, 30).kind).toBe("conflict");
});

it("maps staged dialogue cuts cleanly across a lip-sync picture shift, including detached audio and crossfade edges", () => {
  const fps = 30;
  const frame = 1 / fps;
  const media: MediaAsset[] = [{ id: "cam", kind: "video", name: "cam.mp4", path: "cam.mp4", duration: 60, hasAudio: true }];

  // Case 1: video already muted with detached dialogue track and 1-frame crossfade overhangs around a standalone cut clip.
  const staged: Timeline = {
    ...emptyTimeline("project"),
    tracks: [
      {
        id: "v1", kind: "video", name: "V1", muted: false, hidden: false,
        clips: [
          makeMediaClip("cam", 10, 20, 0, { id: "v_a", volume: 0 }),
          makeMediaClip("cam", 28, 29.7, 10, { id: "v_b", volume: 0 }),
          makeMediaClip("cam", 31, 41, 11.7, { id: "v_c", volume: 0 }),
        ],
      },
      {
        id: "v1_dialogue", kind: "audio", name: "V1 dialogue", muted: false, hidden: false,
        clips: [
          makeMediaClip("cam", 10, 20 + frame, 0, { id: "a_a", audioFadeOut: 2 * frame }),
          makeMediaClip("cam", 28 - frame, 29.7 + frame, 10 - frame, { id: "a_b", audioFadeIn: 2 * frame, audioFadeOut: 2 * frame }),
          makeMediaClip("cam", 31 - frame, 41, 11.7 - frame, { id: "a_c", audioFadeIn: 2 * frame }),
        ],
      },
    ],
  };
  const cutEarlier = applyOps(staged, [remove(2, 3)]);
  const synced = applyOps(cutEarlier, pictureSyncOps(cutEarlier, media, "cam", 0.2).ops);
  const mapper = makeStagedCutMapper(staged, synced, fps);
  const standalone = mapper({ start: 10 - frame, end: 11.7 + frame });
  expect(standalone.kind).toBe("exact");
  if (standalone.kind === "exact") {
    expect(standalone.range.start).toBeCloseTo(9 - frame, 6);
    expect(standalone.range.end).toBeCloseTo(10.7 + frame, 6);
  }
  const inside = mapper({ start: 14, end: 16 });
  expect(inside.kind).toBe("exact");
  if (inside.kind === "exact") {
    expect(inside.range.start).toBeCloseTo(13, 6);
    expect(inside.range.end).toBeCloseTo(15, 6);
  }

  // Case 2: single-track video whose sound is detached onto v1_dialogue by pictureSyncOps.
  const fresh = timelineFromKeepRanges("project", "cam", [{ start: 10, end: 30 }]);
  const freshSynced = applyOps(fresh, pictureSyncOps(fresh, media, "cam", 0.2).ops);
  expect(mapStagedCut(fresh, freshSynced, range, fps)).toEqual({ kind: "exact", range });

  // Guardrail: muting without detaching sound still conflicts. A cutaway to a distant shot of the recording says the same words.
  const mutedOnly = applyOps(fresh, [{ op: "updateClip", clipId: fresh.tracks[0]!.clips[0]!.id, patch: { volume: 0 } }]);
  expect(mapStagedCut(fresh, mutedOnly, range, fps)).toMatchObject({ kind: "conflict" });
  const cutaway = applyOps(staged, [{ op: "updateClip", clipId: "v_c", patch: { sourceIn: 45, sourceOut: 55 } }]);
  expect(mapStagedCut(staged, cutaway, { start: 14, end: 16 }, fps)).toEqual({ kind: "exact", range: { start: 14, end: 16 } });
});
