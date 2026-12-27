import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createProject, emptyTimeline, makeMediaClip, type Effect, type Project, type Timeline } from "@scarlet/timeline";
import * as ffmpeg from "./exec.js";
import { FfmpegError, resolveFfmpeg, resolveFfprobe, runCapture } from "./exec.js";
import { renderProgramAudio } from "./programAudio.js";
import { readMovie } from "./joinMovies.js";
import { encodeInParts, encodeInTwo, tooFewJoins, type PartsOptions } from "./soundParts.js";

// Four encoders side by side when it has nothing else to do.
const computer = vi.hoisted(() => ({ cores: 16, load: 0 }));
vi.mock("node:os", async load => ({ ...await load<typeof import("node:os")>(), availableParallelism: () => computer.cores, loadavg: () => [computer.load, 0, 0] }));

const SR = 48000, SECONDS = 125, SAMPLES = SECONDS * SR - 317;
let dir: string, wav: string, project: Project;

const run = (...args: string[]) => runCapture(resolveFfmpeg(), ["-v", "error", "-y", ...args]);
beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "scarlet-sound-parts-"));
  wav = path.join(dir, "beat.wav");
  // A struck, decaying noise over a gliding tone: attacks make the encoder change windows, and quiet lies between them.
  await run("-f", "lavfi", "-i", `anoisesrc=r=${SR}:c=pink:a=0.5:seed=4:d=${SECONDS}`, "-f", "lavfi", "-i", `aevalsrc='0.15*sin(2*PI*(180+t)*t)':s=${SR}:d=${SECONDS}`,
    "-filter_complex", "[0]volume='exp(-9*mod(t,0.37))':eval=frame[a];[a][1]amix=2:normalize=0", "-ac", "2", "-c:a", "pcm_s16le", wav);
  project = createProject("Long sound", { sampleRate: SR, audioChannels: 2 });
  project.media.push({ id: "beat", kind: "audio", name: "Beat", path: wav, duration: SECONDS, hasAudio: true });
});
afterAll(async () => { await fs.rm(dir, { recursive: true, force: true }); });
beforeEach(() => { computer.load = 0; });

const temporary = async (name: string) => { const made = path.join(dir, name); await fs.mkdir(made); return made; };

async function described(file: string) {
  const { stdout } = await runCapture(resolveFfprobe(), ["-v", "error", "-select_streams", "a:0", "-show_packets", "-show_streams", "-show_entries",
    "packet=pts,dts,duration,flags:stream=codec_name,profile,sample_rate,channels,channel_layout,time_base,start_pts,duration_ts,nb_frames,extradata_size", "-of", "json", file]);
  return JSON.parse(stdout.toString()) as { packets: unknown[]; streams: { start_pts: number; duration_ts: number }[] };
}
async function decoded(...input: string[]) {
  const { stdout } = await run(...input, "-map", "0:a:0", "-f", "f32le", "-");
  return new Float32Array(stdout.buffer.slice(stdout.byteOffset, stdout.byteOffset + stdout.byteLength));
}
/** The largest error in each 1,024 samples. A click is a large one where the single encode has none. */
function errors(sound: Float32Array, source: Float32Array) {
  const worst = new Float32Array(Math.ceil(source.length / 2048));
  for (let i = 0; i < source.length; i++) worst[i >> 11] = Math.max(worst[i >> 11]!, Math.abs(sound[i]! - source[i]!));
  return worst;
}

const encode = (made: string, more: Partial<PartsOptions> = {}, change = (_name: string) => "") => encodeInParts({
  part: async (from, to, name) => ({ input: ["-i", wav], filter: `atrim=start_sample=${from}:end_sample=${to},asettb=1/sr,asetpts=N${change(name)}` }),
  samples: SAMPLES, sampleRate: SR, channels: 2, bitrate: "256k", workers: 2, dir: made, output: path.join(made, "joined.m4a"), ...more,
});

