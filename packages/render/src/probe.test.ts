import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import * as exec from "./exec.js";
import { resolveFfmpeg, runCapture, spawnStats } from "./exec.js";
import { extractFrame } from "./frame.js";
import { cachedMediaHeaders, detectMediaKind, hevcRowParallel, hexDump, probeMedia, probeToAssetFields, singleLayerHevc, stillNeeds, unnamedFileMatrix, type FfprobeOutput } from "./probe.js";

it("identifies only a complete monoscopic sphere from the video's projection metadata", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-projection-"));
  const stream = { codec_type: "video", width: 5760, height: 2880 };
  const spherical = { side_data_type: "Spherical Mapping", projection: "equirectangular", yaw: 0, pitch: 0, roll: 0 };
  const mono = { side_data_type: "Stereo 3D", type: "2D" };
  const run = vi.spyOn(exec, "runCapture");
  const probe = async (video: Record<string, unknown>, container = "mov,mp4,m4a,3gp,3g2,mj2") => {
    run.mockResolvedValueOnce({ code: 0, stdout: Buffer.from(JSON.stringify({
      format: { format_name: container, duration: "1.5" }, streams: [{ ...stream, ...video }],
    })), stderr: "" });
    return probeMedia(join(dir, "test.mp4"));
  };
  try {
    const tagged = await probe({ side_data_list: [mono, spherical] });
    expect(tagged.projection).toBe("equirectangular");
    expect(probeToAssetFields(tagged).projection).toBe("equirectangular");
    expect((await probe({ side_data_list: [spherical] })).projection).toBe("equirectangular");
    for (const stream of [
      {},
      { height: 5760, side_data_list: [spherical] },
      { sample_aspect_ratio: "4:3", side_data_list: [spherical] },
      { side_data_list: [{ ...spherical, projection: "tiled equirectangular" }] },
      { side_data_list: [{ ...spherical, yaw: 30 }] },
      { side_data_list: [{ ...mono, type: "side by side" }, spherical] },
      { side_data_list: [{ side_data_type: "Display Matrix", rotation: 90 }, spherical] },
    ]) {
      expect((await probe(stream)).projection).toBeUndefined();
    }
    expect((await probe({ side_data_list: [spherical] }, "matroska,webm")).projection).toBeUndefined();
  } finally {
    run.mockRestore();
    await rm(dir, { recursive: true, force: true });
  }
});

