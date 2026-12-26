import { z } from "zod/v3";
import type { TimeRange, TranscriptSegment } from "@scarlet/timeline";
import type { FragmentEvidence } from "./joinFragments.js";

type HeardWord = TimeRange & { text: string };
export interface RepeatOccurrence {
  mediaId: string;
  clipId: string;
  words: HeardWord[];
  before?: HeardWord;
  after?: HeardWord;
}
export interface RepeatEvidence {
  id: string;
  phrase: string;
  first: TimeRange;
  second: TimeRange;
  before: string;
  after: string;
  atJoin: boolean;
  precedingEnd?: number;
  followingStart?: number;
  protected?: "first" | "second";
  occurrences: Partial<Record<"first" | "second", RepeatOccurrence>>;
  /**
   * The phrase comes back after other words: `first` is the whole first attempt, the phrase and what followed it
   * (`between`), up to where the phrase starts again; `second` is the phrase as said again.
   */
  restart?: true;
  /** The second saying when its words differ from `phrase` (for example a cut-off stumble like "cryptic" -> "cryptography"). */
  secondPhrase?: string;
  between?: string;
}
/** A stretch the edit plays with no word in it, on any dialogue recording. Timeline seconds. */
export interface SilenceLeft { id: string; start: number; end: number; seconds: number; mediaId: string;
  /** Where it starts in the recording. */
  source: number; after: string; before: string; atJoin: boolean }
/**
 * A wordless stretch this long that a pass leaves playing is accounted for: cut, or kept for what the viewer sees or
 * hears in it. The default when the check isn't given one; how long a silence may play unremarked is the skill's pace,
 * so the default is the dead air the shipped dialogue skill describes, about a second. It was 2 s: passes left five times the
 * published editor's pauses of a second or more and asked about none of them (benchmarks/safety-only-sol-2026-11-21).
 */
export const SILENCE_LEFT_SECONDS = 1;
/**
 * A stretch of one recording the edit plays for a moment between two cuts in it, such as a lone "Wow." between two
 * trimmed waits or a word left between a retake and a pause. Timeline seconds. `cutBefore` and `cutAfter` are the
 * seconds of the recording each of the two cuts takes out, and `plays`, `before` and `after` the words played in it and
 * either side of it.
 */
export interface ShortPiece { id: string; from: number; to: number; seconds: number; mediaId: string;
  /** Where it plays in the recording. */
  source: TimeRange; plays: string; before: string; after: string; cutBefore: number; cutAfter: number;
  /** Words the cut before this piece took out (omitted when that cut removed only silence/a pause). */
  removedBefore?: string;
  /** Words the cut after this piece took out (omitted when that cut removed only silence/a pause). */
  removedAfter?: string;
  /** Transcript gap in seconds just before this piece (adjustCut deltaEnd < 0). It may contain sound. */
  silenceBefore?: number;
  /** Transcript gap in seconds just after this piece (adjustCut deltaStart > 0). It may contain sound. */
  silenceAfter?: number }
/**
 * A piece between two cuts shorter than this is listed by the check when it isn't given a length. How short a piece
 * plays as a stutter is the skill's pace, so the default is the shipped dialogue skill's, about a second. Passes left
 * about twice the published editor's pieces under a second, and nothing they read showed them one: each comes from two
 * cuts made apart, and the pass reads the recording, not the edit it leaves (benchmarks/dead-air-sol-2026-11-21).
 */
export const SHORT_PIECE_SECONDS = 1;
/**
 * A spoken phrase this many dB quieter (85th-percentile RMS) than neighboring speech on both sides (or 3 dB quieter
 * still at the start or end of a track with speech on only one side) is flagged as muttered or off-energy dialogue.
 */
