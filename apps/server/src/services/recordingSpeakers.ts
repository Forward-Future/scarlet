import { createHash, randomUUID } from "node:crypto";
import type { ChildProcess } from "node:child_process";
import type { Stats } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isSea } from "node:sea";
import { fileURLToPath } from "node:url";
import { heardAudio, heardAudioKey, removeTemporary, renameWithRetry, resolveMediaFileAsync, type HeardAudio } from "@scarlet/render";
import { SpeakerProgress, type ServerSettings } from "@scarlet/shared";
import { newId, type MediaAsset, type Transcript } from "@scarlet/timeline";
import type { Ctx } from "../context.js";
import { extractWav, run } from "../render/ffmpeg.js";
import { LocalWhisperModel } from "../transcribe/localModel.js";
import { labelTranscript, numberSpeakers, speakerAnalysisVersion, speakerTurnCacheVersion, type SpeakerTurn } from "../transcribe/speakerLabels.js";
import { AnalysisCache } from "./analysisCache.js";
import { audioLane } from "./audioWork.js";
import { computerCrowded } from "./computerLoad.js";
import { editorFirst } from "./editorFirst.js";
import { linkedTranscriptId } from "./transcriptReader.js";
import { availableMemory, effectiveRenderLimits } from "./machine.js";
import { fromSameRecording } from "./sameRecording.js";
import { scratchModels, sharedSpeakersSystem } from "../transcribe/speakerCrew.js";
import { speakerGpuRuntime } from "../transcribe/speakerWorker.js";
import { humanDuration } from "../logText.js";
import { availableParallelism, totalmem } from "node:os";

/**
 * Whether speaker analysis runs beside the engine's audio lane instead of taking a turn in it. A dialogue pass's
 * first scan page waits for the whole recording's speakers, and in the lane they waited behind Whisper and then
 * ran alone: on 2026-11-07 two recordings' analyses held a pass's first page for five minutes after its transcript.
 * On the CPU one session of the worker uses two to four threads, and a 58-minute recording took 82 s alone and 83 s beside Whisper,
 * which took 20.2 s alone and 20.9 s beside it (M5 Max, 18 cores, Whisper on the GPU). So with cores to spare it
 * runs at once. A small machine keeps it in the lane, and so does the GPU runtime, which would share the GPU with
 * Whisper and hasn't been measured beside it.
 */
export function speakersRunBeside(cores = availableParallelism(), gpuRuntime = !!speakerGpuRuntime()) {
  return !gpuRuntime && cores >= 12;
}

/**
 * How many recordings are analysed at a time. A pass on a camera and a screen recording needs both, and one after
 * the other the second held the pass's first page: with two 58-minute recordings that page came 142 s after the
 * request, and 99 s with both analysed together (same machine, with the lane's Whisper, alignment and pages running).
 */
export function speakersAtOnce(cores = availableParallelism(), beside = speakersRunBeside(cores)) {
  return beside && cores >= 16 ? 2 : 1;
}

/** What one more session of the two models takes, with room to spare. */
const SESSION_BYTES = 0.6 * 1024 ** 3;

/**
 * How many sessions may work on speakers at once, over every recording (speakerCrew.ts). Each has the four threads an
 * analysis always had from 16 cores up, so that is over half the cores, and 16 of them at most. Fewer cores keep the one
 * session of two threads.
 */
const mostSessions = (cores: number) => cores < 16 ? 1 : Math.min(4, Math.floor(cores / 7));

/**
 * How many sessions an analysis that starts now is shared among, with `running` others under way. One where more would
 * leave the computer low on memory, or it can't say how much is free: a session's memory comes back only when its
 * analysis ends. One too where the library isn't the one the shared work was compared with.
 */
