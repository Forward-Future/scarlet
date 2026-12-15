import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as ffmpeg from "../render/ffmpeg.js";
import { speechActivity } from "@scarlet/render";
import * as diskSpace from "./diskSpace.js";
import { emissionStore, keepDecode, recordingSpeechActivity, recordingWav, removeDecodes } from "./recordingAudio.js";

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "scarlet-recording-audio-")); });
afterEach(async () => { vi.restoreAllMocks(); vi.useRealTimers(); await rm(dir, { recursive: true, force: true }); });
const ctx = () => ({ paths: { tmp: dir, waveforms: () => dir, proxies: () => dir } });
const signal = new AbortController().signal;

/** A 16 kHz WAV where each sample is its own index, behind the LIST chunk FFmpeg writes. */
async function wavAsFfmpeg(target: string, samples: number) {
  const list = Buffer.from("LIST\x04\x00\x00\x00INFO", "latin1");
  const head = Buffer.alloc(36);
  head.write("RIFF", 0); head.write("WAVEfmt ", 8); head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22);
  head.writeUInt32LE(16000, 24); head.writeUInt32LE(32000, 28); head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34);
  const data = Buffer.alloc(8 + samples * 2);
  data.write("data", 0); data.writeUInt32LE(samples * 2, 4);
  for (let i = 0; i < samples; i++) data.writeInt16LE(i % 30000, 8 + i * 2);
  await writeFile(target, Buffer.concat([head, list, data]));
}

/** Every recording decodes to three seconds, or to as many samples as asked. */
const decodeAsFfmpeg = (samples = 3 * 16000) =>
  vi.spyOn(ffmpeg, "extractWav").mockImplementation((_file, target) => wavAsFfmpeg(target, samples));

it("decodes a recording once for every reader and cuts windows from that decode", async () => {
  const source = join(dir, "interview.mp4");
  await writeFile(source, "recording");
  const decode = decodeAsFfmpeg();
  const [first, second] = await Promise.all([recordingWav(ctx(), "p", "med_1", source, signal), recordingWav(ctx(), "p", "med_1", source, signal)]);
  expect(decode).toHaveBeenCalledTimes(1);
  expect(first.wav).toBe(second.wav);
  expect(first.samples).toBe(48000);
  // Half a second from 1 s: samples 16000 to 23999.
  const pcm = await first.pcm(1, 1.5);
  expect([pcm.length, pcm[0], pcm.at(-1)]).toEqual([8000, 16000, 23999]);
  // Past the end reads what there is.
  expect((await first.pcm(2.5, 9)).length).toBe(8000);
  const window = join(dir, "window.wav");
  await first.writeWindow(window, 1, 2);
  const bytes = await readFile(window);
  expect(bytes.length).toBe(44 + 32000);
  expect([bytes.toString("latin1", 0, 4), bytes.toString("latin1", 36, 40), bytes.readUInt32LE(24), bytes.readUInt32LE(40)]).toEqual(["RIFF", "data", 16000, 32000]);
  expect([bytes.readInt16LE(44), bytes.readInt16LE(44 + 31998)]).toEqual([16000, 31999 % 30000]);
  first.release(); second.release();
});

it("shares emissions across directory aliases while keeping different audio streams separate", async () => {
  const media = join(dir, "media");
  const alias = join(dir, "linked-media");
  await mkdir(media);
  await symlink(media, alias, "junction");
  const source = join(media, "interview.wav"), otherPath = join(alias, "interview.wav");
  await writeFile(source, "recording");
  const store = await emissionStore(ctx(), "p", source, { audioTrack: 1 });
  expect(await emissionStore(ctx(), "p", otherPath, { audioTrack: 1 })).toBe(store);
  expect(await emissionStore(ctx(), "p", otherPath, { audioTrack: 0 })).not.toBe(store);
});

it("keeps the decode for the next reader, then removes it once nobody has read it for two minutes", async () => {
  vi.useFakeTimers();
  const source = join(dir, "interview.mp4");
  await writeFile(source, "recording");
  const decode = decodeAsFfmpeg();
  const decoded = async () => (await readdir(dir)).filter(name => name.startsWith("recording-"));
  const page = await recordingWav(ctx(), "p", "med_1", source, signal);
  page.release();
  await vi.advanceTimersByTimeAsync(60_000);
  const next = await recordingWav(ctx(), "p", "med_1", source, signal);
  expect(decode).toHaveBeenCalledTimes(1);
  next.release();
  next.release();
  await vi.advanceTimersByTimeAsync(119_000);
  expect(await decoded()).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(2_000);
  await vi.waitFor(async () => expect(await decoded()).toEqual([]));
  // A replaced recording is another decode, and another emission store.
  const before = await emissionStore(ctx(), "p", source);
  expect(await emissionStore(ctx(), "p", source)).toBe(before);
  await writeFile(source, "a different recording");
  expect(await emissionStore(ctx(), "p", source)).not.toBe(before);
  (await recordingWav(ctx(), "p", "med_1", source, signal)).release();
  expect(decode).toHaveBeenCalledTimes(2);
});