export const QUIET_PHRASE_DROP_DB = 12;
/** A spoken phrase still playing on the edit that is much quieter than the speech beside it (muttered dialogue or aside). */
export interface QuietDialogue {
  id: string;
  start: number;
  end: number;
  seconds: number;
  mediaId: string;
  /** Where the phrase sits in its source recording. */
  source: TimeRange;
  text: string;
  before: string;
  after: string;
  /** 85th-percentile RMS of this phrase as played (with clip volume), in dBFS. */
  levelDbfs: number;
  /** 85th-percentile RMS of neighboring speech just before this phrase, in dBFS. */
  beforeDbfs?: number;
  /** 85th-percentile RMS of neighboring speech just after this phrase, in dBFS. */
  afterDbfs?: number;
  /** True when the phrase borders a cut on either side. */
  atJoin: boolean;
}
/** A join whose sound, read letter by letter, doesn't match the words the transcript says it plays. */
export interface JoinHearing { at: number; mediaId: string; side: "out" | "in"; issue: "clipped" | "fragment"; heard: string;
  /** A clipped word: the transcript's word the cut goes through. */
  expected?: string;
  /** A fragment: the kept word beside it, which plays whole, and where it starts (in) or ends (out) in the recording. */
  keptWord?: string; keptWordAt?: number;
  source: number }
/**
 * A join that took words out of a sentence, with what the edit plays either side of it (`FragmentEvidence`). `at` is the
 * join in timeline seconds, `out` and `in` where the removed stretch starts and ends in the recording, and `lastWord`
 * and `firstWord` the transcript's indices of the last word played before it and the first after it when the transcript
 * has a matching word there.
 */
export interface JoinFragment extends FragmentEvidence { id: string; at: number; mediaId: string; out: number; in: number;
  /** A moved join's recording after it, when that isn't `mediaId`'s. */
  inMediaId?: string }
/** How many played joins have a side in a recording whose language can't be read letter by letter, and the timeline seconds they span. */
export interface UnheardJoins { mediaId: string; reason: string; joins: number; from: number; to: number }
/**
 * A join whose sound, transcribed afresh from the finished edit, doesn't say what the check's own reading says it plays.
 * `at` is the join in timeline seconds, `out` and `in` its edges in the recordings (`inMediaId` the recording after it
 * when that is another). `heard` is what the read-back heard either side of it and `expected` what the transcript and
 * scan say plays, each with ‖ at the join; `missing` the words beside the join the read-back didn't hear, and `extra`
 * the words it heard there that the reading doesn't have.
 */
export interface ReadBackJoin { id: string; at: number; mediaId: string; out: number; in: number; inMediaId?: string; heard: string; expected: string;
  missing: string[]; extra: string[] }
/**
 * A word a listener heard break off as the finished edit plays. The listener is a run of its own that hasn't read the
 * transcript and only writes down what it hears: a transcript joins a false start to the line said after it, and a
 * model that has read it hears it that way too (the start of “All— the major AI labs” passed the editing model, its
 * closing check and the final review in three edits of one recording, 2026-12-15).
 */
export interface HeardSlip {
  id: string;
  /** Where it plays, in timeline seconds. */
  at: number;
  /** What was written down around it. The word it breaks off on ends in a dash. */
  heard: string;
  mediaId: string;
  /** Where it is in its recording: the word, or the space between the words either side when the transcript lacks it. */
  source: TimeRange;
  /** The word's index in the recording's transcript, when the transcript has it. */
  word?: number;
}
export const REPEAT_AUDIT_LISTS = ["shortPieces", "repeats", "silences", "quietPhrases", "fragments", "readBack", "slips", "pictures", "joins", "unrecommended", "openFlags"] as const;
export type RepeatAuditList = (typeof REPEAT_AUDIT_LISTS)[number];

