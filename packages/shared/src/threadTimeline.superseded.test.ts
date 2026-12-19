import { describe, expect, it } from "vitest";
import { applyOps, Change, makeMediaClip, makeTrack, timelineDuration, timelineFromKeepRanges, type MediaClip, type TimelineOp, type Timeline } from "@scarlet/timeline";
import { buildThreads, countReviewDecisions } from "./threads.js";
import { Task } from "./tasks.js";
import { threadTimeline } from "./threadTimeline.js";

const base = { ...timelineFromKeepRanges("project", "camera", [{ start: 0, end: 30 }]), version: "base" };
const at = (start: number, end = start) => ({ start, end });
function fixture(initial = base, tasks: Task[] = []) {
  const changes: Change[] = [];
  const versions = [initial];
  function save(label: string, range: ReturnType<typeof at>, change: TimelineOp[] | Timeline, threadId = "request", check?: string) {
    const from = versions.at(-1)!;
    const next = { ...(Array.isArray(change) ? applyOps(from, change) : change), version: "v" + versions.length };
    changes.push(Change.parse({ id: "c" + versions.length, threadId, taskId: threadId + "-task", projectId: "project", fromVersion: from.version, toVersion: next.version,
      author: { type: "agent", name: "Scarlet" }, state: "approved", description: label, createdAt: new Date(versions.length * 1000).toISOString(),
      timelineEdits: [{ label, range, check }], ...(Array.isArray(change) && { ops: change }) }));
    versions.push(next);
    return next;
  }
  const source = { changes, notes: [], tasks };
  const links = () => versions.map((v, i) => ({ version: v.version, parent: versions[i - 1]?.version ?? null }));
  // A version laid out for a save (`leftOut`) can be read, and is not in the history.
  const readVersion = (id: string) => id === "laid out" ? { ...structuredClone(initial), version: id } : versions.find(t => t.version === id);
  function rows() {
    const thread = buildThreads(source).find(t => t.id === "request")!;
    return threadTimeline(thread, versions.at(-1)!, links(), readVersion, 30, [], changes);
  }
  const count = () => countReviewDecisions(source, undefined, { head: versions.at(-1)!, links: links(), readVersion, fps: 30 });
  return { save, rows, count, changes, now: () => versions.at(-1)! };
}

