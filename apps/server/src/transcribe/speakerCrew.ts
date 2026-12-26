/**
 * Working out who is speaking in several sessions at once. sherpa-onnx makes its voice prints one after another, about 1,500
 * for a 40-minute recording, and that was most of the first dialogue page's wait: 143 s of 150. Nothing about a print depends
 * on another, so here a few sessions share them.
 *
 * The dialogue pass reads these turns and saved edits rest on them, so the answer has to be the library's own to the last digit:
 * - both models run in the library's own runtime, asked through the library, and only what lies between them is ours
 *   (speakerGrouping.ts);
 * - every session has the threads the library's one would have. A print's last digits depend on how many threads made it:
 *   eight sessions of one thread each differed from one of four in every print, by some .000003;
 * - it is used only with the exact build of the library it was compared with (`canShareSpeakers`);
 * - anything unexpected throws. The engine then runs the library's own session (recordingSpeakers.ts).
 *
 * The sessions live in the speaker worker's process, so stopping it stops them, its priority is theirs, and their memory
 * goes with it.
 */
import { rmSync, readFileSync, writeFileSync } from "node:fs";
import { Worker } from "node:worker_threads";
import type { SpeakerProgress } from "@scarlet/shared";
import { constant, graph, model, node } from "./onnxFile.js";
import { activityOf, aloneRanges, groupPrints, joinWindows, SHIFT, windowCount, WINDOW, type Activity, type GroupedTurn, type Range } from "./speakerGrouping.js";

/** A shorter recording is done in a few seconds anyway. */
export const SHORTEST_SHARED_SECONDS = 60;

/** Where the shared work was compared with the library's own. */
export const sharedSpeakersSystem = "darwin-arm64";

/**
 * The one build this was compared with, on the three things that decide its answer: the library, its runtime and the
 * compiler's own library, which settles ties. Windows, Linux and Intel Macs keep the library's session.
 */
export function canShareSpeakers(addon: { version?: unknown; gitSha1?: unknown; onnxruntimeVersion?: unknown }, system = `${process.platform}-${process.arch}`) {
  return system === sharedSpeakersSystem && addon.version === "2.0.1" && addon.gitSha1 === "af2d8d81" && addon.onnxruntimeVersion === "1.28.2";
}

/**
 * The windows model with one silent frame more. The library gives a window's voices as turns, and a turn that lasts to the
 * final frame reads the same as one that ends just before it. After a silent frame every turn ends where it ends.
 */
export function withQuietFrame(file: Buffer): Buffer {
  // The last step writes "y", the model's answer: it writes "z" instead, and "y" is that and the silent frame.
  const written = Buffer.concat([Buffer.from([0x12, 1]), Buffer.from("y")]);
  const at = file.indexOf(written);
  if (at < 0 || file.indexOf(written, at + 1) >= 0) throw new Error("The speaker model isn't the one its windows were compared with.");
  const renamed = Buffer.from(file);
  renamed.write("z", at + 2);
  return Buffer.concat([renamed, graph(node("Concat", ["z", "scarlet_quiet"], "y", { axis: 1 }),
    constant("scarlet_quiet", [1, 1, 7], Float32Array.of(0, -99, -99, -99, -99, -99, -99)))]);
}

/** The library wants a print model beside the windows model, and never runs it for a single window. */
const unusedPrintModel = () => model(["x", "N", "T", 80], ["embedding", "N", 80], [node("ReduceMean", ["x"], "embedding", { axes: [1], keepdims: 0 })],
  { framework: "3d-speaker", language: "none", url: "", comment: "", sample_rate: 16000, output_dim: 80, normalize_samples: 1, feature_normalize_type: "global-mean" });

/** The files the sessions load that aren't models of their own. The engine clears them too, for a worker stopped before it could. */
export const scratchModels = (scratch: string) => [`${scratch}.windows.onnx`, `${scratch}.unused.onnx`];

