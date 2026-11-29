import { describe, expect, it } from "vitest";
import { createProject, emptyTimeline, makeMediaClip } from "./builders.js";
import { audioCrossfadeOps } from "./joinCrossfade.js";
import { applyOps, ProposedOp, TimelineOp } from "./ops.js";
import { toOtio } from "./otio.js";
import { toFcpxml } from "./fcpxml.js";
import type { HandoffSource } from "./handoff.js";
import type { MediaAsset } from "./mediaSchema.js";
import type { MediaClip, Timeline } from "./timelineSchema.js";
import { expandSplitJoins, putBackSplit, splitEditWords, splitJoinOps } from "./splitJoin.js";
import { clipEnd, sourceAt, timelineDuration } from "./time.js";

const FPS = 25;
const media: MediaAsset[] = [
  { id: "host", kind: "video", name: "Host", path: "host.mov", duration: 20, hasAudio: true },
  { id: "guest", kind: "video", name: "Guest", path: "guest.mov", duration: 20, hasAudio: true },
  { id: "broll", kind: "video", name: "Street", path: "street.mov", duration: 20, hasAudio: false },
];

/** Host asks (0–4 s), guest answers (4–8 s), host reacts (8–11 s): three shots that meet at 4 and 8. */
function conversation(): Timeline {
  const timeline = emptyTimeline("p");
  timeline.tracks[0]!.clips = [
    makeMediaClip("host", 2, 6, 0, { id: "ask" }),
    makeMediaClip("guest", 10, 14, 4, { id: "answer" }),
    makeMediaClip("host", 9, 12, 8, { id: "react" }),
  ];
  return timeline;
}

const clip = (tl: Timeline, id: string) => tl.tracks.flatMap(t => t.clips).find(c => c.id === id) as MediaClip;
const sounds = (tl: Timeline) => tl.tracks.find(t => t.id === "v1_dialogue")!.clips as MediaClip[];
const close = (a: number, b: number) => expect(a).toBeCloseTo(b, 6);

