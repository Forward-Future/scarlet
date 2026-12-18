/**
 * What a part saved by dialogue_apply_cuts still plays and leaves undecided: silences, pauses, doubled words and quiet
 * phrases, placed on the version the pass continues on, each listed once per pass.
 */
import type { ScarletClient } from "@scarlet/shared";
import {
  clipEnd,
  makeTimeMap,
  rangesOverlap,
  sourceToTimeline as clipSourceToTimeline,
  timelineToSource,
  type MediaClip,
  type TimeRange,
  type Timeline,
  type TranscriptWord,
} from "@scarlet/timeline";
import { audibleMediaClips, round3 } from "./analysis.js";
import { clipAudioStream } from "./dialogue-join.js";
import { PAUSE_FLOOR_SECONDS, partLeftovers } from "./dialogue-leftovers.js";
import type { QuietPhrase } from "./gap-sound.js";
import type { MediaSession } from "./media-session.js";
import type { SessionErrorHelpers } from "./media-state.js";
import { keptSilences } from "./silences.js";
import { sourceToTimeline, timelineWords } from "./timeline-perception.js";

export interface DialoguePartLeftoversDeps {
  client: ScarletClient;
  projectId: string;
  session: MediaSession;
  errors: SessionErrorHelpers;
  /** The silence length the model last asked the closing check for. */
  silencesAsked(): number | undefined;
}

/** From the first of these ranges to the end of the last: the stretch a part reaches without a range of its own. */
export const spanOf = (ranges: ReadonlyArray<TimeRange>): TimeRange =>
  ({ start: Math.min(...ranges.map(d => d.start)), end: Math.max(...ranges.map(d => d.end)) });

/** When a version plays an instant of a recording, in playback order. An opening copied from the talk plays its words first. */
const copiesOf = (tl: Timeline, mediaId: string, source: number) =>
  [...new Set(sourceToTimeline(tl, mediaId, source).filter(p => p.audible).map(p => p.time))];

/**
 * Where the version after a save plays what `planned` plays at `item.start`, `source` in its recording. A save only
 * takes footage out, so while every copy still plays they are in the order they were in. Otherwise it is the copy
 * nearest the part that lists it.
 */
export function heardInPart(after: Timeline, planned: Timeline, item: { mediaId: string; start: number }, source: number, part: TimeRange): number | undefined {
  const now = copiesOf(after, item.mediaId, source), were = copiesOf(planned, item.mediaId, source);
  const which = now.length === were.length ? were.findIndex(at => Math.abs(at - item.start) < .01) : -1;
  if (which >= 0) return now[which];
  const away = (at: number) => Math.max(part.start - at, at - part.end, 0);
  return now.sort((a, b) => away(a) - away(b))[0];
}

