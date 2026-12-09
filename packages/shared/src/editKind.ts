import { clipEnd, clipRange, indexBySource, intervalCandidates, isGlobalRippleDelete, mergeRanges, rippleMovesMainTrack, SOUND_EFFECTS, sameJson as equal, sourceAt, sourceToTimeline, timelineDuration, type Change, type Clip, type Timeline, type TimelineEditKind, type TimeRange, type Track } from "@scarlet/timeline";
import { visualKind, type VisualFile } from "./visualKind.js";

/**
 * What an applied edit did to the cut, so the timeline can draw it for what it is:
 * - `cut` took footage out, `restore` put footage back in.
 * - `insert` put footage from another file into a gap in the video (on the main picture track, or filling that gap from another visible video track).
 * - `move` put an existing passage of the main picture in a different place.
 * - `audio` changed only sound (levels, room tone, a swapped dialogue track).
 * - `dip` moved a clip's level over time, as music dipping under speech does.
 * - `voice` cleaned a voice of the noise and the room around it.
 * - `zoom` and `reframe` moved or scaled the picture.
 * - `text` added or changed captions and titles.
 * - `broll` laid supplementary footage or a photograph over the picture.
 * - `overlay` laid anything else over the picture (a logo or a lower third from a file, a colour card), or B-roll mixed with it.
 * - `graphic` laid a designed graphic, document, chart or screenshot over the picture.
 * - `speed` changed how fast footage plays.
 * - `transition` set how the picture moves from one clip to the next at a join (a swipe, a dissolve, a dip).
 * - `split` moved where a join's sound cuts against its picture: a J cut or an L cut.
 * - `other` did several of these at once, or something else (an assembly, a sync).
 */
export type EditKind = TimelineEditKind;

type Op = Record<string, unknown>;
/**
 * `picture`: footage placed on the main picture track, which builds the cut rather than laying anything over it.
 * `marker`: a marker left on the timeline, which changes nothing the editor sees or hears.
 */
type Facet = EditKind | "picture" | "marker" | "neutral";
/** A non-main-picture clip placed or switched to a new media asset by an edit. */
export interface PlacedClip {
  id: string;
  /** Before a later split, this fragment belonged to the clip with this id. */
  originalId?: string;
  mediaId?: string;
  trackId?: string;
  /** Clip's playback range in the change that placed it (used to tell full-clip edits from sub-range edits). */
  range?: TimeRange;
}

/** Ripples and splits without newClipId generate fresh child IDs. Recover their identities from
 * the actual saved versions by running their positions back through the operations on that track. */
function generatedSplits(ops: Op[], before: Timeline, after: Timeline, splits: Map<string, string[]>) {
  const reversed = ops.toReversed();
  for (const track of after.tracks) {
    const was = before.tracks.find(t => t.id === track.id);
    if (!was) continue;
    const changes = reversed.filter(op => !Array.isArray(op.trackIds) || op.trackIds.includes(track.id));
    if (!changes.length) continue;
    const ids = new Set(was.clips.map(c => c.id));
    const at = intervalCandidates(was.clips, c => c.timelineIn, clipEnd);
    for (const clip of track.clips) {
      if (clip.kind !== "media" || ids.has(clip.id)) continue;
      const now = (clip.timelineIn + clipEnd(clip)) / 2;
      let prior = now;
      for (const op of changes) {
        if (op.op === "rippleDelete" && typeof op.start === "number" && typeof op.end === "number" && prior >= op.start) prior += op.end - op.start;
        if (op.op === "rippleInsertGap" && typeof op.at === "number" && typeof op.duration === "number" && prior >= op.at + op.duration) prior -= op.duration;
      }
      const parents = at(prior).filter(c => c.kind === "media" && c.mediaId === clip.mediaId && Math.abs(sourceAt(c, prior) - sourceAt(clip, now)) < 1e-5);
      if (parents.length !== 1) continue;
      const id = parents[0]!.id, children = splits.get(id) ?? [];
      if (!children.includes(clip.id)) children.push(clip.id);
      splits.set(id, children);
    }
  }
}

/** When a save also did other work, or replaced the whole timeline, positions can't be run back through its
 * operations. A new clip is then a piece of an older one when it plays part of exactly one older clip's footage on
 * the same track, and none of the footage that older clip's own id still plays: a copy of footage that is still
 * there is new work of its own, not a piece. `added` are clips the save placed by name, which are never pieces. */
export function sourceSplits(before: Timeline, after: Timeline, splits: Map<string, string[]>, added?: ReadonlySet<string>) {
  const slack = 1e-5;
  for (const track of after.tracks) {
    const was = before.tracks.find(t => t.id === track.id);
    if (!was) continue;
    const ids = new Set(was.clips.map(c => c.id));
    const kept = new Map<string, MediaClip>();
    for (const c of track.clips) if (c.kind === "media" && ids.has(c.id)) kept.set(c.id, c);
    for (const clip of track.clips) {
      if (clip.kind !== "media" || clip.freezeFrame || ids.has(clip.id) || added?.has(clip.id)) continue;
      const parents = was.clips.filter(c => c.kind === "media" && !c.freezeFrame && c.mediaId === clip.mediaId
        && clip.sourceIn >= c.sourceIn - slack && clip.sourceOut <= c.sourceOut + slack);
      if (parents.length !== 1) continue;
      const id = parents[0]!.id;
      const own = kept.get(id);
      if (own && own.mediaId === clip.mediaId && own.sourceIn < clip.sourceOut - slack && own.sourceOut > clip.sourceIn + slack) continue;
      const children = splits.get(id) ?? [];
      if (!children.includes(clip.id)) children.push(clip.id);
      splits.set(id, children);
    }
  }
}

/** Clip removals, media replacements, enable/disable toggles, track removals, and splits made by a change's ops. */
export interface ClipMutations {
  removed: Set<string>;
  replacedMedia: Map<string, string>;
  disabled: Set<string>;
  enabled: Set<string>;
  removedTracks: Set<string>;
  splits: Map<string, string[]>;
}

/**
 * `ask`: what a to-do marker asks of the editor, in its own words. `restated`: this step wrote those words, as against
 * a move of a marker that only still says them.
 */
type Placed = {
  facet: Facet;
  range?: TimeRange;
  ask?: string;
  restated?: boolean;
  markerId?: string;
  clipId?: string;
  placedClip?: PlacedClip;
};
type MarkerFields = { time?: unknown; end?: unknown; text?: unknown; kind?: unknown; resolved?: unknown };

const AUDIO_KEYS = new Set(["volume", "audioFadeIn", "audioFadeOut"]);
type EffectFields = { type?: unknown; enabled?: unknown; params?: unknown };
const cleansVoice = (effects: unknown) => Array.isArray(effects) && (effects as EffectFields[]).some(e => e?.type === "voiceCleanup" && e.enabled !== false);
const FRAMING_KEYS = new Set(["transform", "keyframes", "mask", "sphericalCamera"]);
const scaledUp = (scale: unknown) => typeof scale === "number" && scale > 1.001;
/** Scaling the picture up is a zoom; moving, cropping, rotating, masking or shrinking it (an inset) is a reframe. */
function framingFacet(patch: Record<string, unknown>, key: string): "zoom" | "reframe" {
  if (key === "mask" || key === "sphericalCamera") return "reframe";
  if (key === "transform") return scaledUp((patch.transform as { scale?: unknown } | undefined)?.scale) ? "zoom" : "reframe";
  const keyframes = Array.isArray(patch.keyframes) ? patch.keyframes as { transform?: { scale?: unknown } }[] : [];
  return keyframes.some(k => scaledUp(k.transform?.scale)) ? "zoom" : "reframe";
}
const TEXT_KEYS = new Set(["text", "words", "style"]);
const OVERLAY_KEYS = new Set(["opacity", "videoFadeIn", "videoFadeOut", "color", "blendMode"]);
const SPEED_KEYS = new Set(["speed", "speedKeyframes", "reverse", "freezeFrame"]);
/** Trims and moves that follow a cut or a restore, and the label, say nothing on their own. */
const NEUTRAL_KEYS = new Set(["sourceIn", "sourceOut", "timelineIn", "timelineOut", "label", "shot", "enabled"]);
/** A change this close to the old length kept it. */
const SAME_LENGTH = 0.02;
/** A keyed level that goes this far under the clip's own and never over it ducks the clip: a dip. */
const DIP_DEPTH_DB = -6;
/**
 * Whether volume keyframes dip a clip under something, as music is under speech, or only even its level out. A sponsor
 * read keyed 1.5 dB down at its start and 0.9 dB up at its end to match the video round it was named a music dip on its
 * card (2026-11-23).
 */
const dips = (keys: unknown) => {
  const dbs = Array.isArray(keys) ? (keys as { db?: unknown }[]).map(k => k?.db).filter((db): db is number => typeof db === "number") : [];
  return dbs.length > 0 && Math.max(...dbs) <= 0 && Math.min(...dbs) <= DIP_DEPTH_DB;
};
/** Two stretches that share less than this only touch: an agent's times and a clip's edge differ by rounding. */
const TOUCH = 0.05;

interface Clocks {
  before?: Timeline;
  after?: Timeline;
  /** The project's files, so a clip laid over the picture can be told for a graphic or for B-roll by what its file is. */
  media?: readonly VisualFile[];
  fps?: number;
  /** The save rebuilt a short or excerpt from a much longer timeline, so overall shortening isn't a cut edit. */
  excerpt?: boolean;
}

