import { describe, expect, it } from "vitest";
import { applyOps, Change, emptyTimeline, makeMediaClip, makeTrack, splitJoinOps, timelineFromKeepRanges, type Timeline, type TimelineOp } from "@scarlet/timeline";
import { classifyEdits, editKinds } from "./editKind.js";

const base = timelineFromKeepRanges("project", "interview", [{ start: 0, end: 120 }]);
const picture = base.tracks.find(t => t.kind === "video")!;
const shot = picture.clips[0]!;
const upper = makeTrack("video", "V2", "v2");
const after = (edit: (t: Timeline) => void): Timeline => { const t = structuredClone(base); edit(t); return t; };
const change = (ops: Record<string, unknown>[]) => Change.parse({ id: "c", projectId: "project", fromVersion: "v0", toVersion: "v1",
  state: "approved", description: "An edit", author: { type: "agent", name: "Scarlet" }, createdAt: "2026-01-01T00:00:00Z", ops });
const one = { start: 10, end: 20 };

describe("telling what an applied edit did", () => {
  it("keeps the saved visual purpose per edit even when filenames and capture history say otherwise", () => {
    const media = [{ id: "paper", kind: "image" as const, name: "01.jpg" },
      { id: "photo", kind: "image" as const, source: { url: "https://example.org/a", capture: "sources/page.png" } }];
    const clips = media.map((file, i) => makeMediaClip(file.id, 0, 10, 10 + 10 * i, { id: file.id }));
    const clocks = { before: base, after: after(t => t.tracks.push({ ...upper, clips })), media };
    const ranges = [one, { start: 20, end: 30 }];
    const legacy = change(clips.map(clip => ({ op: "addClip", trackId: "v2", clip })));
    const saved = Change.parse(JSON.parse(JSON.stringify({ ...legacy, timelineEdits: ranges.map((range, i) =>
      ({ label: "Reference", kind: i ? "broll" : "graphic", range })) })));
    expect(editKinds(legacy, ranges, clocks)).toEqual(["broll", "graphic"]);
    expect(editKinds(saved, ranges, clocks)).toEqual(["graphic", "broll"]);
    expect(editKinds(saved, ranges, { ...clocks, media: [] })).toEqual(["graphic", "broll"]);
    expect(editKinds({ ...saved, ops: undefined }, ranges, clocks)).toEqual(["graphic", "broll"]);
  });

  it("lets the author choose the primary change when sound and picture changed together", () => {
    const clip = makeMediaClip("photo", 0, 10, 10, { id: "photo" });
    const clocks = { before: base, after: after(t => t.tracks.push({ ...upper, clips: [clip] })),
      media: [{ id: "photo", kind: "image" as const, name: "01.jpg" }] };
    const mixed = change([{ op: "addClip", trackId: "v2", clip },
      { op: "updateClip", clipId: shot.id, patch: { volume: 0.8 } }]);
    for (const kind of ["audio", "broll", "other"] as const) {
      expect(editKinds({ ...mixed, timelineEdits: [{ label: "Opening", kind, range: one }] }, [one], clocks)).toEqual([kind]);
    }
  });

  it("keeps cuts, sound changes and to-dos intact despite contradictory tags", () => {
    const tagged = (op: Record<string, unknown>, kind = "broll") => Change.parse({
      ...change([op]), timelineEdits: [{ label: "Note", kind, range: one }],
    });
    const audio = { op: "updateClip", clipId: shot.id, patch: { volume: 0.8 } };
    expect(editKinds(tagged(audio), [one], { before: base })).toEqual(["audio"]);
    expect(editKinds(tagged(audio, "cut"), [one], { before: base })).toEqual(["audio"]);
    expect(editKinds(tagged({ op: "rippleDelete", start: 10, end: 12 }), [one])).toEqual(["cut"]);
    expect(classifyEdits(tagged({ op: "addMarker", marker: { id: "todo", kind: "todo", time: 10, text: "Add the ad" } }), [one]))
      .toMatchObject({ kinds: ["other"], markers: [true] });
  });

  it("names a ripple delete a cut and a ripple insert a restore", () => {
    expect(editKinds(change([{ op: "rippleDelete", start: 10, end: 12 }]), [one])).toEqual(["cut"]);
    expect(editKinds(change([{ op: "rippleInsertGap", at: 10, duration: 1.2 },
      { op: "updateClip", clipId: shot.id, patch: { sourceIn: 3, timelineIn: 10 } }]), [one])).toEqual(["restore"]);
  });

  it("names a stretch taken out of the music, B-roll or titles alone, or a gap opened in them, for what it changed", () => {
    const text = { kind: "caption" as const, id: "title", text: "Chapter one", timelineIn: 5, timelineOut: 25 };
    const layered = after(t => t.tracks.push({ ...makeTrack("audio", "Music", "music"), clips: [makeMediaClip("song", 0, 60, 0, { id: "song" })] },
      { ...upper, clips: [makeMediaClip("plant", 0, 20, 5, { id: "plant" })] }, { ...makeTrack("caption", "Titles", "titles"), clips: [{ ...text, enabled: true }] as never }));
    const media = [{ id: "song", kind: "audio" as const }, { id: "plant", kind: "video" as const }];
    const read = (op: TimelineOp, kind?: string) => editKinds(Change.parse({ ...change([op]), ...(kind && { timelineEdits: [{ label: "Shorter", kind, range: one }] }) }), [one],
      { before: layered, after: applyOps(layered, [op]), media });
    const out = (...trackIds: string[]): TimelineOp => ({ op: "rippleDelete", start: 10, end: 14, ...(trackIds.length && { trackIds }) });
    const gap = (...trackIds: string[]): TimelineOp => ({ op: "rippleInsertGap", at: 10, duration: 2, ...(trackIds.length && { trackIds }) });
    for (const step of [out, gap]) {
      expect(read(step("music"), "audio")).toEqual(["audio"]);
      expect(read(step("music"))).toEqual(["audio"]);
      expect(read(step("v2"), "broll")).toEqual(["broll"]);
      expect(read(step("titles"), "text")).toEqual(["text"]);
    }
    // One that takes the video itself is a cut, however many tracks it names.
    expect(read(out("music", picture.id), "audio")).toEqual(["cut"]);
    expect(read(out(...layered.tracks.map(t => t.id)))).toEqual(["cut"]);
    expect(read(gap(picture.id))).toEqual(["restore"]);
  });

  it("names footage from another file put into the main picture an insert, and the recording's own footage put back", () => {
    const joined = timelineFromKeepRanges("project", "interview", [{ start: 0, end: 10 }, { start: 30, end: 120 }]);
    const main = joined.tracks.find(t => t.kind === "video")!.id;
    const fill = (mediaId: string, sourceIn: number) => [{ op: "rippleInsertGap", at: 10, duration: 5 },
      { op: "addClip", trackId: main, clip: makeMediaClip(mediaId, sourceIn, sourceIn + 5, 10, { id: `fill-${mediaId}` }) }];
    const clocks = (ops: Record<string, unknown>[]) => ({ before: joined, after: applyOps(joined, ops as never) });
    const spot = [{ start: 10, end: 15 }];
    const clip = fill("screen", 2401);
    expect(editKinds(change(clip), spot, clocks(clip))).toEqual(["insert"]);
    const back = fill("interview", 10);
    expect(editKinds(change(back), spot, clocks(back))).toEqual(["restore"]);
    // Without the finished picture, a file the main picture never played is still new to it.
    expect(editKinds(change(clip), spot, { before: joined })).toEqual(["insert"]);
    expect(editKinds(change(back), spot, { before: joined })).toEqual(["restore"]);
  });

  it("names footage from another file filling a gap on another visible video track an insert, not a restore", () => {
    const joined = timelineFromKeepRanges("project", "screen", [{ start: 0, end: 10 }, { start: 30, end: 120 }]);
    joined.tracks.push({
      id: "v2",
      kind: "video",
      name: "Camera inset",
      muted: false,
      hidden: false,
      clips: [makeMediaClip("camera", 0, 10, 0, { id: "cam-a" }), makeMediaClip("camera", 30, 120, 10, { id: "cam-b" })],
    });
    const media = [
      { id: "screen", kind: "video" as const },
      { id: "camera", kind: "video" as const },
      { id: "guest-a", kind: "video" as const },
      { id: "guest-b", kind: "video" as const },
    ];
    const onNewTrack: TimelineOp[] = [
      { op: "addTrack", track: { id: "v_clips", kind: "video", name: "Interview clips", muted: false, hidden: false, clips: [] } },
      { op: "rippleInsertGap", at: 10, duration: 5 },
      { op: "addClip", trackId: "v_clips", clip: makeMediaClip("guest-a", 0, 5, 10, { id: "clip-guest-a" }) },
    ];
    const spot = [{ start: 10, end: 15 }];
    const afterOne = applyOps(joined, onNewTrack);
    expect(editKinds(change(onNewTrack), spot, { before: joined, after: afterOne, media })).toEqual(["insert"]);
    expect(editKinds(change(onNewTrack), spot, { before: joined, after: afterOne })).toEqual(["insert"]);
    expect(editKinds(change(onNewTrack), spot, { before: joined, media })).toEqual(["insert"]);

    // Two gaps placed last-to-first on an existing track above the bottom track both read as inserts.
    const twoClips: TimelineOp[] = [
      { op: "rippleInsertGap", at: 20, duration: 6 },
      { op: "addClip", trackId: "v_clips", clip: makeMediaClip("guest-b", 0, 6, 20, { id: "clip-guest-b" }) },
      { op: "rippleInsertGap", at: 16, duration: 4 },
      { op: "addClip", trackId: "v_clips", clip: makeMediaClip("guest-a", 10, 14, 16, { id: "clip-guest-a2" }) },
    ];
    const twoSpots = [{ start: 16, end: 20 }, { start: 24, end: 30 }];
    expect(editKinds(change(twoClips), twoSpots, { before: afterOne, after: applyOps(afterOne, twoClips), media }))
      .toEqual(["insert", "insert"]);

    // Restoring footage from the paired camera inset beside the gap still reads as a restore.
    const restoreCam: TimelineOp[] = [
      { op: "rippleInsertGap", at: 10, duration: 5 },
      { op: "addClip", trackId: "v2", clip: makeMediaClip("camera", 10, 15, 10, { id: "cam-back" }) },
    ];
    expect(editKinds(change(restoreCam), spot, { before: joined, after: applyOps(joined, restoreCam), media })).toEqual(["restore"]);
    expect(editKinds(change(restoreCam), spot, { before: joined, media })).toEqual(["restore"]);

    // Extending the bottom track to fill the gap keeps an added overlay track clip from turning the gap into an insert.
    const baseClipId = joined.tracks[0]!.clips[0]!.id;
    const restoreBaseWithOverlay: TimelineOp[] = [
      { op: "rippleInsertGap", at: 10, duration: 5 },
      { op: "updateClip", clipId: baseClipId, patch: { sourceOut: 15 } },
      { op: "addTrack", track: { id: "v_over", kind: "video", name: "Overlay", muted: false, hidden: false, clips: [] } },
      { op: "addClip", trackId: "v_over", clip: makeMediaClip("guest-a", 0, 5, 10, { id: "over-a" }) },
    ];
    expect(editKinds(change(restoreBaseWithOverlay), spot, { before: joined, after: applyOps(joined, restoreBaseWithOverlay), media }))
      .toEqual(["restore"]);

    // A hidden track never fills a gap as a visible insert.
    const hiddenTrack: TimelineOp[] = [
      { op: "addTrack", track: { id: "v_hidden", kind: "video", name: "Hidden", muted: false, hidden: true, clips: [] } },
      { op: "rippleInsertGap", at: 10, duration: 5 },
      { op: "addClip", trackId: "v_hidden", clip: makeMediaClip("guest-a", 0, 5, 10, { id: "hid-a" }) },
    ];
    expect(editKinds(change(hiddenTrack), spot, { before: joined, after: applyOps(joined, hiddenTrack), media })).toEqual(["restore"]);
  });

  it("distinguishes moving an excerpt from copying it, restoring footage or inserting a new take", () => {
    const before = timelineFromKeepRanges("project", "camera", [{ start: 0, end: 40 }]);
    const range = { start: 20, end: 25 };
    const place = (mediaId: string, sourceIn: number) => {
      const ops: TimelineOp[] = [
        { op: "rippleDelete", start: 0, end: 8 },
        { op: "rippleInsertGap", at: 20, duration: 5 },
        { op: "addClip", trackId: "v1", clip: makeMediaClip(mediaId, sourceIn, sourceIn + 5, 20) },
      ];
      const tagged = { ...change(ops), timelineEdits: [{ label: "Excerpt", kind: "move" as const, range }] };
      return editKinds(tagged, [range, { start: 0, end: 0 }], { before, after: applyOps(before, ops) });
    };
    expect(place("camera", 1)).toEqual(["move", "cut"]);
    expect(place("camera", 10)).toEqual(["restore", "cut"]);
    expect(place("camera", 50)).toEqual(["restore", "cut"]);
    expect(place("another", 1)).toEqual(["insert", "cut"]);
  });

  it("recognizes the same multi-shot move from its steps and from a rebuilt timeline", () => {
    const before = timelineFromKeepRanges("project", "camera", [{ start: 0, end: 50 }]);
    const range = { start: 5, end: 13 };
    const ops: TimelineOp[] = [
      { op: "rippleDelete", start: 40, end: 50 },
      { op: "rippleInsertGap", at: 5, duration: 8 },
      { op: "addClip", trackId: "v1", clip: makeMediaClip("camera", 40, 43, 5) },
      { op: "addClip", trackId: "v1", clip: makeMediaClip("camera", 45, 50, 8) },
    ];
    const saved = { ...change(ops), timelineEdits: [{ label: "Closing remarks", kind: "move" as const, range }] };
    const rebuilt = timelineFromKeepRanges("project", "camera", [
      { start: 0, end: 5 }, { start: 40, end: 43 }, { start: 45, end: 50 }, { start: 5, end: 40 },
    ]);
    const joins = [{ range: { start: 8, end: 8 } }];
    const ranges = [range, joins[0]!.range];
    expect(editKinds(change(ops), ranges, { before, after: applyOps(before, ops) }, joins)).toEqual(["move", "cut"]);
    expect(editKinds(change([]), ranges, { before, after: rebuilt }, joins)).toEqual(["move", "cut"]);
    expect(editKinds(saved, [range])).toEqual(["move"]);
  });

  it("follows newly split pieces of a single take when the last piece moves ahead of the middle", () => {
    const before = timelineFromKeepRanges("project", "interview", [{ start: 0, end: 40 }]);
    const ops: TimelineOp[] = [
      { op: "splitClip", clipId: before.tracks[0]!.clips[0]!.id, at: 5, newClipId: "middle" },
      { op: "splitClip", clipId: "middle", at: 30, newClipId: "closing" },
      { op: "moveClip", clipId: "middle", timelineIn: 15 },
      { op: "moveClip", clipId: "closing", timelineIn: 5 },
    ];
    expect(editKinds(change(ops), [{ start: 5, end: 15 }], { before, after: applyOps(before, ops) })).toEqual(["move"]);
  });

  it("keeps a direct move when a separate cut makes the video shorter", () => {
    const before = timelineFromKeepRanges("project", "camera", [{ start: 0, end: 4 }, { start: 4, end: 26 }, { start: 26, end: 30 }]);
    const [first, middle] = before.tracks[0]!.clips;
    const ops: TimelineOp[] = [
      { op: "rippleDelete", start: 26, end: 30 },
      { op: "moveClip", clipId: first!.id, timelineIn: 22 },
      { op: "moveClip", clipId: middle!.id, timelineIn: 0 },
    ];
    const cut = { start: 26, end: 26 };
    expect(editKinds(change(ops), [{ start: 22, end: 26 }, cut], { before, after: applyOps(before, ops) }, [{ range: cut }]))
      .toEqual(["move", "cut"]);
  });

  it("does not infer a move from a replay or from shortening a rebuilt timeline", () => {
    const before = timelineFromKeepRanges("project", "camera", [{ start: 0, end: 40 }]);
    const original = { start: 30, end: 40 };
    for (const spans of [[original, { start: 0, end: 40 }], [{ start: 5, end: 40 }]]) {
      const after = timelineFromKeepRanges("project", "camera", spans);
      expect(editKinds(change([]), [{ start: 0, end: 10 }], { before, after }, [])).not.toContain("move");
    }
  });

  it("names the relocated pickup Move, leaves its ad to-do separate and ignores the shots shifted to make room", () => {
    const before = timelineFromKeepRanges("project", "camera", [
      { start: 0, end: 10 }, { start: 10, end: 25 }, { start: 25, end: 43 }, { start: 43, end: 60 },
      { start: 90, end: 94 }, { start: 98, end: 102 },
    ], { audioMediaId: "camera", layer: { mediaId: "screen", offset: 0, duration: 105 } });
    const media = ["camera", "screen"].map(id => ({ id, kind: "video" as const }));
    const screen = before.tracks.find(t => t.id === "v2")!;
    screen.hidden = screen.muted = true;
    const mic = before.tracks.find(t => t.kind === "audio")!;
    // The detached dialogue still comes from a video file and cuts one frame before the picture.
    for (const clip of mic.clips) {
      if (clip.timelineIn > 0) clip.timelineIn -= 1 / 30;
      else if (clip.kind === "media") clip.sourceOut -= 1 / 30;
    }
    // Move the last two shots from 60–68 to 10–18. The three in between just slide along.
    const ops: TimelineOp[] = before.tracks.flatMap(t => t.clips.slice(1).map((clip, i) => ({
      op: "moveClip" as const, clipId: clip.id, timelineIn: clip.timelineIn + (i < 3 ? 8 : -50),
    })));
    ops.push(
      { op: "updateClip", clipId: mic.clips[5]!.id, patch: { audioFadeOut: 0.06 } },
      { op: "addMarker", marker: { id: "ad", kind: "todo", time: 18, text: "Insert the ad", resolved: false } },
      { op: "updateClip", clipId: mic.clips[2]!.id, patch: { volume: 0.8 } },
    );
    const ranges = [{ start: 10, end: 18 }, { start: 18, end: 18 }, { start: 33, end: 51 }];
    expect(classifyEdits(change(ops), ranges, { before, after: applyOps(before, ops), media }))
      .toMatchObject({ kinds: ["move", "other", "audio"], markers: [false, true, false], asks: [undefined, "Insert the ad", undefined] });
  });

  it.each([5, 7])("keeps a to-do after a %i-second passage moved across an equal or shorter shot", length => {
    const before = timelineFromKeepRanges("project", "camera", [{ start: 0, end: 5 }, { start: 5, end: 5 + length }]);
    const [opening, pickup] = before.tracks[0]!.clips;
    const ops: TimelineOp[] = [
      { op: "moveClip", clipId: opening!.id, timelineIn: length },
      { op: "moveClip", clipId: pickup!.id, timelineIn: 0 },
      { op: "addMarker", marker: { id: "more", kind: "todo", time: length, text: "Add the next clip", resolved: false } },
    ];
    const ranges = [{ start: 0, end: length }, { start: length, end: length }];
    expect(classifyEdits(change(ops), ranges, { before, after: applyOps(before, ops) }))
      .toMatchObject({ kinds: ["move", "other"], markers: [false, true] });
  });

  it("recognizes a shot moved later from either the saved steps or the two timelines", () => {
    const before = timelineFromKeepRanges("project", "camera", [{ start: 0, end: 4 }, { start: 4, end: 20 }, { start: 20, end: 30 }]);
    const [first, middle, last] = before.tracks[0]!.clips;
    const ops: TimelineOp[] = [
      { op: "updateClip", clipId: first!.id, patch: { timelineIn: 26 } },
      { op: "updateClip", clipId: middle!.id, patch: { timelineIn: 0 } },
      { op: "updateClip", clipId: last!.id, patch: { timelineIn: 16 } },
    ];
    const versions = { before, after: applyOps(before, ops) };
    expect(editKinds(change(ops), [{ start: 26, end: 30 }], versions)).toEqual(["move"]);
    expect(editKinds(change([]), [{ start: 26, end: 30 }], versions, [])).toEqual(["move"]);
  });

  it("recognizes a shot moved within a gap without crossing another shot", () => {
    const before = emptyTimeline("project");
    before.tracks[0]!.clips = [makeMediaClip("camera", 0, 4, 0), makeMediaClip("camera", 4, 20, 4, { id: "middle" }),
      makeMediaClip("camera", 20, 30, 35)];
    const ops: TimelineOp[] = [{ op: "moveClip", clipId: "middle", timelineIn: 12 }];
    const versions = { before, after: applyOps(before, ops) };
    expect(editKinds(change(ops), [{ start: 12, end: 28 }], versions)).toEqual(["move"]);
    expect(editKinds(change([]), [{ start: 12, end: 28 }], versions, [])).toEqual(["move"]);
  });

  it("keeps a removal a cut when later shots are moved up to close the gap", () => {
    const before = timelineFromKeepRanges("project", "camera", [{ start: 0, end: 5 }, { start: 5, end: 9 }, { start: 9, end: 22 }]);
    const [removed, ...rest] = before.tracks[0]!.clips;
    const ops: TimelineOp[] = [{ op: "removeClip", clipId: removed!.id },
      ...rest.map(clip => ({ op: "moveClip" as const, clipId: clip.id, timelineIn: clip.timelineIn - 5 }))];
    expect(editKinds(change(ops), [{ start: 0, end: 0 }], { before, after: applyOps(before, ops) })).toEqual(["cut"]);
  });

  it("names level changes and room tone on an audio track audio, and a cut that smooths its join still a cut", () => {
    const tone = change([{ op: "addTrack", track: makeTrack("audio", "Room tone", "tone") },
      { op: "addClip", trackId: "tone", clip: makeMediaClip("m", 40, 50, 10) },
      { op: "updateClip", clipId: shot.id, patch: { volume: 0 } }]);
    expect(editKinds(tone, [one], { before: base })).toEqual(["audio"]);
    expect(editKinds(change([{ op: "rippleDelete", start: 10, end: 12 }, { op: "updateClip", clipId: shot.id, patch: { audioFadeIn: 0.1 } }]), [one]))
      .toEqual(["cut"]);
  });

  it("names a level that moves over a clip a dip, and voice cleanup a voice cleanup, on the camera's own sound too", () => {
    const dip = [{ time: 0, db: 0, ease: "easeInOut" }, { time: 0.3, db: -18, ease: "linear" }];
    expect(editKinds(change([{ op: "updateClip", clipId: shot.id, patch: { volumeKeyframes: dip } }]), [one], { before: base })).toEqual(["dip"]);
    // Keys that only even a clip's level out, a little down here and a little up there, are a level change.
    const evened = [{ time: 0, db: -1.5, ease: "linear" }, { time: 12, db: -1.5, ease: "linear" }, { time: 16, db: 0, ease: "linear" }, { time: 82, db: 0.9, ease: "linear" }];
    expect(editKinds(change([{ op: "updateClip", clipId: shot.id, patch: { volumeKeyframes: evened } }]), [one], { before: base })).toEqual(["audio"]);
    // A music bed added already dipped, or added and then dipped, is a dip.
    const bed = makeMediaClip("music", 0, 60, 0, { id: "bed" });
    expect(editKinds(change([{ op: "addTrack", track: makeTrack("audio", "Music", "music") }, { op: "addClip", trackId: "music", clip: bed },
      { op: "updateClip", clipId: "bed", patch: { volumeKeyframes: dip } }]), [one], { before: base })).toEqual(["dip"]);
    const cleanup = [{ type: "voiceCleanup", params: {}, enabled: true }];
    expect(editKinds(change([{ op: "updateClip", clipId: shot.id, patch: { effects: cleanup } }]), [one], { before: base })).toEqual(["voice"]);
    // Another effect only the sound has is a sound edit wherever the clip is; one on the picture is still an overlay.
    for (const effect of [{ type: "eq", params: { highpass: 80 }, enabled: true }, { type: "highpass", params: { frequency: 80 }, enabled: true }, { type: "lowpass", params: {}, enabled: true }]) {
      expect(editKinds(change([{ op: "updateClip", clipId: shot.id, patch: { effects: [effect] } }]), [one], { before: base }), effect.type).toEqual(["audio"]);
    }
    expect(editKinds(change([{ op: "updateClip", clipId: shot.id, patch: { effects: [{ type: "blur", params: {}, enabled: true }] } }]), [one],
      { before: base })).toEqual(["overlay"]);
  });

  it("names a scale-up a zoom and a move or inset a reframe", () => {
    expect(editKinds(change([{ op: "updateClip", clipId: shot.id, patch: { keyframes: [
      { time: 0, transform: { scale: 1 } }, { time: 1, transform: { scale: 1.3 } }] } }]), [one], { before: base })).toEqual(["zoom"]);
    expect(editKinds(change([{ op: "updateClip", clipId: shot.id, patch: { transform: { scale: 0.3, x: 0.35, y: 0.35 } } }]), [one],
      { before: base })).toEqual(["reframe"]);
    // A zoom on one clip does not turn a separate crop/reframe in the same change into a zoom.
    const two = after(t => {
      t.tracks.find(x => x.kind === "video")!.clips = [
        { ...shot, id: "a", timelineIn: 0, timelineOut: 30, sourceIn: 0, sourceOut: 30 },
        { ...shot, id: "b", timelineIn: 30, timelineOut: 60, sourceIn: 30, sourceOut: 60 },
      ];
    });
    const mixed = change([
      { op: "updateClip", clipId: "a", patch: { transform: { scale: 1.15 } } },
      { op: "updateClip", clipId: "b", patch: { transform: { scale: 1, cropLeft: 0.2, cropRight: 0.2 } } },
    ]);
    expect(editKinds(mixed, [{ start: 0, end: 30 }, { start: 30, end: 60 }], { before: two, after: two })).toEqual(["zoom", "reframe"]);
    // A single edit with both a crop and a scale-up keyframe stays a zoom.
    const both = change([
      { op: "updateClip", clipId: "a", patch: { transform: { scale: 1, cropLeft: 0.1 }, keyframes: [{ time: 0, transform: { scale: 1 } }, { time: 2, transform: { scale: 1.2 } }] } },
    ]);
    expect(editKinds(both, [{ start: 0, end: 30 }], { before: two, after: two })).toEqual(["zoom"]);
  });

  it("names a spherical camera path a reframe", () => {
    const sphericalCamera = { yaw: 45, pitch: 0, roll: 0, fov: 75 };
    expect(editKinds(change([{ op: "updateClip", clipId: shot.id, patch: { sphericalCamera } }]), [one], { before: base })).toEqual(["reframe"]);
  });

  it("names a title text, and b-roll, a graphic or a color card laid over the picture an overlay", () => {
    expect(editKinds(change([{ op: "addClip", trackId: "cap", clip: { kind: "caption", id: "t", timelineIn: 10, timelineOut: 14, text: "Hi" } }]),
      [one])).toEqual(["text"]);
    const broll = makeMediaClip("graphic", 0, 4, 10, { id: "g", volume: 0 });
    const withUpper = after(t => { t.tracks.push({ ...upper, clips: [broll] }); });
    expect(editKinds(change([{ op: "addClip", trackId: "v2", clip: broll }, { op: "updateClip", clipId: "g", patch: { volume: 0 } }]), [one],
      { before: base, after: withUpper })).toEqual(["overlay"]);
  });

  it("names a graphic Scarlet made, laid over the picture, a graphic, footage B-roll, and the two laid together overlays", () => {
    const media = [{ id: "lower", kind: "graphic" as const }, { id: "broll", kind: "video" as const }];
    const lower = makeMediaClip("lower", 0, 4, 10, { id: "l" });
    const broll = makeMediaClip("broll", 0, 4, 30, { id: "b", volume: 0 });
    const withLower = after(t => { t.tracks.push({ ...upper, clips: [lower] }); });
    expect(editKinds(change([{ op: "addClip", trackId: "v2", clip: lower }]), [one], { before: base, after: withLower, media })).toEqual(["graphic"]);
    // Faded in or out afterwards, it is still the graphic.
    expect(editKinds(change([{ op: "updateClip", clipId: "l", patch: { videoFadeIn: 0.3 } }]), [one], { before: withLower, after: withLower, media }))
      .toEqual(["graphic"]);
    // Repositioned, re-rendered, extended, or shifted on the timeline, it is still a graphic (not a reframe or generic edit).
    expect(editKinds(change([{ op: "updateClip", clipId: "l", patch: { transform: { x: -0.56, y: 0.29, scale: 1 } } }]), [one], { before: withLower, after: withLower, media }))
      .toEqual(["graphic"]);
    expect(editKinds(change([{ op: "updateClip", clipId: "l", patch: { keyframes: [{ time: 0, transform: { x: 0, scale: 1 } }, { time: 1, transform: { x: -0.5, scale: 1.2 } }] } }]), [one], { before: withLower, after: withLower, media }))
      .toEqual(["graphic"]);
    const media2 = [...media, { id: "lower-long", kind: "graphic" as const }];
    const extended = after(t => { t.tracks.push({ ...upper, clips: [makeMediaClip("lower-long", 0, 6, 12, { id: "l" })] }); });
    expect(editKinds(change([{ op: "updateClip", clipId: "l", patch: { mediaId: "lower-long", sourceOut: 6 } }]), [one], { before: withLower, after: extended, media: media2 }))
      .toEqual(["graphic"]);
    expect(editKinds(change([{ op: "updateClip", clipId: "l", patch: { sourceOut: 6 } }]), [one], { before: withLower, after: extended, media: media2 }))
      .toEqual(["graphic"]);
    expect(editKinds(change([{ op: "moveClip", clipId: "l", toTime: 12 }]), [one], { before: withLower, after: extended, media: media2 }))
      .toEqual(["graphic"]);
    // Bundled with a camera side-shift/zoom on v1 to make room for it, the edit is still a graphic (or broll).
    const shifted = after(t => {
      t.tracks[0]!.clips[0] = { ...t.tracks[0]!.clips[0]!, transform: { x: -0.22, y: 0.25, scale: 1.6, rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0 } } as typeof shot;
      t.tracks.push({ ...upper, clips: [lower] });
    });
    expect(editKinds(change([
      { op: "addClip", trackId: "v2", clip: lower },
      { op: "updateClip", clipId: shot.id, patch: { transform: { x: -0.22, y: 0.25, scale: 1.6 } } },
    ]), [one], { before: base, after: shifted, media })).toEqual(["graphic"]);
    expect(editKinds(change([
      { op: "addClip", trackId: "v2", clip: broll },
      { op: "updateClip", clipId: shot.id, patch: { transform: { x: -0.22, y: 0.25, scale: 1.6 } } },
    ]), [one], { before: base, after: after(t => { t.tracks.push({ ...upper, clips: [broll] }); }), media })).toEqual(["broll"]);
    // Without the project's files nothing says it is a graphic.
    expect(editKinds(change([{ op: "addClip", trackId: "v2", clip: lower }]), [one], { before: base, after: withLower })).toEqual(["overlay"]);
    const both = after(t => { t.tracks.push({ ...upper, clips: [lower, broll] }); });
    // Repositioning B-roll footage as an inset stays a reframe.
    expect(editKinds(change([{ op: "updateClip", clipId: "b", patch: { transform: { x: 0.3, y: 0.3, scale: 0.35 } } }]), [{ start: 30, end: 34 }], { before: both, after: both, media }))
      .toEqual(["reframe"]);
    expect(editKinds(change([{ op: "addClip", trackId: "v2", clip: broll }]), [one], { before: base, after: both, media })).toEqual(["broll"]);
    expect(editKinds(change([{ op: "addClip", trackId: "v2", clip: lower }, { op: "addClip", trackId: "v2", clip: broll }]), [one],
      { before: base, after: both, media })).toEqual(["overlay"]);
  });

  it("keeps a captured article Graphic through fades and an imported logo Overlay", () => {
    const media = [{ id: "article", kind: "image" as const, name: "IMG_2026.png", source: { url: "https://example.com/story", capture: "sources/page.png" } }, { id: "logo", kind: "image" as const }];
    const article = makeMediaClip("article", 0, 4, 10, { id: "a" });
    const logo = makeMediaClip("logo", 0, 4, 30, { id: "o" });
    const laid = after(t => { t.tracks.push({ ...upper, clips: [article, logo] }); });
    expect(editKinds(change([{ op: "addClip", trackId: "v2", clip: article }]), [one], { before: base, after: laid, media })).toEqual(["graphic"]);
    // Faded in afterwards, it is still a graphic.
    expect(editKinds(change([{ op: "updateClip", clipId: "a", patch: { videoFadeIn: 0.3 } }]), [one], { before: laid, after: laid, media })).toEqual(["graphic"]);
    expect(editKinds(change([{ op: "addClip", trackId: "v2", clip: logo }]), [one], { before: base, after: laid, media })).toEqual(["overlay"]);
    // A fade on the main picture is no B-roll.
    expect(editKinds(change([{ op: "updateClip", clipId: shot.id, patch: { videoFadeIn: 0.3 } }]), [one], { before: base, after: base, media }))
      .toEqual(["overlay"]);
  });

  it.each([
    ["page-1.png", "https://example.org/research/study.pdf#page=1", "graphic"],
    ["excerpt.png", "https://x.com/author/status/123", "graphic"],
    ["figure.png", "https://example.org/charts/growth", "graphic"],
    ["Screenshot 2026-11-05 at 5.12 PM.png", undefined, "graphic"],
    ["quarterly_chart.png", undefined, "graphic"],
    ["paper-page-2.jpg", undefined, "graphic"],
    ["tweet-2.png", undefined, "graphic"],
    ["portrait.jpg", "https://example.org/article", "broll"],
    ["IMG_1234.HEIC", undefined, "broll"],
    ["harbor.jpg", undefined, "broll"],
    ["logo.png", undefined, "overlay"],
    ["logo.jpg", undefined, "overlay"],
    ["IMG_42.png", "https://example.org/study.pdf", "graphic"],
    ["shot.png", "https://example.org/project/blob/main/README.md", "graphic"],
    ["coast.jpg", "https://cdn.example.org/coast.jpg?from=screen-shot", "broll"],
  ] as const)("labels %s the same on insert, replacement and full saves", (name, url, expected) => {
    const media = [{ id: "still", kind: "image" as const, name, source: url ? { url } : undefined }];
    const clip = makeMediaClip("still", 0, 4, 10, { id: "still-clip" });
    const laid = after(t => { t.tracks.push({ ...upper, clips: [clip] }); });
    const add = change([{ op: "addClip", trackId: "v2", clip }]);
    const swap = change([{ op: "updateClip", clipId: clip.id, patch: { mediaId: clip.mediaId } }]);
    expect(editKinds(add, [one], { before: base, after: laid, media })).toEqual([expected]);
    expect(editKinds(change([]), [one], { before: base, after: laid, media })).toEqual([expected]);
    expect(editKinds(swap, [one], { after: laid, media })).toEqual([expected]);
  });

  it("names a speed change speed, not a cut, even though the cut gets shorter", () => {
    const faster = after(t => { (t.tracks[0]!.clips[0] as { speed: number }).speed = 2; });
    expect(editKinds(change([{ op: "updateClip", clipId: shot.id, patch: { speed: 2 } }]), [one], { before: base, after: faster })).toEqual(["speed"]);
  });

  it("names a transition put on a join a transition, at its join", () => {
    const pushed = after(t => { (t.tracks[0]!.clips[0] as { transitionIn?: unknown }).transitionIn = { type: "push", duration: 0.4, direction: "left" }; });
    expect(editKinds(change([{ op: "updateClip", clipId: shot.id, patch: { transitionIn: { type: "push", duration: 0.4, direction: "left" } } }]), [one], { before: base, after: pushed })).toEqual(["transition"]);
  });

  it("names a J or L cut a split edit, at its join, though it hands sound to a dialogue track and silences pictures", () => {
    const talk = emptyTimeline("project");
    talk.tracks[0]!.clips = [makeMediaClip("host", 0, 10, 0, { id: "ask" }), makeMediaClip("guest", 5, 15, 10, { id: "answer" }),
      makeMediaClip("host", 30, 40, 20, { id: "react" })];
    const files = [{ id: "host", kind: "video" as const, hasAudio: true, duration: 60 }, { id: "guest", kind: "video" as const, hasAudio: true, duration: 60 }];
    const { ops } = splitJoinOps(talk, files, 25, [{ at: 10, shift: -0.24 }, { at: 20, shift: 0.5 }]);
    const made = applyOps(talk, ops);
    expect(editKinds(change(ops), [{ start: 9.76, end: 10 }, { start: 20, end: 20.5 }], { before: talk, after: made })).toEqual(["split", "split"]);
    // Set back on its picture cut, it is still a split edit: the step says what moved.
    const straight = splitJoinOps(made, files, 25, [{ at: 10, shift: 0 }]).ops;
    expect(editKinds(change(straight), [{ start: 10, end: 10 }], { before: made, after: applyOps(made, straight) })).toEqual(["split"]);
  });

  it("calls footage placed on the main picture track an assembly, and a removed clip that shortens the cut a cut", () => {
    expect(editKinds(change([{ op: "addClip", trackId: picture.id, clip: makeMediaClip("cam", 0, 60, 0) },
      { op: "addClip", trackId: "v2", clip: makeMediaClip("screen", 0, 60, 0) }]), [one],
      { before: base, after: after(t => { t.tracks.push(upper); }) })).toEqual(["other"]);
    const shorter = after(t => { for (const track of t.tracks) track.clips = []; });
    expect(editKinds(change([{ op: "removeClip", clipId: shot.id }]), [one], { before: base, after: shorter })).toEqual(["cut"]);
  });

  it("gives each spot of a mixed visual pass the kind of the ops that land on it", () => {
    const pass = change([
      { op: "addClip", trackId: "cap", clip: { kind: "caption", id: "t", timelineIn: 10, timelineOut: 14, text: "Title" } },
      { op: "addClip", trackId: "v2", clip: makeMediaClip("broll", 0, 5, 60, { id: "b" }) },
    ]);
    expect(editKinds(pass, [{ start: 10, end: 14 }, { start: 60, end: 65 }, { start: 100, end: 101 }],
      { before: base, after: after(t => { t.tracks.push(upper); }) })).toEqual(["text", "overlay", "other"]);
  });

  it("gives a stretch that only touches an edit's edge to the edit beside it", () => {
    // A punch-in named end to end with a demo laid over the picture: each is what it did, not a mix of the two.
    const split = after(t => { t.tracks.push(upper);
      t.tracks.find(x => x.kind === "video")!.clips = [{ ...shot, id: "a", timelineOut: 30, sourceOut: 30 },
        { ...shot, id: "b", timelineIn: 30, timelineOut: 50, sourceIn: 30, sourceOut: 50 }, { ...shot, id: "c", timelineIn: 50, sourceIn: 50 }]; });
    const pass = change([
      { op: "updateClip", clipId: "a", patch: { transform: { scale: 1.2 } } },
      { op: "addClip", trackId: "v2", clip: makeMediaClip("screen", 0, 20, 30, { id: "demo" }) },
      { op: "updateClip", clipId: "c", patch: { transform: { scale: 1.2 } } },
    ]);
    expect(editKinds(pass, [{ start: 20, end: 30 }, { start: 30, end: 50 }, { start: 50, end: 60 }], { before: split, after: split }))
      .toEqual(["zoom", "overlay", "zoom"]);
  });

  it("doesn't give a spot that changed nothing the kind of a stretch another edit owns, just before it", () => {
    // ant crash, 2026-11-21: a spot asking whether to show the bowling clip began a third of a second after the Blender
    // demo laid over the picture ended, and its card said B-roll.
    const media = [{ id: "screen", kind: "video" as const }];
    const demo = makeMediaClip("screen", 0, 22.27, 15.6, { id: "demo" });
    const laid = after(t => { t.tracks.push({ ...upper, clips: [demo] }); });
    const pass = change([{ op: "addClip", trackId: "v2", clip: demo }]);
    expect(editKinds(pass, [{ start: 15.6, end: 37.87 }, { start: 38.22, end: 39.22 }], { before: base, after: laid, media }))
      .toEqual(["broll", "other"]);
  });

  it("says which named edits changed nothing at all", () => {
    const media = [{ id: "screen", kind: "video" as const }];
    const demo = makeMediaClip("screen", 0, 22.27, 15.6, { id: "demo" });
    const laid = after(t => { t.tracks.push({ ...upper, clips: [demo] }); });
    const pass = change([{ op: "addClip", trackId: "v2", clip: demo }]);
    expect(classifyEdits(pass, [{ start: 15.6, end: 37.87 }, { start: 50, end: 51 }], { before: base, after: laid, media }).nothing)
      .toEqual([false, true]);
  });

  it("doesn't call an edit a cut because another edit of the same change cut", () => {
    // Two pop-ups cut out and one covered by holding a frame, which only trims clips: the cover took nothing out.
    const pass = change([
      { op: "splitClip", clipId: shot.id, at: 30 },
      { op: "updateClip", clipId: shot.id, patch: { sourceIn: 0, sourceOut: 30 } },
      { op: "rippleDelete", start: 90, end: 92 },
      { op: "rippleDelete", start: 60, end: 61.5 },
    ]);
    expect(editKinds(pass, [{ start: 29.5, end: 31 }, { start: 59.5, end: 60.5 }, { start: 88, end: 89 }], { before: base, after: base }))
      .toEqual(["other", "cut", "cut"]);
  });

  it("gives a cut to the edit named on it, not to one that plays across it and did something else", () => {
    const cut = { op: "rippleDelete", start: 60, end: 61.5 }, across = { start: 58, end: 62 };
    const roll = { op: "addClip", trackId: "v2", clip: makeMediaClip("street", 0, 4, 58, { id: "roll" }) };
    const zoom = { op: "updateClip", clipId: shot.id, patch: { transform: { scale: 1.2 } } };
    const laid = after(t => { t.tracks.push({ ...upper, clips: [roll.clip] }); });
    const kinds = (ops: object[], ...ranges: Array<{ start: number; end: number }>) => editKinds(change(ops as Change["ops"]), ranges, { before: base, after: laid });
    for (const on of [{ start: 60, end: 60 }, { start: 59.5, end: 60.5 }]) {
      expect(kinds([cut, roll], on, across)).toEqual(["cut", "overlay"]);
      expect(kinds([cut, roll], across, on)).toEqual(["overlay", "cut"]);
      expect(kinds([cut, zoom], across, on)).toEqual(["zoom", "cut"]);
    }
    // With nothing else of its own, or a cut of its own besides, it is a cut too. So is one that did both under one name.
    expect(kinds([cut], across, { start: 60, end: 60 })).toEqual(["cut", "cut"]);
    expect(kinds([{ op: "rippleDelete", start: 62, end: 63 }, cut, roll], across, { start: 60, end: 60 })).toEqual(["cut", "cut"]);
    expect(kinds([cut, roll], across, { start: 80, end: 80 })[0]).toBe("cut");
  });

  it("places a removal where it sits once the removals stored after it have run", () => {
    // The removal at 90 was made first; the one at 60 then moved its join to 88.5. An edit named at 90 holds no cut.
    const pass = change([{ op: "rippleDelete", start: 90, end: 92 }, { op: "rippleDelete", start: 60, end: 61.5 },
      { op: "updateClip", clipId: shot.id, patch: { volume: 0.5 } }]);
    expect(editKinds(pass, [{ start: 88.3, end: 88.7 }, { start: 90, end: 90.4 }])).toEqual(["cut", "audio"]);
    // Footage put back before a removal moves its join later.
    const put = change([{ op: "rippleDelete", start: 90, end: 92 }, { op: "rippleInsertGap", at: 10, duration: 5 }]);
    expect(editKinds(put, [{ start: 9, end: 16 }, { start: 94.8, end: 95.2 }, { start: 89.8, end: 90.2 }])).toEqual(["restore", "cut", "other"]);
  });

  it("gives an edit no op lands on the kind of the ops that couldn't be placed", () => {
    // With no versions to read, a level change can't be placed: it may belong to either edit, and a cut elsewhere doesn't claim it.
    const pass = change([{ op: "rippleDelete", start: 60, end: 61.5 }, { op: "updateClip", clipId: shot.id, patch: { volume: 0.5 } }]);
    expect(editKinds(pass, [{ start: 59.5, end: 60.5 }, { start: 100, end: 101 }])).toEqual(["cut", "audio"]);
    // Only trims and moves anywhere: the length of the cut says what the change did, as for a change with one edit.
    const shorter = after(t => { t.tracks.find(k => k.kind === "video")!.clips[0]!.sourceOut = 100; });
    expect(editKinds(change([{ op: "updateClip", clipId: shot.id, patch: { sourceOut: 100 } }]), [{ start: 0, end: 1 }, { start: 99, end: 100 }],
      { before: base, after: shorter })).toEqual(["cut", "cut"]);
  });

  it("doesn't give the length a whole-video save changed to an edit it named where nothing changed", () => {
    // Matt's pass lengthened a pickup at 9:05 and named "Pricing and model names" at 18:00, which it left as it was.
    const longer = after(t => { t.tracks.find(k => k.kind === "video")!.clips[0]!.sourceOut = 121; });
    const saved = { ...change([]), ranges: [{ start: 544.9, end: 546 }] };
    expect(editKinds(saved, [{ start: 536, end: 547 }, { start: 1083, end: 1146 }], { before: base, after: longer, media: [] }, []))
      .toEqual(["restore", "other"]);
    // With no record of where it changed, both still go by the length.
    expect(editKinds({ ...saved, ranges: [] }, [{ start: 536, end: 547 }, { start: 1083, end: 1146 }], { before: base, after: longer, media: [] }, []))
      .toEqual(["restore", "restore"]);
  });

  it("matches the first clip in track order when a batch edits an older timeline with duplicate ids", () => {
    const historical = after(t => {
      t.tracks[0]!.clips = [makeMediaClip("interview", 0, 2, 1, { id: "duplicate" })];
      t.tracks[1]!.clips = [
        makeMediaClip("music", 0, 2, 10, { id: "duplicate" }),
        makeMediaClip("music", 0, 2, 20, { id: "music-level" }),
      ];
    });
    const batch = change([
      { op: "updateClip", clipId: "duplicate", patch: { keyframes: [{ time: 0, transform: { scale: 1.5 } }] } },
      { op: "updateClip", clipId: "music-level", patch: { volume: 0.7 } },
    ]);
    expect(editKinds(batch, [1, 10, 20].map(start => ({ start, end: start + 1 })), { after: historical }))
      .toEqual(["zoom", "other", "audio"]);
  });

  it("keeps retimed, moved, and Ken-Burns-keyframed B-roll overlay clips classified as broll", () => {
    const media = [
      { id: "interview", kind: "video" as const },
      { id: "flyer_vid", kind: "video" as const, source: { url: "https://example.com/v", capturedAt: "2026-11-26T00:00:00Z" } },
      { id: "flyer_still", kind: "image" as const, source: { url: "https://example.com/i", capturedAt: "2026-11-26T00:00:00Z" } },
    ];
    const withBroll = after(t => {
      t.tracks.push({
        ...upper,
        clips: [
          makeMediaClip("flyer_vid", 0, 4, 10, { id: "bv" }),
          makeMediaClip("flyer_still", 0, 4, 14, { id: "bs" }),
        ],
      });
    });
    expect(editKinds(change([{ op: "updateClip", clipId: "bv", patch: { timelineIn: 10, sourceOut: 3.5 } }]), [{ start: 10, end: 13.5 }], { before: withBroll, after: withBroll, media })).toEqual(["broll"]);
    const move: TimelineOp[] = [{ op: "moveClip", clipId: "bv", timelineIn: 21 }];
    expect(editKinds(change(move), [{ start: 21, end: 25 }], { before: withBroll, after: applyOps(withBroll, move), media })).toEqual(["broll"]);
    expect(editKinds(change([{ op: "updateClip", clipId: "bs", patch: { keyframes: [{ time: 0, transform: { scale: 1.0 } }, { time: 4, transform: { scale: 1.08 } }] } }]), [{ start: 14, end: 18 }], { before: withBroll, after: withBroll, media })).toEqual(["broll"]);
    // Framing keyframes on a video overlay (such as a screen recording zoom) still classify as zoom.
    expect(editKinds(change([{ op: "updateClip", clipId: "bv", patch: { keyframes: [{ time: 0, transform: { scale: 1.0 } }, { time: 4, transform: { scale: 1.5 } }] } }]), [{ start: 10, end: 14 }], { before: withBroll, after: withBroll, media })).toEqual(["zoom"]);
  });

  it("classifies a shrunk base-camera inset (alone or paired with a screen recording) as an overlay, and resizing it as a reframe", () => {
    const media = [
      { id: "interview", kind: "video" as const },
      { id: "screen", kind: "video" as const },
    ];
    const screenClip = makeMediaClip("screen", 0, 10, 10, { id: "scr" });
    const insetClip = makeMediaClip("interview", 10, 20, 10, { id: "pip", transform: { scale: 0.22, x: 0.35, y: 0.32 } });
    const pipTrack = makeTrack("video", "Camera inset", "v_inset");
    const withInsetOnly = after(t => { t.tracks.push({ ...pipTrack, clips: [insetClip] }); });
    const withScreenAndInset = after(t => {
      t.tracks.push({ ...upper, clips: [screenClip] }, { ...pipTrack, clips: [insetClip] });
    });

    // Placing a shrunk camera inset alone or paired with a screen recording is an overlay, not B-roll.
    expect(editKinds(change([{ op: "addClip", trackId: "v_inset", clip: insetClip }]), [one],
      { before: base, after: withInsetOnly, media })).toEqual(["overlay"]);
    expect(editKinds(change([
      { op: "addClip", trackId: "v2", clip: screenClip },
      { op: "addClip", trackId: "v_inset", clip: insetClip },
    ]), [one], { before: base, after: withScreenAndInset, media })).toEqual(["overlay"]);

    // Resizing that camera inset is a reframe both via ops and via a whole-timeline save.
    const resized = after(t => {
      t.tracks.push(
        { ...upper, clips: [screenClip] },
        { ...pipTrack, clips: [{ ...insetClip, transform: { scale: 0.2725, x: 0.35, y: 0.31 } }] },
      );
    });
    expect(editKinds(change([{ op: "updateClip", clipId: "pip", patch: { transform: { scale: 0.2725, x: 0.35, y: 0.31 } } }]), [one],
      { before: withScreenAndInset, after: resized, media })).toEqual(["reframe"]);
    const wholeResize = { ...change([]), ops: undefined };
    expect(editKinds(wholeResize, [one], { before: withScreenAndInset, after: resized, media })).toEqual(["reframe"]);
  });
});

