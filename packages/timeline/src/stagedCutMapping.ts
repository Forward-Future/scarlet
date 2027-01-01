import type { TimeRange } from "./schemaBase.js";
import type { MediaClip, Timeline, Track } from "./timelineSchema.js";
import { indexBySource, intervalCandidates } from "./intervals.js";
import { clipEnd, mergeRanges, sourceAt, sourceToTimeline, timelineDuration, timelineToSource } from "./time.js";
import { shiftClip, trimHead, trimTail } from "./ops.js";
import { stableStringify } from "./ids.js";
import { sameContent } from "./rebase.js";
import { bySound } from "./pictureSync.js";
import { levelLines } from "./volume.js";
import { plays } from "./audible.js";

export type StagedCutMapping =
  | { kind: "exact"; range: TimeRange }
  /** `missing` is what the passage lost, in the original timeline's seconds. */
  | { kind: "shortened"; range: TimeRange; missing: TimeRange[] }
  | { kind: "gone"; at: number }
  | { kind: "conflict"; reason: string; range?: TimeRange };

/** Whether a sound laid over a passage since has words in this stretch of its recording, as a narration does and music doesn't. */
export type SoundSpeaks = (mediaId: string, source: TimeRange) => boolean;

const EPS = 1e-6;
/** At this level or lower a clip isn't heard. The deepest dip under speech stops here (`duckUnderSpeech`). */
const SILENT_DB = -60;
const mediaClips = (track: Track) => track.clips.filter((c): c is MediaClip => c.kind === "media");
const within = (clips: MediaClip[], { start, end }: TimeRange) => clips.filter(c => c.timelineIn < end - EPS && clipEnd(c) > start + EPS);
const meet = (a: number, b: number) => Math.abs(a - b) <= EPS;

const bySource = (clips: MediaClip[]) => indexBySource(clips, c => c);

interface Fragment extends TimeRange {
  /** Offset from the original timeline to the current one, at a moment of the fragment: a speed that ramps in either version moves each second by its own amount. */
  shiftAt(at: number): number;
  ambiguous: boolean;
}

/** Place every surviving source interval on this track, including fragments on either side of a deletion. */
function survivingFragments(before: MediaClip[], after: MediaClip[]): Fragment[] {
  const sources = bySource(before), current = bySource(after);
  const fragments: Fragment[] = [];
  for (const old of before) {
    const candidates = current.get(old.mediaId)?.(old.sourceIn, old.sourceOut) ?? [];
    for (const clip of candidates) {
      const s = Math.max(old.sourceIn, clip.sourceIn), e = Math.min(old.sourceOut, clip.sourceOut);
      if (e <= s + EPS) continue;
      const from = (source: number) => sourceToTimeline(old, source);
      const shift = sourceToTimeline(clip, s) - from(s);
      const shiftAt = old.speedKeyframes?.length || clip.speedKeyframes?.length ? (at: number) => sourceToTimeline(clip, timelineToSource(old, at)) - at : () => shift;
      // A repeated source elsewhere matters only for the frames that actually repeat.
      const repeated = mergeRanges(sources.get(old.mediaId)!(s, e).filter(c => c !== old && c.sourceIn < e - EPS && c.sourceOut > s + EPS)
        .map(c => ({ start: Math.max(s, c.sourceIn), end: Math.min(e, c.sourceOut) })), EPS);
      let edge = s;
      for (const duplicate of repeated) {
        if (duplicate.start > edge + EPS) fragments.push({ start: from(edge), end: from(duplicate.start), shiftAt, ambiguous: old.speed !== clip.speed });
        fragments.push({ start: from(duplicate.start), end: from(duplicate.end), shiftAt, ambiguous: true });
        edge = duplicate.end;
      }
      if (e > edge + EPS) fragments.push({ start: from(edge), end: from(e), shiftAt, ambiguous: old.speed !== clip.speed });
    }
  }
  return fragments.sort((a, b) => a.start - b.start || a.end - b.end);
}

/**
 * Where a clip's own level leaves it silent between two moments, in seconds from the first. It is read from just outside
 * them: once an earlier cut has moved a passage, a key at its edge can sit a rounding error to either side of it.
 */
