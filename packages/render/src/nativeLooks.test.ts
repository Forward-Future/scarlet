import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProject, emptyTimeline, makeMediaClip, planTransitions, type Effect, type MediaAsset } from "@scarlet/timeline";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { logConversionFilters } from "./effects.js";
import { resolveFfmpeg, runCapture } from "./exec.js";
import { toneMapFilters } from "./hdr.js";
import { lookFile, lookFilters } from "./look.js";
import { nativePlan, type NativePlanOptions } from "./nativePlan.js";
import { segmentInfo, segmentKey } from "./segmentKey.js";

vi.mock("./look.js", async original => {
  const real = await original<typeof import("./look.js")>();
  return { ...real, lookFile: vi.fn(real.lookFile) };
});

const width = 160, height = 90, fps = 30;
let mediaRoot: string;
const ff = (...args: string[]) => runCapture(resolveFfmpeg(), ["-v", "error", ...args]);
const at = (name: string) => join(mediaRoot, name);
const wide = "range=tv:colorspace=bt2020nc:color_primaries=bt2020:color_trc=";
const cube = (gain: number) => `LUT_3D_SIZE 2\n${[0, 1].flatMap(b => [0, 1].flatMap(g => [0, 1].map(r => [r, g, b].map(x => x * gain).join(" ")))).join("\n")}\n`;

beforeAll(async () => {
  mediaRoot = await realpath(await mkdtemp(join(tmpdir(), "scarlet-native-looks-")));
  const picture = ["-f", "lavfi", "-i", `testsrc2=s=${width}x${height}:r=${fps}:d=2`];
  const tenBit = ["-c:v", "libx265", "-preset", "ultrafast", "-x265-params", "log-level=error", "-pix_fmt", "yuv420p10le", "-tag:v", "hvc1"];
  await ff(...picture, "-vf", "format=yuv420p,setparams=range=tv:colorspace=bt709", "-c:v", "libx264", "-preset", "ultrafast", at("camera.mp4"));
  await ff("-i", at("camera.mp4"), "-frames:v", "1", "-update", "1", at("picture.png"));
  await ff(...picture, "-vf", `format=yuv420p10le,setparams=${wide}arib-std-b67`, ...tenBit, at("hlg.mov"));
  await ff(...picture, "-vf", `format=yuv420p10le,setparams=${wide}smpte2084`, ...tenBit, at("pq.mov"));
  await ff(...picture, "-vf", "format=yuv420p10le,setparams=range=tv:colorspace=bt709", ...tenBit, at("ten-bit.mov"));
  // A phone's Log recording and the preview copy Scarlet makes of it: as shot, on 8 bits, in the recording's own matrix.
  await ff(...picture, "-vf", `format=yuv420p10le,setparams=${wide}unknown`, ...tenBit, at("log.mov"));
  await ff(...picture, "-vf", `format=yuv420p,setparams=${wide}unknown`, "-c:v", "libx264", "-preset", "ultrafast", at("log-copy.mp4"));
  // An action camera, a webcam and an old phone: full range, old television's matrix, and both. A screen recording names its display's colors.
  for (const [name, format, labels] of [["action", "yuvj420p", "range=pc:colorspace=bt709"], ["webcam", "yuv420p", "range=tv:colorspace=smpte170m:color_primaries=smpte170m:color_trc=smpte170m"],
    ["phone", "yuvj420p", "range=pc:colorspace=bt470bg:color_primaries=bt470bg:color_trc=bt709"], ["screen", "yuv420p", "range=tv:colorspace=bt709:color_primaries=smpte432:color_trc=iec61966-2-1"],
    ["odd", "yuv420p", "range=tv:colorspace=fcc"]] as const) await ff(...picture, "-vf", `format=${format},setparams=${labels}`, "-c:v", "libx264", "-preset", "ultrafast", at(`${name}.mp4`));
  await writeFile(at("film.cube"), cube(.8));
});
afterAll(async () => { await rm(mediaRoot, { recursive: true, force: true }); });
const on = (platform: string, arch = "x64") => vi.stubGlobal("process", Object.create(process, { platform: { value: platform }, arch: { value: arch } }));
beforeEach(() => { on("linux"); vi.mocked(lookFile).mockClear(); });
afterEach(() => { vi.unstubAllGlobals(); });

const effect = (type: string, params: Record<string, unknown> = {}, enabled = true): Effect => ({ type, params, enabled } as Effect);
const warm = effect("whiteBalance", { warmth: .3 }), vivid = effect("saturation", { value: 1.3 }), bright = effect("exposure", { exposure: .4 });

