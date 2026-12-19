import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createProject, dipKeyframes, emptyTimeline, makeMediaClip, volumeDbAt, type Effect, type Project, type Timeline, type VolumeKeyframe } from "@scarlet/timeline";
import { audioEffectDelay, effectFilters } from "./effects.js";
import { runCapture, runFfmpeg, resolveFfmpeg } from "./exec.js";
import { buildFilterGraph, levelFilters } from "./graph.js";
import { voiceModelFile, voiceModelText } from "./voiceModel.js";
import { VOICE_MODEL_SHA256 } from "./voiceModelData.js";

const dip: VolumeKeyframe[] = [
  { time: 1.7, db: 0, ease: "easeInOut" }, { time: 2, db: -18, ease: "linear" }, { time: 4, db: -18, ease: "easeInOut" }, { time: 4.8, db: 0, ease: "linear" }];

describe("the level filters", () => {
  it("leave a clip at full level alone and fold a level that doesn't move into one volume", () => {
    expect(levelFilters({ volume: 1 }, 0)).toEqual([]);
    expect(levelFilters({ volume: 0.5 }, 0)).toEqual(["volume=0.5"]);
    expect(levelFilters({ volume: 1, volumeKeyframes: [{ time: 0, db: -20, ease: "linear" }] }, 0)).toEqual(["volume=0.1"]);
  });

  it("move the level in dB on the clip's own clock, in short steps", () => {
    const [steps, volume] = levelFilters({ volume: 0.5, volumeKeyframes: dip }, 1.5);
    expect(steps).toBe("asetnsamples=n=256:p=0");
    expect(volume).toMatch(/^volume='0\.5\*pow\(10,\(if\(lt\(\(t\+1\.5\),\d/);
    expect(volume).toMatch(/':eval=frame$/);
  });

  it("follow every dip of a song under a long talk, however many pauses it comes back up in", async () => {
    // FFmpeg reads an expression about a hundred levels deep and refuses the rest. Sixty dips are 240 keyframes.
    const talk = Array.from({ length: 60 }, (_, i) => ({ start: 1 + i * 4, end: 2.5 + i * 4 }));
    const clip = makeMediaClip("music", 0, 250, 0);
    const { keys } = dipKeyframes(clip, talk, { depth: -18, down: 0.3, up: 0.8 });
    expect(keys).toHaveLength(240);
    for (const from of [0, 100.5]) {
      const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", `aevalsrc=1:s=8000:d=${245 - from}`,
        "-af", levelFilters({ volume: 1, volumeKeyframes: keys }, from).join(","), "-f", "f32le", "-"]);
      const levels: number[] = [], wanted: number[] = [];
      for (let block = 0; block * 1024 < stdout.length; block++) {
        levels.push(20 * Math.log10(stdout.readFloatLE(block * 1024)));
        wanted.push(volumeDbAt(keys, from + block * 256 / 8000));
      }
      expect(levels.length).toBeGreaterThan(4000);
      expect(Math.max(...levels.map((level, i) => Math.abs(level - wanted[i]!)))).toBeLessThan(0.001);
    }
  });
});

describe("voice cleanup", () => {
  it("runs the bundled speech model, unchanged since it was published, and says how late it plays the sound", () => {
    expect(createHash("sha256").update(voiceModelText()).digest("hex")).toBe(VOICE_MODEL_SHA256);
    const effects: Effect[] = [{ type: "voiceCleanup", params: {}, enabled: true }];
    const ctx = { mediaRoot: os.tmpdir(), warn: () => {} };
    expect(effectFilters(effects, "audio", ctx)).toEqual([`arnndn=m=${voiceModelFile().replace(/[\\':]/g, "\\$&").replace(/[\\'[\],;]/g, "\\$&")}`]);
    expect(effectFilters([{ type: "voiceCleanup", params: { mix: 0.4 }, enabled: true }], "audio", ctx)[0]).toMatch(/:mix=0\.4$/);
    expect(effectFilters(effects, "video", ctx)).toEqual([]);
    expect(audioEffectDelay(effects)).toBeCloseTo(0.01, 9);
    expect(audioEffectDelay([{ ...effects[0]!, enabled: false }])).toBe(0);
  });
});

describe("eq bands", () => {
  it("keep a band's frequency to what FFmpeg takes, so a stray value can't fail the render", async () => {
    const ctx = { mediaRoot: os.tmpdir(), warn: () => {} };
    const filters = effectFilters([{ type: "eq", params: { bands: [{ frequency: -120, gain: 3 }, { frequency: 2_000_000, gain: -3 }] }, enabled: true }], "audio", ctx);
    expect(filters).toEqual(["equalizer=f=1:t=q:w=1:g=3", "equalizer=f=20000:t=q:w=1:g=-3"]);
    await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "sine=d=0.1:sample_rate=48000", "-af", filters.join(","), "-f", "null", "-"]);
  });
});