export interface RepeatAuditResult {
  version: string;
  /** The version the check named, when the edit had moved on from it and the check read the current one instead. */
  readInsteadOf?: string;
  heard: number;
  remaining: number;
  /** Total entries in each non-empty finding list on this version, before `offset` and `only`. */
  counts?: Partial<Record<RepeatAuditList, number>>;
  repeats: RepeatEvidence[];
  /** Wordless stretches still playing that the pass has neither cut nor kept. They count in `remaining`. */
  silences?: SilenceLeft[];
  /** Pieces between two cuts shorter than the length asked, that the pass has neither changed nor kept. They count in `remaining`. */
  shortPieces?: ShortPiece[];
  /** Spoken phrases still playing that are much quieter than the speech beside them (muttered dialogue or aside), that the pass has neither cut nor kept. They count in `remaining`. */
  quietPhrases?: QuietDialogue[];
  /** Words a listener heard break off as the edit plays, that the pass has neither cut nor kept. They count in `remaining`. */
  slips?: HeardSlip[];
  /** How many passages of the edit no listener has written down yet, and why. */
  slipsUnheard?: { passages: number; reason: string };
  /** Slips this call kept though the run, which can hear, never heard the edit play them. They stay kept, and the final review is shown them. */
  keptUnheard?: Array<Pick<HeardSlip, "id" | "at" | "heard">>;
  /**
   * Joins that divide a sentence and that the pass has neither repaired nor kept, 25 from `offset`: a stray word, a
   * sentence cut off, or a join that reads whole. They count in `remaining`.
   */
  fragments?: JoinFragment[];
  staged: number;
  nextOffset?: number;
  unavailable?: { mediaId: string; reason: string }[];
  /** Joins in scope that sound cut through a kept word or play a leftover of a removed one. */
  joins?: JoinHearing[];
  /** Joins in scope with a side that wasn't heard, per recording. */
  unheardJoins?: UnheardJoins[];
  /**
   * Joins whose sound, read back from the finished edit, doesn't say what the check's reading says it plays, that the
   * pass has neither changed nor kept, 25 from `offset`. They count in `remaining`.
   */
  readBack?: ReadBackJoin[];
  /** Why some joins, or all of them, weren't read back. */
  readBackUnread?: string;
  /**
   * What the picture does that the pass has neither changed nor kept: a brief picture, a camera framing shift or jump
   * cut right after returning from full-screen B-roll or a full-screen graphic, a recording off picture while it still
   * shows what it showed, a glide across a screen change, text cut off by the frame's edge, content under an inset,
   * text too small to read, visible video player controls, a blank/loading screen, or a graphic drawn with problems
   * that nobody has settled. They count in `remaining`.
   */
  pictures?: PictureCheckFinding[];
  /**
   * Cuts this pass staged for review that it hasn't saved a recommendation for, by their pass (`changeId`) and place in
   * its review (`index`), with where they are on this version when that can be read. `held` when Scarlet held the cut's
   * join for a closer look. Once the run ends each is the editor's call. They don't count in `remaining`.
   */
  unrecommended?: { changeId: string; index: number; summary?: string; held?: true; start?: number; end?: number }[];
  /**
   * For a run that hears: how many joins the check read that this run hasn't heard the edit play, on this version or
   * an earlier one that played the same join, how many it has, and passages that hold the rest, up to 12. They don't
   * count in `remaining`.
   */
  notHeard?: { joins: number; heard: number; listen: Array<{ from: number; to: number; joins: number }> };
  /** Doubts this run raised with edit_flag that still hold their edits in Needs review. They don't count in `remaining`. */
  openFlags?: { changeId: string; spot: number; check: string; label?: string; location?: { version: string; range: TimeRange } }[];
}

/**
 * Text whose usual line height is below this percent of the video's height (about 27 px at 1080p) is listed by the
 * closing check as `smallText` when it isn't given another bar. Matches what the shipped screen-framing skill says.
 */
export const SMALL_TEXT_PERCENT = 2.5;

/**
 * A height in percent of a 16:9 video's, as the percent of this video's that is as tall in the hand. A phone shows a video
 * as wide as itself, so a line on a 9:16 one is about three times as tall there (found in review, 2026-12-15).
 */
