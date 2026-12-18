import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import syncFs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { applyOps, createProject, EFFECT_NAMES, makeMediaClip, mediaSourceWindow, planPlaybackSegments, planSegments, planTransitions, SOUND_EFFECTS, spanningSections, timelineFromKeepRanges } from "@scarlet/timeline";
import type { MediaClip, Project, Timeline } from "@scarlet/timeline";
import { effectKind } from "./effects.js";
import * as ffmpeg from "./exec.js";
import { JPEG_COLOR } from "./frame.js";
import * as joiner from "./joinMovies.js";
import * as programAudio from "./programAudio.js";
import { pictureTimeline, segmentInfo } from "./segmentKey.js";
import { STILL_COLORS, VIDEO_COLORS } from "./videoColors.js";
import { nativePictureKey } from "./nativeMovie.js";
import { publishRenderFile, withStagedFile } from "./segmentUtils.js";
import { resolveFfmpeg, resolveFfprobe } from "./exec.js";
import {
  atempoFactors,
  assembleSegments,
  buildFilterGraph,
  checkFfmpeg,
  closeCaptionBrowsers,
  COLOR_READ,
  detectMediaKind,
  effectFilters,
  encoderArgs,
  escapeFilterPath,
  extractFrame,
  extractFilmstrip,
  extractWaveform,
  extractWaveformFull,
  ffColor,
  ffmpegVersion,
  hashFile,
  hasChrome,
  isImagePath,
  keyframeExpr,
  lutFileStamps,
  makeProxy,
  outputSize,
  parseRate,
  probeMedia,
  probeToAssetFields,
  renderFullCached,
  renderPlaybackSegment,
  renderRange,
  renderTimelineFrame,
  resolveFontFile,
  resolveVideoEncoder,
  runCapture,
  sampleAspectRatio,
  segmentKey,
  snapRange,
  spawnStats,
  timelinePreviewDecoder,
  usesRevisedProxyClock,
  waveformFromCache,
  wrapText,
} from "./index.js";

/** Stands in for an FFmpeg built without libfreetype: real FFmpeg on PATH, without drawtext, which it refuses as such a build does. */
async function ffmpegWithoutText(dir: string): Promise<string> {
  const bin = path.join(dir, "ffmpeg-no-text");
  await fs.writeFile(bin, [
    "#!/bin/sh",
    "for a; do",
    "  if [ \"$a\" = -filters ]; then ffmpeg \"$@\" | grep -v ' drawtext '; exit 0; fi",
    "  case \"$a\" in *drawtext*) refuse=1;; *.txt) [ -f \"$a\" ] && grep -q drawtext \"$a\" && refuse=1;; esac",
    "done",
    "if [ -n \"$refuse\" ]; then echo \"[AVFilterGraph @ 0x1] No such filter: 'drawtext'\" >&2; echo 'Error : Filter not found' >&2; exit 8; fi",
    "exec ffmpeg \"$@\"",
  ].join("\n") + "\n", { mode: 0o755 });
  return bin;
}

/** Every section was drawn again once, when they all took one colour space. The tests of older names are about what else sets one apart. */
const beforeSectionColor = { previousSectionColor: true, previousColors: true } as const;

let dir: string;
let src: string;
let logo: string;
let still: string;

it("exports picture and sound without source chapters, including when reassembling older audio", async () => {
  const metadata = path.join(dir, "synthetic-chapters.txt");
  await fs.writeFile(metadata, ";FFMETADATA1\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=500\ntitle=Fixture chapter\n");
  const source = path.join(dir, "chaptered.mp4");
  await runCapture(resolveFfmpeg(), ["-v", "error", "-i", src, "-f", "ffmetadata", "-i", metadata, "-t", "1", "-map", "0:v:0", "-map", "0:a:0", "-map_chapters", "1", "-c", "copy", source]);
  const chapters = async (file: string) => JSON.parse((await runCapture(resolveFfprobe(), ["-v", "error", "-show_chapters", "-of", "json", file])).stdout.toString()).chapters;
  expect(await chapters(source)).toHaveLength(1);
  const { project, timeline } = fixture();
  project.media[0]!.path = path.basename(source);
  timeline.tracks = [{ ...timeline.tracks[0]!, clips: [makeMediaClip("m1", 0, 0.5, 0)] }];
  const opts = { mediaRoot: dir, quality: "delivery" as const };
  const cache = path.join(dir, "chapterless-cache");
  const output = path.join(dir, "chapterless.mp4");
  const result = await renderFullCached(project, timeline, cache, output, opts);
  expect(await chapters(output)).toEqual([]);
  for (const file of await fs.readdir(cache)) expect(await chapters(path.join(cache, file))).toEqual([]);
  await assembleSegments(result.segments.map(s => s.file), path.join(dir, "reassembled.mp4"), {
    completedAudio: { file: source, pictureDurations: [0.5], sampleRate: project.settings.sampleRate },
  });
  expect(await chapters(path.join(dir, "reassembled.mp4"))).toEqual([]);
});

beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "scarlet-render-test-"));
  src = path.join(dir, "src.mp4");
  logo = path.join(dir, "logo.png");
  still = path.join(dir, "still.png");
  const common = ["-hide_banner", "-nostdin", "-loglevel", "error", "-y"];
  await runCapture(resolveFfmpeg(), [
    ...common,
    "-f", "lavfi", "-i", "testsrc2=duration=10:size=320x180:rate=30",
    "-f", "lavfi", "-i", "sine=frequency=440:duration=10",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-shortest", src,
  ]);
  await runCapture(resolveFfmpeg(), [
    ...common, "-f", "lavfi", "-i", "color=c=red@0.5:s=64x64:d=0.1,format=rgba", "-frames:v", "1", "-update", "1", logo,
  ]);
  await runCapture(resolveFfmpeg(), [
    ...common, "-f", "lavfi", "-i", "color=c=blue:s=64x64:d=0.1,format=rgb24", "-frames:v", "1", "-update", "1", still,
  ]);
});

afterAll(async () => {
  await closeCaptionBrowsers();
  await fs.rm(dir, { recursive: true, force: true });
});

/** 320x180 project with two video tracks, a caption track and the test media. */
function fixture(): { project: Project; timeline: Timeline } {
  const project = createProject("Render test", { width: 320, height: 180, fps: 30, aspect: "custom" });
  project.media.push(
    { id: "m1", kind: "video", name: "src.mp4", path: "src.mp4", duration: 10, fps: 30, width: 320, height: 180, hasAudio: true },
    { id: "logo", kind: "graphic", name: "logo.png", path: "logo.png", hasAlpha: true },
  );
  const timeline: Timeline = {
    version: "draft",
    parent: null,
    projectId: project.id,
    name: "Main",
    background: "#101010",
    markers: [],
    captionStyle: { fontSize: 0.08, backgroundColor: "#00000080" },
    tracks: [
      {
        id: "v1", kind: "video", name: "V1", muted: false, hidden: false,
        clips: [
          makeMediaClip("m1", 0, 3, 0, { id: "c1", videoFadeIn: 0.5, audioFadeIn: 0.5 }),
          makeMediaClip("m1", 5, 8, 3, { id: "c2", speed: 1.5, volume: 0.6, effects: [{ type: "saturation", params: { value: 1.3 }, enabled: true }, { type: "nope", params: {}, enabled: true }] }),
        ],
      },
      {
        id: "v2", kind: "video", name: "V2", muted: false, hidden: false,
        clips: [
          { id: "col", kind: "color", timelineIn: 1, timelineOut: 2.5, color: "#FF8800", opacity: 0.7, enabled: true, transform: { x: 0.25, y: -0.2, scale: 0.4, rotation: 10, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0 } },
          makeMediaClip("logo", 0, 2, 2, {
            id: "lg",
            keyframes: [
              { time: 0, transform: { x: -0.3, scale: 0.3 }, ease: "linear" },
              { time: 2, transform: { x: 0.3, scale: 0.5 }, ease: "easeInOut" },
            ],
          }),
        ],
      },
      {
        id: "c", kind: "caption", name: "Captions", muted: false, hidden: false,
        clips: [
          { id: "cap1", kind: "caption", timelineIn: 0.5, timelineOut: 2.5, text: "Hello, world: it's 100% 'fine' [ok]; \\ done", enabled: true },
          { id: "cap2", kind: "caption", timelineIn: 3, timelineOut: 5, text: "second caption", enabled: true, style: { align: "left", color: "#FFD700", outlineWidth: 0.1, outlineColor: "#000000" } },
        ],
      },
    ],
  };
  return { project, timeline };
}

async function probeOut(file: string) {
  const p = await probeMedia(file);
  return { duration: p.duration, width: p.width, height: p.height, hasAudio: p.hasAudio, fps: p.fps };
}

async function decoded(file: string) {
  return (await runCapture(resolveFfmpeg(), [
    "-v", "error", "-i", file, "-map", "0:v", "-map", "0:a", "-f", "framemd5", "-",
  ])).stdout;
}

async function longestKeyframeGap(file: string, duration: number) {
  const { stdout } = await runCapture(resolveFfprobe(), ["-v", "error", "-select_streams", "v:0", "-show_packets",
    "-show_entries", "packet=pts_time,flags", "-of", "json", file]);
  const { packets } = JSON.parse(stdout.toString()) as { packets: { pts_time: string; flags: string }[] };
  const keys = packets.filter(p => p.flags.includes("K")).map(p => Number(p.pts_time));
  expect(keys[0]).toBeCloseTo(0);
  return Math.max(...keys.map((time, i) => (keys[i + 1] ?? duration) - time));
}

it("defaults previews to 540p and honors explicit preview and export heights", () => {
  const { settings } = createProject("HD", { width: 1920, height: 1080 });
  expect(outputSize(settings, "preview")).toEqual({ width: 960, height: 540 });
  expect(outputSize(settings, "preview", 720)).toEqual({ width: 1280, height: 720 });
  expect(outputSize(settings, "preview", undefined, 1080)).toEqual({ width: 1920, height: 1080 });
  expect(outputSize(settings, "delivery")).toEqual({ width: 1920, height: 1080 });
});

it("exports a resized frame range with optional captions and an equally long audio track", async () => {
  const { project, timeline } = fixture();
  const cache = path.join(dir, "export-sheet-cache");
  const options = { mediaRoot: dir, quality: "delivery" as const, hwaccel: "none" as const, exportHeight: 90,
    exportRange: { start: 1, end: 2 }, segmentSeconds: 1 };
  const saved = async (omitCaptions: boolean) => {
    const file = path.join(dir, `export-captions-${omitCaptions}.mp4`);
    await renderFullCached(project, timeline, cache, file, { ...options, omitCaptions });
    const meta = JSON.parse((await runCapture(resolveFfprobe(), ["-v", "error", "-show_entries",
      "stream=codec_type,width,height,duration,nb_frames,start_time", "-of", "json", file])).stdout.toString()).streams;
    expect(meta[0]).toMatchObject({ codec_type: "video", width: 160, height: 90, nb_frames: "30" });
    expect(Number(meta[0].start_time)).toBeCloseTo(0, 4);
    expect(meta[1].codec_type).toBe("audio");
    expect(Number(meta[1].duration)).toBeCloseTo(1, 2);
    return (await runCapture(resolveFfmpeg(), ["-v", "error", "-ss", "0.5", "-i", file, "-frames:v", "1", "-f", "md5", "-"])).stdout.toString();
  };
  expect(await saved(true)).not.toBe(await saved(false));
});

it.skipIf(process.platform === "win32")("says before encoding that an FFmpeg without drawtext can't draw captions on drawtext fallback, and exports without them (while Chrome captions succeed)", async () => {
  const { project, timeline } = fixture();
  const ffmpegPath = await ffmpegWithoutText(dir);
  const cache = path.join(dir, "no-text-cache");
  const options = { mediaRoot: dir, quality: "delivery" as const, hwaccel: "none" as const, exportHeight: 90,
    exportRange: { start: 1, end: 2 }, segmentSeconds: 1, ffmpegPath };
  const file = path.join(dir, "no-text-captions.mp4");
  const mix = vi.spyOn(programAudio, "renderProgramAudio");
  try {
    const refused = renderFullCached(project, timeline, cache, file, { ...options, captionRenderer: "drawtext" });
    await expect(refused).rejects.toBeInstanceOf(ffmpeg.MissingFilterError);
    await expect(refused).rejects.toThrow(ffmpeg.missingTextFilterMessage("draw the video’s captions"));
    expect(mix).not.toHaveBeenCalled();
  } finally {
    mix.mockRestore();
  }
  expect(syncFs.existsSync(file)).toBe(false);
  // Nothing was encoded before the check.
  expect(syncFs.existsSync(cache) ? await fs.readdir(cache) : []).toEqual([]);
  const plain = path.join(dir, "no-text-plain.mp4");
  await renderFullCached(project, timeline, cache, plain, { ...options, captionRenderer: "drawtext", omitCaptions: true });
  expect((await probeMedia(plain)).duration).toBeCloseTo(1, 1);
  if (hasChrome()) {
    const chromeOut = path.join(dir, "no-text-chrome-captions.mp4");
    await renderFullCached(project, timeline, cache, chromeOut, options);
    expect((await probeMedia(chromeOut)).duration).toBeCloseTo(1, 1);
  }
});

describe("ffmpeg", () => {
  it("samples distant frames, including the last, identically to one continuous filmstrip decode", async () => {
    const frames = [0, 146, 299];
    const filter = `fps=30:round=near,select='${frames.map(f => `eq(n,${f})`).join("+")}',`
      + "scale=160:90:force_original_aspect_ratio=decrease,pad=160:90:(ow-iw)/2:(oh-ih)/2,setsar=1,tile=3x1:padding=1:color=black," + JPEG_COLOR;
    const { stdout } = await runCapture(ffmpeg.resolveFfmpeg(), ["-v", "error", "-i", src, "-an", "-vf", filter,
      "-frames:v", "1", "-c:v", "mjpeg", "-q:v", "4", "-f", "image2pipe", "-"]);
    expect((await extractFilmstrip(src, frames, 30)).equals(stdout)).toBe(true);
  });

  it("keeps portrait frames upright and unpadded in the completed timeline filmstrip", async () => {
    const portrait = path.join(dir, "portrait-strip.mp4");
    await runCapture(ffmpeg.resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=180x320:r=30:d=1",
      "-c:v", "libx264", "-threads", "1", portrait]);
    const sheet = path.join(dir, "portrait-strip.jpg");
    await fs.writeFile(sheet, await extractFilmstrip(portrait, [0, 10, 20], 30, undefined, "source-aspect"));
    const { width, height } = await probeMedia(sheet);
    expect({ width, height }).toEqual({ width: 3 * 51, height: 90 });
  });

  it("keeps NVENC available for larger renders after a small frame is rejected", async () => {
    const bin = path.join(dir, "size-sensitive-ffmpeg");
    const encoders = vi.spyOn(ffmpeg, "ffmpegEncoders").mockResolvedValue(new Set(["h264_nvenc", "h264_qsv"]));
    const probe = vi.spyOn(ffmpeg, "runCapture").mockImplementation(async (_bin, args) => {
      if (args.includes("h264_nvenc") && args.some(arg => arg.includes("s=128x128"))) {
        throw new Error("Frame dimension below minimum");
      }
      return { code: 0, stdout: Buffer.alloc(0), stderr: "" };
    });
    try {
      const small = { width: 128, height: 128 };
      expect(await resolveVideoEncoder("auto", bin, small)).toBe("h264_qsv");
      expect(await resolveVideoEncoder("auto", bin, { width: 1920, height: 1080 })).toBe("h264_nvenc");
      expect(await resolveVideoEncoder("nvenc", bin, small)).toBe("libx264");
      expect(probe).toHaveBeenCalledTimes(3);
    } finally {
      probe.mockRestore();
      encoders.mockRestore();
    }
  });

  it("uses Windows Media Foundation hardware when no vendor encoder works for the export", async () => {
    const encoders = vi.spyOn(ffmpeg, "ffmpegEncoders").mockResolvedValue(new Set(["h264_mf"]));
    const probe = vi.spyOn(ffmpeg, "runCapture").mockResolvedValue({ code: 0, stdout: Buffer.alloc(0), stderr: "" });
    try {
      const bin = path.join(dir, "mf-ffmpeg");
      expect(await resolveVideoEncoder("nvenc", bin, undefined, undefined, "delivery")).toBe("h264_mf");
      const args = probe.mock.calls[0]![1];
      expect(args[args.indexOf("-hw_encoding") + 1]).toBe("1");
      expect(args[args.indexOf("-pix_fmt") + 1]).toBe("nv12");
      expect(await resolveVideoEncoder("none", bin, undefined, undefined, "delivery")).toBe("libx264");
      expect(probe).toHaveBeenCalledTimes(1);
    } finally {
      probe.mockRestore();
      encoders.mockRestore();
    }
  });

  it("is available", async () => {
    const check = await checkFfmpeg();
    expect(check.ok).toBe(true);
    expect(check.ffmpeg.version).toMatch(/ffmpeg version/);
  });

  it("reports which of the two tools would not start, and offers no encoders without ffmpeg", async () => {
    const missing = path.join(dir, "no-such-tool");
    const neither = await checkFfmpeg({ ffmpegPath: missing, ffprobePath: missing });
    expect(neither.ok).toBe(false);
    expect([neither.ffmpeg.path, neither.ffprobe.path]).toEqual([missing, missing]);
    expect(neither.ffmpeg.error).toMatch(/failed to start/);
    expect(neither.ffprobe.error).toMatch(/failed to start/);
    expect(neither.hwEncoders).toEqual([]);
    const noProbe = await checkFfmpeg({ ffprobePath: missing });
    expect([noProbe.ok, noProbe.ffmpeg.error, noProbe.ffprobe.version]).toEqual([false, undefined, undefined]);
    expect(noProbe.ffmpeg.version).toMatch(/ffmpeg version/);
  });
});

describe("probe", () => {
  it("recognizes a container's separate alpha plane even when ffprobe reports yuv420p", async () => {
    const file = path.join(dir, "tagged-alpha.mkv");
    await runCapture(resolveFfmpeg(), ["-v", "error", "-i", src, "-t", "1", "-map", "0:v:0", "-c:v", "copy",
      "-metadata:s:v:0", "alpha_mode=1", file]);
    expect(await probeMedia(file)).toMatchObject({ hasAlpha: true, pixFmt: "yuv420p" });
  });

  it("reuses unchanged media metadata and re-probes a replaced source", async () => {
    const file = path.join(dir, "probe-cache.mp4");
    await fs.copyFile(src, file);
    const before = spawnStats.ffprobe;
    const original = await probeMedia(file);
    original.raw = null;
    const second = await probeMedia(file);
    expect(second.raw).not.toBeNull();
    expect(spawnStats.ffprobe).toBe(before + 1);
    await expect(probeMedia(file, { signal: AbortSignal.abort() })).rejects.toThrow();
    await fs.copyFile(still, file);
    expect((await probeMedia(file)).isStillImage).toBe(true);
    // A still takes a second read, once: its own tag can turn it.
    expect(spawnStats.ffprobe).toBe(before + 3);
    await probeMedia(file);
    expect(spawnStats.ffprobe).toBe(before + 3);
  });

  it("matches the displayed dimensions of rotated phone footage", async () => {
    const portrait = path.join(dir, "portrait.mp4");
    await runCapture(resolveFfmpeg(), ["-v", "error", "-display_rotation", "90", "-i", src, "-c", "copy", portrait]);
    expect(await probeMedia(portrait)).toMatchObject({ width: 180, height: 320, fps: 30 });
  });

  it("rejects media manifests that reference a second local file", async () => {
    const playlist = path.join(dir, "playlist.m3u8");
    await fs.writeFile(playlist, `#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:6\n#EXTINF:6,\n${path.basename(src)}\n#EXT-X-ENDLIST\n`);
    await expect(probeMedia(playlist)).rejects.toThrow();
  });

  it("reads duration, fps, size and audio", async () => {
    const p = await probeMedia(src);
    expect(p.duration).toBeGreaterThan(9.8);
    expect(p.duration).toBeLessThan(10.2);
    expect(p.fps).toBe(30);
    expect(p.width).toBe(320);
    expect(p.height).toBe(180);
    expect(p.hasAudio).toBe(true);
    expect(p.hasAlpha).toBe(false);
    expect(detectMediaKind(p)).toBe("video");
  });

  it("reads a sound file as audio with no picture, and leaves out what a file does not have", async () => {
    const sound = path.join(dir, "sound.wav");
    await runCapture(resolveFfmpeg(), ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=1.5:sample_rate=22050", "-ac", "1", sound]);
    const p = await probeMedia(sound);
    expect([p.hasVideo, p.hasAudio, p.isStillImage, p.hasAlpha, p.fps, p.width, p.height, p.rotation]).toEqual([false, true, false, false, 0, 0, 0, 0]);
    expect([p.sampleRate, p.channels, p.audioCodec]).toEqual([22050, 1, "pcm_s16le"]);
    expect(p.duration).toBeCloseTo(1.5, 2);
    expect(p.previewClock).toBeUndefined();
    expect(detectMediaKind(p)).toBe("audio");
    expect(probeToAssetFields(p)).toEqual({ duration: p.duration, fps: undefined, width: undefined, height: undefined, hasAudio: true, hasAlpha: false });
    await expect(probeMedia(path.join(dir, "not-there.wav"))).rejects.toThrow(/No such file/);
  });

  it("calls a picture with transparency a graphic, moving or still, and goes by the name when a probe cannot tell", () => {
    const base = { path: "clip.mov", duration: 2, fps: 30, width: 64, height: 64, hasVideo: true, hasAudio: false, hasAlpha: false, isStillImage: false, rotation: 0, raw: null };
    expect(detectMediaKind(base)).toBe("video");
    expect(detectMediaKind({ ...base, hasAlpha: true })).toBe("graphic");
    expect(detectMediaKind({ ...base, isStillImage: true })).toBe("image");
    expect(detectMediaKind({ ...base, hasVideo: false, hasAudio: true })).toBe("audio");
    // The name the editor imported it under wins over the stored path.
    expect(detectMediaKind(base, "Poster.JPG")).toBe("image");
    expect(detectMediaKind({ ...base, hasAlpha: true }, "logo.webp")).toBe("graphic");
    expect(["a.PNG", "b.tiff", "c.heic", "/x/y.gif"].map(isImagePath)).toEqual([true, true, true, true]);
    expect(["a.mp4", "png", "c.png.mov", ""].map(isImagePath)).toEqual([false, false, false, false]);
  });

  it("hashes a file as it reads it, and fails on one that is not there or when cancelled", async () => {
    const read: number[] = [];
    const hash = await hashFile(src, bytes => read.push(bytes));
    expect(hash).toBe(createHash("sha256").update(await fs.readFile(src)).digest("hex"));
    expect(read.at(-1)).toBe((await fs.stat(src)).size);
    await expect(hashFile(path.join(dir, "not-there.mp4"))).rejects.toThrow(/ENOENT/);
    const cancelled = new AbortController();
    cancelled.abort();
    await expect(hashFile(src, undefined, cancelled.signal)).rejects.toThrow(/abort/i);
  });

  it("classifies stills and hashes files", async () => {
    const a = await probeMedia(logo);
    expect(a.isStillImage).toBe(true);
    expect(a.hasAlpha).toBe(true);
    expect(detectMediaKind(a)).toBe("graphic");
    const b = await probeMedia(still);
    expect(detectMediaKind(b)).toBe("image");
    const hash = await hashFile(src);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
  });
});

it("keeps a flash and beep aligned when seeking in the original and the completed proxy", async () => {
  const original = path.join(dir, "sync-original.mp4");
  const proxy = path.join(dir, "sync-proxy.mp4");
  const pulses = "between(t,1,1.15)+between(t,4,4.15)";
  await runCapture(resolveFfmpeg(), ["-v", "error", "-y",
    "-f", "lavfi", "-i", `color=black:s=128x72:r=30:d=6,drawbox=color=white:t=fill:enable='${pulses}'`,
    "-f", "lavfi", "-i", `aevalsrc='0.8*sin(2*PI*1000*t)*(${pulses})':s=48000:d=6`,
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-movflags", "+faststart", "-shortest", original]);
  const gpuProxy = path.join(dir, "sync-proxy-gpu.mp4");
  await makeProxy(original, proxy, { height: 64 });
  // Uses the GPU encoder where one works, and libx264 otherwise.
  await makeProxy(original, gpuProxy, { height: 64, hwaccel: "auto" });
  expect(await longestKeyframeGap(proxy, 6)).toBeLessThanOrEqual(0.5 + 1 / 30);
  expect(await longestKeyframeGap(gpuProxy, 6)).toBeLessThanOrEqual(0.5 + 1 / 30);
  expect((await probeMedia(gpuProxy)).height).toBe(64);
  for (const file of [original, proxy, gpuProxy]) {
    for (const seek of [3.5, 0.5]) {
      const input = ["-v", "error", "-ss", String(seek), "-i", file, "-t", "0.8"];
      const video = await runCapture(resolveFfmpeg(), [...input, "-an", "-vf", "scale=2:2,format=gray", "-f", "rawvideo", "-"]);
      const audio = await runCapture(resolveFfmpeg(), [...input, "-vn", "-ar", "48000", "-ac", "1", "-f", "s16le", "-"]);
      const flash = video.stdout.findIndex((v, i) => i % 4 === 0 && v > 200) / 4 / 30;
      let beep = -1;
      for (let i = 0; i + 1 < audio.stdout.length; i += 2) {
        if (Math.abs(audio.stdout.readInt16LE(i)) > 4500) { beep = i / 2 / 48000; break; }
      }
      expect(flash).toBeCloseTo(0.5, 2);
      expect(Math.abs(beep - flash)).toBeLessThan(1 / 30);
    }
  }
});

it("keeps a delayed microphone aligned with the picture in a preview and a delivery", async () => {
  const input = path.join(dir, "delayed-microphone.mp4");
  await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i",
    "color=black:s=64x64:r=30:d=1.5,drawbox=color=white:t=fill:enable='gte(t,0.5)'",
    "-itsoffset", "0.5", "-f", "lavfi", "-i", "sine=frequency=440:duration=1:sample_rate=48000",
    "-c:v", "libx264", "-c:a", "aac", input]);
  const project = createProject("Audio offset", { width: 64, height: 64 });
  project.media.push({ id: "mic", name: "camera", kind: "video", path: input, hasAudio: true });
  const timeline = timelineFromKeepRanges(project.id, "mic", [{ start: 0, end: 1.5 }]);
  for (const quality of ["preview", "delivery"] as const) {
    const output = path.join(dir, `delayed-${quality}.mp4`);
    const range = { start: quality === "preview" ? 0.2 : 0, end: 1.5 };
    if (quality === "delivery") await renderFullCached(project, timeline, path.join(dir, "delayed-cache"), output, { mediaRoot: dir, quality });
    else await renderRange(project, timeline, range, output, { mediaRoot: dir, quality });
    const decode = ["-v", "error", "-i", output];
    const video = await runCapture(resolveFfmpeg(), [...decode, "-an", "-vf", "scale=2:2,format=gray", "-f", "rawvideo", "-"]);
    const audio = await runCapture(resolveFfmpeg(), [...decode, "-vn", "-ar", "48000", "-ac", "1", "-f", "s16le", "-"]);
    const flash = video.stdout.findIndex((v,i) => i % 4 === 0 && v > 200) / 4 / 30;
    let tone = -1;
    for (let i = 0; i < audio.stdout.length; i += 2) {
      if (Math.abs(audio.stdout.readInt16LE(i)) > 1000) { tone = i / 2 / 48000; break; }
    }
    expect(flash).toBeCloseTo(0.5 - range.start, 2);
    expect(Math.abs(flash - tone)).toBeLessThan(1 / 30);
  }
});

it("handles cancellation while FFmpeg is writing a proxy checkpoint", async () => {
  const input = path.join(dir, "cancel-proxy-source.mp4");
  const output = path.join(dir, "cancel-proxy-output.mp4");
  const checkpointDir = path.join(dir, "cancel-proxy-parts");
  await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=32x32:r=30:d=32",
    "-c:v", "libx264", input]);
  const controller = new AbortController();
  // The first progress report comes from FFmpeg, before the checkpoint is published.
  await expect(makeProxy(input, output, { height: 32, checkpointDir, signal: controller.signal,
    onProgress: () => controller.abort(),
  })).rejects.toMatchObject({ name: "AbortError" });
  expect(await fs.readdir(path.join(checkpointDir, "libx264-32"))).toEqual([]);
  expect(syncFs.existsSync(output)).toBe(false);
});

it("reuses the last completed proxy section after interruption and preserves the audio clock", async () => {
  const input = path.join(dir, "long.mp4"), output = path.join(dir, "preview.mp4");
  await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=32x32:r=30000/1001:d=32",
    "-f", "lavfi", "-i", "sine=d=32", "-c:v", "libx264", "-c:a", "aac", input]);
  const controller = new AbortController(), checkpointDir = path.join(dir, "parts");
  const part = path.join(checkpointDir, "libx264-32", "0.mp4");
  await expect(makeProxy(input, output, { height: 32, checkpointDir, signal: controller.signal, onProgress: () => {
    if (syncFs.existsSync(part)) controller.abort();
  } })).rejects.toThrow();
  const before = await fs.stat(part);
  const progress: number[] = [];
  await makeProxy(input, output, { height: 32, checkpointDir, onProgress: p => progress.push(p) });
  expect((await fs.stat(part)).mtimeMs).toBe(before.mtimeMs);
  // The final audio and join pass is part of the bar, so it doesn't sit at 100% while it runs.
  expect(progress.slice(0, -1).every(p => p < 1)).toBe(true);
  expect(progress).toEqual([...progress].sort((a, b) => a - b));
  expect(progress.at(-1)).toBe(1);
  const [original, proxy] = await Promise.all([probeMedia(input), probeMedia(output)]);
  expect(proxy.hasAudio).toBe(true);
  expect(proxy.duration).toBeCloseTo(original.duration, 1);
  const count = (file: string) => runCapture(resolveFfprobe(), ["-v", "error", "-select_streams", "v:0", "-show_entries",
    "stream=nb_frames", "-of", "csv=p=0", file]).then(result => result.stdout.toString().trim());
  expect(await count(output)).toBe(await count(input));
});

function pictureTimes(file: string) {
  return runCapture(resolveFfprobe(), ["-v", "error", "-select_streams", "v:0", "-show_entries",
    "frame=pts_time", "-of", "csv=p=0", file]).then(result => result.stdout.toString().split(/[\r\n]+/).filter(Boolean).map(parseFloat));
}

it("makes a long recording's parts side by side where the hardware decoder can help, every picture at its source time", async () => {
  // On a Mac that decodes AVC on its CPU cores, VideoToolbox makes parts from the end while the CPU makes them from the start.
  const input = path.join(dir, "lanes.mp4"), output = path.join(dir, "lanes-preview.mp4");
  await runCapture("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=30000/1001:d=95",
    "-f", "lavfi", "-i", "sine=d=95", "-c:v", "libx264", "-g", "30", "-c:a", "aac", input]);
  const progress: number[] = [];
  const result = await makeProxy(input, output, { height: 90, hwaccel: "auto", checkpointDir: path.join(dir, "lane-parts"), onProgress: p => progress.push(p) });
  expect(result.warnings.filter(w => w.startsWith("VideoToolbox could not"))).toEqual([]);
  expect(progress).toEqual([...progress].sort((a, b) => a - b));
  expect(progress.at(-1)).toBe(1);
  const [want, got] = await Promise.all([pictureTimes(input), pictureTimes(output)]);
  expect(got.length).toBe(want.length);
  expect(Math.max(...got.map((t, i) => Math.abs(t - want[i]!)))).toBeLessThan(1e-4);
  expect((await probeMedia(output)).hasAudio).toBe(true);
});

it("resumes a recording whose frame rate drifts and keeps each picture at its source time", async () => {
  // A phone recording at 29.97 that drops two pictures before it ends: its measured rate no longer matches the declared one.
  const input = path.join(dir, "drifting.mp4"), output = path.join(dir, "drifting-preview.mp4");
  await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=32x32:r=30000/1001:d=32",
    "-f", "lavfi", "-i", "sine=d=32", "-vf", "select='not(between(n\\,950\\,951))'", "-fps_mode", "passthrough",
    "-c:v", "libx264", "-c:a", "aac", input]);
  const source = await probeMedia(input);
  expect(source.previewClock).toBeUndefined();
  const controller = new AbortController(), checkpointDir = path.join(dir, "drifting-parts");
  const part = path.join(checkpointDir, "libx264-32", "0.mp4");
  await expect(makeProxy(input, output, { height: 32, checkpointDir, signal: controller.signal, onProgress: () => {
    if (syncFs.existsSync(part)) controller.abort();
  } })).rejects.toThrow();
  const before = await fs.stat(part);
  // An interrupted older encode could leave a later part with a rounded frame offset. Only its first part is reusable.
  await fs.writeFile(path.join(path.dirname(part), "1.mp4"), "superseded VFR checkpoint");
  await makeProxy(input, output, { height: 32, checkpointDir });
  expect((await fs.stat(part)).mtimeMs).toBe(before.mtimeMs);
  // The second part's boundary falls between pictures, so its first one starts a moment in and must stay there.
  const [want, got] = await Promise.all([pictureTimes(input), pictureTimes(output)]);
  expect(got.length).toBe(want.length);
  expect(Math.max(...got.map((t, i) => Math.abs(t - want[i]!)))).toBeLessThan(1e-4);
});

it("keeps every later picture when a screen recording holds one frame across an entire checkpoint", async () => {
  const input = path.join(dir, "sparse-screen.mp4"), output = path.join(dir, "sparse-proxy.mp4");
  await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=32x32:r=10:d=72",
    "-f", "lavfi", "-i", "sine=d=72", "-vf", "select='lt(t,1)+gt(t,65)'", "-fps_mode", "passthrough", "-c:v", "libx264", "-c:a", "aac", input]);
  const checkpointDir = path.join(dir, "sparse-parts"), want = await pictureTimes(input);
  expect(want).toHaveLength(79);
  expect(want.at(-1)).toBe(71.9);
  await makeProxy(input, output, { height: 32, checkpointDir });
  expect(await pictureTimes(output)).toEqual(want);
  const last = path.join(checkpointDir, "libx264-32", "pts-2.mp4");
  const stamp = (await fs.stat(last)).mtimeMs;
  await makeProxy(input, output, { height: 32, checkpointDir });
  expect((await fs.stat(last)).mtimeMs).toBe(stamp);
  expect(await pictureTimes(output)).toEqual(want);
});

it("keeps the first picture on its source tick when sound leads by more than a checkpoint", async () => {
  const input = path.join(dir, "late-camera.mp4"), output = path.join(dir, "late-camera-proxy.mp4");
  await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=32x32:r=30000/1001:d=32",
    "-f", "lavfi", "-i", "sine=d=68", "-vf", "setpts=PTS+1057", "-fps_mode", "passthrough",
    "-movie_timescale", "1000000", "-c:v", "libx264", "-c:a", "aac", input]);
  await makeProxy(input, output, { height: 32, checkpointDir: path.join(dir, "late-camera-parts") });
  const [want, got] = await Promise.all([pictureTimes(input), pictureTimes(output)]);
  expect(want[0]).toBeCloseTo(35.268567, 6);
  expect(got).toEqual(want);
});

