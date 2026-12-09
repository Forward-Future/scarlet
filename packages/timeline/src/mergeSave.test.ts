import { describe, expect, it } from "vitest";
import { emptyTimeline, makeMediaClip } from "./builders.js";
import { mergeSave } from "./mergeSave.js";
import { crossfadeJoins, rippleJoins } from "./joinCrossfade.js";
import { applyOps, type TimelineOp } from "./ops.js";
import type { Clip, Timeline } from "./timelineSchema.js";

/** A minute of one recording in two clips, the second starting 10 s later in it. */
function video(): Timeline {
  const tl = emptyTimeline("project");
  const track = { ...tl.tracks[0]!, id: "v1", clips: [{ ...makeMediaClip("cam", 0, 30, 0), id: "a" }, { ...makeMediaClip("cam", 40, 70, 30), id: "b" }] };
  return { ...tl, version: "base", tracks: [track] };
}

const media = (id: string, mediaId: string, at: number, length: number, more: object = {}) => ({ ...makeMediaClip(mediaId, 0, length, at), id, ...more });
const track = (id: string, kind: "video" | "audio" | "caption", clips: object[]) => ({ op: "addTrack", track: { id, kind, name: id, clips } }) as unknown as TimelineOp;
const lines = (id: string) => Array.from({ length: 12 }, (_, i) => ({ id: `${id}${i}`, kind: "caption", timelineIn: i * 5, timelineOut: i * 5 + 4.5, text: `line ${i}`, enabled: true }));
const patch = (clipId: string, fields: object): TimelineOp => ({ op: "updateClip", clipId, patch: fields }) as TimelineOp;
const effect = (type: string) => ({ type, params: {}, enabled: true });

const edits = {
  captions: [track("captions", "caption", lines("cap"))],
  music: [track("music", "audio", [media("song", "song", 0, 60, { volume: 0.2 })])],
  broll: [track("broll", "video", [media("br1", "city", 42, 4)])],
  look: [patch("a", { effects: [effect("color")] }), patch("b", { effects: [effect("color")] })],
  level: [patch("a", { volume: 0.8 }), patch("b", { volume: 0.8 })],
} satisfies Record<string, TimelineOp[]>;

const clips = (tl: Timeline | null, id: string) => tl?.tracks.find(t => t.id === id)?.clips;
const starts = (found: Clip[] | undefined) => found?.map(c => Math.round(c.timelineIn * 1000) / 1000);
const merge = (first: TimelineOp[], second: TimelineOp[], base = video()) => mergeSave(base, applyOps(base, second), applyOps(base, first), 30);

describe("a save that lands after another request's", () => {
  const names = Object.keys(edits) as Array<keyof typeof edits>;
  for (const first of names) for (const second of names) if (first !== second) {
    it(`keeps ${first} when ${second} lands after it`, () => {
      const merged = merge(edits[first], edits[second]);
      const both = applyOps(video(), [...edits[first], ...edits[second]]);
      const byId = (tl: Timeline) => [...tl.tracks].sort((a, b) => a.id < b.id ? -1 : 1);
      expect(merged && byId(merged)).toEqual(byId(both));
    });
  }

  it("keeps a colour look and a voice cleanup on the same clips", () => {
    const merged = merge([patch("a", { effects: [effect("color")] })], [patch("a", { effects: [effect("voiceCleanup")] })]);
    expect(clips(merged, "v1")?.[0]).toMatchObject({ effects: [{ type: "color" }, { type: "voiceCleanup" }] });
  });

  it("gives a new track its own id when both requests named theirs the same", () => {
    const merged = merge([track("a2", "audio", [media("song", "song", 0, 60)])], [track("a2", "audio", [media("whoosh", "whoosh", 12, 1)])]);
    expect(merged?.tracks.filter(t => t.kind === "audio" && t.clips.length).map(t => t.clips[0]!.id).sort()).toEqual(["song", "whoosh"]);
    expect(new Set(merged?.tracks.map(t => t.id)).size).toBe(merged?.tracks.length);
  });
});

it("keeps captions when the music under them is taken out", () => {
  const base = applyOps(video(), edits.music);
  const merged = mergeSave(base, applyOps(base, edits.captions), applyOps(base, [{ op: "removeTrack", trackId: "music" }]), 30);
  expect(merged?.tracks.map(t => t.id).sort()).toEqual(["captions", "v1"]);
});

