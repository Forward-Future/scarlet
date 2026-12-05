import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { bestShift, correlationAt, curvePeak, detrendSignal, hasUsableSpeech, lipSyncCurve, lipSyncStretch, resolveFfmpeg, runCapture } from "./index.js";

/** Syllables: on and off in runs of 3 to 12 frames, the same every time. */
function talking(frames: number) {
  let seed = 7;
  const next = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
  const on: boolean[] = [];
  while (on.length < frames) {
    const run = 3 + Math.floor(next() * 10), speaking = next() > 0.4;
    for (let i = 0; i < run && on.length < frames; i++) on.push(speaking);
  }
  return on;
}

describe("bestShift", () => {
  it("finds the frames the sound comes first by, and says so as a positive lead", () => {
    const fps = 30, on = talking(900), lead = 12;
    const motion = on.map(v => v ? 1 : 0);
    // The sound of frame i is heard `lead` frames before the picture shows it.
    const loudness = on.map((_, i) => on[i + lead] ? 1 : 0);
    const reading = bestShift(motion, loudness, fps, 45);
    expect(reading.soundLeads).toBeCloseTo(lead / fps, 2);
    expect(reading.match).toBeGreaterThan(0.9);
    expect(reading.matchInSync).toBeLessThan(0.5);
  });

  it("reads sound heard after the picture as a negative lead, and sound in time as none", () => {
    const fps = 30, on = talking(900);
    const motion = on.map(v => v ? 1 : 0);
    expect(bestShift(motion, on.map((_, i) => on[i - 6] ? 1 : 0), fps, 45).soundLeads).toBeCloseTo(-6 / fps, 2);
    const inTime = bestShift(motion, motion, fps, 45);
    expect(inTime.soundLeads).toBe(0);
    expect(inTime.match).toBe(inTime.matchInSync);
  });

  it("correlates only the frames both have", () => {
    expect(correlationAt([1, 2, 3, 4], [1, 2, 3, 4], 0)).toBeCloseTo(1);
    expect(correlationAt([1, 2, 3, 4], [9, 1, 2, 3], 1)).toBeCloseTo(1);
    expect(correlationAt([1, 2], [1, 2], 5)).toBe(0);
  });

  it("recovers a 4-frame (~140 ms) lead sharply even under slow multi-second speech/pause envelopes", () => {
    const fps = 30, frames = 900, lead = 4; // 133 ms
    const on = talking(frames + fps);
    // Slow multi-second drift + syllable bursts: raw correlation produces a wide mound, detrended lipSyncCurve stays sharp.
    const slow = (i: number) => Math.sin(i / 45) > -0.2 ? 1 : 0;
    const aperture = Float32Array.from({ length: frames }, (_, i) => slow(i) * (on[i] ? 8 : 2) + 4 * slow(i));
    const motion = Float32Array.from({ length: frames }, (_, i) => slow(i) * (on[i] ? 3 : 0.4));
    const loudness = Float32Array.from({ length: frames }, (_, i) => Math.log(1e-4 + (slow(i + lead) ? (on[i + lead] ? 0.25 : 0.02) : 0.0005)));
    const curve = lipSyncCurve(motion, aperture, loudness, fps, 45);
    const reading = curvePeak(curve, fps, frames);
    expect(reading.soundLeads).toBeCloseTo(lead / fps, 2);
    expect(reading.match).toBeGreaterThan(0.7);
    expect(reading.match - reading.matchInSync).toBeGreaterThan(0.5);
    expect(detrendSignal([5, 5, 5, 5, 5], 3)).toEqual(new Float32Array(5));
    expect(hasUsableSpeech(loudness)).toBe(true);
    // Compressed speech or speech over a music bed (~4.5 dB spread, well above -54 dBFS) still counts as usable speech.
    const overMusic = Float32Array.from({ length: 60 }, (_, i) => i % 2 ? -2.2 : -2.7);
    expect(hasUsableSpeech(overMusic)).toBe(true);
    // Pure dead air with tiny room rustles (below -54 dBFS) or flat hum does not.
    const quietRustle = Float32Array.from({ length: 60 }, (_, i) => i % 2 ? -6.5 : -7.5);
    expect(hasUsableSpeech(quietRustle)).toBe(false);
    expect(hasUsableSpeech(new Float32Array(60).fill(-3))).toBe(false);
  });
});

it("measures a recording whose sound runs ahead of a moving mouth", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-lip-sync-"));
  try {
    const fps = 30, seconds = 12, frames = fps * seconds, rate = 48000, lead = 0.4;
    const on = talking(frames + fps);
    // The mouth: a square that flickers while speaking, on a still grey frame.
    const W = 128, H = 72, picture = Buffer.alloc(W * H * frames, 90);
    for (let f = 0; f < frames; f++) {
      if (!on[f]) continue;
      const shade = f % 2 ? 230 : 20;
      for (let y = 40; y < 60; y++) picture.fill(shade, f * W * H + y * W + 54, f * W * H + y * W + 74);
    }
    // The sound: a tone while speaking, heard `lead` seconds before the mouth moves.
    const sound = Buffer.alloc(2 * rate * seconds);
    for (let s = 0; s < rate * seconds; s++) {
      const f = Math.floor((s / rate + lead) * fps);
      sound.writeInt16LE(on[f] ? Math.round(12000 * Math.sin(2 * Math.PI * 220 * s / rate)) : 0, 2 * s);
    }
    const ffmpeg = resolveFfmpeg(), raw = join(dir, "mouth.gray"), file = join(dir, "talking.mp4");
    await writeFile(raw, picture);
    await runCapture(ffmpeg, ["-v", "error", "-f", "rawvideo", "-pix_fmt", "gray", "-s", `${W}x${H}`, "-r", String(fps), "-i", raw,
      "-f", "s16le", "-ar", String(rate), "-ac", "1", "-i", "pipe:0", "-map", "0:v", "-map", "1:a",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-threads", "1", "-c:a", "aac", file], { stdin: sound });
    const reading = await lipSyncStretch(file, { start: 1, end: 11 }, { box: [0.3, 0.4, 0.7, 0.95], width: W, height: H, fps, maxShift: 1.5 });
    expect(reading.soundLeads).toBeGreaterThan(lead - 1.5 / fps);
    expect(reading.soundLeads).toBeLessThan(lead + 1.5 / fps);
    expect(reading.match).toBeGreaterThan(reading.matchInSync + 0.3);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