describe("waveform", () => {
  it("returns N normalized points", async () => {
    const wf = await extractWaveform(src, { from: 0, to: 10, points: 100 });
    expect(wf.peaks.length).toBe(100);
    expect(wf.rms.length).toBe(100);
    for (const v of wf.peaks) {
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThanOrEqual(1);
    }
    expect(Math.max(...wf.peaks)).toBeGreaterThan(0.1);
  });

  it("caches a whole file and downsamples", async () => {
    const cache = await extractWaveformFull(src, 10, 50);
    expect(cache.peaks.length).toBe(500);
    const wf = waveformFromCache(cache, 2, 4, 20);
    expect(wf.peaks.length).toBe(20);
    expect(Math.max(...wf.peaks)).toBeGreaterThan(0.1);
  });

  it("streams fractional waveform buckets with identical peaks, RMS and silence after the audio ends", async () => {
    // PCM has no decoder priming offset between a range seek to zero and full-file decoding.
    const pcm = path.join(dir, "waveform.wav");
    await runCapture(resolveFfmpeg(), ["-v", "error", "-y", "-i", src, "-vn", "-ac", "1", "-ar", "8000", "-c:a", "pcm_s16le", pcm]);
    const pointsPerSecond = 53;
    const cache = await extractWaveformFull(pcm, 10.137, pointsPerSecond);
    const duration = (await probeMedia(pcm)).duration;
    expect(cache.duration).toBeCloseTo(duration, 4);
    const count = Math.ceil(duration * pointsPerSecond);
    // A whole-second window keeps the reference buckets on the cache's 53 Hz clock past the end of the file.
    const reference = await extractWaveform(pcm, { from: 0, to: 11, points: 11 * pointsPerSecond });
    expect(cache.peaks).toEqual(Float32Array.from(reference.peaks.slice(0, count)));
    expect(cache.rms).toEqual(Float32Array.from(reference.rms.slice(0, count)));
    const tail = waveformFromCache(cache, 10.25, 11, 4);
    expect(tail).toEqual({ peaks: [0, 0, 0, 0], rms: [0, 0, 0, 0] });
  });
});

describe("frame", () => {
  it("extracts a JPEG", async () => {
    const jpg = await extractFrame(src, 1, { width: 160 });
    expect(jpg[0]).toBe(0xff);
    expect(jpg[1]).toBe(0xd8);
    expect(jpg.length).toBeGreaterThan(500);
  });

  it("holds the last source picture when a faster timeline samples between source frames", async () => {
    const { project, timeline } = fixture();
    project.settings.fps = 60;
    timeline.tracks = [{ ...timeline.tracks[0]!, clips: [makeMediaClip("m1", 0, 10, 0)] }];
    const sample = (frame: number) => renderTimelineFrame(project, timeline, { start: frame / 60, end: (frame + 1) / 60 }, dir);
    // The 30 fps source ends at frame 299, shown in both final 60 fps thumbnails.
    const lastSourceFrame = await sample(598);
    expect(lastSourceFrame.length).toBeGreaterThan(1000);
    expect(await sample(599)).toEqual(lastSourceFrame);
  });

  it("keeps an overlapping picture visible when the clip under it is split", async () => {
    const { project } = fixture();
    const timeline = timelineFromKeepRanges(project.id, "m1", [{ start: 0, end: 10 }]);
    timeline.tracks[0]!.clips = [
      { id: "base", kind: "color", color: "blue", timelineIn: 0, timelineOut: 10, enabled: true, opacity: 1 },
      { id: "overlay", kind: "color", color: "red", timelineIn: 2, timelineOut: 8, enabled: true, opacity: 1 },
    ];
    const split = applyOps(timeline, [{ op: "splitClip", clipId: "base", at: 5 }]);
    const range = { start: 6, end: 6 + 1 / 30 };
    const before = await renderTimelineFrame(project, timeline, range, dir);
    expect(await renderTimelineFrame(project, split, range, dir)).toEqual(before);
  });

  it("samples the same animated frame on both sides of a clip split", async () => {
    const { project } = fixture();
    const timeline = timelineFromKeepRanges(project.id, "m1", [{ start: 0, end: 10 }]);
    const clip = timeline.tracks[0]!.clips[0] as MediaClip;
    clip.keyframes = [{ time: 0, transform: { x: 0 }, ease: "easeInOut" }, { time: 10, transform: { x: 0.5 }, ease: "hold" }];
    const split = applyOps(timeline, [{ op: "splitClip", clipId: clip.id, at: 5 }]);
    for (const frame of [149, 150, 162]) {
      const range = { start: frame / 30, end: (frame + 1) / 30 };
      expect(await renderTimelineFrame(project, split, range, dir)).toEqual(await renderTimelineFrame(project, timeline, range, dir));
    }
  });
});

describe("graph helpers", () => {
  it("formats colours, speeds and keyframes", () => {
    expect(ffColor("random@1")).toBe("random@1");
    expect(ffColor("red@ 0.5")).toBe("red@0.5");
    expect(ffColor("LightBlue@0.8", 0.5)).toBe("lightblue@0.4");
    expect(() => ffColor("red@" + "1".repeat(100_000) + "x")).toThrow(/color/i);
    expect(ffColor("red@0x80")).toBe("red@0.502");
    expect(ffColor("#fff")).toBe("0xFFFFFF");
    expect(ffColor("#00000080")).toBe("0x000000@0.502");
    expect(ffColor("#FF8800", 0.5)).toBe("0xFF8800@0.5");
    expect(atempoFactors(1)).toEqual([]);
    expect(atempoFactors(3)).toEqual([2, 1.5]);
    expect(atempoFactors(0.25)).toEqual([0.5, 0.5]);
    expect(keyframeExpr([{ time: 0, value: 0, ease: "linear" }, { time: 2, value: 1, ease: "linear" }], "t"))
      .toBe("if(lt(t,2),(0+1*clip((t)/2,0,1)),1)");
    expect(wrapText("one two three four", 9)).toBe("one two\nthree\nfour");
  });
});

describe("pure helpers", () => {
  it("reads a frame rate written as a fraction or a number, and garbage as none", () => {
    expect(parseRate("30000/1001")).toBeCloseTo(29.97, 2);
    expect(parseRate("25/1")).toBe(25);
    expect(parseRate("30")).toBe(30);
    expect(parseRate("23.976")).toBe(23.976);
    // ffprobe writes 0/0 for a stream with no rate, such as a still.
    for (const none of ["0/0", "30/0", "abc", "abc/1", "30/abc", "", undefined]) expect(parseRate(none)).toBe(0);
  });

  it("snaps a range to whole frames, keeping at least one and never starting before zero", () => {
    expect(snapRange({ start: 0.49, end: 1.51 }, 10)).toEqual({ start: 0.5, end: 1.5 });
    expect(snapRange({ start: 1 / 30 + 0.004, end: 2 / 30 - 0.004 }, 30)).toEqual({ start: 1 / 30, end: 2 / 30 });
    // An empty or backwards range becomes the one frame at its start.
    expect(snapRange({ start: 0.5, end: 0.5 }, 10)).toEqual({ start: 0.5, end: 0.6 });
    expect(snapRange({ start: 0.5, end: 0.2 }, 10)).toEqual({ start: 0.5, end: 0.6 });
    expect(snapRange({ start: 0.52, end: 0.54 }, 10)).toEqual({ start: 0.5, end: 0.6 });
    expect(snapRange({ start: -0.3, end: 0.2 }, 10)).toEqual({ start: 0, end: 0.2 });
    expect(snapRange({ start: -2, end: -1 }, 10)).toEqual({ start: 0, end: 0.1 });
  });

  it("sizes a preview to an even canvas that keeps the shape and never exceeds the project", () => {
    const portrait = createProject("Portrait", { width: 1080, height: 1920 }).settings;
    expect(outputSize(portrait, "preview")).toEqual({ width: 540, height: 960 });
    expect(outputSize(portrait, "preview", 4000)).toEqual({ width: 1080, height: 1920 });
    expect(outputSize(portrait, "delivery", 100)).toEqual({ width: 1080, height: 1920 });
    expect(outputSize(portrait, "delivery", undefined, 4000)).toEqual({ width: 1080, height: 1920 });
    expect(outputSize(portrait, "preview", 1)).toEqual({ width: 2, height: 2 });
    expect(outputSize(portrait, "preview", 101)).toEqual({ width: 58, height: 102 });
  });

  it("gives every encoder a quicker preview and a finer delivery, and an encoder it does not know the libx264 flags", async () => {
    for (const encoder of ["libx264", "h264_nvenc", "h264_qsv", "h264_amf", "h264_videotoolbox"]) {
      const preview = encoderArgs(encoder, "preview"), delivery = encoderArgs(encoder, "delivery");
      expect(preview).not.toEqual(delivery);
      // Options and values in pairs, ready to follow -c:v.
      for (const args of [preview, delivery]) expect(args.filter((_, i) => i % 2 === 0).every(option => option.startsWith("-"))).toBe(true);
    }
    expect(encoderArgs("libx265", "preview")).toEqual(encoderArgs("libx264", "preview"));
    // The flags are ones ffmpeg takes, and delivery spends more bits on the same picture.
    const bytes = async (quality: "preview" | "delivery") => (await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=30:d=1",
      "-c:v", "libx264", ...encoderArgs("libx264", quality), "-pix_fmt", "yuv420p", "-f", "h264", "-"])).stdout.length;
    expect(await bytes("delivery")).toBeGreaterThan(await bytes("preview"));
  });

  it("escapes a path for a filter option inside a graph", async () => {
    expect(escapeFilterPath("/fonts/Inter.ttf")).toBe("/fonts/Inter.ttf");
    // Once for the option parser and once for the graph parser: a drive colon ends up behind two backslashes.
    expect(escapeFilterPath(String.raw`C:\Fonts\a.ttf`)).toBe(String.raw`C\\:\\\\Fonts\\\\a.ttf`);
    expect(escapeFilterPath("it's")).toBe(String.raw`it\\\'s`);
    expect(escapeFilterPath("a[1],b;c")).toBe(String.raw`a\[1\]\,b\;c`);
    if (process.platform !== "win32") {
      // ffmpeg opens the very file: here a name with a colon and a backslash in it.
      const mediaRoot = await fs.mkdtemp(path.join(dir, "escape-"));
      const name = String.raw`C:\grade.cube`;
      await fs.writeFile(path.join(mediaRoot, name), "LUT_3D_SIZE 2\n0 0 0\n1 0 0\n0 1 0\n1 1 0\n0 0 1\n1 0 1\n0 1 1\n1 1 1\n");
      const [filter] = effectFilters([{ type: "lut", enabled: true, params: { file: name } }], "video", { mediaRoot, warn: () => {} });
      await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", `color=red:s=16x16:d=0.1,${filter}`, "-f", "null", "-"]);
    }
  });

  it("builds effect filters in order, skipping disabled ones and the other kind, and warns once about one it does not know", () => {
    const warnings: string[] = [];
    const ctx = { mediaRoot: dir, warn: (message: string) => { warnings.push(message); } };
    const effects = [
      { type: "blur", params: { sigma: 2 }, enabled: true },
      { type: "denoise", params: {}, enabled: true },
      { type: "brightness", params: { value: 9 }, enabled: true },
      { type: "sharpen", params: {}, enabled: false },
      { type: "glow", params: {}, enabled: true },
      { type: "eq", params: { highpass: 80, bands: [{ frequency: 3000, gain: 99 }, { gain: 3 }] }, enabled: true },
      { type: "lut", params: {}, enabled: true },
    ];
    // Values out of range are clamped: brightness to 1, gain to 40 dB.
    expect(effectFilters(effects, "video", ctx)).toEqual(["gblur=sigma=2", "eq=brightness=1"]);
    expect(warnings).toEqual(['unknown effect type "glow" ignored', 'lut effect without a "file" parameter ignored']);
    warnings.length = 0;
    expect(effectFilters(effects, "audio", ctx)).toEqual(["afftdn=nr=12:nf=-25", "highpass=f=80", "equalizer=f=3000:t=q:w=1:g=40"]);
    expect(warnings).toEqual(['unknown effect type "glow" ignored', "eq band without frequency ignored"]);
    expect(effectFilters(undefined, "video", ctx)).toEqual([]);
    // A number given as text counts, and anything else falls back to the default.
    expect(effectFilters([{ type: "blur", params: { sigma: "3" }, enabled: true }, { type: "blur", params: { sigma: "wide" }, enabled: true }], "video", ctx))
      .toEqual(["gblur=sigma=3", "gblur=sigma=5"]);
    expect(effectFilters([{ type: "compressor", params: { thresholdDb: -20, makeupDb: 6 }, enabled: true }, { type: "limiter", params: { limit: 5 }, enabled: true }], "audio", ctx))
      .toEqual(["acompressor=threshold=0.1:ratio=3:attack=20:release=250:makeup=1.995262:knee=2.8", "alimiter=limit=1:attack=5:release=50:level=false:latency=true", "asetpts=STARTPTS+N/SR/TB"]);
  });

  it("knows the effects the shared list names, and no others: a save tells the model that any other type does nothing", async () => {
    const source = await fs.readFile(new URL("./effects.ts", import.meta.url), "utf8");
    const registered = [...source.matchAll(/^register(?:Effect|StaticVideo)\("(\w+)"/gm)].map(m => m[1]!);
    expect(registered.filter(type => !effectKind(type))).toEqual([]);
    expect(registered.sort()).toEqual(Object.keys(EFFECT_NAMES).sort());
    // Merging two saves and naming an edit go by the list of those that change only sound.
    expect(registered.filter(type => effectKind(type) === "audio")).toEqual([...SOUND_EFFECTS].sort());
  });

  it("stamps each LUT a cut uses, so a changed file is a different picture", async () => {
    const mediaRoot = await fs.mkdtemp(path.join(dir, "stamps-"));
    const { timeline } = fixture();
    const clips = timeline.tracks[0]!.clips as MediaClip[];
    expect(lutFileStamps(timeline, mediaRoot)).toEqual([]);
    clips[0]!.effects = [{ type: "lut", params: { file: "warm.cube" }, enabled: true }, { type: "lut", params: { file: "off.cube" }, enabled: false }];
    clips[1]!.effects = [{ type: "lut", params: { path: "cool.cube" }, enabled: true }, { type: "lut", params: { file: "warm.cube" }, enabled: true }, { type: "lut", params: {}, enabled: true }];
    // Named once each, in order, and a file that is not there yet is stamped as missing.
    expect(lutFileStamps(timeline, mediaRoot)).toEqual([["cool.cube", null], ["warm.cube", null]]);
    const lut = "LUT_3D_SIZE 2\n" + "1 0.5 0\n".repeat(8);
    await fs.writeFile(path.join(mediaRoot, "warm.cube"), lut);
    const [, warm] = lutFileStamps(timeline, mediaRoot);
    // Windows may return either the short or long spelling of the same temporary directory.
    const stamp = warm?.[1];
    if (!Array.isArray(stamp) || typeof stamp[0] !== "string") throw new Error("Expected an existing LUT file stamp");
    const stampedFile = stamp[0];
    expect(await fs.realpath(stampedFile)).toBe(await fs.realpath(path.join(mediaRoot, "warm.cube")));
    expect(warm).toEqual(["warm.cube", [stampedFile, lut.length, expect.any(Number), expect.any(Number)]]);
    await fs.appendFile(path.join(mediaRoot, "warm.cube"), "# graded again\n");
    expect(lutFileStamps(timeline, mediaRoot)[1]).not.toEqual(warm);
    // A disabled clip's LUT is not read at all.
    clips[1]!.enabled = false;
    expect(lutFileStamps(timeline, mediaRoot).map(([name]) => name)).toEqual(["warm.cube"]);
  });
});

