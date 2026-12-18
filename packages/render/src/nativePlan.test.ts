import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { applyOps, ClipMask, createProject, emptyTimeline, makeMediaClip, makeTrack, planTransitions, Transform, TransformKeyframe, type MediaAsset, type MediaClip } from "@scarlet/timeline";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { resolveFfmpeg, resolveFfprobe, runCapture } from "./exec.js";
import { buildFilterGraph } from "./graph.js";
import { easeExpr, pictureEase } from "./graphTransform.js";
import { usesLook } from "./nativeLooks.js";
import { nativePlan, type NativeLayer, type NativePlanOptions } from "./nativePlan.js";
import { probeMedia, probeToAssetFields } from "./probe.js";
import { segmentInfo, segmentKey } from "./segmentKey.js";

const width = 160, height = 90, fps = 30;
let mediaRoot: string;
const ff = async (...args: string[]) => (await runCapture(resolveFfmpeg(), ["-v", "error", "-y", ...args])).stdout;
beforeAll(async () => {
  mediaRoot = await mkdtemp(join(tmpdir(), "scarlet-native-plan-"));
  // Each frame's exact identity can be recovered from a single luma sample.
  await ff("-f", "lavfi", "-i", "nullsrc=s=160x90:r=30:d=5,geq=lum=40+N:cb=128:cr=128,setparams=range=tv:colorspace=bt709",
    "-c:v", "libx264", "-threads", "1", "-qp", "0", "-bf", "0", join(mediaRoot, "camera.mp4"));
  await ff("-i", join(mediaRoot, "camera.mp4"), "-frames:v", "1", "-update", "1", join(mediaRoot, "picture.png"));
  await ff("-i", join(mediaRoot, "camera.mp4"), "-c", "copy", "-bsf:v",
    "h264_metadata=colour_primaries=9:transfer_characteristics=18:matrix_coefficients=9", join(mediaRoot, "hlg.mp4"));
});
afterAll(async () => { await rm(mediaRoot, { recursive: true, force: true }); });
afterEach(() => { vi.unstubAllGlobals(); });
const on = (platform: string, arch = platform === "darwin" ? "arm64" : "x64") =>
  vi.stubGlobal("process", Object.create(process, { platform: { value: platform }, arch: { value: arch } }));

function fixture(...clips: MediaClip[]) {
  const project = createProject("Native", { width, height, fps });
  project.media.push({ id: "camera", kind: "video", name: "Camera", path: "camera.mp4", width, height,
    hasAudio: false, hasAlpha: false, duration: 5, fps, previewClock: { frameRate: "30/1", startPts: 0, videoStart: 0 } });
  const timeline = emptyTimeline(project.id);
  timeline.tracks[0]!.clips = clips;
  const plan = (changes?: Partial<NativePlanOptions>) =>
    nativePlan(project, timeline, { width, height, start: 0, count: 1, format: "bgra", mediaRoot, ...changes });
  const reference = async (start: number, count: number, inputs?: Pick<NativePlanOptions, "pictureSource">) => {
    const graph = await buildFilterGraph(project, timeline, { start, end: start + count / project.settings.fps },
      { mediaRoot, width, height, pictureOnly: true, singleFrame: count === 1, ...inputs });
    try {
      // FFmpeg 7.0 forgets the graph's rate, so it is named here as it is for every render.
      const pixels = await ff(...graph.args, "-frames:v", String(count), "-r", String(project.settings.fps), "-pix_fmt", "yuv420p", "-f", "rawvideo", "-");
      expect(pixels.length).toBe(width * height * 1.5 * count);
      return Array.from({ length: count }, (_, i) => pixels[i * width * height * 1.5 + width * 45 + 80]! - 40);
    } finally { await graph.cleanup(); }
  };
  return { project, timeline, plan, reference };
}

function expectedFrame(layer: NativeLayer | undefined) {
  if (!layer) return -24; // video-range black
  return layer.seek ? Math.ceil(layer.time * fps - 1e-7) + layer.step! : Math.round(layer.time * fps);
}