export const textPercentFor = (percent: number, { width, height }: { width: number; height: number }) => percent * (width / height) / (16 / 9);

/** The heights of lines, in percent of this video's, that a phone showed readable and that it did not: from 19 settled frames of three 16:9 edits (2026-12-15). */
export function phoneText(canvas: { width: number; height: number }) {
  const [could, couldNot] = [2.7, 2.1].map(percent => Math.round(textPercentFor(percent, canvas) * 10) / 10) as [number, number];
  return { could, couldNot };
}

/** How tall text has to be on this video to be read on a phone. */
export function readOnAPhone(canvas: { width: number; height: number }): string {
  const { could, couldNot } = phoneText(canvas);
  return `On a phone, lines of ${could} or more could be read and lines of ${couldNot} or less could not.`;
}

/**
 * Seconds at the start of the video or after a full-screen overlay or B-roll ends within which a framing or zoom
 * change is listed by the save report and closing check (`returnFraming`) when no other bar is given. Matches what
 * the shipped punch-in skill says.
 */
export const RETURN_FRAMING_SECONDS = 3;

/**
 * Seconds of steady wide hold between zooming out and zooming right back in below which the pair is listed by the save
 * report and closing check (`cameraMotion` `quickReversal`).
 */
export const CAMERA_MOTION_GAP_SECONDS = 2;

/** A picture finding the closing check lists, read by Scarlet's MCP server on the version checked. */
export const PictureCheckFinding = z.object({
  id: z.string().min(1),
  kind: z.enum(["brief", "returnFraming", "cameraMotion", "graphicEndBeforeCut", "graphicHoldsDuringReturn", "offPicture", "moveAcrossCut", "clippedText", "underCover", "smallText", "blankScreen", "playerControls", "graphicProblems"]),
  from: z.number().finite(), to: z.number().finite(),
}).passthrough();
export type PictureCheckFinding = z.infer<typeof PictureCheckFinding>;

/** Subtracting two times in seconds can land a hair past an exact limit (16.1 - 8.1 > 8): a window that long still counts. */
const WINDOW_SLACK = 1e-6;

export const RepeatAuditRequest = z.object({
  version: z.string().min(1), startedAt: z.string().optional(),
  keep: z.array(z.object({ id: z.string().min(1), reason: z.string().trim().min(1).max(300) })).max(100).default([]),
  offset: z.number().int().nonnegative().default(0),
  only: z.enum(REPEAT_AUDIT_LISTS).optional(),
  silencesFrom: z.number().finite().min(0.3).max(30).default(SILENCE_LEFT_SECONDS),
  piecesUnder: z.number().finite().min(0.1).max(10).default(SHORT_PIECE_SECONDS),
  /**
   * The longest passage of the edit this run hears at once, itself or through a model that listens for it; omitted
   * when it can't hear. The check then lists the joins it hasn't heard the edit play (`notHeard`).
   */
  listenSeconds: z.number().finite().positive().max(600).optional(),
  /** Older hosts send a wait time on every check. Only an explicit request starts new listening. */
  includeListening: z.boolean().optional(),
  /** How long to wait for requested listening, in seconds. Zero returns immediately. */
  hearSeconds: z.number().finite().nonnegative().max(240).optional(),
  /**
   * What the picture does on `version`, read beside the dialogue: the check counts what isn't kept. A long or very
   * fast-cut video has hundreds of them.
   */
  pictures: z.object({ version: z.string().min(1), findings: z.array(PictureCheckFinding).max(5000) }).optional(),
});

/**
 * Scene mode decodes every frame of its window to find the shot changes, so its window is bounded. Evenly spaced
 * frames cost the same over any window: a long one is read by going straight to each of its frames.
 */
