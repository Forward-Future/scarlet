import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProject, emptyTimeline, makeMediaClip, makeTrack, planTransitions, type CaptionClip, type CaptionStyle } from "@scarlet/timeline";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { closeCaptionBrowsers } from "./chromeCaptions.js";
import * as cdp from "./chromeCdp.js";
import { hasChrome } from "./chromeCdp.js";
import { resolveFfmpeg, runCapture } from "./exec.js";
import { renderTimelineFrame } from "./frame.js";
import { buildFilterGraph } from "./graph.js";
import { CaptionPictures } from "./nativeCaptions.js";
import { closeNativeFrames } from "./nativeFrames.js";
import { nativeMovie } from "./nativeMovie.js";
import { nativePlan, type NativePlanOptions } from "./nativePlan.js";
import { segmentInfo, segmentKey } from "./segmentKey.js";
import { segmentTimelines } from "./segmentUtils.js";

const width = 640, height = 360, fps = 30;
let folder: string;
const ff = async (...args: string[]) => (await runCapture(resolveFfmpeg(), ["-v", "error", ...args])).stdout;
beforeAll(async () => {
  folder = await realpath(await mkdtemp(join(tmpdir(), "scarlet-native-captions-")));
  await ff("-f", "lavfi", "-i", `color=0x202020:s=${width}x${height}:r=${fps}:d=5`, "-c:v", "libx264", "-threads", "1", "-qp", "0", "-bf", "0",
    "-pix_fmt", "yuv420p", join(folder, "camera.mp4"));
});
afterEach(() => { closeNativeFrames(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
afterAll(async () => { await closeCaptionBrowsers(); await rm(folder, { recursive: true, force: true }); });

const words = (from: number, each: number, ...said: string[]) =>
  said.map((text, i) => ({ text, start: from + i * each, end: from + i * each + each * .8 }));

function captioned(style: Partial<CaptionStyle>, ...cues: Array<{ at: number; to: number; words: ReturnType<typeof words> }>) {
  const project = createProject("Captions", { width, height, fps });
  project.media.push({ id: "camera", kind: "video", name: "Camera", path: "camera.mp4", width, height,
    hasAudio: false, hasAlpha: false, duration: 5, fps, previewClock: { frameRate: "30/1", startPts: 0, videoStart: 0 } });
  const timeline = emptyTimeline(project.id);
  timeline.tracks[0]!.clips = [makeMediaClip("camera", 0, 5, 0)];
  const track = makeTrack("caption", "Captions");
  track.clips.push(...cues.map((cue, i): CaptionClip => ({ kind: "caption", id: "cue" + i, timelineIn: cue.at, timelineOut: cue.to,
    text: cue.words.map(word => word.text).join(" "), words: cue.words, style, enabled: true } as CaptionClip)));
  timeline.tracks.push(track);
  return { project, timeline };
}

/** Straight RGBA of a caption's picture. */
const pictures = new Map<string, Promise<Buffer>>();
const pixels = (file: string) => pictures.get(file) ?? pictures.set(file, ff("-i", file, "-pix_fmt", "rgba", "-f", "rawvideo", "-")).get(file)!;

describe.skipIf(!hasChrome())("captions over a GPU picture", () => {
  it.each<[string, Partial<CaptionStyle>, Parameters<typeof captioned>[1][]]>([
    ["one still line", { y: .8 }, [{ at: .1, to: 1.5, words: words(.1, .3, "Every", "word", "stays") }]],
    ["words lit one by one, then a second line", { highlightColor: "#FFFFFF", color: "#808080", y: .5 },
      [{ at: .115, to: .9, words: words(.13, .2, "One", "after", "another") }, { at: .9, to: 1.61, words: words(.95, .2, "then", "the", "rest") }]],
    ["a line that pops in and fades away", { animation: "pop", fontWeight: "bold", y: .35 }, [{ at: .333, to: 1.4, words: words(.35, .3, "Pop") }]],
    ["more pictures than FFmpeg opens files for", { highlightColor: "#FFFFFF", color: "#707070", highlightStyle: "pop", animation: "fade" },
      [{ at: .05, to: 1, words: words(.05, .1, "a", "b", "c", "d", "e", "f", "g", "h", "i") }, { at: 1.1, to: 1.95, words: words(1.1, .1, "j", "k", "l", "m", "n", "o") }]],
  ])("lays %s where FFmpeg does, on the same frames", async (_name, style, cues) => {
    const { project, timeline } = captioned(style, ...cues);
    const captions = new CaptionPictures({ tempDir: folder });
    try {
      for (const range of [{ start: 0, end: 2 }, { start: .4, end: 1.2 }]) {
        const [part] = segmentTimelines(timeline, [range]);
        const count = Math.round((range.end - range.start) * fps);
        const plan = await nativePlan(project, part!, { width, height, start: range.start, count, format: "bgra", mediaRoot: folder, singleFrame: false, captions });
        const graph = await buildFilterGraph(project, part!, range, { mediaRoot: folder, width, height, pictureOnly: true, tempDir: folder });
        // FFmpeg's PNG reader counts in 25ths of a second unless told, which moves some pictures of a long list by a frame.
        for (const list of graph.args.filter(arg => arg.endsWith(".ffconcat"))) {
          await writeFile(list, (await readFile(list, "utf8")).replace(/^file .*$/gm, line => `${line}\noption framerate ${fps}`));
        }
        const drawn = await ff(...graph.args, "-frames:v", String(count), "-pix_fmt", "nv12", "-f", "rawvideo", "-").finally(graph.cleanup);
        expect(plan?.frames).toHaveLength(count);
        const lit: number[] = [];
        for (const [i, [camera, ...over]] of plan!.frames.entries()) {
          expect(camera?.path).toBe(join(folder, "camera.mp4"));
          // The luma FFmpeg gives a flat camera under these pictures.
          const expected = new Float64Array(width * height).fill(16 + 219 * 32 / 255);
          for (const layer of over) {
            expect(layer).toMatchObject({ time: 0, sx: 0, sy: 0, sw: 1, sh: 1, opacity: 1, radius: 0, shadow: false });
            const rgba = await pixels(layer.path);
            expect(rgba).toHaveLength(layer.w * layer.h * 4);
            for (let y = 0; y < layer.h; y++) for (let x = 0; x < layer.w; x++) {
              const at = (y * layer.w + x) * 4, to = (y + layer.y) * width + x + layer.x, alpha = rgba[at + 3]! / 255;
              if (!alpha || x + layer.x >= width || y + layer.y >= height) continue;
              const luma = 16 + 219 * (.2126 * rgba[at]! + .7152 * rgba[at + 1]! + .0722 * rgba[at + 2]!) / 255;
              expected[to] = expected[to]! + (luma - expected[to]!) * alpha;
            }
          }
          if (over.length) lit.push(i);
          const from = i * width * height * 1.5, picture = drawn.subarray(from, from + width * height);
          let worst = 0;
          for (let n = 0; n < picture.length; n++) worst = Math.max(worst, Math.abs(picture[n]! - expected[n]!));
          expect(worst, `frame ${i} from ${range.start}`).toBeLessThan(3.5);
        }
        expect(lit.length).toBeGreaterThan(5);
        expect(lit.length).toBeLessThanOrEqual(count);
      }
    } finally { await captions.close(); }
  }, 120_000);

  it("draws nothing before it knows the rest of the picture can be drawn, and leaves its own text and blurs to FFmpeg", async () => {
    const cue = { at: 0, to: 1, words: words(0, .3, "Hello") };
    const reason = async (style: Partial<CaptionStyle>, changes: Partial<NativePlanOptions> & { drawing?: ConstructorParameters<typeof CaptionPictures>[0] } = {},
      change?: (made: ReturnType<typeof captioned>) => void) => {
      const made = captioned(style, cue);
      change?.(made);
      const captions = new CaptionPictures({ tempDir: folder, ...changes.drawing });
      const layers = vi.spyOn(captions, "layers");
      const onFallback = vi.fn();
      const plan = await nativePlan(made.project, made.timeline, { width, height, start: 0, count: 3, format: "bgra", mediaRoot: folder, captions, ...changes, onFallback });
      await captions.close();
      expect(plan).toBeUndefined();
      return [onFallback.mock.calls[0]?.[0], layers.mock.calls.length];
    };
    expect(await reason({}, { captions: undefined })).toEqual(["captions", 0]);
    expect(await reason({}, { outputHdr: "hlg" })).toEqual(["captions", 0]);
    expect(await reason({ backdropBlur: 12 })).toEqual(["caption blur", 0]);
    expect(await reason({}, { drawing: { captionRenderer: "drawtext" } })).toEqual(["caption text", 0]);
    expect(await reason({}, {}, ({ timeline }) => { timeline.tracks[0]!.clips[0]!.effects = [{ id: "e", type: "spotBlur", enabled: true, params: {} }] as never; }))
      .toEqual(["blur effect", 0]);
  });

  it.skipIf(process.platform === "win32")("keeps the pictures until the helper has drawn the last frame, then removes them, and says when Chrome failed", async () => {
    const binary = join(folder, "helper"), seen = join(folder, "seen.json");
    await writeFile(binary, `#!/usr/bin/env node
      const fs = require("node:fs");
      require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
        const request = JSON.parse(line), files = new Set(request.frames.flat().map(layer => layer.path));
        fs.writeFileSync(${JSON.stringify(seen)}, JSON.stringify([...files].map(file => [file, fs.existsSync(file)])));
        const size = request.packing === "nv12" ? 1.5 : 4, payload = Buffer.alloc(4 + request.width * request.height * size, 128);
        payload.writeUInt32LE(payload.length - 4);
        for (const _ of request.frames) process.stdout.write(payload);
      });`, { mode: 0o755 });
    vi.stubEnv("SCARLET_NATIVE_FRAMES", binary);
    const { project, timeline } = captioned({}, { at: 0, to: 1, words: words(0, .3, "Hello") });
    const scratch = await mkdtemp(join(folder, "scratch-"));
    const render = (changes: object = {}) => nativeMovie(project, timeline, { start: 0, end: .2 }, join(folder, "out.mp4"), { width, height }, {
      engine: "scarlet", quality: "preview", hwaccel: "auto", pictureOnly: true, mediaRoot: folder, tempDir: scratch,
      videoEncoder: { name: "libx264", cacheKey: "test", args: [], pixelFormat: "yuv420p" }, ...changes,
    }, ["-c:v", "libx264", "-qp", "0", "-pix_fmt", "yuv420p"]);
    expect(await render()).toMatchObject({ duration: .2, warnings: [] });
    const files = JSON.parse(await readFile(seen, "utf8")) as [string, boolean][];
    expect(files.map(([, there]) => there)).toEqual([true, true]);
    expect(files.filter(([file]) => existsSync(file))).toEqual([[join(folder, "camera.mp4"), true]]);
    expect(await readdir(scratch)).toEqual([]);
    // A Chrome that can't start leaves the section to FFmpeg, which has its own text to fall back on.
    expect(await render({ chromePath: join(folder, "missing", "chrome") })).toBeUndefined();
    expect(await readdir(scratch)).toEqual([]);
  });

  it.skipIf(process.platform === "win32")("draws a paused captioned picture on the helper too", async () => {
    const binary = join(folder, "still");
    await writeFile(binary, `#!/usr/bin/env node
      require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
        const layers = JSON.parse(line).frames[0];
        const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.from(String(layers.length)), Buffer.from([0xff, 0xd9])]);
        const size = Buffer.alloc(4); size.writeUInt32LE(jpeg.length);
        process.stdout.write(Buffer.concat([size, jpeg]));
      });`, { mode: 0o755 });
    vi.stubEnv("SCARLET_NATIVE_FRAMES", binary);
    const { project, timeline } = captioned({}, { at: 1, to: 2, words: words(1, .3, "Hello") });
    const at = async (time: number) => (await renderTimelineFrame(project, timeline, { start: time, end: time + 1 / fps }, folder, undefined, width, { nativeFrames: true }))
      .subarray(2, -2).toString();
    expect(await at(0)).toBe("1");
    expect(await at(1.5)).toBe("2");
  });
});

it.runIf(hasChrome())("draws the captions of several sections at once, each in a tab that Chrome keeps drawing", async () => {
  const open = cdp.openPage, states: Promise<string>[] = [];
  let opened = 0, all: () => void = () => undefined;
  const together = new Promise<void>(resolve => { all = resolve; });
  const tabs = vi.spyOn(cdp, "openPage").mockImplementation(async (browser, ...args) => {
    const page = await open(browser, ...args);
    if (++opened === 3) all();
    await together;
    // Chrome stops drawing a tab that another one of its window covers.
    const state = cdp.evaluate<string>(browser, page, "document.visibilityState");
    states.push(state);
    await state;
    return page;
  });
  await closeCaptionBrowsers();
  const { project, timeline } = captioned({}, ...[0, 1, 2].map(at => ({ at, to: at + 1, words: words(at, .3, "Hello") })));
  const sections = [0, 1, 2].map(() => new CaptionPictures({ tempDir: folder }));
  try {
    await Promise.all(sections.map((captions, at) =>
      captions.layers(project, timeline, { start: at, end: at + 1 }, { width, height, count: fps, singleFrame: false })));
    expect(await Promise.all(states)).toEqual(["visible", "visible", "visible"]);
  } finally {
    tabs.mockRestore();
    await Promise.all(sections.map(captions => captions.close()));
  }
});

it("keeps a section the GPU drew captions or a blend over in a file of its own, and every other section where it was", () => {
  const range = { start: 0, end: 2 };
  const named = (style: Partial<CaptionStyle> | undefined, encoder: string, captionRenderer: "chrome" | "drawtext" = "chrome", blendMode?: "screen" | "normal") => {
    const { project, timeline } = captioned(style ?? {}, ...style ? [{ at: 0, to: 1, words: words(0, .3, "Hello") }] : []);
    if (blendMode) (timeline.tracks[0]!.clips[0] as { blendMode?: string }).blendMode = blendMode;
    const format = { quality: "preview", encoder, pictureOnly: true, captionRenderer } as const;
    const media = new Map(project.media.map(asset => [asset.id, asset]));
    const { key, drawtext } = segmentInfo(project, timeline, range, folder, format, folder, media, planTransitions(timeline, media, fps), undefined, () => undefined);
    const before = (renderer: "chrome" | "drawtext") => segmentKey(project, timeline, range, { ...format, captionRenderer: renderer });
    return { moved: key !== before(captionRenderer), textMoved: !!drawtext && drawtext.key !== before("drawtext") };
  };
  const gpu = "h264-native-sdr-v1", ffmpeg = "h264";
  expect(named({}, gpu)).toEqual({ moved: true, textMoved: false });
  for (const [platform, arch, moved] of [["linux", "x64", true], ["win32", "x64", true], ["darwin", "arm64", true], ["darwin", "x64", false]] as const) {
    vi.stubGlobal("process", Object.create(process, { platform: { value: platform }, arch: { value: arch } }));
    expect(named(undefined, gpu, "chrome", "screen")).toEqual({ moved, textMoved: false });
  }
  for (const other of [named({}, ffmpeg), named({}, gpu, "drawtext"), named(undefined, gpu), named(undefined, gpu, "chrome", "normal"),
    named(undefined, ffmpeg, "chrome", "screen")]) expect(other).toEqual({ moved: false, textMoved: false });
});