it("writes the packets, times and length of one encode, and is no further from the source anywhere", async () => {
  const made = await temporary("same"), one = path.join(made, "one.m4a"), joined = path.join(made, "joined.m4a");
  await run("-i", wav, "-af", `atrim=end_sample=${SAMPLES},asettb=1/sr,asetpts=N`, "-c:a", "aac", "-b:a", "256k", "-movie_timescale", String(SR), one);
  expect(await encode(made)).toBe(4);
  expect(await described(joined)).toEqual(await described(one));
  expect((await described(joined)).streams[0]).toMatchObject({ start_pts: 0, duration_ts: SAMPLES });
  const source = (await decoded("-i", wav)).subarray(0, SAMPLES * 2);
  const a = errors(await decoded("-i", one), source), b = errors(await decoded("-i", joined), source);
  for (let i = 0; i < a.length; i++) {
    // Beside the same moment of the single encode, which can spend its bits a little otherwise from packet to packet.
    const near = Math.max(...a.subarray(Math.max(0, i - 24), i + 25));
    expect(b[i]!, `at ${(i * 1024 / SR).toFixed(2)} s`).toBeLessThan(2 * near + 0.002);
  }
});

it("writes the same file however many encoders there are", async () => {
  const [two, four] = await Promise.all([2, 4].map(async workers => {
    const made = await temporary(`workers-${workers}`);
    await encode(made, { workers });
    return fs.readFile(path.join(made, "joined.m4a"));
  }));
  expect(four!.equals(two!)).toBe(true);
});

it("encodes parts with no packet in common as one, and leaves them to a single encoder when the first ones have none", async () => {
  // A part that is quieter differs from the one on either side.
  const quieter = (names: string[]) => (name: string) => names.includes(name) ? ",volume=0.9" : "";
  const missing: [string[], number][] = [[["part-3"], 3], [["part-2"], 2], [["part-1"], 0]];
  for (const workers of [2, 4]) for (const [names, joined] of missing) {
    const made = await temporary(`apart-${workers}-${names[0]}`);
    expect(await encode(made, { workers }, quieter(names)), names[0]).toBe(joined);
    if (joined) expect((await described(path.join(made, "joined.m4a"))).streams[0]).toMatchObject({ start_pts: 0, duration_ts: SAMPLES });
  }
});

it("soon gives up on a sound with nothing in common, and goes on past a hard stretch in a long one", () => {
  /** Joins looked at before one encoder has to do it. `found` says how each of them went. */
  const looked = (joins: number, workers: number, found: (n: number) => boolean) => {
    for (let n = 0, missing = 0; n < joins; n++) {
      if (!found(n)) missing++;
      if (tooFewJoins(missing, n + 1, joins, workers)) return n + 1;
    }
    return undefined;
  };
  for (const workers of [2, 3, 8]) {
    expect(looked(4, workers, () => false)).toBe(2);
    expect(looked(91, workers, () => false)).toBeLessThanOrEqual(10);
    // One in three missing, as in music, is worth it at any length.
    for (const joins of [4, 9, 23, 91]) expect(looked(joins, workers, n => n % 3 !== 1)).toBeUndefined();
  }
  // Six in a row, a quarter of the way in. With two encoders, doing half of it again takes as long as one encoder does.
  const hard = (n: number) => n < 6 ? n % 2 === 0 : n >= 12;
  expect(looked(91, 3, hard)).toBeUndefined();
  expect(looked(91, 2, hard)).toBeLessThan(12);
});

