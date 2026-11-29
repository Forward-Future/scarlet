import { applyOps, emptyTimeline, makeMediaClip, splitJoinOps, type TranscriptWord } from "@scarlet/timeline";
import { describe, expect, it } from "vitest";
import { splitJoinEvidence, splitJoinLabel } from "./split-join.js";

const word = (text: string, start: number, end: number): TranscriptWord => ({ text, start, end });
// The host's question ends at 5.6 s in their recording; a cut took out “Right, so” at 5.9–6.4 s.
const host = [word("Why", 4.8, 5.0), word("now?", 5.1, 5.6), word("Right,", 5.9, 6.1), word("so", 6.2, 6.4)];
// The guest draws breath, then answers at 10.3 s; “Well” at 9.5–9.8 s was cut.
const guest = [word("Well", 9.5, 9.8), word("Because", 10.3, 10.7), word("it", 10.8, 10.9)];
const media = [{ id: "host", kind: "video" as const, hasAudio: true, duration: 30 }, { id: "guest", kind: "video" as const, hasAudio: true, duration: 30 }];

function talk() {
  const tl = emptyTimeline("p");
  tl.tracks[0]!.clips = [makeMediaClip("host", 2, 5.8, 0, { id: "ask" }), makeMediaClip("guest", 10, 14, 3.8, { id: "answer" })];
  return tl;
}
const said = (id: string) => id === "host" ? host : guest;

describe("splitJoinEvidence", () => {
  it("says when each voice comes in and goes out against the picture cut", () => {
    const tl = talk();
    const { ops, joins } = splitJoinOps(tl, media, 25, [{ at: 3.8, shift: -0.2 }]);
    const [j] = splitJoinEvidence(applyOps(tl, ops), joins, said);
    expect(j).toEqual({ at: 3.8, soundAt: 3.6, split: "J", voiceIn: 0.3, voiceOut: -0.2, nowHeard: [], noLongerHeard: [] });
  });

  it("names words a lead brings back from footage a cut took out", () => {
    const tl = talk();
    const { ops, joins } = splitJoinOps(tl, media, 25, [{ at: 3.8, shift: -0.7 }]);
    const [j] = splitJoinEvidence(applyOps(tl, ops), joins, said);
    // The guest's sound now starts at 9.3 s: their cut “Well” plays under the host's picture, and the host's “now?” goes.
    expect(j).toMatchObject({ split: "J", voiceIn: -0.5, nowHeard: ["Well"], noLongerHeard: ["now?"] });
  });

  it("names the words an L cut carries over the next picture, and the ones it takes from the next shot", () => {
    const tl = talk();
    const { ops, joins } = splitJoinOps(tl, media, 25, [{ at: 3.8, shift: 0.7 }]);
    const [j] = splitJoinEvidence(applyOps(tl, ops), joins, said);
    expect(j).toMatchObject({ split: "L", soundAt: 4.5, voiceOut: 0.6, voiceIn: 0.8, nowHeard: ["Right,", "so"], noLongerHeard: ["Because"] });
    expect(splitJoinEvidence(applyOps(tl, ops), joins, () => null)[0]).toEqual({ at: 3.8, soundAt: 4.5, split: "L", nowHeard: [], noLongerHeard: [] });
  });

  it("maps reversed sound clips in split-join evidence in playback order", () => {
    const revTl = emptyTimeline("p");
    revTl.tracks[1]!.clips = [
      makeMediaClip("host", 1, 5, 0, { id: "l_rev", reverse: true }),
      makeMediaClip("guest", 10, 15, 4, { id: "r_rev", reverse: true }),
    ];
    const [rev] = splitJoinEvidence(revTl, [{
      at: 5, trackId: "v1", leftClipId: "l", rightClipId: "r", was: 0, shift: -1,
      left: { clipId: "l_rev", mediaId: "host", trackId: "a1", sourceOut: 1 },
      right: { clipId: "r_rev", mediaId: "guest", trackId: "a1", sourceIn: 15 },
    }], id => id === "host"
      ? [word("dropped", 0.2, 0.6), word("near", 1.2, 1.5), word("early", 4.0, 4.3)]
      // Out-of-order / overlapping-speaker guest words so reversed playback order is sorted by midpoint, not input order.
      : [word("later", 10.5, 10.8), word("first", 14.5, 14.8), word("third", 14.05, 14.2), word("second", 14.3, 14.6)]);
    expect(rev).toEqual({
      at: 5, soundAt: 4, split: "J",
      voiceOut: -1.2, voiceIn: -0.8,
      nowHeard: ["first", "second", "third"], noLongerHeard: ["dropped"],
    });
  });

  it("maps speed-ramped sound clips in split-join evidence", () => {
    const rampTl = emptyTimeline("p");
    const ramp = [
      { time: 0, speed: 1, ease: "linear" as const },
      { time: 2, speed: 4, ease: "linear" as const },
    ];
    rampTl.tracks[1]!.clips = [
      makeMediaClip("host", 10, 15, 0, { id: "l_ramp", speedKeyframes: ramp }),
      makeMediaClip("guest", 10, 15, 2, { id: "r_ramp", speedKeyframes: ramp }),
    ];
    const [ramped] = splitJoinEvidence(rampTl, [{
      at: 1, trackId: "v1", leftClipId: "l", rightClipId: "r", was: 0, shift: 1,
      left: { clipId: "l_ramp", mediaId: "host", trackId: "a1", sourceOut: 15 },
      right: { clipId: "r_ramp", mediaId: "guest", trackId: "a1", sourceIn: 10 },
    }], id => id === "host"
      ? [word("before", 10.2, 11.0), word("ramped", 11.75, 13.0)]
      : [word("lost", 9.2, 9.8), word("after", 11.75, 12.2)]);
    expect(ramped).toEqual({
      at: 1, soundAt: 2, split: "L",
      voiceOut: 0.442, voiceIn: 2,
      nowHeard: ["ramped"], noLongerHeard: ["lost"],
    });
  });

  it("skips freeze-frame sound clips in split-join evidence", () => {
    const freezeTl = emptyTimeline("p");
    freezeTl.tracks[1]!.clips = [
      makeMediaClip("host", 2, 5.8, 0, { id: "l_frz", freezeFrame: true }),
      makeMediaClip("guest", 10, 14, 3.8, { id: "r_frz", freezeFrame: true }),
    ];
    const [frozen] = splitJoinEvidence(freezeTl, [{
      at: 3.8, trackId: "v1", leftClipId: "l", rightClipId: "r", was: 0, shift: 0,
      left: { clipId: "l_frz", mediaId: "host", trackId: "a1", sourceOut: 5.8 },
      right: { clipId: "r_frz", mediaId: "guest", trackId: "a1", sourceIn: 10 },
    }], said);
    expect(frozen).toEqual({ at: 3.8, soundAt: 3.8, split: "straight", nowHeard: [], noLongerHeard: [] });
  });
});

describe("splitJoinLabel", () => {
  it("names the second a split join is at, as the video's clock reads it", () => {
    expect(splitJoinLabel({ at: 2.2, shift: -0.2 })).toBe("J cut at 0:02");
    expect(splitJoinLabel({ at: 75, shift: 0.3 })).toBe("L cut at 1:15");
    // A join at 3 s that earlier ripples left a hair under it (4.6 - 1.6) is still at 0:03.
    expect(splitJoinLabel({ at: 4.6 - 1.6, shift: 0 })).toBe("Sound back on the cut at 0:03");
    // Past an hour, hours and minutes, not 62 minutes.
    expect(splitJoinLabel({ at: 3725, shift: -0.5 })).toBe("J cut at 1:02:05");
  });
});