/** A shrunk inset of the main camera is an overlay even though its file is video. */
function laidFiles(media: Clocks["media"], baseMediaIds?: ReadonlySet<string>) {
  const files = new Map(media?.map(m => [m.id, m]));
  return (clip: Clip): "graphic" | "broll" | "overlay" => {
    if (clip.kind !== "media") return "overlay";
    const file = files.get(clip.mediaId);
    if (file?.kind === "video" && baseMediaIds?.has(clip.mediaId) && (clip.transform?.scale ?? 1) < 0.99) return "overlay";
    return visualKind(file);
  };
}

function baseVideoMediaIds(before?: Timeline, after?: Timeline): Set<string> {
  const ids = new Set<string>();
  for (const tl of [after, before]) {
    const track = tl?.tracks.find(t => t.kind === "video");
    if (!track) continue;
    for (const clip of track.clips) if (clip.kind === "media") ids.add(clip.mediaId);
  }
  return ids;
}

function clipFinder(timeline: Timeline | undefined, batch: boolean) {
  let byId: Map<string, { clip: Clip; track: Track }> | undefined;
  return (id: unknown) => {
    if (!timeline || typeof id !== "string") return;
    if (batch && !byId) {
      byId = new Map();
      for (const track of timeline.tracks) for (const clip of track.clips) {
        // Historical timelines can repeat an id. A lookup takes the first clip in track order.
        if (!byId.has(clip.id)) byId.set(clip.id, { clip, track });
      }
    }
    if (byId) return byId.get(id);
    for (const track of timeline.tracks) {
      const clip = track.clips.find(c => c.id === id);
      if (clip) return { clip, track };
    }
  };
}

/**
 * Where a time in the cut, as one step left it, sits once the steps after it have run. A change's removals are stored
 * last to first, each in the clock it was made in, so an earlier one has since moved up by every later one before it.
 */
export function settled(time: number, later: Op[]): number {
  for (const op of later) {
    if (op.trackIds !== undefined) continue;
    if (op.op === "rippleDelete" && typeof op.start === "number" && typeof op.end === "number") {
      if (time > op.start) time -= Math.min(time, op.end) - op.start;
    } else if (op.op === "rippleInsertGap" && typeof op.at === "number" && typeof op.duration === "number") {
      if (time >= op.at) time += op.duration;
    }
  }
  return time;
}

type SplitRecord = { leads?: number; trails?: number } | null | undefined;
/**
 * Where a split edit is, at each end of the sound it moved: from where the sound now cuts to where the picture does. A
 * record taken off (null) is at the edge the step moved.
 */
function splitAt(clip: Extract<Clip, { kind: "media" }>, split: SplitRecord, patch?: Record<string, unknown>): TimeRange[] {
  const end = clip.timelineIn + (clip.sourceOut - clip.sourceIn) / (clip.speed || 1);
  const ranges: TimeRange[] = [];
  if (split?.leads) ranges.push({ start: clip.timelineIn, end: clip.timelineIn + split.leads });
  if (split?.trails) ranges.push({ start: end - split.trails, end });
  if (ranges.length) return ranges;
  const at = patch && "timelineIn" in patch ? clip.timelineIn : end;
  return [{ start: at, end: at }];
}

/**
 * The gaps a change opened across the video to put another file's footage in (by `rippleInsertGap` step index), and
 * the added clips on another visible video track that fill them (so they count as picture rather than an overlay). A
 * gap filled with the same file as the footage beside it puts that file's footage back. One filled with a file that
 * isn't beside it there is new footage in the video: on Matt's "reimann 2", two clips taken from his screen recording
 * and played after he introduced them read as "put back 2 passages" (2026-11-23), and clips placed into a gap on a
 * separate video track above the bottom track still read as "Put back" (2026-12-20).
 */
function insertedGaps(
  ops: Op[],
  baseVideo: string | undefined,
  before: Timeline | undefined,
  after: Timeline | undefined,
  trackById: (id: unknown) => Partial<Track> | undefined,
) {
  const gaps = new Set<number>();
  const fills = new Set<string>();
  if (!baseVideo || (!before && !after)) return { gaps, fills };
  const mediaOf = (clip: Clip | undefined) => clip?.kind === "media" ? clip.mediaId : undefined;
  const clipSpan = (clip: Clip) => {
    try { return clipRange(clip); } catch { return undefined; }
  };
  const addedClipsAt = (op: Op, opIndex: number): { trackId: string; clip: Clip; key: string }[] => {
    if (op.op === "addClip" && typeof op.trackId === "string" && op.clip && typeof op.clip === "object") {
      return [{ trackId: op.trackId, clip: op.clip as Clip, key: String(opIndex) }];
    }
    if (op.op === "addTrack") {
      const track = op.track as Partial<Track> | undefined;
      if (typeof track?.id === "string" && Array.isArray(track.clips)) {
        return (track.clips as Clip[]).map((clip, slot) => ({ trackId: track.id!, clip, key: `${opIndex}:${slot}` }));
      }
    }
    return [];
  };
  const addedIds = new Set<string>();
  ops.forEach((op, i) => {
    for (const { clip } of addedClipsAt(op, i)) if (typeof clip.id === "string") addedIds.add(clip.id);
  });
  const isVisibleVideo = (id: string) => {
    const track = trackById(id);
    return track?.kind === "video" && !track.hidden;
  };
  const settleEnd = (start: number, duration: number, later: Op[]) => {
    const eps = Math.min(1e-6, duration / 2);
    return settled(start + duration - eps, later) + eps;
  };
  const baseAfter = after?.tracks.find(t => t.id === baseVideo)?.clips;
  const basePlaced = baseAfter && [...baseAfter].sort((x, y) => x.timelineIn - y.timelineIn);
  const baseBefore = before?.tracks.find(t => t.id === baseVideo)?.clips;
  const visibleAfter = after?.tracks.filter(t => t.kind === "video" && !t.hidden) ?? [];
  const visibleBefore = before?.tracks.filter(t => t.kind === "video" && !t.hidden) ?? [];

  ops.forEach((op, index) => {
    if (op.op !== "rippleInsertGap" || typeof op.at !== "number" || op.trackIds !== undefined) return;
    const at = op.at;
    const duration = typeof op.duration === "number" ? op.duration : undefined;
    const later = ops.slice(index + 1);
    const findFill = (onTrack: (trackId: string) => boolean, preferLongest = false) => {
      let best: { clip: Clip; trackId: string; key: string; cover: number } | undefined;
      for (let j = index + 1; j < ops.length; j++) {
        const expected = settled(at, ops.slice(index + 1, j));
        const end = duration !== undefined && duration > 0 ? settleEnd(at, duration, ops.slice(index + 1, j)) : expected;
        for (const entry of addedClipsAt(ops[j]!, j)) {
          const { clip, trackId } = entry;
          if (!onTrack(trackId) || clip.enabled === false || !mediaOf(clip) || typeof clip.timelineIn !== "number") continue;
          if (Math.abs(clip.timelineIn - expected) > TOUCH) continue;
          if (!preferLongest) return entry;
          const span = clipSpan(clip);
          const cover = span ? Math.max(0, Math.min(span.end, end) - Math.max(span.start, expected)) : 0;
          if (!best || cover > best.cover + TOUCH) best = { ...entry, cover };
        }
      }
      return best;
    };
    const gapStart = settled(at, later);
    const gapEnd = duration !== undefined && duration > 0 ? settleEnd(at, duration, later) : gapStart;
    let match = findFill(id => id === baseVideo);
    if (!match && duration !== undefined && duration > 0) {
      // Only treat a clip on another video track as filling the gap when the bottom track stayed empty there.
      const edge = Math.min(TOUCH, duration * 0.5);
      const baseFilled = basePlaced?.some(c => {
        if (c.enabled === false) return false;
        const span = clipSpan(c);
        return !!span && Math.min(span.end, gapEnd) - Math.max(span.start, gapStart) > edge;
      });
      if (!baseFilled) match = findFill(id => id !== baseVideo && isVisibleVideo(id), true);
    }
    if (!match) return;
    const { clip: fill, trackId } = match;
    const media = mediaOf(fill)!;
    if (trackId === baseVideo) {
      // Beside it on the finished picture, leaving out what this change placed too.
      const spot = basePlaced?.findIndex(c => c.id === fill.id) ?? -1;
      if (basePlaced && spot >= 0) {
        const sides = [basePlaced.slice(0, spot).reverse(), basePlaced.slice(spot + 1)]
          .map(side => side.find(c => !addedIds.has(c.id)));
        if (sides.every(c => mediaOf(c) !== media)) gaps.add(index);
        return;
      }
      // Without the finished picture, a file the main picture didn't play at all is new to it.
      if (baseBefore && !baseBefore.some(c => mediaOf(c) === media)) gaps.add(index);
      return;
    }
    // Check both the picture beside the gap on the bottom track and any existing clip touching the gap on another
    // visible video track (such as a paired camera inset) so restoring a synced track still reads as a restore.
    const sameAsNeighbor = (id: string) => {
      if (after) {
        if (basePlaced) {
          const existing = basePlaced.filter(c => !addedIds.has(c.id) && c.enabled !== false);
          const beforeGap = [...existing].reverse().find(c => {
            const span = clipSpan(c);
            return !!span && span.end <= gapStart + TOUCH;
          });
          const afterGap = existing.find(c => c.timelineIn >= gapEnd - TOUCH);
          if (mediaOf(beforeGap) === id || mediaOf(afterGap) === id) return true;
        }
        return visibleAfter.some(track => track.id !== baseVideo && track.clips.some(c => {
          if (addedIds.has(c.id) || c.enabled === false || mediaOf(c) !== id) return false;
          const span = clipSpan(c);
          return !!span && (Math.abs(span.end - gapStart) <= TOUCH || Math.abs(span.start - gapEnd) <= TOUCH);
        }));
      }
      // Without the finished picture, a file no visible video track played at all is new to the video.
      return !before || visibleBefore.some(track => track.clips.some(c => c.enabled !== false && mediaOf(c) === id));
    };
    if (sameAsNeighbor(media)) return;
    gaps.add(index);
    fills.add(match.key);
    // Count follow-on clips from other files added on the same track within the same gap as part of the insert.
    if (duration !== undefined && duration > 0) {
      for (let j = index + 1; j < ops.length; j++) {
        const start = settled(at, ops.slice(index + 1, j));
        const end = settleEnd(at, duration, ops.slice(index + 1, j));
        for (const entry of addedClipsAt(ops[j]!, j)) {
          if (entry.key === match.key || entry.trackId !== trackId || entry.clip.enabled === false) continue;
          const id = mediaOf(entry.clip);
          const span = id ? clipSpan(entry.clip) : undefined;
          if (id && span && span.start >= start - TOUCH && span.end <= end + TOUCH && !sameAsNeighbor(id)) fills.add(entry.key);
        }
      }
    }
  });
  return { gaps, fills };
}