/** Footage many times the size of its three-second decode, and a library with a folder for its playback copies. */
async function footage(name = "camera.mp4") {
  const source = join(dir, name), tmp = join(dir, "tmp"), proxies = join(dir, "proxies");
  await mkdir(tmp, { recursive: true });
  await mkdir(proxies, { recursive: true });
  await writeFile(source, "footage");
  await truncate(source, 4_000_000);
  vi.spyOn(diskSpace, "freeDiskBytes").mockResolvedValue(undefined);
  const library = { paths: { tmp, waveforms: () => dir, proxies: () => proxies }, log: vi.fn() };
  return { source, library, kept: async () => (await readdir(proxies)).map(file => join(proxies, file)), scratch: () => readdir(tmp) };
}

it("keeps the decode of footage for every later read, and lets a replaced recording's go", async () => {
  vi.useFakeTimers();
  const { source, library, kept, scratch } = await footage();
  const decode = decodeAsFfmpeg();
  const first = await recordingWav(library, "p", "med_1", source, signal);
  expect([await kept(), await scratch()]).toEqual([[first.wav], []]);
  first.release();
  // Long after its last reader, as after a restart, the file is all that says it was decoded.
  await vi.advanceTimersByTimeAsync(130_000);
  const later = await recordingWav(library, "p", "med_1", source, signal);
  expect([(await later.pcm(1, 1.5))[0], later.samples]).toEqual([16000, 48000]);
  expect(decode).toHaveBeenCalledTimes(1);
  later.release();
  // One a full disk or a power cut left short is decoded again.
  await truncate(later.wav, 1000);
  (await recordingWav(library, "p", "med_1", source, signal)).release();
  expect(decode).toHaveBeenCalledTimes(2);
  expect((await stat(later.wav)).size).toBeGreaterThan(96_000);
  // Another track of it is another decode.
  const track = await recordingWav(library, "p", "med_1", source, signal, { audioTrack: 1 });
  track.release();
  expect(new Set(await kept())).toEqual(new Set([later.wav, track.wav]));
  // The recording is replaced, then found again in another folder: the new one is decoded, and the old sound isn't left behind.
  await truncate(source, 5_000_000);
  const replaced = await recordingWav(library, "p", "med_1", source, signal);
  replaced.release();
  expect(new Set(await kept())).toEqual(new Set([replaced.wav, track.wav]));
  await rename(source, join(dir, "moved.mp4"));
  const moved = await recordingWav(library, "p", "med_1", join(dir, "moved.mp4"), signal);
  moved.release();
  expect(new Set(await kept())).toEqual(new Set([moved.wav, track.wav]));
  expect(new Set([later.wav, replaced.wav, moved.wav]).size).toBe(3);
});

it("decodes again after the caches were cleared between two reads", async () => {
  const { source, library, kept } = await footage();
  const decode = decodeAsFfmpeg();
  const page = await recordingWav(library, "p", "med_1", source, signal);
  page.release();
  await rm(page.wav);
  const next = await recordingWav(library, "p", "med_1", source, signal);
  expect((await next.pcm(1, 1.5))[0]).toBe(16000);
  expect(decode).toHaveBeenCalledTimes(2);
  expect(await kept()).toEqual([next.wav]);
  next.release();
});

it("reads the new decode of a replaced recording while another program holds the old one open", async () => {
  const { source, library, kept } = await footage();
  decodeAsFfmpeg();
  const old = await recordingWav(library, "p", "med_1", source, signal);
  old.release();
  // Something holds the old file, as a virus scanner does on Windows: stand in a folder, which the delete refuses.
  await rm(old.wav);
  await mkdir(old.wav);
  await truncate(source, 5_000_000);
  const page = await recordingWav(library, "p", "med_1", source, signal);
  expect((await page.pcm(1, 1.5))[0]).toBe(16000);
  expect(new Set(await kept())).toEqual(new Set([old.wav, page.wav]));
  page.release();
});

