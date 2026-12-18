import { clipEnd, timelineToSource, Transform as TransformSchema, type MediaAsset, type MediaClip, type Timeline, type Transform, type TransformKeyframe } from "@scarlet/timeline";
import { round2, round3 } from "./analysis.js";
import { isOpaqueAsset } from "./brief-pictures.js";
import { clipFramingKey, isClipFramed, pictureBox, type Box } from "./framing.js";

/** A clip an edit added that plays its recording full frame, beside a clip of the same recording that is framed. */
export interface UnframedClip {
  clipId: string;
  trackId: string;
  /** Where the added clip starts, in seconds on the edited timeline. */
  at: number;
  /** The framed clip beside it on the same track, and its framing. */
  beside: { clipId: string; transform?: Transform; keyframes?: TransformKeyframe[] };
}

/** A transform written out at its defaults frames nothing: its clip plays full frame as one without it does. */
const FULL_FRAME = clipFramingKey({} as MediaClip);

/**
 * Footage an edit puts back or copies arrives as new clips, which play their recording full frame unless the edit
 * frames them. Beside clips of the same recording that are zoomed or inset, that shows as a jump: a speed-up put a
 * 16 s wait back with the camera filling the frame and the screen unzoomed, between clips with the camera in the corner
 * (2026-11-15), and a cold open's first draft did the same. The agent reads this as evidence; whether the new clip
 * should match is its call.
 */
export function unframedBeside(before: Timeline | null, after: Timeline): UnframedClip[] {
  const existing = new Set(before?.tracks.flatMap(t => t.clips.map(c => c.id)) ?? []);
  const found: UnframedClip[] = [];
  for (const track of after.tracks) {
    if (track.kind !== "video") continue;
    const clips = track.clips.filter((c): c is MediaClip => c.kind === "media" && c.enabled !== false)
      .sort((a, b) => a.timelineIn - b.timelineIn);
    clips.forEach((clip, i) => {
      if (existing.has(clip.id) || isClipFramed(clip)) return;
      // A saved shot's framing is that shot's own: the footage either side of it is meant to play as it did.
      const near = [clips[i - 1], clips[i + 1]].find(c => c && !c.shot && c.mediaId === clip.mediaId && clipFramingKey(c) !== FULL_FRAME);
      if (!near) return;
      found.push({ clipId: clip.id, trackId: track.id, at: round3(clip.timelineIn),
        beside: { clipId: near.id, ...(near.transform && { transform: near.transform }), ...(near.keyframes?.length && { keyframes: near.keyframes }) } });
    });
  }
  return found;
}

/** A clip an edit added on a picture track that plays its own sound over sound already playing there. */
export interface AddedSound { clipId: string; trackId: string; mediaId: string; from: number; to: number; volume: number }

/**
 * Pictures an edit lays over the edit (B-roll, a screen, a clip from the web) arrive at full volume unless it says
 * otherwise, and a downloaded clip keeps its own sound: over the dialogue that plays as a second voice or music no one
 * asked for. Picture tracks in an edit play silent, their sound on the dialogue track (volume 0 on every one of the
 * editor's, 2026-11-30), so an added picture with its sound up over other sound is named. Whether it is meant is the
 * agent's call.
 */
export function addedSounds(before: Timeline | null, after: Timeline, media: readonly MediaAsset[]): AddedSound[] {
  const existing = new Set(before?.tracks.flatMap(t => t.clips.map(c => c.id)) ?? []);
  const heard = new Set(media.filter(m => m.kind === "audio" || (m.kind === "video" && m.hasAudio !== false)).map(m => m.id));
  const audible = after.tracks.filter(t => t.kind !== "caption" && !t.muted).flatMap(t => t.clips
    .filter((c): c is MediaClip => c.kind === "media" && c.enabled !== false && !c.freezeFrame && (c.volume ?? 1) > 0 && heard.has(c.mediaId)).map(c => ({ track: t.id, clip: c })));
  const found: AddedSound[] = [];
  for (const { track, clip } of audible) {
    if (existing.has(clip.id) || after.tracks.find(t => t.id === track)?.kind !== "video") continue;
    const over = audible.some(o => o.track !== track && o.clip.timelineIn < clipEnd(clip) - 0.05 && clipEnd(o.clip) > clip.timelineIn + 0.05);
    if (over) found.push({ clipId: clip.id, trackId: track, mediaId: clip.mediaId, from: round3(clip.timelineIn), to: round3(clipEnd(clip)), volume: round2(clip.volume ?? 1) });
  }
  return found.sort((a, b) => a.from - b.from).slice(0, 20);
}

