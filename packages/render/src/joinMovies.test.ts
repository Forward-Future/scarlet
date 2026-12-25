import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { resolveFfmpeg, resolveFfprobe, runCapture, spawnStats } from "./exec.js";
import { ambientViewingOf } from "./hdrExport.js";
import { joinMovies, setMp4AmbientViewing, soundLasts } from "./joinMovies.js";
import { probeMedia } from "./probe.js";
import { makeProxy } from "./proxy.js";
import { assembleSegments } from "./segments.js";

let dir: string;
const fps = 30000 / 1001, sampleRate = 48000;
const ffmpeg = (...args: string[]) => runCapture(resolveFfmpeg(), ["-v", "error", "-y", ...args]);

/** Pictures of `frames` frames each, all of them `times` over, and one continuous soundtrack. */
async function parts(name: string, frames: number[], encoder: string[], size = "160x90", times = 1) {
  const files = await Promise.all(frames.map(async (count, i) => {
    const file = path.join(dir, `${name}-${i}.mp4`);
    await ffmpeg("-f", "lavfi", "-i", `testsrc2=s=${size}:r=30000/1001,hue=h=${i * 70}`, "-frames:v", String(count), "-pix_fmt", "yuv420p", ...encoder, file);
    return file;
  }));
  const again = <T>(values: T[]) => Array.from({ length: times }, () => values).flat();
  const pictureDurations = again(frames.map(count => count / fps)), sound = path.join(dir, name + ".m4a");
  const samples = Math.round(pictureDurations.reduce((sum, n) => sum + n, 0) * sampleRate);
  await ffmpeg("-f", "lavfi", "-i", `aevalsrc=0.4*sin(2*PI*(200+90*t)*t):s=${sampleRate}`, "-af", `atrim=end_sample=${samples}`, "-ac", "2",
    "-c:a", "aac", "-movie_timescale", String(sampleRate), sound);
  return { files: again(files), audio: { file: sound, pictureDurations, sampleRate } };
}