export const SCENE_SHEET_SECONDS = 120;
export const SheetOptions = {
  from: z.number().finite().nonnegative(), to: z.number().finite().positive(),
  count: z.number().int().min(1).max(12).default(9),
  mode: z.enum(["uniform", "scene", "activity"]).default("uniform").describe(`Sampling mode: uniform, scene (up to ${SCENE_SHEET_SECONDS} s per window), or activity (up to 12 s per window)`),
  focus: z.number().finite().nonnegative().optional().describe("Include frames immediately before and at this time; must satisfy from <= focus < to (strictly less than to)"),
};
export const SheetRequest = z.object({
  ...SheetOptions, mediaId: z.string().min(1).optional(), version: z.string().min(1).optional(),
  overview: z.literal(true).optional(),
}).refine(v => !v.mediaId || !v.version, "Choose source mediaId or timeline version")
  .refine(v => !v.overview || (v.version && v.version !== "head" && v.mode === "uniform" && v.count === 4 &&
    v.focus === undefined && v.to - v.from <= SCENE_SHEET_SECONDS + WINDOW_SLACK), "Use a bounded placement on the reviewed version")
  .refine(v => v.to > v.from, "Choose a window that ends after it starts")
  .refine(v => v.mode !== "scene" || v.to - v.from <= SCENE_SHEET_SECONDS + WINDOW_SLACK, `Look for shot changes in windows up to ${SCENE_SHEET_SECONDS} seconds`)
  .refine(v => v.mode !== "activity" || v.to <= v.from + 12 + WINDOW_SLACK, "Check screen activity in windows up to twelve seconds")
  .refine(v => v.focus === undefined || (v.focus >= v.from && v.focus < v.to), "Focus must be within the window");
/** Moments of an edit as the viewer would see them: a saved version, or that version with `ops` applied and not saved. */
export const TimelinePicturesRequest = z.object({
  branch: z.string().trim().min(1).max(80).optional(),
  version: z.string().min(1),
  ops: z.array(z.record(z.unknown())).max(2000).optional(),
  times: z.array(z.number().finite().nonnegative()).min(1).max(12),
  /** The picture's longer side in pixels; never past the video's own size. */
  width: z.number().int().min(320).max(7680).default(960),
  /** Only this part of the picture, drawn from the video at its own size: [left, top, right, bottom] as fractions of it. */
  area: z.array(z.number().min(0).max(1)).length(4).refine(([l, t, r, b]) => r! > l! && b! > t!, "Give an area that ends right of and below where it starts").optional(),
});
/** Moments of a saved version whose finished picture is read for its text, as a recording's screen is. */
export const TimelineTextRequest = z.object({
  version: z.string().min(1),
  times: z.array(z.number().finite().nonnegative()).min(1).max(24),
});
/** A bounded, lossless sample for measurements. Crops are measured on these pixels without drawing another frame. */
export const PictureInspectionRequest = TimelinePicturesRequest.extend({
  colorSamples: z.boolean().optional(),
  /** Independent effects-only alternatives on the same version, in display order. */
  colorVariants: z.array(TimelinePicturesRequest.shape.ops.unwrap().min(1)).min(1).max(3).optional(),
})
  .refine(r => !r.colorVariants || (r.colorSamples && !r.ops?.length && r.width <= 640),
    "Compare grades on the saved edit using color samples at most 640 px wide")
  .refine(r => !r.colorSamples || (!r.area && r.width <= 768 && r.times.length <= 6),
    "Color samples use whole frames up to 768 px and six times per call");
