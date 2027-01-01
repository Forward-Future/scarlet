import { editAdjustmentChain, editAdjustmentHistory, footageGuard, type EditAdjustmentHistory, type FootageGuard } from "./adjustEditHistory.js";
import type { Change } from "./changeSchema.js";
import type { MediaAsset } from "./mediaSchema.js";
import { applyOps, type TimelineOp } from "./ops.js";
import type { TimeRange } from "./schemaBase.js";
import { splitJoinOps } from "./splitJoin.js";
import { shiftSphericalCamera } from "./sphericalCamera.js";
import { clipDuration, clipEnd, sourceAt, sourceToTimeline, timelineDuration } from "./time.js";
import type { Clip, MediaClip, Timeline, Track, TransformKeyframe } from "./timelineSchema.js";

/** Everything about a media clip except its placement, source slice, and edge fades (matches `putBack.ts`). */
const clipLook = (clip: MediaClip) => JSON.stringify({
  ...clip, id: "", timelineIn: 0, sourceIn: 0, sourceOut: 0,
  audioFadeIn: 0, audioFadeOut: 0, videoFadeIn: 0, videoFadeOut: 0,
});

export type EditAdjustMode = "overlay" | "roll" | "dip" | "split";

/** Legal local edge-drag bounds for a non-cut edit on the working timeline. */
export interface EditAdjustBounds {
  mode: EditAdjustMode;
  minStart: number;
  maxStart: number;
  minEnd: number;
  maxEnd: number;
  /** Whether pulling both edges together to zero removes or reverts the edit cleanly. */
  canRemove: boolean;
  /** For split edits: which side of the picture join is free to drag. */
  splitSide?: "j" | "l";
}

export interface AdjustEditOptions {
  /** Classified edit kind (e.g. "text", "broll", "graphic", "overlay", "zoom", "reframe", "audio", "dip", "voice", "split"). */
  kind?: string;
  /** Clip IDs touched by the change that made this edit, used to disambiguate matching clips on the timeline. */
  clipIds?: readonly string[];
  /** What the edit's saves laid and changed (`editAdjustmentOptions`). With it, footage they only changed is rolled or left alone. */
  history?: EditAdjustmentHistory;
}

/** Prefer the clips this change added or updated, both when showing drag bounds and when saving the move. */
export function editAdjustmentClipIds(change: Pick<Change, "ops"> | null | undefined): string[] | undefined {
  const ids = new Set<string>();
  for (const op of change?.ops ?? []) {
    if (op.op === "addClip" && op.clip && typeof op.clip === "object" && "id" in op.clip && typeof op.clip.id === "string") {
      ids.add(op.clip.id);
    } else if (op.op === "updateClip" && typeof op.clipId === "string") {
      ids.add(op.clipId);
    }
  }
  return ids.size ? [...ids] : undefined;
}

/**
 * Everything `editAdjustBounds` and `adjustEdit` read about one edit, so the handles shown and the move saved agree.
 * `find` looks up the saves this one took the place of, and `read` the versions `editAdjustmentVersions` names.
 */
export function editAdjustmentOptions(edit: { changeId: string; spot: number; kind?: string },
  find: Parameters<typeof editAdjustmentHistory>[1], read?: (version: string) => Timeline | undefined): AdjustEditOptions {
  const ids = [...new Set(editAdjustmentChain(edit, find).flatMap(change => editAdjustmentClipIds(change) ?? []))];
  const history = editAdjustmentHistory(edit, find, read);
  return { kind: edit.kind, clipIds: ids.length ? ids : undefined, ...(history && { history }) };
}

export interface AdjustEditResult {
  timeline: Timeline;
  ops: TimelineOp[];
  range: TimeRange;
  removed?: true;
}

const MEET = 1e-3;
const EPS = 1e-6;
/** Edit kinds that must not be adjusted by direct range dragging (cuts have their own path; speed/insert/etc. need model intent). */
const DISALLOWED_KINDS = new Set(["cut", "restore", "insert", "speed", "transition", "marker"]);
const ROLL_KINDS = new Set(["zoom", "reframe", "audio", "voice", "overlay"]);

function clampFades(clip: MediaClip, newDur: number): Partial<MediaClip> {
  const patch: Partial<MediaClip> = {};
  const aSum = clip.audioFadeIn + clip.audioFadeOut;
  if (aSum > newDur && aSum > EPS) {
    const scale = Math.max(0, (newDur - EPS) / aSum);
    patch.audioFadeIn = Math.max(0, clip.audioFadeIn * scale);
    patch.audioFadeOut = Math.max(0, clip.audioFadeOut * scale);
  }
  const vSum = clip.videoFadeIn + clip.videoFadeOut;
  if (vSum > newDur && vSum > EPS) {
    const scale = Math.max(0, (newDur - EPS) / vSum);
    patch.videoFadeIn = Math.max(0, clip.videoFadeIn * scale);
    patch.videoFadeOut = Math.max(0, clip.videoFadeOut * scale);
  }
  return patch;
}

/**
 * Simple zoom/reframe ramps have keyframes only near the start and/or end (at most 4 keys total).
 * Arbitrary mid-clip tracking keyframes are refused so rolling never misaligns tracked motion.
 */
function canRollKeyframes(clip: MediaClip): boolean {
  if (clip.volumeKeyframes?.length) return false;
  const keys = clip.keyframes;
  if (!keys?.length) return true;
  if (keys.length > 4) return false;
  const dur = clipDuration(clip);
  const rampMax = Math.min(1.5, dur / 2 + 1e-3);
  return keys.every(k => k.time <= rampMax || k.time >= dur - rampMax);
}

