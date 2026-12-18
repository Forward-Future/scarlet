import { createHash } from "node:crypto";
import { heardAudio, resolveMediaFileAsync } from "@scarlet/render";
import { carriesAudio, clipEnd, mergeRanges, sourceToTimeline, timelineToSource, type MediaClip, type Project, type Timeline, type TimeRange } from "@scarlet/timeline";
import { adjacentRepeatCandidates, closesSentence, cutAnchorOn, findRestarts, flattenWords, isJoinWordOverlap, isVocalFiller, joinFragment, joinsPlacedByCuts, movedJoinFragment, normalizeTranscriptToken,
  QUIET_PHRASE_DROP_DB, sameJoin, SHORT_PIECE_SECONDS, SILENCE_LEFT_SECONDS, versionJoins, type JoinEdges, type JoinFragment, type JoinHearing,
  type QuietDialogue, type SaidWord, type ShortPiece, type SilenceLeft, type Task } from "@scarlet/shared";
import type { Ctx } from "../context.js";
import { clip as clipText } from "../logText.js";
import type { MediaWithStatus } from "../repo/projects.js";
import { acousticWordReader } from "../transcribe/acousticWords.js";
import { EmissionFile } from "../transcribe/emissions.js";
import { readsEnglishSpeech, measureRecordingWords } from "../transcribe/wordAlign.js";
import { round3 } from "../util.js";
import { linkedTranscript, transcriptLanguage } from "./transcriptReader.js";
import { sharedDialogueDetector, wordsFromPages } from "./dialogueDetections.js";
import { emissionStore, recordingWav, type RecordingAudio } from "./recordingAudio.js";
import { readBackJoins } from "./editReadBack.js";
import { joinKey } from "./joinsHeard.js";
import { getWaveform } from "./waveforms.js";

interface Word extends TimeRange { text: string }
export interface Placement { track: string; clip: MediaClip; source: TimeRange }
export interface Heard extends Word { mediaId: string; source: number; sourceEnd: number; clip: string; track: string; clipStart: number; clipEnd: number;
  /** Source bounds of the clip holding this word, used to distinguish a real cut from a continuous split (e.g. a punch-in). */
  clipSourceIn?: number; clipSourceOut?: number;
  /** The word as written, for showing. `text` is its normalized token. */
  said: string }
const span = (words: Heard[]) => ({ start: round3(words[0]!.start), end: round3(words.at(-1)!.end) });

/** One side of a join as heard: a played stretch of a recording, its words read from the sound and its transcript words. */
export interface JoinSide { mediaId: string; clipId: string; trackId: string; timelineStart: number; timelineEnd: number; source: TimeRange; heard: Word[]; said: Word[];
  /** False for non-speech recordings (music beds, SFX), which never form or block dialogue hand-offs. */
  speech?: boolean;
  /** Verbatim scan words covering this side when dialogue_scan read it: catches vocal fillers stripped from the transcript. */
  scanned?: Word[];
  /** Why its sound wasn't read: the recording's language can't be read letter by letter. */
  unheard?: string }

const letters = (text: string) => normalizeTranscriptToken(text).replace(/[^a-z]/g, "").length;
/** Reaches the edge of the played stretch: speech still sounding where the cut is. */
const AT_EDGE = .03;
/** Sound read as letters this far beyond the nearest transcript word belongs to no word the editor will hear. */
const BEYOND = .04;

/**
 * What a join sounds like, read from the recording's speech model frame by frame rather than from the transcript. A cut
 * through a word reads as a short word reaching the edge ("subscrip" for “subscription”); a leftover of the removed take
 * reads as letters the transcript has no word for (“k” of an abandoned “Kimmy K”). Both reached the editor as joins
 * to send back; the transcript, which tidies speech, showed neither.
 */
export function hearJoin(out: JoinSide, inn: JoinSide): JoinHearing[] {
  const found: JoinHearing[] = [];
  const at = round3(inn.timelineStart);
  const inside = (side: JoinSide, w: Word) => (w.start + w.end) / 2 >= side.source.start && (w.start + w.end) / 2 < side.source.end;
  const check = (side: JoinSide, which: "out" | "in") => {
    const said = side.said.filter(w => inside(side, w) && letters(w.text)).sort((a, b) => a.start - b.start);
    const heard = side.heard.filter(w => letters(w.text)).sort((a, b) => a.start - b.start);
    const word = which === "out" ? said.at(-1) : said[0];
    const edgeWord = which === "out" ? heard.at(-1) : heard[0];
    if (edgeWord) {
      const edge = which === "out" ? side.source.end : side.source.start;
      const reaches = which === "out" ? edgeWord.end >= edge - AT_EDGE : edgeWord.start <= edge + AT_EDGE;
      // Letters past the last word the transcript plays, or before the first: a fragment the cut left in.
      const stray = !word || (which === "out" ? edgeWord.start > word.end + BEYOND : edgeWord.end < word.start - BEYOND);
      if (stray) {
        if (letters(edgeWord.text) >= 1 && edgeWord.end - edgeWord.start >= .06) {
          // The kept word beside it plays whole. It was reported as `expected`, and a pass read a sigh before “This” as
          // “This” cut short: it moved the edge out to take in the whole sigh, where the edge goes past it (2026-11-13).
          found.push({ at, mediaId: side.mediaId, side: which, issue: "fragment", heard: edgeWord.text,
            ...(word && { keptWord: word.text, keptWordAt: round3(which === "out" ? word.end : word.start) }), source: round3(edgeWord.start) });
          return;
        }
      } else if (reaches && letters(edgeWord.text) <= .7 * letters(word!.text) && letters(word!.text) - letters(edgeWord.text) >= 2) {
        // The kept word itself, sounding at the edge and heard short: the cut goes through it.
        found.push({ at, mediaId: side.mediaId, side: which, issue: "clipped", heard: edgeWord.text, expected: word!.text, source: round3(edgeWord.start) });
        return;
      }
    }
    // A held vocal filler ("uhhh") stripped from the main transcript can produce only a 20 ms CTC vowel frame (< 60 ms)
    // and escape the acoustic fragment check above, while the aligned verbatim scan still carries it right at the join edge.
    const scan = side.scanned?.filter(w => inside(side, w) && w.end > w.start && letters(w.text)).sort((a, b) => a.start - b.start);
    const scanEdge = which === "out" ? scan?.at(-1) : scan?.[0];
    if (scanEdge && isVocalFiller(scanEdge.text) && scanEdge.end - scanEdge.start >= .06) {
      const mid = (scanEdge.start + scanEdge.end) / 2;
      const strayScan = !word || (which === "out"
        ? scanEdge.start >= word.end - .02 && mid > word.end + BEYOND
        : scanEdge.end <= word.start + .02 && mid < word.start - BEYOND);
      if (strayScan) {
        found.push({ at, mediaId: side.mediaId, side: which, issue: "fragment", heard: scanEdge.text,
          ...(word && { keptWord: word.text, keptWordAt: round3(which === "out" ? word.end : word.start) }), source: round3(scanEdge.start) });
      }
    }
  };
  check(out, "out");
  check(inn, "in");
  return found;
}

/** Two pieces this close on the timeline, or overlapping by this little (a crossfade), meet at a join. */
const MEETS = .2;

/**
 * The joins playback makes between pieces: two that meet on one track, and a hand-off from a piece on one track to
 * the next on another where nothing else plays across it. A pass lays pieces on a second track to crossfade them, and
 * moving a piece can leave it there: on one edit the sponsor read sat on the second track and the sign-off after it on
 * the first, and the join between them, which began a sentence in the middle, was on neither track's list (2026-11-30).
 * Two microphones playing at once keep their own joins: a piece another track plays across hands nothing off.
 */