export function speakerSessions(settings: Pick<ServerSettings, "render">, running = 0, { cores = availableParallelism(), available = availableMemory(), memory = totalmem(), system = `${process.platform}-${process.arch}` } = {}) {
  if (available === undefined || system !== sharedSpeakersSystem) return 1;
  let sessions = Math.min(mostSessions(cores), running ? 2 : Infinity);
  while (sessions > 1 && effectiveRenderLimits(settings, { available: available - (sessions - 1) * SESSION_BYTES, memory }).lowMemory) sessions--;
  return sessions;
}

const segmentation = {
  name: "speaker-segmentation-220ad67c.onnx", size: 5992913,
  url: "https://huggingface.co/csukuangfj/sherpa-onnx-pyannote-segmentation-3-0/resolve/9403a6902bb58e3d5ae8c7e77c3422de279db2e0/model.onnx",
  sha256: "220ad67ca923bef2fa91f2390c786097bf305bceb5e261d4af67b38e938e1079",
};
// From a pinned revision, as every model is: sherpa-onnx replaced the file behind its release link on 2026-11-19,
// and the pinned size and hash then refused every fresh download. This revision holds the same bytes as before.
const embedding = {
  name: "speaker-eres2net-1a331345.onnx", size: 39593761,
  url: "https://huggingface.co/csukuangfj/speaker-embedding-models/resolve/0743f301363dec56491a490f6d6cbc9d67f9a3bf/3dspeaker_speech_eres2net_base_sv_zh-cn_3dspeaker_16k.onnx",
  sha256: "1a331345f04805badbb495c775a6ddffcdd1a732567d5ec8b3d5749e3c7a5e4b",
};

/** A transcription job owns this WAV until its speaker analysis settles. */
export interface DecodedRecording {
  wav: string;
  /** The audio the WAV holds. */
  audio?: HeardAudio;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
}

/** What speaker analysis hears: a confirmed three-input recording's mix, or else the track the editor chose. */
function speakerAudio(media: MediaAsset): HeardAudio {
  const roles = media.voiceRoles;
  return roles ? { audioTrack: 3 - (roles.me - 1) - (roles.other - 1) } : heardAudio(media);
}

/** The mix's number names a three-input recording's turns, as it always has. */
const speakerKey = (media: MediaAsset) => media.voiceRoles ? speakerAudio(media).audioTrack : heardAudioKey(heardAudio(media));

const turnsKey = (file: string, info: { size: number; mtimeMs: number; ctimeMs: number }, audioKey: unknown) =>
  createHash("sha256").update(JSON.stringify([speakerTurnCacheVersion, file, info.size, info.mtimeMs, info.ctimeMs, audioKey ?? null])).digest("hex");
const turnsFile = (ctx: Pick<Ctx, "paths">, projectId: string, key: string) => join(ctx.paths.waveforms(projectId), `speakers-${key}.json`);

/** Undefined when the file isn't there or isn't whole. The turns can be found again from the recording. */
async function readTurns(file: string): Promise<SpeakerTurn[] | undefined> {
  try {
    const turns: SpeakerTurn[] = JSON.parse(await readFile(file, "utf8"));
    if (Array.isArray(turns) && turns.every(t => t && Number.isFinite(t.start) && Number.isFinite(t.end) && t.end > t.start && Number.isInteger(t.speaker) && t.speaker >= 0)) return turns;
  } catch { /* Absent or incomplete. */ }
}

/** Where the speaker turns of a recording are saved, named for its file as it is now. Nothing once the file is gone. */
export async function savedSpeakerTurns(ctx: Pick<Ctx, "paths">, projectId: string, media: MediaAsset) {
  const file = await resolveMediaFileAsync(ctx.paths.media(projectId), media);
  const info = file && await stat(file).catch(() => null);
  return file && info ? turnsFile(ctx, projectId, turnsKey(file, info, speakerKey(media))) : undefined;
}

/** Whether a WAV decoded of `decoded` holds what speaker analysis hears. */
export function matchesSpeakerStream(media: MediaAsset, decoded?: HeardAudio) {
  return heardAudioKey(decoded) === heardAudioKey(speakerAudio(media));
}

/** How often a shared analysis is told how much of the computer it may use. */
const SHARE_CHECK_MS = 500;