const sameSpan = (a: TimeRange, b: TimeRange) => Math.abs(a.start - b.start) <= TOUCH && Math.abs(a.end - b.end) <= TOUCH;

/** While the versions load, keep a saved move tag only if the steps could have placed the passage. */
function pendingMoves(change: Change, main?: string): TimeRange[] {
  const tagged = (change.timelineEdits ?? []).flatMap(e => e.kind === "move" && e.range.end > e.range.start ? [e.range] : []);
  const ops = change.ops;
  if (!tagged.length || !ops?.length) return tagged;
  const removed = ops.some(op => isGlobalRippleDelete(op) || op.op === "removeClip");
  const added = removed ? mergeRanges(ops.flatMap(op => {
    const clip = op.clip as Clip | undefined;
    return op.op === "addClip" && (!main || op.trackId === main) && clip?.kind === "media" && clip.enabled !== false && !clip.freezeFrame
      ? [clipRange(clip)] : [];
  }), TOUCH) : [];
  return tagged.filter(range => added.some(span => sameSpan(span, range)) || ops.some(op => {
    const at = op.op === "moveClip" ? op.timelineIn : op.op === "updateClip" ? (op.patch as Op | undefined)?.timelineIn : undefined;
    return typeof at === "number" && Math.abs(at - range.start) <= TOUCH;
  }));
}

/** Moving a passage often also slides dozens of shots to make room. Look for the footage that
 * crossed those shots, in either direction. An ordinary ripple leaves the surviving shots in order. */
function movedPictures(change: Change, ranges: TimeRange[], { before, after, excerpt }: Clocks): TimeRange[] {
  if (excerpt) return [];
  const was = before?.tracks.find(t => t.kind === "video"), now = after?.tracks.find(t => t.kind === "video");
  if (!before || !after) return pendingMoves(change, now?.id ?? was?.id);
  if (before === after || !was || !now || was.hidden || now.hidden) return [];
  const moved = new Set<string>();
  const wholeSave = !change.ops?.length;
  let placed = wholeSave;
  for (const op of change.ops ?? []) {
    if (op.op === "addClip" && op.trackId === now.id) placed = true;
    if (typeof op.clipId !== "string") continue;
    if (op.op === "moveClip" || (op.op === "updateClip" && typeof (op.patch as Op | undefined)?.timelineIn === "number")) moved.add(op.clipId);
  }
  if (!placed && !moved.size) return [];

  // Splitting or placing a passage again can give every piece a new id. Match the recording's
  // frames on the main picture only, and don't treat a second copy as a relocation.
  const active = (clip: Clip): clip is MediaClip => clip.kind === "media" && clip.enabled !== false && !clip.freezeFrame;
  const prior = new Map(was.clips.filter(active).map(c => [c.id, c]));
  const sources = (track: Track) => indexBySource(track.clips.filter(active), c => c);
  let original: ReturnType<typeof sources> | undefined, current: ReturnType<typeof sources> | undefined;
  const origin = (clip: MediaClip) => {
    const old = prior.get(clip.id);
    if (old?.mediaId === clip.mediaId && Math.min(old.sourceOut, clip.sourceOut) > Math.max(old.sourceIn, clip.sourceIn)) return old;
    original ??= sources(was);
    current ??= sources(now);
    const overlaps = (index: ReturnType<typeof sources>) => index.get(clip.mediaId)?.(clip.sourceIn, clip.sourceOut)
      .filter(c => c.sourceIn < clip.sourceOut - 1e-6 && c.sourceOut > clip.sourceIn + 1e-6);
    const matches = overlaps(original);
    if (matches?.length !== 1 || overlaps(current)?.length !== 1) return;
    const only = matches[0]!;
    if (only.sourceIn <= clip.sourceIn + 1e-6 && only.sourceOut >= clip.sourceOut - 1e-6) return only;
  };
  const destinations = intervalCandidates(ranges.filter(r => r.end - r.start > TOUCH), r => r.start, r => r.end);
  const kept = now.clips.filter(active).flatMap(clip => {
    const old = origin(clip);
    if (!old) return [];
    // Compare the same frame in both versions. Several shots can come from one unbroken take.
    const frame = (Math.max(old.sourceIn, clip.sourceIn) + Math.min(old.sourceOut, clip.sourceOut)) / 2;
    const from = sourceToTimeline(old, frame);
    const named = destinations(clip.timelineIn + TOUCH).some(r => r.end >= clipEnd(clip) - TOUCH);
    return [{ clip, old, from, named, distance: Math.abs(sourceToTimeline(clip, frame) - from) }];
  });
  // Scan from each end. Prefer the passage the edit covers, even if it crossed a shorter shot.
  // Without a unique destination, the passage that travelled farther displaced the other one.
  const crossed = new Set<string>();
  for (const direction of [1, -1]) {
    let edge: typeof kept[number] | undefined;
    for (const shot of direction === 1 ? kept : kept.toReversed()) {
      if (!edge || (shot.from - edge.from) * direction >= 0) edge = shot;
      else if (shot.named !== edge.named ? shot.named : shot.distance >= edge.distance - TOUCH) crossed.add(shot.clip.id);
    }
  }
  // An isolated move into empty space needn't cross another shot. A trim, addition or removal
  // can shift everything after it without moving any passage of its own.
  const slide = !crossed.size && kept.length === was.clips.length && kept.length === now.clips.length
    && kept.every(({ clip, old }) => clip.sourceIn === old.sourceIn && clip.sourceOut === old.sourceOut && clip.speed === old.speed);
  return kept.filter(({ clip, named, distance }) => distance > TOUCH &&
    (crossed.has(clip.id) || (slide && (moved.has(clip.id) || (wholeSave && named)))))
    .map(({ clip }) => clipRange(clip));
}

