import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { resolveFfmpeg, resolveFfprobe, runCapture, spawnStats } from "./exec.js";
import { joinMovies, soundLasts } from "./joinMovies.js";
import { assembleSegments } from "./segments.js";

let dir: string;
const fps = 30000 / 1001, sampleRate = 48000;
const ffmpeg = (...args: string[]) => runCapture(resolveFfmpeg(), ["-v", "error", "-y", ...args]);

/** Pictures of `frames` frames each, and one continuous soundtrack over all of them. */
async function parts(name: string, frames: number[], encoder: string[], size = "160x90") {
  const files = await Promise.all(frames.map(async (count, i) => {
    const file = path.join(dir, `${name}-${i}.mp4`);
    await ffmpeg("-f", "lavfi", "-i", `testsrc2=s=${size}:r=30000/1001,hue=h=${i * 70}`, "-frames:v", String(count), "-pix_fmt", "yuv420p", ...encoder, file);
    return file;
  }));
  const pictureDurations = frames.map(count => count / fps), sound = path.join(dir, name + ".m4a");
  const samples = Math.round(pictureDurations.reduce((sum, n) => sum + n, 0) * sampleRate);
  await ffmpeg("-f", "lavfi", "-i", `aevalsrc=0.4*sin(2*PI*(200+90*t)*t):s=${sampleRate}`, "-af", `atrim=end_sample=${samples}`, "-ac", "2",
    "-c:a", "aac", "-movie_timescale", String(sampleRate), sound);
  return { files, audio: { file: sound, pictureDurations, sampleRate } };
}

const packets = async (file: string) => {
  const { stdout } = await runCapture(resolveFfprobe(), ["-v", "error", "-show_packets", "-show_entries", "packet=stream_index,pts,dts,duration,flags", "-of", "json", file]);
  const all = JSON.parse(stdout.toString()).packets as { stream_index: number; dts: number }[];
  return all.sort((a, b) => a.stream_index - b.stream_index || a.dts - b.dts);
};
const decoded = async (file: string) => (await ffmpeg("-i", file, "-map", "0:v", "-map", "0:a", "-fps_mode", "passthrough", "-f", "framehash", "-hash", "md5", "-"))
  .stdout.toString().split("\n").filter(line => /^[01],/.test(line)).sort();

beforeAll(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), "scarlet-join-")); });
afterAll(async () => { await fs.rm(dir, { recursive: true, force: true }); });

it.each([
  ["as a hardware encoder orders them", [60, 75, 1, 122], ["-c:v", "libx264", "-preset", "ultrafast", "-bf", "0", "-g", "16"]],
  ["reordered by the software encoder", [60, 75, 122], ["-c:v", "libx264", "-preset", "fast", "-bf", "3", "-g", "48"]],
])("joins pictures %s with their sound, just as FFmpeg copies them", async (name, frames, encoder) => {
  const { files, audio } = await parts(name.slice(0, 2), frames, encoder);
  const here = path.join(dir, "here.mp4"), there = path.join(dir, "there.mp4");
  await assembleSegments(files, there, { deliveryFps: fps, completedAudio: audio });
  const before = spawnStats.ffmpeg;
  await assembleSegments(files, here, { deliveryFps: fps, completedAudio: audio, joinHere: true });
  expect(spawnStats.ffmpeg).toBe(before);
  expect(await packets(here)).toEqual(await packets(there));
  expect(await decoded(here)).toEqual(await decoded(there));
  const bytes = await fs.readFile(here);
  expect(bytes.indexOf("moov")).toBeGreaterThan(0);
  expect(bytes.indexOf("moov")).toBeLessThan(bytes.indexOf("mdat"));
}, 120_000);

