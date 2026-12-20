/**
 * Perception of an edited timeline: what plays in order, where the joins are and how each join
 * sounds. Everything here is measured and deterministic, so a model that cannot hear audio can
 * still verify its own edit. Scarlet reports; the model decides.
 */
import { clipDuration, formatTimecode, mediaSourceToTimeline, type MediaClip, type Project, type TimeRange, type Timeline, type TranscriptWord } from "@scarlet/timeline";
import type { PictureEntrance } from "./picture-entrance.js";
import { normalizeTranscriptToken } from "@scarlet/shared";
import { captionSourceClips, dbfs, isTag, placedSourceRange, wordsByMidpoint } from "./analysis.js";
import { quietBuckets, quietPeak, quietRms } from "./gap-sound.js";

// ---------------------------------------------------------------------------
// Joins and time mapping
// ---------------------------------------------------------------------------

export interface JoinSide { trackId: string; clipId: string; mediaId: string; /** Source seconds at the edge. */ source: number }
/** A discontinuity on one track: the outgoing source stops and another source position starts. */
interface TrackJoin {
  trackId: string; out: JoinSide; in: JoinSide;
  outClip?: Pick<MediaClip, "sourceIn" | "speed"> & { joinSource: number };
  /** Seconds of empty timeline between them. */ gap?: number;
  /** Seconds the two clips overlap in an audio crossfade; out/in are then the ends of the faded handles. */ overlap?: number;
}
/** `at` is where the incoming material takes over: its first frame, or the center of a crossfade. */
export interface TimelineJoin { at: number; tracks: TrackJoin[] }

const eps = 1e-4;
/** A longer overlap, or one clip inside another, is a layer rather than a crossfaded cut. */
export const MAX_CROSSFADE = 1;

type AudioInventory = { media: readonly { id: string; kind: string; hasAudio?: boolean }[] };
/** Every join between kept source ranges on the audible tracks, in playback order. */
export function timelineJoins(tl: Timeline, project?: AudioInventory): TimelineJoin[] {
  const found: Array<TrackJoin & { at: number }> = [];
  const audible = new Map<string, boolean>();
  for (const m of project?.media ?? []) {
    if (!audible.has(m.id)) audible.set(m.id, m.kind === "audio" || m.hasAudio !== false);
  }
  for (const track of tl.tracks) {
    if (track.kind === "caption" || track.muted) continue;
    const clips = track.clips.filter((c): c is MediaClip =>
      c.kind === "media" && c.enabled && !c.freezeFrame && c.volume > 0 && audible.get(c.mediaId) !== false)
      .sort((a, b) => a.timelineIn - b.timelineIn);
    for (let i = 1; i < clips.length; i++) {
      const a = clips[i - 1]!, b = clips[i]!;
      const end = a.timelineIn + clipDuration(a);
      const gap = b.timelineIn - end;
      // A short overlap where the second clip outlasts the first is a crossfaded cut; anything else is a layer.
      const crossfade = gap < -eps && -gap <= MAX_CROSSFADE && b.timelineIn + clipDuration(b) > end;
      if (gap < -eps && !crossfade) continue;
      if (gap <= eps && a.mediaId === b.mediaId && Math.abs(a.sourceOut - b.sourceIn) < 1e-3) continue; // a split, not a cut
      found.push({ at: crossfade ? round((b.timelineIn + end) / 2) : b.timelineIn, trackId: track.id,
        ...(gap > eps && { gap: round(gap) }), ...(crossfade && { overlap: round(-gap) }),
        outClip: { sourceIn: a.sourceIn, speed: a.speed, joinSource: crossfade ? a.sourceOut + gap / 2 * a.speed : a.sourceOut },
        out: { trackId: track.id, clipId: a.id, mediaId: a.mediaId, source: a.sourceOut },
        in: { trackId: track.id, clipId: b.id, mediaId: b.mediaId, source: b.sourceIn } });
    }
  }
  found.sort((a, b) => a.at - b.at);
  const joins: TimelineJoin[] = [];
  for (const { at, ...join } of found) {
    const last = joins.at(-1);
    if (last && Math.abs(last.at - at) < 1e-3) last.tracks.push(join);
    else joins.push({ at, tracks: [join] });
  }
  return joins;
}

