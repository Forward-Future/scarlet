import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createProject, emptyTimeline, makeMediaClip, type Effect, type Project, type Timeline } from "@scarlet/timeline";
import { runCapture, resolveFfmpeg } from "./exec.js";
import { renderProgramAudio } from "./programAudio.js";
import { renderPlaybackSegment } from "./segments.js";

/**
 * What the player plays of a section must be what the export has there, with effects on the whole mix: a compressor
 * still pulling a quiet passage down after a loud one, and loudness set for the whole video, not for each section.
 */
describe("the whole mix's sound effects in the player and in the export", () => {
  let dir: string;
  let project: Project;
  const SR = 48000;
  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "scarlet-master-sound-"));
    // A loud tone that drops to a quiet one at 2.9 s: a section starting at 3 s begins while a compressor still releases.
    const tone = path.join(dir, "tone.wav");
    await runCapture(resolveFfmpeg(), ["-v", "error", "-y", "-f", "lavfi", "-i",
      `aevalsrc='if(lt(t,2.9),0.8,0.05)*sin(2*PI*440*t)':s=${SR}:d=6`, "-ac", "1", tone]);
    project = createProject("Master sound");
    project.settings = { ...project.settings, width: 320, height: 180, fps: 30, sampleRate: SR, audioChannels: 1 };
    project.media.push({ id: "tone", kind: "audio", name: "tone.wav", path: tone, duration: 6, hasAudio: true });
  });
  afterAll(async () => { await fs.rm(dir, { recursive: true, force: true }); });

  const withMaster = (audioEffects: Effect[]): Timeline => {
    const timeline = emptyTimeline(project.id);
    timeline.tracks[1]!.clips = [makeMediaClip("tone", 0, 6, 0)];
    return { ...timeline, audioEffects };
  };
  async function samples(file: string): Promise<Float32Array> {
    const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", "-i", file, "-map", "0:a:0", "-f", "f32le", "-ac", "1", "-ar", String(SR), "-"]);
    return new Float32Array(stdout.buffer.slice(stdout.byteOffset, stdout.byteOffset + stdout.byteLength));
  }
  const level = (s: Float32Array, from: number, to: number) => {
    let sum = 0;
    for (let i = from; i < to; i++) sum += s[i]! ** 2;
    return 10 * Math.log10(sum / (to - from) + 1e-20);
  };
  /** The section as played and the same span of the export: the largest level difference over 20 ms windows, in dB. */
  async function compare(name: string, timeline: Timeline, start: number, end: number) {
    const cache = path.join(dir, `cache-${name}`);
    await fs.mkdir(cache, { recursive: true });
    const exported = await samples(await renderProgramAudio(project, timeline, cache, { mediaRoot: dir }));
    const played = path.join(dir, `${name}.mp4`);
    await renderPlaybackSegment(project, timeline, { start, end }, cache, played, { mediaRoot: dir, hwaccel: "none", height: 90 });
    const section = await samples(played);
    expect(section.length).toBe((end - start) * SR);
    const span = exported.subarray(start * SR, end * SR);
    const window = SR / 50;
    let worst = 0;
    for (let i = 0; i + window <= span.length; i += window) worst = Math.max(worst, Math.abs(level(section, i, i + window) - level(span, i, i + window)));
    // What differs is only the export's AAC encoding.
    let error = 0;
    for (let i = 0; i < span.length; i++) error += (section[i]! - span[i]!) ** 2;
    return { worst, error: 10 * Math.log10(error / span.length) - level(span, 0, span.length), exported };
  }

  it("plays a compressor and a limiter on the whole mix as the export has them, mid-video", async () => {
    const timeline = withMaster([
      { type: "compressor", params: { thresholdDb: -30, ratio: 8, attack: 10, release: 1500 }, enabled: true },
      { type: "limiter", params: { limitDb: -6 }, enabled: true },
    ]);
    const { worst, error } = await compare("compressor", timeline, 3, 5);
    expect(worst).toBeLessThan(0.25);
    expect(error).toBeLessThan(-30);
  }, 60_000);

  it("sets the video's loudness once, for the player and the export alike", async () => {
    const timeline = withMaster([{ type: "loudnorm", params: { i: -16 }, enabled: true }]);
    const { worst, error, exported } = await compare("loudnorm", timeline, 3, 5);
    expect(worst).toBeLessThan(0.25);
    expect(error).toBeLessThan(-30);
    // One gain for the whole video: the loud part sits at the target, and the quiet part stays as far below it.
    expect(level(exported, 0.5 * SR, 2.5 * SR) - level(exported, 3.5 * SR, 5.5 * SR)).toBeCloseTo(20 * Math.log10(0.8 / 0.05), 0);
  }, 60_000);

  it("keeps the whole length of a long video's sound with its loudness set", async () => {
    // Seventeen clips: the program is mixed in sections and joined before the effects on the whole mix.
    const timeline = emptyTimeline(project.id);
    timeline.tracks[1]!.clips = Array.from({ length: 17 }, (_, i) => makeMediaClip("tone", i * 0.3, i * 0.3 + 0.3, i * 0.3));
    const cache = path.join(dir, "cache-long");
    await fs.mkdir(cache, { recursive: true });
    const file = await renderProgramAudio(project, { ...timeline, audioEffects: [{ type: "loudnorm", params: {}, enabled: true }] }, cache, { mediaRoot: dir });
    expect((await samples(file)).length / SR).toBeCloseTo(5.1, 1);
  }, 60_000);
});