it("leaves a decode to the check still reading it when the recording is decoded again", async () => {
  const { source, library, kept } = await footage();
  decodeAsFfmpeg();
  const audit = await recordingWav(library, "p", "med_1", source, signal);
  await truncate(source, 5_000_000);
  const page = await recordingWav(library, "p", "med_1", source, signal);
  expect((await audit.pcm(1, 1.5))[0]).toBe(16000);
  expect(new Set(await kept())).toEqual(new Set([audit.wav, page.wav]));
  audit.release();
  await vi.waitFor(async () => expect(await kept()).toEqual([page.wav]));
  // The recording leaves the project while its new decode is being read.
  await removeDecodes(library, "p", "med_1");
  expect((await page.pcm(1, 1.5))[0]).toBe(16000);
  page.release();
  await vi.waitFor(async () => expect(await kept()).toEqual([]));
});

it("lets every decode of a removed recording go, one still running included", async () => {
  const { source, library, kept } = await footage();
  const decode = decodeAsFfmpeg(), other = join(dir, "other.mp4");
  await writeFile(other, "footage");
  await truncate(other, 4_000_000);
  (await recordingWav(library, "p", "med_1", source, signal)).release();
  (await recordingWav(library, "p", "med_1", source, signal, { audioTrack: 1 })).release();
  const stays = await recordingWav(library, "p", "med_2", other, signal);
  stays.release();
  expect(await kept()).toHaveLength(3);
  await removeDecodes(library, "p", "med_1");
  expect(await kept()).toEqual([stays.wav]);
  // Removed while it is being decoded. A linked recording's file stays where it is, as it was.
  const write = decode.getMockImplementation()!;
  let finish!: () => void;
  decode.mockImplementationOnce(async (...asked) => { await new Promise<void>(done => { finish = done; }); await write(...asked); });
  const reading = recordingWav(library, "p", "med_1", source, signal);
  await vi.waitFor(() => expect(finish).toBeDefined());
  await removeDecodes(library, "p", "med_1");
  finish();
  (await reading).release();
  expect(await kept()).toEqual([stays.wav]);
});

it("keeps no decode while the drive is nearly full, or one larger than a quarter of its recording", async () => {
  const { source, library, kept, scratch } = await footage();
  decodeAsFfmpeg();
  vi.mocked(diskSpace.freeDiskBytes).mockResolvedValue(3 * 1024 ** 3);
  (await recordingWav(library, "p", "med_1", source, signal)).release();
  expect([await kept(), await scratch()]).toEqual([[], [expect.stringMatching(/^recording-/)]]);
  vi.mocked(diskSpace.freeDiskBytes).mockResolvedValue(undefined);
  await truncate(source, 380_000);
  (await recordingWav(library, "p", "med_1", source, signal)).release();
  expect(await kept()).toEqual([]);
});

it("doesn't keep a decode that stops where the recording couldn't be read, so a drive's hiccup isn't for good", async () => {
  vi.useFakeTimers();
  const { source, library, kept, scratch } = await footage();
  decodeAsFfmpeg().mockImplementationOnce(async (_file, target, opts) => { opts?.onCutShort?.(); await wavAsFfmpeg(target, 20_000); });
  const short = await recordingWav(library, "p", "med_1", source, signal);
  expect([short.samples, await kept(), await scratch()]).toEqual([20_000, [], [expect.stringMatching(/^recording-/)]]);
  short.release();
  // It goes as a decode that isn't kept does, and the next read hears the whole recording.
  await vi.advanceTimersByTimeAsync(121_000);
  const next = await recordingWav(library, "p", "med_1", source, signal);
  expect([next.samples, await kept()]).toEqual([48000, [next.wav]]);
  next.release();
});

it("shares the decode of a track with no sound in it, which isn't kept", async () => {
  const { source, library, kept } = await footage();
  const decode = decodeAsFfmpeg(0);
  for (let read = 0; read < 3; read++) {
    const page = await recordingWav(library, "p", "med_1", source, signal);
    expect([page.samples, (await page.pcm(0, 5)).length]).toEqual([0, 0]);
    page.release();
  }
  expect(decode).toHaveBeenCalledTimes(1);
  expect(await kept()).toEqual([]);
});

