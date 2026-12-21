import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { hasDrawtext, probeMedia, resolveFfmpeg, runCapture, watchClip } from "./index.js";

it("makes a small MP4 of a window for a model to watch: 360 high, two frames for each picture it takes, with its sound in mono", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-watch-clip-"));
  try {
    const source = join(dir, "camera.mp4");
    await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=1280x720:r=30:d=6", "-f", "lavfi", "-i", "sine=f=440:d=6:sample_rate=48000",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-ac", "2", "-shortest", source]);
    const { mp4, labelled } = await watchClip(source, { start: 2, end: 5 }, { origin: 2, clock: "source", tempDir: dir });
    expect(labelled).toBe(await hasDrawtext());
    const clip = join(dir, "clip.mp4");
    await writeFile(clip, mp4);
    const meta = await probeMedia(clip);
    expect(meta).toMatchObject({ width: 640, height: 360, fps: 2, hasAudio: true });
    expect(meta.duration).toBeCloseTo(3, 1);
    // Where there is room for less, half the frames and plainer sound.
    const lighter = await watchClip(source, { start: 2, end: 5 }, { origin: 2, clock: "source", mostBytes: 15_000, tempDir: dir });
    await writeFile(clip, lighter.mp4);
    expect(await probeMedia(clip)).toMatchObject({ width: 640, height: 360, fps: 1, hasAudio: true, duration: expect.closeTo(3, 1) });
    expect(lighter.mp4.length).toBeLessThan(mp4.length * 0.6);
    // A recording without sound makes a silent clip.
    const silent = await watchClip(source, { start: 0, end: 2 }, { origin: 0, clock: "source", audio: false, tempDir: dir });
    await writeFile(clip, silent.mp4);
    expect((await probeMedia(clip)).hasAudio).toBe(false);
    // Slowed four times, a second of the footage plays for four, without sound: four pictures of it for a model that reads one a second.
    const slowed = await watchClip(source, { start: 2, end: 4 }, { origin: 2, clock: "source", slow: 4, tempDir: dir });
    await writeFile(clip, slowed.mp4);
    const slow = await probeMedia(clip);
    expect(slow.hasAudio).toBe(false);
    expect(slow.duration).toBeCloseTo(8, 0);
    // Slowed 30x over a short cut window: every single frame of a 30 fps clip gets a full second of playback (no sound).
    const frameByFrame = await watchClip(source, { start: 2, end: 2.2 }, { origin: 2, clock: "source", slow: 30, tempDir: dir });
    await writeFile(clip, frameByFrame.mp4);
    const slow30 = await probeMedia(clip);
    expect(slow30.hasAudio).toBe(false);
    expect(slow30.duration).toBeCloseTo(6, 0);
    // The picture drawn from a smaller copy whose clock starts later, the sound from the file itself.
    const small = join(dir, "copy.mp4");
    await runCapture(resolveFfmpeg(), ["-v", "error", "-ss", "1", "-i", source, "-an", "-vf", "scale=-2:360", "-c:v", "libx264", "-pix_fmt", "yuv420p", small]);
    const fromCopy = await watchClip(source, { start: 2, end: 5 }, { origin: 2, clock: "source", picture: { file: small, start: 1 }, tempDir: dir });
    await writeFile(clip, fromCopy.mp4);
    const copied = await probeMedia(clip);
    expect(copied).toMatchObject({ width: 640, height: 360, hasAudio: true });
    expect(copied.duration).toBeCloseTo(3, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("rejects an oversized clip without retaining the temporary file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-watch-size-"));
  try {
    const source = join(dir, "camera.mp4");
    await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "color=s=64x64:r=5:d=1", "-c:v", "libx264", source]);
    const options = { tempDir: dir, origin: 0, clock: "source" as const, audio: false as const, maxBytes: 1 };
    await expect(watchClip(source, { start: 0, end: 1 }, options)).rejects.toThrow(/too large/);
    expect(await readdir(dir)).toEqual(["camera.mp4"]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