const SHORT_SEGMENT_ERROR = /this segment is too short/i;
const SHORT_SEGMENT_RETRY_MIN_DURATIONS = [0.5, 1] as const;

/** Backoff between automatic retries of a failed speaker analysis: 5 minutes, 30 minutes, then 6 hours. */
export function speakerRetryDelayMs(failures: number): number {
  if (failures <= 1) return 5 * 60_000;
  if (failures === 2) return 30 * 60_000;
  return 6 * 60 * 60_000;
}

function isShortSegmentError(error: unknown): boolean {
  return SHORT_SEGMENT_ERROR.test(error instanceof Error ? error.message : String(error ?? ""));
}

export class RecordingSpeakers {
  private readonly segmentation: LocalWhisperModel;
  private readonly embedding: LocalWhisperModel;
  private readonly cache = new AnalysisCache<SpeakerTurn[]>(v => v.length * 48, 8 * 1024 * 1024, speakersAtOnce());
  private readonly revisions = new Map<string, Promise<void>>();
  private readonly retryAfter = new Map<string, number>();
  private readonly retryFailures = new Map<string, number>();
  private readonly active = new Map<string, { projectId: string; progress: SpeakerProgress }>();
  /** Analyses asked for and not yet ended, each settled when it ends either way. `priority`: a dialogue pass is waiting for it. */
  private readonly analyses = new Map<Promise<void>, { projectId: string; mediaId: string; priority: boolean }>();
  /** Resolves when the last request has entered the work queue, even if its file was missing. */
  private placed: Promise<void> = Promise.resolve();
  /** The GPU runtime failed an analysis the CPU then finished, so analysis stays on the CPU until the engine restarts. */
  private gpuFailed = false;
  /** Analysis runs beside the audio lane rather than in it. Decided by the machine; tests set it. */
  beside = speakersRunBeside();
  /** How many sessions may work on speakers at once, and what decides how many an analysis starts with. Tests set them. */
  most = mostSessions(availableParallelism());
  sessionsFor = speakerSessions;
  /** Sharing an analysis among sessions failed where the library's own session then finished, so that is used until the engine restarts. */
  private sharingFailed = false;
  /** Analyses shared among sessions now, and how many of those may be at work. */
  private readonly shared = new Map<ChildProcess, { mediaId: string; sessions: number; atWork: number }>();
  private sharing: ReturnType<typeof setInterval> | undefined;
  /** Speaker workers running now, shared or not. */
  private running = 0;
  /** How many of a dialogue pass's requests are waiting for each recording's analysis, by media id. */
  private readonly passWaits = new Map<string, number>();

  constructor(root: string) {
    this.segmentation = new LocalWhisperModel(join(root, "models"), segmentation);
    this.embedding = new LocalWhisperModel(join(root, "models"), embedding);
  }

  /**
   * Tell the shared analyses how many of their sessions may be at work: their part of `mostSessions`, or one, as an
   * analysis always had, while the editor plays, or while the computer is full and nobody waits for the recording.
   */
  private readonly share = () => {
    for (const [child, shared] of this.shared) {
      const back = editorFirst.editorActive() || (computerCrowded() && !this.passWaits.has(shared.mediaId));
      const atWork = back ? 1 : Math.max(1, Math.min(shared.sessions, Math.floor(this.most / this.running)));
      if (atWork === shared.atWork) continue;
      shared.atWork = atWork;
      if (child.connected) child.send({ sessions: atWork }, () => {});
    }
  };

  private startSharing(mediaId: string, sessions: number, child: ChildProcess) {
    this.shared.set(child, { mediaId, sessions, atWork: sessions });
    child.once("close", () => this.stopSharing(child));
    if (!this.sharing) this.sharing = setInterval(this.share, SHARE_CHECK_MS).unref();
    this.share();
  }

  private stopSharing(child: ChildProcess) {
    this.shared.delete(child);
    if (this.shared.size) return;
    clearInterval(this.sharing);
    this.sharing = undefined;
  }

