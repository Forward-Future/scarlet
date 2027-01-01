import { createHash } from "node:crypto";
import { z } from "zod/v3";
import {
  CAMERA_MOTION_GAP_SECONDS,
  cutAnchorOn,
  cutScope,
  DEFAULT_RESULT_CHARS,
  JOIN_WORD_SECONDS,
  QUIET_PHRASE_DROP_DB,
  REPEAT_AUDIT_LISTS,
  selectedRange,
  RESTART_WITHIN_SECONDS,
  RETURN_FRAMING_SECONDS,
  SHORT_PIECE_SECONDS,
  SILENCE_LEFT_SECONDS,
  SMALL_TEXT_PERCENT,
  type AgentCapabilities,
  type ScarletClient,
  type Task,
  type TaskEvent,
} from "@scarlet/shared";
import {
  CutAssessment,
  frameAligned,
  timelineDuration,
  type Author,
  type TimeRange,
  type Timeline,
  type TranscriptWord,
} from "@scarlet/timeline";
import { round2 } from "./analysis.js";
import { BRIEF_PICTURE_SECONDS } from "./brief-pictures.js";
import { DialogueEvidence } from "./dialogue-decisions.js";
import {
  checkDialogueJoin,
  checkKeptWords,
  checkResumeQuote,
  dialogueCutPreview,
  dialogueJoinWords,
  DIP_DBFS,
  joinAudio,
  type JoinCheck,
} from "./dialogue-join.js";
import { PAUSE_FLOOR_SECONDS, shortPiecesInPart } from "./dialogue-leftovers.js";
import { deliverWav, listening } from "./inspection-tools.js";
import {
  cutReading,
  cutsReach,
  dialogueGate,
  planDialogueBatch,
  resolveCutRange,
  SPEECH_BESIDE_EDGE,
} from "./dialogue-plan.js";
import { audibleSourcePoints } from "./dialogue-reading.js";
import { acousticRetakeJoin } from "./dialogue-retake-join.js";
import type { GapSound } from "./gap-sound.js";
import {
  createAudioOption,
  crossfadeFrames,
  breathInput,
  cutCoordinates,
  cutRow,
  paceInput,
  PauseRef,
  repeatedPhrase,
  resumeWith,
  skipManualReviewInput,
  undescribed,
  unsureJoinsInput,
  WordRef,
} from "./mcp-schema.js";
import type { MediaSession } from "./media-session.js";
import type { SessionErrorHelpers } from "./media-state.js";
import type { PerceptionApi, ProposePipeline } from "./propose-pipeline.js";
import { callStopped, refuseStopped } from "./stopped-calls.js";
import {
  describeError,
  json,
  noteEvidenceMiss,
  text,
  type ToolRegistrar,
} from "./tool-result.js";
import { JoinChecks } from "./join-checks.js";
import { createDialoguePartLeftovers, heardInPart, spanOf } from "./dialogue-part-leftovers.js";
import { createDialogueRepeatCheck } from "./dialogue-repeat-check.js";
import { createDialogueScanReader } from "./dialogue-scan-reader.js";
import { fitRepeatPage, receiptChanges, receiptGate, receiptOnFrames } from "./dialogue-receipt.js";
import type { StagedReview, StagedReviewState } from "./staged-review.js";

export interface DialogueToolsDeps {
  tool: ToolRegistrar;
  client: ScarletClient;
  projectId: string;
  taskId?: string;
  taskStartedAt?: string;
  task?: Task;
  author: Author;
  caps: AgentCapabilities;
  joinWaitMs?: number;
  evidence: DialogueEvidence;
  session: MediaSession;
  errors: SessionErrorHelpers;
  proposePipeline: ProposePipeline;
  scanScopes: Map<string, number>;
  stagedState: StagedReviewState;
  dialogueOperation(): Promise<string> | string;
  waitLeft(margin: number, most?: number): number;
  readPassage(version: string, range: TimeRange, edges?: boolean): void;
  postEvent(ev: Omit<TaskEvent, "taskId">): Promise<{ posted: boolean; error?: string }>;
  prepareReview(changeId: string): Promise<StagedReview | undefined>;
  writeArtifact?(path: string, data: Uint8Array): Promise<string>;
  getPerception(): PerceptionApi;
  /** The longest passage of the edit this run hears at once, when it hears at all. */
  listenSeconds?: number;
}

