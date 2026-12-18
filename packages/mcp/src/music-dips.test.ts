import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  applyOps, clipEnd, clipGainAt, createProject, emptyTimeline, expandCutEdits, makeMediaClip, putBackCut, putBackLooks, toFcpxml,
  type HandoffSource, type MediaClip, type ProposeOp, type Timeline, type TimelineOp,
} from "@scarlet/timeline";
import { DIP_DEFAULTS, expandDips } from "./music-dips.js";

const words = [{ start: 1, end: 2.5 }, { start: 3, end: 4 }, { start: 8, end: 9 }];
const speech = async () => words;
function bed(): Timeline {
  const tl = emptyTimeline("p");
  tl.tracks[0]!.clips = [makeMediaClip("cam", 0, 20, 0, { id: "cam" })];
  tl.tracks[1]!.clips = [makeMediaClip("music", 0, 20, 0, { id: "bed", volume: 0.5 })];
  return tl;
}
const gain = (tl: Timeline, at: number) => (tl.tracks[1]!.clips as MediaClip[]).filter(c => c.timelineIn <= at && at < c.timelineIn + (c.sourceOut - c.sourceIn))
  .map(c => clipGainAt(c, at))[0]!;

describe("duckUnderSpeech", () => {
  it("defaults to the stock skill music-under-speech's numbers", () => {
    const skill = readFileSync(new URL("../../../skills/music-under-speech/SKILL.md", import.meta.url), "utf8");
    expect(DIP_DEFAULTS).toEqual({ depthDb: -18, fadeDown: 0.3, fadeUp: 0.8, minGap: 2 });
    expect(skill).toContain("about 18 dB under");
    expect(skill).toContain("about 0.3 s");
    expect(skill).toContain("about 0.8 s");
    expect(skill).toContain("about two seconds or more");
  });

  it("becomes the updateClip that keys the level, sharing a dip across pauses shorter than minGap and rising in longer ones", async () => {
    const steps: ProposeOp[] = [{ op: "duckUnderSpeech", clipId: "bed" }];
    const { ops, dips } = await expandDips(steps, bed(), speech);
    expect(ops).toEqual([{ op: "updateClip", clipId: "bed", patch: { volumeKeyframes: expect.any(Array) } }]);
    expect(dips).toEqual([{ clipId: "bed", under: "speech", depthDb: -18, dips: [{ start: 1, end: 4 }, { start: 8, end: 9 }] }]);
    const after = applyOps(bed(), ops);
    const db = (at: number) => 20 * Math.log10(gain(after, at) / 0.5);
    expect(db(0.5)).toBeCloseTo(0, 6);
    expect(db(2.7)).toBeCloseTo(-18, 6);
    expect(db(6)).toBeCloseTo(0, 6);
    expect(db(8.5)).toBeCloseTo(-18, 6);
  });

  it("leaves ordinary steps as they are and with no dip says nothing", async () => {
    const steps: ProposeOp[] = [{ op: "updateClip", clipId: "bed", patch: { volume: 0.3 } }];
    expect(await expandDips(steps, bed(), speech)).toEqual({ ops: steps, dips: [] });
  });

  describe("after a step that divides the music", () => {
    const cut = (start: number, end: number): TimelineOp => ({ op: "rippleDelete", start, end });
    const duck = (more: object = {}): ProposeOp => ({ op: "duckUnderSpeech", clipId: "bed", ...more });
    const db = (tl: Timeline, at: number) => 20 * Math.log10(gain(tl, at) / 0.5);
    /** The music's level every tenth of a second it plays. */
    const levels = (tl: Timeline) => tl.tracks[1]!.clips.flatMap(c => Array.from({ length: Math.floor((clipEnd(c) - c.timelineIn) * 10) }, (_, i) => +db(tl, c.timelineIn + (i + 0.5) / 10).toFixed(4)));
    /** What each piece plays when it is dipped by its own name, in a save after the one that made it. */
    const eachAlone = async (tl: Timeline, step: ProposeOp, words = speech) => {
      for (const { id } of tl.tracks[1]!.clips) tl = applyOps(tl, (await expandDips([{ ...step, clipId: id } as ProposeOp], tl, words)).ops);
      return tl;
    };

    it.each<[string, TimelineOp[], number]>([
      ["a removal", [cut(5, 6)], 2],
      ["a removal inside a line", [cut(8.4, 9.4)], 2],
      ["removals from last to first", [cut(14, 15), cut(6, 7), cut(3.2, 3.7)], 4],
      ["removals from first to last", [cut(3.2, 3.7), cut(5.5, 6.5), cut(12, 13)], 4],
      ["a removal on the music's track alone", [{ ...cut(5, 6), trackIds: ["a1"] } as TimelineOp], 2],
      ["a gap", [{ op: "rippleInsertGap", at: 5.5, duration: 0.6 }], 2],
      ["a removal after a gap", [{ op: "rippleInsertGap", at: 5.5, duration: 0.6 }, cut(3.3, 3.8)], 3],
      ["a removal before the music and one in it", [{ op: "moveClip", clipId: "bed", timelineIn: 1 }, cut(0.2, 0.5), cut(5, 6)], 2],
      ["a removal of the clip a split left it", [cut(14, 15), { op: "splitClip", clipId: "bed", at: 12, newClipId: "rest" }, cut(5, 6)], 4],
      ["a removal of a clip added with it", [{ op: "removeClip", clipId: "bed" }, { op: "addClip", trackId: "a1", clip: makeMediaClip("music", 5, 25, 0, { id: "bed", volume: 0.5 }) }, cut(5, 6)], 2],
    ])("dips every piece %s leaves of it", async (_, steps, count) => {
      const made = applyOps(bed(), steps);
      expect(made.tracks[1]!.clips).toHaveLength(count);
      const { ops, dips } = await expandDips([...steps, duck()], bed(), speech);
      const after = applyOps(bed(), ops);
      for (const at of [1.5, 3.5, 8.5]) expect(db(after, at)).toBeCloseTo(-18, 6);
      expect(levels(after)).toEqual(levels(await eachAlone(made, duck())));
      expect(dips).toEqual([{ clipId: "bed", under: "speech", depthDb: -18, dips: [{ start: 1, end: 4 }, { start: 8, end: 9 }] }]);
    });

    it.each<[string, TimelineOp]>([
      ["moves the first piece", { op: "moveClip", clipId: "bed", timelineIn: 0.5 }],
      ["sets the first piece's level", { op: "updateClip", clipId: "bed", patch: { volumeKeyframes: [{ time: 0, db: -3, ease: "linear" }] } }],
    ])("dips every piece where a step after the removal %s, and where another removal then divides that one", async (_, step) => {
      for (const steps of [[cut(5, 6), step], [cut(9.4, 10.4), step, cut(5, 6)]]) {
        const after = applyOps(bed(), (await expandDips([...steps, duck()], bed(), speech)).ops);
        expect(levels(after)).toEqual(levels(await eachAlone(applyOps(bed(), steps), duck())));
      }
    });

    it("is down as a line starts at the join and comes up after one that ends at it, with no jump there", async () => {
      const over = async (start: number, end: number) => {
        const { ops } = await expandDips([cut(6, 8), duck()], bed(), async () => [{ start, end }]);
        return (at: number) => +db(applyOps(bed(), ops), at).toFixed(1);
      };
      const starts = await over(6.05, 9), ends = await over(2, 5.95);
      expect([5.6, 5.999, 6, 9].map(starts)).toEqual([0, -18, -18, -18]);
      expect([2, 5.999, 6, 6.9].map(ends)).toEqual([-18, -18, -18, 0]);
    });

    it("dips every piece where the step before it puts a cut back, and asks for another save where the cut is put back after it", async () => {
      // A second of the talk and the music was cut at 14 s, in an earlier save.
      const before = applyOps(bed(), [{ op: "splitClip", clipId: "cam", at: 14, newClipId: "cam2" }, { op: "splitClip", clipId: "bed", at: 14, newClipId: "bed2" }, cut(14, 15)]);
      const back: ProposeOp = { op: "restoreCut", at: 14 }, project = async () => ({ project: createProject("Show", { fps: 30 }) });
      const made = (steps: ProposeOp[]) => applyOps(before, expandCutEdits(before, [], 30, steps).ops as TimelineOp[]);
      const { ops } = await expandDips([back, cut(5, 6), duck()], before, speech, project);
      expect(levels(made(ops))).toEqual(levels(await eachAlone(made([back, cut(5, 6)]), duck())));
      await expect(expandDips([cut(5, 6), back, duck()], before, speech, project)).rejects.toThrow("this save cuts the clip and then puts back or moves a cut");
    });

    it("asks for another save where a cut put back after the removal makes the piece it divided one with the clip named", async () => {
      // A second of the talk and the music was cut at 4 s, in an earlier save: a removal at 6 s divides the second piece of music, which the first one runs on into again.
      const before = applyOps(bed(), [{ op: "splitClip", clipId: "cam", at: 4, newClipId: "cam2" }, { op: "splitClip", clipId: "bed", at: 4, newClipId: "bed2" }, cut(4, 5)]);
      const back: ProposeOp = { op: "restoreCut", at: 4 }, project = async () => ({ project: createProject("Show", { fps: 30 }) });
      const made = (steps: ProposeOp[]) => applyOps(before, expandCutEdits(before, [], 30, steps).ops as TimelineOp[]);
      await expect(expandDips([cut(6, 6.5), back, duck()], before, speech, project)).rejects.toThrow("this save cuts the clip and then puts back or moves a cut");
      const { ops } = await expandDips([back, cut(7, 7.5), duck()], before, speech, project);
      expect(levels(made(ops))).toEqual(levels(await eachAlone(made([back, cut(7, 7.5)]), duck())));
      // The piece named by its own id is dipped where it is.
      const own = await expandDips([cut(6, 6.5), duck({ clipId: "bed2" }), back], before, speech, project);
      expect(own.dips).toHaveLength(1);
    });

    it("comes back in one dip where the cut is rejected", async () => {
      const { ops } = await expandDips([cut(5, 6), duck({ ranges: [[4, 7]] })], bed(), speech);
      const back = putBackCut(applyOps(bed(), ops), 5, 1, 30, { timeline: bed(), start: 5 })!;
      expect([3.6, 4, 5, 5.5, 6, 8, 8.9].map(at => +db(back, at).toFixed(1))).toEqual([0, -18, -18, -18, -18, -18, 0]);
    });

    it("takes earlier dips off a piece the new ones don't reach, as it does with the cut written after it, and says what plays there", async () => {
      const dipped = applyOps(bed(), (await expandDips([duck()], bed(), speech)).ops), under = duck({ ranges: [[1, 4]] });
      const { ops, dips } = await expandDips([cut(5, 6), under], dipped, async () => [{ start: 1, end: 4 }, { start: 7, end: 8 }]), after = applyOps(dipped, ops);
      expect([2, 7.5].map(at => +db(after, at).toFixed(1))).toEqual([-18, 0]);
      expect(levels(after)).toEqual(levels(applyOps(dipped, [...(await expandDips([under], dipped, speech)).ops, cut(5, 6)])));
      expect(dips).toEqual([{ clipId: "bed", under: "ranges", depthDb: -18, dips: [{ start: 1, end: 4 }], speechNotUnder: [{ start: 7, end: 8 }] }]);
    });

    it.each<[string, TimelineOp[]]>([
      ["a removal no line plays after", [cut(12, 13)]],
      ["a removal beside the music", [cut(5, 6)].map(o => ({ ...o, trackIds: ["v1"] }) as TimelineOp)],
      ["a split", [{ op: "splitClip", clipId: "bed", at: 5, newClipId: "rest" }]],
      ["a split of what a removal left", [cut(6, 7), { op: "splitClip", clipId: "bed", at: 5, newClipId: "rest" }]],
    ])("dips only the clip it names, in its own place, after %s", async (_, steps) => {
      const { ops } = await expandDips([...steps, duck()], bed(), speech), made = applyOps(bed(), steps);
      const [alone] = (await expandDips([duck()], made, speech)).ops;
      expect(ops).toEqual([...steps, alone]);
    });

    it("says where the music is down and where a line plays over it at its level, in every piece and no further than it plays", async () => {
      const said = async (steps: TimelineOp[], more: object, words: { start: number; end: number }[]) => (await expandDips([...steps, duck(more)], bed(), async () => words)).dips[0];
      const lines = [{ start: 1, end: 3 }, { start: 8, end: 11 }, { start: 18, end: 25 }];
      expect(await said([cut(9, 10)], {}, lines)).toMatchObject({ dips: [{ start: 1, end: 3 }, { start: 8, end: 11 }, { start: 18, end: 19 }] });
      expect(await said([cut(9, 10)], { ranges: [[8, 10]] }, lines)).toMatchObject({ dips: [{ start: 8, end: 10 }],
        speechNotUnder: [{ start: 1, end: 3 }, { start: 10, end: 11 }, { start: 18, end: 19 }] });
      expect(await said([{ op: "rippleInsertGap", at: 9, duration: 1 }], {}, lines)).toMatchObject({ dips: [{ start: 1, end: 3 }, { start: 8, end: 9 }, { start: 10, end: 11 }, { start: 18, end: 21 }] });
      expect(await said([], {}, lines)).toMatchObject({ dips: [{ start: 1, end: 3 }, { start: 8, end: 11 }, { start: 18, end: 20 }] });
    });
  });

  it("is put back exactly by Reject, also after a later cut splits the music", async () => {
    const before = bed();
    const { ops } = await expandDips([{ op: "duckUnderSpeech", clipId: "bed" }], before, speech);
    const after = applyOps(before, ops);
    const later = applyOps(after, [{ op: "rippleDelete", start: 5, end: 6 }]);
    expect(later.tracks[1]!.clips).toHaveLength(2);
    const back = putBackLooks(later, before, after, ops, { start: 0, end: 20 }, [{ start: 0, end: 20 }], 30)!;
    expect(back.tracks[1]!.clips.map(c => c.kind === "media" && c.volumeKeyframes)).toEqual([undefined, undefined]);
    expect(back.tracks[1]!.clips.map(c => c.kind === "media" && c.volume)).toEqual([0.5, 0.5]);
  });

  it("hands its level to Final Cut as keyframes", async () => {
    const project = createProject("Show", { fps: 30 });
    project.media.push({ id: "cam", kind: "video", name: "cam.mov", path: "cam.mov", duration: 600, fps: 30, hasAudio: true },
      { id: "music", kind: "audio", name: "bed.wav", path: "bed.wav", duration: 600, hasAudio: true });
    const tl = { ...bed(), projectId: project.id };
    const { ops } = await expandDips([{ op: "duckUnderSpeech", clipId: "bed" }], tl, speech);
    const source = (over: Partial<HandoffSource>): HandoffSource => ({ url: "file:///x", fileName: "x", hasVideo: false, hasAudio: true,
      audioChannels: 2, audioRate: 48000, duration: 600, ...over });
    const xml = toFcpxml(project, applyOps(tl, ops), new Map([["cam", source({ hasVideo: true, rate: { num: 30, den: 1 }, width: 1920, height: 1080, fileName: "cam.mov" })],
      ["music", source({ fileName: "bed.wav" })]]));
    const volume = /<adjust-volume amount="[^"]+">[\s\S]*?<\/adjust-volume>/.exec(xml.slice(xml.indexOf("bed.wav")))![0];
    expect(volume).toContain('<keyframe time="1s" value="-24.0206dB"');
    expect(volume).toContain('<keyframe time="9s" value="-24.0206dB"');
  });
});
