import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it, vi } from "vitest";
import { resolveFfmpeg } from "@scarlet/render";
import type { Ctx } from "../context.js";
import { ffmpeg } from "./ffmpeg.js";
import { computeSoundLevels, measuredLoudness, measuredSoundLevels } from "./loudness.js";

const directory = mkdtempSync(join(tmpdir(), "scarlet-loudness-test-"));
afterAll(() => rmSync(directory, { recursive: true, force: true }));
const ctx = { track: <T>(p: Promise<T>) => p } as unknown as Ctx;

it("measures a file once for as long as it is the same file, and again once it changes", async () => {
  const file = join(directory, "tone.wav");
  await ffmpeg(["-f", "lavfi", "-i", "aevalsrc=0.1*sin(2*PI*440*t):d=1:s=48000", "-c:a", "pcm_s16le", "-y", file]);
  const first = await measuredLoudness(ctx, file, ["one"]);
  expect(first.truePeakDbtp).toBeCloseTo(-20, 0);
  rmSync(file);
  // Gone from disk, but the same file as measured: the figure kept answers.
  expect(await measuredLoudness(ctx, file, ["one"])).toEqual(first);
  // Another identity is another file, measured afresh, and there is nothing there now.
  await expect(measuredLoudness(ctx, file, ["two"])).rejects.toThrow(/ebur128/);
});

it("measures again when the kept figure on disk is empty or damaged", async () => {
  const file = join(directory, "kept.wav");
  const waveforms = join(directory, "waveforms");
  mkdirSync(waveforms, { recursive: true });
  await ffmpeg(["-f", "lavfi", "-i", "aevalsrc=0.1*sin(2*PI*440*t):d=1:s=48000", "-c:a", "pcm_s16le", "-y", file]);
  // A fresh context each time, so only the kept file on disk can answer.
  const fresh = () => ({ track: <T>(p: Promise<T>) => p, paths: { waveforms: () => waveforms } }) as unknown as Ctx;
  const first = await measuredLoudness(fresh(), file, ["kept"], { projectId: "p" });
  const [kept] = readdirSync(waveforms).filter(name => name.startsWith("loudness-") && name.endsWith(".json"));
  expect(kept).toBeDefined();
  for (const damaged of ["", "{\"integratedLufs\":", "null"]) {
    writeFileSync(join(waveforms, kept!), damaged);
    expect(await measuredLoudness(fresh(), file, ["kept"], { projectId: "p" })).toEqual(first);
  }
});

it.skipIf(process.platform === "win32")("measures with an FFmpeg installed while Scarlet is open", async () => {
  const file = join(directory, "installed.wav");
  await ffmpeg(["-f", "lavfi", "-i", "aevalsrc=0.1*sin(2*PI*440*t):d=1:s=48000", "-c:a", "pcm_s16le", "-y", file]);
  const installed = join(directory, "ffmpeg");
  writeFileSync(installed, `#!/bin/sh\necho used >> "$0.log"\nexec "${resolveFfmpeg()}" "$@"\n`, { mode: 0o755 });
  writeFileSync(`${installed}.log`, "");
  vi.stubEnv("SCARLET_FFMPEG", installed);
  try {
    await measuredLoudness(ctx, file, ["installed"]);
    await measuredSoundLevels(ctx, file, ["installed"]);
  } finally {
    vi.unstubAllEnvs();
  }
  expect(readFileSync(`${installed}.log`, "utf8")).toBe("used\nused\n");
});

it("measures post-processing room floor, >2 kHz hiss floor, speech level and SNR, and distinguishes noisy from clean sound", async () => {
  expect(computeSoundLevels([])).toEqual({ roomToneDbfs: null, hissDbfs: null, speechDbfs: null, snrDb: null });
  expect(computeSoundLevels([[-95, -95], [-100, -100]])).toEqual({ roomToneDbfs: null, hissDbfs: null, speechDbfs: null, snrDb: null });

  // Alternating speech-like bursts (0.5..1.0 s, 1.5..2.0 s) over steady white noise: quiet raw vs heavy hiss vs clean.
  const noisy = join(directory, "noisy.wav");
  const clean = join(directory, "clean.wav");
  const silence = join(directory, "silence.wav");
  await ffmpeg(["-f", "lavfi", "-i", "anoisesrc=color=white:amplitude=0.008:r=48000:d=3:seed=1",
    "-f", "lavfi", "-i", "aevalsrc='0.35*(between(t,0.6,1.2)+between(t,1.8,2.4))*sin(2*PI*300*t)':s=48000:d=3",
    "-filter_complex", "amix=inputs=2:normalize=0", "-c:a", "pcm_s16le", "-ac", "1", "-y", noisy]);
  await ffmpeg(["-i", noisy, "-af", "highpass=f=80,afftdn=nr=20:nf=-38", "-c:a", "pcm_s16le", "-ac", "1", "-y", clean]);
  await ffmpeg(["-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono:d=1", "-c:a", "pcm_s16le", "-y", silence]);

  const before = await measuredSoundLevels(ctx, noisy, ["noisy"]);
  const after = await measuredSoundLevels(ctx, clean, ["clean"]);
  const silent = await measuredSoundLevels(ctx, silence, ["silence"]);

  expect(silent).toEqual({ roomToneDbfs: null, hissDbfs: null, speechDbfs: null, snrDb: null });
  expect(before.roomToneDbfs).toBeGreaterThan(-55);
  expect(before.hissDbfs).toBeGreaterThan(-58);
  expect(before.speechDbfs).toBeGreaterThan(-20);
  // Denoise pulls both broadband room tone and >2 kHz hiss way down while preserving speech.
  expect(after.roomToneDbfs!).toBeLessThan(before.roomToneDbfs! - 12);
  expect(after.hissDbfs!).toBeLessThan(before.hissDbfs! - 12);
  expect(after.snrDb!).toBeGreaterThan(before.snrDb! + 12);
  expect(Math.abs(after.speechDbfs! - before.speechDbfs!)).toBeLessThan(2);

  // Cached on disk beside loudness and re-measured when damaged.
  const waveforms = join(directory, "waveforms-levels");
  mkdirSync(waveforms, { recursive: true });
  const fresh = () => ({ track: <T>(p: Promise<T>) => p, paths: { waveforms: () => waveforms } }) as unknown as Ctx;
  const cached = await measuredSoundLevels(fresh(), clean, ["clean-disk"], { projectId: "p" });
  expect(cached).toEqual(after);
  const [kept] = readdirSync(waveforms).filter(name => name.startsWith("sound-levels-") && name.endsWith(".json"));
  expect(kept).toBeDefined();
  writeFileSync(join(waveforms, kept!), "{");
  expect(await measuredSoundLevels(fresh(), clean, ["clean-disk"], { projectId: "p" })).toEqual(after);
});