/** Moments of a saved version whose frames are drawn at the video's size and read for flat strips along their edges. */
export const TimelineEdgesRequest = z.object({
  branch: TimelinePicturesRequest.shape.branch,
  version: z.string().min(1),
  times: z.array(z.number().finite().nonnegative()).min(1).max(12),
});
/** Each moment's strips: how many pixels of the video deep, for the sides that have one. */
/** A line of text on a finished frame, its box as fractions of the frame (left, top, right, bottom). */
export interface TimelineTextLine { text: string; box: [number, number, number, number] }
export interface TimelineTextResult { pictures: Array<{ time: number; lines: TimelineTextLine[] }> }
export interface TimelineEdgesResult {
  frames: Array<{ time: number; sides: Partial<Record<"top" | "bottom" | "left" | "right", number>> }>;
}
/** Up to 24 source windows whose frame-to-frame change is measured without drawing a sheet. */
export const PictureActivityRequest = z.object({
  windows: z.array(z.object({ mediaId: z.string().min(1), from: z.number().finite().nonnegative(), to: z.number().finite().positive() })
    .refine(w => w.to > w.from && w.to - w.from <= 120 + WINDOW_SLACK, "Choose a positive window up to 120 seconds")).min(1).max(24),
});
/** How one source window's picture changes. Times are source seconds; areas are shares of the frame, 0 to 1. */
export interface PictureActivityWindow {
  mediaId: string; from: number; to: number;
  /** Frames that differ from the one before, of about `frames` in the window. */
  changedFrames: number; frames: number;
  largestArea?: number; typicalArea?: number;
  largestAt?: number; lastChangeAt?: number;
}
export const SourceAudioOptions = {
  voice: z.enum(["me", "other voices"]).optional().describe("Audition a confirmed isolated input; omit for the mix."),
  mediaId: z.string().min(1),
  from: z.number().finite().nonnegative(),
  to: z.number().finite().positive(),
};
export interface AcousticFiller extends TimeRange { confidence: number }
export interface DialogueDetections {
  segments: TranscriptSegment[];
  acoustic: AcousticFiller[];
  /** The requested cached speech frames are unavailable. An empty measured window has no such flag. */
  keptSideUnavailable?: true;
  speechActivity?: TimeRange[];
  /** Stable recording-local speaker numbers, in source seconds. */
  speakerTurns?: Array<TimeRange & { speaker: number }>;
  speakerIssue?: string;
  /** Sound on the confirmed other input can include playback, music or a guest. */
  otherVoiceTurns?: Array<TimeRange & { text: string; meAlsoActive: boolean }>;
  voiceRoleIssue?: string;
}
export const DialogueRangeRequest = z.object(SourceAudioOptions).omit({ voice: true })
  .refine(v => v.to > v.from, "Choose a positive source range");
/** One minute of dialogue and up to 25 seconds of context from the previous page. */
export const AcousticWordsRequest = DialogueRangeRequest.and(z.object({ audioStream: z.number().int().nonnegative().optional() }))
  .refine(v => v.to <= v.from + 85 + WINDOW_SLACK, "Choose up to 85 source seconds");
export const DialogueScanRequest = DialogueRangeRequest.and(z.object({ taskId: z.string().min(1), startedAt: z.string().datetime().optional() }));
export const JOIN_WORD_SECONDS = 8;
export const DialogueWindowRequest = DialogueRangeRequest
  .and(z.object({ taskId: z.string().min(1).optional(), startedAt: z.string().datetime().optional(),
    /** Decode just the speech surviving on one side of a proposed join, in its source clock. */
    keptSide: z.object({ audioStream: z.number().int().nonnegative().optional(),
      /** Read only prepared character emissions. Never fall back to transcription. */
      cachedOnly: z.literal(true).optional() }).optional() }))
  .refine(v => !v.keptSide || v.to <= v.from + JOIN_WORD_SECONDS + WINDOW_SLACK, `A kept-side reading covers up to ${JOIN_WORD_SECONDS} seconds`)
  .refine(v => v.to <= v.from + 60, "Choose up to sixty source seconds");
/**
 * The most audio one request reads, in seconds: up to a minute of an opening or a restart and the sentences round it.
 * Audio in a tool's result keeps to `SOURCE_AUDIO_IN_RESULT`; a file in the task folder or a `listen` call can be as long as this.
 */