describe("native picture clock", () => {
  it("keeps a foreground clip above both halves of a split background in stills and exports", async () => {
    const { timeline, plan, reference } = fixture(makeMediaClip("camera", 0, 5, 0, { id: "base" }),
      makeMediaClip("camera", 0, 3, 1, { id: "foreground" }));
    const split = applyOps(timeline, [{ op: "splitClip", clipId: "base", at: 2.5, newClipId: "tail" }]);
    timeline.tracks = split.tracks;
    for (const [start, count] of [[2.4, 8], [3, 1]] as const) {
      const result = await plan({ start, count });
      expect(result?.frames.map(frame => expectedFrame(frame.at(-1)))).toEqual(await reference(start, count));
    }
  });

  it("only considers AVC sources at their original dimensions for copy", async () => {
    const { plan } = fixture(makeMediaClip("camera", 0, 4, 0));
    expect((await plan({ count: 3 }))?.hasAvcSource).toBe(true);
    expect((await plan({ count: 3, width: 320, height: 180 }))?.hasAvcSource).toBe(false);
  });

  it.each([14, 14.01, 14.42, 14.65])("matches FFmpeg on both sides of a cut at frame %f", async frame => {
    const join = frame / fps;
    const { plan, reference } = fixture(makeMediaClip("camera", 0, join, 0), makeMediaClip("camera", 2.01, 4, join));
    const start = 10 / fps, count = 11;
    const result = await plan({ start, count });
    expect(result?.frames.map(frame => expectedFrame(frame[0]))).toEqual(await reference(start, count));
    for (const i of [14, 15]) {
      const paused = await plan({ start: i / fps });
      expect(paused?.frames.map(frame => expectedFrame(frame[0]))).toEqual(await reference(i / fps, 1));
    }
  });

  it.each(["photo", "held frame", "colour card"])("keeps a %s through the frame it ends in, as FFmpeg does, whether the next clip starts there or later", async kind => {
    for (const [start, end] of [[5, 15.35], [5.3, 15.1], [3.4, 9.1]] as const) for (const next of [end, 40]) {
      const last = Math.floor(end), { project, timeline, plan, reference } = fixture();
      project.media.push({ id: "photo", kind: "image", name: "Photo", path: "picture.png", width, height, hasAlpha: false });
      // The card is as bright as the photo.
      timeline.tracks[0]!.clips = [kind === "colour card"
        ? { id: "card", kind: "color", timelineIn: start / fps, timelineOut: end / fps, color: "#1C1C1C", opacity: 1, enabled: true }
        : makeMediaClip(kind === "photo" ? "photo" : "camera", 1, 1 + (end - start) / fps, start / fps, { freezeFrame: kind !== "photo" || undefined }),
      makeMediaClip("camera", 2.01, 4, next / fps)];
      for (const [from, count] of [[0, 20], [last, 5], [last, 1]] as const) {
        const planned = (await plan({ start: from / fps, count }))?.frames.map(frame => expectedFrame(frame[0]));
        // As a PNG the picture is one or two shades darker, depending on the processor.
        expect([start, next, planned]).toEqual([start, next, (await reference(from / fps, count)).map(shade => shade === -2 || shade === -1 ? 0 : shade)]);
        // The frame it ends in is its own, and the next clip starts after it.
        expect(planned![last - from]).toBe(kind === "held frame" ? 30 : 0);
      }
    }
  });

  it("never drops the second camera picture when a keyframed section starts between clip ticks", async () => {
    // The original 4K case entered a settled zoom 298.54 frames into a shot.
    // Moving to clip time and back through two integer-truncating setpts stages
    // produced PTS 0,0,1,2 and pictures 0,2,3,black in this four-frame section.
    const clip = makeMediaClip("camera", 0, 4, .46 / fps, {
      keyframes: [
        { time: 0, ease: "easeInOut", transform: { scale: 1 } },
        { time: .25, ease: "linear", transform: { scale: 1.3 } },
      ],
    });
    const { plan, reference } = fixture(clip);
    const result = await plan({ start: 30 / fps, count: 4 });
    expect(result?.frames.map(frame => expectedFrame(frame[0]))).toEqual([30, 31, 32, 33]);
    expect(await reference(30 / fps, 4)).toEqual([30, 31, 32, 33]);
  });

  it.each([
    { at: 0, ticks: 10.116, end: 11 },
    { at: 0, ticks: 10.616, end: 11 },
    { at: .4, ticks: 10.4, end: 11 },
    { at: 0, ticks: 10.01, end: 10 }, // Within the overlay clock's 1 ms slack.
  ])("holds a graphic to the cut at $at + $ticks ticks, then reveals the camera", async ({ at, ticks, end }) => {
    const { project, plan, timeline, reference } = fixture(makeMediaClip("camera", 0, 1, 0));
    project.media.push({ ...project.media[0]!, id: "overlay", kind: "graphic",
      graphic: { source: "graphic.html", holds: [{ start: 0, end: 5 }] } });
    const top = makeTrack("video", "Overlay");
    top.clips.push(makeMediaClip("overlay", 1, 1 + ticks / fps, at / fps));
    timeline.tracks.push(top);
    const expected = Array.from({ length: 12 }, (_, i) => i >= Math.ceil(at) && i < end ? 30 : i);
    expect(await reference(0, 12)).toEqual(expected);
    const result = await plan({ count: 12 });
    expect(result?.frames.map(frame => expectedFrame(frame[0]))).toEqual(expected);
  });

  it("lets the picture underneath show when a short graphic runs out after a fractional seek", async () => {
    const { project, plan, timeline, reference } = fixture(makeMediaClip("camera", 0, 1, 0));
    project.media.push({ ...project.media[0]!, id: "overlay", kind: "graphic", previewClock: undefined });
    const top = makeTrack("video", "Overlay");
    top.clips.push(makeMediaClip("overlay", 4.91, 5.08, 0));
    timeline.tracks.push(top);
    // Only source frames 148 and 149 follow this seek, although the edit spans five ticks.
    const result = await plan({ count: 5 });
    const ids = result?.frames.map(frame => expectedFrame(frame[0]));
    expect(ids).toEqual([148, 149, 2, 3, 4]);
    expect(ids).toEqual(await reference(0, 5));
  });

  it("keeps a graphic that ends with its file up to a cut between two frames, as FFmpeg does", async () => {
    const { project, plan, timeline, reference } = fixture(makeMediaClip("camera", 0, 4, 0));
    project.media.push({ ...project.media[0]!, id: "overlay", kind: "graphic" });
    const top = makeTrack("video", "Overlay");
    top.clips.push(makeMediaClip("overlay", 4, 5, 3.35 / fps, {
      keyframes: [{ time: 0, ease: "linear", transform: { scale: 1 } }, { time: 1, ease: "linear", transform: { scale: 1.2 } }],
    }));
    timeline.tracks.push(top);
    for (const start of [0, 20]) {
      const ids = (await plan({ start: start / fps, count: 36 - start }))?.frames.map(frame => expectedFrame(frame.at(-1)));
      expect(ids).toEqual(await reference(start / fps, 36 - start));
      // Frame 33 is the graphic's, and 149 is its last picture.
      expect(ids!.slice(32 - start)).toEqual([149, 149, 34, 35]);
    }
  });

  it("keeps a generated graphic's final picture in both paused and moving seeks", async () => {
    const { project, plan, reference } = fixture(makeMediaClip("camera", 0, 5, 0));
    project.media[0]!.kind = "graphic";
    project.media[0]!.graphic = { source: "card.html" };
    const start = 4.975;
    const paused = await plan({ start });
    expect(paused?.frames.map(f => expectedFrame(f[0]))).toEqual([149]);
    expect(paused?.frames.map(f => expectedFrame(f[0]))).toEqual(await reference(start, 1));
    const moving = await plan({ start, count: 1, singleFrame: false });
    expect(moving?.frames.map(f => expectedFrame(f[0]))).toEqual([149]);
  });

  it.each(["video", "graphic"] as const)("reveals the layer below a short clocked %s after EOF", async kind => {
    const { project, plan, timeline, reference } = fixture(makeMediaClip("camera", 0, 2, 0));
    project.settings.fps = 24;
    project.media.push({ ...project.media[0]!, id: "overlay", kind });
    const top = makeTrack("video", "Overlay");
    top.clips.push(makeMediaClip("overlay", 4.89, 6, 0));
    timeline.tracks.push(top);
    const start = .625, count = 5;
    const result = await plan({ start, count });
    expect(result?.frames.map(frame => expectedFrame(frame[0]))).toEqual(await reference(start, count));
    // The reference extends some final pictures by one tick for resampling.
    // Hand a mixed tail to it before starting an encode, never guess its fill.
    const onFallback = vi.fn();
    expect(await plan({ count: 10, onFallback })).toBeUndefined();
    expect(onFallback).toHaveBeenCalledWith("source ends during playback");
  });

  it("leaves a take's last picture, held to where its sound ends, to the reference", async () => {
    for (const sound of [5.1, 5.5]) {
      const { project, plan, reference } = fixture(makeMediaClip("outlasted", 4.6, sound, 0));
      await ff("-i", join(mediaRoot, "camera.mp4"), "-f", "lavfi", "-i", `anullsrc=r=48000:cl=mono:d=${sound}`, "-c:v", "copy", join(mediaRoot, `outlasted-${sound}.mp4`));
      project.media.push({ ...project.media[0]!, id: "outlasted", path: `outlasted-${sound}.mp4`, duration: sound, hasAudio: true });
      const start = 13 / 30, onFallback = vi.fn();
      const result = await plan({ start, count: 2, onFallback });
      // Half a second of sound without a picture is a real gap.
      expect(await reference(start, 2)).toEqual(sound === 5.1 ? [149, 149] : [-24, -24]);
      expect(result?.frames).toEqual(sound === 5.1 ? undefined : [[], []]);
      expect(onFallback.mock.calls).toEqual(sound === 5.1 ? [["source ends during playback"]] : []);
    }
  });

  it("avoids submitting a same-rate seek that steps beyond the last camera picture", async () => {
    const { plan, reference } = fixture(makeMediaClip("camera", 4.9, 5.1, 0));
    const result = await plan({ count: 3 });
    expect(result?.frames.map(frame => expectedFrame(frame[0]))).toEqual(await reference(0, 3));
    const onFallback = vi.fn();
    expect(await plan({ count: 6, onFallback })).toBeUndefined();
    expect(onFallback).toHaveBeenCalledWith("source ends during playback");
  });

  it.each([1.4, 2])("reads the original when a preview copy cannot cover the request at %f", async start => {
    const { plan, reference } = fixture(makeMediaClip("camera", 0, 4, 0));
    const file = join(mediaRoot, "short-" + start + ".mp4");
    await ff("-i", join(mediaRoot, "camera.mp4"), "-frames:v", "30", "-c:v", "copy", file);
    const pictureSource = vi.fn(async () => ({ file, start: .5 }));
    const result = await plan({ pictureSource, start, count: 5 });
    expect(pictureSource).toHaveBeenCalledOnce();
    expect(result?.frames[0]?.[0]?.path).toBe((await plan({ start }))?.frames[0]?.[0]?.path);
    expect(result?.frames.map(frame => expectedFrame(frame[0]))).toEqual(await reference(start, 5));
  });

  it("normalizes frame rate on the clip clock across independent playback sections", async () => {
    const { project, plan, reference } = fixture(makeMediaClip("camera", .5, 4.5, 0));
    project.settings.fps = 24;
    const all = await plan({ count: 40 });
    const later = await plan({ start: 11 / 24, count: 29 });
    expect(all?.frames.slice(11)).toEqual(later?.frames);
    expect(all?.frames.map(frame => expectedFrame(frame[0]))).toEqual(await reference(0, 40));
  });

  it.each([[24, 1, .46], [24, .5, .22], [30, 2, .86], [60, 1.5, .53]])(
    "keeps fractional placement when converting to %f fps at %fx speed (%f frame offset)", async (rate, speed, offset) => {
      const { project, plan, reference } = fixture(makeMediaClip("camera", .605, 4, offset / rate, { speed }));
      project.settings.fps = rate;
      const result = await plan({ count: 12 });
      expect(result?.frames.map(frame => expectedFrame(frame[0]))).toEqual(await reference(0, 12));
    });

  it.each([false, true])("keeps a trimmed insert inside its source frames across sections (fade %s)", async fade => {
    const clip = makeMediaClip("camera", 24 / fps, 57 / fps, 2.46 / 24, {
      transform: Transform.parse({ scale: 1.1 }), videoFadeOut: fade ? .15 : 0,
    });
    const { project, plan, reference } = fixture(clip);
    project.settings.fps = 24;
    const whole = await plan({ count: 32 });
    const tail = await plan({ start: 19 / 24, count: 13 });
    const ids = whole!.frames.map(f => expectedFrame(f[0]));
    expect(tail!.frames.map(f => expectedFrame(f[0]))).toEqual(ids.slice(19));
    expect(ids.slice(0, 3)).toEqual([-24, -24, -24]);
    expect(ids.slice(3, 29).every(id => id >= 24 && id < 57)).toBe(true);
    expect(ids.slice(29)).toEqual([-24, -24, -24]);
    // Read frame identities before blending changes the luma.
    clip.videoFadeOut = 0;
    expect(ids).toEqual(await reference(0, 32));
    expect(ids.slice(19)).toEqual(await reference(19 / 24, 13));
  });

  it.each(["video", "graphic"] as const)("passes the %s trim to the reader even on a sub-frame tail", async kind => {
    // A seek 30.14 frames into the source lands at 31, beyond the cut at 30.4.
    const clip = makeMediaClip("camera", 0, 30.4 / fps, .86 / fps);
    const { project, plan } = fixture(clip);
    project.media[0]!.kind = kind;
    delete project.media[0]!.previewClock;
    const tail = await plan({ start: 31 / fps, count: 3 });
    expect(tail?.frames[0]?.[0]).toMatchObject({ seek: true, step: 0, sourceIn: 0, sourceOut: 30.4 / fps });
    expect(tail?.frames.slice(1)).toEqual([[], []]);
    // The same limit applies when a longer section advances into that tail.
    const run = await plan({ start: 29 / fps, count: 4 });
    expect(run?.frames[2]?.[0]).toMatchObject({ seek: true, step: 2, sourceIn: 0, sourceOut: 30.4 / fps });
  });

  it.each([1, 2])("ends a take cut a hair after a picture as FFmpeg does, on a clock of %s ticks a picture", async ticks => {
    const path = `ticks-${ticks}.mp4`;
    await ff("-i", join(mediaRoot, "camera.mp4"), "-c", "copy", "-video_track_timescale", String(ticks * fps), join(mediaRoot, path));
    // Picture 20 comes at 0.66667 s, which Scarlet gives as 0.667.
    for (const change of [{}, { transform: Transform.parse({ scale: 1.1 }) }]) {
      const { project, plan, reference } = fixture(makeMediaClip("camera", .5, .667, 1.06 / fps, change));
      Object.assign(project.media[0]!, probeToAssetFields(await probeMedia(join(mediaRoot, path))), { path });
      // The helper holds the last picture before `sourceOut`.
      const planned = (await plan({ count: 7 }))!.frames.map(([layer]) => layer ? Math.min(expectedFrame(layer), Math.ceil(layer.sourceOut! * fps - 1e-7) - 1) : -24);
      expect(planned).toEqual(await reference(0, 7));
      expect(planned.at(-1)).toBe(19);
    }
  });

  it("holds a frame at a fractional trim and keeps a proxy chunk on its source clock", async () => {
    const held = makeMediaClip("camera", .754, 2, 0, { freezeFrame: true });
    const { plan, reference } = fixture(held);
    const result = await plan({ count: 8 });
    expect(result?.frames.map(frame => expectedFrame(frame[0]))).toEqual(await reference(0, 8));
    held.freezeFrame = false;
    const pictureSource = vi.fn(async () => ({ file: join(mediaRoot, "camera.mp4"), start: .5 }));
    const partial = await plan({ pictureSource, count: 6, height: 46, width: 82 });
    expect(pictureSource).toHaveBeenCalledOnce();
    // The first picture selected on the measured source clock is tick 23.
    // The preview chunk starts half a second into that same clock.
    expect(partial?.frames[0]?.[0]?.time).toBeCloseTo(23 / fps - .5, 6);
    const originalFrames = await plan({ count: 6 });
    expect(partial?.frames.map(f => f[0]!.time + .5)).toEqual(originalFrames?.frames.map(f => f[0]!.time));
    expect(originalFrames?.frames.map(f => expectedFrame(f[0]))).toEqual(await reference(0, 6));
    pictureSource.mockResolvedValue({ file: join(mediaRoot, "wrong.mp4"), start: 1 });
    const original = await plan({ pictureSource });
    expect(original?.frames[0]?.[0]?.time).toBeCloseTo(22 / 30, 5);
  });

  it("only stretches a preview copy for moving playback", async () => {
    const { plan } = fixture(makeMediaClip("camera", 0, 4, 0, { transform: Transform.parse({ scale: 1.2 }) }));
    const pictureSource = vi.fn(async () => undefined);
    await plan({ count: 2, pictureSource });
    expect(pictureSource.mock.calls.map(c => c.slice(3))).toEqual([[108], [80, true]]);
    pictureSource.mockClear();
    await plan({ pictureSource });
    expect(pictureSource.mock.calls.map(c => c.slice(3))).toEqual([[108]]);
  });

  it.each([
    // [the recording, its rate, its project's rate: the recording's own average where there is none]
    ["copied", "30", undefined],
    // Every other picture comes half way between two frames.
    ["copied", "60000/1001", 30000 / 1001],
    ["matroska", "60000/1001", 60000 / 1001],
    ["matroska", "60000/1001", 30000 / 1001],
    ["long", "30000/1001", undefined],
    ["long", "30000/1001", 30000 / 1001],
    // One made for another of its camera's recordings.
    ["long", "30000/1001", 30000 / 1001 * (1 + 3.5e-6)],
    ["late", "30000/1001", undefined],
    ["exact", "30", undefined],
    ["exact", "30000/1001", undefined],
  ] as const)("finds the pictures that FFmpeg shows in a %s recording at %s a second, in a project at %s", async (kind, own, projectFps) => {
    // Matroska rounds their times to a millisecond, and a movie that is copied from it keeps them. It is read from such a
    // copy too. The long one's last picture came late, so its average rate, which a project made for it takes, is a hair
    // under its own. The late one's all come a millisecond after the sound.
    const [over, under = "1"] = own.split("/"), rate = Number(over) / Number(under), long = kind === "long";
    const name = `${kind}-${over}`, exact = kind === "exact", part = join(mediaRoot, `part-${over}.${exact ? "mp4" : "mkv"}`), file = join(mediaRoot, `${name}.mp4`), path = kind === "matroska" ? `${name}.mkv` : `${name}.mp4`;
    await ff("-f", "lavfi", "-i", `nullsrc=s=160x90:r=${own}:d=${150 / rate},geq=lum=40+N:cb=128:cr=128,setparams=range=tv:colorspace=bt709`,
      "-c:v", "libx264", "-threads", "1", "-qp", "0", "-bf", "0", "-g", "30", "-y", part);
    for (const made of new Set([join(mediaRoot, path), file])) await ff("-stream_loop", long ? "239" : "79", "-i", part,
      ...(kind === "late" ? ["-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono", "-map", "0:v", "-map", "1:a", "-c:a", "aac", "-shortest"] : []), "-c:v", "copy",
      ...(exact ? [] : ["-bsf:v", `setts=ts='round(N*${1000 * Number(under)}/${over})${long ? "+if(eq(N,35999),33,0)" : kind === "late" ? "+1" : ""}'`]), "-y", made);
    const probe = await probeMedia(join(mediaRoot, path));
    const { project, timeline, plan, reference } = fixture();
    // The helper reads no Matroska file, only a preview copy of one, and none for a held frame.
    const copy = kind === "matroska" ? { width: 82, height: 46, pictureSource: async () => ({ file, start: 0 }) } : undefined;
    Object.assign(project.media[0]!, probeToAssetFields(probe), { path, previewClock: probe.previewClock });
    const fps = project.settings.fps = projectFps ?? probe.fps;
    const times = (await runCapture(resolveFfprobe(), ["-v", "error", "-select_streams", "v:0", "-show_entries", "packet=pts_time", "-of", "csv=p=0", file]))
      .stdout.toString().split("\n").map(parseFloat).filter(Number.isFinite).sort((a, b) => a - b);
    /** The picture that the helper takes for a layer (`pixelsAt` in Frames.mm). */
    const found = ([layer]: NativeLayer[]) => layer ? (times.findIndex(t => t >= layer.time - (layer.seek ? 0 : 0.5 / probe.fps) - 1e-6) + (layer.step ?? 0)) % 150 : -1;
    const keyframes = [{ time: 0, ease: "linear" as const, transform: { scale: 1 } }, { time: 1, ease: "linear" as const, transform: { scale: 1.3 } }];
    const inFrame = Math.round(rate / fps), wrong: string[] = [];
    // Cut on pictures whose times were rounded down. A cut can be kept to a millionth of a second, and one on a picture's
    // time as Scarlet gives it to a millisecond, a moment before the picture or after it.
    for (const [cut, digits] of [[0, 6], ...(long ? [[310, 6], [12010, 3], [27010, 6]] as const : inFrame > 1 ? [[11, 3], [10, 3], [1011, 6]] as const : [[46, 3], [47, 3], [1006, 6]] as const)] as const) {
      for (const [look, change] of Object.entries({ "as it is": {}, zoomed: { keyframes }, cropped: { transform: Transform.parse({ scale: 1.1 }) },
        "twice as fast": { speed: 2 }, "twice as fast and zoomed": { speed: 2, keyframes }, "at half speed": { speed: 0.5 }, held: { freezeFrame: true } })) {
        const { speed = 1, freezeFrame: held } = change as Partial<MediaClip>, step = held ? 0 : speed * inFrame, first = cut * inFrame;
        const sourceIn = Number((cut / fps).toFixed(digits)), counted = look.includes("zoomed") || (look === "as it is" && inFrame > 1);
        const begins = counted ? first : sourceIn * fps * inFrame;
        timeline.tracks[0]!.clips = [makeMediaClip("camera", sourceIn, sourceIn + 40 * speed / fps, 0, change)];
        // The last picture that comes before the middle between a frame and the next, and paused the one at the frame's time.
        const right = (frame: number, paused: boolean) =>
          Math.round((paused || held ? first + Math.floor(frame * step) : Math.ceil(begins + (frame + 0.5) * step - 5e-6 * rate) - 1) / (fps * inFrame) * rate) % 150;
        for (const [start, count] of [[0, 40], [13, 20], [0, 1], [21, 1]] as const) {
          const shown = Array.from({ length: count }, (_, i) => right(start + i, count === 1));
          const planned = (await plan({ start: start / fps, count, ...copy }))?.frames.map(found);
          const says = (who: string, got: number[] | undefined) => {
            if (JSON.stringify(got) !== JSON.stringify(shown)) wrong.push(`${look} from ${cut} to ${digits} places, ${count} from ${start}: ${who} ${got?.slice(0, 6)} for ${shown.slice(0, 6)}`);
          };
          if (!copy || !held) says("the helper", planned);
          says("FFmpeg", await reference(start / fps, count));
        }
      }
    }
    expect(wrong).toEqual([]);
  });

  it.each([["its own average rate", (own: number) => own], ["another of its camera's recordings' average rate", (own: number) => own * (1 + 3.5e-6)],
    ["thirty", () => 30]] as const)("reads untouched footage in order, so that it can be copied, in a project at %s", async (_rate, projectFps) => {
    // Every recording of a camera averages a hair above or below the rate that all their pictures come at. This one's last
    // picture came late.
    const part = join(mediaRoot, "camera-part.mkv"), file = join(mediaRoot, "camera-long.mp4");
    await ff("-f", "lavfi", "-i", "nullsrc=s=160x90:r=30000/1001:d=5.005,setparams=range=tv:colorspace=bt709", "-c:v", "libx264", "-qp", "0", "-bf", "0", "-g", "30", "-y", part);
    await ff("-stream_loop", "239", "-i", part, "-c:v", "copy", "-bsf:v", "setts=ts='round(N*1001/30)+if(eq(N,35999),33,0)'", "-y", file);
    const probe = await probeMedia(file), { project, timeline, plan } = fixture();
    expect(probe.previewClock).toBeUndefined();
    Object.assign(project.media[0]!, probeToAssetFields(probe), { path: "camera-long.mp4", previewClock: probe.previewClock });
    const fps = project.settings.fps = projectFps(probe.fps), cut = 9001;
    timeline.tracks[0]!.clips = [makeMediaClip("camera", cut / fps, (cut + 600) / fps, 0)];
    for (const start of [0, 450]) {
      const planned = (await plan({ start: start / fps, count: 100 }))!, layers = planned.frames.flat();
      // At thirty a second one picture in a thousand shows for two frames, here in the middle between two.
      const again = fps === 30 && start ? layers.findIndex((layer, i) => i > 0 && layer.step === layers[i - 1]!.step) : Infinity;
      expect(again).toBeGreaterThan(1);
      expect(layers.map(layer => [layer.seek, layer.time, layer.step])).toEqual(Array.from({ length: 100 }, (_, i) => [true, layers[0]!.time, layers[0]!.step! + i - (i >= again ? 1 : 0)]));
      expect(planned.hasAvcSource).toBe(true);
    }
  });
});