const joinKey = (j: TrackJoin) => JSON.stringify([j.out.mediaId, round(j.out.source), j.in.mediaId, round(j.in.source)]);

/** Joins on `after` that `before` does not already have: the joins a change created. */
export function newJoins(before: Timeline, after: Timeline, project?: Project): TimelineJoin[] {
  const old = new Set(timelineJoins(before, project).flatMap(j => j.tracks.map(joinKey)));
  return timelineJoins(after, project).flatMap(j => {
    const tracks = j.tracks.filter(t => !old.has(joinKey(t)));
    return tracks.length ? [{ at: j.at, tracks }] : [];
  });
}

export interface Placement { trackId: string; clipId: string; time: number; audible: boolean }

/** Every timeline position where a source instant plays (none if it was cut). */
export function sourceToTimeline(tl: Timeline, mediaId: string, t: number): Placement[] {
  const out: Placement[] = [];
  for (const track of tl.tracks) for (const clip of track.clips) {
    if (clip.kind !== "media" || clip.mediaId !== mediaId || t < clip.sourceIn - eps || t > clip.sourceOut + eps) continue;
    if (clip.freezeFrame && Math.abs(t - clip.sourceIn) > eps) continue;
    out.push({ trackId: track.id, clipId: clip.id, time: round(mediaSourceToTimeline(clip, t)),
      audible: track.kind !== "caption" && !track.muted && clip.enabled && !clip.freezeFrame && clip.volume > 0 });
  }
  return out.sort((a, b) => a.time - b.time);
}

interface RangePlacement extends TimeRange { source: TimeRange; trackIds: string[] }

/** Where a source range plays on the timeline, split by clip, plus the source portions no longer in the edit. */
export function sourceRangeToTimeline(tl: Timeline, mediaId: string, from: number, to: number) {
  const byRange = new Map<string, RangePlacement>();
  for (const track of tl.tracks) for (const clip of track.clips) {
    if (clip.kind !== "media" || clip.mediaId !== mediaId || clip.freezeFrame) continue;
    const s = Math.max(from, clip.sourceIn), e = Math.min(to, clip.sourceOut);
    if (e <= s + eps) continue;
    const range = { ...placedSourceRange(clip, s, e), source: { start: round(s), end: round(e) } };
    // Different source fragments can play together when one track is reversed.
    const key = JSON.stringify(range);
    const hit = byRange.get(key);
    if (hit) hit.trackIds.push(track.id);
    else byRange.set(key, { ...range, trackIds: [track.id] });
  }
  const placed = [...byRange.values()].sort((a, b) => a.start - b.start);
  const covered = placed.map(p => p.source).sort((a, b) => a.start - b.start);
  const missing: TimeRange[] = [];
  let cursor = from;
  for (const c of covered) {
    if (c.start > cursor + 1e-3) missing.push({ start: round(cursor), end: round(c.start) });
    cursor = Math.max(cursor, c.end);
  }
  if (to > cursor + 1e-3) missing.push({ start: round(cursor), end: round(to) });
  return { placed, missing };
}

// ---------------------------------------------------------------------------
// Words in playback order
// ---------------------------------------------------------------------------

/** A transcript word placed on the timeline. `index` is its stable index in transcript_get for `mediaId`. */
export interface TimelineWord { mediaId: string; index: number; text: string; start: number; end: number; speaker?: string }

/** Words heard on a version, in playback order. `transcripts` holds each media's words in transcript_get order. */
export function timelineWords(tl: Timeline, transcripts: Map<string, TranscriptWord[]>, range?: TimeRange): TimelineWord[] {
  const clips = captionSourceClips(tl, id => transcripts.has(id));
  const out: TimelineWord[] = [];
  // A long pass leaves hundreds of clips per recording. Index each recording once instead of scanning it per clip.
  const indexes = new Map<string, ReturnType<typeof wordsByMidpoint>>();
  for (const clip of clips) {
    if (range && (round(clip.timelineIn) > range.end || round(clip.timelineIn + clipDuration(clip)) < range.start)) continue;
    const words = transcripts.get(clip.mediaId)!;
    let inClip = indexes.get(clip.mediaId);
    if (!inClip) indexes.set(clip.mediaId, inClip = wordsByMidpoint(words));
    // A word belongs to the clip that keeps its midpoint, the same rule captions use.
    for (const index of inClip(clip.sourceIn, clip.sourceOut)) {
      const w = words[index]!;
      const { start, end } = placedSourceRange(clip, w.start, w.end);
      if (range && (end < range.start || start > range.end)) continue;
      out.push({ mediaId: clip.mediaId, index, text: w.text.trim(), start, end, ...(w.speaker && { speaker: w.speaker }) });
    }
  }
  out.sort((a, b) => a.start - b.start);
  // Two transcribed mics of one voice read the same word twice.
  return out.filter((w, i) => !out.slice(Math.max(0, i - 3), i).some(p => Math.abs(p.start - w.start) < .03 &&
    normalizeTranscriptToken(p.text) === normalizeTranscriptToken(w.text)));
}