export function playedJoins<T>(items: readonly T[], piece: (item: T) => { track: string; start: number; end: number; media?: string; speech?: boolean }): Array<[T, T]> {
  const all = items.map(item => ({ item, ...piece(item) })).sort((a, b) => a.start - b.start || a.end - b.end);
  const pairs: Array<[T, T]> = [];
  const joinedIn = new Set<T>(), joinedOut = new Set<T>();
  const byTrack = new Map<string, typeof all>();
  for (const p of all) byTrack.set(p.track, [...(byTrack.get(p.track) ?? []), p]);
  for (const list of byTrack.values()) {
    list.sort((a, b) => a.start - b.start);
    for (let i = 1; i < list.length; i++) {
      const a = list[i - 1]!, b = list[i]!;
      if (Math.abs(b.start - a.end) > MEETS) continue;
      pairs.push([a.item, b.item]);
      joinedOut.add(a.item);
      joinedIn.add(b.item);
    }
  }
  for (const b of all) {
    if (joinedIn.has(b.item) || b.speech === false) continue;
    const from = all.filter(a => a.track !== b.track && a.speech !== false && !joinedOut.has(a.item) && a.start < b.start && Math.abs(b.start - a.end) <= MEETS)
      .sort((x, y) => Number(y.media !== undefined && y.media === b.media) - Number(x.media !== undefined && x.media === b.media) ||
        Math.abs(b.start - x.end) - Math.abs(b.start - y.end))[0];
    if (!from) continue;
    // A piece of the same recording split onto another track (a crossfade or moved clip) hands off even over a music bed
    // or a second speaker's mic. A hand-off between two different recordings skips when another speech track plays across it.
    const sameMedia = from.media !== undefined && from.media === b.media;
    if (!sameMedia && all.some(c => c !== from && c !== b && c.speech !== false && c.start < b.start - MEETS && c.end > b.start + MEETS)) continue;
    pairs.push([from.item, b.item]);
    joinedOut.add(from.item);
    joinedIn.add(b.item);
  }
  return pairs;
}

/** Each join playback makes between the parts read (playedJoins), as the sides that meet there. */
export function joinSides(sides: JoinSide[]) {
  // A split that plays on through the same source is no join.
  return playedJoins(sides, s => ({ track: s.trackId, start: s.timelineStart, end: s.timelineEnd, media: s.mediaId, speech: s.speech }))
    .filter(([a, b]) => !(a.mediaId === b.mediaId && Math.abs(a.source.end - b.source.start) < 1e-3))
    .sort(([a], [b]) => a.timelineEnd - b.timelineEnd);
}

/** Every clip of a version whose sound plays, by its track and the stretch of its recording. */
export function placements(project: Project, tl: Timeline): Placement[] {
  const audible = new Set(project.media.filter(carriesAudio).map(m => m.id));
  return tl.tracks.filter(t => t.kind !== "caption" && !t.muted).flatMap(t => t.clips.flatMap(c =>
    c.kind === "media" && c.enabled && c.volume > 0 && audible.has(c.mediaId)
      ? [{ track: t.id, clip: c, source: { start: c.sourceIn, end: c.sourceOut } }] : []));
}

/** Anchor a selection in its original footage, since a ripple changes its timeline times. */
function inScope(current: Placement[], original: Placement[], ctx: Task["context"], playback: Task["context"]) {
  if (ctx.mediaId) current = current.filter(p => p.clip.mediaId === ctx.mediaId);
  if (ctx.time === undefined || ctx.end === undefined) return current;
  const { time, end, mediaId } = ctx;
  const selected = original.flatMap(({ clip, track }) => {
    const start = Math.max(time, clip.timelineIn), stop = Math.min(end, clipEnd(clip));
    return stop > start ? [{ track, mediaId: clip.mediaId, start: timelineToSource(clip, start), end: timelineToSource(clip, stop) }] : [];
  });
  return current.flatMap(p => {
    // Reusing the same source later in this track does not put that other placement inside a timeline selection.
    const start = mediaId ? p.source.start : timelineToSource(p.clip, Math.max(playback.time!, p.clip.timelineIn));
    const stop = mediaId ? p.source.end : timelineToSource(p.clip, Math.min(playback.end!, clipEnd(p.clip)));
    const ranges = mediaId ? [{ start: time, end }] : selected.filter(s => s.mediaId === p.clip.mediaId && s.track === p.track);
    return mergeRanges(ranges).flatMap(r => {
      const source = { start: Math.max(r.start, start), end: Math.min(r.end, stop) };
      return source.end > source.start ? [{ ...p, source }] : [];
    });
  });
}

function occurrence(words: Heard[], before?: Heard, after?: Heard) {
  const clipId = words[0]!.clip;
  if (words.some(w => w.clip !== clipId)) return;
  const sourceWord = (w: Heard) => ({ text: w.text, start: w.source, end: w.sourceEnd });
  return { clipId, mediaId: words[0]!.mediaId, words: words.map(sourceWord),
    before: before?.clip === clipId ? sourceWord(before) : undefined,
    after: after?.clip === clipId ? sourceWord(after) : undefined };
}

function repeatedPhrases(heard: Heard[], acrossTracks = false) {
  const found = [];
  const candidates = adjacentRepeatCandidates(heard.map(w => w.text), heard.map(w => w.start));
  for (let i = 0; i + 1 < heard.length; i++) {
    for (const n of candidates(i)) {
      const a = heard.slice(i, i + n), b = heard.slice(i + n, i + n * 2);
      const group = [...a, ...b];
      if (acrossTracks && (!group.some(w => w.track !== a[0]!.track) ||
          group.some((w, k) => k && w.track !== group[k - 1]!.track && group[k - 1]!.clipEnd > w.clipStart + .001))) continue;
      const first = span(a), second = span(b);
      if (second.start < first.end - .001 || second.start - first.end > 3) continue;
      if (group.some((w, k, all) => k && (w.start < all[k - 1]!.end - .001 || w.start - all[k - 1]!.end > 3))) continue;
      const before = heard.slice(Math.max(0, i - 5), i);
      const after = heard.slice(i + 2 * n, i + 2 * n + 7);
      const anchor = [...a, ...b].map(w => [w.track, w.mediaId, round3(w.source), w.text]);
      const id = createHash("sha256").update(JSON.stringify(anchor)).digest("hex").slice(0, 20);
      found.push({ id, phrase: a.map(w => w.text).join(" "), first, second,
        occurrences: { first: occurrence(a, heard[i - 1], b[0]), second: occurrence(b, a.at(-1), heard[i + 2 * n]) },
        before: before.map(w => w.text).join(" "), after: after.map(w => w.text).join(" "),
        precedingEnd: before.length ? round3(before.at(-1)!.end) : undefined, followingStart: after.length ? round3(after[0]!.start) : undefined,
        atJoin: a.at(-1)!.clip !== b[0]!.clip });
      i += n - 1;
      break;
    }
  }
  return found;
}

/** A transcript token that names a sound, not a word: “*click*”, “[music]”, “(laughs)”. */
const names = (text: string) => /^\s*[[(*♪].*[\])*♪]\s*$/u.test(text);
/** A word's timing can run on over the silence after it. No word is taken to sound longer than this. */
const LONGEST_WORD = 1.5;

/**
 * Phrases the transcript's words play twice within a moment. The speech reading above spells each word from its
 * sound, and two sayings of seven words rarely spell alike, so it finds a doubled word and misses a doubled sentence:
 * on one pass it reported a single repeat while twenty restarts played (2026-11-16). `first` is the whole first
 * attempt, up to where the phrase starts again, since that is what a restart leaves to remove.
 */