  progressFor(projectId: string): Record<string, SpeakerProgress> {
    return Object.fromEntries([...this.active].filter(([, job]) => job.projectId === projectId)
      .map(([mediaId, job]) => [mediaId, job.progress]));
  }

  /**
   * `priority`: a dialogue pass is waiting for this recording, so it goes ahead of analyses nobody waits for, and a
   * pause of the project's media work doesn't stop it: the editor asked for that pass, and pausing the caching isn't
   * stopping it. That holds for an analysis the pass joined too, such as the one begun with the recording's
   * transcript. One nobody waits for stops with the pause, like the rest of the work Scarlet does unasked.
   */
  async turns(ctx: Ctx, projectId: string, media: MediaAsset, decoded?: DecodedRecording, priority = false): Promise<SpeakerTurn[]> {
    if (priority) this.passWaits.set(media.id, (this.passWaits.get(media.id) ?? 0) + 1);
    const previous = this.placed;
    let placed!: () => void;
    this.placed = new Promise<void>(resolve => { placed = resolve; });
    const analysis = this.analysed(ctx, projectId, media, decoded, priority, previous, placed);
    const ended = analysis.then(() => undefined, () => undefined);
    // Register before the file lookup finishes so dependent work can wait from the instant a pass asks.
    this.analyses.set(ended, { projectId, mediaId: media.id, priority });
    try { return await analysis; }
    finally {
      this.analyses.delete(ended);
      if (priority) {
        const left = this.passWaits.get(media.id)! - 1;
        if (left) this.passWaits.set(media.id, left);
        else this.passWaits.delete(media.id);
      }
    }
  }