it("reads the length of a recording whose container leaves it out, once for as long as the file is the same", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-probe-"));
  try {
    // A browser's recorder writes WebM as it goes, with no length in the file; FFmpeg does the same writing to a pipe.
    const record = async (name: string, inputs: string[]) => {
      const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", ...inputs, "-c:v", "libvpx", "-deadline", "realtime", "-cpu-used", "8", "-c:a", "libopus", "-f", "webm", "pipe:1"]);
      const file = join(dir, name);
      await writeFile(file, stdout);
      return file;
    };
    const screen = await record("screen.webm", ["-f", "lavfi", "-i", "testsrc=size=160x120:rate=25:duration=3.2", "-f", "lavfi", "-i", "sine=duration=3.2"]);
    const voice = await record("voice.webm", ["-f", "lavfi", "-i", "sine=duration=2.5"]);
    for (const [file, seconds] of [[screen, 3.2], [voice, 2.5]] as const) {
      const before = { ...spawnStats };
      const [probe, other] = await Promise.all([probeMedia(file), probeMedia(file)]);
      expect(spawnStats.ffprobe - before.ffprobe).toBe(1);
      expect(spawnStats.ffmpeg - before.ffmpeg).toBe(1);
      expect(other).toEqual(probe);
      expect(other.raw).not.toBe(probe.raw);
      expect((probe.raw as { format?: { duration?: string } }).format?.duration).toBeUndefined();
      expect(probe.duration).toBeCloseTo(seconds, 1);
      expect(probeToAssetFields(probe).duration).toBeCloseTo(seconds, 1);
      const spawned = spawnStats.ffmpeg + spawnStats.ffprobe;
      expect((await probeMedia(file)).duration).toBe(probe.duration);
      expect(spawnStats.ffmpeg + spawnStats.ffprobe).toBe(spawned);
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("skips the whole recording scan on reopen only while the imported file still matches", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-probe-reopen-"));
  try {
    const file = join(dir, "voice.webm");
    const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "sine=duration=2.5", "-c:a", "libopus", "-f", "webm", "pipe:1"]);
    await writeFile(file, stdout);
    const { size, mtimeMs, ctimeMs } = await stat(file);
    const imported = { duration: 2.5, fingerprintStamp: { size, mtimeMs, ctimeMs } };
    const before = spawnStats.ffmpeg;
    expect((await probeMedia(file, { imported })).duration).toBe(2.5);
    expect((await probeMedia(file)).duration).toBe(2.5);
    expect(spawnStats.ffmpeg).toBe(before);
    await writeFile(file, Buffer.concat([stdout, Buffer.alloc(1)]));
    expect((await probeMedia(file, { imported: { ...imported, duration: 99 } })).duration).toBeCloseTo(2.5, 1);
    expect(spawnStats.ffmpeg).toBe(before + 1);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("stops a shared probe only when its last reader leaves and lets a new reader retry", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-probe-cancel-"));
  const file = join(dir, "camera.mp4");
  const first = new AbortController(), second = new AbortController();
  const listening = vi.spyOn(second.signal, "addEventListener");
  let worker!: AbortSignal, finish!: () => void;
  const run = vi.spyOn(exec, "runCapture").mockImplementationOnce(async (_bin, _args, opts) => {
    worker = opts!.signal!;
    await new Promise<void>(resolve => { finish = resolve; });
    worker.throwIfAborted();
    throw new Error("expected the worker to stop");
  }).mockResolvedValue({ code: 0, stdout: Buffer.from('{"format":{"duration":"2"}}'), stderr: "" });
  try {
    await writeFile(file, "fixture");
    const a = probeMedia(file, { signal: first.signal });
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
    const b = probeMedia(file, { signal: second.signal });
    await vi.waitFor(() => expect(listening).toHaveBeenCalled());
    first.abort(new Error("left"));
    await expect(a).rejects.toThrow("left");
    expect(worker.aborted).toBe(false);
    second.abort(new Error("last"));
    expect(worker.aborted).toBe(true);
    expect((await probeMedia(file)).duration).toBe(2);
    finish();
    await expect(b).rejects.toThrow("last");
    expect(run).toHaveBeenCalledTimes(2);
  } finally {
    finish?.();
    listening.mockRestore();
    run.mockRestore();
    await rm(dir, { recursive: true, force: true });
  }
});

it("reads a replaced file even while the previous probe is still running", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-probe-replace-"));
  const file = join(dir, "camera.mp4");
  const answer = (duration: number) => ({ code: 0, stdout: Buffer.from(JSON.stringify({ format: { duration } })), stderr: "" });
  let finish!: () => void;
  const run = vi.spyOn(exec, "runCapture").mockImplementationOnce(async () => {
    await new Promise<void>(resolve => { finish = resolve; });
    return answer(1);
  }).mockResolvedValue(answer(2));
  try {
    await writeFile(file, "one");
    const first = probeMedia(file);
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
    await writeFile(file, "replacement");
    expect((await probeMedia(file)).duration).toBe(2);
    finish();
    expect((await first).duration).toBe(1);
    expect((await probeMedia(file)).duration).toBe(2);
    expect(run).toHaveBeenCalledTimes(2);
  } finally {
    finish?.();
    run.mockRestore();
    await rm(dir, { recursive: true, force: true });
  }
});

/** Two JPEGs in one file, the first naming both in its MPF segment, as an iPhone writes a photo and its gain map. */
function multiPicture(photo: Buffer, second: Buffer): Buffer {
  const at = 4 + photo.readUInt16BE(4); // after the JFIF segment
  const segment = Buffer.alloc(4 + 4 + 8 + 2 + 3 * 12 + 4 + 2 * 16);
  const size = photo.length + segment.length;
  segment.writeUInt16BE(0xffe2, 0);
  segment.writeUInt16BE(segment.length - 2, 2);
  segment.write("MPF\0MM\0*", 4, "latin1");
  const header = segment.subarray(8); // every offset counts from here
  header.writeUInt32BE(8, 4);
  header.writeUInt16BE(3, 8);
  const entry = (i: number, tag: number, type: number, count: number) => {
    header.writeUInt16BE(tag, 10 + i * 12);
    header.writeUInt16BE(type, 12 + i * 12);
    header.writeUInt32BE(count, 14 + i * 12);
  };
  entry(0, 0xb000, 7, 4);
  header.write("0100", 18, "latin1");
  entry(1, 0xb001, 4, 1);
  header.writeUInt32BE(2, 30);
  entry(2, 0xb002, 7, 32);
  header.writeUInt32BE(50, 42);
  header.writeUInt32BE(0x20030000, 50);
  header.writeUInt32BE(size, 54);
  header.writeUInt32BE(second.length, 70);
  header.writeUInt32BE(size - (at + 8), 74);
  return Buffer.concat([photo.subarray(0, at), segment, photo.subarray(at), second]);
}

it("reads an iPhone photo, which holds a second image, as one still with the photo's own picture", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-probe-iphone-"));
  try {
    const jpeg = async (color: string, size: string) => (await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", `color=${color}:s=${size}`,
      "-frames:v", "1", "-c:v", "mjpeg", "-f", "image2pipe", "pipe:1"])).stdout;
    const file = join(dir, "IMG_0001.JPG");
    await writeFile(file, multiPicture(await jpeg("red", "320x180"), await jpeg("blue", "160x90")));
    const probe = await probeMedia(file);
    // Its size is read off the picture below: FFprobe 8.0 gives the second image's in the headers.
    expect(probe).toMatchObject({ isStillImage: true, duration: 0, fps: 0 });
    expect(detectMediaKind(probe)).toBe("image");
    const frame = await extractFrame(file, 0, { format: "png", native: true });
    const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "image2pipe", "-c:v", "png", "-i", "pipe:0",
      "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1"], { stdin: frame });
    expect(stdout.length).toBe(320 * 180 * 3);
    expect(stdout[0]).toBeGreaterThan(200);
    expect(stdout[2]).toBeLessThan(50);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("lets FFmpeg 9.1 open an iPhone photo with its multi-picture reader", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-probe-mpf-"));
  const file = join(dir, "IMG_0001.JPG");
  // What FFprobe 9.1 answers: a frame rate and no length, for a photo and its gain map.
  const stream = (index: number, width: number, height: number) => ({ index, codec_type: "video", codec_name: "mjpeg", width, height,
    pix_fmt: "yuvj420p", r_frame_rate: "25/1", avg_frame_rate: "25/1", disposition: { default: index ? 0 : 1, attached_pic: 0 } });
  const answer = { streams: [stream(0, 3672, 2066), stream(1, 1836, 1034)], format: { format_name: "jpeg_mpf" }, frames: [{ width: 3672 }] };
  const run = vi.spyOn(exec, "runCapture").mockImplementation(async (_bin, args) => {
    if (!args[args.indexOf("-format_whitelist") + 1]!.split(",").includes("jpeg_mpf")) throw new Error("Format not on whitelist");
    return { code: 0, stdout: Buffer.from(JSON.stringify(answer)), stderr: "" };
  });
  const measured = spawnStats.ffmpeg;
  try {
    await writeFile(file, "photo");
    const probe = await probeMedia(file);
    expect(probe).toMatchObject({ isStillImage: true, width: 3672, height: 2066, duration: 0, fps: 0 });
    expect(detectMediaKind(probe)).toBe("image");
    // Its headers, and its first picture for the way it is turned.
    expect(run).toHaveBeenCalledTimes(2);
    expect(spawnStats.ffmpeg).toBe(measured);
  } finally {
    run.mockRestore();
    await rm(dir, { recursive: true, force: true });
  }
});

