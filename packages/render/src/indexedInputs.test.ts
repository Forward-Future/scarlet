import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it } from "vitest";
import { createProject, timelineFromKeepRanges } from "@scarlet/timeline";
import { buildFilterGraph, extractFrame, probeMedia, probeToAssetFields, renderRange, resolveFfmpeg, runCapture } from "./index.js";
import type { GraphOptions } from "./graph.js";
import type { ProbeResult } from "./probe.js";
import type { MediaClip } from "@scarlet/timeline";

it("recognizes a frame-aligned unaltered delivery picture and keeps all other pictures in the compositor", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-direct-picture-"));
  try {
    const file = join(dir, "camera.mp4"), fps = 30000 / 1001;
    await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=30000/1001:d=1",
      "-vf", "setparams=range=tv:colorspace=bt709", "-c:v", "libx264", "-preset", "ultrafast", "-threads", "1", file]);
    const probe = await probeMedia(file);
    const project = createProject("Original picture", { width: 320, height: 180, fps });
    project.media.push({ id: "cam", path: file, name: "Camera", kind: "video", ...probeToAssetFields(probe) });
    const cut = timelineFromKeepRanges(project.id, "cam", [{ start: 2 / fps, end: 29 / fps }]);
    const range = { start: 4 / fps, end: 19 / fps };
    const original = cut.tracks[0]!.clips[0] as MediaClip;
    async function direct(patch: Partial<ProbeResult> = {}, clip: Partial<MediaClip> = {}) {
      cut.tracks[0]!.clips[0] = { ...original, ...clip };
      const graph = await buildFilterGraph(project, cut, range, { mediaRoot: dir, pictureOnly: true, directPicture: true,
        probes: new Map([["cam", { ...probe, ...patch }]]) });
      try { return graph.directPicture; } finally { await graph.cleanup(); }
    }
    expect(await direct()).toMatchObject({ file, frames: 15 });
    expect((await direct())!.start).toBeCloseTo(6 / fps, 9);
    for (const patch of [{ hasAlpha: true }, { rotation: 90 }, { displayMatrix: true }, { fps: 25 }, { videoFrameCount: 10 },
      { videoStart: 0.2 }, { videoDuration: 0.25 }, { width: 640 }, { pixFmt: "yuv420p10le" }, { videoCodec: "prores" },
      { videoStreamCount: 2 }, { videoTimeBase: undefined }]) expect(await direct(patch)).toBeUndefined();
    const raw = probe.raw as { streams: Record<string, unknown>[] };
    for (const patch of [{ color_range: "pc" }, { color_space: "bt2020nc" }, { color_primaries: "bt709" }, { color_transfer: "smpte2084" },
      { field_order: "tt" }, { sample_aspect_ratio: "4:3" }, { chroma_location: "center" }, { closed_captions: 1 },
      { film_grain: 1 }, { side_data_list: [{ side_data_type: "Mastering display metadata" }] }]) {
      expect(await direct({ raw: { ...raw, streams: [{ ...raw.streams[0], ...patch }] } })).toBeUndefined();
    }
    for (const patch of [{ opacity: 0.5 }, { speed: 2 }, { videoFadeIn: 0.5 }, { timelineIn: 10 / fps },
      { sourceIn: 2.5 / fps }, { effects: [{ type: "saturation", params: { value: 0.8 }, enabled: true }] }]) {
      expect(await direct({}, patch)).toBeUndefined();
    }
    cut.tracks[0]!.clips.push({ ...original, timelineIn: 8 / fps });
    expect(await direct()).toBeUndefined();
    cut.tracks[0]!.clips.pop();
    cut.tracks.push({ id: "subs", kind: "caption", name: "Titles", muted: false, hidden: false, clips: [
      { id: "title", kind: "caption", text: "Title", enabled: true, timelineIn: 0, timelineOut: 1 },
    ] });
    expect(await direct()).toBeUndefined();
    cut.tracks.at(-1)!.hidden = true;
    expect(await direct()).toBeDefined();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it.each([1, 2])("recognizes one of a movie whose clock has %s ticks a picture", async ticks => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-direct-picture-"));
  try {
    const file = join(dir, "camera.mp4"), fps = 30;
    await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=30:d=1", "-vf", "setparams=range=tv:colorspace=bt709",
      "-c:v", "libx264", "-preset", "ultrafast", "-threads", "1", "-video_track_timescale", String(fps * ticks), file]);
    const project = createProject("Original picture", { width: 320, height: 180, fps });
    project.media.push({ id: "cam", path: file, name: "Camera", kind: "video", ...probeToAssetFields(await probeMedia(file)) });
    const cut = timelineFromKeepRanges(project.id, "cam", [{ start: 2 / fps, end: 29 / fps }]);
    const direct = async (start: number, end: number) => {
      const graph = await buildFilterGraph(project, cut, { start: start / fps, end: end / fps }, { mediaRoot: dir, pictureOnly: true, directPicture: true });
      try { return graph.directPicture; } finally { await graph.cleanup(); }
    };
    expect(await direct(4, 19)).toMatchObject({ file, start: 6 / fps, frames: 15 });
    // A section that runs on past the take is empty from there, which only the compositor draws.
    expect(await direct(20, 32)).toBeUndefined();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("seeks AVC and AAC from MP4 indices with the same pixels, timestamps and samples, including a delayed rotated stream", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-index-seek-"));
  const ffmpeg = resolveFfmpeg();
  try {
    const file = join(dir, "camera.mp4"), rotated = join(dir, "rotated.mp4");
    await runCapture(ffmpeg, ["-v", "error", "-itsoffset", "0.217", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=30000/1001:d=3",
      "-f", "lavfi", "-i", "sine=sample_rate=48000:d=3.5", "-fps_mode", "passthrough", "-enc_time_base:v", "1:90000",
      "-c:v", "libx264", "-preset", "ultrafast", "-threads", "1", "-c:a", "aac", file]);
    await runCapture(ffmpeg, ["-v", "error", "-display_rotation", "90", "-i", file, "-map", "0:v:0", "-map", "0:a:0", "-map", "0:a:0", "-c", "copy", rotated]);
    for (const time of [0, .216, .234, .435, 2.13]) {
      expect(await extractFrame(rotated, time, { width: 160, indexedMp4: true })).toEqual(await extractFrame(rotated, time, { width: 160 }));
    }
    const meta = await probeMedia(rotated), project = createProject("Input index", { width: 320, height: 180, fps: meta.fps });
    project.media.push({ id: "cam", path: rotated, name: "Cam", kind: "video", ...probeToAssetFields(meta),
      originalPlaybackType: 'video/mp4; codecs="avc1,mp4a.40.2"', previewClock: meta.previewClock });
    const timeline = timelineFromKeepRanges(project.id, "cam", [{ start: .42, end: 1.02 }, { start: 1.56, end: 2.16 }]);
    const range = { start: 0, end: 1.2 };
    async function decoded(indexedInputs: boolean, pictureOnly: boolean) {
      const g = await buildFilterGraph(project, timeline, range, { mediaRoot: dir, indexedInputs, pictureOnly });
      try {
        expect(g.args.includes("-nofind_stream_info")).toBe(indexedInputs && pictureOnly);
        // A mixed PCM stream can be divided into different sized packets by FFmpeg's
        // scheduler. Hash the continuous samples, and check per-frame PTS on picture.
        const muxer = pictureOnly ? ["-f", "framemd5"] : ["-f", "streamhash", "-hash", "sha256"];
        return (await runCapture(ffmpeg, ["-v", "error", ...g.args, "-c:v", "rawvideo", "-c:a", "pcm_s16le", ...muxer, "-"])).stdout;
      } finally { await g.cleanup(); }
    }
    for (const pictureOnly of [true, false]) {
      expect(await decoded(true, pictureOnly)).toEqual(await decoded(false, pictureOnly));
    }
    const renamed = join(dir, "wrong-type.mp4");
    await runCapture(ffmpeg, ["-v", "error", "-i", file, "-c", "copy", "-f", "matroska", renamed]);
    expect(await extractFrame(renamed, 1, { indexedMp4: true })).toEqual(await extractFrame(renamed, 1));
    project.media[0]!.path = renamed;
    const rerender = await renderRange(project, timeline, range, join(dir, "retried.mp4"), { mediaRoot: dir, height: 90, pictureOnly: true });
    expect(rerender.args).not.toContain("-nofind_stream_info");
    const variable = join(dir, "variable.mp4");
    await runCapture(ffmpeg, ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=30:d=1",
      "-vf", "select=not(eq(mod(n\\,3)\\,1))", "-fps_mode", "vfr", "-c:v", "libx264", "-preset", "ultrafast", "-threads", "1", variable]);
    for (const input of [rotated, variable]) {
      const probed = await probeMedia(input);
      project.media[0] = { ...project.media[0]!, ...probeToAssetFields(probed), path: input, previewClock: undefined };
      const still = await buildFilterGraph(project, timeline, { start: 0, end: 1 / meta.fps }, {
        mediaRoot: dir, singleFrame: true, indexedInputs: true,
      });
      try { expect(still.args).not.toContain("-nofind_stream_info"); }
      finally { await still.cleanup(); }
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("reads verified QuickTime AVC pictures by index without changing pixels, timestamps or mixed audio reads", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-mov-index-"));
  const ffmpeg = resolveFfmpeg(), file = join(dir, "camera.mov"), fps = 24000 / 1001;
  try {
    await runCapture(ffmpeg, ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=1920x1080:r=24000/1001:d=2",
      "-f", "lavfi", "-i", "sine=sample_rate=48000:d=2", "-c:v", "libx264", "-preset", "ultrafast", "-threads", "1", "-pix_fmt", "yuv422p10le", "-c:a", "pcm_s16be", file]);
    const meta = await probeMedia(file), project = createProject("QuickTime", { width: 320, height: 180, fps });
    project.media.push({ id: "cam", path: file, name: "Camera", kind: "video", ...probeToAssetFields(meta),
      originalPlaybackType: 'video/quicktime; codecs="avc1,pcm_s16be"', previewClock: meta.previewClock });
    const cut = timelineFromKeepRanges(project.id, "cam", [{ start: 4 / fps, end: 16 / fps }, { start: 22 / fps, end: 34 / fps }]);
    async function graph(options: Partial<GraphOptions>, patch: Partial<ProbeResult> = {}) {
      return buildFilterGraph(project, cut, { start: 0, end: (options.singleFrame ? 1 : 24) / fps }, {
        mediaRoot: dir, indexedInputs: true, probes: new Map([["cam", { ...meta, ...patch }]]), ...options,
      });
    }
    for (const singleFrame of [false, true]) {
      async function pictures(indexedInputs: boolean) {
        const g = await graph({ indexedInputs, singleFrame, pictureOnly: !singleFrame });
        try {
          expect(g.args.includes("-nofind_stream_info")).toBe(indexedInputs);
          if (!singleFrame) expect(g.inputs).toHaveLength(indexedInputs ? 1 : 2);
          return (await runCapture(ffmpeg, ["-v", "error", ...g.args, "-c:v", "rawvideo",
            ...(singleFrame ? ["-frames:v", "1"] : []), "-f", "framemd5", "-"])).stdout;
        } finally { await g.cleanup(); }
      }
      expect(await pictures(true)).toEqual(await pictures(false));
    }
    const mixed = await graph({});
    try { expect(mixed.args).not.toContain("-nofind_stream_info"); }
    finally { await mixed.cleanup(); }
    for (const patch of [{ displayMatrix: true }, { videoStreamCount: 2 }, { videoStart: 0.1 }, { previewClock: undefined },
      { videoCodecTag: "avc3" }, { fps: 25 }, { formatName: "matroska,webm" }]) {
      const g = await graph({ pictureOnly: true }, patch);
      try {
        expect(g.args).not.toContain("-nofind_stream_info");
        expect(g.inputs).toHaveLength(2);
      } finally { await g.cleanup(); }
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("shares nearby frame-aligned picture reads without changing decoded frames or effect timing", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-shared-gop-"));
  const ffmpeg = resolveFfmpeg(), fps = 30000 / 1001;
  try {
    const file = join(dir, "source.mp4");
    await runCapture(ffmpeg, ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=1920x1080:r=30000/1001:d=6",
      "-c:v", "libx264", "-preset", "ultrafast", "-threads", "2", "-g", "150", "-pix_fmt", "yuv420p", file]);
    const meta = await probeMedia(file), project = createProject("Shared reads", { width: 640, height: 360, fps });
    project.media.push({ id: "cam", path: file, name: "Camera", kind: "video", ...probeToAssetFields(meta),
      originalPlaybackType: 'video/mp4; codecs="avc1"', previewClock: meta.previewClock });
    const frames = [[2, 24], [29, 51], [64, 86], [90, 112]];
    const cut = timelineFromKeepRanges(project.id, "cam", frames.map(([a, b]) => ({ start: a! / fps, end: b! / fps })));
    const clip = cut.tracks[0]!.clips[1]!;
    if (clip.kind === "media") {
      clip.videoFadeIn = .23;
      clip.effects.push({ type: "saturation", params: { value: 0.1 }, enabled: true });
    }
    const range = { start: 5 / fps, end: 83 / fps };
    async function pictures(indexedInputs: boolean, expectedInputs: number, pictureSource?: GraphOptions["pictureSource"]) {
      const g = await buildFilterGraph(project, cut, range, { mediaRoot: dir, pictureOnly: true, indexedInputs, pictureSource });
      try {
        expect(g.inputs).toHaveLength(expectedInputs);
        return (await runCapture(ffmpeg, ["-v", "error", ...g.args, "-c:v", "rawvideo", "-f", "framemd5", "-"])).stdout;
      } finally { await g.cleanup(); }
    }
    expect(await pictures(true, 1)).toEqual(await pictures(false, 4));
    // Playback always supplies a lookup. Missing copies must still allow shared reads,
    // and an available copy in the middle must break the run without a second lookup.
    let calls = 0;
    const separate = await pictures(false, 4);
    // Each miss asks again for a smaller whole copy (`previewCopyHeight`), so the four clips ask twice each.
    expect(await pictures(true, 1, async () => { calls++; return undefined; })).toEqual(separate);
    expect(calls).toBe(8); // saturation can also use a preview copy
    calls = 0;
    const mixed = await buildFilterGraph(project, cut, range, {
      mediaRoot: dir, pictureOnly: true, indexedInputs: true,
      pictureSource: async (_asset, _from, _to, _height, stretched) => stretched ? undefined : ++calls === 2 ? { file: "ready.mp4", start: 0 } : undefined,
    });
    try {
      expect(calls).toBe(4);
      expect(mixed.args.filter(arg => arg === "ready.mp4")).toHaveLength(1);
      expect(mixed.args.filter(arg => arg === file)).toHaveLength(2);
    } finally { await mixed.cleanup(); }
    // An older catalog can establish its missing clock from the actual file.
    project.media[0]!.previewClock = undefined;
    expect(await pictures(true, 1)).toEqual(await pictures(false, 4));
    const stillRange = { start: 17 / fps, end: 18 / fps };
    async function still(indexedInputs: boolean, probe = meta) {
      const graph = await buildFilterGraph(project, cut, stillRange, {
        mediaRoot: dir, indexedInputs, singleFrame: true, probes: new Map([["cam", probe]]),
      });
      try {
        const pixels = await runCapture(ffmpeg, ["-v", "error", ...graph.args, "-frames:v", "1", "-c:v", "rawvideo", "-f", "framemd5", "-"]);
        return { usedIndex: graph.args.includes("-nofind_stream_info"), pixels: pixels.stdout };
      } finally { await graph.cleanup(); }
    }
    const ordinary = await still(false);
    expect(await still(true)).toEqual({ usedIndex: true, pixels: ordinary.pixels });
    for (const patch of [{ rotation: 90 }, { videoStreamCount: 2 }, { videoStart: .1 }, { previewClock: undefined },
      { pixFmt: "yuva420p" }, { fps: 25 }, { formatName: "matroska,webm" }]) {
      expect((await still(true, { ...meta, ...patch })).usedIndex).toBe(false);
    }
    project.media[0]!.fps = 25;
    expect(await pictures(true, 4)).toEqual(await pictures(false, 4));
  } finally { await rm(dir, { recursive: true, force: true }); }
});