  private async analysed(ctx: Ctx, projectId: string, media: MediaAsset, decoded: DecodedRecording | undefined, priority: boolean,
    previous: Promise<void>, placed: () => void): Promise<SpeakerTurn[]> {
    // Queue in request order, even when one lookup fails. Only placement is serialized; workers still run concurrently.
    // Whatever happens before the lookup is placed, the next request is let go: it waits on this one.
    let file: string, info: Stats, pause: AbortSignal, always: AbortSignal;
    try {
      pause = ctx.mediaSignal(projectId);
      // Trash, a quit and a change of the transcription settings stop an analysis whoever waits for it.
      always = AbortSignal.any([ctx.projectSignal(projectId), ctx.repos.settings.transcriptionSignal]);
      await previous;
      if (!priority) pause.throwIfAborted();
      always.throwIfAborted();
      const source = await resolveMediaFileAsync(ctx.paths.media(projectId), media);
      if (!source) throw new Error("Could not find the recording for speaker analysis.");
      file = source;
      info = await stat(file);
    } finally {
      // The synchronous code below calls cache.get before the next request resumes on its microtask.
      placed();
    }
    const audio = speakerAudio(media);
    const key = turnsKey(file, info, speakerKey(media));
    const dir = ctx.paths.waveforms(projectId);
    const saved = turnsFile(ctx, projectId, key);
    const analyse = async (signal: AbortSignal): Promise<SpeakerTurn[]> => {
      signal.throwIfAborted();
      const kept = await readTurns(saved);
      if (kept) return kept;
      const keep = async (turns: SpeakerTurn[]) => {
        const tmp = saved + "." + randomUUID() + ".tmp";
        try {
          await mkdir(dir, { recursive: true });
          await writeFile(tmp, JSON.stringify(turns));
          signal.throwIfAborted();
          await renameWithRetry(tmp, saved, signal);
        } finally { await removeTemporary(tmp); }
        return turns;
      };
      // Who speaks when, by number: no names. Which microphone is whose is the editor's word, and stays in its project.
      const elsewhere = media.voiceRoles ? undefined : await fromSameRecording(ctx, { ...media, projectId }, "speakers", async other => {
        const file = await savedSpeakerTurns(ctx, other.projectId, other);
        return file ? readTurns(file) : undefined;
      });
      signal.throwIfAborted();
      if (elsewhere) return keep(elsewhere);
      await ctx.renders.waitForMediaRoom(projectId, signal);
      const reuse = decoded && decoded.size === info.size && decoded.mtimeMs === info.mtimeMs && decoded.ctimeMs === info.ctimeMs &&
        matchesSpeakerStream(media, decoded.audio);
      const wav = reuse ? decoded.wav : join(ctx.paths.tmp, randomUUID() + ".wav");
      const report = (progress: SpeakerProgress | null) => {
        const previous = this.active.get(media.id)?.progress;
        if (progress && previous?.phase === progress.phase && previous.percent === progress.percent) return;
        if (progress) this.active.set(media.id, { projectId, progress });
        else this.active.delete(media.id);
        ctx.bus.publish({ type: "media.speakerProgress", projectId, active: this.progressFor(projectId) });
      };
      try {
        // Follow the program audio used to transcribe this file. For confirmed
        // three-input recordings, the two isolated microphones identify its mix.
        if (!reuse) {
          report({ phase: "audio" });
          await extractWav(file, wav, { audio, signal, progress: media.duration ? {
            duration: media.duration, onProgress: part => report({ phase: "audio", percent: Math.floor(part * 100) }),
          } : undefined });
        }
        report({ phase: "models" });
        const models = await Promise.all([this.segmentation.get(signal), this.embedding.get(signal)]);
        const args = isSea() ? [] : [fileURLToPath(new URL("../../dist/cli.js", import.meta.url))];
        const diarize = (cpuOnly: boolean, minDurationOn?: number, sessions = 1) => {
          this.running++;
          return run(process.execPath, [
            ...args,
            "diarize-audio",
            wav,
            ...models,
            ...(minDurationOn !== undefined ? [`--min-duration-on=${minDurationOn}`] : []),
            ...(cpuOnly ? ["cpu"] : []),
            ...(sessions > 1 ? [`--sessions=${sessions}`] : []),
          ], {
            signal,
            ...(sessions > 1 && { onStart: (child: ChildProcess) => this.startSharing(media.id, sessions, child) }),
            onMessage: message => {
              const progress = SpeakerProgress.safeParse(message);
              if (progress.success) report(progress.data);
            },
          }).finally(() => { this.running--; });
        };
        const runWithShortSegmentRetry = async (cpuOnly: boolean): Promise<Buffer> => {
          try {
            return await diarize(cpuOnly);
          } catch (error) {
            signal.throwIfAborted();
            if (!isShortSegmentError(error)) throw error;
            let lastError: unknown = error;
            for (const minDurationOn of SHORT_SEGMENT_RETRY_MIN_DURATIONS) {
              ctx.log(`[speakers] ${media.id}: a short speech segment crashed sherpa-onnx; retrying with minDurationOn=${minDurationOn}s`);
              try {
                return await diarize(cpuOnly, minDurationOn);
              } catch (retryError) {
                signal.throwIfAborted();
                if (!isShortSegmentError(retryError)) throw retryError;
                lastError = retryError;
              }
            }
            throw lastError;
          }
        };
        // Speaker analysis is a long local model run. It takes its turn in the engine's audio lane unless the machine
        // has cores for both. It runs on the GPU runtime when one is bundled, and again on the CPU in a fresh worker
        // if that fails.
        const started = Date.now();
        const turn = <T>(job: () => Promise<T>) => this.beside && (priority || this.passWaits.has(media.id) || !computerCrowded())
          ? job() : audioLane(ctx).run({ mediaId: media.id, kind: "speakers" }, signal, job);
        const bytes = await turn(async () => {
          await ctx.renders.waitForMediaRoom(projectId, signal);
          const sessions = this.beside && !this.sharingFailed && !speakerGpuRuntime() ? this.sessionsFor(ctx.settings(), this.running) : 1;
          if (sessions > 1) {
            try { return await diarize(false, undefined, sessions); }
            catch (error) {
              signal.throwIfAborted();
              ctx.log(`[speakers] ${media.id}: an analysis shared among ${sessions} sessions failed and runs again in one: ${(error as Error).message}`);
              // The library's own session decides, retries and errors included.
              const alone = await runWithShortSegmentRetry(false);
              this.sharingFailed = true;
              return alone;
            }
          }
          if (this.gpuFailed || !speakerGpuRuntime()) return runWithShortSegmentRetry(this.gpuFailed);
          try { return await runWithShortSegmentRetry(false); }
          catch (error) {
            signal.throwIfAborted();
            // A short-segment crash is data-dependent in sherpa-onnx, not a GPU runtime failure.
            if (isShortSegmentError(error)) throw error;
            ctx.log(`[speakers] An analysis failed on the GPU runtime and runs again on the CPU: ${(error as Error).message}`);
            // Only the same analysis finishing on the CPU shows the failure was the GPU runtime's. Audio the worker
            // can't read fails there too: that error is thrown, and the next recording tries the GPU runtime again.
            const onCpu = await runWithShortSegmentRetry(true);
            this.gpuFailed = true;
            ctx.log("[speakers] That analysis finished on the CPU, so speaker analysis uses the CPU until Scarlet restarts.");
            return onCpu;
          }
        });
        const turns = numberSpeakers(JSON.parse(bytes.toString()));
        if (Date.now() - started >= 30_000) ctx.log(`[speakers] ${media.id}: analysed in ${humanDuration(Date.now() - started)}`);
        return await keep(turns);
      } finally {
        report(null);
        await Promise.all([!reuse && removeTemporary(wav), ...scratchModels(wav).map(file => removeTemporary(file))]);
      }
    };
    const pauseAbort = new AbortController();
    const stop = () => { if (!this.passWaits.has(media.id)) pauseAbort.abort(pause.reason); };
    if (!priority) {
      pause.addEventListener("abort", stop, { once: true });
      if (pause.aborted) stop();
    }
    const cacheSignal = priority ? always : AbortSignal.any([always, pauseAbort.signal]);
    return this.cache.get(key, async (signal) => {
      // Nobody's to wait for until a pass reads the recording, so it yields to the editor's playback meanwhile.
      return editorFirst.run(() => !this.passWaits.has(media.id) && !audioLane(ctx).focusedOn(media.id), () => analyse(signal));
    }, { priority, signal: cacheSignal }).finally(() => pause.removeEventListener("abort", stop));
  }

