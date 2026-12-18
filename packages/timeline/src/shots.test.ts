import { describe, expect, it } from "vitest";
import { emptyTimeline, makeMediaClip, makeTrack } from "./builders.js";
import type { MediaAsset } from "./mediaSchema.js";
import { applyOps } from "./ops.js";
import { describeShot, drawnPageAt, faceOff, faceStretches, lookOf, placeShot, readShot, renewShot, sameShotLook, SavedShot, showsLook, usualFace, type PageAsk, type PlaceShotOptions, type ShotBox } from "./shots.js";
import { clipEnd } from "./time.js";
import type { MediaClip, Timeline } from "./timelineSchema.js";

const canvas = { width: 1920, height: 1080, fps: 30 };
const asset = (id: string, extra: Partial<MediaAsset> = {}) => ({ id, name: `${id}.mov`, kind: "video", file: `${id}.mov`, duration: 600, width: 1920, height: 1080, hasAudio: true, ...extra }) as MediaAsset;
const media = [
  asset("cam"), asset("scr"),
  asset("shade", { kind: "graphic", duration: 10, hasAudio: false, hasAlpha: true, graphic: { source: "shade.html", graphicId: "gfx_shade" } }),
  asset("card", { kind: "graphic", duration: 10, hasAudio: false, hasAlpha: true, graphic: { source: "card.html" } }),
  asset("other", { kind: "graphic", duration: 6, hasAudio: false, hasAlpha: true, graphic: { source: "other.html" } }),
  asset("page", { kind: "graphic", duration: 8, hasAudio: false, hasAlpha: false, graphic: { source: "page.html", fullFrame: true } }),
];
const ease: [number, number, number, number] = [0.3, 0, 0.2, 1];
const full = { x: 0, y: 0, scale: 1.003 }, aside = { x: -0.18, y: 0.09, scale: 1.18 };
const clip = (id: string, mediaId: string, from: number, to: number, extra: Partial<MediaClip> = {}) => makeMediaClip(mediaId, from, to, from, { id, ...extra });
const tf = (t: object) => ({ rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0, x: 0, y: 0, scale: 1, ...t });

/** A camera easing aside for a card, with a mirrored copy filling the edge it uncovers, then sixty seconds of plain camera. */
function sideShot(): Timeline {
  const tl = emptyTimeline("p");
  const keys = (rest: object, settled: object) => [
    { time: 0, transform: rest, ease }, { time: 0.75, transform: settled, ease: "linear" as const },
    { time: 9.25, transform: settled, ease }, { time: 10, transform: rest, ease: "linear" as const },
  ];
  tl.tracks = [
    { ...makeTrack("video", "Screen", "t_scr"), clips: [clip("s1", "scr", 0, 80)] },
    { ...makeTrack("video", "Behind", "t_under"), clips: [clip("m1", "cam", 5, 15, { volume: 0, transform: tf({ ...full, x: 1.002, flipX: true }), keyframes: keys({ ...full, x: 1.002 }, { ...aside, x: 0.999 }) })] },
    { ...makeTrack("video", "Camera", "t_cam"), clips: [clip("c0", "cam", 0, 5, { transform: tf(full) }), clip("c1", "cam", 5, 22, { transform: tf(full), keyframes: keys(full, aside) }), clip("c2", "cam", 22, 45), clip("c3", "cam", 45, 80)] },
    { ...makeTrack("video", "Shade", "t_shade"), clips: [clip("d1", "shade", 5, 15, { sourceIn: 0, sourceOut: 10, volume: 0 })] },
    { ...makeTrack("video", "Cards", "t_card"), clips: [clip("k1", "card", 5, 15, { sourceIn: 0, sourceOut: 10, volume: 0, transform: tf({ y: -0.226 }) })] },
  ];
  return tl;
}
const reading = () => readShot(sideShot(), media, { from: 5, to: 15, canvas, camera: "cam", screen: "scr" });
const shot = (layers = reading().layers.map(l => l.name === "shade" ? { ...l, fixed: true, graphicId: "gfx_shade" } : l)) => ({ id: "shot_side", name: "Me beside a card", layers });
const place = (tl: Timeline, from: number, to: number, extra: Partial<PlaceShotOptions> = {}, which = shot()) =>
  placeShot(tl, media, which, { from, to, canvas, camera: "cam", screen: "scr", drawn: { 2: { mediaId: "shade" } }, pictures: [{ mediaId: "other" }], ...extra });
const on = (tl: Timeline, trackId: string, from: number, to: number) => tl.tracks.find(t => t.id === trackId)!.clips.filter((c): c is MediaClip => c.kind === "media" && c.timelineIn < to - 1e-3 && clipEnd(c) > from + 1e-3);
/** Where a clip's framing is at a second of the video. */
const at = (c: MediaClip, t: number) => {
  const keys = [...c.keyframes ?? []].sort((a, b) => a.time - b.time), local = t - c.timelineIn;
  if (!keys.length) return c.transform!;
  const next = keys.findIndex(k => k.time >= local - 1e-6);
  return { ...c.transform!, ...keys[next < 0 ? keys.length - 1 : next]!.transform };
};

describe("reading a shot", () => {
  it("takes the layers that show, bottom first, and leaves the covered recording out", () => {
    const { layers, played } = reading();
    expect(layers.map(l => [l.plays, l.name, l.copy ?? false])).toEqual([["camera", "Mirrored edge", true], ["camera", "Camera", false], ["picture", "shade", false], ["picture", "card", false]]);
    expect(layers[1]!.transform).toMatchObject(aside);
    expect(layers[3]!.transform).toMatchObject({ y: -0.226 });
    expect(played.map(p => p.trackId)).toEqual(["t_under", "t_cam", "t_shade", "t_card"]);
  });

  it("keeps a move in from the start, a move out from the end, and says which framing was the video's own", () => {
    const keys = reading().layers[1]!.keys!;
    expect(keys.map(k => [k.from, k.time, k.rest ?? false])).toEqual([["start", 0, true], ["start", 0.75, false], ["end", 0.75, false], ["end", 0, true]]);
    expect(keys[0]!.ease).toEqual(ease);
  });

  it("reads one move through a cut in the footage as one move", () => {
    const tl = sideShot(), cam = tl.tracks.find(t => t.id === "t_cam")!;
    const c1 = cam.clips[1] as MediaClip;
    cam.clips.splice(1, 1, { ...c1, sourceOut: 5.4 }, { ...c1, id: "c1b", timelineIn: 5.4, sourceIn: 5.4, keyframes: c1.keyframes!.map(k => ({ ...k, time: k.time - 0.4 })) });
    expect(readShot(tl, media, { from: 5, to: 15, canvas, camera: "cam", screen: "scr" }).layers[1]!.keys).toEqual(reading().layers[1]!.keys);
  });

  it("widens to a move already under way at the edge given", () => {
    const r = readShot(sideShot(), media, { from: 5.3, to: 14.8, canvas, camera: "cam", screen: "scr" });
    expect([r.from, r.to]).toEqual([5, 15]);
  });

  it("is a valid saved shot, described in words a model can place", () => {
    const saved = SavedShot.parse({ ...shot(), when: "A post or figure while I keep talking", duration: 10, canvas });
    expect(describeShot(saved)).toEqual([
      "Mirrored edge, a mirrored copy beside it, laid by Scarlet, moves in over 0.75 s, out over 0.75 s",
      "Camera, at 0%–91% across, 0%–100% down, moves in over 0.75 s, out over 0.75 s",
      "shade, drawn by Scarlet",
      "card, at 0%–100% across, 0%–77% down",
    ]);
  });
});