describe("with two encoders", () => {
  /** Both encodes of `source`, with the packets of the one that starts in the middle, and those of a single encode. */
  const inTwo = async (name: string, source = wav, change = "", samples = SAMPLES) => {
    const made = await temporary(name), output = path.join(made, "joined.m4a"), one = path.join(made, "one.m4a");
    const encodes = await encodeInTwo({
      part: async (from, to, name) => ({ input: ["-i", source], filter: `atrim=start_sample=${from}:end_sample=${to},asettb=1/sr,asetpts=N${name === "part-1" ? change : ""}` }),
      samples, sampleRate: SR, channels: 2, bitrate: "256k", dir: made, output,
    });
    await run("-i", source, "-af", `atrim=end_sample=${samples},asettb=1/sr,asetpts=N`, "-c:a", "aac", "-b:a", "256k", "-movie_timescale", String(SR), one);
    const [joined, later, single] = await Promise.all([output, path.join(made, "part-1.m4a"), one].map(async file => {
      const movie = await readMovie(file), [data] = movie.packets() as Buffer[];
      let at = 0;
      return Array.from(movie.sizes, size => data!.subarray(at, at += size));
    }));
    return { encodes, output, one, joined: joined!, later: later!, single: single! };
  };

  it("goes from the one that began first to the other after a packet both made alike, some time past the middle", async () => {
    const { encodes, output, one, joined, later, single } = await inTwo("two");
    expect(encodes).toBe(2);
    expect(await described(output)).toEqual(await described(one));
    expect(joined.length).toBe(single.length);
    const middle = single.length - later.length;
    // The first packet that differs from the single encode's is past the join. All up to there are its own.
    const same = joined.findIndex((packet, n) => !packet.equals(single[n]!)), until = same < 0 ? joined.length : same;
    expect(until).toBeGreaterThan(middle + 6 * SR / 1024);
    expect(joined.slice(until).every((packet, i) => packet.equals(later[until - middle + i]!))).toBe(true);
    // FFmpeg 8 plays the padding at the end of any encode, and 9 doesn't.
    const [two, alone] = await Promise.all([output, one].map(file => decoded("-i", file)));
    expect(two!.length).toBe(alone!.length);
  });

  it("leaves the whole to the first when they have nothing in common, just as one encoder writes it", async () => {
    const { encodes, output, one, joined, single } = await inTwo("two-apart", wav, ",volume=0.9");
    expect(encodes).toBe(1);
    expect(await described(output)).toEqual(await described(one));
    expect(joined.length).toBe(single.length);
    expect(joined.every((packet, n) => packet.equals(single[n]!))).toBe(true);
  });

  it.each([0, 1])("stops the other when one of them fails (%i)", async failing => {
    const original = ffmpeg.runFfmpeg;
    let running = 0;
    const spy = vi.spyOn(ffmpeg, "runFfmpeg").mockImplementation(async (args, options) => {
      if (args.at(-1)!.includes(`part-${failing}.`)) throw new FfmpegError("killed", "ffmpeg", args, null, "", true, "SIGKILL");
      running++;
      try { return await original(args, options); } finally { running--; }
    });
    try {
      await expect(inTwo(`two-killed-${failing}`)).rejects.toThrow("killed");
      expect(running).toBe(0);
    } finally { spy.mockRestore(); }
  });
});

const edit = (volume = 1, audioEffects: Effect[] = [], seconds = SECONDS - 1, clips = 20): Timeline => {
  const timeline = emptyTimeline(project.id), length = seconds / clips;
  timeline.tracks[1]!.clips = Array.from({ length: clips }, (_, i) => ({ ...makeMediaClip("beat", i * length, (i + 1) * length, i * length), volume }));
  return { ...timeline, audioEffects };
};
const isPart = (args: string[]) => /part-\d+\.(m4a|aac)$/.test(args.at(-1)!);
/** Render with every FFmpeg watched, and say how many encoded parts and how many the whole soundtrack. */
async function render(cache: string, timeline: Timeline, opts: Partial<Parameters<typeof renderProgramAudio>[3]> = {}, before?: (args: string[]) => void, beside?: Timeline, after?: (args: string[]) => Promise<void>) {
  await fs.mkdir(cache, { recursive: true });
  const tempDir = path.join(cache, "temp"), original = ffmpeg.runFfmpeg;
  await fs.mkdir(tempDir, { recursive: true });
  let parts = 0, whole = 0, running = 0, encoding = 0, most = 0;
  const spy = vi.spyOn(ffmpeg, "runFfmpeg").mockImplementation(async (args, options) => {
    if (args.includes("aac")) { if (isPart(args)) parts++; else whole++; }
    before?.(args);
    running++;
    if (isPart(args)) most = Math.max(most, ++encoding);
    try {
      const result = await original(args, options);
      await after?.(args);
      return result;
    } finally {
      running--;
      if (isPart(args)) encoding--;
    }
  });
  try {
    const [result] = await Promise.all([timeline, ...beside ? [beside] : []].map(edit => renderProgramAudio(project, edit, cache, { mediaRoot: dir, tempDir, ...opts }).then(file => ({ file }), (error: unknown) => ({ error }))));
    expect(running).toBe(0);
    expect(await fs.readdir(tempDir)).toEqual([]);
    expect((await fs.readdir(cache)).filter(name => name.includes(".part."))).toEqual([]);
    return { ...result as { file?: string; error?: unknown }, parts, whole, most };
  } finally { spy.mockRestore(); }
}

