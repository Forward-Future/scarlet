import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { probeMedia, resolveFfprobe, runCapture } from "@scarlet/render";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Ctx } from "../context.js";
import { ffmpeg } from "../render/ffmpeg.js";
import { cutsIn, pictureCuts } from "./pictureCuts.js";
import type { VideoMedia } from "./pictureReading.js";
import { fullProxyVariants, previewIdentity } from "./previewPictures.js";

const cols = 8, rows = 4, cells = cols * rows;
/** Frames 1/30 s apart whose cells are `grey(frame, cell)`. */
function frames(count: number, grey: (frame: number, cell: number) => number, size = cells) {
  const greys = Array.from({ length: count }, (_, f) => Float32Array.from({ length: size }, (_, c) => grey(f, c)));
  return { greys, times: greys.map((_, f) => 10 + f / 30) };
}
const bits = (cut: { cells: string }) => [...Buffer.from(cut.cells, "base64")].flatMap(b => Array.from({ length: 8 }, (_, i) => (b >> i) & 1)).slice(0, cells);

describe("cutsIn", () => {
  it("finds a switch to another window: much of the picture changes at once and holds either side", async () => {
    // The left half switches from dark to light at frame 10.
    const { greys, times } = frames(20, (f, c) => c % cols < cols / 2 && f >= 10 ? 200 : 20);
    const cuts = await cutsIn(greys, times, cols, rows);
    expect(cuts.map(c => [c.at, c.share])).toEqual([[10.333, 0.5]]);
    expect(bits(cuts[0]!)).toEqual(Array.from({ length: cells }, (_, c) => c % cols < cols / 2 ? 1 : 0));
  });

  it("counts a picture drawn over two frames once", async () => {
    const { greys, times } = frames(20, (f, c) => f >= 11 || (f === 10 && c < cells / 2) ? 200 : 20);
    expect((await cutsIn(greys, times, cols, rows)).map(c => [c.at, c.share])).toEqual([[10.333, 1]]);
  });

  it("finds nothing in a page that scrolls or a game that plays: its cells keep changing", async () => {
    const scroll = frames(30, (f, c) => ((Math.floor(c / cols) + f) % 2) * 120 + 40);
    expect(await cutsIn(scroll.greys, scroll.times, cols, rows)).toEqual([]);
    // A picture that updates every other frame keeps changing too.
    const choppy = frames(30, (f, c) => ((Math.floor(c / cols) + Math.floor(f / 2)) % 2) * 120 + 40);
    expect(await cutsIn(choppy.greys, choppy.times, cols, rows)).toEqual([]);
  });

  it("leaves out a change too small to be more than a pointer, and a change too faint to see", async () => {
    // One cell of 64 by 36 is the size of a pointer.
    const pointer = frames(20, (f, c) => c === 300 && f >= 10 ? 200 : 20, 64 * 36);
    expect(await cutsIn(pointer.greys, pointer.times, 64, 36)).toEqual([]);
    const faint = frames(20, (f) => f >= 10 ? 25 : 20);
    expect(await cutsIn(faint.greys, faint.times, cols, rows)).toEqual([]);
  });

  it("keeps the exact cut time and changed cells across a long run of frames", async () => {
    const { greys, times } = frames(140, f => f < 70 ? 20 : 200);
    const cuts = await cutsIn(greys, times, cols, rows);
    expect(cuts).toEqual([{ at: 12.333, exactAt: 12.333333, share: 1, cells: "/////w==" }]);
  });

  it("can stop while reading a long run of frames", async () => {
    const { greys, times } = frames(140, () => 20);
    const stop = new AbortController();
    const pending = cutsIn(greys, times, cols, rows, stop.signal);
    stop.abort();
    await expect(pending).rejects.toBe(stop.signal.reason);
  });

  it("finds 1- and 2-frame scene flashes at the very start or end of a clip", async () => {
    // 1-frame flash at start (frame 0 is Scene A, frames 1..19 are Scene B).
    const startOne = frames(20, (f) => f === 0 ? 180 : 30);
    expect((await cutsIn(startOne.greys, startOne.times, cols, rows)).map(c => c.at)).toEqual([10.033]);
    // 2-frame flash at end (frames 0..17 are Scene A, frames 18..19 are Scene B).
    const endTwo = frames(20, (f) => f >= 18 ? 190 : 35);
    expect((await cutsIn(endTwo.greys, endTwo.times, cols, rows)).map(c => c.at)).toEqual([10.6]);
    // 1-frame flash at the very last frame (frame 19).
    const endOne = frames(20, (f) => f === 19 ? 190 : 35);
    expect((await cutsIn(endOne.greys, endOne.times, cols, rows)).map(c => c.at)).toEqual([10.633]);
  });

  it("keeps both edges of a single-frame flash in the middle instead of merging them", async () => {
    const flash = frames(20, (f) => f === 10 ? 200 : 30);
    expect((await cutsIn(flash.greys, flash.times, cols, rows)).map(c => [c.at, c.share])).toEqual([
      [10.333, 1],
      [10.367, 1],
    ]);
  });

  it("detects a hard scene cut inside moving B-roll without firing on continuous camera pans", async () => {
    // Scene A moves steadily (+3 grey/frame), hard-cuts at frame 12 to Scene B (also moving steadily +3 grey/frame).
    const movingCut = frames(24, (f, c) => f < 12 ? 30 + (f * 3) + (c % cols) * 4 : 160 + ((f - 12) * 3) + ((cols - 1 - (c % cols)) * 4));
    expect((await cutsIn(movingCut.greys, movingCut.times, cols, rows)).map(c => c.at)).toEqual([10.4]);
    // Fast continuous pan across all frames has uniform high frame-to-frame motion and zero cuts.
    const pan = frames(24, (f, c) => 30 + ((f * 15 + (c % cols) * 20) % 160));
    expect(await cutsIn(pan.greys, pan.times, cols, rows)).toEqual([]);
  });
});

