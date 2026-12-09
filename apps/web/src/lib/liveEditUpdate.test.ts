import { describe, expect, it } from "vitest";
import { applyOps, emptyTimeline, makeMediaClip, type Timeline } from "@scarlet/timeline";
import { planLiveEditTransition } from "./liveEditUpdate";

const SETTINGS = { fps: 30, width: 1920, height: 1080, sampleRate: 48_000 };

function baseTimeline(duration = 60): Timeline {
  const tl = emptyTimeline("prj_1");
  tl.version = "v1";
  const video = tl.tracks.find(t => t.kind === "video")!;
  video.clips.push(makeMediaClip("med_1", 0, duration, 0, {
    id: "clip_main",
    volume: 1,
  }));
  return tl;
}

function addCaption(tl: Timeline, start: number, end: number, text = "Hello", version = "v2"): Timeline {
  const next = structuredClone(tl);
  next.version = version;
  let track = next.tracks.find(t => t.kind === "caption");
  if (!track) {
    track = { id: "c1", kind: "caption", name: "Captions", muted: false, hidden: false, clips: [] };
    next.tracks.push(track);
  }
  track.clips.push({
    id: `cap_${start}_${end}`,
    kind: "caption",
    timelineIn: start,
    timelineOut: end,
    text,
    enabled: true,
  });
  return next;
}

function addOverlay(tl: Timeline, start: number, end: number, version = "v2"): Timeline {
  const next = structuredClone(tl);
  next.version = version;
  next.tracks.push({
    id: "v2",
    kind: "video",
    name: "Overlay",
    muted: false,
    hidden: false,
    clips: [{
      id: `color_${start}_${end}`,
      kind: "color",
      timelineIn: start,
      timelineOut: end,
      color: "#112233",
      opacity: 1,
      enabled: true,
    }],
  });
  return next;
}

