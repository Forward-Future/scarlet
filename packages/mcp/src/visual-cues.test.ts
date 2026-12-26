import { describe, expect, it, vi } from "vitest";
import { applyOps, clipEnd, ClipMask, emptyTimeline, makeMediaClip, makeTrack, Transform, type MediaAsset } from "@scarlet/timeline";
import { graphicEndsBeforeCut, graphicHoldsDuringReturn } from "./brief-pictures.js";
import { maskRectAt, pictureBox } from "./framing.js";
import { changedInserts, framingWords, graphicChecks, insertCues, insertFrames, visualWords } from "./visual-cues.js";

const media: MediaAsset[] = [
  { id: "card", name: "Plan", kind: "graphic", path: "card.mov" },
  { id: "recording", name: "Screen", kind: "video", path: "screen.mov" },
  { id: "camera", name: "Host", kind: "video", path: "camera.mov" },
  { id: "demo", name: "Demo", kind: "video", path: "demo.mov", hasAudio: false },
];
function scene() {
  const tl = emptyTimeline("test");
  tl.version = "saved";
  tl.tracks[0]!.clips = [makeMediaClip("camera", 60, 66, 0, { speed: 2 }), makeMediaClip("camera", 80, 84, 3)];
  tl.tracks[1]!.muted = true;
  tl.tracks[1]!.clips = [makeMediaClip("muted", 0, 9, 0)];
  const screen = makeTrack("video", "Screen");
  screen.clips = [makeMediaClip("recording", 100, 112, 0, { opacity: 0, volume: 0, speed: 2 })];
  const cards = makeTrack("video", "Cards");
  cards.clips = [makeMediaClip("card", 1, 5, 1, { speed: 2, volume: 0, id: "quote" })];
  tl.tracks.push(screen, cards);
  const read = vi.fn(async () => [
    { text: "Notice", start: 60, end: 61 }, { text: "the", start: 62, end: 63 },
    { text: "delay", start: 64, end: 65 }, { text: "discarded", start: 72, end: 73 },
    { text: "of", start: 80.01, end: 80.2 }, { text: "four", start: 80.3, end: 80.7 }, { text: "days.", start: 81, end: 81.6 },
  ]);
  return { tl, read, cards };
}