describe("a save that would double what another request made", () => {
  it.each([
    ["a second set of captions", edits.captions, [track("subtitles", "caption", lines("sub"))]],
    ["a second music bed", edits.music, [track("score", "audio", [media("score", "score", 2, 56)])]],
    ["b-roll over the same moment", edits.broll, [track("graphics", "video", [media("title", "title", 43, 4)])]],
    ["another look on the same clip", edits.look, [patch("a", { effects: [effect("lut")] })]],
  ])("isn't merged: %s", (_, first, second) => {
    expect(merge(first, second)).toBeNull();
  });

  it("isn't merged onto one track where the other request's clip already plays", () => {
    const base = applyOps(video(), [track("a2", "audio", [])]);
    const sound = (id: string, at: number, length: number): TimelineOp[] => [{ op: "addClip", trackId: "a2", clip: media(id, id, at, length) } as TimelineOp];
    expect(merge(sound("song", 0, 60), sound("whoosh", 12, 1), base)).toBeNull();
    expect(clips(merge(sound("ding", 2, 1), sound("whoosh", 12, 1), base), "a2")).toHaveLength(2);
  });

  it("merges a short sound effect over a music bed", () => {
    expect(clips(merge(edits.music, [track("sfx", "audio", [media("whoosh", "whoosh", 12, 1)])]), "sfx")).toHaveLength(1);
  });
});