/** Each op's facet, and where it lands on the finished cut when that can be told. */
function opFacets(change: Change, { before, after, media }: Clocks, fallbackPlaced = false): Placed[] {
  const laid = laidFiles(media, baseVideoMediaIds(before, after));
  const mediaById = new Map(media?.map(m => [m.id, m]));
  const ops = (change.ops ?? []) as Op[];
  const beforeClip = clipFinder(before, ops.length > 1);
  const afterClip = before === after ? beforeClip : clipFinder(after, ops.length > 1);
  const added = new Map<string, Partial<Track>>();
  for (const op of ops) {
    const track = op.op === "addTrack" ? op.track as Partial<Track> | undefined : undefined;
    if (track?.id && track.kind) added.set(track.id, track);
  }
  const trackById = (id: unknown) => typeof id !== "string" ? undefined
    : after?.tracks.find(t => t.id === id) ?? added.get(id) ?? before?.tracks.find(t => t.id === id);
  // The bottom video track carries the picture; clips on any track above it are laid over it.
  const baseVideo = (after ?? before)?.tracks.find(t => t.kind === "video")?.id;
  // A hidden screen or dialogue taken from a video file can move in sync without changing the visible layers.
  const visibleOverlay = (track: Track) => track.kind === "video" && !track.hidden && track.id !== baseVideo;
  const placed = (clip: Clip, trackId: unknown): Facet => {
    const track = trackById(trackId);
    if (track?.kind === "video" && (track.hidden || clip.enabled === false)) return "neutral";
    if (clip.kind === "caption") return "text";
    if (clip.kind === "color") return "overlay";
    const kind = track?.kind;
    if (kind === "audio") return "audio";
    if (kind === "caption") return "text";
    if (kind !== "video") return "neutral";
    return trackId === baseVideo ? "picture" : laid(clip);
  };
  const range = (clip: Clip | undefined) => {
    if (!clip) return;
    try { return clipRange(clip); } catch { return; }
  };
  const markerNow = (id: unknown) => typeof id !== "string" ? undefined
    : after?.markers?.find(m => m.id === id) ?? before?.markers?.find(m => m.id === id);
  const inserts = insertedGaps(ops, baseVideo, before, after, trackById);
  const retimes = (patch: unknown) => !!patch && typeof patch === "object" &&
    ("sourceIn" in patch || "sourceOut" in patch || "timelineIn" in patch || "timelineOut" in patch);
  // Dialogue can come from the same video file as the picture. A timing edit on the audio
  // track is sound work in its own right unless the picture was also trimmed or moved in sync.
  const pictureTimings = () => {
    const spans = ops.flatMap(op => {
      if (op.op !== "moveClip" && !(op.op === "updateClip" && retimes(op.patch))) return [];
      const found = afterClip(op.clipId) ?? beforeClip(op.clipId);
      if (!found || found.track.id !== baseVideo || found.track.hidden || found.clip.enabled === false) return [];
      return range(found.clip) ?? [];
    });
    return intervalCandidates(spans, r => r.start, r => r.end);
  };
  let picturesAt: ReturnType<typeof pictureTimings> | undefined;
  const timingFacet = (found: ReturnType<typeof afterClip>): Facet => {
    if (!found || found.clip.enabled === false) return "neutral";
    if (found.track.kind === "audio") {
      picturesAt ??= pictureTimings();
      const span = range(found.clip);
      const synced = span && picturesAt(span.start, span.end).some(p =>
        Math.min(p.end, span.end) - Math.max(p.start, span.start) > TOUCH);
      return synced ? "neutral" : "audio";
    }
    const over = visibleOverlay(found.track) && laid(found.clip);
    return over === "graphic" || over === "broll" ? over : "neutral";
  };
  /** What a removal or a gap changed when the tracks it names leave the main footage where it is: the music alone, say. */
  const layersOnly = (op: Op, at: unknown): Facet[] | undefined => {
    const video = before ?? after, ids = op.trackIds;
    if (!video || !Array.isArray(ids) || rippleMovesMainTrack(video, ids)) return;
    const away = (clip: Clip) => typeof at === "number" ? Math.max(clip.timelineIn - at, at - clipEnd(clip), 0) : 0;
    const facets = ids.flatMap(id => {
      const clips = [before, after].flatMap(t => t?.tracks.find(track => track.id === id)?.clips ?? []);
      const nearest = clips.sort((a, b) => away(a) - away(b))[0];
      return nearest ? [placed(nearest, id)] : [];
    });
    return facets.length ? [...new Set(facets)] : ["neutral"];
  };
  return ops.flatMap((op, index): Placed[] => {
    const now = (time: number) => settled(time, ops.slice(index + 1));
    switch (op.op) {
      case "rippleDelete": {
        const at = typeof op.start === "number" ? now(op.start) : undefined;
        return (layersOnly(op, op.start) ?? ["cut" as const]).map(facet => ({ facet, range: at !== undefined ? { start: at, end: at } : undefined }));
      }
      case "rippleInsertGap":
        return (layersOnly(op, op.at) ?? [inserts.gaps.has(index) ? "insert" as const : "restore" as const]).map(facet => ({ facet,
          range: typeof op.at === "number" && typeof op.duration === "number" ? { start: now(op.at), end: now(op.at + op.duration) } : undefined }));
      case "addClip": {
        const clip = op.clip as Clip | undefined;
        if (clip?.kind === "media" && clip.splitEdit) return splitAt(clip, clip.splitEdit).map(range => ({ facet: "split" as const, range, clipId: clip.id }));
        if (!clip) return [];
        const trackId = typeof op.trackId === "string" ? op.trackId : undefined;
        let facet = inserts.fills.has(String(index)) ? "picture" as const : placed(clip, op.trackId);
        if (facet === "neutral" && fallbackPlaced && !before && !after && clip.kind === "media" && clip.enabled !== false
          && trackId && trackId !== "v1" && !added.has(trackId)) {
          facet = laid(clip);
        }
        const isOverlay = facet !== "picture" && facet !== "neutral";
        const span = range(clip);
        return [{
          facet,
          range: span,
          clipId: clip.id,
          ...(isOverlay && { placedClip: { id: clip.id, ...(clip.kind === "media" ? { mediaId: clip.mediaId } : {}), ...(trackId && { trackId }), ...(span && { range: span }) } }),
        }];
      }
      case "removeClip": {
        const clipId = typeof op.clipId === "string" ? op.clipId : undefined;
        const found = beforeClip(op.clipId);
        if (!found) return [{ facet: "neutral", ...(clipId && { clipId }) }];
        // Off the main picture, the length check decides whether it shortened the cut.
        const facet = found.track.hidden ? "neutral" : placed(found.clip, found.track.id);
        return [{ facet: facet === "picture" ? "neutral" : facet, range: range(found.clip), ...(clipId && { clipId }) }];
      }
      case "updateClip": {
        const clipId = typeof op.clipId === "string" ? op.clipId : undefined;
        const patch = op.patch && typeof op.patch === "object" ? op.patch as Record<string, unknown> : {};
        const found = afterClip(op.clipId) ?? beforeClip(op.clipId);
        const at = range(found?.clip);
        const overKind = found && visibleOverlay(found.track) && found.clip.enabled !== false ? laid(found.clip) : undefined;
        const isGraphicOverlay = overKind === "graphic";
        const isBrollOverlay = overKind === "broll";
        const isBrollStill = isBrollOverlay && found?.clip.kind === "media" && mediaById.get(found.clip.mediaId)?.kind === "image";
        const keys = Object.keys(patch).filter(k => !NEUTRAL_KEYS.has(k));
        if (!keys.length) {
          return [{ facet: retimes(patch) ? timingFacet(found) : "neutral", range: at, ...(clipId && { clipId }) }];
        }
        return keys.flatMap((key): Placed | Placed[] => {
          // A split edit is at its join, between where the picture cuts and where the sound now does: one for each end.
          if (key === "splitEdit") return found?.clip.kind === "media"
            ? splitAt(found.clip, patch.splitEdit as SplitRecord, patch).map(range => ({ facet: "split" as const, range, ...(clipId && { clipId }) }))
            : [{ facet: "split" as const, range: at, ...(clipId && { clipId }) }];
          if (AUDIO_KEYS.has(key)) return { facet: "audio" as const, range: at, ...(clipId && { clipId }) };
          if (key === "volumeKeyframes") return { facet: dips(patch.volumeKeyframes) ? "dip" as const : "audio" as const, range: at, ...(clipId && { clipId }) };
          // Repositioning or animating a graphic Scarlet laid over the picture is still a graphic edit,
          // and Ken Burns motion keyframes on a B-roll still photo are still a B-roll edit, not a camera zoom.
          if (FRAMING_KEYS.has(key)) return { facet: isGraphicOverlay ? "graphic" as const : isBrollStill && key === "keyframes" ? "broll" as const : framingFacet(patch, key), range: at, ...(clipId && { clipId }) };
          if (TEXT_KEYS.has(key)) return { facet: "text" as const, range: at, ...(clipId && { clipId }) };
          if (OVERLAY_KEYS.has(key)) {
            if (found && (found.track.kind === "audio" || found.track.hidden || found.clip.enabled === false)) return [];
            return { facet: overKind ?? "overlay", range: at, ...(clipId && { clipId }) };
          }
          if (key === "mediaId") {
            if (found?.track.kind === "audio") return { facet: "audio", range: at, ...(clipId && { clipId }) };
            if (found && (found.track.hidden || found.clip.enabled === false)) return [];
            if (found && visibleOverlay(found.track)) {
              const next = found.clip.kind === "media" && typeof patch.mediaId === "string" ? { ...found.clip, mediaId: patch.mediaId } : found.clip;
              return {
                facet: laid(next),
                range: at,
                ...(clipId && { clipId }),
                ...(clipId && typeof patch.mediaId === "string" && { placedClip: { id: clipId, mediaId: patch.mediaId, trackId: found.track.id, ...(at && { range: at }) } }),
              };
            }
            if (!found && fallbackPlaced && clipId && typeof patch.mediaId === "string") {
              const file = mediaById.get(patch.mediaId);
              const facet = visualKind(file);
              return { facet, range: at, clipId, placedClip: { id: clipId, mediaId: patch.mediaId } };
            }
            return { facet: "other" as const, range: at, ...(clipId && { clipId }) };
          }
          if (SPEED_KEYS.has(key)) return { facet: "speed" as const, range: at, ...(clipId && { clipId }) };
          // A transition is at its join, the clip's start, not along the clip.
          if (key === "transitionIn") return { facet: "transition" as const, range: found ? { start: found.clip.timelineIn, end: found.clip.timelineIn } : at, ...(clipId && { clipId }) };
          if (key === "effects") {
            // An effect only the sound has is a sound edit wherever the clip is: voice cleanup on the camera's own sound.
            const was = beforeClip(op.clipId)?.clip, had = was?.kind === "media" ? was.effects : [];
            const now = Array.isArray(patch.effects) ? patch.effects as EffectFields[] : [];
            const differs = [...now.filter(e => !had.some(h => JSON.stringify(h) === JSON.stringify(e))),
              ...had.filter(h => !now.some(e => JSON.stringify(e) === JSON.stringify(h)))];
            if (cleansVoice(now) && !cleansVoice(had)) return { facet: "voice" as const, range: at, ...(clipId && { clipId }) };
            const sound = differs.length > 0 && differs.every(e => typeof e?.type === "string" && SOUND_EFFECTS.has(e.type));
            return { facet: sound || found?.track.kind === "audio" ? "audio" as const : "overlay" as const, range: at, ...(clipId && { clipId }) };
          }
          return { facet: "other" as const, range: at, ...(clipId && { clipId }) };
        });
      }
      case "updateTrack": {
        const patchObj = op.patch && typeof op.patch === "object" ? op.patch as Record<string, unknown> : {};
        const patch = Object.keys(patchObj);
        if (patch.includes("effects")) {
          const eff = Array.isArray(patchObj.effects) ? patchObj.effects as EffectFields[] : [];
          const tk = trackById(op.trackId)?.kind;
          const sound = eff.length > 0 && eff.every(e => typeof e?.type === "string" && SOUND_EFFECTS.has(e.type));
          if (cleansVoice(eff)) return [{ facet: "voice" }];
          return [{ facet: sound || tk === "audio" ? "audio" : "overlay" }];
        }
        return patch.every(k => k === "muted" || k === "name") && patch.includes("muted") ? [{ facet: "audio" }] : [{ facet: "neutral" }];
      }
      case "setTimeline": {
        const patchObj = op.patch && typeof op.patch === "object" ? op.patch as Record<string, unknown> : {};
        const keys = Object.keys(patchObj);
        if (keys.length === 1 && keys[0] === "audioEffects") return [{ facet: "audio" }];
        return [{ facet: "other" }];
      }
      case "moveClip": {
        const clipId = typeof op.clipId === "string" ? op.clipId : undefined;
        const found = afterClip(op.clipId) ?? beforeClip(op.clipId);
        return [{ facet: timingFacet(found), range: range(found?.clip), ...(clipId && { clipId }) }];
      }
      case "addTrack": {
        const track = op.track as Partial<Track> | undefined;
        if (!track?.id || !Array.isArray(track.clips) || !track.clips.length) return [{ facet: "neutral" }];
        const addedClips = (track.clips as Clip[]).flatMap((clip, slot): Placed[] => {
          const facet = inserts.fills.has(`${index}:${slot}`) ? "picture" as const : placed(clip, track.id);
          const isOverlay = facet !== "picture" && facet !== "neutral";
          const span = range(clip);
          return [{
            facet,
            range: span,
            clipId: clip.id,
            ...(isOverlay && { placedClip: { id: clip.id, ...(clip.kind === "media" ? { mediaId: clip.mediaId } : {}), trackId: track.id, ...(span && { range: span }) } }),
          }];
        });
        return addedClips.length ? addedClips : [{ facet: "neutral" }];
      }
      case "splitClip": case "removeTrack":
        return [{ facet: "neutral" }];
      case "addMarker": case "updateMarker": {
        // A marker added or changed is left on the timeline, at its point or across its span. One marked resolved asks nothing more.
        const patch = op.op === "addMarker" ? op.marker as MarkerFields | undefined
          : op.patch && typeof op.patch === "object" ? op.patch as MarkerFields : undefined;
        if (patch?.resolved === true) return [{ facet: "neutral" }];
        const markerId = op.op === "addMarker"
          ? (typeof (op.marker as { id?: unknown } | undefined)?.id === "string" ? (op.marker as { id: string }).id : undefined)
          : (typeof op.markerId === "string" ? op.markerId : undefined);
        const saved = op.op === "updateMarker" ? markerNow(op.markerId) : undefined;
        const time = typeof patch?.time === "number" ? patch.time : saved?.time;
        const rawEnd = typeof patch?.end === "number" ? patch.end : saved?.end;
        const text = typeof patch?.text === "string" ? patch.text : saved?.text;
        const kind = patch?.kind ?? saved?.kind;
        const at = time !== undefined ? now(time) : undefined;
        const to = at !== undefined && rawEnd !== undefined && rawEnd > time! ? Math.max(at, now(rawEnd)) : at;
        return [{ facet: "marker", range: at !== undefined ? { start: at, end: to! } : undefined,
          ...(markerId && { markerId }),
          ...(kind === "todo" && text?.trim() && { ask: text.trim(), restated: typeof patch?.text === "string" }) }];
      }
      case "removeMarker":
        return [{ facet: "neutral" }];
      default:
        return [{ facet: "other" as const }];
    }
  });
}

