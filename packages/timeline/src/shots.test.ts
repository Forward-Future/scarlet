import { describe, expect, it } from "vitest";
import { emptyTimeline, makeMediaClip, makeTrack } from "./builders.js";
import type { MediaAsset } from "./mediaSchema.js";
import { describeShot, faceOff, faceStretches, lookOf, placeShot, readShot, renewShot, sameLook, SavedShot, showsLook, usualFace, type PlaceShotOptions, type ShotBox } from "./shots.js";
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
    const camera = on(place(sideShot(), 30, 31).timeline, "t_cam", 30, 31)[0]!;
    expect(camera.keyframes!.map(k => Number(k.time.toFixed(2)))).toEqual([0, 0.5, 0.5, 1]);
  });

  it("shows several pictures in turn, and says when one is shorter than its place", () => {
    const r = place(sideShot(), 25, 40, { pictures: [{ mediaId: "card" }, { mediaId: "other", from: 34 }] });
    expect(on(r.timeline, r.layers[3]!.trackId, 25, 40).map(c => [c.mediaId, c.timelineIn, clipEnd(c)])).toEqual([["card", 25, 34], ["other", 34, 40]]);
    expect(r.lengths).toEqual([{ mediaId: "card", lasts: 10, place: 9 }]);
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
      expect(r.landed).toEqual([{ mediaId: "same", box: [0.528, 0.05, 0.971, 0.444], past: [] }]);
    });

    it("keeps a taller one at the same distance from the edge the first sat by", () => {
      const r = lay("tall");
      expect(r.landed).toEqual([{ mediaId: "tall", box: [0.528, 0.05, 0.971, 0.796], past: [] }]);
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
    expect(() => place(tl, 30, 40, { pictures: undefined })).toThrow(/shows a picture/);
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
    expect(faceStretches(800)).toHaveLength(8);
    expect(faceStretches(30)).toEqual([{ from: 0, to: 30 }]);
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
    expect(sameLook(saved, here)).toBe(true);
    expect(sameLook(saved, { layers: named(here.layers, { side: "left" }) })).toBe(false);
  });

  it("gives a corrected shot its new framing and keeps the moves that place left out", () => {
    const tl = laid(), cam = on(tl, "t_cam", 26, 34)[0]!;
    cam.transform = tf({ x: -0.22, y: 0.09, scale: 1.18 });
    on(tl, "t_under", 26, 34)[0]!.transform = tf({ x: 0.959, y: 0.09, scale: 1.18, flipX: true });
    const here = { layers: named(read(tl, 25, 35).layers, { side: "right", hold: "1" }) };
    expect(sameLook(saved, here)).toBe(false);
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
});