const packets = async (file: string) => {
  const { stdout } = await runCapture(resolveFfprobe(), ["-v", "error", "-show_packets", "-show_entries", "packet=stream_index,pts,dts,duration,flags", "-of", "json", file]);
  const all = JSON.parse(stdout.toString()).packets as { stream_index: number; dts: number }[];
  return all.sort((a, b) => a.stream_index - b.stream_index || a.dts - b.dts);
};
/** What a player is told of the pictures and the sound. FFmpeg repeats an encoder's settings in every section, which adds a few bytes. */
const described = async (file: string) => {
  const { stdout } = await runCapture(resolveFfprobe(), ["-v", "error", "-show_streams", "-of", "json", file]);
  return (JSON.parse(stdout.toString()).streams as Record<string, unknown>[]).map(({ bit_rate: _, ...stream }) => stream);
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

it.each([[false, "stco"], [true, "co64"]])("joins an export of many sections from disk to disk, just as FFmpeg copies them (over 4 GB: %s)", async (wide, places) => {
  const { files, audio } = await parts("export-" + places, [60, 75, 122], ["-c:v", "libx264", "-preset", "fast", "-bf", "3", "-g", "48"], undefined, 12);
  const here = path.join(dir, "export-here.mp4"), there = path.join(dir, "export-there.mp4");
  await assembleSegments(files, there, { deliveryFps: fps, completedAudio: audio });
  const before = spawnStats.ffmpeg;
  if (wide) await joinMovies(files, audio, here, { large: true, wide, checkAvc: true });
  else await assembleSegments(files, here, { deliveryFps: fps, completedAudio: audio, joinHere: "export", checkAvc: true });
  expect(spawnStats.ffmpeg).toBe(before);
  expect(await described(here)).toEqual(await described(there));
  expect(await packets(here)).toEqual(await packets(there));
  expect(await decoded(here)).toEqual(await decoded(there));
  const bytes = await fs.readFile(here);
  expect(bytes.indexOf(places)).toBeGreaterThan(bytes.indexOf("moov"));
  expect(bytes.indexOf(places)).toBeLessThan(bytes.indexOf("mdat"));
}, 120_000);

it("joins a whole preview of over 32 sections from disk to disk, just as FFmpeg copies them", async () => {
  const { files, audio } = await parts("whole", [60, 75, 122], ["-c:v", "libx264", "-preset", "fast", "-bf", "3", "-g", "48"], undefined, 12);
  const here = path.join(dir, "whole-here.mp4"), there = path.join(dir, "whole-there.mp4");
  await assembleSegments(files, there, { deliveryFps: fps, completedAudio: audio });
  const before = spawnStats.ffmpeg;
  await assembleSegments(files, here, { deliveryFps: fps, completedAudio: audio, joinHere: true });
  expect(spawnStats.ffmpeg).toBe(before);
  expect(await described(here)).toEqual(await described(there));
  expect(await packets(here)).toEqual(await packets(there));
  expect(await decoded(here)).toEqual(await decoded(there));

  // One damaged section: FFmpeg copies the preview, as it did before.
  const cut = path.join(dir, "whole-cut.mp4");
  await fs.writeFile(cut, (await fs.readFile(files[1]!)).subarray(0, -500));
  const damaged = files.with(20, cut);
  await expect(joinMovies(damaged, audio, here)).rejects.toThrow("without FFmpeg");
  const fallback = spawnStats.ffmpeg;
  await assembleSegments(damaged, here, { deliveryFps: fps, completedAudio: audio, joinHere: true });
  await assembleSegments(damaged, there, { deliveryFps: fps, completedAudio: audio });
  expect(spawnStats.ffmpeg).toBe(fallback + 2);
  expect(await fs.readFile(here)).toEqual(await fs.readFile(there));
}, 120_000);

it("keeps every picture of a long preview on its own frame", async () => {
  // FFmpeg adds these lengths up in whole microseconds, and its pictures come a little sooner with every section.
  const { files, audio } = await parts("frames", [20, 25, 31], ["-c:v", "libx264", "-preset", "ultrafast", "-bf", "0"], undefined, 12);
  const output = path.join(dir, "frames-out.mp4");
  await assembleSegments(files, output, { completedAudio: audio, joinHere: true });
  const pictures = (await packets(output)).filter(packet => packet.stream_index === 0);
  expect(pictures.map(packet => packet.dts)).toEqual(Array.from({ length: 12 * 76 }, (_, i) => i * 1001));
}, 60_000);

it("stops between groups of sections when a whole preview is cancelled", async () => {
  const { files, audio } = await parts("stopped", [5, 5], ["-c:v", "libx264", "-preset", "ultrafast"], undefined, 50);
  const controller = new AbortController(), reason = new Error("The editor moved on."), output = path.join(dir, "stopped-out.mp4");
  const before = spawnStats.ffmpeg, real = fs.open.bind(fs);
  let opened = 0;
  const open = vi.spyOn(fs, "open").mockImplementation(async (...args) => {
    if (++opened === 1) controller.abort(reason);
    return real(...args);
  });
  syncBuiltinESMExports();
  try {
    await expect(assembleSegments(files, output, { completedAudio: audio, joinHere: true, signal: controller.signal })).rejects.toBe(reason);
  } finally {
    open.mockRestore();
    syncBuiltinESMExports();
  }
  expect(opened).toBeGreaterThan(0);
  expect(opened).toBeLessThan(files.length);
  expect(spawnStats.ffmpeg).toBe(before);
  await expect(fs.stat(output)).rejects.toThrow();
}, 60_000);

it("joins an HDR export with everything a screen needs to know of its colours", async context => {
  const encoders = (await ffmpeg("-hide_banner", "-encoders")).stdout.toString();
  if (!encoders.includes(" libx265 ")) context.skip();
  const colours = "colorprim=bt2020:transfer=smpte2084:colormatrix=bt2020nc";
  const { files, audio } = await parts("hdr", [24, 30, 31], ["-pix_fmt", "yuv420p10le", "-c:v", "libx265", "-preset", "ultrafast", "-tag:v", "hvc1",
    "-color_primaries", "bt2020", "-color_trc", "smpte2084", "-colorspace", "bt2020nc", "-color_range", "tv",
    "-x265-params", `log-level=error:pools=2:${colours}:master-display=G(13250,34500)B(7500,3000)R(34000,16000)WP(15635,16450)L(10000000,1):max-cll=1000,400`]);
  const here = path.join(dir, "hdr-here.mp4"), there = path.join(dir, "hdr-there.mp4");
  await assembleSegments(files, there, { deliveryFps: fps, completedAudio: audio });
  const before = spawnStats.ffmpeg;
  await assembleSegments(files, here, { deliveryFps: fps, completedAudio: audio, joinHere: "export" });
  expect(spawnStats.ffmpeg).toBe(before);
  expect(await described(here)).toEqual(await described(there));
  expect(await packets(here)).toEqual(await packets(there));
  expect(await decoded(here)).toEqual(await decoded(there));
}, 120_000);

it("leaves an export with a section that is cut short while it is read to FFmpeg, and stops for one that is cancelled", async () => {
  const { files, audio } = await parts("short", [30, 30, 30], ["-c:v", "libx264", "-preset", "ultrafast", "-bf", "0"]);
  const cut = path.join(dir, "short-cut.mp4"), output = path.join(dir, "short-out.mp4");
  await fs.copyFile(files[1]!, cut);
  const refused = expect(joinMovies([files[0]!, cut, files[2]!], audio, output, { large: true })).rejects.toThrow("without FFmpeg");
  await fs.truncate(cut, (await fs.stat(cut)).size - 500);
  await refused;
  const reason = new Error("The export was stopped.");
  await expect(assembleSegments(files, output, { completedAudio: audio, joinHere: "export", signal: AbortSignal.abort(reason) })).rejects.toBe(reason);
}, 60_000);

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
  // The same movie with 65 MB of unused space after it is more than it should hold in memory at once. It is copied from disk.
  const huge = path.join(dir, "huge.mp4"), movie = await fs.readFile(small.files[1]!), space = Buffer.from("....free");
  space.writeUInt32BE(65 * 1024 * 1024);
  await fs.writeFile(huge, Buffer.concat([movie, space]));
  await fs.truncate(huge, movie.length + 65 * 1024 * 1024);
  const whole = vi.spyOn(fs, "readFile");
  syncBuiltinESMExports();
  try {
    await joinMovies([small.files[0]!, huge], small.audio, output);
    expect(whole).not.toHaveBeenCalled();
  } finally {
    whole.mockRestore();
    syncBuiltinESMExports();
  }
  expect((await packets(output)).filter(packet => packet.stream_index === 0)).toHaveLength(60);
  // Two tracks in one file, as an ordinary recording has.
  const recording = path.join(dir, "recording.mp4");
  await ffmpeg("-i", small.files[0]!, "-i", small.audio.file, "-map", "0:v", "-map", "1:a", "-c", "copy", recording);
  const before = spawnStats.ffmpeg;
  await assembleSegments([recording, small.files[1]!], output, { completedAudio: small.audio, joinHere: "export", checkAvc: true });
  expect(spawnStats.ffmpeg).toBe(before + 1);
  expect((await packets(output)).filter(packet => packet.stream_index === 0)).toHaveLength(60);
}, 120_000);