it("keeps the decode a transcription made while the transcription goes on reading it", async () => {
  const { source, library, kept } = await footage();
  const decode = decodeAsFfmpeg(), wav = join(library.paths.tmp, "recording_1.wav");
  const before = await stat(source);
  await ffmpeg.extractWav(source, wav);
  decode.mockClear();
  await keepDecode(library, "p", "med_1", source, undefined, wav, before);
  const page = await recordingWav(library, "p", "med_1", source, signal);
  expect(decode).not.toHaveBeenCalled();
  expect(await readFile(page.wav)).toEqual(await readFile(wav));
  page.release();
  await rm(wav);
  expect((await stat(page.wav)).size).toBeGreaterThan(96_000);
  // The recording changed while it was transcribed: that decode is of footage that is gone.
  await rm(page.wav);
  await ffmpeg.extractWav(source, wav);
  await truncate(source, 5_000_000);
  await keepDecode(library, "p", "med_1", source, undefined, wav, before);
  expect(await kept()).toEqual([]);
});

it("lets the next reader decode again after a decode fails", async () => {
  const source = join(dir, "interview.mp4");
  await writeFile(source, "recording");
  const decode = vi.spyOn(ffmpeg, "extractWav").mockRejectedValueOnce(new Error("unreadable audio"));
  await expect(recordingWav(ctx(), "p", "med_1", source, signal)).rejects.toThrow("unreadable audio");
  decode.mockRestore();
  decodeAsFfmpeg();
  const again = await recordingWav(ctx(), "p", "med_1", source, signal);
  expect(again.samples).toBe(48000);
  again.release();
});

it("leaves a decode it can't delete where it is, without an unhandled failure that would stop the engine", async () => {
  vi.useFakeTimers();
  const source = join(dir, "interview.mp4");
  await writeFile(source, "recording");
  decodeAsFfmpeg();
  const unhandled = vi.fn();
  process.on("unhandledRejection", unhandled);
  try {
    const page = await recordingWav(ctx(), "p", "med_1", source, signal);
    // Something else holds the file, as a virus scanner does on Windows: stand in a folder, which the delete refuses.
    await rm(page.wav, { force: true });
    await mkdir(page.wav);
    page.release();
    await vi.advanceTimersByTimeAsync(121_000);
    vi.useRealTimers();
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(unhandled).not.toHaveBeenCalled();
  } finally { process.off("unhandledRejection", unhandled); }
});

it("finds the speech in a window from the recording's one decode where a decode of the window finds it", async () => {
  // Two and a half minutes of compressed sound: bursts of noise and of a voiced buzz, with pauses between, at levels
  // and lengths that vary through the recording, so windows start and end inside speech and inside pauses.
  const source = join(dir, "talk.m4a");
  const burst = "gt(sin(2*PI*t/(2.3+sin(t/7)))\\,-0.2)";
  await ffmpeg.ffmpeg(["-f", "lavfi", "-i", `aevalsrc=(0.25*sin(2*PI*140*t)*sin(2*PI*3*t)+0.05*random(0))*${burst}*(0.6+0.4*sin(t/11)):d=150:s=44100`,
    "-c:a", "aac", "-b:a", "96k", "-y", source]);
  const decode = vi.spyOn(ffmpeg, "extractWav");
  // The detector's 20 ms frames, voiced or not, through the window.
  const frames = (spans: Array<{ start: number; end: number }>, from: number, to: number) => Array.from({ length: Math.round((to - from) / 0.02) },
    (_, i) => spans.some(span => span.start <= from + (i + 0.5) * 0.02 && from + (i + 0.5) * 0.02 < span.end));
  let total = 0, differing = 0;
  for (const from of [0, 0.2, 17.31, 45.07, 58, 88.83, 89.99, 116]) {
    const to = Math.min(150, from + 60);
    const [whole, window] = await Promise.all([recordingSpeechActivity(ctx(), "p", "med_1", source, from, to, signal), speechActivity(source, from, to, signal)]);
    expect(window.length).toBeGreaterThan(3);
    const a = frames(whole, from, to), b = frames(window, from, to);
    total += a.length;
    differing += a.filter((voiced, i) => voiced !== b[i]).length;
  }
  // A decode of the window starts its decoder and resampler cold at the window, and the detector adapts to what it
  // hears, so a frame on the edge of speech can go either way: here 28 of 22,700 frames did, 16 of them one short
  // pause the window's decode heard as speech. The rest agree frame for frame.
  expect(differing / total).toBeLessThan(0.002);
  // Every window read the one decode.
  expect(decode).toHaveBeenCalledTimes(1);
}, 60_000);