export function restarts(spoken: Heard[]) {
  const found = [];
  for (const r of findRestarts(spoken.map(w => w.text), spoken.map(w => w.start), spoken.map(w => w.end), { cutOffWords: true, said: spoken.map(w => w.said) })) {
    const again = r.again ?? r.length;
    const attempt = spoken.slice(r.at, r.next), a = spoken.slice(r.at, r.at + r.length), b = spoken.slice(r.next, r.next + again);
    const before = spoken.slice(Math.max(0, r.at - 5), r.at), after = spoken.slice(r.next + again, r.next + again + 7);
    const anchor = [...a, ...b].map(w => [w.track, w.mediaId, round3(w.source), w.text]);
    const id = createHash("sha256").update(JSON.stringify(["restart", anchor])).digest("hex").slice(0, 20);
    const between = attempt.slice(r.length).map(w => w.said).join(" ");
    const phrase = a.map(w => w.said).join(" "), secondPhrase = b.map(w => w.said).join(" ");
    const differs = a.length !== b.length || a.some((w, k) => w.text !== b[k]!.text);
    found.push({ id, phrase, ...(differs && { secondPhrase }), first: span(attempt), second: span(b),
      occurrences: { first: occurrence(attempt, spoken[r.at - 1], b[0]), second: occurrence(b, attempt.at(-1), spoken[r.next + again]) },
      before: before.map(w => w.said).join(" "), after: after.map(w => w.said).join(" "),
      precedingEnd: before.length ? round3(before.at(-1)!.end) : undefined, followingStart: after.length ? round3(after[0]!.start) : undefined,
      atJoin: attempt.at(-1)!.clip !== b[0]!.clip, restart: true as const, ...(between && { between }) });
  }
  // Across a real cut join inside a sentence, identical doubled words ("is || is", "so || so", "now || now") and
  // stem/prefix collisions ("flying cars, || car flying") are splice mistakes even when the acoustic reader drops
  // or blurs a short function word across the crossfade. Continuous splits with nothing cut (e.g. a punch-in) and
  // sentence boundaries ("Thank you. || You know…") are left alone.
  for (let i = 0; i + 1 < spoken.length; i++) {
    const a = spoken[i]!, b = spoken[i + 1]!;
    if (a.clip === b.clip || b.start < a.end - .001 || b.start - a.end > 3) continue;
    const continuousSplit = a.mediaId === b.mediaId && (
      a.clipSourceOut !== undefined && b.clipSourceIn !== undefined
        ? Math.abs(a.clipSourceOut - b.clipSourceIn) < 1e-3
        : b.source >= a.sourceEnd - .01 && Math.abs((b.source - a.sourceEnd) - (b.start - a.end)) < .01
    );
    if (continuousSplit || closesSentence(a.said)) continue;
    const exactDoubled = !!a.text && a.text === b.text;
    if (!exactDoubled && !isJoinWordOverlap(a.text, b.text)) continue;
    if (found.some(f => Math.abs(f.first.start - a.start) < .3 && Math.abs(f.second.start - b.start) < .3)) continue;
    const before = spoken.slice(Math.max(0, i - 5), i), after = spoken.slice(i + 2, i + 9);
    const anchor = [a, b].map(w => [w.track, w.mediaId, round3(w.source), w.text]);
    const id = createHash("sha256").update(JSON.stringify([exactDoubled ? "join-double" : "join-overlap", anchor])).digest("hex").slice(0, 20);
    found.push({
      id,
      phrase: a.said,
      ...(!exactDoubled && { secondPhrase: b.said }),
      first: span([a]),
      second: span([b]),
      occurrences: { first: occurrence([a], spoken[i - 1], b), second: occurrence([b], a, spoken[i + 2]) },
      before: before.map(w => w.said).join(" "),
      after: after.map(w => w.said).join(" "),
      precedingEnd: before.length ? round3(before.at(-1)!.end) : undefined,
      followingStart: after.length ? round3(after[0]!.start) : undefined,
      atJoin: true,
      restart: true as const,
    });
  }
  return found;
}

/** Stretches of the edit that play no word on any dialogue recording. */
export function silencesLeft(spoken: readonly Heard[], from: number, acoustic?: readonly Heard[]): SilenceLeft[] {
  const found: SilenceLeft[] = [];
  const byClipTrack = new Map<string, Heard[]>();
  if (acoustic?.length) {
    for (const a of acoustic) {
      const key = `${a.track}\0${a.clip}`;
      let list = byClipTrack.get(key);
      if (!list) byClipTrack.set(key, list = []);
      list.push(a);
    }
    for (const list of byClipTrack.values()) list.sort((a, b) => a.start - b.start);
  }
  const wordEndOf = (w: Heard): { end: number; sourceEnd: number } => {
    const capped = Math.min(w.end, w.start + LONGEST_WORD);
    const cappedSource = Math.min(w.sourceEnd, w.source + LONGEST_WORD);
    if (w.end - w.start <= LONGEST_WORD || !byClipTrack.size) return { end: capped, sourceEnd: cappedSource };
    // A long multi-syllable token such as "CIRG.org." can legitimately sound past LONGEST_WORD, whereas a Whisper
    // hallucination stretched over dead air has no continuous acoustic speech inside it. Walk overlapping acoustic
    // words while gaps stay shorter than `from` so real speech isn't cut in half as a fake silence.
    const list = byClipTrack.get(`${w.track}\0${w.clip}`);
    if (!list?.length) return { end: capped, sourceEnd: cappedSource };
    let cursor = w.start, sourceCursor = w.source;
    for (const a of list) {
      if (a.end <= w.start) continue;
      if (a.start >= w.end) break;
      if (a.start - cursor >= from - 1e-6) break;
      const aEnd = Math.min(a.end, w.end);
      if (aEnd > cursor) {
        cursor = aEnd;
        sourceCursor = Math.max(sourceCursor, Math.min(a.sourceEnd, w.sourceEnd));
      }
    }
    return cursor > capped ? { end: cursor, sourceEnd: sourceCursor } : { end: capped, sourceEnd: cappedSource };
  };
  let last: Heard | undefined, lastEnd = -Infinity, lastSourceEnd = -Infinity;
  for (const w of spoken) {
    if (last && w.start - lastEnd >= from - 1e-6) {
      const id = createHash("sha256").update(JSON.stringify(["silence", last.mediaId, round3(last.source), w.mediaId, round3(w.source)])).digest("hex").slice(0, 20);
      found.push({ id, start: round3(lastEnd), end: round3(w.start), seconds: round3(w.start - lastEnd), mediaId: last.mediaId,
        source: round3(lastSourceEnd), after: last.said, before: w.said, atJoin: last.clip !== w.clip });
    }
    const { end, sourceEnd } = wordEndOf(w);
    if (end > lastEnd) { last = w; lastEnd = end; lastSourceEnd = sourceEnd; }
  }
  return found;
}

function summarizeRemovedWords(words: readonly string[]): string | undefined {
  if (!words.length) return undefined;
  if (words.length <= 12) return words.join(" ");
  return `${words.slice(0, 6).join(" ")} … ${words.slice(-6).join(" ")}`;
}

/**
 * Stretches of one recording the edit plays for under `under` seconds between two cuts in it: on one track, the
 * footage before and after it is the same recording, with some of it taken out at each end. Two cuts made apart, a
 * trimmed wait and a retake, leave one, and nothing a pass reads shows it: it reads the recording, not the edit.
 * `scope` holds the clips the check reads.
 */
