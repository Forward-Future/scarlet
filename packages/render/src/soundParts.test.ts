import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { createProject, emptyTimeline, makeMediaClip, type Effect, type Project, type Timeline } from "@scarlet/timeline";
import * as ffmpeg from "./exec.js";
import { FfmpegError, resolveFfmpeg, resolveFfprobe, runCapture } from "./exec.js";
import { renderProgramAudio } from "./programAudio.js";
import { encodeInParts, type PartsOptions } from "./soundParts.js";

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

it("encodes two parts with no packet in common as one, and leaves more of them to a single encoder", async () => {
  const made = await temporary("apart"), quieter = (names: string[]) => (name: string) => names.includes(name) ? ",volume=0.9" : "";
  expect(await encode(made, {}, quieter(["part-3"]))).toBe(3);
  expect((await described(path.join(made, "joined.m4a"))).streams[0]).toMatchObject({ start_pts: 0, duration_ts: SAMPLES });
  // It differs from the part on either side.
  expect(await encode(await temporary("none"), {}, quieter(["part-1"]))).toBe(0);
});

const edit = (volume = 1, audioEffects: Effect[] = [], seconds = SECONDS - 1): Timeline => {
  const timeline = emptyTimeline(project.id), length = seconds / 20;
  timeline.tracks[1]!.clips = Array.from({ length: 20 }, (_, i) => ({ ...makeMediaClip("beat", i * length, (i + 1) * length, i * length), volume }));
  return { ...timeline, audioEffects };
};
const isPart = (args: string[]) => /part-\d+\.m4a$/.test(args.at(-1)!);
/** Render with every FFmpeg watched, and say how many encoded parts and how many the whole soundtrack. */
async function render(cache: string, timeline: Timeline, opts: Partial<Parameters<typeof renderProgramAudio>[3]> = {}, before?: (args: string[]) => void, beside?: Timeline) {
  await fs.mkdir(cache, { recursive: true });
  const tempDir = path.join(cache, "temp"), original = ffmpeg.runFfmpeg;
  await fs.mkdir(tempDir, { recursive: true });
  let parts = 0, whole = 0, running = 0, encoding = 0, most = 0;
  const spy = vi.spyOn(ffmpeg, "runFfmpeg").mockImplementation(async (args, options) => {
    if (args.includes("aac")) { if (isPart(args)) parts++; else whole++; }
    before?.(args);
    running++;
    if (isPart(args)) most = Math.max(most, ++encoding);
    try { return await original(args, options); } finally { running--; if (isPart(args)) encoding--; }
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

it("keeps to one encoder for a short edit, the other bit rates and a lossless file", async () => {
  const cache = path.join(dir, "one-encoder");
  expect(await render(cache, edit(0.9, [], 60))).toMatchObject({ parts: 0, whole: 1 });
  expect(await render(cache, edit(0.9), { best: true })).toMatchObject({ parts: 0, whole: 1 });
  expect(await render(cache, edit(0.9), { quality: "preview", exportHeight: 720 })).toMatchObject({ parts: 0, whole: 1 });
  const wavDirectory = await temporary("lossless");
  expect(await render(cache, edit(0.9), { wavDirectory })).toMatchObject({ parts: 0, whole: 0 });
});

it("has as many encoders as a quarter of the cores, two on a busy computer, and never more for a second soundtrack", async () => {
  const free = await render(path.join(dir, "free"), edit(0.7));
  expect(free).toMatchObject({ whole: 0, most: 4 });
  // A second one beside it takes the room that is left, or one encoder of its own.
  const both = await render(path.join(dir, "both"), edit(0.75), {}, undefined, edit(0.65));
  expect(both.parts).toBeGreaterThanOrEqual(4);
  expect(both.most).toBeLessThanOrEqual(4);
  computer.load = 33;
  expect(await render(path.join(dir, "busy"), edit(0.7))).toMatchObject({ whole: 0, most: 2 });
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
