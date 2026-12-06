import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import * as ffmpeg from "./exec.js";
import { assembleSegments } from "./segments.js";

it("writes the delivery index first and retries a tight reservation without changing packets or their clocks", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-assembly-"));
  const input = join(dir, "source.mp4"), output = join(dir, "out.mp4");
  const run = ffmpeg.runFfmpeg;
  const spy = vi.spyOn(ffmpeg, "runFfmpeg");
  try {
    await ffmpeg.runCapture(ffmpeg.resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=160x90:r=30000/1001:d=1",
      "-f", "lavfi", "-i", "sine=sample_rate=48000:duration=2.002", "-c:v", "libx264", "-c:a", "aac", input]);
    const assemble = () => assembleSegments([input, input], output, {
      deliveryFps: 30000 / 1001, completedAudio: { file: input, pictureDurations: [1.001, 1.001], sampleRate: 48000 },
    });
    const packets = async () => {
      const bytes = await readFile(output);
      expect(bytes.indexOf("moov")).toBeGreaterThan(0);
      expect(bytes.indexOf("mdat")).toBeGreaterThan(bytes.indexOf("moov"));
      return (await ffmpeg.runCapture(ffmpeg.resolveFfprobe(), ["-v", "error", "-show_packets", "-show_data_hash", "sha256",
        "-show_entries", "packet=stream_index,pts,dts,duration,flags,data_hash", "-of", "compact", output])).stdout;
    };
    await assemble();
    expect(spy.mock.calls).toHaveLength(1);
    expect(spy.mock.calls[0]![0]).toContain("-moov_size");
    const expected = await packets();
    spy.mockImplementationOnce((args, opts) => {
      const tooSmall = [...args];
      tooSmall[tooSmall.indexOf("-moov_size") + 1] = "64";
      return run(tooSmall, opts);
    });
    await assemble();
    expect(spy.mock.calls).toHaveLength(3);
    expect(spy.mock.calls[2]![0]).toContain("+faststart");
    expect(await packets()).toEqual(expected);
  } finally {
    spy.mockRestore();
    await rm(dir, { recursive: true, force: true });
  }
});
