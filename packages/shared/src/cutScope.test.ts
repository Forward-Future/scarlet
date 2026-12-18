import { describe, expect, it } from "vitest";
import { applyOps, clipEnd, emptyTimeline, expandCutEdits, frameAligned, makeMediaClip, timelineDuration, timelineFromKeepRanges, type ProposedOp, type TimelineOp, type TimeRange } from "@scarlet/timeline";
import { boundedRippleOps, cutScope, driftOp, namesOnFrames, rippleDrift, selectedRange, selectionPlacements } from "./cutScope.js";

const ripple = (start: number, end: number): TimelineOp => ({ op: "rippleDelete", start, end });

describe("rippleDrift", () => {
  it("moves a later removal by what an earlier one, put on whole frames, left in", () => {
    // At 30 fps the first removal comes out as 10.0333–12.0: 1.9667 s, not the 2.010 s asked. The second was written
    // on the edit with 2.010 s out, so the footage it meant now sits 0.0433 s later.
    const drift = rippleDrift();
    const first = drift.place({ start: 10.01, end: 12.02 });
    expect(first).toEqual({ start: 10.01, end: 12.02 });
    const removed = frameAligned(first, 30);
    drift.removed({ start: 10.01, end: 12.02 }, removed);
    const second = drift.place({ start: 20, end: 21 });
    expect(second.start).toBeCloseTo(20.0433, 4);
    expect(second.end).toBeCloseTo(21.0433, 4);
    // Before the earlier removal nothing moved, and an end at its join is the footage before it.
    expect(drift.place({ start: 5, end: 10.01 })).toEqual({ start: 5, end: 10.01 });
    // A start at the join is the first footage kept after it.
    expect(drift.place({ start: 10.01, end: 11 }).start).toBeCloseTo(10.0533, 4);
  });

  it("moves any other timed op after a removal by what the removal's rounding left in, and nothing before it", () => {
    const drift = rippleDrift();
    drift.removed({ start: 10.01, end: 12.02 }, frameAligned({ start: 10.01, end: 12.02 }, 30));
    const caption = driftOp({ op: "addClip", trackId: "c", clip: { id: "c", kind: "caption", timelineIn: 20, timelineOut: 21, text: "x",
      words: [{ text: "x", start: 20, end: 21 }] } } as TimelineOp, drift) as Extract<TimelineOp, { op: "addClip" }>;
    expect(caption.clip.timelineIn).toBeCloseTo(20.0433, 4);
    expect((caption.clip as { timelineOut: number }).timelineOut).toBeCloseTo(21.0433, 4);
    expect((caption.clip as { words: Array<{ start: number }> }).words[0]!.start).toBeCloseTo(20.0433, 4);
    const marker = driftOp({ op: "addMarker", marker: { id: "m", time: 5, end: 30, kind: "note", text: "x", resolved: false } } as TimelineOp, drift) as Extract<TimelineOp, { op: "addMarker" }>;
    expect(marker.marker.time).toBe(5);
    expect(marker.marker.end).toBeCloseTo(30.0433, 4);
    expect(driftOp({ op: "splitClip", clipId: "a", at: 40 } as TimelineOp, drift)).toMatchObject({ at: expect.closeTo(40.0433, 4) });
    // A gap opened before the join moves it later for what comes after.
    drift.inserted(2, 1);
    expect(drift.place({ start: 10.5, end: 10.5 }).start).toBeCloseTo(10.5, 6);
    expect(drift.place({ start: 11.5, end: 11.5 }).start).toBeCloseTo(11.5433, 4);
  });

  it("moves the clips a new track already holds as it moves one added to it", () => {
    const drift = rippleDrift();
    drift.removed({ start: 10.01, end: 12.02 }, frameAligned({ start: 10.01, end: 12.02 }, 30));
    const broll = makeMediaClip("broll", 0, 2, 20);
    const title = { id: "title", kind: "caption" as const, timelineIn: 5, timelineOut: 6, text: "x", enabled: true };
    const filled = driftOp({ op: "addTrack", track: { id: "v2", kind: "video", name: "B-roll", muted: false, hidden: false, clips: [broll, title] } } as TimelineOp, drift) as Extract<TimelineOp, { op: "addTrack" }>;
    const alone = driftOp({ op: "addClip", trackId: "v2", clip: broll } as TimelineOp, drift) as Extract<TimelineOp, { op: "addClip" }>;
    expect(filled.track.clips[0]!.timelineIn).toBeCloseTo(20.0433, 4);
    expect(filled.track.clips).toEqual([alone.clip, title]);
  });

  it("follows each earlier removal in the edit it was written on", () => {
    const drift = rippleDrift();
    // 1 s asked, 0.9 s made; the next removal is written after that one, 2 s asked and 1.8 s made.
    drift.removed({ start: 10, end: 11 }, { start: 10.05, end: 10.95 });
    const placed = drift.place({ start: 4, end: 6 });
    expect(placed).toEqual({ start: 4, end: 6 });
    drift.removed({ start: 4, end: 6 }, { start: 4.1, end: 5.9 });
    // 10 s on the edit as asked is past both removals, so 0.1 + 0.2 s later on the edit as made.
    const after = drift.place({ start: 10, end: 12 });
    expect(after.start).toBeCloseTo(10.3, 9);
    expect(after.end).toBeCloseTo(12.3, 9);
    // 7 s is past the second removal but, with its 2 s back, still before the first: only the second's 0.2 s applies.
    expect(drift.place({ start: 7, end: 7.9 }).start).toBeCloseTo(7.2, 9);
  });
});