export function piecesLeft(
  current: readonly Placement[],
  scope: ReadonlySet<string>,
  spoken: readonly Heard[],
  under: number,
  recordingWords?: ReadonlyMap<string, readonly Word[]>,
): ShortPiece[] {
  const found: ShortPiece[] = [];
  const said = (clips: readonly MediaClip[]) => spoken.filter(w => clips.some(c => c.id === w.clip)).sort((a, b) => a.start - b.start).map(w => w.said);
  const cutDetails = (mediaId: string, start: number, end: number, side: "before" | "after", speed: number) => {
    const words = recordingWords?.get(mediaId);
    if (!words?.length || end <= start) return {};
    const hit: Word[] = [];
    for (const w of words) {
      if (w.end <= w.start || names(w.text) || !w.text.trim()) continue;
      const mid = (w.start + w.end) / 2;
      if (mid >= start && mid < end) hit.push(w);
    }
    const removed = summarizeRemovedWords(hit.map(w => w.text.trim()));
    const silentSrc = !hit.length
      ? end - start
      : side === "before"
        ? Math.max(0, end - Math.max(...hit.map(w => w.end)))
        : Math.max(0, Math.min(...hit.map(w => w.start)) - start);
    const silence = silentSrc / speed >= 0.1 - 1e-6 ? round3(silentSrc / speed) : undefined;
    return { removed, silence };
  };
  for (const track of new Set(current.map(p => p.track))) {
    const clips = current.filter(p => p.track === track).map(p => p.clip).sort((a, b) => a.timelineIn - b.timelineIn);
    // Runs of clips that play one stretch of a recording on: split clips with nothing taken out between them are one piece.
    const runs: MediaClip[][] = [];
    for (const clip of clips) {
      const run = runs.at(-1), last = run?.at(-1);
      if (run && last && last.mediaId === clip.mediaId && (last.speed ?? 1) === (clip.speed ?? 1) &&
          Math.abs(clip.timelineIn - clipEnd(last)) < 1e-3 && Math.abs(clip.sourceIn - last.sourceOut) < 1e-3) run.push(clip);
      else runs.push([clip]);
    }
    // Where the run before ends straight into this one, in the same recording, with some of it taken out between.
    const cutBetween = (a: MediaClip[] | undefined, b: MediaClip[] | undefined) => !!a && !!b && a.at(-1)!.mediaId === b[0]!.mediaId &&
      b[0]!.timelineIn <= clipEnd(a.at(-1)!) + 1e-3 && Math.abs(b[0]!.sourceIn - a.at(-1)!.sourceOut) >= 1e-3;
    runs.forEach((run, i) => {
      const before = runs[i - 1], after = runs[i + 1];
      const from = run[0]!.timelineIn, to = clipEnd(run.at(-1)!);
      if (to - from >= under - 1e-6 || !run.some(c => scope.has(c.id)) || !cutBetween(before, run) || !cutBetween(run, after)) return;
      const mediaId = run[0]!.mediaId, source = { start: round3(run[0]!.sourceIn), end: round3(run.at(-1)!.sourceOut) };
      const speed = run[0]!.speed || 1;
      const id = createHash("sha256").update(JSON.stringify(["piece", mediaId, source.start, source.end])).digest("hex").slice(0, 20);
      const beforeCut = cutDetails(mediaId, before!.at(-1)!.sourceOut, run[0]!.sourceIn, "before", speed);
      const afterCut = cutDetails(mediaId, run.at(-1)!.sourceOut, after![0]!.sourceIn, "after", speed);
      found.push({ id, from: round3(from), to: round3(to), seconds: round3(to - from), mediaId, source, plays: said(run).join(" "),
        before: said(before!).slice(-6).join(" "), after: said(after!).slice(0, 6).join(" "),
        cutBefore: round3(run[0]!.sourceIn - before!.at(-1)!.sourceOut), cutAfter: round3(after![0]!.sourceIn - run.at(-1)!.sourceOut),
        ...(beforeCut.removed && { removedBefore: beforeCut.removed }), ...(afterCut.removed && { removedAfter: afterCut.removed }),
        ...(beforeCut.silence !== undefined && { silenceBefore: beforeCut.silence }), ...(afterCut.silence !== undefined && { silenceAfter: afterCut.silence }) });
    });
  }
  return found.sort((a, b) => a.from - b.from);
}

/** The words a recording's saved scan pages read, and the stretches they cover (`savedWords`). */
export interface ScannedWords { words: ReadonlyArray<TimeRange & { text: string }>; covered: readonly TimeRange[] }

/**
 * A recording's words as a join reads its sentences: what the dialogue scan heard wherever it read the recording, and
 * the transcript's words elsewhere, in the order they sound. Each keeps the transcript's index the pass names words by:
 * a scanned word takes the index of the transcript's same word nearest it, or of the transcript word nearest in time.
 *
 * The transcript's own times can be wrong where the scan's are right. On one recording the aligner squeezed a burst of
 * retakes into 10–30 ms words placed 7 s late: by the transcript the sign-off began a sentence (“system. ‖ lot we're
 * gonna…”), by the scan it began mid-sentence (“the systems ‖ that we have today…”), and the edit played the half
 * sentence (2026-11-30).
 */
export function sentenceWords(transcript: readonly SaidWord[], scan?: ScannedWords): SaidWord[] {
  if (!scan?.words.length) return [...transcript];
  const middle = (w: TimeRange) => (w.start + w.end) / 2;
  const inScan = (t: number) => scan.covered.some(r => t >= r.start && t < r.end);
  // Pre-sort and pre-normalize once so matching scanned words to their transcript indices runs in O(N + M).
  // Only a matching word within SCANNED_SAME_WORD supplies an index: on a shifted stretch, borrowing a nearby unrelated
  // word's index would hand the model the wrong transcript word to cut.
  const byTime = transcript.map(w => ({ w, mid: middle(w), tok: normalizeTranscriptToken(w.text) })).sort((a, b) => a.mid - b.mid);
  const scanOwn = scan.words.filter(w => w.end > w.start && w.text.trim() && !names(w.text) && inScan(middle(w)))
    .sort((a, b) => middle(a) - middle(b));
  let lo = 0;
  const scanned: SaidWord[] = scanOwn.map(w => {
    const at = middle(w), tok = normalizeTranscriptToken(w.text);
    while (lo < byTime.length && byTime[lo]!.mid < at - SCANNED_SAME_WORD) lo++;
    let index: number | undefined, best = Infinity;
    if (tok) {
      for (let i = lo; i < byTime.length && byTime[i]!.mid <= at + SCANNED_SAME_WORD; i++) {
        const cand = byTime[i]!;
        if (cand.tok !== tok) continue;
        const d = Math.abs(cand.mid - at);
        if (d < best) { best = d; index = cand.w.index; }
      }
    }
    return { text: w.text, start: w.start, end: w.end, endsSentence: closesSentence(w.text), ...(index !== undefined && { index }) };
  });
  return [...transcript.filter(w => !inScan(middle(w))), ...scanned]
    .sort((a, b) => (a.start + a.end) - (b.start + b.end) || (a.index ?? 0) - (b.index ?? 0));
}
/** A scanned word and the transcript's word of the same spelling this close (middle to middle) are the same word. */
const SCANNED_SAME_WORD = .5;

const QUIET_PHRASE_GAP = 0.4;
const QUIET_PHRASE_MAX_SECONDS = 8;
const QUIET_NEIGHBOR_SECONDS = 2;
const QUIET_MAX_NEIGHBOR_GAP = 12;
const QUIET_MIN_SAMPLE_SECONDS = 0.1;
/** Single-sided comparison (at the start/end of a track or across a > 12 s gap) uses a stricter drop. */
const QUIET_SINGLE_SIDE_EXTRA_DB = 3;

export interface WaveformLevelSource {
  pointsPerSecond: number;
  rms?: ArrayLike<number>;
}

function quietWaveformKey(mediaId: string, audioTrack?: MediaClip["audioTrack"]) {
  return audioTrack === undefined || audioTrack === 0 ? mediaId : `${mediaId}:t${audioTrack}`;
}

function dbfs(v: number): number {
  return Math.max(-99, Math.round(20 * Math.log10(v + 1e-7)));
}

function p85Dbfs(samples: readonly number[]): number {
  const sorted = samples.slice().sort((a, b) => a - b);
  return dbfs(sorted[Math.floor(sorted.length * 0.85)] ?? 0);
}