function silentIn(clip: MediaClip, start: number, end: number): TimeRange[] {
  const at = clip.timelineIn, level = 20 * Math.log10(clip.volume);
  const points = levelLines(clip.volumeKeyframes?.length ? clip.volumeKeyframes : [{ time: 0, db: 0, ease: "linear" }], start - at - 0.01, end - at + 0.01, 1e-3);
  return mergeRanges(points.slice(1).flatMap((point, i) => level + Math.max(points[i]!.db, point.db) <= SILENT_DB + EPS
    ? [{ start: points[i]!.time + at, end: point.time + at }] : []), EPS)
    .map(s => ({ start: Math.max(s.start, at, start) - start, end: Math.min(s.end, clipEnd(clip), end) - start })).filter(s => s.end > s.start + EPS);
}

// Compare the actual stack a ripple removes, including hidden tracks and disabled clips, except captions and what is laid over
// the recording. A clip split by an earlier ripple can have a new ID while still carrying exactly the same frames and properties.
function passageReader(timeline: Timeline) {
  const layers = timeline.tracks.map(track => ({ track, clipsIn: intervalCandidates(track.clips, c => c.timelineIn, clipEnd) }));
  return (start: number, end: number, over: ReadonlySet<string>) => {
    // Captions aren't compared: one that reaches into the passage is written again by a cut beside it.
    const tracks = layers.flatMap(({ track, clipsIn }) => {
      if (over.has(track.id) || track.kind === "caption") return [];
      const clips = clipsIn(start, end).filter(c => c.timelineIn < end - EPS && clipEnd(c) > start + EPS).map(c => {
        const { id, label, shot: _shot, ...shifted } = shiftClip(trimTail(trimHead(c, start), end), -start);
        // How a clip is framed, still or moving, isn't what it plays: a pass that punched in on footage a staged cut waits on left the
        // cut's footage where it was, and applying the editor's approval refused it as changed (2026-11-15). Nor is how loud it plays,
        // unless that silences it: while a call waited, evening out the levels was refused as taking its footage away (2026-12-14).
        const part = shifted.kind === "media" ? (({ transform: _t, keyframes: _k, sphericalCamera: _s, opacity: _o, effects: _e, mask: _m, volume: _v, volumeKeyframes: _l, ...rest }) => rest)(shifted) : shifted;
        if (part.kind !== "media" || c.kind !== "media") return part;
        // A split elsewhere can reset a distant fade. Only its active part belongs to the passage.
        for (const key of ["audioFadeIn", "videoFadeIn"] as const) if (start >= c.timelineIn + c[key] - EPS) part[key] = 0;
        for (const key of ["audioFadeOut", "videoFadeOut"] as const) if (end <= clipEnd(c) - c[key] + EPS) part[key] = 0;
        if (start > c.timelineIn + EPS) delete part.transitionIn;
        return { ...part, silent: silentIn(c, start, end), fadeStart: part.audioFadeIn || part.videoFadeIn ? c.timelineIn - start : undefined,
          fadeEnd: part.audioFadeOut || part.videoFadeOut ? clipEnd(c) - start : undefined };
      });
      return clips.length ? [{ id: track.id, kind: track.kind, hidden: track.hidden, muted: track.muted, clips }] : [];
    });
    // Source in/out and relative clip positions can differ by a few ulps after a ripple.
    return JSON.stringify(JSON.parse(stableStringify(tracks)),
      (_, value) => typeof value === "number" ? Math.round(value * 1e6) / 1e6 : value);
  };
}

/** Stretches where some picture shows, whatever it is. */
const shown = (timeline: Timeline) => mergeRanges(timeline.tracks.flatMap(t => t.kind !== "video" || t.hidden ? []
  : t.clips.filter(c => c.kind !== "media" || c.enabled).map(c => ({ start: c.timelineIn, end: clipEnd(c) }))), EPS);
const covers = (ranges: TimeRange[], range: TimeRange) => ranges.some(r => r.start <= range.start + EPS && r.end >= range.end - EPS);

/** Where its own levels leave a recording silent in a passage, in seconds from the passage's start. */
const mutedIn = (clips: MediaClip[], passage: TimeRange) => mergeRanges(within(clips, passage).flatMap(c => {
  const start = Math.max(passage.start, c.timelineIn), from = start - passage.start;
  return silentIn(c, start, Math.min(passage.end, clipEnd(c))).map(r => ({ start: from + r.start, end: from + r.end }));
}), 1e-3);
const sameStretches = (a: TimeRange[], b: TimeRange[]) =>
  a.length === b.length && a.every((r, i) => Math.abs(r.start - b[i]!.start) < 1e-3 && Math.abs(r.end - b[i]!.end) < 1e-3);