describe("render", () => {
  it("reuses pictures outside captions when their project style changes", async () => {
    const { project, timeline } = fixture();
    timeline.tracks = [
      { ...timeline.tracks[0]!, clips: [makeMediaClip("m1", 0, 6, 0)] },
      { ...timeline.tracks[2]!, clips: [{ id: "title", kind: "caption", enabled: true, timelineIn: 2, timelineOut: 4, text: "Title" }] },
    ];
    const options = { mediaRoot: dir, quality: "delivery" as const, hwaccel: "none" as const, captionRenderer: "drawtext" as const, segmentSeconds: 2 };
    const render = (cache: string, name: string) => renderFullCached(project, timeline, path.join(dir, cache), path.join(dir, name + ".mp4"), options);
    const first = await render("style-cache", "initial");
    timeline.captionStyle = { ...timeline.captionStyle, color: "#00ff00" };
    const edited = await render("style-cache", "restyled");
    expect(edited.segments.map(s => s.cached)).toEqual([true, false, true]);
    const fresh = await render("fresh-style-cache", "fresh-restyled");
    const actual = await decoded(edited.output);
    expect(actual).not.toEqual(await decoded(first.output));
    expect(actual).toEqual(await decoded(fresh.output));
  });

  it("re-renders only the sections that use a LUT when its file changes, though the cut list did not", async () => {
    const mediaRoot = await fs.mkdtemp(path.join(dir, "lut-cache-"));
    await fs.copyFile(src, path.join(mediaRoot, "src.mp4"));
    const cube = (red: number) => `LUT_3D_SIZE 2\n0 0 0\n${red} 0 0\n0 1 0\n${red} 1 0\n0 0 1\n${red} 0 1\n0 1 1\n${red} 1 1\n`;
    await fs.writeFile(path.join(mediaRoot, "look.cube"), cube(1));
    const { project, timeline } = fixture();
    project.media[0]!.hash = await hashFile(src);
    timeline.tracks = [{ ...timeline.tracks[0]!, clips: [makeMediaClip("m1", 0, 2, 0), makeMediaClip("m1", 5, 8, 2, { effects: [{ type: "lut", params: { file: "look.cube" }, enabled: true }] })] }];
    const onReused = vi.fn();
    const render = () => renderFullCached(project, timeline, path.join(mediaRoot, "cache"), path.join(mediaRoot, "out.mp4"), { mediaRoot, height: 90, segmentSeconds: 2, onReused });
    const first = await render();
    expect(first.segments.map(segment => segment.range)).toEqual([{ start: 0, end: 2 }, { start: 2, end: 5 }]);
    expect([first.rendered, first.reused]).toEqual([2, 0]);
    // Nothing was encoded before, so nothing is reported as reused.
    expect(onReused).not.toHaveBeenCalled();
    expect([(await render()).rendered, (await render()).reused]).toEqual([0, 2]);
    await fs.writeFile(path.join(mediaRoot, "look.cube"), cube(0.5) + "# graded again\n");
    onReused.mockClear();
    const regraded = await render();
    expect([regraded.rendered, regraded.reused]).toEqual([1, 1]);
    // The first 2 s of 5 came from the cache: that is the head start, on the progress scale that stops at 97%.
    expect(onReused).toHaveBeenCalledTimes(1);
    expect(onReused.mock.calls[0]![0].seconds).toBeCloseTo(2);
    expect(onReused.mock.calls[0]![0].progress).toBeCloseTo(2 / 5 * 0.97);
    expect(regraded.segments.map(segment => segment.key === first.segments.find(s => s.range.start === segment.range.start)!.key)).toEqual([true, false]);
  });

  it("rejects graph syntax in raw timelines and cleans up failed graph builds", async () => {
    const tempDir = await fs.mkdtemp(path.join(dir, "invalid-"));
    const { project, timeline } = fixture();
    const options = { mediaRoot: dir, tempDir };
    const range = { start: 1, end: 2 };
    await expect(buildFilterGraph(project, { ...timeline, background: "red,negate" }, range, options)).rejects.toThrow(/color/i);
    const caption = { ...timeline, captionStyle: { backgroundColor: "black@1;null" } };
    await expect(buildFilterGraph(project, caption, range, options)).rejects.toThrow(/color/i);
    const clip = timeline.tracks[1]!.clips[0]!;
    if (clip.kind !== "color") throw new Error("fixture color missing");
    clip.color = "red@1,negate";
    await expect(buildFilterGraph(project, timeline, range, options)).rejects.toThrow(/color/i);
    expect(await fs.readdir(tempDir)).toEqual([]);
  });

  it("renders a project LUT with a quoted filename and rejects untrusted LUT options", async () => {
    const mediaRoot = await fs.mkdtemp(path.join(dir, "lut-"));
    const name = "Editor's [1];,look.cube";
    const lut = path.join(mediaRoot, name);
    await fs.writeFile(lut, "LUT_3D_SIZE 2\n0 0 0\n1 0 0\n0 1 0\n1 1 0\n0 0 1\n1 0 1\n0 1 1\n1 1 1\n");
    const filter = (params: Record<string, unknown>) => effectFilters([{ type: "lut", enabled: true, params }], "video", { mediaRoot, warn: () => {} })[0];
    for (const params of [{ file: name }, { path: lut, interp: "trilinear" }]) {
      const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", `color=red:s=16x16:d=0.1,${filter(params)}`, "-frames:v", "1", "-pix_fmt", "rgb24", "-f", "rawvideo", "-"]);
      expect(stdout[0]).toBeGreaterThan(245);
      expect(stdout[1]).toBeLessThan(5);
    }
    expect(() => filter({ path: lut, interp: "nearest,negate" })).toThrow(/interpolation/);
    const realpath = vi.spyOn(syncFs, "realpathSync");
    try {
      expect(() => filter({ file: src })).toThrow(/project media/);
      expect(realpath).not.toHaveBeenCalled();
    } finally {
      realpath.mockRestore();
    }
    if (process.platform !== "win32") {
      await fs.symlink(src, path.join(mediaRoot, "external.cube"));
      expect(() => filter({ file: "external.cube" })).toThrow(/project media/);
      const literal = String.raw`..\alternate.cube`;
      await fs.copyFile(lut, path.join(mediaRoot, literal));
      await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", `color=red:s=16x16:d=0.1,${filter({ file: literal })}`, "-f", "null", "-"]);
    }
  });

  it("only resolves timeline font paths within configured font directories", async () => {
    const fontDir = await fs.mkdtemp(path.join(dir, "fonts-"));
    const inside = path.join(fontDir, "custom.ttf");
    const outside = path.join(dir, "outside.ttf");
    await fs.writeFile(inside, "");
    await fs.writeFile(outside, "");
    if (process.platform !== "win32") {
      await fs.symlink(outside, path.join(fontDir, "linked.ttf"));
      expect(resolveFontFile("linked", { fontDirs: [fontDir] })?.exact).not.toBe(true);
    }
    const resolved = resolveFontFile(inside, { fontDirs: [fontDir] });
    expect(resolved?.exact).toBe(true);
    expect(await fs.realpath(resolved!.file)).toBe(await fs.realpath(inside));
    const fallback = resolveFontFile(outside, { fontDirs: [fontDir] });
    expect(fallback?.exact).not.toBe(true);
    if (fallback) expect(await fs.realpath(fallback.file)).not.toBe(await fs.realpath(outside));
    expect(resolveFontFile("Inter", { fontFile: outside })).toEqual({ file: outside, exact: true });
  });

  it("uses threaded AVC for automatic timeline previews on supported Macs and honors explicit decoders", () => {
    expect(timelinePreviewDecoder("auto", "videotoolbox")).toBe(ffmpeg.threadedAvcPreview ? "videotoolbox-hevc" : "videotoolbox");
    expect(timelinePreviewDecoder("videotoolbox", "videotoolbox")).toBe("videotoolbox");
    expect(timelinePreviewDecoder("auto", "cuda")).toBe("cuda");
    expect(timelinePreviewDecoder("none", undefined)).toBeUndefined();
    // When the processor is overloaded, even AVC should use the available Mac decoder.
    expect(timelinePreviewDecoder("auto", "videotoolbox", false)).toBe("videotoolbox");
    expect(timelinePreviewDecoder("none", undefined, false)).toBeUndefined();
    expect(timelinePreviewDecoder("auto", "cuda", false)).toBe("cuda");
    // A picture the editor waits on decodes on a high-core Mac's CPU while it has room; HEVC included.
    expect(timelinePreviewDecoder("auto", "videotoolbox", true)).toBe(ffmpeg.threadedAvcPreview ? undefined : "videotoolbox");
    expect(timelinePreviewDecoder("videotoolbox", "videotoolbox", true)).toBe("videotoolbox");
    expect(timelinePreviewDecoder("auto", "cuda", true)).toBe("cuda");
  });

  it("uses the probed playback codec for hardware decoding older imports", async () => {
    const { project, timeline } = fixture();
    // At the recording's start even AAC can share the picture input. Later it needs an earlier audio read.
    project.settings.sampleRate = 44100;
    const asset = project.media[0]!;
    for (const [codec, accelerated] of [["avc1", true], ["hvc1", true], ["av01", false]] as const) {
      asset.originalPlaybackType = `video/mp4; codecs="${codec},mp4a.40.2"`;
      for (const start of [0, 0.5]) {
        const graph = await buildFilterGraph(project, timeline, { start, end: start + 1 }, { mediaRoot: dir, decoder: "videotoolbox" });
        try {
          expect(graph.args.includes("-hwaccel")).toBe(accelerated);
          expect(graph.inputs.filter(f => !path.basename(f).startsWith("caption-"))).toHaveLength(start === 0 ? 1 : 2);
        } finally { await graph.cleanup(); }
      }
      const threaded = await buildFilterGraph(project, timeline, { start: .5, end: 1.5 }, { mediaRoot: dir, decoder: "videotoolbox-hevc" });
      try { expect(threaded.args.includes("-hwaccel")).toBe(codec === "hvc1"); }
      finally { await threaded.cleanup(); }
    }
  });

  it("downscales plain opaque preview layers on the GPU and keeps effects on the original pixels", async () => {
    const { project, timeline } = fixture();
    Object.assign(project.media[0]!, { hasAlpha: false, originalPlaybackType: 'video/mp4; codecs="avc1,mp4a.40.2"' });
    for (const [start, accelerated] of [[0, true], [3, false]] as const) {
      const graph = await buildFilterGraph(project, timeline, { start, end: start + 1 },
        { mediaRoot: dir, width: 160, height: 90, decoder: "cuda" });
      try {
        expect(graph.graph.includes("scale_cuda=")).toBe(accelerated);
        expect(graph.args.includes("-hwaccel_output_format")).toBe(accelerated);
        expect(graph.hasAudio).toBe(true);
      } finally { await graph.cleanup(); }
    }
  });

  it("keeps a clip stored sideways off the GPU downscale, which would not turn it", async () => {
    const { project, timeline } = fixture();
    // A phone's portrait video: the same landscape stream, with a note to show it turned.
    await runCapture(resolveFfmpeg(), ["-v", "error", "-display_rotation", "90", "-i", src, "-c", "copy", path.join(dir, "sideways.mp4")]);
    Object.assign(project.media[0]!, { path: "sideways.mp4", width: 180, height: 320, hasAlpha: false, originalPlaybackType: 'video/mp4; codecs="avc1,mp4a.40.2"' });
    // The portrait canvas matches the turned picture, so everything but the rotation asks for the GPU.
    const graph = await buildFilterGraph(project, timeline, { start: 0, end: 1 }, { mediaRoot: dir, width: 90, height: 160, decoder: "cuda" });
    try {
      expect(graph.graph.includes("scale_cuda=")).toBe(false);
      expect(graph.args.includes("-hwaccel_output_format")).toBe(false);
    } finally { await graph.cleanup(); }
  });

  it("skips the pictures of layers an opaque full-frame clip hides, keeping their sound", async () => {
    await fs.copyFile(src, path.join(dir, "copy.mp4"));
    const project = createProject("Cover", { width: 320, height: 180, fps: 30, aspect: "custom" });
    project.media.push(
      { id: "a", kind: "video", name: "src.mp4", path: "src.mp4", duration: 10, fps: 30, width: 320, height: 180, hasAudio: true, hasAlpha: false },
      { id: "b", kind: "video", name: "copy.mp4", path: "copy.mp4", duration: 10, fps: 30, width: 320, height: 180, hasAudio: true, hasAlpha: false },
    );
    const cut = (top: Partial<MediaClip> = {}, start = 0): Timeline => ({
      version: "draft", parent: null, projectId: project.id, name: "Main", background: "#000000", markers: [],
      tracks: [
        { id: "v1", kind: "video", name: "V1", muted: false, hidden: false, clips: [makeMediaClip("a", 0, 4, 0, { id: "under" })] },
        { id: "v2", kind: "video", name: "V2", muted: false, hidden: false, clips: [makeMediaClip("b", 2, 6 - start, start, { id: "over", ...top })] },
      ],
    });
    const layers = async (timeline: Timeline, range = { start: 0, end: 2 }, size = { width: 160, height: 90 }) => {
      const graph = await buildFilterGraph(project, timeline, range, { mediaRoot: dir, ...size });
      try {
        return { pictures: graph.graph.match(/overlay=/g)?.length ?? 0, sounds: graph.graph.match(/\[\d+:a\]/g)?.length ?? 0 };
      } finally { await graph.cleanup(); }
    };
    expect(await layers(cut())).toEqual({ pictures: 1, sounds: 2 });
    expect(await layers(cut({ transform: { x: 0, y: 0, scale: 1.2, rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0 } }))).toEqual({ pictures: 1, sounds: 2 });
    // A finished fade-in no longer reveals the layer below.
    expect(await layers(cut({ videoFadeIn: 0.5 }), { start: 1, end: 2 })).toEqual({ pictures: 1, sounds: 2 });
    for (const visible of [
      cut({ opacity: 0.9 }),
      cut({ videoFadeIn: 0.5 }),
      cut({ videoFadeOut: 3.5 }),
      cut({ transform: { x: 0, y: 0, scale: 0.9, rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0 } }),
      cut({ transform: { x: 0, y: 0, scale: 1, rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0, cornerRadius: 0.1 } }),
      cut({ transform: { x: 0.1, y: 0, scale: 1, rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0 } }),
      cut({ effects: [{ type: "saturation", params: { value: 1.3 }, enabled: true }] }),
      cut({ keyframes: [{ time: 0, transform: { scale: 1 }, ease: "linear" }, { time: 1, transform: { scale: 1.1 }, ease: "linear" }] }),
      cut({}, 0.5),
    ]) {
      expect(await layers(visible)).toEqual({ pictures: 2, sounds: 2 });
    }
    // An asset not known to be opaque, or a source shorter than the clip, keeps both layers.
    project.media[1]!.hasAlpha = undefined;
    expect(await layers(cut())).toEqual({ pictures: 2, sounds: 2 });
    project.media[1]!.hasAlpha = false;
    project.media[1]!.duration = 3;
    expect(await layers(cut())).toEqual({ pictures: 2, sounds: 2 });
    project.media[1]!.duration = 10;

    // Non-square pixels fit by displayed width (iw*sar), not stored pixels:
    // 320x180 at SAR 8:9 displays narrower than 16:9 so V1 shows at the sides;
    // 240x180 at SAR 4:3 displays at 320x180 and covers the whole canvas.
    for (const [id, size, sar, width] of [
      ["narrow-sar", "320x180", "8/9", 320],
      ["wide-sar", "240x180", "4/3", 240],
    ] as const) {
      await runCapture(resolveFfmpeg(), [
        "-hide_banner", "-nostdin", "-loglevel", "error", "-y",
        "-f", "lavfi", "-i", `color=c=red:s=${size}:r=30:d=3,setsar=${sar}`,
        "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", path.join(dir, `${id}.mp4`),
      ]);
      project.media.push({
        id, kind: "video", name: `${id}.mp4`, path: `${id}.mp4`,
        duration: 3, fps: 30, width, height: 180, hasAudio: false, hasAlpha: false,
      });
    }
    expect(await layers(cut({ mediaId: "narrow-sar", sourceIn: 0, sourceOut: 3 }))).toEqual({ pictures: 2, sounds: 1 });
    expect(await layers(cut({ mediaId: "wide-sar", sourceIn: 0, sourceOut: 3 }))).toEqual({ pictures: 1, sounds: 1 });

    // A quarter-turn display rotation inverts SAR as shown: 240x180 SAR 4:3 rotated 90° displays as
    // 180x240 SAR 3:4 (135x240), so on a square canvas it leaves bars and must keep V1.
    const rotatedSar = path.join(dir, "rotated-sar.mp4");
    await runCapture(resolveFfmpeg(), [
      "-hide_banner", "-nostdin", "-loglevel", "error", "-y",
      "-display_rotation", "90", "-i", path.join(dir, "wide-sar.mp4"), "-c", "copy", rotatedSar,
    ]);
    expect(await probeMedia(rotatedSar)).toMatchObject({ width: 180, height: 240, rotation: 90 });
    project.media.push({
      id: "rotated-sar", kind: "video", name: "rotated-sar.mp4", path: "rotated-sar.mp4",
      duration: 3, fps: 30, width: 180, height: 240, hasAudio: false, hasAlpha: false,
    });
    expect(await layers(cut({ mediaId: "rotated-sar", sourceIn: 0, sourceOut: 3 }), { start: 0, end: 2 }, { width: 120, height: 120 }))
      .toEqual({ pictures: 2, sounds: 1 });

    // Stills ignore non-square pixel-aspect tags (matching image viewers), so an opaque 320x180 PNG with
    // SAR 8:9 covers a 16:9 canvas and renders full width without background bars at the sides.
    const sarPng = path.join(dir, "sar-still.png");
    await runCapture(resolveFfmpeg(), [
      "-hide_banner", "-nostdin", "-loglevel", "error", "-y",
      "-f", "lavfi", "-i", "color=c=red:s=320x180,setsar=8/9", "-frames:v", "1", sarPng,
    ]);
    const pngProbe = await probeMedia(sarPng);
    expect((pngProbe.raw as { streams?: Array<{ sample_aspect_ratio?: string }> }).streams?.[0]?.sample_aspect_ratio).toBe("8:9");
    expect(sampleAspectRatio(pngProbe)).toBeCloseTo(8 / 9);
    project.media.push({
      id: "sar-still", kind: "image", name: "sar-still.png", path: "sar-still.png",
      width: 320, height: 180, hasAudio: false, hasAlpha: false,
    });
    const stillTimeline = cut({ mediaId: "sar-still", sourceIn: 0, sourceOut: 3 });
    expect(await layers(stillTimeline)).toEqual({ pictures: 1, sounds: 1 });
    const stillOut = path.join(dir, "sar-still-covered.mp4");
    await renderRange(project, stillTimeline, { start: 0, end: 0.2 }, stillOut, {
      mediaRoot: dir, quality: "preview", height: 90, hwaccel: "none", pictureOnly: true,
    });
    const { stdout: stillRgb } = await runCapture(resolveFfmpeg(), [
      "-v", "error", "-i", stillOut, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-",
    ]);
    const midRow = 45 * 160 * 3;
    expect(stillRgb[midRow]).toBeGreaterThan(200);
    expect(stillRgb[midRow + 159 * 3]).toBeGreaterThan(200);

    const out = path.join(dir, "covered.mp4");
    await renderRange(project, cut(), { start: 0, end: 2 }, out, { mediaRoot: dir, quality: "preview", height: 90 });
    expect(await probeOut(out)).toMatchObject({ width: 160, height: 90, hasAudio: true });
  });

  it("reveals the underlying picture when the upper video stream ends before its audio", async () => {
    const source = path.join(dir, "trailing-audio.mp4");
    await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "color=red:s=64x64:r=30:d=1",
      "-f", "lavfi", "-i", "anullsrc=r=48000:d=2", "-c:v", "libx264", "-c:a", "aac", source]);
    const project = createProject("Layers", { width: 64, height: 64 });
    project.media.push({ id: "top", kind: "video", name: "top", path: source, duration: 2,
      width: 64, height: 64, fps: 30, hasAudio: true, hasAlpha: false });
    const timeline = timelineFromKeepRanges(project.id, "top", [{ start: 0, end: 2 }]);
    timeline.tracks.unshift({ id: "under", name: "Under", kind: "video", hidden: false, muted: false,
      clips: [{ kind: "color", id: "card", enabled: true, color: "blue", opacity: 1, timelineIn: 0, timelineOut: 2 }] });
    const output = path.join(dir, "trailing-audio-delivery.mp4");
    await renderFullCached(project, timeline, path.join(dir, "trailing-audio-cache"), output, { mediaRoot: dir, quality: "delivery" });
    const pixel = async (time: number) => (await runCapture(resolveFfmpeg(), ["-v", "error", "-ss", String(time), "-i", output,
      "-an", "-frames:v", "1", "-vf", "scale=1:1,format=rgb24", "-f", "rawvideo", "-"])).stdout;
    expect((await pixel(0.5))[0]).toBeGreaterThan(240);
    expect((await pixel(1.5))[2]).toBeGreaterThan(240);
  });

  it("exports at original quality with the software encoder and 320 kb/s sound, in a cache of its own", async () => {
    const source = path.join(dir, "best-source.mp4");
    await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=128x72:r=30:d=2",
      "-f", "lavfi", "-i", "anoisesrc=r=48000:d=2:a=0.5", "-ac", "2", "-c:v", "libx264", "-c:a", "aac", "-b:a", "512k", source]);
    const project = createProject("Best", { width: 128, height: 72 });
    project.media.push({ id: "cam", kind: "video", name: "cam", path: source, duration: 2,
      width: 128, height: 72, fps: 30, hasAudio: true, hasAlpha: false });
    // Two pieces, so the export encodes rather than copying the original picture.
    const timeline = timelineFromKeepRanges(project.id, "cam", [{ start: 0, end: 0.8 }, { start: 1.2, end: 2 }]);
    const cache = path.join(dir, "best-cache");
    const audioRate = async (file: string) => Number(JSON.parse((await runCapture(resolveFfprobe(), ["-v", "error", "-select_streams", "a:0",
      "-show_entries", "stream=bit_rate", "-of", "json", file])).stdout.toString()).streams[0].bit_rate);
    const best = await renderFullCached(project, timeline, cache, path.join(dir, "best.mp4"),
      { mediaRoot: dir, quality: "delivery", hwaccel: "auto", best: true });
    expect(best.encoder).toBe("libx264");
    expect(best.rendered).toBeGreaterThan(0);
    expect(await audioRate(path.join(dir, "best.mp4"))).toBeGreaterThan(230_000);
    // A regular delivery export of the same cut doesn't reuse the best sections or sound.
    const high = await renderFullCached(project, timeline, cache, path.join(dir, "high.mp4"),
      { mediaRoot: dir, quality: "delivery", hwaccel: "none" });
    expect(high.reused).toBe(0);
    const highRate = await audioRate(path.join(dir, "high.mp4"));
    expect(highRate).toBeGreaterThan(190_000);
    // A compressed export takes 128 kb/s sound, so each level's file differs from the next.
    await renderFullCached(project, timeline, cache, path.join(dir, "compressed.mp4"),
      { mediaRoot: dir, quality: "preview", exportHeight: 72, hwaccel: "none" });
    expect(await audioRate(path.join(dir, "compressed.mp4"))).toBeLessThan(150_000);
    // The player's preview is what the editor judges the sound by, so it sounds as the High export does.
    await renderFullCached(project, timeline, cache, path.join(dir, "preview.mp4"), { mediaRoot: dir, quality: "preview", hwaccel: "none" });
    expect(await audioRate(path.join(dir, "preview.mp4"))).toBeGreaterThan(highRate * 0.95);
    await renderRange(project, timeline, { start: 0, end: 1.6 }, path.join(dir, "window.mp4"), { mediaRoot: dir, quality: "preview", hwaccel: "none" });
    expect(await audioRate(path.join(dir, "window.mp4"))).toBeGreaterThan(highRate * 0.9);
  });

  it("shows a delayed camera only during its picture stream and preserves the earlier sound", async () => {
    const source = path.join(dir, "delayed-camera.mp4");
    await runCapture(resolveFfmpeg(), ["-v", "error", "-itsoffset", "0.5", "-f", "lavfi", "-i", "color=red:s=64x64:r=30:d=1",
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:d=1.5", "-fps_mode:v", "passthrough", "-c:v", "libx264", "-c:a", "aac", source]);
    const project = createProject("Camera offset", { width: 64, height: 64 });
    project.media.push({ id: "top", kind: "video", name: "top", path: source, duration: 1.5,
      width: 64, height: 64, fps: 30, hasAudio: true, hasAlpha: false });
    const timeline = timelineFromKeepRanges(project.id, "top", [{ start: 0, end: 1.5 }]);
    timeline.tracks.unshift({ id: "under", name: "Under", kind: "video", hidden: false, muted: false,
      clips: [{ kind: "color", id: "card", enabled: true, color: "blue", opacity: 1, timelineIn: 0, timelineOut: 1.5 }] });
    for (const start of [0, 0.2]) {
      const output = path.join(dir, `delayed-camera-${start}.mp4`);
      await renderRange(project, timeline, { start, end: 1.5 }, output, { mediaRoot: dir, quality: "preview" });
      const decode = ["-v", "error", "-i", output];
      const { stdout } = await runCapture(resolveFfmpeg(), [...decode, "-an", "-vf", "scale=1:1,format=rgb24", "-f", "rawvideo", "-"]);
      const pixel = (t: number, channel: number) => stdout[Math.round((t - start) * 30) * 3 + channel];
      expect(pixel(start + 0.1, 2)).toBeGreaterThan(240);
      expect(pixel(0.6, 0)).toBeGreaterThan(240);
      expect(pixel(1.25, 0)).toBeGreaterThan(240);
      const sound = await runCapture(resolveFfmpeg(), [...decode, "-vn", "-ac", "1", "-ar", "48000", "-f", "s16le", "-"]);
      const firstTone = new Int16Array(sound.stdout.buffer, sound.stdout.byteOffset, sound.stdout.length / 2)
        .findIndex(sample => Math.abs(sample) > 1000);
      expect(firstTone).toBeGreaterThanOrEqual(0);
      expect(firstTone / 48000).toBeLessThan(0.02);
    }
  });

  // One is a whole picture late in a file that rounds its times to the millisecond, so a little less than that.
  it.each([["mp4", 40, "aac"], ["mkv", 33, "flac"]])("opens on a camera's first picture when it comes a moment after its sound, in an .%s file", async (type, late, codec) => {
    const source = path.join(dir, `camera-after-sound.${type}`);
    // Red, then green from its second picture, 33 ms later.
    await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "color=red:s=64x64:r=30:d=1", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:d=1.04",
      "-vf", `drawbox=color=lime:t=fill:enable='gte(n,1)',settb=1/1000,setpts=PTS+${late}`, "-fps_mode:v", "passthrough", "-enc_time_base:v", "1:1000", "-c:v", "libx264", "-c:a", codec, source]);
    const probe = await probeMedia(source);
    expect(probe.videoStart).toBeCloseTo(late / 1000, 3);
    const project = createProject("Late camera", { width: 64, height: 64 });
    project.media.push({ id: "top", kind: "video", name: "top", path: source, ...probeToAssetFields(probe), previewClock: probe.previewClock });
    const timeline = timelineFromKeepRanges(project.id, "top", [{ start: 0, end: 1 }]);
    timeline.tracks.unshift({ id: "under", name: "Under", kind: "video", hidden: false, muted: false,
      clips: [{ kind: "color", id: "card", enabled: true, color: "blue", opacity: 1, timelineIn: 0, timelineOut: 1 }] });
    const output = path.join(dir, `camera-after-sound-${type}-out.mp4`);
    await renderRange(project, timeline, { start: 0, end: 1 }, output, { mediaRoot: dir, quality: "preview" });
    const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", "-i", output, "-an", "-vf", "scale=1:1,format=rgb24", "-f", "rawvideo", "-"]);
    const colour = (i: number) => ["red", "green", "blue"][[...stdout.subarray(i * 3, i * 3 + 3)].reduce((best, v, k, all) => v > all[best]! ? k : best, 0)];
    // Its pictures keep their own times: the second still comes about two frames in.
    expect(Array.from({ length: 5 }, (_, i) => colour(i))).toEqual(["red", "red", "green", "green", "green"]);
  });

  it("encodes adjacent preview sections from one decode exactly as if each were rendered alone", async () => {
    const { project, timeline } = fixture();
    const cacheDir = path.join(dir, "run-cache");
    const before = spawnStats.ffmpeg;
    const run = await renderFullCached(project, timeline, cacheDir, path.join(dir, "run.mp4"), { mediaRoot: dir, height: 180, segmentSeconds: 1 });
    expect(run.segments.length).toBeGreaterThan(2);
    expect(run.rendered).toBe(run.segments.length);
    // One encode for every section and the continuous program audio. The sections are joined here.
    expect(spawnStats.ffmpeg - before).toBe(2);
    const frames = async (file: string) => Number((await runCapture(resolveFfprobe(), ["-v", "error", "-count_frames", "-select_streams", "v:0",
      "-show_entries", "stream=nb_read_frames", "-of", "csv=p=0", file])).stdout.toString().trim());
    const samples = async (file: string) =>
      (await runCapture(resolveFfmpeg(), ["-v", "error", "-i", file, "-vn", "-ac", "1", "-ar", "48000", "-f", "s16le", "-"])).stdout.length / 2;
    for (const [k, segment] of run.segments.entries()) {
      const alone = path.join(dir, `alone-${k}.mp4`);
      await renderRange(project, timeline, segment.range, alone, { mediaRoot: dir, quality: "preview", height: 180 });
      expect(await frames(segment.file)).toBe(await frames(alone));
      // Same pictures in the same order. Only an animated position exactly on a pixel
      // boundary may round differently, because the shared clock reads t a few ulps off.
      const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", "-i", segment.file, "-i", alone, "-lavfi", "[0:v][1:v]psnr=stats_file=-", "-f", "null", "-"]);
      const psnr = stdout.toString().split("\n").filter(Boolean).map(line => Number(/psnr_avg:(\S+)/.exec(line)![1]!.replace("inf", "Infinity")));
      expect(Math.min(...psnr)).toBeGreaterThan(35);
      expect((await probeOut(segment.file)).hasAudio).toBe(false);
    }
    // One continuous AAC program supplies the sound. Only the last AAC packet can be padded.
    expect(Math.abs(await samples(run.output) - run.duration * 48000)).toBeLessThan(1024);
  });

  it("builds a graph ffmpeg accepts and renders a 1 s preview", async () => {
    const { project, timeline } = fixture();
    const graph = await buildFilterGraph(project, timeline, { start: 0.5, end: 1.5 }, { mediaRoot: dir });
    try {
      // Only c1 is visible. Its 44.1 kHz sound starts reading earlier to resample onto the 48 kHz project clock.
      expect(graph.inputs.filter(f => !path.basename(f).startsWith("caption-"))).toEqual([src, src]);
      // ffmpeg 7+ reads the graph file with -/filter_complex; older builds (Ubuntu's 6.x) need the script flag.
      expect(graph.args.some((a) => a === "-/filter_complex" || a === "-filter_complex_script")).toBe(true);
      if (hasChrome()) {
        expect(graph.inputs.some(f => path.basename(f).startsWith("caption-"))).toBe(true);
      } else {
        expect(graph.graph).toContain("drawtext=");
      }
      expect(graph.graph).toContain("overlay=");
      expect(graph.graph).toContain("fade=t=in");
      expect(graph.hasAudio).toBe(true);
    } finally {
      await graph.cleanup();
    }

    const out = path.join(dir, "range.mp4");
    const progress: number[] = [];
    const r = await renderRange(project, timeline, { start: 0.5, end: 1.5 }, out, {
      mediaRoot: dir,
      quality: "preview",
      height: 180,
      onProgress: (p) => progress.push(p),
    });
    expect(r.encoder).toBe("libx264");
    expect(progress.at(-1)).toBe(1);
    const p = await probeOut(out);
    expect(Math.abs(p.duration - 1)).toBeLessThan(0.06);
    expect(p.width).toBe(320);
    expect(p.height).toBe(180);
    expect(p.fps).toBe(30);
    expect(p.hasAudio).toBe(true);
    expect(await longestKeyframeGap(out, 1)).toBeLessThanOrEqual(0.5 + 1 / 30);
  });

  it("renders a range with the keyframed graphic, speed change and unknown effect", async () => {
    const { project, timeline } = fixture();
    const out = path.join(dir, "range2.mp4");
    const r = await renderRange(project, timeline, { start: 2.5, end: 4 }, out, { mediaRoot: dir, height: 90 });
    expect(r.warnings.some((w) => w.includes('unknown effect type "nope"'))).toBe(true);
    const p = await probeOut(out);
    expect(Math.abs(p.duration - 1.5)).toBeLessThan(0.06);
    expect(p.width).toBe(160);
    expect(p.height).toBe(90);
  });

  describe("frame edges", () => {
    const common = ["-hide_banner", "-nostdin", "-loglevel", "error", "-y"];
    const size = 64 * 64 * 3;
    const stills = createProject("Edges", { width: 64, height: 64, fps: 30, aspect: "custom" });
    const track = (clips: Timeline["tracks"][number]["clips"], kind: "video" | "caption" = "video") =>
      ({ id: kind, kind, name: kind, muted: false, hidden: false, clips });
    const edit = (...tracks: Timeline["tracks"]): Timeline =>
      ({ version: "draft", parent: null, projectId: stills.id, name: "Main", background: "#000000", markers: [], tracks });
    /** Every frame of the range as raw RGB, composited as a render composites it. */
    async function pictures(project: Project, timeline: Timeline, range: { start: number; end: number }, inputLoops?: boolean, singleFrame = false) {
      const graph = await buildFilterGraph(project, timeline, range, { mediaRoot: dir, pictureOnly: true, singleFrame });
      try {
        if (inputLoops !== undefined) expect(graph.args.includes("-loop")).toBe(inputLoops);
        const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", ...graph.args, "-pix_fmt", "rgb24", "-f", "rawvideo", "-"]);
        expect(stdout.length).toBe(Math.round((range.end - range.start) * project.settings.fps) * size);
        return Array.from({ length: stdout.length / size }, (_, frame) => stdout.subarray(frame * size, (frame + 1) * size));
      } finally { await graph.cleanup(); }
    }
    /** One letter a frame: r or b for a red or blue centre, a dot for the black background. */
    const centres = (frames: Buffer[]) => frames.map(frame => {
      const [r, , b] = frame.subarray((32 * 64 + 32) * 3);
      return r! > 200 && b! < 60 ? "r" : b! > 200 && r! < 60 ? "b" : r! < 30 && b! < 30 ? "." : "?";
    }).join("");

    beforeAll(async () => {
      for (const colour of ["red", "blue"]) {
        await runCapture(resolveFfmpeg(), [...common, "-f", "lavfi", "-i", `color=c=${colour}:s=64x64:r=30:d=4`, "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", path.join(dir, `${colour}.mp4`)]);
      }
      // The GIF turns blue after its first picture, and a still shows only the first.
      await runCapture(resolveFfmpeg(), [...common, "-f", "lavfi", "-i", "color=c=red:s=64x64:r=10:d=0.1", "-f", "lavfi", "-i", "color=c=blue:s=64x64:r=10:d=0.9",
        "-filter_complex", "[0][1]concat=n=2", path.join(dir, "blink.gif")]);
      await runCapture(resolveFfmpeg(), [...common, "-i", path.join(dir, "red.mp4"), "-frames:v", "1", "-c", "copy", path.join(dir, "one.mp4")]);
      await runCapture(resolveFfmpeg(), [...common, "-f", "lavfi", "-i", "color=c=red:s=64x64:d=0.1,format=rgb24", "-frames:v", "1", "-update", "1", path.join(dir, "red.png")]);
    });

    it("shows no background between two clips, whichever frame the cut is on", async () => {
      const movie = (id: string) => ({ id, kind: "video" as const, name: id, path: `${id}.mp4`, duration: 4, fps: 30, width: 64, height: 64, hasAudio: false, hasAlpha: false });
      stills.media = [movie("red"), movie("blue")];
      // 20/30 and 41/30 s are written a hair late at six decimals (0.666667), 61/30 and 82/30 a hair early (2.033333).
      const cuts = [0, 20, 41, 61, 82, 90];
      const clips = cuts.slice(0, -1).map((cut, i) => makeMediaClip(i % 2 ? "blue" : "red", 1, 1 + (cuts[i + 1]! - cut) / 30, cut / 30));
      expect(centres(await pictures(stills, edit(track(clips)), { start: 0, end: 3 })))
        .toBe("r".repeat(20) + "b".repeat(21) + "r".repeat(20) + "b".repeat(21) + "r".repeat(8));
    });

    /** An import, with the picture clock a recording at a steady rate is given. */
    const recording = (id: string, fps = 30, steady = true) => ({ id, kind: "video" as const, name: id, path: `${id}.mp4`, duration: 4, fps, width: 64, height: 64, hasAudio: false, hasAlpha: false,
      ...(steady && { previewClock: { frameRate: `${fps}/1`, startPts: 0, videoStart: 0 } }) });
    const look = { effects: [{ type: "saturation", params: { value: 1.2 }, enabled: true }] };
    const zoom = { keyframes: [{ time: 0, transform: { scale: 1 }, ease: "linear" as const }, { time: 2, transform: { scale: 1.1 }, ease: "linear" as const }] };

    it.each([
      // Read from between two pictures, a take begins with the later one, and so has one picture fewer than its frames.
      { takes: "an unsteady recording", steady: false, from: 0.51, change: {} },
      { takes: "a steady one with a colour effect", steady: true, from: 0.51, change: look },
      // There one picture lasts more than three frames.
      { takes: "a steady one with a colour effect at a third of its speed", steady: true, from: 0.505, change: { ...look, speed: 0.3 } },
      // Whole pictures placed a fifth of a frame late.
      { takes: "a steady one, untouched", steady: true, from: 1, change: {} },
      // Moving graphics too. Scarlet's own can have no saved clock.
      { takes: "an imported animation", steady: true, from: 1, change: {}, asset: { kind: "graphic" as const } },
      { takes: "a zoomed title", steady: false, from: 1, change: zoom, asset: { kind: "graphic" as const, graphic: { source: "title.html" } } },
      { takes: "a title with a colour effect", steady: true, from: 0.51, change: look, asset: { kind: "graphic" as const, graphic: { source: "title.html" } } },
    ])("shows no background where a cut falls between two frames of $takes", async ({ steady, from, change, asset }) => {
      stills.media = ["red", "blue"].map(id => ({ ...recording(id, 30, steady), ...asset }));
      const cuts = [0, 79.21, 99.21, 120];
      const clips = cuts.slice(0, -1).map((cut, i) => ({ ...makeMediaClip(i % 2 ? "blue" : "red", from,
        from + (cuts[i + 1]! - cut) / 30 * ((change as Partial<MediaClip>).speed ?? 1), cut / 30), ...change }));
      expect(centres(await pictures(stills, edit(track(clips)), { start: 0, end: 4 }))).toBe("r".repeat(80) + "b".repeat(20) + "r".repeat(20));
    });

    it("shows an insert at another rate on its last frame, when it starts between two of its pictures", async () => {
      await runCapture(resolveFfmpeg(), [...common, "-f", "lavfi", "-i", "color=c=blue:s=64x64:r=25:d=4", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", path.join(dir, "insert.mp4")]);
      stills.media = [recording("red"), recording("insert", 25)];
      const insert = { ...track([makeMediaClip("insert", 1.002, 1.002 + 20.28 / 30, 1)]), id: "broll" };
      expect(centres(await pictures(stills, edit(track([makeMediaClip("red", 0, 4, 0)]), insert), { start: 0, end: 2 })))
        .toBe("r".repeat(30) + "b".repeat(21) + "r".repeat(9));
    });

    it.each([
      // Read from just after picture 15. Picture 45 comes a tick late, which puts it past the end.
      { when: "a picture at its end comes a moment late", times: "20*N+eq(N,45)", from: 0.501, start: 30, end: 60 },
      // Read from just after picture 118. There is no picture 119.
      { when: "a picture at its start is missing", times: "round(19.5*N)", gone: "eq(n,119)", from: 3.84, start: 39.8, end: 94.09 },
      // A screen recorder writes no picture until the screen changes. A third of a second of that is left at the start.
      { when: "it starts while the screen stood still", average: 28.125, gone: "between(n,40,54)", from: 1.5, start: 30, end: 60.4 },
      { when: "it starts while the screen stood still, at a faster rate", rate: 60, average: 56.25, gone: "between(n,80,109)", from: 1.5, start: 30, end: 60 },
      // A Matroska file of one gives its full rate as the average too.
      { when: "it starts while the screen stood still, in a file that looks steady", type: "mkv", gone: "between(n,40,54)", from: 1.51, start: 30, end: 60.4, change: look },
    ])("shows an uneven recording on its clip's last frame when $when", async ({ rate = 30, average = rate, times = `${600 / rate}*N`, gone = "0", type = "mp4", from, start, end, change = {} }) => {
      await runCapture(resolveFfmpeg(), [...common, "-f", "lavfi", "-i", `color=c=blue:s=64x64:r=${rate}:d=8`, "-vf", `settb=1/600,setpts='${times}',select='not(${gone})'`,
        "-fps_mode", "passthrough", "-enc_time_base", "1:600", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-video_track_timescale", "600", path.join(dir, `phone.${type}`)]);
      stills.media = [recording("red"), { ...recording("phone", average, type === "mkv"), path: `phone.${type}`, duration: 8 }];
      const clips = [makeMediaClip("red", 0, start / 30, 0), { ...makeMediaClip("phone", from, from + (end - start) / 30, start / 30), ...change }, makeMediaClip("red", 1, 3, end / 30)];
      expect(centres(await pictures(stills, edit(track(clips)), { start: 0, end: 4 })))
        .toBe("r".repeat(Math.ceil(start)) + "b".repeat(Math.ceil(end) - Math.ceil(start)) + "r".repeat(120 - Math.ceil(end)));
    });

    it.each([
      { look: "plain", start: 120, from: 0 }, { look: "zoomed", start: 120, from: 0 },
      { look: "plain", start: 119.7, from: 0 }, { look: "zoomed", start: 119.7, from: 0 },
      // Its first picture comes almost a frame after the cut.
      { look: "zoomed", start: 120, from: 0.501 },
    ])("shows a stretch that speeds up from its first frame to its last ($look, from frame $start and $from s)", async ({ look, start, from }) => {
      stills.media = [recording("red"), recording("blue")];
      const length = (156.25 - start) / 30;
      const ramp = { ...makeMediaClip("blue", from, 4, start / 30),
        speedKeyframes: [{ time: 0, speed: 1, ease: "linear" as const }, { time: length, speed: 4, ease: "linear" as const }],
        ...(look === "zoomed" && { keyframes: [{ time: 0, transform: { scale: 1 }, ease: "linear" as const }, { time: length, transform: { scale: 1.1 }, ease: "linear" as const }] }) };
      ramp.sourceOut = mediaSourceWindow(ramp, 0, length).end;
      // What follows it starts on the next whole frame.
      const clips = [makeMediaClip("red", 0, start / 30, 0), ramp, makeMediaClip("red", 1, 2, 157 / 30)];
      expect(centres(await pictures(stills, edit(track(clips)), { start: 3, end: 6 }))).toBe("r".repeat(30) + "b".repeat(37) + "r".repeat(23));
    });

    it("rounds the cropped inset and preserves source transparency and clip opacity", async () => {
      stills.media = [{ id: "camera", kind: "graphic", name: "camera", path: "logo.png", hasAlpha: true }];
      // Crop the 64 × 64 half-transparent red source to 32 × 48, then fit it in the bottom right.
      const inset = makeMediaClip("camera", 0, 1, 0, { opacity: 0.8, transform: {
        x: 0.25, y: 0.125, scale: 0.75, rotation: 0, cropLeft: 0.25, cropRight: 0.25, cropTop: 0.25, cropBottom: 0, cornerRadius: 0.25,
      } });
      const timeline = edit(track([inset]));
      timeline.background = "#00FF00";
      const [frame] = await pictures(stills, timeline, { start: 0, end: 1 / 30 });
      const pixel = (x: number, y: number) => frame!.subarray((y * 64 + x) * 3, (y * 64 + x) * 3 + 3);
      for (const [x, y] of [[32, 16], [63, 16], [32, 63], [63, 63]] as const) {
        expect(pixel(x, y)[1]).toBeGreaterThan(240);
      }
      // Inside the frame the 50% source alpha and 80% clip opacity give 40% red.
      expect(pixel(48, 40)[0]).toBeCloseTo(102, -1);
      expect(pixel(48, 40)[1]).toBeCloseTo(153, -1);
      // Two pixels in from either edge falls partly inside the eight-pixel arc.
      const luma = (rgb: Buffer) => rgb[0]! * 0.299 + rgb[1]! * 0.587 + rgb[2]! * 0.114;
      expect(luma(pixel(34, 18))).toBeGreaterThan(luma(pixel(48, 40)) + 4);
      expect(luma(pixel(34, 18))).toBeLessThan(luma(pixel(32, 16)) - 4);
    });

    it("rounds an opaque layer's corners on its first frame alone, with the pixels rounding every frame gave", async () => {
      const movie = { id: "red", kind: "video" as const, name: "red", path: "red.mp4", duration: 4, fps: 30, width: 64, height: 64, hasAudio: false };
      const inset = makeMediaClip("red", 0, 0.5, 0, { transform: {
        x: 0.25, y: 0.125, scale: 0.75, rotation: 0, cropLeft: 0.25, cropRight: 0.25, cropTop: 0.25, cropBottom: 0, cornerRadius: 0.25,
      } });
      const timeline = edit(track([inset]));
      timeline.background = "#00FF00";
      const graphOf = async () => {
        const graph = await buildFilterGraph(stills, timeline, { start: 0, end: 0.5 }, { mediaRoot: dir, pictureOnly: true });
        await graph.cleanup();
        return graph.graph;
      };
      // Known to be opaque: one mask, laid on every frame.
      stills.media = [{ ...movie, hasAlpha: false }];
      expect(await graphOf()).toContain("alphamerge");
      const once = await pictures(stills, timeline, { start: 0, end: 0.5 });
      // Not known to be: each frame's own alpha is rounded.
      stills.media = [movie];
      expect(await graphOf()).not.toContain("alphamerge");
      const everyFrame = await pictures(stills, timeline, { start: 0, end: 0.5 });
      expect(once).toHaveLength(15);
      expect(Buffer.concat(once).equals(Buffer.concat(everyFrame))).toBe(true);
    });

    it("holds a still for exactly its clip: a PNG, a GIF's first picture, a one-picture movie and a colour", async () => {
      for (const [name, inputLoops] of [["red.png", false], ["blink.gif", false], ["one.mp4", false]] as const) {
        // Import calls each of them a still. A GIF's palette can hold transparency, which makes it a graphic.
        const kind = detectMediaKind(await probeMedia(path.join(dir, name)));
        expect(kind).toBe(name === "blink.gif" ? "graphic" : "image");
        stills.media = [{ id: "still", kind, name, path: name, hasAlpha: kind === "graphic" }];
        // Twenty frames from frame 1 (written a hair early, 0.033333) and from frame 2 (a hair late, 0.066667).
        for (const first of [1, 2]) {
          const timeline = edit(track([makeMediaClip("still", 0, 20 / 30, first / 30)]));
          expect([name, first, centres(await pictures(stills, timeline, { start: 0, end: 1 }, inputLoops))])
            .toEqual([name, first, ".".repeat(first) + "r".repeat(20) + ".".repeat(10 - first)]);
          // The same clip from its sixth frame on.
          expect([name, first, centres(await pictures(stills, timeline, { start: (first + 5) / 30, end: 0.9 }, inputLoops))])
            .toEqual([name, first, "r".repeat(15) + ".".repeat(7 - first)]);
        }
      }
      for (const first of [1, 2]) {
        const colour = { id: "colour", kind: "color" as const, timelineIn: first / 30, timelineOut: (first + 20) / 30, color: "#FF0000", opacity: 1, enabled: true };
        expect([first, centres(await pictures(stills, edit(track([colour])), { start: 0, end: 1 }))])
          .toEqual([first, ".".repeat(first) + "r".repeat(20) + ".".repeat(10 - first)]);
      }
    });

    it("holds a still, a held frame or a colour through its last frame, wherever in a frame it ends", async () => {
      // Two chart pictures met 0.4 of a frame into one: the first was counted out a frame early and the second starts
      // on the frame after, so the frame between them showed only what was under them (2026-12-15).
      const movie = { id: "blue", kind: "video" as const, name: "blue", path: "blue.mp4", duration: 4, fps: 30, width: 64, height: 64, hasAudio: false, hasAlpha: false };
      stills.media = [{ id: "red", kind: "image", name: "red.png", path: "red.png", hasAlpha: false }, movie];
      const keyframes = [{ time: 0, transform: { scale: 1 } }, { time: 0.3, transform: { scale: 1.2 } }];
      // Where the first starts and the two meet, in frames; the frame in which they meet is the first one's.
      for (const [start, cut] of [[0, 10.408], [0, 10.6], [3.4, 9.1], [3.49, 8.98], [3.7, 9.3]] as const) {
        const from = start / 30, to = cut / 30, first = Math.ceil(start), firstNext = Math.ceil(cut);
        const shown = ".".repeat(first) + "r".repeat(firstNext - first) + "b".repeat(20 - firstNext);
        const next = makeMediaClip("blue", 1, 1 + (20 - cut) / 30, to, { freezeFrame: true });
        const colour = { id: "colour", kind: "color" as const, timelineIn: from, timelineOut: to, color: "#FF0000", opacity: 1, enabled: true };
        for (const [name, held] of [
          ["still", makeMediaClip("red", 0, to - from, from)],
          ["moving still", makeMediaClip("red", 0, to - from, from, { keyframes })],
          ["colour", colour],
        ] as const) {
          const timeline = edit(track([held, next]));
          expect([name, start, cut, centres(await pictures(stills, timeline, { start: 0, end: 20 / 30 }))]).toEqual([name, start, cut, shown]);
          // A section that begins inside the frame the two meet in has only that sliver of the first.
          const late = firstNext - 1;
          expect([name, start, cut, centres(await pictures(stills, timeline, { start: late / 30, end: 20 / 30 }))]).toEqual([name, start, cut, shown.slice(late)]);
        }
      }
      // A held frame of footage ends the same way, over the black background.
      const frozen = edit(track([makeMediaClip("blue", 1, 1 + 5.7 / 30, 3.4 / 30, { freezeFrame: true })]));
      expect(centres(await pictures(stills, frozen, { start: 0, end: 15 / 30 }))).toBe("....bbbbbb.....");
    });

    it("holds an AVIF or HEIC photo, which FFmpeg opens as a movie rather than as an image", async (ctx) => {
      // A phone's photos are HEIC; AVIF is the same container. The image reader's loop option is unknown to it.
      const encoders = await ffmpeg.ffmpegEncoders();
      const av1 = ["libsvtav1", "libaom-av1", "librav1e"].find(name => encoders.has(name));
      if (!av1) return ctx.skip();
      await runCapture(resolveFfmpeg(), [...common, "-f", "lavfi", "-i", "color=c=red:s=64x64", "-frames:v", "1", "-c:v", av1, "-pix_fmt", "yuv420p", path.join(dir, "red.avif")]);
      const kind = detectMediaKind(await probeMedia(path.join(dir, "red.avif")));
      expect(kind).toBe("image");
      stills.media = [{ id: "still", kind, name: "red.avif", path: "red.avif", hasAlpha: false }];
      const timeline = edit(track([makeMediaClip("still", 0, 20 / 30, 1 / 30)]));
      expect(centres(await pictures(stills, timeline, { start: 0, end: 1 }, false))).toBe("." + "r".repeat(20) + ".".repeat(9));
    });

    it("draws a caption on its own frames only, so two in a row never share one", async () => {
      const caption = (id: string, from: number, to: number, y: number) =>
        ({ id, kind: "caption" as const, timelineIn: from / 30, timelineOut: to / 30, text: "MMMM", enabled: true, style: { y, fontSize: 0.3, color: "#FFFFFF" } });
      // The upper caption is on frames 5 to 14 and the lower on 15 to 19: 5/30 and 20/30 s are written a hair late.
      const frames = await pictures(stills, edit(track([caption("upper", 5, 15, 0.25), caption("lower", 15, 20, 0.75)], "caption")), { start: 0, end: 1 });
      const lit = (frame: Buffer, half: 0 | 1) => frame.subarray(half * size / 2, (half + 1) * size / 2).some(value => value > 128);
      expect(frames.map(frame => (lit(frame, 0) ? "u" : "") + (lit(frame, 1) ? "l" : "") || ".").join(""))
        .toBe(".".repeat(5) + "u".repeat(10) + "l".repeat(5) + ".".repeat(10));
    });

    it("keeps whole-frame pictures and their keys unchanged while reading AAC early at cuts", async () => {
      // This graph includes sound. Give its fixtures the audio stream their catalog entries
      // declare, keeping the silent originals for the picture-only cases. They stand in for HD recordings, whose
      // label is named here because players read files of their size otherwise.
      const mediaRoot = await fs.mkdtemp(path.join(dir, "whole-frames-"));
      await fs.copyFile(path.join(dir, "red.png"), path.join(mediaRoot, "red.png"));
      for (const name of ["red.mp4", "blue.mp4"]) {
        await runCapture(resolveFfmpeg(), [...common, "-i", path.join(dir, name), "-f", "lavfi", "-i",
          "anullsrc=r=48000:cl=stereo:d=4", "-c:v", "copy", "-bsf:v", "h264_metadata=matrix_coefficients=1", "-c:a", "aac", path.join(mediaRoot, name)]);
      }
      const movie = (id: string, hash?: string) => ({ id, kind: "video" as const, name: id, path: `${id}.mp4`, hash, duration: 4, fps: 30, width: 64, height: 64, hasAudio: true, hasAlpha: false, color: { read: COLOR_READ } });
      stills.media = [movie("red", "red-fixture"), movie("blue"), { id: "still", kind: "image", name: "red.png", path: "red.png", hasAlpha: false }];
      // 20/30 and 41/30 s are written a hair late at six decimals, 61/30 and 82/30 a hair early.
      const cuts = [0, 20, 41, 61, 82, 120];
      const main = cuts.slice(0, -1).map((cut, i) => makeMediaClip(i % 2 ? "blue" : "red", 1, 1 + (cuts[i + 1]! - cut) / 30, cut / 30));
      const upper = [
        { id: "colour", kind: "color" as const, timelineIn: 5 / 30, timelineOut: 15 / 30, color: "#00FF00", opacity: 0.5, enabled: true },
        makeMediaClip("still", 0, 10 / 30, 25 / 30),
        // B-roll that fades out before a gap.
        makeMediaClip("red", 2, 2 + 10 / 30, 95 / 30, { videoFadeOut: 0.1, volume: 0.5 }),
      ];
      const words = { id: "words", kind: "caption" as const, timelineIn: 10 / 30, timelineOut: 70 / 30, text: "MMMM", enabled: true };
      const timeline = edit(track(main), track(upper), track([words], "caption"));
      const sections = planSegments(stills, timeline, 1);
      expect(sections.map(range => [Math.round(range.start * 30), Math.round(range.end * 30)])).toEqual([[0, 25], [25, 41], [41, 70], [70, 95], [95, 120]]);
      const preview = { ...beforeSectionColor, quality: "preview" as const, height: 64, encoder: "libx264", captionRenderer: "drawtext" as const };
      const keys = (format: Parameters<typeof segmentKey>[3]) => sections.map(range => segmentKey(stills, timeline, range, format));
      // The steps into the video's colours came later and have tests of their own. An FFmpeg before 7 needs more of them.
      // So did those for a recording that changes its size, the canvas's layout, and a colour drawn once and held.
      const plain = (graph: string) => [`${STILL_COLORS.join(",")},`, `,${VIDEO_COLORS}`, ":color_spaces=bt709:color_ranges=tv", ":eval=frame"].reduce((text, step) => text.replaceAll(step, ""), graph)
        .replaceAll(",format=yuv420p[base]", "[base]").replaceAll("format=rgba,trim=end_frame=1,scale=in_color_matrix=auto:out_color_matrix=bt709:out_range=tv,", "")
        .replace(/,tpad=stop_mode=clone:stop=\d+,select='[^']*'/g, "");
      const drawn = (await ffmpeg.ffmpegMajor() ?? 7) >= 7;
      /** What a graph reads and how it composites it, without the folders this machine keeps things in. */
      const built = async (range: { start: number; end: number }, pictureOnly: boolean) => {
        const graph = await buildFilterGraph(stills, { ...timeline, tracks: timeline.tracks.slice(0, 2) }, range, { mediaRoot, pictureOnly });
        try {
          const reads = graph.args.slice(0, graph.args.indexOf("-map"))
            .filter((arg, i, all) => /^-(ss|t|loop|framerate|i)$/.test(arg) || /^-(ss|t|loop|framerate|i)$/.test(all[i - 1] ?? "")).map(arg => path.basename(arg)).join(" ");
          return { reads, graph: plain(graph.graph) };
        } finally { await graph.cleanup(); }
      };
      const fit = "scale=w='max(2,trunc(iw*sar*min(64/(iw*sar),64/ih)*1/2+1e-9)*2)':h='max(2,trunc(ih*min(64/(iw*sar),64/ih)*1/2+1e-9)*2)':flags=bicubic,format=yuva420p";
      const over = "overlay=x='(W-w)/2':y='(H-h)/2':eof_action=pass";
      const sound = (seconds: string) => `atrim=start=0.1,asetpts=PTS-round(0.1/TB),aresample=first_pts=0,atrim=start=0.1:duration=${seconds},asetpts=PTS-STARTPTS`;
      const stereo = "aformat=sample_rates=48000:channel_layouts=stereo";
      // Preserve the original keys and picture graph. Only the sound reads need AAC history.
      const unchanged = async () => {
        expect(keys(preview)).toEqual([
          "1a0f1984583dcc0501cf73bdc65b53af60c78123e3a7652233a24dc9c2a6c009",
          "a7a1d26c11ae48ee6a65b83eee8b11824b61410ab11e57664fa24fa444a13228",
          "961ae46d1bd87e5e699524bcfb105d5ca6c1ef8d3333bf7bacdfa7257a97ee9f",
          "eb76a82ff401c7e405b84ebaf59cb45dd12eace567a11464ffc2183844d5e73d",
          "090274254ed0a0288462118528f57e04cf6c2f23a5bc7d9e4a31110b82e2bc16",
        ]);
        expect(keys({ ...preview, quality: "delivery", pictureOnly: true })).toEqual([
          "98a06e811bedd04e52ceceb78290e7f8b002aa19ce06e37dd86bdb949e1d1cb4",
          "363e4b3723057e0c4aa320d517a6eb383d1f0885cfc284f732c5e04e00fec50c",
          "12caeafc9eadb02aab7486f84551b0f0fe20c161ddc51013e2999870ecb337f3",
          "7455d1ddd218675c5c738a4a11dfae7107bf8e1c627f0f96a704cd8a5446281c",
          "697b6852a16b5e90869209a90e59c98ccdc96ad297c7ab62af43ab48fc2c7c99",
        ]);
        expect(await built({ start: 0, end: 4 }, false)).toEqual({
          reads: "-ss 1 -t 0.666667 -i red.mp4 -ss 0.8 -t 0.966667 -i red.mp4 " +
            "-ss 1 -t 0.7 -i blue.mp4 -ss 0.8 -t 1 -i blue.mp4 " +
            "-ss 1 -t 1.266667 -i red.mp4 -ss 0.8 -t 1.566667 -i red.mp4 -t 0.333333 -i red.png " +
            "-ss 2 -t 0.333333 -i red.mp4 -ss 1.8 -t 0.633333 -i red.mp4",
          graph: !drawn ? expect.any(String) : [
            "color=c=0x000000:s=64x64:r=30:d=4[base]",
            `[0:v]trim=duration=0.666667,setpts=(PTS-STARTPTS),${fit}[v0]`,
            `[base][v0]${over}:enable='gte(t,-0.001)*lt(t,0.665667)'[s1]`,
            `[1:a]${sound("0.666667")},${stereo}[a2]`,
            `[2:v]trim=duration=0.7,setpts=(PTS-STARTPTS),${fit},setpts=PTS+0.666667/TB[v3]`,
            `[s1][v3]${over}:enable='gte(t,0.665667)*lt(t,1.365667)'[s4]`,
            `[3:a]${sound("0.7")},${stereo},adelay=32000S:all=1[a5]`,
            `[0:v]trim=duration=0.666667,setpts=(PTS-STARTPTS),${fit},setpts=PTS+1.366667/TB[v6]`,
            `[s4][v6]${over}:enable='gte(t,1.365667)*lt(t,2.032333)'[s7]`,
            `[1:a]${sound("0.666667")},${stereo},adelay=65600S:all=1[a8]`,
            `[2:v]trim=duration=0.7,setpts=(PTS-STARTPTS),${fit},setpts=PTS+2.033333/TB[v9]`,
            `[s7][v9]${over}:enable='gte(t,2.032333)*lt(t,2.732333)'[s10]`,
            `[3:a]${sound("0.7")},${stereo},adelay=97600S:all=1[a11]`,
            `[4:v]trim=duration=1.266667,setpts=(PTS-STARTPTS),${fit},setpts=PTS+2.733333/TB[v12]`,
            `[s10][v12]${over}:enable='gte(t,2.732333)*lt(t,3.999)'[s13]`,
            `[5:a]${sound("1.266667")},${stereo},adelay=131200S:all=1[a14]`,
            `color=c=0x00FF00@0.5:s=64x64:r=30:d=0.333333,format=yuva420p,${fit},setpts=PTS+round(0.166667/TB)[c15]`,
            `[s13][c15]${over}:enable='gte(t,0.165667)*lt(t,0.499)'[s16]`,
            `[6:v]setsar=1,${fit},loop=loop=-1:size=1:start=0,settb=AVTB,setpts=N/30/TB,fps=30,trim=duration=0.333333,setpts=(PTS-STARTPTS),setpts=PTS+round(0.833333/TB)[v17]`,
            `[s16][v17]${over}:enable='gte(t,0.832333)*lt(t,1.165667)'[s18]`,
            `[7:v]trim=duration=0.333333,setpts=(PTS-STARTPTS),${fit},fade=t=out:st=0.233333:d=0.1:alpha=1,setpts=PTS+3.166667/TB[v19]`,
            `[s18][v19]${over}:enable='gte(t,3.165667)*lt(t,3.499)'[s20]`,
            `[8:a]${sound("0.333333")},volume=0.5,${stereo},adelay=152000S:all=1[a21]`,
            "[s20]trim=duration=4,setpts=PTS-STARTPTS,format=yuv420p[vout]",
            "[a2][a5][a8][a11][a14][a21]amix=inputs=6:normalize=0:duration=longest:dropout_transition=0,apad=whole_dur=4,atrim=duration=4,asetpts=PTS-STARTPTS[aout]",
          ].join(";\n") + "\n",
        });
        // Each section's own graph, which starts inside a clip as often as on a cut: what it reads, and its text by its hash.
        const parts = await Promise.all(sections.map(range => built(range, true)));
        expect(parts.map(part => part.reads)).toEqual([
          "-ss 1 -t 0.666667 -i red.mp4 -ss 1 -t 0.166667 -i blue.mp4",
          "-ss 1.166667 -t 0.533333 -i blue.mp4 -t 0.333333 -i red.png",
          "-ss 1 -t 0.666667 -i red.mp4 -ss 1 -t 0.3 -i blue.mp4",
          "-ss 1.3 -t 0.4 -i blue.mp4 -ss 1 -t 0.433333 -i red.mp4",
          "-ss 1.433333 -t 0.833333 -i red.mp4 -ss 2 -t 0.333333 -i red.mp4",
        ]);
        if (drawn) expect(parts.map(part => createHash("sha256").update(part.graph).digest("hex"))).toEqual([
          "d313164cfe1637c48b1ae1bd729f202b3a2176d6eba619cd220c4e714a77d155",
          "4c1e9045e818568c9d60d70c51614b3b520bf2654906321d533edba990f821ca",
          "67bb43a1c8460794310fb5f92abc01ea23fb612364e6b5d17a5bc13c5c698a19",
          "41b6d2195b5107405ed6dae5eeb6915fafb191042b547c3143de58d45a7edaf1",
          "f8851f861fde99c5cbda0ba773eeac5967b48763aeab12bf6d768e44df4fc3a1",
        ]);
      };
      await unchanged();
      // With preview copies allowed the key also holds each file's rate, so it has values of its own.
      expect(keys({ ...preview, allowProxy: true })).toEqual([
        "823b1fa5e099cbc28bdfb93cdad4917793cd2fc692f08e5a9cc18458703ab426",
        "f6b10885467a4c8d5fadc34d0ad4cd53b9c0f7b9df2f5b0771618949477db5e4",
        "cea820651e1042826446b964a9098f6a73410635e9b0f16e61773f507962ec6c",
        "20c46dcce82060902e99a1787d5d2c401484f3d201a60ea16b33c15e983866a7",
        "5bcb4840aab84003b0954f034141f2f68c9efa084f78d8566a7c306a0e5c8fae",
      ]);
      // The caption ends where the third section does, and is drawn up to its last frame there.
      const captioned = await buildFilterGraph(stills, timeline, sections[2]!, { mediaRoot: dir, pictureOnly: true, captionRenderer: "drawtext" });
      try { expect(/drawtext=.*(enable='[^']*')/.exec(captioned.graph)?.[1]).toBe("enable='between(t,-0.001,0.965667)'"); }
      finally { await captioned.cleanup(); }
      if (hasChrome()) {
        const chromeKeys = keys({ ...preview, captionRenderer: "chrome" });
        const legacyKeys = keys(preview);
        // Captioned sections (0..2) get new cache keys under Chrome; uncaptioned sections (3..4) stay identical.
        expect(chromeKeys.slice(0, 3)).not.toEqual(legacyKeys.slice(0, 3));
        expect(chromeKeys.slice(3)).toEqual(legacyKeys.slice(3));
        const chromeCaptioned = await buildFilterGraph(stills, timeline, sections[2]!, { mediaRoot: dir, pictureOnly: true, captionRenderer: "chrome" });
        try { expect(chromeCaptioned.graph).toContain("enable='between(t,-0.001,0.965667)'"); }
        finally { await chromeCaptioned.cleanup(); }
      }
      // An older import has no rate on record. Nothing says its footage is off the project's frames, so it renders as it did too.
      for (const asset of stills.media) asset.fps = undefined;
      await unchanged();
    });

    it("shows the take before a cut on the first frame of a section that starts a fraction of a frame before the cut", async () => {
      const movie = (id: string) => ({ id, kind: "video" as const, name: id, path: `${id}.mp4`, duration: 4, fps: 30, width: 64, height: 64, hasAudio: false, hasAlpha: false });
      stills.media = [movie("red"), movie("blue")];
      const colour = (color: string, from: number, to: number) => ({ id: color, kind: "color" as const, timelineIn: from, timelineOut: to, color, opacity: 1, enabled: true });
      // A split between frames 105 and 106. The section after it starts on frame 105, where the first take still has a third of a frame to run.
      const join = 105.35 / 30;
      const takes = edit(track([makeMediaClip("red", 0, join, 0), makeMediaClip("blue", 0, 7 - join, join)]));
      const cards = edit(track([colour("#FF0000", 0, join), colour("#0000FF", join, 7)]));
      const sections = [{ start: 0, end: 3.5 }, { start: 3.5, end: 7 }];
      // One graph over the whole cut shows the first take on frame 105.
      const whole = "r".repeat(106) + "b".repeat(104);
      for (const timeline of [takes, cards]) {
        expect(planPlaybackSegments(stills, timeline)).toEqual(sections);
        expect(centres(await pictures(stills, timeline, { start: 0, end: 7 }))).toBe(whole);
        const parts: string[] = [];
        for (const range of sections) parts.push(centres(await pictures(stills, timeline, range)));
        expect(parts).toEqual([whole.slice(0, 105), whole.slice(105)]);
      }
      // An export is put together from the same two sections.
      const output = path.join(dir, "between-frames.mp4");
      const exported = await renderFullCached(stills, takes, path.join(dir, "between-frames-cache"), output, { mediaRoot: dir, quality: "delivery", segmentSeconds: 4 });
      expect(exported.segments.map(segment => segment.range)).toEqual(sections);
      const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", "-i", output, "-an", "-pix_fmt", "rgb24", "-f", "rawvideo", "-"]);
      expect(centres(Array.from({ length: stdout.length / size }, (_, frame) => stdout.subarray(frame * size, (frame + 1) * size)))).toBe(whole);
      // The one frame the timeline shows at the cut is the first take's as well.
      const frame = { start: 3.5, end: 3.5 + 1 / 30 };
      expect(await renderTimelineFrame(stills, takes, frame, dir)).toEqual(await renderTimelineFrame(stills, edit(track([makeMediaClip("red", 0, 4, 0)])), frame, dir));
    });

    it("shows one of two back-to-back layers on every frame when their join falls a few milliseconds after a frame", async () => {
      // Two B-roll takes, blue then green, one after the other over a red picture, joined 3.7 ms after frame 20. At 25 fps
      // the takes are off the project's frames and drawn filled to them; at 30 fps they are not.
      for (const rate of [25, 30]) {
        for (const colour of ["blue", "green"]) {
          await runCapture(resolveFfmpeg(), [...common, "-f", "lavfi", "-i", `color=c=${colour}:s=64x64:r=${rate}:d=4`, "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", path.join(dir, `${colour}${rate}.mp4`)]);
        }
      }
      /** One letter a frame: the colour at its centre. */
      const colours = (frames: Buffer[]) => frames.map(frame => {
        const [r, g, b] = frame.subarray((32 * 64 + 32) * 3);
        return r! > 200 && g! < 60 && b! < 60 ? "r" : g! > 100 && r! < 60 && b! < 60 ? "g" : b! > 200 && r! < 60 && g! < 60 ? "b" : "?";
      }).join("");
      const join = 20 / 30 + 0.0037;
      for (const rate of [25, 30]) {
        const movie = (id: string, path: string) => ({ id, kind: "video" as const, name: id, path, duration: 4, fps: rate, width: 64, height: 64, hasAudio: false, hasAlpha: false });
        stills.media = [{ ...movie("red", "red.mp4"), fps: 30 }, movie("blue", `blue${rate}.mp4`), movie("green", `green${rate}.mp4`)];
        const timeline = edit(track([makeMediaClip("red", 0, 2, 0)]),
          { ...track([makeMediaClip("blue", 1, 1 + join, 0), makeMediaClip("green", 1, 3 - join, join)]), id: "broll" });
        // Frame 20 is the blue take's: it runs 3.7 ms into it, and the green take starts there.
        const whole = "b".repeat(21) + "g".repeat(39);
        expect([rate, colours(await pictures(stills, timeline, { start: 0, end: 2 }))]).toEqual([rate, whole]);
        // The same in sections, the second starting on frame 20 with 3.7 ms of the blue take and the green one 3.7 ms in.
        const sections = [{ start: 0, end: 20 / 30 }, { start: 20 / 30, end: 2 }];
        const parts: string[] = [];
        for (const range of sections) parts.push(colours(await pictures(stills, timeline, range)));
        expect([rate, parts]).toEqual([rate, [whole.slice(0, 20), whole.slice(20)]]);
        // Only the section where a filled take ends just past a frame is set apart from the ones cached before, which
        // showed red on that frame. Every other section keeps the key it had.
        const previous: Record<number, string[][]> = {
          25: [["789c2133ac384e7555a51dcca6f56b9742bca63e5c3bc58502e344a808cc02aa", "b5b2241359f059019613e6aa09f20989a50bfde93255898548b4483cd4c9775f"],
            ["c5f09595af6bd8a191ad4152307a6d8ed2323c454780eb9db1701ac490839b02", "1e47dcb2be5e3f776f795920d04d66603d583954d885bd70ba1189d52f16b3e7"]],
          30: [["14ef58058c986230137311312dd2cab90477a36bdd64edb542f4980b4f3df5ca", "84325ae9f826679c25642e1af244327db55e3ed1cd6dec117aee23af518936a9"],
            ["199b82fa4f4f7eba5b76d8d8082a632b267d6c5e46a8da771a6255915eb3d02b", "041b87400ddac69ef80387e376c311600b01ab4cfef2190a30c272137199ae14"]],
        };
        const formats = [{ quality: "preview" as const, height: 64, encoder: "libx264" }, { quality: "delivery" as const, height: 64, encoder: "libx264", pictureOnly: true }];
        const kept = (previousHeldEnd?: boolean) => [rate, formats.map((format, i) => sections.map((range, k) => segmentKey(stills, timeline, range, { ...format, ...beforeSectionColor, previousHeldEnd }) === previous[rate]![i]![k]))];
        expect(kept(true)).toEqual([rate, rate === 25 ? [[true, false], [true, false]] : [[true, true], [true, true]]]);
        // Nothing is known of these takes' clocks. One that starts or ends between two frames can have run out before its
        // last frame, so its section is set apart too.
        expect(kept()).toEqual([rate, [[true, false], [true, false]]]);
        // And an export put together from those sections.
        const output = path.join(dir, `back-to-back-${rate}.mp4`);
        const exported = await renderFullCached(stills, timeline, path.join(dir, `back-to-back-${rate}-cache`), output, { mediaRoot: dir, quality: "delivery", segmentSeconds: 1 });
        expect(exported.segments.map(segment => segment.range)).toEqual(sections);
        const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", "-i", output, "-an", "-pix_fmt", "rgb24", "-f", "rawvideo", "-"]);
        expect([rate, colours(Array.from({ length: stdout.length / size }, (_, frame) => stdout.subarray(frame * size, (frame + 1) * size)))]).toEqual([rate, whole]);
      }
    });

    it("holds footage of a lower frame rate, slowed or not, to the last frame before its cut", async () => {
      await runCapture(resolveFfmpeg(), [...common, "-f", "lavfi", "-i", "color=c=blue:s=64x64:r=25:d=4", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", path.join(dir, "slow25.mp4")]);
      const project = createProject("Rates", { width: 64, height: 64, fps: 60, aspect: "custom" });
      project.media = [{ id: "slow", kind: "video", name: "slow", path: "slow25.mp4", duration: 4, fps: 25, width: 64, height: 64, hasAudio: false, hasAlpha: false }];
      // Each take starts between two of its pictures, so it plays from the later one and has none left at its end.
      for (const speed of [1, 0.5]) for (const from of [1.045, 1.851]) {
        const timeline = edit(track([makeMediaClip("slow", from, from + 24 / 60 * speed, 0, { speed })]));
        for (const range of [{ start: 0, end: 24 / 60 }, { start: 0, end: 13 / 60 }, { start: 13 / 60, end: 24 / 60 }]) {
          expect([speed, from, range, centres(await pictures(project, timeline, range))]).toEqual([speed, from, range, "b".repeat(Math.round((range.end - range.start) * 60))]);
        }
      }
    });

    it("ends a corner camera inset on the exact cut frame when returning to full-screen camera within FRAME_SLACK of a frame", async () => {
      // Screen capture (blue) + camera in corner (red, at project fps so unfilled) end together at `cut`,
      // and the returning full-screen camera (green) starts at `cut`. When `cut` falls within FRAME_SLACK (0..1 ms)
      // past a frame (as millisecond-rounded times like 6:31.658 do), the screen and inset must always end together
      // on the exact frame before the returning full-screen camera begins — never lingering for one extra frame.
      const green = path.join(dir, "green30-inset.mp4");
      await runCapture(resolveFfmpeg(), [...common, "-f", "lavfi", "-i", "color=c=green:s=64x64:r=30:d=4", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", green]);
      const corner = { x: 0.25, y: 0.25, scale: 0.5, rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0, cornerRadius: 0.1 };
      const movie = (id: string, file: string, fps = 30) => ({ id, kind: "video" as const, name: id, path: file, duration: 4, fps, width: 64, height: 64, hasAudio: false, hasAlpha: false });
      for (const [rate, frameIdx, delta, expectedBefore] of [
        [30, 20, 0.000225, 20],
        [30, 20, 0.0005, 20],
        [30, 20, 0.001, 21],   // 20/30 rounds up to 0.666667, so frame 20 stays screen+inset together
        [30, 30, 0.001, 30],   // exact integer 1.000 tie: half-open lt(t,1) ends inset before gte(t,1) camera starts
        [25, 30, 0.001, 30],   // filled inset at exact integer 1.000 tie
      ] as const) {
        const insetFile = rate === 30 ? "red.mp4" : "red25-inset.mp4";
        if (rate === 25) {
          await runCapture(resolveFfmpeg(), [...common, "-f", "lavfi", "-i", "color=c=red:s=64x64:r=25:d=4", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", path.join(dir, insetFile)]);
        }
        stills.media = [movie("screen", "blue.mp4"), movie("camera", "green30-inset.mp4"), movie("inset", insetFile, rate)];
        const cut = frameIdx / 30 + delta;
        const timeline = edit(
          track([makeMediaClip("screen", 0, cut, 0), makeMediaClip("camera", 0, 2 - cut, cut)]),
          { ...track([makeMediaClip("inset", 0, cut, 0, { transform: corner })]), id: "pip" },
        );
        const frames = await pictures(stills, timeline, { start: 0, end: 2 });
        const pixelAt = (frame: Buffer, x: number, y: number) => {
          const [r, g, b] = frame.subarray((y * 64 + x) * 3);
          return r! > 200 && g! < 60 && b! < 60 ? "r" : g! > 100 && r! < 60 && b! < 60 ? "g" : b! > 200 && r! < 60 && g! < 60 ? "b" : "?";
        };
        // Main video (top-left) switches from blue screen to green camera at `expectedBefore`.
        expect([rate, frameIdx, delta, frames.map(f => pixelAt(f, 8, 8)).join("")])
          .toEqual([rate, frameIdx, delta, "b".repeat(expectedBefore) + "g".repeat(60 - expectedBefore)]);
        // Corner inset (bottom-right) ends on the exact same frame — never lingering red over green camera.
        expect([rate, frameIdx, delta, frames.map(f => pixelAt(f, 48, 48)).join("")])
          .toEqual([rate, frameIdx, delta, "r".repeat(expectedBefore) + "g".repeat(60 - expectedBefore)]);
      }
      // Segment cache keys distinguish a clip ending inside FRAME_SLACK from an exact whole-frame cut.
      stills.media = [movie("screen", "blue.mp4"), movie("camera", "green30-inset.mp4"), movie("inset", "red.mp4", 30)];
      const format = { quality: "preview" as const, height: 64, encoder: "libx264" };
      const atSlack = edit(
        track([makeMediaClip("screen", 0, 1.0005, 0), makeMediaClip("camera", 0, 0.9995, 1.0005)]),
        { ...track([makeMediaClip("inset", 0, 1.0005, 0, { transform: corner })]), id: "pip" },
      );
      const exact = edit(
        track([makeMediaClip("screen", 0, 1, 0), makeMediaClip("camera", 0, 1, 1)]),
        { ...track([makeMediaClip("inset", 0, 1, 0, { transform: corner })]), id: "pip" },
      );
      expect(segmentKey(stills, atSlack, { start: 0, end: 2 }, format)).not.toBe(segmentKey(stills, exact, { start: 0, end: 2 }, format));
    });

    it("draws a caption on its last frame when a section starts on that frame", async () => {
      // The caption ends a third of the way into frame 105, so that frame is its last, in whichever section the frame falls.
      const caption = { id: "words", kind: "caption" as const, timelineIn: 95 / 30, timelineOut: 105.35 / 30, text: "MMMM", enabled: true, style: { y: 0.5, fontSize: 0.3, color: "#FFFFFF" } };
      const timeline = edit(track([caption], "caption"));
      const lit = async (range: { start: number; end: number }) =>
        (await pictures(stills, timeline, range)).map(frame => frame.some(value => value > 128) ? "u" : ".").join("");
      const whole = await lit({ start: 3, end: 4 });
      expect(whole).toBe(".".repeat(5) + "u".repeat(11) + ".".repeat(14));
      expect([await lit({ start: 3, end: 3.5 }), await lit({ start: 3.5, end: 4 })]).toEqual([whole.slice(0, 15), whole.slice(15)]);
    });

    it("holds a still on its last frame when a section starts on that frame", async () => {
      const take = { id: "blue", kind: "video" as const, name: "blue", path: "blue.mp4", duration: 4, fps: 30, width: 64, height: 64, hasAudio: false, hasAlpha: false };
      const sections = [{ start: 3, end: 3.5 }, { start: 3.5, end: 4 }];
      for (const name of ["red.png", "blink.gif", "one.mp4"]) {
        const kind = name === "blink.gif" ? "graphic" : "image";
        stills.media = [take, { id: "still", kind, name, path: name, hasAlpha: kind === "graphic" }];
        // As a caption or a take does, it keeps the frame it ends in: a third of the way into frame 105.
        const timeline = edit(track([makeMediaClip("blue", 0, 4, 0)]), track([makeMediaClip("still", 0, 10.35 / 30, 95 / 30)]));
        const whole = centres(await pictures(stills, timeline, { start: 3, end: 4 }));
        expect([name, whole]).toEqual([name, "b".repeat(5) + "r".repeat(11) + "b".repeat(14)]);
        const parts: string[] = [];
        for (const range of sections) parts.push(centres(await pictures(stills, timeline, range)));
        expect([name, parts]).toEqual([name, [whole.slice(0, 15), whole.slice(15)]]);
        // Ending within a millisecond of the frame's time, it has none of it: that frame is the take's, and the
        // section from there does not read the still.
        const short = edit(track([makeMediaClip("blue", 0, 4, 0)]), track([makeMediaClip("still", 0, 10.02 / 30, 95 / 30)]));
        expect([name, centres(await pictures(stills, short, { start: 3, end: 4 }))]).toEqual([name, "b".repeat(5) + "r".repeat(10) + "b".repeat(15)]);
        const graph = await buildFilterGraph(stills, short, sections[1]!, { mediaRoot: dir, pictureOnly: true });
        try { expect([name, graph.inputs.map(input => path.basename(input))]).toEqual([name, ["blue.mp4"]]); }
        finally { await graph.cleanup(); }
      }
    });

    it.each(["photo", "zoomed photo", "GIF", "held frame", "colour card", "small colour card"])("keeps a %s up to a cut between two frames, where the next clip takes over", async kind => {
      stills.media = [recording("red"), recording("blue"), { id: "photo", kind: "image", name: "photo", path: "red.png", hasAlpha: false },
        { id: "gif", kind: "graphic", name: "gif", path: "blink.gif", hasAlpha: true }];
      const shown = (start: number, end: number) => kind.endsWith("card")
        ? { id: "card", kind: "color" as const, timelineIn: start / 30, timelineOut: end / 30, color: "#FF0000", opacity: 1, enabled: true,
          ...(kind.startsWith("small") && { transform: { x: 0, y: 0, scale: 0.8, rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0 } }) }
        : makeMediaClip(kind === "held frame" ? "red" : kind === "GIF" ? "gif" : "photo", 0, (end - start) / 30, start / 30, {
          freezeFrame: kind === "held frame" || undefined,
          ...(kind.startsWith("zoomed") && { keyframes: [{ time: 0, transform: { scale: 1 }, ease: "linear" as const }, { time: 0.3, transform: { scale: 1.1 }, ease: "linear" as const }] }) });
      for (const [start, end] of [[95, 105.35], [95.3, 105.1]] as const) {
        const timeline = edit(track([shown(start, end), makeMediaClip("blue", 1, 2, end / 30)]));
        const whole = centres(await pictures(stills, timeline, { start: 3, end: 4 }));
        expect([end, whole]).toEqual([end, ".".repeat(Math.ceil(start) - 90) + "r".repeat(106 - Math.ceil(start)) + "b".repeat(14)]);
        // In the section that starts on the frame of the cut, and paused there.
        expect([end, centres(await pictures(stills, timeline, { start: 3.5, end: 4 })), centres(await pictures(stills, timeline, { start: 3.5, end: 106 / 30 }, undefined, true))])
          .toEqual([end, whole.slice(15), "r"]);
      }
    });

    it("shows a photo laid exactly over a take up to the cut they share", async () => {
      stills.media = [recording("blue"), { id: "photo", kind: "image", name: "photo", path: "red.png", hasAlpha: false }];
      const cut = 105.35 / 30;
      const timeline = edit(track([makeMediaClip("blue", 0, cut, 0), makeMediaClip("blue", 1, 2, cut)]),
        { ...track([makeMediaClip("photo", 0, cut - 95 / 30, 95 / 30)]), id: "photos" });
      expect(centres(await pictures(stills, timeline, { start: 3, end: 4 }))).toBe("b".repeat(5) + "r".repeat(11) + "b".repeat(14));
      // A section that starts under the photo doesn't draw the take beneath it.
      expect(centres(await pictures(stills, timeline, { start: 100 / 30, end: 4 }))).toBe("r".repeat(6) + "b".repeat(14));
    });

    it("shows a closing photo on the video's last frame", async () => {
      stills.media = [{ id: "photo", kind: "image", name: "photo", path: "red.png", hasAlpha: false }];
      // Six tenths of frame 105 are the photo's, so the video has that frame too.
      const timeline = edit(track([makeMediaClip("photo", 0, 9.3 / 30, 96.3 / 30)]));
      const sections = planPlaybackSegments(stills, timeline);
      expect(sections.at(-1)!.end).toBe(106 / 30);
      expect(centres(await pictures(stills, timeline, { start: 3, end: 106 / 30 }))).toBe(".".repeat(7) + "r".repeat(9));
    });

    it("keeps each take's sound up to a cut between two frames, on both sides of a section's edge", async () => {
      const { project } = fixture();
      /** The milliseconds of a range's mixed sound that are silent. The source is a steady tone. */
      const silent = async (timeline: Timeline, range: { start: number; end: number }) => {
        const graph = await buildFilterGraph(project, timeline, range, { mediaRoot: dir });
        try {
          const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", ...graph.args.slice(0, graph.args.indexOf("-map")),
            "-map", "[vout]", "-f", "null", "-", "-map", "[aout]", "-ac", "1", "-f", "s16le", "pipe:1"]);
          expect(stdout.length).toBe(Math.round((range.end - range.start) * 48000) * 2);
          const quiet: number[] = [];
          for (let ms = 0; (ms + 1) * 96 <= stdout.length; ms++) {
            let peak = 0;
            for (let i = ms * 96; i < (ms + 1) * 96; i += 2) peak = Math.max(peak, Math.abs(stdout.readInt16LE(i)));
            if (peak < 500) quiet.push(ms);
          }
          return quiet;
        } finally { await graph.cleanup(); }
      };
      // Frame 105.35 leaves the first take's last 12 ms at the start of the second section, and 104.65 the second take's first 12 ms at the end of the first.
      for (const frame of [105.35, 104.65]) {
        const join = frame / 30;
        const timeline = edit(track([makeMediaClip("m1", 1, 1 + join, 0), makeMediaClip("m1", 5, 12 - join, join)]));
        const sections = planPlaybackSegments(project, timeline);
        expect(sections).toEqual([{ start: 0, end: 3.5 }, { start: 3.5, end: 7 }]);
        expect([frame, await silent(timeline, { start: 0, end: 7 })]).toEqual([frame, []]);
        expect([frame, await silent(timeline, sections[0]!), await silent(timeline, sections[1]!)]).toEqual([frame, [], []]);
      }
    });

    it("plays none of a take in the next section when less than a sample of its sound falls there", async () => {
      const { project } = fixture();
      /** How many milliseconds of a range's mixed sound are not silent. The source is a steady tone. */
      const heard = async (timeline: Timeline, range: { start: number; end: number }) => {
        const graph = await buildFilterGraph(project, timeline, range, { mediaRoot: dir });
        try {
          const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", ...graph.args.slice(0, graph.args.indexOf("-map")),
            "-map", "[vout]", "-f", "null", "-", "-map", "[aout]", "-ac", "1", "-f", "s16le", "pipe:1"]);
          expect(stdout.length).toBe(Math.round((range.end - range.start) * 48000) * 2);
          let loud = 0;
          for (let ms = 0; (ms + 1) * 96 <= stdout.length; ms++) {
            let peak = 0;
            for (let i = ms * 96; i < (ms + 1) * 96; i += 2) peak = Math.max(peak, Math.abs(stdout.readInt16LE(i)));
            if (peak >= 500) loud++;
          }
          return loud;
        } finally { await graph.cleanup(); }
      };
      // 10.45 µs is over half a sample and is written as 0.00001 s, under one. A quarter-speed take 25 µs past the edge reads 6 µs of its file.
      for (const [kind, speed, past] of [["video", 1, 0.00001045], ["video", 0.25, 0.000025], ["audio", 1, 0.00001045]] as const) {
        const timeline = edit({ ...track([makeMediaClip("m1", 1, 1 + (3.5 + past) * speed, 0, { speed })]), kind });
        expect([kind, speed, await heard(timeline, { start: 3.5, end: 4.5 })]).toEqual([kind, speed, 0]);
      }
    });

    it("shows footage at another rate, or played at another speed, on exactly its clip's frames", async () => {
      const movie = (id: string, fps: number) => ({ id, kind: "video" as const, name: id, path: `${id}.mp4`, duration: 4, fps, width: 64, height: 64, hasAudio: false, hasAlpha: false });
      for (const rate of [60, 24]) {
        await runCapture(resolveFfmpeg(), [...common, "-f", "lavfi", "-i", `color=c=red:s=64x64:r=${rate}:d=4`, "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", path.join(dir, `red${rate}.mp4`)]);
      }
      // Slower footage has fewer pictures than the cut has frames: 30 fps footage in a 60 fps project, three 20-frame clips and then nothing.
      const fast = createProject("Fast edges", { width: 64, height: 64, fps: 60, aspect: "custom" });
      fast.media = [movie("red", 30), movie("blue", 30)];
      const thirds = [0, 20, 40].map((at, i) => makeMediaClip(i % 2 ? "blue" : "red", 1, 1 + 20 / 60, at / 60));
      const slower = centres(await pictures(fast, edit(track(thirds)), { start: 0, end: 70 / 60 }));
      // So has a clip played at half speed: 10 pictures over 20 frames, and then the next clip.
      stills.media = [movie("red", 30), movie("blue", 30), movie("red60", 60), movie("red24", 24)];
      const halfSpeed = [makeMediaClip("red", 1, 1 + 10 / 30, 0, { speed: 0.5 }), makeMediaClip("blue", 1, 1 + 10 / 30, 20 / 30)];
      const slowed = centres(await pictures(stills, edit(track(halfSpeed)), { start: 0, end: 1 }));
      // Faster footage, and footage whose pictures fall between the project's frames, stop with their clip where nothing follows it.
      const threeFrames = async (id: string) => centres(await pictures(stills, edit(track([makeMediaClip(id, 1, 1 + 3 / 30, 0)])), { start: 0, end: 10 / 30 }));
      expect({ slower, slowed, faster: await threeFrames("red60"), between: await threeFrames("red24") }).toEqual({
        slower: "r".repeat(20) + "b".repeat(20) + "r".repeat(20) + ".".repeat(10),
        slowed: "r".repeat(20) + "b".repeat(10),
        faster: "rrr.......",
        between: "rrr.......",
      });
    });
  });

  describe("what a render fell back from", () => {
    // The stand-ins can't be asked for their version, or what they do. The graph has to suit the FFmpeg that draws it.
    beforeAll(async () => {
      const major = await ffmpeg.ffmpegMajor(), agreed = await ffmpeg.agreesColor(), forgets = await ffmpeg.forgetsEnds(), untimed = await ffmpeg.forgetsRate();
      const asked = [vi.spyOn(ffmpeg, "ffmpegMajor").mockImplementation(async () => major), vi.spyOn(ffmpeg, "agreesColor").mockImplementation(async () => agreed),
        vi.spyOn(ffmpeg, "forgetsEnds").mockImplementation(async () => forgets), vi.spyOn(ffmpeg, "forgetsRate").mockImplementation(async () => untimed)];
      return () => asked.forEach(question => question.mockRestore());
    });

    it("says when a preview copy could not be read and the range came from the originals", async () => {
      const { project, timeline } = fixture();
      let asked = 0;
      const result = await renderRange(project, timeline, { start: 0.5, end: 1.5 }, path.join(dir, "no-copy.mp4"), {
        mediaRoot: dir, height: 90,
        pictureSource: async () => { asked++; return { file: path.join(dir, "missing-copy.mp4"), start: 0 }; },
      });
      expect(asked).toBe(1);
      expect(result.warnings.filter(warning => warning.includes("preview copy")))
        .toEqual([expect.stringMatching(/^A preview copy could not be read for this range \(.*No such file or directory.*\); rendered from the original files\.$/)]);
      expect(result.args.join(" ")).not.toContain("missing-copy.mp4");
      expect((await probeOut(result.output)).duration).toBeCloseTo(1, 1);
    });

    it("says when a movie's index could not be used, for a range and for a single frame", async () => {
      // A Matroska file filed as an indexed MP4: the header-only read fails, and a packet scan reads it.
      await runCapture(resolveFfmpeg(), ["-v", "error", "-y", "-i", src, "-c", "copy", path.join(dir, "filed-as-mp4.mkv")]);
      const { project } = fixture();
      project.media = [{ id: "m1", kind: "video", name: "filed-as-mp4.mkv", path: "filed-as-mp4.mkv", duration: 10, fps: 30, width: 320, height: 180,
        hasAudio: true, hasAlpha: false, originalPlaybackType: 'video/mp4; codecs="avc1.64000d,mp4a.40.2"', previewClock: { frameRate: "30/1", startPts: 0, videoStart: 0 } }];
      const timeline = timelineFromKeepRanges(project.id, "m1", [{ start: 1, end: 2 }]);
      const said = /^(A|The) movie's index could not be used.* \(.+\); scanned the file instead\.$/;
      const result = await renderRange(project, timeline, { start: 0, end: 1 }, path.join(dir, "scanned.mp4"), { mediaRoot: dir, height: 90, pictureOnly: true });
      expect(result.warnings).toEqual([expect.stringMatching(said)]);
      expect(result.args).not.toContain("-nofind_stream_info");
      expect((await probeOut(result.output)).duration).toBeCloseTo(1, 1);

      const reasons: string[] = [];
      const frame = await renderTimelineFrame(project, timeline, { start: 0.5, end: 0.5 + 1 / 30 }, dir, undefined, 160, { onFallback: reason => reasons.push(reason) });
      expect(frame.length).toBeGreaterThan(500);
      expect(reasons).toEqual([expect.stringMatching(said)]);
      expect((await extractFrame(path.join(dir, "filed-as-mp4.mkv"), 1.5, { width: 160, indexedMp4: true, onFallback: reason => reasons.push(reason) }))
        .equals(await extractFrame(path.join(dir, "filed-as-mp4.mkv"), 1.5, { width: 160 }))).toBe(true);
      expect(reasons).toEqual([expect.stringMatching(said), expect.stringMatching(said)]);
    });

    it("says why adjacent sections were encoded one at a time after their shared encode failed", async () => {
      const { project, timeline } = fixture();
      const run = ffmpeg.runFfmpeg;
      // As ffmpeg writes it: the cause, then what came of it. The address differs from run to run.
      const refused = (address: string) => `[h264_nvenc @ ${address}] OpenEncodeSessionEx failed: out of memory (10)\n[vost#0:0/h264_nvenc @ ${address}] Error while opening encoder\nConversion failed!\n`;
      let failures = 0;
      // Only the encode that writes several sections maps a second part.
      const encode = vi.spyOn(ffmpeg, "runFfmpeg").mockImplementation((args, opts) => args.includes("[sv1]")
        ? Promise.reject(new ffmpeg.FfmpegError("ffmpeg exited with code 1", "ffmpeg", args, 1, refused(`0x${(++failures).toString(16)}f00`)))
        : run(args, opts));
      try {
        const result = await renderFullCached(project, timeline, path.join(dir, "one-at-a-time"), path.join(dir, "one-at-a-time.mp4"), { mediaRoot: dir, height: 90, segmentSeconds: 1 });
        expect(result.segments.length).toBeGreaterThan(2);
        expect(result.rendered).toBe(result.segments.length);
        expect(result.warnings.filter(warning => warning.includes("one at a time")))
          .toEqual([`${result.segments.length} sections could not be encoded in one pass ([h264_nvenc] OpenEncodeSessionEx failed: out of memory (10); Conversion failed!); encoded them one at a time.`]);
        expect((await probeOut(result.output)).duration).toBeCloseTo(5, 1);
      } finally { encode.mockRestore(); }
    });

    it("hands a playback section's warnings back, and none for a section already cached", async () => {
      const { project, timeline } = fixture();
      const render = () => renderPlaybackSegment(project, timeline, { start: 3, end: 5 }, path.join(dir, "playback-warnings"), path.join(dir, "playback-warnings.mp4"), { mediaRoot: dir, height: 90 });
      expect((await render())?.warnings).toContain('unknown effect type "nope" ignored');
      expect(await render()).toEqual({ warnings: [] });
    });

    it("says once why a listed hardware encoder was passed over, and tests it again only if the test never started", async () => {
      const bin = path.join(dir, "reasons-ffmpeg");
      const encoders = vi.spyOn(ffmpeg, "ffmpegEncoders").mockResolvedValue(new Set(["h264_nvenc"]));
      const probe = vi.spyOn(ffmpeg, "runCapture")
        .mockRejectedValueOnce(new ffmpeg.FfmpegError(`failed to start ${bin}: spawn EAGAIN`, bin, [], null, "", false))
        .mockRejectedValueOnce(new ffmpeg.FfmpegError("ffmpeg exited with code 1", bin, [], 1, "Cannot load nvcuda.dll\n"));
      const reasons: string[] = [];
      const resolve = () => resolveVideoEncoder("nvenc", bin, { width: 640, height: 360 }, reason => reasons.push(reason));
      try {
        for (let i = 0; i < 3; i++) expect(await resolve()).toBe("libx264");
        // The first test never ran, so the second call tested again. Its answer was kept, and the third said nothing.
        expect(probe).toHaveBeenCalledTimes(2);
        expect(reasons).toEqual([
          `h264_nvenc could not encode a 640x360 frame (failed to start ${bin}: spawn EAGAIN).`,
          "h264_nvenc could not encode a 640x360 frame (Cannot load nvcuda.dll).",
        ]);
        // A test that a signal ended has no exit code either, but it ran: its answer is kept like any other.
        probe.mockRejectedValueOnce(new ffmpeg.FfmpegError("ffmpeg exited with code null", bin, [], null, ""));
        for (let i = 0; i < 3; i++) expect(await resolveVideoEncoder("nvenc", bin, { width: 320, height: 180 }, reason => reasons.push(reason))).toBe("libx264");
        expect(probe).toHaveBeenCalledTimes(3);
        expect(reasons.slice(2)).toEqual(["h264_nvenc could not encode a 320x180 frame (ffmpeg exited with code null)."]);
        encoders.mockRejectedValueOnce(new Error("spawn EAGAIN"));
        expect(await resolve()).toBe("libx264");
        expect(reasons.at(-1)).toBe("Could not list this ffmpeg's encoders (spawn EAGAIN).");
        expect(await resolveVideoEncoder("none", bin, undefined, reason => reasons.push(reason))).toBe("libx264");
        expect(reasons).toHaveLength(4);
        // Session exhaustion is temporary. A later export can use the same GPU and format.
        probe.mockRejectedValueOnce(new ffmpeg.FfmpegError("busy", bin, [], 1, "OpenEncodeSessionEx failed: out of memory (10)"))
          .mockResolvedValueOnce({ code: 0, stdout: Buffer.alloc(0), stderr: "" });
        const exportEncoder = () => resolveVideoEncoder("nvenc", bin, { width: 1920, height: 1080 }, undefined, "delivery");
        expect(await exportEncoder()).toBe("libx264");
        expect(await exportEncoder()).toBe("h264_nvenc");
      } finally {
        probe.mockRestore();
        encoders.mockRestore();
      }
    });

    it("exports with bitrate control when VideoToolbox can encode but cannot use qscale", async () => {
      const { project, timeline } = fixture();
      const bin = path.join(dir, "qscale-ffmpeg");
      const encoders = vi.spyOn(ffmpeg, "ffmpegEncoders").mockResolvedValue(new Set(["h264_videotoolbox"]));
      const probe = vi.spyOn(ffmpeg, "runCapture").mockImplementation(async (_bin, args) => {
        if (args.includes("-q:v")) throw new ffmpeg.FfmpegError("ffmpeg exited with code 1", bin, args, 1,
          "Error: -q:v qscale not available for encoder. Use -b:v bitrate instead.");
        return { code: 0, stdout: Buffer.alloc(0), stderr: "" };
      });
      const encode = vi.spyOn(ffmpeg, "runFfmpeg").mockResolvedValue({ stderr: "" });
      try {
        for (const [quality, fps] of [["preview", 30], ["delivery", 60]] as const) {
          project.settings.fps = fps;
          const options = { quality, ffmpegPath: bin, exportHeight: 180, mediaRoot: dir, softwareDecode: true };
          const result = await renderRange(project, timeline, { start: 0, end: 1 }, path.join(dir, "bitrate.mp4"), options);
          expect(result.encoder).toBe("h264_videotoolbox");
          expect(result.args).not.toContain("-q:v");
          const bitrate = result.args[result.args.indexOf("-b:v") + 1];
          expect(Number(bitrate)).toBeGreaterThan(0);
          expect(probe.mock.calls.some(([, args]) => args.includes("-b:v") && args.includes(bitrate!))).toBe(true);
          expect(result.warnings).not.toContainEqual(expect.stringContaining("could not encode"));
          await renderRange(project, timeline, { start: 0, end: 1 }, path.join(dir, "bitrate-again.mp4"), options);
        }
        expect(probe.mock.calls.filter(([, args]) => args.includes("-frames:v"))).toHaveLength(4);
        expect(encode).toHaveBeenCalledTimes(4);
      } finally {
        encode.mockRestore();
        probe.mockRestore();
        encoders.mockRestore();
      }
    });

    it("rechecks VideoToolbox when a later export can acquire a previously unavailable encoder", async () => {
      const bin = path.join(dir, "vt-busy-ffmpeg");
      const encoders = vi.spyOn(ffmpeg, "ffmpegEncoders").mockResolvedValue(new Set(["h264_videotoolbox"]));
      const probe = vi.spyOn(ffmpeg, "runCapture")
        .mockRejectedValueOnce(new ffmpeg.FfmpegError("unavailable", bin, [], 1,
          "Error: cannot create compression session: -12908\nTry -allow_sw 1. The hardware encoder may be busy, or not supported."))
        .mockResolvedValueOnce({ code: 0, stdout: Buffer.alloc(0), stderr: "" });
      try {
        expect(await resolveVideoEncoder("auto", bin, undefined, undefined, "delivery")).toBe("libx264");
        expect(await resolveVideoEncoder("auto", bin, undefined, undefined, "delivery")).toBe("h264_videotoolbox");
        expect(await resolveVideoEncoder("auto", bin, undefined, undefined, "delivery")).toBe("h264_videotoolbox");
        expect(probe).toHaveBeenCalledTimes(2);
      } finally {
        probe.mockRestore();
        encoders.mockRestore();
      }
    });

    it("recovers a Windows access violation during final assembly without publishing a partial export", async () => {
      const { project, timeline } = fixture();
      const cache = path.join(dir, "assembly-recovery");
      const output = path.join(dir, "assembly-recovered.mp4");
      await fs.writeFile(output, "previous export");
      const run = ffmpeg.runFfmpeg;
      const assemblies: string[] = [];
      const lines: string[] = [];
      const original = ffmpeg.renderLog.log;
      ffmpeg.renderLog.log = line => lines.push(line);
      const encode = vi.spyOn(ffmpeg, "runFfmpeg").mockImplementation(async (args, opts) => {
        if (args.includes("-copyts")) {
          const staged = args.at(-1)!;
          assemblies.push(staged);
          expect(await fs.readFile(output, "utf8")).toBe("previous export");
          if (assemblies.length === 1) {
            await fs.writeFile(staged, "unfinished");
            throw new ffmpeg.FfmpegError("private diagnostic", "ffmpeg.exe", args, 3221225477, "private stderr");
          }
          expect(args).toContain("+faststart");
          expect(syncFs.existsSync(assemblies[0]!)).toBe(false);
        }
        return run(args, opts);
      });
      // FFmpeg starts only for sections that can't be joined here.
      const join = vi.spyOn(joiner, "joinMovies").mockRejectedValue(new Error("can't join these"));
      try {
        const opts = { quality: "delivery" as const, hwaccel: "none" as const, mediaRoot: dir, omitCaptions: true,
          exportRange: { start: 0, end: 2 }, segmentSeconds: 1 };
        const result = await renderFullCached(project, timeline, cache, output, opts);
        expect(assemblies).toHaveLength(2);
        expect(new Set(assemblies).size).toBe(2);
        expect(assemblies.every(file => !syncFs.existsSync(file))).toBe(true);
        expect(encode.mock.calls.filter(([args]) => args.includes("-c:v"))).toHaveLength(result.segments.length);
        expect(await probeOut(output)).toMatchObject({ width: 320, height: 180, hasAudio: true, duration: 2 });
        expect(lines.some(line => line.includes("stage=assembly") && line.includes("exitCode=3221225477"))).toBe(true);
        expect(lines.join(" ")).not.toMatch(/private diagnostic|private stderr|assembly-recovered/);
        expect(join).toHaveBeenCalledTimes(1);
      } finally {
        ffmpeg.renderLog.log = original;
        join.mockRestore();
        encode.mockRestore();
      }
    });

    it.each([
      ["repeat crash", 3221225477, 2],
      ["ordinary failure", 1, 1],
      ["cancelled", 3221225477, 1],
      ["preview", 3221225477, 1],
    ] as const)("bounds export recovery and preserves the destination on %s", async (scenario, code, expected) => {
      const { project, timeline } = fixture();
      const cache = path.join(dir, "assembly-budget");
      const output = path.join(dir, "assembly-" + scenario + ".mp4");
      await fs.writeFile(output, "previous export");
      const controller = new AbortController();
      const run = ffmpeg.runFfmpeg;
      const assemblies: string[] = [];
      const encode = vi.spyOn(ffmpeg, "runFfmpeg").mockImplementation(async (args, opts) => {
        if (!args.includes("-copyts")) return run(args, opts);
        assemblies.push(args.at(-1)!);
        await fs.writeFile(assemblies.at(-1)!, "unfinished");
        if (scenario === "cancelled") controller.abort();
        throw new ffmpeg.FfmpegError("failure " + assemblies.length, "ffmpeg", args, code, "");
      });
      // FFmpeg starts only for sections that can't be joined here. After a crash it does it all by itself.
      const join = vi.spyOn(joiner, "joinMovies").mockRejectedValue(new Error("can't join these"));
      try {
        await expect(renderFullCached(project, timeline, cache, output, {
          quality: scenario === "preview" ? "preview" : "delivery", hwaccel: "none", mediaRoot: dir,
          omitCaptions: true, exportRange: { start: 0, end: 1 }, signal: controller.signal,
        })).rejects.toThrow("failure " + expected);
        expect(assemblies).toHaveLength(expected);
        expect(join).toHaveBeenCalledTimes(1);
        expect(assemblies.every(file => !syncFs.existsSync(file))).toBe(true);
        expect(await fs.readFile(output, "utf8")).toBe("previous export");
      } finally {
        encode.mockRestore();
        join.mockRestore();
      }
    });

    it.each(["audio", "picture"])("recovers a signed Windows %s crash on a compressed export", async stage => {
      const { project, timeline } = fixture();
      const output = path.join(dir, stage + "-recovered.mp4");
      const cache = path.join(dir, stage + "-recovery");
      const run = ffmpeg.runFfmpeg;
      const crashed: string[] = [];
      const encode = vi.spyOn(ffmpeg, "runFfmpeg").mockImplementation(async (args, opts) => {
        if (args.includes(stage === "audio" ? "-c:a" : "-c:v")) {
          crashed.push(args.at(-1)!);
          if (crashed.length === 1) {
            await fs.writeFile(crashed[0]!, "partial data");
            throw new ffmpeg.FfmpegError("crash", "ffmpeg", args, -1073741819, "");
          }
        }
        return run(args, opts);
      });
      try {
        const result = await renderFullCached(project, timeline, cache, output, {
          quality: "preview", exportHeight: 90, hwaccel: "none", mediaRoot: dir, omitCaptions: true,
          indexedInputs: false, exportRange: { start: 0, end: 1 },
        });
        expect(result.warnings).toContainEqual(expect.stringContaining("one step at a time"));
        expect(crashed).toHaveLength(2);
        expect(syncFs.existsSync(crashed[0]!)).toBe(false);
        expect(await probeOut(output)).toMatchObject({ width: 160, height: 90, hasAudio: true, duration: 1 });
      } finally {
        encode.mockRestore();
      }
    });

    it("does not restart the encoder fallback chain after a Windows export crash", async () => {
      const { project, timeline } = fixture();
      const bin = path.join(dir, "recovery-ffmpeg");
      const capture = ffmpeg.runCapture, run = ffmpeg.runFfmpeg;
      const encoders = vi.spyOn(ffmpeg, "ffmpegEncoders").mockResolvedValue(new Set(["h264_nvenc"]));
      const probe = vi.spyOn(ffmpeg, "runCapture").mockImplementation((tool, args, opts) => tool === bin && args.includes("-frames:v")
        ? Promise.resolve({ code: 0, stdout: Buffer.alloc(0), stderr: "" }) : capture(tool === bin ? resolveFfmpeg() : tool, args, opts));
      const tried: string[] = [];
      const encode = vi.spyOn(ffmpeg, "runFfmpeg").mockImplementation(async (args, opts) => {
        const index = args.indexOf("-c:v");
        if (index >= 0) {
          tried.push(args[index + 1]!);
          if (tried.length <= 2) throw new ffmpeg.FfmpegError("crash", bin, args, 3221225477, "");
        }
        return run(args, { ...opts, ffmpegPath: resolveFfmpeg() });
      });
      try {
        const result = await renderFullCached(project, timeline, path.join(dir, "encoder-retry"), path.join(dir, "encoder-retry.mp4"), {
          mediaRoot: dir, ffmpegPath: bin, quality: "delivery", hwaccel: "nvenc", omitCaptions: true,
          exportRange: { start: 0, end: 1 }, indexedInputs: false, softwareDecode: true,
        });
        expect(tried).toEqual(["h264_nvenc", "libx264", "libx264"]);
        expect(result.encoder).toBe("libx264");
        expect((await probeOut(result.output)).duration).toBeCloseTo(1);
      } finally {
        encode.mockRestore();
        probe.mockRestore();
        encoders.mockRestore();
      }
    });

    it("resumes a partially encoded delivery on VideoToolbox after the other worker shuts down", async () => {
      const { project, timeline } = fixture();
      timeline.tracks = [{ ...timeline.tracks[0]!, clips: [makeMediaClip("m1", 0, 3, 0, { effects: [
        { type: "grade", params: { exposure: .3 }, enabled: true },
      ] })] }];
      const bin = path.join(dir, "resume-vt-ffmpeg");
      const capture = ffmpeg.runCapture, run = ffmpeg.runFfmpeg;
      const available = vi.spyOn(ffmpeg, "ffmpegEncoders").mockResolvedValue(new Set(["h264_videotoolbox"]));
      const probe = vi.spyOn(ffmpeg, "runCapture").mockImplementation((binary, args, options) =>
        binary === bin && args.includes("-frames:v") ? Promise.resolve({ code: 0, stdout: Buffer.alloc(0), stderr: "" })
          : capture(binary === bin ? resolveFfmpeg() : binary, args, options));
      let batches = 0, drained = false;
      const attempts: string[] = [], reused: number[] = [];
      const encode = vi.spyOn(ffmpeg, "runFfmpeg").mockImplementation(async (args, options) => {
        const pos = args.indexOf("-c:v");
        const rewritten = [...args];
        if (pos >= 0 && args[pos + 1] !== "copy") {
          attempts.push(args[pos + 1]!);
          if (attempts.length === 2) {
            await fs.writeFile(args.at(-1)!, "partial video");
            throw new ffmpeg.FfmpegError("encode failed", bin, args, 1,
              "[vost#0:0/h264_videotoolbox @ 0x1] Error submitting video frame to the encoder: Generic error in an external library");
          }
          if (attempts.length > 2) expect(drained).toBe(true);
          // Use a portable encoder to produce real sections for the simulated driver.
          rewritten.splice(pos, args.indexOf("-pix_fmt", pos) - pos, "-c:v", "libx264");
        }
        return run(rewritten, { ...options, ffmpegPath: resolveFfmpeg() });
      });
      try {
        const cache = path.join(dir, "resume-vt-cache");
        const result = await renderFullCached(project, timeline, cache, path.join(dir, "resume-vt.mp4"), {
          mediaRoot: dir, ffmpegPath: bin, quality: "delivery", hwaccel: "auto", softwareDecode: true, concurrency: 2,
          segmentSeconds: 1, exportRange: { start: 0, end: 3 }, onReused: value => reused.push(value.seconds),
          beforePictureBatch: async signal => {
            // One worker publishes a section and fails on the next while its sibling is still in flight.
            if (++batches !== 2) return;
            await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
            drained = true;
          },
        });
        expect(result.encoder).toBe("h264_videotoolbox");
        expect(attempts).toEqual(Array(4).fill(result.encoder));
        expect(reused).toEqual([1]);
        expect(result.segments.map(s => s.cached)).toEqual([true, false, false]);
        expect(result.warnings).toContainEqual(expect.stringMatching(/h264_videotoolbox.*one section at a time/));
        expect((await fs.readdir(cache)).some(file => file.endsWith(".part.mp4"))).toBe(false);
        expect((await probeOut(result.output)).duration).toBeCloseTo(3);
      } finally {
        encode.mockRestore();
        probe.mockRestore();
        available.mockRestore();
      }
    });

    it("retries an export on the next GPU under its own cache key when an encoder fails on footage", async () => {
      const { project, timeline } = fixture();
      const bin = path.join(dir, "driver-ffmpeg");
      const encoders = vi.spyOn(ffmpeg, "ffmpegEncoders").mockResolvedValue(new Set(["h264_qsv", "h264_nvenc"]));
      const capture = ffmpeg.runCapture, run = ffmpeg.runFfmpeg;
      const probe = vi.spyOn(ffmpeg, "runCapture").mockImplementation((binary, args, opts) => binary === bin && args.includes("-frames:v")
        ? Promise.resolve({ code: 0, stdout: Buffer.alloc(0), stderr: "" }) : capture(binary === bin ? resolveFfmpeg() : binary, args, opts));
      const actual: string[] = [];
      let qsvCalls = 0, deviceBusy = false;
      const encode = vi.spyOn(ffmpeg, "runFfmpeg").mockImplementation((args, opts) => {
        const pos = args.indexOf("-c:v");
        if (pos < 0) return run(args, { ...opts, ffmpegPath: resolveFfmpeg() });
        const name = args[pos + 1]!;
        actual.push(name);
        if (name === "h264_qsv") {
          qsvCalls++;
          if (deviceBusy || qsvCalls === 2) return Promise.reject(new ffmpeg.FfmpegError("failed", bin, args, 1,
            deviceBusy ? "[h264_qsv @ 0x123] device is busy" : "[h264_qsv @ 0x123] Error initializing the MFX video session"));
        }
        // Use the local software encoder to produce valid fixture bytes for the simulated NVIDIA driver.
        const rewritten = [...args];
        rewritten.splice(pos, args.indexOf("-pix_fmt", pos) - pos, "-c:v", "libx264");
        return run(rewritten, { ...opts, ffmpegPath: resolveFfmpeg() });
      });
      try {
        const options = { quality: "delivery" as const, hwaccel: "qsv" as const, ffmpegPath: bin,
          mediaRoot: dir, softwareDecode: true, segmentSeconds: 1, exportRange: { start: 0, end: 2 } };
        const exportFile = (name: string, hwaccel: "qsv" | "nvenc" | "none", concurrency = 1) => renderFullCached(project, timeline,
          path.join(dir, "driver-cache"), path.join(dir, name + ".mp4"), { ...options, hwaccel, concurrency });
        const switched = await exportFile("switched", "qsv");
        expect(switched.encoder).toBe("h264_nvenc");
        expect(actual).toEqual(["h264_qsv", "h264_qsv", ...Array(switched.rendered).fill("h264_nvenc")]);
        expect(switched.warnings).toContainEqual(expect.stringMatching(/h264_qsv.*h264_nvenc/));
        const cached = await exportFile("cached", "nvenc");
        expect(cached.rendered).toBe(0);
        expect(cached.segments.map(s => s.key)).toEqual(switched.segments.map(s => s.key));
        expect((await probeOut(cached.output)).duration).toBeCloseTo(2);
        // Preserve the first GPU's successfully published part under its own key.
        const restored = await exportFile("recovered", "qsv");
        expect(restored.reused).toBe(1);
        expect(restored.encoder).toBe("h264_qsv");
        expect(restored.segments.map(s => s.key)).not.toEqual(switched.segments.map(s => s.key));
        // A serial retry on a busy GPU can still fall back if it refuses a single session.
        await fs.rm(restored.segments[0]!.file);
        deviceBusy = true;
        const retried = await exportFile("busy", "qsv", 2);
        expect(retried.encoder).toBe("h264_nvenc");
        expect(retried.warnings).toContainEqual(expect.stringContaining("one section at a time"));
        encoders.mockResolvedValue(new Set(["h264_qsv"]));
        const software = await exportFile("software", "qsv");
        expect(software.encoder).toBe("libx264");
        expect(software.rendered).toBe(switched.rendered);
        expect((await exportFile("explicit-cpu", "none")).rendered).toBe(0);
      } finally {
        encode.mockRestore();
        probe.mockRestore();
        encoders.mockRestore();
      }
    });

    it.skipIf(process.platform === "win32")("tests an encoder that crashes ffmpeg once, not on every render", async () => {
      // A stand-in for a driver that brings ffmpeg down: the one-frame test is ended by a signal.
      const bin = path.join(dir, "crashing-ffmpeg");
      await fs.writeFile(bin, "#!/bin/sh\nkill -KILL $$\n");
      await fs.chmod(bin, 0o755);
      const encoders = vi.spyOn(ffmpeg, "ffmpegEncoders").mockResolvedValue(new Set(["h264_videotoolbox"]));
      const reasons: string[] = [];
      try {
        const before = spawnStats.ffmpeg;
        for (let i = 0; i < 4; i++) expect(await resolveVideoEncoder("videotoolbox", bin, { width: 640, height: 360 }, reason => reasons.push(reason))).toBe("libx264");
        expect(spawnStats.ffmpeg).toBe(before + 1);
        expect(reasons).toEqual([`h264_videotoolbox could not encode a 640x360 frame (${bin} exited with SIGKILL:).`]);
      } finally { encoders.mockRestore(); }
    });

    it.each([["videotoolbox", "h264_videotoolbox"], ["nvenc", "h264_nvenc"]] as const)(
      "keeps the %s encoder for a clip its hardware decoder cannot read", async (hwaccel, encoder) => {
        const capture = ffmpeg.runCapture;
        const probe = vi.spyOn(ffmpeg, "runCapture").mockImplementation((bin, args, opts) => args.includes(encoder)
          ? Promise.resolve({ code: 0, stdout: Buffer.alloc(0), stderr: "" }) : capture(bin, args, opts));
        const encoders = vi.spyOn(ffmpeg, "ffmpegEncoders").mockResolvedValue(new Set([encoder]));
        const encode = vi.spyOn(ffmpeg, "runFfmpeg").mockImplementation(async args => {
          if (args.includes("-hwaccel")) throw new ffmpeg.FfmpegError("decode failed", "ffmpeg", args, 1, "Unsupported decoder profile");
          return { stderr: "" };
        });
        try {
          const result = await makeProxy(src, path.join(dir, "hardware-copy.mp4"), { height: 100, hwaccel });
          expect(encode.mock.calls.map(([args]) => args[args.indexOf("-c:v") + 1])).toEqual([encoder, encoder]);
          const [retry] = encode.mock.calls[1]!;
          expect(retry).not.toContain("-hwaccel");
          expect(retry[retry.indexOf("-vf") + 1]).toMatch(/^scale=/);
          expect(result.encoder).toBe(encoder);
          expect(result.warnings.join(" ")).toContain("Unsupported decoder profile");
        } finally {
          encode.mockRestore();
          encoders.mockRestore();
          probe.mockRestore();
        }
      },
    );

    it("makes a preview copy on the CPU when the hardware encoder gives up, and says why", async () => {
      const capture = ffmpeg.runCapture, run = ffmpeg.runFfmpeg;
      const encoders = vi.spyOn(ffmpeg, "ffmpegEncoders").mockResolvedValue(new Set(["h264_nvenc"]));
      // The one-frame test passes, as a driver that fails only on real footage would let it.
      const probe = vi.spyOn(ffmpeg, "runCapture").mockImplementation((bin, args, opts) => args.includes("h264_nvenc")
        ? Promise.resolve({ code: 0, stdout: Buffer.alloc(0), stderr: "" }) : capture(bin, args, opts));
      const encode = vi.spyOn(ffmpeg, "runFfmpeg").mockImplementation((args, opts) => args.includes("h264_nvenc")
        ? Promise.reject(new ffmpeg.FfmpegError("ffmpeg exited with code 1", "ffmpeg", args, 1, "No capable devices found\n")) : run(args, opts));
      try {
        const output = path.join(dir, "cpu-copy.mp4");
        const result = await makeProxy(src, output, { height: 90, hwaccel: "nvenc" });
        expect(result.encoder).toBe("libx264");
        expect(result.warnings).toEqual(["h264_nvenc could not make this preview copy (No capable devices found); used libx264."]);
        expect((await probeOut(output)).height).toBe(90);
        expect((await makeProxy(src, output, { height: 90 })).warnings).toEqual([]);
      } finally {
        encode.mockRestore();
        probe.mockRestore();
        encoders.mockRestore();
      }
    });
  });

  it("publishes complete shared segments when two versions export concurrently", async () => {
    const { project, timeline } = fixture();
    const cache = path.join(dir, "concurrent");
    const marked = { ...timeline, version: "reviewed", markers: [{ id: "note", time: 1, text: "Checked", kind: "note" as const, resolved: true }] };
    const options = { mediaRoot: dir, height: 90 };
    const results = await Promise.all([timeline, marked].map((tl, i) =>
      renderFullCached(project, tl, cache, path.join(dir, `concurrent-${i}.mp4`), options)));
    expect(results.reduce((sum, result) => sum + result.rendered, 0)).toBe(results[0]!.segments.length);
    expect(results[0]!.segments.map((s) => s.key)).toEqual(results[1]!.segments.map((s) => s.key));
    expect(await fs.readdir(cache)).toEqual(expect.arrayContaining([
      ...results[0]!.segments.map(s => path.basename(s.file)), expect.stringMatching(/^program-[a-f0-9]{64}\.m4a$/),
    ]));
    expect(await fs.readdir(cache)).toHaveLength(results[0]!.segments.length + 1);
    for (const result of results) expect((await probeOut(result.output)).duration).toBeCloseTo(5, 1);
  });

  it("lends shared picture and sound writers the player's live priority until that player leaves", async () => {
    const { project, timeline } = fixture();
    const cache = path.join(dir, "shared-priority");
    const range = { start: 0, end: 2 };
    const options = { mediaRoot: dir, height: 90, hwaccel: "none" as const };
    const viewer = new AbortController();
    const previous = ffmpeg.spawnObserver.priority;
    let background = () => true;
    const writers: Array<() => boolean> = [];
    const status = () => writers.map(background => background());
    const changes: boolean[][] = [];
    let resume!: () => void;
    const gate = new Promise<void>(resolve => { resume = resolve; });
    ffmpeg.spawnObserver.priority = {
      current: () => background,
      async run(stillBackground, work) {
        writers.push(stillBackground);
        await gate;
        return work();
      },
      check() { changes.push(status()); },
    };
    const warm = renderPlaybackSegment(project, timeline, range, cache, path.join(dir, "warm.mp4"), options);
    try {
      await vi.waitFor(() => expect(status()).toEqual([true, true]), { timeout: 10_000 });
      let waiting = true;
      background = () => !waiting;
      const play = renderPlaybackSegment(project, timeline, range, cache, path.join(dir, "urgent.mp4"), { ...options, signal: viewer.signal });
      const cancelled = expect(play).rejects.toThrow("left");
      await vi.waitFor(() => expect(changes.at(-1)).toEqual([false, false]), { timeout: 10_000 });
      waiting = false;
      expect(status()).toEqual([true, true]);
      waiting = true;
      expect(status()).toEqual([false, false]);
      viewer.abort(new Error("left"));
      await cancelled;
      expect(changes.at(-1)).toEqual([true, true]);
    } finally {
      viewer.abort();
      resume();
      ffmpeg.spawnObserver.priority = previous;
      await warm;
    }
  });

  it("keeps a shared picture encode running when one playback request leaves", async () => {
    const { project, timeline } = fixture();
    const cache = path.join(dir, "shared-playback");
    const range = { start: 0, end: 2 };
    const first = new AbortController();
    const options = { mediaRoot: dir, height: 90 };
    await ffmpegVersion();
    const before = spawnStats.ffmpeg;
    const results = await Promise.allSettled([
      renderPlaybackSegment(project, timeline, range, cache, path.join(dir, "leaving.mp4"), { ...options, signal: first.signal }),
      renderPlaybackSegment(project, timeline, range, cache, path.join(dir, "watching.mp4"), { ...options, onProgress: () => first.abort() }),
    ]);
    expect(results.map(r => r.status)).toEqual(["rejected", "fulfilled"]);
    expect(spawnStats.ffmpeg - before).toBe(3); // One picture, one shared mix and the remaining viewer's remux.
  });

  it("waits for its last shared segment writer to remove the partial file on cancellation", async () => {
    const { project, timeline } = fixture();
    const cache = path.join(dir, "cancelled-last-subscriber");
    const signal = new AbortController();
    let release!: () => void, cleanupEntered!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const entering = new Promise<void>(resolve => { cleanupEntered = resolve; });
    const remove = fs.rm.bind(fs);
    const guard = vi.spyOn(fs, "rm").mockImplementation(async (file, opts) => {
      if (String(file).startsWith(cache + path.sep) && String(file).endsWith(".part.mp4")) {
        cleanupEntered();
        await hold;
      }
      return remove(file, opts);
    });
    let settled = false;
    try {
      const result = renderPlaybackSegment(project, timeline, {start:0,end:2}, cache, path.join(dir,"cancelled-last.mp4"), {
        mediaRoot: dir, height: 90, signal: signal.signal, onProgress: () => signal.abort(),
      }).catch(e => e).finally(() => { settled = true; });
      await entering;
      await new Promise<void>(resolve => setImmediate(resolve));
      const settledBeforeCleanup = settled;
      release();
      await result;
      expect(settledBeforeCleanup).toBe(false);
      expect((await fs.readdir(cache)).filter(name => name.endsWith(".part.mp4"))).toEqual([]);
    } finally {
      release();
      guard.mockRestore();
    }
  });

  it("does not return from an interrupted parallel export while a sibling still owns a cache writer", async () => {
    const { project, timeline } = fixture();
    const cache=path.join(dir,"cancel-parallel-cleanup");
    const stop=new AbortController();
    let release!:()=>void, observed!:()=>void;
    const gate=new Promise<void>(resolve=>{release=resolve;});
    const both=new Promise<void>(resolve=>{observed=resolve;});
    const remove=fs.rm.bind(fs);
    let arrivals=0, settled=false;
    const guard=vi.spyOn(fs,"rm").mockImplementation(async(file,opts)=>{
      if(String(file).startsWith(cache+path.sep) && String(file).endsWith(".part.mp4")){
        arrivals++;
        if(arrivals===1)await gate;
        if(arrivals===2){stop.abort();observed();}
      }
      return remove(file,opts);
    });
    try{
      const exportJob=renderFullCached(project,timeline,cache,path.join(dir,"stopped-parallel.mp4"),
        {mediaRoot:dir,height:90,segmentSeconds:2,concurrency:2,signal:stop.signal}).then(()=>false,()=>true)
        .finally(()=>{settled=true;});
      await both;
      await new Promise<void>(resolve=>setImmediate(resolve));
      const returnedEarly=settled;
      release();
      expect(await exportJob).toBe(true);
      expect(returnedEarly).toBe(false);
    }finally{release();guard.mockRestore();}
  });

  it("finishes a delivery through brief locks on the picture, sound and final file without re-encoding", async () => {
    const { project, timeline } = fixture();
    const output = path.join(dir, "briefly-locked.mp4");
    const cache = path.join(dir, "briefly-locked");
    const original = fs.rename.bind(fs);
    const attempts = new Map<string, number>();
    const rename = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      const code = String(from).endsWith(".assembly.mp4") ? "EBUSY" : String(from).endsWith(".part.m4a") ? "EPERM"
        : String(from).endsWith(".part.mp4") ? "EACCES" : undefined;
      if (code) {
        const n = (attempts.get(String(from)) ?? 0) + 1;
        attempts.set(String(from), n);
        if (n === 1) throw Object.assign(new Error("scan in progress"), { code });
      }
      return original(from, to);
    });
    try {
      const result = await renderFullCached(project, timeline, cache, output, {
        mediaRoot: dir, omitCaptions: true, quality: "delivery", hwaccel: "none",
      });
      expect(attempts.size).toBe(result.rendered + 2);
      expect([...attempts.values()].every(n => n === 2)).toBe(true);
      expect(await probeOut(output)).toMatchObject({ duration: 5, hasAudio: true, width: 320, height: 180 });
    } finally { rename.mockRestore(); }
  });

  it("leaves a previous export alone when a locked replacement is cancelled", async () => {
    const output = path.join(dir, "previous-export.mp4");
    await fs.writeFile(output, "previous");
    const stop = new AbortController();
    const locked = Object.assign(new Error("file in use"), { code: "EBUSY" });
    const rename = vi.spyOn(fs, "rename").mockImplementationOnce(async () => {
      setImmediate(() => stop.abort());
      throw locked;
    });
    try {
      await expect(withStagedFile(output, "assembly.mp4", async staged => {
        await fs.writeFile(staged, "replacement");
        await publishRenderFile(staged, output, "output", stop.signal);
      })).rejects.toMatchObject({ name: "AbortError" });
      expect(rename).toHaveBeenCalledTimes(1);
      expect(await fs.readFile(output, "utf8")).toBe("previous");
      expect((await fs.readdir(dir)).filter(name => name.startsWith("previous-export"))).toEqual(["previous-export.mp4"]);
    } finally { rename.mockRestore(); }
  });

  it("recovers from a locked cache destination only if another export published the segment", async () => {
    const { project, timeline } = fixture();
    const cache = path.join(dir, "locked-cache");
    const output = path.join(dir, "locked-cache-output.mp4");
    const render = () => renderFullCached(project, timeline, cache, output, { mediaRoot: dir, height: 90 });
    const locked = Object.assign(new Error("Destination is locked"), { code: "EPERM" });
    const publish = fs.rename.bind(fs);
    let competing = false;
    const rename = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (!String(from).endsWith(".part.mp4")) return publish(from, to);
      if (competing) await fs.copyFile(from, to); // A competing export published the same completed segment.
      throw locked;
    });
    try {
      await expect(render()).rejects.toBe(locked);
      // The independent mix can already be complete.
      const pictureFiles = async () => (await fs.readdir(cache)).filter(name => !/^program-[a-f0-9]{64}\.m4a$/.test(name));
      expect(await pictureFiles()).toEqual([]);
      competing = true;
      const result = await render();
      expect(await pictureFiles()).toEqual(result.segments.map(s => path.basename(s.file)));
      expect((await probeOut(output)).duration).toBeCloseTo(5, 1);
    } finally {
      rename.mockRestore();
    }
  });

  it("plays across minute 18 of a half-hour cut with only two cached segments", async () => {
    const { project, timeline } = fixture();
    const clips = Array.from({ length: 225 }, (_, i) => makeMediaClip("m1", 1, 9, i * 8));
    // Trim a second from the start of the take at 18:00 and ripple the remaining clips.
    clips[135]!.sourceIn = 2;
    for (const clip of clips.slice(136)) clip.timelineIn -= 1;
    timeline.tracks = [{ ...timeline.tracks[0]!, clips }];
    const plan = planSegments(project, timeline);
    const index = plan.findIndex(range => range.start <= 1078 && range.end > 1078);
    const cache = path.join(dir, "playback-cache");
    const options = { mediaRoot: dir, quality: "preview" as const, height: 90 };
    const edges: Buffer[] = [];
    for (const range of plan.slice(index, index + 2)) {
      const file = path.join(dir, `play-${range.start}.mp4`);
      await renderPlaybackSegment(project, timeline, range, cache, file, options);
      expect((await fs.readFile(file)).includes(Buffer.from("moof"))).toBe(true);
      for (const stream of ["a", "v"]) {
        const { stdout } = await runCapture(resolveFfprobe(), ["-v", "error", "-select_streams", stream,
          "-show_entries", "frame=pts_time,nb_samples", "-of", "json", file]);
        const { frames } = JSON.parse(stdout.toString()) as { frames: { pts_time: string; nb_samples: number }[] };
        const starts = frames.map(frame => Number(frame.pts_time));
        // Older ffprobe versions omit packet durations in fragmented MP4. Measure the decoded frames instead.
        const ends = frames.map(frame => Number(frame.pts_time) + (stream === "a"
          ? frame.nb_samples / project.settings.sampleRate : 1 / project.settings.fps));
        expect(Math.min(...starts)).toBeCloseTo(0, 4);
        expect(Math.max(...ends)).toBeCloseTo(range.end - range.start, 4);
      }
      const { stdout: pcm } = await runCapture(resolveFfmpeg(), ["-loglevel", "error", "-i", file, "-vn", "-ac", "1", "-f", "s16le", "-"]);
      expect(pcm.byteLength).toBe(Math.round((range.end - range.start) * project.settings.sampleRate) * 2);
      edges.push(range === plan[index] ? pcm.subarray(-960) : pcm.subarray(0, 960));
      // A different version with the same pixels/audio reuses the expensive video encode and its playback copy.
      const bytes = await fs.readFile(file);
      const before = spawnStats.ffmpeg;
      await renderPlaybackSegment(project, { ...timeline, version: "next" }, range, cache, file, options);
      expect(spawnStats.ffmpeg - before).toBe(0);
      expect((await fs.readFile(file)).equals(bytes)).toBe(true);
    }
    // Two sections, each with its playback copy beside it.
    expect((await fs.readdir(cache)).filter(name => /^[a-f0-9]{64}\.mp4$/.test(name))).toHaveLength(2);
    expect((await fs.readdir(cache)).filter(name => /^[a-f0-9]{64}\.mp4\.flac-[0-9]+\.section-[a-f0-9]{64}\.mp4$/.test(name))).toHaveLength(2);
    // The source is a steady tone. Check every millisecond on either side of the join
    // for the silent lead-in produced when independently encoded AAC loses its priming.
    for (const edge of edges) {
      for (let offset = 0; offset < edge.length; offset += 96) {
        let peak = 0;
        for (let i = offset; i < offset + 96; i += 2) peak = Math.max(peak, Math.abs(edge.readInt16LE(i)));
        expect(peak).toBeGreaterThan(500);
      }
    }
  });

  it("retires cached pictures and audio mixes made before stream offsets were respected", () => {
    const project = createProject("ClockKeys", { width: 1920, height: 1080 });
    project.media.push({ id: "camera", name: "Video", kind: "video", path: "clip.mp4", hash: "fixture", hasAlpha: false,
      hasAudio: true, height: 2160, width: 3840, fps: 30000 / 1001, previewClock: { frameRate: "30000/1001", startPts: 0 } });
    const timeline = timelineFromKeepRanges(project.id, "camera", [{ start: 24, end: 28 }]);
    const preview = { ...beforeSectionColor, quality: "preview" as const, height: 480, encoder: "libx264" }, range = { start: 0, end: 4 };
    const key = (format: Parameters<typeof segmentKey>[3]) => segmentKey(project, timeline, range, format);
    // Filenames emitted by the previous renderer for this cut.
    expect(key({ ...preview, allowProxy: true })).not.toBe("7d34089ca92c8b1625ebb0cc458c9c432e91840ba7a3321e87301ba31e016670");
    expect(key(preview)).not.toBe("3cc0b60fdbe8b4ff2a9fa3cb1bdb98ace85fdc82d2d0c1706b6d8b0212b1f41f");
    expect(key({ ...preview, quality: "delivery", height: 1080, pictureOnly: true })).not.toBe("09e733644e0965a2555cff8b32f3eec0dda050ee830957e3136ea6cdb084cf64");
    expect(key({ ...preview, height: 1080, allowProxy: true })).not.toBe("094b0fed02287e9c089ee38d0ca409d7df6649366f77de4b8e76932fd40313d0");
    const asset = project.media[0]!;
    asset.previewClock!.videoStart = 0;
    expect(usesRevisedProxyClock(project, timeline, range, 540)).toBe(false);
    expect(usesRevisedProxyClock(project, timeline, range, 480)).toBe(true);
    asset.fps = 30;
    asset.previewClock!.frameRate = "30/1";
    expect(usesRevisedProxyClock(project, timeline, range, 480)).toBe(false);
  });

  it("retires pictures cached while a cut could show a frame of background", () => {
    const project = createProject("EdgeKeys", { width: 1920, height: 1080, fps: 30 });
    project.media.push({ id: "camera", name: "Video", kind: "video", path: "clip.mp4", hash: "fixture", hasAlpha: false, hasAudio: true, height: 1080, width: 1920, fps: 30 });
    // The second take starts on frame 20 of the section, which the previous renderer left to the background.
    const timeline = timelineFromKeepRanges(project.id, "camera", [{ start: 1, end: 1 + 20 / 30 }, { start: 3, end: 5 }]);
    const key = (format: Parameters<typeof segmentKey>[3]) => segmentKey(project, timeline, { start: 0, end: 2 }, format);
    // Filenames emitted by the previous renderer for this cut.
    expect(key({ ...beforeSectionColor, quality: "preview", height: 540, encoder: "libx264" })).not.toBe("01a6b8a3c5d7a159fe4fc3f3b89b7e47173adea440e3afd23d4d49dc85046865");
    expect(key({ ...beforeSectionColor, quality: "delivery", height: 1080, encoder: "libx264", pictureOnly: true })).not.toBe("3e249c4a03189b2808db877eb64f487cddc98ddc5ef7e11668949893906fd960");
  });

  it("retires only the sections cached without the fraction of a frame a take has at their edge", () => {
    const project = createProject("SliverKeys", { width: 1920, height: 1080, fps: 30 });
    project.media.push({ id: "camera", name: "Video", kind: "video", path: "clip.mp4", hash: "fixture", hasAlpha: false, hasAudio: true, height: 1080, width: 1920, fps: 30 });
    const preview = { ...beforeSectionColor, quality: "preview" as const, height: 540, encoder: "libx264" };
    const delivery = { ...beforeSectionColor, quality: "delivery" as const, height: 1080, encoder: "libx264", pictureOnly: true };
    const sections = [{ start: 0, end: 3.5 }, { start: 3.5, end: 7 }];
    const takes = (frame: number) => timelineFromKeepRanges(project.id, "camera", [{ start: 1, end: 1 + frame / 30 }, { start: 5, end: 12 - frame / 30 }]);
    /** Two takes joined at `frame`, and which of the previous renderer's files for the two sections, preview then delivery, still stand. */
    const kept = (frame: number, previous: string[]) => {
      // Nothing is known of this take's clock, so its last picture is held now. That sets more sections apart.
      const keys = sections.flatMap(range => [preview, delivery].map(format => segmentKey(project, takes(frame), range, { ...format, previousHeldEnd: true })));
      return keys.map((key, i) => key === previous[i]);
    };
    // The first take runs a third of a frame into the second section, which was cached without that frame and its 12 ms of sound.
    expect(kept(105.35, [
      "b98abf05041e7d37172f4f0e70aec99ca99ccdbbd42c21d92993f6d706bb75e0", "d07ed4281f37e7e2fb7d8e7698e254b41183e65f959dbbf6419744d41dc57135",
      "def556dd36be0679e409257a522faedd6d74510f8c5e62f036de21bd157ed124", "47cc7f6948511b186958c5e748cc091638cbd555a898919218d137d001dbc5c5",
    ])).toEqual([true, true, false, false]);
    // The second take starts a third of a frame before the first section ends: 12 ms of its sound were missing there, and no picture.
    expect(kept(104.65, [
      "7581608083df699e4d45d1ac999f16e78e4f7f1fb252969b5ea5f76721728c4c", "aa01c6e80213cd6fa176d4261b0bce8fd2bf0eb0572b59ab7da043155e931bda",
      "607a77217ed1613fbfa7a33cc11a987b5651e20e17bec332151448150ce31207", "3896eac4a3c86d6c95bb7411a217acceaaac35d04235898129130eacbd2443b5",
    ])).toEqual([false, true, true, true]);
    // That take has no frame in the first section. It is there for its sound, and where that isn't heard it is not there at all.
    const firstKey = (volume: number, both: boolean) => {
      const timeline = takes(104.65);
      (timeline.tracks[0]!.clips[1] as MediaClip).volume = volume;
      if (!both) timeline.tracks[0]!.clips.pop();
      return segmentKey(project, timeline, sections[0]!, preview);
    };
    expect(firstKey(1, true)).not.toBe(firstKey(1, false));
    expect(firstKey(0, true)).toBe(firstKey(0, false));
  });

  it("keeps the files of sections where the sliver at their edge has no frame to draw and no sample to play", () => {
    const project = createProject("SliverKeys", { width: 1920, height: 1080, fps: 30 });
    const footage = (id: string, hasAudio: boolean) => ({ id, name: id, kind: "video" as const, path: `${id}.mp4`, hash: id, hasAlpha: false, hasAudio, height: 1080, width: 1920, fps: 30 });
    project.media.push(footage("camera", true), footage("silent", false),
      { id: "still", name: "still", kind: "image", path: "still.png", hash: "still" },
      { id: "gif", name: "gif", kind: "graphic", path: "logo.gif", hash: "gif", hasAlpha: true });
    const preview = { ...beforeSectionColor, quality: "preview" as const, height: 540, encoder: "libx264" };
    const delivery = { ...beforeSectionColor, quality: "delivery" as const, height: 1080, encoder: "libx264", pictureOnly: true };
    const sections = [{ start: 0, end: 3.5 }, { start: 3.5, end: 7 }];
    /** Two clips joined at `frame`: one of `first`, then one of `second`. */
    const takes = (frame: number, first: string, second: string) => {
      const timeline = timelineFromKeepRanges(project.id, "camera", [{ start: 1, end: 1 + frame / 30 }, { start: 5, end: 12 - frame / 30 }]);
      timeline.tracks[0]!.clips.forEach((clip, i) => { (clip as MediaClip).mediaId = i ? second : first; });
      return timeline;
    };
    /** A still that runs a third of a frame into the second section, and which of the previous renderer's files for the two sections, preview then delivery, still stand. */
    const kept = (still: string, previous: string[]) => [true, undefined].map(previousHeldEnd => {
      const timeline = takes(105.35, still, "camera");
      return sections.flatMap(range => [preview, delivery].map(format => segmentKey(project, timeline, range, { ...format, previousHeldEnd }))).map((key, i) => key === previous[i]);
    });
    // A still or a GIF's picture was counted in whole frames, and a third of one is none. It now keeps the frame it ends in, as a take does.
    expect(kept("still", [
      "1d272101f9d2a7b5fc126e9a725677ac9a3595a4b23afc2916ed97eb61eaccaa", "0dfa1926cc3814b26bebdd52365f33b68ad6c6d7e0f98cd33277c8482efc02c1",
      "f0b3868246fa6e4a88657dfc99ece3f5a447a385e29088053e685898e7e7ea87", "4486a5a644bf6c20968e62cbd3bb40f3b82a1876e298349c0a4508d170e2b4bc",
    ])).toEqual([[true, true, true, true], [true, true, false, false]]);
    expect(kept("gif", [
      "2daed0664cb1a80cbd2b21fc83dd775389105469ceee016b0abcc7a0d0aea151", "d061457157a07d202d35d7943fbf6c9610f25b07ed59bd84ec0b4c7d81d333a8",
      "f0b3868246fa6e4a88657dfc99ece3f5a447a385e29088053e685898e7e7ea87", "4486a5a644bf6c20968e62cbd3bb40f3b82a1876e298349c0a4508d170e2b4bc",
    ])).toEqual([[true, true, true, true], [true, true, false, false]]);
    // A clip that starts a fraction of a frame before the first section ends has no frame there. A silent take or a still has no sound
    // either. At 48 kHz, 10 µs rounds to zero samples, but 10.45 µs reaches the last sample of this section.
    const firstKey = (frame: number, second: string, both: boolean) => {
      const timeline = takes(frame, "camera", second);
      if (!both) timeline.tracks[0]!.clips.pop();
      return segmentKey(project, timeline, sections[0]!, preview);
    };
    for (const [frame, second] of [[104.65, "silent"], [104.65, "still"], [105 - 0.000010 * 30, "camera"]] as const) {
      expect([second, firstKey(frame, second, true)]).toEqual([second, firstKey(frame, second, false)]);
    }
    const oneSample = 105 - 0.00001045 * 30;
    expect(firstKey(oneSample, "camera", true)).not.toBe(firstKey(oneSample, "camera", false));
  });

  it("retires only the sections cached of footage that is off the project's frames, by its rate or its speed", () => {
    const project = createProject("RateKeys", { width: 1920, height: 1080, fps: 30 });
    const footage = (id: string, fps?: number) => ({ id, name: id, kind: "video" as const, path: `${id}.mp4`, hash: id, hasAlpha: false, hasAudio: true, height: 1080, width: 1920, fps });
    project.media.push(footage("camera", 30), footage("screen", 60), footage("older"), { id: "still", name: "still", kind: "image", path: "still.png", hash: "still" });
    const preview = { ...beforeSectionColor, quality: "preview" as const, height: 540, encoder: "libx264" };
    const delivery = { ...beforeSectionColor, quality: "delivery" as const, height: 1080, encoder: "libx264", pictureOnly: true };
    /** One two-second clip, and which of the previous renderer's files for it, preview then delivery, still stand. */
    const kept = (mediaId: string, speed: number, previous: string[], track: Partial<Timeline["tracks"][number]> = {}) => {
      const timeline = timelineFromKeepRanges(project.id, mediaId, [{ start: 1, end: 1 + 2 * speed }]);
      Object.assign(timeline.tracks[0]!, track);
      (timeline.tracks[0]!.clips[0] as MediaClip).speed = speed;
      return [preview, delivery].map((format, i) => segmentKey(project, timeline, { start: 0, end: 2 }, format) === previous[i]);
    };
    // Footage at the project's rate and speed renders as it did.
    expect(kept("camera", 1, ["ba9eb0e57f023b58371ebff71b55454c17e13a32325d4667bb1192550c98656b", "9eeb0ecbf01c395312d7789a64572cd64e3148f73c390de91d0e953adc6d634e"])).toEqual([true, true]);
    // Slowed footage ended a frame early, and footage at twice the project's rate a frame late.
    expect(kept("camera", 0.5, ["86a38b6aff9455ebe118ae881ee01b854b3fcb972a7684d762cccd0783f8c752", "2eabc5c285cfbde6e75848a29e15a3e81b31c7c42e09d9541a08ad155958eaf8"])).toEqual([false, false]);
    expect(kept("screen", 1, ["8c7816e0725f36d6391225474df09db28e96794a21d914e68f7b9c67c782921d", "54c3f3393b144b1089691ced1b350d4b2afce9c635a75299db4f7be559eb465f"])).toEqual([false, false]);
    // An import with no rate on record and a still are left as they were, and so is slowed footage that is only heard or is hidden.
    expect(kept("older", 1, ["e133123f456d9f21af40791410358692075ac1d044172986bf448e76766105c0", "958237023dcc341b4b84fabbf851bd5d6b51ea4e4d141acfe706d89fdc609e1a"])).toEqual([true, true]);
    expect(kept("still", 0.5, ["07f0d8f8e04582caee8b936339458b8a0a02aa0640e3cd5d8b6e6e9873b018d3", "227157f4ee88dbe400c29b8a28cce09ca1c4bcd9bd3ccff97c903e4ccf9e94fa"])).toEqual([true, true]);
    expect(kept("camera", 0.5, ["95f9f57bf779fe803ca6a66ebd8c429b62cf6caaf53cad583b5c3102bbaf8635", "530bea1422ce6e18ec1cabc96d79eceed7eb9c0167448f0501fc6cb1eb67deed"], { kind: "audio" })).toEqual([true, true]);
    expect(kept("camera", 0.5, ["b92469603e9e79e8cf282862f206cdf3abf0d3ff5adf73c21e6d5188c74af852", "6bfbe292adc1cd99998141c221d4a844616d7161eb0625467f521844307125d0"], { hidden: true })).toEqual([true, true]);
  });

  it("retires only the sections cached with a sound or a blur that was drawn wrong", () => {
    const project = createProject("SoundKeys", { width: 1920, height: 1080, fps: 30 });
    project.media.push({ id: "camera", name: "camera", kind: "video", path: "camera.mp4", hash: "camera", hasAlpha: false, hasAudio: true, height: 1080, width: 1920, fps: 30 });
    const preview = { ...beforeSectionColor, quality: "preview" as const, height: 540, encoder: "libx264" };
    const formats = [preview, { ...preview, allowProxy: true }, { ...beforeSectionColor, quality: "delivery" as const, height: 1080, encoder: "libx264", pictureOnly: true }];
    const on = (type: string, enabled = true) => [{ type, params: {}, enabled }];
    /** One two-second clip, and which of the previous renderer's files for it still stand: a preview, a preview that may read small copies, and a delivery's picture. */
    const kept = (change: { clip?: Partial<MediaClip>; track?: Partial<Timeline["tracks"][number]>; timeline?: Partial<Timeline> }, previous: string[], before?: { previousClipSound: true }) => {
      const timeline = timelineFromKeepRanges(project.id, "camera", [{ start: 1, end: 3 }]);
      Object.assign(timeline, change.timeline);
      Object.assign(timeline.tracks[0]!, change.track);
      Object.assign(timeline.tracks[0]!.clips[0]!, change.clip);
      return formats.map((format, i) => segmentKey(project, timeline, { start: 0, end: 2 }, { ...format, ...before }) === previous[i]);
    };
    const all = [true, true, true], sound = [false, false, true];
    expect(kept({}, ["ba9eb0e57f023b58371ebff71b55454c17e13a32325d4667bb1192550c98656b", "3921c01cc8a6b740a8231f27bb47cab083df65b4317d78df5c3e1752ac45f673", "9eeb0ecbf01c395312d7789a64572cd64e3148f73c390de91d0e953adc6d634e"])).toEqual(all);
    // A limiter held its sound back by its attack, on a clip, a track or the whole mix, and a pan left a one-channel sound's right side silent. The picture is as it was.
    expect(kept({ clip: { effects: on("limiter") } }, ["6e7cd10637b74a2944ae655d4b3f0e65c34cae403abd9835ccb15f19be1ca12b", "5885dfb674427bbb4d8bd7476960600ae9878865a00c620816115ea1ac3e8f7a", "9fddf34427e41e474da778cba209f8c139a54223e41cbfdd4e25817c33d25fa8"])).toEqual(sound);
    expect(kept({ clip: { effects: [{ type: "pan", params: { value: 0.5 }, enabled: true }] } }, ["de477aa4ad6c086f586247baf7365e666366dcd1bf4ee77d4ac76b685504fda2", "3926c018eb26f74956499c4ad38c3514e50f8f2da2f92df4be6c95cbb4116954", "39cc98f9375a447a6e5a833e6ce89575b0d2baa335a8c3d43a4e9f9d9962b9cf"])).toEqual(sound);
    expect(kept({ track: { effects: on("limiter") } }, ["dece65c00cfb9d3cfb8d17e272008ed901548fb2029773ec2aa550ba558d8c4d", "a1f64f2cbfd0477e401f5895af7c17d4d18ee0ee503c912d00a9a6f5d9fd3b52", "9eeb0ecbf01c395312d7789a64572cd64e3148f73c390de91d0e953adc6d634e"])).toEqual(sound);
    expect(kept({ timeline: { audioEffects: on("limiter") } }, ["60ce0e59405e582b86aadb46e71c55054000d939fbbe502efc9f68dc84c3722d", "b08189dcaceacbe1e72e6eb518728a46089bfff3d0f239f7fd98949ba05119ec", "9eeb0ecbf01c395312d7789a64572cd64e3148f73c390de91d0e953adc6d634e"])).toEqual(sound);
    // Any other sound effect, and a limiter that is switched off, are as they were.
    expect(kept({ clip: { effects: on("compressor") } }, ["150bbc9770012ec60e067ca936ed5c9afc8afc9449540957812472a869a35b9d", "226d34f371a09fe28d4fc6db896ea7f873664ba4e523cae17d2359db41188299", "157396559c49c1348571f32e83a48aecb2c3275f512b429f66aeedc81f6593ce"])).toEqual(all);
    expect(kept({ clip: { effects: on("limiter", false) } }, ["1085c878181e48f1248411013620d54f8dd4542534198c0af7e49c9125c2af99", "f3667ad3fdc190e66ae6216a5d5178baf45d076d593b4ae2d7f093afb27ef250", "3a2141667c724d8ef33f30f6e256e195f3a911cb756e3031747077826c1d6de4"])).toEqual(all);
    expect(kept({ timeline: { audioEffects: on("compressor") } }, ["906764bdb01aa8615828d8908f49e9d61cbc939df93fa9c1a3a1f534cd10da90", "f98acd61cc0b7b7c1e2a0098b1af8f2dd2e24d54ee03b21daa21e233c83e2e30", "9eeb0ecbf01c395312d7789a64572cd64e3148f73c390de91d0e953adc6d634e"])).toEqual(all);
    // A cleaned voice ran 10 ms past the end of a clip played backwards or at a ramped speed, and no other.
    const cleaned = on("voiceCleanup");
    expect(kept({ clip: { effects: cleaned } }, ["8755707795e20739cc0c88833728a7021b6d06c336b78ba5d4bd919e6acc94bd", "8ea6732abe3a00d0ca098221d6d074292711581c00fafad8c1ec6cf0a6c431f4", "1e0f066516ace2a55dfc4c4bb8c67203fa44e0e8fe905dd8c605d0008e7a0d6c"])).toEqual(all);
    expect(kept({ clip: { effects: cleaned, reverse: true } }, ["20ea338c13459564227ebdfae7d101f0d5c81b3ebf4f146da5c682f6e0c5bc8d", "3ffc644a15ea7f177ee836c58d5632591805041b4a3ef3fb2a342039b76194c0", "2c1dbe47193411a53e223f3b7b5e26b2c7411257ea603cd35ee0535e2e3f349d"])).toEqual(sound);
    expect(kept({ clip: { effects: cleaned, speedKeyframes: [{ time: 0, speed: 1, ease: "linear" }, { time: 2, speed: 1, ease: "linear" }] } },
      ["4781cd8bcaadcae43150e30fe3d5d51af71cbe5ddc412b068213d69bffb3f92b", "7e255da8960f66235e737b61ee497da8667a5b3eefaf63f3884feb283ef2ba60", "b9ef85e58fc32b025750812f4e9f5d46eb2f42bae616ff2cb342103e9bb72d00"])).toEqual(sound);
    // A track's blur was several times too strong in a preview drawn from a small copy of the footage, and nowhere else. A track's colour look is the same at any size.
    expect(kept({ track: { effects: [{ type: "blur", params: { sigma: 6 }, enabled: true }] } }, ["f86c86da5bee8765b01788b7e56f1ceda44e3f5763508cc853fdd1bdc329ee29", "9e217babe358d0a977e545ead10369a528f5ee9237f36e0133a285fbcfd36785", "f95ae9811d38db37cd31b6c6152fb832f3cb2b99f7a3e88ac94a5d5d9549425f"])).toEqual([true, false, true]);
    expect(kept({ track: { effects: [{ type: "color", params: { saturation: 1.2 }, enabled: true }] } }, ["e62ddb3f30ab0c3419de1d20a843d33950954a828955478095f34f04edaeca99", "e3ff7a22b27aac9730529a74148dfa995c57c166ef8429b210f89aac749f7519", "0b46c90dd7146fce7fab982329bd0a4c8590c9f2ef6659fbf105058bc1fa0b6f"])).toEqual(all);
    // A blurred or pixelated region that ended past the picture's edge was read at a hundredth of its size, or as the last corner, on a clip or its track. Any other is as it was.
    const region = (type: string, params: Record<string, unknown>) => [{ type, params, enabled: true }];
    const none = [false, false, false];
    const pastEdge = [{ clip: { effects: region("spotBlur", { x: 0.72, y: 0.4, width: 0.3, height: 0.2 }) } }, ["931f474ddb86e73b6a962496be2964f2d46a53fb655d6a586b48c48125757aea", "46e1613df6f94f1ceb1abe6bddee8089af49a2c293ff3babd1e7e9af14e64628", "7bb30702e5effa56d93024612bbae29d96342609621dc20127e58b824b867b61"]] as const;
    expect(kept(pastEdge[0], [...pastEdge[1]])).toEqual(none);
    // An export that the update interrupted is still checked by the key it was queued with.
    expect(kept(pastEdge[0], [...pastEdge[1]], { previousClipSound: true })).toEqual(all);
    expect(kept({ clip: { effects: region("pixelate", { left: 0.72, top: 0.4, right: 1.02, bottom: 0.6 }) } }, ["41bb16087107556e64d825d95e6d4168b083a45601088f77bd2cf0796435dac4", "5a2757c49f797d2b656eed95d67028d3417f451982a32c723dc9de0c301411e0", "42e9a5f5fe0ad01bdd61992f7ce16dbaef45621cad3f43a2080691cdfc8b98fc"])).toEqual(none);
    expect(kept({ track: { effects: region("spotBlur", { box: [0.72, 0.4, 1.02, 0.6] }) } }, ["d1dd0d38dfb8be3749dd2e760a56ce3761fc2024267a5b65f09f91f2c0d8d471", "4d7bfec7690e0f72540e00807f447e8d2cd49dc55036f15762efb0da00b728a5", "6331fc9f627f38e4f6fc2dba41430c4f32fe36e0ff3c618185d12cad3648e941"])).toEqual(none);
    expect(kept({ clip: { effects: region("spotBlur", { x: 72, y: 40, width: 30, height: 20 }) } }, ["871a4be794c18ea64502e6b956f84639fc5dbab81393bacf94d271e8904d26f9", "a5c3d698b6bbc42cf2cbb0d1ee2949ae9e046f9b09f91a3a8e335bc555b4d1dd", "87e06d4a5f1146b084b37368688e8814ec50fe26fbb7c61ac7949da82cfa3144"])).toEqual(none);
    expect(kept({ clip: { effects: region("spotBlur", { left: 0.72, top: 0.4, right: 1, bottom: 0.6 }) } }, ["9337c5e10446094b4372f88806f2f73f86ebf225ab3a0b9939aa723e0d3e3555", "9092da92474ed00f41795f031e69942c500c471548336d6e713f50c0898fe13f", "0e75fc93d53d7b10b62a2a7616e9c525293383bd678d4b1c54489e2f21f1b3a3"])).toEqual(all);
    expect(kept({ clip: { effects: region("spotBlur", { left: 72, top: 40, right: 100, bottom: 60 }) } }, ["05dad2aaddc428fad8d044a7f41b8517302a5c962b8e06d1ac51ea24f2d1b7c7", "624769cf605319ecb5c3d17dfd4fd36a0cb4b72dfcc40dc4504f9193712f3cdd", "00bf79b4b3d850493d42c56bd4a68039428c4e5728eaa713679e261434d5c1b0"])).toEqual(all);
    expect(kept({ clip: { effects: region("pixelate", { blockSize: 24 }) } }, ["cccfae8348a08a69e865f1246290ab1bc49ddc53df90b8f79154d503802cb855", "89357d29354c39b6774e3c3509c3a95f29bb646b8adff46cd5ba8a45c6e1fef9", "81e203827a49176fdffaba3d473cba937d4923219da70958e8d818c57c800d9a"])).toEqual(all);
  });

  it("retires only the sections cached with sound that clicked or dropped out where they meet, or with a fade that didn't end at nothing", () => {
    const project = createProject("ClipSoundKeys", { width: 1920, height: 1080, fps: 30 });
    project.media.push({ id: "camera", name: "camera", kind: "video", path: "camera.mp4", hash: "camera", hasAlpha: false, hasAudio: true, height: 1080, width: 1920, fps: 30, duration: 60 },
      { id: "song", name: "song", kind: "audio", path: "song.mp3", hash: "song", hasAudio: true, duration: 60 },
      { id: "voice", name: "voice", kind: "audio", path: "voice.wav", hash: "voice", hasAudio: true, duration: 60 },
      { id: "download", name: "download", kind: "video", path: "download.mp4", hash: "download", originalPlaybackType: 'video/mp4; codecs="av01,opus"', hasAlpha: false, hasAudio: true, height: 1080, width: 1920, fps: 30, duration: 60 },
      { id: "screen", name: "screen", kind: "video", path: "screen.webm", hash: "screen", originalPlaybackType: 'video/webm; codecs="vp9,opus"', hasAlpha: false, hasAudio: true, height: 1080, width: 1920, fps: 30, duration: 60 });
    const preview = { ...beforeSectionColor, quality: "preview" as const, height: 540, encoder: "libx264" }, delivery = { ...beforeSectionColor, quality: "delivery" as const, height: 1080, encoder: "libx264", pictureOnly: true };
    const key = (clips: MediaClip[], range: { start: number; end: number }, format: (typeof preview | typeof delivery) & { previousClipSound?: boolean }) => segmentKey(project, { version: "draft", parent: null, projectId: project.id, name: "Main", background: "#000000", markers: [],
      tracks: [{ id: "video", kind: "video", name: "video", muted: false, hidden: false, clips }] }, range, format);
    /** Which of the previous renderer's files still stand for the sections from 0 to 2 s and from 2 to 4 s: of each, a preview and a delivery's picture. */
    const kept = (clips: MediaClip[], previous: string[]) => {
      const keys = (previousClipSound: boolean) => [{ start: 0, end: 2 }, { start: 2, end: 4 }].flatMap(range => [preview, delivery].map(format => key(clips, range, { ...format, previousClipSound })));
      // A job queued before is known by the name it had.
      expect(keys(true)).toEqual(previous);
      return keys(false).map((now, i) => now === previous[i]);
    };
    const all = [true, true], sound = [false, true];
    expect(kept([makeMediaClip("camera", 1, 5, 0)], ["ba9eb0e57f023b58371ebff71b55454c17e13a32325d4667bb1192550c98656b", "9eeb0ecbf01c395312d7789a64572cd64e3148f73c390de91d0e953adc6d634e", "b623e072c7bbdaa587676d65adfb543d6bc3b0aa3e6aaba2e5aa62cbd0aada65", "6ba7a28dee3ef4b261895475e9f358aacb154dba94daf2afa12f588c4cc5c810"])).toEqual([...all, ...all]);
    // An MP3 fell silent for a moment wherever it was cut into, but not at its own start.
    expect(kept([makeMediaClip("song", 1, 5, 0)], ["cb414049a3f13b8f8228fcc809cb45335e18de4fcf9e90ca616754c0c70db117", "5711dc614952528218db87621206461d19dc8efa2b94011d9ebe160d2858afd5", "27c2f7c92983d76b878a8979270dfba4a0297a6c644c66e5d44d8c5dd8c76e8b", "b8fb711e6133e1be36bbe17647a536619b70715a3bcacb5f25b8f2a4dcb91795"])).toEqual([...sound, ...sound]);
    expect(kept([makeMediaClip("song", 0, 4, 0)], ["f9c43b8fcff18b2769b81d451328a75b4af52111718fd9104d41fe59aaf7ac96", "ad7be252b254827ccd32752cbfeb470c9d0176a6572ac3020afe4ac521696943", "1ed0dd1afd1a569ff891ffc008863e378e52836c397ac2f2f91965407cae6b22", "8107adfdc4541a435f7f4d0745d108f87cb7e2c309f25750d1e90ee1e5fe5198"])).toEqual([...all, ...sound]);
    // So did an MP4's Opus when the cut was on a key picture, and a WebM's never.
    expect(kept([makeMediaClip("download", 1, 3, 0), makeMediaClip("screen", 1, 3, 2)], ["3ac5425143d9662530d75e61c2a4fe9f713b511f3c73ef69413908feecdcf007", "9b39ec7cd37f8f2f2e0b69661754eca32d641b475e9174827683bfbedc5b79d6", "8c7816e0725f36d6391225474df09db28e96794a21d914e68f7b9c67c782921d", "54c3f3393b144b1089691ced1b350d4b2afce9c635a75299db4f7be559eb465f"])).toEqual([...sound, ...all]);
    // Sound at another speed clicked where a take ran on into the next section. A take that is whole in its own didn't.
    const ramp = { speedKeyframes: [{ time: 0, speed: 1, ease: "linear" as const }, { time: 2, speed: 1.5, ease: "linear" as const }] };
    expect(kept([makeMediaClip("camera", 1, 6, 0, { speed: 1.25 })], ["b9a363ea46f00be8d686355b4a92e8ef9e64112b13afbbdee9a8f7f7c280b274", "8690adab7b65f9931dc257379ab3be321a44c29042b25fbbd36fdabb406b3608", "aa2c81c957e02ca567e78f4b60029d78a9986ec04fbc4caf295cee123555efe3", "af4b68560fa0e833743b0bac6b81d497c85241144d5702b595a523c220bb8ccd"])).toEqual([...sound, ...sound]);
    expect(kept([makeMediaClip("camera", 1, 8, 0, ramp)], ["acfc7678fbb6f67bc372960716fdb54715f33c98f7e0dd17408429ca60f89b51", "918f3fd3f3938f4d41dbd02bce0801621947479bd378b4ae6dabbb9aa33b3df6", "ac11ac10cf927cae1023b24761361d92226629722c158a8825e2aa448e4963be", "319c6d96c808183654b8ea6312ce687e68ec7a1d8a8d7d08d8b37e155909ae30"])).toEqual([...sound, ...sound]);
    expect(kept([makeMediaClip("camera", 1, 3.5, 0, { speed: 1.25 }), makeMediaClip("camera", 5, 7.5, 2, { speed: 1.25 })], ["b9a363ea46f00be8d686355b4a92e8ef9e64112b13afbbdee9a8f7f7c280b274", "8690adab7b65f9931dc257379ab3be321a44c29042b25fbbd36fdabb406b3608", "3f85f6df6bafb18c3f9f94a4b6f04f3e9938cfbe4d210195f0430882bd1f8147", "53f580ccae26008d52736b78dcd099049dde0d4efa5c8f1f4289f3984bb7eb86"])).toEqual([...all, ...all]);
    // The end of a speed ramp skipped a moment of a WAV, whose sound comes in long frames, and of no camera's.
    expect(kept([makeMediaClip("camera", 1, 3.5, 0, ramp), makeMediaClip("voice", 1, 3.5, 2, ramp)], ["acfc7678fbb6f67bc372960716fdb54715f33c98f7e0dd17408429ca60f89b51", "918f3fd3f3938f4d41dbd02bce0801621947479bd378b4ae6dabbb9aa33b3df6", "dcf5cea1dbf2e8acda808e9a2745d0db051f96f8a65ddc78f4f835d4d220d590", "ed4bdc3ae97ec5b6bbe9eed54667a0c453d6134f7dd76c1cb333b7b3a9fa90fd"])).toEqual([...all, ...sound]);
    // A take that a cut left shorter than its fade-out stopped partway down: the sound of the first here, the picture of the second.
    expect(kept([makeMediaClip("camera", 1, 3, 0, { audioFadeOut: 3 }), makeMediaClip("camera", 5, 7, 2, { videoFadeOut: 3 })], ["9dd8dea4ce146a6d7534926dfb5e8d43da734abbb953862b2cecbcc986b0aee0", "b25c38be142452f63e7b1b044ee9045d914ab8779d9b9719469b510522224abd", "5011b88d49bb0ed0d2db47e1c65096f3eeb58116d24438079606e3b448c75c83", "e5d2ab214f0e0dd1c619f96f692959bbabe55a377159fb0a1a2d3391e53b3a3c"])).toEqual([...sound, false, false]);
    expect(kept([makeMediaClip("camera", 1, 3, 0, { audioFadeOut: 2 }), makeMediaClip("camera", 5, 7, 2, { videoFadeOut: 2 })], ["1e5590bb33c2a286e4ee3309c41f9f39ba280bd55045d2da01ce796179629186", "cf4a5a384898c1b66e394e009b9dcce3863a020abe434daa70b1379c40c0e4ed", "fd418df7f7e99bf1ca369af72e6c88110dde71ccdf69d71304ec6c10d77cdbf9", "5bcb11d58ba52c3b9c9f98084d247620a75839df182f34ad30cc416139fd5d0c"])).toEqual([...all, ...all]);
    // Sound at another speed is made in blocks that lie where they do in the recording. A cut before a section leaves its
    // sound as it was, unless the section starts in the block that the cut shortened.
    const uncut = [makeMediaClip("camera", 0, 41, 0, { speed: 1.25 })], cut = [makeMediaClip("camera", 10, 41, 8, { speed: 1.25 })];
    expect(key(cut, { start: 16, end: 20 }, preview)).toBe(key(uncut, { start: 16, end: 20 }, preview));
    expect(key(cut, { start: 8, end: 12 }, preview)).not.toBe(key(uncut, { start: 8, end: 12 }, preview));
  });

  it("retires only the sections cached with a dip that began before them, or with a luma matte pack", () => {
    const project = createProject("TransitionKeys", { width: 1920, height: 1080, fps: 30 });
    project.media.push({ id: "camera", name: "camera", kind: "video", path: "camera.mp4", hash: "camera", hasAlpha: false, hasAudio: true, height: 1080, width: 1920, fps: 30, duration: 10 });
    // Sections that end between two frames, as these do and real ones don't, would hold each take's last picture too.
    const formats = [{ quality: "preview" as const, height: 540, encoder: "libx264" }, { quality: "delivery" as const, height: 1080, encoder: "libx264", pictureOnly: true }]
      .map(format => ({ ...format, ...beforeSectionColor, previousHeldEnd: true }));
    /** Two takes joined at 2 s by a one-second transition, and which of the previous renderer's files still stand: each section's preview, then its delivery picture. */
    const kept = (transition: NonNullable<MediaClip["transitionIn"]>, sections: number[], previous: string[], arriving: Partial<MediaClip> = {}) => {
      const timeline: Timeline = { version: "draft", parent: null, projectId: project.id, name: "Main", background: "#000000", markers: [],
        tracks: [{ id: "video", kind: "video", name: "video", muted: false, hidden: false, clips: [
          makeMediaClip("camera", 1, 3, 0, { id: "first" }), makeMediaClip("camera", 5, 7, 2, { id: "second", transitionIn: transition, ...arriving })] }] };
      return sections.slice(1).flatMap((end, i) => formats.map(format => segmentKey(project, timeline, { start: sections[i]!, end }, format))).map((key, i) => key === previous[i]);
    };
    const all = [true, true], none = [false, false];
    // A dip fades the first take down to 2 s and the second up from it. The sections that start partway down and partway
    // up moved their footage a tick early from there on. The section the dip starts in, and sections cut at the join, did not.
    const dip = { type: "dip", duration: 1, direction: "left" } as const;
    expect(kept(dip, [0, 1.75, 2.25, 4], ["f29048e7e1bd6e669e6c93720943ea4f9ae5e4787e83ebb6448835138ec6307f", "ca7bfe269b802ffc7f3eb507c9e59717e8d950add5df61aee0a0b1cc4ad3c4cc", "257b250c7127a06bd99ff054e259dcb078baa94516d95fb4e8b022e4b24cbaf0", "e9dfb77e31b67e40dce866c1f9e5f68baecb952f98872ebbf1050f9e510d1241", "54f3da1f40ca852785e33fc167a6c60ced2cd405c7b960da70eda4d8549ea337", "6fd7dd8c78d4da911d165d2efa2414cf8a5530a1cb48425ef17fd54adf4b45d5"])).toEqual([...all, ...none, ...none]);
    expect(kept(dip, [0, 2, 4], ["d509b11279aaadd5e309dc216182214a0515c48bcf4425d4186b4e496bd4c4ad", "0ac40419c6eb913b7c5d1442befd76481fefec328d9ccb5abbb5e7dec7190f68", "17e141ac75a8d220c7903f2c029a8f7f68e45eea443d58c6e2a7c9c1050acffe", "570e1966278701b54644730a77f9e6d1ca372fef0c487a4dd560c7564ef1f9f9"])).toEqual([...all, ...all]);
    // Every other transition is as it was, in a section that starts partway through it too.
    expect(kept({ type: "dissolve", duration: 1, direction: "left" }, [0, 1.75, 2.25, 4], ["d0aba8090ea4653a3830e7b862b21b433a07e27acc638857dc98c26bec26101c", "f0606f54a3688bb2944a57d174247008d95ff7c390dd5e399f44074b5c19c020", "85e04a460eb2f033a0e35e7ee42c1af0c190eb075f5e94064790691582d8367a", "49642683bf5da42cecf0d09d47d294d7def41e5377235c38660ba42d8381a5ba", "36e4bf255fb0b3b8e1c520494bed1eeb52b0843d2febfda8a1aa90495304af88", "dd868dcbf0c9a3ba7a0b1a550aaf66e13b2c4dc07cd61abab829556420e490e1"])).toEqual([...all, ...all, ...all]);
    expect(kept({ type: "zoom", duration: 1, direction: "in" }, [0, 1.75, 2.25, 4], ["12f68fd5ed6d829c68cdf0625219865e3f83d05216c0744716b3a42d7ec08ad8", "af2276b318230a3dc62c5e9a359eebd61c4afa6da6e6798d2819d1609bb36f3f", "0e9a305a8f4c9f585582d11bc164ecfd903ca13387febb8fc4f31fc0a2686714", "083d138215685c8e76b5ed4b723aa751e235880028d2c56906e039d559b063dd", "282a77fb79d622b29e903079f8534ab061be5b4641f07b9f3ee1ff7e21bf7a95", "d3981bda29d952b1300c2149c1bdc1fbc6ddae22919cd7adafd019216c8798ff"])).toEqual([...all, ...all, ...all]);
    // A luma matte pack took the place of the arriving picture's own transparency, and gave the clip after the join the wrong matte.
    const pack = (packMode: "luma" | "alpha" | "screen") => ({ type: "pack", duration: 1, direction: "left", packId: "txp_matte", packName: "Matte", packMode }) as const;
    expect(kept(pack("luma"), [0, 2, 4], ["3e3a22e3ad7d5e9e25ca07ecfcee0c045452db9fc907456e15b316c4e8cf0883", "af60b86f043121b51dc9e4db333bcc5921bdf1649e40c479f041285fca0d27c4", "6cd1c8a441ab46c4715a09cb038ed8ab1d8aae3255b57884f83690f8af407b5a", "1f78854e6b2e55afed753316eae542c42bde3a2373ab75dca5e5d7ce183a0f40"])).toEqual([...none, ...none]);
    expect(kept(pack("luma"), [0, 2, 4], ["f9897cc62b45e9da719837edbf4df8f439fd10ec977584105b1dd2bd82fc1b54", "a3dbf34c5d03febf6de41dfc9cff825aeaf0c28514e6051afd1cbb0f543b759f", "16299532318fc389d5636686e2da098b68e46f44431f307afc19f1e7b005b961", "85394aa885fecf6609009490996b07fe9b3c7e8b6c634adae4d942f0eefda530"], { opacity: 0.5 })).toEqual([...none, ...none]);
    // The packs laid over the join are as they were.
    expect(kept(pack("alpha"), [0, 2, 4], ["4de043e6c600094f1ebf52936ffc793210631b6f527cc412fe614d3878e39da2", "115730dd2e6d7254fa9696b024a6d2e750330667007e1d44b46171a82c37f169", "ba50a1253d969f2eb69aa3689f4c1cff4a72ef3bf7c314644058fdc2366df250", "1ecc965d4cf397d91a669eb95f26f0483d9c3137ee18e178181a8a52c8bf2b42"], { opacity: 0.5 })).toEqual([...all, ...all]);
    expect(kept(pack("screen"), [0, 2, 4], ["9f7018bff6438a19d10c54c6de21627165090b3e8b04519f9ba6b132f4fa5b3f", "f1258fae9d81b23c43a22bf8a5e16e77034e2417331c365ac0f95468252e7b4e", "7d606b6371189834a634060932b5c8088ccb2533fe89d5e56d6cf58bf6601f61", "4110b03895c8c0940cb9aa6e96180afb3438e02e031e0965b889ef8c82bc6856"], { opacity: 0.5 })).toEqual([...all, ...all]);
  });

  it("retires only the sections cached with a take that was moved on a clock that counts frames", () => {
    const project = createProject("ClockKeys", { width: 1920, height: 1080, fps: 30 });
    const footage = (id: string, file: string) => ({ id, name: id, kind: "video" as const, path: file, hash: id, hasAlpha: false, hasAudio: true, height: 1080, width: 1920, fps: 30 });
    project.media.push(footage("camera", "camera.mp4"), footage("screen", "screen.mkv"), footage("tape", "tape.avi"), footage("reel", "Reel 01.MXF"), footage("web", "clip.ogv"),
      { id: "photo", name: "photo", kind: "image", path: "photo.png", hash: "photo" });
    const preview = { ...beforeSectionColor, quality: "preview" as const, height: 540, encoder: "libx264" };
    const formats = [preview, { ...preview, allowProxy: true }, { ...beforeSectionColor, quality: "delivery" as const, height: 1080, encoder: "libx264", pictureOnly: true }];
    const all = [true, true, true], none = [false, false, false];
    // One take that runs through both sections, or two with the second starting 1 s into the first section.
    const one = [{ start: 1, end: 5 }], two = [{ start: 1, end: 2 }, { start: 5, end: 8 }];
    /** Which of the previous renderer's files still stand for the sections from 0 to 2 s and from 2 to 4 s: of each, a preview, a preview that may read small copies, and a delivery's picture. */
    const kept = (mediaId: string, ranges: { start: number; end: number }[], previous: string[], change: { clip?: Partial<MediaClip>; track?: Partial<Timeline["tracks"][number]> } = {}) => {
      const timeline = timelineFromKeepRanges(project.id, mediaId, ranges);
      Object.assign(timeline.tracks[0]!, change.track);
      timeline.tracks[0]!.clips.forEach(take => Object.assign(take, change.clip));
      return [{ start: 0, end: 2 }, { start: 2, end: 4 }].flatMap(range => formats.map(format => segmentKey(project, timeline, range, format))).map((key, i) => key === previous[i]);
    };
    // An MP4's and a Matroska file's clocks tick thousands of times a second: a take moved on one is where it was.
    expect(kept("camera", two, ["98fe0498bf11af496b60ee74168afeb81eeda01c6c39f737dee484c45b8bbf68", "4f59115781fdb2b85be43885a0650a01ab7d8eb864396b753d5738c2c92ef1c7", "c7c82056b6c434794517670b9b8786855ed641da8f7e86a5905a9afda7f5c725", "ac6b3598c1e39d7783f4dcb275066b80c15a756c488251c6e15b5d740e42427e", "37483fe31a5d5017b183e050f3acc159bb9202f9f660cf193bf13217da472556", "e37748163ddbb613aa1ac94360e1c41830f819104f7423f456bd97bd10c76ed7"])).toEqual([...all, ...all]);
    expect(kept("screen", two, ["0077c752701646cfc044778e837f522216382848b0d0ed6dbba8cdc23e2d2aae", "d1f652736cf5bae7bb8166de06cb5c5e274f842a94e554c6b5aa8f4750427b33", "fbb771623024e20f5d9daab64425cdcd96b2aa0cc498e08e2c99919ac53a0fff", "cb5524880ed1e7104a134d6d0ed865c283d4f62b24ab61e5e0faaf04de878108", "067bc2da27f5e9d8767a497e3181499ed0471cc5b987847c5f862a4d68d15db4", "09c68a1e412868a5e3360621ea991afeda0c8863d0f78b00b3ab2c48e4a7254a"])).toEqual([...all, ...all]);
    // An AVI's, an MXF's and an Ogg video's tick once a frame. The take that starts partway through its section was
    // moved there. In the next section it is read from where the section starts, and nothing moved it.
    expect(kept("tape", two, ["6129fa59a3821cd9cbd7f51ded64f9c68a95c1076726b272edf4fb4a5e631c27", "04e82599aa96c19f97c5cb38ef38cbebf7dc9440ebb9ce891a91c6aa26c01c8e", "061a1b643cf92f28fd421b31be8548b8affcd1a9d0bed949f27d1dba2b262ff8", "ee083db4f97d86d69e8fbcbbd58ad8c7b69a2631e57508906d8da85ed541adc8", "cb100d4016545f4bf4c70e76dfc586e0dc00abdf3566f474ba3a504743235d7d", "2f17280bae069547a3e29c5fde0cddacdc1a80527cbda43b2ac4198268b496b7"])).toEqual([...none, ...all]);
    expect(kept("reel", two, ["9287001e87b0ac4e99eb1949304edfec83bf221633caebeda312850639dec075", "cea393cb0de7b644d1fbcb2c098dc7b062102f052b5ee533753ae6111a7da0a5", "9fdd9d2e0936033378d555a434e7d1e67120672054433040df6f15254634de60", "1f6b8f846a2a82b75e5c4540c0eee5206f7143a469be0c7751b5192f61bf1fa4", "3479dfeca897475a45b3737ceb8cebc33e49fe657e5f62ba29703b349a5f78c3", "1f23bfe9933fb74be769665c972faeb6c0e117d03af3861e83a874c18d5ca35d"])).toEqual([...none, ...all]);
    expect(kept("web", two, ["d08adc06a097517b9848d46e06f324ce5ca4e046408ddc57e209d6c52925dc9a", "1dfddc7901a66719bcdbaa697b4f113f105320f219b531512729438a2a4d3f5a", "e7059c1ee0188aedd3ed5b5d50c40e2d81a06388eed8eafae0871f8f7d130eb7", "17a3ac8c56716c6a3e252e95f80d32cf02bc636fe4685dc7c3e819ddd94d2bde", "f8cd2c27c7f7fb59fa71e7be1a5e57a0ea33aa2266538862a6a6076c2d312619", "ade22645ebe01b080aed11e4e2ae59e7826638bf43cce5f43f2815b7da35ba3c"])).toEqual([...none, ...all]);
    expect(kept("tape", one, ["62456d3ba8b49483ffde1e61edb5b37252813fb88b31e1ca831244b931f71692", "ee8af832126998bf52b4086e0e0c118b774f9f413626bd5ebe3b35831c2a75f0", "b5491d3be1063162f7154f9c1296c6297c9c9835a1f9fcd8dfe4e86f8c5c4991", "e6f433fbb9dbfdd86b6491c233db0f015250eafbba98da11c489af3d3e9f8cc9", "f3335b0ce107023955deaca83330b571fbd926e2e536a87f96b44e6c81abe640", "dfccfdc3397f98413803cce12deba4a6fa3e15b3cd764b131f142b18f148763e"])).toEqual([...all, ...all]);
    // A take that keeps its own clock for a fade is moved in every section it runs on into.
    expect(kept("tape", one, ["68b3a9f0dbdbf40c0ab6691839c4abe828ee0277f3ad55e76efc2246bb0c03fd", "af0b900b997d8e47ebf7df4223cb6224367442c485aaa7abfdb4c0b143d46e2f", "298de20cab6c397cbe8b6a62f608e21f0b596cb5e398420ef28443ccd569cbc5", "33c40bf73f53e25961a7227e4caaf95e6ec9bc41bcf883eb8e945823dff172f3", "2e2789511fe962bbe2ff78b1a5ad10d1ee6d1311da6bd8e54779888eab42e46d", "973bfccaeafb39be84dc963e29d096046fe49baf8c1b35a37d1a8bf4b8b878ca"], { clip: { videoFadeOut: 0.5 } })).toEqual([...all, ...none]);
    // A frame held from such a file was moved by whole ticks already, and a take that is hidden or only heard draws nothing.
    expect(kept("tape", two, ["f47a110982630325ae8612219e67db5d7f6c9c137cf0b5990787e86e33561225", "4544e285cf5c838e3f13821aaa538a89fb6b6cec916ab96175379c1407e65a2b", "8e4ea74368d5970a22811584cba4a690a9beba334f7d4aabd014a6cfa3c31c7f", "dc462e21f347024828e728296cc657510042f684ddb21b8303aacb1f3b9231a7", "cbcb8851458ca674684c0c8a7e50ec7ecd92d044e39cccc15c7187872365b34e", "5a476358140d80d04f2562245feeacfd5d981cc6428bb418ac2a4d5adcffc596"], { clip: { freezeFrame: true } })).toEqual([...all, ...all]);
    expect(kept("tape", two, ["16237465b97641b0ffc062681f87854e892eef339e196091857c2f77ca9b5f70", "ec88218b39fa7a6b5af322523b32923a89d11dc5be65bbd14f78b31e905db9e5", "089ccc8bb61994800e83f6b2742c9df4ef0b30e330431e102ee26bdd71d4267a", "899a6a200543dffa8a9a7aa3ef395c9e0a8adb21c0e042744a1dd53d82d80e9b", "78ed6a770e8487403ef24814074cab920c46af86f183e50f713c60ac7551fcc4", "bc2b7de8654e899a9eec641b5fdb79437708fab1daee10c14f448ebce224ec8a"], { track: { hidden: true } })).toEqual([...all, ...all]);
    expect(kept("tape", two, ["7283ae3bc12bb38b6b42c44360a5c5fc048c2a5ab2e371e09f885e2344ddbfba", "5676e4edb821d3855c78362147671315b8483a4fb2b499339604f428db2ccba9", "489bcc02d6f641169e0e2fe8c215a9be26143146b5d4baad1dc0bd118cd03df6", "af071c2efd2cb41fce9e5c931d2b6a9eacb8ab294bb53b2deb2901326939d1a9", "2f429b5923dcdebc92816177f230d687b07b226ab40111910dcdcc7097ca54af", "192d798b4919963357c61d6416a30af06462c63a40638df5f07764c504c54426"], { track: { kind: "audio" } })).toEqual([...all, ...all]);
    // A take that zooms is put on the project's frames before it is moved, whatever its file: it keeps its own clock,
    // so it is moved wherever it doesn't start with its section. A speed-ramped take is too, where it starts partway through.
    const zoom = { keyframes: [{ time: 0, transform: { scale: 1 }, ease: "linear" as const }, { time: 3, transform: { scale: 1.2 }, ease: "linear" as const }] };
    // Since 2026-12-05 a zooming take may read a preview copy, so the preview that may read one counts the copy's clock.
    expect(kept("camera", one, ["8c9d2c0756c3be05e1137b37f2de12a27e98a2fd94587ead19a1dbbc72911846", "fc8029fb0313db341431d6cbb0f075c6031364736b407cf8ef04f882afc5baae", "7ba66f2b20b1a66425569ade3357971fd0cc4b2fe7acfb5e4a3eb9049873f13d", "e4af1ad865418e634964abb0bdb68625b97e7cd98d7c65c6acc389768019dff2", "fb5695d12f34b7bcb2c76d42897df9910e900742a5dc2058a34a192abcdab795", "9982337724c096f5fc8100bc924d7e147d93ffa10f05aa3a16c343da4fc211be"], { clip: zoom })).toEqual([true, false, true, ...none]);
    expect(kept("camera", two, ["b9d127c7a4714296cbb7d1434cb9b14005dcaafd4c1609c6c37ec262a033021a", "52d4b6137c38a4526420e048526a2bd9f4be053fc80971e422bb92c985c60890", "65c6d06fc5009fc36a70df312278f82fa2b0e9279b06f76adb996a1e6d938328", "2ed4bba10ba0c7d60b5ff3fa05e828602e898bbcee663a2df6d43b9b16a269b7", "8243f52859945b3c1de3d532933d067a60c7fb03e1600c5880976157c1012729", "15212f97d3b548a90b5df721d00abae43f3542485a75a4e38d96b3cd8877b7b2"], { clip: zoom })).toEqual([...none, ...none]);
    const ramp = { speedKeyframes: [{ time: 0, speed: 1, ease: "linear" as const }, { time: 2, speed: 1, ease: "linear" as const }] };
    expect(kept("camera", two, ["f538cfd5b64a18d018b07e6c2dc6c0e872123ef3982192f03682407484809bb6", "ba389a5d377080ac0dcdd6dcb21756e0073b093468511b2ecc4a0d4d5c799b2b", "2332f8b42256a70c320835f0c434c7dec207a8666dc73b811aad6d92f6eb1b4a", "a614aa3ce0dc0e3d2516d1524d01f7c4ff91513807ad0b59af5febde7f7f9a83", "75dae511a34616331a7848bab7af4b76b420961ab63f6ee6c4148efcf9a7fe5a", "197b6f7ffa82b177ade7d0b966f0920dfea533fba53b77c3ffbc9131132b33c9"], { clip: ramp })).toEqual([...none, ...all]);
    // A photo that zooms was moved by whole ticks already.
    expect(kept("photo", two, ["f3826fd88b74117949c29b54b0f754ceb85b5b1950c7b3259f56733e1384fb76", "ab029b3ea8517b2651e37e993683e3bfa25c204fa2ad88c2c1efc2821ce7130b", "e2958a011568237b52d2756af1a9ce6aa7421ae89ccb189859859be7fbfc62c6", "232f0ad243d629e9bb3eef07ad07667b330e702ddefe66ca0700fb43cb315388", "045c5c145372e36ca4aaf1381b6e24152550d94e6632af39877b6127b03bb944", "4eeeaf925326500d9217d10e2db109bf60042bcc59d9e6944ddb873beff9b8ce"], { clip: zoom })).toEqual([...all, ...all]);
  });

  it("distinguishes the same source second played through opposite parts of a speed ramp", () => {
    const { project, timeline } = fixture();
    project.media[0]!.hash = "test-fingerprint";
    timeline.tracks = [timeline.tracks[0]!];
    const key = (local: number, picture: boolean) => {
      timeline.tracks[0]!.hidden = !picture;
      timeline.tracks[0]!.clips = [makeMediaClip("m1", 1 - local, 5, 0, {
        speedKeyframes: [
          { time: 0, speed: 0.5, ease: "linear" }, { time: 1, speed: 1.5, ease: "linear" },
          { time: 2, speed: 0.5, ease: "linear" },
        ],
      })];
      return segmentKey(project, picture ? pictureTimeline(project, timeline) : timeline, { start: local, end: local + 1 },
        { quality: "delivery", pictureOnly: picture });
    };
    // Both sections read 1..2 s. One accelerates through those frames and the other slows down.
    expect(key(0, true)).not.toBe(key(1, true));
    expect(key(0, false)).not.toBe(key(1, false));
  });

  it("keeps equivalent segment keys after frame-aligned ripples at 29.97 fps", () => {
    const { project } = fixture();
    const fps = 30000 / 1001;
    project.settings.fps = fps;
    project.media[0]!.hash = "test-fingerprint";
    const keep = Array.from({ length: 30 }, (_, i) => ({ start: i * 310 / fps, end: (i * 310 + 240) / fps }));
    const before = timelineFromKeepRanges(project.id, "m1", keep);
    const after = structuredClone(before);
    after.tracks[0]!.clips.shift();
    for (const clip of after.tracks[0]!.clips) clip.timelineIn -= 240 / fps;
    const keys = (tl: Timeline) => planSegments(project, tl).map(range => segmentKey(project, tl, range, "preview"));
    expect(keys(after)).toEqual(keys(before).slice(1));
  });

  it("draws again only the sections around a cut in footage that is counted on its own clock, whatever is done to it", () => {
    const exact = 30000 / 1001, clock = { startPts: 0, videoStart: 0 };
    const looks: Record<string, Partial<MediaClip>> = { plain: {}, "sped up": { speed: 2 }, zoomed: { transform: { scale: 1.2 } } as Partial<MediaClip>, faded: { videoFadeIn: 0.5, videoFadeOut: 0.5 },
      "with a LUT": { effects: [{ type: "lut", enabled: true, params: { file: "look.cube" } }] } };
    const luts: ReturnType<typeof lutFileStamps> = [["look.cube", ["/looks/look.cube", 100, 1, 1]]];
    const again: Record<string, number> = {};
    for (const [fps, rate] of [[exact, exact], [30, exact], [exact, 30]] as const) for (const saved of [false, true]) for (const [look, change] of Object.entries(looks)) {
      const { project } = fixture(), speed = change.speed ?? 1;
      project.settings.fps = fps;
      Object.assign(project.media[0]!, { hash: "footage", fps: rate, duration: 600, previewClock: saved ? { frameRate: String(rate), ...clock } : undefined });
      // Shots of many lengths on whole frames, one after the other.
      let from = 0, at = 0;
      const clips = Array.from({ length: 24 }, (_, i) => {
        const length = 97 + i * 37 % 160, clip = makeMediaClip("m1", from / fps, (from + length * speed) / fps, at / fps, { id: `c${i}`, ...change });
        from += length * speed + 14 + 2 * i;
        at += length;
        return clip;
      });
      const before = applyOps(timelineFromKeepRanges(project.id, "m1", []), clips.map(clip => ({ op: "addClip" as const, trackId: "v1", clip })));
      const names = (tl: Timeline) => planPlaybackSegments(project, tl).map(range => segmentKey(project, tl, range, { quality: "preview", pictureOnly: true, luts }));
      const cached = new Set(names(before));
      again[`${look}, ${rate.toFixed(2)} in ${fps.toFixed(2)}${saved ? ", with a clock on record" : ""}`] =
        names(applyOps(before, [{ op: "rippleDelete", start: 40 / fps, end: 52 / fps }])).filter(name => !cached.has(name)).length;
    }
    // The section with the cut, and at most the next where the first shot ends.
    expect(Object.entries(again).filter(([, sections]) => sections > 2)).toEqual([]);
  });

  it.each([["at the rate that its camera's recordings share", 1 - 2e-7], ["made for another of its camera's recordings", 1 - 3.5e-6]] as const)(
    "draws again only the sections around a cut in one long take, in a project %s", (_project, off) => {
      // Each recording averages a hair more or less than the rate its pictures come at.
      const { project } = fixture(), fps = 30000 / 1001, again: Record<string, number> = {};
      project.settings.fps = fps;
      Object.assign(project.media[0]!, { hash: "footage", fps: fps * off, duration: 1200, hasAlpha: false });
      for (const [look, change] of Object.entries({ "as it is": {}, "sped up": { speed: 2 }, reframed: { transform: { scale: 1.2 } } } as Record<string, Partial<MediaClip>>)) {
        const take = makeMediaClip("m1", 9000 / fps, (9000 + 3000 * (change.speed ?? 1)) / fps, 0, { id: "take", ...change });
        const before = applyOps(timelineFromKeepRanges(project.id, "m1", []), [{ op: "addClip", trackId: "v1", clip: take }]);
        const names = (tl: Timeline) => planPlaybackSegments(project, tl).map(range => segmentKey(project, tl, range, { quality: "preview", pictureOnly: true }));
        const cached = new Set(names(before));
        again[look] = names(applyOps(before, [{ op: "rippleDelete", start: 200 / fps, end: 212 / fps }])).filter(name => !cached.has(name)).length;
      }
      expect(Object.entries(again).filter(([, sections]) => sections > 2)).toEqual([]);
    });

  const push: MediaClip["keyframes"] = [{ time: 0, transform: { scale: 1 }, ease: "linear" }, { time: 2, transform: { scale: 1.3 }, ease: "linear" }];
  it.each([
    // An odd number of pictures at double speed ends half way into a frame.
    ["a sped-up take that ends half way into a frame", { speed: 2 }, 85.5, 260, 340],
    ["a moving take that a dissolve carries on", { keyframes: push }, 86, 260, 340],
    ["a moving take that starts with its section", { keyframes: push }, 86, 200, 260],
    ["a take whose fade starts a frame after its section", { videoFadeOut: 0.8 }, 124, 210, 299],
  ] as const)("keeps the drawn sections of %s after a cut before it, by however many frames", (_what, change, length, start, end) => {
    const again: string[] = [];
    for (const fps of [30, 25, 30000 / 1001]) {
      const { project } = fixture(), at = (frame: number) => frame / fps, speed = "speed" in change ? change.speed : 1;
      project.settings.fps = fps;
      Object.assign(project.media[0]!, { hash: "footage", fps, duration: 600 });
      const clips = [makeMediaClip("m1", at(20), at(220), 0, { id: "talk" }),
        makeMediaClip("m1", at(300), at(300 + length * speed), at(200), { id: "take", ...change } as Partial<MediaClip>),
        makeMediaClip("m1", at(700), at(800), at(Math.ceil(200 + length)), { id: "after", ...("speed" in change ? {} : { transitionIn: { type: "dissolve", duration: 0.5, direction: "left" } }) } as Partial<MediaClip>)];
      const before = applyOps(timelineFromKeepRanges(project.id, "m1", []), clips.map(clip => ({ op: "addClip" as const, trackId: "v1", clip })));
      const name = (tl: Timeline, by = 0) => segmentKey(project, tl, { start: at(start - by), end: at(end - by) }, { quality: "preview", pictureOnly: true });
      for (let by = 1; by <= 60; by++) if (name(applyOps(before, [{ op: "rippleDelete", start: at(40), end: at(40 + by) }]), by) !== name(before)) again.push(`${by} at ${fps.toFixed(2)}`);
    }
    expect(again).toEqual([]);
  });

  it("re-renders only the playback pictures around a whole-frame cut, wherever the edit's earlier joins fall", () => {
    const { project } = fixture();
    const fps = 30000 / 1001;
    project.settings.fps = fps;
    project.media[0]!.hash = "test-fingerprint";
    project.media[0]!.duration = 600;
    // Earlier cuts left joins between frames, as most of a real pass's do.
    const keep = [{ start: 0, end: 61.237 }, { start: 63.5, end: 250.111 }, { start: 251, end: 600 }];
    const before = timelineFromKeepRanges(project.id, "m1", keep);
    // Playback caches pictures independently. A 12-frame ripple here shifts sound by
    // 19,219.2 samples, so some later windows need a different first or last sample.
    const keyed = (tl: Timeline) => planPlaybackSegments(project, tl).map(range => ({
      range, key: segmentKey(project, tl, range, { quality: "preview", pictureOnly: true }),
    }));
    const cached = new Set(keyed(before).map(s => s.key));
    const rerendered = (start: number, end: number) => keyed(applyOps(before, [{ op: "rippleDelete", start: start / fps, end: end / fps }]))
      .filter(s => !cached.has(s.key)).reduce((n, s) => n + s.range.end - s.range.start, 0);
    for (const [start, end] of [[300, 345], [3000, 3012], [9000, 9090]]) expect(rerendered(start, end)).toBeLessThan(10);
  });

  it("keys preview pictures by project caption style only where captions show, preserving job identity checks", () => {
    const { project, timeline } = fixture();
    const range = { start: 1, end: 2 };
    const changed = { ...timeline, captionStyle: { color: "#00ff00" } };
    const changesKey = (format: Parameters<typeof segmentKey>[3]) =>
      segmentKey(project, timeline, range, format) !== segmentKey(project, changed, range, format);
    const captions = timeline.tracks[2]!;
    for (const captionRenderer of ["drawtext", "chrome"] as const) {
      const picture = { quality: "preview" as const, pictureOnly: true, captionRenderer };
      captions.hidden = false;
      expect(changesKey(picture)).toBe(true);
      captions.hidden = true;
      expect(changesKey(picture)).toBe(false);
    }
    expect(changesKey("preview")).toBe(true);
    expect(changesKey({ quality: "preview", previousMix: 5 })).toBe(true);
  });

  it("reuses shifted sound only when the same source samples fall in the window", () => {
    const { project, timeline } = fixture();
    project.media[0]!.hash = "stable-recording";
    const rate = project.settings.sampleRate;
    timeline.tracks = [timeline.tracks[0]!];
    const key = (shift: number, pictureOnly = false) => {
      const offset = shift / rate;
      timeline.tracks[0]!.clips = [makeMediaClip("m1", 0, 4, offset + 0.49 / rate)];
      const start = 1 + offset + 0.51 / rate;
      return segmentKey(project, timeline, { start, end: start + 1 }, { quality: "preview", pictureOnly });
    };
    expect(key(0)).toBe(key(48000));
    expect(key(0)).not.toBe(key(0.2));
    expect(key(0, true)).toBe(key(0.2, true));
  });

  it("reuses unaffected segments after a trim and a ripple, including the decoded picture and sound", async () => {
    const { project, timeline } = fixture();
    project.media[0]!.hash = await hashFile(src);
    timeline.tracks = [timeline.tracks[0]!];
    const track = timeline.tracks[0]!;
    const clip = makeMediaClip("m1", 1, 7, 0, { audioFadeOut: 0.4, videoFadeOut: 0.4 });
    track.clips = [clip];
    const cache = path.join(dir, "local-segment-keys");
    const out = path.join(dir, "trimmed.mp4");
    // Lossless H.264 lets us compare the exact pictures across independent encodes.
    const opts = { mediaRoot: dir, height: 90, segmentSeconds: 2, extraArgs: ["-crf", "0"] };
    await renderFullCached(project, timeline, cache, out, opts);
    clip.sourceOut -= 0.2;
    const onCachedRanges = vi.fn();
    const trimmed = await renderFullCached(project, timeline, cache, out, { ...opts, onCachedRanges });
    expect(trimmed.segments.map(s => s.cached)).toEqual([true, true, false]);
    expect(onCachedRanges.mock.calls.map(([ranges]) => ranges)).toEqual([
      [{ start: 0, end: 4 }], [{ start: 0, end: trimmed.duration }],
    ]);

    track.clips = [0, 1, 2].map(i => makeMediaClip("m1", 3*i, 3*i + 2, 2*i));
    await renderFullCached(project, timeline, cache, out, opts);
    track.clips.shift();
    track.clips.forEach(c => { c.timelineIn -= 2; });
    const ripple = await renderFullCached(project, timeline, cache, out, opts);
    expect(ripple.segments.map(s => s.cached)).toEqual([true, true]);
    const clean = path.join(dir, "fresh-ripple.mp4");
    await renderFullCached(project, timeline, path.join(dir, "fresh-ripple"), clean, opts);
    expect(await decoded(out)).toEqual(await decoded(clean));
    // Removing the head of one continuous clip also changes its sourceIn and
    // clip-local clock. An ordinary kept source window should still match.
    track.clips = [makeMediaClip("m1", 0, 8, 0)];
    const kept = segmentKey(project, timeline, { start: 4, end: 6 }, "preview");
    track.clips = [makeMediaClip("m1", 4, 8, 0)];
    const key = () => segmentKey(project, timeline, { start: 0, end: 2 }, "preview");
    expect(key()).toBe(kept);
    const beforeFade = key();
    const first = track.clips[0]!;
    if (first.kind !== "media") throw new Error("expected media");
    first.audioFadeOut = 1;
    expect(key()).not.toBe(beforeFade);
  });

  it("ends a fade-out in silence on the background when a cut leaves its clip shorter than the fade", async () => {
    const { project, timeline } = fixture();
    timeline.background = "#000000";
    timeline.tracks = [timeline.tracks[0]!];
    timeline.tracks[0]!.clips = [makeMediaClip("m1", 0, 10, 0, { audioFadeOut: 4, videoFadeOut: 4 })];
    // The last second is left of the clip that fades, so it opens a quarter of the way up and still ends at nothing.
    const cut = applyOps(timeline, [{ op: "rippleDelete", start: 7.5, end: 9 }]);
    const whole = path.join(dir, "short-fade.mp4"), section = path.join(dir, "short-fade-section.mp4");
    await renderFullCached(project, cut, path.join(dir, "short-fade-cache"), whole, { mediaRoot: dir, quality: "delivery", hwaccel: "none" });
    await renderRange(project, cut, { start: 8, end: 8.5 }, section, { mediaRoot: dir, hwaccel: "none" });
    for (const file of [whole, section]) {
      const { stdout: pcm } = await runCapture(resolveFfmpeg(), ["-v", "error", "-i", file, "-map", "0:a:0", "-ac", "1", "-ar", "48000", "-f", "f32le", "-"]);
      const sound = new Float32Array(pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.byteLength));
      const end = file === whole ? 8.5 : 0.5;
      const loudest = (from: number, to: number) => sound.subarray(Math.round(from * 48000), Math.round(to * 48000)).reduce((peak, s) => Math.max(peak, Math.abs(s)), 0);
      expect(loudest(end - 0.45, end - 0.4)).toBeGreaterThan(0.01);
      expect(loudest(end - 0.03, end - 0.01)).toBeLessThan(0.002);
      const { stdout: levels } = await runCapture(resolveFfmpeg(), ["-v", "error", "-i", file, "-vf", "format=yuv420p,signalstats,metadata=print:key=lavfi.signalstats.YAVG:file=-", "-an", "-f", "null", "-"]);
      const light = [...levels.toString().matchAll(/YAVG=([\d.]+)/g)].map(match => Number(match[1]));
      // Black is 16 here, and the footage about 122.
      expect(light.at(-14)).toBeGreaterThan(24);
      expect(light.at(-1)).toBeLessThan(18);
    }
  });

  it("reuses cached segments on the second full render", async () => {
    const { project, timeline } = fixture();
    const cacheDir = path.join(dir, "cache");
    // 5 s timeline, 2 s segments: [0,2] cut at the clip boundary at 2, then the
    // remaining 3 s is one segment because the tail after 4 would be too short.
    const plan = planSegments(project, timeline, 2);
    expect(plan).toEqual([
      { start: 0, end: 2 },
      { start: 2, end: 5 },
    ]);

    const key1 = segmentKey(project, timeline, plan[0]!, "preview");
    const key2 = segmentKey(project, timeline, plan[1]!, "preview");
    expect(key1).not.toBe(key2);
    expect(segmentKey(project, timeline, plan[0]!, "delivery")).not.toBe(key1);

    const out1 = path.join(dir, "full1.mp4");
    const first = await renderFullCached(project, timeline, cacheDir, out1, { mediaRoot: dir, height: 180, segmentSeconds: 2 });
    expect(first.rendered).toBe(2);
    expect(first.reused).toBe(0);
    const media = new Map(project.media.map(asset => [asset.id, asset])), picture = planTransitions(pictureTimeline(project, timeline), media, project.settings.fps);
    for (const segment of first.segments) {
      // With the captions' font, which is named where this computer doesn't have it.
      expect(segment.key).toBe(segmentInfo(project, picture.timeline, segment.range, cacheDir,
        { quality: "preview", height: 180, encoder: nativePictureKey(first.encoder, {}), pictureOnly: true }, dir, media, picture).key);
    }

    const before = spawnStats.ffmpeg;
    const out2 = path.join(dir, "full2.mp4");
    const second = await renderFullCached(project, timeline, cacheDir, out2, { mediaRoot: dir, height: 180, segmentSeconds: 2 });
    expect(second.rendered).toBe(0);
    expect(second.reused).toBe(2);
    // The kept sections are joined without starting FFmpeg.
    expect(spawnStats.ffmpeg - before).toBe(0);

    const p = await probeOut(out2);
    expect(Math.abs(p.duration - 5)).toBeLessThan(0.1);
    expect(p.width).toBe(320);
    expect(p.hasAudio).toBe(true);
    // Every presented frame must sit on the editor's grid, including after
    // the second section begins. AAC priming precedes picture time zero.
    const { stdout } = await runCapture(resolveFfprobe(), ["-v", "error", "-show_packets",
      "-show_entries", "packet=stream_index,pts_time:packet_side_data=skip_samples", "-of", "json", out2]);
    const { packets } = JSON.parse(stdout.toString()) as { packets: { stream_index: number; pts_time: string; side_data_list?: { skip_samples: number }[] }[] };
    const pictures = packets.filter(packet => packet.stream_index === 0).map(packet => Number(packet.pts_time)).sort((a, b) => a - b);
    expect(pictures).toHaveLength(5 * project.settings.fps);
    expect(pictures.every((pts, i) => Math.abs(pts - i / project.settings.fps) < 1e-6)).toBe(true);
    expect(packets.find(packet => packet.stream_index === 1)?.side_data_list?.[0]?.skip_samples).toBe(1024);

    // A volume change keeps every picture. A visual change to the same clip (3..5) replaces only its section.
    const edited = structuredClone(timeline);
    (edited.tracks[0]!.clips[1]! as { volume: number }).volume = 0.3;
    const out3 = path.join(dir, "full3.mp4");
    const third = await renderFullCached(project, edited, cacheDir, out3, { mediaRoot: dir, height: 180, segmentSeconds: 2 });
    expect([third.reused, third.rendered]).toEqual([2, 0]);
    const clip = edited.tracks[0]!.clips[1]! as MediaClip;
    clip.opacity = 0.5;
    const fourth = await renderFullCached(project, edited, cacheDir, out3, { mediaRoot: dir, height: 180, segmentSeconds: 2 });
    expect(fourth.segments.map(s => s.cached)).toEqual([true, false]);
  });

  it("keeps the original movie's sound after exporting the same source as a still", async () => {
    const { project } = fixture();
    const movie = project.media[0]!;
    movie.hash = await hashFile(src);
    project.media.push({ ...movie, id: "freeze", kind: "image" });
    const cache = path.join(dir, "still-and-movie-cache");
    const output = path.join(dir, "still-and-movie.mp4");
    const exportAudio = async (mediaId: string) => {
      const timeline = timelineFromKeepRanges(project.id, mediaId, [{ start: 0, end: 0.5 }]);
      await renderFullCached(project, timeline, cache, output, { quality: "delivery", mediaRoot: dir });
      const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", "-i", output, "-map", "0:a",
        "-ac", "1", "-f", "s16le", "-"]);
      let peak = 0;
      for (let i = 0; i < stdout.length; i += 2) peak = Math.max(peak, Math.abs(stdout.readInt16LE(i)));
      return peak;
    };
    expect(await exportAudio("freeze")).toBe(0);
    expect(await exportAudio(movie.id)).toBeGreaterThan(500);
  });

  it("reuses video-only delivery segments after a sound edit and preserves the new mix", async () => {
    const { project, timeline } = fixture();
    project.media[0]!.hash = await hashFile(src);
    const camera = makeMediaClip("m1", 0, 6, 0);
    timeline.tracks = [{ ...timeline.tracks[0]!, clips: [camera] }];
    const cache = path.join(dir, "delivery-picture-cache");
    const options = { quality: "delivery" as const, segmentSeconds: 2, mediaRoot: dir };
    const output = path.join(dir, "delivery-picture.mp4");
    const streamHash = async (stream: string) => (await runCapture(resolveFfmpeg(), [
      "-v", "error", "-i", output, "-map", "0:" + stream, "-c", "copy", "-f", "streamhash", "-hash", "sha256", "-",
    ])).stdout.toString();
    const before = await renderFullCached(project, timeline, cache, output, options);
    expect((await probeMedia(before.segments[0]!.file)).hasAudio).toBe(false);
    // Only the delivered movie needs a front-loaded index. Private segments go straight to the final remux.
    for (const file of [before.segments[0]!.file, output]) {
      const bytes = await fs.readFile(file);
      const atoms: string[] = [];
      for (let i = 0; i < bytes.length; i += bytes.readUInt32BE(i)) {
        expect(bytes.readUInt32BE(i)).toBeGreaterThanOrEqual(8);
        atoms.push(bytes.toString("ascii", i + 4, i + 8));
      }
      expect(atoms).toEqual(expect.arrayContaining(["moov", "mdat"]));
      expect(atoms.indexOf("moov") < atoms.indexOf("mdat")).toBe(file === output);
    }
    const picture = await streamHash("v"), sound = await streamHash("a");
    camera.volume = 0.3;
    camera.audioFadeIn = 0.2;
    camera.effects.push({ type: "limiter", params: {}, enabled: true });
    timeline.tracks.push({ ...timeline.tracks[0]!, id: "mic", kind: "audio", clips: [makeMediaClip("m1", 1, 3, 1.5)] });
    const changed = await renderFullCached(project, timeline, cache, output, options);
    expect(changed.rendered).toBe(0);
    expect(changed.segments.map(s => s.key)).toEqual(before.segments.map(s => s.key));
    expect(await streamHash("v")).toBe(picture);
    expect(await streamHash("a")).not.toBe(sound);
    camera.opacity = 0.5;
    expect((await renderFullCached(project, timeline, cache, output, options)).reused).toBe(0);
    expect(await streamHash("v")).not.toBe(picture);
  });
  it("keeps a longer audio-only cut aligned at a fractional frame rate across lossless mix segments", async () => {
    const { project, timeline } = fixture();
    const fps = 30000 / 1001;
    project.settings.fps = fps;
    project.media[0]!.hash = await hashFile(src);
    const audio = { ...timeline.tracks[0]!, kind: "audio" as const };
    audio.clips = Array.from({ length: 20 }, (_, i) => makeMediaClip("m1", 0, 0.5, i));
    timeline.tracks = [audio];
    const output = path.join(dir, "audio-only-delivery.mp4");
    const cache = path.join(dir, "audio-only-delivery-cache");
    const render = await renderFullCached(project, timeline, cache, output, { mediaRoot: dir, quality: "delivery" });
    const streams = JSON.parse((await runCapture(resolveFfprobe(), ["-v", "error", "-of", "json", "-show_entries",
      "stream=codec_type,start_time,duration_ts,time_base", output])).stdout.toString()).streams;
    expect(streams.find((stream: { codec_type: string }) => stream.codec_type === "audio")).toMatchObject({
      start_time: "0.000000", time_base: "1/48000", duration_ts: Math.round(render.duration * 48000),
    });
    const mixes = (await fs.readdir(cache)).filter(file => file.startsWith("mix-"));
    expect(mixes).toHaveLength(2);
    const audioHash = async () => (await runCapture(resolveFfmpeg(), ["-v", "error", "-i", output,
      "-map", "0:a", "-c", "copy", "-f", "hash", "-"])).stdout.toString();
    const expected = await audioHash();
    // The delivered AAC is complete even if the intermediate lossless sections were cleaned up.
    await Promise.all(mixes.map(file => fs.rm(path.join(cache, file))));
    await renderFullCached(project, timeline, cache, output, { mediaRoot: dir, quality: "delivery" });
    expect((await fs.readdir(cache)).filter(file => file.startsWith("mix-"))).toEqual([]);
    expect(await audioHash()).toBe(expected);
  });
});