type MediaClip = Extract<Clip, { kind: "media" }>;

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

function normTransform(t: MediaClip["transform"] | undefined) {
  return {
    x: t?.x ?? 0, y: t?.y ?? 0, scale: t?.scale ?? 1, rotation: t?.rotation ?? 0,
    cropLeft: t?.cropLeft ?? 0, cropRight: t?.cropRight ?? 0, cropTop: t?.cropTop ?? 0, cropBottom: t?.cropBottom ?? 0,
    cornerRadius: t?.cornerRadius ?? 0, flipX: !!t?.flipX, flipY: !!t?.flipY,
    borderWidth: t?.borderWidth ?? 0, borderColor: t?.borderColor ?? "", shadow: t?.shadow ?? false,
  };
}

/** The static framing fields this edit changed on one stretch of footage. */
export interface FramingChange {
  clip: MediaClip;
  fields: (keyof ReturnType<typeof normTransform>)[];
}

/** The part of the named framing passage that this surviving clip still plays. */
export function framedPassage(change: FramingChange, current: MediaClip, passage: TimeRange): TimeRange | undefined {
  const { clip, fields } = change;
  if (current.enabled === false || current.mediaId !== clip.mediaId) return;
  const saved = normTransform(clip.transform), now = normTransform(current.transform);
  if (!fields.some(key => equal(saved[key], now[key]))) return;
  const original = clipRange(clip);
  const from = Math.max(original.start, passage.start), to = Math.min(original.end, passage.end);
  if (to <= from) return;
  if (clip.freezeFrame || current.freezeFrame) {
    if (!clip.freezeFrame || !current.freezeFrame || clip.sourceIn !== current.sourceIn || clip.id !== current.id) return;
    const placed = clipRange(current);
    const start = placed.start + from - original.start, end = Math.min(placed.end, placed.start + to - original.start);
    return end > start ? { start, end } : undefined;
  }
  const a = sourceAt(clip, from), b = sourceAt(clip, to);
  const low = Math.max(current.sourceIn, Math.min(a, b)), high = Math.min(current.sourceOut, Math.max(a, b));
  if (high <= low) return;
  const first = sourceToTimeline(current, low), last = sourceToTimeline(current, high);
  return { start: Math.min(first, last), end: Math.max(first, last) };
}

/**
 * Facets read directly from comparing `before` and `after` for a whole-timeline save that has no `ops` (such as a
 * vertical short built with `save_timeline` where each clip is portrait-framed/zoomed, or captions/overlays added whole).
 */
