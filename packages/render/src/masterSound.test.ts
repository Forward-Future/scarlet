import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createProject, emptyTimeline, makeMediaClip, sourceOffsetAt, speedRampSlices, type Effect, type MediaClip, type Project, type Timeline } from "@scarlet/timeline";
import * as ffmpeg from "./exec.js";
import { runCapture, resolveFfmpeg, resolveFfprobe } from "./exec.js";
import { loudnessReady, renderProgramAudio, renderSectionSound, resolveLoudness, SECTION_MIXERS } from "./programAudio.js";
import { auditionEdit, auditionRange } from "./inspection.js";
import { sectionSoundKey } from "./masterSound.js";
import { renderRange, renderRangeAudio } from "./render.js";
import { renderFullCached, renderPlaybackSegment } from "./segments.js";

// Sections are mixed side by side only with eight cores or more, so every computer that runs these has eight.
vi.mock("node:os", async load => ({ ...await load<typeof import("node:os")>(), availableParallelism: () => 8 }));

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
  async function excerptSamples(file: string, count: number) {
    // Some decoders return the padding in the final 1024-sample AAC packet. The stream clock
    // must still end at the exact requested sample, and every requested sample must decode.
    const { stdout } = await runCapture(resolveFfprobe(), ["-v", "error", "-select_streams", "a:0",
      "-show_entries", "stream=time_base,start_pts,duration_ts", "-of", "json", file]);
    expect(JSON.parse(stdout.toString()).streams[0]).toMatchObject({ time_base: `1/${SR}`, start_pts: 0, duration_ts: count });
    const decoded = await samples(file);
    expect(decoded.length).toBeGreaterThanOrEqual(count);
    expect(decoded.length).toBeLessThan(count + 1024);
    return decoded.subarray(0, count);
  }
  it("keeps the entire soundtrack when a single camera section meets a section mixed from many cuts", async () => {
    const file = path.join(dir, "camera.wav");
    await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=20",
      "-ac", "2", "-c:a", "pcm_s16le", file]);
    const camera = createProject("Camera sound", { sampleRate: SR, audioChannels: 2 });
    camera.media.push({ id: "cam", kind: "audio", name: "Camera", path: file, duration: 20, hasAudio: true });
    const edit = emptyTimeline(camera.id);
    // Without an explicit common format the first ALAC section is 16-bit and the second
    // is 24-bit. A single decoder then drops or misreads samples at the boundary.
    edit.tracks[1]!.clips = [makeMediaClip("cam", 0, 10, 0), ...Array.from({ length: 20 }, (_, i) =>
      makeMediaClip("cam", i / 2, (i + 1) / 2, 10 + i / 2))];
    const output = await renderProgramAudio(camera, edit, dir, { mediaRoot: dir });
    const pcm = await excerptSamples(output, 20 * SR);
    for (let second = 0; second < 20; second++) {
      let crossings = 0;
      for (let i = second * SR + 1; i < (second + 1) * SR; i++) {
        if (pcm[i - 1]! < 0 && pcm[i]! >= 0) crossings++;
      }
      expect(Math.abs(crossings - 440)).toBeLessThan(3);
    }
  });

  it("encodes one continuous soundtrack for overlapping previews of the same busy edit", async () => {
    const cache = path.join(dir, "shared-program");
    await fs.mkdir(cache);
    const edit = emptyTimeline(project.id);
    const clips = edit.tracks[1]!.clips = Array.from({ length: 20 }, (_, i) => makeMediaClip("tone", 0, 1, i));
    const render = (signal?: AbortSignal) => renderProgramAudio(project, edit, cache, { mediaRoot: dir, quality: "preview", signal });
    const previous = new AbortController();
    const run = ffmpeg.runFfmpeg;
    const spy = vi.spyOn(ffmpeg, "runFfmpeg").mockImplementation((args, options) => {
      // The original preview is dropped while another one still needs this same soundtrack.
      if (args.includes("aac")) previous.abort(new Error("left"));
      return run(args, options);
    });
    try {
      const [, first] = await Promise.all([expect(render(previous.signal)).rejects.toThrow("left"), render()]);
      expect(spy.mock.calls.filter(([args]) => args.includes("aac"))).toHaveLength(1);
      const original = await excerptSamples(first, 20 * SR);
      spy.mockClear();
      expect(await render()).toBe(first);
      expect(spy).not.toHaveBeenCalled();
      clips[0]!.volume = 0.25;
      const changed = await render();
      expect(changed).not.toBe(first);
      const quieter = await excerptSamples(changed, 20 * SR);
      expect(level(quieter, 0, SR) - level(original, 0, SR)).toBeCloseTo(-12, 0);
      expect((await fs.readdir(cache)).filter(name => name.includes(".part."))).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  it("has ffprobe read the length of a sound file it can't read itself", async () => {
    const cache = path.join(dir, "odd-ending");
    await fs.mkdir(cache);
    const run = ffmpeg.runFfmpeg;
    const written = vi.spyOn(ffmpeg, "runFfmpeg").mockImplementation(async (args, options) => {
      const result = await run(args, options);
      // Bytes that belong to nothing, which ffprobe and every player step over.
      await fs.appendFile(args.at(-1)!, Buffer.alloc(9));
      return result;
    });
    const probed = vi.spyOn(ffmpeg, "runCapture");
    try {
      const file = await renderProgramAudio(project, withMaster([]), cache, { mediaRoot: dir, quality: "preview" });
      expect(probed.mock.calls.filter(([program]) => program === resolveFfprobe()).length).toBeGreaterThan(0);
      await excerptSamples(file, 6 * SR);
    } finally { written.mockRestore(); probed.mockRestore(); }
  });

  it("mixes a video's sections side by side into the same soundtrack, and holds a second mix to the room that is left", async () => {
    const file = path.join(dir, "long.wav");
    await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "sine=frequency=330:sample_rate=48000:duration=40", "-ac", "2", file]);
    const camera = createProject("Long sound", { fps: 30, sampleRate: SR, audioChannels: 2 });
    camera.media.push({ id: "long", kind: "audio", name: "Long", path: file, duration: 40, hasAudio: true });
    const edit = (volume: number) => {
      const timeline = emptyTimeline(camera.id);
      timeline.tracks[1]!.clips = Array.from({ length: 20 }, (_, i) => ({ ...makeMediaClip("long", 2 * i, 2 * i + 2, 2 * i), volume }));
      return timeline;
    };
    let running = 0, most = 0, mixed = 0;
    const run = ffmpeg.runFfmpeg;
    const spy = vi.spyOn(ffmpeg, "runFfmpeg").mockImplementation(async (args, options) => {
      if (!args.includes("alac")) return run(args, options);
      mixed++;
      most = Math.max(most, ++running);
      try { return await run(args, options); } finally { running--; }
    });
    const render = async (name: string, volume: number, concurrency?: number) => {
      const cache = path.join(dir, name);
      await fs.mkdir(cache, { recursive: true });
      return fs.readFile(await renderProgramAudio(camera, edit(volume), cache, { mediaRoot: dir, concurrency }));
    };
    try {
      const alone = await render("one-at-a-time", 1, 1);
      expect({ mixed, most }).toEqual({ mixed: 4, most: 1 });
      const [together] = await Promise.all([render("side-by-side", 1), render("side-by-side", 0.5)]);
      expect(together!.equals(alone)).toBe(true);
      expect(mixed).toBe(12);
      expect(SECTION_MIXERS).toBe(2);
      expect(most).toBeGreaterThanOrEqual(2);
      expect(most).toBeLessThanOrEqual(3);
      expect(running).toBe(0);
      // An export that has no picture to encode beside its sound mixes as many as it asks for.
      await render("as-asked", 1, 4);
      expect(most).toBe(4);
      // One that has mixes no more at once for encoding more pictures at once, and one at a time when it is held to that.
      // A cut's file has one encoder as its share of the machine, and says that its sound isn't held to it.
      const sound: Buffer[] = [];
      for (const [concurrency, together, soundTogether] of [[4, 2], [1, 1], [1, 2, true]] as const) {
        most = 0;
        const cache = path.join(dir, `beside-${concurrency}-${together}`);
        await renderFullCached(camera, edit(1), cache, path.join(dir, `beside-${concurrency}-${together}.mp4`), { mediaRoot: dir, quality: "preview", hwaccel: "none", concurrency, soundTogether });
        expect(most).toBe(together);
        sound.push(await fs.readFile(path.join(cache, (await fs.readdir(cache)).find(name => name.startsWith("program-"))!)));
      }
      expect(sound.every(bytes => bytes.equals(sound[0]!))).toBe(true);
    } finally { spy.mockRestore(); }
  });

  it("checks a short soundtrack's length without starting ffprobe, and leaves one that is wrong to it", async () => {
    const timeline = emptyTimeline(project.id);
    timeline.tracks[1]!.clips = [makeMediaClip("tone", 0, 3, 0)];
    const cache = path.join(dir, "checked-here");
    await fs.mkdir(cache);
    const probes = () => spy.mock.calls.filter(([, args]) => args.includes("stream=start_pts,time_base,duration_ts")).length;
    const spy = vi.spyOn(ffmpeg, "runCapture"), run = ffmpeg.runFfmpeg;
    const write = vi.spyOn(ffmpeg, "runFfmpeg");
    try {
      await renderProgramAudio(project, timeline, cache, { mediaRoot: dir });
      expect(probes()).toBe(0);
      // FFmpeg ends well, with half the sound.
      write.mockImplementation((args, options) => run([...args.slice(0, -1), "-t", "1.5", args.at(-1)!], options));
      await expect(renderProgramAudio(project, { ...timeline, tracks: timeline.tracks.map(t => ({ ...t, clips: t.clips.map(c => ({ ...c, volume: 0.5 })) })) } as Timeline, cache, { mediaRoot: dir }))
        .rejects.toThrow("does not match the edit’s length");
      expect(probes()).toBe(1);
    } finally { spy.mockRestore(); write.mockRestore(); }
  });

  it("keeps whole takes together and reuses their sound after a trim moves the cuts", async () => {
    const cache = path.join(dir, "shifted-sound"), file = path.join(dir, "takes.wav");
    await fs.mkdir(cache);
    await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "sine=frequency=660:sample_rate=48000:duration=36", file]);
    const camera = createProject("Takes", { fps: 30, sampleRate: SR, audioChannels: 1 });
    camera.media.push({ id: "take", kind: "audio", name: "Takes", path: file, duration: 36, hasAudio: true });
    const edit = emptyTimeline(camera.id);
    // A dense opening forces section mixing. Each later take ends just past ten seconds.
    const clips = edit.tracks[1]!.clips = [
      ...Array.from({ length: 16 }, (_, i) => makeMediaClip("take", i / 2, (i + 1) / 2, i / 2)),
      makeMediaClip("take", 9, 20, 8), makeMediaClip("take", 22, 33, 19),
    ];
    const render = () => renderProgramAudio(camera, edit, cache, { mediaRoot: dir });
    const mixes = async () => (await fs.readdir(cache)).filter(file => file.startsWith("mix-"));
    await render();
    const before = await mixes();
    expect(before).toHaveLength(3);
    clips.shift();
    for (const clip of clips) clip.timelineIn -= 0.5;
    const output = await render();
    expect((await mixes()).filter(name => !before.includes(name))).toHaveLength(1);
    const pcm = await excerptSamples(output, 29.5 * SR);
    for (const join of [7.5, 18.5]) expect(level(pcm, join * SR, join * SR + 480)).toBeGreaterThan(-30);
  });

  it("keeps AAC packet times on exact samples across fractional-rate mix sections", async () => {
    const fps = 24000 / 1001;
    const camera = { ...project, settings: { ...project.settings, fps } };
    const edit = emptyTimeline(camera.id);
    // At frame 192 the sample count is 384384. Dividing by the rate and then
    // the time base can truncate this exact integer to 384383.
    edit.tracks[1]!.clips = [
      ...Array.from({ length: 16 }, (_, i) => makeMediaClip("tone", 0, 12 / fps, i * 12 / fps)),
      makeMediaClip("tone", 0, 96 / fps, 192 / fps),
      makeMediaClip("tone", 0, 96 / fps, 288 / fps),
    ];
    const file = await renderProgramAudio(camera, edit, dir, { mediaRoot: dir });
    const { stdout } = await runCapture(resolveFfprobe(), ["-v", "error", "-select_streams", "a:0",
      "-show_entries", "packet=pts,duration", "-of", "json", file]);
    const packets: { pts: number; duration: number }[] = JSON.parse(stdout.toString()).packets;
    expect(packets.length).toBeGreaterThan(700);
    for (const [i, packet] of packets.entries()) {
      expect(packet.pts).toBe((i - 1) * 1024);
      if (i < packets.length - 1) expect(packet.duration).toBe(1024);
    }
  });

  it("rejects a successful but short encode before publishing it and retries cleanly", async () => {
    const cache = path.join(dir, "short-program");
    await fs.mkdir(cache);
    const run = ffmpeg.runFfmpeg;
    const spy = vi.spyOn(ffmpeg, "runFfmpeg").mockImplementationOnce((args, opts) =>
      run([...args.slice(0, -1), "-t", "1", args.at(-1)!], opts));
    const render = () => renderProgramAudio(project, withMaster([]), cache, { mediaRoot: dir });
    try {
      await expect(render()).rejects.toThrow("does not match the edit");
      expect(await fs.readdir(cache)).toEqual([]);
    } finally { spy.mockRestore(); }
    await excerptSamples(await render(), 6 * SR);
  });

  it("plays the same samples on both sides of a fractional cut as one continuous read", async () => {
    const timeline = withMaster([]);
    timeline.tracks[1]!.clips = [makeMediaClip("tone", 0, 5, 0.49 / SR)];
    const cache = path.join(dir, "fractional-samples");
    await fs.mkdir(cache, { recursive: true });
    const read = async (start: number, end: number) =>
      samples(await renderSectionSound(project, timeline, { start, end }, cache, { mediaRoot: dir }));
    const boundary = 1 + 0.51 / SR;
    const all = await read(0, 2), left = await read(0, boundary), right = await read(boundary, 2);
    expect(all.length).toBe(2 * SR);
    expect(left.length + right.length).toBe(all.length);
    expect(Buffer.concat([Buffer.from(left.buffer), Buffer.from(right.buffer)]).equals(Buffer.from(all.buffer))).toBe(true);
  });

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

  it("keeps dialogue audible when the first mix input starts after the outgoing clip", async () => {
    const timeline = withMaster([
      { type: "loudnorm", params: { i: -16, measured: -16 }, enabled: true },
      { type: "limiter", params: { limitDb: -1.3 }, enabled: true },
    ]);
    // The master effects hear a short lead-in. The first input starts at the cut,
    // while the next input plays through the lead-in and ends one frame later.
    const recording = path.join(dir, "dialogue.mkv");
    await runCapture(resolveFfmpeg(), ["-v", "error", "-i", path.join(dir, "tone.wav"), "-c:a", "aac", recording]);
    const inputs = { ...project, media: [...project.media, { ...project.media[0]!, id: "dialogue", path: recording }] };
    timeline.tracks[0]!.clips = [makeMediaClip("dialogue", 1.893914, 4.893914, 3)];
    timeline.tracks[1]!.clips = [makeMediaClip("tone", 0, 3 + 1 / 30, 0, { volume: 0.04 })];
    const played = path.join(dir, "return-to-dialogue.mp4");
    await renderPlaybackSegment(inputs, timeline, { start: 3, end: 5 }, dir, played, { mediaRoot: dir, hwaccel: "none", height: 90 });
    const section = await samples(played);
    expect(section.length).toBe(2 * SR);
    expect(level(section, SR / 10, SR / 2)).toBeGreaterThan(-10);
    expect(level(section, SR, 2 * SR)).toBeGreaterThan(-35);
  });

  it("auditions the exact preview samples across a cut with frame rounding and compressor pre-roll, without video", async () => {
    const timeline = withMaster([{ type: "compressor", params: { thresholdDb: -30, ratio: 8, attack: 10, release: 1500 }, enabled: true }]);
    timeline.tracks[1]!.clips = [makeMediaClip("tone", 0, 3.5, 0), makeMediaClip("tone", 4.1, 6, 3.5)];
    const asked = { start: 3.021, end: 4.009 };
    const range = auditionRange(asked, project.settings.fps);
    expect(range).toEqual({ start: 3, end: 121 / 30 });
    const opts = { mediaRoot: dir, hwaccel: "none" as const };
    const video = path.join(dir, "preview.mp4"), audio = path.join(dir, "audition.mp4");
    await renderRange(project, timeline, range, video, opts);
    await renderRangeAudio(project, timeline, range, audio, opts);
    const { stdout } = await runCapture(resolveFfprobe(), ["-v", "error", "-show_entries", "stream=codec_type", "-of", "csv=p=0", audio]);
    expect(stdout.toString().trim()).toBe("audio");
    const expected = await samples(video), actual = await samples(audio);
    expect(expected.length).toBeGreaterThan(SR);
    expect(Buffer.from(actual.buffer).equals(Buffer.from(expected.buffer))).toBe(true);
    for (const start of [0, Number.EPSILON, asked.start - range.start]) {
      const heard = { start, end: asked.end - range.start };
      const wav = Buffer.from(await auditionEdit(audio, heard), "base64");
      expect(wav.equals(Buffer.from(await auditionEdit(video, heard), "base64"))).toBe(true);
      expect(wav.length).toBe(44 + 2 * Math.round((heard.end - start) * 16000));
      expect(wav.subarray(44, 44 + 320).some(byte => byte !== 0)).toBe(true);
    }
  });

  it("plays a compressor and a limiter on the whole mix as the export has them, mid-video", async () => {
    const timeline = withMaster([
      { type: "compressor", params: { thresholdDb: -30, ratio: 8, attack: 10, release: 1500 }, enabled: true },
      { type: "limiter", params: { limitDb: -6 }, enabled: true },
    ]);
    const { worst, error } = await compare("compressor", timeline, 3, 5);
    expect(worst).toBeLessThan(0.25);
    expect(error).toBeLessThan(-30);
  });

  it("leaves a mix over full scale to the limiter on the whole mix in an export of many clips", async () => {
    const timeline = withMaster([{ type: "limiter", params: { limitDb: -1 }, enabled: true }]);
    // The tone reaches 2.4 times full scale. The silent clips make the export join sections mixed on their own.
    timeline.tracks[1]!.clips = [makeMediaClip("tone", 0, 6, 0, { volume: 3 })];
    timeline.tracks[0]!.clips = Array.from({ length: 17 }, (_, i) => makeMediaClip("tone", 0, 0.1, i / 4, { volume: 0.000001 }));
    const { worst, error } = await compare("over-full-scale", timeline, 1, 2);
    expect(worst).toBeLessThan(0.25);
    expect(error).toBeLessThan(-30);
  });

  /** A tone that never changes, long enough for several sections. */
  async function steadySound(): Promise<Project> {
    const file = path.join(dir, "steady.wav");
    await runCapture(resolveFfmpeg(), ["-v", "error", "-y", "-f", "lavfi", "-i", `aevalsrc='0.5*sin(2*PI*313*t)':s=${SR}:d=40`, file]);
    return { ...project, media: [{ id: "steady", kind: "audio", name: "steady.wav", path: file, hash: "steady", duration: 40, hasAudio: true }] };
  }
  const slowCompressor: Effect = { type: "compressor", params: { thresholdDb: -60, ratio: 1.01, attack: 1, release: 3000 }, enabled: true };

  it.each<[string, Partial<MediaClip>, number, Effect[]?]>([
    ["at 1.25x", { speed: 1.25 }, 26],
    ["backwards at 1.25x", { speed: 1.25, reverse: true }, 26],
    ["through a speed ramp", { speedKeyframes: [{ time: 0, speed: 1, ease: "linear" }, { time: 26, speed: 1.5, ease: "linear" }] }, 26],
    // The compressor in the last section hears back to the clip's start, and the one in the first only its own part.
    ["at 1.25x with a slow compressor", { speed: 1.25, effects: [slowCompressor] }, 6],
    // On the whole mix, it has the last section mixed from the clip's start too.
    ["at 1.25x under a slow compressor", { speed: 1.25 }, 6, [slowCompressor]],
  ])("plays sound %s through the player's sections and the export's without a click", async (name, patch, seconds, audioEffects) => {
    const steady = await steadySound();
    const timeline: Timeline = { ...emptyTimeline(steady.id), audioEffects };
    timeline.tracks[1]!.clips = [makeMediaClip("steady", 0.1, 0.1 + seconds * 1.25, 0, patch)];
    // The tone itself bends by 0.001 at most from one sample to the next, and a click by a tenth or more.
    const expectSmooth = (s: Float32Array, where: string) => {
      let bend = 0, at = 0;
      for (let i = SR / 10; i < (seconds - 0.1) * SR; i++) {
        const b = Math.abs(s[i + 1]! - 2 * s[i]! + s[i - 1]!);
        if (b > bend) { bend = b; at = i / SR; }
      }
      expect(bend, `${where} at ${at} s`).toBeLessThan(0.01);
    };
    const cache = path.join(dir, `cache-${name.replace(/\W+/g, "-")}`);
    await fs.mkdir(cache);
    const played = new Float32Array(seconds * SR);
    for (let start = 0; start < seconds; start += 4) {
      played.set(await samples(await renderSectionSound(steady, timeline, { start, end: Math.min(seconds, start + 4) }, cache, { mediaRoot: dir })), start * SR);
    }
    expectSmooth(played, "player");
    timeline.tracks[0]!.clips = Array.from({ length: 17 }, (_, i) => makeMediaClip("steady", 0, 0.1, i, { volume: 0.000001 }));
    expectSmooth(await samples(await renderProgramAudio(steady, timeline, cache, { mediaRoot: dir })), "export");
  }, 120_000);

  it("makes the last section of a sped-up clip under a slow compressor again, now that the one before it is stretched in blocks", async () => {
    const steady = await steadySound();
    const cache = await fs.mkdtemp(path.join(dir, "joined-name-"));
    const name = async (speed: number) => {
      const timeline: Timeline = { ...emptyTimeline(steady.id), audioEffects: [slowCompressor] };
      timeline.tracks[1]!.clips = [makeMediaClip("steady", 0.1, 0.1 + 6 * speed, 0, { speed })];
      return path.basename(await renderSectionSound(steady, timeline, { start: 4, end: 6 }, cache, { mediaRoot: dir }));
    };
    // The names both had before. The compressor hears back to the start of the clip, which is whole in what is mixed.
    expect(await name(1)).toBe("section-9f9661c83258d2506e95d92685bc3516ba4545343bbf52f89b7e4cff9ab8d62e.m4a");
    expect(await name(1.25)).not.toBe("section-4097d188bef696f53702d874884926a368ff6987f59cc80bb820307a958cd28c.m4a");
  });

  it("gives a section of a speed ramp one name only for the same sound, wherever its clip ends", async () => {
    const steady = await steadySound();
    const section = async (keys: [time: number, speed: number][], seconds: number, start: number, end: number) => {
      const ramp = { speed: 1, speedKeyframes: keys.map(([time, speed]) => ({ time, speed, ease: "linear" as const })) };
      const timeline = emptyTimeline(steady.id);
      timeline.tracks[1]!.clips = [makeMediaClip("steady", 1, 1 + sourceOffsetAt(ramp, seconds), 0, ramp)];
      const cache = await fs.mkdtemp(path.join(dir, "ramp-names-"));
      const file = await renderSectionSound(steady, timeline, { start, end }, cache, { mediaRoot: dir });
      return { name: path.basename(file), sound: await samples(file), speed: speedRampSlices(ramp, 0, seconds).at(-1)!.speed };
    };
    // The speed after the ramp is worked out from the clip's length, and comes out at 1 or a hair to either side of it.
    const [exact, over, under] = [await section([[0, 1.4], [3, 1]], 14, 8, 12), await section([[0, 1.4], [3, 1]], 15.5, 8, 12), await section([[0, 1.4], [3, 1]], 15.7, 8, 12)];
    expect(exact!.speed).toBe(1);
    expect(over!.speed).toBeGreaterThan(1);
    expect(under!.speed).toBeLessThan(1);
    for (const other of [over!, under!]) {
      expect(other.name).toBe(exact!.name);
      expect(other.sound.reduce((worst, s, i) => Math.max(worst, Math.abs(s - exact!.sound[i]!)), 0)).toBeLessThan(0.001);
    }
    // A clip that ends inside its ramp has the ramp's steps counted to its end. This one ends as far on as a section hears.
    const bend: [number, number][] = [[2, 1], [4, 1.7], [7, 1]];
    expect((await section(bend, 6.5, 3, 4.5)).name).not.toBe((await section(bend, 15, 3, 4.5)).name);
  });

  it.each(["clip", "track"] as const)("keeps a %s compressor's release across playback and partial export boundaries", async scope => {
    const effects: Effect[] = [{ type: "compressor", params: { thresholdDb: -30, ratio: 8, attack: 10, release: 1500 }, enabled: true }];
    const timeline = withMaster([]);
    const track = timeline.tracks[1]!;
    if (scope === "track") track.effects = effects;
    else track.clips = [makeMediaClip("tone", 0, 6, 0, { effects })];
    const { worst, exported } = await compare(scope + "-release", timeline, 3, 5);
    expect(worst).toBeLessThan(0.25);
    const cache = path.join(dir, "cache-" + scope + "-release");
    const partial = await samples(await renderProgramAudio(project, timeline, cache, {
      mediaRoot: dir, exportRange: { start: 3, end: 5 },
    }));
    expect(level(partial, 0, SR / 50)).toBeCloseTo(level(exported, 3 * SR, 3 * SR + SR / 50), 0);
  });

  it("carries a clip compressor across an internal export join and trims a partial mix to the requested samples", async () => {
    const timeline = withMaster([{ type: "limiter", params: { limitDb: -1 }, enabled: true }]);
    timeline.tracks[1]!.clips = [makeMediaClip("tone", 0, 6, 7, { effects: [
      { type: "compressor", params: { thresholdDb: -30, ratio: 8, attack: 10, release: 1500 }, enabled: true },
    ] })];
    const cache = path.join(dir, "cache-long-release");
    await fs.mkdir(cache, { recursive: true });
    const reference = await samples(await renderProgramAudio(project, timeline, cache, { mediaRoot: dir }));
    // Compare the same AAC starting point. Its first packet differs from the middle of a continuous encode.
    const options = { mediaRoot: dir, exportRange: { start: 10, end: 12 } };
    const excerpt = await samples(await renderProgramAudio(project, timeline, cache, options));
    // Force the long mix path and a boundary at ten seconds, just after the level drops.
    timeline.tracks[0]!.clips = Array.from({ length: 16 }, (_, i) =>
      makeMediaClip("tone", 0, 0.1, 10 + i, { volume: 0.000001 }));
    const full = await samples(await renderProgramAudio(project, timeline, cache, { mediaRoot: dir }));
    const part = await excerptSamples(await renderProgramAudio(project, timeline, cache, options), 2 * SR);
    for (const offset of [0, SR / 2, SR, 2 * SR - SR / 50]) {
      const at = 10 * SR + offset;
      const expected = level(reference, at, at + SR / 50);
      expect(Math.abs(level(full, at, at + SR / 50) - expected)).toBeLessThan(0.25);
      const partialLevel = level(part, offset, offset + SR / 50);
      expect(Math.abs(partialLevel - level(excerpt, offset, offset + SR / 50))).toBeLessThan(0.25);
      expect(Math.abs(partialLevel - expected)).toBeLessThan(offset === 0 ? 0.5 : 0.25);
    }
  });

  it("keeps the previous clip's effect on a standalone range without extending its output", async () => {
    const timeline = withMaster([{ type: "compressor", params: { thresholdDb: -30, ratio: 8, release: 1500 }, enabled: true }]);
    timeline.tracks[1]!.clips = [makeMediaClip("tone", 0, 3, 0), makeMediaClip("tone", 3, 6, 3)];
    const cache = path.join(dir, "cache-direct");
    await fs.mkdir(cache, { recursive: true });
    const full = await samples(await renderProgramAudio(project, timeline, cache, { mediaRoot: dir }));
    const file = path.join(dir, "direct.mp4");
    await renderRange(project, timeline, { start: 3, end: 5 }, file, { mediaRoot: dir, hwaccel: "none" });
    const part = await excerptSamples(file, 2 * SR);
    expect(level(part, SR / 10, SR / 5)).toBeCloseTo(level(full, 3.1 * SR, 3.2 * SR), 0);
  });

  it("includes a silent ending in a whole-program loudness measurement", () => {
    const timeline = withMaster([{ type: "loudnorm", params: {}, enabled: true }]);
    const range = { start: 0, end: 2 };
    const before = sectionSoundKey(project, timeline, range);
    timeline.tracks[0]!.clips.push(makeMediaClip("tone", 0, 1, 6, { volume: 0 }));
    expect(sectionSoundKey(project, timeline, range)).not.toBe(before);
  });

  it("sets the video's loudness once, for the player and the export alike", async () => {
    const timeline = withMaster([{ type: "loudnorm", params: { i: -16 }, enabled: true }]);
    const { worst, error, exported } = await compare("loudnorm", timeline, 3, 5);
    expect(worst).toBeLessThan(0.25);
    expect(error).toBeLessThan(-30);
    // One gain for the whole video: the loud part sits at the target, and the quiet part stays as far below it.
    expect(level(exported, 0.5 * SR, 2.5 * SR) - level(exported, 3.5 * SR, 5.5 * SR)).toBeCloseTo(20 * Math.log10(0.8 / 0.05), 0);
  });

  it("plays before measurement, then reuses the picture with the exact export gain", async () => {
    const timeline = withMaster([{ type: "loudnorm", params: { i: -25, tp: -1 }, enabled: true }]);
    // A much louder second passage outside the opening sample changes the final gain.
    timeline.tracks[1]!.clips = [{ ...makeMediaClip("tone", 0, 6, 0), volume: 0.05 }, makeMediaClip("tone", 0, 6, 12)];
    const cache = path.join(dir, "deferred"), range = { start: 0, end: 4 };
    const opts = { mediaRoot: dir, height: 90, hwaccel: "none" as const };
    const play = async (name: string, temporaryLevels: boolean) => {
      const file = path.join(dir, name + ".mp4");
      await renderPlaybackSegment(project, timeline, range, cache, file, { ...opts, temporaryLevels });
      return samples(file);
    };
    const first = await play("temporary", true);
    expect(first.length).toBe(4 * SR);
    expect(await loudnessReady(project, timeline, cache)).toBe(false);
    // The opening is already near the requested level. Its quiet tail stays quiet.
    expect(Math.abs(level(first, SR, 2 * SR) + 25)).toBeLessThan(2);
    expect(level(first, SR, 2 * SR) - level(first, 3 * SR, 4 * SR)).toBeCloseTo(20 * Math.log10(16), 0);

    let lookups = 0;
    const previewSound = async (asset: Project["media"][number]) => {
      lookups++;
      return { ...asset, path: "removed-copy.wav", hash: "unavailable" };
    };
    const delivery = await samples(await renderProgramAudio(project, timeline, cache, { ...opts, previewSound }));
    expect(lookups).toBe(0);
    expect(await loudnessReady(project, timeline, cache)).toBe(true);
    const exact = await play("measured", false);
    expect(level(exact, SR, 2 * SR)).toBeCloseTo(level(delivery, SR, 2 * SR), 1);
    expect(level(exact, SR, 2 * SR)).toBeLessThan(level(first, SR, 2 * SR) - 10);
    const review = path.join(dir, "review.mp4");
    const result = await renderFullCached(project, timeline, cache, review, { ...opts, exportRange: range, temporaryLevels: true, previewSound });
    expect(lookups).toBe(1);
    expect(result.rendered).toBe(0);
    expect(level(await samples(review), SR, 2 * SR)).toBeCloseTo(level(first, SR, 2 * SR), 1);
    expect((await fs.readdir(cache)).filter(name => name.includes(".mp4.flac-"))).toHaveLength(2);
  });

  it("uses only audible preview copies in the section and keeps the original catalog for a retry", async () => {
    const source = project.media[0]!;
    const inputs = { ...project, media: [source, { ...source, id: "silent", hasAudio: false }, { ...source, id: "later" }] };
    const timeline = withMaster([]);
    timeline.tracks[1]!.clips.push(makeMediaClip("silent", 0, 2, 0), makeMediaClip("later", 0, 2, 6));
    const cache = path.join(dir, "section-copies");
    await fs.mkdir(cache);
    const range = { start: 0, end: 1 };
    const options = { mediaRoot: dir, temporaryLevels: true };
    const original = await renderSectionSound(inputs, timeline, range, cache, options);
    const copy = path.join(dir, "quiet.wav");
    await runCapture(resolveFfmpeg(), ["-v", "error", "-i", source.path, "-af", "volume=0.25", copy]);
    const requested: string[] = [];
    const play = (file?: string) => renderSectionSound(inputs, timeline, range, cache, {
      ...options, previewSound: async asset => {
        requested.push(asset.id);
        return file ? { ...asset, path: file, hash: file } : undefined;
      },
    });
    const preview = await play(copy);
    expect(preview).not.toBe(original);
    expect(level(await samples(original), 0, SR) - level(await samples(preview), 0, SR)).toBeCloseTo(12, 0);
    expect(await play()).toBe(original);
    expect(await play("missing-copy.wav")).toBe(original);
    expect(requested).toEqual(["tone", "tone", "tone"]);
    expect(inputs.media[0]).toBe(source);
  });

  it("checks nested clip, track and master measurements without changing explicit gains or the saved edit", async () => {
    const effect: Effect = { type: "loudnorm", params: { i: -17 }, enabled: true };
    const fixed: Effect = { ...effect, params: { measured: -20 } };
    const timeline = withMaster([effect]);
    const track = timeline.tracks[1]!;
    track.effects = [fixed, effect];
    track.clips = [makeMediaClip("tone", 0, 6, 0, { effects: [effect] })];
    const cache = path.join(dir, "nested");
    const before = JSON.stringify(timeline);
    const temporary = await resolveLoudness(project, timeline, cache, { mediaRoot: dir, temporaryLevels: true });
    expect(temporary.tracks[1]!.effects?.[0]?.params.measured).toBe(-20);
    expect(temporary.tracks[1]!.effects?.[1]?.params.measured).toBeGreaterThan(-70);
    const clipEffect = temporary.tracks[1]!.clips[0]?.kind === "media" ? temporary.tracks[1]!.clips[0].effects[0] : undefined;
    expect(clipEffect?.params.measured).toBe(-70);
    expect(temporary.audioEffects?.[0]?.params.measured).toBeGreaterThan(-70);
    expect(JSON.stringify(timeline)).toBe(before);
    expect(await loudnessReady(project, timeline, cache)).toBe(false);
    await resolveLoudness(project, timeline, cache, { mediaRoot: dir });
    expect(await loudnessReady(project, timeline, cache)).toBe(true);
    track.clips = [makeMediaClip("tone", 0, 5, 0, { effects: [effect] })];
    expect(await loudnessReady(project, timeline, cache)).toBe(false);
  });

  it("resumes a partial cache in clip order and checks nested gains again after a source changes", async () => {
    const cache = path.join(dir, "partial-levels");
    const effect: Effect = { type: "loudnorm", params: { i: -17 }, enabled: true };
    const timeline = withMaster([effect]);
    const track = timeline.tracks[1]!;
    track.effects = [effect];
    // Cross several reads of the same loud and quiet samples. The second effect on
    // each clip depends on the first, and both the track and master depend on them.
    track.clips = Array.from({ length: 12 }, (_, i) => {
      const start = i % 2 ? 4 : 0;
      return makeMediaClip("tone", start, start + 1, i, { effects: [effect, effect] });
    });
    const original = structuredClone(timeline);
    const opts = { mediaRoot: dir };
    const reference = await resolveLoudness(project, timeline, cache, opts);
    const before = await fs.readdir(cache);
    expect(await loudnessReady(project, timeline, cache)).toBe(true);
    expect(await resolveLoudness(project, timeline, cache, opts)).toEqual(reference);

    // Keep both aggregate measurements while removing the quiet clip's inputs.
    const quietOnly = emptyTimeline(project.id);
    quietOnly.tracks[1]!.clips = [track.clips[1]!];
    const quietCache = path.join(dir, "quiet-only");
    await resolveLoudness(project, quietOnly, quietCache, opts);
    const removed = await fs.readdir(quietCache);
    expect(removed).toHaveLength(2);
    await Promise.all(removed.map(name => fs.rm(path.join(cache, name))));

    const originalRun = ffmpeg.runFfmpeg;
    let active = 0, peak = 0;
    const run = vi.spyOn(ffmpeg, "runFfmpeg").mockImplementation(async (...args) => {
      peak = Math.max(peak, ++active);
      try { return await originalRun(...args); }
      finally { active--; }
    });
    try {
      expect(await loudnessReady(project, timeline, cache)).toBe(false);
      expect(run).not.toHaveBeenCalled();
      expect(await resolveLoudness(project, timeline, cache, opts)).toEqual(reference);
      expect(run).toHaveBeenCalledTimes(removed.length);
      expect(peak).toBe(1);
      expect(await loudnessReady(project, timeline, cache)).toBe(true);
      expect((await fs.readdir(cache)).sort()).toEqual(before.sort());
      expect(timeline).toEqual(original);
      const relinked = { ...project, media: project.media.map(asset => ({ ...asset, hash: "new-recording" })) };
      expect(await loudnessReady(relinked, timeline, cache)).toBe(false);
      expect(run).toHaveBeenCalledTimes(removed.length);
    } finally { run.mockRestore(); }
  });

  it("plays a video of many clips at the level its finished sections were made at, and measures it again for an export", async () => {
    const timeline = withMaster([{ type: "loudnorm", params: { i: -14 }, enabled: true }]);
    timeline.tracks[1]!.clips = Array.from({ length: 17 }, (_, i) => makeMediaClip("tone", 0, 1, i));
    const kept = { ...project, media: project.media.map(asset => ({ ...asset, hash: "tone" })) };
    const cache = await fs.mkdtemp(path.join(dir, "kept-level-"));
    expect(await loudnessReady(kept, timeline, cache)).toBe(false);
    // The name it had while a peak over full scale was still cut flat before it was measured, which read too low. The tone is at -5.6.
    await fs.writeFile(path.join(cache, "loudness-9d0b51f3aaedbb50ad151abe6de83e1f3a48dff0e57d055c2c70f2766fb33f33.json"), JSON.stringify({ lufs: -12 }));
    expect(await loudnessReady(kept, timeline, cache)).toBe(true);
    const played = await samples(await renderSectionSound(kept, timeline, { start: 4, end: 8 }, cache, { mediaRoot: dir }));
    const preview = await samples(await renderProgramAudio(kept, timeline, cache, { mediaRoot: dir, exportRange: { start: 4, end: 8 } }));
    expect(level(preview, SR, 3 * SR) - level(played, SR, 3 * SR)).toBeCloseTo(0, 0);
    const exported = await samples(await renderProgramAudio(kept, timeline, cache, { mediaRoot: dir, quality: "delivery" }));
    expect(level(played, SR, 3 * SR) - level(exported, 5 * SR, 7 * SR)).toBeCloseTo(12 - 5.6, 0);
    // The export's own level doesn't take its place.
    expect((await resolveLoudness(kept, timeline, cache, { mediaRoot: dir })).audioEffects![0]!.params.measured).toBe(-12);
  });

  it("keeps the whole length of a long video's sound with its loudness set", async () => {
    // Seventeen clips: the program is mixed in sections and joined before the effects on the whole mix.
    const timeline = emptyTimeline(project.id);
    timeline.tracks[1]!.clips = Array.from({ length: 17 }, (_, i) => makeMediaClip("tone", i * 0.3, i * 0.3 + 0.3, i * 0.3));
    const cache = path.join(dir, "cache-long");
    await fs.mkdir(cache, { recursive: true });
    const file = await renderProgramAudio(project, { ...timeline, audioEffects: [{ type: "loudnorm", params: {}, enabled: true }] }, cache, { mediaRoot: dir });
    expect((await samples(file)).length / SR).toBeCloseTo(5.1, 1);
  });

  it("measures track-level loudnorm once across the track without master audioEffects", async () => {
    const timeline = emptyTimeline(project.id);
    timeline.tracks[1]!.effects = [{ type: "loudnorm", params: { i: -16 }, enabled: true }];
    timeline.tracks[1]!.clips = [makeMediaClip("tone", 0, 6, 0)];
    const { worst, error, exported } = await compare("track-loudnorm", timeline, 3, 5);
    expect(worst).toBeLessThan(0.25);
    expect(error).toBeLessThan(-30);
    // One steady gain across the whole track: loud and quiet halves keep their original level ratio.
    expect(level(exported, 0.5 * SR, 2.5 * SR) - level(exported, 3.5 * SR, 5.5 * SR)).toBeCloseTo(20 * Math.log10(0.8 / 0.05), 0);

    // Track effects are pre-fader, so turning clip volume down still lowers the output instead of being undone.
    const lowered = emptyTimeline(project.id);
    lowered.tracks[1]!.effects = [{ type: "loudnorm", params: { i: -16 }, enabled: true }];
    lowered.tracks[1]!.clips = [makeMediaClip("tone", 0, 6, 0, { volume: 0.25 })];
    const cache = path.join(dir, "cache-track-loudnorm-lowered");
    await fs.mkdir(cache, { recursive: true });
    const quiet = await samples(await renderProgramAudio(project, lowered, cache, { mediaRoot: dir }));
    expect(level(exported, 0.5 * SR, 2.5 * SR) - level(quiet, 0.5 * SR, 2.5 * SR)).toBeCloseTo(12, 0);
  });

  it("measures clip-level loudnorm across the full clip even when playback slices its quiet half", async () => {
    const timeline = emptyTimeline(project.id);
    timeline.tracks[1]!.clips = [makeMediaClip("tone", 0, 6, 0, {
      effects: [{ type: "loudnorm", params: { i: -16 }, enabled: true }],
    })];
    const { worst, error, exported } = await compare("clip-loudnorm", timeline, 3, 5);
    expect(worst).toBeLessThan(0.25);
    expect(error).toBeLessThan(-30);
    expect(level(exported, 0.5 * SR, 2.5 * SR) - level(exported, 3.5 * SR, 5.5 * SR)).toBeCloseTo(20 * Math.log10(0.8 / 0.05), 0);
  });

  it("levels a piece shorter than the loudness meter's window as the pieces around it", async () => {
    const effects: Effect[] = [{ type: "loudnorm", params: { i: -20 }, enabled: true }];
    const timeline = emptyTimeline(project.id);
    timeline.tracks[1]!.clips = [makeMediaClip("tone", 3, 5, 0, { effects }), makeMediaClip("tone", 5, 5.3, 2, { effects }),
      makeMediaClip("tone", 3, 5, 2.3, { effects })];
    const { worst, exported } = await compare("short-piece", timeline, 0, 4);
    expect(worst).toBeLessThan(0.25);
    expect(level(exported, 2.125 * SR, 2.25 * SR) - level(exported, SR, 1.5 * SR)).toBeCloseTo(0, 0);
  });

  it("leaves a sliver of the room between levelled pieces as quiet beside them as it was recorded", async () => {
    const file = path.join(dir, "speech-and-room.wav");
    await runCapture(resolveFfmpeg(), ["-v", "error", "-y", "-f", "lavfi", "-i",
      `aevalsrc='if(between(t,3,4.5),0.001,0.15)*sin(2*PI*300*t)':s=${SR}:d=8`, file]);
    const spoken: Project = { ...project, media: [{ id: "spoken", kind: "audio", name: "speech.wav", path: file, duration: 8, hasAudio: true }] };
    const effects: Effect[] = [{ type: "loudnorm", params: { i: -14 }, enabled: true }];
    const timeline = emptyTimeline(spoken.id);
    timeline.tracks[1]!.clips = [makeMediaClip("spoken", 1, 3, 0, { effects }), makeMediaClip("spoken", 3.6, 3.9, 2, { effects }),
      makeMediaClip("spoken", 5, 7, 2.3, { effects })];
    const cache = await fs.mkdtemp(path.join(dir, "room-sliver-"));
    const exported = await samples(await renderProgramAudio(spoken, timeline, cache, { mediaRoot: dir }));
    // 43.5 dB apart in the recording. The sliver is measured with 3 s of it, and half of those are the pause.
    expect(level(exported, SR, 1.5 * SR) - level(exported, 2.0625 * SR, 2.25 * SR)).toBeGreaterThan(41);
  });

  it("hands off a continuous 24-bit WAV with the same master loudness as a video with many cuts", async () => {
    const timeline = withMaster([
      { type: "loudnorm", params: { i: -19 }, enabled: true },
      { type: "limiter", params: { limitDb: -1 }, enabled: true },
    ]);
    timeline.tracks[1]!.clips = Array.from({ length: 22 }, (_, i) => makeMediaClip("tone", 0, 0.5, i * 0.5));
    const cache = await fs.mkdtemp(path.join(dir, "wave-cache-"));
    const wavDirectory = await fs.mkdtemp(path.join(dir, "handoff-"));
    const wav = await renderProgramAudio(project, timeline, cache, { mediaRoot: dir, wavDirectory });
    const delivered = await renderProgramAudio(project, timeline, cache, { mediaRoot: dir });
    expect(path.dirname(wav)).toBe(wavDirectory);
    expect(path.dirname(delivered)).toBe(cache);
    const { stdout } = await runCapture(resolveFfprobe(), ["-v", "error", "-show_entries", "stream=codec_name,duration_ts", "-of", "json", wav]);
    expect(JSON.parse(stdout.toString()).streams[0]).toMatchObject({ codec_name: "pcm_s24le", duration_ts: 11 * SR });
    const [pcm, aac] = await Promise.all([samples(wav), samples(delivered)]);
    for (const start of [0.5, 9.9, 10.5]) {
      const a = Math.round(start * SR), b = a + SR / 5;
      expect(Math.abs(level(pcm, a, b) - level(aac, a, b))).toBeLessThan(0.25);
    }
  });

  it("does not blast quiet crossfade slivers at jump-cut segment boundaries with track loudnorm", async () => {
    // Each 1 s clip has -60 dB room-tone noise on its first/last 0.12 s and a -16 dB speech-level tone in the middle.
    // Twenty clips with 2-frame (66.7 ms) overlapping crossfades force sectionMixes (>16 clips) to split right through
    // a crossfade overlap, isolating a 66.7 ms room-tone sliver at the segment boundary.
    const speech = path.join(dir, "speech-with-roomtone.wav");
    await runCapture(resolveFfmpeg(), ["-v", "error", "-y", "-f", "lavfi", "-i",
      `aevalsrc='if(between(t,0.12,0.88),0.15*sin(2*PI*300*t),0.001*sin(2*PI*1200*t+3*sin(2*PI*73*t)))':s=${SR}:d=1`, "-ac", "1", speech]);
    const cutProject: Project = {
      ...project,
      media: [...project.media, { id: "speech", kind: "audio", name: "speech.wav", path: speech, duration: 1, hasAudio: true }],
    };
    const fade = 2 / 30;
    const step = 1 - fade;
    const timeline = emptyTimeline(cutProject.id);
    timeline.tracks[1]!.effects = [{ type: "loudnorm", params: { i: -14, lra: 11, tp: -1 }, enabled: true }];
    timeline.tracks[1]!.clips = Array.from({ length: 20 }, (_, i) =>
      makeMediaClip("speech", 0, 1, i * step, {
        audioFadeIn: i > 0 ? fade : 0,
        audioFadeOut: i < 19 ? fade : 0,
      }));
    const withLimiter: Timeline = { ...timeline, audioEffects: [{ type: "limiter", params: { limitDb: -1 }, enabled: true }] };
    const cache = path.join(dir, "cache-jump-cuts");
    await fs.mkdir(cache, { recursive: true });
    const exported = await samples(await renderProgramAudio(cutProject, withLimiter, cache, { mediaRoot: dir }));

    // Every jump-cut crossfade must stay at quiet room-tone level — never pumped into a whoosh/pop burst.
    for (let i = 1; i < 20; i++) {
      const cutStart = Math.round((i * step) * SR);
      const cutEnd = Math.round((i * step + fade) * SR);
      let peak = 0;
      for (let s = cutStart; s < cutEnd && s < exported.length; s++) peak = Math.max(peak, Math.abs(exported[s]!));
      expect(peak, `jump cut #${i} at ${(i * step).toFixed(3)}s`).toBeLessThan(0.02);
    }

    // Playback segment straddling the 10 s boundary must also stay clean and match the export.
    const played = path.join(dir, "jump-cut-section.mp4");
    const segStart = 8, segEnd = 12;
    await renderPlaybackSegment(cutProject, withLimiter, { start: segStart, end: segEnd }, cache, played, { mediaRoot: dir, hwaccel: "none", height: 90 });
    const section = await samples(played);
    const span = exported.subarray(segStart * SR, segEnd * SR);
    expect(section.length).toBe(span.length);
    const win = SR / 50;
    let worst = 0;
    for (let i = 0; i + win <= span.length; i += win) {
      // Compare audible windows (above -50 dB) so codec quantization of room tone doesn't dominate.
      if (level(span, i, i + win) > -50) worst = Math.max(worst, Math.abs(level(section, i, i + win) - level(span, i, i + win)));
    }
    expect(worst).toBeLessThan(0.25);
  });

  it("resolves track loudnorm before master loudnorm so playback and export agree", async () => {
    const timeline = emptyTimeline(project.id);
    timeline.tracks[1]!.effects = [{ type: "loudnorm", params: { i: -20 }, enabled: true }];
    timeline.tracks[1]!.clips = [makeMediaClip("tone", 0, 6, 0)];
    const combined: Timeline = { ...timeline, audioEffects: [{ type: "loudnorm", params: { i: -14 }, enabled: true }] };
    const { worst, error, exported } = await compare("track-and-master-loudnorm", combined, 3, 5);
    expect(worst).toBeLessThan(0.25);
    expect(error).toBeLessThan(-30);
    expect(level(exported, 0.5 * SR, 2.5 * SR) - level(exported, 3.5 * SR, 5.5 * SR)).toBeCloseTo(20 * Math.log10(0.8 / 0.05), 0);
  });

  it("applies standalone highpass, lowpass, and compressor attackMs/releaseMs without unknown-effect warnings", async () => {
    // Low 40 Hz rumble mixed with 440 Hz tone; highpass=80 Hz removes the rumble while keeping 440 Hz.
    const rumble = path.join(dir, "rumble.wav");
    await runCapture(resolveFfmpeg(), ["-v", "error", "-y", "-f", "lavfi", "-i",
      `aevalsrc='0.5*sin(2*PI*40*t)':s=${SR}:d=2`, "-ac", "1", rumble]);
    const p = { ...project, media: [...project.media, { id: "rumble", kind: "audio" as const, name: "rumble.wav", path: rumble, duration: 2, hasAudio: true }] };
    const tl = emptyTimeline(p.id);
    tl.tracks[1]!.clips = [makeMediaClip("rumble", 0, 2, 0)];
    tl.tracks[1]!.effects = [
      { type: "highpass", params: { frequency: 80 }, enabled: true },
      { type: "lowpass", params: { frequency: 12000 }, enabled: true },
      { type: "compressor", params: { thresholdDb: -28, ratio: 2.5, attackMs: 10, releaseMs: 120 }, enabled: true },
    ];
    const out = path.join(dir, "highpass.mp4");
    const warnings: string[] = [];
    const { warnings: renderedWarnings } = await renderRange(p, tl, { start: 0, end: 2 }, out, { mediaRoot: dir, hwaccel: "none", height: 90 });
    warnings.push(...renderedWarnings);
    expect(warnings.filter(w => /unknown effect/i.test(w))).toEqual([]);
    const filtered = await samples(out);
    const orig = await samples(rumble);
    // 2-pole Butterworth highpass at 80 Hz attenuates 40 Hz by ~12 dB.
    expect(level(orig, SR / 4, SR) - level(filtered, SR / 4, SR)).toBeGreaterThan(10);
  });

  it("estimates track-level loudnorm before background measurement so temporary playback stays at target loudness", async () => {
    const timeline = emptyTimeline(project.id);
    timeline.tracks[1]!.effects = [{ type: "loudnorm", params: { i: -14, tp: -1 }, enabled: true }];
    // Quiet (-29 dB) speech-like track > 10 s so previewLevel uses only the opening sample while full measurement runs.
    timeline.tracks[1]!.clips = [
      makeMediaClip("tone", 3, 6, 0),
      makeMediaClip("tone", 3, 6, 3),
      makeMediaClip("tone", 3, 6, 12),
    ];
    const cache = path.join(dir, "track-temp-levels");
    await fs.mkdir(cache, { recursive: true });
    const earlyTemp = await samples(await renderSectionSound(project, timeline, { start: 0, end: 3 }, cache, { mediaRoot: dir, temporaryLevels: true }));
    const lateTemp = await samples(await renderSectionSound(project, timeline, { start: 12, end: 15 }, cache, { mediaRoot: dir, temporaryLevels: true }));
    expect(await loudnessReady(project, timeline, cache)).toBe(false);
    // Both sections immediately play near -14 dB instead of falling back to 0 dB gain (~-29 dB).
    expect(Math.abs(level(earlyTemp, SR / 2, 2.5 * SR) + 14)).toBeLessThan(2);
    expect(Math.abs(level(lateTemp, SR / 2, 2.5 * SR) + 14)).toBeLessThan(2);
    expect(Math.abs(level(earlyTemp, SR / 2, 2.5 * SR) - level(lateTemp, SR / 2, 2.5 * SR))).toBeLessThan(0.5);

    await resolveLoudness(project, timeline, cache, { mediaRoot: dir });
    expect(await loudnessReady(project, timeline, cache)).toBe(true);
    const measured = await samples(await renderSectionSound(project, timeline, { start: 12, end: 15 }, cache, { mediaRoot: dir, temporaryLevels: false }));
    expect(Math.abs(level(measured, SR / 2, 2.5 * SR) - level(lateTemp, SR / 2, 2.5 * SR))).toBeLessThan(1);
  });

  it("estimates narrowed clip-level loudnorm during temporary playback without measuring un-narrowed clips", async () => {
    const timeline = emptyTimeline(project.id);
    timeline.tracks[1]!.clips = [
      makeMediaClip("tone", 3, 6, 0, { effects: [{ type: "loudnorm", params: { i: -14, tp: -1 }, enabled: true }] }),
    ];
    const cache = path.join(dir, "clip-temp-levels");
    await fs.mkdir(cache, { recursive: true });
    const whole = await resolveLoudness(project, timeline, cache, { mediaRoot: dir, temporaryLevels: true });
    const wholeMeasured = whole.tracks[1]!.clips[0]?.kind === "media" ? whole.tracks[1]!.clips[0].effects[0]?.params.measured : undefined;
    expect(wholeMeasured).toBe(-70);

    const narrowed = await resolveLoudness(project, timeline, cache, { mediaRoot: dir, temporaryLevels: true }, { start: 0, end: 2 });
    const narrowedMeasured = narrowed.tracks[1]!.clips[0]?.kind === "media" ? narrowed.tracks[1]!.clips[0].effects[0]?.params.measured : undefined;
    expect(narrowedMeasured).toBeGreaterThan(-70);
  });
});