describe("checking pictures against the saved narration", () => {
  it("uses the audible clock across a speed change and a source jump, reading a recording once", async () => {
    const { tl, read } = scene();
    const [inside, gap] = await framingWords(tl, [1.25, 3], read);
    expect(inside).toContainEqual({ text: "the", start: 1, end: 1.5 });
    expect(gap?.slice(2, 4)).toEqual([{ text: "delay", start: 2, end: 2.5 }, { text: "of", start: 3.01, end: 3.2 }]);
    expect(read.mock.calls).toEqual([["camera", false]]);
    expect(await framingWords(tl, [1, 3], async () => null)).toEqual([[], []]);
  });

  it("shows a reading continuing past a retimed graphic, and the parked recording's matching frame", async () => {
    const { tl, read } = scene();
    expect(await insertCues(null, tl, media, read)).toEqual({ version: "saved", inserts: [{
      clip: "quote", kind: "graphic", name: "Plan", overlay: true, from: 1, to: 3, before: "Notice", during: "the delay", after: "of four days.",
      hiddenRecording: { mediaId: "recording", sourceTime: 104 },
    }] });
    expect(read.mock.calls).toEqual([["camera", false]]);
  });

  it("shows the actual camera glides when a graphic arrives late across a cut and leaves on the return", async () => {
    const { tl, read, cards } = scene();
    tl.tracks[0]!.clips = [
      makeMediaClip("camera", 0, 0.8, 0, { keyframes: [
        { time: 0.3, transform: { scale: 1 }, ease: "easeInOut" }, { time: 1.1, transform: { scale: 1.3 }, ease: "hold" },
      ] }),
      makeMediaClip("camera", 4, 10, 0.8, { keyframes: [
        { time: -0.5, transform: { scale: 1 }, ease: "easeInOut" }, { time: 0.3, transform: { scale: 1.3 }, ease: "hold" },
        { time: 1.4, transform: { scale: 1.3 }, ease: "easeInOut" }, { time: 2.2, transform: { scale: 1 }, ease: "linear" },
      ] }),
    ];
    const cues = await insertCues(null, tl, media, read);
    expect(cues!.inserts[0]).toMatchObject({ from: 1, to: 3, cameraEntry: { from: 0.3, to: 1.1 }, cameraExit: { from: 2.2, to: 3 } });
    expect(insertFrames(cues!.inserts).map(p => p.at)).toEqual([expect.closeTo(0.7), 2, 2.6]);

    // An upper track is never the backing camera.
    const cut = tl.tracks[0]!;
    tl.tracks = [cards, cut];
    const above = await insertCues(null, tl, media, read);
    expect(above?.inserts.find(c => c.clip === "quote")).toBeDefined();
    expect(above?.inserts.find(c => c.clip === "quote")?.cameraEntry).toBeUndefined();
  });

  it("pairs each preview sample with its timeline words across a cut", async () => {
    const { tl, read } = scene();
    const words = await visualWords(tl, [{ from: 1, to: 3 }], read);
    expect(graphicChecks(words, 1, 2, [.1, 1.9])).toMatchObject({
      samples: [{ at: 1.1, words: "Notice the delay" }, { at: 2.9, words: "delay of four" }],
    });
  });

  it("shows the start and payoff of demos across small multi-insert saves and stays compact on large batches", () => {
    const demo = { kind: "video" as const, from: 12, to: 16 };
    expect(insertFrames([demo]).map(p => p.at)).toEqual([12.1, 14, 15.9]);
    // Mixing a demo with several graphics keeps both the demo's opening and ending frames.
    const mixed = [
      ...Array.from({ length: 4 }, (_, i) => ({ kind: "graphic" as const, from: i * 3, to: i * 3 + 2 })),
      demo,
    ];
    expect(insertFrames(mixed).map(p => p.at)).toEqual([1, 4, 7, 10, 12.1, 14, 15.9]);
    // Three demos all keep their opening, midpoint and ending frames within timelinePictures' 12-frame limit.
    const threeDemos = [0, 10, 20].map(from => ({ kind: "video" as const, from, to: from + 4 }));
    expect(insertFrames(threeDemos).map(p => p.at)).toEqual([0.1, 2, 3.9, 10.1, 12, 13.9, 20.1, 22, 23.9]);
    const batch = Array.from({ length: 51 }, (_, i) => ({ ...demo, from: i * 4, to: i * 4 + 4 }));
    expect(insertFrames(batch).map(p => p.at)).toEqual([2, 42, 82, 122, 162, 202]);
    const cards = batch.map(({ from, to }) => ({ kind: "graphic" as const, from, to,
      cameraEntry: { from, to: from + 0.8 }, cameraExit: { from: to - 0.8, to } }));
    const samples = insertFrames(cards);
    expect(samples).toHaveLength(12);
    expect(samples[0]!.at).toBeCloseTo(0.4);
    expect(samples.at(-1)!.at).toBeCloseTo(203.6);
  });

  it("reports moved, reframed or newly visible inserts, keeps silent demos, and ignores hidden or unchanged layers", async () => {
    const { tl, read, cards } = scene();
    const old = structuredClone(tl);
    expect(await insertCues(old, tl, media, read)).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
    // Re-cropping an insert without moving its timing still triggers a fresh check.
    cards.clips[0]!.transform = { x: 0, y: 0, scale: 1.2, rotation: 0, cropLeft: 0.1, cropRight: 0, cropTop: 0, cropBottom: 0 };
    expect(changedInserts(old, tl, media)).toMatchObject([{ clip: "quote", from: 1, to: 3 }]);
    cards.clips[0]!.transform = undefined;
    cards.clips[0]!.timelineIn = 2;
    expect(changedInserts(old, tl, media)).toMatchObject([{ from: 2, to: 4 }]);
    cards.hidden = true;
    expect(changedInserts(old, tl, media)).toEqual([]);
    cards.hidden = false;
    cards.clips[0]!.enabled = false;
    expect(changedInserts(old, tl, media)).toEqual([]);
    cards.clips[0] = makeMediaClip("recording", 5, 8, 2, { volume: 0 });
    expect(changedInserts(old, tl, media)).toMatchObject([{ name: "Screen", from: 2, to: 5 }]);
    // Even without a transcript, a newly placed demo still returns cues so its opening/ending frames get checked.
    expect(await insertCues(old, tl, media, async () => null)).toMatchObject({
      version: "saved",
      inserts: [{ kind: "video", name: "Screen", from: 2, to: 5 }],
    });
  });

  it.each(["graphic", "image"] as const)("rechecks an unchanged %s when only its backing camera moves", async kind => {
    const { tl, read } = scene();
    const assets = media.map(m => m.id === "card" ? { ...m, kind } : m);
    const camera = tl.tracks[0]!.clips[0]!;
    const split = applyOps(tl, [{ op: "splitClip", clipId: camera.id, at: 1.5, newClipId: "right" }]);
    expect(changedInserts(tl, split, assets)).toEqual([]);
    const framed = applyOps(split, [{ op: "updateClip", clipId: "right", patch: { transform: Transform.parse({ x: -0.1, scale: 1.2 }) } }]);
    expect(await insertCues(tl, framed, assets, read)).toMatchObject({ inserts: [{ clip: "quote", overlay: true }] });

    const glide = applyOps(tl, [{ op: "updateClip", clipId: camera.id, patch: { keyframes: [
      { time: 1, transform: { x: 0 }, ease: "easeInOut" }, { time: 1.75, transform: { x: -0.1 } },
    ] } }]);
    expect(await insertCues(tl, glide, assets, read)).toMatchObject({ inserts: [{ clip: "quote", cameraEntry: { from: 1, to: 1.75 } }] });
    expect(changedInserts(glide, tl, assets)).toMatchObject([{ clip: "quote" }]);
    const ripple = applyOps(glide, [{ op: "rippleDelete", start: 0.2, end: 0.6 }]);
    expect(changedInserts(glide, ripple, assets)).toEqual([]);
  });

  it("ignores reframing above, outside or hidden behind a card, and under full-frame graphics", () => {
    const { tl } = scene();
    const above = makeTrack("video", "Upper");
    above.clips = [makeMediaClip("camera", 0, 3, 0, { volume: 0 })];
    tl.tracks.push(above);
    const before = structuredClone(tl);
    const shift = Transform.parse({ x: -0.1, scale: 1.2 });
    above.clips[0]!.transform = shift;
    tl.tracks[0]!.clips[1]!.transform = shift;
    tl.tracks[2]!.clips[0]!.transform = shift;
    expect(changedInserts(before, tl, media)).toEqual([]);
    tl.tracks[0]!.clips[0]!.transform = shift;
    const full = media.map(m => m.id === "card" ? { ...m, graphic: { source: "card.html", fullFrame: true } } : m);
    expect(changedInserts(before, tl, full)).toEqual([]);
    expect(changedInserts(before, tl, media)).toMatchObject([{ clip: "quote" }]);
  });

  it("ignores downstream inserts shifted in lockstep by an upstream ripple cut, but flags an insert touching the cut", () => {
    const tl = emptyTimeline("test");
    tl.version = "v1";
    tl.tracks[0]!.clips = [makeMediaClip("camera", 0, 30, 0, { id: "cam" })];
    const cards = makeTrack("video", "Cards");
    cards.clips = [
      makeMediaClip("card", 0, 3, 5, { volume: 0, id: "touching" }),
      makeMediaClip("card", 0, 4, 15, { volume: 0, id: "downstream" }),
    ];
    tl.tracks.push(cards);
    // An upstream cut far before both inserts leaves neither flagged.
    const upstreamCut = applyOps(tl, [{ op: "rippleDelete", start: 1, end: 2 }]);
    expect(changedInserts(tl, upstreamCut, media, 30)).toEqual([]);
    // A cut landing right against the first insert's opening edge flags that insert, not the untouched one later.
    const edgeCut = applyOps(tl, [{ op: "rippleDelete", start: 4, end: 5 }]);
    expect(changedInserts(tl, edgeCut, media, 30)).toMatchObject([{ clip: "touching", from: 4, to: 7 }]);
  });

  it("detects B-roll videos on the main track or reused on higher tracks without mistaking the speaker camera for B-roll", () => {
    const tl = emptyTimeline("test");
    tl.version = "v1";
    tl.tracks[0]!.clips = [
      makeMediaClip("camera", 0, 10, 0, { id: "cam1" }),
      makeMediaClip("demo", 0, 4, 10, { id: "main_demo", volume: 0 }),
      makeMediaClip("camera", 14, 24, 14, { id: "cam2" }),
    ];
    const upper1 = makeTrack("video", "Screen 1");
    upper1.clips = [makeMediaClip("recording", 0, 4, 2, { id: "scr1", volume: 0 })];
    const upper2 = makeTrack("video", "Screen 2");
    upper2.clips = [
      makeMediaClip("recording", 10, 14, 16, { id: "scr2", volume: 0 }),
      makeMediaClip("camera", 2, 6, 2, { id: "cam_pip", volume: 0 }),
    ];
    tl.tracks.push(upper1, upper2);
    expect(changedInserts(null, tl, media).map(i => i.clip)).toEqual(["scr1", "main_demo", "scr2"]);

    // An audible speaker camera layered over a silent screen recording on track 0 is not treated as B-roll.
    const pip = emptyTimeline("test");
    pip.tracks[0]!.clips = [makeMediaClip("recording", 0, 10, 0, { id: "bg_scr", volume: 0 })];
    const camTrack = makeTrack("video", "Camera");
    camTrack.clips = [makeMediaClip("camera", 0, 10, 0, { id: "speaker_inset", volume: 1 })];
    pip.tracks.push(camTrack);
    expect(changedInserts(null, pip, media)).toEqual([]);
  });
});

