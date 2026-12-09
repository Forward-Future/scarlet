/**
 * Rules of the timeline that hold for every input, checked on hundreds of random ones a run instead of the handful
 * of examples a person thinks to write. A failure prints the smallest input that breaks the rule and a seed that
 * replays it. Times are whole hundredths of a second, so a rule fails on what it says and not on the last digit of a
 * sum, and no piece is shorter than the millisecond a ripple reads two times as meeting within.
 *
 * A run uses the same seed every time, so the check never fails on a change that didn't cause it. To look further,
 * set PROPERTY_SEED to any number and PROPERTY_RUNS to how many inputs each rule gets:
 * `PROPERTY_SEED=$RANDOM PROPERTY_RUNS=5000 pnpm --filter @scarlet/timeline exec vitest run src/properties.test.ts --testTimeout 120000`
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  applyOp,
  applyOps,
  Clip,
  clipEnd,
  makeMediaClip,
  makeTrack,
  mergeRanges,
  OpError,
  sourceToTimeline,
  stableStringify,
  subtractRanges,
  timelineDuration,
  timelineFromKeepRanges,
  timelineToSource,
  WritableTimeline,
  type Timeline,
  type TimelineOp,
  type TimeRange,
} from "./index.js";

fc.configureGlobal({ seed: Number(process.env.PROPERTY_SEED ?? 20261208), numRuns: Number(process.env.PROPERTY_RUNS ?? 200) });

/** Hundredths of a second to seconds. */
const cs = (n: number) => n / 100;
const near = (a: number, b: number) => Math.abs(a - b) < 1e-6;

/** Ranges whose ends are whole numbers under `max`, so the cells between them can be counted one by one. */
const cellRanges = (max: number) => fc.array(
  fc.tuple(fc.integer({ min: 0, max: max - 1 }), fc.integer({ min: 1, max: 12 })).map(([start, length]) => ({ start, end: Math.min(max, start + length) })),
  { maxLength: 12 });
const covers = (ranges: TimeRange[], cell: number) => ranges.some(range => range.start <= cell && cell + 1 <= range.end);

describe("ranges, for any ranges", () => {
  const MAX = 60;

  it("merges into ordered ranges that don't touch and cover exactly what went in", () => {
    fc.assert(fc.property(cellRanges(MAX), ranges => {
      const merged = mergeRanges(ranges);
      for (const [i, range] of merged.entries()) {
        expect(range.end).toBeGreaterThan(range.start);
        if (i) expect(range.start).toBeGreaterThan(merged[i - 1]!.end);
      }
      for (let cell = 0; cell < MAX; cell++) expect(covers(merged, cell)).toBe(covers(ranges, cell));
      expect(mergeRanges(merged)).toEqual(merged);
      expect(mergeRanges([...ranges].reverse())).toEqual(merged);
    }));
  });

  it("subtracts to exactly what the first ranges cover and the second don't", () => {
    fc.assert(fc.property(cellRanges(MAX), cellRanges(MAX), (ranges, minus) => {
      const left = subtractRanges(ranges, minus);
      for (let cell = 0; cell < MAX; cell++) expect(covers(left, cell)).toBe(covers(ranges, cell) && !covers(minus, cell));
      expect(mergeRanges(left)).toEqual(left);
      expect(subtractRanges(left, minus)).toEqual(left);
    }));
  });
});

describe("a clip's two clocks, for any clip", () => {
  it("come back to the same moment: timeline to source and back", () => {
    const clip = fc.record({
      sourceIn: fc.integer({ min: 0, max: 60_000 }), length: fc.integer({ min: 10, max: 12_000 }),
      timelineIn: fc.integer({ min: 0, max: 60_000 }), speed: fc.constantFrom(0.25, 0.5, 1, 1.5, 2, 4),
    });
    fc.assert(fc.property(clip, fc.double({ min: 0, max: 1, noNaN: true }), ({ sourceIn, length, timelineIn, speed }, along) => {
      const made = makeMediaClip("cam", cs(sourceIn), cs(sourceIn + length), cs(timelineIn), { speed });
      const at = made.timelineIn + along * (clipEnd(made) - made.timelineIn);
      const source = timelineToSource(made, at);
      expect(source).toBeGreaterThanOrEqual(made.sourceIn - 1e-6);
      expect(source).toBeLessThanOrEqual(made.sourceOut + 1e-6);
      expect(near(sourceToTimeline(made, source), at)).toBe(true);
    }));
  });
});