it("expands quiet dialogue downward while leaving a loud passage at unity", async () => {
  const filters = effectFilters([{ type: "expander", enabled: true, params: { thresholdDb: -30, rangeDb: -12, ratio: 3 } }],
    "audio", { mediaRoot: dir, warn: message => { throw new Error(message); } });
  const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i",
    "aevalsrc='if(lt(t,1),0.001,0.5)':s=48000:d=2", "-af", filters.join(","), "-f", "f32le", "-"]);
  expect(stdout.readFloatLE(24000 * 4)).toBeCloseTo(0.001 * 10 ** (-12 / 20), 5);
  expect(stdout.readFloatLE(72000 * 4)).toBeCloseTo(0.5, 4);
});

it("assembles a cut's preview window from cached playback sections and encodes only the sections a cut changed", async () => {
  const project = createProject("Windows", { width: 320, height: 180, fps: 30, aspect: "custom" });
  // A source with its content hash, as an imported recording has: its sections are keyed by footage, not placement.
  project.media.push({ id: "m1", kind: "video", name: "src.mp4", path: "src.mp4", hash: "window-source", duration: 10, fps: 30, width: 320, height: 180, hasAudio: true });
  const before = timelineFromKeepRanges(project.id, "m1", [{ start: 0, end: 10 }, { start: 0, end: 10 }]);
  // One second out of the second take, 15–16 s into the video.
  const after = timelineFromKeepRanges(project.id, "m1", [{ start: 0, end: 10 }, { start: 0, end: 5 }, { start: 6, end: 10 }]);
  const cache = path.join(dir, "window-cache");
  const opts = { mediaRoot: dir, quality: "preview" as const, height: 180 };
  const window = (timeline: Timeline, start: number, end: number) => spanningSections(planPlaybackSegments(project, timeline), { start, end })!;
  const render = (timeline: Timeline, range: { start: number; end: number }, name: string) =>
    renderFullCached(project, timeline, cache, path.join(dir, name), { ...opts, exportRange: range });

  const first = window(before, 5, 9);
  expect(first).toEqual({ start: 4, end: 14 });
  const played = await render(before, first, "window-1.mp4");
  expect([played.rendered, played.reused]).toEqual([2, 0]);
  // The next window shares a section with the one before it.
  const next = await render(before, window(before, 9, 16), "window-2.mp4");
  expect([next.rendered, next.reused]).toEqual([1, 1]);
  // After the cut, the section before the join covers the same footage and is copied. Only the join's is encoded.
  const join = window(after, 12, 16);
  expect(join).toEqual({ start: 8, end: 19 });
  const cut = await render(after, join, "window-3.mp4");
  expect([cut.rendered, cut.reused]).toEqual([1, 1]);
  const file = path.join(dir, "window-3.mp4");
  const frames = Number((await runCapture(resolveFfprobe(), ["-v", "error", "-count_frames", "-select_streams", "v:0",
    "-show_entries", "stream=nb_read_frames", "-of", "csv=p=0", file])).stdout.toString().trim());
  expect(frames).toBe(11 * 30);
  // Continuous program audio keeps the window's sound sample-aligned across copied and newly encoded sections,
  // with no per-section AAC priming or padding piling up at interior joins.
  const audio = JSON.parse((await runCapture(resolveFfprobe(), ["-v", "error", "-select_streams", "a:0", "-show_entries", "stream=duration,nb_frames",
    "-of", "json", file])).stdout.toString()).streams[0] as { duration: string; nb_frames: string };
  expect(Number(audio.duration)).toBeCloseTo(11, 2);
  const sound = await runCapture(resolveFfmpeg(), ["-v", "error", "-i", file, "-vn", "-ac", "1", "-ar", "48000", "-f", "s16le", "-"]);
  expect(Math.abs(sound.stdout.length / 2 - 11 * 48000)).toBeLessThanOrEqual(1024);
  expect(sound.stdout.length / 2).toBeLessThanOrEqual(Number(audio.nb_frames) * 1024);
});

