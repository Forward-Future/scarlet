import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { TranscriptSegment } from "@scarlet/timeline";
import { SAMPLE_RATE } from "./ctcAlign.js";
import { filterDictationText, isSilenceHallucination, readDictation, trimSilenceBounds } from "./dictation.js";
import { openWav } from "./wordAlign.js";
import { editorFirst } from "../services/editorFirst.js";
import type { TranscriptionProvider } from "./index.js";

const seg = (text: string, start = 0, end = 1): TranscriptSegment => ({
  id: "seg_1",
  start,
  end,
  text,
  words: text.split(/\s+/).filter(Boolean).map((w, i, all) => ({
    text: w,
    start: start + (end - start) * (i / all.length),
    end: start + (end - start) * ((i + 1) / all.length),
  })),
});

/** Write a 16 kHz mono 16-bit PCM WAV from a sample generator `sample(i) => -1..1`. */
async function writeWav(path: string, seconds: number, sample: (i: number) => number) {
  const count = Math.round(seconds * SAMPLE_RATE);
  const data = Buffer.alloc(count * 2);
  for (let i = 0; i < count; i++) {
    const v = Math.max(-1, Math.min(1, sample(i)));
    data.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(v * 32767))), i * 2);
  }
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVEfmt ", 8, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(SAMPLE_RATE, 24);
  header.writeUInt32LE(SAMPLE_RATE * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(data.length, 40);
  await writeFile(path, Buffer.concat([header, data]));
}

/** Deterministic pseudo-noise for steady room hiss / fan noise. */
function roomNoise(amplitude: number) {
  let state = 0x12345678;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return ((state / 0xffffffff) * 2 - 1) * amplitude;
  };
}

/** Voice-like harmonic signal modulated at syllable rate (~4 Hz) so WebRTC VAD detects speech. */
function speechLike(amplitude = 0.25) {
  return (i: number) => {
    const t = i / SAMPLE_RATE;
    const envelope = t >= 0.2 && t <= 1.2 ? 0.5 + 0.5 * Math.sin(2 * Math.PI * 4 * t) : 0;
    const f0 = 150 + 25 * Math.sin(2 * Math.PI * 1.5 * t);
    const wave = 0.5 * Math.sin(2 * Math.PI * f0 * t)
      + 0.3 * Math.sin(2 * Math.PI * f0 * 2 * t)
      + 0.2 * Math.sin(2 * Math.PI * f0 * 3 * t);
    return wave * envelope * amplitude;
  };
}

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "scarlet-dictation-")); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

it("recognizes common Whisper silence hallucinations regardless of punctuation or casing", () => {
  expect(isSilenceHallucination("Thank you.")).toBe(true);
  expect(isSilenceHallucination("  thank you! ")).toBe(true);
  expect(isSilenceHallucination("Thanks for watching.")).toBe(true);
  expect(isSilenceHallucination("Subtitles by Amara.org")).toBe(true);
  expect(isSilenceHallucination("Trim the intro")).toBe(false);
  expect(isSilenceHallucination("Okay")).toBe(false);
});

it("drops Whisper hallucinations such as \"Thank you.\" when dictation audio is silent or quiet room tone", async () => {
  const silent = join(dir, "silent.wav");
  await writeWav(silent, 1.5, () => 0);
  expect(await filterDictationText({ audioPath: silent, wavPath: silent, segments: [seg("Thank you.", 0, 1.5)], tmpDir: dir })).toBe("");
  expect(await filterDictationText({ audioPath: silent, wavPath: silent, segments: [{ id: "s1", start: 0, end: 1.5, text: "Thank you.", words: [] }], tmpDir: dir })).toBe("");

  // Quiet room tone (~-50 dBFS) with no speech should also stay empty.
  const quiet = join(dir, "quiet.wav");
  await writeWav(quiet, 1.5, roomNoise(0.005));
  expect(await filterDictationText({ audioPath: quiet, wavPath: quiet, segments: [seg("Thank you.", 0, 1.5)], tmpDir: dir })).toBe("");

  // Louder steady background hiss (~-35 dBFS) with no voice activity still drops a Whisper silence hallucination.
  const hiss = join(dir, "hiss.wav");
  await writeWav(hiss, 1.5, roomNoise(0.03));
  expect(await filterDictationText({ audioPath: hiss, wavPath: hiss, segments: [seg("Thank you.", 0, 1.5)], tmpDir: dir })).toBe("");
});