/** Two shots of one recording. The first carries the effects. */
function fixture(effects: Effect[] = [], changes: Partial<MediaAsset> = {}) {
  const project = createProject("Looks", { width, height, fps });
  project.media.push({ id: "camera", kind: "video", name: "Camera", path: "camera.mp4", width, height, hasAudio: false, hasAlpha: false,
    duration: 2, fps, previewClock: { frameRate: "30/1", startPts: 0, videoStart: 0 }, ...changes });
  const timeline = emptyTimeline(project.id), shot = makeMediaClip("camera", 0, 1, 0), next = makeMediaClip("camera", 1, 2, 1);
  shot.effects = effects;
  timeline.tracks[0]!.clips = [shot, next];
  const reasons: string[] = [];
  const plan = (opts?: Partial<NativePlanOptions>) => nativePlan(project, timeline,
    { width, height, start: 0, count: 2, format: "bgra", mediaRoot, onFallback: reason => reasons.push(reason), ...opts });
  const looks = async (opts?: Partial<NativePlanOptions>) => (await plan(opts))?.frames.map(layers => layers.map(layer => layer.look));
  return { project, timeline, shot, next, plan, looks, reasons };
}
const filters = (effects: Effect[]) => lookFilters(effects, { mediaRoot, warn: () => {} })!;
const everyFrame = (look: string | undefined) => [[look], [look]];