/** Inline, because the packaged engine is one file with no module to start a thread from. */
const THREAD = `
  const { createRequire } = require("node:module");
  const { parentPort, workerData: { addonPath, windows, unused, prints, shared, threads, WINDOW, SHIFT } } = require("node:worker_threads");
  const addon = createRequire(addonPath)(addonPath), audio = new Float32Array(shared);
  const session = model => ({ model, numThreads: threads, provider: "cpu" });
  const finder = addon.createOfflineSpeakerDiarization({
    segmentation: { pyannote: { model: windows, windowShiftRatio: .25 }, numThreads: threads, provider: "cpu" },
    embedding: { ...session(unused), numThreads: 1 }, clustering: { numClusters: -1, threshold: .55 }, 
    // Neither leaves out nor joins anything: a frame is .017 s. A plain 0 means the library's own defaults, which do both.
    minDurationOn: 1e-6, minDurationOff: 1e-6,
  });
  const printer = addon.createSpeakerEmbeddingExtractor(session(prints));
  if (!finder || !printer) throw new Error("A speaker model didn't load.");
  parentPort.postMessage({ ready: true });
  parentPort.on("message", ({ window, ranges }) => {
    if (window !== undefined) {
      const samples = new Float32Array(WINDOW);
      samples.set(audio.subarray(window * SHIFT, window * SHIFT + WINDOW));
      parentPort.postMessage({ answer: addon.offlineSpeakerDiarizationProcess(finder, samples) });
      return;
    }
    const stream = addon.speakerEmbeddingExtractorCreateStream(printer);
    for (const [from, to] of ranges) addon.acceptWaveformOnline(stream, { sampleRate: 16000, samples: audio.slice(from, to) });
    addon.inputFinished(stream);
    parentPort.postMessage({ answer: addon.speakerEmbeddingExtractorIsReady(printer, stream)
      ? Float32Array.from(addon.speakerEmbeddingExtractorComputeEmbedding(printer, stream, true)) : null });
  });
`;

type Ask = { window: number } | { ranges: Range[] };
type Job = { ask: Ask; resolve(answer: unknown): void; reject(error: Error): void };
type Session = { worker: Worker; job?: Job; ready: boolean };

export interface SpeakerCrewOptions {
  /** The addon's own file, which every thread loads for itself. */
  addonPath: string;
  segmentation: string;
  embedding: string;
  samples: Float32Array;
  /** How many sessions share the work. */
  sessions: number;
  /** The threads of each: as many as the library's own session would have. */
  threads: number;
  /** Where the changed copy of the windows model may stand while the sessions load it. */
  scratch: string;
}

export class SpeakerCrew {
  private readonly crew: Session[] = [];
  private readonly waiting: Job[] = [];
  private readonly files: string[];
  private failure: Error | undefined;
  private atWork: number;
  /** Told when every session has nothing left to do, or one has failed. */
  private rested: (() => void) | undefined;

  constructor(private readonly options: SpeakerCrewOptions) {
    const { samples, sessions, threads, scratch } = options;
    if (samples.length <= WINDOW) throw new Error("A recording of one window isn't shared.");
    this.atWork = sessions;
    const shared = new SharedArrayBuffer(samples.byteLength);
    new Float32Array(shared).set(samples);
    this.files = scratchModels(scratch);
    try {
      writeFileSync(this.files[0]!, withQuietFrame(readFileSync(options.segmentation)));
      writeFileSync(this.files[1]!, unusedPrintModel());
      for (let i = 0; i < sessions; i++) this.crew.push(this.start({
        addonPath: options.addonPath, windows: this.files[0], unused: this.files[1], prints: options.embedding, shared, threads, WINDOW, SHIFT,
      }));
    } catch (error) {
      this.tidy();
      throw error;
    }
  }