it("keeps genuinely spoken words, including \"Thank you\" when voice is actually present", async () => {
  const spoken = join(dir, "spoken.wav");
  await writeWav(spoken, 1.5, speechLike(0.25));
  expect(await filterDictationText({ audioPath: spoken, wavPath: spoken, segments: [seg("Trim the intro.", 0.2, 1.2)], tmpDir: dir })).toBe("Trim the intro.");
  expect(await filterDictationText({ audioPath: spoken, wavPath: spoken, segments: [seg("Thank you.", 0.2, 1.2)], tmpDir: dir })).toBe("Thank you.");
});

it("reads a dictation as the one thing the editor waits on, and logs how long each step took without its words", async () => {
  const spoken = join(dir, "spoken.wav");
  await writeWav(spoken, 1.5, speechLike(0.25));
  const lines: string[] = [];
  const ctx = { paths: { tmp: dir }, log: (line: string) => lines.push(line) };
  let waitedOn = false;
  let sawDictation = false;
  const whisper = (timing?: { decodeMs: number; recognizeMs: number; build?: "GPU" | "CPU" }, text = "Trim the intro."): TranscriptionProvider => ({
    name: "whispercpp",
    async transcribe(input) {
      // Background work yields for as long as the words are read.
      waitedOn = editorFirst.waiting();
      sawDictation = input.dictation === true;
      return { segments: text ? [seg(text, 0.2, 1.2)] : [], timing };
    },
  });
  expect(await readDictation(ctx, whisper({ decodeMs: 310.4, recognizeMs: 1870.2, build: "GPU" }), { audioPath: spoken, wavPath: spoken })).toBe("Trim the intro.");
  expect(waitedOn).toBe(true);
  expect(sawDictation).toBe(true);
  expect(editorFirst.waiting()).toBe(false);
  expect(lines).toEqual([expect.stringMatching(
    /^\[transcribe\] dictation outcome=read provider=whispercpp seconds=1\.5 chars=15 ms=\d+ decode_ms=310 whisper_ms=1870 whisper_build=GPU check_ms=\d+ (cpu_busy=\d+ )?free_gb=\d+\.\d background=\d+$/)]);
  expect(lines.join("\n")).not.toContain("Trim");

  // A time said in words comes back as a clock the message box reads as a time.
  lines.length = 0;
  expect(await readDictation(ctx, whisper(undefined, "At five twelve, cut the pause."), { audioPath: spoken, wavPath: spoken })).toBe("At 5:12, cut the pause.");

  // A provider that times nothing itself, and a recording with no words.
  lines.length = 0;
  expect(await readDictation(ctx, whisper(undefined, ""), { audioPath: spoken, wavPath: spoken })).toBe("");
  expect(lines).toEqual([expect.stringMatching(/^\[transcribe\] dictation outcome=empty provider=whispercpp seconds=1\.5 chars=0 ms=\d+ read_ms=\d+ check_ms=\d+ /)]);

  // One that couldn't be read still lets background work go on, and leaves its line.
  lines.length = 0;
  const broken: TranscriptionProvider = { name: "whispercpp", async transcribe() { throw new Error("whisper-cli exited with code 3"); } };
  await expect(readDictation(ctx, broken, { audioPath: spoken, wavPath: spoken })).rejects.toThrow("code 3");
  expect(editorFirst.waiting()).toBe(false);
  expect(lines).toEqual([expect.stringMatching(/^\[transcribe\] dictation outcome=failed provider=whispercpp seconds=1\.5 chars=0 ms=\d+ (cpu_busy=\d+ )?free_gb/)]);
});

it("short-circuits silent or quiet-room-tone WAV dictations before invoking the transcription provider", async () => {
  const silent = join(dir, "silent.wav");
  await writeWav(silent, 1.2, () => 0);
  const quiet = join(dir, "quiet.wav");
  await writeWav(quiet, 1.2, roomNoise(0.005));

  const transcribe = vi.fn(async () => ({ segments: [seg("Thank you.", 0, 1.2)] }));
  const provider: TranscriptionProvider = { name: "whispercpp", transcribe };
  const ctx = { paths: { tmp: dir }, log: () => {} };

  expect(await readDictation(ctx, provider, { audioPath: silent, wavPath: join(dir, "s.wav") })).toBe("");
  expect(await readDictation(ctx, provider, { audioPath: quiet, wavPath: join(dir, "q.wav") })).toBe("");
  expect(transcribe).not.toHaveBeenCalled();
});