describe("a save that lands after the footage moved", () => {
  const cut: TimelineOp[] = [{ op: "rippleDelete", start: 20, end: 22 }];

  it("moves captions with a cut made meanwhile", () => {
    const merged = merge(cut, edits.captions);
    expect(starts(clips(merged, "captions"))).toEqual([0, 5, 10, 15, 20, 23, 28, 33, 38, 43, 48, 53]);
    expect(starts(clips(merged, "v1"))).toEqual([0, 20, 28]);
  });

  it("moves b-roll with a cut made meanwhile", () => {
    expect(starts(clips(merge(cut, edits.broll), "broll"))).toEqual([40]);
  });

  it("ends music with a video that a cut made shorter", () => {
    const song = clips(merge(cut, edits.music), "music")!;
    expect(song.reduce((end, c) => Math.max(end, c.timelineIn + (c.kind === "media" ? c.sourceOut - c.sourceIn : 0)), 0)).toBeCloseTo(58);
  });

  it("gives a colour look to both sides of a cut made meanwhile", () => {
    const merged = merge(cut, edits.look);
    expect(clips(merged, "v1")?.map(c => c.kind === "media" && c.effects.map(e => e.type))).toEqual([["color"], ["color"], ["color"]]);
  });

  it("follows several cuts, the start and the end of the video among them", () => {
    const cuts: TimelineOp[] = [{ op: "rippleDelete", start: 57, end: 60 }, { op: "rippleDelete", start: 33, end: 35 }, { op: "rippleDelete", start: 0, end: 2 }];
    expect(starts(clips(merge(cuts, edits.broll), "broll"))).toEqual([38]);
    expect(starts(clips(merge(cuts, edits.captions), "captions"))?.slice(0, 4)).toEqual([0, 3, 8, 13]);
  });

  it("lands on a cut whose join Scarlet crossfaded", () => {
    const base = video();
    const { timeline: head } = crossfadeJoins(applyOps(base, cut), undefined, rippleJoins(cut), 0.08);
    expect(head.tracks.some(t => t.kind === "audio" && t.clips.length)).toBe(true);
    for (const save of [edits.captions, edits.music, edits.broll, edits.look]) {
      const merged = mergeSave(base, applyOps(base, save), head, 30);
      expect(merged?.tracks.filter(t => t.kind === "audio" && t.id !== "music")).toEqual(head.tracks.filter(t => t.kind === "audio"));
    }
  });

  it("keeps the ids the cut gave its clips", () => {
    const base = video(), head = applyOps(base, cut);
    expect(mergeSave(base, applyOps(base, edits.captions), head, 30)?.tracks[0]!.clips.map(c => c.id)).toEqual(head.tracks[0]!.clips.map(c => c.id));
  });

  it("moves b-roll with footage put back meanwhile", () => {
    const whole = video();
    const base = applyOps(whole, cut);
    const merged = mergeSave(base, applyOps(base, edits.broll), whole, 30);
    expect(starts(clips(merged, "broll"))).toEqual([44]);
  });

  it("leaves music across footage put back meanwhile to its request", () => {
    const whole = video();
    const base = applyOps(whole, cut);
    expect(mergeSave(base, applyOps(base, [track("music", "audio", [media("song", "song", 0, 58)])]), whole, 30)).toBeNull();
  });

  it("takes captions and music made meanwhile along with a cut that lands after them", () => {
    const merged = merge([...edits.captions, ...edits.music], cut);
    expect(starts(clips(merged, "captions"))).toEqual([0, 5, 10, 15, 20, 23, 28, 33, 38, 43, 48, 53]);
    expect(starts(clips(merged, "v1"))).toEqual([0, 20, 28]);
    expect(clips(merged, "music")).toHaveLength(2);
  });

  it("leaves two cuts to the rules for cuts", () => {
    expect(merge([{ op: "rippleDelete", start: 40, end: 42 }], cut)).toBeNull();
  });

  it("stays a version of the video it lands on", () => {
    const base = video(), head = { ...applyOps(base, edits.captions), version: "head" };
    expect(mergeSave(base, applyOps(base, cut), head, 30)?.version).toBe("head");
  });

  it("leaves a look on a clip another request split to its request", () => {
    expect(merge([{ op: "splitClip", clipId: "a", at: 12, newClipId: "a2" }], edits.look)).toBeNull();
  });

  it("keeps captions on their clock after many splits alongside a reversed shot", () => {
    const base = video();
    base.tracks[0]!.clips[1] = { ...makeMediaClip("cam", 40, 70, 30, { reverse: true }), id: "b" };
    const splits: TimelineOp[] = Array.from({ length: 29 }, (_, i) =>
      ({ op: "splitClip", clipId: "a", at: 29 - i, newClipId: "part" + i }));
    const merged = merge(splits, edits.captions, base);
    expect(clips(merged, "v1")).toHaveLength(31);
    expect(starts(clips(merged, "captions"))).toEqual(lines("cap").map(c => c.timelineIn));
    expect(clips(merged, "v1")?.at(-1)).toMatchObject({ id: "b", reverse: true });
  });

  it("merges bundled framing + graphics on adjacent clips that touch at a cut boundary", () => {
    const base = applyOps(video(), [track("visuals", "video", [])]);
    const first: TimelineOp[] = [
      { op: "addClip", trackId: "visuals", clip: media("g1", "g1", 10, 8) } as TimelineOp,
      { op: "splitClip", clipId: "a", at: 9.5, newClipId: "a_mid" },
      { op: "splitClip", clipId: "a_mid", at: 18.5, newClipId: "a_end" },
      patch("a_mid", { transform: { x: -0.2, y: 0.2, scale: 1.5 } }),
    ];
    const second: TimelineOp[] = [
      { op: "addClip", trackId: "visuals", clip: media("g2", "g2", 40, 8) } as TimelineOp,
      { op: "splitClip", clipId: "b", at: 39.5, newClipId: "b_mid" },
      { op: "splitClip", clipId: "b_mid", at: 48.5, newClipId: "b_end" },
      patch("b_mid", { transform: { x: -0.2, y: 0.2, scale: 1.5 } }),
    ];
    const merged = merge(first, second, base);
    expect(clips(merged, "visuals")?.map(c => c.id)).toEqual(["g1", "g2"]);
    expect(clips(merged, "v1")?.map(c => c.id)).toEqual(["a", "a_mid", "a_end", "b", "b_mid", "b_end"]);
  });

  it("keeps later graphics on a track whose creating change was reverted", () => {
    const v0 = video();
    const v1 = applyOps(v0, [track("visuals", "video", [media("g1", "g1", 10, 8)])]);
    const v2 = applyOps(v1, [{ op: "addClip", trackId: "visuals", clip: media("g2", "g2", 40, 8) } as TimelineOp]);
    // Reverting v1 onto v0 while replaying v2 removes g1 and keeps visuals with g2.
    const merged = mergeSave(v1, v2, v0, 30);
    expect(clips(merged, "visuals")?.map(c => c.id)).toEqual(["g2"]);
  });
});