export const SOURCE_AUDIO_MOST = 60;
/** The most audio a tool's result carries itself, in seconds. */
export const SOURCE_AUDIO_IN_RESULT = 8;
/**
 * The longest passage of the edit a final review may have heard a closing-check finding in to clear it. Heard in a
 * minute of the edit, a restart ("But it— it wasn't") was cleared in the transcript's words, said once (2026-12-05).
 */
export const CLEAR_HEARD_MOST = 20;
export const SourceAudioRequest = z.object(SourceAudioOptions)
  .refine(v => v.to > v.from && v.to - v.from <= SOURCE_AUDIO_MOST + WINDOW_SLACK, `Choose a source audio window up to ${SOURCE_AUDIO_MOST} seconds`);
/**
 * A stretch of the edit to hear as the viewer will, in timeline seconds (`version`, default head): every cut, crossfade,
 * level, effect and music bed the edit plays there, mixed. A recording's own audio is `SourceAudioRequest`.
 */
export const EditAudioRequest = z.object({
  version: z.string().min(1).optional(),
  from: z.number().finite().nonnegative(),
  to: z.number().finite().positive(),
}).refine(v => v.to > v.from && v.to - v.from <= SOURCE_AUDIO_MOST + WINDOW_SLACK, `Choose a stretch of the edit up to ${SOURCE_AUDIO_MOST} seconds`);
/** The edit's audio over a stretch, or the preview render it is drawn from, still being made. */
export type EditAudioResult =
  | { state: "ready"; wav: string; version: string; from: number; to: number }
  | { state: "preparing"; renderIds: string[]; version: string };
/**
 * The most seconds one clip for a model to watch plays for: half an hour (`watchClip` in @scarlet/render). Gemini 4 Neon
 * took a 30-minute MP4 whole through agy's file viewer on 2026-11-29, as 1,800 pictures and its sound in about 200,000
 * tokens, and named every word shown and sentence said in it; the viewer refuses a file past 100 MB.
 */
export const WATCH_SECONDS = 1800;
/** The most times slower a clip plays for a closer look: up to 30 pictures of each second (every frame of a 30 fps cut) for a model that reads one a second. */
export const WATCH_SLOWEST = 30;
/** About the most bytes a second of an ordinary clip weighs (a 12-minute edit full of pages: 11,300, 2026-12-15), and the least one can be watched at. */
export const WATCH_BYTES_A_SECOND = 12_000;
export const WATCH_LEAST_BYTES_A_SECOND = 5_000;
/** About how many tokens a second of a watched clip costs the model that opens it (measured: 30 minutes, 201,000). */
export const WATCH_TOKENS_A_SECOND = 110;
/** A stretch of a recording (`mediaId`, source seconds) or of the edit (`version`, timeline seconds; default head) to watch. */
export const WatchOptions = {
  mediaId: z.string().min(1).optional().describe("A recording to watch, in its own seconds. Omit to watch the edit"),
  version: z.string().min(1).optional().describe("The edit's version to watch, in timeline seconds; default head"),
  from: z.number().finite().nonnegative(),
  to: z.number().finite().positive(),
  slow: z.number().int().min(1).max(WATCH_SLOWEST).optional().describe("Play it this many times slower, without sound, for a closer look at motion or cuts: 4 gives four pictures of each second; up to 30 over a short ~0.5–1 s window shows every frame of a 30 fps cut. Default 1, at speed with sound"),
};
/** How long a stretch plays for as a clip: its length, times how much slower it plays. */
export const watchPlays = (v: { from: number; to: number; slow?: number }) => (v.to - v.from) * (v.slow ?? 1);
export const WatchClipRequest = z.object({ ...WatchOptions,
  /** The most the clip may weigh, for a harness that holds only so much sound and video (`mediaBytes`): fewer pictures and plainer sound. */
  mostBytes: z.number().int().positive().optional() })
  .refine(v => !v.mediaId || !v.version, "Choose a recording (mediaId) or a version of the edit, not both")
  .refine(v => v.to > v.from && watchPlays(v) <= WATCH_SECONDS + WINDOW_SLACK, `Choose a stretch that plays for up to ${WATCH_SECONDS / 60} minutes`);