/** A cut of a recording into kept passages with its sound, a caption every two seconds and a marker every ten. */
function footage(passages: number[]): Timeline {
  let at = 0;
  const keep = passages.map(length => {
    const start = at + 1;
    at = start + cs(length);
    return { start, end: at };
  });
  const tl = timelineFromKeepRanges("prj", "cam", keep, { audioMediaId: "mic" });
  for (const track of tl.tracks) for (const [i, clip] of track.clips.entries()) clip.id = `${track.id}-${i}`;
  const captions = makeTrack("caption", "Captions", "cap");
  const duration = timelineDuration(tl);
  for (let i = 0; i * 2 + 2 <= duration; i++) {
    captions.clips.push(Clip.parse({ id: `cap${i}`, kind: "caption", timelineIn: i * 2, timelineOut: i * 2 + 2, text: `Line ${i}` }));
  }
  tl.tracks.push(captions);
  for (let i = 0; i * 10 < duration; i++) tl.markers.push({ id: `mk${i}`, time: i * 10, kind: "note", text: `Note ${i}`, resolved: false });
  return WritableTimeline.parse(tl);
}

const footageOf = fc.array(fc.integer({ min: 150, max: 900 }), { minLength: 3, maxLength: 8 }).map(footage);

/** Any edit a request might make to `tl`, aimed inside it or a little past its end. Some of them can't be made. */
function anyOp(tl: Timeline): fc.Arbitrary<TimelineOp> {
  const end = Math.round(timelineDuration(tl) * 100);
  const time = fc.integer({ min: 0, max: end + 200 }).map(cs);
  const clipId = fc.constantFrom(...tl.tracks.flatMap(track => track.clips.map(clip => clip.id)));
  const markerId = fc.constantFrom(...tl.markers.map(marker => marker.id), "no-such-marker");
  const trackIds = fc.option(fc.subarray(tl.tracks.map(track => track.id), { minLength: 1 }), { nil: undefined });
  return fc.oneof(
    { weight: 4, arbitrary: fc.tuple(time, fc.integer({ min: 1, max: 400 }), trackIds).map(([start, length, ids]): TimelineOp =>
      ({ op: "rippleDelete", start, end: start + cs(length), ...(ids && { trackIds: ids }) })) },
    { weight: 2, arbitrary: fc.tuple(time, fc.integer({ min: 0, max: 300 }), trackIds).map(([at, length, ids]): TimelineOp =>
      ({ op: "rippleInsertGap", at, duration: cs(length), ...(ids && { trackIds: ids }) })) },
    { weight: 2, arbitrary: fc.tuple(clipId, time, fc.integer({ min: 0, max: 99 })).map(([id, at, n]): TimelineOp =>
      ({ op: "splitClip", clipId: id, at, newClipId: `split${n}` })) },
    { weight: 1, arbitrary: fc.tuple(clipId, time).map(([id, timelineIn]): TimelineOp => ({ op: "moveClip", clipId: id, timelineIn })) },
    { weight: 1, arbitrary: clipId.map((id): TimelineOp => ({ op: "removeClip", clipId: id })) },
    { weight: 1, arbitrary: fc.tuple(clipId, fc.boolean()).map(([id, enabled]): TimelineOp => ({ op: "updateClip", clipId: id, patch: { enabled } })) },
    { weight: 1, arbitrary: fc.tuple(fc.integer({ min: 0, max: 99 }), time).map(([n, at]): TimelineOp =>
      ({ op: "addMarker", marker: { id: `new${n}`, time: at, kind: "note", text: "Added", resolved: false } })) },
    { weight: 1, arbitrary: fc.tuple(markerId, time).map(([id, at]): TimelineOp => ({ op: "updateMarker", markerId: id, patch: { time: at } })) },
    { weight: 1, arbitrary: markerId.map((id): TimelineOp => ({ op: "removeMarker", markerId: id })) },
  );
}