function wholeSaveFacets(before: Timeline, after: Timeline, media: Clocks["media"], fps: number): Placed[] {
  const laid = laidFiles(media, baseVideoMediaIds(before, after));
  const mediaById = new Map(media?.map(m => [m.id, m]));
  const halfFrame = 0.5 / fps;
  const baseVideoAfter = after.tracks.find(t => t.kind === "video")?.id;
  const baseVideoBefore = before.tracks.find(t => t.kind === "video")?.id;
  const rangeOf = (clip: Clip) => {
    try { return clipRange(clip); } catch { return undefined; }
  };
  const beforeMainClips: MediaClip[] = [];
  const beforeOverlayClips: Clip[] = [];
  const beforeAudioClips: MediaClip[] = [];
  const beforeCaptions: Extract<Clip, { kind: "caption" }>[] = [];
  for (const track of before.tracks) {
    if (track.kind === "video" && track.hidden) continue;
    for (const clip of track.clips) {
      if (clip.enabled === false) continue;
      if (clip.kind === "caption") beforeCaptions.push(clip);
      else if (track.kind === "audio" && clip.kind === "media") beforeAudioClips.push(clip);
      else if (track.kind === "video" && track.id === baseVideoBefore && clip.kind === "media") beforeMainClips.push(clip);
      else if (track.kind === "video" && track.id !== baseVideoBefore) beforeOverlayClips.push(clip);
    }
  }
  const matchMedia = (clip: MediaClip, pool: readonly MediaClip[]): MediaClip | undefined => {
    let best: { clip: MediaClip; score: number } | undefined;
    for (const other of pool) {
      if (other.mediaId !== clip.mediaId) continue;
      const overlap = Math.min(other.sourceOut, clip.sourceOut) - Math.max(other.sourceIn, clip.sourceIn);
      if (overlap <= halfFrame && other.id !== clip.id) continue;
      const score = (other.id === clip.id ? 1e9 : 0) + Math.max(0, overlap);
      if (!best || score > best.score) best = { clip: other, score };
    }
    return best?.clip;
  };
  const placed: Placed[] = [];
  for (const track of after.tracks) {
    if (track.kind === "video" && track.hidden) continue;
    for (const clip of track.clips) {
      if (clip.enabled === false) continue;
      const span = rangeOf(clip);
      if (!span) continue;
      if (clip.kind === "caption") {
        const had = beforeCaptions.some(c =>
          (c.id === clip.id || (c.text === clip.text && Math.abs(c.timelineIn - clip.timelineIn) <= TOUCH))
          && c.text === clip.text && sameJson(c.style, clip.style));
        if (!had) placed.push({ facet: "text", range: span, clipId: clip.id });
        continue;
      }
      if (track.kind === "video" && track.id !== baseVideoAfter) {
        const match = beforeOverlayClips.find(c =>
          c.id === clip.id || (clip.kind === "media" && c.kind === "media" && c.mediaId === clip.mediaId
            && Math.min(c.sourceOut, clip.sourceOut) - Math.max(c.sourceIn, clip.sourceIn) > halfFrame));
        if (!match || match.kind !== clip.kind) {
          placed.push({ facet: clip.kind === "color" ? "overlay" : laid(clip), range: span, clipId: clip.id });
          continue;
        }
        if (clip.kind === "color" && match.kind === "color") {
          if (clip.color !== match.color || (clip.opacity ?? 1) !== (match.opacity ?? 1)) {
            placed.push({ facet: "overlay", range: span, clipId: clip.id });
          }
          continue;
        }
        if (clip.kind === "media" && match.kind === "media") {
          const afterTr = normTransform(clip.transform);
          const beforeTr = normTransform(match.transform);
          const trChanged = !sameJson(afterTr, beforeTr);
          const kfsChanged = !sameJson(clip.keyframes ?? [], match.keyframes ?? []);
          const maskChanged = !sameJson(clip.mask ?? null, match.mask ?? null);
          const cameraChanged = !sameJson(clip.sphericalCamera, match.sphericalCamera);
          const nonFramingChanged = clip.mediaId !== match.mediaId
            || (clip.opacity ?? 1) !== (match.opacity ?? 1)
            || (clip.blendMode ?? "normal") !== (match.blendMode ?? "normal")
            || !sameJson(clip.effects ?? [], match.effects ?? []);
          if (!nonFramingChanged && !trChanged && !kfsChanged && !maskChanged && !cameraChanged) continue;
          const over = laid(clip);
          const isBrollStill = over === "broll" && mediaById.get(clip.mediaId)?.kind === "image";
          if (!nonFramingChanged && over !== "graphic" && !(isBrollStill && kfsChanged && !trChanged && !maskChanged && !cameraChanged)) {
            const kfZoom = kfsChanged && (clip.keyframes ?? []).some(k => scaledUp(k.transform?.scale));
            const trZoom = trChanged && scaledUp(afterTr.scale) && Math.abs(afterTr.scale - beforeTr.scale) > 0.001;
            placed.push({ facet: kfZoom || trZoom ? "zoom" : "reframe", range: span, clipId: clip.id });
          } else {
            placed.push({ facet: over, range: span, clipId: clip.id });
          }
        }
        continue;
      }
      if (clip.kind !== "media") continue;
      if (track.kind === "video" && track.id === baseVideoAfter) {
        const match = matchMedia(clip, beforeMainClips);
        const afterTr = normTransform(clip.transform);
        const beforeTr = normTransform(match?.transform);
        const trChanged = !sameJson(afterTr, beforeTr);
        const kfsChanged = !sameJson(clip.keyframes ?? [], match?.keyframes ?? []);
        const maskChanged = !sameJson(clip.mask ?? null, match?.mask ?? null);
        const cameraChanged = !sameJson(clip.sphericalCamera, match?.sphericalCamera);
        if (trChanged || kfsChanged || maskChanged || cameraChanged) {
          const kfZoom = kfsChanged && (clip.keyframes ?? []).some(k => scaledUp(k.transform?.scale));
          const trZoom = trChanged && scaledUp(afterTr.scale) && Math.abs(afterTr.scale - beforeTr.scale) > 0.001;
          placed.push({ facet: kfZoom || trZoom ? "zoom" : "reframe", range: span, clipId: clip.id });
        }
        if (clip.transitionIn && !sameJson(clip.transitionIn, match?.transitionIn)) {
          placed.push({ facet: "transition", range: { start: clip.timelineIn, end: clip.timelineIn }, clipId: clip.id });
        }
        if ((clip.speed ?? 1) !== (match?.speed ?? 1)
            || !sameJson(clip.speedKeyframes ?? [], match?.speedKeyframes ?? [])
            || !!clip.reverse !== !!match?.reverse
            || !!clip.freezeFrame !== !!match?.freezeFrame) {
          placed.push({ facet: "speed", range: span, clipId: clip.id });
        }
        if (!sameJson(clip.effects ?? [], match?.effects ?? [])) {
          const had = match?.effects ?? [];
          const now = clip.effects ?? [];
          if (cleansVoice(now) && !cleansVoice(had)) {
            placed.push({ facet: "voice", range: span, clipId: clip.id });
          } else {
            const differs = [...now.filter(e => !had.some(h => sameJson(h, e))),
              ...had.filter(h => !now.some(e => sameJson(e, h)))];
            const sound = differs.length > 0 && differs.every(e => typeof e?.type === "string" && SOUND_EFFECTS.has(e.type));
            placed.push({ facet: sound ? "audio" : "overlay", range: span, clipId: clip.id });
          }
        }
        continue;
      }
      if (track.kind === "audio") {
        const match = matchMedia(clip, beforeAudioClips);
        if (clip.splitEdit && !sameJson(clip.splitEdit, match?.splitEdit)) {
          for (const r of splitAt(clip, clip.splitEdit)) placed.push({ facet: "split", range: r, clipId: clip.id });
        }
        const had = match?.effects ?? [];
        const now = clip.effects ?? [];
        if (!sameJson(now, had)) {
          placed.push({ facet: cleansVoice(now) && !cleansVoice(had) ? "voice" : "audio", range: span, clipId: clip.id });
        }
        if (!sameJson(clip.volumeKeyframes ?? [], match?.volumeKeyframes ?? [])) {
          placed.push({ facet: dips(clip.volumeKeyframes) ? "dip" : "audio", range: span, clipId: clip.id });
        } else if (match && Math.abs((clip.volume ?? 1) - (match.volume ?? 1)) > 0.01) {
          placed.push({ facet: "audio", range: span, clipId: clip.id });
        }
      }
    }
  }
  return placed;
}

/** What an edit did, or `marker` when all it did was leave markers for the editor. */
type Verdict = EditKind | "marker";
type PlacedEdit = { verdict: Verdict; here: Placed[]; nothing?: true };

const structural = (kind: EditKind) => kind === "cut" || kind === "restore" || kind === "insert" || kind === "move";
const visual = (kind: Facet) => kind === "graphic" || kind === "broll" || kind === "overlay";

/** A tag describes the purpose of a change. Only the timeline can establish a join or a marker. */
function reviewKind(chosen: EditKind | undefined, { verdict, here, nothing }: PlacedEdit, clocks: Clocks): EditKind {
  if (verdict === "marker") return "other";
  if (!chosen || nothing || chosen === verdict || structural(verdict)) return verdict;
  if (chosen === "other") return chosen;
  // Do not invent a join or new footage. Without versions, some other steps cannot be placed yet.
  if (structural(chosen)) return verdict;
  if (!here.length) return clocks.before && clocks.after ? verdict : chosen;
  // The same image can be a document, photograph or overlay. Its purpose comes from the edit.
  if (here.some(({ facet }) => facet === chosen || (visual(chosen) && visual(facet)))) return chosen;
  return verdict;
}

/** `whole`: the facets are all the change's, so how much longer or shorter it left the cut is this edit's doing. */
function decide(facets: Facet[], { before, after, excerpt }: Clocks, whole = false): Verdict {
  const set = new Set(facets.filter(f => f !== "neutral"));
  const lengths = () => before && after ? timelineDuration(after) - timelineDuration(before) : 0;
  // A marker beside anything that changed the video is a note on that edit, which is what the edit is.
  if (set.has("marker")) {
    if (set.size > 1) set.delete("marker");
    else {
      // Markers alone take nothing out, so a change that left the cut shorter did it with steps that say nothing.
      const moved = whole && !excerpt ? lengths() : 0;
      return moved < -SAME_LENGTH ? "cut" : moved > SAME_LENGTH ? "restore" : "marker";
    }
  }
  // A cut can carry the trims and room tone that smooth its join; it is still a cut.
  if (set.has("cut") && !set.has("restore")) return "cut";
  if (set.has("restore") && !set.has("cut")) return "restore";
  // An insert places its footage on the main picture, with its sound under it.
  if (set.has("insert") && [...set].every(f => f === "insert" || f === "picture" || f === "audio")) return "insert";
  // The dialogue and fades can travel with the picture.
  if (set.has("move") && [...set].every(f => f === "move" || f === "audio")) return "move";
  // A dip or a voice cleanup is what it is beside other sound edits: a music bed added and dipped is a dip.
  for (const sound of ["dip", "voice"] as const) if (set.has(sound) && [...set].every(f => f === sound || f === "audio")) return sound;
  // Scaling up alongside a crop or pan on the same edit is still a zoom.
  if (set.has("zoom") && [...set].every(f => f === "zoom" || f === "reframe")) return "zoom";
  // A graphic laid over the picture is a graphic, and B-roll is B-roll, with or without sound or accompanying camera
  // framing to make room beside the speaker. Laid together, or with another overlay, they are overlays.
  if (set.has("graphic") && [...set].every(f => f === "graphic" || f === "audio" || f === "zoom" || f === "reframe")) return "graphic";
  if (set.has("broll") && [...set].every(f => f === "broll" || f === "audio" || f === "zoom" || f === "reframe")) return "broll";
  // A split edit hands sound to a dialogue track and silences its picture to do it: it is still a split edit.
  if (set.has("split") && [...set].every(f => f === "split" || f === "audio")) return "split";
  const laidOver = (f: Facet) => f === "overlay" || f === "broll" || f === "graphic" || f === "audio" || f === "zoom" || f === "reframe";
  if ((set.has("overlay") || set.has("broll") || set.has("graphic")) && [...set].every(laidOver)) return "overlay";
  if (set.size === 0) {
    if (excerpt) return "other";
    // Only neutral steps: a removed or re-timed clip. Whether the cut got shorter or longer says which it was.
    const moved = lengths();
    return moved < -SAME_LENGTH ? "cut" : moved > SAME_LENGTH ? "restore" : "other";
  }
  if (set.size > 1) return "other";
  const only = [...set][0]!;
  return only === "picture" ? "other" : only;
}

