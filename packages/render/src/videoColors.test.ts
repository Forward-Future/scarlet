import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createProject, makeMediaClip, timelineFromKeepRanges, Transform, type MediaAsset, type MediaClip } from "@scarlet/timeline";
import { resolveFfmpeg, runCapture } from "./exec.js";
import { renderTimelineFrameFFmpeg } from "./frame.js";
import { buildFilterGraph } from "./graph.js";
import { detectMediaKind, probeMedia, probeToAssetFields, type FfprobeOutput } from "./probe.js";
import { segmentKey } from "./segmentKey.js";
import { rec601Ink, unpairedLayout } from "./videoColors.js";

const W = 160, H = 96, RED = [200, 40, 40];
/** One colour, as different cameras and programs store it. A file that names no matrix is read by its size, as players do. */
const sources: Record<string, string[]> = {
  "camera.mp4": ["scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,setparams=range=tv:colorspace=bt709", "-c:v", "libx264", "-preset", "ultrafast", "-qp", "0"],
  "untagged.mp4": ["scale=out_color_matrix=bt601:out_range=tv,format=yuv420p,setparams=range=unspecified:colorspace=unknown", "-c:v", "libx264", "-preset", "ultrafast", "-qp", "0"],
  "untagged-hd.mp4": ["scale=1280:768:out_color_matrix=bt709:out_range=tv,format=yuv420p,setparams=range=unspecified:colorspace=unknown", "-c:v", "libx264", "-preset", "ultrafast", "-qp", "0"],
  "action.mp4": ["scale=out_color_matrix=bt709:out_range=pc,format=yuv420p,setparams=range=pc:colorspace=bt709", "-c:v", "libx264", "-preset", "ultrafast", "-qp", "0"],
  "webcam.mp4": ["scale=out_color_matrix=bt601:out_range=tv,format=yuv420p,setparams=range=tv:colorspace=smpte170m", "-c:v", "libx264", "-preset", "ultrafast", "-qp", "0"],
  "phone.mp4": ["scale=out_color_matrix=bt601:out_range=pc,format=yuv420p,setparams=range=pc:colorspace=smpte170m", "-c:v", "libx264", "-preset", "ultrafast", "-qp", "0"],
  // As capture cards store them: the two colours in pairs, and nothing named.
  "capture.avi": ["scale=out_color_matrix=bt601:out_range=tv,format=nv12,setparams=range=unspecified:colorspace=unknown", "-c:v", "rawvideo"],
  "capture-hd.avi": ["scale=1280:768:out_color_matrix=bt709:out_range=tv,format=nv12,setparams=range=unspecified:colorspace=unknown", "-c:v", "rawvideo"],
  "photo.jpg": ["scale=out_color_matrix=bt601:out_range=pc,format=yuvj420p", "-q:v", "1", "-frames:v", "1"],
  "logo.png": ["format=rgb24", "-frames:v", "1"],
};
const stored: Record<string, MediaAsset["color"]> = {
  "camera.mp4": { read: 6 }, "untagged.mp4": { matrix: "unknown", read: 6 }, "untagged-hd.mp4": { matrix: "unknown", read: 6 }, "action.mp4": { range: "full", read: 6 },
  "webcam.mp4": { matrix: "smpte170m", read: 6 }, "phone.mp4": { range: "full", matrix: "smpte170m", read: 6 },
};

let dir: string;
const assets = new Map<string, MediaAsset>();
beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "scarlet-video-colors-"));
  for (const [name, [filters, ...output]] of Object.entries(sources)) {
    const path = join(dir, name);
    await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", `color=c=0xC82828:s=${W}x${H}:r=10:d=1,format=gbrp`, "-vf", filters!, ...output, "-y", path]);
    const probe = await probeMedia(path);
    assets.set(name, { id: name, name, path, kind: detectMediaKind(probe), ...probeToAssetFields(probe) });
  }
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const edit = (name: string, transform?: Partial<Transform>) => {
  const project = createProject("Colours", { width: W, height: H, fps: 10 });
  project.media.push(assets.get(name)!);
  const timeline = timelineFromKeepRanges(project.id, name, [{ start: 0, end: 1 }]);
  timeline.tracks[0]!.clips = [makeMediaClip(name, 0, 1, 0, transform && { transform: Transform.parse(transform) })];
  return { project, timeline };
};
/** How far the middle of a picture is from red, read by the standard given. */
const off = (raw: Buffer, [kr, kb]: [number, number], full = false) => {
  const at = (H / 2) * W + W / 2, chroma = W * H + (H / 4) * (W / 2) + W / 4;
  const y = full ? raw[at]! : (raw[at]! - 16) * 255 / 219, scale = full ? 1 : 255 / 224;
  const u = (raw[chroma]! - 128) * scale, v = (raw[chroma + W * H / 4]! - 128) * scale, r = y + 2 * (1 - kr) * v, b = y + 2 * (1 - kb) * u;
  return Math.max(...[r, (y - kr * r - kb * b) / (1 - kr - kb), b].map((value, i) => Math.abs(value - RED[i]!)));
};