it.each<[string, Effect[]]>([
  ["", []],
  [" with effects on the whole mix", [{ type: "volume", params: { gain: 1.5 }, enabled: true }, { type: "limiter", params: {}, enabled: true }]],
])("encodes a long edit's soundtrack%s side by side, under the name it always had", async (name, effects) => {
  const at = path.join(dir, `long${name.length}`);
  const one = await render(path.join(at, "one"), edit(1, effects), { concurrency: 1 });
  expect(one).toMatchObject({ parts: 0, whole: 1 });
  const cache = path.join(at, "parts"), many = await render(cache, edit(1, effects));
  expect(many).toMatchObject({ whole: 0 });
  expect(many.parts).toBeGreaterThanOrEqual(4);
  // The name says what it plays, so a soundtrack finished by an earlier version is used as it is.
  expect(path.basename(many.file!)).toBe(path.basename(one.file!));
  expect(await render(path.join(at, "one"), edit(1, effects))).toMatchObject({ parts: 0, whole: 0 });
  expect(await described(many.file!)).toEqual(await described(one.file!));
  // Both encodes heard the same: their difference is no more than what each lost.
  const [a, b] = await Promise.all([one, many].map(({ file }) => decoded("-i", file!)));
  let sum = 0, apart = 0;
  for (let i = 0; i < a!.length; i++) { sum += a![i]! ** 2; apart += (a![i]! - b![i]!) ** 2; }
  expect(10 * Math.log10(sum / apart)).toBeGreaterThan(15);
});

/** The same edit in three clips, which one FFmpeg mixes in one go. */
const few = (volume?: number, effects?: Effect[], seconds?: number) => edit(volume, effects, seconds, 3);

it.each<[string, () => Timeline, Partial<Parameters<typeof renderProgramAudio>[3]>?]>([
  ["", () => few()],
  [" over full scale", () => few(6)],
  [" with a limiter on the whole mix", () => few(3, [{ type: "limiter", params: {}, enabled: true }])],
  [" at another speed, with fades", () => {
    const timeline = few(1, [], 100);
    timeline.tracks[1]!.clips = [makeMediaClip("beat", 0, 62, 0, { speed: 0.5, audioFadeIn: 1, audioFadeOut: 2 })];
    return timeline;
  }],
  [" in part", () => few(), { exportRange: { start: 1.7, end: 122.9 } }],
])("encodes a long edit of a few clips%s in parts, from exactly what one encoder hears", async (name, timeline, opts) => {
  const at = path.join(dir, `few${name.length}`), kept = path.join(at, "kept.f32"), again = path.join(at, "again.m4a");
  const one = await render(path.join(at, "one"), timeline(), { ...opts, concurrency: 1 });
  expect(one).toMatchObject({ parts: 0, whole: 1 });
  const many = await render(path.join(at, "parts"), timeline(), opts, undefined, undefined, async args => {
    if (args.at(-1)!.endsWith("whole.f32")) await fs.copyFile(args.at(-1)!, kept);
  });
  expect(many).toMatchObject({ whole: 0 });
  expect(many.parts).toBeGreaterThanOrEqual(4);
  // One name, so a soundtrack finished by an earlier version is used as it is, by previews and exports alike.
  expect(path.basename(many.file!)).toBe(path.basename(one.file!));
  expect(await render(path.join(at, "one"), timeline(), opts)).toMatchObject({ parts: 0, whole: 0 });
  expect(await described(many.file!)).toEqual(await described(one.file!));
  // The mix the parts were cut from, encoded in one go, is the soundtrack as it always was, to the byte.
  await run("-f", "f32le", "-ar", String(SR), "-ac", "2", "-i", kept, "-af", "asettb=1/sr,asetpts=N", "-c:a", "aac", "-b:a", "256k", "-movie_timescale", String(SR), again);
  expect((await fs.readFile(again)).equals(await fs.readFile(one.file!))).toBe(true);
});

it("mixes a few clips in one go when the disk is nearly full, and has one uncompressed mix at a time in what is left", async () => {
  const cache = path.join(dir, "disk"), size = Math.round((SECONDS - 1) * SR) * 8, { statfs } = fs;
  const space = (free: number) => vi.spyOn(fs, "statfs").mockImplementation((async (at: string) => ({ ...await statfs(at), bsize: 1, bavail: free })) as unknown as typeof fs.statfs);
  let spy = space(4 * size - 1);
  try {
    expect(await render(path.join(cache, "full"), few())).toMatchObject({ parts: 0, whole: 1 });
    spy.mockRestore();
    spy = space(4 * size);
    expect((await render(path.join(cache, "enough"), few())).whole).toBe(0);
    let mixes = 0;
    // Two encoders each, so that there would be room for both.
    const both = await render(path.join(cache, "both"), few(0.9), { concurrency: 2 }, args => { if (args.at(-1)!.endsWith("whole.f32")) mixes++; }, few(0.8));
    expect(mixes).toBe(1);
    expect(both.whole).toBe(1);
  } finally { spy.mockRestore(); }
});