describe("a clip's colours from a table", () => {
  it("gives a graded clip one table for its adjustments and its track's, in the order FFmpeg applies them", async () => {
    const { looks, timeline, plan } = fixture([warm, effect("saturation", { value: 3 }, false), effect("denoise")]);
    timeline.tracks[0]!.effects = [vivid];
    const table = await lookFile(filters([warm, vivid]));
    expect(await looks()).toEqual(everyFrame(table));
    expect((await readFile(table)).readUInt32LE()).toBe(0x6b6f6f6c);
    timeline.tracks[0]!.effects = [];
    // Across the cut, only the first shot is graded. Its picture isn't the recording's own any more, so no packet of it can be copied.
    expect(await looks({ start: 29 / fps })).toEqual([[await lookFile(filters([warm]))], [undefined]]);
    expect(await plan()).toMatchObject({ hasAvcSource: false });
    expect(await plan({ start: 1 })).toMatchObject({ hasAvcSource: true });
  });

  it("draws a paused picture and a small preview with the same table", async () => {
    const { looks } = fixture([warm]), table = await lookFile(filters([warm]));
    expect(await looks({ count: 1 })).toEqual([[table]]);
    expect(await looks({ width: 80, height: 45 })).toEqual(everyFrame(table));
  });

  it("leaves to FFmpeg what no table can hold, before making one", async () => {
    const refused = async (...effects: Effect[]) => {
      const { looks, reasons } = fixture([vivid, ...effects]);
      expect(await looks()).toBeUndefined();
      return reasons[0];
    };
    expect(await refused(effect("sharpen", { amount: 1 }))).toBe("picture effect");
    expect(await refused(effect("vignette"))).toBe("picture effect");
    expect(await refused(effect("grade", { exposure: .5, mask: { box: [.1, .1, .6, .6] } }))).toBe("picture effect");
    expect(await refused(effect("grade", { hues: [{ hue: 30, width: 3, shift: 20 }] }))).toBe("picture effect");
    expect(await refused(effect("lut", { file: "film.cube", interp: "nearest" }))).toBe("picture effect");
    // The graph warns about these, or fails with the reason.
    expect(await refused(effect("lut"))).toBe("picture effect");
    expect(await refused(effect("lut", { file: "missing.cube" }))).toBe("picture effect");
    expect(await refused(effect("fromLog", { curve: "nobody's" }))).toBe("picture effect");
    // The rest of the section can't be drawn.
    const { looks, next } = fixture([warm]);
    next.effects = [effect("sharpen", { amount: 1 })];
    expect(await looks({ start: 29 / fps })).toBeUndefined();
    expect(lookFile).not.toHaveBeenCalled();
  });

  it("leaves graded photos, HDR videos and the helpers without tables to FFmpeg", async () => {
    const photo = fixture([warm], { kind: "image", path: "picture.png", fps: undefined });
    expect(await photo.looks()).toBeUndefined();
    const { looks, reasons } = fixture([warm]);
    expect(await looks({ outputHdr: "hlg" })).toBeUndefined();
    on("darwin", "x64");
    expect(await looks()).toBeUndefined();
    expect(await fixture([], { path: "log.mov", color: { log: "Apple Log" } }).looks()).toBeUndefined();
    expect(await fixture([], { path: "hlg.mov", color: { hdr: "hlg" } }).looks()).toBeUndefined();
    expect(await fixture([], { path: "ten-bit.mov", color: { bitDepth: 10 } }).looks()).toBeUndefined();
    expect(reasons).toEqual(Array(2).fill("picture effect"));
  });

  it("makes a new table when a LUT's file changes, and finds one among the style guides", async () => {
    const guides = await mkdtemp(join(tmpdir(), "scarlet-guides-"));
    try {
      await writeFile(join(guides, "house.cube"), cube(.5));
      const { looks } = fixture([effect("lut", { file: "house.cube" })]);
      expect(await looks()).toBeUndefined();
      const [[first]] = (await looks({ lutRoots: [guides] }))! as [[string]];
      expect(await looks({ lutRoots: [guides] })).toEqual(everyFrame(first));
      await writeFile(join(guides, "house.cube"), cube(.25));
      const [[second]] = (await looks({ lutRoots: [guides] }))! as [[string]];
      expect(second).not.toBe(first);
      expect((await readFile(second)).equals(await readFile(first))).toBe(false);
    } finally { await rm(guides, { recursive: true, force: true }); }
  });

  it("brings a Log recording to ordinary colour first, from its preview copy or in ten bits from the file", async () => {
    const log = { path: "log.mov", color: { log: "Apple Log", primaries: "bt2020", bitDepth: 10 } };
    const curve = logConversionFilters({ curve: "applelog", gamut: "rec2020" });
    const { looks, plan } = fixture([bright], log);
    const table = await lookFile([...curve, ...filters([bright])], { matrix: "bt2020nc" });
    expect(await looks()).toEqual(everyFrame(table));
    expect((await plan())!.frames[0]![0]!.path).toBe(at("log.mov"));
    const pictureSource = async () => ({ file: at("log-copy.mp4"), start: 0 });
    expect(await looks({ pictureSource })).toEqual(everyFrame(table));
    expect((await plan({ pictureSource }))!.frames[0]![0]!.path).toBe(at("log-copy.mp4"));
    // Switched off, the picture stays as shot. In a wider matrix that still takes a table.
    expect(await fixture([effect("fromLog", {}, false)], log).looks()).toEqual(everyFrame(await lookFile([], { matrix: "bt2020nc" })));
    // An ordinary file the clip says is Log.
    const said = fixture([effect("fromLog", { curve: "slog3" })]);
    expect(await said.looks()).toEqual(everyFrame(await lookFile(logConversionFilters({ curve: "slog3", gamut: "sgamut3cine" }))));
  });

  it("draws HLG and ten-bit recordings from the file, and leaves PQ to FFmpeg", async () => {
    const hlg = { path: "hlg.mov", color: { hdr: "hlg" as const, primaries: "bt2020", transfer: "arib-std-b67", bitDepth: 10 } };
    const { looks, plan } = fixture([warm], hlg);
    const recorded = { matrix: "bt2020nc" as const, primaries: "bt2020", transfer: "arib-std-b67", toneMap: await toneMapFilters("hlg") };
    expect(await looks()).toEqual(everyFrame(await lookFile(filters([warm]), recorded)));
    // Its preview copy is ordinary video already.
    const pictureSource = async () => ({ file: at("camera.mp4"), start: 0 });
    expect(await looks({ pictureSource })).toEqual(everyFrame(await lookFile(filters([warm]))));
    expect(await fixture([], hlg).looks({ pictureSource })).toEqual(everyFrame(undefined));
    // A phone's own way of showing it.
    const samsung = fixture([], { ...hlg, color: { ...hlg.color, sdrLook: "samsung" } });
    expect(await samsung.looks()).toEqual(everyFrame(await lookFile([], { ...recorded, toneMap: await toneMapFilters("hlg", undefined, "samsung") })));
    expect((await plan())!.frames[0]![0]).not.toHaveProperty("tenBit");
    expect(await fixture([], { path: "ten-bit.mov", color: { bitDepth: 10 } }).looks()).toEqual(everyFrame(await lookFile([], {})));
    // Apple's helper is told which recordings to decode in ten bits. Everywhere else it sees that in the file.
    on("darwin", "arm64");
    expect((await plan())!.frames[0]![0]).toMatchObject({ tenBit: true, look: await lookFile(filters([warm]), recorded) });
    expect((await plan({ pictureSource }))!.frames[0]![0]).not.toHaveProperty("tenBit");
    expect((await plan({ outputHdr: "hlg" }))).toBeUndefined();
    const pq = fixture([], { path: "pq.mov", color: { hdr: "pq", primaries: "bt2020", transfer: "smpte2084", bitDepth: 10 } });
    expect(await pq.looks()).toBeUndefined();
    expect(pq.reasons).toEqual(["HDR or log"]);
    // A file whose colour isn't on record could need more than it says.
    expect(await fixture([], { path: "hlg.mov" }).looks()).toBeUndefined();
  });

  it("brings a recording in full range or in old television's colours to ordinary video", async () => {
    const own = { action: { full: true }, webcam: { matrix: "smpte170m" }, phone: { matrix: "smpte170m", full: true } } as const;
    const named = { webcam: { primaries: "smpte170m", transfer: "smpte170m" }, screen: { primaries: "smpte432", transfer: "iec61966-2-1" } };
    for (const [name, samples] of Object.entries(own)) {
      const path = `${name}.mp4`, color = name === "webcam" ? named.webcam : undefined, look = await lookFile([], samples);
      const { looks, plan } = fixture([], { path, color });
      expect(await looks(), name).toEqual(everyFrame(look));
      expect((await plan({ width: 160 }))!.hasAvcSource, name).toBe(false);
      // An adjustment starts from the same samples, and a preview copy keeps them.
      expect(await fixture([warm], { path, color }).looks(), name).toEqual(everyFrame(await lookFile(filters([warm]), samples)));
      expect(await fixture([], { color }).looks({ pictureSource: async () => ({ file: at(path), start: 0 }) }), name).toEqual(everyFrame(look));
    }
    // FFmpeg draws the colours a display recording names as if they were ordinary ones.
    expect(await fixture([], { path: "screen.mp4", color: named.screen }).looks()).toEqual(everyFrame(undefined));
    expect(await fixture([warm], { path: "screen.mp4", color: named.screen }).looks()).toEqual(everyFrame(await lookFile(filters([warm]))));
    // The curve of a camera's Log, in full range.
    expect(await fixture([], { path: "action.mp4", color: { log: "D-Log" } }).looks())
      .toEqual(everyFrame(await lookFile(logConversionFilters({ curve: "dlog", gamut: "dgamut" }), { full: true })));
    expect(await fixture([], { path: "odd.mp4" }).looks()).toBeUndefined();
    // Without tables all of them are FFmpeg's.
    on("darwin", "x64");
    for (const [path, color] of [["action.mp4"], ["webcam.mp4", named.webcam], ["phone.mp4"], ["screen.mp4", named.screen]] as const) {
      expect(await fixture([], { path, color }).looks(), path).toBeUndefined();
    }
    on("linux");
    expect(await fixture([], { path: "action.mp4" }).looks({ outputHdr: "hlg" })).toBeUndefined();
    expect(await fixture([], { path: "action.mp4", kind: "graphic" }).looks()).toBeUndefined();
  });
});

