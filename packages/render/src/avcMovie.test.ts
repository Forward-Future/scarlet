import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProject, emptyTimeline } from "@scarlet/timeline";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { writeAvcMovie, type AvcFormat } from "./avcMovie.js";
import { encoderArgs, type RenderQuality } from "./encoder.js";
import { resolveFfmpeg, resolveFfprobe, runCapture, settsClock } from "./exec.js";
import { joinMovies } from "./joinMovies.js";
import { closeNativeFrames } from "./nativeFrames.js";
import { nativeMovie } from "./nativeMovie.js";
import type { RenderOptions } from "./render.js";
import { assembleSegments, renderPlaybackSegment } from "./segments.js";

let folder: string;
beforeAll(async () => { folder = await mkdtemp(join(tmpdir(), "scarlet-avc-movie-")); });
afterAll(async () => { await rm(folder, { recursive: true, force: true }); });

const ffmpeg = (...args: string[]) => runCapture(resolveFfmpeg(), ["-v", "error", "-y", ...args]);
const width = 192, height = 128;

/** Every packet with its times, flags and bytes, and what a player reads about the track. */
async function contents(file: string) {
  const { stdout } = await runCapture(resolveFfprobe(), ["-v", "error", "-select_streams", "v:0", "-show_data_hash", "sha256",
    "-show_entries", "packet=pts,dts,duration,size,flags,data_hash:stream=codec_name,codec_tag_string,profile,level,width,height,has_b_frames,sample_aspect_ratio,pix_fmt," +
    "color_range,color_space,color_primaries,color_transfer,r_frame_rate,avg_frame_rate,time_base,start_pts,duration_ts,bit_rate,nb_frames,extradata_hash,is_avc,nal_length_size", "-of", "json", file]);
  const { packets, streams } = JSON.parse(stdout.toString());
  return { packets, stream: streams[0] };
}
const pictures = async (file: string) => (await ffmpeg("-i", file, "-map", "0:v", "-f", "framemd5", "-")).stdout.toString().split("\n")
  .filter(line => line && !line.startsWith("#")).map(line => line.split(",").map(field => field.trim()));

/** Says in full that a stream's colours are Rec. 709, in its headers and in the movie around it. */
const NAMED = "h264_metadata=colour_primaries=1:transfer_characteristics=1:matrix_coefficients=1", NAMES = ["-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709"];

/**
 * A stream as the helper sends it, one access unit at a time (and the picture each shows, when asked for), with the
 * movie FFmpeg makes of the same bytes and times, naming its colours.
 */
async function stream(name: string, { args = [], count = 24, scale = 30000, ticks = 1001, numbered = false, from = 0, plain = false }:
  { args?: string[]; count?: number; scale?: number; ticks?: number; numbered?: boolean; from?: number; plain?: boolean }) {
  const file = (end: string) => join(folder, name + end);
  await ffmpeg("-f", "lavfi", "-i", `testsrc2=s=${width}x${height}:r=${scale}/${ticks},trim=start_frame=${from}:end_frame=${from + count},setpts=PTS-STARTPTS`,
    "-c:v", "libx264", "-preset", "veryfast", "-threads", "1", "-pix_fmt", "yuv420p", "-color_range", "tv", "-colorspace", "bt709",
    "-x264-params", "aud=1:scenecut=0", ...args, "-video_track_timescale", String(scale), file(".mp4"));
  await ffmpeg("-i", file(".mp4"), "-c", "copy", "-bsf:v", "h264_mp4toannexb", "-f", "h264", file(".h264"));
  if (plain) await writeFile(file(".h264"), withoutDetails(await readFile(file(".h264"))));
  const bytes = await readFile(file(".h264")), delimiter = Buffer.from([0, 0, 1, 9]), starts = [0];
  // Every access unit has a delimiter. The first also holds a note of the encoder's in front of it.
  for (let at = bytes.indexOf(delimiter); (at = bytes.indexOf(delimiter, at + 1)) >= 0;) starts.push(at - Number(!bytes[at - 1]));
  const units = starts.map((start, i) => bytes.subarray(start, starts[i + 1] ?? bytes.length));
  const { packets } = await contents(file(".mp4"));
  expect(units).toHaveLength(count);
  const lead = numbered ? -packets[0].dts / ticks : undefined;
  const records = units.map((unit, i) => {
    if (!numbered) return Buffer.from(unit);
    const number = Buffer.alloc(4);
    number.writeUInt32LE(packets[i].pts / ticks);
    return Buffer.concat([number, unit]);
  });
  const times = numbered ? ["-i", file(".mp4"), "-c", "copy", "-bsf:v", "h264_mp4toannexb," + NAMED]
    : ["-f", "h264", "-framerate", `${scale}/${ticks}`, "-i", file(".h264"), "-c", "copy",
      "-bsf:v", `setts=ts=N*${ticks}:duration=${ticks}:time_base=1/${scale}${await settsClock()},${NAMED}`];
  await ffmpeg(...times, ...NAMES, "-video_track_timescale", String(scale), file(".ffmpeg.mp4"));
  return { records, wrapped: file(".ffmpeg.mp4"), encoded: file(".mp4"), format: { width, height, scale, ticks, lead } satisfies AvcFormat, output: file(".ours.mp4") };
}
async function* each(records: Buffer[]) { for (const record of records) yield Buffer.from(record); }