describe("which edits still play on the working cut", () => {
  it("keeps identically named ripple cuts from separate saves at distinct neighboring joins", () => {
    const f = fixture();
    f.save("Trim pause", at(10), [{ op: "rippleDelete", start: 10, end: 10.25 }]);
    f.save("Trim pause", at(10.6), [{ op: "rippleDelete", start: 10.6, end: 10.85 }]);
    expect(f.rows().map(e => e.at)).toEqual([10, 10.6]);
  });

  it("says all that a cut took in two goes once an edge has been dragged, and dragged again where only the second go was listed", () => {
    const f = fixture();
    f.save("Cut the aside", at(10), [{ op: "rippleDelete", start: 10, end: 12 }]);
    f.save("Cut the breath", at(10), [{ op: "rippleDelete", start: 10, end: 11 }]);
    const drag = (to: number, changeId: string, version: string, removed: ReturnType<typeof at>) => {
      f.save("Adjusted", at(to), [{ op: "rippleDelete", start: to, end: to + 1 }]);
      Object.assign(f.changes.at(-1)!, { author: { type: "human", name: "Editor" }, ops: undefined, leftOut: { version, joins: [{ at: to, removed }] },
        timelineEdits: [{ label: "Cut the aside", range: at(to), replaces: { changeId, spot: 0 } }] });
    };
    const said = () => f.rows().map(e => [e.at, e.beforeCut]);
    drag(9, "c1", "base", at(9, 13));
    expect(said()).toEqual([[9, { version: "base", removed: at(9, 13) }]]);
    drag(8, "c2", "v1", at(8, 11));
    expect(said()).toEqual([[8, { version: "base", removed: at(8, 13) }]]);
  });

  it.each([["the first", 13, 11], ["the second", 11, 13]])("keeps the words of the go that took the most, %s, and the reasons of both, once an edge of a cut made in two has been dragged", (which, first, second) => {
    const f = fixture();
    f.save("Cut the aside", at(10), [{ op: "rippleDelete", start: 10, end: first }]);
    f.save("Cut the breath", at(10), [{ op: "rippleDelete", start: 10, end: second }]);
    const words = [{ summary: "An aside", reason: "Off topic." }, { summary: "A breath", reason: "Too loud." }];
    f.changes.forEach((change, i) => Object.assign(change.timelineEdits![0]!, words[i]));
    const said = () => f.rows().map(e => [e.summary, e.reason]), before = said();
    expect(before).toEqual([[which === "the first" ? "An aside" : "A breath", "Off topic. Too loud."]]);
    f.save("Adjusted", at(9.5), [{ op: "rippleDelete", start: 9.5, end: 10 }]);
    Object.assign(f.changes.at(-1)!, { author: { type: "human", name: "Editor" }, ops: undefined, leftOut: { version: "base", joins: [{ at: 9.5, removed: at(9.5, 14) }] },
      timelineEdits: [{ label: "Cut the aside", ...words[0], range: at(9.5), replaces: { changeId: "c1", spot: 0 } }] });
    expect(said()).toEqual(before);
  });

  describe.each([undefined, "Listen to the join"])("a cut made in more than one go and rejected (its question: %s)", check => {
    const rejected = (f: ReturnType<typeof fixture>, changeId: string, range: ReturnType<typeof at>, timeline: Timeline) => {
      f.save("Rejected", range, timeline);
      Object.assign(f.changes.at(-1)!, { rejects: true, timelineEdits: [{ label: "Cut the aside", range, replaces: { changeId, spot: 0 } }] });
    };
    const cuts = (f: ReturnType<typeof fixture>) => f.rows().filter(e => e.beforeCut && !e.rejected).map(e => [e.label, e.at, e.beforeCut, e.check]);
    it.each<[string, Array<[number, number]>, [number, number]]>([
      ["wider than it was", [[10, 12], [10, 11]], [9, 14]],
      ["over part of it", [[10, 12], [10, 11]], [10.5, 12.5]],
      ["over the end of it", [[10, 12], [10, 11]], [12, 16]],
      ["which had been made in three goes", [[10, 12], [10, 11], [10, 11]], [9, 16]],
      ["at the end of the video", [[27, 30], [25, 27]], [24, 30]],
    ])("has no part in the row of a cut made there since, %s", (_, goes, [from, to]) => {
      const f = fixture();
      for (const [start, end] of goes) f.save("Cut the aside", at(start), [{ op: "rippleDelete", start, end }], "request", f.changes.length ? check : undefined);
      rejected(f, "c1", at(goes.at(-1)![0], goes[0]![1] + goes.length - 1), base);
      expect(cuts(f)).toEqual([]);
      f.save("Cut it again", at(from), [{ op: "rippleDelete", start: from, end: to }]);
      expect(cuts(f)).toEqual([["Cut it again", from, { version: `v${goes.length + 1}`, removed: at(from, to) }, undefined]]);
    });

    it("has no part in it where another cut was made elsewhere meanwhile, or came to that join from before", () => {
      const f = fixture();
      f.save("Cut the cough", at(5), [{ op: "rippleDelete", start: 5, end: 6 }]);
      const before = f.save("Cut the aside", at(9), [{ op: "rippleDelete", start: 9, end: 11 }]);
      f.save("Cut the breath", at(9), [{ op: "rippleDelete", start: 9, end: 10 }], "request", check);
      f.save("Cut the pause", at(16), [{ op: "rippleDelete", start: 16, end: 17 }]);
      rejected(f, "c2", at(9, 12), applyOps(applyOps(base, [{ op: "rippleDelete", start: 5, end: 6 }]), [{ op: "rippleDelete", start: 19, end: 20 }]));
      expect(cuts(f)).toEqual([["Cut the cough", 5, { version: "base", removed: at(5, 6) }, undefined], ["Cut the pause", 19, { version: "v3", removed: at(16, 17) }, undefined]]);
      f.save("Cut it again", at(4), [{ op: "rippleDelete", start: 4, end: 13 }]);
      expect(cuts(f)).toEqual([["Cut the cough", 4, { version: "base", removed: at(4, 14) }, undefined], ["Cut the pause", 10, { version: "v3", removed: at(16, 17) }, undefined]]);
      expect(before.version).toBe("v2");
    });
  });

  it.each([
    ["after", "in past its first go", 10, 11, 12.5, 14],
    ["before", "in past its first go", 9, 10, 8, 9.5],
    ["after", "in past its second go", 10, 11, 9, 11.5],
    ["before", "in past its second go", 9, 10, 10.5, 13],
  ])("is one row for a cut that took more %s it in a second go, once it is dragged %s and out at its other end", (_, _in, from, to, start, end) => {
    const f = fixture();
    f.save("Cut the aside", at(10), [{ op: "rippleDelete", start: 10, end: 12 }]);
    f.save("Cut the breath", at(from), [{ op: "rippleDelete", start: from, end: to }]);
    f.save("Adjusted", at(start), applyOps(base, [{ op: "rippleDelete", start, end }]));
    Object.assign(f.changes.at(-1)!, { author: { type: "human", name: "Editor" }, leftOut: { version: "base", joins: [{ at: start, removed: at(start, end) }] },
      timelineEdits: [{ label: "Cut the aside", range: at(start), replaces: { changeId: "c1", spot: 0 } }] });
    expect(f.rows().map(e => [e.changeId, e.label, e.at, e.beforeCut])).toEqual([["c3", "Cut the aside", start, { version: "base", removed: at(start, end) }]]);
  });

  it.each<[string, Array<[number, number]>, number, [number, number], number]>([
    ["the later one first", [[11, 12], [10, 11]], 10, [10, 12], 1],
    ["three of them", [[12, 14], [11, 12], [10, 11]], 10, [10, 14], 1],
    ["the second before the first", [[10, 11], [8, 10]], 8, [8, 11], 1],
    ["with a name for each", [[11, 12], [10, 11]], 10, [10, 12], 2],
  ])("shows all that one save took out at a join in steps that meet: %s", (_, steps, join, removed, names) => {
    const f = fixture();
    f.save("Cut the aside", at(join), steps.map(([start, end]) => ({ op: "rippleDelete", start, end })));
    if (names === 2) f.changes.at(-1)!.timelineEdits!.push({ label: "Cut the cough", range: at(join) });
    expect(f.rows().map(e => [e.changeId, e.spot, e.at, e.beforeCut])).toEqual([["c1", 0, join, { version: "base", removed: at(...removed) }]]);
  });

  describe("a save whose steps meet at a join", () => {
    const steps = (from: number, middle: number, to: number): TimelineOp[] => [{ op: "rippleDelete", start: middle, end: to }, { op: "rippleDelete", start: from, end: middle }];
    const said = (f: ReturnType<typeof fixture>) => f.rows().map(e => [e.spot, e.at, e.beforeCut?.removed, e.summary]);
    it.each([["first", 14, "Took the aside out"], ["second", 11, "Took the cough out"]])("has the words of the longer of two it named, the %s", (_, middle, words) => {
      const f = fixture();
      f.save("Cut the aside", at(10), steps(10, middle, 15));
      f.changes.at(-1)!.timelineEdits = [{ label: "Cut the aside", range: at(10), summary: "Took the aside out" }, { label: "Cut the cough", range: at(10), summary: "Took the cough out" }];
      expect(said(f)).toEqual([[0, 10, at(10, 15), words]]);
    });
    it("has the reason for the longer one where the one it named says none", () => {
      const f = fixture();
      f.save("Cut the aside", at(10), steps(10, 11, 15));
      Object.assign(f.changes.at(-1)!, { cutReasons: [{ start: 10, end: 11, reason: "A breath", summary: "Took a breath out" }, { start: 11, end: 15, reason: "An aside", summary: "Took the aside out" }] });
      expect(said(f)).toEqual([[0, 10, at(10, 15), "Took the aside out"]]);
    });
    it("shows all of it where another edit is named over the join too", () => {
      const f = fixture();
      f.save("Cut the aside", at(10), steps(10, 11, 15));
      f.changes.at(-1)!.timelineEdits!.push({ label: "Lowered the music", kind: "audio", range: at(8, 14) });
      expect(said(f).filter(([spot]) => spot === 0)).toEqual([[0, 10, at(10, 15), undefined]]);
    });
    it("shows all of it where it named nothing", () => {
      const f = fixture();
      f.save("Cut the aside", at(10), steps(10, 11, 15));
      Object.assign(f.changes.at(-1)!, { timelineEdits: undefined, ranges: [at(10)] });
      expect(said(f)).toEqual([[0, 10, at(10, 15), undefined]]);
    });
  });

  it("lists both cuts of a save that named neither where they are so close that their places are saved as one", () => {
    const f = fixture();
    f.save("Tightened", at(0, 0.5), [{ op: "rippleDelete", start: 5.5, end: 10.5 }, { op: "rippleDelete", start: 0, end: 5 }]);
    Object.assign(f.changes.at(-1)!, { timelineEdits: undefined, ranges: [at(0, 0.5)] });
    expect(f.rows().flatMap(e => e.beforeCut ? [e.beforeCut.removed] : [])).toEqual([at(0, 5), at(5.5, 10.5)]);
  });

  describe.each<[string, Array<[number, number]>]>([
    ["the later one first", [[20, 22], [10, 12]]],
    ["the earlier one first", [[10, 12], [18, 20]]],
  ])("a save made of two cuts, %s", (_, steps) => {
    const ops = steps.map(([start, end]): TimelineOp => ({ op: "rippleDelete", start, end }));
    const listed = (f: ReturnType<typeof fixture>) => f.rows().map(e => [e.changeId, e.spot, e.label, e.at, e.beforeCut]);
    const first = ["c1", 0, "Cut the aside", 10, { version: "base", removed: at(10, 12) }], second = { version: "base", removed: at(20, 22) };
    it("lists the one it named no edit for too", () => {
      const f = fixture();
      f.save("Cut the aside", at(10), ops);
      expect(listed(f)).toEqual([first, ["c1", 1, "Cut", 18, second]]);
    });
    it("shows the footage of each where it named none, though the places saved for them are a rounding error beside their joins", () => {
      const f = fixture();
      f.save("Tightened", at(10), ops);
      Object.assign(f.changes.at(-1)!, { timelineEdits: undefined, ranges: [at(10 - 2e-15), at(18 + 4e-15)] });
      expect(listed(f)).toEqual([["c1", 0, "Tightened", 10, first[4]], ["c1", 1, "Tightened", 18, second]]);
    });
    it("shows what it took at an earlier cut's join on that cut", () => {
      const f = fixture();
      f.save("Cut the cough", at(18), [{ op: "rippleDelete", start: 18, end: 19 }]);
      f.save("Cut the aside", at(10), steps.map(([start, end]): TimelineOp => ({ op: "rippleDelete", start: start < 15 ? start : start === 20 ? 18 : 16, end: end < 15 ? end : end === 22 ? 20 : 18 })));
      expect(listed(f)).toEqual([["c2", 0, "Cut the aside", 10, { version: "v1", removed: at(10, 12) }], ["c1", 0, "Cut the cough", 16, { version: "base", removed: at(18, 21) }]]);
    });
  });

  it("keeps two cuts of one save as the one edit it named around them", () => {
    const f = fixture();
    f.save("Tightened it", at(5, 25), [{ op: "rippleDelete", start: 20, end: 22 }, { op: "rippleDelete", start: 10, end: 12 }]);
    expect(f.rows().map(e => [e.label, e.affected?.map(part => part.start).sort()])).toEqual([["Tightened it", [10, 18]]]);
  });

  it("numbers a cut that a save named no edit for after its to-dos, which are saved by their number", () => {
    const f = fixture();
    f.save("Cut the aside", at(10), [{ op: "rippleDelete", start: 20, end: 22 }, { op: "rippleDelete", start: 10, end: 12 },
      { op: "addMarker", marker: { id: "todo", time: 3, text: "Pick a photo", kind: "todo", author: "Scarlet" } }] as TimelineOp[]);
    expect(f.rows().map(e => [e.spot, e.label])).toEqual([[1, "Pick a photo"], [0, "Cut the aside"], [2, "Cut"]]);
  });

  describe.each(["in steps", "as a whole video"])("a cut Scarlet revised, saved %s", how => {
    const ripple = (...cuts: Array<[number, number]>): TimelineOp[] => cuts.map(([start, end]) => ({ op: "rippleDelete", start, end }));
    /** A new version of the edit `changeId`, which leaves the video as cutting `ops` out of `on` does. */
    const revise = (f: ReturnType<typeof fixture>, changeId: string, range: ReturnType<typeof at>, ops: TimelineOp[], on?: Timeline, threadId?: string) => {
      f.save("Cut more", range, how === "in steps" && !on ? ops : applyOps(on ?? f.now(), ops), threadId);
      Object.assign(f.changes.at(-1)!.timelineEdits![0]!, { replaces: { changeId, spot: 0 } });
    };
    const cuts = (f: ReturnType<typeof fixture>) => f.rows().map(e => [e.changeId, e.kind, e.at, e.beforeCut, e.previous.map(ref => ref.changeId)]);
    const shots = { ...base, tracks: base.tracks.map(track => track.kind === "video" ? { ...track, clips: [makeMediaClip("camera", 0, 10, 0), makeMediaClip("studio", 40, 60, 10)] } : { ...track, clips: [] }) };

    it.each<[string, Timeline, [number, number], number, Array<[number, number]>, [number, number]]>([
      ["more before it", base, [10, 12], 9, [[9, 10]], [9, 12]],
      ["more after it", base, [10, 12], 10, [[10, 11]], [10, 13]],
      ["more on both sides", base, [10, 12], 9, [[10, 11], [9, 10]], [9, 13]],
      ["more at the start of the video", base, [0, 2], 0, [[0, 1]], [0, 3]],
      ["more at the end of the video", base, [28, 30], 27, [[27, 28]], [27, 30]],
      ["more of the shot before, between two recordings", shots, [10, 12], 9, [[9, 10]], [9, 12]],
      ["more of the shot after, between two recordings", shots, [8, 10], 8, [[8, 9]], [8, 11]],
      ["more of the talk before a pause where nothing plays", { ...base, tracks: base.tracks.map(track => track.kind === "video" ? { ...track, clips: [makeMediaClip("camera", 0, 10, 0), makeMediaClip("camera", 10, 28, 12)] } : track) }, [10, 12], 9, [[9, 10]], [9, 12]],
      ["more of the talk under a track of B-roll", { ...base, tracks: [{ ...makeTrack("video", "B-roll", "broll"), clips: [makeMediaClip("skyline", 0, 3, 20)] }, ...base.tracks] }, [10, 12], 9, [[9, 10]], [9, 12]],
      ["more of a shot that plays backwards", { ...base, tracks: base.tracks.map(track => track.kind === "video" ? { ...track, clips: [makeMediaClip("camera", 40, 70, 0, { reverse: true })] } : track) }, [10, 12], 9, [[9, 10]], [9, 12]],
      ["more, at times between two frames", base, [10.1, 12.3], 9.7, [[9.7, 10.1]], [9.7, 12.3]],
      ["more after it, on a shot whose times add up only to a rounding error", { ...base, tracks: base.tracks.map(track => track.kind === "video" ? { ...track, clips: [makeMediaClip("camera", 139, 148, 0), makeMediaClip("camera", 55, 74, 9)] } : track) }, [175 / 30, 295 / 30], 175 / 30, [[175 / 30, 242 / 30]], [175 / 30, 362 / 30]],
    ])("shows all that its versions took: %s", (_, first, [start, end], join, more, removed) => {
      const f = fixture(first);
      f.save("Cut the aside", at(start), ripple([start, end]));
      revise(f, "c1", at(join), ripple(...more));
      expect(cuts(f)).toEqual([["c2", "cut", expect.closeTo(join, 9), { version: "base", removed: { start: expect.closeTo(removed[0], 9), end: expect.closeTo(removed[1], 9) } }, ["c1"]]]);
    });

    it("shows it after a third version, and after one that gave some of it back at one side and took more at the other", () => {
      const f = fixture();
      f.save("Cut the aside", at(10), ripple([10, 12]));
      revise(f, "c1", at(9), ripple([9, 10]));
      revise(f, "c2", at(9), ripple([9, 10]));
      expect(cuts(f)).toEqual([["c3", "cut", 9, { version: "base", removed: at(9, 13) }, ["c1", "c2"]]]);
      revise(f, "c3", at(11), ripple([11, 15]), base);
      expect(cuts(f)).toEqual([["c4", "cut", 11, { version: "base", removed: at(11, 15) }, ["c1", "c2", "c3"]]]);
    });

    it("shows what its second version took where a third one gave back all that the first had", () => {
      const f = fixture();
      f.save("Cut the aside", at(10), ripple([10, 12]));
      revise(f, "c1", at(8), ripple([8, 10]));
      revise(f, "c2", at(8), ripple([8, 10]), base);
      expect(cuts(f)).toEqual([["c3", "cut", 8, { version: "base", removed: at(8, 10) }, ["c1", "c2"]]]);
    });

    it.each<[string, [number, number], [number, number], number]>([
      ["its start", [10, 14], [11, 14], 11],
      ["its end", [10, 14], [10, 13], 10],
      ["both ends", [10, 14], [11, 13], 11],
      ["its end and took more before it", [10, 14], [8, 12], 8],
      ["its start and took more after it", [10, 14], [12, 17], 12],
      ["its end, at the start of the video", [0, 4], [0, 3], 0],
      ["its start, at the end of the video", [26, 30], [27, 30], 27],
    ])("is still that cut, with what is out, where the new version gave some of it back at %s", (_, first, out, join) => {
      const f = fixture();
      f.save("Cut the aside", at(first[0]), ripple(first));
      revise(f, "c1", at(join), ripple(out), base);
      expect(cuts(f)).toEqual([["c2", "cut", join, { version: "base", removed: at(...out) }, ["c1"]]]);
    });

    it("leaves what another request cut beside it to that cut, and shows only its own where the first version is back", () => {
      const f = fixture();
      f.save("Cut the aside", at(10), ripple([10, 12]));
      f.save("Cut the cough", at(10), ripple([10, 11]), "later");
      revise(f, "c1", at(9), ripple([9, 10]));
      expect(cuts(f)).toEqual([["c3", "cut", 9, { version: "base", removed: at(9, 12) }, ["c1"]]]);
      // With that cut between them it says the longer of what its two versions took.
      for (const [first, cough, more, start] of [[[10, 12], [10, 11], [10, 11], 10], [[12, 14], [11, 12], [10, 11], 12]] as const) {
        const between = fixture();
        between.save("Cut the aside", at(first[0]), ripple([...first]));
        between.save("Cut the cough", at(cough[0]), ripple([...cough]), "later");
        revise(between, "c1", at(10), ripple([...more]));
        expect(cuts(between)).toEqual([["c3", "cut", 10, { version: "base", removed: at(start, start + 2) }, ["c1"]]]);
      }
      // The sound either side of that join can fade across it, over what the other cut took.
      const faded = fixture(), video = base.tracks[0]!, voice = { ...makeTrack("audio", "Dialogue", "dialogue") };
      faded.save("Cut the aside", at(10), ripple([10, 12]));
      faded.save("Cut the breath", at(10), { ...base, tracks: [{ ...video, clips: [makeMediaClip("camera", 0, 10, 0, { volume: 0 }), makeMediaClip("camera", 12.2, 30, 10, { volume: 0 })] },
        { ...voice, clips: [makeMediaClip("camera", 0, 10.2, 0, { audioFadeOut: 0.4 }), makeMediaClip("camera", 12, 30, 9.8, { audioFadeIn: 0.4 })] }] }, "later");
      revise(faded, "c1", at(9), ripple([9, 10]));
      expect(cuts(faded)).toEqual([["c3", "cut", 9, { version: "base", removed: at(9, 12) }, ["c1"]]]);
      const g = fixture();
      g.save("Cut the aside", at(10), ripple([10, 12]));
      revise(g, "c1", at(20), ripple([20, 22]), base);
      expect(g.rows().map(e => [e.changeId, e.at, e.beforeCut!.removed.end - e.beforeCut!.removed.start])).toEqual([["c2", 20, 2]]);
    });

    it("is where the new version cut, though the first one's cut is still out elsewhere", () => {
      const f = fixture();
      f.save("Cut the aside", at(10), ripple([10, 14]));
      revise(f, "c1", at(20), ripple([20, 22]));
      expect(cuts(f)).toEqual([["c2", "cut", 20, { version: "v1", removed: at(20, 22) }, ["c1"]]]);
      // A third version beside the first one's cut has both.
      revise(f, "c2", at(9), ripple([9, 10]));
      expect(cuts(f)).toEqual([["c3", "cut", 9, { version: "base", removed: at(9, 14) }, ["c1", "c2"]]]);
    });

    it.each<[string, ReturnType<typeof at>]>([["at a hundredth beside its join", at(10.04)], ["by a stretch around it", at(9, 13)]])("is at its join where the new version gave some of it back and is named %s", (_, named) => {
      const f = fixture();
      f.save("Cut the aside", at(10), ripple([10, 14]));
      revise(f, "c1", named, ripple([10, 13]), base);
      expect(cuts(f)).toEqual([["c2", "cut", 10, { version: "base", removed: at(10, 13) }, ["c1"]]]);
    });

    it.each<[string, Array<[number, number]>]>([["before", [[10, 12], [11, 12]]], ["after", [[13, 14], [10, 12]]]])("is one row with the cut beside it where its new version took as much as it gave back, made %s that one", (made, saves) => {
      const f = fixture();
      for (const [start, end] of saves) f.save("Cut", at(start), ripple([start, end]));
      revise(f, made === "before" ? "c1" : "c2", at(11), ripple([11, 14]), base);
      expect(f.rows().map(e => [e.at, e.beforeCut])).toEqual([[11, { version: "base", removed: at(11, 14) }]]);
    });

    it("is one row with the cut a moment after it, with all that both took, where its new version took that moment too and more after", () => {
      const f = fixture();
      f.save("Cut the aside", at(10), ripple([10, 12]));
      f.save("Cut the cough", at(11), ripple([11, 13]));
      revise(f, "c1", at(9), ripple([9, 12]));
      expect(f.rows().map(e => [e.at, e.beforeCut])).toEqual([[9, { version: "base", removed: at(9, 16) }]]);
    });

    it("shows that in the clock of the video its first version was cut from, whatever was cut ahead of it since", () => {
      const f = fixture();
      f.save("Cut the aside", at(20), ripple([20, 21]));
      f.save("Cut the cough", at(22), ripple([22, 23]));
      f.save("Cut the opening", at(2), ripple([2, 5]));
      revise(f, "c1", at(16), ripple([16, 22]));
      expect(f.rows().map(e => [e.at, e.beforeCut])).toEqual([[2, { version: "v2", removed: at(2, 5) }], [16, { version: "base", removed: at(19, 27) }]]);
    });

    it("shows all of it where another request laid a shot in at its join before the new version took more", () => {
      const f = fixture();
      f.save("Cut the aside", at(10), ripple([10, 12]));
      f.save("Show the skyline", at(10, 13), [{ op: "rippleInsertGap", at: 10, duration: 3 }, { op: "addClip", trackId: base.tracks[0]!.id, clip: makeMediaClip("skyline", 0, 3, 10, { id: "laid" }) }], "later");
      revise(f, "c1", at(9), ripple([9, 10]));
      expect(cuts(f)).toEqual([["c3", "cut", 9, { version: "base", removed: at(9, 12) }, ["c1"]]]);
    });

    it("is on the version its new version was made on where that took all that is out, whatever its times round to", () => {
      for (let frame = 190; frame < 210; frame++) {
        const f = fixture();
        f.save("Cut the aside", at(10), ripple([10, 12]));
        f.save("Put it back", at(10, 12), base, "later");
        f.save("Cut the start", at(0.5), ripple([0.5, 1.9]), "later");
        revise(f, "c1", at(frame / 30), ripple([frame / 30, (frame + 51) / 30]));
        expect(f.rows().map(e => [e.changeId, e.beforeCut?.version])).toEqual([["c4", "v3"]]);
      }
    });

    it("stays one edit where the new version made several cuts", () => {
      const f = fixture();
      f.save("Cut the aside", at(10), ripple([10, 12]));
      revise(f, "c1", at(8.5, 16), ripple([15, 16], [9, 10]));
      const [edit] = f.rows();
      expect([edit!.changeId, edit!.beforeCut, edit!.affected?.map(part => part.start).sort((a, b) => a - b)]).toEqual(["c2", undefined, [9, 14]]);
    });

    it("is what the new version did there where that took nothing out, or was a zoom in on footage it moved the cut from", () => {
      const f = fixture();
      f.save("Cut the aside", at(10), ripple([10, 12]));
      revise(f, "c1", at(10), [{ op: "addMarker", marker: { id: "look", time: 10, text: "Check this join", kind: "todo", author: "agent" } } as TimelineOp]);
      expect(f.rows().map(e => [e.changeId, e.beforeCut])).toEqual([["c2", undefined]]);
      const g = fixture(), moved = applyOps(base, ripple([11, 13])), { id } = moved.tracks[0]!.clips.at(-1)!;
      g.save("Cut the aside", at(10), ripple([10, 12]));
      revise(g, "c1", at(11, 14), [{ op: "splitClip", clipId: id, at: 14, newClipId: "after" }, { op: "updateClip", clipId: id, patch: { transform: { scale: 1.4 } } } as TimelineOp], moved);
      expect(g.rows().map(e => [e.changeId, e.kind, e.beforeCut])).toEqual([["c2", "zoom", undefined]]);
    });

    it.each([["request"], ["other"]])("is not a cut where a reject put it back but for a breath, by the request that made it or another: %s", thread => {
      const f = fixture();
      f.save("Cut the aside", at(10), ripple([10, 14]), thread);
      revise(f, "c1", at(10, 13), ripple([13, 14]), base);
      Object.assign(f.changes.at(-1)!, { rejects: true });
      expect(f.rows().map(e => [e.changeId, e.kind, e.beforeCut])).toEqual([["c2", "restore", undefined]]);
    });

    it("is another edit where the new version laid something in where it cut more", () => {
      const f = fixture();
      f.save("Cut the aside", at(10), ripple([10, 12]));
      revise(f, "c1", at(10), [...ripple([10, 11]), { op: "rippleInsertGap", at: 10, duration: 3 }, { op: "addClip", trackId: base.tracks[0]!.id, clip: makeMediaClip("skyline", 0, 3, 10, { id: "laid" }) }]);
      expect(f.rows().map(e => [e.changeId, e.beforeCut])).toEqual([["c2", undefined]]);
    });

    it("shows all that its versions took where another request made the first of them, and nothing that one's own other cuts took", () => {
      const f = fixture();
      f.save("Cut the aside", at(10), ripple([10, 12]), "other");
      revise(f, "c1", at(9), ripple([9, 10]));
      expect(cuts(f)).toEqual([["c2", "cut", 9, { version: "base", removed: at(9, 12) }, ["c1"]]]);
      revise(f, "c2", at(8), ripple([8, 9]));
      expect(cuts(f)).toEqual([["c3", "cut", 8, { version: "base", removed: at(8, 12) }, ["c1", "c2"]]]);
      // Its second cut, a word further on, meets the new version of its first.
      const g = fixture();
      g.save("Cut the aside", at(10), ripple([13, 16], [10, 12]), "other");
      g.changes.at(-1)!.timelineEdits!.push({ label: "Cut the cough", range: at(11) });
      revise(g, "c1", at(10), ripple([10, 11]));
      expect(cuts(g)).toEqual([["c2", "cut", 10, { version: "base", removed: at(10, 13) }, ["c1"]]]);
    });

    it("shows only its own where the version before it was rejected and another request has cut some of that since", () => {
      const f = fixture();
      f.save("Cut the aside", at(10), ripple([10, 15]));
      f.save("Rejected", at(10, 15), base);
      Object.assign(f.changes.at(-1)!, { rejects: true });
      Object.assign(f.changes.at(-1)!.timelineEdits![0]!, { replaces: { changeId: "c1", spot: 0 } });
      f.save("Cut the cough", at(13), ripple([13, 15]), "other");
      revise(f, "c2", at(10), ripple([10, 13]));
      expect(cuts(f).map(([id, , join, before]) => [id, join, before])).toEqual([["c4", 10, { version: "v3", removed: at(10, 13) }]]);
    });

    it.each([["", []], [", a rounding error beside another request's cut aside", [[11.99, 14]]]] as Array<[string, Array<[number, number]>]>)("has nothing of it where the new version gave all of it back%s", (_, left) => {
      const f = fixture();
      f.save("Cut the aside", at(10), ripple([10, 12]));
      if (left.length) f.save("Cut the cough", at(10), ripple([10, 12]), "later");
      revise(f, "c1", at(10, 12), ripple(...left), base);
      expect(f.rows().filter(e => e.beforeCut)).toEqual([]);
    });
  });

  it("keeps a cut listed where a save of the whole video since leaves out more on both sides of it", () => {
    const f = fixture();
    f.save("Cut the aside", at(10), [{ op: "rippleDelete", start: 10, end: 12 }]);
    f.save("Tightened", at(8), timelineFromKeepRanges("project", "camera", [{ start: 0, end: 8 }, { start: 14, end: 30 }]));
    Object.assign(f.changes.at(-1)!, { leftOut: { version: "laid out", joins: [{ at: 8, removed: at(8, 14) }] } });
    expect(f.rows().map(e => [e.changeId, e.at, e.beforeCut])).toEqual([["c1", 8, { version: "base", removed: at(8, 14) }]]);
  });

  it("keeps the question about a cut whose sound still jumps there when the picture shows an earlier passage over what follows", () => {
    const tracks = (picture: MediaClip[], sound: MediaClip[]) => [{ ...makeTrack("video", "Camera", "v1"), clips: picture }, { ...makeTrack("audio", "Voice", "a1"), clips: sound }];
    const f = fixture({ ...base, tracks: tracks([makeMediaClip("camera", 0, 60, 0)], [makeMediaClip("camera", 0, 60, 0)]) });
    f.save("Cut the demo", at(20), [{ op: "rippleDelete", start: 20, end: 24 }], "request", "Listen to the join");
    const met = f.save("Trim the pause", at(18), [{ op: "rippleDelete", start: 18, end: 20 }], "later");
    f.save("Show the first try again", at(18, 22), { ...met, tracks: tracks([makeMediaClip("camera", 0, 18, 0), makeMediaClip("camera", 5, 9, 18), makeMediaClip("camera", 28, 60, 22)], met.tracks[1]!.clips as MediaClip[]) }, "later");
    expect(f.rows()).toMatchObject([{ changeId: "c1", at: 18, check: "Listen to the join", beforeCut: { version: "base", removed: at(20, 24) } }]);
  });

  it.each([["a second one", 8, 6.6, 12], ["the only one", 12, 6.6, 12]])("lists a cut of the end of the video, %s, whose time comes out a rounding error past where the video ends now", (_, end, start, all) => {
    const f = fixture({ ...timelineFromKeepRanges("project", "camera", [{ start: 131, end: 143 }]), version: "base" });
    if (end < 12) f.save("Drop the goodbye", at(end), [{ op: "rippleDelete", start: end, end: 12 }]);
    const last = f.save("End sooner", at(start), [{ op: "rippleDelete", start, end }]);
    expect(timelineDuration(last)).toBeLessThan(start);
    const [row, ...others] = f.rows();
    expect(others).toEqual([]);
    expect([row?.at, row?.beforeCut?.removed.start, row?.beforeCut?.removed.end].map(t => Math.round(t! * 1e6) / 1e6)).toEqual([start, start, all]);
    expect(row!.beforeCut!.version).toBe("base");
  });

  it("marks each cut of an edit that made several, the one that took the end of the video too, after a later cut", () => {
    const f = fixture({ ...timelineFromKeepRanges("project", "camera", [{ start: 131, end: 143 }]), version: "base" });
    f.save("Tidy the ending", at(4.4, 6.1), [{ op: "rippleDelete", start: 6.2, end: 12 }, { op: "rippleDelete", start: 4.8, end: 4.9 }]);
    f.save("Trim the pause", at(3.5), [{ op: "rippleDelete", start: 3.5, end: 3.6 }]);
    const tidy = f.rows().find(e => e.changeId === "c1");
    expect(tidy?.affected?.map(part => [Math.round(part.start * 1e6) / 1e6, part.kind, Math.round(part.removedSeconds! * 1e6) / 1e6])).toEqual([[4.7, "cut", 0.1], [6, "cut", 5.8]]);
  });

  it.each([false, true])("keeps the frame of footage between two independent cuts (flagged = %s)", flagged => {
    const f = fixture();
    const next = 10 + 1 / 30;
    const first = f.save("Retake", at(10), [{ op: "rippleDelete", start: 10, end: 11 }], "request", flagged ? "Listen to the retake" : undefined);
    const second = f.save("Breath", at(next), [{ op: "rippleDelete", start: next, end: next + 1 }], "request", flagged ? "Listen to the breath" : undefined);
    expect(second.tracks[0]!.clips[1]).toMatchObject({ sourceIn: 11, sourceOut: 11 + 1 / 30 });
    expect(f.rows().map(e => [e.changeId, e.at, e.beforeCut?.version])).toEqual([["c1", 10, "base"], ["c2", next, first.version]]);
  });

  it.each<[string, [recording: string, from: number, to: number, reverse?: boolean][], number, number]>([
    ["that took a shot of another recording", [["camera", 0, 20], ["capture", 0, 6], ["camera", 20, 60]], 18, 28],
    ["between a teaser and the talk", [["camera", 100, 120], ["camera", 0, 40]], 18, 22],
    ["where one recording gives way to another", [["camera", 0, 20], ["capture", 0, 20]], 18, 22],
    ["inside a passage that plays backwards", [["camera", 0, 20], ["camera", 100, 120, true], ["camera", 20, 40]], 26, 30],
  ])("keeps the question about a cut %s when another conversation's cut meets it", (_, pieces, start, end) => {
    let from = 0;
    const clips = pieces.map(([recording, sourceIn, sourceOut, reverse]) => makeMediaClip(recording, sourceIn, sourceOut, (from += sourceOut - sourceIn) - (sourceOut - sourceIn), { reverse }));
    const f = fixture({ ...base, tracks: base.tracks.map((track, i) => i ? track : { ...track, clips }) });
    f.save("Cut the demo", at(start), [{ op: "rippleDelete", start, end }], "request", "Listen to the join");
    f.save("Trim the pause", at(start - 2), [{ op: "rippleDelete", start: start - 2, end: start }], "later");
    expect(f.rows()).toMatchObject([{ changeId: "c1", at: start - 2, check: "Listen to the join", beforeCut: { version: "base", removed: at(start, end) } }]);
  });

  it.each([true, false])("keeps the cut when its footage is reused elsewhere (copy enabled = %s)", enabled => {
    const f = fixture();
    f.save("Cut the retake", at(10), [{ op: "rippleDelete", start: 10, end: 12 }]);
    const copy = makeMediaClip("camera", 10, 12, 20, { enabled });
    f.save("Store alternate", at(20, 22), [{ op: "addTrack", track: { ...makeTrack("video", "Alternate", "alt"), clips: [copy] } }], "later");
    expect(f.rows()).toMatchObject([{ kind: "cut", at: 10 }]);
  });

  it.each(["removed", "resolved"])("retires a To do %s by a full timeline save", how => {
    const f = fixture();
    const marker = { id: "logo", text: "Add logo", time: 10, kind: "todo" as const, resolved: false };
    const marked = f.save("Logo", at(10), [{ op: "addMarker", marker }]);
    f.save("Unrelated snapshot", at(3), { ...marked, markers: [{ ...marker, time: 11 }] }, "later");
    expect(f.rows()).toMatchObject([{ marker: true, check: "Add logo" }]);
    f.save("Finish to-do", at(10), { ...marked, markers: how === "removed" ? [] : [{ ...marker, resolved: true }] }, "later");
    expect(f.rows()).toEqual([]);
  });

  it.each([false, true])("follows only the surviving named overlay footage through a split and move (scoped = %s)", scoped => {
    const initial = { ...timelineFromKeepRanges("project", "camera", [at(0, 90)]), version: "base" };
    const track = makeTrack("video", "Screen", "screen");
    track.clips.push(makeMediaClip("capture", 0, 30, 0, { id: "screen" }));
    initial.tracks.push(track);
    const f = fixture(initial);
    const zoom = (clipId: string, scale: number): TimelineOp => ({ op: "updateClip", clipId, patch: { transform: { scale } } });
    const range = scoped ? at(4, 18) : at(0, 30);
    f.save("Screen zoom", range, [zoom("screen", 1.5)], "request", "Check the zoom");
    f.save("Split", at(10), [{ op: "splitClip", clipId: "screen", at: 10, newClipId: "screen-right" }], "later");
    f.save("Reset left", at(0, 10), [zoom("screen", 1)], "later");
    expect(f.rows().map(e => e.range)).toEqual([at(10, scoped ? 18 : 30)]);
    f.save("Move remaining zoom", at(40, 60), [{ op: "moveClip", clipId: "screen-right", timelineIn: 40 }], "later");
    expect(f.rows().map(e => e.range)).toEqual([at(40, scoped ? 48 : 60)]);
    // Reusing the original footage with identical framing is an independent edit.
    const copy = makeMediaClip("capture", 0, 30, 0, { id: "replay", transform: { scale: 1.5 } });
    f.save("Replay", at(0, 30), [{ op: "addClip", trackId: "screen", clip: copy }], "later");
    f.save("Reset right", at(40, 60), [zoom("screen-right", 1)], "later");
    expect(f.rows()).toEqual([]);
  });

  it.each(["split", "ripple"])("follows a child with an engine-generated id after a %s", mode => {
    const f = fixture();
    const id = base.tracks[0]!.clips[0]!.id;
    const zoom = (clipId: string, scale: number): TimelineOp => ({ op: "updateClip", clipId, patch: { transform: { scale } } });
    f.save("Punch in", at(0, 30), [zoom(id, 1.5)]);
    const cut = f.save("Split the shot", at(10), mode === "split" ? [{ op: "splitClip", clipId: id, at: 10 }]
      : [{ op: "rippleDelete", start: 10, end: 12 }], "later");
    f.save("Reset left", at(0, 10), [zoom(id, 1)], "later");
    expect(f.rows().map(e => e.range)).toEqual([at(10, mode === "split" ? 30 : 28)]);
    const right = cut.tracks[0]!.clips[1]!;
    f.save("Move right", at(50), [{ op: "moveClip", clipId: right.id, timelineIn: 50 }], "later");
    expect(f.rows().map(e => e.range)).toEqual([at(50, mode === "split" ? 70 : 68)]);
  });

  it.each(["mixed", "snapshot"])("follows a generated child through a %s save that also cuts", mode => {
    const f = fixture();
    const id = base.tracks[0]!.clips[0]!.id;
    const zoom = (clipId: string, scale: number): TimelineOp => ({ op: "updateClip", clipId, patch: { transform: { scale } } });
    const zoomed = f.save("Punch in", at(0, 30), [zoom(id, 1.5)]);
    const ripple: TimelineOp = { op: "rippleDelete", start: 10, end: 12 };
    const marker: TimelineOp = { op: "addMarker", marker: { id: "note", text: "Check", time: 3, kind: "note" } } as TimelineOp;
    const cut = f.save("Cut and note", at(10), mode === "mixed" ? [ripple, marker] : applyOps(zoomed, [ripple, marker]), "later");
    f.save("Reset left", at(0, 10), [zoom(id, 1)], "later");
    expect(f.rows().map(e => e.range)).toEqual([at(10, 28)]);
    f.save("Move right", at(50), [{ op: "moveClip", clipId: cut.tracks[0]!.clips[1]!.id, timelineIn: 50 }], "later");
    expect(f.rows().map(e => e.range)).toEqual([at(50, 68)]);
    f.save("Reset right", at(50, 68), [zoom(cut.tracks[0]!.clips[1]!.id, 1)], "later");
    expect(f.rows()).toEqual([]);
  });

  it("does not adopt a later copy of the framed footage as a split piece", () => {
    const f = fixture();
    const id = base.tracks[0]!.clips[0]!.id;
    const zoom = (clipId: string, scale: number): TimelineOp => ({ op: "updateClip", clipId, patch: { transform: { scale } } });
    const zoomed = f.save("Punch in", at(0, 30), [zoom(id, 1.5)]);
    // A snapshot that lays a zoomed replay of 12–20 on a new track, while the original shot still holds that footage.
    const track = { ...makeTrack("video", "Replay", "replay"), clips: [makeMediaClip("camera", 12, 20, 40, { id: "replay", transform: { scale: 1.5 } })] };
    f.save("Replay", at(40, 48), { ...zoomed, tracks: [...zoomed.tracks, track] }, "later");
    f.save("Reset", at(0, 30), [zoom(id, 1)], "later");
    expect(f.rows()).toEqual([]);
  });

  it("keeps a zoom piece when an unrelated replay already sits on the same track", () => {
    const initial = { ...timelineFromKeepRanges("project", "camera", [at(0, 30)]), version: "base" };
    const id = initial.tracks[0]!.clips[0]!.id;
    initial.tracks[0]!.clips.push(makeMediaClip("camera", 15, 20, 40, { id: "replay" }));
    const f = fixture(initial);
    const zoom = (clipId: string, scale: number): TimelineOp => ({ op: "updateClip", clipId, patch: { transform: { scale } } });
    const zoomed = f.save("Punch in", at(0, 30), [zoom(id, 1.5)]);
    const split = applyOps(zoomed, [{ op: "rippleDelete", start: 10, end: 12 }]);
    f.save("Snapshot cut", at(10), split, "later");
    f.save("Reset left", at(0, 10), [zoom(id, 1)], "later");
    expect(f.rows().map(e => e.range)).toEqual([at(10, 28)]);
  });

  it("uses positional backtracking when markers share a save with a cut across duplicate takes", () => {
    const initial = { ...timelineFromKeepRanges("project", "camera", [at(0, 30)]), version: "base" };
    const id = initial.tracks[0]!.clips[0]!.id;
    initial.tracks[0]!.clips.push(makeMediaClip("camera", 0, 30, 40, { id: "copy" }));
    const f = fixture(initial);
    const zoom = (clipId: string, scale: number): TimelineOp => ({ op: "updateClip", clipId, patch: { transform: { scale } } });
    f.save("Punch in", at(0, 30), [zoom(id, 1.5)]);
    f.save("Cut and note", at(10), [
      { op: "rippleDelete", start: 10, end: 12 },
      { op: "addMarker", marker: { id: "note", text: "Check", time: 3, kind: "note" } } as TimelineOp,
    ], "later");
    f.save("Reset left", at(0, 10), [zoom(id, 1)], "later");
    expect(f.rows().map(e => e.range)).toEqual([at(10, 28)]);
  });

  it("retires a split child that a snapshot disabled in the same save", () => {
    const initial = { ...timelineFromKeepRanges("project", "camera", [at(0, 30)]), version: "base" };
    const track = makeTrack("video", "B-roll", "broll");
    initial.tracks.push(track);
    const f = fixture(initial);
    const placed = f.save("Add B-roll", at(0, 30), [{ op: "addClip", trackId: "broll", clip: makeMediaClip("insert", 0, 30, 0, { id: "insert" }) }]);
    const split = applyOps(placed, [{ op: "rippleDelete", start: 10, end: 12 }]);
    const disabled = { ...split, tracks: split.tracks.map(t => t.id !== "broll" ? t : {
      ...t, clips: t.clips.map(c => ({ ...c, enabled: false })),
    }) };
    f.save("Cut and disable B-roll", at(10), disabled, "later");
    expect(f.rows()).toEqual([]);
  });

  it("does not read versions of earlier cuts that predate a tracked zoom", () => {
    const changes: Change[] = [];
    const versions: Timeline[] = [base];
    const save = (label: string, range: ReturnType<typeof at>, ops: TimelineOp[], threadId: string) => {
      const from = versions.at(-1)!;
      const next = { ...applyOps(from, ops), version: "v" + versions.length };
      changes.push(Change.parse({ id: "c" + versions.length, threadId, taskId: threadId + "-task", projectId: "project", fromVersion: from.version, toVersion: next.version,
        author: { type: "agent", name: "Scarlet" }, state: "approved", description: label, createdAt: new Date(versions.length * 1000).toISOString(),
        timelineEdits: [{ label, range }], ops }));
      versions.push(next);
      return next;
    };
    save("Early cut 1", at(2), [{ op: "rippleDelete", start: 2, end: 3 }], "earlier");
    const v2 = save("Early cut 2", at(5), [{ op: "rippleDelete", start: 5, end: 6 }], "earlier");
    const clipId = v2.tracks[0]!.clips[0]!.id;
    save("Punch in", at(0, 2), [{ op: "updateClip", clipId, patch: { transform: { scale: 1.5 } } }], "request");
    const links = versions.map((v, i) => ({ version: v.version, parent: versions[i - 1]?.version ?? null }));
    const thread = buildThreads({ changes, notes: [], tasks: [] }).find(t => t.id === "request")!;
    const reads: string[] = [];
    const rows = threadTimeline(thread, versions.at(-1)!, links, v => { reads.push(v); return versions.find(t => t.version === v); }, 30, [], changes);
    expect(rows).toMatchObject([{ kind: "zoom" }]);
    expect(reads).not.toContain("base");
    expect(reads).not.toContain("v1");
  });

  it("retires a fully overwritten punch-in and keeps surviving framing on a split", () => {
    const f = fixture();
    const id = base.tracks[0]!.clips[0]!.id;
    const zoom = (clipId: string, scale: number, x = 0): TimelineOp => ({ op: "updateClip", clipId, patch: { transform: { scale, x } } });
    f.save("Punch in to 150%", at(0, 30), [zoom(id, 1.5)], "request", "Check framing");
    f.save("Pan", at(0, 30), [zoom(id, 1.5, 0.1)], "later");
    f.save("Split", at(10), [{ op: "splitClip", clipId: id, at: 10, newClipId: "right" }], "later");
    f.save("Reset left", at(0, 10), [zoom(id, 1)], "later");
    expect(f.rows()).toMatchObject([{ kind: "zoom", check: "Check framing" }]);
    f.save("Reset right", at(10, 30), [zoom("right", 1)], "later");
    expect(f.rows()).toEqual([]);
  });

  it.each(["request", "later"])("retires only the old review when a save in %s replaces footage at the join", request => {
    for (const kept of [
      [at(0, 10), at(50, 70), at(12, 30)], // Both sides survive but no longer meet.
      [at(0, 10), at(50, 50 + 1 / 30), at(12, 30)], // Even one inserted frame breaks the join.
      [at(0, 10), at(50, 70), at(18, 30)], // Only the old left edge survives.
      [at(0, 4), at(50, 70), at(12, 30)], // Only the old right edge survives.
      [at(0, 4), at(50, 70), at(18, 30)], // Neither edge survives.
      [at(0, 10), at(20, 24), at(12, 30)], // An excerpt from the same recording separates the two sides.
    ]) {
      const f = fixture();
      f.save("Trim", at(10), [{ op: "rippleDelete", start: 10, end: 12 }], "request", "Listen to the cut");
      expect(f.count()).toBe(1);
      const insert = kept[1]!;
      f.save("New answer", at(kept[0]!.end, kept[0]!.end + insert.end - insert.start),
        timelineFromKeepRanges("project", "camera", kept), request, "Check the new answer");
      expect(f.rows().map(e => e.changeId), JSON.stringify(kept)).not.toContain("c1");
      expect(f.count()).toBe(1);
    }
  });

  it("retires a trim's own check when the footage is fully restored", () => {
    const f = fixture();
    f.save("Trim", at(10), [{ op: "rippleDelete", start: 10, end: 12 }], "request", "Listen to the cut");
    f.save("Restore", at(10, 12), timelineFromKeepRanges("project", "camera", [at(0, 30)]), "later");
    expect(f.rows()).toEqual([]);
    expect(f.count()).toBe(0);
  });

  it.each(["opening", "closing"])("keeps an actual %s trim only while its remaining edge survives", edge => {
    const f = fixture();
    const span = edge === "opening" ? at(0, 2) : at(28, 30);
    f.save("Trim", at(span.start), [{ op: "rippleDelete", ...span }], "request", "Check the trim");
    f.save("Add a note", at(5), [{ op: "addMarker", marker: { id: "note", time: 5, kind: "note", text: "Here", resolved: false } }], "later");
    expect(f.count()).toBe(1);
    const kept = edge === "opening" ? [at(60, 90)] : [at(0, 28), at(50, 52)];
    f.save("Swap take", at(0, 30), timelineFromKeepRanges("project", "camera", kept), "later");
    expect(f.rows()).toEqual([]);
    expect(f.count()).toBe(0);
  });

  it.each(["stale", "current", "point"])("checks a %s flag independently of a cut that no longer exists", kind => {
    const task = Task.parse({ id: "request-task", projectId: "project", kind: "edit", agent: "codex", instruction: "Review",
      state: "done", createdBy: { type: "human", name: "Editor" }, context: { threadId: "request" } });
    const f = fixture(base, [task]);
    const first = f.save("Trim", at(10), [{ op: "rippleDelete", start: 10, end: 12 }]);
    const stale = kind === "stale";
    const after = f.save("Insert", at(10, 12), timelineFromKeepRanges("project", "camera",
      stale ? [at(0, 30)] : [at(0, 10), at(50, 52), at(12, 30)]), "later");
    const range = stale ? at(9, 11) : kind === "point" ? at(5) : at(4, 7);
    f.changes[0]!.flags = [{ spot: 0, taskId: task.id, at: new Date(stale ? 1500 : 3000).toISOString(), check: "Check the audio",
      location: { version: stale ? first.version : after.version, range } }];
    if (stale) {
      expect(f.count()).toBe(0);
      return;
    }
    expect(f.rows()).toMatchObject([{ kind: "other", reviewRange: range, check: "Check the audio" }]);
    expect(f.rows()[0]?.beforeCut).toBeUndefined();
    expect(f.count()).toBe(1);
  });

  it("leaves kept cuts in Done when the join is later separated", () => {
    const f = fixture();
    f.save("Trim", at(10), [{ op: "rippleDelete", start: 10, end: 12 }], "request", "Listen to the cut");
    f.changes[0]!.kept = [{ spot: 0, threadId: "request", at: new Date(1500).toISOString() }];
    f.save("Insert", at(10, 12), timelineFromKeepRanges("project", "camera", [at(0, 10), at(50, 52), at(12, 30)]), "later");
    expect(f.rows()).toMatchObject([{ changeId: "c1" }]);
    expect(f.count()).toBe(0);
  });

  it.each(["opening", "closing"])("retires a former interior cut now at the %s edge of the video", edge => {
    const f = fixture();
    f.save("Trim", at(10), [{ op: "rippleDelete", start: 10, end: 12 }], "request", "Listen to the cut");
    const span = edge === "opening" ? at(0, 10) : at(10, 28);
    f.save("Shorten", at(span.start), [{ op: "rippleDelete", ...span }], "later");
    expect(f.rows()).toEqual([]);
    expect(f.count()).toBe(0);
  });

  it("keeps a review when the cut moves, is covered by an overlay, or meets a neighboring cut", () => {
    const f = fixture();
    f.save("Trim", at(10), [{ op: "rippleDelete", start: 10, end: 12 }], "request", "Listen to the cut");
    f.save("New intro", at(0, 2), timelineFromKeepRanges("project", "camera", [at(50, 52), at(0, 10), at(12, 30)]), "later");
    expect(f.rows()).toMatchObject([{ changeId: "c1", at: 12, check: "Listen to the cut" }]);
    const track = makeTrack("video", "Overlay", "v2");
    track.clips.push(makeMediaClip("insert", 0, 5, 10));
    f.save("Overlay", at(10, 15), [{ op: "addTrack", track }], "later");
    expect(f.count()).toBe(1);
    f.save("Trim the next pause", at(12), [{ op: "rippleDelete", start: 12, end: 14 }], "later");
    expect(f.rows()).toMatchObject([{ changeId: "c1", at: 12, check: "Listen to the cut" }]);
    expect(f.count()).toBe(1);
  });

  it.each(["replaced", "trimmed-opening", "swallowed"])("retires an earlier cut whose surrounding section was later %s by another request", mode => {
    const f = fixture();
    f.save("Cut the pause", at(10), [{ op: "rippleDelete", start: 10, end: 12 }], "request");
    expect(f.rows()).toMatchObject([{ kind: "cut", at: 10 }]);
    if (mode === "replaced") {
      const replacement = { ...timelineFromKeepRanges("project", "camera", [at(60, 90)]), version: "replaced" };
      f.save("Use second take", at(0, 30), replacement, "later");
    } else if (mode === "trimmed-opening") {
      f.save("Trim opening", at(0), [{ op: "rippleDelete", start: 0, end: 18 }], "later");
    } else {
      f.save("Remove whole section", at(5), [{ op: "rippleDelete", start: 5, end: 23 }], "later");
    }
    expect(f.rows()).toEqual([]);
  });
});