it("tells an HEVC configuration whose pictures decode across their rows from one whose don't", () => {
  // An MP4 `hvcC` record: 22 header bytes, then one array holding one PPS NAL unit (type 34).
  const record = (pps: number[]) => Uint8Array.from([1, ...new Array(21).fill(0), 1, 0xa2, 0, 1, 0, pps.length, ...pps]);
  // A 4K camera's PPS, with wavefront rows (entropy_coding_sync_enabled_flag), and x265's with no-wpp.
  const camera = [0x44, 0x01, 0xc0, 0x2c, 0x60, 0xa6, 0x48];
  const noWpp = [0x44, 0x01, 0xc1, 0x72, 0xb4, 0x22, 0x40];
  expect(hevcRowParallel(record(camera))).toBe(true);
  expect(hevcRowParallel(record(noWpp))).toBe(false);
  // No PPS, a record cut short and an Annex B configuration keep the decoder's frame threads.
  expect(hevcRowParallel(Uint8Array.from([1, ...new Array(21).fill(0), 0]))).toBe(false);
  expect(hevcRowParallel(record(camera).subarray(0, 28))).toBe(false);
  expect(hevcRowParallel(Uint8Array.from([0, 0, 0, 1, ...record(camera).subarray(4)]))).toBe(false);
  // ffprobe's -show_data dump: an offset, 16 bytes over 40 columns, then the text.
  const dump = "\n00000000: 0101 6000 0000 b000 0000 0000 b7f0 00fc  ..`.............\n00000010: fdf8                                     ..\n";
  expect([...hexDump(dump)!]).toEqual([1, 1, 0x60, 0, 0, 0, 0xb0, 0, 0, 0, 0, 0, 0xb7, 0xf0, 0, 0xfc, 0xfd, 0xf8]);
  expect(hexDump(undefined)).toBeUndefined();
});