it("trims long leading and trailing silence before invoking Whisper while keeping natural padding", async () => {
  // 4 seconds total: 1.5 s silence, 1.0 s speech (1.5..2.5 s), 1.5 s silence -> trims ~2.5 s of dead air.
  const padded = join(dir, "padded.wav");
  await writeWav(padded, 4.0, i => {
    const t = i / SAMPLE_RATE;
    if (t < 1.5 || t > 2.5) return 0;
    const env = 0.5 + 0.5 * Math.sin(2 * Math.PI * 4 * t);
    return Math.sin(2 * Math.PI * 180 * t) * env * 0.25;
  });

  let seenDuration = 0;
  const provider: TranscriptionProvider = {
    name: "whispercpp",
    async transcribe(input) {
      const wav = await openWav(input.path);
      try { seenDuration = wav.samples / SAMPLE_RATE; } finally { await wav.close(); }
      return { segments: [seg("Cut that pause.", 0.2, 1.1)] };
    },
  };
  const ctx = { paths: { tmp: dir }, log: () => {} };
  expect(await readDictation(ctx, provider, { audioPath: padded, wavPath: join(dir, "out.wav") })).toBe("Cut that pause.");
  // 1.0 s speech + 0.25 s pad on each end ≈ 1.5 s (far shorter than the 4.0 s original).
  expect(seenDuration).toBeGreaterThan(1.3);
  expect(seenDuration).toBeLessThan(1.9);
  // Already tight clips skip unnecessary trimming.
  expect(trimSilenceBounds({ from: 0, to: 1.2, rms: new Array(60).fill(0.2) }, -14)).toBeUndefined();
});

it.each(["silence", "new words", "new policy", "cancel", "failed preview"])("only reuses an identical complete reading after %s", async change => {
  const ctx = { paths: { tmp: dir }, log: vi.fn() };
  const policy = new AbortController();
  const transcribe = vi.fn<TranscriptionProvider["transcribe"]>().mockResolvedValue({ segments: [seg("Trim the intro.")] });
  if (change === "failed preview") transcribe.mockRejectedValueOnce(new Error("Interrupted"));
  const provider: TranscriptionProvider = { name: "whispercpp", transcribe };
  const audioPath = join(dir, "spoken.wav");
  const recording = { audioPath, wavPath: audioPath, localPolicy: policy.signal };
  const speech = speechLike();
  await writeWav(audioPath, 2.4, speech);
  const preview = readDictation(ctx, provider, { ...recording, preview: true });
  if (change === "failed preview") await expect(preview).rejects.toThrow("Interrupted");
  else await expect(preview).resolves.toBe("Trim the intro.");
  expect(transcribe).toHaveBeenCalledWith(expect.objectContaining({ dictation: true, preview: true }));
  expect(ctx.log).not.toHaveBeenCalled();
  await writeWav(audioPath, 3.6, i => speech(i) + (change === "new words" ? speech(i - 2 * SAMPLE_RATE) : 0));
  if (change === "new policy") recording.localPolicy = new AbortController().signal;
  if (change === "cancel") {
    policy.abort();
    await expect(readDictation(ctx, provider, recording)).rejects.toThrow();
    expect(transcribe).toHaveBeenCalledOnce();
    return;
  }
  transcribe.mockResolvedValue({ segments: [seg("Keep the intro.")] });
  expect(await readDictation(ctx, provider, recording)).toBe(change === "silence" ? "Trim the intro." : "Keep the intro.");
  expect(transcribe).toHaveBeenCalledTimes(change === "silence" ? 1 : 2);
});

it("rejects punctuation or a timestamp prompt echoed over a single click", async () => {
  const audioPath = join(dir, "click.wav");
  await writeWav(audioPath, 1, i => i === 8000 ? 1 : 0);
  for (const text of [".", "2:05, cut the pause."]) {
    expect(await filterDictationText({ audioPath, wavPath: audioPath, tmpDir: dir, segments: [seg(text)] })).toBe("");
  }
});
