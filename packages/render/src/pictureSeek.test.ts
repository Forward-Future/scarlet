import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { resolveFfmpeg, runCapture, spawnStats } from "./exec.js";
import { onScreenSeek, sampledInput, standsStill, timedHolds } from "./pictureSeek.js";
import { probeMedia } from "./probe.js";

let dir: string;
beforeAll(async () => { dir = await mkdtemp(join(tmpdir(), "scarlet-picture-seek-")); });
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });
const make = (file: string, seconds: number, ...encode: string[]) => runCapture(resolveFfmpeg(), ["-v", "error", "-y", "-f", "lavfi", "-i", `testsrc2=s=64x36:r=30:d=${seconds}`,
  ...encode, "-c:v", "libx264", "-preset", "ultrafast", "-bf", "2", "-g", "300", "-sc_threshold", "0", "-pix_fmt", "yuv420p", file]);

it("finds the key picture that what is on screen is drawn from, once for each file as it is", async () => {
  // Nothing is written from 1 to 6 s. The key picture at 6 s is stored under a time from before that.
  const file = join(dir, "still.mp4"), paused = ["-vf", "select='not(between(t,1.001,5.999))'", "-fps_mode", "passthrough", "-force_key_frames", "6"];
  await make(file, 8, ...paused);
  const looks = async (at: number) => {
    const before = spawnStats.ffprobe, read = await onScreenSeek(file, at);
    return { ...read, looks: spawnStats.ffprobe - before };
  };
  expect(await looks(4)).toEqual({ from: 0, lead: 4, looks: expect.any(Number) });
  expect(await looks(6.5)).toEqual({ from: expect.closeTo(6, 3), lead: expect.closeTo(0.5, 3), looks: 1 });
  expect(await looks(4)).toEqual({ from: 0, lead: 4, looks: 0 });
  // A stream has no index, and a read begins at the next key picture after where it lands: so it starts a little before.
  const stream = join(dir, "camera.ts");
  await make(stream, 8, "-force_key_frames", "3,6");
  const { from, lead } = await onScreenSeek(stream, 5);
  expect(from).toBeGreaterThan(2);
  expect(from).toBeLessThan(3);
  expect(from + lead).toBeCloseTo(5, 6);
  // Another recording in its place is looked at anew.
  await make(file, 8, "-force_key_frames", "2");
  expect(await looks(4)).toEqual({ from: expect.closeTo(2, 3), lead: expect.closeTo(2, 3), looks: 1 });
});

it("tells where a recording that promises a steady rate keeps it", async () => {
  const sound = ["-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=16"];
  const still = async (file: string) => {
    const probe = await probeMedia(join(dir, file)), found: number[] = [];
    for (let second = 0; second < 16; second++) if (await standsStill(probe, { start: second, end: second + 0.9 })) found.push(second);
    return found;
  };
  // A camera's sound starts first, and a seek to the start of its stream comes after its first picture.
  await make(join(dir, "steady.ts"), 16, ...sound, "-c:a", "ac3");
  expect((await probeMedia(join(dir, "steady.ts"))).videoStart).toBeGreaterThan(0);
  await make(join(dir, "steady.mkv"), 16, ...sound, "-c:a", "aac");
  // A disc's stream gives a time to one picture in a few, and the others are a little off.
  const disc = (file: string, ...pictures: string[]) => runCapture(resolveFfmpeg(), ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=64x36:r=30:d=16", ...sound,
    ...pictures, "-c:v", "mpeg2video", "-q:v", "2", "-bf", "2", "-g", "15", "-c:a", "ac3", "-f", "vob", join(dir, file)]);
  await disc("steady.mpg");
  expect(await Promise.all(["steady.ts", "steady.mkv", "steady.mpg"].map(still))).toEqual([[], [], []]);
  const paused = ["-vf", "select='not(between(t,3.001,9.499)+between(t,14.001,14.499))'", "-fps_mode", "passthrough"];
  for (const file of ["paused.ts", "paused.mkv"]) {
    await make(join(dir, file), 16, ...sound, "-c:a", "aac", ...paused);
    expect(await still(file), file).toEqual([3, 4, 5, 6, 7, 8, 9, 14]);
  }
  await disc("paused.mpg", ...paused);
  expect(await still("paused.mpg")).toEqual(expect.arrayContaining([4, 5, 6, 7, 8, 9]));
});