export const ADDED_SOUND_NEXT = "Each clip in soundOverSound was added by this edit on a picture track and plays its own sound at `volume` over sound already playing there, such as the dialogue, so both are heard. updateClip with volume 0 leaves its picture playing without its sound.";

/** A stretch where two recordings that played in step before a save play at another offset after it. */
export interface OutOfStep {
  /** The two recordings, and a clip of each that plays the stretch. */
  mediaIds: [string, string];
  clips: [string, string];
  /** Timeline seconds, over the clip pairs in a row at the same offset. */
  from: number; to: number;
  /** Seconds the first recording's source runs ahead of the second's: everywhere they overlapped before the save, and here now (at the stretch's start and end, which differ when one plays at another speed). */
  inStep: number;
  now: [number, number];
}

/**
 * Where an edit throws recordings of one event out of step: two recordings (video or sound, not graphics) that played at
 * one offset against each other wherever they overlapped before the save, across at least one cut, now play at another
 * with no clip of either in step with the other there. A removal or a speed change on one track of a synced group and
 * not the other does that; five skills restated "keep synced tracks together" for want of a report (2026-11-30). A J or
 * L cut, whose moved sound plays beside its recording's picture still in step, isn't one. Whether it is meant (a
 * cutaway to another moment) is the model's call: it is reported, never refused. `within` is how far apart two offsets
 * may be and still be one, half a frame of the edit.
 */
export function outOfStep(before: Timeline | null, after: Timeline, media: readonly MediaAsset[], within: number): OutOfStep[] {
  if (!before) return [];
  const recordings = new Set(media.filter(m => m.kind === "video" || m.kind === "audio").map(m => m.id));
  type Placed = { clip: MediaClip; track: string };
  type Pair = { a: Placed; b: Placed; from: number; to: number; start: number; end: number };
  // Every two clips of different recordings on different tracks that play at once, the first by media id first, with
  // how far the first's source runs ahead of the second's at each end of their overlap.
  const pairsOf = (tl: Timeline): Pair[] => {
    const placed = tl.tracks.filter(t => !t.hidden).flatMap(t => t.clips.filter((c): c is MediaClip => c.kind === "media" && c.enabled !== false && recordings.has(c.mediaId))
      .map(clip => ({ clip, track: t.id }))).sort((x, y) => x.clip.timelineIn - y.clip.timelineIn);
    const pairs: Pair[] = [], playing: Placed[] = [];
    for (const x of placed) {
      for (let i = playing.length - 1; i >= 0; i--) if (clipEnd(playing[i]!.clip) <= x.clip.timelineIn + 1e-6) playing.splice(i, 1);
      for (const y of playing) {
        if (y.clip.mediaId === x.clip.mediaId || y.track === x.track) continue;
        const [a, b] = y.clip.mediaId < x.clip.mediaId ? [y, x] : [x, y];
        const from = Math.max(a.clip.timelineIn, b.clip.timelineIn), to = Math.min(clipEnd(a.clip), clipEnd(b.clip));
        if (to - from < 1e-3) continue;
        const ahead = (t: number) => timelineToSource(a.clip, t) - timelineToSource(b.clip, t);
        pairs.push({ a, b, from, to, start: ahead(from + 1e-4), end: ahead(to - 1e-4) });
      }
      playing.push(x);
    }
    return pairs;
  };
  const key = (p: Pair) => `${p.a.clip.mediaId}|${p.b.clip.mediaId}`;
  const steady = (p: Pair, offset: number) => Math.abs(p.start - offset) <= within && Math.abs(p.end - offset) <= within;
  // The recordings in step before: one offset wherever they overlapped, held across a cut (two clip pairs or more).
  const was = new Map<string, Pair[]>();
  for (const p of pairsOf(before)) was.set(key(p), [...was.get(key(p)) ?? [], p]);
  const inStep = new Map<string, number>();
  for (const [k, list] of was) if (list.length >= 2 && list.every(p => steady(p, list[0]!.start))) inStep.set(k, list[0]!.start);
  if (!inStep.size) return [];
  const old = new Map(before.tracks.flatMap(t => t.clips.map(c => [c.id, c] as const)));
  const same = (c: MediaClip) => {
    const o = old.get(c.id);
    return o?.kind === "media" && o.mediaId === c.mediaId && o.timelineIn === c.timelineIn && o.sourceIn === c.sourceIn && o.sourceOut === c.sourceOut &&
      (o.speed ?? 1) === (c.speed ?? 1) && JSON.stringify(o.speedKeyframes ?? null) === JSON.stringify(c.speedKeyframes ?? null) && !!o.reverse === !!c.reverse && !!o.freezeFrame === !!c.freezeFrame;
  };
  const now = pairsOf(after).filter(p => inStep.has(key(p))).sort((x, y) => x.from - y.from);
  const found: OutOfStep[] = [];
  for (const p of now) {
    const offset = inStep.get(key(p))!;
    if (steady(p, offset) || (same(p.a.clip) && same(p.b.clip))) continue;
    // Another clip of the two recordings in step over this stretch: a J or L cut's sound, or a copy beside its picture.
    if (now.some(o => o !== p && key(o) === key(p) && o.from < p.to - 1e-3 && o.to > p.from + 1e-3 && steady(o, offset))) continue;
    const row: OutOfStep = { mediaIds: [p.a.clip.mediaId, p.b.clip.mediaId], clips: [p.a.clip.id, p.b.clip.id], from: round3(p.from), to: round3(p.to),
      inStep: round3(offset), now: [round3(p.start), round3(p.end)] };
    const last = found.findLast(f => f.mediaIds.join() === row.mediaIds.join());
    if (last && Math.abs(last.to - row.from) < 0.05 && Math.abs(last.now[1] - row.now[0]) <= within) { last.to = row.to; last.now[1] = row.now[1]; }
    else found.push(row);
  }
  return found.sort((x, y) => x.from - y.from).slice(0, 20);
}