  private start(workerData: object): Session {
    const session: Session = { ready: false, worker: new Worker(THREAD, { eval: true, workerData }) };
    session.worker.on("message", ({ ready, answer }: { ready?: true; answer?: unknown }) => {
      if (ready) {
        session.ready = true;
        if (this.crew.every(s => s.ready)) this.tidy();
      } else {
        const job = session.job!;
        session.job = undefined;
        job.resolve(answer);
      }
      this.hand();
      this.rest();
    });
    session.worker.on("error", error => this.fail(error as Error));
    session.worker.on("exit", () => this.fail(new Error("A speaker session stopped.")));
    return session;
  }

  /** Have only so many sessions at work from here on. Those over it finish what they are on. */
  limit(sessions: number) {
    this.atWork = Math.max(1, sessions);
    this.hand();
  }

  /** The turns the library's `process` would give, by the same steps. */
  async turns(threshold: number, minDurationOn: number, minDurationOff: number, report: (phase: SpeakerProgress["phase"], percent?: number) => void): Promise<GroupedTurn[]> {
    const { samples } = this.options, count = windowCount(samples.length);
    report("segmenting");
    const found = await this.every(Array.from({ length: count }, (_, window) => ({ window }))) as GroupedTurn[][];
    const windows: Activity[] = found.map(turns => activityOf(turns));
    if (!windows.some(activity => activity.some(Boolean))) return [];
    const voices = windows.flatMap((activity, window) => aloneRanges(activity, window).map(voice => ({ window, ...voice })));
    let printed = 0;
    report("identifying", 0);
    const prints = await this.every(voices.map(({ ranges }) => ({ ranges: ranges.map(([from, to]): Range => [from, Math.min(to, samples.length)]).filter(([from, to]) => to > from) })),
      () => { if (++printed < voices.length) report("identifying", Math.floor(100 * printed / voices.length)); }) as Array<Float32Array | null>;
    report("grouping");
    const heard = voices.flatMap(({ window, voice }, i) => {
      const print = prints[i];
      if (!print) throw new Error("This segment is too short to print.");
      return print.some(Number.isNaN) ? [] : [{ window, voice, print }];
    });
    if (!heard.length) return [];
    const groups = groupPrints(heard.map(v => v.print), threshold);
    return joinWindows(windows, heard.map(({ window, voice }, i) => ({ window, voice, group: groups[i]! })), samples.length, minDurationOn, minDurationOff);
  }

  /** A print of each stretch, or null where there is too little to print. */
  prints(ranges: Range[], done: () => void): Promise<Array<Float32Array | null>> {
    return this.every(ranges.map(range => ({ ranges: [range] })), done) as Promise<Array<Float32Array | null>>;
  }

  /** Every answer, in order. */
  private every(asks: Ask[], done?: () => void): Promise<unknown[]> {
    return Promise.all(asks.map(async ask => {
      const answer = await this.ask(ask);
      done?.();
      return answer;
    }));
  }

  private ask(ask: Ask): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (this.failure) return reject(this.failure);
      this.waiting.push({ ask, resolve, reject });
      this.hand();
    });
  }

  private hand() {
    for (const session of this.crew) {
      if (!this.waiting.length || this.crew.filter(s => s.job).length >= this.atWork) return;
      if (!session.ready || session.job) continue;
      session.job = this.waiting.shift()!;
      session.worker.postMessage(session.job.ask);
    }
  }

  private fail(error: Error) {
    this.failure ??= error;
    this.tidy();
    for (const job of [...this.crew.map(s => s.job), ...this.waiting.splice(0)]) job?.reject(this.failure);
    this.rest();
  }

  private rest() {
    if (this.failure || this.crew.every(s => s.ready && !s.job)) this.rested?.();
  }

  /** The sessions have read the models, or never will. */
  private tidy() {
    for (const file of this.files) rmSync(file, { force: true });
  }

  /**
   * Let the process end, once every session has nothing left to do. A thread stopped while the library loads a model or
   * runs one takes the whole process down with it, a finished answer too.
   */
  async close() {
    await new Promise<void>(resolve => { this.rested = resolve; this.rest(); });
    for (const { worker } of this.crew) worker.unref();
  }
}