it("doesn't take a movie's index at its word when it counts more pictures than the file has room for", async () => {
  // A phone's pictures come a little early and late, so its index is asked whether one stays up for long.
  const file = join(dir, "phone.mp4"), odd = join(dir, "damaged.mp4");
  await make(file, 4, "-vf", "settb=1/600,setpts='round(N*600/29.98)+mod(N*7,3)'", "-fps_mode", "passthrough", "-enc_time_base", "1:600", "-video_track_timescale", "600");
  const movie = await readFile(file), entry = movie.indexOf("stts") + 12;
  expect(await standsStill(await probeMedia(file), { start: 0, end: 4 })).toBe(false);
  movie.writeUInt32BE(40_000_000, entry);
  await writeFile(odd, movie);
  const probe = await probeMedia(odd), before = process.memoryUsage().arrayBuffers + process.memoryUsage().heapUsed;
  expect(probe.videoFrameCount).toBeGreaterThan(40_000_000 - 1);
  const looked = standsStill({ ...probe, raw: { streams: [{ codec_type: "video", r_frame_rate: "30/1", avg_frame_rate: "2998/100" }] } }, { start: 0, end: 4 });
  expect(await looked).toBe(true);
  expect(process.memoryUsage().arrayBuffers + process.memoryUsage().heapUsed - before).toBeLessThan(50e6);
});

it("keeps the last change of a recording that then stands still, wherever a read of it five times a second starts", async () => {
  // The screen moves for a second, and turns blue at 3 s.
  const file = join(dir, "changed.mkv");
  await make(file, 6, "-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono:d=6", "-vf", "drawbox=color=red:t=fill,drawbox=color=blue:t=fill:enable='gte(t,2.999)',select='lt(t,1)+between(t,2.999,3.001)'",
    "-fps_mode", "passthrough", "-c:a", "pcm_s16le");
  for (const part of [0.05, 0.45, 0.55, 0.65, 0.95]) {
    // The change comes this part of the way from the read's eighth picture to its ninth, and shows on the nearest.
    const start = 3 - (7 + part) / 5, { input, sample } = await sampledInput(file, { start, end: start + 4 }, 5);
    const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", ...input, "-an", "-vf", `${sample},scale=1:1,format=rgb24`, "-f", "rawvideo", "-"]);
    const colours = Array.from({ length: stdout.length / 3 }, (_, i) => stdout[3 * i + 2]! > 128 ? "b" : "r").join(""), red = part < 0.5 ? 7 : 8;
    expect(colours, `${part}`).toBe("r".repeat(red) + "b".repeat(20 - red));
  }
});

it("reads from the moment itself where it can't be looked up, and stops when it is told to", async () => {
  const file = join(dir, "plain.mp4");
  await make(file, 2);
  expect(await onScreenSeek(file, 1, { ffprobePath: join(dir, "no-ffprobe") })).toEqual({ from: 1, lead: 0 });
  expect(await onScreenSeek(join(dir, "gone.mp4"), 1)).toEqual({ from: 1, lead: 0 });
  // A failure isn't remembered.
  expect(await onScreenSeek(file, 1)).toEqual({ from: 0, lead: 1 });
  await expect(onScreenSeek(file, 1.5, { signal: AbortSignal.abort(new Error("Closed.")) })).rejects.toThrow("Closed.");
});

it("gives a held picture its time where FFmpeg forgets the rate, and leaves one whose rate is known", async () => {
  const steps = ["trim=end=1", "settb=AVTB", "setpts=PTS-STARTPTS", "tpad=start_mode=clone:start=6", "tpad=stop_mode=clone:stop=1", "fps=25:round=down", "tpad=stop_mode=clone:stop=3", "setpts=PTS+1/TB", "tpad=stop_mode=clone:stop=2"];
  const timed = timedHolds(steps, 30);
  expect(timed.filter(step => !steps.includes(step))).toEqual([expect.stringContaining("1/(30)/TB"), expect.stringContaining("1/(25)/TB")]);
  expect([timed[4], timed.at(-1)]).toEqual(timed.filter(step => !steps.includes(step)));
  // Where FFmpeg knows the rate, the added step changes no time.
  const times = async (chain: string[]) => (await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "nullsrc=s=16x16:r=30:d=0.4", "-vf", chain.join(","),
    "-fps_mode", "passthrough", "-enc_time_base", "1/1000", "-f", "framecrc", "-"])).stdout.toString().split("\n").filter(line => /^0,/.test(line)).map(line => Number(line.split(",")[2]));
  const expected = [...Array(18).keys()].map(i => Math.round(i * 1000 / 30));
  expect(await times(timedHolds(["setpts=PTS-STARTPTS", "tpad=start_mode=clone:start=4:stop_mode=clone:stop=2"], 30))).toEqual(expected);
});
