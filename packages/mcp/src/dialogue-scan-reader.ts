/** Dialogue pages with measured audio, picture activity and cached source analysis. */
import {
  DEFAULT_RESULT_CHARS,
  ScarletApiError,
  type AgentCapabilities,
  type DialogueDetections,
  type DialogueScanPage,
  type ScarletClient,
  type TaskEvent,
} from "@scarlet/shared";
import {
  carriesAudio,
  mergeRanges,
  type MediaAsset,
  type TranscriptWord,
} from "@scarlet/timeline";
import { dbfs, firstCutEvidence, firstCutPauses } from "./analysis.js";
import { matchFillers, type DialogueEvidence } from "./dialogue-decisions.js";
import { audioTrackOf, dialogueAudioStream } from "./dialogue-join.js";
import { dialogueScanPage } from "./dialogue-plan.js";
import { acousticRetakeContinuations, type AcousticRetakePage } from "./dialogue-retake-join.js";
import { acousticRepeatedTakes, findRepeatedTakes } from "./dialogue-retakes.js";
import { compactScanPage } from "./dialogue-scan-page.js";
import { QUIET_PHRASE_CONTEXT } from "./gap-sound.js";
import type { MediaSession } from "./media-session.js";
import { levelPoints, type SessionErrorHelpers } from "./media-state.js";
import { levelProfile } from "./media-profile.js";
import { reviewReminderText, type StagedReviewState } from "./staged-review.js";
import { createSilencePictures } from "./silence-pictures.js";
import { silences } from "./silences.js";
import {
  describeError,
  json,
  MediaPreparing,
  noteEvidenceMiss,
  raceTimeout,
} from "./tool-result.js";

/**
 * Dialogue analysis takes its turn in the engine's audio lane behind transcription, so on a long recording a page
 * request can time out again and again while the transcript is made. After this many failures in a row, a page waits
 * for the transcript instead of starting another request.
 */
const DIALOGUE_FAILURE_LIMIT = 2;
/** How long a page waits for the pictures through its silences, which come with a later page when they take longer, and the last page, which has none after it. */
const PICTURE_WAIT_MS = 6_000, LAST_PICTURE_WAIT_MS = 20_000;

export interface DialogueScanReaderDeps {
  client: ScarletClient;
  projectId: string;
  taskId?: string;
  taskStartedAt?: string;
  caps: AgentCapabilities;
  evidence: DialogueEvidence;
  session: MediaSession;
  errors: SessionErrorHelpers;
  scanScopes: Map<string, number>;
  stagedState: StagedReviewState;
  waitLeft(margin: number, most?: number): number;
  postEvent(ev: Omit<TaskEvent, "taskId">): Promise<{ posted: boolean; error?: string }>;
}

