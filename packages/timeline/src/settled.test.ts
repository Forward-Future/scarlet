import { describe, expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod/v3";
import {
  applyOps,
  bulkSweepOnly,
  Clip,
  isSettled,
  makeMediaClip,
  makeTrack,
  makeTimeMap,
  readBeside,
  reading,
  readingBetween,
  removedJoins,
  replacedStretches,
  Seconds,
  settle,
  shareUnchanged,
  timelineDuration,
  Timeline,
  timelineFromKeepRanges,
  Track,
  unplayedRanges,
  type MediaClip,
  type TimelineOp,
} from "./index.js";
import { pictureSyncOffsets } from "./timeMap.js";

const FPS = 30;

/** A version as the library gives it, decoded on its own. */
const decoded = (timeline: Timeline) => Timeline.parse(JSON.parse(JSON.stringify(timeline)));

/** An interview with its own microphone, a camera a few frames off it, and pictures laid over both. */
function interview(): Timeline {
  const base = timelineFromKeepRanges("prj", "camera", [{ start: 0, end: 20 }, { start: 24, end: 60 }, { start: 66, end: 120 }],
    { audioMediaId: "mic", crossfade: 0.1 });
  const camera = base.tracks[0]!.clips[1] as MediaClip;
  Object.assign(camera, { sourceIn: camera.sourceIn + 2 / FPS, sourceOut: camera.sourceOut + 2 / FPS });
  base.tracks.push(makeTrack("video", "Pictures", "v2"));
  base.tracks[2]!.clips.push(
    makeMediaClip("slides", 0, 6, 10, { id: "slides" }), makeMediaClip("still", 3, 7, 40, { id: "held", freezeFrame: true }),
    makeMediaClip("slides", 20, 26, 60, { id: "back", reverse: true }), makeMediaClip("slides", 30, 38, 80, { id: "fast", speed: 2 }));
  return decoded({ ...base, version: "v0" });
}

/** The same choices every run. */
function dice(seed: number) {
  return (below: number) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648 * below;
  };
}

/** A history of saves, each made from the one before it. */
function history(seed: number, saves: number): Timeline[] {
  const roll = dice(seed), versions = [interview()];
  while (versions.length <= saves) {
    const before = versions.at(-1)!, clips = before.tracks.flatMap(t => t.clips), clip = clips[Math.floor(roll(clips.length))]!;
    const at = roll(timelineDuration(before) - 4) + 1;
    const op: TimelineOp = [
      { op: "rippleDelete", start: at, end: at + 0.2 + roll(3) },
      { op: "splitClip", clipId: clip.id, at: clip.timelineIn + 0.5, newClipId: `split${versions.length}` },
      { op: "updateClip", clipId: clip.id, patch: { volume: roll(2) } },
      { op: "moveClip", clipId: clip.id, timelineIn: clip.timelineIn + roll(0.5) },
      { op: "removeClip", clipId: clip.id },
      { op: "addClip", trackId: "v2", clip: makeMediaClip("camera", at, at + 2, at, { id: `again${versions.length}` }) },
      { op: "addMarker", marker: { id: `m${versions.length}`, kind: "note", text: "Look", time: at, resolved: false } },
      { op: "updateClip", clipId: clip.id, patch: { enabled: roll(2) > 1 } },
    ][Math.floor(roll(8))] as TimelineOp;
    let after: Timeline;
    try { after = applyOps(before, [op]); } catch { continue; }
    versions.push({ ...after, version: `v${versions.length}`, parent: before.version });
  }
  return versions.map(decoded);
}

const share = (versions: readonly Timeline[]) => {
  let prior: Timeline | undefined;
  return versions.map(v => prior = settle(shareUnchanged(prior, decoded(v)).timeline));
};