/** Each recording's sound as clips on a track of its own, whichever tracks play it. */
function soundsByRecording(timeline: Timeline): Map<string, MediaClip[]> {
  const sounds = new Map<string, MediaClip[]>();
  for (const track of timeline.tracks) for (const clip of mediaClips(track)) {
    if (!plays(track, clip)) continue;
    const key = `${clip.mediaId}${clip.reverse ? " reversed" : ""}`;
    sounds.set(key, [...(sounds.get(key) ?? []), clip]);
  }
  for (const clips of sounds.values()) clips.sort((a, b) => a.timelineIn - b.timelineIn);
  return sounds;
}

/**
 * Where a passage now plays, when everything heard in it still does: every second, once, at its own speed and in one
 * piece, with a picture over it if it had one. A cut that waits for the editor is about what is said there, and takes out
 * whatever shows over it. So splitting the screen, masking the presenter, hiding the raw screen, another camera angle,
 * a level and music under it all leave the cut standing. Listing the changes that count as framing, one at a time,
 * still refused 35 layouts in 11 runs over waiting cuts of a fifth of a second they had left in place (2026-12-12).
 * Something new said over it, such as a voice-over laid there since, isn't what the cut was weighed on: it would lose
 * its middle. `speaks` tells that from music. A mute laid over its words since, or taken off them, isn't either.
 */
function heardPlacer(from: Timeline, head: Timeline, speaks?: SoundSpeaks): (range: TimeRange) => TimeRange | undefined {
  const before = soundsByRecording(from), after = soundsByRecording(head);
  const pictures = shown(from), picturesNow = shown(head);
  const fragments = new Map<string, Fragment[]>();
  return range => {
    const inside = (at: TimeRange) => at.start < range.end - EPS && at.end > range.start + EPS;
    const here = (at: TimeRange) => ({ start: Math.max(range.start, at.start), end: Math.min(range.end, at.end) });
    const heard: TimeRange[] = [], own = new Set<string>();
    let shift: number | undefined;
    for (const [key, clips] of before) {
      const spans = clips.map(c => ({ start: c.timelineIn, end: clipEnd(c) })).filter(inside).map(here);
      if (!spans.length) continue;
      heard.push(...spans);
      own.add(clips[0]!.mediaId);
      if (!fragments.has(key)) fragments.set(key, survivingFragments(clips, after.get(key) ?? []));
      const now = fragments.get(key)!.filter(inside);
      // Measured at both ends of each piece: under a speed ramp, a passage moved as a whole at its start isn't at its end.
      if (now.some(p => p.ambiguous || [Math.max(range.start, p.start), Math.min(range.end, p.end)].some(at => Math.abs(p.shiftAt(at) - (shift ??= p.shiftAt(at))) > EPS))) return;
      const left = mergeRanges(now.map(here), EPS);
      if (!mergeRanges(spans, EPS).every(span => covers(left, span))) return;
    }
    if (shift === undefined || !covers(mergeRanges(heard, EPS), range)) return;
    const place = { start: Math.max(0, range.start + shift), end: range.end + shift }, moved = shift;
    if (covers(pictures, range) && !covers(picturesNow, place)) return;
    if ([...before].some(([key, clips]) => !sameStretches(mutedIn(clips, range), mutedIn(after.get(key) ?? [], place)))) return;
    const spokenOver = [...after].some(([key, clips]) => clips.some(clip => {
      const start = Math.max(place.start, clip.timelineIn), end = Math.min(place.end, clipEnd(clip));
      if (end <= start + EPS) return false;
      const middle = (start + end) / 2, was = before.get(key)?.some(c => c.timelineIn <= middle - moved + EPS && clipEnd(c) >= middle - moved - EPS && Math.abs(sourceAt(c, middle - moved) - sourceAt(clip, middle)) < 1e-3);
      const [a, b] = [sourceAt(clip, start), sourceAt(clip, end)];
      return !was && (own.has(clip.mediaId) || !!speaks?.(clip.mediaId, { start: Math.min(a, b), end: Math.max(a, b) }));
    }));
    return spokenOver ? undefined : place;
  };
}

/**
 * Which reading of a passage stands: as the versions were saved, or as they are heard (`bySound`). Heard, a passage is
 * in place when its sound is and its picture is the recording's own within a picture sync's reach, so that reading
 * stands when it finds the passage whole, or finds it at all where the saved one found a conflict.
 */
export function preferStagedCutMapping(saved: StagedCutMapping, heard: StagedCutMapping): StagedCutMapping {
  return heard.kind === "exact" || saved.kind === "conflict" && heard.kind !== "conflict" ? heard : saved;
}

