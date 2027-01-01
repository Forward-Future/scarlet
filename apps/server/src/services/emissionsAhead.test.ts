import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type * as Ort from "onnxruntime-node";
import { createProject, type MediaAsset, type Project } from "@scarlet/timeline";
import { heardAudio } from "@scarlet/render";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { createApp } from "../app.js";
import type { Ctx } from "../context.js";
import * as ffmpeg from "../render/ffmpeg.js";
import { audioWorker } from "../transcribe/audioWorker.js";
import { crisperWorker } from "../transcribe/crisperWorker.js";
import { CLASSES, FRAME_SAMPLES, framesFor, SAMPLE_RATE, SEPARATOR } from "../transcribe/ctcAlign.js";
import { EmissionFile } from "../transcribe/emissions.js";
import { LocalWhisperModel } from "../transcribe/localModel.js";
import * as uhm from "../transcribe/uhm.js";
import { WhisperCppProvider } from "../transcribe/whispercpp.js";
import { pcmWavHeader, runAlignWorker, type AlignRequest } from "../transcribe/wordAlign.js";
import { audioLane, whisperLane, type AudioWork } from "./audioWork.js";
import { sharedDialogueDetector } from "./dialogueDetections.js";
import { editorFirst } from "./editorFirst.js";
import * as recordingAudio from "./recordingAudio.js";
import { cancelTask } from "./tasks.js";
import { holdTranscriptions, transcribeMedia } from "./transcription.js";

const LETTERS = "ETAONIHSRDLUMWCFGYPBVK'XJQZ";
const classOf = (ch: string) => ch === "_" ? 0 : ch === "|" ? SEPARATOR : 5 + LETTERS.indexOf(ch);
type Said = Array<[text: string, at: number]>;
/** A busy computer takes longer than a second to get there. */
const waitFor = (check: () => void) => vi.waitFor(check, { timeout: 10_000 });

/** A recording the stand-in aligner reads: a spike in each 20 ms of a word, whose place there is the letter said. It is silent elsewhere. */
function recording(seconds: number, said: Said) {
  const samples = new Int16Array(seconds * SAMPLE_RATE);
  for (const [text, at] of said) {
    [...`|${[...text.toUpperCase()].map(ch => `${ch}_`).join("")}|`].forEach((ch, i) => {
      samples[(Math.round(at * 50) - 1 + i) * FRAME_SAMPLES + classOf(ch)] = 20000;
    });
  }
  return Buffer.concat([pcmWavHeader(samples.byteLength), Buffer.from(samples.buffer)]);
}
/** Hears the letters of `recording`. `runs`: how many seconds of audio each run read. */
function alignerRuntime() {
  const runs: number[] = [];
  const ort = {
    Tensor: class { constructor(readonly type: string, readonly data: Float32Array, readonly dims: number[]) {} },
    InferenceSession: { create: async () => ({
      async run({ input_values }: { input_values: { data: Float32Array } }) {
        const input = input_values.data, frames = framesFor(input.length), data = new Float32Array(frames * CLASSES);
        runs.push(input.length / SAMPLE_RATE);
        for (let frame = 0; frame < frames; frame++) {
          let heard = 0;
          for (let c = 1; c < CLASSES; c++) if (input[frame * FRAME_SAMPLES + c]! > input[frame * FRAME_SAMPLES + heard]!) heard = c;
          data[frame * CLASSES + heard] = 10;
        }
        return { logits: { dims: [1, frames, CLASSES], data } };
      },
      async release() {},
    }) },
  } as unknown as typeof Ort;
  return { ort, runs };
}

