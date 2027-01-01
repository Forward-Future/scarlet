/**
 * What someone else says on another recording while the one a word cut names is quiet. A cut named by its words is
 * placed in the quiet of its own recording, and with a microphone for each person that quiet can hold the other's
 * whole answer: cutting one “um” of a host took out the guest's reply before it.
 */
import { isVocalFiller, normalizeTranscriptToken, sameToken } from "@scarlet/shared";
import { clipEnd, clipRange, sourceAt, sourceToTimeline, subtractRanges, type MediaClip, type Project, type TimeRange, type Timeline, type TranscriptWord } from "@scarlet/timeline";
import { isTag, wordsByMidpoint } from "./analysis.js";
import { atRoomTone, besideWord, clipWordStream, gaps, inWord, keptSlack, padEdge, pageAt, plain, quietMargin, removedSlack, type JoinPace, type JoinPage, type Word } from "./dialogue-acoustics.js";
import type { DialoguePlanSources } from "./dialogue-cut-resolve.js";
import { dialogueClips } from "./dialogue-kept-words.js";
import type { WordCut } from "./dialogue-word-range.js";
import { MAX_CROSSFADE } from "./timeline-perception.js";

type Side = "start" | "end";
type Sources = Pick<DialoguePlanSources, "words" | "measure" | "pages" | "unavailable">;

/** How far apart two readings of one voice can time the same word. */
const SAME_WORD_SLACK = .3;
/** Seconds either side of a cut in which two recordings' words are compared, to tell whether they carry one voice. */
const SAME_VOICE_REACH = 6;

const middle = (w: TimeRange) => (w.start + w.end) / 2;
const spoken = (w: Word) => w.end > w.start && !!w.text.trim() && !isTag(w.text);
const indexes = new WeakMap<readonly TranscriptWord[], ReturnType<typeof wordsByMidpoint>>();
/** The spoken words whose middle is in [from, to). */
function wordsIn(words: readonly TranscriptWord[], from: number, to: number) {
  let index = indexes.get(words);
  if (!index) indexes.set(words, index = wordsByMidpoint(words));
  return index(from, to).map(i => words[i]!).filter(spoken);
}

/**
 * The clips of other recordings heard along with `own`, which plays `through` of its recording. The same media on
 * another track says the same words, and a clip that only fades in or out across a join plays after or before it.
 */
function clipsBeside(tl: Timeline, project: Pick<Project, "media">, own: MediaClip, through: TimeRange = { start: own.sourceIn, end: own.sourceOut }) {
  const { clips, assets } = dialogueClips(tl, project);
  const from = sourceToTimeline(own, through.start), to = sourceToTimeline(own, through.end);
  return clips.filter(c => {
    if (c.mediaId === own.mediaId || c.reverse || own.reverse || clipWordStream(c, assets.get(c.mediaId)) === undefined) return false;
    const end = clipEnd(c), together = Math.min(end, to) - Math.max(c.timelineIn, from);
    const fades = together <= MAX_CROSSFADE && ((c.timelineIn < from - 1e-3 && end < to) || (end > to + 1e-3 && c.timelineIn > from));
    return together > 1e-6 && !fades;
  }).map(clip => ({ clip, stream: clipWordStream(clip, assets.get(clip.mediaId))! }));
}

const alike = (a: string, b: string) => !!a && !!b && (sameToken(a, b) || (isVocalFiller(a) && isVocalFiller(b)));

/**
 * Which of `theirs` are the voice `ours` has, heard again: through another microphone in the room, or on a camera's own
 * sound. The same word at the same time is. So is one read otherwise over our speech (“gonna” for “going to”) where
 * most of the words around it are ours.
 */