/**
 * Share source and interval indexes when mapping several calls from one immutable proposal. A passage the saved
 * versions don't place whole is read again as it is heard: putting a recording's picture in time with its sound moves
 * every picture clip's source and hands sound to a dialogue track, and a pass that did it while nine cuts waited on the
 * editor was refused for taking their footage, left a to-do and shipped with the lips out of time (2026-11-28).
 *
 * Whoever applies a cut passes `speaks`: a narration laid over the passage since would lose its words with it, and nobody
 * has heard that. Without it a sound counts as a voice only when it is the passage's own recording again.
 */
export function makeStagedCutMapper(from: Timeline, head: Timeline, fps: number, speaks?: SoundSpeaks): (range: TimeRange) => StagedCutMapping {
  const saved = savedCutMapper(from, head, fps, speaks);
  let heard: ReturnType<typeof savedCutMapper> | undefined;
  let place: ReturnType<typeof heardPlacer> | undefined;
  return range => {
    const found = saved(range);
    if (found.kind === "exact" || !(range.end > range.start) || from.projectId !== head.projectId) return found;
    const whole = (place ??= heardPlacer(from, head, speaks))(range);
    if (whole) return { kind: "exact", range: whole };
    heard ??= savedCutMapper(bySound(from), bySound(head), fps, speaks);
    return preferStagedCutMapping(found, heard(range));
  };
}

