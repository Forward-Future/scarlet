/**
 * Read-only tools that let any model verify an edit from measurements: the edited transcript in
 * playback order, a deterministic audit of each join, version diffs and a per-media profile.
 */
import { basename } from "node:path";
import { z } from "zod/v3";
import { CapturePhrases, DEFAULT_RESULT_CHARS, readOnAPhone, ScarletApiError, type LayoutCheckResult, type ProjectDetail, type ScarletClient, type SoundLevels, type WaveformResponse } from "@scarlet/shared";
import { sourceAt, timelineDuration, type MediaClip, type Project, type Timeline, type TimeRange, type TranscriptWord } from "@scarlet/timeline";
import { heardWords } from "./heard-words.js";
import { auditJoin, formatTimelineTranscript, heardOnlyVerbatim, joinTook, misplacedVerbatim, newJoins, timelineJoins, timelineWords, type HeardOnly, type JoinAudit, type TimelineJoin, type TimelineWord } from "./timeline-perception.js";
import { pictureEntranceReader } from "./picture-entrance.js";
import { measuredDenoise, noiseReductionOptions } from "./noise-reduction.js";
import { levelProfile, pauseStats, retakeGroups } from "./media-profile.js";
import { json, noteEvidenceMiss, text, type ToolRegistrar } from "./tool-result.js";
import { requireMediaAsset } from "./media-state.js";
import { OTHER_INPUT, pct1, round2, round3 } from "./analysis.js";
import { placesOf, readAloud, type PictureLine } from "./read-aloud.js";
import { passagesRead, passagesShown, recordingPlaces, screensBeside } from "./reads-shown.js";
import { pagesOpen, type RecordingText } from "./pages-open.js";
import { readArtifact } from "./workspace-files.js";
import { screenReadings, type ScreenLine } from "./screen-reading.js";
import { motionSpans, type DetailFrame, type MotionSecond } from "./screen-motion.js";
import { picturesOn, type RecordingCut } from "./brief-pictures.js";
import { standingText } from "./screenStanding.js";

interface PerceptionDeps {
  tool: ToolRegistrar;
  client: ScarletClient;
  projectId: string;
  /**
   * A version read to measure or compare, which leaves the base of the agent's next edit alone. Every read here is one:
   * only timeline_get, timeline_at and project_get move that base.
   */
  peekTimeline(version: string): Promise<Timeline>;
  /** The portion of an edited transcript actually returned to the agent. */
  readPassage(version: string, range: { start: number; end: number }): void | Promise<void>;
  getProject(): Promise<Pick<ProjectDetail, "project">>;
  /**
   * A media's words in transcript_get order (index = stable word index), or null without a transcript.
   * With `through`, only words whose times are final up to that source second: it rejects while alignment hasn't reached it.
   */
  transcriptWords(mediaId: string, prepareMissing?: boolean, through?: number): Promise<TranscriptWord[] | null>;
  /** Of these words of a recording (transcript index, source seconds), the ones heard only on the input its dialogue isn't on. */
  otherInputWords?(mediaId: string, words: Array<{ index: number; start: number; end: number }>): Promise<Set<number>>;
  /** Note the list a tool showed the model word indices from, so a reference read from it resolves against the same list. */
  showWords?(mediaId: string, words: readonly TranscriptWord[]): void;
  /** The source second up to which a media's word times, as last read, are final. Infinity once they all are, and for a media with no transcript. */
  settledThrough(mediaId: string): number;
  /** 20 ms levels with voice activity for a source window. */
  readLevels(mediaId: string, from: number, to: number): Promise<WaveformResponse>;
  /** Levels without voice activity, at any resolution, preparing a missing waveform. */
  readWaveform(mediaId: string, from: number, to: number, points: number): Promise<WaveformResponse>;
  /** Note on stderr a read that failed and was answered without. Media still being prepared is not one. */
  unavailable(what: string, err: unknown): void;
  /** What a fresh run would have on picture instead, over a whole version (`layout-check`), for a run that places pictures. */
  layouts?(version: string): Promise<LayoutCheckResult>;
  /** The task's own folder, where the agent keeps its files. */
  artifactDir(): Promise<string> | string;
  /** Whether this run has the frame tools: its harness shows the model images and the editor left them on. */
  seesFrames: boolean;
  /** Character target for paging long text responses (`AgentCapabilities.resultChars`). */
  resultChars?: number;
}

/** Outgoing side: what was heard before the join and what was removed after it. */
const OUT_WINDOW = [1, .3] as const;
const IN_WINDOW = [.3, 1] as const;
const MAX_AUDITS = 40;
const LAYOUTS_NEXT = "Each is a stretch a fresh reader of the whole edit would lay out another way, by the editor's own rules. Settle every one before going on: change it, or, where you know better, leave it and say why in your closing words.";
/** Moments of the finished picture read in one go, and the seconds one answer may spend on them. */
const LOOKS_AT_ONCE = 8, LOOKS_SECONDS = 75;
/** The picture readings a recording has, by their endpoint, and what each reads of it. */
const PICTURE_READS = { "screen-text": "its text", "screen-motion": "its picture's changes", "picture-cuts": "its cuts", faces: "its faces" } as const;