/**
 * The kind of each of a change's edits, given each edit's range in the change's own clock. A compatible saved tag
 * takes priority. Untagged edits take the kind of the ops that land on them. One that none lands on takes the kind of the ops that couldn't be placed, which may be its own.
 * When every op that says something was placed on another edit, this one did nothing a word names: a cut made
 * elsewhere in the change doesn't make it a cut. `rippleJoins` are a change's joins when they are already known, each a
 * cut unless it says it put footage back: they are read in place of the ops, beside any markers the ops left.
 */
export function editKinds(change: Change, ranges: TimeRange[], clocks: Clocks = {},
  rippleJoins?: readonly { range: TimeRange; facet?: "restore" }[]): EditKind[] {
  return classifyEdits(change, ranges, clocks, rippleJoins).kinds;
}

/**
 * `editKinds`, and for each edit whether all it did was leave markers for the editor, such as a spot for footage the
 * project doesn't have. Nothing the editor sees or hears changed there: such an edit's kind is `other`, and `asks`
 * holds what its to-do markers ask of the editor, in their own words, when they say. `restated` says whether this change
 * wrote those words, rather than only moving a marker that already said them.
 */
export function classifyEdits(change: Change, ranges: TimeRange[], clocks: Clocks = {},
  rippleJoins?: readonly { range: TimeRange; facet?: "restore" }[],
  entries: Change["timelineEdits"] = change.timelineEdits): {
  kinds: EditKind[]; markers: boolean[]; asks: (string | undefined)[]; restated: boolean[];
  /** The edit has no step of its own and none the change couldn't place: Scarlet named it and changed nothing there. */
  nothing: boolean[];
  framing?: Map<number, FramingChange[]>;
  /** The edits with a step of their own besides placing the main picture or leaving a marker. */
  acted?: Set<number>;
} {
  const found = placeEdits(change, ranges, clocks, rippleJoins);
  const acted = new Set(found.flatMap(({ here }, spot) => here.some(({ facet }) => facet !== "picture" && facet !== "marker") ? [spot] : []));
  const framing = new Map<number, FramingChange[]>();
  if (clocks.before && clocks.after && found.some(f => f.verdict === "zoom" || f.verdict === "reframe")) {
    const before = clipFinder(clocks.before, true), after = clipFinder(clocks.after, true);
    found.forEach(({ verdict, here }, spot) => {
      if ((verdict !== "zoom" && verdict !== "reframe") || !here.length || here.some(f => !f.clipId || (f.facet !== "zoom" && f.facet !== "reframe"))) return;
      const changes: FramingChange[] = [];
      for (const id of new Set(here.map(f => f.clipId!))) {
        const prior = before(id)?.clip, clip = after(id)?.clip;
        // Animated framing and masks can survive as separate parts of the edit.
        if (prior?.kind !== "media" || clip?.kind !== "media" || clip.mediaId !== prior.mediaId
            || !equal(prior.keyframes, clip.keyframes) || !equal(prior.mask, clip.mask)
            || !equal(prior.sphericalCamera, clip.sphericalCamera)) return;
        const was = normTransform(prior.transform), made = normTransform(clip.transform);
        const fields = (Object.keys(made) as (keyof typeof made)[]).filter(key => !equal(was[key], made[key]));
        if (fields.length) changes.push({ clip, fields });
      }
      if (changes.length) framing.set(spot, changes);
    });
  }
  return {
    kinds: found.map((result, spot) => {
      const entry = entries?.[spot], range = ranges[spot]!;
      const matches = entry && entry.range.start === range.start && entry.range.end === range.end;
      return reviewKind(matches ? entry.kind : undefined, result, clocks);
    }),
    markers: found.map(({ verdict }) => verdict === "marker"),
    asks: found.map(({ verdict, here }) => {
      if (verdict !== "marker") return;
      const asked = [...new Set(here.flatMap(f => f.ask ? [f.ask] : []))];
      return asked.length ? asked.join(" ") : undefined;
    }),
    restated: found.map(({ verdict, here }) => verdict === "marker" && here.some(f => f.ask && f.restated)),
    nothing: found.map(f => !!f.nothing),
    ...(framing.size && { framing }),
    ...(acted.size && { acted }),
  };
}

/** Marker IDs placed on each marker-only edit in `ranges` (empty for edits that changed the video). */
export function editMarkerIds(change: Change, ranges: TimeRange[], clocks: Clocks = {},
  rippleJoins?: readonly { range: TimeRange; facet?: "restore" }[]): string[][] {
  return placeEdits(change, ranges, clocks, rippleJoins).map(({ verdict, here }) =>
    verdict === "marker" ? [...new Set(here.flatMap(f => f.markerId ? [f.markerId] : []))] : []);
}

/**
 * Non-main-picture clips placed or media-replaced by each edit in `ranges`, only when that edit's own steps
 * are exclusively about those clip(s) (plus optional markers). Used to retire stale review items when a later
 * change removes, disables, or replaces the media of every clip this edit placed, and to track trimmed spans.
 */
export function editPlacedClips(change: Change, ranges: TimeRange[], clocks: Clocks = {},
  rippleJoins?: readonly { range: TimeRange; facet?: "restore" }[]): PlacedClip[][] {
  if (rippleJoins?.length || !change.ops?.length) return ranges.map(() => []);
  return placeEdits(change, ranges, clocks, rippleJoins, true).map(({ verdict, here }, spot) => {
    if (verdict === "marker" || verdict === "cut" || verdict === "restore") return [];
    const target = ranges[spot]!;
    const overlapsTarget = (r?: TimeRange) => !r
      || (target.end - target.start <= TOUCH ? r.start <= target.end + 0.5 && r.end >= target.start - 0.5
        : r.end - r.start <= TOUCH ? r.start >= target.start - TOUCH && r.start <= target.end + TOUCH
        : Math.min(r.end, target.end) - Math.max(r.start, target.start) > TOUCH);
    // For single-edit changes, steps that only trimmed a neighboring clip outside this edit's range (to make room
    // for the new clip) do not prevent tracking the clip this edit actually placed.
    const own = ranges.length === 1 && target.end > target.start ? here.filter(f => f.placedClip || overlapsTarget(f.range)) : here;
    const placedById = new Map<string, PlacedClip>();
    for (const f of own) if (f.placedClip) placedById.set(f.placedClip.id, f.placedClip);
    if (!placedById.size) return [];
    // Only claim ownership when every non-marker step for this edit acts on those placed clip(s).
    if (own.some(f => f.facet !== "marker" && (!f.clipId || !placedById.has(f.clipId)))) return [];
    return [...placedById.values()];
  });
}