function retimedRollKeyframes(keys: readonly TransformKeyframe[] | undefined, oldDur: number, newDur: number): TransformKeyframe[] | undefined {
  if (!keys?.length) return undefined;
  const mid = oldDur / 2, isOut = (k: TransformKeyframe) => k.time > mid;
  const times = keys.map(k => Math.max(0, Math.min(newDur, isOut(k) ? k.time + newDur - oldDur : k.time)));
  const inEnd = Math.max(0, ...times.filter((_, i) => !isOut(keys[i]!))), outStart = Math.min(newDur, ...times.filter((_, i) => isOut(keys[i]!)));
  // Where there isn't room for both ramps, they meet halfway instead of running through each other.
  const meet = inEnd > outStart ? (inEnd + outStart) / 2 : undefined;
  return keys.map((k, i) => ({
    ...k, time: meet === undefined ? times[i]! : isOut(k) ? Math.max(meet, times[i]!) : Math.min(meet, times[i]!),
  }));
}

interface SplitMatch {
  side: "j" | "l";
  joinAt: number;
  soundL: { track: Track; clip: MediaClip };
  soundR: { track: Track; clip: MediaClip };
  bounds: EditAdjustBounds;
}

function findSplitMatch(head: Timeline, range: TimeRange, fps: number, media?: readonly MediaAsset[]): SplitMatch | undefined {
  const near = 1.5 / fps;
  const assets = new Map((media ?? []).map(a => [a.id, a]));
  const totalDur = timelineDuration(head);
  for (const track of head.tracks) {
    if (track.kind !== "audio") continue;
    const sorted = [...track.clips].sort((a, b) => a.timelineIn - b.timelineIn);
    for (let i = 0; i < sorted.length; i++) {
      const clip = sorted[i]!;
      if (clip.kind !== "media" || !clip.splitEdit) continue;
      if (clip.splitEdit.leads && clip.splitEdit.leads > EPS) {
        const start = clip.timelineIn;
        const joinAt = start + clip.splitEdit.leads;
        if (Math.abs(start - range.start) <= near && Math.abs(joinAt - range.end) <= near) {
          const soundL = findMeetingAudio(head, start, "left", clip.id);
          if (!soundL) continue;
          const prevOnTrack = i > 0 ? clipEnd(sorted[i - 1]!) : 0;
          const prevNonMeet = soundL.track.id === track.id ? (i > 1 ? clipEnd(sorted[i - 2]!) : 0) : prevOnTrack;
          const lMinKeep = Math.max(1 / fps, soundL.clip.audioFadeIn + soundL.clip.audioFadeOut + 1 / fps);
          const minByL = soundL.clip.timelineIn + lMinKeep;
          const minBySource = clip.timelineIn - clip.sourceIn / clip.speed;
          const minStart = Math.max(0, prevNonMeet, minByL, minBySource, joinAt - 5);
          if (minStart > joinAt + EPS) continue;
          return {
            side: "j",
            joinAt,
            soundL,
            soundR: { track, clip },
            bounds: { mode: "split", minStart: Math.min(minStart, start), maxStart: joinAt, minEnd: joinAt, maxEnd: joinAt, canRemove: true, splitSide: "j" },
          };
        }
      }
      if (clip.splitEdit.trails && clip.splitEdit.trails > EPS) {
        const end = clipEnd(clip);
        const joinAt = end - clip.splitEdit.trails;
        if (Math.abs(joinAt - range.start) <= near && Math.abs(end - range.end) <= near) {
          const soundR = findMeetingAudio(head, end, "right", clip.id);
          if (!soundR) continue;
          const nextOnTrack = i + 1 < sorted.length ? sorted[i + 1]!.timelineIn : totalDur;
          const nextNonMeet = soundR.track.id === track.id ? (i + 2 < sorted.length ? sorted[i + 2]!.timelineIn : totalDur) : nextOnTrack;
          const rMinKeep = Math.max(1 / fps, soundR.clip.audioFadeIn + soundR.clip.audioFadeOut + 1 / fps);
          const maxByR = clipEnd(soundR.clip) - rMinKeep;
          const assetL = assets.get(clip.mediaId);
          const maxBySource = assetL?.duration !== undefined ? end + Math.max(0, (assetL.duration - clip.sourceOut) / clip.speed) : end;
          const maxEnd = Math.min(totalDur, nextNonMeet, maxByR, maxBySource, joinAt + 5);
          if (maxEnd < joinAt - EPS) continue;
          return {
            side: "l",
            joinAt,
            soundL: { track, clip },
            soundR,
            bounds: { mode: "split", minStart: joinAt, maxStart: joinAt, minEnd: joinAt, maxEnd: Math.max(maxEnd, end), canRemove: true, splitSide: "l" },
          };
        }
      }
    }
  }
  return undefined;
}

function findMeetingAudio(head: Timeline, at: number, side: "left" | "right", excludeId: string): { track: Track; clip: MediaClip } | undefined {
  for (const track of head.tracks) {
    if (track.kind !== "audio") continue;
    for (const clip of track.clips) {
      if (clip.kind !== "media" || clip.id === excludeId) continue;
      const edge = side === "left" ? clipEnd(clip) : clip.timelineIn;
      if (Math.abs(edge - at) <= MEET) return { track, clip };
    }
  }
  return undefined;
}

interface DipMatch {
  clip: MediaClip;
  sortedKeys: NonNullable<MediaClip["volumeKeyframes"]>;
  index: number;
  matchedOuter: boolean;
  bounds: EditAdjustBounds;
}

