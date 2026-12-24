import { describe, expect, it } from "vitest";
import {
  applyOps,
  buildMulticamTimeline,
  clipEnd,
  doubledSound,
  emptyTimeline,
  makeMediaClip,
  makeTrack,
  sourceAt,
  switchCameraOps,
  timelineDuration,
  type MediaAsset,
  type MediaClip,
} from "./index.js";

const asset = (id: string, kind: "video" | "audio" = "video", name = `${id}.${kind === "video" ? "mp4" : "wav"}`, hasAudio = true): MediaAsset =>
  ({ id, name, kind, path: name, duration: 120, hasAudio }) as MediaAsset;

describe("buildMulticamTimeline", () => {
  it("syncs 3 cameras and 2 external mics onto Program, hidden angle tracks, and dedicated audio tracks with camera scratch muted", () => {
    const built = buildMulticamTimeline(
      "prj_1",
      [
        { mediaId: "cam_wide", duration: 60, name: "Wide", offset: 0 },
        { mediaId: "cam_host", duration: 60, name: "Host", offset: 2 },
        { mediaId: "cam_guest", duration: 62, name: "Guest", offset: -1.5 },
      ],
      [
        { mediaId: "mic_host", duration: 60, name: "Host mic", offset: 0 },
        { mediaId: "mic_guest", duration: 60, name: "Guest mic", offset: 0.5 },
      ],
      { align: "reference" },
    );

    expect(built.programTrackId).toBe("v1");
    expect(built.initialCameraId).toBe("cam_wide");
    expect(built.origin).toBe(0);
    expect(built.duration).toBeCloseTo(62, 3);

    const v1 = built.timeline.tracks.find(t => t.id === "v1")!;
    expect(v1.hidden).toBe(false);
    expect(v1.clips).toHaveLength(1);
    expect(v1.clips[0]).toMatchObject({ mediaId: "cam_wide", timelineIn: 0, sourceIn: 0, sourceOut: 60, volume: 0 });

    // All 3 cameras live on hidden muted reference tracks with exact synced offsets.
    const mc1 = built.timeline.tracks.find(t => t.id === "mc_1")!;
    const mc2 = built.timeline.tracks.find(t => t.id === "mc_2")!;
    const mc3 = built.timeline.tracks.find(t => t.id === "mc_3")!;
    expect([mc1.hidden, mc2.hidden, mc3.hidden]).toEqual([true, true, true]);
    expect(mc2.clips[0]).toMatchObject({ mediaId: "cam_host", timelineIn: 2, sourceIn: 0, sourceOut: 60, volume: 0 });
    // cam_guest started 1.5 s before ref 0, so at timeline 0 its sourceIn is 1.5 s.
    expect(mc3.clips[0]).toMatchObject({ mediaId: "cam_guest", timelineIn: 0, sourceIn: 1.5, sourceOut: 62, volume: 0 });

    // Separate mics sit on dedicated unmuted audio tracks.
    const a1 = built.timeline.tracks.find(t => t.id === "a1")!;
    const a2 = built.timeline.tracks.find(t => t.id === "a2")!;
    expect([a1.muted, a2.muted]).toEqual([false, false]);
    expect(a1.clips[0]).toMatchObject({ mediaId: "mic_host", timelineIn: 0, sourceIn: 0, sourceOut: 60, volume: 1 });
    expect(a2.clips[0]).toMatchObject({ mediaId: "mic_guest", timelineIn: 0.5, sourceIn: 0, sourceOut: 60, volume: 1 });

    // Zero doubled sound.
    const media = [asset("cam_wide"), asset("cam_host"), asset("cam_guest"), asset("mic_host", "audio"), asset("mic_guest", "audio")];
    expect(doubledSound(built.timeline, media)).toEqual([]);
  });

  it("supports overlap and earliest alignment modes and keeps camera audio on a dedicated track when no external mic exists", () => {
    const overlap = buildMulticamTimeline(
      "prj_1",
      [
        { mediaId: "cam_a", duration: 50, name: "Cam A", offset: 0 },
        { mediaId: "cam_b", duration: 50, name: "Cam B", offset: 3 },
      ],
      [],
      { align: "overlap" },
    );
    expect(overlap.origin).toBe(3);
    expect(overlap.duration).toBeCloseTo(47, 3);
    // Without separate audio layers, cam_a's audio automatically lands on `a1` while all video tracks stay muted.
    const a1 = overlap.timeline.tracks.find(t => t.id === "a1")!;
    expect(a1.muted).toBe(false);
    expect(a1.clips[0]).toMatchObject({ mediaId: "cam_a", timelineIn: 0, sourceIn: 3, sourceOut: 50, volume: 1 });
    expect(overlap.timeline.tracks.find(t => t.id === "v1")!.clips[0]).toMatchObject({ mediaId: "cam_a", sourceIn: 3, sourceOut: 50, volume: 0 });
    expect(overlap.timeline.tracks.find(t => t.id === "mc_2")!.clips[0]).toMatchObject({ mediaId: "cam_b", timelineIn: 0, sourceIn: 0, sourceOut: 47, volume: 0 });

    const earliest = buildMulticamTimeline(
      "prj_1",
      [
        { mediaId: "cam_a", duration: 30, offset: 0 },
        { mediaId: "cam_b", duration: 30, offset: -4 },
      ],
      [],
      { align: "earliest" },
    );
    expect(earliest.origin).toBe(-4);
    expect(earliest.duration).toBeCloseTo(34, 3);
    expect(earliest.timeline.tracks.find(t => t.id === "mc_2")!.clips[0]).toMatchObject({ timelineIn: 0, sourceIn: 0, sourceOut: 30 });
    expect(earliest.timeline.tracks.find(t => t.id === "mc_1")!.clips[0]).toMatchObject({ timelineIn: 4, sourceIn: 0, sourceOut: 30 });
  });

  it("applies clock-drift speed compensation and multi-part step fits accurately and stays lock-stepped under rippleDelete", () => {
    const driftSpeed = 1 / 1.0005; // Secondary clock drifts +30 ms/min
    const built = buildMulticamTimeline(
      "prj_1",
      [
        { mediaId: "cam_main", duration: 600, offset: 0 },
        { mediaId: "cam_drift", duration: 600, offset: 2, speed: driftSpeed },
        {
          mediaId: "cam_step",
          duration: 600,
          segments: [
            { sourceIn: 0, sourceOut: 300, offset: 1 },
            { sourceIn: 300, sourceOut: 600, offset: 2.5 },
          ],
        },
      ],
      [{ mediaId: "mic", duration: 600, offset: 0 }],
    );

    const driftClip = built.timeline.tracks.find(t => t.id === "mc_2")!.clips[0] as MediaClip;
    expect(driftClip.speed).toBeCloseTo(driftSpeed, 6);
    expect(driftClip.timelineIn).toBe(2);
    // At timeline 302 s (300 ref seconds after cam_drift started), cam_drift source is 300 * driftSpeed.
    expect(sourceAt(driftClip, 302)).toBeCloseTo(300 * driftSpeed, 6);

    // Apply a global dialogue rippleDelete removing [100, 120] across all tracks.
    const cut = applyOps(built.timeline, [{ op: "rippleDelete", start: 100, end: 120 }]);
    const mainAfter = cut.tracks.find(t => t.id === "mc_1")!.clips[1] as MediaClip;
    const driftAfter = cut.tracks.find(t => t.id === "mc_2")!.clips[1] as MediaClip;
    const micAfter = cut.tracks.find(t => t.id === "a1")!.clips[1] as MediaClip;
    expect(mainAfter.timelineIn).toBe(100);
    expect(micAfter.timelineIn).toBe(100);
    expect(driftAfter.timelineIn).toBe(100);
    // At timeline 100 s after the 20 s cut (= original ref 120 s), sourceAt(driftAfter, 100) must equal (120 - 2) * driftSpeed.
    expect(sourceAt(driftAfter, 100)).toBeCloseTo(118 * driftSpeed, 6);

    // Step camera produced 2 non-overlapping synced clips.
    const stepClips = built.timeline.tracks.find(t => t.id === "mc_3")!.clips as MediaClip[];
    expect(stepClips).toHaveLength(2);
    expect(stepClips[0]!.timelineIn).toBe(1);
    expect(stepClips[1]!.timelineIn).toBe(302.5);
  });
});