function placeEdits(change: Change, ranges: TimeRange[], clocks: Clocks = {},
  rippleJoins?: readonly { range: TimeRange; facet?: "restore" }[], fallbackPlaced = false) {
  // Known joins stand for the steps, so only the markers are read from them, and only when there are any.
  const marks = rippleJoins && ((change.ops ?? []) as Op[]).some(op => op.op === "addMarker" || op.op === "updateMarker");
  const steps = !rippleJoins || marks ? opFacets(change, clocks, fallbackPlaced).filter(f => f.facet !== "neutral") : [];
  const wholeFacets = !change.ops?.length && clocks.before && clocks.after
    ? wholeSaveFacets(clocks.before, clocks.after, clocks.media, clocks.fps ?? 30) : [];
  const facets: Placed[] = rippleJoins
    ? [...rippleJoins.map(({ range, facet }) => ({ facet: facet ?? "cut" as const, range })), ...wholeFacets, ...steps.filter(f => f.facet === "marker")]
    : [...steps, ...wholeFacets];
  const moves = movedPictures(change, ranges, clocks);
  for (const range of moves) facets.push({ facet: "move", range });
  // A named move can include several shots and a trim between them. Keep point cuts and
  // reminders separate, even when they share the placement's start or end.
  const verdict = (here: Placed[], range?: TimeRange, all = false): PlacedEdit => {
    if (moves.length && range && range.end > range.start) {
      const placed = here.flatMap(f => f.facet === "move" && f.range ? [f.range] : []);
      if (mergeRanges(placed, TOUCH).some(span => sameSpan(span, range))) return { verdict: "move", here };
    }
    return { verdict: decide(here.map(f => f.facet), clocks, all), here };
  };
  // An all-To-do save names one row per marker in operation order. Matching by time alone
  // would give two rows at the same instant both instructions and both marker IDs.
  if (ranges.length > 1 && change.ops?.length === ranges.length && facets.length === ranges.length &&
    facets.every((f, i) => change.ops![i]?.op === "addMarker" && f.facet === "marker" && f.markerId && f.ask &&
      f.range?.start === ranges[i]!.start && f.range.end === ranges[i]!.end)) {
    return facets.map(f => verdict([f]));
  }
  let found: PlacedEdit[];
  if (ranges.length <= 1 || !facets.length) {
    const whole = verdict(facets, ranges[0], true);
    // A save of the whole video has no steps to place, so what it did is read from how much longer or shorter it left
    // the cut. That is the doing of the edits where the video changed, not of every edit it names: on Matt's pass a
    // save that lengthened one pickup at 9:05 also named "Pricing and model names", a passage it left as it was, and
    // the card called that passage "Added" (2026-11-16). Where the change says nothing looks or sounds different, an
    // edit it names changed nothing a word names.
    const changed = !facets.length && ranges.length > 1 && change.ranges?.length ? change.ranges : undefined;
    const still = { verdict: "other" as const, here: [] as Placed[], nothing: true as const };
    found = ranges.map(range => !changed || changed.some(c => c.start <= range.end + 0.5 && c.end >= range.start - 0.5) ? whole : still);
  } else {
    const anywhere = facets.filter(f => !f.range);
    const unplaced = anywhere.length ? verdict(anywhere) : { verdict: "other" as const, here: [], nothing: true as const };
    const placed = facets.filter((f): f is Placed & { range: TimeRange } => !!f.range);
    const candidates = intervalCandidates(placed, f => f.range.start, f => f.range.end + 0.5);
    const says = change.timelineEdits?.length === ranges.length ? change.timelineEdits.map(e => e.kind) : [];
    found = ranges.map((range, spot) => {
      const near = candidates(range.start, range.end + 0.5);
      // The slack reaches a join or a marker at an edit's edge. A stretch that only touches the edit there belongs to
      // the edit beside it: Scarlet names its edits end to end, and a punch-in that ended where a demo's picture began
      // took the demo's overlay too and read as neither (2026-11-17). Likewise a cut join on the boundary of a ranged
      // clip (such as a portrait framing) doesn't make that clip a cut; only a cut strictly inside the range does.
      const here = range.end - range.start > TOUCH ? near.filter(f =>
        f.range.end - f.range.start <= TOUCH
          ? (f.facet === "cut" ? f.range.start > range.start + TOUCH && f.range.start < range.end - TOUCH : true)
          : Math.min(f.range.end, range.end) - Math.max(f.range.start, range.start) > TOUCH) : near;
      // With nothing of its own, an edit takes what only touches it, unless another edit it names runs over that
      // stretch: then it is that edit's. A one-second spot left just after a demo laid over the picture took the
      // demo's B-roll and its card said B-roll, when the spot changed nothing (ant crash, 2026-11-21).
      const overlaps = (a: TimeRange, b: TimeRange) => Math.min(a.end, b.end) - Math.max(a.start, b.start) > TOUCH;
      // A to-do left inside, beside, or on the exact same stretch as another edit stays a to-do: the clip, zoom or
      // crop belongs to that other edit. On Matt's "reimann 2" punch-ins ran under sponsor/outro spots (2026-11-23),
      // and on mixed clip + to-do saves a ranged to-do can match or enclose the clip edit's range.
      // A cut inside a stretch named for it and a closer one named for something else, such as a crossfade on its join, is the first one's.
      const covers = (r: TimeRange, f: TimeRange) => f.start >= r.start - TOUCH && f.end <= r.end + TOUCH;
      const cutsHere = (f: Placed & { range: TimeRange }) => f.facet === "cut" && says[spot] ? ranges.flatMap((r, j) => says[j] === "cut" && covers(r, f.range) ? [j] : []) : [];
      const elsewhere = (f: Placed & { range: TimeRange }) => cutsHere(f).length > 0 && says[spot] !== "cut" || ranges.some((other, j) => {
        if (j === spot || cutsHere(f).length && says[j] && says[j] !== "cut") return false;
        const extendsBeyond = (f.range.start < range.start - TOUCH && other.start < range.start - TOUCH)
          || (f.range.end > range.end + TOUCH && other.end > range.end + TOUCH);
        if (extendsBeyond && overlaps(other, f.range)) return true;
        if (j < spot && sameSpan(other, range)) return true;
        // Another edit strictly narrower than this range fully covers this non-marker step.
        const narrower = other.start >= range.start - TOUCH && other.end <= range.end + TOUCH
          && (other.start > range.start + TOUCH || other.end < range.end - TOUCH);
        return narrower && f.range.start >= other.start - TOUCH && f.range.end <= other.end + TOUCH;
      });
      // Likewise a cut named on its own join: B-roll laid across it did what it laid there, and read as one more cut (2026-12-17).
      const besides = here.some(f => f.facet === "marker") ? (f: Placed) => f.facet === "marker" : (f: Placed) => f.facet !== "cut";
      const marked = here.some(besides) ? here.filter(f => besides(f) || !elsewhere(f)) : here;
      const own = marked.length ? marked : near.filter(f => !ranges.some((other, j) => j !== spot && (
        f.range.end - f.range.start <= TOUCH
          ? f.range.start >= other.start - TOUCH && f.range.start <= other.end + TOUCH
          : overlaps(other, f.range))));
      return own.length ? verdict(own, range) : unplaced;
    });
  }
  return found;
}

/** Marker IDs added, updated, or removed by a change's ops. */
export function touchedMarkerIds(change: Change): string[] {
  const ids = new Set<string>();
  for (const op of (change.ops ?? []) as Op[]) {
    if (op.op === "addMarker" && op.marker && typeof op.marker === "object" && typeof (op.marker as { id?: unknown }).id === "string") {
      ids.add((op.marker as { id: string }).id);
    } else if ((op.op === "updateMarker" || op.op === "removeMarker") && typeof op.markerId === "string") {
      ids.add(op.markerId);
    }
  }
  return [...ids];
}

/** Whether the video had moved by the time a save went in. Its steps are timed on the version it was made on. */
export const landedElsewhere = (change: Change) => change.appliedOnto !== undefined && change.appliedOnto !== change.fromVersion;

/** Clip removals, media replacements, enable/disable toggles, track removals, and splits made by a change's ops. */
export function clipMutations(change: Change, read?: (version: string) => Timeline | undefined): ClipMutations | undefined {
  const ops = (change.ops ?? []) as Op[];
  if (!ops.length) return;
  const removed = new Set<string>();
  const replacedMedia = new Map<string, string>();
  const disabled = new Set<string>();
  const enabled = new Set<string>();
  const removedTracks = new Set<string>();
  const splits = new Map<string, string[]>();
  for (const op of ops) {
    switch (op.op) {
      case "removeClip":
        if (typeof op.clipId === "string") {
          removed.add(op.clipId);
          replacedMedia.delete(op.clipId);
          disabled.delete(op.clipId);
          enabled.delete(op.clipId);
        }
        break;
      case "addClip": {
        const clip = op.clip as Clip | undefined;
        if (clip && typeof clip.id === "string" && removed.has(clip.id)) {
          // Removing and re-adding the same clip ID in one change is a track move if mediaId stayed the same,
          // or a media replacement if mediaId changed.
          removed.delete(clip.id);
          if (clip.kind === "media" && typeof clip.mediaId === "string") replacedMedia.set(clip.id, clip.mediaId);
          if (clip.enabled === false) disabled.add(clip.id);
          else enabled.add(clip.id);
        }
        break;
      }
      case "updateClip": {
        if (typeof op.clipId === "string" && op.patch && typeof op.patch === "object") {
          const patch = op.patch as Record<string, unknown>;
          if (typeof patch.mediaId === "string") replacedMedia.set(op.clipId, patch.mediaId);
          if (patch.enabled === false) { disabled.add(op.clipId); enabled.delete(op.clipId); }
          else if (patch.enabled === true) { enabled.add(op.clipId); disabled.delete(op.clipId); }
        }
        break;
      }
      case "removeTrack":
        if (typeof op.trackId === "string") removedTracks.add(op.trackId);
        break;
      case "splitClip":
        if (typeof op.clipId === "string" && typeof op.newClipId === "string") {
          const children = splits.get(op.clipId) ?? [];
          children.push(op.newClipId);
          splits.set(op.clipId, children);
        }
        break;
    }
  }
  const timed = (op: Op) => op.op === "rippleDelete" || op.op === "rippleInsertGap" || op.op === "splitClip";
  // Marker, track, and timeline-level operations do not move clips on existing tracks, so positional
  // backtracking stays exact even when they share a save with a ripple or split.
  const positionPreserving = (op: Op) => timed(op) || op.op === "addMarker" || op.op === "removeMarker" || op.op === "updateMarker"
    || op.op === "addTrack" || op.op === "removeTrack" || op.op === "updateTrack" || op.op === "setTimeline";
  if (read && ops.some(op => timed(op) && !op.newClipId)) {
    const before = read(change.appliedOnto ?? change.fromVersion), after = read(change.appliedVersion ?? change.toVersion);
    if (before && after) {
      if (!landedElsewhere(change) && ops.every(positionPreserving)) generatedSplits(ops, before, after, splits);
      else {
        const added = new Set(ops.flatMap(op => op.op === "addClip" && typeof (op.clip as Clip | undefined)?.id === "string" ? [(op.clip as Clip).id] : []));
        sourceSplits(before, after, splits, added);
      }
    }
  }
  if (!removed.size && !replacedMedia.size && !disabled.size && !enabled.size && !removedTracks.size && !splits.size) return;
  return { removed, replacedMedia, disabled, enabled, removedTracks, splits };
}