it("keeps a section the helper colours from a table in a file of its own, and every other section where it was", () => {
  const range = { start: 0, end: 1 };
  const moved = (effects: Effect[], changes?: Partial<MediaAsset>, encoder = "h264-native-sdr-v1") => {
    const { project, timeline } = fixture(effects, changes), media = new Map(project.media.map(asset => [asset.id, asset]));
    const format = { quality: "preview", encoder, pictureOnly: true, captionRenderer: "chrome" } as const;
    return segmentInfo(project, timeline, range, mediaRoot, format, mediaRoot, media, planTransitions(timeline, media, fps)).key !==
      segmentKey(project, timeline, range, format);
  };
  const hlg = { color: { hdr: "hlg" as const } };
  expect([moved([warm]), moved([], hlg), moved([], { color: { log: "Apple Log" } }), moved([], { color: { bitDepth: 10 } })]).toEqual(Array(4).fill(true));
  const blurred = () => [moved([effect("blur", { radius: 4 })]), moved([warm, effect("pixelate")]), moved([effect("spotBlur", { box: [.1, .1, .5, .5] })], { kind: "image" })];
  expect(blurred()).toEqual(Array(3).fill(true));
  const others = () => [moved([]), moved([effect("sharpen", { amount: 1 })]), moved([warm, effect("sharpen", { amount: 1 })]), moved([effect("saturation", {}, false)]),
    moved([warm], undefined, "h264"), moved([warm], undefined, "hevc-native-hdr-grade-v1"), moved([], { color: { hdr: "pq" } }), moved([warm], { kind: "image" })];
  expect(others()).toEqual(Array(8).fill(false));
  for (const [platform, arch] of [["darwin", "arm64"], ["win32", "x64"]] as const) {
    on(platform, arch);
    expect([moved([warm]), moved([], hlg)]).toEqual([true, true]);
    expect(blurred()).toEqual(Array(3).fill(true));
    expect(others()).toEqual(Array(8).fill(false));
  }
  on("darwin", "x64");
  expect([moved([warm]), moved([], hlg), ...blurred(), ...others()]).toEqual(Array(13).fill(false));
});