/**
 * The file's own pictures as a graphics chip hands them over: the two colours in pairs, and named as the file names them.
 * Made here and not by `format=nv12` in the graph: FFmpeg 7.0 forgets a picture's names there, which no chip does.
 */
const byChip = async (name: string) => {
  const { path } = assets.get(name)!, out = join(dir, `${name}.pairs.mkv`), raw = join(dir, `${name}.pairs`);
  if (existsSync(out)) return out;
  const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", "-i", path, "-f", "rawvideo", "pipe:1"]);
  const [stream] = ((await probeMedia(path)).raw as FfprobeOutput).streams!, w = stream!.width!, h = stream!.height!, quarter = w * h / 4;
  for (let at = 0; at < stdout.length; at += w * h + 2 * quarter) {
    const blue = Buffer.from(stdout.subarray(at + w * h, at + w * h + quarter)), red = Buffer.from(stdout.subarray(at + w * h + quarter, at + w * h + 2 * quarter));
    for (let i = 0; i < quarter; i++) { stdout[at + w * h + 2 * i] = blue[i]!; stdout[at + w * h + 2 * i + 1] = red[i]!; }
  }
  writeFileSync(raw, stdout);
  const named = [["-color_range", stream!.color_range], ["-colorspace", stream!.color_space]].flatMap(([option, value]) => value ? [option!, value] : []);
  await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "rawvideo", "-pixel_format", "nv12", "-video_size", `${w}x${h}`, "-framerate", "10", ...named, "-i", raw,
    "-c:v", "rawvideo", "-allow_raw_vfw", "1", "-y", out]);
  const [made] = ((await probeMedia(out)).raw as FfprobeOutput).streams!;
  expect([made!.pix_fmt, made!.color_range, made!.color_space], name).toEqual(["nv12", stream!.color_range, stream!.color_space]);
  return out;
};