function sameVoice(ours: readonly Word[], theirs: readonly Word[]) {
  const mine = ours.filter(spoken).map(w => ({ ...w, token: normalizeTranscriptToken(w.text) })).sort((a, b) => a.start - b.start);
  const longest = mine.reduce((most, m) => Math.max(most, m.end - m.start), 0);
  const over = (w: TimeRange, slack: number) => {
    let lo = 0, hi = mine.length;
    while (lo < hi) { const i = (lo + hi) >> 1; if (mine[i]!.start < w.start - slack - longest) lo = i + 1; else hi = i; }
    const found: typeof mine = [];
    for (let i = lo; i < mine.length && mine[i]!.start < w.end + slack; i++) if (w.start < mine[i]!.end + slack) found.push(mine[i]!);
    return found;
  };
  const again = (w: Word) => { const token = normalizeTranscriptToken(w.text); return over(w, SAME_WORD_SLACK).some(m => alike(token, m.token)); };
  // Mostly over our speech: someone who starts as we finish is not us.
  const under = (w: TimeRange) => subtractRanges([w], over(w, 0)).reduce((n, r) => n + r.end - r.start, 0) <= (w.end - w.start) / 2;
  const shared = theirs.filter(under), matched = shared.filter(again).length;
  const oneVoice = matched >= 2 && matched * 2 >= shared.length;
  return { oneVoice, has: (w: Word) => again(w) || (oneVoice && under(w)) };
}

/** An edge left inside a word someone says on another recording, with where that word plays on the timeline. */
export interface BesideInWord extends TimeRange { side: Side; why: string }

/** A clip heard beside the named recording, with the words said on it alone, in that recording's seconds. */
interface Beside { clip: MediaClip; stream: number; others: Word[] }

/** Everything heard beside one clip of the named recording, in that recording's seconds. */
async function heardBeside(tl: Timeline, project: Project, own: MediaClip, through: TimeRange, ours: readonly Word[], window: TimeRange, sources: Sources, partial: boolean) {
  const on = (t: number) => sourceToTimeline(own, t), back = (t: number) => sourceAt(own, t);
  const near = { start: window.start - SAME_VOICE_REACH, end: window.end + SAME_VOICE_REACH };
  const beside = clipsBeside(tl, project, own, through).filter(({ clip }) => clipEnd(clip) > on(window.start) && clip.timelineIn < on(window.end));
  if (!beside.length) return [];
  const read = (id: string) => sources.words(id, undefined, false).catch(err => { sources.unavailable?.(`failed to read the words of ${id} beside a cut`, err); return null; });
  // A repeat comes with one word either side of it. The rest of what its recording says tells whose voice the other is.
  const listed = partial ? wordsIn(await read(own.mediaId) ?? [], near.start, near.end) : [];
  const scanned = sources.pages().flatMap(p => p.mediaId === own.mediaId && p.end > near.start && p.start < near.end
    ? (p.edges?.words ?? []).filter(w => middle(w) >= near.start && middle(w) < near.end) : []);
  const mine = [...ours.filter(w => middle(w) >= near.start && middle(w) < near.end), ...listed, ...scanned];
  const found = await Promise.all(beside.map(async ({ clip, stream }): Promise<Beside | undefined> => {
    // Music, or a microphone with no transcript, can't say where speech parts: the named recording alone places the edge.
    const words = await read(clip.mediaId);
    if (!words?.length) return;
    const to = (t: number) => back(sourceToTimeline(clip, Math.min(Math.max(t, clip.sourceIn), clip.sourceOut)));
    const lo = Math.max(clip.sourceIn, sourceAt(clip, on(near.start))), hi = Math.min(clip.sourceOut, sourceAt(clip, on(near.end)));
    const theirs = wordsIn(words, lo, hi).map(w => ({ text: w.text, start: to(w.start), end: to(w.end) })).filter(spoken);
    const voice = sameVoice(mine, theirs);
    return { clip, stream, others: theirs.filter(w => !voice.has(w)) };
  }));
  return found.filter(b => b !== undefined);
}

/** What of `span` a page measured as sound. Past the stretch it measured it says nothing. */
function soundIn(page: NonNullable<JoinPage["edges"]>, span: TimeRange, to: (t: number) => number) {
  const { levels } = page, reach = levels ? { start: Math.max(span.start, to(levels.from)), end: Math.min(span.end, to(levels.from + levels.step * levels.db.length)) } : span;
  return reach.end > reach.start ? subtractRanges([reach], gaps(page).map(q => ({ start: to(q.start), end: to(q.end) }))) : [];
}

/**
 * Keep the edges of a cut named by its words out of what someone else says on another recording beside them. Each edge
 * goes in the quiet all of them share, as an edge given in seconds does (checkEdge in dialogue-join.ts), padded the
 * same way. Returns the sides it moved.
 */
