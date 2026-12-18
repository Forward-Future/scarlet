import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { applyOps, createProject, emptyTimeline, makeMediaClip, makeTrack, Transform, type MediaClip } from "@scarlet/timeline";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { resolveFfmpeg, resolveFfprobe, runCapture } from "./exec.js";
import { buildFilterGraph } from "./graph.js";
import { easeExpr, pictureEase } from "./graphTransform.js";
import { nativePlan, type NativeLayer, type NativePlanOptions } from "./nativePlan.js";
import { probeMedia, probeToAssetFields } from "./probe.js";
import { planTransitions } from "./transitions.js";

const width = 160, height = 90, fps = 30;
let mediaRoot: string;
const ff = async (...args: string[]) => (await runCapture(resolveFfmpeg(), ["-v", "error", ...args])).stdout;
beforeAll(async () => {
  mediaRoot = await mkdtemp(join(tmpdir(), "scarlet-native-plan-"));
  // Each frame's exact identity can be recovered from a single luma sample.
  await ff("-f", "lavfi", "-i", "nullsrc=s=160x90:r=30:d=5,geq=lum=40+N:cb=128:cr=128,setparams=range=tv:colorspace=bt709",
    "-c:v", "libx264", "-threads", "1", "-qp", "0", "-bf", "0", join(mediaRoot, "camera.mp4"));
  await ff("-i", join(mediaRoot, "camera.mp4"), "-frames:v", "1", "-update", "1", join(mediaRoot, "picture.png"));
});
afterAll(async () => { await rm(mediaRoot, { recursive: true, force: true }); });

