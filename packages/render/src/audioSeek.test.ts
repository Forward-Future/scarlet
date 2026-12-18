import { copyFile, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { createProject, emptyTimeline, makeMediaClip, type AudioTrackSelection } from "@scarlet/timeline";
import { planAudioSeek } from "./audioSeek.js";
import * as exec from "./exec.js";
import { resolveFfmpeg, runCapture, runFfmpeg, spawnStats } from "./exec.js";
import { buildFilterGraph } from "./graph.js";
import { probeMedia } from "./probe.js";
import { renderSectionSound } from "./programAudio.js";
import { segmentKey } from "./segmentKey.js";

let dir: string;
const rate = 48000;
const first = { mode: "single", stream: 0 } as const;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "scarlet-audio-clock-"));
  // Two chirps make even a one-sample slip measurable. Cut into the first AAC frame, delay
  // the second track and give it a different rate. Matroska rounds packet times to milliseconds.
  await runFfmpeg(["-f", "lavfi", "-i", "color=size=16x16:duration=5:rate=10",
    "-itsoffset", "-0.023", "-f", "lavfi", "-i", "aevalsrc=0.2*sin(2*PI*(330*t+60*t*t)):s=48000:d=5",
    "-itsoffset", "0.371", "-f", "lavfi", "-i", "aevalsrc=0.2*sin(2*PI*(560*t+40*t*t)):s=44100:d=4",
    "-map", "0:v", "-map", "1:a", "-map", "2:a", "-c:v", "libx264", "-g", "10", "-c:a", "aac", join(dir, "camera.mp4")]);
  await runFfmpeg(["-i", join(dir, "camera.mp4"), "-map", "0", "-c", "copy", "-output_ts_offset", "1.25", join(dir, "rounded.mkv")]);
  // The MP4 remux has a fine time base, but still carries the rounded packet times.
  await runFfmpeg(["-i", join(dir, "rounded.mkv"), "-map", "0", "-c", "copy", join(dir, "rounded.mp4")]);
  await runFfmpeg(["-ss", "0.75", "-i", join(dir, "camera.mp4"), "-map", "0", "-c", "copy", join(dir, "trimmed.mp4")]);
});
afterAll(async () => { if (dir) await rm(dir, { recursive: true, force: true }); });

it("warms an accurate AAC decoder and shares one bounded probe across seeks", async () => {
  const file = join(dir, "camera.mp4");
  const before = spawnStats.ffprobe;
  const seeks = [1.2, 2.5, 3.75];
  const reads = await Promise.all(seeks.map(t => planAudioSeek(file, first, t, 0, {})));
  reads.forEach(({ start }, i) => {
    expect(start).toBeLessThan(seeks[i]!);
    expect(start).toBeGreaterThan(seeks[i]! - 0.5);
  });
  await planAudioSeek(file, first, 1, 0, {});
  expect(spawnStats.ffprobe - before).toBe(1);
  const abort = new AbortController();
  abort.abort();
  await expect(planAudioSeek(file, first, 1, 0, { signal: abort.signal })).rejects.toBe(abort.signal.reason);
});

it("keeps one unchanged picture and sound read from zero on accurate same-rate AAC and PCM", async () => {
  const camera = join(dir, "camera.mp4"), pcm = join(dir, "camera-pcm.mov");
  await runFfmpeg(["-i", camera, "-map", "0:v", "-map", "0:a:0", "-c:v", "copy", "-c:a", "pcm_s16le", pcm]);
  const project = createProject("Shared camera read");
  const timeline = emptyTimeline(project.id);
  timeline.tracks[0]!.clips = [makeMediaClip("source", 0, 1, 0)];
  const graphs = [];
  for (const file of [camera, pcm]) {
    expect(await planAudioSeek(file, first, 0, 0, { sampleRate: rate })).toEqual({ start: 0, skip: 0 });
    project.media = [{ id: "source", name: "camera", path: file, kind: "video", hasAudio: true }];
    const graph = await buildFilterGraph(project, timeline, { start: 0, end: 1 }, { mediaRoot: dir });
    try {
      expect(graph.inputs).toEqual([file]);
      expect(graph.args.slice(0, 4)).toEqual(["-reinit_filter:v", "0", "-t", "1"]);
      expect(graph.graph).toContain("[0:a]aresample=first_pts=0,atrim=start=0:duration=1,asetpts=PTS-STARTPTS");
      graphs.push(graph.graph);
    } finally { await graph.cleanup(); }
  }
  expect(graphs[1]).toBe(graphs[0]);
  // A movie PCM seek also opens the picture and sound once, with the edit-list flag on that input.
  const seek = await buildFilterGraph(project, timeline, { start: 0.5, end: 1 }, { mediaRoot: dir });
  try {
    expect(seek.inputs).toEqual([pcm]);
    expect(seek.args).toContain("-flags2:a:0");
  } finally { await seek.cleanup(); }
});