export async function clearOfOthers(tl: Timeline, project: Project, cut: WordCut, removed: readonly Word[], ours: readonly Word[],
  at: Record<Side, { clip: MediaClip; through: TimeRange } | undefined>, air: JoinPace, sources: Sources, partial = false) {
  const sounding = removed.filter(w => w.end > w.start);
  const moved: Side[] = [], checks: Array<{ side: Side; check: (t: number) => BesideInWord | undefined }> = [];
  for (const side of ["start", "end"] as const) {
    const place = at[side], word = side === "start" ? sounding[0] : sounding.at(-1);
    if (!place || !word) continue;
    const { clip, through } = place, out = side === "start";
    const on = (t: number) => sourceToTimeline(clip, t);
    // The edge as the clip plays it: one with no kept word beside it runs to the clip's own end.
    const edge = out ? Math.max(cut[side], clip.sourceIn) : Math.min(cut[side], clip.sourceOut);
    const inner = out ? word.start : word.end;
    const window = { start: Math.min(edge, word.start) - removedSlack, end: Math.max(edge, word.end) + removedSlack };
    const beside = (await heardBeside(tl, project, clip, through, ours, window, sources, partial)).filter(b => b.others.length);
    if (!beside.length) continue;
    const their = (b: Beside, t: number) => sourceAt(b.clip, on(t));
    const mine = (b: Beside, t: number) => sourceAt(clip, sourceToTimeline(b.clip, t));
    const plays = (b: Beside): TimeRange => ({ start: mine(b, b.clip.sourceIn), end: mine(b, b.clip.sourceOut) });
    // A word whose middle is under the named words goes with them. One beside them was never named.
    const kept = beside.flatMap(b => b.others.filter(w => out ? middle(w) < inner && w.end > edge : middle(w) > inner && w.start < edge).map(w => ({ b, w })));
    const bound = kept.sort((x, y) => out ? y.w.end - x.w.end : x.w.start - y.w.start)[0];
    // From the middle of their word to the middle of the named one.
    const span = bound && (out ? { start: middle(bound.w), end: middle(word) } : { start: middle(word), end: middle(bound.w) });
    const inSpan = (b: Beside) => !!span && b.others.some(x => x.end > span.start - removedSlack && x.start < span.end + removedSlack);
    const touched = beside.filter(b => inSpan(b) || b.others.some(w => w.start - removedSlack < edge && edge < w.end + removedSlack));
    if (!touched.length) continue;
    const limit = bound && (out ? bound.w.end : bound.w.start);
    await sources.measure([...(limit === undefined ? [] : [{ mediaId: clip.mediaId, t: Math.min(Math.max(limit, clip.sourceIn), clip.sourceOut) }]),
      ...touched.flatMap(b => [edge, inner, ...(limit === undefined ? [] : [limit])]
        .map(t => ({ mediaId: b.clip.mediaId, t: Math.min(Math.max(their(b, t), b.clip.sourceIn), b.clip.sourceOut) })))]);
    const pages = sources.pages();
    const pageOf = (b: Beside, t: number) => pageAt(pages, b.clip.mediaId, b.stream, their(b, t));

    if (bound && span && limit !== undefined) {
      const { b, w } = bound;
      const ownPage = pageAt(pages, clip.mediaId, 0, limit) ?? pageAt(pages, clip.mediaId, 0, inner);
      const timed = out ? { start: w.end, end: inner } : { start: inner, end: w.start };
      const sound: TimeRange[] = ownPage ? soundIn(ownPage, span, t => t) : [];
      for (const o of beside.filter(inSpan)) {
        const here = plays(o), part = { start: Math.max(span.start, here.start), end: Math.min(span.end, here.end) };
        if (part.end <= part.start) continue;
        const page = pageOf(o, Math.min(Math.max(limit, part.start), part.end));
        sound.push(...(page ? soundIn(page, part, t => mine(o, t)) : o.others.filter(x => x.end > part.start && x.start < part.end)));
      }
      // Quiet that runs through the middle of their word is a timing over silence: the word's own timing bounds it.
      const runs = subtractRanges([span], sound).map(q => out
        ? (q.start <= span.start + 1e-6 ? { start: Math.max(q.start, w.end), end: q.end } : q)
        : (q.end >= span.end - 1e-6 ? { start: q.start, end: Math.min(q.end, w.start) } : q))
        // A gap wholly inside their word is a stop in it, not the quiet after it.
        .filter(q => q.end - q.start >= 2 * quietMargin - 1e-6 && (out ? q.end > w.end - keptSlack : q.start < w.start + keptSlack));
      const run = besideWord(runs, side);
      const room = run && { start: run.start + quietMargin, end: run.end - quietMargin };
      // An edge already in that quiet, or past it toward the named words, stays where it was placed.
      const stays = room && (out ? edge >= room.start - 1e-6 : edge <= room.end + 1e-6);
      if (stays) {
        const was = cut.room[side];
        if (was) cut.room[side] = out ? { start: Math.max(was.start, room.start), end: was.end } : { start: was.start, end: Math.min(was.end, room.end) };
      } else {
        const next = run ? padEdge(run, side, air) : timed.end > timed.start ? middle(timed) : inner;
        const placed = out ? Math.max(next, edge) : Math.min(next, edge);
        if (Math.abs(placed - edge) > 1e-6) {
          cut[side] = placed;
          cut.room[side] = room;
          moved.push(side);
          cut.dips.push(`The ${side} stays ${out ? "after" : "before"} “${plain(w)}”, said on ${b.clip.mediaId} beside the named words.`);
        }
      }
    }
    checks.push({ side, check: t => {
      for (const b of beside) {
        const { start, end } = clipRange(b.clip);
        if (t <= start + 1e-6 || t >= end - 1e-6) continue;
        const here = sourceAt(clip, t), page = pageOf(b, here);
        // The measured audio decides, as for an edge given in seconds: quiet under a stretched timing clips nothing.
        if (page && atRoomTone(page, their(b, here))) continue;
        const w = b.others.find(x => inWord(x, here));
        if (w) return { side, start: on(w.start), end: on(w.end), why: `The ${side} falls inside “${plain(w)}”, which sounds there on ${b.clip.mediaId}.` };
      }
    } });
  }
  return { moved, inWord: (range: TimeRange) => checks.flatMap(({ side, check }) => check(range[side]) ?? []) };
}

