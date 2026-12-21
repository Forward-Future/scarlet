import { describe, expect, it } from "vitest";
import { applyOps, emptyTimeline, type MediaAsset, type TimelineOp } from "@scarlet/timeline";
import { picturesOn } from "./brief-pictures.js";
import { pagesOpen } from "./pages-open.js";
import { recordingPlaces } from "./reads-shown.js";
import type { ScreenLine } from "./screen-reading.js";

const canvas = { width: 1920, height: 1080 };
const media = [{ id: "camera", kind: "video" }, { id: "screen", kind: "video" }, { id: "still", kind: "image" }, { id: "card", kind: "graphic", hasAlpha: true }]
  .map(m => ({ name: m.id, width: 1920, height: 1080, ...m })) as unknown as MediaAsset[];
const clip = (trackId: string, id: string, mediaId: string, sourceIn: number, timelineIn: number, seconds: number, transform?: object): TimelineOp =>
  ({ op: "addClip", trackId, clip: { id, kind: "media", mediaId, sourceIn, sourceOut: sourceIn + seconds, timelineIn, ...(transform && { transform }) } }) as TimelineOp;
// The camera is heard for 60 s from its 100 s mark, over a screen recording that runs 2 s ahead of it.
const edit = (...ops: TimelineOp[]) => applyOps(emptyTimeline("p"), [
  { op: "addTrack", track: { id: "under", kind: "video", name: "Screen", clips: [] } },
  { op: "addTrack", track: { id: "cam", kind: "video", name: "Camera", clips: [] } },
  { op: "addTrack", track: { id: "over", kind: "video", name: "Over", clips: [] } },
  clip("under", "s", "screen", 102, 0, 60), clip("cam", "c", "camera", 100, 0, 60), ...ops]);
const bar = (text: string, start: number, end: number, top = 0.05): ScreenLine => ({ start, end, text, box: [0.2, top, 0.5, top + 0.02] });
const REPORT = "lab.example.org/blog/our-report/#findings", lines = [bar(REPORT, 102, 142), bar("google.com/search?q=what+came+next&oq=what", 142, 162)];
const open = (tl: ReturnType<typeof edit>, text: ScreenLine[] = lines, looking = true) => pagesOpen([{ mediaId: "screen", lines: text, from: 101, to: 163 }],
  recordingPlaces(tl, ["screen"], new Set(["camera"])), { start: 0, end: 60 }, looking ? picturesOn(tl, media, canvas) : undefined);

describe("the pages a recording had open", () => {
  it("says when the picture left a page that stayed open, and which was never shown", () => {
    // The report is over the camera for its first 25 s of 40.
    expect(open(edit(clip("over", "o", "screen", 102, 0, 25)))).toEqual([
      { mediaId: "screen", page: "lab.example.org/blog/our-report", open: [[0, 40]], away: [[25, 40]] },
      { mediaId: "screen", page: "google.com/search?q=what+came+next", open: [[40, 60]], away: [[40, 60]] }]);
  });

  it("counts a recording as on picture beside the camera and under a card, and not under a still that fills the video", () => {
    const beside = edit(clip("over", "o", "screen", 102, 0, 40, { cropRight: 0.4, x: 0.2 }), { op: "addTrack", track: { id: "top", kind: "video", name: "Top", clips: [] } },
      clip("top", "k", "card", 0, 5, 10), clip("top", "i", "still", 0, 20, 6));
    expect(open(beside)[0]).toMatchObject({ page: "lab.example.org/blog/our-report", away: [[20, 26]] });
  });

  it("goes by the page a clip shows, not by the recording alone: a cutaway to another moment leaves the page open then away", () => {
    const [report, search] = open(edit(clip("over", "o", "screen", 102, 0, 40), clip("over", "x", "screen", 110, 45, 5)));
    expect(report).toMatchObject({ open: [[0, 40]] });
    expect(report).not.toHaveProperty("away");
    expect(search).toMatchObject({ away: [[40, 60]] });
  });

  it("takes one page's address for one, however it is read and wherever on the page it is, and passes over a tab flicked past", () => {
    const read = [bar(REPORT, 102, 115), bar("mail.example.com/inbox", 115, 116), bar("www.lab.examp1e.org/bIog/our-report?s=20", 116, 142)];
    expect(open(edit(), read, false)).toEqual([
      { mediaId: "screen", page: "lab.example.org/blog/our-report", open: [[0, 41]] }, { mediaId: "screen", open: [[41, 60]] }]);
  });

  it("reads the bar of the window on top, and says nothing of a recording that shows no address", () => {
    const under = bar("meet.example.com/abc", 102, 162, 0.2);
    expect(open(edit(), [...lines, under], false).map(p => p.page)).toEqual(["lab.example.org/blog/our-report", "google.com/search?q=what+came+next"]);
    expect(open(edit(), [{ ...bar("Our findings, in full", 102, 162) }])).toEqual([]);
  });

  it("doesn't take a link in a chat or in notes for the page: a browser's bar shows one address after another at one height", () => {
    const pages = [bar(REPORT, 102, 112), bar("other.example.com/news", 112, 122), bar("maps.example.net/here", 122, 132)];
    expect(open(edit(), [...pages, bar("https://video.example.com/watch?v=abcdefgh", 132, 162, 0.16)], false)).toEqual([
      { mediaId: "screen", page: "lab.example.org/blog/our-report", open: [[0, 10]] }, { mediaId: "screen", page: "other.example.com/news", open: [[10, 20]] },
      { mediaId: "screen", page: "maps.example.net/here", open: [[20, 31]] }, { mediaId: "screen", open: [[31, 60]] }]);
    // Two pages at two heights: a window moved halfway through shows its bar at both.
    expect(open(edit(), [bar(REPORT, 102, 132), bar("other.example.com/news", 133, 162, 0.16)], false).map(p => p.page)).toEqual(["lab.example.org/blog/our-report", "other.example.com/news"]);
  });
});
