import { describe, expect, it } from "vitest";
import { DialogueRangeRequest, DialogueScanRequest, DialogueWindowRequest, InspectionReviewRequest, PictureActivityRequest, RepeatAuditRequest, SheetRequest, SourceAudioRequest, WATCH_SLOWEST, WatchClipRequest } from "./inspection.js";

const ok = (schema: { safeParse(v: unknown): { success: boolean } }, value: unknown) => schema.safeParse(value).success;
const reason = (schema: { safeParse(v: unknown): { success: boolean; error?: { issues: Array<{ message: string }> } } }, value: unknown) =>
  schema.safeParse(value).error?.issues.map(i => i.message).join("; ");

describe("a contact sheet request", () => {
  it("defaults to nine evenly spaced frames", () => {
    expect(SheetRequest.parse({ mediaId: "m1", from: 0, to: 30 })).toEqual({ mediaId: "m1", from: 0, to: 30, count: 9, mode: "uniform" });
  });

  it("is of a source or a version of the cut, never both", () => {
    expect(ok(SheetRequest, { from: 0, to: 30 })).toBe(true);
    expect(ok(SheetRequest, { version: "v1", from: 0, to: 30 })).toBe(true);
    expect(reason(SheetRequest, { mediaId: "m1", version: "v1", from: 0, to: 30 })).toBe("Choose source mediaId or timeline version");
  });

  it("covers a positive window of any length with evenly spaced frames, two minutes for shot changes and twelve seconds for screen activity", () => {
    // Six frames across 102–320 s of a screen recording, to survey it, were refused six times at two minutes (2026-11-30).
    expect(ok(SheetRequest, { mediaId: "m1", from: 102, to: 320, count: 6 })).toBe(true);
    expect(reason(SheetRequest, { from: 10, to: 10 })).toBe("Choose a window that ends after it starts");
    expect(reason(SheetRequest, { from: 10, to: 5 })).toBe("Choose a window that ends after it starts");
    expect(ok(SheetRequest, { from: 10, to: 130, mode: "scene" })).toBe(true);
    expect(reason(SheetRequest, { from: 10, to: 130.5, mode: "scene" })).toBe("Look for shot changes in windows up to 120 seconds");
    expect(ok(SheetRequest, { from: 10, to: 22, mode: "activity" })).toBe(true);
    expect(reason(SheetRequest, { from: 10, to: 22.5, mode: "activity" })).toBe("Check screen activity in windows up to twelve seconds");
    expect(ok(SheetRequest, { from: 10, to: 22.5, mode: "scene" })).toBe(true);
  });

  it("takes one to twelve frames and a focus inside the window", () => {
    expect(ok(SheetRequest, { from: 0, to: 30, count: 6 })).toBe(true);
    // Two frames either side of a moment are a sheet too: passes asked for two and three and were refused (2026-11-15).
    expect(ok(SheetRequest, { from: 134, to: 135, count: 2 })).toBe(true);
    // One frame is a single moment: passes asked for one and were refused (2026-11-30).
    expect(ok(SheetRequest, { from: 0, to: 30, count: 1 })).toBe(true);
    expect(ok(SheetRequest, { from: 0, to: 30, count: 0 })).toBe(false);
    expect(ok(SheetRequest, { from: 0, to: 30, count: 12 })).toBe(true);
    for (const count of [13, 7.5]) expect(ok(SheetRequest, { from: 0, to: 30, count }), String(count)).toBe(false);
    expect(ok(SheetRequest, { from: 10, to: 30, focus: 10 })).toBe(true);
    expect(reason(SheetRequest, { from: 10, to: 30, focus: 30 })).toBe("Focus must be within the window");
    expect(reason(SheetRequest, { from: 10, to: 30, focus: 9.9 })).toBe("Focus must be within the window");
    expect(ok(SheetRequest, { from: -1, to: 30 })).toBe(false);
    expect(ok(SheetRequest, { from: 0, to: Infinity })).toBe(false);
  });
});