/** A small MP4 to watch, or the clip (and the preview of the edit it is drawn from) still being made. */
export type WatchClipResult =
  | { state: "ready"; mp4: string; clock: "source" | "edit"; id: string; from: number; to: number; sound: boolean; labelled: boolean; slow: number }
  | { state: "preparing"; renderIds: string[] };
/** Seconds of sound one sound picture holds. */
export const SOUND_PICTURE_SECONDS = 15;
export const SoundPictureOptions = {
  mediaId: z.string().min(1),
  from: z.number().finite().nonnegative().describe("Start of the passage, source seconds"),
  to: z.number().finite().positive().describe("End of the passage, source seconds, up to 15 s after the start"),
  remove: z.array(z.object({ start: z.number().finite().nonnegative(), end: z.number().finite().positive() })).max(6).optional()
    .describe("Source ranges inside the passage to take out. The picture then has a second row: the passage as it would play with them out."),
  voice: SourceAudioOptions.voice,
};
export const SoundPictureRequest = z.object({ ...SoundPictureOptions,
  /** The transcript's words in the passage, drawn at their times. */
  words: z.array(z.object({ text: z.string(), start: z.number().finite(), end: z.number().finite() })).max(300).optional() })
  .refine(v => v.to > v.from && v.to - v.from <= SOUND_PICTURE_SECONDS + WINDOW_SLACK, "Choose a passage of up to fifteen source seconds");
/** Where each row's sound sits in a sound picture, in pixels, so a position can be turned into a time. */
export interface SoundPictureLayout {
  width: number; height: number; pixelsPerSecond: number;
  rows: Array<{ shows: "recorded" | "cut"; top: number; bottom: number; left: number; right: number; seconds: number }>;
}
export const CutReviewOptions = {
  changeId: z.string().min(1),
  index: z.number().int().nonnegative().default(0).describe("Zero-based chronological cut or changed spot"),
  edge: z.enum(["start", "end"]).default("start").describe("Boundary of a changed span to inspect"),
  handles: z.number().min(0.25).max(3).default(1.5).describe("Seconds either side of the boundary"),
  includeAudio: z.boolean().default(false).describe("Include short WAV auditions when your client can consume audio"),
};
export const InspectionReviewRequest = z.object(CutReviewOptions);
export interface CutEvent extends TimeRange {
  kind: "black" | "freeze" | "level-rise" | "level-drop";
  deltaDb?: number;
}
export type ReviewPose = { at: number; x: number; y: number; scale: number; rotation: number };
export type ReviewMove = { from: ReviewPose; to: ReviewPose };
export type ReviewPassage = TimeRange & { transcript?: string };
export interface PictureReview {
  version: string;
  moves: ReviewMove[];
  movesTruncated?: true;
  rows: Array<ReviewPassage & {
    kind: "graphic" | "image" | "video" | "camera";
    /** Approximate spoken cues in edit seconds, bounded per visual row. */
    wordTimes?: Array<[start: number, end: number, text: string]>;
    before?: ReviewPassage;
    after?: ReviewPassage;
    framing: ReviewPose[];
  }>;
}

export interface InspectionWindow {
  label: string;
  clock: "source" | "timeline";
  id: string;
  range: TimeRange;
  focus?: number;
  timestamps: number[];
  changedFrames?: number;
  columns: number;
  jpeg: string;
  events?: CutEvent[];
  wav?: string;
  /** Something about the picture its reader should know, such as labels Scarlet couldn't draw. */
  note?: string;
}
export type InspectionResult =
  | { state: "preparing"; renderIds: string[] }
  | { state: "ready"; windows: InspectionWindow[]; index?: number; total?: number; newEvents?: CutEvent[] };