describe("a settled version", () => {
  it("is worked out once for each question, and one that can still change every time", () => {
    const work = vi.fn(() => []);
    const open = interview(), saved = settle(interview());
    expect([isSettled(open), isSettled(saved)]).toEqual([false, true]);
    for (let i = 0; i < 2; i++) reading(open, "q", work);
    expect(work).toHaveBeenCalledTimes(2);
    expect(reading(saved, "q", work)).toBe(reading(saved, "q", work));
    reading(saved, "another", work);
    expect(work).toHaveBeenCalledTimes(4);
  });

  it("keeps what a save did for the version it was made from alone", () => {
    const [before, after, later] = share(history(1, 2)) as [Timeline, Timeline, Timeline];
    const work = vi.fn(() => ({}));
    expect(readingBetween(before, after, "q", work)).toBe(readingBetween(before, after, "q", work));
    readingBetween(after, before, "q", work);
    readingBetween(after, before, "q", work);
    expect(work).toHaveBeenCalledTimes(2);
    for (let i = 0; i < 2; i++) readingBetween(before, later, "q", work);
    expect(work).toHaveBeenCalledTimes(4);
  });

  it.each([1, 2, 3, 4, 5])("answers as a version decoded on its own does (history %i)", seed => {
    const plain = history(seed, 12), shared = share(plain);
    const times = [0, 0.01, 9.98, 10, 19.99, 20, 33.3, 40, 41.5, 55.2, 59.9, 60, 61, 79.9, 90, 100, 139, NaN];
    // The second round reads what the first left.
    for (let round = 0; round < 2; round++) for (let i = 0; i < plain.length; i++) {
      expect(shared[i]).toEqual(plain[i]);
      expect(timelineDuration(shared[i]!)).toBe(timelineDuration(plain[i]!));
      const offsets = (tl: Timeline) => [...pictureSyncOffsets(tl)].map(([clip, by]) => [clip.id, by]);
      expect(offsets(shared[i]!)).toEqual(offsets(plain[i]!));
      for (let j = Math.max(0, i - 3); j < plain.length; j++) {
        const was = [plain[i]!, plain[j]!] as const, now = [shared[i]!, shared[j]!] as const;
        const map = makeTimeMap(...was, FPS), again = makeTimeMap(...now, FPS);
        for (const t of times) for (const side of [undefined, "left", "right"] as const) expect(again(t, side)).toEqual(map(t, side));
        for (const read of [removedJoins, replacedStretches, unplayedRanges, bulkSweepOnly] as const) {
          const found = read(...now, FPS), wanted = read(...was, FPS);
          expect(found).toEqual(wanted);
          // A caller can change what it was given.
          if (Array.isArray(found)) for (const item of found) for (const key of Object.keys(item)) delete (item as unknown as Record<string, unknown>)[key];
          expect(read(...now, FPS)).toEqual(wanted);
        }
      }
    }
  });
});

describe("sharing what two versions have in common", () => {
  it("holds each clip and track once, and says how many clips are the version's own", () => {
    const before = interview();
    const after = decoded(applyOps(before, [{ op: "updateClip", clipId: "slides", patch: { volume: 0.5 } }]));
    const { timeline, own } = shareUnchanged(before, after);
    expect(timeline).toEqual(after);
    expect(own).toBe(1);
    expect(timeline.tracks[0]).toBe(before.tracks[0]);
    expect(timeline.tracks[2]).not.toBe(before.tracks[2]);
    expect(timeline.tracks[2]!.clips.map((clip, i) => clip === before.tracks[2]!.clips[i])).toEqual([false, true, true, true]);
    // The lists stay its own: what reads whether two versions are the same one goes by them.
    expect(timeline.tracks).not.toBe(before.tracks);
    expect(shareUnchanged(undefined, after)).toEqual({ timeline: after, own: after.tracks.flatMap(t => t.clips).length });
  });

  it("takes nothing that is written another way", () => {
    const before = interview(), after = decoded(before);
    const [clip] = after.tracks[2]!.clips;
    // The same values with their fields in another order would be sent back in another order too.
    after.tracks[2]!.clips[0] = Object.fromEntries(Object.entries(clip!).reverse()) as unknown as MediaClip;
    after.tracks[0]!.name = "Camera";
    const { timeline, own } = shareUnchanged(before, after);
    expect(JSON.stringify(timeline)).toBe(JSON.stringify(after));
    expect(own).toBe(1);
    expect(timeline.tracks[0]).not.toBe(before.tracks[0]);
    expect(timeline.tracks[0]!.clips[0]).toBe(before.tracks[0]!.clips[0]);
  });

  it("matches a repeated id one clip at a time", () => {
    const before = interview();
    before.tracks[2]!.clips.push({ ...before.tracks[2]!.clips[0]!, timelineIn: 90 } as MediaClip);
    const after = decoded(before);
    expect(shareUnchanged(before, after).timeline).toEqual(after);
    after.tracks[2]!.clips.push(JSON.parse(JSON.stringify(after.tracks[2]!.clips[4])) as MediaClip);
    const { timeline } = shareUnchanged(before, after);
    expect(timeline).toEqual(after);
    expect(new Set(timeline.tracks[2]!.clips).size).toBe(6);
  });
});