describe("namesOnFrames", () => {
  const PAUSES: Array<[number, number]> = [[6.31, 8.02], [14.77, 16.18], [23.46, 25.09], [31.83, 33.34], [40.22, 41.67], [52.95, 54.41], [63.08, 65.21], [74.64, 76.07]];
  const cut = (at: number) => ({ kind: "cut", range: { start: at, end: at } });
  /** The eight removals first to last, each on the edit the ones before it leave, and last to first. */
  const orders = () => {
    let gone = 0;
    const forward = PAUSES.map(([start, end]) => { const op = ripple(start - gone, end - gone); gone += end - start; return op; });
    return [forward, PAUSES.toReversed().map(([start, end]) => ripple(start, end))];
  };
  const placed = (asked: TimelineOp[], fps: number) => boundedRippleOps(asked, { start: 0, end: 90 }, fps, 90) as Array<Extract<TimelineOp, { op: "rippleDelete" }>>;
  /** Where one recording's pieces meet once these are out of it. */
  const joinsOf = (made: TimelineOp[]) => {
    const tl = emptyTimeline("project");
    tl.tracks[0]!.clips = [makeMediaClip("camera", 0, 90, 0)];
    return applyOps(tl, made).tracks[0]!.clips.slice(1).map(c => c.timelineIn);
  };

  it.each([15, 24, 25, 30, 60])("puts each cut's name on the join its removal made at %s fps, in either order and to the hundredth or the tenth", fps => {
    let gone = 0;
    const at = PAUSES.map(([start, end]) => { const join = start - gone; gone += end - start; return join; });
    for (const asked of orders()) for (const digits of [2, 1]) {
      const made = placed(asked, fps);
      expect(namesOnFrames(at.map(t => cut(+t.toFixed(digits))), asked, made).map(n => n.range)).toEqual(joinsOf(made).map(j => ({ start: expect.closeTo(j, 9), end: expect.closeTo(j, 9) })));
      // Put on frames a second time, as the engine does, nothing moves.
      const again = placed(made, fps), names = joinsOf(made).map(cut);
      expect(namesOnFrames(names, made, again)).toEqual(names.map(n => ({ ...n, range: { start: expect.closeTo(n.range.start, 9), end: expect.closeTo(n.range.end, 9) } })));
    }
  });

  it("moves every other name as the save's own steps move, a to-do on a join with its marker", () => {
    const asked = [ripple(10.01, 12.02), ripple(20, 21)], made = placed(asked, 30), drift = rippleDrift();
    asked.forEach((op, i) => drift.removed(op as TimeRange, made[i]!));
    const marker = driftOp({ op: "addMarker", marker: { id: "m", time: 20, kind: "todo", text: "Pick a shot", resolved: false } } as TimelineOp, drift) as Extract<TimelineOp, { op: "addMarker" }>;
    const names = namesOnFrames([{ kind: "zoom", range: { start: 5, end: 8 } }, { kind: "broll", range: { start: 14, end: 25 } }, { kind: "other", range: { start: 20, end: 20 } }], asked, made);
    expect(names.map(n => n.range)).toEqual([{ start: 5, end: 8 }, drift.place({ start: 14, end: 25 }), { start: marker.marker.time, end: marker.marker.time }]);
    expect(names[1]!.range.start).toBeCloseTo(14.0433, 4);
  });

  it("follows a join through a gap opened before it", () => {
    const asked: TimelineOp[] = [ripple(10.01, 12.02), { op: "rippleInsertGap", at: 4, duration: 3 }], made: TimelineOp[] = [ripple(301 / 30, 12), asked[1]!];
    expect(namesOnFrames([cut(13.01)], asked, made)[0]!.range.start).toBeCloseTo(301 / 30 + 3, 9);
  });

  it("follows a cut put back before a join and the edges of one moved there, past what whole frames made of them", () => {
    // Cuts at 10 and 20 s. 0.15 s is given as five frames of a thirtieth.
    const base = timelineFromKeepRanges("project", "camera", [{ start: 0, end: 10 }, { start: 14, end: 24 }, { start: 30, end: 60 }]);
    const back: ProposedOp = { op: "restoreCut", at: 10 }, moved: ProposedOp = { op: "adjustCut", at: 20, deltaStart: 0.15 };
    const named = (asked: ProposedOp[], made: ProposedOp[], ...edits: Array<{ kind: string; range: TimeRange }>) =>
      namesOnFrames(edits, asked, made, expandCutEdits(base, undefined, 30, made).edits).map(e => [e.range.start, e.range.end]);
    const zoom = { kind: "zoom", range: { start: 40, end: 45 } }, near = (...r: number[]) => r.map(t => expect.closeTo(t, 9));
    // 4 s back and 0.15 s more of the second shot, then a removal at 30.01 s on the edit those leave as asked.
    const cuts = [back, moved], after = 24 + 5 / 30;
    expect(named([...cuts, ripple(30.01, 32.02)], [...cuts, ripple(30 + 1 / 30, 32)], cut(24.15), cut(30.01), zoom))
      .toEqual([near(after, after), near(30 + 1 / 30, 30 + 1 / 30), near(40 + 1 / 60 + 2.01 - 59 / 30, 45 + 1 / 60 + 2.01 - 59 / 30)]);
    // The removal first, after both: its join goes later by what each gives back.
    expect(named([ripple(26.01, 28.02), ...cuts], [ripple(26 + 1 / 30, 28), ...cuts], cut(24.15), cut(30.16)))
      .toEqual([near(after, after), near(30 + 6 / 30, 30 + 6 / 30)]);
    // With no removal the other steps stay where they were written, and so do their names.
    expect(named(cuts, cuts, cut(24.15), zoom)).toEqual([near(after, after), [40, 45]]);
  });

  it("starts at the start of the video when the removal there went out to a whole frame", () => {
    // 0–0.02 s is under a frame and takes out 0–0.0333 s, more than was asked.
    const asked = [ripple(0, 0.02)], made = placed(asked, 30);
    expect(made[0]!.end).toBeCloseTo(1 / 30, 9);
    expect(namesOnFrames([{ kind: "zoom", range: { start: 0, end: 5 } }], asked, made)[0]!.range).toEqual({ start: 0, end: expect.closeTo(5 - (1 / 30 - 0.02), 9) });
    const drift = rippleDrift();
    drift.removed(asked[0] as TimeRange, made[0]!);
    expect(driftOp({ op: "addClip", trackId: "v2", clip: makeMediaClip("broll", 0, 2, 0) } as TimelineOp, drift)).toMatchObject({ clip: { timelineIn: 0 } });
  });

  it("leaves a name the save will refuse as it was written, and a save without removals alone", () => {
    const backward = { kind: "cut", range: { start: 20, end: 10 } }, steps = [ripple(10.01, 12.02)];
    expect(namesOnFrames([backward], steps, placed(steps, 30))).toEqual([backward]);
    const gap: TimelineOp[] = [{ op: "rippleInsertGap", at: 4, duration: 3 }];
    expect(namesOnFrames([cut(4)], gap, gap)).toEqual([cut(4)]);
    // As the engine is sent a removal at 10 s and then 30 s put back before it: a name near 10 s is of something else.
    const sent: TimelineOp[] = [ripple(10, 12), { op: "updateClip", clipId: "first", patch: { sourceOut: 35 } }, { op: "moveClip", clipId: "second", timelineIn: 40 }];
    expect(namesOnFrames([cut(10.04), cut(40)], sent, sent)).toEqual([cut(10.04), cut(40)]);
  });
});