/** A hesitation sound, which the transcript leaves out by design rather than by tidying a restart away. */
const HESITATION = /^(?:uh+|um+|uhm|ah+|er+|erm|hm+|mm+|mhm)$/;

/** Words the verbatim reading plays where the transcript has none, with source seconds and a few words either side. */
export interface HeardOnly { mediaId: string; start: number; end: number; source: TimeRange; text: string; context: string;
  /** The transcript's next words, when it puts them over these: the second it lists them at, and the one they are said at. */
  next?: { text: string; listed: number; said: number } }

/**
 * Runs of words the scan's verbatim reading hears that the transcript doesn't have: a restart, a stutter or a false
 * start it tidied away ("up to 1,286, up to 1,286 tokens per second" reads "up to 1,286 tokens per second" there).
 * Both lists are one version's playback-order words; `source` gives a heard word's source seconds. A run counts only
 * between two words both readings share, with no transcript word skipped between them, so a word the two spell
 * differently isn't one, and neither is a run made only of hesitation sounds.
 */
export function heardOnlyVerbatim(said: readonly TimelineWord[], heard: readonly TimelineWord[],
  source: (w: TimelineWord) => TimeRange, reach = 1.5): HeardOnly[] {
  const key = (w: TimelineWord) => normalizeTranscriptToken(w.text);
  const found: HeardOnly[] = [];
  for (const mediaId of new Set(heard.map(w => w.mediaId))) {
    const s = said.filter(w => w.mediaId === mediaId), h = heard.filter(w => w.mediaId === mediaId);
    let next = 0, last = -1, runFrom = -1;
    for (let k = 0; k < h.length; k++) {
      const w = h[k]!, token = key(w);
      let match = -1;
      for (let i = next; token && i < s.length && s[i]!.start <= w.start + reach; i++) {
        if (s[i]!.start >= w.start - reach && key(s[i]!) === token) { match = i; break; }
      }
      if (match < 0) { if (runFrom < 0 && token) runFrom = k; continue; }
      if (runFrom >= 0 && last >= 0 && match === last + 1) {
        const run = h.slice(runFrom, k).filter(x => key(x));
        if (run.some(x => !HESITATION.test(key(x)))) {
          const first = source(run[0]!), end = source(run.at(-1)!);
          found.push({ mediaId, start: run[0]!.start, end: run.at(-1)!.end, source: { start: first.start, end: end.end },
            text: run.map(x => x.text).join(" "), context: h.slice(Math.max(0, runFrom - 4), k + 4).map(x => x.text).join(" ") });
        }
      }
      runFrom = -1;
      last = match;
      next = match + 1;
    }
  }
  return found.sort((a, b) => a.start - b.start);
}

/** How far from where a word is said the transcript can put it: over a take of its line that it left out, which is no longer than this either. */
const MISPLACED = 20;

/**
 * Runs of words the transcript left out and then laid its own next words over. A line begun again is written once, and
 * the words after the part left out are stretched back over it, seconds before they are said. The two readings put
 * their words at different times there, so heardOnlyVerbatim can't confirm the run: here they are lined up by the order of
 * their words. Read without this, such a line looked cut, and a page was shown with no highlight on it as it was read
 * (2026-12-15).
 */