function findDipMatch(head: Timeline, range: TimeRange, fps: number, clipIds?: readonly string[]): DipMatch | undefined {
  const near = 1.5 / fps;
  const preferred = clipIds?.length ? new Set(clipIds) : undefined;
  const candidates: MediaClip[] = [];
  for (const track of head.tracks) {
    for (const clip of track.clips) {
      if (clip.kind !== "media" || !clip.volumeKeyframes || clip.volumeKeyframes.length < 4) continue;
      if (clip.timelineIn > range.end + near || clipEnd(clip) < range.start - near) continue;
      candidates.push(clip);
    }
  }
  candidates.sort((a, b) => Number(!!preferred?.has(b.id)) - Number(!!preferred?.has(a.id)));
  for (const clip of candidates) {
    const keys = [...clip.volumeKeyframes!].sort((a, b) => a.time - b.time);
    const cStart = clip.timelineIn, cEnd = clipEnd(clip);
    for (let i = 0; i <= keys.length - 4; i++) {
      const k0 = keys[i]!, k1 = keys[i + 1]!, k2 = keys[i + 2]!, k3 = keys[i + 3]!;
      if (Math.abs(k0.db) > 0.5 || k1.db > -3 || k2.db > -3 || Math.abs(k3.db) > 0.5) continue;
      const innerStart = cStart + k1.time, innerEnd = cStart + k2.time;
      const outerStart = cStart + k0.time, outerEnd = cStart + k3.time;
      const matchesInner = Math.abs(innerStart - range.start) <= near && Math.abs(innerEnd - range.end) <= near;
      const matchesOuter = !matchesInner && Math.abs(outerStart - range.start) <= near && Math.abs(outerEnd - range.end) <= near;
      if (!matchesInner && !matchesOuter) continue;
      const down = Math.max(0, k1.time - k0.time);
      const up = Math.max(0, k3.time - k2.time);
      const prevLimit = i > 0 ? cStart + keys[i - 1]!.time : cStart;
      const nextLimit = i + 4 < keys.length ? cStart + keys[i + 4]!.time : cEnd;
      const minStart = matchesInner ? Math.max(cStart, prevLimit + down) : Math.max(cStart, prevLimit);
      const maxEnd = matchesInner ? Math.min(cEnd, nextLimit - up) : Math.min(cEnd, nextLimit);
      return {
        clip,
        sortedKeys: keys,
        index: i,
        matchedOuter: matchesOuter,
        bounds: {
          mode: "dip",
          minStart: Math.min(minStart, range.start),
          maxStart: range.end,
          minEnd: range.start,
          maxEnd: Math.max(maxEnd, range.end),
          canRemove: true,
        },
      };
    }
  }
  return undefined;
}

interface OverlayMatch {
  items: { track: Track; clips: Clip[] }[];
  bounds: EditAdjustBounds;
}

/**
 * How far a laid-over clip's start can go earlier and its end later on the footage its recording has, in timeline
 * seconds. A clip played backward runs towards its recording's start, so its start has what comes after `sourceOut`
 * and its end what comes before `sourceIn`; a ramped clip's seconds are counted along its own speeds.
 */
function spareFootage(clip: MediaClip, duration: number | undefined): { earlier: number; later: number } {
  if (!clip.reverse && !clip.speedKeyframes?.length) {
    return { earlier: clip.sourceIn / clip.speed, later: duration !== undefined ? Math.max(0, (duration - clip.sourceOut) / clip.speed) : 0 };
  }
  const first = sourceToTimeline(clip, 0);
  const last = duration !== undefined ? sourceToTimeline(clip, duration) : undefined;
  const [before, after] = clip.reverse ? [last, first] : [first, last];
  return {
    earlier: before !== undefined ? Math.max(0, clip.timelineIn - before) : 0,
    later: after !== undefined ? Math.max(0, after - clipEnd(clip)) : 0,
  };
}

type Run = { track: Track; clips: Clip[] };

/**
 * The runs a drag may trim once it is known what the edit laid. Where it laid clips here, those move, with any other
 * laid-over clip it changed beside them. Where it only changed footage that was there, nothing is trimmed: the clips
 * that share the range are other tracks cut at the same points, or some other edit's.
 */
function guardedRuns(head: Timeline, range: TimeRange, near: number, runs: Run[], guard: FootageGuard, preferred?: ReadonlySet<string>): { runs: Run[]; preferred?: Set<string> } {
  const free = runs.filter(run => !run.clips.some(c => guard.keeps(run.track, c)));
  const own = (c: Clip) => !!preferred?.has(c.id) || guard.changed(c);
  const laid = free.filter(run => run.clips.some(c => guard.added(run.track, c)));
  if (laid.length) {
    const beside = free.filter(run => !laid.includes(run) && run.clips.some(c => preferred?.has(c.id)));
    const kept = free.filter(run => laid.includes(run) || beside.includes(run));
    return { runs: kept, ...(preferred && { preferred: new Set(preferred) }) };
  }
  const mine = free.filter(run => run.clips.some(own));
  if (mine.length) return { runs: free, preferred: new Set(mine.flatMap(run => run.clips.map(c => c.id))) };
  const onFootage = head.tracks.some(track => track.clips.some(c => own(c)
    && Math.min(range.end, clipEnd(c)) - Math.max(range.start, c.timelineIn) > near && guard.keeps(track, c)));
  return { runs: onFootage ? [] : free, ...(preferred && { preferred: new Set(preferred) }) };
}