/** A word reaching no further than this into a pause trim is beside its quiet: the engine moves the edge clear of it (clearOfWords). */
const WORD_AT_EDGE = .15;

/** What of a clip beside a pause trim is read for speech. */
export interface PauseBeside { sound: boolean; counts: (w: Word) => boolean }

/**
 * The clips heard beside a pause trim of `own`. Where one carries the same voice, sound no word explains there is that
 * voice's, which `own` was read for, and a copy of one of its words timed a little into the trim is left to the engine.
 */
export async function besidePause(tl: Timeline, project: Project, own: MediaClip, through: TimeRange, ours: readonly TranscriptWord[], range: TimeRange, sources: Sources) {
  const found = new Map<MediaClip, PauseBeside>();
  const mine = wordsIn(ours, sourceAt(own, range.start - SAME_VOICE_REACH), sourceAt(own, range.end + SAME_VOICE_REACH));
  await Promise.all(clipsBeside(tl, project, own, through).map(async ({ clip }) => {
    if (clipEnd(clip) <= range.start || clip.timelineIn >= range.end) return;
    const words = await sources.words(clip.mediaId, undefined, false).catch(() => null) ?? [];
    const mapped = (w: Word) => ({ text: w.text, start: sourceAt(own, sourceToTimeline(clip, w.start)), end: sourceAt(own, sourceToTimeline(clip, w.end)) });
    const voice = sameVoice(mine, wordsIn(words, Math.max(clip.sourceIn, sourceAt(clip, range.start - SAME_VOICE_REACH)),
      Math.min(clip.sourceOut, sourceAt(clip, range.end + SAME_VOICE_REACH))).map(mapped));
    found.set(clip, { sound: !voice.oneVoice, counts: w => {
      const a = sourceToTimeline(clip, w.start), b = sourceToTimeline(clip, w.end);
      return !((b - range.start <= WORD_AT_EDGE || range.end - a <= WORD_AT_EDGE) && voice.has(mapped(w)));
    } });
  }));
  return found;
}