function fixture(...clips: MediaClip[]) {
  const project = createProject("Native", { width, height, fps });
  project.media.push({ id: "camera", kind: "video", name: "Camera", path: "camera.mp4", width, height,
    hasAudio: false, hasAlpha: false, duration: 5, fps, previewClock: { frameRate: "30/1", startPts: 0, videoStart: 0 } });
  const timeline = emptyTimeline(project.id);
  timeline.tracks[0]!.clips = clips;
  const plan = (changes?: Partial<NativePlanOptions>) =>
    nativePlan(project, timeline, { width, height, start: 0, count: 1, format: "bgra", mediaRoot, ...changes });
  const reference = async (start: number, count: number) => {
    const graph = await buildFilterGraph(project, timeline, { start, end: start + count / project.settings.fps },
      { mediaRoot, width, height, pictureOnly: true, singleFrame: count === 1 });
    try {
      const pixels = await ff(...graph.args, "-frames:v", String(count), "-pix_fmt", "yuv420p", "-f", "rawvideo", "-");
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

  it.each(["photo", "held frame"])("keeps a %s up to a cut between two frames, as FFmpeg does", async kind => {
    for (const [start, end] of [[5, 15.35], [5.3, 15.1]] as const) {
      const still = makeMediaClip(kind === "photo" ? "photo" : "camera", 1, 1 + (end - start) / fps, start / fps, { freezeFrame: kind !== "photo" || undefined });
      const { project, plan, reference } = fixture(still, makeMediaClip("camera", 2.01, 4, end / fps));
      project.media.push({ id: "photo", kind: "image", name: "Photo", path: "picture.png", width, height, hasAlpha: false });
      for (const [from, count] of [[0, 20], [15, 5], [15, 1]] as const) {
        const planned = (await plan({ start: from / fps, count }))?.frames.map(frame => expectedFrame(frame[0]));
        // As a PNG the picture is two shades darker.
        expect(planned).toEqual((await reference(from / fps, count)).map(shade => shade === -2 ? 0 : shade));
        // Frame 15 is the still's, and the next clip starts on frame 16.
        expect(planned![15 - from]).toBe(kind === "photo" ? 0 : 30);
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
    expect(onFallback).toHaveBeenCalledExactlyOnceWith("spotBlur");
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
    const first = makeMediaClip("camera", 0, 1, 0);
    const second = makeMediaClip("camera", 2, 3, 1, { transitionIn: { type: "dissolve", duration: .4, direction: "left" } });
    const { plan } = fixture(first, second);
    const layers = (await plan({ start: 1 }))!.frames[0]!;
    expect(layers).toHaveLength(2);
    expect(layers[1]!.opacity).toBeCloseTo(.5);
    first.mask = { shape: "rect", x: .75, y: .5, width: .5, height: 1, invert: false, feather: 0 };
    expect((await plan())?.frames[0]?.[0]).toMatchObject({ x: 80, w: 80, sx: .5, sw: .5 });
    first.mask.feather = .1;
    expect(await plan()).toBeUndefined();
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

  it.each(["dip", "light", "burn", "pack", "wipe", "blur"] as const)(
    "defers an active %s transition, including when its own clips are covered", async type => {
      const first = makeMediaClip("camera", 0, 1, 0);
      const second = makeMediaClip("camera", 2, 3, 1, { transitionIn: {
        type, duration: .4, direction: "left", ...(type === "pack" && { packId: "sting", packMode: "alpha" as const }),
      } });
      // A join overlay applies after the other pictures on the track have been drawn.
      const { plan } = fixture(first, second, makeMediaClip("camera", 3, 5, 0));
      expect(await plan({ start: .4 })).toBeDefined();
      for (const start of [.9, 1.1]) expect(await plan({ start })).toBeUndefined();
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
    expect(await plan()).toBeUndefined();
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

  it("takes footage that names no colour only when players read it as HD", async () => {
    const { project, plan } = fixture(makeMediaClip("camera", 0, 1, 0));
    const camera = project.media[0]!;
    await ff("-f", "lavfi", "-i", "nullsrc=s=160x90:r=30:d=1", "-c:v", "libx264", join(mediaRoot, "unnamed.mp4"));
    camera.path = "unnamed.mp4";
    expect(await plan()).toBeUndefined();
    // The preview copy of an HD recording is as small, and names no more than the recording does.
    Object.assign(camera, { width: 1920, height: 1080 });
    expect(await plan({ pictureSource: async () => ({ file: join(mediaRoot, "unnamed.mp4"), start: 0 }) })).toBeDefined();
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

  // Only Metal decodes ProRes 4444. Some cameras' frames contradict the file's own colour (`repairYuvTags`), which the reference path repairs.
  it.runIf(process.platform === "darwin")("leaves a ProRes file with contradictory frame tags to the reference path", async () => {
    const { project, plan } = fixture(makeMediaClip("camera", 0, 1, 0));
    const read = async (name: string, ...tags: string[]) => {
      await ff("-f", "lavfi", "-i", "testsrc2=s=160x90:r=30:d=1,setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709", "-pix_fmt", "yuv444p12le", "-c:v", "prores_ks", "-profile:v", "4444", ...tags, join(mediaRoot, name));
      project.media[0]!.path = name;
      return plan();
    };
    expect(await read("camera.mov")).toBeDefined();
    expect(await read("contradictory.mov", "-bsf:v", "prores_metadata=color_primaries=0:color_trc=0:colorspace=0")).toBeUndefined();
  });

  it("does not expose clipped pixels when a push moves an animated canvas", async () => {
    const first = makeMediaClip("camera", 0, 1, 0);
    const second = makeMediaClip("camera", 2, 3, 1, { transitionIn: { type: "push", duration: .4, direction: "left" } });
    const { plan } = fixture(first, second);
    expect((await plan({ start: 1 }))?.frames[0]?.map(l => l.x)).toEqual([-80, 80]);
    second.keyframes = [{ time: 0, transform: { scale: 1.2 } }, { time: 1, transform: { scale: 1.5 } }];
    expect(await plan({ start: 1 })).toBeUndefined();
  });

  it("keeps an image on its first frame and never reads a rotated, graded or missing layer as ordinary SDR", async () => {
    const clip = makeMediaClip("camera", 0, 4, 0);
    const { project, plan, timeline } = fixture(clip);
    const asset = project.media[0]!;
    Object.assign(asset, { kind: "image", path: "picture.png", fps: undefined });
    expect((await plan({ start: 2, count: 4 }))?.frames.map(f => f[0]!.time)).toEqual([0, 0, 0, 0]);
    clip.transform = Transform.parse({ rotation: 10 });
    expect(await plan()).toBeUndefined();
    clip.transform = undefined;
    asset.color = { log: "S-Log3" };
    expect(await plan()).toBeUndefined();
    asset.color = undefined;
    asset.path = "missing.mp4";
    expect(await plan()).toBeUndefined();
    timeline.tracks[0]!.hidden = true;
    expect((await plan())?.frames).toEqual([[]]);
  });
});
