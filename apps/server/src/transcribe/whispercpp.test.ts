import { existsSync } from "node:fs";
import fs, { copyFile, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import timers from "node:timers/promises";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import * as ffmpeg from "../render/ffmpeg.js";
import { FfmpegError } from "../render/ffmpeg.js";
import { crisperWorker, type CrisperRequest } from "./crisperWorker.js";
import * as recordingAudio from "../services/recordingAudio.js";
import { decodedRecording } from "../services/recordingAudio.js";
import { newId } from "@scarlet/timeline";
import { bundledWhisperOnGpu, helperCanRead, parseWhisperJson, WhisperCppProvider, whisperThreads } from "./whispercpp.js";
import { whisperWorker, type WhisperRequest } from "./whisperWorker.js";
import { seamWindows } from "./seams.js";
import type { TranscribeInput, TranscribeResult } from "./index.js";

afterEach(() => { vi.restoreAllMocks(); });

it("decodes long audio without text context and keeps context for a prompted window", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-whisper-"));
  try {
    const calls: string[][] = [];
    vi.spyOn(ffmpeg, "run").mockImplementation(async (_bin, args) => {
      calls.push(args);
      await writeFile(args[args.indexOf("-of") + 1] + ".json", JSON.stringify({ result: { language: "en" }, transcription: [] }));
      return Buffer.alloc(0);
    });
    const whisper = new WhisperCppProvider({ binary: "whisper-cli", model: "model.bin" });
    await whisper.transcribeWav("a.wav", dir);
    await whisper.transcribeWav("a.wav", dir, undefined, "en", "Um, uh.");
    expect(calls[0]).toEqual(expect.arrayContaining(["-mc", "0"]));
    expect(calls[1]).not.toContain("-mc");
    expect(calls[1]).toEqual(expect.arrayContaining(["--prompt", "Um, uh."]));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it.each([
  ["{", "invalid JSON"],
  ['{"text":"words without timing"}', "transcription"],
  ['{"transcription":[{"text":"hello","offsets":{"from":0,"to":"soon"}}]}', "transcription.0.offsets.to"],
])("reports malformed local adapter output and removes the temporary result", async (output, reason) => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-adapter-"));
  try {
    vi.spyOn(ffmpeg, "run").mockImplementation(async (_bin, args) => {
      await writeFile(args[args.indexOf("-of") + 1] + ".json", output);
      return Buffer.alloc(0);
    });
    const provider = new WhisperCppProvider({ binary: "my-adapter", model: "my-model" });
    await expect(provider.transcribeWav("sample.wav", dir)).rejects.toThrow(reason);
    expect(await readdir(dir)).toEqual([]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it.each([
  [" Parakeet TDT 0.6B v3 ", "Parakeet TDT 0.6B v3"],
  ["nvidia/parakeet-tdt-0.6b-v3", "nvidia/parakeet-tdt-0.6b-v3"],
  ["/private/weights/model.bin", "model.bin"],
  ["../weights/model.bin", "model.bin"],
  ["C:\\weights\\custom.gguf", "custom.gguf"],
  ["https://weights.example/model?token=private", undefined],
  [{ version: 1 }, undefined],
])("reads an optional model label without exposing a path or disrupting older adapters", async (reported, expected) => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-adapter-"));
  try {
    vi.spyOn(ffmpeg, "run").mockImplementation(async (_bin, args) => {
      const output = { result: { model: reported }, transcription: [] };
      await writeFile(args[args.indexOf("-of") + 1] + ".json", JSON.stringify(output));
      return Buffer.alloc(0);
    });
    const provider = new WhisperCppProvider({ binary: "my-adapter" });
    const result = await provider.transcribeWav("sample.wav", dir);
    expect(result.modelLabel).toBe(expected);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("uses up to 8 threads on large machines and keeps whisper-cli's 4 elsewhere", () => {
  expect(whisperThreads(24)).toBe(8);
  expect(whisperThreads(16)).toBe(8);
  expect(whisperThreads(10)).toBe(4);
  expect(whisperThreads(2)).toBe(2);
});

it("reports whisper-cli's progress lines for a full recording", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-whisper-"));
  try {
    const calls: string[][] = [];
    vi.spyOn(ffmpeg, "run").mockImplementation(async (_bin, args, opts) => {
      calls.push(args);
      for (const line of ["whisper_init_from_file: loading model", "whisper_print_progress_callback: progress =   5%", "whisper_print_progress_callback: progress = 100%"]) {
        opts?.onStderrLine?.(line);
      }
      await writeFile(args[args.indexOf("-of") + 1] + ".json", JSON.stringify({ result: { language: "en" }, transcription: [] }));
      return Buffer.alloc(0);
    });
    const whisper = new WhisperCppProvider({ binary: "whisper-cli", model: "model.bin" });
    const progress: number[] = [];
    await whisper.transcribeWav("a.wav", dir, undefined, "en", undefined, f => progress.push(f));
    await whisper.transcribeWav("a.wav", dir, undefined, "en", "Um, uh.");
    expect(progress).toEqual([0.05, 1]);
    expect(calls[0]).toEqual(expect.arrayContaining(["-pp", "-t", String(whisperThreads())]));
    expect(calls[1]).not.toContain("-pp");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("reads with the CrisperWhisper worker and logs its device, fallback, quiet and memory-wait notes, even for a window without progress", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-crisper-log-"));
  try {
    const requests: CrisperRequest[] = [];
    vi.spyOn(crisperWorker, "transcribe").mockImplementation(async request => {
      requests.push(request);
      for (const line of [
        "crisperwhisper waiting for memory (slots=1/2, headroom=16.0 GiB, needed=20.0 GiB)",
        "crisperwhisper memory slot claimed after 4.2 s",
        "local transcription waiting for memory",
        "crisperwhisper device = mps",
        "GPU recognition failed: model detail",
        "crisperwhisper fallback = mps",
        "crisperwhisper device = cpu",
        "crisperwhisper quiet = 412.5 s of 600.0 s not read",
        "other decoder output",
      ]) {
        request.onStderrLine?.(line);
      }
      await writeFile(request.out + ".json", JSON.stringify({ result: { language: "en" }, transcription: [] }));
    });
    const run = vi.spyOn(ffmpeg, "run");
    const log = vi.fn();
    const provider = new WhisperCppProvider({ binary: "python", model: "model.safetensors", crisperScript: "crisper_cli.py", log });
    await provider.transcribeWav("sample.wav", dir, undefined, "en", "Um, uh.");
    expect(log.mock.calls.flat()).toEqual([
      "[transcribe] crisperwhisper waiting for memory (slots=1/2, headroom=16.0 GiB, needed=20.0 GiB)",
      "[transcribe] crisperwhisper memory slot claimed after 4.2 s",
      "[transcribe] local transcription waiting for memory",
      "[transcribe] crisperwhisper device = mps",
      "[transcribe] crisperwhisper fallback = mps",
      "[transcribe] crisperwhisper device = cpu",
      "[transcribe] crisperwhisper quiet = 412.5 s of 600.0 s not read",
    ]);
    expect(requests).toMatchObject([{ binary: "python", args: ["-I", "-B", "-X", "utf8", "crisper_cli.py", "--serve", "-m", "model.safetensors", "-t", String(whisperThreads())],
      wav: "sample.wav", language: "en", progress: false }]);
    expect(run).not.toHaveBeenCalled();
    expect(await readdir(dir)).toEqual([]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("says while the CrisperWhisper worker waits for memory, for a whole recording and for a stretch of one", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-crisper-hold-"));
  try {
    const waiting = "crisperwhisper waiting for memory (slots=2/2, headroom=16.0 GiB, needed=20.0 GiB)", claimed = "crisperwhisper memory slot claimed after 4.2 s";
    let lines: string[] = [];
    const seen: unknown[] = [];
    const worker = vi.spyOn(crisperWorker, "transcribe").mockImplementation(async request => {
      for (const line of lines) { seen.push(line); request.onStderrLine?.(line); }
      await writeFile(request.out + ".json", JSON.stringify({ result: { language: "en" }, transcription: [] }));
    });
    vi.spyOn(ffmpeg, "extractWav").mockImplementation(async (_file, path) => writeFile(path, clockWav(2)));
    const provider = new WhisperCppProvider({ binary: "python", model: "model.safetensors", crisperScript: "crisper_cli.py" });
    const onHold = (blockedBy?: string) => { seen.push([blockedBy]); };
    const whole = () => provider.transcribe({ path: "talk.mov", tmpDir: dir, checkpoint: { through: 0, result: { segments: [] }, save() {} }, onHold });
    const stretch = () => provider.transcribe({ path: "window.wav", tmpDir: dir, dialogueWindow: {}, onHold });
    const read = async (reading: () => Promise<unknown>, ...said: string[]) => {
      seen.length = 0;
      lines = said;
      await reading();
      return [...seen];
    };
    for (const reading of [whole, stretch]) {
      expect(await read(reading, waiting, claimed, "progress = 40%")).toEqual([waiting, ["memory"], claimed, [undefined], "progress = 40%"]);
      expect(await read(reading, "crisperwhisper device = mps", "progress = 40%")).toEqual(["crisperwhisper device = mps", "progress = 40%"]);
      // The first adapters didn't say when they had the memory. The next thing they say ends the wait, or the reading's end does.
      expect(await read(reading, "local transcription waiting for memory", "a library's warning", "crisperwhisper device = mps"))
        .toEqual(["local transcription waiting for memory", ["memory"], "a library's warning", "crisperwhisper device = mps", [undefined]]);
      expect(await read(reading, waiting)).toEqual([waiting, ["memory"], [undefined]]);
    }
    worker.mockImplementation(async request => { request.onStderrLine?.(waiting); throw new Error("stopped"); });
    seen.length = 0;
    await expect(stretch()).rejects.toThrow("stopped");
    expect(seen).toEqual([["memory"], [undefined]]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("runs a standalone CrisperWhisper adapter that can't serve requests once per window, as before", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-crisper-old-"));
  try {
    const serve = vi.spyOn(crisperWorker, "transcribe").mockRejectedValue(new FfmpegError("python exited with code 2", [],
      "usage: crisper_cli.py [-h] -m MODEL_SAFETENSORS -f WAV -of OUTPUT_PREFIX -ojf\ncrisper_cli.py: error: the following arguments are required: -f, -of, -ojf\n"));
    const calls: string[][] = [];
    vi.spyOn(ffmpeg, "run").mockImplementation(async (_bin, args) => {
      calls.push(args);
      await writeFile(args[args.indexOf("-of") + 1] + ".json", JSON.stringify({ result: { language: "en" }, transcription: [] }));
      return Buffer.alloc(0);
    });
    const provider = new WhisperCppProvider({ binary: "python", model: "model.safetensors", crisperScript: "old_cli.py" });
    await provider.transcribeWav("a.wav", dir);
    await provider.transcribeWav("b.wav", dir);
    expect(serve).toHaveBeenCalledTimes(1);
    expect(calls.map(args => args.slice(0, 7))).toEqual([["-I", "-B", "old_cli.py", "-m", "model.safetensors", "-f", "a.wav"],
      ["-I", "-B", "old_cli.py", "-m", "model.safetensors", "-f", "b.wav"]]);
    // Any other failure is the reading's own, and is reported.
    serve.mockRejectedValue(new FfmpegError("python failed: out of memory", [], "RuntimeError: out of memory"));
    const other = new WhisperCppProvider({ binary: "python", model: "model.safetensors", crisperScript: "crisper_cli.py" });
    await expect(other.transcribeWav("a.wav", dir)).rejects.toThrow("out of memory");
    expect(calls).toHaveLength(2);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("transcribes with the GPU build first, and on the CPU build once it has finished a run the GPU one failed", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-whisper-"));
  try {
    const binaries: string[] = [];
    vi.spyOn(ffmpeg, "run").mockImplementation(async (bin, args, opts) => {
      opts?.signal?.throwIfAborted();
      binaries.push(bin);
      if (bin === "gpu/whisper-cli.exe" && binaries.length > 1) throw new Error("ggml_vulkan: device lost");
      await writeFile(args[args.indexOf("-of") + 1] + ".json", JSON.stringify({ result: { language: "en" }, transcription: [] }));
      return Buffer.alloc(0);
    });
    const logs: string[] = [];
    const whisper = new WhisperCppProvider({ binary: "whisper-cli", gpuBinary: "gpu/whisper-cli.exe", model: "model.bin", log: m => logs.push(m) });
    await whisper.transcribeWav("a.wav", dir);
    await whisper.transcribeWav("a.wav", dir);
    await whisper.transcribeWav("a.wav", dir);
    expect(binaries).toEqual(["gpu/whisper-cli.exe", "gpu/whisper-cli.exe", "whisper-cli", "whisper-cli"]);
    // The failure is logged when it happens, and the switch once the CPU build has finished the run.
    expect(logs).toEqual([expect.stringContaining("device lost"), expect.stringContaining("until Scarlet restarts")]);
    // A cancelled run is not a GPU failure: nothing is logged against the GPU build, and the next run starts on it.
    const cancelled = new AbortController();
    cancelled.abort(new Error("stopped"));
    const said: string[] = [];
    const other = new WhisperCppProvider({ binary: "whisper-cli", gpuBinary: "gpu2/whisper-cli.exe", model: "model.bin", log: m => said.push(m) });
    await expect(other.transcribeWav("a.wav", dir, cancelled.signal)).rejects.toThrow("stopped");
    expect(said).toEqual([]);
    await other.transcribeWav("a.wav", dir);
    expect(binaries.at(-1)).toBe("gpu2/whisper-cli.exe");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("reads the editor's own words with the smaller model on the CPU build, and with the larger one on a GPU build or until the smaller is here", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-whisper-"));
  try {
    const runs: string[] = [];
    vi.spyOn(ffmpeg, "run").mockImplementation(async (bin, args) => {
      if (bin === "gpu9/whisper-cli.exe" && runs.length === 5) throw new Error("ggml_vulkan: device lost");
      runs.push(`${bin} ${args[args.indexOf("-m") + 1]}`);
      await writeFile(args[args.indexOf("-of") + 1] + ".json", JSON.stringify({ result: { language: "en" }, transcription: [] }));
      return Buffer.alloc(0);
    });
    const said = (whisper: WhisperCppProvider, dictation = true) => whisper.transcribeWav("a.wav", dir, undefined, undefined, undefined, undefined, dictation);
    let here: string | undefined;
    const large = vi.fn(async () => "large.bin");
    const cpu = new WhisperCppProvider({ binary: "whisper-cli", model: large, dictationModel: async () => here });
    // Not on this computer yet: read as before.
    await said(cpu);
    here = "small.bin";
    await said(cpu);
    // The larger model isn't fetched for a dictation the smaller one reads.
    expect(large).toHaveBeenCalledTimes(1);
    // Footage is never read with it.
    await said(cpu, false);
    expect(runs).toEqual(["whisper-cli large.bin", "whisper-cli small.bin", "whisper-cli large.bin"]);

    // A GPU build reads the larger model fast enough. Once it has failed, the CPU build reads dictation with the smaller.
    const gpu = new WhisperCppProvider({ binary: "whisper-cli", gpuBinary: "gpu9/whisper-cli.exe", model: "large.bin", dictationModel: async () => here });
    await said(gpu);
    await said(gpu);
    await said(gpu);
    await said(gpu);
    expect(runs.slice(3)).toEqual(["gpu9/whisper-cli.exe large.bin", "gpu9/whisper-cli.exe large.bin", "whisper-cli large.bin", "whisper-cli small.bin"]);
    // Timing still records that the CPU build read the dictation after the GPU fallback.
    vi.spyOn(ffmpeg, "extractWav").mockImplementation(async (_from, to) => { await writeFile(to, Buffer.alloc(4000)); });
    const timed = await gpu.transcribe({ path: "a.wav", tmpDir: dir, dictation: true });
    expect(timed.timing?.build).toBe("CPU");
    expect(runs.at(-1)).toBe("whisper-cli small.bin");

    const onLargeDictation = vi.fn();
    const measured = new WhisperCppProvider({ binary: "whisper-cli", model: large, onLargeDictation });
    const input = { path: "a.wav", tmpDir: dir, dictation: true };
    await measured.transcribe({ ...input, preview: true });
    expect(onLargeDictation).not.toHaveBeenCalled();
    await measured.transcribe(input);
    expect(onLargeDictation).toHaveBeenCalledOnce();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("fetches the model before either build runs, so a failed download starts neither and leaves the GPU build in use", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-whisper-"));
  try {
    const binaries: string[] = [];
    vi.spyOn(ffmpeg, "run").mockImplementation(async (bin, args) => {
      binaries.push(bin);
      await writeFile(args[args.indexOf("-of") + 1] + ".json", JSON.stringify({ result: { language: "en" }, transcription: [] }));
      return Buffer.alloc(0);
    });
    let downloads = 0;
    const model = async () => {
      if (++downloads === 1) throw new Error("Could not download the local model ggml-base.bin: fetch failed. Retry transcription to try again.");
      return "model.bin";
    };
    const logs: string[] = [];
    const whisper = new WhisperCppProvider({ binary: "whisper-cli", gpuBinary: "gpu3/whisper-cli.exe", model, log: m => logs.push(m) });
    await expect(whisper.transcribeWav("a.wav", dir)).rejects.toThrow("Could not download the local model");
    // One download, no program started, and nothing held against the GPU build.
    expect(downloads).toBe(1);
    expect(binaries).toEqual([]);
    expect(logs).toEqual([]);
    await whisper.transcribeWav("a.wav", dir);
    expect(binaries).toEqual(["gpu3/whisper-cli.exe"]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("keeps the GPU build in use when the CPU build can't finish the transcription either", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-whisper-"));
  try {
    const binaries: string[] = [];
    // Audio whisper-cli can't read fails on both builds alike.
    const run = vi.spyOn(ffmpeg, "run").mockImplementation(async bin => {
      binaries.push(bin);
      throw new Error(`${bin} exited with code 11: error: failed to read audio file 'a.wav'`);
    });
    const logs: string[] = [];
    const whisper = new WhisperCppProvider({ binary: "whisper-cli", gpuBinary: "gpu4/whisper-cli.exe", model: "model.bin", log: m => logs.push(m) });
    // The CPU build's error is the one thrown, as it is without a GPU build.
    await expect(whisper.transcribeWav("a.wav", dir)).rejects.toThrow(/^whisper-cli exited with code 11/);
    expect(binaries).toEqual(["gpu4/whisper-cli.exe", "whisper-cli"]);
    // A run stopped while the CPU build has it proves nothing about the GPU either.
    const stop = new AbortController();
    run.mockImplementation(async (bin, _args, opts) => {
      binaries.push(bin);
      if (bin === "whisper-cli") stop.abort(new Error("stopped"));
      opts?.signal?.throwIfAborted();
      throw new Error("ggml_vulkan: device lost");
    });
    await expect(whisper.transcribeWav("a.wav", dir, stop.signal)).rejects.toThrow("stopped");
    expect(binaries.slice(2)).toEqual(["gpu4/whisper-cli.exe", "whisper-cli"]);
    run.mockImplementation(async (bin, args) => {
      binaries.push(bin);
      await writeFile(args[args.indexOf("-of") + 1] + ".json", JSON.stringify({ result: { language: "en" }, transcription: [] }));
      return Buffer.alloc(0);
    });
    await whisper.transcribeWav("a.wav", dir);
    expect(binaries.at(-1)).toBe("gpu4/whisper-cli.exe");
    // Each GPU failure is logged with its error, and nothing says the GPU build was given up.
    expect(logs).toEqual([expect.stringContaining("gpu4/whisper-cli.exe exited with code 11"), expect.stringContaining("device lost")]);
    expect(logs.join(" ")).not.toContain("until Scarlet restarts");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("joins whisper's tokens into words: pieces onto the word before, punctuation with it, markers left out", () => {
  const token = (text: string, from: number, to: number, p = 0.9) => ({ text, offsets: { from, to }, p });
  const [first, second] = parseWhisperJson({ transcription: [
    { offsets: { from: 0, to: 2000 }, text: " Trans-Siberian, okay?", tokens: [
      { text: "[_BEG_]", offsets: { from: 0, to: 0 } },
      token(" Trans", 100, 300, 0.8), token("-", 300, 320), token("S", 320, 400), token("iber", 400, 600), token("ian", 600, 900), token(",", 900, 910),
      // A token with no times, an empty one, and a timestamp marker are not words.
      { text: " lost" }, token("", 950, 960), token("<|endoftext|>", 960, 970), token("[_TT_48]", 970, 980),
      token(" okay", 1000, 1400, 0.5), token("?", 1400, 1410),
    ] },
    // A piece with nothing before it starts a word, a word that ends before it starts has no length, and a blank is dropped.
    { offsets: { from: 2000, to: 1500 }, text: " um ", tokens: [token("um", 2100, 2050, 0.3), token(" ", 2200, 2300), token(" so", 2300, 2500)] },
    { offsets: { from: 3000, to: 4000 }, text: "[BLANK_AUDIO]" },
  ] });
  expect(first).toMatchObject({ start: 0, end: 2, text: "Trans-Siberian, okay?" });
  expect(first!.words).toEqual([
    { text: "Trans-Siberian,", start: 0.1, end: 0.91, confidence: 0.8 },
    { text: "okay?", start: 1, end: 1.41, confidence: 0.5 },
  ]);
  expect(second).toMatchObject({ start: 2, end: 2, text: "um" });
  expect(second!.words).toEqual([{ text: "um", start: 2.1, end: 2.1, confidence: 0.3 }, { text: "so", start: 2.3, end: 2.5, confidence: 0.9 }]);
  expect(parseWhisperJson({ transcription: [{ offsets: { from: 3000, to: 4000 }, text: "[BLANK_AUDIO]" }] })).toMatchObject([{ start: 3, end: 4, text: "[BLANK_AUDIO]", words: [] }]);
  expect(parseWhisperJson({})).toEqual([]);
});

it("leaves out a last line that only writes the end of the line before again, after it was said", () => {
  const token = (text: string, from: number, to: number) => ({ text, offsets: { from, to }, p: 0.9 });
  const line = (from: number, to: number, ...words: Array<[string, number, number]>) =>
    ({ offsets: { from, to }, text: words.map(w => w[0]).join(""), tokens: words.map(w => token(...w)) });
  const said = line(116_900, 120_780, [" behind", 117_000, 117_500], [" it", 117_500, 117_600], [" at", 117_600, 117_700], [" $3.26.", 117_700, 120_700]);
  const copy = line(122_920, 123_380, [" $3.26.", 122_920, 123_380]);
  expect(parseWhisperJson({ transcription: [said, copy] }).map(s => s.text)).toEqual(["behind it at $3.26."]);
  // Said again before the window's end, or as more than a few words, it is speech.
  expect(parseWhisperJson({ transcription: [said, copy, line(124_000, 125_000, [" Next", 124_000, 124_500])] })).toHaveLength(3);
  const sentence = line(130_000, 132_000, [" it", 130_000, 130_100], [" at", 130_100, 130_200], [" $3.26", 130_200, 131_000], [" now", 131_000, 131_200], [" today.", 131_200, 132_000]);
  const again = line(133_000, 135_000, [" it", 133_000, 133_100], [" at", 133_100, 133_200], [" $3.26", 133_200, 134_000], [" now", 134_000, 134_200], [" today.", 134_200, 135_000]);
  expect(parseWhisperJson({ transcription: [sentence, again] })).toHaveLength(2);
  // A copy that starts before its line ends is Whisper's overlap, read on its own merits elsewhere.
  expect(parseWhisperJson({ transcription: [said, line(120_000, 121_000, [" $3.26.", 120_000, 121_000])] })).toHaveLength(2);
});

it("decodes a recording's audio for whisper, keeps the decode only where the caller asked, and reads a dialogue window as it is", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-whisper-"));
  try {
    const decoded: Array<[string, string]> = [];
    vi.spyOn(ffmpeg, "extractWav").mockImplementation(async (input, output) => { decoded.push([input, output]); await writeFile(output, "wav"); });
    const heard: string[] = [];
    vi.spyOn(ffmpeg, "run").mockImplementation(async (_bin, args) => {
      heard.push(args[args.indexOf("-f") + 1]!);
      await writeFile(args[args.indexOf("-of") + 1] + ".json", JSON.stringify({ result: { language: "en" },
        transcription: [{ offsets: { from: 0, to: 900 }, text: " Hi.", tokens: [{ text: " Hi", offsets: { from: 100, to: 400 }, p: 0.9 }, { text: ".", offsets: { from: 400, to: 410 }, p: 0.9 }] }] }));
      return Buffer.alloc(0);
    });
    const whisper = new WhisperCppProvider({ binary: "whisper-cli", model: "model.bin" });
    const result = await whisper.transcribe({ path: "talk.mov", tmpDir: dir });
    expect(result).toMatchObject({ language: "en", segments: [{ start: 0, end: 0.9, text: "Hi.", words: [{ text: "Hi.", start: 0.1, end: 0.41 }] }] });
    expect(decoded).toEqual([["talk.mov", heard[0]]]);
    // Its own decode and whisper's output are gone. One the caller asked for stays, for the aligner.
    expect(await readdir(dir)).toEqual([]);
    const kept = join(dir, "kept.wav");
    await whisper.transcribe({ path: "talk.mov", tmpDir: dir, keepWavAt: kept });
    expect(heard[1]).toBe(kept);
    expect(await readdir(dir)).toEqual(["kept.wav"]);
    await whisper.transcribe({ path: join(dir, "window.wav"), tmpDir: dir, dialogueWindow: {} });
    expect(heard[2]).toBe(join(dir, "window.wav"));
    expect(decoded).toHaveLength(2);
    // The decode is removed when whisper fails too.
    vi.spyOn(ffmpeg, "run").mockRejectedValue(new Error("whisper-cli exited with code 3"));
    await expect(whisper.transcribe({ path: "talk.mov", tmpDir: dir })).rejects.toThrow("exited with code 3");
    expect(await readdir(dir)).toEqual(["kept.wav"]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("gives the words of a recording, or what stopped it, though another program on Windows holds its files", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-whisper-"));
  vi.spyOn(ffmpeg, "extractWav").mockImplementation(async (_input, output) => { await writeFile(output, "wav"); });
  const run = vi.spyOn(ffmpeg, "run").mockImplementation(async (_bin, args) => {
    await writeFile(args[args.indexOf("-of") + 1] + ".json", JSON.stringify({ result: { language: "en" }, transcription: [] }));
    return Buffer.alloc(0);
  });
  const remove = vi.spyOn(fs, "rm").mockRejectedValue(Object.assign(new Error("EBUSY: resource busy or locked, unlink"), { code: "EBUSY" }));
  // The waits for it to let go.
  const wait = vi.spyOn(timers, "setTimeout").mockResolvedValue(undefined);
  syncBuiltinESMExports();
  try {
    const whisper = new WhisperCppProvider({ binary: "whisper-cli", model: "model.bin" });
    expect(await whisper.transcribe({ path: "talk.mov", tmpDir: dir })).toMatchObject({ language: "en", segments: [] });
    run.mockRejectedValue(new Error("whisper-cli exited with code 3"));
    await expect(whisper.transcribe({ path: "talk.mov", tmpDir: dir })).rejects.toThrow("exited with code 3");
  } finally {
    remove.mockRestore();
    wait.mockRestore();
    syncBuiltinESMExports();
    await rm(dir, { recursive: true, force: true });
  }
});

it("counts the bundled whisper as a GPU build only on Apple silicon", () => {
  expect(bundledWhisperOnGpu("darwin", "arm64")).toBe(true);
  expect(bundledWhisperOnGpu("darwin", "x64")).toBe(false);
  expect(bundledWhisperOnGpu("win32", "arm64")).toBe(false);
});

/** A WAV whose samples say where they are: 1000 + tenths of a second, silent over `quiet` [from, to) seconds. */
function clockWav(seconds: number, quiet: Array<[number, number]> = []) {
  const rate = 16000, wav = Buffer.alloc(44 + seconds * rate * 2);
  wav.write("RIFF"); wav.writeUInt32LE(wav.length - 8, 4); wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24); wav.writeUInt32LE(rate * 2, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
  wav.write("data", 36); wav.writeUInt32LE(wav.length - 44, 40);
  for (let i = 0; i < seconds * rate; i++) {
    const t = i / rate;
    wav.writeInt16LE(quiet.some(([a, b]) => t >= a && t < b) ? 0 : 1000 + Math.floor(t * 10), 44 + i * 2);
  }
  return wav;
}

it.each([
  ["ffmpeg exited with code null", ""],
  ["ffmpeg exited with code 1", "pthread_create failed: Resource temporarily unavailable"],
])("recovers the selected microphone before local recognition after %s %s", async (message, detail) => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-decode-recovery-"));
  try {
    const path = join(dir, "two.mka"), baseline = join(dir, "normal.wav"), audio = { audioTrack: 1 };
    await ffmpeg.ffmpeg(["-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono:d=2", "-itsoffset", "0.5",
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=1.5", "-map", "0:a", "-map", "1:a", "-c:a", "pcm_s16le", path]);
    await ffmpeg.extractWav(path, baseline, { audio });
    const extract = vi.spyOn(ffmpeg, "extractWav").mockImplementationOnce(async (_file, out, options) => {
      await writeFile(out, "incomplete");
      options?.onCutShort?.();
      throw new FfmpegError(message, [], detail);
    });
    const serve = vi.spyOn(whisperWorker, "transcribe").mockImplementation(async request => {
      expect((await readFile(request.wav)).equals(await readFile(baseline))).toBe(true);
      const word = { text: " Hello", offsets: { from: 620, to: 940 } };
      await writeFile(request.out + ".json", JSON.stringify({ transcription: [{ ...word, tokens: [word] }] }));
    });
    const whisper = new WhisperCppProvider({ binary: "cpu", gpuBinary: "gpu", model: "sample-model", serve: true });
    const onCutShort = vi.fn(), save = vi.fn();
    const result = await whisper.transcribe({ path, tmpDir: dir, audio, onCutShort, checkpoint: { through: 0, result: { segments: [] }, save } });
    expect(extract.mock.calls.map(([, , options]) => options?.singleThread)).toEqual([false, true]);
    expect(onCutShort).not.toHaveBeenCalled();
    expect(serve).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ binary: "gpu", args: expect.arrayContaining(["sample-model"]) }));
    expect(result.segments[0]?.words).toMatchObject([{ text: "Hello", start: 0.62, end: 0.94 }]);
    expect(save).toHaveBeenCalledOnce();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("retries a decoder crash only once and leaves cancellation, missing tracks and full disks alone", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-decode-stop-"));
  try {
    const whisper = new WhisperCppProvider({ binary: "whisper-cli" });
    const stop = new AbortController(), save = vi.fn();
    const read = () => whisper.transcribe({ path: "a.mov", tmpDir: dir, signal: stop.signal, checkpoint: { through: 0, result: { segments: [] }, save } });
    const crash = new FfmpegError("ffmpeg.exe exited with code 3221225477", [], "");
    const extract = vi.spyOn(ffmpeg, "extractWav").mockRejectedValue(crash);
    await expect(read()).rejects.toBe(crash);
    expect(extract).toHaveBeenCalledTimes(2);
    for (const message of ["Stream map matches no streams", "No space left on device", "Invalid data found"]) {
      const error = new FfmpegError("ffmpeg exited with code 1", [], message);
      extract.mockRejectedValueOnce(error);
      await expect(read()).rejects.toBe(error);
    }
    extract.mockImplementationOnce(async () => { stop.abort(new Error("stopped")); throw crash; });
    await expect(read()).rejects.toThrow("stopped");
    expect(extract).toHaveBeenCalledTimes(6);
    expect(save).not.toHaveBeenCalled();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("checkpoints a whole silent recording once, but respects cancellation, saved windows and custom adapters", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-whisper-silence-"));
  try {
    const wav = clockWav(6, [[0, 6]]);
    const extract = vi.spyOn(ffmpeg, "extractWav").mockImplementation(async (_file, path) => writeFile(path, wav));
    const read = vi.spyOn(WhisperCppProvider.prototype, "transcribeWav").mockResolvedValue({ language: "en", segments: [] });
    const whisper = new WhisperCppProvider({ binary: "whisper", skipSilentRecordings: true, language: "auto" });
    const save = vi.fn(), onProgress = vi.fn();
    const input = { path: "screen.mov", tmpDir: dir, duration: 7, checkpoint: { through: 0, result: { segments: [] }, save }, onProgress };
    expect(await whisper.transcribe(input)).toEqual({ segments: [] });
    expect(read).not.toHaveBeenCalled();
    expect(save).toHaveBeenCalledExactlyOnceWith(6, { segments: [] }, 1);
    expect(onProgress).toHaveBeenCalledExactlyOnceWith(1);

    const stop = new AbortController();
    extract.mockImplementationOnce(async (_file, path) => { await writeFile(path, wav); stop.abort(new Error("cancelled")); });
    await expect(whisper.transcribe({ ...input, signal: stop.signal })).rejects.toThrow("cancelled");
    expect(save).toHaveBeenCalledOnce();
    expect(read).not.toHaveBeenCalled();

    await whisper.transcribe({ ...input, checkpoint: { ...input.checkpoint, through: 3 } });
    expect(read).toHaveBeenCalledOnce();
    await new WhisperCppProvider({ binary: "custom" }).transcribe(input);
    expect(read).toHaveBeenCalledTimes(2);
    expect(await readdir(dir)).toEqual([]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

/**
 * Whisper reading a window of a clockWav: a word for each whole second it heard, said at that second, except that it
 * leaves out the first word it hears and finishes the window with a word nobody said, as it does when the audio stops
 * mid-sentence. `ends` is where the recording ends: a window that reaches it ends on a real word.
 */
async function windowReading(path: string, ends: number) {
  const window = await readFile(path), rate = 16000;
  const length = window.readUInt32LE(40) / 2 / rate;
  const from = (window.readInt16LE(44) - 1000) / 10;
  const words = [];
  for (let s = Math.ceil(from) + 1; s < from + length; s++) words.push({ text: `w${s}`, start: s - from + 0.1, end: s - from + 0.6, confidence: 0.9 });
  if (from + length < ends - 0.01) words.push({ text: "insane.", start: length - 0.12, end: length, confidence: 0.1 });
  return { length, segments: [{ id: newId("seg"), start: 0, end: length, text: words.map(w => w.text).join(" "), words }] };
}

it("reads each window on past both of its seams and hands over at a word both readings have, so nothing made up at a window's edge stays", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-whisper-resume-"));
  try {
    const seconds = 300;
    // A pause at 122 s, two seconds after the first target.
    const wav = clockWav(seconds, [[122, 123]]);
    const extract = vi.spyOn(ffmpeg, "extractWav").mockImplementation(async (_file, path) => writeFile(path, wav));
    const whisper = new WhisperCppProvider({ binary: "custom-adapter", language: "auto" });
    const lengths: number[] = [];
    const calls = vi.spyOn(whisper, "transcribeWav").mockImplementation(async (path, _tmp, _signal, _lang, _prompt, onProgress) => {
      const { length, segments } = await windowReading(path, seconds);
      lengths.push(length);
      onProgress?.(1);
      return { language: "fr", modelLabel: "example/model", segments };
    });
    const keepWavAt = join(dir, "kept.wav");
    // The last 40 s of video has no audio.
    const input = { path: "interview.mov", tmpDir: dir, duration: seconds + 40, keepWavAt };
    const said = Array.from({ length: seconds }, (_, s) => `w${s}`).slice(1);
    const texts = (r: TranscribeResult) => r.segments.flatMap(s => s.words.map(w => w.text));

    const saved: Array<{ through: number; chunk: TranscribeResult; fraction?: number }> = [];
    const save = (through: number, chunk: TranscribeResult, fraction?: number) => saved.push({ through, chunk, fraction });
    const progress: number[] = [];
    const whole = await whisper.transcribe({ ...input, checkpoint: { through: 0, result: { segments: [] }, save }, onProgress: f => progress.push(f) });
    expect(texts(whole)).toEqual(said);
    expect(whole.segments.every(s => s.text === s.words.map(w => w.text).join(" "))).toBe(true);
    // Windows end at the quietest moment near two minutes, and each reads 8 s on past both ends.
    expect(lengths.map(Math.round)).toEqual([130, 132, 70]);
    expect(saved.map(s => s.through).at(-1)).toBe(seconds);
    expect(saved.map(s => s.through)).toEqual([...saved.map(s => s.through)].sort((a, b) => a - b));
    expect(saved.map(s => s.fraction)).toEqual(saved.map(s => s.through / seconds));
    expect(progress).toEqual([...progress].sort((a, b) => a - b));
    expect(progress.at(-1)).toBe(1);
    expect(extract).toHaveBeenCalledTimes(1);
    expect(calls.mock.calls.map(args => args[3])).toEqual([undefined, "fr", "fr"]);

    // Quit after the first save, then resume on the recording's clock from what was saved.
    saved.length = 0;
    const first = new AbortController();
    await expect(whisper.transcribe({ ...input, signal: first.signal, checkpoint: { through: 0, result: { segments: [] },
      save(through, chunk, fraction) { save(through, chunk, fraction); first.abort(new Error("quit")); } } })).rejects.toThrow("quit");
    const { through, chunk } = saved[0]!;
    // The first window's words are saved up to 8 s before its seam, in the pause at 122 s, as soon as it is read.
    expect(through).toBeGreaterThan(114);
    expect(through).toBeLessThan(115);
    const resumed = await whisper.transcribe({ ...input, checkpoint: { through, result: chunk, save } });
    // The resumed window's first word is the one Whisper leaves out, so only that word can go missing at a resume.
    expect(texts(resumed).filter(t => !t.startsWith("w") || said.includes(t))).toEqual(texts(resumed));
    expect(new Set(texts(resumed)).size).toBe(texts(resumed).length);
    expect(said.filter(t => !texts(resumed).includes(t)).length).toBeLessThanOrEqual(1);
    expect(await whisper.transcribe({ ...input, checkpoint: { through: seconds, result: resumed, save } })).toEqual(resumed);
    expect(await readdir(dir)).toEqual(["kept.wav"]);
    // A short recording is still transcribed as one file with the adapter's original timestamps.
    const short = join(dir, "short.wav");
    await (await decodedRecording(keepWavAt)).writeWindow(short, 0, 9.997);
    extract.mockImplementation(async (_file, target) => copyFile(short, target));
    const unsplit = await whisper.transcribe({ ...input, path: short, checkpoint: { through: 0, result: { segments: [] }, save } });
    expect(unsplit.segments.at(-1)!.end).toBeCloseTo(9.997, 2);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("carries on after a quit from the last word it saved, also when it now hears that word a little later", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-whisper-carry-on-"));
  try {
    // The first window ends in the pause, so its words are saved up to 114.5 s, just after the middle of the 114th.
    const seconds = 300, wav = clockWav(seconds, [[122.4, 123]]);
    vi.spyOn(ffmpeg, "extractWav").mockImplementation(async (_file, path) => writeFile(path, wav));
    const whisper = new WhisperCppProvider({ binary: "custom-adapter", language: "en" });
    let late = 0;
    vi.spyOn(whisper, "transcribeWav").mockImplementation(async path => {
      const { segments } = await windowReading(path, seconds);
      return { segments: segments.map(s => ({ ...s, words: s.words.map(w => ({ ...w, start: w.start + late, end: w.end + late })) })) };
    });
    const input = { path: "interview.mov", tmpDir: dir, duration: seconds };
    const quit = new AbortController();
    let saved!: { through: number; result: TranscribeResult };
    await expect(whisper.transcribe({ ...input, signal: quit.signal, checkpoint: { through: 0, result: { segments: [] },
      save(through, result) { saved = { through, result }; quit.abort(new Error("quit")); } } })).rejects.toThrow("quit");
    expect(saved.through).toBeCloseTo(114.5);
    // Read again from 8 s before, every word comes 0.3 s later, so the middle of the last one saved is past 114.5 s.
    late = 0.3;
    const resumed = await whisper.transcribe({ ...input, checkpoint: { ...saved, save() {} } });
    expect(resumed.segments.flatMap(s => s.words.map(w => w.text))).toEqual(Array.from({ length: seconds }, (_, s) => `w${s}`).slice(1));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("asks for the language again until somebody speaks where Whisper names it, so an opening of music doesn't set it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-whisper-language-"));
  try {
    const seconds = 380, wav = clockWav(seconds);
    vi.spyOn(ffmpeg, "extractWav").mockImplementation(async (_file, path) => writeFile(path, wav));
    const whisper = new WhisperCppProvider({ binary: "custom-adapter", language: "auto" });
    const read = vi.spyOn(whisper, "transcribeWav");
    const line = (text: string, start: number, words = text.split(" ")) => ({ id: newId("seg"), start, end: start + 1, text,
      words: words.map((w, i) => ({ text: w, start: start + i / 2, end: start + i / 2 + 0.4 })) });
    const transcribe = async (...readings: TranscribeResult[]) => {
      const saved: Array<string | undefined> = [];
      read.mockReset().mockImplementation(async () => readings.length > 1 ? readings.shift()! : readings[0]!);
      const result = await whisper.transcribe({ path: "talk.mov", tmpDir: dir, duration: seconds,
        checkpoint: { through: 0, result: { segments: [] }, save: (_through, chunk) => saved.push(chunk.language) } });
      return { asked: read.mock.calls.map(args => args[3]), language: result.language, saved: saved.at(-1) };
    };
    // Two minutes of music, which Whisper calls English, and then somebody speaks German.
    const music = { language: "en", segments: [line("[Music]", 0, [])] };
    const speech = { language: "de", segments: [line("Hallo zusammen", 12)] };
    expect(await transcribe(music, speech)).toEqual({ asked: [undefined, undefined, "de", "de"], language: "de", saved: "de" });
    // The same where it writes over the music a line it often writes where nobody speaks.
    const thanks = { language: "en", segments: [line("Thank you.", 0.57), line("Thank you.", 30.57), line("♪ music ♪", 60)] };
    expect(await transcribe(thanks, speech)).toEqual({ asked: [undefined, undefined, "de", "de"], language: "de", saved: "de" });
    // Nobody speaks in any window: what Whisper named first stands, and is saved with the words.
    expect(await transcribe({ language: "en", segments: [] }, { language: "nn", segments: [] }))
      .toEqual({ asked: [undefined, undefined, undefined, undefined], language: "en", saved: "en" });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("reads words that start late in a window again in the language people speak there, unless it was named right", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-whisper-late-"));
  try {
    // Music, which Whisper calls English, and a word a second from `from` on. It names the language from the first 30 s
    // it is given, and writes in the language it is asked for, but for one name.
    let talk = { seconds: 380, spoken: "de", from: 50 }, asked: Array<string | undefined> = [];
    const written = (language: string, second: number) => second === 122 ? "Anna" : `${language} w${second}`;
    vi.spyOn(ffmpeg, "extractWav").mockImplementation(async (_file, path) => writeFile(path, clockWav(talk.seconds)));
    const whisper = new WhisperCppProvider({ binary: "custom-adapter", language: "auto" });
    vi.spyOn(whisper, "transcribeWav").mockImplementation(async (path, _tmp, _signal, language) => {
      asked.push(language);
      const { length, segments } = await windowReading(path, talk.seconds);
      const words = segments[0]!.words.filter(w => Number(w.text.slice(1)) >= talk.from);
      const named = language ?? (words.some(w => w.start < 30) ? talk.spoken : "en");
      return { language: named, segments: words.length ? [{ id: newId("seg"), start: words[0]!.start, end: length, text: words.map(w => w.text).join(" "),
        words: words.map(w => ({ ...w, text: written(named, Number(w.text.slice(1))) })) }] : [] };
    });
    const transcribe = async (seconds: number, spoken: string, from = 50) => {
      talk = { seconds, spoken, from };
      asked = [];
      const { language, segments } = await whisper.transcribe({ path: "talk.mov", tmpDir: dir, duration: seconds,
        checkpoint: { through: 0, result: { segments: [] }, save() {} } });
      return { language, asked, words: segments.flatMap(s => s.words.map(w => w.text)) };
    };
    const said = (language: string, seconds: number, from = 50) => Array.from({ length: seconds - from }, (_, s) => written(language, s + from));
    // Asked where the words start, Whisper says German, so they are read again in it. The next window settles the language.
    expect(await transcribe(380, "de")).toEqual({ language: "de", asked: [undefined, undefined, "de", undefined, "de", "de"], words: said("de", 380) });
    // The same where they start after the window's end, at 116.1 s, in the seconds it is read on past it.
    expect(await transcribe(380, "de", 120)).toEqual({ language: "de", asked: [undefined, undefined, "de", undefined, "de", "de"], words: said("de", 380, 120) });
    // Named right, the words stay as they were read: Whisper is only asked.
    expect(await transcribe(380, "en")).toEqual({ language: "en", asked: [undefined, undefined, undefined, "en", "en"], words: said("en", 380) });
    // A recording read in one window has no next one: the language where its words start is its language.
    expect(await transcribe(100, "de")).toEqual({ language: "de", asked: [undefined, undefined, "de"], words: said("de", 100) });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("hands two windows over at the word they share nearest the seam, whatever times each gave it", () => {
  const seg = (words: Array<[string, number]>) => ({ id: newId("seg"), start: words[0]![1], end: words.at(-1)![1] + 0.3,
    text: words.map(w => w[0]).join(" "), words: words.map(([text, start]) => ({ text, start, end: start + 0.3 })) });
  // The earlier window heard "it is" at its end and finished the sentence; the later one heard how it went on, with
  // its times a little off, and missed the first word it heard.
  const before = [seg([["about", 113.8], ["Astra", 114.2], ["first", 114.5], ["is", 115.6], ["that", 115.8], ["it", 116.1], ["is", 116.4]]),
    seg([["a", 116.8], ["fine", 117.2], ["model", 118], ["insane.", 124.5]])];
  const after = [seg([["Astra", 114.0], ["first", 114.6], ["is", 115.7], ["that", 115.9], ["it", 116.2], ["is", 116.6], ["a", 117.0],
    ["fine", 117.3], ["model,", 118.1], ["but", 119.2]])];
  const joined = seamWindows(before, after, 116.7);
  const words = [...joined.before, ...joined.after].flatMap(s => s.words.map(w => w.text));
  expect(words).toEqual(["about", "Astra", "first", "is", "that", "it", "is", "a", "fine", "model,", "but"]);
  // "is" is the shared word nearest the seam: the earlier reading runs to it, the later one goes on after it.
  expect(joined.through).toBeCloseTo(116.7);
  expect(joined.before.map(s => s.text)).toEqual(["about Astra first is that it is"]);
  expect(joined.after[0]).toMatchObject({ text: "a fine model, but", start: 117 });
  // Readings with no word in common near the seam keep the words whose middle is on their own side of it.
  const apart = seamWindows([seg([["one", 110], ["two", 116.5]])], [seg([["three", 116.6], ["four", 118]])], 116.7);
  expect([...apart.before, ...apart.after].flatMap(s => s.words.map(w => w.text))).toEqual(["one", "two", "three", "four"]);
  expect(apart.through).toBe(116.7);
});

it("gives the CrisperWhisper adapter, which reads a whole recording in one run, ten-minute windows", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-crisper-windows-"));
  try {
    const seconds = 700, rate = 16000;
    const wav = Buffer.alloc(44 + seconds * rate * 2);
    wav.write("RIFF"); wav.writeUInt32LE(wav.length - 8, 4); wav.write("WAVEfmt ", 8);
    wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(rate, 24); wav.writeUInt32LE(rate * 2, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
    wav.write("data", 36); wav.writeUInt32LE(wav.length - 44, 40);
    wav.fill(42, 44);
    vi.spyOn(ffmpeg, "extractWav").mockImplementation(async (_file, path) => writeFile(path, wav));
    const windows = async (provider: WhisperCppProvider) => {
      const lengths: number[] = [];
      vi.spyOn(provider, "transcribeWav").mockImplementation(async path => {
        lengths.push((await readFile(path)).readUInt32LE(40) / 2 / rate);
        return { language: "en", segments: [] };
      });
      const saved: number[] = [];
      await provider.transcribe({ path: "interview.mov", tmpDir: dir, duration: seconds,
        checkpoint: { through: 0, result: { segments: [] }, save: through => saved.push(through) } });
      expect(saved.at(-1)).toBe(seconds);
      return lengths.map(Math.round);
    };
    expect(await windows(new WhisperCppProvider({ binary: "python", crisperScript: "crisper_cli.py" }))).toEqual([608, 108]);
    // whisper-cli's windows write two minutes each, and read 8 s on past both ends.
    expect(await windows(new WhisperCppProvider({ binary: "whisper-cli" }))).toEqual([128, 136, 136, 136, 136, 108]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

describe("reading two CrisperWhisper windows of a recording at once", () => {
  const seconds = 1500;
  let dir: string, recording: string;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "scarlet-crisper-pairs-"));
    recording = join(dir, "recording.wav");
    // Pauses near ten and twenty minutes, so the windows don't end on the ten-minute mark.
    await writeFile(recording, clockWav(seconds, [[602, 603], [1199, 1200]]));
  });
  afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

  type Window = { from: number; ahead?: boolean; language?: string; signal?: AbortSignal; onProgress?: (fraction: number) => void;
    end(): void; fail(error: Error): void };
  /** A provider whose windows end when the test says so, and each a moment after the one before when they are stopped.
   * `peak` is the most it read at once. */
  function reader(options: { readAhead?: boolean; language?: string } = {}) {
    const windows: Window[] = [], state = { peak: 0, reading: 0 };
    const provider = new WhisperCppProvider({ binary: "python", model: "model.safetensors", crisperScript: "crisper_cli.py", language: "en", ...options });
    vi.spyOn(provider, "transcribeWav").mockImplementation(async (path, _tmp, signal, language, _prompt, onProgress, _dictation, _onHold, ahead) => {
      const window = await readFile(path), { segments } = await windowReading(path, seconds);
      state.peak = Math.max(state.peak, ++state.reading);
      try {
        await new Promise<void>((resolve, reject) => {
          signal?.throwIfAborted();
          const late = 40 * windows.length;
          signal?.addEventListener("abort", () => setTimeout(() => reject(signal.reason), late), { once: true });
          windows.push({ from: (window.readInt16LE(44) - 1000) / 10, ahead, language, signal, onProgress, end: resolve, fail: reject });
        });
      } finally { state.reading--; }
      return { language: "en", modelLabel: "example/model", segments };
    });
    return { provider, windows, state };
  }
  type Saved = Array<{ through: number; fraction?: number; words: string[] }>;
  const said = (segments: TranscribeResult["segments"]) => segments.map(({ id: _id, ...segment }) => segment);
  const words = (segments: TranscribeResult["segments"]) => segments.flatMap(s => s.words.map(w => `${w.text}@${w.start.toFixed(3)}-${w.end.toFixed(3)}`));
  function reading({ provider }: ReturnType<typeof reader>, extra: Partial<TranscribeInput> & { through?: number; result?: TranscribeResult } = {}) {
    vi.spyOn(ffmpeg, "extractWav").mockImplementation(async (_file, path) => copyFile(recording, path));
    const saved: Saved = [], progress: number[] = [], chunks: TranscribeResult[] = [];
    const { through = 0, result = { segments: [] }, ...input } = extra;
    const done = provider.transcribe({ path: "interview.mov", tmpDir: dir, duration: seconds, onProgress: f => progress.push(f), ...input,
      checkpoint: { through, result, save(at, chunk, fraction) { chunks.push(chunk); saved.push({ through: at, fraction, words: words(chunk.segments) }); } } });
    done.catch(() => {});
    return { done, saved, progress, chunks };
  }
  const waits = (windows: Window[], count: number) => vi.waitFor(() => expect(windows).toHaveLength(count), { timeout: 10_000 });
  /** What one window after another gives: the reading every other computer makes. */
  async function oneByOne(options: { language?: string } = {}) {
    const one = reader(options), run = reading(one);
    for (let i = 1; i <= 3; i++) { await waits(one.windows, i); one.windows[i - 1]!.end(); }
    return { ...run, result: await run.done, windows: one.windows, peak: one.state.peak };
  }
  const leftovers = async () => (await readdir(dir)).filter(name => name !== "recording.wav");

  it("joins and saves them in order, whichever ends first, as one after another would", async () => {
    const plain = await oneByOne();
    expect(plain.peak).toBe(1);
    expect(plain.windows.map(w => w.ahead)).toEqual([undefined, undefined, undefined]);

    const two = reader({ readAhead: true }), run = reading(two);
    await waits(two.windows, 2);
    two.windows[1]!.end();
    await new Promise(resolve => setTimeout(resolve, 100));
    // The second window's words wait for the first's, and the third for a free place.
    expect(run.saved).toEqual([]);
    expect(two.windows).toHaveLength(2);
    two.windows[0]!.end();
    await waits(two.windows, 3);
    two.windows[2]!.end();
    const result = await run.done;
    expect(said(result.segments)).toEqual(said(plain.result.segments));
    expect(result).toMatchObject({ language: plain.result.language, modelLabel: plain.result.modelLabel });
    expect(run.saved).toEqual(plain.saved);
    expect(run.chunks.map(({ language, modelLabel }) => ({ language, modelLabel }))).toEqual(plain.chunks.map(({ language, modelLabel }) => ({ language, modelLabel })));
    expect(two.windows.map(w => w.from)).toEqual(plain.windows.map(w => w.from));
    expect(two.windows.map(w => w.language)).toEqual(["en", "en", "en"]);
    // What is read before its turn says so.
    expect(two.windows.map(w => w.ahead)).toEqual([undefined, true, true]);
    expect(two.state.peak).toBe(2);
    expect(await leftovers()).toEqual([]);
  });

  it("goes on with the next window while the one before it is still read", async () => {
    const two = reader({ readAhead: true }), run = reading(two);
    await waits(two.windows, 2);
    two.windows[0]!.end();
    await waits(two.windows, 3);
    expect(two.windows[2]!.ahead).toBe(true);
    expect(run.saved.at(-1)!.through).toBeLessThan(603);
    two.windows[2]!.end();
    two.windows[1]!.end();
    expect((await run.done).segments.flatMap(s => s.words)).toHaveLength(seconds - 1);
  });

  it("reads the first window alone until it says which language is spoken, and tells the rest", async () => {
    const plain = await oneByOne({ language: "auto" });
    const two = reader({ readAhead: true, language: "auto" }), run = reading(two);
    await waits(two.windows, 1);
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(two.windows).toHaveLength(1);
    two.windows[0]!.end();
    await waits(two.windows, 3);
    two.windows[2]!.end();
    two.windows[1]!.end();
    expect(said((await run.done).segments)).toEqual(said(plain.result.segments));
    expect(two.windows.map(w => w.language)).toEqual([undefined, "en", "en"]);
    expect(run.saved).toEqual(plain.saved);

    // A resumed recording has its language from what was saved.
    const saved = run.saved[0]!, resumed = reader({ readAhead: true, language: "auto" });
    const rest = reading(resumed, { through: saved.through, result: run.chunks[0] });
    await waits(resumed.windows, 2);
    expect(resumed.windows.map(w => w.language)).toEqual(["en", "en"]);
    for (const window of resumed.windows) window.end();
    await rest.done;
  });

  it("says once which language a recording is in, as soon as it is decoded and that is known", async () => {
    const wav = join(dir, "kept.wav");
    const told = (options: Parameters<typeof reader>[0], extra: Parameters<typeof reading>[1] = {}) => {
      const said: Array<{ language: string; decoded: boolean; ended: number }> = [], two = reader({ readAhead: true, ...options });
      const run = reading(two, { keepWavAt: wav, ...extra, onLanguage: language => {
        said.push({ language, decoded: existsSync(wav), ended: run.saved.length });
      } });
      const finish = async () => {
        for (let i = 0; i < 3 - (extra.through ? 1 : 0); i++) {
          await vi.waitFor(() => expect(two.windows.length).toBeGreaterThan(i), { timeout: 10_000 });
          two.windows[i]!.end();
        }
        await run.done;
        await rm(wav);
        return said;
      };
      return { ...run, windows: two.windows, said, finish };
    };
    const named = told({ language: "en" });
    await waits(named.windows, 2);
    expect(named.said).toEqual([{ language: "en", decoded: true, ended: 0 }]);
    expect(await named.finish()).toHaveLength(1);

    const heard = told({ language: "auto" });
    await waits(heard.windows, 1);
    expect(heard.said).toEqual([]);
    expect(await heard.finish()).toEqual([{ language: "en", decoded: true, ended: 1 }]);

    const resumed = told({ language: "auto" }, { through: heard.saved[0]!.through, result: heard.chunks[0] });
    expect(await resumed.finish()).toEqual([{ language: "en", decoded: true, ended: 0 }]);
  });

  it("keeps what came before a window that fails, whichever ends first, and stops the other", async () => {
    const plain = await oneByOne();
    const later = reader({ readAhead: true }), run = reading(later);
    await waits(later.windows, 2);
    later.windows[1]!.fail(new Error("the second window failed"));
    await new Promise(resolve => setTimeout(resolve, 50));
    // The first goes on to its end and is saved, as when the second came after it.
    later.windows[0]!.end();
    await expect(run.done).rejects.toThrow("the second window failed");
    expect(run.saved).toEqual(plain.saved.slice(0, 1));
    expect(later.state.reading).toBe(0);

    const earlier = reader({ readAhead: true }), other = reading(earlier);
    await waits(earlier.windows, 2);
    earlier.windows[0]!.fail(new Error("the first window failed"));
    await expect(other.done).rejects.toThrow("the first window failed");
    expect(other.saved).toEqual([]);
    expect(earlier.windows[1]!.signal!.aborted).toBe(true);
    expect(earlier.state.reading).toBe(0);
    expect(earlier.windows).toHaveLength(2);
    expect(await leftovers()).toEqual([]);
  });

  it("begins a window in its turn when it couldn't be begun early, and keeps what came before one that can't be begun at all", async () => {
    const plain = await oneByOne();
    // The disk is full while the first window is read, and has room again once it is done.
    const real = recordingAudio.decodedRecording;
    const failures = (count: number) => {
      vi.spyOn(recordingAudio, "decodedRecording").mockImplementation(async wav => {
        const audio = await real(wav);
        return { ...audio, async writeWindow(target, from, to) {
          if (from > 500 && count-- > 0) { await writeFile(target, "partial"); throw new Error("no space left on device"); }
          return audio.writeWindow(target, from, to);
        } };
      });
    };
    failures(1);
    const two = reader({ readAhead: true }), run = reading(two);
    await waits(two.windows, 1);
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(two.windows).toHaveLength(1);
    two.windows[0]!.end();
    await waits(two.windows, 3);
    two.windows[1]!.end();
    two.windows[2]!.end();
    expect(said((await run.done).segments)).toEqual(said(plain.result.segments));

    failures(Infinity);
    const full = reader({ readAhead: true }), stopped = reading(full);
    await waits(full.windows, 1);
    full.windows[0]!.end();
    await expect(stopped.done).rejects.toThrow("no space left on device");
    expect(stopped.saved).toEqual(plain.saved.slice(0, 1));
    expect(await leftovers()).toEqual([]);
  });

  it("stops both when it is cancelled, and resumes to the words it would have resumed to one at a time", async () => {
    const stop = new AbortController(), two = reader({ readAhead: true }), run = reading(two, { signal: stop.signal });
    await waits(two.windows, 2);
    two.windows[0]!.end();
    await waits(two.windows, 3);
    stop.abort(new Error("cancelled"));
    await expect(run.done).rejects.toThrow("cancelled");
    expect(two.state.reading).toBe(0);
    expect(run.saved).toHaveLength(1);
    expect(await leftovers()).toEqual([]);

    const resume = async (readAhead: boolean) => {
      const again = reader({ readAhead }), rest = reading(again, { through: run.saved[0]!.through, result: run.chunks[0] });
      for (let i = 0; i < 2; i++) {
        await vi.waitFor(() => expect(again.windows.length).toBeGreaterThan(i), { timeout: 10_000 });
        again.windows[i]!.end();
      }
      return { segments: said((await rest.done).segments), saved: rest.saved };
    };
    const resumed = await resume(true);
    expect(resumed).toEqual(await resume(false));
    // Whisper can leave out a window's first word, and a resumed one begins at another word (seams.ts). Nothing else differs.
    const whole = words((await oneByOne()).result.segments), again = words(resumed.segments);
    expect(again.filter(word => !whole.includes(word))).toEqual([]);
    expect(whole.filter(word => !again.includes(word)).length).toBeLessThanOrEqual(1);
  });

  it("reports how far both have come, without going back when a window is begun again", async () => {
    const two = reader({ readAhead: true }), run = reading(two);
    await waits(two.windows, 2);
    const [first, second] = two.windows;
    first!.onProgress!(0.5);
    const alone = run.progress.at(-1)!;
    second!.onProgress!(0.5);
    expect(run.progress.at(-1)! - alone).toBeCloseTo(300 / seconds, 1);
    second!.onProgress!(0);
    second!.onProgress!(0.75);
    first!.onProgress!(1);
    first!.end();
    await waits(two.windows, 3);
    second!.onProgress!(1);
    two.windows[2]!.onProgress!(0.2);
    second!.end();
    two.windows[2]!.onProgress!(1);
    two.windows[2]!.end();
    await run.done;
    expect(run.progress).toEqual([...run.progress].sort((a, b) => a - b));
    expect(run.progress.at(-1)).toBe(1);
  });
});

it("returns empty segments without spawning whisper-cli for a zero-sample WAV", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-whisper-empty-"));
  try {
    const emptyWav = join(dir, "empty.wav");
    const wav = Buffer.alloc(44);
    wav.write("RIFF", 0); wav.writeUInt32LE(36, 4); wav.write("WAVEfmt ", 8);
    wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(16000, 24); wav.writeUInt32LE(32000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
    wav.write("data", 36); wav.writeUInt32LE(0, 40);
    await writeFile(emptyWav, wav);
    const run = vi.spyOn(ffmpeg, "run");
    const whisper = new WhisperCppProvider({ binary: "whisper-cli", model: "model.bin" });
    expect(await whisper.transcribeWav(emptyWav, dir, undefined, "en")).toEqual({ language: "en", segments: [] });
    expect(run).not.toHaveBeenCalled();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

const silence = JSON.stringify({ result: { language: "en" }, transcription: [] });

it("reads with the bundled whisper-cli's helper, which gets every option a run of its own would", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-whisper-helper-"));
  try {
    const requests: WhisperRequest[] = [];
    vi.spyOn(whisperWorker, "transcribe").mockImplementation(async request => {
      requests.push(request);
      for (const line of ["whisper_print_progress_callback: progress =  50%", "whisper_print_progress_callback: progress = 100%"]) request.onStderrLine?.(line);
      await writeFile(request.out + ".json", silence);
    });
    const run = vi.spyOn(ffmpeg, "run");
    const whisper = new WhisperCppProvider({ binary: "bundled/whisper-cli", model: "model.bin", language: "auto", serve: true });
    const progress: number[] = [];
    await whisper.transcribeWav("a.wav", dir, undefined, undefined, undefined, f => progress.push(f));
    await whisper.transcribeWav("b.wav", dir, undefined, "en", "Um, uh.");
    expect(run).not.toHaveBeenCalled();
    const threads = String(whisperThreads());
    expect(requests).toMatchObject([
      { binary: "bundled/whisper-cli", args: ["--serve", "-m", "model.bin", "-ojf", "-np", "-t", threads], wav: "a.wav", language: "auto", prompt: "", maxContext: 0, progress: true },
      { binary: "bundled/whisper-cli", args: ["--serve", "-m", "model.bin", "-ojf", "-np", "-t", threads], wav: "b.wav", language: "en", prompt: "Um, uh.", maxContext: -1, progress: false },
    ]);
    expect(progress).toEqual([0.5, 1]);
    // Each request's output goes where a run's would, and is removed once read.
    expect(requests.map(r => r.out.startsWith(join(dir, "wcpp")))).toEqual([true, true]);
    expect(await readdir(dir)).toEqual([]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("reads with a run of its own when the helper fails, and keeps to runs for that build once a run has finished the reading", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-whisper-helper-"));
  try {
    const helper = vi.spyOn(whisperWorker, "transcribe").mockImplementation(async request => {
      await writeFile(request.out + ".json", "{ half a file");
      throw new FfmpegError("whisper-cli exited with code 0: error: unknown argument: --serve", request.args, "");
    });
    const calls: string[][] = [];
    vi.spyOn(ffmpeg, "run").mockImplementation(async (_bin, args) => {
      calls.push(args);
      await writeFile(args[args.indexOf("-of") + 1] + ".json", silence);
      return Buffer.alloc(0);
    });
    const logs: string[] = [];
    const whisper = new WhisperCppProvider({ binary: "older/whisper-cli", model: "model.bin", serve: true, log: m => logs.push(m) });
    expect(await whisper.transcribeWav("a.wav", dir, undefined, "en")).toEqual({ language: "en", segments: [] });
    await whisper.transcribeWav("b.wav", dir, undefined, "en", "Um, uh.");
    expect(helper).toHaveBeenCalledTimes(1);
    expect(calls).toEqual([
      ["-m", "model.bin", "-f", "a.wav", "-ojf", "-of", expect.any(String), "-np", "-l", "en", "-t", String(whisperThreads()), "-mc", "0"],
      ["-m", "model.bin", "-f", "b.wav", "-ojf", "-of", expect.any(String), "-np", "-l", "en", "-t", String(whisperThreads()), "--prompt", "Um, uh."],
    ]);
    expect(logs).toEqual([expect.stringContaining("unknown argument: --serve"), expect.stringContaining("until Scarlet restarts")]);
    expect(await readdir(dir)).toEqual([]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("throws the run's own error when a run can't read it either, and tries the helper again next time", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-whisper-helper-"));
  try {
    const helper = vi.spyOn(whisperWorker, "transcribe").mockRejectedValue(new FfmpegError("whisper-cli failed: the input file could not be read", [], ""));
    const run = vi.spyOn(ffmpeg, "run").mockRejectedValue(new FfmpegError("whisper-cli exited with code 11: error: failed to read audio file 'a.wav'", [], ""));
    const whisper = new WhisperCppProvider({ binary: "bundled2/whisper-cli", model: "model.bin", serve: true });
    await expect(whisper.transcribeWav("a.wav", dir)).rejects.toThrow(/^whisper-cli exited with code 11/);
    helper.mockImplementation(async request => { await writeFile(request.out + ".json", silence); });
    await whisper.transcribeWav("a.wav", dir);
    expect(helper).toHaveBeenCalledTimes(2);
    expect(run).toHaveBeenCalledTimes(1);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("doesn't read a cancelled reading again with a run of its own", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-whisper-helper-"));
  try {
    const stop = new AbortController();
    vi.spyOn(whisperWorker, "transcribe").mockImplementation(async () => {
      stop.abort(new Error("stopped"));
      throw new FfmpegError("whisper-cli exited with signal SIGKILL", [], "");
    });
    const run = vi.spyOn(ffmpeg, "run");
    const logs: string[] = [];
    const whisper = new WhisperCppProvider({ binary: "bundled3/whisper-cli", gpuBinary: "bundled3/gpu/whisper-cli.exe", model: "model.bin", serve: true, log: m => logs.push(m) });
    await expect(whisper.transcribeWav("a.wav", dir, stop.signal)).rejects.toThrow("stopped");
    expect(run).not.toHaveBeenCalled();
    expect(logs).toEqual([]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("keeps using Vulkan after it recovers a failed CUDA read", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-vulkan-"));
  try {
    const order: string[] = [];
    vi.spyOn(ffmpeg, "run").mockImplementation(async (binary, args) => {
      order.push(binary);
      if (binary === "cuda-primary") throw new Error("CUDA unavailable");
      await writeFile(args[args.indexOf("-of") + 1] + ".json", silence);
      return Buffer.alloc(0);
    });
    const whisper = new WhisperCppProvider({ binary: "baseline", gpuBinary: "cuda-primary", gpuFallback: "vulkan", model: "model.bin" });
    await whisper.transcribeWav("a.wav", dir);
    await whisper.transcribeWav("b.wav", dir);
    expect(order).toEqual(["cuda-primary", "vulkan", "vulkan"]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("retries a CUDA crash on the optimized CPU before the portable CPU", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-cuda-"));
  try {
    const order: string[] = [];
    vi.spyOn(ffmpeg, "run").mockImplementation(async (binary, args) => {
      order.push(binary);
      if (binary === "cuda") throw new FfmpegError("whisper-cli exited with signal SIGABRT", [], "");
      await writeFile(args[args.indexOf("-of") + 1] + ".json", silence);
      return Buffer.alloc(0);
    });
    const whisper = new WhisperCppProvider({ binary: "optimized", portableBinary: "portable", gpuBinary: "cuda", model: "model.bin" });
    await whisper.transcribeWav("a.wav", dir);
    await whisper.transcribeWav("b.wav", dir);
    expect(order).toEqual(["cuda", "optimized", "optimized"]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("gives up the GPU build's helper only as a run would: once the CPU build has finished what the GPU build couldn't", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-whisper-helper-"));
  try {
    const order: string[] = [];
    vi.spyOn(whisperWorker, "transcribe").mockImplementation(async request => {
      order.push(`helper ${request.binary}`);
      if (request.binary.includes("gpu")) throw new FfmpegError(`${request.binary} exited with code 1: ggml_vulkan: device lost`, [], "");
      await writeFile(request.out + ".json", silence);
    });
    vi.spyOn(ffmpeg, "run").mockImplementation(async bin => {
      order.push(`run ${bin}`);
      throw new FfmpegError(`${bin} exited with code 1: ggml_vulkan: device lost`, [], "");
    });
    const whisper = new WhisperCppProvider({ binary: "cpu5/whisper-cli.exe", gpuBinary: "gpu5/whisper-cli.exe", model: "model.bin", serve: true });
    expect(await whisper.transcribeWav("a.wav", dir)).toEqual({ language: "en", segments: [] });
    await whisper.transcribeWav("b.wav", dir);
    expect(order).toEqual(["helper gpu5/whisper-cli.exe", "run gpu5/whisper-cli.exe", "helper cpu5/whisper-cli.exe", "helper cpu5/whisper-cli.exe"]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("recovers a Windows CPU crash with one thread and the same word timings", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-whisper-cpu-"));
  try {
    const binary = "bundled-recovery/whisper-cli.exe";
    vi.spyOn(whisperWorker, "transcribe").mockRejectedValue(new FfmpegError("access violation", [], ""));
    const calls: string[][] = [];
    vi.spyOn(ffmpeg, "run").mockImplementation(async (_, args) => {
      calls.push(args);
      const output = args[args.indexOf("-of") + 1] + ".json";
      if (calls.length === 1) {
        await writeFile(output, "{");
        throw new FfmpegError("whisper-cli.exe exited with code 3221225477", [], "");
      }
      await expect(readFile(output)).rejects.toMatchObject({ code: "ENOENT" });
      const word = { text: " Hello", offsets: { from: 120, to: 640 } };
      await writeFile(output, JSON.stringify({ transcription: [{ ...word, tokens: [word] }] }));
      return Buffer.alloc(0);
    });
    const provider = new WhisperCppProvider({ binary, model: "model.bin", serve: true });
    const result = await provider.transcribeWav("test.wav", dir, undefined, "en", "Hello");
    expect(result.segments[0]?.words).toMatchObject([{ text: "Hello", start: 0.12, end: 0.64 }]);
    expect(calls).toHaveLength(2);
    const expected = [...calls[0]!];
    expected[expected.indexOf("-t") + 1] = "1";
    expect(calls[1]).toEqual(expected);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("gives the helper on Windows only what whisper-cli would read the same from its arguments", () => {
  expect(helperCanRead("C:\\Users\\ana\\a.wav", "C:\\Users\\ana\\out", "auto", "Um, uh.", "win32")).toBe(true);
  expect(helperCanRead("C:\\Users\\José\\a.wav", "C:\\Users\\José\\out", "auto", undefined, "win32")).toBe(false);
  expect(helperCanRead("a.wav", "out", "en", "Ça va, euh…", "win32")).toBe(false);
  expect(helperCanRead("/Users/José/a.wav", "/Users/José/out", "auto", "Ça va, euh…", "darwin")).toBe(true);
});

it("reads a custom whisper-cli with a run for each reading, as before", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-whisper-helper-"));
  try {
    const helper = vi.spyOn(whisperWorker, "transcribe");
    vi.spyOn(ffmpeg, "run").mockImplementation(async (_bin, args) => {
      await writeFile(args[args.indexOf("-of") + 1] + ".json", silence);
      return Buffer.alloc(0);
    });
    await new WhisperCppProvider({ binary: "my/whisper-cli", model: "model.bin" }).transcribeWav("a.wav", dir);
    expect(helper).not.toHaveBeenCalled();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("skips FFmpeg extraction when the input is already a 16 kHz mono 16-bit PCM WAV", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-whisper-wav-"));
  try {
    const wavPath = join(dir, "direct.wav");
    await writeFile(wavPath, clockWav(1, [[0, 1]]));

    const extract = vi.spyOn(ffmpeg, "extractWav");
    vi.spyOn(ffmpeg, "run").mockImplementation(async (_bin, args) => {
      await writeFile(args[args.indexOf("-of") + 1] + ".json", JSON.stringify({ result: { language: "en" }, transcription: [{ offsets: { from: 0, to: 500 }, text: "Hello" }] }));
      return Buffer.alloc(0);
    });
    const whisper = new WhisperCppProvider({ binary: "my/whisper-cli", model: "model.bin" });
    const result = await whisper.transcribe({ path: wavPath, tmpDir: dir, dictation: true });
    expect(extract).not.toHaveBeenCalled();
    expect(result.segments.map(s => s.text)).toEqual(["Hello"]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("pre-warms the bundled helper only when an on-disk model is ready", async () => {
  const warmSpy = vi.spyOn(whisperWorker, "warm").mockReturnValue(true);
  const notReady = new WhisperCppProvider({ binary: "bundled/whisper-cli", serve: true, warmModel: async () => undefined });
  await notReady.warm();
  expect(warmSpy).not.toHaveBeenCalled();

  const ready = new WhisperCppProvider({ binary: "bundled/whisper-cli", serve: true, warmModel: async () => "/models/small.bin" });
  await ready.warm();
  expect(warmSpy).toHaveBeenCalledWith(expect.objectContaining({
    binary: "bundled/whisper-cli",
    args: expect.arrayContaining(["--serve", "-m", "/models/small.bin", "-ojf", "-np"]),
  }));
});