it("keeps a same-rate PCM read shared and does not require a local file for a virtual input", async () => {
  const wave = join(dir, "raw.wav");
  await runFfmpeg(["-f", "lavfi", "-i", "sine=duration=1:r=48000", wave]);
  await probeMedia(wave);
  const before = spawnStats.ffprobe;
  for (const input of [wave, join(dir, "virtual")]) {
    expect(await planAudioSeek(input, first, 0.5, 0, {})).toEqual({ start: 0.5, skip: 0 });
  }
  expect(spawnStats.ffprobe).toBe(before);
});

it("never caches an uncorrected section after a failed inspection, then retries on a healthy request", async () => {
  const file = join(dir, "retry.mkv"), cache = join(dir, "retry-cache");
  await copyFile(join(dir, "rounded.mkv"), file);
  await mkdir(cache);
  const project = createProject("Retry");
  project.media.push({ id: "source", name: "source", kind: "audio", path: file, hasAudio: true });
  const timeline = emptyTimeline(project.id);
  timeline.tracks[1]!.clips = [makeMediaClip("source", 0, 4, 0)];
  const render = () => renderSectionSound(project, timeline, { start: 2, end: 3 }, cache, { mediaRoot: dir });
  const read = vi.spyOn(exec, "runCapture");
  const probes = () => read.mock.calls.filter(([, args]) => args.includes("-read_intervals")).length;
  try {
    read.mockRejectedValueOnce(new Error("busy")).mockRejectedValueOnce(new Error("busy"));
    await expect(render()).rejects.toThrow("busy");
    expect(probes()).toBe(2);
    expect(await readdir(cache)).toEqual([]);
    read.mockRejectedValueOnce(new Error("busy"));
    const result = await render();
    expect(probes()).toBe(4);
    expect((await planAudioSeek(file, first, 2, 0, {})).filters).toBeDefined();
    expect(await render()).toBe(result);
    expect(probes()).toBe(4);
  } finally { read.mockRestore(); }
});

async function decodedSection(file: string, sourceIn: number, track: AudioTrackSelection = 0) {
  const project = createProject("Trimmed recording");
  const probe = await probeMedia(file);
  project.media.push({ id: "source", name: "source", kind: "audio", path: file, hash: file,
    hasAudio: true, audioStreams: probe.audioStreams, audioTrack: track });
  const timeline = emptyTimeline(project.id);
  timeline.tracks[1]!.clips = [makeMediaClip("source", sourceIn, sourceIn + 2, 0)];
  const cache = join(dir, "trim-cache");
  await mkdir(cache, { recursive: true });
  const read = async (start: number) => {
    const result = await renderSectionSound(project, timeline, { start: start / rate, end: 2 }, cache, { mediaRoot: dir });
    const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", "-i", result, "-ac", "1", "-f", "f32le", "-"]);
    return { result, samples: new Float32Array(stdout.buffer.slice(stdout.byteOffset, stdout.byteOffset + stdout.length)) };
  };
  const range = { start: 0, end: 2 };
  return {
    read,
    key: segmentKey(project, timeline, range, "preview"),
    previous: segmentKey(project, timeline, range, { quality: "preview", previousMix: 5 }),
    picture: segmentKey(project, timeline, range, { quality: "preview", pictureOnly: true }),
  };
}