/** The stream with sequence headers that end after the pictures' size, as some small encoders write them. */
function withoutDetails(bytes: Buffer) {
  const pieces: Buffer[] = [], start = Buffer.from([0, 0, 1]);
  let from = 0;
  for (let at = bytes.indexOf(start); at >= 0; at = bytes.indexOf(start, at + 3)) {
    if ((bytes[at + 3]! & 31) !== 7) continue;
    const next = bytes.indexOf(start, at + 3), end = next - Number(!bytes[next - 1]);
    const bits = Array.from(bytes.subarray(at + 3, end), byte => byte.toString(2).padStart(8, "0")).join("");
    // Its details begin with square pixels or nothing about them, no overscan, a kind of 5 in video range, and the matrix.
    const details = bits.search(/1(?:0|100000001)0110101/);
    expect(details).toBeGreaterThan(60);
    const kept = (bits.slice(0, details) + "01").replace(/^.*$/, all => all.padEnd(Math.ceil(all.length / 8) * 8, "0"));
    pieces.push(bytes.subarray(from, at + 3), Buffer.from(kept.match(/.{8}/g)!.map(byte => parseInt(byte, 2))));
    from = end;
  }
  return Buffer.concat([...pieces, bytes.subarray(from)]);
}

const b = ["-bf", "3", "-x264-params", "aud=1:scenecut=0:b-adapt=0:b-pyramid=normal"];
describe("an MP4 of the helper's pictures", () => {
  it.each<[string, Parameters<typeof stream>[1]]>([
    ["pictures in order", { args: ["-bf", "0", "-g", "8"] }],
    ["one long group", { args: ["-bf", "0", "-g", "250"], count: 90 }],
    ["only keyframes", { args: ["-bf", "0", "-g", "1"], count: 6 }],
    ["one picture", { args: ["-bf", "0"], count: 1 }],
    ["a baseline stream", { args: ["-profile:v", "baseline"] }],
    ["square pixels said aloud", { args: ["-bf", "0", "-vf", "setsar=1"] }],
    ["colours the stream says nothing of", { args: ["-bf", "0", "-bsf:v", "h264_metadata=colour_primaries=2:transfer_characteristics=2:matrix_coefficients=2"] }],
    ["colours the stream has a name for already", { args: ["-bf", "0", "-color_primaries", "bt709", "-color_trc", "bt709"] }],
    ["a stream with no details at all", { args: ["-bf", "0", "-g", "8"], plain: true }],
    ["a clock without whole ticks", { args: ["-bf", "0"], scale: 991001, ticks: 41333 }],
    ["pictures shown out of order", { args: b, numbered: true }],
    ["out of order across keyframes", { args: [...b, "-g", "10"], numbered: true, count: 47 }],
  ])("holds the packets, times and description FFmpeg's copy gives %s", async (name, options) => {
    const { records, wrapped, format, output } = await stream(name.replaceAll(" ", "-"), options);
    const expected = await contents(wrapped);
    // Kept in memory and written once, and spilled to the file as it grows.
    for (const hold of [undefined, 1]) {
      await writeAvcMovie(output, each(records), { ...format, count: records.length, hold });
      expect(await contents(output)).toEqual(expected);
      expect(await pictures(output)).toEqual(await pictures(wrapped));
    }
  });

  it("sends each picture on at once as a fragment a player can start with", async () => {
    const { records, wrapped, format, output } = await stream("live", { args: ["-bf", "0", "-g", "8"] });
    const chunks: Buffer[] = [], ready: number[] = [];
    let given = 0;
    await writeAvcMovie(output, (async function* () { for await (const record of each(records)) { given++; yield record; } })(),
      { ...format, count: records.length, live: chunk => { chunks.push(chunk); ready.push(given); } });
    expect(ready).toEqual(records.map((_, i) => i + 1));
    const live = join(folder, "live.fragments.mp4");
    await writeFile(live, Buffer.concat(chunks));
    const expected = await contents(wrapped), sent = await contents(live);
    expect(sent.packets).toEqual(expected.packets);
    for (const field of ["extradata_hash", "time_base", "start_pts", "width", "height", "color_space", "color_range"]) expect(sent.stream[field]).toEqual(expected.stream[field]);
    expect(await contents(output)).toEqual(expected);
  });

  it("joins with sections FFmpeg wrote, both here and through FFmpeg", async () => {
    const plain = await Promise.all([0, 1, 2].map(i => stream("join-" + i, { args: ["-bf", "0", "-g", "8"], from: i * 24 })));
    const ordered = await Promise.all([0, 1, 2].map(i => stream("order-" + i, { args: b, numbered: true, from: i * 24 })));
    const sound = join(folder, "sound.mp4"), seconds = 72 * 1001 / 30000;
    await ffmpeg("-f", "lavfi", "-i", "sine=sample_rate=48000:duration=" + seconds, "-c:a", "aac", "-movie_timescale", "48000", sound);
    const audio = { file: sound, pictureDurations: [0, 1, 2].map(() => seconds / 3), sampleRate: 48000 };
    for (const [kind, sections] of [["plain", plain], ["ordered", ordered]] as const) {
      for (const section of sections) await writeAvcMovie(section.output, each(section.records), { ...section.format, count: 24 });
      const theirs = sections.map(section => kind === "plain" ? section.wrapped : section.encoded);
      const expected = (await Promise.all(theirs.map(pictures))).flat().map(line => line.at(-1));
      const mixed = [sections[0]!.output, theirs[1]!, sections[2]!.output], output = join(folder, kind + "-joined.mp4");
      const joiners = [() => assembleSegments(mixed, output, { completedAudio: audio, deliveryFps: 29.97 }),
        // Only wrapped sections share a sample description. An encoder of FFmpeg's names itself in it.
        ...(kind === "plain" ? [() => joinMovies(mixed, audio, output)] : [() => joinMovies(sections.map(section => section.output), audio, output)])];
      for (const join of joiners) {
        await join();
        const shown = await pictures(output), { packets } = await contents(output);
        expect(shown.map(line => line.at(-1))).toEqual(expected);
        expect(packets).toHaveLength(72);
        const { stdout } = await runCapture(resolveFfprobe(), ["-v", "error", "-select_streams", "v:0", "-show_entries", "frame=pts_time", "-of", "csv=p=0", output]);
        stdout.toString().split(/\r?\n/).filter(Boolean).forEach((time, i) => expect(parseFloat(time)).toBeCloseTo(i * 1001 / 30000, 4));
        packets.forEach((packet: { dts: number; pts: number }, i: number) => {
          expect(packet.pts).toBeGreaterThanOrEqual(packet.dts);
          if (i) expect(packet.dts).toBeGreaterThan(packets[i - 1].dts);
        });
      }
    }
  });

  it("refuses pictures that can't be a movie of their own", async () => {
    const { records, format, output } = await stream("broken", { args: b, numbered: true });
    const write = (pictures: Buffer[], changes: Partial<Parameters<typeof writeAvcMovie>[2]> = {}) =>
      writeAvcMovie(output, each(pictures), { ...format, count: pictures.length, ...changes });
    await expect(write(records)).resolves.toBeUndefined();
    await expect(write(records.slice(1))).rejects.toThrow(); // starts without a keyframe
    await expect(write(records.slice(0, -1), { count: records.length })).rejects.toThrow(); // one short
    const metadata = Buffer.concat([records[1]!.subarray(0, 4), Buffer.from([0, 0, 0, 1, 6, 5, 22]), Buffer.alloc(22, 42), Buffer.from([128])]);
    await expect(write([records[0]!, metadata, ...records.slice(2)])).rejects.toThrow(); // every timestamp, but one has only SEI
    await expect(write([...records.slice(0, -1), records.at(-2)!])).rejects.toThrow(); // one twice
    await expect(write(records, { lead: 0 })).rejects.toThrow(); // shown before it is decoded
    await expect(write([Buffer.alloc(40, 7), ...records.slice(1)])).rejects.toThrow(); // no start code
    await expect(write(records, { height: height - 16 })).rejects.toThrow(); // another size
  });
});

