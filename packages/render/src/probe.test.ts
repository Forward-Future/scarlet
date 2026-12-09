import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import * as exec from "./exec.js";
import { resolveFfmpeg, runCapture, spawnStats } from "./exec.js";
import { extractFrame } from "./frame.js";
import { detectMediaKind, hevcRowParallel, hexDump, probeMedia, probeToAssetFields, singleLayerHevc } from "./probe.js";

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
      const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", ...inputs, "-c:v", "libvpx", "-c:a", "libopus", "-f", "webm", "pipe:1"]);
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