describe("boundedRippleOps", () => {
  it("places each later removal on the footage it was written for, not a frame earlier per cut before it", () => {
    const fps = 30;
    const placed = boundedRippleOps([ripple(10.01, 12.02), ripple(20, 21)], { start: 0, end: 60 }, fps, 60);
    expect(placed[0]!.start).toBeCloseTo(301 / 30, 9);
    expect(placed[0]!.end).toBeCloseTo(12, 9);
    // 20–21 s on the edit as asked is 20.0433–21.0433 s on the edit as made, and goes inward onto frames from there.
    expect(placed[1]!.start).toBeCloseTo(602 / 30, 9);
    expect(placed[1]!.end).toBeCloseTo(631 / 30, 9);
  });

  it("keeps the end of a removal that runs to the end of the selection as the earlier removals left it", () => {
    // 60 s selected to the edit's end; the first removal takes out 1.9667 s of the 2.010 asked.
    const placed = boundedRippleOps([ripple(10.01, 12.02), ripple(50, 60 - 2.01)], { start: 0, end: 60 }, 30, 60);
    expect(placed[1]!.end).toBeCloseTo(60 - (12 - 301 / 30), 9);
  });

  it("holds a later removal inside the selection when an earlier one rounded out to a whole frame", () => {
    // 10.005–10.020 s is under a frame, and goes out as the frame 10.0–10.0333 s. 10.005 s on the edit as asked is then
    // 9.9867 s, before the selection's start: it is placed at the start.
    const placed = boundedRippleOps([ripple(10.005, 10.02), ripple(10.005, 10.5)], { start: 10, end: 20 }, 30, 60);
    expect(placed[0]!.start).toBeCloseTo(10, 9);
    expect(placed[0]!.end).toBeCloseTo(301 / 30, 9);
    expect(placed[1]!.start).toBeCloseTo(10, 9);
    expect(placed[1]!.end).toBeLessThanOrEqual(10.5);
  });

  it("still refuses a removal outside the selection as it shortens", () => {
    expect(() => boundedRippleOps([ripple(9.9, 10.5)], { start: 10, end: 20 }, 30, 60)).toThrow(/inside the selected timeline range/);
    expect(() => boundedRippleOps([ripple(1, 2), ripple(3, 9.5)], { start: 0, end: 10 }, 30, 20)).toThrow(/inside the selected timeline range/);
  });

  it("closes a 2-frame sliver against an existing join inside scope without crossing outside scope", () => {
    const tl = emptyTimeline("project");
    // Existing joins at 9.95 (outside scope 10..20) and 15 (inside scope 10..20).
    tl.tracks[0]!.clips = [
      makeMediaClip("camera", 0, 9.95, 0),
      makeMediaClip("camera", 12, 17.05, 9.95),
      makeMediaClip("camera", 20, 40, 15),
    ];
    // End stops 2 frames short of join at 15 (inside scope) -> snaps to 15; start stops 2 frames past join at 9.95 (outside scope) -> stays at 10.
    const ops = boundedRippleOps([ripple(10, 15 - 2 / 30)], { start: 10, end: 20 }, 30, 35, tl);
    expect(ops).toEqual([ripple(10, 15)]);
  });
});