describe.skipIf(process.platform === "win32")("a section the helper encodes with NVIDIA's encoder", () => {
  afterEach(() => { closeNativeFrames(); vi.unstubAllEnvs(); });
  const project = createProject("Test", { width, height, fps: 30 }), clock = { scale: 15360, ticks: 512 };
  const options = (quality: RenderQuality, name = "h264_nvenc"): RenderOptions => ({ quality, engine: "scarlet", hwaccel: "auto", pictureOnly: true, mediaRoot: folder,
    height, videoEncoder: { name, cacheKey: name, args: encoderArgs(name, quality), pixelFormat: "yuv420p" } });

  /** A helper that sends ready-made packets, and what it was asked for. */
  async function helper(name: string, records: Buffer[]) {
    const binary = join(folder, name), asked = binary + ".json", packets = binary + ".bin";
    await writeFile(packets, Buffer.concat([...records.flatMap(record => {
      const length = Buffer.alloc(4);
      length.writeUInt32LE(record.length);
      return [length, record];
    }), Buffer.alloc(4, records.length ? 255 : 0)]));
    await writeFile(binary, `#!/usr/bin/env node
      const fs = require("node:fs");
      require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
        fs.writeFileSync(${JSON.stringify(asked)}, line);
        process.stdout.write(fs.readFileSync(${JSON.stringify(packets)}));
      });`, { mode: 0o755 });
    vi.stubEnv("SCARLET_NATIVE_FRAMES", binary);
    return async () => JSON.parse(await readFile(asked, "utf8"));
  }
  const range = { start: 0, end: 1.6 }, count = 48;
  const section = (output: string, opts: RenderOptions) => nativeMovie(project, emptyTimeline(project.id), range, output, { width, height }, opts, []);

  it("asks for what FFmpeg gives a preview, and passes it on while it is made", async () => {
    const { records, wrapped, output } = await stream("nvidia-preview", { ...clock, count, args: ["-bf", "0", "-g", "15"] });
    const asked = await helper("nvidia-preview-helper", records), chunks: Buffer[] = [];
    const playbackMux = { receive: (chunk: Buffer) => { chunks.push(chunk); }, cancel: vi.fn() } as unknown as RenderOptions["playbackMux"];
    expect(await section(output, { ...options("preview"), playbackMux })).toMatchObject({ duration: 1.6, encoder: "h264_nvenc" });
    expect((await asked()).avc).toEqual({ ...clock, interval: 15, encoder: "nvidia", preset: 2, quality: 28, lowLatency: true, reorder: false });
    expect(await contents(output)).toEqual(await contents(wrapped));
    await writeFile(output, Buffer.concat(chunks));
    expect((await contents(output)).packets).toEqual((await contents(wrapped)).packets);
  });

  it("asks for what FFmpeg gives an export, and puts pictures sent out of order in their place", async () => {
    const { records, encoded, output } = await stream("nvidia-export", { ...clock, count, args: [...b, "-g", "250"], numbered: true });
    const asked = await helper("nvidia-export-helper", records);
    expect(await section(output, options("delivery"))).toMatchObject({ duration: 1.6 });
    expect((await asked()).avc).toEqual({ ...clock, interval: 250, encoder: "nvidia", preset: 6, quality: 19, lowLatency: false, reorder: true });
    expect(await pictures(output)).toEqual(await pictures(encoded));
    const { packets } = await contents(output);
    // As early as FFmpeg starts NVIDIA's encoder, so decoding never steps back where one of its sections follows.
    expect(packets[0]).toMatchObject({ pts: 0, dts: -3 * clock.ticks });
    // A packet that is missing sends the section to FFmpeg.
    await helper("nvidia-export-short", [...records.slice(0, -1), records[1]!]);
    expect(await section(output, options("delivery"))).toBeUndefined();
  });

  it.each(["h264_qsv", "h264_amf", "h264_mf", "libx264"])("leaves %s to FFmpeg", async name => {
    const asked = await helper("plain-" + name, []);
    expect(await section(join(folder, name + ".mp4"), options("preview", name))).toBeUndefined();
    expect(await asked()).toMatchObject({ packing: "nv12" });
    expect(await asked()).not.toHaveProperty("avc");
  });

  it("streams a preview with its sound before the whole section is ready", async () => {
    const { records, wrapped } = await stream("nvidia-playback", { ...clock, count, args: ["-bf", "0", "-g", "15"] });
    await helper("nvidia-playback-helper", records);
    const output = join(folder, "playback.mp4"), chunks: Buffer[] = [], { videoEncoder, height, mediaRoot } = options("preview");
    await renderPlaybackSegment(project, emptyTimeline(project.id), range, join(folder, "cache"), output,
      { engine: "scarlet", videoEncoder, height, mediaRoot, onPlaybackChunk: chunk => { chunks.push(chunk); } });
    expect(Buffer.concat(chunks)).toEqual(await readFile(output));
    expect((await pictures(output)).map(line => line.at(-1))).toEqual((await pictures(wrapped)).map(line => line.at(-1)));
  });
});