export function createDialogueScanReader(deps: DialogueScanReaderDeps) {
  const { client, projectId, taskId, taskStartedAt, caps, evidence, session, errors, scanScopes, stagedState,
    waitLeft, postEvent } = deps;
  const { waitingOn, ensureTranscriptWait, transcriptState, readPrepared, getTranscript, transcriptWords, showWords, readQuietPhrases } = session;
  const { unavailableOnce, withoutOnce } = errors;

  const acousticRetakePages = new Map<string, AcousticRetakePage>();
  const pendingDetections = new Map<string, Promise<DialogueDetections>>();
  /** Dialogue analysis requests that failed in a row, per recording, and the last reason. */
  const dialogueFailures = new Map<string, { count: number; error: string }>();

  /** A page still being read is of the audio track chosen when it was asked for. */
  const detectionKey = (asset: MediaAsset, from: number, to: number) => JSON.stringify([asset.id, audioTrackOf(asset), from, to]);
  function detectWindow(asset: MediaAsset, from: number, to: number) {
    const mediaId = asset.id, key = detectionKey(asset, from, to);
    let job = pendingDetections.get(key);
    if (!job) {
      job = client.dialogueDetections(projectId, { mediaId, from, to, taskId, startedAt: taskStartedAt })
        .then(result => { dialogueFailures.delete(mediaId); return result; }, (err: unknown) => {
          dialogueFailures.set(mediaId, { count: (dialogueFailures.get(mediaId)?.count ?? 0) + 1, error: describeError(err) });
          throw err;
        })
        .finally(() => pendingDetections.delete(key));
      pendingDetections.set(key, job);
    }
    return job;
  }

  function scanProgress(asset: MediaAsset, page: Omit<DialogueScanPage, "mediaId">) {
    return postEvent({ type: "log", text: `Dialogue scan · ${asset.name}`,
      data: { kind: "editor_progress", scanPage: { mediaId: asset.id, ...page } } });
  }

  async function scanPages(asset: MediaAsset, from: number, end: number) {
    const key = JSON.stringify([asset.id, end]);
    const previous = scanScopes.get(key);
    const start = Math.min(previous ?? from, from);
    const opening = previous !== start;
    scanScopes.set(key, start);
    if (opening) await scanProgress(asset, { from: start, end });
    const range = { mediaId: asset.id, from: start, to: end };
    let pages;
    let background = false;
    if (taskId) {
      try {
        pages = await client.startDialogueScan(projectId, { ...range, taskId, startedAt: taskStartedAt });
        background = true;
      } catch (err) {
        if (err instanceof ScarletApiError && err.code === "edit_inactive") throw err;
        // An older engine or an unavailable local detector can still serve saved evidence.
        unavailableOnce(`failed to start the background dialogue scan of ${asset.id}`, err);
      }
    }
    pages ??= await client.dialogueCheckpoints(projectId, range).catch(withoutOnce(`failed to read the saved dialogue pages of ${asset.id}`, []));
    const aligned = pages.filter(p => p.end === Math.min(end, p.start + 60)
      && Math.abs((p.start - start) / 58 - Math.round((p.start - start) / 58)) < 1e-8);
    if (opening) for (const page of mergeRanges(aligned)) await scanProgress(asset, { from: page.start, to: page.end, end });
    return { saved: new Map(aligned.map(p => [p.start, p.end])), background };
  }

  const pictures = createSilencePictures({ client, projectId, errors });

  async function readDialoguePage(asset: MediaAsset, from: number, end: number, saved: Map<number, number>, background: boolean) {
    const mediaId = asset.id, to = Math.min(end, from + 60);
    const failed = dialogueFailures.get(mediaId);
    if (failed && failed.count >= DIALOGUE_FAILURE_LIMIT && !pendingDetections.has(detectionKey(asset, from, to))) {
      const transcript = await transcriptState(mediaId);
      if (transcript && !transcript.ready) {
        // The run now waits on the transcript. If it ends first, Scarlet records that it ended without it.
        ensureTranscriptWait(mediaId);
        throw new MediaPreparing(`Dialogue analysis of ${asset.name} failed ${failed.count} times in a row (last: ${failed.error}) while its transcript is ${transcript.note}. ` +
          "Scarlet won't request it again until the transcript is saved, so waiting here gains nothing. Save the edits you can decide without it and end your run, saying what is left. " +
          "Scarlet records that the run ended without this transcript and offers the editor to finish the request once it is ready.");
      }
    }
    const wait = waitLeft(0) * 1000;
    const pageDeadline = Date.now() + wait + 7_000;
    let detections: DialogueDetections | undefined, detectorIssue: string | undefined;
    try {
      // Allow local inference, a first page's speaker analysis included, to finish within what is left of the MCP call,
      // a margin below the harness's tool deadline (toolWaitSeconds), so a waiting page costs no extra turns.
      const job = detectWindow(asset, from, to);
      const ready = await raceTimeout(job, wait, "pending" as const);
      if (ready === "pending") {
        waitingOn("dialogue", mediaId, job);
        const transcript = await transcriptState(mediaId);
        if (transcript && !transcript.ready && transcript.blocked) {
          throw new MediaPreparing(`Dialogue analysis is still running. The transcript for ${asset.name} is ${transcript.note}.`);
        }
        const behind = transcript && !transcript.ready ? ` It takes turns with this recording's transcript, which is ${transcript.note}.` : "";
        throw new MediaPreparing(`Dialogue analysis is still running.${behind} Collect this same window at ${from} seconds after reviewing the available material.`);
      }
      detections = ready;
    } catch (err) {
      if (err instanceof MediaPreparing) throw err;
      noteEvidenceMiss("dialogue detection");
      detectorIssue = describeError(err);
    }
    const wf = await readPrepared(mediaId, "waveform", () => client.waveform(mediaId, from, to, levelPoints(from, to), true, !detections?.speechActivity));
    if (detections?.speechActivity) wf.speechActivity = detections.speechActivity;
    const transcript = detections ? { id: "first-pass", mediaId, segments: detections.segments }
      : await getTranscript(mediaId, { from, to, granularity: "word" }, false);
    const observed = firstCutEvidence(transcript, wf);
    // Use measured words only. The saved transcript's synthesized search timings can
    // differ from this scan. Keep the preceding page's non-overlapping tail on resume. A word goes with the side its
    // middle is on, as a page keeps its words, so one said across the seam is in one of them.
    const timedWords = (segments: DialogueDetections["segments"], start: number, end: number) =>
      segments.flatMap(s => s.words.filter(w => w.end > w.start && (w.start + w.end) / 2 >= start && (w.start + w.end) / 2 < end)
        .map(w => w.speaker || !s.speaker ? w : { ...w, speaker: s.speaker })).sort((a, b) => a.start - b.start);
    const scopeStart = scanScopes.get(JSON.stringify([mediaId, end])) ?? from;
    const previous = evidence.scans.find(s => s.mediaId === mediaId && s.start >= scopeStart && Math.abs(s.start + 58 - from) < 1e-6);
    const earlierWords = timedWords(previous?.segments ?? [], Math.max(scopeStart, from - 25), from);
    const repeatedTakes = findRepeatedTakes([...earlierWords, ...timedWords(transcript?.segments ?? [], from, to)])
      .filter(cue => cue.next.end > from)
      // Independent decodes can move a word across the seam. A cross-page match
      // helps find the takes, but cannot establish an uninterrupted restart.
      .map(cue => cue.first.start < from ? { ...cue, immediateRestart: false } : cue);
    const fillers = matchFillers(observed.fillers, detections?.acoustic ?? []);
    // Measured while the saved transcript's words are found for this page.
    const quiet = silences(transcript, wf, { previous: earlierWords.at(-1) });
    const pictured = pictures.read(mediaId, quiet, Math.min(to < end ? PICTURE_WAIT_MS : LAST_PICTURE_WAIT_MS, pageDeadline - Date.now() - 12_000))
      .catch(withoutOnce(`failed to read the pictures through silences of ${mediaId}`, []));
    // Stable word indices from the saved transcript, once its words are placed on the audio through this page, so a
    // cut can name its words. They are matched to the page by time, and an estimate could name the neighbouring word.
    const indexed = await transcriptWords(mediaId, false, to, Math.min(10_000, Math.max(0, pageDeadline - Date.now())))
      .catch(withoutOnce(`failed to read the word indices of ${mediaId}`, null));
    showWords(mediaId, indexed);
    // A quiet phrase can start before the next page's overlap. Return it whole when its last word is reached.
    const audioStream = dialogueAudioStream(asset);
    const soft = indexed && (audioStream ?? 0) === 0
      ? (await readQuietPhrases(mediaId, Math.max(scopeStart, from - QUIET_PHRASE_CONTEXT), to)
        .catch(withoutOnce(`failed to measure quiet phrases on ${mediaId}`, []))).filter(p => p.end > from) : [];
    const indexOf = (start: number, end: number) => {
      if (!indexed) return undefined;
      const inside = indexed.flatMap((w, i) => (w.start + w.end) / 2 >= start - .05 && (w.start + w.end) / 2 <= end + .05 ? [i] : []);
      return inside.length ? [inside[0]!, inside.at(-1)!] as [number, number] : undefined;
    };
    const room = levelProfile({ from: wf.from, to: wf.to, rms: wf.rms ?? [] }, transcript ? transcript.segments.flatMap(s => s.words) : null).roomToneDbfs;
    const audioTrack = audioTrackOf(asset);
    const scan = detections && { ...dialogueScanPage(mediaId, from, to, audioStream ?? 0, detections.segments, wf), audioTrack };
    const pauses = firstCutPauses(transcript, wf, scan?.edges);
    if (scan) {
      const index = evidence.scans.findIndex(s => s.mediaId === mediaId && s.start === from && s.end === to);
      if (index < 0) evidence.scans.push(scan);
      else evidence.scans[index] = scan;
    }
    if (!background && !saved.has(from) && detections && !detections.speakerIssue && !detections.voiceRoleIssue) {
      await scanProgress(asset, { from, to, end });
    }
    // Read after alignment so a late cache fill or a reread of this page can supply new evidence.
    const wordRuns = await client.dialogueAcousticWords(projectId, { mediaId, audioStream, from: Math.max(scopeStart, from - 25), to })
      .catch((err: unknown) => {
        if (!(err instanceof ScarletApiError && err.status === 404)) unavailableOnce(`failed to read the acoustic words of ${mediaId}`, err);
        return [] as TranscriptWord[][];
      });
    const acousticTakes = acousticRepeatedTakes(wordRuns, from);
    const takes = acousticRetakeContinuations(wordRuns, acousticTakes);
    const pageKey = JSON.stringify([mediaId, from, to, audioStream]);
    if (takes.length) acousticRetakePages.set(pageKey, { mediaId, audioStream, audioTrack, takes });
    else acousticRetakePages.delete(pageKey);
    return { mediaId, from, to, ...(room !== undefined && { roomToneDbfs: room }), ...observed,
      // Each lookup scans the whole recording's transcript.
      passages: observed.passages.map(p => { const words = indexOf(p.start, p.end); return { ...p, ...(words && { words }) }; }),
      repeatedTakes,
      ...(wordRuns.length && { acousticRepeatedTakes: acousticTakes }),
      ...(soft.length && { quietPhrases: soft }),
      fillerCandidates: fillers.map(f => { const words = indexOf(f.start, f.end); return { ...f, ...(words && { words }) }; }),
      detectors: detections ? ["prompted-whisper", "uhm"] : [], detectorIssue, speakerTurns: detections?.speakerTurns, speakerIssue: detections?.speakerIssue, otherVoiceTurns: detections?.otherVoiceTurns, voiceRoleIssue: detections?.voiceRoleIssue,
      pauses: pauses.map(p => "maxPeak" in p ? (({ maxPeak, ...rest }) => ({ ...rest, maxPeakDb: dbfs(maxPeak) }))(p) : p),
      silences: await pictured.then(read => quiet.map((s, i) => ({ ...s, ...(read[i] && { picture: read[i] }) }))) };
  }

  const readTo = new Map<string, number>();
  async function scan({ mediaId, from, until }: { mediaId: string; from: number; until?: number }) {
    const { media } = await client.media(projectId);
    session.dropOtherTracks(media);
    const asset = media.find(m => m.id === mediaId);
    // A video not read yet isn't known to be silent: the line after says to check its import.
    if (!asset || !carriesAudio(asset)) throw new Error("Choose a source with audio from this project.");
    if (!asset.duration) throw new Error("Source duration is unavailable. Check import status before scanning.");
    const end = Math.min(until ?? asset.duration, asset.duration);
    if (from >= end) throw new Error("Choose a nonempty range inside the source.");
    const awaited = pictures.waiting(mediaId), began = Date.now();
    const { saved, background } = await scanPages(asset, from, end);
    const first = await readDialoguePage(asset, from, end, saved, background);
    const shown = compactScanPage(first);
    // Leave room for wrapper fields (nextFrom, reminders) so bundled pages stay inline.
    const scanBudget = Math.min(16_000, Math.max(2_000, (caps.resultChars ?? DEFAULT_RESULT_CHARS) - 600));
    const earlier = await pictures.arrived(awaited, { room: scanBudget / 3 });
    const restoredPages = [];
    let readEnd = first.to;
    let nextFrom = first.to < end ? first.to - 2 : null;
    let responseSize = JSON.stringify(shown).length + JSON.stringify(earlier).length;
    while (nextFrom !== null && saved.has(nextFrom) && restoredPages.length < 2 && responseSize < scanBudget) {
      // A page still being read is left for the next call to collect: what this call has read is answered now.
      const page = await readDialoguePage(asset, nextFrom, end, saved, background).catch((err: unknown) => {
        if (err instanceof MediaPreparing) return undefined;
        throw err;
      });
      if (!page) break;
      const pageShown = compactScanPage(page, shown);
      responseSize += JSON.stringify(pageShown).length;
      if (responseSize > scanBudget) break;
      restoredPages.push(pageShown);
      readEnd = page.to;
      nextFrom = page.to < end ? page.to - 2 : null;
    }
    // No page follows the last one, so it waits for every picture still on its way, those of pages it came with too,
    // within the time it had for its own.
    if (nextFrom === null) earlier.push(...await pictures.arrived(pictures.waiting(mediaId),
      { budgetMs: Math.min(began + LAST_PICTURE_WAIT_MS - Date.now(), waitLeft(10) * 1000), room: Math.max(scanBudget / 3, scanBudget - responseSize) }));
    const waiting = nextFrom === null ? pictures.waiting(mediaId).length : 0;
    const reached = Math.max(readTo.get(mediaId) ?? 0, readEnd);
    readTo.set(mediaId, reached);
    const pending = taskId ? await stagedState.stagedReview : undefined;
    const reviewReminder = pending?.unchecked ? reviewReminderText(pending) : undefined;
    return json({ nextFrom, ...shown, ...(restoredPages.length ? { restoredPages } : {}),
      ...(earlier.length && { earlierSilences: compactScanPage({ mediaId, silences: earlier }).silences }),
      ...(waiting && { earlierSilencesLeft: `${waiting} more ${waiting === 1 ? "silence is" : "silences are"} still to come with what the picture does through ${waiting === 1 ? "it" : "them"}: read this page again for ${waiting === 1 ? "it" : "them"}.` }),
      ...(reviewReminder && { reviewReminder }) });
  }

  return {
    scan,
    /** Restarts the scan measured, which dialogue_check_join reads for the retake a range removes. */
    acousticRetakePages,
    /** How far the agent has read in this recording. */
    readThrough: (mediaId: string) => readTo.get(mediaId) ?? 0,
  };
}