export function createDialoguePartLeftovers(deps: DialoguePartLeftoversDeps) {
  const { client, projectId, session, errors, silencesAsked } = deps;
  const { transcriptWords, noteWords, readQuietPhrases, trimQuietPhrase } = session;
  const { without, withoutOnce } = errors;

  /** The words of each recording this version plays. `what` names a read that failed; `show` lets the agent cut by their indices. */
  async function playedWords(tl: Timeline, what: (mediaId: string) => string, show: boolean) {
    const transcripts = new Map<string, TranscriptWord[]>();
    for (const id of new Set(audibleMediaClips(tl).map(c => c.mediaId))) {
      const words = await transcriptWords(id, false).catch(without(what(id), null));
      if (show) noteWords(id, words);
      if (words) transcripts.set(id, words);
    }
    return transcripts;
  }

  /** Silences of two seconds or more inside this part that none of its decisions covers, on the version it was planned on. */
  async function passedSilences(tl: Timeline, kept: Array<{ start: number; end: number }>,
    decisions: Array<{ start: number; end: number }>, range?: { start: number; end: number }) {
    const decided = [...decisions.map(d => ({ start: d.start, end: d.end })), ...kept];
    if (!decided.length) return [];
    // Without a range, the part reaches from its first decision to its last.
    const scope = range ?? spanOf(decided);
    const transcripts = await playedWords(tl, id => `failed to read the words of ${id} for the silences a part keeps`, false);
    // From the silence length the pass last asked the closing check for, so both list the same stretches.
    return keptSilences(tl, timelineWords(tl, transcripts, scope), [...decided, ...await session.unreadSound(tl)], silencesAsked());
  }

  /**
   * What earlier saves of this pass already listed as still playing. A later part reaches back over the earlier ones,
   * and on one pass its last save listed 58 things of which a handful were new: a chime and a 1.7 s wait among them
   * went unread. Each save lists a thing once; a pause comes back only if it now plays a different length.
   */
  const listed = new Set<string>();
  const listing = (kind: string, mediaId: string, source: number, seconds?: number, copy = 0) =>
    `${kind}/${mediaId}/${source.toFixed(1)}${seconds === undefined ? "" : `/${seconds.toFixed(1)}`}${copy ? `/${copy}` : ""}`;
  const fresh = (...thing: Parameters<typeof listing>) => !listed.has(listing(...thing));
  /** Only what a save actually returns counts as listed: items trimmed to fit resultChars stay fresh for the next save. */
  const candidate = <T>(item: T, ...key: Parameters<typeof listing>) => ({ item, key: listing(...key) });

  /** Pauses and doubled words this part still plays once its cuts are out, on the version it was planned on. */
  async function passedLeftovers(tl: Timeline, kept: Array<{ start: number; end: number }>,
    decisions: Array<{ start: number; end: number; review: boolean }>, range?: { start: number; end: number }, pausesFrom?: number) {
    const decided = [...decisions, ...kept];
    if (!decided.length) return { pauses: [], repeats: [], gaps: [], transcripts: new Map<string, TranscriptWord[]>() };
    const scope = range ?? spanOf(decided);
    // keptPauses and repeatedWords name their words by these indices. The transcripts come back too, so the part's
    // short pieces are read on the same words.
    const transcripts = await playedWords(tl, id => `failed to read the words of ${id} for what a part still plays`, true);
    // A range staged for review still plays until the editor approves it.
    return { ...partLeftovers(timelineWords(tl, transcripts, scope), decisions.filter(d => !d.review), [...kept, ...await session.unreadSound(tl)], transcripts, pausesFrom ?? PAUSE_FLOOR_SECONDS), transcripts };
  }

  /** The version a part continues on, read once however many lists are placed on it. */
  const continued = new Map<string, Promise<Timeline>>();
  const timelineAt = (version: string, planned: Timeline) => {
    if (version === planned.version) return Promise.resolve(planned);
    let read = continued.get(version);
    if (!read) { continued.clear(); continued.set(version, read = client.timeline(projectId, version).then(r => r.timeline)); read.catch(() => continued.delete(version)); }
    return read;
  };

  /** Where those silences the pass hasn't listed sit on the version it continues on, `partOn` its stretch there, longest thirty at most, in playback order. */
  async function placeSilences(found: Awaited<ReturnType<typeof passedSilences>>, version: string, planned: Timeline, partOn: (after: Timeline) => TimeRange) {
    const unlisted = found.flatMap(k => {
      // Each copy of a wait is its own to decide, the opening's and the talk's. Counted from the last, the talk's keeps
      // its number when the opening's comes out.
      const copy = copiesOf(planned, k.mediaId, k.source.start).filter(at => at > k.start + .01).length;
      const key = ["silence", k.mediaId, k.source.start, k.seconds, copy] as const;
      return fresh(...key) ? [{ k, key }] : [];
    });
    if (!unlisted.length) return [];
    const after = await timelineAt(version, planned);
    return unlisted.flatMap(({ k, key }) => {
      const at = heardInPart(after, planned, k, k.source.start, partOn(after));
      return at === undefined ? [] : [candidate({ at, seconds: k.seconds, after: k.after, before: k.before, ...(k.afterWord !== undefined && { afterWord: k.afterWord }) }, ...key)];
    }).sort((a, b) => b.item.seconds - a.item.seconds).slice(0, 30).sort((a, b) => a.item.at - b.item.at);
  }

  /** Quiet words still playing in the submitted part. Compare levels on the recording the editor actually hears. */
  async function keptQuietPhrases(tl: Timeline, version: string, settled: TimeRange[], span: TimeRange) {
    const { media } = await client.media(projectId);
    const firstStream = (clip: MediaClip) => {
      const asset = media.find(m => m.id === clip.mediaId);
      return asset && asset.kind !== "image" && asset.hasAudio !== false && clipAudioStream(clip, asset) === 0;
    };
    const clips = audibleMediaClips(tl).filter(c => firstStream(c) && rangesOverlap(span, { start: c.timelineIn, end: clipEnd(c) }));
    const candidates = (await Promise.all(clips.map(async clip => {
      const from = timelineToSource(clip, Math.max(clip.timelineIn, span.start));
      const to = Math.min(clip.sourceOut, timelineToSource(clip, span.end));
      const found = await readQuietPhrases(clip.mediaId, from, to, true)
        .catch(withoutOnce(`failed to measure the quiet phrases in ${clip.mediaId}`, [] as QuietPhrase[]));
      return found.flatMap(phrase => {
        // Skip phrases wholly inside this clip that are already covered by a keep/review decision.
        if (phrase.start >= clip.sourceIn - 1e-6 && phrase.end <= clip.sourceOut + 1e-6) {
          const placed = { start: clipSourceToTimeline(clip, phrase.start), end: clipSourceToTimeline(clip, phrase.end) };
          if (settled.some(d => d.start <= placed.start + 1e-6 && d.end >= placed.end - 1e-6)) return [];
        }
        return [{ mediaId: clip.mediaId, phrase, clip }];
      });
    }))).flat();
    if (!candidates.length) return [];
    const after = await timelineAt(version, tl);
    const map = makeTimeMap(tl, after);
    const audible = audibleMediaClips(after).filter(firstStream);
    const placed = (await Promise.all(candidates.map(async ({ mediaId, phrase, clip }) => {
      const hits: Array<{ mediaId: string; phrase: QuietPhrase; at: number }> = [];
      for (const c of audible) {
        if (c.mediaId !== mediaId || c.sourceOut <= phrase.start || c.sourceIn >= phrase.end) continue;
        const lo = Math.max(c.sourceIn, clip.sourceIn), hi = Math.min(c.sourceOut, clip.sourceOut);
        if (hi <= lo) continue;
        const trimmed = phrase.start >= lo - 1e-6 && phrase.end <= hi + 1e-6
          ? phrase
          : await trimQuietPhrase(mediaId, phrase, lo, hi)
            .catch(withoutOnce(`failed to measure the quiet phrases in ${mediaId}`, undefined));
        if (!trimmed) continue;
        const onTl = { start: clipSourceToTimeline(clip, trimmed.start), end: clipSourceToTimeline(clip, trimmed.end) };
        if (settled.some(d => rangesOverlap(d, onTl))) continue;
        const at = map(onTl.start, "right");
        // A still-visible picture can anchor this time even if a concurrent edit removed its dialogue.
        if (at === null || Math.abs(clipSourceToTimeline(c, trimmed.start) - at) > .001) continue;
        hits.push({ mediaId, phrase: trimmed, at: round3(at) });
      }
      return hits;
    }))).flat().sort((a, b) => a.at - b.at);
    const result = [];
    const seen = new Set<string>();
    for (const { at, mediaId, phrase } of placed) {
      const seconds = phrase.end - phrase.start;
      const key = listing("quietPhrase", mediaId, phrase.start, seconds);
      if (fresh("quietPhrase", mediaId, phrase.start, seconds) && !seen.has(key)) {
        seen.add(key);
        result.push({ item: { at, mediaId, ...phrase }, key });
      }
      if (result.length === 30) break;
    }
    return result;
  }

  return { passedSilences, listed, fresh, candidate, passedLeftovers, timelineAt, placeSilences, keptQuietPhrases };
}