describe("rendering moving levels and a cleaned voice", () => {
  let dir: string;
  beforeAll(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), "scarlet-levels-")); });
  afterAll(async () => { await fs.rm(dir, { recursive: true, force: true }); });

  /** Mono 48 kHz samples of what the timeline plays from `start` to `end`. */
  async function rendered(project: Project, timeline: Timeline, start: number, end: number): Promise<Int16Array> {
    const graph = await buildFilterGraph(project, timeline, { start, end }, { mediaRoot: dir, audioOnly: true, pictureOnly: false,
      audioSamples: Math.round((end - start) * 48000) });
    const out = path.join(dir, `mix-${Math.random().toString(36).slice(2)}.wav`);
    try {
      await runFfmpeg(["-y", ...graph.args, "-c:a", "pcm_s16le", "-ar", "48000", "-ac", "1", out]);
    } finally { await graph.cleanup(); }
    const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", "-i", out, "-f", "s16le", "-ac", "1", "-ar", "48000", "-"]);
    return new Int16Array(stdout.buffer, stdout.byteOffset, stdout.byteLength / 2);
  }
  const rms = (s: Int16Array, from: number, to: number) => {
    let sum = 0;
    const a = Math.round(from * 48000), b = Math.round(to * 48000);
    for (let i = a; i < b; i++) sum += (s[i]! / 32768) ** 2;
    return 10 * Math.log10(sum / (b - a));
  };

  it("dips a music bed by the keys' depth where they hold it down, and leaves it as it was either side", async () => {
    const music = path.join(dir, "music.wav");
    await runCapture(resolveFfmpeg(), ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=330:sample_rate=48000:d=8", "-ac", "1", music]);
    const project = createProject("Levels");
    project.media.push({ id: "music", kind: "audio", name: "music.wav", path: music, duration: 8, hasAudio: true });
    const timeline = emptyTimeline(project.id);
    timeline.tracks[1]!.clips = [makeMediaClip("music", 0, 8, 0, { volumeKeyframes: dip })];
    const whole = await rendered(project, timeline, 0, 8);
    const open = rms(whole, 0.5, 1.5), down = rms(whole, 2.5, 3.5), after = rms(whole, 5.5, 7);
    expect(open - down).toBeCloseTo(18, 0);
    expect(after).toBeCloseTo(open, 1);
    // A section that starts inside the clip plays the same level there: the keys run on the clip's clock.
    const section = await rendered(project, timeline, 2.5, 6);
    expect(rms(section, 0, 1)).toBeCloseTo(down, 1);
  });

  it("cleans the room out of the pauses of a voice and keeps it where the picture has it", async () => {
    // A voice-like buzz from 1 s to 2 s over steady noise.
    const voice = path.join(dir, "voice.wav");
    await runCapture(resolveFfmpeg(), ["-v", "error", "-y", "-f", "lavfi", "-i", "anoisesrc=color=pink:amplitude=0.03:r=48000:d=3:seed=7",
      "-f", "lavfi", "-i", "aevalsrc='0.5*between(t,1,2)*sin(2*PI*140*t)*(1+0.6*sin(2*PI*5*t))*(0.6+0.4*sin(2*PI*700*t))':s=48000:d=3",
      "-filter_complex", "amix=inputs=2:normalize=0", "-ac", "1", voice]);
    const project = createProject("Voice");
    project.media.push({ id: "voice", kind: "audio", name: "voice.wav", path: voice, duration: 3, hasAudio: true });
    const plain = emptyTimeline(project.id);
    plain.tracks[1]!.clips = [makeMediaClip("voice", 0, 3, 0)];
    const cleaned = structuredClone(plain);
    (cleaned.tracks[1]!.clips[0] as { effects: Effect[] }).effects = [{ type: "voiceCleanup", params: {}, enabled: true }];
    const before = await rendered(project, plain, 0, 3), after = await rendered(project, cleaned, 0, 3);
    expect(after.length).toBe(before.length);
    expect(rms(before, 0.2, 0.9) - rms(after, 0.2, 0.9)).toBeGreaterThan(10);
    // With none of the cleaned sound mixed in, what plays is the recording, sample for sample where it was.
    const passed = structuredClone(plain);
    (passed.tracks[1]!.clips[0] as { effects: Effect[] }).effects = [{ type: "voiceCleanup", params: { mix: 0 }, enabled: true }];
    const through = await rendered(project, passed, 0, 3);
    let worst = 0;
    for (let i = 48000; i < 2 * 48000; i++) worst = Math.max(worst, Math.abs(through[i]! - before[i]!));
    expect(worst).toBeLessThan(40);
  });

  it("plays a cleaned voice to the end of a cut that stops partway through its recording", async () => {
    const tone = path.join(dir, "tone.wav");
    await runCapture(resolveFfmpeg(), ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:d=4", "-ac", "1", tone]);
    const project = createProject("Tail");
    project.media.push({ id: "tone", kind: "audio", name: "tone.wav", path: tone, duration: 4, hasAudio: true });
    const plain = emptyTimeline(project.id);
    plain.tracks[1]!.clips = [makeMediaClip("tone", 0, 1, 0)];
    const passed = structuredClone(plain);
    (passed.tracks[1]!.clips[0] as { effects: Effect[] }).effects = [{ type: "voiceCleanup", params: { mix: 0 }, enabled: true }];
    const before = await rendered(project, plain, 0, 1.5), through = await rendered(project, passed, 0, 1.5);
    // The model plays the sound 10 ms late; the cut's last 10 ms are still its sound, not silence.
    expect(rms(through, 0.99, 0.999)).toBeCloseTo(rms(before, 0.99, 0.999), 0);
    expect(rms(through, 1.01, 1.5)).toBeLessThan(-60);
  });

  it("ends a cleaned voice with its clip when the clip plays backwards or at a ramped speed", async () => {
    const tone = path.join(dir, "turned.wav");
    await runCapture(resolveFfmpeg(), ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:d=4", "-ac", "1", tone]);
    const project = createProject("Turned");
    project.media.push({ id: "tone", kind: "audio", name: "turned.wav", path: tone, duration: 4, hasAudio: true });
    const passed: Effect[] = [{ type: "voiceCleanup", params: { mix: 0 }, enabled: true }];
    // A second from the middle of the tone, so there is sound either side of what the clip plays.
    const turns = {
      backwards: { reverse: true },
      "at a steady stretch of a speed ramp": { speedKeyframes: [{ time: 0, speed: 1, ease: "linear" as const }, { time: 1, speed: 1, ease: "linear" as const }] },
    };
    const past: Record<string, number> = {};
    for (const [how, turn] of Object.entries(turns)) {
      const timeline = emptyTimeline(project.id);
      timeline.tracks[1]!.clips = [makeMediaClip("tone", 1, 2, 0, { ...turn, effects: passed })];
      const through = await rendered(project, timeline, 0, 1.5);
      // Its own last 10 ms still sound, and the 10 ms after its end, where the next clip would be, are silent.
      expect(rms(through, 0.985, 0.999), how).toBeGreaterThan(-30);
      past[how] = Math.round(rms(through, 1.001, 1.009));
    }
    for (const [how, level] of Object.entries(past)) expect(level, `${how}: ${JSON.stringify(past)}`).toBeLessThan(-60);
  });

  /** Each side of the stereo mix the timeline plays from `start` to `end`, at 48 kHz. */
  async function renderedSides(project: Project, timeline: Timeline, start: number, end: number): Promise<{ left: Int16Array; right: Int16Array }> {
    const graph = await buildFilterGraph(project, timeline, { start, end }, { mediaRoot: dir, audioOnly: true, pictureOnly: false,
      audioSamples: Math.round((end - start) * 48000) });
    let stdout: Buffer;
    try {
      ({ stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", ...graph.args, "-f", "s16le", "-ac", "2", "-ar", "48000", "-"], { maxStdout: 32 * 1024 * 1024 }));
    } finally { await graph.cleanup(); }
    const both = new Int16Array(stdout.buffer, stdout.byteOffset, stdout.byteLength / 2);
    return { left: both.filter((_, i) => i % 2 === 0), right: both.filter((_, i) => i % 2 === 1) };
  }

  it("pans a mono microphone toward one side and keeps its sound on both", async () => {
    const mic = path.join(dir, "mic.wav");
    await runCapture(resolveFfmpeg(), ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:d=2", "-ac", "1", mic]);
    const project = createProject("Pan");
    project.media.push({ id: "mic", kind: "audio", name: "mic.wav", path: mic, duration: 2, hasAudio: true });
    const plain = emptyTimeline(project.id);
    plain.tracks[1]!.clips = [makeMediaClip("mic", 0, 2, 0)];
    const panned = (value: number) => {
      const timeline = structuredClone(plain);
      (timeline.tracks[1]!.clips[0] as { effects: Effect[] }).effects = [{ type: "pan", params: { value }, enabled: true }];
      return timeline;
    };
    const centre = await renderedSides(project, plain, 0, 1);
    const level = rms(centre.right, 0.1, 0.9);
    expect(rms(centre.left, 0.1, 0.9)).toBeCloseTo(level, 1);
    // Halfway to the right: the right side plays as it did, and the left 3 dB under it.
    const right = await renderedSides(project, panned(0.5), 0, 1);
    expect(rms(right.right, 0.1, 0.9)).toBeCloseTo(level, 1);
    expect(rms(right.left, 0.1, 0.9)).toBeCloseTo(level - 3, 0);
    // All the way to the left: the left side plays as it did, and the right is silent.
    const left = await renderedSides(project, panned(-1), 0, 1);
    expect(rms(left.left, 0.1, 0.9)).toBeCloseTo(level, 1);
    expect(rms(left.right, 0.1, 0.9)).toBeLessThan(-80);
  });

  it("limits a sound without holding it back: no gap where a clip or a section starts, and none of its end lost", async () => {
    const tone = path.join(dir, "limited.wav");
    await runCapture(resolveFfmpeg(), ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:d=4", "-ac", "1", tone]);
    const project = createProject("Limiter");
    project.media.push({ id: "tone", kind: "audio", name: "limited.wav", path: tone, duration: 4, hasAudio: true });
    const plain = emptyTimeline(project.id);
    // The clip starts half a second in, so a sound held back shows as silence at its start.
    plain.tracks[1]!.clips = [makeMediaClip("tone", 0, 2, 0.5)];
    const before = await rendered(project, plain, 0, 3);
    /** The most any sample of `s` differs from the sound without a limiter, which is far under the limit. */
    const apart = (s: Int16Array, from: number, to: number, offset = 0) => {
      let worst = 0;
      for (let i = Math.round(from * 48000); i < Math.round(to * 48000); i++) worst = Math.max(worst, Math.abs(s[i]! - before[i + Math.round(offset * 48000)]!));
      return worst;
    };
    for (const attack of [5, 80]) {
      const limited = structuredClone(plain);
      (limited.tracks[1]!.clips[0] as { effects: Effect[] }).effects = [{ type: "limiter", params: { attack }, enabled: true }];
      const after = await rendered(project, limited, 0, 3);
      // The clip's first 5 ms and its last are its own sound, where they were.
      expect(rms(after, 0.5, 0.505), `attack ${attack}`).toBeCloseTo(rms(before, 0.5, 0.505), 0);
      expect(rms(after, 2.495, 2.5), `attack ${attack}`).toBeCloseTo(rms(before, 2.495, 2.5), 0);
      expect(apart(after, 0.5, 2.5), `attack ${attack}`).toBeLessThan(40);
      expect(rms(after, 2.51, 3), `attack ${attack}`).toBeLessThan(-80);
    }
    // What follows the limiter keeps time by it: a fade out ends as smoothly after a long attack as without a limiter.
    // (AAC, as a camera records it: FFmpeg's limiter stamps the end of sound that arrives in AAC's frames out of order.)
    const aac = path.join(dir, "limited.m4a");
    await runCapture(resolveFfmpeg(), ["-v", "error", "-y", "-i", tone, "-c:a", "aac", aac]);
    project.media.push({ id: "aac", kind: "audio", name: "limited.m4a", path: aac, duration: 4, hasAudio: true });
    const faded = emptyTimeline(project.id);
    faded.tracks[1]!.clips = [makeMediaClip("aac", 0, 2, 0.5, { audioFadeOut: 0.5 })];
    const fadedLimited = structuredClone(faded);
    (fadedLimited.tracks[1]!.clips[0] as { effects: Effect[] }).effects = [{ type: "limiter", params: { attack: 80 }, enabled: true }];
    const fade = await rendered(project, faded, 0, 3), limitedFade = await rendered(project, fadedLimited, 0, 3);
    let worst = 0;
    for (let i = 0; i < fade.length; i++) worst = Math.max(worst, Math.abs(limitedFade[i]! - fade[i]!));
    expect(worst).toBeLessThan(40);
    // A limiter on the whole mix: each section of playback starts on its sound, not on a gap.
    const master = { ...structuredClone(plain), audioEffects: [{ type: "limiter", params: {}, enabled: true }] };
    for (const start of [1, 1.5]) {
      const section = await rendered(project, master, start, start + 0.5);
      expect(rms(section, 0, 0.005), `section at ${start}`).toBeCloseTo(rms(before, start, start + 0.005), 0);
      expect(apart(section, 0, 0.5, start), `section at ${start}`).toBeLessThan(40);
    }
  });
});