function findOverlayMatch(head: Timeline, range: TimeRange, fps: number, media?: readonly MediaAsset[], opts?: AdjustEditOptions, guard?: FootageGuard): OverlayMatch | undefined {
  const near = 1.5 / fps;
  const baseVideo = head.tracks.find(t => t.kind === "video")?.id;
  let preferred = opts?.clipIds?.length ? new Set(opts.clipIds) : undefined;
  // A zoom or reframe is the look of a picture on screen: never a hidden camera angle, a sound or a caption that only
  // shares its range, as every track cut at the same points does.
  const pictureOnly = opts?.kind === "zoom" || opts?.kind === "reframe";
  let allMatches: Run[] = [];
  for (const track of head.tracks) {
    if (track.id === baseVideo) continue;
    if (pictureOnly && (track.kind !== "video" || track.hidden)) continue;
    const sorted = [...track.clips].sort((a, b) => a.timelineIn - b.timelineIn);
    for (let startIdx = 0; startIdx < sorted.length; startIdx++) {
      const first = sorted[startIdx]!;
      if (first.kind === "media" && first.splitEdit) continue;
      if (Math.abs(first.timelineIn - range.start) > near) continue;
      const run: Clip[] = [];
      let matched = false;
      for (let i = startIdx; i < sorted.length; i++) {
        const c = sorted[i]!;
        if (c.kind === "media" && c.splitEdit) break;
        if (run.length > 0 && Math.abs(c.timelineIn - clipEnd(run.at(-1)!)) > near) break;
        run.push(c);
        const end = clipEnd(c);
        if (Math.abs(end - range.end) <= near) {
          matched = true;
          break;
        }
        if (end > range.end + near) break;
      }
      if (matched && run.length) {
        allMatches.push({ track, clips: run });
        break;
      }
    }
  }
  if (guard && allMatches.length) ({ runs: allMatches, preferred } = guardedRuns(head, range, near, allMatches, guard, preferred));
  if (!allMatches.length) return undefined;
  let items = preferred ? allMatches.filter(m => m.clips.some(c => preferred.has(c.id))) : [];
  if (!items.length) {
    if (opts?.kind === "text") items = allMatches.filter(m => m.track.kind === "caption" || m.clips.every(c => c.kind === "caption"));
    else if (opts?.kind === "audio" || opts?.kind === "voice") items = allMatches.filter(m => m.track.kind === "audio");
    else if (opts?.kind === "broll" || opts?.kind === "graphic" || opts?.kind === "overlay") {
      const visuals = allMatches.filter(m => m.track.kind === "video");
      const visualMedia = new Set(visuals.flatMap(v => v.clips.flatMap(c => c.kind === "media" ? [c.mediaId] : [])));
      const pairedAudio = allMatches.filter(m => m.track.kind === "audio" && m.clips.some(c => c.kind === "media" && visualMedia.has(c.mediaId)));
      items = [...visuals, ...pairedAudio];
    }
    if (!items.length) {
      // The change's clips are known, none of them is here and nothing here is the edit's kind of clip: what shares the
      // range is some other clip, not this edit.
      if (preferred) return undefined;
      items = allMatches;
    }
  }

  const assets = new Map((media ?? []).map(a => [a.id, a]));
  const totalDur = Math.max(timelineDuration(head), range.end);
  const minClip = 1 / fps;
  let minStart = 0;
  let maxStart = range.end;
  let minEnd = range.start;
  let maxEnd = totalDur;
  const allSingle = items.every(item => item.clips.length === 1);

  for (const { track, clips } of items) {
    const first = clips[0]!;
    const last = clips.at(-1)!;
    const sorted = [...track.clips].sort((a, b) => a.timelineIn - b.timelineIn);
    const firstIdx = sorted.findIndex(c => c.id === first.id);
    const lastIdx = sorted.findIndex(c => c.id === last.id);
    const prevEnd = firstIdx > 0 ? clipEnd(sorted[firstIdx - 1]!) : 0;
    const nextStart = lastIdx >= 0 && lastIdx + 1 < sorted.length ? sorted[lastIdx + 1]!.timelineIn : totalDur;
    if (first.kind === "caption" || first.kind === "color") {
      minStart = Math.max(minStart, prevEnd);
    } else {
      const asset = assets.get(first.mediaId);
      if (asset?.kind === "image" || first.freezeFrame) {
        minStart = Math.max(minStart, prevEnd);
      } else {
        const { earlier } = spareFootage(first, asset?.duration);
        minStart = Math.max(minStart, prevEnd, first.timelineIn - earlier);
      }
    }
    if (last.kind === "caption" || last.kind === "color") {
      maxEnd = Math.min(maxEnd, nextStart);
    } else {
      const asset = assets.get(last.mediaId);
      if (asset?.kind === "image" || last.freezeFrame) {
        maxEnd = Math.min(maxEnd, nextStart);
      } else {
        const { later } = spareFootage(last, asset?.duration);
        maxEnd = Math.min(maxEnd, nextStart, clipEnd(last) + later);
      }
    }
    if (clips.length > 1) {
      maxStart = Math.min(maxStart, Math.max(range.start, clipEnd(first) - minClip));
      minEnd = Math.max(minEnd, Math.min(range.end, last.timelineIn + minClip));
    }
  }

  const bounds: EditAdjustBounds = {
    mode: "overlay",
    minStart: Math.min(minStart, range.start),
    maxStart: Math.max(maxStart, range.start),
    minEnd: Math.min(minEnd, range.end),
    maxEnd: Math.max(maxEnd, range.end),
    canRemove: allSingle,
  };
  return { items, bounds };
}

interface RollMatch {
  track: Track;
  mid: MediaClip[];
  prev?: MediaClip;
  next?: MediaClip;
  canRollLeft: boolean;
  canRollRight: boolean;
  bounds: EditAdjustBounds;
}