/** True when two clips play one unbroken stretch of the same source stream at the same volume (including punch-in splits or continuous crossfades). */
function isContinuousClips(a: MediaClip | undefined, b: MediaClip | undefined, audioTrackOf: (c: MediaClip) => MediaClip["audioTrack"]): boolean {
  if (!a || !b) return false;
  if (a.id === b.id) return true;
  if (a.mediaId !== b.mediaId) return false;
  if ((a.speed ?? 1) !== (b.speed ?? 1)) return false;
  if ((audioTrackOf(a) ?? 0) !== (audioTrackOf(b) ?? 0)) return false;
  if (Math.abs((a.volume ?? 1) - (b.volume ?? 1)) >= 0.05) return false;
  const dt = b.timelineIn - clipEnd(a);
  if (Math.abs(dt) > 0.25) return false;
  return Math.abs((b.sourceIn - a.sourceOut) - dt * (a.speed ?? 1)) < 0.05;
}

/**
 * Spoken phrases still playing on the edit that are at least `dropDb` dB quieter (85th-percentile RMS) than
 * neighboring speech on the same recording/stream. Catches muttered cues and quiet asides left on the timeline even
 * when earlier cuts isolated them from a longer quiet stretch.
 */
export function quietPhrasesLeft(
  current: readonly Placement[],
  scope: ReadonlySet<string>,
  spoken: readonly Heard[],
  waveforms: ReadonlyMap<string, WaveformLevelSource>,
  dropDb = QUIET_PHRASE_DROP_DB,
  mediaAudioTrack?: (mediaId: string) => MediaClip["audioTrack"],
): QuietDialogue[] {
  if (!spoken.length || !waveforms.size) return [];
  const audioTrackOf = (c: MediaClip) => c.audioTrack ?? mediaAudioTrack?.(c.mediaId);
  const clipById = new Map<string, MediaClip>();
  const trackClips = new Map<string, MediaClip[]>();
  for (const p of current) {
    clipById.set(p.clip.id, p.clip);
    let list = trackClips.get(p.track);
    if (!list) trackClips.set(p.track, list = []);
    list.push(p.clip);
  }
  for (const list of trackClips.values()) list.sort((a, b) => a.timelineIn - b.timelineIn);

  const wordsByTrack = new Map<string, Heard[]>();
  for (const w of spoken) {
    let list = wordsByTrack.get(w.track);
    if (!list) wordsByTrack.set(w.track, list = []);
    list.push(w);
  }

  const found: QuietDialogue[] = [];
  for (const [track, rawWords] of wordsByTrack) {
    const words = rawWords.slice().sort((a, b) => a.start - b.start || a.clipStart - b.clipStart);
    const clipsOnTrack = trackClips.get(track) ?? [];
    const clipIndex = new Map(clipsOnTrack.map((c, idx) => [c.id, idx]));

    type Phrase = {
      words: Heard[];
      firstWordIndex: number;
      lastWordIndex: number;
      start: number;
      end: number;
      mediaId: string;
      wfKey: string;
      firstClip: MediaClip | undefined;
      lastClip: MediaClip | undefined;
      samples: number[];
      sampledSeconds: number;
      pps: number;
    };

    const phrases: Phrase[] = [];
    for (let wi = 0; wi < words.length; wi++) {
      const w = words[wi]!;
      const clip = clipById.get(w.clip);
      const wfKey = clip ? quietWaveformKey(w.mediaId, audioTrackOf(clip)) : w.mediaId;
      const prev = phrases.at(-1);
      const canMerge = prev &&
        w.start - prev.end < QUIET_PHRASE_GAP - 1e-6 &&
        isContinuousClips(prev.lastClip, clip, audioTrackOf);
      if (canMerge) {
        prev.words.push(w);
        prev.lastWordIndex = wi;
        prev.end = Math.max(prev.end, w.end);
        prev.lastClip = clip;
      } else {
        phrases.push({
          words: [w],
          firstWordIndex: wi,
          lastWordIndex: wi,
          start: w.start,
          end: w.end,
          mediaId: w.mediaId,
          wfKey,
          firstClip: clip,
          lastClip: clip,
          samples: [],
          sampledSeconds: 0,
          pps: 0,
        });
      }
    }

    // Measure each phrase's spoken RMS samples once, scaled by clip volume, counting each source bucket once per clip.
    for (const p of phrases) {
      const wf = waveforms.get(p.wfKey) ?? waveforms.get(p.mediaId);
      if (!wf?.rms?.length || !(wf.pointsPerSecond > 0)) continue;
      const pps = wf.pointsPerSecond;
      p.pps = pps;
      const index = (t: number) => Math.ceil(t * pps - 0.5);
      let prevClipId = "", nextIdx = 0;
      for (const w of p.words) {
        const clip = clipById.get(w.clip);
        const vol = clip?.volume ?? 1;
        const lo = Math.max(0, w.clip === prevClipId ? Math.max(nextIdx, index(w.source)) : index(w.source));
        const hi = Math.min(wf.rms.length, index(w.sourceEnd));
        for (let idx = lo; idx < hi; idx++) p.samples.push(wf.rms[idx]! * vol);
        if (hi > lo) p.sampledSeconds += (hi - lo) / pps;
        prevClipId = w.clip;
        nextIdx = Math.max(lo, hi);
      }
    }

    const neighborDbfs = (i: number, dir: -1 | 1): number | undefined => {
      const p = phrases[i]!;
      const anchor = dir < 0 ? p.start : p.end;
      const samples: number[] = [];
      let seconds = 0;
      for (let j = i + dir; j >= 0 && j < phrases.length && seconds < QUIET_NEIGHBOR_SECONDS - 1e-6; j += dir) {
        const q = phrases[j]!;
        const gap = dir < 0 ? anchor - q.end : q.start - anchor;
        if (gap > QUIET_MAX_NEIGHBOR_GAP) break;
        // Compare against speech from the same recording/stream so two differently-gained mics on one track don't skew each other.
        if (q.wfKey !== p.wfKey || !q.samples.length || !(q.pps > 0)) continue;
        const need = Math.max(1, Math.round((QUIET_NEIGHBOR_SECONDS - seconds) * q.pps));
        const take = Math.min(q.samples.length, need);
        if (dir < 0) {
          for (let k = q.samples.length - take; k < q.samples.length; k++) samples.push(q.samples[k]!);
        } else {
          for (let k = 0; k < take; k++) samples.push(q.samples[k]!);
        }
        seconds += take / q.pps;
      }
      return seconds >= QUIET_MIN_SAMPLE_SECONDS - 1e-6 ? p85Dbfs(samples) : undefined;
    };

    const bordersCut = (p: Phrase): boolean => {
      const atClipStart = p.firstWordIndex === 0 || words[p.firstWordIndex - 1]!.clip !== p.firstClip?.id;
      const firstIdx = p.firstClip ? clipIndex.get(p.firstClip.id) : undefined;
      if (atClipStart && firstIdx !== undefined && firstIdx > 0) {
        const prevClip = clipsOnTrack[firstIdx - 1]!;
        if (Math.abs(p.firstClip!.timelineIn - clipEnd(prevClip)) <= 0.25 && !isContinuousClips(prevClip, p.firstClip, audioTrackOf)) {
          return true;
        }
      }
      const atClipEnd = p.lastWordIndex + 1 === words.length || words[p.lastWordIndex + 1]!.clip !== p.lastClip?.id;
      const lastIdx = p.lastClip ? clipIndex.get(p.lastClip.id) : undefined;
      if (atClipEnd && lastIdx !== undefined && lastIdx + 1 < clipsOnTrack.length) {
        const nextClip = clipsOnTrack[lastIdx + 1]!;
        if (Math.abs(nextClip.timelineIn - clipEnd(p.lastClip!)) <= 0.25 && !isContinuousClips(p.lastClip, nextClip, audioTrackOf)) {
          return true;
        }
      }
      return false;
    };

    for (let i = 0; i < phrases.length; i++) {
      const p = phrases[i]!;
      if (p.end - p.start > QUIET_PHRASE_MAX_SECONDS) continue;
      if (p.sampledSeconds < QUIET_MIN_SAMPLE_SECONDS - 1e-6) continue;
      if (!p.words.some(w => scope.has(w.clip))) continue;
      const levelDbfs = p85Dbfs(p.samples);
      const beforeDbfs = neighborDbfs(i, -1);
      const afterDbfs = neighborDbfs(i, 1);
      if (beforeDbfs !== undefined && afterDbfs !== undefined) {
        if (Math.min(beforeDbfs, afterDbfs) - levelDbfs < dropDb) continue;
      } else if (beforeDbfs !== undefined || afterDbfs !== undefined) {
        const side = beforeDbfs ?? afterDbfs!;
        if (side - levelDbfs < dropDb + QUIET_SINGLE_SIDE_EXTRA_DB) continue;
      } else {
        continue;
      }
      const source = { start: round3(p.words[0]!.source), end: round3(Math.max(...p.words.map(w => w.sourceEnd))) };
      const id = createHash("sha256").update(JSON.stringify(["quiet", p.mediaId, source.start, source.end])).digest("hex").slice(0, 20);
      const before = words.slice(Math.max(0, p.firstWordIndex - 6), p.firstWordIndex).map(w => w.said).join(" ");
      const after = words.slice(p.lastWordIndex + 1, p.lastWordIndex + 7).map(w => w.said).join(" ");
      found.push({
        id,
        start: round3(p.start),
        end: round3(p.end),
        seconds: round3(p.end - p.start),
        mediaId: p.mediaId,
        source,
        text: p.words.map(w => w.said).join(" "),
        before,
        after,
        levelDbfs,
        ...(beforeDbfs !== undefined && { beforeDbfs }),
        ...(afterDbfs !== undefined && { afterDbfs }),
        atJoin: bordersCut(p),
      });
    }
  }
  const ids = new Set<string>(), reused = new Set<string>();
  for (const q of found) {
    if (ids.has(q.id)) reused.add(q.id);
    ids.add(q.id);
  }
  for (const q of found) if (reused.has(q.id)) {
    q.id += "-" + createHash("sha256").update(JSON.stringify([q.mediaId, q.start, q.end])).digest("hex").slice(0, 12);
  }
  return found.sort((a, b) => a.start - b.start);
}