it("falls back to one FFmpeg for a few clips when their mix or a part fails or comes out short, and clears everything away when nobody waits", async () => {
  const cache = path.join(dir, "few-interrupted"), plain = await render(path.join(cache, "plain"), few(0.8), { concurrency: 1 });
  const same = async (file: string) => (await fs.readFile(file)).equals(await fs.readFile(plain.file!));
  for (const name of ["whole.f32", "part-1.m4a"]) {
    let failed = 0;
    const killed = await render(path.join(cache, name), few(0.8), {}, args => {
      if (args.at(-1)!.endsWith(name) && ++failed) throw new FfmpegError("killed", "ffmpeg", args, null, "", true, "SIGKILL");
    });
    expect([failed, killed.whole, await same(killed.file!)]).toEqual([1, 1, true]);
  }
  // A mix that ends early without a word, as from a drive that is taken away.
  const short = await render(path.join(cache, "short"), few(0.8), {}, args => {
    if (args.at(-1)!.endsWith("whole.f32")) args.splice(-1, 0, "-t", "70");
  });
  expect([short.whole, await same(short.file!)]).toEqual([1, true]);

  for (const name of ["whole.f32", "part-1.m4a"]) {
    const leave = new AbortController(), left = new Error("left"), at = path.join(cache, `left-${name}`);
    const gone = await render(at, few(0.8), { signal: leave.signal }, args => {
      if (args.at(-1)!.endsWith(name)) setTimeout(() => leave.abort(left), 50);
    });
    expect(gone).toMatchObject({ error: left, whole: 0 });
    expect((await fs.readdir(at)).filter(file => file.startsWith("program-"))).toEqual([]);
  }
});

it("keeps to one encoder for a short edit, the other bit rates and a lossless file", async () => {
  const cache = path.join(dir, "one-encoder");
  expect(await render(cache, few(0.9, [], 60))).toMatchObject({ parts: 0, whole: 1 });
  expect(await render(cache, few(0.9), { best: true })).toMatchObject({ parts: 0, whole: 1 });
  expect(await render(cache, few(0.9), { quality: "preview", exportHeight: 720 })).toMatchObject({ parts: 0, whole: 1 });
  expect(await render(cache, few(0.9), { wavDirectory: await temporary("few-lossless") })).toMatchObject({ parts: 0, whole: 0 });
  expect(await render(cache, edit(0.9, [], 60))).toMatchObject({ parts: 0, whole: 1 });
  expect(await render(cache, edit(0.9), { best: true })).toMatchObject({ parts: 0, whole: 1 });
  expect(await render(cache, edit(0.9), { quality: "preview", exportHeight: 720 })).toMatchObject({ parts: 0, whole: 1 });
  const wavDirectory = await temporary("lossless");
  expect(await render(cache, edit(0.9), { wavDirectory })).toMatchObject({ parts: 0, whole: 0 });
});

it("has as many encoders as a quarter of the cores, two on a busy computer, and never more for a second soundtrack", async () => {
  const free = await render(path.join(dir, "free"), edit(0.7));
  expect(free).toMatchObject({ whole: 0, most: 4 });
  // A second one beside it takes the room that is left, or one encoder of its own. With two, a soundtrack is two parts.
  const both = await render(path.join(dir, "both"), edit(0.75), {}, undefined, edit(0.65));
  expect(both.parts).toBeGreaterThanOrEqual(2);
  expect(both.most).toBeLessThanOrEqual(4);
  computer.load = 33;
  // Two do the whole and its second half, or parts of a mix that is still played.
  expect(await render(path.join(dir, "busy"), edit(0.7))).toMatchObject({ parts: 2, whole: 0, most: 2 });
  const played = await render(path.join(dir, "busy-few"), few(0.7));
  expect(played).toMatchObject({ whole: 0, most: 2 });
  expect(played.parts).toBeGreaterThanOrEqual(4);
});