describe("splitJoinOps", () => {
  it("leads the next shot's sound into its picture (a J cut), leaving the picture and the runtime as they were", () => {
    const before = conversation();
    const { ops, joins } = splitJoinOps(before, media, FPS, [{ at: 4, shift: -0.24 }]);
    const after = applyOps(before, ops);
    expect(after.tracks[0]!.clips.map(c => [c.id, c.timelineIn, clipEnd(c)])).toEqual(before.tracks[0]!.clips.map(c => [c.id, c.timelineIn, clipEnd(c)]));
    close(timelineDuration(after), timelineDuration(before));
    expect(clip(after, "ask").volume).toBe(0);
    expect(clip(after, "answer").volume).toBe(0);
    const [host, guest] = sounds(after);
    close(host!.timelineIn, 0); close(clipEnd(host!), 3.76); close(host!.sourceOut, 5.76);
    close(guest!.timelineIn, 3.76); close(guest!.sourceIn, 9.76); close(clipEnd(guest!), 8);
    expect(host!.splitEdit).toBeUndefined();
    expect(guest!.splitEdit).toEqual({ leads: 0.24 });
    expect(joins[0]).toMatchObject({ at: 4, was: 0, shift: -0.24, leftClipId: "ask", rightClipId: "answer" });
    // The reaction still plays its own sound on its picture.
    expect(clip(after, "react").volume).toBe(1);
  });

  it("carries a line over the next picture (an L cut), and a second call sets the join anew rather than adding", () => {
    const l = applyOps(conversation(), splitJoinOps(conversation(), media, FPS, [{ clipId: "react", shift: 0.5 }]).ops);
    const [guest, host] = sounds(l);
    close(clipEnd(guest!), 8.5); close(guest!.sourceOut, 14.5); expect(guest!.splitEdit).toEqual({ trails: 0.5 });
    close(host!.timelineIn, 8.5); close(host!.sourceIn, 9.5);

    const j = applyOps(l, splitJoinOps(l, media, FPS, [{ at: 8, shift: -0.2 }]).ops);
    const [g, h] = sounds(j);
    close(clipEnd(g!), 7.8); expect(g!.splitEdit).toBeUndefined();
    close(h!.timelineIn, 7.8); close(h!.sourceIn, 8.8); expect(h!.splitEdit).toEqual({ leads: 0.2 });

    const straight = applyOps(j, splitJoinOps(j, media, FPS, [{ at: 8, shift: 0 }]).ops);
    const [g0, h0] = sounds(straight);
    close(clipEnd(g0!), 8); close(h0!.timelineIn, 8);
    expect(g0!.splitEdit).toBeUndefined(); expect(h0!.splitEdit).toBeUndefined();
  });

  it("splits both ends of one shot in one call", () => {
    const tl = conversation();
    const after = applyOps(tl, splitJoinOps(tl, media, FPS, [{ clipId: "answer", shift: -0.2 }, { clipId: "react", shift: 0.4 }]).ops);
    const guest = sounds(after).find(c => c.mediaId === "guest")!;
    expect(guest.splitEdit).toEqual({ leads: 0.2, trails: 0.4 });
    close(guest.timelineIn, 3.8); close(clipEnd(guest), 8.4);
    expect(sounds(after)).toHaveLength(3);
  });

  it("refuses sound that wasn't recorded, and says how far it can go", () => {
    const tl = conversation();
    (tl.tracks[0]!.clips[1] as MediaClip).sourceIn = 0.1;
    (tl.tracks[0]!.clips[1] as MediaClip).sourceOut = 4.1;
    expect(() => splitJoinOps(tl, media, FPS, [{ at: 4, shift: -0.25 }])).toThrow(/lead the cut at 0:04.00 by at most 0.100 s/);
    const end = conversation();
    (end.tracks[0]!.clips[1] as MediaClip).sourceIn = 15.8;
    (end.tracks[0]!.clips[1] as MediaClip).sourceOut = 19.8;
    expect(() => splitJoinOps(end, media, FPS, [{ at: 8, shift: 0.5 }])).toThrow(/carry on at most 0.200 s past the cut/);
  });

  it("refuses a join whose sound is not a straight cut, footage that runs on, and a shot with no sound", () => {
    const tl = conversation();
    const faded = applyOps(tl, audioCrossfadeOps(tl, media, [{ leftClipId: "ask", rightClipId: "answer" }], 0.08));
    expect(() => splitJoinOps(faded, media, FPS, [{ at: 4, shift: -0.2 }])).toThrow(/isn't a straight cut \(a crossfade overlaps it\)/);
    const runOn = emptyTimeline("p");
    runOn.tracks[0]!.clips = [makeMediaClip("host", 0, 2, 0, { id: "a" }), makeMediaClip("host", 2, 4, 2, { id: "b" })];
    expect(() => splitJoinOps(runOn, media, FPS, [{ at: 2, shift: -0.2 }])).toThrow(/footage runs on/);
    const silent = emptyTimeline("p");
    silent.tracks[0]!.clips = [makeMediaClip("host", 0, 2, 0, { id: "a" }), makeMediaClip("broll", 2, 4, 2, { id: "b" })];
    expect(() => splitJoinOps(silent, media, FPS, [{ at: 2, shift: -0.2 }])).toThrow(/no recorded sound/);
    expect(() => splitJoinOps(tl, media, FPS, [{ at: 5, shift: -0.2 }])).toThrow(/No join on v1 at 0:05.00. The nearest is at 0:04.00/);
  });

  it("refuses a split longer than the sound it shortens", () => {
    const tl = conversation();
    expect(() => splitJoinOps(tl, media, FPS, [{ at: 4, shift: 3.99 }])).toThrow(/too soon to start/);
  });
  it("says the time of a join a few milliseconds before a whole minute as that minute, not 60 seconds", () => {
    const tl = emptyTimeline("p");
    tl.tracks[0]!.clips = [makeMediaClip("host", 0, 59.996, 0, { id: "a" }), makeMediaClip("guest", 0, 10, 59.996, { id: "b" })];
    expect(() => splitJoinOps(tl, media, FPS, [{ at: 119.997, shift: -0.2 }]))
      .toThrow(`No join on ${tl.tracks[0]!.id} at 2:00.00. The nearest is at 1:00.00 (59.996 s).`);
  });
});

describe("a splitJoin step in a proposal", () => {
  const step = (leftClipId: string, rightClipId: string, amount: { leads?: number; trails?: number }) =>
    ProposedOp.parse({ op: "splitJoin", leftClipId, rightClipId, ...amount });

  it("is proposed only: the ops a change keeps never hold one", () => {
    expect(TimelineOp.safeParse({ op: "splitJoin", leftClipId: "ask", rightClipId: "answer", leads: 0.24 }).success).toBe(false);
    expect(ProposedOp.safeParse({ op: "splitJoin", leftClipId: "ask", rightClipId: "answer", leads: 6 }).success).toBe(false);
  });

  it("expands into the clip ops that move the sound, which put back exactly and read on the card", () => {
    const before = conversation();
    const { ops, joins } = expandSplitJoins(before, media, FPS, [step("ask", "answer", { leads: 0.24 })]);
    expect(ops).toEqual(splitJoinOps(before, media, FPS, [{ clipId: "answer", shift: -0.24 }]).ops);
    expect(joins[0]).toMatchObject({ at: 4, shift: -0.24, leftClipId: "ask", rightClipId: "answer" });
    const after = applyOps(before, ops);
    const guest = sounds(after).find(c => c.mediaId === "guest")!;
    expect(splitEditWords(guest.splitEdit, FPS)).toEqual(["Sound leads by 6 frames"]);
    expect(putBackSplit(after, before, after, ops as never, { start: 3.76, end: 4 })?.tracks).toEqual(before.tracks);
  });

  it("is worked out on the timeline the ops before it leave, and leaves the others as they were", () => {
    const before = conversation();
    const ripple = { op: "rippleDelete" as const, start: 1, end: 2 };
    const marker = { op: "addMarker" as const, marker: { id: "mk", time: 1, kind: "note" as const, text: "here" } };
    const { ops, joins } = expandSplitJoins(before, media, FPS, [ripple, step("answer", "react", { trails: 0.4 }), marker]);
    expect(ops[0]).toEqual(ripple);
    expect(ops.at(-1)).toEqual(marker);
    // The join at 8 s is at 7 s once a second has gone before it.
    expect(joins[0]).toMatchObject({ at: 7, shift: 0.4 });
    const guest = sounds(applyOps(before, ops)).find(c => c.mediaId === "guest")!;
    close(clipEnd(guest), 7.4);
    expect(guest.splitEdit).toEqual({ trails: 0.4 });
    const plain = [ripple, marker];
    expect(expandSplitJoins(before, media, FPS, plain)).toEqual({ ops: plain, joins: [] });
  });

  it("names the step it refuses: a join that isn't there, both ways at once, or no amount", () => {
    const tl = conversation();
    expect(() => expandSplitJoins(tl, media, FPS, [step("ask", "react", { leads: 0.2 })])).toThrow("ops[0] (splitJoin): ask doesn't cut to react: answer does, at 0:08.00.");
    expect(() => expandSplitJoins(tl, media, FPS, [step("ask", "answer", { leads: 0.2, trails: 0.2 })])).toThrow(/ops\[0\] \(splitJoin\): give leads or trails, not both/);
    expect(() => expandSplitJoins(tl, media, FPS, [step("ask", "answer", {})])).toThrow(/give leads or trails, in seconds/);
    expect(() => expandSplitJoins(tl, media, FPS, [step("ask", "answer", { leads: 3.98 })])).toThrow(/ops\[0\] \(splitJoin\): .*too soon to stop/);
  });
});

describe("putBackSplit", () => {
  it("puts the sound back on its picture exactly, with no dialogue track left behind", () => {
    const before = conversation();
    const { ops } = splitJoinOps(before, media, FPS, [{ at: 4, shift: -0.24 }]);
    const after = applyOps(before, ops);
    const back = putBackSplit(after, before, after, ops as never, { start: 3.76, end: 4 });
    expect(back?.tracks).toEqual(before.tracks);
  });

  it("puts back one join of several, and keeps the other", () => {
    const before = conversation();
    const { ops } = splitJoinOps(before, media, FPS, [{ at: 4, shift: -0.2 }, { at: 8, shift: 0.4 }]);
    const after = applyOps(before, ops);
    const back = putBackSplit(after, before, after, ops as never, { start: 8, end: 8.4 })!;
    const guest = sounds(back).find(c => c.mediaId === "guest")!;
    expect(guest.splitEdit).toEqual({ leads: 0.2 });
    close(clipEnd(guest), 8);
    // The reaction's sound is its own again.
    expect(clip(back, "react").volume).toBe(1);
    expect(sounds(back).some(c => c.mediaId === "host" && c.timelineIn >= 7.9)).toBe(false);
  });

  it("answers nothing once a later edit has moved the sound, so Scarlet is asked instead", () => {
    const before = conversation();
    const { ops } = splitJoinOps(before, media, FPS, [{ at: 4, shift: -0.24 }]);
    const after = applyOps(before, ops);
    const guest = sounds(after).find(c => c.mediaId === "guest")!;
    const later = applyOps(after, [{ op: "updateClip", clipId: guest.id, patch: { timelineIn: 3.7, sourceIn: 9.7 } }]);
    expect(putBackSplit(later, before, after, ops as never, { start: 3.76, end: 4 })).toBeUndefined();
    expect(putBackSplit(after, before, after, [{ op: "rippleDelete", start: 1, end: 2 }], { start: 3.76, end: 4 })).toBeUndefined();
  });
});

describe("a split edit's record", () => {
  it("goes from the end a later trim or split cuts through, and stays at the other", () => {
    const before = conversation();
    const after = applyOps(before, splitJoinOps(before, media, FPS, [{ clipId: "answer", shift: -0.2 }, { clipId: "react", shift: 0.4 }]).ops);
    const guest = sounds(after).find(c => c.mediaId === "guest")!;
    const halves = applyOps(after, [{ op: "splitClip", clipId: guest.id, at: 6, newClipId: "rest" }]);
    expect(clip(halves, guest.id).splitEdit).toEqual({ leads: 0.2 });
    expect(clip(halves, "rest").splitEdit).toEqual({ trails: 0.4 });
  });

  it("reads in frames under a second when the frame rate is known, else in seconds", () => {
    expect(splitEditWords({ leads: 0.24 }, 25)).toEqual(["Sound leads by 6 frames"]);
    expect(splitEditWords({ trails: 0.4 })).toEqual(["Sound carries 0.4 s past the cut"]);
    expect(splitEditWords({ leads: 0.2, trails: 1.5 }, 25)).toEqual(["Sound leads by 5 frames", "Sound carries 1.5 s past the cut"]);
  });
});

describe("handing a split edit to another editor", () => {
  const source = (over: Partial<HandoffSource> = {}): HandoffSource => ({
    url: "file:///Edit/host.mov", fileName: "host.mov", hasVideo: true, hasAudio: true,
    rate: { num: 25, den: 1 }, width: 1920, height: 1080, audioChannels: 2, audioRate: 48000, duration: 20, ...over,
  });

  function project() {
    const p = createProject("Talk", { fps: FPS });
    p.media.push(...media.slice(0, 2).map(m => ({ ...m, fps: FPS })));
    return p;
  }

  it("carries the sound's own timing in OTIO and FCPXML: picture at the cut, sound before it", () => {
    const before = conversation();
    const after = applyOps(before, splitJoinOps(before, media, FPS, [{ at: 4, shift: -0.24 }]).ops);
    const otio = JSON.stringify(toOtio(project(), after));
    // The guest's sound starts 0.24 s (6 frames) before the guest's picture, on an audio track.
    expect(otio).toContain('"splitEdit":{"leads":0.24}');
    const sources = new Map([["host", source()], ["guest", source({ url: "file:///Edit/guest.mov", fileName: "guest.mov" })]]);
    const xml = toFcpxml(project(), after, sources);
    // The guest's picture still cuts in at 4 s from 10 s of its recording, with no sound of its own.
    expect(xml).toContain('offset="4s" name="Guest" start="10s" duration="4s" srcEnable="video"');
    // Its sound is connected below the host's shot, 3.76 s in (the host's clip starts at 2 s of its recording), from 9.76 s.
    expect(xml).toContain('offset="144/25s" name="Guest" start="244/25s" duration="106/25s" srcEnable="audio"');
    expect(xml).toContain('offset="2s" name="Host" start="2s" duration="94/25s" srcEnable="audio"');
  });
});

describe("split edit sound keeps its levels and stream", () => {
  it("keeps the audio stream and keeps level changes on the same footage when the sound leads its picture", () => {
    const before = conversation();
    const answer = before.tracks[0]!.clips[1] as MediaClip;
    answer.audioTrack = 1;
    // 1 s into the shot, timeline 5 s.
    answer.volumeKeyframes = [{ time: 1, db: -10, ease: "linear" }];
    const { ops } = splitJoinOps(before, media, FPS, [{ at: 4, shift: -0.24 }, { at: 8, shift: 0.4 }]);
    const after = applyOps(before, ops);
    const guest = sounds(after).find(c => c.mediaId === "guest")!;
    close(guest.timelineIn, 3.76);
    expect(guest.audioTrack).toBe(1);
    close(guest.timelineIn + guest.volumeKeyframes![0]!.time, 5);
    // Putting back the J cut alone leaves the copy with the L cut, its level change still at 5 s.
    const back = putBackSplit(after, before, after, ops as never, { start: 3.76, end: 4 })!;
    const kept = sounds(back).find(c => c.mediaId === "guest")!;
    close(kept.timelineIn, 4);
    close(kept.timelineIn + kept.volumeKeyframes![0]!.time, 5);
  });

  const rampedConversation = () => {
    const before = conversation();
    const answer = before.tracks[0]!.clips[1] as MediaClip;
    answer.sourceOut = 16;
    answer.speedKeyframes = [
      { time: 0, speed: 1, ease: "linear" },
      { time: 4, speed: 2, ease: "linear" },
    ];
    return { before, answer };
  };

  it("keeps and re-times speedKeyframes across J/L splits and restores them on putBackSplit", () => {
    const { before, answer } = rampedConversation();
    const { ops } = splitJoinOps(before, media, FPS, [{ at: 4, shift: -0.24 }, { at: 8, shift: 0.4 }]);
    const after = applyOps(before, ops);
    const guest = sounds(after).find(c => c.mediaId === "guest")!;
    close(guest.timelineIn, 3.76);
    expect(guest.speedKeyframes).toHaveLength(2);
    close(guest.timelineIn + guest.speedKeyframes![0]!.time, 4);
    close(guest.timelineIn + guest.speedKeyframes![1]!.time, 8);
    expect(guest.speedKeyframes!.map(k => [k.speed, k.ease])).toEqual([[1, "linear"], [2, "linear"]]);
    close(sourceAt(guest, 6), sourceAt(answer, 6));
    close(clipEnd(guest), 8.4);

    const back = putBackSplit(after, before, after, ops as never, { start: 3.76, end: 4 })!;
    const kept = sounds(back).find(c => c.mediaId === "guest")!;
    close(kept.timelineIn, 4);
    expect(kept.speedKeyframes).toEqual(answer.speedKeyframes);
    close(sourceAt(kept, 6), sourceAt(answer, 6));
    close(clipEnd(kept), 8.4);
  });

  it("re-times speedKeyframes when revising a J cut on a detached audio clip and restores it on putBackSplit", () => {
    const { before, answer } = rampedConversation();
    const step1 = splitJoinOps(before, media, FPS, [{ at: 4, shift: -0.24 }]);
    const tl1 = applyOps(before, step1.ops);

    const step2 = splitJoinOps(tl1, media, FPS, [{ at: 4, shift: -0.5 }]);
    const tl2 = applyOps(tl1, step2.ops);
    const guest2 = sounds(tl2).find(c => c.mediaId === "guest")!;
    close(guest2.timelineIn, 3.5);
    close(guest2.timelineIn + guest2.speedKeyframes![0]!.time, 4);
    close(guest2.timelineIn + guest2.speedKeyframes![1]!.time, 8);
    close(sourceAt(guest2, 6), sourceAt(answer, 6));
    close(clipEnd(guest2), clipEnd(answer));

    const backTo1 = putBackSplit(tl2, tl1, tl2, step2.ops as never, { start: 3.5, end: 4 });
    expect(backTo1).toBeDefined();
    const guestBack = sounds(backTo1!).find(c => c.mediaId === "guest")!;
    close(guestBack.timelineIn, 3.76);
    close(guestBack.timelineIn + guestBack.speedKeyframes![0]!.time, 4);
    close(guestBack.timelineIn + guestBack.speedKeyframes![1]!.time, 8);
    close(sourceAt(guestBack, 6), sourceAt(answer, 6));
    close(clipEnd(guestBack), clipEnd(answer));

    const step3 = splitJoinOps(tl2, media, FPS, [{ at: 4, shift: 0 }]);
    const tl3 = applyOps(tl2, step3.ops);
    const guest3 = sounds(tl3).find(c => c.mediaId === "guest")!;
    close(guest3.timelineIn, 4);
    expect(guest3.speedKeyframes).toHaveLength(2);
    close(guest3.speedKeyframes![0]!.time, 0);
    close(guest3.speedKeyframes![1]!.time, 4);
    close(sourceAt(guest3, 6), sourceAt(answer, 6));
    close(clipEnd(guest3), clipEnd(answer));
  });

  it("refuses putBackSplit when a later edit changes speedKeyframes on detached audio or picture", () => {
    const { before } = rampedConversation();
    const { ops } = splitJoinOps(before, media, FPS, [{ at: 4, shift: -0.24 }, { at: 8, shift: 0.4 }]);
    const after = applyOps(before, ops);
    const guest = sounds(after).find(c => c.mediaId === "guest")!;
    const editedAudio = applyOps(after, [{
      op: "updateClip",
      clipId: guest.id,
      patch: {
        speedKeyframes: [
          { time: guest.speedKeyframes![0]!.time, speed: 1, ease: "linear" },
          { time: guest.speedKeyframes![1]!.time, speed: 3, ease: "linear" },
        ],
      },
    }]);
    expect(putBackSplit(editedAudio, before, after, ops as never, { start: 3.76, end: 4 })).toBeUndefined();

    const single = splitJoinOps(before, media, FPS, [{ at: 4, shift: -0.24 }]);
    const singleAfter = applyOps(before, single.ops);
    const editedPicture = applyOps(singleAfter, [{
      op: "updateClip",
      clipId: "answer",
      patch: {
        speedKeyframes: [
          { time: 0, speed: 1, ease: "linear" },
          { time: 4, speed: 3, ease: "linear" },
        ],
      },
    }]);
    expect(putBackSplit(editedPicture, before, singleAfter, single.ops as never, { start: 3.76, end: 4 })).toBeUndefined();
  });

  it("removes a legacy trailing-only detached copy lacking speedKeyframes on putBackSplit unless timing changed", () => {
    const before = conversation();
    const ask = before.tracks[0]!.clips[0] as MediaClip;
    ask.sourceOut = 10;
    ask.speedKeyframes = [
      { time: 0, speed: 1, ease: "linear" },
      { time: 4, speed: 3, ease: "linear" },
    ];
    const { ops } = splitJoinOps(before, media, FPS, [{ at: 4, shift: 0.4 }]);
    const legacyOps = ops.map(op => {
      if (op.op === "addClip" && op.clip.kind === "media" && op.clip.id === "ask_audio") {
        const { speedKeyframes: _, ...legacyClip } = op.clip;
        return { ...op, clip: legacyClip };
      }
      return op;
    });
    const after = applyOps(before, legacyOps);
    expect(clip(after, "ask").volume).toBe(0);
    expect(clip(after, "ask_audio").speedKeyframes).toBeUndefined();
    close(clip(after, "ask_audio").sourceOut, 11.2);
    close(clipEnd(clip(after, "ask_audio")), 9.2);

    const back = putBackSplit(after, before, after, legacyOps as never, { start: 4, end: 4.4 });
    expect(back).toBeDefined();
    expect(back!.tracks.find(t => t.id === "v1_dialogue")).toBeUndefined();
    expect(clip(back!, "ask").volume).toBe(1);
    expect(clip(back!, "ask").speedKeyframes).toEqual(ask.speedKeyframes);

    const editedAudioSpeed = applyOps(after, [{
      op: "updateClip",
      clipId: "ask_audio",
      patch: { speed: 2 },
    }]);
    expect(putBackSplit(editedAudioSpeed, before, after, legacyOps as never, { start: 4, end: 4.4 })).toBeUndefined();

    const editedPicture = applyOps(after, [{
      op: "updateClip",
      clipId: "ask",
      patch: {
        speedKeyframes: [
          { time: 0, speed: 1, ease: "linear" },
          { time: 4, speed: 2, ease: "linear" },
        ],
      },
    }]);
    expect(putBackSplit(editedPicture, before, after, legacyOps as never, { start: 4, end: 4.4 })).toBeUndefined();
  });
});