async function readWaveformForAudit(ctx: Ctx, target: MediaWithStatus & { projectId: string }, signal: AbortSignal) {
  signal.throwIfAborted();
  let onAbort: (() => void) | undefined;
  const abort = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([getWaveform(ctx, target, true).catch(() => null), abort]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

/**
 * The joins that took words out of a sentence, each with what the edit plays either side of it (joinFragment), but for
 * the ones the dialogue cut tool placed, and the joins between pieces that don't follow on in one recording whose sides
 * leave a sentence divided (movedJoinFragment). Read from the words alone, so it needs no audio: a recording whose sound
 * can't be read is still listed. `scans` holds what the dialogue scan heard of each recording (sentenceWords).
 */
function dividedSentences(ctx: Ctx, project: Project, parts: Placement[], placedByCuts: readonly JoinEdges[], scans = new Map<string, ScannedWords>()): JoinFragment[] {
  const transcripts = new Map<string, SaidWord[] | null>();
  const wordsOf = (mediaId: string) => {
    if (!transcripts.has(mediaId)) {
      const media = project.media.find(m => m.id === mediaId);
      const transcript = media?.transcriptId ? linkedTranscript(ctx, project.id, mediaId, media.transcriptId) : undefined;
      // Indexed as the pass names words (flattenWords), then put in the order they sound: a word the aligner placed
      // late sits out of the transcript's order, and it plays where it sounds.
      const lastOfSegment = new Set<number>();
      let count = 0;
      for (const segment of transcript?.segments ?? []) {
        count += segment.words.length || (segment.text.trim() ? segment.text.trim().split(/\s+/).length : 0);
        if (count) lastOfSegment.add(count - 1);
      }
      transcripts.set(mediaId, transcript ? sentenceWords(flattenWords(transcript)
        .map((w, index) => ({ text: w.text, start: w.start, end: w.end, index, endsSentence: closesSentence(w.text) || lastOfSegment.has(index) }))
        // A word the recording has no sound for takes no time and isn't heard: the join plays the words either side of it.
        .filter(w => w.end > w.start && w.text.trim() && !names(w.text))
        .sort((a, b) => (a.start + a.end) - (b.start + b.end) || a.index - b.index), scans.get(mediaId)) : null);
    }
    return transcripts.get(mediaId)!;
  };
  const found: JoinFragment[] = [];
  const at = (p: Placement, source: number) => sourceToTimeline(p.clip, source);
  // The same joins the sound is read at (joinSides), on a track or handed from one track to another.
  for (const [a, b] of playedJoins(parts, p => ({ track: p.track, start: at(p, p.source.start), end: at(p, p.source.end), media: p.clip.mediaId, speech: (wordsOf(p.clip.mediaId)?.length ?? 0) > 0 }))) {
    const aEnd = at(a, a.source.end), bStart = at(b, b.source.start);
    // A split that plays straight on through one recording is no join, and a part the scope cut short ends where
    // the scope does, not at a join.
    if (a.clip.mediaId === b.clip.mediaId && Math.abs(b.source.start - a.source.end) < 1e-3) continue;
    if (Math.abs(a.source.end - a.clip.sourceOut) >= 1e-3 || Math.abs(b.source.start - b.clip.sourceIn) >= 1e-3) continue;
    const mediaId = a.clip.mediaId, out = round3(a.source.end), inn = round3(b.source.start);
    const joinAt = round3(aEnd > bStart ? (aEnd + bStart) / 2 : bStart);
    if (a.clip.mediaId === b.clip.mediaId && b.source.start > a.source.end) {
      // A join the dialogue cut tool placed took out the words the pass named, and the tool reported what it left.
      if (placedByCuts.some(j => sameJoin(j, { mediaId: a.clip.mediaId, out: a.source.end, in: b.source.start }))) continue;
      const words = wordsOf(a.clip.mediaId);
      const evidence = words && joinFragment(words, a.source.end, b.source.start, a.source.start, b.source.end);
      if (!evidence) continue;
      found.push({ id: createHash("sha256").update(JSON.stringify(["fragment", a.track, mediaId, out, inn])).digest("hex").slice(0, 20),
        at: joinAt, mediaId, out, in: inn, ...evidence });
      continue;
    }
    // The footage moved: the piece after the join comes from earlier in the recording, or from another one.
    const outWords = wordsOf(a.clip.mediaId), inWords = wordsOf(b.clip.mediaId);
    const evidence = outWords && inWords && movedJoinFragment(outWords, a.source.end, inWords, b.source.start, a.source.start, b.source.end);
    if (!evidence) continue;
    found.push({ id: createHash("sha256").update(JSON.stringify(["moved", a.track, mediaId, out, b.clip.mediaId, inn])).digest("hex").slice(0, 20),
      at: joinAt, mediaId, out, in: inn, ...(b.clip.mediaId !== mediaId && { inMediaId: b.clip.mediaId }), ...evidence });
  }
  return found.sort((a, b) => a.at - b.at);
}

/** A version's joins don't change. Kept by project and version, so each version is read once however often a pass checks. */
const joinsOfVersion = new Map<string, JoinEdges[]>();

/**
 * The joins of `tl` that a dialogue cut placed (joinsPlacedByCuts), read from the versions that led to it and the
 * change that saved each. A version outside the saved history has none: every join it divides a sentence at is listed.
 */
function cutToolJoins(ctx: Ctx, project: Project, tl: Timeline): JoinEdges[] {
  const links = new Map(ctx.repos.versions.links(project.id).map(link => [link.version, link]));
  const history: Array<{ joins: JoinEdges[]; byCutTool: boolean }> = [];
  const seen = new Set<string>();
  for (let version: string | null = tl.version; version && links.has(version) && !seen.has(version); version = links.get(version)!.parent) {
    seen.add(version);
    const key = `${project.id}:${version}`;
    let joins = joinsOfVersion.get(key);
    if (!joins) {
      const saved = version === tl.version ? tl : ctx.repos.versions.get(project.id, version)?.timeline;
      if (!saved) break;
      joins = versionJoins(saved);
      if (joinsOfVersion.size > 4000) joinsOfVersion.clear();
      joinsOfVersion.set(key, joins);
    }
    const changeId = links.get(version)!.changeId;
    history.unshift({ joins, byCutTool: !!changeId && !!ctx.repos.changes.get(changeId)?.cutReasons?.length });
  }
  return joinsPlacedByCuts(history);
}

function clipById(tl: Timeline, id: string) {
  for (const t of tl.tracks) for (const c of t.clips) if (c.id === id && c.kind === "media") return c;
}

/** Read each audible source separately so two live microphones never form a spurious repeated word together. */
export async function auditDialogueAudio(ctx: Ctx, project: Project, tl: Timeline, task: Task, signal: AbortSignal, silencesFrom = SILENCE_LEFT_SECONDS,
  piecesUnder = SHORT_PIECE_SECONDS) {
  const scope = task.context;
  const current = placements(project, tl);
  const base = scope.version && scope.version !== tl.version && scope.time !== undefined && scope.end !== undefined
    ? ctx.repos.versions.get(project.id, scope.version)?.timeline : undefined;
  const parts = inScope(current, base ? placements(project, base) : current, scope, cutAnchorOn(scope, tl, base));
  const tracks = new Map<string, Heard[]>(), spokenTracks = new Map<string, Heard[]>(), transcribedTracks = new Map<string, Heard[]>();
  const acousticWords: Heard[] = [];
  const unavailable: Array<{ mediaId: string; reason: string }> = [];
  const sides: JoinSide[] = [];
  const scans = new Map<string, ScannedWords>();
  const recordingWords = new Map<string, Word[]>();
  for (const mediaId of new Set(parts.map(p => p.clip.mediaId))) {
    signal.throwIfAborted();
    const media = project.media.find(m => m.id === mediaId)!;
    const selected = parts.filter(p => p.clip.mediaId === mediaId);
    let store: EmissionFile | null = null, recording: RecordingAudio | undefined;
    const heard: Heard[] = [], spoken: Heard[] = [], transcribed: Heard[] = [];
    try {
      const file = await resolveMediaFileAsync(ctx.paths.media(project.id), media);
      if (!file) throw new Error("The source recording is unavailable.");
      const language = transcriptLanguage(ctx, project.id, media);
      const add = (p: Placement, w: Word, into = heard) => {
        const { source, track, clip } = p;
        const at = (s: number) => sourceToTimeline(clip, s);
        const text = normalizeTranscriptToken(w.text);
        if (text) into.push({ text, said: w.text.trim(), source: Math.max(source.start, w.start), sourceEnd: Math.min(source.end, w.end), mediaId, track, clip: clip.id, clipStart: clip.timelineIn, clipEnd: clipEnd(clip),
          clipSourceIn: clip.sourceIn, clipSourceOut: clip.sourceOut,
          start: at(Math.max(w.start, source.start)), end: at(Math.min(w.end, source.end)) });
      };
      const lang = language || ctx.settings().transcription.language;
      const side = ({ clip, track, source }: Placement) => {
        const at = (t: number) => sourceToTimeline(clip, t);
        return { mediaId, clipId: clip.id, trackId: track, timelineStart: at(source.start), timelineEnd: at(source.end), source };
      };
      if (lang && lang !== "auto" && !readsEnglishSpeech(lang)) {
        // Read the verbatim dialogue scan in its own language. Use the same authorised detector and page cache as the pass.
        const detector = sharedDialogueDetector(ctx);
        const pages = new Map<number, { end: number; words: Word[] }>();
        for (const part of selected) {
          for (let start = Math.floor(part.source.start / 58) * 58; start < part.source.end; start += 58) {
            if (pages.has(start)) continue;
            const end = Math.min(media.duration ?? part.source.end, start + 60);
            const page = await detector.detect(project.id, media, start, end, task.id, task.startedAt);
            pages.set(start, { end, words: page.segments.flatMap(s => s.words) });
          }
        }
        if (pages.size) {
          const scannedNonEn = wordsFromPages([...pages.entries()].map(([start, p]) => ({ start, end: p.end, words: p.words })));
          scans.set(mediaId, scannedNonEn);
          const playedWords = [...scannedNonEn.words].sort((a, b) => a.start - b.start);
          recordingWords.set(mediaId, playedWords);
          // A word where two pages overlap is timed a little differently by each. Taken by each page's own times it was
          // heard twice, or not at all.
          for (const part of selected) for (const word of playedWords) {
            const middle = (word.start + word.end) / 2;
            if (middle >= part.source.start && middle < part.source.end) add(part, word);
          }
        }
        // Its joins still play. They go back unheard rather than as clean.
        const unheard = `Its speech (${lang}) can't be read letter by letter, so these joins weren't heard.`;
        for (const part of selected) sides.push({ ...side(part), heard: [], said: [], unheard });
      } else {
        const path = await emissionStore(ctx, project.id, file, heardAudio(media));
        store = await EmissionFile.open(path);
        const ranges = mergeRanges(selected.map(p => p.source));
        if (!store || ranges.some(r => store!.missing(...store!.frameRange(r.start, r.end)).length)) {
          await store?.close(); store = null;
          const wav = async () => (recording ??= await recordingWav(ctx, project.id, mediaId, file, signal, heardAudio(media))).wav;
          await measureRecordingWords(ctx, mediaId, { file: path, wav }, ranges, signal);
          store = await EmissionFile.open(path);
        }
        if (!store) throw new Error("The recording's speech measurements are unavailable.");
        const transcript = media.transcriptId ? linkedTranscript(ctx, project.id, mediaId, media.transcriptId) : undefined;
        const said = transcript?.segments.flatMap(s => s.words).filter(w => w.end > w.start && !/^\s*\[.*\]\s*$/.test(w.text)) ?? [];
        // What a part plays, in the verbatim words the pass's scan read wherever it read them: the transcript tidies a
        // restart away ("including 3D, including three, uh, including its ability" reads "including 3D, including its
        // ability" there), and the restarts it hid played on in finished passes (2026-11-16).
        const scanned = await sharedDialogueDetector(ctx).savedWords(project.id, media, Math.min(...ranges.map(r => r.start)),
          Math.max(...ranges.map(r => r.end))).catch(err => {
          // The audit goes on with the transcript's words alone.
          ctx.log(`[dialogue] ${task.id}: couldn't read the saved scan words of ${mediaId}, so the join audit uses the transcript: ${clipText((err as Error)?.message ?? String(err))}`);
          return undefined;
        });
        if (scanned) scans.set(mediaId, scanned);
        const inScan = (t: number) => !!scanned?.covered.some(r => t >= r.start && t < r.end);
        const playedWords = [...(scanned?.words ?? []), ...said.filter(w => !inScan((w.start + w.end) / 2))].sort((a, b) => a.start - b.start);
        recordingWords.set(mediaId, playedWords);
        const mediaSides: JoinSide[] = [];
        for (const part of selected) {
          const [lo, hi] = store.frameRange(part.source.start, part.source.end);
          const reader = acousticWordReader();
          for (let f = lo; f < hi; f += 3000) {
            signal.throwIfAborted();
            reader.read(await store.read(f, Math.min(f + 3000, hi)), f);
          }
          const read = reader.finish();
          for (const word of read) {
            add(part, word);
            add(part, word, acousticWords);
          }
          // What the part plays: a word is in the part its middle is in.
          for (const word of playedWords) {
            const middle = (word.start + word.end) / 2;
            if (middle >= part.source.start && middle < part.source.end && !names(word.text)) add(part, word, spoken);
          }
          // And as the transcript alone reads it, where the scan read it too (below).
          if (scanned?.covered.length) for (const word of said) {
            const middle = (word.start + word.end) / 2;
            if (middle >= part.source.start && middle < part.source.end && !names(word.text)) add(part, word, transcribed);
          }
          mediaSides.push({ ...side(part), heard: read, said: said.filter(w => w.end > part.source.start - 1 && w.start < part.source.end + 1),
            ...(scanned?.words.length && { scanned: scanned.words.filter(w => w.end > part.source.start - 1 && w.start < part.source.end + 1) }) });
        }
        const hasSpeech = spoken.length > 0 || heard.length > 0 || said.length > 0;
        for (const s of mediaSides) sides.push(hasSpeech ? s : { ...s, speech: false });
      }
      for (const w of heard) {
        let words = tracks.get(w.track);
        if (!words) tracks.set(w.track, words = []);
        words.push(w);
      }
      // Without a saved transcript, or in a language read from the verbatim scan, the words read above are what was said.
      for (const w of spoken.length ? spoken : heard) {
        let words = spokenTracks.get(w.track);
        if (!words) spokenTracks.set(w.track, words = []);
        words.push(w);
      }
      for (const w of transcribed) {
        let words = transcribedTracks.get(w.track);
        if (!words) transcribedTracks.set(w.track, words = []);
        words.push(w);
      }
    } catch (err) {
      signal.throwIfAborted();
      ctx.log(`[dialogue] ${task.id}: couldn't audit the joins of ${mediaId}: ${clipText((err as Error)?.message ?? String(err))}`);
      unavailable.push({ mediaId, reason: (err as Error).message });
    } finally { await store?.close(); recording?.release(); }
  }
  const lanes = [...tracks.values()], byTime = (a: Heard, b: Heard) => a.start - b.start;
  const repeats = lanes.flatMap(words => repeatedPhrases(words.sort(byTime)));
  // Alternate dialogue tracks may hand off at a cut. Concurrent microphones retain separate readings.
  if (lanes.length > 1) repeats.push(...repeatedPhrases(lanes.flat().sort(byTime), true));
  // The same pair read both ways is one repeat. The speech reading's stands: its words are the ones measured on the sound.
  const near = (a: number, b: number) => Math.abs(a - b) < .3;
  const spokenLanes = [...spokenTracks.values()].map(words => words.sort(byTime));
  for (const lane of spokenLanes) for (const r of restarts(lane)) {
    if (!repeats.some(known => near(known.first.start, r.first.start) && near(known.second.start, r.second.start))) repeats.push(r);
  }
  // The transcript's own reading of what the scan read. Each misses words the other hears: the transcript tidies a
  // restart away, and the scan can drop one. It read “the backbone of the internet in terms of cryptography” where the
  // transcript had “internet, in terms of crypto, in terms of cryptography”, and the restart played on (2026-12-01).
  // A restart either reading holds plays; one both hold is listed once, as the scan reads it.
  const meet = (a: TimeRange, b: TimeRange) => a.start < b.end && b.start < a.end;
  for (const lane of transcribedTracks.values()) for (const r of restarts(lane.sort(byTime))) {
    if (!repeats.some(known => meet(known.first, r.first) && meet(known.second, r.second))) repeats.push(r);
  }
  repeats.sort((a, b) => a.first.start - b.first.start);
  const silences = silencesLeft(spokenLanes.flat().sort(byTime), silencesFrom, acousticWords);
  const scopeClipIds = new Set(parts.map(p => p.clip.id));
  const shortPieces = piecesLeft(current, scopeClipIds, spokenLanes.flat(), piecesUnder, recordingWords);
  const waveforms = new Map<string, WaveformLevelSource>();
  const activeTracks = new Set(spokenTracks.keys());
  const waveformJobs = new Map<string, { mediaId: string; audioTrack: MediaClip["audioTrack"] }>();
  for (const p of current) {
    if (!activeTracks.has(p.track)) continue;
    const media = project.media.find(m => m.id === p.clip.mediaId);
    if (!media) continue;
    const audioTrack = p.clip.audioTrack ?? media.audioTrack;
    const key = quietWaveformKey(p.clip.mediaId, audioTrack);
    if (!waveformJobs.has(key)) waveformJobs.set(key, { mediaId: p.clip.mediaId, audioTrack });
  }
  await Promise.all([...waveformJobs.entries()].map(async ([key, { mediaId, audioTrack }]) => {
    const media = project.media.find(m => m.id === mediaId);
    if (!media) return;
    const stored = ctx.repos.projects.getMedia(mediaId);
    const target: MediaWithStatus & { projectId: string } = stored
      ? { ...stored, audioTrack }
      : { ...media, projectId: project.id, status: "ready", audioTrack };
    const wf = await readWaveformForAudit(ctx, target, signal);
    if (wf?.rms?.length) waveforms.set(key, wf);
  }));
  const quietPhrases = quietPhrasesLeft(
    current,
    scopeClipIds,
    spokenLanes.flat(),
    waveforms,
    QUIET_PHRASE_DROP_DB,
    mediaId => project.media.find(m => m.id === mediaId)?.audioTrack,
  );
  // Reused footage can play the same pair in two places. A keep applies only to the placement the editor considered.
  const ids = new Set<string>(), reused = new Set<string>();
  for (const r of repeats) {
    if (ids.has(r.id)) reused.add(r.id);
    ids.add(r.id);
  }
  for (const r of repeats) if (reused.has(r.id)) {
    r.id += "-" + createHash("sha256").update(JSON.stringify([r.occurrences.first?.clipId, r.occurrences.second?.clipId, r.first.start])).digest("hex").slice(0, 12);
  }
  // Only the stretches read here meet: a part cut short by the scope ends where the scope does, not at a join.
  const pairs = joinSides(sides).filter(([a, b]) => { const ca = clipById(tl, a.clipId), cb = clipById(tl, b.clipId); return !!ca && !!cb && Math.abs(a.source.end - ca.sourceOut) < 1e-3 && Math.abs(b.source.start - cb.sourceIn) < 1e-3; });
  const joins = pairs.flatMap(([a, b]) => hearJoin(a, b));
  const unheard = new Map<string, { mediaId: string; reason: string; at: Set<number> }>();
  for (const [a, b] of pairs) {
    // Where timeline_join_audit finds the join: a crossfade at the middle of its overlap.
    const at = round3(a.timelineEnd > b.timelineStart ? (a.timelineEnd + b.timelineStart) / 2 : b.timelineStart);
    for (const s of [a, b]) if (s.unheard) {
      let entry = unheard.get(s.mediaId);
      if (!entry) unheard.set(s.mediaId, entry = { mediaId: s.mediaId, reason: s.unheard, at: new Set() });
      entry.at.add(at);
    }
  }
  // Every join as the finished edit plays it, read back afresh and set beside the words the readings above give it.
  const readBack = await readBackJoins(ctx, project, pairs.map(([a, b]) => [{ ...a, speed: clipById(tl, a.clipId)?.speed }, { ...b, speed: clipById(tl, b.clipId)?.speed }]),
    spokenLanes.flat().map(w => ({ said: w.said, start: w.start, end: w.end, clip: w.clip })), signal);
  // Every join read here, where it plays and what meets there: what the run heard of the edit is set beside it.
  const played = pairs.flatMap(([a, b]) => {
    const ca = clipById(tl, a.clipId), cb = clipById(tl, b.clipId);
    return ca && cb ? [{ at: round3(a.timelineEnd > b.timelineStart ? (a.timelineEnd + b.timelineStart) / 2 : b.timelineStart), key: joinKey(ca, cb) }] : [];
  });
  return { version: tl.version, repeats, silences, shortPieces, quietPhrases, fragments: dividedSentences(ctx, project, parts, cutToolJoins(ctx, project, tl), scans), unavailable, joins,
    unheardJoins: [...unheard.values()], readBack: readBack.joins, unreadPlayback: readBack.unread, played };
}