it("assembles a multi-cut preview with continuous audio and no seam pops or cumulative drift", async () => {
  const toneSrc = path.join(dir, "steady-tone-preview.mp4");
  await runCapture(resolveFfmpeg(), [
    "-hide_banner", "-nostdin", "-loglevel", "error", "-y",
    "-f", "lavfi", "-i", "testsrc2=s=320x180:r=30:d=35",
    "-f", "lavfi", "-i", "aevalsrc=0.4*sin(2*PI*220*t)+0.3*sin(2*PI*660*t):s=48000:c=stereo:d=35",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-b:a", "128k", toneSrc,
  ]);
  const project = createProject("Multi-cut preview", { width: 320, height: 180, fps: 30, aspect: "custom", sampleRate: 48000, audioChannels: 2 });
  project.media.push({
    id: "m1", kind: "video", name: "steady-tone-preview.mp4", path: path.basename(toneSrc),
    hash: "steady-tone-preview", duration: 35, fps: 30, width: 320, height: 180, hasAudio: true,
  });
  // 18 cut clips (> 16 so program audio exercises lossless multi-section mixing, and > 32 s of source
  // so default planPlaybackSegments produces 8+ sections) separated by 0.2 s skips (exact integer
  // cycles of both 220 Hz and 660 Hz, so valid cuts stay phase-continuous).
  const frameCounts = [45, 52, 48, 56, 46, 51, 45, 52, 48, 56, 46, 51, 45, 52, 48, 56, 46, 51];
  let sourceCursor = 0;
  let totalDuration = 0;
  const keepRanges = frameCounts.map(frames => {
    const duration = frames / 30;
    const range = { start: sourceCursor, end: sourceCursor + duration };
    sourceCursor += duration + 0.2;
    totalDuration += duration;
    return range;
  });
  const timeline = timelineFromKeepRanges(project.id, "m1", keepRanges);
  const cache = path.join(dir, "multi-cut-preview-cache");
  const output = path.join(dir, "multi-cut-preview.mp4");
  const result = await renderFullCached(project, timeline, cache, output, {
    mediaRoot: dir, quality: "preview", height: 180, hwaccel: "none",
  });
  expect(result.segments.length).toBeGreaterThanOrEqual(8);

  // Every audio packet must retain full AAC frame duration (no 1-tick Non-monotonic DTS collisions).
  const { stdout: pktJson } = await runCapture(resolveFfprobe(), [
    "-v", "error", "-select_streams", "a:0", "-show_entries", "packet=pts_time,duration_time", "-of", "json", output,
  ]);
  const { packets } = JSON.parse(pktJson.toString()) as { packets: { pts_time: string; duration_time: string }[] };
  expect(packets.length).toBeGreaterThan(100);
  for (let i = 0; i < packets.length - 1; i++) {
    expect(Number(packets[i]!.duration_time)).toBeGreaterThan(0.02);
    expect(Number(packets[i + 1]!.pts_time)).toBeGreaterThan(Number(packets[i]!.pts_time));
  }

  // Decoded PCM must match the video duration within a single AAC frame (no +30 ms/segment excess drift)
  // and stay free of sharp click/pop discontinuities across interior segment seams.
  const { stdout: pcm } = await runCapture(resolveFfmpeg(), [
    "-v", "error", "-i", output, "-vn", "-ac", "1", "-ar", "48000", "-f", "f32le", "-",
  ]);
  const sampleTotal = pcm.byteLength / 4;
  expect(Math.abs(sampleTotal - Math.round(totalDuration * 48000))).toBeLessThanOrEqual(1024);
  let maxJump = 0;
  for (let i = 2; i < sampleTotal - 2; i++) {
    const s0 = pcm.readFloatLE((i - 2) * 4);
    const s1 = pcm.readFloatLE((i - 1) * 4);
    const s2 = pcm.readFloatLE(i * 4);
    const d2 = Math.abs(s2 - 2 * s1 + s0);
    if (d2 > maxJump) maxJump = d2;
  }
  expect(maxJump).toBeLessThan(0.12);
});