describe("switchCameraOps", () => {
  const media = [
    asset("cam_wide", "video", "Wide.mp4"),
    asset("cam_host", "video", "Host.mp4"),
    asset("cam_guest", "video", "Guest.mp4"),
    asset("mic_host", "audio", "Host.wav"),
    asset("mic_guest", "audio", "Guest.wav"),
  ];

  it("switches Program camera angles non-destructively while preserving audio tracks and dialogue cuts", () => {
    const built = buildMulticamTimeline(
      "prj_1",
      [
        { mediaId: "cam_wide", duration: 60, name: "Wide", offset: 0 },
        { mediaId: "cam_host", duration: 60, name: "Host", offset: 0 },
        { mediaId: "cam_guest", duration: 60, name: "Guest", offset: 0 },
      ],
      [
        { mediaId: "mic_host", duration: 60, name: "Host mic", offset: 0 },
        { mediaId: "mic_guest", duration: 60, name: "Guest mic", offset: 0 },
      ],
    );

    // First run dialogue ripple cuts removing [12, 15] and [30, 32] (5 s removed -> 55 s total).
    const cut = applyOps(built.timeline, [
      { op: "rippleDelete", start: 30, end: 32 },
      { op: "rippleDelete", start: 12, end: 15 },
    ]);
    const a1Before = structuredClone(cut.tracks.find(t => t.id === "a1")!);
    const a2Before = structuredClone(cut.tracks.find(t => t.id === "a2")!);

    // Switch angles across the post-cut timeline: [0..8] wide, [8..22] host (spans the dialogue cut at 12 s!), [22..40] guest (spans cut at 27 s!).
    const { ops, report } = switchCameraOps(cut, media, 30, [
      { from: 8, to: 22, mediaId: "cam_host", label: "Host" },
      { from: 22, to: 40, mediaId: "cam_guest", label: "Guest" },
    ]);
    const switched = applyOps(cut, ops);

    expect(report.programTrackId).toBe("v1");
    expect(report.switchesApplied).toBe(2);
    expect(report.detachedAudio).toEqual([]);

    // Audio tracks are 100% untouched!
    expect(switched.tracks.find(t => t.id === "a1")).toEqual(a1Before);
    expect(switched.tracks.find(t => t.id === "a2")).toEqual(a2Before);
    expect(timelineDuration(switched)).toBeCloseTo(55, 6);

    // Program `v1` clips preserve the internal dialogue cuts inside each switched range!
    const v1 = switched.tracks.find(t => t.id === "v1")!.clips as MediaClip[];
    expect(v1.map(c => [c.mediaId, Number(c.timelineIn.toFixed(2)), Number(clipEnd(c).toFixed(2)), Number(c.sourceIn.toFixed(2)), Number(c.sourceOut.toFixed(2))])).toEqual([
      ["cam_wide", 0, 8, 0, 8],
      ["cam_host", 8, 12, 8, 12],
      ["cam_host", 12, 22, 15, 25], // dialogue cut [12, 15] preserved!
      ["cam_guest", 22, 27, 25, 30],
      ["cam_guest", 27, 40, 32, 45], // dialogue cut [30, 32] preserved!
      ["cam_wide", 40, 55, 45, 60],
    ]);

    // Re-switching [14..20] back to wide works non-destructively because mc_1..3 stayed intact!
    const reswitch = switchCameraOps(switched, media, 30, [{ from: 14, to: 20, mediaId: "cam_wide", label: "Wide" }]);
    const second = applyOps(switched, reswitch.ops);
    const v1Second = second.tracks.find(t => t.id === "v1")!.clips as MediaClip[];
    expect(v1Second.some(c => c.mediaId === "cam_wide" && Math.abs(c.timelineIn - 14) < 1e-3 && Math.abs(clipEnd(c) - 20) < 1e-3 && Math.abs(c.sourceIn - 17) < 1e-3)).toBe(true);
    expect(doubledSound(second, media)).toEqual([]);
  });

  it("detaches audio and snapshots reference tracks when switching a manually-stacked timeline with live V1 audio", () => {
    const tl = emptyTimeline("prj_1");
    tl.tracks[0]!.clips = [makeMediaClip("cam_wide", 0, 30, 0, { id: "c_w", volume: 1 })];
    tl.tracks.splice(1, 0, { ...makeTrack("video", "Host", "v2"), clips: [makeMediaClip("cam_host", 2, 32, 0, { id: "c_h", volume: 0 })] });

    const { ops, report } = switchCameraOps(tl, media, 30, [{ from: 10, to: 20, mediaId: "cam_host" }]);
    const next = applyOps(tl, ops);

    expect(report.detachedAudio).toEqual(["c_w"]);
    expect(report.hiddenAngleTracks).toEqual(["v2"]);
    // Audio from cam_wide moved onto v1_dialogue and plays continuously 0..30 with zero doubled sound!
    const audioTrack = next.tracks.find(t => t.kind === "audio" && t.clips.length > 0)!;
    expect(audioTrack.clips[0]).toMatchObject({ mediaId: "cam_wide", timelineIn: 0, sourceIn: 0, sourceOut: 30, volume: 1 });
    expect(doubledSound(next, media)).toEqual([]);
    // v1 switched to cam_host during [10..20] with exact synced source [12..22].
    const v1 = next.tracks.find(t => t.id === "v1")!.clips as MediaClip[];
    expect(v1.map(c => [c.mediaId, c.timelineIn, clipEnd(c), c.sourceIn, c.sourceOut])).toEqual([
      ["cam_wide", 0, 10, 0, 10],
      ["cam_host", 10, 20, 12, 22],
      ["cam_wide", 20, 30, 20, 30],
    ]);
  });

  it("leaves unrelated footage and its sound on a mixed angle track", () => {
    const tl = emptyTimeline("mixed");
    tl.tracks[0]!.clips = [makeMediaClip("cam_wide", 0, 20, 0, { volume: 0 })];
    const overlay = makeMediaClip("cam_guest", 2, 6, 12);
    tl.tracks.push({ ...makeTrack("video", "Overlay", "v2"), clips: [makeMediaClip("cam_host", 0, 5, 0), overlay] });
    const switched = applyOps(tl, switchCameraOps(tl, media, 30, [{ from: 1, to: 3, mediaId: "cam_host" }]).ops);
    expect(switched.tracks.find(t => t.id === "v2")).toMatchObject({ hidden: false, muted: false, clips: [overlay] });
    expect(switched.tracks.filter(t => t.kind === "audio").flatMap(t => t.clips)).toMatchObject([{ mediaId: "cam_host" }]);
    expect(switchCameraOps(switched, media, 30, [{ from: 3, to: 5, mediaId: "cam_host" }]).ops.length).toBeGreaterThan(0);
  });

  it("refuses switches where the chosen camera has no footage covering the interval", () => {
    const built = buildMulticamTimeline(
      "prj_1",
      [
        { mediaId: "cam_wide", duration: 60, offset: 0 },
        { mediaId: "cam_host", duration: 40, offset: 10 }, // only covers timeline 10..50
      ],
      [{ mediaId: "mic_host", duration: 60, offset: 0 }],
    );
    expect(() => switchCameraOps(built.timeline, media, 30, [{ from: 5, to: 15, mediaId: "cam_host" }]))
      .toThrow(/no synced footage for 5\.00–10\.00 s/);
  });

  it("coalesces seamless pieces when switching back to an adjacent camera", () => {
    const built = buildMulticamTimeline(
      "prj_1",
      [
        { mediaId: "cam_wide", duration: 30, offset: 0 },
        { mediaId: "cam_host", duration: 30, offset: 0 },
      ],
      [{ mediaId: "mic_host", duration: 30, offset: 0 }],
    );
    const s1 = applyOps(built.timeline, switchCameraOps(built.timeline, media, 30, [{ from: 10, to: 20, mediaId: "cam_host" }]).ops);
    const s2 = applyOps(s1, switchCameraOps(s1, media, 30, [{ from: 10, to: 20, mediaId: "cam_wide" }]).ops);
    const v1 = s2.tracks.find(t => t.id === "v1")!.clips as MediaClip[];
    expect(v1).toHaveLength(1);
    expect(v1[0]).toMatchObject({ mediaId: "cam_wide", timelineIn: 0, sourceIn: 0, sourceOut: 30 });
  });

  const twoCameras = () => buildMulticamTimeline(
    "prj_1",
    [
      { mediaId: "cam_wide", duration: 30, offset: 0 },
      { mediaId: "cam_host", duration: 30, offset: 0 },
    ],
    [{ mediaId: "mic_host", duration: 30, offset: 0 }],
  ).timeline;
  const program = (tl: ReturnType<typeof twoCameras>) => tl.tracks.find(t => t.id === "v1")!.clips as MediaClip[];

  it("keeps adjacent 360° pans that restart at the second camera piece", () => {
    const built = twoCameras();
    const host = built.tracks.flatMap(t => t.clips).find(c => c.kind === "media" && c.mediaId === "cam_host")!;
    const pose = { yaw: 0, pitch: 0, roll: 0, fov: 80 };
    const sphericalCamera = { ...pose, keyframes: [
      { ...pose, time: 0, ease: "linear" }, { ...pose, yaw: 90, time: 15, ease: "linear" },
    ] };
    const split = applyOps(built, [
      { op: "splitClip", clipId: host.id, at: 15, newClipId: "second" },
      { op: "updateClip", clipId: host.id, patch: { sphericalCamera } },
      { op: "updateClip", clipId: "second", patch: { sphericalCamera } },
    ]);
    const switched = applyOps(split, switchCameraOps(split, media, 30, [{ from: 0, to: 30, mediaId: "cam_host" }]).ops);
    expect(program(switched)).toMatchObject([{ timelineIn: 0, sphericalCamera }, { timelineIn: 15, sphericalCamera }]);
  });

  it("leaves Program clips a switch elsewhere didn't touch as they are, a freeze frame among them", () => {
    const built = twoCameras();
    const whole = program(built)[0]!.id;
    // The wide shot split at 4 s, a freeze frame from 8 s to 10 s, and the rest: all one camera, each where the last ends.
    const split = applyOps(built, [
      { op: "splitClip", clipId: whole, at: 4, newClipId: "second" },
      { op: "splitClip", clipId: "second", at: 8, newClipId: "freeze" },
      { op: "splitClip", clipId: "freeze", at: 10, newClipId: "rest" },
      { op: "updateClip", clipId: "freeze", patch: { freezeFrame: true } },
    ]);
    const { ops } = switchCameraOps(split, media, 30, [{ from: 20, to: 25, mediaId: "cam_host" }]);
    expect(ops.filter(op => "clipId" in op && [whole, "second", "freeze"].includes(op.clipId))).toEqual([]);
    const v1 = program(applyOps(split, ops));
    expect(v1.slice(0, 3)).toEqual(program(split).slice(0, 3));
    expect(v1.map(c => [c.mediaId, c.timelineIn, clipEnd(c), c.sourceIn, !!c.freezeFrame])).toEqual([
      ["cam_wide", 0, 4, 0, false],
      ["cam_wide", 4, 8, 4, false],
      ["cam_wide", 8, 10, 8, true],
      ["cam_wide", 10, 20, 10, false],
      ["cam_host", 20, 25, 20, false],
      ["cam_wide", 25, 30, 25, false],
    ]);
  });

  it("joins a piece switched back only to a neighbour that plays the same way", () => {
    const built = twoCameras();
    const s1 = applyOps(built, switchCameraOps(built, media, 30, [{ from: 10, to: 20, mediaId: "cam_host" }]).ops);
    const last = program(s1)[2]!.id;
    // The wide shot after the switch is see-through, backward, held, masked, blended or ramped: not the footage before it carried on.
    const looks: Record<string, unknown>[] = [
      { opacity: 0.5 },
      { reverse: true },
      { freezeFrame: true },
      { blendMode: "screen" },
      { mask: { shape: "circle", radius: 0.5 } },
      { speedKeyframes: [{ time: 0, speed: 1 }, { time: 10, speed: 1 }] },
    ];
    for (const patch of looks) {
      const tl = applyOps(s1, [{ op: "updateClip", clipId: last, patch }]);
      const after = program(tl)[2]!;
      const s2 = applyOps(tl, switchCameraOps(tl, media, 30, [{ from: 10, to: 20, mediaId: "cam_wide" }]).ops);
      const v1 = program(s2);
      // The piece switched back joins the plain wide shot before it, and the other stays its own clip, as it was.
      expect(v1.map(c => [c.mediaId, c.timelineIn, clipEnd(c), c.sourceIn, c.sourceOut]), JSON.stringify(patch)).toEqual([
        ["cam_wide", 0, 20, 0, 20],
        ["cam_wide", 20, 30, 20, 30],
      ]);
      expect(v1[1], JSON.stringify(patch)).toEqual(after);
    }
  });

  const onTrack = (tl: ReturnType<typeof twoCameras>, trackId: string) => tl.tracks.find(t => t.id === trackId)!.clips[0] as MediaClip;
  const switchTo = (tl: ReturnType<typeof twoCameras>, mediaId: string, from: number, to: number) =>
    applyOps(tl, switchCameraOps(tl, media, 30, [{ from, to, mediaId }]).ops);
  const graded = (saturation: number) => [{ type: "color", params: { saturation }, enabled: true }];
  const placed = (transform: Partial<NonNullable<MediaClip["transform"]>>) =>
    ({ x: 0, y: 0, scale: 1, rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0, ...transform });

  it("keeps each camera's own color and framing, and is one clip again once switched back", () => {
    const built = twoCameras();
    const wide = { effects: graded(0.4), transform: placed({ scale: 1.2, x: 0.05, cropLeft: 0.02 }) };
    const host = { effects: graded(1.3), transform: placed({ rotation: 180 }), keyframes: [{ time: 12, transform: { scale: 1 }, ease: "linear" as const }, { time: 18, transform: { scale: 1.1 }, ease: "linear" as const }] };
    const tl = applyOps(built, [
      { op: "updateClip", clipId: onTrack(built, "v1").id, patch: wide },
      { op: "updateClip", clipId: onTrack(built, "mc_1").id, patch: wide },
      { op: "updateClip", clipId: onTrack(built, "mc_2").id, patch: host },
    ]);
    const away = switchTo(tl, "cam_host", 10, 20);
    // The slow push-in from 12 s to 18 s is timed from the piece's own start.
    expect(program(away)[1]).toMatchObject({ mediaId: "cam_host", timelineIn: 10, sourceIn: 10, sourceOut: 20, volume: 0, effects: host.effects,
      transform: host.transform, keyframes: [{ time: 2, transform: { scale: 1 } }, { time: 8, transform: { scale: 1.1 } }] });
    expect(program(switchTo(away, "cam_wide", 10, 20))).toEqual(program(tl));
  });

  it("shows a camera laid over the picture full frame, and keeps its color", () => {
    const over: Array<Partial<MediaClip>> = [
      { transform: placed({ scale: 0.25, x: 0.35, y: 0.35 }) },
      { transform: placed({ cropLeft: 0.5, x: 0.25 }) },
      { keyframes: [{ time: 0, transform: { scale: 1 }, ease: "linear" }, { time: 3, transform: { scale: 0.3, x: 0.3 }, ease: "linear" }] },
      { mask: { shape: "linear", progress: 0.5, angle: 0, feather: 0, invert: false } as MediaClip["mask"] },
      { opacity: 0, blendMode: "screen" },
    ];
    for (const patch of over) {
      const tl = emptyTimeline("prj_1");
      tl.tracks[0]!.clips = [makeMediaClip("cam_wide", 0, 30, 0, { volume: 0 })];
      tl.tracks.splice(1, 0, { ...makeTrack("video", "Host", "v2"), clips: [makeMediaClip("cam_host", 0, 30, 0, { volume: 0, effects: graded(1.3), ...patch })] });
      const once = switchTo(tl, "cam_host", 5, 10);
      // Its layer is hidden now and still holds the inset: a second switch reads that.
      const twice = switchTo(once, "cam_host", 15, 20);
      for (const piece of program(twice).filter(c => c.mediaId === "cam_host")) {
        expect(piece, JSON.stringify(patch)).toMatchObject({ opacity: 1, effects: graded(1.3) });
        for (const key of ["transform", "keyframes", "mask", "blendMode"]) expect(piece, JSON.stringify(patch)).not.toHaveProperty(key);
      }
      expect(program(twice).filter(c => c.mediaId === "cam_host")).toHaveLength(2);
      expect(onTrack(twice, "v2")).toMatchObject(patch);
    }
  });

  it("tells a camera framed for the whole of the video from one framed for a part of it", () => {
    const built = twoCameras();
    const wide = { width: 1920, height: 1080 }, tall = { width: 1080, height: 1920 };
    const third = { cropLeft: 1 / 3, cropRight: 1 / 3 };
    const framings: Array<[typeof wide, Parameters<typeof placed>[0], boolean | Parameters<typeof placed>[0]]> = [
      [wide, { cropTop: 0.12, cropBottom: 0.12 }, true],
      [wide, { scale: 0.85, cornerRadius: 0.05 }, false],
      // The middle one of three side by side isn't moved. Zoomed until it fills the video, the same crop is a close-up.
      [wide, third, false],
      [wide, { ...third, scale: 3 }, true],
      [wide, { cropLeft: 0.25, cropRight: 0.25 }, false],
      [wide, { cropLeft: 0.22, cropRight: 0.22 }, true],
      // Filmed on its side and turned upright: whole, filling the video, or in a corner, where only the turn suits it alone.
      [wide, { rotation: 90, scale: 0.5625 }, true],
      [wide, { rotation: -90, scale: 1.7778, y: 0.9 }, true],
      [wide, { rotation: 90, scale: 0.2, x: 0.35, y: 0.3 }, { rotation: 90, scale: 0.5625 }],
      [tall, { rotation: 270, scale: 0.5, y: -0.25 }, { rotation: 270, scale: 1.7778 }],
      [wide, { rotation: 180, scale: 0.3, y: 0.3 }, { rotation: 180 }],
      // In a vertical video: cropped to its shape, zoomed until it fills it and panned, or in the half below another camera.
      [tall, { cropLeft: 0.342, cropRight: 0.342, scale: 1.003 }, true],
      [tall, { scale: 3.2, x: 0.9 }, true],
      [tall, { scale: 1.6, y: 0.25 }, false],
      [tall, { cropLeft: 0.2, cropRight: 0.2, y: 0.25 }, false],
    ];
    for (const [canvas, framing, kept] of framings) {
      const transform = placed(framing);
      const tl = applyOps(built, [{ op: "updateClip", clipId: onTrack(built, "mc_2").id, patch: { transform } }]);
      const { ops } = switchCameraOps(tl, media.map(m => ({ ...m, ...wide })), 30, [{ from: 10, to: 20, mediaId: "cam_host" }], { canvas });
      const shown = program(applyOps(tl, ops))[1]!.transform;
      const expected = kept === true ? transform : kept ? placed(kept) : undefined;
      expect(shown && { ...shown, scale: Number(shown.scale.toFixed(4)) }, JSON.stringify(framing)).toEqual(expected);
    }
  });

  /** The video after some switches, and what they say they left off, with the start of each clip in place of its id. */
  const leftOff = (tl: ReturnType<typeof twoCameras>, ...switches: Array<[string, number, number]>) => {
    const { ops, report } = switchCameraOps(tl, media, 30, switches.map(([mediaId, from, to]) => ({ mediaId, from, to })));
    const next = applyOps(tl, ops);
    const placedAt = ({ clipIds, ...row }: { clipIds: string[] }) => ({ ...row, at: clipIds.map(id => program(next).find(c => c.id === id)!.timelineIn) });
    return { next, has: ["framingLeftOff", "colorLeftOff"].filter(key => key in report), framing: report.framingLeftOff?.map(placedAt), color: report.colorLeftOff?.map(placedAt) };
  };

  it("names the framing a camera was shown without", () => {
    const built = twoCameras();
    expect(leftOff(built, ["cam_host", 10, 20]).has).toEqual([]);
    // In the camera's two clips on its angle, a corner picture, and a zoom that moves into a corner from 18 s to 22 s.
    const cut = applyOps(built, [{ op: "splitClip", clipId: onTrack(built, "mc_2").id, at: 15, newClipId: "later" }]);
    const corner = { scale: 0.25, x: 0.35, y: 0.35, cornerRadius: 0.05 }, zoom = { scale: 1.2 }, small = { scale: 0.3, x: 0.3 };
    const move = (from: number, to: number) => [{ time: from, transform: zoom, ease: "linear" as const }, { time: to, transform: small, ease: "linear" as const }];
    const inset = applyOps(cut, [{ op: "updateClip", clipId: onTrack(cut, "mc_2").id, patch: { transform: placed(corner) } },
      { op: "updateClip", clipId: "later", patch: { transform: placed(zoom), keyframes: move(3, 7) } }]);
    expect(leftOff(inset, ["cam_host", 2, 4], ["cam_host", 8, 10]).framing).toEqual([{ mediaId: "cam_host", framing: { transform: corner }, at: [2, 8] }]);
    // Timed from the new clip's own start, so it can go on as it is. Before the move or after it, one pose is all there is.
    expect(leftOff(inset, ["cam_host", 20, 25]).framing).toEqual([{ mediaId: "cam_host", framing: { transform: zoom, keyframes: move(-2, 2) }, at: [20] }]);
    expect(leftOff(inset, ["cam_host", 19, 20], ["cam_host", 20, 25]).framing).toEqual([{ mediaId: "cam_host", framing: { transform: zoom, keyframes: move(-1, 3) }, at: [19] }]);
    expect(leftOff(inset, ["cam_host", 23, 24], ["cam_host", 26, 28]).framing).toEqual([{ mediaId: "cam_host", framing: { transform: small }, at: [23, 26] }]);
    const before = leftOff(inset, ["cam_host", 15, 17]);
    expect(before.has).toEqual([]);
    expect(program(before.next)[1]).toMatchObject({ mediaId: "cam_host", transform: placed(zoom) });
    // A corner its keyframes never go to isn't seen.
    const push = applyOps(cut, [{ op: "updateClip", clipId: "later", patch: { transform: placed(small), keyframes: [{ time: 3, transform: { scale: 1, x: 0 } }, { time: 7, transform: { scale: 1.2, x: 0 } }] } }]);
    expect(leftOff(push, ["cam_host", 16, 25]).has).toEqual([]);
    // Grown from the corner to fill the video from 17 s to 22 s, then small until it jumps back at 27 s: only the stretch shown counts.
    const key = (time: number, transform: object, ease = "linear") => ({ time, transform, ease });
    const keyframes = [key(1, small), key(2, zoom), key(7, zoom), key(8, small), key(10, small, "hold"), key(12, zoom)] as NonNullable<MediaClip["keyframes"]>;
    const grown = applyOps(cut, [{ op: "updateClip", clipId: "later", patch: { transform: placed(zoom), keyframes } }]);
    const large = leftOff(grown, ["cam_host", 18, 21]);
    expect(large.has).toEqual([]);
    expect(program(large.next)[1]).toMatchObject({ mediaId: "cam_host", transform: placed(zoom), keyframes: keyframes.map(k => ({ ...k, time: k.time - 3 })) });
    expect(leftOff(grown, ["cam_host", 23.5, 24.5], ["cam_host", 26, 27]).framing).toEqual([{ mediaId: "cam_host", framing: { transform: small }, at: [23.5, 26] }]);
    expect(leftOff(grown, ["cam_host", 21, 23]).framing).toEqual([{ mediaId: "cam_host", framing: { transform: zoom, keyframes: [key(-4, zoom), key(1, zoom), key(2, small)] }, at: [21] }]);
    // Filmed on its side, with the turn on its keyframes: still upright once its corner is left off.
    const upright = applyOps(cut, [{ op: "updateClip", clipId: "later", patch: { keyframes: [key(1, { ...small, rotation: 90 }), key(9, { ...corner, rotation: 90 })] as typeof keyframes } }]);
    expect(program(leftOff(upright, ["cam_host", 17, 22]).next)[1]).toMatchObject({ mediaId: "cam_host", transform: placed({ rotation: 90, scale: 0.5625 }) });
  });

  it("names the color a camera has on Program and not on its angle", () => {
    const built = twoCameras();
    const look = [{ type: "color", params: { saturation: 0.4 } }];
    const main = applyOps(built, [{ op: "updateClip", clipId: onTrack(built, "v1").id, patch: { effects: [...graded(0.4), { type: "blur", params: { sigma: 4 }, enabled: true }] } }]);
    const away = leftOff(main, ["cam_host", 10, 20]);
    expect(away.has).toEqual([]);
    // Switched back, the wide shot comes from its angle, which was never graded.
    expect(leftOff(away.next, ["cam_wide", 12, 14], ["cam_wide", 16, 18])).toMatchObject({ has: ["colorLeftOff"], color: [{ mediaId: "cam_wide", effects: look, at: [12, 16] }] });
    // Asked for again over its own clip, or graded another way on its angle.
    expect(leftOff(main, ["cam_wide", 5, 30]).color).toEqual([{ mediaId: "cam_wide", effects: look, at: [5] }]);
    const other = applyOps(away.next, [{ op: "updateClip", clipId: onTrack(built, "mc_1").id, patch: { effects: graded(1.2) } }]);
    expect(leftOff(other, ["cam_wide", 12, 14]).color).toEqual([{ mediaId: "cam_wide", effects: look, at: [12] }]);
    // The same on both, or turned off on the main track: nothing is missing.
    for (const effects of [graded(0.4), [{ ...graded(0.4)[0]!, enabled: false }]]) {
      const same = applyOps(away.next, [...program(away.next).filter(c => c.mediaId === "cam_wide").map(c => c.id), onTrack(built, "mc_1").id]
        .map(clipId => ({ op: "updateClip" as const, clipId, patch: { effects } })));
      expect(leftOff(same, ["cam_wide", 12, 14]).has).toEqual([]);
    }
  });

  it("shows the moment an angle plays when it runs backward, is held or is ramped", () => {
    const built = twoCameras();
    for (const patch of [{ reverse: true }, { freezeFrame: true }, { speedKeyframes: [{ time: 0, speed: 1 }, { time: 10, speed: 1 }, { time: 14, speed: 0.5 }] }]) {
      const tl = applyOps(built, [{ op: "updateClip", clipId: onTrack(built, "mc_2").id, patch }]);
      const pieces = program(switchTo(tl, "cam_host", 8, 16));
      expect(pieces.map(c => [c.mediaId, c.timelineIn]), JSON.stringify(patch)).toEqual([["cam_wide", 0], ["cam_host", 8], ["cam_wide", 16]]);
      expect(clipEnd(pieces[1]!), JSON.stringify(patch)).toBeCloseTo(16, 6);
      for (const t of [8, 11, 13, 15.9]) expect(sourceAt(pieces[1]!, t), `${JSON.stringify(patch)} at ${t}`).toBeCloseTo(sourceAt(onTrack(tl, "mc_2"), t), 6);
    }
  });

  it("leaves a fade at the start or end of the video there, on the camera now shown", () => {
    const built = twoCameras();
    const tl = applyOps(built, [{ op: "updateClip", clipId: onTrack(built, "v1").id, patch: { videoFadeIn: 1, videoFadeOut: 2 } }]);
    const fades = (t: typeof tl) => program(t).map(c => [c.mediaId, c.videoFadeIn, c.videoFadeOut]);
    const ending = switchTo(tl, "cam_host", 24, 30);
    expect(fades(ending)).toEqual([["cam_wide", 1, 0], ["cam_host", 0, 2]]);
    expect(fades(switchTo(ending, "cam_host", 0, 6))).toEqual([["cam_host", 1, 0], ["cam_wide", 0, 0], ["cam_host", 0, 2]]);
    expect(fades(switchTo(tl, "cam_host", 0, 30))).toEqual([["cam_host", 1, 2]]);
    expect(fades(switchTo(tl, "cam_host", 10, 20))).toEqual([["cam_wide", 1, 0], ["cam_host", 0, 0], ["cam_wide", 0, 2]]);
    // A moment of the wide shot left at either end still has it.
    expect(fades(switchTo(tl, "cam_host", 4 / 30, 896 / 30))).toEqual([["cam_wide", 1, 0], ["cam_host", 0, 0], ["cam_wide", 0, 2]]);
    // No longer than the shot it is on, and back on the wide shot once that is switched back.
    expect(fades(switchTo(tl, "cam_host", 29, 30))).toEqual([["cam_wide", 1, 0], ["cam_host", 0, 1]]);
    expect(program(switchTo(ending, "cam_wide", 24, 30))).toEqual(program(tl));
  });

  it("puts a switch a few frames from a cut on the cut, so no flash of the old camera is left between them", () => {
    const synced = buildMulticamTimeline("prj_1", ["cam_wide", "cam_host", "cam_guest"].map(mediaId => ({ mediaId, duration: 60, offset: 0 }))).timeline;
    const paused = applyOps(synced, [{ op: "rippleDelete", start: 20, end: 23 }]), end = timelineDuration(paused);
    const to = (mediaId: string, from: number, until: number) => ({ from, to: until, mediaId });
    const run = (tl: typeof paused, ...switches: ReturnType<typeof to>[]) => {
      const { ops, report } = switchCameraOps(tl, media, 30, switches);
      return { snapped: report.snapped, shown: program(applyOps(tl, ops)).map(c => [c.mediaId, Number(c.timelineIn.toFixed(3)), Number(clipEnd(c).toFixed(3))]) };
    };
    // Two frames after the cut, as a turn's first word is once the pause before it is tightened.
    expect(run(paused, to("cam_host", 20.0667, 30))).toEqual({
      shown: [["cam_wide", 0, 20], ["cam_host", 20, 30], ["cam_wide", 30, end]], snapped: [{ index: 0, side: "from", asked: 20.067, placed: 20 }],
    });
    expect(run(paused, to("cam_host", 10, 19.92))).toEqual({
      shown: [["cam_wide", 0, 10], ["cam_host", 10, 20], ["cam_wide", 20, end]], snapped: [{ index: 0, side: "to", asked: 19.92, placed: 20 }],
    });
    // Where two switches meet they still do.
    expect(run(paused, to("cam_host", 10, 20.0667), to("cam_guest", 20.0667, 30)).shown).toEqual(
      [["cam_wide", 0, 10], ["cam_host", 10, 20], ["cam_guest", 20, 30], ["cam_wide", 30, end]]);
    // A switch made earlier is a cut too, and so are the start and end of the video.
    const switched = applyOps(synced, switchCameraOps(synced, media, 30, [to("cam_host", 20, 40)]).ops);
    expect(run(switched, to("cam_guest", 20.1, 30)).shown).toEqual([["cam_wide", 0, 20], ["cam_guest", 20, 30], ["cam_host", 30, 40], ["cam_wide", 40, 60]]);
    expect(run(synced, to("cam_host", 0.05, 59.92)).shown).toEqual([["cam_host", 0, 60]]);
  });

  it("leaves a switch where it was asked four frames from a cut, at a split that shows no change, and when it lasts only a few frames itself", () => {
    const synced = buildMulticamTimeline("prj_1", ["cam_wide", "cam_host"].map(mediaId => ({ mediaId, duration: 60, offset: 0 }))).timeline, frames = (n: number) => n / 30;
    const paused = applyOps(synced, [{ op: "rippleDelete", start: 20, end: 23 }]);
    const split = applyOps(synced, [{ op: "splitClip", clipId: onTrack(synced, "v1").id, at: 20, newClipId: "after_split" }]);
    for (const [where, tl, from, to] of [
      ["four frames after the cut", paused, frames(604), 30], ["four frames before it", paused, 10, frames(596)],
      ["two frames after a split", split, frames(602), 30],
      ["three frames across the cut", paused, frames(599), frames(602)], ["three frames after it", paused, frames(601), frames(604)],
    ] as const) {
      const { ops, report } = switchCameraOps(tl, media, 30, [{ from, to, mediaId: "cam_host" }]);
      const host = program(applyOps(tl, ops)).filter(c => c.mediaId === "cam_host");
      expect(host[0]!.timelineIn, where).toBeCloseTo(from, 6);
      expect(clipEnd(host.at(-1)!), where).toBeCloseTo(to, 6);
      expect(report.snapped, where).toEqual([]);
    }
  });

  describe("a few frames from a change", () => {
    const synced = buildMulticamTimeline("prj_1", ["cam_wide", "cam_host", "cam_guest"].map(mediaId => ({ mediaId, duration: 60, offset: 0 }))).timeline;
    const to = (mediaId: string, from: number, until: number) => ({ from, to: until, mediaId });
    const shown = (tl: typeof synced, switches: ReturnType<typeof to>[], within?: Array<{ start: number; end: number }>) =>
      program(applyOps(tl, switchCameraOps(tl, media, 30, switches, { within }).ops)).map(c => [c.mediaId, Number(c.timelineIn.toFixed(3)), Number(clipEnd(c).toFixed(3))]);
    const switched = applyOps(synced, switchCameraOps(synced, media, 30, [to("cam_host", 25, 35)]).ops);
    const paused = applyOps(synced, [{ op: "rippleDelete", start: 20, end: 23 }]), end = timelineDuration(paused);

    it("moves a switch that is already there by a frame or two, as no flash is left on either side of it", () => {
      expect(shown(switched, [to("cam_wide", 20, 25.0667)])).toEqual([["cam_wide", 0, 25.067], ["cam_host", 25.067, 35], ["cam_wide", 35, 60]]);
      expect(shown(switched, [to("cam_host", 24.9333, 35)])).toEqual([["cam_wide", 0, 24.933], ["cam_host", 24.933, 35], ["cam_wide", 35, 60]]);
      expect(shown(switched, [to("cam_host", 25, 35.1)])).toEqual([["cam_wide", 0, 25], ["cam_host", 25, 35.1], ["cam_wide", 35.1, 60]]);
      expect(shown(switched, [to("cam_guest", 24.9333, 30)])).toEqual([["cam_wide", 0, 24.933], ["cam_guest", 24.933, 30], ["cam_host", 30, 35], ["cam_wide", 35, 60]]);
      // Two that meet beside it meet where they were asked to.
      expect(shown(switched, [to("cam_guest", 20, 25.0667), to("cam_wide", 25.0667, 30)])).toEqual(
        [["cam_wide", 0, 20], ["cam_guest", 20, 25.067], ["cam_wide", 25.067, 30], ["cam_host", 30, 35], ["cam_wide", 35, 60]]);
      // Two frames of the host would flash here.
      expect(shown(switched, [to("cam_guest", 25.0667, 35)])).toEqual([["cam_wide", 0, 25], ["cam_guest", 25, 35], ["cam_wide", 35, 60]]);
    });

    it("never moves an edge past the switch beside it", () => {
      expect(shown(switched, [to("cam_guest", 20, 24.9333), to("cam_guest", 24.9667, 30)])).toEqual([["cam_wide", 0, 20], ["cam_guest", 20, 30], ["cam_host", 30, 35], ["cam_wide", 35, 60]]);
    });

    it("puts no edge on a cut outside the stretches the request may change", () => {
      const host = [to("cam_host", 20.067, 30)];
      expect(shown(paused, host, [{ start: 20.067, end: 30 }])).toEqual([["cam_wide", 0, 20], ["cam_wide", 20, 20.067], ["cam_host", 20.067, 30], ["cam_wide", 30, end]]);
      expect(shown(paused, [to("cam_host", 10, 19.933)], [{ start: 10, end: 19.933 }])).toEqual([["cam_wide", 0, 10], ["cam_host", 10, 19.933], ["cam_wide", 19.933, 20], ["cam_wide", 20, end]]);
      // Nor between two of them, where the same words play twice in a row.
      expect(shown(paused, [to("cam_host", 10, 19.967), to("cam_host", 20, 30)], [{ start: 10, end: 19.967 }, { start: 20, end: 30 }]).slice(1, 4)).toEqual(
        [["cam_host", 10, 19.967], ["cam_wide", 19.967, 20], ["cam_host", 20, 30]]);
      // One marked on the cut itself, to the millisecond, still leaves no flash.
      for (const within of [undefined, [{ start: 20, end: 30 }], [{ start: 20.0003, end: 30 }], [{ start: 0, end }]])
        expect(shown(paused, host, within)).toEqual([["cam_wide", 0, 20], ["cam_host", 20, 30], ["cam_wide", 30, end]]);
    });

    it("keeps to a stretch that starts or ends between two frames, as words do", () => {
      expect(shown(synced, [to("cam_host", 20.01, 30.02)], [{ start: 20.0137, end: 30.0211 }])).toEqual([["cam_wide", 0, 20.033], ["cam_host", 20.033, 30], ["cam_wide", 30, 60]]);
      // A cut between two frames, a third of one outside the mark.
      const between = applyOps(synced, [{ op: "rippleDelete", start: 19.99, end: 23 }]);
      expect(shown(between, [to("cam_host", 20, 30)], [{ start: 20, end: 30 }]).slice(0, 3)).toEqual([["cam_wide", 0, 19.99], ["cam_wide", 19.99, 20], ["cam_host", 20, 30]]);
      expect(shown(between, [to("cam_host", 20, 30)])[1]).toEqual(["cam_host", 19.99, 30]);
      expect(shown(between, [to("cam_host", 20, 30)], [{ start: 19.99, end: 30 }])[1]).toEqual(["cam_host", 19.99, 30]);
    });
  });

  it("leaves no frame without a picture where a camera starts late, stops early or steps by part of a frame", () => {
    /** Wide covers 0-40 s. Host's footage starts `late`, or plays as the parts of a stepped sync. */
    const cameras = (late: number, seconds: number, segments?: Array<{ sourceIn: number; sourceOut: number; offset: number }>) => buildMulticamTimeline("prj_1", [
      { mediaId: "cam_wide", duration: 40, offset: 0 },
      { mediaId: "cam_host", duration: seconds, ...(segments ? { segments } : { offset: late }) },
    ]).timeline;
    const shown = (tl: ReturnType<typeof twoCameras>) => program(tl).map(c => [c.mediaId, Number(c.timelineIn.toFixed(3)), Number(clipEnd(c).toFixed(3))]);
    const cut = (tl: ReturnType<typeof twoCameras>) => applyOps(tl, [{ op: "splitClip", clipId: onTrack(tl, "v1").id, at: 10, newClipId: "after_cut" }]);
    const host = (from: number, to: number) => ({ from, to, mediaId: "cam_host" });
    const synced = (tl: ReturnType<typeof twoCameras>) => tl.tracks.find(t => t.id === "mc_2")!.clips as MediaClip[];
    const recorded = (tl: ReturnType<typeof twoCameras>) => media.map(m => m.id === "cam_host" ? { ...m, duration: Math.max(...synced(tl).map(c => c.sourceOut)) } : m);
    const cases: Array<[string, ReturnType<typeof twoCameras>, Array<{ from: number; to: number; mediaId: string }>, unknown[], unknown[]?]> = [
      ["at the start of the video", cameras(0.02, 39), [host(0, 8)], [["cam_host", 0, 8], ["cam_wide", 8, 40]]],
      ["mid-video, where the wide shot plays on until it starts", cameras(10.02, 20), [host(10, 18)], [["cam_wide", 0, 10.02], ["cam_host", 10.02, 18], ["cam_wide", 18, 40]],
        [{ index: 0, side: "from", asked: 10, placed: 10.02 }]],
      ["mid-video, where the wide shot comes back once it stops", cameras(0, 29.98), [host(20, 30)], [["cam_wide", 0, 20], ["cam_host", 20, 29.98], ["cam_wide", 29.98, 40]],
        [{ index: 0, side: "to", asked: 30, placed: 29.98 }]],
      ["at a cut that was there", cut(cameras(10.02, 20)), [host(10, 18)], [["cam_wide", 0, 10], ["cam_host", 10, 18], ["cam_wide", 18, 40]]],
      ["before a cut that was there", cut(cameras(0, 9.98)), [host(5, 10)], [["cam_wide", 0, 5], ["cam_host", 5, 10], ["cam_wide", 10, 40]]],
      ["where another switch ends", cameras(10.02, 20), [{ from: 5, to: 10, mediaId: "cam_wide" }, host(10, 18)], [["cam_wide", 0, 10], ["cam_host", 10, 18], ["cam_wide", 18, 40]]],
      ["where another switch begins", cameras(0, 9.98), [host(5, 10), { from: 10, to: 15, mediaId: "cam_wide" }], [["cam_wide", 0, 5], ["cam_host", 5, 10], ["cam_wide", 10, 40]]],
      ["at both ends, one of them a cut", cut(cameras(10.02, 7.96)), [host(10, 18)], [["cam_wide", 0, 10], ["cam_host", 10, 17.96], ["cam_wide", 17.96, 40]],
        [{ index: 0, side: "to", asked: 18, placed: 17.96 }]],
      ["at the end of the video", cameras(0.01, 39.98), [host(30, 40)], [["cam_wide", 0, 30], ["cam_host", 30, 40]]],
      ["between its synced parts", cameras(0, 40, [{ sourceIn: 0, sourceOut: 20, offset: 0 }, { sourceIn: 20, sourceOut: 40, offset: 0.032 }]), [host(10, 30)],
        [["cam_wide", 0, 10], ["cam_host", 10, 20.032], ["cam_host", 20.032, 30], ["cam_wide", 30, 40]]],
    ];
    for (const [where, tl, switches, expected, snapped = []] of cases) {
      const { ops, report } = switchCameraOps(tl, recorded(tl), 30, switches);
      const next = applyOps(tl, ops);
      expect(shown(next), where).toEqual(expected);
      expect(report.snapped, where).toEqual(snapped);
      // At its own speed, inside its recording, and never a frame from where the camera's sync has it.
      for (const piece of program(next).filter(c => c.mediaId === "cam_host")) {
        const middle = (piece.timelineIn + clipEnd(piece)) / 2;
        const angle = synced(tl).find(c => c.timelineIn <= middle && clipEnd(c) > middle)!;
        expect(piece.speed, where).toBe(1);
        expect(piece.sourceIn, where).toBeGreaterThanOrEqual(0);
        expect(piece.sourceOut, where).toBeLessThanOrEqual(recorded(tl).find(m => m.id === "cam_host")!.duration!);
        expect(Math.abs(sourceAt(piece, middle) - sourceAt(angle, middle)), where).toBeLessThan(1 / 30);
      }
    }
    // Asked for again, the same switch changes nothing: where the camera starts or stops, the join is already there.
    for (const [where, fps, tl, sw] of [["late", 30, cameras(10.02, 20), host(10, 18)], ["late at 24 fps", 24, cameras(10.03, 20), host(10, 18)], ["early", 30, cameras(0, 29.98), host(20, 30)]] as const) {
      const once = switchCameraOps(tl, recorded(tl), fps, [sw]), first = applyOps(tl, once.ops);
      const again = switchCameraOps(first, recorded(tl), fps, [sw]);
      const plain = (t: typeof first) => program(t).map(c => ({ ...c, id: "" }));
      expect(once.report.snapped, where).toHaveLength(1);
      expect(again.report.snapped, where).toEqual(once.report.snapped);
      expect(plain(applyOps(first, again.ops)), where).toEqual(plain(first));
    }
    // More than a frame short is still refused, and so is a single frame it has nothing for.
    expect(() => switchCameraOps(cameras(0.05, 39), media, 30, [host(0, 8)])).toThrow(/no synced footage/);
    expect(() => switchCameraOps(cameras(10.02, 20), media, 30, [host(299 / 30, 10)])).toThrow(/no synced footage/);
  });
});