function findRollMatch(head: Timeline, range: TimeRange, fps: number, opts?: AdjustEditOptions, guard?: FootageGuard): RollMatch | undefined {
  const near = 1.5 / fps;
  const baseVideo = head.tracks.find(t => t.kind === "video")?.id;
  const usual = !opts?.kind || ROLL_KINDS.has(opts.kind);
  const rolls = (t: Track) => usual && (t.id === baseVideo || ((opts?.kind === "audio" || opts?.kind === "voice") && t.kind === "audio"));
  // Footage on another track that the edit only changed, such as a synced inset, rolls as the main picture does. A
  // look on an inset is often listed as B-roll.
  const changedFootage = (t: Track, c: Clip) => !!guard && guard.changed(c) && guard.keeps(t, c);
  const kept = (t: Track) => !!guard && !t.hidden && (usual || opts?.kind === "broll" || opts?.kind === "other")
    && t.clips.some(c => Math.min(range.end, clipEnd(c)) - Math.max(range.start, c.timelineIn) > near && changedFootage(t, c));
  const candidateTracks = head.tracks.filter(t => rolls(t) || kept(t));
  const preferred = opts?.clipIds?.length ? new Set(opts.clipIds) : undefined;

  for (const track of candidateTracks) {
    const sorted = [...track.clips].sort((a, b) => a.timelineIn - b.timelineIn);
    const startIdx = sorted.findIndex(c => c.kind === "media" && Math.abs(c.timelineIn - range.start) <= near);
    if (startIdx < 0) continue;
    const mid: MediaClip[] = [];
    let endIdx = -1;
    for (let i = startIdx; i < sorted.length; i++) {
      const c = sorted[i]!;
      if (c.kind !== "media") break;
      if (mid.length > 0 && Math.abs(c.timelineIn - clipEnd(mid.at(-1)!)) > MEET) break;
      mid.push(c);
      if (Math.abs(clipEnd(c) - range.end) <= near) {
        endIdx = i;
        break;
      }
      if (clipEnd(c) > range.end + near) break;
    }
    if (endIdx < 0 || !mid.length) continue;
    if (preferred && !mid.some(c => preferred.has(c.id))) continue;
    if (!rolls(track) && !mid.some(c => changedFootage(track, c))) continue;
    const first = mid[0]!;
    const last = mid.at(-1)!;
    if (!canRollKeyframes(first) || !canRollKeyframes(last)) continue;
    // A roll moves source edges at the clip's base speed: footage on a ramp, reversed or frozen would slide under the edit
    // and leave a hole and an overlap. Such an edge isn't dragged on the spot.
    const steady = (c: Clip | undefined) => !c || c.kind !== "media" || (!c.speedKeyframes?.length && !c.reverse && !c.freezeFrame);
    if (!mid.every(steady) || !steady(sorted[startIdx - 1]) || !steady(sorted[endIdx + 1])) continue;

    const prevRaw = startIdx > 0 ? sorted[startIdx - 1] : undefined;
    const nextRaw = endIdx + 1 < sorted.length ? sorted[endIdx + 1] : undefined;
    const prev = prevRaw?.kind === "media" && prevRaw.mediaId === first.mediaId && prevRaw.speed === first.speed
      && Math.abs(clipEnd(prevRaw) - first.timelineIn) <= MEET
      && Math.abs(prevRaw.sourceOut - first.sourceIn) <= 0.5 / fps * first.speed
      && !first.transitionIn
      && clipLook(prevRaw) !== clipLook(first)
      ? prevRaw : undefined;
    const next = nextRaw?.kind === "media" && nextRaw.mediaId === last.mediaId && nextRaw.speed === last.speed
      && Math.abs(clipEnd(last) - nextRaw.timelineIn) <= MEET
      && Math.abs(last.sourceOut - nextRaw.sourceIn) <= 0.5 / fps * last.speed
      && !nextRaw.transitionIn
      && clipLook(last) !== clipLook(nextRaw)
      ? nextRaw : undefined;

    if (!prev && !next) continue;
    const minKeep = (c: MediaClip) => Math.max(1 / fps, c.audioFadeIn + c.audioFadeOut + 1 / fps, c.videoFadeIn + c.videoFadeOut + 1 / fps);
    const minStart = prev ? Math.min(range.start, prev.timelineIn + minKeep(prev)) : range.start;
    const maxStart = prev ? (mid.length === 1 ? range.end : Math.max(range.start, clipEnd(first) - 1 / fps)) : range.start;
    const maxEnd = next ? Math.max(range.end, clipEnd(next) - minKeep(next)) : range.end;
    const minEnd = next ? (mid.length === 1 ? range.start : Math.min(range.end, last.timelineIn + 1 / fps)) : range.end;
    return {
      track,
      mid,
      prev,
      next,
      canRollLeft: !!prev,
      canRollRight: !!next,
      bounds: {
        mode: "roll",
        minStart,
        maxStart,
        minEnd,
        maxEnd,
        canRemove: mid.length === 1 && (!!prev || !!next),
      },
    };
  }
  return undefined;
}

function hasAnyMovement(bounds: EditAdjustBounds, range: TimeRange, fps: number): boolean {
  const half = 0.5 / fps;
  return bounds.minStart < range.start - half || bounds.maxStart > range.start + half
    || bounds.minEnd < range.end - half || bounds.maxEnd > range.end + half;
}

