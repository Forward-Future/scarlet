import { describe, expect, it } from "vitest";
import { applyOps, emptyTimeline, type MediaAsset, type TimelineOp } from "@scarlet/timeline";
import { picturesShown } from "./brief-pictures.js";
import { layoutEvidence, screensBeside } from "./layout-evidence.js";
import { timelineWords } from "./timeline-perception.js";

const settings = { width: 1920, height: 1080 };
const media = [{ id: "cam", name: "talk.mov", kind: "video" }, { id: "scr", name: "screen.mov", kind: "video", duration: 90 }, { id: "still", name: "page.png", kind: "image" },
  { id: "card", name: "Card.mov", kind: "graphic", hasAlpha: true, graphic: { source: "card.html", opaqueShare: 0.2, box: [0.5, 0.2, 0.9, 0.7] } },
  { id: "mark", name: "Underline.mov", kind: "graphic", hasAlpha: true, graphic: { source: "mark.html", opaqueShare: 0.004, box: [0.2, 0.4, 0.6, 0.42] } }]
  .map(m => ({ width: 1920, height: 1080, ...m })) as unknown as MediaAsset[];
const clip = (trackId: string, mediaId: string, sourceIn: number, timelineIn: number, seconds: number, transform?: object): TimelineOp =>
  ({ op: "addClip", trackId, clip: { id: `${trackId}-${mediaId}-${timelineIn}`, kind: "media", mediaId, sourceIn, sourceOut: sourceIn + seconds, timelineIn, ...(transform && { transform }) } }) as TimelineOp;
const edit = (...ops: TimelineOp[]) => applyOps(emptyTimeline("p"), [
  ...["screen", "camera", "over", "top"].map((id): TimelineOp => ({ op: "addTrack", track: { id, kind: "video", name: id, clips: [] } })), ...ops]);
const corner = { scale: 0.25, x: 0.35, y: 0.35 };

describe("what is on picture through an edit", () => {
  it("lists each stretch's pictures by their share of the video, the largest first", () => {
    const tl = edit(clip("camera", "cam", 0, 0, 10), clip("screen", "scr", 10, 10, 20), clip("camera", "cam", 10, 10, 20, corner), clip("camera", "cam", 30, 30, 10), clip("over", "card", 0, 30, 6));
    expect(picturesShown(tl, media, settings)).toEqual([
      { from: 0, to: 10, pictures: [{ name: "talk.mov", share: 100 }] },
      { from: 10, to: 30, pictures: [{ name: "screen.mov", share: 100 }, { name: "talk.mov", share: 6 }] },
      // A see-through card counts for the box its solid part sits in, not the whole of its picture.
      { from: 30, to: 36, pictures: [{ name: "talk.mov", share: 100 }, { name: "Card.mov", share: 20 }] },
      { from: 36, to: 40, pictures: [{ name: "talk.mov", share: 100 }] }]);
  });

  it("leaves out what is under a picture that fills the video, a mark on the page, a punch-in and a flash", () => {
    const tl = edit(clip("camera", "cam", 0, 0, 8), clip("camera", "cam", 8, 8, 12, { scale: 1.2 }), clip("over", "still", 0, 10, 5), clip("top", "mark", 0, 11, 2), clip("over", "still", 0, 17, 0.4));
    expect(picturesShown(tl, media, settings)).toEqual([
      { from: 0, to: 10, pictures: [{ name: "talk.mov", share: 100 }] },
      { from: 10, to: 15, pictures: [{ name: "page.png", share: 100 }] },
      { from: 15, to: 17, pictures: [{ name: "talk.mov", share: 100 }] },
      { from: 17.5, to: 20, pictures: [{ name: "talk.mov", share: 100 }] }]);
  });
});

it("hands a layout check the recordings by name, the pages open and the words by the second", () => {
  const tl = edit(clip("camera", "cam", 0, 0, 20), clip("over", "scr", 0, 0, 12));
  const said = "Here is what the report says about the year. It was a good one, and it goes on for a while.".split(" ").map((text, i) => ({ text, start: i * 0.6, end: i * 0.6 + 0.5 }));
  const words = timelineWords(tl, new Map([["cam", said]])), screens = screensBeside(tl, media, words);
  expect(screens.sources).toEqual([{ id: "scr", from: 0, to: expect.closeTo(14) }]);
  const bar = { text: "lab.example.org/report", start: 0, end: 90, box: [0.2, 0.05, 0.5, 0.07] as const };
  expect(layoutEvidence(tl, { media, settings }, words, screens, [{ mediaId: "scr", lines: [{ ...bar, box: [...bar.box] }], from: 0, to: 90 }])).toEqual({
    recordings: [{ name: "talk.mov", heard: true }, { name: "screen.mov" }],
    shown: [{ from: 0, to: 12, pictures: [{ name: "screen.mov", share: 100 }] }, { from: 12, to: 20, pictures: [{ name: "talk.mov", share: 100 }] }],
    pages: [{ recording: "screen.mov", page: "lab.example.org/report", open: [[0, 20]], away: [[12, 20]] }],
    words: ["0.0 Here is what the report says about the year.", "5.4 It was a good one, and it goes on for a while."],
  });
});