// Only a Mac ever has a second worker (secondCrisperFits), and Windows takes no library in a folder with other files in it.
describe.skipIf(process.platform === "win32")("reading a recording's letters while CrisperWhisper reads its words", () => {
  const SECONDS = 1300;
  // Ten minutes in the middle without a word, and a remark at 45 s that CrisperWhisper misses at first.
  const words: Said = [["hello", 12], ["there", 12.6], ["again", 130], ["friend", 250.4], ["later", 905], ["on", 905.5], ["goodbye", 1290]];
  const missed: Said = [["something", 45], ["else", 45.5]];
  let dir: string, app: ReturnType<typeof createApp>, ctx: Ctx, project: Project, logged: string[];
  const roomForTwo = crisperWorker.roomForTwo;
  let aligner: ReturnType<typeof alignerRuntime>;
  /** CrisperWhisper's readings are made up here, so its workers never have one. They have the memory they need. */
  let memory: MockInstance<typeof crisperWorker.memory>;
  /** What the helper was asked, in order: letters `read` ahead, in seconds of the recording, or the words of a turn. */
  let asked: Array<{ read?: Array<{ start: number; end: number }>; words?: string[] }>;
  /** Runs before the helper takes a request on, with the signal that stops it. */
  let atHelper: (request: AlignRequest, signal?: AbortSignal) => unknown;
  /** Each window CrisperWhisper reads, in order, by the recording and second it starts at. They end when `reading` says so. */
  let windows: string[];
  let reading: (window: string, signal?: AbortSignal) => unknown;
  let language: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "scarlet-letters-ahead-"));
    const adapter = join(dir, "crisper_cli.py"), base = join(dir, "models", "crisperwhisper");
    const python = join(base, "venv", ...(process.platform === "win32" ? ["Scripts", "python.exe"] : ["bin", "python"]));
    for (const file of [adapter, python, join(base, "crisper_cli.py"), join(base, "model", "model.safetensors")]) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, "fixture", { mode: 0o700 });
    }
    logged = [];
    app = createApp({ dataDir: dir, skillsSeedDir: dir, env: { SCARLET_CRISPER_ADAPTER: adapter }, log: line => logged.push(line) });
    ctx = app.ctx;
    project = ctx.repos.projects.insert(createProject("Letters ahead"));
    ctx.paths.ensureProject(project.id);
    crisperWorker.roomForTwo = true;
    memory = vi.spyOn(crisperWorker, "memory").mockReturnValue("held");
    aligner = alignerRuntime();
    asked = [];
    windows = [];
    atHelper = reading = () => {};
    language = "en";
    // The pages read once a transcript is done have tests of their own.
    vi.spyOn(sharedDialogueDetector(ctx), "scanAhead").mockResolvedValue();
    vi.spyOn(uhm, "loadRuntime").mockReturnValue(aligner.ort);
    vi.spyOn(LocalWhisperModel.prototype, "get").mockResolvedValue("aligner.onnx");
    vi.spyOn(ffmpeg, "run").mockResolvedValue(Buffer.from("[]"));
    vi.spyOn(audioWorker, "request").mockImplementation(async (message, options) => {
      if (message.kind !== "align") return [] as never;
      const request = JSON.parse(readFileSync(message.request, "utf8")) as AlignRequest;
      asked.push(request.measure ? { read: request.measure } : { words: request.groups.flatMap(g => g.words.map(w => w.text)) });
      await atHelper(request, options?.signal);
      return await runAlignWorker(message.wav, message.model, message.request, options?.onProgress) as never;
    });
    // The second track says everything a second later.
    vi.spyOn(ffmpeg, "extractWav").mockImplementation(async (_file, wav, options) => {
      const late = options?.audio?.audioTrack === 1 ? 1 : 0;
      writeFileSync(wav, recording(SECONDS, [...words, ...missed].map(([text, at]) => [text, at + late])));
      from.set(wav, { at: 0, late });
    });
    const from = new Map<string, { at: number; late: number }>();
    const decoded = recordingAudio.decodedRecording;
    vi.spyOn(recordingAudio, "decodedRecording").mockImplementation(async wav => {
      const audio = await decoded(wav);
      return { ...audio, async writeWindow(target, start, end) {
        from.set(target, { at: start, late: from.get(wav)?.late ?? 0 });
        await audio.writeWindow(target, start, end);
      } };
    });
    vi.spyOn(WhisperCppProvider.prototype, "transcribeWav").mockImplementation(async (path, _tmp, signal) => {
      const hole = /holes_/.test(path), { at, late } = from.get(path) ?? { at: 0, late: 0 };
      const length = readFileSync(path).readUInt32LE(40) / 2 / SAMPLE_RATE;
      const window = hole ? "missed" : String(Math.round(at));
      windows.push(window);
      await reading(window, signal);
      signal?.throwIfAborted();
      // A hole's sound begins 0.3 s into its place, after a second of silence.
      const said = hole ? missed.map(([text, t]) => [text, t - missed[0]![1] + 1.3] as const) : words.map(([text, t]) => [text, t + late - at] as const);
      return { language, segments: said.filter(([, t]) => t >= 0 && t < length).map(([text, t]) => ({ id: `${text}-${t}`, start: t + 0.1, end: t + 0.4, text,
        words: [{ text, start: t + 0.1, end: t + 0.4 }] })) };
    });
    ctx.repos.settings.update({ transcription: { provider: "whispercpp", language: "en" } });
  });
  afterEach(async () => {
    crisperWorker.roomForTwo = roomForTwo;
    await app.ctx.close();
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  function add(id: string, more: Partial<MediaAsset> = {}) {
    const media = ctx.repos.projects.putMedia(project.id, { id, name: id, path: `${id}.wav`, kind: "audio", duration: SECONDS, hasAudio: true, ...more }, "ready");
    writeFileSync(join(ctx.paths.media(project.id), media.path), id);
    return media;
  }
  const emissionsOf = (media: MediaAsset) => recordingAudio.emissionStore(ctx, project.id, join(ctx.paths.media(project.id), media.path), heardAudio(media));
  const letters = async (media: MediaAsset) => createHash("sha256").update(await readFile(await emissionsOf(media))).digest("hex");
  const said = (transcript: Awaited<ReturnType<typeof transcribeMedia>>) => transcript!.segments.flatMap(s => s.words);
  const ahead = () => asked.flatMap(request => request.read ? [request.read] : []);
  const task = () => ctx.repos.tasks.select("kind = 'transcribe'", [], "created_at, rowid").at(-1)!;
  const working = () => [...readdirSync(ctx.paths.waveforms(project.id)).filter(name => name.endsWith(".part")),
    ...readdirSync(ctx.paths.tmp).filter(name => name.endsWith(".wav"))];
  const held = () => {
    const gate = Promise.withResolvers<void>();
    return { ...gate, or(signal?: AbortSignal) {
      signal?.throwIfAborted();
      return Promise.race([gate.promise, new Promise<never>((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason), { once: true }))]);
    } };
  };
  /** The transcript and letters made with one worker, one step after another: what every other computer makes. */
  async function plainly(more: Partial<MediaAsset> = {}) {
    crisperWorker.roomForTwo = false;
    const media = add("plain", more), words = said(await transcribeMedia(ctx, project.id, media));
    expect(ahead()).toEqual([]);
    crisperWorker.roomForTwo = true;
    const plain = { words, letters: await letters(media), windows: windows.splice(0), turns: asked.splice(0) };
    aligner.runs.length = 0;
    return plain;
  }

  it.each(["the first track", "a chosen track"])("gives the same words, times and saved letters, with none left to read once the words of %s are in", async track => {
    const more = track === "a chosen track" ? { audioTrack: 1, audioStreams: [{ index: 0 }, { index: 1 }] } as Partial<MediaAsset> : {};
    const plain = await plainly(more);
    expect(plain.words.map(w => w.text)).toEqual(["hello", "there", "something", "else", "again", "friend", "later", "on", "goodbye"]);
    expect(plain.windows).toEqual(["0", "592", "1192", "missed"]);

    const media = add("quick", more), gate = held();
    reading = (_window, signal) => gate.or(signal);
    const running = transcribeMedia(ctx, project.id, media);
    // All 47 windows of the recording, four in each turn, while its first words are still to come.
    await waitFor(() => expect(ahead().flat()).toHaveLength(47));
    expect(ahead().map(piece => piece.length)).toEqual([...Array.from({ length: 11 }, () => 4), 3]);
    for (const piece of ahead()) expect(piece.reduce((sum, r) => sum + r.end - r.start, 0)).toBeLessThanOrEqual(120);
    await waitFor(() => expect(aligner.runs).toHaveLength(47));
    // They aren't the recording's letters until a word needs them: which windows are missing says where nobody spoke.
    await expect(letters(media)).rejects.toThrow("ENOENT");
    expect(windows).toEqual(["0", "592"]);
    gate.resolve();
    expect(said(await running)).toEqual(plain.words);
    expect(await letters(media)).toEqual(plain.letters);
    expect(aligner.runs).toHaveLength(47);
    expect(asked.filter(request => request.words)).toEqual(plain.turns);
    expect(windows).toEqual(plain.windows);
    await waitFor(() => expect(working()).toEqual([]));
  });

  it("on auto begins once the first window says the recording is English, and not at all for another language", async () => {
    ctx.repos.settings.update({ transcription: { provider: "whispercpp", language: "auto" } });
    const first = held(), second = held();
    reading = (window, signal) => window === "0" ? first.or(signal) : window === "592" ? second.or(signal) : undefined;
    const english = transcribeMedia(ctx, project.id, add("english"));
    await waitFor(() => expect(windows).toEqual(["0"]));
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(asked).toEqual([]);
    first.resolve();
    await waitFor(() => expect(ahead().flat()).toHaveLength(47));
    second.resolve();
    expect(said(await english)).toHaveLength(9);

    asked.length = 0;
    language = "de";
    await transcribeMedia(ctx, project.id, add("german"));
    ctx.repos.settings.update({ transcription: { provider: "whispercpp", language: "es" } });
    await transcribeMedia(ctx, project.id, add("spanish"));
    expect(ahead()).toEqual([]);
  });

  it("reads only what the recording's letters lack when it is transcribed again", async () => {
    const media = add("again"), before = said(await transcribeMedia(ctx, project.id, media)), saved = await letters(media);
    const store = await EmissionFile.open(await emissionsOf(media)), missing = store!.missing(0, store!.frames).length;
    await store!.close();
    asked.length = 0;
    const gate = held();
    reading = (_window, signal) => gate.or(signal);
    const running = transcribeMedia(ctx, project.id, ctx.repos.projects.getMedia(media.id)!);
    // Every window but the ones words fell in.
    expect(missing).toBeGreaterThan(35);
    expect(missing).toBeLessThan(47);
    await waitFor(() => expect(ahead().flat()).toHaveLength(missing));
    gate.resolve();
    expect(said(await running)).toEqual(before);
    expect(ahead().flat()).toHaveLength(missing);
    expect(await letters(media)).toEqual(saved);
  });

  it.each(["cancelled", "paused"])("stops with the transcription when it is %s, and leaves nothing behind", async how => {
    const piece = held(), signals: AbortSignal[] = [];
    atHelper = (_request, signal) => { signals.push(signal!); return piece.or(signal); };
    reading = (_window, signal) => held().or(signal);
    const running = transcribeMedia(ctx, project.id, add("stopped"));
    running.catch(() => {});
    await waitFor(() => expect(signals).toHaveLength(1));
    if (how === "cancelled") cancelTask(ctx, task());
    else {
      ctx.repos.projects.update(project.id, { mediaPaused: true });
      holdTranscriptions(ctx, project.id);
    }
    await expect(running).rejects.toThrow();
    expect(signals[0]!.aborted).toBe(true);
    expect(signals).toHaveLength(1);
    expect(working()).toEqual([]);
    expect(audioLane(ctx).idle && whisperLane(ctx, "crisperwhisper").idle).toBe(true);
  });

  it("lets the piece it is on end when recognition fails, and begins no other", async () => {
    const piece = held();
    let removed = false, ended = false;
    // Stopping it would stop the helper, which alignment then waits for.
    atHelper = async (_request, signal) => { await piece.or(signal); ended = true; removed = !working().some(name => name.startsWith("recording_")); };
    reading = (window, signal) => {
      if (window === "0") throw new Error("the first window failed");
      return held().or(signal);
    };
    const running = transcribeMedia(ctx, project.id, add("failed"));
    running.catch(() => {});
    await waitFor(() => expect(task().state).toBe("failed"));
    piece.resolve();
    await expect(running).rejects.toThrow("the first window failed");
    // It still had the sound to read.
    expect([ended, removed]).toEqual([true, false]);
    expect(ahead()).toHaveLength(1);
    expect(working()).toEqual([]);
  });

  it("leaves the letters to alignment when they can't be read ahead", async () => {
    const plain = await plainly();
    atHelper = request => { if (request.measure) throw new Error("The audio helper stopped before it answered."); };
    const media = add("unread");
    expect(said(await transcribeMedia(ctx, project.id, media))).toEqual(plain.words);
    expect(await letters(media)).toEqual(plain.letters);
    expect(ahead()).toHaveLength(1);
    expect(logged.filter(line => line.includes("The audio helper stopped"))).toEqual([expect.stringContaining("unread")]);
  });

  it("reads nothing ahead while the editor is active, and begins once they stop", async () => {
    const active = vi.spyOn(editorFirst, "editorActive").mockReturnValue(true), gate = held();
    reading = (_window, signal) => gate.or(signal);
    const running = transcribeMedia(ctx, project.id, add("edited"));
    await waitFor(() => expect(windows).toHaveLength(2));
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(asked).toEqual([]);
    active.mockReturnValue(false);
    await waitFor(() => expect(ahead().length).toBeGreaterThan(0));
    gate.resolve();
    expect(said(await running)).toHaveLength(9);
  });

  it("begins once CrisperWhisper reads with the memory it needs, and lets the idle helper go when a worker waits for more", async () => {
    const keep = vi.spyOn(audioWorker, "keep"), gate = held();
    memory.mockReturnValue(undefined);
    reading = (_window, signal) => gate.or(signal);
    const running = transcribeMedia(ctx, project.id, add("crowded"));
    await waitFor(() => expect(windows).toHaveLength(2));
    await new Promise(resolve => setTimeout(resolve, 200));
    const kept = keep.mock.calls[0]![0];
    // Not handed its first window yet, and then waiting for memory.
    expect(kept()).toBe(true);
    memory.mockReturnValue("wanted");
    expect(kept()).toBe(false);
    await new Promise(resolve => setTimeout(resolve, 2_200));
    expect(asked).toEqual([]);
    memory.mockReturnValue("held");
    expect(kept()).toBe(true);
    await waitFor(() => expect(ahead().length).toBeGreaterThan(0));
    gate.resolve();
    expect(said(await running)).toHaveLength(9);
  });

  it("lets other work have the audio lane between two pieces, and doesn't hold up alignment when it can't get the lane", async () => {
    const gate = held(), order: string[] = [], other = held();
    reading = (_window, signal) => gate.or(signal);
    atHelper = async request => {
      order.push(request.measure ? "piece" : "alignment");
      if (order.length === 1) {
        void audioLane(ctx).run({ mediaId: "other", kind: "page" }, undefined, async () => { order.push("page"); await other.promise; });
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    };
    const running = transcribeMedia(ctx, project.id, add("shared"));
    await waitFor(() => expect(order).toEqual(["piece", "page"]));
    // The words are in while the second piece still waits: it is dropped, and alignment is next.
    gate.resolve();
    await waitFor(() => expect(audioLane(ctx).queued().map(work => work.kind)).toEqual(["alignment"]));
    await waitFor(() => expect(ctx.repos.projects.getMedia("shared")!.transcriptId).toBeDefined());
    await new Promise(resolve => setTimeout(resolve, 20));
    other.resolve();
    expect(said(await running)).toHaveLength(9);
    expect(order.slice(0, 3)).toEqual(["piece", "page", "alignment"]);
    expect(ahead()).toHaveLength(1);
  });

  it("keeps the helper and its models up from the first letters to the last word placed", async () => {
    const released: string[] = [];
    const keep = vi.spyOn(audioWorker, "keep").mockImplementation(() => () => { released.push(task().state); });
    const running = transcribeMedia(ctx, project.id, add("kept"));
    await running;
    expect(keep).toHaveBeenCalledTimes(1);
    expect(released).toEqual(["done"]);
    keep.mockClear();
    crisperWorker.roomForTwo = false;
    await transcribeMedia(ctx, project.id, add("alone"));
    expect(keep).not.toHaveBeenCalled();
  });

  /** Two recordings, the second waiting for CrisperWhisper before the first one's words are read. */
  async function twoRecordings() {
    const waiting = held(), rest = reading, lane = whisperLane(ctx, "crisperwhisper");
    reading = (window, signal) => windows.length < 3 ? waiting.or(signal) : rest(window, signal);
    const one = transcribeMedia(ctx, project.id, add("one"));
    await waitFor(() => expect(windows).toHaveLength(2));
    const two = transcribeMedia(ctx, project.id, add("two"));
    await waitFor(() => expect(lane.queued()).toHaveLength(1));
    waiting.resolve();
    return { one, two };
  }

  it("finishes a recording, with what it missed read again, before the next one's words, as in one lane", async () => {
    const { one, two } = await twoRecordings();
    expect(said(await one)).toEqual(said(await two));
    expect(windows).toEqual(["0", "592", "1192", "missed", "0", "592", "1192", "missed"]);
  });

  it("reads what a recording missed beside the next one's words when its alignment took longer than the lane is kept", async () => {
    const gate = held(), lane = whisperLane(ctx, "crisperwhisper"), run = lane.run.bind(lane);
    let kept: AudioWork | undefined;
    vi.spyOn(lane, "run").mockImplementation((work, ...rest) => { kept ??= work; return run(work, ...rest); });
    atHelper = request => { if (!request.measure && kept) { lane.release(kept); kept = undefined; } };
    reading = (window, signal) => window !== "missed" && windows.length > 3 ? gate.or(signal) : undefined;
    const { one, two } = await twoRecordings();
    expect(said(await one)).toHaveLength(9);
    await waitFor(() => expect(windows).toHaveLength(6));
    expect(windows.slice(0, 3)).toEqual(["0", "592", "1192"]);
    expect(windows.slice(3).sort()).toEqual(["0", "592", "missed"]);
    gate.resolve();
    expect(said(await two)).toHaveLength(9);
  });

  it.each([false, true])("takes the letters another project has of the same recording, with the same result (room for two: %s)", async room => {
    const plain = await plainly();
    const again = (id: string) => {
      project = ctx.repos.projects.insert(createProject(id));
      ctx.paths.ensureProject(project.id);
      const file = join(ctx.paths.media(project.id), `${id}.wav`);
      writeFileSync(file, "same recording");
      const { size, mtimeMs, ctimeMs } = statSync(file);
      return ctx.repos.projects.putMedia(project.id, { id, name: id, path: `${id}.wav`, kind: "audio", duration: SECONDS, hasAudio: true,
        hash: createHash("sha256").update("same recording").digest("hex"), fingerprintStamp: { size, mtimeMs, ctimeMs } }, "ready");
    };
    crisperWorker.roomForTwo = false;
    const first = again("first");
    expect(said(await transcribeMedia(ctx, project.id, first))).toEqual(plain.words);
    expect(aligner.runs.length).toBeGreaterThan(0);
    aligner.runs.length = 0;
    windows.length = 0;
    asked.length = 0;
    crisperWorker.roomForTwo = room;
    const second = again("second");
    expect(said(await transcribeMedia(ctx, project.id, second))).toEqual(plain.words);
    expect(await letters(second)).toEqual(plain.letters);
    expect(windows).toEqual(plain.windows);
    // Only what no word needed is left to read ahead.
    expect(aligner.runs).toHaveLength(room ? ahead().flat().length : 0);
    expect(aligner.runs.length).toBeLessThan(47);
    expect(logged.some(line => line.includes("reading_reused what=emissions"))).toBe(true);
  });
});