  /**
   * Resolves once no analysis a dialogue pass is waiting for is still running. A pass's first scan page of each
   * recording waits for that recording's speakers, and the analysis slows beside other audio work: 15 s alone for
   * ten minutes of audio, 19 to 25 s beside the aligner, and nearly three minutes for a 58-minute recording while a
   * second recording's alignment and pages ran. So a pass's alignment turns and the pages after its first let the
   * speakers finish. Nothing past that first page can be read sooner anyway.
   *
   * That covers the analyses already running for the pass's project too. A pass asks for one recording's pages, then
   * the next one's minutes later, and until it asked, the second recording's analysis ran beside the first one's
   * whole scan: 3 min 24 s for the 58-minute camera recording, whose first page the pass then waited a minute for.
   * An analysis still queued behind others isn't waited for unless a pass asked for it.
   */
  async awaitedByPass(projectId?: string): Promise<void> {
    const asked = () => [...this.analyses].filter(([, a]) => a.priority).map(([ended]) => ended);
    await Promise.all([...asked(), ...[...this.analyses].filter(([, a]) => a.projectId === projectId && this.active.has(a.mediaId)).map(([ended]) => ended)]);
    while (asked().length) await Promise.all(asked());
  }

  /**
   * Start finding a recording's speakers as its transcription starts, when that can run beside it. The analysis
   * needs only the audio, and a pass that begins before the transcript is done finds its first page's speakers ready.
   */
  begin(ctx: Ctx, projectId: string, media: MediaAsset): void {
    if (!this.beside || ctx.settings().transcription.provider === "none" || (!media.hasAudio && media.kind !== "audio")) return;
    const pause = ctx.mediaSignal(projectId);
    void ctx.track(this.turns(ctx, projectId, media).catch(err => {
      if (!pause.aborted && !ctx.mediaSignal(projectId).aborted) ctx.log(`[speakers] ${media.id}: ${err instanceof Error ? err.message : err}`);
    }), projectId);
  }