export function registerPerception(deps: PerceptionDeps) {
  const { tool, client } = deps;
  const without = <T>(what: string, fallback: T) => (err: unknown) => { deps.unavailable(what, err); return fallback; };

  async function wordsFor(tl: Timeline, project: Project) {
    const ids = new Set<string>();
    for (const t of tl.tracks) for (const c of t.clips) if (c.kind === "media") ids.add(c.mediaId);
    const spoken = [...ids].filter(id => {
      const m = project.media.find(x => x.id === id);
      return m && (m.kind === "audio" || m.hasAudio);
    });
    const map = new Map<string, TranscriptWord[]>();
    for (const id of spoken) {
      const words = await deps.transcriptWords(id, false);
      if (words) map.set(id, words);
    }
    // Nothing transcribed yet: prepare the sources the edit plays.
    if (!map.size) for (const id of spoken) {
      const words = await deps.transcriptWords(id, true);
      if (words) map.set(id, words);
    }
    return map;
  }

  const wordsAsHeard = (tl: Timeline, transcripts: Map<string, TranscriptWord[]>, range: { start: number; end: number }) =>
    heardWords(client, deps.projectId, tl, transcripts, range, (mediaId, err) => deps.unavailable(`failed to read the verbatim words saved for ${mediaId}`, err));

  /**
   * The recordings whose picture plays in a range of a timeline and their source seconds there: `mediaId`, or by default
   * every one whose sound isn't heard (the screen beside a camera), else every one.
   */
  function pictureSources(tl: Timeline, project: Project, range: { start: number; end: number }, heardFrom: ReadonlySet<string>, mediaId?: string, onlyPlaying = false) {
    const pictures = new Map<string, Array<{ sourceIn: number; sourceOut: number }>>();
    for (const track of tl.tracks) if (track.kind === "video" && !track.hidden) for (const c of track.clips) {
      if (c.kind !== "media" || c.enabled === false || project.media.find(m => m.id === c.mediaId)?.kind !== "video") continue;
      if (c.timelineIn > range.end || c.timelineIn + (c.sourceOut - c.sourceIn) / (c.speed ?? 1) < range.start) continue;
      // Screen motion reads only the source seconds the range plays (keeping the start inside the recording, which a clip
      // can run past), so a short range of a long recording reads its own minute first; screen text joins a line across
      // neighbouring minutes, so it reads the clip's whole span.
      const a = sourceAt(c, range.start), b = sourceAt(c, range.end), end = project.media.find(m => m.id === c.mediaId)?.duration ?? Infinity;
      pictures.set(c.mediaId, [...pictures.get(c.mediaId) ?? [],
        onlyPlaying ? { sourceIn: Math.max(c.sourceIn, Math.min(a, b, end)), sourceOut: Math.min(c.sourceOut, Math.max(a, b)) } : c]);
    }
    if (mediaId && !pictures.has(mediaId)) throw new Error(`${mediaId}'s picture doesn't play in ${range.start.toFixed(1)}-${range.end.toFixed(1)} s of version ${tl.version}.`);
    const shown = mediaId ? [mediaId] : [...pictures.keys()].filter(id => !heardFrom.has(id));
    return (shown.length ? shown : [...pictures.keys()]).map(id => {
      const clips = pictures.get(id)!;
      return { id, from: Math.max(0, Math.min(...clips.map(c => c.sourceIn)) - 1), to: Math.max(...clips.map(c => c.sourceOut)) + 1 };
    });
  }

  /** A picture reading of each recording (`screen-text`, `screen-motion`, `picture-cuts`, `faces`), waiting up to `wait` seconds for what isn't read yet. */
  async function readPictures<T>(kind: keyof typeof PICTURE_READS, sources: Array<{ id: string; from: number; to: number }>, wait: number) {
    const reads = await Promise.all(sources.map(async ({ id, from, to }) => ({ id,
      read: await client.get<{ from: number; to: number; readSeconds: number; done: boolean; error?: string } & T>(
        `/projects/${encodeURIComponent(deps.projectId)}/media/${encodeURIComponent(id)}/${kind}?from=${from}&to=${to}&wait=${wait}`) })));
    const what = PICTURE_READS[kind];
    const unread = reads.filter(({ read }) => !read.done).map(({ id, read }) =>
      `${id}: ${read.readSeconds.toFixed(0)} of ${(read.to - read.from).toFixed(0)} s of ${what} read so far${read.error ? `, stopped: ${read.error}` : ", still reading: call again for the rest"}`);
    return { reads, unread };
  }

  /** The recordings whose text is read right through. One still being read would seem to have nothing open for the rest. */
  const readThrough = (reads: ReadonlyArray<{ id: string; read: { from: number; to: number; done: boolean; spans: ScreenLine[] } }>): RecordingText[] =>
    reads.filter(({ read }) => read.done).map(({ id, read }) => ({ mediaId: id, lines: read.spans, from: read.from, to: read.to }));

  /**
   * The readings aloud from the screen on a timeline (screen_reading) and the pages open through it, with how far each
   * recording's text is read. `wait` is how many seconds a text not read yet may hold the answer. Undefined when the
   * timeline plays no transcribed speech.
   */
  async function readingsOn(tl: Timeline, project: Project, range: { start: number; end: number }, opts: { mediaId?: string; wait: number }) {
    const transcripts = await wordsFor(tl, project);
    if (!transcripts.size) return undefined;
    const heard = await wordsAsHeard(tl, transcripts, range), spoken = new Set(heard.map(w => w.mediaId));
    const sources = pictureSources(tl, project, range, spoken, opts.mediaId);
    const { reads, unread } = await readPictures<{ spans: ScreenLine[] }>("screen-text", sources, opts.wait);
    const readings = screenReadings(tl, heard, new Map(reads.map(({ id, read }) => [id, read.spans])))
      .filter(r => r.to >= range.start && r.from <= range.end);
    return { readings, ids: sources.map(s => s.id), unread, pages: pagesOpen(readThrough(reads), recordingPlaces(tl, sources.map(s => s.id), spoken), range) };
  }

  /**
   * The passages read aloud off a recording's screen, whether or not it is on picture, how each plays on the finished
   * picture, and the pages it had open and when the picture was away from each. The frames are read a few at a time for
   * `seconds`; what they hold is kept, so a second ask carries on.
   */
  async function readsShownOn(tl: Timeline, project: Project, range: { start: number; end: number }, opts: { mediaId?: string; wait: number; seconds: number }) {
    const started = Date.now();
    const transcripts = await wordsFor(tl, project);
    const words = transcripts.size ? await wordsAsHeard(tl, transcripts, range) : [];
    if (!words.length) return undefined;
    const { places, sources } = screensBeside(tl, project.media, words, opts.mediaId);
    const { reads, unread } = await readPictures<{ spans: ScreenLine[] }>("screen-text", sources, opts.wait);
    const passages = passagesRead(words, new Map(reads.map(({ id, read }) => [id, read.spans])), places);
    const looks = [...new Set(passages.flatMap(p => p.looks))].sort((a, b) => a - b), picture = new Map<number, PictureLine[]>();
    for (let i = 0; i < looks.length && (!i || Date.now() - started < opts.seconds * 1000); i += LOOKS_AT_ONCE) {
      const { pictures } = await client.timelineText(deps.projectId, { version: tl.version!, times: looks.slice(i, i + LOOKS_AT_ONCE) });
      for (const { time, lines } of pictures) picture.set(time, lines);
    }
    if (picture.size < looks.length) unread.push(`${picture.size} of ${looks.length} moments of the finished picture looked at so far: call again for the rest`);
    return { ids: sources.map(s => s.id), unread, passages: passagesShown(passages, words, picture, project.settings.width / project.settings.height),
      pages: pagesOpen(readThrough(reads), places, range, picturesOn(tl, project.media, project.settings)) };
  }

  /** Where the picture of each screen recording changes on a timeline (screen_motion), with how far each is read. */
  async function motionOn(tl: Timeline, project: Project, range: { start: number; end: number }, opts: { mediaId?: string; wait: number }) {
    const transcripts = await wordsFor(tl, project).catch(without("failed to read the words heard on the timeline", new Map<string, TranscriptWord[]>()));
    const heard = new Set(transcripts.size ? timelineWords(tl, transcripts, range).map(w => w.mediaId) : []);
    const sources = pictureSources(tl, project, range, heard, opts.mediaId, true);
    const { reads, unread } = await readPictures<{ seconds: MotionSecond[] }>("screen-motion", sources, opts.wait);
    return { spans: motionSpans(tl, new Map(reads.map(({ id, read }) => [id, read.seconds])), range), ids: sources.map(s => s.id), unread };
  }

  /**
   * What recordings show over ranges of their source seconds, whether or not their picture plays there (their text and
   * where their picture changes), with the words heard over a range of the timeline: the evidence for the video beside a
   * framed stretch.
   */
  async function besideOn(tl: Timeline, project: Project, sources: Array<{ id: string; from: number; to: number }>, range: { start: number; end: number }, wait: number,
    clocks: Array<{ id: string; from: number; to: number }> = []) {
    const videos = new Set(project.media.filter(m => m.kind === "video").map(m => m.id));
    const videoSources = sources.filter(s => videos.has(s.id));
    const [text, motion, cuts, transcripts, eyes] = await Promise.all([
      readPictures<{ spans: ScreenLine[] }>("screen-text", videoSources, wait),
      readPictures<{ seconds: MotionSecond[]; detail?: DetailFrame[] }>("screen-motion", videoSources, wait),
      readPictures<{ cuts: RecordingCut[] }>("picture-cuts", videoSources, wait),
      wordsFor(tl, project).catch(without("failed to read the words heard on the timeline", new Map<string, TranscriptWord[]>())),
      // Where the speaker looks, in the picture of the recording heard beside each stretch: its face seen longest there.
      readPictures<{ tracks: Array<{ track: number; seconds: number }>; spans: Array<{ track: number; start: number; end: number; eyesDown?: number; box: number[] }> }>(
        "faces", clocks.filter(c => videos.has(c.id)), wait).then(({ reads, unread }) => ({ unread,
        spans: reads.map(({ id, read }) => {
          const main = [...read.tracks].sort((a, b) => b.seconds - a.seconds)[0]?.track;
          return [id, read.spans.filter(s => s.track === main)] as const;
        }) })).catch(without("failed to read where the speaker looks", { spans: [], unread: [] })),
    ]);
    return {
      evidence: {
        lines: new Map(text.reads.map(({ id, read }) => [id, read.spans])),
        seconds: new Map(motion.reads.map(({ id, read }) => [id, read.seconds])),
        motionRead: new Set(motion.reads.filter(({ read }) => read.done).map(({ id }) => id)),
        detail: new Map(motion.reads.map(({ id, read }) => [id, read.detail ?? []])),
        cuts: new Map(cuts.reads.map(({ id, read }) => [id, read.cuts])),
        words: transcripts.size ? timelineWords(tl, transcripts, range) : [],
        eyes: new Map(eyes.spans),
      },
      unread: [...text.unread, ...motion.unread, ...cuts.unread, ...eyes.unread],
    };
  }

  /**
   * The cuts in each recording whose picture plays on a timeline — silent inserts/screen recordings as well as
   * audible B-roll overlays (anything other than the primary spoken camera on the bottom video track), by media id,
   * with the recordings not read through yet. `wait` seconds for those.
   */
  async function cutsOn(tl: Timeline, project: Project, opts: { wait: number }) {
    const transcripts = await wordsFor(tl, project).catch(without("failed to read the words heard on the timeline", new Map<string, TranscriptWord[]>()));
    const heard = new Set(transcripts.size ? timelineWords(tl, transcripts).map(w => w.mediaId) : []);
    const baseVideo = tl.tracks.find(t => t.kind === "video" && !t.hidden);
    const primaryCamera = new Set(
      (baseVideo?.clips ?? [])
        .filter((c): c is MediaClip => c.kind === "media" && c.enabled !== false && heard.has(c.mediaId))
        .map(c => c.mediaId),
    );
    const webSources = new Set(project.media.filter(m => m.kind === "video" && m.source?.url).map(m => m.id));
    const exclude = new Set([...primaryCamera].filter(id => !webSources.has(id)));
    const sources = pictureSources(tl, project, { start: 0, end: timelineDuration(tl) }, exclude).filter(s => !exclude.has(s.id));
    const { reads, unread } = await readPictures<{ cuts: RecordingCut[] }>("picture-cuts", sources, opts.wait);
    return { cuts: new Map(reads.map(({ id, read }) => [id, read.cuts])), unread, unreadIds: reads.filter(({ read }) => !read.done).map(({ id }) => id) };
  }

  /** Audit the given joins of `tl`. Missing measurements make the audit say so instead of guessing. */
  async function auditJoins(tl: Timeline, project: Project, joins: TimelineJoin[], all = timelineJoins(tl, project)): Promise<JoinAudit[]> {
    const duration = (id: string) => project.media.find(m => m.id === id)?.duration ?? Infinity;
    const readings = new Map<string, Promise<WaveformResponse | undefined>>();
    const read = (mediaId: string, from: number, to: number) => {
      const lo = Math.max(0, from), hi = Math.min(duration(mediaId), to);
      const key = JSON.stringify([mediaId, lo, hi]);
      if (!readings.has(key)) readings.set(key, hi > lo ? deps.readLevels(mediaId, lo, hi).catch(without(`failed to read the levels of ${mediaId} for a join audit`, undefined)) : Promise.resolve(undefined));
      return readings.get(key)!;
    };
    const entrance = pictureEntranceReader(tl, project.media, project.settings.fps);
    const audits: JoinAudit[] = [];
    for (const join of joins) {
      const number = all.findIndex(j => Math.abs(j.at - join.at) < 1e-3) + 1;
      for (const side of join.tracks) {
        const [out, inn, outWords, inWords] = await Promise.all([
          read(side.out.mediaId, side.out.source - OUT_WINDOW[0], side.out.source + OUT_WINDOW[1]),
          read(side.in.mediaId, side.in.source - IN_WINDOW[0], side.in.source + IN_WINDOW[1]),
          // Words still waiting for alignment would misplace speech around the join; the levels speak alone until then.
          deps.transcriptWords(side.out.mediaId, false, side.out.source + 2).catch(without(`failed to read the words of ${side.out.mediaId} for a join audit`, null)),
          deps.transcriptWords(side.in.mediaId, false, side.in.source + 2).catch(without(`failed to read the words of ${side.in.mediaId} for a join audit`, null)),
        ]);
        const pictureEntrance = entrance(side, inWords, outWords, deps.settledThrough(side.in.mediaId));
        if (!out || !inn) {
          audits.push({ join: number, at: join.at, pictureEntrance, trackId: side.trackId,
            out: { mediaId: side.out.mediaId, source: side.out.source }, in: { mediaId: side.in.mediaId, source: side.in.source },
            levels: "", verdict: "check: no level reading for this join (waveform unavailable)" });
          continue;
        }
        const near = (list: TranscriptWord[] | null, t: number) => list?.filter(w => w.end > t - 2 && w.start < t + 2);
        audits.push({ ...auditJoin(number, join.at, side, out, inn, { out: outWords ?? undefined, in: near(inWords, side.in.source) }), pictureEntrance });
      }
    }
    return audits;
  }

  /**
   * What the scan's saved verbatim words play in these words' stretch that the transcript doesn't have. A recording
   * with no saved pages there, or a read that fails, adds nothing: the scan reads no more for this.
   */
  async function heardOnly(tl: Timeline, transcripts: Map<string, TranscriptWord[]>, shown: TimelineWord[], misplaced = false) {
    if (!shown.length) return [];
    const range = { start: shown[0]!.start, end: shown.at(-1)!.end };
    const verbatim = new Map<string, TranscriptWord[]>();
    await Promise.all([...new Set(shown.map(w => w.mediaId))].map(async mediaId => {
      const source = shown.filter(w => w.mediaId === mediaId).map(w => transcripts.get(mediaId)![w.index]!);
      const from = Math.max(0, Math.min(...source.map(w => w.start)) - 2), to = Math.max(...source.map(w => w.end)) + 2;
      const saved = await client.dialogueVerbatimWords(deps.projectId, { mediaId, from, to }).catch(without(`failed to read the verbatim words saved for ${mediaId}`, undefined));
      if (saved?.words.length) verbatim.set(mediaId, saved.words);
    }));
    if (!verbatim.size) return [];
    const heard = timelineWords(tl, verbatim, range);
    const source = (w: TimelineWord) => verbatim.get(w.mediaId)![w.index]!;
    const found = heardOnlyVerbatim(shown, heard, source);
    if (!misplaced) return found;
    // A run found both ways is told once, with where the words after it are said.
    const moved = misplacedVerbatim(shown, heard, source);
    return [...found.filter(f => !moved.some(m => m.mediaId === f.mediaId && m.start <= f.start && m.end >= f.end)), ...moved].sort((a, b) => a.start - b.start);
  }

  async function readTranscript({ version, from, to, detail }: { version?: string; from?: number; to?: number; detail: "lines" | "words" }) {
    const [tl, { project }] = await Promise.all([deps.peekTimeline(version ?? "head"), deps.getProject()]);
    const duration = timelineDuration(tl);
    const range = { start: from ?? 0, end: to ?? duration };
    const transcripts = await wordsFor(tl, project);
    if (!transcripts.size) return text(`Version ${tl.version} plays no transcribed speech.`);
    const words = timelineWords(tl, transcripts, range);
    for (const [id, list] of transcripts) deps.showWords?.(id, list);
    // A join is numbered among all the edit's joins, as timeline_join_audit numbers it.
    const all = timelineJoins(tl, project);
    const joins = all.filter(j => j.at >= range.start - 1e-3 && j.at <= range.end + 1e-3);
    const limit = detail === "words" ? 600 : 3000;
    let shown = words.slice(0, limit);
    // A word from the input the dialogue isn't on (a producer on a call) is marked, as transcript_get marks it.
    if (deps.otherInputWords && shown.length) {
      const marked = new Map<string, Set<number>>();
      for (const mediaId of new Set(shown.map(w => w.mediaId))) {
        const source = transcripts.get(mediaId)!;
        const asked = [...new Set(shown.filter(w => w.mediaId === mediaId).map(w => w.index))].map(index => ({ index, start: source[index]!.start, end: source[index]!.end }));
        marked.set(mediaId, await deps.otherInputWords(mediaId, asked).catch(() => new Set<number>()));
      }
      shown = shown.map(w => marked.get(w.mediaId)?.has(w.index) ? { ...w, text: `${OTHER_INPUT} ${w.text}` } : w);
    }
    const budget = deps.resultChars ?? DEFAULT_RESULT_CHARS;
    const allHeard = await heardOnly(tl, transcripts, shown, true);
    const render = (slice: TimelineWord[]) => {
      const sliceJoins = joins.filter(j => !slice.length || j.at <= slice.at(-1)!.end + 1e-3 || slice.length === words.length);
      const sliceHeard = slice.length === words.length ? allHeard : allHeard.filter(h => h.start <= slice.at(-1)!.end + 1e-3);
      const body = formatTimelineTranscript(slice, sliceJoins,
        { detail, fps: project.settings.fps, all, removed: join => joinTook(join, transcripts), heard: sliceHeard });
      // Words are in order of their start: one said over the last word shown can end before it does. The next page
      // starts at the earliest such word, so it isn't skipped; otherwise just after the last word shown.
      const last = slice.at(-1);
      const overlapped = last ? words.slice(slice.length).filter(w => w.end < last.end + 0.001) : [];
      const nextFrom = overlapped.length ? Math.min(...overlapped.map(w => w.start)) : (last?.end ?? range.start) + 0.001;
      const more = words.length > slice.length ? `\nShowing ${slice.length} of ${words.length} words; continue with from=${nextFrom.toFixed(3)}.` : "";
      return `Version ${tl.version}, ${range.start.toFixed(2)}–${range.end.toFixed(2)} of ${duration.toFixed(2)} s timeline: ${words.length} words, ${joins.length} joins.\n${body}${more}`;
    };
    let output = render(shown);
    if (shown.length > 1 && output.length > budget) {
      let lo = 1, hi = shown.length - 1;
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (render(shown.slice(0, mid)).length <= budget) lo = mid;
        else hi = mid - 1;
      }
      shown = shown.slice(0, lo);
      output = render(shown);
    }
    if (shown.length) await deps.readPassage(tl.version, { start: Math.max(0, range.start),
      end: shown.length < words.length ? shown.at(-1)!.end : Math.min(duration, range.end) });
    return text(output);
  }

  tool("timeline_transcript",
    "What the audience hears on a timeline version (default head): transcript words in playback order with TIMELINE seconds, and a ‖ line at every join between kept source ranges showing the source jump, the words either side and the words the join took out of the recording (took). Each mediaId line identifies the source of the #indices that follow. Use this mediaId and those transcript_get indices in dialogue_check_join or dialogue_apply_cuts. lines groups words between pauses and joins (`time #firstIndex text`); words lists `start-end #index word` for exact edges. Read it after an edit to check that sentences still read naturally across each join. A word heard only on the input a recording's dialogue isn't on (a producer on a call, playback) reads " + OTHER_INPUT + ": it is not the speaker. The transcript tidies a restart or a stutter away, and a `+ heard` line is where the dialogue scan's saved verbatim reading hears words it left out: their TIMELINE seconds, mediaId and source seconds, and the words around them as heard. Where the transcript puts its next words over them, the line says when those are said. They play like any other: cut them by those timeline seconds, or by removeRepeat when dialogue_check_repeats lists them.",
    { version: z.string().optional(), from: z.number().min(0).optional().describe("Timeline seconds"), to: z.number().min(0).optional().describe("Timeline seconds"),
      detail: z.enum(["lines", "words"]).default("lines") }, readTranscript);

  tool("timeline_join_audit",
    "Measure joins on a changeId's saved version, or a version (default head) with optional at (join times) or from/to. Each audible track reports out.lastWord and its aligned source end, out.wordEndToJoin (timeline seconds from that word to the cut, at the center of a crossfade), voice activity, clipped words, and a verdict. pictureEntrance.gapMs measures from the first displayed frame of the incoming take to its first aligned spoken word. Positive means a wait, negative means the voice leads the picture. A trimmed word or an unverified picture has no score. Use this with the brief and the sound at the edge when deciding whether to shorten a wait. airAfter/airBefore count quiet at each handle that voice detection also calls quiet. voiceOnCut marks an incoming edge on the first sound after a silence in its recording: the word plays whole with no air before it. removed is the seconds of one recording taken out at the join: across a long one the speaker's position and energy can differ either side. levelQuiet counts low-level sound at those handles independently. The RMS strip gives dBFS in 20 ms steps either side with the level jump in dB.",
    { changeId: z.string().optional(), version: z.string().optional(), at: z.array(z.number().min(0)).max(MAX_AUDITS).optional(),
      from: z.number().min(0).optional(), to: z.number().min(0).optional() },
    async ({ changeId, version, at, from, to }) => {
      if (changeId && version) throw new Error("Give changeId or version, not both.");
      const { project } = await deps.getProject();
      let tl: Timeline, joins: TimelineJoin[];
      if (changeId) {
        const { change } = await client.changeRecord(changeId);
        if (change.projectId !== deps.projectId) throw new Error(`Change ${changeId} is not in this project.`);
        const [before, after] = await Promise.all([deps.peekTimeline(change.fromVersion), deps.peekTimeline(change.toVersion)]);
        tl = after;
        joins = newJoins(before, after, project);
      } else {
        tl = await deps.peekTimeline(version ?? "head");
        joins = timelineJoins(tl, project);
      }
      const all = timelineJoins(tl, project);
      if (at) joins = joins.filter(j => at.some(t => Math.abs(t - j.at) < .002));
      if (from !== undefined || to !== undefined) joins = joins.filter(j => j.at >= (from ?? 0) - 1e-3 && j.at <= (to ?? Infinity) + 1e-3);
      if (!joins.length) return text(`No ${changeId ? "new " : ""}joins on version ${tl.version}${at ? " at those times" : ""}.`);
      const page = joins.slice(0, MAX_AUDITS);
      const audits = await auditJoins(tl, project, page, all);
      // `auditJoins` emits one entry per audible track in each join, so page by whole joins
      // to keep `next` aligned with `page` and avoid splitting simultaneous multi-track cuts.
      const joinEnds: number[] = [];
      for (let i = 0, used = 0; i < page.length; i++) {
        used += page[i]!.tracks.length;
        joinEnds.push(used);
      }
      const budget = deps.resultChars ?? DEFAULT_RESULT_CHARS;
      const buildAudit = (joinCount: number) => {
        const slice = audits.slice(0, joinEnds[joinCount - 1]!);
        const clean = slice.filter(a => a.verdict === "clean").length;
        return { version: tl.version, ...(changeId && { changeId }), joins: joins.length, clean, audits: slice,
          // `from` takes a join up to a millisecond before it, so the next page starts two past the last one audited.
          ...(joins.length > joinCount && { next: `Call again with from=${page[joinCount - 1]!.at + .002}` }) };
      };
      let joinCount = page.length;
      while (joinCount > 1 && JSON.stringify(buildAudit(joinCount)).length > budget) joinCount--;
      return json(buildAudit(joinCount));
    });

  tool("timeline_diff",
    "Summarize what changed between two timeline versions: duration, the edits in plain lines, the affected ranges, and how many joins were added or removed.",
    { from: z.string().describe("Earlier version"), to: z.string().optional().describe("Later version; default head") },
    async ({ from, to }) => {
      const after = await deps.peekTimeline(to ?? "head");
      const [{ diff, description }, before, { project }] = await Promise.all([
        client.diff(deps.projectId, from, after.version, "id"), deps.peekTimeline(from), deps.getProject()]);
      const added = newJoins(before, after, project).length, removed = newJoins(after, before, project).length;
      const delta = diff.durationAfter - diff.durationBefore;
      return text([`${from} → ${after.version}: ${diff.durationBefore.toFixed(2)} → ${diff.durationAfter.toFixed(2)} s (${delta >= 0 ? "+" : ""}${delta.toFixed(2)} s), joins +${added}/−${removed}.`,
        ...description.map(l => `- ${l}`),
        diff.ranges.length ? `Affected (timeline s, ${after.version}): ${diff.ranges.map(r => `${r.start.toFixed(2)}–${r.end.toFixed(2)}`).join(", ")}` : ""]
        .filter(Boolean).join("\n"));
    });

  tool("media_profile",
    "Whole-recording measurements of one media asset, optionally for a source range: roomToneDbfs (the room floor between words), speechDbfs, snrDb (speech-to-room gap in dB), integrated loudness (EBU R128: LUFS, loudness range LU, true peak dBTP), pause statistics per speaker (median and 90th percentile of pauses from 0.15 to 3 s, and how many run longer), and retake candidates: nearby clauses whose words closely repeat, with a 0..1 similarity score and transcript_get word ranges. Retake groups are evidence only; deliberate repetition looks the same. Optional noiseReduction fits a denoise effect to steady hiss or white noise under voice.",
    { mediaId: z.string(), from: z.number().min(0).optional(), to: z.number().min(0).optional(), noiseReduction: noiseReductionOptions.optional() },
    async ({ mediaId, from, to, noiseReduction }) => {
      if (noiseReduction?.gainDb !== undefined && noiseReduction.targetLufs !== undefined) throw new Error("Specify either gainDb or targetLufs for noise reduction.");
      const { project } = await deps.getProject();
      const asset = requireMediaAsset(project, mediaId);
      if (asset.kind !== "audio" && !asset.hasAudio) throw new Error(`Media ${mediaId} has no audio to profile.`);
      if (!asset.duration) throw new Error(`Media ${mediaId} has no duration yet; it may still be importing. Retry after project_get shows it.`);
      const lo = from ?? 0, hi = Math.min(to ?? asset.duration, asset.duration);
      if (hi <= lo) throw new Error(`Choose from < to inside 0–${asset.duration.toFixed(2)} s.`);
      const points = Math.min(20000, Math.max(10, Math.ceil((hi - lo) * 10)));
      const qs = new URLSearchParams({ ...(noiseReduction && { soundLevels: "true" }), ...(from !== undefined && { from: String(lo) }), ...(to !== undefined && { to: String(hi) }) }).toString();
      const [wf, all, loudness] = await Promise.all([
        deps.readWaveform(mediaId, lo, hi, points),
        deps.transcriptWords(mediaId, false, hi).catch(without(`failed to read the words of ${mediaId} for its profile`, null)),
        client.get<Record<string, unknown>>(`/projects/${encodeURIComponent(deps.projectId)}/media/${encodeURIComponent(mediaId)}/loudness${qs ? `?${qs}` : ""}`)
          .catch((err: unknown) => {
            noteEvidenceMiss("loudness");
            return { unavailable: err instanceof ScarletApiError ? err.message : String(err) };
          }),
      ]);
      const words = all?.map((w, index) => ({ ...w, index })).filter(w => w.end > lo && w.start < hi) ?? null;
      // A transcript saved and still being aligned has its words, but pauses and retakes are measured from their times,
      // which are final only so far. That is not a recording without a transcript, and the profile says which it is.
      const settled = Math.floor(deps.settledThrough(mediaId));
      const { mediaId: _id, from: _f, to: _t, soundLevels, ...measuredLoudness } = loudness as Record<string, unknown> & {
        soundLevels?: SoundLevels; integratedLufs?: number | null;
      };
      return json({ mediaId, range: [lo, hi], ...levelProfile({ from: wf.from, to: wf.to, rms: wf.rms ?? wf.peaks }, words),
        loudness: measuredLoudness,
        ...(noiseReduction && { noiseReduction: measuredDenoise(soundLevels, measuredLoudness.integratedLufs, noiseReduction) }),
        ...(words ? { words: words.length, pauses: pauseStats(words),
          // retakeGroups numbers words within this range; report transcript_get indices.
          retakes: retakeGroups(words).map(g => ({ ...g, takes: g.takes.map(t => ({ ...t, words: t.words.map(p => words[p]!.index) })) })) }
          : { transcript: Number.isFinite(settled)
            ? `words are still being placed on the audio: times final up to ${settled} s; call again${settled > lo ? `, or give \`to\` below ${settled}` : ""}`
            : "none yet; transcript_get prepares it" }) });
    });

  tool("music_beats",
    "The beats, bars, tempo and level sections of music, measured from its sound, in SOURCE seconds of the file (timeline_at maps them to the edit). " +
      "tempo: bpm, with confidence 0..1 for how clearly the onsets repeat at that period, and alternatives at half and double, which the same music also fits; or unclear, saying why, when nothing repeats steadily. " +
      "beats: each beat's time, about beatSeconds apart; they follow the music where it drifts, and sit where each beat's sound starts, to about a hundredth of a second, a little later on a soft attack. " +
      "meter: beats per bar when one beat of each group hits harder in the low end, and downbeats, the first beat of each bar; or unclear when no beat stands out. " +
      "sections: stretches where the level holds, each with levelDb (mean dBFS), changeDb (how far it rises or falls through the section) and jumpDb (the step at its start against just before it), starting on the downbeat nearest the change: " +
      "a build reads as a section that rises, a drop as a step up after one, a breakdown as a step down. With levels, the level every stepSeconds as well. " +
      "Up to 20 minutes a call; from/to narrow it. A reading is kept, so asking again is instant.",
    { mediaId: z.string(), from: z.number().min(0).optional().describe("Start, source seconds"), to: z.number().min(0).optional().describe("End, source seconds"),
      levels: z.boolean().default(false).describe("Also return the level every half second (every second past ten minutes)") },
    async ({ mediaId, from, to, levels }) => {
      const { project } = await deps.getProject();
      const asset = requireMediaAsset(project, mediaId);
      if (asset.kind !== "audio" && !asset.hasAudio) throw new Error(`Media ${mediaId} has no sound to read beats from.`);
      if (from !== undefined && to !== undefined && to <= from) throw new Error("`to` must be after `from`.");
      const { levels: steps, mediaId: _id, ...reading } = await client.musicBeats(deps.projectId, mediaId, { from, to });
      return json({ mediaId, ...reading, ...(levels && { levels: steps }) });
    });

  tool("screen_text",
    "The words shown on screen in a video, read from its picture: one line per line of text, `start-end` in SOURCE seconds while it stays on screen, its box as percent of the frame from the left and from the top, and the words. Frames are looked at once a second and read again only when the picture changes, so text shown for under a second can be missed; the words are read by a text recognizer and can be misspelt, but the box and the times are where it is. With `query`, only lines holding those words (case, punctuation and spacing ignored), across the whole video unless from/to narrow it. With `standing`, only the lines it keeps on screen, a minute or more in all, such as an outline or notes beside what is shown, each once with its first second and seconds held. A video is read once and kept: a range not read yet is read now, and the answer says how much was read when it returns; call again for the rest. timeline_at maps source seconds to the edit. Lines are listed in time order, 200 at a time; `offset` pages on." +
      (deps.seesFrames ? " The reading says where; the picture says what it looks like: media_frame at a line's start second shows that frame, and frame_contact_sheet the window around it, so a search leads to the one or two frames worth looking at." : ""),
    { mediaId: z.string(), from: z.number().min(0).optional(), to: z.number().min(0).optional(),
      query: z.string().min(1).max(200).optional().describe("Words to find on screen"),
      standing: z.boolean().optional().describe("Only the text kept on screen"),
      offset: z.number().int().min(0).default(0) },
    async ({ mediaId, from, to, query, standing, offset }) => {
      const { project } = await deps.getProject();
      const asset = requireMediaAsset(project, mediaId);
      if (asset.kind !== "video") throw new Error(`Media ${mediaId} is ${asset.kind}: only a video has a picture to read.`);
      const qs = new URLSearchParams({ ...(from !== undefined && { from: String(from) }), ...(to !== undefined && { to: String(to) }), ...(query && { q: query }) }).toString();
      const read = await client.get<{ from: number; to: number; readSeconds: number; done: boolean; error?: string;
        spans: Array<{ start: number; end: number; text: string; box: [number, number, number, number] }> }>(
        `/projects/${encodeURIComponent(deps.projectId)}/media/${encodeURIComponent(mediaId)}/screen-text${qs ? `?${qs}` : ""}`);
      const pct = (n: number) => Math.round(n * 100);
      if (standing) {
        const kept = standingText(read.spans, read.to - read.from);
        const shown = kept.slice(offset, offset + 200);
        const head = `${mediaId} ${read.from.toFixed(1)}-${read.to.toFixed(1)} s, text kept on screen: ${kept.length} line${kept.length === 1 ? "" : "s"}` +
          (read.done ? "." : `; ${read.readSeconds.toFixed(0)} of ${(read.to - read.from).toFixed(0)} s read so far${read.error ? `, stopped: ${read.error}` : ", still reading: call again for the rest"}.`);
        const lines = shown.map(l => `from ${l.first.toFixed(0)}, ${l.seconds.toFixed(0)} s [${pct(l.box[0])}% x, ${pct(l.box[1])}% y] ${l.text}`);
        const more = offset + shown.length < kept.length ? [`offset ${offset + shown.length} for the next ${Math.min(200, kept.length - offset - shown.length)}.`] : [];
        return text([head, ...lines, ...more].join("\n"));
      }
      const page = read.spans.slice(offset, offset + 200);
      const range = `${read.from.toFixed(1)}-${read.to.toFixed(1)} s`;
      const head = `${mediaId} ${range}${query ? `, lines with “${query}”` : ""}: ${read.spans.length} line${read.spans.length === 1 ? "" : "s"}` +
        (read.done ? "." : `; ${read.readSeconds.toFixed(0)} of ${(read.to - read.from).toFixed(0)} s read so far${read.error ? `, stopped: ${read.error}` : ", still reading: call again for the rest"}.`);
      const lines = page.map(s => `${s.start.toFixed(1)}-${s.end.toFixed(1)} [${pct(s.box[0])}-${pct(s.box[2])}% x, ${pct(s.box[1])}-${pct(s.box[3])}% y] ${s.text}`);
      const more = offset + page.length < read.spans.length ? [`offset ${offset + page.length} for the next ${Math.min(200, read.spans.length - offset - page.length)}.`] : [];
      return text([head, ...lines, ...more].join("\n"));
    });

  tool("screen_reading",
    "Where the speaker reads aloud from the screen, on a version of the edit (default head), or with `picture` when each line of a page you will show is read, for a highlight that follows the voice. " +
      "A reading comes with `page`, the web address in the browser above it, where one shows: most likely the page it is on, so the one to capture, and it tells a source from the speaker's own document. " +
      "`picture` is a file in this task's folder: a page capture, or a frame or crop of a recording. Its own text is found and lined up with the words heard between `from` and `to`, and `marks` holds one entry for each line each time it is read, in the order it is said, so a sentence begun again is there twice: `mark` as [left, top, right, bottom, start, end], the box in fractions of that picture and the seconds after `from`, which are the graphic's own seconds when `from` is where it starts, and `words`, what is read of that line. With `locate`, `quotes` says where those words stand in it, read aloud or not, by their own letters: each of `matches` is a place, one [left, top, right, bottom] for each line it runs over. Where none holds exactly those words, `read` gives what each place holds instead: a letter misread, or another word. " +
      "With `finished`, it checks the video as it will play: each passage read aloud off a recording's screen, whether that recording is on picture or not, with `shown`, the percent of it during which the words being said can be read somewhere on the picture (the recording, a still or a drawn page alike), `missing`, the seconds in which they can't, and `tall`, the height of the lines being read in percent of the video's, with what could be read on a phone. A speaker reads their own script and notes off a screen too: those are theirs, not the viewer's, and `page` often tells which is which. Over most of an edit, `layouts` is what a fresh run found that read only what fills the picture, all through it, against the editor's words, skills and style: each stretch that should have another layout. " +
      "Either list of readings begins with `pages`: what each recording had open through the range, in step with the sound whether it is on picture or not, as `page`, the address in its browser, which another window can be covering (left out for the seconds none shows: another app, or a window with its bar out of view), and `open`, the TIMELINE seconds. With `finished`, `away` is the part of those in which that recording isn't on picture with it: a page never shown, or one the picture left while the speaker still had it open. " +
      "Without either, each reading is a run of the words heard that is found, in the same order, in the text on screen of a recording whose picture plays as they are said. `from`-`to` are TIMELINE seconds of the words, `source` the recording's seconds, `said` the words heard, `matched` how many of them were found on screen, `lines` the lines they were found on, and `box` the area those lines cover as [left, top, right, bottom] in percent of the SOURCE picture: the units of screen_text, and of timeline_framing's `show`. A stretch with no reading is one where the speaker says nothing that is on screen: a demo, a comment, or text read too loosely to match. The text on screen is read by a text recognizer, so a misread word can split a reading in two, and a number read aloud as words doesn't match its digits. `mediaId` chooses the recording whose text to match; by default every recording whose picture plays and whose sound isn't the one heard. A recording's text is read once and kept: while it is still being read, the answer says how far it has got; call again for the rest. Readings are listed in time order, 100 at a time; `offset` pages on.",
    { version: z.string().optional(), from: z.number().min(0).optional().describe("Timeline seconds"), to: z.number().min(0).optional().describe("Timeline seconds"),
      mediaId: z.string().optional().describe("The recording whose text on screen to match"),
      picture: z.string().min(1).optional().describe("A picture in this task's folder, to find when its own lines are read"),
      locate: CapturePhrases.optional().describe("With `picture`: up to 8 phrases to find in it, for a mark on words the speaker doesn't read. An empty list means they weren't read in it. Without `from` and `to` too, only these are found"),
      finished: z.boolean().optional().describe("Whether each passage read aloud is on the finished picture, and how tall it is there"),
      offset: z.number().int().min(0).default(0) },
    async ({ version, from, to, mediaId, picture, locate, finished, offset }) => {
      const [tl, { project }] = await Promise.all([deps.peekTimeline(version ?? "head"), deps.getProject()]);
      const range = { start: from ?? 0, end: to ?? timelineDuration(tl) };
      if (locate && !picture) throw new Error("Give the picture to find those words in as `picture`. screen_text finds words on a recording's screen.");
      if (picture) {
        const file = new FormData();
        file.append("file", new Blob([await readArtifact(await deps.artifactDir(), picture)]), basename(picture));
        const [page, transcripts] = await Promise.all([
          client.post<{ width: number; height: number; lines: PictureLine[] }>(`/projects/${encodeURIComponent(deps.projectId)}/picture-text`, file),
          wordsFor(tl, project)]);
        const aspect = page.width / page.height, about = { path: picture, width: page.width, height: page.height, lines: page.lines.length };
        const quotes = locate?.map(phrase => ({ text: phrase, ...placesOf(phrase, page.lines, aspect) }));
        if (quotes && from === undefined && to === undefined) return json({ picture: about, quotes });
        const reads = readAloud(await wordsAsHeard(tl, transcripts, range), page.lines, aspect);
        const shown = reads.slice(offset, offset + 100), left = reads.length - offset - shown.length;
        return json({ version: tl.version, range: [range.start, range.end], picture: about, ...(quotes && { quotes }),
          marks: shown.map(r => ({ mark: [...r.box, round2(r.from - range.start), round2(r.to - range.start)], words: r.text })),
          ...(!reads.length && { note: "None of this picture's text is said in this range.",
            text: page.lines.slice(0, 40).map(l => ({ text: l.text.slice(0, 80), box: l.box.map(round3) })) }),
          ...(left > 0 && { next: `offset ${offset + shown.length} for the next ${Math.min(100, left)}` }) });
      }
      if (finished) {
        // A look at most of the edit is the closing one, whichever recording it names and wherever the walkthrough ends.
        const closing = !offset && range.end - range.start > timelineDuration(tl) / 2;
        const [seen, layouts] = await Promise.all([readsShownOn(tl, project, range, { mediaId, wait: 20, seconds: LOOKS_SECONDS }),
          closing ? deps.layouts?.(tl.version!).catch(without("failed to have the layouts read", undefined)) : undefined]);
        if (!seen) return text(`Version ${tl.version} plays no transcribed speech.`);
        const page = seen.passages.slice(offset, offset + 100), left = seen.passages.length - offset - page.length;
        const unread = [...seen.unread, ...(layouts?.state === "reading" ? ["what fills the picture is still being read by a fresh run: call again for its `layouts`"] : [])];
        return json({ version: tl.version, range: [range.start, range.end], recordings: seen.ids, passages: seen.passages.length,
          ...(unread.length && { reading: unread }),
          ...(layouts?.state === "read" && { layouts: layouts.layouts, ...(layouts.layouts.length && { layoutsNext: LAYOUTS_NEXT }) }),
          ...(!offset && seen.pages.length && { pages: seen.pages }),
          ...(page.some(p => p.tall !== undefined) && { tallNext: readOnAPhone(project.settings) }),
          list: page.map(p => ({ ...p, said: p.said.length > 120 ? `${p.said.slice(0, 117)}…` : p.said })),
          ...(left > 0 && { next: `offset ${offset + page.length} for the next ${Math.min(100, left)}` }) });
      }
      const found = await readingsOn(tl, project, range, { mediaId, wait: 20 });
      if (!found) return text(`Version ${tl.version} plays no transcribed speech.`);
      const { readings, ids, unread, pages } = found;
      const pct = (box: readonly number[]) => box.map(pct1);
      const page = readings.slice(offset, offset + 100), left = readings.length - offset - page.length;
      return json({ version: tl.version, range: [range.start, range.end], recordings: ids, readings: readings.length,
        ...(unread.length && { reading: unread }),
        ...(!offset && pages.length && { pages }),
        list: page.map(r => ({ from: r.from, to: r.to, mediaId: r.mediaId, source: r.source, ...(r.page && { page: r.page }), said: r.said.length > 160 ? `${r.said.slice(0, 157)}…` : r.said,
          matched: r.matched, box: pct(r.box),
          lines: r.lines.slice(0, 8).map(l => ({ text: l.text.slice(0, 80), box: pct(l.box) })), ...(r.lines.length > 8 && { moreLines: r.lines.length - 8 }) })),
        ...(left > 0 && { next: `offset ${offset + page.length} for the next ${Math.min(100, left)}` }),
        // The visual pass that planned from this list never learned its text was too small to read (2026-12-15).
        ...(page.length > 0 && { onceShown: "With their pictures in, call this again with `finished: true`: it says when each passage can be read on the finished picture, and whether it is tall enough for a phone." }) });
    });

  tool("screen_motion",
    "Where the picture of a recording changes, on a version of the edit (default head): the area a game plays in, a page that scrolls, a result that appears, the pointer moving. The recording is compared four times a second; each span is a run of seconds in which the same area keeps changing, `from`-`to` in TIMELINE seconds, `box` the area over the span as [left, top, right, bottom] in percent of the SOURCE picture (the units of screen_text and of timeline_framing's `show`), `share` the most of the picture that changed in one second, in percent, and `small` where changes the size of a pointer were away from that area, as [x, y] percent. A span whose box is small and whose share is a fraction of a percent is the pointer or a cursor alone. A stretch with no span holds still. It measures change, not meaning: a video playing in a corner changes as much as the thing being shown. `mediaId` chooses the recording; by default every recording whose picture plays and whose sound isn't the one heard. A recording is read once and kept: while it is still being read, the answer says how far it has got; call again for the rest. Spans are listed in time order, 150 at a time; `offset` pages on.",
    { version: z.string().optional(), from: z.number().min(0).optional().describe("Timeline seconds"), to: z.number().min(0).optional().describe("Timeline seconds"),
      mediaId: z.string().optional().describe("The recording whose picture to follow"),
      offset: z.number().int().min(0).default(0) },
    async ({ version, from, to, mediaId, offset }) => {
      const [tl, { project }] = await Promise.all([deps.peekTimeline(version ?? "head"), deps.getProject()]);
      const range = { start: from ?? 0, end: to ?? timelineDuration(tl) };
      const { spans, ids, unread } = await motionOn(tl, project, range, { mediaId, wait: 20 });
      const page = spans.slice(offset, offset + 150), left = spans.length - offset - page.length;
      return json({ version: tl.version, range: [range.start, range.end], recordings: ids, spans: spans.length,
        ...(unread.length && { reading: unread }),
        list: page.map(m => ({ from: m.from, to: m.to, mediaId: m.mediaId, box: m.box.map(pct1), share: pct1(m.share), ...(m.small && { small: m.small.map(p => p.map(pct1)) }) })),
        ...(left > 0 && { next: `offset ${offset + page.length} for the next ${Math.min(150, left)}` }) });
    });

  tool("faces",
    "Where the faces are in a video's frame over time, found from its picture. Each face is followed as a track, numbered by when it first appears: a track follows position from frame to frame, not who it is, so two people who swap places swap tracks, and a face that leaves and comes back over the same place keeps its number. `spans` split each track's time where its face moves or turns, or its eyes look down or back up: `start`-`end` in SOURCE seconds; `box` [left, top, right, bottom] as fractions of the frame, holding the face throughout the span (the detector's box runs from about the hairline to just under the chin, inside the ears: the hair above and the shoulders below are outside it); `eyes` [x, y], the point midway between the eyes as fractions of the frame, where it usually is through the span; `yaw`, roughly where it looks, in degrees from facing the camera, positive toward the frame's right, to the nearest 5; `eyesDown`, how far the eyes usually look down through the span, 0 level or up to 1 fully down (a presenter reading a laptop below the camera reads about 0.5 or more, at the lens about 0.1), left out where the face is too small to read its eyes; and the detector's `confidence` (0..1). `tracks` gives each track's first and last second in the range, its seconds on screen, its usual box and eyes and the detector's usual confidence (a face in a picture or a pattern on a shelf can be found too, usually less surely), and `frame` the video's width and height in pixels, for a box's shape; `track` lists one track's spans. Frames are looked at twice a second, and four times where faces move; a face under about 2% of the frame's width, turned past profile or seen only for a moment can be missed. A video is read once and kept: a range not read yet is read now, and the answer says how much was read when it returns, while track numbers can still change; call again for the rest. Spans are listed in time order, 200 at a time; `offset` pages on. timeline_at maps source seconds to the edit." +
      (deps.seesFrames ? " media_frame at a span's start second shows the frame its box was measured on." : ""),
    { mediaId: z.string(), from: z.number().min(0).optional(), to: z.number().min(0).optional(),
      track: z.number().int().min(1).optional().describe("Only this track's spans"),
      offset: z.number().int().min(0).default(0) },
    async ({ mediaId, from, to, track, offset }) => {
      const { project } = await deps.getProject();
      const asset = requireMediaAsset(project, mediaId);
      if (asset.kind !== "video") throw new Error(`Media ${mediaId} is ${asset.kind}: only a video has faces to find.`);
      const qs = new URLSearchParams({ ...(from !== undefined && { from: String(from) }), ...(to !== undefined && { to: String(to) }) }).toString();
      const read = await client.get<{ from: number; to: number; width?: number; height?: number; readSeconds: number; done: boolean; error?: string;
        tracks: Array<{ track: number }>; spans: Array<{ track: number }> }>(
        `/projects/${encodeURIComponent(deps.projectId)}/media/${encodeURIComponent(mediaId)}/faces${qs ? `?${qs}` : ""}`);
      if (track !== undefined && read.done && !read.tracks.some(t => t.track === track)) {
        throw new Error(`No track ${track} in ${read.from.toFixed(1)}-${read.to.toFixed(1)} s; this range has ${read.tracks.length ? `tracks ${read.tracks.map(t => t.track).join(", ")}` : "no faces"}.`);
      }
      const spans = track === undefined ? read.spans : read.spans.filter(s => s.track === track);
      const page = spans.slice(offset, offset + 200), left = spans.length - offset - page.length;
      return json({ mediaId, from: read.from, to: read.to, ...(read.width && read.height && { frame: [read.width, read.height] }),
        ...(!read.done && { reading: `${read.readSeconds.toFixed(0)} of ${(read.to - read.from).toFixed(0)} s read so far${read.error ? `, stopped: ${read.error}` : ", still reading: call again for the rest"}` }),
        tracks: read.tracks, spanCount: spans.length, spans: page,
        ...(left > 0 && { next: `offset ${offset + page.length} for the next ${Math.min(200, left)}` }) });
    });

  tool("lip_sync",
    "Whether a video's sound keeps time with its own picture, measured from the face talking in it. A few talking stretches spread across the range (6 of 30 s by default, or `count` of `seconds`, shifted onto active speech when a transcript exists) are each measured on their own: syllable-rate mouth opening and movement against speech-band loudness at every shift up to 1.5 s either way. Each gives `soundLeads`, the seconds the sound comes before the picture (positive: heard before the mouth moves; negative: after), `match`, how closely the mouth follows the sound at that shift (a correlation, -1..1), and `matchInSync`, the same as the recording plays now, with the face measured (the mouth's area as fractions of the frame, roughly where it looks and its seconds in frame). Because syllable-level signals are sharp, even a 3–4 frame (~100–140 ms) offset makes `match` stand clearly above `matchInSync` (which often drops near 0 or negative), whereas a recording in time reads within ~1–2 frames of 0 with `match` close to `matchInSync`. `together` reads the measured stretches as one (down-weighting turned-away stretches when frontal ones exist), which settles on the shift they share. Consistent readings across stretches (within ~1–2 frames of each other) with `together.match` clearly above `together.matchInSync` indicate a real steady offset worth correcting; offsets that grow steadily from start to end indicate drift, which one shift doesn't fix. A low `match` or `unmeasured` stretch says it had little to go on: a face turned away, a hand over the mouth, little speech, or sound that isn't the speaker. `frameSeconds` is one frame. Measured once and kept; a stretch still being measured (`done` false) carries on: call again for it. timeline_picture_sync moves the picture to match.",
    { mediaId: z.string(), from: z.number().min(0).optional().describe("Source seconds"), to: z.number().min(0).optional(),
      count: z.number().int().min(1).max(20).optional().describe("Stretches to measure, default 6"),
      seconds: z.number().min(5).max(120).optional().describe("Length of each stretch, default 30") },
    async ({ mediaId, from, to, count, seconds }) => {
      const { project } = await deps.getProject();
      const asset = requireMediaAsset(project, mediaId);
      if (asset.kind !== "video") throw new Error(`Media ${mediaId} is ${asset.kind}: only a video has a picture to keep time with its sound.`);
      const qs = new URLSearchParams({ ...(from !== undefined && { from: String(from) }), ...(to !== undefined && { to: String(to) }),
        ...(count !== undefined && { count: String(count) }), ...(seconds !== undefined && { seconds: String(seconds) }) }).toString();
      return json(await client.get<object>(`/projects/${encodeURIComponent(deps.projectId)}/media/${encodeURIComponent(mediaId)}/lip-sync${qs ? `?${qs}` : ""}`));
    });

  return {
    readTranscript,
    readingsOn,
    motionOn,
    besideOn,
    cutsOn,
    /** Words the scan's saved word-for-word reading plays on `tl` in `range` that the transcript doesn't have. */
    async heardOnlyOn(tl: Timeline, range: TimeRange): Promise<HeardOnly[]> {
      const { project } = await deps.getProject();
      const transcripts = await wordsFor(tl, project);
      return transcripts.size ? heardOnly(tl, transcripts, timelineWords(tl, transcripts, range)) : [];
    },
    /**
     * Audit the join a cut left at timeline time `at` on a version (e.g. a staged cut's join on its
     * toVersion). A crossfade counts when `at` falls inside its overlap. Without a join, `noJoin` says
     * why: a head or tail trim, or a removal that left no discontinuity on an audible track.
     */
    async auditAt(version: string, at: number): Promise<{ audits: JoinAudit[]; noJoin?: string }> {
      const [tl, { project }] = await Promise.all([deps.peekTimeline(version), deps.getProject()]);
      const all = timelineJoins(tl, project);
      const near = all.filter(j => Math.abs(at - j.at) <= Math.max(0, ...j.tracks.map(t => (t.overlap ?? 0) / 2)) + .002);
      if (near.length) return { audits: await auditJoins(tl, project, near, all) };
      const duration = timelineDuration(tl);
      return { audits: [], noJoin: at <= .002 ? "head trim: nothing plays before this cut"
        : at >= duration - .002 ? "tail trim: nothing plays after this cut"
        : `no audible join at ${at.toFixed(2)} s: the removal left no discontinuity on an audible track` };
    },
  };
}