export function misplacedVerbatim(said: readonly TimelineWord[], heard: readonly TimelineWord[],
  source: (w: TimelineWord) => TimeRange, reach = 1.5): HeardOnly[] {
  const key = (w: TimelineWord) => normalizeTranscriptToken(w.text);
  const found: HeardOnly[] = [];
  for (const mediaId of new Set(heard.map(w => w.mediaId))) {
    const s = said.filter(w => w.mediaId === mediaId), h = heard.filter(w => w.mediaId === mediaId);
    const places = new Map<string, number[]>();
    s.forEach((w, i) => { const token = key(w); if (token) places.set(token, [...places.get(token) ?? [], i]); });
    // The longest list of words both hold in the same order, those near in time preferred. `tree` answers which list
    // ending before a word of the transcript is the best so far.
    const pairs: Array<{ k: number; i: number; score: number; before: number }> = [];
    const tree = new Int32Array(s.length + 1).fill(-1);
    const better = (a: number, b: number) => a >= 0 && (b < 0 || pairs[a]!.score > pairs[b]!.score) ? a : b;
    h.forEach((w, k) => {
      for (const i of [...places.get(key(w)) ?? []].reverse()) {
        const off = Math.abs(s[i]!.start - w.start);
        if (off > MISPLACED) continue;
        let before = -1;
        for (let n = i; n > 0; n -= n & -n) before = better(tree[n]!, before);
        const id = pairs.push({ k, i, score: (before < 0 ? 0 : pairs[before]!.score) + 1 - off / (2 * MISPLACED), before }) - 1;
        for (let n = i + 1; n <= s.length; n += n & -n) tree[n] = better(id, tree[n]!);
      }
    });
    const list: typeof pairs = [];
    for (let id = pairs.reduce((best, _, i) => better(i, best), -1); id >= 0; id = pairs[id]!.before) list.unshift(pairs[id]!);
    list.forEach((next, n) => {
      const last = list[n - 1];
      if (!last || Math.abs(s[next.i]!.start - h[next.k]!.start) <= reach) return;
      const run = h.slice(last.k + 1, next.k).filter(w => key(w)), skipped = next.i - last.i - 1;
      if (run.filter(w => !HESITATION.test(key(w))).length - skipped < 3) return;
      // The transcript's words lie over the run, and are said straight after it. Words a reader makes up over silence
      // ("Thank you.", on and on) run for minutes or stand far from the next ones.
      const begins = run[0]!.start, ends = run.at(-1)!.end, listed = s[next.i]!.start, comes = h[next.k]!.start;
      if (listed < begins - reach || listed > ends || comes - ends > reach || ends - begins > MISPLACED) return;
      // Two of its words in a row heard where it has them are said there: it was the scan that misread a word of the line.
      // One alone is chance, “the” being in most lines.
      const inPlace = s.slice(next.i).filter(w => w.start <= ends && key(w)).map(w => h.some(x => key(x) === key(w) && Math.abs(x.start - w.start) < 0.5));
      if (inPlace.some((is, i) => is && inPlace[i + 1]) || inPlace.filter(Boolean).length >= inPlace.length / 2) return;
      found.push({ mediaId, start: begins, end: ends, source: { start: source(run[0]!).start, end: source(run.at(-1)!).end },
        text: run.map(x => x.text).join(" "), context: h.slice(Math.max(0, last.k - 3), next.k + 4).map(x => x.text).join(" "),
        next: { text: s.slice(next.i, next.i + 3).map(w => w.text).join(" "), listed, said: comes } });
    });
  }
  return found.sort((a, b) => a.start - b.start);
}

/**
 * Compact playback-order transcript. `lines` groups words between joins and pauses; `words` lists
 * each word with its index and timeline times. Join lines show the source jump and the words
 * either side, so a cut reads like the audience hears it. With `all`, the edit's whole list that
 * `joins` was taken from, a join keeps its number among them, the one timeline_join_audit gives it.
 */