function expectAligned(full: Float32Array, tail: Float32Array, start: number) {
  expect(tail.length).toBe(full.length - start);
  let energy = 0, error = 0;
  for (let i = 0; i < tail.length; i++) {
    energy += full[start + i]! ** 2;
    error += (tail[i]! - full[start + i]!) ** 2;
  }
  expect(energy).toBeGreaterThan(1);
  expect(error / energy).toBeLessThan(1e-5);
}

it("keeps the first AAC packet audible after an independent seek, even for a short tail", async () => {
  // With no picture keyframe before the cut, a direct seek starts on the audio packet.
  // Its decoder needs the previous packet to reconstruct these samples.
  const file = join(dir, "ordinary.m4a");
  // Turn off perceptual noise synthesis so separate decodes have identical noise.
  await runFfmpeg(["-f", "lavfi", "-i", "aevalsrc=0.3*sin(2*PI*(560*t+40*t*t)):s=48000:d=2", "-c:a", "aac", "-aac_pns", "0", file]);
  const { read } = await decodedSection(file, 0);
  const full = (await read(0)).samples;
  expect(full).toHaveLength(2 * rate);
  for (const start of [3, 48 * 1024, rate + 321, full.length - 17]) {
    const tail = (await read(start)).samples;
    expect(tail).toHaveLength(full.length - start);
    let maxError = 0;
    for (let i = 0; i < tail.length; i++) maxError = Math.max(maxError, Math.abs(tail[i]! - full[start + i]!));
    expect(maxError, `sample ${start}`).toBeLessThan(0.0001);
  }
});

it.each([["mp3", "libmp3lame"], ["mp2", "mp2"], ["mp4", "libopus"]])("keeps the first packets audible after a seek into a 48 kHz %s from %s", async (ext, codec) => {
  // These decoders build each packet on the ones before it too. The cut used to open on silence, or on a wrong wave.
  const file = join(dir, `overlapped-${codec}.${ext}`), unread = join(dir, `unread-${codec}.${ext}`);
  await runFfmpeg(["-f", "lavfi", "-i", "aevalsrc=0.3*sin(2*PI*(560*t+40*t*t)):s=48000:d=4", "-c:a", codec, "-b:a", "192k", file]);
  const { read } = await decodedSection(file, 1);
  const full = (await read(0)).samples;
  for (const start of [12001, rate, rate + 321]) {
    const tail = (await read(start)).samples;
    expect(tail).toHaveLength(full.length - start);
    let maxError = 0;
    for (let i = 0; i < tail.length; i++) maxError = Math.max(maxError, Math.abs(tail[i]! - full[start + i]!));
    expect(maxError, `sample ${start}`).toBeLessThan(0.01);
  }
  // A file no probe has read the headers of gets the same lead-in.
  await copyFile(file, unread);
  expect(await planAudioSeek(unread, first, 1.5, 0, {})).toEqual(await planAudioSeek(file, first, 1.5, 0, {}));
  expect((await planAudioSeek(unread, first, 1.5, 0, {})).start).toBeLessThan(1.5);
});

it("anchors fractional source trims once and keeps opposite sides of half a sample in different caches", async () => {
  const file = join(dir, "rounded.mkv");
  // Both in-points print as 1.000010 in the graph. The second belongs to the next sample.
  const a = await decodedSection(file, 1.0000104), b = await decodedSection(file, 1.00001049);
  expect(a.key).not.toBe(b.key);
  expect(a.previous).toBe(b.previous);
  expect(a.picture).toBe(b.picture);
  const first = await a.read(0), next = await b.read(0);
  expect(first.result).not.toBe(next.result);
  // Adding three ticks before serializing the first in-point used to advance it by four samples.
  const split = rate + 3;
  expectAligned(first.samples, (await a.read(split)).samples, split);
  expectAligned(next.samples, (await b.read(split)).samples, split);
});

it("also anchors the direct seek on ordinary PCM without a packet correction", async () => {
  const file = join(dir, "fractional.wav");
  await runFfmpeg(["-f", "lavfi", "-i", "sine=f=701:r=48000:d=4", file]);
  const { read } = await decodedSection(file, 1.0000104);
  const split = rate + 3;
  expectAligned((await read(0)).samples, (await read(split)).samples, split);
});