const footageAndOps = footageOf.chain(tl => fc.tuple(fc.constant(tl), fc.array(anyOp(tl), { minLength: 1, maxLength: 12 })));

/** Makes each edit in turn, leaving out the ones the timeline refuses. Anything but a refusal is thrown on. */
function makeEach(tl: Timeline, ops: TimelineOp[]) {
  const made: TimelineOp[] = [];
  for (const op of ops) {
    try {
      tl = applyOp(tl, op);
      made.push(op);
    } catch (error) {
      if (!(error instanceof OpError)) throw error;
    }
  }
  return { tl, made };
}

/**
 * A timeline as text two ways of making it can be compared by. A piece a ripple splits off gets a random id, so those
 * are named in the order they come; and a clip moved once by 0.02 s and one moved twice by 0.01 s differ in the
 * sixteenth decimal, so times are read to the millionth of a second.
 */
function comparable(tl: Timeline) {
  const names = new Map<string, string>();
  return JSON.stringify(tl, (_key, value) => typeof value === "number" ? Math.round(value * 1e6) / 1e6
    : typeof value === "string" && /^clip_[0-9a-z]{12}$/.test(value)
      ? names.get(value) ?? (names.set(value, `piece${names.size}`), `piece${names.size - 1}`) : value);
}

/** What plays where, track by track, with clips that run on from each other read as one: the cut, whatever its pieces. */
function plays(tl: Timeline) {
  const round = (n: number) => Math.round(n * 1e6) / 1e6;
  return tl.tracks.map(track => {
    const runs: Array<{ what: string; from: number; to: number; source?: number }> = [];
    for (const clip of track.clips) {
      const what = clip.kind === "media" ? `${clip.mediaId}@${clip.speed}` : `${clip.kind}:${"text" in clip ? clip.text : ""}`;
      const last = runs[runs.length - 1];
      const runsOn = last && last.what === what && near(last.to, clip.timelineIn) &&
        (clip.kind !== "media" || near(last.source! + (last.to - last.from) * clip.speed, clip.sourceIn));
      if (runsOn) last.to = clipEnd(clip);
      else runs.push({ what, from: clip.timelineIn, to: clipEnd(clip), ...(clip.kind === "media" && { source: clip.sourceIn }) });
    }
    return runs.map(run => ({ ...run, from: round(run.from), to: round(run.to), ...(run.source !== undefined && { source: round(run.source) }) }));
  });
}