describe("a cut bounded by times as the model was told them", () => {
  const RATES = [24000 / 1001, 24, 25, 30000 / 1001, 30, 50, 60000 / 1001, 60];
  const said = (t: number, digits: number) => +t.toFixed(digits);
  /** Pieces of one recording that meet at these frames, with footage left out at each join. */
  const joined = (fps: number, ...frames: number[]) => {
    const tl = emptyTimeline("project");
    tl.tracks[0]!.clips = frames.slice(1).map((frame, i) => makeMediaClip("camera", i * 500, i * 500 + (frame - frames[i]!) / fps, frames[i]! / fps));
    return tl;
  };
  /** What the tool makes of a cut. The engine puts that through the same code again, and has to agree. */
  const cut = (tl: ReturnType<typeof emptyTimeline>, fps: number, ops: TimelineOp[], range?: TimeRange, mark?: { time: number; end: number }) => {
    const bounded = (given: TimelineOp[], within?: TimeRange) => {
      const scope = cutScope(tl, mark, within);
      return { scope, made: boundedRippleOps(given, scope, fps, timelineDuration(tl), tl) };
    };
    const { scope, made } = bounded(ops, range);
    expect(bounded(made, scope).made).toEqual(made);
    return made;
  };

  it("takes a whole piece out from join to join when the cut and its range are as timeline_get prints the piece", () => {
    // 37.8667–57.8667 s: its start is printed just after the frame, and used to come out one frame late.
    expect(cut(joined(30, 0, 1136, 1736, 2400), 30, [ripple(37.8667, 57.8667)], { start: 37.8667, end: 57.8667 })).toEqual([ripple(1136 / 30, 1736 / 30)]);
    for (const fps of RATES) for (let from = 700; from < 760; from++) {
      const to = from + 97, piece = { start: said(from / fps, 4), end: said(to / fps, 4) };
      expect(cut(joined(fps, 0, from, to, 2000), fps, [ripple(piece.start, piece.end)], piece), `${fps} fps, frame ${from}`).toEqual([ripple(from / fps, to / fps)]);
    }
  });

  it("cuts to the end of the video when its range ends at the length the video is printed with", () => {
    for (const fps of RATES) for (let from = 700; from < 760; from++) {
      // The video need not end on a frame.
      const tl = joined(fps, 0, from, from + 97.37), duration = timelineDuration(tl);
      const piece = { start: said(from / fps, 4), end: said(duration, 4) };
      expect(cut(tl, fps, [ripple(piece.start, piece.end)], piece), `${fps} fps, frame ${from}`).toEqual([ripple(from / fps, duration)]);
    }
  });

  it("leaves nothing of a piece whose joins sit between two frames", () => {
    // A first cut lays its pieces end to end at the millisecond: at 30 fps this one ends at 30.504 s, 4 ms past frame 915.
    // A cut of whole frames before it moves that to 28.43733 s, which is printed a hair short.
    const first = timelineFromKeepRanges("project", "camera", [{ start: 3.2, end: 12.8 }, { start: 20.1, end: 41.004 }, { start: 50.1, end: 63.9 }]);
    for (const tl of [first, applyOps(first, [ripple(2, 122 / 30)])]) {
      const piece = tl.tracks[0]!.clips.find(c => c.kind === "media" && c.sourceIn === 20.1)!, at = { start: piece.timelineIn, end: clipEnd(piece) };
      const told = { start: said(at.start, 4), end: said(at.end, 4) }, kept = { time: said(at.start, 3), end: said(at.end, 3) };
      // Cut as timeline_get prints it, with that range, a wider one or none, or in a mark on the piece, exact or kept to the millisecond.
      for (const [range, mark] of [[told], [{ start: told.start - 1, end: told.end + 1 }], [undefined], [undefined, { time: at.start, end: at.end }], [undefined, kept]] as Array<[TimeRange?, { time: number; end: number }?]>)
        expect(cut(tl, 30, [ripple(told.start, told.end)], range, mark), JSON.stringify({ at, range, mark })).toEqual([ripple(expect.closeTo(at.start, 9), expect.closeTo(at.end, 9))]);
    }
    // Pieces that begin and end a part of a frame past one.
    for (const fps of RATES) for (const [a, b] of [[0, .12], [.12, 0], [.4, .4], [.88, .6]] as const) for (let from = 700; from < 720; from++) {
      const tl = joined(fps, 0, from + a, from + 97 + b, 2000), at = { start: (from + a) / fps, end: (from + 97 + b) / fps };
      const told = { start: said(at.start, 4), end: said(at.end, 4) };
      for (const range of [told, { start: told.start - 1, end: told.end + 1 }, undefined])
        expect(cut(tl, fps, [ripple(told.start, told.end)], range), `${fps} fps, ${JSON.stringify({ at, range })}`).toEqual([ripple(expect.closeTo(at.start, 9), expect.closeTo(at.end, 9))]);
    }
  });

  it("takes the whole marked stretch out with the times the request gives for it, whichever way they round", () => {
    // At 30 fps the request says frames 751–915 as 25.03–30.50 s, outside the mark, and 752–901 as 25.07–30.03 s, inside
    // it. The first was refused and the second came out two frames short.
    for (const fps of RATES) for (const [from, to] of [[751, 915], [751, 902], [752, 901], [753, 961]] as const) for (const digits of [2, 4]) {
      const mark = { time: from / fps, end: to / fps }, told = { start: said(mark.time, digits), end: said(mark.end, digits) };
      for (const range of [undefined, told])
        expect(cut(joined(fps, 0, 3000), fps, [ripple(told.start, told.end)], range, mark), `${fps} fps, ${told.start}–${told.end}`).toEqual([ripple(from / fps, to / fps)]);
    }
  });

  it("ends a later removal where the ones before it left the end of the mark", () => {
    // 25.03–26 s is written as 0.97 s, so the mark's 30.5 s is at 29.53 s for the second one. The first took out 29 frames.
    expect(cut(joined(30, 0, 3000), 30, [ripple(25.03, 26), ripple(28, 29.53)], undefined, { time: 751 / 30, end: 915 / 30 }))
      .toEqual([ripple(751 / 30, 26), ripple(841 / 30, 886 / 30)]);
  });

  it("refuses a cut outside the marked stretch, and says where the stretch is", () => {
    const tl = joined(30, 0, 3000), mark = { time: 751 / 30, end: 915 / 30 };
    expect(() => cut(tl, 30, [ripple(26, 27)], { start: 25.02, end: 30.5 }, mark)).toThrow("Stay inside the selected timeline range. It is 25.0333–30.5 s.");
    expect(() => cut(tl, 30, [ripple(25.02, 30.5)], undefined, mark)).toThrow("inside the selected timeline range as it shortens. For ops[0] it is 25.0333–30.5 s.");
    expect(() => cut(tl, 30, [ripple(26, 27), ripple(28, 30)], undefined, mark)).toThrow("inside the selected timeline range as it shortens. For ops[1] it is 25.0333–29.5 s.");
  });
});