function resolveEditTarget(head: Timeline, range: TimeRange, fps: number, media?: readonly MediaAsset[], opts?: AdjustEditOptions) {
  if (!(range.end > range.start + 0.5 / fps)) return undefined;
  if (opts?.kind && DISALLOWED_KINDS.has(opts.kind)) return undefined;
  const guard = opts?.history && opts.kind !== "split" ? footageGuard(head, opts.history, fps, media, opts.kind) : undefined;
  if (opts?.kind === "split") {
    const split = findSplitMatch(head, range, fps, media);
    return split && hasAnyMovement(split.bounds, range, fps) ? { kind: "split" as const, match: split } : undefined;
  }
  if (opts?.kind === "dip") {
    const dip = findDipMatch(head, range, fps, opts.clipIds);
    if (dip) return hasAnyMovement(dip.bounds, range, fps) ? { kind: "dip" as const, match: dip } : undefined;
    // Music laid in already ducked under speech is listed as a dip too, and its own edges move. An edit named by the speech it
    // is for has that speech's edges: where anything that goes quiet there has others, they aren't this edit's to move.
    const near = 1.5 / fps;
    const quiet = head.tracks.flatMap(t => t.kind === "audio" ? t.clips : []).filter(c => c.kind === "media" && c.volumeKeyframes?.some(k => k.db <= -3)
      && c.timelineIn < range.end - near && clipEnd(c) > range.start + near && (!opts.clipIds?.length || opts.clipIds.includes(c.id)));
    const bed = quiet.length ? findOverlayMatch(head, range, fps, media, { ...opts, clipIds: quiet.map(c => c.id) }, guard) : undefined;
    return bed && quiet.every(c => bed.items.some(item => item.clips.includes(c))) && hasAnyMovement(bed.bounds, range, fps)
      ? { kind: "overlay" as const, match: bed } : undefined;
  }
  // A voice or audio edit split out of continuous sound on an audio track rolls into its neighbours, as on the main
  // video; an overlay match there would always win (a lone clip can always move) and leave a gap instead.
  if (opts?.kind === "audio" || opts?.kind === "voice") {
    const audioRoll = findRollMatch(head, range, fps, opts, guard);
    if (audioRoll?.track.kind === "audio" && hasAnyMovement(audioRoll.bounds, range, fps)) return { kind: "roll" as const, match: audioRoll };
  }
  const overlay = findOverlayMatch(head, range, fps, media, opts, guard);
  if (overlay && hasAnyMovement(overlay.bounds, range, fps)) return { kind: "overlay" as const, match: overlay };
  const roll = findRollMatch(head, range, fps, opts, guard);
  if (roll && hasAnyMovement(roll.bounds, range, fps)) return { kind: "roll" as const, match: roll };
  if (!opts?.kind) {
    const dip = findDipMatch(head, range, fps, opts?.clipIds);
    if (dip && hasAnyMovement(dip.bounds, range, fps)) return { kind: "dip" as const, match: dip };
    const split = findSplitMatch(head, range, fps, media);
    if (split && hasAnyMovement(split.bounds, range, fps)) return { kind: "split" as const, match: split };
  }
  return undefined;
}

/**
 * Legal local edge-drag bounds for any applied non-cut edit that can be adjusted directly by the engine with no model
 * thinking again: captions, B-roll, graphics, overlays, added audio clips, split-clip zooms/reframes/voice edits,
 * music dips, and J/L split edits. Returns `undefined` when the edit cannot be adjusted safely without Scarlet.
 */
export function editAdjustBounds(head: Timeline, range: TimeRange, fps: number, media?: readonly MediaAsset[], opts?: AdjustEditOptions): EditAdjustBounds | undefined {
  return resolveEditTarget(head, range, fps, media, opts)?.match.bounds;
}

/**
 * Adjust a non-cut edit's start and/or end edges directly on the timeline with no model round-trip.
 * Returns the updated validated timeline, the exact `TimelineOp[]` that produced it, and the resulting range
 * (or `removed: true` when both edges were pulled together to zero).
 */