it("does not treat the 4:2:0 base of layered HEVC as the whole picture", () => {
  const vps = [0x40, 1, 0x0c, 0x01];
  const sps = [0x42, 1, 1, 1];
  const record = (...units: number[][]) => Uint8Array.from([1, ...new Array(21).fill(0), units.length,
    ...units.flatMap(nal => [0x80 | (nal[0]! >> 1), 0, 1, 0, nal.length, ...nal])]);
  expect(singleLayerHevc(record(vps, sps))).toBe(true);
  expect(singleLayerHevc(record([0x40, 1, 0x0c, 0x11], sps))).toBe(false); // VPS permits an auxiliary layer.
  expect(singleLayerHevc(record(vps, [0x42, 9, 1, 1]))).toBe(false); // Second layer's SPS.
  expect(singleLayerHevc(record(sps))).toBe(false);
  expect(singleLayerHevc(record(vps).subarray(0, -1))).toBe(false);
  expect(singleLayerHevc(undefined)).toBe(false);
});

const okCapture = (stdout: string) => ({ code: 0, stdout: Buffer.from(stdout), stderr: "" });
const paddedHeaders = (asciiLength: number) => {
  const prefix = '{"format":{"duration":"2","tags":{"p":"';
  const suffix = '"}}}';
  return prefix + "a".repeat(asciiLength - prefix.length - suffix.length) + suffix;
};
const hdVideoHeaders = JSON.stringify({
  format: { duration: "2", format_name: "matroska" },
  streams: [{ codec_type: "video", codec_name: "h264", width: 1920, height: 1080, pix_fmt: "yuv420p" }],
});

it("keeps 50 probed files cached across rounds without thrashing", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-probe-50-"));
  const run = vi.spyOn(exec, "runCapture").mockResolvedValue(okCapture(hdVideoHeaders));
  try {
    const files = Array.from({ length: 50 }, (_, i) => join(dir, `clip-${i}.mkv`));
    await Promise.all(files.map(file => writeFile(file, "x")));
    for (const file of files) await probeMedia(file);
    expect(run).toHaveBeenCalledTimes(50);
    run.mockClear();
    for (const file of files) expect((await probeMedia(file)).duration).toBe(2);
    expect(run).not.toHaveBeenCalled();

    // Entries above the old 128 KiB UTF-8 cap (up to 512 KiB UTF-16) are cached too.
    const wide = join(dir, "wide.mkv");
    await writeFile(wide, "w");
    run.mockResolvedValue(okCapture(paddedHeaders(200 * 1024)));
    await probeMedia(wide);
    await probeMedia(wide);
    expect(run).toHaveBeenCalledOnce();
  } finally {
    run.mockRestore();
    await rm(dir, { recursive: true, force: true });
  }
});

it("bounds probeCache by UTF-16 bytes with LRU eviction, accurate overwrite accounting, and a per-entry cap", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-probe-bytes-"));
  // 240 KiB ASCII = 480 KiB UTF-16; 34 entries = 16,320 KiB <= 16 MiB, 35 entries = 16,800 KiB > 16 MiB.
  const chunk = paddedHeaders(240 * 1024);
  const run = vi.spyOn(exec, "runCapture").mockResolvedValue(okCapture(chunk));
  try {
    const files = Array.from({ length: 41 }, (_, i) => join(dir, `big-${i}.mkv`));
    await Promise.all(files.map(file => writeFile(file, "b")));
    const stats = await Promise.all(files.map(file => stat(file, { bigint: true })));
    for (let i = 0; i < 40; i++) await probeMedia(files[i]!);
    for (let i = 0; i < 6; i++) expect(cachedMediaHeaders(files[i]!, stats[i]!)).toBeUndefined();
    for (let i = 6; i < 40; i++) expect(cachedMediaHeaders(files[i]!, stats[i]!)).toBeDefined();

    // Touching file 6 moves it ahead of file 7 so inserting file 40 evicts file 7 instead.
    expect(cachedMediaHeaders(files[6]!, stats[6]!)).toBeDefined();
    await probeMedia(files[40]!);
    expect(cachedMediaHeaders(files[7]!, stats[7]!)).toBeUndefined();
    expect(cachedMediaHeaders(files[6]!, stats[6]!)).toBeDefined();
    expect(cachedMediaHeaders(files[40]!, stats[40]!)).toBeDefined();

    // Overwriting the same file 50 times (24 MiB cumulative) must subtract old bytes and keep file 6 cached.
    for (let i = 0; i < 50; i++) {
      await writeFile(files[40]!, "u".repeat(i + 2));
      await probeMedia(files[40]!);
    }
    expect(cachedMediaHeaders(files[6]!, stats[6]!)).toBeDefined();

    // Replacing file 40 with a 512 KiB UTF-16 entry stays within 16 MiB (33 * 480 + 512 = 16,352 KiB).
    run.mockResolvedValue(okCapture(paddedHeaders(256 * 1024)));
    await writeFile(files[40]!, "max");
    await probeMedia(files[40]!);
    expect(cachedMediaHeaders(files[40]!, await stat(files[40]!, { bigint: true }))).toBeDefined();
    expect(cachedMediaHeaders(files[6]!, stats[6]!)).toBeDefined();

    // A single entry over 512 KiB UTF-16 is neither cached nor allowed to evict existing entries.
    const huge = join(dir, "huge.mkv");
    await writeFile(huge, "h");
    run.mockClear();
    run.mockResolvedValue(okCapture(paddedHeaders(256 * 1024 + 1)));
    await probeMedia(huge);
    await probeMedia(huge);
    expect(run).toHaveBeenCalledTimes(2);
    expect(cachedMediaHeaders(files[6]!, stats[6]!)).toBeDefined();
  } finally {
    run.mockRestore();
    await rm(dir, { recursive: true, force: true });
  }
});