export const OUT_OF_STEP_NEXT = "Each stretch in outOfStep plays two recordings that played in step everywhere they overlapped before this save (`inStep`: seconds the first's source runs ahead of the second's) at another offset now (`now`, at the stretch's start and end), with no clip of either in step with the other there. " +
  "A removal or speed change on one of their tracks and not the other's does that. To keep them together, make the same change on both.";

export const UNFRAMED_NEXT = "Each clip in unframedBeside was added by this edit and plays its recording full frame, while the clip beside it on its track, from the same recording, is framed as shown. If it should look the same, give it that transform (and keyframes) with updateClip.";

/** A stretch of the edit where this edit's framing leaves the timeline's background showing. */
export interface BackgroundShown {
  /** Timeline seconds, over the clips in a row that leave the same share showing. */
  from: number; to: number;
  /** The first of those clips, and how many there are. */
  clipId: string; clips: number;
  /** The share of the video that no picture covers there. */
  share: number;
  /** Strips along the video's edges that no picture covers, in pixels of the video. */
  sides?: Sides;
  /** Where its move leaves the most showing, in timeline seconds, when that isn't its first frame. */
  at?: number;
}

type Side = "left" | "top" | "right" | "bottom";
type Sides = Partial<Record<Side, number>>;

/** The area a set of boxes covers together, inside the unit square. */
function covered(boxes: readonly Box[]) {
  const xs = [...new Set(boxes.flatMap(b => [b[0], b[2]]))].sort((a, b) => a - b);
  const ys = [...new Set(boxes.flatMap(b => [b[1], b[3]]))].sort((a, b) => a - b);
  let total = 0;
  for (let i = 0; i < xs.length - 1; i++) for (let j = 0; j < ys.length - 1; j++) {
    const x = (xs[i]! + xs[i + 1]!) / 2, y = (ys[j]! + ys[j + 1]!) / 2;
    if (boxes.some(b => x > b[0] && x < b[2] && y > b[1] && y < b[3])) total += (xs[i + 1]! - xs[i]!) * (ys[j + 1]! - ys[j]!);
  }
  return total;
}

/** Gaps, as shares of the video, of half a pixel or more, in whole pixels (at least one). */
function inPixels(gaps: Record<Side, number>, canvas: { width: number; height: number }): Sides {
  const sides: Sides = {};
  for (const side of ["left", "top", "right", "bottom"] as const) {
    const px = gaps[side] * (side === "left" || side === "right" ? canvas.width : canvas.height);
    if (px >= 0.5) sides[side] = Math.max(1, Math.round(px));
  }
  return sides;
}

/**
 * The moments to read a clip's picture at, in timeline seconds: its first frame, and each pose its keyframes take it to.
 * A move eases between its poses together, so how much it covers is least at one of them.
 */
function poses(clip: MediaClip): number[] {
  const length = clipEnd(clip) - clip.timelineIn;
  const first = Math.min(0.05, length / 2);
  const keys = (clip.keyframes ?? []).filter(k => k.transform && Object.keys(k.transform).length).map(k => k.time)
    .filter(t => t > first && t < length - 1e-3);
  return [first, ...new Set(keys)].map(t => clip.timelineIn + t);
}