function savedCutMapper(from: Timeline, head: Timeline, fps: number, speaks?: SoundSpeaks): (range: TimeRange) => StagedCutMapping {
  const duration = timelineDuration(head), originalDuration = timelineDuration(from);
  const unchanged = sameContent(from, head);
  const clocks = from.tracks.map(track => {
    const media = mediaClips(track);
    const coverage = mergeRanges(media.map(c => ({ start: c.timelineIn, end: clipEnd(c) })), EPS);
    let fragments: Fragment[] | undefined;
    return { coverage, fragments: () => {
      const current = head.tracks.find(t => t.id === track.id && t.kind === track.kind);
      return fragments ??= survivingFragments(media, current ? mediaClips(current) : []);
    } };
  });
  const originalMedia = from.tracks.flatMap(mediaClips);
  const current = bySource(head.tracks.flatMap(mediaClips));
  const originalPassage = passageReader(from), currentPassage = passageReader(head);
  // A picture laid over the recording frames it, as a punch-in does: a cut still takes out the same footage under the
  // screen or an inset. A framing save that laid the screen over a waiting call was refused as taking its footage, so the
  // screen was left off there and the camera flashed full frame for under a second once the call went in (2026-11-20).
  // The recording's picture is the lowest video track holding media there; over sound alone, every picture is laid over.
  const videoTracks = [...new Set([...from.tracks, ...head.tracks].filter(t => t.kind === "video").map(t => t.id))];
  // Music is laid over it as well, on any track the passage left empty: once it lay over a pass's waiting calls, each Keep sent
  // its call back for a recheck, and a later save that took a call's footage was let in (2026-12-14).
  const laidOver = (range: TimeRange, now: TimeRange): ReadonlySet<string> => {
    const bottom = from.tracks.findIndex(t => t.kind === "video" && within(mediaClips(t), range).length);
    const below = new Set(bottom < 0 ? [] : from.tracks.slice(0, bottom + 1).filter(t => t.kind === "video").map(t => t.id));
    const over = new Set(videoTracks.filter(id => !below.has(id)));
    const own = new Set(within(originalClipsIn(range.start, range.end), range).map(c => c.mediaId));
    const voice = (c: MediaClip) => {
      const [a, b] = [timelineToSource(c, now.start), timelineToSource(c, Math.min(clipEnd(c), now.end))];
      return own.has(c.mediaId) || !!speaks?.(c.mediaId, { start: Math.min(a, b), end: Math.max(a, b) });
    };
    for (const track of head.tracks) {
      if (track.kind !== "audio" || from.tracks.some(t => t.id === track.id && within(mediaClips(t), range).length)) continue;
      if (!within(mediaClips(track), now).some(voice)) over.add(track.id);
    }
    return over;
  };
  const originalClipsIn = intervalCandidates(originalMedia, c => c.timelineIn, clipEnd);
  return range => {
    const conflict = (reason: string, bounds?: TimeRange): StagedCutMapping =>
      ({ kind: "conflict", reason, ...(bounds && bounds.end > bounds.start + EPS && { range: bounds }) });
    if (from.projectId !== head.projectId || !(fps > 0 && Number.isFinite(range.start) && range.start >= 0 && range.end > range.start &&
        range.end <= originalDuration + EPS)) return conflict("The original passage is outside this timeline.");
    if (unchanged || from.tracks === head.tracks) return { kind: "exact", range: { ...range } };

    // One continuous recording track supplies the clock. Every layer on its surviving intervals must agree.
    const covering = clocks.filter(c => c.coverage.some(r => r.start <= range.start + EPS && r.end >= range.end - EPS));
    if (!covering.length) return conflict("This passage has no continuous recording to locate it by.");
    // If the picture was wholly replaced, for example, surviving sound still locates it for inspection.
    const clock = covering.find(c => c.fragments().some(p => p.start < range.end - EPS && p.end > range.start + EPS))
      ?? covering.find(c => c.fragments().length) ?? covering[0]!;
    const fragments = clock.fragments();
    const inside = fragments.filter(r => r.start < range.end - EPS && r.end > range.start + EPS)
      .map(r => ({ ...r, start: Math.max(range.start, r.start), end: Math.min(range.end, r.end) }));
    const first = inside[0], last = inside.at(-1);
    if (inside.some((p, i) => p.ambiguous || i > 0 && p.start < inside[i - 1]!.end - EPS))
      return conflict("The source occurs more than once or plays at a different speed.");

    function outside(at: number, left: boolean): number | undefined {
      let distance = Infinity, position: number | undefined;
      for (const part of fragments) {
        if (left ? part.start >= at - EPS : part.end <= at + EPS) continue;
        const edge = left ? Math.min(part.end, at) : Math.max(part.start, at);
        const gap = Math.abs(edge - at);
        if (gap < distance - EPS) {
          distance = gap;
          position = part.ambiguous ? undefined : edge + part.shiftAt(edge);
        } else if (meet(gap, distance)) position = undefined;
      }
      return distance === Infinity ? (left ? 0 : duration) : position;
    }
    const start = first && meet(first.start, range.start) ? first.start + first.shiftAt(first.start) : outside(range.start, true);
    const end = last && meet(last.end, range.end) ? last.end + last.shiftAt(last.end) : outside(range.end, false);
    if (start === undefined || end === undefined || end < start - EPS || !fragments.length && duration > EPS)
      return conflict("The passage has no unambiguous position on the current timeline.");

    const bounds = { start: Math.max(0, Math.min(start, duration)), end: Math.max(0, Math.min(end, duration)) };
    const missing: TimeRange[] = [], over = laidOver(range, bounds);
    let oldEdge = range.start, currentEdge = bounds.start;
    for (const part of inside) {
      if (part.start > oldEdge + EPS) missing.push({ start: oldEdge, end: part.start });
      const here = part.start + part.shiftAt(part.start), there = part.end + part.shiftAt(part.end);
      if (!meet(currentEdge, here) || originalPassage(part.start, part.end, over) !== currentPassage(here, there, over))
        return conflict("Footage was inserted, replaced or changed inside the passage.", bounds);
      currentEdge = there;
      oldEdge = part.end;
    }
    if (!meet(currentEdge, bounds.end)) return conflict("Different footage now occupies this passage.", bounds);
    if (oldEdge < range.end - EPS) missing.push({ start: oldEdge, end: range.end });
    if (!missing.length) return { kind: "exact", range: bounds };

    // The clock can disappear while another layer survives, or a source clip can move to a different
    // track. Neither is proof of removal. Check every original media layer, across every current track.
    for (const lost of missing) for (const clip of originalClipsIn(lost.start, lost.end)) {
      const a = Math.max(clip.timelineIn, lost.start), b = Math.min(clipEnd(clip), lost.end);
      if (a >= b - EPS) continue;
      const s = timelineToSource(clip, a), e = timelineToSource(clip, b);
      if (current.get(clip.mediaId)?.(s, e).some(c => c.sourceIn < e - EPS && c.sourceOut > s + EPS))
        return conflict("Part of the original recording is still present in a different place.", bounds);
    }
    return inside.length ? { kind: "shortened", range: bounds, missing } : { kind: "gone", at: bounds.start };
  };
}

/** Map a staged removal by its recorded source, accepting only unique, chronological surviving footage. */
export function mapStagedCut(from: Timeline, head: Timeline, range: TimeRange, fps: number): StagedCutMapping {
  return makeStagedCutMapper(from, head, fps)(range);
}