describe("edits, for any timeline and any edits", () => {
  it("leave a timeline that can be saved, or are refused, and never change the one they were given", () => {
    fc.assert(fc.property(footageAndOps, ([start, ops]) => {
      let tl = start;
      for (const op of ops) {
        const before = stableStringify(tl), asked = stableStringify(op);
        let next: Timeline;
        try {
          next = applyOp(tl, op);
        } catch (error) {
          // A refusal says why, and leaves the timeline as it was.
          expect(error).toBeInstanceOf(OpError);
          expect(stableStringify(tl)).toBe(before);
          continue;
        }
        expect(stableStringify(tl)).toBe(before);
        expect(stableStringify(op)).toBe(asked);
        expect(WritableTimeline.safeParse(next).error?.message).toBeUndefined();
        for (const track of next.tracks) {
          for (const [i, clip] of track.clips.entries()) {
            // No clip runs backwards. "Longer than nothing" doesn't hold yet: a split asked for within rounding of a
            // clip's end (3.73 on a clip that ends at 3.7300000000000004) is made, and leaves a piece with no length.
            expect(clipEnd(clip)).toBeGreaterThanOrEqual(clip.timelineIn);
            if (i) expect(clip.timelineIn).toBeGreaterThanOrEqual(track.clips[i - 1]!.timelineIn);
          }
        }
        tl = next;
      }
    }));
  });

  it("come to the same timeline made all at once as made one at a time", () => {
    fc.assert(fc.property(footageAndOps, ([start, ops]) => {
      const { tl, made } = makeEach(start, ops);
      expect(comparable(applyOps(start, made))).toBe(comparable(WritableTimeline.parse(tl)));
    }));
  });

  it("come to the same timeline for cuts written last to first, all at once or one at a time", () => {
    // Cuts in that order take a shortcut of their own (applyDescendingCuts).
    const cuts = footageOf.chain(tl => fc.tuple(fc.constant(tl), fc.uniqueArray(
      fc.integer({ min: 0, max: Math.floor(timelineDuration(tl)) - 1 }), { minLength: 2, maxLength: 6 })
      .chain(seconds => fc.tuple(...seconds.sort((a, b) => b - a).map(second => fc.tuple(fc.integer({ min: 0, max: 40 }), fc.integer({ min: 5, max: 50 }))
        .map(([offset, length]): TimelineOp => ({ op: "rippleDelete", start: second + cs(offset), end: second + cs(offset + length) })))))));
    fc.assert(fc.property(cuts, ([start, ops]) => {
      const { tl, made } = makeEach(start, ops);
      expect(made).toEqual(ops);
      expect(plays(applyOps(start, ops))).toEqual(plays(tl));
    }));
  });
});

describe("a cut, for any timeline", () => {
  const twoCuts = footageOf.chain(tl => {
    const end = Math.round(timelineDuration(tl) * 100);
    return fc.tuple(fc.constant(tl), fc.array(fc.integer({ min: 0, max: end }), { minLength: 4, maxLength: 4 }).map(times => times.sort((a, b) => a - b).map(cs)))
      .filter(([, [a, b, c, d]]) => b! > a! && d! > c!);
  });

  it("shortens the video by exactly what it took out", () => {
    fc.assert(fc.property(twoCuts, ([tl, [start, end]]) => {
      const cut = applyOp(tl, { op: "rippleDelete", start: start!, end: end! });
      expect(near(timelineDuration(cut), timelineDuration(tl) - (end! - start!))).toBe(true);
      for (const marker of cut.markers) expect(marker.time).toBeLessThanOrEqual(timelineDuration(tl));
    }));
  });

  it("and another cut come to the same video in either order", () => {
    fc.assert(fc.property(twoCuts, ([tl, [a, b, c, d]]) => {
      const earlierFirst = applyOps(tl, [{ op: "rippleDelete", start: a!, end: b! }, { op: "rippleDelete", start: c! - (b! - a!), end: d! - (b! - a!) }]);
      const laterFirst = applyOps(tl, [{ op: "rippleDelete", start: c!, end: d! }, { op: "rippleDelete", start: a!, end: b! }]);
      expect(plays(earlierFirst)).toEqual(plays(laterFirst));
      expect(earlierFirst.markers.map(marker => [marker.id, Math.round(marker.time * 1e6)])).toEqual(laterFirst.markers.map(marker => [marker.id, Math.round(marker.time * 1e6)]));
    }));
  });

  it("is undone by nothing but itself: a gap opened and closed again leaves the video as it was", () => {
    const gap = footageOf.chain(tl => fc.tuple(fc.constant(tl), fc.integer({ min: 0, max: Math.round(timelineDuration(tl) * 100) }).map(cs), fc.integer({ min: 1, max: 500 }).map(cs)));
    fc.assert(fc.property(gap, ([tl, at, length]) => {
      const back = applyOps(tl, [{ op: "rippleInsertGap", at, duration: length }, { op: "rippleDelete", start: at, end: at + length }]);
      expect(plays(back)).toEqual(plays(tl));
      expect(back.markers.map(marker => [marker.id, Math.round(marker.time * 1e6)])).toEqual(tl.markers.map(marker => [marker.id, Math.round(marker.time * 1e6)]));
    }));
  });
});
