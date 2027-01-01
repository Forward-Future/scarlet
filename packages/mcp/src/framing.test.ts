import { describe, expect, it } from "vitest";
import { applyOps, clipEnd, createProject, emptyTimeline, makeMediaClip, makeTrack, sourceAt, Transform, type MediaAsset, type MediaClip, type Timeline } from "@scarlet/timeline";
import { boxInCorner, coverOnText, frameInRegionShown, frameShown, framingOps, maskRectAt, pictureBox, placeFrame, type Box, type Framing } from "./framing.js";
import { framingReport, moveSize } from "./framing-report.js";
import { clip, demo, inset } from "./framing.testkit.js";

const canvas = { width: 1920, height: 1080 };
const source = { width: 3840, height: 2160 };
const media: MediaAsset[] = [
  { id: "screen", kind: "video", name: "screen", path: "screen.mp4", ...source },
  { id: "camera", kind: "video", name: "camera", path: "camera.mp4", ...source },
  { id: "title", kind: "graphic", name: "title", path: "title.mov", width: 1920, height: 1080, hasAlpha: true },
];
const contains = (outer: Box, inner: Box, slack = 1e-3) =>
  outer[0] <= inner[0] + slack && outer[1] <= inner[1] + slack && outer[2] >= inner[2] - slack && outer[3] >= inner[3] - slack;
const close = (a: Box, b: Box, slack = 2e-3) => a.every((n, i) => Math.abs(n - b[i]!) <= slack);
/** The area of the screen recording on the canvas at a timeline second. */
function shownAt(tl: Timeline, time: number) {
  const playing = tl.tracks[0]!.clips.find(c => c.timelineIn <= time && time < clipEnd(c)) as MediaClip;
  return frameShown(playing, time - playing.timelineIn, source, canvas);
}

describe("placeFrame", () => {
  it("fills the canvas around a tall area instead of leaving bars beside it", () => {
    // The pane a pass cropped to, 0.83:1, which played with background on both sides.
    const pane: Box = [0.355, 0.096, 0.73, 0.9];
    const { frame, hidden, beyondWithin } = placeFrame(pane, undefined, [], 1);
    expect(contains(frame, pane)).toBe(true);
    expect(frame[2] - frame[0]).toBeCloseTo(frame[3] - frame[1], 3);
    expect(frame[3] - frame[1]).toBeCloseTo(0.804, 3);
    expect(contains([0, 0, 1, 1], frame)).toBe(true);
    expect(hidden).toBe(0);
    expect(beyondWithin).toBeUndefined();
  });

  it("keeps the area clear of a picture laid over the canvas", () => {
    const corner = pictureBox({ transform: inset }, 0, source, canvas);
    const chart: Box = [0.3, 0.2, 0.7, 0.8];
    const { frame, hidden } = placeFrame(chart, undefined, [corner], 1);
    expect(hidden).toBe(0);
    // Where the inset sits in the source picture at this frame: none of the chart is under it.
    const fw = frame[2] - frame[0], fh = frame[3] - frame[1];
    const under: Box = [frame[0] + corner[0] * fw, frame[1] + corner[1] * fh, frame[0] + corner[2] * fw, frame[1] + corner[3] * fh];
    expect(under[0] >= chart[2] - 1e-3 || under[1] >= chart[3] - 1e-3).toBe(true);
    expect(contains(frame, chart)).toBe(true);
  });

  it("uses an area of the frame's own shape as the crop, and says how much of it a cover hides", () => {
    const corner = pictureBox({ transform: inset }, 0, source, canvas);
    const viewport: Box = [0.32, 0.24, 0.78, 0.7];
    const given = placeFrame(viewport, [0.118, 0.106, 0.802, 0.945], [corner], 1);
    expect(close(given.frame, viewport)).toBe(true);
    expect(given.hidden).toBeCloseTo((corner[2] - corner[0]) * (corner[3] - corner[1]), 3);
    expect(given.beyondWithin).toBeUndefined();
    // The text column alone, for the same height, sits beside the inset instead.
    const column = placeFrame([0.34, 0.24, 0.67, 0.7], undefined, [corner], 1);
    expect(column.hidden).toBe(0);
    expect((0.67 - column.frame[0]) / (column.frame[2] - column.frame[0])).toBeLessThanOrEqual(corner[0] + 1e-3);
  });

  it("stays inside the area it may show, and says how far past it a frame had to reach", () => {
    const window: Box = [0.3, 0.05, 0.9, 0.95];
    const inside = placeFrame([0.32, 0.1, 0.6, 0.5], window, [], 1);
    expect(contains(window, inside.frame)).toBe(true);
    expect(inside.beyondWithin).toBeUndefined();
    // A window taller than the canvas's shape can't hold a frame of its full height.
    const tall = placeFrame([0.36, 0.1, 0.72, 0.9], [0.355, 0.096, 0.73, 0.9], [], 1);
    expect(contains(tall.frame, [0.36, 0.1, 0.72, 0.9])).toBe(true);
    expect(tall.beyondWithin!.left).toBeGreaterThan(0.2);
    expect(tall.beyondWithin!.right).toBeGreaterThan(0.2);
    expect(tall.beyondWithin!.top).toBeUndefined();
    // Staying inside the window instead shows its full width and a little over half of the area asked for.
    expect(contains([0.355, 0.096, 0.73, 0.9], tall.insideWithin!.frame)).toBe(true);
    expect(tall.insideWithin!.frame[2] - tall.insideWithin!.frame[0]).toBeCloseTo(0.375, 3);
    expect(tall.insideWithin!.hidden).toBeCloseTo(1 - 0.375 / 0.8, 2);
  });

  it("clears a cover without leaving the area it may show, and hides the least where it can't do both", () => {
    // Beside this inset the column's frame would end at 83.3%, past a page that ends at 80.6%: above it, all of it fits.
    const page: Box = [0.118, 0.105, 0.806, 0.945], wide: Box = [0.689, 0.62, 0.975, 0.965];
    const above = placeFrame([0.275, 0.195, 0.66, 0.56], page, [wide], 1);
    expect(above.beyondWithin).toBeUndefined();
    expect(contains(page, above.frame)).toBe(true);
    expect(above.hidden).toBe(0);
    // A taller column fits the page only partly under the inset: it is held inside, and the share hidden is said.
    const tall = placeFrame([0.3, 0.2, 0.67, 0.8], page, [wide], 1);
    expect(tall.beyondWithin).toBeUndefined();
    expect(contains(tall.frame, [0.3, 0.2, 0.67, 0.8])).toBe(true);
    expect(tall.hidden).toBeGreaterThan(0);
    // A pane too narrow for a column and the inset beside it: the frame fills the pane, and says what the inset hides.
    const window: Box = [0.287, 0.13, 0.772, 0.892], pane = placeFrame([0.288, 0.132, 0.66, 0.55], window, [wide], 1);
    expect(pane.beyondWithin).toBeUndefined();
    expect(contains(window, pane.frame) && contains(pane.frame, [0.288, 0.132, 0.66, 0.55])).toBe(true);
    expect(pane.hidden).toBeCloseTo(0.03, 2);
    // The square inset leaves room for the column beside it.
    const beside = placeFrame([0.32, 0.2, 0.68, 0.6], page, [[0.7625, 0.58, 0.9875, 0.98]], 1);
    expect(beside).toMatchObject({ hidden: 0 });
    expect(beside.beyondWithin).toBeUndefined();
    expect((0.68 - beside.frame[0]) / (beside.frame[2] - beside.frame[0])).toBeLessThanOrEqual(0.7625 + 1e-3);
  });

  it("keeps the rest of a passage's column clear of a cover, and stays tightest where nothing runs on", () => {
    // One paragraph of a report whose column goes on below it, under an inset in the bottom right.
    const passage: Box = [0.435, 0.47, 0.675, 0.56], page: Box = [0.12, 0.105, 0.8, 0.945], inset: Box = [0.75, 0.575, 0.975, 0.975];
    const line = (top: number, box: [number, number] = [0.435, 0.67]) => ({ text: "in different parts of the model training pipeline", box: [box[0], top, box[1], top + 0.012] });
    const paragraph = [line(0.5), line(0.52)], below = [line(0.6), line(0.62), line(0.64)];
    const across = (f: { frame: Box }, x: number) => (x - f.frame[0]) / (f.frame[2] - f.frame[0]);
    const alone = placeFrame(passage, page, [inset], 1);
    expect(across(alone, passage[2])).toBeGreaterThan(0.95);
    const column = placeFrame(passage, page, [inset], 1, "center", [...paragraph, ...below]);
    expect(column).toMatchObject({ hidden: 0 });
    expect(contains(column.frame, passage)).toBe(true);
    expect(across(column, passage[2])).toBeLessThanOrEqual(0.75 + 1e-3);
    // How much more of the page that takes is said, since it was asked for the tightest.
    expect(alone.wider).toBeUndefined();
    expect(column.wider).toBeCloseTo((column.frame[2] - column.frame[0]) / (alone.frame[2] - alone.frame[0]) - 1, 2);
    // Lines beside the passage, wider than it, or none at all leave the tighter frame.
    for (const lines of [paragraph, [line(0.6, [0.2, 0.4])], [line(0.6, [0.3, 0.9])], []]) expect(placeFrame(passage, page, [inset], 1, "center", lines)).toEqual(alone);
  });

  it("says how much of an area it could not show", () => {
    const corner = pictureBox({ transform: inset }, 0, source, canvas);
    const all = placeFrame([0, 0, 1, 1], undefined, [corner], 1);
    expect(all.frame).toEqual([0, 0, 1, 1]);
    expect(all.hidden).toBeGreaterThan(0.05);
    expect(all.hidden).toBeLessThan(0.12);
  });

  it("fills an upright canvas from a wide picture", () => {
    const shape = (16 / 9) / (9 / 16);
    const { frame } = placeFrame([0.4, 0.2, 0.6, 0.8], undefined, [], shape);
    expect((frame[2] - frame[0]) * shape).toBeCloseTo(frame[3] - frame[1], 3);
    expect(contains([0, 0, 1, 1], frame)).toBe(true);
  });

  it("slides a subject to the left or right half edge-to-edge while preserving headroom when align is set", () => {
    // Centered talking head (headroom at 4%, shoulders 35..65%, desk at 90%).
    const speaker: Box = [0.35, 0.04, 0.65, 0.90];
    const left = placeFrame(speaker, undefined, [], 1, "left");
    const right = placeFrame(speaker, undefined, [], 1, "right");
    // Both stay strictly inside [0, 1] with zero black edges and preserve headroom at top.
    expect(contains([0, 0, 1, 1], left.frame)).toBe(true);
    expect(contains([0, 0, 1, 1], right.frame)).toBe(true);
    expect(left.frame[1]).toBeLessThanOrEqual(speaker[1] + 1e-4);
    expect(right.frame[1]).toBeLessThanOrEqual(speaker[1] + 1e-4);
    // Align left puts the speaker's center near the left third (~34%), leaving the right half open.
    const leftCenterOnCanvas = (0.5 - left.frame[0]) / (left.frame[2] - left.frame[0]);
    const leftRightEdgeOnCanvas = (speaker[2] - left.frame[0]) / (left.frame[2] - left.frame[0]);
    expect(leftCenterOnCanvas).toBeLessThan(0.38);
    expect(leftRightEdgeOnCanvas).toBeLessThanOrEqual(0.55);
    // Align right puts the speaker's center near the right third (~66%), leaving the left half open.
    const rightCenterOnCanvas = (0.5 - right.frame[0]) / (right.frame[2] - right.frame[0]);
    const rightLeftEdgeOnCanvas = (speaker[0] - right.frame[0]) / (right.frame[2] - right.frame[0]);
    expect(rightCenterOnCanvas).toBeGreaterThan(0.62);
    expect(rightLeftEdgeOnCanvas).toBeGreaterThanOrEqual(0.45);
  });
});