describe("a version read beside another", () => {
  const checked = (saved: unknown) => { const read = Timeline.safeParse(saved); return read.success ? JSON.stringify(read.data) : JSON.stringify(read.error.issues); };
  const beside = (saved: unknown, prior?: Timeline) => {
    try {
      const { timeline, unchanged } = readBeside(saved, prior);
      const text = JSON.stringify(timeline);
      // The library keeps the stored text of a version the check changed nothing in.
      expect(unchanged).toBe(text === JSON.stringify(saved));
      for (const { clips } of timeline.tracks) expect(new Set(clips).size).toBe(clips.length);
      return text;
    } catch (error) { return JSON.stringify((error as z.ZodError).issues); }
  };
  /** How many clips were checked by the schema, since this was asked for. */
  const countChecks = () => {
    const spy = vi.spyOn(Timeline, "safeParse");
    onTestFinished(() => spy.mockRestore());
    return () => {
      const n = spy.mock.calls.reduce((sum, [saved]) => sum + (saved as Timeline).tracks.reduce((n, track) => n + track.clips.length, 0), 0);
      spy.mockClear();
      return n;
    };
  };
  const copy = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

  it.each([1, 2, 3, 4, 5])("is the same as one checked whole, whichever version it is beside (history %i)", seed => {
    const versions = history(seed, 12), alone = versions.map(checked);
    for (const order of [versions, versions.toReversed()]) {
      let prior: Timeline | undefined;
      for (const version of order) {
        expect(beside(copy(version), prior)).toBe(alone[versions.indexOf(version)]);
        prior = settle(readBeside(copy(version), prior).timeline);
      }
    }
    const shared = versions.map(version => readBeside(copy(version), undefined).timeline);
    for (const prior of shared) versions.forEach((version, i) => expect(beside(copy(version), prior)).toBe(alone[i]));
    // None of it changed what it was beside.
    expect(shared.map(version => JSON.stringify(version))).toEqual(alone);
  });

  it("checks what a save changed, and a clip a cut only moved for its place alone", () => {
    const first = readBeside(interview(), undefined).timeline, checks = countChecks();
    const cut = copy(applyOps(first, [{ op: "rippleDelete", start: 30, end: 31 }]));
    const clips = cut.tracks.flatMap(track => track.clips), was = new Map(first.tracks.flatMap(track => track.clips.map(clip => [clip.id, JSON.stringify(clip)])));
    const other = clips.filter(clip => was.get(clip.id) !== JSON.stringify(clip));
    const moved = other.filter(clip => was.has(clip.id) && was.get(clip.id) === JSON.stringify({ ...clip, timelineIn: (JSON.parse(was.get(clip.id)!) as Clip).timelineIn }));
    expect([clips.length > other.length, moved.length > 0]).toEqual([true, true]);
    const second = readBeside(cut, first).timeline;
    expect(checks()).toBe(other.length - moved.length);
    // The next version finds the moved ones where this one put them.
    expect(readBeside(copy(cut), second).timeline).toEqual(cut);
    expect(checks()).toBe(0);
  });

  it("reads old and damaged versions as the whole check does, beside any other", () => {
    const roll = dice(7), whole = (n: number) => Math.floor(roll(n));
    type Loose = Record<string, unknown>;
    const damage: ((clip: Loose, clips: unknown[]) => void)[] = [
      clip => { for (const key of ["enabled", "speed", "opacity", "effects"]) delete clip[key]; },
      clip => { clip.volume = undefined; },
      clip => { clip.oldField = { any: "thing" }; },
      clip => { const { id, ...rest } = clip; for (const key of Object.keys(clip)) delete clip[key]; Object.assign(clip, rest, { id }); },
      (clip, clips) => { clips.push({ ...clip, volume: 0.25 }); },
      (clip, clips) => { clips.unshift(copy(clip)); },
      clip => { clip.timelineIn = Number(clip.timelineIn) + 1; },
      clip => { clip.timelineIn = Number(clip.timelineIn) + 1; clip.volume = 0.5; },
      clip => { clip.transform = { x: 0.2 }; },
      clip => { clip.keyframes = [{ time: 0 }, { time: 1, transform: { x: 3 } }, { time: 2, transform: {} }]; },
    ];
    const broken: ((clip: Loose, clips: unknown[]) => void)[] = [
      clip => { clip.timelineIn = -1; }, clip => { clip.timelineIn = "1"; }, clip => { clip.timelineIn = null; }, clip => { delete clip.timelineIn; },
      clip => { clip.kind = "other"; }, clip => { delete clip.id; }, clip => { clip.volume = -1; },
      (_clip, clips) => { clips.push(null); }, (_clip, clips) => { clips.push(5); },
    ];
    const saved: unknown[] = [];
    for (const [round, version] of [...history(8, 10), ...history(9, 10)].entries()) {
      const old = copy(version) as unknown as { tracks: { clips: Loose[]; [key: string]: unknown }[]; [key: string]: unknown };
      for (let n = 0; n < 1 + whole(4); n++) {
        const { clips } = old.tracks[whole(old.tracks.length)]!;
        if (clips.length) damage[whole(damage.length)]!(clips[whole(clips.length)]!, clips);
      }
      if (round % 5 === 1) old.extra = "old";
      if (round % 5 === 2) old.tracks.push(copy(old.tracks[0]!));
      if (round % 5 === 3) { delete old.tracks[1]!.muted; old.tracks.push({ id: "bare", kind: "video", name: "No clips" } as never); }
      saved.push(copy(old));
      const { clips } = old.tracks[0]!, spoil = broken[round % broken.length]!;
      if (clips.length) { spoil(clips[whole(clips.length)]!, clips); saved.push(copy(old)); }
    }
    const { tracks: _tracks, ...noTracks } = interview();
    saved.push(noTracks, null, "text", [], { ...noTracks, tracks: {} }, { ...noTracks, tracks: [null, 3, { clips: "none" }] });
    const alone = saved.map(checked);
    const good = saved.filter(value => Timeline.safeParse(value).success);
    expect([good.length > 15, saved.length - good.length > 15]).toEqual([true, true]);
    for (const prior of [undefined, ...good]) {
      const next = prior && readBeside(copy(prior), undefined).timeline;
      saved.forEach((value, i) => expect(beside(copy(value), next), `version ${i}`).toBe(alone[i]));
    }
  });

  it("checks a clip again when its last check changed it, once", () => {
    const old = copy(interview()), clip = old.tracks[0]!.clips[0] as Partial<MediaClip>;
    delete clip.speed;
    const first = readBeside(old, undefined).timeline, checks = countChecks();
    // The library keeps the first one's clip for both, so what the second check found holds for that one.
    const next = shareUnchanged(first, readBeside(copy(first), first).timeline).timeline;
    expect(checks()).toBe(1);
    expect(next.tracks[0]!.clips[0]).toBe(first.tracks[0]!.clips[0]);
    readBeside(copy(first), next);
    expect(checks()).toBe(0);
  });

  it("relies on each clip being checked by itself, and its place apart from the rest of it", () => {
    // `readBeside` would pass over a rule that compares clips, or a clip's place with the rest of it. Check every clip
    // there again before adding one here. What is written can have such rules (WritableTimeline). It also keeps the
    // place a clip was saved with, so the check of a place may refuse one but not change it.
    const list = (field: z.ZodDefault<z.ZodArray<z.ZodTypeAny>>) => {
      const { element, _def: { minLength, maxLength, exactLength } } = field.removeDefault();
      expect([minLength, maxLength, exactLength]).toEqual([null, null, null]);
      return element;
    };
    expect(Timeline).toBeInstanceOf(z.ZodObject);
    expect(list(Timeline.shape.tracks)).toBe(Track);
    expect(Track).toBeInstanceOf(z.ZodObject);
    expect(list(Track.shape.clips)).toBe(Clip);
    expect(Clip).toBeInstanceOf(z.ZodDiscriminatedUnion);
    expect(Seconds).toBeInstanceOf(z.ZodNumber);
    expect(Seconds._def.coerce).toBe(false);
    for (const kind of Clip.options) {
      expect(kind).toBeInstanceOf(z.ZodObject);
      expect(kind.shape.timelineIn).toBe(Seconds);
    }
  });
});