describe("a section FFmpeg draws", () => {
  it.each(Object.keys(sources).flatMap(name => ([["as it is", undefined], ["with round corners", { scale: .8, cornerRadius: .1 }]] as const).map(([how, transform]) => ({ name, how, transform }))),
  )("leaves in the video's colours: $name, $how", async ({ name, transform }) => {
    const { project, timeline } = edit(name, transform), output = join(dir, "section.mkv");
    const built = await buildFilterGraph(project, timeline, { start: 0, end: .5 }, { mediaRoot: dir, pictureOnly: true });
    try { await runCapture(resolveFfmpeg(), ["-v", "error", ...built.args, "-frames:v", "1", "-c:v", "ffv1", "-y", output]); } finally { await built.cleanup(); }
    // Sections are joined under one label, so each has to carry the same one, and mean it.
    const [stream] = ((await probeMedia(output)).raw as FfprobeOutput).streams!;
    expect(stream).toMatchObject({ pix_fmt: "yuv420p", color_range: "tv", color_space: "bt709", color_primaries: "bt709", color_transfer: "bt709" });
    const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", "-i", output, "-f", "rawvideo", "-pix_fmt", "yuv420p", "pipe:1"]);
    expect(off(stdout, [.2126, .0722])).toBeLessThan(6);
  });

  it.each(["camera.mp4", "untagged.mp4", "untagged-hd.mp4", "action.mp4", "webcam.mp4"].flatMap(name =>
    Object.entries<Partial<MediaClip>>({
      "as it is": {}, cropped: { transform: Transform.parse({ cropLeft: .1 }) },
      zooming: { keyframes: [{ time: 0, transform: { scale: 1 }, ease: "linear" }, { time: 1, transform: { scale: 1.4 }, ease: "linear" }] },
    }).map(([how, change]) => ({ name, how, change }))),
  )("keeps its colours when a graphics chip decoded it: $name, $how", async ({ name, change }) => {
    const { project, timeline } = edit(name);
    Object.assign(timeline.tracks[0]!.clips[0]!, change);
    project.media[0] = { ...project.media[0]!, originalPlaybackType: 'video/mp4; codecs="hvc1.1.6.L93.B0"' };
    const built = await buildFilterGraph(project, timeline, { start: 0, end: .5 }, { mediaRoot: dir, pictureOnly: true, decoder: { device: "/dev/dri/renderD128", remaining: [] } });
    try {
      const at = built.args.indexOf("-hwaccel"), args = [...built.args.slice(0, at), ...built.args.slice(at + 4)], file = args.indexOf("-i") + 1;
      expect(built.args.slice(at, at + 3)).toEqual(["-hwaccel", "vaapi", "-hwaccel_device"]);
      expect(args[file]).toBe(assets.get(name)!.path);
      args[file] = await byChip(name);
      const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", ...args, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "yuv420p", "pipe:1"]);
      expect(off(stdout, [.2126, .0722])).toBeLessThan(6);
    } finally { await built.cleanup(); }
  });

  it("knows the layout a chip's pictures are unpacked to", () => {
    expect(["yuv420p", "yuvj420p", "yuv420p10le"].map(layout => unpairedLayout(layout))).toEqual([undefined, undefined, undefined]);
    expect(["yuv420p", "yuvj420p", "yuv420p10le"].map(layout => unpairedLayout(layout, true))).toEqual(["yuv420p", "yuv420p", "yuv420p10le"]);
    expect(["nv12", "nv16", "nv24", "p010le", "p210le", "p416le"].map(layout => unpairedLayout(layout)))
      .toEqual(["yuv420p", "yuv422p", "yuv444p", "yuv420p10le", "yuv422p10le", "yuv444p16le"]);
  });

  it("is a JPEG as every program reads one, when it is one paused picture", async () => {
    for (const name of ["camera.mp4", "photo.jpg"]) {
      const { project, timeline } = edit(name);
      const picture = await renderTimelineFrameFFmpeg(project, timeline, { start: .2, end: .3 }, dir, undefined, W);
      const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", "-i", "pipe:0", "-f", "rawvideo", "-pix_fmt", "yuvj420p", "pipe:1"], { stdin: picture });
      expect(off(stdout, [.299, .114], true), name).toBeLessThan(6);
    }
  });

  it("puts no color note in a PNG, which some programs follow and others don't", async () => {
    const { project, timeline } = edit("camera.mp4");
    const picture = await renderTimelineFrameFFmpeg(project, timeline, { start: .2, end: .3 }, dir, undefined, W, { format: "png" });
    expect(["cICP", "cHRM", "gAMA", "iCCP"].filter(note => picture.includes(note))).toEqual([]);
  });
});

it("records how a recording is stored, and sets apart the sections that used to keep it", () => {
  for (const [name, color] of Object.entries(stored)) expect(assets.get(name)!.color, name).toEqual(color);
  const key = (name: string, color: MediaAsset["color"], previousColors = false) => {
    const { project, timeline } = edit(name);
    project.media[0] = { ...project.media[0]!, hash: "a".repeat(64), color };
    return segmentKey(project, timeline, { start: 0, end: .5 }, { quality: "preview", pictureOnly: true, previousColors });
  };
  const camera = key("camera.mp4", { read: 6 });
  expect(key("camera.mp4", { read: 3 })).toBe(camera);
  for (const color of [{ range: "full" as const }, { matrix: "smpte170m" }, { matrix: "unknown" }]) {
    expect(key("camera.mp4", color)).not.toBe(camera);
    expect(key("camera.mp4", color, true)).toBe(key("camera.mp4", { read: 3 }, true));
  }
  expect(key("photo.jpg", undefined)).not.toBe(key("photo.jpg", undefined, true));
  // Only Linux may have an FFmpeg that drew more than these wrong.
  expect(key("camera.mp4", { read: 6 }, true) === camera).toBe(process.platform !== "linux");
});

it("asks an older FFmpeg for the ink that comes out as the colour meant", () => {
  expect(rec601Ink("#ffffff")).toBe("0xffffff");
  expect(rec601Ink("#80808080")).toMatch(/^0x808080@0\.50/);
  const [r, g, b] = [2, 4, 6].map(i => parseInt(rec601Ink("#C82828").slice(i, i + 2), 16)) as [number, number, number];
  const y = .299 * r + .587 * g + .114 * b, u = (b - y) / 1.772, v = (r - y) / 1.402;
  for (const [i, value] of [y + 1.5748 * v, y - .1873 * u - .4681 * v, y + 1.8556 * u].entries()) expect(Math.abs(value - RED[i]!)).toBeLessThan(1.5);
});