describe("when a recording's picture cuts", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "picture-cuts-"));
    mkdirSync(join(root, "media"));
    mkdirSync(join(root, "proxies"));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const ctx = () => ({
    paths: { root, tmp: join(root, "tmp"), waveforms: () => join(root, "waveforms"), media: () => join(root, "media") },
    log: () => {}, track: <T>(p: Promise<T>) => p, settings: () => ({ render: { hwaccel: "none" } }),
    projectSignal: () => new AbortController().signal, mediaSignal: () => new AbortController().signal,
  }) as unknown as Ctx;
  /** A recording that turns from black to white, or back, at each of `cuts`, by its source's frames. */
  const record = (file: string, rate: string, seconds: number, cuts: number[], filters = "", ...encode: string[]) => ffmpeg(["-f", "lavfi", "-i",
    `color=c=black:s=64x36:r=${rate}:d=${seconds},drawbox=c=white:t=fill:enable='mod(${cuts.map(n => `gte(n,${n})`).join("+")},2)'${filters}`,
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-fps_mode", "passthrough", ...encode, "-y", file]);
  async function imported(name: string): Promise<VideoMedia> {
    const { fps, duration, width, height, hasAlpha } = await probeMedia(join(root, "media", name));
    return { id: "med_1", projectId: "prj_1", kind: "video", path: name, hash: name, fps, duration, width, height, hasAlpha } as VideoMedia;
  }
  /** Each frame's own second, from the file's timestamps. */
  async function frameSeconds(name: string) {
    const { stdout } = await runCapture(resolveFfprobe(), ["-v", "error", "-select_streams", "v:0", "-show_entries", "packet=pts_time:format=start_time",
      "-of", "json", join(root, "media", name)]);
    const { packets, format } = JSON.parse(stdout.toString()) as { packets: { pts_time: string }[]; format: { start_time: string } };
    return packets.map(p => Number(p.pts_time) - Number(format.start_time)).sort((a, b) => a - b);
  }

  it.each<[string, string, string, number, number[], number[], string?, ...string[]]>([
    ["at 23.976 frames a second, after its first minute", "a.mp4", "24000/1001", 76, [240, 1736], [240, 1736]],
    ["at 29.97 frames a second, after its first minute", "b.mp4", "30000/1001", 70, [302, 1953], [302, 1953]],
    ["at 29.97 frames a second, on either side of its first minute", "k.mp4", "30000/1001", 70, [40, 1830, 1876, 1920], [40, 1830, 1876, 1920]],
    ["at 60 frames a second", "c.mp4", "60", 12, [301, 450], [301, 450]],
    ["at 50 frames a second", "d.mp4", "50", 8, [101, 203, 304], [101, 203, 304]],
    ["whose file keeps whole milliseconds", "e.mkv", "30", 8, [100, 161], [100, 161]],
    ["whose rate wanders, as a phone's does", "f.mp4", "30", 12, [100, 211, 305], [100, 211, 305],
      ",settb=1/90000,setpts='round((N/29.97+0.006*sin(N*1.7))*90000)'", "-enc_time_base", "1/90000", "-video_track_timescale", "90000"],
    // A screen recorder's file: a frame now and then, and a burst of them where the screen changes. Its 9th frame is the first of the burst.
    ["that keeps a frame only when the screen changes", "g.mp4", "60", 12, [301], [9], ",select='not(mod(n,37))+between(n,301,305)'"],
    // Its second minute is read from a still part on: the first picture of that is the one on screen, not the one that ends it.
    ["that stands still from one minute into the next", "j.mp4", "10", 80, [700], [501], ",select='not(between(n,501,699))'"],
  ])("gives the new picture's first frame its own second in a recording %s", async (_, name, rate, seconds, cuts, frames, filters, ...encode) => {
    await record(join(root, "media", name), rate, seconds, cuts, filters, ...encode);
    const at = await frameSeconds(name);
    const found = await pictureCuts(ctx(), await imported(name), {}, { waitMs: 60_000 });
    expect(found).toMatchObject({ done: true });
    expect(found.cuts.map(c => c.exactAt)).toEqual(frames.map(n => expect.closeTo(at[n]!, 5)));
    expect(found.cuts.map(c => c.at)).toEqual(frames.map(n => expect.closeTo(at[n]!, 3)));
  });

  it("gives it the recording's second when its preview copy is read", async () => {
    // The recording's sound starts 10 ms before its picture, which its copy leaves out. The copy turns white later, which says it was read.
    const picture = join(root, "picture.mp4");
    await record(picture, "60", 6, [97]);
    await ffmpeg(["-itsoffset", "0.01", "-i", picture, "-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono", "-t", "6", "-c:v", "copy", "-c:a", "aac", "-y", join(root, "media", "h.mp4")]);
    const media = await imported("h.mp4"), at = await frameSeconds("h.mp4");
    expect(at[0]).toBeCloseTo(0.01, 4);
    const { local } = await previewIdentity(join(root, "media"), media);
    await record(fullProxyVariants(join(root, "proxies"), [local], media.height, media.width)[0]!.file, "60", 6, [101]);
    const { cuts } = await pictureCuts(ctx(), media, {}, { waitMs: 60_000 });
    expect(cuts.map(c => c.exactAt)).toEqual([expect.closeTo(at[101]!, 5)]);
  });

  it("reads a damaged recording, whose errors land among its frames' seconds in FFmpeg's log", async () => {
    const file = join(root, "media", "i.mp4");
    await ffmpeg(["-f", "lavfi", "-i", "color=c=0x404040:s=320x180:r=60:d=4,noise=alls=8:allf=t,negate=enable='gte(n,60)'",
      "-c:v", "libx264", "-preset", "ultrafast", "-g", "60", "-pix_fmt", "yuv420p", "-y", file]);
    const bytes = readFileSync(file);
    for (let i = 0; i < 200; i++) bytes.write("damaged", Math.floor(bytes.length * (0.4 + 0.55 * i / 200)));
    writeFileSync(file, bytes);
    const found = await pictureCuts(ctx(), await imported("i.mp4"), {}, { waitMs: 60_000 });
    expect(found).toMatchObject({ done: true, readSeconds: 4 });
    expect(found.cuts[0]?.exactAt).toBeCloseTo(1, 5);
  });
});