it("encodes multi-split batches cleanly when an adelay audio clip precedes an earlier track in amix", async () => {
  const src44 = path.join(dir, "src44.mp4");
  await runCapture(resolveFfmpeg(), [
    "-hide_banner", "-nostdin", "-loglevel", "error", "-y",
    "-f", "lavfi", "-i", "color=c=green:s=320x180:r=30:d=6",
    "-f", "lavfi", "-i", "sine=frequency=520:sample_rate=44100:duration=6",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-shortest", src44,
  ]);
  const project = createProject("Multi-split adelay", { width: 320, height: 180, fps: 30000 / 1001, aspect: "custom", sampleRate: 48000, audioChannels: 2 });
  project.media.push(
    { id: "m48", kind: "video", name: "src.mp4", path: "src.mp4", duration: 10, fps: 30, width: 320, height: 180, hasAudio: true },
    { id: "m44", kind: "video", name: "src44.mp4", path: "src44.mp4", duration: 6, fps: 30, width: 320, height: 180, hasAudio: true },
  );
  // Put delayed 44.1 kHz clips on track a1 BEFORE track a2's 0-start clip so adelay streams feed amix (including across a later split).
  const timeline: Timeline = {
    version: "draft", parent: null, projectId: project.id, name: "Main", background: "#000000", markers: [],
    tracks: [
      { id: "v1", kind: "video", name: "V1", muted: false, hidden: false, clips: [makeMediaClip("m48", 0, 6, 0, { volume: 0 })] },
      { id: "a1", kind: "audio", name: "A1", muted: false, hidden: false, clips: [
        makeMediaClip("m44", 0, 2.5, 1, { volume: 0.5, audioFadeIn: 0.02, audioFadeOut: 0.02 }),
        makeMediaClip("m44", 0, 1.8, 4.1, { volume: 0.5, audioFadeIn: 0.02, audioFadeOut: 0.02 }),
      ] },
      { id: "a2", kind: "audio", name: "A2", muted: false, hidden: false, clips: [makeMediaClip("m48", 0, 1.05, 0, { volume: 1, audioFadeOut: 0.05 })] },
    ],
  };
  const splits = [
    { range: { start: 0, end: 2.002 }, output: path.join(dir, "split-adelay-0.mp4") },
    { range: { start: 2.002, end: 4.004 }, output: path.join(dir, "split-adelay-1.mp4") },
    { range: { start: 4.004, end: 6.006 }, output: path.join(dir, "split-adelay-2.mp4") },
  ];
  await renderRange(project, timeline, { start: 0, end: 6.006 }, splits[0]!.output, {
    mediaRoot: dir, quality: "preview", height: 180, hwaccel: "none", splits,
  });
  for (const s of splits) {
    const info = await probeMedia(s.output);
    expect(info.hasAudio).toBe(true);
    expect(info.duration).toBeCloseTo(2, 1);
  }
});

