import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { createProject, emptyTimeline, makeMediaClip, type AudioTrackSelection } from "@scarlet/timeline";
import { planAudioSeek } from "./audioSeek.js";
import * as exec from "./exec.js";
import { resolveFfmpeg, runCapture, runFfmpeg, spawnStats } from "./exec.js";
import { buildFilterGraph } from "./graph.js";
import { probeMedia } from "./probe.js";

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
    "-map", "0:v", "-map", "1:a", "-map", "2:a", "-c:v", "libx264", "-c:a", "aac", join(dir, "camera.mp4")]);
  await runFfmpeg(["-i", join(dir, "camera.mp4"), "-map", "0", "-c", "copy", "-output_ts_offset", "1.25", join(dir, "rounded.mkv")]);
  // The MP4 remux has a fine time base, but still carries the rounded packet times.
  await runFfmpeg(["-i", join(dir, "rounded.mkv"), "-map", "0", "-c", "copy", join(dir, "rounded.mp4")]);
});
afterAll(async () => { if (dir) await rm(dir, { recursive: true, force: true }); });

it("leaves accurate clocks alone and shares one bounded probe across seeks", async () => {
  const file = join(dir, "camera.mp4");
  const before = spawnStats.ffprobe;
  const seeks = [1.2, 2.5, 3.75];
  expect(await Promise.all(seeks.map(t => planAudioSeek(file, first, t, 0, {}))))
    .toEqual(seeks.map(start => ({ start, skip: 0 })));
  await planAudioSeek(file, first, 1, 0, {});
  expect(spawnStats.ffprobe - before).toBe(1);
  const abort = new AbortController();
  abort.abort();
  await expect(planAudioSeek(file, first, 1, 0, { signal: abort.signal })).rejects.toBe(abort.signal.reason);
});

it("does not change other codecs or require a local file for a virtual input", async () => {
  const wave = join(dir, "raw.wav");
  await runFfmpeg(["-f", "lavfi", "-i", "sine=duration=1", wave]);
  for (const input of [wave, join(dir, "virtual")]) {
    expect(await planAudioSeek(input, first, 0.5, 0, {})).toEqual({ start: 0.5, skip: 0 });
  }
});

it("retries an interrupted probe, and can still play a file when its timestamps cannot be inspected", async () => {
  const file = join(dir, "retry.mkv");
  await copyFile(join(dir, "rounded.mkv"), file);
  const read = vi.spyOn(exec, "runCapture");
  try {
    read.mockRejectedValueOnce(new Error("busy")).mockRejectedValueOnce(new Error("busy"));
    expect(await planAudioSeek(file, first, 2, 0, {})).toEqual({ start: 2, skip: 0 });
    expect(read).toHaveBeenCalledTimes(2);
    // The failed probe was not remembered. A retry on the next request recovers the rounded clock.
    read.mockRejectedValueOnce(new Error("busy"));
    expect((await planAudioSeek(file, first, 2, 0, {})).filters).toBeDefined();
    expect(read).toHaveBeenCalledTimes(4);
  } finally { read.mockRestore(); }
});

it.each(["rounded.mkv", "rounded.mp4"])("keeps every sample aligned across independent seeks into %s", async name => {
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
}, 60_000);