describe("framingOps", () => {
  it("glides from the existing opening shot, following the requested easing across a split", () => {
    const tl = emptyTimeline(createProject("Opening").id);
    const start = Transform.parse({ scale: 1.08, x: 0.02 });
    tl.tracks[0]!.clips.push(
      makeMediaClip("camera", 2, 2.3, 0, { id: "a", transform: start }),
      makeMediaClip("camera", 2.3, 8, 0.3, { id: "b", transform: start }),
    );
    const { ops, frames } = framingOps(tl, media, canvas, [
      { at: 0, show: [0.35, 0.04, 0.65, 0.9], align: "left", over: 0.75, ease: [0.3, 0, 0.2, 1] },
    ], { mediaId: "camera" });
    expect(frames[0]).toMatchObject({ arrives: "move", settles: 0.75, clipId: "b" });
    const made = applyOps(tl, ops);
    expect(close(shownAt(made, 0)!, shownAt(tl, 0)!)).toBe(true);
    expect(clip(made, "a").keyframes?.[0]?.ease).toEqual([0.3, 0, 0.2, 1]);
    expect(close(shownAt(made, 0.2999)!, shownAt(made, 0.3)!)).toBe(true);
    expect(shownAt(made, 0.3)![0]).toBeGreaterThan(shownAt(made, 0)![0]);
    expect(shownAt(made, 0.3)![0]).toBeLessThan(shownAt(made, 0.75)![0]);
    expect(close(shownAt(made, 0.75)!, frames[0]!.frame)).toBe(true);
    expect(close(shownAt(made, 4)!, frames[0]!.frame)).toBe(true);
  });

  it("glides for an opening side alignment by default and respects an explicit cut", () => {
    const tl = emptyTimeline(createProject("Camera beside a card").id);
    tl.tracks[0]!.clips.push(makeMediaClip("camera", 0, 8, 0));
    for (const align of ["left", "right"] as const) {
      const move = { at: 0, show: [0.35, 0.04, 0.65, 0.9] as Box, align };
      const place = (over?: number) => framingOps(tl, media, canvas, [{ ...move, over }], { mediaId: "camera" }).frames[0];
      expect(place()).toMatchObject({ arrives: "move", settles: 0.75 });
      expect(place(0)).toMatchObject({ arrives: "cut", settles: 0 });
    }
  });

  it("keeps the opening pose when the same camera move is saved again", () => {
    const tl = emptyTimeline(createProject("Revised opening").id);
    tl.tracks[0]!.clips.push(makeMediaClip("camera", 0, 8, 0, { id: "intro" }));
    const move = (t: Timeline) => applyOps(t, framingOps(t, media, canvas, [
      { at: 0, show: [0.24, 0, 1, 0.76], over: 0.75 },
    ], { mediaId: "camera" }).ops);
    const once = move(tl);
    expect(close(shownAt(move(once), 0)!, shownAt(once, 0)!, 0.0001)).toBe(true);
  });

  it("holds one frame over a whole demo as a crop that fills the canvas", () => {
    const tl = demo([10, 20], 30);
    const pane: Box = [0.355, 0.096, 0.73, 0.9];
    const { ops, frames, clips } = framingOps(tl, media, canvas, [{ at: 0, show: pane }], { mediaId: "screen" });
    expect(clips).toBe(3);
    const made = applyOps(tl, ops);
    for (const id of ["screen_0", "screen_1", "screen_2"]) {
      const framed = clip(made, id);
      expect(framed.keyframes).toEqual([]);
      const on = pictureBox(framed, 0, source, canvas);
      expect(on[0]).toBeLessThanOrEqual(0);
      expect(on[2]).toBeGreaterThanOrEqual(1);
      expect(on[1]).toBeLessThanOrEqual(0);
      expect(on[3]).toBeGreaterThanOrEqual(1);
    }
    expect(frames[0]).toMatchObject({ arrives: "cut", settles: 0, holds: 30, hidden: 0, clipId: "screen_0", sourceTime: 0 });
    expect(frames[0]!.covers).toHaveLength(1);
    expect(contains(shownAt(made, 5)!, pane, 4e-3)).toBe(true);
    // The camera inset is left as it was.
    expect(clip(made, "camera_1")).toEqual(clip(tl, "camera_1"));
  });

  it("eases between frames across the cut that splits a demo into clips", () => {
    const tl = demo([10], 30);
    const wide: Box = [0.1, 0.1, 0.9, 0.9], tight: Box = [0.2, 0.2, 0.45, 0.45];
    const { ops, frames } = framingOps(tl, media, canvas, [{ at: 0, show: wide, over: 0 }, { at: 9.5, show: tight, over: 1 }], { mediaId: "screen" });
    const made = applyOps(tl, ops);
    expect(frames.map(f => f.arrives)).toEqual(["cut", "move"]);
    expect(frames[1]).toMatchObject({ settles: 10.5, holds: 19.5, clipId: "screen_1" });
    expect(clip(made, "screen_0").keyframes).toHaveLength(2);
    // The second clip carries the same move, begun before it starts.
    expect(clip(made, "screen_1").keyframes![0]!.time).toBeCloseTo(-0.5, 4);
    const before = shownAt(made, 9.999)!, after = shownAt(made, 10)!;
    expect(close(before, after)).toBe(true);
    expect(close(shownAt(made, 5)!, frames[0]!.frame, 4e-3)).toBe(true);
    expect(close(shownAt(made, 12)!, frames[1]!.frame, 4e-3)).toBe(true);
    // Halfway through, the frame is between the two and still fills the canvas.
    const mid = shownAt(made, 10)!;
    expect(mid[2] - mid[0]).toBeLessThan(frames[0]!.frame[2] - frames[0]!.frame[0]);
    expect(mid[2] - mid[0]).toBeGreaterThan(frames[1]!.frame[2] - frames[1]!.frame[0]);
  });

  it("cuts to a frame when asked, with nothing of it showing before", () => {
    const tl = demo([], 30);
    const { ops } = framingOps(tl, media, canvas, [{ at: 0, show: [0.1, 0.1, 0.9, 0.9], over: 1 }, { at: 12, show: [0.5, 0.5, 0.8, 0.8], over: 0 }], { mediaId: "screen" });
    const made = applyOps(tl, ops);
    expect(close(shownAt(made, 11.99)!, shownAt(made, 1)!)).toBe(true);
    expect(close(shownAt(made, 12)!, shownAt(made, 20)!)).toBe(true);
    expect(close(shownAt(made, 11.99)!, shownAt(made, 12)!)).toBe(false);
  });

  it("plays a move that runs until the next framing cuts, and lets go of it there, wherever its clip starts", () => {
    // The end of the push and the cut out of it are two keys at one moment. In a clip starting on frame 61 the first was
    // rounded up and the second down, so the zoom came last: the push never played and the picture stayed on it.
    const wide: Box = [0, 0, 1, 1], tight: Box = [0.25, 0.1, 0.75, 0.6];
    for (const frame of [59, 60, 61, 62, 64]) {
      const tl = demo([frame / 30], 20);
      const { ops, frames } = framingOps(tl, media, canvas, [
        { at: 0, show: wide, over: 0 }, { at: 4, show: tight, over: 4, inset: "top-left" }, { at: 8, show: wide, over: 0, inset: "bottom-right" },
      ], { mediaId: "screen" });
      const made = applyOps(tl, ops);
      const inset = (time: number) => pictureBox(clip(made, "camera_1"), time - frame / 30, source, canvas);
      for (const id of ["screen_1", "camera_1"]) {
        const times = clip(made, id).keyframes!.map(k => k.time);
        expect(times, `${id} from frame ${frame}`).toEqual([...times].sort((a, b) => a - b));
      }
      expect(close(shownAt(made, 7.999)!, frames[1]!.frame, 4e-3), `the push has arrived, from frame ${frame}`).toBe(true);
      expect(close(shownAt(made, 8)!, frames[2]!.frame, 4e-3), `the cut back, from frame ${frame}`).toBe(true);
      expect(close(shownAt(made, 15)!, frames[2]!.frame, 4e-3), `the wide frame holds, from frame ${frame}`).toBe(true);
      const home = pictureBox(clip(tl, "camera_1"), 0, source, canvas);
      expect(close(inset(7.999), boxInCorner(home, "top-left")), `the inset has arrived, from frame ${frame}`).toBe(true);
      expect(close(inset(15), home), `the inset is back, from frame ${frame}`).toBe(true);
    }
  });

  it("leaves footage outside the stretch as it was, moving on from the frame in place", () => {
    const tl = demo([], 30);
    const first = framingOps(tl, media, canvas, [{ at: 0, show: [0.1, 0.1, 0.9, 0.9], over: 1 }], { mediaId: "screen" });
    const framed = applyOps(tl, first.ops);
    const { ops, frames } = framingOps(framed, media, canvas, [{ at: 10, show: [0.2, 0.2, 0.4, 0.4], over: 1 }], { mediaId: "screen", to: 20 });
    const made = applyOps(framed, ops);
    expect(ops.filter(op => op.op === "splitClip")).toHaveLength(2);
    expect(frames[0]).toMatchObject({ arrives: "move", settles: 11, holds: 9 });
    expect(close(shownAt(made, 5)!, first.frames[0]!.frame, 4e-3)).toBe(true);
    expect(close(shownAt(made, 10)!, first.frames[0]!.frame, 4e-3)).toBe(true);
    expect(close(shownAt(made, 15)!, frames[0]!.frame, 4e-3)).toBe(true);
    expect(close(shownAt(made, 25)!, first.frames[0]!.frame, 4e-3)).toBe(true);
  });

  it("moves the inset to another corner with the frame, and places the frame clear of it there", () => {
    const tl = demo([10], 30);
    const page: Box = [0.3, 0.3, 0.8, 0.9];
    const { ops, frames, insetClips } = framingOps(tl, media, canvas,
      [{ at: 0, show: [0.1, 0.1, 0.5, 0.5], over: 1 }, { at: 9.5, show: page, over: 1, inset: "top-left" }, { at: 20, show: page, over: 0, inset: "bottom-right" }], { mediaId: "screen" });
    const made = applyOps(tl, ops);
    const corner = pictureBox({ transform: inset }, 0, source, canvas), moved = boxInCorner(corner, "top-left");
    expect(moved[0]).toBeCloseTo(1 - corner[2], 4);
    expect(moved[1]).toBeCloseTo(1 - corner[3], 4);
    expect(insetClips).toBe(2);
    const camera = (time: number) => {
      const playing = made.tracks[1]!.clips.find(c => c.timelineIn <= time && time < clipEnd(c)) as MediaClip;
      return pictureBox(playing, time - playing.timelineIn, source, canvas);
    };
    // It stays put until the move starts, travels through the cut, and is in the new corner once the frame settles.
    expect(close(camera(5) as Box, corner)).toBe(true);
    expect(close(camera(9.999) as Box, camera(10) as Box)).toBe(true);
    expect(camera(10)[0]).toBeLessThan(corner[0]);
    expect(close(camera(15) as Box, moved)).toBe(true);
    // Back on a cut, with nothing of the old corner after it.
    expect(close(camera(19.99) as Box, moved)).toBe(true);
    expect(close(camera(20) as Box, corner)).toBe(true);
    // The frame keeps the page clear of the inset where it now is.
    expect(frames[1]!.covers.map(c => close(c, moved))).toEqual([true]);
    expect(frames[1]!.hidden).toBe(0);
    expect(frames[2]!.covers.map(c => close(c, corner))).toEqual([true]);
    // The size, crop and rounded corners of the inset are as they were.
    expect(made.tracks[1]!.clips.every(c => c.kind === "media" && c.transform!.scale === 0.3 && c.transform!.cornerRadius === 0.095)).toBe(true);
  });

  it("replaces earlier inset moves across cuts when asked to hold one corner everywhere", () => {
    const tl = demo([10, 20], 30);
    const show: Box = [0, 0, 1, 1];
    const earlier = framingOps(tl, media, canvas, [
      { at: 0, show }, { at: 9.5, show, inset: "top-left", over: 1 }, { at: 14, show, inset: "top-right", over: 0 },
    ], { mediaId: "screen" });
    const edited = applyOps(tl, earlier.ops);
    const revision = framingOps(edited, media, canvas, [{ at: 0, show, inset: "bottom-left", over: 0 }], { mediaId: "screen" });
    const held = applyOps(edited, revision.ops);
    expect(revision.insetClips).toBe(3);
    const expected = boxInCorner(pictureBox({ transform: inset }, 0, source, canvas), "bottom-left");
    for (const c of held.tracks[1]!.clips as MediaClip[]) {
      expect(c.keyframes).toEqual([]);
      expect(c.transform).toMatchObject({ scale: inset.scale, cropLeft: inset.cropLeft, cornerRadius: inset.cornerRadius });
      expect(close(pictureBox(c, 0, source, canvas), expected)).toBe(true);
    }
  });

  it("starts a replacement glide from the visible position and keeps earlier and later moves", () => {
    const tl = demo([10], 20);
    const show: Box = [0, 0, 1, 1];
    const previous = applyOps(tl, framingOps(tl, media, canvas, [
      { at: 0, show }, { at: 8, show, inset: "top-left", over: 4 }, { at: 16, show, inset: "bottom-right", over: 1 },
    ], { mediaId: "screen" }).ops);
    const revision = framingOps(previous, media, canvas, [
      { at: 4, show }, { at: 9, show, inset: "bottom-left", over: 2 },
    ], { mediaId: "screen", to: 14 });
    const held = applyOps(previous, revision.ops);
    const camera = (timeline: Timeline, at: number) => {
      const c = timeline.tracks[1]!.clips.find(c => c.timelineIn <= at && at < clipEnd(c)) as MediaClip;
      return pictureBox(c, at - c.timelineIn, source, canvas);
    };
    for (const time of [0, 7, 8.75, 9, 14, 16.25, 19]) expect(close(camera(held, time), camera(previous, time))).toBe(true);
    expect(close(camera(held, 9.999), camera(held, 10))).toBe(true);
    const target = boxInCorner(pictureBox({ transform: inset }, 0, source, canvas), "bottom-left");
    expect(close(camera(held, 11), target)).toBe(true);
    expect(close(camera(held, 13.99), target)).toBe(true);

    // A later hold must use the original edge spacing, even on the clips
    // whose replacement glide started partway across the screen.
    const fixed = applyOps(held, framingOps(held, media, canvas,
      [{ at: 0, show, inset: "bottom-left", over: 0 }], { mediaId: "screen" }).ops);
    for (const time of [0, 9, 10, 14]) expect(close(camera(fixed, time), target), `at ${time}s`).toBe(true);
  });

  it("preserves an independent zoom on a camera when moving the other insets", () => {
    const tl = demo([10], 20);
    // Some editors save the same size on each position key.
    clip(tl, "camera_0").keyframes = [
      { time: 0, transform: { x: 0.326, scale: 0.3 }, ease: "linear" },
      { time: 5, transform: { x: -0.326, scale: 0.3 }, ease: "linear" },
    ];
    const zoom = clip(tl, "camera_1");
    zoom.keyframes = [{ time: 0, transform: { scale: 0.3 }, ease: "linear" },
      { time: 1, transform: { scale: 0.45 }, ease: "linear" }];
    const revision = framingOps(tl, media, canvas,
      [{ at: 0, show: [0, 0, 1, 1], inset: "top-left", over: 0 }], { mediaId: "screen" });
    const held = applyOps(tl, revision.ops);
    expect(revision.insetClips).toBe(1);
    expect(clip(held, "camera_0").keyframes).toEqual([]);
    expect(clip(held, "camera_1")).toEqual(zoom);
    expect(revision.frames[0]!.covers).toHaveLength(2);
  });

  it("leaves the inset alone when no framing moves it", () => {
    const tl = demo([10], 30);
    const { ops, insetClips } = framingOps(tl, media, canvas, [{ at: 0, show: [0.1, 0.1, 0.5, 0.5], over: 1 }], { mediaId: "screen" });
    expect(insetClips).toBe(0);
    expect(applyOps(tl, ops).tracks[1]).toEqual(tl.tracks[1]);
  });

  it("doesn't take a graphic for a cover, and says when the recording is under another picture", () => {
    const tl = demo([], 30);
    const top = makeTrack("video", "Titles", "v3");
    top.clips.push(makeMediaClip("title", 0, 4, 2, { id: "title_0" }));
    tl.tracks.splice(2, 0, top);
    // The camera fills the frame from 20 s on.
    const camera = clip(tl, "camera_0");
    const full = applyOps(tl, [{ op: "splitClip", clipId: camera.id, at: 20, newClipId: "camera_full" }, { op: "updateClip", clipId: "camera_full", patch: { transform: Transform.parse({}) } }]);
    const { frames } = framingOps(full, media, canvas, [{ at: 0, show: [0.2, 0.2, 0.6, 0.6], over: 1 }, { at: 21, show: [0.3, 0.3, 0.6, 0.6], over: 0 }], { mediaId: "screen" });
    expect(frames[0]!.covers).toHaveLength(1);
    expect(frames[0]!.notOnPicture).toBeUndefined();
    expect(frames[1]!.notOnPicture).toBe(true);
  });

  it("names every framing that falls where the recording doesn't play", () => {
    const tl = demo([], 30);
    expect(() => framingOps(tl, media, canvas, [{ at: 40, show: [0, 0, 1, 1], over: 1 }, { at: 50, show: [0.5, 0, 0.4, 1], over: 1 }], { mediaId: "screen" }))
      .toThrow(/framings\[1\]\.show needs right greater than left.*framings\[0\]\.at 40 s: screen doesn't play there.*framings\[1\]\.at 50 s/s);
    expect(() => framingOps(tl, media, canvas, [{ at: 1, show: [0, 0, 1, 1], over: 1 }], { mediaId: "nope" })).toThrow("not a picture in this project");
  });

  it("places a frame without crashing when two overlays occupy opposite corners", () => {
    const covers: Box[] = [[0, 0, 0.25, 0.25], [0.75, 0.75, 1, 1]];
    const placed = placeFrame([0.3, 0.3, 0.65, 0.7], undefined, covers, 1);
    expect(placed.hidden).toBe(0);
    expect(contains(placed.frame, [0.3, 0.3, 0.65, 0.7])).toBe(true);
  });

  it("samples keyframes in timeline-local time rather than multiplying by clip speed", () => {
    const tl = emptyTimeline(createProject("Speed").id);
    // A 10s timeline clip at 2x speed (20s of source) with a 1s zoom from timeline-local 7s to 8s.
    tl.tracks[0]!.clips.push(makeMediaClip("screen", 0, 20, 0, {
      id: "fast",
      speed: 2,
      keyframes: [
        { time: 0, transform: Transform.parse({ scale: 1 }) },
        { time: 7, transform: Transform.parse({ scale: 1 }) },
        { time: 8, transform: Transform.parse({ scale: 2 }) },
        { time: 10, transform: Transform.parse({ scale: 2 }) },
      ],
    }));
    const stretches = framingReport(null, tl, media, canvas);
    expect(stretches).toHaveLength(1);
    // Timeline-local sampling places the move at 7..8s rather than speed-multiplied 3.5..4s.
    expect(stretches[0]!.moves).toHaveLength(1);
    expect(stretches[0]!.moves[0]!.from).toBeCloseTo(7, 0);
    expect(stretches[0]!.moves[0]!.to).toBeCloseTo(8, 0);
  });

  it("says how sharp each hold is: the source's pixels across the frame for each pixel across the video", () => {
    const tl = emptyTimeline(createProject("Punch").id);
    // A 4K recording in a 1080p video, whole and then punched in to 2x and 3x.
    tl.tracks[0]!.clips.push(makeMediaClip("screen", 0, 30, 0, {
      id: "punch",
      keyframes: [
        { time: 0, transform: Transform.parse({ scale: 1 }), ease: "hold" },
        { time: 10, transform: Transform.parse({ scale: 2 }), ease: "hold" },
        { time: 20, transform: Transform.parse({ scale: 3 }), ease: "hold" },
      ],
    }));
    const [stretch] = framingReport(null, tl, media, canvas);
    expect(stretch!.holds.map(h => h.sourcePixels)).toEqual([2, 1, 0.67]);
  });

  it("supports expoOut and custom cubic-bezier easing on framing moves", () => {
    const tl = demo([], 20);
    const { ops } = framingOps(tl, media, canvas, [
      { at: 0, show: [0, 0, 1, 1], over: 0 },
      { at: 2, show: [0.2, 0.2, 0.7, 0.7], over: 0.8, ease: "expoOut" },
      { at: 6, show: [0, 0, 1, 1], over: 0.8, ease: [0.16, 1, 0.3, 1] },
    ], { mediaId: "screen" });
    const after = applyOps(tl, ops);
    const kfs = clip(after, "screen_0").keyframes ?? [];
    expect(kfs.some(k => k.ease === "expoOut")).toBe(true);
    expect(kfs.some(k => Array.isArray(k.ease) && k.ease[0] === 0.16 && k.ease[1] === 1)).toBe(true);
  });

  it("reports true sourceTime via sourceAt for a reversed clip", () => {
    const tl = emptyTimeline(createProject("Reversed").id);
    const reversed = makeMediaClip("screen", 10, 30, 0, { id: "rev", reverse: true });
    tl.tracks[0]!.clips.push(reversed);
    const { frames } = framingOps(tl, media, canvas, [
      { at: 0, show: [0, 0, 1, 1], over: 0 },
      { at: 4, show: [0.2, 0.2, 0.6, 0.6], over: 1 },
    ], { mediaId: "screen" });
    expect(frames[0]!.sourceTime).toBeCloseTo(sourceAt(reversed, 0), 4);
    expect(frames[0]!.sourceTime).toBe(30);
    expect(frames[1]!.sourceTime).toBeCloseTo(sourceAt(reversed, 5), 4);
    expect(frames[1]!.sourceTime).toBe(25);
  });

  it("reports true sourceTime via sourceAt for a freeze-frame clip", () => {
    const tl = emptyTimeline(createProject("Freeze").id);
    const frozen = makeMediaClip("screen", 12, 22, 0, { id: "freeze", freezeFrame: true });
    tl.tracks[0]!.clips.push(frozen);
    const { frames } = framingOps(tl, media, canvas, [
      { at: 0, show: [0, 0, 1, 1], over: 0 },
      { at: 3, show: [0.2, 0.2, 0.6, 0.6], over: 1 },
    ], { mediaId: "screen" });
    expect(frames[0]!.sourceTime).toBeCloseTo(sourceAt(frozen, 0), 4);
    expect(frames[0]!.sourceTime).toBe(12);
    expect(frames[1]!.sourceTime).toBeCloseTo(sourceAt(frozen, 4), 4);
    expect(frames[1]!.sourceTime).toBe(12);
  });

  it("reports true sourceTime via sourceAt for a speed-ramped clip", () => {
    const tl = emptyTimeline(createProject("Ramp").id);
    // Linear ramp 1x -> 3x over 0..4s: integrated offset at t=2 is 3s (not 2s), at t=5 is 11s (not 5s).
    const ramped = makeMediaClip("screen", 5, 25, 0, {
      id: "ramp",
      speedKeyframes: [
        { time: 0, speed: 1, ease: "linear" },
        { time: 4, speed: 3, ease: "linear" },
      ],
    });
    tl.tracks[0]!.clips.push(ramped);
    const { frames } = framingOps(tl, media, canvas, [
      { at: 0, show: [0, 0, 1, 1], over: 0 },
      { at: 1, show: [0.2, 0.2, 0.6, 0.6], over: 1 },
      { at: 4, show: [0.1, 0.1, 0.7, 0.7], over: 1 },
    ], { mediaId: "screen" });
    expect(frames[0]!.sourceTime).toBeCloseTo(sourceAt(ramped, 0), 4);
    expect(frames[1]!.sourceTime).toBeCloseTo(sourceAt(ramped, 2), 4);
    expect(frames[1]!.sourceTime).toBe(8);
    expect(frames[2]!.sourceTime).toBeCloseTo(sourceAt(ramped, 5), 4);
    expect(frames[2]!.sourceTime).toBe(16);
  });

  it("reports true sourceTime via sourceAt for a reversed speed-ramped clip, including mid-clip splits", () => {
    const tl = emptyTimeline(createProject("RevRamp").id);
    const revRamped = makeMediaClip("screen", 5, 25, 0, {
      id: "rev_ramp",
      reverse: true,
      speedKeyframes: [
        { time: 0, speed: 1, ease: "linear" },
        { time: 4, speed: 3, ease: "linear" },
      ],
    });
    tl.tracks[0]!.clips.push(revRamped);

    const full = framingOps(tl, media, canvas, [
      { at: 0, show: [0, 0, 1, 1], over: 0 },
      { at: 1, show: [0.2, 0.2, 0.6, 0.6], over: 1 },
      { at: 4, show: [0.1, 0.1, 0.7, 0.7], over: 1 },
    ], { mediaId: "screen" });
    expect(full.frames[0]!.sourceTime).toBeCloseTo(sourceAt(revRamped, 0), 4);
    expect(full.frames[0]!.sourceTime).toBe(25);
    expect(full.frames[1]!.sourceTime).toBeCloseTo(sourceAt(revRamped, 2), 4);
    expect(full.frames[1]!.sourceTime).toBe(22);
    expect(full.frames[2]!.sourceTime).toBeCloseTo(sourceAt(revRamped, 5), 4);
    expect(full.frames[2]!.sourceTime).toBe(14);

    // Starting mid-clip splits rev_ramp at from=2 and to=6; sourceTime must still match the original clip's sourceAt.
    const mid = framingOps(tl, media, canvas, [
      { at: 2, show: [0.2, 0.2, 0.6, 0.6], over: 0 },
      { at: 4, show: [0.1, 0.1, 0.7, 0.7], over: 1 },
    ], { mediaId: "screen", to: 6 });
    expect(mid.ops.filter(op => op.op === "splitClip")).toHaveLength(2);
    expect(mid.frames[0]!.sourceTime).toBeCloseTo(sourceAt(revRamped, 2), 4);
    expect(mid.frames[0]!.sourceTime).toBe(22);
    expect(mid.frames[1]!.sourceTime).toBeCloseTo(sourceAt(revRamped, 5), 4);
    expect(mid.frames[1]!.sourceTime).toBe(14);
  });

  it("keeps an intentional one-frame offset at both ends of a framing", () => {
    const tl = demo([10, 20], 30);
    const at = 10 + 1 / 30, to = 20 - 1 / 30;
    const plan = framingOps(tl, media, { ...canvas, fps: 30 }, [
      { at, show: [0.25, 0.2, 0.6, 0.55], over: 0 },
    ], { mediaId: "screen", to });
    expect(plan.snappedEdges).toEqual([]);
    expect(plan.range).toEqual({ start: at, end: to });
    expect(plan.ops.filter(op => op.op === "splitClip").map(op => op.at)).toEqual([at, to]);
    const made = applyOps(tl, plan.ops);
    expect(shownAt(made, 10)).toEqual(shownAt(tl, 10));
    expect(shownAt(made, 15)).not.toEqual(shownAt(tl, 15));
    expect(shownAt(made, 19.99)).toEqual(shownAt(tl, 19.99));
  });

  it("keeps a one-frame hold at the start of a new clip unless snapping is requested", () => {
    const tl = demo([10], 20);
    const at = 10 + 1 / 30;
    const framings: Framing[] = [
      { at: 0, show: [0.1, 0.1, 0.4, 0.4], over: 0 },
      { at, show: [0.3, 0.3, 0.6, 0.6], over: 0 },
    ];
    const plan = framingOps(tl, media, { ...canvas, fps: 30 }, framings, { mediaId: "screen" });
    const made = applyOps(tl, plan.ops);
    expect(plan.snappedEdges).toEqual([]);
    expect(close(shownAt(made, 10)!, plan.frames[0]!.frame, 4e-3)).toBe(true);
    expect(close(shownAt(made, at)!, plan.frames[1]!.frame, 4e-3)).toBe(true);
    const moved = framingOps(tl, media, { ...canvas, fps: 30 }, framings, { mediaId: "screen", snapToCuts: true });
    expect(moved.snappedEdges).toEqual([{ what: 1, asked: 10.0333, snappedTo: 10, edge: "clip" }]);
    expect(close(shownAt(applyOps(tl, moved.ops), 10)!, moved.frames[1]!.frame, 4e-3)).toBe(true);
  });

  it("takes a time that is only a rounding off a cut as the cut, with snapping off", () => {
    // Joins are read out to 2 decimals: at 30 fps every third frame's time rounds up by 3.3 ms, so frame 371 (12.366667 s) reads 12.37.
    const cut = 371 / 30, tl = demo([cut], 20);
    const opens: Framing = { at: 0, show: [0.1, 0.1, 0.4, 0.4], over: 0 };
    for (const at of [12.37, 12.367, 12.366]) {
      const show: Framing = { at, show: [0.3, 0.3, 0.6, 0.6], over: 0 };
      const plan = framingOps(tl, media, { ...canvas, fps: 30 }, [opens, show], { mediaId: "screen" });
      expect(plan.snappedEdges).toEqual([]);
      const made = applyOps(tl, plan.ops);
      // The new shot opens on its own framing, with no frame of the one before it.
      expect(close(shownAt(made, cut)!, plan.frames[1]!.frame, 4e-3)).toBe(true);
      expect(close(shownAt(made, cut - 1 / 30)!, plan.frames[0]!.frame, 4e-3)).toBe(true);
      // Framed alone, or up to that cut, it splits off no scrap of either clip.
      const alone = framingOps(tl, media, { ...canvas, fps: 30 }, [show], { mediaId: "screen" });
      expect(alone.ops.filter(op => op.op === "splitClip")).toEqual([]);
      expect(close(shownAt(applyOps(tl, alone.ops), cut)!, alone.frames[0]!.frame, 4e-3)).toBe(true);
      expect(framingOps(tl, media, { ...canvas, fps: 30 }, [opens], { mediaId: "screen", to: at }).ops.filter(op => op.op === "splitClip")).toEqual([]);
    }
  });

  it("snaps rounded framing timestamps onto clip cuts instead of leaving a 1-frame hold flash or wrong-clip lookup", () => {
    const tl = emptyTimeline(createProject("RoundedCuts").id);
    const upper = makeTrack("video", "Camera", "v2");
    // 29.97 fps clip boundaries: 45.8791 (rounded UP to 45.88) and 156.7231 (rounded DOWN to 156.72).
    const segments = [
      { id: "s0", cam: "c0", start: 0, end: 17.7844, src: 100, full: false },
      { id: "s1", cam: "c1", start: 17.7844, end: 45.8791418, src: 132, full: true },
      { id: "s2", cam: "c2", start: 45.8791418, end: 79.446, src: 228, full: false },
      { id: "s3", cam: "c3", start: 79.446, end: 156.7231, src: 300, full: true },
      { id: "s4", cam: "c4", start: 156.7231, end: 170.637, src: 450, full: false },
    ];
    for (const s of segments) {
      const dur = s.end - s.start;
      tl.tracks[0]!.clips.push(makeMediaClip("screen", s.src, s.src + dur, s.start, { id: s.id, volume: 0 }));
      upper.clips.push(makeMediaClip("camera", s.src, s.src + dur, s.start, { id: s.cam, ...(s.full ? {} : { transform: inset }) }));
    }
    tl.tracks.splice(1, 0, upper);

    const { ops, frames, snappedEdges } = framingOps(tl, media, { ...canvas, fps: 29.97 }, [
      { at: 0, show: [0.28, 0.2, 0.61, 0.44], over: 0 },
      { at: 45.88, show: [0.3, 0.26, 0.69, 0.48], over: 0 },
      { at: 156.72, show: [0.285, 0.21, 0.605, 0.695], over: 0 },
    ], { mediaId: "screen", snapToCuts: true });
    const made = applyOps(tl, ops);

    // Every snapped cut is reported so the caller can inspect the exact before/at-cut frames.
    expect(snappedEdges).toEqual([
      { what: 1, asked: 45.88, snappedTo: 45.8791, edge: "clip" },
      { what: 2, asked: 156.72, snappedTo: 156.7231, edge: "clip" },
    ]);

    // Rounded-up 45.88 snaps back onto s2's exact start: static transform, no 0.0009s hold keyframe flash on frame 0.
    expect(clip(made, "s2").keyframes).toEqual([]);
    expect(close(frameShown(clip(made, "s2"), 0, source, canvas)!, frames[1]!.frame, 4e-3)).toBe(true);
    expect(close(frameShown(clip(made, "s2"), 0, source, canvas)!, shownAt(made, 46.5)!, 4e-3)).toBe(true);

    // Rounded-down 156.72 snaps forward onto s4's exact start: targets s4 (not s3 under full-screen camera) and leaves s3 static.
    expect(frames[2]!.clipId).toBe("s4");
    expect(frames[2]!.sourceTime).toBeCloseTo(450, 3);
    expect(frames[2]!.notOnPicture).toBeUndefined();
    expect(clip(made, "s3").keyframes).toEqual([]);
    expect(clip(made, "s4").keyframes).toEqual([]);
  });

  it("snaps rounded from/to bounds onto clip boundaries instead of splitting sub-frame slivers", () => {
    const tl = emptyTimeline(createProject("NoSlivers").id);
    tl.tracks[0]!.clips.push(
      makeMediaClip("screen", 200, 279.446, 0, { id: "before", volume: 0 }),
      makeMediaClip("screen", 292.6195, 312.8063, 79.446, { id: "target", volume: 0 }),
      makeMediaClip("screen", 314.141, 330, 99.6328, { id: "after", volume: 0 }),
    );
    const { ops, frames, snappedEdges } = framingOps(tl, media, { ...canvas, fps: 29.97 }, [
      { at: 79.45, show: [0.3, 0.26, 0.69, 0.48], over: 0 },
    ], { mediaId: "screen", snapToCuts: true, to: 99.63 });
    expect(snappedEdges).toEqual([
      { what: 0, asked: 79.45, snappedTo: 79.446, edge: "clip" },
      { what: "to", asked: 99.63, snappedTo: 99.6328, edge: "clip" },
    ]);
    expect(ops.filter(op => op.op === "splitClip")).toEqual([]);
    const made = applyOps(tl, ops);
    expect(made.tracks[0]!.clips).toHaveLength(3);
    expect(clip(made, "target").keyframes).toEqual([]);
    expect(frames[0]!.clipId).toBe("target");
    expect(close(frameShown(clip(made, "target"), 0, source, canvas)!, frames[0]!.frame, 4e-3)).toBe(true);
  });

  it("snaps a straight framing cut on an unsplit recording onto a covering layer's cut without rounding past frame 0", () => {
    const tl = emptyTimeline(createProject("CoverEdge").id);
    const upper = makeTrack("video", "Camera", "v2");
    // Unsplit screen recording 0..100; camera switches from full-screen to inset at 45.87916183 (whose 4-decimal round rounds UP to 45.8792).
    tl.tracks[0]!.clips.push(makeMediaClip("screen", 0, 100, 0, { id: "screen_all", volume: 0 }));
    upper.clips.push(
      makeMediaClip("camera", 0, 45.87916183, 0, { id: "cam_full" }),
      makeMediaClip("camera", 45.87916183, 65, 45.87916183, { id: "cam_inset", transform: inset }),
    );
    tl.tracks.splice(1, 0, upper);

    const { ops, frames, snappedEdges } = framingOps(tl, media, { ...canvas, fps: 29.97 }, [
      { at: 0, show: [0.28, 0.2, 0.61, 0.44], over: 0 },
      { at: 45.88, show: [0.3, 0.26, 0.69, 0.48], over: 0 },
    ], { mediaId: "screen", snapToCuts: true });
    expect(snappedEdges).toEqual([{ what: 1, asked: 45.88, snappedTo: 45.8792, edge: "cover" }]);
    const made = applyOps(tl, ops);
    const kfs = clip(made, "screen_all").keyframes ?? [];
    // The hold keyframe lands at or before 45.87916183 (never rounded UP to 45.8792) so frame 0 of the inset already shows the new framing.
    expect(kfs[1]!.time).toBeLessThanOrEqual(45.87916183);
    expect(close(shownAt(made, 45.87916183)!, frames[1]!.frame, 4e-3)).toBe(true);
  });

  it("frames a speaker into a right 1/3 split-screen column and B-roll into the left 2/3 across cuts with pixel-aligned seam", () => {
    const tl = emptyTimeline(createProject("Split").id);
    const brollTrack = makeTrack("video", "B-roll", "v2");
    // Camera cut into two clips (0..10, 10..20); B-roll runs 5..15 on V2.
    tl.tracks[0]!.clips.push(
      makeMediaClip("camera", 0, 10, 0, { id: "cam_0" }),
      makeMediaClip("camera", 12, 22, 10, { id: "cam_1" }),
    );
    brollTrack.clips.push(makeMediaClip("screen", 0, 10, 5, { id: "broll_0", volume: 0 }));
    tl.tracks.splice(1, 0, brollTrack);

    // 1. Place B-roll in the left 2/3 ([0, 0, 0.667, 1]) scrolling down from top to bottom inside that panel.
    const leftRegion: Box = [0, 0, 0.667, 1];
    const left = framingOps(tl, media, canvas, [
      { at: 5, show: [0.1, 0.05, 0.7, 0.5], region: leftRegion, over: 0 },
      { at: 10, show: [0.1, 0.45, 0.7, 0.9], region: leftRegion, over: 2 },
    ], { mediaId: "screen", to: 15 });
    const withLeft = applyOps(tl, left.ops);
    const brollClip = clip(withLeft, "broll_0");
    expect(brollClip.mask).toMatchObject({ shape: "rect", feather: 0, invert: false });
    expect(left.frames[0]!.region).toEqual([0, 0, 0.667, 1]);
    expect(brollClip.keyframes).toHaveLength(2);
    // Static mask stays locked to left 2/3 while transform scrolls vertically inside it.
    expect(brollClip.keyframes!.every(k => k.mask === undefined)).toBe(true);
    const leftShownStart = frameInRegionShown(brollClip, 0, source, canvas)!;
    const leftShownEnd = frameInRegionShown(brollClip, 8, source, canvas)!;
    expect(contains(leftShownStart.frame, [0.1, 0.05, 0.7, 0.5], 4e-3)).toBe(true);
    expect(contains(leftShownEnd.frame, [0.1, 0.45, 0.7, 0.9], 4e-3)).toBe(true);

    // 2. Place Matt's camera in the right 1/3 ([0.667, 0, 1, 1]) across the cut at 10s; B-roll on left 2/3 does NOT cover it.
    const rightRegion: Box = [0.667, 0, 1, 1];
    const speakerBox: Box = [0.38, 0.05, 0.62, 0.9];
    const right = framingOps(withLeft, media, canvas, [
      { at: 5, show: speakerBox, region: rightRegion, over: 0 },
    ], { mediaId: "camera", to: 15 });
    expect(right.frames[0]!.notOnPicture).toBeUndefined();
    expect(right.frames[0]!.covers).toEqual([]);
    expect(right.frames[0]!.region).toEqual([0.667, 0, 1, 1]);
    // 4K source cropped to ~1/3 width in a 1080p 1/3 column is ~2x source pixels per display pixel (never falsely <1).
    expect(right.frames[0]!.sourcePixels).toBeGreaterThan(1.5);
    const made = applyOps(withLeft, right.ops);
    // Clips before 5s and after 15s remain full-frame unmasked; clips inside 5..15s are masked to the right 1/3.
    const camClips = made.tracks[0]!.clips as MediaClip[];
    expect(camClips).toHaveLength(4);
    expect(camClips[0]!.mask).toBeUndefined();
    expect(camClips[3]!.mask).toBeUndefined();
    for (const c of [camClips[1]!, camClips[2]!]) {
      expect(c.mask).toMatchObject({ shape: "rect", feather: 0, invert: false });
      const shown = frameInRegionShown(c, 0.5, source, canvas)!;
      expect(contains(shown.frame, speakerBox, 4e-3)).toBe(true);
      // Left panel right edge and right panel left edge snap to the exact same canvas pixel (zero seam gap).
      const leftRect = maskRectAt(clip(made, "broll_0"), 0)!;
      const rightRect = maskRectAt(c, 0)!;
      expect(Math.round(leftRect[2] * canvas.width)).toBe(Math.round(rightRect[0] * canvas.width));
      expect(Math.abs(leftRect[2] - rightRect[0])).toBeLessThan(1e-5);
    }
  });

  it("animates smoothly between split-screen and full-screen, and clears mask when returning full-screen", () => {
    const tl = emptyTimeline(createProject("Expand").id);
    tl.tracks[0]!.clips.push(makeMediaClip("screen", 0, 20, 0, { id: "chart_0" }));

    // Start in 60% left split-screen, then smoothly expand to 100% full-screen at t=10 over 0.4s.
    const { ops, frames } = framingOps(tl, media, canvas, [
      { at: 0, show: [0.05, 0.05, 0.95, 0.95], region: [0, 0, 0.6, 1], over: 0 },
      { at: 10, show: [0.05, 0.05, 0.95, 0.95], region: [0, 0, 1, 1], over: 0.4, ease: "cubicOut" },
    ], { mediaId: "screen" });
    expect(frames[0]!.region).toEqual([0, 0, 0.6, 1]);
    expect(frames[1]!.region).toBeUndefined();
    expect(frames[1]!.arrives).toBe("move");

    const made = applyOps(tl, ops);
    const chart = clip(made, "chart_0");
    expect(chart.mask).toMatchObject({ shape: "rect" });
    expect(chart.keyframes).toHaveLength(2);
    expect(chart.keyframes![0]!.mask).toMatchObject({ width: 0.6 });
    expect(chart.keyframes![1]!.mask).toMatchObject({ x: 0.5, width: 1 });
    // Mid-expansion (t=10.2) the rect mask width is strictly between 0.6 and 1.0.
    const midMask = maskRectAt(chart, 10.2)!;
    expect(midMask[2]).toBeGreaterThan(0.6);
    expect(midMask[2]).toBeLessThan(1.0);
    // Settled at t=11 it fills the whole canvas.
    expect(close(maskRectAt(chart, 11)!, [0, 0, 1, 1], 1e-4)).toBe(true);

    // Reframing a later full-screen stretch clears the mask cleanly.
    const back = framingOps(made, media, canvas, [
      { at: 14, show: [0, 0, 1, 1], over: 0 },
    ], { mediaId: "screen", to: 20 });
    const after = applyOps(made, back.ops);
    const tail = after.tracks[0]!.clips.at(-1) as MediaClip;
    expect(tail.mask).toBeUndefined();
  });

  it("preserves a circular picture mask on a reframe and refuses a conflicting split-screen mask", () => {
    const tl = demo([], 20);
    const mask = { shape: "circle" as const, radius: 0.25, feather: 0, invert: false };
    clip(tl, "screen_0").mask = mask;
    const frame = { at: 0, show: [0.2, 0.2, 0.8, 0.8] as Box, over: 0 };
    expect(clip(applyOps(tl, framingOps(tl, media, canvas, [frame], { mediaId: "screen" }).ops), "screen_0").mask).toEqual(mask);
    expect(() => framingOps(tl, media, canvas, [{ ...frame, region: [0, 0, 0.5, 1] }], { mediaId: "screen" })).toThrow("would replace its mask");
    delete clip(tl, "screen_0").mask;
    clip(tl, "screen_0").keyframes = [{ time: 0, ease: "linear", mask: { progress: 0.3 } }];
    expect(() => framingOps(tl, media, canvas, [frame], { mediaId: "screen" })).toThrow("would replace its mask");
  });

  /** Where an area of the recording plays on the video, laid out as the renderer does it: cropped, mirrored, sized, then placed. */
  const playsAt = (tl: Timeline, time: number, area: Box): Box => {
    const c = tl.tracks[0]!.clips.find(c => c.timelineIn <= time && time < clipEnd(c)) as MediaClip, of = Transform.parse(c.transform);
    const [l, t, r, b] = pictureBox(c, time - c.timelineIn, source, canvas);
    const along = (n: number, before: number, after: number, flip: boolean | undefined) => { const at = (n - before) / (1 - before - after); return flip ? 1 - at : at; };
    const xs = [area[0], area[2]].map(n => l + along(n, of.cropLeft, of.cropRight, of.flipX) * (r - l)).sort((a, b) => a - b);
    const ys = [area[1], area[3]].map(n => t + along(n, of.cropTop, of.cropBottom, of.flipY) * (b - t)).sort((a, b) => a - b);
    return [xs[0]!, ys[0]!, xs[1]!, ys[1]!];
  };

  it("keeps a mirrored shot mirrored, and shows the areas asked for in it", () => {
    for (const mirror of [{ flipX: true }, { flipY: true }, { flipX: true, flipY: true }]) {
      const look = { ...mirror, cornerRadius: 0.05 };
      const tl = demo([10, 15], 20);
      for (const c of tl.tracks[0]!.clips as MediaClip[]) c.transform = Transform.parse(look);
      const framed = (on: Timeline, at: number, show: Box, over: number) => {
        const { ops, frames } = framingOps(on, media, canvas, [{ at, show, over }], { mediaId: "screen" });
        return { on: applyOps(on, ops), frame: frames[0]!.frame };
      };
      const first = framed(tl, 5, [0.05, 0.1, 0.35, 0.4], 1), made = framed(first.on, 9, [0.55, 0.3, 0.9, 0.65], 2);
      for (const c of made.on.tracks[0]!.clips) expect(c.transform).toMatchObject(look);
      // Each move starts from the picture in place, and its frame fills the video once it settles, over the cuts too.
      for (const [time, frame] of [[5, [0, 0, 1, 1]], [7, first.frame], [9, first.frame], [12, made.frame], [18, made.frame]] as Array<[number, Box]>) {
        const at = playsAt(made.on, time, frame);
        expect(close(at, [0, 0, 1, 1], 4e-3), `${JSON.stringify(mirror)} at ${time} s: ${at}`).toBe(true);
      }
    }
  });

  it("leaves a clip's border and shadow out of the stretch, whose picture fills the video", () => {
    const tl = demo([10], 20), bordered = Transform.parse({ scale: 0.7, borderWidth: 12, borderColor: "#FFCC00", shadow: true });
    clip(tl, "screen_1").transform = bordered;
    const { ops } = framingOps(tl, media, canvas, [{ at: 12, show: [0.05, 0.1, 0.35, 0.4], over: 0 }], { mediaId: "screen", to: 16 });
    const [before, framed, after] = applyOps(tl, ops).tracks[0]!.clips.slice(1);
    expect([before!.transform, after!.transform]).toEqual([bordered, bordered]);
    // They lie outside the picture. A border carried along showed as a line at the video's edges.
    for (const outside of ["borderWidth", "borderColor", "shadow"]) expect(framed!.transform).not.toHaveProperty(outside);
  });

  it("places a mirrored shot as it would the same picture filmed the other way round", () => {
    const across = (b: Box): Box => [1 - b[2], b[1], 1 - b[0], b[3]];
    // Where the inset sits, on one side of the video, kept to an area, and through one side of a split screen.
    const asked: Framing[] = [
      { at: 0, show: [0.55, 0.5, 0.8, 0.8] }, { at: 5, show: [0.3, 0.2, 0.6, 0.8], align: "left", over: 1 },
      { at: 8, show: [0.2, 0.1, 0.5, 0.5], within: [0.18, 0.05, 0.9, 0.95], over: 3 }, { at: 16, show: [0.3, 0.1, 0.5, 0.9], region: [0, 0, 0.5, 1], over: 1 },
    ];
    const framed = (flipX: boolean) => {
      const tl = demo([10, 14], 20);
      for (const c of tl.tracks[0]!.clips as MediaClip[]) c.transform = Transform.parse({ flipX });
      const { ops, frames } = framingOps(tl, media, canvas, flipX ? asked.map(f => ({ ...f, show: across(f.show), ...(f.within && { within: across(f.within) }) })) : asked, { mediaId: "screen" });
      return { frames, clips: applyOps(tl, ops).tracks[0]!.clips as MediaClip[] };
    };
    const plain = framed(false), mirror = framed(true);
    mirror.frames.forEach((f, i) => {
      expect(close(across(f.frame), plain.frames[i]!.frame, 2e-4), `framing ${i}: ${f.frame} mirrors ${plain.frames[i]!.frame}`).toBe(true);
      expect(f.hidden).toBeCloseTo(plain.frames[i]!.hidden, 3);
    });
    // The same size and place on the video, cropped on the other side.
    mirror.clips.forEach((c, i) => {
      const of = plain.clips[i]!, was = of.transform!, now = c.transform!;
      expect(now.flipX, c.id).toBe(true);
      expect(close([now.cropLeft, now.cropTop, now.cropRight, now.cropBottom], [was.cropRight, was.cropTop, was.cropLeft, was.cropBottom], 2e-4), c.id).toBe(true);
      const poses = (of: MediaClip) => [of.transform!, ...of.keyframes!.map(k => k.transform)].flatMap(p => [p.x!, p.y!, p.scale!]);
      expect(poses(c)).toHaveLength(poses(of).length);
      poses(c).forEach((n, k) => expect(n, `${c.id} pose value ${k}`).toBeCloseTo(poses(of)[k]!, 2));
      expect(c.mask).toEqual(of.mask);
    });
  });

  it("refuses to reframe a turned clip instead of setting it upright", () => {
    const frame = { at: 0, show: [0.2, 0.2, 0.6, 0.6] as Box };
    const turned: Array<Partial<MediaClip>> = [
      { transform: Transform.parse({ rotation: 3 }) },
      { keyframes: [{ time: 0, transform: {}, ease: "linear" }, { time: 10, transform: { rotation: 3 }, ease: "linear" }] },
    ];
    for (const how of turned) {
      const tl = demo([10], 20);
      Object.assign(clip(tl, "screen_1"), how);
      expect(() => framingOps(tl, media, canvas, [frame], { mediaId: "screen" })).toThrow("Clip screen_1 is turned");
      // The stretch before it can be framed.
      expect(framingOps(tl, media, canvas, [frame], { mediaId: "screen", to: 10 }).clips).toBe(1);
    }
  });

  it("preserves a smooth move across a continuous split when re-framing, while still cutting on over: 0 or a source jump", () => {
    const tl = emptyTimeline(createProject("ReFrameContinuous").id);
    tl.tracks[0]!.clips.push(makeMediaClip("camera", 44.64, 65, 0, { id: "cam_0" }));

    // First pass: splits at 0.4 s and glides smoothly from full-frame into a zoomed side-shift.
    const pass1 = framingOps(tl, media, canvas, [
      { at: 0.4, show: [0.24, 0, 1, 0.76], over: 0.75, ease: [0.3, 0, 0.2, 1] },
      { at: 7.72, show: [0, 0, 1, 1], over: 0.75, ease: [0.3, 0, 0.2, 1] },
    ], { mediaId: "camera", to: 8.47 });
    const afterPass1 = applyOps(tl, pass1.ops);
    expect(pass1.frames[0]!.arrives).toBe("move");

    // Second pass (e.g. revising the opening graphic to extend its hold): starts right on the continuous split at 0.4 s.
    const pass2 = framingOps(afterPass1, media, canvas, [
      { at: 0.4, show: [0.24, 0, 1, 0.76], over: 0.75, ease: [0.3, 0, 0.2, 1] },
      { at: 17.6, show: [0, 0, 1, 1], over: 0.75, ease: [0.3, 0, 0.2, 1] },
    ], { mediaId: "camera", to: 18.35 });
    expect(pass2.frames[0]!.arrives).toBe("move");
    expect(pass2.frames[0]!.settles).toBeCloseTo(1.15, 3);
    const afterPass2 = applyOps(afterPass1, pass2.ops);
    // At 0.4 s (start of the split), framing still matches the wide frame before it — no hard-cut jump.
    expect(close(frameShown(afterPass2.tracks[0]!.clips[1] as MediaClip, 0, source, canvas)!, [0, 0, 1, 1], 4e-3)).toBe(true);
    // Mid-glide (0.4 + 0.375) is strictly between full-frame and target; settled at 1.15 matches the target.
    const mid = frameShown(afterPass2.tracks[0]!.clips[1] as MediaClip, 0.375, source, canvas)!;
    expect(mid[0]).toBeGreaterThan(0.05);
    expect(mid[0]).toBeLessThan(0.22);
    expect(close(frameShown(afterPass2.tracks[0]!.clips[1] as MediaClip, 0.75, source, canvas)!, [0.24, 0, 1, 0.76], 4e-3)).toBe(true);

    // Explicit over: 0 on that same continuous split still produces a straight cut.
    const cutPass = framingOps(afterPass1, media, canvas, [
      { at: 0.4, show: [0.24, 0, 1, 0.76], over: 0 },
    ], { mediaId: "camera", to: 8.47 });
    expect(cutPass.frames[0]!.arrives).toBe("cut");

    // Across a real source-jump cut (sourceOut != sourceIn), starting at the cut still cuts cleanly even with over > 0.
    const jumped = emptyTimeline(createProject("JumpCut").id);
    jumped.tracks[0]!.clips.push(
      makeMediaClip("camera", 0, 5, 0, { id: "c0" }),
      makeMediaClip("camera", 9, 20, 5, { id: "c1" }),
    );
    const onJump = framingOps(jumped, media, canvas, [
      { at: 5, show: [0.24, 0, 1, 0.76], over: 0.75 },
    ], { mediaId: "camera", to: 12 });
    expect(onJump.frames[0]!.arrives).toBe("cut");

    // A side alignment can make space on the new shot without borrowing the old shot's pose.
    const side = framingOps(jumped, media, canvas, [
      { at: 5, show: [0.35, 0.04, 0.65, 0.9], align: "left", over: 0.75 },
    ], { mediaId: "camera", to: 12 });
    expect(side.frames[0]).toMatchObject({ arrives: "move", settles: 5.75 });
    expect(close(shownAt(applyOps(jumped, side.ops), 5)!, shownAt(jumped, 5)!)).toBe(true);
  });

  it("rejects invalid region bounds", () => {
    const tl = demo([], 20);
    expect(() => framingOps(tl, media, canvas, [{ at: 0, show: [0, 0, 1, 1], region: [0.7, 0, 0.5, 1], over: 0 }], { mediaId: "screen" }))
      .toThrow(/framings\[0\]\.region needs right greater than left/);
    expect(() => framingOps(tl, media, canvas, [{ at: 0, show: [0, 0, 1, 1], region: [0, 0, 1.2, 1], over: 0 }], { mediaId: "screen" }))
      .toThrow(/framings\[0\]\.region must stay within/);
  });
});

describe("coverOnText", () => {
  const inset: Box = [0.755, 0.675, 0.985, 0.965];
  /** A line of 72 letters, as wide as a page's column, that ends `past` letters under the inset's left side. */
  const line = (past: number, top = 0.7) => {
    const letter = 0.7 / 72, right = inset[0] + past * letter;
    return { text: "x".repeat(72), box: [right - 0.7, top, right, top + 0.035] };
  };
  const on = (l: { text?: string; box: number[] }) => coverOnText([0, 0, 1, 1], [inset], [l]);

  it("counts a long line whose last letters run under the inset", () => {
    expect(on(line(2))).toBe(true);
    expect(on(line(1))).toBe(true);
  });

  it("leaves out a line that stops at the inset's side, passes above it or only grazes its top", () => {
    expect(on(line(0))).toBe(false);
    expect(on(line(0.5))).toBe(false);
    expect(on(line(30, 0.6))).toBe(false);
    expect(on(line(2, inset[1] - 0.03))).toBe(false);
  });

  it("goes by the share hidden for a line without its words", () => {
    expect(on({ box: line(2).box })).toBe(false);
    expect(on({ box: line(6).box })).toBe(true);
  });

  it("counts letters on the video, wherever the frame sits on the page", () => {
    const column = { text: "x".repeat(72), box: [0.44, 0.5, 0.67, 0.51] };
    expect(coverOnText([0.32, 0.24, 0.78, 0.7], [[0.75, 0.5, 0.98, 0.79]], [column])).toBe(true);
    expect(coverOnText([0.34, 0.24, 0.8, 0.7], [[0.75, 0.5, 0.98, 0.79]], [column])).toBe(false);
  });
});

describe("moveSize", () => {
  it("says how much a move zooms and shifts, so a barely-there reframe shows as one", () => {
    // The Benchmarks table, reframed across a jump cut from 71% of the width to 70%: a 1.4% zoom the viewer barely sees.
    expect(moveSize([10, 5, 81, 76], [11, 5.5, 81, 75.5])).toEqual({ zoom: 1.4, shift: 0.7 });
    expect(moveSize([0, 0, 100, 100], [25, 25, 75, 75])).toEqual({ zoom: 100, shift: 0 });
    expect(moveSize([25, 25, 75, 75], [0, 0, 100, 100])).toEqual({ zoom: -50, shift: 0 });
    expect(moveSize([], [0, 0, 100, 100])).toEqual({});
  });
});