describe("native picture composition", () => {
  it("samples the same custom Bézier approximation as FFmpeg throughout the move", async () => {
    const ease: [number, number, number, number] = [.3, 0, .2, 1];
    const sample = pictureEase(ease);
    const curve = easeExpr(ease, "(X/127)");
    const row = await ff("-f", "lavfi", "-i",
      `nullsrc=s=128x2,format=gray16le,geq=lum='round(5000+50000*${curve})'`,
      "-frames:v", "1", "-pix_fmt", "gray16le", "-f", "rawvideo", "-");
    for (let x = 0; x < 128; x++) expect(row.readUInt16LE(2 * x)).toBe(Math.round(5000 + 50000 * sample(x / 127)));
  });

  it("keeps a moving crop anchored and the correct interpolation after a seek", async () => {
    const clip = makeMediaClip("camera", 0, 3, 0, {
      keyframes: [
        { time: 0, ease: "easeIn", transform: { x: 0, scale: 1, cropLeft: 0 } },
        { time: 1, ease: "linear", transform: { x: .25, scale: 1.5, cropLeft: .5 } },
      ],
    });
    const { plan } = fixture(clip);
    const frame = (await plan({ start: .5 }))!.frames[0]![0]!;
    expect(frame.sx).toBeCloseTo(.125);
    expect(frame.sw).toBeCloseTo(.875);
    expect(frame.w).toBeCloseTo(160 * 1.125 * .875);
    expect(frame.x).toBeCloseTo(160 * 1.125 * .125 + .5 * (1 - 1.125));
    expect((await plan({ count: 31 }))!.frames[15]![0]!).toMatchObject({
      x: frame.x, y: frame.y, w: frame.w, h: frame.h,
    });
  });

  it("snaps static crop to chroma samples, then fits, rounds and places the inset", async () => {
    const { plan } = fixture(makeMediaClip("camera", 0, 3, 0, {
      transform: Transform.parse({ cropLeft: .17, cropBottom: .17, x: .1, scale: .52, cornerRadius: .1, shadow: true }),
    }));
    const layer = (await plan())!.frames[0]![0]!;
    expect(layer).toMatchObject({ sx: 26 / 160, sy: 0, sw: 132 / 160, sh: 74 / 90, x: 54, y: 22, w: 82, h: 46, shadow: true });
    expect(layer.radius).toBeCloseTo(4.6);
  });

  it("crops a photo at any pixel, however its file keeps its colors", async () => {
    const { project, plan } = fixture(makeMediaClip("camera", 0, 1, 0, { transform: Transform.parse({ cropLeft: .17, cropBottom: .17 }) }));
    await ff("-i", join(mediaRoot, "picture.png"), "-pix_fmt", "yuvj420p", "-frames:v", "1", "-update", "1", join(mediaRoot, "photo.jpg"));
    Object.assign(project.media[0]!, { kind: "image", path: "photo.jpg", fps: undefined });
    expect((await plan())!.frames[0]![0]).toMatchObject({ sx: 27 / 160, sy: 0, sw: 132 / 160, sh: 74 / 90 });
  });

  it("draws the border outside and scales a custom shadow on the output canvas", async () => {
    const { plan } = fixture(makeMediaClip("camera", 0, 3, 0, {
      transform: Transform.parse({ scale: .5, cornerRadius: .08, borderWidth: 4, borderColor: "#ffffff26",
        shadow: { blur: 24, offsetX: -12, offsetY: 8, color: "#123456", opacity: .45 } }),
    }));
    const frame = (await plan({ width: 960, height: 540 }))!.frames[0]![0]!;
    expect(frame).toMatchObject({ w: 480, h: 270, border: 2, borderRGBA: [1, 1, 1, 38 / 255],
      shadow: true, shadowStyle: [-6, 4, 12, .45, 18 / 255, 52 / 255, 86 / 255] });
  });

  it("removes hidden work only while a top layer is known to cover it", async () => {
    const under = makeMediaClip("camera", 0, 3, 0, { effects: [{ type: "spotBlur", params: {}, enabled: true }] });
    const { plan, timeline } = fixture(under);
    const top = makeTrack("video", "Overlay");
    const cover = makeMediaClip("camera", 1, 2, 0);
    top.clips.push(cover);
    timeline.tracks.push(top);
    expect((await plan())!.frames[0]).toHaveLength(1);
    const onFallback = vi.fn();
    expect(await plan({ count: 31, onFallback })).toBeUndefined();
    expect(onFallback).toHaveBeenCalledExactlyOnceWith("blur effect");
    cover.opacity = .5;
    expect(await plan()).toBeUndefined();
    under.effects[0]!.enabled = false;
    expect((await plan())!.frames[0]!.map(l => l.opacity)).toEqual([1, .5]);
  });

  it("leaves out the recording a photo hides, also under one that moves, for a check as for a seek", async () => {
    const { project, plan, timeline } = fixture(makeMediaClip("camera", 0, 3, 0));
    project.media.push({ id: "photo", kind: "image", name: "Photo", path: "picture.png", width, height, hasAudio: false, hasAlpha: false });
    const top = makeTrack("video", "Overlay"), photo = makeMediaClip("photo", 0, 3, 0);
    top.clips.push(photo);
    timeline.tracks.push(top);
    const drawn = async (check: boolean) => (await plan({ start: 1, check }))!.frames[0]!.map(layer => basename(layer.path));
    expect([await drawn(true), await drawn(false)]).toEqual([["picture.png"], ["picture.png"]]);
    photo.keyframes = [{ time: 0, transform: { scale: 1 } }, { time: 3, transform: { scale: 1.2 } }];
    expect([await drawn(true), await drawn(false)]).toEqual([["picture.png"], ["picture.png"]]);
    photo.keyframes = undefined;
    photo.transform = Transform.parse({ cropTop: .1, cropBottom: .1, scale: 1.3 });
    expect([await drawn(true), await drawn(false)]).toEqual([["picture.png"], ["picture.png"]]);
  });

  it("draws a rectangular reveal and recognizes the overlap of a dissolve", async () => {
    on("linux");
    const first = makeMediaClip("camera", 0, 1, 0);
    const second = makeMediaClip("camera", 2, 3, 1, { transitionIn: { type: "dissolve", duration: .4, direction: "left" } });
    const { plan } = fixture(first, second);
    const layers = (await plan({ start: 1 }))!.frames[0]!;
    expect(layers).toHaveLength(2);
    expect(layers[1]!.opacity).toBeCloseTo(.5);
    first.mask = { shape: "rect", x: .75, y: .5, width: .5, height: 1, invert: false, feather: 0 };
    expect((await plan())?.frames[0]?.[0]).toMatchObject({ x: 80, w: 80, sx: .5, sw: .5 });
    // A soft or uneven edge is more than a crop.
    first.mask.feather = .1;
    expect((await plan())?.frames[0]?.[0]).toMatchObject({ x: 0, w: 160, mask: [120, 45, 40, 45, 0, 0, 9, 0] });
  });

  it.each(["dissolve", "push"] as const)("shows nothing of the next picture on the first frame of a %s, wherever the join is", async type => {
    const flashes: string[] = [];
    for (const rate of [24, 30, 60]) {
      for (let join = 30; join < 90; join++) {
        const { project, timeline } = fixture(makeMediaClip("camera", 1, 1 + join / rate, 0),
          makeMediaClip("camera", 1, 2, join / rate, { transitionIn: { type, duration: type === "push" ? 0.4 : 0.5, direction: "left" } }));
        project.settings.fps = rate;
        const { joins } = planTransitions(timeline, new Map(project.media.map(m => [m.id, m])), rate);
        const first = Math.ceil(joins[0]!.start * rate - 1e-4);
        const result = await nativePlan(project, timeline, { width, height, start: 0, count: first + 1, format: "bgra", mediaRoot });
        // Of the two shots, only the next one is still in its recording's first second.
        const top = result!.frames[first]!.at(-1)!;
        if (expectedFrame(top) <= fps && (type === "push" ? top.x < 0.9 * width : top.opacity > 0.1)) flashes.push(`${join} at ${rate}`);
      }
    }
    expect(flashes).toEqual([]);
  });

  it.each([["pack", "linux", "x64"], ["pack", "darwin", "arm64"], ["dip", "darwin", "x64"], ["zoom", "darwin", "x64"]] as const)(
    "defers an active %s transition on %s with an %s chip, including when its own clips are covered", async (type, platform, arch) => {
      on(platform, arch);
      const first = makeMediaClip("camera", 0, 1, 0);
      const second = makeMediaClip("camera", 2, 3, 1, { transitionIn: {
        type, duration: .4, direction: "left", ...(type === "pack" && { packId: "sting", packMode: "alpha" as const }),
      } });
      // A join overlay applies after the other pictures on the track have been drawn.
      const { plan } = fixture(first, second, makeMediaClip("camera", 3, 5, 0));
      expect(await plan({ start: .4 })).toBeDefined();
      for (const start of [.9, 1.1]) expect(await plan({ start })).toBeUndefined();
    });

  /** Two shots that fill a larger canvas, and what is drawn of them so far into a transition of half a second. */
  function crossing(transition: Omit<NonNullable<MediaClip["transitionIn"]>, "duration">, changes: Partial<Pick<MediaClip, "transform" | "mask" | "keyframes">> = {}) {
    on("linux");
    const { plan, timeline } = fixture(makeMediaClip("camera", 0, 1, 0, changes), makeMediaClip("camera", 2, 4, 1, { ...changes, transitionIn: { ...transition, duration: .5 } }));
    return { timeline, at: async (progress: number) => (await plan({ width: 640, height: 360, start: .75 + progress / 2, fps } as Partial<NativePlanOptions>))?.frames[0] };
  }

  it("dips to a color on either side of the cut, and darkens the picture a slide covers", async () => {
    const white = crossing({ type: "dip", direction: "left", color: "#ffffff" });
    const [leaving] = (await white.at(.2))!, [arriving] = (await white.at(.8))!;
    expect(leaving).toMatchObject({ opacity: 1, fade: [expect.closeTo(.6, 4), expect.closeTo(.6, 4), 1, 1, 1] });
    expect(arriving!.fade![0]).toBeCloseTo(.6, 4);
    // FFmpeg takes a picture with transparency down to code zero, below video's black.
    const [dark] = (await crossing({ type: "dip", direction: "left" }).at(.2))!;
    expect(dark!.fade!.map(n => Math.round(16 + 219 * n)).slice(2)).toEqual([0, 0, 0]);
    const [under, over] = (await crossing({ type: "slide", direction: "right" }).at(.5))!;
    expect(under).toMatchObject({ x: 0, y: 0, fade: [expect.closeTo(.91, 5), 1, -16 / 219, -16 / 219, -16 / 219] });
    expect(over).toMatchObject({ x: -320, y: 0 });
    expect(over!.fade).toBeUndefined();
  });

  it("blurs what each side of a transition shows, by as much as FFmpeg blurs the finished picture", async () => {
    // The camera is a quarter as wide as this canvas, so the blur is a quarter as wide on it.
    const whip = (await crossing({ type: "whip", direction: "up" }).at(.5))!;
    expect(whip.map(layer => [layer.x, layer.y])).toEqual([[0, -180], [0, 180]]);
    for (const { blur } of whip) expect(blur).toEqual([[0, 0, 160, 90, .125, 14 / 4, 1, 2, expect.closeTo(1, 6), 0, 0]]);
    const [out, into] = (await crossing({ type: "blur", direction: "left" }).at(.5))!;
    expect([out!.opacity, into!.opacity]).toEqual([1, expect.closeTo(.5, 5)]);
    expect(into!.blur).toEqual([[0, 0, 160, 90, 13 / 4, 13 / 4, 1, 2, expect.closeTo(1, 6), 0, 0]]);
    // Nothing to blur on the first and the last picture.
    expect((await crossing({ type: "blur", direction: "left" }).at(0))!.map(layer => layer.blur)).toEqual([undefined]);
    // Only the middle of a picture that has grown is seen.
    const [grown] = (await crossing({ type: "zoom", direction: "in" }).at(.6))!;
    expect(grown!.w).toBe(640 + Math.trunc(640 * .48 * .6 ** 2.2 / 4) * 4);
    expect(grown!.x).toBe((640 - grown!.w) / 2);
    const [x, y, w, h, across] = grown!.blur![0]!;
    expect([x % 2, y % 2, w % 2, h % 2]).toEqual([0, 0, 0, 0]);
    expect([x, w]).toEqual([2 * Math.floor(-grown!.x * 160 / grown!.w / 2), 160 - 2 * x]);
    expect(across).toBeCloseTo(10 * 160 / grown!.w);
  });

  it("surrounds a picture that shrinks with its mirror image, without a gap", async () => {
    const drawn = (await crossing({ type: "zoom", direction: "out" }).at(.3))!, size = 1 - .3 * .3 ** 2;
    expect(drawn).toHaveLength(9);
    expect(new Set(drawn.map(layer => JSON.stringify([layer.path, layer.blur])))).toHaveLength(1);
    for (const [px, py] of [[1, 1], [320, 2], [638, 359], [5, 180], [320, 180], [632, 180], [400, 356]] as const) {
      const seen = drawn.filter(({ mask }) => Math.abs(px + .5 - mask![0]) < mask![2] && Math.abs(py + .5 - mask![1]) < mask![3]);
      expect(seen, `${px}, ${py}`).toHaveLength(1);
      const { x, y, w, h, flipX, flipY } = seen[0]!, u = (px + .5 - x) / w, v = (py + .5 - y) / h;
      // Where FFmpeg takes this pixel from: shrunk about the middle, and mirrored on the first and last pixels.
      const from = (at: number, side: number) => { const n = (at - side / 2) / size + side / 2; return (n < 0 ? -n : n > side - 1 ? 2 * side - 2 - n : n) + .5; };
      expect((flipX ? 1 - u : u) * 640).toBeCloseTo(from(px, 640), 3);
      expect((flipY ? 1 - v : v) * 360).toBeCloseTo(from(py, 360), 3);
    }
  });

  it("fills the corners a spin uncovers with black, and reveals a wipe along a soft slanted edge", async () => {
    const [spun] = (await crossing({ type: "spin", direction: "right" }).at(.4))!, eased = .4 ** 3 * (.4 * (6 * .4 - 15) + 10);
    expect(spun).toMatchObject({ rotation: expect.closeTo(.38 * eased * 180 / Math.PI, 5), borderRGBA: [0, 0, 0, 1] });
    expect(spun!.border).toBeGreaterThan(700);
    for (const [direction, coordinate] of [["left", (x: number, y: number) => 1 - x + .14 * (y - .5)], ["right", (x: number, y: number) => x + .14 * (y - .5)],
      ["up", (x: number, y: number) => 1 - y + .14 * (x - .5)], ["down", (x: number, y: number) => y + .14 * (x - .5)]] as const) {
      const [, over] = (await crossing({ type: "wipe", direction }).at(.4))!, [mx, my, mw, , , degrees, feather] = over!.mask!, a = degrees * Math.PI / 180;
      for (const [px, py] of [[100, 50], [320, 180], [380, 200], [260, 150], [330, 140], [600, 300]] as const) {
        const along = (px + .5 - mx) * Math.cos(a) + (py + .5 - my) * Math.sin(a) - mw;
        const seen = Math.max(0, Math.min(1, .5 - along / feather)), e = .4 * .4 * (3 - .8);
        expect(seen, `${direction} at ${px}, ${py}`).toBeCloseTo(Math.max(0, Math.min(1, (e * 1.28 - .14 - coordinate(px / 640, py / 360)) / .07 + .5)), 3);
      }
    }
  });

  it("lays the glow of a light leak over its own track, under the ones above it, and only during the join", async () => {
    const { timeline, at } = crossing({ type: "light", direction: "left" }), top = makeTrack("video", "Inset");
    top.clips.push(makeMediaClip("camera", 0, 3, 0, { transform: Transform.parse({ scale: .3 }) }));
    timeline.tracks.push(top);
    const drawn = (await at(.5))!;
    expect(drawn.map(layer => [layer.path.startsWith("data:image/png;base64,"), layer.blend, layer.w])).toEqual([[false, undefined, 640], [false, undefined, 640], [true, "screen", expect.closeTo(640 * 98 / 96)], [false, undefined, 192]]);
    expect(drawn[1]!.opacity).toBeCloseTo(.5, 5);
    expect((await at(-.2))!.map(layer => layer.blend)).toEqual([undefined, undefined]);
    top.clips = [makeMediaClip("camera", 0, 3, 0)];
    expect((await at(.5))!).toHaveLength(1);
  });

  it("leaves a transition to FFmpeg where that also blurs an edge inside the picture, or would cut it off twice", async () => {
    const drawn = async (type: "blur" | "whip" | "wipe" | "dip" | "zoom", changes: Parameters<typeof crossing>[1]) => !!await crossing({ type, direction: "left" }, changes).at(.4);
    const inset = { transform: Transform.parse({ scale: .5 }) }, shadow = { transform: Transform.parse({ scale: .5, shadow: true }) }, circle = { mask: ClipMask.parse({ shape: "circle" }) };
    expect(await Promise.all([drawn("blur", inset), drawn("zoom", inset), drawn("dip", shadow), drawn("dip", circle), drawn("whip", { keyframes: [{ time: 0, transform: { scale: 1.1 } }, { time: 1, transform: { scale: 1.4 } }] as never })]))
      .toEqual(Array(5).fill(true));
    expect(await Promise.all([drawn("blur", shadow), drawn("zoom", { transform: Transform.parse({ cornerRadius: .2 }) }), drawn("whip", circle), drawn("wipe", circle),
      drawn("blur", { keyframes: [{ time: 0, transform: { scale: .5 } }, { time: 1, transform: { scale: .6 } }] as never })])).toEqual(Array(5).fill(false));
  });

  it("draws plain colors as small pictures: as a clip with a place, a shape and a time, and as the background", async () => {
    on("win32");
    const { plan, timeline } = fixture(makeMediaClip("camera", 0, 3, 0, { transform: Transform.parse({ scale: .5 }) }));
    timeline.background = "#336699";
    const top = makeTrack("video", "Colors");
    top.clips.push({ id: "sheet", kind: "color", color: "#ff000080", opacity: .5, timelineIn: 1, timelineOut: 2, transform: Transform.parse({ scale: .5, x: .25, cornerRadius: .1 }) } as never);
    timeline.tracks.push(top);
    const shown = (await plan({ start: 29 / fps, count: 32 }))!.frames;
    expect(shown.map(layers => layers.length)).toEqual([2, ...Array(30).fill(3), 2]);
    expect(shown[0]![0]).toMatchObject({ x: 0, y: 0, w: width, h: height, opacity: 1 });
    expect(shown[1]![2]).toMatchObject({ x: 80, y: 22, w: 80, h: 44, opacity: expect.closeTo(.25, 2) });
    expect(shown[1]![2]!.radius).toBeCloseTo(4.4);
    const color = async (path: string) => {
      await writeFile(join(mediaRoot, "sheet.png"), Buffer.from(path.slice(path.indexOf(",") + 1), "base64"));
      return [...(await ff("-i", join(mediaRoot, "sheet.png"), "-frames:v", "1", "-pix_fmt", "rgb24", "-f", "rawvideo", "-")).subarray(0, 3)];
    };
    expect([await color(shown[1]![0]!.path), await color(shown[1]![2]!.path)]).toEqual([[51, 102, 153], [255, 0, 0]]);
    // An opaque sheet as large as the canvas hides everything under it.
    top.clips = [{ id: "sheet", kind: "color", color: "white", opacity: 1, timelineIn: 0, timelineOut: 2 } as never];
    expect((await plan())!.frames[0]).toHaveLength(1);
    timeline.background = "nobody's color";
    expect(await plan()).toBeUndefined();
    timeline.background = "black";
    expect(await plan({ outputHdr: "hlg" })).toBeUndefined();
    on("darwin");
    expect(await plan()).toBeDefined();
  });

  it("blurs and pixelates a clip in the pixels its file keeps, also when it keeps them on their side", async () => {
    on("linux");
    const clip = makeMediaClip("camera", 0, 3, 0), { project, plan } = fixture(clip);
    const parts = async () => (await plan())?.frames[0]?.[0]?.blur;
    clip.effects = [{ type: "blur", params: { sigma: 3 }, enabled: true }, { type: "pixelate", params: { left: .1, top: .2, right: .5, bottom: .9, blockSize: 7.6 }, enabled: true },
      { type: "spotBlur", params: { box: [.5, .5, 1, 1], strength: 9, cornerRadius: .2 }, enabled: true }, { type: "blur", params: {}, enabled: false }];
    expect(await parts()).toEqual([[0, 0, 160, 90, 3, 3, 2, 1, 1, 0, 0], [16, 18, 64, 62, 0, 0, 1, 0, 1, 0, 8], [80, 44, 80, 46, 9, 9, 2, 2, 1, expect.closeTo(9.2), 0]]);
    expect((await plan())!.hasAvcSource).toBe(false); // Not a picture to copy.
    await ff("-display_rotation", "-90", "-i", join(mediaRoot, "camera.mp4"), "-c", "copy", join(mediaRoot, "aside.mp4"));
    Object.assign(project.media[0]!, { path: "aside.mp4", width: height, height: width });
    clip.effects = [clip.effects[1]!];
    const [[x, y, w, h]] = (await parts())! as [number[]];
    // The top of the upright picture is the left of the stored one, seen from its right.
    expect([x, y, w, h]).toEqual([32, 90 - 8 - 36, 112, 36]);
    // Mirrored after that, the same part of the file is blurred. Mirrored before, it would be the part on the other side.
    const flip = { type: "flip", params: {}, enabled: true };
    clip.effects = [clip.effects[0]!, flip];
    expect(await parts()).toEqual([[x, y, w, h, 0, 0, 1, 0, 1, 0, 8]]);
    clip.effects.reverse();
    expect(await plan()).toBeUndefined();
    clip.effects = [flip, { type: "blur", params: {}, enabled: true }];
    expect(await parts()).toHaveLength(1);
    clip.effects = [{ type: "sharpen", params: { amount: 1 }, enabled: true }];
    expect(await parts()).toBeUndefined();
    clip.effects = [{ type: "blur", params: {}, enabled: true }];
    expect(await plan({ outputHdr: "hlg" })).toBeUndefined();
    on("darwin");
    expect(await plan()).toBeDefined();
    on("darwin", "x64");
    expect(await plan()).toBeUndefined();
  });

  it("checks photo orientation on the decoded image when the stream headers omit it", async () => {
    const { project, plan } = fixture(makeMediaClip("camera", 0, 1, 0));
    const jpeg = await ff("-i", join(mediaRoot, "picture.png"), "-c:v", "mjpeg", "-frames:v", "1", "-f", "image2pipe", "-");
    const name = "portrait.jpg";
    Object.assign(project.media[0]!, { kind: "image", path: name, fps: undefined });
    await writeFile(join(mediaRoot, name), jpeg);
    expect(await plan()).toBeDefined();
    // APP1 EXIF, little-endian TIFF with orientation 6 (90 degrees clockwise).
    const exif = Buffer.from("ffe1002245786966000049492a0008000000010012010300010000000600000000000000", "hex");
    await writeFile(join(mediaRoot, name), Buffer.concat([jpeg.subarray(0, 2), exif, jpeg.subarray(2)]));
    // It stands 50 pixels wide in the middle of the canvas, from pixel 54, the nearest even one.
    for (const platform of ["linux", "darwin"]) {
      on(platform);
      expect((await plan())!.frames[0]![0]).toMatchObject({ rotation: 90, w: 90, h: 50, x: 54 + 25 - 45, y: 45 - 25, sx: 0, sy: 0, sw: 1, sh: 1 });
    }
  });

  it("draws a photo that comes with a color profile", async () => {
    const { project, plan } = fixture(makeMediaClip("camera", 0, 1, 0));
    const png = await readFile(join(mediaRoot, "picture.png")), profile = Buffer.concat([Buffer.from("iCCPscreen\0\0"), deflateSync(Buffer.alloc(128))]);
    const size = Buffer.alloc(4), sum = Buffer.alloc(4), header = 8 + 25;
    size.writeUInt32BE(profile.length - 4);
    sum.writeUInt32BE(crc32(profile));
    await writeFile(join(mediaRoot, "profile.png"), Buffer.concat([png.subarray(0, header), size, profile, sum, png.subarray(header)]));
    Object.assign(project.media[0]!, { kind: "image", path: "profile.png", fps: undefined });
    for (const platform of ["linux", "darwin"]) {
      on(platform);
      expect(await plan()).toBeDefined();
    }
  });

  // Every sample says where in the upright picture it came from, so FFmpeg's own picture shows what the plan should have asked for.
  describe("where a clip's picture lands", () => {
    const upright = (x: number, y: number) => ({ luma: 100 + x / 2, blue: 113 + y / 3 });
    beforeAll(async () => {
      // Labelled as the colors it holds. Naming them for the encoder alone makes FFmpeg 9 convert the picture.
      const source = ["-f", "lavfi", "-i", "nullsrc=s=160x90:r=30:d=1,format=yuv444p,geq=lum=100+X/2:cb=113+Y/3:cr=128,format=yuv420p," +
        "setparams=colorspace=bt709:color_primaries=bt709:color_trc=bt709", "-c:v", "libx264", "-qp", "0"];
      await ff(...source, join(mediaRoot, "map-0.mp4"));
      // The same picture, stored on its side or upside down as a phone does, with the turn that brings it upright.
      for (const [turns, filter] of [[1, "transpose=cclock"], [2, "hflip,vflip"], [3, "transpose=clock"]] as const) {
        await ff(...source, "-vf", filter, join(mediaRoot, "side.mp4"));
        await ff("-display_rotation", String(-90 * turns), "-i", join(mediaRoot, "side.mp4"), "-c", "copy", join(mediaRoot, `map-${turns}.mp4`));
      }
    });

    /** What the planned layer shows at a pixel of the canvas: a place in the upright picture, or nothing. */
    function shown(layer: NativeLayer, turns: number, x: number, y: number) {
      const back = (degrees: number, dx: number, dy: number) => {
        const a = degrees * Math.PI / 180;
        return [dx * Math.cos(a) + dy * Math.sin(a), dy * Math.cos(a) - dx * Math.sin(a)] as const;
      };
      if (layer.mask) {
        const [mx, my, mw, mh, corner, degrees, , outside] = layer.mask, [dx, dy] = back(degrees, x + .5 - mx, y + .5 - my);
        const ex = Math.abs(dx) - mw + corner, ey = Math.abs(dy) - mh + corner;
        const inside = Math.hypot(Math.max(ex, 0), Math.max(ey, 0)) + Math.min(Math.max(ex, ey), 0) <= corner;
        if (inside === !!outside) return;
      }
      const [dx, dy] = back(layer.rotation ?? 0, x + .5 - layer.x - layer.w / 2, y + .5 - layer.y - layer.h / 2);
      let u = dx / layer.w + .5, v = dy / layer.h + .5;
      if (u < 0 || v < 0 || u > 1 || v > 1) return;
      if (layer.flipX) u = 1 - u;
      if (layer.flipY) v = 1 - v;
      u = layer.sx + layer.sw * u;
      v = layer.sy + layer.sh * v;
      const [a, b] = [[u, v], [1 - v, u], [1 - u, 1 - v], [v, 1 - u]][turns]!;
      return upright(a! * 160, b! * 90);
    }

    const zoom = [{ time: 0, ease: "easeInOut", transform: { x: -.1, scale: .6, rotation: -20 } }, { time: 1, ease: "linear", transform: { x: .2, y: .1, scale: 1.4, rotation: 100 } }] as const;
    const small = zoom.map(key => ({ ...key, transform: { ...key.transform, scale: key.transform.scale * .55 } }));
    it.each([
      ["as it is", {}],
      ["cropped, mirrored and small", { transform: { cropLeft: .3, cropTop: .1, flipX: true, scale: .7, x: .1, y: -.05 } }],
      ["turned by hand", { transform: { rotation: 33, scale: .9, cropRight: .25, flipY: true, x: -.07 } }],
      ["a quarter turn and a border", { transform: { rotation: -90, borderWidth: 24, x: .1 } }],
      ["moving and turning", { keyframes: [...zoom] }],
      ["moving, with a border and a crop", { transform: { borderWidth: 36, cropBottom: .2, flipX: true }, keyframes: small }],
      ["mirrored by an effect, then cropped", { effects: [{ type: "flip", params: {}, enabled: true }], transform: { cropLeft: .3, cropTop: .1, scale: .7, x: .1, y: -.05 } }],
      ["mirrored both ways and once more while it moves", { effects: [{ type: "flip", params: { horizontal: true, vertical: true }, enabled: true }], transform: { cropBottom: .2, flipX: true }, keyframes: [...zoom] }],
      ["cropped more and more while it turns", { keyframes: zoom.map((key, i) => ({ ...key, transform: { ...key.transform, cropLeft: i * .8, cropTop: i * .6 } })) }],
      ["behind a slanted wipe", { transform: { rotation: 15 }, mask: { shape: "linear", angle: 60, progress: .6 } }],
      ["outside a circle", { mask: { shape: "circle", centerX: .4, radius: .35, invert: true } }],
      ["in a rounded window that grows", { mask: { shape: "rect", cornerRadius: .4 }, keyframes: [{ time: 0, transform: {}, mask: { width: .1, height: .2 } }, { time: 1, transform: {}, mask: { width: .9, height: 1 } }] }],
    ] as [string, Partial<MediaClip>][])("agrees with FFmpeg: %s", async (_, changes) => {
      const clip = makeMediaClip("camera", 0, 1, 0);
      const { project, timeline, plan } = fixture(clip);
      if (changes.transform) clip.transform = Transform.parse(changes.transform);
      if (changes.mask) clip.mask = ClipMask.parse(changes.mask);
      if (changes.effects) clip.effects = changes.effects;
      if (changes.keyframes) clip.keyframes = changes.keyframes.map(key => TransformKeyframe.parse(key));
      for (const turns of [0, 1, 2, 3]) {
        Object.assign(project.media[0]!, { path: `map-${turns}.mp4`, duration: 1 });
        const graph = await buildFilterGraph(project, timeline, { start: .5, end: .5 + 1 / fps }, { mediaRoot, width, height, pictureOnly: true });
        const picture = await ff(...graph.args, "-frames:v", "1", "-pix_fmt", "yuv420p", "-f", "rawvideo", "-").finally(() => graph.cleanup());
        on("linux");
        const [layer] = (await plan({ start: .5, singleFrame: false }))!.frames[0]!;
        vi.unstubAllGlobals();
        let seen = 0, hidden = 0;
        for (let y = 5; y < height; y += 8) for (let x = 4; x < width; x += 8) {
          // Stay a few pixels from every edge, which both draw softly.
          const around = [[0, 0], [-4, 0], [4, 0], [0, -4], [0, 4], [-3, -3], [3, 3], [-3, 3], [3, -3]].map(([dx, dy]) => shown(layer!, turns, x + dx!, y + dy!));
          const luma = picture[y * width + x]!, blue = picture[width * height + (y >> 1) * width / 2 + (x >> 1)]!, at = `${turns} turns, pixel ${x}, ${y}`;
          if (around.every(place => !place)) {
            expect(luma, at).toBe(16);
            hidden++;
          } else if (around.every(place => place)) {
            expect(Math.abs(luma - around[0]!.luma), at).toBeLessThan(2.5);
            expect(Math.abs(blue - around[0]!.blue), at).toBeLessThan(2.5);
            seen++;
          }
        }
        expect(seen).toBeGreaterThan(20);
        expect(seen + hidden).toBeGreaterThan(100);
      }
    });
  });

  it("crops a photo at any pixel, as FFmpeg does once the photo is in the video's colors", async () => {
    on("linux");
    const clip = makeMediaClip("camera", 0, 1, 0), { project, timeline, plan } = fixture(clip);
    // One level brighter with every pixel to the right.
    await ff("-f", "lavfi", "-i", "nullsrc=s=160x90,geq=lum=40+X:cb=128:cr=128,scale=out_range=pc,format=yuvj420p", "-frames:v", "1", "-q:v", "1", join(mediaRoot, "ramp.jpg"));
    Object.assign(project.media[0]!, { kind: "image", path: "ramp.jpg", fps: undefined });
    for (const left of [4, 5, 7]) {
      clip.transform = Transform.parse({ cropLeft: left / 160, cropTop: 3 / 90 });
      const [layer] = (await plan({ start: .5 }))!.frames[0]!;
      const graph = await buildFilterGraph(project, timeline, { start: .5, end: .5 + 1 / fps }, { mediaRoot, width, height, pictureOnly: true });
      const picture = await ff(...graph.args, "-frames:v", "1", "-pix_fmt", "yuv420p", "-f", "rawvideo", "-").finally(() => graph.cleanup());
      const beside = Array.from({ length: 120 }, (_, i) => 20 + i).map(x => {
        const place = 160 * (layer!.sx + layer!.sw * (x + .5 - layer!.x) / layer!.w) - .5;
        return picture[45 * width + x]! - (40 + place);
      });
      expect(Math.abs(beside.reduce((sum, n) => sum + n, 0) / beside.length), `${left} pixels`).toBeLessThan(.3);
    }
  });

  it("casts the shadow of a still layer the same way however it is turned, and turns that of a moving one", async () => {
    on("linux");
    const clip = makeMediaClip("camera", 0, 1, 0), { plan } = fixture(clip);
    clip.transform = Transform.parse({ scale: .5, rotation: 90, borderWidth: 4, shadow: { offsetX: 30, offsetY: 0, blur: 12 } });
    const draw = async () => (await plan({ width: 1920, height: 1080 }))!.frames[0]![0]!;
    const still = await draw();
    expect(still).toMatchObject({ rotation: 90, border: 4 });
    expect(still.shadowStyle!.slice(0, 3)).toEqual([30, 0, 12]);
    // Zoomed in on, its border and shadow grow with it.
    clip.keyframes = [{ time: 0, ease: "linear", transform: { scale: .25 } }, { time: 1, ease: "linear", transform: { scale: .5 } }];
    const moving = await draw();
    expect(moving).toMatchObject({ rotation: 90, border: 2 });
    for (const [i, value] of [0, 15, 6].entries()) expect(moving.shadowStyle![i]).toBeCloseTo(value);
    // A moving crop is all FFmpeg draws of a clip.
    clip.keyframes[1]!.transform.cropLeft = .5;
    expect(await draw()).toMatchObject({ shadow: false });
    expect(await draw()).not.toHaveProperty("border");
  });

  it("only takes a turned or masked layer for a cover when it hides the whole canvas", async () => {
    on("linux");
    const { plan, timeline } = fixture(makeMediaClip("camera", 0, 1, 0));
    const over = makeMediaClip("camera", 1, 2, 0), top = makeTrack("video", "Top");
    top.clips.push(over);
    timeline.tracks.push(top);
    const layers = async (transform: Partial<Transform>, mask?: Partial<ClipMask>) => {
      over.transform = Transform.parse(transform);
      over.mask = mask && ClipMask.parse(mask);
      return (await plan())!.frames[0]!.length;
    };
    expect(await layers({ rotation: 180 })).toBe(1);
    expect(await layers({ rotation: 90 })).toBe(2);
    expect(await layers({ rotation: 90, scale: 1.8 })).toBe(1);
    expect(await layers({ rotation: 45, scale: 5 })).toBe(2);
    expect(await layers({}, { progress: 1 })).toBe(2);
    // Nothing is left of it, or nothing is taken away.
    expect(await layers({}, { shape: "circle", radius: 0 })).toBe(1);
    expect((await plan())!.frames[0]![0]!.time).toBe(0);
    expect(await layers({}, { shape: "circle", radius: 0, invert: true })).toBe(1);
    expect((await plan())!.frames[0]![0]!.time).toBe(1);
  });

  it("leaves a recording that is stored mirrored to FFmpeg, and draws one that the editor mirrored", async () => {
    const clip = makeMediaClip("camera", 0, 1, 0), { project, plan } = fixture(clip);
    await ff("-display_hflip", "-i", join(mediaRoot, "camera.mp4"), "-c", "copy", join(mediaRoot, "mirrored.mp4"));
    project.media[0]!.path = "mirrored.mp4";
    expect(await plan()).toBeUndefined();
    project.media[0]!.path = "camera.mp4";
    for (const transform of [{ rotation: 5 }, { flipX: true }, { flipY: true }]) {
      clip.transform = Transform.parse(transform);
      expect(await plan()).toBeDefined();
    }
  });

  it("keeps a section with a shape the helper draws in a file of its own, and every other where it was", () => {
    const moved = (changes: { transform?: Partial<Transform>; mask?: Partial<ClipMask>; keyframes?: MediaClip["keyframes"]; speedKeyframes?: MediaClip["speedKeyframes"]; freezeFrame?: true }, transitionIn?: MediaClip["transitionIn"], asset: Partial<MediaAsset> = {}) => {
      const { project, timeline } = fixture(makeMediaClip("camera", 0, 1, 0), makeMediaClip("camera", 2, 4, 1, { transitionIn, keyframes: changes.keyframes, speedKeyframes: changes.speedKeyframes, freezeFrame: changes.freezeFrame,
        transform: Transform.parse(changes.transform ?? {}), mask: changes.mask && ClipMask.parse(changes.mask) }));
      Object.assign(project.media[0]!, asset);
      const media = new Map(project.media.map(asset => [asset.id, asset])), range = { start: 1, end: 2 }, planned = planTransitions(timeline, media, fps);
      const format = { quality: "preview", encoder: "h264-native-sdr-v1", pictureOnly: true, captionRenderer: "chrome" } as const;
      return segmentInfo(project, planned.timeline, range, mediaRoot, format, mediaRoot, media, planned).key !== segmentKey(project, timeline, range, format);
    };
    const zoom = [{ time: 0, transform: { scale: .5 } }, { time: 1, transform: { scale: .8 } }], push = { type: "push", duration: .4, direction: "left" } as const;
    expect([moved({ transform: { rotation: 5 } }), moved({ transform: { flipY: true } }), moved({ mask: { shape: "circle" } }), moved({ keyframes: zoom }, push),
      moved({ keyframes: [zoom[0]!, { time: 1, transform: { rotation: 90 } }] }), moved({ transform: { shadow: true }, keyframes: zoom })]).toEqual(Array(6).fill(true));
    // The Mac's helper drew these before, but not their edges the way FFmpeg does.
    expect([moved({ transform: { borderWidth: 4 } }), moved({ transform: { cornerRadius: .1 } }), moved({}, undefined, { hasAlpha: true })]).toEqual([true, true, true]);
    // Nor a shadow, which showed through a card that was half faded.
    expect(moved({ transform: { x: .1, shadow: true } })).toBe(true);
    // Nor a clip that an effect mirrors.
    expect(usesLook([{ type: "flip", params: {}, enabled: true }], undefined)).toBe(true);
    expect(usesLook([{ type: "flip", params: {}, enabled: true }, { type: "sharpen", params: {}, enabled: true }], undefined)).toBe(false);
    // Nor a clip whose speed changes, unless it is frozen on one picture.
    const speedKeyframes = [{ time: 0, speed: 2, ease: "linear" as const }];
    expect([moved({ speedKeyframes }), moved({ speedKeyframes, freezeFrame: true })]).toEqual([true, false]);
    expect([moved({}), moved({ keyframes: zoom }), moved({}, push), moved({}, undefined, { hasAlpha: true, kind: "image", path: "picture.png" })]).toEqual(Array(4).fill(false));
  });

  it("draws the sections of a slowed clip that moves again, which FFmpeg started with nothing", () => {
    on("darwin");
    const again = (changes: Partial<MediaClip>, from = 2.01) => {
      const { project, timeline } = fixture(makeMediaClip("camera", 0, 1, 0), makeMediaClip("camera", from, 3, 1, changes));
      const key = (previousColors: boolean) => segmentKey(project, timeline, { start: 0, end: 2 }, { quality: "preview", pictureOnly: true, previousColors });
      return key(true) !== key(false);
    };
    const speedKeyframes = [{ time: 0, speed: .4, ease: "linear" as const }], keyframes = [0, 1].map(time => ({ time, ease: "linear" as const, transform: { scale: 1 + time * .2 } }));
    expect([again({ speedKeyframes, keyframes }), again({ speedKeyframes }), again({ keyframes })]).toEqual([true, false, false]);
    // One that starts at the very time of a picture had it there.
    expect(again({ speedKeyframes, keyframes }, 2)).toBe(false);
  });

  it("rejects a non-709 picture matrix and a recording that lost its declared alpha", async () => {
    const { project, plan } = fixture(makeMediaClip("camera", 0, 1, 0));
    const camera = project.media[0]!;
    camera.hasAlpha = true;
    expect(await plan()).toBeUndefined();
    camera.hasAlpha = false;
    await ff("-i", join(mediaRoot, "camera.mp4"), "-c:v", "copy", "-bsf:v", "h264_metadata=matrix_coefficients=9",
      join(mediaRoot, "matrix.mp4"));
    camera.path = "matrix.mp4";
    expect(await plan()).toBeUndefined();
  });

  it("reads footage that names no colour as players do, by the recording's size, from its preview copy too", async () => {
    on("linux");
    const { project, plan } = fixture(makeMediaClip("camera", 0, 1, 0));
    const camera = project.media[0]!;
    await ff("-f", "lavfi", "-i", "nullsrc=s=160x90:r=30:d=1", "-c:v", "libx264", join(mediaRoot, "unnamed.mp4"));
    camera.path = "unnamed.mp4";
    expect((await plan())!.frames[0]![0]).toHaveProperty("look");
    on("darwin", "x64"); // Apple's engine needs an Apple chip for the table that brings Rec. 601 to the video's colours.
    expect(await plan()).toBeUndefined();
    // The preview copy of an HD recording is as small, and names no more than the recording does.
    Object.assign(camera, { width: 1920, height: 1080 });
    for (const platform of ["linux", "darwin"]) {
      on(platform, "x64");
      expect((await plan({ pictureSource: async () => ({ file: join(mediaRoot, "unnamed.mp4"), start: 0 }) }))!.frames[0]![0]).not.toHaveProperty("look");
    }
  });

  it("keeps a transparent logo but defers shadows based on its silhouette", async () => {
    const clip = makeMediaClip("camera", 0, 1, 0);
    const { project, plan } = fixture(clip);
    await ff("-f", "lavfi", "-i", "color=red@0.5:s=160x90,format=rgba", "-frames:v", "1", "-update", "1",
      join(mediaRoot, "transparent.png"));
    Object.assign(project.media[0]!, { kind: "graphic", path: "transparent.png", hasAlpha: true, fps: undefined });
    expect((await plan())?.frames[0]).toHaveLength(1);
    clip.transform = Transform.parse({ shadow: true });
    expect(await plan()).toBeUndefined();
  });

  // Some cameras' frames contradict the file's own colour (`repairYuvTags`), which the reference path repairs.
  it.each(["darwin", "win32", "linux"])("reads ProRes 4444 on %s, but not with contradictory frame tags", async platform => {
    on(platform);
    const { project, plan } = fixture(makeMediaClip("camera", 0, 1, 0));
    const read = async (name: string, ...tags: string[]) => {
      await ff("-f", "lavfi", "-i", "testsrc2=s=160x90:r=30:d=1,setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709", "-pix_fmt", "yuv444p12le", "-c:v", "prores_ks", "-profile:v", "4444", ...tags, join(mediaRoot, name));
      project.media[0]!.path = name;
      return plan();
    };
    expect(await read("camera.mov")).toBeDefined();
    expect(await read("contradictory.mov", "-bsf:v", "prores_metadata=color_primaries=0:color_trc=0:colorspace=0")).toBeUndefined();
  });

  it("without colour tables draws an HDR recording from its preview copy, which is ordinary video, and a Log recording not at all", async () => {
    on("darwin", "x64");
    const { project, plan } = fixture(makeMediaClip("camera", 0, 1, 0));
    const asset = project.media[0]!, reasons: string[] = [];
    // The recording itself, which the engine can't bring to ordinary colour, and its copy.
    asset.path = "hlg.mp4";
    asset.color = { hdr: "hlg", primaries: "bt2020", transfer: "arib-std-b67", bitDepth: 10 };
    const pictureSource = async () => ({ file: join(mediaRoot, "camera.mp4"), start: 0 });
    const ask = (changes?: Partial<NativePlanOptions>) => plan({ onFallback: reason => reasons.push(reason), ...changes });
    expect((await ask({ pictureSource }))?.frames[0]?.[0]).toMatchObject({ path: join(mediaRoot, "camera.mp4"), opacity: 1 });
    expect((await ask({ pictureSource }))?.frames[0]?.[0]).not.toHaveProperty("tenBit");
    expect(await ask()).toBeUndefined();
    expect(await ask({ pictureSource: async () => undefined })).toBeUndefined();
    // In an HDR video a copy in ordinary colour would be the wrong picture.
    expect(await ask({ pictureSource, outputHdr: "pq" })).toBeUndefined();
    asset.color = { log: "slog3", bitDepth: 8 } as typeof asset.color;
    expect(await ask({ pictureSource })).toBeUndefined();
    expect(reasons).toEqual(Array(4).fill("HDR or log"));
  });

  describe("a recording whose pictures come at no even rate", () => {
    /** A phone's clock: ticks early or late, and pictures that never came. The screen's: nothing new for most of a second. A camera's, in whole milliseconds. */
    const clocks = { phone: "settb=1/600,setpts='floor((N+floor((N+11)/16))*20.4)+mod(N*7,3)'", screen: "settb=1/600,setpts='N*20+400*floor(N/9)'",
      rounded: "settb=1/1000,setpts='round(N*1001/30)'" };
    const pictures: Record<string, { ticks: number[]; asset: Partial<MediaAsset> }> = {};
    beforeAll(async () => {
      const make = async (name: string, clock: keyof typeof clocks, shade = "40+N", ...options: string[]) => {
        await ff("-f", "lavfi", "-i", `nullsrc=s=160x90:r=30:d=${clock === "rounded" ? 6 : 4},geq=lum=${shade}:cb=128:cr=128`, "-vf", clocks[clock], "-fps_mode", "passthrough",
          "-enc_time_base", "1/600", "-video_track_timescale", "600", "-c:v", "libx264", "-qp", "0", "-g", "20", "-bf", "0", ...options, join(mediaRoot, name));
      };
      await make("phone.mov", "phone");
      await make("reordered.mp4", "phone", "40+N", "-bf", "3", "-b_strategy", "0");
      await make("screen.mp4", "screen");
      await make("white.mov", "phone", "235");
      await make("rounded.mp4", "rounded", "40+N", "-enc_time_base", "1/1000", "-video_track_timescale", "90000");
      // The sound starts first. A copy keeps each picture's time, on a clock of its own.
      await ff("-f", "lavfi", "-i", "sine=d=4", "-itsoffset", "0.21", "-i", join(mediaRoot, "phone.mov"), "-map", "1:v", "-map", "0:a", "-c:v", "copy", join(mediaRoot, "late.mp4"));
      await ff("-i", join(mediaRoot, "phone.mov"), "-vf", "scale=96:54", "-fps_mode", "passthrough", "-enc_time_base", "1/600", "-c:v", "libx264", "-qp", "0", join(mediaRoot, "copy.mp4"));
      await ff("-i", join(mediaRoot, "phone.mov"), "-c", "copy", "-movflags", "frag_keyframe+empty_moov", join(mediaRoot, "fragments.mp4"));
      for (const name of ["camera.mp4", "phone.mov", "reordered.mp4", "screen.mp4", "white.mov", "rounded.mp4", "late.mp4", "copy.mp4"]) {
        const probe = await probeMedia(join(mediaRoot, name)), [, scale] = probe.videoTimeBase!.split("/").map(Number);
        const { stdout } = await runCapture(resolveFfprobe(), ["-v", "error", "-select_streams", "v:0", "-show_entries", "packet=pts", "-of", "csv=p=0", join(mediaRoot, name)]);
        pictures[name] = { ticks: stdout.toString().split("\n").filter(Boolean).map(line => parseInt(line) / scale!).sort((a, b) => a - b),
          asset: { path: name, fps: probe.fps, duration: probe.videoStart! + probe.videoDuration!, previewClock: probe.previewClock } };
      }
    });
    /** Slow, then fast, with a step in it, then slow again. */
    const ramp = [{ time: 0, speed: .4, ease: "easeInOut" as const }, { time: .8, speed: 2.6, ease: "hold" as const }, { time: 1.7, speed: 1.3, ease: "linear" as const }, { time: 2.6, speed: .5, ease: "easeOut" as const }];
    const zoom = [0, 2].map(time => ({ time, ease: "linear" as const, transform: { scale: 1.1 + time * .1 } }));
    /** The pictures the plan asks for and the ones FFmpeg draws, over a section. */
    const both = async (name: string, clip: Parameters<typeof makeMediaClip>[4] & { in: number; out: number; at?: number }, section: { start?: number; count: number; rate?: number }, inputs?: Pick<NativePlanOptions, "pictureSource">) => {
      const { in: from, out, at = 0, ...changes } = clip, { project, plan, reference } = fixture(makeMediaClip("camera", from, out, at, changes));
      project.settings.fps = section.rate ?? fps;
      delete project.media[0]!.previewClock;
      Object.assign(project.media[0]!, pictures[name]!.asset);
      const start = (section.start ?? 0) / project.settings.fps, reasons: string[] = [];
      const made = await plan({ start, count: section.count, onFallback: reason => reasons.push(reason), ...inputs });
      expect(reasons).toEqual([]);
      const layers = made!.frames.map(([layer]) => layer);
      // The engine is told a picture's own time, or to count on from the first one after a moment.
      const picture = ({ path, time, seek, step = 0 }: NativeLayer) => pictures[basename(path)]!.ticks.findIndex(tick => seek ? tick > time - 1e-6 : Math.abs(tick - time) < 1e-6) + (seek ? step : 0);
      return { layers, ours: layers.map(layer => layer ? picture(layer) : -24), theirs: await reference(start, section.count, inputs) };
    };

    it.each([
      ["at its own speed", "phone.mov", { in: .5137, out: 2.4 }, { count: 60 }],
      ["with its pictures stored in another order", "reordered.mp4", { in: 1.0333, out: 2.6 }, { start: 11, count: 45 }],
      ["slowed down", "phone.mov", { in: .7, out: 1.4, speed: .37 }, { start: 7, count: 55 }],
      ["sped up, placed between two frames", "phone.mov", { in: .2, out: 3.9, speed: 1.9, at: .613 }, { start: 10, count: 70 }],
      ["at the rate of a film", "phone.mov", { in: .41, out: 2.2, at: .1 }, { count: 45, rate: 24_000 / 1001 }],
      ["on more frames than it has pictures", "reordered.mp4", { in: 1.21, out: 2, at: .05 }, { count: 52, rate: 60 }],
      ["from the middle of a long gap", "screen.mp4", { in: .55, out: 3.3 }, { count: 90 }],
      ["moving, over long gaps", "screen.mp4", { in: .3, out: 3, at: .21, keyframes: [{ time: 0, ease: "linear", transform: { scale: 1.1 } }, { time: 2, ease: "linear", transform: { scale: 1.3 } }] }, { count: 90 }],
      ["when its sound starts first", "late.mp4", { in: .3, out: 2.4 }, { count: 63 }],
      ["while its speed changes", "phone.mov", { in: .31, out: 3.3, at: .21, speedKeyframes: ramp }, { start: 9, count: 60 }],
      ["while its speed changes and it moves", "reordered.mp4", { in: .5137, out: 3.1, speedKeyframes: ramp, keyframes: zoom }, { start: 17, count: 45, rate: 30_000 / 1001 }],
      ["while its speed changes, over long gaps", "screen.mp4", { in: .1, out: 4, speedKeyframes: ramp }, { count: 70, rate: 24 }],
      ["while the speed of a recording with an even clock changes", "camera.mp4", { in: .4, out: 3.217, at: .1, speedKeyframes: ramp }, { start: 5, count: 80, rate: 60 }],
      ["at one speed that is written as a change", "camera.mp4", { in: 1, out: 3.2, speedKeyframes: [{ time: 0, speed: 1.7, ease: "linear" }] }, { count: 38 }],
    ] as const)("puts the picture on each frame that FFmpeg does: %s", async (_, name, clip, section) => {
      const { ours, theirs } = await both(name, clip as Parameters<typeof both>[1], section);
      expect(new Set(ours).size).toBeGreaterThan(8);
      expect(ours).toEqual(theirs);
    });

    it("keeps the last picture of a clip that starts further on in a section and runs to its end", async () => {
      // The video runs at the recording's own rate and the clip was cut on one of its pictures. So nothing puts the pictures on the
      // video's frames, and each comes a hair before its own.
      const { asset } = pictures["rounded.mp4"]!, rate = asset.fps!, { previewClock } = asset;
      try {
        // Whether it passes for even depends on the FFmpeg that wrote it.
        for (asset.previewClock of [previewClock, undefined]) for (const [first, at, count] of [[15, 60, 120], [31, 62, 102], [20, 45, 120]] as const) {
          const { ours, theirs } = await both("rounded.mp4", { in: first / rate, out: 170 / rate, at: at / rate }, { count, rate });
          if (asset.previewClock) expect(theirs.at(-1)).toBe(first + count - 1 - at);
          expect(ours).toEqual(theirs);
        }
      } finally { asset.previewClock = previewClock; }
    });

    it("reads a preview copy by the copy's own clock", async () => {
      const file = join(mediaRoot, "copy.mp4"), { layers, ours, theirs } = await both("phone.mov", { in: .5137, out: 2.4 }, { count: 60 }, { pictureSource: async () => ({ file, start: 0 }) });
      expect(new Set(layers.flatMap(layer => layer ? basename(layer.path) : []))).toEqual(new Set(["copy.mp4"]));
      expect(ours).toEqual(theirs);
    });

    it("shows the picture FFmpeg does in a paused preview and in a freeze frame", async () => {
      for (const start of [3, 20, 44]) {
        const { ours, theirs } = await both("phone.mov", { in: .5137, out: 2.4 }, { start, count: 1 });
        expect(ours).toEqual(theirs);
      }
      for (const changes of [{}, { reverse: true }, { speedKeyframes: ramp }]) {
        const { ours, theirs } = await both("reordered.mp4", { in: 1.31, out: 1.9, freezeFrame: true, ...changes }, { count: 12 });
        expect(new Set(ours).size).toBe(1);
        expect(ours).toEqual(theirs);
      }
    });

    it("stops at the picture a clip shows there while its speed changes", async () => {
      for (const name of ["camera.mp4", "phone.mov"]) for (const keyframes of [undefined, zoom]) for (const start of [2, 31, 64]) {
        const { ours, theirs } = await both(name, { in: .31, out: 3.3, speedKeyframes: ramp, keyframes }, { start, count: 1 });
        expect(ours, `${name} at ${start}`).toEqual(theirs);
      }
    });

    it("starts every section of a slowed clip that moves with a picture", async () => {
      const slow = [{ time: 0, speed: .2, ease: "linear" as const }, { time: .6, speed: .35, ease: "linear" as const }];
      for (const name of ["camera.mp4", "phone.mov"]) for (const start of [0, 13, 28, 44]) {
        const { ours, theirs } = await both(name, { in: .52, out: 1.3, speedKeyframes: slow, keyframes: zoom }, { start, count: 8 });
        expect(Math.min(...theirs), `${name} at ${start}: ${theirs}`).toBeGreaterThan(0);
        expect(ours).toEqual(theirs);
      }
    });

    it.each([["still", {}], ["moving", { keyframes: [0, 1].map(time => ({ time, ease: "linear" as const, transform: { scale: 1 + time * .2 } })) }], ["frozen", { freezeFrame: true }],
      ["ramped", { speedKeyframes: ramp }], ["ramped and moving", { speedKeyframes: ramp, keyframes: zoom }]])(
      "fades a %s layer on the clock FFmpeg fades it on", async (_, changes) => {
        for (const section of [{ count: 40 }, { start: 5, count: 1 }]) {
          const { layers, theirs } = await both("white.mov", { in: .62, out: 1.9, at: .03, videoFadeIn: .31, videoFadeOut: .47, ...changes }, section);
          expect(layers.some(layer => layer && layer.opacity < 1)).toBe(true);
          // White is 219 steps above black. The reference counts them from 40.
          for (const [i, layer] of layers.entries()) expect(Math.abs((layer?.opacity ?? 0) * 219 - 24 - theirs[i]!), `frame ${i}`).toBeLessThanOrEqual(1.5);
        }
      });

    // Before 7.1 FFmpeg forgot when such a layer's last picture ends, and what is under it showed until the cut.
    it.each([["rounded corners", { cornerRadius: .2 }], ["a shadow", { shadow: true }], ["a border", { borderWidth: 6, borderColor: "#336699" }]])(
      "keeps the last picture of a clip with %s up until the cut", async (_, finish) => {
        const { ours, theirs } = await both("screen.mp4", { in: 0, out: .9, transform: Transform.parse({ scale: .8, ...finish }) }, { count: 27 });
        expect(ours).toEqual([...Array(9).keys(), ...Array(18).fill(8)]);
        // A shadow takes a little off the picture's own shades.
        for (const [i, shade] of theirs.entries()) expect(Math.abs(shade - ours[i]!), `frame ${i}: ${theirs}`).toBeLessThanOrEqual(2);
        expect(new Set(theirs.slice(8)).size).toBe(1);
      });

    it("leaves it to FFmpeg when only the pictures themselves know their times", async () => {
      const { project, plan } = fixture(makeMediaClip("camera", 0, 3, 0)), onFallback = vi.fn();
      delete project.media[0]!.previewClock;
      Object.assign(project.media[0]!, { path: "fragments.mp4", fps: pictures["phone.mov"]!.asset.fps });
      expect(await plan({ count: 2, onFallback })).toBeUndefined();
      expect(onFallback.mock.calls).toEqual([["uneven frame rate"]]);
    });
  });

  it.each(["darwin", "win32", "linux"])("mixes a blended layer with what is under it on %s, starting on the very pixel FFmpeg does", async platform => {
    on(platform);
    const { plan, timeline } = fixture(makeMediaClip("camera", 0, 1, 0));
    const over = makeMediaClip("camera", 1, 2, 0), top = makeTrack("video", "Light");
    top.clips.push(over);
    timeline.tracks.push(top);
    for (const blendMode of ["screen", "multiply", "overlay", "add"] as const) {
      over.blendMode = blendMode;
      expect((await plan())?.frames[0]?.map(layer => layer.blend)).toEqual([undefined, blendMode]);
    }
    over.blendMode = "normal"; // As large as the canvas and opaque, it hides the camera.
    expect((await plan())?.frames[0]?.map(layer => layer.blend)).toEqual([undefined]);
    // FFmpeg starts an ordinary layer on a whole chroma sample, but mixes a blended one in RGB, which has none.
    over.transform = Transform.parse({ scale: .5, x: .02 });
    expect((await plan())?.frames[0]?.at(-1)?.x).toBe(42);
    over.blendMode = "screen";
    expect((await plan())?.frames[0]?.at(-1)).toMatchObject({ x: 43, blend: "screen" });
    expect(await plan({ outputHdr: "hlg" })).toBeUndefined();
    on("darwin", "x64"); // Apple's engine needs an Apple chip for it.
    expect(await plan()).toBeUndefined();
  });

  it("does not expose clipped pixels when a push moves an animated canvas", async () => {
    on("linux");
    const first = makeMediaClip("camera", 0, 1, 0);
    const second = makeMediaClip("camera", 2, 3, 1, { transitionIn: { type: "push", duration: .4, direction: "left" } });
    const { plan } = fixture(first, second);
    expect((await plan({ start: 1 }))?.frames[0]?.map(l => l.x)).toEqual([-80, 80]);
    second.keyframes = [{ time: 0, transform: { scale: 1.2 } }, { time: 1, transform: { scale: 1.5 } }];
    // Halfway, the zoomed shot is seen through the canvas as it lies then, with its left edge in the middle.
    const [, zoomed] = (await plan({ start: 1 }))!.frames[0]!;
    expect(zoomed!.x).toBeLessThan(70);
    expect(zoomed!.mask).toEqual([160, 45, 80, 45, 0, 0, .001, 0]);
    second.mask = { shape: "circle", invert: false, feather: 0 };
    expect(await plan({ start: 1 })).toBeUndefined();
  });

  it("keeps an image on its first frame and never reads a graded or missing layer as ordinary SDR", async () => {
    const clip = makeMediaClip("camera", 0, 4, 0);
    const { project, plan, timeline } = fixture(clip);
    const asset = project.media[0]!;
    Object.assign(asset, { kind: "image", path: "picture.png", fps: undefined });
    expect((await plan({ start: 2, count: 4 }))?.frames.map(f => f[0]!.time)).toEqual([0, 0, 0, 0]);
    asset.color = { log: "S-Log3" };
    expect(await plan()).toBeUndefined();
    asset.color = undefined;
    asset.path = "missing.mp4";
    expect(await plan()).toBeUndefined();
    timeline.tracks[0]!.hidden = true;
    expect((await plan())?.frames).toEqual([[]]);
  });
});