describe("sliding a graphic with the split-screen edge", () => {
  const canvas = { width: 1920, height: 1080 };
  const ease: [number, number, number, number] = [.3, 0, .2, 1];
  function split(left: boolean, baked: boolean) {
    const { tl, read, cards } = scene();
    const assets = structuredClone(media);
    const card = assets[0]!;
    card.duration = 6;
    card.graphic = { source: "card.html", fadesOut: baked, holds: [{ start: 2, end: 5.25 }] };
    const side = { x: left ? .75 : .3, width: left ? .5 : .6, height: 1 };
    const camera = makeMediaClip("camera", 0, 6.004, 0, {
      mask: ClipMask.parse({ shape: "rect", ...side }),
      keyframes: [
        { time: 5.25, transform: left ? { x: .22 } : {}, mask: side, ease },
        { time: 6, transform: left ? { x: 0 } : {}, mask: { x: .5, width: 1 }, ease: "linear" },
      ],
    });
    tl.tracks[0]!.clips = [camera, makeMediaClip("camera", 15, 18, 6.004)];
    const overlay = makeMediaClip("card", 1, 6, 1, { id: "panel", videoFadeOut: baked ? 0 : .75 });
    cards.clips = [overlay];
    const cue = async () => (await insertCues(null, tl, assets, read))!.inserts[0]!;
    return { tl, camera, overlay, assets, cue };
  }

  it.each([true, false])("matches the moving edge throughout the exit, including a mask-only move (left=%s)", async left => {
    const { tl, camera, assets, cue } = split(left, left);
    const original = structuredClone(tl);
    const result = await cue();
    expect(result.panelTravel).toEqual({ frameWidths: left ? -.5 : .4, ease });
    expect(tl).toEqual(original);
    const preview = applyOps(tl, result.slideExitOption!.ops);
    const parts = preview.tracks.at(-1)!.clips;
    expect(parts).toHaveLength(left ? 2 : 1);
    const tail = parts.at(-1)!;
    if (tail.kind !== "media") throw Error("expected graphic");
    expect(clipEnd(tail)).toBe(6);
    expect(tail.videoFadeOut).toBe(0);
    if (left) expect(tail).toMatchObject({ freezeFrame: true, sourceIn: 5.25 });
    const edge = left ? 0 : 2;
    for (const t of [5.25, 5.36, 5.57, 5.85, 6]) {
      const dx = maskRectAt(camera, t)![edge] - maskRectAt(camera, 5.25)![edge];
      expect(pictureBox(tail, t - tail.timelineIn, canvas, canvas)[0]).toBeCloseTo(dx, 6);
    }
    expect(graphicEndsBeforeCut(preview, assets, canvas)).toEqual([]);
    expect(graphicHoldsDuringReturn(preview, assets, canvas)).toEqual([]);
    tail.keyframes = [];
    expect(graphicHoldsDuringReturn(preview, assets, canvas)).toMatchObject([{ clip: tail.id }]);
  });

  it("leaves a live animation, an existing move, a hard cut and an inset alone", async () => {
    const { camera, overlay, assets, cue } = split(true, true);
    assets[0]!.graphic!.holds = [];
    expect((await cue()).slideExitOption).toBeUndefined();
    assets[0]!.graphic!.fadesOut = false;
    overlay.keyframes = [{ time: 0, transform: { x: .1 }, ease: "linear" }];
    expect((await cue()).slideExitOption).toBeUndefined();
    overlay.keyframes = [];
    camera.keyframes![0]!.ease = "hold";
    expect((await cue()).panelTravel).toBeUndefined();
    camera.keyframes![0]!.ease = ease;
    camera.keyframes![0]!.mask!.height = .6;
    expect((await cue()).panelTravel).toBeUndefined();
  });
});