describe("the other inspection requests", () => {
  it("measure picture activity in one to twenty-four source windows of up to two minutes", () => {
    const window = { mediaId: "m1", from: 0, to: 120 };
    expect(ok(PictureActivityRequest, { windows: [window] })).toBe(true);
    expect(ok(PictureActivityRequest, { windows: Array(24).fill(window) })).toBe(true);
    expect(ok(PictureActivityRequest, { windows: Array(25).fill(window) })).toBe(false);
    expect(ok(PictureActivityRequest, { windows: [] })).toBe(false);
    expect(reason(PictureActivityRequest, { windows: [{ ...window, to: 120.1 }] })).toBe("Choose a positive window up to 120 seconds");
    expect(ok(PictureActivityRequest, { windows: [{ ...window, mediaId: "" }] })).toBe(false);
  });

  it("audition up to sixty seconds of a source, of the mix or one confirmed voice", () => {
    expect(ok(SourceAudioRequest, { mediaId: "m1", from: 2, to: 62 })).toBe(true);
    // 70.1 - 10.1 is a hair over 60 in floating point: an exact sixty-second window still counts.
    expect(ok(SourceAudioRequest, { mediaId: "m1", from: 10.1, to: 70.1 })).toBe(true);
    expect(ok(SourceAudioRequest, { mediaId: "m1", from: 2, to: 10, voice: "other voices" })).toBe(true);
    expect(reason(SourceAudioRequest, { mediaId: "m1", from: 2, to: 62.1 })).toBe("Choose a source audio window up to 60 seconds");
    expect(reason(SourceAudioRequest, { mediaId: "m1", from: 2, to: 2 })).toBe("Choose a source audio window up to 60 seconds");
    expect(ok(SourceAudioRequest, { mediaId: "m1", from: 2, to: 10, voice: "guest" })).toBe(false);
  });

  it("read dialogue in a positive source range: any length to scan for a task, up to a minute for one window", () => {
    expect(ok(DialogueRangeRequest, { mediaId: "m1", from: 0, to: 3600 })).toBe(true);
    expect(reason(DialogueRangeRequest, { mediaId: "m1", from: 5, to: 5 })).toBe("Choose a positive source range");
    // The voice picker belongs to auditions only.
    expect(DialogueRangeRequest.parse({ mediaId: "m1", from: 0, to: 9, voice: "me" })).toEqual({ mediaId: "m1", from: 0, to: 9 });
    expect(ok(DialogueScanRequest, { mediaId: "m1", from: 0, to: 3600, taskId: "t1", startedAt: "2026-01-01T00:00:00Z" })).toBe(true);
    expect(ok(DialogueScanRequest, { mediaId: "m1", from: 0, to: 3600 })).toBe(false);
    expect(ok(DialogueScanRequest, { mediaId: "m1", from: 0, to: 3600, taskId: "t1", startedAt: "yesterday" })).toBe(false);
    expect(ok(DialogueWindowRequest, { mediaId: "m1", from: 30, to: 90 })).toBe(true);
    expect(ok(DialogueWindowRequest, { mediaId: "m1", from: 30, to: 38, keptSide: {} })).toBe(true);
    expect(reason(DialogueWindowRequest, { mediaId: "m1", from: 30, to: 38.1, keptSide: {} })).toBe("A kept-side reading covers up to 8 seconds");
    expect(reason(DialogueWindowRequest, { mediaId: "m1", from: 30, to: 90.5 })).toBe("Choose up to sixty source seconds");
    expect(ok(DialogueWindowRequest, { mediaId: "m1", from: 30, to: 90, taskId: "" })).toBe(false);
  });

  it("review a cut at its start with a second and a half either side unless told otherwise", () => {
    expect(InspectionReviewRequest.parse({ changeId: "chg_1" })).toEqual({ changeId: "chg_1", index: 0, edge: "start", handles: 1.5, includeAudio: false });
    expect(ok(InspectionReviewRequest, { changeId: "chg_1", index: 3, edge: "end", handles: 3, includeAudio: true })).toBe(true);
    for (const bad of [{ changeId: "" }, { changeId: "c", index: -1 }, { changeId: "c", index: 1.5 }, { changeId: "c", handles: 0.2 }, { changeId: "c", handles: 3.5 }, { changeId: "c", edge: "middle" }]) {
      expect(ok(InspectionReviewRequest, bad), JSON.stringify(bad)).toBe(false);
    }
  });

  it("watch clips allow slow motion up to 30x within the 30-minute played limit", () => {
    expect(WATCH_SLOWEST).toBe(30);
    expect(ok(WatchClipRequest, { from: 45.5, to: 46.5, slow: 30 })).toBe(true);
    expect(ok(WatchClipRequest, { from: 0, to: 60, slow: 30 })).toBe(true);
    expect(ok(WatchClipRequest, { from: 0, to: 61, slow: 30 })).toBe(false);
    expect(ok(WatchClipRequest, { from: 0, to: 1, slow: 31 })).toBe(false);
  });
});

// The closing check sends every finding on the picture itself: a long or very fast-cut video has hundreds.
it("takes a closing check's picture findings however many a long video has", () => {
  const findings = Array.from({ length: 2400 }, (_, i) => ({ id: `returnFraming:${i}`, kind: "returnFraming", from: i, to: i + 0.5 }));
  expect(RepeatAuditRequest.parse({ version: "v1", pictures: { version: "v1", findings } }).pictures!.findings).toHaveLength(2400);
});