it("fits anamorphic footage by its displayed shape rather than its stored pixels", async () => {
  const renderBounds = async (name: string, sar: string, srcW = 144, srcH = 108, outW = 96, outH = 54, zoom = false, still = false) => {
    const clipFile = path.join(dir, `${name}.${still ? "png" : "mp4"}`);
    const outFile = path.join(dir, `${name}-out.mp4`);
    await runCapture(resolveFfmpeg(), [
      "-hide_banner", "-nostdin", "-loglevel", "error", "-y",
      "-f", "lavfi", "-i", `color=c=white:s=${srcW}x${srcH}:r=25:d=0.2,setsar=${sar}`,
      ...(still ? ["-frames:v", "1"] : ["-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p"]), clipFile,
    ]);
    const project = createProject("Anamorphic", { width: outW, height: outH, fps: 25, aspect: "custom" });
    project.media.push(still
      ? { id: "m1", kind: "image", name: path.basename(clipFile), path: path.basename(clipFile), width: srcW, height: srcH, hasAudio: false, hasAlpha: false }
      : { id: "m1", kind: "video", name: path.basename(clipFile), path: path.basename(clipFile), duration: 0.2, fps: 25, width: srcW, height: srcH, hasAudio: false, hasAlpha: false });
    const timeline: Timeline = {
      version: "draft", parent: null, projectId: project.id, name: "Main", background: "#000000", markers: [],
      tracks: [{ id: "v1", kind: "video", name: "V1", muted: false, hidden: false, clips: [makeMediaClip("m1", 0, 0.2, 0, zoom ? {
        // A slow zoom takes the subpixel `perspective` path; its first frame is at scale 1.
        keyframes: [{ time: 0, transform: { scale: 1 }, ease: "linear" }, { time: 10, transform: { scale: 1.1 }, ease: "linear" }],
      } : {})] }],
    };
    await renderRange(project, timeline, { start: 0, end: 0.2 }, outFile, {
      mediaRoot: dir, quality: "delivery", hwaccel: "none", pictureOnly: true,
    });
    const { stdout } = await runCapture(resolveFfmpeg(), [
      "-v", "error", "-i", outFile, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "gray", "-",
    ]);
    expect(stdout.length).toBe(outW * outH);
    let left = outW, right = -1, top = outH, bottom = -1;
    for (let y = 0; y < outH; y++) {
      for (let x = 0; x < outW; x++) {
        if (stdout[y * outW + x]! > 200) {
          if (x < left) left = x;
          if (x > right) right = x;
          if (y < top) top = y;
          if (y > bottom) bottom = y;
        }
      }
    }
    return { left, width: right - left + 1, top, height: bottom - top + 1 };
  };

  expect(await renderBounds("anamorphic-4-3", "4/3")).toEqual({ left: 0, width: 96, top: 0, height: 54 });
  expect(await renderBounds("square-1-1", "1")).toEqual({ left: 12, width: 72, top: 0, height: 54 });
  // Exact 16:9 NTSC DV (720x480 SAR 32:27): float rounding of iw*sar*fit must not drop 2 px.
  expect(await renderBounds("ntsc-dv-16-9", "32/27", 720, 480, 960, 540)).toEqual({ left: 0, width: 960, top: 0, height: 540 });
  // An animated zoom fits by the displayed shape too.
  expect(await renderBounds("anamorphic-4-3-zoom", "4/3", 144, 108, 96, 54, true)).toEqual({ left: 0, width: 96, top: 0, height: 54 });
  expect(await renderBounds("square-1-1-zoom", "1", 144, 108, 96, 54, true)).toEqual({ left: 12, width: 72, top: 0, height: 54 });
  // 96x54 at SAR 8:9 shows 85.3x54, so a zoom on a 96x54 canvas stays centred inside its transparent border.
  expect(await renderBounds("narrow-8-9-zoom", "8/9", 96, 54, 96, 54, true)).toEqual({ left: 6, width: 84, top: 0, height: 54 });
  // A zoomed still ignores its pixel-aspect tag, as an unzoomed one does.
  expect(await renderBounds("still-8-9-zoom", "8/9", 96, 54, 96, 54, true, true)).toEqual({ left: 0, width: 96, top: 0, height: 54 });
});