const sum = (sides: Sides) => Object.values(sides).reduce((a, b) => a + b, 0);

/**
 * Where the pictures an edit framed leave part of the video uncovered, so the timeline's background shows there. A
 * crop to an area that isn't the canvas's shape does it: a pass framed its screen demos that way and filled 49–80% of
 * the frame's width, and nothing it read back said so (2026-11-16). So does a crop a hair off the canvas's shape, as a
 * strip a pixel or two thin along an edge, which an editor reviewing on a dark page doesn't see until it is published
 * (2026-12-04): any strip of half a pixel or more is named by its sides. Read from each clip the edit added or framed,
 * at its first frame and at each pose of its move, with every opaque picture playing there. Whether the background
 * should show is the agent's call.
 */
export function backgroundShows(before: Timeline | null, after: Timeline, media: readonly MediaAsset[], canvas: { width: number; height: number }): BackgroundShown[] {
  const was = new Map(before?.tracks.flatMap(t => t.clips.map(c => [c.id, c] as const)) ?? []);
  const assets = new Map(media.map(m => [m.id, m]));
  const opaque = (c: MediaClip) => c.enabled !== false && c.opacity > 0 && !!assets.get(c.mediaId) && assets.get(c.mediaId)!.kind !== "graphic" && !assets.get(c.mediaId)!.hasAlpha;
  const visibleTracks = after.tracks.filter(track => track.kind === "video" && !track.hidden);
  const tracks = visibleTracks
    .map(track => track.clips.filter((c): c is MediaClip => c.kind === "media" && opaque(c)).sort((a, b) => a.timelineIn - b.timelineIn));
  const layers = tracks.flat();
  // Graphics, alpha overlays and colour cards can intentionally fill the rest of a split-screen frame.
  const otherLayers = visibleTracks.flatMap(track => track.clips.filter(c =>
    c.enabled !== false && (
      (c.kind === "color" && (c.opacity ?? 1) > 0) ||
      (c.kind === "media" && c.opacity > 0 && !!assets.get(c.mediaId) && (assets.get(c.mediaId)!.kind === "graphic" || Boolean(assets.get(c.mediaId)!.hasAlpha)))
    )));
  const size = (clip: MediaClip) => ({ width: assets.get(clip.mediaId)!.width || canvas.width, height: assets.get(clip.mediaId)!.height || canvas.height });
  /** What shows of the background at `at`, or nothing when it can't be read from boxes there. */
  const shownAt = (at: number) => {
    if (otherLayers.some(o => o.timelineIn <= at && at < clipEnd(o))) return;
    const playing = layers.filter(l => l.timelineIn <= at && at < clipEnd(l));
    if (playing.some(l => l.transform?.rotation || l.mask || l.keyframes?.some(k => k.mask || k.transform?.rotation || k.transform?.cropLeft !== undefined || k.transform?.cropRight !== undefined || k.transform?.cropTop !== undefined || k.transform?.cropBottom !== undefined))) return;
    const boxes = playing.map(l => pictureBox(l, at - l.timelineIn, size(l), canvas))
      .map(([l, t, r, b]): Box => [Math.max(0, l), Math.max(0, t), Math.min(1, r), Math.min(1, b)]).filter(b => b[2] > b[0] && b[3] > b[1]);
    // A strip along an edge is bare where no picture reaches into it.
    const gaps = boxes.length ? {
      left: Math.min(...boxes.map(b => b[0])), top: Math.min(...boxes.map(b => b[1])),
      right: 1 - Math.max(...boxes.map(b => b[2])), bottom: 1 - Math.max(...boxes.map(b => b[3])),
    } : { left: 0, top: 0, right: 0, bottom: 0 };
    return { share: round2(1 - covered(boxes)), sides: inPixels(gaps, canvas) };
  };
  const found: BackgroundShown[] = [];
  for (const clips of tracks) {
    let last: BackgroundShown | undefined;
    for (const clip of clips) {
      const old = was.get(clip.id);
      if (!isClipFramed(clip) || (old?.kind === "media" && clipFramingKey(old) === clipFramingKey(clip))) continue;
      const moments = poses(clip);
      let worst: { at: number; share: number; sides: Sides } | undefined;
      for (const at of moments) {
        const shown = shownAt(at);
        if (shown && (!worst || shown.share > worst.share || (shown.share === worst.share && sum(shown.sides) > sum(worst.sides)))) worst = { at, ...shown };
      }
      if (!worst || (worst.share < 0.02 && !Object.keys(worst.sides).length)) continue;
      const { share, sides } = worst;
      const at = worst.at === moments[0] ? undefined : round3(worst.at);
      if (last && last.share === share && JSON.stringify(last.sides ?? {}) === JSON.stringify(sides) && at === undefined && last.at === undefined
        && Math.abs(last.to - clip.timelineIn) < 0.05) { last.to = round3(clipEnd(clip)); last.clips++; }
      else found.push(last = { from: round3(clip.timelineIn), to: round3(clipEnd(clip)), clipId: clip.id, clips: 1, share,
        ...(Object.keys(sides).length && { sides }), ...(at !== undefined && { at }) });
    }
  }
  found.sort((a, b) => a.from - b.from);
  return found.slice(0, 20);
}