it("maps a selected source through playback speed and distinguishes separate placements", () => {
  const tl = emptyTimeline("project");
  tl.tracks[0]!.clips = [makeMediaClip("camera", 10, 14, 3, { speed: 2 }), makeMediaClip("camera", 10, 14, 8)];
  const selected = { mediaId: "camera", time: 11, end: 13 };
  for (const range of [{ start: 3.5, end: 4.5 }, { start: 9, end: 11 }]) {
    expect(cutScope(tl, selected, range)).toEqual(range);
  }
  expect(() => cutScope(tl, selected, { start: 3.5, end: 11 })).toThrow(/source placement/);
  expect(() => cutScope(tl, { mediaId: "camera", time: 11 }, { start: 5, end: 6 }, true)).toThrow(/source placement/);
});

it("places a stretch marked on a clip that plays backward with its start first, and accepts a cut inside it", () => {
  const tl = emptyTimeline("project");
  tl.tracks[0]!.clips = [makeMediaClip("camera", 0, 60, 0, { reverse: true })];
  // 10–20 s of the recording plays from its later end, at 40–50 s.
  const selected = { mediaId: "camera", time: 10, end: 20 };
  expect(selectionPlacements(tl, selected)).toEqual([{ start: 40, end: 50 }]);
  expect(cutScope(tl, selected, { start: 44, end: 46 })).toEqual({ start: 44, end: 46 });
  expect(() => cutScope(tl, selected, { start: 14, end: 16 })).toThrow(/source placement/);
});