describe("laying a shot", () => {
  it("frames the footage exactly as saved, across a cut, with every layer in its order", () => {
    const { timeline, layers, from, to } = place(sideShot(), 40, 52);
    expect([from, to]).toEqual([40, 52]);
    const camera = on(timeline, "t_cam", 40, 52);
    expect(camera.map(c => [c.timelineIn, clipEnd(c)])).toEqual([[40, 45], [45, 52]]);
    expect(at(camera[0]!, 40)).toMatchObject({ x: 0, y: 0, scale: 1 });
    for (const t of [40.75, 45]) expect(at(camera[0]!, t)).toMatchObject(aside);
    for (const t of [45, 51.25]) expect(at(camera[1]!, t)).toMatchObject(aside);
    expect(at(camera[1]!, 52)).toMatchObject({ x: 0, y: 0, scale: 1 });
    const order = layers.map(l => timeline.tracks.findIndex(t => t.id === l.trackId));
    expect(order).toEqual([...order].sort((a, b) => a - b));
    const copy = on(timeline, layers[0]!.trackId, 40, 52);
    expect(copy.map(c => [c.volume, c.transform!.flipX, c.mediaId])).toEqual([[0, true, "cam"], [0, true, "cam"]]);
    expect(at(copy[0]!, 41).x).toBeCloseTo(0.999, 3);
    expect(on(timeline, layers[3]!.trackId, 40, 52)[0]).toMatchObject({ mediaId: "other", timelineIn: 40, shot: { id: "shot_side", layer: 3 }, transform: { y: -0.226 } });
  });

  it("leaves the footage around it as it was", () => {
    const before = sideShot(), { timeline } = place(before, 30, 40);
    const camera = timeline.tracks.find(t => t.id === "t_cam")!.clips as MediaClip[];
    expect(camera.find(c => c.timelineIn === 40)!.keyframes ?? []).toEqual([]);
    expect(on(timeline, "t_cam", 5, 22)).toEqual(on(before, "t_cam", 5, 22));
    expect(camera.reduce((n, c) => n + clipEnd(c) - c.timelineIn, 0)).toBeCloseTo(80, 6);
  });

  it("marks the footage it frames as the shot's, until something frames it another way", () => {
    const { timeline } = place(sideShot(), 40, 52), marks = (tl: Timeline) => on(tl, "t_cam", 0, 80).map(c => c.shot), mark = { id: "shot_side", layer: 1, recording: true };
    expect(marks(timeline)).toEqual([undefined, undefined, undefined, mark, mark, undefined]);
    // Laid again there, it is still the video's own footage: nothing of it goes.
    expect(marks(place(timeline, 40, 52).timeline)).toEqual(marks(timeline));
    const first = on(timeline, "t_cam", 40, 45)[0]!, after = (patch: object) => marks(applyOps(timeline, [{ op: "updateClip", clipId: first.id, patch } as never]))[3];
    expect(after({ volume: 0.5 })).toEqual(mark);
    expect(after({ keyframes: first.keyframes!.map(k => ({ ...k, time: k.time + 0.1 })) })).toEqual(mark);
    expect(after({ transform: { ...first.transform, scale: 1.1 } })).toBeUndefined();
    expect(after({ keyframes: null })).toBeUndefined();
    // What puts a change back clears it by name.
    expect(after({ shot: null })).toBeUndefined();
  });

  it("takes the place of the same shot laid there before, and keeps its picture when no other is given", () => {
    const once = place(sideShot(), 30, 40).timeline;
    const count = (tl: Timeline) => tl.tracks.reduce((n, t) => n + t.clips.length, 0);
    const twice = place(once, 30, 40, { pictures: undefined });
    expect(count(twice.timeline)).toBe(count(once));
    expect(on(twice.timeline, twice.layers[3]!.trackId, 30, 40)[0]!.mediaId).toBe("other");
    const swapped = place(once, 30, 40, { pictures: [{ mediaId: "card" }] });
    expect(count(swapped.timeline)).toBe(count(once));
    expect(on(swapped.timeline, swapped.layers[3]!.trackId, 30, 40)[0]!.mediaId).toBe("card");
  });

  it("cuts in from another layout and moves out to the framing it was made for", () => {
    const tl = sideShot(), camera = tl.tracks.find(t => t.id === "t_cam")!.clips as MediaClip[];
    camera[2]!.transform = tf({ x: 0.38, y: 0.3, scale: 0.34, cropLeft: 0.33, cropRight: 0.3 });
    const r = place(tl, 40, 52);
    expect(r.cuts).toEqual(["in"]);
    expect(at(on(r.timeline, "t_cam", 40, 45)[0]!, 40)).toMatchObject(aside);
    expect(at(on(r.timeline, "t_cam", 45, 52)[0]!, 52)).toMatchObject({ x: 0, scale: 1 });
    expect(place(tl, 40, 52, { moveIn: true }).cuts).toEqual([]);
    expect(place(sideShot(), 40, 52, { moveOut: false }).cuts).toEqual(["out"]);
  });

  it("plays its moves faster in a stretch too short for them", () => {
    const short = place(sideShot(), 30, 31), camera = on(short.timeline, "t_cam", 30, 31)[0]!;
    expect(camera.keyframes!.map(k => Number(k.time.toFixed(2)))).toEqual([0, 0.5, 0.5, 1]);
    expect([short.faster, place(sideShot(), 30, 40).faster]).toEqual([1.5, undefined]);
  });

  it("shows several pictures in turn, and says when one is shorter than its place", () => {
    const r = place(sideShot(), 25, 40, { pictures: [{ mediaId: "card" }, { mediaId: "other", from: 34 }] });
    expect(on(r.timeline, r.layers[3]!.trackId, 25, 40).map(c => [c.mediaId, c.timelineIn, clipEnd(c)])).toEqual([["card", 25, 34], ["other", 34, 40]]);
    expect(r.lengths).toEqual([{ mediaId: "card", lasts: 10, place: 9 }]);
    expect(r.shared).toEqual([]);
    // With no times, each gets its share of the stretch instead of the last hiding the rest.
    const even = place(sideShot(), 25, 43, { pictures: [{ mediaId: "card" }, { mediaId: "other" }, { mediaId: "card" }, { mediaId: "other", from: 40 }] });
    expect(on(even.timeline, even.layers[3]!.trackId, 25, 43).map(c => [c.mediaId, c.timelineIn, clipEnd(c)])).toEqual([["card", 25, 30], ["other", 30, 35], ["card", 35, 40], ["other", 40, 43]]);
    expect(even.shared).toEqual([{ mediaId: "other", from: 30 }, { mediaId: "card", from: 35 }]);
  });

  it("slows a picture drawn a hair short of its place to fill it, so the shot never plays bare before the next one", () => {
    // Drawn in whole frames, a 10 s card ended 7 ms before the next began, and one frame showed neither (2026-12-15).
    const cut = applyOps(sideShot(), [{ op: "splitClip", clipId: "c2", at: 35.007, newClipId: "c2b" }]);
    const r = place(cut, 25, 41, { pictures: [{ mediaId: "card" }, { mediaId: "other", from: 35.007 }] });
    const [card, other] = on(r.timeline, r.layers[3]!.trackId, 25, 41);
    expect([card!.sourceOut, clipEnd(card!), other!.timelineIn]).toEqual([10, expect.closeTo(35.007, 9), 35.007]);
    expect(card!.speed).toBeCloseTo(10 / 10.007, 9);
    expect(r.lengths).toEqual([]);
    // One that runs out sooner plays at its own speed and is reported.
    const short = place(sideShot(), 25, 41.2, { pictures: [{ mediaId: "card" }, { mediaId: "other", from: 35.2 }] });
    expect(on(short.timeline, short.layers[3]!.trackId, 25, 40)[0]).toMatchObject({ speed: 1, sourceOut: 10 });
    expect(short.lengths).toEqual([{ mediaId: "card", lasts: 10, place: 10.2 }]);
  });

  it("puts the times given for its pictures on the cuts and on its own ends, as it does its own", () => {
    // Given the stretch's own start in hundredths of a second, a page began 1.9 ms after the cut the stretch went onto,
    // and a frame of the bare screen recording played before it (2026-12-16).
    const pictures = (from: number, change: number, to: number) => {
      const r = place(sideShot(), from, to, { pictures: [{ mediaId: "card", from, to: change }, { mediaId: "other", from: change, to }] });
      expect(r.alsoOver).toEqual([]);
      return on(r.timeline, r.layers[3]!.trackId, 40, 70).map(c => [c.mediaId, c.timelineIn, clipEnd(c)]);
    };
    for (const off of [0.002, 0.004, -0.004]) expect(pictures(45 + off, 54 + off, 60 + off), `${off}`).toEqual([["card", 45, 54], ["other", 54, 60]]);
    // A frame or so from the stretch's own end is that end.
    const r = place(sideShot(), 45, 60, { pictures: [{ mediaId: "card", from: 45.03, to: 59.97 }] });
    expect(on(r.timeline, r.layers[3]!.trackId, 40, 70).map(c => [c.timelineIn, clipEnd(c)])).toEqual([[45, 55]]);
  });

  it("takes the picture it had, else the one this save put there, and asks when there are several", () => {
    const tl = sideShot(), over = (id: string, mediaId: string, from: number, to: number) => ({ ...makeTrack("video", id, `t_${id}`), clips: [clip(id, mediaId, from, to, { sourceIn: 0, sourceOut: to - from, volume: 0 })] });
    tl.tracks.push(over("third", "page", 32, 36), over("new", "other", 30, 36));
    expect(() => place(tl, 30, 40, { pictures: undefined })).toThrow(/shows one picture and there are 2 over 30\.00–40\.00 s: page \(page\.mov\) at 32\.00–36\.00 s, other .*Give its mediaId in `pictures`/);
    const r = place(tl, 30, 40, { pictures: undefined, added: new Set(["new"]) });
    expect(r.layers[3]!.clipIds).toEqual(["new"]);
    expect(r.alsoOver.map(o => o.clipId)).toEqual(["third"]);
    // Laid again over more of the video it keeps its picture, and says how much of the place that fills.
    const longer = place(r.timeline, 30, 50, { pictures: undefined });
    expect(longer.layers[3]!.clipIds).toEqual(["new"]);
    expect(longer.lengths).toEqual([{ mediaId: "other", lasts: 6, place: 20 }]);
    // Over less, the picture is cut there, and what is past it stays as it was.
    const shorter = place(r.timeline, 30, 33, { pictures: undefined });
    expect(on(shorter.timeline, "t_new", 30, 40).map(c => [c.timelineIn, clipEnd(c)])).toEqual([[30, 33], [33, 36]]);
    expect(shorter.lengths).toEqual([{ mediaId: "other", lasts: 6, place: 3 }]);
  });

  it("gives each picture a place, by name or in turn, and says which had none", () => {
    const own = shot().layers, two = shot([...own, { ...own[3]!, name: "chart", transform: tf({ x: 0.3 }) }]);
    const shown = (pictures: PlaceShotOptions["pictures"]) => { const r = place(sideShot(), 25, 31, { pictures }, two); return [r.layers.slice(3).map(l => r.timeline.tracks.flatMap(t => t.clips).find(c => c.id === l.clipIds[0]) as MediaClip).map(c => c.mediaId), r.noPlace]; };
    expect(shown([{ mediaId: "other" }, { mediaId: "page" }, { mediaId: "card" }])).toEqual([["other", "page"], ["card"]]);
    expect(shown([{ mediaId: "other", part: "card" }, { mediaId: "page" }])).toEqual([["other", "page"], []]);
    expect(shown([{ mediaId: "page" }, { mediaId: "other", part: "chart" }])).toEqual([["page", "other"], []]);
    expect(place(sideShot(), 25, 31, {}, shot(own.slice(0, 3))).noPlace).toEqual(["other"]);
  });

  it("leaves out a shade the stretch is too short for, and says so", () => {
    const own = shot().layers, late = shot([...own.slice(0, 3), { ...own[2]!, plays: "color", fixed: undefined, name: "Dim", color: "#000000", begins: 0.75, ends: 0.75 }, own[3]!]);
    const r = place(sideShot(), 30, 31.2, {}, late);
    expect([r.layers.map(l => l.name), r.noTime]).toEqual([["Mirrored edge", "Camera", "shade", "card"], ["Dim"]]);
    expect(place(sideShot(), 30, 34, {}, late).noTime).toEqual([]);
  });

  describe("a card of another size", () => {
    // The card kept: 850 px wide on the right, moved up from the middle until it sat 5% from the top.
    const box: ShotBox = [0.528, 0.276, 0.971, 0.67];
    const sized = (id: string, b: ShotBox) => asset(id, { kind: "graphic", duration: 10, hasAudio: false, hasAlpha: true, graphic: { source: `${id}.html`, box: b } });
    const files = [...media.filter(m => m.id !== "card"), sized("card", box), sized("same", box), sized("tall", [0.528, 0.1, 0.971, 0.846]), sized("page_long", [0.528, -0.1, 0.971, 1.1])];
    const saved = { ...shot(), layers: readShot(sideShot(), files, { from: 5, to: 15, canvas, camera: "cam", screen: "scr" }).layers.map(l => l.name === "shade" ? { ...l, fixed: true, graphicId: "gfx_shade" } : l) };
    const lay = (mediaId: string) => placeShot(sideShot(), files, saved, { from: 25, to: 35, canvas, camera: "cam", screen: "scr", drawn: { 2: { mediaId: "shade" } }, pictures: [{ mediaId }] });

    it("remembers where the card landed, and lays one of the same size on the same numbers", () => {
      expect(saved.layers[3]!.landed).toEqual([0.528, 0.05, 0.971, 0.444]);
      const r = lay("same");
      expect(on(r.timeline, r.layers[3]!.trackId, 25, 35)[0]!.transform).toMatchObject({ x: 0, y: -0.226 });
      expect(r.landed).toEqual([{ mediaId: "same", box: [0.528, 0.05, 0.971, 0.444], saved: [0.528, 0.05, 0.971, 0.444], past: [] }]);
    });

    it("keeps a taller one at the same distance from the edge the first sat by", () => {
      const r = lay("tall");
      expect(r.landed).toEqual([{ mediaId: "tall", box: [0.528, 0.05, 0.971, 0.796], saved: [0.528, 0.05, 0.971, 0.444], past: [] }]);
      expect(on(r.timeline, r.layers[3]!.trackId, 25, 35)[0]!.transform).toMatchObject({ x: 0, y: -0.05 });
    });

    it("says which side of the video a longer one runs past", () => {
      expect(lay("page_long").landed[0]!.past).toEqual(["bottom"]);
    });
  });

  it("puts a page under the corner camera and over a screen recording, wherever there is a free track", () => {
    const tl = emptyTimeline("p");
    const corner = tf({ x: 0.38, y: 0.3, scale: 0.34, cropLeft: 0.33, cropRight: 0.3 });
    tl.tracks = [makeTrack("video", "Spare", "t_spare"), { ...makeTrack("video", "Screen", "t_scr"), clips: [clip("s1", "scr", 0, 60)] },
      { ...makeTrack("video", "Page", "t_page"), clips: [clip("p1", "page", 4, 12, { sourceIn: 0, sourceOut: 8 })] }, { ...makeTrack("video", "Camera", "t_cam"), clips: [clip("c1", "cam", 0, 20, { transform: corner }), clip("c2", "cam", 20, 60)] }];
    const { layers } = readShot(tl, media, { from: 4, to: 12, canvas, camera: "cam", screen: "scr" });
    expect(layers.map(l => l.name)).toEqual(["page", "Camera"]);
    const r = place(tl, 30, 38, { pictures: [{ mediaId: "page" }], drawn: {} }, { id: "shot_page", name: "Reading a page", layers });
    expect(r.layers.map(l => l.trackId)).toEqual(["t_page", "t_cam"]);
    expect(on(r.timeline, "t_cam", 30, 38)[0]!.transform).toEqual(corner);
  });

  it("reads back as the shot that was laid", () => {
    const { timeline } = place(sideShot(), 25, 40);
    // Its card is up for the first six seconds only: it is read from where it shows.
    const back = readShot(timeline, media, { from: 25, to: 40, canvas, camera: "cam", screen: "scr" });
    expect(back.layers.map(l => [l.plays, l.copy, l.transform])).toEqual(shot().layers.map(l => [l.plays, l.copy, l.transform]));
  });

  it("says what is missing rather than laying half of it", () => {
    const tl = sideShot();
    expect(() => place(tl, 30, 40, { pictures: undefined })).toThrow(/shows a picture.*withoutVisual/);
    // Left empty on purpose, the rest of the shot is laid and the empty place is named.
    const bare = place(tl, 30, 40, { pictures: undefined, emptyPlaces: true });
    expect([bare.empty, bare.layers.map(l => l.plays)]).toEqual([["card"], ["camera", "camera", "picture"]]);
    expect(place(tl, 30, 40, { emptyPlaces: true }).empty).toEqual([]);
    expect(() => place(tl, 78, 90)).toThrow(/missing the camera at 80\.00–90\.00 s/);
    expect(() => place(tl, 30, 40, { camera: "card" })).toThrow(/doesn't play at 30–40 s/);
    expect(() => place(tl, 30, 40, { camera: undefined, screen: undefined })).toThrow(/Say which recording is the camera/);
    tl.tracks.push({ ...makeTrack("video", "Extra", "t_extra"), clips: [clip("x1", "page", 33, 36, { sourceIn: 0, sourceOut: 3 })] });
    expect(place(tl, 30, 40).alsoOver).toEqual([{ clipId: "x1", mediaId: "page", from: 33, to: 36 }]);
  });
});

describe("fitting a shot to where the presenter sits", () => {
  const was: ShotBox = [0.42, 0.2, 0.58, 0.5];
  const withFace = (layers = shot().layers) => ({ ...shot(), layers: layers.map(l => l.plays === "camera" && !l.copy ? { ...l, source: { width: 1920, height: 1080, face: was } } : l) });

  it("keeps the exact numbers for someone who sits about where they did", () => {
    const r = place(sideShot(), 30, 40, { face: [0.425, 0.205, 0.585, 0.503] }, withFace());
    expect(r.fitted).toBeUndefined();
    expect(at(on(r.timeline, "t_cam", 30, 40)[0]!, 32)).toMatchObject(aside);
  });

  it("puts a face that sits elsewhere where the shot had it, the video's edges still covered", () => {
    const here: ShotBox = [0.5, 0.25, 0.64, 0.51], which = withFace();
    const r = place(sideShot(), 30, 40, { face: here }, which);
    const camera = on(r.timeline, "t_cam", 30, 40)[0]!, pose = at(camera, 32);
    const layer = which.layers[1]!, off = faceOff({ ...layer, transform: tf(pose) as never, source: { width: 1920, height: 1080, face: here } }, { source: { width: 1920, height: 1080 }, face: here }, canvas)!;
    expect(off).toEqual({ x: 0, y: 0, size: 1 });
    const middle = (t: { x: number; scale: number }, f: ShotBox) => 0.5 + t.x + t.scale * ((f[0] + f[2]) / 2 - 0.5);
    expect(Math.abs(middle(pose, here) - middle(aside, was))).toBeLessThan(0.03);
    expect(pose.y + 0.5 - pose.scale / 2).toBeLessThanOrEqual(1e-4);
    expect(pose.y + 0.5 + pose.scale / 2).toBeGreaterThanOrEqual(1 - 1e-4);
    // The mirrored copy still meets the camera's right edge.
    const copy = at(on(r.timeline, r.layers[0]!.trackId, 30, 40)[0]!, 32);
    expect(copy.x - pose.x).toBeCloseTo(pose.scale * (0.999 + 0.18) / 1.18, 2);
    expect(r.fitted).toMatchObject({ saved: aside });
  });

  it("moves the crop, not the inset, for a corner camera", () => {
    const corner = tf({ x: 0.382, y: 0.3, scale: 0.34, cropLeft: 0.33, cropRight: 0.3 });
    const layers = [{ plays: "screen" as const, name: "Screen", transform: tf({}) }, { plays: "camera" as const, name: "Camera", transform: corner, source: { width: 1920, height: 1080, face: was } }];
    const tl = sideShot();
    const r = place(tl, 30, 40, { face: [0.52, 0.2, 0.68, 0.5] }, { id: "shot_corner", name: "Corner", layers } as never);
    const t = on(r.timeline, "t_cam", 30, 40)[0]!.transform!;
    expect([t.x, t.y, t.scale]).toEqual([0.382, 0.3, 0.34]);
    expect(t.cropLeft).toBeCloseTo(0.43, 3);
    expect(t.cropRight).toBeCloseTo(0.2, 3);
    expect(r.fitted?.cropped).toBe(true);
  });

  it("finds the usual face through short looks, and none where two people share the picture", () => {
    const look = (track: number, start: number, x: number) => ({ track, start, end: start + 5, box: [x, 0.2, x + 0.16, 0.5] });
    expect(usualFace([look(1, 0, 0.42), look(2, 10, 0.43), look(3, 20, 0.41)], 18)).toEqual([0.42, 0.2, 0.58, 0.5]);
    expect(usualFace([look(1, 0, 0.2), look(2, 0, 0.7), look(1, 10, 0.2), look(2, 10, 0.7)], 12)).toBeUndefined();
    // A face in a picture on a page the screen recording scrolls past.
    expect(usualFace([look(1, 0, 0.42)], 48)).toBeUndefined();
    expect(faceStretches(2700).map(s => s.from)).toEqual([240, 780, 1320, 1860, 2400]);
    expect(faceStretches(310).at(-1)).toEqual({ from: 240, to: 300 });
    expect(faceStretches(30)).toEqual([{ from: 0, to: 30 }]);
  });
});

describe("a page in a shot", () => {
  const corner = tf({ x: 0.332, y: 0.293, scale: 0.345, cropLeft: 0.235, cropRight: 0.235, cropBottom: 0.36, cornerRadius: 0.06, shadow: true });
  const right = { shape: "rect" as const, x: 0.833464, y: 0.5, width: 0.333073, height: 1, feather: 0, invert: false }, left = { ...right, x: 0.333464, width: 0.666927 }, open = { ...right, x: 0.5, width: 1 };
  /** The same column of the camera, made with a crop or with a mask over all of it. */
  const cropped = tf({ x: 0.3335, scale: 1.003, cropLeft: 0.3635, cropRight: 0.3035 }), covered = tf({ x: 0.3034, scale: 1.003 });
  const part = (l: number, t: number, r: number, b: number) => ({ cropLeft: l, cropTop: t, cropRight: 1 - r, cropBottom: 1 - b });
  const stack = (...tracks: Array<[string, MediaClip[]]>): Timeline => ({ ...emptyTimeline("p"), tracks: tracks.map(([id, clips]) => ({ ...makeTrack("video", id, id), clips })) });
  const read = (tl: Timeline, from: number, to: number) => readShot(tl, media, { from, to, canvas, camera: "cam", screen: "scr" });
  const saved = (tl: Timeline, from: number, to: number) => ({ id: "shot_page", name: "Page", layers: read(tl, from, to).layers });
  const lay = (tl: Timeline, which: ReturnType<typeof saved>, from: number, to: number, extra: Partial<PlaceShotOptions> = {}) => placeShot(tl, media, which, { from, to, canvas, camera: "cam", screen: "scr", ...extra });
  const area = (c: MediaClip, t = c.timelineIn) => { const x = at(c, t); return [x.cropLeft, x.cropTop, 1 - x.cropRight, 1 - x.cropBottom].map(n => Number(n.toFixed(3))); };
  const cornerVideo = () => stack(["t_scr", [clip("s1", "scr", 0, 20, { transform: tf({ scale: 1.003, ...part(0.12, 0.074, 0.932, 0.886) }) }), clip("s2", "scr", 20, 80)]], ["t_cam", [clip("c1", "cam", 0, 20, { transform: corner }), clip("c2", "cam", 20, 80)]]);
  const splitVideo = () => stack(
    ["t_cam", [clip("c1", "cam", 0, 8, { transform: cropped, mask: right }), clip("c2", "cam", 8, 30, { transform: covered, mask: right, keyframes: [{ time: -8, transform: { x: 0.3034, y: 0, scale: 1.003 }, mask: right, ease: "hold" }, { time: 12, transform: { x: 0, y: 0, scale: 1.003 }, mask: open, ease: "hold" }] }), clip("c3", "cam", 30, 80)]],
    ["t_scr", [clip("s1", "scr", 0, 20, { transform: tf({ x: -0.1665, scale: 1.003, ...part(0.31, 0.1, 0.83, 0.88) }), mask: left }), clip("s3", "scr", 30, 80)]]);

  it("keeps the place the page filled and not the part of that day's page in it", () => {
    const { layers } = read(cornerVideo(), 0, 20);
    expect(layers[0]).toMatchObject({ plays: "screen", fills: true, landed: [0, 0, 1, 1], transform: { x: 0, y: 0, scale: 1.003, cropLeft: 0, cropTop: 0 } });
    expect(layers[1]!.transform).toEqual(corner);
    // A zoom into the page is that page's too.
    const zoomed = cornerVideo();
    (zoomed.tracks[0]!.clips[0] as MediaClip).keyframes = [{ time: 4, transform: { x: 0, y: 0, scale: 1.003 }, ease }, { time: 5, transform: { x: -0.2, y: 0.1, scale: 1.8 }, ease: "linear" }];
    expect(read(zoomed, 0, 20).layers).toEqual(layers);
  });

  it("reads one split screen from a crop, a mask and a framing held in from before the cut", () => {
    const { layers } = read(splitVideo(), 0, 20);
    expect(layers.map(l => [l.name, l.keys, l.mask])).toEqual([["Camera", undefined, right], ["Screen", undefined, left]]);
    expect(layers[1]).toMatchObject({ fills: true, landed: [0, 0, 0.6669, 1], transform: { x: -0.1665, scale: 1.003, cropLeft: 0 } });
    const later = read(splitVideo(), 8, 20).layers;
    for (const k of ["x", "scale", "cropLeft", "cropRight"] as const) expect(later[0]!.transform[k]).toBeCloseTo(layers[0]!.transform[k], 3);
    expect(sameShotLook({ layers }, { layers: later })).toBe(true);
    expect(describeShot({ layers, duration: 20, canvas })).toEqual(["Camera, at 67%–100% across, 0%–100% down", "Screen, at 0%–67% across, 0%–100% down"]);
  });

  it("fills the place with the part asked for, else with what shows there, in the place's shape", () => {
    const which = saved(splitVideo(), 0, 20), tl = splitVideo();
    const asks: PageAsk[] = [];
    const r = lay(tl, which, 40, 50, { page: ask => { asks.push(ask); return [0.2, 0.3, 0.6, 0.7]; } });
    expect(asks).toEqual([expect.objectContaining({ mediaId: "scr", from: 40, to: 50, source: 45, place: [0, 0, 0.6669, 1], covers: [], shows: [0, 0, 1, 1] })]);
    const page = on(r.timeline, "t_scr", 40, 50)[0]!;
    // Two thirds of the video across: 0.4 of the page wide is 0.6 of it tall, about the middle of what was asked for.
    expect(area(page)).toEqual([0.2, 0.2, 0.6, 0.8]);
    expect(page).toMatchObject({ mask: left, transform: { x: -0.1665, scale: 1.003 } });
    expect(area(on(lay(tl, which, 40, 50).timeline, "t_scr", 40, 50)[0]!)).toEqual([0.167, 0, 0.834, 1]);
    // Laid again over what it laid, it stays as it was.
    expect(area(on(lay(r.timeline, which, 40, 50).timeline, "t_scr", 40, 50)[0]!)).toEqual([0.2, 0.2, 0.6, 0.8]);
  });

  it("keeps where a page moves to by itself, each part fitted to the place", () => {
    const tl = splitVideo(), page = tl.tracks[1]!.clips[1] as MediaClip;
    page.transform = tf({ scale: 1.003 });
    // From the whole page to its top left quarter.
    page.keyframes = [{ time: 12, transform: { x: 0, y: 0, scale: 1 }, ease }, { time: 13, transform: { x: 0.5, y: 0.5, scale: 2 }, ease: "linear" }];
    const laid = on(lay(tl, saved(splitVideo(), 0, 20), 40, 50).timeline, "t_scr", 40, 50)[0]!;
    expect(area(laid, 41)).toEqual([0.167, 0, 0.834, 1]);
    expect(area(laid, 49)).toEqual([0, 0, 0.501, 0.751]);
    expect(at(laid, 49)).toMatchObject({ x: -0.1665, scale: 1.003 });
    expect(laid.keyframes!.map(k => k.ease)).toEqual([ease, "linear"]);
  });

  /** What plays at a second of the video, bottom first. */
  const stacked = (tl: Timeline, t: number) => tl.tracks.flatMap(k => k.clips.filter(c => c.timelineIn <= t && clipEnd(c) > t && (c.kind === "color" || c.kind === "media" && c.opacity > 0)).map(c => c.kind === "color" ? c.color : (c as MediaClip).mediaId));

  it("plays a page drawn for the moment where the shot has the screen recording", () => {
    const which = saved(cornerVideo(), 0, 20), tl = cornerVideo();
    const r = lay(tl, which, 40, 48, { pictures: [{ mediaId: "page" }] });
    // Under the camera, which is framed where it is, and over the recording, which plays on as it was: nobody sees it.
    const [recording, page, camera] = r.timeline.tracks.map(t => t.clips.find(c => c.timelineIn === 40 && clipEnd(c) === 48) as MediaClip | undefined);
    expect([recording, page?.mediaId, camera?.mediaId]).toEqual([undefined, "page", "cam"]);
    expect(page).toMatchObject({ transform: { x: 0, y: 0, scale: 1.003, cropLeft: 0, cropBottom: 0 }, shot: { id: "shot_page", layer: 0 } });
    expect(camera!.transform).toEqual(corner);
    expect(r.layers.map(l => [l.name, l.plays])).toEqual([["Page", "picture"], ["Camera", "camera"]]);
    // Laid again with no other, the page stays. A new one takes its place.
    expect(lay(r.timeline, which, 40, 48).timeline.tracks.map(t => t.clips.length)).toEqual(r.timeline.tracks.map(t => t.clips.length));
    expect(stacked(lay(r.timeline, which, 40, 48, { pictures: [{ mediaId: "card" }] }).timeline, 44)).toEqual(["scr", "card", "cam"]);
    // A video with no screen recording there takes the shot too, and one with several needn't say which it is.
    const alone = stack(["t_cam", [clip("c1", "cam", 0, 80)]]);
    for (const extra of [{ screen: undefined }, {}]) expect(stacked(lay(alone, which, 40, 48, { ...extra, pictures: [{ mediaId: "page" }] }).timeline, 44)).toEqual(["page", "cam"]);
    expect(() => lay(alone, which, 40, 48)).toThrow("doesn't play at 40–48 s");
    // A shot with a picture of its own has no page to give up.
    expect([drawnPageAt(which), drawnPageAt(shot())]).toEqual([0, undefined]);
  });

  it("puts a page in the recording's place over it wherever the recording is, and the camera over both", () => {
    const which = saved(cornerVideo(), 0, 20);
    // Over the camera, the recording hid the page and the corner camera both (2026-12-15).
    const over = stack(["t_cam", [clip("c1", "cam", 0, 80)]], ["t_scr", [clip("s1", "scr", 0, 80)]]);
    const r = lay(over, which, 40, 48, { pictures: [{ mediaId: "page" }] });
    expect(stacked(r.timeline, 44)).toEqual(["cam", "scr", "page", "cam"]);
    expect(r.timeline.tracks.at(-1)!.clips[0]).toMatchObject({ mediaId: "cam", volume: 0, transform: corner });
    expect(stacked(lay(r.timeline, which, 40, 48).timeline, 44)).toEqual(["cam", "scr", "page", "cam"]);
    // A page smaller than the video leaves its margins as the shot has them: the recording is in the same place, under it.
    const card = { ...which, layers: which.layers.map(l => l.plays === "screen" ? { ...l, landed: [0.05, 0.05, 0.95, 0.95] as ShotBox, transform: { ...l.transform, scale: 0.9 } } : l) };
    const small = lay(cornerVideo(), card, 40, 48, { pictures: [{ mediaId: "page" }] });
    expect(stacked(small.timeline, 44)).toEqual(["scr", "page", "cam"]);
    expect(on(small.timeline, "t_scr", 40, 48)[0]!.transform).toMatchObject({ x: 0, y: 0, scale: 0.9 });
    expect(small.layers.map(l => l.name)).toEqual(["Screen", "Page", "Camera"]);
    // Beside the camera, the two hide the recording between them where it is under both.
    const split = saved(splitVideo(), 0, 20), under = () => stack(["t_scr", [clip("s1", "scr", 0, 80)]], ["t_cam", [clip("c1", "cam", 0, 80)]]);
    const beside = lay(under(), split, 40, 48, { pictures: [{ mediaId: "page" }] });
    expect([beside.timeline.tracks.find(t => t.id === "t_scr")!.clips, beside.layers.map(l => l.name)]).toEqual([under().tracks[0]!.clips, ["Camera", "Page"]]);
    const above = lay(splitVideo(), split, 40, 48, { pictures: [{ mediaId: "page" }] });
    expect(on(above.timeline, "t_scr", 40, 48)[0]).toMatchObject({ mask: left, transform: { x: -0.1665, scale: 1.003 } });
  });

  it("shows the recording in its own turn, and again when it is the page asked for", () => {
    const which = saved(cornerVideo(), 0, 20), pages = (r: ReturnType<typeof lay>) => r.timeline.tracks.flatMap(t => t.clips).filter(c => c.kind === "media" && c.mediaId === "page").map(c => [c.timelineIn, clipEnd(c)]);
    // Cut at both ends of the stretch, its own id laid it again from its first second, with its sound (2026-12-15).
    const cut = stack(["t_scr", [clip("s0", "scr", 0, 40), clip("s1", "scr", 140, 150, { timelineIn: 40 }), clip("s2", "scr", 200, 230, { timelineIn: 50 })]], ["t_cam", [clip("c1", "cam", 0, 80)]]);
    const own = lay(cut, which, 40, 50, { pictures: [{ mediaId: "scr" }] });
    expect(own.timeline.tracks.map(t => t.clips.length)).toEqual([3, 3]);
    expect([on(own.timeline, "t_scr", 40, 50)[0]!.sourceIn, own.noPlace, own.lengths]).toEqual([140, [], []]);
    // The recording for the first half and a drawn page for the second.
    const turns = lay(cornerVideo(), which, 40, 50, { pictures: [{ mediaId: "scr", from: 40, to: 45 }, { mediaId: "page", from: 45 }] });
    expect([pages(turns), stacked(turns.timeline, 42), stacked(turns.timeline, 47)]).toEqual([[[45, 50]], ["scr", "cam"], ["scr", "page", "cam"]]);
    expect(on(turns.timeline, "t_scr", 40, 50)[0]!.shot).toMatchObject({ recording: true });
    // Back to the recording: the page goes.
    const back = lay(lay(cornerVideo(), which, 40, 48, { pictures: [{ mediaId: "page" }] }).timeline, which, 40, 48, { pictures: [{ mediaId: "scr" }] });
    expect([pages(back), stacked(back.timeline, 44)]).toEqual([[], ["scr", "cam"]]);
  });

  it("lays the recording again from the moment a page before it ends, wherever that falls between frames", () => {
    const which = saved(cornerVideo(), 0, 20);
    // Settled on whole frames, the page ran a hair into the next stretch and was taken for that one's own (2026-12-15).
    for (let n = 0; n < 40; n++) {
      const edge = Math.round((46 + n / 40) * 1000) / 1000, first = lay(cornerVideo(), which, 40, edge, { pictures: [{ mediaId: "page" }] }), then = lay(first.timeline, which, edge, 55);
      expect([edge, stacked(then.timeline, 44), stacked(then.timeline, 50)]).toEqual([edge, ["scr", "page", "cam"], ["scr", "cam"]]);
      // And the other way round: the recording up to where a page after it begins.
      const last = lay(cornerVideo(), which, edge, 55, { pictures: [{ mediaId: "page" }] });
      expect(stacked(lay(last.timeline, which, 40, edge).timeline, 44)).toEqual(["scr", "cam"]);
    }
  });

  it("asks for the recording in its own turn where it doesn't play, rather than laying it from its first second", () => {
    const which = saved(cornerVideo(), 0, 20), alone = stack(["t_scr", [clip("s1", "scr", 0, 30)]], ["t_cam", [clip("c1", "cam", 0, 80)]]);
    for (const pictures of [[{ mediaId: "scr" }], [{ mediaId: "page", to: 45 }, { mediaId: "scr" }]]) expect(() => lay(alone, which, 40, 50, { pictures })).toThrow(/screen .*(doesn't play|at 45\.00–50\.00 s: that recording doesn't play there)/);
    // Where nothing says when it is up, it is said.
    expect(lay(cornerVideo(), which, 40, 50, { pictures: [{ mediaId: "page" }, { mediaId: "scr" }] }).shared).toEqual([{ mediaId: "scr", from: 45 }]);
  });

  it("puts a page over a picture the video already has under the camera", () => {
    const which = saved(cornerVideo(), 0, 20), there = (id: string, from: number, to: number) => clip(id, "card", from, to, { sourceIn: 0, sourceOut: to - from, volume: 0 });
    const tl = stack(["t_scr", [clip("s1", "scr", 0, 80)]], ["t_low", []], ["t_other", [there("o1", 44, 54)]], ["t_cam", [clip("c1", "cam", 0, 80)]]);
    expect(stacked(lay(tl, which, 40, 48, { pictures: [{ mediaId: "page" }] }).timeline, 46)).toEqual(["scr", "card", "page", "cam"]);
    // Two in turn share a track over it, so laid again with none both stay.
    const turns = lay(tl, which, 40, 48, { pictures: [{ mediaId: "page", to: 43 }, { mediaId: "page", from: 43 }] });
    expect(new Set(turns.timeline.tracks.flatMap(t => t.clips.some(c => c.kind === "media" && c.mediaId === "page") ? [t.id] : [])).size).toBe(1);
    expect(stacked(lay(turns.timeline, which, 40, 48).timeline, 46)).toEqual(["scr", "card", "page", "cam"]);
    // A shot of the page alone goes over the whole camera.
    const alone = { ...which, layers: which.layers.slice(0, 1) };
    expect(stacked(lay(stack(["t_scr", [clip("s1", "scr", 0, 80)]], ["t_cam", [clip("c1", "cam", 0, 80)]]), alone, 40, 48, { pictures: [{ mediaId: "page" }] }).timeline, 44)).toEqual(["scr", "cam", "page"]);
  });

  it("frames the recording under a page that doesn't hide it: one that slides in, or that it shows through", () => {
    const sliding = cornerVideo(), first = sliding.tracks[0]!.clips[0] as MediaClip;
    first.keyframes = [{ time: 0, transform: { x: 1, y: 0, scale: 1.003 }, ease: "linear" }, { time: 0.5, transform: { x: 0, y: 0, scale: 1.003 }, ease: "linear" }];
    const slid = lay(cornerVideo(), saved(sliding, 0, 20), 40, 48, { pictures: [{ mediaId: "page" }] });
    // Left as it was, the whole recording showed where the page hadn't come in yet.
    for (const id of ["scr", "page"]) expect(at(slid.timeline.tracks.flatMap(t => t.clips).find((c): c is MediaClip => c.kind === "media" && c.mediaId === id && c.timelineIn === 40)!, 40).x).toBe(1);
    const clear = lay(cornerVideo(), saved(cornerVideo(), 0, 20), 40, 48, { pictures: [{ mediaId: "card" }] });
    expect(on(clear.timeline, "t_scr", 40, 48)[0]!.shot).toMatchObject({ recording: true });
    // A recording put over the page since goes back under it.
    const which = saved(cornerVideo(), 0, 20), alone = lay(stack(["t_cam", [clip("c1", "cam", 0, 80)]]), which, 40, 48, { screen: undefined, pictures: [{ mediaId: "page" }] }).timeline;
    const later = { ...alone, tracks: [...alone.tracks, { ...makeTrack("video", "Screen", "t_scr"), clips: [clip("s1", "scr", 0, 80)] }] };
    expect(stacked(lay(later, which, 40, 48).timeline, 44)).toEqual(["cam", "scr", "page", "cam"]);
  });

  it("moves a page as the shot has its place moving, where the recording doesn't play", () => {
    const whole = { x: 0, y: 0, scale: 1.003 }, away = { x: -0.2, y: 0, scale: 0.55 }, screen = (id: string, from: number, to: number, extra = {}) => clip(id, "scr", from, to, { transform: tf(whole), ...extra });
    const tl = stack(["t_cam", [clip("c1", "cam", 0, 80)]], ["t_scr", [screen("s0", 0, 5), screen("s1", 5, 15, { keyframes: [{ time: 0, transform: whole, ease }, { time: 0.75, transform: away, ease: "linear" }, { time: 9.25, transform: away, ease }, { time: 10, transform: whole, ease: "linear" }] }), screen("s2", 15, 80)]]);
    const r = lay(stack(["t_cam", [clip("c1", "cam", 0, 80)]]), saved(tl, 5, 15), 40, 48, { screen: undefined, pictures: [{ mediaId: "page" }] });
    const page = r.timeline.tracks.at(-1)!.clips[0] as MediaClip;
    expect([page.mediaId, at(page, 40).scale, at(page, 44).scale, at(page, 48).scale]).toEqual(["page", 1.003, 0.55, 1.003]);
  });

  it("takes a page as a card over the camera eased aside, whatever the recording under it", () => {
    const source = { width: 1920, height: 1080 };
    const which = { id: "shot_page", name: "Page", layers: [
      { plays: "camera" as const, name: "Mirrored edge", copy: true, source, transform: tf({ x: 0.999, y: 0.09, scale: 1.18, flipX: true }) },
      { plays: "camera" as const, name: "Camera", source, transform: tf(aside) },
      { plays: "screen" as const, name: "Screen", fills: true, landed: [0.55, 0.1, 0.95, 0.5] as ShotBox, source, transform: tf({ x: 0.25, y: -0.2, scale: 0.4 }) },
    ] };
    const tl = () => stack(["t_scr", [clip("s1", "scr", 0, 80)]], ["t_cam", [clip("c1", "cam", 0, 80)]]);
    const r = lay(tl(), which, 40, 48, { pictures: [{ mediaId: "page" }] });
    expect(stacked(r.timeline, 44)).toEqual(["scr", "cam", "cam", "page"]);
    expect(r.timeline.tracks.find(t => t.id === "t_scr")!.clips).toEqual(tl().tracks[0]!.clips);
    expect(stacked(lay(tl(), which, 40, 48, { withoutPictures: true, drawsPage: true }).timeline, 44)).toEqual(["scr", "cam", "cam"]);
    // The recording itself still has to be over the camera to be that card.
    expect(() => lay(tl(), which, 40, 48)).toThrow("the other way round");
  });

  it("reads a page back as the place it was laid in, the recording's", () => {
    const rounded = cornerVideo();
    rounded.tracks[0]!.clips[0] = clip("s1", "scr", 0, 20, { transform: tf({ scale: 0.9, cornerRadius: 0.03 }) });
    for (const which of [saved(cornerVideo(), 0, 20), saved(splitVideo(), 0, 20), saved(rounded, 0, 20)]) {
      const laid = lay(cornerVideo(), which, 40, 48, { pictures: [{ mediaId: "page" }] }).timeline, standsFor = (mark: { id: string; layer: number }) => mark.id === which.id ? which.layers[mark.layer] : undefined;
      const again = readShot(laid, media, { from: 40, to: 48, canvas, camera: "cam", screen: "scr", standsFor });
      // Offered as it was laid, it is the shot they have, not one that never takes the recording again (2026-12-15).
      expect(again.layers.map(l => l.plays)).toEqual(which.layers.map(l => l.plays));
      expect([sameShotLook(which, again), renewShot(which, again).layers.map(l => l.landed)]).toEqual([true, which.layers.map(l => l.landed)]);
      // Drawn again, the page is another picture in the same look.
      const redrawn = lay(laid, which, 40, 48, { pictures: [{ mediaId: "other" }] }).timeline;
      expect([showsLook(laid, lookOf(again)), showsLook(redrawn, lookOf(again))]).toEqual([true, true]);
    }
    // Moved since, its new place is the shot's.
    const which = saved(rounded, 0, 20), laid = lay(stack(["t_cam", [clip("c1", "cam", 0, 80)]]), which, 40, 48, { screen: undefined, pictures: [{ mediaId: "page" }] }).timeline;
    const page = laid.tracks.flatMap(t => t.clips).find((c): c is MediaClip => c.kind === "media" && c.mediaId === "page")!;
    page.transform = { ...page.transform!, scale: 0.8 };
    const moved = readShot(laid, media, { from: 40, to: 48, canvas, camera: "cam", standsFor: mark => which.layers[mark.layer] });
    expect([sameShotLook(which, moved), renewShot(which, moved).layers[0]]).toEqual([false, expect.objectContaining({ plays: "screen", name: "Screen", fills: true, landed: [0.1, 0.1, 0.9, 0.9] })]);
  });

  it("doesn't take the recording laid again over the camera for a page", () => {
    // The page as a card over the whole camera, in a video that has the recording underneath.
    const which = { id: "shot_page", name: "Page", layers: [
      { plays: "camera" as const, name: "Camera", source: { width: 1920, height: 1080 }, transform: tf({ scale: 1.003 }) },
      { plays: "screen" as const, name: "Screen", fills: true, landed: [0.55, 0.1, 0.95, 0.5] as ShotBox, source: { width: 1920, height: 1080 }, transform: tf({ x: 0.25, y: -0.2, scale: 0.4 }) },
    ] };
    const tl = stack(["t_scr", [clip("s1", "scr", 0, 80)]], ["t_cam", [clip("c1", "cam", 0, 80)]]), copies = (r: ReturnType<typeof lay>) => r.timeline.tracks.flatMap(t => t.clips).filter(c => c.kind === "media" && c.mediaId === "scr" && !!c.shot).map(c => [c.timelineIn, clipEnd(c)]);
    const first = lay(tl, which, 40, 50);
    expect([stacked(first.timeline, 45), copies(first)]).toEqual([["scr", "cam", "scr"], [[40, 50]]]);
    // Laid again over a longer stretch, it covers all of it.
    expect(copies(lay(first.timeline, which, 38, 54))).toEqual([[38, 54]]);
    // A page takes that copy's place over the camera, and the recording comes back when it is asked for.
    const paged = lay(first.timeline, which, 40, 48, { pictures: [{ mediaId: "page" }] });
    expect([stacked(paged.timeline, 45), copies(paged)]).toEqual([["scr", "cam", "page"], [[48, 50]]]);
    expect(stacked(lay(paged.timeline, which, 40, 48, { pictures: [{ mediaId: "scr" }] }).timeline, 45)).toEqual(["scr", "cam", "scr"]);
  });

  it("stacks what is under the camera in the shot's order, laid once or again", () => {
    const flat = (name: string, color: string) => ({ plays: "color" as const, name, color, transform: tf({}) });
    const which = saved(cornerVideo(), 0, 20), backed = { ...which, layers: [flat("Bottom", "#000001"), flat("Top", "#000002"), ...which.layers.map(l => l.plays === "screen" ? { ...l, landed: [0.05, 0.05, 0.95, 0.95] as ShotBox, transform: { ...l.transform, scale: 0.9 } } : l)] };
    expect(stacked(lay(cornerVideo(), backed, 40, 48).timeline, 44)).toEqual(["#000001", "#000002", "scr", "cam"]);
    const alone = stack(["t_cam", [clip("c1", "cam", 0, 80)]]), paged = ["#000001", "#000002", "page", "cam"];
    const once = lay(alone, backed, 40, 48, { screen: undefined, pictures: [{ mediaId: "page" }] });
    expect(stacked(once.timeline, 44)).toEqual(paged);
    // The page stays where it is, and the backdrops come back under it.
    expect(stacked(lay(once.timeline, backed, 40, 48, { screen: undefined }).timeline, 44)).toEqual(paged);
    expect(stacked(lay(cornerVideo(), backed, 40, 48, { pictures: [{ mediaId: "page" }] }).timeline, 44)).toEqual(["#000001", "#000002", "scr", "page", "cam"]);
  });

  it("shows the part asked for of a page drawn in another shape, and keeps it when the shot is laid again", () => {
    const which = saved(splitVideo(), 0, 20), asks: PageAsk[] = [], alone = stack(["t_cam", [clip("c1", "cam", 0, 80)]]);
    const page = (r: ReturnType<typeof lay>) => on(r.timeline, r.layers.find(l => l.name === "Page")!.trackId, 40, 48)[0]!;
    const r = lay(alone, which, 40, 48, { pictures: [{ mediaId: "page" }], page: ask => { asks.push(ask); return [0, 0.1, 0.6, 1]; } });
    expect(asks).toEqual([{ mediaId: "page", of: "page", from: 40, to: 48, source: 4, place: [0, 0, 0.6669, 1], covers: [], shows: [0, 0, 1, 1], across: expect.closeTo(0.6669, 4) }]);
    expect(area(page(r))).toEqual([0, 0.1, 0.6, 1]);
    expect(page(r)).toMatchObject({ mask: left, transform: { x: -0.1665, scale: 1.003 } });
    expect(area(page(lay(r.timeline, which, 40, 48)))).toEqual([0, 0.1, 0.6, 1]);
    // A recording it hides is asked about as that: what was asked for is a part of the page.
    asks.length = 0;
    lay(splitVideo(), which, 40, 48, { pictures: [{ mediaId: "page" }], page: ask => { asks.push(ask); return ask.shows; } });
    expect(asks.map(a => [a.mediaId, a.of, a.covered])).toEqual([["scr", "recording", true], ["page", "page", undefined]]);
  });

  it("names the camera over the page, in the page's place", () => {
    let covers: ShotBox[] = [];
    lay(cornerVideo(), saved(cornerVideo(), 0, 20), 40, 50, { page: ask => { covers = ask.covers; return ask.shows; } });
    expect(covers[0]!.map(n => Number(n.toFixed(2)))).toEqual([0.69, 0.62, 0.97, 0.97]);
  });

  it("lays the camera again over the page, silent, where the video has it underneath", () => {
    const which = saved(cornerVideo(), 0, 20), tl = stack(["t_cam", [clip("c1", "cam", 0, 80)]], ["t_scr", [clip("s1", "scr", 0, 80)]]);
    const r = lay(tl, which, 40, 50);
    expect(r.timeline.tracks.map(t => t.clips.length)).toEqual([1, 3, 1]);
    const inset = r.timeline.tracks[2]!.clips[0] as MediaClip;
    expect(inset).toMatchObject({ mediaId: "cam", timelineIn: 40, sourceIn: 40, sourceOut: 50, volume: 0, transform: corner, shot: { id: "shot_page", layer: 1 } });
    expect(r.timeline.tracks[0]!.clips).toEqual(tl.tracks[0]!.clips);
    expect(r.layers.map(l => [l.name, l.clipIds.length])).toEqual([["Screen", 1], ["Camera", 1]]);
    // Laid again, it takes the first one's place.
    expect(lay(r.timeline, which, 40, 50).timeline.tracks.map(t => t.clips.length)).toEqual([1, 3, 1]);
    // An inset already there is the camera to frame.
    const own = stack(["t_cam", [clip("c1", "cam", 0, 80)]], ["t_scr", [clip("s1", "scr", 0, 80)]], ["t_inset", [clip("i1", "cam", 40, 50, { volume: 0 })]]);
    expect(lay(own, which, 40, 50).layers[1]).toMatchObject({ trackId: "t_inset", clipIds: ["i1"] });
  });

  it("lays a split screen whichever recording is on top", () => {
    const which = saved(splitVideo(), 0, 20), tl = stack(["t_scr", [clip("s1", "scr", 0, 80)]], ["t_cam", [clip("c1", "cam", 0, 80)]]);
    const r = lay(tl, which, 40, 50);
    expect(r.layers.map(l => l.trackId)).toEqual(["t_cam", "t_scr"]);
    expect(on(r.timeline, "t_cam", 40, 50)[0]!.mask).toEqual(right);
  });

  it("keeps a column filled when the presenter sits elsewhere", () => {
    const which = saved(splitVideo(), 0, 20), was: ShotBox = [0.45, 0.2, 0.61, 0.5];
    which.layers = which.layers.map(l => l.plays === "camera" ? { ...l, source: { width: 1920, height: 1080, face: was } } : l);
    const camera = on(lay(splitVideo(), which, 40, 50, { face: [0.2, 0.2, 0.36, 0.5] }).timeline, "t_cam", 40, 50)[0]!;
    expect(area(camera)).toEqual([0.113, 0, 0.447, 1]);
    expect(camera.transform).toMatchObject({ x: 0.3335, scale: 1.003 });
  });

  it("fills a cropped picture's place with the next one, whatever its shape", () => {
    const files = [...media, asset("photo", { kind: "image", hasAudio: false }), asset("tall", { kind: "image", hasAudio: false, width: 1000, height: 1500 })];
    const tl = splitVideo();
    tl.tracks[1]!.clips = [clip("p1", "photo", 0, 20, { transform: tf({ x: -0.1665, scale: 1.003, ...part(0.3, 0, 0.9667, 1) }), mask: left })];
    const layers = readShot(tl, files, { from: 0, to: 20, canvas, camera: "cam", screen: "scr" }).layers;
    expect(layers[1]).toMatchObject({ plays: "picture", fills: true, landed: [0, 0, 0.6669, 1] });
    const r = placeShot(splitVideo(), files, { id: "shot_photo", name: "Photo", layers }, { from: 40, to: 50, canvas, camera: "cam", screen: "scr", pictures: [{ mediaId: "tall" }] });
    // All of its width, and as much of its height as the place takes.
    expect(area(on(r.timeline, r.layers[1]!.trackId, 40, 50)[0]!)).toEqual([0, 0.219, 1, 0.781]);
  });

  it("is the same look with another part of the page in it", () => {
    const tl = cornerVideo(), r = read(tl, 0, 20), look = lookOf(r);
    expect(look).toEqual([{ mediaId: "scr", pose: {} }, { mediaId: "cam", pose: expect.objectContaining({ x: 0.332, scale: 0.345 }) }]);
    (tl.tracks[0]!.clips[0] as MediaClip).transform = tf({ x: 0.2, scale: 2 });
    expect(showsLook(tl, look)).toBe(true);
    expect(sameShotLook(r, read(tl, 0, 20))).toBe(true);
    (tl.tracks[1]!.clips[0] as MediaClip).transform = tf({ ...corner, x: -0.332 });
    expect(showsLook(tl, look)).toBe(false);
  });
});

describe("telling looks apart", () => {
  const box: ShotBox = [0.528, 0.276, 0.971, 0.67];
  const files = media.map(m => m.id === "card" ? { ...m, graphic: { source: "card.html", box } } : m.id === "other" ? { ...m, duration: 10, graphic: { source: "other.html", box: [0.528, 0.1, 0.971, 0.846] as ShotBox } } : m);
  const read = (tl: Timeline, from: number, to: number) => readShot(tl, files, { from, to, canvas, camera: "cam", screen: "scr" });
  const named = (layers: ReturnType<typeof read>["layers"], fields?: Record<string, string>) => layers.map(l => l.name === "shade" || l.name === "Soft dark edge" ? { ...l, name: "shade", fixed: true, graphicId: "gfx_shade" } : l.plays === "picture" ? { ...l, name: "card", fields } : l);
  const saved = { ...shot(), layers: named(read(sideShot(), 5, 15).layers, { side: "right", hold: "" }) };
  // Laid over a hard cut to another layout, with a taller card and its hold set for that cut.
  const laid = (extra: Partial<PlaceShotOptions> = {}, which = saved) => placeShot(sideShot(), files, which, { from: 25, to: 35, canvas, camera: "cam", screen: "scr", drawn: { 2: { mediaId: "shade" } }, pictures: [{ mediaId: "other" }], moveIn: false, moveOut: false, ...extra }).timeline;

  it("knows a saved shot where it was laid, whatever the card's height and though it was cut in", () => {
    const here = { layers: named(read(laid(), 25, 35).layers, { side: "right", hold: "1" }) };
    expect(here.layers[1]!.keys ?? []).toHaveLength(0);
    expect(sameShotLook(saved, here)).toBe(true);
    expect(sameShotLook(saved, { layers: named(here.layers, { side: "left" }) })).toBe(false);
  });

  it("gives a corrected shot its new framing and keeps the moves that place left out", () => {
    const tl = laid(), cam = on(tl, "t_cam", 26, 34)[0]!;
    cam.transform = tf({ x: -0.22, y: 0.09, scale: 1.18 });
    on(tl, "t_under", 26, 34)[0]!.transform = tf({ x: 0.959, y: 0.09, scale: 1.18, flipX: true });
    const here = { layers: named(read(tl, 25, 35).layers, { side: "right", hold: "1" }) };
    expect(sameShotLook(saved, here)).toBe(false);
    const now = renewShot(saved, here).layers;
    expect(now[1]!.transform).toMatchObject({ x: -0.22, y: 0.09, scale: 1.18 });
    // The video's own framing stays where the move starts; the rest of it settles on the new one.
    expect(now[1]!.keys!.map(k => [k.from, k.time, k.transform!.x])).toEqual([["start", 0, 0], ["start", 0.75, -0.22], ["end", 0.75, -0.22], ["end", 0, 0]]);
    expect(now[3]!.fields).toEqual({ side: "right", hold: "" });
  });

  it("sees whether the video still has a look", () => {
    const r = read(sideShot(), 5, 15), look = lookOf({ ...r, layers: named(r.layers) });
    expect(look.map(l => l.mediaId)).toEqual(["cam", undefined]);
    expect(showsLook(sideShot(), look)).toBe(true);
    // Another card in the same place is the same look; the camera put back, or the card moved, isn't.
    const other = sideShot(), card = other.tracks.at(-1)!.clips[0] as MediaClip;
    card.mediaId = "other";
    expect(showsLook(other, look)).toBe(true);
    card.transform = tf({ y: 0 });
    expect(showsLook(other, look)).toBe(false);
    const undone = sideShot(), cam = undone.tracks.find(t => t.id === "t_cam")!.clips[1] as MediaClip;
    delete cam.keyframes;
    expect(showsLook(undone, look)).toBe(false);
  });

  it("sees a look read partway through a slow push", () => {
    const pushing = (over: object = {}) => { const tl = sideShot(), cam = tl.tracks.find(t => t.id === "t_cam")!.clips[1] as MediaClip;
      cam.keyframes = [{ time: 0, transform: { x: -0.18, y: 0.09, scale: 1.1 }, ease }, { time: 10, transform: { x: -0.2, y: 0.09, scale: 1.3, ...over }, ease }]; return tl; };
    const look = [{ mediaId: "cam", pose: { x: -0.187, y: 0.09, scale: 1.17 } }];
    expect(showsLook(pushing(), look)).toBe(true);
    // Another push isn't it: it goes through that size somewhere else.
    expect(showsLook(pushing({ x: 0.1 }), look)).toBe(false);
    expect(showsLook(pushing({ scale: 1.15 }), look)).toBe(false);
  });
});