/** A stretch where a picture this edit framed almost fills the video, and a thin strip of the picture beneath shows round it. */
export interface BeneathShown {
  /** Timeline seconds, over the clips in a row that leave the same strips. */
  from: number; to: number;
  clipId: string; clips: number;
  /** The recording that shows in the strips. */
  beneath: string;
  /** How wide each strip is, in pixels of the video. */
  sides: Sides;
  /** Where its move leaves the widest strip, in timeline seconds, when that isn't its first frame. */
  at?: number;
}

/** Wider than this share of the video the picture is an inset, which is a choice. Down to half a pixel, a strip shows. */
const SLIVER_MOST = 0.2;

/**
 * Where a picture this edit framed nearly covers the video and leaves a thin strip of the picture beneath it showing at
 * an edge: a screen recording cropped to a shape a little off the video's, over the camera, showed a strip of the
 * camera along the bottom, and backgroundShows said nothing because the camera covered the background there; the
 * editor saw it (2026-11-30). Read at each clip's first frame and each pose of its move, as backgroundShows is. Whether
 * the strip is meant is the agent's call.
 */
export function pictureBeneathShows(before: Timeline | null, after: Timeline, media: readonly MediaAsset[], canvas: { width: number; height: number }): BeneathShown[] {
  const was = new Map(before?.tracks.flatMap(t => t.clips.map(c => [c.id, c] as const)) ?? []);
  const assets = new Map(media.map(m => [m.id, m]));
  const opaque = (c: MediaClip) => c.enabled !== false && c.opacity > 0 && !!assets.get(c.mediaId) && assets.get(c.mediaId)!.kind !== "graphic" && !assets.get(c.mediaId)!.hasAlpha;
  // Bottom first: a later track is drawn over an earlier one.
  const tracks = after.tracks.filter(track => track.kind === "video" && !track.hidden)
    .map(track => track.clips.filter((c): c is MediaClip => c.kind === "media" && opaque(c)).sort((a, b) => a.timelineIn - b.timelineIn));
  const size = (clip: MediaClip) => ({ width: assets.get(clip.mediaId)!.width || canvas.width, height: assets.get(clip.mediaId)!.height || canvas.height });
  const turned = (l: MediaClip) => l.transform?.rotation || l.mask || l.keyframes?.some(k => k.mask || k.transform?.rotation);
  const halfPixel = (side: Side) => 0.5 / (side === "left" || side === "right" ? canvas.width : canvas.height);
  const found: BeneathShown[] = [];
  tracks.forEach((clips, level) => {
    let last: BeneathShown | undefined;
    for (const clip of clips) {
      const old = was.get(clip.id);
      if (old?.kind === "media" && clipFramingKey(old) === clipFramingKey(clip)) continue;
      if (turned(clip)) continue;
      const moments = poses(clip);
      let widest: { at: number; sides: Sides; beneath: string } | undefined;
      for (const at of moments) {
        const [l, t, r, b] = pictureBox(clip, at - clip.timelineIn, size(clip), canvas);
        const gaps = { left: l, top: t, right: 1 - r, bottom: 1 - b };
        if (Object.values(gaps).some(g => g >= SLIVER_MOST)) continue;
        const open = (Object.entries(gaps) as Array<[Side, number]>).filter(([side, g]) => g >= halfPixel(side));
        if (!open.length) continue;
        const strip = (side: Side): Box => side === "left" ? [0, 0, Math.max(0, l), 1] : side === "right" ? [Math.min(1, r), 0, 1, 1]
          : side === "top" ? [0, 0, 1, Math.max(0, t)] : [0, Math.min(1, b), 1, 1];
        const under = tracks.slice(0, level).flat().filter(u => u.timelineIn <= at && at < clipEnd(u) && !turned(u));
        const shownGaps: Record<Side, number> = { left: 0, top: 0, right: 0, bottom: 0 };
        let beneath: string | undefined;
        for (const [side, gap] of open) {
          const s0 = strip(side);
          // The topmost picture reaching into the strip is the one that shows there.
          const shows = under.findLast(u => {
            const [ul, ut, ur, ub] = pictureBox(u, at - u.timelineIn, size(u), canvas);
            return Math.min(ur, s0[2]) - Math.max(ul, s0[0]) >= halfPixel(side) && Math.min(ub, s0[3]) - Math.max(ut, s0[1]) >= halfPixel(side);
          });
          // The same recording at the same moment, mirrored, is laid there to fill the edge the camera leaves as it moves aside.
          if (!shows || shows.mediaId === clip.mediaId && !!shows.transform?.flipX !== !!clip.transform?.flipX) continue;
          shownGaps[side] = gap;
          beneath ??= shows.mediaId;
        }
        const sides = inPixels(shownGaps, canvas);
        if (beneath && Object.keys(sides).length && (!widest || sum(sides) > sum(widest.sides))) widest = { at, sides, beneath };
      }
      if (!widest) continue;
      const { sides, beneath } = widest;
      const at = widest.at === moments[0] ? undefined : round3(widest.at);
      const key = JSON.stringify(sides);
      if (last && last.beneath === beneath && JSON.stringify(last.sides) === key && at === undefined && last.at === undefined
        && Math.abs(last.to - clip.timelineIn) < 0.05) { last.to = round3(clipEnd(clip)); last.clips++; }
      else found.push(last = { from: round3(clip.timelineIn), to: round3(clipEnd(clip)), clipId: clip.id, clips: 1, beneath, sides, ...(at !== undefined && { at }) });
    }
  });
  found.sort((a, b) => a.from - b.from);
  return found.slice(0, 20);
}