it("fills rounded 9:16 preview canvases edge-to-edge without leaving a camera sliver on the right", async () => {
  // Reproduces a 2160x3840 vertical short rendered at 720p (406x720) and 540p (304x540) preview,
  // where 9:16 b-roll / graphics previously scaled to 404x720 (or 302x540) and exposed 2px of V1 camera on the right.
  const camFile = path.join(dir, "short-cam.mp4");
  const brollFile = path.join(dir, "short-broll.mp4");
  const graphicFile = path.join(dir, "short-graphic.mov");
  await runCapture(resolveFfmpeg(), [
    "-hide_banner", "-nostdin", "-loglevel", "error", "-y",
    "-f", "lavfi", "-i", "color=c=red:s=320x180:r=30:d=0.4",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", camFile,
  ]);
  await runCapture(resolveFfmpeg(), [
    "-hide_banner", "-nostdin", "-loglevel", "error", "-y",
    "-f", "lavfi", "-i", "color=c=blue:s=180x320:r=30:d=0.4",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", brollFile,
  ]);
  await runCapture(resolveFfmpeg(), [
    "-hide_banner", "-nostdin", "-loglevel", "error", "-y",
    "-f", "lavfi", "-i", "color=c=#101010:s=180x320:r=30:d=0.4,format=yuva444p10le",
    "-c:v", "prores_ks", "-profile:v", "4", "-pix_fmt", "yuva444p10le", graphicFile,
  ]);

  const project = createProject("Short", { width: 2160, height: 3840, fps: 30, aspect: "9:16" });
  project.media.push(
    { id: "cam", kind: "video", name: "cam.mp4", path: "short-cam.mp4", duration: 0.4, fps: 30, width: 320, height: 180, hasAudio: false, hasAlpha: false },
    { id: "broll", kind: "video", name: "broll.mp4", path: "short-broll.mp4", duration: 0.4, fps: 30, width: 180, height: 320, hasAudio: false, hasAlpha: false },
    { id: "gfx", kind: "graphic", name: "gfx.mov", path: "short-graphic.mov", duration: 0.4, fps: 30, width: 180, height: 320, hasAudio: false, hasAlpha: true },
  );

  const makeTimeline = (v2Clip: Timeline["tracks"][number]["clips"][number]): Timeline => ({
    version: "draft", parent: null, projectId: project.id, name: "Short", background: "#000000", markers: [],
    tracks: [
      { id: "v1", kind: "video", name: "V1", muted: false, hidden: false, clips: [makeMediaClip("cam", 0, 0.2, 0, { transform: { scale: 3.21 } })] },
      { id: "v2", kind: "video", name: "V2", muted: false, hidden: false, clips: [v2Clip] },
    ],
  });

  const assertNoRedSliver = async (name: string, timeline: Timeline, height: number, expectedW: number) => {
    const outFile = path.join(dir, `${name}-${height}.mp4`);
    const res = await renderRange(project, timeline, { start: 0, end: 0.1 }, outFile, {
      mediaRoot: dir, quality: "preview", height, hwaccel: "none", pictureOnly: true,
    });
    expect({ width: res.width, height: res.height }).toEqual({ width: expectedW, height });
    const { stdout } = await runCapture(resolveFfmpeg(), [
      "-v", "error", "-i", outFile, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-",
    ]);
    expect(stdout.length).toBe(expectedW * height * 3);
    // Check all four edges (especially x = W-2, W-1 and y = H-2, H-1) for any red camera leak.
    for (let y = 0; y < height; y += 8) {
      for (const x of [0, 1, expectedW - 2, expectedW - 1]) {
        const i = (y * expectedW + x) * 3;
        expect(stdout[i]!, `${name}@${height} (${x},${y}) red=${stdout[i]} green=${stdout[i + 1]} blue=${stdout[i + 2]}`).toBeLessThan(80);
      }
    }
    for (let x = 0; x < expectedW; x += 8) {
      for (const y of [0, 1, height - 2, height - 1]) {
        const i = (y * expectedW + x) * 3;
        expect(stdout[i]!, `${name}@${height} (${x},${y}) red=${stdout[i]} green=${stdout[i + 1]} blue=${stdout[i + 2]}`).toBeLessThan(80);
      }
    }
  };

  // 1) Alpha-capable 9:16 graphic (like Lee Sedol portrait.mov) over scaled 16:9 camera at 720p & 540p.
  await assertNoRedSliver("gfx", makeTimeline(makeMediaClip("gfx", 0, 0.2, 0)), 720, 406);
  await assertNoRedSliver("gfx", makeTimeline(makeMediaClip("gfx", 0, 0.2, 0)), 540, 304);

  // 2) Opaque 9:16 video b-roll over scaled 16:9 camera: fills edge-to-edge AND culls the hidden V1 camera.
  const brollTl = makeTimeline(makeMediaClip("broll", 0, 0.2, 0));
  const brollGraph = await buildFilterGraph(project, brollTl, { start: 0, end: 0.1 }, {
    mediaRoot: dir, width: 406, height: 720, pictureOnly: true,
  });
  try {
    expect(brollGraph.graph.match(/overlay=/g)).toHaveLength(1);
  } finally {
    await brollGraph.cleanup();
  }
  await assertNoRedSliver("broll", brollTl, 720, 406);

  // 3) Animated zoom on 9:16 b-roll (smoothTransformStages) over scaled 16:9 camera.
  await assertNoRedSliver("broll-zoom", makeTimeline(makeMediaClip("broll", 0, 0.2, 0, {
    keyframes: [{ time: 0, transform: { scale: 1 }, ease: "linear" }, { time: 0.2, transform: { scale: 1.06 }, ease: "easeInOut" }],
  })), 720, 406);

  // 4) Solid color clip generated at canvas size (406x720) also covers all four edges with no bottom sliver.
  await assertNoRedSliver("color", makeTimeline({
    id: "col", kind: "color", timelineIn: 0, timelineOut: 0.2, enabled: true, color: "#102030", opacity: 1,
  }), 720, 406);
});