it("coalesces concurrent header reads and returns independent mutable objects per reader", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-probe-dedupe-"));
  const file = join(dir, "clip.mkv");
  const pair = join(dir, "pair.mkv");
  let finish!: () => void;
  const run = vi.spyOn(exec, "runCapture").mockImplementationOnce(async () => {
    await new Promise<void>(resolve => { finish = resolve; });
    return okCapture(hdVideoHeaders);
  });
  const parse = vi.spyOn(JSON, "parse");
  try {
    await writeFile(file, "v");
    await writeFile(pair, "p");
    const pending = Array.from({ length: 10 }, () => unnamedFileMatrix(file));
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
    // Wait until every concurrent reader has finished stat and joined the shared header read.
    await new Promise(resolve => setTimeout(resolve, 20));
    parse.mockClear();
    finish();
    expect(await Promise.all(pending)).toEqual(Array(10).fill("bt709"));
    expect(run).toHaveBeenCalledOnce();
    // Each of the 10 readers receives its own JSON.parse(source) object.
    expect(parse.mock.calls.filter(([text]) => text === hdVideoHeaders).length).toBeGreaterThanOrEqual(10);

    // Concurrent probeMedia (single probe reader, no structuredClone) + unnamedFileMatrix get separate copies.
    let finishPair!: () => void;
    run.mockClear();
    run.mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { finishPair = resolve; });
      return okCapture(hdVideoHeaders);
    });
    const sig = new AbortController();
    const listening = vi.spyOn(sig.signal, "addEventListener");
    const probed = probeMedia(pair).then(res => {
      (res.raw as FfprobeOutput).streams![0]!.color_space = "bt2020nc";
      return res;
    });
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
    const matrix = unnamedFileMatrix(pair, undefined, sig.signal);
    await vi.waitFor(() => expect(listening).toHaveBeenCalled());
    finishPair();
    expect((await probed).duration).toBe(2);
    expect(await matrix).toBe("bt709");
    expect(run).toHaveBeenCalledOnce();

    // cachedMediaHeaders also returns independent mutable copies.
    const info = await stat(pair, { bigint: true });
    const a = cachedMediaHeaders(pair, info)!;
    const b = cachedMediaHeaders(pair, info)!;
    expect(a).not.toBe(b);
    expect(a.streams?.[0]?.color_space).toBeUndefined();
    a.streams![0]!.color_space = "bt2020nc";
    expect(b.streams?.[0]?.color_space).toBeUndefined();

    // Errors and malformed JSON are never cached.
    const bad = join(dir, "bad.mkv");
    await writeFile(bad, "bad");
    run.mockClear();
    run.mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValueOnce(okCapture("{not-json"))
      .mockResolvedValueOnce(okCapture(hdVideoHeaders));
    expect(await unnamedFileMatrix(bad)).toBeUndefined();
    expect(await unnamedFileMatrix(bad)).toBeUndefined();
    expect(await unnamedFileMatrix(bad)).toBe("bt709");
    expect(run).toHaveBeenCalledTimes(3);
  } finally {
    finish?.();
    parse.mockRestore();
    run.mockRestore();
    await rm(dir, { recursive: true, force: true });
  }
});