export const BENEATH_NEXT = "Each stretch in pictureBeneath has a picture this edit framed that nearly covers the video, with a thin strip of the recording beneath it (beneath) showing at the sides named, in pixels of the video (at: the moment of its move where the strip is widest): a crop a little off the video's shape. If the picture should cover the video, frame it to fill it (timeline_framing on an area of the video's shape, or a little more scale), then look at the edit there (timeline_frame); if the strip is meant, leave it.";

export const BACKGROUND_NEXT = "Each stretch in backgroundShows plays with that share of the video uncovered by any picture, so the timeline's background shows there, with any strip along an edge in pixels of the video (sides; at: the moment of its move where most shows): a crop that isn't the video's shape leaves it at the sides, and one a hair off it leaves a strip a pixel or two thin, which viewers see as a line along the edge. If the picture should fill the video, timeline_framing frames it on an area with none showing, or a little more scale covers a thin strip.";

/** A moment of the edit whose edges are read from its drawn frame: a picture an edit put on screen with a look the video didn't have. */
export interface EdgeMoment { at: number; clipId: string; mediaId: string }

/** At most this many frames are drawn after a save to read their edges. */
export const EDGE_MOMENTS = 8;

/**
 * The moments to draw after a save and read the edges of: for each picture an edit put on screen in a way the video
 * didn't show it before (a recording newly framed, cropped or moved, or a picture added), its first frame and the
 * poses of its move, a look at a time, in the order they play, the first moment of each look before any second. The
 * framing checks read boxes; a frame shows what they can't, as the render's own rounding (a crop of 0.15% read as
 * 1.6 px and played as 2 px of black along the bottom) or a dark edge in the recording that a crop keeps.
 * Pieces of a look the video had already, as a cut's, aren't drawn again, and a saved shot's own shade darkens an edge
 * on purpose.
 */
export function edgeMoments(before: Timeline | null, after: Timeline, media: readonly MediaAsset[]): EdgeMoment[] {
  const assets = new Map(media.map(m => [m.id, m]));
  const pictures = (timeline: Timeline) => timeline.tracks.filter(t => t.kind === "video" && !t.hidden)
    .flatMap(t => t.clips.filter((c): c is MediaClip => c.kind === "media" && c.enabled !== false && c.opacity > 0
      && (assets.get(c.mediaId)?.kind === "video" || assets.get(c.mediaId)?.kind === "image") && !assets.get(c.mediaId)?.hasAlpha));
  const look = (clip: MediaClip) => `${clip.mediaId}|${clipFramingKey(clip)}`;
  const had = new Set(before ? pictures(before).map(look) : []);
  const looks = new Map<string, MediaClip>();
  for (const clip of pictures(after).sort((a, b) => a.timelineIn - b.timelineIn)) if (!had.has(look(clip)) && !looks.has(look(clip))) looks.set(look(clip), clip);
  const shades = after.tracks.filter(t => !t.hidden).flatMap(t => t.clips.filter(c => c.kind === "media" && c.enabled !== false && c.shot?.fixed));
  const lists = [...looks.values()].map(clip => poses(clip).filter(at => !shades.some(s => s.timelineIn <= at && clipEnd(s) > at)).map(at => ({ at: round3(at), clipId: clip.id, mediaId: clip.mediaId })));
  const picked: EdgeMoment[] = [];
  for (let round = 0; picked.length < EDGE_MOMENTS && lists.some(l => l.length > round); round++) {
    for (const list of lists) if (list[round] && picked.length < EDGE_MOMENTS) picked.push(list[round]!);
  }
  return picked.sort((a, b) => a.at - b.at);
}

