import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { ffmpegMajor, resolveFfmpeg, resolveFfprobe, runCapture } from "./exec.js";
import { pictureTimes } from "./pictureTimes.js";
import { probeMedia } from "./probe.js";

let dir: string;
const ff = (...args: string[]) => runCapture(resolveFfmpeg(), ["-v", "error", "-y", ...args]);
/** On a phone's clock of 600 ticks a second: pictures a tick early or late, and some that never came. */
const uneven = "select='not(eq(mod(n,17),5))',settb=1/600,setpts='floor(N*20.4)+mod(N*7,3)'";
const files: Record<string, string[]> = {
  "phone.mov": ["-bf", "0"],
  // Pictures are stored in another order than they are shown in, which takes an edit list.
  "reordered.mp4": ["-bf", "3", "-b_strategy", "0"],
  "index-first.mp4": ["-bf", "2", "-movflags", "+faststart"],
  "no-edit-list.mp4": ["-bf", "2", "-use_editlist", "0"],
};
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "scarlet-picture-times-"));
  for (const [name, options] of Object.entries(files)) {
    await ff("-f", "lavfi", "-i", "testsrc2=s=64x48:r=30:d=3", "-vf", uneven, "-fps_mode", "passthrough", "-enc_time_base", "1/600", "-video_track_timescale", "600",
      "-c:v", "libx264", "-g", "20", ...options, join(dir, name));
  }
  // The sound starts first. The picture's track waits with an empty edit.
  await ff("-f", "lavfi", "-i", "sine=d=4", "-itsoffset", "0.35", "-i", join(dir, "reordered.mp4"), "-map", "1:v", "-map", "0:a", "-c:v", "copy", join(dir, "late.mp4"));
  await ff("-i", join(dir, "phone.mov"), "-c", "copy", "-movflags", "frag_keyframe+empty_moov", join(dir, "fragments.mp4"));
});
afterAll(() => rm(dir, { recursive: true, force: true }));

const read = async (name: string) => pictureTimes(join(dir, name), await probeMedia(join(dir, name)));

it.each([...Object.keys(files), "late.mp4"])("reads from the index when each picture is shown: %s", async name => {
  const { stdout } = await runCapture(resolveFfprobe(), ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=time_base:packet=pts,duration,flags", "-of", "json", join(dir, name)]);
  const { packets, streams } = JSON.parse(stdout.toString()) as { packets: { pts: number; duration: number; flags: string }[]; streams: { time_base: string }[] };
  const shown = packets.filter(packet => !packet.flags.includes("D")).sort((a, b) => a.pts - b.pts), last = shown.at(-1)!;
  const times = (await read(name))!;
  expect(`1/${times.scale}`).toBe(streams[0]!.time_base);
  expect([...times.ticks.slice(0, -1)]).toEqual(shown.map(packet => packet.pts));
  // Older ones (6.1 and 7.0) write and read the last picture's length in ways of their own.
  if ((await ffmpegMajor())! < 8) expect(times.ticks.at(-1)).toBeGreaterThan(last.pts);
  else expect(times.ticks.at(-1)).toBe(last.pts + last.duration);
  expect(times.ticks.length).toBeGreaterThan(80);
});

it("leaves a file alone whose index says less than FFmpeg finds in it", async () => {
  expect(await read("fragments.mp4")).toBeUndefined();
  const whole = await readFile(join(dir, "phone.mov"));
  for (const [name, change] of [
    // A second edit, a slow one, and one that starts between two pictures.
    ["slow.mov", (elst: Buffer) => elst.writeUInt32BE(0x8000, 24)],
    ["between.mov", (elst: Buffer) => elst.writeUInt32BE(7, 20)],
  ] as const) {
    const data = Buffer.from(whole), at = data.indexOf("elst");
    change(data.subarray(at - 4));
    await writeFile(join(dir, name), data);
    expect(await read(name), name).toBeUndefined();
  }
  await writeFile(join(dir, "cut-short.mov"), whole.subarray(0, whole.length - 200));
  expect(await pictureTimes(join(dir, "cut-short.mov"), await probeMedia(join(dir, "phone.mov")))).toBeUndefined();
});

it("reads a file again once it has changed", async () => {
  const file = join(dir, "changing.mov");
  await writeFile(file, await readFile(join(dir, "phone.mov")));
  const before = await read("changing.mov");
  expect(await read("changing.mov")).toBe(before);
  await writeFile(file, await readFile(join(dir, "index-first.mp4")));
  expect(await read("changing.mov")).not.toBe(before);
});