describe("telling an edit that only left a marker for the editor", () => {
  const todo = (time: number, text = "Add the other boat renders") => ({ op: "addMarker", marker: { id: `mk${time}`, time, kind: "todo", text } });
  const caption = { kind: "caption", id: "t", timelineIn: 10, timelineOut: 14, text: "Hi" };
  const captioned = after(t => { t.tracks.push(makeTrack("caption", "Captions", "cap")); });

  it("calls an edit a marker only when markers are all that land on it", () => {
    const only = classifyEdits(change([todo(12)]), [one]);
    expect(only).toEqual({ kinds: ["other"], markers: [true], asks: ["Add the other boat renders"], restated: [true], nothing: [false] });
    // Text and a zoom with a marker beside them changed the video: it is a mix of edits, not a to-do.
    const mixed = change([todo(12), { op: "addClip", trackId: "cap", clip: caption },
      { op: "updateClip", clipId: shot.id, patch: { transform: { scale: 1.3 } } }]);
    expect(classifyEdits(mixed, [one], { before: captioned, after: captioned })).toMatchObject({ kinds: ["other"], markers: [false] });
    // Footage placed on the main picture builds the cut, whatever marker sits there.
    const placed = change([todo(12), { op: "addClip", trackId: picture.id, clip: makeMediaClip("cam", 0, 10, 10) }]);
    expect(classifyEdits(placed, [one], { before: base, after: base }).markers).toEqual([false]);
  });

  it("keeps a to-do left inside another edit a to-do, when the zoom it sits in is that other edit's", () => {
    // On Matt's "reimann 2" the punch-ins ran under the spots Scarlet marked for the sponsor and the closing video, and
    // both cards said Zoom, with nothing to add (2026-11-23).
    const zoomed = after(t => { t.tracks[0]!.clips[0] = { ...shot, transform: { scale: 1.1 } } as typeof shot; });
    const punched = change([{ op: "updateClip", clipId: shot.id, patch: { transform: { scale: 1.1 } } }, todo(12, "Add the sponsor spot")]);
    expect(classifyEdits(punched, [{ start: 0, end: 120 }, { start: 12, end: 12 }], { before: base, after: zoomed }))
      .toMatchObject({ kinds: ["zoom", "other"], markers: [false, true], asks: [undefined, "Add the sponsor spot"] });
    // Alone, the edit is what the zoom across it did.
    expect(classifyEdits(punched, [{ start: 12, end: 12 }], { before: base, after: zoomed }).markers).toEqual([false]);
  });

  it("keeps a marker's spot a marker when a step that can't be placed did something else", () => {
    const muted = change([todo(12), todo(60), { op: "updateTrack", trackId: "a1", patch: { muted: true } }]);
    expect(classifyEdits(muted, [one, { start: 59.5, end: 60.5 }, { start: 100, end: 101 }]))
      .toMatchObject({ kinds: ["other", "other", "audio"], markers: [true, true, false] });
  });

  it("knows a marker moved or rewritten, or replaced by a new one, and that one marked resolved asks nothing", () => {
    const marked = after(t => { t.markers = [{ id: "mk", time: 12, kind: "todo", text: "Add the boat renders", resolved: false }]; });
    const moved = after(t => { t.markers = [{ id: "mk", time: 14, kind: "todo", text: "Add the boat renders", resolved: false }]; });
    expect(classifyEdits(change([{ op: "updateMarker", markerId: "mk", patch: { time: 14 } }]), [one], { before: marked, after: moved }))
      .toEqual({ kinds: ["other"], markers: [true], asks: ["Add the boat renders"], restated: [false], nothing: [false] });
    expect(classifyEdits(change([{ op: "updateMarker", markerId: "mk", patch: { text: "Add both renders" } }]), [one], { before: marked, after: marked }))
      .toMatchObject({ asks: ["Add both renders"], restated: [true], nothing: [false] });
    expect(classifyEdits(change([{ op: "removeMarker", markerId: "mk" }, todo(13, "Add both renders")]), [one]))
      .toEqual({ kinds: ["other"], markers: [true], asks: ["Add both renders"], restated: [true], nothing: [false] });
    expect(classifyEdits(change([{ op: "updateMarker", markerId: "mk", patch: { resolved: true } }]), [one]).markers).toEqual([false]);
    expect(classifyEdits(change([{ op: "removeMarker", markerId: "mk" }]), [one]).markers).toEqual([false]);
  });

  it("reads a marker beside a dialogue pass's known joins, without the joins' steps", () => {
    const pass = change([{ op: "rippleDelete", start: 30, end: 31 }, todo(80)]);
    expect(classifyEdits(pass, [{ start: 30, end: 30 }, { start: 80, end: 80 }], {}, [{ range: { start: 30, end: 30 } }]))
      .toMatchObject({ kinds: ["cut", "other"], markers: [false, true] });
  });

  it("preserves ranged todo marker spans and keeps back-to-back ranged to-dos separate", () => {
    const ranged = change([
      { op: "addMarker", marker: { id: "part1", time: 10, end: 22, kind: "todo", text: "Show checking a solved Sudoku grid." } },
      { op: "addMarker", marker: { id: "part2", time: 22, end: 38, kind: "todo", text: "Animate brute-forcing a blank Sudoku grid." } },
    ]);
    expect(classifyEdits(ranged, [{ start: 10, end: 22 }, { start: 22, end: 38 }])).toEqual({
      kinds: ["other", "other"],
      markers: [true, true],
      asks: ["Show checking a solved Sudoku grid.", "Animate brute-forcing a blank Sudoku grid."],
      restated: [true, true],
      nothing: [false, false],
    });
  });

  it("classifies engine upgrade effects, blendMode, reverse/freeze/speedKeyframes, track effects, and master audioEffects", () => {
    expect(editKinds(change([{ op: "updateClip", clipId: shot.id, patch: { effects: [{ type: "deesser", params: { intensity: 0.5 }, enabled: true }] } }]), [one], { before: base }))
      .toEqual(["audio"]);
    expect(editKinds(change([{ op: "updateClip", clipId: shot.id, patch: { effects: [{ type: "spotBlur", params: { left: 0.2, top: 0.2, right: 0.5, bottom: 0.5 }, enabled: true }] } }]), [one], { before: base }))
      .toEqual(["overlay"]);
    expect(editKinds(change([{ op: "updateClip", clipId: shot.id, patch: { blendMode: "screen" } }]), [one], { before: base }))
      .toEqual(["overlay"]);
    expect(editKinds(change([{ op: "updateClip", clipId: shot.id, patch: { reverse: true } }]), [one], { before: base }))
      .toEqual(["speed"]);
    expect(editKinds(change([{ op: "updateClip", clipId: shot.id, patch: { freezeFrame: true } }]), [one], { before: base }))
      .toEqual(["speed"]);
    expect(editKinds(change([{ op: "updateClip", clipId: shot.id, patch: { speedKeyframes: [{ time: 0, speed: 1, ease: "linear" }, { time: 2, speed: 3, ease: "linear" }] } }]), [one], { before: base }))
      .toEqual(["speed"]);
    expect(editKinds(change([{ op: "updateTrack", trackId: picture.id, patch: { effects: [{ type: "declick", params: {}, enabled: true }] } }]), [one], { before: base }))
      .toEqual(["audio"]);
    expect(editKinds(change([{ op: "updateTrack", trackId: picture.id, patch: { effects: [{ type: "vignette", params: { amount: 0.5 }, enabled: true }] } }]), [one], { before: base }))
      .toEqual(["overlay"]);
    expect(editKinds(change([{ op: "setTimeline", patch: { audioEffects: [{ type: "limiter", params: { limitDb: -1 }, enabled: true }] } }]), [one], { before: base }))
      .toEqual(["audio"]);
  });

  it("classifies an addTrack with caption clips as text", () => {
    const capOp = {
      op: "addTrack",
      track: {
        id: "cap_1",
        kind: "caption",
        name: "Dialogue captions",
        muted: false,
        hidden: false,
        clips: [{ id: "c1", kind: "caption", timelineIn: 0, timelineOut: 2, text: "Hello world", enabled: true }],
      },
    };
    expect(editKinds(change([capOp]), [{ start: 0, end: 2 }])).toEqual(["text"]);
  });

  it("classifies whole-timeline saves from clip diffs (zoom, reframe, captions, excerpt) and ignores boundary cut joins on ranged edits", () => {
    const zoomed = after(t => {
      t.tracks[0]!.clips[0] = {
        ...t.tracks[0]!.clips[0]!,
        transform: { x: -0.04, y: 0, scale: 3.21, rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0 },
      };
    });
    const wholeChange = { ...change([]), ops: undefined };
    expect(editKinds(wholeChange, [{ start: 0, end: 60 }], { before: base, after: zoomed })).toEqual(["zoom"]);
    // A boundary cut at 0 doesn't turn a zoomed ranged clip into a cut.
    expect(editKinds(wholeChange, [{ start: 0, end: 30 }, { start: 30, end: 60 }], { before: base, after: zoomed },
      [{ range: { start: 0, end: 0 } }, { range: { start: 30, end: 30 } }])).toEqual(["zoom", "zoom"]);
    // On an excerpt rebuild without zoom, shortening doesn't force "cut".
    const shortUnzoomed = after(t => { t.tracks[0]!.clips[0]!.sourceOut = 10; });
    expect(editKinds(wholeChange, [{ start: 0, end: 10 }], { before: base, after: shortUnzoomed, excerpt: true })).toEqual(["other"]);
  });

  it("classifies a dedicated todo marker entry alongside a clip edit on the same, touching, or enclosing span as a marker", () => {
    const addZoom = { op: "updateClip", clipId: shot.id, patch: { transform: { x: 0, y: 0, scale: 1.15, rotation: 0 } } };
    const pointTodo = { op: "addMarker", marker: { id: "mk_point", time: 60, kind: "todo", text: "Drop sponsor clip here", resolved: false } };
    const sameSpanTodo = { op: "addMarker", marker: { id: "mk_same", time: 0, end: 60, kind: "todo", text: "Verify framing on full clip", resolved: false } };

    // Point marker at the end edge of the edited clip.
    const pointRes = classifyEdits(change([addZoom, pointTodo]), [{ start: 0, end: 60 }, { start: 60, end: 60 }], { before: base });
    expect(pointRes.kinds).toEqual(["zoom", "other"]);
    expect(pointRes.markers).toEqual([false, true]);
    expect(pointRes.asks).toEqual([undefined, "Drop sponsor clip here"]);

    // Ranged marker sharing the exact same span as the edited clip.
    const sameRes = classifyEdits(change([addZoom, sameSpanTodo]), [{ start: 0, end: 60 }, { start: 0, end: 60 }], { before: base });
    expect(sameRes.kinds).toEqual(["zoom", "other"]);
    expect(sameRes.markers).toEqual([false, true]);
    expect(sameRes.asks).toEqual([undefined, "Verify framing on full clip"]);

    // Ranged marker slightly wider than an added overlay clip.
    const addOverlay = [
      { op: "addTrack", track: upper },
      { op: "addClip", trackId: upper.id, clip: makeMediaClip("broll", 0, 10, 10, { id: "ov1" }) },
    ];
    const widerTodo = { op: "addMarker", marker: { id: "mk_wider", time: 8, end: 22, kind: "todo", text: "Cover this whole beat", resolved: false } };
    const widerRes = classifyEdits(change([...addOverlay, widerTodo]), [{ start: 10, end: 20 }, { start: 8, end: 22 }], { before: base });
    expect(widerRes.kinds).toEqual(["overlay", "other"]);
    expect(widerRes.markers).toEqual([false, true]);
    expect(widerRes.asks).toEqual([undefined, "Cover this whole beat"]);
  });
});