it("falls back to one encoder when a part's is killed, and stops with everything cleared away when nobody waits", async () => {
  const cache = path.join(dir, "interrupted");
  const plain = await render(path.join(cache, "plain"), edit(0.8), { concurrency: 1 });
  const killed = await render(path.join(cache, "killed"), edit(0.8), {}, args => {
    if (args.at(-1)!.endsWith("part-1.m4a")) throw new FfmpegError("killed", "ffmpeg", args, null, "", true, "SIGKILL");
  });
  expect(killed.whole).toBe(1);
  expect((await fs.readFile(killed.file!)).equals(await fs.readFile(plain.file!))).toBe(true);

  // The same when the effects on the whole mix fail.
  const effects: Effect[] = [{ type: "limiter", params: {}, enabled: true }];
  const limited = await render(path.join(cache, "plain"), edit(0.8, effects), { concurrency: 1 });
  let limiting = 0;
  const broken = await render(path.join(cache, "effects"), edit(0.8, effects), {}, args => {
    if (args.at(-1)!.endsWith("whole.f32") && ++limiting) throw new FfmpegError("killed", "ffmpeg", args, null, "", true, "SIGKILL");
  });
  expect(limiting).toBe(1);
  expect(broken.whole).toBe(1);
  expect((await fs.readFile(broken.file!)).equals(await fs.readFile(limited.file!))).toBe(true);

  const leave = new AbortController(), left = new Error("left");
  const gone = await render(path.join(cache, "left"), edit(0.8), { signal: leave.signal }, args => {
    if (args.at(-1)!.endsWith("part-1.m4a")) setTimeout(() => leave.abort(left), 50);
  });
  expect(gone).toMatchObject({ error: left, whole: 0 });
  expect((await fs.readdir(path.join(cache, "left"))).filter(name => name.startsWith("program-"))).toEqual([]);
});

