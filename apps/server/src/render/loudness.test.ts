import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { resolveFfmpeg } from "@scarlet/render";
import type { Ctx } from "../context.js";
import { ffmpeg } from "./ffmpeg.js";
import { computeSoundLevels, measuredLoudness, measuredSoundLevels, parseEbur128, programLoudness } from "./loudness.js";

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

describe("a long recording", () => {
  /** One pass that reads loudness and true peak together: the figures every measurement has to match. */
  const wholePass = (file: string, input: string[] = []) => parseEbur128(spawnSync(resolveFfmpeg(),
    ["-hide_banner", "-nostats", "-nostdin", ...input, "-i", file, "-vn", "-map", "0:a:0", "-af", "ebur128=peak=true:framelog=verbose", "-f", "null", "-"],
    { encoding: "utf8" }).stderr);
  const make = async (name: string, sound: string, ...output: string[]) => {
    const file = join(directory, name);
    await ffmpeg(["-f", "lavfi", "-i", `aevalsrc='${sound.replace(":", "':")}`, ...output, "-y", file]);
    return file;
  };
  /** Stands in for FFmpeg and writes down the arguments of each run. */
  const recorded = async (name: string, work: () => Promise<unknown>) => {
    const recorder = join(directory, name);
    writeFileSync(recorder, `#!/bin/sh\necho "$*" >> "$0.log"\nexec "${resolveFfmpeg()}" "$@"\n`, { mode: 0o755 });
    writeFileSync(`${recorder}.log`, "");
    vi.stubEnv("SCARLET_FFMPEG", recorder);
    try { await work(); } finally { vi.unstubAllEnvs(); }
    return readFileSync(`${recorder}.log`, "utf8").trim().split("\n").map(run => run.includes("peak=true") ? "whole" : "split");
  };
  const wave = "0.3*sin(2*PI*997*t)*(0.6+0.4*sin(t/3))";
  // The loudest moment is on the right alone, between two samples.
  const click = "if(between(t,41,41.01),0.9*sin(2*PI*11000*t+0.7),0.2*sin(2*PI*300*t))";

  it.each([
    ["stereo at 48 kHz", "long-48.wav", `${wave}|${click}:d=64:s=48000`, ["-c:a", "pcm_s16le"]],
    ["stereo at 44.1 kHz, compressed", "long-44.m4a", `${wave}|${click}:d=64:s=44100`, ["-c:a", "aac"]],
    ["mono at 96 kHz", "long-96.wav", `${click}:d=64:s=96000`, ["-c:a", "pcm_s24le"]],
    ["six channels", "long-51.wav", `${wave}|${wave}|0|${click}|0|0:c=5.1:d=64:s=48000`, ["-c:a", "pcm_s16le"]],
    ["clipped", "long-clipped.wav", `3*${wave}|${wave}:d=64:s=48000`, ["-c:a", "pcm_s16le"]],
    ["silent", "long-silent.wav", "0|0:d=64:s=48000", ["-c:a", "pcm_s16le"]],
    ["loudest as it ends", "long-end.wav", `0.1*sin(2*PI*300*t)|if(gt(t,63.9999),0.9,0.1*sin(2*PI*300*t)):d=64:s=48000`, ["-c:a", "pcm_s16le"]],
  ])("reads the same three figures as one whole pass: %s", async (_, name, sound, output) => {
    const file = await make(name, sound, ...output);
    expect(await measuredLoudness(ctx, file, [name])).toEqual(wholePass(file));
    expect(await measuredLoudness(ctx, file, [name], { from: 1.2345, to: 62.5 }))
      .toEqual(wholePass(file, ["-ss", "1.2345", "-t", String(62.5 - 1.2345)]));
  });

  it("finds the same loudest moment in a final mix", async () => {
    const file = await make("long-mix.wav", `${wave}|${click}:d=64:s=48000`, "-c:a", "pcm_f32le");
    const mix = await programLoudness(file, 10, 74, new AbortController().signal);
    expect(mix).toMatchObject({ ...wholePass(file), silent: false });
    expect(mix.loudest!.end - mix.loudest!.start).toBeCloseTo(0.4, 5);
  });

  it.skipIf(process.platform === "win32")("runs FFmpeg once, and measures whole when the quick reading can't be sure", async () => {
    const steady = await make("runs.wav", `${wave}|${click}:d=64:s=48000`, "-c:a", "pcm_s16le");
    expect(await recorded("ffmpeg-steady", () => measuredLoudness(ctx, steady, ["runs"]))).toEqual(["split"]);
    expect(await recorded("ffmpeg-short", () => measuredLoudness(ctx, steady, ["runs"], { from: 5, to: 20 }))).toEqual(["whole"]);
    // The end of the sound, where the quick reading hears a little more than a whole pass does.
    const end = await make("runs-end.wav", "if(gt(t,63.9999),0.9,0.1*sin(2*PI*300*t)):d=64:s=48000", "-c:a", "pcm_s16le");
    expect(await recorded("ffmpeg-end", () => measuredLoudness(ctx, end, ["runs-end"]))).toEqual(["split", "whole"]);
    // The sound turns from mono to stereo partway.
    const mono = await make("runs-mono.aac", `${wave}:d=40:s=48000`, "-c:a", "aac"), stereo = await make("runs-stereo.aac", `${wave}|${click}:d=50:s=48000`, "-c:a", "aac");
    const changing = join(directory, "runs-changing.aac");
    writeFileSync(changing, Buffer.concat([readFileSync(mono), readFileSync(stereo)]));
    let levels: unknown;
    expect(await recorded("ffmpeg-changing", async () => { levels = await measuredLoudness(ctx, changing, ["runs-changing"]); })).toEqual(["split", "whole"]);
    expect(levels).toEqual(wholePass(changing));
  });

  it.skipIf(process.platform === "win32")("starts no second pass once it is stopped", async () => {
    const file = await make("stopped.wav", `${wave}|${click}:d=64:s=48000`, "-c:a", "pcm_s16le");
    const hung = join(directory, "ffmpeg-hung"), stop = new AbortController();
    writeFileSync(hung, `#!/bin/sh\necho run >> "$0.log"\nexec sleep 600\n`, { mode: 0o755 });
    vi.stubEnv("SCARLET_FFMPEG", hung);
    try {
      const measured = measuredLoudness(ctx, file, ["stopped"], { stop: stop.signal });
      measured.catch(() => undefined);
      await vi.waitFor(() => expect(readFileSync(`${hung}.log`, "utf8")).toBe("run\n"), { timeout: 20_000 });
      stop.abort(new Error("stopped"));
      await expect(measured).rejects.toThrow("stopped");
    } finally { vi.unstubAllEnvs(); }
    expect(readFileSync(`${hung}.log`, "utf8")).toBe("run\n");
  });
});