/** A picture that leaves no more than this share of the video bare on any side is meant to fill it. */
const FILLS = 0.03;

/**
 * The edit with nothing laid over its picture at `at`: no caption, title or card, and no smaller picture where another
 * fills the video behind it. Undefined when nothing is laid there. A card a little in from the side of the frame leaves a
 * band of the picture behind it there, and five shots of a pass were told of a strip along the speaker's own picture,
 * with advice to scale it up (2026-12-16).
 */
export function pictureAlone(timeline: Timeline, media: readonly MediaAsset[], at: number, canvas: { width: number; height: number }): Timeline | undefined {
  const assets = new Map(media.map(m => [m.id, m]));
  let filled = false, laid = false;
  const tracks = timeline.tracks.map(track => {
    if (track.kind === "audio" || track.hidden) return track;
    const clips = track.clips.filter(clip => {
      if (clip.enabled === false || clip.timelineIn > at || clipEnd(clip) <= at || clip.kind === "color") return true;
      const asset = clip.kind === "media" ? assets.get(clip.mediaId) : undefined;
      if (clip.kind === "media" && isOpaqueAsset(asset)) {
        const [left, top, right, bottom] = pictureBox(clip, at - clip.timelineIn, { width: asset.width || canvas.width, height: asset.height || canvas.height }, canvas);
        const fills = Math.max(left, top, 1 - right, 1 - bottom) <= FILLS && clip.opacity >= 1 && !clip.mask && !clip.transform?.rotation;
        if (fills || !filled) { filled ||= fills; return true; }
      }
      laid = true;
      return false;
    });
    return clips.length === track.clips.length ? track : { ...track, clips };
  });
  return laid ? { ...timeline, tracks } as Timeline : undefined;
}

/** A picture whose drawn frame has a flat strip along an edge, unlike the picture inside it. */
export interface EdgeStripShown {
  clipId: string; mediaId: string;
  /** Timeline seconds of the frames that show it. */
  at: number[];
  /** How deep the strip is on each side, in pixels of the video: the deepest of those frames. */
  sides: Sides;
}

/** The moments' readings, a row a picture. */
export function edgeStripsShown(moments: readonly EdgeMoment[], readings: ReadonlyArray<Sides | undefined>): EdgeStripShown[] {
  const rows = new Map<string, EdgeStripShown>();
  moments.forEach((moment, i) => {
    const sides = readings[i];
    if (!sides || !Object.keys(sides).length) return;
    const row = rows.get(moment.clipId) ?? { clipId: moment.clipId, mediaId: moment.mediaId, at: [], sides: {} };
    row.at.push(moment.at);
    for (const [side, px] of Object.entries(sides) as Array<[Side, number]>) row.sides[side] = Math.max(row.sides[side] ?? 0, px);
    rows.set(moment.clipId, row);
  });
  return [...rows.values()];
}

export const EDGE_STRIPS_NEXT = "Each picture in edgeStrips was drawn as the viewer will see it, and its frame has a flat strip along the edges named, unlike the picture just inside, in pixels of the video at the seconds given: a line the timeline's background or the recording's own edge (a window's border, a toolbar, black bars) makes along the picture's edge. It is the frame as drawn, the render's rounding included, so a framing that leaves nothing on its boxes can still show one. If it isn't meant, a little more scale on that clip (updateClip) or a frame of the recording that leaves the edge out (timeline_framing) covers it; look at the edit there (timeline_frame).";

/** An inset an edit set: a picture laid over part of another, cropped and sized a way the video didn't have before. */
export interface InsetToLook {
  mediaId: string;
  trackId: string;
  /** The area of its recording the inset shows, as fractions of the source picture: left, top, right, bottom. */
  crop: Box;
  /** Its clips in the edit with this crop and size. */
  clips: number;
  /** Source seconds to look at it, spread over those clips. */
  at: number[];
}