describe("planLiveEditTransition", () => {
  it("allows an edit safely ahead of the playhead in stream mode with zero clock shift", () => {
    const oldTl = baseTimeline(60);
    const newTl = addCaption(oldTl, 30, 35);
    const plan = planLiveEditTransition({
      oldTimeline: oldTl,
      newTimeline: newTl,
      settings: SETTINGS,
      playhead: 10,
      playbackRate: 1,
      mode: "stream",
    });
    expect(plan.kind).toBe("seamless");
    if (plan.kind === "seamless") {
      expect(plan.delta).toBe(0);
      expect(plan.dirtyBehind).toBe(false);
      expect(plan.validUntil).toBe(Infinity);
      expect(plan.changedAfter).toEqual([{ start: 30, end: 35 }]);
    }
  });

  it("allows an edit safely ahead of the playhead in file mode and computes validUntil", () => {
    const oldTl = baseTimeline(60);
    const newTl = addOverlay(oldTl, 30, 35);
    const plan = planLiveEditTransition({
      oldTimeline: oldTl,
      newTimeline: newTl,
      settings: SETTINGS,
      playhead: 10,
      playbackRate: 1,
      mode: "file",
    });
    expect(plan.kind).toBe("seamless");
    if (plan.kind === "seamless") {
      expect(plan.delta).toBe(0);
      expect(plan.dirtyBehind).toBe(false);
      expect(plan.validUntil).toBeCloseTo(30, 3);
    }
  });

  it("allows a non-timing edit strictly before the playhead with zero clock shift", () => {
    const oldTl = baseTimeline(60);
    const newTl = addOverlay(oldTl, 2, 6);
    const streamPlan = planLiveEditTransition({
      oldTimeline: oldTl,
      newTimeline: newTl,
      settings: SETTINGS,
      playhead: 20,
      playbackRate: 1,
      mode: "stream",
    });
    expect(streamPlan.kind).toBe("seamless");
    if (streamPlan.kind === "seamless") {
      expect(streamPlan.delta).toBe(0);
      expect(streamPlan.dirtyBehind).toBe(true);
    }
    const filePlan = planLiveEditTransition({
      oldTimeline: oldTl,
      newTimeline: newTl,
      settings: SETTINGS,
      playhead: 20,
      playbackRate: 1,
      mode: "file",
    });
    expect(filePlan.kind).toBe("seamless");
    if (filePlan.kind === "seamless") {
      expect(filePlan.delta).toBe(0);
      expect(filePlan.dirtyBehind).toBe(true);
      expect(filePlan.validUntil).toBe(Infinity);
    }
  });

  it("allows an earlier ripple cut before the playhead by computing a negative clock delta", () => {
    const oldTl = baseTimeline(60);
    const newTl = { ...applyOps(oldTl, [{ op: "rippleDelete", start: 4, end: 7 }]), version: "v2" };
    const plan = planLiveEditTransition({
      oldTimeline: oldTl,
      newTimeline: newTl,
      settings: SETTINGS,
      playhead: 21.5,
      playbackRate: 1,
      mode: "stream",
    });
    expect(plan.kind).toBe("seamless");
    if (plan.kind === "seamless") {
      expect(plan.delta).toBeCloseTo(-3, 4);
      expect(plan.dirtyBehind).toBe(true);
    }

    const filePlan = planLiveEditTransition({
      oldTimeline: oldTl,
      newTimeline: newTl,
      settings: SETTINGS,
      playhead: 21.5,
      playbackRate: 1,
      mode: "file",
    });
    expect(filePlan.kind).toBe("seamless");
    if (filePlan.kind === "seamless") {
      expect(filePlan.delta).toBeCloseTo(-3, 4);
      expect(filePlan.validUntil).toBe(Infinity);
    }
  });

  it("allows an earlier cut that merges the current section's left edge behind a buffered playhead", () => {
    const oldTl = baseTimeline(60);
    // Cut 2.5s ending right at 8.0: planSegments merges [4, 5.5] with the following section [5.5, 9.5] -> [4, 9.5],
    // whose right seam 9.5 still aligns to old 12.0 (9.5 - (-2.5) = 12.0).
    const newTl = { ...applyOps(oldTl, [{ op: "rippleDelete", start: 5.5, end: 8 }]), version: "v2" };
    const buffered = planLiveEditTransition({
      oldTimeline: oldTl,
      newTimeline: newTl,
      settings: SETTINGS,
      playhead: 9.2,
      playbackRate: 1,
      mode: "stream",
      currentBuffered: true,
    });
    expect(buffered.kind).toBe("seamless");
    if (buffered.kind === "seamless") {
      expect(buffered.delta).toBeCloseTo(-2.5, 4);
      expect(buffered.dirtyBehind).toBe(true);
    }

    // If the current section is not yet buffered, hold back so we don't fetch misaligned bytes.
    const unbuffered = planLiveEditTransition({
      oldTimeline: oldTl,
      newTimeline: newTl,
      settings: SETTINGS,
      playhead: 9.2,
      playbackRate: 1,
      mode: "stream",
      currentBuffered: false,
    });
    expect(unbuffered).toEqual({ kind: "hold", reason: "touches-active-window" });
  });

  it("holds when an edit removes the footage currently playing under the playhead", () => {
    const oldTl = baseTimeline(60);
    const newTl = { ...applyOps(oldTl, [{ op: "rippleDelete", start: 18, end: 22 }]), version: "v2" };
    expect(planLiveEditTransition({
      oldTimeline: oldTl,
      newTimeline: newTl,
      settings: SETTINGS,
      playhead: 20,
      playbackRate: 1,
      mode: "stream",
    })).toEqual({ kind: "hold", reason: "playhead-removed" });
  });

  it("holds when an edit overlaps the current playback section or imminent ahead guard", () => {
    const oldTl = baseTimeline(60);
    // Playhead at 10.5 in [8, 12]; 1x ahead guard reaches 12.5 -> protects [12, 16] too.
    const nearEdit = addCaption(oldTl, 13, 14);
    expect(planLiveEditTransition({
      oldTimeline: oldTl,
      newTimeline: nearEdit,
      settings: SETTINGS,
      playhead: 10.5,
      playbackRate: 1,
      mode: "stream",
    })).toEqual({ kind: "hold", reason: "touches-active-window" });

    // At 8.5 (3.5s before 12.0), the next section [12, 16] is outside the 2s guard at 1x -> seamless!
    expect(planLiveEditTransition({
      oldTimeline: oldTl,
      newTimeline: nearEdit,
      settings: SETTINGS,
      playhead: 8.5,
      playbackRate: 1,
      mode: "stream",
    }).kind).toBe("seamless");

    // At 2x speed, ahead guard widens to 4s (8.5 + 4 = 12.5 -> protects [12, 16]) -> holds!
    expect(planLiveEditTransition({
      oldTimeline: oldTl,
      newTimeline: nearEdit,
      settings: SETTINGS,
      playhead: 8.5,
      playbackRate: 2,
      mode: "stream",
    })).toEqual({ kind: "hold", reason: "touches-active-window" });
  });

  it("holds when global canvas, captionStyle, audioEffects, or HDR status changes", () => {
    const oldTl = baseTimeline(60);
    const bgChanged = { ...structuredClone(oldTl), version: "v2", background: "#111111" };
    expect(planLiveEditTransition({
      oldTimeline: oldTl, newTimeline: bgChanged, settings: SETTINGS, playhead: 10, playbackRate: 1, mode: "stream",
    })).toEqual({ kind: "hold", reason: "global-canvas" });

    const capStyleChanged = { ...structuredClone(oldTl), version: "v2", captionStyle: { fontSize: 0.08 } };
    expect(planLiveEditTransition({
      oldTimeline: oldTl, newTimeline: capStyleChanged, settings: SETTINGS, playhead: 10, playbackRate: 1, mode: "stream",
    })).toEqual({ kind: "hold", reason: "global-canvas" });

    const fxChanged = { ...structuredClone(oldTl), version: "v2", audioEffects: [{ type: "limiter", params: {}, enabled: true }] };
    expect(planLiveEditTransition({
      oldTimeline: oldTl, newTimeline: fxChanged, settings: SETTINGS, playhead: 10, playbackRate: 1, mode: "stream",
    })).toEqual({ kind: "hold", reason: "global-canvas" });

    expect(planLiveEditTransition({
      oldTimeline: oldTl, newTimeline: { ...structuredClone(oldTl), version: "v2" }, settings: SETTINGS, playhead: 10, playbackRate: 1, mode: "stream", hdrChanged: true,
    })).toEqual({ kind: "hold", reason: "hdr-changed" });
  });

  it("holds on audio changes under active master loudnorm, but allows visual-only edits", () => {
    const oldTl = baseTimeline(60);
    oldTl.audioEffects = [{ type: "loudnorm", params: { target: -14 }, enabled: true }];

    // Visual-only caption ahead doesn't change the soundtrack -> seamless!
    const visualOnly = addCaption(oldTl, 30, 35);
    expect(planLiveEditTransition({
      oldTimeline: oldTl, newTimeline: visualOnly, settings: SETTINGS, playhead: 10, playbackRate: 1, mode: "stream",
    }).kind).toBe("seamless");

    // Cutting audio ahead changes whole-program loudness -> hold!
    const cutAudio = { ...applyOps(oldTl, [{ op: "rippleDelete", start: 40, end: 45 }]), version: "v2" };
    expect(planLiveEditTransition({
      oldTimeline: oldTl, newTimeline: cutAudio, settings: SETTINGS, playhead: 10, playbackRate: 1, mode: "stream",
    })).toEqual({ kind: "hold", reason: "global-loudness" });
  });

  it("holds when an active clip with clip-level loudnorm has its tail trimmed later", () => {
    const oldTl = baseTimeline(60);
    const clip = oldTl.tracks[0]!.clips[0]!;
    if (clip.kind === "media") clip.effects = [{ type: "loudnorm", params: {}, enabled: true }];
    const trimmed = structuredClone(oldTl);
    trimmed.version = "v2";
    const nextClip = trimmed.tracks[0]!.clips[0]!;
    if (nextClip.kind === "media") nextClip.sourceOut = 45;

    expect(planLiveEditTransition({
      oldTimeline: oldTl, newTimeline: trimmed, settings: SETTINGS, playhead: 10, playbackRate: 1, mode: "stream",
    })).toEqual({ kind: "hold", reason: "global-loudness" });
  });

  it("sets validUntil to the shortened end in file mode when the tail is trimmed ahead", () => {
    const oldTl = baseTimeline(60);
    const trimmed = structuredClone(oldTl);
    trimmed.version = "v2";
    const clip = trimmed.tracks[0]!.clips[0]!;
    if (clip.kind === "media") clip.sourceOut = 45;

    const plan = planLiveEditTransition({
      oldTimeline: oldTl, newTimeline: trimmed, settings: SETTINGS, playhead: 10, playbackRate: 1, mode: "file",
    });
    expect(plan.kind).toBe("seamless");
    if (plan.kind === "seamless") {
      expect(plan.validUntil).toBeCloseTo(45, 3);
    }
  });

  it("allows an earlier cut plus an ahead edit simultaneously in stream mode", () => {
    const oldTl = baseTimeline(60);
    let newTl = { ...applyOps(oldTl, [{ op: "rippleDelete", start: 4, end: 7 }]), version: "v2" };
    newTl = addCaption(newTl, 35, 40, "Later", "v2");
    const plan = planLiveEditTransition({
      oldTimeline: oldTl, newTimeline: newTl, settings: SETTINGS, playhead: 21.5, playbackRate: 1, mode: "stream",
    });
    expect(plan.kind).toBe("seamless");
    if (plan.kind === "seamless") {
      expect(plan.delta).toBeCloseTo(-3, 4);
      expect(plan.dirtyBehind).toBe(true);
      expect(plan.changedAfter.some(r => Math.abs(r.start - 35) < 0.01)).toBe(true);
    }
  });

  it("allows an earlier insertion with a positive clock delta", () => {
    const oldTl = baseTimeline(60);
    const newTl = structuredClone(oldTl);
    newTl.version = "v2";
    const video = newTl.tracks[0]!;
    video.clips[0]!.timelineIn = 5;
    video.clips.unshift(makeMediaClip("med_intro", 0, 5, 0, { id: "clip_intro", volume: 1 }));
    const plan = planLiveEditTransition({
      oldTimeline: oldTl,
      newTimeline: newTl,
      settings: SETTINGS,
      playhead: 20,
      playbackRate: 1,
      mode: "stream",
    });
    expect(plan.kind).toBe("seamless");
    if (plan.kind === "seamless") {
      expect(plan.delta).toBeCloseTo(5, 4);
      expect(plan.dirtyBehind).toBe(true);
    }
  });

  it("holds when an edit lands inside the back-guard margin or near the end of the video", () => {
    const oldTl = baseTimeline(60);
    // Edit ends 0.1s behind playhead (inside 0.25s back guard) -> hold!
    const justBehind = addCaption(oldTl, 8, 9.9);
    expect(planLiveEditTransition({
      oldTimeline: oldTl, newTimeline: justBehind, settings: SETTINGS, playhead: 10, playbackRate: 1, mode: "stream",
    })).toEqual({ kind: "hold", reason: "touches-active-window" });

    // Near the end of the timeline -> hold!
    expect(planLiveEditTransition({
      oldTimeline: oldTl, newTimeline: addCaption(oldTl, 2, 5), settings: SETTINGS, playhead: 59.99, playbackRate: 1, mode: "stream",
    })).toEqual({ kind: "hold", reason: "near-end" });
  });

  it("holds on track-level loudnorm changes affecting an active track, and allows unchanged metadata saves", () => {
    const oldTl = baseTimeline(60);
    oldTl.tracks[0]!.effects = [{ type: "loudnorm", params: {}, enabled: true }];
    const audioChangedLater = { ...applyOps(oldTl, [{ op: "rippleDelete", start: 40, end: 42 }]), version: "v2" };
    expect(planLiveEditTransition({
      oldTimeline: oldTl, newTimeline: audioChangedLater, settings: SETTINGS, playhead: 10, playbackRate: 1, mode: "stream",
    })).toEqual({ kind: "hold", reason: "global-loudness" });

    // Marker-only metadata save changes no pixels or sound -> seamless with zero shift!
    const markerOnly = structuredClone(oldTl);
    markerOnly.version = "v2";
    markerOnly.markers.push({ id: "m1", time: 10, kind: "note", text: "Check", resolved: false });
    const plan = planLiveEditTransition({
      oldTimeline: oldTl, newTimeline: markerOnly, settings: SETTINGS, playhead: 10, playbackRate: 1, mode: "stream",
    });
    expect(plan.kind).toBe("seamless");
    if (plan.kind === "seamless") {
      expect(plan.delta).toBe(0);
      expect(plan.changedAfter).toEqual([]);
    }
  });
});