it("aborts a shared header read only when the last reader leaves and waits for exit", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-probe-hdr-abort-"));
  const file = join(dir, "clip.mkv");
  const keep = join(dir, "keep.mkv");
  const first = new AbortController(), second = new AbortController(), leaving = new AbortController();
  const listening = vi.spyOn(second.signal, "addEventListener");
  const keepListening = vi.spyOn(leaving.signal, "addEventListener");
  let worker!: AbortSignal, finish!: () => void, finishKeep!: () => void;
  const run = vi.spyOn(exec, "runCapture")
    .mockImplementationOnce(async (_bin, _args, opts) => {
      worker = opts!.signal!;
      await new Promise<void>(resolve => { finish = resolve; });
      worker.throwIfAborted();
      throw new Error("expected worker to stop");
    })
    .mockResolvedValueOnce(okCapture(hdVideoHeaders))
    .mockImplementationOnce(async (_bin, _args, opts) => {
      worker = opts!.signal!;
      await new Promise<void>(resolve => { finishKeep = resolve; });
      return okCapture(hdVideoHeaders);
    });
  try {
    await writeFile(file, "v");
    await writeFile(keep, "k");
    const a = unnamedFileMatrix(file, undefined, first.signal);
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
    const b = unnamedFileMatrix(file, undefined, second.signal);
    await vi.waitFor(() => expect(listening).toHaveBeenCalled());
    let bSettled = false;
    void b.then(() => { bSettled = true; }, () => { bSettled = true; });

    first.abort(new Error("left"));
    await expect(a).rejects.toThrow("left");
    expect(worker.aborted).toBe(false);

    second.abort(new Error("last"));
    expect(worker.aborted).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(bSettled).toBe(false);

    // A fresh reader can retry while the aborted child is still exiting.
    expect(await unnamedFileMatrix(file)).toBe("bt709");
    expect(bSettled).toBe(false);
    finish();
    await expect(b).rejects.toThrow("last");
    expect(run).toHaveBeenCalledTimes(2);

    // When only one of two readers leaves, the remaining reader still succeeds on the same call.
    const stayed = unnamedFileMatrix(keep);
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(3));
    const dropped = unnamedFileMatrix(keep, undefined, leaving.signal);
    await vi.waitFor(() => expect(keepListening).toHaveBeenCalled());
    leaving.abort(new Error("bye"));
    await expect(dropped).rejects.toThrow("bye");
    expect(worker.aborted).toBe(false);
    finishKeep();
    expect(await stayed).toBe("bt709");
    expect(run).toHaveBeenCalledTimes(3);
  } finally {
    finish?.();
    finishKeep?.();
    listening.mockRestore();
    keepListening.mockRestore();
    run.mockRestore();
    await rm(dir, { recursive: true, force: true });
  }
});

it("shares headers without blocking on duration scans, discarding during probes, or clobbering side fields", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-probe-sidefields-"));
  const clip = join(dir, "recording.webm");
  const clip2 = join(dir, "recording-2.webm");
  const photo = join(dir, "photo.jpg");
  const clipHeaders = JSON.stringify({
    format: { format_name: "matroska,webm" },
    streams: [{ codec_type: "video", codec_name: "vp8", width: 1280, height: 720, pix_fmt: "yuv420p" }],
  });
  const photoHeaders = JSON.stringify({
    format: { format_name: "image2" },
    streams: [{ codec_type: "video", codec_name: "mjpeg", width: 320, height: 180, pix_fmt: "yuvj420p" }],
  });
  const photoFrame = JSON.stringify({ frames: [{ width: 320 }] });
  const run = vi.spyOn(exec, "runCapture");
  const ffmpeg = vi.spyOn(exec, "runFfmpeg");
  let finishHeaders!: () => void, finishScan!: () => void, finishStale!: () => void, finishStalePhoto!: () => void;
  try {
    await Promise.all([writeFile(clip, "w1"), writeFile(clip2, "w2"), writeFile(photo, "jpg")]);

    // unnamedFileMatrix starts before probeMedia: 1 ffprobe, returns before measuredDuration finishes, caches headers.
    run.mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { finishHeaders = resolve; });
      return okCapture(clipHeaders);
    });
    ffmpeg.mockImplementationOnce(async (_args, opts) => {
      await new Promise<void>(resolve => { finishScan = resolve; });
      opts?.onProgress?.(7.5);
      return { stderr: "" };
    });
    const probeSig = new AbortController();
    const listening = vi.spyOn(probeSig.signal, "addEventListener");
    const matrixP = unnamedFileMatrix(clip);
    await vi.waitFor(() => expect(finishHeaders).toBeTypeOf("function"));
    const probeP = probeMedia(clip, { signal: probeSig.signal });
    await vi.waitFor(() => expect(listening).toHaveBeenCalled());
    finishHeaders();
    expect(await matrixP).toBe("bt709");
    await vi.waitFor(() => expect(finishScan).toBeTypeOf("function"));
    expect(cachedMediaHeaders(clip, await stat(clip, { bigint: true }))).toBeDefined();

    // Even if probeCache evicts clip while probeMedia is scanning, unnamedFileMatrix still caches its re-read.
    const filler = Array.from({ length: 35 }, (_, i) => join(dir, `evict-${i}.mkv`));
    await Promise.all(filler.map(file => writeFile(file, "e")));
    run.mockResolvedValue(okCapture(paddedHeaders(240 * 1024)));
    for (const file of filler) await probeMedia(file);
    expect(cachedMediaHeaders(clip, await stat(clip, { bigint: true }))).toBeUndefined();
    run.mockResolvedValueOnce(okCapture(clipHeaders));
    expect(await unnamedFileMatrix(clip)).toBe("bt709");
    expect(cachedMediaHeaders(clip, await stat(clip, { bigint: true }))).toBeDefined();

    finishScan();
    expect((await probeP).duration).toBe(7.5);
    expect(ffmpeg).toHaveBeenCalledOnce();
    run.mockClear();
    expect((await probeMedia(clip)).duration).toBe(7.5);
    expect(run).not.toHaveBeenCalled();
    listening.mockRestore();

    // A late-resolving aborted readHeaders must not clobber measured duration on the same stamp.
    const abort = new AbortController();
    run.mockClear();
    ffmpeg.mockClear();
    run.mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { finishStale = resolve; });
      return okCapture(clipHeaders);
    }).mockResolvedValueOnce(okCapture(clipHeaders));
    ffmpeg.mockImplementationOnce(async (_args, opts) => {
      opts?.onProgress?.(9.2);
      return { stderr: "" };
    });
    const stale = unnamedFileMatrix(clip2, undefined, abort.signal);
    await vi.waitFor(() => expect(finishStale).toBeTypeOf("function"));
    abort.abort(new Error("stop"));
    expect((await probeMedia(clip2)).duration).toBe(9.2);
    finishStale();
    await expect(stale).rejects.toThrow("stop");
    expect((await probeMedia(clip2)).duration).toBe(9.2);
    expect(run).toHaveBeenCalledTimes(2);
    expect(ffmpeg).toHaveBeenCalledOnce();

    // Same protection for a still's decoded field.
    const abortPhoto = new AbortController();
    run.mockClear();
    run.mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { finishStalePhoto = resolve; });
      return okCapture(photoHeaders);
    }).mockResolvedValueOnce(okCapture(photoHeaders)).mockResolvedValueOnce(okCapture(photoFrame));
    const stalePhoto = unnamedFileMatrix(photo, undefined, abortPhoto.signal);
    await vi.waitFor(() => expect(finishStalePhoto).toBeTypeOf("function"));
    abortPhoto.abort(new Error("stop"));
    expect((await probeMedia(photo)).isStillImage).toBe(true);
    finishStalePhoto();
    await expect(stalePhoto).rejects.toThrow("stop");
    expect(await stillNeeds(photo)).toEqual({ turns: 0 });
    expect((await probeMedia(photo)).isStillImage).toBe(true);
    expect(run).toHaveBeenCalledTimes(3);
  } finally {
    finishHeaders?.();
    finishScan?.();
    finishStale?.();
    finishStalePhoto?.();
    run.mockRestore();
    ffmpeg.mockRestore();
    await rm(dir, { recursive: true, force: true });
  }
});