/** Insets an edit set and the moments to look at each, at most this many insets. */
const INSETS_TO_LOOK = 2;
const LOOKS_PER_INSET = 3;

/**
 * The insets an edit set with a crop or size the video didn't have, and when to look at each. A pass cropped the
 * camera inset in a new studio by numbers alone, checked it on contact-sheet tiles where the inset was about 100 px
 * wide, and cut off the top of the editor's head for the whole video (2026-11-18). A close look at what the crop
 * shows of the recording, at a few moments, lets the agent judge it; whether it frames the subject well is its call.
 */
export function insetsToLook(before: Timeline | null, after: Timeline, media: readonly MediaAsset[], canvas: { width: number; height: number }): InsetToLook[] {
  const assets = new Map(media.map(m => [m.id, m]));
  const opaque = (c: MediaClip) => c.enabled !== false && c.opacity > 0 && !!assets.get(c.mediaId) && assets.get(c.mediaId)!.kind !== "graphic" && !assets.get(c.mediaId)!.hasAlpha;
  const size = (clip: MediaClip) => ({ width: assets.get(clip.mediaId)!.width || canvas.width, height: assets.get(clip.mediaId)!.height || canvas.height });
  const key = (clip: MediaClip) => {
    const t = TransformSchema.parse(clip.transform ?? {});
    return JSON.stringify([clip.mediaId, t.cropLeft, t.cropTop, t.cropRight, t.cropBottom, t.scale]);
  };
  /** The insets of a timeline: clips on a video track above the lowest one with pictures, covering part of the video. */
  const insets = (timeline: Timeline) => {
    const tracks = timeline.tracks.filter(track => track.kind === "video" && !track.hidden)
      .map(track => ({ track, clips: track.clips.filter((c): c is MediaClip => c.kind === "media" && opaque(c)) }))
      .filter(t => t.clips.length);
    return tracks.slice(1).flatMap(({ track, clips }) => clips.filter(clip => {
      if (clip.transform?.rotation || clip.mask || clip.keyframes?.some(k => k.mask || k.transform?.rotation || k.transform?.cropLeft !== undefined || k.transform?.cropRight !== undefined || k.transform?.cropTop !== undefined || k.transform?.cropBottom !== undefined) || assets.get(clip.mediaId)!.kind !== "video") return false;
      const [l, t, r, b] = pictureBox(clip, 0, size(clip), canvas);
      const shown = Math.max(0, Math.min(1, r) - Math.max(0, l)) * Math.max(0, Math.min(1, b) - Math.max(0, t));
      return shown > 0.001 && shown < 0.9;
    }).map(clip => ({ clip, trackId: track.id })));
  };
  const had = new Set(before ? insets(before).map(({ clip }) => key(clip)) : []);
  const groups = new Map<string, { trackId: string; clips: MediaClip[] }>();
  for (const { clip, trackId } of insets(after)) {
    const k = key(clip);
    if (had.has(k)) continue;
    const group = groups.get(k) ?? { trackId, clips: [] };
    group.clips.push(clip);
    groups.set(k, group);
  }
  return [...groups.values()].sort((a, b) => b.clips.length - a.clips.length).slice(0, INSETS_TO_LOOK).map(({ trackId, clips }) => {
    const sorted = [...clips].sort((a, b) => a.timelineIn - b.timelineIn);
    const t = TransformSchema.parse(sorted[0]!.transform ?? {});
    const picks = sorted.length <= LOOKS_PER_INSET ? sorted
      : Array.from({ length: LOOKS_PER_INSET }, (_, i) => sorted[Math.round(i * (sorted.length - 1) / (LOOKS_PER_INSET - 1))]!);
    return {
      mediaId: sorted[0]!.mediaId, trackId, clips: sorted.length,
      crop: [t.cropLeft, t.cropTop, 1 - t.cropRight, 1 - t.cropBottom],
      at: [...new Set(picks.map(c => round3(c.sourceIn + (c.sourceOut - c.sourceIn) / 2)))],
    };
  });
}

/** Pixels wide of a close look at an inset: about the inset's own size in a 1080p video and up, so a head's edge shows. */
export const INSET_LOOK_WIDTH = 640;
export const INSET_LOOK_NEXT = "insetLook lists each inset this edit cropped or sized anew, with its crop in percent of its recording, and the pictures after this result show all of it at those source seconds, close up. The crop holds for every clip listed: look at what it shows of its subject at each moment.";