it.each(["wav", "mp4"])("keeps the resampling phase across an off-grid seek with exact %s timestamps", async ext => {
  // The cut falls between 44.1 kHz samples and must be trimmed at 48 kHz.
  const file = join(dir, `exact-clock.${ext}`);
  await runFfmpeg(["-f", "lavfi", "-i", "aevalsrc=0.2*sin(2*PI*(560*t+40*t*t)):s=44100:d=3", file]);
  const { read } = await decodedSection(file, 0);
  const split = 43293;
  expectAligned((await read(0)).samples, (await read(split)).samples, split);
});

it("aligns a rounded 11,025 Hz track alone and when mixing it with a 48 kHz track", async () => {
  const file = join(dir, "low-rate.mkv");
  await runFfmpeg(["-f", "lavfi", "-i", "sine=f=550:r=11025:d=4",
    "-f", "lavfi", "-i", "sine=f=330:r=48000:d=4", "-map", "0:a", "-map", "1:a", "-c:a", "aac", file]);
  expect((await planAudioSeek(file, first, 1.1, 0, {})).filters).toBeDefined();
  for (const track of [0, "all"] as const) {
    const { read } = await decodedSection(file, 0, track);
    const split = Math.round(1.1 * rate);
    const full = (await read(0)).samples, tail = (await read(split)).samples;
    expectAligned(full, tail, split);
    // The last few samples used to become padding on a read from zero. Check that edge on its own.
    const edge = tail.slice(-64);
    expect(Math.max(...edge.map(Math.abs))).toBeGreaterThan(0.01);
    expect(Math.max(...edge.map((value, i) => Math.abs(value - full[full.length - 64 + i]!)))).toBeLessThan(0.0001);
  }
});

it.each(["camera.mp4", "trimmed.mp4", "rounded.mkv", "rounded.mp4"])("keeps every sample aligned across independent seeks into %s", async name => {
  const file = join(dir, name);
  const probe = await probeMedia(file);
  const project = createProject("Audio clock");
  project.media.push({ id: "source", name, kind: "video", path: file, hasAudio: true, audioStreams: probe.audioStreams });
  const timeline = emptyTimeline(project.id);
  const clip = makeMediaClip("source", 0, 4, 0);
  timeline.tracks[0]!.clips = [clip];
  const seek = await planAudioSeek(file, first, 3.751, 0, {});
  expect(seek.filters).toBeDefined();
  expect(seek.start).toBeGreaterThan(3.45);
  const decode = async (start: number, count: number) => {
    const graph = await buildFilterGraph(project, timeline, { start: start / rate, end: (start + count) / rate },
      { mediaRoot: dir, audioOnly: true, audioSamples: count });
    try {
      const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", ...graph.args, "-ac", "1", "-f", "f32le", "-"]);
      expect(stdout.length).toBe(4 * count);
      return new Float32Array(stdout.buffer, stdout.byteOffset, count);
    } finally { await graph.cleanup(); }
  };
  for (const track of [0, 1, "all"] as AudioTrackSelection[]) {
    project.media[0]!.audioTrack = track;
    const full = await decode(0, 4 * rate);
    // The first window straddles the delayed microphone's entrance. The other two meet
    // between packets, well into both recordings. Include the samples right at the join.
    for (const start of [15791, 151293 - 12000, 151293]) {
      const piece = await decode(start, 12000);
      let energy = 0, error = 0;
      for (let i = 0; i < piece.length; i++) {
        energy += full[start + i]! ** 2;
        error += (piece[i]! - full[start + i]!) ** 2;
      }
      expect(energy).toBeGreaterThan(1);
      expect(error / energy, `track ${track} at sample ${start}`).toBeLessThan(1e-5);
    }
  }

  // Reading past a final rounded packet must never play a sample beyond the edit.
  project.media[0]!.audioTrack = 0;
  const cut = 151293;
  clip.sourceOut = cut / rate;
  const end = await decode(cut - 12000, 24000);
  expect(end.subarray(11990, 12000).some(x => x !== 0)).toBe(true);
  expect(end.subarray(12000).every(x => x === 0)).toBe(true);
});
