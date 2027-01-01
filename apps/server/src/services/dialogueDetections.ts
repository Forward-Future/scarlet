import { elevenLabsWorkspaceRevision, selectedElevenLabsModel } from "../transcribe/elevenlabsSetup.js";
import { labelTranscript, speakerAnalysisVersion, speakerTurnCacheVersion } from "../transcribe/speakerLabels.js";
import { createHash, randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { heardAudio, heardAudioKey, mediaFilePath, removeTemporary, resolveMediaFileAsync, speechActivityOf, speechActivityStart, type HeardAudio } from "@scarlet/render";
import { ELEVENLABS_CONNECTION_CHANGED, ELEVENLABS_RETRY_RECORDING, isHandOff, type DialogueDetections, type ServerSettings } from "@scarlet/shared";
import type { MediaAsset, TimeRange } from "@scarlet/timeline";
import type { Ctx, ProjectWork } from "../context.js";
import { clip, humanDuration, logId, throttledLog } from "../logText.js";
import { badRequest, conflict, notFound } from "../errors.js";
import { UhmDetector } from "../transcribe/uhm.js";
import { elevenLabsTranscriptionIssue, getTranscriptionProvider } from "../transcribe/index.js";
import { readAcousticWindow } from "../transcribe/acousticWords.js";
import { alignmentVersion, readsEnglishSpeech, alignWords } from "../transcribe/wordAlign.js";
import { BUNDLED_WHISPER_CPP, bundledWhisperModel } from "../transcribe/localModel.js";
import { releaseAdapterHash, resolveLocalRuntime, resolvedBinary, type LocalRuntime } from "../transcribe/localRuntime.js";
import { transcriptLanguage } from "./transcriptReader.js";
import { sourceEnergyReader } from "./sourceEnergy.js";
import { otherInputReader } from "./otherInput.js";
import { otherVoiceTurns } from "./otherVoiceTurns.js";
import { appendTaskEvent, editsDialogue, hasTranscript } from "./tasks.js";
import { AnalysisCache } from "./analysisCache.js";
import { askFor, audioLane, pageWhisperLane, whisperLane, type AudioWork } from "./audioWork.js";
import { computerCrowded } from "./computerLoad.js";
import { editorFirst } from "./editorFirst.js";
import { availableMemory, effectiveRenderLimits } from "./machine.js";
import { emissionStore, emissionStorePaths, recordingWav } from "./recordingAudio.js";
import { sharedEmissions } from "./sharedEmissions.js";
import { VERBATIM_PROMPT as verbatim } from "../transcribe/saidWords.js";
import { handOver, SEAM_CONTEXT, segmentsWithin } from "../transcribe/seams.js";
import { alignerHeard, SAMPLE_RATE } from "../transcribe/ctcAlign.js";

/**
 * How a page is read: bump when a change to it should read saved pages again. 2: Whisper and the aligner hear the page
 * with SEAM_CONTEXT either side, and the page keeps the words whose middle is on it (2026-11-18).
 */
const PAGE_READING = 2;

/**
 * From this length a pass's first page is offered to CrisperWhisper's second worker while the first is on the
 * transcript. On an M3 Ultra the page came at 18 s instead of 42 with 5 minutes of speech, at 26 instead of 68 with 10
 * and at 82 instead of 160 with 40, and the words no later (4 s of 93 where the language is set, since the second worker
 * then reads the transcript from the start). With 3 minutes the words came 6 s later: loading a second model slowed the
 * first, which was soon done anyway (medians of three, 2026-12-26).
 */
const FIRST_PAGE_BESIDE_SECONDS = 300;

function onSourceClock(segments: DialogueDetections["segments"], from: number, to: number) {
  const at = (s: number) => Math.min(to, from + Math.max(0, s));
  return segments.map(s => ({ ...s, start: at(s.start), end: at(s.end),
    words: s.words.map(w => ({ ...w, start: at(w.start), end: at(w.end) })) }));
}

async function fileStamp(path: string) {
  const info = await stat(path);
  return [path, info.size, info.mtimeMs, info.ctimeMs];
}

type ScanEdit = { taskId: string; startedAt?: string };

async function localModelIdentity(ctx: Ctx, runtime: LocalRuntime) {
  if (!runtime.binary) throw conflict("transcription_unavailable", runtime.reason ?? "The local transcription runtime is unavailable.");
  const binary = await resolvedBinary(runtime.binary);
  if (!binary) throw conflict("transcription_unavailable", "The local transcription executable could not be found.");
  // Preserve existing Whisper checkpoints. The preset also depends on its adapter script.
  const model = runtime.model ? fileStamp(runtime.model) : runtime.adapterOwnsModel ? "adapter-owned" : `bundled:${bundledWhisperModel.name}`;
  // The bundled executable is identified by the source it is built from: an update installs it again with new file
  // times, and keyed on those, every page saved before the update stopped matching.
  const executable = runtime.bundled ? `bundled:whisper.cpp@${BUNDLED_WHISPER_CPP}` : fileStamp(binary);
  // The preset's adapter comes with the app the same way. By its file times, the 50 pages of a 48-minute recording were
  // read again after every update, five minutes that a pass begun meanwhile waited out (2026-12-14).
  return Promise.all([executable, model,
    ...(runtime.script ? [await releaseAdapterHash(ctx, runtime.script) ?? fileStamp(runtime.script)] : [])]);
}

/** A recognizer can loop over one phrase and hide the words actually spoken. Compare only
 * measured words inside the page itself. The first reading also has context on either side. */
function alignmentOnPage(segments: DialogueDetections["segments"], offset: number, from: number, to: number) {
  let heard = 0, unheard = 0;
  for (const segment of segments) for (const word of segment.words) {
    const at = offset + (word.start + word.end) / 2;
    if (at < from || at >= to) continue;
    const matched = alignerHeard.get(word);
    if (matched === true) heard++;
    if (matched === false) unheard++;
  }
  const words = heard + unheard;
  return { heard, unheard, words, share: words ? unheard / words : 0 };
}
const READ_AGAIN = 0.1;

type ScanWord = DialogueDetections["segments"][number]["words"][number];

/**
 * The words a recording's saved scan pages read, with the stretches the pages cover. Pages overlap: where two do, the
 * earlier page's words run to a word both read near the middle of the overlap and the later page's go on after it
 * (seams.ts), so a word the two pages timed a little differently is neither read twice nor left out. Taking each word
 * from the page it sat furthest inside, by each page's own times, did both: "are", at 175.07 s on one page and 174.83 s
 * on the next, with the overlap's middle at 175, was left out of both. A page inside what earlier pages read adds nothing.
 */
export function wordsFromPages(pages: ReadonlyArray<TimeRange & { words: readonly ScanWord[] }>) {
  const middle = (w: ScanWord) => (w.start + w.end) / 2;
  let words: ScanWord[] = [], reach = -Infinity;
  for (const p of [...pages].sort((a, b) => a.start - b.start || b.end - a.end)) {
    if (p.end <= reach) continue;
    const own = p.words.filter(w => w.end > w.start && middle(w) >= p.start && middle(w) < p.end).sort((a, b) => a.start - b.start);
    if (p.start >= reach) words.push(...own);
    else {
      const { last, first } = handOver(words, own, (p.start + reach) / 2);
      words = [...words.slice(0, last + 1), ...own.slice(first)];
    }
    reach = p.end;
  }
  const covered: TimeRange[] = [];
  for (const p of [...pages].sort((a, b) => a.start - b.start)) {
    const last = covered.at(-1);
    if (last && p.start <= last.end) last.end = Math.max(last.end, p.end);
    else covered.push({ start: p.start, end: p.end });
  }
  return { words, covered };
}

const detectors = new WeakMap<Ctx, ReturnType<typeof dialogueDetector>>();

/** The engine's one detector, so a scan started ahead of a pass and the pass's own calls share pages under way. */
export function sharedDialogueDetector(ctx: Ctx) {
  let detector = detectors.get(ctx);
  if (!detector) detectors.set(ctx, detector = dialogueDetector(ctx));
  return detector;
}

/** First-cut-only evidence, kept separate from the editor's transcript and captions. */
export function dialogueDetector(ctx: Ctx) {
  const uhm = new UhmDetector(join(ctx.paths.root, "models"));
  /** The other voice's input fails the same way on every page of a recording: logged once a minute for each. */
  const voiceRoleFailures = throttledLog(line => ctx.log(line));
  // SQLite owns completed pages. Share in-flight work and run one cold window at a time.
  const acousticWindows = new AnalysisCache<DialogueDetections>(() => 0, 0, 1);
  /** The pages CrisperWhisper's second worker reads (`scanAhead`), one at a time too. No other page waits for them here. */
  const besideWindows = new AnalysisCache<DialogueDetections>(() => 0, 0, 1);
  const keptWindows = new AnalysisCache<DialogueDetections>(r => r.segments.reduce((n, s) => n + 100 * s.words.length, 0), 2 * 1024 * 1024);
  /** `work`: the page's place in the audio lanes, while it is analysed. */
  type Page = { analyzed: Promise<DialogueDetections>; ready: Promise<DialogueDetections>; work?: AudioWork };
  const pending = new Map<string, Page>();
  /** Recordings being read ahead of any pass, by project and recording. */
  const readingAhead = new Set<string>();
  const unalignedPages = new WeakSet<DialogueDetections>();
  /** Too little memory for CrisperWhisper's second worker. */
  const lowOnMemory = () => availableMemory() !== undefined && effectiveRenderLimits(ctx.settings()).lowMemory;
  function scanEdit(projectId: string, taskId: string, startedAt?: string): ScanEdit {
    const owner = ctx.repos.tasks.get(taskId);
    // A request sent about a point is a note and one sent back is a revision. Both edit, as a whole request does, and a hand-off does a request's cutting, so it scans as the request would.
    if (!owner || owner.projectId !== projectId || !(editsDialogue(owner.kind) || isHandOff(owner))) throw notFound("edit in this project");
    return { taskId, startedAt: startedAt ?? owner.startedAt };
  }
  function activeEdit(edit: ScanEdit) {
    const task = ctx.repos.tasks.get(edit.taskId);
    if (task && task.startedAt === edit.startedAt && (task.state === "claimed" || task.state === "running")) return task;
  }
  /**
   * What stops a page besides its transcription settings. A page a running edit asked for goes on while the project's
   * media work is paused: the editor asked for that edit, and pausing the caching isn't stopping it. It ends when the
   * edit does, or when the project goes to Trash. A page no edit asked for stops with the pause, like the rest of the
   * work Scarlet does unasked.
   */
  const stops = (projectId: string, edit?: ScanEdit) => edit ? ctx.projectSignal(projectId) : ctx.mediaSignal(projectId);
  /** What a page hears: the input a pass names for a voice of its own, or else the track the editor chose. */
  const pageAudio = (media: MediaAsset, stream: number | undefined): HeardAudio => stream ? { audioTrack: stream } : heardAudio(media);
  async function sourceFile(projectId: string, media: MediaAsset, to: number) {
    if (media.kind !== "audio" && !media.hasAudio) throw badRequest("no_audio", "Choose a source with dialogue.");
    if (!media.duration || to > media.duration + 0.000001) throw badRequest("outside_media", "Window exceeds source duration.");
    const file = await resolveMediaFileAsync(ctx.paths.media(projectId), media);
    if (!file) throw notFound("source file");
    return file;
  }
  async function cachedSpeech(projectId: string, media: MediaAsset, file: string, from: number, to: number,
    stream: number | undefined, defaultLanguage: string | undefined): Promise<DialogueDetections | undefined> {
    const language = transcriptLanguage(ctx, projectId, media) || defaultLanguage;
    if (language !== "auto" && !readsEnglishSpeech(language)) return;
    const imported = mediaFilePath(ctx.paths.media(projectId), media);
    for (const path of await emissionStorePaths(ctx, projectId, file, imported, pageAudio(media, stream))) {
      const words = await readAcousticWindow(path, from, to);
      if (words) return { acoustic: [], segments: words.length ? [{
        id: "kept", start: from, end: to, text: words.map(w => w.text).join(" "), words,
      }] : [] };
    }
  }
  async function source(projectId: string, media: MediaAsset, to: number, settings: ServerSettings["transcription"]) {
    if (settings.provider === "none") throw conflict("transcription_unavailable", "Transcription isn't available in this build of Scarlet.");
    const file = await sourceFile(projectId, media, to);
    // Bump the format for changes to the bundled models, prompt, VAD or detection algorithm.
    const runtime = settings.provider === "whispercpp" ? resolveLocalRuntime(ctx, settings) : undefined;
    const model = settings.provider === "elevenlabs"
      ? [settings.provider, selectedElevenLabsModel(ctx, settings)?.id, settings.elevenLabs?.secondaryLanguages, settings.elevenLabs?.keyterms]
      : runtime ? await localModelIdentity(ctx, runtime) : ["openai", settings.openaiModel];
    const identity = [await fileStamp(file), ...model];
    const heard = heardAudioKey(heardAudio(media));
    // The file's path, size and times identify it. Its content hash is finished in the background after import, so a
    // page saved before then would stop matching once it lands and be analyzed again. Pages saved under the hash
    // (`legacy`) still read.
    const print = (hash: string | undefined) => createHash("sha256").update(JSON.stringify([1, PAGE_READING, speakerTurnCacheVersion, speakerAnalysisVersion,
      identity, hash, media.voiceRoles, settings.language, verbatim, alignmentVersion,
      // A page heard on a track the editor chose is that track's. The first track's pages keep the name they had.
      ...heard === null ? [] : [heard]])).digest("hex");
    const fingerprint = print(undefined);
    const legacy = media.hash ? print(media.hash) : fingerprint;
    return { file, fingerprint, legacy, runtime };
  }

  async function checkpoints(projectId: string, media: MediaAsset, from: number, to: number, settings = ctx.settings().transcription) {
    const { fingerprint, legacy } = await source(projectId, media, to, settings);
    return ctx.db.prepare(`SELECT DISTINCT start, end FROM dialogue_scan_pages
      WHERE media_id = ? AND fingerprint IN (?, ?) AND start >= ? AND end <= ? ORDER BY start, end`)
      .all(media.id, fingerprint, legacy, from, to) as TimeRange[];
  }

  // Bind every page of a scan to the sign-in that authorized its first page. A sign-in can change
  // in another engine without a settings update, including while this engine is reading from disk.
  function scanPolicy() {
    const policy = ctx.repos.settings.transcriptionPolicy();
    return { ...policy, workspaceRevision: policy.settings.provider === "elevenlabs" ? elevenLabsWorkspaceRevision(ctx) : undefined };
  }

  /** `beside`: the page is read by a second worker, while the first reads one before it. */
  async function openPage(projectId: string, media: MediaAsset, from: number, to: number, edit?: ScanEdit,
    policy = scanPolicy(), keptSide?: { audioStream?: number; cachedOnly?: true }, beside = false): Promise<Page> {
    const signal = AbortSignal.any([stops(projectId, edit), policy.signal]);
    signal.throwIfAborted();
    if (edit && !activeEdit(edit)) throw conflict("edit_inactive", "This edit is no longer running.");
    if (keptSide?.cachedOnly) {
      // Never reuse a transcribed reading. A missing emissions window may be filled between checks.
      const file = await sourceFile(projectId, media, to);
      const ready = ctx.track(cachedSpeech(projectId, media, file, from, to, keptSide.audioStream, policy.settings.language)
        .then(result => result ?? { acoustic: [], segments: [], keptSideUnavailable: true as const }), projectId);
      return { analyzed: ready, ready };
    }
    const { file, fingerprint, legacy, runtime } = await source(projectId, media, to, policy.settings);
    const params = [media.id, fingerprint, from, to];
    const saved = keptSide ? undefined : ctx.db.prepare(`SELECT result FROM dialogue_scan_pages
      WHERE media_id = ? AND fingerprint IN (?, ?) AND start = ? AND end = ? ORDER BY fingerprint = ? DESC LIMIT 1`)
      .get(media.id, fingerprint, legacy, from, to, fingerprint) as { result: string } | undefined;
    if (saved) {
      const ready = Promise.resolve(JSON.parse(saved.result) as DialogueDetections);
      return { analyzed: ready, ready };
    }
    // A cancelled edit cannot authorize another edit's upload. Completed pages remain shared. A page an edit asked for
    // is kept apart from one nobody asked for, which the pause stops.
    const cloud = policy.settings.provider !== "whispercpp";
    const key = JSON.stringify([...params, keptSide, ...(cloud ? [policy.revision, policy.workspaceRevision, edit] : [!!edit])]);
    const existing = pending.get(key);
    if (existing) return existing;
    // A local page read ahead of any pass is the page the pass would read: the pass waits for that one, asking for the
    // recording's speakers as its own page would, and reads the page itself only if that one stops, as the pause stops it.
    const ahead = edit && !cloud ? pending.get(JSON.stringify([...params, keptSide, false])) : undefined;
    if (ahead) {
      void ctx.track(ctx.speakers.turns(ctx, projectId, media, undefined, true).catch(error => {
        if (!ctx.mediaSignal(projectId).aborted) ctx.log(`[dialogue] speaker-turns-failed media=${logId(media.id)} project=${logId(projectId)} ${error instanceof Error ? error.message : String(error)}`);
      }), projectId);
      const ready = ahead.ready.catch(() => openPage(projectId, media, from, to, edit, policy, keptSide).then(page => page.ready));
      return { analyzed: ready, ready, work: ahead.work };
    }
    const provider = getTranscriptionProvider(ctx, undefined, policy, runtime);
    if (provider && provider.workspaceRevision !== policy.workspaceRevision) {
      throw conflict(ELEVENLABS_CONNECTION_CHANGED, ELEVENLABS_RETRY_RECORDING);
    }
    if (!provider) {
      const issue = policy.settings.provider === "elevenlabs" ? elevenLabsTranscriptionIssue(ctx)
        : policy.settings.provider === "openai" ? "Set OPENAI_API_KEY to use OpenAI for dialogue scans."
          : "The local transcription runtime is unavailable.";
      throw conflict("transcription_unavailable", issue ?? "Transcription is unavailable.");
    }
    if (edit && policy.workspaceRevision) {
      // The edit may request the next page through a different engine, separately from its original scan.
      const attempt = [edit.taskId, edit.startedAt ?? ""];
      const bound = ctx.db.prepare("SELECT workspace FROM dialogue_scan_workspaces WHERE task_id=? AND started_at=?");
      const workspace = () => (bound.get(...attempt) as { workspace: string } | undefined)?.workspace;
      const original = workspace();
      if (!original) ctx.db.prepare("INSERT OR IGNORE INTO dialogue_scan_workspaces (task_id, started_at, workspace) VALUES (?, ?, ?)")
        .run(...attempt, policy.workspaceRevision);
      if ((original ?? workspace()) !== policy.workspaceRevision) throw conflict(ELEVENLABS_CONNECTION_CHANGED, ELEVENLABS_RETRY_RECORDING);
    }
    function checkCloudAuthorization() {
      // Refresh durable state: another engine may have revoked consent, trashed or paused the project, or cancelled this attempt.
      ctx.settings();
      signal.throwIfAborted();
      stops(projectId, edit).throwIfAborted();
      if (policy.workspaceRevision && elevenLabsWorkspaceRevision(ctx) !== policy.workspaceRevision) {
        throw conflict(ELEVENLABS_CONNECTION_CHANGED, ELEVENLABS_RETRY_RECORDING);
      }
      if (edit && !activeEdit(edit)) throw conflict("edit_inactive", "This edit is no longer running.");
    }
    const transcribeWindow = async (wav: string, prompt?: string, only: { ahead?: "second"; signal?: AbortSignal } = {}) => {
      const input = { path: wav, tmpDir: ctx.paths.tmp, dialogueWindow: { prompt }, signal, ...(beside && { ahead: true }), ...only };
      if (!cloud) return provider.transcribe(input);
      const revoked = new AbortController();
      const timer = setInterval(() => {
        try { checkCloudAuthorization(); } catch (err) { revoked.abort(err); }
      }, 250);
      try {
        return await provider.transcribe({ ...input, signal: AbortSignal.any([signal, revoked.signal]), beforeUpload: checkCloudAuthorization });
      } finally { clearInterval(timer); }
    };
    // Each page takes its turn in the engine's audio lane, so a page never runs beside a transcript. Where Whisper
    // shares that lane, the page's detectors and its word alignment are one turn: taken separately, a turn of the
    // transcript's alignment ran between them, and again before the next page.
    // Where Whisper has a lane of its own, the page's Whisper runs there while the other lane detects fillers and
    // speech, and its words are aligned in a second turn once both are in. A turn of the transcript's alignment in
    // between is no loss: it saves the emissions this page's alignment then reads.
    const work: AudioWork = { mediaId: media.id, kind: "page" };
    const lane = audioLane(ctx);
    const local = !cloud;
    // Once the recording has its words, a page a pass asked for reads its minute beside the transcript's reread
    // (pageWhisperLane). Before then it waits for the transcript's Whisper, as a page read ahead of any pass always
    // does: read beside it, the first page came no sooner, and the words 2 to 3 s later. CrisperWhisper's is offered to
    // its second worker meanwhile (`readWords`).
    const whisper = local ? (beside || edit && hasTranscript(ctx, media.id) ? pageWhisperLane : whisperLane)(ctx, provider.separateWhisperLane) : undefined;
    const inLane = <T>(job: () => Promise<T>) => lane.run(work, signal, job);
    const inWhisperLane = <T>(job: () => Promise<T>, until = signal) => {
      if (!whisper) return job();
      // CrisperWhisper's second worker may be reading a page ahead in the page lane, and may first have to load its
      // model. A pass's page doesn't wait for that one while the first worker is free.
      const first = provider.separateWhisperLane === "crisperwhisper" && !beside ? whisperLane(ctx, provider.separateWhisperLane) : whisper;
      return (first.idle ? first : whisper).run(work, until, job);
    };
    // A pass's first page is what its editor waits for, and it waited behind the whole transcript while CrisperWhisper's
    // second worker had nothing to read. So that worker is asked for it while it waits for its turn as before. It keeps
    // that place until it has been read, and at its turn the first worker reads it whatever the second is doing: with
    // no second worker to be had, or one that fails, it is read when it always was. Only the first page: with every
    // page read there the words came later, since the second worker reads the transcript too.
    const firstPage = from === 0 && (media.duration ?? 0) >= FIRST_PAGE_BESIDE_SECONDS && !!edit && !keptSide && !beside
      && provider.separateWhisperLane === "crisperwhisper" && !hasTranscript(ctx, media.id);
    const readWords = async (wav: string, prompt?: string) => {
      if (!firstPage || lowOnMemory()) return inWhisperLane(() => transcribeWindow(wav, prompt));
      const turn = new AbortController(), read = new AbortController();
      const wanted = AbortSignal.any([signal, read.signal]);
      const inTurn = inWhisperLane(() => {
        turn.abort();
        return transcribeWindow(wav, prompt, { signal: wanted });
      }, wanted);
      inTurn.catch(() => {});
      const early = turn.signal.aborted ? undefined
        : await transcribeWindow(wav, prompt, { ahead: "second", signal: AbortSignal.any([signal, turn.signal]) }).catch(() => undefined);
      if (!early) return inTurn;
      read.abort();
      ctx.log(`[dialogue] first page read beside the transcript media=${logId(media.id)}`);
      return early;
    };
    // Only the read-ahead opens a page nobody waits for. Whoever does wait for one says so (`detect`).
    const kind: ProjectWork = edit || keptSide ? "work" : "unasked";
    const analyzed = ctx.track((keptSide ? keptWindows : beside ? besideWindows : acousticWindows).get(key, async () => {
      signal.throwIfAborted();
      const stream = keptSide?.audioStream;
      if (keptSide) {
        const measured = await cachedSpeech(projectId, media, file, from, to, stream, policy.settings.language);
        if (measured) return measured;
      }
      const wav = join(ctx.paths.tmp, randomUUID() + ".wav"), heard = join(ctx.paths.tmp, randomUUID() + ".wav");
      // The page's minute, its speech detection and any emissions its alignment lacks all come from one decode of
      // the recording, shared with the pages before and after it.
      const recording = await recordingWav(ctx, projectId, media.id, file, signal, pageAudio(media, stream));
      const hasWindowSamples = (samples: number, start: number, end: number) =>
        samples === 0 || (Math.round(start * SAMPLE_RATE) < samples && Math.round(end * SAMPLE_RATE) > Math.round(start * SAMPLE_RATE));
      try {
        if (!hasWindowSamples(recording.samples, from, to)) {
          return keptSide ? { acoustic: [], segments: [] } : { segments: [], acoustic: [], speechActivity: [] };
        }
        await recording.writeWindow(wav, from, to);
        if (keptSide) {
          const speech = await inWhisperLane(() => transcribeWindow(wav));
          return { acoustic: [], segments: onSourceClock(speech.segments, from, to) };
        }
        // Whisper and the aligner hear the page with audio either side, so the page's first and last words are read with
        // what came before and after them: at a hard edge Whisper finished a sentence cut off mid-word with a full stop
        // and rebuilt the next page's first word from half a syllable, and a pass read the two as a retake (seams.ts).
        // The page keeps the words whose middle is on it; the next page, which overlaps it, has the rest.
        const readFrom = Math.max(0, from - SEAM_CONTEXT), readTo = Math.max(to, Math.min(recording.samples / SAMPLE_RATE, to + SEAM_CONTEXT));
        await recording.writeWindow(heard, readFrom, readTo);
        const detectors = () => Promise.allSettled([uhm.detect(wav, from, signal),
          recording.pcm(speechActivityStart(from), to).then(pcm => speechActivityOf(pcm, speechActivityStart(from), from, to))]);
        type Speech = Awaited<ReturnType<typeof transcribeWindow>>;
        const align = async (speech: PromiseSettledResult<Speech>, [acoustic, activity]: Awaited<ReturnType<typeof detectors>>, at = { wav: heard, from: readFrom, to: readTo }) => {
          signal.throwIfAborted();
          if (speech.status === "rejected") throw speech.reason;
          if (acoustic.status === "rejected") throw acoustic.reason;
          if (activity.status === "rejected") throw activity.reason;
          // Whisper word times run 100-300 ms off; refine them against the audio before any edge uses them. The
          // model's output for this audio is the recording's: what its transcript's alignment has saved is read, and
          // the rest is inferred from the whole recording's decode and saved for the transcript.
          try {
            const emissions = { file: await emissionStore(ctx, projectId, file, pageAudio(media, stream)), offset: at.from, duration: at.to - at.from,
              shared: sharedEmissions(ctx, projectId, media.id, file, pageAudio(media, stream)), wav: async () => recording.wav };
            const words = await alignWords(ctx, at.wav, speech.value.segments, { language: speech.value.language ?? policy.settings.language, signal, emissions });
            return { acoustic, activity, words, unaligned: false };
          } catch (err) {
            signal.throwIfAborted();
            ctx.log(`[dialogue] word alignment unavailable for ${media.id} ${from}-${to}: ${(err as Error).message}`);
            return { acoustic, activity, words: speech.value.segments, unaligned: true };
          }
        };
        const settled = <T>(job: Promise<T>): Promise<PromiseSettledResult<T>> =>
          job.then(value => ({ status: "fulfilled" as const, value }), reason => ({ status: "rejected" as const, reason }));
        let page: Awaited<ReturnType<typeof align>>;
        if (whisper && whisper !== lane) {
          const [speech, detected] = await Promise.all([settled(readWords(heard, verbatim)), inLane(detectors)]);
          page = await inLane(() => align(speech, detected));
        } else {
          page = await inLane(async () => {
            const [speech, detected] = await Promise.all([settled(transcribeWindow(heard, verbatim)), detectors()]);
            return align(speech, detected);
          });
        }
        let read = { from: readFrom, to: readTo };
        const first = alignmentOnPage(page.words, readFrom, from, to);
        if (first.words && !first.heard && !page.activity.value.length) {
          // Nobody speaks on the page and none of its words is in the audio: over silence the recognizer makes them up.
          // A screen recording's silent minutes each read 110 words of one looped phrase, and were read twice for it
          // (2026-12-15).
          page = { ...page, words: [] };
        } else if (first.share > READ_AGAIN && (readFrom !== from || readTo !== to)) {
          // Try the page alone once. A failed, unmeasured or nearly empty retry must not erase a useful reading.
          const speech = await settled(readWords(wav, verbatim));
          const again = speech.status === "fulfilled" && speech.value.segments.length
            ? await inLane(() => align(speech, [page.acoustic, page.activity], { wav, from, to })) : undefined;
          signal.throwIfAborted();
          const second = again && alignmentOnPage(again.words, from, from, to);
          const better = second && second.heard > 0 && second.heard >= first.heard && second.share < first.share;
          if (again && better) { page = again; read = { from, to }; }
          ctx.log(`[dialogue] page read again media=${logId(media.id)} ${from}-${to}: ${first.unheard} of ${first.words} words weren't in the audio${second ? `, then ${second.unheard} of ${second.words}` : ""}${better ? "" : "; kept the first reading"}`);
        }
        const { acoustic, activity, words, unaligned } = page;
        const segments = segmentsWithin(onSourceClock(words, read.from, read.to), from, to);
        const result: DialogueDetections = { segments, acoustic: acoustic.value, speechActivity: activity.value };
        if (unaligned) unalignedPages.add(result);
        if (media.voiceRoles) {
          try {
            const measured = await sourceEnergyReader(ctx).energy(file, from, to, signal);
            const roles = media.voiceRoles;
            if (measured.mix === roles.me - 1 || measured.mix === roles.other - 1) throw new Error("The source layout conflicts with its saved roles.");
            const turns = otherVoiceTurns(measured.energy, roles, from, to);
            result.otherVoiceTurns = [];
            if (turns.length) {
              // The other voice's minute comes from one decode of its track, shared with the pages before and after it,
              // as the page's own does: cut from the source, each page of a long recording took ffmpeg most of a second.
              const other = await recordingWav(ctx, projectId, media.id, file, signal, { audioTrack: roles.other - 1 });
              const otherHasAudio = hasWindowSamples(other.samples, from, to);
              try { if (otherHasAudio) await other.writeWindow(wav, from, to); } finally { other.release(); }
              const words = otherHasAudio ? (await readWords(wav)).segments.flatMap(s => s.words) : [];
              result.otherVoiceTurns = turns.map(turn => ({ ...turn, text: words.filter(w => {
                const mid = from + (w.start + w.end) / 2;
                return mid >= turn.start - .12 && mid < turn.end + .12;
              }).map(w => w.text).join(" ") }));
            }
          } catch (err) {
            signal.throwIfAborted();
            voiceRoleFailures(media.id, `[dialogue] ${media.id} ${from}-${to}: couldn't read the other voice's input: ${clip(err instanceof Error ? err.message : String(err))}`);
            result.voiceRoleIssue = (err as Error).message;
          }
        }
        return result;
      } finally {
        recording.release();
        await Promise.all([removeTemporary(wav), removeTemporary(heard)]);
      }
    }, { signal }), projectId, kind);
    // A cut reads only its surviving words. Its short window is never a completed dialogue-scan page.
    if (keptSide) return { analyzed, ready: analyzed, work };
    // The expensive window detectors share one worker. Whole-recording speaker
    // matching runs independently so the next window can start before labels arrive.
    const speakers = ctx.track(ctx.speakers.turns(ctx, projectId, media, undefined, !!edit), projectId, kind);
    const ready = ctx.track(analyzed.then(async result => {
      try {
        const turns = await speakers;
        const windowTurns = turns.filter(t => t.end > from && t.start < to)
          .map(t => ({ ...t, start: Math.max(from, t.start), end: Math.min(to, t.end) }));
        result.speakerTurns = windowTurns.filter(t => t.speaker > 0);
        result.segments = labelTranscript({ id: "window", mediaId: media.id, segments: result.segments }, windowTurns).segments;
      } catch (err) {
        signal.throwIfAborted();
        result.speakerIssue = (err as Error).message;
      }
      signal.throwIfAborted();
      if (cloud) checkCloudAuthorization();
      // Unaligned pages are served but not saved, so a later scan retries alignment.
      if (!result.speakerIssue && !result.voiceRoleIssue && !unalignedPages.has(result)) {
        ctx.db.prepare("INSERT OR IGNORE INTO dialogue_scan_pages (media_id, fingerprint, start, end, result) VALUES (?, ?, ?, ?, ?)")
          .run(...params, JSON.stringify(result));
      }
      return result;
    }).finally(() => pending.delete(key)), projectId, kind);
    const page = { analyzed, ready, work };
    pending.set(key, page);
    return page;
  }

  /**
   * A page of a recording with a mix and two isolated inputs also says what sounded on the input the dialogue isn't
   * on. Editor-confirmed voice inputs have said so already, with that input transcribed by itself. This reading is
   * added to the page as it is served, saved pages included, and costs one short decode of the page's audio.
   */
  async function withOtherInput(projectId: string, media: MediaAsset, from: number, to: number, result: DialogueDetections): Promise<DialogueDetections> {
    if (result.otherVoiceTurns) return result;
    try {
      const sound = await otherInputReader(ctx).pageSound(projectId, media, from, to, result.segments.flatMap(s => s.words));
      return sound ? { ...result, otherVoiceTurns: sound } : result;
    } catch (err) {
      ctx.projectSignal(projectId).throwIfAborted();
      ctx.log(`[media] ${media.id} couldn’t read which input sounded between ${from} and ${to} s: ${(err as Error).message}`);
      return result;
    }
  }

  async function detect(projectId: string, media: MediaAsset, from: number, to: number, taskId?: string, startedAt?: string, keptSide?: { audioStream?: number; cachedOnly?: true }) {
    const page = await openPage(projectId, media, from, to, taskId ? scanEdit(projectId, taskId, startedAt) : undefined, undefined, keptSide);
    // The request's tool call waits on this page now, also when the background scan queued it first.
    if (taskId && page.work) askFor(ctx, page.work);
    const result = await ctx.track(page.ready, projectId);
    return keptSide ? result : withOtherInput(projectId, media, from, to, result);
  }
  // The engine owns the requested range. A slow reader or an MCP timeout does
  // not stall the next page. Foreground requests join the same detector window.
  /**
   * Scans under way, by edit and range. `announce` makes one started ahead of the pass's own call report its pages, and
   * `drop` ends one the pass didn't ask for after the page it is on.
   */
  type Scan = { edit: string; mediaId: string; announce(): void; drop(): void; done: Promise<void> };
  const activeScans = new Map<string, Scan>();
  /**
   * Scan `from`–`end` of a recording in the background for an edit. `announced`: the pass asked for this range, so the
   * scan reports each page it reads to the run. One started ahead of the pass's call (`prefetch`) reports nothing until
   * the pass asks for the same range, and then reports what it has read so far: what the pass doesn't read isn't shown
   * as read.
   */
  async function scanRange(projectId: string, media: MediaAsset, from: number, end: number, taskId: string, startedAt: string | undefined, announced: boolean, policy = scanPolicy()) {
    const edit = scanEdit(projectId, taskId, startedAt);
    const signal = AbortSignal.any([stops(projectId, edit), policy.signal]);
    function currentEdit() {
      if (signal.aborted) return;
      return activeEdit(edit);
    }
    if (!currentEdit()) throw conflict("edit_inactive", "This edit is no longer running.");
    const saved = await checkpoints(projectId, media, from, end, policy.settings);
    const key = JSON.stringify([taskId, edit.startedAt, media.id, from, end, policy.revision, policy.workspaceRevision]);
    const active = activeScans.get(key);
    if (active) {
      if (announced) active.announce();
      return { saved, done: active.done, dropped: () => false };
    }
    // The pass reads another range of a recording read ahead from its start: what it asks for has the lane.
    if (announced) {
      for (const other of activeScans.values()) if (other.edit === edit.taskId && other.mediaId === media.id) other.drop();
    }
    const pages = new Map(saved.map(page => [page.start, page.end]));
    let dropped = false;
    // Pages read before the pass asked, reported once it does.
    const unreported: Array<{ from: number; to: number }> = [];
    function report(page: { from: number; to: number }) {
      const task = currentEdit();
      if (!task) return;
      if (!announced) { unreported.push(page); return; }
      appendTaskEvent(ctx, task, { type: "log", text: `Dialogue scan · ${media.name}`,
        data: { kind: "editor_progress", scanPage: { mediaId: media.id, ...page, end } } });
    }
    const announce = () => {
      if (announced) return;
      announced = true;
      for (const page of unreported.splice(0)) report(page);
    };
    // While the pass reads this recording, its transcript, speakers and pages go ahead of other audio work.
    const unfocus = audioLane(ctx).focus(media.id);
    async function scan() {
      // Bound the pages waiting for recording-wide speaker labels. Log only
      // fully labeled windows, including when the foreground reader joins one.
      const labeling = new Set<Promise<void>>();
      let failure: Error | undefined;
      /** The scan has analysed a page and seen it labelled, so later pages run ahead of their labels. */
      let ahead = false;
      const began = Date.now();
      let read = 0, reused = 0, stoppedEarly = false;
      try {
        for (let start = from; start < end;) {
          const to = Math.min(end, start + 60);
          if (pages.get(start) !== to) {
            if (failure || dropped || !currentEdit()) { stoppedEarly = true; break; }
            const page = await openPage(projectId, media, start, to, edit, policy);
            read++;
            const pageStart = start;
            const reported = page.ready.then(result => {
              if (!currentEdit() || failure) return;
              if (result.speakerIssue || result.voiceRoleIssue) throw new Error(result.speakerIssue || result.voiceRoleIssue);
              report({ from: pageStart, to });
            }).catch(err => { failure = err instanceof Error ? err : new Error(String(err)); });
            labeling.add(reported);
            void reported.then(() => labeling.delete(reported));
            await page.analyzed;
            // No page can be read before the recording's speakers are known, and their analysis runs slower beside
            // page after page of Whisper and alignment: a pass's first page came at 48 to 53 s instead of 25 to 37 s.
            // So the scan goes no further than its first page until that page has its labels, and until the speakers
            // of the other recordings the pass reads are in too (RecordingSpeakers.awaitedByPass).
            if (!ahead) {
              await reported;
              if (ctx.speakers.beside) await ctx.speakers.awaitedByPass(projectId);
            }
            ahead = true;
            if (labeling.size >= 64) await Promise.race(labeling);
          } else reused++;
          if (to === end) break;
          start = to - 2;
        }
      } finally { await Promise.all(labeling); }
      if (failure) throw failure;
      // One line a scan: how much was read now and how much was saved already.
      if (read) ctx.log(`[dialogue-scan] ${media.id}${announced ? "" : " (ahead of the pass)"}: ${taskId} read ${read} page${read === 1 ? "" : "s"} in ${humanDuration(Date.now() - began)}, ${reused} saved already${stoppedEarly ? "; stopped early" : ""}`);
    }
    const done = ctx.track(scan().catch(err => {
      const task = currentEdit();
      ctx.log(`[dialogue-scan] ${media.id}${announced ? "" : " (ahead of the pass)"}: ${(err as Error).message}`);
      if (task && announced) {
        appendTaskEvent(ctx, task, { type: "log", text: "The background dialogue scan paused. Completed sections are saved.",
          data: { kind: "editor_progress" } });
      }
    }).finally(() => { activeScans.delete(key); unfocus(); }), projectId);
    activeScans.set(key, { edit: edit.taskId, mediaId: media.id, announce, done, drop: () => { if (!announced) dropped = true; } });
    return { saved, done, dropped: () => dropped };
  }
  async function start(projectId: string, media: MediaAsset, from: number, end: number, taskId: string, startedAt?: string) {
    return (await scanRange(projectId, media, from, end, taskId, startedAt, true)).saved;
  }
  /**
   * Read these recordings' pages for a dialogue pass that has just been claimed, before its first `dialogue_scan`
   * asks: each recording's first page waited 25 to 80 s for its speakers once the pass asked. The scan is the one
   * that call starts, over the whole recording from its start, so the call joins it and reuses its pages. Recordings
   * are read one at a time, in the order given, as a pass reads them, so the first has the lane to itself. Once the
   * pass reads a recording some other way than from its start, it reads by a plan of its own, and the rest wait for it.
   */
  async function prefetch(projectId: string, recordings: MediaAsset[], taskId: string, startedAt?: string) {
    const policy = scanPolicy();
    for (const media of recordings) {
      if (!media.duration) continue;
      const { done, dropped } = await scanRange(projectId, media, 0, media.duration, taskId, startedAt, false, policy);
      await done;
      if (dropped()) return;
    }
  }
  /**
   * What the pages saved for a recording under the current settings read between `from` and `to`, without reading
   * any more: the verbatim words a pass saw, where the transcript tidies a restart away.
   */
  async function savedWords(projectId: string, media: MediaAsset, from: number, to: number) {
    const { fingerprint, legacy } = await source(projectId, media, media.duration ?? to, ctx.settings().transcription);
    const rows = ctx.db.prepare(`SELECT start, end, result FROM dialogue_scan_pages
      WHERE media_id = ? AND fingerprint IN (?, ?) AND end > ? AND start < ? ORDER BY fingerprint = ? DESC`)
      .all(media.id, fingerprint, legacy, from, to, fingerprint) as Array<TimeRange & { result: string }>;
    const seen = new Set<string>();
    return wordsFromPages(rows.filter(r => !seen.has(`${r.start}-${r.end}`) && seen.add(`${r.start}-${r.end}`))
      .map(r => ({ start: r.start, end: r.end, words: (JSON.parse(r.result) as DialogueDetections).segments.flatMap(s => s.words) })));
  }
  /**
   * Read a recording's pages before any pass asks, so the first pass on a new recording finds them saved. On one
   * 45-minute recording a page took about 30 s of the audio lane, and a pass that met the recording unread waited out
   * tool calls of four minutes on its pages and cut 23 s; passes that found the pages saved cut 25 minutes (2026-11-20).
   * Pages go one at a time on the same grid a pass reads (60 s, overlapping by 2 s), at the back of the lane and below
   * the editor's playback, and stop with the project's media work. Once a pass reads the recording, its own scan takes
   * over. Only a local reading is made unasked: one sent to a cloud service is paid for by the minute. `wanted` is asked
   * before each page: an edit laid meanwhile can leave the recording silent, and then no pass reads it.
   *
   * Where CrisperWhisper may have a second worker (crisperWorker.ts), that one reads a page further on meanwhile. It
   * isn't given one while the editor is active, while a transcript needs CrisperWhisper or while a pass reads anything.
   */
  async function scanAhead(projectId: string, media: MediaAsset, wanted: () => boolean = () => true) {
    const policy = scanPolicy();
    if (policy.settings.provider !== "whispercpp" || !media.duration || (media.kind !== "audio" && !media.hasAudio)) return;
    const key = `${projectId}/${media.id}`;
    if (readingAhead.has(key)) return;
    readingAhead.add(key);
    const end = media.duration;
    const lane = audioLane(ctx);
    let read = 0;
    try {
      const saved = new Map((await checkpoints(projectId, media, 0, end, policy.settings)).map(p => [p.start, p.end]));
      /** The pages still to read, in the order a pass reads them. */
      const left: TimeRange[] = [];
      for (let start = 0; start < end;) {
        const to = Math.min(end, start + 60);
        if (saved.get(start) !== to) left.push({ start, end: to });
        if (to === end) break;
        start = to - 2;
      }
      let stopped = false;
      const failures: unknown[] = [];
      const failed = (error: unknown) => { stopped = true; failures.push(error); };
      const goesOn = () => !stopped && !lane.focusedOn(media.id) && !ctx.mediaSignal(projectId).aborted && !policy.signal.aborted && wanted();
      const readPage = async (page: TimeRange, beside = false) => {
        try {
          const result = await (await openPage(projectId, media, page.start, page.end, undefined, policy, undefined, beside)).ready;
          // A page that couldn't be saved would be read again, page after page, for nothing.
          if (result.speakerIssue || result.voiceRoleIssue) stopped = true;
          else read++;
        } catch (error) { failed(error); }
      };
      const { separateWhisperLane } = resolveLocalRuntime(ctx, policy.settings);
      const two = separateWhisperLane === "crisperwhisper", whisper = whisperLane(ctx, separateWhisperLane);
      // It takes the third page from here: a second worker that has yet to load its model has that one read by the time
      // the first gets there, and the last pages would only wait for it.
      const readBeside = async () => {
        while (two && left.length > 2 && goesOn() && !editorFirst.editorActive() && !computerCrowded() && !lowOnMemory() && !lane.reading() && !whisper.has("transcript")) {
          await readPage(left.splice(2, 1)[0]!, true);
        }
      };
      let beside: Promise<void> | undefined;
      while (left.length && goesOn()) {
        const page = readPage(left.shift()!);
        beside ??= readBeside().catch(failed).finally(() => { beside = undefined; });
        await page;
      }
      await beside;
      if (failures.length) throw failures[0];
    } finally {
      readingAhead.delete(key);
      if (read) ctx.log(`[dialogue-scan] ${media.id}: read ${read} page${read === 1 ? "" : "s"} ahead of any pass`);
    }
  }
  return { detect, checkpoints, start, prefetch, savedWords, scanAhead };
}
