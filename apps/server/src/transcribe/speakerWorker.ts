import { clusterExcerpts } from "./speakerClusters.js";
import { canShareSpeakers, SHORTEST_SHARED_SECONDS, SpeakerCrew } from "./speakerCrew.js";
import type { Range } from "./speakerGrouping.js";
import type { SpeakerTurn } from "./speakerLabels.js";
import type { SpeakerProgress } from "@scarlet/shared";
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { usableFile } from "./runtimeFile.js";
import { dirname, join } from "node:path";
import { isSea } from "node:sea";
import { availableParallelism } from "node:os";

/**
 * Windows bundles a DirectML build of the speaker runtime in speaker-gpu/, beside the CPU one: the same addon, with
 * sherpa-onnx built against ONNX Runtime's DirectML package, which runs on any DirectX 12 GPU. A build without it
 * ships an empty addon in its place (build-speaker-gpu.mjs), which counts as none.
 */
export function speakerGpuRuntime(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (process.platform !== "win32") return;
  return [env.SCARLET_BIN_DIR, dirname(process.execPath)].flatMap(dir => dir ? [join(dir, "speaker-gpu")] : [])
    .find(dir => usableFile(join(dir, "sherpa-onnx.node")) && usableFile(join(dir, "DirectML.dll")));
}

/** The stretch of a turn its voice is told from: 4 s around its middle, or all but its edges. None for a turn too short to tell. */
function excerpt({ start, end }: SpeakerTurn): Range | undefined {
  const duration = end - start;
  if (duration < .65) return;
  const length = Math.min(duration - .1, 4);
  const centerStart = start + (duration - length) / 2;
  return [Math.floor(centerStart * 16000), Math.floor((centerStart + length) * 16000)];
}

export interface SpeakerWorkerOptions {
  /** How many sessions share the work, where that gives the library's own answer (speakerCrew.ts). One is the library's own. */
  sessions?: number;
  /** Given what sets how many of them may be at work from then on. */
  onLimit?: (limit: (sessions: number) => void) => void;
}

// The synchronous native inference runs in a child process. Cancelling a project
// or closing the app can stop it without blocking playback or the engine's API.
// A process loads one runtime, so the CPU fallback after a GPU failure is a fresh worker with `cpuOnly`.
export async function runSpeakerWorker(wav: string, segmentation: string, embedding: string, onProgress: (p: SpeakerProgress) => void, cpuOnly = false, minDurationOn = .25,
  { sessions = 1, onLimit }: SpeakerWorkerOptions = {}) {
  const require = createRequire(import.meta.url);
  const bin = dirname(process.execPath);
  const packaged = [join(bin, "speaker-runtime"), join(bin, "../Resources/speaker-runtime")];
  const gpu = cpuOnly ? undefined : speakerGpuRuntime();
  const [load, addonPath] = gpu ? [require, join(gpu, "sherpa-onnx.node")] as const : isSea()
    ? [require, join(packaged.find(p => existsSync(join(p, "sherpa-onnx.node"))) ?? packaged[0]!, "sherpa-onnx.node")] as const
    : [createRequire(require.resolve("sherpa-onnx-node")), `sherpa-onnx-${process.platform === "win32" ? "win" : process.platform}-${process.arch}`] as const;
  const addon = load(addonPath);
  const wave = addon.readWave(wav);
  if (wave.sampleRate !== 16000) throw new Error("Speaker analysis requires 16 kHz audio.");
  // Use the installed DirectML runtime even for short clips. The parent retries a failed worker on CPU.
  const provider = gpu ? "directml" : "cpu";
  // Speaker matching can overlap Whisper and Uhm, leaving cores for playback.
  const cores = availableParallelism();
  const numThreads = Math.min(cores, cores >= 16 ? 4 : 2);
  let last: SpeakerProgress | undefined;
  function report(phase: SpeakerProgress["phase"], percent?: number) {
    if (last?.phase === phase && last.percent === percent) return;
    last = { phase, percent };
    onProgress(last);
  }
  const threshold = .55, minDurationOff = .3;
  if (sessions > 1 && !gpu && wave.samples.length >= SHORTEST_SHARED_SECONDS * 16000 && canShareSpeakers(addon)) {
    const crew = new SpeakerCrew({ addonPath: load.resolve(addonPath), segmentation, embedding, samples: wave.samples, sessions, threads: numThreads, scratch: wav });
    try {
      onLimit?.(count => crew.limit(count));
      const turns = await crew.turns(threshold, minDurationOn, minDurationOff, report);
      const excerpts = turns.flatMap((turn, index) => {
        const range = excerpt(turn);
        return range ? [{ index, range }] : [];
      });
      let matched = 0;
      const voices = await crew.prints(excerpts.map(e => e.range), () => report("matching", Math.floor(100 * matched++ / excerpts.length)));
      const voiced: Array<SpeakerTurn & { voice?: Float32Array }> = turns.map(turn => ({ ...turn }));
      excerpts.forEach(({ index }, i) => { if (voices[i]) voiced[index]!.voice = voices[i]; });
      return clusterExcerpts(voiced);
    } finally { await crew.close(); }
  }
  const handle = addon.createOfflineSpeakerDiarization({
    segmentation: { pyannote: { model: segmentation, windowShiftRatio: .25 }, numThreads, provider },
    embedding: { model: embedding, numThreads, provider },
    clustering: { numClusters: -1, threshold }, minDurationOn, minDurationOff,
  });
  // The native async worker retains its JS receiver, but only borrows the handle.
  const detector = { handle, process: addon.offlineSpeakerDiarizationProcessAsync };
  report("segmenting");
  const turns: SpeakerTurn[] = await detector.process(handle, wave.samples, (processed: number, total: number) => {
    if (last?.phase === "matching" || total <= 0) return;
    if (processed < total) report("identifying", Math.floor(100 * processed / total));
    else report("grouping");
  });
  const extractor = addon.createSpeakerEmbeddingExtractor({ model: embedding, numThreads, provider });
  return clusterExcerpts(turns.map((t, index) => {
    report("matching", Math.floor(100 * index / turns.length));
    const range = excerpt(t);
    if (!range) return t;
    const stream = addon.speakerEmbeddingExtractorCreateStream(extractor);
    addon.acceptWaveformOnline(stream, { sampleRate: 16000, samples: wave.samples.slice(...range) });
    addon.inputFinished(stream);
    if (!addon.speakerEmbeddingExtractorIsReady(extractor, stream)) return t;
    const voice: Float32Array = addon.speakerEmbeddingExtractorComputeEmbedding(extractor, stream, true);
    return { ...t, voice };
  }));
}