it("takes in the whole of a stretch marked on the recording with the times it was told to play at", () => {
  const tl = emptyTimeline("project");
  tl.tracks[0]!.clips = [makeMediaClip("camera", 10, 14, 3)];
  for (const [from, to] of [[331, 392], [332, 391]] as const) {
    const mark = { mediaId: "camera", time: from / 30, end: to / 30 }, plays = selectionPlacements(tl, mark)[0]!;
    for (const digits of [2, 3, 4])
      expect(cutScope(tl, mark, { start: +plays.start.toFixed(digits), end: +plays.end.toFixed(digits) })).toEqual(plays);
  }
});

it("reads a request sent from an applied edit as about that edit, not as a selection to stay inside", () => {
  const tl = emptyTimeline("project");
  tl.tracks[0]!.clips = [makeMediaClip("camera", 0, 60, 0)];
  // The message box was aimed at an applied cut. Its context says where the cut plays: the join at 10 s and a moment either side.
  const aimed = { changeId: "change", editIndex: 0, time: 8.5, end: 11.5 };
  expect(cutScope(tl, aimed)).toEqual({ start: 0, end: 60 });
  // "Take out the sentence before this too" removes what plays before that range.
  expect(cutScope(tl, aimed, { start: 3, end: 8.4 })).toEqual({ start: 3, end: 8.4 });
  expect(selectedRange(aimed)).toBeUndefined();
  // /tighten-pauses-here sent from the edit names its own range, around where the edit starts.
  expect(() => cutScope(tl, aimed, undefined, true)).toThrow("Supply the local timeline range for the pause edit.");
  expect(cutScope(tl, aimed, { start: 8, end: 9 }, true)).toEqual({ start: 8, end: 9 });
  expect(() => cutScope(tl, aimed, { start: 3, end: 8.4 }, true)).toThrow("The local range must contain the pinned playhead.");
  // The same times as a range the editor selected, or beside a staged cut, still bound the request.
  for (const selection of [{ time: 8.5, end: 11.5 }, { changeId: "change", cutIndex: 0, time: 8.5, end: 11.5 }]) {
    expect(selectedRange(selection)).toEqual({ start: 8.5, end: 11.5 });
    expect(cutScope(tl, selection)).toEqual({ start: 8.5, end: 11.5 });
    expect(() => cutScope(tl, selection, { start: 3, end: 8.4 })).toThrow("Stay inside the selected timeline range.");
  }
  // A playhead alone selects nothing.
  expect(selectedRange({ time: 8.5 })).toBeUndefined();
  expect(selectedRange(undefined)).toBeUndefined();
});

it("snaps a later removal to a join made in the same batch without modifying the selection's original timeline", () => {
  const tl = emptyTimeline("project");
  tl.tracks[0]!.clips = [makeMediaClip("camera", 0, 30, 0)];
  const before = structuredClone(tl);
  const ops = boundedRippleOps([ripple(10, 11), ripple(10 + 2 / 30, 12)], { start: 5, end: 20 }, 30, 30, tl);
  expect(ops).toEqual([ripple(10, 11), ripple(10, 12)]);
  expect(tl).toEqual(before);
});