it("reads how long a soundtrack plays as ffprobe does", async () => {
  const probed = async (file: string) => {
    const { stdout } = await runCapture(resolveFfprobe(), ["-v", "error", "-select_streams", "a:0", "-show_entries", "stream=start_pts,time_base,duration_ts", "-of", "json", file]);
    return JSON.parse(stdout.toString()).streams[0];
  };
  for (const [rate, channels, samples] of [[48000, 2, 1], [48000, 2, 1024], [48000, 1, 1025], [44100, 2, 2047], [48000, 2, 144_017], [44100, 1, 96_000]] as const) {
    const file = path.join(dir, `lasts-${rate}-${channels}-${samples}.m4a`);
    await ffmpeg("-f", "lavfi", "-i", `aevalsrc=0.4*sin(2*PI*330*t):s=${rate}`, "-af", `atrim=end_sample=${samples}`, "-ac", String(channels),
      "-c:a", "aac", "-movie_timescale", String(rate), file);
    expect(await probed(file)).toEqual({ start_pts: 0, time_base: `1/${rate}`, duration_ts: samples });
    expect(await soundLasts(file, rate, samples)).toBe(true);
    expect(await soundLasts(file, rate, samples + 1)).toBe(false);
    expect(await soundLasts(file, rate, samples - 1)).toBe(false);
    expect(await soundLasts(file, rate + 1, samples)).toBe(false);
    // The end of its packets is missing.
    await fs.truncate(file, (await fs.stat(file)).size - 1);
    await expect(soundLasts(file, rate, samples)).rejects.toThrow();
  }
  const picture = path.join(dir, "lasts.mp4"), wav = path.join(dir, "lasts.wav");
  await ffmpeg("-f", "lavfi", "-i", "testsrc2=s=160x90:r=30", "-frames:v", "30", "-pix_fmt", "yuv420p", "-c:v", "libx264", "-video_track_timescale", "48000", "-movie_timescale", "48000", "-bf", "0", picture);
  expect(await soundLasts(picture, 48000, 48000)).toBe(false);
  await ffmpeg("-f", "lavfi", "-i", "anullsrc=r=48000", "-t", "1", wav);
  await expect(soundLasts(wav, 48000, 48000)).rejects.toThrow();
});

it("leaves what it can't join to FFmpeg", async () => {
  const encoder = ["-c:v", "libx264", "-preset", "ultrafast", "-bf", "0"];
  const [small, large] = [await parts("small", [30, 30], encoder), await parts("large", [30], encoder, "320x180")];
  const output = path.join(dir, "output.mp4");
  await expect(joinMovies([small.files[0]!, large.files[0]!], small.audio, output)).rejects.toThrow("without FFmpeg");
  const cut = path.join(dir, "cut.mp4");
  await fs.writeFile(cut, (await fs.readFile(small.files[1]!)).subarray(0, 4000));
  await expect(joinMovies([small.files[0]!, cut], small.audio, output)).rejects.toThrow("without FFmpeg");
  await expect(joinMovies(small.files, { ...small.audio, sampleRate: 44100 }, output)).rejects.toThrow("without FFmpeg");
  // A whole preview is long, and nobody waits for it.
  await expect(joinMovies(Array(200).fill(small.files[0]!), { ...small.audio, pictureDurations: Array(200).fill(1) }, output)).rejects.toThrow("without FFmpeg");
  // The same movie with 65 MB of unused space after it is more than it should hold in memory at once.
  const huge = path.join(dir, "huge.mp4"), movie = await fs.readFile(small.files[1]!), space = Buffer.from("....free");
  space.writeUInt32BE(65 * 1024 * 1024);
  await fs.writeFile(huge, Buffer.concat([movie, space]));
  await fs.truncate(huge, movie.length + 65 * 1024 * 1024);
  await expect(joinMovies([small.files[0]!, huge], small.audio, output)).rejects.toThrow("without FFmpeg");
  // Two tracks in one file, as an ordinary recording has.
  const recording = path.join(dir, "recording.mp4");
  await ffmpeg("-i", small.files[0]!, "-i", small.audio.file, "-map", "0:v", "-map", "1:a", "-c", "copy", recording);
  const before = spawnStats.ffmpeg;
  await assembleSegments([recording, small.files[1]!], output, { completedAudio: small.audio, joinHere: true });
  expect(spawnStats.ffmpeg).toBe(before + 1);
  expect((await packets(output)).filter(packet => packet.stream_index === 0)).toHaveLength(60);
}, 120_000);

it("stops for a cancelled preview instead of starting FFmpeg", async () => {
  const { files, audio } = await parts("cancelled", [30, 30], ["-c:v", "libx264", "-preset", "ultrafast"]);
  const before = spawnStats.ffmpeg, reason = new Error("The editor moved on.");
  await expect(assembleSegments(files, path.join(dir, "cancelled-out.mp4"), { completedAudio: audio, joinHere: true, signal: AbortSignal.abort(reason) })).rejects.toBe(reason);
  expect(spawnStats.ffmpeg).toBe(before);
}, 60_000);