export function adjustEdit(head: Timeline, range: TimeRange, nextRange: TimeRange, fps: number, media?: readonly MediaAsset[], opts?: AdjustEditOptions): AdjustEditResult | undefined {
  const target = resolveEditTarget(head, range, fps, media, opts);
  if (!target) return undefined;
  const { bounds } = target.match;
  const eps = 1e-3;
  const nextStart = Math.max(bounds.minStart, Math.min(bounds.maxStart, nextRange.start));
  const nextEnd = Math.max(bounds.minEnd, Math.min(bounds.maxEnd, nextRange.end));
  if (nextRange.start < bounds.minStart - eps || nextRange.start > bounds.maxStart + eps) return undefined;
  if (nextRange.end < bounds.minEnd - eps || nextRange.end > bounds.maxEnd + eps) return undefined;
  if (nextEnd < nextStart - eps) return undefined;

  const deltaStart = nextStart - range.start;
  const deltaEnd = nextEnd - range.end;
  const half = 0.5 / fps;
  if (Math.abs(deltaStart) < half && Math.abs(deltaEnd) < half) return undefined;
  const pullsToZero = nextEnd - nextStart <= half;
  const assets = new Map((media ?? []).map(a => [a.id, a]));

  if (target.kind === "split") {
    const { side, joinAt } = target.match;
    const shift = pullsToZero ? 0 : side === "j" ? -(joinAt - nextStart) : nextEnd - joinAt;
    try {
      const { ops } = splitJoinOps(head, media ?? [], fps, [{ at: joinAt, shift }]);
      const timeline = applyOps(head, ops);
      return { timeline, ops, range: { start: Math.min(joinAt, joinAt + shift), end: Math.max(joinAt, joinAt + shift) }, ...(pullsToZero && { removed: true }) };
    } catch {
      return undefined;
    }
  }

  if (target.kind === "dip") {
    const { clip, sortedKeys, index, matchedOuter } = target.match;
    if (pullsToZero) {
      const nextKeys = [...sortedKeys.slice(0, index), ...sortedKeys.slice(index + 4)];
      const ops: TimelineOp[] = [{ op: "updateClip", clipId: clip.id, patch: { volumeKeyframes: nextKeys.length ? nextKeys : [] } }];
      const timeline = applyOps(head, ops);
      return { timeline, ops, range: { start: nextStart, end: nextStart }, removed: true };
    }
    const cDur = clipDuration(clip);
    const loRel = index > 0 ? sortedKeys[index - 1]!.time : 0;
    const hiRel = index + 4 < sortedKeys.length ? sortedKeys[index + 4]!.time : cDur;
    const clampRel = (t: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, t));
    const k0 = sortedKeys[index]!, k1 = sortedKeys[index + 1]!, k2 = sortedKeys[index + 2]!, k3 = sortedKeys[index + 3]!;
    const down = Math.max(0, k1.time - k0.time);
    const up = Math.max(0, k3.time - k2.time);
    let t0: number, t1: number, t2: number, t3: number;
    if (matchedOuter) {
      t0 = clampRel(k0.time + deltaStart, loRel, hiRel);
      t3 = clampRel(k3.time + deltaEnd, t0, hiRel);
      t1 = clampRel(t0 + down, t0, t3);
      t2 = clampRel(t3 - up, t0, t3);
      if (t1 > t2) { const mid = (t1 + t2) / 2; t1 = mid; t2 = mid; }
    } else {
      t1 = clampRel(k1.time + deltaStart, loRel, hiRel);
      t2 = clampRel(k2.time + deltaEnd, t1, hiRel);
      t0 = clampRel(t1 - down, loRel, t1);
      t3 = clampRel(t2 + up, t2, hiRel);
    }
    const nextKeys = sortedKeys.map((k, i) => {
      if (i === index) return { ...k, time: t0 };
      if (i === index + 1) return { ...k, time: t1 };
      if (i === index + 2) return { ...k, time: t2 };
      if (i === index + 3) return { ...k, time: t3 };
      return { ...k };
    });
    const ops: TimelineOp[] = [{ op: "updateClip", clipId: clip.id, patch: { volumeKeyframes: nextKeys } }];
    const timeline = applyOps(head, ops);
    return { timeline, ops, range: { start: nextStart, end: nextEnd } };
  }

  if (target.kind === "overlay") {
    const { items } = target.match;
    if (pullsToZero) {
      if (!bounds.canRemove) return undefined;
      const ops: TimelineOp[] = items.flatMap(({ clips }) => clips.map(clip => ({ op: "removeClip" as const, clipId: clip.id })));
      const timeline = applyOps(head, ops);
      return { timeline, ops, range: { start: nextStart, end: nextStart }, removed: true };
    }
    const ops: TimelineOp[] = [];
    const updateOverlayClip = (clip: Clip, clipStart: number, clipOut: number): TimelineOp | undefined => {
      const newDur = clipOut - clipStart;
      if (newDur <= EPS) return undefined;
      if (clip.kind === "caption" || clip.kind === "color") {
        return { op: "updateClip", clipId: clip.id, patch: { timelineIn: clipStart, timelineOut: clipOut } };
      }
      const asset = assets.get(clip.mediaId);
      // A freeze frame holds the frame at `sourceIn` for any length, as a still does.
      const isImage = asset?.kind === "image" || !!clip.freezeFrame;
      const clipDeltaStart = clipStart - clip.timelineIn;
      const clipDeltaEnd = clipOut - clipEnd(clip);
      // A clip played backward or at changing speeds has its new edges read on its own clock, as `trimHead` and
      // `trimTail` read them: counted forwards at one speed, the footage would slide or end at another time than asked.
      const mapped = !isImage && (clip.reverse || clip.speedKeyframes?.length) ? [sourceAt(clip, clipStart), sourceAt(clip, clipOut)] : undefined;
      const nextSourceIn = isImage ? clip.sourceIn : Math.max(0, mapped ? Math.min(...mapped) : clip.sourceIn + clipDeltaStart * clip.speed);
      const nextSourceOut = isImage ? clip.sourceIn + newDur * clip.speed : mapped ? Math.max(...mapped) : clip.sourceOut + clipDeltaEnd * clip.speed;
      if (nextSourceOut <= nextSourceIn + EPS) return undefined;
      // A still has no moment of its own for a slide or a zoom to stay on: one at its start or end keeps to that edge.
      // One that a cut divided has keys outside this piece, and they stay where they play.
      const whole = !clip.keyframes?.some(k => k.time < -EPS || k.time > clipDuration(clip) + EPS);
      const ramps = isImage && whole && canRollKeyframes(clip) ? retimedRollKeyframes(clip.keyframes, clipDuration(clip), newDur) : undefined;
      const patch: Record<string, unknown> = {
        timelineIn: clipStart,
        sourceIn: nextSourceIn,
        sourceOut: nextSourceOut,
        ...clampFades(clip, newDur),
        ...(ramps ? { keyframes: ramps } : clip.keyframes?.length && Math.abs(clipDeltaStart) > EPS && {
          keyframes: clip.keyframes.map(k => ({ ...k, time: k.time - clipDeltaStart })),
        }),
        ...(clip.sphericalCamera?.keyframes?.length && Math.abs(clipDeltaStart) > EPS && {
          sphericalCamera: shiftSphericalCamera(clip.sphericalCamera, -clipDeltaStart),
        }),
        ...(clip.volumeKeyframes?.length && Math.abs(clipDeltaStart) > EPS && {
          volumeKeyframes: clip.volumeKeyframes.map(k => ({ ...k, time: k.time - clipDeltaStart })),
        }),
        ...(clip.speedKeyframes?.length && Math.abs(clipDeltaStart) > EPS && {
          speedKeyframes: clip.speedKeyframes.map(k => ({ ...k, time: k.time - clipDeltaStart })),
        }),
      };
      return { op: "updateClip", clipId: clip.id, patch };
    };
    for (const { clips } of items) {
      if (clips.length === 1) {
        const op = updateOverlayClip(clips[0]!, nextStart, nextEnd);
        if (!op) return undefined;
        ops.push(op);
      } else {
        const first = clips[0]!;
        const last = clips.at(-1)!;
        if (Math.abs(deltaStart) >= half) {
          const op = updateOverlayClip(first, nextStart, clipEnd(first));
          if (!op) return undefined;
          ops.push(op);
        }
        if (Math.abs(deltaEnd) >= half) {
          const op = updateOverlayClip(last, last.timelineIn, nextEnd);
          if (!op) return undefined;
          ops.push(op);
        }
      }
    }
    if (!ops.length) return undefined;
    const timeline = applyOps(head, ops);
    return { timeline, ops, range: { start: nextStart, end: nextEnd } };
  }

  // Mode: "roll" (adjacent continuous clips of the same recording on the main track or audio track).
  const { mid, prev, next } = target.match;
  const ops: TimelineOp[] = [];
  if (pullsToZero && mid.length === 1) {
    const only = mid[0]!;
    const canMergePrevNext = !!prev && !!next && clipLook(prev) === clipLook(next)
      && !prev.keyframes?.length && !prev.volumeKeyframes?.length
      && !next.keyframes?.length && !next.volumeKeyframes?.length && !next.sphericalCamera?.keyframes?.length;
    if (canMergePrevNext) {
      ops.push(
        { op: "removeClip", clipId: only.id },
        { op: "removeClip", clipId: next.id },
        { op: "updateClip", clipId: prev.id, patch: { sourceOut: next.sourceOut, audioFadeOut: next.audioFadeOut, videoFadeOut: next.videoFadeOut } },
      );
    } else if (prev) {
      ops.push(
        { op: "removeClip", clipId: only.id },
        // The fade at the end of the removed piece is the shot's own, so it stays with the footage.
        { op: "updateClip", clipId: prev.id, patch: { sourceOut: only.sourceOut, audioFadeOut: only.audioFadeOut, videoFadeOut: only.videoFadeOut } },
      );
    } else if (next) {
      const shiftNext = next.timelineIn - only.timelineIn;
      ops.push(
        { op: "removeClip", clipId: only.id },
        {
          op: "updateClip",
          clipId: next.id,
          patch: {
            timelineIn: only.timelineIn,
            sourceIn: only.sourceIn,
            audioFadeIn: only.audioFadeIn,
            videoFadeIn: only.videoFadeIn,
            ...(only.transitionIn && { transitionIn: only.transitionIn }),
            ...(next.keyframes?.length && { keyframes: next.keyframes.map(k => ({ ...k, time: k.time + shiftNext })) }),
            ...(next.volumeKeyframes?.length && { volumeKeyframes: next.volumeKeyframes.map(k => ({ ...k, time: k.time + shiftNext })) }),
          },
        },
      );
    } else {
      return undefined;
    }
    const timeline = applyOps(head, ops);
    return { timeline, ops, range: { start: nextStart, end: nextStart }, removed: true };
  }

  const first = mid[0]!;
  const last = mid.at(-1)!;
  const moveStart = Math.abs(deltaStart) >= half && !!prev;
  const moveEnd = Math.abs(deltaEnd) >= half && !!next;
  if (moveStart && prev) {
    // Anchor source-edge deltas to each matched clip's actual edge rather than `range`, which may sit up to `near` away.
    const prevDelta = nextStart - clipEnd(prev);
    const firstDelta = nextStart - first.timelineIn;
    const nextPrevOut = prev.sourceOut + prevDelta * prev.speed;
    const nextFirstIn = first.sourceIn + firstDelta * first.speed;
    if (nextPrevOut <= prev.sourceIn + EPS || nextFirstIn < -EPS) return undefined;
    const firstEnd = mid.length === 1 && moveEnd ? nextEnd : clipEnd(first);
    const nextFirstDur = firstEnd - nextStart;
    if (nextFirstDur < 1 / fps - EPS) return undefined;
    ops.push({ op: "updateClip", clipId: prev.id, patch: { sourceOut: nextPrevOut } });
    if (mid.length > 1 || !moveEnd) {
      const kf = retimedRollKeyframes(first.keyframes, clipDuration(first), nextFirstDur);
      ops.push({
        op: "updateClip",
        clipId: first.id,
        patch: {
          timelineIn: nextStart,
          sourceIn: Math.max(0, nextFirstIn),
          ...clampFades(first, nextFirstDur),
          ...(kf && { keyframes: kf }),
        },
      });
    }
  }
  if (moveEnd && next) {
    const lastDelta = nextEnd - clipEnd(last);
    const nextDelta = nextEnd - next.timelineIn;
    const nextLastOut = last.sourceOut + lastDelta * last.speed;
    const nextAfterIn = next.sourceIn + nextDelta * next.speed;
    if (nextAfterIn >= next.sourceOut - EPS || nextAfterIn < -EPS) return undefined;
    const lastStart = mid.length === 1 && moveStart ? nextStart : last.timelineIn;
    const nextLastDur = nextEnd - lastStart;
    if (nextLastDur < 1 / fps - EPS) return undefined;
    const kf = retimedRollKeyframes(last.keyframes, clipDuration(last), nextLastDur);
    const lastPatch: Record<string, unknown> = {
      sourceOut: nextLastOut,
      ...clampFades(last, nextLastDur),
      ...(kf && { keyframes: kf }),
      ...(mid.length === 1 && moveStart && {
        timelineIn: nextStart,
        sourceIn: Math.max(0, first.sourceIn + (nextStart - first.timelineIn) * first.speed),
      }),
    };
    ops.push(
      { op: "updateClip", clipId: last.id, patch: lastPatch },
      {
        op: "updateClip",
        clipId: next.id,
        patch: {
          timelineIn: nextEnd,
          sourceIn: Math.max(0, nextAfterIn),
          ...(next.keyframes?.length && Math.abs(nextDelta) > EPS && { keyframes: next.keyframes.map(k => ({ ...k, time: k.time - nextDelta })) }),
          ...(next.volumeKeyframes?.length && Math.abs(nextDelta) > EPS && { volumeKeyframes: next.volumeKeyframes.map(k => ({ ...k, time: k.time - nextDelta })) }),
        },
      },
    );
  }
  if (!ops.length) return undefined;
  const timeline = applyOps(head, ops);
  return { timeline, ops, range: { start: moveStart ? nextStart : first.timelineIn, end: moveEnd ? nextEnd : clipEnd(last) } };
}