it("dedupes stillNeeds, keeps it cached across probeCache eviction, bounds its LRU, and invalidates on stamp change", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-probe-still-lru-"));
  const photo = join(dir, "photo.jpg");
  const upright = JSON.stringify({ frames: [{ width: 320 }] });
  const turned = JSON.stringify({ frames: [{ width: 320, side_data_list: [{ side_data_type: "Display Matrix", displaymatrix: "00000000: 0 65536 0\n00000001: -65536 0 0\n00000002: 0 0 1073741824" }] }] });
  const photoHeaders = JSON.stringify({
    format: { format_name: "image2" },
    streams: [{ codec_type: "video", codec_name: "mjpeg", width: 320, height: 180, pix_fmt: "yuvj420p" }],
  });
  let finish!: () => void;
  const run = vi.spyOn(exec, "runCapture").mockImplementationOnce(async () => {
    await new Promise<void>(resolve => { finish = resolve; });
    return okCapture(upright);
  });
  try {
    await writeFile(photo, "p0");
    const concurrent = Array.from({ length: 10 }, () => stillNeeds(photo));
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
    await new Promise(resolve => setTimeout(resolve, 20));
    finish();
    expect(await Promise.all(concurrent)).toEqual(Array(10).fill({ turns: 0 }));
    expect(run).toHaveBeenCalledOnce();

    // Cached without probeCache, and stays cached after probeMedia + probeCache eviction.
    expect(await stillNeeds(photo)).toEqual({ turns: 0 });
    expect(run).toHaveBeenCalledOnce();
    run.mockResolvedValueOnce(okCapture(photoHeaders));
    expect((await probeMedia(photo)).isStillImage).toBe(true);
    expect(run).toHaveBeenCalledTimes(2); // headers only; decoded still hit decodedStillCache
    const photoStat = await stat(photo, { bigint: true });
    expect(cachedMediaHeaders(photo, photoStat)).toBeDefined();

    const filler = Array.from({ length: 35 }, (_, i) => join(dir, `evict-${i}.mkv`));
    await Promise.all(filler.map(file => writeFile(file, "e")));
    run.mockResolvedValue(okCapture(paddedHeaders(240 * 1024)));
    for (const file of filler) await probeMedia(file);
    expect(cachedMediaHeaders(photo, photoStat)).toBeUndefined();

    run.mockClear();
    expect(await stillNeeds(photo)).toEqual({ turns: 0 });
    expect(run).not.toHaveBeenCalled();

    // Changing the file's stamp invalidates the cached decoded still.
    await writeFile(photo, "p1-changed");
    run.mockResolvedValueOnce(okCapture(turned));
    expect(await stillNeeds(photo)).toEqual({ turns: 1 });
    expect(run).toHaveBeenCalledOnce();

    // Failures are not cached.
    const flaky = join(dir, "flaky.jpg");
    await writeFile(flaky, "f");
    run.mockClear();
    run.mockRejectedValueOnce(new Error("io")).mockResolvedValueOnce(okCapture(upright));
    await expect(stillNeeds(flaky)).rejects.toThrow("io");
    expect(await stillNeeds(flaky)).toEqual({ turns: 0 });
    expect(run).toHaveBeenCalledTimes(2);

    // Aborting one of two concurrent stillNeeds callers does not abort the remaining reader.
    const shared = join(dir, "shared.jpg");
    await writeFile(shared, "s");
    const leave = new AbortController();
    const listening = vi.spyOn(leave.signal, "addEventListener");
    let worker!: AbortSignal, finishShared!: () => void;
    run.mockClear();
    run.mockImplementationOnce(async (_bin, _args, opts) => {
      worker = opts!.signal!;
      await new Promise<void>(resolve => { finishShared = resolve; });
      return okCapture(upright);
    });
    const stay = stillNeeds(shared);
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
    const drop = stillNeeds(shared, leave.signal);
    await vi.waitFor(() => expect(listening).toHaveBeenCalled());
    leave.abort(new Error("cancel"));
    await expect(drop).rejects.toThrow("cancel");
    expect(worker.aborted).toBe(false);
    finishShared();
    expect(await stay).toEqual({ turns: 0 });
    listening.mockRestore();

    // Dedicated LRU holds 256 entries and evicts the least recently used.
    const stills = Array.from({ length: 261 }, (_, i) => join(dir, `s-${i}.jpg`));
    await Promise.all(stills.map(file => writeFile(file, "i")));
    run.mockClear();
    run.mockResolvedValue(okCapture(upright));
    for (let i = 0; i < 260; i++) await stillNeeds(stills[i]!);
    run.mockClear();
    await stillNeeds(stills[4]!); // hit -> promoted ahead of stills[5]
    expect(run).not.toHaveBeenCalled();
    await stillNeeds(stills[260]!); // miss -> evicts stills[5]
    expect(run).toHaveBeenCalledOnce();
    await stillNeeds(stills[4]!); // still cached
    expect(run).toHaveBeenCalledOnce();
    await stillNeeds(stills[5]!); // evicted
    expect(run).toHaveBeenCalledTimes(2);
  } finally {
    finish?.();
    run.mockRestore();
    await rm(dir, { recursive: true, force: true });
  }
});