export function formatTimelineTranscript(words: TimelineWord[], joins: TimelineJoin[],
  opts: { detail: "lines" | "words"; fps: number; pause?: number; all?: TimelineJoin[]; removed?: (join: TimelineJoin) => string | undefined;
    heard?: readonly HeardOnly[] }) {
  const pause = opts.pause ?? .6;
  const lines: string[] = [];
  const heard = opts.heard ?? [];
  // A long sentence takes several lines, and a line that starts partway through one says so: zooms were placed at such
  // starts as if a sentence began there (2026-12-20).
  let j = 0, h = 0, line: TimelineWord[] = [], carriesOn = false;
  const heardLine = (x: HeardOnly) => `  + heard ${x.start.toFixed(2)}-${x.end.toFixed(2)} ${x.mediaId} ${x.source.start.toFixed(2)}-${x.source.end.toFixed(2)}, not in the transcript: “${x.text}” in “${x.context}”${x.next ? `. “${x.next.text}” is said after it, from ${x.next.said.toFixed(2)}, not at ${x.next.listed.toFixed(2)}` : ""}`;
  const flush = () => {
    if (!line.length) return;
    const head = line[0]!, who = line.find(w => w.speaker)?.speaker;
    lines.push(`${head.start.toFixed(2)} #${head.index}${who ? ` ${who}:` : ""} ${carriesOn ? "… " : ""}${line.map(w => w.text).join(" ")}`);
    line = [];
    carriesOn = false;
  };
  const allNumbers = opts.all && new Map(opts.all.map((join, i) => [join, i + 1]));
  const joinLine = (index: number, before?: TimelineWord, after?: TimelineWord) => {
    const join = joins[index]!;
    const t = join.tracks[0]!;
    const jump = t.out.mediaId === t.in.mediaId ? `${t.out.mediaId} ${t.out.source.toFixed(2)}→${t.in.source.toFixed(2)}`
      : `${t.out.mediaId} ${t.out.source.toFixed(2)}→${t.in.mediaId} ${t.in.source.toFixed(2)}`;
    const either = `“${before?.text ?? "…"}” | “${after?.text ?? "…"}”`;
    const took = opts.removed?.(join);
    return `‖ join ${allNumbers ? allNumbers.get(join) ?? 0 : index + 1} at ${join.at.toFixed(2)} (${formatTimecode(join.at, opts.fps)}) ${jump}${t.gap ? ` gap ${t.gap} s` : ""}${t.overlap ? ` crossfade ${t.overlap} s` : ""} ${either}${took ? ` took ${took}` : ""}`;
  };
  let previous: TimelineWord | undefined;
  for (const w of words) {
    while (j < joins.length && joins[j]!.at <= w.start + 1e-3) {
      flush();
      lines.push(joinLine(j, previous, w));
      j++;
    }
    while (h < heard.length && heard[h]!.start <= w.start + 1e-3) {
      flush();
      lines.push(heardLine(heard[h++]!));
    }
    if (w.mediaId !== previous?.mediaId) {
      flush();
      lines.push(`mediaId ${w.mediaId}`);
    }
    const gap = previous ? w.start - previous.end : 0;
    if (opts.detail === "words") {
      if (previous && gap >= pause) lines.push(`  (${gap.toFixed(2)} s)`);
      lines.push(`${w.start.toFixed(2)}-${w.end.toFixed(2)} #${w.index}${w.speaker && w.speaker !== previous?.speaker ? ` ${w.speaker}:` : ""} ${w.text}`);
    } else {
      // Word-level speaker labels flicker on a shared mic; a new line needs a real handoff (a speaker change at a gap).
      const last = line.at(-1);
      const handoff = !!last && w.speaker !== undefined && last.speaker !== undefined && w.speaker !== last.speaker && gap >= .3;
      if (line.length && (gap >= pause || line.length >= 14 || handoff)) {
        flush();
        if (gap >= pause) lines.push(`  (${gap.toFixed(2)} s)`);
        carriesOn = gap < pause && !handoff;
      }
      line.push(w);
      if (/[.?!]["”’)]*$/.test(w.text)) flush();
    }
    previous = w;
  }
  flush();
  for (; h < heard.length; h++) lines.push(heardLine(heard[h]!));
  for (; j < joins.length; j++) lines.push(joinLine(j, previous));
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Join audit
// ---------------------------------------------------------------------------

/** One measured source window: RMS and peaks 0..1 per bucket, and voice activity. */
export interface Reading { from: number; to: number; peaks: number[]; rms?: number[]; speechActivity?: TimeRange[] }

/** Less air than this after the last kept word usually clips its decay or the breath. */
const MIN_AIR_AFTER = .06;
/** Less air than this before kept speech resumes usually clips the onset. */
const MIN_AIR_BEFORE = .04;
/**
 * An incoming edge with no air can be a cut placed on the word's first sound (voiceIn 0): the recording is quiet for
 * ONSET_QUIET just before the edge, within ONSET_SLACK of it, so nothing of the word was cut off.
 */
const ONSET_QUIET = .03, ONSET_SLACK = .02;
/** A room-tone step this large between two quiet edges is audible as a change of room. */
const ROOM_TONE_JUMP_DB = 6;
/** Room tone below this level (a gated or very quiet mic) is inaudible, so a step between two such floors is not reported. */
const AUDIBLE_ROOM_TONE_DB = -70;
/** A transcript word that spans an edge with at least this much measured quiet beside it is a stretched timing, not a clipped word. */
const STRETCHED_WORD_AIR = .1;
/** Strip resolution and reach either side of the join. */
const STRIP_STEP = .02, STRIP_REACH = .3;
const wordMargin = .03;

export interface JoinAudit {
  pictureEntrance?: PictureEntrance;
  join: number;
  at: number;
  trackId: string;
  /** A crossfade: the fades blend the handle ends measured as out/in, so their air is what the fade passes through. */
  overlap?: number;
  out: { mediaId: string; source: number; voice?: boolean; clipped?: string; lastWord?: string; lastWordEnd?: number; wordEndToJoin?: number; levelQuiet?: number; stretchedWord?: string };
  in: { mediaId: string; source: number; voice?: boolean; clipped?: string; firstWord?: string; levelQuiet?: number; stretchedWord?: string };
  /** dBFS (RMS) in 20 ms steps as heard: 0.3 s of the outgoing source, `|`, 0.3 s of the incoming source. */
  levels: string;
  /** Seconds of quiet after the last sound before the join, and before the next sound after it. */
  airAfter?: number;
  airBefore?: number;
  /** Incoming minus outgoing level over the 60 ms either side, dB. */
  jumpDb?: number;
  /** The incoming edge is on the first sound after a silence in its recording: the word plays whole from the cut. */
  voiceOnCut?: true;
  /** Seconds of the same recording taken out between the two sides. */
  removed?: number;
  verdict: string;
}

function bucketing(r: Reading, words?: readonly TranscriptWord[]) {
  const n = (r.rms ?? r.peaks).length;
  const step = (r.to - r.from) / Math.max(1, n);
  // A span that only touches a bucket boundary (within float error) does not voice it.
  const voiced = (s: number, e: number) => (r.speechActivity ?? []).some(v => v.start < e - 1e-6 && v.end > s + 1e-6);
  const quietBelow = quietRms(r.rms ?? [], step);
  const peakBelow = quietPeak(quietBelow);
  const low = (i: number) => i >= 0 && i < n && (r.rms?.[i] ?? 0) <= quietBelow && r.peaks[i]! <= peakBelow;
  // Measured as the join check places edges: a breath after a word is part of the quiet after it.
  const spoken = words?.filter(w => w.end > w.start && w.text.trim() && !isTag(w.text));
  const still = r.rms ? quietBuckets(r.rms, r.peaks, r.from, step, r.speechActivity ?? [], quietBelow, spoken) : undefined;
  return {
    step,
    level: (i: number) => (i >= 0 && i < n ? dbfs(r.rms?.[i] ?? r.peaks[i]!) : undefined),
    low,
    quiet: (i: number) => still ? !!still[i] : low(i) && !voiced(r.from + i * step, r.from + (i + 1) * step),
    index: (t: number) => Math.floor((t - r.from) / step + 1e-6),
    voiced,
  };
}

/** The window of a side that plays something nobody read. It has no levels, so nothing is said of that side. */
const UNREAD: Reading = { from: 0, to: STRIP_STEP, peaks: [] };

/** Audit one track's join from two measured windows, one around each source edge. */
export function auditJoin(join: number, at: number, side: TrackJoin, out: Reading = UNREAD, inn: Reading = UNREAD,
  words: { out?: TranscriptWord[]; in?: TranscriptWord[] } = {}): JoinAudit {
  const readOut = out !== UNREAD, readIn = inn !== UNREAD;
  const o = bucketing(out, words.out), n = bucketing(inn, words.in);
  const oEdge = o.index(side.out.source), nEdge = n.index(side.in.source);
  const reach = Math.round(STRIP_REACH / STRIP_STEP);
  // Resample both windows to the strip's 20 ms grid by nearest bucket.
  const sample = (b: ReturnType<typeof bucketing>, r: Reading, t: number) => b.level(Math.floor((t - r.from) / b.step + 1e-6));
  const before: string[] = [], after: string[] = [];
  for (let k = reach; k >= 1; k--) before.push(String(sample(o, out, side.out.source - k * STRIP_STEP + 1e-6) ?? "·"));
  for (let k = 0; k < reach; k++) after.push(String(sample(n, inn, side.in.source + k * STRIP_STEP + 1e-6) ?? "·"));
  let airAfter = 0;
  for (let i = oEdge - 1; o.quiet(i); i--) airAfter += o.step;
  let airBefore = 0;
  for (let i = nEdge; n.quiet(i); i++) airBefore += n.step;
  // What the recording holds just before the incoming edge, which the cut took out: silence there means the edge is
  // where the sound begins.
  let lead = nEdge - 1;
  while (lead >= 0 && !n.quiet(lead) && (nEdge - lead) * n.step <= ONSET_SLACK + 1e-6) lead--;
  let quietBeforeEdge = 0;
  for (let i = lead; n.quiet(i); i--) quietBeforeEdge += n.step;
  const voiceOnCut = airBefore < MIN_AIR_BEFORE && quietBeforeEdge >= ONSET_QUIET - 1e-6;
  let outQuiet = 0, inQuiet = 0;
  for (let i = oEdge - 1; o.low(i); i--) outQuiet += o.step;
  for (let i = nEdge; n.low(i); i++) inQuiet += n.step;
  const mean = (values: Array<number | undefined>) => {
    const v = values.filter((x): x is number => x !== undefined);
    return v.length ? v.reduce((a, b) => a + b, 0) / v.length : undefined;
  };
  const span = Math.max(1, Math.round(.06 / o.step));
  const outLevel = mean(Array.from({ length: span }, (_, k) => o.level(oEdge - 1 - k)));
  const inLevel = mean(Array.from({ length: Math.max(1, Math.round(.06 / n.step)) }, (_, k) => n.level(nEdge + k)));
  const jumpDb = outLevel !== undefined && inLevel !== undefined ? Math.round(inLevel - outLevel) : 0;
  const straddles = (list: TranscriptWord[] | undefined, t: number) =>
    list?.find(w => w.start + wordMargin < t && t < w.end - wordMargin);
  // The recording decides: a word spanning a measured pause at the edge is a stretched timing, not a clipped word.
  const spanOut = straddles(words.out, side.out.source), spanIn = straddles(words.in, side.in.source);
  const clippedOut = airAfter < STRETCHED_WORD_AIR ? spanOut : undefined, clippedIn = airBefore < STRETCHED_WORD_AIR && !voiceOnCut ? spanIn : undefined;
  const speed = side.outClip?.speed ?? 1;
  const center = side.outClip?.joinSource ?? side.out.source - (side.overlap ?? 0) / 2 * speed;
  const lastWord = words.out?.findLast(w => w.end > w.start && w.end <= center + 1e-6 && w.start >= (side.outClip?.sourceIn ?? 0)
    && w.text.trim() && !isTag(w.text));
  const wordEndToJoin = lastWord && !words.out?.some(w => w.start >= lastWord.end && w.start < center - 1e-6 && w.end > center + 1e-6)
    ? round((center - lastWord.end) / speed + (side.gap ?? 0)) : undefined;
  const firstWord = words.in?.find(w => w.start >= side.in.source - wordMargin);
  const voiceOut = o.voiced(side.out.source - .02, side.out.source), voiceIn = n.voiced(side.in.source, side.in.source + .02);
  const name = (w?: TranscriptWord) => (w ? "“" + w.text.trim() + "”" : "");
  const issues: string[] = [];
  if (clippedOut) issues.push(`cuts off ${name(clippedOut)}`);
  if (clippedIn) issues.push(`starts inside ${name(clippedIn)}`);
  if (readOut && !clippedOut && airAfter < 1e-6) issues.push(voiceOut ? "outgoing edge on speech" : "outgoing edge on sound");
  else if (readOut && !clippedOut && airAfter < MIN_AIR_AFTER) issues.push(`only ${airAfter.toFixed(2)} s after ${name(lastWord) || "the last sound"}`);
  if (voiceOnCut) { /* The word starts on the cut and plays whole. */ }
  else if (readIn && !clippedIn && airBefore < 1e-6) issues.push(voiceIn ? "incoming edge on speech" : "incoming edge on sound");
  else if (readIn && !clippedIn && airBefore < MIN_AIR_BEFORE) issues.push(`only ${airBefore.toFixed(2)} s before ${name(firstWord) || "the next sound"}`);
  // Room tone is only comparable when both 60 ms windows are quiet and at room level: a breath after a word is air, not room tone.
  if (airAfter >= .06 - 1e-6 && airBefore >= .06 - 1e-6 && outQuiet >= .06 - 1e-6 && inQuiet >= .06 - 1e-6 && Math.abs(jumpDb) >= ROOM_TONE_JUMP_DB &&
      Math.max(outLevel ?? -99, inLevel ?? -99) > AUDIBLE_ROOM_TONE_DB) issues.push(`room tone ${jumpDb > 0 ? "rises" : "drops"} ${Math.abs(jumpDb)} dB`);
  return {
    join, at: round(at), trackId: side.trackId, ...(side.overlap && { overlap: side.overlap }),
    out: { mediaId: side.out.mediaId, source: round(side.out.source), ...(readOut && { voice: voiceOut }), ...(clippedOut && { clipped: clippedOut.text.trim() }),
      ...(lastWord && { lastWord: lastWord.text.trim(), lastWordEnd: round(lastWord.end), wordEndToJoin }),
      ...(out.rms?.length && { levelQuiet: round(outQuiet, 2) }), ...(spanOut && !clippedOut && { stretchedWord: spanOut.text.trim() }) },
    in: { mediaId: side.in.mediaId, source: round(side.in.source), ...(readIn && { voice: voiceIn }), ...(clippedIn && { clipped: clippedIn.text.trim() }),
      ...(firstWord && { firstWord: firstWord.text.trim() }), ...(inn.rms?.length && { levelQuiet: round(inQuiet, 2) }), ...(spanIn && !clippedIn && { stretchedWord: spanIn.text.trim() }) },
    levels: readOut || readIn ? before.join(" ") + " | " + after.join(" ") : "",
    ...(readOut && { airAfter: round(airAfter, 2) }), ...(readIn && { airBefore: round(airBefore, 2) }), ...(readOut && readIn && { jumpDb }), ...(voiceOnCut && { voiceOnCut }),
    ...(side.out.mediaId === side.in.mediaId && side.in.source - side.out.source > .05 && { removed: round(side.in.source - side.out.source, 2) }),
    verdict: issues.length ? "check: " + issues.join("; ") : voiceOnCut ? "clean: the voice starts on the cut" : "clean",
  };
}

export function round(t: number, digits = 3) {
  const f = 10 ** digits;
  return Math.round(t * f) / f;
}

/**
 * The words a join takes out of one recording, as its line in timeline_transcript quotes them: up to eight, or the
 * first and last four of a longer run. Read beside the words either side, they show a cut that took a word the
 * sentence needs or kept the wrong take: one pass played "test it, ‖ is the best" and "coming in at a 42, ‖ par with",
 * and its own reads of the edit showed only the words either side (2026-11-16).
 */
export function joinTook(join: TimelineJoin, transcripts: ReadonlyMap<string, readonly TranscriptWord[]>) {
  const t = join.tracks[0]!;
  if (t.out.mediaId !== t.in.mediaId || t.in.source <= t.out.source + .01) return undefined;
  const gone = (transcripts.get(t.out.mediaId) ?? []).filter(w => {
    const middle = (w.start + w.end) / 2;
    return w.end > w.start && w.text.trim() && middle >= t.out.source && middle < t.in.source;
  }).map(w => w.text.trim());
  if (!gone.length) return "no words";
  return gone.length <= 8 ? `“${gone.join(" ")}”` : `“${gone.slice(0, 4).join(" ")} … ${gone.slice(-4).join(" ")}” (${gone.length} words)`;
}