export function registerDialogueTools(deps: DialogueToolsDeps) {
  const {
    tool, client, projectId, taskId, author, caps, joinWaitMs,
    evidence, session, errors, stagedState,
    dialogueOperation, readPassage, postEvent, prepareReview, writeArtifact, getPerception,
  } = deps;
  const {
    getProject, peekTimeline, aboutToSave, cutAnchor, transcriptWords,
    gapSounds, measureAround, joinPages, measureTimeline,
    planSources,
  } = session;
  // Each reason says what was found at that cut: what remains to do is the same for any of them.
  const refusalNext = "Each reason says what was measured; check the edge it names with dialogue_check_join where it names one, and resubmit what you still mean to cut.";
  const { without, withoutOnce, together } = errors;
  const listen = listening(caps, !!writeArtifact);
  const defaultAudio = listen?.by === "file";
  const audioOption = createAudioOption(!!listen, defaultAudio);

  const joinChecks = new JoinChecks(caps.resultChars);
  const scanReader = createDialogueScanReader(deps);
  const { askRepeats, checkedRepeats, checkedVersion, silencesAsked, piecesAsked } = createDialogueRepeatCheck(deps);
  const { passedSilences, listed, fresh, candidate, passedLeftovers, timelineAt, placeSilences, keptQuietPhrases } =
    createDialoguePartLeftovers({ ...deps, silencesAsked });

  // How far into each recording the furthest saved cut reaches.
  const cutTo = new Map<string, number>();
  // Whether a save has already said why its cuts moved onto whole frames: the reason is the same every time.
  let framesExplained = false;
  // How far into each recording the joins the agent has checked reach. It checks a part's joins before it saves the
  // part, minutes ahead on a long recording, so the editor's cut figure moves from the first check instead of sitting
  // at nothing until the first save. Reported only when it moves on.
  const checkedTo = new Map<string, number>();
  async function reportChecked(tl: Timeline, ranges: ReadonlyArray<{ start: number; end: number }>) {
    if (!taskId) return;
    for (const [mediaId, to] of cutsReach(tl, ranges)) {
      if (to <= (checkedTo.get(mediaId) ?? 0)) continue;
      checkedTo.set(mediaId, to);
      await postEvent({ type: "log", text: "", data: { kind: "join_progress", mediaId, through: to } });
    }
  }

  tool("dialogue_scan",
    `Read a recording a page at a time while Scarlet reads ahead. For a full recording, pass just mediaId, then add from = nextFrom until null. Each call returns a minute plus any restoredPages, with 2 s overlap. Changing until starts a different scan.

All times are source seconds. passages give spoken text and, when available, words [first, last] matching transcript_get. repeatedTakes compares possible retakes. acousticRepeatedTakes is an independent reading of cached English speech. fillers and fillerCandidates name their detectors.
pauses give [start, end, before, after, airBefore, airAfter, maxPeakDb] for the quiet interior between words, or [start, end] from levels alone. Air is the quiet outside that range. A final "timing" means word timing conflicts with voice activity. silences span at least ${SILENCE_LEFT_SECONDS} s without transcript words. voiceSeconds and picture changes can show what happened there. earlierSilences supplies picture results that arrived after the original page. If earlierSilencesLeft remains on the last page, reread it.
unmatchedVoice gives voice activity without words. quietPhrases includes word indices and neighboring levels. speakerTurns (or speaker for one voice) numbers voices within this recording. Only confirmed input roles identify the presenter. otherVoiceTurns reports sound on the other isolated input and meAlsoActive indicates overlap. detectorIssue names missing evidence.`,
    { mediaId: z.string(), from: z.number().finite().nonnegative().default(0),
      until: z.number().finite().positive().optional().describe("For an excerpt only, its fixed end in source seconds. Omit for a full recording.") },
    args => scanReader.scan(args));

  tool("dialogue_check_repeats",
    `Inspect the assembled edit for repeats, pauses, short shots and join problems. Times are timeline seconds unless marked source. A read follows the current version (readInsteadOf identifies a stale request). Use the returned version for edits or keep. counts gives each non-empty list's total on this version; pass only to page one list without the others crowding it, and pass nextOffset as offset until omitted so later pages aren't missed. Findings are measurements; remaining counts what is still unsettled (not cut, changed, staged, or kept). Send keep with each intentional item's id and brief reason (up to 100 per call) to clear it without asking the editor.

shortPieces: stretches under piecesUnder (${SHORT_PIECE_SECONDS} s by default) between two cuts in a recording. plays, before and after give the words. cutBefore/After measure the removals. removedBefore/After give removed words. silenceBefore/After estimate gaps between transcript words inside each removal. Sound can extend into those gaps. To extend a shot with timeline_propose, adjustCut at from with negative deltaEnd, or at to with positive deltaStart. For example, deltaStart: 0.3 brings back 0.3 s after the shot. restoreCut at from or to undoes the adjacent removal.
silences: wordless spans from silencesFrom (${SILENCE_LEFT_SECONDS} s by default), with adjacent words and source times. quietPhrases: speech at least ${QUIET_PHRASE_DROP_DB} dB below its neighbors.
repeats: both occurrences with context. For a restart within ${RESTART_WITHIN_SECONDS} s, first includes the intervening words up to the second attempt. dialogue_apply_cuts accepts removeRepeat for a removable occurrence, including decision review.
slips lists words a listener heard break off in a full edit. slipsUnheard reports missing passages. keptUnheard lists slips kept without playback. If status is reading, repeat the same arguments for the result.
fragments: divided sentences, including moved joins. out and in are recording times. readBack compares local transcription of the finished join with expected words. joins reports possible clipped words and stray fragments by side (out before, in after), with keptWordAt in source seconds. timeline_join_audit measures edges including unheardJoins. notHeard lists outstanding playback ranges for source_audio or listen. Unchanged joins retain playback evidence.
unrecommended lists staged decisions for dialogue_review_inspect and dialogue_review_save. openFlags lists unresolved edit_flag questions. Neither counts in remaining.
sync reports offset changes and sampled sound differences (late means the secondary lags). With includePictures, pictures reports brief shots and fades, returnFraming within ${RETURN_FRAMING_SECONDS} s by default, cameraMotion including reversals within ${CAMERA_MOTION_GAP_SECONDS} s, overlay timing, offPicture, moves across switches, clipped or covered text, smallText below ${SMALL_TEXT_PERCENT}% of video height by default, player controls, blank screens and graphicProblems: what graphic_render reported of a graphic still on screen, measured as it was drawn.`,
    { version: z.string().optional().describe("Current timeline by default. Required with keep."), keep: z.array(z.object({ id: z.string(), reason: z.string().trim().min(1).max(300) })).max(100).optional(), offset: z.number().int().nonnegative().optional(),
      only: z.enum(REPEAT_AUDIT_LISTS).optional().describe("Return and page only this finding list (counts and remaining still reflect the whole check)"),
      silencesFrom: z.number().finite().min(0.3).max(30).optional().describe(`Shortest silence to list, in seconds, from the pace the skill asks for (stays sticky across pages until changed; pass ${SILENCE_LEFT_SECONDS} for the default after a tighter spot check)`),
      piecesUnder: z.number().finite().min(0.1).max(10).optional().describe("Longest short piece to list, in seconds, from the pace the skill asks for"),
      includeListening: z.boolean().optional().describe("Ask a listener to transcribe the finished dialogue for words that break off. Can take minutes on a full edit. By default only existing listening results are included."),
      includePictures: z.boolean().optional().describe("Also inspect pictures on this call. Defaults on with smallTextUnder, returnFramingUnder or holdsUnder. Repeat the option when paging."),
      smallTextUnder: z.number().finite().min(0.5).max(10).optional().describe("Line height, in percent of the video's height, under which framed text is listed as smallText, from the readability the skill asks for"),
      returnFramingUnder: z.number().finite().min(0).max(10).optional().describe("Seconds at the start of the video or after a full-screen overlay ends within which a framing or zoom change is listed as returnFraming, from what your skill asks for (0 disables)"),
      holdsUnder: z.number().finite().min(0.1).max(10).optional().describe(`Shortest hold your skill allows, in seconds: a picture between two others that stays less is listed as brief (${BRIEF_PICTURE_SECONDS} when omitted), and a framing between two changes of it as cameraMotion shortHold (not listed when omitted)`) },
    async ({ version, keep, offset, only, silencesFrom, piecesUnder, smallTextUnder, returnFramingUnder, holdsUnder, includePictures, includeListening }) => {
      const found = await askRepeats(version, keep, offset, silencesFrom, piecesUnder, smallTextUnder, returnFramingUnder, holdsUnder, includePictures, includeListening, only);
      return json("repeats" in found ? fitRepeatPage(found, offset ?? 0, caps.resultChars ?? DEFAULT_RESULT_CHARS) : found);
    });

  tool("dialogue_check_join",
    `Check dialogue removals on a timeline version before saving them; this changes nothing. Give one range, or up to 100 as \`cuts\`, each given the same way. ${cutCoordinates} Where two words run together with no pause, an edge goes at the lowest level between them when that is at room tone (${DIP_DBFS} dBFS or lower) or a trough well under the sound either side, and the removal's other edge has a pause; an edge in sound with no quiet nearby moves to the nearest such trough. A word reference keeps its exact performance; alternativeWordRanges lists other indices that leave the same transcript text, with their edge problems and dips: submit the indices of the delivery you choose. A slow check returns status "measuring", the readings done and the zero-based pendingCuts: repeat the same arguments on the returned version after retryAfterSeconds.

Each join returns status (unchanged = both edges quiet; snapped = an edge moved a few frames onto silence and applies as given; adjusted/partial = a larger move that narrows the removal and goes to review; review = no safe edge), the resulting range, per edge (\`audio\`) its source second, sound (quiet | valley | sound), RMS dBFS in 20 ms steps from 0.3 s before to 0.3 s after it (\`|\` marks it) and the nearest quiet points either side, and nearbyWords as [timeline start, timeline end, text]. removes and plays are the words the removal takes out and its join as heard: read them before choosing which delivery goes. sameWordJoin, for a restart that begins on the word the first take broke off after with no pause to start in, gives where the first delivery begins, matched on sound, and as takesFirst the kept words the range leaves playing twice that a cut from there also takes; nothing measures how that join plays, so a cut saved there applies with unsureJoins cut and otherwise waits in review. The kept audio is read independently for up to ${JOIN_WORD_SECONDS} source seconds each side (unreadJoinAudio names a reading that was unavailable): repeatAtJoin, a word or phrase the join plays twice, both in timeline seconds; partialWordRepeat, a word fragment beside a complete delivery, crossfade included, its side and ranges on the input timeline; pickupRepeats, a doubled word or phrase opening or ending the kept take, with the side. acousticRetakeContinuity, where a scan measured an immediate restart, says which delivery the range removes and whether the word after the second stays joined to the kept take (source times approximate). resumeWith is checked at the original end.

With \`cuts\`, \`joins\` come back in order, and a range that can't be checked carries its own \`error\`. A list too long to return whole leaves out nearbyWords, \`audio\` and alternativeWordRanges, unchanged joins first, then the others from the end of the list, and then acousticRetakeContinuity and partialWordRepeat details. Every join keeps its status and range, and \`evidenceLeftOut\` lists those missing some: check them again in a shorter list.`,
    { version: z.string(), crossfadeFrames, pace: paceInput, breath: breathInput("fromWord/toWord or afterWord", "The result's breath names any found, either way."), ...WordRef, ...PauseRef, start: z.number().finite().nonnegative().optional(), end: z.number().finite().positive().optional(), resumeWith,
      cuts: z.array(z.object(undescribed({ ...WordRef, ...PauseRef, start: z.number().finite().nonnegative().optional(), end: z.number().finite().positive().optional(), resumeWith })))
        .min(1).max(100).optional().describe("Several removals to check in one call, each with the fields a single range takes (described above, including leave and voiceIn)"),
      ...audioOption(listen?.by === "file"
        ? "Write WAV files of about two seconds of the original recording around each edge to your task folder to open with your file viewer, for a single range"
        : "Attach about two seconds of the original recording around each edge as WAV, for a single range") },
    async ({ version, includeAudio, resumeWith, cuts, crossfadeFrames = 0, pace, breath, leave, voiceIn, ...cut }) => {
      const tl = await peekTimeline(version);
      const snapshot = tl.version === "draft" ? createHash("sha256").update(JSON.stringify(tl)).digest("hex") : tl.version;
      const wantAudio = !!listen && (includeAudio ?? defaultAudio);
      const single = { ...cut, ...(leave !== undefined && { leave }), ...(voiceIn !== undefined && { voiceIn }) };
      const key = JSON.stringify([snapshot, cuts, single, resumeWith, crossfadeFrames, pace, breath, wantAudio]);
      return joinChecks.collect(key, tl.version, cuts?.length ?? 1, async publish => {
        const { project } = await getProject();
        const resolve = async (c: typeof single, label: string) => {
          const resolved = await resolveCutRange(tl, c, label, { ...planSources, pace, breath }, true);
          if (resolved.start >= resolved.end || resolved.end > timelineDuration(tl)) {
            throw new Error(`${label} ${resolved.start}–${resolved.end} s is not a nonempty range inside version ${tl.version} (0–${timelineDuration(tl).toFixed(2)} s).`);
          }
          return resolved;
        };
        const report = async (resolved: Awaited<ReturnType<typeof resolve>>, quote: string | undefined) => {
          const range = { start: resolved.start, end: resolved.end };
          // Edges placed beside the named words stand as placed, here as in dialogue_apply_cuts.
          const pages = joinPages();
          // The range returned is the checked one, so what it would clip as given isn't.
          const { clipsAsGiven: _clips, ...checked }: JoinCheck = "dips" in resolved && !resolved.problems.length
            ? { ...range, status: "unchanged" as const, reason: resolved.dips.length ? resolved.dips.join(" ") : "Scarlet placed both edges in the measured silence beside the words." }
            : checkDialogueJoin(tl, project, range, pages, "spoken" in resolved ? resolved.spoken : undefined, pace, "air" in resolved ? resolved.air : undefined);
          const played = frameAligned(checked, project.settings.fps);
          const nearbyWords = dialogueJoinWords(tl, project, played, pages);
          const heard = await cutReading(tl, project, played, mediaId => transcriptWords(mediaId, false).catch(withoutOnce(`failed to read the words of ${mediaId} beside a cut`, null)));
          const continuity = acousticRetakeJoin(tl, project, range, scanReader.acousticRetakePages.values());
          const { repeatAtJoin, partialWordRepeat, pickupRepeats, unread } = await checkKeptWords(tl, project, played, nearbyWords, planSources.readKeptWords,
            undefined, undefined, { at: played.start, preview: () => dialogueCutPreview(tl, project.media, [played], crossfadeFrames / project.settings.fps) });
          const audio = joinAudio(tl, project, range, pages);
          const inspected = audio.some(edge => edge.levels || edge.words) ? () => {
            readPassage(tl.version, range, true);
            readPassage(tl.version, checked, true);
          } : undefined;
          return { inspected, reading: { originalRange: range,
            ...("wordRef" in resolved && { words: resolved.words, sourceRange: resolved.source, ...(resolved.problems.length && { wordEdgeProblems: resolved.problems }) }),
            ...("breath" in resolved && resolved.breath && { breath: resolved.breath }),
            ...("notes" in resolved && resolved.notes.length && { notes: resolved.notes }),
            ...("alternativeWordRanges" in resolved && { alternativeWordRanges: resolved.alternativeWordRanges }),
            ...checked, ...heard, audio, nearbyWords, ...(partialWordRepeat && { partialWordRepeat }), ...(continuity.length && { acousticRetakeContinuity: continuity }), ...(unread.length && { unreadJoinAudio: unread }), ...(repeatAtJoin && { repeatAtJoin }), ...(pickupRepeats.length && { pickupRepeats }),
            ...(quote && { resumeAtOriginalEnd: checkResumeQuote(tl, project, range.end, evidence.scans, quote) }) } };
        };
        if (cuts) {
          if (Object.values(cut).some(value => value !== undefined) || resumeWith) {
            throw new Error("Give either one range or a cuts list, not both.");
          }
          const perCut = [leave !== undefined && "leave", voiceIn !== undefined && "voiceIn"].filter(Boolean).join(" and ");
          if (perCut) {
            throw new Error(`Put ${perCut} inside each entry of cuts, not at the top level (use pace for batch-wide room tone).`);
          }
          const checkedRanges = await Promise.all(cuts.map(async ({ resumeWith: quote, ...c }, i) => {
            try {
              const resolved = await resolve(c, `cuts[${i}]`);
              await measureAround(audibleSourcePoints(tl, [resolved.start, resolved.end]), project.media);
              const { reading, inspected } = await report(resolved, quote);
              publish(i, reading, inspected);
              return [resolved];
            } catch (err) {
              publish(i, { error: describeError(err) });
              return [];
            }
          }));
          await reportChecked(tl, checkedRanges.flat());
          return;
        }
        const resolved = await resolve(single, "Range");
        await measureTimeline(tl, [resolved.start, resolved.end]);
        await reportChecked(tl, [resolved]);
        const { reading: checked, inspected } = await report(resolved, resumeWith);
        publish(0, checked, inspected);
        const result = json({ version: tl.version, ...checked });
        if (!wantAudio || !listen) return result;
        for (const edge of checked.audio) {
          const from = Math.max(0, edge.at - 1), to = edge.at + 1;
          try {
            const { wav } = await client.sourceAudio(projectId, { mediaId: edge.mediaId, from, to });
            const note = `Original ${edge.edge} edge of ${edge.mediaId}: the boundary is ${(edge.at - from).toFixed(2)} s into this clip (source ${edge.at} s).`;
            if (listen.by === "file") {
              result.content.push(...await deliverWav(listen, wav, `listen/edge-${edge.edge}-${edge.mediaId}-${edge.at.toFixed(2)}.wav`,
                { edge: edge.edge, mediaId: edge.mediaId, at: edge.at, from, to, boundaryOffset: +(edge.at - from).toFixed(2) },
                `${note} Open this WAV file with your own file viewer to hear it.`, writeArtifact));
            } else {
              result.content.push({ type: "text", text: note }, { type: "audio", mimeType: "audio/wav", data: wav });
            }
          } catch (err) {
            noteEvidenceMiss("join audio");
            result.content.push({ type: "text", text: `Audio for the ${edge.edge} edge is unavailable: ${describeError(err)}. Judge it from the levels.` });
          }
        }
        return result;
      }, joinWaitMs ?? 40_000);
    });

  tool("dialogue_apply_cuts",
    `Save sorted, nonoverlapping cuts, reviews (staged for the editor) and keeps together. Omitted ranges stay. Use continueFrom as the next version. ${cutCoordinates}

The gate reports measured edges before frame rounding, words removed and joined, and cuts within ${SPEECH_BESIDE_EDGE} s of removed speech. Edges on sound can move to nearby quiet or a low point. Larger moves and uncertain joins can go to review (see unsureJoins). onFrames reports rounding. quietKeptWord means a retained word measured at room tone. Repeat, pickup and missing-word warnings leave your decision intact.
notSaved identifies individual cuts left out, including pauses containing words or unexplained speech, stale repeat pairs and conflicts with the chosen take. Resubmit only those on continueFrom. needsRevision means nothing saved.

includeEvidence lists what this part still plays, once per pass, in continueFrom seconds. keptSilences and keptPauses give afterWord, repeatedWords and keptQuietPhrases give word indices, and shortPieces gives the words and room beside shots under ${SHORT_PIECE_SECONDS} s or your last piecesUnder. unexplainedSound and heardNotInTranscript show possible missed speech. dialogue_check_repeats inspects the whole version separately.`,
    { version: z.string(), description: z.string().min(1).describe("Short past-tense summary of this save for the editor"), crossfadeFrames, pace: paceInput, breath: breathInput("fromWord/toWord, afterWord, or removeRepeat", "The gate names any found, either way."), unsureJoins: unsureJoinsInput, noteIds: z.array(z.string()).optional(),
      range: z.object({ start: z.number().finite().nonnegative(), end: z.number().finite().positive() }).optional().describe("Requested TIMELINE range if only part of the edit is in scope"),
      skipManualReview: skipManualReviewInput,
      only: z.enum(["pause", "filler", "retake", "coaching"]).optional().describe("For a request limited to one kind of removal"),
      includeEvidence: z.boolean().optional().describe("Include measurements of remaining pauses, short shots, repeats and other sounds in this part."),
      pausesFrom: z.number().finite().min(0.1).max(10).optional().describe(`Shortest pause, word to word in seconds, to list in keptPauses, from the pace the skill and the editor ask for; omitted, the longest from ${PAUSE_FLOOR_SECONDS} s`),
      cuts: z.array(z.object({ ...WordRef, ...PauseRef, start: z.number().finite().nonnegative().optional(), end: z.number().finite().positive().optional(),
        removeRepeat: z.object({ id: z.string(), occurrence: z.enum(["first", "second"]) }).optional().describe("For a retake: the occurrence dialogue_check_repeats heard on this version; Scarlet places both edges."),
        kind: z.enum(["pause", "filler", "retake", "coaching"]), decision: z.enum(["cut", "review", "keep"]),
        resumeWith,
        keepRepeat: z.union([repeatedPhrase, z.array(repeatedPhrase).min(1)]).optional().describe("Words meant to repeat across the join or at either end of the kept take, quoted: not reported."),
        dropWords: z.union([repeatedPhrase, z.array(repeatedPhrase).min(1)]).optional().describe("Edge words meant to go though nothing either side of the join says them again, quoted: not reported as takenWords."),
        productionQuote: z.string().trim().min(1).optional().describe("For a coaching cut: the removed production aside's words, checked against the scan."),
        picture: z.enum(["safe", "uncertain", "protect"]).optional().describe("protect keeps this range; otherwise decision says whether it is cut or staged."),
        reason: z.string().trim().min(1).optional().describe("Optional explanation for the editor’s review card"),
        summary: CutAssessment.shape.summary.describe(`Required for a cut or review. ${cutRow}`),
        check: z.string().trim().min(1).max(120).optional().describe("For a cut that applies: a few words naming a doubt the editor must settle by listening or looking, which holds it for them; omit when nothing is in doubt") })) },
    async ({ version, description, skipManualReview, cuts: entries, includeEvidence, noteIds, range, only, crossfadeFrames, pausesFrom, pace, breath, unsureJoins }) => {
      const requested = entries.map(c => ({ ...c, reason: c.reason ?? c.summary ?? description }));
      const unnamed = requested.flatMap((c, i) => c.decision !== "keep" && c.picture !== "protect" && !c.summary ? [i] : []);
      if (unnamed.length) throw new Error(`Give a summary for each cut and review: what it takes out and where, by the words beside it. Missing at cuts ${unnamed.join(", ")} (zero-based). Nothing was saved.`);
      const operation = await dialogueOperation();
      const localPauses = operation === "local-pauses";
      const tl = await peekTimeline(version);
      // Edge checks, snapping, word references, quotes and the gate report: dialogue-plan.ts, shared with offline replay.
      // A retake cut named by a pair the repeat check of this version doesn't list can't be placed. Beside other cuts it
      // is set aside with that reason and they save, as a disputed cut is (planDialogueBatch); on its own it is refused.
      // A keep named that way is still refused with the batch: what it keeps is what the other cuts must not reach.
      const unpaired = new Set<number>();
      const pairs = new Map<number, NonNullable<ReturnType<typeof checkedRepeats.get>>>();
      const calledOtherwise: number[] = [];
      const cuts = requested.map(({ removeRepeat, ...given }, i) => {
        if (!removeRepeat) return given;
        // What goes is one of two deliveries, whatever the cut calls it: a stumble called "filler" turned eight cuts away (2026-12-15).
        const cut = { ...given, kind: "retake" as const };
        if (given.kind !== "retake") calledOtherwise.push(i);
        const pair = checkedVersion() === tl.version ? checkedRepeats.get(removeRepeat.id) : undefined;
        const occurrence = pair?.occurrences[removeRepeat.occurrence];
        if (!occurrence && cut.decision !== "keep" && cut.picture !== "protect") {
          unpaired.add(i);
          return cut;
        }
        if (!occurrence) throw new Error("Read dialogue_check_repeats on this version and select a removable occurrence for a retake.");
        pairs.set(i, pair!);
        return { ...cut, occurrence };
      });
      if (unpaired.size && requested.every((c, i) => unpaired.has(i) || c.decision === "keep" || c.picture === "protect"))
        throw new Error("Read dialogue_check_repeats on this version and select a removable occurrence for a retake.");
      const anchor = await cutAnchor(tl);
      const scope = range || localPauses || selectedRange(anchor) ? cutScope(tl, anchor, range, localPauses) : undefined;
      // Whether each is of the one kind asked for goes by what it is called, not by the retake a repeat is placed as.
      const request = { tl, cuts, range: scope, only: requested.every(c => c.kind === only) ? undefined : only, localPauses, anchor, unsureJoins };
      // A dispute sets aside only the cuts it names; the rest of the batch is saved (planDialogueBatch, rule 13).
      const planWithout = (aside: ReadonlySet<number>) =>
        planDialogueBatch({ ...request, ...(aside.size && { setAside: aside }) }, { ...planSources, crossfadeFrames, pace, breath });
      let batch = await planWithout(unpaired);
      // A ripple affects every track. Check the whole batch, including any edge adjustment, against the sayings it must retain.
      // The pair each cut was placed from, as it was read then: a check of the repeats that ran meanwhile may have dropped it.
      const retainedRepeats = requested.flatMap((c, i) => {
        const pair = pairs.get(i);
        if (!c.removeRepeat || !pair || c.decision === "keep" || c.picture === "protect") return [];
        const kept = c.removeRepeat.occurrence === "first" ? pair.second : pair.first;
        return [{ cut: i, occurrence: c.removeRepeat.occurrence, start: kept.start, end: kept.end, reason: `The planned cut also reaches the delivery of “${pair.phrase}” cut ${i} keeps. Choose boundaries that preserve one complete occurrence.` }];
      });
      const decisionReach = (d: { start: number; end: number; originalRange?: TimeRange }) => ({
        start: Math.min(d.start, d.originalRange?.start ?? d.start),
        end: Math.max(d.end, d.originalRange?.end ?? d.end),
      });
      // A removeRepeat cut's edge is placed acoustically by Scarlet; the transcript often times the kept occurrence's
      // edge slightly inside that quiet gap (as in dialogue-plan.ts for adjacent keeps). Yield that adjacent edge to
      // the cut itself unless it lands inside a sounding word or swallows the kept occurrence; other cuts stay blocked.
      const retainedFor = (ready: Extract<typeof batch.plan, { outcome: "ready" }>) => retainedRepeats.flatMap(k => {
        const idx = ready.removals.findIndex(r => r.input === k.cut);
        if (idx < 0) return [];
        const d = ready.decisions[idx]!;
        if (d.inWord) return [k];
        const reach = decisionReach(d);
        const start = k.occurrence === "first" && reach.end > k.start && reach.end < k.end ? reach.end : k.start;
        const end = k.occurrence === "second" && reach.start < k.end && reach.start > k.start ? reach.start : k.end;
        return [end > start ? { ...k, start, end } : k];
      });
      // A cut that would take both deliveries of a phrase is set aside with why, and the rest is planned without it.
      const reachingKept = (plan: typeof batch.plan) => {
        if (plan.outcome !== "ready") return [];
        const retained = retainedFor(plan);
        return plan.removals.flatMap((c, i) => {
          const reach = decisionReach(plan.decisions[i]!);
          const kept = retained.find(k => reach.start < k.end && reach.end > k.start);
          return kept ? [{ start: kept.start, end: kept.end, reason: kept.reason, cuts: [c.input] }] : [];
        });
      };
      const reaching = reachingKept(batch.plan);
      if (reaching.length) {
        const first = batch.setAside;
        batch = await planWithout(new Set([...unpaired, ...(first?.cuts ?? []), ...reaching.flatMap(r => r.cuts)]));
        if (reachingKept(batch.plan).length) return json({ needsRevision: true, disputedEdges: reaching.map(({ cuts: _c, ...edge }) => edge),
          next: "Nothing was saved. Both deliveries would be affected. Choose boundaries that preserve one complete occurrence." });
        const cutsAside = [...new Set([...(first?.cuts ?? []), ...(batch.setAside?.cuts ?? []), ...reaching.flatMap(r => r.cuts)])].sort((a, b) => a - b);
        batch = { ...batch, setAside: { cuts: cutsAside, disputedEdges: [...(first?.disputedEdges ?? []), ...reaching, ...(batch.setAside?.disputedEdges ?? [])] } };
      }
      const plan = batch.plan;
      const unpairedNext = (restSaved: boolean) => unpaired.size ? `The repeat check of version ${tl.version} doesn't list the pair cuts ${[...unpaired].join(", ")} name, ` +
        `so they were not saved${restSaved ? "; the rest of the batch was" : ""}. Read dialogue_check_repeats on ${restSaved ? "continueFrom" : "this version"} and resubmit them with a pair it lists.` : "";
      const setAside = (batch.setAside?.cuts.length || unpaired.size) ? {
        cuts: [...new Set([...(batch.setAside?.cuts ?? []), ...unpaired])].sort((a, b) => a - b),
        ...(batch.setAside?.cuts.length && { disputedEdges: batch.setAside.disputedEdges.map(({ cuts: _cuts, ...edge }) => edge) }),
        next: [batch.setAside?.cuts.length && `These cuts were not saved; the rest of the batch was. ${refusalNext} Resubmit only these on continueFrom.`, unpairedNext(true)].filter(Boolean).join(" "),
      } : undefined;
      const recordKept = (ranges: TimeRange[]) => ranges.length && taskId
        ? postEvent({ type: "log", text: "", data: { kind: "dialogue_preserved", version: tl.version, ranges } }) : undefined;
      if (plan.outcome === "preserved") {
        await recordKept(plan.kept ?? []);
        return setAside ? json({ preserved: plan.kept ?? [], notSaved: setAside }) : text("All listed passages were preserved.");
      }
      if (plan.outcome === "needsRevision") return json({ needsRevision: true, disputedEdges: plan.disputedEdges,
        next: [`Nothing was saved. ${refusalNext}`, unpairedNext(false)].filter(Boolean).join(" ") });
      plan.kept.push(...retainedFor(plan).map(({ start, end }) => ({ start, end })));
      const all = plan.decisions;
      await postEvent({ type: "log", text: "Applying the dialogue cuts", data: { kind: "editor_progress" } });
      refuseStopped();
      const movedOn = aboutToSave(tl);
      // Stretches without words, pauses and doubled words this part still plays and leaves undecided, read on the version
      // it was planned on while the engine saves it: the save changes neither that version nor the transcripts.
      const leftBehind = includeEvidence && together(
        async () => only && only !== "pause" ? [] : await passedSilences(tl, plan.kept, all, range)
          .catch(without("failed to find the silences this part keeps", [])),
        () => passedLeftovers(tl, plan.kept, all, range, pausesFrom)
          .catch(without("failed to read what this part still plays", { pauses: [], repeats: [], gaps: [], transcripts: new Map<string, TranscriptWord[]>() })));
      // A save that fails still waits for them, so its result says what they went without.
      const result = await client.submitDialogueCuts(projectId, { fromVersion: tl.version, description, skipManualReview, cuts: all, range: scope, kept: plan.kept, crossfadeFrames,
        taskId, author, noteIds }).finally(() => leftBehind);
      const suggestion = result.changes.find(c => c.intent === "suggestion");
      // Prepare the next review while the agent reads its save receipt.
      if (result.changes.length) stagedState.stagedReview = suggestion && prepareReview(suggestion.id);
      if (localPauses && !session.localRange && scope) session.localRange = { ...scope, version: tl.version };
      await recordKept(plan.kept);
      const reach = cutsReach(tl, all);
      for (const [mediaId, to] of reach) cutTo.set(mediaId, Math.max(cutTo.get(mediaId) ?? 0, to));
      // How far into each recording the saved cuts reach, so the editor's cut figure moves with every part: to the end
      // of the furthest cut, on the recordings the pass cuts. A pass that reads a whole recording before it saves its
      // first part has read to the end by then, and reporting the read finished the cut at that first save. The read
      // counts only where this part's cuts come within a page of it: a pass that saves as it reads has decided what it
      // read, and the last part finishes the cut though its last cut stops a little short of the recording's end.
      for (const [mediaId, to] of cutTo) {
        const read = scanReader.readThrough(mediaId), here = reach.get(mediaId);
        await postEvent({ type: "log", text: "", data: { kind: "pass_progress", mediaId, through: here !== undefined && here >= read - 60 ? Math.max(read, to) : to } });
      }
      movedOn();
      if (result.changes.some(c => c.state === "approved")) session.forgetMoved();
      for (const c of result.changes) await postEvent({ type: "change", text: c.description,
        data: { changeId: c.id, toVersion: c.toVersion, state: c.state } });
      // Applied cuts move the edit forward. A part that only stages cuts leaves it where it was.
      const { head, changes: savedChanges, onFrames, ...saved } = result;
      const reported = { changes: receiptChanges(savedChanges), ...saved,
        ...(calledOtherwise.length && { savedAsRetakes: { cuts: calledOtherwise, reason: "removeRepeat takes out one of two deliveries, which is a retake." } }), ...(onFrames && { onFrames: receiptOnFrames(onFrames, framesExplained) }) };
      const continueFrom = head ?? result.changes.find(c => c.intent !== "suggestion")?.toVersion ?? tl.version;
      const summary = {
        ...(setAside && { notSaved: setAside }),
        ...reported, continueFrom, gate: receiptGate(dialogueGate(plan)),
        ...(plan.unreadJoinAudio && { unreadJoinAudio: plan.unreadJoinAudio }),
        ...(suggestion && { next: "Pending decisions stay on the kept version. dialogue_review_inspect shows their context and dialogue_review_save records recommendations." }),
      };
      if (!leftBehind) {
        if (onFrames && !callStopped()) framesExplained = true;
        return json(summary);
      }
      const [undecided, left] = await leftBehind;
      const decided = [...all, ...plan.kept, ...(result.editorDecided ?? [])];
      // Applied cuts are already absent on `continueFrom`; passing only kept/staged/editor-decided ranges lets
      // keptQuietPhrases catch a muttered lead-in or tail that survived a partial cut of a longer quiet phrase.
      const settledQuiet = continueFrom === tl.version ? decided : [...all.filter(d => d.review), ...plan.kept, ...(result.editorDecided ?? [])];
      // A stretch already listed as a kept silence is not listed again as a pause.
      const pauses = (only && only !== "pause" ? [] : left.pauses.filter(p => !undecided.some(u => u.mediaId === p.mediaId && u.source.start < p.source.end && u.source.end > p.source.start)))
        .filter(p => fresh("pause", p.mediaId, p.source.start, p.seconds));
      const repeats = (only && only !== "retake" && only !== "filler" ? [] : left.repeats).filter(r => fresh("repeat", r.mediaId, r.source));
      const part = scope ?? spanOf(decided);
      const removed = result.changes.some(c => c.intent !== "suggestion" && c.state === "approved")
        ? all.reduce((n, d) => d.review ? n : n + Math.max(0, Math.min(d.end, part.end) - Math.max(d.start, part.start)), 0) : 0;
      // The part's stretch on the version it continues on. Cuts staged with earlier parts can go in with this save and
      // move it, so its ends are looked up there. Where one isn't found, its own cuts closed up that much of it.
      let stretch: TimeRange | undefined;
      const partOn = (after: Timeline): TimeRange => stretch ??= (() => {
        try {
          const { time: start = part.start, end = part.end } = cutAnchorOn({ time: part.start, end: part.end }, after, tl);
          return { start, end };
        } catch { return { start: part.start, end: Math.max(part.start, part.end - removed) }; }
      })();
      // The lists read at once: each lists its own kind of thing once per pass (`listed`), and they share one read of the
      // version the pass continues on (`timelineAt`).
      const [quiet, { kept, keptPauses, repeatedWords, unexplainedSound }, [heardNotInTranscript, shortPieces]] = await together(
        async () => localPauses || only === "pause" || only === "filler" ? [] : await keptQuietPhrases(tl, continueFrom, settledQuiet, scope ?? spanOf(decided))
          .catch(without("failed to place the quiet phrases the part still plays", [])),
        async () => {
          // One read of the version the pass continues on places all three lists.
          // Sound the part still plays between two words it keeps, beside its own cuts first: what is left of a take that came out.
          const sounding = only && only !== "retake" && only !== "filler" ? [] : (await Promise.all([...new Set(left.gaps.map(g => g.mediaId))].map(async mediaId => {
            const mine = left.gaps.filter(g => g.mediaId === mediaId);
            const read = await gapSounds(mediaId, mine.map(g => g.source)).catch(withoutOnce(`failed to read the levels between the words ${mediaId} still plays`, [] as Array<GapSound | undefined>));
            return mine.flatMap((g, i) => {
              const run = read[i]?.runs[0];
              return run ? [{ mediaId, start: g.start + run.start - g.source.start, source: run, seconds: read[i]!.seconds, after: g.after, before: g.before }] : [];
            });
          }))).flat().filter(s => fresh("sound", s.mediaId, s.source.start));
          return await (async () => {
            const kept = await placeSilences(undecided, continueFrom, tl, partOn);
            const after = pauses.length || repeats.length || sounding.length ? await timelineAt(continueFrom, tl) : tl;
            const placed = <T extends { mediaId: string; start: number }>(items: T[], source: (item: T) => number) => items.flatMap(item => {
              const at = heardInPart(after, tl, item, source(item), partOn(after));
              return at === undefined ? [] : [{ at, item }];
            });
            return { kept,
              // The longest thirty, in playback order.
              keptPauses: placed(pauses, p => p.source.start).sort((a, b) => b.item.seconds - a.item.seconds).slice(0, 30).sort((a, b) => a.at - b.at)
                .map(({ at, item: { source, start: _start, ...p } }) => candidate({ at, ...p }, "pause", p.mediaId, source.start, p.seconds)),
              repeatedWords: placed(repeats, r => r.source).slice(0, 30).map(({ at, item: { source, start: _start, atJoin, ...r } }) => candidate({ at, ...r, ...(atJoin && { atJoin }) }, "repeat", r.mediaId, source)),
              unexplainedSound: placed(sounding, s => s.source.start).sort((a, b) => b.item.seconds - a.item.seconds).slice(0, 30).sort((a, b) => a.at - b.at)
                .map(({ at, item: { source, start: _start, ...s } }) => candidate({ at, ...s, sourceSeconds: [source.start, source.end] }, "sound", s.mediaId, source.start)),
            };
          })().catch(without(`failed to place the kept silences on ${continueFrom}`, { kept: [], keptPauses: [], repeatedWords: [], unexplainedSound: [] }));
        },
        async () => {
          // Words the scan read in what this part still plays that the transcript has no word for. A false start the
          // transcript tidied away has no index to cut it by and is in none of the lists above: a pass left “And it just
          // feel, uh” playing before “It just feels like”, and “a conscious conscientious objector”, having cut by a
          // transcript that read “And it just feels like” and “a conscientious objector” (2026-11-19).
          const heard = only && only !== "retake" && only !== "filler" ? [] : await (async () => {
            const after = await timelineAt(continueFrom, tl);
            const found = await getPerception().heardOnlyOn(after, partOn(after));
            return found.filter(h => fresh("heard", h.mediaId, h.source.start)).slice(0, 30)
              .map(h => candidate({ at: h.start, seconds: round2(h.end - h.start), text: h.text, context: h.context,
                mediaId: h.mediaId, sourceSeconds: [h.source.start, h.source.end] }, "heard", h.mediaId, h.source.start));
          // An extra reading: a version or an engine that can't give it leaves the receipt as it was.
          })().catch(withoutOnce(`failed to read the words heard only in the part on ${continueFrom}`, []));
          // Short pieces left stranded between two cuts on the continued timeline, under the pace the pass last gave the
          // repeat check (piecesUnder), so this list and the closing check agree on what a stutter piece is.
          const short = await (async () => {
            if (!decided.length) return [];
            const after = await timelineAt(continueFrom, tl);
            const under = piecesAsked() ?? SHORT_PIECE_SECONDS;
            const { start, end } = partOn(after);
            const margin = { start: Math.max(0, start - under), end: end + under };
            return shortPiecesInPart(after, margin, left.transcripts, under)
              .filter(p => fresh("shortPiece", p.mediaId, p.source.start)).slice(0, 30)
              .map(({ source, ...p }) => candidate(p, "shortPiece", p.mediaId, source.start));
          })().catch(withoutOnce(`failed to find the short pieces left in the part on ${continueFrom}`, []));
          return [heard, short] as const;
        });
      const maxChars = caps.resultChars ?? DEFAULT_RESULT_CHARS;
      const keptOut = kept.slice();
      const pausesOut = keptPauses.slice();
      const repeatsOut = repeatedWords.slice();
      const shortOut = shortPieces.slice();
      const soundOut = unexplainedSound.slice();
      const heardOut = heardNotInTranscript.slice();
      const quietOut = quiet.slice();
      const trimmed: Record<string, number> = {};
      const buildReceipt = () => ({
        ...summary,
        ...(keptOut.length && { keptSilences: keptOut.map(c => c.item) }),
        ...(pausesOut.length && { keptPauses: pausesOut.map(c => c.item) }),
        ...(repeatsOut.length && { repeatedWords: repeatsOut.map(c => c.item) }),
        ...(shortOut.length && { shortPieces: shortOut.map(c => c.item) }),
        ...(soundOut.length && { unexplainedSound: soundOut.map(c => c.item) }),
        ...(heardOut.length && { heardNotInTranscript: heardOut.map(c => c.item) }),
        ...(quietOut.length && { keptQuietPhrases: quietOut.map(c => c.item) }),
        ...(Object.keys(trimmed).length && { leftoversOmitted: trimmed }),
      });
      let receipt = buildReceipt();
      if (JSON.stringify(receipt).length > maxChars) {
        // Trim secondary leftover lists from the end before recording them in `listed`, so omitted items stay fresh.
        const lists: Array<[string, Array<unknown>]> = [
          ["keptPauses", pausesOut],
          ["unexplainedSound", soundOut],
          ["keptSilences", keptOut],
          ["keptQuietPhrases", quietOut],
          ["shortPieces", shortOut],
          ["repeatedWords", repeatsOut],
          ["heardNotInTranscript", heardOut],
        ];
        for (const [name, list] of lists) {
          while (list.length > 0 && JSON.stringify(receipt).length > maxChars) {
            list.pop();
            trimmed[name] = (trimmed[name] ?? 0) + 1;
            receipt = buildReceipt();
          }
          if (JSON.stringify(receipt).length <= maxChars) break;
        }
      }
      // Nobody hears what a stopped call answers, so the next save says it again.
      if (!callStopped()) {
        if (onFrames) framesExplained = true;
        for (const list of [keptOut, pausesOut, repeatsOut, shortOut, soundOut, heardOut, quietOut]) {
          for (const entry of list) listed.add(entry.key);
        }
      }
      return json(receipt);
    });
}