describe("with the parts of earlier soundtracks kept", () => {
  /** The long edit with one clip a little quieter, which changes one of its sections. */
  const quieter = (clip: number, timeline = edit(0.6)) => {
    timeline.tracks[1]!.clips = timeline.tracks[1]!.clips.map((old, i) => i === clip ? { ...old, volume: 0.5 } : old);
    return timeline;
  };
  const keptParts = async (cache: string) => (await fs.readdir(cache)).filter(name => /^part-[a-f0-9]{64}\.m4a$/.test(name)).sort();
  const same = async (a: string, b: string) => (await fs.readFile(a)).equals(await fs.readFile(b));
  /** The soundtrack of `timeline` with nothing kept from any other. */
  const fresh = async (name: string, timeline: Timeline) => {
    const made = await render(path.join(dir, "fresh", name), timeline);
    expect(made).toMatchObject({ whole: 0 });
    return { file: made.file!, parts: made.parts };
  };

  it("encodes only what a change to one clip can be heard in, and writes the same file to the byte", async () => {
    const cache = path.join(dir, "kept");
    await render(cache, edit(0.6));
    for (const clip of [1, 10, 19]) {
      const again = await render(cache, quieter(clip)), alone = await fresh(`clip-${clip}`, quieter(clip));
      // One part, or two where they overlap, and what those are encoded again as when they have nothing in common.
      expect(again.parts, `clip ${clip}`).toBeLessThan(alone.parts);
      expect(again.whole).toBe(0);
      expect(await same(again.file!, alone.file), `clip ${clip}`).toBe(true);
    }
    // With all of them kept there is nothing to encode.
    const { file } = await render(cache, edit(0.6)), before = await fs.readFile(file!);
    await fs.rm(file!);
    expect(await render(cache, edit(0.6))).toMatchObject({ parts: 0, whole: 0 });
    expect((await fs.readFile(file!)).equals(before)).toBe(true);
  });

  it("encodes a part again when the kept one is damaged, short, empty, gone or another part's", async () => {
    const cache = path.join(dir, "kept-damaged"), made = await render(cache, edit(0.6)), before = await fs.readFile(made.file!);
    const parts = await keptParts(cache), whole = await Promise.all(parts.map(name => fs.readFile(path.join(cache, name))));
    expect(parts.length).toBe(made.parts);
    const damage: Record<string, (file: string, data: Buffer) => Promise<void>> = {
      // One wrong bit in the sound, which leaves the file's index as it was.
      damaged: (file, data) => { const wrong = Buffer.from(data); wrong[data.length >> 1]! ^= 1; return fs.writeFile(file, wrong); },
      short: (file, data) => fs.writeFile(file, data.subarray(0, data.length >> 1)),
      empty: file => fs.writeFile(file, ""),
      gone: file => fs.rm(file),
      other: file => fs.writeFile(file, whole[1]!),
    };
    for (const [name, change] of Object.entries(damage)) {
      await change(path.join(cache, parts[0]!), whole[0]!);
      await fs.rm(made.file!);
      expect(await render(cache, edit(0.6)), name).toMatchObject({ parts: 1, whole: 0 });
      expect((await fs.readFile(made.file!)).equals(before), name).toBe(true);
      expect((await fs.readFile(path.join(cache, parts[0]!))).equals(whole[0]!), name).toBe(true);
    }
    expect(await keptParts(cache)).toEqual(parts);
  });

  it("keeps the parts of each FFmpeg and of a section made again apart", async () => {
    const cache = path.join(dir, "kept-apart"), made = await render(cache, edit(0.6)), first = await keptParts(cache);
    const capture = ffmpeg.runCapture;
    let build = "another build";
    const spy = vi.spyOn(ffmpeg, "runCapture").mockImplementation((bin, args, opts) => {
      if (args[0] !== "-version") return capture(bin, args, opts);
      return build ? Promise.resolve({ stdout: Buffer.from(build), stderr: "" }) : Promise.reject(new Error("no answer"));
    });
    try {
      await fs.rm(made.file!);
      expect((await render(cache, edit(0.6))).parts).toBe(made.parts);
      expect((await keptParts(cache)).length).toBe(2 * first.length);
      // Without a word from FFmpeg nothing is kept or used, and all goes on as before.
      build = "";
      await fs.rm(made.file!);
      expect(await render(cache, edit(0.6))).toMatchObject({ parts: made.parts, whole: 0 });
      expect((await keptParts(cache)).length).toBe(2 * first.length);
    } finally { spy.mockRestore(); }
    const section = (await fs.readdir(cache)).filter(name => name.startsWith("mix-")).sort()[0]!;
    await fs.utimes(path.join(cache, section), new Date(), new Date(Date.now() - 60_000));
    await fs.rm(made.file!);
    const { parts } = await render(cache, edit(0.6));
    expect(parts).toBeGreaterThan(0);
    expect(parts).toBeLessThan(made.parts);
  });

  it("leaves nothing half-written when nobody waits any longer, and goes on from the parts that were done", async () => {
    const cache = path.join(dir, "kept-left"), leave = new AbortController(), left = new Error("left");
    // The fourth part starts once one of the first three is kept. `render` looks for half-written files and for encoders that still run.
    const gone = await render(cache, edit(0.6), { signal: leave.signal, concurrency: 3 }, undefined, undefined, async args => {
      if (isPart(args) && (await keptParts(cache)).length) leave.abort(left);
    });
    expect(gone).toMatchObject({ error: left, whole: 0 });
    expect((await keptParts(cache)).length).toBeGreaterThan(0);
    const again = await render(cache, edit(0.6)), alone = await fresh("left", edit(0.6));
    expect(again.parts).toBeLessThan(alone.parts);
    expect(await same(again.file!, alone.file)).toBe(true);
  });

  it("goes on without them when they can't be saved", async () => {
    const cache = path.join(dir, "kept-full"), made = await render(cache, edit(0.6)), before = await fs.readFile(made.file!);
    // A folder where each has to go, with something in it.
    for (const name of [...await keptParts(cache), path.basename(made.file!)]) {
      await fs.rm(path.join(cache, name));
      if (name.startsWith("part-")) await fs.mkdir(path.join(cache, name, "inside"), { recursive: true });
    }
    expect(await render(cache, edit(0.6))).toMatchObject({ parts: made.parts, whole: 0 });
    expect((await fs.readFile(made.file!)).equals(before)).toBe(true);
  });

  it("neither uses nor keeps any with two encoders, whose soundtrack is another file", async () => {
    const cache = path.join(dir, "kept-two"), two = await render(cache, edit(0.6), { concurrency: 2 });
    expect(two).toMatchObject({ parts: 2, whole: 0 });
    expect(await keptParts(cache)).toEqual([]);
    const before = await fs.readFile(two.file!);
    await fs.rm(two.file!);
    await render(cache, edit(0.6));
    expect((await keptParts(cache)).length).toBeGreaterThan(0);
    await fs.rm(two.file!);
    expect(await render(cache, edit(0.6), { concurrency: 2 })).toMatchObject({ parts: 2, whole: 0 });
    expect((await fs.readFile(two.file!)).equals(before)).toBe(true);
  });
});