  /** Publish a new transcript revision so already-open transcript pages refresh.
   * The original text remains available throughout inference and after a failure.
   * A transcript still being aligned is rewritten in place each turn, so its labelled copy waits for the last.
   * `held`: a pause of the project's media work holds the project's transcripts (`transcriptionHeld`), and their
   * labels with them. Paused but not held, a request under way reads these labels, so they are made as a pass's are. */
  ensure(ctx: Ctx, projectId: string, media: MediaAsset, t: Pick<Transcript, "id" | "provider" | "speakerAnalysis" | "speakerSource" | "aligning">, decoded: DecodedRecording | undefined, held: boolean): Promise<void> {
    const canLabel = (transcript: typeof t) => {
      const { provider, elevenLabs } = ctx.settings().transcription;
      return !transcript.aligning && !transcript.speakerSource && transcript.speakerAnalysis?.version !== speakerAnalysisVersion &&
        provider !== "none" && (transcript.provider !== "elevenlabs" || elevenLabs?.labelSpeakers !== false);
    };
    if (!canLabel(t) ||
        (!media.hasAudio && media.kind !== "audio") || held || ctx.projectSignal(projectId).aborted) return Promise.resolve();
    const key = JSON.stringify([projectId, media.id, t.id, speakerKey(media)]);
    const running = this.revisions.get(key);
    if (running) return running;
    if ((this.retryAfter.get(key) ?? 0) > Date.now()) return Promise.resolve();
    const awaited = !!ctx.repos.projects.header(projectId)?.mediaPaused;
    const stop = awaited ? ctx.projectSignal(projectId) : ctx.mediaSignal(projectId);
    const job = ctx.track((async () => {
      const turns = await this.turns(ctx, projectId, media, decoded, awaited);
      ctx.db.transaction(() => {
        const current = ctx.repos.projects.getMedia(media.id);
        if (!current || current.projectId !== projectId || current.path !== media.path || speakerKey(current) !== speakerKey(media)) return;
        if (linkedTranscriptId(ctx, projectId, media.id, current.transcriptId) !== t.id) return;
        const original = ctx.repos.transcripts.get(t.id);
        if (!original || !canLabel(original)) return;
        const annotated = labelTranscript(original, turns);
        const id = newId("trs");
        ctx.repos.transcripts.put({ ...annotated, id, projectId, createdAt: new Date().toISOString() });
        const saved = ctx.repos.projects.putMedia(projectId, { ...current, transcriptId: id }, current.status, current.error);
        ctx.bus.publish({ type: "media.updated", projectId, media: saved });
      }, "immediate")();
      this.retryAfter.delete(key);
      this.retryFailures.delete(key);
    })().catch(err => {
      // A pause can't have stopped an analysis made for a request under way, so its failure is one.
      if (!stop.aborted && !(awaited ? ctx.projectSignal(projectId) : ctx.mediaSignal(projectId)).aborted) {
        const failures = (this.retryFailures.get(key) ?? 0) + 1;
        if (this.retryAfter.size >= 256) {
          const oldest = this.retryAfter.keys().next().value!;
          this.retryAfter.delete(oldest);
          this.retryFailures.delete(oldest);
        }
        this.retryFailures.set(key, failures);
        this.retryAfter.set(key, Date.now() + speakerRetryDelayMs(failures));
        ctx.log(`[speakers] ${media.id}: ${err instanceof Error ? err.message : err}`);
      }
    }).finally(() => this.revisions.delete(key)), projectId);
    this.revisions.set(key, job);
    return job;
  }
}
