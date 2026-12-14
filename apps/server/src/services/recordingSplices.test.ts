import { expect, it } from "vitest";
import { createProject, emptyTimeline, makeMediaClip, makeTrack, type MediaClip } from "@scarlet/timeline";
import { recordingSplices } from "./recordingSplices.js";

function fixture(...clips: MediaClip[]) {
  const project = createProject("Review", { fps: 30 });
  for (const id of ["cam", "screen", "other", "card"]) {
    project.media.push({ id, name: id, path: id, kind: id === "card" ? "graphic" : "video", fps: 60 });
  }
  const head = emptyTimeline(project.id);
  const track = makeTrack("video", "Inserts");
  head.tracks.push(track);
  track.clips = clips;
  const measure = (scope = [{ start: 0, end: 100 }]) => recordingSplices(head, project, scope, new Set(["cam"]));
  return { head, track, measure };
}

it("reports skipped and repeated source footage on adjoining frames in timeline order", () => {
  const { measure } = fixture(makeMediaClip("screen", 6, 7, 4), makeMediaClip("screen", 9, 11, 2),
    makeMediaClip("screen", 3, 4.9999, 0));
  expect(measure()).toEqual({ total: 2, joins: [
    { at: 2, mediaId: "screen", fromSource: 5, toSource: 9 },
    { at: 4, mediaId: "screen", fromSource: 11, toSource: 6 },
  ] });
  expect(measure([{ start: 2, end: 4 }])).toBeUndefined();
  expect(measure([{ start: 1, end: 3 }, { start: 5, end: 8 }])?.total).toBe(1);
  expect(measure([])).toBeUndefined();
});

it("uses playback boundaries for reversed, retimed and frozen recordings", () => {
  const { measure } = fixture(
    makeMediaClip("screen", 3, 7, 1, { speed: 2, reverse: true }),
    makeMediaClip("screen", 8, 9, 3, { freezeFrame: true }),
    makeMediaClip("screen", 6, 8, 4, { reverse: true }),
    makeMediaClip("screen", 7, 11, 6, { reverse: true }));
  expect(measure()?.joins).toEqual([
    { at: 3, mediaId: "screen", fromSource: 3, toSource: 8 },
    { at: 6, mediaId: "screen", fromSource: 6, toSource: 11 },
  ]);
});

it("distinguishes a source-frame skip from a continuous split, subframe rounding or a gap in playback", () => {
  const { measure } = fixture(
    makeMediaClip("screen", 0, 2, 0), makeMediaClip("screen", 2, 3, 2),
    makeMediaClip("screen", 3.001, 4.001, 3), makeMediaClip("screen", 4.001 + 1 / 60, 5, 4),
    makeMediaClip("screen", 9, 10, 6));
  expect(measure()?.joins).toEqual([{ at: 4, mediaId: "screen", fromSource: 4.001, toSource: 4.018 }]);
});

it("excludes base footage, other recordings, hidden pictures and different tracks or layers", () => {
  const pair = (id: string) => [makeMediaClip(id, 1, 2, 0), makeMediaClip(id, 4, 5, 1)];
  const { head, track, measure } = fixture(...pair("cam"), ...pair("card"));
  head.tracks[0]!.clips = pair("screen");
  head.tracks[1]!.clips = pair("screen");
  head.tracks.push({ ...makeTrack("video", "Hidden"), hidden: true, clips: pair("screen") });
  expect(measure()).toBeUndefined();
  const next = makeMediaClip("screen", 3, 4, 1);
  track.clips = [makeMediaClip("screen", 0, 1, 0), makeMediaClip("other", 5, 6, 1),
    { ...next, enabled: false }, { ...next, opacity: 0 }, { ...next, pictureLayer: 1 }];
  head.tracks.push({ ...makeTrack("video", "Other"), clips: [next] });
  expect(measure()).toBeUndefined();
});

it("bounds the sample and keeps the first and last joins", () => {
  const { measure } = fixture(...Array.from({ length: 41 }, (_, i) => makeMediaClip("screen", 2 * i, 2 * i + 1, i)));
  const result = measure()!;
  expect(result.total).toBe(40);
  expect(result.joins).toHaveLength(16);
  expect(result.joins[0]?.at).toBe(1);
  expect(result.joins.at(-1)?.at).toBe(40);
});