it("stops for a cancelled preview instead of starting FFmpeg", async () => {
  const { files, audio } = await parts("cancelled", [30, 30], ["-c:v", "libx264", "-preset", "ultrafast"]);
  const before = spawnStats.ffmpeg, reason = new Error("The editor moved on.");
  await expect(assembleSegments(files, path.join(dir, "cancelled-out.mp4"), { completedAudio: audio, joinHere: true, signal: AbortSignal.abort(reason) })).rejects.toBe(reason);
  expect(spawnStats.ffmpeg).toBe(before);
});

it("stamps and replaces amve on HEVC MP4s (tail and faststart), preserves it through joinMovies, and strips it from SDR proxies", async () => {
  const amveA = "002fe9a03d134042";
  const amveB = "0007a1203d134042";
  const makeHevc = async (name: string, faststart: boolean, withAudio = false) => {
    const file = path.join(dir, name);
    await ffmpeg(
      "-f", "lavfi", "-i", "color=c=0x808080:s=160x90:r=30000/1001",
      ...(withAudio ? ["-f", "lavfi", "-i", "sine=f=440:r=48000"] : []),
      "-frames:v", "15",
      "-vf", "format=yuv420p10le,setparams=range=tv:colorspace=bt2020nc:color_primaries=bt2020:color_trc=arib-std-b67",
      "-c:v", "libx265", "-preset", "ultrafast", "-profile:v", "main10", "-tag:v", "hvc1", "-x265-params", "log-level=error:bframes=0",
      "-color_primaries", "bt2020", "-color_trc", "arib-std-b67", "-colorspace", "bt2020nc", "-color_range", "tv",
      "-video_track_timescale", "48000", "-movie_timescale", "48000",
      ...(withAudio ? ["-c:a", "aac", "-shortest"] : []),
      ...(faststart ? ["-movflags", "+faststart"] : []),
      file,
    );
    return file;
  };
  for (const [name, faststart, withAudio] of [["tail.mp4", false, false], ["fast.mp4", true, true]] as const) {
    const file = await makeHevc(name, faststart, withAudio);
    expect(ambientViewingOf(await probeMedia(file))).toBeUndefined();
    await setMp4AmbientViewing(file, amveA);
    expect(ambientViewingOf(await probeMedia(file))).toBe(amveA);
    const once = await fs.readFile(file);
    await setMp4AmbientViewing(file, amveA);
    expect((await fs.readFile(file)).equals(once)).toBe(true);
    // Decode every frame to confirm chunk offsets stayed valid after shifting moov.
    const decoded = await ffmpeg("-i", file, "-f", "null", "-");
    expect(decoded.code).toBe(0);
    await setMp4AmbientViewing(file, amveB);
    expect(ambientViewingOf(await probeMedia(file))).toBe(amveB);
    expect((await fs.readFile(file)).length).toBe(once.length);
  }
  // Two stamped HEVC sections join directly via joinMovies and keep amve.
  const s1 = await makeHevc("s1.mp4", false), s2 = await makeHevc("s2.mp4", false);
  await setMp4AmbientViewing(s1, amveA);
  await setMp4AmbientViewing(s2, amveA);
  const audio = path.join(dir, "hevc-audio.mp4");
  await ffmpeg("-f", "lavfi", "-i", "sine=f=440:r=48000:d=1", "-c:a", "aac", "-ar", "48000", "-ac", "2", "-movie_timescale", "48000", audio);
  const joined = path.join(dir, "hevc-joined.mp4");
  await joinMovies([s1, s2], { file: audio, pictureDurations: [15 / fps, 15 / fps], sampleRate }, joined);
  expect(ambientViewingOf(await probeMedia(joined))).toBe(amveA);
  // Non-HEVC files are left untouched.
  const avc = path.join(dir, "avc.mp4");
  await ffmpeg("-f", "lavfi", "-i", "color=c=black:s=64x64:r=10", "-frames:v", "5", "-c:v", "libx264", "-pix_fmt", "yuv420p", avc);
  const avcBefore = await fs.readFile(avc);
  await setMp4AmbientViewing(avc, amveA);
  expect((await fs.readFile(avc)).equals(avcBefore)).toBe(true);
  // Tone-mapping an HLG clip with amve to an SDR proxy drops amve.
  const sdrProxy = path.join(dir, "hevc-proxy.mp4");
  await makeProxy(s1, sdrProxy, { height: 90, hwaccel: "none" });
  expect(ambientViewingOf(await probeMedia(sdrProxy))).toBeUndefined();
}, 60_000);