it("leaves entries without a file stamp uncached and undeduped", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-probe-nostamp-"));
  const missing = join(dir, "missing.mkv");
  const releases: Array<() => void> = [];
  const run = vi.spyOn(exec, "runCapture").mockImplementation(async (_bin, args) => {
    await new Promise<void>(resolve => { releases.push(resolve); });
    return okCapture(args.includes("-show_frames") ? JSON.stringify({ frames: [{ width: 10 }] }) : hdVideoHeaders);
  });
  const runTwiceConcurrent = async (fn: () => Promise<unknown>, expectedTotal: number) => {
    const a = fn(), b = fn();
    await vi.waitFor(() => expect(releases.length).toBe(expectedTotal));
    releases.at(-2)!();
    releases.at(-1)!();
    await Promise.all([a, b]);
  };
  try {
    // A directory passes stat() but isFile() is false, yielding stamp === undefined.
    await runTwiceConcurrent(() => probeMedia(dir), 2);
    await runTwiceConcurrent(() => probeMedia(dir), 4);
    await runTwiceConcurrent(() => unnamedFileMatrix(dir), 6);
    await runTwiceConcurrent(() => unnamedFileMatrix(dir), 8);
    await runTwiceConcurrent(() => stillNeeds(dir), 10);
    await runTwiceConcurrent(() => stillNeeds(dir), 12);
    // Missing files also yield stamp === undefined for probeMedia and unnamedFileMatrix.
    await runTwiceConcurrent(() => probeMedia(missing), 14);
    await runTwiceConcurrent(() => unnamedFileMatrix(missing), 16);
    expect(run).toHaveBeenCalledTimes(16);
  } finally {
    for (const release of releases) release();
    run.mockRestore();
    await rm(dir, { recursive: true, force: true });
  }
});
